/**
 * 原文页的**两种 wire 形状**与 `status` 三值（契约 `contract-v1-detail-delivery.md` §1 / §1.4 / §1.5）。
 *
 * 为什么单独一个文件：平台 `#54/#56` 把 `/document` 的 `pages[]` 从「一页一条」改成
 * 「一个 chunk 一条」并加了 `source` / `status` / `contentGaps` / `pagesWithoutText`。
 * 生产部署是两步走的，所以同一份内容会以两种形状出现，而**用户看到的正文必须一样**。
 *
 * 本文件的断言分三类：
 * 1. **形状探测 + parity**：同一份内容的新旧两种形状 → 正文逐字相同、不出现「第 0 页」、
 *    不出现我们自己编的缺口。段头允许不同（旧形状只有页号，那是它唯一的结构）。
 * 2. **`status` 三值**：`missing` / `outdated` 各有自己的文案与出口，**不许**显示成空列表；
 *    `outdated` 必须写明「看不到旧版内容」，不许假装能打开。
 * 3. **两条独立事实（§1.5）**：`document.status=missing` 与 `warnings[].code=skipped_budget`
 *    互不替代——两边都显示，且各自单独存在时对方的文案**不出现**（反向断言）。
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Analysis, DocumentPage, TenderDetail, TenderDocument } from '@sparkii/connectors';
import { RadarDetail, type DetailActions } from '../agents/tender-radar/surface/components/radar-detail.js';
import { documentGroups } from '../agents/tender-radar/surface/model.js';

const TENDER_ID = 'DS1';

const baseItem: TenderDetail = {
  id: TENDER_ID, title: '双形状商机', kind: 'announcement', buyer: '采购单位', region: '广州', category: '直饮水',
  deadline: '2099-01-01', publishedAt: '2026-12-01', updatedAt: '2026-12-01', version: 1, sources: [],
  summary: '', hasDetail: false, privacy: 'team', attachments: [], versions: [],
};

/** 同一份内容的**新形状**：一个 chunk 一行，公告的 `page` 恒为 0。 */
const NEW_SHAPE_CONTENT: DocumentPage[] = [
  { page: 0, text: '公告第一段正文。', source: 'announcement', paragraph: 1, ord: 1 },
  { page: 0, text: '公告第二段正文。', source: 'announcement', paragraph: 2, ord: 2 },
];

/**
 * 同一份内容的**旧形状**：一页一条（公告的 chunk 在 `page 0` 上合并成一条），
 * 没有 `source` / `status` / `contentGaps`（那几项都是本批纯新增）。
 * 这正是契约 §6「改变现有行为」第 1 条描述的旧 wire 形状。
 */
const OLD_SHAPE_CONTENT: DocumentPage[] = [
  { page: 0, text: '公告第一段正文。\n\n公告第二段正文。' },
];

const newShape = (overrides: Partial<TenderDocument> = {}): TenderDocument => ({
  tenderId: TENDER_ID, pages: NEW_SHAPE_CONTENT, status: 'ok', contentGaps: [], ...overrides,
} as TenderDocument);

const oldShape = (overrides: Partial<TenderDocument> = {}): TenderDocument => ({
  tenderId: TENDER_ID, pages: OLD_SHAPE_CONTENT, ...overrides,
} as TenderDocument);

function actions(document: TenderDocument): DetailActions {
  return {
    generate: vi.fn(), cancel: vi.fn(), export: vi.fn(), share: vi.fn(), claim: vi.fn(), status: vi.fn(),
    feedback: vi.fn(), saveNote: vi.fn(async () => undefined), deleteNote: vi.fn(async () => undefined),
    loadOriginal: vi.fn(async () => document), loadTimeline: vi.fn(async () => []),
    loadCases: vi.fn(async () => ({ items: [] })),
    readAttachment: vi.fn(async () => ({ name: 'x', bytes: new Uint8Array() })),
    openAttachment: vi.fn(async () => undefined), saveAttachment: vi.fn(async () => undefined),
    loadContact: vi.fn(async () => ({})), deleteContact: vi.fn(async () => undefined),
  };
}

