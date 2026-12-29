/**
 * 聊天面板 2b：头部重构 + 上下文切换。
 *
 * 这里测的是“行为与状态”：三态锁的三种形状（不是只换颜色）、隐私浮层的焦点落点、
 * 上下文 chip 的三项与切换后的界面分隔行（不落库、不进 prompt、不进快照）、
 * `contextMode:'none'` 的快照是“推空内容”而不是“停推”、以及两行断点按卡片宽度。
 *
 * 几何（真实布局下的行数、卡片宽 420 / 96%）由
 * docs/superpowers/reports/shots/2026-12-12-chat-panel-2b/evidence.mjs 在真实 Electron + CDP 里量：
 * jsdom 没有布局，`ResizeObserver` 是下面那个可手动推宽度的替身。
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TenderRadarMockTransport } from '@sparkii/connectors/src/tender-radar/index.js';
import TenderRadarSurface from '../agents/tender-radar/surface/index.js';
import { ApprovalInboxProvider } from '../src/trust/ApprovalInbox.js';
import { RadarApi } from '../agents/tender-radar/surface/api-client.js';
import { PersonalStore } from '../agents/tender-radar/surface/personal-store.js';
import type { AgentSurfaceProps } from '../src/surface/contract.js';
import { installMemoryStorage } from './fixtures/memory-storage.js';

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

function mockWindow() {
  const listeners: Record<string, Set<(payload: unknown) => void>> = {};
  const sparkii = {
    createSession: vi.fn(async () => ({ ok: true, sessionId: 'session-1' })),
    promptSession: vi.fn(async () => ({ ok: true })),
    abortChat: vi.fn(async () => ({ ok: true })),
    isolateSession: vi.fn(async () => ({ ok: true })),
    connectorValidateTarget: vi.fn(async () => ({ ok: true })),
    connectorGetConfig: vi.fn(async () => ({ ok: true as const, configured: true, mode: 'live' as const })),
    connectorSaveConfig: vi.fn(async () => ({ ok: true as const, configured: true, mode: 'live' as const })),
    connectorLocalAction: vi.fn(async () => ({ ok: true as const, data: { revision: 1 } })),
    openAgentWithContext: vi.fn(async () => ({ ok: true, sessionId: 'bid-session' })),
    completeText: vi.fn(),
    on: vi.fn((channel: string, listener: (payload: unknown) => void) => {
      (listeners[channel] ??= new Set()).add(listener);
      return () => { listeners[channel]?.delete(listener); };
    }),
    openChatSession: vi.fn(async () => ({ entries: [] as unknown[] })),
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
    agentDataRead: vi.fn(async () => ({ ok: false as const, error: 'missing' })),
    agentDataWrite: vi.fn(async () => ({ ok: true as const })),
    openAttachmentFile: vi.fn(async () => ({ ok: true as const, path: 'C:/tmp/x' })),
    listPendingApprovals: vi.fn(async () => []),
    decideApproval: vi.fn(async () => ({ ok: true as const, status: 'approved' as const })),
  };
  (window as unknown as { sparkii: unknown }).sparkii = sparkii;
  return { sparkii, listeners };
}

function renderSurface() {
  const api = (window as unknown as { sparkii: never }).sparkii;
  return render(
    <ApprovalInboxProvider api={api}>
      <TenderRadarSurface {...props} radarApi={new RadarApi({}, new TenderRadarMockTransport())} personalStore={new PersonalStore()} />
    </ApprovalInboxProvider>,
  );
}

const panel = () => screen.getByTestId('radar-chat');
const fab = () => screen.getByRole('button', { name: '打开聊天' });
const waitForShell = async () => { await screen.findByTestId('mock-badge'); };

/**
 * jsdom 没有 ResizeObserver：给面板一个可以手动推宽度的替身。
 * 两行断点读的是“卡片实际宽度”而不是窗口宽度，所以测试也是推卡片宽度。
 */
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

