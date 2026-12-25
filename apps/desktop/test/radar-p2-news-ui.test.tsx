import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TenderRadarTransport, TenderRadarTransportRequest, TenderRadarTransportResponse } from '../../../packages/connectors/src/tender-radar/index.js';
import TenderRadarSurface from '../agents/tender-radar/surface/index.js';
import { ApprovalInboxProvider } from '../src/trust/ApprovalInbox.js';
import { RadarApi, describeError, describeFailure } from '../agents/tender-radar/surface/api-client.js';
import { TenderRadarError, type TenderConflictCurrent } from '../../../packages/connectors/src/tender-radar/index.js';
import { PersonalStore } from '../agents/tender-radar/surface/personal-store.js';
import { installMemoryStorage } from './fixtures/memory-storage.js';
import type { AgentSurfaceProps } from '../src/surface/contract.js';
import type { RadarCapabilitySnapshotLike } from '../agents/tender-radar/surface/capability-gates.js';

const noopActions: AgentSurfaceProps['actions'] = {
  newSession: vi.fn(), openSession: vi.fn(), startWorkflow: vi.fn(), review: vi.fn(),
  requestExport: vi.fn(), chooseDocument: vi.fn(), readDocumentBytes: vi.fn(),
};
const props: AgentSurfaceProps = {
  agent: { id: 'tender-radar', name: '招标雷达', surfaceType: 'custom' },
  sessionId: null, mode: 'live', session: { entries: [], streaming: false, meta: {} }, actions: noopActions,
};

interface RecordedRequest {
  method: string;
  path: string;
  query?: Record<string, unknown>;
  headers: Record<string, string>;
}
class StubTransport implements TenderRadarTransport {
  requests: RecordedRequest[] = [];
  handler: (request: TenderRadarTransportRequest, index: number) => Promise<TenderRadarTransportResponse<unknown>> = async () => json({ error: { code: 'NOT_FOUND', message: 'unhandled' } }, 404);
  async request<T>(request: TenderRadarTransportRequest): Promise<TenderRadarTransportResponse<T>> {
    const rec: RecordedRequest = {
      method: request.method, path: request.path,
      ...(request.query ? { query: { ...request.query } } : {}),
      headers: { ...(request.headers ?? {}) },
    };
    this.requests.push(rec);
    return await this.handler(request, this.requests.length) as TenderRadarTransportResponse<T>;
  }
  subscribe(): AsyncIterable<never> { return (async function* () {})(); }
  gets(path: string): RecordedRequest[] { return this.requests.filter((r) => r.method === 'GET' && r.path === path); }
}

function json(data: unknown, status = 200, headers: Record<string, string> = {}): TenderRadarTransportResponse<unknown> {
  return { status, headers: { 'content-type': 'application/json', ...headers }, data };
}
function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}
function readyCapability(enabled: Partial<NonNullable<RadarCapabilitySnapshotLike['enabled']>>): RadarCapabilitySnapshotLike {
  return {
    state: 'ready', legacy: false, confirmed: true,
    enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false, ...enabled },
  };
}
const LEGACY_CAPABILITY: RadarCapabilitySnapshotLike = {
  state: 'legacy', legacy: true, confirmed: true,
  enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false },
};

interface FixtureOptions {
  capability?: RadarCapabilitySnapshotLike | (() => RadarCapabilitySnapshotLike | Promise<RadarCapabilitySnapshotLike>);
  localAction?: (action: string, args: Record<string, unknown>) => Promise<unknown> | unknown;
  platformStatus?: () => Promise<Record<string, unknown> | null>;
  personalLoad?: () => Promise<unknown>;
}

