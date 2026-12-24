import type {
  Analysis,
  AnalysisProgress,
  AnalysisStage,
  AnalysisStatus,
  AnalysisSummary,
  CreateAnalysisResult,
} from '@sparkii/connectors';

/**
 * Renderer surface-level analysis task state (item 266).
 *
 * The platform is the durable source of truth (`GET /v1/analyses/:id/status`, the SSE snapshot sent
 * immediately on subscribe, and `GET /v1/analyses/:id`). This store only owns UI-session state: one
 * entry per team tender, surviving detail unmounts, tender switches, list→detail navigation and
 * detail refreshes. It never stores private tenders and is never serialized into the personal store,
 * session history, view snapshot or model context.
 */

export type AnalysisTaskStatus = 'hydrating' | AnalysisStatus;
export type AnalysisTaskPhase = 'hydrating' | 'hydrating-error' | 'live' | 'reconnecting' | 'polling' | 'terminal';

export interface AnalysisTaskError { code?: string; message?: string }

export interface AnalysisTaskEntry {
  tenderId: string;
  analysisId: string;
  tenderVersion: number;
  /** Increments whenever a new server run of the same analysisId is discovered. */
  runEpoch: number;
  /** Increments on meaningful state changes; in-flight responses captured against an older revision are discarded. */
  revision: number;
  status: AnalysisTaskStatus;
  stage?: AnalysisStage;
  /** `undefined` = unknown (never fabricate 0). A real `0` is only accepted from a server snapshot. */
  progress?: number;
  updatedAt?: string;
  message?: string;
  queuePosition?: number;
  etaSeconds?: number;
  etaEstimated?: boolean;
  error?: AnalysisTaskError;
  report?: Analysis | null;
  phase: AnalysisTaskPhase;
  lastSyncedAt?: string;
  /** Error copy when the last `/status` hydrate failed (retryable; never marks the task failed). */
  hydratingError?: string;
  /** Error copy when fetching the succeeded report failed (old report, if any, is preserved). */
  reportError?: string;
}

export interface AnalysisTaskView {
  analysisId: string;
  tenderId: string;
  status: AnalysisTaskStatus;
  phase: AnalysisTaskPhase;
  progress?: number;
  stage?: string;
  message?: string;
  updatedAt?: string;
  queuePosition?: number;
  etaSeconds?: number;
  etaEstimated?: boolean;
  error?: AnalysisTaskError;
  hydratingError?: string;
  reportError?: string;
  /** Per-tender create POST in flight (UI disable guard only, not task state). */
  submitting?: boolean;
}

export interface AnalysisTaskSnapshot {
  entries: Readonly<Record<string, AnalysisTaskEntry>>;
  version: number;
}

export interface AnalysisTaskTarget {
  id: string;
  analysisSummary?: { analysisId: string; version: number };
  version?: number;
}

export interface AnalysisTaskSupervisorPort {
  resume(): void;
  abort(tenderId: string): void;
  dispose(): void;
}

export interface MergeOptions {
  /** Epoch captured when the request/subscription was started; mismatches are stale and discarded. */
  requestEpoch?: number;
  /** Revision captured when a one-shot request was started; mismatches are discarded. */
  expectedRevision?: number;
  /**
   * A freshly issued authoritative read (`GET /status` from hydrate, or the first frame of a new SSE
   * subscription). Only fresh reads may recognise a same-analysisId terminal→active transition as a
   * server-side new run (RequeueJob); never rely on the second-resolution updatedAt to guess.
   */
  fresh?: boolean;
  source?: 'status' | 'sse' | 'cancel' | 'create';
}

export interface MergeResult {
  accepted: boolean;
  entry: AnalysisTaskEntry | null;
  newRun?: boolean;
  terminalTransition?: boolean;
  needsReport?: boolean;
}

export interface AttachReportResult {
  ok: boolean;
  reason?: 'no-entry' | 'epoch-mismatch' | 'revision-mismatch' | 'not-succeeded' | 'mismatch';
  entry: AnalysisTaskEntry | null;
}

