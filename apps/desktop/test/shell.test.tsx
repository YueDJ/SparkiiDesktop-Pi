import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, within, waitFor } from '@testing-library/react';
import { Shell, type ShellProps } from '../src/shell/Shell.js';
import { HomeView } from '../src/platform/HomeView.js';

afterEach(() => {
  cleanup();
  document.documentElement.className = '';
  localStorage.clear();
  document.getElementById('sparkii-theme-tokens')?.remove();
});

function makeProps(): ShellProps {
  return {
    active: 'contract',
    agents: [
      { id: 'contract', name: '合同审核', status: 'running' },
      { id: 'chat', name: '法规问答', status: 'idle' },
      { id: 'dashboard', name: '舆情监控', status: 'queued', queuePosition: 1 },
    ],
    sessions: {
      contract: [
        { id: 's3', name: '会话#3', state: '比对中', time: '今天', active: true },
        { id: 's2', name: '会话#2', state: '已完成', time: '昨天' },
      ],
      chat: [{ id: 'c1', name: '会话#1', state: '进行中', time: '昨天' }],
      dashboard: [],
    },
    pendingApprovals: 2,
    statusText: '正在比对 12 条',
    onNavigate: vi.fn(),
    onNewSession: vi.fn(),
    children: <div data-testid="surface">surface</div>,
  };
}

