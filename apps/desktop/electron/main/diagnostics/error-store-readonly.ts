// C-13: read-only errors.db access for diagnostics. MUST NOT import/construct ErrorStore.
import Database from 'better-sqlite3';
import { existsSync } from 'node:fs';
import { resolveProblemCodes } from '../problem-identity.js';
import { DiagnosticsSourceError } from './source-errors.js';

const SELECT_COLUMNS = 'id, message, source, created_at, read, fingerprint, component, error_code, message_template, occurrences, first_seen, last_seen, last_trace_id';
const PROBLEMS_LIMIT = 5000;

export interface ErrorReadRow {
  id: string;
  message: string;
  source: string;
  createdAt: number;
  read: boolean;
  fingerprint: string;
  problemCode: string;
  component: string;
  errorCode: string;
  messageTemplate: string;
  occurrences: number;
  firstSeen: number;
  lastSeen: number;
  lastTraceId: string | null;
}

export interface ProblemsWindowResult {
  rows: ErrorReadRow[];
  totalGroups: number;
  totalOccurrences: number;
}

function isBusyOrUnavailable(error: unknown): boolean {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code ?? '') : '';
  return code === 'SQLITE_BUSY' || code === 'SQLITE_READONLY' || code === 'SQLITE_CANTOPEN' || code === 'SQLITE_LOCKED';
}

export interface ReadonlyErrorsHandle {
  db: Database.Database;
  close(): void;
}

export function openReadonlyErrors(dbPath: string): ReadonlyErrorsHandle {
  if (!existsSync(dbPath)) throw new DiagnosticsSourceError('DIAG_ERROR_STORE_UNAVAILABLE');
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let db: Database.Database | undefined;
    try {
      db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 1000 });
      db.pragma('query_only = ON');
      return { db, close: () => { try { db?.close(); } catch { /* ignore */ } } };
    } catch (error) {
      lastError = error;
      try { db?.close(); } catch { /* ignore */ }
      if (!isBusyOrUnavailable(error) || attempt === 1) break;
    }
  }
  void lastError;
  throw new DiagnosticsSourceError('DIAG_ERROR_STORE_UNAVAILABLE');
}

function withReadonly<T>(dbPath: string, fn: (db: Database.Database) => T): T {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const handle = openReadonlyErrors(dbPath);
    try {
      return fn(handle.db);
    } catch (error) {
      lastError = error;
      if (error instanceof DiagnosticsSourceError) throw error;
      if (!isBusyOrUnavailable(error) || attempt === 1) break;
    } finally {
      handle.close();
    }
  }
  void lastError;
  throw new DiagnosticsSourceError('DIAG_ERROR_STORE_UNAVAILABLE');
}

function rowToErrorRead(row: Record<string, unknown>, problemCode: string): ErrorReadRow {
  const createdAt = Number(row.created_at ?? 0) || 0;
  return {
    id: String(row.id ?? ''),
    message: String(row.message ?? ''),
    source: String(row.source ?? ''),
    createdAt,
    read: Number(row.read ?? 0) === 1,
    fingerprint: String(row.fingerprint ?? ''),
    problemCode,
    component: String(row.component ?? 'unknown'),
    errorCode: String(row.error_code ?? 'UNKNOWN_ERROR'),
    messageTemplate: String(row.message_template ?? ''),
    occurrences: Math.max(1, Number(row.occurrences ?? 1) || 1),
    firstSeen: Number(row.first_seen ?? createdAt) || createdAt,
    lastSeen: Number(row.last_seen ?? createdAt) || createdAt,
    lastTraceId: row.last_trace_id === null || row.last_trace_id === undefined ? null : String(row.last_trace_id),
  };
}

export function listFingerprintsReadOnly(dbPath: string): string[] {
  return withReadonly(dbPath, (db) => {
    const rows = db.prepare('SELECT DISTINCT fingerprint FROM error_events').all() as Array<{ fingerprint?: unknown }>;
    return rows.map((row) => String(row.fingerprint ?? '')).filter((fp) => /^[0-9a-f]{64}$/.test(fp));
  });
}

export function readProblemsWindow(
  dbPath: string,
  opts: { from?: number; to?: number } = {},
): ProblemsWindowResult {
  const from = Number.isFinite(Number(opts.from)) ? Number(opts.from) : 0;
  const to = Number.isFinite(Number(opts.to)) ? Number(opts.to) : Number.MAX_SAFE_INTEGER;
  return withReadonly(dbPath, (db) => {
    const allFps = (db.prepare('SELECT DISTINCT fingerprint FROM error_events').all() as Array<{ fingerprint?: unknown }>)
      .map((row) => String(row.fingerprint ?? ''));
    const codes = resolveProblemCodes(allFps);
    const rows = db.prepare(
      `SELECT ${SELECT_COLUMNS} FROM error_events WHERE last_seen >= ? AND first_seen <= ? ORDER BY last_seen DESC, fingerprint ASC LIMIT ?`,
    ).all(from, to, PROBLEMS_LIMIT) as Array<Record<string, unknown>>;
    const totals = db.prepare(
      'SELECT COUNT(*) AS totalGroups, COALESCE(SUM(occurrences), 0) AS totalOccurrences FROM error_events WHERE last_seen >= ? AND first_seen <= ?',
    ).get(from, to) as { totalGroups?: unknown; totalOccurrences?: unknown };
    return {
      rows: rows.map((row) => rowToErrorRead(row, codes.get(String(row.fingerprint ?? '')) ?? '')),
      totalGroups: Number(totals.totalGroups ?? 0),
      totalOccurrences: Number(totals.totalOccurrences ?? 0),
    };
  });
}

export function readErrorStoreHealth(dbPath: string): { ok: boolean; count: number | null; lastSeenMax: number | null; errorCode?: string } {
  if (!existsSync(dbPath)) return { ok: false, count: null, lastSeenMax: null, errorCode: 'DIAG_ERROR_STORE_UNAVAILABLE' };
  try {
    return withReadonly(dbPath, (db) => {
      const row = db.prepare('SELECT COUNT(*) AS count, MAX(last_seen) AS lastSeenMax FROM error_events').get() as {
        count?: unknown; lastSeenMax?: unknown;
      };
      return {
        ok: true,
        count: Number(row.count ?? 0),
        lastSeenMax: row.lastSeenMax === null || row.lastSeenMax === undefined ? null : Number(row.lastSeenMax),
      };
    });
  } catch {
    return { ok: false, count: null, lastSeenMax: null, errorCode: 'DIAG_ERROR_STORE_UNAVAILABLE' };
  }
}
