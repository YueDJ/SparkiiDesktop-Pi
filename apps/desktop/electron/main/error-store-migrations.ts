/**
 * ErrorStore 唯一迁移器：PRAGMA user_version 幂等，fresh/旧库走同一路径。
 * fresh 与迁移后通过事务内重建表保持完全一致的 schema（fingerprint NOT NULL 唯一、
 * 默认值/索引 parity）。旧 session-content-policy / knowledge-scrub.* 风暴行按 fingerprint
 * 折叠为聚合行（首末时间/occurrences），旧风暴摘要默认已读；其他来源不错误合并、read 保留。
 */
import type BetterSqlite3 from 'better-sqlite3';
import {
  fingerprintOf,
  normalizeMessageTemplate,
  problemCodeOf,
  resolveSourceIdentity,
  type Component,
  type SourceIdentity,
} from './problem-identity.js';

type Db = BetterSqlite3.Database;

export const ERROR_STORE_SCHEMA_VERSION = 2;
export { resolveSourceIdentity };
export type { SourceIdentity };

export function isLegacyStormSource(source: string): boolean {
  const key = String(source ?? '').trim();
  return key === 'session-content-policy' || key === 'knowledge-scrub' || key.startsWith('knowledge-scrub.');
}

export interface ErrorStoreMigrationResult {
  migrated: boolean;
  fromVersion: number;
  toVersion: number;
  folded: number;
}

interface RawRow {
  id?: unknown;
  message?: unknown;
  source?: unknown;
  created_at?: unknown;
  read?: unknown;
  fingerprint?: unknown;
  component?: unknown;
  error_code?: unknown;
  message_template?: unknown;
  occurrences?: unknown;
  first_seen?: unknown;
  last_seen?: unknown;
  last_trace_id?: unknown;
}

interface MigratedRow {
  id: string;
  message: string;
  source: string;
  created_at: number;
  read: number;
  fingerprint: string;
  component: string;
  error_code: string;
  message_template: string;
  occurrences: number;
  first_seen: number;
  last_seen: number;
  last_trace_id: string | null;
}

const FRESH_TABLE_DDL = `
  CREATE TABLE "error_events" (
    id TEXT PRIMARY KEY,
    message TEXT NOT NULL,
    source TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    read INTEGER NOT NULL DEFAULT 0,
    fingerprint TEXT NOT NULL,
    component TEXT NOT NULL,
    error_code TEXT NOT NULL,
    message_template TEXT NOT NULL,
    occurrences INTEGER NOT NULL DEFAULT 1,
    first_seen INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    last_trace_id TEXT
  );
`;

const V2_COLUMNS = new Set([
  'id', 'message', 'source', 'created_at', 'read', 'fingerprint', 'component',
  'error_code', 'message_template', 'occurrences', 'first_seen', 'last_seen', 'last_trace_id',
]);
const REQUIRED_NOT_NULL = ['message', 'source', 'created_at', 'read', 'fingerprint', 'component', 'error_code', 'message_template', 'occurrences', 'first_seen', 'last_seen'];
const REQUIRED_INDEXES = ['idx_error_events_fingerprint', 'idx_error_events_created_at', 'idx_error_events_last_seen', 'idx_error_events_error_code'];

function tableExists(db: Db): boolean {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'error_events'").get() as { name?: string } | undefined;
  return row?.name === 'error_events';
}

function tableColumns(db: Db): Array<{ name: string; notnull: number; pk: number }> {
  return db.prepare('PRAGMA table_info(error_events)').all() as Array<{ name: string; notnull: number; pk: number }>;
}

function existingIndexes(db: Db): Set<string> {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'error_events'").all() as Array<{ name?: string }>;
  return new Set(rows.map((row) => String(row.name ?? '')));
}

function schemaParity(db: Db): boolean {
  const columns = tableColumns(db);
  const names = new Set(columns.map((column) => column.name));
  if (columns.length !== V2_COLUMNS.size || [...V2_COLUMNS].some((name) => !names.has(name))) return false;
  for (const required of REQUIRED_NOT_NULL) {
    const column = columns.find((item) => item.name === required);
    if (!column || column.notnull !== 1) return false;
  }
  const indexes = existingIndexes(db);
  return REQUIRED_INDEXES.every((name) => indexes.has(name));
}

