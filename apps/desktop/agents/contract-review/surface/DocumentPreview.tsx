import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { DocumentStructure, PdfTextItem } from '@sparkii/connectors';
import { diagChunkFailure } from '../../../src/platform/surface-diagnostics.js';
import {
  clearPreviewHighlights,
  computePdfTextLayerSpan,
  focusDocxDom,
  focusPdfDom,
  focusTxtDom,
  unsupportedFocusResult,
  type DocumentPreviewHandle,
  type PreviewFocusInput,
  type PreviewFocusResult,
} from './document-focus.js';

export type PreviewKind = 'pdf' | 'docx' | 'xlsx' | 'txt' | 'image';

export type { DocumentPreviewHandle, PreviewFocusInput, PreviewFocusResult } from './document-focus.js';

export interface DocumentPreviewProps {
  kind: PreviewKind;
  bytes: ArrayBuffer;
  /** document.read(includeStructure:true) 返回的结构；用于 PDF 页范围/docx 块映射（不传保持旧行为）。 */
  structure?: DocumentStructure;
  /** 受控定位请求（也可通过 ref.focusAnchor 调用）；null/undefined 清除高亮。 */
  focusAnchor?: PreviewFocusInput | null;
  /** 渲染完成后回调，便于上层保存 handle 或触发定位。 */
  onReady?: (handle: DocumentPreviewHandle) => void;
  onFocusResult?: (result: PreviewFocusResult) => void;
}

interface ChildHandle {
  focus(target: PreviewFocusInput): PreviewFocusResult;
  clear(): void;
}

