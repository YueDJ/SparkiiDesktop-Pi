import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TenderRadarTransport, TenderRadarTransportRequest, TenderRadarTransportResponse } from '../../../packages/connectors/src/tender-radar/index.js';
import TenderRadarSurface from '../agents/tender-radar/surface/index.js';
import { ApprovalInboxProvider } from '../src/trust/ApprovalInbox.js';
import { RadarApi } from '../agents/tender-radar/surface/api-client.js';
import { PersonalStore } from '../agents/tender-radar/surface/personal-store.js';
import { conflictCardCopy, conflictOwnerLabel, isTenderLevelNotFound } from '../agents/tender-radar/surface/conflict.js';
import { UNCLAIMED_ARCHIVED_RESULT_HINT, writeConfirmCopy } from '../agents/tender-radar/surface/model.js';
import { installMemoryStorage } from './fixtures/memory-storage.js';
import type { AgentSurfaceProps } from '../src/surface/contract.js';
import type { TenderConflictCurrent } from '@sparkii/connectors';

const noopActions: AgentSurfaceProps['actions'] = {
  newSession: vi.fn(), openSession: vi.fn(), startWorkflow: vi.fn(), review: vi.fn(),
  requestExport: vi.fn(), chooseDocument: vi.fn(), readDocumentBytes: vi.fn(),
};
const props: AgentSurfaceProps = {
  agent: { id: 'tender-radar', name: '招标雷达', surfaceType: 'custom' },
  sessionId: null, mode: 'live', session: { entries: [], streaming: false, meta: {} }, actions: noopActions,
};

const CURRENT: TenderConflictCurrent & { claimedByName?: string } = {
  id: 'T-1', revision: 6, contentVersion: 2, attachmentsVersion: 3, archiveState: 'active',
  archivedAt: null, archiveReason: null, deadline: null, followUpStatus: 'following',
  claimedBy: 'user-1234567890abcdef', title: '冲突新标题', updatedAt: '2026-12-24T18:00:00+08:00',
  deletedAt: null, claimedByName: 'must-not-display-name',
};

const teamItem = (over: Record<string, unknown> = {}) => ({
  id: 'T-1', title: '测试商机', kind: 'announcement', buyer: '采购人', region: '深圳', category: '直饮水',
  publishedAt: '2026-12-01T00:00:00+08:00', updatedAt: '2026-12-02T00:00:00+08:00', version: 2,
  contentVersion: 2, attachmentsVersion: 3, revision: 5, archiveState: 'active',
  archivedAt: null, archiveReason: null, sources: [], summary: '', hasDetail: false, privacy: 'team',
  ...over,
});

interface WriteRecord {
  method: string;
  path: string;
  query?: Record<string, unknown>;
  headers: Record<string, string>;
  idempotencyKey?: string;
  json?: unknown;
}

class StubTransport implements TenderRadarTransport {
  requests: WriteRecord[] = [];
  handler: (request: TenderRadarTransportRequest, index: number) => Promise<TenderRadarTransportResponse<unknown>> = async () => {
    throw new Error('unhandled');
  };
  async request<T>(request: TenderRadarTransportRequest): Promise<TenderRadarTransportResponse<T>> {
    const record: WriteRecord = {
      method: request.method, path: request.path,
      ...(request.query ? { query: { ...request.query } } : {}),
      headers: { ...(request.headers ?? {}) },
      ...(request.idempotencyKey ? { idempotencyKey: request.idempotencyKey } : {}),
      ...(request.json !== undefined ? { json: request.json } : {}),
    };
    this.requests.push(record);
    return await this.handler(request, this.requests.length) as TenderRadarTransportResponse<T>;
  }
  subscribe(): AsyncIterable<never> { return (async function* () {})(); }
  posts(pathSuffix?: string): WriteRecord[] {
    return this.requests.filter((request) => request.method !== 'GET' && (!pathSuffix || request.path.endsWith(pathSuffix)));
  }
  gets(path: string): WriteRecord[] {
    return this.requests.filter((request) => request.method === 'GET' && request.path === path);
  }
}

function memoryStore(localAction?: (service: string, action: string, args?: Record<string, unknown>) => Promise<unknown>) {
  const files = new Map<string, string>();
  const sealedValues = new Map<string, string>();
  let index = 0;
  const agentData = {
    read: async (_agent: string, path: string) => files.has(path)
      ? { ok: true as const, content: files.get(path)! }
      : { ok: false as const, error: { code: 'NOT_FOUND', message: 'missing' } },
    mutate: async (_agent: string, path: string, _principal: unknown, mutate: (current: string | undefined) => string) => {
      const content = mutate(files.get(path));
      files.set(path, content);
      return { ok: true as const, content };
    },
    seal: async (_agent: string, value: string) => {
      index += 1;
      const ref = `ref-${index}`;
      sealedValues.set(ref, value);
      return { ok: true as const, ref };
    },
    deleteSealed: vi.fn(async (_agent: string, ref: string) => { sealedValues.delete(ref); return { ok: true as const }; }),
  };
  return new PersonalStore({
    agentDataRead: async (_agent, path) => files.has(path) ? { ok: true, content: files.get(path)! } : { ok: false, status: 404, error: 'missing' },
    agentDataWrite: async (_agent, path, content) => { files.set(path, content); return { ok: true }; },
    agentDataSeal: async (_agent, value) => {
      index += 1;
      const ref = `ref-${index}`;
      sealedValues.set(ref, value);
      return { ok: true, ref };
    },
    agentDataUnseal: async (_agent, ref) => sealedValues.has(ref) ? { ok: true, value: sealedValues.get(ref)! } : { ok: false, error: 'missing' },
    agentDataDeleteSealed: agentData.deleteSealed,
    connectorLocalAction: async (service: string, action: string, args?: Record<string, unknown>) => localAction
      ? await localAction(service, action, args) as { ok: boolean; data?: unknown; error?: unknown }
      : { ok: true as const, data: { revision: 1 } },
  });
}

const manualOpportunity = (id: string, title: string) => ({
  kind: 'private' as const, id, title, region: '深圳', category: '直饮水',
  createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', attachments: [], timeline: [],
});
const personalData = (manual: ReturnType<typeof manualOpportunity>[], overlays: Record<string, unknown[]> = {}, privacy = { privateModelAllowed: false, personalContextAllowed: false }, annotationDrafts: Record<string, unknown> = {}) => ({
  manual, shared: [], overlays, annotationDrafts, isolatedSessions: [], privacy,
});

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

let transport: StubTransport;
let store: PersonalStore;
let emitWindow: (channel: string, payload: unknown) => void;

function json(data: unknown, status = 200, headers: Record<string, string> = {}): TenderRadarTransportResponse<unknown> {
  return { status, headers: { 'content-type': 'application/json', ...headers }, data };
}

function installDefaultRoutes(itemOverrides: Record<string, unknown> = {}) {
  transport.handler = async (request) => {
    if (request.path === '/v1/tenders' && request.method === 'GET') {
      return json({ items: [teamItem(itemOverrides)], page: { hasMore: false, total: 1 } });
    }
    if (request.path === '/v1/tenders/T-1' && request.method === 'GET') {
      return json({ ...teamItem(itemOverrides), attachments: [], versions: [] }, 200, { etag: 'W/"5"' });
    }
    if (request.path === '/v1/tenders/T-1/claim' && request.method === 'POST') {
      return json({ userId: 'u1', userName: '张三', claimedAt: '2026-12-24T18:00:00+08:00', revision: 6, contentVersion: 2, attachmentsVersion: 3, archiveState: 'active', archivedAt: null, archiveReason: null });
    }
    if (request.path === '/v1/tenders/T-1/status' && request.method === 'POST') {
      return json({ status: 'following', updatedAt: '2026-12-24T18:00:00+08:00', revision: 6, contentVersion: 2, attachmentsVersion: 3, archiveState: 'active', archivedAt: null, archiveReason: null });
    }
    if (request.path === '/v1/news') return json([]);
    if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
    return json({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404);
  };
}

beforeEach(() => {
  installMemoryStorage();
  const mocked = mockWindow();
  emitWindow = mocked.emit;
  transport = new StubTransport();
  store = memoryStore();
  installDefaultRoutes();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function openTeamTender(title = '测试商机', radarApi?: RadarApi, options: { archived?: boolean } = {}) {
  const api = (window as unknown as { sparkii: never }).sparkii;
  const radar = radarApi ?? new RadarApi(api as never, transport);
  if (options.archived) {
    const mock = sparkiiMock().connectorLocalAction;
    const previous = mock.getMockImplementation();
    mock.mockImplementation(async (service: string, action: string, args?: Record<string, unknown>) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'ready', legacy: false, confirmed: true, enabled: { lifecycle: true, delta: false, annotations: true, writeIdempotency: true } } };
      return previous ? previous(service, action, args) : { ok: true, data: { revision: 1 } };
    });
  }
  render(<ApprovalInboxProvider api={api}><TenderRadarSurface {...props} radarApi={radar} personalStore={store} /></ApprovalInboxProvider>);
  fireEvent.click(screen.getByRole('button', { name: '打开聊天' }));
  if (options.archived) fireEvent.click(await screen.findByRole('button', { name: '已归档' }));
  fireEvent.click(await screen.findByText(title));
  await screen.findByTestId('claim-toggle');
  const teamTab = screen.queryByRole('tab', { name: '团队详评' });
  if (teamTab) fireEvent.click(teamTab);
}

function sparkiiMock() {
  return (window as unknown as { sparkii: {
    connectorLocalAction: ReturnType<typeof vi.fn>;
  } }).sparkii;
}

describe('P1-3 UI If-Match capture and in-flight write gate', () => {
  it('modal captures expectedRevision at open; background refresh updating row to r6 does not change confirm header (still W/"5"); response 6 fields update UI; body has no revision/ifMatch', async () => {
    await openTeamTender();
    fireEvent.click(screen.getByTestId('claim-toggle'));
    const dialog = await screen.findByRole('dialog', { name: '认领并跟进' });
    // Background cache refresh advances local row to r6 while the modal is open.
    act(() => {
      emitWindow('radar-cache-changed', {
        reason: 'conflict-current', code: 'REVISION_CONFLICT', tenderId: 'T-1',
        current: { ...CURRENT, title: '后台刷新标题' },
      });
    });
    // Modal still open with captured r5; confirm sends W/"5" not W/"6".
    fireEvent.click(screen.getByRole('button', { name: '确认认领' }));
    await waitFor(() => expect(transport.posts('/claim')).toHaveLength(1));
    const claim = transport.posts('/claim')[0]!;
    expect(claim.headers['If-Match']).toBe('W/"5"');
    expect(claim.idempotencyKey).toBeTruthy();
    expect(claim.json).toEqual({});
    expect(JSON.stringify(claim.json)).not.toMatch(/revision|ifMatch/);
    expect(dialog).toBeTruthy();
    // After success, row has lifecycle r6 and next modal captures r6 (captured from updated row).
    await waitFor(() => expect(transport.requests.some((request) => request.method === 'GET' && request.path === '/v1/tenders/T-1')).toBe(true));
    // Close any conflict card left by the background event.
    const close = screen.queryByTestId('conflict-close');
    if (close) fireEvent.click(close);
    await waitFor(() => expect((screen.getByTestId('claim-toggle') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('claim-toggle'));
    const releaseDialog = await screen.findByRole('dialog', { name: '取消认领' });
    expect(releaseDialog).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '确认取消' }));
    await waitFor(() => expect(transport.posts('/claim')).toHaveLength(2));
    expect(transport.posts('/claim')[1]?.headers['If-Match']).toBe('W/"6"');
    expect(transport.posts('/claim')[1]?.idempotencyKey).not.toBe(claim.idempotencyKey);
  });

  it('同一操作进行中连点 N=3 确认只发 1 次请求（唯一 Idempotency-Key），按钮 disabled，无重复提示；settle 后新操作才 +1', async () => {
    let release!: () => void;
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [teamItem()], page: { hasMore: false } });
      if (request.path === '/v1/tenders/T-1' && request.method === 'GET') return json({ ...teamItem(), attachments: [], versions: [] });
      if (request.path === '/v1/tenders/T-1/claim' && request.method === 'POST') {
        await new Promise<void>((resolve) => { release = resolve; });
        return json({ userId: 'u1', userName: '张三', claimedAt: '2026-12-24T18:00:00+08:00', revision: 6, contentVersion: 2, attachmentsVersion: 3, archiveState: 'active', archivedAt: null, archiveReason: null });
      }
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    };
    await openTeamTender();
    fireEvent.click(screen.getByTestId('claim-toggle'));
    await screen.findByRole('dialog', { name: '认领并跟进' });
    const confirm = screen.getByRole('button', { name: '确认认领' });
    act(() => { confirm.click(); confirm.click(); confirm.click(); });
    await waitFor(() => expect(transport.posts('/claim')).toHaveLength(1));
    // Button disabled while the single write is in flight.
    await waitFor(() => expect((screen.getByTestId('claim-toggle') as HTMLButtonElement).disabled).toBe(true));
    expect(transport.posts('/claim')).toHaveLength(1);
    expect(transport.posts('/claim')[0]?.idempotencyKey).toBeTruthy();
    // Duplicate clicks after modal closed while in flight must not open a second request.
    fireEvent.click(screen.getByTestId('claim-toggle'));
    expect(transport.posts('/claim')).toHaveLength(1);
    expect(screen.queryByRole('dialog', { name: '认领并跟进' })).toBeNull();
    release();
    await waitFor(() => expect((screen.getByTestId('claim-toggle') as HTMLButtonElement).disabled).toBe(false));
    expect(transport.posts('/claim')).toHaveLength(1);
    // After settle, a new user operation is allowed (+1) and gets a new key.
    fireEvent.change(screen.getByRole('combobox', { name: '商机状态' }), { target: { value: 'following' } });
    await screen.findByRole('dialog', { name: '更新跟进状态' });
    fireEvent.click(screen.getByRole('button', { name: '确认更新' }));
    await waitFor(() => expect(transport.posts('/status')).toHaveLength(1));
    expect(transport.posts('/status')[0]?.idempotencyKey).not.toBe(transport.posts('/claim')[0]?.idempotencyKey);
  });
});

