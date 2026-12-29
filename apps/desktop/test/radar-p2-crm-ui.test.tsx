import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TenderRadarTransport, TenderRadarTransportRequest, TenderRadarTransportResponse } from '../../../packages/connectors/src/tender-radar/index.js';
import TenderRadarSurface from '../agents/tender-radar/surface/index.js';
import { ApprovalInboxProvider } from '../src/trust/ApprovalInbox.js';
import { RadarApi, TenderRadarError } from '../agents/tender-radar/surface/api-client.js';
import { RadarOpportunityDetail } from '../agents/tender-radar/surface/components/radar-opportunity-detail.js';
import { RadarAccounts } from '../agents/tender-radar/surface/components/radar-accounts.js';
import { PersonalStore } from '../agents/tender-radar/surface/personal-store.js';
import { applyWriteLifecycle } from '../agents/tender-radar/surface/conflict.js';
import { applyContactWriteLocal, buildOpportunityTimeline } from '../agents/tender-radar/surface/model.js';
import type { AgentSurfaceProps } from '../src/surface/contract.js';
import type { RadarCapabilitySnapshotLike } from '../agents/tender-radar/surface/capability-gates.js';
import { installMemoryStorage } from './fixtures/memory-storage.js';
import type { Contact, Tender, TenderRadarClient, TenderTimelineItem } from '@sparkii/connectors';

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

function createFixture(options: { capability?: RadarCapabilitySnapshotLike; localAction?: (action: string, args?: Record<string, unknown>) => unknown | Promise<unknown> } = {}) {
  const transport = new StubTransport();
  const listeners: Record<string, Set<(payload: unknown) => void>> = {};
  const localAction = vi.fn(async (_service: string, action: string, args?: Record<string, unknown>) => {
    if (options.localAction) {
      const custom = await options.localAction(action, args);
      if (custom !== undefined) return custom;
    }
    if (action === 'radar.capabilities.get') return { ok: true, data: options.capability ?? LEGACY_CAPABILITY };
    if (action === 'personal.load') {
      return {
        ok: true,
        data: {
          manual: [], shared: [], overlays: {}, annotationDrafts: {}, isolatedSessions: [], newsRead: {},
          privacy: { privateModelAllowed: false, personalContextAllowed: false },
        },
      };
    }
    if (action === 'personal.migration.status') return { ok: true, data: { needed: false, counts: { notes: 0, manual: 0, drafts: 0 } } };
    if (action === 'personal.privacy.recover') return { ok: true, data: { recovered: false } };
    if (action === 'radar.news.read.get') return { ok: true, data: { newsRead: {} } };
    if (action === 'radar.lifecycle.sync') return { ok: true, data: { ok: true, skipped: true, reason: 'capability-unknown' } };
    if (action === 'radar.lifecycle.removed.list') return { ok: true, data: { items: [] } };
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
    agentDataRead: vi.fn(async () => ({ ok: false, error: 'missing' })),
    agentDataWrite: vi.fn(async () => ({ ok: true })),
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
function baseRoutes(transport: StubTransport, extra: (req: TenderRadarTransportRequest) => Promise<TenderRadarTransportResponse<unknown>> | undefined) {
  transport.handler = async (request) => {
    const custom = extra(request);
    if (custom) return await custom;
    if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [], page: { hasMore: false } });
    if (request.path === '/v1/usage' && request.method === 'GET') return json({ dailyAnalysis: { used: 1, limit: 10 } });
    if (request.path === '/v1/news') return json([]);
    if (request.path === '/v1/me') return json({ userId: 'user-1', tenantId: 't1', roles: ['sales'], displayName: '张三' });
    return json({ error: { code: 'NOT_FOUND', message: 'missing' } }, 404);
  };
}

async function gotoFollowups() {
  const nav = await screen.findByTestId('crm-nav');
  fireEvent.click(within(nav).getByRole('tab', { name: '我的跟进' }));
}

const LIST_A = {
  id: 'opp_1', opportunityId: 'opp_1', primaryTenderId: 'tender_1', tenderId: 'tender_1',
  title: '智慧城市一期', stage: 'following', paused: true, status: 'paused', archiveState: 'active',
  ownerId: 'user-1234567890abcdef', ownerName: null, accountId: 'acc_1', accountName: '某客户有限公司',
  accountMatch: 'exact_name', creditCodeMissing: true, tenderCount: 1, revision: 501,
  updatedAt: '2026-12-24T18:00:00+08:00',
};
const LIST_B = {
  ...LIST_A, id: 'opp_2', opportunityId: 'opp_2', primaryTenderId: 'tender_2', tenderId: 'tender_2',
  title: '未关联机会', stage: 'lead', paused: false, status: 'new', ownerId: null, ownerName: null,
  accountId: null, accountName: null, accountMatch: null, creditCodeMissing: false, revision: 502,
  updatedAt: '2026-12-24T17:00:00+08:00',
};
const CONTACT_1: Contact = {
  id: 'ct_1', accountId: 'acc_1', name: '李四', title: '采购经理', phone: '13800000000', email: null, wechat: null,
  isPrimary: true, note: null, revision: 13, createdAt: '2026-12-24T19:00:00+08:00', updatedAt: '2026-12-24T19:00:00+08:00',
};
const ACCOUNT_DETAIL = {
  id: 'acc_1', name: '某客户有限公司', creditCode: '91310000123456789X', creditCodeMissing: false,
  revision: 12, aliases: [{ id: 'al_1', alias: '某客户' }],
  createdAt: '2026-12-01T09:00:00+08:00', updatedAt: '2026-12-24T17:30:00+08:00',
  normalized_name: 'must-not-display', accountMatch: 'exact_name', pendingDuplicate: true, opportunities: [],
};
const DETAIL_ACTIVE = {
  ...LIST_A, stageChangedAt: '2026-12-24T18:00:00+08:00', archivedAt: null, archiveReason: null, archiveOverride: false,
  account: { id: 'acc_1', name: '某客户有限公司', creditCode: null, revision: 12 },
  contacts: [CONTACT_1],
  tenders: [{ id: 'tender_1', title: '智慧城市一期', isPrimary: true, archiveState: 'active', stage: 'following', paused: true, revision: 501 }],
  estimatedAmount: null, allowedNextStages: ['following', 'bidding'], adminRollbackStages: [],
  createdAt: '2026-12-01T09:00:00+08:00', updatedAt: '2026-12-24T18:00:00+08:00',
  timeline: [{ id: 'embedded-should-be-ignored', kind: 'stage_changed' }],
};
const DETAIL_ARCHIVED = {
  ...DETAIL_ACTIVE, stage: 'won', paused: false, status: 'won', archiveState: 'archived',
  archivedAt: '2026-12-24T20:00:00+08:00', archiveReason: 'manual_abandoned', ownerId: null, ownerName: null,
  allowedNextStages: ['lost'], adminRollbackStages: [],
  tenders: [{ id: 'tender_1', title: '智慧城市一期', isPrimary: true, archiveState: 'archived', stage: 'won', paused: false, revision: 501 }],
};
const WRITE_RESULT = {
  id: 'opp_1', opportunityId: 'opp_1', tenderId: 'tender_1', revision: 502,
  contentVersion: 1, attachmentsVersion: 2, archiveState: 'active', archivedAt: null, archiveReason: null,
  stage: 'bidding', paused: false, status: 'following', allowedNextStages: ['submitted'], adminRollbackStages: [],
  ownerId: 'user-1234567890abcdef', ownerName: null, accountId: 'acc_1', accountMatch: 'exact_name', creditCodeMissing: true,
  title: '智慧城市一期', updatedAt: '2026-12-24T20:00:00+08:00',
};
const OPPORTUNITY_CURRENT = {
  id: 'opp_1', opportunityId: 'opp_1', tenderId: 'tender_1', revision: 503, archiveState: 'active',
  archivedAt: null, archiveReason: null, stage: 'bidding', paused: false, status: 'following',
  ownerId: null, ownerName: null, accountId: 'acc_1', accountMatch: 'exact_name', creditCodeMissing: true,
  allowedNextStages: ['submitted'], adminRollbackStages: [], updatedAt: '2026-12-24T21:00:00+08:00',
};
const TIMELINE_EVENTS: TenderTimelineItem[] = [
  // Server order is archived (19:00) BEFORE stage_changed (18:30): a local occurredAt DESC sort would flip them.
  { id: 'audit-2', kind: 'opportunity_archived', occurredAt: '2026-12-24T19:00:00+08:00', title: '商机归档', actorName: '张三', edited: false, visibility: 'team',
    payload: { reason: 'admin', previousStage: 'following', archiveStateBefore: 'active', archiveStateAfter: 'archived', tenderId: 'tender_1' } },
  { id: 'audit-1', kind: 'stage_changed', occurredAt: '2026-12-24T18:30:00+08:00', title: '阶段变更', actorName: '李四', edited: false, visibility: 'team',
    payload: { from: 'following', to: 'bidding', pausedFrom: false, pausedTo: false, rollback: true, note: '管理员回退说明', tenderId: 'tender_1' } },
  { id: 'audit-3', kind: 'mystery-kind', occurredAt: '2026-12-24T17:00:00+08:00', title: '未来事件标题', actorName: '王五', edited: false, visibility: 'team' },
];

beforeEach(() => {
  installMemoryStorage();
  vi.spyOn(window, 'open').mockImplementation(() => null);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function openOpportunity(extra?: (req: TenderRadarTransportRequest) => Promise<TenderRadarTransportResponse<unknown>> | undefined) {
  const f = createFixture({ capability: readyCapability({ crm: true }) });
  baseRoutes(f.transport, async (request) => {
    if (extra) {
      const hit = await extra(request);
      if (hit) return hit;
    }
    if (request.path === '/v1/opportunities' && request.method === 'GET') return json({ items: [LIST_A, LIST_B], page: { hasMore: false } });
    if (request.path === '/v1/opportunities/opp_1' && request.method === 'GET') return json(DETAIL_ACTIVE);
    if (request.path === '/v1/opportunities/opp_1/timeline' && request.method === 'GET') return json(TIMELINE_EVENTS);
    if (request.path === '/v1/opportunities/opp_2' && request.method === 'GET') return json({ ...DETAIL_ACTIVE, id: 'opp_2', opportunityId: 'opp_2', tenders: DETAIL_ACTIVE.tenders, contacts: [], accountId: null, account: null, accountName: null, accountMatch: null, creditCodeMissing: false });
    if (request.path === '/v1/opportunities/opp_2/timeline' && request.method === 'GET') return json([]);
    return undefined;
  });
  const view = f.renderSurface();
  await gotoFollowups();
  await screen.findByText('智慧城市一期');
  fireEvent.click(screen.getByText('智慧城市一期'));
  await screen.findByTestId('opp-header');
  return { f, view };
}

describe('P2 CRM-A UI · capability gating & navigation', () => {
  it('crm !== true (false/missing/legacy): no 机会/客户 nav, default P1 announcements, 0 P2 requests, no stage badge from additive tender fields', async () => {
    for (const capability of [readyCapability({ crm: false }), readyCapability({}), LEGACY_CAPABILITY]) {
      const f = createFixture({ capability });
      baseRoutes(f.transport, (request) => {
        if (request.path === '/v1/tenders' && request.method === 'GET') {
          return json({ items: [{
            id: 'tender_1', title: '带阶段公告', kind: 'announcement', buyer: '采购人', region: '深圳', category: '直饮水',
            publishedAt: '2026-12-01T00:00:00+08:00', updatedAt: '2026-12-02T00:00:00+08:00', version: 1,
            sources: [], summary: '', hasDetail: false, privacy: 'team',
            opportunityId: 'opp_1', stage: 'following', paused: true, allowedNextStages: ['bidding'],
          }], page: { hasMore: false } });
        }
        return undefined;
      });
      const view = f.renderSurface();
      await screen.findByText('带阶段公告');
      expect(screen.queryByRole('tab', { name: '我的跟进' })).toBeNull();
      expect(screen.queryByRole('tab', { name: '客户' })).toBeNull();
      expect(screen.queryByTestId('crm-nav')).toBeNull();
      expect(screen.queryByTestId('opportunity-badge-tender_1')).toBeNull();
      expect(screen.getByRole('heading', { level: 1, name: '招标公告' })).toBeTruthy();
      expect(f.transport.filtered('GET', '/v1/opportunities')).toHaveLength(0);
      expect(f.transport.filtered('GET', '/v1/accounts')).toHaveLength(0);
      expect(f.transport.filtered('GET', '/v1/contacts')).toHaveLength(0);
      expect(f.transport.filtered('GET', '/v1/accounts/acc_1/contacts')).toHaveLength(0);
      view.unmount();
    }
  });

  it('crm:true default opens 招标公告 with nav 招标公告/我的跟进/客户; 我的跟进 lists mine; 招标公告 shows stage badge and badge opens follow-up detail', async () => {
    const f = createFixture({ capability: readyCapability({ crm: true, lifecycle: true }) });
    baseRoutes(f.transport, (request) => {
      if (request.path === '/v1/tenders' && request.method === 'GET') {
        return json({ items: [{
          id: 'tender_1', title: '带阶段公告', kind: 'announcement', buyer: '采购人', region: '深圳', category: '直饮水',
          publishedAt: '2026-12-01T00:00:00+08:00', updatedAt: '2026-12-02T00:00:00+08:00', version: 1,
          sources: [], summary: '', hasDetail: false, privacy: 'team',
          opportunityId: 'opp_1', stage: 'following', paused: true, allowedNextStages: ['bidding'],
        }], page: { hasMore: false } });
      }
      if (request.path === '/v1/opportunities' && request.method === 'GET') return json({ items: [LIST_A], page: { hasMore: false } });
      if (request.path === '/v1/opportunities/opp_1' && request.method === 'GET') return json(DETAIL_ACTIVE);
      if (request.path === '/v1/opportunities/opp_1/timeline' && request.method === 'GET') return json(TIMELINE_EVENTS);
      return undefined;
    });
    f.renderSurface();
    const nav = await screen.findByTestId('crm-nav');
    expect(within(nav).getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['招标公告', '我的跟进', '客户']);
    expect(within(nav).getByRole('tab', { name: '招标公告' }).getAttribute('aria-selected')).toBe('true');
    await screen.findByText('带阶段公告');
    fireEvent.click(within(nav).getByRole('tab', { name: '我的跟进' }));
    await screen.findByText('智慧城市一期');
    fireEvent.click(within(nav).getByRole('tab', { name: '招标公告' }));
    await screen.findByText('带阶段公告');
    const badge = await screen.findByTestId('opportunity-badge-tender_1');
    expect(badge.textContent).toContain('跟进');
    expect(badge.textContent).toContain('已暂停');
    fireEvent.click(badge);
    const header = await screen.findByTestId('opp-header');
    expect(header.textContent).toContain('智慧城市一期');
  });
});

describe('P2 CRM-A UI · opportunity workbench', () => {
  it('first page query exact, columns and no funnel/counts/stats/extra row fetches; pagination dedupes by opportunityId', async () => {
    const page = 1;
    const f = createFixture({ capability: readyCapability({ crm: true }) });
    baseRoutes(f.transport, (request) => {
      if (request.path === '/v1/opportunities' && request.method === 'GET') {
        if (request.query?.cursor === 'c2') return json({ items: [LIST_A, { ...LIST_B, id: 'opp_3', opportunityId: 'opp_3', primaryTenderId: 'tender_3', tenderId: 'tender_3', title: '第二页机会' }], page: { hasMore: false } });
        return json({ items: [LIST_A, LIST_B], page: { hasMore: page === 1, cursor: 'c2' } });
      }
      return undefined;
    });
    f.renderSurface();
    await gotoFollowups();
    await screen.findByText('智慧城市一期');
    const first = f.transport.filtered('GET', '/v1/opportunities')[0]!;
    expect(first.query).toEqual({ scope: 'active', limit: 20, mine: 1 });
    expect(document.body.textContent).toContain('跟进');
    expect(document.body.textContent).toContain('未关联客户');
    expect(document.body.textContent).toContain('某客户有限公司');
    expect(document.body.textContent).not.toContain('user-1234567890abcdef');
    expect(document.body.textContent).toContain('已认领（其他成员）');
    expect(document.body.textContent).toContain('未认领');
    const row = screen.getByTestId('opportunity-row-opp_1');
    expect(row.textContent).toContain('1');
    expect(screen.queryByText(/漏斗/)).toBeNull();
    expect(screen.queryByText(/统计/)).toBeNull();
    expect(f.transport.requests.filter((r) => r.path.includes('stats'))).toHaveLength(0);
    expect(f.transport.filtered('GET', '/v1/opportunities/')).toHaveLength(0);
    await screen.findByText('加载更多');
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
    await screen.findByText('第二页机会');
    expect(screen.getAllByText('智慧城市一期')).toHaveLength(1);
    expect(f.transport.filtered('GET', '/v1/opportunities')[1]?.query).toEqual({ scope: 'active', limit: 20, cursor: 'c2', mine: 1 });
  });

  it('filters: stage/accountId/q trim/mine=1/scope; any change resets cursor; q >128 blocks 0 request + readable error; empty filtered state', async () => {
    const f = createFixture({ capability: readyCapability({ crm: true }) });
    baseRoutes(f.transport, (request) => {
      if (request.path === '/v1/opportunities' && request.method === 'GET') return json({ items: [LIST_A], page: { hasMore: true, cursor: 'c-next' } });
      if (request.path === '/v1/accounts' && request.method === 'GET') return json({ items: [{ id: 'acc_1', name: '某客户有限公司', creditCode: null, creditCodeMissing: true, aliasCount: 1, opportunityCount: 1, revision: 12, updatedAt: '2026-12-24T17:30:00+08:00' }], page: { hasMore: false } });
      return undefined;
    });
    f.renderSurface();
    await gotoFollowups();
    await screen.findByText('智慧城市一期');
    expect(f.transport.filtered('GET', '/v1/opportunities').at(-1)?.query).toEqual({ scope: 'active', limit: 20, mine: 1 });
    fireEvent.change(screen.getByLabelText('阶段'), { target: { value: 'following' } });
    await waitFor(() => expect(f.transport.filtered('GET', '/v1/opportunities').at(-1)?.query).toEqual({ scope: 'active', limit: 20, stage: 'following', mine: 1 }));
    fireEvent.change(screen.getByLabelText('搜索跟进'), { target: { value: '  智慧  ' } });
    await waitFor(() => expect(f.transport.filtered('GET', '/v1/opportunities').at(-1)?.query).toEqual({ scope: 'active', limit: 20, stage: 'following', q: '智慧', mine: 1 }));
    const before = f.transport.filtered('GET', '/v1/opportunities').length;
    fireEvent.change(screen.getByLabelText('搜索跟进'), { target: { value: '字'.repeat(129) } });
    await screen.findByText('搜索关键词不能超过 128 字');
    expect(f.transport.filtered('GET', '/v1/opportunities')).toHaveLength(before);
    fireEvent.change(screen.getByLabelText('搜索跟进'), { target: { value: '' } });
    await waitFor(() => expect(f.transport.filtered('GET', '/v1/opportunities').length).toBeGreaterThan(before));
    const focusSelect = screen.getByLabelText('客户');
    fireEvent.focus(focusSelect);
    await waitFor(() => expect(screen.getByRole('option', { name: '某客户有限公司' })).toBeTruthy());
    fireEvent.change(focusSelect, { target: { value: 'acc_1' } });
    await waitFor(() => expect(f.transport.filtered('GET', '/v1/opportunities').at(-1)?.query).toEqual({ scope: 'active', limit: 20, stage: 'following', accountId: 'acc_1', mine: 1 }));
    expect(f.transport.filtered('GET', '/v1/opportunities').at(-1)?.query).not.toHaveProperty('cursor');
    fireEvent.click(screen.getByRole('button', { name: '已归档' }));
    await waitFor(() => expect(f.transport.filtered('GET', '/v1/opportunities').at(-1)?.query?.scope).toBe('archived'));
  });

  it('empty, filtered empty, loading failure, offline, 400 validation are distinct (no false empty state)', async () => {
    let mode: 'empty' | 'error' | 'offline' | 'validation' = 'empty';
    const f = createFixture({ capability: readyCapability({ crm: true }) });
    baseRoutes(f.transport, (request) => {
      if (request.path === '/v1/opportunities') {
        if (mode === 'error') return json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'down' } }, 503);
        if (mode === 'offline') return Promise.reject(new Error('network down'));
        if (mode === 'validation') return json({ error: { code: 'VALIDATION_ERROR', message: 'q must be at most 128 characters' } }, 400);
        return json({ items: [], page: { hasMore: false } });
      }
      return undefined;
    });
    f.renderSurface();
    await gotoFollowups();
    await screen.findByTestId('crm-opportunities-empty');
    expect(document.body.textContent).toContain('还没有在跟的商机。在「招标公告」里认领一条，它会出现在这里。');
    mode = 'error';
    fireEvent.click(screen.getAllByRole('button', { name: '刷新' })[0]!);
    await waitFor(() => expect(f.transport.filtered('GET', '/v1/opportunities').length).toBeGreaterThan(1));
    await screen.findByTestId('crm-opportunities-error');
    expect(document.body.textContent).toContain('跟进读取失败');
    expect(screen.queryByTestId('crm-opportunities-empty')).toBeNull();
    fireEvent.click(screen.getByTestId('crm-opportunities-error-close'));
    // real offline failure shows offline card with close (not empty state)
    mode = 'offline';
    fireEvent.click(screen.getAllByRole('button', { name: '刷新' })[0]!);
    const offlineCard = await screen.findByTestId('crm-opportunities-offline');
    expect(offlineCard.textContent).toContain('当前离线，暂时无法读取平台数据');
    expect(screen.queryByTestId('crm-opportunities-empty')).toBeNull();
    fireEvent.click(screen.getByTestId('crm-opportunities-offline-close'));
    expect(screen.queryByTestId('crm-opportunities-offline')).toBeNull();
    // 400 validation: persistent readable prompt, no retry button, no empty state
    mode = 'validation';
    fireEvent.click(screen.getAllByRole('button', { name: '刷新' })[0]!);
    const validationCard = await screen.findByTestId('crm-opportunities-error');
    expect(validationCard.textContent).toContain('q must be at most 128 characters');
    expect(within(validationCard).queryByRole('button', { name: '重试' })).toBeNull();
    expect(screen.queryByTestId('crm-opportunities-empty')).toBeNull();
  });
});

