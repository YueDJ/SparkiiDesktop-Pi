import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SettingsPermissionsPane } from '../src/shell/SettingsPermissionsPane.js';

afterEach(cleanup);

function api(trusted = [{ path: 'C:/projects/a', addedAt: 1, source: 'settings' }]) {
  return {
    listTrustedDirs: vi.fn(async () => trusted),
    addTrustedDir: vi.fn(async (path: string) => ({ ok: true as const, entry: { path, addedAt: 2, source: 'settings' as const } })),
    removeTrustedDir: vi.fn(async () => ({ ok: true })),
    chooseWorkspace: vi.fn(async () => ({ path: 'C:/projects/b' })),
  };
}

describe('SettingsPermissionsPane', () => {
  it('lists trusted dirs and revokes one immediately', async () => {
    const a = api();
    render(<SettingsPermissionsPane api={a} />);
    expect(await screen.findByText('C:/projects/a')).toBeTruthy();
    fireEvent.click(screen.getByText('撤销'));
    await waitFor(() => expect(a.removeTrustedDir).toHaveBeenCalledWith('C:/projects/a'));
    expect(screen.queryByText('C:/projects/a')).toBeNull();
  });

  it('adds a directory via folder chooser and shows validation errors', async () => {
    const a = api([]);
    a.addTrustedDir.mockResolvedValueOnce({ ok: false, error: { code: 'HIGH_RISK_ROOT', message: '高危目录不能加入信任目录' } });
    render(<SettingsPermissionsPane api={a} />);
    fireEvent.click(await screen.findByText('添加信任目录'));
    await waitFor(() => expect(a.chooseWorkspace).toHaveBeenCalled());
    expect(a.addTrustedDir).toHaveBeenCalledWith('C:/projects/b');
    expect(await screen.findByText('高危目录不能加入信任目录')).toBeTruthy();
  });

  it('renders the empty state', async () => {
    render(<SettingsPermissionsPane api={api([])} />);
    expect(await screen.findByText('还没有信任目录')).toBeTruthy();
  });

  it('lists revocable session-level grants (restart clears) and shows hard-boundary note', async () => {
    const listSessionApprovals = vi.fn(async () => [
      { sessionId: 's1', kind: 'shell' as const, sessionTitle: '投标项目' },
      { sessionId: 's1', kind: 'tool' as const, toolName: 'tender.status', resourceKey: 't1' },
    ]);
    const revokeSessionApproval = vi.fn(async () => ({ ok: true, revoked: true }));
    render(<SettingsPermissionsPane api={{ ...api([]), listSessionApprovals, revokeSessionApproval } as any} />);
    expect(await screen.findByText(/本会话允许普通 Shell/)).toBeTruthy();
    expect(screen.getByText(/本会话允许此工具 · tender.status/)).toBeTruthy();
    expect(screen.getByText(/重启应用、删除会话或在此撤销后失效/)).toBeTruthy();
    expect(screen.queryByText(/结束会话即失效/)).toBeNull();
    expect(screen.getByTestId('approval-hard-boundary-note').textContent).toContain('不可关闭');
    const rows = screen.getAllByTestId('session-approval-row');
    fireEvent.click(rows[0]!.querySelector('button')!);
    await waitFor(() => expect(revokeSessionApproval).toHaveBeenCalledWith({ sessionId: 's1', kind: 'shell' }));
    expect(screen.queryAllByTestId('session-approval-row')).toHaveLength(1);
  });
});
