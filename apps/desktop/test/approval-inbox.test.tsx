import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, renderHook, act, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { StrictMode, type ReactNode } from 'react';
import { ApprovalInboxProvider, useSessionApprovals, useApprovalInbox } from '../src/trust/ApprovalInbox.js';
import { ApprovalCard } from '../src/trust/ApprovalCard.js';
import { ApprovalDrawer } from '../src/trust/ApprovalDrawer.js';
import { HighRiskApprovalDialog } from '../src/trust/HighRiskApprovalDialog.js';

afterEach(cleanup);

function proposal(over: Record<string, unknown> = {}) {
  return {
    id: 'p1', requestId: 'r1', sessionId: 's1', risk: 'write', status: 'pending',
    toolName: 'write', targetSystem: 'general', summary: '写入 a.txt', payload: {}, payloadHash: 'h',
    profileId: 'general', createdAt: Date.now(),
    ...over,
  };
}

function makeApi(over: Record<string, unknown> = {}) {
  return {
    listPendingApprovals: async () => [] as unknown[],
    decideApproval: async () => ({}),
    on: () => () => {},
    ...over,
  };
}

function wrapper(api: ReturnType<typeof makeApi>) {
  return ({ children }: { children: ReactNode }) => (
    <ApprovalInboxProvider api={api as never}>{children}</ApprovalInboxProvider>
  );
}

