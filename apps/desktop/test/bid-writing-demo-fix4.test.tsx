/**
 * 演示验收缺陷批 4（D2–D7）回归：
 *  - D2 导出被拦 / 失败 / 成功状态条都从「正在导出…」收敛；
 *  - D3 切换项目 / 回列表清空上一项目的导出、体检、素材提示与旧状态条；
 *  - D4 体检摘要落项目内只读文件 `output/manuscript-health-summary.json`；
 *  - D5 正文被改写后自动回退草稿有提示、状态条不再停在旧「定稿」；
 *  - D6 版本面板恢复后重新加载版本列表并更新当前版本标记；
 *  - D7 自动标题的 `session_title` 事件即时更新对话记录显示名且不新增重复会话。
 */
import { useState } from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';
import BidWritingSurface from '../agents/bid-writing/surface/index.js';
import VersionPanel from '../agents/bid-writing/surface/version-panel.js';
import { PROJECT_FILE, type ProjectFile } from '../agents/bid-writing/surface/project-store.js';
import {
  MANUSCRIPT_HEALTH_SUMMARY_FILE,
  buildManuscriptHealthSummary,
  parseManuscriptHealthSummary,
  readManuscriptHealthSummary,
} from '../agents/bid-writing/surface/manuscript-health-summary.js';
import { manuscriptHealthFindings } from '../agents/bid-writing/surface/manuscript-health.js';
import type { AgentSession } from '../src/surface/contract.js';

afterEach(() => {
  cleanup();
  delete (window as any).sparkii;
  localStorage.clear();
  vi.unstubAllGlobals();
});

const ACTIONS = {
  newSession: vi.fn(),
  openSession: vi.fn(),
  startWorkflow: vi.fn(),
  review: vi.fn(),
  requestExport: vi.fn(),
  chooseDocument: vi.fn().mockResolvedValue({}),
  readDocumentBytes: vi.fn().mockResolvedValue({ error: 'denied' }),
};

const MATCH_MATERIAL = {
  code: 'FIGURE_PLACEHOLDER' as const,
  label: '营业执照',
  where: '第 3 章 技术方案',
  hint: 'A4 扫描件',
};

function emptySession(): AgentSession {
  return { entries: [], streaming: false, meta: {} };
}

function projectFixture(over: Partial<ProjectFile> = {}): ProjectFile {
  return {
    id: 'bid-1',
    name: '测试投标项目',
    status: 'drafting',
    workspacePath: 'C:/docs/Sparkii/workspaces/bid-writing/test-project',
    knowledgeBases: [],
    chapters: [{ id: '3', title: '技术方案', file: '03-技术方案.md', status: 'draft' }],
    progress: { done: 0, total: 1 },
    version: 1,
    createdAt: 1,
    updatedAt: 2,
    ...over,
  };
}

