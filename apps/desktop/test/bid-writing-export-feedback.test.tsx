/**
 * A2/A3 标书导出体验回归：
 *  - 导出长时间 pending：显示阶段/已用时；超时给可读失败卡与「重试导出」，不自动重试、连点只发一次；
 *  - 导出成功只保留一个「导出结果」浮层，同时保留素材待替换与格式摘要，可关闭 + Esc。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup, fireEvent, act } from '@testing-library/react';
import BidWritingSurface, { BID_EXPORT_TIMEOUT_MS } from '../agents/bid-writing/surface/index.js';
import { PROJECT_FILE, type ProjectFile } from '../shared/bid-project/project-store.js';
import type { AgentSession } from '../src/surface/contract.js';

afterEach(() => {
  cleanup();
  delete (window as any).sparkii;
  localStorage.clear();
  vi.useRealTimers();
});

function projectFixture(): ProjectFile {
  return {
    id: 'bid-export',
    name: '导出体验项目',
    status: 'drafting',
    workspacePath: 'C:/docs/Sparkii/workspaces/bid-writing/export',
    knowledgeBases: [],
    chapters: [{ id: '1', title: '项目理解', file: '01-项目理解.md', status: 'draft' }],
    progress: { done: 0, total: 1 },
    version: 1,
    createdAt: 1,
    updatedAt: 2,
  };
}

function makeApi(compileDocx: ReturnType<typeof vi.fn>) {
  const store = new Map<string, string>([
    ['output/manuscript/01-项目理解.md', '# 项目理解\n\n项目理解正文内容。'],
    [PROJECT_FILE, JSON.stringify(projectFixture())],
  ]);
  const api: any = {
    on: vi.fn(() => () => {}),
    artifactsResolveWorkspace: vi.fn(async () => ({ workspaceId: 'ws-export', seq: 0 })),
    artifactsVersions: vi.fn(async () => ({})),
    listChatSessions: vi.fn().mockResolvedValue([]),
    workspaceRead: vi.fn(async ({ path }: { path: string }) => (
      store.has(path) ? { ok: true, op: 'read', path, content: store.get(path) } : { ok: false, code: 'INVALID', reason: 'none' }
    )),
    workspaceWrite: vi.fn(async ({ path, content }: { path: string; content: string }) => {
      store.set(path, content);
      return { ok: true, op: 'write', path };
    }),
    workspaceList: vi.fn().mockResolvedValue({ ok: true, entries: [] }),
    workspaceMkdir: vi.fn().mockResolvedValue({ ok: true }),
    workspaceReadBytes: vi.fn().mockResolvedValue({ ok: false, code: 'INVALID', reason: 'none' }),
    workspaceWriteBytes: vi.fn().mockResolvedValue({ ok: true }),
    setChatTitle: vi.fn().mockResolvedValue({ ok: true }),
    setSessionKnowledge: vi.fn().mockResolvedValue({ ok: true }),
    listRagDatasets: vi.fn().mockResolvedValue({ ok: true, datasets: [] }),
    createSession: vi.fn().mockResolvedValue({ ok: true, sessionId: 'new' }),
    allocateAutoWorkspace: vi.fn().mockResolvedValue({ workspacePath: 'C:/docs/Sparkii/workspaces/bid-writing/new' }),
    promptSession: vi.fn().mockResolvedValue({ ok: true }),
    compileDocx,
    getChatState: vi.fn().mockResolvedValue({ steering: [], followUp: [] }),
    getChatSession: vi.fn().mockResolvedValue(null),
    getModelOptions: vi.fn().mockResolvedValue({ defaultModel: null, models: [] }),
    getSettings: vi.fn().mockResolvedValue({}),
    listAgentSkills: vi.fn().mockResolvedValue({ skills: [] }),
    listThinkingLevels: vi.fn().mockResolvedValue([]),
    abortChat: vi.fn().mockResolvedValue({ ok: true, cleared: { steering: [], followUp: [] } }),
    queueMutate: vi.fn().mockResolvedValue({ ok: true }),
    chooseDocument: vi.fn().mockResolvedValue({}),
    readDocumentBytes: vi.fn(async () => ({ error: 'denied' })),
    getPathForFile: vi.fn(() => ''),
  };
  return api;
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

function session(): AgentSession {
  return { entries: [], streaming: false, meta: {} };
}

async function openWorkbench(api: any) {
  (window as any).sparkii = api;
  render(
    <BidWritingSurface
      agent={{ id: 'bid-writing', name: '标书写作智能体', surfaceType: 'custom' } as never}
      sessionId="s1"
      mode="live"
      session={session()}
      actions={actions as never}
      title="导出体验项目"
    />,
  );
  await screen.findByText('章节大纲');
  await waitFor(() => expect(screen.getByTestId('chapter-1')).toBeTruthy());
}

async function flushMicrotasks(times = 8) {
  await act(async () => {
    for (let i = 0; i < times; i += 1) await Promise.resolve();
  });
}

describe('A2 导出进度/超时/重试', () => {
  it('长时间 pending 显示阶段与已用时；超时显示失败卡+重试，不自动重试且连点只发一次', async () => {
    const compileDocx = vi.fn()
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockImplementationOnce(() => new Promise(() => {}));
    const api = makeApi(compileDocx);
    await openWorkbench(api);

    vi.useFakeTimers();
    fireEvent.click(screen.getByTestId('export-word'));
    await flushMicrotasks();

    expect(compileDocx).toHaveBeenCalledTimes(1);
    const progress = screen.getByTestId('export-progress');
    expect(progress.textContent).toContain('正在');
    expect(screen.getByTestId('export-progress-elapsed').textContent).toContain('已用时 0 秒');
    expect(screen.getByTestId('export-word').hasAttribute('disabled')).toBe(true);

    act(() => { vi.advanceTimersByTime(5000); });
    expect(screen.getByTestId('export-progress-elapsed').textContent).toContain('已用时 5 秒');
    expect(screen.getByTestId('export-progress-stage').textContent).toContain('检查');

    act(() => { vi.advanceTimersByTime(BID_EXPORT_TIMEOUT_MS); });
    const timeout = screen.getByTestId('export-timeout');
    expect(timeout.textContent).toContain('导出超时');
    expect(timeout.textContent).toContain('未自动重试');
    // 超时后不再处于 exporting，也没有自动重发第二次导出。
    expect(screen.queryByTestId('export-progress')).toBeNull();
    expect(compileDocx).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('status-slot').textContent).toContain('导出超时');

    const retry = screen.getByTestId('export-timeout-retry');
    fireEvent.click(retry);
    fireEvent.click(retry);
    await flushMicrotasks();
    expect(compileDocx).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('export-progress')).toBeTruthy();
  });
});

describe('A3 导出成功只保留一个结果浮层', () => {
  const MATERIALS = [
    { code: 'COVER_FIELD' as const, label: '项目名称', where: '封面' },
    { code: 'COVER_FIELD' as const, label: '投标人全称', where: '封面' },
    { code: 'COVER_FIELD' as const, label: '法定代表人', where: '封面' },
    { code: 'COVER_FIELD' as const, label: '日期', where: '封面' },
  ];
  const FORMAT = {
    line: '本次导出格式：默认中文投标格式（宋体小四）',
    fromRequirements: false,
    requirementCount: 0,
    unresolved: [],
    bindings: [],
  };

  it('合并素材待替换+格式摘要为一个浮层，保留两条信息，可关闭并支持 Esc', async () => {
    const compileDocx = vi.fn().mockResolvedValue({ ok: true, warnings: [], materials: MATERIALS, format: FORMAT });
    const api = makeApi(compileDocx);
    await openWorkbench(api);

    fireEvent.click(screen.getByTestId('export-word'));
    const panel = await screen.findByTestId('export-result-panel');
    expect(panel.textContent).toContain('共 4 处素材待人工替换');
    expect(panel.textContent).toContain('本次导出格式：默认中文投标格式（宋体小四）');
    expect(screen.getByTestId('export-materials-summary').textContent).toContain('共 4 处素材待人工替换');
    expect(screen.getByTestId('export-warnings').textContent).toContain('本次导出格式');
    // 只保留一个浮层：NoticeStack 下只有一个顶层子节点。
    const stack = screen.getByTestId('workbench-notices');
    expect(stack.children.length).toBe(1);
    expect(screen.getByTestId('status-slot').textContent).toContain('已导出到');

    // 关闭按钮（可访问名称）关闭浮层。
    const close = screen.getByRole('button', { name: '关闭导出结果' });
    fireEvent.click(close);
    await waitFor(() => expect(screen.queryByTestId('export-result-panel')).toBeNull());

    // 再导出后 Esc 关闭。
    fireEvent.click(screen.getByTestId('export-word'));
    await screen.findByTestId('export-result-panel');
    act(() => { fireEvent.keyDown(document, { key: 'Escape' }); });
    await waitFor(() => expect(screen.queryByTestId('export-result-panel')).toBeNull());
  }, 20_000);
});
