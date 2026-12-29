/**
 * 真实模型把 project.json 的 chapters[].id 写成数字（1/2）时：
 * 读取/保存必须容错归一化成字符串，章节树/预览/导出不得崩；非法/重复/空 id 有确定行为且保留章节。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup, fireEvent } from '@testing-library/react';
import BidWritingSurface from '../agents/bid-writing/surface/index.js';
import { PROJECT_FILE, normalizeProject, readProject, type ProjectFile } from '../shared/bid-project/project-store.js';
import type { AgentSession } from '../src/surface/contract.js';

afterEach(() => {
  cleanup();
  delete (window as any).sparkii;
  localStorage.clear();
});

function projectFixture(over: Partial<ProjectFile> = {}): ProjectFile {
  return {
    id: 'bid-num',
    name: '数字章节项目',
    status: 'drafting',
    workspacePath: 'C:/docs/Sparkii/workspaces/bid-writing/num',
    knowledgeBases: [],
    chapters: [
      { id: 1 as unknown as string, title: '项目理解', file: '01-项目理解.md', status: 'draft' },
      { id: 2 as unknown as string, title: '技术方案', file: '02-技术方案.md', status: 'draft' },
    ],
    progress: { done: 0, total: 2 },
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

function makeApi(initial: unknown, files: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries({
    'output/manuscript/01-项目理解.md': '# 项目理解\n\n项目理解正文。',
    'output/manuscript/02-技术方案.md': '# 技术方案\n\n技术方案正文。',
    ...files,
  }));
  store.set(PROJECT_FILE, JSON.stringify(initial, null, 2));
  const listeners = new Map<string, Set<(p: any) => void>>();
  const versions = new Map<string, string>();
  for (const [path, content] of store) versions.set(path, hashOf(content));
  let seq = 0;
  const publish = (path: string) => {
    const version = hashOf(store.get(path) ?? '');
    if (versions.get(path) === version) return;
    versions.set(path, version);
    seq += 1;
    for (const l of listeners.get('artifact') ?? []) {
      l({ workspaceId: 'ws-num', seq, changes: [{ path, version, kind: 'artifact' }] });
    }
  };
  const api: any = {
    on: vi.fn((channel: string, cb: (p: any) => void) => {
      const set = listeners.get(channel) ?? new Set();
      set.add(cb);
      listeners.set(channel, set);
      return () => set.delete(cb);
    }),
    artifactsResolveWorkspace: vi.fn(async () => ({ workspaceId: 'ws-num', seq })),
    artifactsVersions: vi.fn(async ({ paths }: { paths: string[] }) => {
      const out: Record<string, string> = {};
      for (const p of paths) { const v = versions.get(p); if (v) out[p] = v; }
      return out;
    }),
    listChatSessions: vi.fn().mockResolvedValue([]),
    workspaceRead: vi.fn(async ({ path }: { path: string }) => (
      store.has(path) ? { ok: true, op: 'read', path, content: store.get(path) } : { ok: false, code: 'INVALID', reason: 'none' }
    )),
    workspaceWrite: vi.fn(async ({ path, content }: { path: string; content: string }) => {
      store.set(path, content);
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
    createSession: vi.fn().mockResolvedValue({ ok: true, sessionId: 'new' }),
    allocateAutoWorkspace: vi.fn().mockResolvedValue({ workspacePath: 'C:/docs/Sparkii/workspaces/bid-writing/new' }),
    promptSession: vi.fn().mockResolvedValue({ ok: true }),
    compileDocx: vi.fn().mockResolvedValue({ ok: true, warnings: [], materials: [] }),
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
  return { api, store, publish };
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

describe('A1 数字/异常章节 id 容错归一化', () => {
  it('normalizeProject 把 number id 归一化为字符串，并保留章节与状态', () => {
    const out = normalizeProject(projectFixture());
    expect(out.chapters.map((c) => c.id)).toEqual(['1', '2']);
    expect(out.chapters.map((c) => c.title)).toEqual(['项目理解', '技术方案']);
    expect(out.chapters.map((c) => c.status)).toEqual(['draft', 'draft']);
  });

  it('重复/空/非法 id 有确定且唯一的归一化结果，不丢章节', () => {
    const raw = projectFixture({
      chapters: [
        { id: '1', title: 'A', file: 'a.md' },
        { id: 1 as unknown as string, title: 'B', file: 'b.md' },
        { id: '' as unknown as string, title: 'C', file: 'c.md' },
        { id: null as unknown as string, title: 'D', file: 'd.md' },
        { id: { x: 1 } as unknown as string, title: 'E', file: 'e.md' },
        { id: '1-2', title: 'F', file: 'f.md' },
      ],
    });
    const out = normalizeProject(raw);
    expect(out.chapters).toHaveLength(6);
    expect(out.chapters.map((c) => c.title)).toEqual(['A', 'B', 'C', 'D', 'E', 'F']);
    const ids = out.chapters.map((c) => c.id);
    expect(ids.every((id) => typeof id === 'string' && id.trim().length > 0)).toBe(true);
    expect(new Set(ids).size).toBe(6);
    expect(ids[0]).toBe('1');
    expect(ids[1]).not.toBe('1');
    expect(ids[2]).not.toBe(ids[3]);
  });

  it('readProject 读取数字 id 的 project.json 不抛错且已归一化', async () => {
    const { api } = makeApi(projectFixture());
    (window as any).sparkii = api;
    const loaded = await readProject('s1');
    expect(loaded?.chapters.map((c) => c.id)).toEqual(['1', '2']);
  });

  it('工作台加载数字 id 项目：章节树/预览/导出可用，不崩', async () => {
    const { api } = makeApi(projectFixture());
    (window as any).sparkii = api;
    render(
      <BidWritingSurface
        agent={{ id: 'bid-writing', name: '标书写作智能体', surfaceType: 'custom' } as never}
        sessionId="s1"
        mode="live"
        session={session()}
        actions={actions as never}
        title="数字章节项目"
      />,
    );
    await screen.findByText('章节大纲');
    await screen.findByTestId('chapter-1');
    expect(screen.getByTestId('chapter-1').textContent).toContain('项目理解');
    expect(screen.getByTestId('chapter-2').textContent).toContain('技术方案');
    await waitFor(() => expect(document.body.textContent).toContain('项目理解正文'));
    fireEvent.click(screen.getByTestId('export-word'));
    await waitFor(() => expect(api.compileDocx).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('status-slot').textContent).toContain('已导出到');
  });

  it('模型写盘数字 id 后通过 artifact 刷新：不崩且章节仍可见', async () => {
    const { api, store, publish } = makeApi(projectFixture());
    (window as any).sparkii = api;
    render(
      <BidWritingSurface
        agent={{ id: 'bid-writing', name: '标书写作智能体', surfaceType: 'custom' } as never}
        sessionId="s1"
        mode="live"
        session={session()}
        actions={actions as never}
        title="数字章节项目"
      />,
    );
    await screen.findByTestId('chapter-1');
    const next = projectFixture({
      chapters: [
        { id: 1 as unknown as string, title: '项目理解改', file: '01-项目理解.md', status: 'draft' },
        { id: 2 as unknown as string, title: '技术方案', file: '02-技术方案.md', status: 'draft' },
      ],
    });
    store.set(PROJECT_FILE, JSON.stringify(next));
    publish(PROJECT_FILE);
    await waitFor(() => expect(screen.getByTestId('chapter-1').textContent).toContain('项目理解改'));
    expect(screen.queryByText('这个页面加载失败')).toBeNull();
  });
});