describe('P1-3 UI 409/428/400 persistent conflict card, current merge and manual close', () => {
  it('409 REVISION_CONFLICT: merges current into list/detail, shows one persistent DecisionCard (no claimedByName/user id), no auto replay, refresh latest sends unconditional GET separately, manual close only', async () => {
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [teamItem()], page: { hasMore: false } });
      if (request.path === '/v1/tenders/T-1' && request.method === 'GET') {
        // Any manual refresh returns the latest detail.
        return json({ ...teamItem({ title: '刷新后标题', revision: 6 }), attachments: [], versions: [] }, 200, { etag: 'W/"6"' });
      }
      if (request.path === '/v1/tenders/T-1/status' && request.method === 'POST') {
        return json({ error: { code: 'REVISION_CONFLICT', message: '商机已被更新，请刷新后重试', current: CURRENT } }, 409);
      }
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    };
    await openTeamTender();
    fireEvent.change(screen.getByRole('combobox', { name: '商机状态' }), { target: { value: 'paused' } });
    await screen.findByRole('dialog', { name: '更新跟进状态' });
    fireEvent.click(screen.getByRole('button', { name: '确认更新' }));
    const card = await screen.findByTestId('radar-conflict-card');
    expect(screen.getAllByTestId('radar-conflict-card')).toHaveLength(1);
    expect(card.textContent).toContain('这条商机已被其他人更新');
    expect(card.textContent).toContain('最新版本 r6');
    expect(card.textContent).toContain('认领：已认领（其他成员）');
    expect(card.textContent).toContain('你的操作没有提交，输入和草稿已保留');
    expect(card.textContent).not.toContain('user-1234567890abcdef');
    expect(card.textContent).not.toContain('must-not-display-name');
    expect(document.body.textContent ?? '').not.toContain('must-not-display-name');
    // current merged into list/detail immediately (title updated).
    expect(document.body.textContent).toContain('冲突新标题');
    // No auto replay; no auto detail refresh from renderer side.
    expect(transport.posts('/status')).toHaveLength(1);
    const getsAtConflict = transport.gets('/v1/tenders/T-1').length;
    // Persistent: still visible after a delay, no auto-dismiss toast.
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(screen.getByTestId('radar-conflict-card')).toBeTruthy();
    // User clicks 刷新最新: one new unconditional GET (no If-None-Match), still requires manual close.
    fireEvent.click(screen.getByTestId('conflict-refresh'));
    await waitFor(() => expect(transport.gets('/v1/tenders/T-1').length).toBe(getsAtConflict + 1));
    const refreshGet = transport.gets('/v1/tenders/T-1').at(-1)!;
    expect(refreshGet.headers['If-None-Match']).toBeUndefined();
    expect(transport.posts('/status')).toHaveLength(1);
    await waitFor(() => expect(document.body.textContent).toContain('刷新后标题'));
    expect(screen.getByTestId('radar-conflict-card')).toBeTruthy();
    // Manual close only.
    fireEvent.click(screen.getByTestId('conflict-close'));
    expect(screen.queryByTestId('radar-conflict-card')).toBeNull();
  });

  it('conflict owner fallback: empty claimedBy => 未认领; known local ownerName used; never renders userId', () => {
    expect(conflictOwnerLabel(undefined, { ...CURRENT, claimedBy: '' })).toBe('未认领');
    expect(conflictOwnerLabel({ followUp: { status: 'following', updatedAt: CURRENT.updatedAt, ownerName: '本地组长', ownerUserId: CURRENT.claimedBy }, claim: undefined }, CURRENT)).toBe('本地组长');
    expect(conflictOwnerLabel(undefined, CURRENT)).toBe('已认领（其他成员）');
    const copy = conflictCardCopy({ code: 'REVISION_CONFLICT', current: CURRENT, action: 'status' }, undefined);
    expect(copy.detail).toContain('认领：已认领（其他成员）');
    expect(copy.detail).not.toContain(CURRENT.claimedBy);
  });

  it('409 TENDER_ARCHIVED: switches local item to archived read-only, shows persistent archived card with action name; subsequent archived write entry sends 0 requests', async () => {
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [teamItem()], page: { hasMore: false } });
      if (request.path === '/v1/tenders/T-1' && request.method === 'GET') return json({ ...teamItem(), attachments: [], versions: [] });
      if (request.path === '/v1/tenders/T-1/status' && request.method === 'POST') {
        return json({
          error: {
            code: 'TENDER_ARCHIVED', message: '商机已归档，仅支持结果回填、批注、反馈与导出',
            current: { ...CURRENT, revision: 6, archiveState: 'archived', archivedAt: '2026-12-24T00:00:00+08:00', archiveReason: 'manual' },
          },
        }, 409);
      }
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    };
    await openTeamTender();
    fireEvent.change(screen.getByRole('combobox', { name: '商机状态' }), { target: { value: 'following' } });
    await screen.findByRole('dialog', { name: '更新跟进状态' });
    fireEvent.click(screen.getByRole('button', { name: '确认更新' }));
    const card = await screen.findByTestId('radar-conflict-card');
    expect(card.textContent).toContain('这条商机已归档');
    expect(card.textContent).toContain('归档后仅支持结果回填、追加批注、提交反馈与导出；更新状态没有提交。');
    expect(transport.posts('/status')).toHaveLength(1);
    // Entry is disabled after local archive-state switch: no modal, no request.
    fireEvent.click(screen.getByTestId('claim-toggle'));
    expect(screen.queryByRole('dialog', { name: '认领并跟进' })).toBeNull();
    expect(transport.posts('/claim')).toHaveLength(0);
    expect(transport.posts('/status')).toHaveLength(1);
    expect(screen.getByTestId('radar-conflict-card')).toBeTruthy();
  });

  it('409 TENDER_DELETED: removes row, shows 内容已下线 persistent card with no retry/refresh action, no replay', async () => {
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [teamItem()], page: { hasMore: false } });
      if (request.path === '/v1/tenders/T-1' && request.method === 'GET') return json({ ...teamItem(), attachments: [], versions: [] });
      if (request.path === '/v1/tenders/T-1/claim' && request.method === 'POST') {
        return json({
          error: {
            code: 'TENDER_DELETED', message: '商机已删除',
            current: { ...CURRENT, revision: 7, deletedAt: '2026-12-25T00:00:00+08:00' },
          },
        }, 409);
      }
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    };
    await openTeamTender();
    fireEvent.click(screen.getByTestId('claim-toggle'));
    await screen.findByRole('dialog', { name: '认领并跟进' });
    fireEvent.click(screen.getByRole('button', { name: '确认认领' }));
    const card = await screen.findByTestId('radar-conflict-card');
    expect(card.textContent).toContain('内容已下线');
    expect(card.textContent).toContain('这条商机已从平台删除，无法继续操作。已导入的标书项目仍可在本机打开。');
    expect(screen.queryByTestId('conflict-refresh')).toBeNull();
    expect(transport.posts('/claim')).toHaveLength(1);
    expect(screen.queryByText('测试商机')).toBeNull();
    fireEvent.click(screen.getByTestId('conflict-close'));
    expect(screen.queryByTestId('radar-conflict-card')).toBeNull();
  });

  it('428 PRECONDITION_REQUIRED with current merges + unconditional refresh, no auto-replay; 400 VALIDATION_ERROR framework keeps message and no refresh/replay', async () => {
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [teamItem()], page: { hasMore: false } });
      if (request.path === '/v1/tenders/T-1' && request.method === 'GET') return json({ ...teamItem({ revision: 6, title: '最新详情' }), attachments: [], versions: [] }, 200, { etag: 'W/"6"' });
      if (request.path === '/v1/tenders/T-1/status' && request.method === 'POST') {
        return json({ error: { code: 'PRECONDITION_REQUIRED', message: '缺少 If-Match 请求头', current: CURRENT } }, 428);
      }
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    };
    await openTeamTender();
    fireEvent.change(screen.getByRole('combobox', { name: '商机状态' }), { target: { value: 'paused' } });
    await screen.findByRole('dialog', { name: '更新跟进状态' });
    fireEvent.click(screen.getByRole('button', { name: '确认更新' }));
    const card = await screen.findByTestId('radar-conflict-card');
    expect(card.textContent).toContain('需要先刷新这条商机再操作');
    expect(card.textContent).toContain('最新版本 r6');
    expect(transport.posts('/status')).toHaveLength(1);
    fireEvent.click(screen.getByTestId('conflict-refresh'));
    await waitFor(() => expect(transport.gets('/v1/tenders/T-1').at(-1)?.headers['If-None-Match']).toBeUndefined());
    expect(screen.getByTestId('radar-conflict-card')).toBeTruthy();
    fireEvent.click(screen.getByTestId('conflict-close'));
    expect(screen.queryByTestId('radar-conflict-card')).toBeNull();

    // 400 VALIDATION_ERROR: persistent error card with service message, no auto refresh/replay.
    cleanup();
    transport = new StubTransport();
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [teamItem()], page: { hasMore: false } });
      if (request.path === '/v1/tenders/T-1' && request.method === 'GET') return json({ ...teamItem(), attachments: [], versions: [] });
      if (request.path === '/v1/tenders/T-1/status' && request.method === 'POST') {
        return json({ error: { code: 'VALIDATION_ERROR', message: '结果说明不能超过 4000 字' } }, 400);
      }
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    };
    await openTeamTender();
    const detailGetsBefore = transport.gets('/v1/tenders/T-1').length;
    fireEvent.change(screen.getByRole('combobox', { name: '商机状态' }), { target: { value: 'won' } });
    await screen.findByRole('dialog', { name: '更新跟进状态' });
    fireEvent.click(screen.getByRole('button', { name: '确认更新' }));
    const validationCard = await screen.findByTestId('radar-conflict-card');
    expect(validationCard.textContent).toContain('结果说明不能超过 4000 字');
    expect(validationCard.textContent).toContain('提交的内容不符合要求');
    expect(transport.posts('/status')).toHaveLength(1);
    expect(transport.gets('/v1/tenders/T-1').length).toBe(detailGetsBefore);
    fireEvent.click(screen.getByTestId('conflict-close'));
    expect(screen.queryByTestId('radar-conflict-card')).toBeNull();
  });
});

describe('P1-3 B4 status.note / 归档结果回填 / B2 旧写404 / B8 写后 revision 回填', () => {
  it('status.note: textarea + trim后码点校验（4001 emoji 本地阻断请求0，4000 emoji 通过且逐字到达传输层），确认文案更新', async () => {
    await openTeamTender();
    fireEvent.change(screen.getByRole('combobox', { name: '商机状态' }), { target: { value: 'won' } });
    const dialog = await screen.findByRole('dialog', { name: '更新跟进状态' });
    expect(dialog.textContent).toContain('可附一条结果说明（≤4000 字）');
    expect(dialog.textContent).not.toContain('只改这一个字段');
    const noteBox = screen.getByLabelText('结果说明（选填）') as HTMLTextAreaElement;
    expect(noteBox.tagName).toBe('TEXTAREA');
    // 4001 Unicode code points after trim: local block, zero requests.
    fireEvent.change(noteBox, { target: { value: '  ' + '😀'.repeat(4001) + '  ' } });
    fireEvent.click(screen.getByRole('button', { name: '确认更新' }));
    expect((await screen.findByTestId('status-note-error')).textContent).toContain('结果说明不能超过 4000 字');
    expect(transport.posts('/status')).toHaveLength(0);
    expect(screen.getByRole('dialog', { name: '更新跟进状态' })).toBeTruthy();
    // G2/N1: '  '+4000 emoji+'  ' is 4004 raw code points; platform counts raw runes -> local block 0 requests.
    const raw4004 = '  ' + '😀'.repeat(4000) + '  ';
    fireEvent.change(noteBox, { target: { value: raw4004 } });
    fireEvent.click(screen.getByRole('button', { name: '确认更新' }));
    expect((await screen.findByTestId('status-note-error')).textContent).toContain('结果说明不能超过 4000 字');
    expect(transport.posts('/status')).toHaveLength(0);
    // 4000 emoji accepted and arrives verbatim in body.
    const emoji = '😀'.repeat(4000);
    fireEvent.change(noteBox, { target: { value: emoji } });
    fireEvent.click(screen.getByRole('button', { name: '确认更新' }));
    await waitFor(() => expect(transport.posts('/status')).toHaveLength(1));
    expect((transport.posts('/status')[0]?.json as { status: string; note: string })).toEqual({ status: 'won', note: emoji });
    await waitFor(() => expect((screen.getByRole('combobox', { name: '商机状态' }) as HTMLSelectElement).disabled).toBe(false));

    // Raw text with leading/trailing whitespace is preserved verbatim (validation still uses trim).
    fireEvent.change(screen.getByRole('combobox', { name: '商机状态' }), { target: { value: 'paused' } });
    await screen.findByRole('dialog', { name: '更新跟进状态' });
    const rawNote = '  已暂停：等待预算确认  ';
    fireEvent.change(screen.getByLabelText('结果说明（选填）'), { target: { value: rawNote } });
    fireEvent.click(screen.getByRole('button', { name: '确认更新' }));
    await waitFor(() => expect(transport.posts('/status')).toHaveLength(2));
    expect((transport.posts('/status')[1]?.json as { status: string; note: string })).toEqual({ status: 'paused', note: rawNote });
  });

  it('归档未认领行 won/lost：回填中标结果确认+固定提示；403 专属文案常驻卡、请求 1 次不重试；归档非结果状态本地不发请求', async () => {
    const archived = teamItem({
      archiveState: 'archived', archivedAt: '2026-12-20T00:00:00+08:00', archiveReason: 'manual',
      claim: undefined, followUp: { status: 'new', updatedAt: '2026-12-02T00:00:00+08:00' },
    });
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [archived], page: { hasMore: false } });
      if (request.path === '/v1/tenders/T-1' && request.method === 'GET') return json({ ...archived, attachments: [], versions: [] });
      if (request.path === '/v1/tenders/T-1/status' && request.method === 'POST') {
        return json({ error: { code: 'FORBIDDEN', message: '只有认领人或管理员可以更新这条商机。' } }, 403);
      }
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    };
    await openTeamTender('测试商机', undefined, { archived: true });
    fireEvent.change(screen.getByRole('combobox', { name: '商机状态' }), { target: { value: 'won' } });
    const dialog = await screen.findByRole('dialog', { name: '回填中标结果' });
    expect(dialog.textContent).toContain('归档商机只能回填中标或未中标结果，其它状态不可改');
    expect(dialog.textContent).toContain(UNCLAIMED_ARCHIVED_RESULT_HINT);
    expect(screen.getByTestId('archived-result-hint').textContent).toBe(UNCLAIMED_ARCHIVED_RESULT_HINT);
    fireEvent.change(screen.getByLabelText('结果说明（选填）'), { target: { value: '已中标原因' } });
    fireEvent.click(screen.getByRole('button', { name: '确认回填' }));
    const card = await screen.findByTestId('radar-conflict-card');
    expect(card.textContent).toContain('没有权限执行这次操作');
    expect(card.textContent).toContain(UNCLAIMED_ARCHIVED_RESULT_HINT);
    expect(transport.posts('/status')).toHaveLength(1);
    expect((transport.posts('/status')[0]?.json as Record<string, unknown>).note).toBe('已中标原因');
    // No retry button; close is manual.
    expect(screen.queryByTestId('conflict-refresh')).toBeNull();
    fireEvent.click(screen.getByTestId('conflict-close'));
    expect(screen.queryByTestId('radar-conflict-card')).toBeNull();
    // Archived non-result status is blocked locally with 0 additional requests and no card/modal.
    fireEvent.change(screen.getByRole('combobox', { name: '商机状态' }), { target: { value: 'following' } });
    expect(transport.posts('/status')).toHaveLength(1);
    expect(screen.queryByRole('dialog', { name: '更新跟进状态' })).toBeNull();
    expect(screen.queryByTestId('radar-conflict-card')).toBeNull();

    // Claimed archived row has no unclaimed hint.
    const claimedCopy = writeConfirmCopy('status', {
      status: 'won',
      item: { archiveState: 'archived', claim: { userId: 'u1' }, followUp: { ownerUserId: 'u1' } },
    });
    expect(claimedCopy.hint).toBeUndefined();
    expect(writeConfirmCopy('status', { status: 'won', item: { archiveState: 'archived' } }).hint).toBe(UNCLAIMED_ARCHIVED_RESULT_HINT);
  });

  it('B2 旧写 404：展示内容已下线常驻卡、移除列表行、不重试', async () => {
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [teamItem()], page: { hasMore: false } });
      if (request.path === '/v1/tenders/T-1' && request.method === 'GET') return json({ ...teamItem(), attachments: [], versions: [] });
      if (request.path === '/v1/tenders/T-1/claim' && request.method === 'POST') {
        return json({ error: { code: 'NOT_FOUND', message: 'gone' } }, 404);
      }
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    };
    await openTeamTender();
    fireEvent.click(screen.getByTestId('claim-toggle'));
    await screen.findByRole('dialog', { name: '认领并跟进' });
    fireEvent.click(screen.getByRole('button', { name: '确认认领' }));
    const card = await screen.findByTestId('radar-conflict-card');
    expect(card.textContent).toContain('内容已下线');
    expect(card.textContent).toContain('这条商机已从平台删除，无法继续操作。已导入的标书项目仍可在本机打开。');
    expect(transport.posts('/claim')).toHaveLength(1);
    expect(screen.queryByText('测试商机')).toBeNull();
    expect(screen.queryByTestId('conflict-refresh')).toBeNull();
    fireEvent.click(screen.getByTestId('conflict-close'));
    expect(screen.queryByTestId('radar-conflict-card')).toBeNull();
  });

  it('B8 导出/取消分析成功回填 6 字段到当前 item，下一次界面写捕获新 revision', async () => {
    const withAnalysis = teamItem({
      hasDetail: true,
      analysisSummary: { analysisId: 'A-1', type: 'team', version: 2, status: 'succeeded', createdAt: '2026-12-01T00:00:00+08:00' },
    });
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [withAnalysis], page: { hasMore: false } });
      if (request.path === '/v1/tenders/T-1' && request.method === 'GET') return json({ ...withAnalysis, attachments: [], versions: [] });
      if (request.path === '/v1/analyses/A-1/status' && request.method === 'GET') {
        return json({ analysisId: 'A-1', tenderId: 'T-1', status: 'succeeded', stage: 'completed', progress: 100, updatedAt: '2026-12-01T00:01:00+08:00' });
      }
      if (request.path === '/v1/analyses/A-1' && request.method === 'GET') {
        return json({
          analysisId: 'A-1', tenderId: 'T-1', tenderVersion: 2, type: 'team', status: 'succeeded', version: 2,
          visibility: 'team', summary: '摘要', sections: [], citations: [], rubricVersion: 'v1', modelVersion: 'm',
          triggeredBy: 'u1', createdAt: '2026-12-01T00:00:00+08:00', completedAt: '2026-12-01T00:01:00+08:00',
        });
      }
      if (request.path === '/v1/analyses/A-1/export' && request.method === 'POST') {
        return json({
          exportId: 'E-1', url: 'https://example.invalid/export', expiresAt: '2030-01-01T00:00:00+08:00',
          revision: 7, contentVersion: 2, attachmentsVersion: 3, archiveState: 'active', archivedAt: null, archiveReason: null,
        });
      }
      if (request.path === '/v1/tenders/T-1/status' && request.method === 'POST') {
        return json({ status: 'paused', updatedAt: '2026-12-24T18:00:00+08:00', revision: 8, contentVersion: 2, attachmentsVersion: 3, archiveState: 'active', archivedAt: null, archiveReason: null });
      }
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    };
    await openTeamTender();
    const exportBtn = await screen.findByTestId('export-brief') as HTMLButtonElement;
    await waitFor(() => expect(exportBtn.disabled).toBe(false));
    fireEvent.click(exportBtn);
    fireEvent.click(within(await screen.findByRole('dialog', { name: '导出团队简报' })).getByRole('button', { name: '确认导出' }));
    await waitFor(() => expect(transport.posts('/export')).toHaveLength(1));
    await screen.findByRole('dialog', { name: '导出简报' });
    fireEvent.click(within(screen.getByRole('dialog', { name: '导出简报' })).getByRole('button', { name: '取消' }));
    // Next UI write captures revision 7 returned by export lifecycle echo.
    fireEvent.change(screen.getByRole('combobox', { name: '商机状态' }), { target: { value: 'paused' } });
    await screen.findByRole('dialog', { name: '更新跟进状态' });
    fireEvent.click(screen.getByRole('button', { name: '确认更新' }));
    await waitFor(() => expect(transport.posts('/status')).toHaveLength(1));
    expect(transport.posts('/status')[0]?.headers['If-Match']).toBe('W/"7"');
  });

  it('B8 取消分析成功回填父行 revision，下一次界面写捕获新 revision', async () => {
    const runningSummary = { analysisId: 'A-2', type: 'team', version: 2, status: 'running', createdAt: '2026-12-01T00:00:00+08:00' };
    const withRunning = teamItem({ hasDetail: true, analysisSummary: runningSummary });
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [withRunning], page: { hasMore: false } });
      if (request.path === '/v1/tenders/T-1' && request.method === 'GET') return json({ ...withRunning, attachments: [], versions: [] });
      if (request.path === '/v1/tenders/T-1/status' && request.method === 'POST') {
        return json({ status: 'paused', updatedAt: '2026-12-24T18:00:00+08:00', revision: 9, contentVersion: 2, attachmentsVersion: 3, archiveState: 'active', archivedAt: null, archiveReason: null });
      }
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    };
    const radar = new RadarApi((window as unknown as { sparkii: never }).sparkii, transport);
    const running = { analysisId: 'A-2', tenderId: 'T-1', status: 'running', stage: 'reading_documents', progress: 30, updatedAt: '2026-12-01T00:00:30+08:00' };
    vi.spyOn(radar.client, 'getAnalysisStatus').mockResolvedValue(running as never);
    vi.spyOn(radar.client, 'subscribeAnalysisEvents').mockImplementation((_id, options) => ({
      async *[Symbol.asyncIterator]() {
        yield { id: 'e1', data: running } as never;
        await new Promise<void>((resolve) => {
          if (options?.signal?.aborted) { resolve(); return; }
          options?.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    }));
    vi.spyOn(radar.client, 'cancelAnalysis').mockResolvedValue({
      analysisId: 'A-2', tenderId: 'T-1', status: 'cancelled', stage: 'completed', progress: 100,
      updatedAt: '2026-12-24T18:00:00+08:00', revision: 8, contentVersion: 2, attachmentsVersion: 3,
      archiveState: 'active', archivedAt: null, archiveReason: null,
    } as never);
    await openTeamTender('测试商机', radar);
    const cancelButton = await screen.findByRole('button', { name: '取消' });
    fireEvent.click(cancelButton);
    await screen.findByRole('dialog', { name: '取消团队详评' });
    fireEvent.click(screen.getByRole('button', { name: '确认取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '取消团队详评' })).toBeNull());
    await waitFor(() => expect((screen.getByRole('combobox', { name: '商机状态' }) as HTMLSelectElement).disabled).toBe(false));
    fireEvent.change(screen.getByRole('combobox', { name: '商机状态' }), { target: { value: 'paused' } });
    await screen.findByRole('dialog', { name: '更新跟进状态' });
    fireEvent.click(screen.getByRole('button', { name: '确认更新' }));
    await waitFor(() => expect(transport.posts('/status')).toHaveLength(1));
    expect(transport.posts('/status')[0]?.headers['If-Match']).toBe('W/"8"');
  });
});

describe('附加：渲染层加载/手动刷新接 lifecycle.sync（delta）与 legacy 回退', () => {
  function setLocalActions(handler: (action: string, args?: Record<string, unknown>) => Promise<{ ok: boolean; data?: unknown; error?: unknown }>) {
    sparkiiMock().connectorLocalAction.mockImplementation(async (_service: string, action: string, args?: Record<string, unknown>) => handler(action, args));
  }

  it('capabilities ready+delta：mount 与手动刷新走 radar.lifecycle.sync + snapshot，不走 client.listTenders；失败保留团队缓存行不清成仅 manual', async () => {
    const deltaReady = true;
    let syncCalls = 0;
    let failSync = false;
    let snapshotRows: unknown[] | null = [{
      payload: teamItem({ id: 'T-delta', title: '增量缓存商机', revision: 3 }),
    }];
    setLocalActions(async (action) => {
      if (action === 'radar.capabilities.get') {
        return {
          ok: true,
          data: deltaReady
            ? { state: 'ready', legacy: false, confirmed: true, enabled: { lifecycle: true, delta: true, annotations: false, writeIdempotency: true } }
            : { state: 'legacy', legacy: true, confirmed: true, enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false } },
        };
      }
      if (action === 'radar.lifecycle.sync') {
        syncCalls += 1;
        return failSync
          ? { ok: true, data: { ok: false, status: 'offline_stale', error: { code: 'TRANSPORT_ERROR', message: 'offline' } } }
          : { ok: true, data: { ok: true, status: 'synced', pages: 1, items: 1 } };
      }
      if (action === 'radar.lifecycle.snapshot') {
        return { ok: true, data: { accountState: 'confirmed', rows: snapshotRows ?? [], syncState: null } };
      }
      return { ok: true, data: { revision: 1 } };
    });
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [teamItem()], page: { hasMore: false } });
      if (request.path === '/v1/tenders/T-delta' && request.method === 'GET') return json({ ...teamItem({ id: 'T-delta', title: '增量缓存商机', revision: 3 }), attachments: [], versions: [] });
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    };
    const api = (window as unknown as { sparkii: never }).sparkii;
    render(<ApprovalInboxProvider api={api}><TenderRadarSurface {...props} radarApi={new RadarApi(api, transport)} personalStore={store} /></ApprovalInboxProvider>);
    fireEvent.click(screen.getByRole('button', { name: '打开聊天' }));
    await screen.findByText('增量缓存商机');
    await waitFor(() => expect(syncCalls).toBe(1));
    expect(transport.requests.filter((request) => request.method === 'GET' && request.path === '/v1/tenders')).toHaveLength(0);
    // Manual refresh (刷新) drvies delta again, not client.listTenders.
    snapshotRows = [{ payload: teamItem({ id: 'T-delta', title: '增量缓存商机（刷新后）', revision: 4 }) }];
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(syncCalls).toBe(2));
    await waitFor(() => expect(screen.getByText('增量缓存商机（刷新后）')).toBeTruthy());
    expect(transport.requests.filter((request) => request.method === 'GET' && request.path === '/v1/tenders')).toHaveLength(0);
    // Sync failure + empty snapshot must keep prior team rows (not manual-only).
    failSync = true;
    snapshotRows = null;
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(syncCalls).toBe(3));
    await waitFor(() => expect(screen.getByText('增量缓存商机（刷新后）')).toBeTruthy());
    expect(transport.requests.filter((request) => request.method === 'GET' && request.path === '/v1/tenders')).toHaveLength(0);
  });

  it('capabilities legacy：不请求 /delta，走旧 client.listTenders 路径', async () => {
    let syncCalls = 0;
    setLocalActions(async (action) => {
      if (action === 'radar.capabilities.get') {
        return { ok: true, data: { state: 'legacy', legacy: true, confirmed: true, enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false } } };
      }
      if (action === 'radar.lifecycle.sync') { syncCalls += 1; return { ok: true, data: { ok: true } }; }
      return { ok: true, data: { revision: 1 } };
    });
    await openTeamTender();
    expect(syncCalls).toBe(0);
    const listRequests = transport.requests.filter((request) => request.method === 'GET' && request.path === '/v1/tenders');
    expect(listRequests).toHaveLength(1);
    // Legacy list sends only old params: no lifecycle/search P1 keys and no If-Match header.
    expect(listRequests[0]?.query).toEqual({ limit: 100 });
    expect(Object.keys(listRequests[0]?.query ?? {}).sort()).toEqual(['limit']);
    expect(listRequests[0]?.headers['If-Match']).toBeUndefined();
    expect(listRequests[0]?.headers['if-match']).toBeUndefined();
    expect(transport.requests.some((request) => request.path === '/v1/tenders/delta')).toBe(false);
  });

  it('账号切换事件清空渲染层 ETag 读缓存：刷新不带旧账号 If-None-Match', async () => {
    setLocalActions(async (action) => action === 'radar.capabilities.get'
      ? { ok: true, data: { state: 'legacy', legacy: true, confirmed: true, enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false } } }
      : { ok: true, data: { revision: 1 } });
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders' && request.method === 'GET') {
        return json({ items: [teamItem({ title: request.headers?.['If-None-Match'] ? '错误复用旧账号缓存' : '当前账号商机' })], page: { hasMore: false } }, 200, { etag: 'W/"account-a"' });
      }
      if (request.path === '/v1/tenders/T-1' && request.method === 'GET') return json({ ...teamItem({ title: '当前账号商机' }), attachments: [], versions: [] });
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    };
    const api = (window as unknown as { sparkii: never }).sparkii;
    render(<ApprovalInboxProvider api={api}><TenderRadarSurface {...props} radarApi={new RadarApi(api, transport)} personalStore={store} /></ApprovalInboxProvider>);
    fireEvent.click(screen.getByRole('button', { name: '打开聊天' }));
    await screen.findByText('当前账号商机');
    const listGets = () => transport.requests.filter((request) => request.method === 'GET' && request.path === '/v1/tenders');
    expect(listGets()).toHaveLength(1);
    // Without clearing, same query would send the old ETag; account-changed event must drop it.
    act(() => { emitWindow('radar-cache-changed', { reason: 'account-changed' }); });
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(listGets()).toHaveLength(2));
    expect(listGets()[1]?.headers['If-None-Match']).toBeUndefined();
    expect(screen.getByText('当前账号商机')).toBeTruthy();
  });
});

