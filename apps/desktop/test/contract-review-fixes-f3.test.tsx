import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { ContractAgentSurface } from '../agents/contract-review/surface/index.js';
import { ProgressView } from '../agents/contract-review/surface/components/ProgressView.js';
import { FindingList } from '../agents/contract-review/surface/components/FindingList.js';
import { deriveFindingCounts } from '../agents/contract-review/surface/state/contract-view-state.js';
import {
  REVIEW_ID,
  clearSparkii,
  enterpriseConfig,
  installSparkii,
  makeActions,
  makeItems,
  makeRunningProgress,
  makeSession,
} from './contract-review-ui-helpers.js';

const AGENT = { id: 'contract-review', name: '合同审核智能体', surfaceType: 'workflow' as const };

afterEach(() => {
  cleanup();
  clearSparkii();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function renderSurface(apiOver: Record<string, unknown> = {}) {
  const mock = installSparkii(apiOver);
  const actions = makeActions();
  render(
    <ContractAgentSurface
      agent={AGENT}
      sessionId="s-1"
      mode="live"
      session={makeSession()}
      actions={actions}
    />,
  );
  return { ...mock, actions };
}

function completedList() {
  return {
    reviews: [{
      reviewId: REVIEW_ID,
      fileName: '采购框架协议.docx',
      status: 'completed',
      configVersion: 3,
      configSource: 'enterprise',
      checklistLabel: '辰普森标准清单 v3',
      updatedAt: '2026-12-23T02:28:00Z',
      documentPath: 'C:/docs/采购框架协议.docx',
      summary: { total: 5, mustFix: 2, negotiate: 1, lowConfirm: 2, needsLegal: 1 },
    }],
  };
}

describe('B-07 合同审核「最近审核」失败态', () => {
  it('reject 时显示错误卡与原因，不出现「暂无最近审核」空态；重试成功可恢复列表', async () => {
    const contractListReviews = vi.fn()
      .mockRejectedValueOnce(new Error('平台记录读取超时'))
      .mockResolvedValueOnce(completedList());
    const { api } = renderSurface({ contractListReviews });

    const error = await screen.findByTestId('recent-error');
    expect(error.getAttribute('role')).toBe('alert');
    expect(error.textContent).toContain('最近审核读取失败：平台记录读取超时');
    // 否定断言：失败不得伪装成首次空态。
    expect(screen.queryByTestId('recent-empty')).toBeNull();
    expect(screen.getByTestId('contract-workbench').textContent).not.toContain('暂无最近审核');

    fireEvent.click(screen.getByTestId('recent-error-retry'));
    await screen.findByTestId('recent-row');
    expect(screen.queryByTestId('recent-error')).toBeNull();
    expect(api.contractListReviews).toHaveBeenCalledTimes(2);
  });

  it('关闭错误卡后不显示首次空态', async () => {
    const contractListReviews = vi.fn().mockRejectedValue(new Error('断网'));
    renderSurface({ contractListReviews });
    await screen.findByTestId('recent-error');
    fireEvent.click(screen.getByTestId('recent-error-dismiss'));
    expect(screen.queryByTestId('recent-error')).toBeNull();
    expect(screen.queryByTestId('recent-empty')).toBeNull();
    expect(screen.getByTestId('contract-workbench').textContent).not.toContain('暂无最近审核');
  });

  it('二次读取失败时保留旧列表并顶部提示错误', async () => {
    const contractListReviews = vi.fn()
      .mockResolvedValueOnce(completedList())
      .mockRejectedValueOnce(new Error('临时连接失败'));
    renderSurface({ contractListReviews });
    await screen.findByTestId('recent-row');

    fireEvent.click(screen.getByTestId('open-settings'));
    fireEvent.click(await screen.findByLabelText('返回工作台'));
    const error = await screen.findByTestId('recent-error');
    expect(error.textContent).toContain('最近审核读取失败：临时连接失败');
    // 旧列表仍然在，不被失败清空。
    expect(screen.getByTestId('recent-row').textContent).toContain('采购框架协议.docx');
    expect(screen.queryByTestId('recent-empty')).toBeNull();
  });

  it('主进程 resolve {ok:false,error} 时显示错误卡与原因，不出现空态；重试成功恢复列表', async () => {
    const contractListReviews = vi.fn()
      .mockResolvedValueOnce({ ok: false, error: { code: 'UNAVAILABLE', message: '合同审核服务尚未就绪' } })
      .mockResolvedValueOnce({ ok: true, ...completedList() });
    const { api } = renderSurface({ contractListReviews });

    const error = await screen.findByTestId('recent-error');
    expect(error.getAttribute('role')).toBe('alert');
    expect(error.textContent).toContain('最近审核读取失败：合同审核服务尚未就绪');
    expect(screen.queryByTestId('recent-empty')).toBeNull();
    expect(screen.getByTestId('contract-workbench').textContent).not.toContain('暂无最近审核');

    fireEvent.click(screen.getByTestId('recent-error-retry'));
    await screen.findByTestId('recent-row');
    expect(screen.queryByTestId('recent-error')).toBeNull();
    expect(api.contractListReviews).toHaveBeenCalledTimes(2);
  });

  it('二次读取返回 {ok:false,error} 时保留旧列表并顶部提示错误', async () => {
    const contractListReviews = vi.fn()
      .mockResolvedValueOnce({ ok: true, ...completedList() })
      .mockResolvedValueOnce({ ok: false, error: { code: 'LIST_FAILED', message: '读取最近审核列表失败，请稍后重试' } });
    renderSurface({ contractListReviews });
    await screen.findByTestId('recent-row');

    fireEvent.click(screen.getByTestId('open-settings'));
    fireEvent.click(await screen.findByLabelText('返回工作台'));
    const error = await screen.findByTestId('recent-error');
    expect(error.textContent).toContain('最近审核读取失败：读取最近审核列表失败，请稍后重试');
    expect(screen.getByTestId('recent-row').textContent).toContain('采购框架协议.docx');
    expect(screen.queryByTestId('recent-empty')).toBeNull();
  });

  it('成功且确实为空时才显示首次空态', async () => {
    renderSurface({ contractListReviews: vi.fn().mockResolvedValue({ ok: true, reviews: [] }) });
    expect(await screen.findByTestId('recent-empty')).toBeTruthy();
    expect(screen.queryByTestId('recent-error')).toBeNull();
  });
});

describe('C-06 合同审核失败进度页文案与重试动作一致', () => {
  function renderFailed(resumeImpl?: (args: any) => Promise<any>) {
    const contractStartReview = vi.fn(resumeImpl ?? (async () => ({ ok: true, reviewId: REVIEW_ID, sessionId: 's-1', resumed: true })));
    const api = { contractStartReview } as any;
    const onStatusChanged = vi.fn();
    const onProgressChanged = vi.fn();
    const view = render(
      <ProgressView
        api={api}
        sessionId="s-1"
        active={{
          reviewId: REVIEW_ID,
          sessionId: 's-1',
          fileName: '采购框架协议.docx',
          status: 'failed',
          progress: makeRunningProgress({ status: 'failed', groups: [{ id: 'payment', title: '金额、税费与付款', state: 'failed', attempts: 1 }] }),
        }}
        configState={enterpriseConfig()}
        onBack={vi.fn()}
        onOpenResult={vi.fn()}
        onProgressChanged={onProgressChanged}
        onStatusChanged={onStatusChanged}
      />,
    );
    return { ...view, contractStartReview, onStatusChanged, onProgressChanged };
  }

  it('失败态提供「重试本次审核」且文案与按钮对应，不再空喊「稍后重试」', () => {
    renderFailed();
    const banner = screen.getByTestId('progress-failed-error');
    expect(banner.textContent).toContain('重试本次审核');
    expect(banner.textContent).not.toContain('稍后重试');
    const retry = screen.getByTestId('retry-failed-review') as HTMLButtonElement;
    expect(retry.textContent).toContain('重试本次审核');
    expect(retry.disabled).toBe(false);
  });

  it('点击重试复用 resume:true + 原 reviewId，防连点重复提交；失败有提示且可再试', async () => {
    let resolveFirst!: (value: any) => void;
    const contractStartReview = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValueOnce({ ok: false, error: { code: 'UNAVAILABLE', message: 'busy' } });
    const api = { contractStartReview } as any;
    const onStatusChanged = vi.fn();
    render(
      <ProgressView
        api={api}
        sessionId="s-1"
        active={{
          reviewId: REVIEW_ID,
          sessionId: 's-1',
          fileName: '采购框架协议.docx',
          status: 'failed',
          progress: makeRunningProgress({ status: 'failed' }),
        }}
        configState={enterpriseConfig()}
        onBack={vi.fn()}
        onOpenResult={vi.fn()}
        onProgressChanged={vi.fn()}
        onStatusChanged={onStatusChanged}
      />,
    );
    const retry = screen.getByTestId('retry-failed-review') as HTMLButtonElement;
    fireEvent.click(retry);
    fireEvent.click(retry);
    expect(contractStartReview).toHaveBeenCalledTimes(1);
    expect(contractStartReview).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 's-1',
      reviewId: REVIEW_ID,
      resume: true,
    }));
    // 等待中禁用并显示进行中文案。
    expect((screen.getByTestId('retry-failed-review') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('retry-failed-review').textContent).toContain('重试中');

    resolveFirst({ ok: false, error: { code: 'UNAVAILABLE', message: 'busy' } });
    const error = await screen.findByTestId('progress-error');
    expect(error.textContent).toContain('重试');
    // 失败后恢复可点，仍用同一 reviewId（不产生新审核）。
    const again = screen.getByTestId('retry-failed-review') as HTMLButtonElement;
    expect(again.disabled).toBe(false);
    fireEvent.click(again);
    await waitFor(() => expect(contractStartReview).toHaveBeenCalledTimes(2));
    expect(contractStartReview.mock.calls.every((c) => c[0]?.reviewId === REVIEW_ID && c[0]?.resume === true)).toBe(true);
    expect(onStatusChanged).not.toHaveBeenCalled();
  });

  it('重试成功后切回 running 状态', async () => {
    const { contractStartReview, onStatusChanged } = renderFailed();
    fireEvent.click(screen.getByTestId('retry-failed-review'));
    await waitFor(() => expect(contractStartReview).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onStatusChanged).toHaveBeenCalledWith('running'));
  });
});

