import type { Analysis, AnalysisProgress, AnalysisSummary } from '@sparkii/connectors';
import {
  AnalysisTaskStore,
  isActiveTaskStatus,
  isTerminalStatus,
  type AnalysisTaskTarget,
} from './analysis-task-store.js';
import { describeError } from './api-client.js';

export interface AnalysisTaskClient {
  getAnalysisStatus(analysisId: string, options?: { signal?: AbortSignal }): Promise<AnalysisProgress>;
  getAnalysis(analysisId: string, options?: { signal?: AbortSignal }): Promise<Analysis>;
  subscribeAnalysisEvents(analysisId: string, options?: { signal?: AbortSignal }): AsyncIterable<{ id?: string; data?: AnalysisProgress }>;
}

export interface AnalysisSupervisorTiming {
  /** SSE silence before the stall watchdog reconciles via `/status` (default 12s). */
  stallMs?: number;
  /** First poll interval when SSE cannot be recovered (default 2s, backs off to pollMaxIntervalMs). */
  pollIntervalMs?: number;
  pollMaxIntervalMs?: number;
  /** Reconnect backoff between recovery attempts (default 1s, max 15s). */
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  /** Hydrate `/status` failure retry backoff (default 2s, max 30s). */
  hydrateRetryBaseMs?: number;
  hydrateRetryMaxMs?: number;
  /** How many SSE recovery attempts before falling back to indefinite polling (default 3). */
  maxSseRecoveryAttempts?: number;
}

export interface AnalysisSupervisorOptions extends AnalysisSupervisorTiming {
  store: AnalysisTaskStore;
  client: () => AnalysisTaskClient;
  onNotice?: (message: string) => void;
  onDetailError?: (tenderId: string, message: string) => void;
  /** Latest fresh detail target for a tender (version/analysisId binding). */
  getTarget?: (tenderId: string) => AnalysisTaskTarget | undefined;
  /** /status said the job is gone (404/403/409): surface clears the stale summary so retry can POST. */
  onTaskGone?: (tenderId: string) => void;
  now?: () => number;
}

interface SubscriptionRuntime {
  controller: AbortController;
  epoch: number;
  firstFrame: boolean;
  lastEventAt: number;
}

interface TaskRuntime {
  generation: number;
  subscription?: SubscriptionRuntime;
  watchdogTimer?: ReturnType<typeof setTimeout>;
  reconnectTimer?: ReturnType<typeof setTimeout>;
  pollTimer?: ReturnType<typeof setTimeout>;
  hydrateRetryTimer?: ReturnType<typeof setTimeout>;
  recoveryAttempt: number;
  pollCount: number;
  polling: boolean;
  hydrateAttempt: number;
  stallChecks: number;
  watchdogInFlight: boolean;
}

const DEFAULTS = {
  stallMs: 12_000,
  pollIntervalMs: 2_000,
  pollMaxIntervalMs: 15_000,
  reconnectBaseMs: 1_000,
  reconnectMaxMs: 15_000,
  hydrateRetryBaseMs: 2_000,
  hydrateRetryMaxMs: 30_000,
  maxSseRecoveryAttempts: 3,
};

function isGoneError(error: unknown): boolean {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code ?? '') : '';
  const status = error && typeof error === 'object' && 'status' in error ? Number((error as { status?: unknown }).status) : undefined;
  return code === 'NOT_FOUND' || code === 'FORBIDDEN' || code === 'CONFLICT' || status === 404 || status === 403 || status === 409;
}

const REPORT_MISMATCH_COPY = '团队详评与当前商机版本不一致，请刷新后重试';

/**
 * Per-entry single-flight subscription/polling supervisor.
 *
 * One entry has at most one live SSE subscription OR one poll loop OR one pending timer. Tender
 * switching / list navigation never touches this supervisor; only terminal states, successful
 * cancel, release, new runs (abort old before the new POST/subscription) and dispose stop work.
 */
export class AnalysisSubscriptionSupervisor {
  private readonly store: AnalysisTaskStore;
  private readonly client: () => AnalysisTaskClient;
  private readonly options: AnalysisSupervisorOptions;
  private readonly runtimes = new Map<string, TaskRuntime>();
  private readonly targets = new Map<string, AnalysisTaskTarget>();
  private readonly timing: typeof DEFAULTS;
  private readonly now: () => number;
  private suspended = false;

