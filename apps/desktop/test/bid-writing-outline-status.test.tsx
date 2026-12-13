/**
 * 章节状态 + 可编辑大纲 —— 工作台接线（真实 IPC 假实现，project.json 真读真写）。
 *
 * 钉住四件事：
 *  a. 四态切换写进 project.json，重读一致；老项目没有 status → 未开始（不改盘）；
 *  b. 顶栏进度按「定稿」数算（不是 0/0，也不是总数），项目卡同一口径；
 *  c. 新增/重命名/移动/删除只改 chapters：重命名 id 与文件路径不变、移动顺序正确、
 *     删除后正文文件仍在盘上（声明的策略），要求清单里挂着的条目变成「章节已删除」；
 *  d. 智能体（写文件，不经过界面）改了正文 → 该章自动落「草稿」。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';
import BidWritingSurface from '../agents/bid-writing/surface/index.js';
import { readProject, PROJECT_FILE } from '../agents/bid-writing/surface/project-store.js';
import type { AgentSession } from '../src/surface/contract.js';
import type { ProjectFile } from '../agents/bid-writing/surface/project-store.js';

afterEach(() => {
  cleanup();
  delete (window as any).sparkii;
  localStorage.clear();
});

/** 老项目：chapters 里一个 status 都没有（这条路径必须按「未开始」读）。 */
function projectFixture(over: Partial<ProjectFile> = {}): ProjectFile {
  return {
    id: 'bid-1',
    name: '智慧园区投标文件',
    status: 'drafting',
    workspacePath: 'C:/docs/Sparkii/workspaces/bid-writing/glow-fox-k7m',
    knowledgeBases: [],
    chapters: [
      { id: '1', title: '投标函', file: '01-投标函.md' },
      { id: '3', title: '技术方案', file: '03-技术方案.md' },
      { id: '3.1', title: '总体架构', file: '03-01-总体架构.md' },
    ],
    progress: { done: 0, total: 3 },
    version: 1,
    createdAt: 1,
    updatedAt: 2,
    ...over,
  };
}

const MANUSCRIPT: Record<string, string> = {
  'output/manuscript/01-投标函.md': '投标函正文',
  'output/manuscript/03-技术方案.md': '技术方案正文',
  'output/manuscript/03-01-总体架构.md': '总体架构正文',
};