describe('P2 CRM-A UI · opportunity detail', () => {
  it('renders all sections, no P3 blocks/placeholders, match hint, archived contact readonly note only for archived, owner fallback, timeline independent endpoint with strict server order/unknown title dropped', async () => {
    await openOpportunity();
    expect(screen.getByTestId('opp-header')).toBeTruthy();
    expect(screen.getByTestId('opp-stage-card')).toBeTruthy();
    expect(screen.getByTestId('opp-result')).toBeTruthy();
    expect(screen.getByTestId('opp-tenders')).toBeTruthy();
    expect(screen.getByTestId('opp-contacts')).toBeTruthy();
    expect(screen.getByTestId('opp-bid')).toBeTruthy();
    expect(screen.getByTestId('opp-timeline')).toBeTruthy();
    expect(screen.getByTestId('opp-p1-links')).toBeTruthy();
    const body = document.body.textContent ?? '';
    expect(body).not.toContain('报价');
    expect(body).not.toContain('平台投标文件');
    expect(body).not.toContain('投标记录');
    expect(body).not.toContain('平台尚未提供接口');
    expect(body).toContain('客户信息由平台按名称精确匹配建立，待管理员核实/可归并');
    expect(body).toContain('统一社会信用代码缺失');
    expect(body).toContain('已暂停');
    expect(body).toContain('已认领（其他成员）');
    expect(body).not.toContain('user-1234567890abcdef');
    // timeline independent endpoint, embedded ignored, strict server order (archived before stage even though occurredAt is older)
    expect(screen.queryByText('embedded-should-be-ignored')).toBeNull();
    const requests = screen.getAllByTestId('change-entry');
    expect(requests.map((row) => row.getAttribute('data-change-kind'))).toEqual(['opportunity_archived', 'stage_changed', 'mystery-kind']);
    const titles = requests.map((row) => within(row).getByTestId('change-title').textContent);
    expect(titles).toEqual(['商机归档', '阶段变更', '其他动态']);
    expect(body).toContain('管理员归档');
    expect(body).toContain('管理员回退');
    expect(body).toContain('管理员回退说明');
    expect(body).toContain('其他动态');
    expect(body).not.toContain('未来事件标题');
    const unknownRow = screen.getAllByTestId('change-entry').find((row) => within(row).getByTestId('change-title').textContent === '其他动态')!;
    expect(unknownRow.textContent).not.toContain('未来事件标题');
    for (const el of Array.from(unknownRow.querySelectorAll('[title]'))) expect(el.getAttribute('title') ?? '').not.toContain('未来事件标题');
    // contacts read-only: no add/edit/delete buttons, zero contact writes
    const contacts = screen.getByTestId('opp-contacts');
    expect(within(contacts).queryByRole('button', { name: /添加|编辑|删除/ })).toBeNull();
    expect(within(contacts).queryByRole('textbox')).toBeNull();
    expect(within(contacts).getByText('李四')).toBeTruthy();
  });

  it('archived state: banner exact note + reason mapping; unclaimed archived result hint; only server allowedNextStages rendered; no archive/unarchive action', async () => {
    const f = createFixture({ capability: readyCapability({ crm: true }) });
    baseRoutes(f.transport, (request) => {
      if (request.path === '/v1/opportunities' && request.method === 'GET') return json({ items: [LIST_A], page: { hasMore: false } });
      if (request.path === '/v1/opportunities/opp_1' && request.method === 'GET') return json(DETAIL_ARCHIVED);
      if (request.path === '/v1/opportunities/opp_1/timeline' && request.method === 'GET') return json([]);
      return undefined;
    });
    f.renderSurface();
    await gotoFollowups();
    await screen.findByText('智慧城市一期');
    fireEvent.click(screen.getByText('智慧城市一期'));
    await screen.findByTestId('opp-archive-banner');
    const body = document.body.textContent ?? '';
    expect(body).toContain('仍可查看详情、原文、附件与时间线；可回填中标结果、追加批注、提交反馈和导出；不能认领、推进状态或生成新详评。');
    expect(body).toContain('主动放弃');
    expect(body).toContain('已归档 · 仅可回填中标/未中标结果');
    expect(body).toContain('只有认领人或管理员（可代管理）可以回填这条商机的中标/未中标结果。');
    expect(body).toContain('已归档跟进的联系人仅供查看；新增或编辑联系人请在客户详情页操作。');
    // allowedNextStages ['lost'] => only 未中标结果; no other stage buttons
    expect(screen.getByTestId('opp-result-lost')).toBeTruthy();
    expect(screen.queryByTestId('opp-result-won')).toBeNull();
    expect(screen.queryByTestId('opp-stage-bidding')).toBeNull();
    expect(screen.queryByTestId('opp-archive-button')).toBeNull();
    expect(screen.queryByText(/恢复归档|取消归档/)).toBeNull();
    expect(f.transport.filtered('POST', '/v1/opportunities/opp_1/unarchive')).toHaveLength(0);
    expect(f.transport.filtered('POST', '/v1/contacts')).toHaveLength(0);
    expect(f.transport.filtered('PATCH', '/v1/contacts')).toHaveLength(0);
  });

  it('stage buttons only server allowedNextStages + adminRollbackStages group (verbatim, no local derivation); confirm captures revision at open, exact body/headers, single backfill no second GET; N-click sends 1', async () => {
    let detailCalls = 0;
    const f = createFixture({ capability: readyCapability({ crm: true }) });
    baseRoutes(f.transport, (request) => {
      if (request.path === '/v1/opportunities' && request.method === 'GET') return json({ items: [LIST_A], page: { hasMore: false } });
      if (request.path === '/v1/opportunities/opp_1' && request.method === 'GET') {
        detailCalls += 1;
        if (detailCalls > 1) return json({ ...DETAIL_ACTIVE, title: '后台刷新后标题', allowedNextStages: ['following', 'bidding'], adminRollbackStages: ['bidding'], revision: 555 });
        return json({ ...DETAIL_ACTIVE, allowedNextStages: ['following', 'bidding'], adminRollbackStages: ['bidding'], revision: 501 });
      }
      if (request.path === '/v1/opportunities/opp_1/timeline' && request.method === 'GET') return json([]);
      if (request.path === '/v1/opportunities/opp_1/stage' && request.method === 'PUT') return json(WRITE_RESULT, 200, { etag: 'W/"502"' });
      return undefined;
    });
    f.renderSurface();
    await gotoFollowups();
    await screen.findByText('智慧城市一期');
    fireEvent.click(screen.getByText('智慧城市一期'));
    await screen.findByTestId('opp-header');
    expect(screen.getByTestId('opp-stage-following')).toBeTruthy();
    expect(screen.getByTestId('opp-stage-bidding')).toBeTruthy();
    expect(screen.queryByTestId('opp-stage-submitted')).toBeNull();
    expect(screen.queryByTestId('opp-stage-won')).toBeNull();
    expect(screen.queryByTestId('opp-stage-lost')).toBeNull();
    const rollback = screen.getByTestId('opp-rollback-group');
    expect(rollback.textContent).toContain('管理员回退');
    expect(rollback.textContent).toContain('投标中');
    fireEvent.click(screen.getByTestId('opp-stage-bidding'));
    const dialog = await screen.findByRole('dialog', { name: '更新跟进阶段' });
    expect(dialog.textContent).toContain('把阶段改为「投标中」。阶段变更会同步平台商机状态；不新建分析、不改公告原文。');
    expect(dialog.querySelector('.crm-field-hint')?.textContent).toContain('桌面不发送 paused 字段');
    // Real background refresh while the modal stays open: detail revision advances to 555.
    const detailGetsBefore = f.transport.filtered('GET', '/v1/opportunities/opp_1').filter((r) => r.path === '/v1/opportunities/opp_1').length;
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(f.transport.filtered('GET', '/v1/opportunities/opp_1').filter((r) => r.path === '/v1/opportunities/opp_1')).toHaveLength(detailGetsBefore + 1));
    await screen.findByText('后台刷新后标题');
    expect(dialog).toBeTruthy();
    expect(within(dialog).getByTestId('opp-stale-revision-hint').textContent).toContain('r501→r555');
    const confirm = within(dialog).getByRole('button', { name: '确认更新' });
    fireEvent.click(confirm); fireEvent.click(confirm); fireEvent.click(confirm);
    await waitFor(() => expect(f.transport.filtered('PUT', '/v1/opportunities/opp_1/stage')).toHaveLength(1));
    const put = f.transport.filtered('PUT', '/v1/opportunities/opp_1/stage')[0]!;
    expect(put.json).toEqual({ stage: 'bidding' });
    expect(put.headers['If-Match']).toBe('W/"501"');
    expect(put.idempotencyKey).toBeTruthy();
    expect(put.query ?? {}).toEqual({});
    expect(f.transport.filtered('GET', '/v1/opportunities/opp_1').filter((r) => r.path === '/v1/opportunities/opp_1')).toHaveLength(detailGetsBefore + 1);
    // initial + manual refresh + exactly one post-write timeline refresh
    await waitFor(() => expect(f.transport.filtered('GET', '/v1/opportunities/opp_1/timeline')).toHaveLength(3));
    expect(f.transport.filtered('GET', '/v1/opportunities/opp_1').filter((r) => r.path === '/v1/opportunities/opp_1')).toHaveLength(detailGetsBefore + 1);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '更新跟进阶段' })).toBeNull());
    // after success backfill, new allowedNextStages + primary tender summary shown without second GET
    await screen.findByTestId('opp-stage-submitted');
    expect(screen.getByTestId('opp-tender-tender_1').textContent).toContain('r502');
  });

  it('result backfill: 4000 emoji passes verbatim, 4001 blocks locally with 0 request; active copy vs archived copy; PAUSED/STAGE_INVALID/TENDER_ARCHIVED conflict cards branch correctly', async () => {
    let mode: 'ok' | 'paused' | 'invalid' | 'archived' = 'ok';
    const f = createFixture({ capability: readyCapability({ crm: true }) });
    baseRoutes(f.transport, (request) => {
      if (request.path === '/v1/opportunities' && request.method === 'GET') return json({ items: [LIST_A], page: { hasMore: false } });
      if (request.path === '/v1/opportunities/opp_1' && request.method === 'GET') return json({ ...DETAIL_ACTIVE, allowedNextStages: ['following', 'won', 'lost'] });
      if (request.path === '/v1/opportunities/opp_1/timeline' && request.method === 'GET') return json([]);
      if (request.path === '/v1/opportunities/opp_1/stage' && request.method === 'PUT') {
        if (mode === 'paused') return json({ error: { code: 'PAUSED_REQUIRES_FOLLOWING', message: 'paused is only allowed when stage is following' } }, 422);
        if (mode === 'invalid') return json({ error: { code: 'STAGE_TRANSITION_INVALID', message: 'stage transition is not allowed', current: OPPORTUNITY_CURRENT, allowedNextStages: ['submitted'] } }, 409);
        if (mode === 'archived') return json({ error: { code: 'TENDER_ARCHIVED', message: '商机已归档，仅支持结果回填、批注、反馈与导出', current: { ...OPPORTUNITY_CURRENT, archiveState: 'archived', archivedAt: '2026-12-24T20:00:00+08:00', archiveReason: 'admin' } } }, 409);
        return json(WRITE_RESULT);
      }
      return undefined;
    });
    f.renderSurface();
    await gotoFollowups();
    await screen.findByText('智慧城市一期');
    fireEvent.click(screen.getByText('智慧城市一期'));
    await screen.findByTestId('opp-header');
    // result button opens copy with textarea
    fireEvent.click(screen.getByTestId('opp-result-won'));
    let dialog = await screen.findByRole('dialog', { name: '更新跟进状态' });
    expect(dialog.querySelector('.crm-field-hint')?.textContent).toContain('4000');
    const textarea = within(dialog).getByLabelText('结果说明（选填，≤4000 字）');
    const emoji4000 = '😀'.repeat(4000);
    fireEvent.change(textarea, { target: { value: emoji4000 + '😀' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认更新' }));
    expect((await within(dialog).findByTestId('opp-note-error')).textContent).toContain('结果说明不能超过 4000 字');
    expect(f.transport.filtered('PUT', '/v1/opportunities/opp_1/stage')).toHaveLength(0);
    fireEvent.change(textarea, { target: { value: emoji4000 } });
    const resultConfirm = within(dialog).getByRole('button', { name: '确认更新' });
    fireEvent.click(resultConfirm); fireEvent.click(resultConfirm); fireEvent.click(resultConfirm);
    await waitFor(() => expect(f.transport.filtered('PUT', '/v1/opportunities/opp_1/stage')).toHaveLength(1));
    expect(f.transport.filtered('PUT', '/v1/opportunities/opp_1/stage')[0]?.json).toEqual({ stage: 'won', note: emoji4000 });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    // PAUSED_* card (not auto retried)
    mode = 'paused';
    fireEvent.click(screen.getByTestId('opp-stage-submitted'));
    dialog = await screen.findByRole('dialog', { name: '更新跟进阶段' });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认更新' }));
    let card = await screen.findByTestId('radar-conflict-card');
    expect(card.textContent).toContain('已暂停仅适用于跟进阶段');
    expect(card.textContent).toContain('请选择合法目标后重试');
    expect(f.transport.filtered('PUT', '/v1/opportunities/opp_1/stage')).toHaveLength(2);
    fireEvent.click(within(card).getByTestId('conflict-close'));
    // STAGE_TRANSITION_INVALID card with allowedNextStages + refresh latest independent GET, no auto replay
    mode = 'invalid';
    const getsBefore = f.transport.filtered('GET', '/v1/opportunities/opp_1').length;
    fireEvent.click(screen.getByTestId('opp-stage-submitted'));
    dialog = await screen.findByRole('dialog', { name: '更新跟进阶段' });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认更新' }));
    card = await screen.findByTestId('radar-conflict-card');
    expect(card.textContent).toContain('这次阶段变更没有提交');
    expect(card.textContent).toContain('服务端允许的下一步');
    expect(card.textContent).toContain('已投标');
    expect(f.transport.filtered('PUT', '/v1/opportunities/opp_1/stage')).toHaveLength(3);
    await waitFor(() => expect(f.transport.filtered('GET', '/v1/opportunities/opp_1').length).toBeLessThanOrEqual(getsBefore + 1));
    const afterAuto = f.transport.filtered('GET', '/v1/opportunities/opp_1').length;
    fireEvent.click(within(card).getByTestId('conflict-refresh'));
    await waitFor(() => expect(f.transport.filtered('GET', '/v1/opportunities/opp_1').length).toBe(afterAuto + 1));
    expect(f.transport.filtered('PUT', '/v1/opportunities/opp_1/stage')).toHaveLength(3);
    fireEvent.click(within(card).getByTestId('conflict-close'));
    // TENDER_ARCHIVED card (after refresh latest restored fixture allowedNextStages)
    mode = 'archived';
    fireEvent.click(screen.getByTestId('opp-stage-following'));
    dialog = await screen.findByRole('dialog', { name: '更新跟进阶段' });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认更新' }));
    card = await screen.findByTestId('radar-conflict-card');
    expect(card.textContent).toContain('这条商机已归档');
    expect(card.textContent).toContain('更新阶段没有提交');
  });

  it('REVISION_CONFLICT merges current summary without userId, keeps draft/textarea, no auto replay, manual refresh is separate GET; abandon archive sends manual_abandoned; TENDER_DELETED without current shows offline card and does not crash', async () => {
    let mode: 'conflict' | 'archive' | 'deleted' = 'conflict';
    const f = createFixture({ capability: readyCapability({ crm: true }) });
    baseRoutes(f.transport, (request) => {
      if (request.path === '/v1/opportunities' && request.method === 'GET') return json({ items: [LIST_A], page: { hasMore: false } });
      if (request.path === '/v1/opportunities/opp_1' && request.method === 'GET') return json({ ...DETAIL_ACTIVE, allowedNextStages: ['following', 'bidding', 'won'] });
      if (request.path === '/v1/opportunities/opp_1/timeline' && request.method === 'GET') return json([]);
      if (request.path === '/v1/opportunities/opp_1/stage' && request.method === 'PUT') {
        if (mode === 'deleted') return json({ error: { code: 'TENDER_DELETED', message: '商机已删除' } }, 409);
        return json({ error: { code: 'REVISION_CONFLICT', message: '商机已被更新', current: OPPORTUNITY_CURRENT } }, 409);
      }
      if (request.path === '/v1/opportunities/opp_1/archive' && request.method === 'POST') return json({ ...WRITE_RESULT, archiveState: 'archived', archiveReason: 'manual_abandoned', archivedAt: '2026-12-24T20:00:00+08:00', allowedNextStages: ['won', 'lost'] });
      return undefined;
    });
    f.renderSurface();
    await gotoFollowups();
    await screen.findByText('智慧城市一期');
    fireEvent.click(screen.getByText('智慧城市一期'));
    await screen.findByTestId('opp-header');
    // conflict with result note draft
    fireEvent.click(screen.getByTestId('opp-result-won'));
    let dialog = await screen.findByRole('dialog', { name: '更新跟进状态' });
    const textarea = within(dialog).getByLabelText('结果说明（选填，≤4000 字）');
    fireEvent.change(textarea, { target: { value: '保留的结果说明' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认更新' }));
    let card = await screen.findByTestId('radar-conflict-card');
    expect(card.textContent).toContain('这条商机已被其他人更新');
    expect(card.textContent).toContain('最新版本 r503');
    expect(card.textContent).toContain('阶段 投标中');
    expect(card.textContent).toContain('客户 某客户有限公司');
    expect(card.textContent).toContain('认领：未认领');
    expect(card.textContent).toContain('你的操作没有提交，输入和草稿已保留。');
    expect(card.textContent).not.toContain('user-1234567890abcdef');
    expect(f.transport.filtered('PUT', '/v1/opportunities/opp_1/stage')).toHaveLength(1);
    fireEvent.click(within(card).getByTestId('conflict-close'));
    // reopen result modal: draft preserved and new key generated
    fireEvent.click(await screen.findByTestId('opp-result-won'));
    dialog = await screen.findByRole('dialog', { name: '更新跟进状态' });
    expect((within(dialog).getByLabelText('结果说明（选填，≤4000 字）') as HTMLTextAreaElement).value).toBe('保留的结果说明');
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    // archive
    mode = 'archive';
    fireEvent.click(screen.getByTestId('opp-archive-button'));
    dialog = await screen.findByRole('dialog', { name: '放弃并归档' });
    expect(dialog.textContent).toContain('归档后仅支持回填中标/未中标结果、追加批注、提交反馈与导出；不能推进阶段、认领或生成新详评。');
    const archiveConfirm = within(dialog).getByRole('button', { name: '确认归档' });
    fireEvent.click(archiveConfirm); fireEvent.click(archiveConfirm); fireEvent.click(archiveConfirm);
    await waitFor(() => expect(f.transport.filtered('POST', '/v1/opportunities/opp_1/archive')).toHaveLength(1));
    const archiveCall = f.transport.filtered('POST', '/v1/opportunities/opp_1/archive')[0]!;
    expect(archiveCall.json).toEqual({ reason: 'manual_abandoned' });
    expect(archiveCall.headers['If-Match']).toBe('W/"501"');
    await screen.findByTestId('opp-archive-banner');
    expect(screen.queryByTestId('opp-archive-button')).toBeNull();
    // TENDER_DELETED without current
    mode = 'deleted';
    fireEvent.click(screen.getByTestId('opp-result-won'));
    dialog = await screen.findByRole('dialog', { name: '回填中标结果' });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认回填' }));
    card = await screen.findByTestId('radar-conflict-card');
    expect(card.textContent).toContain('内容已下线');
    expect(card.textContent).toContain('这条商机已从平台删除');
    expect(f.transport.filtered('PUT', '/v1/opportunities/opp_1/stage')).toHaveLength(2);
  });

  it('stage write success refreshes only timeline once: new event appears, old timeline stays while loading, no extra detail GET, no duplicate submit', async () => {
    let detailCalls = 0;
    let timelineCalls = 0;
    let resolveRefresh: ((value: TenderRadarTransportResponse<unknown>) => void) | undefined;
    const oldEvent: TenderTimelineItem = {
      id: 'audit-old', kind: 'stage_changed', occurredAt: '2026-12-24T18:00:00+08:00', title: '旧事件', actorName: '张三', edited: false, visibility: 'team',
      payload: { from: 'lead', to: 'following', pausedFrom: false, pausedTo: false, rollback: false, tenderId: 'tender_1' },
    };
    const newEvent: TenderTimelineItem = {
      id: 'audit-new', kind: 'stage_changed', occurredAt: '2026-12-24T20:00:00+08:00', title: '阶段变更', actorName: '张三', edited: false, visibility: 'team',
      payload: { from: 'following', to: 'bidding', pausedFrom: false, pausedTo: false, rollback: false, tenderId: 'tender_1' },
    };
    const f = createFixture({ capability: readyCapability({ crm: true }) });
    baseRoutes(f.transport, (request) => {
      if (request.path === '/v1/opportunities' && request.method === 'GET') return json({ items: [LIST_A], page: { hasMore: false } });
      if (request.path === '/v1/opportunities/opp_1' && request.method === 'GET') {
        detailCalls += 1;
        return json({ ...DETAIL_ACTIVE, allowedNextStages: ['following', 'bidding'], adminRollbackStages: [], revision: 501 });
      }
      if (request.path === '/v1/opportunities/opp_1/timeline' && request.method === 'GET') {
        timelineCalls += 1;
        if (timelineCalls === 1) return json([oldEvent]);
        return new Promise<TenderRadarTransportResponse<unknown>>((resolve) => { resolveRefresh = resolve; });
      }
      if (request.path === '/v1/opportunities/opp_1/stage' && request.method === 'PUT') return json(WRITE_RESULT, 200, { etag: 'W/"502"' });
      return undefined;
    });
    f.renderSurface();
    await gotoFollowups();
    await screen.findByText('智慧城市一期');
    fireEvent.click(screen.getByText('智慧城市一期'));
    await screen.findByTestId('opp-header');
    await screen.findByText('旧事件');
    expect(detailCalls).toBe(1);
    expect(timelineCalls).toBe(1);
    fireEvent.click(screen.getByTestId('opp-stage-bidding'));
    const dialog = await screen.findByRole('dialog', { name: '更新跟进阶段' });
    const confirm = within(dialog).getByRole('button', { name: '确认更新' });
    fireEvent.click(confirm); fireEvent.click(confirm); fireEvent.click(confirm);
    await waitFor(() => expect(f.transport.filtered('PUT', '/v1/opportunities/opp_1/stage')).toHaveLength(1));
    await waitFor(() => expect(resolveRefresh).toBeTruthy());
    expect(timelineCalls).toBe(2);
    expect(detailCalls).toBe(1);
    // Old events stay visible while the post-write timeline refresh is in flight (no blank flash).
    expect(screen.getByText('旧事件')).toBeTruthy();
    expect(screen.queryByTestId('opp-timeline-empty')).toBeNull();
    await act(async () => { resolveRefresh?.(json([newEvent, oldEvent])); });
    await screen.findByText('阶段变更');
    expect(screen.getByTestId('opp-timeline').textContent).toContain('跟进 → 投标中');
    expect(screen.getByTestId('opp-stage-pill').textContent).toContain('投标中');
    expect(screen.getByTestId('opp-tender-tender_1').textContent).toContain('r502');
    expect(detailCalls).toBe(1);
    expect(timelineCalls).toBe(2);
    expect(f.transport.filtered('PUT', '/v1/opportunities/opp_1/stage')).toHaveLength(1);
    expect(f.transport.filtered('GET', '/v1/opportunities/opp_1').filter((r) => r.path === '/v1/opportunities/opp_1')).toHaveLength(1);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '更新跟进阶段' })).toBeNull());
  });

  it('post-write timeline refresh failure keeps old events + persistent retryable/closable error card, no auto retry or write replay', async () => {
    let timelineCalls = 0;
    let timelineMode: 'ok' | 'fail' | 'recovered' = 'ok';
    let putCalls = 0;
    const oldEvent: TenderTimelineItem = {
      id: 'audit-old', kind: 'stage_changed', occurredAt: '2026-12-24T18:00:00+08:00', title: '旧事件', actorName: '张三', edited: false, visibility: 'team',
      payload: { from: 'lead', to: 'following', pausedFrom: false, pausedTo: false, rollback: false, tenderId: 'tender_1' },
    };
    const recoveredEvent: TenderTimelineItem = {
      id: 'audit-recovered', kind: 'stage_changed', occurredAt: '2026-12-24T20:00:00+08:00', title: '恢复事件', actorName: '张三', edited: false, visibility: 'team',
      payload: { from: 'following', to: 'bidding', pausedFrom: false, pausedTo: false, rollback: false, tenderId: 'tender_1' },
    };
    const f = createFixture({ capability: readyCapability({ crm: true }) });
    baseRoutes(f.transport, (request) => {
      if (request.path === '/v1/opportunities' && request.method === 'GET') return json({ items: [LIST_A], page: { hasMore: false } });
      if (request.path === '/v1/opportunities/opp_1' && request.method === 'GET') return json({ ...DETAIL_ACTIVE, allowedNextStages: ['following', 'bidding', 'submitted'], adminRollbackStages: [], revision: 501 });
      if (request.path === '/v1/opportunities/opp_1/timeline' && request.method === 'GET') {
        timelineCalls += 1;
        if (timelineCalls === 1) return json([oldEvent]);
        if (timelineMode === 'fail') return json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'timeline down' } }, 503);
        if (timelineMode === 'recovered') return json([recoveredEvent]);
        return json([]);
      }
      if (request.path === '/v1/opportunities/opp_1/stage' && request.method === 'PUT') {
        putCalls += 1;
        return json(putCalls === 1 ? WRITE_RESULT : { ...WRITE_RESULT, revision: 503, stage: 'submitted', allowedNextStages: [] });
      }
      return undefined;
    });
    f.renderSurface();
    await gotoFollowups();
    await screen.findByText('智慧城市一期');
    fireEvent.click(screen.getByText('智慧城市一期'));
    await screen.findByText('旧事件');
    timelineMode = 'fail';
    fireEvent.click(screen.getByTestId('opp-stage-bidding'));
    let dialog = await screen.findByRole('dialog', { name: '更新跟进阶段' });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认更新' }));
    await waitFor(() => expect(putCalls).toBe(1));
    const card = await screen.findByTestId('opp-timeline-error');
    expect(card.textContent).toContain('时间线读取失败：');
    expect(screen.getByText('旧事件')).toBeTruthy();
    expect(screen.queryByTestId('opp-timeline-empty')).toBeNull();
    const callsAfterFailure = timelineCalls;
    await new Promise((resolve) => setTimeout(resolve, 30));
    // No auto retry, no automatic write replay.
    expect(timelineCalls).toBe(callsAfterFailure);
    expect(putCalls).toBe(1);
    timelineMode = 'recovered';
    fireEvent.click(within(card).getByRole('button', { name: '重试' }));
    await screen.findByText('恢复事件');
    expect(screen.queryByTestId('opp-timeline-error')).toBeNull();
    expect(timelineCalls).toBe(callsAfterFailure + 1);
    expect(putCalls).toBe(1);
    // A second failed post-write refresh has a manually closable card; events stay visible.
    timelineMode = 'fail';
    fireEvent.click(screen.getByTestId('opp-stage-submitted'));
    dialog = await screen.findByRole('dialog', { name: '更新跟进阶段' });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认更新' }));
    await waitFor(() => expect(putCalls).toBe(2));
    const card2 = await screen.findByTestId('opp-timeline-error');
    expect(screen.getByText('恢复事件')).toBeTruthy();
    fireEvent.click(within(card2).getByTestId('opp-timeline-error-close'));
    expect(screen.queryByTestId('opp-timeline-error')).toBeNull();
    expect(screen.getByText('恢复事件')).toBeTruthy();
    expect(putCalls).toBe(2);
  });

  it('archive success triggers exactly one timeline refresh showing opportunity_archived without a detail GET or duplicate submit', async () => {
    let timelineCalls = 0;
    let detailCalls = 0;
    const oldEvent: TenderTimelineItem = {
      id: 'audit-old', kind: 'stage_changed', occurredAt: '2026-12-24T18:00:00+08:00', title: '旧事件', actorName: '张三', edited: false, visibility: 'team',
      payload: { from: 'lead', to: 'following', pausedFrom: false, pausedTo: false, rollback: false, tenderId: 'tender_1' },
    };
    const archivedEvent: TenderTimelineItem = {
      id: 'audit-archive', kind: 'opportunity_archived', occurredAt: '2026-12-24T20:05:00+08:00', title: '商机归档', actorName: '张三', edited: false, visibility: 'team',
      payload: { reason: 'manual_abandoned', previousStage: 'following', archiveStateBefore: 'active', archiveStateAfter: 'archived', tenderId: 'tender_1' },
    };
    const f = createFixture({ capability: readyCapability({ crm: true }) });
    baseRoutes(f.transport, (request) => {
      if (request.path === '/v1/opportunities' && request.method === 'GET') return json({ items: [LIST_A], page: { hasMore: false } });
      if (request.path === '/v1/opportunities/opp_1' && request.method === 'GET') {
        detailCalls += 1;
        return json({ ...DETAIL_ACTIVE, allowedNextStages: ['following'], adminRollbackStages: [], revision: 501 });
      }
      if (request.path === '/v1/opportunities/opp_1/timeline' && request.method === 'GET') {
        timelineCalls += 1;
        return json(timelineCalls === 1 ? [oldEvent] : [archivedEvent, oldEvent]);
      }
      if (request.path === '/v1/opportunities/opp_1/archive' && request.method === 'POST') {
        return json({
          ...WRITE_RESULT, revision: 502, stage: 'following', archiveState: 'archived',
          archivedAt: '2026-12-24T20:05:00+08:00', archiveReason: 'manual_abandoned',
          allowedNextStages: ['won', 'lost'], adminRollbackStages: [],
        });
      }
      return undefined;
    });
    f.renderSurface();
    await gotoFollowups();
    await screen.findByText('智慧城市一期');
    fireEvent.click(screen.getByText('智慧城市一期'));
    await screen.findByText('旧事件');
    fireEvent.click(screen.getByTestId('opp-archive-button'));
    const dialog = await screen.findByRole('dialog', { name: '放弃并归档' });
    const confirm = within(dialog).getByRole('button', { name: '确认归档' });
    fireEvent.click(confirm); fireEvent.click(confirm); fireEvent.click(confirm);
    await waitFor(() => expect(f.transport.filtered('POST', '/v1/opportunities/opp_1/archive')).toHaveLength(1));
    await screen.findByTestId('opp-archive-banner');
    await waitFor(() => expect(timelineCalls).toBe(2));
    await screen.findByText('商机归档');
    expect(screen.getByTestId('opp-timeline').textContent).toContain('主动放弃');
    expect(detailCalls).toBe(1);
    expect(screen.queryByRole('dialog', { name: '放弃并归档' })).toBeNull();
  });

  it('concurrent write-triggered and manual timeline refreshes discard the stale out-of-order response', async () => {
    let detailCalls = 0;
    let timelineCalls = 0;
    let resolveStale: ((value: TenderRadarTransportResponse<unknown>) => void) | undefined;
    const oldEvent: TenderTimelineItem = {
      id: 'audit-old', kind: 'stage_changed', occurredAt: '2026-12-24T18:00:00+08:00', title: '旧事件', actorName: '张三', edited: false, visibility: 'team',
      payload: { from: 'lead', to: 'following', pausedFrom: false, pausedTo: false, rollback: false, tenderId: 'tender_1' },
    };
    const freshEvent: TenderTimelineItem = {
      id: 'audit-fresh', kind: 'stage_changed', occurredAt: '2026-12-24T20:10:00+08:00', title: '最新事件', actorName: '张三', edited: false, visibility: 'team',
      payload: { from: 'following', to: 'bidding', pausedFrom: false, pausedTo: false, rollback: false, tenderId: 'tender_1' },
    };
    const staleEvent: TenderTimelineItem = { ...oldEvent, id: 'audit-stale', title: '陈旧响应事件' };
    const f = createFixture({ capability: readyCapability({ crm: true }) });
    baseRoutes(f.transport, (request) => {
      if (request.path === '/v1/opportunities' && request.method === 'GET') return json({ items: [LIST_A], page: { hasMore: false } });
      if (request.path === '/v1/opportunities/opp_1' && request.method === 'GET') {
        detailCalls += 1;
        return json({ ...DETAIL_ACTIVE, allowedNextStages: ['following', 'bidding'], adminRollbackStages: [], revision: 501 });
      }
      if (request.path === '/v1/opportunities/opp_1/timeline' && request.method === 'GET') {
        timelineCalls += 1;
        if (timelineCalls === 1) return json([oldEvent]);
        if (timelineCalls === 2) return new Promise<TenderRadarTransportResponse<unknown>>((resolve) => { resolveStale = resolve; });
        return json([freshEvent, oldEvent]);
      }
      if (request.path === '/v1/opportunities/opp_1/stage' && request.method === 'PUT') return json(WRITE_RESULT);
      return undefined;
    });
    f.renderSurface();
    await gotoFollowups();
    await screen.findByText('智慧城市一期');
    fireEvent.click(screen.getByText('智慧城市一期'));
    await screen.findByText('旧事件');
    fireEvent.click(screen.getByTestId('opp-stage-bidding'));
    const dialog = await screen.findByRole('dialog', { name: '更新跟进阶段' });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认更新' }));
    await waitFor(() => expect(timelineCalls).toBe(2));
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await screen.findByText('最新事件');
    expect(detailCalls).toBe(2);
    expect(timelineCalls).toBe(3);
    await act(async () => { resolveStale?.(json([staleEvent])); });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByText('最新事件')).toBeTruthy();
    expect(screen.queryByText('陈旧响应事件')).toBeNull();
    expect(f.transport.filtered('PUT', '/v1/opportunities/opp_1/stage')).toHaveLength(1);
  });

  it('timeline 404 fixed copy; empty state only on success empty; retry keeps old content', async () => {
    let timelineMode: 'empty' | 'notfound' | 'error' = 'empty';
    const f = createFixture({ capability: readyCapability({ crm: true }) });
    baseRoutes(f.transport, (request) => {
      if (request.path === '/v1/opportunities' && request.method === 'GET') return json({ items: [LIST_A], page: { hasMore: false } });
      if (request.path === '/v1/opportunities/opp_1' && request.method === 'GET') return json(DETAIL_ACTIVE);
      if (request.path === '/v1/opportunities/opp_1/timeline' && request.method === 'GET') {
        if (timelineMode === 'notfound') return json({ error: { code: 'NOT_FOUND', message: 'missing' } }, 404);
        if (timelineMode === 'error') return json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'down' } }, 503);
        return json([]);
      }
      return undefined;
    });
    f.renderSurface();
    await gotoFollowups();
    await screen.findByText('智慧城市一期');
    fireEvent.click(screen.getByText('智慧城市一期'));
    await screen.findByText('还没有活动记录');
    timelineMode = 'notfound';
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await screen.findByText('这条商机的活动记录不存在或不可见');
    expect(document.body.textContent).not.toContain('时间线读取失败');
    expect(screen.queryByText('还没有活动记录')).toBeNull();
  });
});

