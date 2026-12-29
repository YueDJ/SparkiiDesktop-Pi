import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';
import { SettingsView } from '../src/shell/SettingsView.js';
import type { PlatformStatusView } from '../electron/preload/api-types.js';

afterEach(cleanup);

const LIVE_STATUS: PlatformStatusView = {
  state: 'live',
  managed: true,
  baseUrl: 'https://platform.company.example',
  displayName: '陈晨',
  email: 'sadmin@cyml.com',
  expiresAt: '2027-01-15T12:00:00.000Z',
  deviceName: 'OWNER-PC',
  source: 'platform',
  features: { tenderRadar: true },
  datasets: [{ id: 'ds_1', name: '企业资质与案例库', docCount: 12 }],
  firstRun: false,
  remembered: true,
};

const LOGGED_OUT_STATUS: PlatformStatusView = {
  state: 'loggedOut',
  managed: false,
  baseUrl: '',
  source: 'local',
  features: { tenderRadar: false },
  datasets: [],
  firstRun: false,
  remembered: true,
};

function makeApi(over: Record<string, unknown> = {}) {
  return {
    getSettings: vi.fn().mockResolvedValue({
      activeProviderId: 'deepseek',
      rag: { baseUrl: 'http://127.0.0.1:9380', hasApiKey: false, bindings: [], similarityThreshold: 0.2, vectorSimilarityWeight: 0.3 },
      sparkiionto: { baseUrl: 'http://127.0.0.1:9380', hasToken: false, bindings: [], similarityThreshold: 0.2 },
    }),
    saveSettings: vi.fn().mockResolvedValue({}),
    listProviders: vi.fn().mockResolvedValue([
      { id: 'deepseek', name: 'DeepSeek', kind: 'builtin', baseUrl: 'https://api.deepseek.com', apiKeyAuth: true, oauthAuth: false },
    ]),
    platformStatus: vi.fn().mockResolvedValue(LOGGED_OUT_STATUS),
    platformRefreshKnowledge: vi.fn().mockResolvedValue({ ok: true }),
    platformLogout: vi.fn().mockResolvedValue({ ok: true }),
    listAgents: vi.fn().mockResolvedValue([]),
    listDocumentParseModules: vi.fn().mockResolvedValue([]),
    getDocumentParse: vi.fn().mockResolvedValue({ status: 'stopped', waiting: [] }),
    retryDocumentParse: vi.fn().mockResolvedValue({ ok: true }),
    importDocumentParseModule: vi.fn().mockResolvedValue({ ok: true }),
    downloadDocumentParseModule: vi.fn().mockResolvedValue({ ok: true }),
    saveDocumentParseSettings: vi.fn().mockResolvedValue({ ok: true }),
    on: vi.fn(() => () => {}),
    ...over,
  } as any;
}

describe('Settings 账号与平台 pane', () => {
  it('导航第一组是「账号与平台」，该项排在最前', async () => {
    render(<SettingsView api={makeApi()} />);
    await screen.findByText('已加载本机配置');
    const nav = screen.getByRole('complementary', { name: '设置分类' });
    const groups = Array.from(nav.querySelectorAll('.ui-settings-nav-label')).map((el) => el.textContent);
    expect(groups[0]).toBe('账号与平台');
    expect(groups).toEqual(['账号与平台', '模型与知识', '运行', '记录与更新', '外观与关于']);
    expect(within(nav).getByRole('button', { name: '账号与平台' })).toBeTruthy();
    const text = nav.textContent ?? '';
    expect(text.indexOf('账号与平台')).toBeLessThan(text.indexOf('模型与知识'));
  });

  it('点「账号与平台」渲染 PlatformSection：平台地址、到期时间、退出登录都在', async () => {
    render(<SettingsView api={makeApi({ platformStatus: vi.fn().mockResolvedValue(LIVE_STATUS) })} />);
    fireEvent.click(screen.getByRole('button', { name: '账号与平台' }));
    expect(await screen.findByTestId('platform-kb-section')).toBeTruthy();
    expect(screen.getByRole('heading', { name: '账号与平台' })).toBeTruthy();
    expect(await screen.findByTestId('platform-address')).toBeTruthy();
    expect(screen.getByTestId('platform-address').textContent).toContain('https://platform.company.example');
    expect(screen.getByText(/登录有效期至/)).toBeTruthy();
    expect(screen.getByText(/设备：OWNER-PC/)).toBeTruthy();
    expect(screen.getByRole('button', { name: '退出登录' })).toBeTruthy();
    // 账号页默认掩码展示登录邮箱，不把完整邮箱明文铺在页面上。
    const bodyText = document.body.textContent ?? '';
    expect(bodyText).not.toContain('sadmin@cyml.com');
    expect(bodyText).toContain('sa***@cyml.com');
    const emailNode = screen.getByTestId('platform-account-email');
    expect(emailNode.getAttribute('title')).toBe('sadmin@cyml.com');
    // 需要复制完整账号时可显式展开，再次点击回到掩码。
    fireEvent.click(screen.getByTestId('platform-account-email-toggle'));
    expect(screen.getByTestId('platform-account-email').textContent).toBe('sadmin@cyml.com');
    fireEvent.click(screen.getByTestId('platform-account-email-toggle'));
    expect(screen.getByTestId('platform-account-email').textContent).toBe('sa***@cyml.com');
  });

  it('知识库 pane 不再渲染平台区（同一功能只留一个入口，本地模式）', async () => {
    render(<SettingsView api={makeApi({ platformStatus: vi.fn().mockResolvedValue(LOGGED_OUT_STATUS) })} />);
    fireEvent.click(screen.getByRole('button', { name: '知识与数据' }));
    await screen.findByTestId('rag-base-url-input');
    expect(screen.queryByTestId('platform-kb-section')).toBeNull();
    expect(screen.queryByTestId('platform-radar-section')).toBeNull();
    expect(screen.queryByText('平台数据集')).toBeNull();
    expect(screen.queryByRole('button', { name: '退出登录' })).toBeNull();
  });

  it('未登录时「账号与平台」nav 项带「未登录」徽标', async () => {
    render(<SettingsView api={makeApi({ platformStatus: vi.fn().mockResolvedValue(LOGGED_OUT_STATUS) })} />);
    await waitFor(() => expect(screen.getByTestId('settings-nav-account-meta').textContent).toBe('未登录'));
  });

  it('已登录时 nav 项显示掩码后的主体邮箱短标识，title 保留完整账号', async () => {
    render(<SettingsView api={makeApi({ platformStatus: vi.fn().mockResolvedValue(LIVE_STATUS) })} />);
    await waitFor(() => expect(screen.getByTestId('settings-nav-account-meta').textContent).toBe('sa***@cyml.com'));
    expect(screen.getByTestId('settings-nav-account-meta').getAttribute('title')).toBe('sadmin@cyml.com');
  });

  it('登录入口在账号与平台 pane 内仍走宿主 onOpenPlatformLogin', async () => {
    const onOpenPlatformLogin = vi.fn();
    render(<SettingsView api={makeApi()} onOpenPlatformLogin={onOpenPlatformLogin} />);
    fireEvent.click(screen.getByRole('button', { name: '账号与平台' }));
    const login = await screen.findByRole('button', { name: '登录' });
    fireEvent.click(login);
    expect(onOpenPlatformLogin).toHaveBeenCalledTimes(1);
  });
});
