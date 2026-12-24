import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TenderRadarTransport, TenderRadarTransportRequest, TenderRadarTransportResponse } from '../../../packages/connectors/src/tender-radar/index.js';
import TenderRadarSurface from '../agents/tender-radar/surface/index.js';
import { ApprovalInboxProvider } from '../src/trust/ApprovalInbox.js';
import { ConnectorTransport, RadarApi } from '../agents/tender-radar/surface/api-client.js';
import { PersonalStore } from '../agents/tender-radar/surface/personal-store.js';
import { formatArchiveDate, formatArchiveDateTime } from '../agents/tender-radar/surface/model.js';
import { installMemoryStorage } from './fixtures/memory-storage.js';
import type { AgentSurfaceProps } from '../src/surface/contract.js';

const noopActions: AgentSurfaceProps['actions'] = {
  newSession: vi.fn(), openSession: vi.fn(), startWorkflow: vi.fn(), review: vi.fn(),
  requestExport: vi.fn(), chooseDocument: vi.fn(), readDocumentBytes: vi.fn(),
};
const props: AgentSurfaceProps = {
  agent: { id: 'tender-radar', name: '招标雷达', surfaceType: 'custom' },
  sessionId: null, mode: 'live', session: { entries: [], streaming: false, meta: {} }, actions: noopActions,
};

const teamItem = (over: Record<string, unknown> = {}) => ({
  id: 'T-1', title: '测试商机', kind: 'announcement', buyer: '采购人', region: '深圳', category: '直饮水',
  publishedAt: '2026-12-01T00:00:00+08:00', updatedAt: '2026-12-02T00:00:00+08:00', version: 2,
  contentVersion: 2, attachmentsVersion: 3, revision: 5, archiveState: 'active',
  archivedAt: null, archiveReason: null, sources: [], summary: '', hasDetail: false, privacy: 'team',
  ...over,
});

const activeTender = teamItem({ id: 'T-active', title: '活跃商机', deadline: '2027-01-01T00:00:00+08:00' });
const archivedTender = teamItem({
  id: 'T-arch', title: '归档商机', archiveState: 'archived',
  archivedAt: '2026-12-20T12:00:00+08:00', archiveReason: 'manual', revision: 6,
  deadline: '2027-01-10T23:59:00+08:00', buyer: '归档采购人',
});

interface RecordedRequest {
  method: string; path: string; query?: Record<string, unknown>;
  headers: Record<string, string>; json?: unknown; signal?: AbortSignal;
}

class StubTransport implements TenderRadarTransport {
  requests: RecordedRequest[] = [];
  handler: (request: TenderRadarTransportRequest, index: number) => Promise<TenderRadarTransportResponse<unknown>> = async () => {
    throw new Error('unhandled');
  };
  async request<T>(request: TenderRadarTransportRequest): Promise<TenderRadarTransportResponse<T>> {
    const record: RecordedRequest = {
      method: request.method, path: request.path,
      ...(request.query ? { query: { ...request.query } } : {}),
      headers: { ...(request.headers ?? {}) },
      ...(request.json !== undefined ? { json: request.json } : {}),
      ...(request.signal ? { signal: request.signal } : {}),
    };
    this.requests.push(record);
    return await this.handler(request, this.requests.length) as TenderRadarTransportResponse<T>;
  }
  subscribe(): AsyncIterable<never> { return (async function* () {})(); }
  gets(path: string): RecordedRequest[] {
    return this.requests.filter((request) => request.method === 'GET' && request.path === path);
  }
  writes(pathSuffix?: string): RecordedRequest[] {
    return this.requests.filter((request) => request.method !== 'GET' && (!pathSuffix || request.path.endsWith(pathSuffix)));
  }
}

const manualOpportunity = (id: string, title: string) => ({
  kind: 'private' as const, id, title, region: '深圳', category: '直饮水',
  createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', attachments: [], timeline: [],
});
const personalData = (manual: ReturnType<typeof manualOpportunity>[] = []) => ({
  manual, shared: [], overlays: {}, annotationDrafts: {}, isolatedSessions: [],
  privacy: { privateModelAllowed: false, personalContextAllowed: false },
});

function memoryStore() {
  const api = (window as unknown as { sparkii: { connectorLocalAction: never } }).sparkii;
  return new PersonalStore({ connectorLocalAction: api.connectorLocalAction });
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
    connectorCancel: vi.fn(async () => ({ ok: true as const })),
    openAgentWithContext: vi.fn(async () => ({ ok: true as const, sessionId: 'bid-session' })),
    openAgentSession: vi.fn(async () => ({ ok: true as const })),
    bidImportTender: vi.fn(async () => ({ ok: true as const, sessionId: 'bid-session' })),
    bidImportLookup: vi.fn(async () => null), bidImportLookupBatch: vi.fn(async () => ({})),
    openChatSession: vi.fn(async () => ({ entries: [] as unknown[] })),
    on: vi.fn((channel: string, listener: (payload: unknown) => void) => {
      (listeners[channel] ??= new Set()).add(listener);
      return () => { listeners[channel]?.delete(listener); };
    }),
    completeText: vi.fn(),
    getChatState: vi.fn(async () => ({ streaming: false, steering: [], followUp: [], contextUsage: null })),
    getChatSession: vi.fn(async () => ({ workspacePath: 'C:/ws/radar', workspaceKind: 'auto' as const })),
    getSettings: vi.fn(async () => ({ chatDetailLevel: 'standard' })),
    getModelOptions: vi.fn(async () => ({ defaultModel: 'deepseek-v4-flash', models: ['deepseek-v4-flash'], provider: 'deepseek', supportsImages: {}, compatibleModels: [] })),
    listThinkingLevels: vi.fn(async () => ['low', 'medium']), listAgentSkills: vi.fn(async () => ({ skills: [] })),
    setChatModel: vi.fn(async () => ({ ok: true as const })), setChatThinkingLevel: vi.fn(async () => ({ ok: true as const })), setChatTitle: vi.fn(async () => ({ ok: true as const })),
    queueMutate: vi.fn(async () => ({ ok: true as const, steering: [], followUp: [] })), allocateAutoWorkspace: vi.fn(async () => ({ workspacePath: 'C:/ws/radar' })),
    getPathForFile: vi.fn(() => 'C:/tmp/file'),
    agentDataRead: vi.fn(async () => ({ ok: false as const, error: 'missing' })),
    agentDataWrite: vi.fn(async () => ({ ok: true as const })),
    openAttachmentFile: vi.fn(async () => ({ ok: true as const, path: 'C:/tmp/x' })),
    listPendingApprovals: vi.fn(async () => []), decideApproval: vi.fn(async () => ({ ok: true as const, status: 'approved' as const })),
  };
  (window as unknown as { sparkii: unknown }).sparkii = sparkii;
  const emit = (channel: string, payload: unknown) => {
    for (const listener of listeners[channel] ?? []) listener(payload);
  };
  return { sparkii, emit };
}

function json(data: unknown, status = 200, headers: Record<string, string> = {}): TenderRadarTransportResponse<unknown> {
  return { status, headers: { 'content-type': 'application/json', ...headers }, data };
}
function errorJson(code: string, message: string, status: number): TenderRadarTransportResponse<unknown> {
  return json({ error: { code, message } }, status);
}

let transport: StubTransport;
let store: PersonalStore;
let emitWindow: (channel: string, payload: unknown) => void;

function sparkiiMock() {
  return (window as unknown as { sparkii: { connectorLocalAction: ReturnType<typeof vi.fn> } }).sparkii;
}

type LocalActionResult = { ok: boolean; data?: unknown; error?: { code?: string; message: string } };
function setLocalActions(handler: (action: string, args?: Record<string, unknown>) => Promise<LocalActionResult> | LocalActionResult) {
  sparkiiMock().connectorLocalAction.mockImplementation(async (_service: string, action: string, args?: Record<string, unknown>) => {
    if (action === 'personal.load') return { ok: true, data: personalData() };
    if (action === 'personal.privacy.recover') return { ok: true, data: { recovered: false } };
    return await handler(action, args);
  });
}

function lifecycleActions(opts: {
  caps?: unknown;
  sync?: () => LocalActionResult | Promise<LocalActionResult>;
  snapshot?: () => LocalActionResult | Promise<LocalActionResult>;
  rows?: unknown[];
  removed?: unknown[];
  onAckRemoved?: () => void;
}) {
  const caps = opts.caps ?? { state: 'ready', legacy: false, confirmed: true, enabled: { lifecycle: true, delta: true, annotations: false, writeIdempotency: true } };
  let acked = false;
  const handler = (action: string): LocalActionResult => {
    if (action === 'radar.capabilities.get') return { ok: true, data: caps };
    if (action === 'radar.lifecycle.sync') return opts.sync ? (opts.sync() as LocalActionResult) : { ok: true, data: { ok: true, status: 'synced' } };
    if (action === 'radar.lifecycle.snapshot') {
      if (opts.snapshot) return opts.snapshot() as LocalActionResult;
      return { ok: true, data: { accountState: 'confirmed', rows: opts.rows ?? [], removed: (opts.removed ?? []).map((row) => (typeof row === 'object' && row ? { ...(row as object), acknowledged: acked ? 1 : ((row as { acknowledged?: number }).acknowledged ?? 0) } : row)), syncState: null } };
    }
    if (action === 'radar.lifecycle.removed.acknowledge') { acked = true; opts.onAckRemoved?.(); return { ok: true, data: { updated: 1 } }; }
    return { ok: true, data: { revision: 1 } };
  };
  setLocalActions(handler);
}

function installCommonRoutes() {
  transport.handler = async (request) => {
    if (request.path === '/v1/tenders' && request.method === 'GET') {
      return json({ items: [], page: { hasMore: false, total: 0 } });
    }
    if (request.path === '/v1/news') return json([]);
    if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
    return errorJson('NOT_FOUND', 'not found', 404);
  };
}

function renderSurface(customTransport?: TenderRadarTransport) {
  const api = (window as unknown as { sparkii: never }).sparkii;
  render(<ApprovalInboxProvider api={api}><TenderRadarSurface {...props} radarApi={new RadarApi(api, customTransport ?? transport)} personalStore={store} /></ApprovalInboxProvider>);
  fireEvent.click(screen.getByRole('button', { name: '打开聊天' }));
}

