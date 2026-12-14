/**
 * 聊天面板 2c：新对话 + 历史会话。
 *
 * 这里钉的是「行为」，不是「接线看起来对」：
 *   - 历史一条：走宿主的采用路径（restoreFrame → focusSession / openSession →
 *     incomingSessionId → readSessionFlags → adoptionPrivacy），账本不一致时必须弹采用确认；
 *     断言的是**调用顺序**（先读账本、后 openChatSession），不是「看起来走了 restoreFrame」。
 *   - 新对话失败：提示进 setNotice、当前会话不变；连点只建一条。
 *   - lastContext 写进 session-flags（不落对话行），历史项显示三种状态，老记录显示「未知」。
 *   - 入口：一行布局在 ⋯ 里、两行布局是行 1 的独立按钮 —— 同一功能只有一个入口。
 *
 * 几何（真实 Electron 里的行数与宽度）不在 jsdom 里量：两行断点读的是卡片实测宽度，
 * 所以这里用可手动推宽度的 ResizeObserver 替身，与 2b 的用例同一套手法。
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useEffect, useMemo, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TenderRadarMockTransport } from '@sparkii/connectors/src/tender-radar/index.js';
import TenderRadarSurface from '../agents/tender-radar/surface/index.js';
import { ApprovalInboxProvider } from '../src/trust/ApprovalInbox.js';
import { RadarApi } from '../agents/tender-radar/surface/api-client.js';
import { PersonalStore } from '../agents/tender-radar/surface/personal-store.js';
import { createTenderRadarLocalActions } from '../electron/main/tender-radar-local-actions.js';
import { TenderRadarViewSnapshots } from '../electron/main/tender-radar-view-snapshot.js';
import { installMemoryStorage } from './fixtures/memory-storage.js';
import type { AgentSurfaceProps } from '../src/surface/contract.js';

const DEMO_TENDER_ID = 'demo-tender-001';
const DEMO_TENDER_TITLE = '[演示] 某园区直饮水设备采购';
const LEDGER = (sessionId: string) => `privacy/session-flags/${encodeURIComponent(sessionId)}.json`;

const noopActions: AgentSurfaceProps['actions'] = {
  newSession: vi.fn(),
  openSession: vi.fn(),
  startWorkflow: vi.fn(),
  review: vi.fn(),
  requestExport: vi.fn(),
  chooseDocument: vi.fn(),
  readDocumentBytes: vi.fn(),
};
const props: AgentSurfaceProps = {
  agent: { id: 'tender-radar', name: '招标雷达', surfaceType: 'custom' },
  sessionId: null,
  mode: 'live',
  session: { entries: [], streaming: false, meta: {} },
  actions: noopActions,
};

/** 主进程 + agent data 的最小替身：账本落在同一个 Map 里，读到的就是写进去的。 */
function mockWindow() {
  const files = new Map<string, string>();
  const sealed: string[] = [];
  const sealedValues = new Map<string, string>();
  const deleteSealed = vi.fn(async (_agent: string, ref: string) => { sealedValues.delete(ref); return { ok: true }; });
  let queue: Promise<unknown> = Promise.resolve();
  const agentData = {
    read: async (_agent: string, path: string) => files.has(path) ? { ok: true as const, content: files.get(path)! } : { ok: false as const, error: { code: 'NOT_FOUND', message: 'missing' } },
    write: async (_agent: string, path: string, content: string) => { files.set(path, content); return { ok: true as const }; },
    mutate: async (_agent: string, path: string, _principal: unknown, mutate: (current: string | undefined) => string) => {
      const work = queue.then(() => {
        const content = mutate(files.get(path));
        files.set(path, content);
        return { ok: true as const, content };
      });
      queue = work.catch(() => undefined);
      return work;
    },
    seal: async (_agent: string, value: string) => { sealed.push(value); const ref = `ref-${sealed.length}`; sealedValues.set(ref, value); return { ok: true as const, ref }; },
    deleteSealed,
  };
  const sessions = { currentDesktop: (principalId: string) => ({ principalId }), principalForSession: () => undefined };
  const localAction = createTenderRadarLocalActions({ agentData, agentDataSessions: sessions, subject: { userId: 'local-user' } } as never, new TenderRadarViewSnapshots());

  const createSession = vi.fn(async () => ({ ok: true, sessionId: `session-${createSession.mock.calls.length}` }));
  const sparkii = {
    createSession,
    promptSession: vi.fn(async () => ({ ok: true })),
    abortChat: vi.fn(async () => ({ ok: true })),
    isolateSession: vi.fn(async () => ({ ok: true as const })),
    connectorValidateTarget: vi.fn(async () => ({ ok: true })),
    connectorGetConfig: vi.fn(async () => ({ ok: true as const, configured: true, mode: 'live' as const })),
    connectorSaveConfig: vi.fn(async () => ({ ok: true as const, configured: true, mode: 'live' as const })),
    connectorLocalAction: vi.fn(async (_service: string, action: string, args?: Record<string, unknown>) => {
      if (action === 'session.flags.read' || action === 'session.flags.write') return localAction('desktop:local-user', action, args ?? {});
      return { ok: true as const, data: { revision: 1 } };
    }),
    openAgentWithContext: vi.fn(async () => ({ ok: true, sessionId: 'bid-session' })),
    completeText: vi.fn(),
    on: vi.fn(() => () => {}),
    openChatSession: vi.fn(async (_sessionId: string) => ({ entries: [] as unknown[] })),
    getChatState: vi.fn(async () => ({ streaming: false, steering: [], followUp: [], contextUsage: null })),
    getChatSession: vi.fn(async () => ({ workspacePath: 'C:/ws/radar', workspaceKind: 'auto' as const })),
    getSettings: vi.fn(async () => ({ chatDetailLevel: 'standard' })),
    saveSettings: vi.fn(async () => ({ ok: true })),
    getModelOptions: vi.fn(async () => ({ defaultModel: 'deepseek-v4-flash', models: ['deepseek-v4-flash'], provider: 'deepseek', supportsImages: {}, compatibleModels: [] })),
    listThinkingLevels: vi.fn(async () => ['low', 'medium']),
    listAgentSkills: vi.fn(async () => ({ skills: [] })),
    setChatModel: vi.fn(async () => ({ ok: true })),
    setChatThinkingLevel: vi.fn(async () => ({ ok: true })),
    setChatTitle: vi.fn(async () => ({ ok: true })),
    queueMutate: vi.fn(async () => ({ ok: true, steering: [], followUp: [] })),
    allocateAutoWorkspace: vi.fn(async () => ({ workspacePath: 'C:/ws/radar' })),
    getPathForFile: vi.fn(() => 'C:/tmp/file'),
    agentDataRead: vi.fn(async (_agent: string, path: string) => files.has(path)
      ? { ok: true as const, content: files.get(path)! }
      : { ok: false as const, error: 'missing' }) as unknown as (agent: string, path: string) => Promise<{ ok: boolean; content?: string; error?: unknown }>,
    agentDataWrite: vi.fn(async (_agent: string, path: string, content: string) => { files.set(path, content); return { ok: true as const }; }),
    openAttachmentFile: vi.fn(async () => ({ ok: true as const, path: 'C:/tmp/x' })),
    listPendingApprovals: vi.fn(async () => []),
    decideApproval: vi.fn(async () => ({ ok: true as const, status: 'approved' as const })),
    // 历史列表的数据源就是壳层侧栏那一份目录，不另拉一份。
    listChatSessions: vi.fn(async (_profileId?: string) => [] as Array<Record<string, unknown>>),
  };
  (window as unknown as { sparkii: unknown }).sparkii = sparkii;
  const store = new PersonalStore({
    agentDataRead: async (_agent, path) => files.has(path) ? { ok: true, content: files.get(path)! } : { ok: false, status: 404, error: 'missing' },
    agentDataWrite: async (_agent, path, content) => { files.set(path, content); return { ok: true }; },
    agentDataSeal: async (_agent, value) => { sealed.push(value); const ref = `ref-${sealed.length}`; sealedValues.set(ref, value); return { ok: true, ref }; },
    agentDataUnseal: async (_agent, ref) => sealedValues.has(ref) ? { ok: true, value: sealedValues.get(ref)! } : { ok: false, error: 'missing' },
    agentDataDeleteSealed: deleteSealed,
    connectorLocalAction: async (_service, action, args) => localAction('desktop:local-user', action, args ?? {}),
  });
  return { sparkii, files, store };
}