describe('P2 CRM-A UI · accounts read + contacts write', () => {
  it('accounts list search q trim/block, row columns (0 counts), no pendingDuplicate/accountMatch; detail read aliases/opps/contacts with single write entry', async () => {
    const f = createFixture({ capability: readyCapability({ crm: true }) });
    baseRoutes(f.transport, (request) => {
      if (request.path === '/v1/opportunities' && request.method === 'GET') {
        if (request.query?.accountId === 'acc_1') return json({ items: [LIST_A], page: { hasMore: false } });
        return json({ items: [LIST_A], page: { hasMore: false } });
      }
      if (request.path === '/v1/accounts' && request.method === 'GET') {
        return json({ items: [{ id: 'acc_1', name: '某客户有限公司', creditCode: null, creditCodeMissing: true, aliasCount: 0, opportunityCount: 0, revision: 12, updatedAt: '2026-12-24T17:30:00+08:00', pendingDuplicate: true, accountMatch: 'exact_name' }], page: { hasMore: false } });
      }
      if (request.path === '/v1/accounts/acc_1' && request.method === 'GET') return json(ACCOUNT_DETAIL);
      if (request.path === '/v1/accounts/acc_1/contacts' && request.method === 'GET') return json({ items: [CONTACT_1], page: { hasMore: false } });
      if (request.path === '/v1/accounts/acc_1/contacts' && request.method === 'POST') return json({ ...CONTACT_1, id: 'ct_new', name: '王五', revision: 14, isPrimary: false, createdAt: '2026-12-24T18:00:00+08:00' }, 201);
      if (request.path === '/v1/contacts/ct_1' && request.method === 'PATCH') return json({ ...CONTACT_1, revision: 15, title: null, phone: null });
      return undefined;
    });
    f.renderSurface();
    const nav = await screen.findByTestId('crm-nav');
    fireEvent.click(within(nav).getByRole('tab', { name: '客户' }));
    await screen.findByText('某客户有限公司');
    expect(f.transport.filtered('GET', '/v1/accounts')[0]?.query).toEqual({ limit: 20 });
    const row = screen.getByTestId('account-row-acc_1');
    expect(row.textContent).toContain('统一社会信用代码缺失');
    expect(row.textContent).toContain('别名数：0');
    expect(row.textContent).toContain('关联跟进数：0');
    expect(document.body.textContent).not.toContain('疑似重复 ·');
    expect(document.body.textContent).not.toContain('exact_name');
    expect(screen.queryByRole('button', { name: /新建客户|编辑客户|合并/ })).toBeNull();
    // search trim / >128 block
    const search = screen.getByLabelText('搜索客户');
    fireEvent.change(search, { target: { value: '  某客户  ' } });
    await waitFor(() => expect(f.transport.filtered('GET', '/v1/accounts').at(-1)?.query).toEqual({ limit: 20, q: '某客户' }));
    const before = f.transport.filtered('GET', '/v1/accounts').length;
    fireEvent.change(search, { target: { value: '字'.repeat(129) } });
    await screen.findByText('搜索关键词不能超过 128 字');
    expect(f.transport.filtered('GET', '/v1/accounts')).toHaveLength(before);
    fireEvent.change(search, { target: { value: '' } });
    await waitFor(() => expect(f.transport.filtered('GET', '/v1/accounts')).toHaveLength(before + 1));
    // open detail
    fireEvent.click(screen.getByTestId('account-row-acc_1'));
    await screen.findByTestId('account-detail');
    expect(document.body.textContent).toContain('91310000123456789X');
    expect(document.body.textContent).toContain('某客户');
    expect(document.body.textContent).toContain('公告中的原始采购人名称保留在公告层，不因客户归并而改写。');
    expect(document.body.textContent).not.toContain('must-not-display');
    expect(document.body.textContent).not.toContain('疑似重复 ·');
    const contactsReq = f.transport.filtered('GET', '/v1/accounts/acc_1/contacts')[0]!;
    expect(contactsReq.query).toEqual({ limit: 50 });
    expect(contactsReq.query).not.toHaveProperty('cursor');
    const oppsReq = f.transport.filtered('GET', '/v1/opportunities').find((r) => r.query?.accountId === 'acc_1')!;
    expect(oppsReq.query).toEqual({ scope: 'all', accountId: 'acc_1', limit: 20 });
    expect(screen.queryByRole('button', { name: /编辑别名|删除别名|新增别名|删除联系人/ })).toBeNull();
    expect(screen.getByText('李四')).toBeTruthy();
    // create contact: capture account revision, body camelCase, append isPrimary=false sorted by createdAt, no second GET
    const contactGetCount = f.transport.filtered('GET', '/v1/accounts/acc_1/contacts').length;
    fireEvent.click(screen.getByTestId('contact-add-more'));
    let dialog = await screen.findByRole('dialog', { name: '添加联系人' });
    fireEvent.change(within(dialog).getByLabelText('姓名'), { target: { value: '王五' } });
    fireEvent.change(within(dialog).getByLabelText('电话'), { target: { value: '13900000000' } });
    const save = within(dialog).getByRole('button', { name: '保存' });
    fireEvent.click(save); fireEvent.click(save); fireEvent.click(save);
    await waitFor(() => expect(f.transport.filtered('POST', '/v1/accounts/acc_1/contacts')).toHaveLength(1));
    const post = f.transport.filtered('POST', '/v1/accounts/acc_1/contacts')[0]!;
    expect(post.json).toEqual({ name: '王五', phone: '13900000000', isPrimary: false });
    expect(post.headers['If-Match']).toBe('W/"12"');
    expect(post.idempotencyKey).toBeTruthy();
    expect(f.transport.filtered('GET', '/v1/accounts/acc_1/contacts')).toHaveLength(contactGetCount);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.body.textContent).toContain('王五');
    // edit contact: PATCH contact revision, cleared optional sends null, no second GET
    fireEvent.click(screen.getByTestId('contact-edit-ct_1'));
    dialog = await screen.findByRole('dialog', { name: '编辑联系人' });
    fireEvent.change(within(dialog).getByLabelText('职位'), { target: { value: '' } });
    const editSave = within(dialog).getByRole('button', { name: '保存' });
    fireEvent.click(editSave); fireEvent.click(editSave); fireEvent.click(editSave);
    await waitFor(() => expect(f.transport.filtered('PATCH', '/v1/contacts/ct_1')).toHaveLength(1));
    const patch = f.transport.filtered('PATCH', '/v1/contacts/ct_1')[0]!;
    expect(patch.headers['If-Match']).toBe('W/"13"');
    expect(patch.json).toMatchObject({ name: '李四', title: null, isPrimary: true });
    expect(f.transport.filtered('GET', '/v1/accounts/acc_1/contacts')).toHaveLength(contactGetCount);
    expect(f.transport.filtered('DELETE', '/v1/contacts/ct_1')).toHaveLength(0);
  });

  it('contacts 409 account current merges account, preserves form input, retries with updated revision + new key (strict If-Match); model upsert assertions', async () => {
    const f = createFixture({ capability: readyCapability({ crm: true }) });
    let accountRevision = 12;
    let accountName = '某客户有限公司';
    let contactPosts = 0;
    let accountCalls = 0;
    baseRoutes(f.transport, (request) => {
      if (request.path === '/v1/opportunities' && request.method === 'GET') return json({ items: [LIST_A], page: { hasMore: false } });
      if (request.path === '/v1/accounts' && request.method === 'GET') return json({ items: [{ id: 'acc_1', name: accountName, creditCode: null, creditCodeMissing: true, aliasCount: 1, opportunityCount: 1, revision: accountRevision, updatedAt: '2026-12-24T17:30:00+08:00' }], page: { hasMore: false } });
      if (request.path === '/v1/accounts/acc_1' && request.method === 'GET') {
        accountCalls += 1;
        return json({ ...ACCOUNT_DETAIL, name: accountName, revision: accountRevision });
      }
      if (request.path === '/v1/accounts/acc_1/contacts' && request.method === 'GET') return json({ items: [CONTACT_1], page: { hasMore: false } });
      if (request.path === '/v1/accounts/acc_1/contacts' && request.method === 'POST') {
        contactPosts += 1;
        const ifMatch = request.headers['If-Match'];
        if (ifMatch === 'W/"12"') {
          accountRevision = 15;
          accountName = '新客户名';
          return json({ error: { code: 'REVISION_CONFLICT', message: '资源已被更新', current: { id: 'acc_1', name: '新客户名', creditCode: null, revision: 15, updatedAt: '2026-12-24T22:00:00+08:00' } } }, 409);
        }
        if (ifMatch !== 'W/"15"') return json({ error: { code: 'REVISION_CONFLICT', message: '仍为旧版本', current: { id: 'acc_1', name: '新客户名', creditCode: null, revision: 15, updatedAt: '2026-12-24T22:00:00+08:00' } } }, 409);
        return json({ ...CONTACT_1, id: 'ct_2', name: '赵六', isPrimary: false, createdAt: '2026-12-24T20:00:00+08:00' }, 201);
      }
      if (request.path === '/v1/accounts/missing' && request.method === 'GET') return json({ error: { code: 'NOT_FOUND', message: 'missing' } }, 404);
      return undefined;
    });
    f.renderSurface();
    const nav = await screen.findByTestId('crm-nav');
    fireEvent.click(within(nav).getByRole('tab', { name: '客户' }));
    await screen.findByText('某客户有限公司');
    fireEvent.click(screen.getByTestId('account-row-acc_1'));
    await screen.findByTestId('account-detail');
    fireEvent.click(screen.getByTestId('contact-add-more'));
    const dialog = await screen.findByRole('dialog', { name: '添加联系人' });
    expect(dialog.querySelector('.crm-field-hint')?.textContent).toContain('姓名必填');
    fireEvent.change(within(dialog).getByLabelText('姓名'), { target: { value: '赵六' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    const card = await screen.findByTestId('radar-conflict-card');
    expect(card.textContent).toContain('最新版本 r15');
    expect(card.textContent).toContain('客户 新客户名');
    expect(document.body.textContent).toContain('新客户名');
    // failure keeps the modal + filled form visible
    const stillOpen = screen.getByRole('dialog', { name: '添加联系人' });
    expect((within(stillOpen).getByLabelText('姓名') as HTMLInputElement).value).toBe('赵六');
    expect(f.transport.filtered('POST', '/v1/accounts/acc_1/contacts')).toHaveLength(1);
    const firstKey = f.transport.filtered('POST', '/v1/accounts/acc_1/contacts')[0]?.idempotencyKey;
    // retry must use the current revision (r15) and a NEW key; old revision would 409 again
    const retry = within(stillOpen).getByTestId('contact-write-retry');
    fireEvent.click(retry);
    await waitFor(() => expect(f.transport.filtered('POST', '/v1/accounts/acc_1/contacts')).toHaveLength(2));
    const second = f.transport.filtered('POST', '/v1/accounts/acc_1/contacts')[1]!;
    expect(second.headers['If-Match']).toBe('W/"15"');
    expect(second.idempotencyKey).not.toBe(firstKey);
    expect(contactPosts).toBe(2);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    // account auto refresh <=1 did not refetch contacts list
    expect(f.transport.filtered('GET', '/v1/accounts/acc_1/contacts')).toHaveLength(1);
    expect(accountCalls).toBeGreaterThanOrEqual(1);
    // model applyContactWriteLocal semantics
    const base: Contact[] = [
      { ...CONTACT_1, id: 'ct_b', createdAt: '2026-12-24T20:00:00+08:00', isPrimary: false },
      { ...CONTACT_1, id: 'ct_a', createdAt: '2026-12-24T18:00:00+08:00', isPrimary: true },
    ];
    const appended = applyContactWriteLocal(base, { ...CONTACT_1, id: 'ct_c', createdAt: '2026-12-24T19:00:00+08:00', isPrimary: false });
    expect(appended.map((c) => c.id)).toEqual(['ct_a', 'ct_c', 'ct_b']);
    const primary = applyContactWriteLocal(base, { ...CONTACT_1, id: 'ct_new', createdAt: '2026-12-24T21:00:00+08:00', isPrimary: true });
    expect(primary.find((c) => c.id === 'ct_a')?.isPrimary).toBe(false);
    expect(primary.at(-1)?.id).toBe('ct_new');
  });

  it('contacts edit 409 contactCurrent merges row, preserves form, retries with updated contact revision + new key', async () => {
    const f = createFixture({ capability: readyCapability({ crm: true }) });
    let contactRevision = 13;
    let contactName = '李四';
    let patchCalls = 0;
    baseRoutes(f.transport, (request) => {
      if (request.path === '/v1/opportunities' && request.method === 'GET') return json({ items: [LIST_A], page: { hasMore: false } });
      if (request.path === '/v1/accounts' && request.method === 'GET') return json({ items: [{ id: 'acc_1', name: '某客户有限公司', creditCode: null, creditCodeMissing: true, aliasCount: 1, opportunityCount: 1, revision: 12, updatedAt: '2026-12-24T17:30:00+08:00' }], page: { hasMore: false } });
      if (request.path === '/v1/accounts/acc_1' && request.method === 'GET') return json(ACCOUNT_DETAIL);
      if (request.path === '/v1/accounts/acc_1/contacts' && request.method === 'GET') return json({ items: [{ ...CONTACT_1, name: contactName, revision: contactRevision }], page: { hasMore: false } });
      if (request.path === '/v1/contacts/ct_1' && request.method === 'PATCH') {
        patchCalls += 1;
        if (request.headers['If-Match'] === 'W/"13"') {
          contactRevision = 16;
          contactName = '李四改';
          return json({ error: { code: 'REVISION_CONFLICT', message: '资源已被更新', current: { id: 'ct_1', accountId: 'acc_1', name: '李四改', revision: 16, updatedAt: '2026-12-24T23:00:00+08:00' } } }, 409);
        }
        if (request.headers['If-Match'] !== 'W/"16"') return json({ error: { code: 'REVISION_CONFLICT', message: '旧版本', current: { id: 'ct_1', accountId: 'acc_1', name: '李四改', revision: 16, updatedAt: '2026-12-24T23:00:00+08:00' } } }, 409);
        return json({ ...CONTACT_1, name: '李四改', revision: 17, title: null, phone: null, updatedAt: '2026-12-24T23:10:00+08:00' });
      }
      return undefined;
    });
    f.renderSurface();
    const nav = await screen.findByTestId('crm-nav');
    fireEvent.click(within(nav).getByRole('tab', { name: '客户' }));
    await screen.findByText('某客户有限公司');
    fireEvent.click(screen.getByTestId('account-row-acc_1'));
    await screen.findByTestId('account-detail');
    const contactGetsBefore = f.transport.filtered('GET', '/v1/accounts/acc_1/contacts').length;
    fireEvent.click(screen.getByTestId('contact-edit-ct_1'));
    const dialog = await screen.findByRole('dialog', { name: '编辑联系人' });
    expect(dialog.querySelector('.crm-field-hint')?.textContent).toContain('失败时不会清空');
    fireEvent.change(within(dialog).getByLabelText('职位'), { target: { value: '' } });
    fireEvent.change(within(dialog).getByLabelText('电话'), { target: { value: '' } });
    const save = within(dialog).getByRole('button', { name: '保存' });
    fireEvent.click(save); fireEvent.click(save); fireEvent.click(save);
    await waitFor(() => expect(f.transport.filtered('PATCH', '/v1/contacts/ct_1')).toHaveLength(1));
    const card = await screen.findByTestId('radar-conflict-card');
    expect(card.textContent).toContain('最新版本 r16');
    expect(card.textContent).toContain('联系人 李四改');
    // form still open and values preserved; merged row shows new name
    expect((within(dialog).getByLabelText('姓名') as HTMLInputElement).value).toBe('李四');
    expect((within(dialog).getByLabelText('职位') as HTMLInputElement).value).toBe('');
    expect(document.body.textContent).toContain('李四改');
    const firstKey = f.transport.filtered('PATCH', '/v1/contacts/ct_1')[0]?.idempotencyKey;
    // clicking card retry uses new revision r16 + new key
    const retry = within(dialog).getByTestId('contact-write-retry');
    fireEvent.click(retry);
    await waitFor(() => expect(f.transport.filtered('PATCH', '/v1/contacts/ct_1')).toHaveLength(2));
    const second = f.transport.filtered('PATCH', '/v1/contacts/ct_1')[1]!;
    expect(second.headers['If-Match']).toBe('W/"16"');
    expect(second.idempotencyKey).not.toBe(firstKey);
    expect(second.json).toMatchObject({ title: null, phone: null });
    expect(patchCalls).toBe(2);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(f.transport.filtered('GET', '/v1/accounts/acc_1/contacts')).toHaveLength(contactGetsBefore);
  });

  it('new contact with ACCOUNT_CONFLICT preserves filled form (no silent clear)', async () => {
    const client = {
      getAccount: vi.fn(async () => ACCOUNT_DETAIL),
      listAccountContacts: vi.fn(async () => ({ items: [CONTACT_1], page: { hasMore: false } })),
      listOpportunities: vi.fn(async () => ({ items: [LIST_A], page: { hasMore: false } })),
      createAccountContact: vi.fn(async () => { throw new TenderRadarError('ACCOUNT_CONFLICT', 'account name or credit code already exists'); }),
    };
    render(<RadarAccounts client={client as unknown as TenderRadarClient} selectedAccountId="acc_1" offline={false} onSelectAccount={vi.fn()} onOpenOpportunity={vi.fn()} onForbidden={vi.fn()} />);
    await screen.findByTestId('account-detail');
    fireEvent.click(screen.getByTestId('contact-add-more'));
    const dialog = await screen.findByRole('dialog', { name: '添加联系人' });
    fireEvent.change(within(dialog).getByLabelText('姓名'), { target: { value: '保留草稿' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    await screen.findByText('客户保存失败');
    expect((within(dialog).getByLabelText('姓名') as HTMLInputElement).value).toBe('保留草稿');
    expect(client.createAccountContact).toHaveBeenCalledTimes(1);
  });
});

describe('P2 CRM-A UI review blockers · B1/B2/B4/B5', () => {
  it('B1: radar.css defines all P2 CRM classes with theme tokens and responsive container rules (no light-only hex in P2 block)', () => {
    const css = readFileSync(join(process.cwd(), 'apps/desktop/agents/tender-radar/surface/radar.css'), 'utf8');
    const required = [
      'crm-nav', 'crm-subnav', 'crm-opportunities', 'crm-accounts', 'crm-opportunity-detail',
      'crm-opportunity-toolbar', 'crm-table', 'crm-field-hint', 'crm-banner', 'crm-info-section',
      'crm-contact-row', 'opportunity-detail-card', 'opportunity-stage-card', 'opportunity-result-card',
      'opportunity-tenders-card', 'opportunity-contacts-card', 'opportunity-bid-card', 'opportunity-timeline-card',
      'opportunity-archive-banner', 'opportunity-match-hint', 'stage-actions', 'stage-rollback-group',
      'tender-card', 'contact-row', 'opp-row', 'change-feed', 'local-contacts',
    ];
    for (const cls of required) expect(css, `missing CSS for .${cls}`).toContain(`.${cls}`);
    const p2Block = css.slice(css.indexOf('/* P2 CRM-A surface'));
    expect(p2Block.length).toBeGreaterThan(500);
    expect(p2Block).toMatch(/var\(--(?:surface|border|text|primary|red|amber|accent)/);
    expect(p2Block).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(p2Block).toContain('@container (max-width:1080px)');
    expect(p2Block).toContain('@container (max-width:900px)');
    // Every static class used by the new P2 components must have a CSS rule.
    const files = [
      'apps/desktop/agents/tender-radar/surface/components/radar-opportunities.tsx',
      'apps/desktop/agents/tender-radar/surface/components/radar-opportunity-detail.tsx',
      'apps/desktop/agents/tender-radar/surface/components/radar-accounts.tsx',
    ];
    const used = new Set<string>();
    for (const file of files) {
      const source = readFileSync(join(process.cwd(), file), 'utf8');
      for (const match of source.matchAll(/className="([^"]+)"/g)) {
        for (const cls of match[1]!.split(/\s+/)) if (cls && !cls.includes('$') && !cls.includes('{')) used.add(cls);
      }
    }
    for (const cls of used) expect(css, `missing CSS rule for .${cls}`).toContain(`.${cls}`);
  });

  it('B2: non-empty opportunity list refresh failure keeps loaded rows, shows closable error; retry success updates list', async () => {
    let mode: 'ok' | 'fail' = 'ok';
    let listCalls = 0;
    const f = createFixture({ capability: readyCapability({ crm: true }) });
    baseRoutes(f.transport, (request) => {
      if (request.path === '/v1/opportunities' && request.method === 'GET') {
        listCalls += 1;
        if (mode === 'fail') return json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'down' } }, 503);
        if (listCalls === 1) return json({ items: [LIST_A], page: { hasMore: false } });
        return json({ items: [{ ...LIST_B, title: '刷新后机会' }], page: { hasMore: false } });
      }
      return undefined;
    });
    f.renderSurface();
    await gotoFollowups();
    await screen.findByText('智慧城市一期');
    mode = 'fail';
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await screen.findByTestId('crm-opportunities-error');
    expect(screen.getByText('智慧城市一期')).toBeTruthy();
    expect(screen.queryByTestId('crm-opportunities-empty')).toBeNull();
    expect(screen.getByTestId('crm-opportunities-error').textContent).toContain('跟进读取失败：');
    expect(screen.getByTestId('crm-opportunities-error').textContent?.match(/跟进读取失败：/g)).toHaveLength(1);
    fireEvent.click(screen.getByTestId('crm-opportunities-error-close'));
    expect(screen.queryByTestId('crm-opportunities-error')).toBeNull();
    expect(screen.getByText('智慧城市一期')).toBeTruthy();
    mode = 'ok';
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await screen.findByText('刷新后机会');
    expect(screen.queryByTestId('crm-opportunities-error')).toBeNull();
  });

  it('B2: opportunity detail + timeline refresh failure keeps previous detail/events; closable errors; retry success updates both', async () => {
    let fail = false;
    let timelineCalls = 0;
    const f = createFixture({ capability: readyCapability({ crm: true }) });
    baseRoutes(f.transport, (request) => {
      if (request.path === '/v1/opportunities' && request.method === 'GET') return json({ items: [LIST_A], page: { hasMore: false } });
      if (request.path === '/v1/opportunities/opp_1' && request.method === 'GET') {
        if (fail) return json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'detail down' } }, 503);
        if (timelineCalls >= 2) return json({ ...DETAIL_ACTIVE, title: '刷新后机会详情', allowedNextStages: ['bidding'] });
        return json(DETAIL_ACTIVE);
      }
      if (request.path === '/v1/opportunities/opp_1/timeline' && request.method === 'GET') {
        timelineCalls += 1;
        if (fail) return json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'timeline down' } }, 503);
        if (timelineCalls >= 2) return json([{ id: 'audit-new', kind: 'stage_changed', occurredAt: '2026-12-25T10:00:00+08:00', title: '新时间线事件', edited: false, visibility: 'team', payload: { from: 'following', to: 'bidding', pausedFrom: false, pausedTo: false, rollback: false, tenderId: 'tender_1' } }]);
        return json(TIMELINE_EVENTS);
      }
      return undefined;
    });
    f.renderSurface();
    await gotoFollowups();
    await screen.findByText('智慧城市一期');
    fireEvent.click(screen.getByText('智慧城市一期'));
    await screen.findByTestId('opp-header');
    await screen.findByText('商机归档');
    fail = true;
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await screen.findByTestId('opp-detail-error-card');
    await screen.findByTestId('opp-timeline-error');
    expect(screen.getByTestId('opp-header').textContent).toContain('智慧城市一期');
    expect(screen.getByText('商机归档')).toBeTruthy();
    expect(screen.queryByTestId('opp-timeline-empty')).toBeNull();
    expect(screen.getByTestId('opp-detail-error-card').textContent?.match(/跟进读取失败：/g)).toHaveLength(1);
    expect(screen.getByTestId('opp-timeline-error').textContent?.match(/时间线读取失败：/g)).toHaveLength(1);
    fireEvent.click(screen.getByTestId('opp-detail-error-close'));
    expect(screen.queryByTestId('opp-detail-error-card')).toBeNull();
    // timeline retry while old events are loaded: failure keeps old content; success replaces with server list.
    fail = false;
    fireEvent.click(within(screen.getByTestId('opp-timeline-error')).getByRole('button', { name: '重试' }));
    await screen.findByText('新时间线事件');
    expect(screen.queryByTestId('opp-timeline-error')).toBeNull();
    expect(screen.queryByText('商机归档')).toBeNull();
    expect(screen.getByTestId('opp-header').textContent).toContain('智慧城市一期');
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await screen.findByText('刷新后机会详情');
    expect(screen.queryByText('商机归档')).toBeNull();
    expect(screen.queryByTestId('opp-detail-error-card')).toBeNull();
    expect(screen.queryByTestId('opp-timeline-error')).toBeNull();
  });

  it('B2: accounts list/detail/contacts/opportunities refresh failure keeps data and errors closable; refresh issues one contacts/opps GET each', async () => {
    let fail = false;
    let updated = false;
    const f = createFixture({ capability: readyCapability({ crm: true }) });
    baseRoutes(f.transport, (request) => {
      if (request.path === '/v1/opportunities' && request.method === 'GET') {
        if (request.query?.accountId === 'acc_1') {
          if (fail) return json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'opps down' } }, 503);
          if (updated) return json({ items: [{ ...LIST_A, title: '刷新后关联机会' }], page: { hasMore: false } });
          return json({ items: [LIST_A], page: { hasMore: false } });
        }
        return json({ items: [LIST_A], page: { hasMore: false } });
      }
      if (request.path === '/v1/accounts' && request.method === 'GET') {
        if (fail) return json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'accounts down' } }, 503);
        return json({ items: [{ id: 'acc_1', name: updated ? '刷新后客户' : '某客户有限公司', creditCode: null, creditCodeMissing: true, aliasCount: 1, opportunityCount: 1, revision: 12, updatedAt: '2026-12-24T17:30:00+08:00' }], page: { hasMore: false } });
      }
      if (request.path === '/v1/accounts/acc_1' && request.method === 'GET') {
        if (fail) return json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'account down' } }, 503);
        return json({ ...ACCOUNT_DETAIL, name: updated ? '刷新后客户' : '某客户有限公司' });
      }
      if (request.path === '/v1/accounts/acc_1/contacts' && request.method === 'GET') {
        if (fail) return json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'contacts down' } }, 503);
        return json({ items: updated ? [{ ...CONTACT_1, name: '刷新后联系人' }] : [CONTACT_1], page: { hasMore: false } });
      }
      return undefined;
    });
    f.renderSurface();
    const nav = await screen.findByTestId('crm-nav');
    fireEvent.click(within(nav).getByRole('tab', { name: '客户' }));
    await screen.findByText('某客户有限公司');
    fail = true;
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await screen.findByTestId('accounts-error-card');
    expect(screen.getByText('某客户有限公司')).toBeTruthy();
    expect(screen.queryByText('还没有客户')).toBeNull();
    fireEvent.click(screen.getByTestId('accounts-error-close'));
    expect(screen.queryByTestId('accounts-error-card')).toBeNull();
    expect(screen.getByText('某客户有限公司')).toBeTruthy();
    fail = false;
    fireEvent.click(screen.getByTestId('account-row-acc_1'));
    await screen.findByTestId('account-detail');
    await screen.findByText('李四');
    await screen.findByText('智慧城市一期');
    const contactGetsBefore = f.transport.filtered('GET', '/v1/accounts/acc_1/contacts').length;
    const oppGetsBefore = f.transport.filtered('GET', '/v1/opportunities').filter((r) => r.query?.accountId === 'acc_1').length;
    fail = true;
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await screen.findByTestId('account-error-card');
    await screen.findByTestId('account-contacts-error');
    await screen.findByTestId('account-opps-error');
    expect(document.body.textContent).toContain('某客户有限公司');
    expect(document.body.textContent).toContain('李四');
    expect(document.body.textContent).toContain('智慧城市一期');
    expect(screen.queryByTestId('account-contacts-empty')).toBeNull();
    expect(screen.queryByTestId('account-opps-empty')).toBeNull();
    expect(f.transport.filtered('GET', '/v1/accounts/acc_1/contacts')).toHaveLength(contactGetsBefore + 1);
    expect(f.transport.filtered('GET', '/v1/opportunities').filter((r) => r.query?.accountId === 'acc_1')).toHaveLength(oppGetsBefore + 1);
    fail = false;
    updated = true;
    // clear all three closable error cards, old content stays until refresh succeeds
    for (const button of [...screen.getAllByRole('button', { name: '关闭' })]) fireEvent.click(button);
    expect(document.body.textContent).toContain('某客户有限公司');
    expect(screen.queryByTestId('account-error-card')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await screen.findByText('刷新后客户');
    await screen.findByText('刷新后联系人');
    await screen.findByText('刷新后关联机会');
  });

  it('B5: accountId=null shows fixed contact prompt with 0 contact requests; capability_unknown shows no P2 nav and 0 P2 requests', async () => {
    const f = createFixture({ capability: readyCapability({ crm: true }) });
    baseRoutes(f.transport, (request) => {
      if (request.path === '/v1/opportunities' && request.method === 'GET') return json({ items: [LIST_A, LIST_B], page: { hasMore: false } });
      if (request.path === '/v1/opportunities/opp_2' && request.method === 'GET') return json({ ...DETAIL_ACTIVE, id: 'opp_2', opportunityId: 'opp_2', title: '未关联机会', primaryTenderId: 'tender_2', tenderId: 'tender_2', accountId: null, account: null, accountName: null, accountMatch: null, creditCodeMissing: false, contacts: [], tenders: [{ id: 'tender_2', title: '未关联机会', isPrimary: true, archiveState: 'active', stage: 'lead', paused: false, revision: 1 }] });
      if (request.path === '/v1/opportunities/opp_2/timeline' && request.method === 'GET') return json([]);
      return undefined;
    });
    const view = f.renderSurface();
    await gotoFollowups();
    await screen.findByText('未关联机会');
    fireEvent.click(screen.getByText('未关联机会'));
    await screen.findByTestId('opp-header');
    expect(screen.getByText('该跟进尚未关联客户，暂不能添加联系人')).toBeTruthy();
    const contacts = screen.getByTestId('opp-contacts');
    expect(within(contacts).queryByRole('button', { name: /添加联系人|编辑|删除/ })).toBeNull();
    expect(f.transport.filtered('GET', '/v1/accounts')).toHaveLength(0);
    expect(f.transport.filtered('GET', '/v1/contacts')).toHaveLength(0);
    expect(f.transport.requests.filter((r) => r.path.endsWith('/contacts'))).toHaveLength(0);
    view.unmount();
    // capability_unknown
    const unknown = createFixture({ capability: { state: 'capability_unknown', legacy: false, confirmed: false, enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false } } });
    baseRoutes(unknown.transport, () => undefined);
    unknown.renderSurface();
    await screen.findByRole('heading', { level: 1, name: '招标公告' });
    expect(screen.queryByTestId('crm-nav')).toBeNull();
    expect(unknown.transport.filtered('GET', '/v1/opportunities')).toHaveLength(0);
    expect(unknown.transport.filtered('GET', '/v1/accounts')).toHaveLength(0);
  });
});