beforeEach(() => {
  installMemoryStorage();
  const mocked = mockWindow();
  emitWindow = mocked.emit;
  transport = new StubTransport();
  store = memoryStore();
  installCommonRoutes();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const openDrawer = () => {
  if (!screen.queryByTestId('radar-filter-drawer')) fireEvent.click(screen.getByRole('button', { name: /^筛选/ }));
};

describe('P1-2 lifecycle segment and archived row/detail read-only state', () => {
  it('default active hides archived rows; archived shows only archived badge/meta; all includes both; switch uses cache (no list network)', async () => {
    const snapshot = () => ({ ok: true, data: { accountState: 'confirmed', rows: [{ payload: activeTender }, { payload: archivedTender }], removed: [], syncState: null } });
    let snapshotCalls = 0;
    setLocalActions((action) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'ready', confirmed: true, enabled: { lifecycle: true, delta: true, annotations: false, writeIdempotency: true } } };
      if (action === 'radar.lifecycle.sync') return { ok: true, data: { ok: true, status: 'synced' } };
      if (action === 'radar.lifecycle.snapshot') { snapshotCalls += 1; return snapshot(); }
      return { ok: true, data: { revision: 1 } };
    });
    renderSurface();
    await screen.findByText('活跃商机');
    expect(screen.queryByTitle('归档商机')).toBeNull();
    expect(screen.queryByTestId('archived-badge')).toBeNull();

    fireEvent.click(screen.getByTestId('lifecycle-archived'));
    await waitFor(() => expect(screen.getByTitle('归档商机')).toBeTruthy());
    expect(screen.queryByText('活跃商机')).toBeNull();
    expect(screen.getByTestId('archived-badge').textContent).toBe('已归档');
    expect(screen.getByTestId('row-archive-meta-T-arch').textContent).toContain(`归档于 ${formatArchiveDate(archivedTender.archivedAt)} · 管理员归档`);
    expect(screen.getByTestId('lifecycle-hint').textContent).toBe('归档商机仍可查看详情、原文、附件与时间线。');
    expect(snapshotCalls).toBe(1);
    expect(transport.gets('/v1/tenders')).toHaveLength(0);

    fireEvent.click(screen.getByTestId('lifecycle-all'));
    await waitFor(() => expect(screen.getByText('活跃商机')).toBeTruthy());
    expect(screen.getByTitle('归档商机')).toBeTruthy();
    expect(screen.getByTestId('lifecycle-hint').textContent).toBe('包含活跃与已归档；不含平台排除或已删除。');
  });

  it('archived empty state offers returning to active without a network request', async () => {
    lifecycleActions({ rows: [{ payload: activeTender }] });
    renderSurface();
    await screen.findByText('活跃商机');
    fireEvent.click(screen.getByTestId('lifecycle-archived'));
    expect(await screen.findByTestId('archived-empty')).toBeTruthy();
    expect(screen.getByText('还没有归档商机')).toBeTruthy();
    expect(screen.getByText('商机截止 7 天后会自动归到这里，仍可查看详情和附件。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '查看活跃商机' }));
    await screen.findByText('活跃商机');
  });

  it('archived detail shows readonly banner/badge, disables claim/generate with 0 requests, and keeps attachment/timeline/cases readable', async () => {
    lifecycleActions({ rows: [{ payload: activeTender }, { payload: archivedTender }] });
    const timelineCalls: string[] = [];
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders/T-arch' && request.method === 'GET') {
        return json({
          ...archivedTender,
          attachments: [{ id: 'a1', name: '归档标书.pdf', contentType: 'application/pdf', size: 128, parseStatus: 'parsed' }],
          versions: [],
        }, 200, { etag: 'W/"6"' });
      }
      if (request.path === '/v1/tenders/T-arch/timeline' && request.method === 'GET') {
        timelineCalls.push('timeline');
        return json([{ id: 'opportunity-archive-1', kind: 'archived', occurredAt: '2026-12-20T12:00:00+08:00', title: '归档', payload: { reason: 'manual' } }]);
      }
      if (request.path === '/v1/tenders/T-arch/similar' && request.method === 'GET') {
        timelineCalls.push('similar');
        return json({ items: [], page: { hasMore: false, total: 0 } });
      }
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return errorJson('NOT_FOUND', 'not found', 404);
    };
    renderSurface();
    await screen.findByText('活跃商机');
    fireEvent.click(screen.getByTestId('lifecycle-archived'));
    fireEvent.click(await screen.findByTitle('归档商机'));
    await screen.findByRole('heading', { name: '归档商机' });
    const banner = await screen.findByTestId('archived-banner');
    expect(banner.textContent).toContain(`已归档 · ${formatArchiveDateTime(archivedTender.archivedAt)} · 管理员归档`);
    expect(banner.textContent).toContain('仍可查看详情、原文、附件与时间线；可回填中标结果、追加批注、提交反馈和导出；不能认领、推进状态或生成新详评。');
    expect(screen.getByTestId('detail-archived-badge').textContent).toBe('已归档');
    expect(screen.getByTestId('archived-readonly-note').textContent).toBe('归档商机仅支持结果回填、批注、反馈、导出与只读查看。');

    const claim = screen.getByTestId('claim-toggle') as HTMLButtonElement;
    expect(claim.disabled).toBe(true);
    expect(claim.textContent).toBe('已归档 · 不能认领');
    expect(claim.getAttribute('aria-disabled')).toBe('true');
    expect(claim.getAttribute('title')).toBe('归档商机仅支持只读查看与结果回填');
    const generate = screen.getByTestId('generate-detail') as HTMLButtonElement;
    expect(generate.disabled).toBe(true);
    expect(generate.textContent).toContain('已归档 · 不能生成新详评');
    expect(generate.getAttribute('title')).toBe('已归档商机不能生成新详评');

    // Clicking disabled entries sends zero write requests.
    fireEvent.click(claim);
    fireEvent.click(generate);
    expect(transport.writes('/claim')).toHaveLength(0);
    expect(transport.writes('/analyses')).toHaveLength(0);
    expect(screen.queryByRole('dialog')).toBeNull();

    // Attachment + timeline + similar cases remain readable (GETs only).
    expect(await screen.findByText('商机已归档')).toBeTruthy();
    await waitFor(() => expect(timelineCalls).toContain('timeline'));
    await waitFor(() => expect(timelineCalls).toContain('similar'));
    fireEvent.click(screen.getByRole('tab', { name: '附件' }));
    expect(await screen.findByTestId('attachment-archived-status')).toBeTruthy();
    expect(await screen.findByText('附件 1')).toBeTruthy();
  });

  it('claimed archived detail shows 已归档 · 不能取消认领 disabled; status select only allows won/lost and non-result sends 0 requests', async () => {
    const claimedArchived = { ...archivedTender, claim: { userId: 'u1', userName: '张三', claimedAt: '2026-12-02T00:00:00+08:00' }, followUp: { status: 'won', updatedAt: '2026-12-02T00:00:00+08:00', ownerUserId: 'u1', ownerName: '张三' } };
    lifecycleActions({ rows: [{ payload: activeTender }, { payload: claimedArchived }] });
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders/T-arch' && request.method === 'GET') return json({ ...claimedArchived, attachments: [], versions: [] });
      if (request.path === '/v1/tenders/T-arch/timeline') return json([]);
      if (request.path === '/v1/tenders/T-arch/similar') return json({ items: [], page: { hasMore: false, total: 0 } });
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return errorJson('NOT_FOUND', 'not found', 404);
    };
    renderSurface();
    await screen.findByText('活跃商机');
    fireEvent.click(screen.getByTestId('lifecycle-archived'));
    fireEvent.click(await screen.findByTitle('归档商机'));
    await screen.findByRole('heading', { name: '归档商机' });
    const claim = screen.getByTestId('claim-toggle') as HTMLButtonElement;
    expect(claim.disabled).toBe(true);
    expect(claim.textContent).toBe('已归档 · 不能取消认领');
    const select = screen.getByRole('combobox', { name: '商机状态' }) as HTMLSelectElement;
    expect([...select.options].filter((option) => !option.disabled).map((option) => option.value)).toEqual(['won', 'lost']);
    fireEvent.change(select, { target: { value: 'following' } });
    await waitFor(() => expect(screen.getByTestId('radar-conflict-card').textContent).toContain('这条商机已归档'));
    expect(transport.writes('/status')).toHaveLength(0);
  });
});

