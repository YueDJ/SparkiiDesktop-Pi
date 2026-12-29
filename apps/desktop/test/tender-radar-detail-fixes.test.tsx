/**
 * 详情页五条修复（2026-12-15 第四轮 owner 真机反馈）：
 *
 *  ① 原生弹窗 → APP 内模态：写操作在渲染层先问，**确认前宿主一次都没被调用**；
 *     `electron/main/**` 里 `showMessageBox` 调用数为 0（原生只留 open/save）。
 *  ② 详评正文的 GFM 表格：管道表、`|---|---|`、`[9][10]` 引用标记都渲染成 `<table>`，
 *     DOM 里不再出现字面 `|---`。
 *  ③ 详情页主内容按分辨率封顶 + 居中（CSS 契约，四档真机测量见报告）。
 *  ④ 「团队详评」区就地有生成入口：空态生成 / 失败态重试 / 部分结果补齐；
 *     右栏保留的那颗不再是主按钮，两处文案不再互相矛盾。
 *  ⑤ 认领人只有 id 时显示「某成员」、id 进 title；DOM 里不出现 UUID 形态的可见文本。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TenderRadarMockTransport } from '../../../packages/connectors/src/tender-radar/index.js';
import TenderRadarSurface from '../agents/tender-radar/surface/index.js';
import { ApprovalInboxProvider } from '../src/trust/ApprovalInbox.js';
import { RadarApi } from '../agents/tender-radar/surface/api-client.js';
import { PersonalStore } from '../agents/tender-radar/surface/personal-store.js';
import { RadarDetail, type DetailActions } from '../agents/tender-radar/surface/components/radar-detail.js';
import { Markdown } from '@sparkii/ui';
import { GENERATE_CONFIRM_NOTE, claimDisplay, followersOf, writeConfirmCopy } from '../agents/tender-radar/surface/model.js';
import { installMemoryStorage } from './fixtures/memory-storage.js';
import type { AgentSurfaceProps } from '../src/surface/contract.js';
import type { Analysis, TenderDetail } from '@sparkii/connectors';

const here = dirname(fileURLToPath(import.meta.url));
const DESKTOP = resolve(here, '..');
const UUID = '8f3c2a10-5d4b-4c9e-9a71-6b2c0d9e4f11';
const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/* ------------------------------------------------------------------ *
 * ① 原生弹窗：主进程里一次都不许有 messagebox
 * ------------------------------------------------------------------ */

function sourcesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return sourcesUnder(full);
    return /\.(?:ts|tsx|mts|cts)$/.test(name) ? [full] : [];
  });
}

