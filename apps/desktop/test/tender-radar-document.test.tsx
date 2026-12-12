/**
 * 招标原文按来源分区（公告 / 各附件 / 附件文本 / 未标注来源），一个渲染器内部分两条数据形状：
 * - 老形状（pages 里没有 source）→ 按 page 渲染，正文照常，不显示「暂不完整」；
 * - 新形状 → 公告按数组顺序拼段、附件按 attachmentId 分组、文字层与无来源各成一组排在最后；
 * - 混合 → 无 source 的条目单独成组，不并进公告（不替它编来源）。
 * 缺口与状态接在「依据」五级阶梯上（Wave 3 ②），本文件只验接线，不重写判据。
 */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TenderAttachment, TenderDetail, TenderDocument } from '@sparkii/connectors';
import { RadarDetail, type DetailActions } from '../agents/tender-radar/surface/components/radar-detail.js';
import { documentAnchor, parseDocumentAnchor } from '../agents/tender-radar/surface/model.js';

const baseItem: TenderDetail = {
  id: 'D1', title: '原文商机', kind: 'announcement', buyer: '采购单位', region: '广州', category: '直饮水',
  deadline: '2099-01-01', publishedAt: '2026-12-01', updatedAt: '2026-12-01', version: 1, sources: [],
  summary: '', hasDetail: false, privacy: 'team', attachments: [], versions: [],
};

const attachment = (id: string): TenderAttachment => ({ id, name: `${id}.pdf`, contentType: 'application/pdf', size: 1024, parseStatus: 'parsed' });

function actions(document: TenderDocument): DetailActions {
  return {
    generate: vi.fn(), cancel: vi.fn(), export: vi.fn(), share: vi.fn(), claim: vi.fn(), status: vi.fn(),
    feedback: vi.fn(), createBid: vi.fn(), saveNote: vi.fn(async () => undefined), deleteNote: vi.fn(async () => undefined),
    loadOriginal: vi.fn(async () => document), loadTimeline: vi.fn(async () => []), loadCases: vi.fn(async () => []),
    readAttachment: vi.fn(async () => ({ name: 'x', bytes: new Uint8Array() })),
    openAttachment: vi.fn(async () => undefined), saveAttachment: vi.fn(async () => undefined),
    loadContact: vi.fn(async () => ({})), deleteContact: vi.fn(async () => undefined), openBidAvailable: false,
  };
}

async function openOriginal(document: TenderDocument, attachments: TenderAttachment[] = []): Promise<HTMLElement> {
  const item = { ...baseItem, attachments };
  render(<RadarDetail
    item={item} items={[item]} notes={[]} analysis={null} progress={null} busy={false} error={null}
    onError={vi.fn()} onSelect={vi.fn()} actions={actions(document)} localContactAvailable={false}
  />);
  fireEvent.click(screen.getByRole('tab', { name: '招标原文' }));
  return screen.findByTestId('document-body');
}

interface GroupView { kind: string | null; attachmentId: string | null; title: string; blocks: Array<{ kind: 'gap' | 'text'; text: string; count: string | null }> }

function groupsOf(body: HTMLElement): GroupView[] {
  return [...body.querySelectorAll('section')].map((section) => ({
    kind: section.getAttribute('data-doc-group'),
    attachmentId: section.getAttribute('data-attachment-id'),
    title: section.querySelector('h4')?.textContent ?? '',
    blocks: [...section.querySelectorAll('p')].map((paragraph) => ({
      kind: paragraph.hasAttribute('data-doc-gap') ? 'gap' as const : 'text' as const,
      text: paragraph.textContent ?? '',
      count: paragraph.getAttribute('data-doc-gap'),
    })),
  }));
}

/** 公告正文的块序列，按渲染顺序；缺口标记用 gap 标出来。 */
function blockSequence(body: HTMLElement): string[] {
  return groupsOf(body).find((group) => group.kind === 'announcement')!.blocks
    .map((block) => (block.kind === 'gap' ? `gap(${block.count})` : block.text));
}

function gapBlocks(body: HTMLElement): string[] {
  return groupsOf(body).flatMap((group) => group.blocks.filter((block) => block.kind === 'gap').map((block) => `${group.kind}:${block.count}`));
}

function evidence(): string {
  return screen.getByTestId('evidence-basis').textContent ?? '';
}

function tooltip(): string {
  return screen.getByTestId('evidence-basis').getAttribute('title') ?? '';
}

afterEach(cleanup);