async function openPanel(width?: number) {
  const observer = stubResizeObserver();
  renderSurface();
  await waitForShell();
  if (width !== undefined) observer.push(width);
  fireEvent.click(fab());
  return observer;
}

const lock = () => screen.getByTestId('privacy-lock');
const shacklePath = () => lock().querySelector('[data-part="shackle"]')!.getAttribute('d');
const bodyPath = () => lock().querySelector('[data-part="body"]')!.getAttribute('d');

beforeEach(() => {
  // 面板开关落在 localStorage 上：装一份显式内存实现，不依赖运行环境带不带全局 localStorage
  // （Node 26 把它注册成实验性全局后，jsdom 不再铺自己那份）。
  installMemoryStorage();
  mockWindow();
});
afterEach(() => {
  cleanup();
  delete (globalThis as unknown as { ResizeObserver?: unknown }).ResizeObserver;
  vi.unstubAllGlobals();
});

describe('头部 · 三态锁（窄卡片）', () => {
  it('三种形状真的不同：闭合的锁梁落到锁体，半开缺一条腿，打开时锁梁整体抬起', async () => {
    const observer = await openPanel(480);
    expect(lock().dataset.shape).toBe('closed');
    const closed = shacklePath()!;
    expect(closed).toContain('v3');
    expect(bodyPath()).toBe('M5 10h14v10H5V10Z');

    fireEvent.click(lock());
    const menu = screen.getByTestId('chat-head-menu');
    expect(menu.dataset.section).toBe('privacy');
    // 点锁 → 隐私明细展开，焦点落在第一个开关上（不是浮层第一项、也不是容器）。
    expect(document.activeElement).toBe(within(menu).getByRole('button', { name: '我的商机' }));
    fireEvent.click(within(menu).getByRole('button', { name: '我的商机' }));
    await waitFor(() => expect(lock().dataset.shape).toBe('half'));
    const half = shacklePath()!;
    // 半开：右侧锁腿缺失，锁梁与锁体之间留一道缺口 —— 形状差异，不是只换颜色。
    expect(half).not.toContain('v3');
    expect(half).not.toBe(closed);

    fireEvent.click(within(screen.getByTestId('chat-head-menu')).getByRole('button', { name: '我的补充' }));
    await waitFor(() => expect(lock().dataset.shape).toBe('open'));
    const open = shacklePath()!;
    expect(open).not.toBe(half);
    expect(open).not.toBe(closed);
    // 打开：锁梁整体抬起，两条腿都不落在锁体上；锁体也矮一截。
    expect(open).toContain('M8 6V5');
    expect(bodyPath()).toBe('M5 12h14v8H5V12Z');
    observer.restore();
  });

  it('aria-label 与 title 写出两个开关的实际值，且状态变化会播报一次', async () => {
    await openPanel(480);
    expect(lock().getAttribute('aria-label')).toBe('私有数据未进模型 · 个人上下文关闭');
    expect(lock().getAttribute('title')).toContain('我的商机进入模型：关');
    expect(lock().getAttribute('title')).toContain('个人上下文：关');
    expect(screen.getByTestId('privacy-announcement').textContent).toBe('');

    fireEvent.click(lock());
    fireEvent.click(within(screen.getByTestId('chat-head-menu')).getByRole('button', { name: '我的商机' }));
    await waitFor(() => expect(lock().dataset.shape).toBe('half'));
    expect(lock().getAttribute('aria-label')).toBe('私有数据可进模型 · 个人上下文关闭');
    expect(lock().getAttribute('title')).toContain('我的商机进入模型：开');
    expect(lock().getAttribute('title')).toContain('个人上下文：关');
    await waitFor(() => expect(screen.getByTestId('privacy-announcement').textContent).toBe('我的商机进入模型已开启'));

    fireEvent.click(within(screen.getByTestId('chat-head-menu')).getByRole('button', { name: '我的补充' }));
    await waitFor(() => expect(lock().dataset.shape).toBe('open'));
    expect(lock().getAttribute('aria-label')).toBe('私有数据可进模型 · 个人上下文开启');
    await waitFor(() => expect(screen.getByTestId('privacy-announcement').textContent).toBe('个人上下文已开启'));

    fireEvent.click(within(screen.getByTestId('chat-head-menu')).getByRole('button', { name: '我的补充' }));
    await waitFor(() => expect(lock().dataset.shape).toBe('half'));
    await waitFor(() => expect(screen.getByTestId('privacy-announcement').textContent).toBe('个人上下文已关闭'));
  });

  it('隐私明细浮层里 Esc 关闭并归还焦点，输入法组字中的 Esc 不关闭', async () => {
    await openPanel(480);
    fireEvent.click(lock());
    expect(screen.getByTestId('chat-head-menu')).toBeTruthy();
    // 组字中的 Esc 是取消候选：两条组字标记都算。
    fireEvent.keyDown(screen.getByTestId('chat-head-menu'), { key: 'Escape', isComposing: true });
    fireEvent.keyDown(screen.getByTestId('chat-head-menu'), { key: 'Escape', keyCode: 229 });
    expect(screen.getByTestId('chat-head-menu')).toBeTruthy();
    expect(panel().className).toContain('chat-open');
    fireEvent.keyDown(screen.getByTestId('chat-head-menu'), { key: 'Escape' });
    expect(screen.queryByTestId('chat-head-menu')).toBeNull();
    expect(document.activeElement).toBe(lock());
    // 关闭浮层不能顺手把整张面板关掉。
    expect(panel().className).toContain('chat-open');
  });
});

