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
import { render, screen, cleanup, fireEvent, waitFor, act, within } from '@testing-library/react';
import BidWritingSurface from '../agents/bid-writing/surface/index.js';
import type { AgentSession } from '../src/surface/contract.js';
import type { ProjectFile } from '../agents/bid-writing/surface/project-store.js';
import { writeProject } from '../agents/bid-writing/surface/project-store.js';
import {
  buildProjectListCacheEntry,
  cacheEntryIsFresh,
  forgetCachedProject,
  mapBounded,
  planProjectListPaint,
  readProjectListCache,
  writeProjectListCache,
  PROJECT_LIST_CACHE_KEY,
  PROJECT_LIST_CACHE_TTL_MS,
  type ProjectListCache,
  type ProjectListCacheEntry,
  type ProjectListPaintTarget,
} from '../agents/bid-writing/surface/project-list-cache.js';

afterEach(() => {
  cleanup();
  delete (window as any).sparkii;
  localStorage.clear();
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
  totalReads(): number;
}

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
    totalReads: () => api.workspaceRead.mock.calls.length,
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

function cacheSnapshot(): ProjectListCache {
  return JSON.parse(localStorage.getItem(PROJECT_LIST_CACHE_KEY) ?? '{}') as ProjectListCache;
}

// ── 纯逻辑：缓存失效口径 ────────────────────────────────────────────────────

function target(over: Partial<ProjectListPaintTarget> = {}): ProjectListPaintTarget {
  return { workspacePath: 'C:/w/p1', sessionId: 's1', stamp: 10, fallbackName: '项目 1', ...over };
}

function entryOf(over: Partial<ProjectListCacheEntry> = {}): ProjectListCacheEntry {
  return {
    workspacePath: 'C:/w/p1',
    sessionId: 's1',
    stamp: 10,
    savedAt: 1_000,
    updatedAt: 2,
    project: project(1),
    unreadableReason: null,
    summaryFor: null,
    summary: null,
    ...over,
  };
}

describe('项目列表缓存 — 新鲜度与失效口径', () => {
  it('会话 stamp 没动且没过 TTL 才算新；stamp 前进或过 TTL 都要重读', () => {
    const entry = entryOf();
    expect(cacheEntryIsFresh(entry, 10, 1_000 + PROJECT_LIST_CACHE_TTL_MS - 1)).toBe(true);
    expect(cacheEntryIsFresh(entry, 10, 1_000 + PROJECT_LIST_CACHE_TTL_MS + 1)).toBe(false);
    expect(cacheEntryIsFresh(entry, 11, 1_000 + 1)).toBe(false);
    expect(cacheEntryIsFresh(undefined, 10, 1_000)).toBe(false);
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

  it('project.json 一变（updatedAt 变了）就不再沿用旧摘要', () => {
    const previous = entryOf({ summaryFor: 2, summary: { total: 4 } as never });
    const kept = buildProjectListCacheEntry({ target: target(), project: project(1), previous, now: 2_000 });
    expect(kept.summaryFor).toBe(2);

    const changed = buildProjectListCacheEntry({
      target: target(),
      project: project(1, { updatedAt: 99 }),
      previous,
      now: 2_000,
    });
    expect(changed.summaryFor).toBeNull();
    expect(changed.summary).toBeNull();
    expect(changed.updatedAt).toBe(99);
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
  it('首次打开：每个工作区只读 1 次 project.json，总读次数有上限', async () => {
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
      getItem: (key: string) => (key === PROJECT_LIST_CACHE_KEY ? null : backing.get(key) ?? null),
      setItem: (key: string, value: string) => {
        if (key !== PROJECT_LIST_CACHE_KEY) backing.set(key, value);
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
      expect(entries.every((entry) => entry.summaryFor !== null)).toBe(true);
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

  it('只有变了的那一个工作区重读：会话有新条目 + project.json 换了内容', async () => {
    const first = makeListApi(SEVENTEEN);
    const view = await openList(first.api);
    await waitFor(() => expect(Object.values(cacheSnapshot())).toHaveLength(17));
    view.unmount();

    // 第 5 个项目被智能体写过：project.json 变了、会话 updatedAt 也前进了。
    const changed = SEVENTEEN.map((p, i) => (i === 4
      ? project(5, { name: '项目 5（已改）', status: 'exported', updatedAt: 77 })
      : p));
    const stamps = new Map<string, number>([['C:/w/p5', 11]]);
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
