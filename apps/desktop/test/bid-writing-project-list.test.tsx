/**
 * 标书项目工作列表 —— jsdom 结构与交互回归。
 *
 * 钉住设计 §4 的界面承诺：页头统计与唯一主按钮、四列、行内动作互不误触、
 * 两种空态、覆盖口径的降级文案、以及筛选/排序的本地持久化。
 * 不启动 Electron，不读真实项目数据：所有工作区 IPC 都是 fixture。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act, within } from '@testing-library/react';import BidWritingSurface from '../agents/bid-writing/surface/index.js';
import type { AgentSession } from '../src/surface/contract.js';
import type { ProjectFile } from '../agents/bid-writing/surface/project-store.js';

afterEach(() => {
  cleanup();
  delete (window as any).sparkii;
  localStorage.clear();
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

function emptySession(): AgentSession {
  return { entries: [], streaming: false, meta: {} };
}

function project(over: Partial<ProjectFile> = {}): ProjectFile {
  return {
    id: 'bid-1',
    name: '智慧园区投标文件',
    client: '云栖科技',
    projectCode: 'ZB-2026-001',
    deadline: '2027-01-15',
    status: 'drafting',
    workspacePath: 'C:/docs/Sparkii/workspaces/bid-writing/glow-fox-k7m',
    knowledgeBases: [],
    chapters: [
      { id: '1', title: '投标函', file: '01-投标函.md', status: 'final' },
      { id: '2', title: '技术方案', file: '02-技术方案.md', status: 'review' },
      { id: '3', title: '商务响应', file: '03-商务响应.md', status: 'draft' },
      { id: '4', title: '服务承诺', file: '04-服务承诺.md', status: 'todo' },
    ],
    progress: { done: 1, total: 4 },
    version: 1,
    createdAt: 1,
    updatedAt: 2,
    ...over,
  };
}

function ok(path: string, content: string) {
  return { ok: true, op: 'read', path, content };
}

interface ApiOptions {
  projects?: ProjectFile[];
  /** 每个工作区会话的额外文件（如 output/requirements-summary.json）。 */
  files?: Record<string, Record<string, string>>;
  compileDelay?: boolean;
}

/**
 * 四章各给一句正文：**空章现在会拦导出**（P0-4 ③：有章标题、正文为空 ⇒ 交出去就是漏了一章）。
 * 不给正文的话所有「点导出」的用例都会停在闸门上，测的就不是导出流程了。
 */
const DEFAULT_CHAPTERS: Record<string, string> = {
  'output/manuscript/01-投标函.md': '# 投标函\n\n我方响应如下。',
  'output/manuscript/02-技术方案.md': '# 技术方案\n\n总体架构如下。',
  'output/manuscript/03-商务响应.md': '# 商务响应\n\n商务条款全部响应。',
  'output/manuscript/04-服务承诺.md': '# 服务承诺\n\n服务响应时间 2 小时。',
};

function makeApi(options: ApiOptions = {}) {
  const projects = options.projects ?? [project()];
  const store = new Map<string, string>();
  for (const [sid, project] of projects.entries()) {
    for (const [path, content] of Object.entries(DEFAULT_CHAPTERS)) store.set(`s${sid + 1}:${path}`, content);
  }
  const sessions = projects.map((p, index) => ({
    id: `s${index + 1}`,
    workspacePath: p.workspacePath,
    updatedAt: 10,
  }));
  const bySession = new Map(sessions.map((s, index) => [s.id, projects[index]]));
  for (const [sid, files] of Object.entries(options.files ?? {})) {
    for (const [path, content] of Object.entries(files)) store.set(`${sid}:${path}`, content);
  }
  let resolveCompile: (value: unknown) => void = () => {};
  const compilePromise = new Promise((resolve) => { resolveCompile = resolve; });
  const api: any = {
    on: vi.fn(() => () => {}),
    listChatSessions: vi.fn().mockResolvedValue(sessions),
    workspaceRead: vi.fn(async ({ sessionId, path }: { sessionId: string; path: string }) => {
      const key = `${sessionId}:${path}`;
      if (store.has(key)) return ok(path, store.get(key)!);
      const entry = bySession.get(sessionId);
      if (path === 'project.json' && entry) return ok(path, JSON.stringify(entry));
      return { ok: false, code: 'INVALID', reason: 'none' };
    }),
    workspaceWrite: vi.fn(async ({ sessionId, path, content }: { sessionId: string; path: string; content: string }) => {
      store.set(`${sessionId}:${path}`, content);
      return { ok: true, op: 'write', path };
    }),
    workspaceList: vi.fn().mockResolvedValue({ ok: true, entries: [] }),
    workspaceMkdir: vi.fn().mockResolvedValue({ ok: true }),
    workspaceReadBytes: vi.fn().mockResolvedValue({ ok: false, code: 'INVALID', reason: 'none' }),
    workspaceWriteBytes: vi.fn().mockResolvedValue({ ok: true }),
    setChatTitle: vi.fn().mockResolvedValue({ ok: true }),
    setSessionKnowledge: vi.fn().mockResolvedValue({ ok: true }),
    listRagDatasets: vi.fn().mockResolvedValue({ ok: true, datasets: [] }),
    createSession: vi.fn().mockResolvedValue({ ok: true, sessionId: 's-new' }),
    allocateAutoWorkspace: vi.fn().mockResolvedValue({ workspacePath: 'C:/docs/Sparkii/workspaces/bid-writing/new' }),
    promptSession: vi.fn().mockResolvedValue({ ok: true }),
    compileDocx: vi.fn(() => (options.compileDelay ? compilePromise : Promise.resolve({ ok: true }))),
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
    resolveCompile: (value: unknown) => resolveCompile(value),
  };
  return api;
}