describe('P2 CRM-A UI · old write additive top-level & helpers', () => {
  it('applyWriteLifecycle merges additive eight fields onto top-level Tender without touching P1 archiveReason whitelist', () => {
    const item = { id: 'T-1', title: 't', archiveReason: null } as unknown as Tender;
    const next = applyWriteLifecycle(item, {
      revision: 9,
      opportunityId: 'opp_1', stage: 'following', paused: true,
      allowedNextStages: ['bidding'], adminRollbackStages: [], accountId: 'acc_1',
      accountMatch: 'exact_credit', creditCodeMissing: false, archiveReason: 'manual',
    } as never);
    expect(next).toMatchObject({ revision: 9, opportunityId: 'opp_1', stage: 'following', paused: true, allowedNextStages: ['bidding'], accountId: 'acc_1', accountMatch: 'exact_credit', archiveReason: 'manual' });
    const minimal = applyWriteLifecycle(item, { revision: 10, released: true, archiveReason: 'active' } as never);
    expect(minimal).not.toHaveProperty('opportunityId');
    expect(minimal).not.toHaveProperty('accountId');
    expect(minimal).not.toHaveProperty('stage');
    expect(applyContactWriteLocal).toBeDefined();
    expect(buildOpportunityTimeline([{ id: 'audit-9', kind: 'mystery', occurredAt: 't', title: 'raw', } as TenderTimelineItem])[0]).toMatchObject({ id: 'audit-9', title: '其他动态' });
  });
});