describe('① 原生弹窗：主进程只剩系统文件对话框', () => {
  const files = sourcesUnder(resolve(DESKTOP, 'electron/main'));

  it('never calls dialog.showMessageBox anywhere in the main process', () => {
    const offenders = files
      .filter((file) => /\.showMessageBox\s*\(/.test(readFileSync(file, 'utf8')))
      .map((file) => file.slice(DESKTOP.length + 1));
    expect(offenders).toEqual([]);
  });

  it('keeps only open/save native dialogs as the系统能力 whitelist', () => {
    const allowed = new Set(['dialog.showOpenDialog', 'dialog.showSaveDialog', 'showOpenDialog', 'showSaveDialog']);
    const offenders: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      for (const match of text.matchAll(/dialog\s*\.\s*([A-Za-z]+)\s*\(/g)) {
        if (!allowed.has(`dialog.${match[1]}`)) offenders.push(`${file.slice(DESKTOP.length + 1)}: dialog.${match[1]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('no longer wires a native confirm provider into the external-service hub', () => {
    const registry = readFileSync(resolve(DESKTOP, 'electron/main/external-service-registry.ts'), 'utf8');
    expect(registry).not.toMatch(/confirmAction\s*:/);
    expect(registry).not.toMatch(/from 'electron'/);
  });
});

/* ------------------------------------------------------------------ *
 * 渲染层宿主（真 surface + 假平台）
 * ------------------------------------------------------------------ */

const noopActions: AgentSurfaceProps['actions'] = { newSession: vi.fn(), openSession: vi.fn(), startWorkflow: vi.fn(), review: vi.fn(), requestExport: vi.fn(), chooseDocument: vi.fn(), readDocumentBytes: vi.fn() };
const props: AgentSurfaceProps = {
  agent: { id: 'tender-radar', name: '招标雷达', surfaceType: 'custom' },
  sessionId: null, mode: 'live', session: { entries: [], streaming: false, meta: {} }, actions: noopActions,
};

function memoryStore() {
  const files = new Map<string, string>();
  const sealedValues = new Map<string, string>();
  let queue: Promise<unknown> = Promise.resolve();
  const agentData = {
    read: async (_agent: string, path: string) => files.has(path) ? { ok: true as const, content: files.get(path)! } : { ok: false as const, error: { code: 'NOT_FOUND', message: 'missing' } },
    mutate: async (_agent: string, path: string, _principal: unknown, mutate: (current: string | undefined) => string) => {
      const work = queue.then(() => { const content = mutate(files.get(path)); files.set(path, content); return { ok: true as const, content }; });
      queue = work.catch(() => undefined);
      return work;
    },
    seal: async (_agent: string, value: string) => { sealedValues.set(`ref-${sealedValues.size + 1}`, value); return { ok: true as const, ref: `ref-${sealedValues.size}` }; },
    deleteSealed: vi.fn(async () => ({ ok: true as const })),
  };
  return new PersonalStore({
    agentDataRead: async (_agent, path) => files.has(path) ? { ok: true, content: files.get(path)! } : { ok: false, status: 404, error: 'missing' },
    agentDataWrite: async (_agent, path, content) => { files.set(path, content); return { ok: true } as const; },
    agentDataSeal: async (_agent, value) => { sealedValues.set(`ref-${sealedValues.size + 1}`, value); return { ok: true as const, ref: `ref-${sealedValues.size}` }; },
    agentDataUnseal: async (_agent, ref) => sealedValues.has(ref) ? { ok: true, value: sealedValues.get(ref)! } : { ok: false, error: 'missing' },
    agentDataDeleteSealed: agentData.deleteSealed,
    connectorLocalAction: async () => ({ ok: true as const, data: { revision: 1 } }),
  });
}

function mockWindow() {
  const listeners: Record<string, Set<(payload: unknown) => void>> = {};
  const sparkii = {
    createSession: vi.fn(async () => ({ ok: true as const, sessionId: `session-${Math.random()}` })),
    promptSession: vi.fn(async () => ({ ok: true as const })), abortChat: vi.fn(async () => ({ ok: true as const })),
    isolateSession: vi.fn(async () => ({ ok: true as const })), connectorValidateTarget: vi.fn(async () => ({ ok: true as const })),
    connectorGetConfig: vi.fn(async () => ({ ok: true as const, configured: true, mode: 'live' as const })),
    connectorSaveConfig: vi.fn(async () => ({ ok: true as const, configured: true, mode: 'live' as const })),
    connectorLocalAction: vi.fn(async () => ({ ok: true as const, data: { revision: 1 } })),
    openAgentWithContext: vi.fn(async () => ({ ok: true as const, sessionId: 'bid-session' })),
    openAgentSession: vi.fn(async () => ({ ok: true as const })),
    bidImportTender: vi.fn(async () => ({ ok: true as const, sessionId: 'bid-session', projectId: 'bid-1', workspacePath: 'C:/ws/bid', importedMaterials: 0, reused: false })),
    bidImportLookup: vi.fn(async () => null), bidImportLookupBatch: vi.fn(async () => ({})),
    openChatSession: vi.fn(async () => ({ entries: [] as unknown[] })),
    on: vi.fn((channel: string, listener: (payload: unknown) => void) => { (listeners[channel] ??= new Set()).add(listener); return () => { listeners[channel]?.delete(listener); }; }),
    completeText: vi.fn(),
    getChatState: vi.fn(async () => ({ streaming: false, steering: [], followUp: [], contextUsage: null })),
    getChatSession: vi.fn(async () => ({ workspacePath: 'C:/ws/radar', workspaceKind: 'auto' as const })),
    getSettings: vi.fn(async () => ({ chatDetailLevel: 'standard' })),
    getModelOptions: vi.fn(async () => ({ defaultModel: 'deepseek-v4-flash', models: ['deepseek-v4-flash'], provider: 'deepseek', supportsImages: {}, compatibleModels: [] })),
    listThinkingLevels: vi.fn(async () => ['low', 'medium']), listAgentSkills: vi.fn(async () => ({ skills: [] })),
    setChatModel: vi.fn(async () => ({ ok: true as const })), setChatThinkingLevel: vi.fn(async () => ({ ok: true as const })), setChatTitle: vi.fn(async () => ({ ok: true as const })),
    queueMutate: vi.fn(async () => ({ ok: true as const, steering: [], followUp: [] })), allocateAutoWorkspace: vi.fn(async () => ({ workspacePath: 'C:/ws/radar' })),
    getPathForFile: vi.fn(() => 'C:/tmp/file'),
    agentDataRead: vi.fn(async () => ({ ok: false as const, error: 'missing' })), agentDataWrite: vi.fn(async () => ({ ok: true as const })),
    openAttachmentFile: vi.fn(async () => ({ ok: true as const, path: 'C:/tmp/x' })),
    listPendingApprovals: vi.fn(async () => []), decideApproval: vi.fn(async () => ({ ok: true as const, status: 'approved' as const })),
  };
  (window as unknown as { sparkii: unknown }).sparkii = sparkii;
  return sparkii;
}

function renderSurface() {
  const api = (window as unknown as { sparkii: never }).sparkii;
  const view = render(<ApprovalInboxProvider api={api}><TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} /></ApprovalInboxProvider>);
  fireEvent.click(screen.getByRole('button', { name: '打开聊天' }));
  return view;
}

let transport: TenderRadarMockTransport;
let store: PersonalStore;

beforeEach(() => {
  installMemoryStorage();
  mockWindow();
  transport = new TenderRadarMockTransport();
  store = memoryStore();
});
afterEach(cleanup);

const writeRequests = () => transport.requests.filter((request) => request.method !== 'GET');

async function openDemoTender(): Promise<void> {
  renderSurface();
  fireEvent.click(await screen.findByText('[演示] 某园区直饮水设备采购'));
  await waitFor(() => expect(transport.requests.some((request) => request.path === '/v1/tenders/demo-tender-001')).toBe(true));
  await screen.findByTestId('claim-toggle');
}

describe('① APP 内确认：确认前宿主一次都没被调用', () => {
  it('opens an in-app modal for 认领 and only calls the host after 确认认领', async () => {
    await openDemoTender();
    fireEvent.click(screen.getByTestId('claim-toggle'));

    const dialog = await screen.findByRole('dialog', { name: '认领并跟进' });
    expect(within(dialog).getByTestId('write-confirm-body').textContent).toContain('认领');
    // 确认前：宿主一次写调用都没有（背景读请求可能还在飞，所以只钉写动作与 /claim 本身）。
    expect(writeRequests()).toEqual([]);
    expect(transport.requests.some((request) => request.path.endsWith('/claim'))).toBe(false);

    fireEvent.click(within(dialog).getByRole('button', { name: '确认认领' }));
    await waitFor(() => expect(transport.requests.some((request) => request.method === 'POST' && request.path.endsWith('/claim'))).toBe(true));
  });

  it('opens an in-app modal for a team status change instead of writing straight through', async () => {
    await openDemoTender();
    fireEvent.change(screen.getByRole('combobox', { name: '商机状态' }), { target: { value: 'paused' } });

    const dialog = await screen.findByRole('dialog', { name: '更新跟进状态' });
    expect(within(dialog).getByTestId('write-confirm-body').textContent).toContain('已暂停');
    expect(writeRequests()).toEqual([]);
    // GET /v1/analyses/:id/status is the read-only progress hydrate; only a write to the tender status is forbidden here.
    expect(transport.requests.some((request) => request.method !== 'GET' && request.path.endsWith('/status'))).toBe(false);

    fireEvent.click(within(dialog).getByRole('button', { name: '确认更新' }));
    await waitFor(() => expect(transport.requests.some((request) => request.method === 'POST' && request.path.endsWith('/status'))).toBe(true));
  });

  it('opens the in-app cost modal for 生成详评 and sends nothing before 确认并生成', async () => {
    await openDemoTender();
    const analyses = () => transport.requests.filter((request) => request.path.endsWith('/analyses') && request.method === 'POST').length;
    fireEvent.click(screen.getByTestId('generate-detail'));
    const dialog = await screen.findByRole('dialog', { name: '重新生成团队详评' });
    expect(analyses()).toBe(0);
    fireEvent.click(within(dialog).getByRole('button', { name: '确认并生成' }));
    await waitFor(() => expect(analyses()).toBe(1));
  });

  it('says 新建分析 where the old copy said 更新团队商机记录', () => {
    const generate = GENERATE_CONFIRM_NOTE;
    expect(generate).toContain('新建一次团队详评分析');
    expect(generate).not.toContain('更新团队商机记录');
    for (const intent of ['claim', 'release', 'status', 'feedback', 'export', 'cancel-analysis'] as const) {
      const copy = writeConfirmCopy(intent, { item: { title: '某商机' }, status: 'paused' });
      expect(copy.title.length).toBeGreaterThan(0);
      expect(copy.body).not.toContain('更新团队商机记录');
      expect(copy.confirmLabel.startsWith('确认')).toBe(true);
    }
    expect(writeConfirmCopy('feedback').body).toContain('不改商机记录');
    expect(writeConfirmCopy('status', { status: 'paused' }).body).toContain('不新建分析');
  });
});

/* ------------------------------------------------------------------ *
 * ② Markdown 表格
 * ------------------------------------------------------------------ */

/** 真机回包形状：正常的两行表格 + 被压成一行的 `|---|---|`，另带引用标记。 */
const REPORT_MARKDOWN = [
  '**结论**：本项目可跟，依据如下。',
  '',
  '| 依据 | 说明 |',
  '|---|---|',
  '| `GB 50015` | **强制**条款，需核对 |',
  '| 口径 | 详见 [9][10] |',
  '',
  '被压成一行的整行占位：',
  '',
  '|（依据不足，需核实）|---|---|',
].join('\n');

describe('② 详评正文的 GFM 表格', () => {
  it('renders pipe tables (including a collapsed |---|---| line) as <table>, never as literal |---', () => {
    const { container } = render(<Markdown text={REPORT_MARKDOWN} />);
    const tables = container.querySelectorAll('table');
    // 一段正常表格 + 一段被压成一行的占位表（后者以前会原样印出 `|---`）。
    expect(tables.length).toBeGreaterThanOrEqual(2);
    expect(container.textContent).not.toContain('|---');
    expect(container.querySelectorAll('th').length).toBeGreaterThanOrEqual(3);
    expect(container.querySelectorAll('td').length).toBeGreaterThanOrEqual(2);
    // 单元格内的行内代码与加粗照常渲染。
    expect(container.querySelector('td code')?.textContent).toBe('GB 50015');
    expect(container.querySelector('td strong')?.textContent).toBe('强制');
    // 引用标记按原文保留，不被表格吃字。
    expect(container.textContent).toContain('[9][10]');
  });

  it('keeps empty cells and placeholder rows inside a scroll container', () => {
    const { container } = render(<Markdown text={'| 空 | 占位 |\n|---|---|\n|  |（依据不足，需核实） |'} />);
    const wrap = container.querySelector('[data-testid="md-table-wrap"]');
    expect(wrap).toBeTruthy();
    expect(wrap?.querySelector('table')).toBeTruthy();
    expect(wrap?.querySelectorAll('td')).toHaveLength(2);
    expect(container.textContent).not.toContain('|---');
  });

  it('keeps the GFM alignment markers working', () => {
    const { container } = render(<Markdown text={'| 左 | 中 | 右 |\n|:---|:---:|---:|\n| a | b | c |'} />);
    const header = container.querySelectorAll('th');
    expect(header).toHaveLength(3);
    expect(header[0]?.style.textAlign).toBe('left');
    expect(header[1]?.style.textAlign).toBe('center');
    expect(header[2]?.style.textAlign).toBe('right');
    expect((container.querySelector('td') as HTMLTableCellElement).style.textAlign).toBe('left');
  });

  it('leaves ordinary prose and fenced code untouched', () => {
    const text = '正文里写 a | b 不是表格\n\n```\n| 不是 | 表格 |\n|---|---|\n```\n';
    const { container } = render(<Markdown text={text} />);
    expect(container.querySelector('table')).toBeNull();
    expect(container.querySelector('pre')?.textContent).toContain('|---|---|');
  });
});

/* ------------------------------------------------------------------ *
 * ③ 宽屏：CSS 契约（真机四档测量见报告）
 * ------------------------------------------------------------------ */

describe('③ 详评主内容封顶 + 居中', () => {
  const CSS = readFileSync(resolve(DESKTOP, 'agents/tender-radar/surface/radar.css'), 'utf8');
  const rule = (selector: string): string => {
    const match = CSS.match(new RegExp(`${selector.replace('.', '\\.')}\\s*\\{([^}]*)\\}`));
    return match?.[1] ?? '';
  };

  it('caps the detail content and centres it instead of letting it fill 1920', () => {
    expect(rule('.detail-view')).toMatch(/max-width\s*:\s*1680px/);
    expect(rule('.detail-view')).toMatch(/margin\s*:\s*0 auto/);
  });

  it('lets the report body use the available width below the cap (no 960px letterbox)', () => {
    const wrap = rule('.report-wrap');
    expect(wrap).toMatch(/max-width\s*:\s*none/);
    expect(wrap).toMatch(/margin\s*:\s*0 auto/);
    expect(wrap).not.toMatch(/max-width\s*:\s*960px/);
  });

  it('keeps the fact strip and judgement side by side at wide widths', () => {
    expect(CSS).toMatch(/\.decision-body\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s*340px/);
    expect(CSS).toMatch(/\.fact-strip\s*\{[^}]*grid-template-columns:\s*1\.15fr/);
  });
});

/* ------------------------------------------------------------------ *
 * ④ 「团队详评」区的就地生成入口（RadarDetail 单测）
 * ------------------------------------------------------------------ */

const BASE: TenderDetail = {
  id: 'T-gen', title: '详评入口商机', kind: 'announcement', buyer: '某采购人', region: '深圳', category: '系统集成',
  publishedAt: '2026-12-01T00:00:00+08:00', updatedAt: '2026-12-11T18:20:00+08:00', version: 1,
  sources: [], summary: '平台摘要', hasDetail: false, privacy: 'team', attachments: [], versions: [], facts: {},
} as unknown as TenderDetail;

function detailActions(): DetailActions {
  return {
    generate: vi.fn(), cancel: vi.fn(), export: vi.fn(), share: vi.fn(), claim: vi.fn(), status: vi.fn(),
    feedback: vi.fn(), saveNote: vi.fn(async () => undefined), deleteNote: vi.fn(async () => undefined),
    loadOriginal: vi.fn(async () => ({ tenderId: BASE.id, pages: [] })), loadTimeline: vi.fn(async () => []),
    loadCases: vi.fn(async () => ({ items: [], total: 0 })),
    readAttachment: vi.fn(async () => ({ name: 'x', bytes: new Uint8Array() })),
    openAttachment: vi.fn(async () => undefined), saveAttachment: vi.fn(async () => undefined),
    loadContact: vi.fn(async () => ({})), deleteContact: vi.fn(async () => undefined),
  };
}

function renderDetail(extra: { analysis?: Analysis | null; progress?: never; actions?: DetailActions } = {}) {
  const actions = extra.actions ?? detailActions();
  const item = { ...BASE, hasDetail: Boolean(extra.analysis) } as TenderDetail;
  const view = render(<RadarDetail
    item={item} items={[item]} notes={[]} analysis={extra.analysis ?? null} progress={null}
    busy={false} error={null} onError={vi.fn()} onSelect={vi.fn()} actions={actions} localContactAvailable={false}
  />);
  fireEvent.click(screen.getByRole('tab', { name: '团队详评' }));
  return { actions, view };
}

function analysisOf(overrides: Partial<Analysis> = {}): Analysis {
  return {
    analysisId: 'A-1', tenderId: BASE.id, tenderVersion: 1, type: 'team', status: 'succeeded', version: 3,
    visibility: 'team', summary: '', rubricVersion: 'r', modelVersion: 'm', triggeredBy: 'u',
    createdAt: '2026-12-11T18:20:00+08:00', completedAt: '2026-12-11T18:20:00+08:00', citations: [],
    sections: [{ number: 1, title: '资格符合性', markdown: '本项目要求系统集成二级资质。', citations: [] }],
    ...overrides,
  } as unknown as Analysis;
}

describe('④ 详评区就地生成入口', () => {
  it('offers 生成团队详评 inside the empty 团队详评 panel and it opens the same action', () => {
    const { actions } = renderDetail();
    const panel = document.getElementById('radar-panel-team') as HTMLElement;
    const inPlace = within(panel).getByTestId('team-generate');
    expect(inPlace.textContent).toContain('生成团队详评');
    expect(inPlace.className).toContain('primary');
    fireEvent.click(inPlace);
    expect(actions.generate).toHaveBeenCalledTimes(1);

    // 右栏那颗仍是同一个小按钮（不是第二颗主按钮），且文案不再说“入口在右栏”。
    const rail = screen.getByTestId('generate-detail');
    expect(rail.className).not.toContain('primary');
    expect(document.body.textContent).not.toContain('生成入口在右栏');
    cleanup();
  });

  it('offers 重试 in the failed state', () => {
    const actions = detailActions();
    const item = { ...BASE, hasDetail: true } as TenderDetail;
    render(<RadarDetail
      item={item} items={[item]} notes={[]} analysis={null}
      progress={{ analysisId: 'A-1', tenderId: BASE.id, status: 'failed', stage: 'generating_report', progress: 40, updatedAt: '2026-12-11T18:20:00+08:00' } as never}
      busy={false} error={null} onError={vi.fn()} onSelect={vi.fn()} actions={actions} localContactAvailable={false}
    />);
    fireEvent.click(screen.getByRole('tab', { name: '团队详评' }));
    const retry = screen.getByTestId('team-generate');
    expect(retry.textContent).toContain('重试');
    fireEvent.click(retry);
    expect(actions.generate).toHaveBeenCalledTimes(1);
    cleanup();
  });

  it('offers 补齐缺失 for a partial report', () => {
    const actions = detailActions();
    const item = { ...BASE, hasDetail: true } as TenderDetail;
    render(<RadarDetail
      item={item} items={[item]} notes={[]}
      analysis={analysisOf({ partial: true, warnings: [{ code: 'announcement_content_gaps' }] as never })}
      progress={null} busy={false} error={null} onError={vi.fn()} onSelect={vi.fn()} actions={actions} localContactAvailable={false}
    />);
    fireEvent.click(screen.getByRole('tab', { name: '团队详评' }));
    const fill = screen.getByTestId('team-generate');
    expect(fill.textContent).toContain('补齐缺失');
    fireEvent.click(fill);
    expect(actions.generate).toHaveBeenCalledTimes(1);
    cleanup();
  });

  it('keeps exactly one primary control for the same generate action in the view', () => {
    renderDetail();
    const primaryGenerates = [...document.querySelectorAll('.btn.primary')]
      .filter((node) => node.getAttribute('data-testid') === 'team-generate');
    expect(primaryGenerates).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------ *
 * ⑤ 认领人只有 id 时：显示「某成员」，id 只进 title
 * ------------------------------------------------------------------ */

describe('⑤ 认领人显示', () => {
  const claimed = (overrides: Record<string, unknown>) => ({
    ...BASE, hasDetail: true, claim: { userId: UUID, claimedAt: '2026-12-12T09:00:00+08:00', ...overrides },
    followUp: { status: 'following', updatedAt: '2026-12-12T09:00:00+08:00' },
  } as unknown as TenderDetail);

  it('shows 某成员 with the id in title when claim.userName is missing', () => {
    const item = claimed({});
    expect(followersOf(item as never, []).find((row) => row.key === 'claim')).toMatchObject({ value: '某成员' });
    render(<RadarDetail item={item} items={[item]} notes={[]} analysis={analysisOf()} progress={null} busy={false} error={null} onError={vi.fn()} onSelect={vi.fn()} actions={detailActions()} localContactAvailable={false} />);
    const row = document.querySelector('[data-who="claim"]') as HTMLElement;
    expect(row.textContent).toContain('某成员');
    expect(row.getAttribute('title')).toContain(UUID);
    // 可见文本里不许出现 UUID（title 不算可见文本）。
    expect(document.body.textContent ?? '').not.toMatch(UUID_PATTERN);
    expect(screen.getByTestId('next-reason').textContent).not.toMatch(UUID_PATTERN);
  });

  it('treats a UUID echoed in userName as “no display name” instead of printing it', () => {
    const item = claimed({ userName: UUID });
    expect(claimDisplay(item.claim)).toMatchObject({ value: '某成员' });
    expect(claimDisplay(item.claim).title).toContain(UUID);
    expect(claimDisplay({ userId: UUID, userName: '王工' })).toMatchObject({ value: '王工' });
    render(<RadarDetail item={item} items={[item]} notes={[]} analysis={analysisOf()} progress={null} busy={false} error={null} onError={vi.fn()} onSelect={vi.fn()} actions={detailActions()} localContactAvailable={false} />);
    expect(document.body.textContent ?? '').not.toMatch(UUID_PATTERN);
    expect((document.querySelector('[data-who="claim"]') as HTMLElement).textContent).toContain('某成员');
  });
});
