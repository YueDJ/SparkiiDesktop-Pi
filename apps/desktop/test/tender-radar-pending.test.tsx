/**
 * 未评分 pending 的 30 秒退化：30 秒内「平台正在评分」+ 进行中动效，30 秒后停动效、
 * 改成静态文案并给一个刷新动作。只对 pending 生效，不做轮询、不发请求。
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TenderDetail } from '@sparkii/connectors';
import { RadarDetail, type DetailActions } from '../agents/tender-radar/surface/components/radar-detail.js';

const item: TenderDetail = {
  id: 'P1', title: '正在评分的商机', kind: 'announcement', buyer: '采购单位', region: '广州',
  category: '直饮水', deadline: '2099-01-01', publishedAt: '2026-12-01', updatedAt: '2026-12-01',
  version: 1, sources: [], summary: '一段事实摘要', hasDetail: false, privacy: 'team', attachments: [], versions: [],
  scoreUnavailable: { code: 'pending', reason: '平台正在评分，请稍后查看', retryable: false },
};

function actions(): DetailActions {
  return {
    generate: vi.fn(), cancel: vi.fn(), export: vi.fn(), share: vi.fn(), claim: vi.fn(), status: vi.fn(),
    feedback: vi.fn(), createBid: vi.fn(), saveNote: vi.fn(async () => undefined), deleteNote: vi.fn(async () => undefined),
    loadOriginal: vi.fn(async () => ({ tenderId: 'P1', pages: [] })),
    loadTimeline: vi.fn(async () => []),
    loadCases: vi.fn(async () => []),
    readAttachment: vi.fn(async () => ({ name: 'x', bytes: new Uint8Array() })),
    openAttachment: vi.fn(async () => undefined), saveAttachment: vi.fn(async () => undefined),
    loadContact: vi.fn(async () => ({})), deleteContact: vi.fn(async () => undefined), openBidAvailable: false,
  };
}

function renderDetail(onRefreshDetail = vi.fn()) {
  render(<RadarDetail
    item={item} items={[item]} notes={[]} analysis={null} progress={null} busy={false} error={null}
    onError={vi.fn()} onSelect={vi.fn()} actions={actions()} localContactAvailable={false}
    onRefreshDetail={onRefreshDetail}
  />);
  return onRefreshDetail;
}

afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('pending 30s degradation', () => {
  it('shows a live state, then a static one with a refresh action and no animation', async () => {
    vi.useFakeTimers();
    const refresh = renderDetail();
    await act(async () => { await Promise.resolve(); });
    const verdict = screen.getByTestId('decision-verdict');
    expect(verdict.textContent).toContain('平台正在评分');
    expect(verdict.querySelector('.verdict-dot')).toBeTruthy();
    // code 只进 tooltip，不进正文。
    expect(verdict.textContent).not.toContain('pending');
    expect(verdict.getAttribute('title')).toContain('pending');

    act(() => { vi.advanceTimersByTime(30_000); });
    expect(verdict.textContent).toContain('还没算完');
    expect(verdict.querySelector('.verdict-dot')).toBeNull();
    expect(screen.getAllByRole('button', { name: '刷新' }).length).toBeGreaterThan(0);

    fireEvent.click(screen.getAllByRole('button', { name: '刷新' })[0]);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
