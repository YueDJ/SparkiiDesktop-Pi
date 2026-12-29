import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TenderRadarTransport, TenderRadarTransportRequest, TenderRadarTransportResponse } from '../../../packages/connectors/src/tender-radar/index.js';
import TenderRadarSurface from '../agents/tender-radar/surface/index.js';
import { ApprovalInboxProvider } from '../src/trust/ApprovalInbox.js';
import { RadarApi } from '../agents/tender-radar/surface/api-client.js';
import { PersonalStore } from '../agents/tender-radar/surface/personal-store.js';
import { normalizeSource, type ProjectFile } from '../shared/bid-project/project-store.js';
import { importTenderHandoff } from '../shared/bid-project/tender-handoff.js';
import type { AgentSurfaceProps } from '../src/surface/contract.js';
import type { RadarCapabilitySnapshotLike } from '../agents/tender-radar/surface/capability-gates.js';
import { installMemoryStorage } from './fixtures/memory-storage.js';

const noopActions: AgentSurfaceProps['actions'] = {
  newSession: vi.fn(), openSession: vi.fn(), startWorkflow: vi.fn(), review: vi.fn(),
  requestExport: vi.fn(), chooseDocument: vi.fn(), readDocumentBytes: vi.fn(),
};
const props: AgentSurfaceProps = {
  agent: { id: 'tender-radar', name: '招标雷达', surfaceType: 'custom' },
  sessionId: null, mode: 'live', session: { entries: [], streaming: false, meta: {} }, actions: noopActions,
};
class StubTransport implements TenderRadarTransport {
  requests: TenderRadarTransportRequest[] = [];
  handler: (request: TenderRadarTransportRequest) => Promise<TenderRadarTransportResponse<unknown>> =
    async () => json({ error: { code: 'NOT_FOUND', message: 'unhandled' } }, 404);
  async request<T>(request: TenderRadarTransportRequest): Promise<TenderRadarTransportResponse<T>> {
    this.requests.push(request);
    return await this.handler(request) as TenderRadarTransportResponse<T>;
  }
  subscribe(): AsyncIterable<never> { return (async function* () {})(); }
}
function json(data: unknown, status = 200): TenderRadarTransportResponse<unknown> {
  return { status, headers: { 'content-type': 'application/json' }, data };
}
const READY: RadarCapabilitySnapshotLike = {
  state: 'ready', legacy: false, confirmed: true,
  enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false, crm: true },
};

const DETAIL_MULTI = {
  id: 'opp_1', opportunityId: 'opp_1', primaryTenderId: 'tender_1', tenderId: 'tender_1',
  title: '多公告机会', stage: 'following', paused: false, status: 'following', stageChangedAt: null,
  archiveState: 'active', archivedAt: null, archiveReason: null, archiveOverride: false,
  ownerId: 'u1', ownerName: '张三', accountId: null, accountName: null, account: null, accountMatch: null,
  creditCodeMissing: false, contacts: [], tenderCount: 2, estimatedAmount: null, revision: 501,
  allowedNextStages: ['bidding'], adminRollbackStages: [], createdAt: '2026-12-01T00:00:00+08:00',
  updatedAt: '2026-12-24T18:00:00+08:00',
  tenders: [
    { id: 'tender_1', title: '主公告标题', isPrimary: true, archiveState: 'active', stage: 'following', paused: false, revision: 501 },
    { id: 'tender_2', title: '补充公告标题', isPrimary: false, archiveState: 'active', stage: 'following', paused: false, revision: 501 },
  ],
};

