import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { render, screen, fireEvent, waitFor, cleanup, act, within } from '@testing-library/react';
import BidWritingSurface from '../agents/bid-writing/surface/index.js';
import { placeholderOf } from '../agents/bid-writing/surface/title.js';
import type { AgentSession } from '../src/surface/contract.js';
import type { ProjectFile } from '../agents/bid-writing/surface/project-store.js';
import { importTenderHandoff, readTenderHandoff } from '../shared/bid-project/tender-handoff.js';
import { snapshotFromTender } from '../shared/bid-project/project-store.js';

afterEach(() => {
  cleanup();
  delete (window as any).sparkii;
});

function projectFixture(over: Partial<ProjectFile> = {}): ProjectFile {
  return {
    id: 'bid-1',
    name: '智慧园区投标文件',
    status: 'drafting',
    workspacePath: 'C:/docs/Sparkii/workspaces/bid-writing/glow-fox-k7m',
    knowledgeBases: [],
    chapters: [
      { id: '1', title: '投标函', file: '01-投标函.md', status: 'todo' },
      { id: '3', title: '技术方案', file: '03-技术方案.md', status: 'todo' },
    ],
    progress: { done: 0, total: 2 },
    version: 1,
    createdAt: 1,
    updatedAt: 2,
    ...over,
  };
}

/** 要求清单：一条挂在章节 3（技术方案）上，用来验“点命中章节跳正文”。 */
const REQUIREMENTS_JSON = JSON.stringify({
  version: 1,
  source: { file: 'input/招标文件.md', importedAt: 1796123456789 },
  items: [{
    id: 'R-001',
    kind: 'scoring',
    text: '技术方案针对性：优 5-8 分、良 3-5 分',
    quote: '评分办法 技术部分 第 3 项',
    points: 8,
    mandatory: false,
    chapterId: '3',
    owner: '',
    status: 'uncovered',
    evidence: '',
    note: '',
  }],
});

function makeApi(opts: { project?: ProjectFile | null; sessions?: unknown[]; files?: Record<string, string>; workspacePath?: string } = {}) {
  const project = opts.project === undefined ? projectFixture() : opts.project;
  const sessions = opts.sessions ?? [];
  const store = new Map<string, string>(Object.entries(opts.files ?? {}));
  const api: any = {
    on: vi.fn(() => () => {}),
    listChatSessions: vi.fn().mockResolvedValue(sessions),
    allocateAutoWorkspace: vi.fn().mockResolvedValue({ workspacePath: 'C:/docs/Sparkii/workspaces/bid-writing/new-proj-1' }),
    createSession: vi.fn().mockResolvedValue({ ok: true, sessionId: 'new-session-1', workspacePath: 'C:/docs/Sparkii/workspaces/bid-writing/new-proj-1' }),
    promptSession: vi.fn().mockResolvedValue({ ok: true, sessionId: 'new-session-1' }),
    workspaceRead: vi.fn(async ({ path }: { path: string }) => {
      if (store.has(path)) return { ok: true, op: 'read', path, content: store.get(path) };
      if (path === 'project.json') {
        return project ? { ok: true, op: 'read', path, content: JSON.stringify(project) } : { ok: false, code: 'INVALID', reason: 'none' };
      }
      return { ok: false, code: 'INVALID', reason: 'none' };
    }),
    workspaceReadBytes: vi.fn(async ({ path }: { path: string }) => {
      const stored = store.get(`${path}#bytes`);
      return stored
        ? { ok: true, op: 'readBytes', path, bytesBase64: stored }
        : { ok: false, code: 'INVALID', reason: 'none' };
    }),
    workspaceWrite: vi.fn(async ({ path, content }: { path: string; content: string }) => {
      store.set(path, content);
      return { ok: true, op: 'write', path };
    }),
    workspaceWriteBytes: vi.fn(async ({ path, bytesBase64 }: { path: string; bytesBase64?: string }) => {
      store.set(path, bytesBase64 ?? '');
      return { ok: true, op: 'writeBytes', path };
    }),
    workspaceList: vi.fn(async ({ path }: { path: string }) => {
      const defaults = path === '.' || path === ''
        ? ['input', 'output', 'project.json', 'requirements.md']
        : path === 'input'
          ? ['招标文件.txt', '评分办法.pdf']
          : path === 'output'
            ? ['manuscript', 'figures', 'versions']
            : [];
      const prefix = path === '.' || path === '' ? '' : `${path}/`;
      const stored = [...store.keys()]
        .filter((key) => key.startsWith(prefix))
        .map((key) => key.slice(prefix.length).split('/')[0]);
      return { ok: true, op: 'list', path, entries: [...new Set([...defaults, ...stored])] };
    }),
    workspaceMkdir: vi.fn().mockResolvedValue({ ok: true, op: 'mkdir', path: '' }),
    workspaceDelete: vi.fn(async ({ path }: { path: string }) => {
      for (const key of [...store.keys()]) {
        if (key === path || key.startsWith(`${path}/`) || key === `${path}#bytes`) store.delete(key);
      }
      return { ok: true, op: 'delete', path };
    }),
    setChatTitle: vi.fn().mockResolvedValue({ ok: true }),
    listRagDatasets: vi.fn().mockResolvedValue({ ok: true, datasets: [] }),
    setSessionKnowledge: vi.fn().mockResolvedValue({ ok: true }),
    relocateWorkspace: vi.fn(async (_sid: string, newPath: string) => ({ ok: true, workspacePath: newPath })),
    chooseWorkspace: vi.fn().mockResolvedValue({ path: 'C:/docs/Sparkii/workspaces/bid-writing/new-location' }),
    openWorkspace: vi.fn().mockResolvedValue({ ok: true }),
    on: vi.fn(() => () => {}),
    chooseDocument: vi.fn().mockResolvedValue({}),
    readDocumentBytes: vi.fn().mockResolvedValue({ error: 'denied' }),
    parseDocumentPreview: vi.fn().mockResolvedValue({ ok: false, error: '无法解析该文件' }),
    // StandardChatSurface（右栏复用的平台聊天区）所需的最小 API 面。
    getChatState: vi.fn().mockResolvedValue({ steering: [], followUp: [] }),
    getChatSession: vi.fn().mockResolvedValue(null),
    getModelOptions: vi.fn().mockResolvedValue({ defaultModel: 'deepseek-v4-flash', models: ['deepseek-v4-flash'], provider: 'deepseek' }),
    getSettings: vi.fn().mockResolvedValue({}),
    listAgentSkills: vi.fn().mockResolvedValue({ skills: [] }),
    listThinkingLevels: vi.fn().mockResolvedValue([]),
    setChatModel: vi.fn().mockResolvedValue({ ok: true }),
    setChatThinkingLevel: vi.fn().mockResolvedValue({ ok: true }),
    abortChat: vi.fn().mockResolvedValue({ ok: true, cleared: { steering: [], followUp: [] } }),
    queueMutate: vi.fn().mockResolvedValue({ ok: true }),
    getPathForFile: vi.fn((file: File) => (file as unknown as { path?: string }).path ?? ''),
  };
  api.projectImportFromHandoff = vi.fn(async ({ sessionId }: { sessionId: string }) => {
    const workspacePath = opts.workspacePath ?? 'C:/docs/Sparkii/workspaces/bid-writing/glow-fox-k7m';
    const found = await readTenderHandoff({ api, workspacePath }, sessionId);
    if (!found) return { ok: false, code: 'NO_HANDOFF', message: '没有可导入的招标交接单', retryable: false };
    const tender = found.handoff.promptContext.tender as unknown as Record<string, unknown>;
    const snapshot = snapshotFromTender(tender, 1700000000000);
    const imported = await importTenderHandoff(
      { api, sessionId, workspacePath, dir: found.dir, handoff: found.handoff },
      { accountId: 'user-A', ...(snapshot ? { snapshot } : {}) },
    );
    return { ok: true, projectId: imported.project.id, name: imported.project.name, savedCount: imported.saved.length, residue: imported.residue };
  });
  return api;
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

function renderSurface(
  api: ReturnType<typeof makeApi>,
  sessionId: string | null = null,
  session: AgentSession = emptySession(),
  title?: string,
) {
  return render(
    <BidWritingSurface
      agent={{ id: 'bid-writing', name: '标书写作智能体', surfaceType: 'custom' }}
      sessionId={sessionId}
      mode="live"
      session={session}
      actions={actions}
      title={title}
    />,
  );
}

describe('bid-writing surface (P1 skeleton)', () => {
  it('composer 工具栏不渲染审批方式下拉：标书写作固定工作区边界策略', async () => {
    const p = projectFixture();
    const api = makeApi({ sessions: [], project: p });
    (window as any).sparkii = api;
    // 320px 是最窄的对话列（拖动下限）：工具条不能再多一个会换行/溢出的下拉。
    localStorage.setItem('bw:chatWidth', '320');
    try {
      renderSurface(api, 's1');
      await screen.findByText('章节大纲');
      expect(document.querySelector('.bw-columns')?.getAttribute('style')).toContain('--bw-chat-width: 320px');
      // 用户不再选审批方式：下拉及其两个选项都不在页面上。
      expect(screen.queryByTestId('permission-mode-trigger')).toBeNull();
      expect(document.querySelector('.permission-mode-select')).toBeNull();
      expect(screen.queryByText('自动审查')).toBeNull();
      expect(screen.queryByText('每次都询问')).toBeNull();
      // 工具栏左侧只剩「上下文占用 + 上传」两个控件（不传 toolbarExtra 就没有外来控件）。
      const left = document.querySelector('.ui-composer-toolbar-left') as HTMLElement;
      expect(left).toBeTruthy();
      expect(left.children.length).toBe(2);
      expect(left.querySelector('.ui-composer-plus')).toBeTruthy();
      expect(document.querySelector('.ui-composer-toolbar-right')).toBeTruthy();
    } finally {
      localStorage.removeItem('bw:chatWidth');
    }
  });

  it('does not export a retired fixed permission-mode constant', async () => {
    const mod = await import('../agents/bid-writing/surface/index.js');
    expect('BID_PERMISSION_MODE' in mod).toBe(false);
  });

  it('renders the project list view with the new-project button', async () => {
    const api = makeApi({ sessions: [] });
    (window as any).sparkii = api;
    renderSurface(api);
    expect(await screen.findByText('我的标书项目')).toBeTruthy();
    expect(screen.getByText('＋ 新建项目')).toBeTruthy();
  });

  it('lists a project read from project.json by workspacePath grouping', async () => {
    const p = projectFixture();
    const api = makeApi({
      sessions: [{ id: 's1', workspacePath: p.workspacePath, updatedAt: 10 }],
      project: p,
    });
    (window as any).sparkii = api;
    renderSurface(api);
    expect(await screen.findByText(p.name)).toBeTruthy();
  });

  it('creates a project with an EMPTY session: no prompt is dispatched (P9)', async () => {
    const api = makeApi({ sessions: [], project: null });
    (window as any).sparkii = api;
    renderSurface(api);
    fireEvent.click(await screen.findByText('＋ 新建项目'));
    const input = screen.getByPlaceholderText('如：智慧园区智能化项目 · 投标文件') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '测试标书' } });
    await act(async () => { fireEvent.click(screen.getByText('创建')); });
    await waitFor(() => {
      expect(api.allocateAutoWorkspace).toHaveBeenCalledWith('bid-writing');
      expect(api.createSession).toHaveBeenCalledWith(
        expect.objectContaining({ profileId: 'bid-writing', workspacePath: 'C:/docs/Sparkii/workspaces/bid-writing/new-proj-1', workspaceKind: 'auto' }),
      );
      expect(actions.openSession).toHaveBeenCalledWith('new-session-1');
    });
    // Empty P9 sessions must still be discoverable and labelled by project name.
    expect(api.listChatSessions).toHaveBeenCalledWith('bid-writing', { includeEmpty: true });
    expect(api.setChatTitle).toHaveBeenCalledWith('new-session-1', '测试标书', 'agent');
    // The core regression guard: creating a project must NOT start writing.
    expect(api.promptSession).not.toHaveBeenCalled();
    // skeleton dirs + project.json (status=setup) + chapter files written
    expect(api.workspaceMkdir.mock.calls.length).toBeGreaterThanOrEqual(6);
    const projWrite = api.workspaceWrite.mock.calls.find((c: any[]) => c[0].path === 'project.json');
    expect(projWrite).toBeTruthy();
    expect(JSON.parse(projWrite[0].content).status).toBe('setup');
  });

  it('renders the three-column workbench when a session is bound', async () => {
    const p = projectFixture();
    const api = makeApi({ sessions: [], project: p });
    (window as any).sparkii = api;
    renderSurface(api, 's1');
    expect(await screen.findByText('章节大纲')).toBeTruthy();
    // 右栏对话区使用标书物理副本，标题来自会话。
    expect(document.querySelector('[data-testid="chat-title"]')).toBeTruthy();
    expect(screen.getByText('1 · 投标函')).toBeTruthy();
    // 编辑器无 tab：点击正文进入整章源码编辑。
    expect(screen.queryByText('查看源码')).toBeNull();
    await act(async () => { fireEvent.click(document.querySelector('.bw-wysiwyg-body') as HTMLElement); });
    expect(screen.getByPlaceholderText('在此撰写章节正文…')).toBeTruthy();
  });

  it('saves an edited chapter through the fenced workspace write', async () => {
    const p = projectFixture();
    const api = makeApi({ sessions: [], project: p });
    (window as any).sparkii = api;
    renderSurface(api, 's1');
    await screen.findByText('章节大纲');
    await act(async () => { fireEvent.click(document.querySelector('.bw-wysiwyg-body') as HTMLElement); });
    const editor = screen.getByPlaceholderText('在此撰写章节正文…') as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: '# 投标函\n\n正文内容' } });
    await act(async () => { fireEvent.click(screen.getByLabelText('保存并返回渲染态')); });
    expect(api.workspaceWrite.mock.calls.some((c: any[]) => c[0].path === 'output/manuscript/01-投标函.md')).toBe(true);
    expect(screen.queryByPlaceholderText('在此撰写章节正文…')).toBeNull();
  });

  it('builds a dotted chapter tree, lands on the chapter head, and edits the resolved chapter', async () => {
    const p = projectFixture({
      chapters: [
        { id: '1', title: '投标函', file: '01-投标函.md' },
        { id: '3', title: '技术方案', file: '03-技术方案.md' },
        { id: '3.1', title: '总体架构', file: '03-01-总体架构.md' },
        { id: '3.2', title: '接口设计', file: '03-02-接口设计.md' },
      ],
    });
    const api = makeApi({
      project: p,
      files: {
        'output/manuscript/01-投标函.md': '<!-- block:blk-1 -->\n投标函正文',
        'output/manuscript/03-技术方案.md': '',
        'output/manuscript/03-01-总体架构.md': '<!-- block:blk-3-1 -->\n架构正文',
        'output/manuscript/03-02-接口设计.md': '<!-- block:blk-3-2 -->\n接口正文',
      },
    });
    (window as any).sparkii = api;
    renderSurface(api, 's1');
    await screen.findByText('章节大纲');
    await waitFor(() => expect(document.querySelector('[data-anchor="3.1::blk-3-1"]')).toBeTruthy());

    fireEvent.click(screen.getByLabelText('收起章节 3'));
    expect(screen.queryByTestId('chapter-3.1')).toBeNull();
    fireEvent.click(screen.getByLabelText('展开章节 3'));
    expect(screen.getByTestId('chapter-3.1')).toBeTruthy();

    const head = document.querySelector('[data-chapter-head="3.2"]') as HTMLElement;
    const scrollIntoView = vi.fn();
    head.scrollIntoView = scrollIntoView;
    fireEvent.click(screen.getByTestId('chapter-3.2'));
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'start' });

    const anchor = document.querySelector('[data-anchor="3.2::blk-3-2"]') as HTMLElement;
    await act(async () => { fireEvent.click(anchor); });
    const editor = await screen.findByPlaceholderText('在此撰写章节正文…') as HTMLTextAreaElement;
    expect(editor.value).toContain('接口正文');
    expect(api.workspaceWrite.mock.calls.some((c: any[]) => String(c[0].content).includes('data-chapter-id'))).toBe(false);
  });

  it('starts a new conversation bound to the same fixed workspace (P5)', async () => {
    const p = projectFixture();
    const api = makeApi({ sessions: [], project: p });
    (window as any).sparkii = api;
    renderSurface(api, 's1');
    await screen.findByText('章节大纲');
    // 入口只有一个，而且在对话区头部右上角（不是左栏列表标题旁边）。
    const newConv = screen.getByLabelText('新建对话');
    expect(newConv.closest('.chat-surface-head')).toBeTruthy();
    expect(newConv.getAttribute('title')).toBe('新建对话');
    // 头部是 flex：详略档那层带 margin-left:auto，order 把＋排到它后面（最右）。
    // jsdom 不做布局，量不到像素，只能钉住这条排版规则本身。
    const css = readFileSync(join(process.cwd(), 'apps', 'desktop', 'agents', 'bid-writing', 'surface', 'styles.css'), 'utf8');
    expect(css).toMatch(/\.bw-conversation \.chat-surface-head \.bw-chat-new-conv \{ order: 9;/);
    // 左栏「对话记录」标题不再挂这个按钮。
    expect(document.querySelector('.bw-conv-title button')).toBeNull();
    await act(async () => { fireEvent.click(newConv); });
    expect(api.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: 'bid-writing', workspacePath: p.workspacePath, workspaceKind: 'auto' }),
    );
    // 建出来就要切过去：只建不切是用户看到的“点了没反应”。
    expect(actions.openSession).toHaveBeenCalledWith('new-session-1');
    // A new empty conversation must not dispatch a writing prompt.
    expect(api.promptSession).not.toHaveBeenCalled();
  });
});

