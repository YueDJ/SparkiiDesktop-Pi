import { normalizeTenderDelta } from '@sparkii/connectors';
import type { RadarCapabilityProbe, RadarCapabilitySnapshot } from './radar-capability-probe.js';
import type { RadarCacheChangedEvent, RadarLifecycleService, RadarSyncState } from './radar-lifecycle-service.js';
import type { RadarAccountResolution } from './tender-radar-account.js';

export type RadarSyncStatus =
  | 'syncing'
  | 'synced'
  | 'offline_stale'
  | 'auth_required'
  | 'forbidden'
  | 'rebuilding'
  | 'identity_unconfirmed'
  | 'capability_unknown'
  | 'rate_limited'
  | 'validation_error'
  | 'legacy';

export type RadarSyncReason = 'startup' | 'foreground' | 'manual' | 'timer' | 'online' | 'retry';

export interface RadarSyncStatusView {
  epoch: number;
  status: RadarSyncStatus;
  lastSyncedAt: number | null;
  lastFullSyncAt?: number | null;
  errorCode: string | null;
  retryAfterMs?: number;
  rebuilding?: boolean;
  generation?: number;
  retryAttempt?: number;
  nextRetryAt?: number | null;
}

export interface RadarSyncResult {
  ok: boolean;
  status: RadarSyncStatus;
  epoch: number;
  lastSyncedAt: number | null;
  errorCode?: string | null;
  retryAfterMs?: number;
  retryScheduled?: boolean;
  nextRetryAt?: number | null;
  skipped?: string;
  pages?: number;
  itemsAccepted?: number;
  removedApplied?: number;
  removedIgnored?: number;
  statusView?: RadarSyncStatusView;
}

export interface RadarSyncRequestInput {
  method: 'GET';
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export type RadarSyncRequestResult =
  | { ok: true; status: number; headers?: Record<string, string>; data: unknown }
  | {
      ok: false;
      status?: number;
      headers?: Record<string, string>;
      error: { code: string; message?: string; retryAfterMs?: number; current?: unknown };
    };

export type RadarSyncRequester = (input: RadarSyncRequestInput) => Promise<RadarSyncRequestResult>;

export interface RadarSyncScheduler {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface RadarSyncCoordinatorOptions {
  lifecycle: RadarLifecycleService;
  capabilities: RadarCapabilityProbe;
  resolveAccount: () => RadarAccountResolution;
  request: RadarSyncRequester;
  /** Delete one account's attachment BYTES (and index only on success) for read-GET 403 revocation. */
  clearAccountAttachmentBytes?: (accountKey: string, reason: string) => Promise<void | { ok?: boolean; failedCount?: number; failureCodes?: Record<string, number> }> | void;
  /** Manual/foreground trigger may re-probe /v1/me when capability state is still unknown. */
  reprobeCapabilities?: (accountKey: string) => Promise<RadarCapabilitySnapshot | void> | void;
  now?: () => number;
  scheduler?: RadarSyncScheduler;
  /** Production deterministic first-tick offset (60s..180s); omitted keeps legacy intervalMs. */
  initialPeriodicDelayMs?: number;
  /** Test/injection seam for cooperative yielding inside drain/event batching. */
  yieldToMain?: () => Promise<void>;
  log?: (level: 'info' | 'warn' | 'error', msg: string, ctx?: Record<string, unknown>) => void;
}

export const RADAR_SYNC_ARCHIVE_STATE = 'all';
export const RADAR_SYNC_INCLUDE_REJECT = 0;
export const RADAR_SYNC_LIMIT = 100;
export const RADAR_SYNC_MAX_PAGES = 1000;
export const RADAR_SYNC_FOREGROUND_STALE_MS = 60_000;
export const RADAR_SYNC_AUTO_COOLDOWN_MS = 30_000;
export const RADAR_SYNC_INTERVAL_MS = 300_000;
export const RADAR_SYNC_INCREMENTAL_RETRY_DELAYS = [30_000, 120_000, 600_000] as const;
export const RADAR_SYNC_REBUILD_RETRY_DELAYS = [30_000, 120_000] as const;

const FORBIDDEN_CODES = new Set(['FORBIDDEN', 'ACCESS_DISABLED', 'PLATFORM_ACCESS_DISABLED']);
const AUTH_CODES = new Set(['AUTHENTICATION_REQUIRED', 'PLATFORM_SESSION_EXPIRED']);
const NETWORK_CODES = new Set([
  'TRANSPORT_ERROR', 'TIMEOUT', 'CONNECTOR_IO', 'CONNECTOR_ERROR', 'HTTP_ERROR',
  'SERVICE_UNAVAILABLE', 'INTERNAL_ERROR', 'SOURCE_UNAVAILABLE',
]);
const BACKOFF_CODES = new Set([
  ...NETWORK_CODES, 'RATE_LIMITED', 'QUOTA_EXCEEDED', 'TIMEOUT', 'ABORTED', 'CANCELLED',
]);
const isBackoffErrorCode = (code: string | null | undefined): boolean => Boolean(code && BACKOFF_CODES.has(code));

const defaultScheduler: RadarSyncScheduler = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const handle = globalThis.setTimeout(fn, ms);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  },
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

interface RetryState {
  attemptsUsed: number;
  mode: 'incremental' | 'rebuild';
  timer?: unknown;
  nextRetryAt?: number;
}

type DrainOutcome =
  | { kind: 'done'; pages: number; itemsAccepted: number; removedApplied: number; removedIgnored: number; lastSyncedAt: number | null; notModified?: boolean }
  | { kind: 'token_invalid' }
  | { kind: 'aborted' }
  | {
      kind: 'failure';
      status: RadarSyncStatus;
      errorCode: string;
      retryable: boolean;
      retryAfterMs?: number;
    };

function parseRetryAfterHeader(headers: Record<string, string> | undefined): number | undefined {
  if (!headers) return undefined;
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === 'retry-after');
  if (!key) return undefined;
  const raw = headers[key];
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 30_000);
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(0, Math.min(date - Date.now(), 30_000)) : undefined;
}

