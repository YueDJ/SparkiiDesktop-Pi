import os
from pathlib import Path

try:
    from rapidocr import EngineType, ModelType, OCRVersion, RapidOCR
except ImportError:  # pragma: no cover - real runtime installs RapidOCR
    RapidOCR = None  # type: ignore[misc, assignment]
    EngineType = None  # type: ignore[misc, assignment]
    OCRVersion = None  # type: ignore[misc, assignment]
    ModelType = None  # type: ignore[misc, assignment]

MODELS_ENV = "SPARKII_DOCUMENT_PARSE_MODELS"
DET_NAME = "PP-OCRv6_det_small.onnx"
REC_NAME = "PP-OCRv6_rec_small.onnx"
CLS_NAME = "ch_ppocr_mobile_v2.0_cls_mobile.onnx"

_ocr = None


def _baseline_dir() -> Path:
    root = os.environ.get(MODELS_ENV)
    if not root:
        raise FileNotFoundError("SPARKII_DOCUMENT_PARSE_MODELS is not set")
    return Path(root) / "baseline"


def _require(path: Path) -> str:
    if not path.is_file():
        raise FileNotFoundError(str(path))
    return str(path)


def create_ocr():
    global _ocr
    if _ocr is None:
        if RapidOCR is None or EngineType is None or OCRVersion is None or ModelType is None:
            raise ImportError("rapidocr is required")
        base = _baseline_dir()
        _ocr = RapidOCR(params={
            "Det.engine_type": EngineType.ONNXRUNTIME,
            "Det.ocr_version": OCRVersion.PPOCRV6,
            "Det.model_type": ModelType.SMALL,
            "Det.model_path": _require(base / DET_NAME),
            "Rec.engine_type": EngineType.ONNXRUNTIME,
            "Rec.ocr_version": OCRVersion.PPOCRV6,
            "Rec.model_type": ModelType.SMALL,
            "Rec.model_path": _require(base / REC_NAME),
            "Cls.engine_type": EngineType.ONNXRUNTIME,
            "Cls.model_path": _require(base / CLS_NAME),
        })
    return _ocr


def reset_ocr_for_tests():
    global _ocr
    _ocr = None


def lines_from_ocr(out):
    txts = list(getattr(out, "txts", None) or ())
    scores = list(getattr(out, "scores", None) or ())
    return list(zip(txts, scores))


def open_pdf_pages(path: str):
    import pypdfium2 as pdfium

    doc = pdfium.PdfDocument(path)
    total = len(doc)

    def pages():
        try:
            for i in range(total):
                page = doc[i]
                try:
                    yield page.render(scale=2).to_pil()
                finally:
                    page.close()
        finally:
            doc.close()

    return total, pages()


def pdf_to_images(path: str):
    _total, pages = open_pdf_pages(path)
    yield from pages