describe('original document · legacy shape (no source)', () => {
  it('renders page by page with neutral copy and never claims it is incomplete', async () => {
    const body = await openOriginal({ tenderId: 'D1', pages: [{ page: 0, text: '公告正文甲' }, { page: 1, text: '附件正文乙' }] } as TenderDocument);
    expect(body.getAttribute('data-shape')).toBe('legacy');
    expect(within(body).getByText('第 0 页')).toBeTruthy();
    expect(within(body).getByText('第 1 页')).toBeTruthy();
    expect(within(body).getByText('公告正文甲')).toBeTruthy();
    expect(within(body).getByText('附件正文乙')).toBeTruthy();
    // 否定式断言：legacy 数据不拼「分段」，也不写「暂不完整」。
    expect(screen.queryByText(/暂不完整/)).toBeNull();
    expect(body.querySelector('[data-doc-group="announcement"]')).toBeNull();
    expect(within(body).getByText(/可能只包含部分内容/)).toBeTruthy();
  });
});

describe('original document · announcement grouping', () => {
  it('merges chunks of one paragraph, keeps two paragraphs apart and shows no page numbers', async () => {
    const body = await openOriginal({
      tenderId: 'D1',
      contentGaps: [],
      pages: [
        { page: 0, text: '第一段。', source: 'announcement', paragraph: 1, ord: 1 },
        // 同一段跨 3 个 chunk；首尾各留一个空格，验证「整段拼完才 trim 一次」。
        { page: 0, text: ' 第二段前半 ', source: 'announcement', paragraph: 2, ord: 2 },
        { page: 0, text: ' 中段 ', source: 'announcement', paragraph: 2, ord: 3 },
        { page: 0, text: '后半 ', source: 'announcement', paragraph: 2, ord: 4 },
      ],
    } as TenderDocument);
    expect(body.getAttribute('data-shape')).toBe('structured');
    expect(blockSequence(body)).toEqual(['第一段。', '第二段前半  中段 后半']);
    // 公告不标页码、没有页码导航。
    expect(within(body).queryByText(/第 \d+ 页/)).toBeNull();
    expect(body.querySelector('[data-doc-group="announcement"]')?.getAttribute('data-doc-anchor')).toBeNull();
    expect(body.querySelector('[data-doc-anchor="announcement:p2"]')).toBeTruthy();
  });

  it('renders the announcement in array order without sorting by page', async () => {
    const body = await openOriginal({
      tenderId: 'D1',
      contentGaps: [],
      pages: [
        { page: 0, text: '先出现的段', source: 'announcement', paragraph: 2, ord: 2 },
        { page: 0, text: '后出现的段', source: 'announcement', paragraph: 1, ord: 1 },
      ],
    } as TenderDocument);
    // 数组顺序是公告唯一的顺序依据：段号小但排在后面的不会被提前。
    expect(blockSequence(body)).toEqual(['先出现的段', '后出现的段']);
  });
});