describe('C-01 合同发现筛选 Tablist 键盘交互', () => {
  function renderList() {
    const items = makeItems();
    const counts = deriveFindingCounts(items, {});
    const onFilterChange = vi.fn();
    const view = render(
      <FindingList
        items={items}
        decisions={{}}
        counts={counts}
        filter="all"
        onFilterChange={onFilterChange}
        selectedId={null}
        onSelect={vi.fn()}
      />,
    );
    return { ...view, onFilterChange, counts };
  }

  it('roving tabIndex、aria-controls/tabpanel 关联：仅当前 Tab 可 Tab 聚焦', () => {
    renderList();
    const tablist = screen.getByRole('tablist');
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((t) => t.getAttribute('tabindex'))).toEqual(['0', '-1', '-1', '-1', '-1']);
    const panel = screen.getByRole('tabpanel');
    expect(panel.id).toBeTruthy();
    const active = tabs[0];
    expect(active.getAttribute('aria-controls')).toBe(panel.id);
    expect(panel.getAttribute('aria-labelledby')).toBe(active.id);
    expect(tablist.getAttribute('aria-label')).toBe('筛选发现');
  });

  it('←/→/Home/End 切换筛选并移动焦点（含边界循环）', () => {
    const { onFilterChange } = renderList();
    const tabs = screen.getAllByRole('tab');
    tabs[0].focus();
    fireEvent.keyDown(tabs[0], { key: 'ArrowRight' });
    expect(onFilterChange).toHaveBeenLastCalledWith('mustFix');
    expect(document.activeElement).toBe(tabs[1]);

    fireEvent.keyDown(tabs[1], { key: 'ArrowLeft' });
    expect(onFilterChange).toHaveBeenLastCalledWith('all');
    expect(document.activeElement).toBe(tabs[0]);

    // 首项向左循环到末项，末项向右循环到首项。
    fireEvent.keyDown(tabs[0], { key: 'ArrowLeft' });
    expect(onFilterChange).toHaveBeenLastCalledWith('needsLegal');
    expect(document.activeElement).toBe(tabs[4]);

    // 从中间项按 End/Home 才真正钉住语义（已在末项按 End 无法区分实现/无操作）。
    tabs[2].focus();
    fireEvent.keyDown(tabs[2], { key: 'End' });
    expect(onFilterChange).toHaveBeenLastCalledWith('needsLegal');
    expect(document.activeElement).toBe(tabs[4]);
    tabs[2].focus();
    fireEvent.keyDown(tabs[2], { key: 'Home' });
    expect(onFilterChange).toHaveBeenLastCalledWith('all');
    expect(document.activeElement).toBe(tabs[0]);
  });
});
