import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';
import { SettingsView } from '../src/shell/SettingsView.js';
import { SettingsUpdatePane } from '../src/shell/SettingsUpdatePane.js';
import { UpdateDialog } from '../src/shell/UpdateDialog.js';

afterEach(() => {
  cleanup();
  document.documentElement.classList.remove('dark');
  localStorage.removeItem('sparkii-theme');
  vi.restoreAllMocks();
});

function baseApi(over: Record<string, unknown> = {}) {
  return {
    getSettings: vi.fn().mockResolvedValue({
      activeProviderId: 'deepseek',
      maxAgents: 4,
      queueEnabled: true,
      chatDetailLevel: 'standard',
      logLevel: 'info',
      documentParse: { idleMinutes: 5, keepResident: false },
      rag: { baseUrl: 'http://127.0.0.1:9380', hasApiKey: false, bindings: [], similarityThreshold: 0.2, vectorSimilarityWeight: 0.3 },
      sparkiionto: { baseUrl: 'http://127.0.0.1:9380', hasToken: false, bindings: [], similarityThreshold: 0.2 },
    }),
    saveSettings: vi.fn().mockResolvedValue({}),
    listProviders: vi.fn().mockResolvedValue([
      { id: 'deepseek', name: 'DeepSeek', kind: 'builtin', baseUrl: 'https://api.deepseek.com', apiKeyAuth: true, oauthAuth: false },
    ]),
    getApiKey: vi.fn().mockResolvedValue(''),
    listModels: vi.fn().mockResolvedValue({ ok: true, models: [] }),
    testConnection: vi.fn().mockResolvedValue({ ok: true, latencyMs: 1 }),
    recentLogs: vi.fn().mockResolvedValue({ ok: true, rows: [], truncated: false }),
    listDiagnosticsExports: vi.fn().mockResolvedValue([]),
    diagnosticsPreview: vi.fn(),
    diagnosticsExport: vi.fn(),
    diagnosticsListSessions: vi.fn(),
    showDiagnosticsInFolder: vi.fn(),
    listDocumentParseModules: vi.fn().mockResolvedValue([]),
    getDocumentParse: vi.fn().mockResolvedValue({ status: 'stopped', waiting: [] }),
    retryDocumentParse: vi.fn().mockResolvedValue({ ok: true }),
    importDocumentParseModule: vi.fn().mockResolvedValue({ ok: true }),
    downloadDocumentParseModule: vi.fn().mockResolvedValue({ ok: true }),
    saveDocumentParseSettings: vi.fn().mockResolvedValue({ ok: true }),
    listAgents: vi.fn().mockResolvedValue([]),
    queryAudit: vi.fn().mockResolvedValue([]),
    getAppVersion: vi.fn().mockResolvedValue('0.1.4'),
    getUpdateState: vi.fn().mockResolvedValue({
      phase: 'idle', currentVersion: '0.1.4', baseUrl: 'http://localhost/sparkii-updates/',
      autoCheck: true, lastCheckedAt: null, lastSuccessAt: null, remote: null, local: null,
      progress: null, choiceRequired: false, errorCode: null, stateTampered: false,
      httpWarning: true, pendingApprovals: 0, activeSessions: 0,
    }),
    getUpdateSettings: vi.fn().mockResolvedValue({
      baseUrl: 'http://localhost/sparkii-updates/', autoCheck: true, checkIntervalHours: 24,
      checkOnStartup: true, startupDelaySeconds: 90, checkOnNetworkResume: true,
      checkOnSystemResume: true, remindIntervalHours: 24, requestTimeoutMs: 8000,
      autoDownload: false as const, isHttp: true,
    }),
    saveUpdateSettings: vi.fn().mockResolvedValue({ ok: true }),
    checkForUpdate: vi.fn().mockResolvedValue({ ok: true }),
    downloadUpdate: vi.fn().mockResolvedValue({ ok: true }),
    cancelDownload: vi.fn().mockResolvedValue({ ok: true }),
    installUpdate: vi.fn().mockResolvedValue({ ok: true }),
    clearDownloaded: vi.fn().mockResolvedValue({ ok: true }),
    deferUpdate: vi.fn().mockResolvedValue({ ok: true }),
    skipUpdate: vi.fn().mockResolvedValue({ ok: true }),
    resetInstallId: vi.fn().mockResolvedValue({ ok: true }),
    on: vi.fn(() => () => {}),
    ...over,
  } as any;
}

const FORBIDDEN_COPY = [
  /SmartScreen/,
  /未购买代码签名证书/,
  /由数字签名保证/,
  /静态清单/,
  /零身份信息/,
  /installId/,
  /二次比对/,
  /不会调用任何业务接口/,
  /记录一条审计/,
  /更新完整性/,
];

async function collectPaneText(api: any, pane: string): Promise<string> {
  render(<SettingsView api={api} />);
  await screen.findByText('已加载本机配置');
  fireEvent.click(screen.getByRole('button', { name: pane }));
  const text = document.body.textContent ?? '';
  cleanup();
  return text;
}

