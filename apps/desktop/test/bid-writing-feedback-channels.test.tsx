/**
 * 界面反馈渠道（DESIGN.md「界面反馈渠道」）的回归用例。
 *
 * 病灶（真机）：点正文里任一张图的「编辑图源」→ `output/figures/<name>.json`
 * 的原文作为一段普通 DOM 追加到工作台末尾（`.bw-modal-*` 当时一个 CSS 都没有），
 * 页面整体上移、正文里出现一坨裸 JSON。
 *
 * 这里钉三件事：
 *  1. 状态条是**固定槽位**：空着也占位，提示出现/消失不改变页面容器里的一行；
 *  2. 明细（图元源码、长提示）进弹窗 / 浮层，不进正文流；
 *  3. 旧行为有回归断言：图表源 JSON 不再出现在工作台流里。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { render, screen, fireEvent, waitFor, cleanup, act, within } from '@testing-library/react';
import BidWritingSurface from '../agents/bid-writing/surface/index.js';
import { NoticeStack, NoticeToast, PayloadDialog, StatusSlot, looksLikePayload, middleEllipsis, oneLine } from '../shared/feedback/index.js';
import type { AgentSession } from '../src/surface/contract.js';
import type { ProjectFile } from '../agents/bid-writing/surface/project-store.js';

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';

const FIGURE_SPEC = JSON.stringify({
  type: 'architecture',
  title: '总体架构',
  nodes: [{ id: 'a', label: '前置区' }, { id: 'b', label: '应用区' }],
  edges: [{ from: 'a', to: 'b' }],
}, null, 2);

// 渠道样式跟着组件搬到了 `shared/feedback/feedback.css`（标书工作台与雷达共用一份）。
const STYLES = readFileSync(join(__dirname, '..', 'shared', 'feedback', 'feedback.css'), 'utf8');
// 令牌层（`--bw-scrim` 的取值）仍在工作台的 styles.css 里：渠道 CSS 只引用，不重复声明。
const TOKENS = readFileSync(join(__dirname, '..', 'agents', 'bid-writing', 'surface', 'styles.css'), 'utf8');

afterEach(() => {
  cleanup();
  delete (window as any).sparkii;
  localStorage.clear();
});

function projectFixture(): ProjectFile {
  return {
    id: 'bid-1',
    name: '智慧园区投标文件',
    status: 'drafting',
    workspacePath: 'C:/docs/Sparkii/workspaces/bid-writing/glow-fox-k7m',
    knowledgeBases: [],
    chapters: [{ id: '3', title: '技术方案', file: '03-技术方案.md' }],
    progress: { done: 0, total: 1 },
    version: 1,
    createdAt: 1,
    updatedAt: 2,
  };
}

function makeApi() {
  const project = projectFixture();
  const store = new Map<string, string>([
    ['output/manuscript/03-技术方案.md', '方案正文。\n\n![总体架构](figures/arch.png)'],
    ['output/figures/arch.json', FIGURE_SPEC],
  ]);
  return {
    on: vi.fn(() => () => {}),
    listChatSessions: vi.fn().mockResolvedValue([]),
    workspaceRead: vi.fn(async ({ path }: { path: string }) => {
      if (store.has(path)) return { ok: true, op: 'read', path, content: store.get(path) };
      if (path === 'project.json') return { ok: true, op: 'read', path, content: JSON.stringify(project) };
      return { ok: false, code: 'INVALID', reason: 'none' };
    }),
    workspaceWrite: vi.fn(async ({ path, content }: { path: string; content: string }) => {
      store.set(path, content);
      return { ok: true, op: 'write', path };
    }),
    workspaceList: vi.fn().mockResolvedValue({ ok: true, entries: [] }),
    workspaceMkdir: vi.fn().mockResolvedValue({ ok: true }),
    workspaceReadBytes: vi.fn().mockResolvedValue({ ok: true, bytesBase64: PNG_B64 }),
    workspaceWriteBytes: vi.fn().mockResolvedValue({ ok: true }),
    setChatTitle: vi.fn().mockResolvedValue({ ok: true }),
    setSessionKnowledge: vi.fn().mockResolvedValue({ ok: true }),
    listRagDatasets: vi.fn().mockResolvedValue({ ok: true, datasets: [] }),
    createSession: vi.fn().mockResolvedValue({ ok: true, sessionId: 's-new' }),
    allocateAutoWorkspace: vi.fn().mockResolvedValue({ workspacePath: 'C:/docs/Sparkii/workspaces/bid-writing/new' }),
    promptSession: vi.fn().mockResolvedValue({ ok: true }),
    compileDocx: vi.fn().mockResolvedValue({ ok: true, warnings: ['正文引用了不存在的图 fig-9999（第 3 段）'] }),
    getChatState: vi.fn().mockResolvedValue({ steering: [], followUp: [] }),
    getChatSession: vi.fn().mockResolvedValue(null),
    getModelOptions: vi.fn().mockResolvedValue({ defaultModel: null, models: [] }),
    getSettings: vi.fn().mockResolvedValue({}),
    listAgentSkills: vi.fn().mockResolvedValue({ skills: [] }),
    listThinkingLevels: vi.fn().mockResolvedValue([]),
    abortChat: vi.fn().mockResolvedValue({ ok: true, cleared: { steering: [], followUp: [] } }),
    queueMutate: vi.fn().mockResolvedValue({ ok: true }),
    chooseDocument: vi.fn().mockResolvedValue({}),
    readDocumentBytes: vi.fn().mockResolvedValue({ error: 'denied' }),
    store,
  };
}

const actions = {
  newSession: vi.fn(),
  openSession: vi.fn(),
  startWorkflow: vi.fn(),
  review: vi.fn(),
  requestExport: vi.fn(),
  chooseDocument: vi.fn().mockResolvedValue({}),
  readDocumentBytes: vi.fn().mockResolvedValue({ error: 'denied' }),
};

function emptySession(): AgentSession {
  return { entries: [], streaming: false, meta: {} };
}

async function openWorkbench(api: ReturnType<typeof makeApi>) {
  (window as any).sparkii = api;
  render(
    <BidWritingSurface
      agent={{ id: 'bid-writing', name: '标书写作智能体', surfaceType: 'custom' } as any}
      sessionId="s1"
      mode="live"
      session={emptySession()}
      actions={actions as any}
      title="智慧园区投标文件"
    />,
  );
  await screen.findByText('章节大纲');
  await waitFor(() => expect(document.querySelector('.bw-wysiwyg-body')).toBeTruthy());
}

/** 工作台里「参与文档流」的容器快照：这些节点一变，页面就会垂直位移。
 * 浮层（`NoticeStack` / 模态遮罩）是 `position: fixed` 的脱流节点，不计入。 */