describe('bid-writing surface — composer & degraded knowledge (runtime fix)', () => {
  it('sends composer text into the bound session with degraded knowledge opt-in', async () => {
    const api = makeApi({ sessions: [], project: projectFixture() });
    (window as any).sparkii = api;
    renderSurface(api, 's1');
    await screen.findByText('章节大纲');
    const input = screen.getByTestId('composer-input') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '帮我写完技术方案' } });
    await act(async () => { fireEvent.click(screen.getByTestId('composer-send')); });
    await waitFor(() => {
      expect(api.promptSession).toHaveBeenCalledWith(
        's1',
        '帮我写完技术方案',
        undefined,
        undefined,
        { allowDegradedKnowledge: true },
      );
    });
    // input clears only after a successful prompt
    expect((screen.getByTestId('composer-input') as HTMLTextAreaElement).value).toBe('');
  });

  it('surfaces the gateway error instead of silently failing when the session cannot be created', async () => {
    const api = makeApi({ sessions: [], project: null });
    api.createSession.mockResolvedValue({ ok: false, error: '知识库尚未就绪' });
    (window as any).sparkii = api;
    renderSurface(api);
    fireEvent.click(await screen.findByText('＋ 新建项目'));
    fireEvent.change(await screen.findByPlaceholderText('如：智慧园区智能化项目 · 投标文件'), { target: { value: '失败案例' } });
    await act(async () => { fireEvent.click(screen.getByText('创建')); });
    expect(await screen.findByText('知识库尚未就绪')).toBeTruthy();
    expect(actions.openSession).not.toHaveBeenCalledWith(undefined);
  });
});

describe('bid-writing surface — P9 setup phase (create ≠ write)', () => {
  it('shows the setup panel for a setup-status project and blocks prompts until confirmed', async () => {
    const api = makeApi({ sessions: [], project: projectFixture({ status: 'setup' }) });
    (window as any).sparkii = api;
    renderSurface(api, 's1');
    expect(await screen.findByText(/准备阶段 · 尚未开始写作/)).toBeTruthy();
    expect(screen.getByText(/确认信息，开始写作/)).toBeTruthy();
    // Composer is present but must not dispatch a prompt while in setup.
    const input = screen.getByTestId('composer-input') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '先写投标函' } });
    await act(async () => { fireEvent.click(screen.getByTestId('composer-send')); });
    expect(api.promptSession).not.toHaveBeenCalled();
  });

  it('confirming saves requirements, flips status to drafting, then dispatches the FIRST prompt', async () => {
    const api = makeApi({ sessions: [], project: projectFixture({ status: 'setup' }) });
    (window as any).sparkii = api;
    renderSurface(api, 's1');
    const reqBox = await screen.findByPlaceholderText(/重点突出技术方案/) as HTMLTextAreaElement;
    fireEvent.change(reqBox, { target: { value: '按评分办法组织技术方案' } });
    await act(async () => { fireEvent.click(screen.getByText(/确认信息，开始写作/)); });
    await waitFor(() => {
      // Requirements persisted into input/ before the prompt.
      expect(api.workspaceWrite.mock.calls.some((c: any[]) => c[0].path === 'input/requirements.md')).toBe(true);
      // project.json flipped to drafting.
      const projWrite = api.workspaceWrite.mock.calls.find((c: any[]) => c[0].path === 'project.json');
      expect(projWrite).toBeTruthy();
      expect(JSON.parse(projWrite[0].content).status).toBe('drafting');
      // The first and only prompt carries the confirmed requirements.
      expect(api.promptSession).toHaveBeenCalledTimes(1);
      expect(api.promptSession).toHaveBeenCalledWith(
        's1',
        expect.stringContaining('按评分办法组织技术方案'),
        undefined,
        undefined,
        { allowDegradedKnowledge: true },
      );
    });
    await waitFor(() => {
      expect(screen.queryByText(/准备阶段 · 尚未开始写作/)).toBeNull();
    });
  });

  it('first prompt lists actual input files and states no formal tender document when only manifest/source exist', async () => {
    const api = makeApi({ sessions: [], project: projectFixture({ status: 'setup' }) });
    api.workspaceList.mockImplementation(async ({ path }: { path: string }) => ({
      ok: true,
      op: 'list',
      path,
      entries: path === '.' || path === ''
        ? ['input', 'output', 'project.json']
        : path === 'input'
          ? ['manifest.md', '来源-招标雷达.md', '.index', '~$临时.docx']
          : [],
    }));
    (window as any).sparkii = api;
    renderSurface(api, 's1');
    await screen.findByText(/准备阶段 · 尚未开始写作/);
    await act(async () => { fireEvent.click(screen.getByText(/确认信息，开始写作/)); });
    await waitFor(() => expect(api.promptSession).toHaveBeenCalledTimes(1));
    const prompt = api.promptSession.mock.calls[0][1] as string;
    expect(prompt).toContain('- project.json');
    expect(prompt).toContain('- input/manifest.md');
    expect(prompt).toContain('- input/来源-招标雷达.md');
    expect(prompt).not.toContain('.index');
    expect(prompt).not.toContain('~$临时');
    expect(prompt).toContain('无正式招标文件');
    expect(prompt).toContain('待正式招标文件确认');
    expect(prompt).toContain('也没有补充需求文件 input/requirements.md');
    expect(prompt).not.toContain('- input/requirements.md');
    expect(prompt).not.toContain('- input/招标文件.md');
  });

  it('first prompt references the wizard-filled requirements.md when no formal attachment exists', async () => {
    const api = makeApi({ sessions: [], project: projectFixture({ status: 'setup' }) });
    api.workspaceList.mockImplementation(async ({ path }: { path: string }) => ({
      ok: true,
      op: 'list',
      path,
      entries: path === '.' || path === ''
        ? ['input', 'output', 'project.json']
        : path === 'input'
          ? ['manifest.md', '来源-招标雷达.md', 'requirements.md']
          : [],
    }));
    (window as any).sparkii = api;
    renderSurface(api, 's1');
    const reqBox = await screen.findByPlaceholderText(/重点突出技术方案/) as HTMLTextAreaElement;
    fireEvent.change(reqBox, { target: { value: '按评分办法组织技术方案' } });
    await act(async () => { fireEvent.click(screen.getByText(/确认信息，开始写作/)); });
    await waitFor(() => expect(api.promptSession).toHaveBeenCalledTimes(1));
    const prompt = api.promptSession.mock.calls[0][1] as string;
    expect(prompt).toContain('- input/requirements.md');
    expect(prompt).toContain('清单中存在准备阶段填写的补充需求 input/requirements.md：请阅读它');
    expect(prompt).toContain('按评分办法组织技术方案');
    expect(prompt).toContain('无正式招标文件');
    expect(prompt).not.toContain('也没有补充需求文件 input/requirements.md');
    expect(prompt).not.toContain('不得引用或读取不存在的 input/招标文件.md、input/requirements.md、input/补充需求.md');
  });

  it('first prompt lists actual originals and parsed .md when attachments exist', async () => {
    const api = makeApi({ sessions: [], project: projectFixture({ status: 'setup' }) });
    api.workspaceList.mockImplementation(async ({ path }: { path: string }) => ({
      ok: true,
      op: 'list',
      path,
      entries: path === '.' || path === ''
        ? ['input', 'output', 'project.json', '.sparkii']
        : path === 'input'
          ? ['manifest.md', '来源-招标雷达.md', '招标文件.pdf', '招标文件.pdf.md']
          : path === 'output/manuscript'
            ? ['01-投标函.md']
            : [],
    }));
    (window as any).sparkii = api;
    renderSurface(api, 's1');
    await screen.findByText(/准备阶段 · 尚未开始写作/);
    await act(async () => { fireEvent.click(screen.getByText(/确认信息，开始写作/)); });
    await waitFor(() => expect(api.promptSession).toHaveBeenCalledTimes(1));
    const prompt = api.promptSession.mock.calls[0][1] as string;
    expect(prompt).toContain('- input/招标文件.pdf');
    expect(prompt).toContain('- input/招标文件.pdf.md');
    expect(prompt).toContain('- output/manuscript/01-投标函.md');
    expect(prompt).toContain('当前不存在 input/requirements.md');
    expect(prompt).not.toContain('无正式招标文件');
    expect(prompt).not.toContain('.sparkii');
  });

  it('first prompt degrades to the fixed ls fallback when workspaceList fails without erroring', async () => {
    const api = makeApi({ sessions: [], project: projectFixture({ status: 'setup' }) });
    api.workspaceList.mockRejectedValue(new Error('workspace list unavailable'));
    (window as any).sparkii = api;
    renderSurface(api, 's1');
    await screen.findByText(/准备阶段 · 尚未开始写作/);
    await act(async () => { fireEvent.click(screen.getByText(/确认信息，开始写作/)); });
    await waitFor(() => expect(api.promptSession).toHaveBeenCalledTimes(1));
    const prompt = api.promptSession.mock.calls[0][1] as string;
    expect(prompt).toContain('发送前无清单，请先用 ls 查看 input/，不要猜文件名');
    expect(prompt).not.toContain('开始写作失败');
  });
});