function createFixture(options: FixtureOptions = {}) {
  const transport = new StubTransport();
  const listeners: Record<string, Set<(payload: unknown) => void>> = {};
  const localCalls: Array<{ action: string; args: Record<string, unknown> }> = [];
  const readMap: Record<string, string> = {};
  const capabilityHandler = options.capability ?? LEGACY_CAPABILITY;
  const localAction = vi.fn(async (_service: string, action: string, args: Record<string, unknown> = {}) => {
    localCalls.push({ action, args });
    if (options.localAction) {
      const custom = await options.localAction(action, args);
      if (custom !== undefined) return custom;
    }
    if (action === 'radar.capabilities.get') {
      const value = typeof capabilityHandler === 'function' ? await capabilityHandler() : capabilityHandler;
      return { ok: true, data: value };
    }
    if (action === 'personal.load') {
      if (options.personalLoad) return await options.personalLoad();
      return {
        ok: true,
        data: {
          manual: [], shared: [], overlays: {}, annotationDrafts: {}, isolatedSessions: [],
          newsRead: { ...readMap }, privacy: { privateModelAllowed: false, personalContextAllowed: false },
        },
      };
    }
    if (action === 'personal.migration.status') return { ok: true, data: { needed: false, counts: { notes: 0, manual: 0, drafts: 0 } } };
    if (action === 'personal.privacy.recover') return { ok: true, data: { recovered: false } };
    if (action === 'radar.news.read.get') return { ok: true, data: { newsRead: { ...readMap } } };
    if (action === 'radar.news.read.mark') {
      readMap[String(args.id)] = String(args.readAt);
      return { ok: true, data: { newsRead: { ...readMap } } };
    }
    if (action === 'radar.news.read.unmark') {
      delete readMap[String(args.id)];
      return { ok: true, data: { newsRead: { ...readMap } } };
    }
    if (action === 'radar.lifecycle.sync') return { ok: true, data: { ok: true, skipped: true, reason: 'capability-unknown' } };
    if (action === 'radar.lifecycle.removed.list') return { ok: true, data: { items: [] } };
    return { ok: true, data: { revision: 1 } };
  });
  const store = new PersonalStore({
    connectorLocalAction: async (service: string, action: string, args?: Record<string, unknown>) => await localAction(service, action, args) as never,
  } as never);
  const sparkii: Record<string, unknown> = {
    createSession: vi.fn(async () => ({ ok: true, sessionId: `session-${Math.random()}` })),
    promptSession: vi.fn(async () => ({ ok: true })), abortChat: vi.fn(async () => ({ ok: true })),
    isolateSession: vi.fn(async () => ({ ok: true })), connectorValidateTarget: vi.fn(async () => ({ ok: true })),
    connectorGetConfig: vi.fn(async () => ({ ok: true, configured: true, mode: 'live' })),
    connectorSaveConfig: vi.fn(async () => ({ ok: true, configured: true, mode: 'live' })),
    connectorLocalAction: localAction,
    openAgentWithContext: vi.fn(async () => ({ ok: true, sessionId: 'bid-session' })),
    openAgentSession: vi.fn(async () => ({ ok: true })),
    bidImportTender: vi.fn(async () => ({ ok: true, sessionId: 'bid-session' })),
    bidImportLookup: vi.fn(async () => null), bidImportLookupBatch: vi.fn(async () => ({})),
    openChatSession: vi.fn(async () => ({ entries: [] })),
    on: vi.fn((channel: string, listener: (payload: unknown) => void) => {
      (listeners[channel] ??= new Set()).add(listener);
      return () => { listeners[channel]?.delete(listener); };
    }),
    completeText: vi.fn(),
    getChatState: vi.fn(async () => ({ streaming: false, steering: [], followUp: [], contextUsage: null })),
    getChatSession: vi.fn(async () => ({ workspacePath: 'C:/ws/radar', workspaceKind: 'auto' })),
    getSettings: vi.fn(async () => ({ chatDetailLevel: 'standard' })),
    getModelOptions: vi.fn(async () => ({ defaultModel: 'deepseek-v4-flash', models: ['deepseek-v4-flash'], provider: 'deepseek', supportsImages: {}, compatibleModels: [] })),
    listThinkingLevels: vi.fn(async () => ['low', 'medium']), listAgentSkills: vi.fn(async () => ({ skills: [] })),
    setChatModel: vi.fn(async () => ({ ok: true })), setChatThinkingLevel: vi.fn(async () => ({ ok: true })), setChatTitle: vi.fn(async () => ({ ok: true })),
    queueMutate: vi.fn(async () => ({ ok: true, steering: [], followUp: [] })), allocateAutoWorkspace: vi.fn(async () => ({ workspacePath: 'C:/ws/radar' })),
    getPathForFile: vi.fn(() => 'C:/tmp/file'),
    agentDataRead: vi.fn(async () => ({ ok: false, error: 'missing' })),
    agentDataWrite: vi.fn(async () => ({ ok: true })),
    openAttachmentFile: vi.fn(async () => ({ ok: true, path: 'C:/tmp/x' })),
    listPendingApprovals: vi.fn(async () => []), decideApproval: vi.fn(async () => ({ ok: true, status: 'approved' })),
    ...(options.platformStatus ? { platformStatus: options.platformStatus } : {}),
  };
  (window as unknown as { sparkii: unknown }).sparkii = sparkii;
  const api = sparkii;
  const renderSurface = () => render(
    <ApprovalInboxProvider api={api as never}>
      <TenderRadarSurface {...props} radarApi={new RadarApi(api as never, transport)} personalStore={store} />
    </ApprovalInboxProvider>,
  );
  return {
    transport, localAction, localCalls, readMap, store, renderSurface,
    emit: (channel: string, payload: unknown) => { for (const listener of listeners[channel] ?? []) listener(payload); },
  };
}

function newsItem(id: string, over: Record<string, unknown> = {}) {
  return {
    id, category: '政策', kind: 'policy', title: `动态 ${id}`, summary: `摘要 ${id}`,
    url: `https://example.invalid/${id}`, publishedAt: '2026-12-25T08:00:00+08:00', source: '来源',
    revision: 3, ...over,
  };
}
function baseRoutes(transport: StubTransport, newsHandler: (request: TenderRadarTransportRequest, index: number) => Promise<TenderRadarTransportResponse<unknown>>) {
  transport.handler = async (request, index) => {
    if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [], page: { hasMore: false } });
    if (request.path === '/v1/usage' && request.method === 'GET') return json({ dailyAnalysis: { used: 1, limit: 10 } });
    if (request.path === '/v1/news' || request.path.startsWith('/v1/news/')) return await newsHandler(request, index);
    return json({ error: { code: 'NOT_FOUND', message: 'missing' } }, 404);
  };
}

