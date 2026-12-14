import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor, cleanup, within } from '@testing-library/react';
import { App, sessionDisplayName, orderSessions, mapRuntimePool } from '../src/App.js';

afterEach(cleanup);

describe('sessionDisplayName', () => {
  it('prefers the Pi session name, then the first message summary', () => {
    expect(sessionDisplayName({ title: 'PRD 标题', firstMessage: 'x', updatedAt: 1 })).toBe('PRD 标题');
    expect(sessionDisplayName({ firstMessage: '帮我写一个合同审核流程' })).toBe('帮我写一个合同审核流程'.slice(0, 20));
    expect(sessionDisplayName({ firstMessage: 'a'.repeat(30) })).toBe('a'.repeat(20));
    expect(sessionDisplayName({ title: '很长的标题'.repeat(5), firstMessage: 'x' })).toBe('很长的标题'.repeat(5));
  });

  it('never shows the empty-session placeholder, an id, or a bare timestamp as the title', () => {
    const updatedAt = new Date(2026, 7, 26, 10, 30).getTime();
    expect(sessionDisplayName({ firstMessage: '(no messages)', updatedAt })).toBe('新会话 · 08/26');
    expect(sessionDisplayName({ empty: true, firstMessage: '残留文本', updatedAt })).toBe('新会话 · 08/26');
    expect(sessionDisplayName({ firstMessage: '(no messages)' })).toBe('新会话');
    expect(sessionDisplayName({})).toBe('新会话');
  });

  it('keeps the project name as the title of an empty project session', () => {
    expect(sessionDisplayName({ title: '智慧园区投标文件', firstMessage: '(no messages)', empty: true }))
      .toBe('智慧园区投标文件');
  });
});