function skippedBudgetAnalysis(): Analysis {
  return {
    analysisId: 'AN-SB', tenderId: TENDER_ID, tenderVersion: 1, type: 'team', status: 'succeeded', version: 1,
    visibility: 'team', summary: '', sections: [{ number: 1, title: '结论', markdown: '可以投。', citations: [] }],
    citations: [], rubricVersion: 'v1', modelVersion: 'm1', triggeredBy: 'u1', createdAt: '2026-12-01T00:00:00Z',
    partial: true, warnings: [{ code: 'skipped_budget', message: '今日正文抓取额度已用完，本次详评未抓取招标原文' }],
  } as unknown as Analysis;
}

function renderDetail(document: TenderDocument, analysis: Analysis | null = null) {
  render(<RadarDetail
    item={baseItem as never} items={[baseItem as never]} notes={[]} analysis={analysis} progress={null}
    busy={false} error={null} onError={vi.fn()} onSelect={vi.fn()} actions={actions(document)} localContactAvailable={false}
  />);
  fireEvent.click(screen.getByRole('tab', { name: '团队详评' }));
}

function openTab(name: string): void {
  fireEvent.click(screen.getByRole('tab', { name }));
}

function pageText(): string {
  return globalThis.document.body.textContent ?? '';
}

/** 正文块的文字序列（不含段头、不含缺口标记）。 */
function bodyBlockTexts(container: HTMLElement): string[] {
  return [...container.querySelectorAll('p')]
    .filter((node) => !node.hasAttribute('data-doc-gap') && !node.hasAttribute('data-page-gap'))
    .map((node) => node.textContent ?? '');
}

/** 可见正文（把空白、换行塑平成一样）：形状不同，chunk 边界就不同，但字得一样。 */
function normalizedBody(container: HTMLElement): string {
  return bodyBlockTexts(container).join('').replace(/\s+/g, '');
}

/** 分区段头（顺序 + 标题）：两种形状必须给同一套分区名。 */
function groupTitles(container: HTMLElement): string[] {
  return [...container.querySelectorAll('section')].map((section) => section.querySelector('h4')?.textContent ?? '');
}

afterEach(cleanup);

describe('原文 · 形状探测与 parity', () => {
  it('detects the shape from `source` and keeps the legacy branch for payloads without it', async () => {
    renderDetail(oldShape());
    openTab('招标原文 / 公告要点');
    const legacy = await screen.findByTestId('document-body');
    expect(legacy.getAttribute('data-shape')).toBe('legacy');
    cleanup();

    renderDetail(newShape());
    openTab('招标原文 / 公告要点');
    const structured = await screen.findByTestId('document-body');
    expect(structured.getAttribute('data-shape')).toBe('structured');
  });

  it('renders the same content identically in both shapes', async () => {
    // 旧形状：**一页一条**、没有 source / status / contentGaps —— 生产今天发的就是这个。
    renderDetail(oldShape());
    openTab('招标原文 / 公告要点');
    const legacy = await screen.findByTestId('document-body');
    const legacyGroups = groupTitles(legacy);
    const legacyText = normalizedBody(legacy);
    const legacyVisible = legacy.textContent ?? '';
    cleanup();

    // 新形状：**一个 chunk 一条**、公告 page 恒为 0 —— 部署后平台发的就是这个。
    renderDetail(newShape());
    openTab('招标原文 / 公告要点');
    const structured = await screen.findByTestId('document-body');
    const structuredGroups = groupTitles(structured);
    const structuredText = normalizedBody(structured);
    const structuredVisible = structured.textContent ?? '';

    // parity 的实质：用户读到的字一样、分区名一样（chunk 怎么切是 wire 细节）。
    expect(structuredText).toBe(legacyText);
    expect(structuredText).toBe('公告第一段正文。公告第二段正文。');
    expect(structuredGroups).toEqual(legacyGroups);
    expect(structuredGroups).toEqual(['公告正文']);

    // 公告的 `page=0` 不是页码：两种形状都不许出现「第 0 页」。
    expect(structuredVisible).not.toContain('第 0 页');
    expect(legacyVisible).not.toContain('第 0 页');

    // 我们自己不编缺口：两边的缺口标记都必须为空。
    for (const body of [legacy, structured]) {
      expect(body.querySelectorAll('[data-doc-gap]')).toHaveLength(0);
      expect(body.querySelectorAll('[data-page-gap]')).toHaveLength(0);
    }
  });

  it('groups the same content the same way at the model layer', () => {
    const legacy = documentGroups(oldShape());
    const structured = documentGroups(newShape());
    expect(structured.map((group) => group.title)).toEqual(legacy.map((group) => group.title));
    expect(structured.flatMap((group) => group.blocks.map((block) => block.text)).join('').replace(/\s+/g, ''))
      .toBe(legacy.flatMap((group) => group.blocks.map((block) => block.text)).join('').replace(/\s+/g, ''));
  });
});