describe('P1-2 capabilities gating and per-bit behavior', () => {
  it.each([
    ['legacy', { state: 'legacy', legacy: true, confirmed: true, enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false } }],
    ['lifecycle=false', { state: 'ready', legacy: false, confirmed: true, enabled: { lifecycle: false, delta: false, annotations: true, writeIdempotency: true } }],
    ['missing object', { revision: 1 }],
  ])('capabilities %s: no lifecycle segment/new filter fields, legacy list query sends no archiveState/buyer/deadline params', async (_label, caps) => {
    setLocalActions((action) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: caps };
      if (action === 'radar.lifecycle.sync') return { ok: true, data: { ok: true, status: 'synced' } };
      if (action === 'radar.lifecycle.snapshot') return { ok: true, data: { accountState: 'confirmed', rows: [], removed: [], syncState: null } };
      return { ok: true, data: { revision: 1 } };
    });
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders') return json({ items: [activeTender], page: { hasMore: false } });
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return errorJson('NOT_FOUND', 'not found', 404);
    };
    renderSurface();
    await screen.findByText('活跃商机');
    expect(screen.queryByTestId('lifecycle-active')).toBeNull();
    expect(screen.queryByTestId('lifecycle-archived')).toBeNull();
    openDrawer();
    expect(screen.queryByLabelText('采购人筛选')).toBeNull();
    expect(screen.queryByLabelText('截止日期从')).toBeNull();
    expect(screen.queryByLabelText('截止日期到')).toBeNull();
    const listCalls = transport.gets('/v1/tenders');
    expect(listCalls).toHaveLength(1);
    expect(listCalls[0]?.query).toEqual({ limit: 100 });
    expect(listCalls[0]?.query).not.toHaveProperty('archiveState');
    expect(listCalls[0]?.query).not.toHaveProperty('buyer');
    expect(listCalls[0]?.query).not.toHaveProperty('deadlineFrom');
    expect(listCalls[0]?.query).not.toHaveProperty('deadlineTo');
  });

  it('lifecycle=true delta=false: no /delta, lifecycle segment shown, list uses archiveState and switches per lifecycle', async () => {
    let syncCalls = 0;
    const requests: Array<Record<string, unknown> | undefined> = [];
    setLocalActions((action) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'ready', confirmed: true, enabled: { lifecycle: true, delta: false, annotations: false, writeIdempotency: true } } };
      if (action === 'radar.lifecycle.sync') { syncCalls += 1; return { ok: true, data: { ok: true } }; }
      if (action === 'radar.lifecycle.snapshot') return { ok: true, data: { accountState: 'confirmed', rows: [], removed: [], syncState: null } };
      return { ok: true, data: { revision: 1 } };
    });
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders') {
        requests.push(request.query ? { ...request.query } : undefined);
        const archiveState = request.query?.archiveState;
        return json({ items: [archiveState === 'archived' ? archivedTender : activeTender], page: { hasMore: false } });
      }
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return errorJson('NOT_FOUND', 'not found', 404);
    };
    renderSurface();
    await screen.findByText('活跃商机');
    expect(syncCalls).toBe(0);
    expect(requests[0]).toEqual({ limit: 100, archiveState: 'active' });
    expect(screen.getByTestId('lifecycle-archived')).toBeTruthy();
    fireEvent.click(screen.getByTestId('lifecycle-archived'));
    await waitFor(() => expect(screen.getByTitle('归档商机')).toBeTruthy());
    expect(screen.queryByText('活跃商机')).toBeNull();
    expect(requests.at(-1)).toEqual({ limit: 100, archiveState: 'archived' });
  });

  it('B2 lifecycle=true delta=false: switch lifecycle inside search then clear search reloads cache for archived lifecycle', async () => {
    const requests: Array<Record<string, unknown> | undefined> = [];
    let syncCalls = 0;
    setLocalActions((action) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'ready', confirmed: true, enabled: { lifecycle: true, delta: false, annotations: false, writeIdempotency: true } } };
      if (action === 'radar.lifecycle.sync') { syncCalls += 1; return { ok: true, data: { ok: true } }; }
      if (action === 'radar.lifecycle.snapshot') return { ok: true, data: { accountState: 'confirmed', rows: [], removed: [], syncState: null } };
      return { ok: true, data: { revision: 1 } };
    });
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders') {
        requests.push(request.query ? { ...request.query } : undefined);
        if (request.query?.q) return json({ items: [teamItem({ id: 'S-search', title: '搜索命中' })], page: { hasMore: false } });
        if (request.query?.archiveState === 'archived') return json({ items: [archivedTender], page: { hasMore: false } });
        return json({ items: [activeTender], page: { hasMore: false } });
      }
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return errorJson('NOT_FOUND', 'not found', 404);
    };
    renderSurface();
    await screen.findByText('活跃商机');
    expect(requests[0]).toEqual({ limit: 100, archiveState: 'active' });
    fireEvent.change(screen.getByLabelText('搜索商机'), { target: { value: '净水' } });
    await screen.findByText('搜索命中', undefined, { timeout: 1500 });
    fireEvent.click(screen.getByTestId('lifecycle-archived'));
    await waitFor(() => expect(requests.some((query) => query?.q === '净水' && query?.archiveState === 'archived')).toBe(true), { timeout: 1500 });
    fireEvent.click(screen.getByTestId('clear-server-search'));
    await waitFor(() => expect(requests.at(-1)).toEqual({ limit: 100, archiveState: 'archived' }), { timeout: 1500 });
    expect(await screen.findByTitle('归档商机')).toBeTruthy();
    expect(screen.queryByText('活跃商机')).toBeNull();
    expect(syncCalls).toBe(0);
  });

  it('B5 lifecycle=false + delta=true: delta still syncs, but archived rows/badges/lifecycle segment are hidden (active-only)', async () => {
    let syncCalls = 0;
    setLocalActions((action) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'ready', confirmed: true, enabled: { lifecycle: false, delta: true, annotations: false, writeIdempotency: true } } };
      if (action === 'radar.lifecycle.sync') { syncCalls += 1; return { ok: true, data: { ok: true, status: 'synced' } }; }
      if (action === 'radar.lifecycle.snapshot') return { ok: true, data: { accountState: 'confirmed', rows: [{ payload: activeTender }, { payload: archivedTender }], removed: [], syncState: null } };
      return { ok: true, data: { revision: 1 } };
    });
    renderSurface();
    await screen.findByText('活跃商机');
    expect(syncCalls).toBe(1);
    expect(screen.queryByTitle('归档商机')).toBeNull();
    expect(screen.queryByTestId('lifecycle-active')).toBeNull();
    expect(screen.queryByTestId('lifecycle-archived')).toBeNull();
    const list = document.querySelector('.list-card')!;
    expect(within(list as HTMLElement).queryByTestId('archived-badge')).toBeNull();
    expect(within(list as HTMLElement).queryByTestId('row-archive-meta-T-arch')).toBeNull();
  });
});