describe('bid-writing surface — B2 two context lines (architect review)', () => {
  it('wizard walks 3 steps and persists selected knowledge bases into project.json', async () => {
    const api = makeApi({ sessions: [], project: null });
    api.listRagDatasets.mockResolvedValue({ ok: true, datasets: [{ id: 'ds-1', name: '公司制度库' }] });
    (window as any).sparkii = api;
    renderSurface(api);
    fireEvent.click(await screen.findByText('＋ 新建项目'));
    // step 1 — name
    fireEvent.change(await screen.findByPlaceholderText('如：智慧园区智能化项目 · 投标文件'), { target: { value: 'B2 标书' } });
    await act(async () => { fireEvent.click(screen.getByText('下一步')); });
    // step 2 — material (optional)
    expect(await screen.findByText(/项目私有资料/)).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByText('下一步')); });
    // step 3 — knowledge base picker
    expect(await screen.findByText('公司制度库')).toBeTruthy();
    const cb = screen.getByRole('checkbox');
    await act(async () => { fireEvent.click(cb); });
    await act(async () => { fireEvent.click(screen.getByText('创建')); });
    await waitFor(() => {
      const projWrite = api.workspaceWrite.mock.calls.find((c: any[]) => c[0].path === 'project.json');
      expect(projWrite).toBeTruthy();
      const saved = JSON.parse(projWrite[0].content);
      expect(saved.knowledgeBases).toEqual([{ datasetId: 'ds-1', name: '公司制度库' }]);
      expect(api.setSessionKnowledge).toHaveBeenCalledWith(
        'new-session-1',
        { mode: 'ids', datasetIds: ['ds-1'] },
      );
    });
  });

  it('uploads material into input/ and builds the T1 index', async () => {
    const api = makeApi({ sessions: [], project: null });
    api.chooseDocument.mockResolvedValue({ path: 'C:/docs/招标文件.txt' });
    api.readDocumentBytes.mockResolvedValue({
      kind: 'txt', fileName: '招标文件.txt', fileSize: 8,
      bytes: new TextEncoder().encode('评分办法与工期要求').buffer,
    });
    (window as any).sparkii = api;
    renderSurface(api);
    fireEvent.click(await screen.findByText('＋ 新建项目'));
    fireEvent.change(await screen.findByPlaceholderText('如：智慧园区智能化项目 · 投标文件'), { target: { value: '资料标书' } });
    await act(async () => { fireEvent.click(screen.getByText('下一步')); });
    await act(async () => { fireEvent.click(screen.getByText('＋ 添加资料')); });
    expect(await screen.findByText('招标文件.txt')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByText('创建')); });
    await waitFor(() => {
      // 原件以字节形式落盘（不再把占位字符串写成空文件）；mock 的 input/ 声称已有
      // 同名文件，所以可能被改成 _2 —— 只要写进 input/ 的招标文件即可。
      expect(api.workspaceWriteBytes.mock.calls.some((c: any[]) => /^input\/招标文件(_\d+)?\.txt$/.test(c[0].path))).toBe(true);
      expect(api.workspaceWrite.mock.calls.some((c: any[]) => c[0].path === 'input/manifest.md')).toBe(true);
      const index = api.workspaceWrite.mock.calls.find((c: any[]) => c[0].path === 'input/.index/chunks.json');
      expect(index).toBeTruthy();
      expect(index[0].content).toContain('评分办法与工期要求');
    });
  });

  it('renders source-attribution chips from REAL Live Pipeline entries (O3)', async () => {
    const api = makeApi({ sessions: [], project: projectFixture() });
    (window as any).sparkii = api;
    // Real shapes: tool events normalize to kind:'tool'; knowledge retrieval
    // also emits a customType:'knowledge_turn' row — no custom tool_execution_*.
    const session: AgentSession = {
      entries: [
        {
          kind: 'tool', id: 't1', toolName: 'knowledge.search',
          input: { datasetId: '公司制度库', query: '评分办法' },
          result: { snippet: '制度条款片段' },
        } as any,
        {
          kind: 'tool', id: 't2', toolName: 'document.read',
          input: { fileName: '招标文件.txt' },
          result: { text: '工期要求' },
        } as any,
      ],
      streaming: false,
      meta: {},
    };
    renderSurface(api, 's1', session);
    expect(await screen.findByTestId('bid-citations')).toBeTruthy();
    expect(await screen.findByText(/本轮引用/)).toBeTruthy();
    expect(await screen.findByText('知识库 · 公司制度库')).toBeTruthy();
    expect(await screen.findByText('资料 · 招标文件.txt')).toBeTruthy();
  });
});

describe('bid-writing surface — chat Markdown rendering', () => {
  it('renders assistant Markdown (GFM tables/lists/code) instead of literal syntax', async () => {
    const api = makeApi({ sessions: [], project: projectFixture() });
    (window as any).sparkii = api;
    const session: AgentSession = {
      entries: [{
        kind: 'message', id: 'a1', role: 'assistant',
        text: '## 方案\n\n- **重点**：工期 30 天\n- 报价见下表\n\n| 项 | 值 |\n| --- | --- |\n| 报价 | ¥100 |\n\n`KBD` 结束。',
      } as any],
      streaming: false,
      meta: {},
    };
    renderSurface(api, 's1', session);
    await screen.findByText('章节大纲');
    await waitFor(() => {
      const body = document.querySelector('.ui-chat-message-body');
      expect(body?.querySelector('h2')?.textContent).toBe('方案');
      expect(body?.querySelector('strong')?.textContent).toBe('重点');
      expect(body?.querySelector('ul')).toBeTruthy();
      expect(body?.querySelector('table')).toBeTruthy();
      expect(body?.querySelector('code')?.textContent).toBe('KBD');
    });
    expect(screen.queryByText(/\*\*重点\*\*/)).toBeNull();
  });
});

