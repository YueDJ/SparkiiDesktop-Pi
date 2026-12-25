import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { LoginGate, LoginGateLoading } from '../src/platform/LoginGate.js';
import type { PlatformStatusView } from '../electron/preload/api-types.js';

afterEach(cleanup);

const FIRST_RUN: PlatformStatusView = {
  state: 'loggedOut',
  baseUrl: '',
  source: 'local',
  features: { tenderRadar: false },
  datasets: [],
  firstRun: true,
  remembered: true,
};

const RETURNING: PlatformStatusView = {
  ...FIRST_RUN,
  baseUrl: 'https://rag.corp.com',
  email: 'zhang@corp.com',
  firstRun: false,
};

function renderGate(status: PlatformStatusView, over: Partial<Parameters<typeof LoginGate>[0]> = {}) {
  const onSubmit = vi.fn().mockResolvedValue({ ok: false, code: 'BAD_CREDENTIALS' });
  const onDismiss = vi.fn();
  const onOpenUpdate = vi.fn();
  render(
    <LoginGate
      status={status}
      appVersion="3.1.8"
      onSubmit={onSubmit}
      onDismiss={onDismiss}
      onOpenUpdate={onOpenUpdate}
      {...over}
    />,
  );
  return { onSubmit, onDismiss, onOpenUpdate };
}

