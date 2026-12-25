import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TenderRadarMockTransport, type TenderRadarTransport, type TenderRadarTransportRequest, type TenderRadarTransportResponse,
} from '../../../packages/connectors/src/tender-radar/index.js';
import TenderRadarSurface from '../agents/tender-radar/surface/index.js';
import { RadarAnnotations, type RadarAnnotationsProps } from '../agents/tender-radar/surface/components/radar-annotations.js';
import { applyAnnotationImportToNotes, prepareAnnotationImport } from '../agents/tender-radar/surface/annotation.js';
import { ConfirmModal } from '../shared/feedback/index.js';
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

function conflictCurrent(overrides: Record<string, unknown> = {}) {
  return {
    id: 'T1', revision: 8, contentVersion: 1, attachmentsVersion: 1, archiveState: 'active',
    archivedAt: null, archiveReason: null, deadline: null, followUpStatus: 'following', claimedBy: 'u1',
    title: '团队测试商机', updatedAt: '2026-12-25T12:00:00+08:00', deletedAt: null,
    ...overrides,
  };
}
function readyCapabilities(annotations = true, writeIdempotency = true) {
  return {
    state: 'ready' as const, legacy: false, confirmed: true,
    enabled: { lifecycle: true, delta: true, annotations, writeIdempotency },
  };
}

type Handler = (request: TenderRadarTransportRequest) => TenderRadarTransportResponse<unknown> | Promise<TenderRadarTransportResponse<unknown>> | undefined;

class TestTransport extends TenderRadarMockTransport {
  handler?: Handler;
  override async request<T>(request: TenderRadarTransportRequest): Promise<TenderRadarTransportResponse<T>> {
    const custom = await this.handler?.(request);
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
    emit(channel: string, payload: unknown) {
      for (const listener of listeners[channel] ?? []) listener(payload);
    },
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

function clickSameBeat(element: Element, times = 3): void {
  act(() => {
    for (let index = 0; index < times; index += 1) {
      element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    }
  });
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

  it('B13 annotation write 409/428 converges on the shared global conflict card (one node), syncs expectedRevision on refresh and never auto-replays', async () => {
    const fixture = createUiFixture();
    let listCalls = 0;
    let detailGets = 0;
    let patchMode: 'conflict' | 'precondition' = 'conflict';
    fixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        listCalls += 1;
        return { status: 200, headers: {}, data: { items: [ann('A1', { canEdit: true })], page: { hasMore: false } } };
      }
      if (request.method === 'GET' && request.path === '/v1/tenders/T1') {
        detailGets += 1;
        // First detail read is the normal open; later manual conflict refresh returns the newer revision.
        return detailGets === 1
          ? { status: 200, headers: {}, data: { ...TENDER, attachments: [], versions: [] } }
          : { status: 200, headers: {}, data: { ...TENDER, revision: 8, title: '刷新后的商机', attachments: [], versions: [] } };
      }
      if (request.method === 'PATCH' && request.path === '/v1/annotations/A1') {
        if (patchMode === 'conflict') {
          // Simulate main-process conflict-current broadcast arriving alongside the IPC error.
          fixture.emit('radar-cache-changed', {
            type: 'radar-cache-changed', reason: 'conflict-current', code: 'REVISION_CONFLICT', tenderId: 'T1', current: conflictCurrent(),
          });
          return { status: 409, headers: {}, data: { error: { code: 'REVISION_CONFLICT', message: '商机已被更新', current: conflictCurrent() } } };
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
    await screen.findByTestId('radar-conflict-card');
    // Single conflict node (global only, no local annotation-decision-card for conflict codes).
    expect(screen.getAllByTestId('radar-conflict-card')).toHaveLength(1);
    expect(screen.queryByTestId('annotation-decision-card')).toBeNull();
    const conflictCard = screen.getByTestId('radar-conflict-card');
    expect(conflictCard.textContent).toContain('最新版本 r8');
    expect(conflictCard.textContent).toContain('状态 跟进中');
    expect(conflictCard.textContent).toContain('认领：已认领（其他成员）');
    expect(conflictCard.textContent).toContain('更新于');
    expect(fixture.transport.requests.filter((request) => request.method === 'PATCH')).toHaveLength(1);
    expect((screen.getByRole('textbox', { name: '编辑团队批注' }) as HTMLTextAreaElement).value).toBe('冲突后保留的文本');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fixture.transport.requests.filter((request) => request.method === 'PATCH')).toHaveLength(1);
    // Global card 刷新最新: unconditional detail GET updates item + syncs editor expectedRevision.
    fireEvent.click(screen.getByTestId('conflict-refresh'));
    await waitFor(() => expect(fixture.transport.requests.filter((request) => request.method === 'GET' && request.path === '/v1/tenders/T1')).toHaveLength(2));
    await waitFor(() => expect(document.body.textContent).toContain('刷新后的商机'));
    expect(fixture.transport.requests.filter((request) => request.method === 'GET' && request.path === '/v1/tenders/T1')[1]!.headers?.['If-None-Match']).toBeUndefined();
    expect(fixture.transport.requests.filter((request) => request.method === 'PATCH')).toHaveLength(1);
    expect(listCalls).toBeGreaterThanOrEqual(1);
    // Second attempt after refresh uses the NEW captured revision r8 (expectedRevision synced by nonce).
    patchMode = 'precondition';
    fireEvent.click(screen.getByTestId('annotation-edit-save'));
    await waitFor(() => expect(fixture.transport.requests.filter((request) => request.method === 'PATCH')).toHaveLength(2));
    const patchReqs = fixture.transport.requests.filter((request) => request.method === 'PATCH' && request.path === '/v1/annotations/A1');
    expect(patchReqs[0]!.headers?.['If-Match']).toBe('W/"5"');
    expect(patchReqs[1]!.headers?.['If-Match']).toBe('W/"8"');
    await screen.findByTestId('radar-conflict-card');
    expect(screen.getAllByTestId('radar-conflict-card')).toHaveLength(1);
    expect(screen.queryByTestId('annotation-decision-card')).toBeNull();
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
    clickSameBeat(confirm, 3);
    await screen.findByText('批注已发布');
    const posts = fixture.transport.requests.filter((request) => request.method === 'POST' && request.path === '/v1/tenders/T1/annotations');
    expect(posts).toHaveLength(1);
    expect(new Set(posts.map((request) => request.idempotencyKey)).size).toBe(1);
    expect(posts[0]!.json).toEqual({ body: emoji, visibility: 'team' });
    expect(posts[0]!.headers?.['If-Match']).toBe('W/"5"');
    expect(posts[0]!.idempotencyKey).toBeTruthy();
    const loaded = await fixture.store.load();
    expect(loaded.annotationDrafts.T1).toBeUndefined();
    const cleared = screen.getByRole('textbox', { name: '团队批注' }) as HTMLTextAreaElement;
    expect(cleared.value).toBe('');
    // After settle a new user confirmation sends a second request with a new key.
    fireEvent.change(cleared, { target: { value: '再发一条' } });
    fireEvent.click(screen.getByTestId('annotation-publish'));
    const dialog2 = await screen.findByRole('dialog', { name: '发布团队批注' });
    fireEvent.click(within(dialog2).getByRole('button', { name: '发布给团队' }));
    await waitFor(() => expect(fixture.transport.requests.filter((request) => request.method === 'POST' && request.path === '/v1/tenders/T1/annotations')).toHaveLength(2));
    const secondPosts = fixture.transport.requests.filter((request) => request.method === 'POST' && request.path === '/v1/tenders/T1/annotations');
    expect(secondPosts[1]!.idempotencyKey).not.toBe(secondPosts[0]!.idempotencyKey);
    expect(secondPosts[1]!.json).toEqual({ body: '再发一条', visibility: 'team' });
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

  it('B4 10 pages x 100 with hasMore=true is capped, cached as incomplete (tender_revision NULL), 加载更多 uses last page returned cursor; malformed hasMore-without-cursor hides load more', async () => {
    const fixture = createUiFixture();
    let page = 0;
    fixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        page += 1;
        if (page === 11) {
          return { status: 200, headers: {}, data: { items: [ann('A-11')], page: { hasMore: false } } };
        }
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
    const gets = () => fixture.transport.requests.filter((request) => request.method === 'GET' && request.path === '/v1/tenders/T1/annotations');
    expect(gets()).toHaveLength(10);
    expect(gets().every((request) => request.query?.limit === 100)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(gets()).toHaveLength(10);
    // 加载更多 must send cursor-10 (last returned cursor), not cursor-9 (the input cursor of page 10).
    fireEvent.click(screen.getByTestId('annotation-load-more'));
    await waitFor(() => expect(gets()).toHaveLength(11));
    expect(gets()[10]!.query).toMatchObject({ limit: 100, cursor: 'cursor-10' });
    await waitFor(() => expect(fixture.cacheReplaceCalls.at(-1)).toMatchObject({ complete: true, tenderRevision: 5, count: 11 }));
    await screen.findByText('团队批注（11 条）');
    cleanup();

    const malformed = createUiFixture();
    let malformedCalls = 0;
    malformed.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        malformedCalls += 1;
        return { status: 200, headers: {}, data: { items: [ann('A-mal')], page: { hasMore: true } } };
      }
      return undefined;
    };
    render(<RadarAnnotations
      item={{ ...TENDER, revision: 5 }} notes={[]} allNotes={{}} manualTenderIds={[]} draft={undefined}
      capabilities={readyCapabilities()}
      client={new RadarApi({}, malformed.transport as TenderRadarTransport).client}
      store={malformed.store}
      onDraftChange={vi.fn()} onNotesChange={vi.fn()} onTenderPatch={vi.fn()}
    />);
    await screen.findByText('团队批注（已加载 1 条）');
    expect(screen.queryByTestId('annotation-load-more')).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(malformedCalls).toBe(1);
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

  it('PATCH editor captures the parent revision at edit-open; a later revision change sends W/"old" and a 409 is not replayed', async () => {
    const fixture = createUiFixture();
    let patchHeaders: Record<string, string> | undefined;
    fixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        return { status: 200, headers: {}, data: { items: [ann('A1', { canEdit: true, body: '旧正文' })], page: { hasMore: false } } };
      }
      if (request.method === 'PATCH' && request.path === '/v1/annotations/A1') {
        patchHeaders = request.headers;
        return { status: 409, headers: {}, data: { error: { code: 'REVISION_CONFLICT', message: 'stale', current: conflictCurrent({ revision: 9 }) } } };
      }
      return undefined;
    };
    const onWriteConflict = vi.fn();
    const makeProps = (revision: number): RadarAnnotationsProps => ({
      item: { ...TENDER, revision }, notes: [], allNotes: {}, manualTenderIds: [], draft: undefined,
      capabilities: readyCapabilities(),
      client: new RadarApi({}, fixture.transport as TenderRadarTransport).client,
      store: fixture.store,
      onDraftChange: vi.fn(), onNotesChange: vi.fn(), onTenderPatch: vi.fn(), onWriteConflict,
    });
    const view = render(<RadarAnnotations {...makeProps(5)} />);
    fireEvent.click(await screen.findByTestId('annotation-edit-A1'));
    const editor = await screen.findByRole('textbox', { name: '编辑团队批注' });
    fireEvent.change(editor, { target: { value: '编辑正文' } });
    view.rerender(<RadarAnnotations {...makeProps(8)} />);
    fireEvent.click(screen.getByTestId('annotation-edit-save'));
    await waitFor(() => expect(onWriteConflict).toHaveBeenCalledWith(expect.objectContaining({ code: 'REVISION_CONFLICT' }), { action: 'annotation.update' }));
    expect(screen.queryByTestId('annotation-decision-card')).toBeNull();
    expect(patchHeaders?.['If-Match']).toBe('W/"5"');
    expect(fixture.transport.requests.filter((request) => request.method === 'PATCH')).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fixture.transport.requests.filter((request) => request.method === 'PATCH')).toHaveLength(1);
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
    clickSameBeat(confirm, 3);
    await screen.findByTestId('annotation-import-result-card');
    const importPosts = fixture.transport.requests.filter((request) => request.method === 'POST' && request.path === '/v1/annotations/import');
    expect(importPosts).toHaveLength(1);
    expect(new Set(importPosts.map((request) => request.idempotencyKey)).size).toBe(1);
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
    fireEvent.click(screen.getByTestId('migration-modal-confirm'));
    const importModal = await screen.findByTestId('migration-import-modal');
    expect(importModal.textContent).toContain('导入到团队');
    expect(fixture.transport.annotationRequests()).toHaveLength(0);
    fireEvent.click(screen.getByTestId('migration-import-modal-confirm'));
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
    fireEvent.click(screen.getByTestId('migration-modal-confirm'));
    await screen.findByTestId('migration-import-modal');
    fireEvent.click(screen.getByTestId('migration-import-modal-cancel'));
    await waitFor(() => expect(screen.queryByTestId('migration-import-modal')).toBeNull());
    expect(fixture2.transport.annotationRequests()).toHaveLength(0);
  });
});

describe('P1-4 review blockers — UI refresh, retry keys, IME, migration and real gate coverage', () => {
  function directProps(fixture: ReturnType<typeof createUiFixture>, revision: number, extra: Partial<RadarAnnotationsProps> = {}): RadarAnnotationsProps {
    return {
      item: { ...TENDER, revision }, notes: [], allNotes: {}, manualTenderIds: [], draft: undefined,
      capabilities: readyCapabilities(),
      client: new RadarApi({}, fixture.transport as TenderRadarTransport).client,
      store: fixture.store,
      onDraftChange: vi.fn(), onNotesChange: vi.fn(), onTenderPatch: vi.fn(),
      ...extra,
    };
  }

  it('B3 parent revision changes while annotations GET is in flight: exactly one follow-up fetch for the new revision, cache complete=true at rev6, no loop, draft kept', async () => {
    const fixture = createUiFixture();
    let pageCalls = 0;
    let resolveFirst!: (value: TenderRadarTransportResponse<unknown>) => void;
    fixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        pageCalls += 1;
        if (pageCalls === 1) return new Promise((resolve) => { resolveFirst = resolve; });
        return { status: 200, headers: {}, data: { items: [ann(`A-rev-${pageCalls}`)], page: { hasMore: false } } };
      }
      return undefined;
    };
    const view = render(<RadarAnnotations {...directProps(fixture, 5)} />);
    await waitFor(() => expect(pageCalls).toBe(1));
    fireEvent.change(screen.getByRole('textbox', { name: '团队批注' }), { target: { value: '在飞草稿' } });
    view.rerender(<RadarAnnotations {...directProps(fixture, 6)} />);
    expect(pageCalls).toBe(1);
    await act(async () => {
      resolveFirst({ status: 200, headers: {}, data: { items: [ann('A-rev-5')], page: { hasMore: false } } });
    });
    await waitFor(() => expect(pageCalls).toBe(2));
    await waitFor(() => expect(fixture.cache.get('T1')?.state).toMatchObject({ complete: true, tenderRevision: 6 }));
    expect(fixture.cacheReplaceCalls.some((call) => call.complete === true && call.tenderRevision === 5)).toBe(false);
    expect(fixture.cacheReplaceCalls.at(-1)).toMatchObject({ complete: true, tenderRevision: 6 });
    expect((screen.getByRole('textbox', { name: '团队批注' }) as HTMLTextAreaElement).value).toBe('在飞草稿');
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(pageCalls).toBe(2);
  });

