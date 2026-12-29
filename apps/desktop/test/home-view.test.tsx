import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react';
import { HomeView } from '../src/platform/HomeView.js';
import type { ShellAgent, ShellSession } from '../src/shell/Shell.js';

afterEach(cleanup);

const NOW = new Date('2026-12-01T10:30:00').getTime();
const MIN = 60_000;

const AGENTS: ShellAgent[] = [
  { id: 'bid', name: '标书写作', status: 'idle', surfaceType: 'custom', projectScoped: true },
  { id: 'contract', name: '合同审核', status: 'running', surfaceType: 'workflow' },
  { id: 'general', name: '通用助手', status: 'idle', surfaceType: 'chat' },
];

function session(id: string, patch: Partial<ShellSession> = {}): ShellSession {
  return { id, name: id, state: '', ...patch };
}

const SESSIONS: Record<string, ShellSession[]> = {
  bid: [
    session('b-old', { name: '智慧园区 · 旧', workspacePath: 'C:/w/park', workspaceName: '智慧园区项目', updatedAt: NOW - 4 * 60 * MIN }),
    session('b-new', { name: '智慧园区 · 新', workspacePath: 'C:/w/park', workspaceName: '智慧园区项目', updatedAt: NOW - 20 * MIN }),
  ],
  contract: [session('c1', { name: '供应商框架协议', updatedAt: NOW - 12 * MIN, state: '风险复核' })],
  general: [session('g1', { name: '数据出境合规要求', updatedAt: NOW - 40 * MIN })],
};

const PROPOSALS = [
  { id: 'p1', summary: '允许导出「合同风险报告」', risk: 'high-risk', createdAt: NOW - 30_000 },
  { id: 'p2', summary: '归档旧合同', risk: 'write', createdAt: NOW - 60_000 },
];

function renderHome(overrides: Partial<Parameters<typeof HomeView>[0]> = {}) {
  const onNavigate = vi.fn();
  const onOpenSession = vi.fn();
  const onFocusSessionSearch = vi.fn();
  render(
    <HomeView
      userName="chen"
      agents={AGENTS}
      sessions={SESSIONS}
      pendingApprovals={PROPOSALS}
      now={NOW}
      onNavigate={onNavigate}
      onOpenSession={onOpenSession}
      onFocusSessionSearch={onFocusSessionSearch}
      {...overrides}
    />,
  );
  return { onNavigate, onOpenSession, onFocusSessionSearch };
}

