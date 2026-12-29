import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act, within } from '@testing-library/react';
import { App } from '../src/App.js';
import { ApprovalInboxProvider } from '../src/trust/ApprovalInbox.js';
import { ApprovalDrawer } from '../src/trust/ApprovalDrawer.js';
import { ApprovalCard } from '../src/trust/ApprovalCard.js';

afterEach(cleanup);

function proposal(over: Record<string, unknown> = {}) {
  return {
    id: 'p1', requestId: 'r1', sessionId: 's1', profileId: 'general', risk: 'write', status: 'pending',
    toolName: 'write', targetSystem: 'platform:fs.write', summary: '写入 a.txt', payload: {}, payloadHash: 'h',
    createdAt: Date.now(),
    ruleId: 'policy.external-write', reason: '工作区外写入需要确认',
    capability: 'fs.write', resourceKind: 'path', memoryEligible: null,
    ...over,
  };
}

function makeAppApi(over: Record<string, unknown> = {}) {
  const listeners: Record<string, Set<(p: any) => void>> = {};
  const channels: Record<string, (p: any) => void> = {};
  const api = {
    on: vi.fn((channel: string, cb: any) => {
      (listeners[channel] ??= new Set()).add(cb);
      channels[channel] = (p: any) => (listeners[channel] ?? new Set()).forEach((fn) => fn(p));
      return () => { listeners[channel]?.delete(cb); };
    }),
    getLocalSubject: vi.fn().mockResolvedValue({ userId: 'alice', roles: ['admin', 'reviewer'] }),
    getProfile: vi.fn().mockResolvedValue({ pages: {} }),
    listPendingApprovals: vi.fn().mockResolvedValue([]),
    listErrors: vi.fn().mockResolvedValue([]),
    listErrorsPage: vi.fn().mockResolvedValue({ items: [], totalGroups: 0, unreadGroups: 0, hasMore: false }),
    appendError: vi.fn().mockResolvedValue({ id: 'e', message: '', source: '', createdAt: 0, read: false }),
    clearError: vi.fn().mockResolvedValue({ ok: true }),
    clearErrors: vi.fn().mockResolvedValue({ ok: true }),
    markAllErrorsRead: vi.fn().mockResolvedValue({ ok: true }),
    listAgents: vi.fn().mockResolvedValue([{ id: 'general', name: '通用智能体', surfaceType: 'chat' }]),
    listChatSessions: vi.fn().mockResolvedValue([]),
    getChatSession: vi.fn().mockResolvedValue({}),
    openChatSession: vi.fn().mockResolvedValue({ entries: [] }),
    getChatState: vi.fn().mockResolvedValue({ streaming: false, steering: [], followUp: [] }),
    getSettings: vi.fn().mockResolvedValue({ chatDetailLevel: 'standard' }),
    getModelOptions: vi.fn().mockResolvedValue({ defaultModel: null, models: [] }),
    allocateAutoWorkspace: vi.fn().mockResolvedValue({ workspacePath: 'C:/ws' }),
    chooseWorkspace: vi.fn().mockResolvedValue({}),
    getRuntimePool: vi.fn().mockResolvedValue({ maxAgents: 4, active: 0, queued: 0, slots: [], queue: [] }),
    decideApproval: vi.fn().mockResolvedValue({}),
    decideApprovalsBatch: vi.fn(async (ids: string[], approved: boolean) => ({
      ok: true, results: ids.map((id) => ({ id, status: approved ? 'approved' : 'denied' })), decided: ids.length, skippedHighRisk: 0,
    })),
    auditApprovalUiAction: vi.fn().mockResolvedValue({ ok: true }),
    queryAudit: vi.fn().mockResolvedValue([]),
    ...over,
  };
  (window as any).sparkii = api;
  return { api, channels };
}