function renderList(api: any) {
  (window as any).sparkii = api;
  return render(
    <BidWritingSurface
      agent={{ id: 'bid-writing', name: '标书写作智能体', surfaceType: 'custom' } as any}
      sessionId={null}
      mode="live"
      session={emptySession()}
      actions={ACTIONS as any}
      title="标书写作"
    />,
  );
}

async function ready(api: any) {
  renderList(api);
  await screen.findByTestId('project-list-body');
}

describe('项目列表 — 页头与四列', () => {
  it('页头给总数 / 编制中 / 7 天内截标，右侧只有唯一页面级主按钮', async () => {
    const draft = project({ id: 'a', name: '智慧园区', deadline: '2026-12-31' });
    const setup = project({
      id: 'b', name: '地铁安检', status: 'setup', chapters: [], progress: { done: 0, total: 0 },
      workspacePath: 'C:/w/b', deadline: null,
    });
    const api = makeApi({ projects: [draft, setup] });
    await ready(api);
    const stats = await screen.findByTestId('project-list-stats');
    expect(stats.textContent).toContain('共 2 个项目');
    expect(stats.textContent).toContain('编制中 1');
    const head = document.querySelector('.bw-list-head') as HTMLElement;
    const primary = head.querySelectorAll('.bw-btn-primary');
    expect(primary.length).toBe(1);
    expect(primary[0].textContent).toContain('新建项目');
  });

  it('每行四列：项目与工作区、章节进度、需求响应、下一步操作', async () => {
    const api = makeApi();
    await ready(api);
    const columns = document.querySelector('.bw-proj-columns') as HTMLElement;
    expect(columns.textContent).toContain('项目与工作区');
    expect(columns.textContent).toContain('章节进度');
    expect(columns.textContent).toContain('需求响应');
    expect(columns.textContent).toContain('下一步操作');
    // 四段条：定稿 1 / 待复核 1 / 写作中 1 / 待写 1。
    const meter = await screen.findByTestId('chapter-meter-bid-1');
    expect(meter.getAttribute('aria-label')).toContain('定稿 1');
    expect(meter.querySelectorAll('.bw-seg-part').length).toBe(4);
    expect(screen.getByTestId('project-state-bid-1').textContent).toBe('待复核');
    expect(screen.getByTestId('project-continue-bid-1')).toBeTruthy();
    expect(screen.getByTestId('project-progress-bid-1')).toBeTruthy();
    expect(screen.getByTestId('project-export-bid-1')).toBeTruthy();
    // 窄窗两列时靠这三个小标签区分字段（宽窗有表头，标签本身不显示但必须在 DOM 里）。
    const labels = [...document.querySelectorAll('[data-testid="project-row-bid-1"] .bw-proj-field-label')].map((n) => n.textContent);
    expect(labels).toEqual(['章节进度', '需求响应', '下一步']);
    expect(screen.getByTestId('project-workspace-bid-1')).toBeTruthy();
  });

  it('中文长项目名省略时带完整 title 提示', async () => {
    const longName = '城市轨道交通信号系统运维服务采购项目（2027—2029 年度）';
    const api = makeApi({ projects: [project({ id: 'long', name: longName })] });
    await ready(api);
    const name = await screen.findByTestId('project-open-long');
    expect(name.textContent).toBe(longName);
    expect(name.getAttribute('title')).toBe(longName);
  });

  it('0/0 不画 0%：显示「大纲尚未生成，先确认资料与补充需求」且没有分段条', async () => {
    const api = makeApi({
      projects: [project({ id: 'a', status: 'setup', chapters: [], progress: { done: 0, total: 0 } })],
    });
    await ready(api);
    expect(await screen.findByText(/大纲尚未生成，先确认资料与补充需求/)).toBeTruthy();
    expect(screen.queryByTestId('chapter-meter-a')).toBeNull();
    expect((screen.getByTestId('project-export-a') as HTMLButtonElement).disabled).toBe(true);
  });

  it('没有核对结果时显示「未核对 / 开始核对」，绝不显示 0% 或 100%', async () => {
    const api = makeApi();
    await ready(api);
    const coverage = await screen.findByTestId('project-coverage-bid-1');
    expect(coverage.textContent).toContain('未核对');
    expect(screen.getByTestId('project-check-bid-1')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/覆盖率\s*(0|100)%/);
  });

  it('有核对摘要时显示有证据的覆盖率与待补条数，过期会标注', async () => {
    const summary = {
      version: 1, generatedAt: 5, sourceUpdatedAt: 5,
      total: 4, covered: 1, partial: 1, uncovered: 1, pending: 3, ratio: 0.25,
    };
    const api = makeApi({
      files: { s1: { 'output/requirements-summary.json': JSON.stringify(summary) } },
    });
    await ready(api);
    const coverage = await screen.findByTestId('project-coverage-bid-1');
    await waitFor(() => expect(coverage.textContent).toContain('已覆盖 1 / 4'));
    expect(coverage.textContent).toContain('待补 3');
    expect(coverage.textContent).toContain('25%');
    // 摘要生成（t=5）早于项目更新（t=2）？否 —— 项目更早，所以不过期。
    expect(coverage.textContent).not.toContain('结果可能过期');
  });
});