interface ChildProps {
  bytes: ArrayBuffer;
  structure?: DocumentStructure;
  onReady: () => void;
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024;
    return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function kindLabel(kind: PreviewKind): string {
  if (kind === 'pdf') return 'PDF';
  if (kind === 'docx') return 'Word';
  if (kind === 'xlsx') return 'Excel';
  if (kind === 'image') return '图片';
  return 'TXT';
}

function decodeTxt(bytes: ArrayBuffer): string {
  const utf8 = new TextDecoder('utf-8').decode(bytes);
  if (!utf8.includes('\uFFFD')) return utf8;
  try {
    return new TextDecoder('gb18030').decode(bytes);
  } catch {
    return utf8;
  }
}

const TxtPreview = forwardRef<ChildHandle, ChildProps & { text: string }>(function TxtPreview(
  { text, structure, onReady },
  ref,
) {
  const rootRef = useRef<HTMLPreElement>(null);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const structureRef = useRef(structure);
  structureRef.current = structure;

  useImperativeHandle(ref, () => ({
    focus: (target) => {
      const root = rootRef.current;
      if (!root) return unsupportedFocusResult('txt_not_ready');
      return focusTxtDom(root, target, structureRef.current);
    },
    clear: () => {
      if (rootRef.current) clearPreviewHighlights(rootRef.current);
    },
  }), []);

  useEffect(() => {
    onReadyRef.current();
  }, [text]);

  return (
    <pre
      ref={rootRef}
      className="contract-doc-preview contract-doc-preview--txt"
      data-testid="document-preview"
      data-kind="txt"
    >
      {text}
    </pre>
  );
});

const PdfPreview = forwardRef<ChildHandle, ChildProps>(function PdfPreview({ bytes, structure, onReady }, ref) {
  const rootRef = useRef<HTMLDivElement>(null);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const structureRef = useRef(structure);
  structureRef.current = structure;
  const [rendered, setRendered] = useState(false);

  useImperativeHandle(ref, () => ({
    focus: (target) => {
      const root = rootRef.current;
      if (!root) return unsupportedFocusResult('pdf_not_ready');
      return focusPdfDom(root, target, structureRef.current);
    },
    clear: () => {
      if (rootRef.current) clearPreviewHighlights(rootRef.current);
    },
  }), []);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    let cancelled = false;
    root.replaceChildren();
    setRendered(false);
    void (async () => {
      try {
        const pdfjs = await import('pdfjs-dist');
        // Import the worker into this thread. Electron's file:// origin is
        // "null", so a module Worker (or import of a hashed file URL) is
        // blocked on Windows and can take the window down.
        await import('pdfjs-dist/build/pdf.worker.min.mjs');
        const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes.slice(0)) }).promise;
        if (cancelled) return;
        for (let i = 1; i <= doc.numPages; i++) {
          const page = await doc.getPage(i);
          if (cancelled) return;
          const base = page.getViewport({ scale: 1 });
          const width = Math.max(root.clientWidth - 8, 240);
          const scale = width / base.width;
          const viewport = page.getViewport({ scale });

          const pageWrap = document.createElement('div');
          pageWrap.className = 'contract-doc-page-wrap';
          pageWrap.setAttribute('data-pdf-page', String(i));
          pageWrap.setAttribute('data-pdf-page-wrap', String(i));
          pageWrap.style.position = 'relative';
          pageWrap.style.width = '100%';

          const canvas = document.createElement('canvas');
          canvas.width = Math.floor(viewport.width);
          canvas.height = Math.floor(viewport.height);
          canvas.className = 'contract-doc-page';
          pageWrap.append(canvas);
          root.append(pageWrap);

          let ctx: CanvasRenderingContext2D | null = null;
          try {
            ctx = canvas.getContext('2d');
          } catch {
            ctx = null;
          }
          if (ctx) {
            await page.render({ canvas, canvasContext: ctx, viewport }).promise;
            if (cancelled) return;
          }

          // 透明文本层：pdf.js getTextContent() item transform/width/height + viewport 坐标，
          // 高亮时在 span 内用 Range/mark 标注，不重绘 canvas。
          const textLayer = document.createElement('div');
          textLayer.className = 'contract-doc-text-layer';
          textLayer.setAttribute('data-pdf-text-layer', String(i));
          textLayer.style.position = 'absolute';
          textLayer.style.inset = '0';
          textLayer.style.overflow = 'hidden';
          textLayer.style.pointerEvents = 'none';
          const content = await page.getTextContent();
          if (cancelled) return;
          const items = Array.isArray(content.items) ? content.items : [];
          items.forEach((raw: any, index: number) => {
            if (!raw || typeof raw !== 'object' || !('str' in raw)) return;
            const str = String(raw.str ?? '');
            if (!str) return;
            const rawTransform = Array.isArray(raw.transform) ? raw.transform.map(Number) : [];
            const transform = rawTransform.length === 6 && rawTransform.every(Number.isFinite)
              ? rawTransform
              : [1, 0, 0, 1, 0, 0];
            const item: PdfTextItem = {
              str,
              transform,
              width: Number.isFinite(Number(raw.width)) ? Number(raw.width) : 0,
              height: Number.isFinite(Number(raw.height)) ? Number(raw.height) : 0,
              ...(raw.hasEOL === true ? { hasEOL: true } : {}),
              itemIndex: index,
            };
            const spanData = computePdfTextLayerSpan(item, viewport, i);
            const span = document.createElement('span');
            span.className = 'contract-doc-text-span';
            span.setAttribute('data-pdf-text-item', String(index));
            span.setAttribute('data-pdf-page', String(i));
            span.setAttribute('data-item-index', String(index));
            span.textContent = str;
            span.style.position = 'absolute';
            span.style.left = `${spanData.left}px`;
            span.style.top = `${spanData.top}px`;
            span.style.width = `${spanData.width}px`;
            span.style.height = `${spanData.height}px`;
            span.style.fontSize = `${spanData.fontSize}px`;
            span.style.lineHeight = '1';
            span.style.whiteSpace = 'pre';
            span.style.color = 'transparent';
            span.style.transformOrigin = '0 0';
            if (spanData.angle) span.style.transform = `rotate(${spanData.angle}rad)`;
            textLayer.append(span);
          });
          pageWrap.append(textLayer);
        }
        if (!cancelled) {
          setRendered(true);
          onReadyRef.current();
        }
      } catch (error) {
        diagChunkFailure('pdfjs-dist', error);
        if (!cancelled) {
          root.textContent = '无法渲染该 PDF。';
          setRendered(true);
          onReadyRef.current();
        }
      }
    })();
    return () => { cancelled = true; };
  }, [bytes]);

  return (
    <div
      ref={rootRef}
      className="contract-doc-preview contract-doc-preview--pdf"
      data-testid="document-preview"
      data-kind="pdf"
      data-rendered={rendered ? 'true' : 'false'}
    />
  );
});