  constructor(options: AnalysisSupervisorOptions) {
    this.options = options;
    this.store = options.store;
    this.client = options.client;
    this.timing = {
      stallMs: options.stallMs ?? DEFAULTS.stallMs,
      pollIntervalMs: options.pollIntervalMs ?? DEFAULTS.pollIntervalMs,
      pollMaxIntervalMs: options.pollMaxIntervalMs ?? DEFAULTS.pollMaxIntervalMs,
      reconnectBaseMs: options.reconnectBaseMs ?? DEFAULTS.reconnectBaseMs,
      reconnectMaxMs: options.reconnectMaxMs ?? DEFAULTS.reconnectMaxMs,
      hydrateRetryBaseMs: options.hydrateRetryBaseMs ?? DEFAULTS.hydrateRetryBaseMs,
      hydrateRetryMaxMs: options.hydrateRetryMaxMs ?? DEFAULTS.hydrateRetryMaxMs,
      maxSseRecoveryAttempts: options.maxSseRecoveryAttempts ?? DEFAULTS.maxSseRecoveryAttempts,
    };
    this.now = options.now ?? Date.now;
  }

  /** StrictMode remount / new user action reactivates a previously disposed instance. */
  resume(): void {
    this.suspended = false;
  }

  setTarget(tenderId: string, target: AnalysisTaskTarget): void {
    this.targets.set(tenderId, target);
  }

  private runtime(tenderId: string): TaskRuntime {
    let runtime = this.runtimes.get(tenderId);
    if (!runtime) {
      runtime = { generation: 0, recoveryAttempt: 0, pollCount: 0, polling: false, hydrateAttempt: 0, stallChecks: 0, watchdogInFlight: false };
      this.runtimes.set(tenderId, runtime);
    }
    return runtime;
  }

  private isCurrent(tenderId: string, generation: number): boolean {
    const runtime = this.runtimes.get(tenderId);
    return Boolean(runtime && runtime.generation === generation);
  }

  private clearWatchdog(tenderId: string): void {
    const runtime = this.runtimes.get(tenderId);
    if (runtime?.watchdogTimer) { clearTimeout(runtime.watchdogTimer); runtime.watchdogTimer = undefined; }
  }

  private clearReconnect(tenderId: string): void {
    const runtime = this.runtimes.get(tenderId);
    if (runtime?.reconnectTimer) { clearTimeout(runtime.reconnectTimer); runtime.reconnectTimer = undefined; }
  }

  private clearPoll(tenderId: string): void {
    const runtime = this.runtimes.get(tenderId);
    if (runtime?.pollTimer) { clearTimeout(runtime.pollTimer); runtime.pollTimer = undefined; }
  }

  private clearHydrateRetry(tenderId: string): void {
    const runtime = this.runtimes.get(tenderId);
    if (runtime?.hydrateRetryTimer) { clearTimeout(runtime.hydrateRetryTimer); runtime.hydrateRetryTimer = undefined; }
  }

  /** Clear active stream timers/subscription but keep the runtime generation (used on terminal). */
  private stopStream(tenderId: string): void {
    const runtime = this.runtimes.get(tenderId);
    if (!runtime) return;
    this.clearWatchdog(tenderId);
    this.clearReconnect(tenderId);
    this.clearPoll(tenderId);
    this.clearHydrateRetry(tenderId);
    runtime.polling = false;
    if (runtime.subscription) {
      const subscription = runtime.subscription;
      runtime.subscription = undefined;
      subscription.controller.abort();
    }
  }

  /** Abort every subscription/timer for one tender (release/cancel/new-run/dispose). */
  abort(tenderId: string): void {
    const runtime = this.runtimes.get(tenderId);
    if (!runtime) return;
    runtime.generation += 1;
    this.clearWatchdog(tenderId);
    this.clearReconnect(tenderId);
    this.clearPoll(tenderId);
    this.clearHydrateRetry(tenderId);
    runtime.polling = false;
    runtime.recoveryAttempt = 0;
    runtime.pollCount = 0;
    runtime.hydrateAttempt = 0;
    runtime.stallChecks = 0;
    runtime.watchdogInFlight = false;
    if (runtime.subscription) {
      const subscription = runtime.subscription;
      runtime.subscription = undefined;
      subscription.controller.abort();
    }
  }

