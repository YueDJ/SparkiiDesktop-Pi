import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor, cleanup, within } from '@testing-library/react';
import {
  PlatformDisconnectDialog,
  PlatformLlmStatusStrip,
  PlatformLlmRecoveryToast,
  PLATFORM_DISCONNECT_BODY,
  PLATFORM_DISCONNECT_TITLE,
  PLATFORM_LOCAL_FALLBACK_OFF_COPY,
  PLATFORM_LOCAL_MODE_BAR_TEXT,
  PLATFORM_RECOVERED_TOAST,
} from '../src/shell/PlatformLlmFeedback.js';
import { App } from '../src/App.js';
import type { PlatformLlmView, PlatformStatusView } from '../electron/preload/api-types.js';

afterEach(cleanup);

const A_VIEW: PlatformLlmView = {
  state: 'A',
  localMode: false,
  baseUrl: 'http://1.94.55.61/api/v1/llm/v1',
  model: 'qwen3:4b',
  contextWindow: 0,
  capabilities: ['chat'],
  capabilitiesDeclared: false,
  tokenSource: 'api_key',
  http: true,
};

function status(platformLlm: PlatformLlmView, extra: Partial<PlatformStatusView> = {}): PlatformStatusView {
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

describe('PlatformDisconnectDialog (APP 内弹窗)', () => {
  it('renders frozen title/body/buttons and invokes callbacks; no native dialog', () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    const alertSpy = vi.spyOn(window, 'alert');
    const onRetry = vi.fn();
    const onUseLocal = vi.fn();
    const onClose = vi.fn();
    render(
      <PlatformDisconnectDialog
        open
        localFallback="on"
        onRetry={onRetry}
        onUseLocal={onUseLocal}
        onClose={onClose}
      />,
    );
    const dialog = screen.getByRole('dialog', { name: PLATFORM_DISCONNECT_TITLE });
    expect(within(dialog).getByText(PLATFORM_DISCONNECT_TITLE)).toBeTruthy();
    expect(within(dialog).getByText(PLATFORM_DISCONNECT_BODY)).toBeTruthy();
    fireEvent.click(within(dialog).getByTestId('platform-disconnect-retry'));
    expect(onRetry).toHaveBeenCalledTimes(1);
    fireEvent.click(within(dialog).getByTestId('platform-disconnect-use-local'));
    expect(onUseLocal).toHaveBeenCalledTimes(1);
    fireEvent.click(within(dialog).getByTestId('platform-disconnect-close'));
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(alertSpy).not.toHaveBeenCalled();
  });

  it('local_fallback off: hides configure-local, shows frozen copy, retry remains', () => {
    render(
      <PlatformDisconnectDialog
        open
        localFallback="off"
        onRetry={vi.fn()}
        onUseLocal={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByTestId('platform-disconnect-fallback-off').textContent).toBe(PLATFORM_LOCAL_FALLBACK_OFF_COPY);
    expect(screen.queryByTestId('platform-disconnect-use-local')).toBeNull();
    expect(screen.getByTestId('platform-disconnect-retry')).toBeTruthy();
  });
});

describe('PlatformLlmStatusStrip / recovery toast', () => {
  it('local mode shows persistent bar copy and opens settings', () => {
    const onOpenSettings = vi.fn();
    render(
      <PlatformLlmStatusStrip
        view={{ state: 'D', localMode: true }}
        localFallback="on"
        onOpenSettings={onOpenSettings}
        onRetry={vi.fn()}
        onUseLocal={vi.fn()}
      />,
    );
    const bar = screen.getByTestId('platform-local-mode-bar');
    expect(bar.textContent).toBe(PLATFORM_LOCAL_MODE_BAR_TEXT);
    fireEvent.click(bar);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it('D without local mode offers manual entry', () => {
    const onRetry = vi.fn();
    const onUseLocal = vi.fn();
    render(
      <PlatformLlmStatusStrip
        view={{ state: 'D', localMode: false, disconnectId: 1 }}
        localFallback="on"
        onOpenSettings={vi.fn()}
        onRetry={onRetry}
        onUseLocal={onUseLocal}
      />,
    );
    expect(screen.getByTestId('platform-llm-disconnected-bar-text').textContent).toBe('平台连接已断开');
    fireEvent.click(screen.getByTestId('platform-llm-disconnected-retry'));
    fireEvent.click(screen.getByTestId('platform-llm-disconnected-local'));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onUseLocal).toHaveBeenCalledTimes(1);
  });

  it('unavailable shows a persistent global status bar with retry and manual local entry (fallback on)', () => {
    const onRetry = vi.fn();
    const onUseLocal = vi.fn();
    render(
      <PlatformLlmStatusStrip
        view={{ state: 'unavailable', localMode: false, error: { code: 'config_unavailable', message: '配置暂不可用，重试' } }}
        localFallback="on"
        onOpenSettings={vi.fn()}
        onRetry={onRetry}
        onUseLocal={onUseLocal}
      />,
    );
    const bar = screen.getByTestId('platform-llm-unavailable-bar');
    expect(bar.textContent).toContain('配置暂不可用');
    expect(bar.textContent).toContain('联系管理员');
    fireEvent.click(screen.getByTestId('platform-llm-unavailable-retry'));
    fireEvent.click(screen.getByTestId('platform-llm-unavailable-local'));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onUseLocal).toHaveBeenCalledTimes(1);
  });

  it('unavailable + local_fallback off hides local entry but keeps retry', () => {
    render(
      <PlatformLlmStatusStrip
        view={{ state: 'unavailable', localMode: false, error: { code: 'config_unavailable', message: '配置暂不可用，重试' } }}
        localFallback="off"
        onOpenSettings={vi.fn()}
        onRetry={vi.fn()}
        onUseLocal={vi.fn()}
      />,
    );
    expect(screen.getByTestId('platform-llm-unavailable-bar')).toBeTruthy();
    expect(screen.queryByTestId('platform-llm-unavailable-local')).toBeNull();
    expect(screen.getByTestId('platform-llm-unavailable-retry')).toBeTruthy();
  });

  it('recovery toast shows frozen copy', () => {
    render(<PlatformLlmRecoveryToast show onDismiss={vi.fn()} />);
    expect(screen.getByTestId('platform-recovered-toast').textContent).toContain(PLATFORM_RECOVERED_TOAST);
  });
});

function makeAppApi(initialPlatform: PlatformStatusView) {
  const listeners: Record<string, Set<(p: any) => void>> = {};
  const channels: Record<string, (p: any) => void> = {};
  const api = {
    on: vi.fn((channel: string, cb: any) => {
      (listeners[channel] ??= new Set()).add(cb);
      channels[channel] = (p: any) => (listeners[channel] ?? new Set()).forEach((fn) => fn(p));
      return () => { listeners[channel]?.delete(cb); };
    }),
    getLocalSubject: vi.fn().mockResolvedValue({ userId: 'admin', roles: ['admin', 'reviewer'] }),
    getProfile: vi.fn().mockResolvedValue({ pages: {} }),
    listPendingApprovals: vi.fn().mockResolvedValue([]),
    listErrors: vi.fn().mockResolvedValue([]),
    appendError: vi.fn().mockResolvedValue({ id: 'e', message: '', source: '', createdAt: 0, read: false }),
    clearError: vi.fn().mockResolvedValue({ ok: true }),
    clearErrors: vi.fn().mockResolvedValue({ ok: true }),
    markAllErrorsRead: vi.fn().mockResolvedValue({ ok: true }),
    listAgents: vi.fn().mockResolvedValue([{ id: 'general', name: '通用智能体', surfaceType: 'chat' }]),
    listChatSessions: vi.fn().mockResolvedValue([]),
    getSettings: vi.fn().mockResolvedValue({ chatDetailLevel: 'standard', activeProviderId: 'deepseek' }),
    getModelOptions: vi.fn().mockResolvedValue({ defaultModel: 'qwen3:4b', models: ['qwen3:4b'], provider: 'sparkii-gateway', modelCompatibility: [] }),
    queryAudit: vi.fn().mockResolvedValue([]),
    platformStatus: vi.fn().mockResolvedValue(initialPlatform),
    platformLlmRetry: vi.fn().mockResolvedValue({ ok: true }),
    platformLlmUseLocal: vi.fn().mockResolvedValue({ ok: true }),
  };
  (window as any).sparkii = api;
  return { api, channels };
}

describe('App platform LLM D modal / local mode / recovery toast', () => {
  it('shows D modal once per disconnectId; close leaves status strip; local mode bar; recovery toast', async () => {
    const { api, channels } = makeAppApi(status(A_VIEW));
    render(<App />);
    await waitFor(() => expect(screen.getByRole('button', { name: '账号' })).toBeTruthy());

    const d1 = status({ state: 'D', localMode: false, disconnectId: 1 });
    act(() => channels['platform-status'](d1));
    const dialog = await screen.findByTestId('platform-disconnect-dialog');
    expect(within(dialog).getByText(PLATFORM_DISCONNECT_TITLE)).toBeTruthy();

    // 关闭后同一断连事件不再弹，留状态条 + 手动入口
    fireEvent.click(screen.getByTestId('platform-disconnect-close'));
    expect(screen.queryByTestId('platform-disconnect-dialog')).toBeNull();
    expect(screen.getByTestId('platform-llm-disconnected-bar-text')).toBeTruthy();

    // 同一 disconnectId 再次到达也不重复弹
    act(() => channels['platform-status']({ ...d1 }));
    expect(screen.queryByTestId('platform-disconnect-dialog')).toBeNull();

    // 新的断连事件 -> 再次弹一次
    act(() => channels['platform-status'](status({ state: 'D', localMode: false, disconnectId: 2 })));
    expect(await screen.findByTestId('platform-disconnect-dialog')).toBeTruthy();

    fireEvent.click(screen.getByTestId('platform-disconnect-use-local'));
    await waitFor(() => expect(api.platformLlmUseLocal).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('platform-disconnect-dialog')).toBeNull();

    act(() => channels['platform-status'](status({ state: 'D', localMode: true, disconnectId: 2 })));
    expect(await screen.findByTestId('platform-local-mode-bar')).toBeTruthy();
    expect(screen.getByTestId('platform-local-mode-bar').textContent).toBe(PLATFORM_LOCAL_MODE_BAR_TEXT);

    // 恢复：recoverySeq 变化触发 toast
    act(() => channels['platform-status'](status({ ...A_VIEW, recoverySeq: 1 })));
    expect(await screen.findByTestId('platform-recovered-toast')).toBeTruthy();
    expect(screen.getByTestId('platform-recovered-toast').textContent).toContain(PLATFORM_RECOVERED_TOAST);
  });

  it('shows the global unavailable bar in App and wires retry / manual local without silent local switch', async () => {
    const { api, channels } = makeAppApi(status(A_VIEW));
    render(<App />);
    await waitFor(() => expect(screen.getByRole('button', { name: '账号' })).toBeTruthy());
    act(() => channels['platform-status'](status({
      state: 'unavailable', localMode: false,
      error: { code: 'config_unavailable', message: '配置暂不可用，重试' },
    }, { localFallback: 'on' })));
    const bar = await screen.findByTestId('platform-llm-unavailable-bar');
    expect(bar.textContent).toContain('配置暂不可用');
    expect(bar.textContent).toContain('联系管理员');
    fireEvent.click(screen.getByTestId('platform-llm-unavailable-retry'));
    await waitFor(() => expect(api.platformLlmRetry).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByTestId('platform-llm-unavailable-local'));
    await waitFor(() => expect(api.platformLlmUseLocal).toHaveBeenCalledTimes(1));
  });
});
