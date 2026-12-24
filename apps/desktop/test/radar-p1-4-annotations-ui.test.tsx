import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TenderRadarMockTransport, type TenderRadarTransport, type TenderRadarTransportRequest, type TenderRadarTransportResponse,
} from '../../../packages/connectors/src/tender-radar/index.js';
import TenderRadarSurface from '../agents/tender-radar/surface/index.js';
import { RadarAnnotations, type RadarAnnotationsProps } from '../agents/tender-radar/surface/components/radar-annotations.js';
import { prepareAnnotationImport } from '../agents/tender-radar/surface/annotation.js';
import { ApprovalInboxProvider } from '../src/trust/ApprovalInbox.js';
import { RadarApi } from '../agents/tender-radar/surface/api-client.js';
import { PersonalStore } from '../agents/tender-radar/surface/personal-store.js';
import { createTenderRadarLocalActions } from '../electron/main/tender-radar-local-actions.js';
import { TenderRadarViewSnapshots } from '../electron/main/tender-radar-view-snapshot.js';
import { installMemoryStorage } from './fixtures/memory-storage.js';
import type { AgentSurfaceProps } from '../src/surface/contract.js';
import type { Annotation, Tender } from '@sparkii/connectors';

const noopActions: AgentSurfaceProps['actions'] = {
  newSession: vi.fn(), openSession: vi.fn(), startWorkflow: vi.fn(), review: vi.fn(),
  requestExport: vi.fn(), chooseDocument: vi.fn(), readDocumentBytes: vi.fn(),
};

const TENDER: Tender = {
  id: 'T1', title: '团队测试商机', kind: 'announcement', buyer: '甲方', region: '深圳', category: '直饮水',
  budget: { amount: 100, currency: 'CNY' }, deadline: '2027-01-07', publishedAt: '2026-12-20T00:00:00+08:00',
  updatedAt: '2026-12-24T00:00:00+08:00', version: 1, contentVersion: 1, attachmentsVersion: 1, revision: 5,
  archiveState: 'active', archivedAt: null, archiveReason: null, sources: [], summary: '摘要', hasDetail: false,
};

function ann(id: string, overrides: Partial<Annotation> = {}): Annotation {
  return {
    id, tenderId: 'T1', authorId: 'u1', authorName: '张三', body: `正文 ${id}`, visibility: 'team',
    createdAt: '2026-12-25T10:00:00+08:00', updatedAt: '2026-12-25T10:00:00+08:00', editedAt: null,
    source: 'platform', canEdit: true, ...overrides,
  };
}

function readyCapabilities(annotations = true, writeIdempotency = true) {
  return {
    state: 'ready' as const, legacy: false, confirmed: true,
    enabled: { lifecycle: true, delta: true, annotations, writeIdempotency },
  };
}

type Handler = (request: TenderRadarTransportRequest) => TenderRadarTransportResponse<unknown> | undefined;

class TestTransport extends TenderRadarMockTransport {
  handler?: Handler;
  override async request<T>(request: TenderRadarTransportRequest): Promise<TenderRadarTransportResponse<T>> {
    const custom = this.handler?.(request);
    if (custom) {
      this.requests.push(request);
      return custom as TenderRadarTransportResponse<T>;
    }
    if (request.method === 'GET' && request.path === '/v1/tenders') {
      this.requests.push(request);
      return { status: 200, headers: {}, data: { items: [TENDER], page: { hasMore: false, total: 1 } } } as TenderRadarTransportResponse<T>;
    }
    if (request.method === 'GET' && request.path === '/v1/tenders/T1') {
      this.requests.push(request);
      return { status: 200, headers: {}, data: { ...TENDER, attachments: [], versions: [] } } as TenderRadarTransportResponse<T>;
    }
    if (request.method === 'GET' && request.path === '/v1/tenders/T1/timeline') {
      this.requests.push(request);
      return { status: 200, headers: {}, data: [] } as TenderRadarTransportResponse<T>;
    }
    if (request.method === 'GET' && request.path === '/v1/tenders/T1/similar') {
      this.requests.push(request);
      return { status: 200, headers: {}, data: { items: [], total: 0 } } as TenderRadarTransportResponse<T>;
    }
    if (request.method === 'GET' && request.path === '/v1/tenders/T1/document') {
      this.requests.push(request);
      return { status: 200, headers: {}, data: { tenderId: 'T1', pages: [], status: 'missing' } } as TenderRadarTransportResponse<T>;
    }
    return super.request(request);
  }
  annotationRequests() {
    return this.requests.filter((request) => request.path.includes('annotation'));
  }
}