  /** Abort all work and clear every timer; entries stay in the store for StrictMode reactivation. */
  dispose(): void {
    this.suspended = true;
    for (const tenderId of [...this.runtimes.keys()]) this.abort(tenderId);
    this.targets.clear();
  }

  /** Test/leak introspection: pending timers and live subscriptions across all entries. */
  pendingTimers(): number {
    let count = 0;
    for (const runtime of this.runtimes.values()) {
      if (runtime.watchdogTimer) count += 1;
      if (runtime.reconnectTimer) count += 1;
      if (runtime.pollTimer) count += 1;
      if (runtime.hydrateRetryTimer) count += 1;
    }
    return count;
  }

  activeSubscriptions(): number {
    let count = 0;
    for (const runtime of this.runtimes.values()) if (runtime.subscription) count += 1;
    return count;
  }

  /** Hydrate when entering/re-entering a team detail with a fresh `getTender` result. */
  async hydrate(tenderId: string, detail: AnalysisTaskTarget & { analysisSummary?: AnalysisSummary }): Promise<void> {
    this.resume();
    const summary = detail?.analysisSummary;
    if (!detail || !summary?.analysisId) {
      this.store.release(tenderId);
      return;
    }
    this.setTarget(tenderId, detail);
    this.clearHydrateRetry(tenderId);
    const entry = this.store.beginHydrate(tenderId, summary);
    const runtime = this.runtime(tenderId);
    runtime.hydrateAttempt = 0;
    await this.reconcileHydrate(tenderId, entry.runEpoch);
  }

  /** Explicit retry from the hydrate error UI (or from reusing a hydrating entry). */
  retryHydrate(tenderId: string): void {
    this.resume();
    const entry = this.store.getEntry(tenderId);
    if (!entry) return;
    const runtime = this.runtime(tenderId);
    this.clearHydrateRetry(tenderId);
    if (entry.phase === 'hydrating-error') {
      this.store.setPhase(tenderId, entry.status === 'hydrating' ? 'hydrating' : 'reconnecting');
    }
    runtime.hydrateAttempt = 0;
    void this.reconcileHydrate(tenderId, entry.runEpoch);
  }

  private async reconcileHydrate(tenderId: string, expectedEpoch: number): Promise<void> {
    if (this.suspended) return;
    const entry = this.store.getEntry(tenderId);
    if (!entry || entry.runEpoch !== expectedEpoch) return;
    const epoch = entry.runEpoch;
    const revision = entry.revision;
    const analysisId = entry.analysisId;
    const runtime = this.runtime(tenderId);
    const generation = runtime.generation;
    let snapshot: AnalysisProgress;
    try {
      snapshot = await this.client().getAnalysisStatus(analysisId);
    } catch (error) {
      if (this.suspended || !this.isCurrent(tenderId, generation)) return;
      const current = this.store.getEntry(tenderId);
      if (!current || current.runEpoch !== epoch || current.analysisId !== analysisId) return;
      if (isGoneError(error)) {
        this.store.release(tenderId);
        this.options.onDetailError?.(tenderId, describeError(error));
        this.options.onTaskGone?.(tenderId);
        return;
      }
      this.store.hydrateFailed(tenderId, describeError(error), { requestEpoch: epoch });
      this.scheduleHydrateRetry(tenderId, epoch);
      return;
    }
    if (this.suspended || !this.isCurrent(tenderId, generation)) return;
    const result = this.store.mergeStatusSnapshot(tenderId, snapshot, {
      requestEpoch: epoch,
      expectedRevision: revision,
      fresh: true,
      source: 'status',
    });
    if (!result.accepted || !result.entry) return;
    this.clearHydrateRetry(tenderId);
    runtime.hydrateAttempt = 0;
    const current = result.entry;
    if (isTerminalStatus(current.status)) {
      this.stopStream(tenderId);
      if (current.status === 'succeeded') await this.fetchReport(tenderId, current.runEpoch);
      return;
    }
    if (isActiveTaskStatus(current.status)) this.ensureSubscription(tenderId);
  }