describe('头部 · 布局断点按卡片宽度', () => {
  it('卡片 <520 一行：对话 · chip · 锁 · ⋯；开关不在 DOM 里', async () => {
    await openPanel(480);
    const head = screen.getByTestId('chat-panel-head');
    expect(head.dataset.layout).toBe('one-row');
    expect(head.querySelectorAll('.chat-head-row')).toHaveLength(1);
    expect(within(head).getByText('对话')).toBeTruthy();
    expect(screen.getByTestId('context-chip')).toBeTruthy();
    expect(screen.getByTestId('privacy-lock')).toBeTruthy();
    expect(screen.getByTestId('chat-head-more')).toBeTruthy();
    // 新对话按钮两种布局都在行 1；历史在一行布局里只在 ⋯ 里，没有第二个入口。
    expect(screen.getByTestId('chat-head-new')).toBeTruthy();
    expect(screen.queryByTestId('chat-head-history')).toBeNull();
    expect(screen.queryByTestId('chat-head-settings')).toBeNull();
    // 不做“CSS 藏起来的一份”：开关只在锁/⋯ 的浮层里渲染。
    expect(screen.queryByRole('button', { name: '我的商机' })).toBeNull();
  });

  it('卡片 ≥520 两行：第二行是详情级别 + 两个隐私开关；锁与 ⋯ 都不渲染（同一功能不留第二个入口）', async () => {
    await openPanel(600);
    const head = screen.getByTestId('chat-panel-head');
    expect(head.dataset.layout).toBe('two-row');
    expect(head.querySelectorAll('.chat-head-row')).toHaveLength(2);
    const settings = screen.getByTestId('chat-head-settings');
    expect(within(settings).getByText('详情级别')).toBeTruthy();
    expect(within(settings).getByTestId('chat-head-detail')).toBeTruthy();
    expect(within(settings).getByRole('button', { name: '我的商机' })).toBeTruthy();
    expect(within(settings).getByRole('button', { name: '我的补充' })).toBeTruthy();
    // 两行布局里开关就在第二行：锁退场（它要说的那句话已经由两个开关说了）。
    expect(screen.queryByTestId('privacy-lock')).toBeNull();
    // 第二行就是设置区，所以不再有 ⋯：同一个功能不留第二个入口。
    expect(screen.queryByTestId('chat-head-more')).toBeNull();
    expect(screen.queryByTestId('chat-head-menu')).toBeNull();
    // 历史在两行布局里是行 1 的独立按钮（不再藏在 ⋯ 里，而 ⋯ 已经不渲染）。
    expect(screen.getByTestId('chat-head-history')).toBeTruthy();
    expect(screen.getByTestId('chat-head-new')).toBeTruthy();
  });

  it('两行布局界面上不摆半句话：完整说明进 title 与 aria-describedby，一字不删', async () => {
    await openPanel(600);
    const settings = screen.getByTestId('chat-head-settings');
    const detail = within(settings).getByTestId('privacy-detail');
    // 界面上没有那半句被截断的话（没有可见的说明段落）。
    expect(detail.querySelector('.chat-head-note')).toBeNull();
    const note = within(settings).getByTestId('privacy-detail-note');
    expect(note.className).toContain('ui-sr-only');
    // 一字不删：完整说明就在这条隐藏说明里，并挂在两个开关的 aria-describedby 上。
    expect(note.textContent).toBe('「商机」让模型读到我的私有商机；「补充」让本地批注与联系线索作为上下文。两个都关时模型只读团队数据，且不会把私有内容写进快照。');
    for (const label of ['我的商机', '我的补充']) {
      expect(within(settings).getByRole('button', { name: label }).getAttribute('aria-describedby')).toBe(note.id);
    }
    // 每个开关自己的 title 也写清它关掉之后会发生什么。
    expect(within(settings).getByRole('button', { name: '我的商机' }).getAttribute('title'))
      .toContain('关闭后模型只读团队数据');
    expect(within(settings).getByRole('button', { name: '我的补充' }).getAttribute('title'))
      .toContain('关闭后模型读不到我的补充');
  });

  it('量不到卡片宽度时按两行画：隐私开关不会先被藏进浮层', async () => {
    renderSurface();
    await waitForShell();
    fireEvent.click(fab());
    expect(screen.getByTestId('chat-panel-head').dataset.layout).toBe('two-row');
    expect(screen.getByRole('button', { name: '我的商机' })).toBeTruthy();
  });

  it('⋯ 菜单放详情级别与隐私明细（两个开关 + 说明文字）', async () => {
    await openPanel(480);
    fireEvent.click(screen.getByTestId('chat-head-more'));
    const menu = screen.getByTestId('chat-head-menu');
    expect(menu.dataset.section).toBe('all');
    expect(within(menu).getByTestId('chat-head-detail')).toBeTruthy();
    expect(within(menu).getByTestId('privacy-detail')).toBeTruthy();
    expect(within(menu).getByRole('button', { name: '我的商机' })).toBeTruthy();
    expect(within(menu).getByRole('button', { name: '我的补充' })).toBeTruthy();
    expect(menu.textContent).toContain('「商机」让模型读到我的私有商机');
    // 一行布局里历史也在这同一个入口里（历史 / 详情级别 / 隐私明细）。
    expect(within(menu).getByTestId('session-history')).toBeTruthy();
  });
});