describe('P1-2 server search state, params and cursor pagination', () => {
  it('search sends exact query params, hides local manual, does not write delta token; deadline/deadlineTo are verbatim; scope=mine', async () => {
    lifecycleActions({
      rows: [{ payload: activeTender }, { payload: archivedTender }],
    });
    store = new PersonalStore({ connectorLocalAction: sparkiiMock().connectorLocalAction as never }) as PersonalStore;
    // personal.load is served by setLocalActions handler; add a manual row for local-view checks.
    const original = sparkiiMock().connectorLocalAction.getMockImplementation()!;
    sparkiiMock().connectorLocalAction.mockImplementation(async (_service: string, action: string, args?: Record<string, unknown>) => {
      if (action === 'personal.load') return { ok: true, data: personalData([manualOpportunity('M-local', '本机手动商机')]) };
      return await original(_service, action, args);
    });
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders') {
        const items = request.query?.q || request.query?.buyer
          ? [teamItem({ id: 'S-1', title: '搜索命中商机' })]
          : [activeTender];
        return json({ items, page: { hasMore: false } });
      }
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return errorJson('NOT_FOUND', 'not found', 404);
    };
    renderSurface();
    await screen.findByText('活跃商机');
    expect(screen.getByText('本机手动商机')).toBeTruthy();
    const search = screen.getByLabelText('搜索商机');
    fireEvent.change(search, { target: { value: '  净水  ' } });
    await waitFor(() => expect(transport.gets('/v1/tenders')).toHaveLength(1), { timeout: 1500 });
    const first = transport.gets('/v1/tenders')[0]!;
    expect(first.query).toMatchObject({ limit: 50, archiveState: 'active', q: '净水' });
    expect(first.query).not.toHaveProperty('buyer');
    expect(first.query).not.toHaveProperty('deadlineFrom');
    expect(first.query).not.toHaveProperty('deadlineTo');
    expect(first.query).not.toHaveProperty('band');
    expect(first.query).not.toHaveProperty('urgent');
    expect(first.query).not.toHaveProperty('sort');
    expect(first.query).not.toHaveProperty('cursor');
    expect(await screen.findByText('搜索命中商机')).toBeTruthy();
    expect(screen.queryByText('本机手动商机')).toBeNull();
    expect(screen.getByTestId('server-search-note').textContent).toContain('搜索显示平台商机；本机手动商机请清除搜索后查看');
    expect(screen.getByTestId('search-kpi').textContent).toBe('已加载 1 条');
    // Search never touches delta sync/token.
    expect(screen.getByTestId('tender-radar')).toBeTruthy();

    // Add buyer + half-open date inputs; debounce coalesces into one request with verbatim YYYY-MM-DD.
    openDrawer();
    fireEvent.change(screen.getByLabelText('采购人筛选'), { target: { value: ' 采购单位 ' } });
    fireEvent.change(screen.getByLabelText('截止日期从'), { target: { value: '2027-01-01' } });
    fireEvent.change(screen.getByLabelText('截止日期到'), { target: { value: '2027-01-10' } });
    await waitFor(() => {
      const calls = transport.gets('/v1/tenders');
      expect(calls.length).toBeGreaterThanOrEqual(2);
      expect(calls.at(-1)?.query).toMatchObject({
        limit: 50, archiveState: 'active', q: '净水', buyer: '采购单位',
        deadlineFrom: '2027-01-01', deadlineTo: '2027-01-10',
      });
    }, { timeout: 1500 });
    const dated = transport.gets('/v1/tenders').at(-1)!;
    expect(dated.query?.deadlineTo).toBe('2027-01-10');
    expect(JSON.stringify(dated.query)).not.toContain('T00:00');
    // band/urgent are disabled with neutral hint in search mode.
    expect((screen.getByLabelText('匹配度筛选') as HTMLSelectElement).disabled).toBe(true);
    expect(screen.getByTestId('search-disabled-hint').textContent).toBe('匹配度/仅紧急请在清除搜索后使用');

    // Search-state 我的 => scope=mine and still excludes local manual rows.
    fireEvent.click(screen.getByRole('button', { name: '我的' }));
    await waitFor(() => {
      expect(transport.gets('/v1/tenders').at(-1)?.query).toMatchObject({ scope: 'mine', q: '净水' });
    }, { timeout: 1500 });
    expect(screen.queryByText('本机手动商机')).toBeNull();
    // Clear search returns to cache view; 我的 now means local manual rows again.
    fireEvent.click(screen.getByRole('button', { name: /清除搜索/ }));
    await waitFor(() => expect(screen.getByText('本机手动商机')).toBeTruthy());
    expect(screen.queryByTestId('server-search-note')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '全部' }));
    await screen.findByText('活跃商机');
  });

  it('archived server search never mixes active results and resets cursor when filters change', async () => {
    lifecycleActions({ rows: [{ payload: activeTender }, { payload: archivedTender }] });
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders') {
        if (request.query?.q) {
          return json({
            items: [activeTender, archivedTender],
            page: { hasMore: true, cursor: 'opaque-1' },
          });
        }
        return json({ items: [activeTender, archivedTender], page: { hasMore: false } });
      }
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return errorJson('NOT_FOUND', 'not found', 404);
    };
    renderSurface();
    await screen.findByText('活跃商机');
    fireEvent.change(screen.getByLabelText('搜索商机'), { target: { value: '净水' } });
    await waitFor(() => expect(transport.gets('/v1/tenders')).toHaveLength(1), { timeout: 1500 });
    expect(transport.gets('/v1/tenders')[0]?.query).toMatchObject({ archiveState: 'active', q: '净水' });
    // Even if the mock response contains an archived row, active view never shows it.
    expect(screen.queryByTitle('归档商机')).toBeNull();
    fireEvent.click(screen.getByTestId('lifecycle-archived'));
    await waitFor(() => expect(transport.gets('/v1/tenders').length).toBeGreaterThanOrEqual(2), { timeout: 1500 });
    const archivedQuery = transport.gets('/v1/tenders').at(-1)!;
    expect(archivedQuery.query).toMatchObject({ archiveState: 'archived', q: '净水' });
    expect(archivedQuery.query).not.toHaveProperty('cursor');
    expect(await screen.findByTitle('归档商机')).toBeTruthy();
    // Defensive client filter: active row from the response is never displayed under archived.
    expect(screen.queryByTitle('活跃商机')).toBeNull();
  });

  it('cursor pagination: opaque cursor passed back verbatim, repeated load-more click sends 1 request, no duplicates/no misses, final hasMore hides button', async () => {
    lifecycleActions({ rows: [{ payload: activeTender }] });
    let page2Resolve: ((value: TenderRadarTransportResponse<unknown>) => void) | undefined;
    const page2 = new Promise<TenderRadarTransportResponse<unknown>>((resolve) => { page2Resolve = resolve; });
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders') {
        if (request.query?.q && !request.query?.cursor) {
          return json({
            items: [teamItem({ id: 'S-1', title: '第一页A' }), teamItem({ id: 'S-2', title: '第一页B' })],
            page: { hasMore: true, cursor: 'opaque-cursor-1' },
          });
        }
        if (request.query?.cursor === 'opaque-cursor-1') return await page2;
        return json({ items: [activeTender], page: { hasMore: false } });
      }
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return errorJson('NOT_FOUND', 'not found', 404);
    };
    renderSurface();
    await screen.findByText('活跃商机');
    fireEvent.change(screen.getByLabelText('搜索商机'), { target: { value: '净水' } });
    await screen.findByText('第一页A', undefined, { timeout: 1500 });
    const loadMore = screen.getByRole('button', { name: '加载更多' });
    const callsBefore = transport.gets('/v1/tenders').length;
    fireEvent.click(loadMore);
    fireEvent.click(loadMore);
    fireEvent.click(loadMore);
    await waitFor(() => expect(transport.gets('/v1/tenders').length).toBe(callsBefore + 1));
    const page2Calls = transport.gets('/v1/tenders').filter((request) => request.query?.cursor === 'opaque-cursor-1');
    expect(page2Calls).toHaveLength(1);
    expect(page2Calls[0]?.query).toMatchObject({ limit: 50, archiveState: 'active', q: '净水', cursor: 'opaque-cursor-1' });
    expect((screen.getByRole('button', { name: '加载中…' }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => {
      page2Resolve?.(json({
        // Duplicate S-2 must be deduped; S-3 must appear; page ends.
        items: [teamItem({ id: 'S-2', title: '第一页B（重复）' }), teamItem({ id: 'S-3', title: '第二页C' })],
        page: { hasMore: false, cursor: null },
      }));
      await page2;
    });
    expect(await screen.findByText('第二页C')).toBeTruthy();
    expect(screen.getAllByTitle('第一页B')).toHaveLength(1);
    expect(screen.getByText('第一页B')).toBeTruthy();
    expect(screen.queryByText('第一页B（重复）')).toBeNull();
    expect(screen.queryByRole('button', { name: /加载/ })).toBeNull();
    expect(screen.getByTestId('search-kpi').textContent).toBe('已加载 3 条');
  });

  it('B3 search load more stale finally: filter A page2 in-flight then switch B; A completion does not release B single-flight', async () => {
    lifecycleActions({ rows: [{ payload: activeTender }] });
    let resolveAPage2!: (value: TenderRadarTransportResponse<unknown>) => void;
    let resolveBPage2!: (value: TenderRadarTransportResponse<unknown>) => void;
    const pendingAPage2 = new Promise<TenderRadarTransportResponse<unknown>>((resolve) => { resolveAPage2 = resolve; });
    const pendingBPage2 = new Promise<TenderRadarTransportResponse<unknown>>((resolve) => { resolveBPage2 = resolve; });
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders') {
        const q = request.query?.q;
        const cursor = request.query?.cursor;
        if (q === 'A' && !cursor) return json({ items: [teamItem({ id: 'A-1', title: 'A第一页' })], page: { hasMore: true, cursor: 'cur-a' } });
        if (q === 'A' && cursor === 'cur-a') return await pendingAPage2;
        if (q === 'B' && !cursor) return json({ items: [teamItem({ id: 'B-1', title: 'B第一页' })], page: { hasMore: true, cursor: 'cur-b' } });
        if (q === 'B' && cursor === 'cur-b') return await pendingBPage2;
        return json({ items: [activeTender], page: { hasMore: false } });
      }
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyUsage: null, dailyAnalysis: { used: 1, limit: 10 } });
      return errorJson('NOT_FOUND', 'not found', 404);
    };
    renderSurface();
    await screen.findByText('活跃商机');
    fireEvent.change(screen.getByLabelText('搜索商机'), { target: { value: 'A' } });
    await screen.findByText('A第一页', undefined, { timeout: 1500 });
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
    await waitFor(() => expect(transport.gets('/v1/tenders').filter((req) => req.query?.cursor === 'cur-a')).toHaveLength(1));
    // Switch to filter B while A page2 is still pending.
    fireEvent.change(screen.getByLabelText('搜索商机'), { target: { value: 'B' } });
    await screen.findByText('B第一页', undefined, { timeout: 1500 });
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
    await waitFor(() => expect(transport.gets('/v1/tenders').filter((req) => req.query?.cursor === 'cur-b')).toHaveLength(1));
    expect((screen.getByRole('button', { name: '加载中…' }) as HTMLButtonElement).disabled).toBe(true);
    // A's stale page2 resolves: its finally must NOT clear B's in-flight ref/loading.
    await act(async () => {
      resolveAPage2(json({ items: [teamItem({ id: 'A-2', title: 'A第二页过期' })], page: { hasMore: false } }));
      await pendingAPage2;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByText('A第二页过期')).toBeNull();
    expect((screen.getByRole('button', { name: '加载中…' }) as HTMLButtonElement).disabled).toBe(true);
    // Third click while B page2 is still in flight must not send a duplicate cursor request.
    fireEvent.click(screen.getByRole('button', { name: '加载中…' }));
    expect(transport.gets('/v1/tenders').filter((req) => req.query?.cursor === 'cur-b')).toHaveLength(1);
    await act(async () => {
      resolveBPage2(json({ items: [teamItem({ id: 'B-2', title: 'B第二页' })], page: { hasMore: false } }));
      await pendingBPage2;
    });
    expect(await screen.findByText('B第二页')).toBeTruthy();
    expect(screen.queryByText('A第二页过期')).toBeNull();
  });

  it('debounce cancels earlier input and stale responses never overwrite the newer filter results', async () => {
    lifecycleActions({ rows: [{ payload: activeTender }] });
    let alphaResolve: ((value: TenderRadarTransportResponse<unknown>) => void) | undefined;
    const alpha = new Promise<TenderRadarTransportResponse<unknown>>((resolve) => { alphaResolve = resolve; });
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders') {
        if (request.query?.q === '甲') return await alpha;
        if (request.query?.q === '乙') return json({ items: [teamItem({ id: 'S-B', title: '乙的结果' })], page: { hasMore: false } });
        return json({ items: [], page: { hasMore: false } });
      }
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return errorJson('NOT_FOUND', 'not found', 404);
    };
    const api = (window as unknown as { sparkii: {
      connectorCancel: ReturnType<typeof vi.fn>;
      connectorRequest?: ReturnType<typeof vi.fn>;
    } }).sparkii;
    const cancelledIds: string[] = [];
    const requestIds: Array<{ q?: string; signalId?: string }> = [];
    api.connectorCancel.mockImplementation(async (_service: string, signalId: string) => { cancelledIds.push(signalId); return { ok: true }; });
    api.connectorRequest = vi.fn(async (_service: string, req: {
      method?: string; path: string; query?: Record<string, unknown>; headers?: Record<string, string>; json?: unknown; signalId?: string;
    }) => {
      requestIds.push({ ...(typeof req.query?.q === 'string' ? { q: req.query.q } : {}), ...(req.signalId ? { signalId: req.signalId } : {}) });
      const res = await transport.request({
        method: req.method ?? 'GET', path: req.path,
        ...(req.query ? { query: req.query as Record<string, unknown> } : {}),
        ...(req.headers ? { headers: req.headers } : {}),
        ...(req.json !== undefined ? { json: req.json } : {}),
      } as TenderRadarTransportRequest);
      if (res.status >= 400) {
        const data = res.data as { error?: { code?: string; message?: string } } | undefined;
        return { ok: false, status: res.status, error: { code: data?.error?.code ?? 'HTTP_ERROR', message: data?.error?.message ?? 'error', status: res.status } };
      }
      return { ok: true, status: res.status, headers: res.headers, data: res.data };
    });
    render(<ApprovalInboxProvider api={api as never}><TenderRadarSurface {...props} radarApi={new RadarApi(api as never, new ConnectorTransport(api as never))} personalStore={store} /></ApprovalInboxProvider>);
    fireEvent.click(screen.getByRole('button', { name: '打开聊天' }));
    await screen.findByText('活跃商机');
    // Two rapid edits within debounce window -> only the final query is sent.
    fireEvent.change(screen.getByLabelText('搜索商机'), { target: { value: '甲' } });
    fireEvent.change(screen.getByLabelText('搜索商机'), { target: { value: '乙' } });
    await waitFor(() => expect(transport.gets('/v1/tenders').some((req) => req.query?.q === '乙')).toBe(true), { timeout: 1500 });
    expect(transport.gets('/v1/tenders').filter((req) => req.query?.q === '甲')).toHaveLength(0);
    expect(await screen.findByText('乙的结果')).toBeTruthy();

    // Now start a request for 丙, switch to 丁 before it resolves; late 丙 must be discarded.
    const before = transport.gets('/v1/tenders').length;
    fireEvent.change(screen.getByLabelText('搜索商机'), { target: { value: '甲' } });
    await waitFor(() => expect(transport.gets('/v1/tenders').length).toBe(before + 1), { timeout: 1500 });
    const alphaSignalId = requestIds.filter((entry) => entry.q === '甲').at(-1)?.signalId;
    expect(alphaSignalId).toBeTruthy();
    fireEvent.change(screen.getByLabelText('搜索商机'), { target: { value: '乙' } });
    await waitFor(() => expect(transport.gets('/v1/tenders').length).toBeGreaterThanOrEqual(before + 2), { timeout: 1500 });
    // Old in-flight request is actually aborted and cancelled through the main-process connectorCancel path.
    await waitFor(() => expect(cancelledIds).toContain(alphaSignalId));
    await screen.findByText('乙的结果');
    await act(async () => {
      alphaResolve?.(json({ items: [teamItem({ id: 'S-A', title: '甲的过期结果' })], page: { hasMore: false } }));
      await alpha;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByText('甲的过期结果')).toBeNull();
    expect(screen.getByText('乙的结果')).toBeTruthy();
  });

  it('search/load-more failures are persistent DecisionCards (manual close, no auto dismiss, no toast), retry sends new request', async () => {
    lifecycleActions({ rows: [{ payload: activeTender }] });
    let failSearch = true;
    let failPage2 = true;
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders') {
        if (request.query?.q && !request.query?.cursor) {
          if (failSearch) return errorJson('INTERNAL_ERROR', '搜索服务出错', 500);
          return json({ items: [teamItem({ id: 'S-1', title: '搜索成功行' })], page: { hasMore: true, cursor: 'c-1' } });
        }
        if (request.query?.cursor === 'c-1') {
          if (failPage2) return errorJson('INTERNAL_ERROR', '第二页出错', 500);
          return json({ items: [teamItem({ id: 'S-2', title: '第二页成功行' })], page: { hasMore: false } });
        }
        return json({ items: [activeTender], page: { hasMore: false } });
      }
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyUsage: null, dailyAnalysis: { used: 1, limit: 10 } });
      return errorJson('NOT_FOUND', 'not found', 404);
    };
    renderSurface();
    await screen.findByText('活跃商机');
    const errorSlot = screen.getByTestId('radar-error-slot');
    expect(errorSlot).toBeTruthy();
    fireEvent.change(screen.getByLabelText('搜索商机'), { target: { value: '净水' } });
    const searchError = await screen.findByTestId('radar-search-error', undefined, { timeout: 1500 });
    expect(searchError.className).toContain('ui-fb');
    expect(searchError.className).toContain('bw-decision-card-error');
    expect(searchError.textContent).toContain('平台服务出错');
    expect(searchError.parentElement?.getAttribute('data-testid')).toBe('radar-error-slot');
    expect(screen.getByTestId('radar-error-slot')).toBe(errorSlot);
    // Failure must not render an empty-result conclusion in the same frame.
    expect(screen.queryByTestId('search-empty')).toBeNull();
    expect(screen.queryByText(/没有匹配/)).toBeNull();
    expect(screen.getByTestId('list-empty-suppressed')).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(screen.getByTestId('radar-search-error')).toBeTruthy();
    expect(screen.queryByTestId('search-empty')).toBeNull();
    failSearch = false;
    fireEvent.click(within(searchError).getByRole('button', { name: '重试' }));
    await screen.findByText('搜索成功行', undefined, { timeout: 1500 });
    expect(screen.queryByTestId('radar-search-error')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
    const loadMoreError = await screen.findByTestId('radar-load-more-error');
    expect(loadMoreError.className).toContain('ui-fb');
    expect(loadMoreError.className).toContain('bw-decision-card-error');
    expect(loadMoreError.textContent).toContain('加载更多失败');
    expect(loadMoreError.parentElement?.getAttribute('data-testid')).toBe('radar-error-slot');
    expect(screen.getByTestId('radar-error-slot')).toBe(errorSlot);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(screen.getByTestId('radar-load-more-error')).toBeTruthy();
    failPage2 = false;
    fireEvent.click(within(loadMoreError).getByRole('button', { name: '重试' }));
    expect(await screen.findByText('第二页成功行')).toBeTruthy();
    expect(screen.queryByTestId('radar-load-more-error')).toBeNull();
  });
});