describe('bid-writing surface — P10 storage location (setup only)', () => {
  it('opens a right-side workspace drawer with the file tree (v2 design)', async () => {
    const api = makeApi({ sessions: [], project: projectFixture() });
    (window as any).sparkii = api;
    renderSurface(api, 's1');
    await screen.findByText('章节大纲');
    await act(async () => { fireEvent.click(screen.getByText('工作区')); });

    const drawer = document.querySelector('.bw-ws-drawer') as HTMLElement | null;
    expect(drawer).toBeTruthy();
    expect(drawer!.getAttribute('aria-label')).toBe('工作区抽屉');
    expect(document.querySelector('.bw-workbench')?.classList.contains('bw-drawer-open')).toBe(true);
    expect(within(drawer!).getByText('文件树 · 拖到文件夹或空白区')).toBeTruthy();
    await waitFor(() => expect(within(drawer!).getByText('project.json')).toBeTruthy());
    expect(within(drawer!).getByTitle('收起')).toBeTruthy();

    await act(async () => { fireEvent.click(within(drawer!).getByTitle('收起')); });
    expect(document.querySelector('.bw-ws-drawer')).toBeNull();
    // P1 rejects path:'' as INVALID — the root MUST be requested as '.'.
    expect(api.workspaceList).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', path: '.' }));
  });

  it('imports a real binary into input/ in drafting and refreshes manifest/index', async () => {
    const api = makeApi({ sessions: [], project: projectFixture({ status: 'drafting' }) });
    api.chooseDocument.mockResolvedValue({ path: 'C:/docs/招标图纸.pdf' });
    api.readDocumentBytes.mockResolvedValue({
      kind: 'pdf',
      fileName: '招标图纸.pdf',
      fileSize: 4,
      bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]).buffer,
    });
    (window as any).sparkii = api;
    renderSurface(api, 's1');
    await screen.findByText('章节大纲');
    await act(async () => { fireEvent.click(screen.getByText('工作区')); });
    await act(async () => { fireEvent.click(screen.getByText('＋ 导入文件')); });

    expect(api.chooseDocument).toHaveBeenCalledWith({
      extensions: ['pdf', 'docx', 'xlsx', 'txt', 'md', 'jpg', 'jpeg', 'png'],
    });
    await waitFor(() => expect(api.workspaceWriteBytes).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 's1',
        path: 'input/招标图纸.pdf',
        bytesBase64: 'JVBERg==',
      }),
    ));
    await waitFor(() => {
      const manifest = api.workspaceWrite.mock.calls.find((c: any[]) => c[0].path === 'input/manifest.md');
      expect(manifest).toBeTruthy();
      expect(manifest[0].content).toContain('- 招标图纸.pdf');
      const index = api.workspaceWrite.mock.calls.find((c: any[]) => c[0].path === 'input/.index/chunks.json');
      expect(index).toBeTruthy();
    });
  });

  it('parses an imported pdf through the document read channel and indexes the text (B1)', async () => {
    const api = makeApi({ sessions: [], project: projectFixture({ status: 'drafting' }) });
    api.chooseDocument.mockResolvedValue({ path: 'C:/docs/招标文件.pdf' });
    api.readDocumentBytes.mockResolvedValue({
      kind: 'pdf',
      fileName: '招标文件.pdf',
      fileSize: 4,
      bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]).buffer,
    });
    api.parseDocumentPreview.mockResolvedValue({ ok: true, text: '本项目工期 90 日历天，投标保证金 5 万元。', engine: 'native' });
    (window as any).sparkii = api;
    renderSurface(api, 's1');
    await screen.findByText('章节大纲');
    await act(async () => { fireEvent.click(screen.getByText('工作区')); });
    await act(async () => { fireEvent.click(screen.getByText('＋ 导入文件')); });

    // 解析走 IPC，参数是工作区内的绝对路径
    await waitFor(() => expect(api.parseDocumentPreview).toHaveBeenCalledWith(
      'C:/docs/Sparkii/workspaces/bid-writing/glow-fox-k7m/input/招标文件.pdf', 's1',
    ));
    // 正文落成 input/<原名>.md，并进索引
    await waitFor(() => {
      const derived = api.workspaceWrite.mock.calls.find((c: any[]) => c[0].path === 'input/招标文件.pdf.md');
      expect(derived).toBeTruthy();
      expect(derived[0].content).toContain('本项目工期 90 日历天');
    });
    const index = api.workspaceWrite.mock.calls.find((c: any[]) => c[0].path === 'input/.index/chunks.json');
    expect(index).toBeTruthy();
    expect(index[0].content).toContain('本项目工期 90 日历天');
  });

  it('资料检索 hits the tender clauses parsed at import time', async () => {
    const api = makeApi({ sessions: [], project: projectFixture({ status: 'drafting' }) });
    api.chooseDocument.mockResolvedValue({ path: 'C:/docs/招标文件.pdf' });
    api.readDocumentBytes.mockResolvedValue({
      kind: 'pdf',
      fileName: '招标文件.pdf',
      fileSize: 4,
      bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]).buffer,
    });
    api.parseDocumentPreview.mockResolvedValue({ ok: true, text: '本项目工期 90 日历天，投标保证金 5 万元。', engine: 'native' });
    (window as any).sparkii = api;
    renderSurface(api, 's1');
    await screen.findByText('章节大纲');
    await act(async () => { fireEvent.click(screen.getByText('工作区')); });
    await act(async () => { fireEvent.click(screen.getByText('＋ 导入文件')); });
    await waitFor(() => expect(api.workspaceWrite.mock.calls.some((c: any[]) => c[0].path === 'input/.index/chunks.json')).toBe(true));

    fireEvent.change(screen.getByPlaceholderText('搜索项目资料…'), { target: { value: '工期' } });
    await act(async () => { fireEvent.click(screen.getByText('搜索')); });
    await waitFor(() => {
      const hit = document.querySelector('.bw-hit');
      expect(hit?.textContent).toContain('input/招标文件.pdf.md');
      expect(hit?.textContent).toContain('工期 90 日历天');
    });
  });

  it('tells the user a scanned pdf has no text layer instead of failing silently', async () => {
    const api = makeApi({ sessions: [], project: projectFixture({ status: 'drafting' }) });
    api.chooseDocument.mockResolvedValue({ path: 'C:/docs/扫描件.pdf' });
    api.readDocumentBytes.mockResolvedValue({
      kind: 'pdf',
      fileName: '扫描件.pdf',
      fileSize: 4,
      bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]).buffer,
    });
    api.parseDocumentPreview.mockResolvedValue({ ok: true, text: '' });
    (window as any).sparkii = api;
    renderSurface(api, 's1');
    await screen.findByText('章节大纲');
    await act(async () => { fireEvent.click(screen.getByText('工作区')); });
    await act(async () => { fireEvent.click(screen.getByText('＋ 导入文件')); });

    await waitFor(() => expect(screen.getByText(/扫描件，没有文字层/)).toBeTruthy());
    // 原件保留，且没有生成空的 .md
    expect(api.workspaceWriteBytes).toHaveBeenCalledWith(
      expect.objectContaining({ path: 'input/扫描件.pdf' }),
    );
    expect(api.workspaceWrite.mock.calls.some((c: any[]) => c[0].path === 'input/扫描件.pdf.md')).toBe(false);
  });

  it('drops a file onto a folder row and writes it into that folder', async () => {
    const api = makeApi({ sessions: [], project: projectFixture() });
    (window as any).sparkii = api;
    renderSurface(api, 's1');
    await screen.findByText('章节大纲');
    await act(async () => { fireEvent.click(screen.getByText('工作区')); });
    const inputRow = screen.getByTitle('拖入文件到 input/');
    const file = {
      name: '拖入.txt',
      size: 4,
      arrayBuffer: async () => new Uint8Array([0x68, 0x69, 0x21, 0x21]).buffer,
    } as unknown as File;
    const dataTransfer = { files: [file], types: ['Files'] };
    await act(async () => {
      fireEvent.dragOver(inputRow, { dataTransfer });
      fireEvent.drop(inputRow, { dataTransfer });
    });
    await waitFor(() => expect(api.workspaceWriteBytes).toHaveBeenCalledWith(
      expect.objectContaining({ path: 'input/拖入.txt', bytesBase64: 'aGkhIQ==' }),
    ));
  });

  it('drops a file on the blank tree area into the workspace root', async () => {
    const api = makeApi({ sessions: [], project: projectFixture() });
    (window as any).sparkii = api;
    renderSurface(api, 's1');
    await screen.findByText('章节大纲');
    await act(async () => { fireEvent.click(screen.getByText('工作区')); });
    const body = document.querySelector('.bw-ws-drawer-body') as HTMLElement | null;
    expect(body).toBeTruthy();
    const file = {
      name: '根目录.txt',
      size: 4,
      arrayBuffer: async () => new Uint8Array([0x68, 0x69, 0x21, 0x21]).buffer,
    } as unknown as File;
    const dataTransfer = { files: [file], types: ['Files'] };
    await act(async () => {
      fireEvent.dragOver(body!, { dataTransfer });
      fireEvent.drop(body!, { dataTransfer });
    });
    await waitFor(() => expect(api.workspaceWriteBytes).toHaveBeenCalledWith(
      expect.objectContaining({ path: '根目录.txt', bytesBase64: 'aGkhIQ==' }),
    ));
    expect(api.workspaceWrite.mock.calls.some((c: any[]) => c[0].path === 'input/manifest.md')).toBe(false);
  });

  it('shows a text preview when a file row is selected', async () => {
    const api = makeApi({ sessions: [], project: projectFixture() });
    (window as any).sparkii = api;
    renderSurface(api, 's1');
    await screen.findByText('章节大纲');
    await act(async () => { fireEvent.click(screen.getByText('工作区')); });
    await waitFor(() => expect(screen.getByTitle('project.json')).toBeTruthy());
    await act(async () => { fireEvent.click(screen.getByTitle('project.json')); });
    await waitFor(() => {
      const preview = document.querySelector('.bw-ws-preview-text');
      expect(preview?.textContent).toContain('智慧园区投标文件');
    });
    expect(screen.getByText('预览')).toBeTruthy();
  });

  it('shows an image preview with a data URL', async () => {
    const api = makeApi({ sessions: [], project: projectFixture() });
    api.workspaceList.mockImplementation(async ({ path }: { path: string }) => ({
      ok: true,
      op: 'list',
      path,
      entries: path === 'input'
        ? ['截图.png']
        : path === '.' || path === '' ? ['input', 'output', 'project.json'] : [],
    }));
    api.workspaceReadBytes.mockResolvedValue({
      ok: true, op: 'readBytes', path: 'input/截图.png', bytesBase64: 'iVBORw0KGgo=',
    });
    (window as any).sparkii = api;
    renderSurface(api, 's1');
    await screen.findByText('章节大纲');
    await act(async () => { fireEvent.click(screen.getByText('工作区')); });
    await waitFor(() => expect(screen.getByTitle('input/截图.png')).toBeTruthy());
    await act(async () => { fireEvent.click(screen.getByTitle('input/截图.png')); });
    await waitFor(() => {
      const img = document.querySelector('.bw-ws-preview-image') as HTMLImageElement | null;
      expect(img?.getAttribute('src')).toBe('data:image/png;base64,iVBORw0KGgo=');
    });
  });

  it('shows the relocate entry in setup and hides it in drafting', async () => {
    const apiSetup = makeApi({ sessions: [], project: projectFixture({ status: 'setup' }) });
    (window as any).sparkii = apiSetup;
    renderSurface(apiSetup, 's1');
    await screen.findByText('章节大纲');
    await act(async () => { fireEvent.click(screen.getByText('工作区')); });
    expect(screen.getByText('更改存放位置')).toBeTruthy();

    cleanup();
    delete (window as any).sparkii;

    const apiDraft = makeApi({ sessions: [], project: projectFixture({ status: 'drafting' }) });
    (window as any).sparkii = apiDraft;
    renderSurface(apiDraft, 's1');
    await screen.findByText('章节大纲');
    await act(async () => { fireEvent.click(screen.getByText('工作区')); });
    expect(screen.queryByText('更改存放位置')).toBeNull();
    expect(screen.getByText('开始写作后存放位置锁定')).toBeTruthy();
  });

  it('relocates then writes project.json with the new path (order + guard)', async () => {
    const p = projectFixture({ status: 'setup' });
    const api = makeApi({ sessions: [], project: p });
    (window as any).sparkii = api;
    renderSurface(api, 's1');
    await screen.findByText('章节大纲');
    await act(async () => { fireEvent.click(screen.getByText('工作区')); });

    const order: string[] = [];
    (api.chooseWorkspace as any).mockImplementation(async () => { order.push('choose'); return { path: 'C:/new/ws' }; });
    (api.relocateWorkspace as any).mockImplementation(async () => { order.push('relocate'); return { ok: true, workspacePath: 'C:/new/ws' }; });

    await act(async () => { fireEvent.click(screen.getByText('更改存放位置')); });
    await waitFor(() => expect(api.relocateWorkspace).toHaveBeenCalledWith('s1', 'C:/new/ws'));
    // project.json written AFTER relocate, with the NEW path.
    const projWrite = api.workspaceWrite.mock.calls.find((c: any[]) => c[0].path === 'project.json');
    expect(projWrite).toBeTruthy();
    expect(JSON.parse(projWrite[0].content).workspacePath).toBe('C:/new/ws');
    expect(order).toEqual(['choose', 'relocate']);
  });

  it('guards against calling relocate when the project is drafting', async () => {
    const api = makeApi({ sessions: [], project: projectFixture({ status: 'drafting' }) });
    (window as any).sparkii = api;
    renderSurface(api, 's1');
    await screen.findByText('章节大纲');
    await act(async () => { fireEvent.click(screen.getByText('工作区')); });
    expect(screen.queryByText('更改存放位置')).toBeNull();
    expect(api.relocateWorkspace).not.toHaveBeenCalled();
  });
});

