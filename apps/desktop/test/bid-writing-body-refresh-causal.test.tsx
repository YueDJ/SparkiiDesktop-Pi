/**
 * P0 因果验收：**正文重读的触发源是产物版本事件，不是 token 流**（任务 §3 / 设计 §9-①）。
 *
 * 事故基线（已证伪，别重新论证）：正文重读挂在 token 级 `session.entries` 上 + 1.5s
 * 尾沿去抖。实测写盘 T+2.43s、可见 T+9.49s，滞后 7.06s；期间 77 次 token tick、
 * 0 次触发。读盘/渲染/推送本身都是好的（对照实验：写盘后无 token，+1.51s 就更新）。
 *
 * 这里钉六件事：
 *  1. 一次写盘 ⇒ 正文更新，且**该章只重读 1 次**；
 *  2. 一个 token tick 都不发（连 rerender 都没有）也能更新 —— 否定式断言；
 *  3. 连续 20 次写盘 ⇒ 20 次重读，不丢不重，正文停在最后一稿；
 *  4. 乱序 seq（先 5 后 3）被丢弃，不回退到旧正文；
 *  5. 逆否：只发 token（entries 变）、不发产物事件 ⇒ **不重读、正文不变**
 *     （有人把订阅换回 `session.entries`，这条必红）；
 *  6. 忽略表（.tmp / 点文件 / output/versions/**）不产生正文重读；载荷里没有绝对路径。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import BidWritingSurface from '../agents/bid-writing/surface/index.js';
import { PROJECT_FILE } from '../agents/bid-writing/surface/project-store.js';
import type { AgentSession, SessionEntry } from '../src/surface/contract.js';
import type { ProjectFile } from '../agents/bid-writing/surface/project-store.js';

afterEach(() => {
  cleanup();
  delete (window as any).sparkii;
  localStorage.clear();
});

const PROJECT: ProjectFile = {
  id: 'bid-p0',
  name: 'P0 观测底座测试项目',
  status: 'drafting',
  workspacePath: 'C:/w/bid-p0',
  knowledgeBases: [],
  chapters: [
    { id: '1', title: '投标函', file: '01-投标函.md', status: 'review' },
    { id: '2', title: '技术方案', file: '02-技术方案.md', status: 'final' },
    { id: '3', title: '商务响应', file: '03-商务响应.md', status: 'todo' },
  ],
  progress: { done: 1, total: 3 },
  version: 1,
  createdAt: 1,
  updatedAt: 2,
};

const MANUSCRIPT: Record<string, string> = {
  'output/manuscript/01-投标函.md': '# 投标函\n\n投标函正文',
  'output/manuscript/02-技术方案.md': '# 技术方案\n\n技术方案正文',
  'output/manuscript/03-商务响应.md': '# 商务响应\n\n商务响应正文',
};

/** 测试里的"版本"：内容哈希（同内容同版本 → 不制造事件，和主进程同口径）。 */
function hashOf(text: string): string {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function makeApi() {
  const store = new Map<string, string>(Object.entries(MANUSCRIPT));
  store.set(PROJECT_FILE, JSON.stringify(PROJECT, null, 2));
  const versions = new Map<string, string>();
  for (const [path, content] of store) versions.set(path, hashOf(content));

  const listeners = new Map<string, Set<(payload: any) => void>>();
  const emit = (channel: string, payload: unknown) => {
    for (const listener of listeners.get(channel) ?? []) listener(payload);
  };
  let seq = 0;
  const nextSeq = () => {
    seq += 1;
    return seq;
  };
  const emitArtifact = (changes: Array<{ path: string; version: string; kind: 'artifact'; deleted?: true }>, forcedSeq?: number) => {
    emit('artifact', {
      workspaceId: 'ws-p0',
      seq: forcedSeq ?? nextSeq(),
      changes,
    });
  };
  /** 与主进程同形：内容哈希变了才算一次产物变化。 */
  const publish = (path: string, content: string) => {
    const version = hashOf(content);
    if (versions.get(path) === version) return;
    versions.set(path, version);
    emitArtifact([{ path, version, kind: 'artifact' }]);
  };

  const api: any = {
    on: vi.fn((channel: string, cb: (payload: any) => void) => {
      const set = listeners.get(channel) ?? new Set();
      set.add(cb);
      listeners.set(channel, set);
      return () => set.delete(cb);
    }),
    // P0：渲染层只拿 sessionId 换 workspaceId（+ 当前事件序号，用来挡重放）。
    artifactsResolveWorkspace: vi.fn(async () => ({ workspaceId: 'ws-p0', seq })),
    artifactsVersions: vi.fn(async ({ paths }: { paths: string[] }) => {
      const out: Record<string, string> = {};
      for (const path of paths) {
        const version = versions.get(path);
        if (version) out[path] = version;
      }
      return out;
    }),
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
      // 主进程真事：任何写盘都会被 watcher 看见并定版（本组件自己写的 project.json 也算）。
      publish(path, content);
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
    getPathForFile: vi.fn(() => ''),
  };
  return { api, store, versions, emitArtifact, publish, nextSeq };
}

const ACTIONS = {
  newSession: vi.fn(),
  openSession: vi.fn(),
  startWorkflow: vi.fn(),
  review: vi.fn(),
  requestExport: vi.fn(),
  chooseDocument: vi.fn().mockResolvedValue({}),
  readDocumentBytes: vi.fn().mockResolvedValue({ error: 'denied' }),
};

function surface(entries: SessionEntry[], streaming: boolean) {
  return (
    <BidWritingSurface
      agent={{ id: 'bid-writing', name: '标书写作智能体', surfaceType: 'custom' } as never}
      sessionId="s1"
      mode="live"
      session={{ entries, streaming, meta: {} } as AgentSession}
      actions={ACTIONS as never}
      title="P0 观测底座测试项目"
    />
  );
}

/** 智能体写正文的 write 工具条目（真实形状：toolName + input.path）。 */
function writeEntry(id: string, path: string): SessionEntry {
  return {
    kind: 'tool',
    id,
    toolName: 'write',
    input: { path, content: '# 新正文' },
    result: { ok: true },
  } as SessionEntry;
}

function pathsOf(api: any): string[] {
  return api.workspaceRead.mock.calls.map((call: any[]) => String(call[0]?.path ?? ''));
}

const CH1 = 'output/manuscript/01-投标函.md';

describe('P0 正文重读的因果（产物版本事件驱动）', () => {
  /**
   * 打开项目并让首载彻底静默：任何"挂载时就排好的尾沿定时器"（旧实现的 1.5s）
   * 都必须先跑完并结算，否则后面的"零 token 也更新"可能是被它偶然命中的假绿。
   */
  async function openWorkbench(options?: { quietMs?: number }) {
    const harness = makeApi();
    (window as any).sparkii = harness.api;
    const view = render(surface([], false));
    await screen.findByText('章节大纲');
    await waitFor(() => expect(document.body.textContent).toContain('商务响应正文'));
    // 等 hook 拿到 workspaceId 与初始快照：之后 emit 的事件一定不是"挂载前"的。
    await waitFor(() => expect(harness.api.artifactsResolveWorkspace).toHaveBeenCalled());
    await waitFor(() => expect(harness.api.artifactsVersions).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, options?.quietMs ?? 0));
    harness.api.workspaceRead.mockClear();
    return { ...harness, ...view };
  }

  it('零 token tick：只发一条产物事件（不 rerender、entries 不变），正文必更新', async () => {
    // 首载静默 1.7s：旧实现的挂载期尾沿定时器（1.5s）一定已经烧完，不会替产物事件"背锅"。
    const { api, store, publish, ...view } = await openWorkbench({ quietMs: 1700 });
    store.set(CH1, '# 投标函\n\n投标函正文（智能体刚写的）');
    publish(CH1, store.get(CH1)!);
    // 没有任何 rerender：token 流的 entries 一次都没动。
    await waitFor(() => expect(document.body.textContent).toContain('投标函正文（智能体刚写的）'), { timeout: 3000 });
    expect(view).toBeTruthy();
    expect(pathsOf(api)).toContain(CH1);
  }, 15000);

  it('一次写盘 ⇒ 恰好一次正文重读（且不读没变的章）', async () => {
    const { api, store, publish } = await openWorkbench();
    store.set(CH1, '# 投标函\n\n投标函正文（第二稿）');
    publish(CH1, store.get(CH1)!);
    await waitFor(() => expect(document.body.textContent).toContain('投标函正文（第二稿）'), { timeout: 3000 });
    // 状态机自己回写 project.json 的 echo 只做轻量对账：正文只读一次。
    await waitFor(() => {
      const paths = pathsOf(api);
      expect(paths.filter((path) => path === CH1)).toHaveLength(1);
      expect(paths).not.toContain('output/manuscript/02-技术方案.md');
      expect(paths).not.toContain('output/manuscript/03-商务响应.md');
    });
  }, 15000);

  it('连续 20 次写盘 ⇒ 20 次重读、无丢失无重复，正文停在最后一稿', async () => {
    const { api, store, publish } = await openWorkbench();
    for (let index = 1; index <= 20; index += 1) {
      const text = `# 投标函\n\n第 ${index} 稿`;
      store.set(CH1, text);
      publish(CH1, text);
      await waitFor(() => expect(document.body.textContent).toContain(`第 ${index} 稿`), { timeout: 3000 });
    }
    const reads = pathsOf(api).filter((path) => path === CH1);
    expect(reads).toHaveLength(20);
    // 不重复：20 次写盘不是 21 次读（没有把同一批合并后又补一次）。
    expect(document.body.textContent).toContain('第 20 稿');
  }, 30000);

  it('乱序 seq（先 5 后 3）被丢弃：不回退到旧正文，后续合法事件照常生效', async () => {
    const { api, store, versions, emitArtifact } = await openWorkbench();
    store.set(CH1, '# 投标函\n\n正文 B（seq 5）');
    const versionB = hashOf(store.get(CH1)!);
    versions.set(CH1, versionB);
    emitArtifact([{ path: CH1, version: versionB, kind: 'artifact' }], 5);
    await waitFor(() => expect(document.body.textContent).toContain('正文 B（seq 5）'), { timeout: 3000 });
    const readsAfterB = pathsOf(api).filter((path) => path === CH1).length;

    // 迟到的旧载荷（seq 3）指向更早的内容：必须被丢弃，不触发任何重读。
    store.set(CH1, '# 投标函\n\n正文 A（seq 3）');
    const versionA = hashOf(store.get(CH1)!);
    emitArtifact([{ path: CH1, version: versionA, kind: 'artifact' }], 3);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(document.body.textContent).toContain('正文 B（seq 5）');
    expect(document.body.textContent).not.toContain('正文 A（seq 3）');
    expect(pathsOf(api).filter((path) => path === CH1)).toHaveLength(readsAfterB);

    // 回退没有把"已见 seq"弄丢：下一条合法事件（seq 6）仍然生效。
    emitArtifact([{ path: CH1, version: versionA, kind: 'artifact' }], 6);
    await waitFor(() => expect(document.body.textContent).toContain('正文 A（seq 3）'), { timeout: 3000 });
  }, 15000);

  it('逆否：只发 token tick（entries 变）、不发产物事件 ⇒ 不重读、正文不变', async () => {
    // 把订阅换回 `session.entries`（旧实现：token 依赖 + 1.5s 尾沿）时，这条会红：
    // 旧实现会在 1.5s 后重读该章并把新正文显示出来。
    const { api, store, rerender } = await openWorkbench({ quietMs: 1700 });
    store.set(CH1, '# 投标函\n\n正文（只写盘、不发事件）');
    rerender(surface([writeEntry('t1', CH1)], true));
    await new Promise((resolve) => setTimeout(resolve, 2000));
    expect(document.body.textContent).not.toContain('正文（只写盘、不发事件）');
    expect(pathsOf(api).filter((path) => path === CH1)).toHaveLength(0);
  }, 15000);

  it('忽略表：.tmp / 点文件 / output/versions/** 的载荷不驱动正文重读', async () => {
    const { api, store, emitArtifact } = await openWorkbench();
    const before = pathsOf(api).length;
    const ignored = [
      'output/manuscript/.01.md.tmp',
      'output/manuscript/.隐藏.md',
      'output/versions/v3/01-投标函.md',
      'output/.pipeline/state.json',
    ];
    for (const path of ignored) {
      store.set(path, '# 快照/临时');
      emitArtifact([{ path, version: hashOf('# 快照/临时'), kind: 'artifact' }]);
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(pathsOf(api).length).toBe(before);
    expect(pathsOf(api)).not.toContain('output/versions/v3/01-投标函.md');
  }, 15000);

  const REQUIREMENTS_WITH_COVERAGE = JSON.stringify({
    version: 1,
    source: { file: 'input/招标文件.md', importedAt: 1 },
    items: [{
      id: 'R-001',
      kind: 'scoring',
      text: '技术方案针对性',
      chapterId: '2',
      owner: '',
      status: 'covered',
      evidence: '第 2 章已覆盖',
      note: '',
    }],
  });

  /** 进程级 unhandled rejection 探针：`void` 出去的迟到刷新只能靠它证明没泄漏。 */
  function trackUnhandledRejections() {
    const seen: unknown[] = [];
    const listener = (reason: unknown) => { seen.push(reason); };
    process.on('unhandledRejection', listener);
    return {
      seen,
      stop: () => { process.off('unhandledRejection', listener); },
    };
  }

  async function flushRejections(): Promise<void> {
    for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  }

  it('卸载后迟到的产物重读：不再发起要求清单读取，也不漏 unhandled rejection', async () => {
    const rejections = trackUnhandledRejections();
    try {
      const { api, store, emitArtifact, unmount } = await openWorkbench();
      store.set('input/requirements.json', REQUIREMENTS_WITH_COVERAGE);
      const originalRead = api.workspaceRead.getMockImplementation()!;
      let resolveProject!: (value: unknown) => void;
      api.workspaceRead.mockImplementation((arg: any) => {
        if (arg?.path === 'project.json') {
          return new Promise((resolve) => { resolveProject = resolve; });
        }
        return originalRead(arg);
      });
      emitArtifact([{
        path: 'input/requirements.json',
        version: hashOf(REQUIREMENTS_WITH_COVERAGE),
        kind: 'artifact',
      }]);
      await waitFor(() => expect(typeof resolveProject).toBe('function'));
      const readsAtTeardown = api.workspaceRead.mock.calls.length;
      const writesAtTeardown = api.workspaceWrite.mock.calls.length;

      unmount();
      delete (window as any).sparkii;
      resolveProject({ ok: true, op: 'read', path: 'project.json', content: JSON.stringify(PROJECT) });
      await flushRejections();

      expect(rejections.seen.map(String)).toEqual([]);
      expect(api.workspaceRead.mock.calls.length).toBe(readsAtTeardown);
      expect(api.workspaceWrite.mock.calls.length).toBe(writesAtTeardown);
    } finally {
      rejections.stop();
    }
  }, 15000);

  it('卸载后迟到 resolve 的要求清单刷新：不写摘要、不再调 IPC、不漏 unhandled rejection', async () => {
    const rejections = trackUnhandledRejections();
    try {
      const { api, store, emitArtifact, unmount } = await openWorkbench();
      store.set('input/requirements.json', REQUIREMENTS_WITH_COVERAGE);
      const originalRead = api.workspaceRead.getMockImplementation()!;
      let resolveRequirements!: (value: unknown) => void;
      api.workspaceRead.mockImplementation((arg: any) => {
        if (arg?.path === 'input/requirements.json') {
          return new Promise((resolve) => { resolveRequirements = resolve; });
        }
        return originalRead(arg);
      });
      emitArtifact([{
        path: 'input/requirements.json',
        version: hashOf(REQUIREMENTS_WITH_COVERAGE),
        kind: 'artifact',
      }]);
      await waitFor(() => expect(typeof resolveRequirements).toBe('function'));
      const readsAtTeardown = api.workspaceRead.mock.calls.length;
      const writesAtTeardown = api.workspaceWrite.mock.calls.length;

      unmount();
      resolveRequirements({
        ok: true,
        op: 'read',
        path: 'input/requirements.json',
        content: REQUIREMENTS_WITH_COVERAGE,
      });
      await flushRejections();

      expect(rejections.seen.map(String)).toEqual([]);
      expect(api.workspaceRead.mock.calls.length).toBe(readsAtTeardown);
      expect(api.workspaceWrite.mock.calls.length).toBe(writesAtTeardown);
      expect(api.workspaceWrite.mock.calls.some(
        (call: any[]) => call[0]?.path === 'output/requirements-summary.json',
      )).toBe(false);
    } finally {
      rejections.stop();
    }
  }, 15000);

  it('卸载并摘掉 IPC 后迟到的要求清单读取失败：不漏 unhandled rejection', async () => {
    const rejections = trackUnhandledRejections();
    try {
      const { api, emitArtifact, unmount } = await openWorkbench();
      const originalRead = api.workspaceRead.getMockImplementation()!;
      let rejectRequirements!: (reason: unknown) => void;
      api.workspaceRead.mockImplementation((arg: any) => {
        if (arg?.path === 'input/requirements.json') {
          return new Promise((_resolve, reject) => { rejectRequirements = reject; });
        }
        return originalRead(arg);
      });
      emitArtifact([{
        path: 'input/requirements.json',
        version: hashOf('[unmounted-reject]'),
        kind: 'artifact',
      }]);
      await waitFor(() => expect(typeof rejectRequirements).toBe('function'));

      unmount();
      delete (window as any).sparkii;
      rejectRequirements(new Error('workspaceRead is not a function'));
      await flushRejections();

      expect(rejections.seen.map(String)).toEqual([]);
    } finally {
      rejections.stop();
    }
  }, 15000);

  it('明文路径：渲染层收到的路径永远是工作区相对路径（没有盘符、没有绝对路径）', async () => {
    const { api, store, publish } = await openWorkbench();
    const seen: string[] = [];
    const originalRead = api.workspaceRead.getMockImplementation()!;
    api.workspaceRead.mockImplementation(async (req: any) => {
      seen.push(String(req?.path ?? ''));
      return originalRead(req);
    });
    store.set(CH1, '# 投标函\n\n正文（路径断言）');
    publish(CH1, store.get(CH1)!);
    await waitFor(() => expect(document.body.textContent).toContain('正文（路径断言）'), { timeout: 3000 });
    for (const path of seen) {
      expect(path.startsWith('/')).toBe(false);
      expect(path).not.toMatch(/^[A-Za-z]:[\\/]/);
      expect(path).not.toContain('\\');
      expect(path).not.toContain(PROJECT.workspacePath);
    }
  }, 15000);
});
