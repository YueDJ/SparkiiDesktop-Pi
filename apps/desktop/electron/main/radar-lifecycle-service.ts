import type Database from 'better-sqlite3';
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

export interface RadarCacheChangedEvent {
  type: 'radar-cache-changed';
  reason: string;
  tenderId?: string;
  revision?: number;
  detailRevision?: number | null;
  removedCount?: number;
  /** Renderer-safe sync status (never contains accountKey/userId). */
  sync?: RadarSyncStatusView;
  epoch?: number;
  status?: RadarSyncStatus;
  lastSyncedAt?: number | null;
  errorCode?: string | null;
  retryAfterMs?: number;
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
}

export interface RadarLifecycleServiceOptions {
  dataDir: string;
  resolveAccount?: () => RadarAccountResolution;
  now?: () => number;
  /** Non-sensitive diagnostics for attachment cleanup failures (code/count only). */
  onAttachmentCleanupError?: (event: { reason: string; code: string; count: number }) => void;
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
  private readonly onAttachmentCleanupError?: (event: { reason: string; code: string; count: number }) => void;
  private attachmentCleanupHook?: (
    accountKey: string,
    tenderId: string,
    reason: string,
  ) => void | Promise<void | { ok: boolean; failedCount?: number; failureCodes?: Record<string, number> }>;
  private readonly pendingAttachmentCleanups = new Set<Promise<void>>();

