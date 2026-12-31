import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act, within } from '@testing-library/react';
import { ErrorCenterPanel, ErrorProvider, Shell, useErrors, type ErrorRecord, type ErrorStoreAdapter } from '@sparkii/ui';
import { SettingsView } from '../src/shell/SettingsView.js';
import { ErrorNotice } from '@sparkii/ui';
import { SettingsUpdatePane } from '../src/shell/SettingsUpdatePane.js';
import { UpdateDialog } from '../src/shell/UpdateDialog.js';
import { StandardChatSurface } from '../src/surface/standard-chat.js';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function baseSettingsApi(over: Record<string, unknown> = {}) {
  return {
    getSettings: vi.fn().mockResolvedValue({ activeProviderId: 'deepseek' }),
    saveSettings: vi.fn().mockResolvedValue({}),
    listProviders: vi.fn().mockResolvedValue([
      { id: 'deepseek', name: 'DeepSeek', kind: 'builtin', baseUrl: 'https://api.deepseek.com', apiKeyAuth: true, oauthAuth: false },
    ]),
    getApiKey: vi.fn().mockResolvedValue(''),
    listModels: vi.fn().mockResolvedValue({ ok: true, models: [] }),
    testConnection: vi.fn().mockResolvedValue({ ok: true, latencyMs: 1 }),
    queryAudit: vi.fn().mockResolvedValue([]),
    getAppVersion: vi.fn().mockResolvedValue('0.2.6'),
    getUpdateState: vi.fn().mockResolvedValue({ phase: 'idle', currentVersion: '0.2.6' }),
    getUpdateSettings: vi.fn().mockResolvedValue({ baseUrl: '', autoCheck: false }),
    on: vi.fn(() => () => {}),
    ...over,
  } as any;
}

describe('W6 feedback entry points', () => {
  it('account drawer shows feedback entry in both managed and local branches', () => {
    const onOpen = vi.fn();
    const base = {
      active: 'home', agents: [], sessions: {}, pendingApprovals: 0, statusText: '就绪',
      onNavigate: vi.fn(), onNewSession: vi.fn(), onOpenDiagnosticsExport: onOpen,
    };
    render(<Shell {...base} platform={{ state: 'live', managed: true, displayName: '平台用户', baseUrl: 'https://platform.example' }} />);
    fireEvent.click(screen.getByRole('button', { name: '账号' }));
    const managedDialog = screen.getByRole('dialog', { name: '账号' });
    expect(screen.queryByTestId('account-feedback-section')).toBeNull();
    expect(within(managedDialog).queryByText(/默认不含对话内容和文件名/)).toBeNull();
    const feedbackRow = screen.getByTestId('account-feedback-open');
    const settingsRow = screen.getByTestId('account-settings-row');
    expect(settingsRow.compareDocumentPosition(feedbackRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(feedbackRow);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: '账号' })).toBeNull();
    cleanup();

    onOpen.mockClear();
    render(<Shell {...base} />);
    fireEvent.click(screen.getByRole('button', { name: '账号' }));
    expect(screen.getByTestId('account-feedback-open')).toBeTruthy();
    fireEvent.click(screen.getByTestId('account-feedback-open'));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('settings About and Account panes expose feedback/export entries', async () => {
    const onOpen = vi.fn();
    render(<SettingsView api={baseSettingsApi()} onOpenDiagnosticsExport={onOpen} />);
    await screen.findByText('已加载本机配置');
    fireEvent.click(screen.getByRole('button', { name: '关于' }));
    expect(screen.getByTestId('about-feedback-card')).toBeTruthy();
    fireEvent.click(screen.getByTestId('about-feedback-card-report'));
    expect(onOpen).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('about-feedback-card-export'));
    expect(onOpen).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: '账号与平台' }));
    expect(screen.getByTestId('account-feedback-card')).toBeTruthy();
    fireEvent.click(screen.getByTestId('account-feedback-card-export'));
    expect(onOpen).toHaveBeenCalledTimes(3);
  });

  it('SettingsView runtime pane renders RecentLogRow DTO, error state, empty state and export history without api.diagnostics', async () => {
    const recentLogs = vi.fn(async () => ({
      ok: true as const,
      truncated: false,
      rows: [
        { ts: 1_800_000_000_000, level: 'info', kind: 'diag', event: 'document.parse', component: 'document-parse', summary: '解析完成', errorCode: 'DOCUMENT_PARSE_FAILED' },
        { ts: 1_800_000_001_000, level: 'warn', kind: 'log', event: 'legacy.unclassified', component: 'unknown', summary: '旧日志摘要 <PATH>' },
      ],
    }));
    const listDiagnosticsExports = vi.fn(async () => [
      { bundleId: 'b1', ts: 1_800_000_000_000, action: 'exported', range: '24h', from: 1, to: 2, includeSessions: false, keepFileNames: false, fileCount: 7, bytes: 2048, problemCount: 1, problemCodes: ['E-AAAAAAAAAAAA'], problemsTruncated: false },
    ]);
    const api = baseSettingsApi({ recentLogs, listDiagnosticsExports });
    render(<SettingsView api={api} initialPane="runtime" />);
    await waitFor(() => expect(listDiagnosticsExports).toHaveBeenCalled());
    expect(await screen.findByTestId('diagnostics-export-history-row')).toBeTruthy();
    fireEvent.click(screen.getByText('高级选项'));
    fireEvent.click(screen.getByTestId('refresh-recent-logs'));
    await waitFor(() => expect(recentLogs).toHaveBeenCalledWith({ limit: 100 }));
    const rows = await screen.findAllByTestId('recent-log-row');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain('document.parse');
    expect(rows[0]!.textContent).toContain('document-parse');
    expect(rows[0]!.textContent).toContain('DOCUMENT_PARSE_FAILED');
    expect(rows[1]!.textContent).toContain('旧日志摘要 <PATH>');
    expect(document.body.textContent).not.toContain('sessionId');
    cleanup();

    const errApi = baseSettingsApi({ recentLogs: vi.fn(async () => ({ ok: false as const, code: 'DIAG_PRIVACY_VERIFY_FAILED', message: '日志处于隐私恢复待处理状态' })) });
    render(<SettingsView api={errApi} initialPane="runtime" />);
    fireEvent.click(screen.getByText('高级选项'));
    fireEvent.click(screen.getByTestId('refresh-recent-logs'));
    expect((await screen.findByTestId('recent-logs-error')).textContent).toContain('DIAG_PRIVACY_VERIFY_FAILED');
    expect(screen.getByTestId('recent-logs-error').textContent).toContain('日志处于隐私恢复待处理状态');
    cleanup();

    const emptyApi = baseSettingsApi({ recentLogs: vi.fn(async () => ({ ok: true as const, truncated: false, rows: [] })) });
    render(<SettingsView api={emptyApi} initialPane="runtime" />);
    fireEvent.click(screen.getByText('高级选项'));
    fireEvent.click(screen.getByTestId('refresh-recent-logs'));
    expect(await screen.findByTestId('recent-logs-empty')).toBeTruthy();
    expect(screen.getByTestId('recent-logs-empty').textContent).toBe('暂无日志');
  });
});

