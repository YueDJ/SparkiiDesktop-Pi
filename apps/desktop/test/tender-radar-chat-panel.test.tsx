/**
 * 招标雷达 · 聊天面板 = 默认收起的浮动卡片。
 *
 * 这里只测「行为与状态」，几何（scrollWidth / 卡片盒 / tab 序实测 / 遮挡）由
 * docs/superpowers/reports/shots/2026-12-12-chat-panel/evidence.mjs 在真实 Electron + CDP 里量，
 * 因为 jsdom 不跑容器查询、也没有布局。分工：
 *   - 本文件：默认收起、开关、Esc / 点外部 / ×、aria-expanded、inert、焦点归还、持久化、未读圆点、IME。
 *   - evidence.mjs：900 / 1440 / 1920 三档的 scrollWidth、卡片几何、Tab 序、加载更多未被遮挡、scrollHeight。
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TenderRadarMockTransport } from '@sparkii/connectors/src/tender-radar/index.js';
import TenderRadarSurface, { CHAT_OPEN_STORAGE_KEY } from '../agents/tender-radar/surface/index.js';
import { ApprovalInboxProvider } from '../src/trust/ApprovalInbox.js';
import { RadarApi } from '../agents/tender-radar/surface/api-client.js';
import { PersonalStore } from '../agents/tender-radar/surface/personal-store.js';
import { installMemoryStorage } from './fixtures/memory-storage.js';
import type { AgentSurfaceProps } from '../src/surface/contract.js';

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

/** 主进程的最小替身：会话快照 + chat-event 广播，够本文件用。 */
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
 * 显式装一个内存 Storage（apps/desktop/test/fixtures/memory-storage.ts）。
 * 不依赖环境自带一个全局 localStorage：Node 26 把它注册成实验性全局后，jsdom 不再铺自己那份，
 * 同一份测试在那台机器上就挂在 `Cannot read properties of undefined (reading 'clear')`。
 */
let storage: Storage;
beforeEach(() => {
  // 开关落在 localStorage 上：每个用例从一个「第一次进这个页面」的浏览器开始。
  storage = installMemoryStorage();
  mockWindow();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('聊天面板 · 默认收起', () => {
  it('首次进页面只有 FAB：没有卡片、aria-expanded=false、面板 inert', async () => {
    renderSurface();
    await waitForShell();
    expect(fab().getAttribute('aria-expanded')).toBe('false');
    expect(fab().getAttribute('aria-controls')).toBe('radar-chat-panel');
    expect(panel().className).not.toContain('chat-open');
    expect(panel().hasAttribute('inert')).toBe(true);
    expect(panel().getAttribute('data-state')).toBe('closed');
    expect(screen.queryByTestId('chat-unread')).toBeNull();
    // 首屏不抢焦点：焦点没有被那个「曾经打开过」的守卫误触发。
    expect(document.activeElement).not.toBe(fab());
  });

  it('点 FAB 出卡片，焦点进输入框；再点 × 收起，焦点回到 FAB', async () => {
    renderSurface();
    await waitForShell();
    fireEvent.click(fab());
    expect(panel().className).toContain('chat-open');
    expect(fab().getAttribute('aria-expanded')).toBe('true');
    expect(panel().hasAttribute('inert')).toBe(false);
    expect(panel().getAttribute('data-state')).toBe('open');
    expect(document.activeElement).toBe(screen.getByTestId('composer-input'));

    fireEvent.click(screen.getByRole('button', { name: '收起聊天' }));
    expect(panel().className).not.toContain('chat-open');
    expect(fab().getAttribute('aria-expanded')).toBe('false');
    // CSS 藏起来时 focus() 是空操作——所以 FAB 的显隐必须由 state 决定，焦点才真的回得来。
    expect(document.activeElement).toBe(fab());
  });

  it('Escape 收起并归还焦点，输入法组字中的 Escape 不关面板', async () => {
    renderSurface();
    await waitForShell();
    fireEvent.click(fab());
    // 输入法候选里的 Esc 只取消候选：两条组字标记都算。
    fireEvent.keyDown(window, { key: 'Escape', isComposing: true });
    fireEvent.keyDown(window, { key: 'Escape', keyCode: 229 });
    expect(panel().className).toContain('chat-open');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(panel().className).not.toContain('chat-open');
    expect(document.activeElement).toBe(fab());
  });

  it('点面板外收起，点面板内与浮层（对话框 / toast）不算外部', async () => {
    renderSurface();
    await waitForShell();
    fireEvent.click(fab());
    fireEvent.pointerDown(screen.getByTestId('composer-input'));
    expect(panel().className).toContain('chat-open');

    // 抽屉浮在面板之上：在它里面点一下，不该顺手把面板关掉。
    fireEvent.click(screen.getByRole('button', { name: '手动添加商机' }));
    const dialog = screen.getByRole('dialog', { name: '手动添加商机' });
    fireEvent.pointerDown(dialog);
    expect(panel().className).toContain('chat-open');
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '手动添加商机' })).toBeNull());
    expect(panel().className).toContain('chat-open');

    fireEvent.pointerDown(document.querySelector('.radar-content')!);
    expect(panel().className).not.toContain('chat-open');
  });

  it('收起态不在 tab 序：面板整棵子树 inert（焦点与 Tab 都进不去）', async () => {
    renderSurface();
    await waitForShell();
    expect(panel().hasAttribute('inert')).toBe(true);
    // inert 的语义就是「子树既不可聚焦也不可交互」：面板里所有可聚焦控件都在它的子树里。
    const focusables = panel().querySelectorAll('button, input, textarea, select, a[href], [tabindex]');
    expect(focusables.length).toBeGreaterThan(0);
    for (const node of focusables) expect(panel().contains(node)).toBe(true);
    fireEvent.click(fab());
    expect(panel().hasAttribute('inert')).toBe(false);
  });

  it('关掉面板后焦点落到 FAB：关闭那一刻 FAB 已经恢复可聚焦', async () => {
    renderSurface();
    await waitForShell();
    fireEvent.click(fab());
    fireEvent.keyDown(window, { key: 'Escape' });
    const launcher = fab();
    expect(document.activeElement).toBe(launcher);
    expect(launcher.hasAttribute('inert')).toBe(false);
  });
});

