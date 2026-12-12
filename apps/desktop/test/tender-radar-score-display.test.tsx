/**
 * 分数显示口径：大号总分与档位用平台给的 total/band，分项照常显示数字；
 * 私有行的「本地估算」必须和分数同级；决策条不再重复「重算评分」按钮。
 */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TenderDetail, TenderScore } from '@sparkii/connectors';
import { RadarDetail, type DetailActions } from '../agents/tender-radar/surface/components/radar-detail.js';
import { bandLabel, DEFAULT_FILTERS, scoreLocally, type PrivateOpportunity } from '../agents/tender-radar/surface/model.js';
import { RadarList } from '../agents/tender-radar/surface/components/radar-list.js';

const dimensions: TenderScore['dimensions'] = [
  { key: '品类匹配', score: 28, max: 30, reason: '品类高度重合', evidence: [] },
  { key: '场景/客户', score: 12, max: 15, reason: '同类场景', evidence: [] },
  { key: '规模/预算', score: 11, max: 15, reason: '量级接近', evidence: [] },
  { key: '资质门槛', score: 6, max: 15, reason: '需要安装资质', evidence: [] },
  { key: '区域/服务', score: 9, max: 10, reason: '本地网点', evidence: [] },
  { key: '时间/可投性', score: 7, max: 10, reason: '窗口偏紧', evidence: [] },
  { key: '竞争/历史', score: 4, max: 5, reason: '本地代理为主', evidence: [] },
];
const teamScore: TenderScore = {
  type: 'quick', total: 86, band: 'strong', confidence: 'high', dimensions,
  reasons: ['同规模项目经验'], risks: ['安装窗口只有 5 天'], blockers: [], rubricVersion: 'v', modelVersion: 'v',
};

const teamItem: TenderDetail = {
  id: 'S1', title: '直饮水设备采购', kind: 'announcement', buyer: '某医院', region: '广州', category: '直饮水',
  budget: { amount: 800_000, currency: 'CNY' }, deadline: '2099-01-01', publishedAt: '2026-12-01',
  updatedAt: '2026-12-01', version: 1, sources: [], summary: '摘要', score: teamScore,
  hasDetail: true, privacy: 'team', attachments: [], versions: [],
};

const privateItem: PrivateOpportunity = {
  kind: 'private', id: 'P1', title: '本地净水维保', buyer: '本地采购人', region: '深圳', category: '维保服务',
  budget: 480_000, deadline: '2099-02-01', createdAt: '2026-12-01', updatedAt: '2026-12-01',
  attachments: [], timeline: [],
};
const localScore = scoreLocally(privateItem);
const privateWithScore: PrivateOpportunity = { ...privateItem, score: localScore };

function actions(): DetailActions {
  return {
    generate: vi.fn(), cancel: vi.fn(), export: vi.fn(), share: vi.fn(), claim: vi.fn(), status: vi.fn(),
    feedback: vi.fn(), createBid: vi.fn(), saveNote: vi.fn(async () => undefined), deleteNote: vi.fn(async () => undefined),
    loadOriginal: vi.fn(async () => ({ tenderId: 'S1', pages: [] })), loadTimeline: vi.fn(async () => []),
    loadCases: vi.fn(async () => []), readAttachment: vi.fn(async () => ({ name: 'x', bytes: new Uint8Array() })),
    openAttachment: vi.fn(async () => undefined), saveAttachment: vi.fn(async () => undefined),
    loadContact: vi.fn(async () => ({})), deleteContact: vi.fn(async () => undefined), openBidAvailable: false,
  };
}

function renderDetail(item: TenderDetail | PrivateOpportunity, detailActions = actions()) {
  render(<RadarDetail
    item={item} items={[item]} notes={[]} analysis={null} progress={null} busy={false} error={null}
    onError={vi.fn()} onSelect={vi.fn()} actions={detailActions} localContactAvailable={false}
  />);
  return detailActions;
}