function envelopeOf(data: unknown): { code?: string; message?: string } {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
  const error = (data as { error?: unknown }).error;
  if (!error || typeof error !== 'object' || Array.isArray(error)) return {};
  const source = error as { code?: unknown; message?: unknown };
  return {
    ...(typeof source.code === 'string' && source.code ? { code: source.code } : {}),
    ...(typeof source.message === 'string' && source.message ? { message: source.message } : {}),
  };
}

function errorCodeFrom(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && code ? code : undefined;
}

export class RadarSyncCoordinator {
  private readonly lifecycle: RadarLifecycleService;
  private readonly capabilities: RadarCapabilityProbe;
  private readonly resolveAccount: () => RadarAccountResolution;
  private readonly request: RadarSyncRequester;
  private readonly clearAccountAttachmentBytes?: (accountKey: string, reason: string) => Promise<void | { ok?: boolean; failedCount?: number; failureCodes?: Record<string, number> }> | void;
  private readonly reprobeCapabilities?: (accountKey: string) => Promise<RadarCapabilitySnapshot | void> | void;
  private readonly scheduler: RadarSyncScheduler;
  private readonly initialPeriodicDelayMs?: number;
  private readonly yieldToMain: () => Promise<void>;
  private readonly log?: (level: 'info' | 'warn' | 'error', msg: string, ctx?: Record<string, unknown>) => void;
  private readonly inflight = new Map<string, Promise<RadarSyncResult>>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly retryStates = new Map<string, RetryState>();
  private readonly lastAutoTriggerAt = new Map<string, number>();
  private readonly lastEpochByAccount = new Map<string, number>();
  private epochCounter = 0;
  private currentEpoch = 0;
  private visible = true;
  private periodicTimer?: unknown;
  private disposed = false;

  constructor(options: RadarSyncCoordinatorOptions) {
    this.lifecycle = options.lifecycle;
    this.capabilities = options.capabilities;
    this.resolveAccount = options.resolveAccount;
    this.request = options.request;
    this.clearAccountAttachmentBytes = options.clearAccountAttachmentBytes;
    this.reprobeCapabilities = options.reprobeCapabilities;
    this.scheduler = options.scheduler ?? {
      now: options.now ?? defaultScheduler.now,
      setTimeout: defaultScheduler.setTimeout,
      clearTimeout: defaultScheduler.clearTimeout,
    };
    this.initialPeriodicDelayMs = options.initialPeriodicDelayMs;
    this.yieldToMain = options.yieldToMain ?? (() => new Promise<void>((resolve) => setImmediate(resolve)));
    this.log = options.log;
  }

  // ── public trigger surface ───────────────────────────────────────────────

  sync(reason: RadarSyncReason = 'manual', opts: { visible?: boolean } = {}, internal: { skipReprobe?: boolean } = {}): Promise<RadarSyncResult> {
    const resolved = this.resolveAccount();
    if (resolved.state === 'unconfirmed') {
      const view = this.statusView(undefined, { status: 'identity_unconfirmed', epoch: this.currentEpoch });
      this.emitStatus(view);
      return Promise.resolve({ ok: false, status: 'identity_unconfirmed', epoch: view.epoch, lastSyncedAt: null, errorCode: null, skipped: 'identity_unconfirmed', statusView: view });
    }
    if (resolved.state === 'local') {
      const view = this.statusView(undefined, { status: 'legacy', epoch: this.currentEpoch });
      return Promise.resolve({ ok: true, status: 'legacy', epoch: view.epoch, lastSyncedAt: null, errorCode: null, skipped: 'local', statusView: view });
    }
    const accountKey = resolved.accountKey;
    const running = this.inflight.get(accountKey);
    if (running) return running;

    const capability = this.capabilities.snapshot(accountKey);
    if (capability.state === 'capability_unknown') {
      const canReprobe = !internal.skipReprobe && (reason === 'manual' || reason === 'foreground') && Boolean(this.reprobeCapabilities);
      if (canReprobe) {
        return Promise.resolve(this.reprobeCapabilities!(accountKey)).then(
          () => this.sync(reason, opts, { ...internal, skipReprobe: true }),
          () => this.sync(reason, opts, { ...internal, skipReprobe: true }),
        );
      }
      const view = this.statusView(accountKey, { status: 'capability_unknown', capability });
      this.emitStatus(view);
      return Promise.resolve({ ok: false, status: 'capability_unknown', epoch: view.epoch, lastSyncedAt: view.lastSyncedAt, errorCode: null, skipped: 'capability_unknown', statusView: view });
    }
    if (capability.state === 'legacy' || capability.enabled.delta !== true) {
      const view = this.statusView(accountKey, { status: 'legacy', capability });
      this.emitStatus(view);
      return Promise.resolve({ ok: true, status: 'legacy', epoch: view.epoch, lastSyncedAt: view.lastSyncedAt, errorCode: null, skipped: 'legacy', statusView: view });
    }

    const now = this.scheduler.now();
    const state = this.lifecycle.getSyncState(accountKey);
    const visible = opts.visible ?? this.visible;
    const skip = this.precheck(accountKey, reason, state, now, visible);
    if (skip) {
      return Promise.resolve({
        ok: false, status: this.deriveStatus(accountKey, state), epoch: this.lastEpochByAccount.get(accountKey) ?? this.currentEpoch,
        lastSyncedAt: state?.lastSyncedAt ?? null, errorCode: state?.lastErrorCode ?? null, skipped: skip,
      });
    }

    const epoch = ++this.epochCounter;
    this.currentEpoch = epoch;
    this.lastEpochByAccount.set(accountKey, epoch);
    this.lastAutoTriggerAt.set(accountKey, now);
    if (reason !== 'retry') {
      this.clearRetryTimer(accountKey);
      this.retryStates.set(accountKey, { attemptsUsed: 0, mode: state && state.rebuilding === 0 && state.syncToken ? 'incremental' : 'rebuild' });
    } else if (!this.retryStates.has(accountKey)) {
      this.retryStates.set(accountKey, { attemptsUsed: 0, mode: state && state.rebuilding === 0 && state.syncToken ? 'incremental' : 'rebuild' });
    }

    const task = this.runSync(accountKey, reason, epoch)
      .catch((error: unknown): RadarSyncResult => {
        const code = errorCodeFrom(error) ?? 'SYNC_FAILED';
        this.lifecycle.recordSyncError(accountKey, code);
        const view = this.statusView(accountKey);
        this.emitStatus(view);
        return { ok: false, status: view.status, epoch, lastSyncedAt: view.lastSyncedAt, errorCode: code, statusView: view };
      })
      .finally(() => {
        if (this.inflight.get(accountKey) === task) this.inflight.delete(accountKey);
      });
    this.inflight.set(accountKey, task);
    return task;
  }