function createFixture(options: { lookups?: Record<string, unknown> } = {}) {
  const transport = new StubTransport();
  const localAction = vi.fn(async (_service: string, action: string) => {
    if (action === 'radar.capabilities.get') return { ok: true, data: READY };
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
    if (action === 'radar.lifecycle.removed.list') return { ok: true, data: { items: [] } };
    return { ok: true, data: { revision: 1 } };
  });
  const store = new PersonalStore({
    connectorLocalAction: async (service: string, action: string, args?: Record<string, unknown>) => await localAction(service, action, args) as never,
  } as never);
  const bidImportTender = vi.fn(async () => ({ ok: true, sessionId: 'bid-session-new' }));
  const bidImportLookup = vi.fn(async (_agentId: string, tenderId: string) => options.lookups?.[tenderId] ?? null);
  const bidImportLookupBatch = vi.fn(async (_agentId: string, tenderIds: string[]) => {
    const found: Record<string, unknown> = {};
    for (const id of tenderIds) if (options.lookups?.[id]) found[id] = options.lookups[id];
    return found;
  });
  const openAgentSession = vi.fn(async () => ({ ok: true }));
  const sparkii: Record<string, unknown> = {
    createSession: vi.fn(async () => ({ ok: true, sessionId: 'session-test' })),
    promptSession: vi.fn(async () => ({ ok: true })), abortChat: vi.fn(async () => ({ ok: true })),
    isolateSession: vi.fn(async () => ({ ok: true })),
    connectorGetConfig: vi.fn(async () => ({ ok: true, configured: true, mode: 'live' })),
    connectorLocalAction: localAction,
    bidImportTender, bidImportLookup, bidImportLookupBatch, openAgentSession,
    openChatSession: vi.fn(async () => ({ entries: [] })),
    on: vi.fn(() => () => undefined), completeText: vi.fn(),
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
  return { transport, bidImportTender, bidImportLookupBatch, openAgentSession, renderSurface };
}

function routes(transport: StubTransport) {
  transport.handler = async (request) => {
    if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [], page: { hasMore: false } });
    if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
    if (request.path === '/v1/news') return json([]);
    if (request.path === '/v1/me') return json({ userId: 'u1', tenantId: 't1', roles: ['sales'] });
    if (request.path === '/v1/opportunities' && request.method === 'GET') return json({ items: [{
      id: 'opp_1', opportunityId: 'opp_1', primaryTenderId: 'tender_1', tenderId: 'tender_1', title: '多公告机会',
      stage: 'following', paused: false, status: 'following', archiveState: 'active', ownerId: 'u1', ownerName: '张三',
      accountId: null, accountName: null, accountMatch: null, creditCodeMissing: false, tenderCount: 2, revision: 501,
      updatedAt: '2026-12-24T18:00:00+08:00',
    }], page: { hasMore: false } });
    if (request.path === '/v1/opportunities/opp_1' && request.method === 'GET') return json(DETAIL_MULTI);
    if (request.path === '/v1/opportunities/opp_1/timeline' && request.method === 'GET') return json([]);
    return json({ error: { code: 'NOT_FOUND', message: 'missing' } }, 404);
  };
}