function hashOf(text: string): string {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

interface SessionFixture {
  project: ProjectFile;
  files?: Record<string, string>;
}

interface SessionMetaFixture {
  id: string;
  title?: string;
  firstMessage?: string;
  workspacePath?: string;
  updatedAt?: number;
  empty?: boolean;
}

function makeHarness(
  fixtures: Record<string, SessionFixture>,
  options: { meta?: SessionMetaFixture[] } = {},
) {
  const stores = new Map<string, Map<string, string>>();
  const versionMaps = new Map<string, Map<string, string>>();
  for (const [sessionId, fixture] of Object.entries(fixtures)) {
    const store = new Map<string, string>();
    for (const [path, content] of Object.entries(fixture.files ?? {})) store.set(path, content);
    store.set(PROJECT_FILE, JSON.stringify(fixture.project, null, 2));
    stores.set(sessionId, store);
    const versions = new Map<string, string>();
    for (const [path, content] of store) versions.set(path, hashOf(content));
    versionMaps.set(sessionId, versions);
  }
  const metaList: SessionMetaFixture[] = options.meta ?? Object.entries(fixtures).map(([id, fixture]) => ({
    id,
    workspacePath: fixture.project.workspacePath,
    updatedAt: 10,
    title: fixture.project.name,
  }));
  const listeners = new Map<string, Set<(payload: any) => void>>();
  const emit = (channel: string, payload: unknown) => {
    for (const listener of listeners.get(channel) ?? []) listener(payload);
  };
  let seq = 0;

  const compileDocx = vi.fn(async () => ({ ok: true, warnings: [], materials: [] }));

  const api: any = {
    on: vi.fn((channel: string, cb: (payload: any) => void) => {
      const set = listeners.get(channel) ?? new Set();
      set.add(cb);
      listeners.set(channel, set);
      return () => set.delete(cb);
    }),
    artifactsResolveWorkspace: vi.fn(async ({ sessionId }: { sessionId: string }) => ({
      workspaceId: `ws-${sessionId}`, seq,
    })),
    artifactsVersions: vi.fn(async ({ sessionId, paths }: { sessionId: string; paths: string[] }) => {
      const out: Record<string, string> = {};
      const versions = versionMaps.get(sessionId);
      for (const path of paths) {
        const version = versions?.get(path);
        if (version) out[path] = version;
      }
      return out;
    }),
    listChatSessions: vi.fn(async () => metaList.map((row) => ({ ...row }))),
    workspaceRead: vi.fn(async ({ sessionId, path }: { sessionId: string; path: string }) => {
      const store = stores.get(sessionId);
      return store?.has(path)
        ? { ok: true, op: 'read', path, content: store.get(path) }
        : { ok: false, code: 'INVALID', reason: 'none' };
    }),
    workspaceWrite: vi.fn(async ({ sessionId, path, content }: { sessionId: string; path: string; content: string }) => {
      const store = stores.get(sessionId);
      if (!store) return { ok: false, code: 'INVALID', reason: 'unknown session' };
      store.set(path, content);
      versionMaps.get(sessionId)?.set(path, hashOf(content));
      return { ok: true, op: 'write', path };
    }),
    workspaceList: vi.fn(async () => ({ ok: true, op: 'list', path: '', entries: [] })),
    workspaceMkdir: vi.fn(async () => ({ ok: true, op: 'mkdir', path: '' })),
    workspaceReadBytes: vi.fn(async () => ({ ok: false, code: 'INVALID', reason: 'none' })),
    workspaceWriteBytes: vi.fn(async () => ({ ok: true })),
    setChatTitle: vi.fn(async () => ({ ok: true })),
    setSessionKnowledge: vi.fn(async () => ({ ok: true })),
    listRagDatasets: vi.fn(async () => ({ ok: true, datasets: [] })),
    createSession: vi.fn(async () => ({ ok: true, sessionId: 'new-session' })),
    allocateAutoWorkspace: vi.fn(async () => ({ workspacePath: 'C:/docs/Sparkii/workspaces/bid-writing/new' })),
    promptSession: vi.fn(async () => ({ ok: true })),
    compileDocx,
    getChatState: vi.fn(async () => ({ steering: [], followUp: [] })),
    getChatSession: vi.fn(async () => null),
    getModelOptions: vi.fn(async () => ({ defaultModel: null, models: [] })),
    getSettings: vi.fn(async () => ({})),
    listAgentSkills: vi.fn(async () => ({ skills: [] })),
    listThinkingLevels: vi.fn(async () => []),
    abortChat: vi.fn(async () => ({ ok: true, cleared: { steering: [], followUp: [] } })),
    queueMutate: vi.fn(async () => ({ ok: true })),
    chooseDocument: vi.fn(async () => ({})),
    readDocumentBytes: vi.fn(async () => ({ error: 'denied' })),
    getPathForFile: vi.fn(() => ''),
  };

  const storeOf = (sessionId: string) => stores.get(sessionId)!;

  /** 模拟外部写盘 + 主进程 watcher 定版后的产物事件（D5 用）。 */
  const writeAndPublish = (sessionId: string, path: string, content: string) => {
    const store = storeOf(sessionId);
    store.set(path, content);
    const version = hashOf(content);
    versionMaps.get(sessionId)?.set(path, version);
    seq += 1;
    emit('artifact', {
      workspaceId: `ws-${sessionId}`,
      seq,
      changes: [{ path, version, kind: 'artifact' }],
    });
  };

  return { api, stores, storeOf, metaList, emit, compileDocx, writeAndPublish };
}

function surface(
  sessionId: string | null,
  title: string,
  session: AgentSession = emptySession(),
) {
  return (
    <BidWritingSurface
      agent={{ id: 'bid-writing', name: '标书写作智能体', surfaceType: 'custom' } as never}
      sessionId={sessionId}
      mode="live"
      session={session}
      actions={ACTIONS as never}
      title={title}
    />
  );
}

async function openWorkbench(
  harness: ReturnType<typeof makeHarness>,
  sessionId: string,
  title: string,
) {
  (window as any).sparkii = harness.api;
  const view = render(surface(sessionId, title));
  await screen.findByText('章节大纲');
  await waitFor(() => expect(document.querySelector('.bw-wysiwyg-body')).toBeTruthy());
  return view;
}

describe('D2 导出状态条收敛', () => {
  it('体检阻断导出：状态条收敛到被拦原因，不留「正在导出…」', async () => {
    const harness = makeHarness({
      s1: {
        project: projectFixture(),
        files: {
          'output/manuscript/03-技术方案.md': '# 技术方案\n\n技术方案正文。\n\n验收见 pending:现场截图。',
        },
      },
    });
    await openWorkbench(harness, 's1', '测试投标项目');
    await waitFor(() => expect(document.body.textContent).toContain('技术方案正文'));
    fireEvent.click(screen.getByTestId('export-word'));
    await screen.findByTestId('export-blocked');

    const slot = screen.getByTestId('status-slot');
    expect(slot.textContent).not.toContain('正在导出');
    expect(slot.textContent).toContain('导出被拦住');
    expect(slot.className).toContain('bw-status-error');
    expect(harness.api.compileDocx).not.toHaveBeenCalled();
  });

  it('主进程闸门拒绝导出：状态条收敛到被拦', async () => {
    const harness = makeHarness({
      s1: {
        project: projectFixture(),
        files: { 'output/manuscript/03-技术方案.md': '# 技术方案\n\n技术方案正文。' },
      },
    });
    harness.api.compileDocx.mockResolvedValueOnce({
      ok: false,
      code: 'FIGURE_UNRESOLVED',
      figures: [{ label: '图 3-1', name: 'no-such-fig', chapter: 3, reason: '没有字节' }],
    });
    await openWorkbench(harness, 's1', '测试投标项目');
    fireEvent.click(screen.getByTestId('export-word'));
    await screen.findByTestId('export-blocked');
    const slot = screen.getByTestId('status-slot');
    expect(slot.textContent).not.toContain('正在导出');
    expect(slot.textContent).toContain('导出被拦住');
    expect(slot.className).toContain('bw-status-error');
  });

  it('转换失败与 IPC 拒绝：状态条收敛到失败', async () => {
    const harness = makeHarness({
      s1: {
        project: projectFixture(),
        files: { 'output/manuscript/03-技术方案.md': '# 技术方案\n\n技术方案正文。' },
      },
    });
    harness.api.compileDocx.mockResolvedValueOnce({ ok: false, reason: '转换器异常' });
    await openWorkbench(harness, 's1', '测试投标项目');
    fireEvent.click(screen.getByTestId('export-word'));
    await waitFor(() => expect(screen.getByTestId('status-slot').textContent).toContain('导出失败：转换器异常'));
    expect(screen.getByTestId('status-slot').textContent).not.toContain('正在导出');

    harness.api.compileDocx.mockRejectedValueOnce(new Error('IPC 断开'));
    fireEvent.click(screen.getByTestId('export-word'));
    await waitFor(() => expect(screen.getByTestId('status-slot').textContent).toContain('导出失败：IPC 断开'));
    expect(screen.getByTestId('status-slot').textContent).not.toContain('正在导出');
  });

  it('导出成功：状态条收敛到已导出', async () => {
    const harness = makeHarness({
      s1: {
        project: projectFixture(),
        files: { 'output/manuscript/03-技术方案.md': '# 技术方案\n\n技术方案正文。' },
      },
    });
    await openWorkbench(harness, 's1', '测试投标项目');
    fireEvent.click(screen.getByTestId('export-word'));
    await waitFor(() => expect(screen.getByTestId('status-slot').textContent).toContain('已导出到'));
    expect(screen.getByTestId('status-slot').textContent).not.toContain('正在导出');
  });

  it('导出进行中切到另一项目：旧结果不写新项目状态、横幅与 activeProject', async () => {
    const harness = makeHarness({
      s1: {
        project: projectFixture({
          id: 'silver',
          name: '银色样本项目',
          workspacePath: 'C:/docs/Sparkii/workspaces/bid-writing/silver',
          chapters: [{ id: '2', title: '技术方案', file: '02-技术方案.md', status: 'draft' }],
        }),
        files: {
          'output/manuscript/02-技术方案.md': '# 技术方案\n\n技术方案正文。\n\n图源在 output/figures/fig-x.json 里。',
        },
      },
      s2: {
        project: projectFixture({
          id: 'swift',
          name: '快速样本项目',
          workspacePath: 'C:/docs/Sparkii/workspaces/bid-writing/swift',
          chapters: [{ id: '1', title: '投标函', file: '01-投标函.md', status: 'draft' }],
        }),
        files: { 'output/manuscript/01-投标函.md': '# 投标函\n\n快速项目正文。' },
      },
    });
    let resolveCompile: ((value: unknown) => void) | null = null;
    harness.api.compileDocx.mockImplementationOnce(() => new Promise((resolve) => { resolveCompile = resolve; }));
    const view = await openWorkbench(harness, 's1', '银色样本项目');
    await waitFor(() => expect(document.body.textContent).toContain('技术方案正文'));

    fireEvent.click(screen.getByTestId('export-word'));
    await waitFor(() => expect(screen.getByTestId('status-slot').textContent).toContain('正在导出'));
    expect(screen.getByTestId('export-word').hasAttribute('disabled')).toBe(true);

    view.rerender(surface('s2', '快速样本项目'));
    await waitFor(() => expect(document.querySelector('.bw-topbar-title')?.textContent).toContain('快速样本项目'));
    await waitFor(() => expect(document.body.textContent).toContain('快速项目正文'));

    act(() => { resolveCompile?.({ ok: true, warnings: [], materials: [MATCH_MATERIAL] }); });
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(document.querySelector('.bw-topbar-title')?.textContent).toContain('快速样本项目');
    expect(document.body.textContent).toContain('快速项目正文');
    expect(screen.queryByTestId('export-materials-summary')).toBeNull();
    expect(screen.queryByTestId('export-findings-summary')).toBeNull();
    const slot = screen.getByTestId('status-slot');
    expect(slot.textContent).not.toContain('正在导出');
    expect(slot.textContent).not.toContain('已导出到');
    expect(screen.getByTestId('export-word').hasAttribute('disabled')).toBe(false);
  });

  it('导出进行中回列表：旧结果不写到列表页', async () => {
    const harness = makeHarness({
      s1: {
        project: projectFixture({
          id: 'silver',
          name: '银色样本项目',
          workspacePath: 'C:/docs/Sparkii/workspaces/bid-writing/silver',
          chapters: [{ id: '2', title: '技术方案', file: '02-技术方案.md', status: 'draft' }],
        }),
        files: { 'output/manuscript/02-技术方案.md': '# 技术方案\n\n技术方案正文。' },
      },
    });
    let resolveCompile: ((value: unknown) => void) | null = null;
    harness.api.compileDocx.mockImplementationOnce(() => new Promise((resolve) => { resolveCompile = resolve; }));
    await openWorkbench(harness, 's1', '银色样本项目');
    fireEvent.click(screen.getByTestId('export-word'));
    await waitFor(() => expect(screen.getByTestId('status-slot').textContent).toContain('正在导出'));

    fireEvent.click(screen.getByText('← 项目列表'));
    await screen.findByText('我的标书项目');
    act(() => { resolveCompile?.({ ok: true, warnings: [], materials: [MATCH_MATERIAL] }); });
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(screen.queryByTestId('project-export-banner')).toBeNull();
    expect(screen.queryByTestId('project-list-status')).toBeNull();
    expect(document.body.textContent).not.toContain('共 1 处素材待人工替换');
  });

  it('工作台导出连点两次只编译一次，导出中按钮禁用', async () => {
    const harness = makeHarness({
      s1: {
        project: projectFixture(),
        files: { 'output/manuscript/03-技术方案.md': '# 技术方案\n\n技术方案正文。' },
      },
    });
    let resolveCompile: ((value: unknown) => void) | null = null;
    harness.api.compileDocx.mockImplementationOnce(() => new Promise((resolve) => { resolveCompile = resolve; }));
    await openWorkbench(harness, 's1', '测试投标项目');
    const button = screen.getByTestId('export-word');
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(button.hasAttribute('disabled')).toBe(true));
    expect(harness.api.compileDocx).toHaveBeenCalledTimes(1);
    act(() => { resolveCompile?.({ ok: true, warnings: [], materials: [] }); });
    await waitFor(() => expect(screen.getByTestId('status-slot').textContent).toContain('已导出到'));
    expect(harness.api.compileDocx).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('export-word').hasAttribute('disabled')).toBe(false);
  });
});

