import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { SettingsView } from '../src/shell/SettingsView.js';
import type { PlatformLlmView, PlatformStatusView } from '../electron/preload/api-types.js';

afterEach(cleanup);

function liveStatus(platformLlm: PlatformLlmView, extra: Partial<PlatformStatusView> = {}): PlatformStatusView {
  return {
    state: 'live',
    managed: true,
    baseUrl: 'https://platform.company.example',
    displayName: '陈晨',
    email: 'chen@company.example',
    source: 'platform',
    features: { tenderRadar: true },
    datasets: [],
    firstRun: false,
    remembered: true,
    localFallback: 'on',
    platformLlm,
    ...extra,
  };
}

const A_HTTP: PlatformLlmView = {
  state: 'A',
  localMode: false,
  baseUrl: 'http://1.94.55.61/api/v1/llm/v1',
  model: 'qwen3:4b',
  contextWindow: 0,
  capabilities: ['chat'],
  capabilitiesDeclared: false,
  wire: 'openai-completions',
  tokenSource: 'api_key',
  http: true,
};

function makeApi(status: PlatformStatusView, over: Record<string, unknown> = {}) {
  return {
    getSettings: vi.fn().mockResolvedValue({ activeProviderId: 'deepseek', defaultModel: 'deepseek-v4-flash' }),
    saveSettings: vi.fn().mockResolvedValue({}),
    listProviders: vi.fn().mockResolvedValue([
      { id: 'deepseek', name: 'DeepSeek', kind: 'builtin', baseUrl: 'https://api.deepseek.com', apiKeyAuth: true, oauthAuth: false },
      { id: 'ollama', name: '本地 Ollama', kind: 'custom', baseUrl: 'http://127.0.0.1:11434/v1', apiKeyAuth: false, oauthAuth: false, api: 'openai-completions' },
    ]),
    platformStatus: vi.fn().mockResolvedValue(status),
    platformLlmRetry: vi.fn().mockResolvedValue({ ok: true }),
    platformLlmUseLocal: vi.fn().mockResolvedValue({ ok: true }),
    listModels: vi.fn().mockResolvedValue({ ok: true, models: ['deepseek-v4-flash'] }),
    testConnection: vi.fn().mockResolvedValue({ ok: true, latencyMs: 20 }),
    listDocumentParseModules: vi.fn().mockResolvedValue([]),
    getDocumentParse: vi.fn().mockResolvedValue({ status: 'stopped', waiting: [] }),
    on: vi.fn(() => () => {}),
    ...over,
  } as any;
}

describe('SettingsView platform model A state', () => {
  it('hides editable local model/routing controls, save bar and misleading local-config copy in platform A state', async () => {
    const api = makeApi(liveStatus(A_HTTP));
    render(<SettingsView api={api} />);
    await screen.findByTestId('platform-model-name');
    expect(screen.getByTestId('platform-model-name').textContent).toBe('qwen3:4b');
    expect(screen.getByTestId('platform-http-warning').textContent).toBe('平台模型路由未加密（http）');
    expect(screen.getByTestId('platform-routing-readonly').textContent).toContain('平台');
    expect(screen.queryByTestId('provider-select')).toBeNull();
    expect(screen.queryByTestId('base-url-input')).toBeNull();
    expect(screen.queryByTestId('api-key-input')).toBeNull();
    expect(screen.queryByTestId('default-model-select')).toBeNull();
    // A 态下本地路由/默认思考强度/保存栏都不应误导为可改本地配置。
    for (const key of ['chat', 'extract', 'report', 'default', 'memory']) {
      expect(screen.queryByTestId(`route-select-${key}`)).toBeNull();
    }
    expect(screen.queryByTestId('default-thinking-select')).toBeNull();
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
    expect(screen.queryByText('已加载本机配置')).toBeNull();
    expect(screen.queryByText('测试连接')).toBeNull();
    expect(screen.queryByText('拉取模型列表（联网）')).toBeNull();
    expect(api.listModels).not.toHaveBeenCalled();
  });

  it('http warning only appears for http:// base_url, not https', async () => {
    const api = makeApi(liveStatus({ ...A_HTTP, baseUrl: 'https://rag.corp.com/api/v1/llm/v1', http: false }));
    render(<SettingsView api={api} />);
    await screen.findByTestId('platform-model-name');
    expect(screen.queryByTestId('platform-http-warning')).toBeNull();
    expect(screen.getByTestId('platform-model-name').textContent).toBe('qwen3:4b');
  });
});

