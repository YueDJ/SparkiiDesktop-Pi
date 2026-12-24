import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TenderRadarTransport, TenderRadarTransportRequest, TenderRadarTransportResponse } from '../../../packages/connectors/src/tender-radar/index.js';
import TenderRadarSurface from '../agents/tender-radar/surface/index.js';
import { ApprovalInboxProvider } from '../src/trust/ApprovalInbox.js';
import { RadarApi } from '../agents/tender-radar/surface/api-client.js';
import { PersonalStore } from '../agents/tender-radar/surface/personal-store.js';
import { conflictCardCopy, conflictOwnerLabel } from '../agents/tender-radar/surface/conflict.js';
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

function memoryStore() {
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

async function openTeamTender(title = '测试商机') {
  const api = (window as unknown as { sparkii: never }).sparkii;
  render(<ApprovalInboxProvider api={api}><TenderRadarSurface {...props} radarApi={new RadarApi(api as never, transport)} personalStore={store} /></ApprovalInboxProvider>);
  fireEvent.click(screen.getByRole('button', { name: '打开聊天' }));
  fireEvent.click(await screen.findByText(title));
  await screen.findByTestId('claim-toggle');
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