describe('HomeView · 开工工作台', () => {
  it('greets with the real pending count and hands the command entry to the shell', () => {
    const onOpenCommandPalette = vi.fn();
    renderHome({ onOpenCommandPalette });
    expect(screen.getByText('上午好，chen')).toBeTruthy();
    expect(screen.getByText(/12月1日，星期二/)).toBeTruthy();
    // 2 条审批，没有排队任务
    expect(screen.getByText(/今天有 2 项待你处理/)).toBeTruthy();
    expect(screen.getByText('Ctrl K')).toBeTruthy();

    // 面板本体在 Shell：首页只负责请求打开同一个面板，不再自己挂监听。
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    expect(screen.queryByLabelText('命令面板')).toBeNull();
    fireEvent.click(screen.getByLabelText('搜索或输入命令'));
    expect(onOpenCommandPalette).toHaveBeenCalledTimes(1);
    expect(screen.queryByLabelText('命令面板')).toBeNull();
  });

  it('resumes the latest recoverable work with its owning agent', () => {
    const { onOpenSession } = renderHome();
    const card = screen.getByLabelText('继续上次工作');
    expect(within(card).getByText('继续上次工作')).toBeTruthy();
    // 合同审核那条 12 分钟前，比标书（20 分钟前）更新
    expect(within(card).getByText('供应商框架协议')).toBeTruthy();
    expect(within(card).getByText('合同审核')).toBeTruthy();
    expect(within(card).getByText(/上次停在「风险复核」/)).toBeTruthy();
    fireEvent.click(within(card).getByText('继续 →'));
    expect(onOpenSession).toHaveBeenCalledWith('contract', 'c1');
  });

  it('never invents a last position when the platform has none', () => {
    renderHome({ sessions: { general: [session('g1', { name: '数据出境合规要求', updatedAt: NOW - MIN })] } });
    const card = screen.getByLabelText('继续上次工作');
    expect(within(card).queryByText(/上次停在/)).toBeNull();
  });

  it('shows skeletons, not empty states, while the session directory is still loading', () => {
    renderHome({ sessions: {}, sessionsLoaded: false });
    expect(screen.getAllByLabelText('正在加载会话')).toHaveLength(2);
    expect(screen.queryByText('还没有会话')).toBeNull();
    expect(screen.queryByText(/还没有可恢复的会话/)).toBeNull();
    expect(screen.queryByText('开始第一项工作')).toBeNull();
  });

  it('switches to the real empty states once the directory has loaded', () => {
    renderHome({ sessions: {}, sessionsLoaded: true });
    expect(screen.queryByLabelText('正在加载会话')).toBeNull();
    expect(screen.getByText('还没有会话')).toBeTruthy();
    expect(screen.getByText(/还没有可恢复的会话/)).toBeTruthy();
  });

  it('degrades to "start the first work" when nothing is recoverable', () => {
    const { onNavigate } = renderHome({
      sessions: { contract: [session('c1', { name: '旧合同', archived: true, updatedAt: NOW })] },
      pendingApprovals: [],
    });
    const card = screen.getByLabelText('继续上次工作');
    expect(within(card).getByText('开始第一项工作')).toBeTruthy();
    expect(screen.getByText('没有待你处理的事项')).toBeTruthy();
    fireEvent.click(within(card).getByText('标书写作'));
    expect(onNavigate).toHaveBeenCalledWith('bid');
  });

  it('shows a single pending entry that opens the approval drawer, not a second countdown list', async () => {
    const onOpenApprovals = vi.fn();
    renderHome({ pendingApprovals: PROPOSALS, onOpenApprovals });
    expect(screen.getByRole('button', { name: /待你处理/ }).textContent).toContain('待你处理');
    expect(document.querySelector('.home-countdown')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /待你处理/ }));
    expect(onOpenApprovals).toHaveBeenCalledTimes(1);
  });

  it('shows queued work separately from the pending entry', () => {
    renderHome({
      runtimePool: {
        active: 0,
        queued: 1,
        maxAgents: 4,
        sessions: [],
        queue: [{ queueId: 'q1', profileId: 'bid', profileName: '标书写作', label: '政务云迁移', position: 1 }],
      },
    });
    const pending = screen.getByLabelText('待你处理');
    expect(within(pending).getByText('政务云迁移')).toBeTruthy();
    expect(within(pending).getByText('第 1 位')).toBeTruthy();
    expect(within(pending).getByText('待你处理 3 项')).toBeTruthy();
  });

  it('groups agents by surfaceType and never shows a fake summary', () => {
    const { onNavigate } = renderHome({ sessions: {} });
    const agents = screen.getByLabelText('智能体');
    expect(within(agents).getByText('平台工作面')).toBeTruthy();
    expect(within(agents).getByText('对话工作面')).toBeTruthy();
    expect(within(agents).getByText('合同审核')).toBeTruthy();
    expect(within(agents).getByText('通用助手')).toBeTruthy();
    // 没有会话就没有摘要行，状态仍然真实
    expect(within(agents).queryByText(/个任务运行中/)).toBeTruthy();
    expect(within(agents).getAllByText('空闲').length).toBe(2);
    fireEvent.click(within(agents).getByLabelText('在合同审核开始新工作'));
    expect(onNavigate).toHaveBeenCalledWith('contract');
  });

  it('lists recent work with the owning agent and hands "查看全部" to the rail search', () => {
    const sessions: Record<string, ShellSession[]> = {
      contract: Array.from({ length: 5 }, (_, i) => session(`c${i}`, { name: `合同 ${i}`, updatedAt: NOW - (i + 2) * MIN })),
      general: [session('g1', { name: '数据出境合规要求', updatedAt: NOW - 30_000 })],
    };
    const { onFocusSessionSearch, onOpenSession } = renderHome({ sessions });
    const recent = screen.getByLabelText('最近会话');
    const rows = within(recent).getAllByRole('button').filter((el) => el.className.includes('home-recent-row'));
    expect(rows).toHaveLength(5);
    expect(within(rows[0]!).getByText('数据出境合规要求')).toBeTruthy();
    // 每行都显示归属智能体
    expect(within(rows[0]!).getByText('通用助手')).toBeTruthy();
    expect(within(rows[1]!).getByText('合同审核')).toBeTruthy();
    fireEvent.click(within(recent).getByText('查看全部 →'));
    expect(onFocusSessionSearch).toHaveBeenCalled();
    fireEvent.click(rows[0]!);
    expect(onOpenSession).toHaveBeenCalledWith('general', 'g1');
  });

  it('hides "查看全部" when there is nothing more to show', () => {
    renderHome();
    expect(screen.queryByText('查看全部 →')).toBeNull();
  });

  it('starts new work by picking an agent from the header menu', () => {
    const { onNavigate } = renderHome();
    fireEvent.click(screen.getByText('＋ 新建工作'));
    const menu = screen.getByLabelText('新建工作');
    fireEvent.click(within(menu).getByText('标书写作'));
    expect(onNavigate).toHaveBeenCalledWith('bid');
  });

  it('searches commands, agents and loaded session titles only in the shell palette', () => {
    // 搜索本身已上提到 Shell，这里只确认首页不再自带第二份面板。
    renderHome();
    expect(screen.queryByRole('dialog', { name: '命令面板' })).toBeNull();
    expect(screen.queryByPlaceholderText('搜索命令、智能体或会话标题…')).toBeNull();
  });
});