  private precheck(accountKey: string, reason: RadarSyncReason, state: RadarSyncState | undefined, now: number, visible: boolean): string | undefined {
    const errorCode = state?.lastErrorCode ?? null;
    const isForbidden = Boolean(errorCode && FORBIDDEN_CODES.has(errorCode));
    const isAuth = Boolean(errorCode && AUTH_CODES.has(errorCode));
    const lastSyncedAt = state?.lastSyncedAt ?? null;
    const stale = lastSyncedAt === null || now - lastSyncedAt >= RADAR_SYNC_FOREGROUND_STALE_MS;

    if (reason === 'manual') return undefined;
    if (reason === 'retry') return undefined;
    if (isAuth) return 'auth_required';
    if (isForbidden && reason !== 'foreground') return 'forbidden';
    if (reason === 'foreground') {
      if (!visible) return 'hidden';
      if (state?.rebuilding === 1) return 'rebuilding';
      if (!stale) return 'fresh';
    }
    if (reason === 'startup') {
      // A persisted offline/5xx/429 failure is exhausted automatic backoff: only manual/foreground reset it.
      // A persisted rebuilding=1 still gets its restart first-full (design §3.3).
      if (errorCode && isBackoffErrorCode(errorCode) && state?.rebuilding !== 1) return 'backoff';
    }
    if (reason === 'timer') {
      if (!visible) return 'hidden';
      if (state?.rebuilding === 1) return 'rebuilding';
      // Timer pauses during any failed/backoff state; retries are exclusively owned by the retry scheduler.
      if (errorCode) return 'backoff';
    }
    if (reason === 'online') {
      if (!stale) return 'fresh';
      // Network recovery is a fresh recovery trigger: bypass 30s auto cooldown when stale.
      return undefined;
    }
    const lastAuto = this.lastAutoTriggerAt.get(accountKey) ?? 0;
    if (lastAuto > 0 && now - lastAuto < RADAR_SYNC_AUTO_COOLDOWN_MS) return 'cooldown';
    return undefined;
  }

  async notifyForeground(opts: { visible?: boolean } = {}): Promise<RadarSyncResult> {
    return this.sync('foreground', opts);
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
  }

  isVisible(): boolean {
    return this.visible;
  }

  async notifyOnline(): Promise<RadarSyncResult> {
    // Do NOT clear backoff before precheck: if online is skipped (fresh) the pending retry timer must remain.
    // Retry state is reset inside sync() only when a run actually starts.
    return this.sync('online');
  }

  startPeriodicTimer(intervalMs = RADAR_SYNC_INTERVAL_MS, opts: { initialDelayMs?: number } = {}): () => void {
    const stop = (): void => {
      if (this.periodicTimer !== undefined) {
        this.scheduler.clearTimeout(this.periodicTimer);
        this.periodicTimer = undefined;
      }
    };
    const safeInterval = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : RADAR_SYNC_INTERVAL_MS;
    const requestedFirst = opts.initialDelayMs ?? this.initialPeriodicDelayMs ?? safeInterval;
    const firstDelay = Number.isFinite(requestedFirst) && requestedFirst >= 0 ? requestedFirst : safeInterval;
    const tick = (): void => {
      if (this.disposed) return;
      void this.sync('timer').catch(() => undefined);
      this.periodicTimer = this.scheduler.setTimeout(tick, safeInterval);
    };
    stop();
    this.periodicTimer = this.scheduler.setTimeout(tick, firstDelay);
    return stop;
  }