describe('W6 ErrorCenter copy failure/export and ErrorNotice persistence', () => {
  const rec: ErrorRecord = {
    id: 'e1', message: 'boom', source: '系统设置', createdAt: 1_800_000_000_000, read: false,
    fingerprint: 'a'.repeat(64), problemCode: 'E-AAAAAAAAAAAA', occurrences: 2, firstSeen: 1_800_000_000_000, lastSeen: 1_800_000_000_000,
  };

  function PagedStore(records: ErrorRecord[]): ErrorStoreAdapter {
    return {
      loadPage: async () => ({ items: records, totalGroups: records.length, unreadGroups: records.filter((r) => !r.read).length, hasMore: false, nextOffset: records.length }),
      append: async (r) => ({ ...r, read: false, id: r.id || 'x' }),
      clearOne: async () => {},
      clearAll: async () => {},
      markAllRead: async () => {},
    };
  }

  it('copy rejection shows visible copy failure and per-problem export passes problemCode', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn(async () => { throw new Error('denied'); }) },
    });
    const onExport = vi.fn();
    render(
      <ErrorProvider store={PagedStore([rec])}>
        <ErrorCenterPanel onExportDiagnostics={onExport} />
      </ErrorProvider>,
    );
    await screen.findByTestId('error-center-row');
    fireEvent.click(screen.getByTestId('error-problem-code'));
    expect(await screen.findByTestId('error-copy-failed')).toBeTruthy();
    expect(screen.getByTestId('error-copy-failed').textContent).toContain('复制失败');
    fireEvent.click(screen.getByTestId('error-export-problem'));
    expect(onExport).toHaveBeenCalledWith({ problemCode: 'E-AAAAAAAAAAAA' });
    fireEvent.click(screen.getByTestId('error-center-export-diagnostics'));
    expect(onExport).toHaveBeenLastCalledWith();
  });

  it('ErrorProvider append rejection renders persistent dismissible notice (no auto dismiss)', async () => {
    const store: ErrorStoreAdapter = {
      loadPage: async () => ({ items: [], totalGroups: 0, unreadGroups: 0, hasMore: false, nextOffset: 0 }),
      append: vi.fn(async () => { throw new Error('disk full'); }),
      clearOne: async () => {}, clearAll: async () => {}, markAllRead: async () => {},
    };
    function Trigger() {
      const { reportError } = useErrors();
      return <button onClick={() => reportError('保存失败', { source: '系统设置' })}>报错</button>;
    }
    render(<ErrorProvider store={store}><Trigger /></ErrorProvider>);
    vi.useFakeTimers();
    fireEvent.click(screen.getByText('报错'));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByTestId('error-append-notice')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(screen.getByTestId('error-append-notice')).toBeTruthy();
    vi.useRealTimers();
    fireEvent.click(screen.getByTestId('error-append-notice').querySelector('button[aria-label="关闭"]')!);
    expect(screen.queryByTestId('error-append-notice')).toBeNull();
  });

  it('ErrorNotice shows problem code, error code and copy failure', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn(() => Promise.reject(new Error('no')) ) },
    });
    render(<ErrorNotice message="导出失败" problemCode="E-BBBBBBBBBBBB" errorCode="DIAG_WORKER_FAILED" />);
    expect(screen.getByRole('alert').textContent).toContain('导出失败');
    expect(screen.getByRole('alert').textContent).toContain('DIAG_WORKER_FAILED');
    fireEvent.click(screen.getByRole('button', { name: '复制编号' }));
    expect(await screen.findByText(/复制失败/)).toBeTruthy();
  });
});