describe('HomeView · 新建工作浮层可访问性', () => {
  it('opens the popover as a modal dialog, focuses the first item, traps Tab, closes on Esc and returns focus', () => {
    renderHome();
    const trigger = screen.getByRole('button', { name: '＋ 新建工作' });
    trigger.focus();
    fireEvent.click(trigger);

    const menu = screen.getByRole('dialog', { name: '新建工作' });
    expect(menu.getAttribute('aria-modal')).toBe('true');
    const first = within(menu).getByRole('button', { name: /标书写作/ });
    const last = within(menu).getByRole('button', { name: /通用助手/ });
    expect(document.activeElement).toBe(first);

    last.focus();
    fireEvent.keyDown(last, { key: 'Tab' });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(last);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: '新建工作' })).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('closes on outside pointerdown, ignores inside pointerdown, and returns focus to the trigger', () => {
    renderHome();
    const trigger = screen.getByRole('button', { name: '＋ 新建工作' });
    trigger.focus();
    fireEvent.click(trigger);
    const menu = screen.getByRole('dialog', { name: '新建工作' });
    const first = within(menu).getByRole('button', { name: /标书写作/ });

    fireEvent.pointerDown(first);
    expect(screen.getByRole('dialog', { name: '新建工作' })).toBeTruthy();

    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('dialog', { name: '新建工作' })).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('closes after choosing an agent and navigates', () => {
    const { onNavigate } = renderHome();
    fireEvent.click(screen.getByRole('button', { name: '＋ 新建工作' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: '新建工作' })).getByRole('button', { name: /合同审核/ }));
    expect(onNavigate).toHaveBeenCalledWith('contract');
    expect(screen.queryByRole('dialog', { name: '新建工作' })).toBeNull();
  });

  it('does not steal focus on first mount while the popover is closed', () => {
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    outside.focus();
    renderHome();
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });
});