describe('聊天面板 · 状态持久化', () => {
  it('记住上次的开关：展开后重新进页面仍然是展开的', async () => {
    const first = renderSurface();
    await waitForShell();
    fireEvent.click(fab());
    expect(storage.getItem(CHAT_OPEN_STORAGE_KEY)).toBe('open');
    first.unmount();

    renderSurface();
    await waitForShell();
    expect(panel().className).toContain('chat-open');
    expect(fab().getAttribute('aria-expanded')).toBe('true');
  });

  it('收起也会被记住：下次进页面还是收起', async () => {
    const first = renderSurface();
    await waitForShell();
    fireEvent.click(fab());
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(storage.getItem(CHAT_OPEN_STORAGE_KEY)).toBe('closed');
    first.unmount();

    renderSurface();
    await waitForShell();
    expect(panel().className).not.toContain('chat-open');
    expect(panel().hasAttribute('inert')).toBe(true);
    expect(document.activeElement).not.toBe(fab());
  });
});

describe('聊天面板 · 未读圆点', () => {
  it('进页面铺底的历史快照不算未读', async () => {
    const { sparkii } = mockWindow();
    sparkii.openChatSession.mockResolvedValue({
      entries: [{ type: 'message', message: { role: 'user', content: [{ type: 'text', text: '上周问过的商机' }] } }],
    });
    renderSurface();
    await screen.findByText('上周问过的商机');
    expect(screen.queryByTestId('chat-unread')).toBeNull();
  });

  it('收起期间来了新消息才点亮，展开即视为已读', async () => {
    const { sparkii, listeners } = mockWindow();
    sparkii.openChatSession.mockResolvedValue({
      entries: [{ type: 'message', message: { role: 'user', content: [{ type: 'text', text: '这条商机值得跟吗' }] } }],
    });
    renderSurface();
    await screen.findByText('这条商机值得跟吗');
    expect(screen.queryByTestId('chat-unread')).toBeNull();

    act(() => {
      listeners['chat-event']?.forEach((listener) => listener({
        sessionId: 'session-1',
        type: 'message_start',
        message: { role: 'assistant', content: [{ type: 'text', text: '新答复' }] },
      }));
    });
    await waitFor(() => expect(screen.getByTestId('chat-unread')).toBeTruthy());
    // 只有圆点，不显示数字。
    expect(screen.getByTestId('chat-unread').textContent).toBe('');

    fireEvent.click(fab());
    expect(screen.queryByTestId('chat-unread')).toBeNull();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('chat-unread')).toBeNull();

    // 再收起期间来一条新条目（另一条消息，不是同一条流式回复的下一段）：重新点亮。
    act(() => {
      listeners['chat-event']?.forEach((listener) => listener({
        sessionId: 'session-1',
        type: 'entry_appended',
        entry: { type: 'message', message: { role: 'user', content: [{ type: 'text', text: '还有一句' }] } },
      }));
    });
    await waitFor(() => expect(screen.getByTestId('chat-unread')).toBeTruthy());
  });
});