function createIndexes(db: Db): void {
  db.exec('CREATE UNIQUE INDEX idx_error_events_fingerprint ON error_events(fingerprint)');
  db.exec('CREATE INDEX idx_error_events_created_at ON error_events(created_at)');
  db.exec('CREATE INDEX idx_error_events_last_seen ON error_events(last_seen)');
  db.exec('CREATE INDEX idx_error_events_error_code ON error_events(error_code)');
}

function createFresh(db: Db): void {
  db.exec(FRESH_TABLE_DDL);
  createIndexes(db);
}

function identityFor(row: RawRow): {
  fingerprint: string;
  component: Component;
  errorCode: string;
  messageTemplate: string;
} {
  const source = typeof row.source === 'string' ? row.source : String(row.source ?? '');
  const message = typeof row.message === 'string' ? row.message : String(row.message ?? '');
  try {
    const mapped = resolveSourceIdentity(source);
    const component = (typeof row.component === 'string' && row.component.trim()
      ? row.component.trim().toLowerCase()
      : mapped.component) as Component;
    const rawErrorCode = typeof row.error_code === 'string' && row.error_code.trim()
      ? row.error_code
      : mapped.errorCode;
    const template = normalizeMessageTemplate(
      typeof row.message_template === 'string' && row.message_template.trim() ? row.message_template : message,
    );
    const fp = typeof row.fingerprint === 'string' && /^[0-9a-f]{64}$/i.test(row.fingerprint)
      ? row.fingerprint.toLowerCase()
      : fingerprintOf({ component, errorCode: rawErrorCode, message });
    return {
      fingerprint: fp,
      component,
      errorCode: rawErrorCode,
      messageTemplate: template || '<TEXT>',
    };
  } catch {
    // 无法归一化旧行：落 unknown + 稳定 legacy template，绝不因 NULL/异常回滚。
    const fallbackMessage = message.slice(0, 128).replace(/\s+/g, ' ');
    return {
      fingerprint: fingerprintOf({ component: 'unknown', errorCode: 'LEGACY_UNPARSEABLE', message: fallbackMessage || 'LEGACY_UNPARSEABLE' }),
      component: 'unknown',
      errorCode: 'LEGACY_UNPARSEABLE',
      messageTemplate: '<TEXT>',
    };
  }
}

function foldRows(rows: RawRow[], legacyStormFold: boolean): { rows: MigratedRow[]; folded: number } {
  const groups = new Map<string, {
    id: string; message: string; source: string; created_at: number; read: number;
    identity: ReturnType<typeof identityFor>;
    occurrences: number; first_seen: number; last_seen: number; last_trace_id: string | null;
    hasStorm: boolean; hasUnread: boolean;
  }>();

  for (const row of rows) {
    let identity: ReturnType<typeof identityFor>;
    try { identity = identityFor(row); } catch { continue; }
    const createdAt = Number(row.created_at);
    const ts = Number.isFinite(createdAt) ? createdAt : Date.now();
    const source = typeof row.source === 'string' ? row.source : String(row.source ?? '');
    const message = typeof row.message === 'string' ? row.message : String(row.message ?? '');
    const id = typeof row.id === 'string' && row.id ? row.id : `legacy-${identity.fingerprint.slice(0, 16)}`;
    const read = row.read ? 1 : 0;
    const occurrences = Math.max(1, Number(row.occurrences ?? 1) || 1);
    const firstSeen = Number.isFinite(Number(row.first_seen)) ? Number(row.first_seen) : ts;
    const lastSeen = Number.isFinite(Number(row.last_seen)) ? Number(row.last_seen) : ts;
    const traceId = typeof row.last_trace_id === 'string' && row.last_trace_id ? row.last_trace_id : null;
    const isStorm = isLegacyStormSource(source);
    const existing = groups.get(identity.fingerprint);
    if (!existing) {
      groups.set(identity.fingerprint, {
        id, message, source, created_at: ts, read,
        identity, occurrences, first_seen: firstSeen, last_seen: lastSeen,
        last_trace_id: traceId, hasStorm: isStorm, hasUnread: read === 0,
      });
      continue;
    }
    const latest = ts >= existing.created_at
      ? { id, message, source, created_at: ts, traceId }
      : { id: existing.id, message: existing.message, source: existing.source, created_at: existing.created_at, traceId: existing.last_trace_id };
    groups.set(identity.fingerprint, {
      ...existing,
      ...latest,
      last_trace_id: traceId ?? existing.last_trace_id,
      occurrences: existing.occurrences + occurrences,
      first_seen: Math.min(existing.first_seen, firstSeen),
      last_seen: Math.max(existing.last_seen, lastSeen),
      hasStorm: existing.hasStorm || isStorm,
      hasUnread: existing.hasUnread || read === 0,
    });
  }

  const result: MigratedRow[] = [];
  for (const group of groups.values()) {
    const storm = legacyStormFold && group.hasStorm;
    const read = storm ? 1 : (group.hasUnread ? 0 : 1);
    result.push({
      id: group.id,
      message: group.message,
      source: group.source,
      created_at: group.created_at,
      read,
      fingerprint: group.identity.fingerprint,
      component: group.identity.component,
      error_code: group.identity.errorCode,
      message_template: group.identity.messageTemplate,
      occurrences: group.occurrences,
      first_seen: group.first_seen,
      last_seen: group.last_seen,
      last_trace_id: group.last_trace_id,
    });
  }
  // id 冲突时确定性地加后缀（旧库若同 id 不同 fingerprint，绝不能丢行）。
  const seenIds = new Set<string>();
  for (let i = 0; i < result.length; i += 1) {
    let id = result[i]!.id;
    if (seenIds.has(id)) id = `${id}-${result[i]!.fingerprint.slice(0, 8)}`;
    let suffix = 1;
    while (seenIds.has(id)) id = `${result[i]!.id}-${result[i]!.fingerprint.slice(0, 8)}-${suffix++}`;
    seenIds.add(id);
    result[i]!.id = id;
  }
  return { rows: result, folded: Math.max(0, rows.length - result.length) };
}