function createUiFixture(options: { capabilities?: ReturnType<typeof readyCapabilities>; oldStore?: unknown } = {}) {
  const files = new Map<string, string>();
  if (options.oldStore !== undefined) files.set('personal/store.json', JSON.stringify(options.oldStore));
  const sealedValues = new Map<string, string>();
  let sealedCount = 0;
  const cache = new Map<string, { items: unknown[]; state: { tenderRevision: number | null; complete: boolean; fetchedAt: number | null } }>();
  const cacheReplaceCalls: Array<Record<string, unknown>> = [];
  let capability = options.capabilities ?? readyCapabilities();
  const agentData = {
    read: async (_agent: string, path: string) => files.has(path)
      ? { ok: true as const, content: files.get(path)! }
      : { ok: false as const, error: { code: 'NOT_FOUND', message: 'missing' } },
    mutate: async (_agent: string, path: string, _principal: unknown, mutate: (current: string | undefined) => string) => {
      const content = mutate(files.get(path));
      files.set(path, content);
      return { ok: true as const, content };
    },
    seal: async (_agent: string, value: string) => { sealedCount += 1; const ref = `ref-${sealedCount}`; sealedValues.set(ref, value); return { ok: true as const, ref }; },
    deleteSealed: async (_agent: string, ref: string) => { sealedValues.delete(ref); return { ok: true }; },
  };
  const sessions = { currentDesktop: (principalId: string) => ({ principalId }), principalForSession: () => undefined };
  const runtime = {
    agentData, agentDataSessions: sessions, subject: { userId: 'local-user' },
    platform: { resolveAccount: () => ({ state: 'confirmed' as const, accountKey: 'user-A' }), knowledgeConnection: () => null },
  };
  const localAction = createTenderRadarLocalActions(runtime as never, new TenderRadarViewSnapshots());
  const connectorLocalAction = vi.fn(async (_service: string, action: string, args?: Record<string, unknown>) => {
    if (action === 'radar.capabilities.get') return { ok: true as const, data: capability };
    if (action === 'radar.annotation.cache.get') {
      const tenderId = String(args?.tenderId ?? '');
      const entry = cache.get(tenderId);
      return { ok: true as const, data: entry ?? { items: [], state: { tenderRevision: null, complete: false, fetchedAt: null } } };
    }
    if (action === 'radar.annotation.cache.replace') {
      const tenderId = String(args?.tenderId ?? '');
      const items = Array.isArray(args?.items) ? args!.items as unknown[] : [];
      const complete = args?.complete === true;
      const state = { tenderRevision: complete ? args?.tenderRevision as number : null, complete, fetchedAt: Date.now() };
      cacheReplaceCalls.push({ tenderId, complete, tenderRevision: args?.tenderRevision, count: items.length });
      cache.set(tenderId, { items, state });
      return { ok: true as const, data: { items, state } };
    }
    return localAction('desktop:local-user', action, args ?? {});
  });
  const store = new PersonalStore({
    agentDataRead: async (_agent, path) => files.has(path) ? { ok: true, content: files.get(path)! } : { ok: false, status: 404, error: 'missing' },
    agentDataWrite: async (_agent, path, content) => { files.set(path, content); return { ok: true }; },
    agentDataSeal: async (_agent, value) => { sealedCount += 1; const ref = `ref-${sealedCount}`; sealedValues.set(ref, value); return { ok: true, ref }; },
    agentDataUnseal: async (_agent, ref) => sealedValues.has(ref) ? { ok: true, value: sealedValues.get(ref)! } : { ok: false, error: 'missing' },
    agentDataDeleteSealed: async () => ({ ok: true }),
    connectorLocalAction: async (service, action, args) => connectorLocalAction(service, action, args),
  });
  const listeners: Record<string, Set<(payload: unknown) => void>> = {};
  const sparkii = {
    createSession: vi.fn(async () => ({ ok: true as const, sessionId: 'session-1' })),
    promptSession: vi.fn(async () => ({ ok: true })), abortChat: vi.fn(async () => ({ ok: true })),
    isolateSession: vi.fn(async () => ({ ok: true as const })),
    connectorValidateTarget: vi.fn(async () => ({ ok: true })),
    connectorGetConfig: vi.fn(async () => ({ ok: true as const, configured: true, mode: 'live' as const })),
    connectorSaveConfig: vi.fn(async () => ({ ok: true as const, configured: true, mode: 'live' as const })),
    openAgentWithContext: vi.fn(async () => ({ ok: true, sessionId: 'bid-session' })),
    bidImportTender: vi.fn(async () => ({ ok: true, sessionId: 'bid-session', projectId: 'bid-1', workspacePath: 'C:/ws/bid', importedMaterials: 0, reused: false })),
    openAgentSession: vi.fn(async () => ({ ok: true as const })),
    bidImportLookup: vi.fn(async () => null),
    bidImportLookupBatch: vi.fn(async () => ({})),
    connectorLocalAction,
    openChatSession: vi.fn(async () => ({ entries: [] as unknown[] })),
    on: vi.fn((channel: string, listener: (payload: unknown) => void) => {
      (listeners[channel] ??= new Set()).add(listener);
      return () => { listeners[channel]?.delete(listener); };
    }),
    completeText: vi.fn(),
    getChatState: vi.fn(async () => ({ streaming: false, steering: [], followUp: [], contextUsage: null })),
    getChatSession: vi.fn(async () => ({ workspacePath: 'C:/ws/radar', workspaceKind: 'auto' as const })),
    getSettings: vi.fn(async () => ({ chatDetailLevel: 'standard' })),
    getModelOptions: vi.fn(async () => ({ defaultModel: 'm', models: ['m'], provider: 'p', supportsImages: {}, compatibleModels: [] })),
    listThinkingLevels: vi.fn(async () => ['low']),
    listAgentSkills: vi.fn(async () => ({ skills: [] })),
    setChatModel: vi.fn(async () => ({ ok: true })), setChatThinkingLevel: vi.fn(async () => ({ ok: true })), setChatTitle: vi.fn(async () => ({ ok: true })),
    queueMutate: vi.fn(async () => ({ ok: true, steering: [], followUp: [] })),
    allocateAutoWorkspace: vi.fn(async () => ({ workspacePath: 'C:/ws/radar' })),
    getPathForFile: vi.fn(() => 'C:/tmp/file'),
    agentDataRead: vi.fn(async () => ({ ok: false as const, error: 'missing' })),
    agentDataWrite: vi.fn(async () => ({ ok: true as const })),
    openAttachmentFile: vi.fn(async () => ({ ok: true as const, path: 'C:/tmp/x' })),
    listPendingApprovals: vi.fn(async () => []),
    decideApproval: vi.fn(async () => ({ ok: true as const, status: 'approved' as const })),
  };
  (window as unknown as { sparkii: unknown }).sparkii = sparkii;
  const transport = new TestTransport();
  return {
    files, store, transport, sparkii, connectorLocalAction, cacheReplaceCalls, cache,
    setCapability(next: ReturnType<typeof readyCapabilities>) { capability = next; },
  };
}

function renderSurface(fixture: ReturnType<typeof createUiFixture>): void {
  const props: AgentSurfaceProps = {
    agent: { id: 'tender-radar', name: '招标雷达', surfaceType: 'custom' }, sessionId: null, mode: 'live',
    session: { entries: [], streaming: false, meta: {} }, actions: noopActions,
  };
  render(<ApprovalInboxProvider api={fixture.sparkii as never}><TenderRadarSurface {...props} radarApi={new RadarApi({}, fixture.transport as TenderRadarTransport)} personalStore={fixture.store} /></ApprovalInboxProvider>);
}