describe('项目列表 — 筛选、排序、空态', () => {
  it('搜索匹配项目名 / 甲方 / 编号；清除筛选恢复全部', async () => {
    const api = makeApi({
      projects: [
        project({ id: 'a', name: '智慧园区', workspacePath: 'C:/w/a' }),
        project({ id: 'b', name: '地铁安检', client: '轨道集团', projectCode: 'ZB-9', workspacePath: 'C:/w/b' }),
      ],
    });
    await ready(api);
    const search = screen.getByTestId('project-search') as HTMLInputElement;
    fireEvent.change(search, { target: { value: '轨道' } });
    await waitFor(() => expect(screen.queryByTestId('project-row-a')).toBeNull());
    expect(screen.getByTestId('project-row-b')).toBeTruthy();
    const summaryLine = screen.getByTestId('project-filter-summary');
    expect(summaryLine.textContent).toContain('筛选结果 1 / 2');
    // 无结果才有清除入口也要能回全量。
    fireEvent.change(search, { target: { value: '不存在的项目' } });
    await screen.findByTestId('project-empty-no-results');
    fireEvent.click(screen.getByTestId('project-empty-clear'));
    await waitFor(() => expect(screen.getByTestId('project-row-a')).toBeTruthy());
  });

  it('四态筛选与排序写进 localStorage（下次打开保持）', async () => {
    const api = makeApi({
      projects: [
        project({ id: 'a', name: '智慧园区', workspacePath: 'C:/w/a', updatedAt: 5 }),
        project({ id: 'b', name: '地铁安检', status: 'exported', workspacePath: 'C:/w/b', updatedAt: 9 }),
      ],
    });
    await ready(api);
    fireEvent.click(screen.getByTestId('project-filter-exported'));
    await waitFor(() => expect(screen.queryByTestId('project-row-a')).toBeNull());
    fireEvent.change(screen.getByTestId('project-sort'), { target: { value: 'deadline' } });
    fireEvent.click(screen.getByTestId('project-view-cards'));
    await waitFor(() => {
      const raw = localStorage.getItem('bw:project-list:prefs');
      expect(raw).toBeTruthy();
      expect(JSON.parse(raw!)).toEqual({ view: 'cards', state: 'exported', sort: 'deadline' });
    });
  });

  it('首次使用空态解释项目工作区并给新建按钮；筛选无结果只给清除', async () => {
    const api = makeApi({ projects: [] });
    await ready(api);
    const empty = await screen.findByTestId('project-empty-first-use');
    expect(empty.textContent).toContain('还没有项目');
    expect(empty.textContent).toContain('input');
    expect(screen.getByTestId('project-empty-new')).toBeTruthy();
  });
});

