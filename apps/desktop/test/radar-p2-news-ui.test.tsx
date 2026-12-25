import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TenderRadarTransport, TenderRadarTransportRequest, TenderRadarTransportResponse } from '../../../packages/connectors/src/tender-radar/index.js';
import TenderRadarSurface from '../agents/tender-radar/surface/index.js';
import { ApprovalInboxProvider } from '../src/trust/ApprovalInbox.js';
import { RadarApi, describeError, describeFailure } from '../agents/tender-radar/surface/api-client.js';
import { TenderRadarError, type TenderConflictCurrent } from '../../../packages/connectors/src/tender-radar/index.js';
import { PersonalStore } from '../agents/tender-radar/surface/personal-store.js';
import { NEWS_CLIENT_LIMIT_MAX, NEWS_PAGE_LIMIT, archiveBannerLine, archiveListMeta, buildChangeFeed, newsDetailCopy, newsEmptyStateCopy, newsFieldRows, newsKindLabel, newsPublishedAt, newsTickerState, opportunityArchiveReasonLabel, tenderArchiveReasonAlias, tenderArchiveReasonLabel, unreadCount } from '../agents/tender-radar/surface/model.js';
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
    expect(document.querySelector('.ticker-status')?.getAttribute('data-tone')).toBe('busy');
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

  it('400 VALIDATION_ERROR is persistent, closable, no retry, not an empty state; closing keeps neutral until retry succeeds empty (B2)', async () => {
    const fixture = createFixture({ capability: readyCapability({ newsPaging: true, crm: false }) });
    let fail = true;
    baseRoutes(fixture.transport, async () => fail
      ? json({ error: { code: 'VALIDATION_ERROR', message: 'limit must be 1..100' } }, 400)
      : json({ items: [], page: { hasMore: false } }));
    fixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    await waitFor(() => expect(screen.getByTestId('ticker-error')?.textContent).toContain('动态查询参数无效：limit must be 1..100'));
    expect(screen.queryByTestId('ticker-error-retry')).toBeNull();
    expect(screen.getByTestId('radar-ticker').textContent).not.toContain('暂无动态');
    fireEvent.click(screen.getByTestId('ticker-error-close'));
    await waitFor(() => expect(screen.queryByTestId('ticker-error')).toBeNull());
    // Closing error card must not turn zero rows into a fake success empty state.
    expect(screen.getByTestId('radar-ticker').textContent).not.toContain('暂无动态');
    fireEvent.click(screen.getByTestId('ticker-view-all'));
    await screen.findByTestId('news-panel');
    expect(screen.queryByTestId('news-empty')).toBeNull();
    expect(screen.queryByText('当前时间窗内没有动态')).toBeNull();
    fail = false;
    fireEvent.click(screen.getByTestId('news-refresh'));
    await waitFor(() => expect(screen.getByTestId('news-empty')?.textContent).toContain('当前时间窗内没有动态'));
    expect(screen.getByTestId('radar-ticker').textContent).toContain('暂无动态');
  });

  it('5xx zero rows: closing error bar stays neutral (no fake empty) until retry succeeds empty (B2)', async () => {
    const fixture = createFixture({ capability: readyCapability({ newsPaging: true, crm: false }) });
    let fail = true;
    baseRoutes(fixture.transport, async () => fail
      ? json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'down' } }, 502)
      : json({ items: [], page: { hasMore: false } }));
    fixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    await waitFor(() => expect(screen.getByTestId('ticker-error')?.textContent).toContain('动态暂不可用：'));
    fireEvent.click(screen.getByTestId('ticker-error-close'));
    await waitFor(() => expect(screen.queryByTestId('ticker-error')).toBeNull());
    expect(screen.getByTestId('radar-ticker').textContent).not.toContain('暂无动态');
    fireEvent.click(screen.getByTestId('ticker-view-all'));
    await screen.findByTestId('news-panel');
    expect(screen.queryByTestId('news-empty')).toBeNull();
    expect(screen.queryByText('当前时间窗内没有动态')).toBeNull();
    fail = false;
    fireEvent.click(screen.getByTestId('news-refresh'));
    await waitFor(() => expect(screen.getByTestId('news-empty')?.textContent).toContain('当前时间窗内没有动态'));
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
    // B5: 403 uses only the P1 dedicated forbidden card; no duplicate ticker error bar.
    expect(screen.queryByTestId('ticker-error')).toBeNull();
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
    // B4: unconfirmed cannot open the news panel or see a fake empty state.
    expect(screen.queryByTestId('ticker-view-all')).toBeNull();
    fireEvent.click(document.querySelector('.ticker-label')!);
    expect(screen.queryByTestId('news-panel')).toBeNull();
    expect(screen.queryByText('暂无动态')).toBeNull();
    expect(screen.queryByText('当前时间窗内没有动态')).toBeNull();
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
    expect(screen.queryByTestId('ticker-view-all')).toBeNull();
    fireEvent.click(document.querySelector('.ticker-label')!);
    expect(screen.queryByTestId('news-panel')).toBeNull();
    expect(screen.queryByText('暂无动态')).toBeNull();
    expect(screen.queryByText('当前时间窗内没有动态')).toBeNull();
  });

  it.each(['expired', 'revoked'])('platform ticket state %s: zero news/read calls and no fake empty state (B3)', async (state) => {
    const fixture = createFixture({
      capability: readyCapability({ newsPaging: true, crm: false }),
      platformStatus: async () => ({ state, baseUrl: 'https://platform.example', source: 'platform', features: { tenderRadar: false }, firstRun: false, remembered: false, managed: true }),
    });
    baseRoutes(fixture.transport, async () => json({ items: [newsItem('N-1')], page: { hasMore: false } }));
    fixture.renderSurface();
    await screen.findByTestId('account-login-required');
    expect(screen.getByTestId('account-login-required').textContent).toContain('平台登录已失效，请重新登录');
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(fixture.transport.gets('/v1/news')).toHaveLength(0);
    expect(fixture.localCalls.filter((c) => c.action.startsWith('radar.news.read.'))).toHaveLength(0);
    expect(screen.queryByTestId('ticker-view-all')).toBeNull();
    expect(screen.queryByText('暂无动态')).toBeNull();
    expect(screen.queryByText('当前时间窗内没有动态')).toBeNull();
    expect(screen.queryByTestId('news-panel')).toBeNull();
    fireEvent.click(document.querySelector('.ticker-label')!);
    expect(screen.queryByTestId('news-panel')).toBeNull();
  });
});