  it.each(['FORBIDDEN', 'ACCESS_DISABLED'])('B6 annotation GET 403 (%s) clears the rendered team list/buttons and shows persistent forbidden state without retry', async (code) => {
    const fixture = createUiFixture();
    let gets = 0;
    fixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        gets += 1;
        if (gets === 1) return { status: 200, headers: {}, data: { items: [ann('A1', { canEdit: true, body: '旧团队正文' })], page: { hasMore: false } } };
        return { status: 403, headers: {}, data: { error: { code, message: '无权读取' } } };
      }
      return undefined;
    };
    const view = render(<RadarAnnotations {...directProps(fixture, 5)} />);
    await screen.findByText('旧团队正文');
    expect(screen.getByTestId('annotation-edit-A1')).toBeTruthy();
    const replacesBefore403 = fixture.cacheReplaceCalls.length;
    view.rerender(<RadarAnnotations {...directProps(fixture, 6)} />);
    await screen.findByTestId('annotation-forbidden');
    expect(screen.queryByText('旧团队正文')).toBeNull();
    expect(screen.queryByTestId('annotation-team-zone')).toBeNull();
    expect(screen.queryByTestId('annotation-edit-A1')).toBeNull();
    expect(screen.queryByTestId('annotation-publish')).toBeNull();
    // Local user notes stay available (not team cache); import/composer remain hidden.
    expect(screen.getByTestId('annotation-local-zone')).toBeTruthy();
    expect(screen.queryByTestId('annotation-import-open')).toBeNull();
    expect(screen.queryByTestId('annotation-composer')).toBeNull();
    // B14: the 403 branch must not call cache.replace with an empty incomplete state row.
    expect(fixture.cacheReplaceCalls).toHaveLength(replacesBefore403);
    expect(fixture.cacheReplaceCalls.every((call) => call.count !== 0)).toBe(true);
    expect(gets).toBe(2);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(gets).toBe(2);
    expect(screen.getByTestId('annotation-forbidden')).toBeTruthy();
  });

  it('B6 surface react to read-forbidden broadcast: clears selected team detail/rows and switches to forbidden list state', async () => {
    const fixture = createUiFixture();
    fixture.transport.handler = (request) => request.method === 'GET' && request.path === '/v1/tenders/T1/annotations'
      ? { status: 200, headers: {}, data: { items: [ann('A1', { body: '旧团队正文' })], page: { hasMore: false } } }
      : undefined;
    renderSurface(fixture);
    await openAnnotationTab();
    await screen.findByText('旧团队正文');
    act(() => fixture.emit('radar-cache-changed', { type: 'radar-cache-changed', reason: 'read-forbidden', code: 'FORBIDDEN' }));
    await waitFor(() => expect(screen.queryByText('旧团队正文')).toBeNull());
    expect(screen.getByText('当前账号无权查看团队商机')).toBeTruthy();
  });

  it.each([
    { label: 'permission-revoked', event: { type: 'radar-cache-changed', reason: 'permission-revoked', errorCode: 'FORBIDDEN' } },
    { label: 'sync-status forbidden', event: { type: 'radar-cache-changed', reason: 'sync-status', status: 'forbidden', errorCode: 'FORBIDDEN' } },
  ])('B16 production coordinator forbidden event (%s) clears selected team detail/rows, modal and shows forbidden state', async ({ event }) => {
    const fixture = createUiFixture();
    fixture.transport.handler = (request) => request.method === 'GET' && request.path === '/v1/tenders/T1/annotations'
      ? { status: 200, headers: {}, data: { items: [ann('A1', { body: '旧团队正文' })], page: { hasMore: false } } }
      : undefined;
    renderSurface(fixture);
    await openAnnotationTab();
    await screen.findByText('旧团队正文');
    fireEvent.click(screen.getByTestId('annotation-edit-A1'));
    await screen.findByRole('textbox', { name: '编辑团队批注' });
    act(() => fixture.emit('radar-cache-changed', event));
    await waitFor(() => expect(screen.queryByText('旧团队正文')).toBeNull());
    expect(screen.getByText('当前账号无权查看团队商机')).toBeTruthy();
    expect(screen.queryByTestId('annotation-team-zone')).toBeNull();
    expect(screen.queryByTestId('annotation-edit-A1')).toBeNull();
    expect(screen.queryByRole('textbox', { name: '编辑团队批注' })).toBeNull();
    expect(screen.queryByTestId('radar-conflict-card')).toBeNull();
  });

  it('B5 create failed 503 then body changed: retry sends new key + new body (same body retry covered separately)', async () => {
    const fixture = createUiFixture();
    let posts = 0;
    fixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        return { status: 200, headers: {}, data: { items: [], page: { hasMore: false } } };
      }
      if (request.method === 'POST' && request.path === '/v1/tenders/T1/annotations') {
        posts += 1;
        if (posts === 1) return { status: 503, headers: {}, data: { error: { code: 'SERVICE_UNAVAILABLE', message: '平台服务出错' } } };
        return { status: 201, headers: {}, data: { ...ann('A-new', { body: (request.json as { body: string }).body }), revision: 6 } };
      }
      return undefined;
    };
    renderSurface(fixture);
    await openAnnotationTab();
    const textarea = await screen.findByRole('textbox', { name: '团队批注' });
    fireEvent.change(textarea, { target: { value: '旧正文' } });
    fireEvent.click(screen.getByTestId('annotation-publish'));
    const dialog = await screen.findByRole('dialog', { name: '发布团队批注' });
    fireEvent.click(within(dialog).getByRole('button', { name: '发布给团队' }));
    await screen.findByText('提交失败');
    fireEvent.change(textarea, { target: { value: '新正文' } });
    fireEvent.click(screen.getByTestId('annotation-card-retry'));
    await screen.findByText('批注已发布');
    const postReqs = fixture.transport.requests.filter((request) => request.method === 'POST' && request.path === '/v1/tenders/T1/annotations');
    expect(postReqs).toHaveLength(2);
    expect(postReqs.map((request) => (request.json as { body: string }).body)).toEqual(['旧正文', '新正文']);
    expect(postReqs[0]!.idempotencyKey).not.toBe(postReqs[1]!.idempotencyKey);
  });

  it('B5 update failed 503 then edit body changed: retry sends new key + new body', async () => {
    const fixture = createUiFixture();
    let patches = 0;
    fixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        return { status: 200, headers: {}, data: { items: [ann('A1', { canEdit: true, body: '原文' })], page: { hasMore: false } } };
      }
      if (request.method === 'PATCH' && request.path === '/v1/annotations/A1') {
        patches += 1;
        if (patches === 1) return { status: 503, headers: {}, data: { error: { code: 'SERVICE_UNAVAILABLE', message: '平台服务出错' } } };
        return { status: 200, headers: {}, data: { ...ann('A1', { canEdit: true, body: (request.json as { body: string }).body, editedAt: '2026-12-25T11:00:00+08:00' }), revision: 6 } };
      }
      return undefined;
    };
    renderSurface(fixture);
    await openAnnotationTab();
    fireEvent.click(await screen.findByTestId('annotation-edit-A1'));
    const editor = await screen.findByRole('textbox', { name: '编辑团队批注' });
    fireEvent.change(editor, { target: { value: '旧编辑' } });
    fireEvent.click(screen.getByTestId('annotation-edit-save'));
    await screen.findByText('提交失败');
    fireEvent.change(screen.getByRole('textbox', { name: '编辑团队批注' }), { target: { value: '新编辑' } });
    fireEvent.click(screen.getByTestId('annotation-card-retry'));
    await screen.findByText('批注已更新');
    const patchReqs = fixture.transport.requests.filter((request) => request.method === 'PATCH' && request.path === '/v1/annotations/A1');
    expect(patchReqs).toHaveLength(2);
    expect(patchReqs.map((request) => (request.json as { body: string }).body)).toEqual(['旧编辑', '新编辑']);
    expect(patchReqs[0]!.idempotencyKey).not.toBe(patchReqs[1]!.idempotencyKey);
  });

  it('B5 import failure then local note edited: retry uses a new key and sends the edited body', async () => {
    const fixture = createUiFixture();
    await fixture.store.setNotes('T1', [{ id: 'n1', tenderId: 'T1', text: '原本机正文', createdAt: '2026-12-24T10:00:00Z', basedOn: 0 }]);
    let importPosts = 0;
    fixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        return { status: 200, headers: {}, data: { items: [], page: { hasMore: false } } };
      }
      if (request.method === 'POST' && request.path === '/v1/annotations/import') {
        importPosts += 1;
        if (importPosts === 1) return { status: 503, headers: {}, data: { error: { code: 'SERVICE_UNAVAILABLE', message: '平台服务出错' } } };
        return { status: 200, headers: {}, data: { imported: 1, importedItems: [{ sourceLocalId: 'n1', tenderId: 'T1', id: 'ann_ok' }], skipped: [], tenderRevisions: [{ tenderId: 'T1', revision: 6 }], revision: 6 } };
      }
      return undefined;
    };
    renderSurface(fixture);
    await openAnnotationTab();
    fireEvent.click(await screen.findByTestId('annotation-import-open'));
    const dialog = await screen.findByRole('dialog', { name: '导入本机批注到团队' });
    fireEvent.click(within(dialog).getByRole('button', { name: '导入到团队' }));
    await screen.findByText('提交失败');
    fireEvent.click(screen.getByLabelText('编辑本机批注'));
    const localEditor = screen.getByRole('textbox', { name: '我的补充' });
    fireEvent.change(localEditor, { target: { value: '改过的本机正文' } });
    fireEvent.click(screen.getByRole('button', { name: '更新' }));
    await waitFor(() => expect((screen.getByRole('textbox', { name: '我的补充' }) as HTMLTextAreaElement).value).toBe(''));
    fireEvent.click(screen.getByTestId('annotation-card-retry'));
    await screen.findByTestId('annotation-import-result-card');
    const postReqs = fixture.transport.requests.filter((request) => request.method === 'POST' && request.path === '/v1/annotations/import');
    expect(postReqs).toHaveLength(2);
    expect(postReqs[0]!.idempotencyKey).not.toBe(postReqs[1]!.idempotencyKey);
    expect((postReqs[1]!.json as { items: Array<{ body: string }> }).items[0]!.body).toBe('改过的本机正文');
  });

  it('B5 multi-batch import: second batch 503 retry resends only failed batch with the same key', async () => {
    const fixture = createUiFixture();
    const notes = Array.from({ length: 201 }, (_, index) => ({
      id: `bulk-${index}`, tenderId: 'T1', text: `批量批注 ${index}`, createdAt: '2026-12-24T10:00:00Z', basedOn: 0,
    }));
    await fixture.store.setNotes('T1', notes);
    let importPosts = 0;
    fixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        return { status: 200, headers: {}, data: { items: [], page: { hasMore: false } } };
      }
      if (request.method === 'POST' && request.path === '/v1/annotations/import') {
        importPosts += 1;
        const items = (request.json as { items: Array<{ sourceLocalId: string; tenderId: string }> }).items;
        if (importPosts === 2) return { status: 503, headers: {}, data: { error: { code: 'SERVICE_UNAVAILABLE', message: '平台服务出错' } } };
        return {
          status: 200, headers: {},
          data: {
            imported: items.length,
            importedItems: items.map((entry, index) => ({ sourceLocalId: entry.sourceLocalId, tenderId: entry.tenderId, id: `ann-${importPosts}-${index}` })),
            skipped: [], tenderRevisions: [{ tenderId: 'T1', revision: 5 + importPosts }], revision: 5 + importPosts,
          },
        };
      }
      return undefined;
    };
    renderSurface(fixture);
    await openAnnotationTab();
    fireEvent.click(await screen.findByTestId('annotation-import-open'));
    const dialog = await screen.findByRole('dialog', { name: '导入本机批注到团队' });
    fireEvent.click(within(dialog).getByRole('button', { name: '导入到团队' }));
    await screen.findByText('提交失败');
    expect(importPosts).toBe(2);
    fireEvent.click(screen.getByTestId('annotation-card-retry'));
    await screen.findByTestId('annotation-import-result-card');
    const postReqs = fixture.transport.requests.filter((request) => request.method === 'POST' && request.path === '/v1/annotations/import');
    expect(postReqs).toHaveLength(3);
    expect((postReqs[0]!.json as { items: unknown[] }).items).toHaveLength(200);
    expect((postReqs[1]!.json as { items: unknown[] }).items).toHaveLength(1);
    expect((postReqs[2]!.json as { items: unknown[] }).items).toHaveLength(1);
    expect(postReqs[2]!.idempotencyKey).toBe(postReqs[1]!.idempotencyKey);
    expect(postReqs[2]!.idempotencyKey).not.toBe(postReqs[0]!.idempotencyKey);
    const loaded = await fixture.store.load();
    expect(loaded.overlays.T1).toHaveLength(201);
    expect(loaded.overlays.T1!.every((entry) => entry.syncState === 'imported')).toBe(true);
  });

  it('B7 shared ConfirmModal guards IME composing Esc/keyCode 229, focuses into modal and returns focus on close', async () => {
    const onClose = vi.fn();
    function Harness() {
      const [open, setOpen] = useState(false);
      return <div>
        <button data-testid="open-modal" onClick={() => setOpen(true)}>open</button>
        {open ? <ConfirmModal title="测试模态" onClose={() => { onClose(); setOpen(false); }} onConfirm={vi.fn()}><p>正文</p></ConfirmModal> : null}
      </div>;
    }
    render(<Harness />);
    const trigger = screen.getByTestId('open-modal');
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = await screen.findByRole('dialog', { name: '测试模态' });
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document, { key: 'Escape', isComposing: true });
    fireEvent.keyDown(document, { key: 'Escape', keyCode: 229 });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: '测试模态' })).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '测试模态' })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it('B7 shared ConfirmModal attaches Escape before first paint for async-open modals', async () => {
    const onClose = vi.fn();
    function AsyncHarness() {
      const [open, setOpen] = useState(false);
      return <div>
        <button data-testid="open-modal-async" onClick={() => { setTimeout(() => setOpen(true), 0); }}>open</button>
        {open ? <ConfirmModal title="异步模态" onClose={() => { onClose(); setOpen(false); }} onConfirm={vi.fn()}><p>正文</p></ConfirmModal> : null}
      </div>;
    }
    render(<AsyncHarness />);
    // 复现 B7 的异步打开路径：DOM 一入树就按普通 Esc（早于 passive useEffect），
    // 必须已经由 layout effect 挂上监听并关闭，不能把 Esc 丢给上一个已卸载模态的旧监听。
    const mountedAndEscaped = new Promise<void>((resolve) => {
      const observer = new MutationObserver(() => {
        if (!document.querySelector('[role="dialog"][aria-label="异步模态"]')) return;
        observer.disconnect();
        fireEvent.keyDown(document, { key: 'Escape' });
        resolve();
      });
      observer.observe(document.body, { childList: true, subtree: true });
    });
    fireEvent.click(screen.getByTestId('open-modal-async'));
    await mountedAndEscaped;
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '异步模态' })).toBeNull());
  });

  it('B7 annotation publish/delete/import/local-delete modals ignore composing Esc and keyCode 229', async () => {
    const fixture = createUiFixture();
    fixture.transport.handler = (request) => request.method === 'GET' && request.path === '/v1/tenders/T1/annotations'
      ? { status: 200, headers: {}, data: { items: [ann('A1', { canEdit: true, body: '正文' })], page: { hasMore: false } } }
      : undefined;
    const localNote = { id: 'n1', tenderId: 'T1', text: '本机正文', createdAt: '2026-12-24T10:00:00Z', basedOn: 0 };
    render(<RadarAnnotations {...directProps(fixture, 5, { notes: [localNote], allNotes: { T1: [localNote] } })} />);
    await screen.findByText('正文');
    const composingEsc = () => {
      fireEvent.keyDown(document, { key: 'Escape', isComposing: true });
      fireEvent.keyDown(document, { key: 'Escape', keyCode: 229 });
    };
    // Team publish modal
    fireEvent.change(screen.getByRole('textbox', { name: '团队批注' }), { target: { value: '发布草稿' } });
    fireEvent.click(screen.getByTestId('annotation-publish'));
    await screen.findByRole('dialog', { name: '发布团队批注' });
    composingEsc();
    expect(screen.getByRole('dialog', { name: '发布团队批注' })).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '发布团队批注' })).toBeNull());
    // Team delete modal
    fireEvent.click(screen.getByTestId('annotation-delete-A1'));
    await screen.findByRole('dialog', { name: '删除批注' });
    composingEsc();
    expect(screen.getByRole('dialog', { name: '删除批注' })).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '删除批注' })).toBeNull());
    // Local delete modal
    fireEvent.click(screen.getByLabelText('删除本机批注'));
    await screen.findByRole('dialog', { name: '删除批注' });
    composingEsc();
    expect(screen.getByRole('dialog', { name: '删除批注' })).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '删除批注' })).toBeNull());
    // Import modal
    fireEvent.click(screen.getByTestId('annotation-import-open'));
    await screen.findByRole('dialog', { name: '导入本机批注到团队' });
    composingEsc();
    expect(screen.getByRole('dialog', { name: '导入本机批注到团队' })).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '导入本机批注到团队' })).toBeNull());
  });

  it('B8 migration copy failure card has retry+close; migration import double click sends one request/key and failure card has close+retry', async () => {
    const oldStore = {
      manual: [], shared: [],
      overlays: { T1: [{ id: 'mig-1', tenderId: 'T1', text: '迁移批注', createdAt: '2026-12-24T10:00:00Z', basedOn: 0 }] },
      isolatedSessions: [], annotationDrafts: {},
      privacy: { privateModelAllowed: false, personalContextAllowed: false }, privacyRevision: 0, privacyState: 'active',
    };
    const fixture = createUiFixture({ oldStore });
    const original = fixture.connectorLocalAction.getMockImplementation()!;
    let copyAttempts = 0;
    fixture.connectorLocalAction.mockImplementation(async (service: string, action: string, args?: Record<string, unknown>) => {
      if (action === 'personal.migration.copy' && copyAttempts === 0) {
        copyAttempts += 1;
        return { ok: false as const, error: { code: 'COPY_FAILED', message: '复制失败' } };
      }
      if (action === 'personal.migration.copy') copyAttempts += 1;
      return original(service, action, args);
    });
    fixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        return { status: 200, headers: {}, data: { items: [], page: { hasMore: false } } };
      }
      if (request.method === 'POST' && request.path === '/v1/annotations/import') {
        return { status: 200, headers: {}, data: { imported: 1, importedItems: [{ sourceLocalId: 'mig-1', tenderId: 'T1', id: 'ann_mig_1' }], skipped: [], tenderRevisions: [{ tenderId: 'T1', revision: 6 }], revision: 6 } };
      }
      return undefined;
    };
    renderSurface(fixture);
    const copyModal = await screen.findByTestId('migration-modal');
    await waitFor(() => expect(copyModal.contains(document.activeElement)).toBe(true));
    fireEvent.click(screen.getByTestId('migration-modal-confirm'));
    const errorCard = await screen.findByTestId('migration-error');
    expect(within(errorCard).getByTestId('migration-error-retry')).toBeTruthy();
    expect(within(errorCard).getByTestId('migration-error-close')).toBeTruthy();
    fireEvent.click(within(errorCard).getByTestId('migration-error-close'));
    await waitFor(() => expect(screen.queryByTestId('migration-error')).toBeNull());
    expect(screen.getByTestId('migration-modal')).toBeTruthy();
    fireEvent.click(screen.getByTestId('migration-modal-confirm'));
    await screen.findByTestId('migration-import-modal');
    expect(fixture.transport.annotationRequests()).toHaveLength(0);
    const confirm = screen.getByTestId('migration-import-modal-confirm');
    clickSameBeat(confirm, 3);
    await screen.findByTestId('migration-import-result-card');
    const importPosts = fixture.transport.requests.filter((request) => request.method === 'POST' && request.path === '/v1/annotations/import');
    expect(importPosts).toHaveLength(1);
    expect(new Set(importPosts.map((request) => request.idempotencyKey)).size).toBe(1);
    cleanup();

    // Import failure: close action hides card without closing modal; retry same body reuses key; result shown.
    const fixture2 = createUiFixture({ oldStore });
    let importAttempts = 0;
    fixture2.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        return { status: 200, headers: {}, data: { items: [], page: { hasMore: false } } };
      }
      if (request.method === 'POST' && request.path === '/v1/annotations/import') {
        importAttempts += 1;
        if (importAttempts === 1) return { status: 503, headers: {}, data: { error: { code: 'SERVICE_UNAVAILABLE', message: '平台服务出错' } } };
        return { status: 200, headers: {}, data: { imported: 1, importedItems: [{ sourceLocalId: 'mig-1', tenderId: 'T1', id: 'ann_mig_2' }], skipped: [], tenderRevisions: [{ tenderId: 'T1', revision: 7 }], revision: 7 } };
      }
      return undefined;
    };
    renderSurface(fixture2);
    await screen.findByTestId('migration-modal');
    fireEvent.click(screen.getByTestId('migration-modal-confirm'));
    await screen.findByTestId('migration-import-modal');
    fireEvent.click(screen.getByTestId('migration-import-modal-confirm'));
    const importError = await screen.findByTestId('migration-import-error');
    expect(within(importError).getByTestId('migration-import-error-retry')).toBeTruthy();
    expect(within(importError).getByTestId('migration-import-error-close')).toBeTruthy();
    fireEvent.click(within(importError).getByTestId('migration-import-error-close'));
    await waitFor(() => expect(screen.queryByTestId('migration-import-error')).toBeNull());
    expect(screen.getByTestId('migration-import-modal')).toBeTruthy();
    fireEvent.click(screen.getByTestId('migration-import-modal-confirm'));
    await screen.findByTestId('migration-import-result-card');
    const posts2 = fixture2.transport.requests.filter((request) => request.method === 'POST' && request.path === '/v1/annotations/import');
    expect(posts2).toHaveLength(2);
    expect(posts2[0]!.idempotencyKey).toBe(posts2[1]!.idempotencyKey);
  });

  it('B5 migration import failure after local note edit: retry uses a new key and edited body', async () => {
    const oldStore = {
      manual: [], shared: [],
      overlays: { T1: [{ id: 'mig-1', tenderId: 'T1', text: '迁移原正文', createdAt: '2026-12-24T10:00:00Z', basedOn: 0 }] },
      isolatedSessions: [], annotationDrafts: {},
      privacy: { privateModelAllowed: false, personalContextAllowed: false }, privacyRevision: 0, privacyState: 'active',
    };
    const fixture = createUiFixture({ oldStore });
    let importAttempts = 0;
    fixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        return { status: 200, headers: {}, data: { items: [], page: { hasMore: false } } };
      }
      if (request.method === 'POST' && request.path === '/v1/annotations/import') {
        importAttempts += 1;
        if (importAttempts === 1) return { status: 503, headers: {}, data: { error: { code: 'SERVICE_UNAVAILABLE', message: '平台服务出错' } } };
        return { status: 200, headers: {}, data: { imported: 1, importedItems: [{ sourceLocalId: 'mig-1', tenderId: 'T1', id: 'ann_mig_3' }], skipped: [], tenderRevisions: [{ tenderId: 'T1', revision: 8 }], revision: 8 } };
      }
      return undefined;
    };
    renderSurface(fixture);
    await screen.findByTestId('migration-modal');
    fireEvent.click(screen.getByTestId('migration-modal-confirm'));
    await screen.findByTestId('migration-import-modal');
    fireEvent.click(screen.getByTestId('migration-import-modal-confirm'));
    await screen.findByTestId('migration-import-error');
    // Edit the copied local note through the detail tab behind the modal, then retry the migration import card.
    fireEvent.click(await screen.findByText('团队测试商机'));
    fireEvent.click(await screen.findByRole('tab', { name: /批注/ }));
    fireEvent.click(await screen.findByLabelText('编辑本机批注'));
    fireEvent.change(screen.getByRole('textbox', { name: '我的补充' }), { target: { value: '迁移改过正文' } });
    fireEvent.click(screen.getByRole('button', { name: '更新' }));
    await waitFor(() => expect((screen.getByRole('textbox', { name: '我的补充' }) as HTMLTextAreaElement).value).toBe(''));
    fireEvent.click(screen.getByTestId('migration-import-error-retry'));
    await screen.findByTestId('migration-import-result-card');
    const posts = fixture.transport.requests.filter((request) => request.method === 'POST' && request.path === '/v1/annotations/import');
    expect(posts).toHaveLength(2);
    expect(posts[0]!.idempotencyKey).not.toBe(posts[1]!.idempotencyKey);
    expect((posts[1]!.json as { items: Array<{ body: string }> }).items[0]!.body).toBe('迁移改过正文');
  });

  it('importedItems mapping ignores identical body: two same-text notes map to their own returned ids', () => {
    const notes = {
      T1: [
        { id: 'src-a', tenderId: 'T1', text: '完全相同的正文', createdAt: '2026-12-24T10:00:00Z', basedOn: 0 },
        { id: 'src-b', tenderId: 'T1', text: '完全相同的正文', createdAt: '2026-12-24T10:00:00Z', basedOn: 0 },
      ],
    };
    const applied = applyAnnotationImportToNotes(notes, {
      importedItems: [
        { sourceLocalId: 'src-b', tenderId: 'T1', id: 'ann-id-B' },
        { sourceLocalId: 'src-a', tenderId: 'T1', id: 'ann-id-A' },
      ],
      skipped: [],
    }, '2026-12-25T10:00:00Z').overlays.T1!;
    expect(applied.find((note) => note.id === 'src-a')).toMatchObject({ platformNoteId: 'ann-id-A', text: '完全相同的正文' });
    expect(applied.find((note) => note.id === 'src-b')).toMatchObject({ platformNoteId: 'ann-id-B', text: '完全相同的正文' });
  });

  it('ready annotations=false hides team entry with zero requests (per-bit capability, not legacy); IDEMPOTENCY_CONFLICT/429 write cards do not retry', async () => {
    const noAnnotations = createUiFixture({ capabilities: readyCapabilities(false, true) });
    renderSurface(noAnnotations);
    await openAnnotationTab();
    expect(screen.queryByTestId('annotation-team-zone')).toBeNull();
    expect(screen.queryByTestId('annotation-import-open')).toBeNull();
    expect(noAnnotations.transport.annotationRequests()).toHaveLength(0);
    cleanup();

    const fixture = createUiFixture();
    let patchMode: 'idem' | 'rate' = 'idem';
    fixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        return { status: 200, headers: {}, data: { items: [ann('A1', { canEdit: true, body: '原文' })], page: { hasMore: false } } };
      }
      if (request.method === 'PATCH' && request.path === '/v1/annotations/A1') {
        return patchMode === 'idem'
          ? { status: 409, headers: {}, data: { error: { code: 'IDEMPOTENCY_CONFLICT', message: 'key conflict' } } }
          : { status: 429, headers: {}, data: { error: { code: 'RATE_LIMITED', message: 'slow down' } } };
      }
      return undefined;
    };
    renderSurface(fixture);
    await openAnnotationTab();
    fireEvent.click(await screen.findByTestId('annotation-edit-A1'));
    fireEvent.change(await screen.findByRole('textbox', { name: '编辑团队批注' }), { target: { value: '改' } });
    fireEvent.click(screen.getByTestId('annotation-edit-save'));
    await screen.findByText('请求标识冲突');
    expect(screen.queryByTestId('annotation-card-retry')).toBeNull();
    expect(fixture.transport.requests.filter((request) => request.method === 'PATCH')).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(fixture.transport.requests.filter((request) => request.method === 'PATCH')).toHaveLength(1);
    fireEvent.click(screen.getByTestId('annotation-card-close'));
    patchMode = 'rate';
    fireEvent.click(screen.getByTestId('annotation-edit-save'));
    await screen.findByText('提交失败');
    expect(screen.getByTestId('annotation-card-retry')).toBeTruthy();
    expect(fixture.transport.requests.filter((request) => request.method === 'PATCH')).toHaveLength(2);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(fixture.transport.requests.filter((request) => request.method === 'PATCH')).toHaveLength(2);
  });
});