describe('聊天面板 · 样式契约', () => {
  const css = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '..', 'agents/tender-radar/surface/radar.css'), 'utf8');

  it('宽度规则：容器 ≥900 固定 420，<900 是 96% 且不再受 420 上限', () => {
    const rule = /\.chat-panel\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(rule).toContain('position:absolute');
    // 窄档就是基础规则：96%，没有 420 上限压在上面。
    expect(rule).toContain('width:96%');
    expect(rule).not.toContain('max-width');
    expect(rule).toContain('max-height:76vh');
    expect(rule).toContain('border-radius:var(--r-overlay)');
    expect(rule).toContain('box-shadow:var(--shadow-md)');
    // top 与 bottom 都设：只设 top 时卡片下方的空白会变成「点外部关闭」的热区。
    expect(rule).toContain('top:16px');
    expect(rule).toContain('bottom:16px');
    // 收起态不占位，也不再是 flex 兄弟（不挤压正文）。
    expect(rule).not.toContain('flex:0 0 420px');
    // 宽档是单独的容器查询，两档不叠加。
    expect(css).toMatch(/@container \(min-width:900px\)\s*\{\s*\.chat-panel\s*\{[^}]*width:420px/);
    // 定位基准是工作区，不是整个页面。
    expect(css).toMatch(/\.radar-workspace\s*\{[^}]*position:relative/);
  });

  it('头部两行断点看卡片实际宽度（不是窗口）：一行/两行由 React 按测量值决定', () => {
    // 头部两种布局的控件集合不同（锁 / ⋯ 只在一行，开关在两行），所以不能靠 CSS 藏一半：
    // 藏起来的那一份仍在 DOM、仍在 Tab 序里。断点写在 surface 里，值 520。
    expect(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '..', 'agents/tender-radar/surface/index.tsx'), 'utf8'))
      .toContain('CHAT_TWO_ROW_MIN_WIDTH = 520');
    // CSS 里不得再出现“按窗口宽度断头部”的写法。
    expect(css).not.toMatch(/@media[^{]*min-width[^{]*\.chat-panel-head/);
  });

  // 变异探针验证过（docs/operations/mutation-audit.md）——重写这个用例后需要重新探针。
  it('收起态用 visibility + 位移，不用 display:none（聊天里的测量必须活着）', () => {
    const rule = /\.chat-panel\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(rule).toContain('visibility:hidden');
    expect(rule).toContain('opacity:0');
    expect(rule).toContain('transform:translateY');
    expect(rule).not.toContain('display:none');
    expect(css).toMatch(/\.chat-panel\.chat-open\s*\{[^}]*visibility:visible/);
  });

  it('FAB 显隐由 state 决定：没有 .chat-open + .chat-fab 的兄弟选择器', () => {
    expect(css).not.toMatch(/\.chat-open\s*\+\s*\.chat-fab/);
    // 常驻渲染 + inert：收起后焦点才真的回得来。
    expect(css).toMatch(/\.chat-fab\[inert\]\s*\{[^}]*opacity:0/);
  });

  it('底部让位只有一个 76px：列表、详情报告与 toast 都读同一个变量', () => {
    expect(css).toContain('--fab-clearance:76px');
    expect((css.match(/76px/g) ?? []).length).toBe(1);
    expect(css).toMatch(/\.radar-content\s*\{[^}]*padding:20px 22px var\(--fab-clearance\)/);
    expect(css).toMatch(/\.report-wrap\s*\{[^}]*padding:22px 26px var\(--fab-clearance\)/);
    expect(css).toMatch(/\.toast\s*\{[^}]*bottom:calc\(var\(--fab-clearance\) \+ 12px\)/);
    // FAB 的位置不动。
    expect(css).toMatch(/\.chat-fab\s*\{[^}]*bottom:16px/);
  });

  it('容器查询里不再有面板的显隐规则（<1440 与 ≥1440 同一套行为）', () => {
    const container = /@container \(max-width:1439px\)\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? '';
    expect(container).not.toContain('.chat-panel');
    expect(container).not.toContain('.chat-fab');
  });
});
