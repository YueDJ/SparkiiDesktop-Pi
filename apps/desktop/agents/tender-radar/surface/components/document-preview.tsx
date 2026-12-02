/**
 * In-app preview for tender attachments (PDF / Word / image / text).
 *
 * Forked from the contract-review surface on purpose: the radar agent owns its own
 * preview so a contract-review restyle cannot break the radar attachment tab.
 */
import { useEffect, useMemo, useRef } from 'react';
import { diagChunkFailure } from '../../../../src/platform/surface-diagnostics.js';

export type PreviewKind = 'pdf' | 'docx' | 'txt' | 'image';

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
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
  if (kind === 'image') return '图片';
  return 'TXT';
}

export function previewKindOf(name?: string | null, contentType?: string | null): PreviewKind | null {
  const lower = (name ?? '').toLowerCase();
  if (lower.endsWith('.pdf') || contentType === 'application/pdf') return 'pdf';
  if (/\.docx?$/.test(lower) || contentType?.includes('word')) return 'docx';
  if (/\.rtf$/.test(lower) || contentType === 'application/rtf' || contentType === 'text/rtf') return 'txt';
  if (/\.(png|jpe?g|webp|gif|bmp|tiff?)$/.test(lower) || contentType?.startsWith('image/')) return 'image';
  if (/\.(txt|csv|md|json|log|xml|html?)$/.test(lower) || contentType?.startsWith('text/')) return 'txt';
  return null;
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

function PdfPreview({ bytes }: { bytes: ArrayBuffer }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    let cancelled = false;
    root.replaceChildren();
    void (async () => {
      try {
        const pdfjs = await import('pdfjs-dist');
        // Import the worker into this thread: Electron's file:// origin is "null",
        // so a module Worker is blocked on Windows.
        await import('pdfjs-dist/build/pdf.worker.min.mjs');
        const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes.slice(0)) }).promise;
        if (cancelled) return;
        for (let i = 1; i <= doc.numPages; i++) {
          const page = await doc.getPage(i);
          if (cancelled) return;
          const base = page.getViewport({ scale: 1 });
          const width = Math.max(root.clientWidth - 8, 240);
          const viewport = page.getViewport({ scale: width / base.width });
          const canvas = document.createElement('canvas');
          canvas.width = Math.floor(viewport.width);
          canvas.height = Math.floor(viewport.height);
          canvas.className = 'radar-doc-page';
          canvas.setAttribute('aria-label', `第 ${i} 页`);
          canvas.setAttribute('role', 'img');
          root.append(canvas);
          const ctx = canvas.getContext('2d');
          if (!ctx) continue;
          await page.render({ canvas, canvasContext: ctx, viewport }).promise;
        }
      } catch (error) {
        diagChunkFailure('pdfjs-dist', error);
        if (!cancelled) root.textContent = '无法渲染该 PDF。';
      }
    })();
    return () => { cancelled = true; };
  }, [bytes]);
  return <div ref={ref} className="radar-doc-preview radar-doc-preview--pdf" data-testid="radar-document-preview" data-kind="pdf" />;
}

function DocxPreview({ bytes }: { bytes: ArrayBuffer }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    let cancelled = false;
    root.replaceChildren();
    void (async () => {
      try {
        const { renderAsync } = await import('docx-preview');
        if (cancelled) return;
        await renderAsync(bytes, root, undefined, {
          className: 'radar-docx', inWrapper: true, ignoreWidth: true, breakPages: true,
          renderHeaders: true, renderFooters: true, renderFootnotes: true, renderEndnotes: true,
        });
      } catch (error) {
        diagChunkFailure('docx-preview', error);
        if (!cancelled) root.textContent = '无法渲染该 Word 文档。';
      }
    })();
    return () => { cancelled = true; };
  }, [bytes]);
  return <div ref={ref} className="radar-doc-preview radar-doc-preview--docx" data-testid="radar-document-preview" data-kind="docx" />;
}

function ImagePreview({ bytes }: { bytes: ArrayBuffer }) {
  const url = useMemo(() => URL.createObjectURL(new Blob([bytes])), [bytes]);
  useEffect(() => () => URL.revokeObjectURL(url), [url]);
  return (
    <div className="radar-doc-preview radar-doc-preview--image" data-testid="radar-document-preview" data-kind="image">
      <img src={url} alt="" />
    </div>
  );
}

export function DocumentPreview(props: { kind: PreviewKind; bytes: ArrayBuffer }) {
  if (props.kind === 'txt') {
    return (
      <pre className="radar-doc-preview radar-doc-preview--txt" data-testid="radar-document-preview" data-kind="txt">
        {decodeTxt(props.bytes)}
      </pre>
    );
  }
  if (props.kind === 'pdf') return <PdfPreview bytes={props.bytes} />;
  if (props.kind === 'image') return <ImagePreview bytes={props.bytes} />;
  return <DocxPreview bytes={props.bytes} />;
}
