import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { createRef } from 'react';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDocxWithStructure } from '@sparkii/connectors';
import { DocumentPreview, type DocumentPreviewHandle } from '../agents/contract-review/surface/DocumentPreview.js';
import {
  buildNormalizedText,
  computePdfTextLayerSpan,
  focusDocxDom,
  focusPdfDom,
  focusTxtDom,
  normalizeMatchText,
} from '../agents/contract-review/surface/document-focus.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, 'fixtures');
const spikeDocxDir = join(fixtures, 'contract-review', 'spike', 'docx');

const scrollSpy = vi.fn();
const originalScroll = HTMLElement.prototype.scrollIntoView;

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
  scrollSpy.mockReset();
  HTMLElement.prototype.scrollIntoView = originalScroll;
});

function arrayBufferOf(buf: Buffer): ArrayBuffer {
  const copy = new Uint8Array(buf.length);
  copy.set(buf);
  return copy.buffer;
}

async function renderDocxDom(filePath: string, options: Record<string, unknown> = {}): Promise<HTMLDivElement> {
  const { renderAsync } = await import('docx-preview');
  const root = document.createElement('div');
  document.body.appendChild(root);
  await renderAsync(arrayBufferOf(readFileSync(filePath)), root, undefined, {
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
    ...options,
  });
  return root;
}

function highlightedText(root: ParentNode): string {
  return Array.from(root.querySelectorAll('[data-testid="doc-highlight"]'))
    .map((el) => el.textContent ?? '')
    .join('');
}

describe('document focus normalization and PDF geometry', () => {
  it('normalizes NFKC/whitespace and maps normalized offsets back to raw offsets', () => {
    expect(normalizeMatchText('Ａ 条款\n\t第七条')).toBe('A条款第七条');
    const built = buildNormalizedText('甲 方（Ａ）\n条款');
    expect(built.normalized).toBe('甲方(A)条款');
    const idx = built.normalized.indexOf('(A)');
    expect(built.rawStarts[idx]).toBeGreaterThan(0);
    expect(built.rawStarts[idx]).toBeLessThan(built.rawEnds[idx]!);
  });

  it('computes PDF text layer coordinates from real fixture transform/width/viewport', async () => {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const buf = readFileSync(join(fixtures, 'electronic.pdf'));
    const doc = await pdfjs.getDocument({ data: new Uint8Array(buf) }).promise;
    const page = await doc.getPage(1);
    const viewport = page.getViewport({ scale: 1 });
    const content = await page.getTextContent();
    const raw = content.items[0] as {
      str: string;
      transform: number[];
      width: number;
      height: number;
    };
    const item = {
      str: String(raw.str),
      transform: raw.transform,
      width: raw.width,
      height: raw.height,
      hasEOL: true,
      itemIndex: 0,
    };
    const span = computePdfTextLayerSpan(item, viewport as never, 1);
    expect(span.text).toContain('selectable electronic contract');
    expect(span.left).toBeCloseTo(72, 5);
    expect(span.top).toBeCloseTo(60, 5);
    expect(span.fontSize).toBeCloseTo(12, 5);
    expect(span.width).toBeCloseTo(456.18, 1);

    const half = page.getViewport({ scale: 0.5 });
    const scaled = computePdfTextLayerSpan(item, half as never, 1);
    expect(scaled.left).toBeCloseTo(36, 5);
    expect(scaled.top).toBeCloseTo(30, 5);
    expect(scaled.fontSize).toBeCloseTo(6, 5);
    expect(scaled.width).toBeCloseTo(228.09, 1);
  });
});