describe('D3 跨项目 / 回列表清空旧导出提示与状态条', () => {
  const SILVER_PROJECT = projectFixture({
    id: 'silver',
    name: '银色样本项目',
    workspacePath: 'C:/docs/Sparkii/workspaces/bid-writing/silver',
    chapters: [{ id: '2', title: '技术方案', file: '02-技术方案.md', status: 'draft' }],
    progress: { done: 0, total: 1 },
  });
  const SWIFT_PROJECT = projectFixture({
    id: 'swift',
    name: '快速样本项目',
    workspacePath: 'C:/docs/Sparkii/workspaces/bid-writing/swift',
    chapters: [{ id: '1', title: '投标函', file: '01-投标函.md', status: 'draft' }],
    progress: { done: 0, total: 1 },
  });

  it('切到另一个项目再回列表：上一项目的素材/体检横幅与旧状态都不出现', async () => {
    const harness = makeHarness({
      s1: {
        project: SILVER_PROJECT,
        files: {
          'output/manuscript/02-技术方案.md': '# 技术方案\n\n技术方案正文。\n\n图源在 output/figures/fig-x.json 里。',
        },
      },
      s2: {
        project: SWIFT_PROJECT,
        files: { 'output/manuscript/01-投标函.md': '# 投标函\n\n快速项目正文。' },
      },
    });
    harness.api.compileDocx.mockResolvedValue({ ok: true, warnings: [], materials: [MATCH_MATERIAL] });
    const view = await openWorkbench(harness, 's1', '银色样本项目');
    await waitFor(() => expect(document.body.textContent).toContain('技术方案正文'));

    fireEvent.click(screen.getByTestId('export-word'));
    await screen.findByTestId('export-materials-summary');
    await screen.findByTestId('export-findings-summary');
    fireEvent.change(screen.getByTestId('chapter-status-2'), { target: { value: 'final' } });
    await waitFor(() => expect(screen.getByTestId('status-slot').textContent).toContain('章节 2 状态：定稿'));
    expect(document.body.textContent).toContain('共 1 处素材待人工替换');

    // 切到 swift：上一项目的导出/体检/素材提示与状态条都要清空。
    view.rerender(surface('s2', '快速样本项目'));
    await waitFor(() => expect(document.querySelector('.bw-topbar-title')?.textContent).toContain('快速样本项目'));
    await waitFor(() => expect(document.body.textContent).toContain('快速项目正文'));
    expect(screen.queryByTestId('export-materials-summary')).toBeNull();
    expect(screen.queryByTestId('export-findings-summary')).toBeNull();
    const slot = screen.getByTestId('status-slot');
    expect(slot.textContent).not.toContain('章节 2 状态');
    expect(slot.textContent).not.toContain('正在导出');
    expect(document.body.textContent).not.toContain('共 1 处素材待人工替换');

    // 回项目列表：旧状态条与旧横幅也不属于列表页。
    fireEvent.click(screen.getByText('← 项目列表'));
    await screen.findByText('我的标书项目');
    expect(screen.queryByTestId('project-list-status')).toBeNull();
    expect(screen.queryByTestId('project-export-banner')).toBeNull();
    expect(document.body.textContent).not.toContain('章节 2 状态：定稿');
    expect(document.body.textContent).not.toContain('共 1 处素材待人工替换');
  });

  it('列表页导出横幅在切换项目后清空，不带到另一个项目', async () => {
    const harness = makeHarness({
      s1: {
        project: SILVER_PROJECT,
        files: { 'output/manuscript/02-技术方案.md': '# 技术方案\n\n技术方案正文。' },
      },
      s2: {
        project: SWIFT_PROJECT,
        files: { 'output/manuscript/01-投标函.md': '# 投标函\n\n快速项目正文。' },
      },
    });
    (window as any).sparkii = harness.api;
    const view = render(surface(null, ''));
    const exportButton = await screen.findByTestId('project-export-silver');
    await act(async () => { fireEvent.click(exportButton); });
    await screen.findByTestId('project-export-banner');
    expect(screen.getByTestId('project-export-banner').textContent).toContain('已导出到');

    // 切到 swift 会话（shell 把 sessionId 换成另一个项目）：列表页旧导出横幅随之清空。
    view.rerender(surface('s2', '快速样本项目'));
    await waitFor(() => expect(document.querySelector('.bw-topbar-title')?.textContent).toContain('快速样本项目'));
    fireEvent.click(screen.getByText('← 项目列表'));
    await screen.findByText('我的标书项目');
    expect(screen.queryByTestId('project-export-banner')).toBeNull();
  });

  it('列表页导出进行中切到项目：旧导出结果不污染新项目视图', async () => {
    const harness = makeHarness({
      s1: {
        project: SILVER_PROJECT,
        files: { 'output/manuscript/02-技术方案.md': '# 技术方案\n\n技术方案正文。' },
      },
      s2: {
        project: SWIFT_PROJECT,
        files: { 'output/manuscript/01-投标函.md': '# 投标函\n\n快速项目正文。' },
      },
    });
    let resolveCompile: ((value: unknown) => void) | null = null;
    harness.api.compileDocx.mockImplementationOnce(() => new Promise((resolve) => { resolveCompile = resolve; }));
    (window as any).sparkii = harness.api;
    const view = render(surface(null, ''));
    const exportButton = await screen.findByTestId('project-export-silver');
    fireEvent.click(exportButton);
    await waitFor(() => expect(exportButton.textContent).toContain('导出中'));

    view.rerender(surface('s2', '快速样本项目'));
    await waitFor(() => expect(document.querySelector('.bw-topbar-title')?.textContent).toContain('快速样本项目'));
    await waitFor(() => expect(document.body.textContent).toContain('快速项目正文'));
    act(() => { resolveCompile?.({ ok: true, warnings: [], materials: [MATCH_MATERIAL] }); });
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(document.body.textContent).toContain('快速项目正文');
    expect(screen.queryByTestId('export-materials-summary')).toBeNull();
    expect(screen.queryByTestId('project-export-banner')).toBeNull();
    const slot = screen.getByTestId('status-slot');
    expect(slot.textContent).not.toContain('正在导出');
    expect(slot.textContent).not.toContain('已导出到');
    expect(slot.textContent).not.toContain('共 1 处素材待人工替换');
  });

  it('列表页导出连点两次只编译一次', async () => {
    const harness = makeHarness({
      s1: {
        project: SILVER_PROJECT,
        files: { 'output/manuscript/02-技术方案.md': '# 技术方案\n\n技术方案正文。' },
      },
    });
    let resolveCompile: ((value: unknown) => void) | null = null;
    harness.api.compileDocx.mockImplementationOnce(() => new Promise((resolve) => { resolveCompile = resolve; }));
    (window as any).sparkii = harness.api;
    render(surface(null, ''));
    const exportButton = await screen.findByTestId('project-export-silver');
    fireEvent.click(exportButton);
    fireEvent.click(exportButton);
    await waitFor(() => expect(screen.getByTestId('project-export-silver').textContent).toContain('导出中'));
    expect(harness.api.compileDocx).toHaveBeenCalledTimes(1);
    act(() => { resolveCompile?.({ ok: true, warnings: [], materials: [] }); });
    await screen.findByTestId('project-export-banner');
    expect(harness.api.compileDocx).toHaveBeenCalledTimes(1);
  });

  it('新建项目的「项目已创建…」提示在会话切换清空旧状态后仍保留', async () => {
    const harness = makeHarness({
      s1: {
        project: projectFixture(),
        files: { 'output/manuscript/03-技术方案.md': '# 技术方案\n\n技术方案正文。' },
      },
    });
    harness.stores.set('new-session', new Map());
    (window as any).sparkii = harness.api;
    const view = render(surface(null, ''));
    await screen.findByTestId('project-list-body');
    fireEvent.click(screen.getByText('＋ 新建项目'));
    fireEvent.change(screen.getByPlaceholderText('如：智慧园区智能化项目 · 投标文件'), { target: { value: '新建提示项目' } });
    await act(async () => { fireEvent.click(screen.getByText('创建')); });
    await waitFor(() => expect(harness.api.createSession).toHaveBeenCalled());

    // shell 把 sessionId 切到新建的空会话，进入准备页：清理旧项目残影后提示仍要在。
    view.rerender(surface('new-session', '新建提示项目'));
    await waitFor(() => expect(screen.getByText(/准备阶段 · 尚未开始写作/)).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId('status-slot').textContent).toContain('项目已创建 · 请先补充信息，确认后再开始写作'));
  });
});