describe('bid-writing surface — WP3 knowledge binding (top bar, any phase)', () => {
  const datasets = [
    { id: 'kb-1', name: '公司制度库' },
    { id: 'kb-2', name: '历史标书库' },
    { id: 'kb-3', name: '行业规范库' },
  ];

  function kbApi(status: 'setup' | 'drafting' | 'exported' = 'drafting', bound: Array<{ datasetId: string; name: string }> = []) {
    const api = makeApi({ sessions: [], project: projectFixture({ status, knowledgeBases: bound }) });
    api.listRagDatasets.mockResolvedValue({ ok: true, datasets });
    return api;
  }

  it('restores the session binding from project.json on open (survives restart)', async () => {
    const api = kbApi('drafting', [{ datasetId: 'kb-1', name: '公司制度库' }, { datasetId: 'kb-2', name: '历史标书库' }]);
    (window as any).sparkii = api;
    renderSurface(api, 's1');
    await screen.findByText('章节大纲');
    await waitFor(() => expect(api.setSessionKnowledge).toHaveBeenCalledWith(
      's1', { mode: 'ids', datasetIds: ['kb-1', 'kb-2'] },
    ));
  });

  it('applies binding: setSessionKnowledge + writeProject.knowledgeBases + count', async () => {
    const api = kbApi('drafting');
    (window as any).sparkii = api;
    renderSurface(api, 's1');
    await screen.findByText('章节大纲');
    await waitFor(() => expect(api.listRagDatasets).toHaveBeenCalled());

    await act(async () => { fireEvent.click(screen.getByText(/知识库/)); });
    // Draft: select two datasets.
    const boxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
    await act(async () => { fireEvent.click(boxes[0]); });
    await act(async () => { fireEvent.click(boxes[1]); });
    await act(async () => { fireEvent.click(screen.getByText('应用绑定')); });

    await waitFor(() => expect(api.setSessionKnowledge).toHaveBeenCalledWith(
      's1', { mode: 'ids', datasetIds: ['kb-1', 'kb-2'] },
    ));
    const projWrite = api.workspaceWrite.mock.calls.find((c: any[]) => c[0].path === 'project.json');
    expect(projWrite).toBeTruthy();
    expect(JSON.parse(projWrite[0].content).knowledgeBases).toEqual([
      { datasetId: 'kb-1', name: '公司制度库' },
      { datasetId: 'kb-2', name: '历史标书库' },
    ]);
  });

  it('cancel rolls the draft back to the committed binding', async () => {
    const api = kbApi('drafting', [{ datasetId: 'kb-1', name: '公司制度库' }]);
    (window as any).sparkii = api;
    renderSurface(api, 's1');
    await screen.findByText('章节大纲');
    await waitFor(() => expect(api.listRagDatasets).toHaveBeenCalled());

    await act(async () => { fireEvent.click(screen.getByText(/知识库/)); });
    const boxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
    expect(boxes[0].checked).toBe(true); // committed from project.json
    await act(async () => { fireEvent.click(boxes[2]); }); // draft: add kb-3
    expect((screen.getAllByRole('checkbox') as HTMLInputElement[])[2].checked).toBe(true);
    await act(async () => { fireEvent.click(screen.getByText('取消')); });

    const commitsAfterCancel = api.setSessionKnowledge.mock.calls.length;
    await act(async () => { fireEvent.click(screen.getByText(/知识库/)); });
    const boxes2 = screen.getAllByRole('checkbox') as HTMLInputElement[];
    expect(boxes2[2].checked).toBe(false); // rolled back
    expect(api.setSessionKnowledge.mock.calls.length).toBe(commitsAfterCancel); // no apply on cancel
  });

  it('empty binding applies [] (clear), and no-connection shows downgrade copy', async () => {
    const api = kbApi('drafting', [{ datasetId: 'kb-1', name: '公司制度库' }]);
    (window as any).sparkii = api;
    renderSurface(api, 's1');
    await screen.findByText('章节大纲');
    await act(async () => { fireEvent.click(screen.getByText(/知识库/)); });
    const boxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
    await act(async () => { fireEvent.click(boxes[0]); }); // uncheck → empty
    await act(async () => { fireEvent.click(screen.getByText('应用绑定')); });
    await waitFor(() => expect(api.setSessionKnowledge).toHaveBeenCalledWith('s1', { mode: 'ids', datasetIds: [] }));

    cleanup();
    delete (window as any).sparkii;
    const down = makeApi({ sessions: [], project: projectFixture() });
    down.listRagDatasets.mockResolvedValue({ ok: false, error: 'no connection' });
    (window as any).sparkii = down;
    renderSurface(down, 's1');
    await screen.findByText('章节大纲');
    await act(async () => { fireEvent.click(screen.getByText(/知识库/)); });
    expect(await screen.findByText(/未检测到可用知识库连接/)).toBeTruthy();
  });

  it('keeps the top-bar entry editable after writing starts (drafting)', async () => {
    const api = kbApi('drafting');
    (window as any).sparkii = api;
    renderSurface(api, 's1');
    await screen.findByText('章节大纲');
    // Entry exists even though the setup panel is gone.
    expect(screen.getByText(/知识库/)).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByText(/知识库/)); });
    expect(screen.getByText('应用绑定')).toBeTruthy();
  });

  it('syncs binding to all sessions sharing the workspace (F8)', async () => {
    const p = projectFixture({ status: 'drafting' });
    const api = kbApi('drafting');
    const boundApi = api as any;
    boundApi.listChatSessions.mockResolvedValue([
      { id: 's1', workspacePath: p.workspacePath, updatedAt: 3 },
      { id: 's2', workspacePath: p.workspacePath, updatedAt: 2 },
    ]);
    (window as any).sparkii = api;
    renderSurface(api, 's1');
    await screen.findByText('章节大纲');
    await waitFor(() => expect(api.listRagDatasets).toHaveBeenCalled());
    await act(async () => { fireEvent.click(screen.getByText(/知识库/)); });
    const boxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
    await act(async () => { fireEvent.click(boxes[0]); });
    await act(async () => { fireEvent.click(screen.getByText('应用绑定')); });
    await waitFor(() => expect(api.setSessionKnowledge).toHaveBeenCalledWith('s2', { mode: 'ids', datasetIds: ['kb-1'] }));
  });
});

describe('bid-writing chat isolation', () => {
  it('uses forked chat components, never the platform chat surface', () => {
    const dir = join(process.cwd(), 'apps', 'desktop', 'agents', 'bid-writing', 'surface');
    const indexSrc = readFileSync(join(dir, 'index.tsx'), 'utf8');
    expect(indexSrc).not.toContain('src/surface/standard-chat.js');
    expect(indexSrc).toContain('./bid-chat.js');
    const fork = readFileSync(join(dir, 'standard-chat-bid.tsx'), 'utf8');
    expect(fork).toContain('FORKED 2026-11-23');
    const title = readFileSync(join(dir, 'title.ts'), 'utf8');
    expect(title).toContain('FORKED 2026-11-23');
    expect(placeholderOf('')).toBe('标书对话');
  });
});

describe('bid-writing 全文只读章首（chapter divider）', () => {
  /**
   * Real project shape: 5.1–5.10 all live in ONE file (05-建设方案.md) and each
   * chapter starts at its own `blockId`. The full text must render that file
   * once, with a recognisable head per chapter.
   */
  function sharedFileFixture() {
    return {
      chapters: [
        { id: '1', title: '投标函', file: '01-投标函.md' },
        { id: '2', title: '技术方案', file: '02-技术方案.md' },
        { id: '2.1', title: '总体架构', file: '02-技术方案.md', blockId: 'blk-2-1' },
        { id: '2.2', title: '接口设计', file: '02-技术方案.md', blockId: 'blk-2-2' },
      ],
      files: {
        'output/manuscript/01-投标函.md': '# 投标函\n\n投标函正文',
        'output/manuscript/02-技术方案.md':
          '<!-- block:blk-2-1 -->\n## 2.1 总体架构\n\n架构正文\n\n<!-- block:blk-2-2 -->\n## 2.2 接口设计\n\n接口正文',
      },
    };
  }

  async function openSharedFileProject() {
    const { chapters, files } = sharedFileFixture();
    const p = projectFixture({ chapters });
    const api = makeApi({ project: p, files });
    (window as any).sparkii = api;
    renderSurface(api, 's1');
    await screen.findByText('章节大纲');
    await waitFor(() => expect(document.querySelector('[data-chapter-head="2.2"]')).toBeTruthy());
    return { api, p };
  }

  it('全文只读里章级标题可被识别（一级章首带章号与标题，二级 2.1/2.2 各自成首）', async () => {
    await openSharedFileProject();

    // 一级章：「第 1 章 投标函」，22px 契约字号档，正文里重复的 # 标题已让位。
    const level1 = document.querySelector('[data-chapter-head="1"]') as HTMLElement;
    expect(level1).toBeTruthy();
    expect(level1.getAttribute('data-chapter-level')).toBe('1');
    expect(level1.textContent).toContain('第 1 章');
    expect(screen.getByRole('heading', { name: '投标函' })).toBeTruthy();

    // 二级章：2.1 / 2.2 在同一个文件里各自有章首，层级 2。
    const level2 = document.querySelector('[data-chapter-head="2.1"]') as HTMLElement;
    expect(level2.getAttribute('data-chapter-level')).toBe('2');
    expect(screen.getByRole('heading', { name: '总体架构' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '接口设计' })).toBeTruthy();
    // 章首已经显示标题，markdown 里那行 "## 2.1 总体架构" 不再重复打印一遍。
    expect(document.body.textContent).not.toContain('2.1 总体架构');
    expect(document.body.textContent).not.toContain('2.2 接口设计');

    // 共享文件只渲染一次：否则全文会把 05-建设方案.md 连印十遍。
    expect(document.body.textContent?.match(/架构正文/g)?.length).toBe(1);
    expect(document.body.textContent?.match(/接口正文/g)?.length).toBe(1);

    // 字号走契约档（22 / 18），不写字面 px。
    const css = readFileSync(join(process.cwd(), 'apps', 'desktop', 'agents', 'bid-writing', 'surface', 'styles.css'), 'utf8');
    expect(css).toMatch(/\[data-chapter-level='1'\] \.bw-chapter-title \{ font-size: var\(--bw-font-2xl\)/);
    expect(css).toMatch(/\[data-chapter-level='2'\] \.bw-chapter-title \{ font-size: var\(--bw-font-xl\)/);
  });

  it('章间分隔存在（每个章首一条分隔线，一级章用主色 2px 档）', async () => {
    await openSharedFileProject();

    const heads = Array.from(document.querySelectorAll('[data-chapter-head]'));
    expect(heads.length).toBe(4);
    for (const head of heads) {
      const rule = head.querySelector('.bw-chapter-rule');
      expect(rule).toBeTruthy();
    }
    // 一级章的分隔条是主色加粗档；二级是细则线 —— 一眼分出章 / 小节。
    const css = readFileSync(join(process.cwd(), 'apps', 'desktop', 'agents', 'bid-writing', 'surface', 'styles.css'), 'utf8');
    expect(css).toMatch(/\[data-chapter-level='1'\] \.bw-chapter-rule \{ height: 2px;[^}]*background: var\(--bw-primary-soft-2\)/);
    expect(css).toMatch(/\.bw-chapter-rule \{ height: 1px;[^}]*background: var\(--bw-border-strong\)/);
  });

  it('点击大纲后落点可辨识（滚到章首而不是\"像没动\"，并短暂高亮）', async () => {
    await openSharedFileProject();

    const head = document.querySelector('[data-chapter-head="2.2"]') as HTMLElement;
    const scrollIntoView = vi.fn();
    head.scrollIntoView = scrollIntoView;
    fireEvent.click(screen.getByTestId('chapter-2.2'));

    // 落点就是章首本身：滚到它，而不是文件里第一个块。
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'start' });
    expect(head.className).toContain('bw-jump-flash');
    // 大纲里被点中的章同步可见。
    expect(screen.getByTestId('chapter-2.2').className).toContain('active');
  });

  it('重复标题只在完全相同时让位（stripRepeatedChapterHeading）', async () => {
    // 章头口径只有一份：`shared/manuscript/parse.ts`（原 `chapter-heads.ts` 已删）。
    const { stripRepeatedChapterHeading, chapterLevel } = await import('../shared/manuscript/parse.js');
    expect(stripRepeatedChapterHeading('## 5.2 总体架构\n\n架构正文', '总体架构')).toBe('架构正文');
    expect(stripRepeatedChapterHeading('# 一、厂商报名表\n\n占位说明', '厂商报名表')).toBe('占位说明');
    // 标题不同 → 不动；整章只有标题 → 保留（否则这一章看起来是空的）。
    expect(stripRepeatedChapterHeading('## 5.2 别的标题\n\n正文', '总体架构')).toBe('## 5.2 别的标题\n\n正文');
    expect(stripRepeatedChapterHeading('# 投标函\n', '投标函')).toBe('# 投标函\n');
    expect(chapterLevel('5.2')).toBe(2);
    expect(chapterLevel('5')).toBe(1);
    expect(chapterLevel('5.2.1')).toBe(3);
  });
});

