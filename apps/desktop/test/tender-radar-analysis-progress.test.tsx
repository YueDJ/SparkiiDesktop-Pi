import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TenderRadarError,
  TenderRadarMockTransport,
  type Analysis,
  type AnalysisProgress,
  type AnalysisSummary,
  type CreateAnalysisResult,
  type TenderRadarSseEvent,
  type TenderRadarSseOptions,
  type TenderRadarTransportRequest,
  type TenderRadarTransportResponse,
} from '../../../packages/connectors/src/tender-radar/index.js';
import TenderRadarSurface from '../agents/tender-radar/surface/index.js';
import { ApprovalInboxProvider } from '../src/trust/ApprovalInbox.js';
import { RadarApi } from '../agents/tender-radar/surface/api-client.js';
import { PersonalStore } from '../agents/tender-radar/surface/personal-store.js';
import { installMemoryStorage } from './fixtures/memory-storage.js';
import { createTenderRadarLocalActions } from '../electron/main/tender-radar-local-actions.js';
import { TenderRadarViewSnapshots } from '../electron/main/tender-radar-view-snapshot.js';
import type { AgentSurfaceProps } from '../src/surface/contract.js';

const A = 'demo-tender-001';
const B = 'demo-tender-002';
const A_TITLE = '[演示] 某园区直饮水设备采购';
const B_TITLE = '[演示] 某医院直饮水年度维保';
const C = 'demo-tender-006';
const C_TITLE = '[演示] 某中学直饮水改造（原文未收录）';

const noopActions: AgentSurfaceProps['actions'] = { newSession: vi.fn(), openSession: vi.fn(), startWorkflow: vi.fn(), review: vi.fn(), requestExport: vi.fn(), chooseDocument: vi.fn(), readDocumentBytes: vi.fn() };
const props: AgentSurfaceProps = { agent: { id: 'tender-radar', name: '招标雷达', surfaceType: 'custom' }, sessionId: null, mode: 'live', session: { entries: [], streaming: false, meta: {} }, actions: noopActions };

function memoryStore() {
  const files = new Map<string, string>();
  const sealedValues = new Map<string, string>();
  const agentData = {
    read: async (_agent: string, path: string) => files.has(path) ? { ok: true as const, content: files.get(path)! } : { ok: false as const, error: { code: 'NOT_FOUND', message: 'missing' } },
    mutate: async (_agent: string, path: string, _principal: unknown, mutate: (current: string | undefined) => string) => {
      const content = mutate(files.get(path)); files.set(path, content); return { ok: true as const, content };
    },
    seal: async (_agent: string, value: string) => { const ref = `ref-${sealedValues.size + 1}`; sealedValues.set(ref, value); return { ok: true as const, ref }; },
  };
  const sessions = { currentDesktop: (principalId: string) => ({ principalId }) };
  const localAction = createTenderRadarLocalActions({ agentData, agentDataSessions: sessions, subject: { userId: 'local-user' } } as never, new TenderRadarViewSnapshots());
  return { store: new PersonalStore({
    agentDataRead: async (_agent, path) => files.has(path) ? { ok: true, content: files.get(path)! } : { ok: false, status: 404, error: 'missing' },
    agentDataWrite: async (_agent, path, content) => { files.set(path, content); return { ok: true }; },
    agentDataSeal: async (_agent, value) => { sealedValues.set(`ref-${sealedValues.size + 1}`, value); return { ok: true, ref: `ref-${sealedValues.size}` }; },
    agentDataUnseal: async (_agent, ref) => sealedValues.has(ref) ? { ok: true, value: sealedValues.get(ref)! } : { ok: false, error: 'missing' },
    agentDataDeleteSealed: async () => ({ ok: true }),
    connectorLocalAction: async (_service, action, args) => localAction('desktop:local-user', action, args ?? {}),
  }) };
}

