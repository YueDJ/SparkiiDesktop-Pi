import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Analysis, AnalysisProgress, AnalysisSummary, CreateAnalysisResult } from '@sparkii/connectors';
import {
  AnalysisTaskStore,
  analysisMatchesTarget,
  type AnalysisTaskTarget,
} from '../agents/tender-radar/surface/analysis-task-store.js';
import {
  AnalysisSubscriptionSupervisor,
  type AnalysisTaskClient,
} from '../agents/tender-radar/surface/analysis-subscription-supervisor.js';

const TENDER = 'T1';

function summary(overrides: Partial<AnalysisSummary> = {}): AnalysisSummary {
  return { analysisId: 'A1', type: 'team', version: 1, status: 'running', createdAt: '2026-12-16T00:00:00Z', ...overrides };
}

function target(overrides: Partial<AnalysisSummary> = {}): AnalysisTaskTarget {
  const s = summary(overrides);
  return { id: TENDER, analysisSummary: { analysisId: s.analysisId, version: s.version } };
}

function snap(overrides: Partial<AnalysisProgress> = {}): AnalysisProgress {
  return {
    analysisId: 'A1', tenderId: TENDER, status: 'running', stage: 'generating_report', progress: 45,
    updatedAt: '2026-12-16T00:00:10Z', ...overrides,
  };
}

function report(overrides: Partial<Analysis> = {}): Analysis {
  return {
    analysisId: 'A1', tenderId: TENDER, tenderVersion: 1, type: 'team', status: 'succeeded', version: 1,
    visibility: 'team', summary: 'report', sections: [], citations: [], rubricVersion: 'r', modelVersion: 'm',
    triggeredBy: 'u', createdAt: '2026-12-16T00:00:00Z', ...overrides,
  };
}

function created(overrides: Partial<CreateAnalysisResult> = {}): CreateAnalysisResult {
  return {
    analysisId: 'A1', tenderId: TENDER, tenderVersion: 1, status: 'queued', cached: false, visibility: 'team', ...overrides,
  };
}

function createClient(overrides: Partial<AnalysisTaskClient> & {
  statusImpl?: (analysisId: string) => Promise<AnalysisProgress>;
  analysisImpl?: (analysisId: string) => Promise<Analysis>;
  subscribeImpl?: (analysisId: string, options?: { signal?: AbortSignal }) => AsyncIterable<{ id?: string; data?: AnalysisProgress }>;
} = {}) {
  const statusImpl = overrides.statusImpl ?? (async () => snap());
  const analysisImpl = overrides.analysisImpl ?? (async () => report());
  const subscribeImpl = overrides.subscribeImpl ?? (async function* (): AsyncGenerator<{ id?: string; data?: AnalysisProgress }> {
    await new Promise<void>(() => undefined);
  });
  const client = {
    getAnalysisStatus: vi.fn((analysisId: string) => statusImpl(analysisId)),
    getAnalysis: vi.fn((analysisId: string) => analysisImpl(analysisId)),
    subscribeAnalysisEvents: vi.fn((analysisId: string, options?: { signal?: AbortSignal }) => subscribeImpl(analysisId, options)),
  } satisfies AnalysisTaskClient;
  return { client, statusImpl, analysisImpl, subscribeImpl };
}

