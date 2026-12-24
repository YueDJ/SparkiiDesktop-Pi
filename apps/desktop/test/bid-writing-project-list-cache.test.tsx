/**
 * 标书项目列表的持久摘要缓存（真机基线：17 个项目首次 9.8s、切走再切回 13.6s）。
 *
 * 钉住四件事：
 *  a. 首次打开每个工作区只读 1 次 project.json（不再有第二轮"整表重扫"），读次数有上限；
 *  b. **同一份数据第二次打开 0 次工作区读**（章节明细与需求覆盖都来自缓存快照）；
 *  c. 缓存要能失效：`project.json` 变了 / 对话有新条目 / 走过 `writeProject` / 点重试；
 *  d. S3 的失败路径不回退：目录读失败保留列表 + 错误态可重试，单项目读不出来仍留「无法读取」行。
 *
 * 不启动 Electron，不碰真工作区：所有 P1 工作区读都是 fixture。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { render, screen, cleanup, fireEvent, waitFor, act, within } from '@testing-library/react';
import BidWritingSurface from '../agents/bid-writing/surface/index.js';
import type { AgentSession } from '../src/surface/contract.js';
import type { ProjectFile } from '../agents/bid-writing/surface/project-store.js';
import { writeProject } from '../agents/bid-writing/surface/project-store.js';
import {
  buildProjectListCacheEntry,
  cacheEntryIsFresh,
  cacheEntryNeedsRead,
  forgetCachedProject,
  mapBounded,
  planProjectListPaint,
  readProjectListCache,
  writeProjectListCache,
  PROJECT_LIST_CACHE_KEY,
  projectListCacheKey,
  PROJECT_LIST_CACHE_TTL_MS,
  PROJECT_LIST_STAMP_RECHECK_MS,
  readListPhaseMarks,
  resetListPhaseMarks,
  seedProjectListPaint,
  type ProjectListCache,
  type ProjectListCacheEntry,
  type ProjectListPaintTarget,
} from '../agents/bid-writing/surface/project-list-cache.js';

afterEach(() => {
  cleanup();
  delete (window as any).sparkii;
  localStorage.clear();
  resetListPhaseMarks();
});

// ── fixtures ────────────────────────────────────────────────────────────────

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

/** 真机口径：一个项目约 19 章，四态混着。 */
function project(index: number, over: Partial<ProjectFile> = {}): ProjectFile {
  const chapters = Array.from({ length: 19 }, (_, i) => ({
    id: `c${i + 1}`,
    title: `第 ${i + 1} 章`,
    file: `${String(i + 1).padStart(2, '0')}-第${i + 1}章.md`,
    status: (i < 3 ? 'final' : i < 6 ? 'review' : i < 10 ? 'draft' : 'todo') as ProjectFile['chapters'][number]['status'],
  }));
  const done = chapters.filter((c) => c.status === 'final').length;
  return {
    id: `p${index}`,
    name: `项目 ${index}`,
    client: `甲方 ${index}`,
    projectCode: `ZB-2026-${String(index).padStart(3, '0')}`,
    deadline: '2027-01-15',
    status: 'drafting',
    workspacePath: `C:/w/p${index}`,
    knowledgeBases: [],
    chapters,
    progress: { done, total: chapters.length },
    version: 1,
    createdAt: 1,
    updatedAt: 2,
    ...over,
  };
}

interface Fixture {
  api: any;
  store: Map<string, string>;
  /** 会话目录里的时间戳（mtime 代理）；测试可以把它往前推。 */
  stamps: Map<string, number>;
  handlers: Record<string, (payload: unknown) => void>;
  projectReads(): number;
  /** 摘要读与 project.json 读一共多少次（摘要走 `artifactsSnapshot`，也是工作区读）。 */
  totalReads(): number;
}

const versionOfText = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);