beforeEach(() => {
  installMemoryStorage();
  vi.spyOn(window, 'open').mockImplementation(() => null);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('P2-News UI · paging, filters, legacy gating, pagination', () => {
  it('newsPaging=true first screen sends only {limit:20}, one request, /v1/news/:id 0 until detail', async () => {
    const fixture = createFixture({ capability: readyCapability({ newsPaging: true, crm: false }) });
    baseRoutes(fixture.transport, async () => json({ items: [newsItem('N-1')], page: { hasMore: false } }));
    fixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    await waitFor(() => expect(fixture.transport.gets('/v1/news')).toHaveLength(1));
    expect(fixture.transport.gets('/v1/news')[0]?.query).toEqual({ limit: 20 });
    expect(fixture.transport.requests.filter((r) => r.path.startsWith('/v1/news/'))).toHaveLength(0);
    expect(fixture.localCalls.filter((c) => c.action === 'radar.news.read.get')).toHaveLength(1);
  });

  it('load more sends cursor with current kind, dedupes ids preserving server order, stops on repeated/empty/no-cursor pages', async () => {
    const fixture = createFixture({ capability: readyCapability({ newsPaging: true, crm: false }) });
    let pageCall = 0;
    baseRoutes(fixture.transport, async (request) => {
      pageCall += 1;
      if (pageCall === 1) return json({ items: [newsItem('N-1'), newsItem('N-2')], page: { hasMore: true, cursor: 'c1' } });
      if (request.query?.cursor === 'c1') return json({ items: [newsItem('N-2'), newsItem('N-3')], page: { hasMore: true, cursor: 'c2' } });
      if (request.query?.cursor === 'c2') return json({ items: [newsItem('N-3')], page: { hasMore: true, cursor: 'c2' } });
      return json({ items: [], page: { hasMore: false } });
    });
    fixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    fireEvent.click(screen.getByTestId('ticker-view-all'));
    await screen.findByTestId('news-list');
    await waitFor(() => expect(screen.getByTestId('news-row-N-2')).toBeTruthy());
    expect(screen.getAllByTestId(/^news-row-/).map((row) => row.getAttribute('data-testid'))).toEqual(['news-row-N-1', 'news-row-N-2']);
    fireEvent.click(screen.getByTestId('news-load-more'));
    await waitFor(() => expect(fixture.transport.gets('/v1/news')).toHaveLength(2));
    expect(fixture.transport.gets('/v1/news')[1]?.query).toEqual({ limit: 20, cursor: 'c1' });
    await waitFor(() => expect(screen.getAllByTestId(/^news-row-/)).toHaveLength(3));
    expect(screen.getAllByTestId(/^news-row-/).map((row) => row.getAttribute('data-testid'))).toEqual(['news-row-N-1', 'news-row-N-2', 'news-row-N-3']);
    fireEvent.click(screen.getByTestId('news-load-more'));
    await waitFor(() => expect(fixture.transport.gets('/v1/news')).toHaveLength(3));
    await waitFor(() => expect(screen.getByTestId('news-all-loaded').textContent).toBe('已显示全部（3 条）'));
    expect(screen.queryByTestId('news-load-more')).toBeNull();
    expect(screen.queryByText(/total|共\s*\d+|总数/i)).toBeNull();
  });

  it('kind filters appear only when newsPaging=true and reset list/cursor', async () => {
    const fixture = createFixture({ capability: readyCapability({ newsPaging: true, crm: false }) });
    baseRoutes(fixture.transport, async (request) => {
      if (request.query?.kind === 'policy') return json({ items: [newsItem('P-1', { title: '政策一', kind: 'policy' })], page: { hasMore: true, cursor: 'pc' } });
      if (request.query?.kind === 'news') return json({ items: [newsItem('I-1', { title: '新闻一', kind: 'news' })], page: { hasMore: false } });
      return json({ items: [newsItem('P-1', { title: '政策一' }), newsItem('I-1', { title: '新闻一', kind: 'news' })], page: { hasMore: false } });
    });
    fixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    await waitFor(() => expect(fixture.transport.gets('/v1/news')).toHaveLength(1));
    fireEvent.click(screen.getByTestId('ticker-view-all'));
    await screen.findByTestId('news-filter-policy');
    expect(screen.getByTestId('news-filter-all').textContent).toBe('全部');
    expect(screen.getByTestId('news-filter-policy').textContent).toBe('政策');
    expect(screen.getByTestId('news-filter-news').textContent).toBe('新闻');
    fireEvent.click(screen.getByTestId('news-filter-policy'));
    await waitFor(() => expect(fixture.transport.gets('/v1/news')).toHaveLength(2));
    expect(fixture.transport.gets('/v1/news')[1]?.query).toEqual({ limit: 20, kind: 'policy' });
    await screen.findByTestId('news-row-P-1');
    expect(screen.queryByTestId('news-row-I-1')).toBeNull();
    fireEvent.click(screen.getByTestId('news-filter-news'));
    await waitFor(() => expect(fixture.transport.gets('/v1/news')).toHaveLength(3));
    expect(fixture.transport.gets('/v1/news')[2]?.query).toEqual({ limit: 20, kind: 'news' });
    await screen.findByTestId('news-row-I-1');
    expect(screen.queryByTestId('news-row-P-1')).toBeNull();
  });

  it.each([
    ['capabilities missing four bits', readyCapability({})],
    ['newsPaging false explicit', readyCapability({ newsPaging: false })],
    ['legacy snapshot', LEGACY_CAPABILITY],
  ])('legacy gate (%s): only no-param GET /v1/news; no kind/paging/detail/read actions/unread badge', async (_label, capability) => {
    const fixture = createFixture({ capability });
    baseRoutes(fixture.transport, async (request) => {
      if (request.query) return json({ items: [], page: { hasMore: false } });
      return json([{ id: 'N-old', category: '旧类', title: '旧动态标题', summary: '旧摘要', url: 'https://example.invalid/old', publishedAt: null, source: '旧来源' }]);
    });
    fixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    await waitFor(() => expect(fixture.transport.gets('/v1/news')).toHaveLength(1));
    expect(fixture.transport.gets('/v1/news')[0]?.query).toBeUndefined();
    expect(fixture.localCalls.filter((c) => c.action.startsWith('radar.news.read.'))).toHaveLength(0);
    expect(screen.queryByTestId('ticker-unread')).toBeNull();
    fireEvent.click(screen.getByTestId('ticker-view-all'));
    await screen.findByTestId('news-panel');
    expect(screen.queryByTestId('news-filter-all')).toBeNull();
    expect(screen.queryByTestId('news-load-more')).toBeNull();
    expect(screen.getByTestId('news-legacy-note').textContent).toBe('当前平台只支持最近 7 天的动态列表');
    expect(screen.getByTestId('news-row-N-old').textContent).toContain('旧动态标题');
    expect(screen.queryByText('未知')).toBeNull();
    expect(screen.queryByTestId('news-unread-N-old')).toBeNull();
    fireEvent.click(screen.getByTestId('news-row-N-old'));
    await screen.findByTestId('news-detail');
    expect(fixture.transport.requests.filter((r) => r.path.startsWith('/v1/news/'))).toHaveLength(0);
    expect(screen.getByTestId('news-detail').textContent).toContain('旧摘要');
    expect(screen.queryByText('未知')).toBeNull();
    expect(screen.queryByTestId('news-detail-time')).toBeNull();
    expect(screen.queryByTestId('news-mark-unread')).toBeNull();
  });

  it('legacy empty shows 暂无动态 + refresh and never parses object page envelope as data', async () => {
    const fixture = createFixture({ capability: LEGACY_CAPABILITY });
    baseRoutes(fixture.transport, async () => json([]));
    fixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    await waitFor(() => expect(fixture.transport.gets('/v1/news')).toHaveLength(1));
    await waitFor(() => expect(screen.getByTestId('radar-ticker').textContent).toContain('暂无动态'));
    fireEvent.click(screen.getByTestId('ticker-view-all'));
    await screen.findByTestId('news-empty');
    expect(screen.getByTestId('news-empty').textContent).toContain('暂无动态');
    expect(screen.getByTestId('news-empty-refresh').textContent).toBe('刷新');
  });

  it('top-level array defense on paging branch displays rows, does not switch capability or request cursor', async () => {
    const fixture = createFixture({ capability: readyCapability({ newsPaging: true, crm: false }) });
    baseRoutes(fixture.transport, async () => json([
      { id: 'N-arr', category: '政策', title: '数组兜底', summary: '', url: 'https://example.invalid/a', publishedAt: null, source: '来源' },
    ]));
    fixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    await waitFor(() => expect(fixture.transport.gets('/v1/news')).toHaveLength(1));
    fireEvent.click(screen.getByTestId('ticker-view-all'));
    await screen.findByTestId('news-row-N-arr');
    expect(screen.queryByTestId('news-load-more')).toBeNull();
    expect(fixture.transport.gets('/v1/news')).toHaveLength(1);
    expect(fixture.localCalls.filter((c) => c.action === 'radar.capabilities.get').length).toBeGreaterThan(0);
    expect(screen.getByTestId('tender-radar').getAttribute('data-news-paging')).toBe('true');
  });
});

describe('P2-News UI · states, errors, offline', () => {
  it('loading ticker says 正在加载动态… (not 暂无动态); success empty gives ticker 暂无动态 + panel copy + filter empty copy', async () => {
    const fixture = createFixture({ capability: readyCapability({ newsPaging: true, crm: false }) });
    let resolveNews!: (value: TenderRadarTransportResponse<unknown>) => void;
    let mode: 'pending' | 'empty' | 'policyEmpty' = 'pending';
    baseRoutes(fixture.transport, async (request) => {
      if (mode === 'pending') return await new Promise((resolve) => { resolveNews = resolve; });
      if (mode === 'policyEmpty') return json({ items: [], page: { hasMore: false } });
      return json({ items: [], page: { hasMore: false } });
    });
    fixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    await waitFor(() => expect(screen.getByTestId('radar-ticker').textContent).toContain('正在加载动态…'));
    expect(screen.getByTestId('radar-ticker').textContent).not.toContain('暂无动态');
    mode = 'empty';
    await act(async () => { resolveNews(json({ items: [], page: { hasMore: false } })); });
    await waitFor(() => expect(screen.getByTestId('radar-ticker').textContent).toContain('暂无动态'));
    fireEvent.click(screen.getByTestId('ticker-view-all'));
    await screen.findByTestId('news-empty');
    expect(screen.getByTestId('news-empty').textContent).toContain('当前时间窗内没有动态');
    mode = 'policyEmpty';
    fireEvent.click(screen.getByTestId('news-filter-policy'));
    await waitFor(() => expect(screen.getByTestId('news-empty').textContent).toContain('没有「政策」动态'));
    fireEvent.click(screen.getByTestId('news-clear-filter'));
    await waitFor(() => expect(fixture.transport.gets('/v1/news').at(-1)?.query).toEqual({ limit: 20 }));
  });

  it('400 VALIDATION_ERROR is persistent, closable, no retry, not an empty state', async () => {
    const fixture = createFixture({ capability: readyCapability({ newsPaging: true, crm: false }) });
    baseRoutes(fixture.transport, async () => json({ error: { code: 'VALIDATION_ERROR', message: 'limit must be 1..100' } }, 400));
    fixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    await waitFor(() => expect(screen.getByTestId('ticker-error')?.textContent).toContain('动态查询参数无效：limit must be 1..100'));
    expect(screen.queryByTestId('ticker-error-retry')).toBeNull();
    expect(screen.getByTestId('radar-ticker').textContent).not.toContain('暂无动态');
    fireEvent.click(screen.getByTestId('ticker-error-close'));
    await waitFor(() => expect(screen.queryByTestId('ticker-error')).toBeNull());
  });

  it('5xx keeps last content with persistent retry/close ticker bar and never writes settings error; retry succeeds', async () => {
    const fixture = createFixture({ capability: readyCapability({ newsPaging: true, crm: false }) });
    let fail = false;
    baseRoutes(fixture.transport, async () => fail
      ? json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'down' } }, 502)
      : json({ items: [newsItem('N-1')], page: { hasMore: false } }));
    fixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    fireEvent.click(screen.getByTestId('ticker-view-all'));
    await waitFor(() => expect(screen.getByTestId('news-row-N-1')).toBeTruthy());
    fail = true;
    fireEvent.click(screen.getByTestId('news-refresh'));
    await waitFor(() => expect(screen.getByTestId('news-error-card').textContent).toContain('动态暂不可用：'));
    expect(screen.getByTestId('news-row-N-1')).toBeTruthy();
    expect(screen.queryByTestId('settings-error-card')).toBeNull();
    expect(screen.getByTestId('news-error-retry')).toBeTruthy();
    expect(screen.getByTestId('news-error-close')).toBeTruthy();
    fireEvent.click(screen.getByTestId('news-panel-close'));
    await waitFor(() => expect(screen.getByTestId('ticker-error')?.textContent).toContain('动态暂不可用：'));
    expect(screen.getByTestId('ticker-error-retry')).toBeTruthy();
    expect(screen.getByTestId('ticker-error-close')).toBeTruthy();
    fail = false;
    fireEvent.click(screen.getByTestId('ticker-error-retry'));
    await waitFor(() => expect(screen.queryByTestId('ticker-error')).toBeNull());
    expect(screen.getByTestId('radar-ticker').textContent).toContain('动态 N-1');
  });

  it('429 shows fixed rate copy with close and no retry', async () => {
    const fixture = createFixture({ capability: readyCapability({ newsPaging: true, crm: false }) });
    baseRoutes(fixture.transport, async () => json({ error: { code: 'RATE_LIMITED', message: 'slow down' } }, 429));
    fixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    await waitFor(() => expect(screen.getByTestId('ticker-error')?.textContent).toContain('操作太频繁了，请稍后重试'));
    expect(screen.queryByTestId('ticker-error-retry')).toBeNull();
    fireEvent.click(screen.getByTestId('ticker-error-close'));
    await waitFor(() => expect(screen.queryByTestId('ticker-error')).toBeNull());
  });

  it('offline with data keeps rows and shows offline session copy; offline without data shows retry and no 暂无动态', async () => {
    const fixture = createFixture({ capability: readyCapability({ newsPaging: true, crm: false }) });
    let fail = false;
    baseRoutes(fixture.transport, async () => {
      if (fail) throw new Error('offline');
      return json({ items: [newsItem('N-1')], page: { hasMore: false } });
    });
    fixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    fireEvent.click(screen.getByTestId('ticker-view-all'));
    await waitFor(() => expect(screen.getByTestId('news-row-N-1')).toBeTruthy());
    fail = true;
    fireEvent.click(screen.getByTestId('news-refresh'));
    await waitFor(() => expect(screen.getByTestId('news-offline-session').textContent).toContain('离线 · 显示本次会话已加载的动态'));
    expect(screen.getByTestId('news-row-N-1')).toBeTruthy();
    cleanup();

    const offlineFixture = createFixture({ capability: readyCapability({ newsPaging: true, crm: false }) });
    baseRoutes(offlineFixture.transport, async () => { throw new Error('offline'); });
    offlineFixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    await waitFor(() => expect(screen.getByTestId('radar-ticker').textContent).toContain('离线，动态需联网查看'));
    expect(screen.getByTestId('radar-ticker').textContent).not.toContain('暂无动态');
    expect(screen.getByTestId('ticker-offline-retry')).toBeTruthy();
  });

  it('401 shows login-expired copy; 403 goes through P1 read-forbidden branch without empty state', async () => {
    const fixture = createFixture({ capability: readyCapability({ newsPaging: true, crm: false }) });
    baseRoutes(fixture.transport, async () => json({ error: { code: 'AUTHENTICATION_REQUIRED', message: 'expired' } }, 401));
    fixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    await waitFor(() => expect(screen.getByTestId('ticker-error')?.textContent).toContain('平台登录已失效，请重新登录'));
    expect(screen.queryByTestId('ticker-error-retry')).toBeNull();
    cleanup();

    const forbiddenFixture = createFixture({ capability: readyCapability({ newsPaging: true, crm: false }) });
    baseRoutes(forbiddenFixture.transport, async () => json({ error: { code: 'FORBIDDEN', message: 'no radar' } }, 403));
    forbiddenFixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    await waitFor(() => expect(screen.getByTestId('radar-forbidden-card').textContent).toContain('当前账号无权查看团队商机'));
    expect(screen.getByTestId('radar-ticker').textContent).not.toContain('暂无动态');
    expect(document.querySelector('.ticker-status')?.getAttribute('aria-label')).toBe('当前账号无权查看团队商机');
    expect(screen.queryByTestId('news-panel')).toBeNull();
  });
});