describe('P2-News UI · review blockers (B1/B2/B6/B7/B8 + N2/N6/N8)', () => {
  it('B1: filter change while load-more is in flight resets loadingMore; old page dropped; new page can load more', async () => {
    const fixture = createFixture({ capability: readyCapability({ newsPaging: true, crm: false }) });
    let resolveOld!: (value: TenderRadarTransportResponse<unknown>) => void;
    baseRoutes(fixture.transport, async (request) => {
      if (request.query?.kind === 'policy' && request.query?.cursor === 'pc') {
        return json({ items: [newsItem('P-2', { title: '政策二', kind: 'policy' })], page: { hasMore: false } });
      }
      if (request.query?.kind === 'policy') {
        return json({ items: [newsItem('P-1', { title: '政策一', kind: 'policy' })], page: { hasMore: true, cursor: 'pc' } });
      }
      if (request.query?.cursor === 'c1') {
        return await new Promise<TenderRadarTransportResponse<unknown>>((resolve) => { resolveOld = resolve; });
      }
      return json({ items: [newsItem('N-1')], page: { hasMore: true, cursor: 'c1' } });
    });
    fixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    fireEvent.click(screen.getByTestId('ticker-view-all'));
    await screen.findByTestId('news-row-N-1');
    fireEvent.click(screen.getByTestId('news-load-more'));
    await waitFor(() => expect(fixture.transport.gets('/v1/news')).toHaveLength(2));
    expect((screen.getByTestId('news-load-more') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('news-filter-policy'));
    await waitFor(() => expect(fixture.transport.gets('/v1/news')).toHaveLength(3));
    await screen.findByTestId('news-row-P-1');
    expect(fixture.transport.gets('/v1/news')[2]?.query).toEqual({ limit: 20, kind: 'policy' });
    // Old load-more resolves after filter switch: must be ignored and must not leave loadingMore stuck.
    await act(async () => { resolveOld(json({ items: [newsItem('OLD', { title: '旧页迟到' })], page: { hasMore: true, cursor: 'c2' } })); });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByTestId('news-row-OLD')).toBeNull();
    expect(fixture.transport.gets('/v1/news')).toHaveLength(3);
    const loadMoreButton = screen.getByTestId('news-load-more') as HTMLButtonElement;
    expect(loadMoreButton.disabled).toBe(false);
    expect(loadMoreButton.textContent).toBe('加载更多');
    fireEvent.click(loadMoreButton);
    await waitFor(() => expect(fixture.transport.gets('/v1/news')).toHaveLength(4));
    expect(fixture.transport.gets('/v1/news')[3]?.query).toEqual({ limit: 20, kind: 'policy', cursor: 'pc' });
    await screen.findByTestId('news-row-P-2');
  });

  it('B1: refresh while load-more is in flight resets loadingMore and drops old page; refresh result can load more', async () => {
    const fixture = createFixture({ capability: readyCapability({ newsPaging: true, crm: false }) });
    let resolveOld!: (value: TenderRadarTransportResponse<unknown>) => void;
    let listCall = 0;
    baseRoutes(fixture.transport, async (request) => {
      if (request.query?.cursor === 'c1') return await new Promise<TenderRadarTransportResponse<unknown>>((resolve) => { resolveOld = resolve; });
      if (request.query?.cursor === 'cnew') return json({ items: [newsItem('N-NEW-2')], page: { hasMore: false } });
      listCall += 1;
      if (listCall === 1) return json({ items: [newsItem('N-1')], page: { hasMore: true, cursor: 'c1' } });
      return json({ items: [newsItem('N-NEW')], page: { hasMore: true, cursor: 'cnew' } });
    });
    fixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    fireEvent.click(screen.getByTestId('ticker-view-all'));
    await screen.findByTestId('news-row-N-1');
    fireEvent.click(screen.getByTestId('news-load-more'));
    await waitFor(() => expect(fixture.transport.gets('/v1/news')).toHaveLength(2));
    fireEvent.click(screen.getByTestId('news-refresh'));
    await waitFor(() => expect(fixture.transport.gets('/v1/news')).toHaveLength(3));
    await screen.findByTestId('news-row-N-NEW');
    await act(async () => { resolveOld(json({ items: [newsItem('OLD')], page: { hasMore: true, cursor: 'c2' } })); });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByTestId('news-row-OLD')).toBeNull();
    expect(screen.getByTestId('news-row-N-NEW')).toBeTruthy();
    const button = screen.getByTestId('news-load-more') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    await waitFor(() => expect(fixture.transport.gets('/v1/news')).toHaveLength(4));
    expect(fixture.transport.gets('/v1/news')[3]?.query).toEqual({ limit: 20, cursor: 'cnew' });
    await screen.findByTestId('news-row-N-NEW-2');
  });

  it('B9: refresh first-page in flight disables load-more and old cursor page never appends into new first screen', async () => {
    const fixture = createFixture({ capability: readyCapability({ newsPaging: true, crm: false }) });
    let listCall = 0;
    let cursorCalls = 0;
    let resolveRefresh!: (value: TenderRadarTransportResponse<unknown>) => void;
    baseRoutes(fixture.transport, async (request) => {
      if (request.query?.cursor === 'c1') {
        cursorCalls += 1;
        return json({ items: [newsItem('OLD-CURSOR', { title: '旧 cursor 页' })], page: { hasMore: false } });
      }
      if (request.query?.cursor === 'rc1') return json({ items: [newsItem('R-3', { title: '刷新后第三' })], page: { hasMore: false } });
      listCall += 1;
      if (listCall === 1) return json({ items: [newsItem('N-1', { title: '旧首屏' })], page: { hasMore: true, cursor: 'c1' } });
      if (listCall === 2) return await new Promise<TenderRadarTransportResponse<unknown>>((resolve) => { resolveRefresh = resolve; });
      return json({ items: [newsItem('R-1', { title: '刷新后第一' }), newsItem('R-2', { title: '刷新后第二' })], page: { hasMore: true, cursor: 'rc1' } });
    });
    fixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    fireEvent.click(screen.getByTestId('ticker-view-all'));
    await screen.findByTestId('news-row-N-1');
    fireEvent.click(screen.getByTestId('news-refresh'));
    await waitFor(() => expect(fixture.transport.gets('/v1/news')).toHaveLength(2));
    const loadMore = screen.getByTestId('news-load-more') as HTMLButtonElement;
    expect(loadMore.disabled).toBe(true);
    fireEvent.click(loadMore);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fixture.transport.gets('/v1/news')).toHaveLength(2);
    expect(cursorCalls).toBe(0);
    await act(async () => {
      resolveRefresh(json({ items: [newsItem('R-1', { title: '刷新后第一' }), newsItem('R-2', { title: '刷新后第二' })], page: { hasMore: true, cursor: 'rc1' } }));
    });
    await screen.findByTestId('news-row-R-1');
    expect(screen.getByTestId('news-row-R-2')).toBeTruthy();
    expect(screen.queryByTestId('news-row-N-1')).toBeNull();
    await waitFor(() => expect((screen.getByTestId('news-load-more') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('news-load-more'));
    await waitFor(() => expect(fixture.transport.gets('/v1/news')).toHaveLength(3));
    expect(fixture.transport.gets('/v1/news')[2]?.query).toEqual({ limit: 20, cursor: 'rc1' });
    await screen.findByTestId('news-row-R-3');
    expect(screen.getAllByTestId(/^news-row-/).map((row) => row.getAttribute('data-testid'))).toEqual([
      'news-row-R-1', 'news-row-R-2', 'news-row-R-3',
    ]);
    expect(screen.queryByTestId('news-row-OLD-CURSOR')).toBeNull();
    expect(screen.queryByText('旧 cursor 页')).toBeNull();
    expect(cursorCalls).toBe(0);
  });

  it('B10: load-more failure keeps items, shows persistent 加载更多失败/重试/关闭, no auto retry; close keeps list/no fake empty; retry appends', async () => {
    const fixture = createFixture({ capability: readyCapability({ newsPaging: true, crm: false }) });
    let moreCall = 0;
    baseRoutes(fixture.transport, async (request) => {
      if (request.query?.cursor === 'c1') {
        moreCall += 1;
        if (moreCall === 1) return json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'down' } }, 502);
        if (moreCall === 2) return json({ error: { code: 'VALIDATION_ERROR', message: 'bad cursor' } }, 400);
        return json({ items: [newsItem('N-2', { title: '第二页动态' })], page: { hasMore: false } });
      }
      return json({ items: [newsItem('N-1', { title: '第一页动态' })], page: { hasMore: true, cursor: 'c1' } });
    });
    fixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    fireEvent.click(screen.getByTestId('ticker-view-all'));
    await screen.findByTestId('news-row-N-1');
    fireEvent.click(screen.getByTestId('news-load-more'));
    await waitFor(() => expect(fixture.transport.gets('/v1/news')).toHaveLength(2));
    await screen.findByTestId('news-load-more-error');
    expect(screen.getByTestId('news-load-more-error-title').textContent).toContain('加载更多失败：');
    expect(screen.getByTestId('news-load-more-retry').textContent).toBe('重试');
    expect(screen.getByTestId('news-load-more-close').textContent).toBe('关闭');
    expect(screen.getByTestId('news-row-N-1').textContent).toContain('第一页动态');
    expect(screen.queryByTestId('news-row-N-2')).toBeNull();
    // No auto retry while error card stays open.
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(fixture.transport.gets('/v1/news')).toHaveLength(2);
    // Manual close: error card gone, loaded rows remain, no fake success empty.
    fireEvent.click(screen.getByTestId('news-load-more-close'));
    await waitFor(() => expect(screen.queryByTestId('news-load-more-error')).toBeNull());
    expect(screen.getByTestId('news-row-N-1')).toBeTruthy();
    expect(screen.queryByTestId('news-empty')).toBeNull();
    expect(screen.queryByText('当前时间窗内没有动态')).toBeNull();
    expect(screen.queryByTestId('news-all-loaded')).toBeNull();
    // Another failure (400) shows readable copy and no auto retry.
    fireEvent.click(screen.getByTestId('news-load-more'));
    await waitFor(() => expect(fixture.transport.gets('/v1/news')).toHaveLength(3));
    await screen.findByTestId('news-load-more-error');
    expect(screen.getByTestId('news-load-more-error-title').textContent).toContain('加载更多失败：bad cursor');
    expect(screen.getByTestId('news-row-N-1')).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(fixture.transport.gets('/v1/news')).toHaveLength(3);
    // Manual retry sends exactly one request and appends in server order.
    fireEvent.click(screen.getByTestId('news-load-more-retry'));
    await waitFor(() => expect(fixture.transport.gets('/v1/news')).toHaveLength(4));
    await screen.findByTestId('news-row-N-2');
    expect(fixture.transport.gets('/v1/news')[3]?.query).toEqual({ limit: 20, cursor: 'c1' });
    expect(screen.getAllByTestId(/^news-row-/).map((row) => row.getAttribute('data-testid'))).toEqual(['news-row-N-1', 'news-row-N-2']);
    expect(screen.queryByTestId('news-load-more-error')).toBeNull();
    expect(screen.getByTestId('news-all-loaded').textContent).toBe('已显示全部（2 条）');
  });

  it('B6: capability_unknown uses safe legacy-gated requests but never shows legacy-server copy', async () => {
    const fixture = createFixture({ capability: {
      state: 'capability_unknown', legacy: false, confirmed: false,
      enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false },
    } });
    baseRoutes(fixture.transport, async (request) => {
      if (request.query) return json({ items: [], page: { hasMore: false } });
      return json([]);
    });
    fixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    await waitFor(() => expect(fixture.transport.gets('/v1/news')).toHaveLength(1));
    expect(fixture.transport.gets('/v1/news')[0]?.query).toBeUndefined();
    fireEvent.click(screen.getByTestId('ticker-view-all'));
    await screen.findByTestId('news-panel');
    expect(screen.queryByTestId('news-legacy-note')).toBeNull();
    expect(screen.getByTestId('news-capability-unknown').textContent).toContain('正在确认平台能力…');
    expect(screen.getByTestId('radar-ticker').textContent).toContain('正在确认平台能力…');
    expect(screen.getByTestId('radar-ticker').textContent).not.toContain('暂无动态');
    expect(screen.queryByTestId('news-filter-policy')).toBeNull();
    expect(screen.queryByTestId('news-load-more')).toBeNull();
    expect(fixture.transport.requests.filter((r) => r.path.startsWith('/v1/news/'))).toHaveLength(0);
    expect(fixture.localCalls.filter((c) => c.action.startsWith('radar.news.read.'))).toHaveLength(0);
  });

  it('B8.3: real legacy object envelope is not parsed as a paged envelope', async () => {
    const fixture = createFixture({ capability: LEGACY_CAPABILITY });
    baseRoutes(fixture.transport, async (request) => {
      if (request.query) return json({ items: [newsItem('N-obj')], page: { hasMore: true } });
      return json({ items: [{ id: 'N-obj', category: '旧类', title: '对象信封不应解析', summary: '', url: 'https://example.invalid/o', publishedAt: null, source: '来源' }], page: { hasMore: true, cursor: 'legacy-c' } });
    });
    fixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    await waitFor(() => expect(fixture.transport.gets('/v1/news')).toHaveLength(1));
    expect(fixture.transport.gets('/v1/news')[0]?.query).toBeUndefined();
    expect(screen.getByTestId('radar-ticker').textContent).not.toContain('对象信封不应解析');
    fireEvent.click(screen.getByTestId('ticker-view-all'));
    await screen.findByTestId('news-panel');
    expect(screen.queryByTestId('news-row-N-obj')).toBeNull();
    expect(screen.getByTestId('news-empty').textContent).toContain('暂无动态');
    expect(screen.queryByTestId('news-load-more')).toBeNull();
    expect(fixture.transport.requests.filter((r) => r.path.startsWith('/v1/news/'))).toHaveLength(0);
  });

  it('B8.4: load-more after policy filter keeps kind=policy and appends filtered page correctly', async () => {
    const fixture = createFixture({ capability: readyCapability({ newsPaging: true, crm: false }) });
    baseRoutes(fixture.transport, async (request) => {
      if (request.query?.kind === 'policy' && request.query?.cursor === 'pc') {
        return json({ items: [newsItem('P-2', { title: '政策二', kind: 'policy' }), newsItem('P-3', { title: '政策三', kind: 'policy' })], page: { hasMore: false } });
      }
      if (request.query?.kind === 'policy') return json({ items: [newsItem('P-1', { title: '政策一', kind: 'policy' })], page: { hasMore: true, cursor: 'pc' } });
      return json({ items: [newsItem('N-1', { kind: 'news' })], page: { hasMore: false } });
    });
    fixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    fireEvent.click(screen.getByTestId('ticker-view-all'));
    await screen.findByTestId('news-filter-policy');
    fireEvent.click(screen.getByTestId('news-filter-policy'));
    await screen.findByTestId('news-row-P-1');
    fireEvent.click(screen.getByTestId('news-load-more'));
    await waitFor(() => expect(fixture.transport.gets('/v1/news')).toHaveLength(3));
    expect(fixture.transport.gets('/v1/news')[2]?.query).toEqual({ limit: 20, kind: 'policy', cursor: 'pc' });
    await waitFor(() => expect(screen.getAllByTestId(/^news-row-/).map((row) => row.getAttribute('data-testid'))).toEqual([
      'news-row-P-1', 'news-row-P-2', 'news-row-P-3',
    ]));
    expect(screen.getByTestId('news-all-loaded').textContent).toBe('已显示全部（3 条）');
  });

  it('N6: switching filter drops cached news ETags (returning to old filter sends no If-None-Match)', async () => {
    const fixture = createFixture({ capability: readyCapability({ newsPaging: true, crm: false }) });
    baseRoutes(fixture.transport, async (request) => {
      if (request.query?.kind === 'policy') {
        return json({ items: [newsItem('P-1', { kind: 'policy' })], page: { hasMore: false } }, 200, { etag: 'W/"policy-1"' });
      }
      return json({ items: [newsItem('N-1', { kind: 'news' })], page: { hasMore: false } }, 200, { etag: 'W/"all-1"' });
    });
    fixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    fireEvent.click(screen.getByTestId('ticker-view-all'));
    await screen.findByTestId('news-filter-policy');
    fireEvent.click(screen.getByTestId('news-filter-policy'));
    await screen.findByTestId('news-row-P-1');
    fireEvent.click(screen.getByTestId('news-filter-all'));
    await screen.findByTestId('news-row-N-1');
    fireEvent.click(screen.getByTestId('news-filter-policy'));
    await screen.findByTestId('news-row-P-1');
    const policyRequests = fixture.transport.gets('/v1/news').filter((r) => r.query?.kind === 'policy');
    expect(policyRequests).toHaveLength(2);
    expect(policyRequests[1]?.headers['If-None-Match']).toBeUndefined();
  });

  it('B7: same-tick triple click refresh/loadMore sends one HTTP; button recovers; can act again', async () => {
    const fixture = createFixture({ capability: readyCapability({ newsPaging: true, crm: false }) });
    let listCalls = 0;
    let resolveRefresh!: (value: TenderRadarTransportResponse<unknown>) => void;
    let resolveMore!: (value: TenderRadarTransportResponse<unknown>) => void;
    baseRoutes(fixture.transport, async (request) => {
      if (request.query?.cursor === 'c2') return await new Promise<TenderRadarTransportResponse<unknown>>((resolve) => { resolveMore = resolve; });
      if (request.query?.cursor === 'c3') return json({ items: [newsItem('N-4')], page: { hasMore: false } });
      listCalls += 1;
      if (listCalls === 1) return json({ items: [newsItem('N-1')], page: { hasMore: true, cursor: 'c1' } });
      if (listCalls === 2) return await new Promise<TenderRadarTransportResponse<unknown>>((resolve) => { resolveRefresh = resolve; });
      return json({ items: [newsItem('N-1'), newsItem('N-2')], page: { hasMore: true, cursor: 'c2' } });
    });
    fixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    fireEvent.click(screen.getByTestId('ticker-view-all'));
    await screen.findByTestId('news-row-N-1');
    const refresh = screen.getByTestId('news-refresh');
    fireEvent.click(refresh);
    fireEvent.click(refresh);
    fireEvent.click(refresh);
    await waitFor(() => expect(listCalls).toBe(2));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(listCalls).toBe(2);
    expect((screen.getByTestId('news-refresh') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { resolveRefresh(json({ items: [newsItem('N-1'), newsItem('N-2')], page: { hasMore: true, cursor: 'c2' } })); });
    await waitFor(() => expect((screen.getByTestId('news-refresh') as HTMLButtonElement).disabled).toBe(false));
    expect(screen.getByTestId('news-row-N-2')).toBeTruthy();
    const loadMore = screen.getByTestId('news-load-more');
    fireEvent.click(loadMore);
    fireEvent.click(loadMore);
    fireEvent.click(loadMore);
    await waitFor(() => expect(fixture.transport.gets('/v1/news')).toHaveLength(3));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fixture.transport.gets('/v1/news')).toHaveLength(3);
    expect((screen.getByTestId('news-load-more') as HTMLButtonElement).disabled).toBe(true);
    expect(fixture.transport.gets('/v1/news')[2]?.query).toEqual({ limit: 20, cursor: 'c2' });
    await act(async () => { resolveMore(json({ items: [newsItem('N-3')], page: { hasMore: true, cursor: 'c3' } })); });
    await waitFor(() => expect((screen.getByTestId('news-load-more') as HTMLButtonElement).disabled).toBe(false));
    expect(screen.getByTestId('news-row-N-3')).toBeTruthy();
    fireEvent.click(screen.getByTestId('news-load-more'));
    await waitFor(() => expect(fixture.transport.gets('/v1/news')).toHaveLength(4));
    expect(fixture.transport.gets('/v1/news')[3]?.query).toEqual({ limit: 20, cursor: 'c3' });
    await screen.findByTestId('news-row-N-4');
  });

  it('B7: triple row click/detail open sends one detail GET and one mark action; failed mark does not auto-retry', async () => {
    const fixture = createFixture({ capability: readyCapability({ newsPaging: true, crm: false }) });
    let resolveDetail!: (value: TenderRadarTransportResponse<unknown>) => void;
    baseRoutes(fixture.transport, async (request) => {
      if (request.path === '/v1/news/N-1') return await new Promise<TenderRadarTransportResponse<unknown>>((resolve) => { resolveDetail = resolve; });
      return json({ items: [newsItem('N-1')], page: { hasMore: false } });
    });
    fixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    fireEvent.click(screen.getByTestId('ticker-view-all'));
    const row = await screen.findByTestId('news-row-N-1');
    fireEvent.click(row);
    fireEvent.click(row);
    fireEvent.click(row);
    await waitFor(() => expect(fixture.transport.requests.filter((r) => r.path === '/v1/news/N-1')).toHaveLength(1));
    await waitFor(() => expect(fixture.localCalls.filter((c) => c.action === 'radar.news.read.mark')).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fixture.localCalls.filter((c) => c.action === 'radar.news.read.mark')).toHaveLength(1);
    await act(async () => { resolveDetail(json(newsItem('N-1', { issuer: '补全' }))); });
    await waitFor(() => expect(screen.getByTestId('news-detail').textContent).toContain('补全'));
    cleanup();

    const failedMark = createFixture({
      capability: readyCapability({ newsPaging: true, crm: false }),
      localAction: (action) => action === 'radar.news.read.mark' ? { ok: false, error: { code: 'INVALID_ARGS', message: 'denied' } } : undefined,
    });
    baseRoutes(failedMark.transport, async (request) => request.path.startsWith('/v1/news/')
      ? json(newsItem('N-1'))
      : json({ items: [newsItem('N-1')], page: { hasMore: false } }));
    failedMark.renderSurface();
    await screen.findByTestId('ticker-view-all');
    fireEvent.click(screen.getByTestId('ticker-view-all'));
    fireEvent.click(await screen.findByTestId('news-row-N-1'));
    await screen.findByTestId('news-read-save-error');
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(failedMark.localCalls.filter((c) => c.action === 'radar.news.read.mark')).toHaveLength(1);
    expect(screen.getByTestId('news-read-save-error')).toBeTruthy();
  });

  it('B7: triple unmark click sends one local action, disables while in flight, and restores after success', async () => {
    let resolveUnmark!: (value: { ok: boolean; data?: unknown }) => void;
    const fixture = createFixture({
      capability: readyCapability({ newsPaging: true, crm: false }),
      localAction: (action) => action === 'radar.news.read.unmark'
        ? new Promise((resolve) => { resolveUnmark = resolve; })
        : undefined,
    });
    baseRoutes(fixture.transport, async (request) => request.path.startsWith('/v1/news/')
      ? json(newsItem('N-1'))
      : json({ items: [newsItem('N-1')], page: { hasMore: false } }));
    fixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    fireEvent.click(screen.getByTestId('ticker-view-all'));
    fireEvent.click(await screen.findByTestId('news-row-N-1'));
    const unmark = await screen.findByTestId('news-mark-unread');
    fireEvent.click(unmark);
    fireEvent.click(unmark);
    fireEvent.click(unmark);
    await waitFor(() => expect(fixture.localCalls.filter((c) => c.action === 'radar.news.read.unmark')).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fixture.localCalls.filter((c) => c.action === 'radar.news.read.unmark')).toHaveLength(1);
    expect((screen.getByTestId('news-mark-unread') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { resolveUnmark({ ok: true, data: { newsRead: {} } }); });
    await waitFor(() => expect(screen.queryByTestId('news-mark-unread')).toBeNull());
    expect(screen.getByTestId('news-unread-N-1')).toBeTruthy();
    expect(screen.getByTestId('ticker-unread').textContent).toBe('未读 1');
  });

  it('N2: Escape closes detail only and keeps panel; focus stays in detail while it reloads', async () => {
    const fixture = createFixture({ capability: readyCapability({ newsPaging: true, crm: false }) });
    let resolveDetail!: (value: TenderRadarTransportResponse<unknown>) => void;
    baseRoutes(fixture.transport, async (request) => {
      if (request.path === '/v1/news/N-1') return await new Promise<TenderRadarTransportResponse<unknown>>((resolve) => { resolveDetail = resolve; });
      return json({ items: [newsItem('N-1')], page: { hasMore: false } });
    });
    fixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    fireEvent.click(screen.getByTestId('ticker-view-all'));
    await screen.findByTestId('news-panel');
    expect(document.activeElement?.getAttribute('data-testid')).toBe('news-panel-close');
    fireEvent.click(await screen.findByTestId('news-row-N-1'));
    await screen.findByTestId('news-detail');
    expect(document.activeElement?.getAttribute('data-testid')).toBe('news-detail-x');
    await act(async () => { resolveDetail(json(newsItem('N-1', { issuer: '发布方' }))); });
    await screen.findByText(/发布方/);
    expect(document.activeElement?.getAttribute('data-testid')).toBe('news-detail-x');
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('news-detail')).toBeNull());
    expect(screen.getByTestId('news-panel')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('news-panel')).toBeNull());
  });

  it('N8: detail 400 uses readable detail error copy, has close only (no retry), keeps list row', async () => {
    const fixture = createFixture({ capability: readyCapability({ newsPaging: true, crm: false }) });
    baseRoutes(fixture.transport, async (request) => {
      if (request.path === '/v1/news/N-1') return json({ error: { code: 'VALIDATION_ERROR', message: 'bad detail query' } }, 400);
      return json({ items: [newsItem('N-1')], page: { hasMore: false } });
    });
    fixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    fireEvent.click(screen.getByTestId('ticker-view-all'));
    fireEvent.click(await screen.findByTestId('news-row-N-1'));
    await waitFor(() => expect(screen.getByTestId('news-detail-error').textContent).toContain('详情读取失败：'));
    expect(screen.getByTestId('news-detail-error').textContent).toContain('bad detail query');
    expect(screen.getByTestId('news-detail-error').textContent).not.toContain('动态查询参数无效');
    expect(screen.queryByTestId('news-detail-retry')).toBeNull();
    expect(screen.getByTestId('news-detail-error-close')).toBeTruthy();
    fireEvent.click(screen.getByTestId('news-detail-error-close'));
    await waitFor(() => expect(screen.queryByTestId('news-detail')).toBeNull());
    expect(screen.getByTestId('news-row-N-1')).toBeTruthy();
  });
});


