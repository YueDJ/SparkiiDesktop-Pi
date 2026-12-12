/**
 * ② 详评「部分完成」只在 `partial === true` 时出现：
 * - 三个已知 code 各有一句中文原因；
 * - 未知 code 只降到「部分完成」，不露原始 code / 英文枚举；
 * - `false` 与缺失都不标（我们从不宣称“完整”）；
 * - partial 只参与标注，不挡导出。
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Analysis, TenderDetail } from '@sparkii/connectors';
import { RadarDetail, type DetailActions } from '../agents/tender-radar/surface/components/radar-detail.js';
import type { Opportunity } from '../agents/tender-radar/surface/model.js';

const item = {
  id: 'T-partial', title: '待标注商机', kind: 'announcement', buyer: '采购单位', region: '广州', category: '直饮水',
  deadline: '2099-01-01', publishedAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z', version: 1,
  sources: [], summary: '', hasDetail: true, privacy: 'team', attachments: [], versions: [],
  analysisSummary: { analysisId: 'AN-1', type: 'team', version: 1, status: 'succeeded', createdAt: '2026-11-01T00:00:00Z' },
} as unknown as TenderDetail;

function analysisOf(options: { partial?: boolean; codes?: string[] } = {}): Analysis {
  return {
    analysisId: 'AN-1', tenderId: item.id, tenderVersion: 1, type: 'team', status: 'succeeded', version: 1,
    visibility: 'team', summary: '', sections: [{ number: 1, title: '结论', markdown: '可以投。', citations: [] }],
    citations: [], rubricVersion: 'v1', modelVersion: 'm1', triggeredBy: 'u1', createdAt: '2026-11-01T00:00:00Z',
    ...(options.partial === undefined ? {} : { partial: options.partial }),
    ...(options.codes ? { warnings: options.codes.map((code) => ({ code })) } : {}),
  } as unknown as Analysis;
}

function detailActions(): DetailActions {
  return {
    generate: vi.fn(), cancel: vi.fn(), export: vi.fn(), share: vi.fn(), claim: vi.fn(), status: vi.fn(),
    feedback: vi.fn(), createBid: vi.fn(), saveNote: vi.fn(async () => undefined), deleteNote: vi.fn(async () => undefined),
    loadOriginal: vi.fn(async () => ({ tenderId: item.id, pages: [] })), loadTimeline: vi.fn(async () => []),
    loadCases: vi.fn(async () => []),
    readAttachment: vi.fn(async () => ({ name: 'x', bytes: new Uint8Array() })),
    openAttachment: vi.fn(async () => undefined), saveAttachment: vi.fn(async () => undefined),
    loadContact: vi.fn(async () => ({})), deleteContact: vi.fn(async () => undefined), openBidAvailable: false,
  };
}

function renderDetail(analysis: Analysis) {
  const actions = detailActions();
  render(<RadarDetail
    item={item as Opportunity} items={[item as Opportunity]} notes={[]} analysis={analysis} progress={null}
    busy={false} error={null} onError={vi.fn()} onSelect={vi.fn()} actions={actions} localContactAvailable={false}
  />);
  return actions;
}

afterEach(cleanup);

describe('partial analysis · known reasons', () => {
  it.each([
    ['requirements_not_extracted', '部分完成：要求未抽取'],
    ['announcement_content_gaps', '部分完成：公告正文有缺口'],
    ['skipped_budget', '部分完成：撞到额度上限'],
  ])('labels %s as “%s” in the header and the report', (code, label) => {
    renderDetail(analysisOf({ partial: true, codes: [code] }));
    expect(screen.getByTestId('partial-badge').textContent).toBe(label);
    expect(screen.getByTestId('report-partial').textContent).toContain(label);
  });
});

describe('partial analysis · unknown code', () => {
  it('falls back to “部分完成” and never leaks the raw code or an English enum', () => {
    renderDetail(analysisOf({ partial: true, codes: ['mystery_gap'] }));
    expect(screen.getByTestId('partial-badge').textContent).toBe('部分完成');
    expect(screen.getByTestId('report-partial').textContent).toContain('部分完成');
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
