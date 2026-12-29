/**
 * ② 详评「部分完成」只在 `partial === true` 时出现：
 * - 三个已知 code 各有平台定稿的中文原因，顺序是严重程度：额度 → 缺口 → 要求；
 * - 未知 code 只降到「部分完成」，不露原始 code / 英文枚举；
 * - `false` 与缺失都不标（我们从不宣称“完整”）；
 * - partial 只参与标注，不挡导出；
 * - `N 处` 只取平台 `contentGaps.length`，客户端不自己数。
 */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Analysis, TenderDetail, TenderDocument } from '@sparkii/connectors';
import { RadarDetail, type DetailActions } from '../agents/tender-radar/surface/components/radar-detail.js';
import type { Opportunity } from '../agents/tender-radar/surface/model.js';

const item = {
  id: 'T-partial', title: '待标注商机', kind: 'announcement', buyer: '采购单位', region: '广州', category: '直饮水',
  deadline: '2099-01-01', publishedAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z', version: 1,
  sources: [], summary: '', hasDetail: true, privacy: 'team', attachments: [], versions: [],
  analysisSummary: { analysisId: 'AN-1', type: 'team', version: 1, status: 'succeeded', createdAt: '2026-11-01T00:00:00Z' },
} as unknown as TenderDetail;

const documentWithGaps = (gaps: number): TenderDocument => ({
  tenderId: item.id,
  pages: [{ page: 0, text: '公告正文', source: 'announcement', paragraph: 1 }],
  status: 'ok',
  contentGaps: Array.from({ length: gaps }, (_, index) => ({ source: 'announcement' as const, ord: index + 1 })),
});

function analysisOf(options: { partial?: boolean; codes?: string[] } = {}): Analysis {
  return {
    analysisId: 'AN-1', tenderId: item.id, tenderVersion: 1, type: 'team', status: 'succeeded', version: 1,
    visibility: 'team', summary: '', sections: [{ number: 1, title: '结论', markdown: '可以投。', citations: [] }],
    citations: [], rubricVersion: 'v1', modelVersion: 'm1', triggeredBy: 'u1', createdAt: '2026-11-01T00:00:00Z',
    ...(options.partial === undefined ? {} : { partial: options.partial }),
    ...(options.codes ? { warnings: options.codes.map((code) => ({ code })) } : {}),
  } as unknown as Analysis;
}

function detailActions(document?: TenderDocument): DetailActions {
  return {
    generate: vi.fn(), cancel: vi.fn(), export: vi.fn(), share: vi.fn(), claim: vi.fn(), status: vi.fn(),
    feedback: vi.fn(), saveNote: vi.fn(async () => undefined), deleteNote: vi.fn(async () => undefined),
    loadOriginal: vi.fn(async () => document ?? { tenderId: item.id, pages: [] }), loadTimeline: vi.fn(async () => []),
    loadCases: vi.fn(async () => ({ items: [] })),
    readAttachment: vi.fn(async () => ({ name: 'x', bytes: new Uint8Array() })),
    openAttachment: vi.fn(async () => undefined), saveAttachment: vi.fn(async () => undefined),
    loadContact: vi.fn(async () => ({})), deleteContact: vi.fn(async () => undefined),
  };
}

function renderDetail(analysis: Analysis, document?: TenderDocument) {
  const actions = detailActions(document);
  render(<RadarDetail
    item={item as Opportunity} items={[item as Opportunity]} notes={[]} analysis={analysis} progress={null}
    busy={false} error={null} onError={vi.fn()} onSelect={vi.fn()} actions={actions} localContactAvailable={false}
  />);
  fireEvent.click(screen.getByRole('tab', { name: '团队详评' }));
  return actions;
}

/** 让报告的缺口句子拿到平台处数：打开原文 tab 加载文档，再回到详评。 */
async function loadOriginalThenBack() {
  fireEvent.click(screen.getByRole('tab', { name: /^招标原文/ }));
  await screen.findByTestId('document-body');
  fireEvent.click(screen.getByRole('tab', { name: '团队详评' }));
}

afterEach(cleanup);

