/**
 * 页级缺口（`pagesWithoutText`）与 `contentGaps` 是两件不同的事，本文件把边界钉死：
 *
 * 1. 页级文案**只**来自平台的 `pagesWithoutText`：字段缺失（老服务端）与 `[]`（平台比过）都什么都不说，
 *    绝不拿 `pageCount` 减已出现页号兜底——那个减法把「我们不知道」写成「第 3 页缺字」。
 * 2. 公告组永远没有页级信息：契约只对 `source=attachment` 下发，即使字段意外带了也不显示。
 * 3. 原文正文里页级标记是 `[data-page-gap]`，与 `[data-doc-gap]`（只由 `contentGaps` 产生）分开；
 *    依据区里两者各占一句，不合并；页级有洞时主行不许说「未发现缺失」。
 *
 * 为什么单独一个文件：这一轮的核心是**否定式断言**（没有 `pagesWithoutText` 就不许出现页级文案），
 * 放进 `tender-radar-document.test.tsx` 会被「正文分区」的用例淹没，红的时候看不出是哪条契约破了。
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DocumentPage, TenderAttachment, TenderDetail, TenderDocument } from '@sparkii/connectors';
import { RadarDetail, type DetailActions } from '../agents/tender-radar/surface/components/radar-detail.js';

const ATTACHMENT_ID = 'att-1';
const NO_EXTRACTABLE_TEXT = '没有可提取的文字';

const baseItem: TenderDetail = {
  id: 'PG1', title: '页级缺口商机', kind: 'announcement', buyer: '采购单位', region: '广州', category: '直饮水',
  deadline: '2099-01-01', publishedAt: '2026-12-01', updatedAt: '2026-12-01', version: 1, sources: [],
  summary: '', hasDetail: false, privacy: 'team', attachments: [], versions: [],
};

const attachmentRow: TenderAttachment = {
  id: ATTACHMENT_ID, name: 'score.pdf', contentType: 'application/pdf', size: 2048, parseStatus: 'parsed',
  pageCount: 3, displayName: '评分办法',
};

/** 附件 chunk：平台对同一附件组的每条 chunk 都带 `pageCount`（有页级信号时也带 `pagesWithoutText`）。 */
function attachmentChunk(page: number, text: string, without?: readonly number[]): DocumentPage {
  return {
    page,
    text,
    source: 'attachment',
    attachmentId: ATTACHMENT_ID,
    pageCount: 3,
    ord: page,
    ...(without === undefined ? {} : { pagesWithoutText: [...without] }),
  };
}

function announcementChunk(page: number, text: string, paragraph: number, extra: Partial<DocumentPage> = {}): DocumentPage {
  return { page, text, source: 'announcement', paragraph, ord: page, ...extra };
}

function actions(document: TenderDocument): DetailActions {
  return {
    generate: vi.fn(), cancel: vi.fn(), export: vi.fn(), share: vi.fn(), claim: vi.fn(), status: vi.fn(),
    feedback: vi.fn(), saveNote: vi.fn(async () => undefined), deleteNote: vi.fn(async () => undefined),
    loadOriginal: vi.fn(async () => document), loadTimeline: vi.fn(async () => []), loadCases: vi.fn(async () => ({ items: [] })),
    readAttachment: vi.fn(async () => ({ name: 'x', bytes: new Uint8Array() })),
    openAttachment: vi.fn(async () => undefined), saveAttachment: vi.fn(async () => undefined),
    loadContact: vi.fn(async () => ({})), deleteContact: vi.fn(async () => undefined),
  };
}

async function openOriginal(document: TenderDocument): Promise<HTMLElement> {
  const item = { ...baseItem, attachments: [attachmentRow] };
  render(<RadarDetail
    item={item} items={[item]} notes={[]} analysis={null} progress={null} busy={false} error={null}
    onError={vi.fn()} onSelect={vi.fn()} actions={actions(document)} localContactAvailable={false}
  />);
  fireEvent.click(screen.getByRole('tab', { name: /^招标原文/ }));
  return screen.findByTestId('document-body');
}

/** 原文正文里的页级标记（弱色，独立于 `[data-doc-gap]`）。 */
function pageGapMarkers(body: HTMLElement): string[] {
  return [...body.querySelectorAll('[data-page-gap]')].map((node) => node.textContent ?? '');
}

/** 依据区主行（`依据：…` 那一句）。 */
function basisLine(): HTMLElement {
  return screen.getByTestId('evidence-basis');
}

/** 依据区第二行（页级独立句子）；没有就不该存在。 */
function basisSecondLine(): HTMLElement | null {
  return screen.queryByTestId('evidence-page-gap');
}

afterEach(cleanup);