describe('P2-News UI · detail & read state', () => {
  it('detail shows known fields immediately, loading slot, then additive fields; no revision; partial/null fields follow evidence rules', async () => {
    const fixture = createFixture({ capability: readyCapability({ newsPaging: true, crm: false }) });
    let resolveDetail!: (value: TenderRadarTransportResponse<unknown>) => void;
    baseRoutes(fixture.transport, async (request) => {
      if (request.path === '/v1/news/N-1') return await new Promise((resolve) => { resolveDetail = resolve; });
      return json({ items: [newsItem('N-1', { publishedAt: null, summary: '' })], page: { hasMore: false } });
    });
    fixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    await waitFor(() => expect(fixture.transport.gets('/v1/news')).toHaveLength(1));
    fireEvent.click(screen.getByTestId('ticker-view-all'));
    fireEvent.click(await screen.findByTestId('news-row-N-1'));
    await screen.findByTestId('news-detail');
    expect(screen.getByTestId('news-detail').textContent).toContain('平台未提供摘要');
    expect(screen.queryByTestId('news-detail-time')).toBeNull();
    expect(screen.getByTestId('news-detail-loading').textContent).toContain('正在读取动态详情…');
    await act(async () => {
      resolveDetail(json(newsItem('N-1', {
        publishedAt: null, summary: '', revision: 987654,
        issuer: '发布方 X', channel: 'web', effectiveFrom: '2026-12-01T00:00:00+08:00', effectiveTo: null,
      })));
    });
    await waitFor(() => expect(screen.queryByTestId('news-detail-loading')).toBeNull());
    const detail = screen.getByTestId('news-detail');
    expect(detail.textContent).toContain('发布方：发布方 X');
    expect(detail.textContent).toContain('渠道：web');
    expect(detail.textContent).toContain('生效时间：2026-12-01T00:00:00+08:00');
    expect(detail.textContent).not.toContain('987654');
    expect(detail.textContent).not.toContain('未知');
    expect(screen.queryByTestId('news-detail-time')).toBeNull();
    expect(screen.queryByText(/revision/i)).toBeNull();
  });

  it('detail 404 stays persistent with close only, no network copy, list row remains; 5xx retries manually', async () => {
    const fixture = createFixture({ capability: readyCapability({ newsPaging: true, crm: false }) });
    let detailMode: '404' | '502' | 'ok' = '404';
    baseRoutes(fixture.transport, async (request) => {
      if (request.path === '/v1/news/N-1') {
        if (detailMode === '404') return json({ error: { code: 'NOT_FOUND', message: 'gone' } }, 404);
        if (detailMode === '502') return json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'down' } }, 502);
        return json(newsItem('N-1', { issuer: '补全发布方' }));
      }
      return json({ items: [newsItem('N-1')], page: { hasMore: false } });
    });
    fixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    fireEvent.click(screen.getByTestId('ticker-view-all'));
    await waitFor(() => expect(screen.getByTestId('news-row-N-1')).toBeTruthy());
    fireEvent.click(screen.getByTestId('news-row-N-1'));
    await waitFor(() => expect(screen.getByTestId('news-detail-not-found').textContent).toContain('这条动态已下线或不再可见'));
    expect(screen.queryByTestId('news-detail-retry')).toBeNull();
    expect(screen.getByTestId('news-detail').textContent).not.toContain('网络');
    expect(screen.getByTestId('news-row-N-1')).toBeTruthy();
    detailMode = '502';
    fireEvent.click(screen.getByTestId('news-detail-error-close'));
    fireEvent.click(screen.getByTestId('news-row-N-1'));
    await waitFor(() => expect(screen.getByTestId('news-detail-error').textContent).toContain('详情读取失败：'));
    expect(screen.getByTestId('news-detail-retry')).toBeTruthy();
    expect(screen.getByTestId('news-detail').textContent).toContain('动态 N-1');
    detailMode = 'ok';
    fireEvent.click(screen.getByTestId('news-detail-retry'));
    await waitFor(() => expect(screen.getByTestId('news-detail').textContent).toContain('发布方：补全发布方'));
  });

  it('open original: empty url disabled with title; invalid url shows 新闻链接无效 and read state stays; external failure never rolls back read', async () => {
    const fixture = createFixture({ capability: readyCapability({ newsPaging: true, crm: false }) });
    baseRoutes(fixture.transport, async (request) => {
      if (request.path === '/v1/news/N-empty') return json(newsItem('N-empty', { url: '', title: '无链接动态' }));
      if (request.path === '/v1/news/N-badurl') return json(newsItem('N-badurl', { url: 'not-a-url', title: '坏链接动态' }));
      return json({ items: [
        newsItem('N-empty', { url: '' }),
        newsItem('N-badurl', { url: 'not-a-url' }),
      ], page: { hasMore: false } });
    });
    fixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    await waitFor(() => expect(screen.getByTestId('ticker-unread')?.textContent).toBe('未读 2'));
    fireEvent.click(screen.getByTestId('ticker-view-all'));
    fireEvent.click(await screen.findByTestId('news-row-N-empty'));
    const emptyButton = await screen.findByTestId('news-open-original') as HTMLButtonElement;
    expect(emptyButton.disabled).toBe(true);
    expect(emptyButton.getAttribute('title')).toBe('平台未提供原文链接');
    await waitFor(() => expect(screen.getByTestId('ticker-unread')?.textContent).toBe('未读 1'));
    fireEvent.click(screen.getByTestId('news-detail-close'));
    fireEvent.click(screen.getByTestId('news-row-N-badurl'));
    await screen.findByTestId('news-open-original');
    fireEvent.click(screen.getByTestId('news-open-original'));
    await screen.findByText('新闻链接无效');
    await waitFor(() => expect(screen.queryByTestId('ticker-unread')).toBeNull());
  });

  it('read semantics: get only when paging+confirmed; mark success updates dot/badge; mark failure persistent; get failure hides unread; unmark restores', async () => {
    const fixture = createFixture({ capability: readyCapability({ newsPaging: true, crm: false }) });
    baseRoutes(fixture.transport, async (request) => {
      if (request.path.startsWith('/v1/news/')) return json(newsItem(request.path.split('/').at(-1)!));
      return json({ items: [newsItem('N-1'), newsItem('N-2')], page: { hasMore: false } });
    });
    fixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    await waitFor(() => expect(screen.getByTestId('ticker-unread')?.textContent).toBe('未读 2'));
    fireEvent.click(screen.getByTestId('ticker-view-all'));
    await screen.findByTestId('news-unread-N-1');
    fireEvent.click(screen.getByTestId('news-row-N-1'));
    await waitFor(() => expect(screen.getByTestId('news-mark-unread')).toBeTruthy());
    await waitFor(() => expect(screen.queryByTestId('news-unread-N-1')).toBeNull());
    expect(screen.getByTestId('ticker-unread').textContent).toBe('未读 1');
    const markCall = fixture.localCalls.find((c) => c.action === 'radar.news.read.mark');
    expect(markCall?.args).toMatchObject({ id: 'N-1' });
    expect(typeof markCall?.args.readAt).toBe('string');
    fireEvent.click(screen.getByTestId('news-mark-unread'));
    await waitFor(() => expect(screen.getByTestId('news-unread-N-1')).toBeTruthy());
    expect(screen.getByTestId('ticker-unread').textContent).toBe('未读 2');
    cleanup();

    const failedMark = createFixture({
      capability: readyCapability({ newsPaging: true, crm: false }),
      localAction: (action) => action === 'radar.news.read.mark' ? { ok: false, error: { code: 'INVALID_ARGS', message: 'denied' } } : undefined,
    });
    baseRoutes(failedMark.transport, async (request) => {
      if (request.path.startsWith('/v1/news/')) return json(newsItem(request.path.split('/').at(-1)!));
      return json({ items: [newsItem('N-1')], page: { hasMore: false } });
    });
    failedMark.renderSurface();
    await screen.findByTestId('ticker-view-all');
    await waitFor(() => expect(failedMark.localCalls.filter((c) => c.action === 'radar.news.read.get')).toHaveLength(1));
    await waitFor(() => expect(screen.getByTestId('ticker-unread')?.textContent).toBe('未读 1'));
    fireEvent.click(screen.getByTestId('ticker-view-all'));
    fireEvent.click(await screen.findByTestId('news-row-N-1'));
    await screen.findByTestId('news-read-save-error');
    expect(screen.getByTestId('news-read-save-error').textContent).toContain('已读状态未保存到本机');
    expect(screen.getByTestId('news-unread-N-1')).toBeTruthy();
    expect(screen.getByTestId('ticker-unread').textContent).toBe('未读 1');
    cleanup();

    const failedGet = createFixture({
      capability: readyCapability({ newsPaging: true, crm: false }),
      localAction: (action) => action === 'radar.news.read.get' ? { ok: false, error: { code: 'INVALID_ARGS', message: 'denied' } } : undefined,
    });
    baseRoutes(failedGet.transport, async () => json({ items: [newsItem('N-1'), newsItem('N-2')], page: { hasMore: false } }));
    failedGet.renderSurface();
    await screen.findByTestId('ticker-view-all');
    await waitFor(() => expect(failedGet.localCalls.filter((c) => c.action === 'radar.news.read.get')).toHaveLength(1));
    fireEvent.click(screen.getByTestId('ticker-view-all'));
    await screen.findByTestId('news-row-N-2');
    expect(screen.queryByTestId('ticker-unread')).toBeNull();
    expect(screen.queryByText('未读 0')).toBeNull();
    expect(screen.queryByTestId('news-unread-N-1')).toBeNull();
  });
});