describe('bid-writing 对话记录的可读名字', () => {
  it('空会话不拿项目名当标题（项目名只属于侧栏项目行），首条消息落盘后显示摘要', async () => {
    const p = projectFixture({ name: '协和医院智慧后勤平台' });
    const sid = '01a1f7a7-7962-70b1-87d6-a0f0726d5f4e';
    const sibling = '01a1f7a7-1111-70b1-87d6-a0f0726d5f4e';
    // 主进程读 project.json.name 补到 title 上；空会话带 (no messages) 占位。
    // 同一个项目里两条对话（一条对话写一章），空会话的 title 都是项目名。
    // 时间差一小时：相对时间能把两条都还没聊过的对话区分开。
    const now = Date.now();
    const rows: any[] = [
      { id: sid, workspacePath: p.workspacePath, updatedAt: now - 120_000, title: p.name, firstMessage: '(no messages)', empty: true },
      { id: sibling, workspacePath: p.workspacePath, updatedAt: now - 7_200_000, title: p.name, firstMessage: '(no messages)', empty: true },
    ];
    const api = makeApi({ sessions: [], project: p });
    api.listChatSessions = vi.fn(async () => rows);
    (window as any).sparkii = api;

    const view = renderSurface(api, sid, emptySession(), p.name);
    await screen.findByText('章节大纲');
    const labels = () => [...document.querySelectorAll('.bw-conv-name')].map((el) => el.textContent ?? '');
    // 还没有消息：项目名只能说“哪个项目”，不能说“哪一条对话”——两条同名标题用户分不清。
    await waitFor(() => expect(labels()).toHaveLength(2));
    expect(labels().every((text) => !text.includes('协和医院智慧后勤平台'))).toBe(true);
    expect(labels().every((text) => text.startsWith('新会话'))).toBe(true);
    // 时间不同 → 两条空会话也能区分；内部 id 永不出镜。
    expect(new Set(labels()).size).toBe(2);
    expect(labels().join(' ')).not.toMatch(/01a1f7a7/);

    // 第一条消息落盘：平台目录重取后这一条有了首条消息，并把新的显示名作为 title
    // 传下来；surface 必须跟着重读，不能停在创建时的旧快照上。
    const text = '请把第五章的数字孪生基座升级写成可交付的实施路径，并给出里程碑';
    rows[0] = { id: sid, workspacePath: p.workspacePath, updatedAt: now + 60_000, title: p.name, firstMessage: text, empty: false };
    view.rerender(
      <BidWritingSurface
        agent={{ id: 'bid-writing', name: '标书写作智能体', surfaceType: 'custom' }}
        sessionId={sid}
        mode="live"
        session={emptySession()}
        actions={actions}
        title={text.slice(0, 20)}
      />,
    );
    await waitFor(() => expect(labels()[0]).toBe(text.slice(0, 20)));
    expect(labels()[0]).not.toBe('');
    expect(labels()[0]).not.toMatch(/01a1f7a7|^会话\s*\d/);
  });

  it('首条消息落盘的事件到了就重取对话记录（300ms 防抖，不轮询）', async () => {
    const p = projectFixture({ name: '协和医院智慧后勤平台' });
    const sid = '01a1f7a7-2222-70b1-87d6-a0f0726d5f4e';
    const text = '把第三章的评分响应对照表补全，并按评分项标注页码';
    let persisted = false;
    const api = makeApi({ sessions: [], project: p });
    api.listChatSessions = vi.fn(async () => [
      persisted
        ? { id: sid, workspacePath: p.workspacePath, updatedAt: 5, title: p.name, firstMessage: text, empty: false }
        : { id: sid, workspacePath: p.workspacePath, updatedAt: 4, title: p.name, firstMessage: '(no messages)', empty: true },
    ]);
    // 事件通道：surface 自己订阅 chat-event（和壳层侧栏同一套判据）。
    const listeners = new Map<string, Set<(payload: any) => void>>();
    api.on = vi.fn((channel: string, cb: (payload: any) => void) => {
      const set = listeners.get(channel) ?? new Set();
      set.add(cb);
      listeners.set(channel, set);
      return () => { set.delete(cb); };
    }) as any;
    (window as any).sparkii = api;

    renderSurface(api, sid, emptySession(), p.name);
    await screen.findByText('章节大纲');
    const label = () => document.querySelector('.bw-conv-name')?.textContent ?? '';
    await waitFor(() => expect(label()).toMatch(/^新会话/));
    const reads = api.listChatSessions.mock.calls.length;

    // 用户发了第一条消息：主进程已把它写进 Pi jsonl，只发一个 chat-event 过来。
    persisted = true;
    await act(async () => {
      for (const cb of listeners.get('chat-event') ?? []) {
        cb({ sessionId: sid, type: 'message_start', message: { role: 'user', content: [{ type: 'text', text }] } });
      }
    });
    await waitFor(() => expect(label()).toBe(text.slice(0, 20)));
    // 事件驱动（不是轮询）：一次内容事件只换来一次目录重读。
    expect(api.listChatSessions.mock.calls.length).toBe(reads + 1);

    // 无关事件（流式增量）不重取：否则一轮回复会把目录 IPC 打满。
    persisted = false;
    await act(async () => {
      for (const cb of listeners.get('chat-event') ?? []) {
        cb({ sessionId: sid, type: 'message_update', message: { role: 'assistant', content: [] } });
      }
    });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(api.listChatSessions.mock.calls.length).toBe(reads + 1);
  });
});

describe('bid-writing 新建对话立即出现在对话记录里', () => {
  it('newSession 之后立刻出现新条目（不等第一条消息落盘），切过去就是高亮行', async () => {
    const p = projectFixture({ name: '协和医院智慧后勤平台' });
    const created = '01a1f7a7-4444-70b1-87d6-a0f0726d5f4e';
    const rows: any[] = [{ id: 's1', workspacePath: p.workspacePath, updatedAt: Date.now() - 60_000, title: p.name, firstMessage: '(no messages)', empty: true }];
    const api = makeApi({ sessions: [], project: p });
    api.listChatSessions = vi.fn(async () => rows);
    // 主进程 createSession 会先建 chat_sessions 记录（includeEmpty 就能看到它），
    // 但 Pi 的 jsonl 要等第一条消息才落盘 —— 这一步必须已经能让左栏多出一行。
    api.createSession = vi.fn(async () => {
      rows.push({ id: created, workspacePath: p.workspacePath, updatedAt: Date.now(), firstMessage: '(no messages)', empty: true });
      return { ok: true, sessionId: created, workspacePath: p.workspacePath };
    });
    (window as any).sparkii = api;

    const view = renderSurface(api, 's1', emptySession(), p.name);
    await screen.findByText('章节大纲');
    await waitFor(() => expect(document.querySelectorAll('.bw-conv-item')).toHaveLength(1));
    const readsBefore = api.listChatSessions.mock.calls.length;

    await act(async () => {
      fireEvent.click(screen.getByLabelText('新建对话'));
    });

    // 1) 新条目立刻出现，且用的是平台的空会话显示名（不是内部 id）。
    await waitFor(() => expect(document.querySelectorAll('.bw-conv-item')).toHaveLength(2));
    expect(api.listChatSessions.mock.calls.length).toBeGreaterThan(readsBefore);
    const names = [...document.querySelectorAll('.bw-conv-name')].map((el) => el.textContent ?? '');
    expect(names.some((text) => text.startsWith('新会话'))).toBe(true);
    expect(names.join(' ')).not.toMatch(/01a1f7a7/);

    // 2) 壳层把 sessionId 切到新会话后，这一行就是高亮的那一行。
    view.rerender(
      <BidWritingSurface
        agent={{ id: 'bid-writing', name: '标书写作智能体', surfaceType: 'custom' }}
        sessionId={created}
        mode="live"
        session={emptySession()}
        actions={actions}
        title={p.name}
      />,
    );
    await waitFor(() => {
      const active = document.querySelectorAll('.bw-conv-item.active');
      expect(active).toHaveLength(1);
      expect(active[0].textContent ?? '').toMatch(/^新会话/);
    });
    // 高亮靠 id 比对：主进程那一行必须是渲染层手里的 sessionId（不是文件里的 header.id）。
    expect(api.createSession).toHaveBeenCalledWith(expect.objectContaining({ profileId: 'bid-writing', workspacePath: p.workspacePath }));
  });
});