describe('docx DOM text matching (T2 normalization discipline)', () => {
  it('locates a footnote-adjacent quote after removing <sup> and only inside body article', async () => {
    const buf = readFileSync(join(spikeDocxDir, '02-header-footer-footnote.docx'));
    const parsed = await parseDocxWithStructure(buf);
    const root = await renderDocxDom(join(spikeDocxDir, '02-header-footer-footnote.docx'));
    const result = focusDocxDom(root, {
      quote: '本合同项下的技术资料包括设计图纸、接口文档及测试报告。',
    }, parsed.structure);
    expect(result.status).toBe('located');
    expect(result.uncertain).toBe(false);
    expect(result.highlighted).toBe(true);
    expect(result.blockId).toBeTruthy();
    expect(highlightedText(root)).toBe('本合同项下的技术资料包括设计图纸、接口文档及测试报告。');

    // 页眉、页脚、脚注正文不在 canonical/正文 article 中，不得命中也不得伪造高亮
    const header = focusDocxDom(root, { quote: '合同编号：HT-2027-001（页眉）' });
    expect(header.status).toBe('not_found');
    expect(header.highlighted).toBe(false);
    expect(root.querySelectorAll('[data-testid="doc-highlight"]').length).toBe(0);

    const footer = focusDocxDom(root, { quote: '第 1 页（页脚）' });
    expect(footer.status).toBe('not_found');

    const footnote = focusDocxDom(root, { quote: '脚注：技术资料定义以附件一为准。' });
    expect(footnote.status).toBe('not_found');
  });

  it('prefers exact table cell (td p) over tr and highlights the cell only', async () => {
    const root = await renderDocxDom(join(spikeDocxDir, '01-table-merged.docx'));
    const result = focusDocxDom(root, { quote: '服务器主机' });
    expect(result.status).toBe('located');
    expect(result.uncertain).toBe(false);
    expect(highlightedText(root)).toBe('服务器主机');
    const merged = focusDocxDom(root, { quote: '1' });
    expect(merged.status).toBe('located');
    expect(highlightedText(root)).toBe('1');
    const sentence = focusDocxDom(root, {
      quote: '交货日期为 2027 年 5 月 20 日，验收日期为 2027 年 5 月 10 日。',
    });
    expect(sentence.status).toBe('located');
  });

  it('strips <del> when tracked changes are rendered (or keeps renderChanges:false canonical match)', async () => {
    const root = await renderDocxDom(
      join(spikeDocxDir, '03-tracked-changes-comments.docx'),
      { renderChanges: true, renderComments: true },
    );
    expect(root.querySelector('del')?.textContent ?? '').toContain('15 日');
    const result = focusDocxDom(root, { quote: '第三条 付款：乙方应在验收后 30 日 内开具发票。' });
    expect(result.status).toBe('located');
    expect(result.highlighted).toBe(true);
    expect(highlightedText(root)).toContain('30 日');
    expect(highlightedText(root)).not.toContain('15 日');
  });

  it('returns uncertain markers on multiple matches / missing text and never fakes a highlight', () => {
    const root = document.createElement('div');
    root.innerHTML = '<article><p>重复条款</p><p>重复条款</p><p>唯一条款</p></article>';
    const multi = focusDocxDom(root, { quote: '重复条款' });
    expect(multi.status).toBe('ambiguous');
    expect(multi.uncertain).toBe(true);
    expect(multi.matchCount).toBe(2);
    expect(multi.highlighted).toBe(false);
    expect(root.querySelectorAll('[data-testid="doc-highlight"]').length).toBe(0);

    const missing = focusDocxDom(root, { quote: '不存在的条款' });
    expect(missing.status).toBe('not_found');
    expect(missing.uncertain).toBe(true);
    expect(missing.highlighted).toBe(false);
    expect(root.querySelectorAll('[data-testid="doc-highlight"]').length).toBe(0);

    const found = focusDocxDom(root, { quote: '唯一条款', tone: 'accepted' });
    expect(found.status).toBe('located');
    const mark = root.querySelector('[data-testid="doc-highlight"]');
    expect(mark?.getAttribute('data-tone')).toBe('accepted');
  });

  it('resolves offset-only anchors via structure.text slice and matches DOM uniquely', async () => {
    const buf = readFileSync(join(spikeDocxDir, '04-plain-paragraphs.docx'));
    const parsed = await parseDocxWithStructure(buf);
    const quote = '付款节点为预付款 30%、验收款 60%、质保金 10%。';
    const charStart = parsed.text.indexOf(quote);
    expect(charStart).toBeGreaterThanOrEqual(0);
    const root = await renderDocxDom(join(spikeDocxDir, '04-plain-paragraphs.docx'));
    const result = focusDocxDom(
      root,
      { anchor: { charStart, charEnd: charStart + quote.length } },
      parsed.structure,
    );
    expect(result.status).toBe('located');
    expect(result.charStart).toBe(charStart);
    expect(result.charEnd).toBe(charStart + quote.length);
    expect(highlightedText(root)).toBe(quote);
  });
});