async function openAnnotationTab() {
  fireEvent.click(await screen.findByText('团队测试商机'));
  const tab = await screen.findByRole('tab', { name: /批注/ });
  fireEvent.click(tab);
}

async function waitForCalls(transport: TestTransport, predicate: (request: TenderRadarTransportRequest) => boolean, count: number) {
  await waitFor(() => {
    expect(transport.requests.filter(predicate)).toHaveLength(count);
  });
}

beforeEach(() => {
  installMemoryStorage();
  cleanup();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('P1-4 annotations UI — list count and import precheck helpers', () => {
  it('list never shows an annotation count chip and detail does not show team count before the 批注 tab is opened', async () => {
    const fixture = createUiFixture();
    fixture.transport.handler = (request) => request.method === 'GET' && request.path === '/v1/tenders/T1/annotations'
      ? { status: 200, headers: {}, data: { items: [ann('A1')], page: { hasMore: false } } } : undefined;
    renderSurface(fixture);
    await screen.findByText('团队测试商机');
    expect(screen.queryByTestId('annotation-count')).toBeNull();
    expect(screen.queryByText(/批注\s*0/)).toBeNull();
    expect(fixture.transport.annotationRequests()).toHaveLength(0);
    fireEvent.click(screen.getByText('团队测试商机'));
    await screen.findByRole('tab', { name: /批注/ });
    expect(screen.queryByText(/团队批注（/)).toBeNull();
    expect(fixture.transport.annotationRequests()).toHaveLength(0);
  });

  it('createdAt RFC3339 precheck: Z and offset timestamps are valid, empty/invalid become local invalid (not sent)', () => {
    const overlays = { T1: [
      { id: 'z', tenderId: 'T1', text: 'Z 时间', createdAt: '2026-12-24T10:00:00Z', basedOn: 0 },
      { id: 'off', tenderId: 'T1', text: '偏移时间', createdAt: '2026-12-24T10:00:00+08:00', basedOn: 0 },
      { id: 'empty', tenderId: 'T1', text: '空时间', createdAt: '', basedOn: 0 },
      { id: 'bad', tenderId: 'T1', text: '坏时间', createdAt: 'not-a-date', basedOn: 0 },
    ] };
    const prep = prepareAnnotationImport(overlays, new Set());
    expect(prep.valid.map((entry) => entry.note.id)).toEqual(['z', 'off']);
    expect(prep.invalid.map((entry) => entry.note.id)).toEqual(['empty', 'bad']);
  });
});

describe('P1-4 annotations UI — capability gating, canEdit and 403', () => {
  it('old server annotations=false hides the team annotation entry with zero annotation requests; writeIdempotency=false disables write controls', async () => {
    const legacy = createUiFixture({ capabilities: { state: 'legacy', legacy: true, confirmed: true, enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false } } });
    renderSurface(legacy);
    await openAnnotationTab();
    expect(screen.queryByTestId('annotation-team-zone')).toBeNull();
    expect(screen.queryByTestId('annotation-import-open')).toBeNull();
    expect(legacy.transport.annotationRequests()).toHaveLength(0);
    expect(screen.getByRole('textbox', { name: '我的补充' })).toBeTruthy();
    cleanup();

    const readOnly = createUiFixture({ capabilities: readyCapabilities(true, false) });
    readOnly.transport.handler = (request) => request.method === 'GET' && request.path === '/v1/tenders/T1/annotations'
      ? { status: 200, headers: {}, data: { items: [ann('A1', { canEdit: true })], page: { hasMore: false } } }
      : undefined;
    renderSurface(readOnly);
    await openAnnotationTab();
    await screen.findByTestId('annotation-team-zone');
    await screen.findByText('正文 A1');
    expect(readOnly.transport.requests.filter((request) => request.method === 'GET' && request.path === '/v1/tenders/T1/annotations')).toHaveLength(1);
    expect(screen.queryByTestId('annotation-publish')).toBeNull();
    expect(screen.queryByTestId('annotation-import-open')).toBeNull();
    expect(screen.queryByTestId('annotation-edit-A1')).toBeNull();
    expect(screen.queryByTestId('annotation-delete-A1')).toBeNull();
  });

  it('annotation write 409/428 shows a persistent conflict card, preserves the edit text, refreshes manually and never auto-replays', async () => {
    const fixture = createUiFixture();
    let listCalls = 0;
    let patchMode: 'conflict' | 'precondition' = 'conflict';
    fixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        listCalls += 1;
        return { status: 200, headers: {}, data: { items: [ann('A1', { canEdit: true })], page: { hasMore: false } } };
      }
      if (request.method === 'PATCH' && request.path === '/v1/annotations/A1') {
        if (patchMode === 'conflict') {
          return { status: 409, headers: {}, data: { error: { code: 'REVISION_CONFLICT', message: '商机已被更新', current: { id: 'T1', revision: 8 } } } };
        }
        return { status: 428, headers: {}, data: { error: { code: 'PRECONDITION_REQUIRED', message: '缺少 If-Match' } } };
      }
      return undefined;
    };
    renderSurface(fixture);
    await openAnnotationTab();
    await waitForCalls(fixture.transport, (request) => request.method === 'GET' && request.path === '/v1/tenders/T1/annotations', 1);
    fireEvent.click(await screen.findByTestId('annotation-edit-A1'));
    const editor = await screen.findByRole('textbox', { name: '编辑团队批注' });
    fireEvent.change(editor, { target: { value: '冲突后保留的文本' } });
    fireEvent.click(screen.getByTestId('annotation-edit-save'));
    await screen.findByText('这条商机已被其他人更新');
    expect(screen.getByTestId('annotation-decision-card').textContent).toContain('r8');
    expect(fixture.transport.requests.filter((request) => request.method === 'PATCH')).toHaveLength(1);
    expect((screen.getByRole('textbox', { name: '编辑团队批注' }) as HTMLTextAreaElement).value).toBe('冲突后保留的文本');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fixture.transport.requests.filter((request) => request.method === 'PATCH')).toHaveLength(1);
    fireEvent.click(screen.getByTestId('annotation-card-refresh'));
    await waitFor(() => expect(listCalls).toBe(2));
    expect(screen.queryByText('这条商机已被其他人更新')).toBeNull();
    expect(fixture.transport.requests.filter((request) => request.method === 'PATCH')).toHaveLength(1);

    patchMode = 'precondition';
    fireEvent.click(screen.getByTestId('annotation-edit-save'));
    await screen.findByText('需要先刷新这条商机再操作');
    expect(fixture.transport.requests.filter((request) => request.method === 'PATCH')).toHaveLength(2);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(fixture.transport.requests.filter((request) => request.method === 'PATCH')).toHaveLength(2);
  });

  it('canEdit=false renders no edit/delete buttons; a direct 403 write shows a persistent card, refreshes the list once and never retries', async () => {
    const fixture = createUiFixture();
    let listCalls = 0;
    fixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        listCalls += 1;
        return { status: 200, headers: {}, data: { items: [ann('A-can', { canEdit: true }), ann('A-read', { canEdit: false, body: '只读批注' })], page: { hasMore: false } } };
      }
      if (request.method === 'PATCH' && request.path === '/v1/annotations/A-can') {
        return { status: 403, headers: {}, data: { error: { code: 'FORBIDDEN', message: '当前账号无权修改这条批注' } } };
      }
      return undefined;
    };
    renderSurface(fixture);
    await openAnnotationTab();
    await screen.findByTestId('annotation-team-zone');
    await waitForCalls(fixture.transport, (request) => request.method === 'GET' && request.path === '/v1/tenders/T1/annotations', 1);
    expect(screen.getByTestId('annotation-edit-A-can')).toBeTruthy();
    expect(screen.getByTestId('annotation-delete-A-can')).toBeTruthy();
    // Negative assertion: no canEdit => no edit/delete buttons at all.
    expect(screen.queryByTestId('annotation-edit-A-read')).toBeNull();
    expect(screen.queryByTestId('annotation-delete-A-read')).toBeNull();

    fireEvent.click(screen.getByTestId('annotation-edit-A-can'));
    const editor = await screen.findByRole('textbox', { name: '编辑团队批注' });
    fireEvent.change(editor, { target: { value: '改过的批注' } });
    fireEvent.click(screen.getByTestId('annotation-edit-save'));
    await screen.findByText('没有权限执行这次操作');
    await waitFor(() => expect(listCalls).toBe(2));
    expect(fixture.transport.requests.filter((request) => request.method === 'PATCH')).toHaveLength(1);
    expect((screen.getByRole('textbox', { name: '编辑团队批注' }) as HTMLTextAreaElement).value).toBe('改过的批注');
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(fixture.transport.requests.filter((request) => request.method === 'PATCH')).toHaveLength(1);
    expect(screen.getByText('没有权限执行这次操作')).toBeTruthy();
    fireEvent.click(screen.getByTestId('annotation-card-close'));
    expect(screen.queryByText('没有权限执行这次操作')).toBeNull();
  });
});

