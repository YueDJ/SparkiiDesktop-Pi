/**
 * 招标雷达 IA 重做（owner item 364 / UIUX 提案 / E2E 写路径缺陷）回归。
 * 否定式断言优先：默认页、mine 过滤、去「机会」文案、详情默认原文、归档同会话只读、终端阶段 no-op、布局契约。
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { chromium, type Browser } from '@playwright/test';
import { cssVariables, sparkiiLight } from '@sparkii/theme';
import type { TenderRadarTransport, TenderRadarTransportRequest, TenderRadarTransportResponse } from '../../../packages/connectors/src/tender-radar/index.js';
import TenderRadarSurface from '../agents/tender-radar/surface/index.js';
import { ApprovalInboxProvider } from '../src/trust/ApprovalInbox.js';
import { RadarApi } from '../agents/tender-radar/surface/api-client.js';
import { PersonalStore } from '../agents/tender-radar/surface/personal-store.js';
import { RadarDetail, type DetailActions } from '../agents/tender-radar/surface/components/radar-detail.js';
import { RadarOpportunityDetail } from '../agents/tender-radar/surface/components/radar-opportunity-detail.js';
import { RadarList } from '../agents/tender-radar/surface/components/radar-list.js';
import { Ticker } from '../agents/tender-radar/surface/components/radar-ticker.js';
import { applyClaimOwner, applyOpportunityWriteToTender, clearReleasedOwner } from '../agents/tender-radar/surface/conflict.js';
import type { BidImporter } from '../agents/tender-radar/surface/bid-import.js';
import { DEFAULT_FILTERS, deadlineShort, followersOf, ownerDisplay, writeConfirmCopy, type Opportunity } from '../agents/tender-radar/surface/model.js';
import type { AgentSurfaceProps } from '../src/surface/contract.js';
import type { RadarCapabilitySnapshotLike } from '../agents/tender-radar/surface/capability-gates.js';
import { installMemoryStorage } from './fixtures/memory-storage.js';

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = join(here, '..');
const radarCss = readFileSync(join(desktopRoot, 'agents/tender-radar/surface/radar.css'), 'utf8');
const radarDetailSrc = readFileSync(join(desktopRoot, 'agents/tender-radar/surface/components/radar-detail.tsx'), 'utf8');
const radarListSrc = readFileSync(join(desktopRoot, 'agents/tender-radar/surface/components/radar-list.tsx'), 'utf8');
const feedbackCss = readFileSync(join(desktopRoot, 'shared/feedback/feedback.css'), 'utf8');

const noopActions: AgentSurfaceProps['actions'] = {
  newSession: vi.fn(), openSession: vi.fn(), startWorkflow: vi.fn(), review: vi.fn(),
  requestExport: vi.fn(), chooseDocument: vi.fn(), readDocumentBytes: vi.fn(),
};
const props: AgentSurfaceProps = {
  agent: { id: 'tender-radar', name: '招标雷达', surfaceType: 'custom' },
  sessionId: null, mode: 'live', session: { entries: [], streaming: false, meta: {} }, actions: noopActions,
};

interface RecordedRequest {
  method: string; path: string; query?: Record<string, unknown>; headers: Record<string, string>;
  json?: unknown; idempotencyKey?: string;
}
class StubTransport implements TenderRadarTransport {
  requests: RecordedRequest[] = [];
  handler: (request: TenderRadarTransportRequest, index: number) => Promise<TenderRadarTransportResponse<unknown>> =
    async () => json({ error: { code: 'NOT_FOUND', message: 'unhandled' } }, 404);
  async request<T>(request: TenderRadarTransportRequest): Promise<TenderRadarTransportResponse<T>> {
    this.requests.push({
      method: request.method, path: request.path,
      ...(request.query ? { query: { ...request.query } } : {}),
      headers: { ...(request.headers ?? {}) },
      ...(request.json !== undefined ? { json: request.json } : {}),
      ...(request.idempotencyKey ? { idempotencyKey: request.idempotencyKey } : {}),
    });
    return await this.handler(request, this.requests.length) as TenderRadarTransportResponse<T>;
  }
  subscribe(): AsyncIterable<never> { return (async function* () {})(); }
  filtered(method: string, prefix: string): RecordedRequest[] {
    return this.requests.filter((r) => r.method === method && r.path.startsWith(prefix));
  }
}
function json(data: unknown, status = 200, headers: Record<string, string> = {}): TenderRadarTransportResponse<unknown> {
  return { status, headers: { 'content-type': 'application/json', ...headers }, data };
}
function capability(enabled: Partial<NonNullable<RadarCapabilitySnapshotLike['enabled']>> = {}): RadarCapabilitySnapshotLike {
  return {
    state: 'ready', legacy: false, confirmed: true,
    enabled: { lifecycle: true, delta: false, annotations: false, writeIdempotency: true, crm: true, ...enabled },
  };
}

function createFixture() {
  const transport = new StubTransport();
  const listeners: Record<string, Set<(payload: unknown) => void>> = {};
  const localAction = vi.fn(async (_service: string, action: string) => {
    if (action === 'radar.capabilities.get') return { ok: true, data: capability() };
    if (action === 'personal.load') {
      return { ok: true, data: { manual: [], shared: [], overlays: {}, annotationDrafts: {}, isolatedSessions: [], newsRead: {}, privacy: { privateModelAllowed: false, personalContextAllowed: false } } };
    }
    if (action === 'personal.migration.status') return { ok: true, data: { needed: false, counts: { notes: 0, manual: 0, drafts: 0 } } };
    if (action === 'personal.privacy.recover') return { ok: true, data: { recovered: false } };
    if (action === 'radar.lifecycle.removed.list') return { ok: true, data: { items: [] } };
    if (action === 'radar.news.read.get') return { ok: true, data: { newsRead: {} } };
    if (action === 'radar.lifecycle.sync') return { ok: true, data: { ok: true, skipped: true, reason: 'capability-unknown' } };
    return { ok: true, data: { revision: 1 } };
  });
  const store = new PersonalStore({
    connectorLocalAction: async (service: string, action: string, args?: Record<string, unknown>) => await localAction(service, action, args) as never,
  } as never);
  const sparkii: Record<string, unknown> = {
    createSession: vi.fn(async () => ({ ok: true, sessionId: 'session-test' })),
    promptSession: vi.fn(async () => ({ ok: true })), abortChat: vi.fn(async () => ({ ok: true })),
    isolateSession: vi.fn(async () => ({ ok: true })), connectorValidateTarget: vi.fn(async () => ({ ok: true })),
    connectorGetConfig: vi.fn(async () => ({ ok: true, configured: true, mode: 'live' })),
    connectorSaveConfig: vi.fn(async () => ({ ok: true, configured: true, mode: 'live' })),
    connectorLocalAction: localAction,
    bidImportTender: vi.fn(async () => ({ ok: true, sessionId: 'bid-session' })),
    bidImportLookup: vi.fn(async () => null), bidImportLookupBatch: vi.fn(async () => ({})),
    openAgentSession: vi.fn(async () => ({ ok: true })),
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
    agentDataRead: vi.fn(async () => ({ ok: false, error: 'missing' })), agentDataWrite: vi.fn(async () => ({ ok: true })),
    openAttachmentFile: vi.fn(async () => ({ ok: true, path: 'C:/tmp/x' })),
    listPendingApprovals: vi.fn(async () => []), decideApproval: vi.fn(async () => ({ ok: true, status: 'approved' })),
  };
  (window as unknown as { sparkii: unknown }).sparkii = sparkii;
  const renderSurface = () => render(
    <ApprovalInboxProvider api={sparkii as never}>
      <TenderRadarSurface {...props} radarApi={new RadarApi(sparkii as never, transport)} personalStore={store} />
    </ApprovalInboxProvider>,
  );
  const emit = (channel: string, payload: unknown) => { for (const listener of listeners[channel] ?? []) listener(payload); };
  return { transport, localAction, sparkii, store, renderSurface, emit };
}

const TENDER = {
  id: 'tender_1', title: '智慧园区智能化系统集成项目', kind: 'announcement', buyer: '某市政务服务中心', region: '深圳', category: '系统集成',
  budget: { amount: 18_600_000, currency: 'CNY' }, deadline: '2026-12-29T00:00:00+08:00',
  publishedAt: '2026-12-01T00:00:00+08:00', updatedAt: '2026-12-11T18:20:00+08:00',
  version: 1, contentVersion: 1, attachmentsVersion: 1, revision: 501, archiveState: 'active', archivedAt: null, archiveReason: null,
  sources: [], summary: '', hasDetail: false, privacy: 'team', attachments: [], versions: [], facts: {},
  opportunityId: 'opp_1', stage: 'following', paused: true, allowedNextStages: ['bidding'],
};
const LIST_A = {
  id: 'opp_1', opportunityId: 'opp_1', primaryTenderId: 'tender_1', tenderId: 'tender_1',
  title: '智慧园区智能化系统集成项目', stage: 'following', paused: true, status: 'following', archiveState: 'active',
  ownerId: 'user-1', ownerName: '张三', accountId: null, accountName: null, accountMatch: null, creditCodeMissing: false,
  tenderCount: 1, revision: 501, updatedAt: '2026-12-24T18:00:00+08:00',
};
const DETAIL_ACTIVE = {
  ...LIST_A, stageChangedAt: '2026-12-24T18:00:00+08:00', archivedAt: null, archiveReason: null, archiveOverride: false,
  account: null, contacts: [], estimatedAmount: null, allowedNextStages: ['following', 'bidding'], adminRollbackStages: [],
  createdAt: '2026-12-01T00:00:00+08:00',
  tenders: [{ id: 'tender_1', title: TENDER.title, isPrimary: true, archiveState: 'active', stage: 'following', paused: true, revision: 501 }],
};
const WRITE_ARCHIVED = {
  id: 'opp_1', opportunityId: 'opp_1', tenderId: 'tender_1', revision: 502, contentVersion: 1, attachmentsVersion: 1,
  archiveState: 'archived', archivedAt: '2026-12-24T20:00:00+08:00', archiveReason: 'manual_abandoned',
  stage: 'following', paused: false, status: 'following', allowedNextStages: ['won', 'lost'], adminRollbackStages: [],
  ownerId: 'user-1', ownerName: '张三', accountId: null, accountMatch: null, creditCodeMissing: false,
  title: TENDER.title, updatedAt: '2026-12-24T20:00:00+08:00',
};

function baseRoutes(transport: StubTransport, extra?: (request: TenderRadarTransportRequest) => Promise<TenderRadarTransportResponse<unknown>> | undefined | void) {
  transport.handler = async (request) => {
    const custom = extra?.(request);
    if (custom) return await custom;
    if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [TENDER], page: { hasMore: false } });
    if (request.path === '/v1/tenders/tender_1' && request.method === 'GET') return json({ ...TENDER, attachments: [], versions: [] });
    if (request.path === '/v1/tenders/tender_1/timeline') return json([]);
    if (request.path === '/v1/tenders/tender_1/similar') return json({ items: [], page: { hasMore: false, total: 0 } });
    if (request.path === '/v1/tenders/tender_1/document') return json({ tenderId: 'tender_1', pages: [] });
    if (request.path === '/v1/opportunities' && request.method === 'GET') return json({ items: [LIST_A], page: { hasMore: false } });
    if (request.path === '/v1/opportunities/opp_1' && request.method === 'GET') return json(DETAIL_ACTIVE);
    if (request.path === '/v1/opportunities/opp_1/timeline' && request.method === 'GET') return json([]);
    if (request.path === '/v1/usage' && request.method === 'GET') return json({ dailyAnalysis: { used: 1, limit: 10 } });
    if (request.path === '/v1/news') return json([]);
    if (request.path === '/v1/me') return json({ userId: 'user-1', tenantId: 't1', roles: ['sales'], displayName: '张三' });
    return json({ error: { code: 'NOT_FOUND', message: 'missing' } }, 404);
  };
}

function detailActions(): DetailActions {
  const noop = vi.fn();
  return {
    generate: noop, cancel: noop, export: noop, share: noop, claim: noop, status: noop, feedback: noop,
    saveNote: vi.fn(async () => undefined), deleteNote: vi.fn(async () => undefined),
    loadOriginal: vi.fn(async () => ({ tenderId: 'tender_1', pages: [] })),
    loadTimeline: vi.fn(async () => []),
    loadCases: vi.fn(async () => ({ items: [] })),
    readAttachment: vi.fn(async () => ({ name: 'x', bytes: new Uint8Array() })),
    openAttachment: vi.fn(async () => undefined), saveAttachment: vi.fn(async () => undefined),
    loadContact: vi.fn(async () => ({})), deleteContact: vi.fn(async () => undefined),
  };
}

beforeEach(() => { installMemoryStorage(); });
afterEach(() => { cleanup(); });

describe('IA 1 · 导航/默认页/我的跟进 (owner item 364)', () => {
  it('crm:true defaults to 招标公告; nav order 招标公告/我的跟进/客户; 我的跟进 always sends mine=1 + exact empty copy + 去招标公告; switching never pulled back', async () => {
    const f = createFixture();
    baseRoutes(f.transport, (request) => {
      if (request.path === '/v1/opportunities' && request.method === 'GET') return json({ items: [], page: { hasMore: false } });
      return undefined;
    });
    const view = f.renderSurface();
    const nav = await screen.findByTestId('crm-nav');
    const tabs = within(nav).getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent)).toEqual(['招标公告', '我的跟进', '客户']);
    expect(within(nav).getByRole('tab', { name: '招标公告' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('heading', { level: 1, name: '招标公告' })).toBeTruthy();
    expect(f.transport.filtered('GET', '/v1/opportunities')).toHaveLength(0);

    fireEvent.click(within(nav).getByRole('tab', { name: '我的跟进' }));
    await waitFor(() => expect(f.transport.filtered('GET', '/v1/opportunities').length).toBeGreaterThan(0));
    expect(f.transport.filtered('GET', '/v1/opportunities').at(-1)?.query).toEqual({ scope: 'active', limit: 20, mine: 1 });
    const empty = await screen.findByTestId('crm-opportunities-empty');
    expect(empty.textContent).toContain('还没有在跟的商机。在「招标公告」里认领一条，它会出现在这里。');
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByLabelText('仅我负责')).toBeNull();
    fireEvent.click(within(empty).getByRole('button', { name: '去招标公告' }));
    await waitFor(() => expect(within(nav).getByRole('tab', { name: '招标公告' }).getAttribute('aria-selected')).toBe('true'));
    // Switching away and back must stay where the user chose (never forced back to 我的跟进).
    fireEvent.click(within(nav).getByRole('tab', { name: '客户' }));
    await waitFor(() => expect(within(nav).getByRole('tab', { name: '客户' }).getAttribute('aria-selected')).toBe('true'));
    // account-changed resets to the default 招标公告, not 我的跟进.
    await act(async () => { f.emit('radar-cache-changed', { reason: 'account-changed' }); });
    await waitFor(() => expect(within(screen.getByTestId('crm-nav')).getByRole('tab', { name: '招标公告' }).getAttribute('aria-selected')).toBe('true'));
    view.unmount();

    const again = f.renderSurface();
    const nav2 = await screen.findByTestId('crm-nav');
    expect(within(nav2).getByRole('tab', { name: '招标公告' }).getAttribute('aria-selected')).toBe('true');
    again.unmount();
  });

  it('去「机会」文案：导航/我的跟进列表/客户关联跟进/详情错误都不再出现「机会」单字', async () => {
    const f = createFixture();
    baseRoutes(f.transport, (request) => {
      if (request.path === '/v1/opportunities' && request.method === 'GET') return json({ items: [{ ...LIST_A, title: '跟进中的项目' }], page: { hasMore: false } });
      return undefined;
    });
    f.renderSurface();
    const nav = await screen.findByTestId('crm-nav');
    fireEvent.click(within(nav).getByRole('tab', { name: '我的跟进' }));
    await screen.findByText('跟进中的项目');
    expect(screen.getByRole('heading', { level: 1, name: '我的跟进' })).toBeTruthy();
    expect(screen.getByLabelText('搜索跟进')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/机会/);
  });
});

describe('IA 2 · 公告 Tab 信息层级 + D4 列表布局', () => {
  it('announcement list uses 招标公告 semantics, formatted deadline (no raw ISO), and fixed compact table CSS', async () => {
    const f = createFixture();
    baseRoutes(f.transport);
    f.renderSurface();
    await screen.findByTestId('tender-row-tender_1');
    expect(screen.getByRole('heading', { level: 1, name: '招标公告' })).toBeTruthy();
    expect(screen.getByLabelText('搜索招标公告')).toBeTruthy();
    const table = document.querySelector('table.announcement-table') as HTMLTableElement;
    expect(table).toBeTruthy();
    expect(table.querySelector('thead')?.textContent).not.toContain('商机');
    expect(table.querySelector('thead')?.textContent).toContain('公告');
    const row = screen.getByTestId('tender-row-tender_1');
    // Timezone-independent: compute the expected local MM-DD HH:mm independently of the product helper.
    const d = new Date(TENDER.deadline);
    const pad2 = (n: number) => String(n).padStart(2, '0');
    const expectedLocal = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    expect(row.textContent).toContain(expectedLocal);
    expect(deadlineShort(TENDER.deadline)).toBe(expectedLocal);
    expect(deadlineShort(TENDER.deadline)).toMatch(/^\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(row.textContent).toContain(deadlineShort(TENDER.deadline));
    expect(row.textContent).not.toContain('T00:00:00');
    expect(row.textContent).not.toContain(TENDER.deadline);
    expect(table.querySelector('colgroup')).toBeTruthy();
    // Stage/follow is a secondary entry to 我的跟进 detail, not hidden in the title.
    const badge = screen.getByTestId('opportunity-badge-tender_1');
    expect(badge.textContent).toContain('跟进');
    expect(badge.textContent).toContain('已暂停');
    expect(badge.getAttribute('title')).toContain('我的跟进');
    // CSS contract: fixed table layout + nowrap on score/deadline/budget/follow cells.
    expect(radarCss).toMatch(/\.announcement-table\s*\{[^}]*table-layout:fixed/);
    expect(radarCss).toMatch(/\.announcement-table\s+td\s*\{[^}]*overflow-wrap:anywhere/);
    expect(radarCss).toMatch(/\.announcement-table\s+\.score-band\s*\{[^}]*white-space:nowrap/);
    expect(radarCss).toMatch(/\.announcement-table\s+\.deadline-col\s*\{[^}]*white-space:nowrap/);
    expect(radarCss).toMatch(/\.announcement-table\s+\.follow-col\s*\{[^}]*white-space:nowrap/);
    // Local manual/scope switches stay reachable.
    expect(screen.getByRole('button', { name: /手动添加/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: '团队' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '我的' })).toBeTruthy();
  });

  it('empty announcement copy is 招标公告 semantic (never 还没有商机)', () => {
    const { container } = render(<RadarList items={[]} filters={DEFAULT_FILTERS} setFilters={vi.fn()} loading={false} error={null} offline={false} onRefresh={vi.fn()} onOpen={vi.fn()} onManual={vi.fn()} />);
    expect(container.textContent).toContain('还没有招标公告');
    expect(container.textContent).not.toContain('还没有商机');
    expect(radarListSrc).toContain('搜索招标公告');
  });
});

describe('IA 3 · 详情首屏（公告详情）', () => {
  const activeItem = {
    ...TENDER, deadline: '2099-01-01', archivedAt: null, archiveReason: null, attachments: [], versions: [],
  } as unknown as Opportunity;

  it('defaults to 招标原文/公告要点 tab, tab order starts original, switching item keeps the chosen tab, no mini-list, prev/next navigation, header actions', () => {
    const actions = detailActions();
    const { rerender, container } = render(
      <RadarDetail item={activeItem} items={[activeItem]} notes={[]} analysis={null} progress={null} busy={false} error={null}
        onError={vi.fn()} onSelect={vi.fn()} actions={actions} localContactAvailable={false} bidSlot={<button type="button">导入到标书写作</button>}
      />,
    );
    const tabs = screen.getAllByRole('tab');
    expect(tabs[0]!.getAttribute('aria-label')).toBe('招标原文 / 公告要点');
    expect(tabs[0]!.getAttribute('aria-selected')).toBe('true');
    expect(tabs[0]!.textContent).toContain('招标原文');
    expect(tabs[0]!.textContent).toContain('公告要点');
    expect(actions.loadOriginal).toHaveBeenCalled();
    // No duplicated left mini-list; header has prev/next + actions (claim + import slot).
    expect(container.querySelector('.mini-list')).toBeNull();
    expect(screen.getByRole('button', { name: '上一条公告' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('button', { name: '下一条公告' }).hasAttribute('disabled')).toBe(true);
    const header = container.querySelector('.detail-header') as HTMLElement;
    expect(within(header).getByTestId('claim-toggle')).toBeTruthy();
    expect(within(header).getByRole('button', { name: '导入到标书写作' })).toBeTruthy();
    // Select 团队详评, switch to another announcement: stays on team (never force-reset to team or original).
    fireEvent.click(screen.getByRole('tab', { name: '团队详评' }));
    expect(screen.getByRole('tab', { name: '团队详评' }).getAttribute('aria-selected')).toBe('true');
    const second = { ...activeItem, id: 'tender_2', title: '第二条公告' } as unknown as Opportunity;
    rerender(
      <RadarDetail item={second} items={[activeItem, second]} notes={[]} analysis={null} progress={null} busy={false} error={null}
        onError={vi.fn()} onSelect={vi.fn()} actions={actions} localContactAvailable={false}
      />,
    );
    expect(screen.getByRole('tab', { name: '团队详评' }).getAttribute('aria-selected')).toBe('true');
    // Width/layout contract.
    expect(radarCss).toMatch(/\.detail-view\s*\{[^}]*max-width:1680px/);
    expect(radarCss).not.toMatch(/\.report-wrap\s*\{[^}]*max-width:1180px/);
    expect(radarCss).toMatch(/\.team-report\s*\{[^}]*max-width:760px/);
    expect(radarDetailSrc).not.toContain('className="mini-list"');
  });
});

describe('写路径 UI 缺陷 · D1/D3/D6/D7/D8', () => {
  it('D1: archive from 我的跟进 then open linked announcement in the same session shows archived readonly immediately (banner, disabled claim, non-result status disabled, 0 writes)', async () => {
    const f = createFixture();
    let archived = false;
    baseRoutes(f.transport, (request) => {
      if (request.path === '/v1/tenders' && request.method === 'GET') {
        return json({ items: [archived ? { ...TENDER, archiveState: 'archived', archiveReason: 'manual', archivedAt: '2026-12-24T20:00:00+08:00', revision: 502, attachments: [], versions: [] } : TENDER], page: { hasMore: false } });
      }
      if (request.path === '/v1/tenders/tender_1' && request.method === 'GET') {
        return json({ ...TENDER, ...(archived ? { archiveState: 'archived', archiveReason: 'manual', archivedAt: '2026-12-24T20:00:00+08:00', revision: 502, claim: { userId: 'user-1', userName: '张三', claimedAt: '2026-12-24T18:00:00+08:00' } } : {}), attachments: [], versions: [] });
      }
      if (request.path === '/v1/opportunities/opp_1/archive' && request.method === 'POST') {
        archived = true;
        return json(WRITE_ARCHIVED);
      }
      return undefined;
    });
    f.renderSurface();
    await screen.findByTestId('tender-row-tender_1');
    const nav = await screen.findByTestId('crm-nav');
    fireEvent.click(within(nav).getByRole('tab', { name: '我的跟进' }));
    const row = await screen.findByTestId('opportunity-row-opp_1');
    fireEvent.click(row);
    await screen.findByTestId('opp-header');
    fireEvent.click(screen.getByTestId('opp-archive-button'));
    const dialog = await screen.findByRole('dialog', { name: '放弃并归档' });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认归档' }));
    await waitFor(() => expect(f.transport.filtered('POST', '/v1/opportunities/opp_1/archive')).toHaveLength(1));
    await screen.findByTestId('opp-archive-banner');
    const writesBefore = f.transport.requests.filter((r) => r.method !== 'GET').length;
    // Open linked announcement from the same opportunity detail (no re-list, same session).
    fireEvent.click(screen.getByTestId('opp-tender-tender_1'));
    await screen.findByTestId('archive-banner');
    expect(screen.getByTestId('detail-archived-badge')).toBeTruthy();
    const claim = screen.getByTestId('claim-toggle') as HTMLButtonElement;
    expect(claim.disabled).toBe(true);
    expect(claim.textContent).toBe('已归档 · 不能取消认领');
    const select = screen.getByRole('combobox', { name: '商机状态' }) as HTMLSelectElement;
    expect([...select.options].find((o) => o.value === 'following')?.disabled).toBe(true);
    expect([...select.options].find((o) => o.value === 'new')?.disabled).toBe(true);
    expect([...select.options].find((o) => o.value === 'won')?.disabled).toBe(false);
    fireEvent.click(claim);
    fireEvent.change(select, { target: { value: 'following' } });
    expect(f.transport.requests.filter((r) => r.method !== 'GET')).toHaveLength(writesBefore);
  });

  it('D3: claim success immediately refreshes WhoFollows/timeline without reopening', async () => {
    const f = createFixture();
    let timelineCalls = 0;
    let claimed = false;
    baseRoutes(f.transport, (request) => {
      if (request.path === '/v1/tenders/tender_1/timeline') {
        timelineCalls += 1;
        return json(timelineCalls === 1
          ? [{ id: 'old', kind: 'released', occurredAt: '2026-12-24T10:00:00+08:00', title: '旧动作', actor: 'u0', actorName: '旧管理员', edited: false, visibility: 'team' }]
          : [
            { id: 'new', kind: 'claimed', occurredAt: '2026-12-24T20:00:00+08:00', title: '认领商机', actor: 'u1', actorName: '张三', edited: false, visibility: 'team' },
            { id: 'old', kind: 'released', occurredAt: '2026-12-24T10:00:00+08:00', title: '旧动作', actor: 'u0', actorName: '旧管理员', edited: false, visibility: 'team' },
          ]);
      }
      if (request.path === '/v1/tenders/tender_1/claim' && request.method === 'POST') {
        claimed = true;
        return json({ userId: 'u1', userName: '张三', claimedAt: '2026-12-24T20:00:00+08:00', revision: 502 });
      }
      if (request.path === '/v1/tenders/tender_1' && request.method === 'GET') {
        return json({ ...TENDER, ...(claimed ? { claim: { userId: 'u1', userName: '张三', claimedAt: '2026-12-24T20:00:00+08:00' }, followUp: { status: 'following', ownerUserId: 'u1', ownerName: '张三', updatedAt: '2026-12-24T20:00:00+08:00' } } : {}), attachments: [], versions: [] });
      }
      return undefined;
    });
    f.renderSurface();
    fireEvent.click(await screen.findByTestId('tender-row-tender_1'));
    await screen.findByTestId('who-follows');
    await waitFor(() => expect(timelineCalls).toBe(1));
    expect(screen.getByTestId('who-follows').textContent).toContain('旧管理员取消认领');
    fireEvent.click(screen.getByTestId('claim-toggle'));
    const dialog = await screen.findByRole('dialog', { name: '认领并跟进' });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认认领' }));
    await waitFor(() => expect(f.transport.filtered('POST', '/v1/tenders/tender_1/claim')).toHaveLength(1));
    await waitFor(() => expect(timelineCalls).toBe(2));
    await waitFor(() => expect(screen.getByTestId('who-follows').textContent).toContain('张三认领商机'));
    expect(screen.getByTestId('who-follows').textContent).toContain('张三');
  });

  it('D6: opportunity detail at lead/following explains result backfill instead of a blank card', async () => {
    const noopClient = {
      getOpportunity: vi.fn(async () => ({ ...DETAIL_ACTIVE, stage: 'lead', allowedNextStages: ['following'], tenders: [{ id: 'tender_1', title: TENDER.title, isPrimary: true, archiveState: 'active', stage: 'lead', paused: false, revision: 501 }] })),
      getOpportunityTimeline: vi.fn(async () => []),
    };
    render(<RadarOpportunityDetail client={noopClient as never} opportunityId="opp_1" onBack={vi.fn()} onOpenAccount={vi.fn()} onOpenTender={vi.fn()} onForbidden={vi.fn()} />);
    const result = await screen.findByTestId('opp-result');
    expect(result.querySelector('[data-testid="opp-result-empty"]')?.textContent).toContain('推进到已投标后可回填结果');
    expect(result.textContent).not.toMatch(/^\s*结果回填\s*$/);
  });

  it('D7: terminal stage (won/lost) disables legacy non-result status options, shows explicit hint, and sends 0 /status requests', async () => {
    const f = createFixture();
    let statusPosts = 0;
    const wonTender = { ...TENDER, stage: 'won', status: 'won', followUp: { status: 'won', updatedAt: '2026-12-24T20:00:00+08:00' } };
    baseRoutes(f.transport, (request) => {
      if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [wonTender], page: { hasMore: false } });
      if (request.path === '/v1/tenders/tender_1' && request.method === 'GET') {
        return json({ ...wonTender, attachments: [], versions: [] });
      }
      if (request.path === '/v1/tenders/tender_1/status' && request.method === 'POST') { statusPosts += 1; return json({ status: 'following' }); }
      return undefined;
    });
    const { container } = render(<RadarDetail
      item={{ ...TENDER, stage: 'won', followUp: { status: 'won', updatedAt: '2026-12-24T20:00:00+08:00' } } as unknown as Opportunity}
      items={[]} notes={[]} analysis={null} progress={null} busy={false} error={null}
      onError={vi.fn()} onSelect={vi.fn()} actions={detailActions()} localContactAvailable={false}
    />);
    const select = screen.getByRole('combobox', { name: '商机状态' }) as HTMLSelectElement;
    expect([...select.options].find((o) => o.value === 'new')?.disabled).toBe(true);
    expect([...select.options].find((o) => o.value === 'following')?.disabled).toBe(true);
    expect([...select.options].find((o) => o.value === 'paused')?.disabled).toBe(true);
    expect([...select.options].find((o) => o.value === 'lost')?.disabled).toBe(false);
    expect(screen.getByTestId('legacy-status-hint').textContent).toContain('终态不会通过旧状态接口降级，请联系管理员回退');
    fireEvent.change(select, { target: { value: 'following' } });
    expect(container.textContent).toContain('终态不会通过旧状态接口降级');
    cleanup();
    // Surface path: programmatic write to following must be blocked locally with 0 /status requests.
    f.renderSurface();
    fireEvent.click(await screen.findByTestId('tender-row-tender_1'));
    const surfaceSelect = await screen.findByRole('combobox', { name: '商机状态' });
    fireEvent.change(surfaceSelect, { target: { value: 'following' } });
    await new Promise((r) => setTimeout(r, 40));
    expect(statusPosts).toBe(0);
    expect(screen.queryByRole('dialog', { name: '更新跟进状态' })).toBeNull();
  });

  it('D8: archived result modal title follows target (未中标结果 → 回填未中标结果; 中标 → 回填中标结果) in both P2 and P1 copy', async () => {
    const noopClient = {
      getOpportunity: vi.fn(async () => ({ ...DETAIL_ACTIVE, archiveState: 'archived', archivedAt: '2026-12-24T20:00:00+08:00', archiveReason: 'manual_abandoned', allowedNextStages: ['won', 'lost'], adminRollbackStages: [], ownerId: 'u1', ownerName: '张三' })),
      getOpportunityTimeline: vi.fn(async () => []),
    };
    render(<RadarOpportunityDetail client={noopClient as never} opportunityId="opp_1" onBack={vi.fn()} onOpenAccount={vi.fn()} onOpenTender={vi.fn()} onForbidden={vi.fn()} />);
    await screen.findByTestId('opp-result-lost');
    fireEvent.click(screen.getByTestId('opp-result-lost'));
    const lostDialog = await screen.findByRole('dialog', { name: '回填未中标结果' });
    expect(lostDialog.textContent).toContain('把结果回填为「未中标」');
    fireEvent.click(within(lostDialog).getByRole('button', { name: '取消' }));
    fireEvent.click(screen.getByTestId('opp-result-won'));
    await screen.findByRole('dialog', { name: '回填中标结果' });
    expect(writeConfirmCopy('status', { item: { archiveState: 'archived' }, status: 'lost' }).title).toBe('回填未中标结果');
    expect(writeConfirmCopy('status', { item: { archiveState: 'archived' }, status: 'won' }).title).toBe('回填中标结果');
  });
});

describe('UI 缺陷 · D9/#8/#9/#18 CSS 契约', () => {
  it('D9 accounts empty hint avoids single-char orphan (ballanced width)', () => {
    expect(radarCss).toMatch(/\.crm-accounts\s+\.empty-hint\s*\{[^}]*text-wrap:balance/);
    expect(radarCss).toMatch(/\.crm-accounts\s+\.empty-hint\s*\{[^}]*max-width:52ch/);
  });

  it('#8 bottom fixed action bar reserves enough clearance for content', () => {
    expect(radarCss).not.toMatch(/@container \(max-width:1060px\)/);
    const block = radarCss.slice(radarCss.indexOf('@container (max-width:960px)')).split('\n}')[0]!;
    const clearance = /\.tender-radar \.report-wrap\s*\{\s*padding-bottom:calc\(var\(--fab-clearance\) \+ (\d+)px\)/.exec(block);
    expect(clearance).not.toBeNull();
    expect(Number(clearance![1])).toBeGreaterThanOrEqual(150);
  });

  it('#9 filter drawer is viewport-bounded and scrolls internally with fixed footer actions', () => {
    expect(radarCss).toMatch(/\.filter-drawer\s*\{[^}]*position:fixed/);
    expect(radarCss).toMatch(/\.filter-drawer\s*\{[^}]*max-height:calc\(100vh - 112px\)/);
    expect(radarCss).toMatch(/\.filter-drawer-body\s*\{[^}]*overflow:auto/);
    expect(radarCss).toMatch(/\.filter-drawer-actions\s*\{[^}]*flex:0 0 auto/);
    const { render: r } = { render };
    r(
      <RadarList items={[]} filters={DEFAULT_FILTERS} setFilters={vi.fn()} loading={false} error={null} offline={false}
        onRefresh={vi.fn()} onOpen={vi.fn()} onManual={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^筛选/ }));
    const drawer = screen.getByTestId('radar-filter-drawer');
    expect(drawer.querySelector('.filter-drawer-body')).toBeTruthy();
    expect(drawer.querySelector('.filter-drawer-actions')?.textContent).toContain('完成');
  });

  it('#18 ticker items truncate readably and view-all does not get squeezed', () => {
    expect(radarCss).toMatch(/\.ticker-title\s*\{[^}]*text-overflow:ellipsis/);
    expect(radarCss).toMatch(/\.ticker-all\s*\{[^}]*flex:0 0 auto/);
  });
});

describe('布局几何回归 · Playwright 1280×820 / 1920×1080（D4/D9/#8/#9/#18）', () => {
  let browser: Browser;
  beforeAll(async () => { browser = await chromium.launch({ headless: true }); }, 60_000);
  afterAll(async () => { await browser?.close(); }, 60_000);

  const wrapHtml = (inner: string, extraCss = '') => `<!doctype html><html><head><meta charset="utf-8"><style>${cssVariables(sparkiiLight)}</style><style>${feedbackCss}</style><style>${radarCss}</style><style>html,body{margin:0;height:100%}${extraCss}</style></head><body>${inner}</body></html>`;

  async function withPage(width: number, height: number, html: string, fn: (page: import('@playwright/test').Page) => Promise<void>) {
    const context = await browser.newContext({ viewport: { width, height } });
    const page = await context.newPage();
    try {
      await page.setContent(html, { waitUntil: 'load' });
      await fn(page);
    } finally {
      await context.close();
    }
  }

  const activeItem = { ...TENDER, deadline: '2099-01-01', archivedAt: null, archiveReason: null, attachments: [], versions: [], score: { total: 86, band: 'strong', dimensions: [], reasons: [] } } as unknown as Opportunity;

  it('公告详情：1920/1280 标题→事实条紧凑 ≤24px、去 mini-list、1920 主区 ≥1250、1280 无横向溢出', async () => {
    const markup = renderToStaticMarkup(
      <main className="tender-radar"><div className="radar-workspace"><div className="radar-content">
        <RadarDetail item={activeItem} items={[activeItem]} notes={[]} analysis={null} progress={null} busy={false} error={null}
          onError={vi.fn()} onSelect={vi.fn()} actions={detailActions()} localContactAvailable={false} bidSlot={<button type="button" className="btn">导入到标书写作</button>} />
      </div></div></main>,
    );
    for (const [width, height] of [[1920, 1080], [1280, 820]] as const) {
      await withPage(width, height, wrapHtml(markup), async (page) => {
        const m = await page.evaluate(() => {
          const box = (sel: string) => {
            const el = document.querySelector(sel);
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { top: r.top, bottom: r.bottom, width: r.width, height: r.height };
          };
          const content = document.querySelector('.radar-content') as HTMLElement | null;
          return {
            header: box('.detail-header'), fact: box('[data-testid="fact-strip"]'), detail: box('.detail-view'),
            reportWrap: box('.report-wrap'), miniList: document.querySelector('.mini-list'),
            scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth,
            contentOverflow: content ? content.scrollWidth - content.clientWidth : 0,
          };
        });
        expect(m.miniList).toBeNull();
        expect(m.header).not.toBeNull();
        expect(m.fact).not.toBeNull();
        const gap = m.fact!.top - m.header!.bottom;
        expect(gap).toBeGreaterThanOrEqual(0);
        expect(gap).toBeLessThanOrEqual(24);
        expect(m.scrollWidth).toBeLessThanOrEqual(m.innerWidth + 1);
        expect(m.contentOverflow).toBeLessThanOrEqual(1);
        if (width === 1920) {
          expect(m.detail!.width).toBeGreaterThanOrEqual(1250);
          expect(m.reportWrap!.width).toBeGreaterThan(1250);
        }
      });
    }
  });

  it('#8 A6 1280×820（内容容器≈1040）与 1920×1080：next-card 不在覆盖流，正文卡片不与它重叠，操作按钮首屏可见可点', async () => {
    const markup = renderToStaticMarkup(
      <main className="tender-radar"><div className="radar-workspace"><div className="radar-content">
        <RadarDetail item={activeItem} items={[activeItem]} notes={[]} analysis={null} progress={null} busy={false} error={null}
          onError={vi.fn()} onSelect={vi.fn()} actions={detailActions()} localContactAvailable={false} />
      </div></div></main>,
    );
    for (const setup of [{ width: 1280, height: 820, radarWidth: 1040 }, { width: 1920, height: 1080, radarWidth: 1920 }]) {
      await withPage(setup.width, setup.height, wrapHtml(markup, `.tender-radar{width:${setup.radarWidth}px;height:${setup.height}px}`), async (page) => {
        const m = await page.evaluate(() => {
          const rectOf = (el: Element) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
          const next = document.querySelector('.next-card') as HTMLElement;
          const pane = document.querySelector('.report-pane') as HTMLElement;
          const cards = [...document.querySelectorAll('.decision-main > section')].map(rectOf);
          const nextRect = rectOf(next);
          const paneRect = rectOf(pane);
          const overlaps = (a: typeof nextRect, b: typeof nextRect) => a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5;
          const gen = document.querySelector('[data-testid="generate-detail"]') as HTMLButtonElement | null;
          const gr = gen?.getBoundingClientRect();
          const hit = gr ? document.elementFromPoint(gr.left + gr.width / 2, gr.top + gr.height / 2) : null;
          return {
            position: getComputedStyle(next).position,
            nextRect, paneRect, overlaps: cards.filter((card) => overlaps(card, nextRect)).length,
            cardCount: cards.filter((card) => card.width > 0 && card.height > 0).length,
            visibleNext: nextRect.top < window.innerHeight && nextRect.bottom > 0 && nextRect.width > 0,
            genVisible: Boolean(gr && gr.width > 0 && gr.height > 0 && gr.top >= 0 && gr.bottom <= window.innerHeight),
            genHit: Boolean(gen && hit && (hit === gen || gen.contains(hit))),
            scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth,
          };
        });
        expect(m.position).not.toBe('fixed');
        expect(m.cardCount).toBeGreaterThan(0);
        expect(m.overlaps).toBe(0);
        expect(m.visibleNext).toBe(true);
        expect(m.genVisible).toBe(true);
        expect(m.genHit).toBe(true);
        expect(m.scrollWidth).toBeLessThanOrEqual(m.innerWidth + 1);
      });
    }
  });

  it('#8 窄容器（800px）仍使用底部常驻条并预留足够内容底部留白', async () => {
    const markup = renderToStaticMarkup(
      <main className="tender-radar"><div className="radar-workspace"><div className="radar-content">
        <RadarDetail item={activeItem} items={[activeItem]} notes={[]} analysis={null} progress={null} busy={false} error={null}
          onError={vi.fn()} onSelect={vi.fn()} actions={detailActions()} localContactAvailable={false} />
      </div></div></main>,
    );
    await withPage(1280, 820, wrapHtml(markup, '.tender-radar{width:800px;height:820px}'), async (page) => {
      const m = await page.evaluate(() => {
        const next = document.querySelector('.next-card') as HTMLElement;
        const wrap = document.querySelector('.report-wrap') as HTMLElement;
        const r = next.getBoundingClientRect();
        return {
          position: getComputedStyle(next).position,
          nextHeight: r.height,
          nextBottom: window.innerHeight - r.bottom,
          paddingBottom: parseFloat(getComputedStyle(wrap).paddingBottom),
        };
      });
      expect(m.position).toBe('fixed');
      expect(m.nextBottom).toBeCloseTo(28, 0);
      expect(m.paddingBottom).toBeGreaterThanOrEqual(m.nextHeight + 28);
    });
  });

  it('D4 公告列表 1280×820：截止本地化单行、评分不竖排、无横向滚动/裁切', async () => {
    const markup = renderToStaticMarkup(
      <main className="tender-radar"><div className="radar-workspace"><div className="radar-content">
        <RadarList items={[activeItem]} filters={DEFAULT_FILTERS} setFilters={vi.fn()} loading={false} error={null} offline={false}
          onRefresh={vi.fn()} onOpen={vi.fn()} onManual={vi.fn()} crmEnabled onOpenOpportunity={vi.fn()}
          imported={{ tender_1: { sessionId: 's1', projectName: '某项目', status: 'setup' } }} />
      </div></div></main>,
    );
    await withPage(1280, 820, wrapHtml(markup), async (page) => {
      const m = await page.evaluate(() => {
        const row = document.querySelector('tr[data-testid^="tender-row-"]') as HTMLElement;
        const score = row.querySelector('.score-band') as HTMLElement;
        const deadline = row.querySelector('.deadline-col') as HTMLElement;
        const deadlineText = deadline.querySelector('span') as HTMLElement;
        const followTd = row.querySelector('td.follow-col') as HTMLElement;
        const badge = followTd.querySelector('[data-testid^="opportunity-badge-"]') as HTMLElement;
        const actionsTd = row.querySelector('td.row-actions') as HTMLElement;
        const importedBtn = actionsTd.querySelector('[data-testid^="row-imported-"]') as HTMLElement;
        const arrowBtn = actionsTd.querySelector('.icon-btn') as HTMLElement;
        const scroll = document.querySelector('.table-scroll') as HTMLElement;
        const cellLines = (el: HTMLElement) => el.getClientRects().length;
        const rect = (el: HTMLElement) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width, height: r.height }; };
        return {
          rowHeight: row.getBoundingClientRect().height,
          scoreHeight: score.getBoundingClientRect().height,
          scoreRects: cellLines(score),
          deadlineRects: cellLines(deadlineText),
          deadlineOverflow: deadline.scrollWidth - deadline.clientWidth,
          tableOverflow: scroll.scrollWidth - scroll.clientWidth,
          followRect: rect(followTd), badgeRect: rect(badge), followOverflow: followTd.scrollWidth - followTd.clientWidth,
          actionsRect: rect(actionsTd), importedRect: rect(importedBtn), arrowRect: rect(arrowBtn), actionsOverflow: actionsTd.scrollWidth - actionsTd.clientWidth,
        };
      });
      expect(m.rowHeight).toBeLessThan(80);
      expect(m.scoreHeight).toBeLessThan(32);
      expect(m.deadlineRects).toBe(1);
      expect(m.deadlineOverflow).toBeLessThanOrEqual(1);
      expect(m.tableOverflow).toBeLessThanOrEqual(1);
      // B1: following+paused badge fully inside its cell.
      expect(m.badgeRect.width).toBeGreaterThan(80);
      expect(m.badgeRect.left).toBeGreaterThanOrEqual(m.followRect.left - 0.5);
      expect(m.badgeRect.right).toBeLessThanOrEqual(m.followRect.right + 0.5);
      expect(m.followOverflow).toBeLessThanOrEqual(1);
      // B2: imported button + arrow are fully visible/clickable inside the actions cell.
      expect(m.importedRect.width).toBeGreaterThan(90);
      expect(m.importedRect.left).toBeGreaterThanOrEqual(m.actionsRect.left - 0.5);
      expect(m.importedRect.right).toBeLessThanOrEqual(m.actionsRect.right + 0.5);
      expect(m.arrowRect.width).toBeGreaterThan(0);
      expect(m.arrowRect.left).toBeGreaterThanOrEqual(m.actionsRect.left - 0.5);
      expect(m.arrowRect.right).toBeLessThanOrEqual(m.actionsRect.right + 0.5);
      expect(m.actionsOverflow).toBeLessThanOrEqual(1);
    });
  });

  it('#9 筛选抽屉 1280×600：高度约束在视口内、内部可滚、完成按钮始终可见', async () => {
    const field = '<label class="filter-field">筛选字段<input /></label>';
    const drawerHtml = `<div class="radar-list-view"><div class="list-card"><div class="filter-drawer" data-testid="radar-filter-drawer">
      <div class="filter-drawer-head"><b>筛选</b><button class="icon-btn">×</button></div>
      <div class="filter-drawer-body">${field.repeat(12)}</div>
      <div class="filter-drawer-actions"><button class="btn small">重置</button><button class="btn primary small">完成</button></div>
    </div></div></div>`;
    await withPage(1280, 600, wrapHtml(`<main class="tender-radar"><div class="radar-workspace"><div class="radar-content">${drawerHtml}</div></div></main>`), async (page) => {
      const m = await page.evaluate(() => {
        const drawer = document.querySelector('[data-testid="radar-filter-drawer"]') as HTMLElement;
        const body = drawer.querySelector('.filter-drawer-body') as HTMLElement;
        const done = [...drawer.querySelectorAll('button')].find((b) => b.textContent === '完成') as HTMLElement;
        const dr = drawer.getBoundingClientRect();
        const br = done.getBoundingClientRect();
        return {
          top: dr.top, bottom: dr.bottom, height: dr.height, innerHeight: window.innerHeight,
          bodyOverflow: getComputedStyle(body).overflow,
          bodyScroll: body.scrollHeight, bodyClient: body.clientHeight,
          doneTop: br.top, doneBottom: br.bottom,
        };
      });
      expect(m.top).toBeGreaterThanOrEqual(0);
      expect(m.bottom).toBeLessThanOrEqual(m.innerHeight);
      expect(m.bodyOverflow).toBe('auto');
      expect(m.bodyScroll).toBeGreaterThan(m.bodyClient);
      expect(m.doneTop).toBeGreaterThanOrEqual(m.top);
      expect(m.doneBottom).toBeLessThanOrEqual(m.innerHeight);
    });
  });

  it('D9 客户空态 1280×820 不出现单字孤行', async () => {
    const html = '<main class="tender-radar"><div class="radar-workspace"><div class="radar-content"><div class="crm-accounts"><div class="empty-state"><h3>还没有客户</h3><p class="empty-hint">客户由平台按公告采购人归并生成；疑似重复由管理员确认。</p></div></div></div></div></main>';
    await withPage(1280, 820, wrapHtml(html), async (page) => {
      const m = await page.evaluate(() => {
        const p = document.querySelector('.empty-hint') as HTMLElement;
        const text = p.firstChild as Text;
        const range = document.createRange();
        range.selectNodeContents(text);
        const rects = [...range.getClientRects()];
        return { lines: rects.length, lastWidth: rects.at(-1)?.width ?? 0 };
      });
      expect(m.lines).toBeGreaterThanOrEqual(1);
      expect(m.lastWidth).toBeGreaterThan(30);
    });
  });
  it('#18 ticker 1280：标题截断省略、查看全部不被挤压、条内不溢出', async () => {
    const news = [1, 2, 3].map((index) => ({
      id: `news-${index}`, category: '政策',
      title: `某市智慧园区智能化系统集成项目招标公告逐步推进产业升级与供应链协同发展第${index}批`,
      summary: '', url: 'https://example.invalid', publishedAt: '2026-12-20T00:00:00+08:00', source: '来源',
    }));
    const markup = renderToStaticMarkup(
      <main className="tender-radar"><Ticker news={news as never} onOpen={vi.fn()} onOpenAll={vi.fn()} unreadCount={20} status={{ text: '已同步', tone: 'ok' }} /></main>,
    );
    await withPage(1280, 820, wrapHtml(markup), async (page) => {
      const m = await page.evaluate(() => {
        const ticker = document.querySelector('.ticker') as HTMLElement;
        const all = document.querySelector('[data-testid="ticker-view-all"]') as HTMLElement;
        const viewport = document.querySelector('.ticker-viewport') as HTMLElement;
        const title = document.querySelector('.ticker-title') as HTMLElement;
        const tr = ticker.getBoundingClientRect();
        const ar = all.getBoundingClientRect();
        const vr = viewport.getBoundingClientRect();
        const titr = title.getBoundingClientRect();
        return {
          tickerLeft: tr.left, tickerRight: tr.right, tickerWidth: tr.width, tickerScroll: ticker.scrollWidth, tickerClient: ticker.clientWidth,
          allLeft: ar.left, allRight: ar.right, allWidth: ar.width, viewportWidth: vr.width,
          titleWidth: titr.width, titleScroll: title.scrollWidth, titleClient: title.clientWidth,
        };
      });
      expect(m.tickerWidth).toBeLessThanOrEqual(1281);
      expect(m.tickerScroll).toBeLessThanOrEqual(m.tickerClient + 1);
      expect(m.allRight).toBeLessThanOrEqual(m.tickerRight + 0.5);
      expect(m.allLeft).toBeGreaterThanOrEqual(m.tickerLeft);
      expect(m.allWidth).toBeGreaterThan(40);
      expect(m.viewportWidth).toBeGreaterThan(200);
      expect(m.titleWidth).toBeLessThanOrEqual(420.5);
      expect(m.titleScroll).toBeGreaterThan(m.titleClient);
    });
  });

});

describe('评审 BLOCK 补丁 · B3/B4/B6 + 非阻塞建议', () => {
  it('B3: stale loadOriginal response after switching announcement never overwrites the new document/loading', async () => {
    let resolveA!: (value: unknown) => void;
    let resolveB!: (value: unknown) => void;
    const actions = detailActions();
    actions.loadOriginal = vi.fn((target: Opportunity) => new Promise((resolve) => {
      if (target.id === 'tender_a') resolveA = resolve;
      else resolveB = resolve;
    })) as unknown as DetailActions['loadOriginal'];
    const itemA = { ...TENDER, id: 'tender_a', title: '公告 A', deadline: '2099-01-01', archivedAt: null, archiveReason: null, attachments: [], versions: [] } as unknown as Opportunity;
    const itemB = { ...TENDER, id: 'tender_b', title: '公告 B', deadline: '2099-01-01', archivedAt: null, archiveReason: null, attachments: [], versions: [] } as unknown as Opportunity;
    const view = render(<RadarDetail item={itemA} items={[itemA, itemB]} notes={[]} analysis={null} progress={null} busy={false} error={null}
      onError={vi.fn()} onSelect={vi.fn()} actions={actions} localContactAvailable={false} />);
    await waitFor(() => expect(resolveA).toBeTruthy());
    view.rerender(<RadarDetail item={itemB} items={[itemA, itemB]} notes={[]} analysis={null} progress={null} busy={false} error={null}
      onError={vi.fn()} onSelect={vi.fn()} actions={actions} localContactAvailable={false} />);
    await waitFor(() => expect(resolveB).toBeTruthy());
    // Old A response lands after switching to B: must be ignored, B keeps loading.
    await act(async () => { resolveA({ tenderId: 'tender_a', pages: [{ page: 1, text: 'A 原文内容' }] }); await Promise.resolve(); });
    expect(screen.getByText('正在读取招标原文…')).toBeTruthy();
    expect(screen.queryByText('A 原文内容')).toBeNull();
    expect(screen.queryByTestId('original-unavailable')).toBeNull();
    expect(screen.queryByTestId('original-empty')).toBeNull();
    // B response renders the B document.
    await act(async () => { resolveB({ tenderId: 'tender_b', pages: [{ page: 1, text: 'B 原文内容' }] }); await Promise.resolve(); });
    await screen.findByText('B 原文内容');
    expect(screen.queryByText('A 原文内容')).toBeNull();
    expect(screen.queryByTestId('original-unavailable')).toBeNull();
  });

  it('B4: multi-tender write-back preserves every tender id/title, updates primary title and shared fields', () => {
    const primary = { ...TENDER, id: 'tender_1', title: '主公告旧标题', archiveState: 'active' } as never;
    const secondary = { ...TENDER, id: 'tender_2', title: '补充公告标题', archiveState: 'active' } as never;
    const result = { ...WRITE_ARCHIVED, tenderId: 'tender_1', title: '主公告新标题', archiveState: 'archived', archiveReason: 'manual_abandoned', stage: 'won', paused: false, status: 'won', ownerId: 'u2', ownerName: '李四' } as never;
    const nextPrimary = applyOpportunityWriteToTender(primary, result);
    const nextSecondary = applyOpportunityWriteToTender(secondary, result);
    expect(nextPrimary.id).toBe('tender_1');
    expect(nextPrimary.title).toBe('主公告新标题');
    expect(nextSecondary.id).toBe('tender_2');
    expect(nextSecondary.title).toBe('补充公告标题');
    for (const row of [nextPrimary, nextSecondary]) {
      expect(row.archiveState).toBe('archived');
      expect(row.stage).toBe('won');
      expect(row.claim?.userId).toBe('u2');
      expect(row.claim?.userName).toBe('李四');
      expect(ownerDisplay(row as unknown as Opportunity).value).toBe('李四');
    }
  });

  it('B6: opportunity import failure renders only the single BidImportSlot card (no duplicate opp-bid-error)', async () => {
    const failure = { family: 'F5' as const, channel: 'card' as const, message: '平台拒绝了这个商机的导入', detail: '项目没有建成', code: 'TARGET_DENIED', retryable: false };
    const importOnce = vi.fn(async () => ({ ok: false as const, code: 'TARGET_DENIED', failure }));
    const importer = {
      importOnce, sessionFor: () => undefined, openImported: async () => false, busy: () => false,
      recheck: async () => null, probe: async () => null, probeMany: async () => new Map(), clearCache: () => undefined,
    } as unknown as BidImporter;
    const client = {
      getOpportunity: vi.fn(async () => DETAIL_ACTIVE),
      getOpportunityTimeline: vi.fn(async () => []),
    } as never;
    render(<RadarOpportunityDetail client={client} opportunityId="opp_1" bidImporter={importer} bidAvailable onBack={vi.fn()} onOpenAccount={vi.fn()} onOpenTender={vi.fn()} onForbidden={vi.fn()} />);
    await screen.findByTestId('opp-header');
    await waitFor(() => expect((screen.getByTestId('bid-import-start') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('bid-import-start'));
    const card = await screen.findByTestId('bid-import-card');
    expect(card.textContent).toContain('平台拒绝了这个商机的导入');
    expect(importOnce).toHaveBeenCalledTimes(1);
    expect(screen.getAllByTestId('bid-import-card')).toHaveLength(1);
    expect(screen.queryByTestId('opp-bid-error')).toBeNull();
  });

  it('D6 terminal: won/lost result empty copy no longer says 推进到已投标', async () => {
    const client = {
      getOpportunity: vi.fn(async () => ({ ...DETAIL_ACTIVE, stage: 'won', status: 'won', allowedNextStages: [], tenders: [{ ...DETAIL_ACTIVE.tenders[0]!, stage: 'won', paused: false }] })),
      getOpportunityTimeline: vi.fn(async () => []),
    } as never;
    render(<RadarOpportunityDetail client={client} opportunityId="opp_1" onBack={vi.fn()} onOpenAccount={vi.fn()} onOpenTender={vi.fn()} onForbidden={vi.fn()} />);
    const empty = await screen.findByTestId('opp-result-empty');
    expect(empty.textContent).toContain('结果已回填（如需更正请联系管理员）');
    expect(empty.textContent).not.toContain('推进到已投标');
  });

  it('D7 legacyStatusValue trusts authoritative stage over stale followUp.status', () => {
    const item = { ...TENDER, id: 'tender_stage_won', stage: 'won', paused: false, followUp: { status: 'lost', updatedAt: '2026-12-24T20:00:00+08:00' } } as unknown as Opportunity;
    render(<RadarDetail item={item} items={[item]} notes={[]} analysis={null} progress={null} busy={false} error={null}
      onError={vi.fn()} onSelect={vi.fn()} actions={detailActions()} localContactAvailable={false} />);
    const select = screen.getByRole('combobox', { name: '商机状态' }) as HTMLSelectElement;
    expect(select.value).toBe('won');
    expect(screen.getByTestId('legacy-status-hint').textContent).toContain('终态不会通过旧状态接口降级');
  });


});

describe('D3 残留 · active claim 优先于 legacy followUp owner', () => {
  it('active claim wins over stale followUp.ownerName; applyClaimOwner syncs followUp; release clears owner; no-claim fallback kept', () => {
    const stale = { ...TENDER, followUp: { status: 'lost', ownerUserId: 'u0', ownerName: '旧管理员', updatedAt: '2026-12-24T10:00:00+08:00' } } as unknown as Opportunity;
    expect(ownerDisplay(stale).value).toBe('旧管理员');
    const withClaim = { ...stale, claim: { userId: 'u1', userName: '当前用户', claimedAt: '2026-12-24T20:00:00+08:00' } } as unknown as Opportunity;
    expect(ownerDisplay(withClaim)).toMatchObject({ value: '当前用户' });
    expect(followersOf(withClaim, []).find((row) => row.key === 'claim')?.value).toBe('当前用户');
    expect(ownerDisplay({ ...withClaim, archiveState: 'archived' } as unknown as Opportunity).value).toBe('当前用户');

    const claimResult = { userId: 'u1', userName: '当前用户', claimedAt: '2026-12-24T20:00:00+08:00', revision: 502, contentVersion: 1, attachmentsVersion: 1, archiveState: 'active', archivedAt: null, archiveReason: null } as never;
    const synced = applyClaimOwner(stale as never, claimResult) as unknown as Opportunity;
    expect((synced as unknown as { followUp?: { ownerName?: string; ownerUserId?: string } }).followUp).toMatchObject({ ownerName: '当前用户', ownerUserId: 'u1' });
    expect(ownerDisplay(synced).value).toBe('当前用户');

    const released = clearReleasedOwner(synced as never) as unknown as Opportunity;
    expect((released as unknown as { followUp?: { ownerName?: string; ownerUserId?: string } }).followUp?.ownerName).toBeUndefined();
    expect(ownerDisplay(released).value).toBe('未认领');

    // No active claim: legacy followUp fallback (and missing-name handling) unchanged.
    const legacy = { ...TENDER, followUp: { status: 'following', ownerUserId: 'u0', ownerName: '旧管理员', updatedAt: '2026-12-24T10:00:00+08:00' } } as unknown as Opportunity;
    expect(ownerDisplay(legacy).value).toBe('旧管理员');
    const onlyId = { ...TENDER, followUp: { status: 'following', ownerUserId: 'user-1234567890abcdef', updatedAt: '2026-12-24T10:00:00+08:00' } } as unknown as Opportunity;
    expect(ownerDisplay(onlyId).value).toBe('某成员');
  });

  it('surface claim → release → reclaim keeps 认领人 consistent despite stale legacy followUp.ownerName', async () => {
    const f = createFixture();
    const staleFollowUp = { status: 'lost', ownerUserId: 'u0', ownerName: '旧管理员', updatedAt: '2026-12-24T10:00:00+08:00' };
    const baseline = { ...TENDER, claim: undefined, stage: 'lead', paused: false, followUp: staleFollowUp };
    let claimCalls = 0;
    let releaseCalls = 0;
    baseRoutes(f.transport, (request) => {
      if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [baseline], page: { hasMore: false } });
      if (request.path === '/v1/tenders/tender_1' && request.method === 'GET') {
        // Platform keeps legacy followUp stale even after claim/release (reproducible residue).
        return json({ ...baseline, attachments: [], versions: [] });
      }
      if (request.path === '/v1/tenders/tender_1/claim' && request.method === 'POST') {
        claimCalls += 1;
        return json({ userId: 'u1', userName: '张三', claimedAt: '2026-12-24T20:00:00+08:00', revision: 500 + claimCalls });
      }
      if (request.path === '/v1/tenders/tender_1/claim' && request.method === 'DELETE') {
        releaseCalls += 1;
        return json({ released: true, revision: 510 + releaseCalls });
      }
      return undefined;
    });
    f.renderSurface();
    fireEvent.click(await screen.findByTestId('tender-row-tender_1'));
    await screen.findByTestId('who-follows');
    const claimRow = () => document.querySelector('[data-who="claim"]') as HTMLElement;
    expect(claimRow().textContent).toContain('旧管理员');

    fireEvent.click(screen.getByTestId('claim-toggle'));
    let dialog = await screen.findByRole('dialog', { name: '认领并跟进' });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认认领' }));
    await waitFor(() => expect(f.transport.filtered('POST', '/v1/tenders/tender_1/claim')).toHaveLength(1));
    await waitFor(() => expect(claimRow().textContent).toContain('张三'));
    expect(claimRow().textContent).not.toContain('旧管理员');

    fireEvent.click(screen.getByTestId('claim-toggle'));
    dialog = await screen.findByRole('dialog', { name: '取消认领' });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认取消' }));
    await waitFor(() => expect(f.transport.filtered('DELETE', '/v1/tenders/tender_1/claim')).toHaveLength(1));
    await waitFor(() => expect(claimRow().textContent).toContain('未认领'));
    expect(claimRow().textContent).not.toContain('旧管理员');
    expect(claimRow().textContent).not.toContain('张三');

    fireEvent.click(screen.getByTestId('claim-toggle'));
    dialog = await screen.findByRole('dialog', { name: '认领并跟进' });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认认领' }));
    await waitFor(() => expect(f.transport.filtered('POST', '/v1/tenders/tender_1/claim')).toHaveLength(2));
    await waitFor(() => expect(claimRow().textContent).toContain('张三'));
    expect(claimRow().textContent).not.toContain('旧管理员');
  });
});