describe('D4 体检摘要落项目内只读文件', () => {
  it('导出成功后落 output/manuscript-health-summary.json：记录真实 findings 且不泄露工作区绝对路径', async () => {
    const harness = makeHarness({
      s1: {
        project: projectFixture({ workspacePath: 'C:/docs/Sparkii/workspaces/bid-writing/secret-workspace-42' }),
        files: {
          'output/manuscript/03-技术方案.md': '# 技术方案\n\n技术方案正文。\n\n图源在 output/figures/fig-x.json 里。',
        },
      },
    });
    await openWorkbench(harness, 's1', '测试投标项目');
    await waitFor(() => expect(document.body.textContent).toContain('技术方案正文'));
    fireEvent.click(screen.getByTestId('export-word'));
    await waitFor(() => expect(screen.getByTestId('status-slot').textContent).toContain('已导出到'));

    const raw = harness.storeOf('s1').get(MANUSCRIPT_HEALTH_SUMMARY_FILE);
    expect(raw).toBeTruthy();
    const summary = parseManuscriptHealthSummary(raw!);
    expect(summary).not.toBeNull();
    expect(summary!.total).toBeGreaterThan(0);
    expect(summary!.counts.high).toBeGreaterThan(0);
    expect(summary!.findings.some((item) => item.code === 'PATHS')).toBe(true);
    // 只写体检字段：不带工作区绝对路径等敏感上下文；消息/建议可读。
    expect(raw).not.toContain('secret-workspace-42');
    expect(raw).not.toContain('C:/docs/Sparkii');
    const finding = summary!.findings.find((item) => item.code === 'PATHS')!;
    expect(finding.message).toContain('裸文件路径');
    expect(finding.suggestion.length).toBeGreaterThan(0);
    expect(Object.keys(finding).sort()).toEqual(
      expect.arrayContaining(['code', 'severity', 'chapter', 'line', 'excerpt', 'message', 'suggestion']),
    );

    // 同一份文件也能被 UI/工具层读回来；解析不伪造项。
    const reread = await readManuscriptHealthSummary('s1');
    expect(reread).toEqual(summary);
  });

  it('体检摘要写失败（ok:false）不阻断导出，但状态条明确反馈', async () => {
    const harness = makeHarness({
      s1: {
        project: projectFixture(),
        files: { 'output/manuscript/03-技术方案.md': '# 技术方案\n\n技术方案正文。' },
      },
    });
    harness.api.workspaceWrite.mockImplementation(async ({ sessionId, path, content }: {
      sessionId: string; path: string; content: string;
    }) => {
      if (path === MANUSCRIPT_HEALTH_SUMMARY_FILE) {
        return { ok: false, code: 'DENIED', reason: 'readonly' };
      }
      harness.storeOf(sessionId).set(path, content);
      return { ok: true, op: 'write', path };
    });
    await openWorkbench(harness, 's1', '测试投标项目');
    fireEvent.click(screen.getByTestId('export-word'));
    await waitFor(() => {
      const text = screen.getByTestId('status-slot').textContent ?? '';
      expect(text).toContain('已导出到');
      expect(text).toContain('体检摘要写入失败（不影响导出）');
    });
    expect(harness.api.compileDocx).toHaveBeenCalledTimes(1);
  });

  it('体检摘要写入抛错也不阻断导出，仍给出失败反馈', async () => {
    const harness = makeHarness({
      s1: {
        project: projectFixture(),
        files: { 'output/manuscript/03-技术方案.md': '# 技术方案\n\n技术方案正文。' },
      },
    });
    harness.api.workspaceWrite.mockImplementation(async ({ sessionId, path, content }: {
      sessionId: string; path: string; content: string;
    }) => {
      if (path === MANUSCRIPT_HEALTH_SUMMARY_FILE) throw new Error('disk full');
      harness.storeOf(sessionId).set(path, content);
      return { ok: true, op: 'write', path };
    });
    await openWorkbench(harness, 's1', '测试投标项目');
    fireEvent.click(screen.getByTestId('export-word'));
    await waitFor(() => {
      const text = screen.getByTestId('status-slot').textContent ?? '';
      expect(text).toContain('已导出到');
      expect(text).toContain('体检摘要写入失败（不影响导出）');
    });
    expect(harness.api.compileDocx).toHaveBeenCalledTimes(1);
  });

  it('列表页导出摘要写失败也给出反馈且不阻断', async () => {
    const harness = makeHarness({
      s1: {
        project: projectFixture({
          id: 'silver',
          name: '银色样本项目',
          workspacePath: 'C:/docs/Sparkii/workspaces/bid-writing/silver',
          chapters: [{ id: '2', title: '技术方案', file: '02-技术方案.md', status: 'draft' }],
        }),
        files: { 'output/manuscript/02-技术方案.md': '# 技术方案\n\n技术方案正文。' },
      },
    });
    harness.api.workspaceWrite.mockImplementation(async ({ sessionId, path, content }: {
      sessionId: string; path: string; content: string;
    }) => {
      if (path === MANUSCRIPT_HEALTH_SUMMARY_FILE) return { ok: false, code: 'DENIED', reason: 'readonly' };
      harness.storeOf(sessionId).set(path, content);
      return { ok: true, op: 'write', path };
    });
    (window as any).sparkii = harness.api;
    render(surface(null, ''));
    const exportButton = await screen.findByTestId('project-export-silver');
    await act(async () => { fireEvent.click(exportButton); });
    await waitFor(() => {
      const status = screen.getByTestId('project-list-status').textContent ?? '';
      expect(status).toContain('已导出到');
      expect(status).toContain('体检摘要写入失败（不影响导出）');
    });
    expect(harness.api.compileDocx).toHaveBeenCalledTimes(1);
  });

  it('被阻断的导出也先落体检摘要；没有命中就是空的 findings 列表', async () => {
    const harness = makeHarness({
      s1: {
        project: projectFixture(),
        files: {
          'output/manuscript/03-技术方案.md': '# 技术方案\n\n技术方案正文。\n\n验收见 pending:现场截图。',
        },
      },
    });
    await openWorkbench(harness, 's1', '测试投标项目');
    fireEvent.click(screen.getByTestId('export-word'));
    await screen.findByTestId('export-blocked');
    const summary = parseManuscriptHealthSummary(
      harness.storeOf('s1').get(MANUSCRIPT_HEALTH_SUMMARY_FILE) ?? '',
    );
    expect(summary).not.toBeNull();
    expect(summary!.blocking).toBeGreaterThan(0);
    expect(summary!.findings.some((item) => item.code === 'PLACEHOLDER_LEAK' && item.blocking)).toBe(true);

    // 纯函数：没有命中时如实写 0，不编造条目。
    const empty = buildManuscriptHealthSummary([], 123);
    expect(empty).toMatchObject({ generatedAt: 123, total: 0, counts: { high: 0, medium: 0, low: 0 }, blocking: 0, findings: [] });
    const findings = manuscriptHealthFindings([{ title: '技术方案', markdown: '图源在 output/figures/a.json 里。' }]);
    expect(buildManuscriptHealthSummary(findings, 123).findings).toHaveLength(findings.length);
  });
});

