import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import { createRef } from 'react';

const pdfItems: Record<number, Array<Record<string, unknown>>> = {
  1: [
    { str: 'First page payment clause', transform: [12, 0, 0, 12, 72, 720], width: 150, height: 12, itemIndex: 0 },
    { str: 'Shared clause on every page', transform: [12, 0, 0, 12, 72, 700], width: 180, height: 12, itemIndex: 1 },
  ],
  2: [
    { str: 'Second page delivery clause', transform: [12, 0, 0, 12, 72, 720], width: 160, height: 12, itemIndex: 0 },
    { str: 'Shared clause on every page', transform: [12, 0, 0, 12, 72, 700], width: 180, height: 12, itemIndex: 1 },
  ],
};

vi.mock('pdfjs-dist', () => ({
  getDocument: () => ({
    promise: Promise.resolve({
      numPages: 2,
      getPage: async (pageNumber: number) => ({
        getViewport: ({ scale = 1 }: { scale?: number }) => ({
          width: 612 * scale,
          height: 792 * scale,
          scale,
          transform: [scale, 0, 0, -scale, 0, 792 * scale],
        }),
        getTextContent: async () => ({ items: pdfItems[pageNumber] ?? [] }),
        render: () => ({ promise: Promise.resolve() }),
      }),
    }),
  }),
  GlobalWorkerOptions: { workerSrc: '' },
}));
vi.mock('pdfjs-dist/build/pdf.worker.min.mjs', () => ({}));

import { DocumentPreview, type DocumentPreviewHandle } from '../agents/contract-review/surface/DocumentPreview.js';

const scrollSpy = vi.fn();
const originalScroll = HTMLElement.prototype.scrollIntoView;

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
  scrollSpy.mockReset();
  HTMLElement.prototype.scrollIntoView = originalScroll;
});

describe('DocumentPreview PDF text layer + focus (mocked pdf.js)', () => {
  it('builds transparent text-layer spans from getTextContent + viewport and highlights/jumps to page', async () => {
    HTMLElement.prototype.scrollIntoView = scrollSpy;
    const ref = createRef<DocumentPreviewHandle>();
    const onFocusResult = vi.fn();
    render(
      <DocumentPreview
        ref={ref}
        kind="pdf"
        bytes={new Uint8Array([1, 2, 3]).buffer}
        focusAnchor={{ quote: 'Second page delivery clause' }}
        onFocusResult={onFocusResult}
      />,
    );
    await waitFor(() => expect(onFocusResult).toHaveBeenCalled());
    const result = onFocusResult.mock.calls.at(-1)?.[0];
    expect(result.status).toBe('located');
    expect(result.page).toBe(2);
    expect(result.highlighted).toBe(true);

    const wrappers = document.querySelectorAll('[data-pdf-page-wrap]');
    expect(wrappers).toHaveLength(2);
    const page2 = document.querySelector('[data-pdf-page-wrap="2"]')!;
    expect(page2).toBeTruthy();
    const spans2 = page2.querySelectorAll('[data-pdf-text-item]');
    expect(spans2).toHaveLength(2);
    const span = spans2[0] as HTMLElement;
    const scale = 240 / 612;
    expect(span.style.color).toBe('transparent');
    expect(parseFloat(span.style.left)).toBeCloseTo(72 * scale, 3);
    expect(parseFloat(span.style.top)).toBeCloseTo(60 * scale, 3);
    expect(parseFloat(span.style.fontSize)).toBeCloseTo(12 * scale, 3);
    expect(parseFloat(span.style.width)).toBeCloseTo(160 * scale, 3);

    expect(page2.querySelector('[data-testid="doc-highlight"]')?.textContent).toBe('Second page delivery clause');
    expect(scrollSpy).toHaveBeenCalled();

    // 跨页重复 quote → 多匹配不确定，不伪造高亮
    const ambiguous = ref.current!.focusAnchor({ quote: 'Shared clause on every page' });
    expect(ambiguous.status).toBe('ambiguous');
    expect(ambiguous.uncertain).toBe(true);
    expect(ambiguous.matchCount).toBe(2);
    expect(document.querySelectorAll('[data-testid="doc-highlight"]').length).toBe(0);

    // 页级 anchor：无文本可匹配时仍跳页，不伪造高亮
    const pageOnly = ref.current!.focusAnchor({ anchor: { page: 1, charStart: 0, charEnd: 0 } });
    expect(pageOnly.status).toBe('located');
    expect(pageOnly.page).toBe(1);
    expect(pageOnly.highlighted).toBe(false);
    ref.current!.clearFocus();
    expect(document.querySelectorAll('[data-testid="doc-highlight"]').length).toBe(0);
  });
});