type HostControl = { switchTo(sessionId: string | null): void; sessionId: string | null };

/**
 * 壳层替身：`openSession` / `focusSession` / `newSession` 与 App.tsx 同语义 ——
 * newSession 把帧退回草稿，open/focus 真的切过去。侧栏与面板因此是同一条会话。
 */
function renderHost(options: { initial: string | null; sparkii: ReturnType<typeof mockWindow>['sparkii']; store: PersonalStore }) {
  const { initial, sparkii, store } = options;
  const radarApi = new RadarApi(sparkii as never, new TenderRadarMockTransport());
  const actions = { open: vi.fn(), focus: vi.fn(), newSession: vi.fn() };
  const control: HostControl = { switchTo: () => {}, sessionId: initial };
  function HostComponent() {
    const [sessionId, setSessionId] = useState<string | null>(initial);
    control.switchTo = (next) => setSessionId(next);
    useEffect(() => { control.sessionId = sessionId; }, [sessionId]);
    const hostActions = useMemo<AgentSurfaceProps['actions']>(() => ({
      ...noopActions,
      newSession: () => { actions.newSession(); setSessionId(null); },
      openSession: (id: string) => { actions.open(id); setSessionId(id); },
      focusSession: (id: string) => { actions.focus(id); setSessionId(id); },
    }), []);
    return <TenderRadarSurface {...props} sessionId={sessionId} actions={hostActions} radarApi={radarApi} personalStore={store} />;
  }
  const view = render(<ApprovalInboxProvider api={sparkii as never}><HostComponent /></ApprovalInboxProvider>);
  // 面板默认收起（inert）：和真实用户一样先点开。
  fireEvent.click(screen.getByRole('button', { name: '打开聊天' }));
  return { ...view, actions, control };
}