  /** Abort in-flight sync/requests and clear retry timers (account switch/logout/dispose). */
  abortAll(): void {
    this.currentEpoch = ++this.epochCounter;
    for (const controller of this.controllers.values()) controller.abort();
    this.controllers.clear();
    for (const accountKey of [...this.retryStates.keys()]) this.clearRetryTimer(accountKey);
    this.retryStates.clear();
    this.inflight.clear();
    this.lastAutoTriggerAt.clear();
  }

  dispose(): void {
    this.disposed = true;
    if (this.periodicTimer !== undefined) {
      this.scheduler.clearTimeout(this.periodicTimer);
      this.periodicTimer = undefined;
    }
    this.abortAll();
  }

  /** Renderer-safe status view for the current account (never contains accountKey/userId). */
  getStatus(): RadarSyncStatusView {
    const resolved = this.resolveAccount();
    if (resolved.state === 'unconfirmed') return this.statusView(undefined, { status: 'identity_unconfirmed', epoch: this.currentEpoch });
    if (resolved.state === 'local') return this.statusView(undefined, { status: 'legacy', epoch: this.currentEpoch });
    const view = this.statusView(resolved.accountKey);
    if (this.inflight.has(resolved.accountKey) && view.status !== 'forbidden' && view.status !== 'auth_required') {
      const state = this.lifecycle.getSyncState(resolved.accountKey);
      if (state?.rebuilding === 1) return { ...view, status: 'rebuilding' };
      return { ...view, status: 'syncing' };
    }
    return view;
  }

  // ── main run ─────────────────────────────────────────────────────────────

  private async runSync(accountKey: string, reason: RadarSyncReason, epoch: number): Promise<RadarSyncResult> {
    const controller = new AbortController();
    this.controllers.set(accountKey, controller);
    const isCurrent = (): boolean => !controller.signal.aborted && this.currentEpoch === epoch && this.lastEpochByAccount.get(accountKey) === epoch;

    // syncing status first (state before beginFullSync so first full shows rebuilding afterwards)
    const initialView = this.statusView(accountKey, { status: 'syncing', epoch });
    this.emitStatus(initialView);

    try {
      if (!isCurrent()) return this.abortedResult(accountKey, epoch);
      const state = this.lifecycle.getSyncState(accountKey) ?? this.lifecycle.ensureSyncState(accountKey);
      let full = state.rebuilding === 1 || !state.syncToken;
      let generation = full ? this.lifecycle.beginFullSync(accountKey) : state.generation;
      if (full) {
        const retryState = this.retryStates.get(accountKey);
        if (retryState) retryState.mode = 'rebuild';
      }
      let since: string | undefined = full ? undefined : state.syncToken ?? undefined;

      let outcome = await this.drain(accountKey, controller, { full, generation, since, isCurrent });

      if (outcome.kind === 'token_invalid' && !full) {
        // No old-token retry loop: clear cloud metadata cache atomically, then one first-full rebuild.
        const nextGeneration = this.lifecycle.clearAccountMetadataCache(accountKey, { includeAttachmentIndex: true });
        this.lifecycle.recordSyncError(accountKey, 'SYNC_TOKEN_INVALID', { at: this.scheduler.now() });
        const retryState = this.retryStates.get(accountKey);
        if (retryState) { retryState.attemptsUsed = 0; retryState.mode = 'rebuild'; }
        const rebuildingView = this.statusView(accountKey, { status: 'rebuilding', epoch, errorCode: 'SYNC_TOKEN_INVALID' });
        this.emitStatus(rebuildingView);
        full = true;
        generation = nextGeneration;
        since = undefined;
        if (!isCurrent()) return this.abortedResult(accountKey, epoch);
        outcome = await this.drain(accountKey, controller, { full, generation, since, isCurrent });
      }
      if (outcome.kind === 'token_invalid') {
        outcome = { kind: 'failure', status: 'validation_error', errorCode: 'SYNC_TOKEN_INVALID', retryable: false };
      }

      if (outcome.kind === 'aborted') return this.abortedResult(accountKey, epoch);
      if (outcome.kind === 'done') {
        this.clearRetryTimer(accountKey);
        const retryState = this.retryStates.get(accountKey);
        if (retryState) retryState.attemptsUsed = 0;
        const view = this.statusView(accountKey, { status: 'synced', epoch, lastSyncedAt: outcome.lastSyncedAt, errorCode: null });
        this.emitStatus(view);
        return {
          ok: true,
          status: 'synced',
          epoch,
          lastSyncedAt: outcome.lastSyncedAt,
          errorCode: null,
          pages: outcome.pages,
          itemsAccepted: outcome.itemsAccepted,
          removedApplied: outcome.removedApplied,
          removedIgnored: outcome.removedIgnored,
          statusView: view,
        };
      }

      // failure path
      if (outcome.status === 'forbidden') {
        const current = this.resolveAccount();
        if (current.state !== 'confirmed' || current.accountKey !== accountKey) return this.abortedResult(accountKey, epoch);
        await this.enterForbidden(accountKey, outcome.errorCode, { abortActive: false });
        const view = this.statusView(accountKey, { status: 'forbidden', epoch, errorCode: outcome.errorCode });
        this.emitStatus(view);
        return { ok: false, status: 'forbidden', epoch, lastSyncedAt: view.lastSyncedAt, errorCode: outcome.errorCode, statusView: view };
      }
      this.lifecycle.recordSyncError(accountKey, outcome.errorCode, { at: this.scheduler.now() });
      if (outcome.status === 'auth_required' || outcome.status === 'validation_error') {
        this.clearRetryTimer(accountKey);
      }
      let retryScheduled = false;
      let nextRetryAt: number | null = null;
      let retryAttempt: number | undefined;
      if (outcome.retryable) {
        const scheduled = this.scheduleRetry(accountKey, full ? 'rebuild' : 'incremental', outcome.retryAfterMs, epoch);
        retryScheduled = scheduled.scheduled;
        nextRetryAt = scheduled.nextRetryAt ?? null;
        retryAttempt = scheduled.attempt;
      }
      const finalStatus: RadarSyncStatus = outcome.status === 'auth_required'
        || outcome.status === 'validation_error'
        || outcome.status === 'rate_limited'
        ? outcome.status
        : full ? 'rebuilding' : outcome.status;
      const view = this.statusView(accountKey, {
        status: finalStatus,
        epoch,
        errorCode: outcome.errorCode,
        ...(outcome.retryAfterMs !== undefined ? { retryAfterMs: outcome.retryAfterMs } : {}),
        ...(retryAttempt !== undefined ? { retryAttempt } : {}),
        ...(nextRetryAt !== null ? { nextRetryAt } : {}),
      });
      this.emitStatus(view);
      return {
        ok: false,
        status: view.status,
        epoch,
        lastSyncedAt: view.lastSyncedAt,
        errorCode: outcome.errorCode,
        ...(outcome.retryAfterMs !== undefined ? { retryAfterMs: outcome.retryAfterMs } : {}),
        retryScheduled,
        nextRetryAt,
        statusView: view,
      };
    } finally {
      if (this.controllers.get(accountKey) === controller) this.controllers.delete(accountKey);
    }
  }