describe('ApprovalInbox', () => {
  it('useSessionApprovals only returns own routine pending', async () => {
    const api = makeApi({
      listPendingApprovals: async () => [
        proposal({ id: 'a', requestId: 'ra', sessionId: 's1', risk: 'write' }),
        proposal({ id: 'b', requestId: 'rb', sessionId: 's2', risk: 'write' }),
        proposal({ id: 'c', requestId: 'rc', sessionId: 's1', risk: 'high-risk' }),
      ],
    });
    const { result } = renderHook(() => useSessionApprovals('s1'), { wrapper: wrapper(api) });
    await waitFor(() => expect(result.current.waiting.map((p) => p.id)).toEqual(['a']));
  });

  it('claim and release toggle the claimed set', async () => {
    const api = makeApi({ listPendingApprovals: async () => [proposal()] });
    const { result } = renderHook(() => useApprovalInbox(), { wrapper: wrapper(api) });
    await waitFor(() => expect(result.current.proposals.size).toBe(1));
    act(() => result.current.claim('p1'));
    expect(result.current.claimed.has('p1')).toBe(true);
    act(() => result.current.release('p1'));
    expect(result.current.claimed.has('p1')).toBe(false);
  });

  it('keeps the proposal while deciding, removes it only after success, and notifies', async () => {
    const onDecided = vi.fn();
    let finish: (() => void) | undefined;
    const api = makeApi({
      listPendingApprovals: async () => [proposal()],
      decideApproval: () => new Promise<void>((resolve) => { finish = resolve; }),
    });
    const { result } = renderHook(() => useApprovalInbox(), { wrapper: wrapper(api) });
    await waitFor(() => expect(result.current.proposals.size).toBe(1));
    const off = result.current.onDecided(onDecided);
    let pending: Promise<unknown> | undefined;
    act(() => { pending = result.current.decide('p1', true); });
    // 提交中不先删卡片：失败时就不需要“闪回来”。
    expect(result.current.proposals.has('p1')).toBe(true);
    await act(async () => { finish?.(); await pending; });
    expect(result.current.proposals.has('p1')).toBe(false);
    expect(onDecided).toHaveBeenCalled();
    off();
  });

  it('keeps the proposal in place on failure and returns the error without a flash', async () => {
    const listPendingApprovals = vi.fn(async () => [proposal()]);
    const api = makeApi({
      listPendingApprovals,
      decideApproval: async () => { throw new Error('NOT_PENDING'); },
    });
    const { result } = renderHook(() => useApprovalInbox(), { wrapper: wrapper(api) });
    await waitFor(() => expect(result.current.proposals.size).toBe(1));
    let res: Awaited<ReturnType<typeof result.current.decide>> | undefined;
    await act(async () => { res = await result.current.decide('p1', true); });
    expect(res).toEqual({ ok: false, status: 'failed', error: { code: 'Error', message: 'NOT_PENDING' } });
    expect(result.current.proposals.has('p1')).toBe(true);
    expect(listPendingApprovals).toHaveBeenCalledTimes(1);
  });

  it('ApprovalCard claims on mount', async () => {
    const api = makeApi({ listPendingApprovals: async () => [proposal()] });
    function Probe() {
      const { claimed } = useApprovalInbox();
      return <span data-testid="claimed">{claimed.has('p1') ? 'yes' : 'no'}</span>;
    }
    render(
      <ApprovalInboxProvider api={api as never}>
        <ApprovalCard proposal={proposal() as never} claimOnMount />
        <Probe />
      </ApprovalInboxProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('claimed').textContent).toBe('yes'));
  });

  it('passes session scope for ordinary shell only', async () => {
    const decideApproval = vi.fn(async () => ({}));
    const api = makeApi({
      listPendingApprovals: async () => [],
      decideApproval,
    });
    render(
      <ApprovalInboxProvider api={api as never}>
        <ApprovalCard proposal={proposal({
          toolName: 'bash',
          targetSystem: 'platform:process.exec',
          capability: 'process.exec',
          risk: 'write',
          memoryEligible: 'session-shell',
        }) as never} claimOnMount />
      </ApprovalInboxProvider>,
    );
    expect(await screen.findByText('宿主执行，非沙箱')).toBeTruthy();
    fireEvent.click(screen.getByText('本会话允许普通 Shell'));
    await waitFor(() => expect(decideApproval)
      .toHaveBeenCalledWith('p1', true, undefined, 'session'));
  });

  it('offers reject / only-this-time / trust-this-dir for an external path write', async () => {
    const decideApproval = vi.fn(async () => ({}));
    const api = makeApi({
      listPendingApprovals: async () => [],
      decideApproval,
    });
    render(
      <ApprovalInboxProvider api={api as never}>
        <ApprovalCard proposal={proposal({
          capability: 'fs.write',
          resourceKind: 'path',
          risk: 'write',
          memoryEligible: null,
        }) as never} />
      </ApprovalInboxProvider>,
    );
    expect(screen.getByText('仅本次')).toBeTruthy();
    expect(screen.getByText('信任此目录')).toBeTruthy();
    expect(screen.queryByText('本会话允许普通 Shell')).toBeNull();
  });

  it('offers no session/trust scope for a high-risk shell command', async () => {
    const api = makeApi({ listPendingApprovals: async () => [] });
    render(
      <ApprovalInboxProvider api={api as never}>
        <ApprovalCard proposal={proposal({
          toolName: 'bash',
          targetSystem: 'platform:process.exec',
          risk: 'high-risk',
        }) as never} />
      </ApprovalInboxProvider>,
    );
    expect(await screen.findByRole('button', { name: '拒绝' })).toBeTruthy();
    expect(screen.queryByText('本会话允许普通 Shell')).toBeNull();
    expect(screen.queryByText('信任此目录')).toBeNull();
  });

  it('keeps P2 pending with parent ids visible, excludes P1 approved, and rejects only P2', async () => {
    const p1 = proposal({ id: 'p1', requestId: 'r1', status: 'approved' });
    const p2 = proposal({
      id: 'p2', requestId: 'r2', status: 'pending', parentProposalId: 'p1', parentActionId: 'a1',
      toolName: 'report.export', capability: 'connector.invoke', resourceKind: 'path', risk: 'high-risk',
      timeoutMs: 60_000, preview: { kind: 'text', lines: ['C:/ws/out.docx', '旧文件摘要', '高危目标：需二次确认'] },
    });
    const decideApproval = vi.fn(async () => ({}));
    let emit: ((payload: unknown) => void) | undefined;
    const api = makeApi({
      listPendingApprovals: async () => [p1, p2],
      decideApproval,
      on: (channel: string, cb: (payload: unknown) => void) => { if (channel === 'approval') emit = cb; return () => {}; },
    });
    const { result } = renderHook(() => useApprovalInbox(), { wrapper: wrapper(api) });
    await waitFor(() => expect([...result.current.proposals.keys()]).toEqual(['p2']));
    await act(async () => { await result.current.decide('p2', false); });
    expect(decideApproval).toHaveBeenCalledWith('p2', false, undefined, undefined);
    expect(result.current.proposals.has('p2')).toBe(false);
    act(() => { emit?.({ ...p2, status: 'denied' }); });
    expect(result.current.proposals.has('p2')).toBe(false);
    expect(result.current.proposals.has('p1')).toBe(false);
  });

  it('offers session-tool memory on connector card and never trust-dir', async () => {
    const decideApproval = vi.fn(async () => ({}));
    const api = makeApi({ decideApproval });
    render(
      <ApprovalInboxProvider api={api as never}>
        <ApprovalCard proposal={proposal({
          toolName: 'tender.status', targetSystem: 'platform:connector.invoke',
          capability: 'connector.invoke', resourceKind: 'connector-target', risk: 'write', memoryEligible: 'session-tool',
        }) as never} claimOnMount />
      </ApprovalInboxProvider>,
    );
    expect(screen.queryByText('信任此目录')).toBeNull();
    fireEvent.click(screen.getByText('本会话允许此工具'));
    await waitFor(() => expect(decideApproval).toHaveBeenCalledWith('p1', true, undefined, 'session'));
  });

  it('excludes a claimed inline card from the unclaimed drawer list', async () => {
    const api = {
      listPendingApprovals: async () => [proposal({ capability: 'fs.write', resourceKind: 'path', risk: 'write', memoryEligible: null })],
      decideApproval: vi.fn(async () => ({})),
      on: () => () => {},
    };
    render(
      <ApprovalInboxProvider api={api as never}>
        <ApprovalCard proposal={proposal({ capability: 'fs.write', resourceKind: 'path', risk: 'write', memoryEligible: null }) as never} claimOnMount />
        <ApprovalDrawer open currentSessionId="g1" onClose={() => {}} />
      </ApprovalInboxProvider>,
    );
    await screen.findByTestId('approval-queue-item');
    await waitFor(() => expect(screen.getAllByTestId('approval-queue-item')).toHaveLength(1));
    expect(screen.getByText('没有待确认的事项')).toBeTruthy();
  });
});

