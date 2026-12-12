import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RadarChatSurface } from '../agents/tender-radar/surface/components/radar-chat-surface.js';
import { RadarList } from '../agents/tender-radar/surface/components/radar-list.js';
import { RadarDetail, type DetailActions } from '../agents/tender-radar/surface/components/radar-detail.js';
import { toolLabel } from '../agents/tender-radar/surface/components/tool-labels.js';
import { DEFAULT_FILTERS, type Filters, type Opportunity } from '../agents/tender-radar/surface/model.js';
import { ConnectorTransport, describeError } from '../agents/tender-radar/surface/api-client.js';
import { TenderRadarError } from '@sparkii/connectors/src/tender-radar/index.js';
import type { TenderDetail } from '@sparkii/connectors';
import type { AgentSurfaceProps, SessionEntry } from '../src/surface/contract.js';

const here = dirname(fileURLToPath(import.meta.url));
const radarDir = resolve(here, '..', 'agents/tender-radar');
const noopActions: AgentSurfaceProps['actions'] = { newSession: vi.fn(), openSession: vi.fn(), startWorkflow: vi.fn(), review: vi.fn(), requestExport: vi.fn(), chooseDocument: vi.fn(), readDocumentBytes: vi.fn() };
const agent = { id: 'tender-radar', name: '招标雷达', surfaceType: 'custom' };

function chatApi() {
  const listeners: Record<string, Set<(payload: unknown) => void>> = {};
  return {
    getChatState: vi.fn(async () => ({ streaming: false, steering: [], followUp: [], contextUsage: null })),
    getChatSession: vi.fn(async () => ({ workspacePath: null, workspaceKind: 'auto' as const })),
    getSettings: vi.fn(async () => ({ chatDetailLevel: 'standard' })),
    getModelOptions: vi.fn(async () => ({ defaultModel: 'deepseek-v4-flash', models: ['deepseek-v4-flash'], provider: 'deepseek', supportsImages: {}, compatibleModels: [] })),
    listThinkingLevels: vi.fn(async () => ['low', 'medium']),
    listAgentSkills: vi.fn(async () => ({ skills: [] })),
    setChatModel: vi.fn(async () => ({ ok: true })),
    setChatThinkingLevel: vi.fn(async () => ({ ok: true })),
    getPathForFile: vi.fn(() => 'C:/tmp/file'),
    promptSession: vi.fn(async () => ({ ok: true })),
    abortChat: vi.fn(async () => ({ ok: true })),
    queueMutate: vi.fn(async () => ({ ok: true })),
    allocateAutoWorkspace: vi.fn(async () => ({ workspacePath: null })),
    on: vi.fn((channel: string, listener: (payload: unknown) => void) => {
      (listeners[channel] ??= new Set()).add(listener);
      return () => { listeners[channel]?.delete(listener); };
    }),
  };
}

function toolEntry(toolName: string, result?: unknown): SessionEntry {
  return { kind: 'tool', id: `tool-${toolName}`, toolName, input: {}, result };
}

function renderChat(entries: SessionEntry[]) {
  const api = chatApi();
  (window as unknown as { sparkii: unknown }).sparkii = api;
  render(
    <RadarChatSurface
      agent={agent}
      sessionId="session-1"
      mode="live"
      session={{ entries, streaming: false, meta: {} }}
      actions={noopActions}
      api={api as never}
    />,
  );
  return api;
}

afterEach(() => cleanup());

describe('radar chat tool labels', () => {
  beforeEach(() => { (window as unknown as { sparkii: unknown }).sparkii = chatApi(); });

  it('labels a radar tool call in product language instead of its internal identifier', async () => {
    renderChat([toolEntry('radar.view.get', { ok: true })]);
    expect(await screen.findByText('查看当前界面')).toBeTruthy();
    expect(screen.queryByText('radar.view.get')).toBeNull();
  });

  it('gives every declared radar tool a Chinese label', async () => {
    const tools = readFileSync(resolve(radarDir, 'agent/tools.yaml'), 'utf8')
      .split('\n')
      .map((line) => /^\s*-\s*([a-z][\w.]*)\s*$/.exec(line)?.[1])
      .filter((name): name is string => Boolean(name));
    const capabilities = readFileSync(resolve(radarDir, 'agent/capabilities.ts'), 'utf8')
      .match(/'[a-z][\w.]*\.[a-z_]+'/g)?.map((entry) => entry.slice(1, -1)) ?? [];
    expect(tools.length).toBeGreaterThan(10);
    expect(new Set(capabilities)).toEqual(new Set(tools));
    for (const tool of tools) {
      const label = toolLabel(tool);
      expect(label, tool).not.toBe(tool);
      expect(label, tool).toMatch(/[\u4e00-\u9fa5]/);
    }
  });

  it('keeps unknown platform tools visible under their own name', () => {
    expect(toolLabel('bash')).toBe('bash');
  });
});