describe('mapRuntimePool', () => {
  it('does not use session or queue ids as the display label', () => {
    const mapped = mapRuntimePool({
      maxAgents: 4,
      active: 1,
      queued: 1,
      slots: [{ sessionId: '01a06da9-ff37-7fe6-b320-2bda26cb3188', profileId: 'contract-review', profileName: '合同审核智能体', status: 'streaming' }],
      queue: [{ queueId: 'q1', profileId: 'general', profileName: '通用智能体', position: 1 }],
    }, []);
    expect(mapped.sessions[0].label).toBe('新会话');
    expect(mapped.queue[0].label).toBe('新会话');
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
    getLocalSubject: vi.fn().mockResolvedValue({ userId: 'admin', roles: ['admin', 'reviewer'] }),
    getProfile: vi.fn().mockResolvedValue({ pages: {} }),
    listPendingApprovals: vi.fn().mockResolvedValue([]),
    listErrors: vi.fn().mockResolvedValue([]),
    appendError: vi.fn().mockResolvedValue({ id: 'e', message: '', source: '', createdAt: 0, read: false }),
    clearError: vi.fn().mockResolvedValue({ ok: true }),
    clearErrors: vi.fn().mockResolvedValue({ ok: true }),
    markAllErrorsRead: vi.fn().mockResolvedValue({ ok: true }),
    listAgents: vi.fn().mockResolvedValue([
      { id: 'general', name: '通用智能体', surfaceType: 'chat' },
      { id: 'contract-review', name: '合同审核智能体', surfaceType: 'workflow' },
    ]),
    chooseDocument: vi.fn().mockResolvedValue({}),
    readDocumentBytes: vi.fn().mockResolvedValue({ error: 'denied' }),
    workspaceRead: vi.fn().mockResolvedValue({ ok: false }),
    listChatSessions: vi.fn().mockResolvedValue([{ id: 'g1', profileId: 'general', title: '会话 08-25 17:10', workspaceKind: 'auto', workspacePath: 'C:/ws/SparkiiXyZ9202608251710', model: null, piSessionFile: null, createdAt: 0, updatedAt: 0 }]),
    getChatSession: vi.fn().mockResolvedValue({ workspacePath: 'C:/ws/SparkiiXyZ9202608251710', workspaceKind: 'auto' }),
    openChatSession: vi.fn().mockResolvedValue({ entries: [], streamingMessage: null, streaming: false }),
    getChatState: vi.fn().mockResolvedValue({ streaming: false, steering: [], followUp: [] }),
    getPermissionModeState: vi.fn().mockResolvedValue({ mode: 'ask', allowedModes: ['ask', 'auto_review'], taskActive: false, hostShellAvailable: true, reviewerAvailable: true, limitations: [] }),
    setChatPermissionMode: vi.fn(async (_id: string, mode: string) => ({ ok: true, mode })),
    getSettings: vi.fn().mockResolvedValue({ chatDetailLevel: 'standard' }),
    getModelOptions: vi.fn().mockResolvedValue({ defaultModel: 'deepseek-v4-flash', models: ['deepseek-v4-flash'], provider: 'deepseek' }),
    allocateAutoWorkspace: vi.fn().mockResolvedValue({ workspacePath: 'C:/ws' }),
    chooseWorkspace: vi.fn().mockResolvedValue({}),
    promptSession: vi.fn().mockResolvedValue({ ok: true, sessionId: 'g1', behavior: 'prompt' }),
    abortChat: vi.fn().mockResolvedValue({ ok: true, cleared: { steering: [], followUp: [] } }),
    queueMutate: vi.fn().mockResolvedValue({ ok: true, steering: [], followUp: [] }),
    setChatTitle: vi.fn(async (sessionId: string, title: string) => {
      channels['chat-event']?.({ type: 'session_title', sessionId, title });
      return { ok: true };
    }),
    completeText: vi.fn().mockResolvedValue({ ok: false }),
    deleteChatSession: vi.fn().mockResolvedValue({ ok: true }),
    decideApproval: vi.fn(),
    queryAudit: vi.fn().mockResolvedValue([]),
  };
  (window as any).sparkii = api;
  return { api, channels };
}

describe('App general agent', () => {
  it('derives one project row per workspace for projectScoped agents only', async () => {
    const { api } = makeApi();
    api.listAgents.mockResolvedValue([
      { id: 'general', name: '通用智能体', surfaceType: 'chat' },
      { id: 'bid-writing', name: '标书写作智能体', surfaceType: 'custom', projectScoped: true },
    ]);
    api.listChatSessions.mockResolvedValue([
      { id: 'p1', profileId: 'bid-writing', firstMessage: '(no messages)', workspacePath: 'C:/ws/A', updatedAt: 100 },
      { id: 'p2', profileId: 'bid-writing', firstMessage: '(no messages)', workspacePath: 'C:/ws/A', updatedAt: 200 },
    ]);
    api.workspaceRead.mockResolvedValue({ ok: true, content: JSON.stringify({ name: '智慧园区标书' }) });
    render(<App />);
    await waitFor(() => expect(screen.getAllByText('智慧园区标书').length).toBeGreaterThan(0));
    expect(api.workspaceRead).toHaveBeenCalledWith({ sessionId: expect.any(String), path: 'project.json' });
    const rail = within(document.querySelector('.ui-rail-sessions') as HTMLElement);
    expect(rail.queryByText('(no messages)')).toBeNull();
    expect(rail.getAllByText('智慧园区标书')).toHaveLength(1);
    expect(document.querySelectorAll('.ui-session-group')).toHaveLength(1);
  });

  it('keeps the 「标书写作」 group head and nests the project rows under it', async () => {
    const { api } = makeApi();
    api.listAgents.mockResolvedValue([
      { id: 'bid-writing', name: '标书写作智能体', surfaceType: 'custom', projectScoped: true },
    ]);
    api.listChatSessions.mockResolvedValue([
      { id: 'p1', profileId: 'bid-writing', firstMessage: '(no messages)', workspacePath: 'C:/ws/A', updatedAt: 100 },
      { id: 'p2', profileId: 'bid-writing', firstMessage: '(no messages)', workspacePath: 'C:/ws/A', updatedAt: 200 },
      { id: 'p3', profileId: 'bid-writing', firstMessage: '(no messages)', workspacePath: 'C:/ws/B', updatedAt: 50 },
    ]);
    api.workspaceRead.mockImplementation(async ({ sessionId }: { sessionId: string }) => ({
      ok: true,
      content: JSON.stringify({ name: sessionId === 'p3' ? '地铁机电标书' : '智慧园区标书' }),
    }));
    render(<App />);
    await waitFor(() => expect(screen.getAllByText('智慧园区标书').length).toBeGreaterThan(0));

    // 分组头就是智能体本身：有 AgentGlyph + 名字，可收起（一行项目名不算分类）。
    const group = document.querySelector('.ui-session-group') as HTMLElement;
    expect(document.querySelectorAll('.ui-session-group')).toHaveLength(1);
    const head = group.querySelector('.ui-session-group-head') as HTMLElement;
    expect(head).toBeTruthy();
    expect(head.textContent).toContain('标书写作智能体');
    expect(head.querySelector('.ui-agent-glyph')).toBeTruthy();

    // 项目行在分组头下面：一个项目一行（p2 是 A 工作区最新的一条），仍不可拖拽。
    const rows = [...group.querySelectorAll('.ui-session-row')] as HTMLElement[];
    expect(rows.map((row) => row.dataset.testid)).toEqual(['session-p2', 'session-p3']);
    expect(rows[0].textContent).toContain('智慧园区标书');
    expect(rows[1].textContent).toContain('地铁机电标书');
    expect(rows.every((row) => row.getAttribute('draggable') === 'false')).toBe(true);

    // 收起分组头 → 项目行跟着藏起来（和别的智能体一样可收起）。
    fireEvent.click(head);
    expect(group.querySelectorAll('.ui-session-row')).toHaveLength(0);
    fireEvent.click(group.querySelector('.ui-session-group-head') as HTMLElement);
    expect(group.querySelectorAll('.ui-session-row')).toHaveLength(2);
  });

  it('shows the project name in both sidebar and right column after a no-message restart', async () => {
    const { api } = makeApi();
    api.listAgents.mockResolvedValue([
      { id: 'bid-writing', name: '标书写作智能体', surfaceType: 'custom', projectScoped: true },
    ]);
    // Main process already applied the fenced project.json.name fallback.
    api.listChatSessions.mockResolvedValue([
      { id: 'p1', profileId: 'bid-writing', title: '智慧园区投标文件', firstMessage: '(no messages)', workspacePath: 'C:/ws/A', updatedAt: 1 },
    ]);
    api.workspaceRead.mockImplementation(async ({ path }: { path: string }) => path === 'project.json'
      ? {
        ok: true,
        content: JSON.stringify({
          id: 'bid-p1', name: '智慧园区投标文件', status: 'drafting', workspacePath: 'C:/ws/A',
          knowledgeBases: [], chapters: [], version: 1, createdAt: 1, updatedAt: 1,
        }),
      }
      : { ok: false });
    render(<App />);
    await waitFor(() => expect(screen.getByTestId('session-p1')).toBeTruthy());
    expect(screen.getByTestId('session-p1').textContent).toContain('智慧园区投标文件');
    fireEvent.click(screen.getByTestId('session-p1'));
    await waitFor(() => expect(screen.getByTestId('chat-title').textContent).toBe('智慧园区投标文件'));
  });

  it('refreshes the sidebar row from the empty placeholder to the first user message', async () => {
    const { api, channels } = makeApi();
    // 招标雷达这类 custom 但非 projectScoped 的智能体：会话先创建（还没有消息），
    // 聊完之后侧栏那一行必须从 `(no messages)` 变成首条消息摘要。
    const sessionId = '01a23003-7d2f-7c4b-9f0e-123456789abc';
    const firstMessage = '帮我找智慧园区的招标公告，并对比去年的中标情况';
    api.listAgents.mockResolvedValue([
      { id: 'tender-radar', name: '招标雷达', surfaceType: 'custom' },
    ]);
    let persisted = false;
    api.listChatSessions.mockImplementation(async () => (persisted
      ? [{ id: sessionId, profileId: 'tender-radar', firstMessage, empty: false, workspacePath: 'C:/ws/r1', updatedAt: 200 }]
      : [{ id: sessionId, profileId: 'tender-radar', firstMessage: '(no messages)', empty: true, workspacePath: 'C:/ws/r1', updatedAt: 100 }]));

    render(<App />);
    await waitFor(() => expect(screen.getByTestId(`session-${sessionId}`)).toBeTruthy());
    const rail = within(document.querySelector('.ui-rail-sessions') as HTMLElement);
    // 空会话：既不露占位符，也不把内部 id / UUID 片段当标题。
    expect(rail.queryByText('(no messages)')).toBeNull();
    expect(rail.queryByText(/01a23003/)).toBeNull();
    expect(rail.getByText(/^新会话/)).toBeTruthy();

    // 用户发出第一条消息：主进程已把它写进 Pi jsonl，侧栏只收到一个 chat-event。
    persisted = true;
    act(() => channels['chat-event']({
      sessionId,
      type: 'message_start',
      message: { role: 'user', content: [{ type: 'text', text: firstMessage }] },
    }));

    await waitFor(() => expect(screen.getByTestId(`session-${sessionId}`).textContent)
      .toContain(firstMessage.slice(0, 20)));
    expect(rail.queryByText('(no messages)')).toBeNull();
    expect(rail.queryByText(/01a23003/)).toBeNull();
  });

  it('lists agents, creates a session, and streams a reply', async () => {
    const { api, channels } = makeApi();
    render(<App />);
    await screen.findByTestId('home-greeting');
    fireEvent.click(screen.getByTestId('agent-card-general'));
    const input = await screen.findByTestId('composer-input');
    fireEvent.change(input, { target: { value: '你好' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(api.promptSession).toHaveBeenCalledWith(null, '你好', undefined, undefined, expect.any(Object)));
    await waitFor(() => expect(api.openChatSession).toHaveBeenCalledWith('g1'));
    act(() => channels['chat-event']({ sessionId: 'g1', type: 'message_start', message: { role: 'assistant', content: [] } }));
    act(() => channels['chat-event']({ sessionId: 'g1', type: 'message_update', message: { role: 'assistant', content: [{ type: 'text', text: '在的' }] } }));
    expect(screen.getByText(/在的/)).toBeTruthy();
  });

  it('clicking the general agent in the nav opens a new conversation', async () => {
    makeApi();
    render(<App />);
    await screen.findByTestId('home-greeting');

    fireEvent.click(screen.getByTestId('agent-nav-general'));
    await screen.findByTestId('composer-input');
    await screen.findByTestId('composer-input');
  });

  it('shows an error when the first draft prompt fails', async () => {
    const { api } = makeApi();
    api.promptSession.mockRejectedValueOnce(new Error('session create failed'));
    render(<App />);
    await screen.findByTestId('home-greeting');

    fireEvent.click(screen.getByTestId('agent-card-general'));
    const input = await screen.findByTestId('composer-input');
    fireEvent.change(input, { target: { value: '你好' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect((await screen.findByRole('alert')).textContent).toContain('session create failed');
  });

  it('deletes the active session and returns to empty state', async () => {
    const { api, channels } = makeApi();
    render(<App />);
    await screen.findByTestId('home-greeting');
    fireEvent.click(screen.getByTestId('agent-card-general'));
    const input = await screen.findByTestId('composer-input');
    fireEvent.change(input, { target: { value: '你好' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(api.promptSession).toHaveBeenCalled());
    await waitFor(() => expect(api.openChatSession).toHaveBeenCalledWith('g1'));
    act(() => channels['chat-event']({ sessionId: 'g1', type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: '你好' }] } }));
    await waitFor(() => expect(screen.getByTestId('session-g1')).toBeTruthy());
    fireEvent.contextMenu(await screen.findByTestId('session-g1'));
    fireEvent.click(screen.getByRole('menuitem', { name: /删除/ }));
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(api.deleteChatSession).toHaveBeenCalledWith('g1'));
    await screen.findByTestId('composer-input');
  });

  it('opens a selected session from the chat history list', async () => {
    const { api } = makeApi();
    api.listChatSessions.mockResolvedValue([
      { id: 'g1', profileId: 'general', title: '旧会话', workspaceKind: 'auto', workspacePath: 'C:/ws/old', model: null, piSessionFile: null, createdAt: 0, updatedAt: 1 },
      { id: 'g2', profileId: 'general', title: '另一个会话', workspaceKind: 'auto', workspacePath: 'C:/ws/new', model: null, piSessionFile: null, createdAt: 0, updatedAt: 2 },
    ]);
    api.openChatSession.mockImplementation(async (sessionId: string) => ({
      entries: sessionId === 'g1'
        ? [{ type: 'message', id: 'm1', message: { role: 'user', content: [{ type: 'text', text: '历史消息' }] } }]
        : [],
      streamingMessage: null,
      streaming: false,
    }));

    render(<App />);
    await screen.findByTestId('home-greeting');
    fireEvent.click(screen.getByTestId('agent-card-general'));
    await screen.findByTestId('composer-input');
    fireEvent.click(await screen.findByTestId('session-g1'));

    await waitFor(() => expect(api.openChatSession).toHaveBeenCalledWith('g1'));
    expect(await screen.findByText('历史消息')).toBeTruthy();
    expect(screen.getByTestId('session-g1').className).toMatch(/current/);
    expect(screen.getByTestId('session-g2').className).not.toMatch(/current/);
  });

  it('reloads a history session after leaving to home', async () => {
    const { api, channels } = makeApi();
    let opened = 0;
    api.openChatSession.mockImplementation(async () => {
      opened += 1;
      return opened === 1
        ? { entries: [], streamingMessage: null, streaming: false }
        : {
            entries: [{ type: 'message', id: 'm1', message: { role: 'assistant', content: [{ type: 'text', text: '在的' }] } }],
            streamingMessage: null,
            streaming: false,
          };
    });
    render(<App />);
    await screen.findByTestId('home-greeting');
    fireEvent.click(screen.getByTestId('agent-card-general'));
    const input = await screen.findByTestId('composer-input');
    fireEvent.change(input, { target: { value: '你好' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(api.promptSession).toHaveBeenCalledWith(null, '你好', undefined, undefined, expect.any(Object)));
    await waitFor(() => expect(api.openChatSession).toHaveBeenCalledWith('g1'));
    act(() => channels['chat-event']({ sessionId: 'g1', type: 'message_start', message: { role: 'assistant', content: [] } }));
    act(() => channels['chat-event']({ sessionId: 'g1', type: 'message_update', message: { role: 'assistant', content: [{ type: 'text', text: '在的' }] } }));
    expect(screen.getByText(/在的/)).toBeTruthy();

    fireEvent.click(screen.getByText('Sparkii'));
    expect(screen.getByTestId('session-g1').className).not.toMatch(/current/);
    expect(screen.getByTestId('home-greeting')).toBeTruthy();
    const opensBeforeReturn = api.openChatSession.mock.calls.length;
    fireEvent.click(await screen.findByTestId('session-g1'));
    await waitFor(() => expect(api.openChatSession.mock.calls.length).toBeGreaterThan(opensBeforeReturn));
    expect(await screen.findByText(/在的/)).toBeTruthy();
    expect(screen.getByTestId('session-g1').className).toMatch(/current/);
  });

  it('keeps a brand-new session visible even before the backend persists it', async () => {
    const { api, channels } = makeApi();
    api.listChatSessions.mockResolvedValue([]);
    render(<App />);
    await screen.findByTestId('home-greeting');
    fireEvent.click(screen.getByTestId('agent-card-general'));
    const input = await screen.findByTestId('composer-input');
    fireEvent.change(input, { target: { value: '你好' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(api.promptSession).toHaveBeenCalled());
    await waitFor(() => expect(api.openChatSession).toHaveBeenCalledWith('g1'));
    act(() => channels['chat-event']({ type: 'session_title', sessionId: 'g1', title: '你好' }));
    expect(screen.getByTestId('session-g1')).toBeTruthy();
    expect(screen.getAllByText('你好').length).toBeGreaterThan(0);
  });

  it('lets the general agent publish a placeholder title onto the sidebar', async () => {
    const { api, channels } = makeApi();
    api.listChatSessions.mockResolvedValue([]);
    render(<App />);
    await screen.findByTestId('home-greeting');
    fireEvent.click(screen.getByTestId('agent-card-general'));
    const input = await screen.findByTestId('composer-input');
    fireEvent.change(input, { target: { value: '你好' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(api.openChatSession).toHaveBeenCalledWith('g1'));
    act(() => channels['chat-event']({ sessionId: 'g1', type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: '你好' }] } }));
    await waitFor(() => expect(api.setChatTitle).toHaveBeenCalledWith('g1', '你好', 'agent'));
    expect(await screen.findByTestId('session-g1')).toBeTruthy();
    expect(screen.getAllByText('你好').length).toBeGreaterThan(0);
  });

  it('does not insert a sidebar row from openSession alone', async () => {
    const { api } = makeApi();
    api.listChatSessions.mockResolvedValue([]);
    api.setChatTitle = vi.fn().mockResolvedValue({ ok: true });
    render(<App />);
    await screen.findByTestId('home-greeting');
    fireEvent.click(screen.getByTestId('agent-card-general'));
    const input = await screen.findByTestId('composer-input');
    fireEvent.change(input, { target: { value: '你好' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(api.openChatSession).toHaveBeenCalledWith('g1'));
    await waitFor(() => expect(api.setChatTitle).toHaveBeenCalledWith('g1', '你好', 'agent'));
    expect(screen.queryByTestId('session-g1')).toBeNull();
  });

  it('inserts a sidebar row when session_title arrives for the bound session', async () => {
    const { api, channels } = makeApi();
    api.listChatSessions.mockResolvedValue([]);
    render(<App />);
    await screen.findByTestId('home-greeting');
    fireEvent.click(screen.getByTestId('agent-card-general'));
    const input = await screen.findByTestId('composer-input');
    fireEvent.change(input, { target: { value: '你好' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(api.openChatSession).toHaveBeenCalledWith('g1'));
    act(() => channels['chat-event']({ type: 'session_title', sessionId: 'g1', title: '占位名' }));
    expect(await screen.findByTestId('session-g1')).toBeTruthy();
    expect(screen.getAllByText('占位名').length).toBeGreaterThan(0);
    expect(screen.getByTestId('session-g1').className).toMatch(/current/);
  });

  it('inserts a titled session on home without highlighting it', async () => {
    const { api, channels } = makeApi();
    api.listChatSessions.mockResolvedValue([]);
    render(<App />);
    await screen.findByTestId('home-greeting');
    fireEvent.click(screen.getByTestId('agent-card-general'));
    const input = await screen.findByTestId('composer-input');
    fireEvent.change(input, { target: { value: '你好' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(api.openChatSession).toHaveBeenCalledWith('g1'));
    fireEvent.click(screen.getByText('Sparkii'));
    act(() => channels['chat-event']({ type: 'session_title', sessionId: 'g1', title: '占位名' }));
    expect(await screen.findByTestId('session-g1')).toBeTruthy();
    expect(screen.getByTestId('session-g1').className).not.toMatch(/current/);
  });

  it('publishes a placeholder after leaving before promptSession returns', async () => {
    const { api } = makeApi();
    api.listChatSessions.mockResolvedValue([
      { id: 'old', profileId: 'general', title: '旧会话', workspaceKind: 'auto', workspacePath: 'C:/ws/x', model: null, piSessionFile: null, createdAt: 0, updatedAt: 1 },
    ]);
    let finish!: (value: { ok: boolean; sessionId: string }) => void;
    api.promptSession.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    render(<App />);
    await screen.findByTestId('home-greeting');
    fireEvent.click(screen.getByTestId('agent-card-general'));
    const input = await screen.findByTestId('composer-input');
    fireEvent.change(input, { target: { value: '新开的一句' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(api.promptSession).toHaveBeenCalled());
    fireEvent.click(await screen.findByText('旧会话'));
    await waitFor(() => expect(api.openChatSession).toHaveBeenCalledWith('old'));
    await act(async () => { finish({ ok: true, sessionId: 'g-new' }); });
    await waitFor(() => expect(api.setChatTitle).toHaveBeenCalledWith('g-new', '新开的一句', 'agent'));
    expect(await screen.findByTestId('session-g-new')).toBeTruthy();
    expect(screen.getByTestId('session-g-new').className).not.toMatch(/current/);
    expect(screen.getByTestId('session-old').className).toMatch(/current/);
  });

  it('does not inherit the previous session placeholder title when opening a new empty session', async () => {
    const { api, channels } = makeApi();
    api.listChatSessions.mockResolvedValue([
      { id: 'old', profileId: 'general', title: '旧会话', workspaceKind: 'auto', workspacePath: 'C:/ws/old', model: null, piSessionFile: null, createdAt: 0, updatedAt: 1 },
    ]);
    let finishNew!: (value: any) => void;
    api.openChatSession.mockImplementation((sessionId: string) => sessionId === 'old'
      ? Promise.resolve({
          entries: [{ type: 'message', id: 'm1', message: { role: 'user', content: [{ type: 'text', text: '上一句问题' }] } }],
          streamingMessage: null,
          streaming: false,
        })
      : new Promise((resolve) => { finishNew = resolve; }));

    render(<App />);
    await screen.findByTestId('home-greeting');
    fireEvent.click(screen.getByTestId('agent-card-general'));
    fireEvent.click(await screen.findByText('旧会话'));
    await waitFor(() => expect(api.openChatSession).toHaveBeenCalledWith('old'));
    expect(await screen.findByText('上一句问题')).toBeTruthy();
    api.setChatTitle.mockClear();

    // 旁路 openAgentWithContext 新建空会话：新快照还在路上，旧 entries 不能套到新 sessionId 上。
    act(() => channels['agent-context-opened']({ ok: true, agentId: 'general', sessionId: 'new-empty' }));
    await waitFor(() => expect(api.openChatSession).toHaveBeenCalledWith('new-empty'));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(api.setChatTitle).not.toHaveBeenCalledWith('new-empty', '上一句问题', 'agent');

    await act(async () => { finishNew({ entries: [], streamingMessage: null, streaming: false }); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(api.setChatTitle).not.toHaveBeenCalledWith('new-empty', '上一句问题', 'agent');

    // 新会话的首条消息才生成它自己的占位标题。
    act(() => channels['chat-event']({
      sessionId: 'new-empty',
      type: 'message_start',
      message: { role: 'user', content: [{ type: 'text', text: '新会话首句' }] },
    }));
    await waitFor(() => expect(api.setChatTitle).toHaveBeenCalledWith('new-empty', '新会话首句', 'agent'));
  });

  it('renames a session and updates the history list immediately', async () => {
    const { api } = makeApi();
    api.listChatSessions.mockResolvedValue([{ id: 'g1', profileId: 'general', title: '旧标题', workspaceKind: 'auto', workspacePath: 'C:/ws/x', model: null, piSessionFile: null, createdAt: 0, updatedAt: 1 }]);
    render(<App />);
    await screen.findByTestId('home-greeting');
    fireEvent.click(screen.getByTestId('agent-card-general'));
    await screen.findByTestId('composer-input');
    fireEvent.click(await screen.findByText('旧标题'));
    await waitFor(() => expect(api.openChatSession).toHaveBeenCalledWith('g1'));
    fireEvent.contextMenu(screen.getByTestId('session-g1'));
    fireEvent.click(screen.getByRole('menuitem', { name: /重命名/ }));
    const input = screen.getByDisplayValue('旧标题');
    fireEvent.change(input, { target: { value: '新标题' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(api.setChatTitle).toHaveBeenCalledWith('g1', '新标题', 'user'));
    // 后端仍返回旧标题，但左侧历史应立即显示新标题
    expect(screen.getAllByText('新标题').length).toBeGreaterThan(0);
  });

  it('keeps the generated session title after a refresh', async () => {
    const { api, channels } = makeApi();
    let persisted = false;
    api.listChatSessions.mockImplementation(async () =>
      persisted
        ? [{ id: 'g1', profileId: 'general', title: '优胜美地山谷全景赏析', firstMessage: '你好', updatedAt: 1 }]
        : [],
    );
    render(<App />);
    await screen.findByTestId('home-greeting');
    fireEvent.click(screen.getByTestId('agent-card-general'));
    const input = await screen.findByTestId('composer-input');
    fireEvent.change(input, { target: { value: '你好' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(api.promptSession).toHaveBeenCalled());
    await waitFor(() => expect(api.openChatSession).toHaveBeenCalledWith('g1'));

    persisted = true;
    act(() => channels['chat-event']({ type: 'session_title', sessionId: 'g1', title: '优胜美地山谷全景赏析' }));
    expect((await screen.findAllByText('优胜美地山谷全景赏析')).length).toBeGreaterThan(0);

    fireEvent.click(screen.getByTestId('agent-nav-general'));
    await waitFor(() => expect(screen.getByTestId('session-g1').textContent).toContain('优胜美地山谷全景赏析'));
  });

  it('resets the chat title to 新对话 on the first new-session click after opening history', async () => {
    const { api } = makeApi();
    const history = [
      { id: 'g1', profileId: 'general', title: '历史绘画标题', workspaceKind: 'auto', workspacePath: 'C:/ws/old', model: null, piSessionFile: null, createdAt: 0, updatedAt: 1 },
    ];
    api.listChatSessions.mockResolvedValue(history);
    api.openChatSession.mockResolvedValue({
      entries: [{ type: 'message', id: 'm1', message: { role: 'user', content: [{ type: 'text', text: '历史消息' }] } }],
      streamingMessage: null,
      streaming: false,
    });

    render(<App />);
    await screen.findByTestId('home-greeting');
    fireEvent.click(screen.getByTestId('agent-card-general'));
    await screen.findByTestId('composer-input');
    fireEvent.click(await screen.findByText('历史绘画标题'));
    await waitFor(() => expect(api.openChatSession).toHaveBeenCalledWith('g1'));
    expect((await screen.findByTestId('chat-title')).textContent).toBe('历史绘画标题');

    const callsBefore = api.listChatSessions.mock.calls.length;
    fireEvent.click(screen.getByTestId('agent-nav-general'));
    await waitFor(() => expect(api.listChatSessions.mock.calls.length).toBeGreaterThan(callsBefore));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId('chat-title').textContent).toBe('新对话');
    expect(screen.getByTestId('session-g1').textContent).toContain('历史绘画标题');
    expect(screen.getByTestId('session-g1').className).not.toMatch(/current/);
  });

  it('clears highlight on settings and on a new home-card session', async () => {
    const { api } = makeApi();
    api.listChatSessions.mockResolvedValue([
      { id: 'g1', profileId: 'general', title: '旧会话', workspaceKind: 'auto', workspacePath: 'C:/ws/old', model: null, piSessionFile: null, createdAt: 0, updatedAt: 1 },
    ]);
    api.openChatSession.mockResolvedValue({
      entries: [{ type: 'message', id: 'm1', message: { role: 'user', content: [{ type: 'text', text: '历史消息' }] } }],
      streamingMessage: null,
      streaming: false,
    });
    render(<App />);
    await screen.findByTestId('home-greeting');
    fireEvent.click(await screen.findByTestId('session-g1'));
    await waitFor(() => expect(api.openChatSession).toHaveBeenCalledWith('g1'));
    expect(screen.getByTestId('session-g1').className).toMatch(/current/);

    fireEvent.click(screen.getByRole('button', { name: '账号' }));
    const account = screen.getByRole('dialog', { name: '账号' });
    fireEvent.click(within(account).getByRole('button', { name: /^设置/ }));
    expect(screen.getByTestId('session-g1').className).not.toMatch(/current/);

    fireEvent.click(screen.getByText('Sparkii'));
    fireEvent.click(screen.getByTestId('agent-card-general'));
    await screen.findByTestId('composer-input');
    expect(screen.getByTestId('chat-title').textContent).toBe('新对话');
    expect(screen.getByTestId('session-g1').className).not.toMatch(/current/);
  });

  it('drawer 外观三档与设置页外观是同一份选择、同一份 localStorage', async () => {
    localStorage.removeItem('sparkii-theme');
    document.documentElement.classList.remove('dark');
    render(<App />);
    await screen.findByTestId('home-greeting');

    fireEvent.click(screen.getByRole('button', { name: '账号' }));
    const account = screen.getByRole('dialog', { name: '账号' });
    fireEvent.click(within(account).getByRole('radio', { name: '深色' }));
    // 就地生效：抽屉不关、页面不跳，html 与存储同时变。
    expect(screen.getByRole('dialog', { name: '账号' })).toBeTruthy();
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(localStorage.getItem('sparkii-theme')).toBe('dark');

    // 进设置 → 外观：看到的是抽屉里刚选的那一档（分段控件与预览卡都标当前）。
    fireEvent.click(within(account).getByRole('button', { name: /^设置/ }));
    fireEvent.click(await screen.findByRole('button', { name: '外观' }));
    const paneGroup = screen.getByRole('radiogroup', { name: '主题' });
    expect(within(paneGroup).getByRole('radio', { name: '深色' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('button', { name: /^深色/ }).getAttribute('aria-pressed')).toBe('true');

    // 在设置页点浅色预览卡：抽屉与这里还是同一份选择。
    fireEvent.click(screen.getByRole('button', { name: /^浅色/ }));
    expect(localStorage.getItem('sparkii-theme')).toBe('light');
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(within(paneGroup).getByRole('radio', { name: '浅色' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: '账号' }));
    const reopened = screen.getByRole('dialog', { name: '账号' });
    expect(within(reopened).getByRole('radio', { name: '浅色' }).getAttribute('aria-checked')).toBe('true');

    localStorage.removeItem('sparkii-theme');
    document.documentElement.classList.remove('dark');
  });

  it('已停在 设置 → 大模型连接 时，命令面板「打开审计记录」也落审计', async () => {
    makeApi();
    render(<App />);
    await screen.findByTestId('home-greeting');
    fireEvent.click(screen.getByRole('button', { name: '账号' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: '账号' })).getByRole('button', { name: /^设置/ }));
    expect(await screen.findByRole('heading', { name: '大模型连接' })).toBeTruthy();

    // 设置页已经挂载：initialPane 不会再读一遍，深链必须靠请求号生效。
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    fireEvent.click(within(screen.getByRole('dialog', { name: '命令面板' })).getByText('打开审计记录'));
    expect(await screen.findByRole('heading', { name: '审计' })).toBeTruthy();
  });

  it('停在 设置 → 审计 时，审批决定会就地刷新审计列表', async () => {
    const { api, channels } = makeApi();
    render(<App />);
    await screen.findByTestId('home-greeting');
    fireEvent.click(screen.getByRole('button', { name: '账号' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: '账号' })).getByRole('button', { name: /^设置/ }));
    fireEvent.click(await screen.findByRole('button', { name: '审计' }));
    await waitFor(() => expect(api.queryAudit).toHaveBeenCalled());
    const before = api.queryAudit.mock.calls.length;

    // 一条例行审批到达，用户就地允许：审计数据变了，列表得跟上。
    await act(async () => {
      channels['approval']({
        id: 'w1', requestId: 'wr1', summary: '写入 hello.txt', toolName: 'write', risk: 'write',
        createdAt: Date.now(), sessionId: 's1', status: 'pending', payload: { path: 'hello.txt' },
      });
    });
    const panel = screen.getByRole('dialog', { name: '需要你确认' });
    fireEvent.click(within(panel).getByText('允许'));

    await waitFor(() => expect(api.queryAudit.mock.calls.length).toBeGreaterThan(before));
  });

  it('reports a main-process runtime_error once, reusing its errorId', async () => {
    const { api, channels } = makeApi();
    render(<App />);
    await screen.findByTestId('home-greeting');
    act(() => channels['chat-event']({
      type: 'runtime_error',
      sessionId: 'wf-1',
      message: '步骤记录写入失败（review）：disk full',
      errorId: 'err-1',
      source: '合同审核智能体',
    }));
    expect((await screen.findByRole('alert')).textContent).toContain('步骤记录写入失败');
    await waitFor(() => expect(api.appendError).toHaveBeenCalledTimes(1));
    expect(api.appendError).toHaveBeenCalledWith(expect.objectContaining({ id: 'err-1', source: '合同审核智能体' }));

    // 同一条重放不再多出一行
    act(() => channels['chat-event']({
      type: 'runtime_error',
      sessionId: 'wf-1',
      message: '步骤记录写入失败（review）：disk full',
      errorId: 'err-1',
      source: '合同审核智能体',
    }));
    fireEvent.click(screen.getByLabelText(/通知/));
    expect(screen.getAllByText('步骤记录写入失败（review）：disk full')).toHaveLength(1);
  });

  it('ignores a Pi runtime_error without errorId at the App level', async () => {
    const { api, channels } = makeApi();
    render(<App />);
    await screen.findByTestId('home-greeting');
    act(() => channels['chat-event']({ type: 'runtime_error', sessionId: 'g1', message: 'api rate limit' }));
    await act(async () => { await Promise.resolve(); });
    expect(api.appendError).not.toHaveBeenCalled();
  });
});

describe('App session deletion feedback', () => {
  function oneSession() {
    return [{ id: 'g1', profileId: 'general', title: '旧会话', workspaceKind: 'auto', workspacePath: 'C:/ws/old', model: null, piSessionFile: null, createdAt: 0, updatedAt: 1 }];
  }

  it('does not call IPC when the confirmation is cancelled', async () => {
    const { api } = makeApi();
    api.listChatSessions.mockResolvedValue(oneSession());
    render(<App />);
    await screen.findByTestId('session-g1');

    fireEvent.contextMenu(screen.getByTestId('session-g1'));
    fireEvent.click(screen.getByRole('menuitem', { name: /删除/ }));
    fireEvent.click(screen.getByRole('button', { name: '取消' }));

    expect(api.deleteChatSession).not.toHaveBeenCalled();
    expect(screen.getByTestId('session-g1')).toBeTruthy();
  });

  it('keeps the row and reports an error when the delete IPC fails', async () => {
    const { api } = makeApi();
    api.listChatSessions.mockResolvedValue(oneSession());
    api.deleteChatSession.mockRejectedValue(new Error('delete failed'));
    render(<App />);
    await screen.findByTestId('session-g1');

    fireEvent.contextMenu(screen.getByTestId('session-g1'));
    fireEvent.click(screen.getByRole('menuitem', { name: /删除/ }));
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));

    expect(await screen.findByText(/删除会话失败.*delete failed/)).toBeTruthy();
    await waitFor(() => expect(api.deleteChatSession).toHaveBeenCalledWith('g1'));
    expect(screen.getByTestId('session-g1')).toBeTruthy();
  });
});

describe('App startup identity and agent catalog', () => {
  it('still lists agents when the local subject lookup fails', async () => {
    const { api } = makeApi();
    api.getLocalSubject.mockRejectedValue(new Error('identity db locked'));
    render(<App />);

    expect(await screen.findByTestId('agent-nav-general')).toBeTruthy();
    expect(api.listAgents).toHaveBeenCalled();
    expect(screen.queryByTestId('agent-catalog-error')).toBeNull();
  });

  it('shows a retryable catalog error instead of silently rendering an empty catalog', async () => {
    const { api } = makeApi();
    api.listAgents.mockRejectedValueOnce(new Error('catalog unreadable'));
    render(<App />);

    const error = await screen.findByTestId('agent-catalog-error');
    expect(error.textContent).toContain('catalog unreadable');
    fireEvent.click(screen.getByRole('button', { name: '重试' }));

    expect(await screen.findByTestId('agent-nav-general')).toBeTruthy();
    expect(screen.queryByTestId('agent-catalog-error')).toBeNull();
  });
});

describe('App session catalog requests (F1)', () => {
  it('lists the whole catalog once at startup and only refreshes the asked agent afterwards', async () => {
    const { api } = makeApi();
    api.listAgents.mockResolvedValue([
      { id: 'general', name: '通用智能体', surfaceType: 'chat' },
      { id: 'contract-review', name: '合同审核智能体', surfaceType: 'workflow' },
      { id: 'bid-writing', name: '标书写作智能体', surfaceType: 'custom', projectScoped: true },
    ]);
    render(<App />);
    await screen.findByTestId('home-greeting');

    // One full listing for the whole app start, regardless of agent count.
    await waitFor(() => expect(api.listChatSessions).toHaveBeenCalledTimes(1));
    expect(api.listChatSessions).toHaveBeenCalledWith(undefined, { includeEmpty: true });

    // Opening a history session asks main only for that agent's rows.
    fireEvent.click(await screen.findByTestId('session-g1'));
    await waitFor(() => expect(api.listChatSessions).toHaveBeenCalledWith('general', { includeEmpty: true }));

    // Switching agents is not a catalog reason.
    fireEvent.click(screen.getByTestId('agent-nav-contract-review'));
    await waitFor(() => expect(screen.getByTestId('agent-nav-contract-review')).toBeTruthy());
    expect(api.listChatSessions.mock.calls.filter(([profileId]) => profileId === undefined)).toHaveLength(1);
  });

  it('reads project.json once per workspace across repeated catalog refreshes', async () => {
    const { api, channels } = makeApi();
    api.listAgents.mockResolvedValue([
      { id: 'bid-writing', name: '标书写作智能体', surfaceType: 'custom', projectScoped: true },
    ]);
    api.listChatSessions.mockResolvedValue([
      { id: 'p1', profileId: 'bid-writing', firstMessage: '(no messages)', empty: true, workspacePath: 'C:/ws/A', updatedAt: 100 },
      { id: 'p2', profileId: 'bid-writing', firstMessage: '(no messages)', empty: true, workspacePath: 'C:/ws/A', updatedAt: 200 },
    ]);
    api.workspaceRead.mockResolvedValue({ ok: true, content: JSON.stringify({ name: '智慧园区标书' }) });
    const projectReads = () => api.workspaceRead.mock.calls.filter(([req]) => req?.path === 'project.json').length;

    render(<App />);
    await waitFor(() => expect(screen.getAllByText('智慧园区标书').length).toBeGreaterThan(0));
    expect(projectReads()).toBe(1);

    // Two content events → two debounced catalog refreshes; the name is already cached.
    act(() => channels['chat-event']({ sessionId: 'p2', type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: '开始' }] } }));
    await waitFor(() => expect(api.listChatSessions).toHaveBeenCalledTimes(2));
    act(() => channels['chat-event']({ sessionId: 'p1', type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: '再改一次' }] } }));
    await waitFor(() => expect(api.listChatSessions).toHaveBeenCalledTimes(3));
    expect(projectReads()).toBe(1);
  });
});

describe('App session load errors', () => {
  it('shows the snapshot error in the active surface and retries in place', async () => {
    const { api } = makeApi();
    api.listChatSessions.mockResolvedValue([
      { id: 'g1', profileId: 'general', title: '旧会话', workspaceKind: 'auto', workspacePath: 'C:/ws/old', model: null, piSessionFile: null, createdAt: 0, updatedAt: 1 },
    ]);
    api.openChatSession.mockRejectedValueOnce(new Error('session file locked'));
    render(<App />);
    await screen.findByTestId('session-g1');
    fireEvent.click(screen.getByTestId('session-g1'));

    const banner = await screen.findByTestId('session-load-error');
    expect(banner.textContent).toContain('session file locked');

    api.openChatSession.mockResolvedValue({
      entries: [{ type: 'message', id: 'm1', message: { role: 'user', content: [{ type: 'text', text: '恢复内容' }] } }],
      streaming: false,
    });
    fireEvent.click(within(banner).getByRole('button', { name: '重试' }));

    expect(await screen.findByText('恢复内容')).toBeTruthy();
    expect(screen.queryByTestId('session-load-error')).toBeNull();
  });
});

describe('orderSessions', () => {
  it('puts a brand-new session (no manual order) first, before manually ordered ones', () => {
    const ordered = orderSessions([
      { id: 'a', name: 'A', state: '', updatedAt: 100, sortOrder: 0 } as any,
      { id: 'b', name: 'B', state: '', updatedAt: 50, sortOrder: 1 } as any,
      { id: 'new', name: 'New', state: '', updatedAt: 200, sortOrder: null } as any,
    ]);
    expect(ordered.map((s) => s.id)).toEqual(['new', 'a', 'b']);
  });

  it('orders untouched sessions by time, newest first', () => {
    const ordered = orderSessions([
      { id: 'a', name: 'A', state: '', updatedAt: 100, sortOrder: null } as any,
      { id: 'b', name: 'B', state: '', updatedAt: 200, sortOrder: null } as any,
    ]);
    expect(ordered.map((s) => s.id)).toEqual(['b', 'a']);
  });

  it('keeps manual drag order below recency-ordered sessions', () => {
    const ordered = orderSessions([
      { id: 'a', name: 'A', state: '', updatedAt: 999, sortOrder: null } as any,
      { id: 'b', name: 'B', state: '', updatedAt: 1, sortOrder: 0 } as any,
      { id: 'c', name: 'C', state: '', updatedAt: 2, sortOrder: 1 } as any,
    ]);
    // 未手动排序的 a 按时间在前；已拖拽的 b、c 按自定义顺序在后
    expect(ordered.map((s) => s.id)).toEqual(['a', 'b', 'c']);
  });

  it('keeps pinned sessions on top of the default order (sticky pin)', () => {
    const ordered = orderSessions([
      { id: 'old', name: 'Old', state: '', updatedAt: 100, sortOrder: null, pinned: true } as any,
      { id: 'new1', name: 'New1', state: '', updatedAt: 300, sortOrder: null } as any,
      { id: 'new2', name: 'New2', state: '', updatedAt: 200, sortOrder: null } as any,
    ]);
    // 置顶的 old 在最前，即使新建的 new1/new2 时间更新
    expect(ordered.map((s) => s.id)).toEqual(['old', 'new1', 'new2']);
  });
});
