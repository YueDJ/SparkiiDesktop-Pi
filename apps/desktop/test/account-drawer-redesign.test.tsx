import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, within, waitFor } from '@testing-library/react';
import { Shell } from '@sparkii/ui';

afterEach(cleanup);

const MANAGED_LIVE = {
  state: 'live',
  managed: true,
  baseUrl: 'https://platform.company.example',
  displayName: '陈伟',
  email: 'chenwei@company.example',
  source: 'platform',
} as const;

const MANAGED_EXPIRED = {
  state: 'expired',
  managed: true,
  baseUrl: 'http://10.0.0.12:9380/api',
  displayName: '陈伟',
  email: 'chenwei@company.example',
  source: 'platform',
} as const;

const UNMANAGED = {
  state: 'loggedOut',
  managed: false,
  baseUrl: 'https://platform.company.example',
  source: 'local',
} as const;

function shellProps(over: Record<string, unknown> = {}) {
  return {
    active: 'contract',
    agents: [{ id: 'contract', name: '合同审核', status: 'running' as const }],
    sessions: { contract: [] },
    pendingApprovals: 0,
    statusText: '',
    userName: '陈晨',
    userRole: '审核员',
    onNavigate: vi.fn(),
    onNewSession: vi.fn(),
    ...over,
  } as any;
}

function openAccountDrawer() {
  fireEvent.click(screen.getByRole('button', { name: '账号' }));
  return screen.getByRole('dialog', { name: '账号' });
}

