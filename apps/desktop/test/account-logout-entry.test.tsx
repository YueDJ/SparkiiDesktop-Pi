import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor, cleanup, within } from '@testing-library/react';
import { Shell } from '@sparkii/ui';
import { App } from '../src/App.js';
import { PlatformSection } from '../src/shell/PlatformSection.js';
import type { PlatformStatusView } from '../electron/preload/api-types.js';

afterEach(cleanup);

const MANAGED_LIVE = {
  state: 'live',
  managed: true,
  baseUrl: 'https://platform.company.example',
  displayName: '陈晨',
  email: 'chen@company.example',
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

describe('账号抽屉的退出登录入口', () => {
  it('托管时 footer 给出带文字的「退出登录」，点一次才出现确认句 + 取消/确认', () => {
    render(
      <Shell
        {...shellProps({
          platform: MANAGED_LIVE,
          onPlatformLogin: vi.fn(),
          onPlatformLogout: vi.fn().mockResolvedValue({ ok: true }),
        })}
      />,
    );
    const dialog = openAccountDrawer();
    expect(within(dialog).getByTestId('platform-identity-name').textContent).toContain('陈晨');

    const button = within(dialog).getByTestId('platform-logout');
    // 必须是文字按钮（不是图标按钮）：owner 要一眼看见「退出登录」四个字。
    expect(button.textContent).toContain('退出登录');
    expect(button.querySelector('svg')).toBeNull();
    expect(button.className).toContain('ui-account-logout');
    // 退出登录钉在抽屉底部 footer，独立分隔线之下。
    const footer = button.parentElement as HTMLElement;
    expect(footer.className).toContain('ui-account-foot');
    expect(within(footer).getByTestId('platform-logout')).toBe(button);
    // 托管态不提供「管理知识与数据」死入口，也不再写平台管理员说明。
    expect(within(dialog).queryByRole('button', { name: '管理知识与数据' })).toBeNull();
    expect(within(dialog).queryByTestId('platform-managed-note')).toBeNull();
    expect(within(dialog).queryByText(/平台管理员/)).toBeNull();

    // 第 1 步不常驻后果说明；点一次后原位换成确认区。
    expect(within(dialog).queryByTestId('platform-logout-note')).toBeNull();
    expect(within(dialog).queryByText('确定退出登录？')).toBeNull();
    fireEvent.click(button);
    expect(within(dialog).queryByTestId('platform-logout')).toBeNull();
    expect(within(dialog).getByText('确定退出登录？')).toBeTruthy();
    expect(within(dialog).getByTestId('platform-logout-note').textContent).toContain('知识库与招标雷达需重新登录');
    expect(within(dialog).getByRole('button', { name: '取消' })).toBeTruthy();
    const confirm = within(dialog).getByTestId('platform-logout-confirm');
    expect(confirm.textContent).toContain('退出登录');
    expect(confirm.className).toContain('ui-btn--danger');
    expect(confirm.getAttribute('aria-describedby')).toBe('account-logout-confirm-why');
    // 安全默认：焦点落在「取消」。
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: '取消' }));
  });

  it('点击后调用宿主给的退出入口，抽屉不关、平台身份就地消失', async () => {
    const onPlatformLogout = vi.fn().mockResolvedValue({ ok: true });
    const base = shellProps({
      platform: MANAGED_LIVE,
      onPlatformLogin: vi.fn(),
      onPlatformLogout,
    });
    const { rerender } = render(<Shell {...base} />);
    const dialog = openAccountDrawer();
    fireEvent.click(within(dialog).getByTestId('platform-logout'));
    // 第 1 步只进确认态，不调宿主入口。
    expect(onPlatformLogout).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByTestId('platform-logout-confirm'));
    await waitFor(() => expect(onPlatformLogout).toHaveBeenCalledTimes(1));
    expect(onPlatformLogout).toHaveBeenCalledWith();

    // platform-status 把 managed 翻成 false 之后，同一个抽屉原地换成未登录视图。
    rerender(<Shell {...base} platform={UNMANAGED} />);
    const after = screen.getByRole('dialog', { name: '账号' });
    expect(within(after).queryByTestId('platform-identity-name')).toBeNull();
    expect(within(after).getByText('本机账号')).toBeTruthy();
    expect(within(after).getByText('未登录')).toBeTruthy();
    expect(within(after).getByTestId('platform-identity-address').textContent).toBe('未登录到平台');
    expect(within(after).getByRole('button', { name: '登录' })).toBeTruthy();
    expect(within(after).queryByTestId('platform-logout')).toBeNull();
  });

  it('退出失败只回一行行内错误，不弹整页、抽屉仍开着', async () => {
    const onPlatformLogout = vi.fn().mockResolvedValue({ ok: false, error: 'PLATFORM_UNREACHABLE' });
    render(<Shell {...shellProps({ platform: MANAGED_LIVE, onPlatformLogin: vi.fn(), onPlatformLogout })} />);
    const dialog = openAccountDrawer();
    fireEvent.click(within(dialog).getByTestId('platform-logout'));
    fireEvent.click(within(dialog).getByTestId('platform-logout-confirm'));
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain('退出登录失败');
    expect(screen.getByRole('dialog', { name: '账号' })).toBeTruthy();
    expect(within(dialog).getByTestId('platform-identity-name').textContent).toContain('陈晨');
  });

  it('未托管时不给退出登录（本来就没登录）', () => {
    render(<Shell {...shellProps({ platform: UNMANAGED, onPlatformLogin: vi.fn(), onPlatformLogout: vi.fn() })} />);
    const dialog = openAccountDrawer();
    expect(within(dialog).queryByTestId('platform-logout')).toBeNull();
    expect(within(dialog).queryByTestId('platform-logout-note')).toBeNull();
    expect(within(dialog).queryByText('退出登录')).toBeNull();
    expect(dialog.querySelector('.ui-account-foot')).toBeNull();
  });
});