function flowSnapshot(): string {
  const flowChildren = (selector: string): number => {
    const node = document.querySelector(selector);
    if (!node) return -1;
    return [...node.children].filter(
      (child) => !child.matches('.bw-notice-stack, .bw-modal-backdrop'),
    ).length;
  };
  return JSON.stringify({
    workbenchChildren: flowChildren('.bw-workbench'),
    columnsChildren: flowChildren('.bw-columns'),
    manuscriptChildren: flowChildren('.bw-manuscript'),
  });
}

describe('反馈渠道 — 码表口径（纯函数）', () => {
  it('认得出裸 JSON / 多行 payload，且不把原文搬进一行摘要', () => {
    expect(looksLikePayload(FIGURE_SPEC)).toBe(true);
    expect(looksLikePayload('{"ok":false,"reason":"render failed"}')).toBe(true);
    expect(looksLikePayload('已导出到「output/final/投标文件.docx」')).toBe(false);
    const line = oneLine(FIGURE_SPEC);
    expect(line).toContain('内容较长');
    expect(line).not.toContain('"nodes"');
  });

  it('摘要里不写动作词（否则会和渠道自己的按钮读成「…查看 详情」）', () => {
    const line = oneLine(FIGURE_SPEC);
    expect(line).not.toContain('详情');
    expect(line).not.toContain('点「');
    expect(line).toMatch(/^内容较长（\d+ 字）$/);
  });

  it('路径中间省略：尾巴留文件名，头留目录', () => {
    const long = 'output/figures/fig-very-long-hyphenated-architecture-name-v2.png.json';
    const shown = middleEllipsis(long, 32);
    expect(shown.length).toBeLessThanOrEqual(32);
    expect(shown).toContain('…');
    expect(shown.startsWith('output/')).toBe(true);
    expect(shown.endsWith('.json')).toBe(true);
    expect(middleEllipsis('output/figures/fig-arch.json')).toBe('output/figures/fig-arch.json');
  });

  it('一句话按上限截断，短句原样保留', () => {
    expect(oneLine('正在重渲 2/5（fig-arch）')).toBe('正在重渲 2/5（fig-arch）');
    const long = '正文里有 1 处残留占位语法（如《技术方案》第 12 行「pending:节能验收截图」），改完再导；这一段是故意写长的一句话，用来保证摘要一定超过七十二个字的软上限，不会被原样铺到状态条上';
    expect(oneLine(long).length).toBeLessThanOrEqual(72);
    expect(oneLine(long).endsWith('…')).toBe(true);
  });
});