export interface AnalysisTaskStoreOptions {
  now?: () => number;
  /** How many succeeded reports may stay cached across entries (the active tender is always kept). */
  maxReportCache?: number;
  onCommit?: (entry: AnalysisTaskEntry | null, previous: AnalysisTaskEntry | null, reason: string) => void;
}

export const isTerminalStatus = (status: string | undefined | null): boolean =>
  status === 'succeeded' || status === 'failed' || status === 'cancelled';

export const isActiveTaskStatus = (status: string | undefined | null): boolean =>
  status === 'queued' || status === 'running';

const isActiveAnalysisStatus = (status: string): boolean => status === 'queued' || status === 'running';

/** `cancelled` snapshots carry `error.message = 'canceled'` from CancelJob; never show that as a failure reason. */
export function normalizeTaskError(status: AnalysisTaskStatus, error?: { code?: string; message?: string }): AnalysisTaskError | undefined {
  if (!error) return undefined;
  if (status === 'cancelled') {
    const message = (error.message ?? '').trim();
    if (!message || /^cancel(?:l)?ed$/i.test(message)) return undefined;
  }
  if (status === 'succeeded') return undefined;
  const next: AnalysisTaskError = {};
  if (error.code) next.code = error.code;
  if (error.message) next.message = error.message;
  return next.code || next.message ? next : undefined;
}

/**
 * Report binding check (shared by the store, export and feedback paths). Besides id/tender/type/version,
 * the report must itself be a succeeded analysis: `getAnalysis` takes status from the job while sections
 * are not filtered by status, so a requeued job could hand back stale sections under an active status.
 */
export function analysisMatchesTarget(report: Analysis, item: AnalysisTaskTarget): boolean {
  if (report.status !== 'succeeded') return false;
  const summary = item.analysisSummary;
  if (!summary) return false;
  const targetVersion = summary.version ?? item.version;
  return report.analysisId === summary.analysisId && report.tenderId === item.id
    && report.type === 'team' && report.visibility === 'team' && report.version === targetVersion;
}

function finiteProgress(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : undefined;
}

function maxProgress(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.max(a, b);
}

function snapshotFields(entry: AnalysisTaskEntry, snapshot: AnalysisProgress): Partial<AnalysisTaskEntry> {
  const fields: Partial<AnalysisTaskEntry> = {};
  const progress = finiteProgress(snapshot.progress);
  if (progress !== undefined) fields.progress = maxProgress(entry.progress, progress);
  if (snapshot.stage) fields.stage = snapshot.stage;
  if (snapshot.updatedAt) fields.updatedAt = snapshot.updatedAt;
  if (snapshot.message !== undefined) fields.message = snapshot.message;
  if (snapshot.queuePosition !== undefined) fields.queuePosition = snapshot.queuePosition;
  else if (snapshot.status !== 'queued') fields.queuePosition = undefined;
  if (snapshot.etaSeconds !== undefined) fields.etaSeconds = snapshot.etaSeconds;
  if (snapshot.etaEstimated !== undefined) fields.etaEstimated = snapshot.etaEstimated;
  return fields;
}

function sameState(a: AnalysisTaskEntry, b: AnalysisTaskEntry): boolean {
  return a.status === b.status && a.phase === b.phase && a.progress === b.progress && a.stage === b.stage
    && a.message === b.message && a.queuePosition === b.queuePosition && a.etaSeconds === b.etaSeconds
    && a.etaEstimated === b.etaEstimated && a.error?.code === b.error?.code && a.error?.message === b.error?.message
    && a.report === b.report && a.hydratingError === b.hydratingError && a.reportError === b.reportError
    && a.runEpoch === b.runEpoch && a.analysisId === b.analysisId && a.tenderVersion === b.tenderVersion;
}