describe('bid-writing 窄窗（≤1024px）单栏 + 抽屉', () => {
  const originalMatchMedia = window.matchMedia;
  function stubNarrowWindow(matches: boolean) {
    (window as any).matchMedia = (query: string) => ({
      matches,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    });
  }
  afterEach(() => {
    if (originalMatchMedia) (window as any).matchMedia = originalMatchMedia;
    else delete (window as any).matchMedia;
  });

  const columns = () => document.querySelector('[data-testid="bw-columns"]') as HTMLElement;

  it('窄窗把大纲与对话收成抽屉：默认都不占位，顶栏两个开关互斥打开', async () => {
    const p = projectFixture();
    const api = makeApi({ sessions: [{ id: 's1', workspacePath: p.workspacePath, updatedAt: 10 }], project: p });
    (window as any).sparkii = api;
    stubNarrowWindow(true);
    renderSurface(api, 's1');

    await screen.findByText('章节大纲');
    // 单栏形态标记 + 打开的抽屉标记都挂在同一个容器上（CSS 只管几何，状态在类名里）。
    expect(columns().classList.contains('is-narrow')).toBe(true);
    expect(columns().getAttribute('data-narrow')).toBe('true');
    expect(columns().getAttribute('data-narrow-pane')).toBe('none');
    // 宽屏的「收起大纲」占位规则不能落在窄窗上（那正是把正文挤没的一半原因）。
    expect(columns().classList.contains('is-outline-collapsed')).toBe(false);

    const outlineToggle = screen.getByTestId('outline-toggle');
    const chatToggle = screen.getByTestId('chat-toggle');
    expect(outlineToggle.getAttribute('aria-pressed')).toBe('false');
    expect(chatToggle.getAttribute('aria-pressed')).toBe('false');

    // 大纲抽屉：打开 → 再点收起。
    fireEvent.click(outlineToggle);
    expect(columns().classList.contains('is-drawer-outline')).toBe(true);
    expect(columns().getAttribute('data-narrow-pane')).toBe('outline');
    fireEvent.click(outlineToggle);
    expect(columns().classList.contains('is-drawer-outline')).toBe(false);

    // 对话抽屉：同一时刻只能开一个（先开大纲再开对话 → 大纲自动让位）。
    fireEvent.click(outlineToggle);
    fireEvent.click(chatToggle);
    expect(columns().classList.contains('is-drawer-chat')).toBe(true);
    expect(columns().classList.contains('is-drawer-outline')).toBe(false);
    expect(screen.getByTestId('chat-toggle').getAttribute('aria-pressed')).toBe('true');
  });

  it('窄窗抽屉：选章节 / Esc 都会把抽屉收起来，正文拿回整屏', async () => {
    const p = projectFixture();
    const api = makeApi({ sessions: [{ id: 's1', workspacePath: p.workspacePath, updatedAt: 10 }], project: p });
    (window as any).sparkii = api;
    stubNarrowWindow(true);
    renderSurface(api, 's1');

    await screen.findByText('章节大纲');
    fireEvent.click(screen.getByTestId('outline-toggle'));
    expect(columns().classList.contains('is-drawer-outline')).toBe(true);
    // 选一章：抽屉自动收起，读者直接落回正文。
    fireEvent.click(screen.getByTestId('chapter-3'));
    expect(columns().classList.contains('is-drawer-outline')).toBe(false);

    // Esc 同样能关（抽屉是覆盖层，必须有一条不用鼠标的退路）。
    fireEvent.click(screen.getByTestId('outline-toggle'));
    expect(columns().classList.contains('is-drawer-outline')).toBe(true);
    fireEvent.keyDown(screen.getByTestId('chapter-3'), { key: 'Escape' });
    expect(columns().classList.contains('is-drawer-outline')).toBe(false);
  });

  it('宽窗不出现窄窗形态，也不多出「对话」开关', async () => {
    const p = projectFixture();
    const api = makeApi({ sessions: [{ id: 's1', workspacePath: p.workspacePath, updatedAt: 10 }], project: p });
    (window as any).sparkii = api;
    stubNarrowWindow(false);
    renderSurface(api, 's1');

    await screen.findByText('章节大纲');
    expect(columns().classList.contains('is-narrow')).toBe(false);
    expect(screen.queryByTestId('chat-toggle')).toBeNull();
    // 宽窗下也是同一个顶栏、导出按钮就在栏里（display:contents 不改变布局）。
    expect(screen.getByTestId('export-word').parentElement).toBe(screen.getByTestId('bw-topbar'));
  });

  it('窄窗顶栏：主操作「导出 Word」钉在右缘，不跟着横滚区滚走', async () => {
    const p = projectFixture();
    const api = makeApi({ sessions: [{ id: 's1', workspacePath: p.workspacePath, updatedAt: 10 }], project: p });
    (window as any).sparkii = api;
    stubNarrowWindow(true);
    renderSurface(api, 's1');

    await screen.findByText('章节大纲');
    const topbar = screen.getByTestId('bw-topbar');
    const scroll = screen.getByTestId('bw-topbar-scroll');
    const exportBtn = screen.getByTestId('export-word');
    // 横滚区里装的是工具条控件；导出按钮是它的**兄弟**，所以横滚也滚不走。
    expect(scroll.contains(screen.getByTestId('outline-toggle'))).toBe(true);
    expect(scroll.contains(screen.getByTestId('chat-toggle'))).toBe(true);
    expect(scroll.contains(exportBtn)).toBe(false);
    expect(exportBtn.parentElement).toBe(topbar);
    // 一步可达且可辨：文字在、主操作样式在。
    expect(exportBtn.textContent).toBe('导出 Word');
    expect(exportBtn.className).toContain('bw-btn-primary');
  });

  it('窄窗：要求清单点「命中章节」跳正文时，抽屉自动收起（大纲 / 对话同款）', async () => {
    const p = projectFixture();
    const api = makeApi({
      sessions: [{ id: 's1', workspacePath: p.workspacePath, updatedAt: 10 }],
      project: p,
      files: { 'input/requirements.json': REQUIREMENTS_JSON },
    });
    (window as any).sparkii = api;
    localStorage.removeItem('bw:requirements');
    stubNarrowWindow(true);
    renderSurface(api, 's1');

    await screen.findByText('章节大纲');
    const jump = await waitFor(() => {
      const el = document.querySelector('.bw-req-jump') as HTMLElement | null;
      expect(el).toBeTruthy();
      return el as HTMLElement;
    });

    // 对话抽屉开着时跳转：抽屉收起，正文才在屏幕上。
    fireEvent.click(screen.getByTestId('chat-toggle'));
    expect(columns().getAttribute('data-narrow-pane')).toBe('chat');
    fireEvent.click(jump);
    expect(columns().getAttribute('data-narrow-pane')).toBe('none');
    expect(columns().classList.contains('is-drawer-chat')).toBe(false);
    // 跳转本身发生了：大纲里该章成为焦点章（不只是把抽屉关了）。
    await waitFor(() => {
      const active = document.querySelector('.bw-outline-title.active');
      expect(active?.getAttribute('data-testid')).toBe('chapter-3');
    });

    // 大纲抽屉开着时跳转，同样收起。
    fireEvent.click(screen.getByTestId('outline-toggle'));
    expect(columns().classList.contains('is-drawer-outline')).toBe(true);
    fireEvent.click(document.querySelector('.bw-req-jump') as HTMLElement);
    expect(columns().classList.contains('is-drawer-outline')).toBe(false);
    expect(columns().getAttribute('data-narrow-pane')).toBe('none');
  });

  it('对话记录：显示名已是「新会话 · 时间」时，右侧不再重复时间列', async () => {
    const p = projectFixture();
    const recent = Date.now() - 9 * 60_000;
    const api = makeApi({
      sessions: [
        { id: 's1', workspacePath: p.workspacePath, updatedAt: recent, empty: true },
        { id: 's2', workspacePath: p.workspacePath, updatedAt: recent, title: '投标函措辞' },
      ],
      project: p,
    });
    (window as any).sparkii = api;
    stubNarrowWindow(true);
    renderSurface(api, 's1');

    await screen.findByText('章节大纲');
    await waitFor(() => expect(document.querySelectorAll('.bw-conv-item')).toHaveLength(2));
    const rows = [...document.querySelectorAll('.bw-conv-item')] as HTMLElement[];
    const nameOf = (row: HTMLElement) => row.querySelector('.bw-conv-name')?.textContent ?? '';

    // 空会话：名字里已经有相对时间 → 时间列整个不渲染（同一句话不再说两遍）。
    const fresh = rows.find((row) => nameOf(row).startsWith('新会话')) as HTMLElement;
    expect(nameOf(fresh)).toBe('新会话 · 9 分钟前');
    expect(fresh.querySelector('.bw-conv-time')).toBeNull();

    // 有名字的会话：名字不携带时间 → 时间列照旧保留。
    const named = rows.find((row) => nameOf(row) === '投标函措辞') as HTMLElement;
    expect(named.querySelector('.bw-conv-time')?.textContent).toBe('9 分钟前');
  });
});

/**
 * 招标雷达 → 标书写作的一键导入：空会话 + 工作区里的交接单 → 准备阶段立项卡。
 * Owner 拍板：导入后不自动开写，用户点「确认信息，开始写作」才发首条 prompt。
 */
describe('bid-writing 招标雷达交接单导入', () => {
  const WORKSPACE = 'C:/docs/Sparkii/workspaces/bid-writing/radar-1';
  const DIR = '.sparkii-attachments/context-11111111-2222-3333-4444-555555555555';
  const TITLE = '某园区直饮水设备采购';

  function handoffFiles(): Record<string, string> {
    const handoff = {
      sparkiiHandoff: 1,
      createdAt: 1700000000000,
      promptContext: {
        targetTenderId: 'team-1',
        tender: {
          id: 'team-1',
          title: TITLE,
          buyer: '某园区管委会',
          region: '浙江杭州',
          category: '设备采购',
          budget: 1200000,
          deadline: '2026-12-31 09:30:00',
          summary: '采购直饮水设备一批，含三年维保。',
          version: 2,
          sources: [{ url: 'https://example.test/tender/team-1' }],
        },
      },
      files: [{ name: '招标公告.txt', path: `${WORKSPACE}/${DIR}/招标公告.txt` }],
    };
    return {
      [`${DIR}/handoff.json`]: JSON.stringify(handoff),
      // makeApi 的 workspaceReadBytes 约定：`<path>#bytes` 是 base64 原件。
      [`${DIR}/招标公告.txt#bytes`]: Buffer.from('招标文件正文：技术方案占 40 分。', 'utf8').toString('base64'),
    };
  }

  function sessionWithWorkspace(): AgentSession {
    return { entries: [], streaming: false, meta: { workspacePath: WORKSPACE } };
  }

  it('imports the handoff into a prefilled setup card without sending any prompt', async () => {
    const api = makeApi({ sessions: [], project: null, files: handoffFiles(), workspacePath: WORKSPACE });
    (window as any).sparkii = api;
    renderSurface(api, 's1', sessionWithWorkspace());

    expect(await screen.findByText(/准备阶段 · 尚未开始写作/)).toBeTruthy();
    // 立项卡：甲方/截止已按商机预填；项目编号留空（商机 id 不是投标编号）。
    expect((screen.getByLabelText('甲方') as HTMLInputElement).value).toBe('某园区管委会');
    expect((screen.getByLabelText('截止日期') as HTMLInputElement).value).toBe('2026-12-31');
    expect((screen.getByLabelText('项目编号') as HTMLInputElement).value).toBe('');
    // 资料清单里能看到导入的招标公告与来源说明。
    const materials = document.querySelector('.bw-mat-list')?.textContent ?? '';
    expect(materials).toContain('招标公告.txt');
    expect(materials).toContain('来源-招标雷达.md');
    // 交接单已消化：project.json 是 setup，目录被删，标题落库。
    const written = JSON.parse(api.workspaceWrite.mock.calls.find((c: any[]) => c[0].path === 'project.json')![0].content);
    expect(written.name).toBe(TITLE);
    expect(written.status).toBe('setup');
    expect(api.setChatTitle).toHaveBeenCalledWith('s1', TITLE, 'agent');
    expect(api.workspaceDelete).toHaveBeenCalledWith({ sessionId: 's1', path: DIR });
    // 导入不等于开写：一条 prompt 都没发。
    expect(api.promptSession).not.toHaveBeenCalled();
    // 提示说清资料份数（有资料时），不留“附件 0 个”这种噪声。
    expect(screen.getByText('已从招标雷达导入：某园区直饮水设备采购（资料 1 份）；确认信息后点「开始写作」')).toBeTruthy();
  });

  it('confirmed setup dispatches the first prompt with the imported project name', async () => {
    const api = makeApi({ sessions: [], project: null, files: handoffFiles(), workspacePath: WORKSPACE });
    (window as any).sparkii = api;
    renderSurface(api, 's1', sessionWithWorkspace());
    await screen.findByText(/准备阶段 · 尚未开始写作/);
    await act(async () => { fireEvent.click(screen.getByText(/确认信息，开始写作/)); });
    await waitFor(() => {
      expect(api.promptSession).toHaveBeenCalledTimes(1);
      const prompt = api.promptSession.mock.calls[0][1] as string;
      expect(prompt).toContain(TITLE);
      expect(prompt).toContain('input/招标公告.txt');
      expect(prompt).not.toContain('发送前无清单');
    });
  });

  it('P1-6: unconfirmed legacy handoff import shows IDENTITY_UNCONFIRMED and never writes project.json in renderer', async () => {
    const api = makeApi({ sessions: [], project: null, files: handoffFiles(), workspacePath: WORKSPACE });
    api.projectImportFromHandoff = vi.fn(async () => ({
      ok: false, code: 'IDENTITY_UNCONFIRMED', message: '当前账号尚未确认，请联网后重试', retryable: true,
    }));
    (window as any).sparkii = api;
    renderSurface(api, 's1', sessionWithWorkspace());
    expect(await screen.findByText(/当前账号尚未确认，请联网后重试/)).toBeTruthy();
    expect(api.projectImportFromHandoff).toHaveBeenCalledWith({ sessionId: 's1' });
    expect(api.workspaceWrite.mock.calls.some((c: any[]) => c[0].path === 'project.json')).toBe(false);
  });

  it('an empty session with no handoff still lands on the project list', async () => {
    const api = makeApi({ sessions: [], project: null });
    (window as any).sparkii = api;
    renderSurface(api, 's1', sessionWithWorkspace());
    expect(await screen.findByText('我的标书项目')).toBeTruthy();
    expect(api.promptSession).not.toHaveBeenCalled();
    expect(api.workspaceWrite.mock.calls.some((c: any[]) => c[0].path === 'project.json')).toBe(false);
  });
});