function makeApi() {
  const listeners: Record<string, Set<(p: any) => void>> = {};
  const channels: Record<string, (p: any) => void> = {};
  const api = {
    on: vi.fn((channel: string, cb: any) => {
      (listeners[channel] ??= new Set()).add(cb);
      channels[channel] = (p: any) => (listeners[channel] ?? new Set()).forEach((fn) => fn(p));
      return () => { listeners[channel]?.delete(cb); };
    }),
    getLocalSubject: vi.fn().mockResolvedValue({ userId: 'chen', roles: ['reviewer'] }),
    getProfile: vi.fn().mockResolvedValue({ pages: {} }),
    listPendingApprovals: vi.fn().mockResolvedValue([]),
    listErrors: vi.fn().mockResolvedValue([]),
    appendError: vi.fn().mockResolvedValue({ id: 'e', message: '', source: '', createdAt: 0, read: false }),
    clearError: vi.fn().mockResolvedValue({ ok: true }),
    clearErrors: vi.fn().mockResolvedValue({ ok: true }),
    markAllErrorsRead: vi.fn().mockResolvedValue({ ok: true }),
    listAgents: vi.fn().mockResolvedValue([{ id: 'contract-review', name: '合同审核智能体', surfaceType: 'workflow' }]),
    listChatSessions: vi.fn().mockResolvedValue([]),
    getSettings: vi.fn().mockResolvedValue({ chatDetailLevel: 'standard' }),
    getModelOptions: vi.fn().mockResolvedValue({ defaultModel: 'deepseek-v4-flash', models: ['deepseek-v4-flash'], provider: 'deepseek' }),
    queryAudit: vi.fn().mockResolvedValue([]),
    platformStatus: vi.fn().mockResolvedValue({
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
    } as PlatformStatusView),
    platformLogout: vi.fn().mockResolvedValue({ ok: true }),
  };
  (window as any).sparkii = api;
  return { api, channels };
}

describe('App 把抽屉的退出登录一路接到 IPC', () => {
  it('点击「退出登录」用 clearManaged:true 调 IPC，成功后抽屉就地变未登录', async () => {
    const { api, channels } = makeApi();
    render(<App />);

    await waitFor(() => expect(screen.getByRole('button', { name: '账号' })).toBeTruthy());
    const dialog = openAccountDrawer();
    await within(dialog).findByTestId('platform-identity-name');

    fireEvent.click(within(dialog).getByTestId('platform-logout'));
    expect(api.platformLogout).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByTestId('platform-logout-confirm'));
    await waitFor(() => expect(api.platformLogout).toHaveBeenCalledTimes(1));
    // 抽屉这一路必须带 clearManaged:true；不传就只清票、留下托管标记，界面永远回不到本机视图。
    expect(api.platformLogout).toHaveBeenCalledWith({ clearManaged: true });

    act(() => channels['platform-status']({
      state: 'loggedOut',
      managed: false,
      baseUrl: 'https://platform.company.example',
      source: 'local',
      features: { tenderRadar: false },
      datasets: [],
      firstRun: false,
      remembered: true,
    }));

    const after = await screen.findByRole('dialog', { name: '账号' });
    await waitFor(() => expect(within(after).getByText('本机账号')).toBeTruthy());
    expect(within(after).queryByTestId('platform-identity-name')).toBeNull();
    expect(within(after).queryByText(/chen@company\.example/)).toBeNull();
    expect(within(after).queryByText(/platform\.company\.example/)).toBeNull();
    expect(within(after).queryByText(/API Key/)).toBeNull();
    expect(within(after).queryByText(/127\.0\.0\.1:9380/)).toBeNull();
    // 退出后停在抽屉里，整页登录门不顶掉刚才那次点击；重新登录的出口仍在抽屉里。
    expect(document.querySelector('.platform-gate')).toBeNull();
    fireEvent.click(within(after).getByRole('button', { name: '登录' }));
    await waitFor(() => expect(document.querySelector('.platform-gate')).toBeTruthy());
  });
});

describe('设置 → 知识与数据的退出登录与抽屉同语义', () => {
  it('按钮就叫「退出登录」，并带 clearManaged:true 调 IPC', async () => {
    const api = {
      platformStatus: vi.fn().mockResolvedValue({
        state: 'live',
        managed: true,
        baseUrl: 'https://platform.company.example',
        displayName: '陈晨',
        source: 'platform',
        features: { tenderRadar: true },
        datasets: [],
        firstRun: false,
        remembered: true,
      } as PlatformStatusView),
      platformRefreshKnowledge: vi.fn().mockResolvedValue({ ok: true }),
      platformLogout: vi.fn().mockResolvedValue({ ok: true }),
      getSettings: vi.fn().mockResolvedValue({ rag: { bindings: [] } }),
      listAgents: vi.fn().mockResolvedValue([]),
      on: () => () => {},
    } as any;
    render(<PlatformSection api={api} />);
    const button = await screen.findByRole('button', { name: '退出登录' });
    expect(screen.queryByRole('button', { name: '登出' })).toBeNull();
    fireEvent.click(button);
    await waitFor(() => expect(api.platformLogout).toHaveBeenCalledWith({ clearManaged: true }));
  });
});
