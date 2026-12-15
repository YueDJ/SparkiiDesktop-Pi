"""stdin/stdout NDJSON loop for the document-parse process.

stdout is JSON lines only. Logs, tracebacks, and library banners go to stderr.
`SPARKII_DOCUMENT_PARSE_FAKE=1` never imports RapidOCR.
"""

from __future__ import annotations

import json
import os
import sys
import traceback
from contextlib import redirect_stdout
from pathlib import Path
from typing import Any, Iterator, Optional, TextIO

FAKE_ENV = "SPARKII_DOCUMENT_PARSE_FAKE"
CPU_THREAD_CAP = 8
CPU_THREAD_FLOOR = 2


def is_fake_mode() -> bool:
    return os.environ.get(FAKE_ENV) == "1"


def path_basename(path: str) -> str:
    return path.replace("\\", "/").rstrip("/").rsplit("/", 1)[-1]


def log_err(message: str, err: TextIO) -> None:
    err.write(message)
    if not message.endswith("\n"):
        err.write("\n")
    err.flush()


def write_frame(frame: dict[str, Any], out: TextIO) -> None:
    out.write(json.dumps(frame, ensure_ascii=False, separators=(",", ":")) + "\n")
    out.flush()


def write_error(frame_id: str, message: str, out: TextIO, code: str = "PARSE_FAILED") -> None:
    write_frame({"id": frame_id, "error": {"code": code, "message": message}}, out)


def _cpu_thread_count() -> int:
    n = os.cpu_count() or CPU_THREAD_FLOOR
    return max(CPU_THREAD_FLOOR, min(CPU_THREAD_CAP, n))


def configure_runtime_env() -> None:
    threads = str(_cpu_thread_count())
    for key in ("OMP_NUM_THREADS", "MKL_NUM_THREADS", "OPENBLAS_NUM_THREADS"):
        if not os.environ.get(key):
            os.environ[key] = threads


def reset_pipeline_cache_for_tests() -> None:
    from sparkii_document_parse import light_ocr

    light_ocr.reset_ocr_for_tests()


def _iter_pages(path: str) -> tuple[int, Any]:
    from sparkii_document_parse import light_ocr

    if Path(path).suffix.lower() == ".pdf":
        return light_ocr.open_pdf_pages(path)
    return 1, iter((path,))


def _page_markdown(index: int, lines: list[tuple[str, float]]) -> str:
    texts = [text for text, _score in lines if text]
    heading = f"# 第 {index} 页"
    if not texts:
        return heading
    return heading + "\n" + "\n".join(texts)


def _page_score(lines: list[tuple[str, float]]) -> float:
    scores = [float(score) for _text, score in lines]
    if not scores:
        return 0.0
    return sum(scores) / len(scores)


def iter_chunks(stdin: TextIO) -> Iterator[str]:
    buf = getattr(stdin, "buffer", None)
    if buf is not None:
        read1 = getattr(buf, "read1", None)
        reader = read1 if callable(read1) else buf.read
        while True:
            raw = reader(4096)
            if not raw:
                return
            if isinstance(raw, str):
                yield raw
            else:
                yield raw.decode("utf-8", errors="replace")
        return
    while True:
        chunk = stdin.read(4096)
        if not chunk:
            return
        yield chunk


FAKE_JPEG_B64 = (
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a"
    "HBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAA"
    "AAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q=="
)