async function* streamFrom(
  snapshots: AnalysisProgress[],
  signal?: AbortSignal,
  hold = true,
): AsyncGenerator<{ id?: string; data?: AnalysisProgress }> {
  let index = 0;
  for (const snapshot of snapshots) {
    if (signal?.aborted) return;
    yield { id: String(++index), data: snapshot };
  }
  if (!hold) return;
  await new Promise<void>((resolve) => {
    if (!signal) return;
    if (signal.aborted) { resolve(); return; }
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

function supervisorFor(client: AnalysisTaskClient, store = new AnalysisTaskStore(), timing: Record<string, number> = {}) {
  const errors: Array<{ tenderId: string; message: string }> = [];
  const notices: string[] = [];
  const supervisor = new AnalysisSubscriptionSupervisor({
    store,
    client: () => client,
    onDetailError: (tenderId, message) => errors.push({ tenderId, message }),
    onNotice: (message) => notices.push(message),
    hydrateRetryBaseMs: 10,
    hydrateRetryMaxMs: 20,
    reconnectBaseMs: 5,
    reconnectMaxMs: 10,
    pollIntervalMs: 1,
    pollMaxIntervalMs: 2,
    maxSseRecoveryAttempts: 2,
    ...timing,
  });
  store.setSupervisor(supervisor);
  return { store, supervisor, errors, notices };
}

const stores: AnalysisTaskStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.dispose();
  vi.restoreAllMocks();
});

describe('reducer/store: monotonic merge and terminal absorption', () => {
  it('keeps same-run progress monotonic across out-of-order/missing snapshots and never fabricates 0', () => {
    const store = new AnalysisTaskStore();
    stores.push(store);
    store.beginHydrate(TENDER, summary());
    expect(store.getEntry(TENDER)?.progress).toBeUndefined();

    store.mergeStatusSnapshot(TENDER, snap({ progress: 40 }), { fresh: true });
    expect(store.getEntry(TENDER)?.progress).toBe(40);
    // Out-of-order lower snapshot with the same second-level updatedAt must not regress.
    store.mergeStatusSnapshot(TENDER, snap({ progress: 25, updatedAt: '2026-12-16T00:00:10Z' }));
    expect(store.getEntry(TENDER)?.progress).toBe(40);
    // Missing progress keeps the previous value.
    store.mergeStatusSnapshot(TENDER, { ...snap(), progress: undefined } as unknown as AnalysisProgress);
    expect(store.getEntry(TENDER)?.progress).toBe(40);
    // Real server 0 is accepted only when nothing is known yet, never as a missing-field fallback.
    const other = new AnalysisTaskStore();
    stores.push(other);
    other.beginHydrate('T2', summary({ analysisId: 'A2' }));
    other.mergeStatusSnapshot('T2', snap({ analysisId: 'A2', tenderId: 'T2', status: 'queued', stage: 'queued', progress: 0 }));
    expect(other.getEntry('T2')?.progress).toBe(0);
    // Terminal merge accepts status even when progress is smaller.
    store.mergeStatusSnapshot(TENDER, snap({ status: 'failed', progress: 20, error: { code: 'INTERNAL_ERROR', message: 'boom' } }));
    expect(store.getEntry(TENDER)?.status).toBe('failed');
    expect(store.getEntry(TENDER)?.progress).toBe(40);
    expect(store.getEntry(TENDER)?.error?.message).toBe('boom');
  });

  it('absorbs late non-terminal snapshots after terminal, drops old epochs, and detects fresh new runs', () => {
    const store = new AnalysisTaskStore();
    stores.push(store);
    store.beginHydrate(TENDER, summary());
    store.mergeStatusSnapshot(TENDER, snap({ progress: 45 }), { fresh: true });
    store.mergeStatusSnapshot(TENDER, snap({ status: 'succeeded', stage: 'completed', progress: 100 }), { fresh: true });
    expect(store.getEntry(TENDER)?.status).toBe('succeeded');
    const epoch = store.getEntry(TENDER)!.runEpoch;
    // Late running/queued in the same epoch is absorbed.
    store.mergeStatusSnapshot(TENDER, snap({ progress: 50 }));
    expect(store.getEntry(TENDER)?.status).toBe('succeeded');
    // Old-epoch response is discarded.
    store.beginNewRun(TENDER, created({ status: 'queued' }), { explicitNewRun: true });
    expect(store.getEntry(TENDER)?.runEpoch).toBe(epoch + 1);
    expect(store.getEntry(TENDER)?.progress).toBeUndefined();
    const stale = store.mergeStatusSnapshot(TENDER, snap({ status: 'running', progress: 85 }), { requestEpoch: epoch });
    expect(stale.accepted).toBe(false);
    expect(store.getEntry(TENDER)?.progress).toBeUndefined();
    // A fresh authoritative /status read seeing terminal→queued/running means a server new run.
    store.mergeStatusSnapshot(TENDER, snap({ status: 'failed', progress: 100, error: { message: 'old' } }), { fresh: true });
    const before = store.getEntry(TENDER)!.runEpoch;
    const fresh = store.mergeStatusSnapshot(TENDER, snap({ status: 'queued', stage: 'queued', progress: 0 }), { fresh: true });
    expect(fresh.newRun).toBe(true);
    expect(store.getEntry(TENDER)?.runEpoch).toBe(before + 1);
    expect(store.getEntry(TENDER)?.status).toBe('queued');
    expect(store.getEntry(TENDER)?.error).toBeUndefined();
    expect(store.getEntry(TENDER)?.progress).toBe(0);
    // Non-fresh late active snapshot after terminal is ignored (not a new run).
    store.mergeStatusSnapshot(TENDER, snap({ status: 'succeeded', progress: 100 }), { fresh: true });
    const afterTerminal = store.getEntry(TENDER)!.runEpoch;
    const late = store.mergeStatusSnapshot(TENDER, snap({ status: 'running', progress: 60 }), { fresh: false });
    expect(late.accepted).toBe(false);
    expect(store.getEntry(TENDER)?.runEpoch).toBe(afterTerminal);
  });

  it('does not cross-write between tenders/analyses and drops cancelled error="canceled"', () => {
    const store = new AnalysisTaskStore();
    stores.push(store);
    store.beginHydrate(TENDER, summary());
    store.mergeStatusSnapshot(TENDER, snap({ progress: 30 }), { fresh: true });
    expect(store.mergeStatusSnapshot(TENDER, snap({ tenderId: 'OTHER', progress: 90 })).accepted).toBe(false);
    expect(store.mergeStatusSnapshot(TENDER, snap({ analysisId: 'OTHER', progress: 90 })).accepted).toBe(false);
    expect(store.getEntry(TENDER)?.progress).toBe(30);
    expect(store.getEntry('OTHER')).toBeNull();
    store.mergeStatusSnapshot(TENDER, snap({ status: 'cancelled', error: { code: 'INTERNAL_ERROR', message: 'canceled' } }));
    expect(store.getEntry(TENDER)?.status).toBe('cancelled');
    expect(store.getEntry(TENDER)?.error).toBeUndefined();
  });

  it('reuses an active create result without resetting progress and only resets on confirmed new runs', () => {
    const store = new AnalysisTaskStore();
    stores.push(store);
    store.beginHydrate(TENDER, summary());
    store.mergeStatusSnapshot(TENDER, snap({ progress: 45 }), { fresh: true });
    const epoch = store.getEntry(TENDER)!.runEpoch;
    const reused = store.beginNewRun(TENDER, created({ status: 'running' }));
    expect(reused.newRun).toBe(false);
    expect(store.getEntry(TENDER)?.progress).toBe(45);
    expect(store.getEntry(TENDER)?.runEpoch).toBe(epoch);
    // Cached terminal failed is never treated as a new run.
    store.mergeStatusSnapshot(TENDER, snap({ status: 'failed', progress: 45 }));
    const cached = store.beginNewRun(TENDER, created({ status: 'failed' }));
    expect(cached.newRun).toBe(false);
    expect(store.getEntry(TENDER)?.status).toBe('failed');
    expect(store.getEntry(TENDER)?.progress).toBe(45);
    // Explicit recreate from terminal clears progress/report and increments epoch.
    const rerun = store.beginNewRun(TENDER, created({ status: 'queued' }), { explicitNewRun: true });
    expect(rerun.newRun).toBe(true);
    expect(store.getEntry(TENDER)?.runEpoch).toBe(epoch + 1);
    expect(store.getEntry(TENDER)?.progress).toBeUndefined();
    expect(store.getEntry(TENDER)?.report).toBeNull();
  });

  it('validates report.status === succeeded and fresh-target binding before attaching, and caps report cache', () => {
    const store = new AnalysisTaskStore({ maxReportCache: 2 });
    stores.push(store);
    store.beginHydrate(TENDER, summary());
    store.mergeStatusSnapshot(TENDER, snap({ status: 'succeeded', progress: 100 }), { fresh: true });
    expect(store.attachReport(TENDER, report({ status: 'running' }), target()).ok).toBe(false);
    expect(store.attachReport(TENDER, report({ version: 999 }), target()).ok).toBe(false);
    expect(store.attachReport(TENDER, report({ analysisId: 'A-other' }), target()).ok).toBe(false);
    expect(store.getEntry(TENDER)?.report).toBeNull();
    expect(analysisMatchesTarget(report({ status: 'queued' }), target())).toBe(false);
    expect(store.attachReport(TENDER, report(), target()).ok).toBe(true);
    expect(store.getEntry(TENDER)?.report?.analysisId).toBe('A1');
    // Old epoch attach is rejected.
    expect(store.attachReport(TENDER, report(), target(), { requestEpoch: 99 }).ok).toBe(false);
    // LRU report cache keeps at most maxReportCache entries.
    for (const id of ['T2', 'T3']) {
      store.beginHydrate(id, summary({ analysisId: `A-${id}` }));
      store.mergeStatusSnapshot(id, snap({ analysisId: `A-${id}`, tenderId: id, status: 'succeeded', progress: 100 }), { fresh: true });
      expect(store.attachReport(id, report({ analysisId: `A-${id}`, tenderId: id }), { id, analysisSummary: { analysisId: `A-${id}`, version: 1 } }).ok).toBe(true);
    }
    const withReports = Object.values(store.getSnapshot().entries).filter((entry) => Boolean(entry.report));
    expect(withReports.length).toBeLessThanOrEqual(2);
  });
});

describe('supervisor: hydrate, recovery, watchdog and report handling', () => {
  it('hydrates via /status, subscribes for real progress, then attaches the matched report', async () => {
    const { client } = createClient({
      statusImpl: async () => snap({ progress: 45 }),
      subscribeImpl: (_id, options) => streamFrom([
        snap({ progress: 85 }),
        snap({ status: 'succeeded', stage: 'completed', progress: 100 }),
      ], options?.signal, false),
    });
    const { store, supervisor } = supervisorFor(client);
    stores.push(store);
    await supervisor.hydrate(TENDER, target());
    await vi.waitFor(() => expect(store.getEntry(TENDER)?.status).toBe('succeeded'));
    expect(store.getEntry(TENDER)?.progress).toBe(100);
    await vi.waitFor(() => expect(store.getEntry(TENDER)?.report).not.toBeNull());
    expect(store.getEntry(TENDER)?.report?.analysisId).toBe('A1');
    expect(supervisor.activeSubscriptions()).toBe(0);
  });

  it('keeps a retryable hydrate error on network failure, clears 404 entries, and accepts late terminal /status', async () => {
    let calls = 0;
    const failing = createClient({
      statusImpl: async () => {
        calls += 1;
        if (calls === 1) throw new Error('network down');
        return snap({ progress: 30 });
      },
    });
    const first = supervisorFor(failing.client, new AnalysisTaskStore(), { hydrateRetryBaseMs: 1000 });
    stores.push(first.store);
    await first.supervisor.hydrate(TENDER, target());
    const failedEntry = first.store.getEntry(TENDER)!;
    expect(failedEntry.phase).toBe('hydrating-error');
    expect(failedEntry.status).toBe('hydrating');
    expect(failedEntry.progress).toBeUndefined();
    expect(failedEntry.hydratingError).toContain('network down');
    expect(failedEntry.status).not.toBe('failed');
    first.supervisor.dispose();
    expect(first.supervisor.pendingTimers()).toBe(0);

    // Retry succeeds and moves to the real status.
    const retryClient = createClient({
      statusImpl: async () => {
        calls += 1;
        if (calls === 2) throw new Error('network down once');
        return snap({ progress: 30 });
      },
      subscribeImpl: (_id, options) => streamFrom([], options?.signal, true),
    });
    const retry = supervisorFor(retryClient.client);
    stores.push(retry.store);
    await retry.supervisor.hydrate(TENDER, target());
    expect(retry.store.getEntry(TENDER)?.phase).toBe('hydrating-error');
    await vi.waitFor(() => expect(retry.store.getEntry(TENDER)?.progress).toBe(30), { timeout: 1000 });
    expect(retry.store.getEntry(TENDER)?.status).toBe('running');
    expect(retry.store.getEntry(TENDER)?.hydratingError).toBeUndefined();

    // 404 clears the entry instead of staying hydrating forever.
    const gone = createClient({
      statusImpl: async () => { throw Object.assign(new Error('gone'), { code: 'NOT_FOUND', status: 404 }); },
    });
    const goneRuntime = supervisorFor(gone.client);
    stores.push(goneRuntime.store);
    await goneRuntime.supervisor.hydrate(TENDER, target());
    expect(goneRuntime.store.getEntry(TENDER)).toBeNull();
    expect(goneRuntime.errors.at(-1)?.message).toContain('gone');

    // summary says running, but /status is already failed/cancelled/succeeded: /status wins.
    const terminal = createClient({
      statusImpl: async () => snap({ status: 'succeeded', stage: 'completed', progress: 100 }),
    });
    const terminalSupervisor = supervisorFor(terminal.client);
    stores.push(terminalSupervisor.store);
    await terminalSupervisor.supervisor.hydrate(TENDER, target());
    await vi.waitFor(() => expect(terminalSupervisor.store.getEntry(TENDER)?.report).not.toBeNull());
    expect(terminal.client.subscribeAnalysisEvents).not.toHaveBeenCalled();
  });

  it('recognises a same-analysisId terminal→queued/running new run and discards in-flight old-epoch responses', async () => {
    let resolveOld: ((value: AnalysisProgress) => void) | undefined;
    let statusCalls = 0;
    const { client } = createClient({
      statusImpl: async () => {
        statusCalls += 1;
        if (statusCalls === 1) return new Promise<AnalysisProgress>((resolve) => { resolveOld = resolve; });
        return snap({ status: 'queued', stage: 'queued', progress: 0, updatedAt: '2026-12-16T00:00:10Z' });
      },
      subscribeImpl: (_id, options) => streamFrom([], options?.signal, true),
    });
    const { store, supervisor } = supervisorFor(client);
    stores.push(store);
    const pending = supervisor.hydrate(TENDER, target());
    // New run starts while the old /status request is still in flight (same-second updatedAt).
    store.beginNewRun(TENDER, created({ status: 'queued' }), { requestEpoch: 1, explicitNewRun: true });
    resolveOld?.(snap({ status: 'running', progress: 85, updatedAt: '2026-12-16T00:00:10Z' }));
    await pending;
    expect(store.getEntry(TENDER)?.runEpoch).toBe(2);
    expect(store.getEntry(TENDER)?.status).toBe('queued');
    expect(store.getEntry(TENDER)?.progress).toBeUndefined();

    // Terminal entry + fresh /status queued (same analysisId) is a new run.
    store.mergeStatusSnapshot(TENDER, snap({ status: 'succeeded', stage: 'completed', progress: 100 }), { requestEpoch: 2, fresh: true });
    expect(store.attachReport(TENDER, report(), target()).ok).toBe(true);
    const epochBefore = store.getEntry(TENDER)!.runEpoch;
    await supervisor.hydrate(TENDER, target());
    expect(store.getEntry(TENDER)?.runEpoch).toBe(epochBefore + 1);
    expect(store.getEntry(TENDER)?.status).toBe('queued');
    expect(store.getEntry(TENDER)?.report).toBeNull();
    await vi.waitFor(() => expect(client.subscribeAnalysisEvents).toHaveBeenCalled());
  });

  it('reconciles silently at the stall watchdog without failing, preserves 85%, and resubscribes on persistent silence', async () => {
    let statusCalls = 0;
    let subscribeCalls = 0;
    const signals: AbortSignal[] = [];
    const { client } = createClient({
      statusImpl: async () => {
        statusCalls += 1;
        return snap({ progress: 85 });
      },
      subscribeImpl: (_id, options) => {
        subscribeCalls += 1;
        if (options?.signal) signals.push(options.signal);
        return streamFrom([snap({ progress: 85 })], options?.signal, true);
      },
    });
    const { store, supervisor } = supervisorFor(client, new AnalysisTaskStore(), { stallMs: 25 });
    stores.push(store);
    // Start active without a hydrate request to keep the initial status count predictable.
    store.beginNewRun(TENDER, created({ status: 'running' }));
    store.beginHydrate(TENDER, summary());
    supervisor.resumeEntry(TENDER);
    await vi.waitFor(() => expect(store.getEntry(TENDER)?.progress).toBe(85));
    await vi.waitFor(() => expect(statusCalls).toBeGreaterThanOrEqual(1), { timeout: 1000 });
    await vi.waitFor(() => expect(statusCalls).toBeGreaterThanOrEqual(3), { timeout: 2000 });
    expect(store.getEntry(TENDER)?.progress).toBe(85);
    expect(store.getEntry(TENDER)?.status).toBe('running');
    // Persistent silence aborts the possibly half-open stream and resubscribes (new signal).
    await vi.waitFor(() => expect(subscribeCalls).toBeGreaterThanOrEqual(2), { timeout: 2000 });
    expect(signals[0]?.aborted).toBe(true);
    store.release(TENDER);
    await vi.waitFor(() => expect(supervisor.activeSubscriptions()).toBe(0));
    expect(supervisor.pendingTimers()).toBe(0);
  });

  it('treats watchdog /status failure as reconnectable (never failed) and keeps progress', async () => {
    let failing = false;
    let subscribeCalls = 0;
    const { client } = createClient({
      statusImpl: async () => {
        if (failing) throw new Error('offline');
        return snap({ progress: 85 });
      },
      subscribeImpl: (_id, options) => {
        subscribeCalls += 1;
        if (subscribeCalls === 1) return streamFrom([snap({ progress: 85 })], options?.signal, true);
        return (async function* () { throw new Error('SSE still down'); })();
      },
    });
    const { store, supervisor } = supervisorFor(client, new AnalysisTaskStore(), { stallMs: 20 });
    stores.push(store);
    store.beginHydrate(TENDER, summary());
    await supervisor.hydrate(TENDER, target());
    expect(store.getEntry(TENDER)?.progress).toBe(85);
    failing = true;
    await vi.waitFor(() => expect(store.getEntry(TENDER)?.phase).toMatch(/reconnecting|polling/), { timeout: 1500 });
    expect(store.getEntry(TENDER)?.progress).toBe(85);
    expect(store.getEntry(TENDER)?.status).toBe('running');
    expect(store.getEntry(TENDER)?.status).not.toBe('failed');
  });

  it('polls indefinitely past 90 attempts and never marks failed on network errors', async () => {
    let statusCalls = 0;
    const { client } = createClient({
      statusImpl: async () => {
        statusCalls += 1;
        if (statusCalls % 7 === 0) throw new Error('network blip');
        if (statusCalls > 95) return snap({ status: 'succeeded', stage: 'completed', progress: 100 });
        return snap({ progress: 30 + (statusCalls % 20) });
      },
      subscribeImpl: async function* () { throw new Error('SSE down'); },
    });
    const { store, supervisor } = supervisorFor(client, new AnalysisTaskStore(), {
      maxSseRecoveryAttempts: 1, pollIntervalMs: 1, pollMaxIntervalMs: 1,
    });
    stores.push(store);
    store.beginNewRun(TENDER, created({ status: 'running' }));
    supervisor.resumeEntry(TENDER);
    await vi.waitFor(() => expect(store.getEntry(TENDER)?.status).toBe('succeeded'), { timeout: 4000 });
    expect(statusCalls).toBeGreaterThan(90);
    await vi.waitFor(() => expect(store.getEntry(TENDER)?.report).not.toBeNull());
    expect(store.getEntry(TENDER)?.status).toBe('succeeded');
  });

  it('rejects a succeeded /status whose report is still queued or version-mismatched and retains old report on refresh failure', async () => {
    let mode: 'ok' | 'queued' | 'mismatch' | 'down' = 'ok';
    const { client } = createClient({
      statusImpl: async () => snap({ status: 'succeeded', stage: 'completed', progress: 100 }),
      analysisImpl: async () => {
        if (mode === 'queued') return report({ status: 'queued' });
        if (mode === 'mismatch') return report({ version: 99 });
        if (mode === 'down') throw new Error('report offline');
        return report();
      },
    });
    const { store, supervisor } = supervisorFor(client);
    stores.push(store);
    mode = 'queued';
    await supervisor.hydrate(TENDER, target());
    expect(store.getEntry(TENDER)?.report).toBeNull();
    expect(store.getEntry(TENDER)?.reportError).toBe('团队详评与当前商机版本不一致，请刷新后重试');
    mode = 'mismatch';
    await supervisor.hydrate(TENDER, target());
    expect(store.getEntry(TENDER)?.report).toBeNull();
    mode = 'ok';
    await supervisor.hydrate(TENDER, target());
    await vi.waitFor(() => expect(store.getEntry(TENDER)?.report).not.toBeNull());
    const firstReport = store.getEntry(TENDER)?.report;
    // Refresh failure keeps the old report and exposes a refresh error, never a 0% state.
    mode = 'down';
    await supervisor.hydrate(TENDER, target());
    expect(store.getEntry(TENDER)?.report).toBe(firstReport);
    expect(store.getEntry(TENDER)?.status).toBe('succeeded');
    expect(store.getEntry(TENDER)?.reportError).toContain('刷新失败');
    // Explicit retryHydrate re-runs /status + report fetch and clears the report error.
    mode = 'ok';
    const callsBefore = client.getAnalysis.mock.calls.length;
    supervisor.retryHydrate(TENDER);
    await vi.waitFor(() => expect(store.getEntry(TENDER)?.reportError).toBeUndefined());
    expect(client.getAnalysis.mock.calls.length).toBeGreaterThan(callsBefore);
  });

  it('resets old progress/stage/updatedAt when a fresh status discovers a new run (missing snapshot fields never leak old 85)', () => {
    const store = new AnalysisTaskStore();
    stores.push(store);
    for (const terminalStatus of ['succeeded', 'failed'] as const) {
      const tenderId = `T-${terminalStatus}`;
      const analysisId = `A-${terminalStatus}`;
      store.beginHydrate(tenderId, summary({ analysisId }));
      store.mergeStatusSnapshot(tenderId, snap({ analysisId, tenderId, status: 'running', stage: 'generating_report', progress: 85, updatedAt: '2026-12-16T00:00:20Z' }), { fresh: true });
      store.mergeStatusSnapshot(tenderId, snap({ analysisId, tenderId, status: terminalStatus, stage: 'completed', progress: 100, updatedAt: '2026-12-16T00:00:30Z' }), { fresh: true });
      expect(store.getEntry(tenderId)?.progress).toBe(100);
      const before = store.getEntry(tenderId)!;
      const freshRun = store.mergeStatusSnapshot(tenderId, {
        analysisId, tenderId, status: 'queued',
      } as unknown as AnalysisProgress, { fresh: true });
      expect(freshRun.newRun).toBe(true);
      const entry = store.getEntry(tenderId)!;
      expect(entry.runEpoch).toBe(before.runEpoch + 1);
      expect(entry.status).toBe('queued');
      expect(entry.progress).toBeUndefined();
      expect(entry.stage).toBeUndefined();
      expect(entry.updatedAt).toBeUndefined();
    }
  });

  it('applies a cancel response after same-epoch progress bumped revision (epoch-only guard)', () => {
    const store = new AnalysisTaskStore();
    stores.push(store);
    store.beginHydrate(TENDER, summary());
    store.mergeStatusSnapshot(TENDER, snap({ progress: 45 }), { fresh: true });
    const epoch = store.getEntry(TENDER)!.runEpoch;
    store.mergeStatusSnapshot(TENDER, snap({ progress: 60, updatedAt: '2026-12-16T00:00:20Z' }));
    const marker = store.getEntry(TENDER)!.revision;
    const merged = store.cancelRequested(TENDER, snap({ status: 'cancelled', stage: 'completed', progress: 60 }), { requestEpoch: epoch });
    expect(merged.accepted).toBe(true);
    expect(store.getEntry(TENDER)?.status).toBe('cancelled');
    expect(store.getEntry(TENDER)?.revision).toBeGreaterThan(marker);
    // An old-epoch cancel is still discarded.
    const stale = store.cancelRequested(TENDER, snap({ status: 'cancelled', progress: 60 }), { requestEpoch: epoch - 1 });
    expect(stale.accepted).toBe(false);
  });

  it('aborts the old SSE subscription on an explicit new run and drops its late events', async () => {
    let releaseLate: (() => void) | undefined;
    const lateGate = new Promise<void>((resolve) => { releaseLate = resolve; });
    const { client } = createClient({
      statusImpl: async () => snap({ progress: 45 }),
      subscribeImpl: (() => (async function* () {
        yield { id: '1', data: snap({ progress: 45 }) };
        await lateGate;
        yield { id: '2', data: snap({ progress: 85 }) };
      })()) as AnalysisTaskClient['subscribeAnalysisEvents'],
    });
    const order: string[] = [];
    const store = new AnalysisTaskStore({ onCommit: (_entry, _prev, reason) => { order.push(`commit:${reason}`); } });
    stores.push(store);
    const supervisor = new AnalysisSubscriptionSupervisor({
      store, client: () => client, hydrateRetryBaseMs: 10, reconnectBaseMs: 10, pollIntervalMs: 10, stallMs: 60000,
    });
    store.setSupervisor({
      resume: () => supervisor.resume(),
      abort: (tenderId) => { order.push('abort'); supervisor.abort(tenderId); },
      dispose: () => supervisor.dispose(),
    });
    store.beginNewRun(TENDER, created({ status: 'running' }));
    supervisor.resumeEntry(TENDER);
    await vi.waitFor(() => expect(store.getEntry(TENDER)?.progress).toBe(45));
    const epochBefore = store.getEntry(TENDER)!.runEpoch;
    // Simulate the explicit new run (same analysisId): abort must run before the new entry commits.
    store.beginNewRun(TENDER, created({ status: 'queued' }), { explicitNewRun: true, requestEpoch: epochBefore });
    expect(order.slice(-2)).toEqual(['abort', 'commit:new-run']);
    expect(store.getEntry(TENDER)?.status).toBe('queued');
    expect(store.getEntry(TENDER)?.progress).toBeUndefined();
    expect(store.getEntry(TENDER)?.runEpoch).toBe(epochBefore + 1);
    releaseLate?.();
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Old stream's late 85 event must not land in the new epoch.
    expect(store.getEntry(TENDER)?.progress).toBeUndefined();
    expect(store.getEntry(TENDER)?.status).toBe('queued');
    supervisor.dispose();
  });

  it('stopStream clears a pending hydrate retry timer when a terminal SSE arrives', async () => {
    let resumeStream: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { resumeStream = resolve; });
    let statusFail = false;
    const { client } = createClient({
      statusImpl: async () => {
        if (statusFail) throw new Error('status down');
        return snap({ progress: 45 });
      },
      subscribeImpl: (() => (async function* () {
        yield { id: '1', data: snap({ progress: 45 }) };
        await gate;
        yield { id: '2', data: snap({ status: 'succeeded', stage: 'completed', progress: 100 }) };
      })()) as AnalysisTaskClient['subscribeAnalysisEvents'],
    });
    const { store, supervisor } = supervisorFor(client, new AnalysisTaskStore(), { hydrateRetryBaseMs: 5000, stallMs: 60000 });
    stores.push(store);
    await supervisor.hydrate(TENDER, target());
    await vi.waitFor(() => expect(supervisor.activeSubscriptions()).toBe(1));
    statusFail = true;
    await supervisor.hydrate(TENDER, target());
    expect(store.getEntry(TENDER)?.phase).toBe('hydrating-error');
    expect(supervisor.pendingTimers()).toBeGreaterThan(0);
    resumeStream?.();
    await vi.waitFor(() => expect(store.getEntry(TENDER)?.status).toBe('succeeded'));
    await vi.waitFor(() => expect(store.getEntry(TENDER)?.report).not.toBeNull());
    expect(store.getEntry(TENDER)?.hydratingError).toBeUndefined();
    expect(supervisor.pendingTimers()).toBe(0);
  });

  it('replaces old entry/report on version change and aborts old subscriptions on dispose/cancel with zero timers', async () => {
    const signals: AbortSignal[] = [];
    const { client } = createClient({
      statusImpl: async (id) => snap({ analysisId: id, progress: 45 }),
      subscribeImpl: (_id, options) => {
        if (options?.signal) signals.push(options.signal);
        return streamFrom([], options?.signal, true);
      },
    });
    const { store, supervisor } = supervisorFor(client);
    stores.push(store);
    await supervisor.hydrate(TENDER, target());
    await vi.waitFor(() => expect(supervisor.activeSubscriptions()).toBe(1));
    // Version bump / analysisId change releases the old entry and aborts its subscription.
    await supervisor.hydrate(TENDER, target({ analysisId: 'A2', version: 2 }));
    expect(store.getEntry(TENDER)?.analysisId).toBe('A2');
    expect(store.getEntry(TENDER)?.report).toBeNull();
    expect(signals[0]?.aborted).toBe(true);
    await vi.waitFor(() => expect(supervisor.activeSubscriptions()).toBe(1));
    // Dispose aborts the live subscription and clears all timers; hydrate can reactivate after.
    supervisor.dispose();
    expect(supervisor.activeSubscriptions()).toBe(0);
    expect(supervisor.pendingTimers()).toBe(0);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    await supervisor.hydrate(TENDER, target({ analysisId: 'A2', version: 2 }));
    await vi.waitFor(() => expect(supervisor.activeSubscriptions()).toBe(1));
    // Successful cancel response aborts the entry's stream/timers.
    const entry = store.getEntry(TENDER)!;
    const cancelled = snap({
      analysisId: 'A2', status: 'cancelled', stage: 'completed', progress: 45,
      error: { code: 'INTERNAL_ERROR', message: 'canceled' },
    });
    store.cancelRequested(TENDER, cancelled, { requestEpoch: entry.runEpoch, expectedRevision: entry.revision });
    expect(store.getEntry(TENDER)?.status).toBe('cancelled');
    expect(store.getEntry(TENDER)?.error).toBeUndefined();
    expect(supervisor.activeSubscriptions()).toBe(0);
    expect(supervisor.pendingTimers()).toBe(0);
  });
});

describe('R1 account switch task reset', () => {
  it('resetForAccountSwitch aborts live subscriptions and drops every old-account entry/report', async () => {
    const signals: AbortSignal[] = [];
    const { client } = createClient({
      subscribeImpl: (_id, options) => {
        if (options?.signal) signals.push(options.signal);
        return streamFrom([], options?.signal, true);
      },
    });
    const { store, supervisor } = supervisorFor(client);
    stores.push(store);
    await supervisor.hydrate(TENDER, target());
    await vi.waitFor(() => expect(supervisor.activeSubscriptions()).toBe(1));
    const before = store.getSnapshot();
    store.resetForAccountSwitch();
    expect(store.getSnapshot().entries).toEqual({});
    expect(store.getSnapshot().version).toBeGreaterThan(before.version);
    expect(supervisor.activeSubscriptions()).toBe(0);
    expect(supervisor.pendingTimers()).toBe(0);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });
});