describe('R2 复审：账号切换清场重载 / forbidden/auth 分流 / skipped 回退 / R3 子资源 404', () => {
  function setLocalActions(handler: (action: string, args?: Record<string, unknown>) => Promise<{ ok: boolean; data?: unknown; error?: unknown }>) {
    sparkiiMock().connectorLocalAction.mockImplementation(async (_service: string, action: string, args?: Record<string, unknown>) => handler(action, args));
  }

  it('R1 双账号切换：立即清空 A 团队行/选中/详情并自动 load B；A 详情旧响应晚到不覆盖 B', async () => {
    let phase: 'A' | 'B' = 'A';
    let syncCalls = 0;
    let snapshotCalls = 0;
    setLocalActions(async (action) => {
      if (action === 'radar.capabilities.get') {
        return { ok: true, data: { state: 'ready', legacy: false, confirmed: true, enabled: { lifecycle: true, delta: true, annotations: false, writeIdempotency: true } } };
      }
      if (action === 'radar.lifecycle.sync') { syncCalls += 1; return { ok: true, data: { ok: true, status: 'synced' } }; }
      if (action === 'radar.lifecycle.snapshot') {
        snapshotCalls += 1;
        const rows = phase === 'A'
          ? [{ payload: teamItem({ id: 'A-1', title: 'A账号商机' }) }]
          : [{ payload: teamItem({ id: 'B-1', title: 'B账号商机' }) }];
        return { ok: true, data: { accountState: 'confirmed', rows, syncState: null } };
      }
      return { ok: true, data: { revision: 1 } };
    });
    let resolveADetail!: (value: TenderRadarTransportResponse<unknown>) => void;
    const pendingADetail = new Promise<TenderRadarTransportResponse<unknown>>((resolve) => { resolveADetail = resolve; });
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders/A-1' && request.method === 'GET') return await pendingADetail;
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    };
    const api = (window as unknown as { sparkii: never }).sparkii;
    render(<ApprovalInboxProvider api={api}><TenderRadarSurface {...props} radarApi={new RadarApi(api, transport)} personalStore={store} /></ApprovalInboxProvider>);
    fireEvent.click(screen.getByRole('button', { name: '打开聊天' }));
    await screen.findByText('A账号商机');
    expect(syncCalls).toBe(1);
    // Open A detail (request stays pending so it can arrive late after the account switch).
    fireEvent.click(screen.getByText('A账号商机'));
    await waitFor(() => expect(screen.getByRole('heading', { name: 'A账号商机' })).toBeTruthy());
    phase = 'B';
    act(() => { emitWindow('radar-cache-changed', { reason: 'account-changed' }); });
    // Auto-reload for B: team list shows B row without manual click, A row/detail gone.
    await waitFor(() => expect(screen.getByText('B账号商机')).toBeTruthy());
    expect(syncCalls).toBe(2);
    expect(snapshotCalls).toBe(2);
    expect(screen.queryByText('A账号商机')).toBeNull();
    expect(screen.queryByRole('heading', { name: 'A账号商机' })).toBeNull();
    // Late A detail response must be discarded by epoch/selection guard and never replace B.
    await act(async () => {
      resolveADetail(json({ ...teamItem({ id: 'A-1', title: 'A账号商机' }), attachments: [], versions: [] }));
      await Promise.resolve();
    });
    expect(screen.queryByText('A账号商机')).toBeNull();
    expect(screen.getByText('B账号商机')).toBeTruthy();
  });

  it('R2 FORBIDDEN 同步：清空旧团队行（保留 manual），显示无权文案且 offline=false，不循环请求', async () => {
    store = memoryStore(async (_service, action) => {
      if (action === 'personal.load') return { ok: true, data: personalData([manualOpportunity('M-keep', '保留的手动商机')]) };
      if (action === 'personal.privacy.recover') return { ok: true, data: { recovered: false } };
      return { ok: true, data: { revision: 1 } };
    });
    let syncPhase = 0;
    setLocalActions(async (action) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'ready', legacy: false, confirmed: true, enabled: { lifecycle: true, delta: true, annotations: false, writeIdempotency: true } } };
      if (action === 'radar.lifecycle.sync') {
        syncPhase += 1;
        return syncPhase === 1
          ? { ok: true, data: { ok: true, status: 'synced' } }
          : { ok: true, data: { ok: false, status: 'forbidden', error: { code: 'FORBIDDEN', message: 'no radar' } } };
      }
      if (action === 'radar.lifecycle.snapshot') {
        return { ok: true, data: { accountState: 'confirmed', rows: syncPhase === 1 ? [{ payload: teamItem({ id: 'A-1', title: '旧团队行' }) }] : [], syncState: null } };
      }
      return { ok: true, data: { revision: 1 } };
    });
    const api = (window as unknown as { sparkii: never }).sparkii;
    render(<ApprovalInboxProvider api={api}><TenderRadarSurface {...props} radarApi={new RadarApi(api, transport)} personalStore={store} /></ApprovalInboxProvider>);
    fireEvent.click(screen.getByRole('button', { name: '打开聊天' }));
    await screen.findByText('旧团队行');
    await screen.findByText('保留的手动商机');
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await screen.findByText('当前账号无权查看团队商机');
    expect(screen.queryByText('旧团队行')).toBeNull();
    // G1: manual row survives forbidden cleanup (team rows only).
    expect(screen.getByText('保留的手动商机')).toBeTruthy();
    expect(screen.queryByText(/无法连接招标雷达/)).toBeNull();
    expect(screen.queryByText('离线')).toBeNull();
    expect(syncPhase).toBe(2);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(syncPhase).toBe(2);
  });

  it('R2 ACCESS_DISABLED 同步：同 forbidden 分支（清团队行、无权文案、offline=false、不循环）', async () => {
    store = memoryStore(async (_service, action) => {
      if (action === 'personal.load') return { ok: true, data: personalData([manualOpportunity('M-keep', '保留的手动商机')]) };
      if (action === 'personal.privacy.recover') return { ok: true, data: { recovered: false } };
      return { ok: true, data: { revision: 1 } };
    });
    let syncPhase = 0;
    setLocalActions(async (action) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'ready', legacy: false, confirmed: true, enabled: { lifecycle: true, delta: true, annotations: false, writeIdempotency: true } } };
      if (action === 'radar.lifecycle.sync') {
        syncPhase += 1;
        return syncPhase === 1
          ? { ok: true, data: { ok: true, status: 'synced' } }
          : { ok: true, data: { ok: false, status: 'forbidden', error: { code: 'ACCESS_DISABLED', message: 'access disabled' } } };
      }
      if (action === 'radar.lifecycle.snapshot') {
        return { ok: true, data: { accountState: 'confirmed', rows: syncPhase === 1 ? [{ payload: teamItem({ id: 'A-1', title: '旧团队行' }) }] : [], syncState: null } };
      }
      return { ok: true, data: { revision: 1 } };
    });
    const api = (window as unknown as { sparkii: never }).sparkii;
    render(<ApprovalInboxProvider api={api}><TenderRadarSurface {...props} radarApi={new RadarApi(api, transport)} personalStore={store} /></ApprovalInboxProvider>);
    fireEvent.click(screen.getByRole('button', { name: '打开聊天' }));
    await screen.findByText('旧团队行');
    await screen.findByText('保留的手动商机');
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await screen.findByText('当前账号无权查看团队商机');
    expect(screen.queryByText('旧团队行')).toBeNull();
    // G1: manual row survives forbidden cleanup (team rows only).
    expect(screen.getByText('保留的手动商机')).toBeTruthy();
    expect(screen.queryByText(/无法连接招标雷达/)).toBeNull();
    expect(screen.queryByText('离线')).toBeNull();
    expect(syncPhase).toBe(2);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(syncPhase).toBe(2);
  });

  it('R2 AUTHENTICATION_REQUIRED 同步：单独登录失效文案、无离线文案/标记、不循环；缓存快照只读保留', async () => {
    let syncPhase = 0;
    setLocalActions(async (action) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'ready', legacy: false, confirmed: true, enabled: { lifecycle: true, delta: true, annotations: false, writeIdempotency: true } } };
      if (action === 'radar.lifecycle.sync') {
        syncPhase += 1;
        return syncPhase === 1
          ? { ok: true, data: { ok: true, status: 'synced' } }
          : { ok: true, data: { ok: false, status: 'auth_required', error: { code: 'AUTHENTICATION_REQUIRED', message: 'expired' } } };
      }
      if (action === 'radar.lifecycle.snapshot') {
        return { ok: true, data: { accountState: 'confirmed', rows: [{ payload: teamItem({ id: 'A-1', title: '只读缓存行' }) }], syncState: null } };
      }
      return { ok: true, data: { revision: 1 } };
    });
    const api = (window as unknown as { sparkii: never }).sparkii;
    render(<ApprovalInboxProvider api={api}><TenderRadarSurface {...props} radarApi={new RadarApi(api, transport)} personalStore={store} /></ApprovalInboxProvider>);
    fireEvent.click(screen.getByRole('button', { name: '打开聊天' }));
    await screen.findByText('只读缓存行');
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await screen.findByText('平台登录已失效，请重新登录');
    expect(screen.queryByText(/无法连接招标雷达/)).toBeNull();
    expect(screen.queryByText('离线')).toBeNull();
    expect(screen.getByText('只读缓存行')).toBeTruthy();
    expect(syncPhase).toBe(2);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(syncPhase).toBe(2);
  });

  it('N7 sync skipped（capability 竞态）：回退旧 client.listTenders 路径显示列表行', async () => {
    let syncCalls = 0;
    setLocalActions(async (action) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'ready', legacy: false, confirmed: true, enabled: { lifecycle: true, delta: true, annotations: false, writeIdempotency: true } } };
      if (action === 'radar.lifecycle.sync') { syncCalls += 1; return { ok: true, data: { ok: true, skipped: true, reason: 'capability-unknown' } }; }
      if (action === 'radar.lifecycle.snapshot') return { ok: true, data: { accountState: 'unconfirmed', rows: [], syncState: null } };
      return { ok: true, data: { revision: 1 } };
    });
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [teamItem({ title: '旧列表回退商机' })], page: { hasMore: false } });
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    };
    const api = (window as unknown as { sparkii: never }).sparkii;
    render(<ApprovalInboxProvider api={api}><TenderRadarSurface {...props} radarApi={new RadarApi(api, transport)} personalStore={store} /></ApprovalInboxProvider>);
    fireEvent.click(screen.getByRole('button', { name: '打开聊天' }));
    await screen.findByText('旧列表回退商机');
    expect(syncCalls).toBe(1);
    expect(transport.requests.filter((request) => request.method === 'GET' && request.path === '/v1/tenders')).toHaveLength(1);
  });

  it('R3 反例：export 分析子资源 404 仅动作级错误，保留列表行/详情，不显示下线卡', async () => {
    const withAnalysis = teamItem({
      hasDetail: true,
      analysisSummary: { analysisId: 'A-1', type: 'team', version: 2, status: 'succeeded', createdAt: '2026-12-01T00:00:00+08:00' },
    });
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [withAnalysis], page: { hasMore: false } });
      if (request.path === '/v1/tenders/T-1' && request.method === 'GET') return json({ ...withAnalysis, attachments: [], versions: [] });
      if (request.path === '/v1/analyses/A-1/status' && request.method === 'GET') {
        return json({ analysisId: 'A-1', tenderId: 'T-1', status: 'succeeded', stage: 'completed', progress: 100, updatedAt: '2026-12-01T00:01:00+08:00' });
      }
      if (request.path === '/v1/analyses/A-1' && request.method === 'GET') {
        return json({
          analysisId: 'A-1', tenderId: 'T-1', tenderVersion: 2, type: 'team', status: 'succeeded', version: 2,
          visibility: 'team', summary: '摘要', sections: [], citations: [], rubricVersion: 'v1', modelVersion: 'm',
          triggeredBy: 'u1', createdAt: '2026-12-01T00:00:00+08:00', completedAt: '2026-12-01T00:01:00+08:00',
        });
      }
      if (request.path === '/v1/analyses/A-1/export' && request.method === 'POST') {
        return json({ error: { code: 'NOT_FOUND', message: 'analysis not found' } }, 404);
      }
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    };
    await openTeamTender();
    const exportBtn = await screen.findByTestId('export-brief') as HTMLButtonElement;
    await waitFor(() => expect(exportBtn.disabled).toBe(false));
    fireEvent.click(exportBtn);
    fireEvent.click(within(await screen.findByRole('dialog', { name: '导出团队简报' })).getByRole('button', { name: '确认导出' }));
    await waitFor(() => expect(transport.posts('/export')).toHaveLength(1));
    expect(screen.queryByTestId('radar-conflict-card')).toBeNull();
    expect(screen.queryByText('内容已下线')).toBeNull();
    expect(screen.getByRole('heading', { name: '测试商机' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '返回列表' }));
    expect(screen.getByText('测试商机')).toBeTruthy();
  });
});