describe('P1-4 review blockers — own-write cache state (B9) and write ACCESS_DISABLED', () => {
  function directProps(fixture: ReturnType<typeof createUiFixture>, revision: number, extra: Partial<RadarAnnotationsProps> = {}): RadarAnnotationsProps {
    return {
      item: { ...TENDER, revision }, notes: [], allNotes: {}, manualTenderIds: [], draft: undefined,
      capabilities: readyCapabilities(),
      client: new RadarApi({}, fixture.transport as TenderRadarTransport).client,
      store: fixture.store,
      onDraftChange: vi.fn(), onNotesChange: vi.fn(), onTenderPatch: vi.fn(),
      ...extra,
    };
  }

  it('B9 delete/create/update own success updates annotation cache state and triggers zero extra annotations GET after parent revision advances', async () => {
    // Delete: state revision 9, no refetch when parent item moves to rev9.
    const delFixture = createUiFixture();
    delFixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        return { status: 200, headers: {}, data: { items: [ann('A1', { canEdit: true, body: '正文' })], page: { hasMore: false } } };
      }
      if (request.method === 'DELETE' && request.path === '/v1/annotations/A1') {
        return { status: 200, headers: {}, data: { id: 'A1', deletedAt: '2026-12-25T12:00:00+08:00', revision: 9 } };
      }
      return undefined;
    };
    const delView = render(<RadarAnnotations {...directProps(delFixture, 5)} />);
    await screen.findByText('正文');
    fireEvent.click(screen.getByTestId('annotation-delete-A1'));
    fireEvent.click(within(await screen.findByTestId('annotation-delete-modal')).getByTestId('annotation-delete-modal-confirm'));
    await screen.findByText('批注已删除');
    expect(delFixture.cacheReplaceCalls.at(-1)).toMatchObject({ complete: true, tenderRevision: 9 });
    expect(delFixture.cache.get('T1')?.state).toMatchObject({ complete: true, tenderRevision: 9 });
    const delGets = () => delFixture.transport.requests.filter((request) => request.method === 'GET' && request.path === '/v1/tenders/T1/annotations').length;
    expect(delGets()).toBe(1);
    delView.rerender(<RadarAnnotations {...directProps(delFixture, 9)} />);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(delGets()).toBe(1);
    cleanup();

    // Create: state revision 6, no extra GET.
    const createFixture = createUiFixture();
    createFixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        return { status: 200, headers: {}, data: { items: [], page: { hasMore: false } } };
      }
      if (request.method === 'POST' && request.path === '/v1/tenders/T1/annotations') {
        return { status: 201, headers: {}, data: { ...ann('A-new', { body: '新批注' }), revision: 6 } };
      }
      return undefined;
    };
    const createView = render(<RadarAnnotations {...directProps(createFixture, 5)} />);
    await waitForCalls(createFixture.transport, (request) => request.method === 'GET' && request.path === '/v1/tenders/T1/annotations', 1);
    fireEvent.change(screen.getByRole('textbox', { name: '团队批注' }), { target: { value: '新批注' } });
    fireEvent.click(screen.getByTestId('annotation-publish'));
    fireEvent.click(within(await screen.findByTestId('annotation-publish-modal')).getByTestId('annotation-publish-modal-confirm'));
    await screen.findByText('批注已发布');
    expect(createFixture.cache.get('T1')?.state).toMatchObject({ complete: true, tenderRevision: 6 });
    const createGets = () => createFixture.transport.requests.filter((request) => request.method === 'GET' && request.path === '/v1/tenders/T1/annotations').length;
    expect(createGets()).toBe(1);
    createView.rerender(<RadarAnnotations {...directProps(createFixture, 6)} />);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(createGets()).toBe(1);
    cleanup();

    // Update: state revision 7, no extra GET.
    const updateFixture = createUiFixture();
    updateFixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        return { status: 200, headers: {}, data: { items: [ann('A1', { canEdit: true, body: '旧文' })], page: { hasMore: false } } };
      }
      if (request.method === 'PATCH' && request.path === '/v1/annotations/A1') {
        return { status: 200, headers: {}, data: { ...ann('A1', { canEdit: true, body: '新文' }), revision: 7 } };
      }
      return undefined;
    };
    const updateView = render(<RadarAnnotations {...directProps(updateFixture, 5)} />);
    await screen.findByText('旧文');
    fireEvent.click(screen.getByTestId('annotation-edit-A1'));
    fireEvent.change(await screen.findByRole('textbox', { name: '编辑团队批注' }), { target: { value: '新文' } });
    fireEvent.click(screen.getByTestId('annotation-edit-save'));
    await screen.findByText('批注已更新');
    expect(updateFixture.cache.get('T1')?.state).toMatchObject({ complete: true, tenderRevision: 7 });
    const updateGets = () => updateFixture.transport.requests.filter((request) => request.method === 'GET' && request.path === '/v1/tenders/T1/annotations').length;
    expect(updateGets()).toBe(1);
    updateView.rerender(<RadarAnnotations {...directProps(updateFixture, 7)} />);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(updateGets()).toBe(1);
  });

  it('write 403 ACCESS_DISABLED shows action-level permission card, keeps edit state and does not retry', async () => {
    const fixture = createUiFixture();
    fixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        return { status: 200, headers: {}, data: { items: [ann('A1', { canEdit: true, body: '原文' })], page: { hasMore: false } } };
      }
      if (request.method === 'PATCH' && request.path === '/v1/annotations/A1') {
        return { status: 403, headers: {}, data: { error: { code: 'ACCESS_DISABLED', message: '未开放客户端接入' } } };
      }
      return undefined;
    };
    renderSurface(fixture);
    await openAnnotationTab();
    fireEvent.click(await screen.findByTestId('annotation-edit-A1'));
    fireEvent.change(await screen.findByRole('textbox', { name: '编辑团队批注' }), { target: { value: '改过' } });
    fireEvent.click(screen.getByTestId('annotation-edit-save'));
    await screen.findByText('没有权限执行这次操作');
    expect(fixture.transport.requests.filter((request) => request.method === 'PATCH')).toHaveLength(1);
    expect(screen.getByTestId('annotation-decision-card').textContent).not.toContain('重试');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fixture.transport.requests.filter((request) => request.method === 'PATCH')).toHaveLength(1);
  });
});