  private scheduleHydrateRetry(tenderId: string, epoch: number): void {
    if (this.suspended) return;
    const runtime = this.runtime(tenderId);
    if (runtime.hydrateRetryTimer) return;
    const entry = this.store.getEntry(tenderId);
    if (!entry || entry.runEpoch !== epoch) return;
    runtime.hydrateAttempt += 1;
    const delay = Math.min(
      this.timing.hydrateRetryBaseMs * 2 ** Math.min(runtime.hydrateAttempt - 1, 5),
      this.timing.hydrateRetryMaxMs,
    );
    const generation = runtime.generation;
    runtime.hydrateRetryTimer = setTimeout(() => {
      runtime.hydrateRetryTimer = undefined;
      if (this.suspended || !this.isCurrent(tenderId, generation)) return;
      const current = this.store.getEntry(tenderId);
      if (!current || current.runEpoch !== epoch || !current.hydratingError) return;
      void this.reconcileHydrate(tenderId, epoch);
    }, delay);
  }

  private ensureSubscription(tenderId: string): void {
    if (this.suspended) return;
    const entry = this.store.getEntry(tenderId);
    if (!entry || !isActiveTaskStatus(entry.status)) return;
    const runtime = this.runtime(tenderId);
    // Single-flight: never run SSE + polling or duplicate recovery timers at once.
    if (runtime.subscription || runtime.reconnectTimer || runtime.pollTimer || runtime.polling) return;
    this.startSubscription(tenderId);
  }

  /** Ensure tracking after a create response (new run or reusing an active job). */
  resumeEntry(tenderId: string): void {
    if (this.suspended) return;
    const entry = this.store.getEntry(tenderId);
    if (!entry) return;
    if (isActiveTaskStatus(entry.status)) this.ensureSubscription(tenderId);
    else if (entry.status === 'succeeded') void this.fetchReport(tenderId, entry.runEpoch);
  }

  private startSubscription(tenderId: string): void {
    if (this.suspended) return;
    const entry = this.store.getEntry(tenderId);
    if (!entry || !isActiveTaskStatus(entry.status)) return;
    const runtime = this.runtime(tenderId);
    if (runtime.subscription) return;
    const epoch = entry.runEpoch;
    const generation = runtime.generation;
    const controller = new AbortController();
    const subscription: SubscriptionRuntime = { controller, epoch, firstFrame: true, lastEventAt: this.now() };
    runtime.subscription = subscription;
    let outcome: 'stopped' | 'terminal' | 'disconnect' | 'newrun' = 'stopped';
    let terminalTransition = false;
    const run = async (): Promise<void> => {
      try {
        this.armWatchdog(tenderId);
        for await (const event of this.client().subscribeAnalysisEvents(entry.analysisId, { signal: controller.signal })) {
          if (this.suspended || controller.signal.aborted || !this.isCurrent(tenderId, generation)) return;
          const current = this.store.getEntry(tenderId);
          if (!current) return;
          if (current.runEpoch !== epoch) { outcome = 'newrun'; return; }
          const snapshot = event?.data;
          if (!snapshot || typeof snapshot !== 'object') continue;
          if (snapshot.analysisId !== entry.analysisId || snapshot.tenderId !== tenderId) continue;
          const fresh = subscription.firstFrame;
          subscription.firstFrame = false;
          const result = this.store.mergeStatusSnapshot(tenderId, snapshot, { requestEpoch: epoch, fresh, source: 'sse' });
          if (!result.accepted) continue;
          if (result.newRun || (result.entry && result.entry.runEpoch !== epoch)) { outcome = 'newrun'; return; }
          terminalTransition = Boolean(result.terminalTransition);
          if (result.entry && isTerminalStatus(result.entry.status)) { outcome = 'terminal'; return; }
          runtime.recoveryAttempt = 0;
          runtime.pollCount = 0;
          runtime.stallChecks = 0;
          subscription.lastEventAt = this.now();
          this.store.setPhase(tenderId, 'live');
          this.armWatchdog(tenderId);
        }
        if (!controller.signal.aborted && !this.suspended && this.isCurrent(tenderId, generation)) {
          const current = this.store.getEntry(tenderId);
          if (current && current.runEpoch !== epoch) outcome = 'newrun';
          else if (current && isTerminalStatus(current.status)) { outcome = 'terminal'; terminalTransition = true; }
          else outcome = 'disconnect';
        }
      } catch {
        if (!controller.signal.aborted && !this.suspended && this.isCurrent(tenderId, generation)) outcome = 'disconnect';
      } finally {
        this.clearWatchdog(tenderId);
        if (runtime.subscription === subscription) runtime.subscription = undefined;
        if (!controller.signal.aborted) controller.abort();
      }
    };
    void run().then(async () => {
      if (this.suspended || !this.isCurrent(tenderId, generation)) return;
      if (outcome === 'terminal') {
        await this.handleTerminal(tenderId, epoch, terminalTransition);
      } else if (outcome === 'disconnect') {
        this.scheduleRecovery(tenderId, epoch);
      } else if (outcome === 'newrun') {
        this.ensureSubscription(tenderId);
      }
    }).catch(() => undefined);
  }