describe('settings redesign', () => {
  it('主题在设置页真实生效并持久化（与顶栏共用同一份状态）', async () => {
    render(<SettingsView api={baseApi()} />);
    await screen.findByText('已加载本机配置');
    fireEvent.click(screen.getByRole('button', { name: '外观' }));
    fireEvent.click(screen.getByRole('radio', { name: '深色' }));

    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(localStorage.getItem('sparkii-theme')).toBe('dark');
  });

  it('外观 pane 与宿主共用同一份主题选择（受控，不再自读 localStorage）', async () => {
    const onThemeChange = vi.fn();
    render(
      <SettingsView
        api={baseApi()}
        initialPane="appearance"
        themeChoice="dark"
        onThemeChange={onThemeChange}
      />,
    );
    const group = await screen.findByRole('radiogroup', { name: '主题' });
    // 宿主说深色：抽屉与这一页显示同一个选择。
    expect(within(group).getByRole('radio', { name: '深色' }).getAttribute('aria-checked')).toBe('true');
    expect(within(group).getByRole('radio', { name: '浅色' }).getAttribute('aria-checked')).toBe('false');
    fireEvent.click(within(group).getByRole('radio', { name: '跟随系统' }));
    expect(onThemeChange).toHaveBeenCalledWith('system');
    // 写存储是宿主（App 的 setTheme）的事，面板自己不再落一份。
    expect(localStorage.getItem('sparkii-theme')).toBeNull();
  });

  it('设置导航组名是「外观与关于」，「偏好与关于」不再出现', async () => {
    render(<SettingsView api={baseApi()} />);
    await screen.findByText('已加载本机配置');
    expect(screen.getByText('外观与关于')).toBeTruthy();
    expect(screen.queryByText('偏好与关于')).toBeNull();
  });

  it('删除假控件：没有崩溃自动恢复 / 界面语言 / 数据与隐私 / 审批与安全', async () => {
    render(<SettingsView api={baseApi()} />);
    await screen.findByText('已加载本机配置');
    for (const name of ['数据与隐私', '审批与安全']) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
    expect(screen.getByRole('button', { name: '权限与审批' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '智能体与运行' }));
    expect(screen.queryByText('崩溃自动恢复')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '外观' }));
    expect(screen.queryByText('界面语言')).toBeNull();
  });

  it('已停在设置里时的深链：请求 audit 落审计、请求 update 落软件更新', async () => {
    const api = baseApi();
    const { rerender } = render(<SettingsView api={api} />);
    // 先停在默认页（大模型连接）。
    await screen.findByText('已加载本机配置');
    expect(screen.getByRole('heading', { name: '大模型连接' })).toBeTruthy();

    // 命令面板「打开审计记录」：设置页已经挂载，initialPane 不会再读一遍，必须靠请求号生效。
    rerender(<SettingsView api={api} paneRequest={{ pane: 'audit', nonce: 1 }} />);
    expect(await screen.findByRole('heading', { name: '审计' })).toBeTruthy();
    await waitFor(() => expect(api.queryAudit).toHaveBeenCalled());

    // 状态栏更新 pill → 软件更新。
    rerender(<SettingsView api={api} paneRequest={{ pane: 'update', nonce: 2 }} />);
    expect(await screen.findByRole('heading', { name: '软件更新' })).toBeTruthy();

    // 用户自己走回大模型连接，再请求同一个 audit：请求号变了，就要再生效。
    fireEvent.click(screen.getByRole('button', { name: '大模型连接' }));
    expect(await screen.findByRole('heading', { name: '大模型连接' })).toBeTruthy();
    rerender(<SettingsView api={api} paneRequest={{ pane: 'audit', nonce: 3 }} />);
    expect(await screen.findByRole('heading', { name: '审计' })).toBeTruthy();

    // 不认识的 pane 不白屏、不把用户搜在未知页上：回默认页，与 initialPane 同语义。
    rerender(<SettingsView api={api} paneRequest={{ pane: 'nope', nonce: 4 }} />);
    expect(await screen.findByRole('heading', { name: '大模型连接' })).toBeTruthy();
  });

  it('审批决定后审计 pane 就地重拉（筛选与视图不被重置）', async () => {
    const api = baseApi();
    const { rerender } = render(<SettingsView api={api} initialPane="audit" />);
    await waitFor(() => expect(api.queryAudit).toHaveBeenCalled());
    // 先把视图切到表格：重拉后这个选择必须还在（说明是重拉不是整页重挂）。
    fireEvent.click(screen.getByRole('button', { name: '表格' }));
    const before = api.queryAudit.mock.calls.length;

    rerender(<SettingsView api={api} initialPane="audit" auditRevision={1} />);
    await waitFor(() => expect(api.queryAudit.mock.calls.length).toBeGreaterThan(before));
    // 还停在表格视图：说明是就地重拉，不是把 AuditView 整页重挂（那会把筛选与视图都打回默认）。
    expect(document.querySelector('table.tbl')).toBeTruthy();
  });

  it('底部保存栏：改动后显示未保存，保存成功后归零', async () => {
    const api = baseApi();
    render(<SettingsView api={api} />);
    await screen.findByText('已加载本机配置');

    fireEvent.click(screen.getByTestId('default-thinking-select'));
    fireEvent.click(screen.getByRole('menuitem', { name: '高' }));
    expect(screen.getByText('有未保存的更改')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalled());
    expect(await screen.findByText('设置已保存')).toBeTruthy();
  });

  it('切换页面时拦截未保存改动；应用内确认取消留在原页、确认放弃才离开', async () => {
    const nativeConfirm = vi.spyOn(window, 'confirm');
    render(<SettingsView api={baseApi()} />);
    await screen.findByText('已加载本机配置');

    fireEvent.click(screen.getByTestId('default-thinking-select'));
    fireEvent.click(screen.getByRole('menuitem', { name: '高' }));
    fireEvent.click(screen.getByRole('button', { name: '知识与数据' }));

    const dialog = await screen.findByRole('dialog', { name: '放弃未保存的更改？' });
    expect(dialog.textContent).toContain('当前页面有未保存的更改，离开将丢弃这些更改。');
    expect(screen.getByTestId('confirm-modal-confirm').textContent).toBe('放弃更改');
    expect(screen.getByRole('heading', { name: '大模型连接' })).toBeTruthy();
    fireEvent.click(screen.getByTestId('confirm-modal-cancel'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('heading', { name: '大模型连接' })).toBeTruthy();
    expect(screen.getByText('有未保存的更改')).toBeTruthy();
    expect(nativeConfirm).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '知识与数据' }));
    await screen.findByRole('dialog', { name: '放弃未保存的更改？' });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('heading', { name: '大模型连接' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '知识与数据' }));
    await screen.findByRole('dialog', { name: '放弃未保存的更改？' });
    fireEvent.click(screen.getByTestId('confirm-modal-confirm'));
    expect(await screen.findByRole('heading', { name: '知识与数据' })).toBeTruthy();
    expect(screen.queryByText('有未保存的更改')).toBeNull();
  });

  it('设置页不再出现签名 / 静态清单 / 身份信息 / 审计机制说明', async () => {
    for (const pane of ['关于', '软件更新', '智能体与运行', '文档解析']) {
      const text = await collectPaneText(baseApi(), pane);
      for (const pattern of FORBIDDEN_COPY) {
        expect(text, `${pane} 命中 ${pattern}`).not.toMatch(pattern);
      }
    }
  });

  it('更新对话框不再解释 HTTP 与签名机制', () => {
    render(<UpdateDialog
      open
      state={{
        phase: 'available', currentVersion: '0.1.4', baseUrl: 'http://localhost/sparkii-updates/',
        autoCheck: true, lastCheckedAt: null, lastSuccessAt: null,
        remote: { version: '0.1.5', summary: 's', highlights: [], bytes: 1, sequence: 6, minSupportedVersion: '0.1.0', allowDowngrade: false, publishedAt: '', expiresAt: '', nonce: 'n' },
        local: null, progress: null, choiceRequired: false, errorCode: null,
        stateTampered: false, httpWarning: true, pendingApprovals: 0, activeSessions: 0,
      } as any}
      api={baseApi()}
      onClose={() => {}}
    />);
    const text = document.body.textContent ?? '';
    expect(text).not.toMatch(/数字签名/);
    expect(text).not.toMatch(/HTTP 更新源/);
    expect(text).not.toMatch(/签名校验/);
  });
});