describe('P2-News UI · account switch/logout/unconfirmed', () => {
  it('account switch clears news/filter/detail/read state, drops stale A response, reloads B; legacy B still no-param', async () => {
    let account = 'A';
    const fixture = createFixture({
      capability: async () => account === 'A' ? readyCapability({ newsPaging: true, crm: false }) : LEGACY_CAPABILITY,
    });
    let resolveA!: (value: TenderRadarTransportResponse<unknown>) => void;
    baseRoutes(fixture.transport, async (request) => {
      if (account === 'A') {
        if (request.path === '/v1/news') return await new Promise<TenderRadarTransportResponse<unknown>>((resolve) => { resolveA = resolve; });
        return json(newsItem('N-A'));
      }
      return json([{ id: 'N-B', category: '旧类', title: 'B 动态', summary: 'B 摘要', url: 'https://example.invalid/b', publishedAt: '2026-12-25T00:00:00Z', source: '来源' }]);
    });
    fixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    await waitFor(() => expect(fixture.transport.gets('/v1/news')).toHaveLength(1));
    fireEvent.click(screen.getByTestId('ticker-view-all'));
    await screen.findByTestId('news-filter-policy');
    account = 'B';
    act(() => { fixture.emit('radar-cache-changed', { reason: 'account-changed' }); });
    await waitFor(() => expect(fixture.transport.gets('/v1/news')).toHaveLength(2));
    expect(fixture.transport.gets('/v1/news')[1]?.query).toBeUndefined();
    await waitFor(() => expect(screen.getByTestId('radar-ticker').textContent).toContain('B 动态'));
    // Late A response must not overwrite B.
    await act(async () => { resolveA(json({ items: [newsItem('N-A', { title: 'A 晚到动态' })], page: { hasMore: false } })); });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.getByTestId('radar-ticker').textContent).toContain('B 动态');
    expect(screen.getByTestId('radar-ticker').textContent).not.toContain('A 晚到动态');
    expect(screen.queryByTestId('news-panel')).toBeNull();
    expect(screen.queryByTestId('ticker-unread')).toBeNull();
  });

  it('unconfirmed shows 正在确认账号… and makes zero /v1/news or news.read.* calls; local (loggedOut) makes zero calls', async () => {
    const unconfirmed = createFixture({
      capability: readyCapability({ newsPaging: true, crm: false }),
      personalLoad: async () => ({ ok: false, error: { code: 'IDENTITY_UNCONFIRMED', message: '当前账号尚未确认，请联网后重试' } }),
    });
    baseRoutes(unconfirmed.transport, async () => json({ items: [newsItem('N-1')], page: { hasMore: false } }));
    unconfirmed.renderSurface();
    await screen.findByTestId('account-confirming');
    expect(screen.getByTestId('account-confirming').textContent).toContain('正在确认账号…');
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(unconfirmed.transport.gets('/v1/news')).toHaveLength(0);
    expect(unconfirmed.localCalls.filter((c) => c.action.startsWith('radar.news.read.'))).toHaveLength(0);
    cleanup();

    const local = createFixture({
      capability: readyCapability({ newsPaging: true, crm: false }),
      platformStatus: async () => ({ state: 'loggedOut', baseUrl: 'https://platform.example', source: 'platform', features: { tenderRadar: false }, firstRun: false, remembered: false, managed: false }),
    });
    baseRoutes(local.transport, async () => json({ items: [newsItem('N-old')], page: { hasMore: false } }));
    local.renderSurface();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(local.transport.gets('/v1/news')).toHaveLength(0);
    expect(local.localCalls.filter((c) => c.action.startsWith('radar.news.read.'))).toHaveLength(0);
    expect(screen.queryByText('动态 N-old')).toBeNull();
  });
});