afterEach(cleanup);

describe('score display', () => {
  it('shows the platform total and band, and keeps every dimension number visible', () => {
    renderDetail(teamItem);
    expect(screen.getByText('86 / 100')).toBeTruthy();
    const fit = screen.getByTestId('fit-panel');
    expect(within(fit).getByText('86')).toBeTruthy();
    expect(within(fit).getByText('强匹配')).toBeTruthy();
    expect(fit.textContent).toContain('品类匹配');
    expect(fit.textContent).toContain('28/30');
    expect(fit.textContent).toContain('资质门槛');
    expect(fit.textContent).toContain('6/15');
  });

  it('marks a private score as a local estimate next to the score', () => {
    renderDetail(privateWithScore);
    expect(screen.getByText(`${localScore.total} / 100`)).toBeTruthy();
    expect(screen.getAllByText('本地估算').length).toBeGreaterThan(0);
    expect(screen.getByTestId('decision-verdict').textContent).toBe('可跟进');
    expect(screen.queryByText(/建议投标|建议放弃/)).toBeNull();
  });

  it('keeps only one retry entry: the one inside the fit panel', () => {
    const unscored = {
      ...teamItem, id: 'S2', score: undefined,
      scoreUnavailable: { code: 'timeout', reason: '评分服务超时', retryable: true },
    } as TenderDetail;
    const detailActions = renderDetail(unscored);
    const bar = screen.getByTestId('decision-bar');
    expect(within(bar).queryByRole('button', { name: '重算评分' })).toBeNull();
    const fit = screen.getByTestId('fit-panel');
    fireEvent.click(within(fit).getByRole('button', { name: '重算评分' }));
    expect(detailActions.generate).toHaveBeenCalled();
  });
});

describe('band rendering contract', () => {
  it('maps only visible score bands and never leaks an enum', () => {
    expect(bandLabel('strong')).toBe('强匹配');
    expect(bandLabel('excluded')).toBeNull();
    expect(bandLabel('whatever')).toBeNull();
    expect(bandLabel(undefined)).toBeNull();
  });

  it('never renders excluded/unknown in list, filter options or detail', () => {
    const excluded = {
      ...teamItem, id: 'S3', title: '被排除行',
      score: { ...teamScore, band: 'excluded' as never },
    };
    render(<RadarList
      items={[excluded]} filters={DEFAULT_FILTERS} setFilters={vi.fn()} loading={false} error={null} offline={false}
      onRefresh={vi.fn()} onOpen={vi.fn()} onManual={vi.fn()}
    />);
    expect(screen.queryByText('excluded')).toBeNull();
    expect(screen.queryByText('已排除')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /筛选/ }));
    expect(screen.queryByRole('option', { name: '已排除' })).toBeNull();
    cleanup();

    renderDetail(excluded);
    expect(screen.queryByText('excluded')).toBeNull();
    expect(screen.queryByText('已排除')).toBeNull();
  });
});

describe('dimension max is data-driven', () => {
  const itemWith = (max: number) => ({
    ...teamItem,
    score: {
      ...teamScore, total: 10, band: 'watch' as const,
      dimensions: [{ key: '品类匹配', score: 10, max, reason: '理由', evidence: [] }],
    },
  });

  it('shows the denominator and bar width from the dimension max', () => {
    renderDetail(itemWith(40));
    const fit = screen.getByTestId('fit-panel');
    expect(within(fit).getByText('/40')).toBeTruthy();
    expect((fit.querySelector('.fit-bar i') as HTMLElement).style.width).toBe('25%');
  });

  it('omits the denominator and uses a zero-width bar when max is missing or invalid', () => {
    renderDetail(itemWith(0));
    const fit = screen.getByTestId('fit-panel');
    expect(fit.textContent).not.toContain('undefined');
    expect(fit.textContent).not.toContain('/0');
    expect((fit.querySelector('.fit-bar i') as HTMLElement).style.width).toBe('0%');
  });
});