describe('反馈渠道 — 固定槽位状态条', () => {
  it('空着也占位：槽位始终在 DOM 里，只有文本变', () => {
    const { rerender } = render(<StatusSlot text="" />);
    const slot = screen.getByTestId('status-slot');
    expect(slot.getAttribute('data-empty')).toBe('true');
    expect(slot.textContent).toBe('');
    rerender(<StatusSlot text="正在导出…" tone="info" />);
    expect(screen.getByTestId('status-slot')).toBe(slot);
    expect(slot.getAttribute('data-empty')).toBe('false');
    expect(slot.textContent).toContain('正在导出…');
  });

  it('payload 型提示只给摘要 + 「详情」按钮（原文交给弹窗，不重复动作词）', () => {
    const onDetail = vi.fn();
    render(<StatusSlot text={FIGURE_SPEC} onDetail={onDetail} />);
    const slot = screen.getByTestId('status-slot');
    expect(slot.textContent).not.toContain('"nodes"');
    // 读起来不能是「…点详情查看 详情」：摘要里没有动作词，动作只有按钮。
    expect(slot.textContent).toMatch(/^内容较长（\d+ 字）详情$/);
    fireEvent.click(screen.getByTestId('status-slot-detail'));
    expect(onDetail).toHaveBeenCalledWith(FIGURE_SPEC);
  });

  it('CSS 契约：槽位定高不换行、浮层 fixed 脱流、遮罩是一层看得见的纱', () => {
    const slot = STYLES.slice(STYLES.indexOf('.bw-status-slot {'));
    expect(slot.split('}')[0]).toContain('height: 18px');
    expect(slot.split('}')[0]).toContain('white-space: nowrap');
    const stack = STYLES.slice(STYLES.indexOf('.bw-notice-stack {'));
    expect(stack.split('}')[0]).toContain('position: fixed');
    const backdrop = STYLES.slice(STYLES.indexOf('.bw-modal-backdrop {'));
    expect(backdrop.split('}')[0]).toContain('position: fixed');
    expect(backdrop.split('}')[0]).toContain('var(--fb-scrim)');
    // 遮罩不能用写文字色合成的淡纱（深色主题下会变成发光的白纱）。
    expect(STYLES).not.toContain('var(--bw-text) 22%, transparent');
    expect(STYLES).not.toContain('var(--fb-text) 22%, transparent');
    // 纱的取值在令牌块里，浅色 0.35–0.5，深色另行覆盖。
    const tokenBlock = TOKENS.slice(TOKENS.indexOf('.bw-root'), TOKENS.indexOf('}', TOKENS.indexOf('.bw-root')) + 1);
    expect(tokenBlock).toMatch(/--bw-scrim: rgb\(15 23 42 \/ 4[05]%\)/);
    expect(TOKENS).toMatch(/\.dark \.bw-root \{ --bw-scrim: rgb\(0 0 0 \/ \d+%\)/);
    // 卡片：surface 底 + 边 + 圆角 + 浮层阴影。
    const card = STYLES.slice(STYLES.indexOf('.bw-modal {'));
    const cardRule = card.split('}')[0];
    expect(cardRule).toContain('background: var(--fb-surface)');
    expect(cardRule).toContain('box-shadow: var(--fb-shadow-overlay)');
    expect(cardRule).toContain('border-radius: var(--fb-r-overlay)');
    expect(cardRule).toContain('padding: 20px');
  });
});

describe('反馈渠道 — 明细进弹窗/浮层，主内容零位移', () => {
  it('点「编辑图源」：图元 JSON 进弹窗，工作台流里不多一行（回归）', async () => {
    const api = makeApi();
    await openWorkbench(api);
    const before = flowSnapshot();
    const edit = await screen.findByText('编辑图源');
    await act(async () => { fireEvent.click(edit); });

    const dialog = await screen.findByTestId('figure-source-dialog');
    // 明细在弹窗里：role=dialog + aria-modal，payload 有复制入口。
    expect(dialog.getAttribute('role')).toBe('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect((screen.getByTestId('figure-source-dialog-payload') as HTMLTextAreaElement).value).toContain('"nodes"');
    expect(screen.getByTestId('figure-source-dialog-copy')).toBeTruthy();

    // 裸 JSON 不在正文流里、也没有新增一个流内兄弟节点。
    expect(document.querySelector('.bw-columns')!.textContent).not.toContain('"nodes"');
    expect(flowSnapshot()).toBe(before);
    // 旧行为（无样式、直接在末尾铺一段块）已经没了：弹窗是脱流的 fixed 遮罩。
    const backdrop = document.querySelector('.bw-modal-backdrop') as HTMLElement;
    expect(backdrop).toBeTruthy();
    expect(backdrop.closest('.bw-columns')).toBeNull();
    // 关掉之后工作台流仍然一模一样。
    fireEvent.click(screen.getByTestId('figure-source-dialog-close'));
    await waitFor(() => expect(screen.queryByTestId('figure-source-dialog')).toBeNull());
    expect(flowSnapshot()).toBe(before);
  });

  it('弹窗标题/路径/提醒按口径：高级、一行路径、≤20 字提醒，没有工程师话', async () => {
    const api = makeApi();
    await openWorkbench(api);
    const edit = await screen.findByText('编辑图源');
    await act(async () => { fireEvent.click(edit); });
    const dialog = await screen.findByTestId('figure-source-dialog');
    expect(dialog.getAttribute('aria-label')).toBe('编辑图源（高级）');
    expect(screen.getByTestId('figure-source-dialog-meta').textContent).toBe('output/figures/arch.json');
    const hint = dialog.querySelector('.bw-modal-hint')!;
    expect(hint.textContent!.length).toBeLessThanOrEqual(20);
    // 给工程师看的那段（categories / series / source）不进用户界面。
    expect(dialog.textContent).not.toContain('categories');
    expect(dialog.textContent).not.toContain('可编辑源文件');
    // 按钮行：复制在左，取消与保存在右。
    const actions = dialog.querySelector('.bw-modal-actions')!;
    const order = [...actions.querySelectorAll('button')].map((b) => b.textContent);
    expect(order[0]).toContain('复制');
    expect(order[order.length - 1]).toContain('保存并重绘');
    expect(order).toContain('取消');
  });

  it('Esc / 点遮罩 / × 都能关；焦点进弹窗，关掉后回到「编辑图源」按钮', async () => {
    const api = makeApi();
    await openWorkbench(api);
    const trigger = (await screen.findByText('编辑图源')) as HTMLButtonElement;
    trigger.focus();
    await act(async () => { fireEvent.click(trigger); });
    const dialog = await screen.findByTestId('figure-source-dialog');
    // 焦点进弹窗（落在代码区，可直接改）。
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(screen.getByTestId('figure-source-dialog-payload'));
    // 打开时背景不滚动。
    expect(document.body.style.overflow).toBe('hidden');

    await act(async () => { fireEvent.keyDown(document, { key: 'Escape' }); });
    await waitFor(() => expect(screen.queryByTestId('figure-source-dialog')).toBeNull());
    // 关掉后：背景恢复滚动，焦点回到触发它的那个按钮（它还在，因为图源编辑不再切源码态）。
    expect(document.body.style.overflow).toBe('');
    expect(document.activeElement).toBe(trigger);

    // 点遮罩关闭。
    await act(async () => { fireEvent.click(trigger); });
    await screen.findByTestId('figure-source-dialog');
    await act(async () => { fireEvent.click(screen.getByTestId('figure-source-dialog-backdrop')); });
    await waitFor(() => expect(screen.queryByTestId('figure-source-dialog')).toBeNull());

    // × 关闭。
    await act(async () => { fireEvent.click(trigger); });
    await screen.findByTestId('figure-source-dialog');
    await act(async () => { fireEvent.click(screen.getByTestId('figure-source-dialog-close')); });
    await waitFor(() => expect(screen.queryByTestId('figure-source-dialog')).toBeNull());
  });

  it('导出提示走浮层：横幅不在三栏流里，页面容器不多一行', async () => {
    const api = makeApi();
    await openWorkbench(api);
    const before = flowSnapshot();
    await act(async () => { fireEvent.click(screen.getByTestId('export-word')); });

    const warnings = await screen.findByTestId('export-warnings');
    expect(warnings.closest('[data-testid="workbench-notices"]')).toBeTruthy();
    expect((warnings.closest('.bw-columns') as HTMLElement | null)).toBeNull();
    expect(flowSnapshot()).toBe(before);
  });

  it('toast 3–6s 自动消失，展开详情时不再抽走', async () => {
    vi.useFakeTimers();
    try {
      const onDismiss = vi.fn();
      const { rerender } = render(
        <NoticeStack>
          <NoticeToast text="已导出到「output/final/投标文件.docx」" ttlMs={1000} onDismiss={onDismiss} />
        </NoticeStack>,
      );
      // ttlMs 被夹到 3s 下界：不许一闪而过，也不许永久挂着。
      vi.advanceTimersByTime(2900);
      expect(onDismiss).not.toHaveBeenCalled();
      vi.advanceTimersByTime(200);
      expect(onDismiss).toHaveBeenCalledTimes(1);
      rerender(
        <NoticeStack>
          <NoticeToast text="已导出" detail={['第一条', '第二条']} ttlMs={1000} onDismiss={onDismiss} />
        </NoticeStack>,
      );
      fireEvent.click(screen.getByTestId('notice-toast-toggle'));
      expect(screen.getByTestId('notice-toast-detail')).toBeTruthy();
      vi.advanceTimersByTime(10_000);
      expect(onDismiss).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('明细弹窗：只读 payload 也能看全文并复制（不走正文流）', async () => {
    // 剪贴板必须真的存在：以前这条用例是在 `navigator.clipboard` 不存在的 jsdom 里跑，
    // 复制静默失败也显示「已复制」——那正是本轮修的缺陷，不能再用它当成功路径。
    Object.assign(navigator, { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
    const onClose = vi.fn();
    try {
      render(
        <PayloadDialog
          open
          title="提示详情"
          summary={FIGURE_SPEC}
          payload={FIGURE_SPEC}
          onClose={onClose}
        />,
      );
      const dialog = screen.getByTestId('payload-dialog');
      expect(dialog.getAttribute('aria-modal')).toBe('true');
      expect(screen.getByTestId('payload-dialog-summary').textContent).not.toContain('"nodes"');
      expect(screen.getByTestId('payload-dialog-payload').textContent).toContain('"nodes"');
      expect(screen.getByTestId('payload-dialog-copy')).toBeTruthy();
      fireEvent.click(screen.getByTestId('payload-dialog-copy'));
      await act(async () => { await Promise.resolve(); });
      expect(screen.getByTestId('payload-dialog-copy').textContent).toBe('已复制');
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(FIGURE_SPEC);
    } finally {
      Object.assign(navigator, { clipboard: undefined });
    }
  });
});

/**
 * 同族缺陷之五：复制走 `copyText().then(...)`，**没有 catch**。
 * 剪贴板拒绝时按钮既不报错也不变——用户以为复制成功，粘出来是空的。
 * 这里钉住：失败必须写在界面上（「复制失败，请手动选择文本复制」），且不留 unhandled rejection。
 */
describe('复制失败要有可见反馈', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function clipboardRejecting() {
    const seen: unknown[] = [];
    const listener = (reason: unknown) => { seen.push(reason); };
    process.on('unhandledRejection', listener);
    Object.assign(navigator, { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('NotAllowedError: 剪贴板被拒绝')) } });
    return {
      seen,
      stop: () => {
        process.off('unhandledRejection', listener);
        Object.assign(navigator, { clipboard: undefined });
      },
    };
  }

  async function flushRejections(): Promise<void> {
    for (let i = 0; i < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  }

  it('明细弹窗：复制失败时按钮上就写着怎么自己复制', async () => {
    const tracker = clipboardRejecting();
    try {
      render(<PayloadDialog open title="提示详情" payload={FIGURE_SPEC} onClose={vi.fn()} />);
      fireEvent.click(screen.getByTestId('payload-dialog-copy'));
      await waitFor(() => expect(screen.getByTestId('payload-dialog-copy').textContent)
        .toBe('复制失败，请手动选择文本复制'));
      await flushRejections();
      expect(tracker.seen).toEqual([]);
    } finally {
      tracker.stop();
    }
  });

  it('提示浮层：复制失败时按钮上就写着怎么自己复制', async () => {
    const tracker = clipboardRejecting();
    try {
      render(
        <NoticeStack>
          <NoticeToast text="导出完成" detail={['第一条', '第二条']} onDismiss={vi.fn()} />
        </NoticeStack>,
      );
      fireEvent.click(screen.getByTestId('notice-toast-toggle'));
      fireEvent.click(screen.getByTestId('notice-toast-copy'));
      await waitFor(() => expect(screen.getByTestId('notice-toast-copy').textContent)
        .toBe('复制失败，请手动选择文本复制'));
      await flushRejections();
      expect(tracker.seen).toEqual([]);
    } finally {
      tracker.stop();
    }
  });

  it('剪贴板 API 不可用也算失败（那是没复制，不是复制成功）', async () => {
    const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.assign(navigator, { clipboard: undefined });
    try {
      render(<PayloadDialog open title="提示详情" payload={FIGURE_SPEC} onClose={vi.fn()} />);
      fireEvent.click(screen.getByTestId('payload-dialog-copy'));
      await waitFor(() => expect(screen.getByTestId('payload-dialog-copy').textContent)
        .toBe('复制失败，请手动选择文本复制'));
    } finally {
      if (original) Object.defineProperty(navigator, 'clipboard', original);
      else Object.assign(navigator, { clipboard: undefined });
    }
  });
});

describe('P0-4 未完成态与待替换素材清单', () => {
  const MATERIALS = [
    { code: 'FIGURE_PLACEHOLDER' as const, label: '营业执照', where: '第 3 章 技术方案', hint: 'A4 扫描件，300dpi' },
    { code: 'COVER_FIELD' as const, label: '投标人全称（盖章）', where: '封面' },
  ];

  it('导出成功给了「共 N 处素材待人工替换」：一行摘要 + 可复制清单弹窗', async () => {
    const api = makeApi();
    api.compileDocx.mockResolvedValue({ ok: true, warnings: [], materials: MATERIALS });
    await openWorkbench(api);
    await act(async () => { fireEvent.click(screen.getByTestId('export-word')); });

    const summary = await screen.findByTestId('export-materials-summary');
    expect(summary.textContent).toContain('共 2 处素材待人工替换');
    expect(summary.textContent).toContain('占位图 1 处');
    expect(summary.textContent).toContain('封面字段 1 处');
    // 明细进弹窗（可复制），不铺在正文流里。
    fireEvent.click(within(summary).getByText('查看清单'));
    const dialog = await screen.findByTestId('export-materials-dialog');
    const payload = (dialog.querySelector('.bw-modal-payload') as HTMLElement).textContent ?? '';
    expect(payload).toContain('营业执照');
    expect(payload).toContain('投标人全称（盖章）');
    expect(dialog.querySelector('[data-testid$="-copy"]')).toBeTruthy();
  });

  it('空章节（只有标题）拦住导出并列清单：不调编译、弹窗点名那一章', async () => {
    const api = makeApi();
    // 章文件只有一行标题：正文为空 ⇒ P0-4 ③（交出去就是漏了一章）。
    api.store.set('output/manuscript/03-技术方案.md', '# 技术方案\n');
    await openWorkbench(api);
    await act(async () => { fireEvent.click(screen.getByTestId('export-word')); });

    const blocked = await screen.findByTestId('export-blocked');
    expect(blocked.textContent).toContain('空章节');
    expect(api.compileDocx).not.toHaveBeenCalled();
    const gate = await screen.findByTestId('export-gate-dialog');
    expect(gate.textContent).toContain('技术方案');
  });
});
