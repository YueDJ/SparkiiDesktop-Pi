/**
 * 保存章节的两种结果（P1-17 / S1）。
 *
 * 真机问题：`snapshot()` 返回 null（版本快照没写成）时保存回调把结果丢掉，
 * 只要 `writeChapter` 成功就显示「已保存并生成版本快照」——用户在版本列表里
 * 找不到那一版，却被告知已经生成了。
 *
 * 产品口径：正文照常保存（不 fail-closed 丢用户的字），但文案必须说真话，
 * 并给一个真的能补做的重试入口。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';
import BidWritingSurface from '../agents/bid-writing/surface/index.js';
import type { AgentSession } from '../src/surface/contract.js';
import type { ProjectFile } from '../agents/bid-writing/surface/project-store.js';

afterEach(() => {
  cleanup();
  delete (window as any).sparkii;
  localStorage.clear();
});

const MANUSCRIPT = 'output/manuscript/01-投标函.md';
const ORIGINAL = '# 投标函\n\n原稿正文';
const EDITED = '# 投标函\n\n保存后的正文';

const ACTIONS = {
  newSession: vi.fn(),
  openSession: vi.fn(),
  startWorkflow: vi.fn(),
  review: vi.fn(),
  requestExport: vi.fn(),
  chooseDocument: vi.fn().mockResolvedValue({}),
  readDocumentBytes: vi.fn().mockResolvedValue({ error: 'denied' }),
};

function project(): ProjectFile {
  return {
    id: 'bid-1',
    name: '智慧园区投标文件',
    status: 'drafting',
    workspacePath: 'C:/docs/Sparkii/workspaces/bid-writing/glow-fox-k7m',
    knowledgeBases: [],
    chapters: [{ id: '1', title: '投标函', file: '01-投标函.md', status: 'draft' }],
    progress: { done: 0, total: 1 },
    version: 1,
    createdAt: 1,
    updatedAt: 2,
  };
}

function makeApi() {
  const p = project();
  const store = new Map<string, string>([[MANUSCRIPT, ORIGINAL]]);
  // 快照写盘是否失败：只让 output/versions/** 失败，正文写盘照旧成功。
  const fail: { snapshot: boolean } = { snapshot: false };
  const api: any = {
    on: vi.fn(() => () => {}),
    listChatSessions: vi.fn().mockResolvedValue([{ id: 's1', workspacePath: p.workspacePath, updatedAt: 10 }]),
    workspaceRead: vi.fn(async ({ path }: { path: string }) => (
      store.has(path)
        ? { ok: true, op: 'read', path, content: store.get(path) }
        : path === 'project.json'
          ? { ok: true, op: 'read', path, content: JSON.stringify(p) }
          : { ok: false, code: 'INVALID', reason: 'none' }
    )),
    workspaceWrite: vi.fn(async ({ path, content }: { path: string; content: string }) => {
      if (path.startsWith('output/versions/') && fail.snapshot) {
        return { ok: false, code: 'DENIED', reason: 'disk full (simulated)' };
      }
      store.set(path, content);
      return { ok: true, op: 'write', path };
    }),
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
  return { api, store, fail };
}

function renderSurface(api: any) {
  (window as any).sparkii = api;
  return render(
    <BidWritingSurface
      agent={{ id: 'bid-writing', name: '标书写作智能体', surfaceType: 'custom' } as any}
      sessionId="s1"
      mode="live"
      session={{ entries: [], streaming: false, meta: {} } as AgentSession}
      actions={ACTIONS as any}
      title="智慧园区投标文件"
    />,
  );
}

async function editAndSave(text: string) {
  await screen.findByText('章节大纲');
  await act(async () => { fireEvent.click(document.querySelector('.bw-wysiwyg-body') as HTMLElement); });
  const editor = await screen.findByPlaceholderText('在此撰写章节正文…') as HTMLTextAreaElement;
  fireEvent.change(editor, { target: { value: text } });
  await act(async () => { fireEvent.click(screen.getByLabelText('保存并返回渲染态')); });
}

function versionCount(store: Map<string, string>): number {
  const raw = store.get('output/versions/index.json');
  if (!raw) return 0;
  const parsed = JSON.parse(raw) as unknown[];
  return Array.isArray(parsed) ? parsed.length : 0;
}

describe('保存章节 · 正文与版本快照分别记账（S1 / P1-17）', () => {
  it('快照失败：正文照样落盘，文案明说快照失败并给重试入口，不说「已生成版本快照」', async () => {
    const { api, store, fail } = makeApi();
    fail.snapshot = true;
    renderSurface(api);
    await editAndSave(EDITED);

    // ① 用户的字绝不丢：正文写进工作区。
    expect(store.get(MANUSCRIPT)).toBe(EDITED);
    expect(api.workspaceWrite.mock.calls.some((c: any[]) => c[0].path === MANUSCRIPT)).toBe(true);

    // ② 文案不许谎称快照已生成，并出现真的重试入口。
    expect(await screen.findByText(/已保存正文，版本快照失败（可重试）/)).toBeTruthy();
    expect(screen.queryByText('已保存并生成版本快照')).toBeNull();
    expect(screen.getByTestId('snapshot-retry')).toBeTruthy();
    expect(versionCount(store)).toBe(0);
  });

  it('重试快照成功后版本索引多一版，重试入口消失', async () => {
    const { api, store, fail } = makeApi();
    fail.snapshot = true;
    renderSurface(api);
    await editAndSave(EDITED);
    const before = versionCount(store);
    expect(before).toBe(0);

    // 磁盘恢复可写后点「重试版本快照」：归档的是被覆盖前的那份内容。
    fail.snapshot = false;
    await act(async () => { fireEvent.click(screen.getByTestId('snapshot-retry')); });

    await waitFor(() => expect(versionCount(store)).toBe(before + 1));
    expect(JSON.parse(store.get('output/versions/index.json') as string)[0].note).toContain('编辑前');
    expect(store.get(`output/versions/v1/01-投标函.md`)).toBe(ORIGINAL);
    expect(screen.queryByTestId('snapshot-retry')).toBeNull();
    expect(await screen.findByText(/已补生成版本快照 v1/)).toBeTruthy();
  });

  it('快照成功：成功文案保持不变（「已保存并生成版本快照」），没有重试入口', async () => {
    const { api, store } = makeApi();
    renderSurface(api);
    await editAndSave(EDITED);

    expect(store.get(MANUSCRIPT)).toBe(EDITED);
    expect(await screen.findByText('已保存并生成版本快照')).toBeTruthy();
    expect(versionCount(store)).toBe(1);
    expect(screen.queryByTestId('snapshot-retry')).toBeNull();
  });
});