describe('P2-News UI · renderer error chain FailureCopy/describeFailure (B13/N9/B18)', () => {
  const tenderCurrent: TenderConflictCurrent = {
    id: 'T-1', revision: 5, contentVersion: 2, attachmentsVersion: 1, archiveState: 'active',
    archivedAt: null, archiveReason: null, deadline: null, followUpStatus: 'following', claimedBy: '', title: '公告',
    updatedAt: '2026-12-25T00:00:00+08:00', deletedAt: null,
  };
  const opportunityCurrent = {
    id: 'OP-1', opportunityId: 'OP-1', tenderId: 'T-1', revision: 9, archiveState: 'active',
    archivedAt: null, archiveReason: 'admin', stage: 'following', paused: false, status: 'following',
    ownerId: null, ownerName: null, accountId: 'ACC-1', accountMatch: 'exact_credit', creditCodeMissing: false,
    allowedNextStages: ['bidding'], adminRollbackStages: [], updatedAt: '2026-12-25T00:00:00+08:00',
  };
  const accountCurrent = { id: 'ACC-1', name: '客户', creditCode: null, revision: 2, updatedAt: '2026-12-25T00:00:00+08:00' };
  const contactCurrent = { id: 'C-1', accountId: 'ACC-1', name: '联系人', revision: 2, updatedAt: '2026-12-25T00:00:00+08:00' };
  const allowed = ['following', 'bidding'] as const;

  it('all branches preserve code/current and pass through the four additive fields without inventing status/values', () => {
    const errors = [
      new TenderRadarError('VALIDATION_ERROR', 'VALIDATION_ERROR'),
      new TenderRadarError('FORBIDDEN', 'FORBIDDEN', { status: 403 }),
      new TenderRadarError('NOT_FOUND', 'NOT_FOUND', { status: 404 }),
      new TenderRadarError('RATE_LIMITED', 'RATE_LIMITED', { status: 429 }),
      new TenderRadarError('SERVICE_UNAVAILABLE', 'down', { status: 503 }),
      new TenderRadarError('TRANSPORT_ERROR', 'offline'),
      new TenderRadarError('INTERNAL_ERROR', 'unhandled'),
      new TenderRadarError('REVISION_CONFLICT', 'conflict', {
        status: 409, current: tenderCurrent, opportunityCurrent, accountCurrent, contactCurrent, allowedNextStages: [...allowed],
      }),
      new TenderRadarError('STAGE_TRANSITION_INVALID', 'stage transition is not allowed', {
        status: 409, opportunityCurrent, allowedNextStages: [...allowed],
      }),
      new TenderRadarError('PAUSED_REQUIRES_FOLLOWING', 'paused is only allowed when stage is following', { status: 422 }),
      new TenderRadarError('ACCOUNT_CONFLICT', 'account name or credit code already exists', { status: 409 }),
    ];
    for (const error of errors) {
      const failure = describeFailure(error);
      expect(failure.code, error.code).toBe(error.code);
      expect('status' in failure).toBe(false);
      if (error.current !== undefined) expect(failure.current).toEqual(tenderCurrent);
      if (error.opportunityCurrent !== undefined) expect(failure.opportunityCurrent).toEqual(opportunityCurrent);
      if (error.accountCurrent !== undefined) expect(failure.accountCurrent).toEqual(accountCurrent);
      if (error.contactCurrent !== undefined) expect(failure.contactCurrent).toEqual(contactCurrent);
      if (error.allowedNextStages !== undefined) expect(failure.allowedNextStages).toEqual([...allowed]);
      if (error.current === undefined && error.opportunityCurrent === undefined) {
        expect(failure.opportunityCurrent).toBeUndefined();
        expect(failure.accountCurrent).toBeUndefined();
        expect(failure.contactCurrent).toBeUndefined();
      }
      const message = describeError(error);
      expect(message).not.toContain('allowedNextStages');
      expect(message).not.toContain('"bidding"');
      expect(message).not.toContain('following');
    }
    expect(describeFailure(errors.find((e) => e.code === 'STAGE_TRANSITION_INVALID')).message).toBe('服务端不允许这次阶段变更，没有提交。');
    expect(describeFailure(errors.find((e) => e.code === 'PAUSED_REQUIRES_FOLLOWING')).message).toBe('已暂停仅适用于跟进阶段，没有提交。');
    const accountConflict = describeFailure(errors.find((e) => e.code === 'ACCOUNT_CONFLICT'));
    expect(accountConflict.message).toBe('客户名称、信用代码或别名已被占用，或该客户仍有关联联系人，没有提交。');
    expect(accountConflict.code).toBe('ACCOUNT_CONFLICT');
    expect(accountConflict.current).toBeUndefined();
    expect(accountConflict.retryable).toBe(false);
    const conflictWithCurrent = new TenderRadarError('ACCOUNT_CONFLICT', 'account name or credit code already exists', {
      status: 409, current: tenderCurrent, opportunityCurrent, accountCurrent, contactCurrent, allowedNextStages: [...allowed],
    });
    expect(conflictWithCurrent.current).toBeUndefined();
    expect(conflictWithCurrent.opportunityCurrent).toBeUndefined();
    expect(conflictWithCurrent.accountCurrent).toBeUndefined();
    expect(conflictWithCurrent.contactCurrent).toBeUndefined();
    expect(conflictWithCurrent.allowedNextStages).toBeUndefined();
    const conflictFailure = describeFailure(conflictWithCurrent);
    expect(conflictFailure.current).toBeUndefined();
    expect(conflictFailure.opportunityCurrent).toBeUndefined();
    expect(conflictFailure.allowedNextStages).toBeUndefined();
  });

  it('unknown/missing error objects never throw or fabricate fields', () => {
    expect(() => describeFailure({})).not.toThrow();
    expect(() => describeFailure(null)).not.toThrow();
    const unknown = describeFailure({ message: 'boom' });
    expect(unknown.opportunityCurrent).toBeUndefined();
    expect(unknown.accountCurrent).toBeUndefined();
    expect(unknown.contactCurrent).toBeUndefined();
    expect(unknown.allowedNextStages).toBeUndefined();
    expect(describeFailure(new TenderRadarError('REVISION_CONFLICT', 'conflict', { current: tenderCurrent }))).toMatchObject({
      code: 'REVISION_CONFLICT', retryable: false, current: tenderCurrent,
    });
  });
});