describe('P1-4 R2 review — B12 retry-skipped, B13 shared conflict convergence', () => {
  function directProps(fixture: ReturnType<typeof createUiFixture>, revision: number, extra: Partial<RadarAnnotationsProps> = {}): RadarAnnotationsProps {
    return {
      item: { ...TENDER, revision }, notes: [], allNotes: {}, manualTenderIds: [], draft: undefined,
      capabilities: readyCapabilities(),
      client: new RadarApi({}, fixture.transport as TenderRadarTransport).client,
      store: fixture.store,
      onDraftChange: vi.fn(), onNotesChange: vi.fn(), onTenderPatch: vi.fn(),
      ...extra,
    };
  }

  function importFixtureWithSkippedNote() {
    const fixture = createUiFixture();
    return {
      fixture,
      async seed() {
        await fixture.store.setNotes('T1', [
          { id: 'n-skip', tenderId: 'T1', text: '原跳过正文', createdAt: '2026-12-24T10:00:00Z', basedOn: 0 },
          { id: 'n-imp', tenderId: 'T1', text: '已导入不应重发', createdAt: '2026-12-24T10:00:00Z', basedOn: 0, syncState: 'imported', platformNoteId: 'ann_old', importedAt: '2026-12-24T10:00:00Z' },
        ]);
      },
    };
  }

  it('B12 annotation tab: retry-skipped first failure keeps onlyIds, error-card retry resends only skipped with the same key and never reports 没有可导入', async () => {
    const { fixture, seed } = importFixtureWithSkippedNote();
    await seed();
    let calls = 0;
    fixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        return { status: 200, headers: {}, data: { items: [], page: { hasMore: false } } };
      }
      if (request.method === 'POST' && request.path === '/v1/annotations/import') {
        calls += 1;
        const items = (request.json as { items: Array<{ sourceLocalId: string }> }).items;
        if (calls === 1) {
          return { status: 200, headers: {}, data: { imported: 0, importedItems: [], skipped: [{ sourceLocalId: 'n-skip', tenderId: 'T1', reason: 'tender_not_visible' }], tenderRevisions: [], revision: 5 } };
        }
        if (calls === 2) {
          return { status: 503, headers: {}, data: { error: { code: 'SERVICE_UNAVAILABLE', message: '平台服务出错' } } };
        }
        return {
          status: 200, headers: {},
          data: { imported: items.length, importedItems: items.map((entry, index) => ({ sourceLocalId: entry.sourceLocalId, tenderId: 'T1', id: `ann-retry-${index}` })), skipped: [], tenderRevisions: [{ tenderId: 'T1', revision: 6 }], revision: 6 },
        };
      }
      return undefined;
    };
    renderSurface(fixture);
    await openAnnotationTab();
    fireEvent.click(await screen.findByTestId('annotation-import-open'));
    fireEvent.click(within(await screen.findByTestId('annotation-import-modal')).getByTestId('annotation-import-modal-confirm'));
    await screen.findByTestId('annotation-import-result-card');
    fireEvent.click(screen.getByTestId('annotation-import-retry-skipped'));
    await screen.findByText('提交失败');
    expect(calls).toBe(2);
    fireEvent.click(screen.getByTestId('annotation-card-retry'));
    await screen.findByTestId('annotation-import-result-card');
    expect(screen.queryByText('没有可导入的本机批注')).toBeNull();
    expect(calls).toBe(3);
    const posts = fixture.transport.requests.filter((request) => request.method === 'POST' && request.path === '/v1/annotations/import');
    expect(posts).toHaveLength(3);
    expect((posts[1]!.json as { items: Array<{ sourceLocalId: string }> }).items.map((entry) => entry.sourceLocalId)).toEqual(['n-skip']);
    expect((posts[2]!.json as { items: Array<{ sourceLocalId: string }> }).items.map((entry) => entry.sourceLocalId)).toEqual(['n-skip']);
    expect(posts[2]!.idempotencyKey).toBe(posts[1]!.idempotencyKey);
    expect(posts.every((post) => !(post.json as { items: Array<{ sourceLocalId: string }> }).items.some((entry) => entry.sourceLocalId === 'n-imp'))).toBe(true);
  });

  it('B12 annotation tab: retry-skipped failure then edited local note: retry uses a new key and edited body, still only skipped ids', async () => {
    const { fixture, seed } = importFixtureWithSkippedNote();
    await seed();
    let calls = 0;
    fixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        return { status: 200, headers: {}, data: { items: [], page: { hasMore: false } } };
      }
      if (request.method === 'POST' && request.path === '/v1/annotations/import') {
        calls += 1;
        if (calls === 1) {
          return { status: 200, headers: {}, data: { imported: 0, importedItems: [], skipped: [{ sourceLocalId: 'n-skip', tenderId: 'T1', reason: 'tender_not_visible' }], tenderRevisions: [], revision: 5 } };
        }
        if (calls === 2) {
          return { status: 503, headers: {}, data: { error: { code: 'SERVICE_UNAVAILABLE', message: '平台服务出错' } } };
        }
        const items = (request.json as { items: Array<{ sourceLocalId: string }> }).items;
        return { status: 200, headers: {}, data: { imported: items.length, importedItems: items.map((entry) => ({ sourceLocalId: entry.sourceLocalId, tenderId: 'T1', id: 'ann-retry-edited' })), skipped: [], tenderRevisions: [{ tenderId: 'T1', revision: 6 }], revision: 6 } };
      }
      return undefined;
    };
    renderSurface(fixture);
    await openAnnotationTab();
    fireEvent.click(await screen.findByTestId('annotation-import-open'));
    fireEvent.click(within(await screen.findByTestId('annotation-import-modal')).getByTestId('annotation-import-modal-confirm'));
    await screen.findByTestId('annotation-import-result-card');
    fireEvent.click(screen.getByTestId('annotation-import-retry-skipped'));
    await screen.findByText('提交失败');
    fireEvent.click(screen.getByLabelText('编辑本机批注'));
    fireEvent.change(screen.getByRole('textbox', { name: '我的补充' }), { target: { value: '改后的跳过正文' } });
    fireEvent.click(screen.getByRole('button', { name: '更新' }));
    await waitFor(() => expect((screen.getByRole('textbox', { name: '我的补充' }) as HTMLTextAreaElement).value).toBe(''));
    fireEvent.click(screen.getByTestId('annotation-card-retry'));
    await screen.findByTestId('annotation-import-result-card');
    const posts = fixture.transport.requests.filter((request) => request.method === 'POST' && request.path === '/v1/annotations/import');
    expect(posts).toHaveLength(3);
    expect(posts[2]!.idempotencyKey).not.toBe(posts[1]!.idempotencyKey);
    expect((posts[2]!.json as { items: Array<{ sourceLocalId: string; body: string }> }).items).toEqual([
      { tenderId: 'T1', sourceLocalId: 'n-skip', body: '改后的跳过正文', createdAt: '2026-12-24T10:00:00Z' },
    ]);
  });

  it('B12 migration import: retry-skipped failure keeps onlyIds, error-card retry resends only skipped with the same key and stays in the modal', async () => {
    const oldStore = {
      manual: [], shared: [],
      overlays: { T1: [{ id: 'mig-1', tenderId: 'T1', text: '迁移跳过正文', createdAt: '2026-12-24T10:00:00Z', basedOn: 0 }] },
      isolatedSessions: [], annotationDrafts: {},
      privacy: { privateModelAllowed: false, personalContextAllowed: false }, privacyRevision: 0, privacyState: 'active',
    };
    const fixture = createUiFixture({ oldStore });
    let calls = 0;
    fixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        return { status: 200, headers: {}, data: { items: [], page: { hasMore: false } } };
      }
      if (request.method === 'POST' && request.path === '/v1/annotations/import') {
        calls += 1;
        const items = (request.json as { items: Array<{ sourceLocalId: string }> }).items;
        if (calls === 1) {
          return { status: 200, headers: {}, data: { imported: 0, importedItems: [], skipped: [{ sourceLocalId: 'mig-1', tenderId: 'T1', reason: 'tender_not_visible' }], tenderRevisions: [], revision: 5 } };
        }
        if (calls === 2) {
          return { status: 503, headers: {}, data: { error: { code: 'SERVICE_UNAVAILABLE', message: '平台服务出错' } } };
        }
        return { status: 200, headers: {}, data: { imported: items.length, importedItems: items.map((entry) => ({ sourceLocalId: entry.sourceLocalId, tenderId: 'T1', id: 'ann-mig-retry' })), skipped: [], tenderRevisions: [{ tenderId: 'T1', revision: 6 }], revision: 6 } };
      }
      return undefined;
    };
    renderSurface(fixture);
    await screen.findByTestId('migration-modal');
    fireEvent.click(screen.getByTestId('migration-modal-confirm'));
    await screen.findByTestId('migration-import-modal');
    fireEvent.click(screen.getByTestId('migration-import-modal-confirm'));
    await screen.findByTestId('migration-import-result-card');
    fireEvent.click(screen.getByTestId('migration-import-retry-skipped'));
    await screen.findByTestId('migration-import-error');
    expect(screen.getByTestId('migration-import-modal')).toBeTruthy();
    expect(calls).toBe(2);
    fireEvent.click(screen.getByTestId('migration-import-error-retry'));
    await screen.findByTestId('migration-import-result-card');
    expect(screen.queryByText('没有可导入的本机批注')).toBeNull();
    expect(calls).toBe(3);
    const posts = fixture.transport.requests.filter((request) => request.method === 'POST' && request.path === '/v1/annotations/import');
    expect(posts).toHaveLength(3);
    expect((posts[1]!.json as { items: Array<{ sourceLocalId: string }> }).items.map((entry) => entry.sourceLocalId)).toEqual(['mig-1']);
    expect((posts[2]!.json as { items: Array<{ sourceLocalId: string }> }).items.map((entry) => entry.sourceLocalId)).toEqual(['mig-1']);
    expect(posts[2]!.idempotencyKey).toBe(posts[1]!.idempotencyKey);
  });

  it.each([false, true])('B13 TENDER_ARCHIVED without/with current (current=%s): single global card, selected switches archived/readonly, blocked entries send zero requests', async (withCurrent) => {
    const fixture = createUiFixture();
    let claimPosts = 0;
    let analysisPosts = 0;
    fixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        return { status: 200, headers: {}, data: { items: [ann('A1', { canEdit: true, body: '原文' })], page: { hasMore: false } } };
      }
      if (request.method === 'PATCH' && request.path === '/v1/annotations/A1') {
        return { status: 409, headers: {}, data: { error: { code: 'TENDER_ARCHIVED', message: '商机已归档', ...(withCurrent ? { current: conflictCurrent({ revision: 9, archiveState: 'archived', archivedAt: '2026-12-25T10:00:00+08:00', archiveReason: 'manual' }) } : {}) } } };
      }
      if (request.method === 'POST' && request.path === '/v1/tenders/T1/claim') { claimPosts += 1; return { status: 200, headers: {}, data: {} }; }
      if (request.method === 'POST' && request.path === '/v1/tenders/T1/analyses') { analysisPosts += 1; return { status: 200, headers: {}, data: {} }; }
      return undefined;
    };
    renderSurface(fixture);
    await openAnnotationTab();
    fireEvent.click(await screen.findByTestId('annotation-edit-A1'));
    fireEvent.change(await screen.findByRole('textbox', { name: '编辑团队批注' }), { target: { value: '归档冲突' } });
    fireEvent.click(screen.getByTestId('annotation-edit-save'));
    await screen.findByTestId('radar-conflict-card');
    expect(screen.getAllByTestId('radar-conflict-card')).toHaveLength(1);
    expect(screen.queryByTestId('annotation-decision-card')).toBeNull();
    expect(screen.getByTestId('radar-conflict-card').textContent).toContain('这条商机已归档');
    // Local read-only matrix is active because selected archiveState switched to archived (with and without current).
    fireEvent.click(screen.getByTestId('claim-toggle'));
    expect(claimPosts).toBe(0);
    expect(screen.getByTestId('radar-conflict-card').textContent).toContain('这条商机已归档');
    fireEvent.click(screen.getByTestId('generate-detail'));
    expect(analysisPosts).toBe(0);
    expect(screen.getByTestId('radar-conflict-card').textContent).toContain('这条商机已归档');
    expect(fixture.transport.requests.filter((request) => request.method === 'PATCH')).toHaveLength(1);
  });

  it.each([
    { label: '409 REVISION_CONFLICT with current', status: 409, error: { code: 'REVISION_CONFLICT', message: 'stale', current: conflictCurrent({ revision: 8 }) } },
    { label: '428 PRECONDITION_REQUIRED without current', status: 428, error: { code: 'PRECONDITION_REQUIRED', message: 'need refresh' } },
  ])('B18 auto detail 404 broadcast + $label converges on one offline card, no conflict copy/refresh, no replay', async ({ status, error }) => {
    const fixture = createUiFixture();
    fixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        return { status: 200, headers: {}, data: { items: [ann('A1', { canEdit: true, body: '原文' })], page: { hasMore: false } } };
      }
      if (request.method === 'PATCH' && request.path === '/v1/annotations/A1') {
        // Main process already tombstoned + broadcast deleted without current after auto detail GET 404.
        fixture.emit('radar-cache-changed', {
          type: 'radar-cache-changed', reason: 'tender-removed', tenderId: 'T1', deleted: true, code: 'NOT_FOUND',
        });
        return { status, headers: {}, data: { error } };
      }
      return undefined;
    };
    renderSurface(fixture);
    await openAnnotationTab();
    fireEvent.click(await screen.findByTestId('annotation-edit-A1'));
    fireEvent.change(await screen.findByRole('textbox', { name: '编辑团队批注' }), { target: { value: '冲突后404' } });
    fireEvent.click(screen.getByTestId('annotation-edit-save'));
    await screen.findByTestId('radar-conflict-card');
    await waitFor(() => expect(screen.getAllByTestId('radar-conflict-card')).toHaveLength(1));
    const card = screen.getByTestId('radar-conflict-card');
    expect(card.textContent).toContain('内容已下线');
    expect(card.textContent).toContain('已导入的标书项目仍可在本机打开');
    expect(card.textContent).not.toContain('这条商机已被其他人更新');
    expect(card.textContent).not.toContain('需要先刷新');
    expect(screen.queryByTestId('conflict-refresh')).toBeNull();
    expect(screen.queryByText('原文')).toBeNull();
    expect(screen.queryByTestId('annotation-team-zone')).toBeNull();
    expect(fixture.transport.requests.filter((request) => request.method === 'PATCH')).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fixture.transport.requests.filter((request) => request.method === 'PATCH')).toHaveLength(1);
  });

  it('B13 TENDER_DELETED: single global card includes imported-project hint, removes selected/detail, no replay', async () => {
    const fixture = createUiFixture();
    fixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        return { status: 200, headers: {}, data: { items: [ann('A1', { canEdit: true, body: '原文' })], page: { hasMore: false } } };
      }
      if (request.method === 'PATCH' && request.path === '/v1/annotations/A1') {
        fixture.emit('radar-cache-changed', {
          type: 'radar-cache-changed', reason: 'conflict-current', code: 'TENDER_DELETED', tenderId: 'T1', deleted: true,
          current: conflictCurrent({ revision: 10, deletedAt: '2026-12-25T12:00:00+08:00' }),
        });
        return { status: 409, headers: {}, data: { error: { code: 'TENDER_DELETED', message: '已删除', current: conflictCurrent({ revision: 10, deletedAt: '2026-12-25T12:00:00+08:00' }) } } };
      }
      return undefined;
    };
    renderSurface(fixture);
    await openAnnotationTab();
    fireEvent.click(await screen.findByTestId('annotation-edit-A1'));
    fireEvent.change(await screen.findByRole('textbox', { name: '编辑团队批注' }), { target: { value: '删除冲突' } });
    fireEvent.click(screen.getByTestId('annotation-edit-save'));
    await screen.findByTestId('radar-conflict-card');
    expect(screen.getAllByTestId('radar-conflict-card')).toHaveLength(1);
    expect(screen.queryByTestId('annotation-decision-card')).toBeNull();
    const card = screen.getByTestId('radar-conflict-card');
    expect(card.textContent).toContain('内容已下线');
    expect(card.textContent).toContain('已导入的标书项目仍可在本机打开');
    expect(screen.queryByText('原文')).toBeNull();
    expect(screen.queryByTestId('annotation-team-zone')).toBeNull();
    expect(fixture.transport.requests.filter((request) => request.method === 'PATCH')).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fixture.transport.requests.filter((request) => request.method === 'PATCH')).toHaveLength(1);
  });
});