export function migrateErrorStore(db: Db): ErrorStoreMigrationResult {
  const fromVersion = Number(db.pragma('user_version', { simple: true })) || 0;

  if (!tableExists(db)) {
    const tx = db.transaction(() => {
      createFresh(db);
      db.pragma(`user_version = ${ERROR_STORE_SCHEMA_VERSION}`);
    });
    tx();
    return { migrated: true, fromVersion, toVersion: ERROR_STORE_SCHEMA_VERSION, folded: 0 };
  }

  if (fromVersion >= ERROR_STORE_SCHEMA_VERSION && schemaParity(db)) {
    // 已是最新：纯只读校验，零 DDL/DELETE/UPDATE。
    return { migrated: false, fromVersion, toVersion: ERROR_STORE_SCHEMA_VERSION, folded: 0 };
  }

  let folded = 0;
  const tx = db.transaction(() => {
    const rawRows = db.prepare('SELECT * FROM error_events').all() as unknown as RawRow[];
    const legacyStormFold = fromVersion < ERROR_STORE_SCHEMA_VERSION;
    const combined = foldRows(rawRows, legacyStormFold);
    folded = combined.folded;
    db.exec('DROP TABLE IF EXISTS error_events_migrating');
    db.exec(FRESH_TABLE_DDL.replace('CREATE TABLE "error_events"', 'CREATE TABLE "error_events_migrating"'));
    const insert = db.prepare(`
      INSERT INTO error_events_migrating
        (id, message, source, created_at, read, fingerprint, component, error_code, message_template, occurrences, first_seen, last_seen, last_trace_id)
      VALUES
        (@id, @message, @source, @created_at, @read, @fingerprint, @component, @error_code, @message_template, @occurrences, @first_seen, @last_seen, @last_trace_id)
    `);
    for (const row of combined.rows) insert.run(row);
    db.exec('DROP TABLE error_events');
    db.exec('ALTER TABLE error_events_migrating RENAME TO error_events');
    createIndexes(db);
    db.pragma(`user_version = ${ERROR_STORE_SCHEMA_VERSION}`);
  });
  tx();
  return { migrated: true, fromVersion, toVersion: ERROR_STORE_SCHEMA_VERSION, folded };
}

/** 供测试/诊断：给定旧消息与 source，返回稳定问题编号。 */
export function legacyProblemCode(source: string, message: string): string {
  const mapped = resolveSourceIdentity(source);
  return problemCodeOf(fingerprintOf({ component: mapped.component, errorCode: mapped.errorCode, message }));
}
