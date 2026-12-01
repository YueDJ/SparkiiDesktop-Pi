/**
 * 标书写作：新建对话必须真的把聊天区换到新会话上。
 *
 * 现场反馈是「点＋以后聊天区没有任何变化」。根因不在 surface：它确实 createSession
 * 成功并且调了 `actions.openSession(newId)`，但壳层那条通路用的是 `bindSession()`——
 * 只在「当前 frame 还没有会话」时才绑定（`current-work.ts` 里 `sessionId != null` 直接
 * 原样返回，还有一条测试钉住这个语义防迟到的工作流结果把人拖走）。工作台里 frame 早就
 * 绑着项目里上一条会话，于是渲染层拿到的 sessionId 一直没变，聊天区继续画旧会话的
 * entries。所以这条用例必须跑真 App（surface + 壳层），单测 surface 复现不出来。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act, within } from '@testing-library/react';
import { App } from '../src/App.js';

afterEach(() => {
  cleanup();
  delete (window as any).sparkii;
});

const WORKSPACE = 'C:/ws/bid/glow-fox';
const OLD_MESSAGE = '旧会话里的第一句话：帮我补一下技术方案';
const OLD_REPLY = '旧回复：技术方案第三章已补完，可以继续调格式';

function projectJson() {
  return {
    id: 'bid-1',
    name: '智慧园区投标文件',
    status: 'drafting',
    workspacePath: WORKSPACE,
    chapters: [{ id: '1', title: '投标函', file: '01-投标函.md', status: 'todo' }],
    knowledgeBases: [],
    progress: { done: 0, total: 1 },
    version: 1,
    createdAt: 1,
    updatedAt: 2,
  };
}

function makeApi() {
  const listeners: Record<string, Set<(p: any) => void>> = {};
  const emit = (channel: string, payload: any) => (listeners[channel] ?? new Set()).forEach((fn) => fn(payload));
  const sessions: any[] = [
    { id: 'p1', profileId: 'bid-writing', title: '智慧园区投标文件', firstMessage: OLD_MESSAGE, empty: false, workspaceKind: 'auto', workspacePath: WORKSPACE, createdAt: 1, updatedAt: 10 },
  ];
  let created = 0;
  const api: any = {
    on: vi.fn((channel: string, cb: (p: any) => void) => {
      (listeners[channel] ??= new Set()).add(cb);
      return () => { listeners[channel]?.delete(cb); };
    }),
    emit,
    getLocalSubject: vi.fn().mockResolvedValue({ userId: 'admin', roles: ['admin', 'reviewer'] }),
    getProfile: vi.fn().mockResolvedValue({ pages: {} }),
    listPendingApprovals: vi.fn().mockResolvedValue([]),
    listErrors: vi.fn().mockResolvedValue([]),
    appendError: vi.fn().mockResolvedValue({ id: 'e', message: '', source: '', createdAt: 0, read: false }),
    clearError: vi.fn().mockResolvedValue({ ok: true }),
    clearErrors: vi.fn().mockResolvedValue({ ok: true }),
    markAllErrorsRead: vi.fn().mockResolvedValue({ ok: true }),
    listAgents: vi.fn().mockResolvedValue([
      { id: 'bid-writing', name: '标书写作智能体', surfaceType: 'custom', projectScoped: true },
    ]),
    chooseDocument: vi.fn().mockResolvedValue({}),
    readDocumentBytes: vi.fn().mockResolvedValue({ error: 'denied' }),
    listChatSessions: vi.fn(async () => sessions.map((s) => ({ ...s }))),
    getChatSession: vi.fn(async () => ({ workspacePath: WORKSPACE, workspaceKind: 'auto' })),
    openChatSession: vi.fn(async (sessionId: string) => ({
      entries: sessionId === 'p1'
        ? [
            { type: 'message', id: 'm1', message: { role: 'user', content: [{ type: 'text', text: OLD_MESSAGE }] } },
            { type: 'message', id: 'm2', message: { role: 'assistant', content: [{ type: 'text', text: OLD_REPLY }] } },
          ]
        : [],
      streamingMessage: null,
      streaming: false,
    })),
    getChatState: vi.fn().mockResolvedValue({ streaming: false, steering: [], followUp: [] }),
    getPermissionModeState: vi.fn().mockResolvedValue({ mode: 'auto_review', allowedModes: ['ask', 'auto_review'], taskActive: false, hostShellAvailable: true, reviewerAvailable: true, limitations: [] }),
    setChatPermissionMode: vi.fn(async (_id: string, mode: string) => ({ ok: true, mode })),
    getSettings: vi.fn().mockResolvedValue({ chatDetailLevel: 'standard' }),
    getModelOptions: vi.fn().mockResolvedValue({ defaultModel: 'deepseek-v4-flash', models: ['deepseek-v4-flash'], provider: 'deepseek' }),
    listAgentSkills: vi.fn().mockResolvedValue({ skills: [] }),
    listThinkingLevels: vi.fn().mockResolvedValue([]),
    getPathForFile: vi.fn(() => ''),
    allocateAutoWorkspace: vi.fn().mockResolvedValue({ workspacePath: WORKSPACE }),
    chooseWorkspace: vi.fn().mockResolvedValue({}),
    openWorkspace: vi.fn().mockResolvedValue({ ok: true }),
    workspaceRead: vi.fn(async ({ path }: { path: string }) => {
      if (path === 'project.json') return { ok: true, op: 'read', path, content: JSON.stringify(projectJson()) };
      if (path.startsWith('output/manuscript/')) return { ok: true, op: 'read', path, content: '' };
      return { ok: false, code: 'INVALID', reason: 'none' };
    }),
    workspaceWrite: vi.fn(async ({ path }: { path: string }) => ({ ok: true, op: 'write', path })),
    workspaceMkdir: vi.fn().mockResolvedValue({ ok: true, op: 'mkdir', path: '' }),
    workspaceList: vi.fn(async ({ path }: { path: string }) => ({ ok: true, op: 'list', path, entries: path === '.' || path === '' ? ['input', 'output', 'project.json'] : [] })),
    setSessionKnowledge: vi.fn().mockResolvedValue({ ok: true }),
    listRagDatasets: vi.fn().mockResolvedValue({ ok: true, datasets: [] }),
    setChatTitle: vi.fn(async (sessionId: string, title: string) => {
      const row = sessions.find((s) => s.id === sessionId);
      if (row) row.title = title;
      emit('chat-event', { type: 'session_title', sessionId, title });
      return { ok: true };
    }),
    completeText: vi.fn().mockResolvedValue({ ok: false }),
    promptSession: vi.fn().mockResolvedValue({ ok: true, sessionId: 'p1' }),
    abortChat: vi.fn().mockResolvedValue({ ok: true, cleared: { steering: [], followUp: [] } }),
    queueMutate: vi.fn().mockResolvedValue({ ok: true }),
    deleteChatSession: vi.fn().mockResolvedValue({ ok: true }),
    decideApproval: vi.fn(),
    queryAudit: vi.fn().mockResolvedValue([]),
    // 同项目工作区里再建一条空会话（主进程真干的事：新 Pi 会话 + 同 workspacePath）。
    createSession: vi.fn(async (context: { workspacePath?: string }) => {
      created += 1;
      const id = `new-${created}`;
      sessions.push({
        id,
        profileId: 'bid-writing',
        firstMessage: '(no messages)',
        empty: true,
        workspaceKind: 'auto',
        workspacePath: context?.workspacePath ?? WORKSPACE,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      return { ok: true, sessionId: id, workspacePath: context?.workspacePath ?? WORKSPACE };
    }),
  };
  (window as any).sparkii = api;
  return { api, sessions };
}

async function openWorkbench() {
  const handles = makeApi();
  render(<App />);
  await waitFor(() => expect(screen.getByTestId('session-p1')).toBeTruthy());
  fireEvent.click(screen.getByTestId('session-p1'));
  // 旧会话的正文/答复先画出来：后面要证明它们被新会话顶掉了。
  await waitFor(() => expect(screen.getByText(OLD_REPLY)).toBeTruthy());
  return handles;
}

describe('bid-writing 新建对话（真壳层）', () => {
  it('点聊天区右上角的＋，聊天区立刻切到新会话的空态，旧消息不再残留', async () => {
    const { api } = await openWorkbench();
    const plus = screen.getByLabelText('新建对话');
    // ＋ 在对话区头部里（不是左栏列表标题旁边）。
    expect(plus.closest('.chat-surface-head')).toBeTruthy();

    await act(async () => { fireEvent.click(plus); });

    await waitFor(() => expect(api.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: 'bid-writing', workspacePath: WORKSPACE, workspaceKind: 'auto' }),
    ));
    // 真的切过去了：新会话被打开，聊天区不再画上一条的消息。
    await waitFor(() => expect(api.openChatSession).toHaveBeenCalledWith('new-1'));
    // 只看聊天区：对话记录里那一行标题本来就来自首条消息，不能拿它当证据。
    const chatList = () => within(document.querySelector('.chat-list') as HTMLElement);
    await waitFor(() => expect(chatList().queryByText(OLD_MESSAGE)).toBeNull());
    expect(chatList().queryByText(OLD_REPLY)).toBeNull();
    // 空态提示在，输入框可用（能立刻发送）。
    expect(screen.getByText('发送消息开始写作或微调…')).toBeTruthy();
    expect((screen.getByTestId('composer-input') as HTMLTextAreaElement).disabled).toBe(false);
    // 对话记录里新条目出现并高亮，旧条目不再是当前；新会话的标题不抄旧会话的消息
    // （「一条对话写一章」：两条对话长得一模一样就分不清）。
    await waitFor(() => {
      const rows = [...document.querySelectorAll('.bw-conv-item')];
      const active = rows.filter((row) => row.className.includes('active'));
      expect(active).toHaveLength(1);
      expect(active[0].getAttribute('title')).toBe('新会话 · 刚刚');
      expect(active[0].getAttribute('title')).not.toContain('旧会话');
    });

    // 新会话的输入框马上能用：发出去的 prompt 属于 new-1，不落到上一条会话上。
    fireEvent.change(screen.getByTestId('composer-input'), { target: { value: '写第一章的技术方案' } });
    await act(async () => { fireEvent.click(screen.getByTestId('composer-send')); });
    await waitFor(() => expect(api.promptSession).toHaveBeenCalledWith(
      'new-1',
      '写第一章的技术方案',
      undefined,
      undefined,
      { allowDegradedKnowledge: true },
    ));
  });

  it('连点两次是两条独立会话，消息不互相残留', async () => {
    const { api } = await openWorkbench();
    api.openChatSession.mockImplementation(async (sessionId: string) => ({
      entries: sessionId === 'p1'
        ? [{ type: 'message', id: 'm1', message: { role: 'user', content: [{ type: 'text', text: OLD_MESSAGE }] } }]
        : [],
      streamingMessage: null,
      streaming: false,
    }));

    await act(async () => { fireEvent.click(screen.getByLabelText('新建对话')); });
    await act(async () => { fireEvent.click(screen.getByLabelText('新建对话')); });

    await waitFor(() => expect(api.createSession).toHaveBeenCalledTimes(2));
    const created = api.createSession.mock.results.map((r: any) => r.value);
    await Promise.all(created);
    // 两个不同的会话 id，最后停在第二台上，且仍然是空态。
    expect(api.openChatSession).toHaveBeenCalledWith('new-1');
    await waitFor(() => expect(api.openChatSession).toHaveBeenCalledWith('new-2'));
    await waitFor(() => expect(within(document.querySelector('.chat-list') as HTMLElement).queryByText(OLD_MESSAGE)).toBeNull());
    const ids = new Set(api.openChatSession.mock.calls.map((c: any[]) => c[0]));
    expect(ids.has('new-1') && ids.has('new-2')).toBe(true);
  });
});