  private armWatchdog(tenderId: string): void {
    this.clearWatchdog(tenderId);
    if (this.suspended) return;
    const runtime = this.runtime(tenderId);
    const subscription = runtime.subscription;
    if (!subscription) return;
    const elapsed = this.now() - subscription.lastEventAt;
    const delay = Math.max(0, this.timing.stallMs - elapsed);
    const generation = runtime.generation;
    runtime.watchdogTimer = setTimeout(() => {
      runtime.watchdogTimer = undefined;
      void this.runWatchdog(tenderId, generation, subscription);
    }, delay);
  }

  private async runWatchdog(tenderId: string, generation: number, subscription: SubscriptionRuntime): Promise<void> {
    if (this.suspended || !this.isCurrent(tenderId, generation)) return;
    const runtime = this.runtime(tenderId);
    if (runtime.subscription !== subscription || subscription.controller.signal.aborted) return;
    const entry = this.store.getEntry(tenderId);
    if (!entry || entry.runEpoch !== subscription.epoch || !isActiveTaskStatus(entry.status)) return;
    if (this.now() - subscription.lastEventAt < this.timing.stallMs) {
      this.armWatchdog(tenderId);
      return;
    }
    if (runtime.watchdogInFlight) return;
    runtime.watchdogInFlight = true;
    try {
      // Reconcile real progress via /status while keeping the known percent visible.
      const snapshot = await this.client().getAnalysisStatus(entry.analysisId);
      if (this.suspended || !this.isCurrent(tenderId, generation) || runtime.subscription !== subscription) return;
      const current = this.store.getEntry(tenderId);
      if (!current || current.runEpoch !== subscription.epoch) return;
      const beforeProgress = current.progress;
      const beforeStatus = current.status;
      const result = this.store.mergeStatusSnapshot(tenderId, snapshot, { requestEpoch: subscription.epoch, fresh: false, source: 'status' });
      if (!result.accepted) {
        this.armWatchdog(tenderId);
        return;
      }
      if (result.entry && isTerminalStatus(result.entry.status)) {
        subscription.controller.abort();
        if (runtime.subscription === subscription) runtime.subscription = undefined;
        this.clearWatchdog(tenderId);
        await this.handleTerminal(tenderId, subscription.epoch, Boolean(result.terminalTransition));
        return;
      }
      const after = this.store.getEntry(tenderId);
      const progressed = Boolean(after && ((after.progress ?? -1) > (beforeProgress ?? -1) || after.status !== beforeStatus));
      if (progressed) {
        subscription.lastEventAt = this.now();
        runtime.stallChecks = 0;
      } else {
        runtime.stallChecks += 1;
        if (runtime.stallChecks >= 2) {
          // Two consecutive silent reconciles: abort the possibly half-open stream and resubscribe
          // (a fresh subscription immediately receives the current snapshot). Never mark failed.
          runtime.stallChecks = 0;
          subscription.controller.abort();
          if (runtime.subscription === subscription) runtime.subscription = undefined;
          this.clearWatchdog(tenderId);
          this.scheduleRecovery(tenderId, subscription.epoch, { immediate: true });
          return;
        }
      }
      this.armWatchdog(tenderId);
    } catch {
      if (this.suspended || !this.isCurrent(tenderId, generation) || runtime.subscription !== subscription) return;
      subscription.controller.abort();
      if (runtime.subscription === subscription) runtime.subscription = undefined;
      this.clearWatchdog(tenderId);
      runtime.stallChecks = 0;
      this.scheduleRecovery(tenderId, subscription.epoch, { immediate: true });
    } finally {
      runtime.watchdogInFlight = false;
    }
  }