describe('P1-4 R2 review — B12 migration retry-skipped edited body', () => {
  it('B12 migration import: retry-skipped failure then edited local note uses a new key and new body', async () => {
    const oldStore = {
      manual: [], shared: [],
      overlays: { T1: [{ id: 'mig-1', tenderId: 'T1', text: '迁移跳过原正文', createdAt: '2026-12-24T10:00:00Z', basedOn: 0 }] },
      isolatedSessions: [], annotationDrafts: {},
      privacy: { privateModelAllowed: false, personalContextAllowed: false }, privacyRevision: 0, privacyState: 'active',
    };
    const fixture = createUiFixture({ oldStore });
    let calls = 0;
    fixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        return { status: 200, headers: {}, data: { items: [], page: { hasMore: false } } };
      }
      if (request.method === 'POST' && request.path === '/v1/annotations/import') {
        calls += 1;
        const items = (request.json as { items: Array<{ sourceLocalId: string }> }).items;
        if (calls === 1) {
          return { status: 200, headers: {}, data: { imported: 0, importedItems: [], skipped: [{ sourceLocalId: 'mig-1', tenderId: 'T1', reason: 'tender_not_visible' }], tenderRevisions: [], revision: 5 } };
        }
        if (calls === 2) {
          return { status: 503, headers: {}, data: { error: { code: 'SERVICE_UNAVAILABLE', message: '平台服务出错' } } };
        }
        return { status: 200, headers: {}, data: { imported: items.length, importedItems: items.map((entry) => ({ sourceLocalId: entry.sourceLocalId, tenderId: 'T1', id: 'ann-mig-edited' })), skipped: [], tenderRevisions: [{ tenderId: 'T1', revision: 6 }], revision: 6 } };
      }
      return undefined;
    };
    renderSurface(fixture);
    await screen.findByTestId('migration-modal');
    fireEvent.click(screen.getByTestId('migration-modal-confirm'));
    await screen.findByTestId('migration-import-modal');
    fireEvent.click(screen.getByTestId('migration-import-modal-confirm'));
    await screen.findByTestId('migration-import-result-card');
    fireEvent.click(screen.getByTestId('migration-import-retry-skipped'));
    await screen.findByTestId('migration-import-error');
    // Edit the copied local note through the detail tab behind the modal.
    fireEvent.click(await screen.findByText('团队测试商机'));
    fireEvent.click(await screen.findByRole('tab', { name: /批注/ }));
    fireEvent.click(await screen.findByLabelText('编辑本机批注'));
    fireEvent.change(screen.getByRole('textbox', { name: '我的补充' }), { target: { value: '迁移跳过改后正文' } });
    fireEvent.click(screen.getByRole('button', { name: '更新' }));
    await waitFor(() => expect((screen.getByRole('textbox', { name: '我的补充' }) as HTMLTextAreaElement).value).toBe(''));
    fireEvent.click(screen.getByTestId('migration-import-error-retry'));
    await screen.findByTestId('migration-import-result-card');
    const posts = fixture.transport.requests.filter((request) => request.method === 'POST' && request.path === '/v1/annotations/import');
    expect(posts).toHaveLength(3);
    expect(posts[2]!.idempotencyKey).not.toBe(posts[1]!.idempotencyKey);
    expect((posts[2]!.json as { items: Array<{ sourceLocalId: string; body: string }> }).items).toEqual([
      { tenderId: 'T1', sourceLocalId: 'mig-1', body: '迁移跳过改后正文', createdAt: '2026-12-24T10:00:00Z' },
    ]);
  });
});

