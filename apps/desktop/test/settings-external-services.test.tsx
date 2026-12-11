import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { SettingsView } from '../src/shell/SettingsView.js';

afterEach(cleanup);

const LIVE_CONFIG = { ok: true as const, configured: true, mode: 'live' as const, baseUrl: 'https://radar.example.test', timeoutMs: 30000 };

function makeApi(over: Record<string, unknown> = {}) {
  return {
    getSettings: vi.fn().mockResolvedValue({ activeProviderId: 'deepseek' }),
    saveSettings: vi.fn().mockResolvedValue({}),
    listProviders: vi.fn().mockResolvedValue([
      { id: 'deepseek', name: 'DeepSeek', kind: 'builtin', baseUrl: 'https://api.deepseek.com', apiKeyAuth: true, oauthAuth: false },
    ]),
    connectorGetConfig: vi.fn().mockResolvedValue(LIVE_CONFIG),
    connectorSaveConfig: vi.fn().mockResolvedValue(LIVE_CONFIG),
    connectorDeleteCredential: vi.fn().mockResolvedValue({ ok: true }),
    ...over,
  } as any;
}

async function openPane(api: ReturnType<typeof makeApi>) {
  render(<SettingsView api={api} />);
  fireEvent.click(screen.getByRole('button', { name: '外部服务' }));
  await screen.findByTestId('radar-base-url-input');
  await waitFor(() => expect(screen.getByTestId('radar-conn-status').textContent).not.toBe('正在加载…'));
}

describe('Settings external services pane', () => {
  it('renders the tender radar connection state without exposing a stored token', async () => {
    const api = makeApi();
    await openPane(api);
    expect(api.connectorGetConfig).toHaveBeenCalledWith('tender-radar');
    expect((screen.getByTestId('radar-base-url-input') as HTMLInputElement).value).toBe('https://radar.example.test');
    expect((screen.getByTestId('radar-timeout-input') as HTMLInputElement).value).toBe('30000');
    const token = screen.getByTestId('radar-token-input') as HTMLInputElement;
    expect(token.type).toBe('password');
    expect(token.value).toBe('');
    expect(screen.getByTestId('radar-conn-status').textContent).toContain('Live');
  });

  it('saves mode, baseUrl, timeout and token through connectorSaveConfig and clears the token field', async () => {
    const connectorSaveConfig = vi.fn().mockResolvedValue({ ...LIVE_CONFIG, baseUrl: 'https://new.example.test', timeoutMs: 45000 });
    const api = makeApi({ connectorSaveConfig });
    await openPane(api);
    fireEvent.change(screen.getByTestId('radar-base-url-input'), { target: { value: 'https://new.example.test' } });
    fireEvent.change(screen.getByTestId('radar-timeout-input'), { target: { value: '45000' } });
    fireEvent.change(screen.getByTestId('radar-token-input'), { target: { value: 'secret-token' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(connectorSaveConfig).toHaveBeenCalledWith('tender-radar', {
      mode: 'live', baseUrl: 'https://new.example.test', timeoutMs: 45000, token: 'secret-token',
    }));
    await waitFor(() => expect((screen.getByTestId('radar-token-input') as HTMLInputElement).value).toBe(''));
    expect(screen.getByText('连接配置已保存')).toBeTruthy();
  });

  it('omits the token when the field is left empty', async () => {
    const connectorSaveConfig = vi.fn().mockResolvedValue(LIVE_CONFIG);
    const api = makeApi({ connectorSaveConfig });
    await openPane(api);
    fireEvent.change(screen.getByTestId('radar-base-url-input'), { target: { value: 'https://other.example.test' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(connectorSaveConfig).toHaveBeenCalled());
    const arg = connectorSaveConfig.mock.calls[0][1] as Record<string, unknown>;
    expect(arg.token).toBeUndefined();
    expect(arg.baseUrl).toBe('https://other.example.test');
  });

  it('switches mode through the select menu', async () => {
    const connectorSaveConfig = vi.fn().mockResolvedValue({ ...LIVE_CONFIG, mode: 'mock', configured: true });
    const api = makeApi({ connectorSaveConfig });
    await openPane(api);
    fireEvent.click(screen.getByTestId('radar-mode-select'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Mock（演示数据）' }));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(connectorSaveConfig).toHaveBeenCalled());
    expect(connectorSaveConfig.mock.calls[0][1]).toMatchObject({ mode: 'mock' });
    await waitFor(() => expect(screen.getByTestId('radar-conn-status').textContent).toContain('Mock'));
  });

  it('shows the main-process error when saving fails', async () => {
    const connectorSaveConfig = vi.fn().mockResolvedValue({ ok: false, error: { code: 'VALIDATION_ERROR', message: '凭据校验失败' } });
    const api = makeApi({ connectorSaveConfig });
    await openPane(api);
    fireEvent.change(screen.getByTestId('radar-base-url-input'), { target: { value: 'https://bad.example.test' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText('凭据校验失败')).toBeTruthy();
    expect(screen.queryByText('连接配置已保存')).toBeNull();
    expect((screen.getByRole('button', { name: '保存' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('explains the specific cause instead of the generic denial message', async () => {
    const connectorSaveConfig = vi.fn().mockResolvedValue({ ok: false, error: { code: 'ROLE_DENIED', message: 'external service configuration denied' } });
    const api = makeApi({ connectorSaveConfig });
    await openPane(api);
    fireEvent.change(screen.getByTestId('radar-base-url-input'), { target: { value: 'http://10.0.0.8:8080' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText(/没有 admin 角色/)).toBeTruthy();
    expect(screen.queryByText('external service configuration denied')).toBeNull();
  });

  it('rejects an out-of-range timeout before calling connectorSaveConfig', async () => {
    const connectorSaveConfig = vi.fn().mockResolvedValue(LIVE_CONFIG);
    const api = makeApi({ connectorSaveConfig });
    await openPane(api);
    fireEvent.change(screen.getByTestId('radar-timeout-input'), { target: { value: '500' } });
    expect(screen.getByText('超时必须是 1000–120000 之间的整数（ms）')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(connectorSaveConfig).not.toHaveBeenCalled();
  });

  it('clears the stored credential after confirmation', async () => {
    const connectorDeleteCredential = vi.fn().mockResolvedValue({ ok: true });
    const api = makeApi({ connectorDeleteCredential });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      await openPane(api);
      fireEvent.click(screen.getByRole('button', { name: '清除凭据' }));
      await waitFor(() => expect(connectorDeleteCredential).toHaveBeenCalledWith('tender-radar'));
      expect(await screen.findByText('凭据已清除')).toBeTruthy();
    } finally {
      confirm.mockRestore();
    }
  });

  it('does not clear the credential when the confirmation is declined', async () => {
    const connectorDeleteCredential = vi.fn().mockResolvedValue({ ok: true });
    const api = makeApi({ connectorDeleteCredential });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      await openPane(api);
      fireEvent.click(screen.getByRole('button', { name: '清除凭据' }));
      expect(connectorDeleteCredential).not.toHaveBeenCalled();
    } finally {
      confirm.mockRestore();
    }
  });

  it('shows unconfigured state and a load error from connectorGetConfig', async () => {
    const api = makeApi({
      connectorGetConfig: vi.fn().mockResolvedValue({ ok: false, error: { code: 'UNKNOWN_SERVICE', message: 'unknown external service' } }),
    });
    await openPane(api);
    expect(screen.getByTestId('radar-conn-status').textContent).toBe('未配置');
    expect(screen.getByText('unknown external service')).toBeTruthy();
  });
});