  private scheduleRecovery(tenderId: string, epoch: number, options: { immediate?: boolean } = {}): void {
    if (this.suspended) return;
    const entry = this.store.getEntry(tenderId);
    if (!entry || entry.runEpoch !== epoch || !isActiveTaskStatus(entry.status)) return;
    const runtime = this.runtime(tenderId);
    if (runtime.subscription || runtime.reconnectTimer || runtime.pollTimer || runtime.polling) return;
    this.store.setPhase(tenderId, 'reconnecting');
    runtime.recoveryAttempt += 1;
    if (runtime.recoveryAttempt > this.timing.maxSseRecoveryAttempts) {
      this.startPolling(tenderId, epoch);
      return;
    }
    const delay = options.immediate || runtime.recoveryAttempt <= 1
      ? 0
      : Math.min(this.timing.reconnectBaseMs * 2 ** (runtime.recoveryAttempt - 2), this.timing.reconnectMaxMs);
    const generation = runtime.generation;
    runtime.reconnectTimer = setTimeout(() => {
      runtime.reconnectTimer = undefined;
      void this.recoverAttempt(tenderId, epoch, generation);
    }, delay);
  }

  private async recoverAttempt(tenderId: string, epoch: number, generation: number): Promise<void> {
    if (this.suspended || !this.isCurrent(tenderId, generation)) return;
    const entry = this.store.getEntry(tenderId);
    if (!entry || entry.runEpoch !== epoch || !isActiveTaskStatus(entry.status)) return;
    const runtime = this.runtime(tenderId);
    if (runtime.subscription || runtime.polling) return;
    let reconciledTerminal = false;
    let terminalTransition = false;
    try {
      const snapshot = await this.client().getAnalysisStatus(entry.analysisId);
      if (this.suspended || !this.isCurrent(tenderId, generation)) return;
      const current = this.store.getEntry(tenderId);
      if (!current || current.runEpoch !== epoch) return;
      const result = this.store.mergeStatusSnapshot(tenderId, snapshot, { requestEpoch: epoch, fresh: false, source: 'status' });
      if (result.accepted && result.entry && isTerminalStatus(result.entry.status)) {
        reconciledTerminal = true;
        terminalTransition = Boolean(result.terminalTransition);
      }
    } catch {
      // Network/reconcile error: keep the last known progress/status and keep recovering.
    }
    if (this.suspended || !this.isCurrent(tenderId, generation)) return;
    if (reconciledTerminal) {
      await this.handleTerminal(tenderId, epoch, terminalTransition);
      return;
    }
    const current = this.store.getEntry(tenderId);
    if (!current || current.runEpoch !== epoch || !isActiveTaskStatus(current.status)) return;
    this.startSubscription(tenderId);
  }