/** 与主进程同口径：版本 = 内容哈希（同内容重写不制造事件）。 */
function hashOf(text: string): string {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

const REQUIREMENTS_JSON = `{
  "version": 1,
  "source": { "file": "input/招标文件.md", "importedAt": 1 },
  "items": [
    { "id": "R-001", "kind": "scoring", "text": "技术方案针对性", "chapterId": "3.1", "owner": "", "status": "uncovered", "evidence": "", "note": "" },
    { "id": "R-002", "kind": "format", "text": "目录与正文一致", "chapterId": "1", "owner": "", "status": "covered", "evidence": "", "note": "" }
  ]
}`;

/**
 * 假平台：`project.json` 真读真写（写进去的下一拍读出来必须一致），
 * 其它路径落内存 Map。这是"重读一致"能被断言的前提。
 */
function makeApi(initialProject: ProjectFile = projectFixture(), files: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries({ ...MANUSCRIPT, ...files }));
  store.set(PROJECT_FILE, JSON.stringify(initialProject, null, 2));
  const writes: Array<{ path: string; content: string }> = [];
  // P0：正文/大纲变化的唯一触发源是产物版本事件（不再是 token/entries 的尾沿）。
  const listeners = new Map<string, Set<(payload: any) => void>>();
  const versions = new Map<string, string>();
  for (const [path, content] of store) versions.set(path, hashOf(content));
  let seq = 0;
  const publish = (path: string) => {
    const version = hashOf(store.get(path) ?? '');
    if (versions.get(path) === version) return;
    versions.set(path, version);
    seq += 1;
    const payload = { workspaceId: 'ws-outline', seq, changes: [{ path, version, kind: 'artifact' }] };
    for (const listener of listeners.get('artifact') ?? []) listener(payload);
  };
  return {
    store,
    writes,
    publish,
    project(): ProjectFile {
      return JSON.parse(String(store.get(PROJECT_FILE))) as ProjectFile;
    },
    on: vi.fn((channel: string, cb: (payload: any) => void) => {
      const set = listeners.get(channel) ?? new Set();
      set.add(cb);
      listeners.set(channel, set);
      return () => set.delete(cb);
    }),
    artifactsResolveWorkspace: vi.fn(async () => ({ workspaceId: 'ws-outline', seq })),
    artifactsVersions: vi.fn(async ({ paths }: { paths: string[] }) => {
      const out: Record<string, string> = {};
      for (const path of paths) {
        const version = versions.get(path);
        if (version) out[path] = version;
      }
      return out;
    }),
    listChatSessions: vi.fn().mockResolvedValue([]),
    workspaceRead: vi.fn(async ({ path }: { path: string }) => (
      store.has(path)
        ? { ok: true, op: 'read', path, content: store.get(path) }
        : { ok: false, code: 'INVALID', reason: 'none' }
    )),
    workspaceWrite: vi.fn(async ({ path, content }: { path: string; content: string }) => {
      store.set(path, content);
      writes.push({ path, content });
      // 主进程 watcher 会看见这次写盘（本组件自己写的 project.json 也算）。
      publish(path);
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
    compileDocx: vi.fn().mockResolvedValue({ ok: true }),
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

function emptySession(entries: AgentSession['entries'] = []): AgentSession {
  return { entries, streaming: false, meta: {} };
}

function renderSurface(session: AgentSession = emptySession()) {
  return render(
    <BidWritingSurface
      agent={{ id: 'bid-writing', name: '标书写作智能体', surfaceType: 'custom' } as never}
      sessionId="s1"
      mode="live"
      session={session}
      actions={actions as never}
      title="智慧园区投标文件"
    />,
  );
}

/** 等大纲渲染出来（项目读取 + 首章读取都完成了）。 */
async function waitForOutline() {
  await screen.findByText('章节大纲');
  await waitFor(() => expect(screen.getByTestId('chapter-3')).toBeTruthy());
}

function statusValue(id: string): string {
  return (screen.getByTestId(`chapter-status-${id}`) as HTMLSelectElement).value;
}

describe('章节状态 — 四态写盘、重读一致、老数据按未开始', () => {
  it('reads a project without status fields as 未开始 and does not rewrite the file', async () => {
    const api = makeApi();
    (window as any).sparkii = api;
    renderSurface();
    await waitForOutline();

    // 老数据：没有 status 字段 → 全部「未开始」，绝不猜成草稿。
    expect(statusValue('1')).toBe('todo');
    expect(statusValue('3')).toBe('todo');
    expect(statusValue('3.1')).toBe('todo');
    expect(screen.getAllByRole('combobox').length).toBeGreaterThanOrEqual(3);
    // 只是读，不许迁移：project.json 一个字节都没动。
    expect(api.writes.some((w) => w.path === PROJECT_FILE)).toBe(false);
    expect(api.project().chapters.every((c) => c.status === undefined)).toBe(true);
  });

  it('writes each of the four states to project.json and reads them back consistently', async () => {
    const api = makeApi();
    (window as any).sparkii = api;
    renderSurface();
    await waitForOutline();

    const setStatus = async (id: string, status: string) => {
      await act(async () => {
        fireEvent.change(screen.getByTestId(`chapter-status-${id}`), { target: { value: status } });
      });
    };
    // 未开始 → 草稿 → 待复核 → 定稿，再回退（允许任意方向）。
    await setStatus('1', 'draft');
    await waitFor(() => expect(api.project().chapters[0].status).toBe('draft'));
    await setStatus('1', 'review');
    await waitFor(() => expect(api.project().chapters[0].status).toBe('review'));
    await setStatus('1', 'final');
    await waitFor(() => expect(api.project().chapters[0].status).toBe('final'));
    // 其它章节不受影响（写盘时老数据顺带归一成 todo，但值仍是「未开始」，不是被改了状态）。
    expect(api.project().chapters.map((c) => c.status)).toEqual(['final', 'todo', 'todo']);

    // 回退：定稿 → 草稿。
    await setStatus('1', 'draft');
    await waitFor(() => expect(api.project().chapters[0].status).toBe('draft'));

    // 换章再写一遍，确认落盘的是"按 id"而不是"按位置"。
    await setStatus('3.1', 'review');
    await waitFor(() => expect(api.project().chapters[2].status).toBe('review'));

    // 重读一致：readProject 看到的与写进去的是同一份。
    const reread = await readProject('s1');
    expect(reread?.chapters.map((c) => [c.id, c.status])).toEqual([
      ['1', 'draft'], ['3', 'todo'], ['3.1', 'review'],
    ]);
    // 文件里的 progress 也顺手对齐（不再是 0/0）。
    expect(api.project().progress).toEqual({ done: 0, total: 3 });
  });

  it('writes 定稿 into the file and then counts it in the top-bar progress', async () => {
    const api = makeApi();
    (window as any).sparkii = api;
    renderSurface();
    await waitForOutline();

    // 顶栏进度是真实数字：0 定稿 / 3 章，不是 0/0。
    const progress = await screen.findByTestId('chapter-progress');
    expect(progress.textContent).toBe('已定稿 0 / 3');
    expect(progress.textContent).not.toContain('0/0');

    await act(async () => {
      fireEvent.change(screen.getByTestId('chapter-status-3'), { target: { value: 'final' } });
    });
    await waitFor(() => expect(screen.getByTestId('chapter-progress').textContent).toBe('已定稿 1 / 3'));
    // 定稿章节写进 project.json.progress，别的消费者（项目卡）也是同一口径。
    expect(api.project().progress).toEqual({ done: 1, total: 3 });

    await act(async () => {
      fireEvent.change(screen.getByTestId('chapter-status-3'), { target: { value: 'review' } });
    });
    // 撤回定稿 → 进度跟着回落（进度不是一次性计数）。
    await waitFor(() => expect(screen.getByTestId('chapter-progress').textContent).toBe('已定稿 0 / 3'));
  });

  it('marks the chapters an agent just wrote as 草稿 on the first turn (outline + body in one go)', async () => {
    // 首轮：项目刚建、还没有章节，智能体一个回合里把大纲和正文都写了。
    const api = makeApi(projectFixture({ chapters: [], progress: { done: 0, total: 0 } }));
    (window as any).sparkii = api;
    const { rerender } = renderSurface();
    await screen.findByText('章节大纲');

    // 智能体写 project.json（两章）+ 第一章正文；第二章只有标题占位。
    api.store.set(PROJECT_FILE, JSON.stringify({
      ...api.project(),
      chapters: [
        { id: '1', title: '投标函', file: '01-投标函.md' },
        { id: '2', title: '商务条款', file: '02-商务条款.md' },
      ],
    }, null, 2));
    api.store.set('output/manuscript/01-投标函.md', '# 投标函\n\n致：某某公司\n\n我方认真研究了招标文件。\n');
    api.store.set('output/manuscript/02-商务条款.md', '# 商务条款\n\n');
    // 主进程 watcher 定版后发产物事件（真实顺序：文件先落盘，再来事件）。
    api.publish('output/manuscript/01-投标函.md');
    api.publish('output/manuscript/02-商务条款.md');
    api.publish(PROJECT_FILE);

    rerender(
      <BidWritingSurface
        agent={{ id: 'bid-writing', name: '标书写作智能体', surfaceType: 'custom' } as never}
        sessionId="s1"
        mode="live"
        session={emptySession([{ kind: 'message', role: 'assistant', text: '大纲与第 1 章已完成' } as never])}
        actions={actions as never}
        title="智慧园区投标文件"
      />,
    );

    await waitFor(() => {
      const ids = api.project().chapters.map((c) => [c.id, c.status]);
      expect(ids).toEqual([['1', 'draft'], ['2', 'todo']]);
    }, { timeout: 4000 });
    // 只有标题占位的章不算“写了正文”。
    await waitFor(() => expect(screen.getByTestId('chapter-progress').textContent).toBe('已定稿 0 / 2'));
  }, 15000);

  it('marks a chapter 草稿 when the agent rewrites its content on disk', async () => {
    const api = makeApi(projectFixture({
      chapters: [
        { id: '1', title: '投标函', file: '01-投标函.md', status: 'review' },
        { id: '3', title: '技术方案', file: '03-技术方案.md', status: 'final' },
      ],
      progress: { done: 1, total: 2 },
    }));
    (window as any).sparkii = api;
    const { rerender } = renderSurface();
    await waitForOutline();
    // 打开项目只是建立基线：已有的待复核/定稿不许被刷成草稿。
    expect(statusValue('1')).toBe('review');
    expect(statusValue('3')).toBe('final');

    // 智能体通过 write 工具改正文（不经过界面）→ watcher 定版 → 产物事件。
    api.store.set('output/manuscript/01-投标函.md', '投标函正文（智能体重写）');
    api.publish('output/manuscript/01-投标函.md');
    const entry = { kind: 'message', role: 'assistant', text: '已重写第 1 章' } as never;
    rerender(
      <BidWritingSurface
        agent={{ id: 'bid-writing', name: '标书写作智能体', surfaceType: 'custom' } as never}
        sessionId="s1"
        mode="live"
        session={emptySession([entry])}
        actions={actions as never}
        title="智慧园区投标文件"
      />,
    );

    // 产物事件到达即重读工作区 → 认到正文变了 → 落草稿（不再等 1.5s 尾沿）。
    await waitFor(() => expect(api.project().chapters[0].status).toBe('draft'), { timeout: 4000 });
    // 没被改的章节保持原状态（不是"改一章全刷草稿"）。
    expect(api.project().chapters[1].status).toBe('final');
    await waitFor(() => expect(statusValue('1')).toBe('draft'));
  }, 15000);
});

describe('大纲编辑 — 新增/改名/移动/删除', () => {
  /**
   * 六个行内操作现在收在行尾的「⋯」菜单里（行宽只够一个入口：常驻按钮会把
   * 260px 列里的章节名压到 20px）。用例统一走「点 ⋯ → 选菜单项」，
   * 顺带把“动作仍然一只手点到”这条契约固定住。
   */
  async function chooseRowAction(chapterId: string, action: string) {
    fireEvent.click(screen.getByRole('button', { name: `章节操作 ${chapterId}` }));
    fireEvent.click(await screen.findByRole('menuitem', { name: new RegExp(`^${action}`) }));
  }

  it('renames the title only: id and chapter file path never change', async () => {
    const api = makeApi();
    (window as any).sparkii = api;
    renderSurface();
    await waitForOutline();

    await chooseRowAction('3.1', '重命名');
    const input = screen.getByRole('textbox', { name: '章节标题 3.1' });
    fireEvent.change(input, { target: { value: '总体技术架构' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      const chapter = api.project().chapters.find((c) => c.id === '3.1')!;
      expect(chapter.title).toBe('总体技术架构');
    });
    const chapter = api.project().chapters.find((c) => c.id === '3.1')!;
    // id 与文件路径原地不动 —— 改路径会孤立正文与要求清单的绑定。
    expect(chapter.id).toBe('3.1');
    expect(chapter.file).toBe('03-01-总体架构.md');
    expect(screen.getByTestId('chapter-3.1').textContent).toContain('总体技术架构');
    // 上级标题没被连带改掉。
    expect(api.project().chapters.find((c) => c.id === '3')!.title).toBe('技术方案');
  });

  it('adds a sibling and a child with stable ids, and keeps parent-before-child order', async () => {
    const api = makeApi();
    (window as any).sparkii = api;
    renderSurface();
    await waitForOutline();

    fireEvent.click(screen.getByRole('button', { name: '新增章节' }));
    await waitFor(() => expect(api.project().chapters).toHaveLength(4));
    // 新增的永远是根级、未开始、自带一个独立正文文件。
    const added = api.project().chapters[3];
    expect(added).toMatchObject({ id: '2', title: '新章节', file: '02-新章节.md', status: 'todo' });
    // 空章落一个标题占位，导出时不会是一片空白。
    expect(api.store.get('output/manuscript/02-新章节.md')).toContain('# 新章节');

    await chooseRowAction('3', '新增子章节');
    await waitFor(() => expect(api.project().chapters).toHaveLength(5));
    const child = api.project().chapters.find((c) => c.id === '3.2')!;
    expect(child.file).toBe('03-02-新章节.md');
    // 顺序：父 → 子 → 下一个根章节，子章节不许漂到别的父章节后面。
    expect(api.project().chapters.map((c) => c.id)).toEqual(['1', '3', '3.1', '3.2', '2']);
  });

  it('moves a chapter up/down with its subtree', async () => {
    const api = makeApi();
    (window as any).sparkii = api;
    renderSurface();
    await waitForOutline();

    await chooseRowAction('3', '上移');
    await waitFor(() => expect(api.project().chapters[0].id).toBe('3'));
    expect(api.project().chapters.map((c) => c.id)).toEqual(['3', '3.1', '1']);

    await chooseRowAction('3', '下移');
    await waitFor(() => expect(api.project().chapters[0].id).toBe('1'));
    expect(api.project().chapters.map((c) => c.id)).toEqual(['1', '3', '3.1']);
    // 移动不碰状态，也不碰正文文件。
    expect(api.project().chapters.map((c) => c.file)).toEqual([
      '01-投标函.md', '03-技术方案.md', '03-01-总体架构.md',
    ]);
  });

  it('deletes a chapter subtree from the outline, keeps its files, and shows 章节已删除 in the matrix', async () => {
    const api = makeApi(projectFixture(), {
      'input/requirements.json': REQUIREMENTS_JSON,
    });
    (window as any).sparkii = api;
    renderSurface();
    await waitForOutline();

    const writesBefore = api.writes.length;
    await chooseRowAction('3', '删除');

    // 删除必须确认，并且说清正文文件怎么办 + 有几条要求挂着。
    const confirm = await screen.findByRole('group', { name: '删除章节 3 确认' });
    expect(confirm.textContent).toContain('技术方案');
    expect(confirm.textContent).toContain('正文文件保留在 output/manuscript，不会被删除');
    expect(confirm.textContent).toContain('有 1 条要求挂在这些章节上');

    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(api.project().chapters.map((c) => c.id)).toEqual(['1']));

    // 声明的策略：只删大纲条目，正文文件原样留在盘上（含被删子章节的文件）。
    expect(api.store.get('output/manuscript/03-技术方案.md')).toBe('技术方案正文');
    expect(api.store.get('output/manuscript/03-01-总体架构.md')).toBe('总体架构正文');
    expect(api.writes.slice(writesBefore).some((w) => w.path.startsWith('output/manuscript/'))).toBe(false);

    // 要求清单里挂着 3.1 的条目 → 显示「章节已删除」，不崩、不给假跳转按钮。
    const dangling = await screen.findByTestId('requirement-dangling-chapter');
    expect(dangling.textContent).toContain('章节已删除');
    expect(dangling.textContent).toContain('3.1');
    expect(screen.queryByRole('button', { name: '总体架构' })).toBeNull();
    // 挂到还活着的章节上的条目仍然可点。
    expect(screen.getByRole('button', { name: '投标函' })).toBeTruthy();
  });

  it('cancels a delete without touching the file', async () => {
    const api = makeApi();
    (window as any).sparkii = api;
    renderSurface();
    await waitForOutline();

    await chooseRowAction('3.1', '删除');
    await screen.findByRole('group', { name: '删除章节 3.1 确认' });
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('group', { name: '删除章节 3.1 确认' })).toBeNull();
    expect(api.project().chapters.map((c) => c.id)).toEqual(['1', '3', '3.1']);
  });
});