describe('D5 自动回退草稿提示并更新状态条', () => {
  it('定稿章正文被改写后回退 draft：状态条给出回退提示，不再停在「章节 2 状态：定稿」', async () => {
    const project = projectFixture({
      id: 'bid-2',
      name: '回退测试项目',
      workspacePath: 'C:/docs/Sparkii/workspaces/bid-writing/revert',
      chapters: [{ id: '2', title: '技术方案', file: '02-技术方案.md', status: 'draft' }],
      progress: { done: 0, total: 1 },
    });
    const harness = makeHarness({
      s1: {
        project,
        files: { 'output/manuscript/02-技术方案.md': '# 技术方案\n\n技术方案正文（原稿）。' },
      },
    });
    await openWorkbench(harness, 's1', '回退测试项目');
    await waitFor(() => expect(document.body.textContent).toContain('技术方案正文（原稿）'));

    fireEvent.change(screen.getByTestId('chapter-status-2'), { target: { value: 'final' } });
    await waitFor(() => expect(screen.getByTestId('status-slot').textContent).toContain('章节 2 状态：定稿'));

    harness.writeAndPublish('s1', 'output/manuscript/02-技术方案.md', '# 技术方案\n\n技术方案正文（被外部改写）。');
    await waitFor(() => expect(screen.getByTestId('status-slot').textContent).toContain('自动回退为草稿'), { timeout: 4000 });
    const slotText = screen.getByTestId('status-slot').textContent ?? '';
    expect(slotText).toContain('章节 2');
    expect(slotText).not.toContain('章节 2 状态：定稿');
    expect((screen.getByTestId('chapter-status-2') as HTMLSelectElement).value).toBe('draft');
    await waitFor(() => {
      const saved = JSON.parse(harness.storeOf('s1').get(PROJECT_FILE)!) as ProjectFile;
      expect(saved.chapters[0].status).toBe('draft');
    }, { timeout: 4000 });
  });
});