class RenderError(Exception):
    """Structured page-render failure surfaced to the NDJSON loop."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


DEFAULT_MAX_WIDTH = 2000
DEFAULT_MAX_HEIGHT = 2000
DEFAULT_MAX_BYTES = 4718592
DEFAULT_JPEG_QUALITY = 80
DEFAULT_PAGE_LIMIT = 5
QUALITY_STEPS = (70, 55, 40)


def _encode_jpeg_with_limits(image, max_width: int, max_height: int, max_bytes: int, jpeg_quality: int):
    import io

    img = image.convert("RGB")
    if img.width > max_width or img.height > max_height:
        ratio = min(max_width / max(img.width, 1), max_height / max(img.height, 1))
        img = img.resize((max(1, int(img.width * ratio)), max(1, int(img.height * ratio))))
    qualities = []
    for q in (jpeg_quality, *QUALITY_STEPS):
        q = max(20, min(95, int(q)))
        if q not in qualities:
            qualities.append(q)
    for _ in range(6):
        for q in qualities:
            buf = io.BytesIO()
            img.save(buf, format="JPEG", quality=q, optimize=True)
            data = buf.getvalue()
            if len(data) <= max_bytes:
                return data, img.width, img.height, q
        resized = img.resize((max(1, int(img.width * 0.8)), max(1, int(img.height * 0.8))))
        if resized.width == img.width and resized.height == img.height:
            break
        img = resized
    raise RenderError("RENDER_TOO_LARGE", "rendered page exceeds byte limit")


def render_pdf_pages(
    path: str,
    *,
    page_start: int = 1,
    page_limit: int = DEFAULT_PAGE_LIMIT,
    max_width: int = DEFAULT_MAX_WIDTH,
    max_height: int = DEFAULT_MAX_HEIGHT,
    max_bytes: int = DEFAULT_MAX_BYTES,
    jpeg_quality: int = DEFAULT_JPEG_QUALITY,
):
    """Yield rendered page frames as a generator, freeing each PIL page promptly."""
    import base64
    import pypdfium2 as pdfium

    if Path(path).suffix.lower() != ".pdf":
        raise RenderError("UNSUPPORTED", "unsupported document type for page rendering")
    if not Path(path).is_file():
        raise RenderError("FILE_NOT_FOUND", "document not found")
    try:
        doc = pdfium.PdfDocument(path)
    except Exception as exc:
        text = str(exc).lower()
        if "password" in text or "encrypt" in text:
            raise RenderError("ENCRYPTED", "document is encrypted") from exc
        if isinstance(exc, FileNotFoundError):
            raise RenderError("FILE_NOT_FOUND", "document not found") from exc
        raise RenderError("CORRUPT", "document is corrupt or unreadable") from exc
    try:
        total = len(doc)
        if total <= 0:
            raise RenderError("CORRUPT", "document has no pages")
        start = max(1, int(page_start or 1))
        if start > total:
            raise RenderError("PAGE_LIMIT", "requested page is out of range")
        limit = int(page_limit or DEFAULT_PAGE_LIMIT)
        if limit <= 0:
            limit = DEFAULT_PAGE_LIMIT
        limit = min(limit, 50)
        end = min(total, start + limit - 1)
        max_w = max(64, int(max_width or DEFAULT_MAX_WIDTH))
        max_h = max(64, int(max_height or DEFAULT_MAX_HEIGHT))
        max_b = max(1024, int(max_bytes or DEFAULT_MAX_BYTES))
        quality = int(jpeg_quality or DEFAULT_JPEG_QUALITY)

        def frames():
            try:
                for index in range(start, end + 1):
                    page = doc[index - 1]
                    try:
                        width_pt, height_pt = page.get_size()
                        if width_pt and height_pt and width_pt > 0 and height_pt > 0:
                            scale = min(max_w / width_pt, max_h / height_pt)
                        else:
                            scale = 2.0
                        scale = max(0.05, min(scale, 12.0))
                        image = page.render(scale=scale).to_pil()
                        try:
                            data, width, height, used_quality = _encode_jpeg_with_limits(
                                image, max_w, max_h, max_b, quality
                            )
                        finally:
                            close_image = getattr(image, "close", None)
                            if callable(close_image):
                                close_image()
                    finally:
                        page.close()
                    yield {
                        "page": index,
                        "total": total,
                        "mimeType": "image/jpeg",
                        "data": base64.b64encode(data).decode("ascii"),
                        "width": width,
                        "height": height,
                        "bytes": len(data),
                        "quality": used_quality,
                    }
            finally:
                doc.close()

        return {
            "total": total,
            "pageStart": start,
            "pageLimit": limit,
            "truncated": end < total,
            "remainingPages": max(0, total - end),
            "nextPage": end + 1 if end < total else None,
            "frames": frames(),
        }
    except RenderError:
        doc.close()
        raise
    except Exception as exc:
        doc.close()
        raise RenderError("CORRUPT", "document render failed") from exc