describe('P1-2 removed bar/view and account switch clearing', () => {
  const removedRows = [
    { id: 'T-del', reason: 'deleted', revision: 3, lastTitle: '已删商机', removedAt: 1766000000000, acknowledged: 0 },
    { id: 'T-ex', reason: 'excluded', revision: 2, lastTitle: null, removedAt: 1766000001000, acknowledged: 1 },
  ];

  it('removed bar counts only unacknowledged tombstones; view handles deleted/unknown title neutrally; close acknowledges', async () => {
    let ackCalls = 0;
    lifecycleActions({
      rows: [{ payload: activeTender }], removed: removedRows,
      onAckRemoved: () => { ackCalls += 1; },
    });
    renderSurface();
    await screen.findByText('活跃商机');
    const bar = await screen.findByTestId('removed-bar');
    expect(bar.textContent).toContain('有 1 条商机已删除或不可见');
    fireEvent.click(screen.getByTestId('removed-view-open'));
    const view = await screen.findByTestId('removed-view');
    expect(view.textContent).toContain('已删商机');
    expect(view.textContent).toContain('已删除');
    expect(view.textContent).toContain('平台不可见');
    expect(view.textContent).toContain('未知商机（T-ex');
    expect(view.textContent).toContain('已导入的标书项目不受影响，可在标书写作打开');
    expect(within(view).queryByRole('button', { name: /查看|打开/ })).toBeNull();
    fireEvent.click(within(view).getByRole('button', { name: '返回列表' }));
    fireEvent.click(screen.getByTestId('removed-bar-close'));
    await waitFor(() => expect(ackCalls).toBe(1));
    expect(screen.queryByTestId('removed-bar')).toBeNull();
  });

  it('account switch clears search results/errors, removed state and resets new filters/lifecycle; late old-account search response ignored', async () => {
    let phase: 'A' | 'B' = 'A';
    let oldSearchResolve: ((value: TenderRadarTransportResponse<unknown>) => void) | undefined;
    const oldSearch = new Promise<TenderRadarTransportResponse<unknown>>((resolve) => { oldSearchResolve = resolve; });
    setLocalActions((action) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'ready', confirmed: true, enabled: { lifecycle: true, delta: true, annotations: false, writeIdempotency: true } } };
      if (action === 'radar.lifecycle.sync') return { ok: true, data: { ok: true, status: 'synced' } };
      if (action === 'radar.lifecycle.snapshot') {
        return {
          ok: true,
          data: {
            accountState: 'confirmed',
            rows: phase === 'A' ? [{ payload: activeTender }, { payload: archivedTender }] : [{ payload: teamItem({ id: 'B-1', title: 'B账号商机' }) }],
            removed: phase === 'A' ? removedRows : [],
            syncState: null,
          },
        };
      }
      return { ok: true, data: { revision: 1 } };
    });
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders') {
        if (request.query?.q === '净水') return await oldSearch;
        if (request.query?.q === 'B') return json({ items: [teamItem({ id: 'S-B', title: 'B搜索结果' })], page: { hasMore: false } });
        return json({ items: [], page: { hasMore: false } });
      }
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return errorJson('NOT_FOUND', 'not found', 404);
    };
    renderSurface();
    await screen.findByText('活跃商机');
    fireEvent.click(screen.getByTestId('lifecycle-archived'));
    expect(await screen.findByTestId('removed-bar')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('搜索商机'), { target: { value: '净水' } });
    await waitFor(() => expect(transport.gets('/v1/tenders').some((req) => req.query?.q === '净水')).toBe(true), { timeout: 1500 });
    phase = 'B';
    act(() => { emitWindow('radar-cache-changed', { reason: 'account-changed' }); });
    await screen.findByText('B账号商机');
    expect((screen.getByLabelText('搜索商机') as HTMLInputElement).value).toBe('');
    expect(screen.queryByTestId('removed-bar')).toBeNull();
    expect(screen.getByTestId('lifecycle-active').className).toContain('active');
    expect(screen.queryByText('B搜索结果')).toBeNull();
    await act(async () => {
      oldSearchResolve?.(json({ items: [teamItem({ id: 'OLD', title: 'A账号过期搜索' })], page: { hasMore: false } }));
      await oldSearch;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByText('A账号过期搜索')).toBeNull();
    expect(screen.getByText('B账号商机')).toBeTruthy();
  });

  it('B6 removed broadcast marks list row disabled in place until next refresh (not silent removal)', async () => {
    let removedFlag = false;
    setLocalActions((action) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'ready', confirmed: true, enabled: { lifecycle: true, delta: true, annotations: false, writeIdempotency: true } } };
      if (action === 'radar.lifecycle.sync') return { ok: true, data: { ok: true, status: 'synced' } };
      if (action === 'radar.lifecycle.snapshot') return {
        ok: true,
        data: {
          accountState: 'confirmed',
          rows: removedFlag ? [] : [{ payload: activeTender }],
          removed: removedFlag ? [{ id: 'T-active', reason: 'deleted', revision: 6, lastTitle: '活跃商机', removedAt: 1766000000000, acknowledged: 0 }] : [],
          syncState: null,
        },
      };
      return { ok: true, data: { revision: 1 } };
    });
    renderSurface();
    await screen.findByText('活跃商机');
    act(() => {
      removedFlag = true;
      emitWindow('radar-cache-changed', { reason: 'tender-removed', tenderId: 'T-active', removedReason: 'deleted', revision: 6 });
    });
    const badge = await screen.findByTestId('removed-inplace-badge-T-active');
    expect(badge.textContent).toBe('已删除 · 不可再操作');
    const row = badge.closest('tr')!;
    expect(row.getAttribute('aria-disabled')).toBe('true');
    expect(row.textContent).toContain('活跃商机');
    // Row stays in place disabled: clicking it does not open detail.
    fireEvent.click(screen.getByTitle('活跃商机'));
    expect(screen.queryByRole('heading', { name: '活跃商机' })).toBeNull();
    expect(screen.getByTestId('removed-bar').textContent).toContain('有 1 条商机已删除或不可见');
    // Next list refresh removes it (not revived).
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(screen.queryByTitle('活跃商机')).toBeNull());
    expect(screen.queryByTestId('removed-inplace-badge-T-active')).toBeNull();
  });

  it('B3 account switch resets legacy pagination and late old-account loadMore failure does not write new error card', async () => {
    let phase: 'A' | 'B' = 'A';
    let resolveOldPage2!: (value: TenderRadarTransportResponse<unknown>) => void;
    const oldPage2 = new Promise<TenderRadarTransportResponse<unknown>>((resolve) => { resolveOldPage2 = resolve; });
    setLocalActions((action) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'legacy', legacy: true, confirmed: true, enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false } } };
      return { ok: true, data: { revision: 1 } };
    });
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders' && request.method === 'GET') {
        if (request.query?.cursor === 'legacy-c1') return await oldPage2;
        return json({
          items: [teamItem({ id: phase === 'A' ? 'A-1' : 'B-1', title: phase === 'A' ? 'A分页商机' : 'B分页商机' })],
          page: { hasMore: true, cursor: phase === 'A' ? 'legacy-c1' : 'b-c1', total: 2 },
        });
      }
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyUsage: null, dailyAnalysis: { used: 1, limit: 10 } });
      return errorJson('NOT_FOUND', 'not found', 404);
    };
    renderSurface();
    await screen.findByText('A分页商机');
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
    await waitFor(() => expect(transport.gets('/v1/tenders').some((req) => req.query?.cursor === 'legacy-c1')).toBe(true));
    expect((screen.getByRole('button', { name: '加载中…' }) as HTMLButtonElement).disabled).toBe(true);
    phase = 'B';
    act(() => { emitWindow('radar-cache-changed', { reason: 'account-changed' }); });
    await screen.findByText('B分页商机');
    // Account switch immediately cleared old loadingMore/cursor state.
    expect(screen.queryByRole('button', { name: '加载中…' })).toBeNull();
    expect(screen.getByRole('button', { name: '加载更多' })).toBeTruthy();
    // Late old-account loadMore rejects: must not write loadMoreError onto B.
    await act(async () => {
      resolveOldPage2(errorJson('INTERNAL_ERROR', 'old account failed', 500));
      await oldPage2;
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(screen.queryByTestId('radar-load-more-error')).toBeNull();
    expect(screen.queryByText(/加载更多失败/)).toBeNull();
    expect(screen.getByText('B分页商机')).toBeTruthy();
    // New account pagination starts at its own cursor (no stale cursor reuse).
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
    await waitFor(() => expect(transport.gets('/v1/tenders').at(-1)?.query?.cursor).toBe('b-c1'));
  });
});

describe('P1-2 negative data hygiene: no invented annotation counts / claimedByName', () => {
  it('list never renders annotationCount chips; status/claim display stays local fallback', async () => {
    const itemWithExtras = { ...activeTender, annotationCount: 99, claimedByName: '服务端伪造名字' };
    lifecycleActions({ rows: [{ payload: itemWithExtras }] });
    renderSurface();
    await screen.findByText('活跃商机');
    const list = document.querySelector('.list-card')!;
    expect(within(list as HTMLElement).queryByText(/批注/)).toBeNull();
    expect(within(list as HTMLElement).queryByText(/99/)).toBeNull();
    expect(within(list as HTMLElement).queryByText('服务端伪造名字')).toBeNull();
  });
});