describe('P1-7 closeout — read-403 keeps local notes, closable shared feedback, publisher name', () => {
  function props(fixture: ReturnType<typeof createUiFixture>, extra: Partial<RadarAnnotationsProps> = {}): RadarAnnotationsProps {
    return {
      item: { ...TENDER, revision: 5 }, notes: [], allNotes: {}, manualTenderIds: [], draft: undefined,
      capabilities: readyCapabilities(),
      client: new RadarApi({}, fixture.transport as TenderRadarTransport).client,
      store: fixture.store,
      onDraftChange: vi.fn(), onNotesChange: vi.fn(), onTenderPatch: vi.fn(),
      ...extra,
    };
  }

  it('standalone fallback (NO onReadForbidden prop): read GET 403 shows forbidden card + keeps local notes usable', async () => {
    const fixture = createUiFixture();
    fixture.transport.handler = (request) => request.method === 'GET' && request.path === '/v1/tenders/T1/annotations'
      ? { status: 403, headers: {}, data: { error: { code: 'FORBIDDEN', message: '无权读取' } } }
      : undefined;
    const note = { id: 'n-local', tenderId: 'T1', text: '本机可用批注', createdAt: '2026-12-24T00:00:00Z', basedOn: 0 };
    render(<RadarAnnotations {...props(fixture, { notes: [note], allNotes: { T1: [note] } })} />);
    await screen.findByTestId('annotation-forbidden');
    expect(screen.queryByTestId('annotation-team-zone')).toBeNull();
    expect(screen.queryByTestId('annotation-composer')).toBeNull();
    expect(screen.queryByTestId('annotation-import-open')).toBeNull();
    const local = screen.getByTestId('annotation-local-zone');
    expect(local.textContent).toContain('本机可用批注');
    fireEvent.click(screen.getByTestId('annotation-forbidden-close'));
    await waitFor(() => expect(screen.queryByTestId('annotation-forbidden')).toBeNull());
    expect(screen.getByTestId('annotation-local-zone').textContent).toContain('本机可用批注');
  });

  it('production wiring (onReadForbidden provided): read GET 403 delegates to parent account-level revoke and never renders the standalone local-zone fallback', async () => {
    const fixture = createUiFixture();
    fixture.transport.handler = (request) => request.method === 'GET' && request.path === '/v1/tenders/T1/annotations'
      ? { status: 403, headers: {}, data: { error: { code: 'ACCESS_DISABLED', message: '未开放客户端接入' } } }
      : undefined;
    const onReadForbidden = vi.fn();
    const note = { id: 'n-local', tenderId: 'T1', text: '本机可用批注', createdAt: '2026-12-24T00:00:00Z', basedOn: 0 };
    render(<RadarAnnotations {...props(fixture, { notes: [note], allNotes: { T1: [note] }, onReadForbidden })} />);
    await waitFor(() => expect(onReadForbidden).toHaveBeenCalledWith('ACCESS_DISABLED'));
    // Standalone local-zone fallback is NOT used in production wiring; the parent surface handles
    // the account-level forbidden panel (covered by radar-p1-2-read-path-archive B6 surface test).
    expect(screen.queryByTestId('annotation-forbidden')).toBeNull();
  });

  it('list failure and draft validation use closable shared DecisionCard (not inline state-banner/error-text)', async () => {
    const fixture = createUiFixture();
    fixture.transport.handler = (request) => request.method === 'GET' && request.path === '/v1/tenders/T1/annotations'
      ? { status: 503, headers: {}, data: { error: { code: 'SERVICE_UNAVAILABLE', message: '平台服务出错' } } }
      : undefined;
    render(<RadarAnnotations {...props(fixture)} />);
    const listError = await screen.findByTestId('annotation-list-error');
    expect(listError.className).toContain('bw-decision-card');
    expect(within(listError).getByTestId('annotation-list-retry')).toBeTruthy();
    fireEvent.click(within(listError).getByTestId('annotation-list-error-close'));
    await waitFor(() => expect(screen.queryByTestId('annotation-list-error')).toBeNull());
    cleanup();

    const draftFixture = createUiFixture();
    draftFixture.transport.handler = (request) => request.method === 'GET' && request.path === '/v1/tenders/T1/annotations'
      ? { status: 200, headers: {}, data: { items: [], page: { hasMore: false } } }
      : undefined;
    render(<RadarAnnotations {...props(draftFixture)} />);
    const composer = await screen.findByLabelText('团队批注');
    fireEvent.change(composer, { target: { value: '联系人电话 13800138000' } });
    const draftError = await screen.findByTestId('annotation-draft-error', {}, { timeout: 2000 });
    expect(draftError.className).toContain('bw-decision-card');
    expect(draftError.textContent).toContain('联系人');
    fireEvent.click(within(draftError).getByTestId('annotation-draft-error-close'));
    await waitFor(() => expect(screen.queryByTestId('annotation-draft-error')).toBeNull());
  }, 15_000);

  it('publish confirmation shows the current platform display name instead of a hardcoded label', async () => {
    const fixture = createUiFixture();
    fixture.transport.handler = (request) => request.method === 'GET' && request.path === '/v1/tenders/T1/annotations'
      ? { status: 200, headers: {}, data: { items: [], page: { hasMore: false } } }
      : undefined;
    render(<RadarAnnotations {...props(fixture, { currentUserName: '李工' })} />);
    const composer = await screen.findByLabelText('团队批注');
    fireEvent.change(composer, { target: { value: '发布一条批注' } });
    fireEvent.click(screen.getByTestId('annotation-publish'));
    const modal = await screen.findByTestId('annotation-publish-modal');
    expect(modal.textContent).toContain('李工');
    expect(modal.textContent).not.toContain('当前登录账号');
  });
});