describe('D6 版本面板恢复后刷新列表与当前标记', () => {
  const V1_AT = Date.parse('2026-12-01T09:30:00Z');
  const V2_AT = Date.parse('2026-12-02T11:05:00Z');
  const CHAPTERS = [
    { id: '1', title: '投标函', file: '01-投标函.md' },
    { id: '3', title: '技术方案', file: '03-技术方案.md' },
  ];

  it('恢复后新增的版本立刻出现在列表里，当前标记跟着新版本走', async () => {
    const store = new Map<string, string>([
      ['output/versions/index.json', JSON.stringify([
        { version: 1, createdAt: V1_AT, note: '初稿', bytes: 1024, files: { '01-投标函.md': 'h1' } },
        { version: 2, createdAt: V2_AT, note: '第二版', bytes: 1024, files: { '01-投标函.md': 'h2' } },
      ])],
      ['output/versions/v1/01-投标函.md', '第一版投标函正文。'],
      ['output/versions/v2/01-投标函.md', '第二版投标函正文。'],
    ]);
    (window as any).sparkii = {
      workspaceRead: vi.fn(async ({ path }: { path: string }) => (store.has(path)
        ? { ok: true, op: 'read', path, content: store.get(path) }
        : { ok: false, code: 'INVALID', reason: 'missing' })),
      workspaceWrite: vi.fn(async ({ path, content }: { path: string; content: string }) => {
        store.set(path, content);
        return { ok: true, op: 'write', path };
      }),
    };
    const confirm = vi.fn(() => true);
    vi.stubGlobal('confirm', confirm);

    function Harness() {
      const [currentVersion, setCurrentVersion] = useState(2);
      return (
        <VersionPanel
          sessionId="s1"
          chapters={CHAPTERS}
          currentVersion={currentVersion}
          onRestore={async (version) => {
            const index = JSON.parse(store.get('output/versions/index.json')!) as Array<{
              version: number; createdAt: number; note?: string; bytes?: number; files: Record<string, string>;
            }>;
            const latest = Math.max(...index.map((item) => item.version));
            index.push(
              { version: latest + 1, createdAt: V2_AT + 1000, note: '恢复 v1 前的当前稿', bytes: 1024, files: { '01-投标函.md': 'h2' } },
              { version: latest + 2, createdAt: V2_AT + 2000, note: `恢复到 v${version.version}`, bytes: 1024, files: { '01-投标函.md': 'h1' } },
            );
            store.set('output/versions/index.json', JSON.stringify(index));
            store.set(`output/versions/v${latest + 2}/01-投标函.md`, '第一版投标函正文。');
            setCurrentVersion(latest + 2);
            return true;
          }}
          onClose={() => {}}
        />
      );
    }

    render(<Harness />);
    fireEvent.click(await screen.findByTestId('version-row-1'));
    await screen.findByTestId('version-preview');
    fireEvent.click(screen.getByTestId('version-restore'));
    fireEvent.click(await screen.findByTestId('version-restore-confirm-confirm'));
    expect(confirm).not.toHaveBeenCalled();

    await waitFor(() => expect(screen.getByTestId('version-row-4')).toBeTruthy());
    expect(screen.getByTestId('version-row-3')).toBeTruthy();
    const rows = screen.getAllByTestId(/^version-row-/).map((row) => row.getAttribute('data-version'));
    expect(rows).toEqual(['4', '3', '2', '1']);
    expect(screen.getByTestId('version-row-4').getAttribute('data-current')).toBe('true');
    expect(screen.getByTestId('version-row-2').getAttribute('data-current')).toBeNull();
    expect(screen.getByTestId('version-row-1').getAttribute('data-current')).toBeNull();
  });
});