describe('R3 复审：RR1 stale load epoch / RR2 账号切换 manual+overlay / G1 G2 / N6', () => {
  const note = (id: string, tenderId: string, text: string) => ({ id, tenderId, text, createdAt: '2026-12-01T00:00:00Z', basedOn: 0 });
  function setLocalActions(handler: (action: string, args?: Record<string, unknown>) => Promise<{ ok: boolean; data?: unknown; error?: unknown }>) {
    sparkiiMock().connectorLocalAction.mockImplementation(async (_service: string, action: string, args?: Record<string, unknown>) => handler(action, args));
  }

  it('RR1 personal.load 旧响应晚到：不覆盖 B notes/manual/privacy/mode、不提前结束 B loading、A 不再发 sync/list', async () => {
    const resolvers: Array<(value: unknown) => void> = [];
    let loadCalls = 0;
    store = memoryStore(async (_service, action) => {
      if (action === 'personal.load') {
        loadCalls += 1;
        return await new Promise((resolve) => { resolvers.push(resolve); });
      }
      if (action === 'personal.privacy.recover') return { ok: true, data: { recovered: false } };
      return { ok: true, data: { revision: 1 } };
    });
    let phase: 'A' | 'B' = 'A';
    let syncCalls = 0;
    setLocalActions(async (action) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'ready', legacy: false, confirmed: true, enabled: { lifecycle: true, delta: true, annotations: false, writeIdempotency: true } } };
      if (action === 'radar.lifecycle.sync') { syncCalls += 1; return { ok: true, data: { ok: true, status: 'synced' } }; }
      if (action === 'radar.lifecycle.snapshot') {
        return { ok: true, data: { accountState: 'confirmed', rows: phase === 'A' ? [] : [{ payload: teamItem({ id: 'B-1', title: 'B团队商机' }) }], syncState: null } };
      }
      return { ok: true, data: { revision: 1 } };
    });
    const api = (window as unknown as { sparkii: never }).sparkii;
    render(<ApprovalInboxProvider api={api}><TenderRadarSurface {...props} radarApi={new RadarApi(api, transport)} personalStore={store} /></ApprovalInboxProvider>);
    fireEvent.click(screen.getByRole('button', { name: '打开聊天' }));
    await waitFor(() => expect(loadCalls).toBe(1));
    // Switch while A personal.load is still pending; B load starts and suspends on its own personal.load.
    phase = 'B';
    act(() => { emitWindow('radar-cache-changed', { reason: 'account-changed' }); });
    await waitFor(() => expect(loadCalls).toBe(2));
    // Release stale A response with A-only manual/overlay/privacy.
    await act(async () => {
      resolvers[0]!({ ok: true, data: personalData([manualOpportunity('M-A', 'A账号手动商机')], { 'T-A': [note('nA', 'T-A', 'A的批注')] }, { privateModelAllowed: true, personalContextAllowed: true }) });
      await Promise.resolve();
    });
    expect(screen.queryByText('A账号手动商机')).toBeNull();
    expect(syncCalls).toBe(0);
    // Old load's finally must not clear B's in-flight loading state.
    expect(document.querySelector('.ticker-status')?.getAttribute('aria-label')).toBe('同步中');
    expect(transport.requests.filter((request) => request.method === 'GET' && request.path === '/v1/tenders')).toHaveLength(0);
    // Release B data: B manual/team rows/privacy render, loading ends.
    await act(async () => {
      resolvers[1]!({ ok: true, data: personalData([manualOpportunity('M-B', 'B账号手动商机')], { 'B-1': [note('nB', 'B-1', 'B的批注')] }, { privateModelAllowed: false, personalContextAllowed: false }) });
      await Promise.resolve();
    });
    await screen.findByText('B账号手动商机');
    await screen.findByText('B团队商机');
    await waitFor(() => expect(syncCalls).toBe(1));
    await waitFor(() => expect(document.querySelector('.ticker-status')?.getAttribute('aria-label')).toBe('已同步'));
    expect(screen.queryByText('A账号手动商机')).toBeNull();
    expect(screen.queryByText('A的批注')).toBeNull();
    expect(screen.getByRole('button', { name: '我的商机' }).getAttribute('aria-pressed')).toBe('false');
  });

  it('RR1 initialize 旧响应晚到：旧 mock 配置不覆盖 B live/mode/rows/notes，A 不再发 sync/list', async () => {
    let resolveAConfig!: (value: unknown) => void;
    let configCalls = 0;
    sparkiiMock().connectorGetConfig.mockImplementation(() => {
      configCalls += 1;
      if (configCalls === 1) return new Promise((resolve) => { resolveAConfig = resolve; });
      return Promise.resolve({ ok: true, configured: true, mode: 'live' });
    });
    let personalLoads = 0;
    store = memoryStore(async (_service, action) => {
      if (action === 'personal.load') {
        personalLoads += 1;
        const isA = personalLoads === 1;
        return {
          ok: true,
          data: isA
            ? personalData([manualOpportunity('M-A', 'A账号手动商机')], { 'T-A': [note('nA', 'T-A', 'A的批注')] }, { privateModelAllowed: true, personalContextAllowed: true })
            : personalData([manualOpportunity('M-B', 'B账号手动商机')], { 'B-1': [note('nB', 'B-1', 'B的批注')] }, { privateModelAllowed: false, personalContextAllowed: false }),
        };
      }
      if (action === 'personal.privacy.recover') return { ok: true, data: { recovered: false } };
      return { ok: true, data: { revision: 1 } };
    });
    let phase: 'A' | 'B' = 'A';
    let syncCalls = 0;
    setLocalActions(async (action) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'ready', legacy: false, confirmed: true, enabled: { lifecycle: true, delta: true, annotations: false, writeIdempotency: true } } };
      if (action === 'radar.lifecycle.sync') { syncCalls += 1; return { ok: true, data: { ok: true, status: 'synced' } }; }
      if (action === 'radar.lifecycle.snapshot') {
        return { ok: true, data: { accountState: 'confirmed', rows: phase === 'A' ? [] : [{ payload: teamItem({ id: 'B-1', title: 'B团队商机' }) }], syncState: null } };
      }
      return { ok: true, data: { revision: 1 } };
    });
    const api = (window as unknown as { sparkii: never }).sparkii;
    render(<ApprovalInboxProvider api={api}><TenderRadarSurface {...props} radarApi={new RadarApi(api, transport)} personalStore={store} /></ApprovalInboxProvider>);
    fireEvent.click(screen.getByRole('button', { name: '打开聊天' }));
    await waitFor(() => expect(configCalls).toBe(1));
    // B load completes while A initialize is still pending.
    phase = 'B';
    act(() => { emitWindow('radar-cache-changed', { reason: 'account-changed' }); });
    await screen.findByText('B团队商机');
    await screen.findByText('B账号手动商机');
    await waitFor(() => expect(syncCalls).toBe(1));
    expect(screen.getByTestId('tender-radar').getAttribute('data-mode')).toBe('live');
    // Late A initialize returns mock config; must not flip mode or state.
    await act(async () => {
      resolveAConfig({ ok: true, configured: true, mode: 'mock' });
      await Promise.resolve();
    });
    expect(screen.getByTestId('tender-radar').getAttribute('data-mode')).toBe('live');
    expect(screen.getByText('B团队商机')).toBeTruthy();
    expect(screen.getByText('B账号手动商机')).toBeTruthy();
    expect(screen.queryByText('A账号手动商机')).toBeNull();
    expect(syncCalls).toBe(1);
    expect(screen.getByRole('button', { name: '我的商机' }).getAttribute('aria-pressed')).toBe('false');
  });

  it('RR2 切 B 且新 load 慢：清场后任何时刻都不出现 A 的 manual/overlay，B 完成后只显示 B 数据', async () => {
    let resolveBLoad!: (value: unknown) => void;
    let personalLoads = 0;
    store = memoryStore(async (_service, action) => {
      if (action === 'personal.load') {
        personalLoads += 1;
        if (personalLoads === 1) {
          return { ok: true, data: personalData([manualOpportunity('M-A', 'A账号手动商机')], { 'M-A': [note('nA', 'M-A', 'A的批注')] }, { privateModelAllowed: true, personalContextAllowed: false }) };
        }
        return await new Promise((resolve) => { resolveBLoad = resolve; });
      }
      if (action === 'personal.privacy.recover') return { ok: true, data: { recovered: false } };
      return { ok: true, data: { revision: 1 } };
    });
    let phase: 'A' | 'B' = 'A';
    setLocalActions(async (action) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'ready', legacy: false, confirmed: true, enabled: { lifecycle: true, delta: true, annotations: false, writeIdempotency: true } } };
      if (action === 'radar.lifecycle.sync') return { ok: true, data: { ok: true, status: 'synced' } };
      if (action === 'radar.lifecycle.snapshot') {
        return { ok: true, data: { accountState: 'confirmed', rows: phase === 'A' ? [] : [{ payload: teamItem({ id: 'B-1', title: 'B团队商机' }) }], syncState: null } };
      }
      return { ok: true, data: { revision: 1 } };
    });
    const api = (window as unknown as { sparkii: never }).sparkii;
    render(<ApprovalInboxProvider api={api}><TenderRadarSurface {...props} radarApi={new RadarApi(api, transport)} personalStore={store} /></ApprovalInboxProvider>);
    fireEvent.click(screen.getByRole('button', { name: '打开聊天' }));
    await screen.findByText('A账号手动商机');
    // Open A manual detail → personal tab shows A overlay.
    fireEvent.click(screen.getByText('A账号手动商机'));
    fireEvent.click(await screen.findByRole('tab', { name: /我的补充/ }));
    await screen.findByText('A的批注');
    phase = 'B';
    act(() => { emitWindow('radar-cache-changed', { reason: 'account-changed' }); });
    // Immediately after switch (B load pending): no A manual/overlay anywhere.
    expect(screen.queryByText('A账号手动商机')).toBeNull();
    expect(screen.queryByText('A的批注')).toBeNull();
    await waitFor(() => expect(personalLoads).toBe(2));
    expect(screen.queryByText('A账号手动商机')).toBeNull();
    expect(screen.queryByText('A的批注')).toBeNull();
    // Release B data (different manual/overlay).
    await act(async () => {
      resolveBLoad({ ok: true, data: personalData([manualOpportunity('M-B', 'B账号手动商机')], { 'M-B': [note('nB', 'M-B', 'B的批注')] }, { privateModelAllowed: false, personalContextAllowed: false }) });
      await Promise.resolve();
    });
    await screen.findByText('B账号手动商机');
    expect(screen.queryByText('A账号手动商机')).toBeNull();
    expect(screen.queryByText('A的批注')).toBeNull();
    fireEvent.click(screen.getByText('B账号手动商机'));
    fireEvent.click(await screen.findByRole('tab', { name: /我的补充/ }));
    await screen.findByText('B的批注');
    expect(screen.queryByText('A的批注')).toBeNull();
    expect(screen.getByRole('button', { name: '我的商机' }).getAttribute('aria-pressed')).toBe('false');
  });

  it('RR2 切 B 且新 load 失败：A 的 manual/overlay 也不得残留显示', async () => {
    let personalLoads = 0;
    store = memoryStore(async (_service, action) => {
      if (action === 'personal.load') {
        personalLoads += 1;
        if (personalLoads === 1) {
          return { ok: true, data: personalData([manualOpportunity('M-A', 'A账号手动商机')], { 'M-A': [note('nA', 'M-A', 'A的批注')] }, { privateModelAllowed: true, personalContextAllowed: true }) };
        }
        return { ok: false, error: { code: 'CONNECTOR_IO', message: 'offline' } };
      }
      if (action === 'personal.privacy.recover') return { ok: true, data: { recovered: false } };
      return { ok: true, data: { revision: 1 } };
    });
    setLocalActions(async (action) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'legacy', legacy: true, confirmed: true, enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false } } };
      return { ok: true, data: { revision: 1 } };
    });
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [], page: { hasMore: false } });
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    };
    const api = (window as unknown as { sparkii: never }).sparkii;
    render(<ApprovalInboxProvider api={api}><TenderRadarSurface {...props} radarApi={new RadarApi(api, transport)} personalStore={store} /></ApprovalInboxProvider>);
    fireEvent.click(screen.getByRole('button', { name: '打开聊天' }));
    await screen.findByText('A账号手动商机');
    act(() => { emitWindow('radar-cache-changed', { reason: 'account-changed' }); });
    expect(screen.queryByText('A账号手动商机')).toBeNull();
    expect(screen.queryByText('A的批注')).toBeNull();
    await waitFor(() => expect(personalLoads).toBe(2));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(screen.queryByText('A账号手动商机')).toBeNull();
    expect(screen.queryByText('A的批注')).toBeNull();
    expect(store.snapshot().manual).toEqual([]);
    expect(store.snapshot().overlays).toEqual({});
  });

  it('G1 legacy list 403：旧团队行清空但 manual 行保留，无权文案/offline=false', async () => {
    store = memoryStore(async (_service, action) => {
      if (action === 'personal.load') return { ok: true, data: personalData([manualOpportunity('M-keep', '保留的手动商机')]) };
      if (action === 'personal.privacy.recover') return { ok: true, data: { recovered: false } };
      return { ok: true, data: { revision: 1 } };
    });
    setLocalActions(async (action) => action === 'radar.capabilities.get'
      ? { ok: true, data: { state: 'legacy', legacy: true, confirmed: true, enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false } } }
      : { ok: true, data: { revision: 1 } });
    let listCalls = 0;
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders' && request.method === 'GET') {
        listCalls += 1;
        return listCalls === 1
          ? json({ items: [teamItem({ title: '旧团队行' })], page: { hasMore: false } })
          : json({ error: { code: 'FORBIDDEN', message: 'no radar' } }, 403);
      }
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    };
    const api = (window as unknown as { sparkii: never }).sparkii;
    render(<ApprovalInboxProvider api={api}><TenderRadarSurface {...props} radarApi={new RadarApi(api, transport)} personalStore={store} /></ApprovalInboxProvider>);
    fireEvent.click(screen.getByRole('button', { name: '打开聊天' }));
    await screen.findByText('旧团队行');
    await screen.findByText('保留的手动商机');
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await screen.findByText('当前账号无权查看团队商机');
    expect(document.querySelector('.ticker-status')?.getAttribute('aria-label')).toBe('当前账号无权查看团队商机');
    expect(screen.queryByText('旧团队行')).toBeNull();
    expect(screen.getByText('保留的手动商机')).toBeTruthy();
    expect(screen.queryByText(/无法连接招标雷达/)).toBeNull();
    expect(screen.queryByText('离线')).toBeNull();
    expect(listCalls).toBe(2);
  });

  it('RR2 PersonalStore.resetForAccountSwitch 丢弃 in-flight 旧账号 personal.load（epoch）', async () => {
    let resolveA!: (value: unknown) => void;
    let loads = 0;
    const storeUnderTest = new PersonalStore({
      connectorLocalAction: async (_service, action) => {
        if (action !== 'personal.load') return { ok: true, data: { revision: 1 } };
        loads += 1;
        if (loads === 1) return await new Promise((resolve) => { resolveA = resolve; });
        return { ok: true, data: personalData([manualOpportunity('M-B', 'B账号手动商机')]) };
      },
    });
    const pendingA = storeUnderTest.load();
    storeUnderTest.resetForAccountSwitch();
    expect(storeUnderTest.snapshot().manual).toEqual([]);
    expect(storeUnderTest.snapshot().overlays).toEqual({});
    resolveA({ ok: true, data: personalData([manualOpportunity('M-A', 'A账号手动商机')], { 'M-A': [note('nA', 'M-A', 'A的批注')] }) });
    await pendingA;
    expect(storeUnderTest.snapshot().manual).toEqual([]);
    expect(storeUnderTest.snapshot().overlays).toEqual({});
    await storeUnderTest.load();
    expect(storeUnderTest.snapshot().manual.map((item) => item.title)).toEqual(['B账号手动商机']);
  });

  it('N6 统一：仅 NOT_FOUND 的 tender 级写触发删除；TARGET_UNKNOWN 与分析子资源 404 不删除', () => {
    expect(isTenderLevelNotFound('NOT_FOUND', 'claim')).toBe(true);
    expect(isTenderLevelNotFound('NOT_FOUND', 'release')).toBe(true);
    expect(isTenderLevelNotFound('NOT_FOUND', 'status')).toBe(true);
    expect(isTenderLevelNotFound('NOT_FOUND', 'generate')).toBe(true);
    expect(isTenderLevelNotFound('TARGET_UNKNOWN', 'claim')).toBe(false);
    expect(isTenderLevelNotFound('NOT_FOUND', 'export')).toBe(false);
    expect(isTenderLevelNotFound('NOT_FOUND', 'feedback')).toBe(false);
    expect(isTenderLevelNotFound('NOT_FOUND', 'cancel-analysis')).toBe(false);
  });
});