describe('Shell', () => {
  it('renders topbar, rail, status bar and surface', () => {
    render(<Shell {...makeProps()} />);
    expect(screen.getByText('Sparkii')).toBeTruthy();
    expect(screen.getAllByText('合同审核').length).toBeGreaterThan(0);
    expect(screen.getByText('正在比对 12 条')).toBeTruthy();
    expect(screen.getByTestId('surface')).toBeTruthy();
  });

  it('navigates via logo and agent buttons', () => {
    const props = makeProps();
    render(<Shell {...props} />);
    fireEvent.click(screen.getByText('Sparkii'));
    expect(props.onNavigate).toHaveBeenCalledWith('home');
    fireEvent.click(screen.getByTestId('agent-nav-chat'));
    expect(props.onNavigate).toHaveBeenCalledWith('chat');
  });

  it('forwards arbitrary string agent ids to onNavigate without mapping them to platform screens', () => {
    const props = makeProps();
    props.active = 'research-bot';
    props.agents = [{ id: 'research-bot', name: '研究助手', status: 'idle' }];
    props.sessions = { 'research-bot': [] };
    render(<Shell {...props} />);
    fireEvent.click(screen.getByTestId('agent-nav-research-bot'));
    expect(props.onNavigate).toHaveBeenCalledWith('research-bot');
    expect(props.onNewSession).toHaveBeenCalledWith('research-bot');
    expect(props.onNavigate).not.toHaveBeenCalledWith('home');
    expect(props.onNavigate).not.toHaveBeenCalledWith('chat');
    expect(props.onNavigate).not.toHaveBeenCalledWith('dashboard');
  });

  it('keeps theme switching out of the topbar', () => {
    render(<Shell {...makeProps()} />);
    expect(screen.queryByTitle('深色/浅色')).toBeNull();
    expect(screen.queryByLabelText('设置')).toBeNull();
  });

  it('rail groups sessions by agent instead of a right drawer', () => {
    render(<Shell {...makeProps()} />);
    // 会话历史直接内嵌在左侧栏，按智能体分组
    expect(screen.getByText('会话#3')).toBeTruthy();
    expect(screen.getByText('会话#2')).toBeTruthy();
    expect(screen.getByText('会话#1')).toBeTruthy();
    // 右侧抽屉不再存在
    expect(document.querySelector('.ui-drawer')).toBeNull();
  });

  it('collapses projectScoped sessions into one row per workspace under the agent group head', () => {
    const props = makeProps();
    props.agents = [{ id: 'bid-writing', name: '标书写作智能体', status: 'idle', projectScoped: true }];
    props.sessions = {
      'bid-writing': [
        { id: 'old-1', name: '用户改名后的单条会话', state: '', updatedAt: 100, workspacePath: 'C:/ws/A', workspaceName: '项目A' },
        { id: 'new-1', name: '项目A', state: '', updatedAt: 300, workspacePath: 'C:/ws/A', workspaceName: '项目A' },
        { id: 'other-1', name: '项目B', state: '', updatedAt: 200, workspacePath: 'C:/ws/B', workspaceName: '项目B' },
      ],
    };
    props.onOpenSession = vi.fn();
    render(<Shell {...props} />);
    const rail = within(document.querySelector('.ui-rail-sessions') as HTMLElement);
    expect(rail.getAllByText('项目A')).toHaveLength(1);
    expect(rail.getByText('项目B')).toBeTruthy();
    expect(rail.queryByText('用户改名后的单条会话')).toBeNull();
    // 项目行上面有「标书写作」这个类别头（AgentGlyph + 名称），否则用户在侧栏
    // 只看到一行行项目名，根本找不到这个智能体。
    expect(rail.getByText('标书写作智能体')).toBeTruthy();
    const group = document.querySelector('.ui-session-group') as HTMLElement;
    expect(document.querySelectorAll('.ui-session-group')).toHaveLength(1);
    const head = group.querySelector('.ui-session-group-head') as HTMLElement;
    expect(head.querySelector('.ui-agent-glyph')).toBeTruthy();
    // 一个项目一行，且项目行在分组头下面（不是各自一个 hideHeader 分组）。
    expect([...group.querySelectorAll('.ui-session-row')].map((row) => (row as HTMLElement).dataset.testid))
      .toEqual(['session-new-1', 'session-other-1']);
    fireEvent.click(rail.getByTestId('session-new-1'));
    expect(props.onOpenSession).toHaveBeenCalledWith('bid-writing', 'new-1');
    // 分组头可收起：收起后项目行全部藏起来。
    fireEvent.click(head);
    expect(group.querySelectorAll('.ui-session-row')).toHaveLength(0);
  });

  it('hides agents without session history from the session history groups', () => {
    render(<Shell {...makeProps()} />);
    const sessionHistory = within(document.querySelector('.ui-rail-sessions') as HTMLElement);

    expect(sessionHistory.getByText('合同审核')).toBeTruthy();
    expect(sessionHistory.getByText('法规问答')).toBeTruthy();
    expect(sessionHistory.queryByText('舆情监控')).toBeNull();
  });

  it('renders no session history chrome when there are no sessions', () => {
    const props = makeProps();
    props.sessions = {};
    render(<Shell {...props} />);

    expect(screen.getByTestId('agent-nav-contract')).toBeTruthy();
    expect(screen.queryByText('会话历史')).toBeNull();
    expect(screen.queryByText('暂无会话')).toBeNull();
    expect(screen.queryByTitle('搜索会话')).toBeNull();
  });

  it('filters session history by the search query', () => {
    render(<Shell {...makeProps()} />);
    fireEvent.click(screen.getByTitle('搜索会话'));
    const input = screen.getByPlaceholderText('搜索会话…');
    fireEvent.change(input, { target: { value: '会话#3' } });
    expect(screen.getByText('会话#3')).toBeTruthy();
    expect(screen.queryByText('会话#2')).toBeNull();
    expect(screen.queryByText('会话#1')).toBeNull();
  });

  it('clicking an agent in the nav starts a new conversation', () => {
    const props = makeProps();
    render(<Shell {...props} />);
    fireEvent.click(screen.getByTestId('agent-nav-contract'));
    expect(props.onNewSession).toHaveBeenCalledWith('contract');
  });

  it('queue panel opens from the status bar with running and queued agents', () => {
    render(<Shell {...makeProps()} />);
    fireEvent.click(screen.getByText('运行 1/4 · 1 排队'));
    expect(screen.getByRole('dialog', { name: '运行中心' })).toBeTruthy();
    expect(screen.getAllByText('合同审核').length).toBeGreaterThan(0);
    expect(screen.getAllByText('舆情监控').length).toBeGreaterThan(0);
    expect(screen.getByLabelText('第 1 位')).toBeTruthy();
    expect(screen.queryByText('第 1 位')).toBeNull();
  });

  it('closes a drawer when clicking outside it', () => {
    render(<Shell {...makeProps()} />);
    fireEvent.click(screen.getByText('运行 1/4 · 1 排队'));
    expect(screen.getByText('运行中心')).toBeTruthy();
    fireEvent.click(screen.getByTestId('drawer-backdrop'));
    expect(screen.queryByText('运行中心')).toBeNull();
  });

  it('account drawer shows the current user and real configuration state', () => {
    render(<Shell {...makeProps()} />);
    fireEvent.click(screen.getByTitle('账号'));
    const dialog = screen.getByRole('dialog', { name: '账号' });
    expect(dialog.className).toContain('ui-drawer--sm');
    expect(screen.getByText('admin')).toBeTruthy();
    expect(screen.getByText('本机账号')).toBeTruthy();
    // 本机身份只保留姓名 + 次行「本机账号」；旧分区标签与解释性说明全部移除。
    expect(screen.queryByText(/系统 Keyring/)).toBeNull();
    expect(screen.queryByText(/会话库/)).toBeNull();
    expect(screen.queryByText('本机身份')).toBeNull();
    expect(screen.queryByText('平台连接')).toBeNull();
    expect(screen.getByText('未登录')).toBeTruthy();
    expect(screen.getByText('未登录到平台')).toBeTruthy();
    expect(screen.queryByText(/Desktop 本机账号 · 未登录/)).toBeNull();
    expect(screen.queryByText('API Key 未配置')).toBeNull();
    expect(screen.queryByRole('button', { name: '去配置' })).toBeNull();
    expect(screen.queryByText(/登录 SparkiiRAG/)).toBeNull();
    expect(screen.queryByText('本机 · 已加密')).toBeNull();
    expect(screen.queryByRole('button', { name: '修改密码' })).toBeNull();
    // 抽屉保留设置门 + 反馈问题行；外观是控件，不是导航行。
    expect(screen.getByTestId('account-settings-row')).toBeTruthy();
    expect(screen.getByTestId('account-feedback-open')).toBeTruthy();
    expect(screen.getByRole('radiogroup', { name: '外观' })).toBeTruthy();
    expect(screen.queryByText('外观与显示')).toBeNull();
    expect(screen.queryByText('系统设置')).toBeNull();
    expect(screen.queryByText('导出审计记录')).toBeNull();
    expect(dialog.querySelector('.ui-kv')).toBeNull();
  });

  it('renames and deletes a session through the right-click menu', () => {
    const props = makeProps();
    props.active = 'general';
    props.agents = [...props.agents, { id: 'general', name: '通用智能体', status: 'idle' }];
    props.sessions = { ...props.sessions, general: [{ id: 'g1', name: '会话 08-25 17:10', state: '', time: '今天' }] };
    props.onRenameSession = vi.fn();
    props.onDeleteSession = vi.fn();
    render(<Shell {...props} />);
    fireEvent.contextMenu(screen.getByTestId('session-g1'));
    fireEvent.click(screen.getByRole('menuitem', { name: /重命名/ }));
    const input = screen.getByDisplayValue('会话 08-25 17:10');
    fireEvent.change(input, { target: { value: '新标题' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(props.onRenameSession).toHaveBeenCalledWith('general', 'g1', '新标题');
    fireEvent.contextMenu(screen.getByTestId('session-g1'));
    fireEvent.click(screen.getByRole('menuitem', { name: /删除/ }));
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    expect(props.onDeleteSession).toHaveBeenCalledWith('general', 'g1');
  });

  it('opens a selected session through onOpenSession instead of re-navigating', () => {
    const props = makeProps();
    props.active = 'general';
    props.agents = [...props.agents, { id: 'general', name: '通用智能体', status: 'idle' }];
    props.sessions = { ...props.sessions, general: [{ id: 'g1', name: '旧会话', state: '', time: '今天' }] };
    props.onOpenSession = vi.fn();
    render(<Shell {...props} />);
    fireEvent.click(screen.getByText('旧会话'));
    expect(props.onOpenSession).toHaveBeenCalledWith('general', 'g1');
    expect(props.onNavigate).not.toHaveBeenCalled();
  });

  it('opens the command palette on an agent surface with Ctrl+K and navigates from it', () => {
    const props = makeProps();
    render(<Shell {...props} />);
    // 普通输入不触发面板。
    fireEvent.keyDown(window, { key: 'k' });
    expect(screen.queryByRole('dialog', { name: '命令面板' })).toBeNull();

    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const palette = screen.getByRole('dialog', { name: '命令面板' });
    const input = within(palette).getByLabelText('搜索命令、智能体或会话标题');
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: '审批' } });
    expect(within(palette).queryByText('会话#2')).toBeNull();
    fireEvent.click(within(palette).getByText('打开审批中心'));
    expect(props.onNavigate).toHaveBeenCalledWith('approvals');
    expect(screen.queryByRole('dialog', { name: '命令面板' })).toBeNull();
  });

  it('searches loaded session titles and opens the session instead of re-navigating', () => {
    const props = makeProps();
    props.onOpenSession = vi.fn();
    render(<Shell {...props} />);
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const input = screen.getByLabelText('搜索命令、智能体或会话标题');
    fireEvent.change(input, { target: { value: '会话#2' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(props.onOpenSession).toHaveBeenCalledWith('contract', 's2');
    expect(props.onNavigate).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: '命令面板' })).toBeNull();
  });

  it('the home command button opens the same palette and Escape returns focus to it', () => {
    const props = makeProps();
    props.active = 'home';
    props.onOpenSession = vi.fn();
    render(
      <Shell {...props}>
        <HomeView
          userName="chen"
          agents={props.agents}
          sessions={props.sessions}
          pendingApprovals={[]}
          onNavigate={props.onNavigate}
          onOpenSession={props.onOpenSession}
        />
      </Shell>,
    );
    const trigger = screen.getByLabelText('搜索或输入命令');
    trigger.focus();
    fireEvent.click(trigger);
    const palette = screen.getByRole('dialog', { name: '命令面板' });
    // 与 Ctrl+K 是同一个面板：命令、智能体、已加载会话标题都在。
    expect(within(palette).getByText('打开审计记录')).toBeTruthy();
    expect(within(palette).getByText('合同审核')).toBeTruthy();
    expect(within(palette).getByText('会话#3')).toBeTruthy();
    expect(document.activeElement).toBe(within(palette).getByLabelText('搜索命令、智能体或会话标题'));

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: '命令面板' })).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('subscribes to window-maximized and reads the initial state only once across re-renders', async () => {
    const off = vi.fn();
    const on = vi.fn(() => off);
    const windowIsMaximized = vi.fn().mockResolvedValue(true);
    // The preload bridge hands out a fresh proxy per `window.sparkii` access, so a
    // render-time read is a new object identity every time — the bug F7 describes.
    const bridge = { on, windowIsMaximized };
    Object.defineProperty(window, 'sparkii', { configurable: true, get: () => ({ ...bridge }) });
    try {
      const { rerender } = render(<Shell {...makeProps()} />);
      await waitFor(() => expect(windowIsMaximized).toHaveBeenCalledTimes(1));
      rerender(<Shell {...makeProps()} />);
      rerender(<Shell {...makeProps()} />);
      expect(on).toHaveBeenCalledTimes(1);
      expect(windowIsMaximized).toHaveBeenCalledTimes(1);
      expect(off).not.toHaveBeenCalled();
    } finally {
      delete (window as any).sparkii;
    }
  });
});