const DocxPreview = forwardRef<ChildHandle, ChildProps>(function DocxPreview({ bytes, structure, onReady }, ref) {
  const rootRef = useRef<HTMLDivElement>(null);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const structureRef = useRef(structure);
  structureRef.current = structure;

  useImperativeHandle(ref, () => ({
    focus: (target) => {
      const root = rootRef.current;
      if (!root) return unsupportedFocusResult('docx_not_ready');
      return focusDocxDom(root, target, structureRef.current);
    },
    clear: () => {
      if (rootRef.current) clearPreviewHighlights(rootRef.current);
    },
  }), []);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    let cancelled = false;
    root.replaceChildren();
    void (async () => {
      try {
        const { renderAsync } = await import('docx-preview');
        if (cancelled) return;
        await renderAsync(bytes, root, undefined, {
          className: 'contract-docx',
          inWrapper: true,
          ignoreWidth: true,
          breakPages: true,
          renderHeaders: true,
          renderFooters: true,
          renderFootnotes: true,
          renderEndnotes: true,
          renderChanges: false,
          renderComments: false,
        });
        if (!cancelled) onReadyRef.current();
      } catch (error) {
        diagChunkFailure('docx-preview', error);
        if (!cancelled) {
          root.textContent = '无法渲染该 Word 文档。';
          onReadyRef.current();
        }
      }
    })();
    return () => { cancelled = true; };
  }, [bytes]);

  return (
    <div
      ref={rootRef}
      className="contract-doc-preview contract-doc-preview--docx"
      data-testid="document-preview"
      data-kind="docx"
    />
  );
});

const ImagePreview = forwardRef<ChildHandle, ChildProps>(function ImagePreview({ bytes, onReady }, ref) {
  const url = useMemo(() => URL.createObjectURL(new Blob([bytes])), [bytes]);
  useEffect(() => () => URL.revokeObjectURL(url), [url]);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  useImperativeHandle(ref, () => ({
    focus: () => unsupportedFocusResult('image'),
    clear: () => {},
  }), []);
  useEffect(() => { onReadyRef.current(); }, [url]);
  return (
    <div className="contract-doc-preview contract-doc-preview--image" data-testid="document-preview" data-kind="image">
      <img src={url} alt="" />
    </div>
  );
});

export const DocumentPreview = forwardRef<DocumentPreviewHandle, DocumentPreviewProps>(function DocumentPreview(
  props,
  ref,
) {
  const { kind, bytes, structure } = props;
  const childRef = useRef<ChildHandle | null>(null);
  const [readyVersion, setReadyVersion] = useState(0);
  const kindRef = useRef(kind);
  kindRef.current = kind;
  const onFocusResultRef = useRef(props.onFocusResult);
  onFocusResultRef.current = props.onFocusResult;
  const onReadyPropRef = useRef(props.onReady);
  onReadyPropRef.current = props.onReady;

  const childProps: ChildProps = {
    bytes,
    structure,
    onReady: () => {
      setReadyVersion((value) => value + 1);
      if (childRef.current) onReadyPropRef.current?.(apiRef.current);
    },
  };

  const runFocus = useCallback((target: PreviewFocusInput): PreviewFocusResult => {
    const child = childRef.current;
    let result: PreviewFocusResult;
    if (kindRef.current === 'xlsx' || kindRef.current === 'image' || !child) {
      result = unsupportedFocusResult(kindRef.current);
    } else {
      result = child.focus(target);
    }
    onFocusResultRef.current?.(result);
    return result;
  }, []);

  const apiRef = useRef<DocumentPreviewHandle>({
    focusAnchor: (target) => runFocus(target),
    clearFocus: () => { childRef.current?.clear(); },
  });
  apiRef.current = {
    focusAnchor: (target) => runFocus(target),
    clearFocus: () => { childRef.current?.clear(); },
  };

  useImperativeHandle(ref, () => apiRef.current, []);

  const prevKindRef = useRef(kind);
  useEffect(() => {
    if (prevKindRef.current !== kind) {
      prevKindRef.current = kind;
      childRef.current = null;
      setReadyVersion(0);
    }
  }, [kind]);

  useEffect(() => {
    if (!props.focusAnchor) {
      if (readyVersion > 0) childRef.current?.clear();
      return;
    }
    if (kind === 'xlsx' || kind === 'image') {
      runFocus(props.focusAnchor);
      return;
    }
    if (readyVersion === 0) return;
    runFocus(props.focusAnchor);
  }, [props.focusAnchor, readyVersion, kind, runFocus]);

  if (kind === 'xlsx') {
    return (
      <div className="contract-doc-preview contract-doc-preview--txt" data-testid="document-preview" data-kind="xlsx">
        Excel 表格暂不支持内嵌预览；可导出后用 Excel 打开，或让智能体用 document.read 解析。
      </div>
    );
  }
  if (kind === 'txt') {
    const text = structure ? structure.text : decodeTxt(bytes);
    return <TxtPreview ref={childRef} {...childProps} text={text} />;
  }
  if (kind === 'pdf') return <PdfPreview ref={childRef} {...childProps} />;
  if (kind === 'image') return <ImagePreview ref={childRef} {...childProps} />;
  return <DocxPreview ref={childRef} {...childProps} />;
});