describe('B-10 ApprovalCard pending / failure / retry', () => {
  const cardProposal = () => proposal({
    capability: 'fs.write',
    resourceKind: 'path',
    risk: 'write',
    memoryEligible: null,
  });

  it('disables actions, shows pending copy, prevents double submit, and reports aria-expanded', async () => {
    let finish: (() => void) | undefined;
    const onDecide = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    render(<ApprovalCard proposal={cardProposal() as never} onDecide={onDecide} />);

    const details = screen.getByRole('button', { name: /技术细节/ });
    expect(details.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(details);
    expect(details.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('approval-queue-payload')).toBeTruthy();

    const reject = screen.getByRole('button', { name: '拒绝' });
    fireEvent.click(reject);
    fireEvent.click(reject);
    expect(onDecide).toHaveBeenCalledTimes(1);
    expect((reject as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/提交中/)).toBeTruthy();
    expect((screen.getByRole('button', { name: /仅本次|允许|拒绝/ }) as HTMLButtonElement).disabled).toBe(true);

    await act(async () => { finish?.(); });
    await waitFor(() => expect(screen.queryByText(/提交中/)).toBeNull());
    expect((screen.getByRole('button', { name: '拒绝' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('keeps the card in place, shows a readable error plus retry, and succeeds on retry', async () => {
    const decideApproval = vi.fn()
      .mockRejectedValueOnce(new Error('平台暂时不可用'))
      .mockResolvedValueOnce({});
    const api = makeApi({
      listPendingApprovals: async () => [cardProposal()],
      decideApproval,
    });
    function InboxCards() {
      const { proposals } = useApprovalInbox();
      return <>{[...proposals.values()].map((item) => <ApprovalCard key={item.id} proposal={item as never} claimOnMount />)}</>;
    }
    render(
      <ApprovalInboxProvider api={api as never}>
        <InboxCards />
      </ApprovalInboxProvider>,
    );
    await screen.findByTestId('approval-queue-item');

    fireEvent.click(screen.getByRole('button', { name: '拒绝' }));
    const alert = await screen.findByTestId('approval-error');
    expect(alert.getAttribute('role')).toBe('alert');
    expect(alert.textContent).toContain('审批未提交');
    expect(alert.textContent).toContain('平台暂时不可用');
    // 卡片原位保留，没有被乐观删掉再闪回来。
    expect(screen.getByTestId('approval-queue-item')).toBeTruthy();

    fireEvent.click(screen.getByTestId('approval-retry'));
    await waitFor(() => expect(decideApproval).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByTestId('approval-queue-item')).toBeNull());
  });

  it('shows a readable error when onDecide resolves with { ok: false }', async () => {
    const onDecide = vi.fn().mockResolvedValue({ ok: false, status: 'expired', error: { code: 'EXPIRED', message: '审批已过期' } });
    render(<ApprovalCard proposal={cardProposal() as never} onDecide={onDecide} />);
    fireEvent.click(screen.getByRole('button', { name: '拒绝' }));
    const alert = await screen.findByTestId('approval-error');
    expect(alert.textContent).toContain('审批未提交');
    expect(alert.textContent).toContain('审批已过期');
    expect(screen.getByTestId('approval-queue-item')).toBeTruthy();
  });
});

describe('B-10 StrictMode and high-risk failure handling', () => {
  const cardProposal = () => proposal({
    capability: 'fs.write',
    resourceKind: 'path',
    risk: 'write',
    memoryEligible: null,
  });

  it('ApprovalCard still shows the failure and restores buttons under StrictMode', async () => {
    const onDecide = vi.fn().mockRejectedValue(new Error('平台暂时不可用'));
    render(
      <StrictMode>
        <ApprovalCard proposal={cardProposal() as never} onDecide={onDecide} />
      </StrictMode>,
    );
    fireEvent.click(screen.getByRole('button', { name: '拒绝' }));
    const alert = await screen.findByTestId('approval-error');
    expect(alert.textContent).toContain('审批未提交');
    expect(alert.textContent).toContain('平台暂时不可用');
    expect((screen.getByRole('button', { name: '拒绝' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByTestId('approval-retry'));
    await waitFor(() => expect(onDecide).toHaveBeenCalledTimes(2));
  });

  it('HighRiskApprovalDialog keeps the modal with an error, disables double submit, and retries', async () => {
    const high = proposal({ id: 'h1', requestId: 'hr1', risk: 'high-risk', summary: '永久删除 reports/' });
    const decideApproval = vi.fn()
      .mockRejectedValueOnce(new Error('平台暂时不可用'))
      .mockResolvedValueOnce({});
    const api = makeApi({
      listPendingApprovals: async () => [high],
      decideApproval,
    });
    function InboxDialog() {
      const { proposals } = useApprovalInbox();
      return proposals.has('h1') ? <HighRiskApprovalDialog /> : <span data-testid="gone" />;
    }
    render(
      <StrictMode>
        <ApprovalInboxProvider api={api as never}>
          <InboxDialog />
        </ApprovalInboxProvider>
      </StrictMode>,
    );
    await screen.findByRole('dialog', { name: '永久删除 reports/' });
    const rejectButton = screen.getByRole('button', { name: '拒绝' });
    fireEvent.click(rejectButton);
    fireEvent.click(rejectButton);
    expect(decideApproval).toHaveBeenCalledTimes(1);
    const alert = await screen.findByTestId('approval-error');
    expect(alert.textContent).toContain('平台暂时不可用');
    expect((screen.getByRole('button', { name: '拒绝' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByTestId('approval-retry'));
    await waitFor(() => expect(decideApproval).toHaveBeenCalledTimes(2));
    await screen.findByTestId('gone');
  });
});