describe('R4 RR2-M：PersonalStore/UI 非 load 写操作账号代际守卫 + N-A loadSettings epoch', () => {
  const note = (id: string, tenderId: string, text: string) => ({ id, tenderId, text, createdAt: '2026-12-01T00:00:00Z', basedOn: 0 });
  const draft = (body: string) => ({ body, updatedAt: '2026-12-01T00:00:00Z', baseRevision: 0 });
  function setLocalActions(handler: (action: string, args?: Record<string, unknown>) => Promise<{ ok: boolean; data?: unknown; error?: unknown }>) {
    sparkiiMock().connectorLocalAction.mockImplementation(async (_service: string, action: string, args?: Record<string, unknown>) => handler(action, args));
  }

  it('RR2-M PersonalStore：notes.set/manual.save/draft.save/privacy.prepare 等旧账号响应切号后全部丢弃，B snapshot 与状态不被覆盖；同账号正常保存仍生效', async () => {
    const dataA = personalData(
      [manualOpportunity('M-A', 'A账号手动商机')],
      { 'M-A': [note('nA', 'M-A', 'A的批注')] },
      { privateModelAllowed: true, personalContextAllowed: false },
      { 'M-A': draft('A的草稿') },
    );
    const dataB = personalData(
      [manualOpportunity('M-B', 'B账号手动商机')],
      { 'M-B': [note('nB', 'M-B', 'B的批注')] },
      { privateModelAllowed: false, personalContextAllowed: true },
      { 'M-B': draft('B的草稿') },
    );
    const pending = new Map<string, Array<(value: unknown) => void>>();
    let loads = 0;
    const storeUnderTest = new PersonalStore({
      connectorLocalAction: async (_service, action) => {
        if (action === 'personal.load') {
          loads += 1;
          return { ok: true, data: loads === 1 ? dataA : dataB };
        }
        if (action === 'personal.privacy.recover') return { ok: true, data: { recovered: false } };
        if ([
          'personal.notes.set', 'personal.manual.save', 'radar.annotation.draft.save',
          'personal.privacy.prepare', 'personal.privacy.commit', 'personal.contact.delete',
          'personal.archive', 'personal.status', 'radar.annotation.draft.delete',
        ].includes(action)) {
          return await new Promise((resolve) => {
            const list = pending.get(action) ?? [];
            list.push(resolve);
            pending.set(action, list);
          });
        }
        return { ok: true, data: { revision: 1 } };
      },
    });
    await storeUnderTest.load();
    expect(storeUnderTest.snapshot().manual.map((item) => item.id)).toEqual(['M-A']);
    const calls: Array<Promise<unknown>> = [
      storeUnderTest.setNotes('M-A', [note('nA2', 'M-A', 'A待保存批注')]),
      storeUnderTest.addManual(manualOpportunity('M-A2', 'A新增手动商机')),
      storeUnderTest.saveAnnotationDraft('M-A', draft('A待保存草稿')),
      storeUnderTest.preparePrivacy({ privateModelAllowed: true, personalContextAllowed: true }),
      storeUnderTest.commitPrivacy({ privateModelAllowed: true, personalContextAllowed: true }, 3),
      storeUnderTest.deleteContact('M-A'),
      storeUnderTest.archiveShared(manualOpportunity('M-A', 'A账号手动商机'), 'T-share'),
      storeUnderTest.updateStatus('M-A', 'following').then(() => 'ok', (error: unknown) => error),
      storeUnderTest.deleteAnnotationDraft('M-A'),
    ];
    await waitFor(() => expect([...pending.keys()].sort()).toEqual([
      'personal.archive', 'personal.contact.delete', 'personal.manual.save', 'personal.notes.set',
      'personal.privacy.commit', 'personal.privacy.prepare', 'personal.status',
      'radar.annotation.draft.delete', 'radar.annotation.draft.save',
    ]));
    // Switch account: reset epoch + load B completes while all A mutations are still in flight.
    storeUnderTest.resetForAccountSwitch();
    await storeUnderTest.load();
    expect(storeUnderTest.snapshot()).toMatchObject({
      manual: [expect.objectContaining({ id: 'M-B' })],
      overlays: { 'M-B': [expect.objectContaining({ text: 'B的批注' })] },
      annotationDrafts: { 'M-B': expect.objectContaining({ body: 'B的草稿' }) },
      privacy: { privateModelAllowed: false, personalContextAllowed: true },
    });
    // Release stale A responses (including a fatal-looking connector error on one action and success A payload on others).
    for (const [action, resolvers] of pending) {
      for (const resolve of resolvers) {
        if (action === 'personal.privacy.prepare') {
          resolve({ ok: true, data: { data: dataA, revision: 4, restricting: false } });
        } else if (action === 'personal.privacy.commit') {
          resolve({ ok: true, data: dataA });
        } else if (action === 'personal.contact.delete') {
          resolve({ ok: false, error: { code: 'CONNECTOR_IO', message: 'old account fatal' } });
        } else {
          resolve({ ok: true, data: dataA });
        }
      }
    }
    await Promise.allSettled(calls);
    // B snapshot/state remains intact; fatal old-account failure did not flip available/error.
    expect(storeUnderTest.available).toBe(true);
    expect(storeUnderTest.error).toBeNull();
    expect(storeUnderTest.snapshot()).toMatchObject({
      manual: [expect.objectContaining({ id: 'M-B' })],
      overlays: { 'M-B': [expect.objectContaining({ text: 'B的批注' })] },
      annotationDrafts: { 'M-B': expect.objectContaining({ body: 'B的草稿' }) },
      privacy: { privateModelAllowed: false, personalContextAllowed: true },
    });
    expect(storeUnderTest.snapshot().manual.map((item) => item.id)).toEqual(['M-B']);
    expect(storeUnderTest.snapshot().overlays).not.toHaveProperty('M-A');
    expect(storeUnderTest.snapshot().annotationDrafts).not.toHaveProperty('M-A');

    // Reverse assertion: same-account normal mutations still apply.
    let current = personalData([]);
    const liveStore = new PersonalStore({
      connectorLocalAction: async (_service, action, args) => {
        if (action === 'personal.load') return { ok: true, data: current };
        if (action === 'personal.notes.set') {
          current = personalData([], { [String(args?.tenderId)]: args?.notes as unknown[] });
          return { ok: true, data: current };
        }
        if (action === 'personal.manual.save') {
          current = personalData([args?.item as ReturnType<typeof manualOpportunity>], current.overlays, current.privacy, current.annotationDrafts);
          return { ok: true, data: current };
        }
        if (action === 'radar.annotation.draft.save') {
          current = personalData(current.manual, current.overlays, current.privacy, { [String(args?.tenderId)]: args?.draft });
          return { ok: true, data: current };
        }
        if (action === 'personal.privacy.prepare') {
          const privacy = args?.privacy as { privateModelAllowed: boolean; personalContextAllowed: boolean };
          const next = personalData(current.manual, current.overlays, privacy, current.annotationDrafts);
          return { ok: true, data: { data: next, revision: 1, restricting: false } };
        }
        return { ok: true, data: { revision: 1 } };
      },
    });
    await liveStore.load();
    await liveStore.setNotes('T-1', [note('n-live', 'T-1', '正常保存批注')]);
    expect(liveStore.snapshot().overlays['T-1']?.[0]).toMatchObject({ text: '正常保存批注' });
    await liveStore.addManual(manualOpportunity('M-live', '正常新增手动商机'));
    expect(liveStore.snapshot().manual.map((item) => item.id)).toContain('M-live');
    await liveStore.saveAnnotationDraft('T-1', draft('正常保存草稿'));
    expect(liveStore.snapshot().annotationDrafts['T-1']).toMatchObject({ body: '正常保存草稿' });
    await liveStore.preparePrivacy({ privateModelAllowed: true, personalContextAllowed: true });
    expect(liveStore.snapshot().privacy).toEqual({ privateModelAllowed: true, personalContextAllowed: true });
  });

  it('RR2-M UI：notes.set 挂起时切 B，释放 A 响应后 B 的 notes/snapshot 不被覆盖', async () => {
    const dataA = personalData(
      [manualOpportunity('M-A', 'A账号手动商机')],
      { 'M-A': [note('nA', 'M-A', 'A原批注')] },
      { privateModelAllowed: false, personalContextAllowed: false },
      { 'M-A': draft('A的草稿') },
    );
    const dataB = personalData(
      [manualOpportunity('M-B', 'B账号手动商机')],
      { 'M-B': [note('nB', 'M-B', 'B原批注')] },
      { privateModelAllowed: false, personalContextAllowed: false },
      { 'M-B': draft('B的草稿') },
    );
    let resolveNotesSet!: (value: unknown) => void;
    let loads = 0;
    store = memoryStore(async (_service, action) => {
      if (action === 'personal.load') {
        loads += 1;
        return { ok: true, data: loads === 1 ? dataA : dataB };
      }
      if (action === 'personal.privacy.recover') return { ok: true, data: { recovered: false } };
      if (action === 'personal.notes.set') return await new Promise((resolve) => { resolveNotesSet = resolve; });
      return { ok: true, data: { revision: 1 } };
    });
    setLocalActions(async (action) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'legacy', legacy: true, confirmed: true, enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false } } };
      return { ok: true, data: { revision: 1 } };
    });
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [], page: { hasMore: false } });
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    };
    const api = (window as unknown as { sparkii: never }).sparkii;
    render(<ApprovalInboxProvider api={api}><TenderRadarSurface {...props} radarApi={new RadarApi(api, transport)} personalStore={store} /></ApprovalInboxProvider>);
    fireEvent.click(screen.getByRole('button', { name: '打开聊天' }));
    await screen.findByText('A账号手动商机');
    fireEvent.click(screen.getByText('A账号手动商机'));
    fireEvent.click(await screen.findByRole('tab', { name: /我的补充/ }));
    fireEvent.change(screen.getByRole('textbox', { name: '我的补充' }), { target: { value: 'A新批注' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(resolveNotesSet).toBeDefined());
    act(() => { emitWindow('radar-cache-changed', { reason: 'account-changed' }); });
    await screen.findByText('B账号手动商机');
    expect(screen.queryByText('A账号手动商机')).toBeNull();
    await act(async () => {
      resolveNotesSet({ ok: true, data: personalData(dataA.manual, { 'M-A': [note('nA', 'M-A', 'A原批注'), note('nA2', 'M-A', 'A新批注')] }, dataA.privacy, dataA.annotationDrafts) });
      await Promise.resolve();
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(store.snapshot().manual.map((item) => item.id)).toEqual(['M-B']);
    expect(store.snapshot().overlays).toEqual({ 'M-B': [expect.objectContaining({ text: 'B原批注' })] });
    expect(store.snapshot().annotationDrafts).toEqual({ 'M-B': expect.objectContaining({ body: 'B的草稿' }) });
    fireEvent.click(screen.getByText('B账号手动商机'));
    fireEvent.click(await screen.findByRole('tab', { name: /我的补充/ }));
    await screen.findByText('B原批注');
    expect(screen.queryByText('A原批注')).toBeNull();
    expect(screen.queryByText('A新批注')).toBeNull();
    expect(store.available).toBe(true);
    expect(store.error).toBeNull();
  });

  it('RR2-M UI：privacy.prepare 挂起时切 B，释放 A 响应后 B 隐私开关/snapshot 不被覆盖、无旧账号 notice', async () => {
    const dataA = personalData([manualOpportunity('M-A', 'A账号手动商机')], {}, { privateModelAllowed: false, personalContextAllowed: false });
    const dataB = personalData([manualOpportunity('M-B', 'B账号手动商机')], {}, { privateModelAllowed: false, personalContextAllowed: false });
    let resolvePrepare!: (value: unknown) => void;
    let loads = 0;
    store = memoryStore(async (_service, action) => {
      if (action === 'personal.load') { loads += 1; return { ok: true, data: loads === 1 ? dataA : dataB }; }
      if (action === 'personal.privacy.recover') return { ok: true, data: { recovered: false } };
      if (action === 'personal.privacy.prepare') return await new Promise((resolve) => { resolvePrepare = resolve; });
      return { ok: true, data: { revision: 1 } };
    });
    setLocalActions(async (action) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'legacy', legacy: true, confirmed: true, enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false } } };
      return { ok: true, data: { revision: 1 } };
    });
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [], page: { hasMore: false } });
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    };
    const api = (window as unknown as { sparkii: never }).sparkii;
    render(<ApprovalInboxProvider api={api}><TenderRadarSurface {...props} radarApi={new RadarApi(api, transport)} personalStore={store} /></ApprovalInboxProvider>);
    fireEvent.click(screen.getByRole('button', { name: '打开聊天' }));
    await screen.findByText('A账号手动商机');
    fireEvent.click(screen.getByRole('button', { name: '我的商机' }));
    await waitFor(() => expect(resolvePrepare).toBeDefined());
    act(() => { emitWindow('radar-cache-changed', { reason: 'account-changed' }); });
    await screen.findByText('B账号手动商机');
    expect(screen.getByRole('button', { name: '我的商机' }).getAttribute('aria-pressed')).toBe('false');
    await act(async () => {
      resolvePrepare({ ok: true, data: { data: personalData(dataA.manual, {}, { privateModelAllowed: true, personalContextAllowed: false }, dataA.annotationDrafts), revision: 5, restricting: false } });
      await Promise.resolve();
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(store.snapshot().manual.map((item) => item.id)).toEqual(['M-B']);
    expect(store.snapshot().privacy).toEqual({ privateModelAllowed: false, personalContextAllowed: false });
    expect(screen.getByRole('button', { name: '我的商机' }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByText(/已允许相关内容进入对话/)).toBeNull();
    expect(store.available).toBe(true);
    expect(store.error).toBeNull();
  });

  it('N-A loadSettings：account-changed 清空并重载 usage/news，旧账号 /v1/usage 晚到不覆盖 B 额度', async () => {
    const dataA = personalData([manualOpportunity('M-A', 'A账号手动商机')], {}, { privateModelAllowed: false, personalContextAllowed: false });
    const dataB = personalData([manualOpportunity('M-B', 'B账号手动商机')], {}, { privateModelAllowed: false, personalContextAllowed: false });
    let loads = 0;
    store = memoryStore(async (_service, action) => {
      if (action === 'personal.load') { loads += 1; return { ok: true, data: loads === 1 ? dataA : dataB }; }
      if (action === 'personal.privacy.recover') return { ok: true, data: { recovered: false } };
      return { ok: true, data: { revision: 1 } };
    });
    setLocalActions(async (action) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'legacy', legacy: true, confirmed: true, enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false } } };
      return { ok: true, data: { revision: 1 } };
    });
    let resolveAUsage!: (value: Response) => void;
    let usageCalls = 0;
    let newsCalls = 0;
    let resolveANews!: (value: Response) => void;
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [teamItem({ id: 'B-1', title: 'B团队商机' })], page: { hasMore: false } });
      if (request.path === '/v1/tenders/B-1' && request.method === 'GET') return json({ ...teamItem({ id: 'B-1', title: 'B团队商机' }), attachments: [], versions: [] });
      if (request.path === '/v1/news' && request.method === 'GET') {
        newsCalls += 1;
        if (newsCalls === 1) return await new Promise<Response>((resolve) => { resolveANews = resolve; });
        return json([{ id: 'N-B', category: 'c', title: 'B新闻标题', summary: 'B摘要', url: 'https://example.invalid/b', publishedAt: '2026-12-02T00:00:00+08:00', source: '来源' }]);
      }
      if (request.path === '/v1/usage' && request.method === 'GET') {
        usageCalls += 1;
        if (usageCalls === 1) return await new Promise<Response>((resolve) => { resolveAUsage = resolve; });
        return json({ dailyAnalysis: { used: 1, limit: 10 } });
      }
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    };
    const api = (window as unknown as { sparkii: never }).sparkii;
    render(<ApprovalInboxProvider api={api}><TenderRadarSurface {...props} radarApi={new RadarApi(api, transport)} personalStore={store} /></ApprovalInboxProvider>);
    fireEvent.click(screen.getByRole('button', { name: '打开聊天' }));
    await waitFor(() => expect(usageCalls).toBe(1));
    await waitFor(() => expect(newsCalls).toBe(1));
    // Switch to B while A usage/news are pending; B settings load completes.
    act(() => { emitWindow('radar-cache-changed', { reason: 'account-changed' }); });
    await waitFor(() => expect(usageCalls).toBe(2));
    await waitFor(() => expect(newsCalls).toBe(2));
    await screen.findByText('B团队商机');
    await screen.findByTitle('B新闻标题');
    // Open B detail to observe quota line 1/10.
    fireEvent.click(screen.getByText('B团队商机'));
    await waitFor(() => expect(screen.getByTestId('quota-line').textContent).toContain('已用 1/10'));
    // Release stale A usage/news (7/10, A news); must be ignored by epoch guard.
    await act(async () => {
      resolveAUsage(json({ dailyAnalysis: { used: 7, limit: 10 } }));
      resolveANews(json([{ id: 'N-A', category: 'c', title: 'A新闻标题', summary: 'A摘要', url: 'https://example.invalid/a', publishedAt: '2026-12-01T00:00:00+08:00', source: '来源' }]));
      await Promise.resolve();
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(screen.getByTestId('quota-line').textContent).toContain('已用 1/10');
    expect(screen.getByTitle('B新闻标题')).toBeTruthy();
    expect(screen.queryByTitle('A新闻标题')).toBeNull();
  });
});