describe('原文 · status 三值各有自己的话与出口', () => {
  it('says “任何版本都没有正文” for missing instead of rendering an empty list', async () => {
    renderDetail(newShape({ pages: [], status: 'missing' }));
    openTab('招标原文 / 公告要点');
    const empty = await screen.findByTestId('original-empty');

    expect(empty.getAttribute('data-document-status')).toBe('missing');
    expect(empty.textContent).toContain('任何版本都没有正文');
    // 契约 §1.4：missing 时 pages 是 []，所以不许放一份空的分区列表。
    expect(screen.queryByTestId('document-body')).toBeNull();
    // 出口：可以再问一次平台（抓取完成后这里会变）。
    expect(screen.getByRole('button', { name: '刷新原文' })).toBeTruthy();
  });

  it('says the old version stays unreadable for outdated and never pretends to open it', async () => {
    renderDetail(newShape({ pages: [], status: 'outdated' }));
    openTab('招标原文 / 公告要点');
    const empty = await screen.findByTestId('original-empty');

    expect(empty.getAttribute('data-document-status')).toBe('outdated');
    expect(empty.textContent).toContain('当前版本还没有正文，旧版本有');
    expect(empty.textContent).toContain('我们这边看不到旧版内容');
    // 不许暗示「点开就能看旧版」：既没有旧版入口，也不说「已加载旧版」。
    expect(empty.textContent).not.toContain('打开旧版');
    expect(screen.queryByTestId('document-body')).toBeNull();
    expect(screen.getByRole('button', { name: '刷新原文' })).toBeTruthy();
  });

  it('lets the refresh button ask the platform again', async () => {
    const loadOriginal = vi.fn(async () => newShape({ pages: [], status: 'missing' }));
    render(<RadarDetail
      item={baseItem as never} items={[baseItem as never]} notes={[]} analysis={null} progress={null}
      busy={false} error={null} onError={vi.fn()} onSelect={vi.fn()} localContactAvailable={false}
      actions={{ ...actions(newShape({ pages: [], status: 'missing' })), loadOriginal }}
    />);
    openTab('招标原文 / 公告要点');
    await screen.findByTestId('original-empty');
    expect(loadOriginal).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '刷新原文' }));
    expect(loadOriginal).toHaveBeenCalledTimes(2);
  });
});

describe('原文 · contentGaps 与 pagesWithoutText 分两句、互不冒充', () => {
  it('shows the paragraph hole when only contentGaps is reported', async () => {
    renderDetail(newShape({
      pages: [
        { page: 0, text: '段一', source: 'announcement', paragraph: 1, ord: 1 },
        { page: 0, text: '段三', source: 'announcement', paragraph: 2, ord: 3 },
      ],
      contentGaps: [{ source: 'announcement', ord: 2 }],
    }));
    openTab('招标原文 / 公告要点');
    const body = await screen.findByTestId('document-body');

    // 断档：contentGaps 的那一处。
    expect(body.querySelectorAll('[data-doc-gap]')).toHaveLength(1);
    // 反向断言：没有 pagesWithoutText 就不许出现「第 N 页没有可提取的文字」。
    expect(body.querySelectorAll('[data-page-gap]')).toHaveLength(0);
    expect(body.textContent).not.toContain('没有可提取的文字');
  });

  it('shows the page hole when only pagesWithoutText is reported', async () => {
    renderDetail(newShape({
      pages: [
        { page: 1, text: '附件第一页', source: 'attachment', attachmentId: 'att-1', pageCount: 4, pagesWithoutText: [3], ord: 1 },
        { page: 2, text: '附件第二页', source: 'attachment', attachmentId: 'att-1', pageCount: 4, pagesWithoutText: [3], ord: 2 },
      ],
      contentGaps: [],
    }));
    openTab('招标原文 / 公告要点');
    const body = await screen.findByTestId('document-body');

    expect(body.textContent).toContain('第 3 页没有可提取的文字');
    // 反向断言：页级事实不许被说成「内容缺失 N 处」。
    expect(body.querySelectorAll('[data-doc-gap]')).toHaveLength(0);
    expect(body.textContent).not.toContain('内容缺失');
  });

  it('keeps both sentences apart when the platform reports both', async () => {
    renderDetail(newShape({
      pages: [
        { page: 1, text: '附件第一页', source: 'attachment', attachmentId: 'att-1', pageCount: 4, pagesWithoutText: [3], ord: 1 },
        { page: 3, text: '附件第三页', source: 'attachment', attachmentId: 'att-1', pageCount: 4, pagesWithoutText: [3], ord: 3 },
      ],
      contentGaps: [{ source: 'attachment', attachmentId: 'att-1', ord: 2 }],
    }));
    openTab('招标原文 / 公告要点');
    const body = await screen.findByTestId('document-body');

    expect(body.querySelectorAll('[data-doc-gap]')).toHaveLength(1);
    expect(body.querySelectorAll('[data-page-gap]')).toHaveLength(1);
    expect(body.textContent).toContain('第 3 页没有可提取的文字');
    expect(body.textContent).toContain('内容缺失 1 处');
  });
});

