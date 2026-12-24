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
});