function makeEntry(input: {
  tenderId: string; analysisId: string; tenderVersion: number; status: AnalysisTaskStatus; phase: AnalysisTaskPhase;
  runEpoch?: number; revision?: number; progress?: number; error?: AnalysisTaskError;
}): AnalysisTaskEntry {
  return {
    tenderId: input.tenderId,
    analysisId: input.analysisId,
    tenderVersion: input.tenderVersion,
    runEpoch: input.runEpoch ?? 1,
    revision: input.revision ?? 1,
    status: input.status,
    phase: input.phase,
    ...(input.progress === undefined ? {} : { progress: input.progress }),
    ...(input.error ? { error: input.error } : {}),
    report: null,
  };
}

/**
 * Pure snapshot merge (exported for direct reducer tests).
 *
 * Rules (plan v2 R1):
 *  - ids must match; stale request epoch / expected revision are discarded;
 *  - same epoch non-terminal: status only advances queued→running, progress is monotonic,
 *    missing fields keep the previous value (undefined never becomes 0);
 *  - terminal absorbs late queued/running snapshots in the same epoch;
 *  - only a FRESH authoritative read may see terminal→queued/running for the same analysisId and
 *    recognise a new server run (increments runEpoch, clears report/error);
 *  - terminal merge accepts status even when the snapshot progress is smaller;
 *  - cancelled never keeps the `canceled` pseudo-error.
 */