describe('bid-writing surface — P0 块归属校验（对话总结不许写进别章正文）', () => {
  /** 真机那份大纲的病灶形状：8.5 → 10-…md，8.14 → 12-…md，当前打开 8.14。 */
  const ownershipProject = () => projectFixture({
    chapters: [
      { id: '8.14', title: '实施计划与项目管理', file: '12-建设方案-实施运维保障.md', status: 'draft' },
      { id: '8.5', title: '能耗与环境管理', file: '10-建设方案-业务模块.md', status: 'draft' },
    ],
  });

  const sessionWith = (text: string): AgentSession => ({
    entries: [{ kind: 'message', id: 'a1', role: 'assistant', text } as any],
    streaming: false,
    meta: {},
  });

  it('块 id 属于 8.5、当前章是 8.14：应用按钮换成拒绝说明，正文文件一个字节都没写', async () => {
    const api = makeApi({
      project: ownershipProject(),
      files: { 'output/manuscript/12-建设方案-实施运维保障.md': '<!-- block:blk-8-14 -->\n## 8.14 实施计划\n\n按 28 周实施。' },
    });
    (window as any).sparkii = api;
    renderSurface(api, 's1', sessionWith(
      '已写完 8.5，下面是补丁：\n\n<!-- block:blk-8-5 -->\n`，正文约 1150 字。要不要我把没有正文的章节批量退回 todo？',
    ));
    await screen.findByText('章节大纲');
    const alert = await screen.findByTestId('patch-rejected');
    expect(alert.textContent).toContain('补丁未写入');
    expect(alert.textContent).toContain('blk-8-5');
    expect(alert.textContent).toContain('8.5「能耗与环境管理」');
    expect(alert.textContent).toContain('10-建设方案-业务模块.md');
    expect(alert.textContent).toContain('12-建设方案-实施运维保障.md');
    // 按钮不出现（点了也只会被拒），且没有任何正文写入。
    expect(document.querySelector('.bw-apply-patch')).toBeNull();
    expect(api.workspaceWrite.mock.calls.some((c: any[]) => String(c[0].path).includes('output/manuscript/'))).toBe(false);
  });

  it('归属正确的补丁照旧给按钮并写进本章文件', async () => {
    const api = makeApi({
      project: ownershipProject(),
      files: { 'output/manuscript/12-建设方案-实施运维保障.md': '<!-- block:blk-8-14 -->\n## 8.14 实施计划\n\n旧正文。' },
    });
    (window as any).sparkii = api;
    renderSurface(api, 's1', sessionWith('<!-- block:blk-8-14 -->\n## 8.14 实施计划\n\n新正文。'));
    await screen.findByText('章节大纲');
    expect(screen.queryByTestId('patch-rejected')).toBeNull();
    const button = await screen.findByText('应用本轮章节补丁（块级合并）');
    await act(async () => { fireEvent.click(button); });
    await waitFor(() => {
      const write = api.workspaceWrite.mock.calls.find((c: any[]) => c[0].path === 'output/manuscript/12-建设方案-实施运维保障.md');
      expect(String(write?.[0].content)).toContain('新正文。');
    });
  });
});

/**
 * 同族缺陷之三、之四：会话加载 effect 与「新增章节」写路径都在 `await` 之后才写状态、
 * 且没有 catch。失败时前者把工作台清成空壳（并把"没读到"说成"还没有大纲"），
 * 后者点了像没点（外加一条 unhandled rejection）。
 */
async function flushRejections(): Promise<void> {
  for (let i = 0; i < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

function trackRejections() {
  const seen: unknown[] = [];
  const listener = (reason: unknown) => { seen.push(reason); };
  process.on('unhandledRejection', listener);
  return { seen, stop: () => { process.off('unhandledRejection', listener); } };
}

function surfaceEl(sessionId: string) {
  return (
    <BidWritingSurface
      agent={{ id: 'bid-writing', name: '标书写作智能体', surfaceType: 'custom' }}
      sessionId={sessionId}
      mode="live"
      session={emptySession()}
      actions={actions}
    />
  );
}

describe('会话加载失败', () => {
  it('切换会话时读失败：加载提示结束、错误与重试可见，不把「没读到」说成「还没有大纲」', async () => {
    const tracker = trackRejections();
    try {
      const p = projectFixture({ status: 'setup' });
      const api = makeApi({ sessions: [], project: p });
      const readOk = api.workspaceRead.getMockImplementation()!;
      (window as any).sparkii = api;

      const view = render(surfaceEl('s1'));
      await screen.findByText('准备阶段 · 尚未开始写作');

      // 切到另一条会话：这一步的加载失败（读 input/manifest.md 被拒）。
      let fail!: (reason: unknown) => void;
      api.workspaceRead.mockImplementation(async (arg: any) => {
        if (arg.path === 'input/manifest.md') {
          return new Promise((_resolve, reject) => { fail = reject; });
        }
        return readOk(arg);
      });
      view.rerender(surfaceEl('s2'));

      // 读还在路上：加载态必须说出来，而且不能提前给结论「还没有大纲」（未加载 ≠ 空）。
      expect(await screen.findByTestId('session-loading')).toBeTruthy();
      expect(screen.queryByText(/还没有大纲/)).toBeNull();

      await act(async () => { fail(new Error('EPERM: 工作区不可读')); });

      // 红：失败后什么提示都没有，工作台是一个空壳，还多一条 unhandled rejection。
      await waitFor(() => expect(screen.queryByTestId('session-loading')).toBeNull());
      const error = await screen.findByTestId('session-load-error');
      expect(error.getAttribute('role')).toBe('alert');
      expect(error.textContent).toContain('项目读取失败');
      expect(error.textContent).toContain('EPERM');
      expect(error.textContent).not.toContain('未知错误');
      expect(screen.queryByText(/还没有大纲/)).toBeNull();

      // 重试按钮文案必须是「重试」，不是录入错字。
      expect(screen.getByTestId('session-load-retry').textContent).toBe('重试');

      // 重试 = 真的再走一遍加载。
      api.workspaceRead.mockImplementation(readOk);
      fireEvent.click(screen.getByTestId('session-load-retry'));
      await waitFor(() => expect(screen.queryByTestId('session-load-error')).toBeNull());
      expect(await screen.findByText('准备阶段 · 尚未开始写作')).toBeTruthy();

      await flushRejections();
      expect(tracker.seen).toEqual([]);
    } finally {
      tracker.stop();
    }
  });

  it('加载在卸载之后才失败：不写状态、不漏 unhandled rejection', async () => {
    const tracker = trackRejections();
    try {
      const api = makeApi({ sessions: [], project: projectFixture({ status: 'setup' }) });
      const readOk = api.workspaceRead.getMockImplementation()!;
      let fail!: (reason: unknown) => void;
      api.workspaceRead.mockImplementation(async (arg: any) => {
        if (arg.path === 'input/manifest.md') {
          return new Promise((_resolve, reject) => { fail = reject; });
        }
        return readOk(arg);
      });
      (window as any).sparkii = api;
      const view = render(surfaceEl('s1'));
      await waitFor(() => expect((api.workspaceRead as any).mock.calls.some((c: any[]) => c[0].path === 'input/manifest.md')).toBe(true));
      view.unmount();
      await act(async () => { fail(new Error('会话已切走')); });
      await flushRejections();
      expect(tracker.seen).toEqual([]);
    } finally {
      tracker.stop();
    }
  });
});

describe('新增章节写盘失败', () => {
  it('写被拒：错误与重试文案可见，且不留指向不存在文件的章节', async () => {
    const tracker = trackRejections();
    try {
      const api = makeApi({ sessions: [], project: projectFixture() });
      const writeOk = api.workspaceWrite.getMockImplementation()!;
      (window as any).sparkii = api;
      renderSurface(api, 's1');
      await screen.findByText('章节大纲');
      expect(screen.queryAllByTestId(/^chapter-status-/).length).toBe(2);

      // 红：点了像没点——没有提示，还多一条 unhandled rejection。
      api.workspaceWrite.mockRejectedValue(new Error('ENOSPC: 磁盘已满'));
      fireEvent.click(screen.getByLabelText('新增章节'));

      await waitFor(() => expect(screen.getByTestId('status-slot').textContent).toContain('新增章节失败'));
      const status = screen.getByTestId('status-slot').textContent ?? '';
      expect(status).toContain('ENOSPC');
      expect(status).toContain('再点一次');
      expect(status).not.toContain('未知错误');
      // 文案是用户唯一看得见的东西：失败时一个成功字样都不许出现
      // （否则前半句说失败、后半句说已新增，两句自相矛盾）。
      expect(status).not.toContain('成功');
      expect(status).not.toContain('已保存');
      // 没有半成品：大纲（project.json）一个字节都没写，列表还是原来两章。
      expect(api.workspaceWrite.mock.calls.some((c: any[]) => c[0].path === 'project.json')).toBe(false);
      expect(screen.queryAllByTestId(/^chapter-status-/).length).toBe(2);

      // 重试：同一个按钮，恢复后可补上。
      api.workspaceWrite.mockImplementation(writeOk);
      fireEvent.click(screen.getByLabelText('新增章节'));
      await waitFor(() => expect(screen.queryAllByTestId(/^chapter-status-/).length).toBe(3));

      await flushRejections();
      expect(tracker.seen).toEqual([]);
    } finally {
      tracker.stop();
    }
  });

  it('正文文件写不进去（ok:false）时不把章节写进 project.json', async () => {
    const api = makeApi({ sessions: [], project: projectFixture() });
    const writeOk = api.workspaceWrite.getMockImplementation()!;
    api.workspaceWrite.mockImplementation(async (arg: any) => (
      String(arg.path).startsWith('output/manuscript/')
        ? { ok: false, op: 'write', path: arg.path, code: 'DENIED' }
        : writeOk(arg)
    ));
    (window as any).sparkii = api;
    renderSurface(api, 's1');
    await screen.findByText('章节大纲');
    fireEvent.click(screen.getByLabelText('新增章节'));
    await waitFor(() => expect(screen.getByTestId('status-slot').textContent).toContain('新增章节失败'));
    // 同一条否定式：读屏/肉眼看不出「项目文件有没有被写」，只能看提示说了什么。
    const status = screen.getByTestId('status-slot').textContent ?? '';
    expect(status).not.toContain('成功');
    expect(status).not.toContain('已保存');
    // 章节文件没落地，就不许在 project.json 里留一个指向它的条目。
    expect(api.workspaceWrite.mock.calls.some((c: any[]) => c[0].path === 'project.json')).toBe(false);
    expect(screen.queryAllByTestId(/^chapter-status-/).length).toBe(2);
  });
});

describe('C-04 标书表单标签程序化关联', () => {
  it('新建向导：项目名称可通过 label 找到，错误 aria-describedby 关联，步骤条 aria-current=step', async () => {
    const api = makeApi({ sessions: [], project: null });
    (window as any).sparkii = api;
    renderSurface(api);
    fireEvent.click(await screen.findByText('＋ 新建项目'));

    const nameInput = screen.getByLabelText('项目名称（必填）') as HTMLInputElement;
    expect(nameInput).toBeTruthy();
    const currentStep = document.querySelector('[aria-current="step"]');
    expect(currentStep?.textContent).toContain('基本信息');

    fireEvent.click(screen.getByText('下一步'));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/项目名称/);
    expect(alert.id).toBeTruthy();
    expect(nameInput.getAttribute('aria-describedby')).toContain(alert.id);

    fireEvent.change(nameInput, { target: { value: '无障碍标书' } });
    fireEvent.click(screen.getByText('下一步'));
    expect(await screen.findByText(/项目私有资料/)).toBeTruthy();
    expect(document.querySelector('[aria-current="step"]')?.textContent).toContain('项目资料');
  });

  it('准备阶段补充需求与资料/对话搜索框都有程序化名称', async () => {
    const api = makeApi({ sessions: [], project: projectFixture({ status: 'setup' }) });
    (window as any).sparkii = api;
    renderSurface(api, 's1');
    await screen.findByText(/准备阶段 · 尚未开始写作/);

    const req = screen.getByLabelText('补充需求 / 写作要求（选填）') as HTMLTextAreaElement;
    expect(req.tagName).toBe('TEXTAREA');
    expect(screen.getByLabelText('搜索项目资料').getAttribute('placeholder')).toBe('搜索项目资料…');
    expect(screen.getByLabelText('搜索对话').getAttribute('placeholder')).toBe('搜索对话…');
  });
});