/** jsdom 没有 ResizeObserver：给面板一个可以手动推卡片宽度的替身（一行 / 两行断点靠它）。 */
function stubResizeObserver() {
  const callbacks: Array<(entries: Array<{ contentRect: { width: number; height: number } }>) => void> = [];
  class FakeResizeObserver {
    constructor(callback: (typeof callbacks)[number]) { callbacks.push(callback); }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = FakeResizeObserver;
  return {
    push(width: number) {
      act(() => { callbacks.forEach((callback) => callback([{ contentRect: { width, height: 600 } }])); });
    },
    restore() { delete (globalThis as unknown as { ResizeObserver?: unknown }).ResizeObserver; },
  };
}

const panel = () => screen.getByTestId('radar-chat');
const historyItems = () => within(screen.getByTestId('session-history')).queryAllByTestId('session-history-item');
const historyItem = (sessionId: string) => screen.getByTestId('session-history').querySelector<HTMLElement>(`[data-session-id="${sessionId}"]`)!;
const openHistory = async () => {
  fireEvent.click(screen.getByTestId('chat-head-history'));
  await screen.findByTestId('session-history');
};
/** 面板把传入的会话采用完（账本核对完毕、宿主的会话快照真的读了一次）才算就绪。 */
async function waitForAdopted(sessionId: string) {
  await waitFor(() => expect(sparkii.openChatSession).toHaveBeenCalledWith(sessionId));
  await waitFor(() => expect((screen.getByTestId('composer-input') as HTMLTextAreaElement).disabled).toBe(false), { timeout: 3000 });
}

let sparkii: ReturnType<typeof mockWindow>['sparkii'];
let files: Map<string, string>;
let store: PersonalStore;
beforeEach(() => {
  installMemoryStorage();
  ({ sparkii, files, store } = (() => { const made = mockWindow(); return { sparkii: made.sparkii, files: made.files, store: made.store }; })());
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete (globalThis as unknown as { ResizeObserver?: unknown }).ResizeObserver;
  vi.unstubAllGlobals();
});

describe('2c · 入口：同一功能只有一个', () => {
  it('一行布局：⋯ 里有历史；行 1 没有独立的「历史」按钮', async () => {
    const observer = stubResizeObserver();
    renderHost({ initial: 'curr-1', sparkii, store });
    observer.push(480);
    await waitForAdopted('curr-1');

    const head = screen.getByTestId('chat-panel-head');
    expect(head.dataset.layout).toBe('one-row');
    expect(within(head).getByTestId('chat-head-new')).toBeTruthy();
    expect(within(head).queryByTestId('chat-head-history')).toBeNull();

    fireEvent.click(screen.getByTestId('chat-head-more'));
    const menu = screen.getByTestId('chat-head-menu');
    expect(menu.dataset.section).toBe('all');
    expect(within(menu).getByTestId('session-history')).toBeTruthy();
    // 同一份列表在页面上只存在一份：不存在「⋯ 里一份、行 1 又一份」。
    expect(screen.getAllByTestId('session-history')).toHaveLength(1);
    observer.restore();
  });

  it('两行布局：行 1 有独立「历史」按钮，⋯ 不存在，第二行照旧摊开详情级别与两个开关', async () => {
    renderHost({ initial: 'curr-1', sparkii, store });
    await waitForAdopted('curr-1');
    const head = screen.getByTestId('chat-panel-head');
    expect(head.dataset.layout).toBe('two-row');
    // 同一个功能不留第二个入口：两行布局没有 ⋯，历史就在行 1。
    expect(within(head).queryByTestId('chat-head-more')).toBeNull();
    expect(within(head).queryByTestId('privacy-lock')).toBeNull();
    const historyButton = within(head).getByTestId('chat-head-history');
    expect(historyButton.closest('.chat-head-row')).toBe(head.querySelector('.chat-head-main'));
    expect(within(head).getByTestId('chat-head-new')).toBeTruthy();
    // 第二行不重复渲染历史/新对话。
    const settings = screen.getByTestId('chat-head-settings');
    expect(within(settings).queryByTestId('chat-head-history')).toBeNull();
    expect(within(settings).queryByTestId('chat-head-new')).toBeNull();

    fireEvent.click(historyButton);
    const menu = screen.getByTestId('chat-head-menu');
    expect(menu.dataset.section).toBe('history');
    expect(within(menu).getByTestId('session-history')).toBeTruthy();
    expect(screen.getAllByTestId('session-history')).toHaveLength(1);
    // 关闭后把焦点还给行 1 的按钮（浮层不是一处「没有归路的入口」）。
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(screen.queryByTestId('chat-head-menu')).toBeNull();
    expect(document.activeElement).toBe(historyButton);
  });

  it('两行布局：两个隐私开关不用展开就在第二行（锁不在，状态也读得到）', async () => {
    renderHost({ initial: 'curr-1', sparkii, store });
    await waitForAdopted('curr-1');
    const settings = screen.getByTestId('chat-head-settings');
    // 不点任何东西就能读到两个开关及其状态 —— 这正是「两行布局不放锁」的前提。
    expect(within(settings).getByRole('button', { name: '我的商机' }).getAttribute('aria-pressed')).toBe('false');
    expect(within(settings).getByRole('button', { name: '我的补充' }).getAttribute('aria-pressed')).toBe('false');
    expect(settings.querySelector('details')).toBeNull();
    expect(settings.querySelector('[hidden]')).toBeNull();
  });
});

describe('2c · 新对话', () => {
  it('走壳层的 newSession()：新会话被采用一次，按钮回到可用', async () => {
    const host = renderHost({ initial: 'curr-1', sparkii, store });
    await waitForAdopted('curr-1');
    let release: (value: { ok: boolean; sessionId?: string }) => void = () => {};
    sparkii.createSession.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));

    fireEvent.click(screen.getByTestId('chat-head-new'));
    // 创建还没回来：按钮 busy（disabled + aria-busy），会话仍是原来那条。
    await waitFor(() => expect((screen.getByTestId('chat-head-new') as HTMLButtonElement).disabled).toBe(true));
    expect(screen.getByTestId('chat-head-new').getAttribute('aria-busy')).toBe('true');
    await act(async () => { release({ ok: true, sessionId: 'fresh-9' }); });
    await waitFor(() => expect(host.control.sessionId).toBe('fresh-9'));
    await waitFor(() => expect((screen.getByTestId('chat-head-new') as HTMLButtonElement).disabled).toBe(false));
    expect(host.actions.newSession).toHaveBeenCalledTimes(1);
    expect(sparkii.createSession).toHaveBeenCalledTimes(1);
    // 新会话有自己的账本（采用时就写下当前开关）。
    expect(files.get(LEDGER('fresh-9'))).toContain('"privateModelAllowed":false');
  });

  it('连点两次只发起一次创建（busy 期间再点直接返回）', async () => {
    const host = renderHost({ initial: 'curr-1', sparkii, store });
    await waitForAdopted('curr-1');
    let release: (value: { ok: boolean; sessionId?: string }) => void = () => {};
    sparkii.createSession.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));

    const button = screen.getByTestId('chat-head-new');
    fireEvent.click(button);
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(sparkii.createSession).toHaveBeenCalled());
    await act(async () => { release({ ok: true, sessionId: 'only-one' }); });
    await waitFor(() => expect(host.control.sessionId).toBe('only-one'));
    expect(host.actions.newSession).toHaveBeenCalledTimes(1);
    expect(sparkii.createSession).toHaveBeenCalledTimes(1);
  });

  it('创建失败：进现有提示通道，当前会话不变，按钮可再点', async () => {
    const host = renderHost({ initial: 'curr-1', sparkii, store });
    await waitForAdopted('curr-1');
    sparkii.createSession.mockImplementationOnce(async () => ({ ok: false }));

    fireEvent.click(screen.getByTestId('chat-head-new'));
    // 失败提示走的是面板既有的 toast 通道。
    await screen.findByText('无法创建对话');
    // 当前会话不变：宿主（侧栏高亮）与面板都退回原来那条，而不是停在「正在准备对话…」。
    await waitFor(() => expect(host.control.sessionId).toBe('curr-1'));
    await waitFor(() => expect((screen.getByTestId('chat-head-new') as HTMLButtonElement).disabled).toBe(false), { timeout: 3000 });
    await waitFor(() => expect((screen.getByTestId('composer-input') as HTMLTextAreaElement).disabled).toBe(false), { timeout: 3000 });
    // 失败不会顺手把旧会话的账本改掉。
    expect(files.get(LEDGER('curr-1'))).toContain('"privateModelAllowed":false');
  });
});