  private abortedResult(accountKey: string, epoch: number): RadarSyncResult {
    const view = this.statusView(accountKey, { epoch });
    return {
      ok: false, status: view.status, epoch, lastSyncedAt: view.lastSyncedAt,
      errorCode: view.errorCode, skipped: 'aborted', statusView: view,
    };
  }

  private async drain(
    accountKey: string,
    controller: AbortController,
    ctx: {
      full: boolean;
      generation: number;
      since?: string;
      isCurrent: () => boolean;
    },
  ): Promise<DrainOutcome> {
    let since = ctx.since;
    let pages = 0;
    let itemsAccepted = 0;
    let removedApplied = 0;
    let removedIgnored = 0;
    const capability = this.capabilities.snapshot(accountKey);
    const lifecycleWindow = capability.state === 'ready' && capability.enabled.lifecycle === true;
    for (;;) {
      if (!ctx.isCurrent()) return { kind: 'aborted' };
      pages += 1;
      const query: Record<string, string | number | boolean | undefined> = {
        // lifecycle=false: omit the new archiveState/includeReject window so the server defaults to active.
        ...(lifecycleWindow ? { archiveState: RADAR_SYNC_ARCHIVE_STATE, includeReject: RADAR_SYNC_INCLUDE_REJECT } : {}),
        limit: RADAR_SYNC_LIMIT,
        ...(since ? { since } : {}),
      };
      let raw: RadarSyncRequestResult;
      try {
        raw = await this.request({
          method: 'GET',
          path: '/v1/tenders/delta',
          query,
          signal: controller.signal,
        });
      } catch (error) {
        if (!ctx.isCurrent()) return { kind: 'aborted' };
        const code = errorCodeFrom(error);
        const name = error && typeof error === 'object' ? String((error as { name?: unknown }).name ?? '') : '';
        if (name === 'AbortError' || name === 'TimeoutError' || code === 'ABORTED' || code === 'CANCELLED') {
          if (controller.signal.aborted) return { kind: 'aborted' };
          return { kind: 'failure', status: 'offline_stale', errorCode: 'TIMEOUT', retryable: true };
        }
        return {
          kind: 'failure',
          status: 'offline_stale',
          errorCode: code ?? 'TRANSPORT_ERROR',
          retryable: true,
        };
      }
      if (!ctx.isCurrent()) return { kind: 'aborted' };

      const normalized = this.normalizeResponse(raw);
      if (normalized.kind === 'error') {
        const failure = this.classifyError(normalized, ctx.full);
        if (failure.kind === 'token_invalid') return failure;
        return failure;
      }
      if (normalized.status === 304) {
        // Delta default must not send If-None-Match; if a server returns 304 anyway, keep token/data and only touch last_synced_at.
        const at = this.scheduler.now();
        this.lifecycle.touchSyncSyncedAt(accountKey, at);
        return { kind: 'done', pages, itemsAccepted, removedApplied, removedIgnored, lastSyncedAt: at, notModified: true };
      }
      const delta = normalizeTenderDelta(normalized.data);
      // lifecycle=false has no archive lifecycle: defensively filter archived rows and
      // archived/unarchived window-move removed entries even if a server ignores the default.
      const windowItems = lifecycleWindow ? delta.items : delta.items.filter((item) => item.archiveState !== 'archived');
      const windowRemoved = lifecycleWindow ? delta.removed : delta.removed.filter((entry) => entry.reason !== 'archived' && entry.reason !== 'unarchived');
      const applyStartedAt = Date.now();
      const applied = this.lifecycle.applyDeltaPageForCoordinator(accountKey, {
        items: windowItems,
        removed: windowRemoved,
        full: ctx.full,
        generation: ctx.generation,
        hasMore: delta.hasMore,
        syncToken: delta.syncToken,
        nextCursor: delta.nextCursor,
        now: this.scheduler.now(),
        deferEvents: true,
      });
      const applyMs = Date.now() - applyStartedAt;
      const pageEvents = applied.events ?? [];
      if (!applied.applied) {
        pageEvents.length = 0;
        return { kind: 'aborted' };
      }
      this.log?.('info', 'radar_sync_page', {
        page: pages,
        items: applied.itemsAccepted,
        removed: applied.removedApplied,
        applyMs,
      });
      if (!ctx.isCurrent()) {
        pageEvents.length = 0;
        return { kind: 'aborted' };
      }
      await this.emitPageEvents(ctx, pageEvents);
      if (!ctx.isCurrent()) return { kind: 'aborted' };
      if (applied.removedApplied > 0) {
        await this.lifecycle.whenAttachmentCleanupsSettled();
        if (!ctx.isCurrent()) return { kind: 'aborted' };
      }
      if (applied.diagnostics.length) {
        this.log?.('info', 'radar_sync_page_diagnostics', { codes: [...new Set(applied.diagnostics)] });
      }
      itemsAccepted += applied.itemsAccepted;
      removedApplied += applied.removedApplied;
      removedIgnored += applied.removedIgnored;
      if (!delta.hasMore) {
        if (!ctx.isCurrent()) return { kind: 'aborted' };
        if (!applied.committed) return { kind: 'aborted' };
        return { kind: 'done', pages, itemsAccepted, removedApplied, removedIgnored, lastSyncedAt: applied.lastSyncedAt };
      }
      if (pages >= RADAR_SYNC_MAX_PAGES) {
        this.log?.('warn', 'radar_sync_max_pages', { pages });
        return { kind: 'failure', status: 'validation_error', errorCode: 'MAX_PAGES_EXCEEDED', retryable: false };
      }
      if (!delta.nextCursor) {
        return { kind: 'failure', status: 'validation_error', errorCode: 'INVALID_DELTA_CURSOR', retryable: false };
      }
      since = delta.nextCursor;
      await this.yieldToMain();
      if (!ctx.isCurrent()) return { kind: 'aborted' };
    }
  }