  private startPolling(tenderId: string, epoch: number): void {
    if (this.suspended) return;
    const runtime = this.runtime(tenderId);
    if (runtime.polling) return;
    runtime.polling = true;
    const generation = runtime.generation;
    this.store.setPhase(tenderId, 'polling');
    const tick = async (): Promise<void> => {
      if (this.suspended || !this.isCurrent(tenderId, generation) || !runtime.polling) return;
      const entry = this.store.getEntry(tenderId);
      if (!entry || entry.runEpoch !== epoch || !isActiveTaskStatus(entry.status)) { runtime.polling = false; return; }
      let terminalTransition = false;
      let terminal = false;
      try {
        const snapshot = await this.client().getAnalysisStatus(entry.analysisId);
        if (this.suspended || !this.isCurrent(tenderId, generation) || !runtime.polling) return;
        const current = this.store.getEntry(tenderId);
        if (!current || current.runEpoch !== epoch) { runtime.polling = false; return; }
        const result = this.store.mergeStatusSnapshot(tenderId, snapshot, { requestEpoch: epoch, fresh: false, source: 'status' });
        if (result.accepted) {
          runtime.recoveryAttempt = 0;
          if (result.entry && isTerminalStatus(result.entry.status)) {
            terminal = true;
            terminalTransition = Boolean(result.terminalTransition);
          }
        }
      } catch {
        // Network errors never mark the task failed; keep polling with backoff.
      }
      if (this.suspended || !this.isCurrent(tenderId, generation) || !runtime.polling) return;
      if (terminal) {
        runtime.polling = false;
        await this.handleTerminal(tenderId, epoch, terminalTransition);
        return;
      }
      const current = this.store.getEntry(tenderId);
      if (!current || current.runEpoch !== epoch || !isActiveTaskStatus(current.status)) { runtime.polling = false; return; }
      // Polling never gives up on a fixed attempt count; a real long task stays tracked until
      // terminal / cancel / dispose at the configured cadence (no 90-attempt cutoff).
      runtime.pollCount += 1;
      const delay = this.timing.pollIntervalMs;
      const timer = setTimeout(() => {
        if (runtime.pollTimer === timer) runtime.pollTimer = undefined;
        void tick();
      }, delay);
      runtime.pollTimer = timer;
    };
    void tick();
  }

  private targetFor(tenderId: string, entry: { analysisId: string; tenderVersion: number }): AnalysisTaskTarget {
    const target = this.targets.get(tenderId) ?? this.options.getTarget?.(tenderId);
    // Only a fresh target pointing at the same analysis/version can validate a report; a target
    // without a summary (e.g. a v2 detail whose old analysis was removed) must not be used.
    if (target?.analysisSummary?.analysisId === entry.analysisId && target.analysisSummary.version === entry.tenderVersion) return target;
    return { id: tenderId, analysisSummary: { analysisId: entry.analysisId, version: entry.tenderVersion } };
  }

  private async handleTerminal(tenderId: string, epoch: number, terminalTransition: boolean): Promise<void> {
    if (this.suspended) return;
    const entry = this.store.getEntry(tenderId);
    if (!entry || entry.runEpoch !== epoch) return;
    this.stopStream(tenderId);
    const runtime = this.runtime(tenderId);
    runtime.recoveryAttempt = 0;
    runtime.pollCount = 0;
    this.store.setPhase(tenderId, 'terminal');
    if (entry.status === 'succeeded') {
      await this.fetchReport(tenderId, epoch);
      return;
    }
    if (entry.status === 'cancelled' && terminalTransition) this.options.onNotice?.('团队详评已取消');
  }

  /** Fetch the succeeded report and let the store validate status + fresh-detail binding before attaching. */
  private async fetchReport(tenderId: string, epoch: number): Promise<void> {
    if (this.suspended) return;
    const entry = this.store.getEntry(tenderId);
    if (!entry || entry.runEpoch !== epoch || entry.status !== 'succeeded') return;
    const runtime = this.runtime(tenderId);
    const generation = runtime.generation;
    const revision = entry.revision;
    this.store.setReportNeeded(tenderId);
    let report: Analysis;
    try {
      report = await this.client().getAnalysis(entry.analysisId);
    } catch (error) {
      if (this.suspended || !this.isCurrent(tenderId, generation)) return;
      const current = this.store.getEntry(tenderId);
      if (!current || current.runEpoch !== epoch || current.status !== 'succeeded') return;
      const message = `团队详评报告刷新失败：${describeError(error)}`;
      this.store.setReportError(tenderId, message);
      return;
    }
    if (this.suspended || !this.isCurrent(tenderId, generation)) return;
    const current = this.store.getEntry(tenderId);
    if (!current || current.runEpoch !== epoch || current.status !== 'succeeded') return;
    const target = this.targetFor(tenderId, current);
    const result = this.store.attachReport(tenderId, report, target, { requestEpoch: epoch, expectedRevision: revision });
    if (result.ok) return;
    if (result.reason === 'epoch-mismatch' || result.reason === 'revision-mismatch' || result.reason === 'no-entry') return;
    this.store.setReportError(tenderId, REPORT_MISMATCH_COPY);
  }
}
