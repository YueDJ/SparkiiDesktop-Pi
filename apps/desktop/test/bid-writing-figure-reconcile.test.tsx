/**
 * P3：「重新检查并补齐」是**一次 reconcile 投递**，不是第二个渲染入口（设计 §5 / §8-P3）。
 *
 * 钉住三件事（都是真机口径）：
 *  a. 点按钮 → 主进程只收到一次 `figureReconcile({sessionId})`（没有 `renderDiagram`）；
 *  b. 进行中走常驻槽位（`StatusSlot`），结果走 toast（`NoticeToast`），
 *     **不在正文流里插行**（页面容器高度不变是 P1b 的硬规则）；
 *  c. 「还缺哪几张」与导出闸门**同一判据**：`unresolvedFigureBlocks` + 真实字节，
 *     明细进弹窗（可复制），主界面只留一行摘要。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup, fireEvent } from '@testing-library/react';
import BidWritingSurface from '../agents/bid-writing/surface/index.js';
import { PROJECT_FILE } from '../agents/bid-writing/surface/project-store.js';
import type { AgentSession } from '../src/surface/contract.js';
import type { ProjectFile } from '../agents/bid-writing/surface/project-store.js';

afterEach(() => {
  cleanup();
  delete (window as any).sparkii;
  localStorage.clear();
});

const PROJECT: ProjectFile = {
  id: 'bid-p3',
  name: '重新检查测试项目',
  status: 'drafting',
  workspacePath: 'C:/w/bid-p3',
  knowledgeBases: [],
  chapters: [{ id: '5', title: '技术方案', file: '05-技术方案.md', status: 'drafting' }],
  progress: { done: 0, total: 1 },
  version: 1,
  createdAt: 1,
  updatedAt: 2,
};

/**
 * 第 5 章三张图：`fig-a` 有字节，`fig-b` 被删了（正是「删掉一张 PNG」的真机现场），
 * `pending:营业执照` 是素材占位（P2b 契约：字节由导出链路生成，**不是缺图**）。
 */
const MANUSCRIPT = [
  '# 技术方案',
  '',
  '![总体架构](figures/fig-a.png)',
  '',
  '![流程](figures/fig-b.png)',
  '',
  '![营业执照](pending:营业执照)',
  '',
].join('\n');

const ACTIONS = {
  newSession: vi.fn(),
  openSession: vi.fn(),
  startWorkflow: vi.fn(),
  review: vi.fn(),
  requestExport: vi.fn(),
  chooseDocument: vi.fn().mockResolvedValue({}),
  readDocumentBytes: vi.fn().mockResolvedValue({ error: 'denied' }),
};

function makeApi(options: { missingB?: boolean } = {}) {
  const store = new Map<string, string>([
    [PROJECT_FILE, JSON.stringify(PROJECT, null, 2)],
    ['output/manuscript/05-技术方案.md', MANUSCRIPT],
  ]);
  const versions = new Map<string, string>([
    ['output/manuscript/05-技术方案.md', 'v-ms'],
    ['project.json', 'v-proj'],
    ['output/figures/fig-a.png', 'v-a'],
  ]);
  if (options.missingB === false) versions.set('output/figures/fig-b.png', 'v-b');
  const reconcile = vi.fn(async () => ({
    ok: true,
    figures: [
      { name: 'fig-a', asset: 'current', reference: 'resolved' },
      { name: 'fig-b', asset: 'rendering', reference: 'unresolved', queuePosition: 1, attempt: 0, deadlineAt: 1 },
    ],
  }));
  const api: any = {
    on: vi.fn(() => () => {}),
    artifactsResolveWorkspace: vi.fn(async () => ({ workspaceId: 'ws-p3', seq: 1 })),
    artifactsVersions: vi.fn(async ({ paths }: { paths: string[] }) => {
      const out: Record<string, string> = {};
      for (const path of paths) {
        const version = versions.get(path);
        if (version) out[path] = version;
      }
      return out;
    }),
    artifactsSnapshot: vi.fn(async () => ({})),
    listChatSessions: vi.fn().mockResolvedValue([
      { id: 's1', workspacePath: PROJECT.workspacePath, updatedAt: 10 },
    ]),
    workspaceRead: vi.fn(async ({ path }: { path: string }) => (
      store.has(path)
        ? { ok: true, op: 'read', path, content: store.get(path) }
        : { ok: false, code: 'INVALID', reason: 'none' }
    )),
    workspaceWrite: vi.fn(async ({ path, content }: { path: string; content: string }) => {
      store.set(path, content);
      return { ok: true, op: 'write', path };
    }),
    workspaceReadBytes: vi.fn().mockResolvedValue({ ok: false, code: 'INVALID', reason: 'none' }),
    workspaceWriteBytes: vi.fn().mockResolvedValue({ ok: true }),
    workspaceList: vi.fn().mockResolvedValue({ ok: true, entries: [] }),
    workspaceMkdir: vi.fn().mockResolvedValue({ ok: true }),
    setChatTitle: vi.fn().mockResolvedValue({ ok: true }),
    setSessionKnowledge: vi.fn().mockResolvedValue({ ok: true }),
    listRagDatasets: vi.fn().mockResolvedValue({ ok: true, datasets: [] }),
    getChatState: vi.fn().mockResolvedValue({ steering: [], followUp: [] }),
    getChatSession: vi.fn().mockResolvedValue(null),
    getModelOptions: vi.fn().mockResolvedValue({ defaultModel: null, models: [] }),
    getSettings: vi.fn().mockResolvedValue({}),
    listAgentSkills: vi.fn().mockResolvedValue({ skills: [] }),
    listThinkingLevels: vi.fn().mockResolvedValue([]),
    abortChat: vi.fn().mockResolvedValue({ ok: true, cleared: { steering: [], followUp: [] } }),
    queueMutate: vi.fn().mockResolvedValue({ ok: true }),
    figureReconcile: reconcile,
    renderDiagram: vi.fn(),
  };
  return { api, store, reconcile };
}