function teamItem(id: string, title: string): Opportunity {
  return { id, title, kind: 'manual', buyer: '', region: '广州', category: '直饮水', publishedAt: '', updatedAt: '', version: 1, sources: [], summary: '', hasDetail: false, privacy: 'team' };
}

function renderList(options: { items: Opportunity[]; filters?: Partial<Filters>; counts?: { total: number; strong: number; dueWithin7d: number; following: number } }) {
  const setFilters = vi.fn();
  const onManual = vi.fn();
  render(<RadarList
    items={options.items}
    counts={options.counts}
    filters={{ ...DEFAULT_FILTERS, ...options.filters }}
    setFilters={setFilters}
    loading={false}
    error={null}
    offline={false}
    onRefresh={vi.fn()}
    onOpen={vi.fn()}
    onManual={onManual}
  />);
  return { setFilters, onManual };
}

describe('radar list empty states', () => {
  it('invites the first opportunity instead of offering to clear filters when nothing is loaded', () => {
    const { onManual } = renderList({ items: [] });
    expect(screen.getByText('还没有商机')).toBeTruthy();
    expect(screen.getByText(/手动录入/)).toBeTruthy();
    expect(screen.queryByText('暂无符合条件的商机')).toBeNull();
    expect(screen.queryByRole('button', { name: '清除筛选' })).toBeNull();
    fireEvent.click(screen.getAllByRole('button', { name: '手动添加商机' }).at(-1)!);
    expect(onManual).toHaveBeenCalledOnce();
  });

  it('tells the user their own opportunities live on this machine when 我的 is empty', () => {
    renderList({ items: [], filters: { scope: 'private', q: '直饮水' } });
    expect(screen.getByText('还没有我的商机')).toBeTruthy();
    expect(screen.getByText(/只保存在本机/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: '清除筛选' })).toBeNull();
  });

  it('keeps the clear-filters action when rows exist but the filters exclude them', () => {    const { setFilters } = renderList({ items: [], counts: { total: 7, strong: 2, dueWithin7d: 1, following: 0 } });
    expect(screen.getByText('暂无符合条件的商机')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '清除筛选' }));
    expect(setFilters).toHaveBeenCalledWith(expect.objectContaining({ q: '', category: 'all', band: 'all' }));
  });

  it('lets a truncated row title be read in full', () => {
    const title = '某某市某某区某某街道办事处二〇二六年度直饮水设备采购及安装维保服务项目（含三年换蕊）';
    renderList({ items: [teamItem('T-long', title)] });
    expect(screen.getByText(title).getAttribute('title')).toBe(title);
  });
});