describe('两条独立事实 · 正文缺失 与 额度跳过 互不替代（契约 §1.5）', () => {
  const NO_BODY_WORDS = ['任何版本都没有正文', '我们这边看不到旧版内容'];
  const BUDGET_WORDS = ['今日正文抓取额度已用完'];

  /** 依据主行 + 它的 tooltip：一句话区（原文缺什么就写在这里）。 */
  function basisText(): string {
    const line = screen.getByTestId('evidence-basis');
    return `${line.textContent ?? ''}\n${line.getAttribute('title') ?? ''}`;
  }

  function warnText(): string {
    const note = screen.queryByTestId('report-partial');
    return note?.textContent ?? '';
  }

  async function openOriginal(document: TenderDocument) {
    openTab('招标原文 / 公告要点');
    return screen.findByTestId(document.pages.length ? 'document-body' : 'original-empty');
  }

  it('shows both facts, each in its own place, when the platform reports both', async () => {
    renderDetail(newShape({ pages: [], status: 'missing' }), skippedBudgetAnalysis());

    // ① 警告区（团队详评 tab）：这一次详评没读到原文，因为今日额度用完了。
    expect(warnText()).toContain('今日正文抓取额度已用完');
    // ② 原文区 + 依据区（打开原文才拿得到 document）：任何版本都没有正文。
    const empty = await openOriginal(newShape({ pages: [], status: 'missing' }));
    expect(empty.textContent).toContain('任何版本都没有正文');
    expect(basisText()).toContain('今日正文抓取额度已用完');
    expect(basisText()).toContain('任何版本都没有正文');
  });

  it('shows the budget reason in the warning area even when the document has a body', async () => {
    renderDetail(newShape(), skippedBudgetAnalysis());
    expect(warnText()).toContain('今日正文抓取额度已用完');
    await openOriginal(newShape());
    expect(basisText()).toContain('今日正文抓取额度已用完');
    // 有正文时不该出现「没有正文」那一类话（依据区与原文区都算）。
    expect(basisText()).not.toContain('任何版本都没有正文');
    for (const word of NO_BODY_WORDS) expect(pageText()).not.toContain(word);
  });

  it('never turns a missing document into a budget-skip explanation', async () => {
    renderDetail(newShape({ pages: [], status: 'missing' }), null);
    // 无 warnings 时团队详评 tab 根本不渲染 partial 区。
    expect(warnText()).toBe('');
    await openOriginal(newShape({ pages: [], status: 'missing' }));
    expect(basisText()).toContain('任何版本都没有正文');
    // 反向断言：只给 status=missing 时，「额度跳过」文案一个字都不许出现。
    for (const word of BUDGET_WORDS) expect(basisText()).not.toContain(word);
    for (const word of BUDGET_WORDS) expect(pageText()).not.toContain(word);
  });

  it('never turns a budget skip into “no version has a body”', async () => {
    // 老形状回包：没有 status 字段（纯新增，老服务端不发），但这次详评撞了额度。
    renderDetail(oldShape({ pages: [] }), skippedBudgetAnalysis());
    expect(warnText()).toContain('今日正文抓取额度已用完');
    await openOriginal(oldShape({ pages: [] }));
    expect(basisText()).toContain('今日正文抓取额度已用完');
    // 反向断言：只给 skipped_budget 时，不许说「任何版本都没有正文」。
    for (const word of NO_BODY_WORDS) expect(basisText()).not.toContain(word);
    for (const word of NO_BODY_WORDS) expect(pageText()).not.toContain(word);
  });
});
