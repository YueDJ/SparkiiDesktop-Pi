import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react';
import type { ReactNode } from 'react';
import { ApprovalInboxProvider } from '../src/trust/ApprovalInbox.js';
import { ApprovalDrawer } from '../src/trust/ApprovalDrawer.js';
import { HighRiskApprovalDialog } from '../src/trust/HighRiskApprovalDialog.js';

afterEach(cleanup);

const PROPOSAL = {
  id: 'p1', requestId: 'r1', summary: '导出审核报告', toolName: 'report.export', targetSystem: '本地文件目录',
  payload: { title: '报告' }, payloadHash: 'abc123', risk: 'write', createdAt: Date.now(),
  sessionId: 'session-1234', profileId: 'contract-review', status: 'pending',
};

function renderApproval(ui: ReactNode, proposals: unknown[] = [], decideApproval = vi.fn(async () => ({}))) {
  const api = {
    listPendingApprovals: async () => proposals,
    decideApproval,
    on: () => () => {},
  };
  return render(<ApprovalInboxProvider api={api as never}>{ui}</ApprovalInboxProvider>);
}

describe('ApprovalDrawer', () => {
  it('shows the summary and decides without a note', async () => {
    const decideApproval = vi.fn(async () => ({}));
    renderApproval(
      <ApprovalDrawer open currentSessionId="session-1234" onClose={() => {}} />,
      [PROPOSAL],
      decideApproval,
    );
    expect(await screen.findByText('导出审核报告')).toBeTruthy();
    expect(screen.getByRole('dialog', { name: '需要你确认' })).toBeTruthy();
    expect(screen.queryByText(/处改动等你看/)).toBeNull();
    expect(screen.queryByText('暂无待确认')).toBeNull();
    expect(screen.getByText('当前会话')).toBeTruthy();
    expect(screen.queryByText(/本地文件目录/)).toBeNull();
    expect(screen.queryByText(/中风险/)).toBeNull();
    expect(screen.queryByPlaceholderText(/审批意见/)).toBeNull();
    fireEvent.click(screen.getByText('允许'));
    await waitFor(() => expect(decideApproval).toHaveBeenCalled());
    expect(decideApproval.mock.calls[0].slice(0, 2)).toEqual(['p1', true]);
  });

  it('reveals payload JSON under 技术细节', async () => {
    renderApproval(<ApprovalDrawer open onClose={() => {}} />, [PROPOSAL]);
    expect(await screen.findByText(/技术细节/)).toBeTruthy();
    expect(screen.queryByText(/"title": "报告"/)).toBeNull();
    fireEvent.click(screen.getByText(/技术细节/));
    expect(screen.getByText(/"title": "报告"/)).toBeTruthy();
  });

  it('groups approvals by session and only lists unclaimed items', async () => {
    const other = { ...PROPOSAL, id: 'p2', requestId: 'r2', summary: '写入文件', sessionId: 'session-9999' };
    renderApproval(<ApprovalDrawer open currentSessionId="session-1234" onClose={() => {}} />, [PROPOSAL, other]);
    expect(await screen.findByText('当前会话')).toBeTruthy();
    expect(screen.getByText('其他会话')).toBeTruthy();
    expect(screen.getAllByTestId('approval-queue-item')).toHaveLength(2);
    expect(screen.queryByText(/session-1234/)).toBeNull();
    expect(screen.queryByText(/session-9999/)).toBeNull();
  });

  it('uses the shared drawer and an empty state without a count headline', async () => {
    renderApproval(<ApprovalDrawer open onClose={() => {}} />, []);
    const dialog = screen.getByRole('dialog', { name: '需要你确认' });
    expect(dialog.className).toContain('ui-drawer');
    expect(dialog.className).not.toContain('ui-drawer--sm');
    expect(screen.getByRole('heading', { name: '没有待确认的事项' })).toBeTruthy();
    expect(screen.queryByText(/处改动等你看/)).toBeNull();
  });

  it('does not drive a renderer-side timeout for routine cards', async () => {
    renderApproval(<ApprovalDrawer open onClose={() => {}} />, [PROPOSAL]);
    expect(await screen.findByText('导出审核报告')).toBeTruthy();
    expect(document.querySelector('.ui-countdown--hidden')).toBeNull();
    expect(document.querySelector('.ui-countdown')).toBeNull();
  });
});