describe('R5 RR2-M UI 写/刷新/分享代际守卫 + 附件 sync 守卫', () => {
  const note = (id: string, tenderId: string, text: string) => ({ id, tenderId, text, createdAt: '2026-12-01T00:00:00Z', basedOn: 0 });
  const dataA = () => personalData([manualOpportunity('M-A', 'A手动商机')], { 'T-1': [note('nA', 'T-1', 'A的批注')] }, { privateModelAllowed: false, personalContextAllowed: false });
  const dataB = () => personalData([manualOpportunity('M-B', 'B手动商机')], { 'T-1': [note('nB', 'T-1', 'B的批注')] }, { privateModelAllowed: false, personalContextAllowed: false });
  const itemFor = (phase: 'A' | 'B', over: Record<string, unknown> = {}) => phase === 'A'
    ? teamItem({ id: 'T-1', title: 'A商机', revision: 5, ...over })
    : teamItem({ id: 'T-1', title: 'B商机', revision: 20, ...over });
  function setLocalActions(handler: (action: string, args?: Record<string, unknown>) => Promise<{ ok: boolean; data?: unknown; error?: unknown }>) {
    sparkiiMock().connectorLocalAction.mockImplementation(async (_service: string, action: string, args?: Record<string, unknown>) => handler(action, args));
  }
  function accountStore(phase: () => 'A' | 'B', handler?: (action: string, args?: Record<string, unknown>) => Promise<unknown>) {
    return memoryStore(async (_service, action, args) => {
      if (action === 'personal.load') return { ok: true, data: phase() === 'A' ? dataA() : dataB() };
      if (action === 'personal.privacy.recover') return { ok: true, data: { recovered: false } };
      if (handler) return await handler(action, args);
      return { ok: true, data: { revision: 1 } };
    });
  }
  async function openBDetail() {
    fireEvent.click(await screen.findByText('B商机'));
    await screen.findByTestId('claim-toggle');
  }
  async function startPendingBClaim(claimResolver: (value: TenderRadarTransportResponse<unknown>) => void) {
    fireEvent.click(screen.getByTestId('claim-toggle'));
    const claimDialog = await screen.findByRole('dialog', { name: '认领并跟进' });
    fireEvent.click(within(claimDialog).getByRole('button', { name: '确认认领' }));
    await waitFor(() => expect(claimResolver).toBeDefined());
    await waitFor(() => expect((screen.getByTestId('claim-toggle') as HTMLButtonElement).disabled).toBe(true));
  }
  const claimDisabled = () => (screen.getByTestId('claim-toggle') as HTMLButtonElement).disabled;
  const claimSuccess = () => json({
    userId: 'u-b', userName: 'B成员', claimedAt: '2026-12-24T18:00:00+08:00',
    revision: 21, contentVersion: 2, attachmentsVersion: 3, archiveState: 'active', archivedAt: null, archiveReason: null,
  });

  it('R5-1 exportAnalysis 挂起切 B：不覆盖 B 同 id 行/弹 A 导出模态，不清 B busy', async () => {
    let phase: 'A' | 'B' = 'A';
    let resolveExport!: (value: TenderRadarTransportResponse<unknown>) => void;
    let resolveBClaim!: (value: TenderRadarTransportResponse<unknown>) => void;
    let exportCalls = 0;     store = accountStore(() => phase);
    const aItem = itemFor('A', {
      hasDetail: true,
      analysisSummary: { analysisId: 'A-1', type: 'team', version: 2, status: 'succeeded', createdAt: '2026-12-01T00:00:00+08:00' },
    });
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [phase === 'A' ? aItem : itemFor('B')], page: { hasMore: false } });
      if (request.path === '/v1/tenders/T-1' && request.method === 'GET') return json({ ...(phase === 'A' ? aItem : itemFor('B')), attachments: [], versions: [] });
      if (request.path === '/v1/analyses/A-1/status' && request.method === 'GET') {
        return json({ analysisId: 'A-1', tenderId: 'T-1', status: 'succeeded', stage: 'completed', progress: 100, updatedAt: '2026-12-01T00:01:00+08:00' });
      }
      if (request.path === '/v1/analyses/A-1' && request.method === 'GET') {
        return json({
          analysisId: 'A-1', tenderId: 'T-1', tenderVersion: 2, type: 'team', status: 'succeeded', version: 2,
          visibility: 'team', summary: '摘要', sections: [], citations: [], rubricVersion: 'v1', modelVersion: 'm',
          triggeredBy: 'u1', createdAt: '2026-12-01T00:00:00+08:00', completedAt: '2026-12-01T00:01:00+08:00',
        });
      }
      if (request.path === '/v1/analyses/A-1/export' && request.method === 'POST') {
        exportCalls += 1;
        return await new Promise<TenderRadarTransportResponse<unknown>>((resolve) => { resolveExport = resolve; });
      }
      if (request.path === '/v1/tenders/T-1/claim' && request.method === 'POST') {
        return await new Promise<TenderRadarTransportResponse<unknown>>((resolve) => { resolveBClaim = resolve; });
      }
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    };
    await openTeamTender('A商机');
    const exportBtn = await screen.findByTestId('export-brief') as HTMLButtonElement;
    await waitFor(() => expect(exportBtn.disabled).toBe(false));
    fireEvent.click(exportBtn);
    fireEvent.click(within(await screen.findByRole('dialog', { name: '导出团队简报' })).getByRole('button', { name: '确认导出' }));
    await waitFor(() => expect(exportCalls).toBe(1));

    phase = 'B';
    act(() => { emitWindow('radar-cache-changed', { reason: 'account-changed' }); });
    await openBDetail();
    await startPendingBClaim((value) => { resolveBClaim(value); });
    expect(claimDisabled()).toBe(true);
    await act(async () => {
      resolveExport(json({
        exportId: 'E-A', url: 'https://example.invalid/export', expiresAt: '2030-01-01T00:00:00+08:00',
        revision: 9, contentVersion: 2, attachmentsVersion: 3, archiveState: 'active', archivedAt: null, archiveReason: null,
      }));
      await Promise.resolve();
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(screen.getByRole('heading', { name: 'B商机' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'A商机' })).toBeNull();
    expect(screen.queryByRole('dialog', { name: '导出简报' })).toBeNull();
    expect(screen.queryByTestId('radar-conflict-card')).toBeNull();
    // Old finally must not clear B busy while B claim is still pending.
    expect(claimDisabled()).toBe(true);
    resolveBClaim(claimSuccess());
    await waitFor(() => expect(screen.getByTestId('claim-toggle').textContent).toContain('取消认领'));
    fireEvent.click(await screen.findByRole('tab', { name: /我的补充/ }));
    await screen.findByText('B的批注');
    expect(screen.queryByText('A的批注')).toBeNull();
  });

  it('R5-1 createAnalysis 挂起切 B：不写 A 任务/不关 B 模态/不清 B busy', async () => {
    let phase: 'A' | 'B' = 'A';
    let resolveCreate!: (value: TenderRadarTransportResponse<unknown>) => void;
    let resolveBClaim!: (value: TenderRadarTransportResponse<unknown>) => void;
    let createCalls = 0;     store = accountStore(() => phase);
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [itemFor(phase)], page: { hasMore: false } });
      if (request.path === '/v1/tenders/T-1' && request.method === 'GET') return json({ ...itemFor(phase), attachments: [], versions: [] });
      if (request.path === '/v1/tenders/T-1/analyses' && request.method === 'POST') {
        createCalls += 1;
        return await new Promise<TenderRadarTransportResponse<unknown>>((resolve) => { resolveCreate = resolve; });
      }
      if (request.path === '/v1/tenders/T-1/claim' && request.method === 'POST') {
        return await new Promise<TenderRadarTransportResponse<unknown>>((resolve) => { resolveBClaim = resolve; });
      }
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    };
    await openTeamTender('A商机');
    fireEvent.click(screen.getByTestId('generate-detail'));
    const genDialog = await screen.findByRole('dialog', { name: '生成团队详评' });
    fireEvent.click(within(genDialog).getByRole('button', { name: '确认并生成' }));
    await waitFor(() => expect(createCalls).toBe(1));

    phase = 'B';
    act(() => { emitWindow('radar-cache-changed', { reason: 'account-changed' }); });
    await openBDetail();
    await startPendingBClaim((value) => { resolveBClaim(value); });
    await act(async () => {
      resolveCreate(json({
        analysisId: 'A-NEW', tenderId: 'T-1', tenderVersion: 2, status: 'running', stage: 'queued', progress: 0,
        updatedAt: '2026-12-24T18:00:00+08:00', cached: false, visibility: 'team',
        revision: 9, contentVersion: 2, attachmentsVersion: 3, archiveState: 'active', archivedAt: null, archiveReason: null,
      }));
      await Promise.resolve();
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(screen.getByRole('heading', { name: 'B商机' })).toBeTruthy();
    // Old finally must not clear B busy while B claim is still pending.
    expect(claimDisabled()).toBe(true);
    expect(transport.requests.filter((request) => request.path.includes('A-NEW'))).toHaveLength(0);
    expect(screen.queryByText(/正在生成团队详评|排队中|正在同步分析进度/)).toBeNull();
    expect(screen.queryByTestId('radar-conflict-card')).toBeNull();
    expect(screen.getByTestId('generate-detail').textContent).toContain('生成团队详评');
    resolveBClaim(claimSuccess());
    await waitFor(() => expect(screen.getByTestId('claim-toggle').textContent).toContain('取消认领'));
    expect(screen.getByRole('heading', { name: 'B商机' })).toBeTruthy();
  });

  it('R5-1 cancelAnalysis 挂起切 B：不把 A revision 回填到 B 同 id 行', async () => {
    const runningSummary = { analysisId: 'A-2', type: 'team', version: 2, status: 'running', createdAt: '2026-12-01T00:00:00+08:00' };
    const aItem = itemFor('A', { hasDetail: true, analysisSummary: runningSummary });
    let phase: 'A' | 'B' = 'A';
    let resolveCancel!: (value: TenderRadarTransportResponse<unknown>) => void;
    let cancelCalls = 0;
    store = accountStore(() => phase);
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [phase === 'A' ? aItem : itemFor('B')], page: { hasMore: false } });
      if (request.path === '/v1/tenders/T-1' && request.method === 'GET') return json({ ...(phase === 'A' ? aItem : itemFor('B')), attachments: [], versions: [] });
      if (request.path === '/v1/analyses/A-2/cancel' && request.method === 'POST') {
        cancelCalls += 1;
        return await new Promise<TenderRadarTransportResponse<unknown>>((resolve) => { resolveCancel = resolve; });
      }
      if (request.path === '/v1/tenders/T-1/claim' && request.method === 'POST') {
        return json({
          userId: 'u-b', userName: 'B成员', claimedAt: '2026-12-24T18:00:00+08:00',
          revision: 22, contentVersion: 2, attachmentsVersion: 3, archiveState: 'active', archivedAt: null, archiveReason: null,
        });
      }
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    };
    const api = (window as unknown as { sparkii: never }).sparkii;
    const radar = new RadarApi(api, transport);
    const running = { analysisId: 'A-2', tenderId: 'T-1', status: 'running', stage: 'reading_documents', progress: 30, updatedAt: '2026-12-01T00:00:30+08:00' };
    vi.spyOn(radar.client, 'getAnalysisStatus').mockResolvedValue(running as never);
    vi.spyOn(radar.client, 'subscribeAnalysisEvents').mockImplementation((_id, options) => ({
      async *[Symbol.asyncIterator]() {
        yield { id: 'e1', data: running } as never;
        await new Promise<void>((resolve) => {
          if (options?.signal?.aborted) { resolve(); return; }
          options?.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    }));
    await openTeamTender('A商机', radar);
    const cancelButton = await screen.findByRole('button', { name: '取消' });
    fireEvent.click(cancelButton);
    fireEvent.click(within(await screen.findByRole('dialog', { name: '取消团队详评' })).getByRole('button', { name: '确认取消' }));
    await waitFor(() => expect(cancelCalls).toBe(1));

    phase = 'B';
    act(() => { emitWindow('radar-cache-changed', { reason: 'account-changed' }); });
    await openBDetail();
    await act(async () => {
      resolveCancel(json({
        analysisId: 'A-2', tenderId: 'T-1', status: 'cancelled', stage: 'completed', progress: 100,
        updatedAt: '2026-12-24T18:00:00+08:00',
        revision: 9, contentVersion: 2, attachmentsVersion: 3, archiveState: 'active', archivedAt: null, archiveReason: null,
      }));
      await Promise.resolve();
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(screen.getByRole('heading', { name: 'B商机' })).toBeTruthy();
    expect(screen.queryByText('团队详评已取消')).toBeNull();
    expect(screen.queryByTestId('radar-conflict-card')).toBeNull();
    // Next B write still captures B's own revision 20 (not A cancel's revision 9).
    fireEvent.click(screen.getByTestId('claim-toggle'));
    fireEvent.click(within(await screen.findByRole('dialog', { name: '认领并跟进' })).getByRole('button', { name: '确认认领' }));
    await waitFor(() => expect(transport.posts('/claim')).toHaveLength(1));
    expect(transport.posts('/claim')[0]?.headers['If-Match']).toBe('W/"20"');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '认领并跟进' })).toBeNull());
  });

  it('R5-1 conflict refresh getTender 挂起切 B：A 刷新标题/详情不覆盖 B 同 id 行', async () => {
    let phase: 'A' | 'B' = 'A';
    let hangDetail = false;
    let resolveADetail!: (value: TenderRadarTransportResponse<unknown>) => void;
    store = accountStore(() => phase);
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [itemFor(phase)], page: { hasMore: false } });
      if (request.path === '/v1/tenders/T-1' && request.method === 'GET') {
        if (hangDetail && phase === 'A') {
          return await new Promise<TenderRadarTransportResponse<unknown>>((resolve) => { resolveADetail = resolve; });
        }
        return json({ ...itemFor(phase), attachments: [], versions: [] });
      }
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    };
    await openTeamTender('A商机');
    act(() => {
      emitWindow('radar-cache-changed', {
        reason: 'conflict-current', code: 'REVISION_CONFLICT', tenderId: 'T-1',
        current: { ...CURRENT, title: 'A冲突标题' },
      });
    });
    await screen.findByTestId('radar-conflict-card');
    hangDetail = true;
    const getsBefore = transport.gets('/v1/tenders/T-1').length;
    fireEvent.click(screen.getByTestId('conflict-refresh'));
    await waitFor(() => expect(transport.gets('/v1/tenders/T-1').length).toBe(getsBefore + 1));

    phase = 'B';
    act(() => { emitWindow('radar-cache-changed', { reason: 'account-changed' }); });
    await openBDetail();
    await act(async () => {
      resolveADetail(json({ ...itemFor('A', { title: 'A刷新标题', revision: 9 }), attachments: [], versions: [] }));
      await Promise.resolve();
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(screen.getByRole('heading', { name: 'B商机' })).toBeTruthy();
    expect(screen.queryByText('A刷新标题')).toBeNull();
    expect(screen.queryByText('A冲突标题')).toBeNull();
    expect(screen.queryByTestId('radar-conflict-card')).toBeNull();
    fireEvent.click(await screen.findByRole('tab', { name: /我的补充/ }));
    await screen.findByText('B的批注');
    expect(screen.queryByText('A的批注')).toBeNull();
  });

  it('R5-1 saveManual share 挂起切 B：share 返回后不再切私域/打开 A 手动项/发旧 notice，不清 B busy', async () => {
    let phase: 'A' | 'B' = 'A';
    let resolveShare!: (value: TenderRadarTransportResponse<unknown>) => void;
    let resolveBClaim!: (value: TenderRadarTransportResponse<unknown>) => void;
    let shareCalls = 0;     let savedItem: ReturnType<typeof manualOpportunity> | null = null;
    store = accountStore(() => phase, async (action, args) => {
      if (action === 'personal.manual.save') {
        const item = args?.item as ReturnType<typeof manualOpportunity>;
        savedItem = item;
        return { ok: true, data: personalData([...dataA().manual, item], dataA().overlays, dataA().privacy) };
      }
      return { ok: true, data: { revision: 1 } };
    });
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [itemFor(phase)], page: { hasMore: false } });
      if (request.path === '/v1/tenders/T-1' && request.method === 'GET') return json({ ...itemFor(phase), attachments: [], versions: [] });
      if (request.path === '/v1/opportunities' && request.method === 'POST') {
        shareCalls += 1;
        return await new Promise<TenderRadarTransportResponse<unknown>>((resolve) => { resolveShare = resolve; });
      }
      if (request.path === '/v1/tenders/T-1/claim' && request.method === 'POST') {
        return await new Promise<TenderRadarTransportResponse<unknown>>((resolve) => { resolveBClaim = resolve; });
      }
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    };
    const api = (window as unknown as { sparkii: never }).sparkii;
    render(<ApprovalInboxProvider api={api}><TenderRadarSurface {...props} radarApi={new RadarApi(api, transport)} personalStore={store} /></ApprovalInboxProvider>);
    fireEvent.click(screen.getByRole('button', { name: '打开聊天' }));
    await screen.findByText('A商机');
    fireEvent.click(screen.getByRole('button', { name: '手动添加商机' }));
    const drawer = await screen.findByRole('dialog', { name: '手动添加商机' });
    fireEvent.change(within(drawer).getByLabelText('商机名称'), { target: { value: 'A待共享商机' } });
    fireEvent.change(within(drawer).getByLabelText('可见范围'), { target: { value: 'team' } });
    fireEvent.click(within(drawer).getByRole('button', { name: '保存并共享' }));
    await waitFor(() => expect(shareCalls).toBe(1));
    expect(savedItem?.title).toBe('A待共享商机');

    phase = 'B';
    act(() => { emitWindow('radar-cache-changed', { reason: 'account-changed' }); });
    await openBDetail();
    await startPendingBClaim((value) => { resolveBClaim(value); });
    await act(async () => {
      resolveShare(json({
        opportunityId: 'O-A', tenderId: 'T-shared', privacy: 'team',
        revision: 1, contentVersion: 1, attachmentsVersion: 0, archiveState: 'active', archivedAt: null, archiveReason: null,
      }));
      await Promise.resolve();
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(screen.getByRole('heading', { name: 'B商机' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'A待共享商机' })).toBeNull();
    expect(screen.queryByText('已保存到本机，共享未完成；可在详情页重试共享')).toBeNull();
    expect(screen.queryByText('已共享给团队，可在团队列表查看')).toBeNull();
    expect(screen.queryByTestId('radar-conflict-card')).toBeNull();
    expect(claimDisabled()).toBe(true);
    resolveBClaim(claimSuccess());
    await waitFor(() => expect(screen.getByTestId('claim-toggle').textContent).toContain('取消认领'));
    fireEvent.click(await screen.findByRole('tab', { name: /我的补充/ }));
    await screen.findByText('B的批注');
  });

  it('顺手：attachment.sync 旧账号晚到不显示 warning；account-changed 重置 key 后 B 同 tender 会重新 sync', async () => {
    let phase: 'A' | 'B' = 'A';
    const pendingA: Array<(value: unknown) => void> = [];
    let syncCalls = 0;
    store = accountStore(() => phase);
    setLocalActions(async (action) => {
      if (action === 'attachment.sync') {
        syncCalls += 1;
        if (phase === 'A') return await new Promise((resolve) => { pendingA.push(resolve); });
        return { ok: true, data: { cleanup: { failedCount: 0 } } };
      }
      return { ok: true, data: { revision: 1 } };
    });
    const withAttachments = (value: Record<string, unknown>) => itemFor(phase, { attachments: [], ...value });
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [withAttachments({})], page: { hasMore: false } });
      if (request.path === '/v1/tenders/T-1' && request.method === 'GET') return json({ ...withAttachments({}), versions: [] });
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    };
    await openTeamTender('A商机');
    await waitFor(() => expect(pendingA).toHaveLength(1));
    expect(syncCalls).toBe(1);
    phase = 'B';
    act(() => { emitWindow('radar-cache-changed', { reason: 'account-changed' }); });
    await openBDetail();
    await waitFor(() => expect(syncCalls).toBe(2));
    await act(async () => {
      for (const resolve of pendingA) resolve({ ok: true, data: { cleanup: { failedCount: 1 } } });
      await Promise.resolve();
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText('本机旧附件缓存清理失败；可稍后再次打开以重试清理。')).toBeNull();
  });

  it('顺手：PersonalStore 附件 read/write/deleteAttachment epoch 守卫；同账号正常可用', async () => {
    const pendingWrite: Array<(value: unknown) => void> = [];
    const pendingRead: Array<(value: unknown) => void> = [];
    const pendingDelete: Array<(value: unknown) => void> = [];
    const api = {
      agentDataWrite: async () => await new Promise((resolve) => { pendingWrite.push(resolve); }),
      agentDataRead: async () => await new Promise((resolve) => { pendingRead.push(resolve); }),
      agentDataDelete: async () => await new Promise((resolve) => { pendingDelete.push(resolve); }),
      connectorLocalAction: async () => ({ ok: true, data: { revision: 1 } }),
    };
    const p = new PersonalStore(api as never);
    const writeA = p.writeAttachment('M-A', 'f1', new Blob([new Uint8Array([7])]));
    const readA = p.readAttachment('M-A', 'f1');
    const deleteA = p.deleteAttachment('M-A', 'f1');
    await waitFor(() => expect([pendingWrite.length, pendingRead.length, pendingDelete.length]).toEqual([1, 1, 1]));
    p.resetForAccountSwitch();
    pendingWrite[0]!({ ok: true });
    pendingRead[0]!({ ok: true, content: btoa('\x07') });
    pendingDelete[0]!({ ok: true });
    await expect(writeA).rejects.toMatchObject({ code: 'ACCOUNT_SWITCHED' });
    await expect(readA).rejects.toMatchObject({ code: 'ACCOUNT_SWITCHED' });
    await expect(deleteA).resolves.toBeUndefined();

    const writeB = p.writeAttachment('M-B', 'f2', new Blob([new Uint8Array([8])]));
    await waitFor(() => expect(pendingWrite).toHaveLength(2));
    pendingWrite[1]!({ ok: true });
    await expect(writeB).resolves.toBe('personal/attachments/M-B/f2.bin');
    const readB = p.readAttachment('M-B', 'f2');
    await waitFor(() => expect(pendingRead).toHaveLength(2));
    pendingRead[1]!({ ok: true, content: btoa('\x08') });
    await expect(readB).resolves.toEqual(new Uint8Array([8]));
    const deleteB = p.deleteAttachment('M-B', 'f2');
    await waitFor(() => expect(pendingDelete).toHaveLength(2));
    pendingDelete[1]!({ ok: true });
    await expect(deleteB).resolves.toBeUndefined();
  });
});