describe('original document · attachments by attachmentId', () => {
  it('keeps two attachments apart even when both have pages 1 and 2', async () => {
    const body = await openOriginal({
      tenderId: 'D1',
      contentGaps: [],
      pages: [
        { page: 1, text: '甲一页', source: 'attachment', attachmentId: 'a1', pageCount: 2, displayName: '招标文件.pdf' },
        { page: 2, text: '甲二页', source: 'attachment', attachmentId: 'a1', pageCount: 2, displayName: '招标文件.pdf' },
        { page: 1, text: '乙一页', source: 'attachment', attachmentId: 'a2', pageCount: 2, displayName: '评分办法.pdf' },
        { page: 2, text: '乙二页', source: 'attachment', attachmentId: 'a2', pageCount: 2, displayName: '评分办法.pdf' },
      ],
    } as TenderDocument, [attachment('a1'), attachment('a2')]);
    const groups = groupsOf(body).filter((group) => group.kind === 'attachment');
    expect(groups).toHaveLength(2);
    expect(groups[0]!.attachmentId).toBe('a1');
    expect(groups[1]!.attachmentId).toBe('a2');
    const first = groups[0]!.blocks.map((block) => block.text);
    const second = groups[1]!.blocks.map((block) => block.text);
    // 各自按 page 升序，且两组文本不交叉（只按 page 分组会互相吞）。
    expect(first).toEqual(['甲一页', '甲二页']);
    expect(second).toEqual(['乙一页', '乙二页']);
    expect(first.some((text) => text.startsWith('乙'))).toBe(false);
    expect(second.some((text) => text.startsWith('甲'))).toBe(false);
  });

  it('labels each attachment with its list index and pageCount, and hangs displayName on the title', async () => {
    const body = await openOriginal({
      tenderId: 'D1',
      contentGaps: [],
      pages: [
        { page: 1, text: '附件正文', source: 'attachment', attachmentId: 'a1', pageCount: 5, displayName: '招标文件.pdf' },
      ],
    } as TenderDocument, [attachment('a1')]);
    const group = groupsOf(body).find((entry) => entry.kind === 'attachment')!;
    expect(group.title).toBe('附件 1（5 页）');
    // displayName 用名字展示，tooltip 说明它是「按招标文件内容识别」来的；正文里不加括号解释。
    const name = body.querySelector('.doc-att-name') as HTMLElement;
    expect(name.textContent).toBe('招标文件.pdf');
    expect(name.getAttribute('title')).toBe('按招标文件内容识别');
    expect(group.blocks[0]!.text).toBe('附件正文');
  });

  it('puts an attachment missing from attachments[] last and marks it instead of numbering it', async () => {
    const body = await openOriginal({
      tenderId: 'D1',
      contentGaps: [],
      pages: [
        { page: 1, text: '列表里的附件', source: 'attachment', attachmentId: 'a1', pageCount: 2, displayName: '招标文件.pdf' },
        { page: 1, text: '只有原文才有的附件', source: 'attachment', attachmentId: 'zz', pageCount: 3, displayName: '补充说明.pdf' },
      ],
    } as TenderDocument, [attachment('a1')]);
    const groups = groupsOf(body);
    const attachments = groups.filter((group) => group.kind === 'attachment');
    expect(attachments.map((group) => group.attachmentId)).toEqual(['a1', 'zz']);
    expect(attachments[0]!.title).toBe('附件 1（2 页）');
    // 不在 attachments[] 里的不插进序号，段头也不给「附件 N」。
    expect(attachments[1]!.title).toBe('补充说明.pdf（3 页）');
    const unlisted = body.querySelector('[data-attachment-id="zz"]') as HTMLElement;
    expect(within(unlisted).getByText('未出现在附件列表')).toBeTruthy();
    expect(unlisted.querySelector('.doc-att-jump')).toBeNull();
  });

  it('jumps to the attachment tab and highlights that row from the document header', async () => {
    const body = await openOriginal({
      tenderId: 'D1',
      contentGaps: [],
      pages: [{ page: 1, text: '附件正文', source: 'attachment', attachmentId: 'a1', pageCount: 2, displayName: '招标文件.pdf' }],
    } as TenderDocument, [attachment('a1')]);
    fireEvent.click(within(body).getByRole('button', { name: '查看附件' }));
    const row = await screen.findByTestId('attachment-row');
    expect(row.getAttribute('data-highlighted')).toBe('true');
    expect(screen.getByRole('tabpanel')).toBeTruthy();
  });
});

describe('original document · recovered text and unlabeled rows', () => {
  it('keeps attachment_text in its own last group instead of folding it into the announcement', async () => {
    const body = await openOriginal({
      tenderId: 'D1',
      contentGaps: [],
      pages: [
        { page: 0, text: '公告正文', source: 'announcement', paragraph: 1, ord: 1 },
        { page: 1, text: '附件一页', source: 'attachment', attachmentId: 'a1', pageCount: 2 },
        { page: 0, text: '恢复出来的文字', source: 'attachment_text', attachmentId: 'a1' },
      ],
    } as TenderDocument, [attachment('a1')]);
    const groups = groupsOf(body);
    expect(groups.map((group) => group.kind)).toEqual(['announcement', 'attachment', 'attachment_text']);
    const textLayer = groups[2]!;
    expect(textLayer.title).toBe('附件文本（未取得文件）');
    expect(textLayer.blocks.map((block) => block.text)).toEqual(['恢复出来的文字']);
    expect(groups[0]!.blocks.map((block) => block.text)).toEqual(['公告正文']);
  });

  it('keeps rows without source in their own group at the end', async () => {
    const body = await openOriginal({
      tenderId: 'D1',
      contentGaps: [],
      pages: [
        { page: 0, text: '有来源的公告', source: 'announcement', paragraph: 1, ord: 1 },
        { page: 2, text: '没有来源的一段' } as never,
      ],
    } as TenderDocument);
    const announcement = groupsOf(body)[0]!;
    expect(announcement.blocks.map((block) => block.text)).toEqual(['有来源的公告']);
    const unlabeled = groupsOf(body).at(-1)!;
    expect(unlabeled.title).toBe('未标注来源的内容');
    expect(unlabeled.kind).toBe('unlabeled');
    expect(unlabeled.blocks.map((block) => block.text)).toEqual(['没有来源的一段']);
  });
});