  private async emitPageEvents(
    ctx: { isCurrent: () => boolean },
    events: Array<Omit<RadarCacheChangedEvent, 'type'>>,
  ): Promise<void> {
    const BATCH = 20;
    try {
      for (let i = 0; i < events.length; i += BATCH) {
        await this.yieldToMain();
        if (!ctx.isCurrent()) return;
        const end = Math.min(i + BATCH, events.length);
        for (let j = i; j < end; j += 1) {
          if (!ctx.isCurrent()) return;
          this.lifecycle.emitCacheChanged(events[j]!);
        }
      }
    } finally {
      // Drop any remaining old-account events; token already committed in the transaction is not rolled back.
      events.length = 0;
    }
  }

  private normalizeResponse(raw: RadarSyncRequestResult):
    | { kind: 'ok'; status: number; data: unknown }
    | { kind: 'error'; status: number; code: string; message?: string; retryAfterMs?: number } {
    if (raw.ok) {
      const status = typeof raw.status === 'number' ? raw.status : 200;
      if (status >= 200 && status < 300) return { kind: 'ok', status, data: raw.data };
      if (status === 304) return { kind: 'ok', status, data: raw.data };
      const envelope = envelopeOf(raw.data);
      const code = envelope.code ?? (status >= 500 ? 'SERVICE_UNAVAILABLE' : status === 429 ? 'RATE_LIMITED' : status === 401 ? 'AUTHENTICATION_REQUIRED' : status === 403 ? 'FORBIDDEN' : 'VALIDATION_ERROR');
      return {
        kind: 'error', status, code,
        ...(envelope.message ? { message: envelope.message } : {}),
        ...(parseRetryAfterHeader(raw.headers) !== undefined ? { retryAfterMs: parseRetryAfterHeader(raw.headers) } : {}),
      };
    }
    const status = raw.status ?? 0;
    return {
      kind: 'error',
      status,
      code: raw.error.code || (status >= 500 ? 'SERVICE_UNAVAILABLE' : 'VALIDATION_ERROR'),
      ...(raw.error.message ? { message: raw.error.message } : {}),
      ...(raw.error.retryAfterMs !== undefined ? { retryAfterMs: raw.error.retryAfterMs } : parseRetryAfterHeader(raw.headers) !== undefined ? { retryAfterMs: parseRetryAfterHeader(raw.headers) } : {}),
    };
  }

