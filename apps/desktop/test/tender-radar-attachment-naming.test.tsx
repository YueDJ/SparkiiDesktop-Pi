/**
 * 商机附件命名（方案 A：只改桌面端显示）：
 * - N 是 `attachments[]` 的下标（1 起）；不在列表里的接在已列出附件之后继续递增。
 * - displayName 有值时优先用它；没有才回落「附件 N · 页数」。
 * - pageCount 缺失 / 0 / 非正数时只写「附件 N」，绝不出现「0 页」。
 * - 附件 tab 列表行、原文段头、解析失败说明按同一规则通过 attachmentId 对齐。
 * - 本地附件保留用户文件名。
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TenderAttachment, TenderDetail, TenderDocument } from '@sparkii/connectors';
import { RadarDetail, type DetailActions } from '../agents/tender-radar/surface/components/radar-detail.js';
import { documentGroups, originalScopeNotes, type DocumentAttachmentMeta, type PrivateOpportunity } from '../agents/tender-radar/surface/model.js';

const baseItem: TenderDetail = {
  id: 'AN1', title: '附件命名商机', kind: 'announcement', buyer: '采购单位', region: '广州', category: '直饮水',
  deadline: '2099-01-01', publishedAt: '2026-12-01', updatedAt: '2026-12-01', version: 1, sources: [],
  summary: '', hasDetail: false, privacy: 'team', attachments: [], versions: [],
};

function attachment(id: string, overrides: Partial<TenderAttachment> = {}): TenderAttachment {
  return { id, name: `${id}-hash.pdf`, contentType: 'application/pdf', size: 1024, parseStatus: 'parsed', ...overrides };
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

function renderTeam(attachments: TenderAttachment[], document: TenderDocument) {
  const item = { ...baseItem, attachments };
  render(<RadarDetail
    item={item} items={[item]} notes={[]} analysis={null} progress={null} busy={false} error={null}
    onError={vi.fn()} onSelect={vi.fn()} actions={actions(document)} localContactAvailable={false}
  />);
}

function attachmentTabNames(): string[] {
  return screen.getAllByTestId('attachment-row').map((row) => row.querySelector('.attach-name')?.textContent ?? '');
}

function documentHeaderNames(): string[] {
  const body = screen.getByTestId('document-body');
  return [...body.querySelectorAll('section')].map((section) => section.querySelector('h4')?.textContent ?? '');
}

afterEach(cleanup);

describe('attachment naming · 附件 tab 与原文段头一致', () => {
  it('uses 附件 1 · 6 页 for a row without displayName and displayName for the row that has one, in both places', async () => {
    const rows = [
      attachment('a1', { pageCount: 6 }),
      attachment('a2', { pageCount: 6, displayName: '评分办法' }),
    ];
    const document: TenderDocument = {
      tenderId: 'AN1', contentGaps: [], status: 'ok',
      pages: [
        { page: 1, text: '甲正文', source: 'attachment', attachmentId: 'a1', pageCount: 6 },
        { page: 1, text: '乙正文', source: 'attachment', attachmentId: 'a2', pageCount: 6 },
      ],
    };
    renderTeam(rows, document);
    fireEvent.click(screen.getByRole('tab', { name: '附件' }));
    expect(attachmentTabNames()).toEqual(['附件 1 · 6 页', '评分办法']);
    expect(screen.queryByText('a1-hash.pdf')).toBeNull();
    expect(screen.queryByText('a2-hash.pdf')).toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: /^招标原文/ }));
    await screen.findByTestId('document-body');
    expect(documentHeaderNames()).toEqual(['附件 1 · 6 页', '评分办法']);
    expect(screen.queryByText('附件 2 · 6 页')).toBeNull();
  });
});

describe('attachment naming · pageCount 缺失或非正数', () => {
  it('writes only 附件 N when pageCount is missing, zero, or negative', () => {
    const meta: DocumentAttachmentMeta[] = [
      { id: 'a1' },
      { id: 'a2', pageCount: 0 },
      { id: 'a3', pageCount: -3 },
    ];
    const document: TenderDocument = {
      tenderId: 'AN1', contentGaps: [], status: 'ok',
      pages: [
        { page: 1, text: '甲', source: 'attachment', attachmentId: 'a1' },
        { page: 1, text: '乙', source: 'attachment', attachmentId: 'a2' },
        { page: 1, text: '丙', source: 'attachment', attachmentId: 'a3' },
      ],
    };
    const groups = documentGroups(document, meta);
    expect(groups.map((group) => group.title)).toEqual(['附件 1', '附件 2', '附件 3']);
    // 否定式断言：删除后 pageCount === 0 会退回「附件 2 · 0 页」。
    for (const group of groups) expect(group.title).not.toMatch(/0 页|-\d+ 页|NaN 页/);
  });

  it('does not print 0 页 in the attachment tab either', () => {
    const document: TenderDocument = { tenderId: 'AN1', contentGaps: [], pages: [] };
    renderTeam([attachment('a1', { pageCount: 0 })], document);
    fireEvent.click(screen.getByRole('tab', { name: '附件' }));
    expect(attachmentTabNames()).toEqual(['附件 1']);
    expect(screen.queryByText(/0 页/)).toBeNull();
  });
});

describe('attachment naming · 序号按 attachments[] 下标', () => {
  it('keeps the array index even when the previous attachment has no chunk in the document', () => {
    const meta: DocumentAttachmentMeta[] = [
      { id: 'a1', pageCount: 1 },
      { id: 'a2', pageCount: 2 },
    ];
    const document: TenderDocument = {
      tenderId: 'AN1', contentGaps: [], status: 'ok',
      pages: [{ page: 1, text: '只有第二个附件有正文', source: 'attachment', attachmentId: 'a2' }],
    };
    const groups = documentGroups(document, meta);
    expect(groups.map((group) => [group.attachmentId, group.ordinal, group.title])).toEqual([['a2', 2, '附件 2 · 2 页']]);
  });

  it('numbers attachment headers by attachments[] order even when chunks appear in a different order', () => {
    const meta: DocumentAttachmentMeta[] = [
      { id: 'b', pageCount: 2 },
      { id: 'a', pageCount: 5 },
    ];
    const document: TenderDocument = {
      tenderId: 'AN1', contentGaps: [], status: 'ok',
      pages: [
        { page: 1, text: '甲先出现', source: 'attachment', attachmentId: 'a' },
        { page: 1, text: '乙后出现', source: 'attachment', attachmentId: 'b' },
      ],
    };
    const groups = documentGroups(document, meta);
    expect(groups.map((group) => group.attachmentId)).toEqual(['b', 'a']);
    expect(groups.map((group) => group.title)).toEqual(['附件 1 · 2 页', '附件 2 · 5 页']);
  });
});

describe('attachment naming · 不在 attachments[] 里的附件', () => {
  it('continues numbering after all listed attachments and keeps the unlisted marker', () => {
    const meta: DocumentAttachmentMeta[] = [
      { id: 'a1', pageCount: 2 },
      { id: 'a2', pageCount: 4 },
    ];
    const document: TenderDocument = {
      tenderId: 'AN1', contentGaps: [], status: 'ok',
      pages: [
        { page: 1, text: '列表里的', source: 'attachment', attachmentId: 'a1' },
        { page: 1, text: '未列出的甲', source: 'attachment', attachmentId: 'zz', pageCount: 3, displayName: '补充说明' },
        { page: 1, text: '未列出的乙', source: 'attachment', attachmentId: 'yy', pageCount: 2 },
      ],
    };
    const groups = documentGroups(document, meta);
    expect(groups.map((group) => [group.attachmentId, group.ordinal, group.title, group.listed])).toEqual([
      ['a1', 1, '附件 1 · 2 页', true],
      ['zz', 3, '补充说明', false],
      ['yy', 4, '附件 4 · 2 页', false],
    ]);
  });

  it('shows the marker next to the resolved name in the document header', async () => {
    const rows = [attachment('a1', { pageCount: 2 })];
    const document: TenderDocument = {
      tenderId: 'AN1', contentGaps: [], status: 'ok',
      pages: [
        { page: 1, text: '列表里的', source: 'attachment', attachmentId: 'a1' },
        { page: 1, text: '未列出的', source: 'attachment', attachmentId: 'zz', pageCount: 2 },
      ],
    };
    renderTeam(rows, document);
    fireEvent.click(screen.getByRole('tab', { name: /^招标原文/ }));
    const body = await screen.findByTestId('document-body');
    const unlisted = body.querySelector('[data-attachment-id="zz"]') as HTMLElement;
    expect(unlisted.querySelector('h4')?.textContent).toBe('附件 2 · 2 页');
    expect(unlisted.textContent).toContain('未出现在附件列表');
  });
});

describe('attachment naming · 解析失败说明与本地附件', () => {
  it('uses the same names in the failed-parse note and never prints a raw attachment id', () => {
    const meta: DocumentAttachmentMeta[] = [
      { id: 'a1', parseStatus: 'failed', pageCount: 6 },
      { id: 'a2', parseStatus: 'failed', displayName: '招标文件', pageCount: 5 },
      { id: 'a3', parseStatus: 'failed' },
    ];
    const document: TenderDocument = { tenderId: 'AN1', contentGaps: [], status: 'ok', pages: [] };
    const notes = originalScopeNotes(document, meta);
    const failedNote = notes.find((note) => note.includes('解析失败')) ?? '';
    expect(failedNote).toContain('附件 1 · 6 页');
    expect(failedNote).toContain('招标文件');
    expect(failedNote).toContain('附件 3');
    expect(failedNote).not.toContain('a1');
    expect(failedNote).not.toContain('a2');
    expect(failedNote).not.toContain('a3');
  });

  it('keeps the user file name for local attachments', () => {
    const item: PrivateOpportunity = {
      kind: 'private', id: 'P1', title: '本地商机', region: '深圳', category: '维保服务',
      createdAt: '2026-12-01', updatedAt: '2026-12-01',
      attachments: [{ id: 'file-1', name: '王工的需求.pdf', size: 2048, type: 'application/pdf' }],
      timeline: [],
    };
    render(<RadarDetail
      item={item} items={[item]} notes={[]} analysis={null} progress={null} busy={false} error={null}
      onError={vi.fn()} onSelect={vi.fn()} actions={actions({ tenderId: 'AN1', pages: [] })} localContactAvailable={false}
    />);
    fireEvent.click(screen.getByRole('tab', { name: '本地附件' }));
    expect(attachmentTabNames()).toEqual(['王工的需求.pdf']);
  });
});
