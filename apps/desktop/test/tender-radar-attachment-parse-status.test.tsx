/**
 * 附件解析状态契约（SparkiiRAG desktop contract v1 §14.3）：
 * - `parseStatus` 四值闭集新增非失败值 `no_text_layer`，附件 tab 必须有中性中文标签；
 * - `parseFailureReason` 五值闭集决定失败文案；老数据缺席时仍只说「解析失败」；
 * - `no_text_layer` 不进入 originalScopeNotes 的「解析失败」统计，只给中性说明；
 * - `pageCount: 0` 仍按 A 方案只写「附件 N」；L3 的 `l3_attachment_no_text` 不改 partial。
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Analysis, TenderAttachment, TenderDetail, TenderDocument } from '@sparkii/connectors';
import { RadarDetail, type DetailActions } from '../agents/tender-radar/surface/components/radar-detail.js';
import { originalScopeNotes, type DocumentAttachmentMeta } from '../agents/tender-radar/surface/model.js';
import { normalizeTender } from '../agents/tender-radar/surface/personal-store.js';

const baseItem: TenderDetail = {
  id: 'PS1', title: '解析状态商机', kind: 'announcement', buyer: '采购单位', region: '广州', category: '直饮水',
  deadline: '2099-01-01', publishedAt: '2026-12-01', updatedAt: '2026-12-01', version: 1, sources: [],
  summary: '', hasDetail: false, privacy: 'team', attachments: [], versions: [],
};

function attachment(id: string, overrides: Partial<TenderAttachment> = {}): TenderAttachment {
  return { id, name: `${id}.pdf`, contentType: 'application/pdf', size: 1024, parseStatus: 'parsed', ...overrides };
}

function detailActions(document: TenderDocument = { tenderId: 'PS1', pages: [] }): DetailActions {
  return {
    generate: vi.fn(), cancel: vi.fn(), export: vi.fn(), share: vi.fn(), claim: vi.fn(), status: vi.fn(),
    feedback: vi.fn(), saveNote: vi.fn(async () => undefined), deleteNote: vi.fn(async () => undefined),
    loadOriginal: vi.fn(async () => document), loadTimeline: vi.fn(async () => []), loadCases: vi.fn(async () => ({ items: [] })),
    readAttachment: vi.fn(async () => ({ name: 'x', bytes: new Uint8Array() })),
    openAttachment: vi.fn(async () => undefined), saveAttachment: vi.fn(async () => undefined),
    loadContact: vi.fn(async () => ({})), deleteContact: vi.fn(async () => undefined),
  };
}

function renderTeam(attachments: TenderAttachment[], document: TenderDocument = { tenderId: 'PS1', pages: [] }, analysis: Analysis | null = null) {
  const item = { ...baseItem, attachments };
  render(<RadarDetail
    item={item} items={[item]} notes={[]} analysis={analysis} progress={null} busy={false} error={null}
    onError={vi.fn()} onSelect={vi.fn()} actions={detailActions(document)} localContactAvailable={false}
  />);
  fireEvent.click(screen.getByRole('tab', { name: '团队详评' }));
}

function attachmentRows(): Array<{ name: string; meta: string }> {
  return screen.getAllByTestId('attachment-row').map((row) => ({
    name: row.querySelector('.attach-name')?.textContent ?? '',
    meta: row.querySelector('.attach-meta')?.textContent ?? '',
  }));
}

function analysisOf(options: { partial?: boolean; codes?: string[]; markdown?: string } = {}): Analysis {
  return {
    analysisId: 'AN-PS1', tenderId: baseItem.id, tenderVersion: 1, type: 'team', status: 'succeeded', version: 1,
    visibility: 'team', summary: '', sections: [{ number: 1, title: '结论', markdown: options.markdown ?? '可以投。', citations: [] }],
    citations: [], rubricVersion: 'v1', modelVersion: 'm1', triggeredBy: 'u1', createdAt: '2026-12-01T00:00:00Z',
    ...(options.partial === undefined ? {} : { partial: options.partial }),
    ...(options.codes ? { warnings: options.codes.map((code) => ({ code })) } : {}),
  } as unknown as Analysis;
}

afterEach(cleanup);

describe('parseStatusGeometry · 附件 tab 标签', () => {
  it('shows a neutral 无文字层 label for no_text_layer instead of failure or unknown', () => {
    renderTeam([
      attachment('a1', { parseStatus: 'no_text_layer', parseFailureReason: 'no_text_layer', pageCount: 5 }),
    ]);
    fireEvent.click(screen.getByRole('tab', { name: '附件' }));
    const [row] = attachmentRows();
    expect(row!.name).toBe('附件 1 · 5 页');
    expect(row!.meta).toContain('无文字层');
    // 否定式断言：删掉标签映射会落回「解析状态未知」，误报失败会写「解析失败」。
    expect(row!.meta).not.toContain('解析失败');
    expect(row!.meta).not.toContain('解析状态未知');
  });

  it('labels each closed-set failure reason and keeps legacy failed rows plain', () => {
    renderTeam([
      attachment('a1', { parseStatus: 'failed', parseFailureReason: 'timeout', pageCount: 0 }),
      attachment('a2', { parseStatus: 'failed', parseFailureReason: 'unsupported', pageCount: 3 }),
      attachment('a3', { parseStatus: 'failed', parseFailureReason: 'download_failed', pageCount: 1 }),
      attachment('a4', { parseStatus: 'failed', parseFailureReason: 'corrupt', pageCount: 2 }),
      attachment('a5', { parseStatus: 'failed', pageCount: 0 }),
      attachment('a6', { parseStatus: 'failed', parseFailureReason: 'mystery_future_reason', pageCount: 0 }),
      attachment('a7', { parseStatus: 'no_text_layer', parseFailureReason: 'no_text_layer', pageCount: 0 }),
    ]);
    fireEvent.click(screen.getByRole('tab', { name: '附件' }));
    const rows = attachmentRows();
    expect(rows[0]!.name).toBe('附件 1');
    expect(rows[0]!.meta).toContain('解析失败 · 解析超时');
    expect(rows[1]!.meta).toContain('解析失败 · 不支持的类型');
    expect(rows[2]!.meta).toContain('解析失败 · 下载失败');
    expect(rows[3]!.meta).toContain('解析失败 · 文件损坏');
    // 老数据没有 parseFailureReason：仍只说「解析失败」，不补任何原因。
    expect(rows[4]!.meta).toMatch(/解析失败$/);
    expect(rows[4]!.meta).not.toContain('解析失败 ·');
    // 未知原因不崩溃也不把机器码印给人看。
    expect(rows[5]!.meta).toMatch(/解析失败$/);
    expect(rows[5]!.meta).not.toContain('mystery_future_reason');
    // pageCount 恒出现后，0 页仍只写「附件 N」（不是「附件 7 · 0 页」）；no_text_layer 也不写失败。
    expect(rows[6]!.name).toBe('附件 7');
    expect(rows[6]!.meta).toContain('无文字层');
    expect(rows[6]!.meta).not.toContain('解析失败');
    expect(screen.queryByText(/0 页/)).toBeNull();
  });
});

describe('parseStatusGeometry · originalScopeNotes', () => {
  const document: TenderDocument = { tenderId: 'PS1', pages: [], status: 'ok', contentGaps: [] };

  it('keeps no_text_layer out of the failed count and gives it a neutral sentence', () => {
    const meta: DocumentAttachmentMeta[] = [
      { id: 'a1', parseStatus: 'failed', parseFailureReason: 'timeout', pageCount: 6 },
      { id: 'a2', parseStatus: 'no_text_layer', parseFailureReason: 'no_text_layer', pageCount: 5 },
    ];
    const notes = originalScopeNotes(document, meta);
    const failedNote = notes.find((note) => note.includes('解析失败')) ?? '';
    expect(failedNote).toContain('1 个附件解析失败');
    expect(failedNote).toContain('附件 1 · 6 页');
    expect(failedNote).toContain('解析超时');
    // 否定式断言：no_text_layer 绝不进「解析失败」那句。
    expect(failedNote).not.toContain('附件 2');
    const neutral = notes.find((note) => note.includes('无文字层') && !note.includes('解析失败')) ?? '';
    expect(neutral).toContain('附件 2 · 5 页');
    expect(neutral).toContain('内容未纳入证据');
  });

  it('never says 解析失败 when only no_text_layer attachments exist', () => {
    const notes = originalScopeNotes(document, [
      { id: 'a1', parseStatus: 'no_text_layer', parseFailureReason: 'no_text_layer', pageCount: 5 },
    ]);
    const joined = notes.join('\n');
    expect(joined).toContain('无文字层');
    expect(joined).toContain('内容未纳入证据');
    expect(joined).not.toContain('解析失败');
    expect(joined).not.toContain('失败');
  });

  it('keeps legacy failed rows without parseFailureReason worded exactly as before', () => {
    const notes = originalScopeNotes(document, [
      { id: 'a1', parseStatus: 'failed', pageCount: 0 },
    ]);
    expect(notes).toContain('1 个附件解析失败，平台没有它们的正文：附件 1');
    expect(notes.join('\n')).not.toContain('解析失败 ·');
  });
});

describe('parseStatusGeometry · L3 warning 与 partial', () => {
  it('renders l3_attachment_no_text wording verbatim and does not turn partial on by itself', () => {
    const message = '附件《招标文件》共 5 页，无文字层，内容未纳入证据';
    renderTeam(
      [attachment('a1', { parseStatus: 'no_text_layer', parseFailureReason: 'no_text_layer', pageCount: 5, displayName: '招标文件' })],
      { tenderId: 'PS1', pages: [] },
      analysisOf({ partial: false, codes: ['l3_attachment_no_text'], markdown: `> ${message}\n\n结论：可以投。` }),
    );
    expect(document.body.textContent).toContain(message);
    expect(document.body.textContent).not.toContain('l3_attachment_no_text');
    expect(screen.queryByTestId('partial-badge')).toBeNull();
    expect(screen.queryByTestId('report-partial')).toBeNull();
  });

  it('leaves partial wording and export title untouched when l3 warning rides alongside skipped_budget', () => {
    renderTeam(
      [attachment('a1', { parseStatus: 'no_text_layer', parseFailureReason: 'no_text_layer', pageCount: 5 })],
      { tenderId: 'PS1', pages: [] },
      analysisOf({ partial: true, codes: ['skipped_budget', 'l3_attachment_no_text'] }),
    );
    expect(screen.getByTestId('partial-badge').textContent).toBe('部分完成：本次未读取原文');
    const partialText = screen.getByTestId('report-partial').textContent ?? '';
    expect(partialText).toContain('本次详评未能读取招标原文');
    expect(partialText).not.toContain('l3_attachment_no_text');
    expect(partialText).not.toContain('无文字层');
  });
});

describe('personal store · stored tender attachment whitelist', () => {
  const baseTender = {
    id: 'T-stored', title: '缓存商机', kind: 'announcement', buyer: '采购单位', region: '广州', category: '直饮水',
    publishedAt: '2026-12-01', updatedAt: '2026-12-01', version: 1, sources: [], summary: '',
    hasDetail: true, privacy: 'team',
  };

  it('keeps an attachment with no_text_layer instead of dropping the whole stored tender', () => {
    const normalized = normalizeTender({
      ...baseTender,
      attachments: [{
        id: 'att-3', name: '投标文件.pdf', contentType: 'application/pdf', size: 2457600,
        parseStatus: 'no_text_layer', parseFailureReason: 'no_text_layer', pageCount: 5,
      }],
    });
    // 否定式断言：从白名单删掉 no_text_layer 时 normalizeTender 会返回 undefined（整行被丢）。
    expect(normalized).toBeDefined();
    expect(normalized?.attachments).toEqual([{
      id: 'att-3', name: '投标文件.pdf', contentType: 'application/pdf', size: 2457600,
      parseStatus: 'no_text_layer', parseFailureReason: 'no_text_layer', pageCount: 5,
    }]);
  });

  it('keeps legacy stored attachments without inventing pageCount or parseFailureReason', () => {
    const normalized = normalizeTender({
      ...baseTender,
      attachments: [{ id: 'a1', name: '旧.pdf', contentType: 'application/pdf', parseStatus: 'failed' }],
    });
    expect(normalized?.attachments).toEqual([
      { id: 'a1', name: '旧.pdf', contentType: 'application/pdf', parseStatus: 'failed' },
    ]);
    expect(normalized!.attachments[0]!).not.toHaveProperty('pageCount');
    expect(normalized!.attachments[0]!).not.toHaveProperty('parseFailureReason');
  });
});