describe('2c · 历史会话：点一条走宿主的采用路径', () => {
  const rows = [
    { id: 'hist-a', title: '上周的对比', firstMessage: '上周的对比', updatedAt: 1_000, pinned: false, archived: false, sortOrder: null, piFile: null },
  ];
  it('先读账本、再交给宿主：focusSession 被调用，且 openChatSession 在账本之后', async () => {
    const order: string[] = [];
    sparkii.listChatSessions.mockResolvedValue(rows);
    const local = sparkii.connectorLocalAction.getMockImplementation()!;
    sparkii.connectorLocalAction.mockImplementation(async (service: string, action: string, args?: Record<string, unknown>) => {
      if (action === 'session.flags.read') order.push(`read:${String((args as { sessionId?: unknown } | undefined)?.sessionId ?? '')}`);
      return local(service, action, args);
    });
    sparkii.openChatSession.mockImplementation(async (sessionId: string) => { order.push(`open:${sessionId}`); return { entries: [] }; });

    const host = renderHost({ initial: 'curr-1', sparkii, store });
    await waitForAdopted('curr-1');
    await openHistory();
    await waitFor(() => expect(historyItems()).toHaveLength(1));
    order.length = 0;
    fireEvent.click(historyItem('hist-a'));

    // 宿主采用路径：restoreFrame → focusSession → 帧上的 sessionId 变了 → 面板才去读这条会话。
    await waitFor(() => expect(host.actions.focus).toHaveBeenCalledWith('hist-a'));
    await waitFor(() => expect(sparkii.openChatSession).toHaveBeenCalledWith('hist-a'));
    const ledgerRead = order.indexOf('read:hist-a');
    const hostRead = order.indexOf('open:hist-a');
    expect(ledgerRead).toBeGreaterThanOrEqual(0);
    // 顺序即证明：账本核对在宿主的会话快照之前发生，不是「先切过去、再补一次检查」。
    expect(ledgerRead).toBeLessThan(hostRead);
    // 账本一致时不该多问一句。
    expect(screen.queryByRole('dialog', { name: '采用这条历史对话' })).toBeNull();
    expect(host.control.sessionId).toBe('hist-a');
  });

  it('隐私账本不一致：先弹采用确认，确认之前不采用（不读那条会话的快照）', async () => {
    sparkii.listChatSessions.mockResolvedValue([
      { id: 'hist-b', title: '开着私有内容的旧会话', firstMessage: 'x', updatedAt: 2_000, pinned: false, archived: false, sortOrder: null, piFile: null },
    ]);
    files.set(LEDGER('hist-b'), JSON.stringify({ privateModelAllowed: true, personalContextAllowed: false, recordedAt: '2026-12-01T00:00:00.000Z' }));
    const host = renderHost({ initial: 'curr-1', sparkii, store });
    await waitForAdopted('curr-1');
    await openHistory();
    await waitFor(() => expect(historyItems()).toHaveLength(1));

    fireEvent.click(historyItem('hist-b'));
    // 点历史项 = 点侧栏那一行：帧先跟着选中（与侧栏一致），采用的判定交给隐私账本。
    await waitFor(() => expect(host.actions.focus).toHaveBeenCalledWith('hist-b'));
    const dialog = await screen.findByRole('dialog', { name: '采用这条历史对话' });
    expect(dialog.textContent).toContain('我的商机');
    // 确认之前：面板没有读这条会话的快照（采用还没发生）。
    expect(sparkii.openChatSession).not.toHaveBeenCalledWith('hist-b');

    fireEvent.click(within(dialog).getByRole('button', { name: '采用并继续' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '采用这条历史对话' })).toBeNull());
    await waitFor(() => expect(sparkii.openChatSession).toHaveBeenCalledWith('hist-b'));
    expect(screen.getByRole('button', { name: '我的商机' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('列表按最近使用倒序，每行是 标题 + 相对时间 + 最后用过的上下文', async () => {    const now = Date.now();
    sparkii.listChatSessions.mockResolvedValue([
      { id: 'hist-old', title: '两天前那条', firstMessage: 'x', updatedAt: now - 2 * 86_400_000, pinned: false, archived: false, sortOrder: null, piFile: null },
      { id: 'hist-fresh', title: '刚聊过的', firstMessage: 'x', updatedAt: now - 30_000, pinned: false, archived: false, sortOrder: null, piFile: null },
      { id: 'hist-mid', title: '上午那条', firstMessage: 'x', updatedAt: now - 10 * 60_000, pinned: false, archived: false, sortOrder: null, piFile: null },
    ]);
    files.set(LEDGER('hist-fresh'), JSON.stringify({ privateModelAllowed: false, personalContextAllowed: false, recordedAt: '', lastContext: { mode: 'tender', tenderId: DEMO_TENDER_ID } }));
    files.set(LEDGER('hist-mid'), JSON.stringify({ privateModelAllowed: false, personalContextAllowed: false, recordedAt: '', lastContext: { mode: 'tender', tenderId: 'deleted-tender' } }));
    // hist-old 是没写过 lastContext 的老记录。

    renderHost({ initial: 'curr-1', sparkii, store });
    await waitForAdopted('curr-1');
    await screen.findByText(DEMO_TENDER_TITLE);
    await openHistory();
    await waitFor(() => expect(historyItems()).toHaveLength(3));

    // 倒序：宿主给的行顺序无关，面板按最近使用排。
    expect(historyItems().map((item) => item.dataset.sessionId)).toEqual(['hist-fresh', 'hist-mid', 'hist-old']);
    // 相对时间（壳层侧栏同一份口径）。
    expect(historyItem('hist-fresh').textContent).toContain('刚刚');
    expect(historyItem('hist-mid').textContent).toContain('10 分钟前');
    // lastContext 的三种显示：可用标题 / 已不可用 / 老记录未知。
    expect(historyItem('hist-fresh').textContent).toContain(`商机：${DEMO_TENDER_TITLE}`);
    expect(historyItem('hist-mid').textContent).toContain('某商机（已不可用）');
    expect(historyItem('hist-old').textContent).toContain('未知');
    // 没有 lastContext 的会话不许被默认成「当前列表」——那是替它编历史。
    expect(historyItem('hist-old').textContent).not.toContain('当前列表');
  });

  it('历史项的 Enter 要过 isComposing 守卫：组字中的 Enter 不开会话', async () => {
    sparkii.listChatSessions.mockResolvedValue(rows);
    const host = renderHost({ initial: 'curr-1', sparkii, store });
    await waitForAdopted('curr-1');
    await openHistory();
    await waitFor(() => expect(historyItems()).toHaveLength(1));
    // 输入法组字中的 Enter 是「确认候选」：事件被拦下（preventDefault），不触发打开。
    expect(fireEvent.keyDown(historyItem('hist-a'), { key: 'Enter', isComposing: true })).toBe(false);
    expect(host.actions.focus).not.toHaveBeenCalled();
    // 不在组字中的 Enter 不被拦（原生按钮的默认行为归浏览器）。
    expect(fireEvent.keyDown(historyItem('hist-a'), { key: 'Enter' })).toBe(true);
  });
});

describe('2c · lastContext 落账（不落对话行）', () => {
  it('切换上下文写一次：账本里多一个 lastContext，隐私两个开关原样留着', async () => {
    renderHost({ initial: 'curr-1', sparkii, store });
    await waitForAdopted('curr-1');
    await waitFor(() => expect(files.get(LEDGER('curr-1'))).toContain('"privateModelAllowed":false'));

    fireEvent.click(screen.getByTestId('context-chip'));
    fireEvent.click(within(screen.getByTestId('context-chip-menu')).getByRole('menuitemradio', { name: /不带上下文/ }));

    await waitFor(() => expect(files.get(LEDGER('curr-1'))).toContain('"lastContext":{"mode":"none"}'));
    const record = JSON.parse(files.get(LEDGER('curr-1'))!);
    expect(record.privateModelAllowed).toBe(false);
    expect(record.personalContextAllowed).toBe(false);
    // 不落对话行：既不发 prompt，也没有别的会话记录被写。
    expect(sparkii.promptSession).not.toHaveBeenCalled();
    expect([...files.keys()].filter((path) => path.startsWith('privacy/session-flags/'))).toEqual([LEDGER('curr-1')]);
  });

  it('打开某条商机 → lastContext 记成 tender + 商机 id', async () => {
    renderHost({ initial: 'curr-1', sparkii, store });
    await waitForAdopted('curr-1');
    fireEvent.click(await screen.findByText(DEMO_TENDER_TITLE));
    await waitFor(() => expect(files.get(LEDGER('curr-1'))).toContain(`"lastContext":{"mode":"tender","tenderId":"${DEMO_TENDER_ID}"}`));
  });
});

describe('2c · 切换会话清理视图快照', () => {
  it('切到另一条会话时向旧会话发 view.clear', async () => {
    const host = renderHost({ initial: 'curr-1', sparkii, store });
    await waitForAdopted('curr-1');
    await waitFor(() => expect(sparkii.connectorLocalAction.mock.calls.some((call) => call[1] === 'view.snapshot' && call[3] === 'curr-1')).toBe(true), { timeout: 3000 });
    act(() => host.control.switchTo('next-1'));
    await waitFor(() => expect(sparkii.connectorLocalAction.mock.calls.some((call) => call[1] === 'view.clear' && call[3] === 'curr-1')).toBe(true));
  });
});

describe('2c · 面板仍然是一张卡片', () => {
  it('打开历史不改变面板的开合与其它状态', async () => {
    renderHost({ initial: 'curr-1', sparkii, store });
    await waitForAdopted('curr-1');
    expect(panel().className).toContain('chat-open');
    await openHistory();
    expect(panel().className).toContain('chat-open');
    expect(screen.getByRole('button', { name: '收起聊天' })).toBeTruthy();
  });
});