export function mergeTaskSnapshot(
  entry: AnalysisTaskEntry,
  snapshot: AnalysisProgress,
  options: MergeOptions = {},
  nowIso?: string,
): MergeResult {
  if (!snapshot || typeof snapshot !== 'object') return { accepted: false, entry };
  if (snapshot.analysisId !== entry.analysisId || snapshot.tenderId !== entry.tenderId) return { accepted: false, entry };
  if (options.requestEpoch !== undefined && options.requestEpoch !== entry.runEpoch) return { accepted: false, entry };
  if (options.expectedRevision !== undefined && options.expectedRevision !== entry.revision) return { accepted: false, entry };

  const incomingStatus = snapshot.status;
  if (!incomingStatus) return { accepted: false, entry };
  const currentTerminal = isTerminalStatus(entry.status);
  const incomingTerminal = isTerminalStatus(incomingStatus);
  const incomingActive = isActiveAnalysisStatus(incomingStatus);
  const syncedAt = nowIso ?? new Date().toISOString();

  // Fresh authoritative read sees terminal→active: the platform requeued the same job (new run).
  if (currentTerminal && incomingActive) {
    if (!options.fresh) return { accepted: false, entry };
    const fields = snapshotFields({ ...entry, progress: undefined, error: undefined, message: undefined, queuePosition: undefined, etaSeconds: undefined, etaEstimated: undefined }, snapshot);
    const next: AnalysisTaskEntry = {
      ...entry,
      runEpoch: entry.runEpoch + 1,
      revision: entry.revision + 1,
      status: incomingStatus,
      phase: entry.phase === 'terminal' ? 'live' : entry.phase,
      report: null,
      error: undefined,
      hydratingError: undefined,
      reportError: undefined,
      progress: undefined,
      stage: undefined,
      updatedAt: undefined,
      message: undefined,
      queuePosition: undefined,
      etaSeconds: undefined,
      etaEstimated: undefined,
      ...fields,
      lastSyncedAt: syncedAt,
    };
    if (next.progress === undefined) delete next.progress;
    if (next.stage === undefined) delete next.stage;
    if (next.updatedAt === undefined) delete next.updatedAt;
    return { accepted: true, entry: next, newRun: true, terminalTransition: false };
  }

  if (currentTerminal) {
    // Terminal absorption within the same epoch: late running/queued snapshots are ignored.
    if (!incomingTerminal) return { accepted: false, entry };
    if (!options.fresh && incomingStatus !== entry.status) {
      // Same-epoch terminal→other terminal without freshness (e.g. stale cancel race) is ignored.
      return { accepted: false, entry };
    }
    const error = normalizeTaskError(incomingStatus, snapshot.error);
    const next: AnalysisTaskEntry = {
      ...entry,
      status: incomingStatus,
      phase: 'terminal',
      revision: entry.revision + 1,
      ...snapshotFields(entry, snapshot),
      error,
      report: incomingStatus === 'succeeded' ? (entry.status === 'succeeded' ? entry.report ?? null : null) : null,
      hydratingError: undefined,
      lastSyncedAt: syncedAt,
    };
    return { accepted: true, entry: next, terminalTransition: false, needsReport: incomingStatus === 'succeeded' && next.report == null };
  }

  if (incomingTerminal) {
    const error = normalizeTaskError(incomingStatus, snapshot.error);
    const progress = snapshot.progress !== undefined ? maxProgress(entry.progress, finiteProgress(snapshot.progress)) : entry.progress;
    const next: AnalysisTaskEntry = {
      ...entry,
      status: incomingStatus,
      phase: 'terminal',
      revision: entry.revision + 1,
      ...snapshotFields(entry, snapshot),
      ...(progress === undefined ? {} : { progress }),
      error,
      report: null,
      hydratingError: undefined,
      reportError: undefined,
      lastSyncedAt: syncedAt,
    };
    if (snapshot.status !== 'failed' && snapshot.status !== 'cancelled') delete next.error;
    return { accepted: true, entry: next, terminalTransition: true, needsReport: incomingStatus === 'succeeded' };
  }

  if (!incomingActive) return { accepted: false, entry };

  // Same-epoch active snapshot.
  let nextStatus: AnalysisTaskStatus;
  if (entry.status === 'hydrating') nextStatus = incomingStatus;
  else if (entry.status === 'running' && incomingStatus === 'queued') nextStatus = 'running';
  else if (entry.status === 'queued' && incomingStatus === 'running') nextStatus = 'running';
  else nextStatus = incomingStatus;

  const fields = snapshotFields(entry, snapshot);
  if (nextStatus === 'running' && fields.queuePosition === undefined) delete fields.queuePosition;
  const next: AnalysisTaskEntry = {
    ...entry,
    ...fields,
    status: nextStatus,
    phase: entry.phase === 'hydrating' || entry.phase === 'hydrating-error' ? 'live' : entry.phase,
    revision: entry.revision + 1,
    error: undefined,
    hydratingError: undefined,
    lastSyncedAt: syncedAt,
  };
  if (entry.progress !== undefined || next.progress !== undefined) {
    // keep progress; never default to 0 when both are unknown
    const progress = maxProgress(entry.progress, next.progress);
    if (progress !== undefined) next.progress = progress;
  }
  if (!sameState(entry, next)) return { accepted: true, entry: next };
  // No meaningful state change: update sync time only, keep the revision stable so in-flight
  // responses for the current revision are not invalidated by duplicate snapshots.
  const quiet: AnalysisTaskEntry = { ...entry, lastSyncedAt: syncedAt };
  return { accepted: true, entry: quiet };
}

export function taskViewOf(entry: AnalysisTaskEntry | null | undefined, extra: { submitting?: boolean } = {}): AnalysisTaskView | null {
  if (!entry) return null;
  return {
    analysisId: entry.analysisId,
    tenderId: entry.tenderId,
    status: entry.status,
    phase: entry.phase,
    ...(entry.progress === undefined ? {} : { progress: entry.progress }),
    ...(entry.stage ? { stage: entry.stage } : {}),
    ...(entry.message !== undefined ? { message: entry.message } : {}),
    ...(entry.updatedAt ? { updatedAt: entry.updatedAt } : {}),
    ...(entry.queuePosition === undefined ? {} : { queuePosition: entry.queuePosition }),
    ...(entry.etaSeconds === undefined ? {} : { etaSeconds: entry.etaSeconds }),
    ...(entry.etaEstimated === undefined ? {} : { etaEstimated: entry.etaEstimated }),
    ...(entry.error ? { error: entry.error } : {}),
    ...(entry.hydratingError ? { hydratingError: entry.hydratingError } : {}),
    ...(entry.reportError ? { reportError: entry.reportError } : {}),
    ...(extra.submitting ? { submitting: true } : {}),
  };
}