function mockWindow() {
  const promptSession = vi.fn(async () => ({ ok: true }));
  const abortChat = vi.fn(async () => ({ ok: true }));
  const createSession = vi.fn(async () => ({ ok: true, sessionId: `session-${createSession.mock.calls.length}` }));
  const connectorGetConfig = vi.fn(async () => ({ ok: true as const, configured: true, mode: 'live' as const }));
  const connectorLocalAction = vi.fn(async () => ({ ok: true as const, data: { revision: 1 } }));
  const listeners: Record<string, Set<(payload: unknown) => void>> = {};
  const sparkii = {
    createSession, promptSession, abortChat, isolateSession: vi.fn(async () => ({ ok: true as const })),
    connectorValidateTarget: vi.fn(async () => ({ ok: true })), connectorGetConfig,
    connectorSaveConfig: vi.fn(async () => ({ ok: true as const, configured: true, mode: 'live' as const })),
    openAgentWithContext: vi.fn(async () => ({ ok: true, sessionId: 'bid-session' })),
    openAgentSession: vi.fn(async () => ({ ok: true as const })),
    bidImportTender: vi.fn(async () => ({ ok: true, sessionId: 'bid-session', projectId: 'bid-1', workspacePath: 'C:/ws/bid', importedMaterials: 0, reused: false })),
    bidImportLookup: vi.fn(async () => null), bidImportLookupBatch: vi.fn(async () => ({})), connectorLocalAction,
    openChatSession: vi.fn(async () => ({ entries: [] })), on: vi.fn((channel: string, listener: (payload: unknown) => void) => {
      (listeners[channel] ??= new Set()).add(listener);
      return () => { listeners[channel]?.delete(listener); };
    }), completeText: vi.fn(),
    getChatState: vi.fn(async () => ({ streaming: false, steering: [], followUp: [], contextUsage: null })),
    getChatSession: vi.fn(async () => ({ workspacePath: 'C:/ws/radar', workspaceKind: 'auto' as const })),
    getSettings: vi.fn(async () => ({ chatDetailLevel: 'standard' })),
    getModelOptions: vi.fn(async () => ({ defaultModel: 'deepseek-v4-flash', models: ['deepseek-v4-flash'], provider: 'deepseek', supportsImages: {}, compatibleModels: [] })),
    listThinkingLevels: vi.fn(async () => ['low', 'medium']), listAgentSkills: vi.fn(async () => ({ skills: [] })),
    setChatModel: vi.fn(async () => ({ ok: true })), setChatThinkingLevel: vi.fn(async () => ({ ok: true })), setChatTitle: vi.fn(async () => ({ ok: true })),
    queueMutate: vi.fn(async () => ({ ok: true, steering: [], followUp: [] })),
    allocateAutoWorkspace: vi.fn(async () => ({ workspacePath: 'C:/ws/radar' })), getPathForFile: vi.fn(() => 'C:/tmp/file'),
    agentDataRead: vi.fn(async () => ({ ok: false as const, error: 'missing' })), agentDataWrite: vi.fn(async () => ({ ok: true as const })),
    openAttachmentFile: vi.fn(async () => ({ ok: true as const, path: 'C:/tmp/x' })),
    listPendingApprovals: vi.fn(async () => []), decideApproval: vi.fn(async () => ({ ok: true as const, status: 'approved' as const })),
  };
  (window as unknown as { sparkii: unknown }).sparkii = sparkii;
  return sparkii;
}

function progressOf(analysisId: string, tenderId: string, overrides: Partial<AnalysisProgress> = {}): AnalysisProgress {
  return {
    analysisId, tenderId, status: 'running', stage: 'generating_report', progress: 45,
    updatedAt: '2026-12-16T00:00:10Z', ...overrides,
  };
}

function reportOf(analysisId: string, tenderId: string, overrides: Partial<Analysis> = {}): Analysis {
  return {
    analysisId, tenderId, tenderVersion: 1, type: 'team', status: 'succeeded', version: 1, visibility: 'team',
    summary: '团队详评摘要', sections: [{ number: 1, title: '新报告节', markdown: '报告正文', citations: [] }], citations: [],
    rubricVersion: 'r', modelVersion: 'm', triggeredBy: 'u', createdAt: '2026-12-16T00:00:00Z', completedAt: '2026-12-16T00:00:20Z',
    ...overrides,
  };
}

type SubscribeFn = (analysisId: string, options?: TenderRadarSseOptions) => AsyncIterable<TenderRadarSseEvent<AnalysisProgress>>;