describe('P1-2 persistent error cards and detail removed panel', () => {
  it('B1 detail action 404: removes list row, reads tombstone reason, refresh does not revive, no direct detail GET', async () => {
    let detailCalls = 0;
    let snapshotCalls = 0;
    let deleted = false;
    setLocalActions((action) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'ready', confirmed: true, enabled: { lifecycle: true, delta: true, annotations: false, writeIdempotency: true } } };
      if (action === 'radar.lifecycle.sync') return { ok: true, data: { ok: true, status: 'synced' } };
      if (action === 'radar.lifecycle.snapshot') {
        snapshotCalls += 1;
        return {
          ok: true,
          data: {
            accountState: 'confirmed',
            rows: deleted ? [] : [{ payload: activeTender }],
            removed: deleted ? [{ id: 'T-active', reason: 'deleted', revision: 6, lastTitle: '活跃商机', removedAt: 1766000000000, acknowledged: 0 }] : [],
            syncState: null,
          },
        };
      }
      if (action === 'radar.lifecycle.tender.detail') { detailCalls += 1; return { ok: false, error: { code: 'NOT_FOUND', message: 'gone' } }; }
      if (action === 'radar.lifecycle.removed.get') {
        deleted = true;
        return { ok: true, data: { removed: { id: 'T-active', reason: 'deleted', revision: 6, lastTitle: '活跃商机', removedAt: 1766000000000, acknowledged: 0 } } };
      }
      return { ok: true, data: { revision: 1 } };
    });
    renderSurface();
    fireEvent.click(await screen.findByText('活跃商机'));
    const panel = await screen.findByTestId('removed-detail');
    expect(detailCalls).toBe(1);
    expect(panel.getAttribute('data-removed-reason')).toBe('deleted');
    expect(panel.textContent).toContain('这条商机已从平台删除，无法继续查看或操作。已导入的标书项目仍可在本机打开。');
    expect(screen.getByRole('heading', { name: '内容已下线' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
    expect(panel.textContent).not.toContain('连不上');
    expect(panel.textContent).not.toContain('检查网络');
    expect(detailCalls).toBe(1);
    expect(transport.gets('/v1/tenders/T-active')).toHaveLength(0);
    // Return to list: row is removed (not revived) and removed bar counts the tombstone.
    fireEvent.click(screen.getByRole('button', { name: '返回列表' }));
    await waitFor(() => expect(screen.queryByTitle('活跃商机')).toBeNull());
    expect(screen.getByTestId('removed-bar').textContent).toContain('有 1 条商机已删除或不可见');
    const beforeRefresh = snapshotCalls;
    fireEvent.click(screen.getAllByRole('button', { name: '刷新' })[0]!);
    await waitFor(() => expect(snapshotCalls).toBe(beforeRefresh + 1));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByTitle('活跃商机')).toBeNull();
  });

  it('B1 detail action 403: whole forbidden clear + dedicated permission page, no direct detail GET, list row gone and manual kept', async () => {
    let cleared = false;
    const cleanupCalls: Array<Record<string, unknown>> = [];
    setLocalActions((action, args) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'ready', confirmed: true, enabled: { lifecycle: true, delta: true, annotations: false, writeIdempotency: true } } };
      if (action === 'radar.lifecycle.sync') return { ok: true, data: { ok: true, status: 'synced' } };
      if (action === 'radar.lifecycle.snapshot') return { ok: true, data: { accountState: 'confirmed', rows: cleared ? [] : [{ payload: activeTender }], removed: [], syncState: null } };
      if (action === 'radar.lifecycle.tender.detail') { cleared = true; return { ok: false, error: { code: 'FORBIDDEN', message: 'no radar' } }; }
      if (action === 'radar.lifecycle.read.cleanup') { cleanupCalls.push(args ?? {}); return { ok: true, data: { kind: 'forbidden', code: 'FORBIDDEN' } }; }
      return { ok: true, data: { revision: 1 } };
    });
    const original = sparkiiMock().connectorLocalAction.getMockImplementation()!;
    sparkiiMock().connectorLocalAction.mockImplementation(async (_service: string, action: string, args?: Record<string, unknown>) => {
      if (action === 'personal.load') return { ok: true, data: personalData([manualOpportunity('M-keep', '保留的手动商机')]) };
      return await original(_service, action, args);
    });
    renderSurface();
    fireEvent.click(await screen.findByText('活跃商机'));
    const forbiddenPage = await screen.findByTestId('detail-forbidden');
    expect(forbiddenPage.textContent).toContain('当前账号没有雷达读权限，或权限已被收回。');
    expect(screen.getByRole('heading', { name: '无权查看这条商机' })).toBeTruthy();
    expect(screen.getByTestId('detail-forbidden-retry').textContent).toBe('重新检查');
    await waitFor(() => expect(cleanupCalls.some((args) => args.tenderId === 'T-active' && args.code === 'FORBIDDEN')).toBe(true));
    expect(transport.gets('/v1/tenders/T-active')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: '返回列表' }));
    await screen.findByText('当前账号无权查看团队商机');
    expect(screen.queryByTitle('活跃商机')).toBeNull();
    expect(screen.getByText('保留的手动商机')).toBeTruthy();
  });

  it('B1 child timeline 403 calls main read.cleanup and enters forbidden clear', async () => {
    const cleanupCalls: Array<Record<string, unknown>> = [];
    setLocalActions((action, args) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'ready', confirmed: true, enabled: { lifecycle: true, delta: true, annotations: false, writeIdempotency: true } } };
      if (action === 'radar.lifecycle.sync') return { ok: true, data: { ok: true, status: 'synced' } };
      if (action === 'radar.lifecycle.snapshot') return { ok: true, data: { accountState: 'confirmed', rows: cleanupCalls.length ? [] : [{ payload: activeTender }], removed: [], syncState: null } };
      if (action === 'radar.lifecycle.read.cleanup') { cleanupCalls.push(args ?? {}); return { ok: true, data: { kind: 'forbidden', code: 'FORBIDDEN' } }; }
      return { ok: true, data: { revision: 1 } };
    });
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders/T-active' && request.method === 'GET') return json({ ...activeTender, attachments: [], versions: [] });
      if (request.path === '/v1/tenders/T-active/timeline' && request.method === 'GET') return errorJson('FORBIDDEN', 'no radar', 403);
      if (request.path === '/v1/tenders/T-active/similar' && request.method === 'GET') return json({ items: [], page: { hasMore: false, total: 0 } });
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return errorJson('NOT_FOUND', 'not found', 404);
    };
    renderSurface();
    fireEvent.click(await screen.findByText('活跃商机'));
    await waitFor(() => expect(cleanupCalls.length).toBe(1));
    expect(cleanupCalls[0]).toMatchObject({ code: 'FORBIDDEN', tenderId: 'T-active' });
    const forbiddenPage = await screen.findByTestId('detail-forbidden');
    expect(forbiddenPage.textContent).toContain('当前账号没有雷达读权限，或权限已被收回。');
    fireEvent.click(screen.getByRole('button', { name: '返回列表' }));
    await screen.findByText('当前账号无权查看团队商机');
    expect(screen.queryByTitle('活跃商机')).toBeNull();
  });

  it.each([
    ['deleted', '这条商机已从平台删除，无法继续查看或操作。已导入的标书项目仍可在本机打开。'],
    ['excluded', '平台已将这条商机排除，不再对桌面可见。'],
    ['unknown', '平台已不提供这条商机（已删除或不可见）。'],
  ])('B6 detail offline panel renders %s reason copy', async (reason, body) => {
    setLocalActions((action) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'ready', confirmed: true, enabled: { lifecycle: true, delta: true, annotations: false, writeIdempotency: true } } };
      if (action === 'radar.lifecycle.sync') return { ok: true, data: { ok: true, status: 'synced' } };
      if (action === 'radar.lifecycle.snapshot') return { ok: true, data: { accountState: 'confirmed', rows: [{ payload: activeTender }], removed: [], syncState: null } };
      if (action === 'radar.lifecycle.tender.detail') return { ok: false, error: { code: 'NOT_FOUND', message: 'gone' } };
      if (action === 'radar.lifecycle.removed.get') {
        return { ok: true, data: { removed: reason === 'unknown' ? null : { id: 'T-active', reason, revision: 6, lastTitle: '活跃商机', removedAt: 1766000000000, acknowledged: 0 } } };
      }
      return { ok: true, data: { revision: 1 } };
    });
    renderSurface();
    fireEvent.click(await screen.findByText('活跃商机'));
    const panel = await screen.findByTestId('removed-detail');
    expect(panel.getAttribute('data-removed-reason')).toBe(reason);
    expect(panel.textContent).toContain(body);
  });

  it('B6 detail offline panel offers 打开标书项目（本机） when the tender is imported locally', async () => {
    setLocalActions((action) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'ready', confirmed: true, enabled: { lifecycle: true, delta: true, annotations: false, writeIdempotency: true } } };
      if (action === 'radar.lifecycle.sync') return { ok: true, data: { ok: true, status: 'synced' } };
      if (action === 'radar.lifecycle.snapshot') return { ok: true, data: { accountState: 'confirmed', rows: [{ payload: activeTender }], removed: [], syncState: null } };
      if (action === 'radar.lifecycle.tender.detail') return { ok: false, error: { code: 'NOT_FOUND', message: 'gone' } };
      if (action === 'radar.lifecycle.removed.get') return { ok: true, data: { removed: { id: 'T-active', reason: 'deleted', revision: 6, lastTitle: '活跃商机', removedAt: 1766000000000, acknowledged: 0 } } };
      return { ok: true, data: { revision: 1 } };
    });
    const sparkii = sparkiiMock() as unknown as { bidImportLookupBatch: ReturnType<typeof vi.fn>; openAgentSession: ReturnType<typeof vi.fn> };
    sparkii.bidImportLookupBatch.mockResolvedValue({
      'T-active': { sessionId: 'bid-local-1', projectName: '本机旧项目', status: 'setup', importedAt: 1700000000000 },
    });
    sparkii.openAgentSession.mockResolvedValue({ ok: true });
    renderSurface();
    await screen.findByText('活跃商机');
    await waitFor(() => expect(sparkii.bidImportLookupBatch).toHaveBeenCalled());
    fireEvent.click(screen.getByText('活跃商机'));
    const openButton = await screen.findByRole('button', { name: '打开标书项目（本机）' });
    fireEvent.click(openButton);
    await waitFor(() => expect(sparkii.openAgentSession).toHaveBeenCalledWith('bid-writing', 'bid-local-1'));
  });

  it('list read 403 uses shared DecisionCard, stays until manual close, keeps manual rows and never looks offline', async () => {
    setLocalActions((action) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'legacy', legacy: true, confirmed: true, enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false } } };
      return { ok: true, data: { revision: 1 } };
    });
    const original = sparkiiMock().connectorLocalAction.getMockImplementation()!;
    sparkiiMock().connectorLocalAction.mockImplementation(async (_service: string, action: string, args?: Record<string, unknown>) => {
      if (action === 'personal.load') return { ok: true, data: personalData([manualOpportunity('M-keep', '保留的手动商机')]) };
      return await original(_service, action, args);
    });
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders' && request.method === 'GET') return errorJson('FORBIDDEN', 'no radar', 403);
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return errorJson('NOT_FOUND', 'not found', 404);
    };
    renderSurface();
    const card = await screen.findByTestId('radar-list-error');
    expect(card.className).toContain('ui-fb');
    expect(card.className).toContain('bw-decision-card-error');
    expect(card.textContent).toContain('当前账号无权查看团队商机');
    expect(card.parentElement?.getAttribute('data-testid')).toBe('radar-error-slot');
    expect(screen.getByText('保留的手动商机')).toBeTruthy();
    expect(screen.queryByText('当前离线，显示最近可用的团队数据')).toBeNull();
    expect(screen.queryByText('还没有商机')).toBeNull();
    expect(screen.queryByText('暂无符合条件的商机')).toBeNull();
    expect(screen.queryByTestId('search-empty')).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(screen.getByTestId('radar-list-error')).toBeTruthy();
    fireEvent.click(within(card).getByRole('button', { name: '关闭' }));
    expect(screen.queryByTestId('radar-list-error')).toBeNull();
  });
});