function surface() {
  return render(
    <BidWritingSurface
      agent={{ id: 'bid-writing', name: '标书写作智能体', surfaceType: 'custom' } as never}
      sessionId="s1"
      mode="live"
      session={{ entries: [], streaming: false, meta: {} } as AgentSession}
      actions={ACTIONS as never}
      title="重新检查测试项目"
    />,
  );
}

async function openProject(api: any) {
  (window as any).sparkii = api;
  const view = surface();
  await screen.findByText('章节大纲');
  await waitFor(() => expect(screen.getByTestId('figures-reconcile')).toBeTruthy());
  return view;
}

describe('P3「重新检查并补齐」= reconcile 投递（不是第二个渲染入口）', () => {
  it('点一次只投递一次 reconcile；缺图清单进 toast + 明细弹窗，不进正文流', async () => {
    const { api, reconcile } = makeApi();
    await openProject(api);

    // 正文流容器高度固定：结果不能靠"插一行"呈现。
    const bodyRows = () => document.querySelectorAll('.bw-columns > *').length;
    const rowsBefore = bodyRows();

    fireEvent.click(screen.getByTestId('figures-reconcile'));

    await waitFor(() => expect(reconcile).toHaveBeenCalledTimes(1));
    expect(reconcile.mock.calls[0][0]).toEqual({ sessionId: 's1' });
    // 没有第二个渲染入口：面板一次渲染 IPC 都不许调。
    expect(api.renderDiagram).not.toHaveBeenCalled();

    // 结果走 toast（渠道 3），摘要一句话。
    // 素材占位（`pending:`）不算缺图：它排在 `fig-b` 之后，这里只报 1 张。
    const toast = await screen.findByTestId('figure-reconcile-toast');
    expect(toast.textContent).toContain('1 张图还没有位图');
    expect(toast.textContent).toContain('fig-b');
    expect(toast.textContent).not.toContain('pending');
    // 缺图清单（与导出闸门同一函数生成）进弹窗：哪张图、哪一章、什么原因。
    fireEvent.click(screen.getByTestId('figure-reconcile-detail'));
    const dialog = await screen.findByTestId('notice-detail-dialog');
    expect(dialog.textContent).toContain('图 5-2');
    expect(dialog.textContent).toContain('fig-b');
    expect(dialog.textContent).toContain('没有可用的图片字节');

    // 主界面结构没变（没有为了提示多插一行）。
    expect(bodyRows()).toBe(rowsBefore);
  });

  it('一张不缺时：结果是一句「都有位图」，不弹清单入口', async () => {
    const { api, reconcile } = makeApi({ missingB: false });
    await openProject(api);

    fireEvent.click(screen.getByTestId('figures-reconcile'));
    await waitFor(() => expect(reconcile).toHaveBeenCalledTimes(1));

    const toast = await screen.findByTestId('figure-reconcile-toast');
    expect(toast.textContent).toContain('正文 3 张图，没有待补齐的');
    expect(screen.queryByTestId('figure-reconcile-detail')).toBeNull();
  });

  it('主进程拒绝时不谎报成功（错误走状态条，按钮恢复可点）', async () => {
    const { api, reconcile } = makeApi();
    reconcile.mockResolvedValueOnce({ ok: false, reason: '图管线未就绪' });
    await openProject(api);

    fireEvent.click(screen.getByTestId('figures-reconcile'));
    await waitFor(() => expect(screen.getByTestId('status-slot').textContent).toContain('图管线未就绪'));
    expect(screen.queryByTestId('figure-reconcile-toast')).toBeNull();
    expect((screen.getByTestId('figures-reconcile') as HTMLButtonElement).disabled).toBe(false);
  });
});
