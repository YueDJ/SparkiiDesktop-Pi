import type Database from 'better-sqlite3';
import {
  formatIfMatch, isStage, normalizeConflictCurrent, normalizeOpportunityConflictCurrent, normalizeOpportunityWriteResult, normalizeStageList, normalizeTenderDelta,
  type OpportunityConflictCurrent, type OpportunityWriteResult, type TenderConflictCurrent, type TenderDelta, type TenderDeltaRemoved,
} from '@sparkii/connectors';
import { createRadarLifecycleDatabase, radarLifecycleSchemaVersion } from './radar-lifecycle-db.js';
import type { RadarSyncStatus, RadarSyncStatusView } from './radar-sync-coordinator.js';
import type { RadarAccountResolution } from './tender-radar-account.js';

export type RadarTenderCacheSource = 'list' | 'delta' | 'detail' | 'write' | 'conflict';

export interface RadarSyncState {
  accountKey: string;
  archiveState: string;
  includeReject: number;
  syncToken: string | null;
  stageCursor: string | null;
  lastSyncedAt: number | null;
  lastFullSyncAt: number | null;
  lastErrorCode: string | null;
  lastErrorAt: number | null;
  rebuilding: number;
  generation: number;
}

export interface RadarTenderRow {
  accountKey: string;
  id: string;
  revision: number;
  detailRevision: number | null;
  contentVersion: number | null;
  attachmentsVersion: number | null;
  archiveState: string;
  archivedAt: string | null;
  archiveReason: string | null;
  title: string;
  buyer: string | null;
  deadline: string | null;
  updatedAt: string | null;
  payload: unknown;
  fetchedAt: number;
  hidden: number;
  hiddenReason: string | null;
  generation: number;
}

export interface RadarAttachmentIndexRow {
  accountKey: string;
  tenderId: string;
  attachmentId: string;
  attachmentsVersion: number;
  path: string;
  name: string;
  contentType: string;
  sizeBytes: number;
  downloadedAt: number;
  lastAccessAt: number;
  superseded: number;
  archivedOwner: number;
}

export interface RadarAnnotationCacheRow {
  accountKey: string;
  tenderId: string;
  id: string;
  authorId: string;
  authorName: string;
  body: string;
  createdAt: string;
  updatedAt: string;
  editedAt: string | null;
  source: string;
  canEdit: number;
  tenderRevision: number | null;
  fetchedAt: number;
}

export interface RadarAnnotationState {
  accountKey: string;
  tenderId: string;
  tenderRevision: number | null;
  fetchedAt: number;
  complete: boolean;
}

export interface RadarCacheChangedEvent {
  type: 'radar-cache-changed';
  reason: string;
  tenderId?: string;
  revision?: number;
  detailRevision?: number | null;
  removedCount?: number;

  deleted?: boolean;
  code?: string;
  current?: TenderConflictCurrent;
  /** Present on `tender-removed` events so the renderer can map deleted/excluded copy. */
  removedReason?: string;
  /** Renderer-safe sync status (never contains accountKey/userId). */
  sync?: RadarSyncStatusView;
  epoch?: number;
  status?: RadarSyncStatus;
  lastSyncedAt?: number | null;
  errorCode?: string | null;
  retryAfterMs?: number;
}

export interface RadarRemovedRow {
  id: string;
  reason: string;
  revision: number;
  lastTitle: string | null;
  removedAt: number;
  acknowledged: number;
}

export interface RadarRemovedRecordResult {
  recorded: boolean;
  reason: string | null;
  existing?: boolean;
}

export interface RadarDeltaRemovedEntry {
  id: string;
  reason: string;
  revision: number;
}

export interface RadarDeltaPageInput {
  items: unknown[];
  removed: RadarDeltaRemovedEntry[];
  /** True during the whole first-full drain (defensive: removed must be ignored). */
  full: boolean;
  generation: number;
  hasMore: boolean;
  syncToken: string | null;
  nextCursor?: string | null;
  now?: number;
  /**
   * When true, events are returned in `events` (shallow array copy) instead of being
   * emitted synchronously. Default/false keeps the exact legacy behavior/return shape.
   */
  deferEvents?: boolean;
}

export interface RadarDeltaPageResult {
  /** False when the run targeted a stale generation (account switch/rebuild raced it). */
  applied: boolean;
  itemsAccepted: number;
  removedApplied: number;
  removedIgnored: number;
  diagnostics: string[];
  committed: boolean;
  lastSyncedAt: number | null;
  /** Present only when input.deferEvents === true. */
  events?: Array<Omit<RadarCacheChangedEvent, 'type'>>;
}

export interface RadarSyncHttpResult {
  status: number;
  data: unknown;
  headers?: Record<string, string>;
}

export interface RadarSyncRequest {
  method: 'GET';
  path: string;
  query?: Record<string, string | number>;
  headers?: Record<string, string>;
}

export type RadarSyncRequester = (request: RadarSyncRequest) => Promise<RadarSyncHttpResult>;

export interface RadarSyncResult {
  ok: boolean;
  skipped?: boolean;
  reason?: string;
  status?: 'synced' | 'offline_stale' | 'auth_required' | 'forbidden' | 'rebuilding' | 'rate_limited' | 'validation_error' | 'legacy' | 'delta_disabled' | 'capability_unknown' | 'identity_unconfirmed' | 'unavailable';
  pages?: number;
  items?: number;
  removed?: number;
  syncToken?: string | null;
  forbidden?: boolean;
  authRequired?: boolean;
  error?: { code: string; status?: number; message: string; originalCode?: string };
}

export interface RadarSyncOptions {
  accountKey?: string;
  archiveState?: 'active' | 'archived' | 'all';
  includeReject?: number;
  limit?: number;
  force?: boolean;
  capabilities?: {
    state: 'capability_unknown' | 'legacy' | 'ready';
    confirmed?: boolean;
    enabled?: { delta?: boolean; lifecycle?: boolean };
  };
}

export interface RadarDeltaApplyOptions {
  full: boolean;
  archiveState: string;
  includeReject: number;
  hasMore: boolean;
  syncToken: string | null;
  nextCursor?: string | null;
}

export interface RadarDeltaApplyResult {
  items: number;
  removed: number;
  tokenCommitted: boolean;
  removedDeleted: string[];
}

export interface RadarConflictApplyResult {
  accountKey: string;
  deleted: boolean;
  row?: RadarTenderRow;
  current: TenderConflictCurrent;
}

export interface RadarAttachmentCleanupOutcome {
  ok: boolean;
  removedCount?: number;
  removedBytes?: number;
  failedCount?: number;
  failureCodes?: Record<string, number>;
}

export type RadarAttachmentCleanupFn = (
  accountKey: string,
  tenderId?: string,
  reason?: string,
) => void | Promise<void | RadarAttachmentCleanupOutcome>;

export interface RadarLifecycleServiceOptions {
  dataDir: string;
  resolveAccount?: () => RadarAccountResolution;
  now?: () => number;
  request?: RadarSyncRequester;
  clearAttachmentBytes?: RadarAttachmentCleanupFn;
  onAuthRequired?: () => void;
  maxPages?: number;
  /** Non-sensitive diagnostics for attachment cleanup failures (code/count only). */
  onAttachmentCleanupError?: (event: { reason: string; code: string; count: number }) => void;
  /** Non-sensitive diagnostics when a P2 write/conflict has no cached tender row to update (N5). */
  onOpportunityWriteMissingRow?: (event: { action: string; accountKey: string; opportunityId: string; tenderId?: string }) => void;
}

export interface RadarTenderAttachmentVersionInfo {
  tenderId: string;
  attachmentsVersion: number | null;
  version: number | null;
  archiveState: string;
}

const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const textOrNull = (value: unknown): string | null => typeof value === 'string' && value.length <= 64 * 1024 ? value : null;
const intOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && Number.isSafeInteger(value) ? value : null;

function failure(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}

/**
 * Main-process radar lifecycle cache/scaffold (desktop design §2.2 / §2.7).
 * P1-1a implements schema v1, account-scoped cache primitives, detail_revision
 * integrity and the event channel. Delta network sync is intentionally a
 * placeholder in this round.
 */
export class RadarLifecycleService {
  readonly database: Database.Database;
  private readonly resolveAccount: () => RadarAccountResolution;
  private readonly now: () => number;
  private readonly listeners = new Set<(event: RadarCacheChangedEvent) => void>();
  private requestFn?: RadarSyncRequester;
  private attachmentCleaner?: RadarAttachmentCleanupFn;
  private authRequiredFn?: () => void;
  private readonly maxPages: number;
  private readonly syncInflight = new Map<string, Promise<RadarSyncResult>>();
  private readonly onAttachmentCleanupError?: (event: { reason: string; code: string; count: number }) => void;
  private attachmentCleanupHook?: (
    accountKey: string,
    tenderId: string | undefined,
    reason: string,
  ) => void | Promise<void | RadarAttachmentCleanupOutcome>;
  private readonly pendingAttachmentCleanups = new Set<Promise<void>>();
  private readonly onOpportunityWriteMissingRow?: (event: { action: string; accountKey: string; opportunityId: string; tenderId?: string }) => void;
  constructor(options: RadarLifecycleServiceOptions) {
    this.database = createRadarLifecycleDatabase(options.dataDir);
    this.resolveAccount = options.resolveAccount ?? (() => ({ state: 'local', accountKey: 'local' }));
    this.now = options.now ?? (() => Date.now());
    this.requestFn = options.request;
    this.attachmentCleaner = options.clearAttachmentBytes;
    this.authRequiredFn = options.onAuthRequired;
    this.maxPages = Math.max(1, Math.floor(options.maxPages ?? 1000));
    this.onAttachmentCleanupError = options.onAttachmentCleanupError;
    this.onOpportunityWriteMissingRow = options.onOpportunityWriteMissingRow;
  }

  setSyncRequester(request: RadarSyncRequester | undefined): void {
    this.requestFn = request;
  }

  setAttachmentCleaner(cleaner: RadarAttachmentCleanupFn | undefined): void {
    this.attachmentCleaner = cleaner;
  }

  setAuthRequiredHandler(handler: (() => void) | undefined): void {
    this.authRequiredFn = handler;
  }

  schemaVersion(): number | undefined {
    return radarLifecycleSchemaVersion(this.database);
  }

  close(): void {
    this.database.close();
  }

  accountResolution(): RadarAccountResolution {
    return this.resolveAccount();
  }

  /** Resolve the current account or fail closed for unconfirmed identities. */
  currentAccountKey(): string {
    const resolved = this.resolveAccount();
    if (resolved.state === 'unconfirmed') failure('IDENTITY_UNCONFIRMED', '当前账号尚未确认，请联网后重试');
    return resolved.accountKey;
  }