describe('P2 CRM-A UI review blockers · B4 offline & additive handlers', () => {
  const detailClient = (over: Record<string, unknown> = {}) => ({
    getOpportunity: vi.fn(async () => DETAIL_ACTIVE),
    getOpportunityTimeline: vi.fn(async () => TIMELINE_EVENTS),
    updateOpportunityStage: vi.fn(async () => WRITE_RESULT),
    archiveOpportunity: vi.fn(async () => WRITE_RESULT),
    ...over,
  }) as unknown as TenderRadarClient;

  it('offline write attempts 0 requests; 400 INVALID_ARGS shows message under input + crm-field-hint', async () => {
    const update = vi.fn()
      .mockRejectedValueOnce(new TenderRadarError('VALIDATION_ERROR', '提交的内容不符合要求：stage note invalid'))
      .mockRejectedValueOnce(new TenderRadarError('INVALID_ARGS' as never, '空 stage 非法'));
    const client = detailClient({ updateOpportunityStage: update });
    const base = { client, opportunityId: 'opp_1', offline: false, onBack: vi.fn(), onOpenAccount: vi.fn(), onOpenTender: vi.fn(), onForbidden: vi.fn() };
    const view = render(<RadarOpportunityDetail {...base} />);
    await screen.findByTestId('opp-header');
    fireEvent.click(screen.getByTestId('opp-stage-following'));
    let dialog = await screen.findByRole('dialog', { name: '更新跟进阶段' });
    expect(dialog.querySelector('.crm-field-hint')?.textContent).toContain('阶段目标只按服务端允许项提交');
    // Offline: confirm is blocked before write gate/transport (0 requests) and shows a local validation hint.
    view.rerender(<RadarOpportunityDetail {...base} offline />);
    fireEvent.click(within(dialog).getByRole('button', { name: '确认更新' }));
    expect((await within(dialog).findByTestId('opp-modal-error')).textContent).toContain('当前离线，联网后才能提交');
    expect(update).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    view.rerender(<RadarOpportunityDetail {...base} offline={false} />);
    // 400 VALIDATION_ERROR message shown in persistent card (no auto replay)
    fireEvent.click(screen.getByTestId('opp-stage-following'));
    dialog = await screen.findByRole('dialog', { name: '更新跟进阶段' });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认更新' }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    let card = await screen.findByTestId('radar-conflict-card');
    expect(card.textContent).toContain('提交的内容不符合要求：stage note invalid');
    fireEvent.click(within(card).getByTestId('conflict-close'));
    // raw INVALID_ARGS gate message also surfaces, never silent
    fireEvent.click(screen.getByTestId('opp-stage-following'));
    dialog = await screen.findByRole('dialog', { name: '更新跟进阶段' });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认更新' }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    card = await screen.findByTestId('radar-conflict-card');
    expect(card.textContent).toContain('空 stage 非法');
    expect(screen.queryByRole('dialog', { name: '更新跟进阶段' })).toBeNull();
  });

  it('offline retry/write buttons are disabled with offline title and issue 0 requests (detail + contacts)', async () => {
    const update = vi.fn()
      .mockRejectedValueOnce(new TenderRadarError('SERVICE_UNAVAILABLE', 'down'))
      .mockResolvedValue(WRITE_RESULT);
    const client = detailClient({ updateOpportunityStage: update });
    const base = { client, opportunityId: 'opp_1', offline: false, onBack: vi.fn(), onOpenAccount: vi.fn(), onOpenTender: vi.fn(), onForbidden: vi.fn() };
    const view = render(<RadarOpportunityDetail {...base} />);
    await screen.findByTestId('opp-header');
    fireEvent.click(screen.getByTestId('opp-stage-following'));
    const dialog = await screen.findByRole('dialog', { name: '更新跟进阶段' });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认更新' }));
    const card = await screen.findByTestId('radar-conflict-card');
    expect(update).toHaveBeenCalledTimes(1);
    view.rerender(<RadarOpportunityDetail {...base} offline />);
    const stageButton = screen.getByTestId('opp-stage-bidding') as HTMLButtonElement;
    expect(stageButton.disabled).toBe(true);
    expect(stageButton.getAttribute('title')).toBe('当前离线，联网后才能提交');
    const retry = within(card).getByTestId('opp-write-retry') as HTMLButtonElement;
    expect(retry.disabled).toBe(true);
    expect(retry.getAttribute('title')).toBe('当前离线，联网后才能提交');
    fireEvent.click(retry);
    expect(update).toHaveBeenCalledTimes(1);
    view.unmount();

    const updateContact = vi.fn()
      .mockRejectedValueOnce(new TenderRadarError('SERVICE_UNAVAILABLE', 'down'))
      .mockResolvedValue({ ...CONTACT_1, revision: 15, title: '新职位' });
    const createContact = vi.fn(async () => ({ ...CONTACT_1, id: 'ct_9' }));
    const accountClient = {
      getAccount: vi.fn(async () => ACCOUNT_DETAIL),
      listAccountContacts: vi.fn(async () => ({ items: [CONTACT_1], page: { hasMore: false } })),
      listOpportunities: vi.fn(async () => ({ items: [LIST_A], page: { hasMore: false } })),
      updateContact,
      createAccountContact: createContact,
    } as unknown as TenderRadarClient;
    const accountProps = { client: accountClient, selectedAccountId: 'acc_1', offline: false, onSelectAccount: vi.fn(), onOpenOpportunity: vi.fn(), onForbidden: vi.fn() };
    const accountView = render(<RadarAccounts {...accountProps} />);
    await screen.findByTestId('account-detail');
    fireEvent.click(screen.getByTestId('contact-edit-ct_1'));
    const editDialog = await screen.findByRole('dialog', { name: '编辑联系人' });
    fireEvent.click(within(editDialog).getByRole('button', { name: '保存' }));
    await screen.findByTestId('radar-conflict-card');
    expect(updateContact).toHaveBeenCalledTimes(1);
    accountView.rerender(<RadarAccounts {...accountProps} offline />);
    const addButton = screen.getByTestId('contact-add-more') as HTMLButtonElement;
    expect(addButton.disabled).toBe(true);
    expect(addButton.getAttribute('title')).toBe('当前离线，联网后才能提交');
    const saveButton = within(editDialog).getByRole('button', { name: '保存' }) as HTMLButtonElement;
    expect(saveButton.disabled).toBe(true);
    const contactRetry = within(editDialog).getByTestId('contact-write-retry') as HTMLButtonElement;
    expect(contactRetry.disabled).toBe(true);
    expect(contactRetry.getAttribute('title')).toBe('当前离线，联网后才能提交');
    fireEvent.click(contactRetry); fireEvent.click(saveButton);
    expect(updateContact).toHaveBeenCalledTimes(1);
    expect(createContact).not.toHaveBeenCalled();
    accountView.unmount();
    render(<RadarAccounts {...accountProps} offline />);
    await screen.findByTestId('account-detail');
    expect((screen.getByTestId('contact-add-more') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('contact-add-more').getAttribute('title')).toBe('当前离线，联网后才能提交');
    fireEvent.click(screen.getByTestId('contact-add-more'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('DELETE /v1/tenders/:id/claim additive response merges top-level Tender fields, clears owner immediately (claim removed; accountMatch hint surfaces; old owner name gone; GET detail agrees)', async () => {
    const tender = {
      id: 'T-1', title: '带认领公告', kind: 'announcement', buyer: '采购人', region: '深圳', category: '直饮水',
      publishedAt: '2026-12-01T00:00:00+08:00', updatedAt: '2026-12-02T00:00:00+08:00', version: 1,
      contentVersion: 1, attachmentsVersion: 1, revision: 5, archiveState: 'active', archivedAt: null, archiveReason: null,
      sources: [], summary: '', hasDetail: false, privacy: 'team', opportunityId: 'opp_1', stage: 'following', paused: false,
      claim: { userId: 'u1', userName: '张三', claimedAt: '2026-12-24T18:00:00+08:00' },
      followUp: { status: 'following', ownerUserId: 'u1', ownerName: '张三', updatedAt: '2026-12-02T00:00:00+08:00' },
    };
    let released = false;
    const releasedOpp = {
      ...LIST_A, id: 'opp_1', opportunityId: 'opp_1', primaryTenderId: 'T-1', tenderId: 'T-1', title: '带认领公告',
      stage: 'following', paused: false, status: 'following', archiveState: 'active',
      ownerId: null, ownerName: null, accountId: 'acc_1', accountName: '某客户有限公司', revision: 6,
    };
    const releasedDetail = {
      ...DETAIL_ACTIVE, ...releasedOpp, archivedAt: null, archiveReason: null,
      accountMatch: null, creditCodeMissing: false, contacts: [],
      tenders: [{ id: 'T-1', title: '带认领公告', isPrimary: true, archiveState: 'active', stage: 'following', paused: false, revision: 6 }],
      allowedNextStages: ['bidding'], adminRollbackStages: [],
    };
    const f = createFixture({ capability: readyCapability({ crm: true }) });
    baseRoutes(f.transport, (request) => {
      if (request.path === '/v1/opportunities' && request.method === 'GET') return json({ items: [releasedOpp], page: { hasMore: false } });
      if (request.path === '/v1/opportunities/opp_1' && request.method === 'GET') return json(releasedDetail);
      if (request.path === '/v1/opportunities/opp_1/timeline' && request.method === 'GET') return json([]);
      if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [released ? { ...tender, claim: undefined, followUp: { status: 'following', updatedAt: '2026-12-02T00:00:00+08:00' } } : tender], page: { hasMore: false } });
      if (request.path === '/v1/tenders/T-1' && request.method === 'GET') {
        return json(released
          ? { ...tender, claim: undefined, followUp: { status: 'following', updatedAt: '2026-12-02T00:00:00+08:00' }, attachments: [], versions: [] }
          : { ...tender, attachments: [], versions: [] });
      }
      if (request.path === '/v1/tenders/T-1/timeline' && request.method === 'GET') return json([]);
      if (request.path === '/v1/tenders/T-1/similar' && request.method === 'GET') return json({ items: [], page: { hasMore: false, total: 0 } });
      if (request.path === '/v1/tenders/T-1/document' && request.method === 'GET') return json({ tenderId: 'T-1', pages: [] });
      if (request.path === '/v1/tenders/T-1/claim' && request.method === 'DELETE') {
        released = true;
        return json({
          released: true, opportunityId: 'opp_1', stage: 'following', paused: false,
          allowedNextStages: ['bidding'], adminRollbackStages: [], accountId: 'acc_1',
          accountMatch: 'exact_credit', creditCodeMissing: false,
          revision: 6, contentVersion: 1, attachmentsVersion: 1, archiveState: 'active', archivedAt: null, archiveReason: null,
        });
      }
      return undefined;
    });
    f.renderSurface();
    const nav = await screen.findByTestId('crm-nav');
    fireEvent.click(within(nav).getByRole('tab', { name: '招标公告' }));
    await screen.findByText('带认领公告');
    fireEvent.click(screen.getByText('带认领公告'));
    await screen.findByTestId('claim-toggle');
    expect(screen.getByTestId('claim-toggle').textContent).toContain('取消认领');
    expect((document.querySelector('[data-who="claim"]') as HTMLElement).textContent).toContain('张三');
    const detailGetsBefore = f.transport.requests.filter((r) => r.method === 'GET' && r.path === '/v1/tenders/T-1').length;
    fireEvent.click(screen.getByTestId('claim-toggle'));
    const dialog = await screen.findByRole('dialog', { name: '取消认领' });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认取消' }));
    await waitFor(() => expect(f.transport.filtered('DELETE', '/v1/tenders/T-1/claim')).toHaveLength(1));
    await waitFor(() => expect(screen.getByTestId('claim-toggle').textContent).toContain('认领并跟进'));
    // Release clears local claim + followUp owner immediately; no stale owner name remains on screen.
    const who = document.querySelector('[data-who="claim"]') as HTMLElement;
    expect(who.textContent).toContain('未认领');
    expect(document.body.textContent).not.toContain('张三');
    // Release clears local state from the write response, without a follow-up GET detail.
    expect(f.transport.requests.filter((r) => r.method === 'GET' && r.path === '/v1/tenders/T-1')).toHaveLength(detailGetsBefore);
    const hint = await screen.findByTestId('detail-match-hint');
    expect(hint.textContent).toContain('客户按统一社会信用代码精确匹配');
    // P2 opportunity list/detail fetched after release also show unclaimed (no stale owner).
    fireEvent.click(within(nav).getByRole('tab', { name: '我的跟进' }));
    const row = await screen.findByTestId('opportunity-row-opp_1');
    expect(row.textContent).toContain('未认领');
    expect(row.textContent).not.toContain('张三');
    fireEvent.click(row);
    await screen.findByTestId('opp-header');
    expect(screen.getByTestId('opp-header').textContent).toContain('负责人：未认领');
  });
});

describe('P2 CRM-A UI review blockers · account switch isolation', () => {
  it('account-changed clears previous account view and ignores late old-account list responses', async () => {
    let switched = false;
    let releaseFirst: ((value: TenderRadarTransportResponse<unknown>) => void) | undefined;
    const f = createFixture({ capability: readyCapability({ crm: true }) });
    baseRoutes(f.transport, (request) => {
      if (request.path === '/v1/opportunities' && request.method === 'GET') {
        if (!switched) {
          return new Promise<TenderRadarTransportResponse<unknown>>((resolve) => {
            releaseFirst = () => resolve(json({ items: [{ ...LIST_A, title: 'A账号机会' }], page: { hasMore: false } }));
          });
        }
        return json({ items: [{ ...LIST_B, title: 'B账号机会' }], page: { hasMore: false } });
      }
      return undefined;
    });
    f.renderSurface();
    await gotoFollowups();
    await waitFor(() => expect(releaseFirst).toBeTruthy());
    await act(async () => {
      switched = true;
      f.emit('radar-cache-changed', { reason: 'account-changed' });
    });
    await waitFor(() => expect(within(screen.getByTestId('crm-nav')).getByRole('tab', { name: '招标公告' }).getAttribute('aria-selected')).toBe('true'));
    fireEvent.click(within(screen.getByTestId('crm-nav')).getByRole('tab', { name: '我的跟进' }));
    await screen.findByText('B账号机会');
    await act(async () => {
      releaseFirst?.(json({ items: [{ ...LIST_A, title: 'A账号机会' }], page: { hasMore: false } }));
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByText('B账号机会')).toBeTruthy();
    expect(screen.queryByText('A账号机会')).toBeNull();
  });
});