describe('P1-4 annotations UI — composer, drafts, limits and double-click guard', () => {
  it('restores draft, accepts 20k emoji paste (no native truncation, codepoint counter), publishes once on double click, clears draft', async () => {
    const fixture = createUiFixture();
    await fixture.store.saveAnnotationDraft('T1', { body: '旧草稿', updatedAt: '2026-12-25T09:00:00Z', baseRevision: 4 });
    const emoji = '😀'.repeat(20_000);
    fixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        return { status: 200, headers: {}, data: { items: [], page: { hasMore: false } } };
      }
      if (request.method === 'POST' && request.path === '/v1/tenders/T1/annotations') {
        return {
          status: 201, headers: {},
          data: { ...ann('A-new', { body: emoji }), revision: 6, contentVersion: 1, attachmentsVersion: 1, archiveState: 'active', archivedAt: null, archiveReason: null },
        };
      }
      return undefined;
    };
    renderSurface(fixture);
    await openAnnotationTab();
    await screen.findByTestId('annotation-team-zone');
    const textarea = await screen.findByRole('textbox', { name: '团队批注' }) as HTMLTextAreaElement;
    await waitFor(() => expect(textarea.value).toBe('旧草稿'));
    expect(screen.getByText(/已恢复本机草稿/)).toBeTruthy();

    fireEvent.change(textarea, { target: { value: emoji } });
    expect(textarea.value.length).toBe(40_000);
    expect(screen.getByTestId('annotation-counter').textContent).toBe('20000/20000');
    fireEvent.click(screen.getByTestId('annotation-publish'));
    const dialog = await screen.findByRole('dialog', { name: '发布团队批注' });
    const confirm = within(dialog).getByRole('button', { name: '发布给团队' });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await screen.findByText('批注已发布');
    const posts = fixture.transport.requests.filter((request) => request.method === 'POST' && request.path === '/v1/tenders/T1/annotations');
    expect(posts).toHaveLength(1);
    expect(posts[0]!.json).toEqual({ body: emoji, visibility: 'team' });
    expect(posts[0]!.headers?.['If-Match']).toBe('W/"5"');
    expect(posts[0]!.idempotencyKey).toBeTruthy();
    const loaded = await fixture.store.load();
    expect(loaded.annotationDrafts.T1).toBeUndefined();
    expect((screen.getByRole('textbox', { name: '团队批注' }) as HTMLTextAreaElement).value).toBe('');
  });

  it('trim-first validation: whitespace padding passes at 20000, whitespace-only disables publish, 20001 blocks locally with zero requests', async () => {
    const fixture = createUiFixture();
    fixture.transport.handler = (request) => request.method === 'GET' && request.path === '/v1/tenders/T1/annotations'
      ? { status: 200, headers: {}, data: { items: [], page: { hasMore: false } } }
      : undefined;
    renderSurface(fixture);
    await openAnnotationTab();
    const textarea = await screen.findByRole('textbox', { name: '团队批注' });
    fireEvent.change(textarea, { target: { value: '   ' } });
    expect((screen.getByTestId('annotation-publish') as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(textarea, { target: { value: `  ${'a'.repeat(20_000)}  ` } });
    expect((screen.getByTestId('annotation-publish') as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByTestId('annotation-publish'));
    const dialog = await screen.findByRole('dialog', { name: '发布团队批注' });
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));

    fireEvent.change(textarea, { target: { value: 'a'.repeat(20_001) } });
    fireEvent.click(screen.getByTestId('annotation-publish'));
    await screen.findByText('提交的内容不符合要求');
    expect(screen.queryByRole('dialog', { name: '发布团队批注' })).toBeNull();
    expect(fixture.transport.requests.filter((request) => request.method === 'POST' && request.path === '/v1/tenders/T1/annotations')).toHaveLength(0);
  });
});