beforeEach(() => { installMemoryStorage(); vi.spyOn(window, 'open').mockImplementation(() => null); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('P2 CRM-A · opportunity detail bid import additive opportunityId', () => {
  it('multi-tender requires explicit tender selection (unselected blocked 0 requests); selected targetTenderId is real tender id and source.opportunityId is opportunity id', async () => {
    const f = createFixture();
    routes(f.transport);
    f.renderSurface();
    const nav = await screen.findByTestId('crm-nav');
    fireEvent.click(within(nav).getByRole('tab', { name: '我的跟进' }));
    await screen.findByText('多公告机会');
    fireEvent.click(screen.getByText('多公告机会'));
    await screen.findByTestId('opp-bid');
    expect(document.body.textContent).toContain('多条公告由平台归并到同一跟进');
    expect(document.body.textContent).toContain('主公告标题');
    expect(document.body.textContent).toContain('补充公告标题');
    const importButton = screen.getByTestId('bid-import-start') as HTMLButtonElement;
    expect(importButton.disabled).toBe(true);
    fireEvent.click(importButton);
    expect(f.bidImportTender).not.toHaveBeenCalled();
    expect(screen.queryByText(/合并公告|拆分公告/)).toBeNull();
    const select = screen.getByLabelText('选择要导入的公告');
    fireEvent.change(select, { target: { value: 'tender_2' } });
    await waitFor(() => expect((screen.getByTestId('bid-import-start') as HTMLButtonElement).disabled).toBe(false));
    const importNow = screen.getByTestId('bid-import-start');
    fireEvent.click(importNow); fireEvent.click(importNow); fireEvent.click(importNow);
    await waitFor(() => expect(f.bidImportTender).toHaveBeenCalledTimes(1));
    const payload = f.bidImportTender.mock.calls[0]?.[0] as { targetTenderId: string; opportunityId?: string; agentId: string; source: string };
    expect(payload).toMatchObject({ targetTenderId: 'tender_2', opportunityId: 'opp_1', agentId: 'bid-writing', source: 'renderer' });
    expect(payload.targetTenderId).not.toBe(payload.opportunityId);
    expect(payload.targetTenderId).not.toBe('opp_1');
  });

  it('existing imported project shows 已导入标书 · 打开 and opens with zero radar network requests', async () => {
    const f = createFixture({ lookups: { tender_1: { sessionId: 'existing-session', projectName: '已有标书', status: 'setup', importedAt: 1 } } });
    routes(f.transport);
    f.renderSurface();
    const nav = await screen.findByTestId('crm-nav');
    fireEvent.click(within(nav).getByRole('tab', { name: '我的跟进' }));
    await screen.findByText('多公告机会');
    fireEvent.click(screen.getByText('多公告机会'));
    await screen.findByTestId('opp-bid');
    const select = screen.getByLabelText('选择要导入的公告');
    fireEvent.change(select, { target: { value: 'tender_1' } });
    const slot = await screen.findByTestId('bid-import-slot');
    const open = await within(slot).findByRole('button', { name: /已导入 · 打开标书项目/ });
    expect(open.textContent).toContain('已导入 · 打开标书项目');
    const requestsBefore = f.transport.requests.length;
    fireEvent.click(open);
    await waitFor(() => expect(f.openAgentSession).toHaveBeenCalledWith('bid-writing', 'existing-session'));
    expect(f.bidImportTender).not.toHaveBeenCalled();
    expect(f.transport.requests.length).toBe(requestsBefore);
    expect(f.transport.requests.slice(requestsBefore).filter((req) => /^\/v1\/(tenders|opportunities|accounts)/.test(req.path))).toHaveLength(0);
  });

  it('ProjectSource opportunityId round-trip and importTenderHandoff writes source.opportunityId without changing targetTenderId/snapshot; old project without field stays absent', async () => {
    expect(normalizeSource({ kind: 'tender-radar', targetTenderId: 't_1', importedAt: 5 })).toEqual({ kind: 'tender-radar', targetTenderId: 't_1', importedAt: 5 });
    expect(normalizeSource({ kind: 'tender-radar', targetTenderId: 't_1', importedAt: 5, opportunityId: 'opp_1' })).toMatchObject({ targetTenderId: 't_1', opportunityId: 'opp_1' });
    expect(normalizeSource({ kind: 'tender-radar', targetTenderId: 't_1', importedAt: 5, opportunityId: '  ' })).not.toHaveProperty('opportunityId');
    const files = new Map<string, string>([['input/manifest.md', '# manifest\n']]);
    const api = {
      workspaceWrite: async (input: { path: string; content?: string }) => { files.set(input.path, input.content ?? ''); return { ok: true }; },
      workspaceWriteBytes: async () => ({ ok: true }),
      workspaceRead: async (input: { path: string }) => files.has(input.path) ? { ok: true, content: files.get(input.path)! } : { ok: false },
      workspaceReadBytes: async () => ({ ok: false }),
      workspaceList: async () => ({ ok: true, entries: [] }),
      workspaceMkdir: async () => ({ ok: true }),
      workspaceDelete: async () => ({ ok: true }),
    };
    const handoff = {
      sparkiiHandoff: 1 as const, createdAt: 1,
      promptContext: { targetTenderId: 'tender_2', tender: { id: 'tender_2', title: '补充公告', purchaser: '采购人' } },
      files: [],
    };
    const imported = await importTenderHandoff({
      api: api as never, sessionId: 's1', workspacePath: 'C:/ws', dir: '', handoff: handoff as never,
    }, { accountId: 'user-1', opportunityId: 'opp_1' });
    const project = imported.project as ProjectFile;
    expect(project.source).toMatchObject({ kind: 'tender-radar', targetTenderId: 'tender_2', opportunityId: 'opp_1', accountId: 'user-1' });
    expect(project.source?.snapshot).toBeUndefined();
    expect(project.source?.targetTenderId).not.toBe('opp_1');
    // Old project with no opportunityId remains without the key.
    expect(JSON.stringify(normalizeSource({ kind: 'tender-radar', targetTenderId: 't_old', importedAt: 9 }))).not.toContain('opportunityId');
  });

  it('B5: imported drafting project in opportunity detail — 新建一份 opens F4 modal, only force-imports once with opportunityId', async () => {
    const lookups: Record<string, { sessionId: string; projectName?: string; status?: string; importedAt?: number }> = {
      tender_1: { sessionId: 'old-session', projectName: '旧项目', status: 'drafting', importedAt: 1000 },
    };
    const f = createFixture({ lookups });
    routes(f.transport);
    f.renderSurface();
    const nav = await screen.findByTestId('crm-nav');
    fireEvent.click(within(nav).getByRole('tab', { name: '我的跟进' }));
    await screen.findByText('多公告机会');
    fireEvent.click(screen.getByText('多公告机会'));
    await screen.findByTestId('opp-bid');
    const select = screen.getByLabelText('选择要导入的公告');
    fireEvent.change(select, { target: { value: 'tender_1' } });
    const secondary = await screen.findByTestId('bid-import-new-copy');
    expect(f.bidImportTender).not.toHaveBeenCalled();
    expect(f.openAgentSession).not.toHaveBeenCalled();
    fireEvent.click(secondary);
    const modal = await screen.findByTestId('bid-import-conflict');
    expect(modal.textContent).toContain('这个商机已有标书项目「旧项目」（写作中）。');
    expect(f.bidImportTender).not.toHaveBeenCalled();
    expect(f.openAgentSession).not.toHaveBeenCalled();
    f.bidImportTender.mockImplementation(async () => {
      lookups.tender_1 = { sessionId: 'new-session', projectName: '新项目', status: 'setup', importedAt: 2000 };
      return { ok: true, sessionId: 'new-session' };
    });
    fireEvent.click(screen.getByTestId('bid-import-conflict-new'));
    await waitFor(() => expect(f.bidImportTender).toHaveBeenCalledTimes(1));
    expect(f.bidImportTender.mock.calls[0]?.[0]).toMatchObject({ targetTenderId: 'tender_1', opportunityId: 'opp_1', force: true });
    await waitFor(() => expect(screen.queryByTestId('bid-import-conflict')).toBeNull());
    await screen.findByText('项目：新项目 · 待确认信息');
    expect(f.openAgentSession).not.toHaveBeenCalled();
  });

});