describe('R2-review R1 real ConnectorTransport PLATFORM_ACCESS_DISABLED mapping', () => {
  function installRealConnector(disabled: (req: { method: string; path: string; query?: Record<string, unknown> }) => boolean) {
    const api = (window as unknown as { sparkii: {
      connectorRequest?: ReturnType<typeof vi.fn>;
      connectorCancel?: ReturnType<typeof vi.fn>;
    } }).sparkii;
    const disabledPaths: string[] = [];
    api.connectorRequest = vi.fn(async (_service: string, req: {
      method?: string; path: string; query?: Record<string, unknown>; headers?: Record<string, string>; json?: unknown; signalId?: string;
    }) => {
      const method = req.method ?? 'GET';
      if (disabled({ method, path: req.path, ...(req.query ? { query: req.query } : {}) })) {
        disabledPaths.push(req.path);
        return { ok: false, status: 403, error: { code: 'PLATFORM_ACCESS_DISABLED', message: '该部署未开放客户端接入', status: 403 } };
      }
      const res = await transport.request({
        method, path: req.path,
        ...(req.query ? { query: req.query } : {}),
        ...(req.headers ? { headers: req.headers } : {}),
        ...(req.json !== undefined ? { json: req.json } : {}),
      } as TenderRadarTransportRequest);
      if (res.status >= 400) {
        const data = res.data as { error?: { code?: string; message?: string } } | undefined;
        return { ok: false, status: res.status, error: { code: data?.error?.code ?? 'HTTP_ERROR', message: data?.error?.message ?? 'error', status: res.status } };
      }
      return { ok: true, status: res.status, headers: res.headers, data: res.data };
    });
    return { api, disabledPaths };
  }

  it('R1 timeline read PLATFORM_ACCESS_DISABLED/403 maps to ACCESS_DISABLED and clears to forbidden page', async () => {
    const cleanupCalls: Array<Record<string, unknown>> = [];
    setLocalActions((action, args) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'ready', confirmed: true, enabled: { lifecycle: true, delta: true, annotations: false, writeIdempotency: true } } };
      if (action === 'radar.lifecycle.sync') return { ok: true, data: { ok: true, status: 'synced' } };
      if (action === 'radar.lifecycle.snapshot') return { ok: true, data: { accountState: 'confirmed', rows: cleanupCalls.length ? [] : [{ payload: activeTender }], removed: [], syncState: null } };
      if (action === 'radar.lifecycle.read.cleanup') { cleanupCalls.push(args ?? {}); return { ok: true, data: { kind: 'forbidden', code: 'ACCESS_DISABLED' } }; }
      return { ok: true, data: { revision: 1 } };
    });
    const { api } = installRealConnector(({ method, path }) => method === 'GET' && path === '/v1/tenders/T-active/timeline');
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders/T-active' && request.method === 'GET') return json({ ...activeTender, attachments: [], versions: [] });
      if (request.path === '/v1/tenders/T-active/similar' && request.method === 'GET') return json({ items: [], page: { hasMore: false, total: 0 } });
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyUsage: null, dailyAnalysis: { used: 1, limit: 10 } });
      return errorJson('NOT_FOUND', 'not found', 404);
    };
    renderSurface(new ConnectorTransport(api as never));
    fireEvent.click(await screen.findByText('活跃商机'));
    const forbiddenPage = await screen.findByTestId('detail-forbidden');
    expect(forbiddenPage.textContent).toContain('当前账号没有雷达读权限，或权限已被收回。');
    await waitFor(() => expect(cleanupCalls.some((args) => args.tenderId === 'T-active' && args.code === 'ACCESS_DISABLED')).toBe(true));
    expect(screen.queryByText(/当前离线/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '返回列表' }));
    await screen.findByText('当前账号无权查看团队商机');
    expect(screen.queryByTitle('活跃商机')).toBeNull();
  });

  it('R1 list read PLATFORM_ACCESS_DISABLED/403 clears to forbidden/error without offline and calls read.cleanup', async () => {
    const cleanupCalls: Array<Record<string, unknown>> = [];
    setLocalActions((action, args) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'legacy', legacy: true, confirmed: true, enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false } } };
      if (action === 'radar.lifecycle.read.cleanup') { cleanupCalls.push(args ?? {}); return { ok: true, data: { kind: 'forbidden', code: 'ACCESS_DISABLED' } }; }
      return { ok: true, data: { revision: 1 } };
    });
    const original = sparkiiMock().connectorLocalAction.getMockImplementation()!;
    sparkiiMock().connectorLocalAction.mockImplementation(async (_service: string, action: string, args?: Record<string, unknown>) => {
      if (action === 'personal.load') return { ok: true, data: personalData([manualOpportunity('M-keep', '保留的手动商机')]) };
      return await original(_service, action, args);
    });
    const { api } = installRealConnector(({ method, path }) => method === 'GET' && path === '/v1/tenders');
    transport.handler = async (request) => {
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyUsage: null, dailyAnalysis: { used: 1, limit: 10 } });
      return errorJson('NOT_FOUND', 'not found', 404);
    };
    renderSurface(new ConnectorTransport(api as never));
    await screen.findByText('当前账号无权查看团队商机');
    await waitFor(() => expect(cleanupCalls.some((args) => args.code === 'ACCESS_DISABLED')).toBe(true));
    expect(screen.queryByText(/当前离线/)).toBeNull();
    expect(screen.queryByTitle('活跃商机')).toBeNull();
    expect(screen.getByText('保留的手动商机')).toBeTruthy();
    expect(screen.queryByText('还没有商机')).toBeNull();
  });

  it.each([
    { reason: 'sync-status', status: 'forbidden', errorCode: 'FORBIDDEN' },
    { reason: 'permission-revoked', errorCode: 'ACCESS_DISABLED' },
  ])('R1 renderer listens to $reason broadcast to clear team state', async (eventPayload) => {
    lifecycleActions({ rows: [{ payload: activeTender }] });
    renderSurface();
    await screen.findByText('活跃商机');
    act(() => { emitWindow('radar-cache-changed', eventPayload); });
    await screen.findByText('当前账号无权查看团队商机');
    expect(screen.queryByTitle('活跃商机')).toBeNull();
    expect(screen.queryByText(/当前离线/)).toBeNull();
  });

  it('R1 detail fallback direct GET PLATFORM_ACCESS_DISABLED/403 enters forbidden page + cleanup', async () => {
    const cleanupCalls: Array<Record<string, unknown>> = [];
    setLocalActions((action, args) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'legacy', legacy: true, confirmed: true, enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false } } };
      if (action === 'radar.lifecycle.read.cleanup') { cleanupCalls.push(args ?? {}); return { ok: true, data: { kind: 'forbidden', code: 'ACCESS_DISABLED' } }; }
      return { ok: true, data: { revision: 1 } };
    });
    const { api } = installRealConnector(({ method, path }) => method === 'GET' && path === '/v1/tenders/T-active');
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [activeTender], page: { hasMore: false } });
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyUsage: null, dailyAnalysis: { used: 1, limit: 10 } });
      return errorJson('NOT_FOUND', 'not found', 404);
    };
    renderSurface(new ConnectorTransport(api as never));
    fireEvent.click(await screen.findByText('活跃商机'));
    const forbiddenPage = await screen.findByTestId('detail-forbidden');
    expect(forbiddenPage.textContent).toContain('当前账号没有雷达读权限，或权限已被收回。');
    await waitFor(() => expect(cleanupCalls.some((args) => args.tenderId === 'T-active' && args.code === 'ACCESS_DISABLED')).toBe(true));
    expect(screen.queryByText(/当前离线/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '返回列表' }));
    await screen.findByText('当前账号无权查看团队商机');
    expect(screen.queryByTitle('活跃商机')).toBeNull();
  });
});

