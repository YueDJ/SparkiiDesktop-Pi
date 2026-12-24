/**
 * 投标要求清单（`input/requirements.json`）与只读矩阵面板。
 *
 * 钉住的四件事：
 *  a. 合法清单 → 面板逐条渲染 + 只看未覆盖筛选 + 点章节触发跳转回调；
 *  b. 缺文件 / 坏 JSON → 空态、不崩、不覆盖用户已有文件；
 *  c. `requirement_check` 写回 status/evidence 后重新读取，状态与证据正确；
 *  d. 分值 / 强制性有就显示，没有显示"未注明"（绝不显示 0 分）。
 * 外加一条防漂断言：SKILL.md 里必须留着这份 JSON 的输出约定。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';
import BidWritingSurface from '../agents/bid-writing/surface/index.js';
import RequirementsPanel from '../agents/bid-writing/surface/requirements-panel.js';
import {
  applyCoverage,
  filterRequirements,
  formatMandatory,
  formatPoints,
  parseRequirements,
  readRequirements,
  REQUIREMENTS_FILE,
  writeRequirements,
  type RequirementsFile,
} from '../agents/bid-writing/surface/requirements-store.js';
import type { AgentSession } from '../src/surface/contract.js';
import type { ProjectFile } from '../agents/bid-writing/surface/project-store.js';

const SKILL_DIR = join(process.cwd(), 'apps', 'desktop', 'agents', 'bid-writing', 'agent', 'skills');

afterEach(() => {
  cleanup();
  delete (window as any).sparkii;
  localStorage.clear();
});

/** 真实招标文件里长这样：有分值的评分项、无数值的资格项、没写强制性的格式项。 */
const REQUIREMENTS_JSON = `{
  "version": 1,
  "source": { "file": "input/招标文件.md", "importedAt": 1796123456789 },
  "items": [
    {
      "id": "R-001",
      "kind": "qualification",
      "text": "投标人须具备建筑装修装饰工程专业承包二级及以上资质",
      "quote": "第二章 2.1",
      "mandatory": true,
      "chapterId": "1",
      "owner": "",
      "status": "covered",
      "evidence": "1 投标函 第 3 段：我方持有建筑装修装饰工程专业承包二级资质",
      "note": ""
    },
    {
      "id": "R-002",
      "kind": "scoring",
      "text": "技术方案针对性：优 5-8 分、良 3-5 分",
      "quote": "评分办法 技术部分 第 3 项",
      "points": 8,
      "mandatory": false,
      "chapterId": "3.1",
      "owner": "",
      "status": "uncovered",
      "evidence": "",
      "note": ""
    },
    {
      "id": "R-003",
      "kind": "format",
      "text": "目录须与正文章节标题逐条一致",
      "chapterId": "",
      "owner": "",
      "status": "partial",
      "evidence": "第 2 章漏排",
      "note": ""
    }
  ]
}`;

const CHAPTERS = [
  { id: '1', title: '投标函' },
  { id: '3', title: '技术方案' },
  { id: '3.1', title: '总体架构' },
];

function readFixture(raw = REQUIREMENTS_JSON) {
  const parsed = parseRequirements(raw);
  if (!parsed.ok) throw new Error(parsed.error);
  return { state: 'ok' as const, data: parsed.data, raw };
}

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
  'output/manuscript/01-投标函.md': '<!-- block:blk-1 -->\n投标函正文',
  'output/manuscript/03-技术方案.md': '<!-- block:blk-3 -->\n方案正文',
  'output/manuscript/03-01-总体架构.md': '<!-- block:blk-3-1 -->\n架构正文',
};