describe('P1-4 annotations UI — parent revision linkage, truncation and captured If-Match', () => {
  it('retry after a failed create reuses the same Idempotency-Key (new interface) and does not auto-retry', async () => {
    const fixture = createUiFixture();
    let posts = 0;
    fixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        return { status: 200, headers: {}, data: { items: [], page: { hasMore: false } } };
      }
      if (request.method === 'POST' && request.path === '/v1/tenders/T1/annotations') {
        posts += 1;
        if (posts === 1) return { status: 503, headers: {}, data: { error: { code: 'SERVICE_UNAVAILABLE', message: '平台服务出错' } } };
        return { status: 201, headers: {}, data: { ...ann('A-ok', { body: '重试成功' }), revision: 6 } };
      }
      return undefined;
    };
    renderSurface(fixture);
    await openAnnotationTab();
    const textarea = await screen.findByRole('textbox', { name: '团队批注' });
    fireEvent.change(textarea, { target: { value: '重试内容' } });
    fireEvent.click(screen.getByTestId('annotation-publish'));
    const dialog = await screen.findByRole('dialog', { name: '发布团队批注' });
    fireEvent.click(within(dialog).getByRole('button', { name: '发布给团队' }));
    await screen.findByText('提交失败');
    expect(posts).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(posts).toBe(1);
    fireEvent.click(screen.getByTestId('annotation-card-retry'));
    await screen.findByText('批注已发布');
    expect(posts).toBe(2);
    const postReqs = fixture.transport.requests.filter((request) => request.method === 'POST' && request.path === '/v1/tenders/T1/annotations');
    expect(postReqs[0]!.idempotencyKey).toBe(postReqs[1]!.idempotencyKey);
  });

  it('1000 annotation cap blocks publish locally with zero requests; 10-page truncation is already covered below', async () => {
    const fixture = createUiFixture();
    const many = Array.from({ length: 1000 }, (_, index) => ann(`A-${index}`));
    fixture.cache.set('T1', { items: many, state: { tenderRevision: 5, complete: true, fetchedAt: 1 } });
    fixture.transport.handler = (request) => request.method === 'GET' && request.path === '/v1/tenders/T1/annotations'
      ? { status: 200, headers: {}, data: { items: [], page: { hasMore: false } } } : undefined;
    render(<RadarAnnotations
      item={{ ...TENDER, revision: 5 }} notes={[]} allNotes={{}} manualTenderIds={[]} draft={undefined}
      capabilities={readyCapabilities()}
      client={new RadarApi({}, fixture.transport as TenderRadarTransport).client}
      store={fixture.store}
      onDraftChange={vi.fn()} onNotesChange={vi.fn()} onTenderPatch={vi.fn()}
    />);
    await screen.findByText('团队批注（1000 条）');
    fireEvent.change(screen.getByRole('textbox', { name: '团队批注' }), { target: { value: '第 1001 条' } });
    fireEvent.click(screen.getByTestId('annotation-publish'));
    await screen.findByText('提交的内容不符合要求');
    expect(screen.getByTestId('annotation-decision-card').textContent).toContain('1000 条');
    expect(fixture.transport.requests.filter((request) => request.method === 'POST' && request.path === '/v1/tenders/T1/annotations')).toHaveLength(0);
    expect(screen.queryByRole('dialog', { name: '发布团队批注' })).toBeNull();
  });
  it('revision change fetches annotations exactly once per new revision, does not overwrite the draft, and never loops', async () => {
    const fixture = createUiFixture();
    let listCalls = 0;
    fixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        listCalls += 1;
        return { status: 200, headers: {}, data: { items: [ann(`A-rev-${listCalls}`)], page: { hasMore: false } } };
      }
      return undefined;
    };
    const makeProps = (revision: number): RadarAnnotationsProps => ({
      item: { ...TENDER, revision }, notes: [], allNotes: {}, manualTenderIds: [], draft: undefined,
      capabilities: readyCapabilities(),
      client: new RadarApi({}, fixture.transport as TenderRadarTransport).client,
      store: fixture.store,
      onDraftChange: vi.fn(), onNotesChange: vi.fn(), onTenderPatch: vi.fn(),
    });
    const view = render(<RadarAnnotations {...makeProps(5)} />);
    await waitFor(() => expect(listCalls).toBe(1));
    expect(fixture.transport.requests.filter((request) => request.path === '/v1/tenders/T1/annotations')[0]!.query).toEqual({ limit: 100 });
    const textarea = screen.getByRole('textbox', { name: '团队批注' });
    fireEvent.change(textarea, { target: { value: '草稿不应被覆盖' } });

    view.rerender(<RadarAnnotations {...makeProps(6)} />);
    await waitFor(() => expect(listCalls).toBe(2));
    expect((screen.getByRole('textbox', { name: '团队批注' }) as HTMLTextAreaElement).value).toBe('草稿不应被覆盖');
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(listCalls).toBe(2);
    view.rerender(<RadarAnnotations {...makeProps(6)} />);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(listCalls).toBe(2);
    view.rerender(<RadarAnnotations {...makeProps(7)} />);
    await waitFor(() => expect(listCalls).toBe(3));
    expect((screen.getByRole('textbox', { name: '团队批注' }) as HTMLTextAreaElement).value).toBe('草稿不应被覆盖');
  });

  it('10 pages x 100 with hasMore=true is capped, cached as incomplete (tender_revision NULL) and labelled 已加载', async () => {
    const fixture = createUiFixture();
    let page = 0;
    fixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        page += 1;
        return {
          status: 200, headers: {},
          data: { items: [ann(`A-${page}`)], page: { hasMore: true, cursor: `cursor-${page}` } },
        };
      }
      return undefined;
    };
    render(<RadarAnnotations
      item={{ ...TENDER, revision: 5 }} notes={[]} allNotes={{}} manualTenderIds={[]} draft={undefined}
      capabilities={readyCapabilities()}
      client={new RadarApi({}, fixture.transport as TenderRadarTransport).client}
      store={fixture.store}
      onDraftChange={vi.fn()} onNotesChange={vi.fn()} onTenderPatch={vi.fn()}
    />);
    await waitFor(() => expect(page).toBe(10));
    await screen.findByText('团队批注（已加载 10 条）');
    await waitFor(() => {
      const last = fixture.cacheReplaceCalls.at(-1);
      expect(last).toMatchObject({ complete: false, tenderRevision: null, count: 10 });
    });
    const gets = fixture.transport.requests.filter((request) => request.method === 'GET' && request.path === '/v1/tenders/T1/annotations');
    expect(gets).toHaveLength(10);
    expect(gets.every((request) => request.query?.limit === 100)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(gets).toHaveLength(10);
  });

  it('delete confirmation captures the parent revision at modal open; a later revision change still sends the old W/"old" header once', async () => {
    const fixture = createUiFixture();
    let deleteHeaders: Record<string, string> | undefined;
    let deleted = false;
    fixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        return { status: 200, headers: {}, data: { items: deleted ? [] : [ann('A1', { canEdit: true })], page: { hasMore: false } } };
      }
      if (request.method === 'DELETE' && request.path === '/v1/annotations/A1') {
        deleteHeaders = request.headers;
        deleted = true;
        return { status: 200, headers: {}, data: { id: 'A1', deletedAt: '2026-12-25T12:00:00+08:00', revision: 9 } };
      }
      return undefined;
    };
    const makeProps = (revision: number): RadarAnnotationsProps => ({
      item: { ...TENDER, revision }, notes: [], allNotes: {}, manualTenderIds: [], draft: undefined,
      capabilities: readyCapabilities(),
      client: new RadarApi({}, fixture.transport as TenderRadarTransport).client,
      store: fixture.store,
      onDraftChange: vi.fn(), onNotesChange: vi.fn(), onTenderPatch: vi.fn(),
    });
    const view = render(<RadarAnnotations {...makeProps(5)} />);
    const deleteButton = await screen.findByTestId('annotation-delete-A1');
    fireEvent.click(deleteButton);
    const dialog = await screen.findByRole('dialog', { name: '删除批注' });
    // Parent revision advances while the delete confirm modal is open.
    view.rerender(<RadarAnnotations {...makeProps(8)} />);
    fireEvent.click(within(dialog).getByRole('button', { name: '删除批注' }));
    await screen.findByText('批注已删除');
    expect(deleteHeaders?.['If-Match']).toBe('W/"5"');
    expect(fixture.transport.requests.filter((request) => request.method === 'DELETE')).toHaveLength(1);
    expect(screen.queryByTestId('annotation-item')).toBeNull();
  });
});