describe('项目列表 — 行内动作', () => {
  it('继续写作恢复上次章节，进度定位到未完成章', async () => {
    ACTIONS.openSession.mockClear();
    const api = makeApi();
    await ready(api);
    await screen.findByTestId('project-continue-bid-1');
    // 继续写作不指定章节：workbench 从 bw:chapter 恢复用户上次的位置。
    fireEvent.click(screen.getByTestId('project-continue-bid-1'));
    await waitFor(() => expect(ACTIONS.openSession).toHaveBeenCalled());
    expect(localStorage.getItem('bw:chapter:bid-1')).toBeNull();
    // 进度：待复核章优先，直接钉住落点。
    fireEvent.click(screen.getByTestId('project-progress-bid-1'));
    await waitFor(() => expect(localStorage.getItem('bw:chapter:bid-1')).toBe('2'));
  });

  it('点按钮不触发行点击：导出不打开项目', async () => {
    ACTIONS.openSession.mockClear();
    const api = makeApi();
    await ready(api);
    await screen.findByTestId('project-export-bid-1');
    await act(async () => { fireEvent.click(screen.getByTestId('project-export-bid-1')); });
    await waitFor(() => expect(api.compileDocx).toHaveBeenCalledTimes(1));
    expect(ACTIONS.openSession).not.toHaveBeenCalled();
    expect(localStorage.getItem('bw:chapter:bid-1')).toBeNull();
  });

  it('导出进行中禁用重复点击，成功后给产物位置与「再次导出」', async () => {
    const api = makeApi({ compileDelay: true });
    await ready(api);
    const button = await screen.findByTestId('project-export-bid-1') as HTMLButtonElement;
    await act(async () => { fireEvent.click(button); });
    await waitFor(() => expect(button.textContent).toContain('导出中'));
    expect(button.disabled).toBe(true);
    await act(async () => { fireEvent.click(button); });
    expect(api.compileDocx).toHaveBeenCalledTimes(1);
    await act(async () => { api.resolveCompile({ ok: true }); });
    const banner = await screen.findByTestId('project-export-banner');
    expect(banner.textContent).toContain('output/final/投标文件.docx');
    // 已导出不是终态：按钮改成「再次导出」，操作仍可用。
    await waitFor(() => expect(screen.getByTestId('project-export-bid-1').textContent).toContain('再次导出'));
    expect((screen.getByTestId('project-export-bid-1') as HTMLButtonElement).disabled).toBe(false);
  });

  it('导出体检：正文引用指错的那条在列表页横幅里看得见', async () => {
    // 四章都有正文：否则「有 N 个章节还没有正文」也会占一条提示，这条断言的 1 条就成 2 条。
    const api = makeApi({
      compileDelay: true,
      files: {
        s1: {
          'output/manuscript/01-投标函.md': '投标函正文。',
          'output/manuscript/02-技术方案.md': '技术方案正文。',
          'output/manuscript/03-商务响应.md': '商务响应正文。',
          'output/manuscript/04-服务承诺.md': '服务承诺正文。',
        },
      },
    });
    await ready(api);
    const button = await screen.findByTestId('project-export-bid-1') as HTMLButtonElement;
    await act(async () => { fireEvent.click(button); });
    await act(async () => {
      api.resolveCompile({
        ok: true,
        warnings: ['正文引用了不存在的图 fig-9999（第 3 段）'],
      });
    });
    const warnings = await screen.findByTestId('project-export-warnings');
    expect(warnings.textContent).toContain('1 条提示');
    expect(warnings.textContent).toContain('正文引用了不存在的图 fig-9999');
  });

  it('正文体检：命中按高/中/低分组，横幅报高严重度条数', async () => {
    const api = makeApi({
      compileDelay: true,
      files: {
        s1: {
          'output/manuscript/01-投标函.md': '投标函正文。\n\n图源在 output/figures/fig-x.json 里。',
          'output/manuscript/02-技术方案.md': '技术方案正文。',
          'output/manuscript/03-商务响应.md': '商务响应正文。',
          'output/manuscript/04-服务承诺.md': '服务承诺正文。',
        },
      },
    });
    await ready(api);
    const button = await screen.findByTestId('project-export-bid-1') as HTMLButtonElement;
    await act(async () => { fireEvent.click(button); });
    await act(async () => { api.resolveCompile({ ok: true }); });
    // 横幅：只把高严重度条数摆在明面上。
    const summary = await screen.findByTestId('project-export-findings-summary');
    expect(summary.textContent).toContain('高 1');
    expect(summary.textContent).toContain('高严重度请先改');
    // 明细：高分组里能看见「裸文件路径」与章名行号。
    const high = await screen.findByTestId('manuscript-findings-high');
    expect(high.textContent).toContain('裸文件路径');
    expect(high.textContent).toContain('《投标函》第 3 行');
  });

  it('残留占位语法会拦住导出（错的语法不该交出去）', async () => {
    const api = makeApi({
      compileDelay: true,
      files: {
        s1: {
          'output/manuscript/01-投标函.md': '投标函正文。\n\n验收记录见 pending:节能验收截图。',
          'output/manuscript/02-技术方案.md': '技术方案正文。',
          'output/manuscript/03-商务响应.md': '商务响应正文。',
          'output/manuscript/04-服务承诺.md': '服务承诺正文。',
        },
      },
    });
    await ready(api);
    const button = await screen.findByTestId('project-export-bid-1') as HTMLButtonElement;
    await act(async () => { fireEvent.click(button); });
    await waitFor(() => expect(document.querySelector('.bw-status')?.textContent).toMatch(/残留占位语法/));
    expect(api.compileDocx).not.toHaveBeenCalled();
    expect(screen.queryByTestId('project-export-banner')).toBeNull();
  });

  it('导出格式：横幅显示摘要行与逐条对照，没识别的条款在提示里点名', async () => {
    const api = makeApi({ compileDelay: true });
    await ready(api);
    const button = await screen.findByTestId('project-export-bid-1') as HTMLButtonElement;
    await act(async () => { fireEvent.click(button); });
    await act(async () => {
      api.resolveCompile({
        ok: true,
        warnings: ['有 1 条格式要求没识别，请人工核对：「页码用罗马数字编排」'],
        format: {
          line: '本次导出格式：仿宋小四 / 固定 22 磅行距 / 左边距 3.00cm / 图号 1-1（来源：招标要求 2 条）',
          fromRequirements: true,
          requirementCount: 2,
          unresolved: ['页码用罗马数字编排'],
          bindings: [
            { text: '正文仿宋小四', settings: ['正文字体 仿宋', '正文字号 小四'] },
            { text: '页码用罗马数字编排', settings: [] },
          ],
        },
      });
    });
    const banner = await screen.findByTestId('project-export-banner');
    expect(banner.textContent).toContain('本次导出格式：仿宋小四');
    expect(banner.textContent).toContain('来源：招标要求 2 条');
    const details = await screen.findByTestId('export-format-details');
    expect(details.textContent).toContain('正文字体 仿宋');
    expect(details.textContent).toContain('未识别：本次没应用到文件里，需人工核对');
    const warnings = await screen.findByTestId('project-export-warnings');
    expect(warnings.textContent).toContain('有 1 条格式要求没识别');
  });
});