describe('上下文 chip', () => {
  it('三项可选中；选中后消息流出现分隔行，且分隔行不进 prompt、不进快照、不进任何本地写入', async () => {
    const { sparkii } = mockWindow();
    sparkii.openChatSession.mockResolvedValue({
      entries: [{ type: 'message', message: { role: 'user', content: [{ type: 'text', text: '先前的对话' }] } }],
    });
    await openPanel(480);
    await screen.findByText('先前的对话');

    const chip = screen.getByTestId('context-chip');
    expect(chip.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(chip);
    const menu = screen.getByTestId('context-chip-menu');
    const items = within(menu).getAllByRole('menuitemradio');
    expect(items.map((item) => item.dataset.mode)).toEqual(['tender', 'list', 'none']);
    // 没选中商机：「当前商机」是禁用项，不是选完什么都不发生的空项。
    expect((items[0] as HTMLButtonElement).disabled).toBe(true);
    expect(items[1]!.textContent).toMatch(/当前列表：\d+ 条/);
    expect(items[2]!.textContent).toContain('不带上下文');
    // 打开时焦点进第一项（第一项禁用时落到下一个可用项）。
    expect(document.activeElement).toBe(items[1]);

    fireEvent.click(within(menu).getByRole('menuitemradio', { name: /不带上下文/ }));
    await waitFor(() => expect(screen.getByTestId('context-chip').textContent).toContain('不带上下文'));
    expect(screen.queryByTestId('context-chip-menu')).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId('context-chip'));

    const divider = screen.getByTestId('chat-context-divider');
    expect(divider.getAttribute('aria-label')).toBe('不带上下文 · 从下一条消息起生效');
    // 视觉在消息流里：排在“先前的对话”之后。
    const text = screen.getByText('先前的对话');
    expect(text.compareDocumentPosition(divider) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // 送出去的 prompt 只有用户那句话：分隔行不是 SessionEntry，也不进模型上下文。
    fireEvent.change(screen.getByTestId('composer-input'), { target: { value: '现在问一句' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(sparkii.promptSession).toHaveBeenCalled());
    expect(sparkii.promptSession.mock.calls.at(-1)![1]).toBe('现在问一句');
    const wire = JSON.stringify([
      sparkii.promptSession.mock.calls,
      sparkii.agentDataWrite.mock.calls,
      sparkii.connectorLocalAction.mock.calls,
    ]);
    expect(wire).not.toContain('从下一条消息起生效');
    expect(wire).not.toContain('chat-context-divider');
  });

  it('下拉里 Esc 关闭并归还焦点；输入法组字中的 Esc 不关闭', async () => {
    await openPanel(480);
    fireEvent.click(screen.getByTestId('context-chip'));
    const menu = screen.getByTestId('context-chip-menu');
    fireEvent.keyDown(menu, { key: 'Escape', isComposing: true });
    fireEvent.keyDown(menu, { key: 'Escape', keyCode: 229 });
    expect(screen.getByTestId('context-chip-menu')).toBeTruthy();
    // Esc 只关下拉，不关整张面板。
    expect(panel().className).toContain('chat-open');
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(screen.queryByTestId('context-chip-menu')).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId('context-chip'));
    expect(panel().className).toContain('chat-open');
  });

  it('上下键在下拉里移动焦点', async () => {
    await openPanel(480);
    fireEvent.click(screen.getByTestId('context-chip'));
    const menu = screen.getByTestId('context-chip-menu');
    const items = within(menu).getAllByRole('menuitemradio').filter((item) => !(item as HTMLButtonElement).disabled);
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(menu, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(items[0]);
  });

  it('打开商机后 chip 指向当前商机；返回列表再回到当前列表', async () => {
    await openPanel(480);
    fireEvent.click(await screen.findByText('[演示] 某园区直饮水设备采购'));
    await screen.findByRole('heading', { name: '[演示] 某园区直饮水设备采购' });
    expect(screen.getByTestId('context-chip').textContent).toContain('当前商机：');
    fireEvent.click(screen.getByRole('button', { name: '返回列表' }));
    await waitFor(() => expect(screen.getByTestId('context-chip').textContent).toContain('当前列表：'));
  });
});

describe('contextMode 进快照', () => {
  it('列表态无选中：快照带当前列表窗口行与 selected:null，改筛选立即重推', async () => {
    const { sparkii } = mockWindow();
    await openPanel(480);
    const snapshots = () => sparkii.connectorLocalAction.mock.calls
      .filter((call) => call[1] === 'view.snapshot')
      .map((call) => (call[2] as { snapshot: Record<string, unknown> }).snapshot);
    await waitFor(() => expect(snapshots().length).toBeGreaterThan(0));
    const initial = snapshots().at(-1)!;
    expect(initial.contextMode).toBe('list');
    expect(initial.selected).toBeNull();
    expect((initial.visible as unknown[]).length).toBeGreaterThan(0);

    const before = snapshots().length;
    fireEvent.change(screen.getByLabelText('搜索招标公告'), { target: { value: '医院' } });
    await waitFor(() => expect(snapshots().length).toBeGreaterThan(before), { timeout: 3000 });
    const after = snapshots().at(-1)!;
    expect((after.filters as { q?: string }).q).toBe('医院');
    expect((after.visible as unknown[]).length).toBeLessThan((initial.visible as unknown[]).length);
    expect(after.selected).toBeNull();
  });

  it("打开商机后 'tender' 快照仍带 visible[] 与选中项", async () => {
    const { sparkii } = mockWindow();
    await openPanel(480);
    fireEvent.click(await screen.findByText('[演示] 某园区直饮水设备采购'));
    await screen.findByRole('heading', { name: '[演示] 某园区直饮水设备采购' });
    const latest = () => sparkii.connectorLocalAction.mock.calls
      .filter((call) => call[1] === 'view.snapshot')
      .map((call) => (call[2] as { snapshot: Record<string, unknown> }).snapshot).at(-1)!;
    await waitFor(() => expect(latest().contextMode).toBe('tender'), { timeout: 3000 });
    expect(latest().selected).toMatchObject({ id: 'demo-tender-001' });
    expect((latest().visible as unknown[]).length).toBeGreaterThan(0);
  });

  it("'none' 时推空内容：selected=null、visible 为空、计数照留；心跳照发", async () => {
    const { sparkii } = mockWindow();
    // 只截 60 秒那条心跳，别让别的定时器在用例里乱动 DOM。
    const beats: Array<() => void> = [];
    // 只截 60 秒那条心跳；别的间隔（含 waitFor 自己的轮询）照旧走真定时器。
    const realSetInterval = globalThis.setInterval;
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((callback: () => void, ms?: number, ...rest: unknown[]) => {
      if (ms === 60_000) { beats.push(callback); return 0 as unknown as ReturnType<typeof setInterval>; }
      return realSetInterval(callback, ms, ...(rest as [])) as ReturnType<typeof setInterval>;
    }) as never);
    try {
      await openPanel(480);
      const snapshots = () => sparkii.connectorLocalAction.mock.calls
        .filter((call) => call[1] === 'view.snapshot')
        .map((call) => (call[2] as { snapshot: Record<string, unknown> }).snapshot);
      const latest = () => snapshots().at(-1)!;
      await waitFor(() => expect(snapshots().length).toBeGreaterThan(0));
      expect(latest()).toMatchObject({ contextMode: 'list' });
      expect(beats.length).toBeGreaterThan(0);

      fireEvent.click(screen.getByTestId('context-chip'));
      fireEvent.click(within(screen.getByTestId('context-chip-menu')).getByRole('menuitemradio', { name: /不带上下文/ }));

      // 切换立即重推（不等下一个节拍）。
      await waitFor(() => expect(latest()).toMatchObject({ contextMode: 'none' }));
      const afterSwitch = latest();
      expect(afterSwitch.selected).toBeNull();
      expect(afterSwitch.visible).toEqual([]);
      expect(afterSwitch.filters).toEqual({});
      expect(afterSwitch.counts).toBeTruthy();

      // 心跳照发：'none' 是“推空内容”，不是“停推”（停推会让 TTL 过期后变成“没有快照”，
      // 模型就分不清“用户不想给”和“拿不到”）。
      const before = snapshots().length;
      act(() => { beats.forEach((beat) => beat()); });
      await waitFor(() => expect(snapshots().length).toBeGreaterThan(before));
      expect(latest()).toMatchObject({ contextMode: 'none' });
    } finally {
      setIntervalSpy.mockRestore();
    }
  });
});