def _render_page_params(frame_id: str, params: dict[str, Any]) -> dict[str, Any]:
    def number(name: str, default: int) -> int:
        value = params.get(name)
        return int(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else default

    return {
        "pageStart": max(1, number("pageStart", 1)),
        "pageLimit": max(1, number("pageLimit", 5)),
        "maxWidth": max(64, number("maxWidth", 2000)),
        "maxHeight": max(64, number("maxHeight", 2000)),
        "maxBytes": max(1024, number("maxBytes", 4718592)),
        "jpegQuality": max(20, min(95, number("jpegQuality", 80))),
    }


def handle_render_fake(frame_id: str, params: dict[str, Any], out: TextIO) -> None:
    import base64

    opts = _render_page_params(frame_id, params)
    total = params.get("total")
    total = int(total) if isinstance(total, (int, float)) and not isinstance(total, bool) and int(total) > 0 else 1
    start = opts["pageStart"]
    if start > total:
        write_error(frame_id, "requested page is out of range", out, code="PAGE_LIMIT")
        return
    end = min(total, start + opts["pageLimit"] - 1)
    data_bytes = base64.b64decode(FAKE_JPEG_B64)
    rendered = []
    for page in range(start, end + 1):
        write_frame(
            {
                "id": frame_id,
                "method": "render_page",
                "params": {
                    "page": page,
                    "total": total,
                    "mimeType": "image/jpeg",
                    "data": FAKE_JPEG_B64,
                    "width": 1,
                    "height": 1,
                    "bytes": len(data_bytes),
                    "quality": opts["jpegQuality"],
                },
            },
            out,
        )
        rendered.append({"page": page, "width": 1, "height": 1, "bytes": len(data_bytes), "quality": opts["jpegQuality"]})
    write_frame(
        {
            "id": frame_id,
            "result": {
                "total": total,
                "pageStart": start,
                "pageLimit": opts["pageLimit"],
                "renderedPages": rendered,
                "truncated": end < total,
                "remainingPages": max(0, total - end),
                "nextPage": end + 1 if end < total else None,
            },
        },
        out,
    )


def handle_render_real(frame_id: str, params: dict[str, Any], out: TextIO, err: TextIO) -> None:
    path = params.get("path")
    if not isinstance(path, str) or not path:
        write_error(frame_id, "missing path", out, code="FILE_NOT_FOUND")
        return
    opts = _render_page_params(frame_id, params)
    try:
        from sparkii_document_parse import light_ocr

        with redirect_stdout(err):
            session = light_ocr.render_pdf_pages(
                path,
                page_start=opts["pageStart"],
                page_limit=opts["pageLimit"],
                max_width=opts["maxWidth"],
                max_height=opts["maxHeight"],
                max_bytes=opts["maxBytes"],
                jpeg_quality=opts["jpegQuality"],
            )
            rendered = []
            for frame in session["frames"]:
                write_frame({"id": frame_id, "method": "render_page", "params": frame}, out)
                rendered.append(
                    {
                        "page": frame["page"],
                        "width": frame["width"],
                        "height": frame["height"],
                        "bytes": frame["bytes"],
                        "quality": frame["quality"],
                    }
                )
    except Exception as exc:
        code = getattr(exc, "code", None)
        if code:
            write_error(frame_id, getattr(exc, "message", "render failed"), out, code=str(code))
            return
        if isinstance(exc, FileNotFoundError):
            write_error(frame_id, "document not found", out, code="FILE_NOT_FOUND")
            return
        log_err(traceback.format_exc(), err)
        write_error(frame_id, "render failed", out, code="CORRUPT")
        return
    write_frame(
        {
            "id": frame_id,
            "result": {
                "total": session["total"],
                "pageStart": session["pageStart"],
                "pageLimit": session["pageLimit"],
                "renderedPages": rendered,
                "truncated": session["truncated"],
                "remainingPages": session["remainingPages"],
                "nextPage": session["nextPage"],
            },
        },
        out,
    )


def handle_parse_fake(frame_id: str, params: dict[str, Any], out: TextIO) -> None:
    path = params.get("path") if isinstance(params.get("path"), str) else ""
    name = path_basename(path)
    write_frame({"id": frame_id, "method": "progress", "params": {"page": 1, "total": 1}}, out)
    write_frame(
        {
            "id": frame_id,
            "result": {
                "markdown": f"# fake\n{name}",
                "pages": [{"page": 1, "score": 0.91}],
            },
        },
        out,
    )


def handle_parse_real(
    frame_id: str,
    params: dict[str, Any],
    out: TextIO,
    err: TextIO,
) -> None:
    path = params.get("path")
    if not isinstance(path, str) or not path:
        write_error(frame_id, "document parse failed: missing path", out)
        return

    try:
        from sparkii_document_parse import light_ocr

        configure_runtime_env()
        with redirect_stdout(err):
            ocr = light_ocr.create_ocr()
            total, images = _iter_pages(path)
        pages: list[dict[str, Any]] = []
        markdown_parts: list[str] = []
        index = 0
        try:
            for image in images:
                index += 1
                write_frame(
                    {"id": frame_id, "method": "progress", "params": {"page": index, "total": total}},
                    out,
                )
                with redirect_stdout(err):
                    result = ocr(image)
                lines = light_ocr.lines_from_ocr(result)
                markdown_parts.append(_page_markdown(index, lines))
                pages.append({"page": index, "score": _page_score(lines)})
        finally:
            close = getattr(images, "close", None)
            if callable(close):
                close()
        if index == 0:
            write_error(frame_id, "document parse produced no pages", out)
            return
    except Exception as exc:
        log_err(traceback.format_exc(), err)
        text = str(exc).lower()
        if isinstance(exc, FileNotFoundError):
            write_error(frame_id, "document not found", out, code="FILE_NOT_FOUND")
        elif "password" in text or "encrypt" in text:
            write_error(frame_id, "document is encrypted", out, code="ENCRYPTED")
        elif isinstance(exc, PermissionError):
            write_error(frame_id, "permission denied", out, code="FILE_NOT_FOUND")
        else:
            write_error(frame_id, "document parse failed", out, code="PARSE_FAILED")
        return

    write_frame(
        {
            "id": frame_id,
            "result": {
                "markdown": "\n\n".join(part for part in markdown_parts if part).strip(),
                "pages": pages,
            },
        },
        out,
    )


def handle_frame(frame: Any, out: TextIO, err: TextIO) -> Optional[int]:
    if not isinstance(frame, dict) or not isinstance(frame.get("id"), str):
        return None
    frame_id = frame["id"]
    method = frame.get("method")
    if method == "shutdown":
        out.flush()
        return 0
    if method == "render":
        params = frame.get("params")
        if not isinstance(params, dict):
            params = {}
        if is_fake_mode():
            handle_render_fake(frame_id, params, out)
        else:
            handle_render_real(frame_id, params, out, err)
        return None
    if method != "parse":
        return None
    params = frame.get("params")
    if not isinstance(params, dict):
        params = {}
    if is_fake_mode():
        handle_parse_fake(frame_id, params, out)
        return None
    handle_parse_real(frame_id, params, out, err)
    return None


def run_loop(stdin: TextIO, stdout: TextIO, stderr: Optional[TextIO] = None) -> int:
    err = stderr if stderr is not None else sys.stderr
    rest = ""
    for chunk in iter_chunks(stdin):
        rest += chunk
        parts = rest.split("\n")
        rest = parts.pop() if parts else ""
        for line in parts:
            if not line.strip():
                continue
            try:
                frame = json.loads(line)
            except json.JSONDecodeError:
                log_err("malformed ndjson line skipped", err)
                continue
            code = handle_frame(frame, stdout, err)
            if code is not None:
                return code
    return 0


def main() -> None:
    rpc_out = sys.stdout
    try:
        sys.stdout.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]
        sys.stdin.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]
        sys.stderr.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]
    except (AttributeError, OSError):
        pass
    # Any library print/banner must not land on the RPC stream.
    sys.stdout = sys.stderr
    raise SystemExit(run_loop(sys.stdin, rpc_out, sys.stderr))