function makeApi(files: Record<string, string> = {}) {
  const project = projectFixture();
  const store = new Map<string, string>(Object.entries({ ...MANUSCRIPT, ...files }));
  return {
    store,
    on: vi.fn(() => () => {}),
    listChatSessions: vi.fn().mockResolvedValue([]),
    workspaceRead: vi.fn(async ({ path }: { path: string }) => {
      if (store.has(path)) return { ok: true, op: 'read', path, content: store.get(path) };
      if (path === 'project.json') return { ok: true, op: 'read', path, content: JSON.stringify(project) };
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

function surfaceElement(sessionId = 's1') {
  return (
    <BidWritingSurface
      agent={{ id: 'bid-writing', name: '标书写作智能体', surfaceType: 'custom' } as never}
      sessionId={sessionId}
      mode="live"
      session={emptySession()}
      actions={actions as never}
      title="智慧园区投标文件"
    />
  );
}

function renderSurface(sessionId = 's1') {
  return render(surfaceElement(sessionId));
}

describe('requirements-store — 读宽容、写回可核对', () => {
  it('parses a valid list and keeps missing points/mandatory missing (never 0 / false)', () => {
    const read = readFixture();
    expect(read.data.items.map((i) => i.id)).toEqual(['R-001', 'R-002', 'R-003']);
    const qualification = read.data.items[0];
    expect(qualification.points).toBeUndefined();
    expect(qualification.mandatory).toBe(true);
    const format = read.data.items[2];
    expect(format.mandatory).toBeUndefined();
    expect(format.chapterId).toBe('');
    expect(formatPoints(format.points)).toBe('未注明');
    expect(formatMandatory(format.mandatory)).toBe('未注明');
  });

  it('normalises sloppy field values instead of dropping the item', () => {
    const parsed = parseRequirements(JSON.stringify({
      version: 1,
      source: { file: 'input/招标文件.md', importedAt: 1 },
      items: [
        { kind: '评分', text: '技术方案 5分', points: '5分', status: '已覆盖' },
        { id: 'R-009', kind: '资质', text: '营业执照', mandatory: '是' },
        { text: '没有任何字段的条目' },
      ],
    }));
    if (!parsed.ok) throw new Error(parsed.error);
    const [first, second, third] = parsed.data.items;
    expect(first.kind).toBe('scoring');
    expect(first.points).toBe(5);
    expect(first.status).toBe('covered');
    expect(second.kind).toBe('qualification');
    expect(second.mandatory).toBe(true);
    // 缺编号不丢条目：用序号兜底，面板仍然逐条显示。
    expect(third.id).toBe('R-003');
    expect(third.status).toBe('uncovered');
  });

  it('returns missing when the project has no requirements file yet', async () => {
    (window as any).sparkii = makeApi();
    expect(await readRequirements('s1')).toEqual({ state: 'missing' });
  });

  it('keeps the user file intact when the JSON is broken', async () => {
    const api = makeApi({ [REQUIREMENTS_FILE]: '{ "items": [ {"id": "R-001", ' });
    (window as any).sparkii = api;
    const read = await readRequirements('s1');
    expect(read.state).toBe('corrupt');
    if (read.state !== 'corrupt') throw new Error('expected corrupt');
    // 原始内容原样带回，供人工修复/智能体重写；读的时候绝不写盘。
    expect(read.raw).toContain('"R-001"');
    expect(api.workspaceWrite).not.toHaveBeenCalledWith(expect.objectContaining({ path: REQUIREMENTS_FILE }));
    // items 不是数组同样算读不懂，而不是"没有要求"。
    (window as any).sparkii = makeApi({ [REQUIREMENTS_FILE]: '{"items": {}}' });
    expect((await readRequirements('s1')).state).toBe('corrupt');
  });

  it('writes requirement_check status/evidence back and reads it again correctly', async () => {
    const api = makeApi({ [REQUIREMENTS_FILE]: REQUIREMENTS_JSON });
    (window as any).sparkii = api;
    const before = await readRequirements('s1');
    if (before.state !== 'ok') throw new Error('expected ok');

    const applied = applyCoverage(before.data, [
      { id: 'R-002', status: 'covered', evidence: '3.1 总体架构 第 2 段：“平台采用双活部署”' },
      { id: 'R-003', covered: false },
      { requirement: '投标人须具备建筑装修装饰工程专业承包二级及以上资质', covered: true, evidence: '1 投标函 第 3 段' },
      { id: 'R-999', covered: true },
    ]);
    // R-001 按正文精确匹配命中；证据被更新（旧证据更长，只保留新给的核对片段）。
    expect(applied.updated.map((i) => i.id).sort()).toEqual(['R-001', 'R-002', 'R-003']);
    // 匹配不上的判定交回调用方，不静默新建条目。
    expect(applied.unmatched.map((c) => c.id)).toEqual(['R-999']);
    expect(applied.data.items).toHaveLength(3);

    expect(await writeRequirements('s1', applied.data)).toBe(true);
    const after = await readRequirements('s1');
    if (after.state !== 'ok') throw new Error('expected ok');
    const scoring = after.data.items.find((i) => i.id === 'R-002')!;
    expect(scoring.status).toBe('covered');
    expect(scoring.evidence).toContain('双活部署');
    // 写回不许把"未注明"变成 0 分 / 非强制。
    const written = JSON.parse(String(api.store.get(REQUIREMENTS_FILE))) as RequirementsFile;
    expect(written.items[0]).not.toHaveProperty('points');
    expect(written.items[2]).not.toHaveProperty('mandatory');
    expect(after.data.items.find((i) => i.id === 'R-003')!.status).toBe('uncovered');
    expect(after.data.items.find((i) => i.id === 'R-001')!.status).toBe('covered');
  });

  it('treats partial coverage as a gap when filtering', () => {
    const items = readFixture().data.items;
    expect(filterRequirements(items, false)).toHaveLength(3);
    expect(filterRequirements(items, true).map((i) => i.id)).toEqual(['R-002', 'R-003']);
  });
});

describe('requirements panel — 只读矩阵', () => {
  it('renders one row per requirement with type, points, chapter and status badge', () => {
    render(<RequirementsPanel read={readFixture()} chapters={CHAPTERS} />);
    expect(screen.getByLabelText('投标要求清单')).toBeTruthy();
    expect(screen.getByText('共 3 条 · 已覆盖 1 · 部分 1 · 未覆盖 1 · 已知分值合计 8 分')).toBeTruthy();
    expect(screen.getByText('R-001')).toBeTruthy();
    expect(screen.getByText('投标人须具备建筑装修装饰工程专业承包二级及以上资质')).toBeTruthy();
    expect(screen.getByText('资格')).toBeTruthy();
    expect(screen.getByText('评分')).toBeTruthy();
    expect(screen.getByText('8 分')).toBeTruthy();
    // 缺分值/缺强制性 → 未注明；不存在 0 分。
    expect(screen.queryByText('0 分')).toBeNull();
    expect(screen.getAllByText('未注明').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('强制')).toBeTruthy();
    expect(screen.getByText('非强制')).toBeTruthy();
    expect(screen.getByText('已覆盖')).toBeTruthy();
    expect(screen.getByText('未覆盖')).toBeTruthy();
    expect(screen.getByText('部分')).toBeTruthy();
    // 命中章节显示章节标题，没挂章节的明确说未挂。
    expect(screen.getByRole('button', { name: '投标函' })).toBeTruthy();
    expect(screen.getByText('未挂章节')).toBeTruthy();
  });

  it('filters to uncovered/partial only', () => {
    render(<RequirementsPanel read={readFixture()} chapters={CHAPTERS} />);
    fireEvent.click(screen.getByLabelText('只看未覆盖'));
    expect(screen.queryByText('R-001')).toBeNull();
    expect(screen.getByText('R-002')).toBeTruthy();
    expect(screen.getByText('R-003')).toBeTruthy();
    // 筛完还有条目时不给空态。
    expect(screen.queryByText('没有未覆盖的要求。')).toBeNull();
    fireEvent.click(screen.getByLabelText('只看未覆盖'));
    expect(screen.getByText('R-001')).toBeTruthy();
  });

  it('shows an empty state when everything is covered', () => {
    const read = readFixture();
    const all = applyCoverage(read.data, read.data.items.map((i) => ({ id: i.id, status: 'covered' })));
    render(<RequirementsPanel read={{ ...read, data: all.data }} chapters={CHAPTERS} />);
    fireEvent.click(screen.getByLabelText('只看未覆盖'));
    expect(screen.getByText('没有未覆盖的要求。')).toBeTruthy();
  });

  it('calls back with the chapter id when a chapter title is clicked', () => {
    const onJumpChapter = vi.fn();
    render(<RequirementsPanel read={readFixture()} chapters={CHAPTERS} onJumpChapter={onJumpChapter} />);
    fireEvent.click(screen.getByRole('button', { name: '总体架构' }));
    expect(onJumpChapter).toHaveBeenCalledWith('3.1');
  });

  it('explains the empty state for a missing file and survives a corrupt one', () => {
    const { unmount } = render(<RequirementsPanel read={{ state: 'missing' }} chapters={CHAPTERS} />);
    expect(screen.getByText(/还没生成要求清单，在对话里说“提取招标要求”试试/)).toBeTruthy();
    // 空态下没有筛选器（没东西可筛）。
    expect(screen.queryByLabelText('只看未覆盖')).toBeNull();
    unmount();

    render(<RequirementsPanel read={{ state: 'corrupt', raw: '{"items":', error: 'Unexpected end of JSON input' }} chapters={CHAPTERS} />);
    expect(screen.getByText(/无法解析/)).toBeTruthy();
    expect(screen.getByText(/原文件已保留/)).toBeTruthy();
  });

  it('shows a deleted chapter as 章节已删除 instead of a dead jump button', () => {
    const read = readFixture();
    const stray = { ...read.data.items[1], chapterId: '9.9' };
    render(
      <RequirementsPanel
        read={{ ...read, data: { ...read.data, items: [stray] } }}
        chapters={CHAPTERS}
        onJumpChapter={vi.fn()}
      />,
    );
    expect(screen.getByText('章节已删除（9.9）')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '总体架构' })).toBeNull();
  });
});

describe('标书工作台 — 要求清单面板接的是工作区文件', () => {
  it('renders the matrix from input/requirements.json and jumps to the chapter on click', async () => {
    const api = makeApi({ [REQUIREMENTS_FILE]: REQUIREMENTS_JSON });
    (window as any).sparkii = api;
    renderSurface();

    await screen.findByText('章节大纲');
    // 顶栏入口带未覆盖计数（未覆盖 1 + 部分 1 = 2/3）。
    const toggle = await screen.findByRole('button', { name: /要求清单/ });
    expect(toggle.textContent).toContain('2/3');
    expect(await screen.findByText('R-002')).toBeTruthy();
    expect(screen.getByText('R-001')).toBeTruthy();

    const head = await waitFor(() => {
      const node = document.querySelector('[data-chapter-head="3.1"]') as HTMLElement | null;
      if (!node) throw new Error('no chapter head');
      return node;
    });
    const scrollIntoView = vi.fn();
    head.scrollIntoView = scrollIntoView;
    fireEvent.click(screen.getByRole('button', { name: '总体架构' }));
    await waitFor(() => expect(scrollIntoView).toHaveBeenCalledWith({ block: 'start' }));

    // 收面板 → 矩阵消失，正文还在（面板不是页面本体）。
    fireEvent.click(toggle);
    expect(screen.queryByText('R-002')).toBeNull();
    expect(screen.getByText('全文 · 只读')).toBeTruthy();
  });

  it('切会话后迟到的旧会话清单不许盖到新会话上（S4）', async () => {
    const reqJson = (id: string, text: string) => JSON.stringify({
      version: 1,
      source: { file: 'input/招标文件.md', importedAt: 1 },
      items: [{
        id, kind: 'scoring', text, chapterId: '', owner: '',
        status: 'uncovered', evidence: '', note: '',
      }],
    });
    const oldReq = reqJson('R-OLD', '旧会话的清单');
    const newReq = reqJson('R-NEW', '新会话的清单');
    const api = makeApi({ [REQUIREMENTS_FILE]: newReq });
    const originalRead = api.workspaceRead.getMockImplementation()!;
    let resolveOld!: (value: unknown) => void;
    api.workspaceRead.mockImplementation((arg: any) => {
      if (arg?.path === REQUIREMENTS_FILE) {
        if (arg.sessionId === 's1') {
          return new Promise((resolve) => { resolveOld = resolve; });
        }
        if (arg.sessionId === 's2') {
          return Promise.resolve({ ok: true, op: 'read', path: REQUIREMENTS_FILE, content: newReq });
        }
      }
      return originalRead(arg);
    });
    (window as any).sparkii = api;
    const view = renderSurface('s1');
    await screen.findByText('章节大纲');
    await waitFor(() => expect(typeof resolveOld).toBe('function'));

    view.rerender(surfaceElement('s2'));
    expect(await screen.findByText('R-NEW')).toBeTruthy();

    // 旧会话的清单现在才返回：不许覆盖新会话已经显示的要求矩阵。
    await act(async () => {
      resolveOld({ ok: true, op: 'read', path: REQUIREMENTS_FILE, content: oldReq });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.getByText('R-NEW')).toBeTruthy();
    expect(screen.queryByText('R-OLD')).toBeNull();
  });

  it('shows the empty state and never overwrites a broken requirements file', async () => {
    const broken = '{ "items": [ {"id": "R-001", "text": "资质" ';
    const api = makeApi({ [REQUIREMENTS_FILE]: broken });
    (window as any).sparkii = api;
    renderSurface();
    await screen.findByText('章节大纲');

    expect(await screen.findByText(/无法解析/)).toBeTruthy();
    // 读不懂 ≠ 没有要求：工作台不许顺手把用户文件覆盖掉。
    await act(async () => { await Promise.resolve(); });
    expect(api.workspaceWrite.mock.calls.some((c: any[]) => c[0].path === REQUIREMENTS_FILE)).toBe(false);
    expect(api.store.get(REQUIREMENTS_FILE)).toBe(broken);
  });

  it('shows the "extract requirements" hint for a project with no list yet', async () => {
    const api = makeApi();
    (window as any).sparkii = api;
    renderSurface();
    await screen.findByText('章节大纲');
    expect(await screen.findByText(/还没生成要求清单，在对话里说“提取招标要求”试试/)).toBeTruthy();
  });
});

describe('skill 输出约定 — 写文件而不是只回聊天', () => {
  const readSkill = (name: string) => readFileSync(join(SKILL_DIR, name, 'SKILL.md'), 'utf8');

  it('requirements_extract 约定 input/requirements.json 的结构与"不许编造分值"', () => {
    const md = readSkill('requirements_extract');
    expect(md).toContain('input/requirements.json');
    expect(md).toContain('"items"');
    expect(md).toContain('"points"');
    expect(md).toContain('"mandatory"');
    expect(md).toContain('"chapterId"');
    expect(md).toMatch(/不许编造|不编造/);
    expect(md).toMatch(/省略 `points` 字段|省略该字段/);
    // 写文件这条路径必须写明白。
    expect(md).toMatch(/write 工具/);
  });

  it('requirement_check 把 status/evidence 写回同一份清单', () => {
    const md = readSkill('requirement_check');
    expect(md).toContain('input/requirements.json');
    expect(md).toContain('"status"');
    expect(md).toContain('"evidence"');
    expect(md).toMatch(/必须写文件/);
    expect(md).toMatch(/"updatedAt"/);
  });
});