describe('DocumentPreview focusAnchor API', () => {
  it('supports focusAnchor prop for docx and reports result via onFocusResult', async () => {
    const bytes = arrayBufferOf(readFileSync(join(spikeDocxDir, '04-plain-paragraphs.docx')));
    const onFocusResult = vi.fn();
    render(
      <DocumentPreview
        kind="docx"
        bytes={bytes}
        focusAnchor={{ quote: '付款节点为预付款 30%、验收款 60%、质保金 10%。' }}
        onFocusResult={onFocusResult}
      />,
    );
    await waitFor(() => expect(onFocusResult).toHaveBeenCalled());
    const result = onFocusResult.mock.calls.at(-1)?.[0];
    expect(result.status).toBe('located');
    await waitFor(() => expect(screen.getAllByTestId('doc-highlight').length).toBeGreaterThan(0));
    expect(screen.getAllByTestId('doc-highlight').map((el) => el.textContent).join(''))
      .toBe('付款节点为预付款 30%、验收款 60%、质保金 10%。');
  });

  it('exposes imperative focusAnchor/clearFocus handle on ready', async () => {
    const bytes = arrayBufferOf(readFileSync(join(spikeDocxDir, '03-tracked-changes-comments.docx')));
    const ref = createRef<DocumentPreviewHandle>();
    let ready = false;
    render(
      <DocumentPreview
        ref={ref}
        kind="docx"
        bytes={bytes}
        onReady={() => { ready = true; }}
      />,
    );
    await waitFor(() => expect(ready).toBe(true));
    const result = ref.current!.focusAnchor({ quote: '验收标准以甲方书面确认为准。' });
    expect(result.status).toBe('located');
    expect(screen.getAllByTestId('doc-highlight').length).toBeGreaterThan(0);
    ref.current!.clearFocus();
    expect(screen.queryAllByTestId('doc-highlight').length).toBe(0);
  });

  it('supports txt quote and offset focus using rendered structure text', async () => {
    const text = '第一条 定义\n第二条 付款：验收后 30 日内支付。';
    const structure = {
      parserVersion: 'doc-struct-v1',
      text,
      blocks: [
        { id: 'b1', kind: 'paragraph' as const, paragraph: 0, charStart: 0, charEnd: 7, text: '第一条 定义' },
        { id: 'b2', kind: 'paragraph' as const, paragraph: 1, charStart: 8, charEnd: text.length, text: text.slice(8) },
      ],
    };
    const bytes = new TextEncoder().encode('这不是 canonical text').buffer;
    const onFocusResult = vi.fn();
    const { ref, unmount } = (() => {
      const r = createRef<DocumentPreviewHandle>();
      const rendered = render(
        <DocumentPreview
          ref={r}
          kind="txt"
          bytes={bytes}
          structure={structure}
          onFocusResult={onFocusResult}
        />,
      );
      return { ref: r, unmount: rendered.unmount };
    })();
    const preview = screen.getByTestId('document-preview');
    expect(preview.textContent).toBe(text);

    const quoteResult = ref.current!.focusAnchor({ quote: '验收后 30 日内支付。' });
    expect(quoteResult.status).toBe('located');
    expect(screen.getAllByTestId('doc-highlight').map((el) => el.textContent).join('')).toBe('验收后 30 日内支付。');

    const offsetResult = ref.current!.focusAnchor({ charStart: 0, charEnd: 6 });
    expect(offsetResult.status).toBe('located');
    expect(offsetResult.charStart).toBe(0);
    expect(offsetResult.charEnd).toBe(6);
    expect(screen.getAllByTestId('doc-highlight').map((el) => el.textContent).join('')).toBe('第一条 定义');

    const multiText = '重复 重复';
    const multiRoot = document.createElement('pre');
    multiRoot.textContent = multiText;
    const multi = focusTxtDom(multiRoot, { quote: '重复' });
    expect(multi.status).toBe('ambiguous');
    expect(multi.uncertain).toBe(true);
    unmount();
  });
});

