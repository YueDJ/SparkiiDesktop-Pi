/**
 * F3（P1-10）：一次正文重读只读一个章节。
 *
 * 真机问题：一次流式停顿（1.5s 尾沿）会把整本读两遍 —— 一遍算章节状态、
 * 一遍渲染全文视图 —— 再顺带整表重扫项目列表。20 章的标书 = 40+ 次工作区读，
 * 停顿越频繁越卡。
 *
 * P0 之后这条用例的**触发源变了**：不再靠 token/entries 的尾沿停顿，而是主进程的
 * 产物版本事件（`sparkii:event:artifact`，前沿立即发）。这里保留它作为「读次数」
 * 回归 —— 「刷新触发语义」由 `bid-writing-body-refresh-causal.test.tsx` 钉住
 * （零 token tick 必更新 + 逆否）。
 *
 * 钉住：
 *  a. 一次产物事件 = 1 次（被写那一章的）正文读；状态机回写 project.json 的 echo
 *     只做轻量对账，不会把整本再读一遍；
 *  b. 没被写的章一次都不读；
 *  c. 全文只读视图仍跟随磁盘（正文是最新的）；
 *  d. 章节状态机不变：正文被改的章落「草稿」，其它章保持原状态；
 *  e. 不带路径信号的写入（bash 改盘）也走同一条通道：watcher 定版后照样重读。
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
  id: 'bid-f3',
  name: '流式停顿测试项目',
  status: 'drafting',
  workspacePath: 'C:/w/bid-f3',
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

/** 与主进程同口径：版本 = 内容哈希（同内容重写不制造事件）。 */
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
  let seq = 0;
  const publish = (path: string, content: string) => {
    const version = hashOf(content);
    if (versions.get(path) === version) return;
    versions.set(path, version);
    seq += 1;
    for (const listener of listeners.get('artifact') ?? []) {
      listener({ workspaceId: 'ws-f3', seq, changes: [{ path, version, kind: 'artifact' }] });
    }
  };

  const writeFile = vi.fn(async ({ path, content }: { path: string; content: string }) => {
    store.set(path, content);
    // 主进程 watcher 会看见这次写盘并定版（本组件自己写的 project.json 也算）。
    publish(path, content);
    return { ok: true, op: 'write', path };
  });
  const api: any = {
    on: vi.fn((channel: string, cb: (payload: any) => void) => {
      const set = listeners.get(channel) ?? new Set();
      set.add(cb);
      listeners.set(channel, set);
      return () => set.delete(cb);
    }),
    artifactsResolveWorkspace: vi.fn(async () => ({ workspaceId: 'ws-f3', seq })),
    artifactsVersions: vi.fn(async ({ paths }: { paths: string[] }) => {
      const out: Record<string, string> = {};
      for (const path of paths) {
        const version = versions.get(path);
        if (version) out[path] = version;
      }
      return out;
    }),
    // 只有一条会话：项目列表刷新一次就够，计数不被它干扰。
    listChatSessions: vi.fn().mockResolvedValue([
      { id: 's1', workspacePath: PROJECT.workspacePath, updatedAt: 10 },
    ]),
    workspaceRead: vi.fn(async ({ path }: { path: string }) => (
      store.has(path)
        ? { ok: true, op: 'read', path, content: store.get(path) }
        : { ok: false, code: 'INVALID', reason: 'none' }
    )),
    workspaceWrite: writeFile,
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
  return { api, store, publish, writeFile };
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
      title="流式停顿测试项目"
    />
  );
}

function pathsOf(api: any): string[] {
  return api.workspaceRead.mock.calls.map((call: any[]) => String(call[0]?.path ?? ''));
}

describe('标书正文重读的读次数（F3 / P1-10）', () => {
  async function openProject() {
    const { api, store, publish } = makeApi();
    (window as any).sparkii = api;
    const view = render(surface([], false));
    // 首载：project.json + 整本章节（建立正文基线）。
    await screen.findByText('章节大纲');
    await waitFor(() => expect(store.has(PROJECT_FILE)).toBe(true));
    await waitFor(() => expect(document.body.textContent).toContain('商务响应正文'));
    await waitFor(() => expect(api.artifactsVersions).toHaveBeenCalled());
    api.workspaceRead.mockClear();
    return { api, store, publish, ...view };
  }

  it('一次产物事件只读 1 次被写的章（echo 不触发整本重读）', async () => {
    const { api, store, publish } = await openProject();

    // 智能体重写第 1 章正文：watcher 定版 → 一条 artifact 事件（无 token）。
    store.set('output/manuscript/01-投标函.md', '# 投标函\n\n投标函正文（重写）');
    publish('output/manuscript/01-投标函.md', store.get('output/manuscript/01-投标函.md')!);

    await waitFor(() => expect(pathsOf(api)).toContain('output/manuscript/01-投标函.md'), { timeout: 4000 });
    await waitFor(() => expect(document.body.textContent).toContain('投标函正文（重写）'), { timeout: 4000 });
    const paths = pathsOf(api);
    expect(paths.filter((p) => p === 'output/manuscript/01-投标函.md')).toHaveLength(1);
    // 没被写的两章一次都不许读（这正是"整本读两遍"的浪费所在）。
    expect(paths).not.toContain('output/manuscript/02-技术方案.md');
    expect(paths).not.toContain('output/manuscript/03-商务响应.md');
    // project.json：事件一次 + 状态机回写的 echo 一次（轻量对账，不碰正文）。
    expect(paths.filter((p) => p === PROJECT_FILE).length).toBeLessThanOrEqual(2);
  }, 15000);

  it('正文被改的章落「草稿」，未改的章状态不动', async () => {
    const { api, store, publish } = await openProject();
    store.set('output/manuscript/01-投标函.md', '# 投标函\n\n投标函正文（重写）');
    publish('output/manuscript/01-投标函.md', store.get('output/manuscript/01-投标函.md')!);

    // 状态机写回 project.json：第 1 章从「待复核」回退到「草稿」。
    await waitFor(() => {
      const written = (api.workspaceWrite as any).mock.calls
        .map((call: any[]) => String(call[0]?.path ?? ''));
      expect(written).toContain(PROJECT_FILE);
    }, { timeout: 4000 });
    await waitFor(() => {
      const saved = JSON.parse(String(store.get(PROJECT_FILE))) as ProjectFile;
      expect(saved.chapters[0].status).toBe('draft');
      // 只改了一章：定稿/未开始都不许被顺带刷成草稿。
      expect(saved.chapters[1].status).toBe('final');
      expect(saved.chapters[2].status).toBe('todo');
    }, { timeout: 4000 });
  }, 15000);

  it('不带路径信号的写入（bash 改盘）也走同一条通道：watcher 定版后照样重读', async () => {
    const { api, store, publish } = await openProject();

    // 智能体用 bash 改正文：时间线里没有任何 path，事件由主进程 watcher 发。
    store.set('output/manuscript/03-商务响应.md', '# 商务响应\n\n商务响应正文（bash 重写）');
    publish('output/manuscript/03-商务响应.md', store.get('output/manuscript/03-商务响应.md')!);

    await waitFor(() => {
      const saved = JSON.parse(String(store.get(PROJECT_FILE))) as ProjectFile;
      expect(saved.chapters[2].status).toBe('draft');
    }, { timeout: 4000 });
    expect(pathsOf(api)).toContain('output/manuscript/03-商务响应.md');
    await waitFor(() => expect(document.body.textContent).toContain('商务响应正文（bash 重写）'), { timeout: 4000 });
  }, 15000);
});