describe('HighRiskApprovalDialog', () => {
  it('requires a second confirm for high-risk approvals', async () => {
    const decideApproval = vi.fn(async () => ({}));
    renderApproval(<HighRiskApprovalDialog />, [{ ...PROPOSAL, risk: 'high-risk', summary: '永久删除 reports/' }], decideApproval);
    expect(await screen.findByText(/高风险操作，可能影响应用数据\/系统\/凭据，每次都会再次询问/)).toBeTruthy();
    expect(screen.getByText('高风险')).toBeTruthy();
    fireEvent.click(screen.getByText('允许'));
    expect(decideApproval).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('再次确认允许'));
    await waitFor(() => expect(decideApproval).toHaveBeenCalled());
    expect(decideApproval.mock.calls[0].slice(0, 2)).toEqual(['p1', true]);
  });

  it('shows the fixed red warning copy and two-click confirmation with a 300s default countdown', async () => {
    const decideApproval = vi.fn(async () => ({}));
    renderApproval(<HighRiskApprovalDialog />, [
      { ...PROPOSAL, risk: 'high-risk', summary: '永久删除 reports/', timeoutMs: 300_000 },
    ], decideApproval);
    expect(await screen.findByText(/高风险操作，可能影响应用数据\/系统\/凭据，每次都会再次询问/)).toBeTruthy();
    // Countdown 格式为 `${Math.max(0, Math.ceil((until - Date.now()) / 1000))}s`，300s 超时显示 300s/299s。
    expect(document.querySelector('.ui-countdown')?.textContent).toMatch(/^(300|299|298)s$/);
    fireEvent.click(screen.getByText('允许'));
    expect(decideApproval).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('再次确认允许'));
    await waitFor(() => expect(decideApproval).toHaveBeenCalled());
    expect(decideApproval.mock.calls[0].slice(0, 2)).toEqual(['p1', true]);
  });

  it('accepts a 60s profile timeout and never shows memory/trust buttons', async () => {
    renderApproval(<HighRiskApprovalDialog />, [{ ...PROPOSAL, risk: 'high-risk', timeoutMs: 60_000 }]);
    expect(await screen.findByText(/高风险操作/)).toBeTruthy();
    expect(document.querySelector('.ui-countdown')?.textContent).toMatch(/^(60|59|58)s$/);
    expect(screen.queryByText('本会话允许普通 Shell')).toBeNull();
    expect(screen.queryByText('信任此目录')).toBeNull();
  });

  it('shows a P2 high-risk proposal with inherited timeout/preview and no session/trust buttons', async () => {
    renderApproval(<HighRiskApprovalDialog />, [{
      ...PROPOSAL, id: 'p2', requestId: 'r2', risk: 'high-risk', parentProposalId: 'p1', parentActionId: 'a1',
      timeoutMs: 60_000, preview: { kind: 'text', lines: ['C:/ws/out.docx', '旧文件摘要', '高危目标：需二次确认'] },
    }]);
    expect(await screen.findByRole('dialog', { name: '导出审核报告' })).toBeTruthy();
    expect(screen.getByText(/旧文件摘要/)).toBeTruthy();
    expect(document.querySelector('.ui-countdown')?.textContent).toMatch(/^(60|59|58)s$/);
    expect(screen.queryByText('本会话允许此工具')).toBeNull();
    expect(screen.queryByText('信任此目录')).toBeNull();
  });

  it('renders nothing when there is no high-risk proposal', async () => {
    renderApproval(<HighRiskApprovalDialog />, [PROPOSAL]);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('resets armed confirmation when the current high-risk proposal changes', async () => {
    const decideApproval = vi.fn(async () => ({}));
    const a = { ...PROPOSAL, id: 'pA', requestId: 'rA', risk: 'high-risk', summary: '永久删除 A/' };
    const b = { ...PROPOSAL, id: 'pB', requestId: 'rB', risk: 'high-risk', summary: '永久删除 B/' };
    renderApproval(<HighRiskApprovalDialog />, [a, b], decideApproval);

    expect(await screen.findByRole('dialog', { name: '永久删除 A/' })).toBeTruthy();
    fireEvent.click(screen.getByText('允许'));
    expect(screen.getByText('再次确认允许')).toBeTruthy();
    fireEvent.click(screen.getByText('拒绝'));

    expect(await screen.findByRole('dialog', { name: '永久删除 B/' })).toBeTruthy();
    await waitFor(() => expect(screen.getByText('允许')).toBeTruthy());
    expect(screen.queryByText('再次确认允许')).toBeNull();
    expect(decideApproval.mock.calls.filter((call) => call[0] === 'pB')).toHaveLength(0);

    fireEvent.click(screen.getByText('允许'));
    expect(decideApproval.mock.calls.filter((call) => call[0] === 'pB')).toHaveLength(0);
    expect(screen.getByText('再次确认允许')).toBeTruthy();
    fireEvent.click(screen.getByText('再次确认允许'));
    await waitFor(() => expect(decideApproval.mock.calls.filter((call) => call[0] === 'pB')).toHaveLength(1));
    expect(decideApproval.mock.calls.find((call) => call[0] === 'pB')?.slice(0, 2)).toEqual(['pB', true]);
  });

  it('resets armed confirmation when a decision fails and the same proposal is restored', async () => {
    const decideApproval = vi.fn()
      .mockRejectedValueOnce(new Error('NOT_PENDING'))
      .mockResolvedValue({});
    renderApproval(
      <HighRiskApprovalDialog />,
      [{ ...PROPOSAL, risk: 'high-risk', summary: '永久删除 reports/' }],
      decideApproval,
    );

    expect(await screen.findByRole('dialog', { name: '永久删除 reports/' })).toBeTruthy();
    fireEvent.click(screen.getByText('允许'));
    fireEvent.click(screen.getByText('再次确认允许'));
    await waitFor(() => expect(decideApproval).toHaveBeenCalledTimes(1));

    expect(await screen.findByText('允许')).toBeTruthy();
    expect(screen.queryByText('再次确认允许')).toBeNull();
    fireEvent.click(screen.getByText('允许'));
    expect(decideApproval).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('再次确认允许'));
    await waitFor(() => expect(decideApproval).toHaveBeenCalledTimes(2));
    expect(decideApproval.mock.calls[1].slice(0, 2)).toEqual(['p1', true]);
  });

  it('resets armed confirmation after an external removal and reappearance', async () => {
    const decideApproval = vi.fn(async () => ({}));
    const high = { ...PROPOSAL, risk: 'high-risk', summary: '永久删除 reports/' };
    let emit: ((payload: unknown) => void) | undefined;
    const api = {
      listPendingApprovals: async () => [high],
      decideApproval,
      on: (channel: string, cb: (payload: unknown) => void) => {
        if (channel === 'approval') emit = cb;
        return () => {};
      },
    };
    render(
      <ApprovalInboxProvider api={api as never}>
        <HighRiskApprovalDialog />
      </ApprovalInboxProvider>,
    );

    expect(await screen.findByRole('dialog', { name: '永久删除 reports/' })).toBeTruthy();
    fireEvent.click(screen.getByText('允许'));
    expect(screen.getByText('再次确认允许')).toBeTruthy();
    act(() => { emit?.({ id: 'p1', status: 'approved' }); });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    act(() => { emit?.(high); });
    expect(await screen.findByRole('dialog', { name: '永久删除 reports/' })).toBeTruthy();
    expect(screen.getByText('允许')).toBeTruthy();
    expect(screen.queryByText('再次确认允许')).toBeNull();
    fireEvent.click(screen.getByText('允许'));
    expect(decideApproval).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('再次确认允许'));
    await waitFor(() => expect(decideApproval).toHaveBeenCalledTimes(1));
  });
});