describe('P1-7 R3 review — StrictMode mount guard and true unmount guards', () => {
  function props(fixture: ReturnType<typeof createUiFixture>, extra: Partial<RadarAnnotationsProps> = {}): RadarAnnotationsProps {
    return {
      item: { ...TENDER, revision: 5 }, notes: [], allNotes: {}, manualTenderIds: [], draft: undefined,
      capabilities: readyCapabilities(),
      client: new RadarApi({}, fixture.transport as TenderRadarTransport).client,
      store: fixture.store,
      onDraftChange: vi.fn(), onNotesChange: vi.fn(), onTenderPatch: vi.fn(),
      ...extra,
    };
  }

  it('StrictMode effect cleanup/remount still executes fetch, draft save, write and import with rendered results', async () => {
    const fixture = createUiFixture();
    const localNote = { id: 'n-strict', tenderId: 'T1', text: '严格模式本机批注', createdAt: '2026-12-24T10:00:00Z', basedOn: 0 };
    fixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        return { status: 200, headers: {}, data: { items: [ann('A1', { body: '正文 A1' })], page: { hasMore: false } } };
      }
      if (request.method === 'POST' && request.path === '/v1/tenders/T1/annotations') {
        return {
          status: 201, headers: {},
          data: { ...ann('A-strict', { body: '严格模式发布' }), revision: 6, contentVersion: 1, attachmentsVersion: 1, archiveState: 'active', archivedAt: null, archiveReason: null },
        };
      }
      if (request.method === 'POST' && request.path === '/v1/annotations/import') {
        return {
          status: 200, headers: {},
          data: {
            imported: 1,
            importedItems: [{ sourceLocalId: 'n-strict', tenderId: 'T1', id: 'ann_strict_import' }],
            skipped: [],
            tenderRevisions: [{ tenderId: 'T1', revision: 7 }],
            revision: 7,
          },
        };
      }
      return undefined;
    };
    const onDraftChange = vi.fn();
    const onNotesChange = vi.fn();
    const onTenderPatch = vi.fn();
    render(<StrictMode><RadarAnnotations {...props(fixture, {
      notes: [localNote], allNotes: { T1: [localNote] }, onDraftChange, onNotesChange, onTenderPatch,
    })} /></StrictMode>);

    // Fetch: StrictMode's fake cleanup must not leave mountedRef=false and drop the GET response.
    expect(await screen.findByText('正文 A1')).toBeTruthy();
    await waitForCalls(fixture.transport, (request) => request.method === 'GET' && request.path === '/v1/tenders/T1/annotations', 1);
    expect(screen.getByTestId('annotation-team-zone')).toBeTruthy();

    // Draft: the debounced save callback must still run and call onDraftChange after StrictMode remount.
    const composer = await screen.findByRole('textbox', { name: '团队批注' }) as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: '严格模式草稿' } });
    await waitFor(() => {
      expect(fixture.connectorLocalAction.mock.calls.some((call) => call[1] === 'radar.annotation.draft.save')).toBe(true);
      expect(onDraftChange).toHaveBeenCalledWith('T1', expect.objectContaining({ body: '严格模式草稿' }));
    }, { timeout: 2500 });

    // Write: publish request goes out and the created annotation renders (no early return after await).
    fireEvent.click(screen.getByTestId('annotation-publish'));
    const publishDialog = await screen.findByRole('dialog', { name: '发布团队批注' });
    fireEvent.click(within(publishDialog).getByRole('button', { name: '发布给团队' }));
    await screen.findByText('批注已发布');
    expect(await screen.findByText('严格模式发布')).toBeTruthy();
    expect(fixture.transport.requests.filter((request) => request.method === 'POST' && request.path === '/v1/tenders/T1/annotations')).toHaveLength(1);
    expect(onTenderPatch).toHaveBeenCalledWith('T1', expect.objectContaining({ revision: 6 }));
    await waitFor(() => expect(onDraftChange).toHaveBeenCalledWith('T1', undefined));

    // Import: request goes out, result card renders and parent callbacks still fire after StrictMode remount.
    fireEvent.click(screen.getByTestId('annotation-import-open'));
    const importDialog = await screen.findByRole('dialog', { name: '导入本机批注到团队' });
    fireEvent.click(within(importDialog).getByRole('button', { name: '导入到团队' }));
    const resultCard = await screen.findByTestId('annotation-import-result-card');
    expect(resultCard.textContent).toContain('已导入 1 条；跳过 0 条');
    const importPosts = fixture.transport.requests.filter((request) => request.method === 'POST' && request.path === '/v1/annotations/import');
    expect(importPosts).toHaveLength(1);
    expect((importPosts[0]!.json as { items: Array<{ sourceLocalId: string }> }).items[0]!.sourceLocalId).toBe('n-strict');
    expect(onNotesChange).toHaveBeenCalled();
    const importedNotes = onNotesChange.mock.calls.at(-1)![0] as { T1?: Array<{ id: string; platformNoteId?: string }> };
    expect(importedNotes.T1?.find((note) => note.id === 'n-strict')?.platformNoteId).toBe('ann_strict_import');
  }, 20_000);

  it('true unmount: late GET 403 and late write 409 never call parent forbidden/conflict callbacks', async () => {
    const readFixture = createUiFixture();
    let resolveGet!: (value: TenderRadarTransportResponse<unknown>) => void;
    readFixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        return new Promise((resolve) => { resolveGet = resolve; });
      }
      return undefined;
    };
    const onReadForbidden = vi.fn();
    const readView = render(<RadarAnnotations {...props(readFixture, { onReadForbidden })} />);
    await waitFor(() => expect(resolveGet).toBeTruthy());
    readView.unmount();
    act(() => { resolveGet({ status: 403, headers: {}, data: { error: { code: 'FORBIDDEN', message: '无权读取' } } }); });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(onReadForbidden).not.toHaveBeenCalled();
    expect(readFixture.cacheReplaceCalls).toHaveLength(0);

    const writeFixture = createUiFixture();
    let resolveCreate!: (value: TenderRadarTransportResponse<unknown>) => void;
    writeFixture.transport.handler = (request) => {
      if (request.method === 'GET' && request.path === '/v1/tenders/T1/annotations') {
        return { status: 200, headers: {}, data: { items: [], page: { hasMore: false } } };
      }
      if (request.method === 'POST' && request.path === '/v1/tenders/T1/annotations') {
        return new Promise((resolve) => { resolveCreate = resolve; });
      }
      return undefined;
    };
    const onWriteConflict = vi.fn();
    const onTenderPatch = vi.fn();
    const writeView = render(<RadarAnnotations {...props(writeFixture, { onWriteConflict, onTenderPatch })} />);
    const composer = await screen.findByRole('textbox', { name: '团队批注' });
    fireEvent.change(composer, { target: { value: '卸载后迟到冲突' } });
    fireEvent.click(screen.getByTestId('annotation-publish'));
    const dialog = await screen.findByRole('dialog', { name: '发布团队批注' });
    fireEvent.click(within(dialog).getByRole('button', { name: '发布给团队' }));
    await waitFor(() => expect(resolveCreate).toBeTruthy());
    writeView.unmount();
    act(() => { resolveCreate({ status: 409, headers: {}, data: { error: { code: 'TENDER_ARCHIVED', message: '已归档' } } }); });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(onWriteConflict).not.toHaveBeenCalled();
    expect(onTenderPatch).not.toHaveBeenCalled();
  });
});

describe('P1-7 CAPABILITY_UNKNOWN mapping', () => {
  it('maps CAPABILITY_UNKNOWN to a readable Chinese capability-confirming error instead of INTERNAL_ERROR/English code', async () => {
    const { ConnectorTransport } = await import('../agents/tender-radar/surface/api-client.js');
    const transport = new ConnectorTransport({
      connectorRequest: vi.fn(async () => ({ ok: false as const, status: 400, error: { code: 'CAPABILITY_UNKNOWN', message: 'CAPABILITY_UNKNOWN' } })),
    } as never);
    let caught: unknown;
    try {
      await transport.request({ method: 'POST', path: '/v1/tenders/T1/annotations', json: { body: 'x', visibility: 'team' } });
    } catch (error) { caught = error; }
    expect(caught).toMatchObject({ code: 'SERVICE_UNAVAILABLE', message: '正在确认平台能力，请稍后重试' });
    expect((caught as { message: string }).message).not.toBe('CAPABILITY_UNKNOWN');
  });
});
