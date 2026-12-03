/**
 * 标书写作智能体 — 体验打磨回归用例（plan v3.1 之外的真实使用者路径）。
 *
 * 每个用例钉住一个"表面调通了但体验是坏的"现象：
 *  P1 未保存改动静默丢失（切会话/切章/导出）
 *  P2 空白区点击编辑错章、对话记录暴露 UUID、缺加载态、只读态重复保存、向导无校验
 *  P2/P3 与 DESIGN.md 的一致性（token、字号刻度、暗色主题、窄屏）
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';
import BidWritingSurface from '../agents/bid-writing/surface/index.js';
import type { AgentSession } from '../src/surface/contract.js';
import type { ProjectFile } from '../agents/bid-writing/surface/project-store.js';

afterEach(() => {
  cleanup();
  delete (window as any).sparkii;
  localStorage.clear();
});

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
  'output/manuscript/03-技术方案.md': '方案正文',
  'output/manuscript/03-01-总体架构.md': '架构正文',
};

function makeApi(opts: { project?: ProjectFile | null; sessions?: unknown[]; files?: Record<string, string> } = {}) {
  const project = opts.project === undefined ? projectFixture() : opts.project;
  const store = new Map<string, string>(Object.entries(opts.files ?? MANUSCRIPT));
  return {
    on: vi.fn(() => () => {}),
    listChatSessions: vi.fn().mockResolvedValue(opts.sessions ?? []),
    workspaceRead: vi.fn(async ({ path }: { path: string }) => {
      if (store.has(path)) return { ok: true, op: 'read', path, content: store.get(path) };
      if (path === 'project.json') {
        return project ? { ok: true, op: 'read', path, content: JSON.stringify(project) } : { ok: false, code: 'INVALID', reason: 'none' };
      }
      return { ok: false, code: 'INVALID', reason: 'none' };
    }),
    workspaceWrite: vi.fn(async ({ path, content }: { path: string; content: string }) => {
      store.set(path, content);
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
    store,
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

function emptySession(): AgentSession {
  return { entries: [], streaming: false, meta: {} };
}

function renderSurface(api: any, sessionId: string | null, title = '智慧园区投标文件') {
  return render(
    <BidWritingSurface
      agent={{ id: 'bid-writing', name: '标书写作智能体', surfaceType: 'custom' } as any}
      sessionId={sessionId}
      mode="live"
      session={emptySession()}
      actions={actions as any}
      title={title}
    />,
  );
}

async function openWorkbench(api: any, sessionId = 's1') {
  renderSurface(api, sessionId);
  await screen.findByText('章节大纲');
}

async function enterChapterEdit(chapterId: string) {
  const anchor = await waitFor(() => {
    const node = document.querySelector(`[data-chapter-id="${chapterId}"]`) as HTMLElement | null;
    if (!node) throw new Error(`no block for chapter ${chapterId}`);
    return node;
  });
  await act(async () => { fireEvent.click(anchor); });
  return screen.getByPlaceholderText('在此撰写章节正文…') as HTMLTextAreaElement;
}

describe('bid-writing polish — P1 未保存改动', () => {
  it('keeps unsaved edits when another conversation is opened, and marks the chapter as unsaved', async () => {
    const api = makeApi();
    (window as any).sparkii = api;
    const { rerender } = renderSurface(api, 's1');
    await screen.findByText('章节大纲');
    const editor = await enterChapterEdit('1');
    fireEvent.change(editor, { target: { value: '我改了很多字' } });

    // 用户在左栏「对话记录」里点了另一条会话（同项目工作区）。
    rerender(
      <BidWritingSurface
        agent={{ id: 'bid-writing', name: '标书写作智能体', surfaceType: 'custom' } as any}
        sessionId="s2"
        mode="live"
        session={emptySession()}
        actions={actions as any}
        title="智慧园区投标文件"
      />,
    );
    await act(async () => { await Promise.resolve(); });

    // 磁盘不能被隐式写入（保存必须是用户动作）。
    expect(api.store.get('output/manuscript/01-投标函.md')).toBe('投标函正文');
    // 编辑器回到只读，并明确告知改动已暂存，而不是静默消失。
    expect(screen.queryByPlaceholderText('在此撰写章节正文…')).toBeNull();
    expect(await screen.findByText(/已暂存/)).toBeTruthy();
    // 章节树上有未保存标记。
    expect(document.querySelector('[data-testid="chapter-1"] .bw-outline-dirty')).toBeTruthy();

    // 重新打开该章 → 草稿回来，可以继续写。
    const again = await enterChapterEdit('1');
    expect(again.value).toBe('我改了很多字');
  });

  it('restores the draft after switching chapters from the outline', async () => {
    const api = makeApi();
    (window as any).sparkii = api;
    await openWorkbench(api);
    const editor = await enterChapterEdit('1');
    fireEvent.change(editor, { target: { value: '第一版草稿' } });

    fireEvent.click(screen.getByTestId('chapter-3'));
    await act(async () => { await Promise.resolve(); });
    // 只读全文不渲染草稿（磁盘真值与导出保持一致），但大纲给出未保存提示。
    expect(document.querySelector('[data-testid="chapter-1"] .bw-outline-dirty')).toBeTruthy();

    const back = await enterChapterEdit('1');
    expect(back.value).toBe('第一版草稿');
    // 再保存后标记消失。
    await act(async () => { fireEvent.click(screen.getByLabelText('保存并返回渲染态')); });
    await waitFor(() => expect(document.querySelector('[data-testid="chapter-1"] .bw-outline-dirty')).toBeNull());
    expect(api.store.get('output/manuscript/01-投标函.md')).toBe('第一版草稿');
  });

  it('does not resurrect a draft whose base text was rewritten by the agent', async () => {
    const api = makeApi();
    (window as any).sparkii = api;
    await openWorkbench(api);
    const editor = await enterChapterEdit('1');
    fireEvent.change(editor, { target: { value: '我改了很多字' } });
    // 离开编辑态（回到全文只读），草稿仍在。
    fireEvent.click(screen.getByTestId('chapter-3'));
    await act(async () => { await Promise.resolve(); });
    // 智能体在后台重写了这一章（磁盘内容已经变了）。
    api.store.set('output/manuscript/01-投标函.md', '智能体重写后的正文');

    const again = await enterChapterEdit('1');
    await waitFor(() => expect(again.value).toBe('智能体重写后的正文'));
    expect(document.querySelector('[data-testid="chapter-1"] .bw-outline-dirty')).toBeNull();
  });

  it('restores a parked draft after an app restart (same chapter file)', async () => {
    const api = makeApi();
    (window as any).sparkii = api;
    // 模拟重启前未保存的章节正文（与磁盘原文同源）。
    localStorage.setItem('bw:draft:bid-1:1', JSON.stringify({
      chapterId: '1', text: '重启前写的正文', baseText: '投标函正文', savedAt: Date.now(),
    }));
    await openWorkbench(api);
    // 全文只读始终展示磁盘真值（与导出/编译一致）。
    await waitFor(() => expect(document.body.textContent).toContain('投标函正文'));
    // 大纲告诉用户这一章还有未保存内容。
    await waitFor(() => expect(document.querySelector('[data-testid="chapter-1"] .bw-outline-dirty')).toBeTruthy());
    const editor = await enterChapterEdit('1');
    expect(editor.value).toBe('重启前写的正文');
    expect(screen.getByText('未保存')).toBeTruthy();
    // 没保存之前不得隐式落盘。
    expect(api.store.get('output/manuscript/01-投标函.md')).toBe('投标函正文');
  });

  it('refuses to export while a chapter has unsaved edits', async () => {
    const api = makeApi();
    (window as any).sparkii = api;
    await openWorkbench(api);
    const editor = await enterChapterEdit('1');
    fireEvent.change(editor, { target: { value: '未保存的正文' } });
    await act(async () => { fireEvent.click(screen.getByText('导出 Word')); });
    expect(api.compileDocx).not.toHaveBeenCalled();
    expect(document.querySelector('.bw-status')?.textContent).toMatch(/保存/);
  });

  it('正文里漏出 pending: 时导出被拦住（错的语法不该交出去）', async () => {
    const api = makeApi({
      files: { ...MANUSCRIPT, 'output/manuscript/03-技术方案.md': '方案正文。\n\n验收记录见 pending:节能验收截图。' },
    });
    (window as any).sparkii = api;
    await openWorkbench(api);
    await act(async () => { fireEvent.click(screen.getByText('导出 Word')); });
    // 拦住：不编译、不出「已导出」横幅，只给一条能定位的拦住原因。
    expect(api.compileDocx).not.toHaveBeenCalled();
    const blocked = await screen.findByTestId('export-blocked');
    expect(blocked.className).toContain('bw-export-blocked');
    expect(blocked.textContent).toContain('残留占位语法');
    expect(blocked.textContent).toContain('技术方案');
  });
});

describe('bid-writing polish — P2 交互与信息', () => {
  it('blank-area clicks edit the focused chapter, not the first chapter', async () => {
    const api = makeApi();
    (window as any).sparkii = api;
    await openWorkbench(api);
    await waitFor(() => expect(document.querySelector('[data-anchor="3::blk-1"]')).toBeTruthy());
    fireEvent.click(screen.getByTestId('chapter-3'));
    await act(async () => { await Promise.resolve(); });

    // 点击正文空白区（不是某个块）：应该继续编辑"技术方案"，而不是跳回第一章。
    await act(async () => { fireEvent.click(document.querySelector('.bw-wysiwyg-body') as HTMLElement); });
    const editor = screen.getByPlaceholderText('在此撰写章节正文…') as HTMLTextAreaElement;
    expect(editor.value).toBe('方案正文');
    expect(screen.getByTestId('chapter-3').className).toContain('active');
  });

  it('labels conversations by title and hides internal session ids', async () => {
    const api = makeApi({
      sessions: [
        { id: 's-9f1c2d3e-uuid', workspacePath: projectFixture().workspacePath, updatedAt: 1_700_000_000_000, title: '投标函改稿讨论' },
        { id: 's-8a7b6c5d-uuid', workspacePath: projectFixture().workspacePath, updatedAt: 1_700_000_100_000, empty: true },
      ],
    });
    (window as any).sparkii = api;
    await openWorkbench(api);
    await waitFor(() => expect(screen.getByText('投标函改稿讨论')).toBeTruthy());
    // 没有会话级标题的会话用平台的「新会话 · 相对时间」；项目名只说“哪个项目”，
    // 不能当“哪一条对话”的标题（同项目多条对话会长得一模一样）。
    const names = Array.from(document.querySelectorAll('.bw-conv-name')).map((n) => n.textContent ?? '');
    expect(names).toEqual(expect.arrayContaining(['投标函改稿讨论']));
    expect(names.some((name) => name.startsWith('新会话'))).toBe(true);
    expect(names).not.toContain('智慧园区投标文件');
    // 内部 id 不得出现在界面文案里。
    expect(document.querySelector('.bw-conv-list')?.textContent ?? '').not.toMatch(/s-9f1c2d3e|s-8a7b6c5d|未命名/);
  });

  it('shows a loading state instead of a premature empty state', async () => {
    const api = makeApi();
    let resolveSessions: (rows: unknown[]) => void = () => {};
    api.listChatSessions = vi.fn(() => new Promise((resolve) => { resolveSessions = resolve; }));
    (window as any).sparkii = api;
    renderSurface(api, null);
    expect(screen.getByText('正在读取项目…')).toBeTruthy();
    expect(screen.queryByText(/还没有项目/)).toBeNull();
    await act(async () => { resolveSessions([]); });
    expect(await screen.findByText(/还没有项目/)).toBeTruthy();
  });

  it('offers a single save affordance and hides chapter actions in the read-only view', async () => {
    const api = makeApi();
    (window as any).sparkii = api;
    await openWorkbench(api);
    await waitFor(() => expect(document.querySelector('[data-anchor="1::blk-1"]')).toBeTruthy());
    // 只读全文态：没有"保存"、没有"从对话生成图表"（否则会写进看不见的当前章）。
    expect(screen.queryByText('保存并返回')).toBeNull();
    expect(screen.queryByText('从对话生成图表')).toBeNull();

    const editor = await enterChapterEdit('1');
    fireEvent.change(editor, { target: { value: '改了' } });
    expect(screen.getByText('保存并返回')).toBeTruthy();
    expect(screen.getByText('从对话生成图表')).toBeTruthy();
    // 未保存状态可见。
    expect(screen.getByText('未保存')).toBeTruthy();
  });

  it('requires a project name before the wizard leaves step 1', async () => {
    const api = makeApi();
    (window as any).sparkii = api;
    renderSurface(api, null);
    fireEvent.click(await screen.findByText('＋ 新建项目'));
    fireEvent.click(screen.getByText('下一步'));
    // 仍停在第 1 步，并就地给出错误，而不是把提示塞到底部状态栏。
    expect(screen.getByPlaceholderText('如：智慧园区智能化项目 · 投标文件')).toBeTruthy();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/项目名称/);
    expect(api.createSession).not.toHaveBeenCalled();
  });

  it('marks save failures with an error tone instead of the neutral status look', async () => {
    const api = makeApi();
    api.workspaceWrite = vi.fn(async ({ path }: { path: string }) => (
      path.includes('manuscript')
        ? { ok: false, code: 'DENIED', reason: 'blocked' }
        : { ok: true, op: 'write', path }
    ));
    (window as any).sparkii = api;
    await openWorkbench(api);
    const editor = await enterChapterEdit('1');
    fireEvent.change(editor, { target: { value: '改了' } });
    await act(async () => { fireEvent.click(screen.getByLabelText('保存并返回渲染态')); });
    const status = await waitFor(() => {
      const node = document.querySelector('.bw-status.bw-status-error');
      if (!node) throw new Error('no error tone');
      return node;
    });
    expect(status.textContent).toMatch(/保存失败/);
  });

  it('keeps UI copy free of engineer jargon and straight quotes', () => {
    const source = readFileSync(join(__dirname, '..', 'agents', 'bid-writing', 'surface', 'index.tsx'), 'utf8');
    // 面向用户的文案里不再出现英文直引号包裹的中文按钮名。
    expect(source).not.toMatch(/点"[^"]*"开始/);
    // 内部实现术语不外露（后端 / 边界错误原话 / 工具名）。
    expect(source).not.toContain('后端动态返回');
    expect(source).not.toContain('工作区边界或 IO 错误');
    expect(source).not.toContain('会话内文档工具');
  });
});