function focusableNames(dialog: HTMLElement) {
  return Array.from(dialog.querySelectorAll<HTMLButtonElement>('button'))
    .filter((el) => !el.disabled)
    .map((el) => (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim());
}

describe('账号抽屉重设计 · §6 文案与结构契约', () => {
  it.each([
    ['managed live', MANAGED_LIVE],
    ['managed expired', MANAGED_EXPIRED],
    ['local unlogged', UNMANAGED],
  ])('§6-1 不出现解释性说明与旧分区/旧入口（%s）', (_label, platform) => {
    render(<Shell {...shellProps({ platform, onPlatformLogin: vi.fn(), onPlatformLogout: vi.fn() })} />);
    const dialog = openAccountDrawer();
    const text = dialog.textContent ?? '';
    const forbidden = [
      '平台身份', '本机身份', '平台连接', '知识与数据', '遇到问题？', '应用设置',
      '由平台提供', '由平台托管', '知识与数据由平台管理员', '导出诊断包发给支持',
      '凭据保存在主进程', '未登录。登录后知识库', '模型 · 知识库', '服务地址',
      '来源：', '管理知识与数据', '默认不含对话内容和文件名',
      '退出后知识库与招标雷达需重新登录', 'Desktop 本机账号',
    ];
    for (const phrase of forbidden) expect(text, `不应出现「${phrase}」`).not.toContain(phrase);
    expect(within(dialog).queryByTestId('platform-managed-note')).toBeNull();
    expect(within(dialog).queryByTestId('account-feedback-section')).toBeNull();
    expect(within(dialog).queryByTestId('platform-logout-note')).toBeNull();
  });

  it('§6-1b 托管已连接态的可见文字只保留身份、状态、地址与控件', () => {
    render(<Shell {...shellProps({ platform: MANAGED_LIVE, onPlatformLogin: vi.fn(), onPlatformLogout: vi.fn() })} />);
    const dialog = openAccountDrawer();
    expect(within(dialog).getByTestId('platform-identity-name').textContent).toBe('陈伟');
    expect(within(dialog).getByTestId('platform-identity-email').textContent).toBe('ch***@company.example');
    const liveBadge = within(dialog).getByTestId('platform-identity-state');
    expect(liveBadge.textContent).toBe('已连接');
    expect(liveBadge.className).toContain('is-ok');
    expect(within(dialog).getByTestId('platform-identity-address').textContent).toBe('平台 · platform.company.example');
    for (const visible of ['账号', '外观', '浅色', '深色', '跟随系统', '设置', '反馈问题', '退出登录']) {
      expect(dialog.textContent).toContain(visible);
    }
  });

  it('§6-2 行顺序为 外观 → 设置 → 反馈问题 → footer 退出登录，反馈问题不在 primary 集合里', () => {
    const onOpenSettings = vi.fn();
    const onOpenDiagnosticsExport = vi.fn();
    render(<Shell {...shellProps({ platform: MANAGED_LIVE, onPlatformLogin: vi.fn(), onPlatformLogout: vi.fn(), onOpenSettings, onOpenDiagnosticsExport })} />);
    const dialog = openAccountDrawer();
    const theme = dialog.querySelector('.ui-account-theme') as HTMLElement;
    const settings = within(dialog).getByTestId('account-settings-row');
    const feedback = within(dialog).getByTestId('account-feedback-open');
    const logout = within(dialog).getByTestId('platform-logout');
    expect(theme.compareDocumentPosition(settings) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(settings.compareDocumentPosition(feedback) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(feedback.compareDocumentPosition(logout) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(settings.className).toContain('ui-account-row');
    expect(feedback.className).toContain('ui-account-row');
    expect(settings.querySelector('svg')).toBeTruthy();
    expect(feedback.querySelector('svg')).toBeTruthy();
    expect(feedback.className).not.toContain('ui-btn--primary');
    expect(settings.compareDocumentPosition(logout) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(feedback);
    expect(onOpenDiagnosticsExport).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: '账号' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '账号' }));
    fireEvent.click(screen.getByTestId('account-settings-row'));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(onOpenSettings).toHaveBeenCalledWith();
  });

  it('§6-3 三种状态：已连接 / 已过期（地址行与重新登录）/ 未登录（唯一 primary 登录、无 footer）', () => {
    const onPlatformLogin = vi.fn();
    const { rerender } = render(<Shell {...shellProps({ platform: MANAGED_LIVE, onPlatformLogin, onPlatformLogout: vi.fn() })} />);
    let dialog = openAccountDrawer();
    expect(within(dialog).getByTestId('platform-identity-state').textContent).toBe('已连接');
    const liveAddr = within(dialog).getByTestId('platform-identity-address');
    expect(liveAddr.textContent).toBe('平台 · platform.company.example');
    expect(liveAddr.parentElement?.getAttribute('title')).toBe('https://platform.company.example');
    expect(liveAddr.parentElement?.querySelector('.ui-account-addr-dot')?.className).not.toContain('is-off');
    expect(within(dialog).queryByRole('button', { name: '重新登录' })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: '登录' })).toBeNull();
    expect(within(dialog).getByTestId('platform-logout')).toBeTruthy();

    rerender(<Shell {...shellProps({ platform: MANAGED_EXPIRED, onPlatformLogin, onPlatformLogout: vi.fn() })} />);
    dialog = screen.getByRole('dialog', { name: '账号' });
    const expiredBadge = within(dialog).getByTestId('platform-identity-state');
    expect(expiredBadge.textContent).toBe('已过期');
    expect(expiredBadge.className).toContain('is-idle');
    const expiredAddr = within(dialog).getByTestId('platform-identity-address');
    expect(expiredAddr.textContent).toBe('平台 · 10.0.0.12:9380（连接已过期）');
    expect(expiredAddr.parentElement?.getAttribute('title')).toBe('http://10.0.0.12:9380/api');
    expect(expiredAddr.parentElement?.querySelector('.ui-account-addr-dot')?.className).toContain('is-off');
    const relogin = within(dialog).getByRole('button', { name: '重新登录' });
    expect(relogin.className).toContain('ui-btn--ghost');
    fireEvent.click(relogin);
    expect(onPlatformLogin).toHaveBeenCalledTimes(1);
    expect(within(dialog).getByTestId('platform-logout')).toBeTruthy();

    rerender(<Shell {...shellProps({ platform: UNMANAGED, onPlatformLogin, onPlatformLogout: vi.fn() })} />);
    dialog = screen.getByRole('dialog', { name: '账号' });
    const localBadge = within(dialog).getByTestId('platform-identity-state');
    expect(localBadge.textContent).toBe('未登录');
    expect(localBadge.className).toContain('is-idle');
    expect(within(dialog).getByTestId('platform-identity-address').textContent).toBe('未登录到平台');
    expect(within(dialog).getByText('本机账号')).toBeTruthy();
    expect(dialog.querySelector('.ui-account-avatar')?.className).toContain('is-local');
    const logins = within(dialog).getAllByRole('button', { name: '登录' });
    expect(logins).toHaveLength(1);
    expect(logins[0].className).toContain('ui-btn--primary');
    expect(dialog.querySelectorAll('.ui-btn--primary')).toHaveLength(1);
    expect(within(dialog).queryByTestId('platform-logout')).toBeNull();
    expect(within(dialog).queryByRole('button', { name: '重新登录' })).toBeNull();
    expect(dialog.querySelector('.ui-account-foot')).toBeNull();
    expect(within(dialog).queryByText('退出登录')).toBeNull();
    fireEvent.click(logins[0]);
    expect(onPlatformLogin).toHaveBeenCalledTimes(2);
  });

  it('§6-3b 托管无邮箱次行留空；保存失败提示保留', () => {
    render(<Shell {...shellProps({
      platform: { state: 'live', managed: true, baseUrl: 'https://platform.company.example', displayName: '陈伟', source: 'platform', managedSaveFailed: true },
      onPlatformLogin: vi.fn(),
    })} />);
    const dialog = openAccountDrawer();
    expect(within(dialog).queryByTestId('platform-identity-email')).toBeNull();
    expect(within(dialog).getByRole('alert').textContent).toContain('登录状态无法保存');
    // 无 onPlatformLogout 时不渲染 footer。
    expect(dialog.querySelector('.ui-account-foot')).toBeNull();
  });

  it('§6-3c 未配置地址写「未配置」并保留 host 端口提取', () => {
    const { rerender } = render(<Shell {...shellProps({ platform: { state: 'live', managed: true, displayName: '陈伟', source: 'platform' } })} />);
    let dialog = openAccountDrawer();
    expect(within(dialog).getByTestId('platform-identity-address').textContent).toBe('未配置');
    rerender(<Shell {...shellProps({ platform: { state: 'live', managed: true, baseUrl: 'http://10.0.0.12:9380/deep/path?x=1', displayName: '陈伟', source: 'platform' } })} />);
    dialog = screen.getByRole('dialog', { name: '账号' });
    expect(within(dialog).getByTestId('platform-identity-address').textContent).toBe('平台 · 10.0.0.12:9380');
  });

  it('§6-4 键盘顺序与确认态：默认焦点取消、Tab 循环、Esc 回退并还焦点到退出登录', () => {
    render(<Shell {...shellProps({ platform: MANAGED_LIVE, onPlatformLogin: vi.fn(), onPlatformLogout: vi.fn().mockResolvedValue({ ok: true }) })} />);
    const dialog = openAccountDrawer();
    expect(focusableNames(dialog)).toEqual(['关闭', '浅色', '深色', '跟随系统', '设置', '反馈问题', '退出登录']);
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: '关闭' }));

    const logout = within(dialog).getByTestId('platform-logout');
    fireEvent.click(logout);
    const cancel = within(dialog).getByRole('button', { name: '取消' });
    const confirm = within(dialog).getByTestId('platform-logout-confirm');
    expect(document.activeElement).toBe(cancel);
    // Tab 在 取消 ⇄ 退出登录 之间循环，不跑出确认区。
    fireEvent.keyDown(cancel, { key: 'Tab' });
    expect(document.activeElement).toBe(confirm);
    fireEvent.keyDown(confirm, { key: 'Tab' });
    expect(document.activeElement).toBe(cancel);
    fireEvent.keyDown(cancel, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(confirm);
    expect(focusableNames(dialog)).toEqual(['关闭', '浅色', '深色', '跟随系统', '设置', '反馈问题', '取消', '退出登录']);

    // Esc 只回退确认，不关抽屉；焦点回到第一步的「退出登录」。
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' });
    expect(screen.getByRole('dialog', { name: '账号' })).toBeTruthy();
    expect(within(dialog).queryByText('确定退出登录？')).toBeNull();
    expect(within(dialog).queryByTestId('platform-logout-note')).toBeNull();
    expect(document.activeElement).toBe(within(dialog).getByTestId('platform-logout'));
  });

  it('§6-4b 已过期态的键盘顺序在身份块内先出现「重新登录」', () => {
    render(<Shell {...shellProps({ platform: MANAGED_EXPIRED, onPlatformLogin: vi.fn(), onPlatformLogout: vi.fn() })} />);
    const dialog = openAccountDrawer();
    expect(focusableNames(dialog)).toEqual(['关闭', '重新登录', '浅色', '深色', '跟随系统', '设置', '反馈问题', '退出登录']);
  });

  it('§6-4c 确认后显示退出中并禁用；失败时错误留在 footer 内', async () => {
    let resolveLogout!: (v: { ok: boolean; error?: string }) => void;
    const onPlatformLogout = vi.fn(() => new Promise<{ ok: boolean; error?: string }>((resolve) => { resolveLogout = resolve; }));
    render(<Shell {...shellProps({ platform: MANAGED_LIVE, onPlatformLogin: vi.fn(), onPlatformLogout })} />);
    const dialog = openAccountDrawer();
    fireEvent.click(within(dialog).getByTestId('platform-logout'));
    const confirm = within(dialog).getByTestId('platform-logout-confirm');
    fireEvent.click(confirm);
    await waitFor(() => expect(confirm.textContent).toContain('退出中…'));
    expect(confirm.disabled).toBe(true);
    resolveLogout({ ok: false, error: 'PLATFORM_UNREACHABLE' });
    const alert = await within(dialog).findByTestId('platform-logout-error');
    expect(alert.getAttribute('role')).toBe('alert');
    expect(alert.textContent).toContain('退出登录失败');
    // 失败提示在 footer 上方一行（role=alert），抽屉不关。
    expect(alert.parentElement?.className).toContain('ui-account');
    expect(alert.compareDocumentPosition(within(dialog).getByTestId('platform-logout-confirm')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole('dialog', { name: '账号' })).toBeTruthy();
  });
});