  private classifyError(
    error: { status: number; code: string; message?: string; retryAfterMs?: number },
    full: boolean,
  ): DrainOutcome {
    const { status, code } = error;
    if (status === 401 || AUTH_CODES.has(code)) {
      return { kind: 'failure', status: 'auth_required', errorCode: AUTH_CODES.has(code) ? code : 'AUTHENTICATION_REQUIRED', retryable: false };
    }
    if (status === 403 || FORBIDDEN_CODES.has(code)) {
      const rawCode = code.includes('ACCESS_DISABLED') ? 'ACCESS_DISABLED' : 'FORBIDDEN';
      return { kind: 'failure', status: 'forbidden', errorCode: rawCode, retryable: false };
    }
    if (code === 'SYNC_TOKEN_INVALID' || (status === 400 && code === 'SYNC_TOKEN_INVALID')) {
      return full
        ? { kind: 'failure', status: 'validation_error', errorCode: 'SYNC_TOKEN_INVALID', retryable: false }
        : { kind: 'token_invalid' };
    }
    if (status === 429 || code === 'RATE_LIMITED' || code === 'QUOTA_EXCEEDED') {
      return {
        kind: 'failure', status: 'rate_limited', errorCode: code === 'QUOTA_EXCEEDED' ? 'QUOTA_EXCEEDED' : 'RATE_LIMITED',
        retryable: true, ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
      };
    }
    // Hub aborts its own fetch on timeout and maps it to ABORTED; treat as network timeout (retryable),
    // because account-switch aborts are already rejected by the epoch check before classification.
    if (code === 'ABORTED' || code === 'CANCELLED' || code === 'TIMEOUT') {
      return { kind: 'failure', status: 'offline_stale', errorCode: 'TIMEOUT', retryable: true };
    }
    if (status >= 500 || NETWORK_CODES.has(code)) {
      const errorCode = code === 'HTTP_ERROR' || !code ? 'SERVICE_UNAVAILABLE' : code;
      return { kind: 'failure', status: 'offline_stale', errorCode, retryable: true };
    }
    return { kind: 'failure', status: 'validation_error', errorCode: code || 'VALIDATION_ERROR', retryable: false };
  }

  // ── retries (coordinator-exclusive budget) ──────────────────────────────

  private scheduleRetry(
    accountKey: string,
    mode: 'incremental' | 'rebuild',
    retryAfterMs: number | undefined,
    epoch: number,
  ): { scheduled: boolean; nextRetryAt?: number; attempt?: number } {
    let retry = this.retryStates.get(accountKey);
    if (!retry) {
      retry = { attemptsUsed: 0, mode };
      this.retryStates.set(accountKey, retry);
    }
    retry.mode = mode;
    const maxRetries = mode === 'rebuild' ? RADAR_SYNC_REBUILD_RETRY_DELAYS.length : RADAR_SYNC_INCREMENTAL_RETRY_DELAYS.length;
    if (retry.attemptsUsed >= maxRetries) return { scheduled: false, attempt: retry.attemptsUsed };
    const idx = retry.attemptsUsed;
    const baseDelay = mode === 'rebuild'
      ? RADAR_SYNC_REBUILD_RETRY_DELAYS[idx]
      : RADAR_SYNC_INCREMENTAL_RETRY_DELAYS[idx];
    const delay = retryAfterMs !== undefined ? retryAfterMs : baseDelay;
    retry.attemptsUsed = idx + 1;
    const nextRetryAt = this.scheduler.now() + delay;
    retry.nextRetryAt = nextRetryAt;
    if (retry.timer !== undefined) this.scheduler.clearTimeout(retry.timer);
    retry.timer = this.scheduler.setTimeout(() => {
      const current = this.retryStates.get(accountKey);
      if (!current || current.timer === undefined || this.disposed) return;
      current.timer = undefined;
      current.nextRetryAt = undefined;
      if (this.currentEpoch !== epoch && this.lastEpochByAccount.get(accountKey) !== epoch) return;
      void this.sync('retry').catch(() => undefined);
    }, delay);
    return { scheduled: true, nextRetryAt, attempt: retry.attemptsUsed };
  }

  private clearRetryTimer(accountKey: string): void {
    const retry = this.retryStates.get(accountKey);
    if (retry?.timer !== undefined) {
      this.scheduler.clearTimeout(retry.timer);
      retry.timer = undefined;
      retry.nextRetryAt = undefined;
    }
  }

  // ── 403 permission revocation / 401 ─────────────────────────────────────

  /** Unified read-GET 403 FORBIDDEN/ACCESS_DISABLED branch (design §3.5). */
  async handleReadForbidden(accountKey: string, code: 'FORBIDDEN' | 'ACCESS_DISABLED' | string): Promise<void> {
    const current = this.resolveAccount();
    if (current.state !== 'confirmed' || current.accountKey !== accountKey) return;
    const rawCode = code.includes('ACCESS_DISABLED') ? 'ACCESS_DISABLED' : 'FORBIDDEN';
    // Abort any in-flight run for this account and bump epoch so its result cannot write.
    const controller = this.controllers.get(accountKey);
    if (controller) controller.abort();
    this.controllers.delete(accountKey);
    this.currentEpoch = ++this.epochCounter;
    this.inflight.delete(accountKey);
    this.clearRetryTimer(accountKey);
    this.retryStates.delete(accountKey);
    await this.enterForbidden(accountKey, rawCode, { abortActive: false });
    this.lastEpochByAccount.set(accountKey, this.currentEpoch);
    const view = this.statusView(accountKey, { status: 'forbidden', epoch: this.currentEpoch, errorCode: rawCode });
    this.emitStatus(view);
  }