/** 17 个工作区（真机规模），一个工作区一条会话。 */
function makeListApi(projects: ProjectFile[], options: { stamps?: Map<string, number> } = {}): Fixture {
  const store = new Map<string, string>();
  const stamps = options.stamps ?? new Map<string, number>();
  const handlers: Record<string, (payload: unknown) => void> = {};
  const sessions = projects.map((p, index) => ({
    id: `s${index + 1}`,
    workspacePath: p.workspacePath,
    title: p.name,
    updatedAt: stamps.get(p.workspacePath) ?? 10,
  }));
  const bySession = new Map<string, ProjectFile>();
  sessions.forEach((s, index) => bySession.set(s.id, projects[index]));
  const api: any = {
    on: vi.fn((channel: string, cb: (payload: unknown) => void) => {
      handlers[channel] = cb;
      return () => {};
    }),
    listChatSessions: vi.fn(async () => sessions.map((s) => ({
      ...s,
      updatedAt: stamps.get(s.workspacePath) ?? s.updatedAt,
    }))),
    workspaceRead: vi.fn(async ({ sessionId, path }: { sessionId: string; path: string }) => {
      if (path === 'project.json') {
        const entry = bySession.get(sessionId);
        if (!entry) return { ok: false, code: 'NO_SESSION', reason: 'none' };
        return { ok: true, op: 'read', path, content: JSON.stringify(entry) };
      }
      const key = `${sessionId}:${path}`;
      if (store.has(key)) return { ok: true, op: 'read', path, content: store.get(key) };
      return { ok: false, code: 'INVALID', reason: 'none' };
    }),
    workspaceWrite: vi.fn(async ({ sessionId, path, content }: { sessionId: string; path: string; content: string }) => {
      store.set(`${sessionId}:${path}`, content);
      if (path === 'project.json') {
        const parsed = JSON.parse(content) as ProjectFile;
        bySession.set(sessionId, parsed);
      }
      return { ok: true, op: 'write', path };
    }),
    workspaceList: vi.fn().mockResolvedValue({ ok: true, entries: [] }),
    // 统一快照接口（P3）：列表页读没打开的项目的 `output/requirements-summary.json`
    // 走这一个口，一次同时拿到版本与文本（缓存的失效键 = 版本）。
    artifactsSnapshot: vi.fn(async ({ sessionId, paths }: { sessionId: string; paths: string[] }) => {
      const out: Record<string, { version: string; text: string }> = {};
      for (const path of paths) {
        const key = `${sessionId}:${path}`;
        const text = store.get(key);
        if (typeof text === 'string') out[path] = { version: versionOfText(text), text };
      }
      return out;
    }),
    workspaceMkdir: vi.fn().mockResolvedValue({ ok: true }),
    workspaceReadBytes: vi.fn().mockResolvedValue({ ok: false, code: 'INVALID', reason: 'none' }),
    workspaceWriteBytes: vi.fn().mockResolvedValue({ ok: true }),
    setChatTitle: vi.fn().mockResolvedValue({ ok: true }),
    setSessionKnowledge: vi.fn().mockResolvedValue({ ok: true }),
    listRagDatasets: vi.fn().mockResolvedValue({ ok: true, datasets: [] }),
    createSession: vi.fn().mockResolvedValue({ ok: true, sessionId: 's-new' }),
    allocateAutoWorkspace: vi.fn().mockResolvedValue({ workspacePath: 'C:/w/new' }),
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
  return {
    api,
    store,
    stamps,
    handlers,
    projectReads: () => api.workspaceRead.mock.calls.filter((call: any[]) => call[0]?.path === 'project.json').length,
    totalReads: () => api.workspaceRead.mock.calls.length + api.artifactsSnapshot.mock.calls.length,
  };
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

const SEVENTEEN = Array.from({ length: 17 }, (_, i) => project(i + 1));

async function openList(api: any) {
  const view = renderList(api);
  await screen.findByTestId('project-list-body');
  await waitFor(() => expect(screen.getByTestId('project-row-p17')).toBeTruthy());
  return view;
}

const LOCAL_CACHE_KEY = projectListCacheKey('local');
function cacheSnapshot(): ProjectListCache {
  return JSON.parse(localStorage.getItem(LOCAL_CACHE_KEY) ?? '{}') as ProjectListCache;
}

/** 把缓存里的“上次读盘时间”往前拨，等价于“已经过了 N 毫秒”。 */
function ageCache(ms: number, only?: string[]): void {
  const snapshot = cacheSnapshot();
  const at = Date.now() - ms;
  for (const [key, entry] of Object.entries(snapshot)) {
    if (only && !only.includes(key)) continue;
    entry.checkedAt = at;
    entry.savedAt = at;
  }
  localStorage.setItem(LOCAL_CACHE_KEY, JSON.stringify(snapshot));
}

// ── 纯逻辑：缓存失效口径 ────────────────────────────────────────────────────

function target(over: Partial<ProjectListPaintTarget> = {}): ProjectListPaintTarget {
  return { workspacePath: 'C:/w/p1', sessionId: 's1', stamp: 10, fallbackName: '项目 1', ...over };
}

function entryOf(over: Partial<ProjectListCacheEntry> = {}): ProjectListCacheEntry {
  return {
    workspacePath: 'C:/w/p1',
    sessionId: 's1',
    name: '项目 1',
    stamp: 10,
    savedAt: 1_000,
    checkedAt: 1_000,
    updatedAt: 2,
    project: project(1),
    unreadableReason: null,
    summaryVersion: null,
    summary: null,
    ...over,
  };
}

describe('项目列表缓存 — 新鲜度与失效口径', () => {
  it('戳前进不等于立刻重读：距上次读盘不到 30s 就还用缓存（重新挂载不该全量重扫）', () => {
    const entry = entryOf();
    // 戳没动、没过 TTL → 不重读。
    expect(cacheEntryNeedsRead(entry, 10, 1_000 + 1)).toBe(false);
    // 壳层会把 updatedAt 抬到 Date.now()（切走再切回就会这样）：
    // 这里以前是硬失效，真机上一次重新挂载就把 34 次读全付了。
    expect(cacheEntryNeedsRead(entry, 11, 1_000 + 5_000)).toBe(false);
    // 距上次真读达 30s 才再看一眼（数据可能真变了）。
    expect(cacheEntryNeedsRead(entry, 11, 1_000 + PROJECT_LIST_STAMP_RECHECK_MS)).toBe(true);
    // 过兜底 TTL：不管戳，无条件重读。
    expect(cacheEntryNeedsRead(entry, 10, 1_000 + PROJECT_LIST_CACHE_TTL_MS)).toBe(true);
    expect(cacheEntryIsFresh(entry, 11, 1_000 + 5_000)).toBe(true);
    expect(cacheEntryIsFresh(undefined, 10, 1_000)).toBe(false);
    expect(cacheEntryNeedsRead(undefined, 10, 1_000)).toBe(true);
  });

  it('首屏先画缓存，过期的也画，只是同时也进需要重读的名单', () => {
    const fresh = planProjectListPaint(
      [target()],
      { 'C:/w/p1': entryOf() },
      { now: 1_000 + 1 },
    );
    expect(fresh.rows).toHaveLength(1);
    expect(fresh.needsRead).toHaveLength(0);

    const expired = planProjectListPaint(
      [target()],
      { 'C:/w/p1': entryOf() },
      { now: 1_000 + PROJECT_LIST_CACHE_TTL_MS + 1 },
    );
    // 过期不等于空白：行照画，后台再刷新。
    expect(expired.rows).toHaveLength(1);
    expect(expired.needsRead).toHaveLength(1);
  });

  it('「无法读取」也进缓存：重扫时这一行不会先消失（S3）', () => {
    const cache: ProjectListCache = {
      'C:/w/p1': entryOf({ project: null, unreadableReason: 'project.json 读不出来' }),
    };
    const paint = planProjectListPaint([target()], cache, { now: 1_000 + 1 });
    expect(paint.rows).toHaveLength(0);
    expect(paint.unreadable).toHaveLength(1);
    expect(paint.unreadable[0].workspacePath).toBe('C:/w/p1');
    expect(paint.unreadable[0].reason).toContain('project.json 读不出来');
  });

  it('project.json 变了也不丢摘要：摘要是按它自己的产物版本记的', () => {
    const previous = entryOf({ summaryVersion: 'v-summary', summary: { total: 4 } as never });
    const kept = buildProjectListCacheEntry({ target: target(), project: project(1), previous, now: 2_000 });
    expect(kept.summaryVersion).toBe('v-summary');

    // 旧键是 `project.updatedAt`：project.json 一变就丢摘要，而摘要本身可能一个字没改。
    const changed = buildProjectListCacheEntry({
      target: target(),
      project: project(1, { updatedAt: 99 }),
      previous,
      now: 2_000,
    });
    expect(changed.summaryVersion).toBe('v-summary');
    expect(changed.updatedAt).toBe(99);
  });

  it('同步种子（不读目录、不读盘）：行 / 无法读取行 / 会话 id 都直接从缓存来', () => {
    const cache: ProjectListCache = {
      'C:/w/p1': entryOf(),
      'C:/w/p2': entryOf({
        workspacePath: 'C:/w/p2',
        sessionId: 's2',
        project: project(2, { workspacePath: 'C:/w/p2', updatedAt: 9 }),
      }),
      'C:/w/p3': entryOf({
        workspacePath: 'C:/w/p3',
        sessionId: 's3',
        project: null,
        unreadableReason: 'project.json 读不出来',
        name: '地铁安检',
      }),
    };
    const seed = seedProjectListPaint(cache);
    // 新到旧的顺序（p2 updatedAt 9 > p1 updatedAt 2）。
    expect(seed.rows.map((row) => row.id)).toEqual(['p2', 'p1']);
    expect(seed.rows[1].workspacePath).toBe('C:/w/p1');
    expect(seed.unreadable).toHaveLength(1);
    expect(seed.unreadable[0].name).toBe('地铁安检');
    expect(seed.sessions).toEqual({ 'C:/w/p1': 's1', 'C:/w/p2': 's2', 'C:/w/p3': 's3' });
    // 种子不负责读盘：待读名单永远是空的。
    expect(seed.needsRead).toHaveLength(0);
  });

  it('坏 JSON / 坏条目一律丢掉，不让缓存把列表弄成空白', () => {
    const storage = { getItem: () => '{not json', setItem: () => {} };
    expect(readProjectListCache(storage)).toEqual({});
    const good = { 'C:/w/p1': entryOf() };
    writeProjectListCache(good, { getItem: () => null, setItem: () => {} });
    expect(readProjectListCache({ getItem: () => JSON.stringify({ a: 'x', 'C:/w/p1': entryOf() }), setItem: () => {} }))
      .toEqual(good);
  });

  it('writeProject 之后（保存/导出）这条工作区立刻失效', () => {
    const cache: ProjectListCache = {
      'C:/w/p1': entryOf(),
      'C:/w/p2': entryOf({ workspacePath: 'C:/w/p2', sessionId: 's2', project: project(2, { workspacePath: 'C:/w/p2' }) }),
    };
    writeProjectListCache(cache);
    forgetCachedProject(project(1));
    const after = readProjectListCache();
    expect(after['C:/w/p1']).toBeUndefined();
    expect(after['C:/w/p2']).toBeTruthy();
  });
});

describe('有限并发（不是 17 个一起冲）', () => {
  it('同时在途的读不超过给定上限，全部任务都会跑完', async () => {
    let inFlight = 0;
    let peak = 0;
    const items = Array.from({ length: 17 }, (_, i) => i);
    const out = await mapBounded(items, 4, async (item) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      return item * 2;
    });
    expect(peak).toBeLessThanOrEqual(4);
    expect(out).toHaveLength(17);
    expect(out[16]).toBe(32);
  });
});

// ── 集成：列表首屏 / 二次打开 / 失效 / 失败路径 ──────────────────────────────

describe('17 个项目的列表打开次数（缓存 + 按需读取）', () => {
  it('缓存命中时**同步**渲染 rows：会话目录还没回，17 行已经在屏上了', async () => {
    // 真机证据：列表外壳 271ms 就在，但行要 17.3s —— 行当时还在等 refresh。
    // 这里把目录 IPC 卡死不放，断言行已经全部可见。
    const first = makeListApi(SEVENTEEN);
    const seeded = await openList(first.api);
    await waitFor(() => expect(Object.values(cacheSnapshot())).toHaveLength(17));
    seeded.unmount();

    const second = makeListApi(SEVENTEEN);
    let openDirectory: (() => void) | null = null;
    second.api.listChatSessions = vi.fn(() => new Promise((resolve) => {
      openDirectory = () => resolve(SEVENTEEN.map((p, index) => ({
        id: `s${index + 1}`, workspacePath: p.workspacePath, title: p.name, updatedAt: 10,
      })));
    }));
    renderList(second.api);

    // 目录一次都没回，行也必须已经全部在屏上（首帧就是缓存快照）。
    for (const index of [1, 9, 17]) {
      expect(screen.getByTestId(`project-row-p${index}`)).toBeTruthy();
    }
    expect(screen.getByTestId('chapter-meter-p1').getAttribute('aria-label')).toContain('定稿 3');
    expect(second.totalReads()).toBe(0);
    expect(openDirectory).not.toBeNull();
    await act(async () => { openDirectory!(); });
    // 目录回来后也不该因为“校对”而多读：戳没动。
    expect(second.totalReads()).toBe(0);
  }, 20000);

  it('缓存两小时前（远过 TTL）：仍然同步画 17 行，复查只在后台', async () => {
    // 真机反辽：TTL 一到就“又吃一次冷启动”——这里钉住它不再发生：
    // TTL 只决定后台要不要复查，不决定能不能上屏。
    const first = makeListApi(SEVENTEEN);
    const view = await openList(first.api);
    await waitFor(() => expect(Object.values(cacheSnapshot())).toHaveLength(17));
    view.unmount();
    ageCache(2 * 60 * 60 * 1000); // 两小时前读的：远过 120s TTL

    const second = makeListApi(SEVENTEEN);
    let openDirectory: (() => void) | null = null;
    second.api.listChatSessions = vi.fn(() => new Promise((resolve) => {
      openDirectory = () => resolve(SEVENTEEN.map((p, index) => ({
        id: `s${index + 1}`, workspacePath: p.workspacePath, title: p.name, updatedAt: 10,
      })));
    }));
    renderList(second.api);

    // 目录一次都没回：17 行已经在屏上（不是骨架行）。
    expect(screen.getByTestId('project-row-p17')).toBeTruthy();
    expect(screen.getByTestId('chapter-meter-p1').getAttribute('aria-label')).toContain('定稿 3');
    expect(screen.queryByTestId('project-row-skeleton')).toBeNull();
    expect(second.totalReads()).toBe(0);

    // 目录回来后：开始后台复查（17 project.json + 17 摘要），但行一直在屏上。
    await act(async () => { openDirectory!(); });
    await waitFor(() => expect(second.projectReads()).toBe(17));
    expect(screen.getByTestId('project-row-p17')).toBeTruthy();
    expect(screen.getByTestId('project-state-p1').textContent).toBe('待复核');
  }, 30000);

  it('缓存为空（真首次）：外壳 + 占位先出，行随后逐行补，不谎报「共 0 个项目」', async () => {
    const fixture = makeListApi(SEVENTEEN);
    let openDirectory: (() => void) | null = null;
    fixture.api.listChatSessions = vi.fn(() => new Promise((resolve) => {
      openDirectory = () => resolve(SEVENTEEN.map((p, index) => ({
        id: `s${index + 1}`, workspacePath: p.workspacePath, title: p.name, updatedAt: 10,
      })));
    }));
    renderList(fixture.api);

    // 目录还没回：外壳 / 四列表头 / 骨架行 / 占位文案已经在（不等目录）。
    expect(screen.getByTestId('project-list-body')).toBeTruthy();
    expect(document.querySelector('.bw-proj-columns')).toBeTruthy();
    expect(screen.getAllByTestId('project-row-skeleton').length).toBeGreaterThan(0);
    expect(screen.getByTestId('project-list-stats').textContent).toContain('正在读取项目');
    expect(screen.getByTestId('project-list-stats').textContent).not.toContain('共 0 个项目');
    expect(screen.getByTestId('project-list-loading').textContent).toContain('逐行出现');
    expect(screen.queryByTestId('project-empty-first-use')).toBeNull();

    // 目录回来：骨架行退场，真行逐行补上。
    await act(async () => { openDirectory!(); });
    await waitFor(() => expect(screen.getByTestId('project-row-p17')).toBeTruthy());
    expect(screen.queryByTestId('project-row-skeleton')).toBeNull();
    expect(screen.queryByTestId('project-list-loading')).toBeNull();
    expect(screen.getByTestId('project-list-stats').textContent).toContain('共 17 个项目');
  }, 30000);

  it('重新挂载时壳层把会话 updatedAt 抬到 Date.now()：也不重读（30s 节流）', async () => {
    const first = makeListApi(SEVENTEEN);
    const view = await openList(first.api);
    await waitFor(() => expect(Object.values(cacheSnapshot())).toHaveLength(17));
    view.unmount();

    // App.tsx 的 sessionOverrides 会写 updatedAt: Date.now()：17 个戳全前进。
    const stamps = new Map<string, number>(SEVENTEEN.map((p) => [p.workspacePath, Date.now()]));
    const second = makeListApi(SEVENTEEN, { stamps });
    renderList(second.api);
    await screen.findByTestId('project-row-p17');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(second.totalReads()).toBe(0);
  }, 20000);

  it('目录里已经没有的项目：首帧先画，目录对账后从列表里撤下去', async () => {
    const first = makeListApi(SEVENTEEN);
    const view = await openList(first.api);
    await waitFor(() => expect(Object.values(cacheSnapshot())).toHaveLength(17));
    view.unmount();

    const remaining = SEVENTEEN.slice(0, 16);
    const second = makeListApi(remaining);
    renderList(second.api);
    await waitFor(() => expect(screen.queryByTestId('project-row-p17')).toBeNull());
    expect(screen.getByTestId('project-row-p1')).toBeTruthy();
    expect(screen.getByTestId('project-list-stats').textContent).toContain('共 16 个项目');
  }, 20000);

  it('分相打点：缓存命中渲染 / 目录 / project.json 读 / 摘要读都有记录', async () => {
    const fixture = makeListApi(SEVENTEEN);
    await openList(fixture.api);
    await waitFor(() => expect(Object.values(cacheSnapshot())).toHaveLength(17));

    const marks = readListPhaseMarks();
    const phases = new Set(marks.map((mark) => mark.phase));
    expect(phases.has('cache-paint')).toBe(true);
    expect(phases.has('directory')).toBe(true);
    expect(phases.has('project-read')).toBe(true);
    expect(phases.has('summary-read')).toBe(true);
    // project.json 读只有 17 次（没有第二轮整表重扫）。
    expect(marks.filter((mark) => mark.phase === 'project-read')).toHaveLength(17);
    // 真机不启 DevTools 也能读：window.__bwProjectListPerf.marks()。
    const perf = (window as any).__bwProjectListPerf;
    expect(typeof perf?.marks).toBe('function');
    expect(perf.marks().length).toBe(marks.length);
  }, 20000);

  it('首次打开（无缓存）：每个工作区只读 1 次 project.json，总读次数有上限', async () => {
    const fixture = makeListApi(SEVENTEEN);
    await openList(fixture.api);

    expect(fixture.projectReads()).toBe(17);
    // 17 次 project.json + 17 次摘要，此外不许再有"第二轮整表重扫"。
    expect(fixture.totalReads()).toBeLessThanOrEqual(40);
    // 四段条与需求覆盖仍在：缓存不影响口径。
    expect(screen.getByTestId('chapter-meter-p1').getAttribute('aria-label')).toContain('定稿 3');
    expect(screen.getByTestId('project-coverage-p1').textContent).toContain('未核对');
  }, 20000);

  it('冷缓存：第一行一读到就上屏，不等其余 16 个工作区（感知速度靠这个）', async () => {
    const fixture = makeListApi(SEVENTEEN);
    const inner = fixture.api.workspaceRead;
    const gates = new Map<string, () => void>();
    fixture.api.workspaceRead = vi.fn(async (arg: { sessionId: string; path: string }) => {
      if (arg.path !== 'project.json') return inner(arg);
      const wait = new Promise<void>((resolve) => gates.set(arg.sessionId, resolve));
      await wait;
      return inner(arg);
    });
    renderList(fixture.api);
    await screen.findByTestId('project-list-body');
    await waitFor(() => expect(gates.size).toBeGreaterThan(0));

    // 只放行第一个工作区的读：这一行必须已经能看见，其余行不拖住它。
    await act(async () => { gates.get('s1')?.(); });
    await waitFor(() => expect(screen.getByTestId('project-row-p1')).toBeTruthy());
    expect(screen.queryByTestId('project-row-p17')).toBeNull();

    // 剩下的陆续放行：不需要任何额外刷新动作，行长出来。
    // （并发只有 4 路，所以是“放一批、再登记下一批”；已放行的重复放行无害。）
    await waitFor(() => {
      for (const open of gates.values()) open();
      expect(screen.getByTestId('project-row-p17')).toBeTruthy();
    });
  }, 20000);

  it('对照：缓存不可用时（等价于改前）每次挂载都重读全部 34 次', async () => {
    // 真机基线 9.8s / 13.6s 就是这条路径：17 次 project.json + 17 次摘要，每次挂载一遍。
    const backing = new Map<string, string>();
    const stub = {
      getItem: (key: string) => (key === PROJECT_LIST_CACHE_KEY || key === LOCAL_CACHE_KEY ? null : backing.get(key) ?? null),
      setItem: (key: string, value: string) => {
        if (key !== PROJECT_LIST_CACHE_KEY && key !== LOCAL_CACHE_KEY) backing.set(key, value);
      },
      removeItem: (key: string) => { backing.delete(key); },
      clear: () => backing.clear(),
      key: () => null,
      length: 0,
    };
    vi.stubGlobal('localStorage', stub);
    try {
      const first = makeListApi(SEVENTEEN);
      const view = await openList(first.api);
      await waitFor(() => expect(first.totalReads()).toBeGreaterThanOrEqual(34));
      expect(first.projectReads()).toBe(17);
      view.unmount();

      const second = makeListApi(SEVENTEEN);
      renderList(second.api);
      await screen.findByTestId('project-row-p17');
      // 改前：第二次打开重读全部章节明细与摘要（真机上就是那次 13.6s）。
      await waitFor(() => expect(second.totalReads()).toBeGreaterThanOrEqual(34));
      expect(second.projectReads()).toBe(17);
    } finally {
      vi.unstubAllGlobals();
    }
  }, 20000);

  it('同一份数据第二次打开：章节明细与摘要**一次都不读**，行照旧完整', async () => {
    const first = makeListApi(SEVENTEEN);
    const view = await openList(first.api);
    // 等摘要也落进缓存（"读过了但没有摘要" 与 "没读过" 要分得开）。
    await waitFor(() => {
      const entries = Object.values(cacheSnapshot());
      expect(entries).toHaveLength(17);
      expect(entries.every((entry) => entry.summaryVersion !== null)).toBe(true);
    });
    view.unmount();

    const second = makeListApi(SEVENTEEN);
    renderList(second.api);
    await screen.findByTestId('project-row-p17');
    expect(second.totalReads()).toBe(0);
    // 行数据来自快照，不是靠重读补出来的。
    expect(screen.getByTestId('project-state-p1').textContent).toBe('待复核');
    expect(screen.getByTestId('chapter-meter-p1').getAttribute('aria-label')).toContain('定稿 3');
    expect(screen.getByTestId('project-continue-p1')).toBeTruthy();
  }, 20000);

  it('只有变了的那一个工作区重读：会话戳前进 + 距上次读盘已过 30s', async () => {
    const first = makeListApi(SEVENTEEN);
    const view = await openList(first.api);
    await waitFor(() => expect(Object.values(cacheSnapshot())).toHaveLength(17));
    view.unmount();

    // 第 5 个项目被智能体写过：project.json 变了、会话 updatedAt 也前进了；
    // 而且隔了 30s 以上（否则戳抖动只会被节流，不会真的重读）。
    const changed = SEVENTEEN.map((p, i) => (i === 4
      ? project(5, { name: '项目 5（已改）', status: 'exported', updatedAt: 77 })
      : p));
    const stamps = new Map<string, number>([['C:/w/p5', 11]]);
    ageCache(PROJECT_LIST_STAMP_RECHECK_MS - 1);
    const second = makeListApi(changed, { stamps });
    renderList(second.api);

    // 首屏仍是 17 行（旧的第 5 行也在），后台只补读这一个工作区。
    await screen.findByTestId('project-row-p17');
    await waitFor(() => expect(screen.getByTestId('project-state-p5').textContent).toBe('已导出'));
    expect(second.projectReads()).toBe(1);
    expect(screen.getByTestId('project-row-p1')).toBeTruthy();
  }, 20000);

  it('保存 / 导出走过 writeProject 后，该行缓存失效并刷到新数据', async () => {
    const first = makeListApi(SEVENTEEN);
    const view = await openList(first.api);
    await waitFor(() => expect(Object.values(cacheSnapshot())).toHaveLength(17));
    view.unmount();

    // 导出后 project.json 被改写：列表不能再拿旧行糊弄用户。
    (window as any).sparkii = first.api;
    await writeProject('s3', { ...SEVENTEEN[2], name: '项目 3（已改名）', updatedAt: 55 });
    expect(cacheSnapshot()['C:/w/p3']).toBeUndefined();

    const second = makeListApi(SEVENTEEN.map((p, i) => (i === 2
      ? project(3, { name: '项目 3（已改名）', updatedAt: 55 })
      : p)));
    renderList(second.api);
    await waitFor(() => expect(screen.getByText('项目 3（已改名）')).toBeTruthy());
    // 只有被改写的那一个工作区重读：其余 16 行照旧吃缓存。
    expect(second.projectReads()).toBe(1);
  }, 20000);
});

describe('失败路径不回退（S3）', () => {
  it('目录读取失败：保留缓存列表 + 独立错误态，重试真的重新读盘', async () => {
    const fixture = makeListApi(SEVENTEEN);
    await openList(fixture.api);
    await waitFor(() => expect(Object.values(cacheSnapshot())).toHaveLength(17));

    fixture.api.listChatSessions.mockRejectedValue(new Error('目录不可用'));
    await act(async () => { fixture.handlers['workspace-relocated']?.({ workspacePath: 'C:/w/elsewhere' }); });
    const error = await screen.findByTestId('project-list-error');
    expect(error.textContent).toContain('目录不可用');
    // 列表还在：不是「首次使用」空态。
    expect(screen.getByTestId('project-row-p1')).toBeTruthy();
    expect(screen.queryByTestId('project-empty-first-use')).toBeNull();

    fixture.api.listChatSessions.mockResolvedValue(
      SEVENTEEN.map((p, index) => ({ id: `s${index + 1}`, workspacePath: p.workspacePath, title: p.name, updatedAt: 10 })),
    );
    fixture.api.workspaceRead.mockClear();
    await act(async () => { fireEvent.click(screen.getByTestId('project-list-retry')); });
    await waitFor(() => expect(screen.queryByTestId('project-list-error')).toBeNull());
    // 重试 = 强制重读：缓存"还新"也要真的读一遍（修好的文件才显示得出来）。
    expect(fixture.projectReads()).toBe(17);
    expect(screen.getByTestId('project-row-p1')).toBeTruthy();
  }, 20000);

  it('单个 project.json 读不出来：仍留「无法读取」行，且缓存后重扫也不消失', async () => {
    const fixture = makeListApi(SEVENTEEN);
    const inner = fixture.api.workspaceRead;
    fixture.api.workspaceRead = vi.fn(async (arg: { sessionId: string; path: string }) => {
      if (arg.sessionId === 's7' && arg.path === 'project.json') {
        return { ok: false, code: 'INVALID', reason: 'corrupt' };
      }
      return inner(arg);
    });
    const view = await openList(fixture.api);

    const row = await screen.findByTestId('project-unreadable-row');
    expect(row.getAttribute('data-workspace')).toBe('C:/w/p7');
    expect(within(row).getByText('无法读取')).toBeTruthy();
    expect(within(row).getByTestId('project-unreadable-reason').textContent).toContain('project.json 读不出来');
    expect(within(row).queryByTestId('project-export-C:/w/p7')).toBeNull();
    expect(screen.getByTestId('project-row-p1')).toBeTruthy();
    expect(screen.queryByTestId('project-list-error')).toBeNull();
    view.unmount();

    // 第二次打开：这一行从缓存直接画出来（不读盘），仍然是「无法读取」。
    const second = makeListApi(SEVENTEEN);
    second.api.workspaceRead = vi.fn(async (arg: { sessionId: string; path: string }) => {
      if (arg.sessionId === 's7' && arg.path === 'project.json') {
        return { ok: false, code: 'INVALID', reason: 'corrupt' };
      }
      return { ok: false, code: 'INVALID', reason: 'none' };
    });
    renderList(second.api);
    const again = await screen.findByTestId('project-unreadable-row');
    expect(again.getAttribute('data-workspace')).toBe('C:/w/p7');
    expect(second.totalReads()).toBe(0);
  }, 20000);
});

// ── 分相计时（按需跑：BID_LIST_PERF=1） ──────────────────────────────────────
//
// 真机每读一次 P1 工作区文件 ≈ 0.29–0.40s，而且主进程是串行的。这里用同一模型
// （严格串行、每次读 300ms）把「缓存命中渲染 / 目录 / project.json 读 / 摘要读」
// 分开计时，用来回答“慢在哪一相”。默认跳过，免得每次跑测试多花十几秒。
const PERF = process.env.BID_LIST_PERF === '1';

/** 所有工作区读排成一条队、每次 300ms —— 复现主进程侧的串行行为。 */
function withSerialLatency<T extends { api: any }>(fixture: T, readMs = 300): T {
  let chain: Promise<unknown> = Promise.resolve();
  const inner = fixture.api.workspaceRead;
  fixture.api.workspaceRead = vi.fn((arg: { sessionId: string; path: string }) => {
    const run = chain.then(
      () => new Promise((resolve) => setTimeout(resolve, readMs)).then(() => inner(arg)),
    );
    chain = run.then(() => undefined, () => undefined);
    return run;
  });
  return fixture;
}

function elapsedSince(started: number): number {
  return Math.round(performance.now() - started);
}

describe.skipIf(!PERF)('分相计时（真机模型：串行 + 每次读 300ms）', () => {
  it('缓存命中：首行与全量各自的耗时，以及每一相花了多少', async () => {
    const warmUp = await openList(makeListApi(SEVENTEEN).api);
    await waitFor(() => expect(Object.values(cacheSnapshot())).toHaveLength(17));
    warmUp.unmount();
    resetListPhaseMarks();

    // 目录 IPC 也要时间：真机上它自己还会为没标题的会话读 project.json。
    const second = withSerialLatency(makeListApi(SEVENTEEN));
    const dirInner = second.api.listChatSessions;
    second.api.listChatSessions = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return dirInner();
    });

    const started = performance.now();
    renderList(second.api);
    await waitFor(() => {
      expect(document.querySelectorAll('[data-testid^="project-row-p"]').length).toBe(17);
    }, { timeout: 30000 });
    const firstRowMs = elapsedSince(started);
    const marks = readListPhaseMarks();
    console.log(`[perf][warm] 17 行可见 ${firstRowMs}ms，读盘 ${second.totalReads()} 次`,
      JSON.stringify(marks.map((m) => `${m.phase}:${m.ms}ms${m.detail ? ` (${m.detail})` : ''}`)));
    expect(second.totalReads()).toBe(0);
  }, 60000);

  it('冷缓存：首行 / 全量 / 各相的耗时（这一条才是“首次打开”的真实下限）', async () => {
    // 上一条用例里可能还有在途的读（真机也会这样：早先的 refresh 迟到落地），
    // 先让它们跑完再清，免得这条用例拿到别人写进来的缓存。
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)); });
    localStorage.clear();
    resetListPhaseMarks();
    const fixture = withSerialLatency(makeListApi(SEVENTEEN));
    const started = performance.now();
    renderList(fixture.api);
    await waitFor(() => {
      expect(document.querySelectorAll('[data-testid^="project-row-p"]').length).toBeGreaterThan(0);
    }, { timeout: 30000 });
    const firstRowMs = elapsedSince(started);
    await waitFor(() => expect(screen.getByTestId('project-row-p17')).toBeTruthy(), { timeout: 30000 });
    const allRowsMs = elapsedSince(started);
    await waitFor(() => expect(Object.values(cacheSnapshot()).length).toBe(17), { timeout: 30000 });
    const marks = readListPhaseMarks();
    const sum = (phase: string) => Math.round(marks.filter((m) => m.phase === phase).reduce((acc, m) => acc + m.ms, 0));
    console.log(`[perf][cold] 首行 ${firstRowMs}ms，17 行 ${allRowsMs}ms，读盘 ${fixture.totalReads()} 次`,
      `directory:${sum('directory')}ms project-read:${sum('project-read')}ms summary-read:${sum('summary-read')}ms`);
    expect(fixture.projectReads()).toBe(17);
  }, 120000);
});