describe('B4 persistent ErrorNotice integrations', () => {
  it('SettingsView save failure renders persistent ErrorNotice with code/retry/close (no auto-dismiss)', async () => {
    const api = baseSettingsApi({ saveSettings: vi.fn().mockRejectedValue(new Error('disk full')) });
    render(<SettingsView api={api} initialPane="runtime" />);
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());
    await screen.findByTestId('log-level-select');
    fireEvent.click(screen.getByTestId('log-level-select'));
    fireEvent.click(screen.getByRole('menuitem', { name: '调试' }));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    const notice = await screen.findByTestId('settings-error-notice');
    expect(notice.getAttribute('role')).toBe('alert');
    expect(notice.getAttribute('aria-live')).toBe('assertive');
    expect(notice.textContent).toContain('SETTINGS_SAVE_FAILED');
    expect(notice.textContent).toContain('disk full');
    vi.useFakeTimers();
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(screen.getByTestId('settings-error-notice')).toBeTruthy();
    vi.useRealTimers();
    fireEvent.click(notice.querySelector('button[aria-label="关闭"]')!);
    expect(screen.queryByTestId('settings-error-notice')).toBeNull();
  });

  it('SettingsDocumentParsePane save failure shows persistent ErrorNotice with retry', async () => {
    const saveDocumentParseSettings = vi.fn().mockRejectedValue(new Error('permission denied'));
    const api = baseSettingsApi({
      documentParse: { idleMinutes: 5, keepResident: false },
      saveDocumentParseSettings,
      listDocumentParseModules: vi.fn().mockResolvedValue([]),
      getDocumentParse: vi.fn().mockResolvedValue({ status: 'stopped', waiting: [] }),
    });
    render(<SettingsView api={api} initialPane="documentParse" />);
    await screen.findByRole('heading', { name: '文档解析' });
    fireEvent.change(screen.getByTestId('document-parse-idle-minutes'), { target: { value: '7' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    const notice = await screen.findByTestId('document-parse-error-notice');
    expect(notice.textContent).toContain('DOCUMENT_PARSE_SAVE_FAILED');
    expect(notice.textContent).toContain('permission denied');
    fireEvent.click(within(notice).getByRole('button', { name: '重试' }));
    await waitFor(() => expect(saveDocumentParseSettings).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByTestId('document-parse-error-notice').querySelector('button[aria-label="关闭"]')!);
    expect(screen.queryByTestId('document-parse-error-notice')).toBeNull();
  });

  it('SettingsUpdatePane failures use persistent ErrorNotice and keep human-readable reason', async () => {
    const checkForUpdate = vi.fn().mockResolvedValue({ ok: false, reason: 'BACKOFF' });
    render(<SettingsUpdatePane api={{ getUpdateState: vi.fn().mockResolvedValue({ phase: 'idle', currentVersion: '0.2.6' }), getUpdateSettings: vi.fn().mockResolvedValue({ baseUrl: '', autoCheck: false }), getAppVersion: vi.fn().mockResolvedValue('0.2.6'), checkForUpdate }} />);
    fireEvent.click(await screen.findByRole('button', { name: '立即检查更新' }));
    const notice = await screen.findByTestId('settings-update-error-notice');
    expect(notice.textContent).toContain('刚刚检查过，请稍后再试');
    expect(notice.textContent).toContain('BACKOFF');
    fireEvent.click(within(notice).getByRole('button', { name: '重试' }));
    await waitFor(() => expect(checkForUpdate).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByTestId('settings-update-error-notice').querySelector('button[aria-label="关闭"]')!);
    expect(screen.queryByTestId('settings-update-error-notice')).toBeNull();
  });

  it('UpdateDialog error notice is persistent, dismissible and retryable', async () => {
    const checkForUpdate = vi.fn().mockResolvedValue({ ok: true });
    render(<UpdateDialog open state={{ phase: 'error', currentVersion: '0.2.6', errorCode: 'DOWNLOAD_FAILED' } as any} api={{ checkForUpdate }} onClose={() => {}} />);
    const notice = screen.getByTestId('update-error-notice');
    expect(notice.textContent).toContain('DOWNLOAD_FAILED');
    fireEvent.click(within(notice).getByRole('button', { name: '重试' }));
    await waitFor(() => expect(checkForUpdate).toHaveBeenCalledWith(true));
    fireEvent.click(screen.getByTestId('update-error-notice').querySelector('button[aria-label="关闭"]')!);
    expect(screen.queryByTestId('update-error-notice')).toBeNull();
  });

  it('standard chat send failure renders persistent ErrorNotice with error code while keeping send-blocked', async () => {
    const channels: Record<string, (p: any) => void> = {};
    const api = {
      on: vi.fn((channel: string, cb: (p: any) => void) => { channels[channel] = cb; return () => {}; }),
      openChatSession: vi.fn().mockResolvedValue({ entries: [], streamingMessage: null, streaming: false }),
      getChatSession: vi.fn().mockResolvedValue({ model: null }),
      getChatMessages: vi.fn().mockResolvedValue([]),
      getChatState: vi.fn().mockResolvedValue({ streaming: false, steering: [], followUp: [] }),
      promptSession: vi.fn().mockResolvedValue({ ok: false, code: 'CONNECTOR_IO', error: '网络不可达', problemCode: 'E-CCCCCCCCCCCC' }),
      abortChat: vi.fn().mockResolvedValue({ ok: true, cleared: { steering: [], followUp: [] } }),
      queueMutate: vi.fn().mockResolvedValue({ ok: true }),
      getModelOptions: vi.fn().mockResolvedValue({ defaultModel: 'deepseek-v4-flash', models: ['deepseek-v4-flash'], provider: 'deepseek' }),
      getSettings: vi.fn().mockResolvedValue({ chatDetailLevel: 'standard' }),
      listAgentSkills: vi.fn().mockResolvedValue({ skills: [] }),
    };
    (globalThis as any).window.sparkii = api;
    render(<StandardChatSurface agent={{ id: 'knowledge-qa', name: '法规问答', surfaceType: 'chat' }} sessionId="s1" mode="live" active session={{ entries: [], streaming: false, meta: {} }} actions={{ openSettings: vi.fn(), newSession: vi.fn(), openSession: vi.fn(), startWorkflow: vi.fn(), review: vi.fn(), requestExport: vi.fn(), chooseDocument: vi.fn(), readDocumentBytes: vi.fn() } as any} />);
    const input = await screen.findByTestId('composer-input');
    fireEvent.change(input, { target: { value: '测试发送' } });
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
    const notice = await screen.findByTestId('chat-error-notice');
    expect(notice.getAttribute('role')).toBe('alert');
    expect(notice.textContent).toContain('CONNECTOR_IO');
    expect(notice.textContent).toContain('E-CCCCCCCCCCCC');
    expect(screen.getByTestId('send-blocked')).toBeTruthy();
    vi.useFakeTimers();
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(screen.getByTestId('chat-error-notice')).toBeTruthy();
    vi.useRealTimers();
    fireEvent.click(notice.querySelector('button[aria-label="关闭"]')!);
    expect(screen.queryByTestId('chat-error-notice')).toBeNull();
  });
});