  private async enterForbidden(accountKey: string, code: string, _opts: { abortActive: boolean }): Promise<void> {
    this.clearRetryTimer(accountKey);
    this.retryStates.delete(accountKey);
    let attachmentCleanupOk = true;
    if (this.clearAccountAttachmentBytes) {
      try {
        const outcome = await this.clearAccountAttachmentBytes(accountKey, 'permission-revoked');
        if (outcome && typeof outcome === 'object') {
          const failedCount = typeof outcome.failedCount === 'number' ? outcome.failedCount : 0;
          if (outcome.ok === false || failedCount > 0) {
            attachmentCleanupOk = false;
            const failureCode = Object.keys(outcome.failureCodes ?? {}).find((key) => key.length > 0) ?? 'ATTACHMENT_CLEANUP_FAILED';
            this.reportForbiddenAttachmentFailure(failureCode, failedCount > 0 ? failedCount : 1);
          }
        }
      } catch (error) {
        attachmentCleanupOk = false;
        this.reportForbiddenAttachmentFailure(errorCodeFrom(error) ?? 'ATTACHMENT_CLEANUP_FAILED', 1);
      }
    }
    // R5-2/B16: keep radar_attachment_cache indexed when byte cleanup failed so a later cleanup can retry.
    this.lifecycle.revokeAccountReadPermission(accountKey, code, {
      now: this.scheduler.now(),
      includeAttachmentIndex: attachmentCleanupOk,
    });
    // Broadcast the unified forbidden transition so production coordinator paths wake the same
    // renderer cleanup listener as hub handleRadarReadForbidden (design §3.5 / review R2 BLOCK 3).
    this.lifecycle.emitCacheChanged({ reason: 'forbidden', code });
  }

  private reportForbiddenAttachmentFailure(code: string, count: number): void {
    this.log?.('warn', 'radar_forbidden_attachment_cleanup_failed', { code });
    this.lifecycle.reportAttachmentCleanupError(code, count);
  }

  /** 401: status auth_required, never auto-retry, keep cache rows/token. */
  handleAuthRequired(accountKey: string | undefined, code = 'AUTHENTICATION_REQUIRED'): void {
    if (!accountKey) return;
    this.clearRetryTimer(accountKey);
    this.retryStates.delete(accountKey);
    this.lifecycle.recordSyncError(accountKey, code, { at: this.scheduler.now() });
    const view = this.statusView(accountKey, { status: 'auth_required', errorCode: code });
    this.emitStatus(view);
  }

  // ── status derivation/broadcast ─────────────────────────────────────────

  private statusView(
    accountKey: string | undefined,
    overrides: {
      status?: RadarSyncStatus;
      epoch?: number;
      errorCode?: string | null;
      lastSyncedAt?: number | null;
      capability?: RadarCapabilitySnapshot;
      retryAfterMs?: number;
      retryAttempt?: number;
      nextRetryAt?: number | null;
    } = {},
  ): RadarSyncStatusView {
    const state = accountKey ? this.lifecycle.getSyncState(accountKey) : undefined;
    const capability = overrides.capability ?? (accountKey ? this.capabilities.snapshot(accountKey) : undefined);
    const errorCode = overrides.errorCode !== undefined ? overrides.errorCode : state?.lastErrorCode ?? null;
    const status = overrides.status ?? (accountKey ? this.deriveStatus(accountKey, state, capability) : 'identity_unconfirmed');
    const retry = accountKey ? this.retryStates.get(accountKey) : undefined;
    return {
      epoch: overrides.epoch ?? (accountKey ? this.lastEpochByAccount.get(accountKey) : undefined) ?? this.currentEpoch,
      status,
      lastSyncedAt: overrides.lastSyncedAt !== undefined ? overrides.lastSyncedAt : state?.lastSyncedAt ?? null,
      lastFullSyncAt: state?.lastFullSyncAt ?? null,
      errorCode,
      ...(overrides.retryAfterMs !== undefined ? { retryAfterMs: overrides.retryAfterMs } : {}),
      ...(state ? { rebuilding: state.rebuilding === 1, generation: state.generation } : {}),
      ...(retry?.attemptsUsed ? { retryAttempt: overrides.retryAttempt ?? retry.attemptsUsed } : overrides.retryAttempt !== undefined ? { retryAttempt: overrides.retryAttempt } : {}),
      ...(overrides.nextRetryAt !== undefined ? { nextRetryAt: overrides.nextRetryAt } : retry?.nextRetryAt !== undefined ? { nextRetryAt: retry.nextRetryAt } : {}),
    };
  }

  private deriveStatus(
    accountKey: string,
    state: RadarSyncState | undefined,
    capability?: RadarCapabilitySnapshot,
  ): RadarSyncStatus {
    const cap = capability ?? this.capabilities.snapshot(accountKey);
    if (cap.state === 'capability_unknown') return 'capability_unknown';
    if (cap.state === 'legacy' || cap.enabled.delta !== true) return 'legacy';
    if (!state) return 'rebuilding';
    const errorCode = state.lastErrorCode;
    if (errorCode && FORBIDDEN_CODES.has(errorCode)) return 'forbidden';
    if (errorCode && AUTH_CODES.has(errorCode)) return 'auth_required';
    if (state.rebuilding === 1) return 'rebuilding';
    if (errorCode === 'RATE_LIMITED' || errorCode === 'QUOTA_EXCEEDED') return 'rate_limited';
    if (errorCode) {
      if (NETWORK_CODES.has(errorCode)) return 'offline_stale';
      return 'validation_error';
    }
    if (state.syncToken && state.lastSyncedAt !== null) return 'synced';
    if (state.lastSyncedAt !== null) return 'synced';
    return 'rebuilding';
  }

  private emitStatus(view: RadarSyncStatusView): void {
    this.lifecycle.emitCacheChanged({
      reason: 'sync-status',
      sync: view,
      epoch: view.epoch,
      status: view.status,
      lastSyncedAt: view.lastSyncedAt,
      errorCode: view.errorCode,
      ...(view.retryAfterMs !== undefined ? { retryAfterMs: view.retryAfterMs } : {}),
    });
  }
}