describe('software update dev-mode state', () => {
  it('未打包的 NOT_READY 显示“仅安装版可用”，不再显示“更新异常”', async () => {
    const api = baseApi({
      getUpdateState: vi.fn().mockResolvedValue({
        phase: 'error', currentVersion: '0.1.6', baseUrl: 'http://localhost/sparkii-updates/',
        autoCheck: false, lastCheckedAt: null, lastSuccessAt: null, remote: null, local: null,
        progress: null, choiceRequired: false, errorCode: 'NOT_READY', stateTampered: false,
        httpWarning: false, pendingApprovals: 0, activeSessions: 0,
      }),
    });
    render(<SettingsUpdatePane api={api} />);
    expect(await screen.findByText('仅安装版可用')).toBeTruthy();
    expect(screen.queryByText('更新异常')).toBeNull();
  });
});

describe('software update save model', () => {
  it('自动检查纳入底部保存栏：开关只改草稿，保存时才落盘', async () => {
    const api = baseApi();
    render(<SettingsUpdatePane api={api} />);
    const toggle = await screen.findByRole('switch', { name: '自动检查' });

    fireEvent.click(toggle);
    expect(api.saveUpdateSettings).not.toHaveBeenCalled();
    expect(screen.getByText('有未保存的更改')).toBeTruthy();

    fireEvent.click(screen.getByTestId('update-baseurl-save'));
    await waitFor(() => expect(api.saveUpdateSettings).toHaveBeenCalledWith({ autoCheck: false }));
  });

  it('失败原因用一句人话，不直接暴露代码', async () => {
    const api = baseApi({ checkForUpdate: vi.fn().mockResolvedValue({ ok: false, reason: 'BACKOFF' }) });
    render(<SettingsUpdatePane api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: '立即检查更新' }));
    expect(await screen.findByText('刚刚检查过，请稍后再试')).toBeTruthy();
  });
});
