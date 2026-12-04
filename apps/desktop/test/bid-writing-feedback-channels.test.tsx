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
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';
import BidWritingSurface from '../agents/bid-writing/surface/index.js';
import { NoticeStack, NoticeToast, PayloadDialog, StatusSlot, looksLikePayload, oneLine } from '../agents/bid-writing/surface/feedback.js';
import type { AgentSession } from '../src/surface/contract.js';
import type { ProjectFile } from '../agents/bid-writing/surface/project-store.js';

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';

const FIGURE_SPEC = JSON.stringify({
  type: 'architecture',
  title: '总体架构',
  nodes: [{ id: 'a', label: '前置区' }, { id: 'b', label: '应用区' }],
  edges: [{ from: 'a', to: 'b' }],
}, null, 2);

const STYLES = readFileSync(join(__dirname, '..', 'agents', 'bid-writing', 'surface', 'styles.css'), 'utf8');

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
    expect(line).toContain('详情');
    expect(line).not.toContain('"nodes"');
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

  it('payload 型提示只给摘要 + 「详情」按钮（原文交给弹窗）', () => {
    const onDetail = vi.fn();
    render(<StatusSlot text={FIGURE_SPEC} onDetail={onDetail} />);
    const slot = screen.getByTestId('status-slot');
    expect(slot.textContent).not.toContain('"nodes"');
    fireEvent.click(screen.getByTestId('status-slot-detail'));
    expect(onDetail).toHaveBeenCalledWith(FIGURE_SPEC);
  });

  it('CSS 契约：槽位定高不换行、浮层 fixed 脱流（这两条就是「零位移」的实现）', () => {
    const slot = STYLES.slice(STYLES.indexOf('.bw-status-slot {'));
    expect(slot.split('}')[0]).toContain('height: 18px');
    expect(slot.split('}')[0]).toContain('white-space: nowrap');
    const stack = STYLES.slice(STYLES.indexOf('.bw-notice-stack {'));
    expect(stack.split('}')[0]).toContain('position: fixed');
    const backdrop = STYLES.slice(STYLES.indexOf('.bw-modal-backdrop {'));
    expect(backdrop.split('}')[0]).toContain('position: fixed');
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
    const onClose = vi.fn();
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
  });
});