describe('original document · gap markers', () => {
  it('marks an ord gap before the first chunk past the hole and counts the hole', async () => {
    const body = await openOriginal({
      tenderId: 'D1',
      contentGaps: [{ source: 'announcement', ord: 3 }, { source: 'announcement', ord: 4 }],
      pages: [
        { page: 0, text: '段一', source: 'announcement', paragraph: 1, ord: 1 },
        { page: 0, text: '段二', source: 'announcement', paragraph: 2, ord: 2 },
        { page: 0, text: '段五', source: 'announcement', paragraph: 3, ord: 5 },
      ],
    } as TenderDocument);
    expect(blockSequence(body)).toEqual(['段一', '段二', 'gap(2)', '段五']);
  });

  it('falls back to paragraph jumps when no chunk carries ord', async () => {
    const body = await openOriginal({
      tenderId: 'D1',
      contentGaps: [{ source: 'announcement', paragraph: 2 }, { source: 'announcement', paragraph: 3 }],
      pages: [
        { page: 0, text: '段一', source: 'announcement', paragraph: 1 },
        { page: 0, text: '段四', source: 'announcement', paragraph: 4 },
      ],
    } as TenderDocument);
    expect(blockSequence(body)).toEqual(['段一', 'gap(2)', '段四']);
  });

  it('puts a head gap at the head', async () => {
    const body = await openOriginal({
      tenderId: 'D1',
      contentGaps: [{ source: 'announcement', paragraph: 1 }, { source: 'announcement', paragraph: 2 }],
      pages: [{ page: 0, text: '段三', source: 'announcement', paragraph: 3 }],
    } as TenderDocument);
    expect(blockSequence(body)).toEqual(['gap(2)', '段三']);
  });

  it('appends a tail gap to the end of the group', async () => {
    const tail = await openOriginal({
      tenderId: 'D1',
      contentGaps: [{ source: 'announcement', ord: 9 }],
      pages: [{ page: 0, text: '段一', source: 'announcement', paragraph: 1, ord: 1 }],
    } as TenderDocument);
    expect(blockSequence(tail)).toEqual(['段一', 'gap(1)']);
  });

  it('marks an ord gap and a paragraph gap only once when both are true', async () => {
    const body = await openOriginal({
      tenderId: 'D1',
      contentGaps: [{ source: 'announcement', ord: 3 }, { source: 'announcement', ord: 4 }],
      pages: [
        { page: 0, text: '段一', source: 'announcement', paragraph: 1, ord: 1 },
        { page: 0, text: '段二', source: 'announcement', paragraph: 2, ord: 2 },
        // 段号只跳到 4，ord 跳到 5：两个信号都成立，只按 ord 位置标一次。
        { page: 0, text: '段四', source: 'announcement', paragraph: 4, ord: 5 },
      ],
    } as TenderDocument);
    expect(blockSequence(body)).toEqual(['段一', '段二', 'gap(2)', '段四']);
    expect(gapBlocks(body)).toEqual(['announcement:2']);
  });

  it('does not double mark when a platform gap and an ord jump point at the same hole', async () => {
    const body = await openOriginal({
      tenderId: 'D1',
      contentGaps: [{ source: 'announcement', ord: 3 }, { source: 'announcement', ord: 4 }],
      pages: [
        { page: 0, text: '段一', source: 'announcement', paragraph: 1, ord: 1 },
        { page: 0, text: '段二', source: 'announcement', paragraph: 2, ord: 2 },
        { page: 0, text: '段五', source: 'announcement', paragraph: 3, ord: 5 },
      ],
    } as TenderDocument);
    expect(gapBlocks(body)).toEqual(['announcement:2']);
  });

  it('paints a gap only inside the group the platform located it in', async () => {
    const body = await openOriginal({
      tenderId: 'D1',
      contentGaps: [{ source: 'attachment', attachmentId: 'a1', ord: 4 }],
      pages: [
        { page: 0, text: '公告正文', source: 'announcement', paragraph: 1, ord: 1 },
        { page: 1, text: '附件一页', source: 'attachment', attachmentId: 'a1', pageCount: 2, ord: 2 },
        { page: 2, text: '附件二页', source: 'attachment', attachmentId: 'a1', pageCount: 2, ord: 5 },
      ],
    } as TenderDocument, [attachment('a1')]);
    const groups = groupsOf(body);
    const announcement = groups.find((group) => group.kind === 'announcement')!;
    const attachmentGroup = groups.find((group) => group.kind === 'attachment')!;
    expect(announcement.blocks.filter((block) => block.kind === 'gap')).toHaveLength(0);
    expect(attachmentGroup.blocks.map((block) => (block.kind === 'gap' ? `gap(${block.count})` : block.text)))
      .toEqual(['附件一页', 'gap(1)', '附件二页']);
  });
});