describe('partial analysis · known reasons', () => {
  // 变异探针验证过（docs/operations/mutation-audit.md）——重写这个用例后需要重新探针。
  it('labels skipped budget with its own sentence and the severity-first badge', () => {
    renderDetail(analysisOf({ partial: true, codes: ['skipped_budget'] }));
    expect(screen.getByTestId('partial-badge').textContent).toBe('部分完成：本次未读取原文');
    const report = screen.getByTestId('report-partial').textContent ?? '';
    expect(report).toContain('本次详评未能读取招标原文（今日正文抓取额度已用完），结论仅基于公告字段，请以原文为准。');
  });

  it('labels announcement gaps and only writes the gap count the platform sent', async () => {
    renderDetail(analysisOf({ partial: true, codes: ['announcement_content_gaps'] }), documentWithGaps(2));
    // 文档没加载时宁可不写处数。
    expect(screen.getByTestId('report-partial').textContent).toContain('原文有缺失，依据不完整。');
    await loadOriginalThenBack();
    const report = screen.getByTestId('report-partial').textContent ?? '';
    expect(report).toContain('原文有缺失（2 处），依据不完整。');
    expect(report).not.toContain('（3 处）');
  });

  it('labels requirements not extracted with its own sentence', () => {
    renderDetail(analysisOf({ partial: true, codes: ['requirements_not_extracted'] }));
    expect(screen.getByTestId('partial-badge').textContent).toBe('部分完成：要求未抽取');
    expect(screen.getByTestId('report-partial').textContent)
      .toContain('正文已直接阅读，但招标要求未能完整抽取；要求与匹配结果可能缺失。');
  });

  it('orders every present reason by platform severity inside one container', async () => {
    renderDetail(analysisOf({
      partial: true,
      codes: ['requirements_not_extracted', 'announcement_content_gaps', 'skipped_budget'],
    }), documentWithGaps(1));
    await loadOriginalThenBack();
    const report = screen.getByTestId('report-partial');
    const text = report.textContent ?? '';
    const skipped = text.indexOf('本次详评未能读取招标原文');
    const gaps = text.indexOf('原文有缺失（1 处）');
    const requirements = text.indexOf('正文已直接阅读');
    // 三个位置都在同一容器里，且严格递增：额度 → 缺口 → 要求未抽取。
    expect(skipped).toBeGreaterThanOrEqual(0);
    expect(gaps).toBeGreaterThan(skipped);
    expect(requirements).toBeGreaterThan(gaps);
    expect(within(report).getAllByTestId('partial-reason')).toHaveLength(3);
    expect(screen.getByTestId('partial-badge').textContent).toBe('部分完成：本次未读取原文');
  });
});

describe('partial analysis · unknown code', () => {
  it('falls back to “部分完成” and never leaks the raw code or an English enum', () => {
    renderDetail(analysisOf({ partial: true, codes: ['mystery_gap'] }));
    expect(screen.getByTestId('partial-badge').textContent).toBe('部分完成');
    expect(screen.queryByTestId('partial-reasons')).toBeNull();
    const text = document.body.textContent ?? '';
    expect(text).not.toContain('mystery_gap');
    expect(text).not.toMatch(/partial|requirements_not_extracted|announcement_content_gaps|skipped_budget/);
  });
});

describe('partial analysis · absent or false', () => {
  it('shows no “部分完成” trace when partial is missing', () => {
    renderDetail(analysisOf());
    expect(screen.queryByTestId('partial-badge')).toBeNull();
    expect(screen.queryByTestId('report-partial')).toBeNull();
    expect(screen.queryAllByText(/部分完成/)).toHaveLength(0);
  });

  it('shows no “部分完成” trace and no completeness claim when partial is false', () => {
    renderDetail(analysisOf({ partial: false, codes: ['requirements_not_extracted'] }));
    expect(screen.queryByTestId('partial-badge')).toBeNull();
    expect(screen.queryByTestId('report-partial')).toBeNull();
    expect(screen.queryAllByText(/部分完成/)).toHaveLength(0);
    // 我们从不说“完整/已完整”，只标异常。
    expect(screen.queryAllByText(/完整/)).toHaveLength(0);
  });
});

describe('partial analysis · export stays available', () => {
  it('keeps the export entry enabled and marks it when partial is true', () => {
    renderDetail(analysisOf({ partial: true, codes: ['requirements_not_extracted'] }));
    const button = screen.getByTestId('export-brief') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(button.title).toContain('部分完成');
  });

  it('keeps the export entry enabled and unmarked when partial is missing', () => {
    renderDetail(analysisOf());
    const button = screen.getByTestId('export-brief') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    // 没标：不是标成“完整”，更不是把 -part 写进导出入口。
    expect(button.title).not.toContain('部分完成');
    expect(button.title).not.toContain('-part');
  });
});