describe('P1-7 closeout — account/deleted flags, archived revision backfill, privacy single channel, local note timestamps, loadMore reset', () => {
  it('account-changed clears deletedTenderIdsRef/lastTeamTenderIdRef: a later normal conflict is not misread as TENDER_DELETED', async () => {
    await openTeamTender();
    act(() => {
      emitWindow('radar-cache-changed', {
        reason: 'conflict-current', code: 'TENDER_DELETED', tenderId: 'T-1',
        current: { ...CURRENT, revision: 7, deletedAt: '2026-12-25T00:00:00Z', archiveState: 'active' },
      });
    });
    await screen.findByTestId('radar-conflict-card');
    fireEvent.click(screen.getByTestId('conflict-close'));
    expect(screen.queryByText('测试商机')).toBeNull();
    // Switch account; the next account reloads the same tender id.
    act(() => { emitWindow('radar-cache-changed', { reason: 'account-changed' }); });
    await screen.findByText('测试商机');
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders/T-1/status' && request.method === 'POST') {
        return json({ error: { code: 'REVISION_CONFLICT', message: '商机已被更新', current: { ...CURRENT, revision: 9, deletedAt: null } } }, 409);
      }
      if (request.path === '/v1/tenders/T-1' && request.method === 'GET') return json({ ...teamItem({ revision: 9 }), attachments: [], versions: [] });
      if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [teamItem({ revision: 9 })], page: { hasMore: false } });
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    };
    fireEvent.click(await screen.findByText('测试商机'));
    await screen.findByTestId('claim-toggle');
    fireEvent.change(screen.getByRole('combobox', { name: '商机状态' }), { target: { value: 'following' } });
    await screen.findByRole('dialog', { name: '更新跟进状态' });
    fireEvent.click(screen.getByRole('button', { name: '确认更新' }));
    const card = await screen.findByTestId('radar-conflict-card');
    expect(card.textContent).toContain('这条商机已被其他人更新');
    expect(card.textContent).not.toContain('内容已下线');
  });

  it('tender recovery (tender-upserted) clears the deleted marker so a later conflict is REVISION_CONFLICT', async () => {
    await openTeamTender();
    act(() => {
      emitWindow('radar-cache-changed', {
        reason: 'conflict-current', code: 'TENDER_DELETED', tenderId: 'T-1',
        current: { ...CURRENT, revision: 7, deletedAt: '2026-12-25T00:00:00Z', archiveState: 'active' },
      });
    });
    await screen.findByTestId('radar-conflict-card');
    fireEvent.click(screen.getByTestId('conflict-close'));
    act(() => { emitWindow('radar-cache-changed', { reason: 'tender-upserted', tenderId: 'T-1', revision: 9 }); });
    // Recovery arrives as a delta/list upsert; a refresh re-renders the restored row.
    fireEvent.click(screen.getAllByRole('button', { name: '刷新' })[0]!);
    await screen.findByText('测试商机');
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders/T-1/status' && request.method === 'POST') {
        return json({ error: { code: 'REVISION_CONFLICT', message: '商机已被更新', current: { ...CURRENT, revision: 10, deletedAt: null } } }, 409);
      }
      if (request.path === '/v1/tenders/T-1' && request.method === 'GET') return json({ ...teamItem({ revision: 10 }), attachments: [], versions: [] });
      if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [teamItem({ revision: 10 })], page: { hasMore: false } });
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    };
    fireEvent.click(await screen.findByText('测试商机'));
    await screen.findByTestId('claim-toggle');
    fireEvent.change(screen.getByRole('combobox', { name: '商机状态' }), { target: { value: 'following' } });
    await screen.findByRole('dialog', { name: '更新跟进状态' });
    fireEvent.click(screen.getByRole('button', { name: '确认更新' }));
    const card = await screen.findByTestId('radar-conflict-card');
    expect(card.textContent).toContain('这条商机已被其他人更新');
    expect(card.textContent).not.toContain('内容已下线');
  });

  it('TENDER_ARCHIVED without current merges the main detail-cached revision into the selected row for the next If-Match', async () => {
    await openTeamTender();
    let archivedAttempt = true;
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders/T-1/status' && request.method === 'POST') {
        if (archivedAttempt) {
          archivedAttempt = false;
          return json({ error: { code: 'TENDER_ARCHIVED', message: '商机已归档' } }, 409);
        }
        return json({ status: 'won', updatedAt: '2026-12-25T00:00:00+08:00', revision: 10, contentVersion: 2, attachmentsVersion: 3, archiveState: 'archived', archivedAt: '2026-12-25T00:00:00+08:00', archiveReason: 'manual' });
      }
      if (request.path === '/v1/tenders/T-1' && request.method === 'GET') return json({ ...teamItem(), attachments: [], versions: [] });
      if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [teamItem()], page: { hasMore: false } });
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    };
    fireEvent.change(screen.getByRole('combobox', { name: '商机状态' }), { target: { value: 'following' } });
    await screen.findByRole('dialog', { name: '更新跟进状态' });
    fireEvent.click(screen.getByRole('button', { name: '确认更新' }));
    const card = await screen.findByTestId('radar-conflict-card');
    expect(card.textContent).toContain('这条商机已归档');
    expect(transport.posts('/status')).toHaveLength(1);
    // Main auto-refreshed the detail and broadcasts the cached revision (no error.current).
    act(() => { emitWindow('radar-cache-changed', { reason: 'detail-cached', tenderId: 'T-1', revision: 9 }); });
    fireEvent.click(screen.getByTestId('conflict-close'));
    // Archived row can still backfill won/lost; the next write must use the refreshed revision W/"9".
    fireEvent.change(screen.getByRole('combobox', { name: '商机状态' }), { target: { value: 'won' } });
    await screen.findByRole('dialog', { name: '回填中标结果' });
    fireEvent.click(screen.getByRole('button', { name: '确认回填' }));
    await waitFor(() => expect(transport.posts('/status')).toHaveLength(2));
    expect(transport.posts('/status')[1]?.headers['If-Match']).toBe('W/"9"');
  });

  it('privacy preparation failure shows one shared operation error card only (no duplicate detail error channel)', async () => {
    store = memoryStore(async (_service, action) => {
      if (action === 'personal.load') return { ok: true, data: personalData([]) };
      if (action === 'personal.privacy.recover') return { ok: true, data: { recovered: false } };
      if (action === 'personal.privacy.prepare') return { ok: false, error: '磁盘只读' };
      return { ok: true, data: { revision: 1 } };
    });
    const api = (window as unknown as { sparkii: never }).sparkii;
    render(<ApprovalInboxProvider api={api}><TenderRadarSurface {...props} radarApi={new RadarApi(api, transport)} personalStore={store} /></ApprovalInboxProvider>);
    fireEvent.click(screen.getByRole('button', { name: '打开聊天' }));
    const toggle = await screen.findByRole('button', { name: '我的商机' });
    fireEvent.click(toggle);
    const card = await screen.findByTestId('operation-error-card');
    expect(card.textContent).toContain('磁盘只读');
    expect(screen.queryByTestId('detail-error-card')).toBeNull();
    expect(screen.getAllByText('磁盘只读')).toHaveLength(1);
  });

  it('editing a local note through RadarDetail/surface preserves createdAt and basedOn (only text/anchor change)', async () => {
    const localNote = { id: 'N-local', tenderId: 'T-1', text: '原正文', anchor: '原锚点', createdAt: '2026-01-02T03:04:05.000Z', basedOn: 7 };
    store = memoryStore(async (_service, action) => {
      if (action === 'personal.load') return { ok: true, data: personalData([], { 'T-1': [localNote] }) };
      if (action === 'personal.privacy.recover') return { ok: true, data: { recovered: false } };
      return { ok: true, data: { revision: 1 } };
    });
    sparkiiMock().connectorLocalAction.mockImplementation(async (_service: string, action: string) => action === 'radar.capabilities.get'
      ? { ok: true, data: { state: 'legacy', legacy: true, confirmed: true, enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false } } }
      : { ok: true, data: { revision: 1 } });
    const setNotesSpy = vi.spyOn(store, 'setNotes');
    const api = (window as unknown as { sparkii: never }).sparkii;
    render(<ApprovalInboxProvider api={api}><TenderRadarSurface {...props} radarApi={new RadarApi(api, transport)} personalStore={store} /></ApprovalInboxProvider>);
    fireEvent.click(screen.getByRole('button', { name: '打开聊天' }));
    fireEvent.click(await screen.findByText('测试商机'));
    await screen.findByTestId('claim-toggle');
    fireEvent.click(screen.getByRole('tab', { name: /批注（我的补充）/ }));
    fireEvent.click(await screen.findByRole('button', { name: '编辑' }));
    fireEvent.change(screen.getByRole('textbox', { name: '我的补充' }), { target: { value: '新正文' } });
    fireEvent.change(screen.getByRole('textbox', { name: '批注定位' }), { target: { value: '新锚点' } });
    fireEvent.click(screen.getByRole('button', { name: '更新' }));
    await waitFor(() => expect(setNotesSpy).toHaveBeenCalled());
    const [, savedNotes] = setNotesSpy.mock.calls.at(-1)!;
    expect(savedNotes).toHaveLength(1);
    expect(savedNotes[0]).toMatchObject({ id: 'N-local', text: '新正文', anchor: '新锚点', createdAt: '2026-01-02T03:04:05.000Z', basedOn: 7 });
  });

  it('loadMore in flight + account-changed resets loadingMore and cannot block or overwrite the new account list', async () => {
    store = memoryStore(async (_service, action) => {
      if (action === 'personal.load') return { ok: true, data: personalData([]) };
      if (action === 'personal.privacy.recover') return { ok: true, data: { recovered: false } };
      return { ok: true, data: { revision: 1 } };
    });
    let phase: 'A' | 'B' = 'A';
    sparkiiMock().connectorLocalAction.mockImplementation(async (_service: string, action: string) => action === 'radar.capabilities.get'
      ? { ok: true, data: { state: 'legacy', legacy: true, confirmed: true, enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false } } }
      : { ok: true, data: { revision: 1 } });
    let resolveOldLoadMore!: (value: TenderRadarTransportResponse<unknown>) => void;
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders' && request.method === 'GET') {
        if (phase === 'A' && !request.query?.cursor) return json({ items: [teamItem({ id: 'T-A1', title: 'A账号第一页' })], page: { hasMore: true, cursor: 'o:1' } });
        if (phase === 'A' && request.query?.cursor === 'o:1') return await new Promise((resolve) => { resolveOldLoadMore = resolve; });
        if (phase === 'B' && request.query?.cursor === 'o:B') return json({ items: [teamItem({ id: 'T-B2', title: 'B账号第二页' })], page: { hasMore: false } });
        if (phase === 'B') return json({ items: [teamItem({ id: 'T-B1', title: 'B账号第一页' })], page: { hasMore: true, cursor: 'o:B' } });
      }
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    };
    const api = (window as unknown as { sparkii: never }).sparkii;
    render(<ApprovalInboxProvider api={api}><TenderRadarSurface {...props} radarApi={new RadarApi(api, transport)} personalStore={store} /></ApprovalInboxProvider>);
    fireEvent.click(screen.getByRole('button', { name: '打开聊天' }));
    await screen.findByText('A账号第一页');
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '加载中…' })).toBeTruthy());
    // Account switches while the A loadMore is still in flight.
    phase = 'B';
    act(() => { emitWindow('radar-cache-changed', { reason: 'account-changed' }); });
    await screen.findByText('B账号第一页');
    // New account must not be stuck in loadingMore; the load-more button is clickable again.
    const bLoadMore = await screen.findByRole('button', { name: '加载更多' });
    expect((bLoadMore as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(bLoadMore);
    await screen.findByText('B账号第二页');
    // Late A response must not append A rows or set an error on the B list.
    act(() => {
      resolveOldLoadMore(json({ items: [teamItem({ id: 'T-A2', title: 'A账号迟到行' })], page: { hasMore: false } }));
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(screen.queryByText('A账号迟到行')).toBeNull();
    expect(screen.getByText('B账号第一页')).toBeTruthy();
    expect(screen.getByText('B账号第二页')).toBeTruthy();
    expect(screen.queryByTestId('radar-error-card')).toBeNull();
  });
  it('account-changed resets annotationCapabilities: new account with annotations=false hides team annotations and issues no annotation GET', async () => {
    store = memoryStore(async (_service, action) => {
      if (action === 'personal.load') return { ok: true, data: personalData([]) };
      if (action === 'personal.privacy.recover') return { ok: true, data: { recovered: false } };
      return { ok: true, data: { revision: 1 } };
    });
    let phase: 'A' | 'B' = 'A';
    sparkiiMock().connectorLocalAction.mockImplementation(async (_service: string, action: string) => {
      if (action === 'radar.capabilities.get') {
        return { ok: true, data: { state: 'ready', legacy: false, confirmed: true, enabled: { lifecycle: true, delta: false, annotations: phase === 'A', writeIdempotency: true } } };
      }
      return { ok: true, data: { revision: 1 } };
    });
    let annotationGets = 0;
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders/T-1/annotations' && request.method === 'GET') {
        annotationGets += 1;
        return json({ items: [], page: { hasMore: false } });
      }
      if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [teamItem()], page: { hasMore: false } });
      if (request.path === '/v1/tenders/T-1' && request.method === 'GET') return json({ ...teamItem(), attachments: [], versions: [] });
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    };
    const api = (window as unknown as { sparkii: never }).sparkii;
    render(<ApprovalInboxProvider api={api}><TenderRadarSurface {...props} radarApi={new RadarApi(api, transport)} personalStore={store} /></ApprovalInboxProvider>);
    fireEvent.click(screen.getByRole('button', { name: '打开聊天' }));
    fireEvent.click(await screen.findByText('测试商机'));
    fireEvent.click(await screen.findByRole('tab', { name: /批注（我的补充）/ }));
    await screen.findByTestId('annotation-team-zone');
    const getsInA = annotationGets;
    phase = 'B';
    act(() => { emitWindow('radar-cache-changed', { reason: 'account-changed' }); });
    await screen.findByTestId('tender-row-T-1');
    fireEvent.click(screen.getByTestId('tender-row-T-1'));
    await screen.findByTestId('claim-toggle');
    fireEvent.click(screen.getByRole('tab', { name: /批注（我的补充）/ }));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(screen.queryByTestId('annotation-team-zone')).toBeNull();
    expect(annotationGets).toBe(getsInA);
  });

  it('account-changed clears lastTeamTenderIdRef: stale annotation conflict from the old account cannot archive the new account row', async () => {
    store = memoryStore(async (_service, action) => {
      if (action === 'personal.load') return { ok: true, data: personalData([]) };
      if (action === 'personal.privacy.recover') return { ok: true, data: { recovered: false } };
      return { ok: true, data: { revision: 1 } };
    });
    const localActionCalls: string[] = [];
    sparkiiMock().connectorLocalAction.mockImplementation(async (_service: string, action: string) => {
      localActionCalls.push(action);
      if (action === 'radar.capabilities.get') {
        return { ok: true, data: { state: 'ready', legacy: false, confirmed: true, enabled: { lifecycle: true, delta: false, annotations: true, writeIdempotency: true } } };
      }
      return { ok: true, data: { revision: 1 } };
    });
    let resolveCreate!: (value: TenderRadarTransportResponse<unknown>) => void;
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders/T-1/annotations' && request.method === 'GET') return json({ items: [], page: { hasMore: false } });
      if (request.path === '/v1/tenders/T-1/annotations' && request.method === 'POST') {
        return await new Promise((resolve) => { resolveCreate = resolve; });
      }
      if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [teamItem()], page: { hasMore: false } });
      if (request.path === '/v1/tenders/T-1' && request.method === 'GET') return json({ ...teamItem(), attachments: [], versions: [] });
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    };
    const api = (window as unknown as { sparkii: never }).sparkii;
    render(<ApprovalInboxProvider api={api}><TenderRadarSurface {...props} radarApi={new RadarApi(api, transport)} personalStore={store} /></ApprovalInboxProvider>);
    fireEvent.click(screen.getByRole('button', { name: '打开聊天' }));
    fireEvent.click(await screen.findByText('测试商机'));
    fireEvent.click(await screen.findByRole('tab', { name: /批注（我的补充）/ }));
    const composer = await screen.findByLabelText('团队批注');
    fireEvent.change(composer, { target: { value: '旧账号批注' } });
    fireEvent.click(screen.getByTestId('annotation-publish'));
    fireEvent.click(within(await screen.findByTestId('annotation-publish-modal')).getByTestId('annotation-publish-modal-confirm'));
    await waitFor(() => expect(resolveCreate).toBeTruthy());
    // New account reload happens while the old annotation write is still in flight, and B opens the same tender id.
    act(() => { emitWindow('radar-cache-changed', { reason: 'account-changed' }); });
    await screen.findByTestId('tender-row-T-1');
    fireEvent.click(screen.getByTestId('tender-row-T-1'));
    await screen.findByTestId('claim-toggle');
    act(() => {
      resolveCreate(json({ error: { code: 'TENDER_ARCHIVED', message: '商机已归档' } }, 409));
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    // Stale old-account conflict must not archive/conflict-card the new account detail or call forbidden on B.
    expect(screen.queryByTestId('radar-conflict-card')).toBeNull();
    expect(screen.queryByTestId('archive-banner')).toBeNull();
    expect(screen.queryByTestId('detail-archived-badge')).toBeNull();
    expect((screen.getByTestId('claim-toggle') as HTMLButtonElement).disabled).toBe(false);
    expect(localActionCalls).not.toContain('radar.lifecycle.forbidden');
  });

  it('account-changed drops stale old-account annotations GET 403: no forbidden cleanup, no forbidden card on the new account', async () => {
    store = memoryStore(async (_service, action) => {
      if (action === 'personal.load') return { ok: true, data: personalData([]) };
      if (action === 'personal.privacy.recover') return { ok: true, data: { recovered: false } };
      return { ok: true, data: { revision: 1 } };
    });
    const localActionCalls: string[] = [];
    sparkiiMock().connectorLocalAction.mockImplementation(async (_service: string, action: string) => {
      localActionCalls.push(action);
      if (action === 'radar.capabilities.get') {
        return { ok: true, data: { state: 'ready', legacy: false, confirmed: true, enabled: { lifecycle: true, delta: false, annotations: true, writeIdempotency: true } } };
      }
      return { ok: true, data: { revision: 1 } };
    });
    let resolveOldGet!: (value: TenderRadarTransportResponse<unknown>) => void;
    let annotationGets = 0;
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders/T-1/annotations' && request.method === 'GET') {
        annotationGets += 1;
        if (annotationGets === 1) return await new Promise((resolve) => { resolveOldGet = resolve; });
        return json({ items: [], page: { hasMore: false } });
      }
      if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [teamItem()], page: { hasMore: false } });
      if (request.path === '/v1/tenders/T-1' && request.method === 'GET') return json({ ...teamItem(), attachments: [], versions: [] });
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    };
    const api = (window as unknown as { sparkii: never }).sparkii;
    render(<ApprovalInboxProvider api={api}><TenderRadarSurface {...props} radarApi={new RadarApi(api, transport)} personalStore={store} /></ApprovalInboxProvider>);
    fireEvent.click(screen.getByRole('button', { name: '打开聊天' }));
    fireEvent.click(await screen.findByText('测试商机'));
    fireEvent.click(await screen.findByRole('tab', { name: /批注（我的补充）/ }));
    await waitFor(() => expect(resolveOldGet).toBeTruthy());
    act(() => { emitWindow('radar-cache-changed', { reason: 'account-changed' }); });
    await screen.findByTestId('tender-row-T-1');
    act(() => {
      resolveOldGet(json({ error: { code: 'ACCESS_DISABLED', message: '旧账号 403' } }, 403));
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(screen.queryByTestId('radar-forbidden-card')).toBeNull();
    expect(screen.queryByTestId('radar-conflict-card')).toBeNull();
    expect(screen.getByTestId('tender-row-T-1')).toBeTruthy();
    expect(screen.getByTestId('tender-row-T-1').getAttribute('data-archived')).toBeNull();
    expect(screen.getByTestId('tender-row-T-1').getAttribute('data-removed')).toBeNull();
    expect(localActionCalls).not.toContain('radar.lifecycle.forbidden');
    // New account can still open the same tender normally and its data stays intact.
    fireEvent.click(screen.getByTestId('tender-row-T-1'));
    await screen.findByTestId('claim-toggle');
    expect(screen.queryByText('当前账号无权查看团队商机')).toBeNull();
    expect((screen.getByTestId('claim-toggle') as HTMLButtonElement).disabled).toBe(false);
  });

  it('account-changed drops stale old-account annotations GET success: no annotation cache write on the new account', async () => {
    store = memoryStore(async (_service, action) => {
      if (action === 'personal.load') return { ok: true, data: personalData([]) };
      if (action === 'personal.privacy.recover') return { ok: true, data: { recovered: false } };
      return { ok: true, data: { revision: 1 } };
    });
    const localActionCalls: string[] = [];
    sparkiiMock().connectorLocalAction.mockImplementation(async (_service: string, action: string) => {
      localActionCalls.push(action);
      if (action === 'radar.capabilities.get') {
        return { ok: true, data: { state: 'ready', legacy: false, confirmed: true, enabled: { lifecycle: true, delta: false, annotations: true, writeIdempotency: true } } };
      }
      return { ok: true, data: { revision: 1 } };
    });
    let resolveOldGet!: (value: TenderRadarTransportResponse<unknown>) => void;
    transport.handler = async (request) => {
      if (request.path === '/v1/tenders/T-1/annotations' && request.method === 'GET') {
        return await new Promise((resolve) => { resolveOldGet = resolve; });
      }
      if (request.path === '/v1/tenders' && request.method === 'GET') return json({ items: [teamItem()], page: { hasMore: false } });
      if (request.path === '/v1/tenders/T-1' && request.method === 'GET') return json({ ...teamItem(), attachments: [], versions: [] });
      if (request.path === '/v1/news') return json([]);
      if (request.path === '/v1/usage') return json({ dailyAnalysis: { used: 1, limit: 10 } });
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    };
    const api = (window as unknown as { sparkii: never }).sparkii;
    render(<ApprovalInboxProvider api={api}><TenderRadarSurface {...props} radarApi={new RadarApi(api, transport)} personalStore={store} /></ApprovalInboxProvider>);
    fireEvent.click(screen.getByRole('button', { name: '打开聊天' }));
    fireEvent.click(await screen.findByText('测试商机'));
    fireEvent.click(await screen.findByRole('tab', { name: /批注（我的补充）/ }));
    await waitFor(() => expect(resolveOldGet).toBeTruthy());
    act(() => { emitWindow('radar-cache-changed', { reason: 'account-changed' }); });
    await screen.findByTestId('tender-row-T-1');
    const cacheWritesBefore = localActionCalls.filter((action) => action === 'radar.annotation.cache.replace').length;
    act(() => {
      resolveOldGet(json({ items: [{ id: 'A-old', tenderId: 'T-1', authorId: 'u', authorName: '旧', body: '旧账号批注', visibility: 'team', createdAt: '2026-12-25T00:00:00+08:00', updatedAt: '2026-12-25T00:00:00+08:00', editedAt: null, source: 'platform', canEdit: false }], page: { hasMore: false } }));
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(localActionCalls.filter((action) => action === 'radar.annotation.cache.replace').length).toBe(cacheWritesBefore);
    expect(screen.getByTestId('tender-row-T-1')).toBeTruthy();
    expect(screen.queryByText('旧账号批注')).toBeNull();
  });

});