describe('login gate', () => {
  it('starts with an editable address, then reports the 109 copy without the server message', async () => {
    const { onSubmit } = renderGate(FIRST_RUN);
    fireEvent.change(screen.getByLabelText('平台地址'), { target: { value: 'https://rag.corp.com' } });
    fireEvent.change(screen.getByLabelText('账号'), { target: { value: 'a@b.c' } });
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: '登录' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('账号或密码不正确'));
    expect(onSubmit).toHaveBeenCalledWith({
      baseUrl: 'https://rag.corp.com',
      email: 'a@b.c',
      password: 'pw',
      remember: true,
    });
    expect(screen.queryByText(/server message/i)).toBeNull();
  });

  it('keeps focus and the complete value in the account field while typing multiple characters', () => {
    renderGate({ ...RETURNING, email: '' });
    const account = screen.getByLabelText('账号') as HTMLInputElement;
    const password = screen.getByLabelText('密码') as HTMLInputElement;
    account.focus();
    const target = 'zhang@corp.com';
    for (const ch of target) {
      fireEvent.change(account, { target: { value: account.value + ch } });
      expect(document.activeElement).toBe(account);
      expect(screen.getByLabelText('账号')).toBe(account);
    }
    expect(account.value).toBe(target);
    expect(password.value).toBe('');
  });

  it('auto-focuses the password field only once on a returning visit, not on account edits', () => {
    renderGate(RETURNING);
    const account = screen.getByLabelText('账号') as HTMLInputElement;
    const password = screen.getByLabelText('密码') as HTMLInputElement;
    expect(document.activeElement).toBe(password);
    account.focus();
    for (const ch of 'wx') {
      fireEvent.change(account, { target: { value: account.value + ch } });
      expect(document.activeElement).toBe(account);
    }
    expect(account.value).toBe('zhang@corp.comwx');
    password.focus();
    expect(document.activeElement).toBe(password);
  });

  it('does not move focus or drop characters while an IME composition updates the account', () => {
    renderGate({ ...RETURNING, email: '' });
    const account = screen.getByLabelText('账号') as HTMLInputElement;
    account.focus();
    fireEvent.compositionStart(account);
    fireEvent.change(account, { target: { value: 'zhang' } });
    expect(document.activeElement).toBe(account);
    fireEvent.change(account, { target: { value: '张' } });
    expect(document.activeElement).toBe(account);
    fireEvent.compositionEnd(account);
    expect(account.value).toBe('张');
    expect(screen.getByLabelText('账号')).toBe(account);
  });

  it('does not auto-focus the password field on a first run', () => {
    renderGate(FIRST_RUN);
    expect(document.activeElement).not.toBe(screen.getByLabelText('密码'));
  });

  it('collapses the address on a returning visit and toggles password visibility', () => {
    renderGate(RETURNING);
    expect(screen.queryByLabelText('平台地址')).toBeNull();
    expect(screen.getByText('https://rag.corp.com')).toBeTruthy();
    expect((screen.getByLabelText('账号') as HTMLInputElement).value).toBe('zhang@corp.com');
    const reveal = screen.getByRole('button', { name: '显示' });
    fireEvent.click(reveal);
    expect((screen.getByLabelText('密码') as HTMLInputElement).type).toBe('text');
    fireEvent.click(screen.getByRole('button', { name: '隐藏' }));
    expect((screen.getByLabelText('密码') as HTMLInputElement).type).toBe('password');
  });

  it('describes both 403 reasons differently and the network failure', async () => {
    for (const [code, copy] of [
      ['ACCOUNT_DISABLED', '账号已被停用'],
      ['CLIENT_ACCESS_DISABLED', '该部署未开放客户端接入'],
      ['SESSION_EXPIRED', '登录已失效，请重新登录'],
      ['NETWORK', '无法连接平台'],
    ] as const) {
      const onSubmit = vi.fn().mockResolvedValue({ ok: false, code });
      const view = render(
        <LoginGate status={{ ...RETURNING, email: 'a@b.c' }} onSubmit={onSubmit} onDismiss={() => {}} />,
      );
      fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'pw' } });
      fireEvent.click(screen.getByRole('button', { name: '登录' }));
      await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(copy));
      view.unmount();
    }
  });

  it('blocks the whole page on a version mismatch and offers the in-app update action', () => {
    const { onOpenUpdate, onDismiss } = renderGate({
      ...FIRST_RUN,
      blocked: 'version',
      requiredVersion: '3.2.0',
    });
    expect(screen.getByText(/需要 3\.2\.0 · 当前 3\.1\.8/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '前往软件更新' }));
    expect(onOpenUpdate).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '先不登录，只用本地 Agent' }));
    expect(onDismiss).toHaveBeenCalled();
  });

  it('blocks the whole page when the platform does not support account login', () => {
    renderGate({ ...FIRST_RUN, blocked: 'unsupported' });
    expect(screen.getByText(/当前平台版本不支持账号登录/)).toBeTruthy();
    expect(screen.queryByLabelText('密码')).toBeNull();
  });

  it('shows access disabled as a block with local-only, never a re-login action', () => {
    const { onDismiss } = renderGate({ ...FIRST_RUN, blocked: 'access' });
    expect(screen.getByTestId('platform-gate-access-disabled')).toBeTruthy();
    expect(screen.getByText(/该部署未开放客户端接入/)).toBeTruthy();
    expect(screen.queryByLabelText('密码')).toBeNull();
    expect(screen.queryByRole('button', { name: '重新登录' })).toBeNull();
    expect(screen.queryByRole('button', { name: '登录' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '先不登录，只用本地 Agent' }));
    expect(onDismiss).toHaveBeenCalled();
  });

  it('tells a revoked device to log in again, not to contact an administrator', () => {
    renderGate({ ...RETURNING, state: 'revoked', revokedAt: '2026-12-11T00:00:00Z' });
    expect(screen.getByText('该设备先前已被注销，请重新登录。')).toBeTruthy();
    expect(screen.queryByText(/联系管理员/)).toBeNull();
  });

  it('renders the login gate inside a draggable window frame with working window controls', () => {
    const minimize = vi.fn().mockResolvedValue(true);
    const toggleMaximize = vi.fn().mockResolvedValue(true);
    const close = vi.fn().mockResolvedValue(true);
    const windowIsMaximized = vi.fn().mockResolvedValue(false);
    const on = vi.fn(() => vi.fn());
    Object.defineProperty(window, 'sparkii', {
      configurable: true,
      value: { windowMinimize: minimize, windowToggleMaximize: toggleMaximize, windowClose: close, windowIsMaximized, on },
    });
    try {
      renderGate(FIRST_RUN);
      expect(document.querySelector('.platform-gate-frame')).toBeTruthy();
      const titlebar = screen.getByTestId('platform-titlebar');
      expect(titlebar.className).toContain('platform-gate-titlebar');
      fireEvent.click(screen.getByRole('button', { name: '最小化' }));
      fireEvent.click(screen.getByRole('button', { name: '最大化' }));
      fireEvent.click(screen.getByRole('button', { name: '关闭' }));
      expect(minimize).toHaveBeenCalledTimes(1);
      expect(toggleMaximize).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);
      fireEvent.doubleClick(titlebar);
      expect(toggleMaximize).toHaveBeenCalledTimes(2);
      const css = readFileSync(join(__dirname, '..', 'src', 'platform', 'login-gate.css'), 'utf8');
      expect(css).toMatch(/\.platform-gate-titlebar\s*\{[^}]*-webkit-app-region:\s*drag/s);
    } finally {
      delete (window as any).sparkii;
    }
  });

  it('shows a visible first-screen loading state with window controls instead of a blank screen', () => {
    const { container } = render(<LoginGateLoading />);
    const loading = screen.getByTestId('platform-gate-loading');
    expect(loading.getAttribute('aria-busy')).toBe('true');
    expect(screen.getByText('正在准备 Sparkii')).toBeTruthy();
    expect(screen.getByText(/正在读取登录状态与本地配置/)).toBeTruthy();
    expect(container.querySelector('.platform-gate-frame')).toBeTruthy();
    expect(screen.getByRole('button', { name: '最小化' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '最大化' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '关闭' })).toBeTruthy();
  });

  it('always offers the local-only exit at the bottom', () => {
    const { onDismiss } = renderGate(FIRST_RUN);
    fireEvent.click(screen.getByRole('button', { name: '先不登录，只用本地 Agent' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