/** Surface-level store: entries keyed by tenderId, immutable snapshots for useSyncExternalStore. */
export class AnalysisTaskStore {
  private readonly entries = new Map<string, AnalysisTaskEntry>();
  private readonly listeners = new Set<() => void>();
  private snapshot: AnalysisTaskSnapshot = { entries: {}, version: 0 };
  private supervisor: AnalysisTaskSupervisorPort | null = null;
  private readonly now: () => number;
  private readonly maxReportCache: number;
  private readonly onCommit?: AnalysisTaskStoreOptions['onCommit'];
  private activeTenderId: string | null = null;
  private reportTouchedAt = new Map<string, number>();

  constructor(options: AnalysisTaskStoreOptions = {}) {
    this.now = options.now ?? Date.now;
    this.maxReportCache = Math.max(1, options.maxReportCache ?? 3);
    this.onCommit = options.onCommit;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = (): AnalysisTaskSnapshot => this.snapshot;

  getEntry(tenderId: string): AnalysisTaskEntry | null {
    return this.entries.get(tenderId) ?? null;
  }

  setSupervisor(supervisor: AnalysisTaskSupervisorPort | null): void {
    this.supervisor = supervisor;
  }

  /** Marks which tender's report should survive LRU eviction (the currently selected detail). */
  setActiveTender(tenderId: string | null): void {
    this.activeTenderId = tenderId;
    if (this.evictReports()) {
      this.snapshot = { entries: Object.fromEntries(this.entries), version: this.snapshot.version + 1 };
      for (const listener of [...this.listeners]) listener();
    }
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  private commit(tenderId: string, entry: AnalysisTaskEntry | null, reason: string): AnalysisTaskEntry | null {
    const previous = this.entries.get(tenderId) ?? null;
    if (entry) {
      this.entries.set(tenderId, entry);
      if (entry.report) this.reportTouchedAt.set(tenderId, this.now());
    } else {
      this.entries.delete(tenderId);
      this.reportTouchedAt.delete(tenderId);
    }
    this.evictReports();
    this.snapshot = {
      entries: Object.fromEntries(this.entries),
      version: this.snapshot.version + 1,
    };
    this.onCommit?.(entry, previous, reason);
    for (const listener of [...this.listeners]) listener();
    return entry ? this.entries.get(tenderId) ?? entry : null;
  }

  private evictReports(): boolean {
    const holders = [...this.entries.values()].filter((entry) => Boolean(entry.report));
    if (holders.length <= this.maxReportCache) return false;
    const keep = new Set<string>();
    if (this.activeTenderId && this.entries.get(this.activeTenderId)?.report) keep.add(this.activeTenderId);
    const ordered = holders
      .filter((entry) => !keep.has(entry.tenderId))
      .sort((a, b) => (this.reportTouchedAt.get(b.tenderId) ?? 0) - (this.reportTouchedAt.get(a.tenderId) ?? 0));
    for (const entry of ordered) {
      if (keep.size >= this.maxReportCache) break;
      keep.add(entry.tenderId);
    }
    let changed = false;
    for (const entry of holders) {
      if (keep.has(entry.tenderId)) continue;
      if (this.entries.get(entry.tenderId) === entry) {
        const next: AnalysisTaskEntry = { ...entry, report: null, revision: entry.revision + 1 };
        this.entries.set(entry.tenderId, next);
        this.reportTouchedAt.delete(entry.tenderId);
        changed = true;
      }
    }
    return changed;
  }

  /**
   * Begin (or keep) a hydrating entry for a team tender. A different analysisId or version replaces
   * the old entry (and aborts its subscription). Same entry keeps its known progress untouched.
   */
  beginHydrate(tenderId: string, summary: AnalysisSummary): AnalysisTaskEntry {
    this.supervisor?.resume();
    const existing = this.entries.get(tenderId);
    if (existing && existing.analysisId === summary.analysisId && existing.tenderVersion === summary.version) {
      if (existing.phase === 'hydrating-error' && existing.status === 'hydrating') {
        return this.commit(tenderId, { ...existing, phase: 'hydrating', hydratingError: undefined, revision: existing.revision }, 'hydrate-retry')!;
      }
      return existing;
    }
    if (existing) this.supervisor?.abort(tenderId);
    const entry = makeEntry({
      tenderId,
      analysisId: summary.analysisId,
      tenderVersion: summary.version,
      status: 'hydrating',
      phase: 'hydrating',
    });
    return this.commit(tenderId, entry, 'hydrate')!;
  }

  /** Plan-compatible alias for beginHydrate. */
  hydrateFromSummary(tenderId: string, summary: AnalysisSummary): AnalysisTaskEntry {
    return this.beginHydrate(tenderId, summary);
  }

  /** Merge a `/status`, SSE, cancel or create-derived snapshot. */
  mergeStatusSnapshot(tenderId: string, snapshot: AnalysisProgress, options: MergeOptions = {}): MergeResult {
    const entry = this.entries.get(tenderId);
    if (!entry) return { accepted: false, entry: null };
    const result = mergeTaskSnapshot(entry, snapshot, options, this.nowIso());
    if (!result.accepted || !result.entry) return { accepted: false, entry };
    if (sameState(entry, result.entry)) {
      // Keep lastSyncedAt updated without bumping revision.
      const quiet = this.commit(tenderId, result.entry, `merge:${options.source ?? 'status'}`)!;
      return { ...result, entry: quiet };
    }
    const committed = this.commit(tenderId, result.entry, `merge:${options.source ?? 'status'}`)!;
    return { ...result, entry: committed };
  }

  /** Explicitly set the UI phase (reconnecting/polling/live) without changing task status/progress. */
  setPhase(tenderId: string, phase: AnalysisTaskPhase): void {
    const entry = this.entries.get(tenderId);
    if (!entry || entry.phase === phase) return;
    if (isTerminalStatus(entry.status) && phase !== 'terminal') return;
    this.commit(tenderId, { ...entry, phase }, 'phase');
  }

  /** Hydrate `/status` failed (network/5xx/timeout): keep everything known, expose a retryable error. */
  hydrateFailed(tenderId: string, message: string, options: { requestEpoch?: number } = {}): AnalysisTaskEntry | null {
    const entry = this.entries.get(tenderId);
    if (!entry) return null;
    if (options.requestEpoch !== undefined && options.requestEpoch !== entry.runEpoch) return entry;
    if (isTerminalStatus(entry.status)) return entry;
    return this.commit(tenderId, { ...entry, phase: 'hydrating-error', hydratingError: message }, 'hydrate-failed');
  }

  setReportNeeded(tenderId: string): void {
    void tenderId;
    // Report refresh is always re-issued on hydrate; the refresh is driven by the supervisor.
  }

  /** Plan-compatible alias for setReportNeeded. */
  markReportNeeded(tenderId: string): void {
    this.setReportNeeded(tenderId);
  }

  setReportError(tenderId: string, message: string): void {
    const entry = this.entries.get(tenderId);
    if (!entry) return;
    this.commit(tenderId, { ...entry, reportError: message }, 'report-error');
  }

  /**
   * Attach a report fetched from the platform. Built-in validation: report.status must be
   * `succeeded` and it must match the FRESH detail target (`analysisMatchesTarget` with the latest
   * getTender result, not a stale list row). Invalid reports are never stored.
   */
  attachReport(
    tenderId: string,
    report: Analysis,
    target: AnalysisTaskTarget,
    options: { requestEpoch?: number; expectedRevision?: number } = {},
  ): AttachReportResult {
    const entry = this.entries.get(tenderId);
    if (!entry) return { ok: false, reason: 'no-entry', entry: null };
    if (options.requestEpoch !== undefined && options.requestEpoch !== entry.runEpoch) return { ok: false, reason: 'epoch-mismatch', entry };
    if (options.expectedRevision !== undefined && options.expectedRevision !== entry.revision) return { ok: false, reason: 'revision-mismatch', entry };
    if (report.status !== 'succeeded') return { ok: false, reason: 'not-succeeded', entry };
    if (target.id !== tenderId || target.analysisSummary?.analysisId !== entry.analysisId) return { ok: false, reason: 'mismatch', entry };
    if (target.analysisSummary?.version !== entry.tenderVersion) return { ok: false, reason: 'mismatch', entry };
    if (!analysisMatchesTarget(report, target)) return { ok: false, reason: 'mismatch', entry };
    const next: AnalysisTaskEntry = {
      ...entry,
      status: 'succeeded',
      phase: 'terminal',
      report,
      error: undefined,
      hydratingError: undefined,
      reportError: undefined,
      revision: entry.revision + 1,
      lastSyncedAt: this.nowIso(),
    };
    const committed = this.commit(tenderId, next, 'report')!;
    return { ok: true, entry: committed };
  }

  /**
   * Apply a createAnalysis result.
   *  - Existing active job / cached terminal result: reuse/merge, never reset progress or bump epoch.
   *  - New run: existing terminal or missing + active result, or explicitNewRun. Bumps runEpoch,
   *    clears old report/error/progress (no fabricated 0 when the create result has no progress).
   */
  beginNewRun(
    tenderId: string,
    created: CreateAnalysisResult,
    options: { requestEpoch?: number; explicitNewRun?: boolean } = {},
  ): { accepted: boolean; newRun: boolean; entry: AnalysisTaskEntry | null } {
    this.supervisor?.resume();
    if (!created || created.tenderId !== tenderId) return { accepted: false, newRun: false, entry: this.entries.get(tenderId) ?? null };
    const existing = this.entries.get(tenderId) ?? null;
    if (existing && options.requestEpoch !== undefined && existing.runEpoch !== options.requestEpoch) {
      return { accepted: false, newRun: false, entry: existing };
    }
    const incoming = created.status;
    const incomingActive = isActiveAnalysisStatus(incoming);
    const base = {
      tenderId,
      analysisId: created.analysisId,
      tenderVersion: created.tenderVersion,
    };
    if (!existing || existing.analysisId !== created.analysisId || existing.tenderVersion !== created.tenderVersion) {
      if (existing) this.supervisor?.abort(tenderId);
      const status: AnalysisTaskStatus = incoming;
      const error = normalizeTaskError(status, undefined);
      const entry: AnalysisTaskEntry = {
        ...makeEntry({ tenderId, analysisId: created.analysisId, tenderVersion: created.tenderVersion, status, phase: incomingActive ? 'live' : 'terminal', error }),
        ...(created.etaSeconds !== undefined ? { etaSeconds: created.etaSeconds } : {}),
      };
      return { accepted: true, newRun: true, entry: this.commit(tenderId, entry, 'create') };
    }

    const existingTerminal = isTerminalStatus(existing.status);
    const newRun = incomingActive && (existingTerminal || options.explicitNewRun === true);
    if (newRun) {
      this.supervisor?.abort(tenderId);
      const entry: AnalysisTaskEntry = {
        ...makeEntry({
          tenderId: base.tenderId,
          analysisId: base.analysisId,
          tenderVersion: base.tenderVersion,
          status: incoming,
          phase: 'live',
          runEpoch: existing.runEpoch + 1,
          revision: existing.revision + 1,
        }),
        ...(created.etaSeconds !== undefined ? { etaSeconds: created.etaSeconds } : {}),
        lastSyncedAt: this.nowIso(),
      };
      return { accepted: true, newRun: true, entry: this.commit(tenderId, entry, 'new-run') };
    }

    // Reuse/merge: keep existing epoch, progress and report. Only move hydrating→active or merge status.
    if (isActiveAnalysisStatus(incoming)) {
      let nextStatus: AnalysisTaskStatus = existing.status;
      if (existing.status === 'hydrating') nextStatus = incoming;
      else if (existing.status === 'queued' && incoming === 'running') nextStatus = 'running';
      else if (existing.status === 'running' && incoming === 'queued') nextStatus = 'running';
      else if (existing.status === 'failed' || existing.status === 'cancelled') nextStatus = incoming;
      else if (existing.status === 'succeeded') nextStatus = existing.status;
      const changed = nextStatus !== existing.status || (existing.phase === 'hydrating' || existing.phase === 'hydrating-error');
      if (!changed) return { accepted: true, newRun: false, entry: existing };
      const next: AnalysisTaskEntry = {
        ...existing,
        status: nextStatus,
        phase: existing.status === 'hydrating' || existing.phase === 'hydrating-error' ? 'live' : existing.phase,
        error: undefined,
        hydratingError: undefined,
        revision: existing.revision + 1,
        ...(created.etaSeconds !== undefined ? { etaSeconds: created.etaSeconds } : {}),
        lastSyncedAt: this.nowIso(),
      };
      return { accepted: true, newRun: false, entry: this.commit(tenderId, next, 'create-reuse') };
    }

    // Cached terminal result from create: never treat as a new run; apply terminal status if it
    // matches/advances an existing terminal entry, otherwise keep existing state.
    if (isTerminalStatus(incoming)) {
      if (existingTerminal && existing.status === incoming) return { accepted: true, newRun: false, entry: existing };
      if (existingTerminal || existing.status === 'hydrating') {
        const next: AnalysisTaskEntry = {
          ...existing,
          status: incoming,
          phase: 'terminal',
          error: normalizeTaskError(incoming, undefined),
          report: incoming === 'succeeded' ? existing.report ?? null : null,
          revision: existing.revision + 1,
          lastSyncedAt: this.nowIso(),
        };
        return { accepted: true, newRun: false, entry: this.commit(tenderId, next, 'create-terminal') };
      }
      return { accepted: true, newRun: false, entry: existing };
    }
    return { accepted: true, newRun: false, entry: existing };
  }

  /** Apply a cancel response by tenderId/analysisId with captured epoch/revision; does not depend on selection. */
  cancelRequested(
    tenderId: string,
    snapshot: AnalysisProgress,
    options: { requestEpoch?: number; expectedRevision?: number } = {},
  ): MergeResult {
    const result = this.mergeStatusSnapshot(tenderId, snapshot, {
      requestEpoch: options.requestEpoch,
      expectedRevision: options.expectedRevision,
      fresh: false,
      source: 'cancel',
    });
    if (result.accepted && result.entry?.status === 'cancelled') this.supervisor?.abort(tenderId);
    return result;
  }

  /** Release one tender's entry and abort its subscription/timers (404/403/version change/job deleted). */
  release(tenderId: string): void {
    const existing = this.entries.get(tenderId) ?? null;
    if (!existing) {
      this.supervisor?.abort(tenderId);
      return;
    }
    this.supervisor?.abort(tenderId);
    this.commit(tenderId, null, 'release');
  }

  /** Abort the subscription/timers for one tender without dropping its known state. */
  suspendTender(tenderId: string): void {
    this.supervisor?.abort(tenderId);
  }

  /**
   * Surface unmount / StrictMode cleanup: abort subscriptions and clear every timer, keep the
   * entries so a subsequent hydrate (StrictMode remount) can reactivate without losing known progress.
   */
  dispose(): void {
    this.supervisor?.dispose();
  }

  /** Account switch (§3.8): abort all work AND drop every old-account task/report entry. */
  resetForAccountSwitch(): void {
    this.supervisor?.dispose();
    this.entries.clear();
    this.reportTouchedAt.clear();
    this.activeTenderId = null;
    this.snapshot = { entries: {}, version: this.snapshot.version + 1 };
    for (const listener of [...this.listeners]) listener();
  }
}