describe('P2-News model pure helpers + archive two-layer copy (B8.5 / N4)', () => {
  it('newsKindLabel/newsPublishedAt/newsFieldRows/no placeholder rules', () => {
    expect(newsKindLabel('policy')).toBe('政策');
    expect(newsKindLabel('news')).toBe('新闻');
    expect(newsKindLabel('自定义')).toBe('自定义');
    expect(newsKindLabel(null)).toBe('');
    expect(newsPublishedAt(null)).toBeNull();
    expect(newsPublishedAt('')).toBeNull();
    expect(newsPublishedAt('   ')).toBeNull();
    expect(newsPublishedAt(' not-a-date ')).toBe('not-a-date');
    expect(newsPublishedAt('2026-12-25T08:00:00+08:00')).toBe('2026-12-25T08:00:00+08:00');
    const rows = newsFieldRows({ issuer: ' 发布方 ', channel: '', effectiveFrom: null, effectiveTo: '2027-01-01' } as never);
    expect(rows).toEqual([
      { key: 'issuer', label: '发布方', value: '发布方' },
      { key: 'effectiveTo', label: '生效结束', value: '2027-01-01' },
    ]);
    expect(JSON.stringify(rows)).not.toContain('未知');
    expect(newsFieldRows(null)).toEqual([]);
  });

  it('newsEmptyStateCopy/newsTickerState/unreadCount/newsDetailCopy', () => {
    expect(newsEmptyStateCopy({ pagingEnabled: true })).toBe('当前时间窗内没有动态');
    expect(newsEmptyStateCopy({ pagingEnabled: true, filter: 'policy' })).toBe('没有「政策」动态');
    expect(newsEmptyStateCopy({ pagingEnabled: false })).toBe('暂无动态');
    expect(newsEmptyStateCopy({ pagingEnabled: true, offline: true, hasData: true })).toBe('离线 · 显示本次会话已加载的动态');
    expect(newsEmptyStateCopy({ pagingEnabled: true, offline: true })).toBe('离线，动态需联网查看');
    expect(newsTickerState({ loading: true })).toMatchObject({ busy: true, offline: false, message: '正在加载动态…' });
    expect(newsTickerState({ offline: true, hasData: true })).toMatchObject({ busy: false, offline: true, offlineEmpty: false, message: '离线 · 显示本次会话已加载的动态' });
    expect(newsTickerState({ offline: true, hasData: false })).toMatchObject({ offline: true, offlineEmpty: true, message: '离线，动态需联网查看' });
    expect(newsTickerState({ errorText: 'bad query', errorCode: 'VALIDATION_ERROR' })).toMatchObject({ message: '动态查询参数无效：bad query' });
    expect(newsTickerState({ errorText: 'down', errorCode: 'SERVICE_UNAVAILABLE' })).toMatchObject({ message: '动态暂不可用：down' });
    expect(newsTickerState({})).toMatchObject({ busy: false, offline: false, status: { tone: 'ok' } });
    const items = [{ id: 'N-1' }, { id: 'N-2' }];
    expect(unreadCount({}, items)).toBe(2);
    expect(unreadCount({ 'N-1': '2026-12-25T08:00:00+08:00' }, items)).toBe(1);
    expect(unreadCount({}, [])).toBe(0);
    expect(unreadCount({ 'N-1': '2026-12-25T08:00:00+08:00' })).toBe(0);
    const copy = newsDetailCopy({
      summary: '', source: '来源', issuer: '发布方', channel: 'web',
      effectiveFrom: '2026-12-01T00:00:00+08:00', effectiveTo: null, publishedAt: null, url: '',
    } as never);
    expect(copy.summary).toBe('平台未提供摘要');
    expect(copy.sourceLine).toBe('来源：来源 · 发布方：发布方 · 渠道：web');
    expect(copy.timeLine).toBeNull();
    expect(copy.effectiveLine).toBe('生效时间：2026-12-01T00:00:00+08:00');
    expect(copy.kindLine).toBeNull();
    expect(copy.url).toBeNull();
    const missing = newsDetailCopy({ summary: '摘要' } as never);
    expect(missing.sourceLine).toBeNull();
    expect(missing.effectiveLine).toBeNull();
    expect(missing.timeLine).toBeNull();
  });

  it('shows both archive layers: tender alias副文案 + opportunity three labels', () => {
    expect(tenderArchiveReasonLabel('manual')).toBe('管理员归档');
    expect(tenderArchiveReasonAlias('manual')).toBe('手动归档');
    expect(tenderArchiveReasonAlias('deadline_passed')).toBeUndefined();
    expect(tenderArchiveReasonLabel('deadline_passed')).toBe('截止已过（自动归档）');
    expect(tenderArchiveReasonLabel(null)).toBe('平台未说明归档原因');
    expect(opportunityArchiveReasonLabel('manual_abandoned')).toBe('主动放弃');
    expect(opportunityArchiveReasonLabel('admin')).toBe('管理员归档');
    expect(opportunityArchiveReasonLabel('deadline_passed')).toBe('截止已过（自动归档）');
    expect(opportunityArchiveReasonLabel(null)).toBeNull();
    const archived = {
      id: 'T-arch', title: '归档公告', kind: 'announcement', privacy: 'team', archiveState: 'archived',
      archivedAt: '2026-12-25T00:00:00+08:00', archiveReason: 'manual',
    } as never;
    expect(archiveBannerLine(archived)).toContain('管理员归档（手动归档）');
    expect(archiveListMeta(archived)).toContain('管理员归档（手动归档）');
    const feed = buildChangeFeed(archived, [
      { id: 'audit-arch', kind: 'archived', occurredAt: '2026-12-25T00:00:00+08:00', title: '归档', payload: { archiveReason: 'manual' } } as never,
    ]);
    expect(feed.find((entry) => entry.id === 'audit-arch')?.details).toEqual(['管理员归档（手动归档）']);
    expect(NEWS_PAGE_LIMIT).toBe(20);
    expect(NEWS_CLIENT_LIMIT_MAX).toBe(50);
  });
});