describe('original document · gaps and status on the evidence ladder', () => {
  const announcementDoc = (overrides: Partial<TenderDocument> = {}): TenderDocument => ({
    tenderId: 'D1',
    pages: [
      { page: 0, text: '段一', source: 'announcement', paragraph: 1, ord: 1 },
      { page: 0, text: '段三', source: 'announcement', paragraph: 2, ord: 3 },
    ],
    status: 'ok',
    ...overrides,
  } as TenderDocument);

  it('says nothing about gaps when an old server sends no contentGaps field', async () => {
    const body = await openOriginal(announcementDoc());
    expect(evidence()).not.toContain('有缺失');
    // 字段缺失 = 完全不提缺口：正文里也不画缺口标记。
    expect(gapBlocks(body)).toEqual([]);
  });

  it('walks the ladder to “未发现缺失” when contentGaps is an empty array', async () => {
    const body = await openOriginal(announcementDoc({ contentGaps: [] }));
    expect(evidence()).toContain('原文未发现缺失');
    expect(gapBlocks(body)).toEqual([]);
  });

  it('uses the platform gap count on the ladder main line instead of counting the holes itself', async () => {
    const body = await openOriginal(announcementDoc({ contentGaps: [{ source: 'announcement', ord: 2 }, { source: 'announcement', ord: 8 }] }));
    // 主行处数只取 contentGaps.length；正文只标能证明的位置（ord 2 的洞 + 平台报的组尾 8）。
    expect(evidence()).toContain('原文有缺失（2 处）');
    expect(evidence()).not.toContain('未发现缺失');
    expect(gapBlocks(body)).toEqual(['announcement:1', 'announcement:1']);
  });

  it('explains unlocated gaps in the tooltip instead of painting them somewhere else', async () => {
    const body = await openOriginal(announcementDoc({
      pages: [
        { page: 0, text: '段一', source: 'announcement', paragraph: 1, ord: 1 },
        { page: 0, text: '段二', source: 'announcement', paragraph: 2, ord: 2 },
      ],
      contentGaps: [{ ord: 4 }],
    }));
    expect(evidence()).toContain('原文有缺失（1 处）');
    expect(tooltip()).toContain('另有 1 处未定位');
    expect(gapBlocks(body)).toEqual([]);
  });

  it('reuses the ladder for a missing document instead of writing a second branch', async () => {
    const body = await openOriginal(announcementDoc({ status: 'missing', contentGaps: [] }));
    expect(evidence()).toContain('平台还没有这条商机的原文');
    expect(evidence()).not.toContain('未发现缺失');
    expect(groupsOf(body)).toHaveLength(1);
  });

  it('reuses the ladder for an outdated document', async () => {
    await openOriginal(announcementDoc({ status: 'outdated', contentGaps: [] }));
    expect(evidence()).toContain('公告已更新，正文还没重新抓取');
    expect(evidence()).not.toContain('平台还没有');
  });
});

describe('original document · anchors', () => {
  it('builds announcement and attachment anchors from platform fields', () => {
    expect(documentAnchor({ source: 'announcement', page: 0, paragraph: 3 })).toBe('announcement:p3');
    expect(documentAnchor({ source: 'attachment', page: 2, attachmentId: 'a1' })).toBe('att:a1:p2');
    expect(documentAnchor({ source: 'attachment', page: 2 })).toBeNull();
  });

  it('parses both anchor shapes and rejects free text', () => {
    expect(parseDocumentAnchor('announcement:p3')).toEqual({ kind: 'announcement', paragraph: 3 });
    expect(parseDocumentAnchor('att:a1:p2')).toEqual({ kind: 'attachment', attachmentId: 'a1', page: 2 });
    expect(parseDocumentAnchor('第 3 段')).toBeNull();
    expect(parseDocumentAnchor('')).toBeNull();
  });

  it('hangs the anchor of each block on the rendered block', async () => {
    const body = await openOriginal({
      tenderId: 'D1',
      contentGaps: [],
      pages: [
        { page: 0, text: '公告正文', source: 'announcement', paragraph: 3, ord: 1 },
        { page: 2, text: '附件二页', source: 'attachment', attachmentId: 'a1', pageCount: 3, ord: 2 },
      ],
    } as TenderDocument, [attachment('a1')]);
    expect(body.querySelector('[data-doc-anchor="announcement:p3"]')).toBeTruthy();
    expect(body.querySelector('[data-doc-anchor="att:a1:p2"]')).toBeTruthy();
  });
});