describe('P1-4 annotations UI — local import flow and migration copy', () => {
  it('imports local notes once on double click, maps importedItems by sourceLocalId only, consumes per-tender revisions, shows all skipped copies and keeps local text', async () => {
    const fixture = createUiFixture();
    await fixture.store.addManual({
      kind: 'private', id: 'M1', title: '手动商机', region: '深圳', category: '直饮水',
      createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', attachments: [], timeline: [],
    });
    const note = (id: string, tenderId: string, text: string, extra: Record<string, unknown> = {}) => ({
      id, tenderId, text, createdAt: '2026-12-24T10:00:00Z', basedOn: 0, ...extra,
    });
    await fixture.store.setNotes('T1', [
      note('n1', 'T1', '本机批注一'),
      note('n3', 'T1', '平台已有正文'),
      note('n4', 'T1', '不可见商机批注'),
      note('n5', 'T1', '已删商机批注'),
      note('n6', 'T1', '已排除商机批注'),
      note('n7', 'T1', '非法内容批注'),
      note('n8', 'T1', '未知原因批注'),
      note('n9', 'T1', '本地无效时间', { createdAt: '' }),
      note('n-imported', 'T1', '已导入旧', { syncState: 'imported', platformNoteId: 'ann_old', importedAt: '2026-12-24T10:00:00Z' }),
    ]);
    await fixture.store.setNotes('T2', [note('n2', 'T2', '本机批注二')]);
    await fixture.store.setNotes('M1', [note('n-manual', 'M1', '手动商机批注')]);
    let importCalls = 0;
    fixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        return { status: 200, headers: {}, data: { items: [], page: { hasMore: false } } };
      }
      if (request.method === 'POST' && request.path === '/v1/annotations/import') {
        importCalls += 1;
        const items = (request.json as { items: Array<{ sourceLocalId: string }> }).items;
        if (importCalls === 1) {
          return {
            status: 200, headers: {},
            data: {
              imported: 2,
              importedItems: [
                { sourceLocalId: 'n1', tenderId: 'T1', id: 'ann_srv_1' },
                { sourceLocalId: 'n2', tenderId: 'T2', id: 'ann_srv_2' },
              ],
              skipped: [
                { sourceLocalId: 'n3', tenderId: 'T1', reason: 'duplicate', existingId: 'ann_existing' },
                { sourceLocalId: 'n4', tenderId: 'T1', reason: 'tender_not_visible' },
                { sourceLocalId: 'n5', tenderId: 'T1', reason: 'tender_deleted' },
                { sourceLocalId: 'n6', tenderId: 'T1', reason: 'tender_excluded' },
                { sourceLocalId: 'n7', tenderId: 'T1', reason: 'invalid' },
                { sourceLocalId: 'n8', tenderId: 'T1', reason: 'weird_reason' },
              ],
              tenderRevisions: [{ tenderId: 'T1', revision: 11 }, { tenderId: 'T2', revision: 22 }],
              revision: 99,
            },
          };
        }
        void items;
        return { status: 200, headers: {}, data: { imported: 0, importedItems: [], skipped: items.map((entry) => ({ sourceLocalId: entry.sourceLocalId, reason: 'tender_not_visible' })), tenderRevisions: [], revision: 11 } };
      }
      if (request.method === 'POST' && request.path === '/v1/tenders/T1/annotations') {
        return { status: 201, headers: {}, data: { ...ann('A-new', { body: '新批注' }), revision: 12 } };
      }
      return undefined;
    };
    renderSurface(fixture);
    await openAnnotationTab();
    await screen.findByTestId('annotation-team-zone');
    await waitForCalls(fixture.transport, (request) => request.method === 'GET' && request.path === '/v1/tenders/T1/annotations', 1);

    fireEvent.click(screen.getByTestId('annotation-import-open'));
    const dialog = await screen.findByRole('dialog', { name: '导入本机批注到团队' });
    expect(dialog.textContent).toContain('本机有 9 条可导入批注，分布在 2 条商机上');
    const confirm = within(dialog).getByRole('button', { name: '导入到团队' });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await screen.findByTestId('annotation-import-result-card');
    const importPosts = fixture.transport.requests.filter((request) => request.method === 'POST' && request.path === '/v1/annotations/import');
    expect(importPosts).toHaveLength(1);
    const sent = (importPosts[0]!.json as { items: Array<{ sourceLocalId: string; body: string }> }).items;
    expect(sent.map((entry) => entry.sourceLocalId).sort()).toEqual(['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7', 'n8']);
    expect(sent.find((entry) => entry.sourceLocalId === 'n1')!.body).toBe('本机批注一');
    expect(importPosts[0]!.idempotencyKey).toBeTruthy();

    const card = screen.getByTestId('annotation-import-result-card');
    expect(card.textContent).toContain('已导入 2 条；跳过 7 条');
    for (const copy of [
      '平台已有这条批注，未重复创建',
      '商机当前不可见（不存在或无权限），批注保留在本机',
      '商机已从平台删除，批注保留在本机',
      '商机已被平台排除，批注保留在本机',
      '内容不符合平台要求（空、超过 20000 字或 80000 字节、超过 1000 条上限、时间或标识非法），批注保留在本机',
      '平台未说明跳过原因（weird_reason），批注保留在本机',
    ]) expect(card.textContent).toContain(copy);

    const loaded = await fixture.store.load();
    const t1 = Object.fromEntries(loaded.overlays.T1!.map((entry) => [entry.id, entry]));
    expect(t1.n1).toMatchObject({ platformNoteId: 'ann_srv_1', syncState: 'imported', text: '本机批注一' });
    expect(loaded.overlays.T2!.find((entry) => entry.id === 'n2')).toMatchObject({ platformNoteId: 'ann_srv_2', syncState: 'imported', text: '本机批注二' });
    // duplicate uses existingId, keeps local body untouched; other skipped keep local content and syncState skipped.
    expect(t1.n3).toMatchObject({ platformNoteId: 'ann_existing', syncState: 'imported', text: '平台已有正文' });
    expect(t1.n4).toMatchObject({ syncState: 'skipped', skipReason: 'tender_not_visible', text: '不可见商机批注' });
    expect(t1.n8).toMatchObject({ syncState: 'skipped', skipReason: 'weird_reason', text: '未知原因批注' });
    expect(t1.n9).toMatchObject({ syncState: 'skipped', skipReason: 'invalid', text: '本地无效时间' });
    expect(t1['n-imported']).toMatchObject({ platformNoteId: 'ann_old', syncState: 'imported', text: '已导入旧' });
    expect(loaded.overlays.M1!.find((entry) => entry.id === 'n-manual')?.syncState).toBeUndefined();

    // Retry skipped explicitly sends only the non-duplicate skipped ids (local invalid stays local).
    fireEvent.click(screen.getByTestId('annotation-import-retry-skipped'));
    await waitFor(() => expect(fixture.transport.requests.filter((request) => request.method === 'POST' && request.path === '/v1/annotations/import')).toHaveLength(2));
    const retryPost = fixture.transport.requests.filter((request) => request.method === 'POST' && request.path === '/v1/annotations/import')[1]!;
    expect((retryPost.json as { items: Array<{ sourceLocalId: string }> }).items.map((entry) => entry.sourceLocalId).sort())
      .toEqual(['n4', 'n5', 'n6', 'n7', 'n8']);

    // Local notes badges reflect imported/skipped states.
    expect(screen.getAllByTestId('local-note-imported-badge').length).toBeGreaterThan(0);
    expect(screen.getAllByTestId('local-note-skipped-badge').length).toBeGreaterThan(0);

    // Per-tender revision (T1=11) is used for the next annotation write; top-level 99 is never used.
    await waitFor(() => expect(screen.queryByTestId('annotation-import-result-card')).toBeTruthy());
    const textarea = screen.getByRole('textbox', { name: '团队批注' });
    fireEvent.change(textarea, { target: { value: '新批注' } });
    fireEvent.click(screen.getByTestId('annotation-publish'));
    const publishDialog = await screen.findByRole('dialog', { name: '发布团队批注' });
    fireEvent.click(within(publishDialog).getByRole('button', { name: '发布给团队' }));
    await screen.findByText('批注已发布');
    const createPost = fixture.transport.requests.find((request) => request.method === 'POST' && request.path === '/v1/tenders/T1/annotations');
    expect(createPost?.headers?.['If-Match']).toBe('W/"11"');
    expect(createPost?.headers?.['If-Match']).not.toBe('W/"99"');

    // Second import attempt after everything was imported/skipped sends no already-handled entries.
    fireEvent.click(screen.getByTestId('annotation-import-result-close'));
    fireEvent.click(screen.getByTestId('annotation-import-open'));
    await screen.findByText('没有可导入的本机批注');
    expect(fixture.transport.requests.filter((request) => request.method === 'POST' && request.path === '/v1/annotations/import')).toHaveLength(2);
  });

  it('whole-batch import failure keeps all local notes unchanged (including local-invalid ones) and retry reuses the same Idempotency-Key', async () => {
    const fixture = createUiFixture();
    const notes = [
      { id: 'keep-me', tenderId: 'T1', text: '原样保留', createdAt: '2026-12-24T10:00:00Z', basedOn: 0 },
      { id: 'bad-time', tenderId: 'T1', text: '本地无效', createdAt: '', basedOn: 0 },
    ];
    await fixture.store.setNotes('T1', notes);
    let importPosts = 0;
    fixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        return { status: 200, headers: {}, data: { items: [], page: { hasMore: false } } };
      }
      if (request.method === 'POST' && request.path === '/v1/annotations/import') {
        importPosts += 1;
        if (importPosts === 1) return { status: 503, headers: {}, data: { error: { code: 'SERVICE_UNAVAILABLE', message: '平台服务出错' } } };
        return {
          status: 200, headers: {},
          data: { imported: 1, importedItems: [{ sourceLocalId: 'keep-me', tenderId: 'T1', id: 'ann_ok' }], skipped: [], tenderRevisions: [{ tenderId: 'T1', revision: 7 }], revision: 7 },
        };
      }
      return undefined;
    };
    renderSurface(fixture);
    await openAnnotationTab();
    await screen.findByTestId('annotation-team-zone');
    fireEvent.click(screen.getByTestId('annotation-import-open'));
    const dialog = await screen.findByRole('dialog', { name: '导入本机批注到团队' });
    fireEvent.click(within(dialog).getByRole('button', { name: '导入到团队' }));
    await screen.findByText('提交失败');
    expect(importPosts).toBe(1);
    const afterFailure = await fixture.store.load();
    const t1 = Object.fromEntries(afterFailure.overlays.T1!.map((entry) => [entry.id, entry]));
    expect(t1['keep-me']).toMatchObject({ text: '原样保留' });
    expect(t1['keep-me']?.syncState).toBeUndefined();
    expect(t1['bad-time']).toMatchObject({ text: '本地无效', createdAt: '' });
    expect(t1['bad-time']?.syncState).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(importPosts).toBe(1);
    fireEvent.click(screen.getByTestId('annotation-card-retry'));
    await screen.findByTestId('annotation-import-result-card');
    expect(importPosts).toBe(2);
    const posts = fixture.transport.requests.filter((request) => request.method === 'POST' && request.path === '/v1/annotations/import');
    expect(posts[0]!.idempotencyKey).toBe(posts[1]!.idempotencyKey);
    const afterRetry = await fixture.store.load();
    const retried = Object.fromEntries(afterRetry.overlays.T1!.map((entry) => [entry.id, entry]));
    expect(retried['keep-me']).toMatchObject({ platformNoteId: 'ann_ok', syncState: 'imported', text: '原样保留' });
    expect(retried['bad-time']).toMatchObject({ syncState: 'skipped', skipReason: 'invalid', text: '本地无效' });
  });

  it('migration copy button makes no import request; the separate import confirm modal sends only after 导入到团队; 仅保留本机 sends zero requests', async () => {
    const oldStore = {
      manual: [],
      shared: [],
      overlays: { T1: [{ id: 'mig-1', tenderId: 'T1', text: '迁移批注', createdAt: '2026-12-24T10:00:00Z', basedOn: 0 }] },
      isolatedSessions: [],
      annotationDrafts: {},
      privacy: { privateModelAllowed: false, personalContextAllowed: false },
      privacyRevision: 0,
      privacyState: 'active',
    };
    const fixture = createUiFixture({ oldStore });
    let importCalls = 0;
    fixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        return { status: 200, headers: {}, data: { items: [], page: { hasMore: false } } };
      }
      if (request.method === 'POST' && request.path === '/v1/annotations/import') {
        importCalls += 1;
        return {
          status: 200, headers: {},
          data: {
            imported: 1,
            importedItems: [{ sourceLocalId: 'mig-1', tenderId: 'T1', id: 'ann_mig_1' }],
            skipped: [], tenderRevisions: [{ tenderId: 'T1', revision: 6 }], revision: 6,
          },
        };
      }
      return undefined;
    };
    renderSurface(fixture);
    const migration = await screen.findByTestId('migration-modal');
    expect(migration.textContent).toContain('归属到当前账号');
    expect(fixture.transport.annotationRequests()).toHaveLength(0);
    fireEvent.click(screen.getByTestId('migration-claim'));
    const importModal = await screen.findByTestId('migration-import-modal');
    expect(importModal.textContent).toContain('导入到团队');
    expect(fixture.transport.annotationRequests()).toHaveLength(0);
    fireEvent.click(screen.getByTestId('migration-import-confirm'));
    await screen.findByTestId('migration-import-result-card');
    expect(importCalls).toBe(1);
    const loaded = await fixture.store.load();
    expect(loaded.overlays.T1?.find((entry) => entry.id === 'mig-1')).toMatchObject({ platformNoteId: 'ann_mig_1', syncState: 'imported', text: '迁移批注' });
    cleanup();

    const fixture2 = createUiFixture({ oldStore });
    fixture2.transport.handler = (request) => request.method === 'GET' && request.path === '/v1/tenders/T1/annotations'
      ? { status: 200, headers: {}, data: { items: [], page: { hasMore: false } } } : undefined;
    renderSurface(fixture2);
    await screen.findByTestId('migration-modal');
    fireEvent.click(screen.getByTestId('migration-claim'));
    await screen.findByTestId('migration-import-modal');
    fireEvent.click(screen.getByTestId('migration-import-local-only'));
    await waitFor(() => expect(screen.queryByTestId('migration-import-modal')).toBeNull());
    expect(fixture2.transport.annotationRequests()).toHaveLength(0);
  });
});