describe('P2-News UI · account switch stale detail/read responses (B8.2)', () => {
  it('A detail GET/read.get/mark responses arriving after switch never mutate B state or bucket view', async () => {
    let account = 'A';
    let resolveADetail!: (value: TenderRadarTransportResponse<unknown>) => void;
    let resolveARead!: (value: unknown) => void;
    let resolveAMark!: (value: unknown) => void;
    const fixture = createFixture({
      capability: async () => readyCapability({ newsPaging: true, crm: false }),
      localAction: async (action) => {
        if (action === 'radar.news.read.get') {
          if (account === 'A') return await new Promise((resolve) => { resolveARead = resolve; });
          return { ok: true, data: { newsRead: {} } };
        }
        if (action === 'radar.news.read.mark') {
          if (account === 'A') return await new Promise((resolve) => { resolveAMark = resolve; });
          return { ok: true, data: { newsRead: {} } };
        }
        return undefined;
      },
    });
    baseRoutes(fixture.transport, async (request) => {
      if (account === 'A') {
        if (request.path === '/v1/news/N-A') return await new Promise<TenderRadarTransportResponse<unknown>>((resolve) => { resolveADetail = resolve; });
        return json({ items: [newsItem('N-A', { title: 'A 动态' })], page: { hasMore: false } });
      }
      if (request.path === '/v1/news/N-B') return json(newsItem('N-B', { title: 'B 动态', issuer: 'B 发布方' }));
      return json({ items: [newsItem('N-B', { title: 'B 动态' })], page: { hasMore: false } });
    });
    fixture.renderSurface();
    await screen.findByTestId('ticker-view-all');
    await waitFor(() => expect(fixture.transport.gets('/v1/news')).toHaveLength(1));
    fireEvent.click(screen.getByTestId('ticker-view-all'));
    fireEvent.click(await screen.findByTestId('news-row-N-A'));
    await waitFor(() => expect(fixture.transport.requests.filter((r) => r.path === '/v1/news/N-A')).toHaveLength(1));
    await waitFor(() => expect(fixture.localCalls.some((c) => c.action === 'radar.news.read.mark')).toBe(true));
    account = 'B';
    act(() => { fixture.emit('radar-cache-changed', { reason: 'account-changed' }); });
    await waitFor(() => expect(fixture.transport.gets('/v1/news')).toHaveLength(2));
    await waitFor(() => expect(screen.getByTestId('radar-ticker').textContent).toContain('B 动态'));
    // Wait for B's first-screen read lookup to complete (unread badge appears with N-B unread).
    await waitFor(() => expect(screen.getByTestId('ticker-unread')?.textContent).toBe('未读 1'));
    fireEvent.click(screen.getByTestId('ticker-view-all'));
    fireEvent.click(await screen.findByTestId('news-row-N-B'));
    await waitFor(() => expect(screen.getByTestId('news-detail').textContent).toContain('B 发布方'));
    // Late A detail response must not overwrite B detail, and late A read/mark must not touch B UI state.
    await act(async () => { resolveADetail(json(newsItem('N-A', { title: 'A 迟到详情', issuer: 'A 迟到发布方' }))); });
    await act(async () => { resolveARead({ ok: true, data: { newsRead: { 'N-B': '2026-12-25T10:00:00+08:00' } } }); });
    await act(async () => { resolveAMark({ ok: true, data: { newsRead: { 'N-B': '2026-12-25T10:00:00+08:00' } } }); });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.getByTestId('news-detail').textContent).toContain('B 发布方');
    expect(screen.queryByText('A 迟到详情')).toBeNull();
    expect(screen.queryByText('A 迟到发布方')).toBeNull();
    expect(screen.getByTestId('ticker-unread').textContent).toBe('未读 1');
    expect(fixture.transport.gets('/v1/news')).toHaveLength(2);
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

  it('all branches preserve code/current and pass through the four additive fields without inventing status/values (B8.1)', () => {
    const allFields = {
      current: tenderCurrent, opportunityCurrent, accountCurrent, contactCurrent, allowedNextStages: [...allowed],
    };
    const cases: Array<[ConstructorParameters<typeof TenderRadarError>[0], string, { status?: number }]> = [
      ['VALIDATION_ERROR', 'VALIDATION_ERROR', { status: 400 }],
      ['FORBIDDEN', 'FORBIDDEN', { status: 403 }],
      ['NOT_FOUND', 'NOT_FOUND', { status: 404 }],
      ['RATE_LIMITED', 'RATE_LIMITED', { status: 429 }],
      ['SERVICE_UNAVAILABLE', 'down', { status: 503 }],
      ['TRANSPORT_ERROR', 'offline', {}],
      ['CANCELLED', 'CANCELLED', {}],
      ['TIMEOUT', 'TIMEOUT', {}],
      ['INTERNAL_ERROR', 'unhandled', {}],
      ['REVISION_CONFLICT', 'conflict', { status: 409 }],
      ['STAGE_TRANSITION_INVALID', 'stage transition is not allowed', { status: 409 }],
      ['PAUSED_REQUIRES_FOLLOWING', 'paused is only allowed when stage is following', { status: 422 }],
    ];
    for (const [code, message, extra] of cases) {
      const error = new TenderRadarError(code, message, { ...extra, ...allFields });
      expect(error.current, code).toEqual(tenderCurrent);
      expect(error.opportunityCurrent, code).toEqual(opportunityCurrent);
      expect(error.accountCurrent, code).toEqual(accountCurrent);
      expect(error.contactCurrent, code).toEqual(contactCurrent);
      expect(error.allowedNextStages, code).toEqual([...allowed]);
      const failure = describeFailure(error);
      expect(failure.code, code).toBe(code);
      expect('status' in failure).toBe(false);
      expect(failure.current, code).toEqual(tenderCurrent);
      expect(failure.opportunityCurrent, code).toEqual(opportunityCurrent);
      expect(failure.accountCurrent, code).toEqual(accountCurrent);
      expect(failure.contactCurrent, code).toEqual(contactCurrent);
      expect(failure.allowedNextStages, code).toEqual([...allowed]);
      expect(failure.message, code).not.toContain('allowedNextStages');
      expect(failure.message, code).not.toContain('bidding');
      const messageText = describeError(error);
      expect(messageText, code).not.toContain('allowedNextStages');
      expect(messageText, code).not.toContain('"bidding"');
      expect(messageText, code).not.toContain('following');
    }
    // Fields without P1 current stay separate and never get stuffed into current.
    const withoutCurrent = new TenderRadarError('STAGE_TRANSITION_INVALID', 'stage transition is not allowed', {
      status: 409, opportunityCurrent, allowedNextStages: [...allowed],
    });
    const noCurrentFailure = describeFailure(withoutCurrent);
    expect(noCurrentFailure.current).toBeUndefined();
    expect(noCurrentFailure.opportunityCurrent).toEqual(opportunityCurrent);
    expect(noCurrentFailure.allowedNextStages).toEqual([...allowed]);
    expect(noCurrentFailure.message).toBe('服务端不允许这次阶段变更，没有提交。');
    expect(describeFailure(new TenderRadarError('PAUSED_REQUIRES_FOLLOWING', 'paused is only allowed when stage is following', { status: 422, ...allFields })).message).toBe('已暂停仅适用于跟进阶段，没有提交。');
    const accountConflict = describeFailure(new TenderRadarError('ACCOUNT_CONFLICT', 'account name or credit code already exists', { status: 409 }));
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