describe('radar error copy', () => {
  it('keeps a human sentence written by the service unchanged', () => {
    expect(describeError(new Error('团队详评与当前商机版本不一致，请刷新后重试'))).toBe('团队详评与当前商机版本不一致，请刷新后重试');
    expect(describeError(new Error('disk unavailable'))).toBe('disk unavailable');
  });

  it('never shows an internal error code or "unhandled" as the message', () => {
    for (const raw of ['unhandled', 'CONNECTOR_DENIED', 'CONNECTOR_ERROR', 'TRANSPORT_ERROR']) {
      const text = describeError(new Error(raw));
      expect(text, raw).not.toBe(raw);
      expect(text, raw).toMatch(/[\u4e00-\u9fa5]/);
    }
    expect(describeError('unhandled')).not.toBe('unhandled');
  });

  it('names the consequence for the codes the user can act on', () => {
    expect(describeError(new TenderRadarError('QUOTA_EXCEEDED', 'QUOTA_EXCEEDED'))).toMatch(/额度/);
    expect(describeError(new TenderRadarError('AUTHENTICATION_REQUIRED', 'AUTHENTICATION_REQUIRED'))).toMatch(/重新登录/);
    expect(describeError(new TenderRadarError('SERVICE_UNAVAILABLE', 'SERVICE_UNAVAILABLE'))).toMatch(/网络|稍后/);
  });

  it('renders 403 as a permission statement without naming a role', () => {
    const copy = describeError(new TenderRadarError('FORBIDDEN', 'CONNECTOR_FORBIDDEN'));
    expect(copy).toContain('无权限');
    expect(copy).not.toMatch(/管理员|销售|角色/);
  });

  it('maps a bare HTTP 403 to FORBIDDEN instead of a generic transport error', async () => {
    const transport = new ConnectorTransport({
      connectorRequest: async () => ({ ok: false, status: 403, error: { code: 'HTTP_ERROR', status: 403, message: 'forbidden' } }),
    } as never);
    await expect(transport.request({ method: 'PUT', path: '/v1/config/tenant', json: {} }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

const teamTender: TenderDetail = {
  id: 'T-1', title: '某园区直饮水设备采购', kind: 'manual', buyer: '某园区管委会', region: '深圳', category: '直饮水',
  publishedAt: '2026-11-20T00:00:00Z', updatedAt: '2026-11-20T00:00:00Z', version: 1, sources: [], summary: '', hasDetail: false, privacy: 'team',
  attachments: [{ id: 'A-1', name: '演示需求.pdf', contentType: 'application/pdf', size: 2048, parseStatus: 'parsed' }], versions: [],
};

function detailActions(overrides: Partial<DetailActions> = {}): DetailActions {
  const noop = vi.fn();
  return {
    generate: noop, cancel: noop, export: noop, share: noop, claim: noop, status: noop, feedback: noop, createBid: noop,
    saveNote: vi.fn(async () => undefined), deleteNote: vi.fn(async () => undefined),
    loadOriginal: vi.fn(async () => ({ tenderId: 'T-1', pages: [] })), loadTimeline: vi.fn(async () => []), loadCases: vi.fn(async () => []),
    readAttachment: vi.fn(async () => ({ name: '演示需求.pdf', bytes: new Uint8Array([1, 2, 3]) })),
    openAttachment: vi.fn(async () => undefined), saveAttachment: vi.fn(async () => undefined),
    loadContact: vi.fn(async () => ({})), deleteContact: vi.fn(async () => undefined), openBidAvailable: true,
    ...overrides,
  } as DetailActions;
}

function renderDetail(actions: DetailActions) {
  render(<RadarDetail
    item={teamTender}
    items={[teamTender]}
    notes={[]}
    analysis={null}
    progress={null}
    busy={false}
    error={null}
    onError={vi.fn()}
    onSelect={vi.fn()}
    actions={actions}
    localContactAvailable={false}
  />);
}

describe('radar attachment reading feedback', () => {
  it('marks the row it is reading and disables the row actions while bytes arrive', async () => {
    let finish!: (value: { name: string; bytes: Uint8Array }) => void;
    const actions = detailActions({ readAttachment: vi.fn(() => new Promise((resolve) => { finish = resolve; })) });
    renderDetail(actions);
    fireEvent.click(screen.getByRole('tab', { name: '附件' }));
    const row = await screen.findByTestId('attachment-row');
    fireEvent.click(screen.getByRole('button', { name: '预览' }));
    await waitFor(() => expect(row.getAttribute('aria-busy')).toBe('true'));
    expect(screen.getByText(/正在读取/)).toBeTruthy();
    expect((screen.getByRole('button', { name: '下载' }) as HTMLButtonElement).disabled).toBe(true);
    finish({ name: '演示需求.pdf', bytes: new Uint8Array([1, 2, 3]) });
    await waitFor(() => expect(row.getAttribute('aria-busy')).toBeNull());
    expect(screen.queryByText(/正在读取/)).toBeNull();
  });
});