  constructor(options: RadarLifecycleServiceOptions) {
    this.database = createRadarLifecycleDatabase(options.dataDir);
    this.resolveAccount = options.resolveAccount ?? (() => ({ state: 'local', accountKey: 'local' }));
    this.now = options.now ?? (() => Date.now());
    this.onAttachmentCleanupError = options.onAttachmentCleanupError;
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
      tenderId: string,
      reason: string,
    ) => void | Promise<void | { ok: boolean; failedCount?: number; failureCodes?: Record<string, number> }>,
  ): void {
    this.attachmentCleanupHook = hook;
  }

  /** Await in-flight attachment byte cleanups scheduled from synchronous `writeRemoved`/delta pages. */
  async whenAttachmentCleanupsSettled(): Promise<void> {
    if (!this.pendingAttachmentCleanups.size) return;
    await Promise.allSettled([...this.pendingAttachmentCleanups]);
  }

  private scheduleAttachmentCleanup(accountKey: string, tenderId: string, reason: string): void {
    const hook = this.attachmentCleanupHook;
    if (!hook) {
      this.deleteTenderAttachmentIndex(accountKey, tenderId);
      return;
    }
    const task = (async () => {
      try {
        const outcome = await hook(accountKey, tenderId, reason);
        if (outcome && typeof outcome === 'object' && outcome.ok === false) {
          const codes = outcome.failureCodes ?? {};
          const firstCode = Object.keys(codes)[0] ?? 'ATTACHMENT_DELETE_FAILED';
          this.onAttachmentCleanupError?.({ reason: 'attachment-cleanup-failed', code: firstCode, count: outcome.failedCount ?? 1 });
        }
      } catch (error) {
        const code = (error as { code?: unknown })?.code;
        this.onAttachmentCleanupError?.({ reason: 'attachment-cleanup-failed', code: typeof code === 'string' && code ? code : 'ATTACHMENT_CLEANUP_FAILED', count: 1 });
      }
    })();
    this.pendingAttachmentCleanups.add(task);
    void task.finally(() => { this.pendingAttachmentCleanups.delete(task); });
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

  upsertTender(accountKey: string, input: unknown, source: RadarTenderCacheSource): RadarTenderRow | undefined {
    const tender = object(input);
    if (!tender) failure('INVALID_ARGS', 'invalid tender payload');
    const id = tender.id;
    if (typeof id !== 'string' || !id || id.length > 200) failure('INVALID_ARGS', 'invalid tender id');
    const cols = this.tenderColumns(tender);
    const detailRevision = source === 'detail' ? cols.revision : null;
    const generation = this.currentGeneration(accountKey);
    const fetchedAt = this.now();
    let accepted = false;
    const run = this.database.transaction(() => {
      // A tombstone newer than this item blocks acceptance entirely: a stale item
      // from the old revision must neither clear the tombstone nor revive the row.
      const tombstone = this.getRemoved(accountKey, id);
      if (tombstone && cols.revision < tombstone.revision) {
        accepted = false;
        return;
      }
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
      accepted = info.changes > 0;
      // Only an ACCEPTED item upsert clears a tombstone for that id (stale rows must not erase removed/hidden state).
      if (accepted) this.database.prepare('DELETE FROM radar_tender_removed WHERE account_key = ? AND id = ?').run(accountKey, id);
    });
    run();
    const row = this.getTender(accountKey, id);
    if (accepted) {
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
    if (accepted && row) {
      this.emitCacheChanged({
        reason: source === 'detail' ? 'detail-cached' : 'tender-upserted',
        tenderId: id,
        revision: row.revision,
        detailRevision: row.detailRevision,
      });
    }
    return row;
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

  writeRemoved(accountKey: string, entry: { id: string; reason: string; revision: number; lastTitle?: string }): boolean {
    if (!Number.isSafeInteger(entry.revision) || entry.revision < 0) failure('INVALID_ARGS', 'removed revision is invalid');
    // Unknown ids (not cached and not already tombstoned) are idempotently ignored (design §3.4 / #14).
    const tender = this.database.prepare('SELECT revision, title FROM radar_tender WHERE account_key = ? AND id = ?')
      .get(accountKey, entry.id) as { revision: number; title: string } | undefined;
    const existing = this.getRemoved(accountKey, entry.id);
    if (!tender && !existing) return false;
    if (tender && entry.revision < tender.revision) return false;
    if (existing && entry.revision < existing.revision) return false;
    const lastTitle = entry.lastTitle ?? tender?.title ?? existing?.lastTitle ?? null;
    const info = this.database.prepare(`
      INSERT INTO radar_tender_removed(account_key, id, reason, revision, last_title, removed_at, acknowledged)
      VALUES (?, ?, ?, ?, ?, ?, 0)
      ON CONFLICT(account_key, id) DO UPDATE SET
        reason = excluded.reason, revision = excluded.revision, last_title = excluded.last_title,
        removed_at = excluded.removed_at, acknowledged = 0
      WHERE excluded.revision >= radar_tender_removed.revision
    `).run(accountKey, entry.id, entry.reason, entry.revision, lastTitle, this.now());
    if (!info.changes) return false;
    if (entry.reason === 'deleted' || entry.reason === 'excluded') {
      // Bytes + index cleanup is owned by the attachment cache hook; never pre-delete index rows
      // here (a failed byte delete must keep the row visible for retry).
      this.scheduleAttachmentCleanup(accountKey, entry.id, entry.reason);
    }
    this.emitCacheChanged({ reason: 'tender-removed', tenderId: entry.id, revision: entry.revision });
    return true;
  }

  getRemoved(accountKey: string, id: string): { accountKey: string; id: string; reason: string; revision: number; lastTitle: string | null; removedAt: number; acknowledged: number } | undefined {
    return this.database.prepare(`
      SELECT account_key AS accountKey, id, reason, revision, last_title AS lastTitle,
             removed_at AS removedAt, acknowledged
      FROM radar_tender_removed WHERE account_key = ? AND id = ?
    `).get(accountKey, id) as ReturnType<RadarLifecycleService['getRemoved']>;
  }

  listRemoved(accountKey: string): Array<{ accountKey: string; id: string; reason: string; revision: number; lastTitle: string | null; removedAt: number; acknowledged: number }> {
    return this.database.prepare(`
      SELECT account_key AS accountKey, id, reason, revision, last_title AS lastTitle,
             removed_at AS removedAt, acknowledged
      FROM radar_tender_removed WHERE account_key = ? ORDER BY removed_at DESC, id DESC
    `).all(accountKey) as Array<ReturnType<RadarLifecycleService['getRemoved']>> as Array<{ accountKey: string; id: string; reason: string; revision: number; lastTitle: string | null; removedAt: number; acknowledged: number }>;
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
   * SYNC_TOKEN_INVALID metadata cleanup: clear cloud metadata rows/index and
   * reset token, keep sync_state row with rebuilding=1 and a new generation.
   * Attachment BYTES are intentionally kept (contract §6.4 / design §3.5).
   */
  clearAccountMetadataCache(accountKey: string, opts: { archiveState?: string; includeReject?: number } = {}): number {
    const archiveState = opts.archiveState ?? 'all';
    const includeReject = opts.includeReject ?? 0;
    const run = this.database.transaction(() => {
      this.ensureSyncState(accountKey, archiveState, includeReject);
      const current = this.getSyncState(accountKey, archiveState, includeReject)!;
      const nextGeneration = current.generation + 1;
      this.database.prepare(`
        UPDATE radar_sync_state SET generation = ?, rebuilding = 1, sync_token = NULL, stage_cursor = NULL,
          last_error_code = NULL, last_error_at = NULL
        WHERE account_key = ? AND archive_state = ? AND include_reject = ?
      `).run(nextGeneration, accountKey, archiveState, includeReject);
      this.database.prepare('DELETE FROM radar_tender WHERE account_key = ?').run(accountKey);
      this.database.prepare('DELETE FROM radar_annotation_cache WHERE account_key = ?').run(accountKey);
      this.database.prepare('DELETE FROM radar_tender_removed WHERE account_key = ?').run(accountKey);
      this.database.prepare('DELETE FROM radar_attachment_cache WHERE account_key = ?').run(accountKey);
      return nextGeneration;
    });
    const generation = run();
    this.emitCacheChanged({ reason: 'metadata-cleared' });
    return generation;
  }

  /**
   * Read-GET 403 whole-permission revocation (design §3.5): clear the account's
   * cloud metadata cache + attachment index, reset sync_token, record raw error
   * code and leave rebuilding=0. Attachment bytes are removed by the coordinator
   * hook; login token is never touched here.
   */
  revokeAccountReadPermission(accountKey: string, code: string, opts: { archiveState?: string; includeReject?: number; now?: number } = {}): void {
    const archiveState = opts.archiveState ?? 'all';
    const includeReject = opts.includeReject ?? 0;
    const now = opts.now ?? this.now();
    const run = this.database.transaction(() => {
      this.ensureSyncState(accountKey, archiveState, includeReject);
      this.database.prepare(`
        UPDATE radar_sync_state SET sync_token = NULL, rebuilding = 0, stage_cursor = NULL,
          last_error_code = ?, last_error_at = ?
        WHERE account_key = ? AND archive_state = ? AND include_reject = ?
      `).run(code, now, accountKey, archiveState, includeReject);
      this.database.prepare('DELETE FROM radar_tender WHERE account_key = ?').run(accountKey);
      this.database.prepare('DELETE FROM radar_annotation_cache WHERE account_key = ?').run(accountKey);
      this.database.prepare('DELETE FROM radar_tender_removed WHERE account_key = ?').run(accountKey);
      this.database.prepare('DELETE FROM radar_attachment_cache WHERE account_key = ?').run(accountKey);
    });
    run();
    this.emitCacheChanged({ reason: 'permission-revoked', errorCode: code });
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
  applyDeltaPage(accountKey: string, input: RadarDeltaPageInput): RadarDeltaPageResult {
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

    const run = this.database.transaction(() => {
      const state = this.getSyncState(accountKey);
      if (!state || state.generation !== input.generation) return;
      applied = true;
      lastSyncedAt = state.lastSyncedAt;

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

      for (const rawItem of input.items ?? []) {
        const tender = object(rawItem);
        if (!tender) { diagnostics.push('invalid-item'); continue; }
        const id = tender.id;
        if (typeof id !== 'string' || !id || id.length > 200) { diagnostics.push('invalid-item-id'); continue; }
        let cols: ReturnType<RadarLifecycleService['tenderColumns']>;
        try { cols = this.tenderColumns(tender); }
        catch { diagnostics.push('invalid-item-revision'); continue; }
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
          const attachmentIds = Array.isArray(tender.attachments)
            ? tender.attachments
              .map((entry) => object(entry)?.id)
              .filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
            : undefined;
          this.syncAttachmentFlags(accountKey, id, {
            ...(attachmentIds ? { attachments: attachmentIds } : {}),
            archiveState: cols.archiveState,
            ...(cols.contentVersion !== null ? { version: cols.contentVersion } : {}),
            ...(cols.attachmentsVersion !== null ? { attachmentsVersion: cols.attachmentsVersion } : { attachmentsVersion: null }),
          });
          events.push({ reason: 'tender-upserted', tenderId: id, revision: cols.revision, detailRevision: null });
        } else {
          diagnostics.push('stale-item-ignored');
        }
      }

      const handleRemoved = (entry: RadarDeltaRemovedEntry): void => {
        if (typeof entry.id !== 'string' || !entry.id || entry.id.length > 200) { removedIgnored += 1; return; }
        if (!Number.isSafeInteger(entry.revision) || entry.revision < 0) { removedIgnored += 1; diagnostics.push('invalid-removed-revision'); return; }
        if (input.full) { removedIgnored += 1; return; }
        const reasonRaw = rawReason(entry.reason);
        const reason = knownRemoved.has(reasonRaw) ? reasonRaw : 'unknown';
        const tender = tenderStmt.get(accountKey, entry.id) as { revision: number; title: string } | undefined;
        const existing = tombstoneStmt.get(accountKey, entry.id) as { revision: number; lastTitle: string | null } | undefined;
        if (!tender && !existing) { removedIgnored += 1; return; }
        if (tender && entry.revision < tender.revision) { removedIgnored += 1; return; }
        if (existing && entry.revision < existing.revision) { removedIgnored += 1; return; }
        const lastTitle = tender?.title ?? existing?.lastTitle ?? null;
        if (reason === 'deleted' || reason === 'excluded') {
          if (tender) this.database.prepare('DELETE FROM radar_tender WHERE account_key = ? AND id = ?').run(accountKey, entry.id);
          upsertRemovedStmt.run(accountKey, entry.id, reason, entry.revision, lastTitle, now);
          this.database.prepare('DELETE FROM radar_annotation_cache WHERE account_key = ? AND tender_id = ?').run(accountKey, entry.id);
          cleanupTenders.push(entry.id);
          removedApplied += 1;
          events.push({ reason: 'tender-removed', tenderId: entry.id, revision: entry.revision });
          return;
        }
        if (reason === 'archived') {
          if (tender) {
            this.database.prepare("UPDATE radar_tender SET archive_state = 'archived' WHERE account_key = ? AND id = ?").run(accountKey, entry.id);
            this.patchPayloadArchiveState(accountKey, entry.id, 'archived', now);
            this.syncAttachmentFlags(accountKey, entry.id, { archiveState: 'archived' });
          }
          upsertRemovedStmt.run(accountKey, entry.id, 'archived', entry.revision, lastTitle, now);
          removedApplied += 1;
          events.push({ reason: 'tender-removed', tenderId: entry.id, revision: entry.revision });
          return;
        }
        if (reason === 'unarchived') {
          if (tender) {
            this.database.prepare("UPDATE radar_tender SET archive_state = 'active' WHERE account_key = ? AND id = ?").run(accountKey, entry.id);
            this.patchPayloadArchiveState(accountKey, entry.id, 'active', now);
            this.syncAttachmentFlags(accountKey, entry.id, { archiveState: 'active' });
          }
          deleteTombstoneStmt.run(accountKey, entry.id);
          removedApplied += 1;
          events.push({ reason: 'tender-unremoved', tenderId: entry.id, revision: entry.revision });
          return;
        }
        // band_reject / unknown: hide from default list, keep payload, write tombstone, keep attachments.
        if (tender) {
          this.database.prepare('UPDATE radar_tender SET hidden = 1, hidden_reason = ? WHERE account_key = ? AND id = ?')
            .run(reason, accountKey, entry.id);
        }
        upsertRemovedStmt.run(accountKey, entry.id, reason, entry.revision, lastTitle, now);
        removedApplied += 1;
        events.push({ reason: 'tender-removed', tenderId: entry.id, revision: entry.revision });
      };

      if (input.full && (input.removed?.length ?? 0) > 0) {
        diagnostics.push('full-sync-removed-ignored');
        removedIgnored += input.removed.length;
      } else {
        for (const entry of input.removed ?? []) handleRemoved(entry);
      }

      if (!input.hasMore) {
        const fullSyncAt = input.full ? now : state.lastFullSyncAt;
        const info = this.database.prepare(`
          UPDATE radar_sync_state
          SET sync_token = ?, last_synced_at = ?, last_full_sync_at = ?, rebuilding = 0,
              stage_cursor = NULL, last_error_code = NULL, last_error_at = NULL
          WHERE account_key = ? AND archive_state = 'all' AND include_reject = 0 AND generation = ?
        `).run(input.syncToken ?? null, now, fullSyncAt, accountKey, input.generation);
        committed = info.changes > 0;
        if (committed) lastSyncedAt = now;
      }
    });
    run();

    if (applied && cleanupTenders.length) {
      for (const tenderId of cleanupTenders) {
        if (this.attachmentCleanupHook) {
          this.scheduleAttachmentCleanup(accountKey, tenderId, 'tender-removed');
        } else {
          this.deleteTenderAttachmentIndex(accountKey, tenderId);
        }
      }
    }
    if (applied) {
      for (const event of events) this.emitCacheChanged(event);
    }
    return { applied, itemsAccepted, removedApplied, removedIgnored, diagnostics, committed, lastSyncedAt };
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

  /** P1-1a placeholder: delta network sync is intentionally not implemented yet. */
  async syncPlaceholder(): Promise<{ ok: true; skipped: true; reason: 'delta-not-implemented' }> {
    return { ok: true, skipped: true, reason: 'delta-not-implemented' };
  }
}
