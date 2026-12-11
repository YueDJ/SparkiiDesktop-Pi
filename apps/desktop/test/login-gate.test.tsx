import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { LoginGate } from '../src/platform/LoginGate.js';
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

  it('always offers the local-only exit at the bottom', () => {
    const { onDismiss } = renderGate(FIRST_RUN);
    fireEvent.click(screen.getByRole('button', { name: '先不登录，只用本地 Agent' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