describe('SettingsView platform model non-A / non-managed states keep local editing', () => {
  it('C state keeps local provider, routes, thinking, save and loaded-config copy', async () => {
    const api = makeApi(liveStatus({ state: 'C', localMode: false }));
    render(<SettingsView api={api} />);
    await screen.findByText('已加载本机配置');
    expect(screen.getByTestId('provider-select')).toBeTruthy();
    expect(screen.getByTestId('default-thinking-select')).toBeTruthy();
    expect(screen.getByTestId('route-select-chat')).toBeTruthy();
    expect(screen.getByRole('button', { name: '保存' })).toBeTruthy();
  });

  it('non-managed state keeps local editing even when platform status still reports A', async () => {
    const api = makeApi(liveStatus(A_HTTP, { managed: false }));
    render(<SettingsView api={api} />);
    await screen.findByText('已加载本机配置');
    expect(screen.getByTestId('provider-select')).toBeTruthy();
    expect(screen.getByTestId('default-thinking-select')).toBeTruthy();
    expect(screen.getByTestId('route-select-chat')).toBeTruthy();
    expect(screen.getByRole('button', { name: '保存' })).toBeTruthy();
  });

  it('non-managed state keeps local editing even without platform status', async () => {
    const api = makeApi({
      state: 'loggedOut',
      managed: false,
      baseUrl: '',
      source: 'local',
      features: { tenderRadar: false },
      datasets: [],
      firstRun: false,
      remembered: true,
    } as PlatformStatusView);
    render(<SettingsView api={api} />);
    await screen.findByText('已加载本机配置');
    expect(screen.getByTestId('provider-select')).toBeTruthy();
    expect(screen.getByTestId('default-thinking-select')).toBeTruthy();
    expect(screen.getByTestId('route-select-chat')).toBeTruthy();
    expect(screen.getByRole('button', { name: '保存' })).toBeTruthy();
  });

  it('unavailable platform status keeps local editing', async () => {
    const api = makeApi(liveStatus(A_HTTP), {
      platformStatus: vi.fn().mockRejectedValue(new Error('platform status unavailable')),
    });
    render(<SettingsView api={api} />);
    await screen.findByText('已加载本机配置');
    expect(screen.getByTestId('provider-select')).toBeTruthy();
    expect(screen.getByTestId('default-thinking-select')).toBeTruthy();
    expect(screen.getByTestId('route-select-chat')).toBeTruthy();
    expect(screen.getByRole('button', { name: '保存' })).toBeTruthy();
  });
});

describe('SettingsView platform model B / D / unavailable states', () => {
  it('B state shows inline copy and configure local button (local_fallback on)', async () => {
    const api = makeApi(liveStatus({ state: 'B', localMode: false }));
    render(<SettingsView api={api} />);
    await screen.findByText('已加载本机配置');
    expect(screen.getByTestId('platform-llm-b-message').textContent).toBe('平台未提供模型路由');
    const button = screen.getByTestId('platform-configure-local');
    expect(button.textContent).toBe('配置本地模型');
    expect(screen.queryByTestId('platform-llm-fallback-off')).toBeNull();
    // 本地 provider 控件保留
    expect(screen.getByTestId('provider-select')).toBeTruthy();
    fireEvent.click(button);
    await waitFor(() => expect(api.platformLlmUseLocal).toHaveBeenCalledTimes(1));
  });

  it('B state with local_fallback off hides local entry and shows frozen copy', async () => {
    const api = makeApi(liveStatus({ state: 'B', localMode: false }, { localFallback: 'off' }));
    render(<SettingsView api={api} />);
    await screen.findByText('已加载本机配置');
    expect(screen.getByTestId('platform-llm-b-message').textContent).toBe('平台未提供模型路由');
    expect(screen.getByTestId('platform-llm-fallback-off').textContent).toBe('管理员已关闭本地模型后备，请稍后重试或联系管理员');
    expect(screen.queryByTestId('platform-configure-local')).toBeNull();
    expect(screen.queryByTestId('provider-select')).toBeNull();
    expect(screen.queryByTestId('default-model-select')).toBeNull();
    expect(screen.queryByTestId('route-select-chat')).toBeNull();
  });

  it('local_fallback missing defaults to on', async () => {
    const status = liveStatus({ state: 'B', localMode: false });
    delete (status as { localFallback?: string }).localFallback;
    const api = makeApi(status);
    render(<SettingsView api={api} />);
    await screen.findByText('已加载本机配置');
    expect(screen.getByTestId('platform-configure-local')).toBeTruthy();
  });

  it('D state shows disconnect copy, retry and configure local (fallback on)', async () => {
    const api = makeApi(liveStatus({ state: 'D', localMode: false, disconnectId: 1 }));
    render(<SettingsView api={api} />);
    await screen.findByText('已加载本机配置');
    expect(screen.getByTestId('platform-llm-d-message').textContent).toBe('平台连接已断开');
    expect(screen.getByTestId('platform-configure-local')).toBeTruthy();
    fireEvent.click(screen.getByTestId('platform-llm-retry'));
    await waitFor(() => expect(api.platformLlmRetry).toHaveBeenCalledTimes(1));
  });

  it('D state with local_fallback off keeps retry only and shows frozen copy', async () => {
    const api = makeApi(liveStatus({ state: 'D', localMode: false, disconnectId: 1 }, { localFallback: 'off' }));
    render(<SettingsView api={api} />);
    await screen.findByText('已加载本机配置');
    expect(screen.getByTestId('platform-llm-fallback-off').textContent).toBe('管理员已关闭本地模型后备，请稍后重试或联系管理员');
    expect(screen.queryByTestId('platform-configure-local')).toBeNull();
    expect(screen.getByTestId('platform-llm-retry')).toBeTruthy();
    expect(screen.queryByTestId('route-select-chat')).toBeNull();
    expect(screen.queryByTestId('provider-select')).toBeNull();
  });

  it('network/5xx unavailable shows "配置暂不可用，重试" and retry button', async () => {
    const api = makeApi(liveStatus({
      state: 'unavailable', localMode: false,
      error: { code: 'config_unavailable', message: '配置暂不可用，重试' },
    }));
    render(<SettingsView api={api} />);
    await screen.findByText('已加载本机配置');
    expect(screen.getByTestId('platform-llm-unavailable-message').textContent).toBe('配置暂不可用，重试');
    fireEvent.click(screen.getByTestId('platform-llm-retry'));
    await waitFor(() => expect(api.platformLlmRetry).toHaveBeenCalledTimes(1));
  });
});
