// Audit DB read-only policy A (WAL-aware): SELECT whitelist columns only, no writes/DDL/PRAGMA write.
import Database from 'better-sqlite3';
import { existsSync } from 'node:fs';
import { DiagnosticsSourceError } from './source-errors.js';

const WHITELIST_COLUMNS = [
  'id', 'ts', 'actor', 'action', 'decision', 'rule_id', 'capability', 'payload_hash', 'risk', 'scope',
  'event_count', 'first_ts', 'session_id', 'task_id', 'action_id',
] as const;

export interface AuditReadRow {
  id: string;
  ts: number;
  actor: string;
  action: string;
  decision: string | null;
  ruleId: string | null;
  capability: string | null;
  payloadHash: string | null;
  risk: string | null;
  scope: string | null;
  eventCount: number;
  firstTs: number | null;
  sessionId: string | null;
  taskId: string | null;
  actionId: string | null;
}

function retryableSqlite(error: unknown): boolean {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code ?? '') : '';
  return code === 'SQLITE_READONLY' || code === 'SQLITE_CANTOPEN' || code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED';
}

function sleepSync(ms: number): void {
  try {
    const buffer = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(buffer), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* short bounded retry wait */ }
  }
}

function withReadonlyAudit<T>(dbPath: string, fn: (db: Database.Database) => T): T {
  if (!existsSync(dbPath)) throw new DiagnosticsSourceError('DIAG_SOURCE_UNAVAILABLE');
  let lastError: unknown;
  for (let attempt = 0; attempt <= 2; attempt += 1) {
    let db: Database.Database | undefined;
    try {
      db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 1000 });
      db.pragma('query_only = ON');
      return fn(db);
    } catch (error) {
      lastError = error;
      if (!retryableSqlite(error)) break;
      if (attempt < 2) sleepSync(attempt === 0 ? 50 : 100);
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  }
  void lastError;
  throw new DiagnosticsSourceError('DIAG_SOURCE_UNAVAILABLE');
}

export function readAuditEventsWindow(
  dbPath: string,
  opts: { from?: number; to?: number } = {},
): AuditReadRow[] {
  const from = Number.isFinite(Number(opts.from)) ? Number(opts.from) : 0;
  const to = Number.isFinite(Number(opts.to)) ? Number(opts.to) : Number.MAX_SAFE_INTEGER;
  return withReadonlyAudit(dbPath, (db) => {
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name?: unknown }>)
      .map((row) => String(row.name ?? '')));
    if (!tables.has('audit')) return [];
    const rows = db.prepare(
      `SELECT ${WHITELIST_COLUMNS.join(', ')} FROM audit WHERE ts >= ? AND ts <= ? ORDER BY ts ASC, rowid ASC`,
    ).all(from, to) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id ?? ''),
      ts: Number(row.ts ?? 0) || 0,
      actor: String(row.actor ?? ''),
      action: String(row.action ?? ''),
      decision: row.decision === null || row.decision === undefined ? null : String(row.decision),
      ruleId: row.rule_id === null || row.rule_id === undefined ? null : String(row.rule_id),
      capability: row.capability === null || row.capability === undefined ? null : String(row.capability),
      payloadHash: row.payload_hash === null || row.payload_hash === undefined ? null : String(row.payload_hash),
      risk: row.risk === null || row.risk === undefined ? null : String(row.risk),
      scope: row.scope === null || row.scope === undefined ? null : String(row.scope),
      eventCount: Math.max(1, Number(row.event_count ?? 1) || 1),
      firstTs: row.first_ts === null || row.first_ts === undefined ? null : Number(row.first_ts),
      sessionId: row.session_id === null || row.session_id === undefined ? null : String(row.session_id),
      taskId: row.task_id === null || row.task_id === undefined ? null : String(row.task_id),
      actionId: row.action_id === null || row.action_id === undefined ? null : String(row.action_id),
    }));
  });
}

export function readAuditHealth(dbPath: string): { ok: boolean; count?: number; errorCode?: string } {
  if (!existsSync(dbPath)) return { ok: false, errorCode: 'DIAG_SOURCE_UNAVAILABLE' };
  try {
    return withReadonlyAudit(dbPath, (db) => {
      const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name?: unknown }>)
        .map((row) => String(row.name ?? '')));
      if (!tables.has('audit')) return { ok: true, count: 0 };
      const row = db.prepare('SELECT COUNT(*) AS count FROM audit').get() as { count?: unknown };
      return { ok: true, count: Number(row.count ?? 0) };
    });
  } catch {
    return { ok: false, errorCode: 'DIAG_SOURCE_UNAVAILABLE' };
  }
}