function holdStream(initial: AnalysisProgress[] = []): SubscribeFn {
  return (_analysisId, options) => (async function* () {
    for (const data of initial) {
      if (options?.signal?.aborted) return;
      yield { id: `evt-${Math.random().toString(36).slice(2)}`, data };
    }
    await new Promise<void>((resolve) => {
      const signal = options?.signal;
      if (!signal || signal.aborted) { resolve(); return; }
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
  })();
}

interface QueueStream<T> { push(value: T): void; iterable(signal?: AbortSignal): AsyncIterable<T> }

function queueStream<T>(): QueueStream<T> {
  const items: T[] = [];
  let wake: (() => void) | undefined;
  return {
    push(value: T) { items.push(value); wake?.(); wake = undefined; },
    async *iterable(signal?: AbortSignal) {
      while (!signal?.aborted) {
        if (items.length) { yield items.shift()!; continue; }
        await new Promise<void>((resolve) => {
          wake = resolve;
          if (signal?.aborted) { resolve(); return; }
          signal?.addEventListener('abort', () => { wake = undefined; resolve(); }, { once: true });
        });
      }
    },
  };
}

class ProgressTransport extends TenderRadarMockTransport {
  summaries = new Map<string, AnalysisSummary>();
  detailOverrides = new Map<string, Record<string, unknown>>();
  detailGates = new Map<string, Promise<void>>();
  statuses = new Map<string, AnalysisProgress>();
  reports = new Map<string, Analysis>();
  statusCalls: string[] = [];
  analysisCalls: string[] = [];
  subscribeCalls: string[] = [];
  subscribeSignals: AbortSignal[] = [];
  creates: Array<{ tenderId: string; body: Record<string, unknown> | undefined }> = [];
  cancelCalls: string[] = [];
  subscribeFn: SubscribeFn = holdStream();
  statusFn?: (analysisId: string) => Promise<AnalysisProgress>;
  createFn?: (tenderId: string, body: Record<string, unknown> | undefined) => CreateAnalysisResult | Promise<CreateAnalysisResult>;
  cancelFn?: (analysisId: string) => AnalysisProgress;
  setAnalysis(tenderId: string, summary: AnalysisSummary, status?: AnalysisProgress, report?: Analysis) {
    this.summaries.set(tenderId, summary);
    if (status) this.statuses.set(summary.analysisId, status);
    if (report) this.reports.set(summary.analysisId, report);
  }

  override async request<T>(request: TenderRadarTransportRequest): Promise<TenderRadarTransportResponse<T>> {
    const path = request.path ?? '';
    const method = request.method ?? 'GET';
    const json = () => ({ status: 200, headers: { 'content-type': 'application/json' }, data: undefined as unknown as T });
    if (method === 'GET' && path === '/v1/tenders') {
      const base = await super.request<{ items: Array<Record<string, unknown>>; page?: unknown }>(request);
      const items = base.data.items.map((item) => {
        const summary = this.summaries.get(String(item.id));
        return summary ? { ...item, analysisSummary: summary, hasDetail: this.reports.has(summary.analysisId) || Boolean(item.hasDetail) } : item;
      });
      return { ...base, data: { ...base.data, items } as unknown as T };
    }
    const tenderMatch = /^\/v1\/tenders\/([^/]+)$/.exec(path);
    if (method === 'GET' && tenderMatch) {
      const id = decodeURIComponent(tenderMatch[1]!);
      const base = await super.request<Record<string, unknown>>(request);
      const gate = this.detailGates.get(id);
      if (gate) await gate;
      const override = this.detailOverrides.get(id);
      let data: Record<string, unknown> = { ...base.data, ...(override ?? {}) };
      if (override && override.analysisSummary === null) delete data.analysisSummary;
      const summary = this.summaries.get(id);
      if (summary && (!override || override.analysisSummary !== null)) {
        data = { ...data, analysisSummary: summary, hasDetail: this.reports.has(summary.analysisId) || Boolean(data.hasDetail) };
      }
      return { ...base, data: data as unknown as T };
    }
    const statusMatch = /^\/v1\/analyses\/([^/]+)\/status$/.exec(path);
    if (statusMatch) {
      const analysisId = decodeURIComponent(statusMatch[1]!);
      this.statusCalls.push(analysisId);
      try {
        const data = this.statusFn ? await this.statusFn(analysisId) : this.statuses.get(analysisId);
        if (!data) return { status: 404, headers: {}, data: { code: 'NOT_FOUND', message: 'missing analysis' } as unknown as T };
        return { ...json(), data: data as unknown as T };
      } catch (error) {
        return { status: 503, headers: {}, data: { code: 'SERVICE_UNAVAILABLE', message: error instanceof Error ? error.message : 'status unavailable' } as unknown as T };
      }
    }
    const analysisMatch = /^\/v1\/analyses\/([^/]+)$/.exec(path);
    if (method === 'GET' && analysisMatch) {
      const analysisId = decodeURIComponent(analysisMatch[1]!);
      this.analysisCalls.push(analysisId);
      const data = this.reports.get(analysisId);
      if (!data) return { status: 404, headers: {}, data: { code: 'NOT_FOUND', message: 'missing report' } as unknown as T };
      return { ...json(), data: data as unknown as T };
    }
    const createMatch = /^\/v1\/tenders\/([^/]+)\/analyses$/.exec(path);
    if (method === 'POST' && createMatch) {
      const tenderId = decodeURIComponent(createMatch[1]!);
      const body = request.json as Record<string, unknown> | undefined;
      this.creates.push({ tenderId, body });
      const summary = this.summaries.get(tenderId);
      const result = this.createFn
        ? await this.createFn(tenderId, body)
        : { analysisId: summary?.analysisId ?? `A-${tenderId}`, tenderId, tenderVersion: 1, status: 'queued', cached: false, visibility: 'team' as const };
      return { ...json(), data: result as unknown as T };
    }
    const cancelMatch = /^\/v1\/analyses\/([^/]+)\/cancel$/.exec(path);
    if (method === 'POST' && cancelMatch) {
      const analysisId = decodeURIComponent(cancelMatch[1]!);
      this.cancelCalls.push(analysisId);
      const existing = [...this.statuses.values()].find((status) => status.analysisId === analysisId);
      const next = this.cancelFn?.(analysisId) ?? {
        ...(existing ?? progressOf(analysisId, A)),
        status: 'cancelled' as const,
        stage: 'completed' as const,
        error: { code: 'INTERNAL_ERROR', message: 'canceled' },
      };
      this.statuses.set(analysisId, next);
      return { ...json(), data: next as unknown as T };
    }
    return super.request<T>(request);
  }

  override subscribe<T>(request: TenderRadarTransportRequest, options: TenderRadarSseOptions = {}): AsyncIterable<TenderRadarSseEvent<T>> {
    const match = /^\/v1\/analyses\/([^/]+)\/events$/.exec(request.path ?? '');
    if (!match) return super.subscribe<T>(request, options);
    const analysisId = decodeURIComponent(match[1]!);
    this.subscribeCalls.push(analysisId);
    if (options.signal) this.subscribeSignals.push(options.signal);
    return this.subscribeFn(analysisId, options) as AsyncIterable<TenderRadarSseEvent<T>>;
  }
}

function renderRecovery(transport: ProgressTransport, options: { strict?: boolean } = {}) {
  const sparkii = mockWindow();
  const { store } = memoryStore();
  const radar = new RadarApi({}, transport);
  const ui = <ApprovalInboxProvider api={sparkii as never}>
    <TenderRadarSurface
      {...props}
      radarApi={radar}
      personalStore={store}
      analysisOptions={{ stallMs: 60_000, reconnectBaseMs: 60_000, reconnectMaxMs: 60_000, hydrateRetryBaseMs: 60_000, hydrateRetryMaxMs: 60_000, pollIntervalMs: 60_000, pollMaxIntervalMs: 60_000 }}
    />
  </ApprovalInboxProvider>;
  const view = render(options.strict ? <StrictMode>{ui}</StrictMode> : ui);
  if (!options.strict) fireEvent.click(screen.getByRole('button', { name: '打开聊天' }));
  return { ...view, sparkii, radar, transport };
}

async function openTender(title: string) {
  fireEvent.click(await screen.findByText(title));
  await screen.findByRole('heading', { name: title });
}

beforeEach(() => { installMemoryStorage(); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('analysis progress recovery across navigation and reopen', () => {
  it('switch tender and back shows the last real progress immediately without 0%/queue or extra subscription/POST', async () => {
    const transport = new ProgressTransport();
    transport.setAnalysis(A, { analysisId: 'A1', type: 'team', version: 1, status: 'running', createdAt: '2026-12-16T00:00:00Z' }, progressOf('A1', A, { progress: 45 }));
    transport.subscribeFn = holdStream([progressOf('A1', A, { progress: 45 })]);
    const { unmount } = renderRecovery(transport);
    await openTender(A_TITLE);
    await screen.findByText('45%');
    expect(transport.subscribeCalls).toEqual(['A1']);
    expect(transport.subscribeSignals[0]?.aborted).toBe(false);

    // Switch to B, then back to A.
    fireEvent.click(screen.getByTitle(B_TITLE));
    await screen.findByRole('heading', { name: B_TITLE });
    fireEvent.click(screen.getByTitle(A_TITLE));
    await screen.findByRole('heading', { name: A_TITLE });
    // Immediate store value, never 0% / queued.
    expect(screen.getByText('45%')).toBeTruthy();
    expect(screen.queryByText('0%')).toBeNull();
    expect(screen.queryByText('排队中')).toBeNull();
    expect(transport.subscribeCalls).toEqual(['A1']);
    expect(transport.subscribeSignals[0]?.aborted).toBe(false);
    expect(transport.creates).toHaveLength(0);
    unmount();
  });

  it('list↔detail keeps progress and does not abort the subscription', async () => {
    const transport = new ProgressTransport();
    transport.setAnalysis(A, { analysisId: 'A1', type: 'team', version: 1, status: 'running', createdAt: '2026-12-16T00:00:00Z' }, progressOf('A1', A, { progress: 45 }));
    transport.subscribeFn = holdStream([progressOf('A1', A, { progress: 45 })]);
    renderRecovery(transport);
    await openTender(A_TITLE);
    await screen.findByText('45%');
    fireEvent.click(screen.getByRole('button', { name: '返回列表' }));
    await screen.findByText(A_TITLE);
    expect(transport.subscribeSignals[0]?.aborted).toBe(false);
    fireEvent.click(screen.getByText(A_TITLE));
    await screen.findByRole('heading', { name: A_TITLE });
    expect(screen.getByText('45%')).toBeTruthy();
    expect(transport.subscribeCalls).toEqual(['A1']);
    expect(transport.creates).toHaveLength(0);
  });

  it('re-entering / refreshing reconciles a higher /status value without flashing 0%', async () => {
    const transport = new ProgressTransport();
    transport.setAnalysis(A, { analysisId: 'A1', type: 'team', version: 1, status: 'running', createdAt: '2026-12-16T00:00:00Z' }, progressOf('A1', A, { progress: 45 }));
    transport.subscribeFn = holdStream([progressOf('A1', A, { progress: 45 })]);
    renderRecovery(transport);
    await openTender(A_TITLE);
    await screen.findByText('45%');
    // Server advances while we are away; returning triggers /status reconcile.
    transport.statuses.set('A1', progressOf('A1', A, { progress: 72 }));
    fireEvent.click(screen.getByTitle(B_TITLE));
    await screen.findByRole('heading', { name: B_TITLE });
    fireEvent.click(screen.getByTitle(A_TITLE));
    await screen.findByText('72%');
    expect(screen.queryByText('0%')).toBeNull();
    expect(screen.queryByText('排队中')).toBeNull();
  });

  it('new surface instance without a store shows hydrating copy (never 0%) until /status lands, then streams to the report', async () => {
    const transport = new ProgressTransport();
    transport.setAnalysis(A, { analysisId: 'A1', type: 'team', version: 1, status: 'running', createdAt: '2026-12-16T00:00:00Z' }, progressOf('A1', A, { progress: 45 }), reportOf('A1', A));
    let releaseStatus: ((value: AnalysisProgress) => void) | undefined;
    transport.statusFn = () => new Promise<AnalysisProgress>((resolve) => { releaseStatus = resolve; });
    const stream = queueStream<TenderRadarSseEvent<AnalysisProgress>>();
    transport.subscribeFn = (_id, options) => stream.iterable(options?.signal);
    renderRecovery(transport);
    await openTender(A_TITLE);
    await screen.findByText('正在同步分析进度…');
    expect(document.querySelector('.progress-bar')).toBeNull();
    expect(screen.queryByText('0%')).toBeNull();
    expect((screen.getByTestId('generate-detail') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { releaseStatus?.(progressOf('A1', A, { progress: 45 })); });
    await screen.findByText('45%');
    await act(async () => { stream.push({ id: '1', data: progressOf('A1', A, { progress: 85 }) }); });
    await screen.findByText('85%');
    await act(async () => { stream.push({ id: '2', data: progressOf('A1', A, { status: 'succeeded', stage: 'completed', progress: 100 }) }); });
    await screen.findAllByText('新报告节');
    expect(transport.analysisCalls).toContain('A1');
    expect(screen.queryByText('0%')).toBeNull();
  });

  it('re-entering failed/cancelled shows the banner/reason and never an empty shell or stale report', async () => {
    const transport = new ProgressTransport();
    transport.setAnalysis(A, { analysisId: 'A1', type: 'team', version: 1, status: 'failed', createdAt: '2026-12-16T00:00:00Z' },
      progressOf('A1', A, { status: 'failed', stage: 'completed', progress: 100, error: { code: 'INTERNAL_ERROR', message: '模型超时' } }),
      reportOf('A1', A));
    transport.setAnalysis(B, { analysisId: 'B1', type: 'team', version: 1, status: 'cancelled', createdAt: '2026-12-16T00:00:00Z' },
      progressOf('B1', B, { status: 'cancelled', stage: 'completed', progress: 55, error: { code: 'INTERNAL_ERROR', message: 'canceled' } }),
      reportOf('B1', B));
    renderRecovery(transport);
    await openTender(A_TITLE);
    await screen.findByText('模型超时');
    expect(screen.queryByText('新报告节')).toBeNull();
    expect(screen.queryByTestId('team-report-empty')).toBeNull();
    expect(transport.subscribeCalls).toEqual([]);
    fireEvent.click(screen.getByTitle(B_TITLE));
    await screen.findByText('这次详评已取消，可重新生成');
    expect(screen.queryByText('canceled')).toBeNull();
    expect(screen.queryByText('新报告节')).toBeNull();
    expect(screen.queryByTestId('team-report-empty')).toBeNull();
  });

  it('hydrate /status failure shows a retryable error (not permanent hydrating) and recovers on retry', async () => {
    const transport = new ProgressTransport();
    transport.setAnalysis(A, { analysisId: 'A1', type: 'team', version: 1, status: 'running', createdAt: '2026-12-16T00:00:00Z' });
    let fail = true;
    transport.statusFn = async () => {
      if (fail) throw new Error('status offline');
      return progressOf('A1', A, { progress: 30 });
    };
    transport.subscribeFn = holdStream([progressOf('A1', A, { progress: 30 })]);
    renderRecovery(transport);
    await openTender(A_TITLE);
    await screen.findByTestId('hydrate-error', undefined, { timeout: 3000 });
    expect(screen.getByTestId('hydrate-error').textContent).toContain('读取进度失败');
    expect(screen.queryByText('0%')).toBeNull();
    fail = false;
    fireEvent.click(screen.getByTestId('hydrate-retry'));
    await screen.findByText('30%');
    expect(screen.queryByTestId('hydrate-error')).toBeNull();
  });

  it('hydrate 404 clears the entry and stale summary so regeneration can POST', async () => {
    const transport = new ProgressTransport();
    transport.setAnalysis(A, { analysisId: 'A1', type: 'team', version: 1, status: 'running', createdAt: '2026-12-16T00:00:00Z' });
    renderRecovery(transport);
    await openTender(A_TITLE);
    await screen.findByRole('alert');
    expect(screen.queryByText('正在同步分析进度…')).toBeNull();
    expect(screen.queryByTestId('analysis-hydrating')).toBeNull();
    expect(screen.queryByTestId('hydrate-error')).toBeNull();
    const generate = screen.getByTestId('generate-detail') as HTMLButtonElement;
    expect(generate.disabled).toBe(false);
    fireEvent.click(generate);
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '确认并生成' }));
    await waitFor(() => expect(transport.creates).toHaveLength(1));
    expect(transport.creates[0]?.body).toMatchObject({ type: 'team', force: true });
  });

  it('disconnect keeps the last percent with a reconnecting/polling note, reconciles and still lands terminal state', async () => {
    const transport = new ProgressTransport();
    transport.setAnalysis(A, { analysisId: 'A1', type: 'team', version: 1, status: 'running', createdAt: '2026-12-16T00:00:00Z' }, progressOf('A1', A, { progress: 45 }), reportOf('A1', A));
    let resolveRecovery!: (value: AnalysisProgress) => void;
    let statusCount = 0;
    transport.statusFn = async () => {
      statusCount += 1;
      if (statusCount === 1) return progressOf('A1', A, { progress: 45 });
      return new Promise<AnalysisProgress>((resolve) => { resolveRecovery = resolve; });
    };
    const second = queueStream<TenderRadarSseEvent<AnalysisProgress>>();
    let calls = 0;
    transport.subscribeFn = (_id, options) => {
      calls += 1;
      if (calls === 1) {
        return (async function* () {
          yield { id: '1', data: progressOf('A1', A, { progress: 45 }) };
          await new Promise((resolve) => setTimeout(resolve, 5));
          throw new Error('SSE dropped');
        })();
      }
      return second.iterable(options?.signal);
    };
    renderRecovery(transport);
    await openTender(A_TITLE);
    await screen.findByText('45%');
    await screen.findByTestId('progress-phase');
    expect(screen.getByTestId('progress-phase').textContent).toMatch(/重连中|重新获取进度/);
    expect(screen.getByText('45%')).toBeTruthy();
    expect(screen.queryByText('0%')).toBeNull();
    await act(async () => { resolveRecovery(progressOf('A1', A, { progress: 60 })); });
    await act(async () => { second.push({ id: '2', data: progressOf('A1', A, { progress: 85 }) }); });
    await screen.findByText('85%');
    await act(async () => { second.push({ id: '3', data: progressOf('A1', A, { status: 'succeeded', stage: 'completed', progress: 100 }) }); });
    await screen.findAllByText('新报告节');
  });

  it('tracks A and B concurrently; cancelling B leaves A untouched and keeps two entries', async () => {
    const transport = new ProgressTransport();
    transport.setAnalysis(A, { analysisId: 'A1', type: 'team', version: 1, status: 'running', createdAt: '2026-12-16T00:00:00Z' }, progressOf('A1', A, { progress: 30 }));
    transport.setAnalysis(B, { analysisId: 'B1', type: 'team', version: 1, status: 'running', createdAt: '2026-12-16T00:00:00Z' }, progressOf('B1', B, { progress: 10 }));
    transport.subscribeFn = (analysisId, options) => holdStream([
      analysisId === 'A1' ? progressOf('A1', A, { progress: 30 }) : progressOf('B1', B, { progress: 10 }),
    ])(analysisId, options);
    renderRecovery(transport);
    await openTender(A_TITLE);
    await screen.findByText('30%');
    fireEvent.click(screen.getByTitle(B_TITLE));
    await screen.findByRole('heading', { name: B_TITLE });
    await screen.findByText('10%');
    expect(transport.subscribeCalls).toEqual(['A1', 'B1']);
    expect(transport.subscribeSignals.every((signal) => !signal.aborted)).toBe(true);
    // Cancel B (keeps its pending/response scoped to B by id even after selection changes).
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: '取消团队详评' })).getByRole('button', { name: '确认取消' }));
    await screen.findByText('这次详评已取消，可重新生成');
    await waitFor(() => expect(transport.subscribeSignals[1]?.aborted).toBe(true));
    expect(transport.subscribeSignals[0]?.aborted).toBe(false);
    fireEvent.click(screen.getByTitle(A_TITLE));
    await screen.findByRole('heading', { name: A_TITLE });
    expect(screen.getByText('30%')).toBeTruthy();
    expect(transport.cancelCalls).toEqual(['B1']);
  });

  it('failed retry posts force=true and hydrating/active generation is reused without POST', async () => {
    const transport = new ProgressTransport();
    transport.setAnalysis(A, { analysisId: 'A1', type: 'team', version: 1, status: 'running', createdAt: '2026-12-16T00:00:00Z' }, progressOf('A1', A, { progress: 45 }));
    transport.subscribeFn = holdStream([progressOf('A1', A, { progress: 45 })]);
    renderRecovery(transport);
    await openTender(A_TITLE);
    await screen.findByText('45%');
    expect((screen.getByTestId('generate-detail') as HTMLButtonElement).disabled).toBe(true);
    expect(testIdExists('generate-detail')).toBe(true);

    // A failed job with hasDetail=false must still send force=true on explicit retry.
    transport.summaries.clear();
    transport.statuses.clear();
    transport.subscribeCalls = [];
    transport.creates = [];
    transport.reports.clear();
    // demo-tender-006 has hasDetail=false: the old force=item.hasDetail would return the failed job.
    transport.setAnalysis(C, { analysisId: 'C1', type: 'team', version: 1, status: 'failed', createdAt: '2026-12-16T00:00:00Z' },
      progressOf('C1', C, { status: 'failed', stage: 'completed', progress: 100, error: { message: '失败原因' } }));
    fireEvent.click(screen.getByTitle(C_TITLE));
    await screen.findByText('失败原因');
    const retry = screen.getByRole('button', { name: '重试' }) as HTMLButtonElement;
    expect(retry.disabled).toBe(false);
    fireEvent.click(retry);
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /确认并生成/ }));
    await waitFor(() => expect(transport.creates).toHaveLength(1));
    expect(transport.creates[0]?.body).toMatchObject({ type: 'team', force: true });
  });

  it('QUOTA_EXCEEDED creates no ghost entry and shows quota copy; hydrating never paints 0%', async () => {
    const transport = new ProgressTransport();
    const { radar } = renderRecovery(transport);
    await openTender(B_TITLE);
    await screen.findByTestId('team-report-empty');
    vi.spyOn(radar.client, 'createAnalysis').mockRejectedValueOnce(new TenderRadarError('QUOTA_EXCEEDED', 'quota exceeded', { status: 429 }));
    fireEvent.click(screen.getByTestId('generate-detail'));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '确认并生成' }));
    await waitFor(() => expect(radar.client.createAnalysis).toHaveBeenCalledTimes(1));
    await screen.findByRole('alert');
    expect(transport.creates).toHaveLength(0);
    expect(screen.queryByText('正在生成团队详评')).toBeNull();
    expect(screen.queryByText('正在同步分析进度…')).toBeNull();
    expect(screen.queryByText('0%')).toBeNull();
  });

  it('fresh detail without analysisSummary releases the stale v1 entry/report so old report cannot display/export or query old /status', async () => {
    const transport = new ProgressTransport();
    const oldReport = reportOf('A1', A, { sections: [{ number: 1, title: '旧版本报告节', markdown: '旧正文', citations: [] }] });
    transport.setAnalysis(A, { analysisId: 'A1', type: 'team', version: 1, status: 'succeeded', createdAt: '2026-12-16T00:00:00Z' },
      progressOf('A1', A, { status: 'succeeded', stage: 'completed', progress: 100 }), oldReport);
    renderRecovery(transport);
    await openTender(A_TITLE);
    await screen.findAllByText('旧版本报告节');
    // Platform bumps the tender to v2 with no analysisSummary (old job gone/removed).
    transport.summaries.delete(A);
    transport.detailOverrides.set(A, { version: 2, analysisSummary: null, hasDetail: false });
    transport.statusCalls = [];
    transport.analysisCalls = [];
    fireEvent.click(screen.getByTitle(B_TITLE));
    await screen.findByRole('heading', { name: B_TITLE });
    fireEvent.click(screen.getByTitle(A_TITLE));
    await screen.findByRole('heading', { name: A_TITLE });
    await waitFor(() => expect(screen.queryByText('旧版本报告节')).toBeNull());
    expect(screen.queryByText('旧版本报告节')).toBeNull();
    expect(transport.statusCalls).not.toContain('A1');
    expect(transport.analysisCalls).not.toContain('A1');
    expect((screen.getByTestId('export-brief') as HTMLButtonElement).disabled).toBe(true);
    expect(transport.requests.some((request) => request.path?.endsWith('/export'))).toBe(false);
    expect(await screen.findByTestId('team-report-empty')).toBeTruthy();
  });

  it('fresh detail without analysisSummary also releases a stale v1 running entry and aborts its subscription', async () => {
    const transport = new ProgressTransport();
    transport.setAnalysis(A, { analysisId: 'A1', type: 'team', version: 1, status: 'running', createdAt: '2026-12-16T00:00:00Z' }, progressOf('A1', A, { progress: 45 }));
    transport.subscribeFn = holdStream([progressOf('A1', A, { progress: 45 })]);
    renderRecovery(transport);
    await openTender(A_TITLE);
    await screen.findByText('45%');
    expect(transport.subscribeSignals[0]?.aborted).toBe(false);
    transport.summaries.delete(A);
    transport.detailOverrides.set(A, { version: 2, analysisSummary: null, hasDetail: false });
    transport.statusCalls = [];
    fireEvent.click(screen.getByTitle(B_TITLE));
    await screen.findByRole('heading', { name: B_TITLE });
    fireEvent.click(screen.getByTitle(A_TITLE));
    await screen.findByRole('heading', { name: A_TITLE });
    await waitFor(() => expect(transport.subscribeSignals[0]?.aborted).toBe(true));
    expect(transport.statusCalls).not.toContain('A1');
    expect(screen.queryByText('45%')).toBeNull();
    expect(screen.queryByText('正在同步分析进度…')).toBeNull();
    expect(await screen.findByTestId('team-report-empty')).toBeTruthy();
    expect((screen.getByTestId('generate-detail') as HTMLButtonElement).disabled).toBe(false);
  });

  it('generate() reuses an existing active entry through the direct entry path with zero POST', async () => {
    const transport = new ProgressTransport();
    let releaseDetail: (() => void) | undefined;
    transport.detailGates.set(A, new Promise<void>((resolve) => { releaseDetail = resolve; }));
    renderRecovery(transport);
    await openTender(A_TITLE);
    fireEvent.click(screen.getByTestId('generate-detail'));
    await screen.findByRole('dialog');
    // While the create-confirm modal is open, the fresh detail/status/hydrate makes the entry active.
    transport.setAnalysis(A, { analysisId: 'A1', type: 'team', version: 1, status: 'running', createdAt: '2026-12-16T00:00:00Z' }, progressOf('A1', A, { progress: 45 }));
    transport.subscribeFn = holdStream([progressOf('A1', A, { progress: 45 })]);
    await act(async () => { releaseDetail?.(); });
    await screen.findByText('45%');
    expect((screen.getByTestId('generate-detail') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /确认并生成/ }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(transport.creates).toHaveLength(0);
    expect(transport.subscribeCalls).toEqual(['A1']);
    expect(screen.getByText('45%')).toBeTruthy();
  });

  it('generate() reuses a hydrating active summary through the direct entry path with zero POST', async () => {
    const transport = new ProgressTransport();
    let releaseDetail: (() => void) | undefined;
    transport.detailGates.set(A, new Promise<void>((resolve) => { releaseDetail = resolve; }));
    renderRecovery(transport);
    await openTender(A_TITLE);
    fireEvent.click(screen.getByTestId('generate-detail'));
    await screen.findByRole('dialog');
    transport.setAnalysis(A, { analysisId: 'A1', type: 'team', version: 1, status: 'running', createdAt: '2026-12-16T00:00:00Z' });
    let resolveStatus: ((value: AnalysisProgress) => void) | undefined;
    transport.statusFn = () => new Promise<AnalysisProgress>((resolve) => { resolveStatus = resolve; });
    await act(async () => { releaseDetail?.(); });
    await screen.findByTestId('analysis-hydrating');
    expect((screen.getByTestId('generate-detail') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /确认并生成/ }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(transport.creates).toHaveLength(0);
    expect(transport.statusCalls).toContain('A1');
    await act(async () => { resolveStatus?.(progressOf('A1', A, { progress: 20 })); });
    await screen.findByText('20%');
  });

  it('regenerate aborts the old SSE subscription before issuing the new POST', async () => {
    const transport = new ProgressTransport();
    const stream = queueStream<TenderRadarSseEvent<AnalysisProgress>>();
    transport.setAnalysis(A, { analysisId: 'A1', type: 'team', version: 1, status: 'running', createdAt: '2026-12-16T00:00:00Z' }, progressOf('A1', A, { progress: 45 }), reportOf('A1', A));
    transport.subscribeFn = (_id, options) => stream.iterable(options?.signal);
    const { radar } = renderRecovery(transport);
    await openTender(A_TITLE);
    await screen.findByText('45%');
    await act(async () => { stream.push({ id: '1', data: progressOf('A1', A, { status: 'succeeded', stage: 'completed', progress: 100 }) }); });
    await screen.findAllByText('新报告节');
    expect(transport.subscribeSignals[0]?.aborted).toBe(true);
    let abortedAtPost: boolean | undefined;
    const originalCreate = radar.client.createAnalysis.bind(radar.client);
    vi.spyOn(radar.client, 'createAnalysis').mockImplementation((...args) => {
      abortedAtPost = transport.subscribeSignals[0]?.aborted;
      return originalCreate(...args);
    });
    fireEvent.click(screen.getByTestId('generate-detail'));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '确认并生成' }));
    await waitFor(() => expect(transport.creates).toHaveLength(1));
    expect(abortedAtPost).toBe(true);
    expect(transport.creates[0]?.body).toMatchObject({ force: true });
  });

  it('terminal report updates items/view snapshot analysisSummary and score', async () => {
    const transport = new ProgressTransport();
    const stream = queueStream<TenderRadarSseEvent<AnalysisProgress>>();
    const report = reportOf('A1', A, { score: { type: 'quick', total: 99, band: 'strong', confidence: 'high', dimensions: [], reasons: [], risks: [], blockers: [], rubricVersion: 'r', modelVersion: 'm' } as Analysis['score'] });
    transport.setAnalysis(A, { analysisId: 'A1', type: 'team', version: 1, status: 'running', createdAt: '2026-12-16T00:00:00Z' }, progressOf('A1', A, { progress: 85 }), report);
    transport.subscribeFn = (_id, options) => stream.iterable(options?.signal);
    const { sparkii } = renderRecovery(transport);
    await openTender(A_TITLE);
    await screen.findByText('85%');
    await act(async () => { stream.push({ id: '1', data: progressOf('A1', A, { status: 'succeeded', stage: 'completed', progress: 100 }) }); });
    await screen.findAllByText('新报告节');
    await waitFor(() => {
      const snapshots = sparkii.connectorLocalAction.mock.calls
        .filter((call) => call[1] === 'view.snapshot')
        .map((call) => (call[2] as { snapshot?: { selected?: { analysisSummary?: { status?: string }; analysisStatus?: string; score?: number } } })?.snapshot);
      const latest = snapshots.at(-1);
      expect(latest?.selected?.analysisStatus).toBe('succeeded');
      expect(latest?.selected?.score).toBe(99);
    }, { timeout: 3000 });
  });

  it('StrictMode dispose/remount keeps recovery working and leaves a live subscription', async () => {
    const transport = new ProgressTransport();
    transport.setAnalysis(A, { analysisId: 'A1', type: 'team', version: 1, status: 'running', createdAt: '2026-12-16T00:00:00Z' }, progressOf('A1', A, { progress: 45 }));
    transport.subscribeFn = holdStream([progressOf('A1', A, { progress: 45 })]);
    renderRecovery(transport, { strict: true });
    fireEvent.click(await screen.findByText(A_TITLE));
    await screen.findByText('45%');
    await waitFor(() => expect(transport.subscribeCalls.length).toBeGreaterThan(0));
    const liveSignals = transport.subscribeSignals.filter((signal) => !signal.aborted);
    expect(liveSignals).toHaveLength(1);
  });
});

function testIdExists(id: string): boolean {
  return Boolean(screen.queryByTestId(id));
}