describe('PDF text layer focus', () => {
  function makePdfDom(pages: Array<{ page: number; items?: string[]; textOnly?: string }>): HTMLDivElement {
    const root = document.createElement('div');
    for (const page of pages) {
      const wrap = document.createElement('div');
      wrap.setAttribute('data-pdf-page', String(page.page));
      wrap.setAttribute('data-pdf-page-wrap', String(page.page));
      wrap.scrollIntoView = scrollSpy;
      if (page.textOnly) {
        wrap.textContent = page.textOnly;
      } else {
        const layer = document.createElement('div');
        layer.className = 'contract-doc-text-layer';
        for (const [index, str] of (page.items ?? []).entries()) {
          const span = document.createElement('span');
          span.setAttribute('data-pdf-text-item', String(index));
          span.setAttribute('data-pdf-page', String(page.page));
          span.textContent = str;
          layer.appendChild(span);
        }
        wrap.appendChild(layer);
      }
      root.appendChild(wrap);
    }
    return root;
  }

  it('jumps to page and highlights unique quote across a page text layer', () => {
    const root = makePdfDom([
      { page: 1, items: ['First page payment clause'] },
      { page: 2, items: ['Second page payment clause'] },
    ]);
    const result = focusPdfDom(root, { quote: 'Second page payment clause', page: 3 });
    // 指定第 3 页未渲染 → 不伪造结果
    expect(result.status).toBe('not_found');
    expect(result.uncertain).toBe(true);

    const found = focusPdfDom(root, {
      quote: 'Second page payment clause',
      anchor: { page: 2, charStart: 0, charEnd: 28 },
    });
    expect(found.status).toBe('located');
    expect(found.page).toBe(2);
    expect(found.highlighted).toBe(true);
    expect(highlightedText(root)).toBe('Second page payment clause');
    expect(scrollSpy).toHaveBeenCalled();
    const wrap2 = root.querySelector('[data-pdf-page="2"]');
    expect(wrap2).not.toBeNull();
  });

  it('returns ambiguous on multi-page duplicate quotes without faking a highlight', () => {
    const root = makePdfDom([
      { page: 1, items: ['同样的付款条款'] },
      { page: 2, items: ['同样的付款条款'] },
    ]);
    const result = focusPdfDom(root, { quote: '同样的付款条款' });
    expect(result.status).toBe('ambiguous');
    expect(result.uncertain).toBe(true);
    expect(result.matchCount).toBe(2);
    expect(result.highlighted).toBe(false);
    expect(root.querySelectorAll('[data-testid="doc-highlight"]').length).toBe(0);
  });

  it('degrades to page-level anchor when there is no text layer (OCR/scanned, no bbox)', () => {
    const root = makePdfDom([{ page: 1 }, { page: 2 }]);
    const result = focusPdfDom(root, { anchor: { page: 2, charStart: 10, charEnd: 20 } });
    expect(result.status).toBe('located');
    expect(result.pageOnly).toBe(true);
    expect(result.highlighted).toBe(false);
    expect(result.page).toBe(2);
    expect(scrollSpy).toHaveBeenCalled();
    expect(root.querySelectorAll('[data-testid="doc-highlight"]').length).toBe(0);
  });

  it('returns not_found when text layer exists but quote does not match', () => {
    const root = makePdfDom([{ page: 1, items: ['Only this clause'] }]);
    const result = focusPdfDom(root, { quote: '不存在的条款', page: 1 });
    expect(result.status).toBe('not_found');
    expect(result.uncertain).toBe(true);
    expect(result.highlighted).toBe(false);
  });
});