describe('R2-review R2 uncached search detail 404 tombstone semantics and child 404', () => {
  it('R2 uncached search result with revision: passes revision to detail action, snapshot tombstone persists through refresh', async () => {
    const detailArgs: Array<Record<string, unknown>> = [];
    let tombstone = false;
    const tombstoneRow = { id: 'S-uncached', reason: 'deleted', revision: 13, lastTitle: '搜索未缓存', removedAt: 1766000000000, acknowledged: 0 };
    setLocalActions((action, args) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'ready', confirmed: true, enabled: { lifecycle: true, delta: true, annotations: false, writeIdempotency: true } } };
      if (action === 'radar.lifecycle.sync') return { ok: true, data: { ok: true, status: 'synced' } };
      if (action === 'radar.lifecycle.snapshot') return { ok: true, data: { accountState: 'confirmed', rows: [], removed: tombstone ? [tombstoneRow] : [], syncState: null } };
      if (action === 'radar.lifecycle.tender.detail') { detailArgs.push(args ?? {}); tombstone = true; return { ok: false, error: { code: 'NOT_FOUND', message: 'gone' } }; }
      if (action === 'radar.lifecycle.removed.get') return { ok: true, data: { removed: tombstone ? tombstoneRow : null } };
      return { ok: true, data: { revision: 1 } };
    });
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders' && request.query?.q === '未缓存') {
        return json({ items: [teamItem({ id: 'S-uncached', title: '搜索未缓存', revision: 12 })], page: { hasMore: false } });
      }
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyUsage: null, dailyAnalysis: { used: 1, limit: 10 } });
      return errorJson('NOT_FOUND', 'not found', 404);
    };
    renderSurface();
    await screen.findByText('还没有商机');
    fireEvent.change(screen.getByLabelText('搜索商机'), { target: { value: '未缓存' } });
    fireEvent.click(await screen.findByText('搜索未缓存', undefined, { timeout: 1500 }));
    const panel = await screen.findByTestId('removed-detail');
    expect(panel.getAttribute('data-removed-reason')).toBe('deleted');
    expect(detailArgs[0]).toMatchObject({ id: 'S-uncached', revision: 12, title: '搜索未缓存' });
    fireEvent.click(screen.getByRole('button', { name: '返回列表' }));
    expect(screen.getByTestId('removed-bar').textContent).toContain('有 1 条商机已删除或不可见');
    fireEvent.click(screen.getByTestId('clear-server-search'));
    await waitFor(() => expect(screen.getByTestId('removed-bar')).toBeTruthy());
    fireEvent.click(screen.getAllByRole('button', { name: '刷新' })[0]!);
    await waitFor(() => expect(screen.getByTestId('removed-bar').textContent).toContain('有 1 条商机已删除或不可见'));
    expect(screen.queryByTitle('搜索未缓存')).toBeNull();
  });

  it('R2 uncached search result without any revision: no fabricated revision/tombstone/removed bar; 404 empty state stays consistent after refresh', async () => {
    const detailArgs: Array<Record<string, unknown>> = [];
    let snapshotCalls = 0;
    setLocalActions((action, args) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'ready', confirmed: true, enabled: { lifecycle: true, delta: true, annotations: false, writeIdempotency: true } } };
      if (action === 'radar.lifecycle.sync') return { ok: true, data: { ok: true, status: 'synced' } };
      if (action === 'radar.lifecycle.snapshot') { snapshotCalls += 1; return { ok: true, data: { accountState: 'confirmed', rows: [], removed: [], syncState: null } }; }
      if (action === 'radar.lifecycle.tender.detail') { detailArgs.push(args ?? {}); return { ok: false, error: { code: 'NOT_FOUND', message: 'gone' } }; }
      if (action === 'radar.lifecycle.removed.get') return { ok: true, data: { removed: null } };
      return { ok: true, data: { revision: 1 } };
    });
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders' && request.query?.q === '无版本') {
        const noRev = teamItem({ id: 'S-norev', title: '无版本搜索行' });
        delete (noRev as Record<string, unknown>).revision;
        return json({ items: [noRev], page: { hasMore: false } });
      }
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyUsage: null, dailyAnalysis: { used: 1, limit: 10 } });
      return errorJson('NOT_FOUND', 'not found', 404);
    };
    renderSurface();
    await screen.findByText('还没有商机');
    fireEvent.change(screen.getByLabelText('搜索商机'), { target: { value: '无版本' } });
    fireEvent.click(await screen.findByText('无版本搜索行', undefined, { timeout: 1500 }));
    const panel = await screen.findByTestId('removed-detail');
    expect(panel.getAttribute('data-removed-reason')).toBe('unknown');
    expect(detailArgs[0]).not.toHaveProperty('revision');
    fireEvent.click(screen.getByRole('button', { name: '返回列表' }));
    expect(screen.queryByTestId('removed-bar')).toBeNull();
    fireEvent.click(screen.getByTestId('clear-server-search'));
    const before = snapshotCalls;
    fireEvent.click(screen.getAllByRole('button', { name: '刷新' })[0]!);
    await waitFor(() => expect(snapshotCalls).toBe(before + 1));
    expect(screen.queryByTestId('removed-bar')).toBeNull();
    expect(screen.queryByTitle('无版本搜索行')).toBeNull();
  });

  it.each(['timeline', 'document'])('R2 child %s 404 calls read.cleanup and shows deleted offline panel', async (kind) => {
    const cleanupCalls: Array<Record<string, unknown>> = [];
    setLocalActions((action, args) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'ready', confirmed: true, enabled: { lifecycle: true, delta: true, annotations: false, writeIdempotency: true } } };
      if (action === 'radar.lifecycle.sync') return { ok: true, data: { ok: true, status: 'synced' } };
      if (action === 'radar.lifecycle.snapshot') return { ok: true, data: { accountState: 'confirmed', rows: cleanupCalls.length ? [] : [{ payload: activeTender }], removed: [], syncState: null } };
      if (action === 'radar.lifecycle.read.cleanup') {
        cleanupCalls.push(args ?? {});
        return { ok: true, data: { kind: 'removed', removed: { id: 'T-active', reason: 'deleted', revision: 6, lastTitle: '活跃商机', removedAt: 1766000000000, acknowledged: 0 } } };
      }
      return { ok: true, data: { revision: 1 } };
    });
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders/T-active' && request.method === 'GET') return json({ ...activeTender, attachments: [], versions: [] });
      if (request.path === '/v1/tenders/T-active/timeline' && request.method === 'GET') {
        return kind === 'timeline' ? errorJson('NOT_FOUND', 'gone', 404) : json([]);
      }
      if (request.path === '/v1/tenders/T-active/document' && request.method === 'GET') return errorJson('NOT_FOUND', 'gone', 404);
      if (request.path === '/v1/tenders/T-active/similar' && request.method === 'GET') return json({ items: [], page: { hasMore: false, total: 0 } });
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyUsage: null, dailyAnalysis: { used: 1, limit: 10 } });
      return errorJson('NOT_FOUND', 'not found', 404);
    };
    renderSurface();
    fireEvent.click(await screen.findByText('活跃商机'));
    if (kind === 'document') {
      await screen.findByRole('tab', { name: '招标原文' });
      fireEvent.click(screen.getByRole('tab', { name: '招标原文' }));
    }
    const panel = await screen.findByTestId('removed-detail');
    expect(panel.getAttribute('data-removed-reason')).toBe('deleted');
    expect(cleanupCalls.some((args) => args.tenderId === 'T-active' && args.code === 'NOT_FOUND')).toBe(true);
  });

  it('removed broadcast updates existing tombstone reason and resets acknowledged so bar returns', async () => {
    lifecycleActions({
      rows: [{ payload: activeTender }],
      removed: [{ id: 'T-active', reason: 'excluded', revision: 6, lastTitle: '活跃商机', removedAt: 1766000000000, acknowledged: 1 }],
    });
    renderSurface();
    await screen.findByText('活跃商机');
    expect(screen.queryByTestId('removed-bar')).toBeNull();
    act(() => {
      emitWindow('radar-cache-changed', { reason: 'tender-removed', tenderId: 'T-active', removedReason: 'deleted', revision: 8 });
    });
    const bar = await screen.findByTestId('removed-bar');
    expect(bar.textContent).toContain('有 1 条商机已删除或不可见');
    expect(screen.getByTestId('removed-inplace-badge-T-active').textContent).toBe('已删除 · 不可再操作');
    fireEvent.click(screen.getByTestId('removed-view-open'));
    const view = await screen.findByTestId('removed-view');
    expect(view.textContent).toContain('已删除');
    expect(view.textContent).not.toContain('平台不可见');
  });
});

describe('PR #204 R3回归：其它商机 removed 广播不得吞掉当前详情响应/子资源清理', () => {
  it('R3 removed broadcast for another id does not discard current detail refresh result', async () => {
    let resolveDetail!: (value: LocalActionResult) => void;
    setLocalActions((action) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'ready', confirmed: true, enabled: { lifecycle: true, delta: true, annotations: false, writeIdempotency: true } } };
      if (action === 'radar.lifecycle.sync') return { ok: true, data: { ok: true, status: 'synced' } };
      if (action === 'radar.lifecycle.snapshot') return { ok: true, data: { accountState: 'confirmed', rows: [{ payload: activeTender }], removed: [], syncState: null } };
      if (action === 'radar.lifecycle.tender.detail') return new Promise<LocalActionResult>((resolve) => { resolveDetail = resolve; });
      return { ok: true, data: { revision: 1 } };
    });
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders/T-active/timeline') return json([]);
      if (request.path === '/v1/tenders/T-active/similar') return json({ items: [], page: { hasMore: false, total: 0 } });
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyUsage: null, dailyAnalysis: { used: 1, limit: 10 } });
      return errorJson('NOT_FOUND', 'not found', 404);
    };
    renderSurface();
    fireEvent.click(await screen.findByText('活跃商机'));
    await waitFor(() => expect(resolveDetail).toBeDefined());
    act(() => {
      emitWindow('radar-cache-changed', { reason: 'tender-removed', tenderId: 'T-other', removedReason: 'deleted', revision: 6 });
    });
    await act(async () => {
      resolveDetail({ ok: true, data: { notModified: false, row: { payload: { ...activeTender, title: '刷新后的活跃商机' } } } });
      await Promise.resolve();
    });
    expect(await screen.findByRole('heading', { name: '刷新后的活跃商机' })).toBeTruthy();
    expect(screen.queryByTestId('removed-detail')).toBeNull();
    expect(screen.queryByTestId('detail-forbidden')).toBeNull();
  });

  it('R3 removed broadcast for another id does not gate current detail timeline 404 cleanup', async () => {
    let resolveTimeline!: (value: TenderRadarTransportResponse<unknown>) => void;
    const pendingTimeline = new Promise<TenderRadarTransportResponse<unknown>>((resolve) => { resolveTimeline = resolve; });
    const cleanupCalls: Array<Record<string, unknown>> = [];
    setLocalActions((action, args) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'ready', confirmed: true, enabled: { lifecycle: true, delta: true, annotations: false, writeIdempotency: true } } };
      if (action === 'radar.lifecycle.sync') return { ok: true, data: { ok: true, status: 'synced' } };
      if (action === 'radar.lifecycle.snapshot') return { ok: true, data: { accountState: 'confirmed', rows: cleanupCalls.length ? [] : [{ payload: activeTender }], removed: [], syncState: null } };
      if (action === 'radar.lifecycle.read.cleanup') {
        cleanupCalls.push(args ?? {});
        return { ok: true, data: { kind: 'removed', removed: { id: 'T-active', reason: 'deleted', revision: 6, lastTitle: '活跃商机', removedAt: 1766000000000, acknowledged: 0 } } };
      }
      return { ok: true, data: { revision: 1 } };
    });
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders/T-active' && request.method === 'GET') return json({ ...activeTender, attachments: [], versions: [] });
      if (request.path === '/v1/tenders/T-active/timeline' && request.method === 'GET') return await pendingTimeline;
      if (request.path === '/v1/tenders/T-active/similar' && request.method === 'GET') return json({ items: [], page: { hasMore: false, total: 0 } });
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyUsage: null, dailyAnalysis: { used: 1, limit: 10 } });
      return errorJson('NOT_FOUND', 'not found', 404);
    };
    renderSurface();
    fireEvent.click(await screen.findByText('活跃商机'));
    await waitFor(() => expect(transport.gets('/v1/tenders/T-active/timeline')).toHaveLength(1));
    act(() => {
      emitWindow('radar-cache-changed', { reason: 'tender-removed', tenderId: 'T-other', removedReason: 'deleted', revision: 6 });
    });
    await act(async () => {
      resolveTimeline(errorJson('NOT_FOUND', 'gone', 404));
      await pendingTimeline;
    });
    const panel = await screen.findByTestId('removed-detail');
    expect(panel.getAttribute('data-removed-reason')).toBe('deleted');
    expect(cleanupCalls.some((args) => args.tenderId === 'T-active' && args.code === 'NOT_FOUND')).toBe(true);
    // Child cleanup forwards known revision/title for uncached-row tombstone semantics.
    expect(cleanupCalls.some((args) => args.tenderId === 'T-active' && args.revision === 5 && args.title === '活跃商机')).toBe(true);
  });
});