describe('approvals self-service noise reduction', () => {
  it('closing drawer is not reset by new routine proposals; topbar approvals opens the real center page', async () => {
    const { channels } = makeAppApi();
    render(<App />);
    await screen.findByTestId('home-greeting');
    act(() => { channels['approval'](proposal({ id: 'w1', requestId: 'r1', summary: '写入一' })); });
    const drawer = await screen.findByRole('dialog', { name: '需要你确认' });
    fireEvent.click(within(drawer).getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '需要你确认' })).toBeNull());
    // 新普通提案不再把 dismissed 重置导致反复弹出
    act(() => { channels['approval'](proposal({ id: 'w2', requestId: 'r2', summary: '写入二' })); });
    expect(screen.queryByRole('dialog', { name: '需要你确认' })).toBeNull();
    // 顶部审批入口真正打开审批中心页面
    fireEvent.click(document.querySelector('.ui-approval-trigger') as HTMLButtonElement);
    expect(await screen.findByRole('heading', { name: '审批中心' })).toBeTruthy();
    expect(screen.getByText('写入二')).toBeTruthy();
  });

  it('pausing auto-popup suppresses routine drawer even for new proposals; high-risk modal is unaffected', async () => {
    const { channels } = makeAppApi();
    render(<App />);
    await screen.findByTestId('home-greeting');
    act(() => { channels['approval'](proposal({ id: 'w1', requestId: 'r1' })); });
    const drawer = await screen.findByRole('dialog', { name: '需要你确认' });
    fireEvent.click(within(drawer).getByRole('button', { name: /暂停自动弹出/ }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '需要你确认' })).toBeNull());
    act(() => { channels['approval'](proposal({ id: 'w2', requestId: 'r2', summary: '写入三' })); });
    expect(screen.queryByRole('dialog', { name: '需要你确认' })).toBeNull();
    act(() => { channels['approval'](proposal({ id: 'h1', requestId: 'rh', risk: 'high-risk', summary: '永久删除 A' })); });
    expect(screen.getByRole('dialog', { name: '永久删除 A' })).toBeTruthy();
  });

  it('drawer batch allow applies only to routine proposals and skips high-risk; card shows ruleId/reason/noise hint', async () => {
    const decideApprovalsBatch = vi.fn(async (ids: string[], approved: boolean) => ({
      ok: true, results: ids.map((id) => ({ id, status: approved ? 'approved' : 'denied' })), decided: ids.length, skippedHighRisk: 1,
    }));
    const api = {
      listPendingApprovals: async () => [
        proposal({ id: 'w1', requestId: 'r1', summary: '普通一' }),
        proposal({ id: 'w2', requestId: 'r2', summary: '普通二', toolName: 'bash', capability: 'process.exec', resourceKind: 'command', memoryEligible: 'session-shell' }),
        proposal({ id: 'h1', requestId: 'rh', summary: '高危删除', risk: 'high-risk', toolName: 'bash', memoryEligible: null }),
      ],
      decideApproval: vi.fn(async () => ({})),
      decideApprovalsBatch,
      on: () => () => {},
    };
    render(
      <ApprovalInboxProvider api={api as never}>
        <ApprovalDrawer open currentSessionId="s1" onClose={() => {}} />
      </ApprovalInboxProvider>,
    );
    await screen.findAllByTestId('approval-queue-item');
    expect(screen.queryByText('高危删除')).toBeNull();
    expect(screen.getAllByTestId('approval-reason')[0]!.textContent).toContain('policy.external-write');
    expect(screen.getAllByTestId('approval-noise-hint').length).toBeGreaterThanOrEqual(2);
    fireEvent.click(screen.getByText('全部允许（普通）'));
    await waitFor(() => expect(decideApprovalsBatch).toHaveBeenCalled());
    expect(decideApprovalsBatch.mock.calls[0]![0].sort()).toEqual(['w1', 'w2']);
    expect(decideApprovalsBatch.mock.calls[0]![1]).toBe(true);
  });

  it('requireApproval proposals are never included in batch and show individual-only group', async () => {
    const decideApprovalsBatch = vi.fn(async (ids: string[], approved: boolean) => ({
      ok: true,
      results: ids.map((id) => ({ id, status: approved ? 'approved' : 'denied' })),
      decided: ids.length,
      skippedHighRisk: 0,
      skippedRequiresIndividual: 0,
    }));
    const api = {
      listPendingApprovals: async () => [
        proposal({ id: 'w1', requestId: 'r1', summary: '普通写入' }),
        proposal({
          id: 'req1', requestId: 'rq', summary: 'Profile 要求逐条确认', risk: 'write',
          ruleId: 'profile.require-approval', individualOnly: true,
          capability: 'fs.write', resourceKind: 'path', memoryEligible: null,
        }),
      ],
      decideApproval: vi.fn(async () => ({})),
      decideApprovalsBatch,
      on: () => () => {},
    };
    render(
      <ApprovalInboxProvider api={api as never}>
        <ApprovalDrawer open currentSessionId="s1" onClose={() => {}} />
      </ApprovalInboxProvider>,
    );
    await screen.findAllByTestId('approval-queue-item');
    expect(screen.getByTestId('approval-individual-group').textContent).toContain('Profile 要求逐条确认');
    // requireApproval 卡片不提供信任目录/会话允许
    const requireCard = screen.getByText('Profile 要求逐条确认').closest('.ui-approval-queue-item')!;
    expect(requireCard.textContent).not.toContain('信任此目录');
    expect(requireCard.textContent).not.toContain('本会话允许');
    expect(requireCard.textContent).toContain('不可批量');
    fireEvent.click(screen.getByText('全部允许（普通）'));
    await waitFor(() => expect(decideApprovalsBatch).toHaveBeenCalled());
    expect(decideApprovalsBatch.mock.calls[0]![0]).toEqual(['w1']);
  });

  it('pausing auto-popup still surfaces requireApproval proposals (cannot be paused/dismissed away)', async () => {
    const { channels } = makeAppApi();
    render(<App />);
    await screen.findByTestId('home-greeting');
    act(() => { channels['approval'](proposal({ id: 'w1', requestId: 'r1', summary: '普通一' })); });
    const drawer = await screen.findByRole('dialog', { name: '需要你确认' });
    fireEvent.click(within(drawer).getByRole('button', { name: /暂停自动弹出/ }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '需要你确认' })).toBeNull());
    act(() => { channels['approval'](proposal({ id: 'w2', requestId: 'r2', summary: '普通二' })); });
    expect(screen.queryByRole('dialog', { name: '需要你确认' })).toBeNull();
    act(() => { channels['approval'](proposal({
      id: 'req2', requestId: 'rq2', summary: 'Profile 强制逐条', risk: 'write',
      ruleId: 'profile.require-approval', individualOnly: true, capability: 'fs.write',
      resourceKind: 'path', memoryEligible: null,
    })); });
    const reopened = await screen.findByRole('dialog', { name: '需要你确认' });
    expect(within(reopened).getByText('Profile 强制逐条')).toBeTruthy();
    expect(within(reopened).getByTestId('approval-individual-group').textContent).toContain('不可暂停');
  });

  it('ApprovalCard high-risk never offers session/trust/batch-escaping actions', () => {
    render(<ApprovalCard proposal={proposal({ risk: 'high-risk', summary: '永久删除', memoryEligible: 'session-shell' }) as never} />);
    expect(screen.getByTestId('approval-noise-hint').textContent).toContain('不可关闭');
    expect(screen.queryByText('本会话允许普通 Shell')).toBeNull();
    expect(screen.queryByText('信任此目录')).toBeNull();
  });
});
