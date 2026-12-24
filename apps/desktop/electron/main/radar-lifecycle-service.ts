import type Database from 'better-sqlite3';
import { normalizeConflictCurrent } from '@sparkii/connectors';
import { createRadarLifecycleDatabase, radarLifecycleSchemaVersion } from './radar-lifecycle-db.js';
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
      const hook = this.attachmentCleanupHook;
      if (hook) {
        const task = (async () => {
          try {
            const outcome = await hook(accountKey, entry.id, entry.reason);
            if (outcome && typeof outcome === 'object' && outcome.ok === false) {
              const codes = outcome.failureCodes ?? {};
              const firstCode = Object.keys(codes)[0] ?? 'ATTACHMENT_DELETE_FAILED';
              this.onAttachmentCleanupError?.({
                reason: 'attachment-cleanup-failed',
                code: firstCode,
                count: outcome.failedCount ?? 1,
              });
            }
          } catch (error) {
            const code = (error as { code?: unknown })?.code;
            this.onAttachmentCleanupError?.({
              reason: 'attachment-cleanup-failed',
              code: typeof code === 'string' && code ? code : 'ATTACHMENT_CLEANUP_FAILED',
              count: 1,
            });
          }
        })();
        this.pendingAttachmentCleanups.add(task);
        void task.finally(() => { this.pendingAttachmentCleanups.delete(task); });
      }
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

  /** Write-success backfill for one annotation; keeps completeness in sync with the new parent revision. */
  applyAnnotationWrite(
    accountKey: string,
    tenderId: string,
    annotation: unknown,
    parentRevision: number | null,
  ): RadarAnnotationCacheRow | undefined {
    const row = this.upsertAnnotation(accountKey, { ...object(annotation), tenderRevision: parentRevision });
    if (parentRevision !== null) {
      const state = this.getAnnotationState(accountKey, tenderId);
      if (state?.complete) {
        this.database.prepare(`
          UPDATE radar_annotation_state SET tender_revision = ?, fetched_at = ? WHERE account_key = ? AND tender_id = ?
        `).run(parentRevision, this.now(), accountKey, tenderId);
      }
    }
    return row;
  }

  removeAnnotation(accountKey: string, annotationId: string): void {
    const existing = this.findAnnotation(accountKey, annotationId);
    if (!existing) return;
    this.database.prepare('DELETE FROM radar_annotation_cache WHERE account_key = ? AND id = ?').run(accountKey, annotationId);
    this.emitCacheChanged({ reason: 'annotation-deleted', tenderId: existing.tenderId });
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
          this.database.prepare(`
            UPDATE radar_annotation_state SET tender_revision = ?, fetched_at = ? WHERE account_key = ? AND tender_id = ?
          `).run(entry.revision, now, accountKey, entry.tenderId);
        }
      }
    });
    run();
    for (const entry of result.tenderRevisions) {
      this.emitCacheChanged({ reason: 'annotation-imported', tenderId: entry.tenderId, revision: entry.revision });
    }
  }

  /** Patch lifecycle fields from a write/import response onto an existing cached tender row. */
  applyTenderWriteResponse(accountKey: string, tenderId: string, data: unknown): RadarTenderRow | undefined {
    const payload = object(data);
    if (!payload) return undefined;
    const revision = intOrNull(payload.revision);
    if (revision === null || revision < 0) return undefined;
    const current = this.getTender(accountKey, tenderId);
    if (!current) return undefined;
    const base = object(current.payload) ?? {};
    const merged: Record<string, unknown> = { ...base, id: tenderId, privacy: 'team', revision };
    for (const key of ['contentVersion', 'attachmentsVersion'] as const) {
      if (intOrNull(payload[key]) !== null) merged[key] = payload[key];
    }
    if (payload.archiveState === 'active' || payload.archiveState === 'archived') merged.archiveState = payload.archiveState;
    if (payload.archivedAt === null || typeof payload.archivedAt === 'string') merged.archivedAt = payload.archivedAt;
    if (payload.archiveReason === null || payload.archiveReason === 'deadline_passed' || payload.archiveReason === 'manual') merged.archiveReason = payload.archiveReason;
    if (typeof payload.title === 'string') merged.title = payload.title;
    if (typeof payload.updatedAt === 'string') merged.updatedAt = payload.updatedAt;
    if (!Object.prototype.hasOwnProperty.call(merged, 'archiveState')) merged.archiveState = 'active';
    return this.upsertTender(accountKey, merged, 'write');
  }

  applyConflictCurrent(accountKey: string, rawCurrent: unknown, code?: string): RadarTenderRow | undefined {
    const current = normalizeConflictCurrent(rawCurrent);
    if (!current) return undefined;
    const currentDeleted = current.deletedAt !== null && current.deletedAt !== undefined && String(current.deletedAt).trim() !== '';
    const currentRow = this.database.prepare('SELECT revision, title FROM radar_tender WHERE account_key = ? AND id = ?')
      .get(accountKey, current.id) as { revision: number; title: string } | undefined;
    const existingRemoved = this.getRemoved(accountKey, current.id);
    if (currentDeleted || code === 'TENDER_DELETED') {
      const run = this.database.transaction(() => {
        if (currentRow || existingRemoved) {
          const revision = Math.max(current.revision, currentRow?.revision ?? 0, existingRemoved?.revision ?? 0);
          this.database.prepare(`
            INSERT INTO radar_tender_removed(account_key, id, reason, revision, last_title, removed_at, acknowledged)
            VALUES (?, ?, 'deleted', ?, ?, ?, 0)
            ON CONFLICT(account_key, id) DO UPDATE SET
              reason = excluded.reason, revision = excluded.revision, last_title = excluded.last_title,
              removed_at = excluded.removed_at, acknowledged = 0
            WHERE excluded.revision >= radar_tender_removed.revision
          `).run(accountKey, current.id, revision, currentRow?.title ?? existingRemoved?.lastTitle ?? null, this.now());
        }
        this.database.prepare('DELETE FROM radar_tender WHERE account_key = ? AND id = ?').run(accountKey, current.id);
        this.database.prepare('DELETE FROM radar_annotation_cache WHERE account_key = ? AND tender_id = ?').run(accountKey, current.id);
        this.database.prepare('DELETE FROM radar_annotation_state WHERE account_key = ? AND tender_id = ?').run(accountKey, current.id);
      });
      run();
      this.emitCacheChanged({ reason: 'conflict-current', tenderId: current.id, revision: current.revision, ...(code ? { code } : {}) });
      return undefined;
    }
    const existing = this.database.prepare('SELECT payload_json AS payloadJson FROM radar_tender WHERE account_key = ? AND id = ?')
      .get(accountKey, current.id) as { payloadJson: string } | undefined;
    if (!existing) return undefined;
    let base: Record<string, unknown> = {};
    try { base = object(JSON.parse(existing.payloadJson)) ?? {}; } catch { base = {}; }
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
    };
    if (current.deadline !== null && current.deadline !== undefined) merged.deadline = current.deadline;
    else delete merged.deadline;
    const existingFollowUp = object(base.followUp) ?? {};
    const claimedBy = current.claimedBy.trim();
    merged.followUp = {
      ...existingFollowUp,
      status: current.followUpStatus,
      updatedAt: current.updatedAt,
      ...(claimedBy ? { ownerUserId: claimedBy } : {}),
    };
    if (!claimedBy) {
      delete (merged.followUp as Record<string, unknown>).ownerUserId;
      delete (merged.followUp as Record<string, unknown>).ownerName;
    }
    const row = this.upsertTender(accountKey, merged, 'conflict');
    this.emitCacheChanged({ reason: 'conflict-current', tenderId: current.id, revision: current.revision, ...(code ? { code } : {}) });
    return row;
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
   * keep sync_state row with rebuilding=1 and a new generation (attachment bytes
   * are not deleted here).
   */
  clearAccountMetadataCache(accountKey: string, opts: { archiveState?: string; includeReject?: number } = {}): number {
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
      this.database.prepare('DELETE FROM radar_attachment_cache WHERE account_key = ?').run(accountKey);
      return nextGeneration;
    });
    const generation = run();
    this.emitCacheChanged({ reason: 'metadata-cleared' });
    return generation;
  }

  private metadataCacheRowCount(accountKey: string): number {
    const tables = ['radar_tender', 'radar_annotation_cache', 'radar_annotation_state', 'radar_tender_removed', 'radar_attachment_cache'] as const;
    let total = 0;
    for (const table of tables) {
      const row = this.database.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE account_key = ?`).get(accountKey) as { count: number };
      total += row.count;
    }
    return total;
  }

  /** Idempotent read-403 metadata cleanup (design §3.5): never touches login token or user buckets. */
  ensureMetadataCleared(accountKey: string, errorCode?: string, opts: { archiveState?: string; includeReject?: number } = {}): number {
    const archiveState = opts.archiveState ?? 'all';
    const includeReject = opts.includeReject ?? 0;
    const state = this.getSyncState(accountKey, archiveState, includeReject);
    const alreadyCleared = Boolean(state && state.rebuilding === 1 && state.syncToken === null && this.metadataCacheRowCount(accountKey) === 0);
    const generation = alreadyCleared ? state!.generation : this.clearAccountMetadataCache(accountKey, { archiveState, includeReject });
    if (errorCode) this.recordSyncError(accountKey, errorCode, { archiveState, includeReject });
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

  /** P1-1a placeholder: delta network sync is intentionally not implemented yet. */
  async syncPlaceholder(): Promise<{ ok: true; skipped: true; reason: 'delta-not-implemented' }> {
    return { ok: true, skipped: true, reason: 'delta-not-implemented' };
  }
}
