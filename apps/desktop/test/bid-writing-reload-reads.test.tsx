/**
 * F3（P1-10）：标书流式停顿只重读一个章节。
 *
 * 真机问题：一次流式停顿（1.5s 尾沿）会把整本读两遍 —— 一遍算章节状态、
 * 一遍渲染全文视图 —— 再顺带整表重扫项目列表。20 章的标书 = 40+ 次工作区读，
 * 停顿越频繁越卡。
 *
 * 钉住：
 *  a. 一次停顿 = 1 次 project.json + 1 次（被写那一章的）正文读；
 *  b. 没被写的章一次都不读；
 *  c. 全文只读视图仍跟随磁盘（正文是最新的）；
 *  d. 章节状态机不变：正文被改的章落「草稿」，其它章保持原状态；
 *  e. 回合结束（streaming=false）整本对账一次，兜住不带路径信号的写入。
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

function makeApi() {
  const store = new Map<string, string>(Object.entries(MANUSCRIPT));
  store.set(PROJECT_FILE, JSON.stringify(PROJECT, null, 2));
  const writeFile = vi.fn(async ({ path, content }: { path: string; content: string }) => {
    store.set(path, content);
    return { ok: true, op: 'write', path };
  });
  const api: any = {
    on: vi.fn(() => () => {}),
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
  return { api, store, writeFile };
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

describe('标书流式停顿的读次数（F3 / P1-10）', () => {
  async function openProject() {
    const { api, store } = makeApi();
    (window as any).sparkii = api;
    const view = render(surface([], false));
    // 首载：project.json + 整本章节（建立正文基线）。
    await screen.findByText('章节大纲');
    await waitFor(() => expect(store.has(PROJECT_FILE)).toBe(true));
    await waitFor(() => expect(document.body.textContent).toContain('商务响应正文'));
    api.workspaceRead.mockClear();
    return { api, store, ...view };
  }

  it('一次流式停顿只读 1 次 project.json + 1 次被写的那一章', async () => {
    const { api, store, rerender } = await openProject();

    // 智能体重写第 1 章正文（写盘 → 时间线里出现 write 条目 → 仍在流式中）。
    store.set('output/manuscript/01-投标函.md', '# 投标函\n\n投标函正文（重写）');
    rerender(surface([writeEntry('t1', 'output/manuscript/01-投标函.md')], true));

    // 尾沿 1.5s 后只有两次读：项目文件 + 被改的章节。
    await waitFor(() => expect(pathsOf(api)).toContain('output/manuscript/01-投标函.md'), { timeout: 4000 });
    const paths = pathsOf(api);
    expect(paths.filter((p) => p === PROJECT_FILE)).toHaveLength(1);
    expect(paths.filter((p) => p === 'output/manuscript/01-投标函.md')).toHaveLength(1);
    // 没被写的两章一次都不许读（这正是"整本读两遍"的浪费所在）。
    expect(paths).not.toContain('output/manuscript/02-技术方案.md');
    expect(paths).not.toContain('output/manuscript/03-商务响应.md');
    // 全文视图仍跟随磁盘：读到的就是新正文。
    expect(paths).toHaveLength(2);
    await waitFor(() => expect(document.body.textContent).toContain('投标函正文（重写）'));
  }, 15000);

  it('正文被改的章落「草稿」，未改的章状态不动', async () => {
    const { api, store, rerender } = await openProject();
    store.set('output/manuscript/01-投标函.md', '# 投标函\n\n投标函正文（重写）');
    rerender(surface([writeEntry('t1', 'output/manuscript/01-投标函.md')], true));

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

  it('回合结束（streaming=false）整本对账一次，兜住不带路径信号的写入', async () => {
    const { api, store, rerender } = await openProject();

    // 智能体用不带路径信号的条目改正文（例如 bash 写文件）：时间线里没有 path。
    store.set('output/manuscript/03-商务响应.md', '# 商务响应\n\n商务响应正文（bash 重写）');
    const entry = { kind: 'tool', id: 't9', toolName: 'bash', input: { command: 'echo > …' }, result: { ok: true } } as SessionEntry;
    rerender(surface([entry], false));

    await waitFor(() => {
      const saved = JSON.parse(String(store.get(PROJECT_FILE))) as ProjectFile;
      expect(saved.chapters[2].status).toBe('draft');
    }, { timeout: 4000 });
    expect(pathsOf(api)).toContain('output/manuscript/03-商务响应.md');
  }, 15000);
});
