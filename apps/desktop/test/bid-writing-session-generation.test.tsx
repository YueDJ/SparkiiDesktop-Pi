/**
 * 快速切会话不许串项目（P1-11 / S4）。
 *
 * 真机问题：会话加载链路（project → 全章节 → 当前章 → 资料/要求）没有代际保护，
 * 旧项目的迟到结果会盖到新会话上：标题、大纲、正文突然变回上一个项目。
 * 要求：过期请求整体丢弃；切走的那一瞬间就清空上一项目的残影。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup, act } from '@testing-library/react';
import BidWritingSurface from '../agents/bid-writing/surface/index.js';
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

function project(over: Partial<ProjectFile> & Pick<ProjectFile, 'id'>): ProjectFile {
  return {
    name: `项目 ${over.id}`,
    status: 'drafting',
    workspacePath: `C:/w/${over.id}`,
    knowledgeBases: [],
    chapters: [],
    progress: { done: 0, total: 0 },
    version: 1,
    createdAt: 1,
    updatedAt: 2,
    ...over,
  };
}

const A = project({
  id: 'a',
  name: '智慧园区',
  chapters: [{ id: '1', title: '投标函', file: '01-投标函.md', status: 'draft' }],
});
const B = project({
  id: 'b',
  name: '地铁安检',
  chapters: [{ id: '2', title: '技术方案', file: '02-技术方案.md', status: 'draft' }],
});
const SETUP = project({
  id: 'setup',
  name: '准备中的项目',
  status: 'setup',
  client: '云栖科技',
  chapters: [{ id: '1', title: '投标函', file: '01-投标函.md', status: 'todo' }],
});

function gate(): { wait: Promise<void>; open(): void } {
  let open: () => void = () => {};
  const wait = new Promise<void>((resolve) => { open = () => resolve(); });
  return { wait, open };
}

function makeApi() {
  const s1Gate = gate();
  const s3Gate = gate();
  const bodies: Record<string, string> = {
    's1:output/manuscript/01-投标函.md': '# A 正文',
    's2:output/manuscript/02-技术方案.md': '# B 正文',
    's4:output/manuscript/01-投标函.md': '# SETUP 正文',
  };
  const projects: Record<string, ProjectFile | null> = { s1: A, s2: B, s4: SETUP };
  const api: any = {
    on: vi.fn(() => () => {}),
    listChatSessions: vi.fn().mockResolvedValue([
      { id: 's1', workspacePath: A.workspacePath, updatedAt: 10 },
      { id: 's2', workspacePath: B.workspacePath, updatedAt: 9 },
      { id: 's3', workspacePath: 'C:/w/empty', updatedAt: 8 },
      { id: 's4', workspacePath: SETUP.workspacePath, updatedAt: 7 },
    ]),
    workspaceRead: vi.fn(async ({ sessionId, path }: { sessionId: string; path: string }) => {
      // s1 的项目读取故意迟到（模拟"第一次切换还没返回用户就切走了"）。
      if (sessionId === 's1' && path === 'project.json') await s1Gate.wait;
      // 空会话 s3 的读取也故意迟到，用来断言"切走那一瞬间"的界面状态。
      if (sessionId === 's3' && path === 'project.json') await s3Gate.wait;
      const body = bodies[`${sessionId}:${path}`];
      if (body !== undefined) return { ok: true, op: 'read', path, content: body };
      if (path === 'project.json') {
        const p = projects[sessionId];
        return p
          ? { ok: true, op: 'read', path, content: JSON.stringify(p) }
          : { ok: false, code: 'INVALID', reason: 'none' };
      }
      return { ok: false, code: 'INVALID', reason: 'none' };
    }),
    workspaceWrite: vi.fn(async ({ path }: { path: string }) => ({ ok: true, op: 'write', path })),
    workspaceWriteBytes: vi.fn().mockResolvedValue({ ok: true }),
    workspaceReadBytes: vi.fn().mockResolvedValue({ ok: false, code: 'INVALID', reason: 'none' }),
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
    getPathForFile: vi.fn((file: File) => (file as unknown as { path?: string }).path ?? ''),
  };
  return { api, openS1: s1Gate.open, openS3: s3Gate.open };
}

function surface(api: any, sessionId: string) {
  return (
    <BidWritingSurface
      agent={{ id: 'bid-writing', name: '标书写作智能体', surfaceType: 'custom' } as any}
      sessionId={sessionId}
      mode="live"
      session={{ entries: [], streaming: false, meta: {} } as AgentSession}
      actions={ACTIONS as any}
      title="标书写作"
    />
  );
}

describe('会话加载代际保护（S4 / P1-11）', () => {
  it('第一次加载迟到返回也不许盖掉新会话的标题、大纲和正文', async () => {
    const { api, openS1 } = makeApi();
    (window as any).sparkii = api;
    const { rerender } = render(surface(api, 's1'));

    // s1 还没返回，用户立刻切到 s2。
    rerender(surface(api, 's2'));
    expect(await screen.findByText('2 · 技术方案')).toBeTruthy();
    expect(screen.getByText('B 正文')).toBeTruthy();

    // s1 的迟到结果现在才到：整份丢弃。
    await act(async () => { openS1(); });
    await waitFor(() => expect(screen.queryByText('1 · 投标函')).toBeNull());
    expect(screen.queryByText('A 正文')).toBeNull();
    expect(screen.getByText('2 · 技术方案')).toBeTruthy();
    expect(screen.getByText('B 正文')).toBeTruthy();
  });

  it('切到空会话（没有 project.json）：旧标题 / 大纲 / 正文全部清掉并回到列表', async () => {
    const { api, openS3 } = makeApi();
    (window as any).sparkii = api;
    const { rerender } = render(surface(api, 's1'));
    // 先落到 s2（有项目、有正文），再切到空会话 s3。
    rerender(surface(api, 's2'));
    await screen.findByText('2 · 技术方案');
    expect(screen.getByText('B 正文')).toBeTruthy();

    rerender(surface(api, 's3'));
    // 不等 IO 回来：上一项目的标题/大纲/正文此刻就必须消失。
    expect(screen.queryByText('2 · 技术方案')).toBeNull();
    expect(screen.queryByText('B 正文')).toBeNull();
    // 空会话读完后回到项目列表（不装成上一个项目）。
    await act(async () => { openS3(); });
    expect(await screen.findByText('我的标书项目')).toBeTruthy();
  });

  it('切走的瞬间就清空 setup 表单（不等 IO 回来）', async () => {
    const { api, openS3 } = makeApi();
    (window as any).sparkii = api;
    const { rerender } = render(surface(api, 's4'));
    const client = await screen.findByPlaceholderText('如：某某管委会') as HTMLInputElement;
    expect(client.value).toBe('云栖科技');

    // s3 的读取被卡住：界面此时仍在工作台，但上一项目的表单值一个都不许留着。
    rerender(surface(api, 's3'));
    expect(screen.queryByPlaceholderText('如：某某管委会')).toBeNull();
    expect(screen.queryByText(/SETUP 正文/)).toBeNull();

    // 空会话读完后回到列表（不装成上一个项目）。
    await act(async () => { openS3(); });
    expect(await screen.findByText('我的标书项目')).toBeTruthy();
  });
});