describe('项目列表 — 需求摘要的落盘与过期标记', () => {
  it('摘要早于项目最后更新 → 标注「结果可能过期」', async () => {
    const summary = {
      version: 1, generatedAt: 1, sourceUpdatedAt: 1,
      total: 4, covered: 2, partial: 1, uncovered: 1, pending: 2, ratio: 0.5,
    };
    const api = makeApi({
      files: { s1: { 'output/requirements-summary.json': JSON.stringify(summary) } },
    });
    await ready(api);
    const coverage = await screen.findByTestId('project-coverage-bid-1');
    await waitFor(() => expect(coverage.textContent).toContain('结果可能过期'));
    expect(coverage.textContent).toContain('已覆盖 2 / 4');
  });

  it('工作台读到核对结果后落成只读摘要（generatedAt = 清单 updatedAt）', async () => {
    const requirements = {
      version: 1,
      source: { file: 'input/招标文件.md', importedAt: 1 },
      updatedAt: 7,
      items: [{
        id: 'R-001', kind: 'scoring', text: '提供双活部署方案', chapterId: '1', owner: '',
        status: 'covered', evidence: '1 投标函 第 1 段："双活部署"', note: '',
      }],
    };
    const api = makeApi({ files: { s1: { 'input/requirements.json': JSON.stringify(requirements) } } });
    (window as any).sparkii = api;
    render(
      <BidWritingSurface
        agent={{ id: 'bid-writing', name: '标书写作智能体', surfaceType: 'custom' } as any}
        sessionId="s1"
        mode="live"
        session={emptySession()}
        actions={ACTIONS as any}
        title="标书写作"
      />,
    );
    await screen.findByText('章节大纲');
    await waitFor(() => expect(api.store.get('s1:output/requirements-summary.json')).toBeTruthy());
    const summary = JSON.parse(api.store.get('s1:output/requirements-summary.json'));
    expect(summary.covered).toBe(1);
    expect(summary.total).toBe(1);
    expect(summary.generatedAt).toBe(7);
  });
});