describe('page gaps · only the platform field produces them', () => {
  it('marks the page the platform reports as having no extractable text', async () => {
    const body = await openOriginal({
      tenderId: 'PG1',
      pages: [attachmentChunk(1, '第一页正文', [3]), attachmentChunk(2, '第二页正文', [3])],
      status: 'ok',
      contentGaps: [],
    });

    expect(pageGapMarkers(body)).toEqual(['第 3 页没有可提取的文字']);
    // 页级事实不是段内缺口：`[data-doc-gap]` 只能由 contentGaps 产生。
    expect(body.querySelector('[data-doc-gap]')).toBeNull();
    // 正文照常渲染被抽到的那两页。
    expect(body.textContent).toContain('第一页正文');
    expect(body.textContent).toContain('第二页正文');
  });

  it('says nothing when the platform sends an empty page list', async () => {
    const body = await openOriginal({
      tenderId: 'PG1',
      pages: [attachmentChunk(1, '第一页正文', []), attachmentChunk(2, '第二页正文', []), attachmentChunk(3, '第三页正文', [])],
      status: 'ok',
      contentGaps: [],
    });

    expect(pageGapMarkers(body)).toEqual([]);
    // `[]` 也不许升级成正面结论（「各页都有文字」这类背书我们不做）。
    expect(body.textContent).not.toContain(NO_EXTRACTABLE_TEXT);
  });

  // 本文件最关键的一条否定式断言：删掉它，实现就会退回「pageCount - 已出现页」的减法兜底。
  // 变异探针验证过（docs/operations/mutation-audit.md）——重写这个用例后需要重新探针。
  it('never derives page gaps from pageCount when the platform sends no page field', async () => {
    const body = await openOriginal({
      tenderId: 'PG1',
      pages: [attachmentChunk(1, '第一页正文'), attachmentChunk(2, '第二页正文')],
      status: 'ok',
      contentGaps: [],
    });

    expect(pageGapMarkers(body)).toEqual([]);
    expect(body.textContent).not.toContain(NO_EXTRACTABLE_TEXT);
    expect(body.textContent).not.toContain('第 3 页');
    // 依据区同样一个字都不许补。
    expect(basisLine().textContent).toContain('原文未发现缺失');
    expect(basisLine().textContent).not.toContain(NO_EXTRACTABLE_TEXT);
    expect(basisSecondLine()).toBeNull();
  });

  it('never shows page-level information for the announcement group', async () => {
    const body = await openOriginal({
      tenderId: 'PG1',
      // 公告正文没有分页概念（契约不下发 pageCount / pagesWithoutText）；这里故意让字段出现，
      // 渲染层也必须忽略——公告组永远不做页级核对。
      pages: [announcementChunk(1, '公告第一段', 1, { pagesWithoutText: [2] }), announcementChunk(2, '公告第二段', 2, { pagesWithoutText: [2] })],
      status: 'ok',
      contentGaps: [],
    });

    expect(pageGapMarkers(body)).toEqual([]);
    expect(body.textContent).not.toContain(NO_EXTRACTABLE_TEXT);
    expect(basisLine().textContent).not.toContain(NO_EXTRACTABLE_TEXT);
    expect(basisSecondLine()).toBeNull();
  });

  it('keeps the platform order out of the copy: ascending pages with a Chinese separator', async () => {
    const body = await openOriginal({
      tenderId: 'PG1',
      pages: [attachmentChunk(1, '第一页正文', [5, 2]), attachmentChunk(3, '第三页正文', [5, 2]), attachmentChunk(4, '第四页正文', [5, 2])],
      status: 'ok',
      contentGaps: [],
    });

    expect(pageGapMarkers(body)).toEqual(['第 2、5 页没有可提取的文字']);
    expect(pageGapMarkers(body)[0]).not.toContain('2,5');
  });
});

describe('page gaps · separate sentences in the evidence area', () => {
  it('promotes the page fact to the main line instead of claiming nothing is missing', async () => {
    await openOriginal({
      tenderId: 'PG1',
      pages: [attachmentChunk(1, '第一页正文', [3]), attachmentChunk(2, '第二页正文', [3])],
      status: 'ok',
      contentGaps: [],
    });

    // 核心否定式断言：页级有洞时主行不许背书「未发现缺失」。
    expect(basisLine().textContent).toBe('依据：原文已加载，第 3 页没有可提取的文字');
    expect(basisLine().textContent).not.toContain('未发现缺失');
    // 这一档只有一句（页级事实已经提到主行），不再多一行。
    expect(basisSecondLine()).toBeNull();
  });

  it('keeps the content gap count and the page fact on two independent lines', async () => {
    const body = await openOriginal({
      tenderId: 'PG1',
      pages: [
        announcementChunk(1, '公告第一段', 1),
        announcementChunk(2, '公告第二段', 2),
        attachmentChunk(1, '第一页正文', [3]),
        attachmentChunk(2, '第二页正文', [3]),
      ],
      status: 'ok',
      contentGaps: [{ source: 'announcement', ord: 2, paragraph: 1 }],
    });

    // 正文里两个标记各出现一次，互不冒充。
    expect(body.querySelectorAll('[data-doc-gap]')).toHaveLength(1);
    expect(pageGapMarkers(body)).toEqual(['第 3 页没有可提取的文字']);
    const gapText = body.querySelector('[data-doc-gap]')!.textContent ?? '';
    expect(gapText).not.toContain(NO_EXTRACTABLE_TEXT);
    expect(pageGapMarkers(body)[0]).not.toContain('内容缺失');

    // 依据区：主行只说 contentGaps 的处数（N 只来自平台），页级事实是第二行独立句子。
    expect(basisLine().textContent).toBe('依据：原文有缺失（1 处）');
    expect(basisLine().textContent).not.toContain(NO_EXTRACTABLE_TEXT);
    const second = basisSecondLine();
    expect(second?.textContent).toBe('另有 1 页没有可提取的文字（第 3 页）');
    expect(second?.textContent).not.toContain('内容缺失');
  });
});