  onCacheChanged(listener: (event: RadarCacheChangedEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Main-process byte cleanup hook for `deleted`/`excluded` removed rows (design §3.4 / §7.2). */
  setAttachmentCleanupHook(
    hook: (
      accountKey: string,
      tenderId: string | undefined,
      reason: string,
    ) => void | Promise<void | RadarAttachmentCleanupOutcome>,
  ): void {
    this.attachmentCleanupHook = hook;
  }

  /** Await in-flight attachment byte cleanups scheduled from synchronous `writeRemoved`. */
  async whenAttachmentCleanupsSettled(): Promise<void> {
    if (!this.pendingAttachmentCleanups.size) return;
    await Promise.allSettled([...this.pendingAttachmentCleanups]);
  }

  emitCacheChanged(event: Omit<RadarCacheChangedEvent, 'type'>): void {
    const payload: RadarCacheChangedEvent = { type: 'radar-cache-changed', ...event };
    for (const listener of this.listeners) {
      try { listener(payload); } catch { /* listener failure must not break cache writes */ }
    }
  }

  // ── sync state ────────────────────────────────────────────────────────────

  getSyncState(accountKey: string, archiveState = 'all', includeReject = 0): RadarSyncState | undefined {
    const row = this.database.prepare(`
      SELECT account_key AS accountKey, archive_state AS archiveState, include_reject AS includeReject,
             sync_token AS syncToken, stage_cursor AS stageCursor, last_synced_at AS lastSyncedAt,
             last_full_sync_at AS lastFullSyncAt, last_error_code AS lastErrorCode, last_error_at AS lastErrorAt,
             rebuilding, generation
      FROM radar_sync_state WHERE account_key = ? AND archive_state = ? AND include_reject = ?
    `).get(accountKey, archiveState, includeReject) as RadarSyncState | undefined;
    return row;
  }

  ensureSyncState(accountKey: string, archiveState = 'all', includeReject = 0): RadarSyncState {
    this.database.prepare(`
      INSERT OR IGNORE INTO radar_sync_state(account_key, archive_state, include_reject, generation, rebuilding)
      VALUES (?, ?, ?, 1, 0)
    `).run(accountKey, archiveState, includeReject);
    return this.getSyncState(accountKey, archiveState, includeReject)!;
  }

  /**
   * Start a fresh full sync generation: persist new generation + rebuilding=1
   * and clear the account's old generation rows in one transaction (BLOCK 6).
   */
  beginFullSync(accountKey: string, archiveState = 'all', includeReject = 0): number {
    const run = this.database.transaction(() => {
      this.ensureSyncState(accountKey, archiveState, includeReject);
      const current = this.getSyncState(accountKey, archiveState, includeReject)!;
      const nextGeneration = current.generation + 1;
      this.database.prepare(`
        UPDATE radar_sync_state
        SET generation = ?, rebuilding = 1, sync_token = NULL, stage_cursor = NULL, last_error_code = NULL
        WHERE account_key = ? AND archive_state = ? AND include_reject = ?
      `).run(nextGeneration, accountKey, archiveState, includeReject);
      this.database.prepare('DELETE FROM radar_tender WHERE account_key = ?').run(accountKey);
      this.database.prepare('DELETE FROM radar_annotation_cache WHERE account_key = ?').run(accountKey);
      this.database.prepare('DELETE FROM radar_annotation_state WHERE account_key = ?').run(accountKey);
      this.database.prepare('DELETE FROM radar_tender_removed WHERE account_key = ?').run(accountKey);
      return nextGeneration;
    });
    const generation = run();
    this.emitCacheChanged({ reason: 'rebuilding-started' });
    return generation;
  }

  /** Only a page with hasMore=false may persist the sync token / clear rebuilding. */
  commitSyncToken(accountKey: string, token: string | null, opts: { hasMore?: boolean; full?: boolean; archiveState?: string; includeReject?: number } = {}): boolean {
    if (opts.hasMore === true) return false;
    const archiveState = opts.archiveState ?? 'all';
    const includeReject = opts.includeReject ?? 0;
    this.ensureSyncState(accountKey, archiveState, includeReject);
    const now = this.now();
    const current = this.getSyncState(accountKey, archiveState, includeReject)!;
    this.database.prepare(`
      UPDATE radar_sync_state
      SET sync_token = ?, last_synced_at = ?, last_full_sync_at = ?, rebuilding = 0, stage_cursor = NULL, last_error_code = NULL
      WHERE account_key = ? AND archive_state = ? AND include_reject = ?
    `).run(token, now, opts.full ? now : current.lastFullSyncAt, accountKey, archiveState, includeReject);
    return true;
  }

  /** Delta 304 no-change: keep token/data/rebuilding, update only last_synced_at. */
  touchSyncSyncedAt(accountKey: string, at = this.now(), opts: { archiveState?: string; includeReject?: number } = {}): void {
    const archiveState = opts.archiveState ?? 'all';
    const includeReject = opts.includeReject ?? 0;
    this.ensureSyncState(accountKey, archiveState, includeReject);
    this.database.prepare(`
      UPDATE radar_sync_state SET last_synced_at = ?
      WHERE account_key = ? AND archive_state = ? AND include_reject = ?
    `).run(at, accountKey, archiveState, includeReject);
  }

  recordSyncError(accountKey: string, code: string, opts: { at?: number; archiveState?: string; includeReject?: number } = {}): void {
    const archiveState = opts.archiveState ?? 'all';
    const includeReject = opts.includeReject ?? 0;
    this.ensureSyncState(accountKey, archiveState, includeReject);
    this.database.prepare(`
      UPDATE radar_sync_state SET last_error_code = ?, last_error_at = ?
      WHERE account_key = ? AND archive_state = ? AND include_reject = ?
    `).run(code, opts.at ?? this.now(), accountKey, archiveState, includeReject);
  }

  // ── tender cache ──────────────────────────────────────────────────────────

  private currentGeneration(accountKey: string): number {
    const state = this.getSyncState(accountKey);
    return state?.generation ?? 1;
  }

  private tenderColumns(tender: Record<string, unknown>): {
    revision: number; contentVersion: number | null; attachmentsVersion: number | null;
    archiveState: string; archivedAt: string | null; archiveReason: string | null;
    title: string; buyer: string | null; deadline: string | null; updatedAt: string | null; payloadJson: string;
  } {
    const revision = tender.revision;
    if (!Number.isSafeInteger(revision) || (revision as number) < 0) failure('INVALID_ARGS', 'tender revision is invalid');
    const title = typeof tender.title === 'string' ? tender.title : '';
    const payloadJson = JSON.stringify(tender);
    if (payloadJson.length > 4 * 1024 * 1024) failure('INVALID_ARGS', 'tender payload is too large');
    return {
      revision: revision as number,
      contentVersion: intOrNull(tender.contentVersion),
      attachmentsVersion: intOrNull(tender.attachmentsVersion),
      archiveState: tender.archiveState === 'archived' ? 'archived' : 'active',
      archivedAt: textOrNull(tender.archivedAt),
      archiveReason: textOrNull(tender.archiveReason),
      title,
      buyer: textOrNull(tender.buyer),
      deadline: textOrNull(tender.deadline),
      updatedAt: textOrNull(tender.updatedAt),
      payloadJson,
    };
  }

  private upsertTenderRaw(
    accountKey: string,
    tender: Record<string, unknown>,
    cols: ReturnType<RadarLifecycleService['tenderColumns']>,
    source: RadarTenderCacheSource,
    generation: number,
    fetchedAt: number,
  ): boolean {
    const id = tender.id as string;
    const detailRevision = source === 'detail' ? cols.revision : null;
    // A tombstone newer than this item blocks acceptance entirely: a stale item
    // from the old revision must neither clear the tombstone nor revive the row.
    const tombstone = this.getRemovedRaw(accountKey, id);
    if (tombstone && cols.revision < tombstone.revision) return false;
    const info = this.database.prepare(`
      INSERT INTO radar_tender(
        account_key, id, revision, detail_revision, content_version, attachments_version,
        archive_state, archived_at, archive_reason, title, buyer, deadline, updated_at,
        payload_json, fetched_at, hidden, hidden_reason, generation
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)
      ON CONFLICT(account_key, id) DO UPDATE SET
        revision = excluded.revision,
        detail_revision = excluded.detail_revision,
        content_version = excluded.content_version,
        attachments_version = excluded.attachments_version,
        archive_state = excluded.archive_state,
        archived_at = excluded.archived_at,
        archive_reason = excluded.archive_reason,
        title = excluded.title,
        buyer = excluded.buyer,
        deadline = excluded.deadline,
        updated_at = excluded.updated_at,
        payload_json = excluded.payload_json,
        fetched_at = excluded.fetched_at,
        hidden = 0,
        hidden_reason = NULL,
        generation = excluded.generation
      WHERE excluded.revision >= radar_tender.revision
    `).run(
      accountKey, id, cols.revision, detailRevision, cols.contentVersion, cols.attachmentsVersion,
      cols.archiveState, cols.archivedAt, cols.archiveReason, cols.title, cols.buyer, cols.deadline, cols.updatedAt,
      cols.payloadJson, fetchedAt, generation,
    );
    const accepted = info.changes > 0;
    // Only an ACCEPTED item upsert clears a tombstone for that id (stale rows must not erase removed/hidden state).
    if (accepted) this.database.prepare('DELETE FROM radar_tender_removed WHERE account_key = ? AND id = ?').run(accountKey, id);
    return accepted;
  }

  upsertTender(accountKey: string, input: unknown, source: RadarTenderCacheSource): RadarTenderRow | undefined {
    const tender = object(input);
    if (!tender) failure('INVALID_ARGS', 'invalid tender payload');
    const id = tender.id;
    if (typeof id !== 'string' || !id || id.length > 200) failure('INVALID_ARGS', 'invalid tender id');
    const cols = this.tenderColumns(tender);
    const generation = this.currentGeneration(accountKey);
    const fetchedAt = this.now();
    let accepted = false;
    const run = this.database.transaction(() => {
      accepted = this.upsertTenderRaw(accountKey, tender, cols, source, generation, fetchedAt);
    });
    run();
    const row = this.getTender(accountKey, id);
    if (accepted) this.syncAttachmentFlagsForTender(accountKey, tender);
    if (accepted && row) {
      this.emitCacheChanged({
        reason: source === 'detail' ? 'detail-cached' : source === 'conflict' ? 'conflict-current' : source === 'write' ? 'write-backfill' : 'tender-upserted',
        tenderId: id,
        revision: row.revision,
        detailRevision: row.detailRevision,
      });
    }
    return row;
  }

  /** Shared P1-5 attachment flag sync for every accepted tender upsert (list/detail/write/conflict/delta). */
  private syncAttachmentFlagsForTender(accountKey: string, tender: Record<string, unknown>): void {
    const id = tender.id;
    if (typeof id !== 'string' || !id) return;
    const attachmentIds = Array.isArray(tender.attachments)
      ? tender.attachments
        .map((entry) => object(entry)?.id)
        .filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
      : undefined;
    this.syncAttachmentFlags(accountKey, id, {
      ...(attachmentIds ? { attachments: attachmentIds } : {}),
      ...(typeof tender.archiveState === 'string' ? { archiveState: tender.archiveState } : {}),
      ...(typeof tender.version === 'number' && Number.isFinite(tender.version) ? { version: tender.version } : {}),
      ...(typeof tender.attachmentsVersion === 'number' && Number.isFinite(tender.attachmentsVersion)
        ? { attachmentsVersion: tender.attachmentsVersion } : { attachmentsVersion: null }),
    });
  }

  /** List/delta upsert: payload is not a trusted complete detail (`detail_revision = NULL`). */
  upsertTenderFromList(accountKey: string, input: unknown, source: 'list' | 'delta' = 'list'): RadarTenderRow | undefined {
    return this.upsertTender(accountKey, input, source);
  }

  /** Complete detail 200 upsert: only here `detail_revision = revision`. */
  upsertTenderFromDetail(accountKey: string, input: unknown): RadarTenderRow | undefined {
    return this.upsertTender(accountKey, input, 'detail');
  }

  /** Write backfill / conflict current merge is not a complete detail. */
  upsertTenderFromWrite(accountKey: string, input: unknown): RadarTenderRow | undefined {
    return this.upsertTender(accountKey, input, 'write');
  }

  upsertTenderFromConflictCurrent(accountKey: string, input: unknown): RadarTenderRow | undefined {
    return this.upsertTender(accountKey, input, 'conflict');
  }

  getTender(accountKey: string, id: string): RadarTenderRow | undefined {
    const raw = this.database.prepare(`
      SELECT account_key AS accountKey, id, revision, detail_revision AS detailRevision,
             content_version AS contentVersion, attachments_version AS attachmentsVersion,
             archive_state AS archiveState, archived_at AS archivedAt, archive_reason AS archiveReason,
             title, buyer, deadline, updated_at AS updatedAt, payload_json AS payloadJson,
             fetched_at AS fetchedAt, hidden, hidden_reason AS hiddenReason, generation
      FROM radar_tender WHERE account_key = ? AND id = ?
    `).get(accountKey, id) as (Omit<RadarTenderRow, 'payload'> & { payloadJson: string }) | undefined;
    if (!raw) return undefined;
    // Committed cache view: never expose partial/ghost rows while rebuilding or from an old generation.
    const state = this.getSyncState(accountKey);
    if (state && (state.rebuilding === 1 || raw.generation !== state.generation)) return undefined;
    let payload: unknown = null;
    try { payload = JSON.parse(raw.payloadJson); } catch { payload = null; }
    const { payloadJson: _json, ...rest } = raw;
    return { ...rest, payload };
  }

  listTenders(accountKey: string, opts: { archiveState?: 'active' | 'archived' | 'all'; includeHidden?: boolean } = {}): RadarTenderRow[] {
    const archiveState = opts.archiveState ?? 'all';
    const state = this.getSyncState(accountKey);
    if (state?.rebuilding === 1) return [];
    const clauses = ['t.account_key = ?'];
    const params: unknown[] = [accountKey];
    if (archiveState !== 'all') { clauses.push('t.archive_state = ?'); params.push(archiveState); }
    if (!opts.includeHidden) clauses.push('t.hidden = 0');
    if (state) {
      clauses.push('t.generation = ?');
      params.push(state.generation);
    }
    const rows = this.database.prepare(`
      SELECT account_key AS accountKey, id, revision, detail_revision AS detailRevision,
             content_version AS contentVersion, attachments_version AS attachmentsVersion,
             archive_state AS archiveState, archived_at AS archivedAt, archive_reason AS archiveReason,
             title, buyer, deadline, updated_at AS updatedAt, payload_json AS payloadJson,
             fetched_at AS fetchedAt, hidden, hidden_reason AS hiddenReason, generation
      FROM radar_tender t WHERE ${clauses.join(' AND ')}
      ORDER BY t.updated_at DESC, t.id DESC
    `).all(...params) as Array<Omit<RadarTenderRow, 'payload'> & { payloadJson: string }>;
    return rows.map((raw) => {
      let payload: unknown = null;
      try { payload = JSON.parse(raw.payloadJson); } catch { payload = null; }
      const { payloadJson: _json, ...rest } = raw;
      return { ...rest, payload };
    });
  }

  /** ETag 304 for detail is allowed ONLY when the cached payload is a complete detail at the same revision. */
  canUseDetail304(accountKey: string, id: string): boolean {
    const row = this.getTender(accountKey, id);
    return Boolean(row && row.detailRevision !== null && row.detailRevision === row.revision);
  }

  /** Weak ETag for detail conditional GET, or undefined when the cached payload is not a complete detail. */
  detailEtag(accountKey: string, id: string): string | undefined {
    const row = this.getTender(accountKey, id);
    return row && row.detailRevision !== null && row.detailRevision === row.revision ? `W/"${row.revision}"` : undefined;
  }

  /** 304 only refreshes fetched_at; revision/detail_revision/token stay untouched. */
  touchTenderFetchedAt(accountKey: string, id: string, at = this.now()): boolean {
    const info = this.database.prepare('UPDATE radar_tender SET fetched_at = ? WHERE account_key = ? AND id = ?').run(at, accountKey, id);
    return info.changes > 0;
  }

  // ── tombstones ────────────────────────────────────────────────────────────

  private getRemovedRaw(accountKey: string, id: string): { accountKey: string; id: string; reason: string; revision: number; lastTitle: string | null; removedAt: number; acknowledged: number } | undefined {
    return this.database.prepare(`
      SELECT account_key AS accountKey, id, reason, revision, last_title AS lastTitle,
             removed_at AS removedAt, acknowledged
      FROM radar_tender_removed WHERE account_key = ? AND id = ?
    `).get(accountKey, id) as { accountKey: string; id: string; reason: string; revision: number; lastTitle: string | null; removedAt: number; acknowledged: number } | undefined;
  }

  private static readonly REMOVED_PRIORITY: Record<string, number> = {
    deleted: 5, excluded: 4, archived: 3, unarchived: 3, band_reject: 2, unknown: 1,
  };

  private upsertTombstoneRaw(accountKey: string, entry: { id: string; reason: string; revision: number; lastTitle?: string }): boolean {
    if (!Number.isSafeInteger(entry.revision) || entry.revision < 0) failure('INVALID_ARGS', 'removed revision is invalid');
    const existing = this.getRemovedRaw(accountKey, entry.id);
    // Contract priority is deleted > excluded > archived/unarchived > band_reject: an equal-revision
    // lower-priority duplicate must not overwrite an existing higher-priority tombstone.
    if (existing && entry.revision === existing.revision
      && (RadarLifecycleService.REMOVED_PRIORITY[entry.reason] ?? 0) < (RadarLifecycleService.REMOVED_PRIORITY[existing.reason] ?? 0)) return false;
    if (existing && entry.revision < existing.revision) return false;
    const info = this.database.prepare(`
      INSERT INTO radar_tender_removed(account_key, id, reason, revision, last_title, removed_at, acknowledged)
      VALUES (?, ?, ?, ?, ?, ?, 0)
      ON CONFLICT(account_key, id) DO UPDATE SET
        reason = excluded.reason, revision = excluded.revision, last_title = excluded.last_title,
        removed_at = excluded.removed_at, acknowledged = 0
      WHERE excluded.revision >= radar_tender_removed.revision
    `).run(accountKey, entry.id, entry.reason, entry.revision, entry.lastTitle ?? existing?.lastTitle ?? null, this.now());
    return info.changes > 0;
  }

  private writeRemovedRaw(accountKey: string, entry: { id: string; reason: string; revision: number; lastTitle?: string }): boolean {
    if (!Number.isSafeInteger(entry.revision) || entry.revision < 0) failure('INVALID_ARGS', 'removed revision is invalid');
    // Unknown ids (not cached and not already tombstoned) are idempotently ignored (design §3.4 / #14).
    const tender = this.database.prepare('SELECT revision, title FROM radar_tender WHERE account_key = ? AND id = ?')
      .get(accountKey, entry.id) as { revision: number; title: string } | undefined;
    const existing = this.getRemovedRaw(accountKey, entry.id);
    if (!tender && !existing) return false;
    if (tender && entry.revision < tender.revision) return false;
    if (existing && entry.revision < existing.revision) return false;
    const lastTitle = entry.lastTitle ?? tender?.title ?? existing?.lastTitle ?? undefined;
    return this.upsertTombstoneRaw(accountKey, {
      id: entry.id, reason: entry.reason, revision: entry.revision,
      ...(lastTitle !== undefined ? { lastTitle } : {}),
    });
  }

  private normalizeCleanupOutcome(value: void | RadarAttachmentCleanupOutcome): RadarAttachmentCleanupOutcome {
    if (!value || typeof value !== 'object') return { ok: true };
    const failedCount = typeof value.failedCount === 'number' ? value.failedCount : undefined;
    const ok = value.ok === true && !(failedCount !== undefined && failedCount > 0);
    return { ...value, ok };
  }

  private reportAttachmentCleanupFailure(outcome: RadarAttachmentCleanupOutcome, fallbackCode = 'ATTACHMENT_CLEANUP_FAILED'): void {
    const codes = outcome.failureCodes ?? {};
    const firstCode = Object.keys(codes).find((code) => code.length > 0) ?? fallbackCode;
    const count = typeof outcome.failedCount === 'number' && outcome.failedCount > 0
      ? outcome.failedCount
      : (codes[firstCode] ?? 1);
    this.onAttachmentCleanupError?.({ reason: 'attachment-cleanup-failed', code: firstCode, count });
  }

  /**
   * R5-2 unified P1-5 attachment cleanup protocol: bytes are deleted first; the
   * attachment cache removes index rows only after every byte delete succeeds
   * and reports failures through the returned outcome/log. Failed cleanup keeps
   * index rows retryable and calls onAttachmentCleanupError.
   */
  private async performAttachmentCleanup(accountKey: string, tenderId?: string, reason = 'tender-removed'): Promise<RadarAttachmentCleanupOutcome> {
    const hook = this.attachmentCleanupHook;
    const cleaner = this.attachmentCleaner;
    if (!hook) {
      if (!cleaner) {
        // No cleanup provider configured (isolated service/test): retain prior metadata behavior.
        if (tenderId !== undefined) this.deleteTenderAttachmentIndex(accountKey, tenderId);
        else this.deleteAccountAttachmentIndex(accountKey);
        return { ok: true };
      }
      try {
        // Preserve legacy exact-arity calls for older injected cleaners while passing reason to 3-arg providers.
        const cleaned = cleaner.length >= 3
          ? cleaner(accountKey, tenderId, reason)
          : (tenderId !== undefined ? cleaner(accountKey, tenderId) : cleaner(accountKey));
        const outcome = this.normalizeCleanupOutcome(await cleaned);
        if (!outcome.ok) this.reportAttachmentCleanupFailure(outcome);
        return outcome;
      } catch (error) {
        const code = typeof (error as { code?: unknown })?.code === 'string' && (error as { code: string }).code
          ? (error as { code: string }).code : 'ATTACHMENT_CLEANUP_FAILED';
        const outcome: RadarAttachmentCleanupOutcome = { ok: false, failedCount: 1, failureCodes: { [code]: 1 } };
        this.reportAttachmentCleanupFailure(outcome, code);
        return outcome;
      }
    }
    try {
      const outcome = this.normalizeCleanupOutcome(await hook(accountKey, tenderId, reason));
      if (!outcome.ok) this.reportAttachmentCleanupFailure(outcome);
      return outcome;
    } catch (error) {
      const code = typeof (error as { code?: unknown })?.code === 'string' && (error as { code: string }).code
        ? (error as { code: string }).code : 'ATTACHMENT_CLEANUP_FAILED';
      const outcome: RadarAttachmentCleanupOutcome = { ok: false, failedCount: 1, failureCodes: { [code]: 1 } };
      this.reportAttachmentCleanupFailure(outcome, code);
      return outcome;
    }
  }

  private scheduleAttachmentCleanup(accountKey: string, tenderId: string, reason: string): Promise<RadarAttachmentCleanupOutcome> {
    const task = this.performAttachmentCleanup(accountKey, tenderId, reason);
    const tracked = task.then(() => undefined, () => undefined);
    this.pendingAttachmentCleanups.add(tracked);
    void tracked.finally(() => { this.pendingAttachmentCleanups.delete(tracked); });
    return task;
  }

  /** Account-level cleanup shared by logout/switch/read-403 paths (P1-5 bytes-first retry semantics). */
  async cleanupAccountAttachments(accountKey: string, reason = 'account-cleanup'): Promise<RadarAttachmentCleanupOutcome> {
    return this.performAttachmentCleanup(accountKey, undefined, reason);
  }

  writeRemoved(accountKey: string, entry: { id: string; reason: string; revision: number; lastTitle?: string }): boolean {
    const changed = this.writeRemovedRaw(accountKey, entry);
    if (changed) {
      if (entry.reason === 'deleted' || entry.reason === 'excluded') {
        void this.scheduleAttachmentCleanup(accountKey, entry.id, entry.reason);
      }
      this.emitCacheChanged({ reason: 'tender-removed', tenderId: entry.id, revision: entry.revision, removedReason: entry.reason });
    }
    return changed;
  }

  getRemoved(accountKey: string, id: string): { accountKey: string; id: string; reason: string; revision: number; lastTitle: string | null; removedAt: number; acknowledged: number } | undefined {
    return this.getRemovedRaw(accountKey, id);
  }

  listRemoved(accountKey: string): RadarRemovedRow[] {
    return this.database.prepare(`
      SELECT id, reason, revision, last_title AS lastTitle,
             removed_at AS removedAt, acknowledged
      FROM radar_tender_removed WHERE account_key = ?
      ORDER BY removed_at DESC, id DESC
    `).all(accountKey) as RadarRemovedRow[];
  }

  acknowledgeRemoved(accountKey: string, id?: string): number {
    const info = id
      ? this.database.prepare('UPDATE radar_tender_removed SET acknowledged = 1 WHERE account_key = ? AND id = ?').run(accountKey, id)
      : this.database.prepare('UPDATE radar_tender_removed SET acknowledged = 1 WHERE account_key = ?').run(accountKey);
    if (info.changes > 0) this.emitCacheChanged({ reason: 'removed-acknowledged', ...(id ? { tenderId: id } : {}) });
    return info.changes;
  }

  private validFallbackRevision(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
  }

  private validFallbackTitle(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed ? trimmed.slice(0, 200) : undefined;
  }

  /**
   * Detail 404 handling (B4/B5/R2): reuse the shared delete helper so tombstone revision advances
   * (+1 blocks stale same-revision re-upsert), P1-5 bytes-first cleanup runs (unknown ids without
   * any known revision clean orphan attachments only, no tombstone), and any existing tombstone
   * reason is preserved. A search result row that was never cached but carries a UI-known
   * fallbackRevision writes a deleted tombstone at fallbackRevision+1 with the UI title.
   */
  async recordRemovedFromDetail(
    accountKey: string,
    id: string,
    reason = 'unknown',
    options: { fallbackRevision?: number; fallbackTitle?: string } = {},
  ): Promise<RadarRemovedRecordResult> {
    return this.recordDetailNotFound(accountKey, id, reason, options);
  }

  private async recordDetailNotFound(
    accountKey: string,
    id: string,
    reason: string,
    options: { fallbackRevision?: number; fallbackTitle?: string } = {},
  ): Promise<RadarRemovedRecordResult> {
    const allowed = new Set(['deleted', 'excluded', 'unknown', 'band_reject', 'archived', 'unarchived']);
    const incoming = allowed.has(reason) ? reason : 'unknown';
    const existing = this.getRemovedRaw(accountKey, id);
    const row = this.database.prepare('SELECT revision, title FROM radar_tender WHERE account_key = ? AND id = ?')
      .get(accountKey, id) as { revision: number; title: string } | undefined;
    const fallbackRevision = this.validFallbackRevision(options.fallbackRevision);
    const fallbackTitle = this.validFallbackTitle(options.fallbackTitle);
    if (!row && !existing) {
      if (fallbackRevision === undefined) {
        // Unknown id with no known revision: never write a tombstone. A confirmed deleted/excluded
        // reason may still expose orphan bytes under this id, so retry bytes-first cleanup;
        // non-delete reasons must not touch attachments for rows that never existed.
        if (incoming === 'deleted' || incoming === 'excluded') {
          await this.performAttachmentCleanup(accountKey, id, incoming);
        }
        return { recorded: false, reason: null, existing: false };
      }
      // Search-state row not yet cached: UI knows its revision/title, so 404 must leave a durable
      // deleted tombstone at revision+1 (lastTitle from UI) and clean attachment index/bytes.
      const finalReason = incoming === 'excluded' ? 'excluded' : 'deleted';
      const targetRevision = fallbackRevision + 1;
      await this.deleteTenderCompletely(accountKey, id, {
        reason: finalReason,
        revision: targetRevision,
        ...(fallbackTitle ? { lastTitle: fallbackTitle } : {}),
        forceTombstone: true,
        eventReason: 'tender-removed',
      });
      return { recorded: true, reason: finalReason, existing: false };
    }
    // Reason priority (§3.4): deleted > excluded > archived/unarchived > band_reject > unknown.
    // Existing tombstones stay authoritative on detail 404 (including excluded/band_reject, which
    // must not be overwritten by a higher-revision generic 'deleted' inference); only an
    // existing placeholder 'unknown' may upgrade to a higher-priority incoming reason.
    const incomingPriority = RadarLifecycleService.REMOVED_PRIORITY[incoming] ?? 0;
    const existingPriority = existing ? (RadarLifecycleService.REMOVED_PRIORITY[existing.reason] ?? 0) : 0;
    const finalReason = existing
      ? (existing.reason !== 'unknown' || incomingPriority <= existingPriority ? existing.reason : incoming)
      : incoming;
    let targetRevision: number;
    if (row) {
      targetRevision = Math.max(existing?.revision ?? 0, row.revision + 1, fallbackRevision !== undefined ? fallbackRevision + 1 : 0);
    } else if (existing) {
      targetRevision = Math.max(existing.revision, fallbackRevision !== undefined ? fallbackRevision + 1 : 0);
    } else {
      targetRevision = fallbackRevision! + 1;
    }
    const uiTitle = fallbackTitle && !row && !existing?.lastTitle ? fallbackTitle : undefined;
    if (finalReason === 'deleted' || finalReason === 'excluded') {
      await this.deleteTenderCompletely(accountKey, id, {
        reason: finalReason,
        ...(targetRevision > 0 ? { revision: targetRevision } : {}),
        ...(uiTitle ? { lastTitle: uiTitle } : {}),
        ...(!row && !existing ? { forceTombstone: true } : {}),
        eventReason: 'tender-removed',
      });
      return { recorded: !existing || Boolean(row), reason: finalReason, existing: Boolean(existing) };
    }
    // Non-delete reasons keep the cached row/annotations/attachment bytes (§3.4): band_reject
    // and unknown hide the row, archived/unarchived move its archive bucket, and never run the
    // attachment cleanup hook. Existing tombstones still get their row state repaired so a 404
    // cannot leave a visible/half-deleted row behind.
    const marked = this.markRemovedInPlace(accountKey, id, finalReason, targetRevision, row?.title ?? existing?.lastTitle ?? uiTitle, Boolean(row), Boolean(existing));
    if (marked.changed) {
      this.emitCacheChanged({
        reason: 'tender-removed', tenderId: id, revision: targetRevision,
        deleted: false, removedReason: finalReason,
      });
    }
    return { recorded: marked.changed, reason: marked.changed ? finalReason : existing?.reason ?? null, existing: Boolean(existing) };
  }

  /** Non-delete removed handling shared by delta and detail-404: no row/annotation/byte deletion. */
  private markRemovedInPlace(
    accountKey: string, id: string, reason: string, revision: number,
    lastTitle: string | undefined, hasRow: boolean, hasExisting: boolean,
  ): { changed: boolean } {
    let changed = false;
    const run = this.database.transaction(() => {
      if (reason === 'unarchived') {
        if (hasRow) {
          this.database.prepare("UPDATE radar_tender SET archive_state = 'active' WHERE account_key = ? AND id = ?")
            .run(accountKey, id);
        }
        const cleared = this.database.prepare('DELETE FROM radar_tender_removed WHERE account_key = ? AND id = ?')
          .run(accountKey, id);
        changed = hasRow || cleared.changes > 0;
        return;
      }
      if (hasRow) {
        if (reason === 'archived') {
          this.database.prepare("UPDATE radar_tender SET archive_state = 'archived' WHERE account_key = ? AND id = ?")
            .run(accountKey, id);
        } else {
          this.database.prepare('UPDATE radar_tender SET hidden = 1, hidden_reason = ? WHERE account_key = ? AND id = ?')
            .run(reason, accountKey, id);
        }
      }
      const written = this.upsertTombstoneRaw(accountKey, {
        id, reason, revision,
        ...(lastTitle !== undefined ? { lastTitle } : {}),
      });
      changed = written || hasRow || !hasExisting;
    });
    run();
    if (hasRow && reason === 'archived') this.syncAttachmentFlags(accountKey, id, { archiveState: 'archived' });
    if (hasRow && reason === 'unarchived') this.syncAttachmentFlags(accountKey, id, { archiveState: 'active' });
    return { changed };
  }

  // ── annotation cache ──────────────────────────────────────────────────────

  upsertAnnotation(accountKey: string, input: unknown): RadarAnnotationCacheRow {
    const ann = object(input);
    if (!ann || typeof ann.id !== 'string' || typeof ann.tenderId !== 'string' || typeof ann.body !== 'string') {
      failure('INVALID_ARGS', 'invalid annotation cache row');
    }
    const row: RadarAnnotationCacheRow = {
      accountKey,
      tenderId: ann.tenderId as string,
      id: ann.id as string,
      authorId: typeof ann.authorId === 'string' ? ann.authorId : '',
      authorName: typeof ann.authorName === 'string' ? ann.authorName : '',
      body: ann.body as string,
      createdAt: typeof ann.createdAt === 'string' ? ann.createdAt : '',
      updatedAt: typeof ann.updatedAt === 'string' ? ann.updatedAt : '',
      editedAt: typeof ann.editedAt === 'string' ? ann.editedAt : null,
      source: ann.source === 'local' ? 'local' : 'platform',
      canEdit: ann.canEdit === true ? 1 : 0,
      tenderRevision: intOrNull(ann.tenderRevision),
      fetchedAt: this.now(),
    };
    this.database.prepare(`
      INSERT INTO radar_annotation_cache(
        account_key, tender_id, id, author_id, author_name, body, created_at, updated_at,
        edited_at, source, can_edit, tender_revision, fetched_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_key, id) DO UPDATE SET
        tender_id = excluded.tender_id, author_id = excluded.author_id, author_name = excluded.author_name,
        body = excluded.body, created_at = excluded.created_at, updated_at = excluded.updated_at,
        edited_at = excluded.edited_at, source = excluded.source, can_edit = excluded.can_edit,
        tender_revision = excluded.tender_revision, fetched_at = excluded.fetched_at
    `).run(
      row.accountKey, row.tenderId, row.id, row.authorId, row.authorName, row.body, row.createdAt, row.updatedAt,
      row.editedAt, row.source, row.canEdit, row.tenderRevision, row.fetchedAt,
    );
    this.emitCacheChanged({ reason: 'annotation-cached', tenderId: row.tenderId });
    return row;
  }

  listAnnotations(accountKey: string, tenderId?: string): RadarAnnotationCacheRow[] {
    if (tenderId) {
      return this.database.prepare(`
        SELECT account_key AS accountKey, tender_id AS tenderId, id, author_id AS authorId, author_name AS authorName,
               body, created_at AS createdAt, updated_at AS updatedAt, edited_at AS editedAt, source,
               can_edit AS canEdit, tender_revision AS tenderRevision, fetched_at AS fetchedAt
        FROM radar_annotation_cache WHERE account_key = ? AND tender_id = ? ORDER BY created_at DESC, id DESC
      `).all(accountKey, tenderId) as RadarAnnotationCacheRow[];
    }
    return this.database.prepare(`
      SELECT account_key AS accountKey, tender_id AS tenderId, id, author_id AS authorId, author_name AS authorName,
             body, created_at AS createdAt, updated_at AS updatedAt, edited_at AS editedAt, source,
             can_edit AS canEdit, tender_revision AS tenderRevision, fetched_at AS fetchedAt
      FROM radar_annotation_cache WHERE account_key = ? ORDER BY created_at DESC, id DESC
    `).all(accountKey) as RadarAnnotationCacheRow[];
  }

  findAnnotation(accountKey: string, annotationId: string): RadarAnnotationCacheRow | undefined {
    return this.database.prepare(`
      SELECT account_key AS accountKey, tender_id AS tenderId, id, author_id AS authorId, author_name AS authorName,
             body, created_at AS createdAt, updated_at AS updatedAt, edited_at AS editedAt, source,
             can_edit AS canEdit, tender_revision AS tenderRevision, fetched_at AS fetchedAt
      FROM radar_annotation_cache WHERE account_key = ? AND id = ?
    `).get(accountKey, annotationId) as RadarAnnotationCacheRow | undefined;
  }

  getAnnotationState(accountKey: string, tenderId: string): RadarAnnotationState | undefined {
    const row = this.database.prepare(`
      SELECT account_key AS accountKey, tender_id AS tenderId, tender_revision AS tenderRevision, fetched_at AS fetchedAt
      FROM radar_annotation_state WHERE account_key = ? AND tender_id = ?
    `).get(accountKey, tenderId) as Omit<RadarAnnotationState, 'complete'> | undefined;
    if (!row) return undefined;
    return { ...row, complete: row.tenderRevision !== null };
  }

  /**
   * Replace one tender's cached annotation list (design §6.5): only a complete
   * page loop writes a non-NULL `tender_revision`; truncated/partial loads keep
   * `tender_revision = NULL` so nobody claims it is the full set.
   */
  replaceTenderAnnotations(
    accountKey: string,
    tenderId: string,
    items: unknown[],
    opts: { tenderRevision: number | null; complete: boolean },
  ): RadarAnnotationState {
    if (!Number.isSafeInteger(opts.tenderRevision ?? 0) || (opts.tenderRevision ?? 0) < 0) {
      failure('INVALID_ARGS', 'invalid annotation tender revision');
    }
    if (items.length > 1000) failure('INVALID_ARGS', 'too many cached annotations');
    const now = this.now();
    const revision = opts.complete ? opts.tenderRevision : null;
    const rows = items.flatMap((input) => {
      const ann = object(input);
      if (!ann || typeof ann.id !== 'string' || typeof ann.tenderId !== 'string' || typeof ann.body !== 'string') return [];
      return [{
        id: ann.id,
        tenderId: ann.tenderId === tenderId ? ann.tenderId : tenderId,
        authorId: typeof ann.authorId === 'string' ? ann.authorId : '',
        authorName: typeof ann.authorName === 'string' ? ann.authorName : '',
        body: ann.body,
        createdAt: typeof ann.createdAt === 'string' ? ann.createdAt : '',
        updatedAt: typeof ann.updatedAt === 'string' ? ann.updatedAt : '',
        editedAt: typeof ann.editedAt === 'string' ? ann.editedAt : null,
        source: ann.source === 'local' ? 'local' : 'platform',
        canEdit: ann.canEdit === true ? 1 : 0,
        tenderRevision: revision,
      }];
    });
    const run = this.database.transaction(() => {
      this.database.prepare('DELETE FROM radar_annotation_cache WHERE account_key = ? AND tender_id = ?').run(accountKey, tenderId);
      const insert = this.database.prepare(`
        INSERT INTO radar_annotation_cache(
          account_key, tender_id, id, author_id, author_name, body, created_at, updated_at,
          edited_at, source, can_edit, tender_revision, fetched_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const row of rows) {
        insert.run(accountKey, tenderId, row.id, row.authorId, row.authorName, row.body, row.createdAt, row.updatedAt,
          row.editedAt, row.source, row.canEdit, row.tenderRevision, now);
      }
      this.database.prepare(`
        INSERT INTO radar_annotation_state(account_key, tender_id, tender_revision, fetched_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(account_key, tender_id) DO UPDATE SET tender_revision = excluded.tender_revision, fetched_at = excluded.fetched_at
      `).run(accountKey, tenderId, revision, now);
    });
    run();
    this.emitCacheChanged({ reason: 'annotation-cached', tenderId, ...(revision !== null ? { revision } : {}) });
    return { accountKey, tenderId, tenderRevision: revision, fetchedAt: now, complete: revision !== null };
  }

  /** Monotonic annotation completeness revision update (never lowers a complete state). */
  private applyAnnotationStateRevision(accountKey: string, tenderId: string, parentRevision: number): void {
    if (!Number.isSafeInteger(parentRevision) || parentRevision < 0) return;
    const state = this.getAnnotationState(accountKey, tenderId);
    if (!state?.complete) return;
    const next = Math.max(state.tenderRevision ?? 0, parentRevision);
    const transaction = this.database.transaction(() => {
      this.database.prepare(`
        UPDATE radar_annotation_state SET tender_revision = ?, fetched_at = ? WHERE account_key = ? AND tender_id = ?
      `).run(next, this.now(), accountKey, tenderId);
      this.database.prepare(`
        UPDATE radar_annotation_cache SET tender_revision = ? WHERE account_key = ? AND tender_id = ?
      `).run(next, accountKey, tenderId);
    });
    transaction();
  }

  /** Write-success backfill for one annotation; keeps completeness in sync with the new parent revision. */
  applyAnnotationWrite(
    accountKey: string,
    tenderId: string,
    annotation: unknown,
    parentRevision: number | null,
  ): RadarAnnotationCacheRow | undefined {
    const state = this.getAnnotationState(accountKey, tenderId);
    const effectiveRevision = parentRevision === null
      ? null
      : state?.complete ? Math.max(state.tenderRevision ?? 0, parentRevision) : parentRevision;
    const row = this.upsertAnnotation(accountKey, { ...object(annotation), tenderRevision: effectiveRevision });
    if (effectiveRevision !== null) this.applyAnnotationStateRevision(accountKey, tenderId, effectiveRevision);
    return row;
  }

  removeAnnotation(accountKey: string, annotationId: string, parentRevision: number | null = null): void {
    const existing = this.findAnnotation(accountKey, annotationId);
    if (!existing) return;
    this.database.prepare('DELETE FROM radar_annotation_cache WHERE account_key = ? AND id = ?').run(accountKey, annotationId);
    if (parentRevision !== null) this.applyAnnotationStateRevision(accountKey, existing.tenderId, parentRevision);
    this.emitCacheChanged({ reason: 'annotation-deleted', tenderId: existing.tenderId, ...(parentRevision !== null ? { revision: parentRevision } : {}) });
  }

  /**
   * Import response backfill: per-tender `tenderRevisions` only (top-level revision is a hint),
   * and cache imported annotation rows using the request body/sourceLocalId mapping.
   */
  applyAnnotationImport(
    accountKey: string,
    requestItems: Array<{ tenderId: string; sourceLocalId: string; body: string; createdAt: string }>,
    result: {
      importedItems: Array<{ sourceLocalId: string; tenderId: string; id: string }>;
      skipped: Array<{ sourceLocalId: string; reason: string; existingId?: string }>;
      tenderRevisions: Array<{ tenderId: string; revision: number }>;
    },
    lifecycle: Record<string, unknown> = {},
  ): void {
    const bySource = new Map(requestItems.map((item) => [item.sourceLocalId, item]));
    const revisionByTender = new Map(result.tenderRevisions.map((entry) => [entry.tenderId, entry.revision]));
    const run = this.database.transaction(() => {
      for (const entry of result.importedItems) {
        const source = bySource.get(entry.sourceLocalId);
        if (!source) continue;
        const revision = revisionByTender.get(entry.tenderId) ?? null;
        this.upsertAnnotation(accountKey, {
          id: entry.id,
          tenderId: entry.tenderId,
          authorId: '',
          authorName: '',
          body: source.body,
          createdAt: source.createdAt,
          updatedAt: source.createdAt,
          editedAt: null,
          source: 'local',
          canEdit: true,
          tenderRevision: revision,
        });
      }
      const now = this.now();
      for (const entry of result.tenderRevisions) {
        this.applyTenderRevisionInTransaction(accountKey, entry.tenderId, entry.revision, lifecycle);
        const state = this.getAnnotationState(accountKey, entry.tenderId);
        if (state?.complete) {
          const next = Math.max(state.tenderRevision ?? 0, entry.revision);
          this.database.prepare(`
            UPDATE radar_annotation_state SET tender_revision = ?, fetched_at = ? WHERE account_key = ? AND tender_id = ?
          `).run(next, now, accountKey, entry.tenderId);
        }
      }
    });
    run();
    for (const entry of result.tenderRevisions) {
      this.emitCacheChanged({ reason: 'annotation-imported', tenderId: entry.tenderId, revision: entry.revision });
    }
  }

  private applyTenderRevisionInTransaction(
    accountKey: string,
    tenderId: string,
    revision: number,
    lifecycle: Record<string, unknown>,
  ): void {
    if (!Number.isSafeInteger(revision) || revision < 0) return;
    const raw = this.database.prepare('SELECT payload_json AS payloadJson FROM radar_tender WHERE account_key = ? AND id = ?')
      .get(accountKey, tenderId) as { payloadJson: string } | undefined;
    if (!raw) return;
    let base: Record<string, unknown> = {};
    try { base = object(JSON.parse(raw.payloadJson)) ?? {}; } catch { base = {}; }
    const merged: Record<string, unknown> = { ...base, id: tenderId, privacy: 'team', revision };
    for (const key of ['contentVersion', 'attachmentsVersion'] as const) {
      if (intOrNull(lifecycle[key]) !== null) merged[key] = lifecycle[key];
    }
    if (lifecycle.archiveState === 'active' || lifecycle.archiveState === 'archived') merged.archiveState = lifecycle.archiveState;
    if (lifecycle.archivedAt === null || typeof lifecycle.archivedAt === 'string') merged.archivedAt = lifecycle.archivedAt;
    if (lifecycle.archiveReason === null || lifecycle.archiveReason === 'deadline_passed' || lifecycle.archiveReason === 'manual') merged.archiveReason = lifecycle.archiveReason;
    const cols = this.tenderColumns(merged);
    if (cols.revision < (base.revision as number ?? 0)) return;
    this.database.prepare(`
      UPDATE radar_tender SET
        revision = ?, detail_revision = NULL, content_version = ?, attachments_version = ?,
        archive_state = ?, archived_at = ?, archive_reason = ?, title = ?, buyer = ?, deadline = ?,
        updated_at = ?, payload_json = ?, fetched_at = ?
      WHERE account_key = ? AND id = ? AND revision <= ?
    `).run(
      cols.revision, cols.contentVersion, cols.attachmentsVersion, cols.archiveState, cols.archivedAt, cols.archiveReason,
      cols.title, cols.buyer, cols.deadline, cols.updatedAt, cols.payloadJson, this.now(), accountKey, tenderId, cols.revision,
    );
  }

  /** Record per-tender revisions from import without touching other cached tenders. */
  applyTenderRevisions(
    accountKey: string,
    tenderRevisions: Array<{ tenderId: string; revision: number }>,
    lifecycle: Record<string, unknown> = {},
  ): void {
    const run = this.database.transaction(() => {
      for (const entry of tenderRevisions) this.applyTenderRevisionInTransaction(accountKey, entry.tenderId, entry.revision, lifecycle);
    });
    run();
    for (const entry of tenderRevisions) {
      this.emitCacheChanged({ reason: 'tender-revision', tenderId: entry.tenderId, revision: entry.revision });
    }
  }

  // ── attachment index ──────────────────────────────────────────────────────

  upsertAttachmentIndex(accountKey: string, input: Omit<RadarAttachmentIndexRow, 'accountKey'> & { accountKey?: string }): RadarAttachmentIndexRow {
    if (input.accountKey && input.accountKey !== accountKey) failure('INVALID_ARGS', 'attachment account mismatch');
    const row: RadarAttachmentIndexRow = {
      accountKey,
      tenderId: input.tenderId,
      attachmentId: input.attachmentId,
      attachmentsVersion: input.attachmentsVersion,
      path: input.path,
      name: input.name,
      contentType: input.contentType,
      sizeBytes: input.sizeBytes,
      downloadedAt: input.downloadedAt,
      lastAccessAt: input.lastAccessAt,
      superseded: input.superseded ? 1 : 0,
      archivedOwner: input.archivedOwner ? 1 : 0,
    };
    if (!row.tenderId || !row.attachmentId || !row.path || !Number.isSafeInteger(row.attachmentsVersion) || row.attachmentsVersion < -1) {
      failure('INVALID_ARGS', 'invalid attachment index row');
    }
    this.database.prepare(`
      INSERT INTO radar_attachment_cache(
        account_key, tender_id, attachment_id, attachments_version, path, name, content_type,
        size_bytes, downloaded_at, last_access_at, superseded, archived_owner
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_key, tender_id, attachment_id, attachments_version) DO UPDATE SET
        path = excluded.path, name = excluded.name, content_type = excluded.content_type,
        size_bytes = excluded.size_bytes, downloaded_at = excluded.downloaded_at,
        last_access_at = excluded.last_access_at, superseded = excluded.superseded,
        archived_owner = excluded.archived_owner
    `).run(
      row.accountKey, row.tenderId, row.attachmentId, row.attachmentsVersion, row.path, row.name,
      row.contentType, row.sizeBytes, row.downloadedAt, row.lastAccessAt, row.superseded, row.archivedOwner,
    );
    return row;
  }

  getAttachmentIndex(accountKey: string, tenderId: string, attachmentId: string, attachmentsVersion: number): RadarAttachmentIndexRow | undefined {
    return this.database.prepare(`
      SELECT account_key AS accountKey, tender_id AS tenderId, attachment_id AS attachmentId,
             attachments_version AS attachmentsVersion, path, name, content_type AS contentType,
             size_bytes AS sizeBytes, downloaded_at AS downloadedAt, last_access_at AS lastAccessAt,
             superseded, archived_owner AS archivedOwner
      FROM radar_attachment_cache
      WHERE account_key = ? AND tender_id = ? AND attachment_id = ? AND attachments_version = ?
    `).get(accountKey, tenderId, attachmentId, attachmentsVersion) as RadarAttachmentIndexRow | undefined;
  }

  touchAttachmentIndex(accountKey: string, tenderId: string, attachmentId: string, attachmentsVersion: number, at = this.now()): void {
    this.database.prepare(`
      UPDATE radar_attachment_cache SET last_access_at = ?
      WHERE account_key = ? AND tender_id = ? AND attachment_id = ? AND attachments_version = ?
    `).run(at, accountKey, tenderId, attachmentId, attachmentsVersion);
  }

  deleteAttachmentIndex(accountKey: string, tenderId: string, attachmentId: string, attachmentsVersion: number): void {
    this.database.prepare(`
      DELETE FROM radar_attachment_cache
      WHERE account_key = ? AND tender_id = ? AND attachment_id = ? AND attachments_version = ?
    `).run(accountKey, tenderId, attachmentId, attachmentsVersion);
  }

  listAttachmentIndex(accountKey: string, tenderId?: string): RadarAttachmentIndexRow[] {
    const sql = `SELECT account_key AS accountKey, tender_id AS tenderId, attachment_id AS attachmentId,
             attachments_version AS attachmentsVersion, path, name, content_type AS contentType,
             size_bytes AS sizeBytes, downloaded_at AS downloadedAt, last_access_at AS lastAccessAt,
             superseded, archived_owner AS archivedOwner
      FROM radar_attachment_cache WHERE account_key = ?${tenderId ? ' AND tender_id = ?' : ''}`;
    return (tenderId
      ? this.database.prepare(sql).all(accountKey, tenderId)
      : this.database.prepare(sql).all(accountKey)) as RadarAttachmentIndexRow[];
  }

  // ── account cache cleanup ────────────────────────────────────────────────

  private updateAttachmentFlags(
    accountKey: string,
    row: RadarAttachmentIndexRow,
    patch: { superseded?: number; archivedOwner?: number },
  ): void {
    const superseded = patch.superseded ?? row.superseded;
    const archivedOwner = patch.archivedOwner ?? row.archivedOwner;
    if (superseded === row.superseded && archivedOwner === row.archivedOwner) return;
    this.database.prepare(`
      UPDATE radar_attachment_cache SET superseded = ?, archived_owner = ?
      WHERE account_key = ? AND tender_id = ? AND attachment_id = ? AND attachments_version = ?
    `).run(superseded, archivedOwner, accountKey, row.tenderId, row.attachmentId, row.attachmentsVersion);
  }

  /**
   * Mark current-platform attachment metadata on cached rows (design §7.2/§7.3):
   *  - rows no longer present in `attachments[]` for the current attachmentsVersion
   *    (and every historical version) become `superseded=1`;
   *  - `archived_owner` follows the tender archiveState (archived => 1, active => 0).
   */
  syncAttachmentFlags(
    accountKey: string,
    tenderId: string,
    input: {
      attachments?: string[];
      archiveState?: string;
      version?: number;
      attachmentsVersion?: number | null;
    },
  ): { updated: number; superseded: number; archived: number } {
    const rows = this.listAttachmentIndex(accountKey, tenderId);
    if (!rows.length) return { updated: 0, superseded: 0, archived: 0 };
    const listed = input.attachments ? new Set(input.attachments) : undefined;
    let updated = 0;
    for (const row of rows) {
      const patch: { superseded?: number; archivedOwner?: number } = {};
      if (input.archiveState === 'archived') patch.archivedOwner = 1;
      else if (input.archiveState === 'active') patch.archivedOwner = 0;
      if (listed) {
        // superseded means the platform's current attachments[] no longer lists this attachment.
        // A historical attachmentsVersion is expressed by the row version/path, not by this flag
        // (otherwise a parse-completion version bump would show misleading "平台已清空" copy).
        patch.superseded = listed.has(row.attachmentId) ? 0 : 1;
      }
      if (patch.superseded !== undefined || patch.archivedOwner !== undefined) {
        this.updateAttachmentFlags(accountKey, row, patch);
        updated += 1;
      }
    }
    const after = this.listAttachmentIndex(accountKey, tenderId);
    return {
      updated,
      superseded: after.filter((row) => row.superseded === 1).length,
      archived: after.filter((row) => row.archivedOwner === 1).length,
    };
  }

  /** Raw cached tender version info (readable even while rebuilding/hidden). */
  listTenderAttachmentVersionInfo(accountKey: string): RadarTenderAttachmentVersionInfo[] {
    const rows = this.database.prepare(`
      SELECT id, attachments_version AS attachmentsVersion, archive_state AS archiveState, payload_json AS payloadJson
      FROM radar_tender WHERE account_key = ?
    `).all(accountKey) as Array<{ id: string; attachmentsVersion: number | null; archiveState: string; payloadJson: string }>;
    return rows.map((row) => {
      let payload: Record<string, unknown> | null = null;
      try { payload = object(JSON.parse(row.payloadJson)); } catch { payload = null; }
      const payloadVersion = intOrNull(payload?.version);
      return {
        tenderId: row.id,
        attachmentsVersion: row.attachmentsVersion,
        version: payloadVersion,
        archiveState: row.archiveState,
      };
    });
  }

  deleteTenderAttachmentIndex(accountKey: string, tenderId: string): void {
    this.database.prepare('DELETE FROM radar_attachment_cache WHERE account_key = ? AND tender_id = ?').run(accountKey, tenderId);
  }

  deleteAccountAttachmentIndex(accountKey: string): void {
    this.database.prepare('DELETE FROM radar_attachment_cache WHERE account_key = ?').run(accountKey);
  }

  /** Logout / account switch: clear every rebuildable cloud metadata row for one account. */
  clearAccountCloudCache(accountKey: string, opts: { includeAttachmentIndex?: boolean } = {}): void {
    const includeAttachmentIndex = opts.includeAttachmentIndex !== false;
    const run = this.database.transaction(() => {
      this.database.prepare('DELETE FROM radar_tender WHERE account_key = ?').run(accountKey);
      this.database.prepare('DELETE FROM radar_annotation_cache WHERE account_key = ?').run(accountKey);
      this.database.prepare('DELETE FROM radar_annotation_state WHERE account_key = ?').run(accountKey);
      this.database.prepare('DELETE FROM radar_tender_removed WHERE account_key = ?').run(accountKey);
      if (includeAttachmentIndex) {
        this.database.prepare('DELETE FROM radar_attachment_cache WHERE account_key = ?').run(accountKey);
      }
      this.database.prepare('DELETE FROM radar_sync_state WHERE account_key = ?').run(accountKey);
    });
    run();
    this.emitCacheChanged({ reason: 'cache-cleared' });
  }

  /**
   * SYNC_TOKEN_INVALID/403 metadata cleanup: clear metadata rows and reset token,
   * keep sync_state row with rebuilding=1 and a new generation. Attachment bytes
   * are never deleted here; attachment index rows are only dropped when
   * opts.includeAttachmentIndex === true (SYNC_TOKEN_INVALID metadata-only reset).
   */
  clearAccountMetadataCache(accountKey: string, opts: { archiveState?: string; includeReject?: number; includeAttachmentIndex?: boolean } = {}): number {
    const archiveState = opts.archiveState ?? 'all';
    const includeReject = opts.includeReject ?? 0;
    const run = this.database.transaction(() => {
      this.ensureSyncState(accountKey, archiveState, includeReject);
      const current = this.getSyncState(accountKey, archiveState, includeReject)!;
      const nextGeneration = current.generation + 1;
      this.database.prepare(`
        UPDATE radar_sync_state SET generation = ?, rebuilding = 1, sync_token = NULL, stage_cursor = NULL
        WHERE account_key = ? AND archive_state = ? AND include_reject = ?
      `).run(nextGeneration, accountKey, archiveState, includeReject);
      this.database.prepare('DELETE FROM radar_tender WHERE account_key = ?').run(accountKey);
      this.database.prepare('DELETE FROM radar_annotation_cache WHERE account_key = ?').run(accountKey);
      this.database.prepare('DELETE FROM radar_annotation_state WHERE account_key = ?').run(accountKey);
      this.database.prepare('DELETE FROM radar_tender_removed WHERE account_key = ?').run(accountKey);
      // R5-2: 403/callers that clean bytes first must not lose attachment index rows here;
      // only explicit metadata-only resets (SYNC_TOKEN_INVALID) drop the index immediately.
      if (opts.includeAttachmentIndex === true) {
        this.database.prepare('DELETE FROM radar_attachment_cache WHERE account_key = ?').run(accountKey);
      }
      return nextGeneration;
    });
    const generation = run();
    this.emitCacheChanged({ reason: 'metadata-cleared' });
    return generation;
  }

  revokeAccountReadPermission(accountKey: string, code: string, opts: { archiveState?: string; includeReject?: number; now?: number; includeAttachmentIndex?: boolean } = {}): void {
    const archiveState = opts.archiveState ?? 'all';
    const includeReject = opts.includeReject ?? 0;
    const now = opts.now ?? this.now();
    const includeAttachmentIndex = opts.includeAttachmentIndex !== false;
    const run = this.database.transaction(() => {
      this.ensureSyncState(accountKey, archiveState, includeReject);
      this.database.prepare(`
        UPDATE radar_sync_state SET sync_token = NULL, rebuilding = 0, stage_cursor = NULL,
          last_error_code = ?, last_error_at = ?
        WHERE account_key = ? AND archive_state = ? AND include_reject = ?
      `).run(code, now, accountKey, archiveState, includeReject);
      this.database.prepare('DELETE FROM radar_tender WHERE account_key = ?').run(accountKey);
      this.database.prepare('DELETE FROM radar_annotation_cache WHERE account_key = ?').run(accountKey);
      this.database.prepare('DELETE FROM radar_annotation_state WHERE account_key = ?').run(accountKey);
      this.database.prepare('DELETE FROM radar_tender_removed WHERE account_key = ?').run(accountKey);
      // R5-2/B16: attachment index rows are only removed after byte cleanup succeeded.
      if (includeAttachmentIndex) {
        this.database.prepare('DELETE FROM radar_attachment_cache WHERE account_key = ?').run(accountKey);
      }
    });
    run();
    // Keep the legacy permission-revoked reason while converging on the shared read-forbidden UI event.
    this.emitCacheChanged({ reason: 'permission-revoked', errorCode: code });
    this.emitCacheChanged({ reason: 'read-forbidden', code, errorCode: code });
  }

  /** Public hook so coordinator byte-cleanup failures surface through onAttachmentCleanupError. */
  reportAttachmentCleanupError(code: string, count = 1, reason = 'attachment-cleanup-failed'): void {
    this.onAttachmentCleanupError?.({ reason, code, count });
  }

  private patchPayloadArchiveState(accountKey: string, id: string, archiveState: 'active' | 'archived', fetchedAt: number): void {
    const row = this.database.prepare('SELECT payload_json AS payloadJson FROM radar_tender WHERE account_key = ? AND id = ?')
      .get(accountKey, id) as { payloadJson: string } | undefined;
    if (!row) return;
    try {
      const payload = object(JSON.parse(row.payloadJson));
      if (!payload) return;
      payload.archiveState = archiveState;
      this.database.prepare('UPDATE radar_tender SET payload_json = ?, fetched_at = ? WHERE account_key = ? AND id = ?')
        .run(JSON.stringify(payload), fetchedAt, accountKey, id);
    } catch { /* leave payload untouched when unparseable */ }
  }

  /**
   * Atomic per-page delta application (design §3.3/§3.4): items upsert -> removed
   * handling -> token commit ONLY on `hasMore=false`, all in one transaction.
   */
  applyDeltaPageForCoordinator(accountKey: string, input: RadarDeltaPageInput): RadarDeltaPageResult {
    const now = input.now ?? this.now();
    const diagnostics: string[] = [];
    const events: Array<Omit<RadarCacheChangedEvent, 'type'>> = [];
    const cleanupTenders: string[] = [];
    let itemsAccepted = 0;
    let removedApplied = 0;
    let removedIgnored = 0;
    let committed = false;
    let applied = false;
    let lastSyncedAt: number | null = null;
    const knownRemoved = new Set(['deleted', 'excluded', 'archived', 'unarchived', 'band_reject', 'unknown']);
    const rawReason = (value: unknown): string => typeof value === 'string' && value.length > 0 ? value : 'unknown';

    // Pure field normalization before the DB transaction (no DB access, no state decisions).
    type PreparedItem =
      | { kind: 'invalid'; diagnostic: string }
      | {
          kind: 'item';
          id: string;
          cols: ReturnType<RadarLifecycleService['tenderColumns']>;
          attachmentIds?: string[];
        };
    const preparedItems: PreparedItem[] = [];
    for (const rawItem of input.items ?? []) {
      const tender = object(rawItem);
      if (!tender) { preparedItems.push({ kind: 'invalid', diagnostic: 'invalid-item' }); continue; }
      const id = tender.id;
      if (typeof id !== 'string' || !id || id.length > 200) {
        preparedItems.push({ kind: 'invalid', diagnostic: 'invalid-item-id' });
        continue;
      }
      let cols: ReturnType<RadarLifecycleService['tenderColumns']>;
      try { cols = this.tenderColumns(tender); }
      catch {
        preparedItems.push({ kind: 'invalid', diagnostic: 'invalid-item-revision' });
        continue;
      }
      const attachmentIds = Array.isArray(tender.attachments)
        ? tender.attachments
          .map((entry) => object(entry)?.id)
          .filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
        : undefined;
      preparedItems.push({
        kind: 'item', id, cols,
        ...(attachmentIds ? { attachmentIds } : {}),
      });
    }

    type PreparedRemoved =
      | { kind: 'invalid-id' }
      | { kind: 'invalid-revision' }
      | { kind: 'entry'; id: string; revision: number; reason: string };
    const preparedRemoved: PreparedRemoved[] = (input.removed ?? []).map((entry) => {
      if (typeof entry.id !== 'string' || !entry.id || entry.id.length > 200) return { kind: 'invalid-id' };
      if (!Number.isSafeInteger(entry.revision) || entry.revision < 0) return { kind: 'invalid-revision' };
      const reasonRaw = rawReason(entry.reason);
      return {
        kind: 'entry',
        id: entry.id,
        revision: entry.revision,
        reason: knownRemoved.has(reasonRaw) ? reasonRaw : 'unknown',
      };
    });

    // Prepare all statements once per call, outside the transaction.
    const tombstoneStmt = this.database.prepare(`
      SELECT account_key AS accountKey, id, reason, revision, last_title AS lastTitle,
             removed_at AS removedAt, acknowledged
      FROM radar_tender_removed WHERE account_key = ? AND id = ?
    `);
    const tenderStmt = this.database.prepare('SELECT revision, title FROM radar_tender WHERE account_key = ? AND id = ?');
    const upsertTenderStmt = this.database.prepare(`
      INSERT INTO radar_tender(
        account_key, id, revision, detail_revision, content_version, attachments_version,
        archive_state, archived_at, archive_reason, title, buyer, deadline, updated_at,
        payload_json, fetched_at, hidden, hidden_reason, generation
      ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)
      ON CONFLICT(account_key, id) DO UPDATE SET
        revision = excluded.revision,
        detail_revision = NULL,
        content_version = excluded.content_version,
        attachments_version = excluded.attachments_version,
        archive_state = excluded.archive_state,
        archived_at = excluded.archived_at,
        archive_reason = excluded.archive_reason,
        title = excluded.title,
        buyer = excluded.buyer,
        deadline = excluded.deadline,
        updated_at = excluded.updated_at,
        payload_json = excluded.payload_json,
        fetched_at = excluded.fetched_at,
        hidden = 0,
        hidden_reason = NULL,
        generation = excluded.generation
      WHERE excluded.revision >= radar_tender.revision
    `);
    const deleteTombstoneStmt = this.database.prepare('DELETE FROM radar_tender_removed WHERE account_key = ? AND id = ?');
    const upsertRemovedStmt = this.database.prepare(`
      INSERT INTO radar_tender_removed(account_key, id, reason, revision, last_title, removed_at, acknowledged)
      VALUES (?, ?, ?, ?, ?, ?, 0)
      ON CONFLICT(account_key, id) DO UPDATE SET
        reason = excluded.reason, revision = excluded.revision, last_title = excluded.last_title,
        removed_at = excluded.removed_at, acknowledged = 0
      WHERE excluded.revision >= radar_tender_removed.revision
    `);
    const deleteTenderStmt = this.database.prepare('DELETE FROM radar_tender WHERE account_key = ? AND id = ?');
    const deleteAnnotationCacheStmt = this.database.prepare('DELETE FROM radar_annotation_cache WHERE account_key = ? AND tender_id = ?');
    const deleteAnnotationStateStmt = this.database.prepare('DELETE FROM radar_annotation_state WHERE account_key = ? AND tender_id = ?');
    const updateArchiveStateStmt = this.database.prepare('UPDATE radar_tender SET archive_state = ? WHERE account_key = ? AND id = ?');
    const updateHiddenStmt = this.database.prepare('UPDATE radar_tender SET hidden = 1, hidden_reason = ? WHERE account_key = ? AND id = ?');
    const updateSyncStateStmt = this.database.prepare(`
      UPDATE radar_sync_state
      SET sync_token = ?, last_synced_at = ?, last_full_sync_at = ?, rebuilding = 0,
          stage_cursor = NULL, last_error_code = NULL, last_error_at = NULL
      WHERE account_key = ? AND archive_state = 'all' AND include_reject = 0 AND generation = ?
    `);
    const selectPayloadStmt = this.database.prepare('SELECT payload_json AS payloadJson FROM radar_tender WHERE account_key = ? AND id = ?');
    const updatePayloadStmt = this.database.prepare('UPDATE radar_tender SET payload_json = ?, fetched_at = ? WHERE account_key = ? AND id = ?');
    const attachmentRowsStmt = this.database.prepare(`
      SELECT account_key AS accountKey, tender_id AS tenderId, attachment_id AS attachmentId,
             attachments_version AS attachmentsVersion, path, name, content_type AS contentType,
             size_bytes AS sizeBytes, downloaded_at AS downloadedAt, last_access_at AS lastAccessAt,
             superseded, archived_owner AS archivedOwner
      FROM radar_attachment_cache WHERE account_key = ? AND tender_id = ?
    `);
    const updateAttachmentFlagsStmt = this.database.prepare(`
      UPDATE radar_attachment_cache SET superseded = ?, archived_owner = ?
      WHERE account_key = ? AND tender_id = ? AND attachment_id = ? AND attachments_version = ?
    `);

    const syncAttachmentFlagsInTx = (
      targetAccountKey: string,
      tenderId: string,
      flags: { attachments?: string[]; archiveState?: string },
    ): void => {
      const rows = attachmentRowsStmt.all(targetAccountKey, tenderId) as RadarAttachmentIndexRow[];
      if (!rows.length) return;
      const listed = flags.attachments ? new Set(flags.attachments) : undefined;
      for (const row of rows) {
        let superseded = row.superseded;
        let archivedOwner = row.archivedOwner;
        if (flags.archiveState === 'archived') archivedOwner = 1;
        else if (flags.archiveState === 'active') archivedOwner = 0;
        if (listed) superseded = listed.has(row.attachmentId) ? 0 : 1;
        if (superseded === row.superseded && archivedOwner === row.archivedOwner) continue;
        updateAttachmentFlagsStmt.run(
          superseded, archivedOwner, targetAccountKey, row.tenderId, row.attachmentId, row.attachmentsVersion,
        );
      }
    };

    const patchPayloadArchiveStateInTx = (targetAccountKey: string, id: string, archiveState: 'active' | 'archived'): void => {
      const row = selectPayloadStmt.get(targetAccountKey, id) as { payloadJson: string } | undefined;
      if (!row) return;
      try {
        const payload = object(JSON.parse(row.payloadJson));
        if (!payload) return;
        payload.archiveState = archiveState;
        updatePayloadStmt.run(JSON.stringify(payload), now, targetAccountKey, id);
      } catch { /* leave payload untouched when unparseable */ }
    };

    const run = this.database.transaction(() => {
      const state = this.getSyncState(accountKey);
      if (!state || state.generation !== input.generation) return;
      applied = true;
      lastSyncedAt = state.lastSyncedAt;

      for (const prepared of preparedItems) {
        if (prepared.kind === 'invalid') { diagnostics.push(prepared.diagnostic); continue; }
        const { id, cols, attachmentIds } = prepared;
        const tombstone = tombstoneStmt.get(accountKey, id) as { revision: number } | undefined;
        if (tombstone && cols.revision < tombstone.revision) { diagnostics.push('stale-item-blocked-by-tombstone'); continue; }
        const info = upsertTenderStmt.run(
          accountKey, id, cols.revision, cols.contentVersion, cols.attachmentsVersion,
          cols.archiveState, cols.archivedAt, cols.archiveReason, cols.title, cols.buyer, cols.deadline, cols.updatedAt,
          cols.payloadJson, now, input.generation,
        );
        if (info.changes > 0) {
          itemsAccepted += 1;
          deleteTombstoneStmt.run(accountKey, id);
          syncAttachmentFlagsInTx(accountKey, id, {
            ...(attachmentIds ? { attachments: attachmentIds } : {}),
            archiveState: cols.archiveState,
          });
          events.push({ reason: 'tender-upserted', tenderId: id, revision: cols.revision, detailRevision: null });
        } else {
          diagnostics.push('stale-item-ignored');
        }
      }

      const handleRemoved = (entry: PreparedRemoved): void => {
        if (entry.kind === 'invalid-id') { removedIgnored += 1; return; }
        if (entry.kind === 'invalid-revision') {
          removedIgnored += 1;
          diagnostics.push('invalid-removed-revision');
          return;
        }
        if (input.full) { removedIgnored += 1; return; }
        const { id, revision, reason } = entry;
        const tender = tenderStmt.get(accountKey, id) as { revision: number; title: string } | undefined;
        const existing = tombstoneStmt.get(accountKey, id) as { revision: number; lastTitle: string | null } | undefined;
        if (!tender && !existing) { removedIgnored += 1; return; }
        if (tender && revision < tender.revision) { removedIgnored += 1; return; }
        if (existing && revision < existing.revision) { removedIgnored += 1; return; }
        const lastTitle = tender?.title ?? existing?.lastTitle ?? null;
        if (reason === 'deleted' || reason === 'excluded') {
          if (tender) deleteTenderStmt.run(accountKey, id);
          upsertRemovedStmt.run(accountKey, id, reason, revision, lastTitle, now);
          deleteAnnotationCacheStmt.run(accountKey, id);
          deleteAnnotationStateStmt.run(accountKey, id);
          cleanupTenders.push(id);
          removedApplied += 1;
          events.push({ reason: 'tender-removed', tenderId: id, revision });
          return;
        }
        if (reason === 'archived') {
          if (tender) {
            updateArchiveStateStmt.run('archived', accountKey, id);
            patchPayloadArchiveStateInTx(accountKey, id, 'archived');
            syncAttachmentFlagsInTx(accountKey, id, { archiveState: 'archived' });
          }
          upsertRemovedStmt.run(accountKey, id, 'archived', revision, lastTitle, now);
          removedApplied += 1;
          events.push({ reason: 'tender-removed', tenderId: id, revision });
          return;
        }
        if (reason === 'unarchived') {
          if (tender) {
            updateArchiveStateStmt.run('active', accountKey, id);
            patchPayloadArchiveStateInTx(accountKey, id, 'active');
            syncAttachmentFlagsInTx(accountKey, id, { archiveState: 'active' });
          }
          deleteTombstoneStmt.run(accountKey, id);
          removedApplied += 1;
          events.push({ reason: 'tender-unremoved', tenderId: id, revision });
          return;
        }
        // band_reject / unknown: hide from default list, keep payload, write tombstone, keep attachments.
        if (tender) updateHiddenStmt.run(reason, accountKey, id);
        upsertRemovedStmt.run(accountKey, id, reason, revision, lastTitle, now);
        removedApplied += 1;
        events.push({ reason: 'tender-removed', tenderId: id, revision });
      };

      if (input.full && (input.removed?.length ?? 0) > 0) {
        diagnostics.push('full-sync-removed-ignored');
        removedIgnored += input.removed.length;
      } else {
        for (const entry of preparedRemoved) handleRemoved(entry);
      }

      if (!input.hasMore) {
        const fullSyncAt = input.full ? now : state.lastFullSyncAt;
        const info = updateSyncStateStmt.run(
          input.syncToken ?? null, now, fullSyncAt, accountKey, input.generation,
        );
        committed = info.changes > 0;
        if (committed) lastSyncedAt = now;
      }
    });
    run();

    if (applied && cleanupTenders.length) {
      for (const tenderId of cleanupTenders) {
        void this.scheduleAttachmentCleanup(accountKey, tenderId, 'tender-removed');
      }
    }
    const deferEvents = input.deferEvents === true;
    if (applied && !deferEvents) {
      for (const event of events) this.emitCacheChanged(event);
    }
    const result: RadarDeltaPageResult = {
      applied, itemsAccepted, removedApplied, removedIgnored, diagnostics, committed, lastSyncedAt,
    };
    if (deferEvents) result.events = events.map((event) => ({ ...event }));
    return result;
  }

  private metadataCacheRowCount(accountKey: string): number {
    const tables = ['radar_tender', 'radar_annotation_cache', 'radar_annotation_state', 'radar_tender_removed'] as const;
    let total = 0;
    for (const table of tables) {
      const row = this.database.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE account_key = ?`).get(accountKey) as { count: number };
      total += row.count;
    }
    return total;
  }

  private isForbiddenErrorCode(code: string | null | undefined): boolean {
    return code === 'FORBIDDEN' || code === 'ACCESS_DISABLED' || code === 'PLATFORM_ACCESS_DISABLED';
  }

  private isMetadataClearedState(accountKey: string, state: RadarSyncState | undefined): boolean {
    if (!state || state.syncToken !== null || this.metadataCacheRowCount(accountKey) !== 0) return false;
    const code = state.lastErrorCode;
    // A forbidden-completed state counts as cleared even with rebuilding=0 (coordinator
    // revokeAccountReadPermission). A rebuilding=1 state only counts when it is not carrying a
    // non-forbidden error such as SYNC_TOKEN_INVALID, which must still be overwritten to forbidden.
    if (this.isForbiddenErrorCode(code)) return true;
    return state.rebuilding === 1 && !code;
  }

  /** True when read-403 cleanup already completed for this account (coordinator or hub path). */
  isReadForbiddenStateCleared(accountKey: string, opts: { archiveState?: string; includeReject?: number } = {}): boolean {
    const state = this.getSyncState(accountKey, opts.archiveState ?? 'all', opts.includeReject ?? 0);
    return this.isMetadataClearedState(accountKey, state);
  }

  /** True when any attachment index row remains for this account (failed cleanup retry check). */
  hasAccountAttachmentIndex(accountKey: string): boolean {
    const row = this.database.prepare('SELECT 1 AS present FROM radar_attachment_cache WHERE account_key = ? LIMIT 1').get(accountKey);
    return Boolean(row);
  }

  /**
   * Idempotent read-403 / metadata cleanup: hub onReadForbidden, coordinator revoke and direct
   * service calls may all hit this path, but generation must only advance once per cleared state.
   */
  ensureMetadataCleared(accountKey: string, errorCode?: string, opts: { archiveState?: string; includeReject?: number } = {}): number {
    const archiveState = opts.archiveState ?? 'all';
    const includeReject = opts.includeReject ?? 0;
    const state = this.getSyncState(accountKey, archiveState, includeReject);
    const alreadyCleared = this.isMetadataClearedState(accountKey, state);
    const generation = alreadyCleared ? state!.generation : this.clearAccountMetadataCache(accountKey, { archiveState, includeReject, includeAttachmentIndex: false });
    // Preserve the first/original forbidden error code on idempotent repeat (e.g. ACCESS_DISABLED
    // must not be overwritten by a follow-up FORBIDDEN local action; design §3.5 last_error_code=原始 code).
    // A non-forbidden state (e.g. SYNC_TOKEN_INVALID mid-rebuild) is NOT already cleared above and
    // gets overwritten to the read-403 code plus a read-forbidden broadcast for P1-4 consumers.
    if (errorCode) {
      const existing = state?.lastErrorCode ?? null;
      const preserveExisting = alreadyCleared && this.isForbiddenErrorCode(existing);
      const nextCode = preserveExisting ? existing! : errorCode;
      if (!preserveExisting) {
        this.recordSyncError(accountKey, nextCode, { archiveState, includeReject });
        this.emitCacheChanged({ reason: 'read-forbidden', code: nextCode });
      }
    }
    return generation;
  }

  /** Account switch cleanup (no-op for unconfirmed). */
  handleAccountChange(
    previousAccountKey: string | undefined,
    nextAccountKey: string | undefined,
    opts: { includeAttachmentIndex?: boolean } = {},
  ): void {
    if (previousAccountKey && previousAccountKey !== nextAccountKey) {
      this.clearAccountCloudCache(previousAccountKey, opts);
    }
    this.emitCacheChanged({ reason: 'account-changed' });
  }

  /** Keep a detail payload fresh after a 304 (never treats 304 as an error/empty body). */
  markDetailFresh(accountKey: string, id: string): void {
    this.database.prepare('UPDATE radar_tender SET fetched_at = ? WHERE account_key = ? AND id = ?')
      .run(this.now(), accountKey, id);
  }

  private deleteTenderMetadataAndAnnotations(accountKey: string, tenderId: string): void {
    this.database.prepare('DELETE FROM radar_tender WHERE account_key = ? AND id = ?').run(accountKey, tenderId);
    this.database.prepare('DELETE FROM radar_annotation_cache WHERE account_key = ? AND tender_id = ?').run(accountKey, tenderId);
    this.database.prepare('DELETE FROM radar_annotation_state WHERE account_key = ? AND tender_id = ?').run(accountKey, tenderId);
  }

  /**
   * Unified transactional delete helper (B3 + R5-2): tombstone + row + annotation cache commit
   * together (attachment index rows are retained), then P1-5 bytes-first cleanup removes bytes and
   * deletes the attachment index only on success; failures keep index rows retryable and report.
   */
  async deleteTenderCompletely(
    accountKey: string,
    tenderId: string,
    opts: { reason?: string; revision?: number; code?: string; current?: TenderConflictCurrent; eventReason?: string; lastTitle?: string; cleanupAttachments?: boolean; forceTombstone?: boolean } = {},
  ): Promise<{ changed: boolean; revision: number }> {
    const reason = opts.reason ?? 'deleted';
    const row = this.database.prepare('SELECT revision, title FROM radar_tender WHERE account_key = ? AND id = ?')
      .get(accountKey, tenderId) as { revision: number; title: string } | undefined;
    const existing = this.getRemovedRaw(accountKey, tenderId);
    if (!row && !existing && !opts.forceTombstone) {
      // Unknown id: no tombstone, but still best-effort clean any orphan bytes under the account root
      // unless the caller explicitly disabled attachment cleanup (non-delete reasons).
      if (opts.cleanupAttachments !== false) await this.performAttachmentCleanup(accountKey, tenderId, reason);
      return { changed: false, revision: opts.revision ?? 0 };
    }
    const targetRevision = opts.revision ?? Math.max(row?.revision ?? 0, existing?.revision ?? 0);
    const run = this.database.transaction(() => {
      // R5-2: DB transaction removes tender/annotation + writes tombstone only. Attachment
      // index rows are deleted by the P1-5 cleanup hook after all bytes are removed.
      if (row) this.deleteTenderMetadataAndAnnotations(accountKey, tenderId);
      const lastTitle = opts.lastTitle ?? row?.title ?? existing?.lastTitle ?? undefined;
      this.upsertTombstoneRaw(accountKey, {
        id: tenderId, reason, revision: targetRevision,
        ...(lastTitle !== undefined ? { lastTitle } : {}),
      });
    });
    run();
    if (opts.cleanupAttachments !== false) await this.performAttachmentCleanup(accountKey, tenderId, reason);
    this.emitCacheChanged({
      reason: opts.eventReason ?? 'tender-removed',
      tenderId, revision: targetRevision,
      deleted: reason === 'deleted' || reason === 'excluded',
      removedReason: reason,
      ...(opts.code ? { code: opts.code } : {}),
      ...(opts.current ? { current: opts.current } : {}),
    });
    return { changed: true, revision: targetRevision };
  }

  /**
   * Apply one delta page and, when hasMore=false, commit the token in the SAME transaction.
   * hasMore=true never writes `sync_token`/clears `rebuilding`; full-sync pages ignore any removed rows.
   */
  applyDeltaPage(accountKey: string, page: TenderDelta, options: RadarDeltaApplyOptions): RadarDeltaApplyResult {
    this.ensureSyncState(accountKey, options.archiveState, options.includeReject);
    const state = this.getSyncState(accountKey, options.archiveState, options.includeReject)!;
    const generation = state.generation;
    const fetchedAt = this.now();
    let itemsApplied = 0;
    let removedApplied = 0;
    const removedDeleted: string[] = [];
    const removedCleanup: Array<{ id: string; reason: string }> = [];
    let tokenCommitted = false;
    const run = this.database.transaction(() => {
      for (const rawItem of page.items) {
        const tender = object(rawItem);
        if (!tender) continue;
        const id = tender.id;
        if (typeof id !== 'string' || !id || id.length > 200) continue;
        const cols = this.tenderColumns(tender);
        if (this.upsertTenderRaw(accountKey, tender, cols, 'delta', generation, fetchedAt)) {
          itemsApplied += 1;
          // R5-3: delta items share the same P1-5 attachment flag sync as upsertTender.
          this.syncAttachmentFlagsForTender(accountKey, tender);
        }
      }
      // Defensive first-full rule: even if a buggy/mocked server returns removed during a
      // full sync before the first hasMore=false, never delete rows or write tombstones.
      if (!options.full) {
        for (const entry of page.removed) {
          const applied = this.applyRemovedInTransaction(accountKey, entry, removedDeleted, removedCleanup);
          if (applied) removedApplied += 1;
        }
      }
      if (!options.hasMore) {
        const current = this.getSyncState(accountKey, options.archiveState, options.includeReject)!;
        this.database.prepare(`
          UPDATE radar_sync_state
          SET sync_token = ?, last_synced_at = ?, last_full_sync_at = ?, rebuilding = 0,
              stage_cursor = NULL, last_error_code = NULL
          WHERE account_key = ? AND archive_state = ? AND include_reject = ?
        `).run(
          options.syncToken, fetchedAt, options.full ? fetchedAt : current.lastFullSyncAt,
          accountKey, options.archiveState, options.includeReject,
        );
        tokenCommitted = true;
      }
    });
    run();
    for (const pending of removedCleanup) {
      void this.scheduleAttachmentCleanup(accountKey, pending.id, pending.reason);
    }
    if (itemsApplied || removedApplied || tokenCommitted) {
      this.emitCacheChanged({
        reason: 'delta-applied',
        removedCount: removedApplied,
        ...(tokenCommitted ? { detailRevision: null } : {}),
      });
    }
    return { items: itemsApplied, removed: removedApplied, tokenCommitted, removedDeleted };
  }

  private applyRemovedInTransaction(
    accountKey: string,
    entry: TenderDeltaRemoved,
    removedDeleted: string[],
    removedCleanup: Array<{ id: string; reason: string }>,
  ): boolean {
    const reason = entry.reason;
    const tender = this.database.prepare('SELECT revision, title FROM radar_tender WHERE account_key = ? AND id = ?')
      .get(accountKey, entry.id) as { revision: number; title: string } | undefined;
    const existing = this.getRemovedRaw(accountKey, entry.id);
    if (!tender && !existing) return false;
    if (tender && entry.revision < tender.revision) return false;
    if (existing && entry.revision < existing.revision) return false;
    const lastTitle = tender?.title ?? existing?.lastTitle ?? undefined;
    if (reason === 'deleted' || reason === 'excluded') {
      if (tender) this.deleteTenderMetadataAndAnnotations(accountKey, entry.id);
      const applied = this.upsertTombstoneRaw(accountKey, { id: entry.id, reason, revision: entry.revision, ...(lastTitle ? { lastTitle } : {}) });
      if (applied) {
        removedDeleted.push(entry.id);
        removedCleanup.push({ id: entry.id, reason });
      }
      return applied;
    }
    if (reason === 'band_reject' || reason === 'unknown') {
      if (tender) {
        this.database.prepare('UPDATE radar_tender SET hidden = 1, hidden_reason = ? WHERE account_key = ? AND id = ?')
          .run(reason, accountKey, entry.id);
      }
      return this.writeRemovedRaw(accountKey, { id: entry.id, reason, revision: entry.revision, lastTitle });
    }
    if (reason === 'archived') {
      if (tender) {
        this.database.prepare("UPDATE radar_tender SET archive_state = 'archived' WHERE account_key = ? AND id = ?")
          .run(accountKey, entry.id);
        this.syncAttachmentFlags(accountKey, entry.id, { archiveState: 'archived' });
      }
      return this.writeRemovedRaw(accountKey, { id: entry.id, reason, revision: entry.revision, lastTitle });
    }
    if (reason === 'unarchived') {
      if (tender) {
        this.database.prepare("UPDATE radar_tender SET archive_state = 'active' WHERE account_key = ? AND id = ?")
          .run(accountKey, entry.id);
        this.syncAttachmentFlags(accountKey, entry.id, { archiveState: 'active' });
      }
      this.database.prepare('DELETE FROM radar_tender_removed WHERE account_key = ? AND id = ?').run(accountKey, entry.id);
      return true;
    }
    return false;
  }

  /** Single-flight delta sync coordinator with full/incremental token rules (desktop design §3.3/§3.5). */
  async sync(options: RadarSyncOptions = {}): Promise<RadarSyncResult> {
    let accountKey = options.accountKey;
    if (!accountKey) {
      const resolved = this.resolveAccount();
      if (resolved.state === 'unconfirmed') {
        return { ok: false, status: 'identity_unconfirmed', error: { code: 'IDENTITY_UNCONFIRMED', message: '当前账号尚未确认，请联网后重试' } };
      }
      accountKey = resolved.accountKey;
    }
    const caps = options.capabilities;
    if (caps) {
      if (caps.state === 'legacy') return { ok: true, skipped: true, reason: 'legacy', status: 'legacy' };
      if (caps.state === 'capability_unknown' || caps.confirmed === false) {
        return { ok: true, skipped: true, reason: 'capability-unknown', status: 'capability_unknown' };
      }
      if (caps.enabled?.delta !== true) return { ok: true, skipped: true, reason: 'delta-disabled', status: 'delta_disabled' };
    }
    // Desktop P1 single-bucket invariant (§3.1/§6.2): always (all, includeReject=0) internally;
    // any active/archived/1 input is normalized so shared generation/read filters stay consistent.
    const archiveState = 'all';
    const includeReject = 0;
    // Per-bit capability gate (§1.3/§10.2 #3/#51): only ready+lifecycle=true sends the new
    // archiveState/includeReject delta window; otherwise omit both (server defaults active) and
    // defensively filter archived rows/removed entries from the response.
    const lifecycleWindow = caps !== undefined && caps.state === 'ready' && caps.enabled?.lifecycle === true;
    if (!this.requestFn) {
      return { ok: false, status: 'unavailable', error: { code: 'SYNC_UNAVAILABLE', message: '同步通道不可用' } };
    }
    const key = accountKey;
    const running = this.syncInflight.get(key);
    // B6/§3.2 single-flight: force only affects outer cooldown/throttle, never bypasses in-flight join.
    if (running) return running;
    const task = this.runSync(accountKey, archiveState, includeReject, options.limit ?? 100, lifecycleWindow);
    this.syncInflight.set(key, task);
    try {
      return await task;
    } finally {
      if (this.syncInflight.get(key) === task) this.syncInflight.delete(key);
    }
  }

  private errorFromResult(result: RadarSyncHttpResult): { code?: string; originalCode?: string; message?: string } {
    const root = object(result.data);
    const nested = object(root?.error);
    const code = typeof nested?.code === 'string' ? nested.code : typeof root?.code === 'string' ? root.code : undefined;
    const original = typeof nested?.originalCode === 'string' ? nested.originalCode : undefined;
    const message = typeof nested?.message === 'string' ? nested.message : typeof root?.message === 'string' ? root.message : undefined;
    return { ...(code ? { code } : {}), ...(original ? { originalCode: original } : {}), ...(message ? { message } : {}) };
  }

  private async runSync(accountKey: string, archiveState: string, includeReject: number, limit: number, lifecycleWindow: boolean): Promise<RadarSyncResult> {
    const requestFn = this.requestFn!;
    const safeLimit = Math.min(100, Math.max(1, Math.floor(limit)));
    const existing = this.getSyncState(accountKey, archiveState, includeReject);
    let full = !existing || !existing.syncToken || existing.rebuilding === 1;
    if (full) {
      // First full starts by persisting generation+rebuilding=1 and clearing old rows atomically.
      this.beginFullSync(accountKey, archiveState, includeReject);
    }
    let since: string | undefined = full ? undefined : existing!.syncToken!;
    let rebuiltOnce = false;
    let pages = 0;
    let items = 0;
    let removed = 0;
    let syncToken: string | null = full ? null : since ?? null;
    for (;;) {
      if (pages >= this.maxPages) {
        this.recordSyncError(accountKey, 'MAX_PAGES_EXCEEDED', { archiveState, includeReject });
        return { ok: false, status: 'rebuilding', error: { code: 'MAX_PAGES_EXCEEDED', message: '同步分页超过上限' } };
      }
      const query: Record<string, string | number> = { limit: safeLimit };
      if (lifecycleWindow) { query.archiveState = archiveState; query.includeReject = includeReject; }
      if (since) query.since = since;
      let result: RadarSyncHttpResult;
      try {
        result = await requestFn({
          method: 'GET', path: '/v1/tenders/delta', query,
          // Delta sync never sends If-None-Match by default; ETag must not replace hasMore/syncToken.
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'sync request failed';
        this.recordSyncError(accountKey, 'TRANSPORT_ERROR', { archiveState, includeReject });
        return { ok: false, status: 'offline_stale', error: { code: 'TRANSPORT_ERROR', message } };
      }
      const envelope = this.errorFromResult(result);
      if (result.status === 400 && envelope.code === 'SYNC_TOKEN_INVALID') {
        // Never retry the rejected token in a loop: clear metadata cache (attachment bytes kept),
        // clear token via new generation/rebuilding, then rebuild once without `since`.
        if (rebuiltOnce) {
          this.recordSyncError(accountKey, 'SYNC_TOKEN_INVALID', { archiveState, includeReject });
          return { ok: false, status: 'rebuilding', error: { code: 'SYNC_TOKEN_INVALID', message: envelope.message ?? 'sync token invalid' } };
        }
        rebuiltOnce = true;
        // SYNC_TOKEN_INVALID is a metadata-only reset: index rows are dropped while bytes stay (existing contract).
        this.clearAccountMetadataCache(accountKey, { archiveState, includeReject, includeAttachmentIndex: true });
        full = true;
        since = undefined;
        pages = 0;
        items = 0;
        removed = 0;
        syncToken = null;
        continue;
      }
      if (result.status === 403) {
        const rawCode = envelope.originalCode ?? envelope.code;
        const code = envelope.code === 'ACCESS_DISABLED' || envelope.code === 'PLATFORM_ACCESS_DISABLED' || rawCode === 'ACCESS_DISABLED' || rawCode === 'PLATFORM_ACCESS_DISABLED'
          ? 'ACCESS_DISABLED' : 'FORBIDDEN';
        // Read 403 forbids clearing login tokens; idempotent metadata cleanup + reset syncToken.
        // Attachments use P1-5 bytes-first cleanup (failed delete keeps index rows for retry).
        this.ensureMetadataCleared(accountKey, code, { archiveState, includeReject });
        await this.cleanupAccountAttachments(accountKey, 'forbidden');
        return {
          ok: false, status: 'forbidden', forbidden: true,
          error: {
            code, status: 403, message: envelope.message ?? 'forbidden',
            ...(rawCode ? { originalCode: rawCode } : {}),
          },
        };
      }
      if (result.status === 401) {
        const code = envelope.code ?? 'AUTHENTICATION_REQUIRED';
        this.recordSyncError(accountKey, code, { archiveState, includeReject });
        // Only 401 clears login tokens; the platform session path owns that (not this service).
        this.authRequiredFn?.();
        return { ok: false, status: 'auth_required', authRequired: true, error: { code, status: 401, message: envelope.message ?? 'authentication required' } };
      }
      if (result.status === 304) {
        // 304 only means “this request unchanged”; never infer hasMore/syncToken from it.
        if (!full && since) {
          this.database.prepare('UPDATE radar_sync_state SET last_synced_at = ? WHERE account_key = ? AND archive_state = ? AND include_reject = ?')
            .run(this.now(), accountKey, archiveState, includeReject);
          return { ok: true, status: 'synced', pages, items, removed, syncToken };
        }
        this.recordSyncError(accountKey, 'UNEXPECTED_304', { archiveState, includeReject });
        return { ok: false, status: 'rebuilding', error: { code: 'UNEXPECTED_304', message: '首次全量不能以 304 完成' } };
      }
      if (result.status < 200 || result.status >= 300) {
        const code = envelope.code ?? (result.status >= 500 ? 'SERVICE_UNAVAILABLE' : `HTTP_${result.status}`);
        this.recordSyncError(accountKey, code, { archiveState, includeReject });
        const status = result.status === 429 ? 'rate_limited' : result.status === 400 ? 'validation_error' : 'offline_stale';
        return { ok: false, status, error: { code, status: result.status, message: envelope.message ?? 'sync failed' } };
      }
      const rawPage = normalizeTenderDelta(result.data);
      // lifecycle=false has no archive lifecycle: defensively keep only active rows and drop
      // archived/unarchived window-move removed entries even if a server sends them.
      const page = lifecycleWindow ? rawPage : {
        ...rawPage,
        items: rawPage.items.filter((item) => item.archiveState !== 'archived'),
        removed: rawPage.removed.filter((entry) => entry.reason !== 'archived' && entry.reason !== 'unarchived'),
      };
      const applied = this.applyDeltaPage(accountKey, page, {
        full, archiveState, includeReject, hasMore: page.hasMore, syncToken: page.syncToken, nextCursor: page.nextCursor,
      });
      pages += 1;
      items += applied.items;
      removed += applied.removed;
      if (applied.removedDeleted.length) {
        // applyDeltaPage scheduled unified P1-5 cleanup for each removed tender; await before returning.
        await this.whenAttachmentCleanupsSettled();
      }
      if (page.hasMore) {
        if (!page.nextCursor) {
          this.recordSyncError(accountKey, 'INVALID_DELTA_PAGE', { archiveState, includeReject });
          return { ok: false, status: 'rebuilding', error: { code: 'INVALID_DELTA_PAGE', message: 'hasMore=true 但没有 nextCursor' } };
        }
        since = page.nextCursor;
        syncToken = full ? null : since;
        continue;
      }
      // Only hasMore=false reached here; applyDeltaPage committed the token atomically.
      syncToken = page.syncToken ?? null;
      return { ok: true, status: 'synced', pages, items, removed, syncToken };
    }
  }

  /**
   * Shared main-process 409/428 `error.current` merge (design §5.3/§5.7).
   * Overrides only server fact fields; clears detail_revision; never revives newer tombstones.
   */
  async applyConflictCurrent(accountKey: string, rawCurrent: unknown, code?: string): Promise<RadarConflictApplyResult | undefined> {
    const current = normalizeConflictCurrent(rawCurrent);
    if (!current || typeof current.id !== 'string' || !current.id || !Number.isSafeInteger(current.revision)) return undefined;
    if (current.deletedAt !== null && current.deletedAt !== undefined && String(current.deletedAt).trim()) {
      const result = await this.deleteTenderCompletely(accountKey, current.id, {
        reason: 'deleted', revision: current.revision, code, current, eventReason: 'conflict-current',
      });
      if (!result.changed) {
        this.emitCacheChanged({ reason: 'conflict-current', tenderId: current.id, revision: current.revision, deleted: true, current, ...(code ? { code } : {}) });
      }
      return { accountKey, deleted: true, current };
    }
    const raw = this.database.prepare('SELECT payload_json AS payloadJson FROM radar_tender WHERE account_key = ? AND id = ?')
      .get(accountKey, current.id) as { payloadJson: string } | undefined;
    let base: Record<string, unknown> = {};
    if (raw) {
      try {
        const parsed = object(JSON.parse(raw.payloadJson));
        if (parsed) base = parsed;
      } catch { base = {}; }
    }
    const existingFollowUp = object(base.followUp);
    const existingClaim = object(base.claim);
    const claimedBy = typeof current.claimedBy === 'string' ? current.claimedBy.trim() : '';
    const followUp: Record<string, unknown> = {
      ...(existingFollowUp ?? {}),
      status: current.followUpStatus,
      updatedAt: current.updatedAt,
    };
    if (claimedBy) {
      followUp.ownerUserId = claimedBy;
      if (existingFollowUp?.ownerUserId !== claimedBy) delete followUp.ownerName;
    } else {
      delete followUp.ownerUserId;
      delete followUp.ownerName;
    }
    const merged: Record<string, unknown> = {
      ...base,
      id: current.id,
      privacy: 'team',
      title: current.title,
      updatedAt: current.updatedAt,
      revision: current.revision,
      contentVersion: current.contentVersion,
      attachmentsVersion: current.attachmentsVersion,
      archiveState: current.archiveState,
      archivedAt: current.archivedAt,
      archiveReason: current.archiveReason,
      followUp,
      ...(current.deadline !== null && current.deadline !== undefined ? { deadline: current.deadline } : {}),
    };
    if (current.deadline === null || current.deadline === undefined) delete merged.deadline;
    if (claimedBy) {
      const keepName = existingClaim && existingClaim.userId === claimedBy && typeof existingClaim.userName === 'string' ? existingClaim.userName : '';
      merged.claim = {
        userId: claimedBy,
        userName: keepName,
        claimedAt: typeof existingClaim?.claimedAt === 'string' ? existingClaim.claimedAt : current.updatedAt,
      };
    } else {
      delete merged.claim;
    }
    delete merged.deletedAt;
    const row = this.upsertTender(accountKey, merged, 'conflict');
    if (code) this.emitCacheChanged({ reason: 'conflict-current', tenderId: current.id, revision: current.revision, current, code });
    return { accountKey, deleted: false, ...(row ? { row } : {}), current };
  }

  /** Mark a tender deleted (TENDER_DELETED/404): tombstone + caches in one transaction, then clean bytes. */
  async markTenderDeleted(accountKey: string, tenderId: string, reason = 'deleted', revision?: number, code?: string, current?: TenderConflictCurrent): Promise<boolean> {
    const result = await this.deleteTenderCompletely(accountKey, tenderId, {
      reason, ...(revision !== undefined ? { revision } : {}), ...(code ? { code } : {}), ...(current ? { current } : {}),
    });
    return result.changed;
  }

  /** Write success backfill: parse 6 lifecycle fields, merge dedicated fields, detail_revision=NULL. */
  applyWriteResponse(accountKey: string, tenderId: string, rawData: unknown, action?: string): RadarTenderRow | undefined {
    const data = object(rawData);
    if (!data) return undefined;
    const revision = data.revision;
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) return undefined;
    const raw = this.database.prepare('SELECT payload_json AS payloadJson FROM radar_tender WHERE account_key = ? AND id = ?')
      .get(accountKey, tenderId) as { payloadJson: string } | undefined;
    let base: Record<string, unknown> = {};
    if (raw) {
      try { base = object(JSON.parse(raw.payloadJson)) ?? {}; } catch { base = {}; }
    }
    const merged: Record<string, unknown> = { ...base, id: tenderId, privacy: 'team', revision };
    if (typeof data.title === 'string') merged.title = data.title;
    if (typeof data.updatedAt === 'string') merged.updatedAt = data.updatedAt;
    for (const key of ['contentVersion', 'attachmentsVersion'] as const) {
      if (typeof data[key] === 'number' && Number.isSafeInteger(data[key])) merged[key] = data[key];
    }
    if (data.archiveState === 'active' || data.archiveState === 'archived') merged.archiveState = data.archiveState;
    if (data.archivedAt === null || typeof data.archivedAt === 'string') merged.archivedAt = data.archivedAt;
    if (data.archiveReason === null || data.archiveReason === 'deadline_passed' || data.archiveReason === 'manual') merged.archiveReason = data.archiveReason;
    if (!Object.prototype.hasOwnProperty.call(merged, 'archiveState')) merged.archiveState = 'active';
    // Dedicated response fields per action (old write interfaces keep their old body shape).
    if (action === 'tender.claim' || action === 'tender.release') {
      if (action === 'tender.release') {
        // Release is explicit owner removal: clear local claim/followUp owner facts even though the
        // DELETE response carries no owner fields (contract additive set stays present-only).
        delete merged.claim;
        delete merged.ownerId;
        delete merged.ownerName;
        const followUp = object(merged.followUp);
        if (followUp) {
          const nextFollowUp = { ...followUp };
          delete nextFollowUp.ownerUserId;
          delete nextFollowUp.ownerName;
          merged.followUp = nextFollowUp;
        }
      } else if (typeof data.userId === 'string') {
        merged.claim = {
          userId: data.userId,
          userName: typeof data.userName === 'string' ? data.userName : '',
          claimedAt: typeof data.claimedAt === 'string' ? data.claimedAt : new Date(this.now()).toISOString(),
        };
      }
    } else if (action === 'tender.status') {
      merged.followUp = {
        ...(object(base.followUp) ?? {}),
        ...(typeof data.status === 'string' ? { status: data.status } : {}),
        ...(typeof data.ownerUserId === 'string' ? { ownerUserId: data.ownerUserId } : {}),
        ...(typeof data.note === 'string' ? { note: data.note } : {}),
        ...(typeof data.updatedAt === 'string' ? { updatedAt: data.updatedAt } : {}),
      };
    }
    // PR-1 shared base: legacy tender writes may echo P2 additive fields; merge present-only
    // (missing keys are never written/fabricated; archiveReason stays on the P1 two-value whitelist).
    if (typeof data.opportunityId === 'string' && data.opportunityId.trim()) merged.opportunityId = data.opportunityId;
    if (isStage(data.stage)) merged.stage = data.stage;
    if (typeof data.paused === 'boolean') merged.paused = data.paused;
    const allowedNextStages = normalizeStageList(data.allowedNextStages);
    if (allowedNextStages !== undefined) merged.allowedNextStages = allowedNextStages;
    const adminRollbackStages = normalizeStageList(data.adminRollbackStages);
    if (adminRollbackStages !== undefined) merged.adminRollbackStages = adminRollbackStages;
    if (data.accountId === null) merged.accountId = null;
    else if (typeof data.accountId === 'string' && data.accountId.trim()) merged.accountId = data.accountId;
    if (data.accountMatch === null) merged.accountMatch = null;
    else if (data.accountMatch === 'exact_credit' || data.accountMatch === 'exact_name' || data.accountMatch === 'created') {
      merged.accountMatch = data.accountMatch;
    }
    if (typeof data.creditCodeMissing === 'boolean') merged.creditCodeMissing = data.creditCodeMissing;
    return this.upsertTender(accountKey, merged, 'write');
  }

  /** Resolve a cached tender row id by its payload additive `opportunityId` (N5 lookup helper). */
  tenderIdForOpportunity(accountKey: string, opportunityId: string): string | undefined {
    return this.findCacheRowByOpportunityId(accountKey, opportunityId)?.id;
  }

  private findCacheRowByOpportunityId(accountKey: string, opportunityId: string): { id: string; payload: Record<string, unknown> } | undefined {
    if (!opportunityId) return undefined;
    const rows = this.database.prepare('SELECT id, payload_json AS payloadJson FROM radar_tender WHERE account_key = ?')
      .all(accountKey) as Array<{ id: string; payloadJson: string }>;
    for (const row of rows) {
      let payload: Record<string, unknown> | null = null;
      try { payload = object(JSON.parse(row.payloadJson)); } catch { payload = null; }
      if (payload && (payload.opportunityId === opportunityId || payload.id === opportunityId)) return { id: row.id, payload };
    }
    return undefined;
  }

  private locateOpportunityCacheRow(accountKey: string, tenderId: string | undefined, opportunityId: string | undefined): { id: string; payload: Record<string, unknown> } | undefined {
    if (tenderId) {
      const raw = this.database.prepare('SELECT id, payload_json AS payloadJson FROM radar_tender WHERE account_key = ? AND id = ?')
        .get(accountKey, tenderId) as { id: string; payloadJson: string } | undefined;
      if (raw) {
        let payload: Record<string, unknown> = {};
        try { payload = object(JSON.parse(raw.payloadJson)) ?? {}; } catch { payload = {}; }
        return { id: raw.id, payload };
      }
    }
    return opportunityId ? this.findCacheRowByOpportunityId(accountKey, opportunityId) : undefined;
  }

  private mirrorOpportunityArchiveReason(raw: unknown): string | null {
    if (raw === 'deadline_passed') return 'deadline_passed';
    if (raw === 'manual_abandoned' || raw === 'admin' || raw === 'manual') return 'manual';
    return null;
  }

  private mergeOpportunitySharedFields(
    base: Record<string, unknown>,
    source: {
      revision: number;
      archiveState: 'active' | 'archived';
      archivedAt: string | null;
      archiveReason: unknown;
      stage?: unknown;
      paused?: unknown;
      status?: unknown;
      allowedNextStages?: unknown;
      adminRollbackStages?: unknown;
      ownerId?: string | null;
      ownerName?: string | null;
      accountId?: string | null;
      accountMatch?: unknown;
      creditCodeMissing?: unknown;
      opportunityId?: string | null;
      updatedAt: string;
    },
    hasOwnerFields: boolean,
  ): Record<string, unknown> {
    const existingFollowUp = object(base.followUp) ?? {};
    const existingClaim = object(base.claim);
    const merged: Record<string, unknown> = {
      ...base,
      privacy: 'team',
      revision: source.revision,
      archiveState: source.archiveState,
      archivedAt: source.archivedAt,
      archiveReason: this.mirrorOpportunityArchiveReason(source.archiveReason),
      updatedAt: source.updatedAt,
    };
    if (isStage(source.stage)) merged.stage = source.stage;
    if (typeof source.paused === 'boolean') merged.paused = source.paused;
    const allowed = normalizeStageList(source.allowedNextStages);
    if (allowed !== undefined) merged.allowedNextStages = allowed;
    const rollback = normalizeStageList(source.adminRollbackStages);
    if (rollback !== undefined) merged.adminRollbackStages = rollback;
    if (typeof source.opportunityId === 'string' && source.opportunityId) merged.opportunityId = source.opportunityId;
    if (typeof source.status === 'string' && source.status) {
      merged.followUp = { ...existingFollowUp, status: source.status, updatedAt: source.updatedAt };
    } else {
      merged.followUp = existingFollowUp;
    }
    if (hasOwnerFields) {
      const ownerId = typeof source.ownerId === 'string' && source.ownerId.trim() ? source.ownerId.trim() : null;
      const ownerName = typeof source.ownerName === 'string' && source.ownerName.trim() ? source.ownerName.trim() : null;
      const followUp = { ...(object(merged.followUp) ?? {}) };
      if (ownerId === null) {
        delete merged.claim;
        delete followUp.ownerUserId;
        delete followUp.ownerName;
      } else {
        const sameClaim = existingClaim && existingClaim.userId === ownerId;
        const existingClaimName = sameClaim && typeof existingClaim.userName === 'string' && existingClaim.userName ? existingClaim.userName : '';
        merged.claim = {
          userId: ownerId,
          userName: ownerName ?? existingClaimName,
          claimedAt: sameClaim && typeof existingClaim.claimedAt === 'string' ? existingClaim.claimedAt : source.updatedAt,
        };
        followUp.ownerUserId = ownerId;
        if (ownerName !== null) followUp.ownerName = ownerName;
        else delete followUp.ownerName;
      }
      merged.followUp = followUp;
    }
    if (hasOwnerFields || source.accountId !== undefined || source.accountMatch !== undefined || source.creditCodeMissing !== undefined) {
      const accountId = typeof source.accountId === 'string' && source.accountId.trim() ? source.accountId.trim() : null;
      merged.accountId = accountId;
      merged.accountMatch = source.accountMatch === 'exact_credit' || source.accountMatch === 'exact_name' || source.accountMatch === 'created'
        ? source.accountMatch : null;
      merged.creditCodeMissing = source.creditCodeMissing === true;
    }
    if (Object.prototype.hasOwnProperty.call(merged, 'accountName') && merged.accountId === null) merged.accountName = null;
    return merged;
  }

  /**
   * P2 write success cache merge (contract v1.3 §6.2.0; spec §1.2②):
   * locate existing row by tenderId or opportunityId, merge SQL columns + payload additive,
   * then call the existing `upsertTender(..., 'write')` (detail_revision=NULL, attachment flags, broadcast).
   * When no cache row exists, do nothing (never insert a fabricated tender).
   */
  applyOpportunityWriteResponse(accountKey: string, tenderId: string | undefined, opportunityId: string | undefined, rawData: unknown, action?: string): RadarTenderRow | undefined {
    const data: OpportunityWriteResult = normalizeOpportunityWriteResult(rawData);
    const raw = object(rawData);
    if (!raw || !Number.isSafeInteger(data.revision) || data.revision < 0) return undefined;
    const located = this.locateOpportunityCacheRow(accountKey, tenderId || undefined, opportunityId || data.opportunityId || undefined);
    if (!located) {
      this.onOpportunityWriteMissingRow?.({ action: action ?? 'opportunity.write', accountKey, opportunityId: opportunityId || data.opportunityId || '', ...(tenderId ? { tenderId } : {}) });
      return undefined;
    }
    const base = located.payload;
    const merged = this.mergeOpportunitySharedFields(base, {
      revision: data.revision,
      archiveState: data.archiveState,
      archivedAt: data.archivedAt,
      archiveReason: data.archiveReason,
      stage: raw.stage,
      paused: raw.paused,
      status: raw.status,
      allowedNextStages: raw.allowedNextStages,
      adminRollbackStages: raw.adminRollbackStages,
      ownerId: raw.ownerId === null || typeof raw.ownerId === 'string' ? raw.ownerId as string | null : null,
      ownerName: raw.ownerName === null || typeof raw.ownerName === 'string' ? raw.ownerName as string | null : null,
      accountId: raw.accountId === null || typeof raw.accountId === 'string' ? raw.accountId as string | null : null,
      accountMatch: raw.accountMatch,
      creditCodeMissing: raw.creditCodeMissing,
      opportunityId: data.opportunityId || opportunityId || null,
      updatedAt: data.updatedAt,
    }, true);
    merged.id = located.id;
    merged.privacy = 'team';
    if (typeof raw.title === 'string') merged.title = raw.title;
    if (typeof raw.contentVersion === 'number' && Number.isSafeInteger(raw.contentVersion)) merged.contentVersion = raw.contentVersion;
    if (typeof raw.attachmentsVersion === 'number' && Number.isSafeInteger(raw.attachmentsVersion)) merged.attachmentsVersion = raw.attachmentsVersion;
    return this.upsertTender(accountKey, merged, 'write');
  }

  /**
   * P2 409/428 opportunity `error.current` merge (spec §1.2②): only fields present in current
   * are updated; contentVersion/attachmentsVersion/title/buyer/deadline/archiveOverride stay.
   */
  applyOpportunityConflictCurrent(accountKey: string, rawCurrent: unknown, code?: string): RadarTenderRow | undefined {
    const current: OpportunityConflictCurrent | undefined = normalizeOpportunityConflictCurrent(rawCurrent);
    if (!current) return undefined;
    const located = this.locateOpportunityCacheRow(accountKey, current.tenderId || undefined, current.opportunityId || current.id);
    if (!located) {
      this.onOpportunityWriteMissingRow?.({ action: code ?? 'opportunity.conflict', accountKey, opportunityId: current.opportunityId || current.id, tenderId: current.tenderId });
      return undefined;
    }
    const merged = this.mergeOpportunitySharedFields(located.payload, {
      revision: current.revision,
      archiveState: current.archiveState,
      archivedAt: current.archivedAt,
      archiveReason: current.archiveReason,
      stage: current.stage,
      paused: current.paused,
      status: current.status,
      allowedNextStages: current.allowedNextStages,
      adminRollbackStages: current.adminRollbackStages,
      ownerId: current.ownerId,
      ownerName: current.ownerName,
      accountId: current.accountId,
      accountMatch: current.accountMatch,
      creditCodeMissing: current.creditCodeMissing,
      opportunityId: current.opportunityId || current.id,
      updatedAt: current.updatedAt,
    }, true);
    merged.id = located.id;
    merged.privacy = 'team';
    return this.upsertTender(accountKey, merged, 'conflict');
  }

  /**
   * Detail refresh honoring the ETag gate (design §3.6): If-None-Match only when the
   * cached payload is a complete detail at the same revision; 304 keeps cached data.
   */
  async refreshTenderDetailWithEtag(
    accountKey: string,
    tenderId: string,
    requestFn: RadarSyncRequester,
    options: { conditional?: boolean; fallbackRevision?: number; fallbackTitle?: string } = {},
  ): Promise<{ ok: true; notModified: boolean; row?: RadarTenderRow } | { ok: false; status: number; code: string; message?: string }> {
    const row = this.getTender(accountKey, tenderId);
    const canConditional = options.conditional !== false && this.canUseDetail304(accountKey, tenderId) && row && row.revision > 0;
    const conditionalHeader = canConditional && row ? formatIfMatch(row.revision) : undefined;
    let result: RadarSyncHttpResult;
    try {
      result = await requestFn({
        method: 'GET', path: `/v1/tenders/${encodeURIComponent(tenderId)}`,
        ...(conditionalHeader ? { headers: { 'If-None-Match': conditionalHeader } } : {}),
      });
    } catch (error) {
      return { ok: false, status: 0, code: 'TRANSPORT_ERROR', message: error instanceof Error ? error.message : 'network error' };
    }
    if (result.status === 304) {
      if (!canConditional) return { ok: false, status: 304, code: 'UNEXPECTED_304' };
      this.markDetailFresh(accountKey, tenderId);
      return { ok: true, notModified: true, row: this.getTender(accountKey, tenderId) ?? row };
    }
    if (result.status === 403) {
      const envelope = this.errorFromResult(result);
      const code = envelope.code === 'ACCESS_DISABLED' || envelope.code === 'PLATFORM_ACCESS_DISABLED' ? 'ACCESS_DISABLED' : (envelope.code ?? 'FORBIDDEN');
      this.ensureMetadataCleared(accountKey, code);
      await this.cleanupAccountAttachments(accountKey, 'forbidden');
      return { ok: false, status: 403, code };
    }
    if (result.status === 401) {
      this.authRequiredFn?.();
      return { ok: false, status: 401, code: this.errorFromResult(result).code ?? 'AUTHENTICATION_REQUIRED' };
    }
    if (result.status === 404) {
      // Unified detail-404 handling (B3/B5/R2): preserve an existing tombstone reason, advance
      // revision (+1 blocks stale re-upsert), and use UI fallbackRevision/title for uncached rows.
      await this.recordDetailNotFound(accountKey, tenderId, 'deleted', {
        ...(options.fallbackRevision !== undefined ? { fallbackRevision: options.fallbackRevision } : {}),
        ...(options.fallbackTitle !== undefined ? { fallbackTitle: options.fallbackTitle } : {}),
      });
      return { ok: false, status: 404, code: 'NOT_FOUND' };
    }
    if (result.status < 200 || result.status >= 300) {
      const envelope = this.errorFromResult(result);
      return { ok: false, status: result.status, code: envelope.code ?? `HTTP_${result.status}`, ...(envelope.message ? { message: envelope.message } : {}) };
    }
    const updated = this.upsertTenderFromDetail(accountKey, result.data);
    return { ok: true, notModified: false, ...(updated ? { row: updated } : {}) };
  }
}