describe('项目列表 — 读取失败不许伪装成「还没有项目」（S3 / P1-18）', () => {
  it('目录读取失败：保留上次成功列表 + 独立错误态，重试成功后错误态消失', async () => {
    const p = project();
    const api = makeApi({ projects: [p] });
    const handlers: Record<string, (payload: unknown) => void> = {};
    api.on = vi.fn((channel: string, cb: (payload: unknown) => void) => {
      handlers[channel] = cb;
      return () => {};
    });
    await ready(api);
    expect(await screen.findByTestId('project-row-bid-1')).toBeTruthy();

    // 第二次刷新（工作区广播触发）时目录 IPC 拒绝。
    api.listChatSessions.mockRejectedValue(new Error('目录不可用'));
    await act(async () => { handlers['workspace-relocated']?.({ workspacePath: 'C:/w/elsewhere' }); });
    const error = await screen.findByTestId('project-list-error');
    expect(error.textContent).toContain('目录不可用');
    expect(screen.getByTestId('project-list-retry')).toBeTruthy();
    // 旧列表还在，且没有被说成「首次使用」。
    expect(screen.getByTestId('project-row-bid-1')).toBeTruthy();
    expect(screen.queryByTestId('project-empty-first-use')).toBeNull();

    // 目录恢复后点重试：错误态消失，列表照旧。
    api.listChatSessions.mockResolvedValue([{ id: 's1', workspacePath: p.workspacePath, updatedAt: 10 }]);
    await act(async () => { fireEvent.click(screen.getByTestId('project-list-retry')); });
    await waitFor(() => expect(screen.queryByTestId('project-list-error')).toBeNull());
    expect(screen.getByTestId('project-row-bid-1')).toBeTruthy();
  });

  it('单个 project.json 读不出来：该行标「无法读取」，其它行照常', async () => {
    const good = project({ id: 'a', name: '智慧园区', workspacePath: 'C:/w/a' });
    const bad = project({ id: 'b', name: '地铁安检', workspacePath: 'C:/w/b' });
    const api = makeApi({ projects: [good, bad] });
    const inner = api.workspaceRead;
    api.workspaceRead = vi.fn(async (arg: { sessionId: string; path: string }) => {
      if (arg.sessionId === 's2' && arg.path === 'project.json') {
        return { ok: false, code: 'INVALID', reason: 'corrupt' };
      }
      return inner(arg);
    });
    await ready(api);

    const row = await screen.findByTestId('project-unreadable-row');
    expect(row.getAttribute('data-workspace')).toBe('C:/w/b');
    expect(within(row).getByText('无法读取')).toBeTruthy();
    expect(within(row).getByTestId('project-unreadable-reason').textContent).toContain('project.json 读不出来');
    // 读不出来的项目不给打开 / 导出动作（不拿未知状态骗用户）。
    expect(within(row).queryByTestId('project-export-C:/w/b')).toBeNull();
    // 其它项目照常，整份列表不因单个文件损坏落进错误态。
    expect(screen.getByTestId('project-row-a')).toBeTruthy();
    expect(screen.getByTestId('project-export-a')).toBeTruthy();
    expect(screen.queryByTestId('project-list-error')).toBeNull();
  });

  it('空目录仍是「首次使用」空态（不是错误态）', async () => {
    const api = makeApi({ projects: [] });
    await ready(api);
    expect(await screen.findByTestId('project-empty-first-use')).toBeTruthy();
    expect(screen.queryByTestId('project-list-error')).toBeNull();
  });
});