describe('D7 自动标题同步到对话记录显示名', () => {
  it('session_title 事件即时更新左栏显示名，不新增重复会话', async () => {
    const project = projectFixture({
      id: 'bid-7',
      name: '标题同步项目',
      workspacePath: 'C:/docs/Sparkii/workspaces/bid-writing/title-sync',
    });
    const harness = makeHarness(
      {
        s1: {
          project,
          files: { 'output/manuscript/03-技术方案.md': '# 技术方案\n\n技术方案正文。' },
        },
      },
      {
        meta: [{
          id: 's1',
          workspacePath: project.workspacePath,
          updatedAt: Date.now() - 9 * 60_000,
          empty: true,
        }],
      },
    );
    await openWorkbench(harness, 's1', '标题同步项目');
    await waitFor(() => expect(document.querySelectorAll('.bw-conv-item')).toHaveLength(1));
    expect(document.querySelector('.bw-conv-name')?.textContent).toContain('新会话');
    const callsBeforeTitle = harness.api.listChatSessions.mock.calls.length;

    const autoTitle = '标书 · 你好在线';
    act(() => {
      harness.emit('chat-event', { type: 'session_title', sessionId: 's1', title: autoTitle });
    });
    await waitFor(() => expect(document.querySelector('.bw-conv-name')?.textContent).toBe(autoTitle));
    expect(document.querySelectorAll('.bw-conv-item')).toHaveLength(1);

    // 延迟重取目录：即使目录里还是旧行，事件带来的新标题也不会被盖回去，且不产生重复行。
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(harness.api.listChatSessions.mock.calls.length).toBeGreaterThan(callsBeforeTitle);
    expect(document.querySelectorAll('.bw-conv-item')).toHaveLength(1);
    expect(document.querySelector('.bw-conv-name')?.textContent).toBe(autoTitle);

    // 重进（新挂载、目录已带新标题）显示一致。
    cleanup();
    harness.metaList[0] = { ...harness.metaList[0], title: autoTitle };
    await openWorkbench(harness, 's1', autoTitle);
    await waitFor(() => expect(document.querySelector('.bw-conv-name')?.textContent).toBe(autoTitle));
    expect(document.querySelectorAll('.bw-conv-item')).toHaveLength(1);
  });
});
