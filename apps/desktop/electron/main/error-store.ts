import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { PrivacyRedactions } from './privacy-redactions.js';
import {
  normalizeErrorCode,
  normalizeMessageTemplate,
  problemCodeOf,
  fingerprintOf,
  problemIdentity,
  resolveProblemCodes,
  resolveSourceIdentity,
} from './problem-identity.js';
import { migrateErrorStore } from './error-store-migrations.js';

export interface ErrorEvent {
  id: string;
  message: string;
  source: string;
  createdAt: number;
  read: boolean;
  /** 问题身份（主进程唯一计算；renderer 只做展示/对账）。 */
  fingerprint?: string;
  /** 用户可见问题编号，由全库 fingerprint 集合纯函数派生（不落库）。 */
  problemCode?: string;
  component?: string;
  errorCode?: string;
  messageTemplate?: string;
  occurrences?: number;
  firstSeen?: number;
  lastSeen?: number;
  lastTraceId?: string | null;
  traceId?: string | null;
}

export interface ErrorPage {
  items: ErrorEvent[];
  totalGroups: number;
  unreadGroups: number;
  hasMore: boolean;
  /** 下一页应从该服务端 offset 继续（消费前缀，独立于 UI 本地去重列表长度）。 */
  nextOffset: number;
}

export interface AppendErrorInput {
  id?: string;
  message: string;
  source: string;
  createdAt?: number;
  component?: string;
  errorCode?: string;
  messageTemplate?: string;
  /** 可选：调用方已持有权威身份（迁移/碰撞测试）；缺省时由 problemIdentity 自动派生。 */
  fingerprint?: string;
  traceId?: string;
  read?: boolean;
  sessionId?: string;
}

export type RecordErrorInput = AppendErrorInput;

export interface UpsertResult {
  event: ErrorEvent;
  created: boolean;
  updated: boolean;
}

export interface ErrorRecordedMeta {
  created: boolean;
  updated: boolean;
  traceId: string;
  sessionId?: string;
}

export interface RecordedError extends ErrorEvent {
  record: ErrorEvent;
  errorId: string;
  problemCode: string;
  traceId: string;
  lastTraceId: string;
  created: boolean;
  updated: boolean;
}

type Row = {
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
};

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const UNREAD_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const SELECT_COLUMNS = 'id, message, source, created_at, read, fingerprint, component, error_code, message_template, occurrences, first_seen, last_seen, last_trace_id';

function toEvent(row: Row, problemCode?: string): ErrorEvent {
  return {
    id: row.id,
    message: row.message,
    source: row.source,
    createdAt: row.created_at,
    read: !!row.read,
    fingerprint: row.fingerprint,
    problemCode: problemCode ?? problemCodeOf(row.fingerprint),
    component: row.component,
    errorCode: row.error_code,
    messageTemplate: row.message_template,
    occurrences: Math.max(1, Number(row.occurrences ?? 1) || 1),
    firstSeen: Number(row.first_seen ?? row.created_at) || row.created_at,
    lastSeen: Number(row.last_seen ?? row.created_at) || row.created_at,
    lastTraceId: row.last_trace_id ?? null,
    traceId: row.last_trace_id ?? null,
  };
}

// 372 订阅点：recordError 统一回调（只给结构化身份/编号/trace，无正文）。
const recordedSinks = new Set<(record: ErrorEvent, meta: ErrorRecordedMeta) => void>();

export function onErrorRecorded(listener: (record: ErrorEvent, meta: ErrorRecordedMeta) => void): () => void {
  recordedSinks.add(listener);
  return () => recordedSinks.delete(listener);
}

export function setErrorRecordedSink(listener: (record: ErrorEvent, meta: ErrorRecordedMeta) => void): () => void {
  return onErrorRecorded(listener);
}

export class ErrorStore {
  private db: Database.Database;
  private now: () => number;
  private readonly redactions: PrivacyRedactions;
  private notifier?: (event: ErrorEvent, info: { created: boolean; updated: boolean }) => void;

  constructor(dbPath: string, opts?: { now?: () => number }) {
    this.now = opts?.now ?? (() => Date.now());
    this.redactions = new PrivacyRedactions(join(dirname(dbPath), `${basename(dbPath)}.privacy-redactions.json`));
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma('secure_delete = ON');
    this.db.pragma('synchronous = NORMAL');
    // 唯一迁移器：fresh/旧库同一路径；已是最新版本时只读校验、零写入。
    // 传入与 upsert 相同的隐私 redactor：旧库折叠前净化 message/id/trace，避免历史文件名进入展示列。
    // 无登记秘密时用恒等函数，避免迁移 600 行时逐行 stat/marker 生成。
    const hasPrivacyPatterns = this.redactions.size > 0;
    migrateErrorStore(this.db, { redact: hasPrivacyPatterns ? (text) => this.redact(text) : (text) => text });
  }

  private redact(text: string): string {
    return this.redactions.redact(text, this.redactions.marker());
  }

  private prune(): void {
    this.db.prepare('DELETE FROM error_events WHERE created_at < ?').run(this.now() - RETENTION_MS);
  }

  private allResolvedCodes(): Map<string, string> {
    const rows = this.db.prepare('SELECT DISTINCT fingerprint FROM error_events').all() as Array<{ fingerprint: string }>;
    return resolveProblemCodes(rows.map((row) => row.fingerprint));
  }

  /** 主进程统一写入入口的内部 upsert：按 id 兼容 → 按 fingerprint 聚合。 */
  upsert(rec: AppendErrorInput): UpsertResult {
    this.prune();
    const now = rec.createdAt ?? this.now();
    const safeRawMessage = this.redact(String(rec.message ?? ''));
    // 展示列也走同一确定性模板净化，避免文件名/路径/凭据原文进入 errors.db/通知（message_template 已归一化）。
    const safeMessage = normalizeMessageTemplate(safeRawMessage);
    const safeSource = this.redact(String(rec.source ?? ''));
    const id = this.redact(String(rec.id ?? `err-${randomUUID()}`));
    const mapped = resolveSourceIdentity(safeSource);
    const rawComponent = rec.component ? String(rec.component) : mapped.component;
    const component = (rawComponent.trim().toLowerCase() === 'unknown' ? 'unknown' : rawComponent.trim().toLowerCase());
    const errorCode = normalizeErrorCode(rec.errorCode ?? mapped.errorCode);
    const identity = problemIdentity({ component, errorCode, message: safeMessage });
    const providedFingerprint = typeof rec.fingerprint === 'string' && /^[0-9a-f]{64}$/i.test(rec.fingerprint)
      ? rec.fingerprint.toLowerCase()
      : null;
    const fingerprint = providedFingerprint ?? identity.fingerprint;
    const storedComponent = identity.component;
    const storedErrorCode = identity.errorCode;
    const storedTemplate = typeof rec.messageTemplate === 'string' && rec.messageTemplate.trim()
      ? normalizeMessageTemplate(rec.messageTemplate)
      : identity.messageTemplate;
    const traceId = rec.traceId !== undefined ? this.redact(String(rec.traceId)) : null;

    // 1. 同 id 幂等（兼容既有 IPC/测试：同一故障重复上报只留一行、保留首条消息）。
    const byId = this.db.prepare(`SELECT ${SELECT_COLUMNS} FROM error_events WHERE id = ?`).get(id) as Row | undefined;
    if (byId) {
      return { event: toEvent(byId, this.problemCodeFor(byId.fingerprint)), created: false, updated: false };
    }

    // 2. 同 fingerprint 聚合：occurrences+1、last_seen 更新、保留最新 id/message/trace；
    //    read 冷却：24h 内已读保持已读，超过 24h 的新发生重新置未读。
    const existing = this.db.prepare(`SELECT ${SELECT_COLUMNS} FROM error_events WHERE fingerprint = ?`).get(fingerprint) as Row | undefined;
    if (existing) {
      const existingFirst = Number(existing.first_seen ?? existing.created_at) || now;
      const existingLast = Number(existing.last_seen ?? existing.created_at) || now;
      const firstSeen = Math.min(existingFirst, now);
      const lastSeen = Math.max(existingLast, now);
      const occurrences = Math.max(1, Number(existing.occurrences ?? 1) || 1) + 1;
      const nextRead = existing.read
        ? (now - existingLast <= UNREAD_COOLDOWN_MS ? 1 : 0)
        : 0;
      const nextTrace = traceId ?? existing.last_trace_id ?? null;
      this.db.prepare(`
        UPDATE error_events SET
          id = @id, message = @message, source = @source, created_at = @createdAt,
          read = @read, fingerprint = @fingerprint, component = @component, error_code = @error_code,
          message_template = @message_template, occurrences = @occurrences,
          first_seen = @first_seen, last_seen = @last_seen, last_trace_id = @last_trace_id
        WHERE fingerprint = @fingerprint
      `).run({
        id,
        message: safeMessage,
        source: safeSource,
        createdAt: now,
        read: nextRead,
        fingerprint,
        component: storedComponent,
        error_code: storedErrorCode,
        message_template: storedTemplate,
        occurrences,
        first_seen: firstSeen,
        last_seen: lastSeen,
        last_trace_id: nextTrace,
      });
      const row = this.db.prepare(`SELECT ${SELECT_COLUMNS} FROM error_events WHERE fingerprint = ?`).get(fingerprint) as Row;
      const event = toEvent(row, this.problemCodeFor(row.fingerprint));
      try { this.notifier?.(event, { created: false, updated: true }); } catch { /* notifier 失败不得影响错误写入/返回 */ }
      return { event, created: false, updated: true };
    }

    // 3. 新问题：未读，occurrences=1。
    const read = rec.read === true ? 1 : 0;
    this.db.prepare(`
      INSERT INTO error_events
        (id, message, source, created_at, read, fingerprint, component, error_code, message_template, occurrences, first_seen, last_seen, last_trace_id)
      VALUES
        (@id, @message, @source, @createdAt, @read, @fingerprint, @component, @error_code, @message_template, 1, @createdAt, @createdAt, @last_trace_id)
    `).run({
      id,
      message: safeMessage,
      source: safeSource,
      createdAt: now,
      read,
      fingerprint,
      component: storedComponent,
      error_code: storedErrorCode,
      message_template: storedTemplate,
      last_trace_id: traceId,
    });
    const row = this.db.prepare(`SELECT ${SELECT_COLUMNS} FROM error_events WHERE fingerprint = ?`).get(fingerprint) as Row;
    const event = toEvent(row, this.problemCodeFor(row.fingerprint));
    try { this.notifier?.(event, { created: true, updated: false }); } catch { /* notifier 失败不得影响错误写入/返回 */ }
    return { event, created: true, updated: false };
  }

  /** 兼容旧调用方/测试：按 id/fingerprint upsert 后返回聚合记录（同时触发 onErrorRecorded sink）。 */
  append(rec: { id: string; message: string; source: string; createdAt: number } & Partial<AppendErrorInput>): ErrorEvent {
    const result = this.upsert(rec);
    const traceId = String(rec.traceId ?? result.event.lastTraceId ?? '');
    for (const sink of [...recordedSinks]) {
      try {
        sink(result.event, {
          created: result.created,
          updated: result.updated,
          traceId,
          ...(rec.sessionId ? { sessionId: rec.sessionId } : {}),
        });
      } catch {
        // sink 失败不影响写入结果。
      }
    }
    return result.event;
  }

  setNotifier(notifier: (event: ErrorEvent, info: { created: boolean; updated: boolean }) => void): void {
    this.notifier = notifier;
  }

  /** 单 fingerprint 的展示码：只产出合法的 12/16 hex（同前缀碰撞扩到 16，绝不产出 20+ 位）。 */
  private problemCodeFor(fingerprint: string): string {
    const fp = String(fingerprint ?? '').toLowerCase();
    const baseCollision = this.db.prepare(
      'SELECT 1 AS hit FROM error_events WHERE fingerprint <> ? AND substr(fingerprint, 1, 12) = ? LIMIT 1',
    ).get(fp, fp.slice(0, 12)) as { hit?: number } | undefined;
    if (!baseCollision) return problemCodeOf(fp, 12);
    return problemCodeOf(fp, 16);
  }

  private eventWithCode(row: Row, codes?: Map<string, string>): ErrorEvent {
    const map = codes ?? new Map([[row.fingerprint, problemCodeOf(row.fingerprint)]]);
    return toEvent(row, map.get(row.fingerprint) ?? problemCodeOf(row.fingerprint));
  }

  private mapRows(rows: Row[], codes: Map<string, string>): ErrorEvent[] {
    return rows.map((row) => toEvent(row, codes.get(row.fingerprint) ?? problemCodeOf(row.fingerprint)));
  }

  /** @deprecated 兼容旧调用方；会 prune。新 UI/导出请使用 listPage()/listReadOnly()。 */
  list(limit = 500): ErrorEvent[] {
    this.prune();
    const rows = this.db.prepare(
      `SELECT ${SELECT_COLUMNS} FROM error_events ORDER BY created_at DESC, id DESC LIMIT ?`,
    ).all(limit) as unknown as Row[];
    // 全库作用域解析：碰撞伙伴即使不在 LIMIT 内，展示码仍与 listPage 一致。
    const codes = this.allResolvedCodes();
    return this.mapRows(rows, codes);
  }

  /** 分页读取（纯 SELECT，不触发 prune/CREATE/VACUUM）；unreadGroups 是真实未读问题组数。 */
  listPage(opts: { limit?: number; offset?: number; cursor?: number | string } = {}): ErrorPage {
    const limit = Math.max(1, Math.min(5000, Math.floor(Number(opts.limit ?? 500)) || 500));
    const parsedCursor = typeof opts.cursor === 'string' ? Number(opts.cursor) : opts.cursor;
    const offset = Math.max(0, Math.floor(Number(opts.offset ?? parsedCursor ?? 0)) || 0);
    const rows = this.db.prepare(
      `SELECT ${SELECT_COLUMNS} FROM error_events ORDER BY last_seen DESC, id DESC LIMIT ? OFFSET ?`,
    ).all(limit, offset) as unknown as Row[];
    const counts = this.db.prepare(
      'SELECT COUNT(*) AS totalGroups, COALESCE(SUM(CASE WHEN read = 0 THEN 1 ELSE 0 END), 0) AS unreadGroups FROM error_events',
    ).get() as { totalGroups: number; unreadGroups: number };
    const totalGroups = Number(counts.totalGroups ?? 0);
    const unreadGroups = Number(counts.unreadGroups ?? 0);
    const codes = this.allResolvedCodes();
    const items = this.mapRows(rows, codes);
    const nextOffset = offset + items.length;
    return { items, totalGroups, unreadGroups, hasMore: nextOffset < totalGroups, nextOffset };
  }

  /** 只读查询（纯 SELECT，不 prune/DELETE/DDL）：导出/诊断包复用。 */
  listReadOnly(opts: number | { from?: number; to?: number; limit?: number } = {}): ErrorEvent[] {
    const options = typeof opts === 'number' ? { limit: opts } : opts;
    const limit = Math.max(1, Math.min(5000, Math.floor(Number(options.limit ?? 5000)) || 5000));
    const from = Number.isFinite(Number(options.from)) ? Number(options.from) : undefined;
    const to = Number.isFinite(Number(options.to)) ? Number(options.to) : undefined;
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (from !== undefined) { clauses.push('last_seen >= ?'); params.push(from); }
    if (to !== undefined) { clauses.push('first_seen <= ?'); params.push(to); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.prepare(
      `SELECT ${SELECT_COLUMNS} FROM error_events ${where} ORDER BY last_seen DESC, id DESC LIMIT ?`,
    ).all(...params, limit) as unknown as Row[];
    const codes = this.allResolvedCodes();
    return this.mapRows(rows, codes);
  }

  /** 全库 fingerprint（只读，纯 SELECT）。 */
  listFingerprintsReadOnly(): string[] {
    const rows = this.db.prepare('SELECT DISTINCT fingerprint FROM error_events ORDER BY fingerprint').all() as Array<{ fingerprint: string }>;
    return rows.map((row) => row.fingerprint);
  }

  unreadGroups(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM error_events WHERE read = 0').get() as { count: number };
    return Number(row.count ?? 0);
  }

  clearOne(id: string): void {
    this.db.prepare('DELETE FROM error_events WHERE id = ?').run(this.redact(id));
  }

  clear(): void {
    this.db.prepare('DELETE FROM error_events').run();
  }

  markAllRead(): void {
    this.db.prepare('UPDATE error_events SET read = 1').run();
  }

  redactTexts(texts: string[]): void {
    if (!texts.some((text) => text.length > 0)) return;
    this.redactions.register(texts);
    const rows = this.db.prepare(`SELECT ${SELECT_COLUMNS} FROM error_events`).all() as unknown as Row[];
    const safeRows: Row[] = rows.map((row) => {
      const redactedTemplate = normalizeMessageTemplate(this.redact(row.message_template));
      return {
        ...row,
        id: this.redact(row.id),
        message: this.redact(row.message),
        source: this.redact(row.source),
        message_template: redactedTemplate,
        last_trace_id: row.last_trace_id === null ? null : this.redact(row.last_trace_id),
        // 聚合字段与 fingerprint/component/error_code/read 原样保留（不重算 fingerprint/唯一索引）。
      };
    });
    const changed = safeRows.some((row, index) => row.id !== rows[index]!.id
      || row.message !== rows[index]!.message
      || row.source !== rows[index]!.source
      || row.message_template !== rows[index]!.message_template
      || row.last_trace_id !== rows[index]!.last_trace_id);
    if (new Set(safeRows.map((row) => row.id)).size !== safeRows.length) throw new Error('诊断隐私脱敏主键冲突');
    if (changed) {
      this.db.transaction(() => {
        this.db.prepare('DELETE FROM error_events').run();
        const insert = this.db.prepare(`
          INSERT INTO error_events
            (id, message, source, created_at, read, fingerprint, component, error_code, message_template, occurrences, first_seen, last_seen, last_trace_id)
          VALUES
            (@id, @message, @source, @created_at, @read, @fingerprint, @component, @error_code, @message_template, @occurrences, @first_seen, @last_seen, @last_trace_id)
        `);
        for (const row of safeRows) insert.run(row);
      })();
      const checkpoint = this.db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>;
      if (checkpoint.some((result) => result.busy !== 0)) throw new Error('诊断数据库 WAL 清理被占用');
    }
    // 无变更时不重写全表；只有存在空闲页时才按需 VACUUM 清理旧明文残留。
    if (!changed && this.db.pragma('freelist_count', { simple: true }) === 0) return;
    this.db.exec('VACUUM');
    const finalCheckpoint = this.db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>;
    if (finalCheckpoint.some((result) => result.busy !== 0)) throw new Error('诊断数据库最终 WAL 清理被占用');
  }

  close(): void {
    this.db.close();
  }
}

/**
 * 主进程唯一写入入口：ErrorStore upsert + 返回权威聚合记录（含问题编号/fingerprint/traceId）
 * + 通过 ErrorStore notifier / onErrorRecorded sink 通知 renderer 与诊断包日志。
 */
export function recordError(store: ErrorStore, input: RecordErrorInput): RecordedError;
export function recordError(input: RecordErrorInput, store: ErrorStore): RecordedError;
export function recordError(a: ErrorStore | RecordErrorInput, b: RecordErrorInput | ErrorStore): RecordedError {
  const looksLikeStore = (value: unknown): value is ErrorStore => {
    if (!value || typeof value !== 'object') return false;
    const rec = value as { append?: unknown; upsert?: unknown };
    return typeof rec.append === 'function' || typeof rec.upsert === 'function';
  };
  const store = (looksLikeStore(a) ? a : b) as ErrorStore;
  const input = (looksLikeStore(a) ? b : a) as RecordErrorInput;
  if (!store || typeof input !== 'object' || input === null) throw new Error('recordError requires an ErrorStore');
  const traceId = input.traceId ?? randomUUID();
  const createdAt = input.createdAt ?? Date.now();
  const id = input.id ?? `err-${randomUUID()}`;
  const mapped = resolveSourceIdentity(String(input.source ?? ''));
  const component = input.component ?? mapped.component;
  const errorCode = normalizeErrorCode(input.errorCode ?? mapped.errorCode);
  const anyStore = store as unknown as {
    upsert?: (rec: AppendErrorInput) => UpsertResult;
    append?: (rec: AppendErrorInput & { id: string; createdAt: number }) => ErrorEvent;
  };
  const upsertInput = { ...input, id, createdAt, traceId, component, errorCode };
  const result: UpsertResult = typeof anyStore.upsert === 'function'
    ? anyStore.upsert(upsertInput)
    : (() => {
        // 兼容旧测试/mock 只实现 append 的轻量错误库。
        const raw = anyStore.append?.(upsertInput);
        const event: ErrorEvent = {
          id: raw?.id ?? id,
          message: raw?.message ?? String(input.message ?? ''),
          source: raw?.source ?? String(input.source ?? ''),
          createdAt: raw?.createdAt ?? createdAt,
          read: raw?.read ?? false,
          fingerprint: raw?.fingerprint ?? fingerprintOf({ component, errorCode, message: String(input.message ?? '') }),
          component: raw?.component ?? component,
          errorCode: raw?.errorCode ?? errorCode,
          messageTemplate: raw?.messageTemplate ?? normalizeMessageTemplate(String(input.message ?? '')),
          occurrences: raw?.occurrences ?? 1,
          firstSeen: raw?.firstSeen ?? createdAt,
          lastSeen: raw?.lastSeen ?? createdAt,
          lastTraceId: raw?.lastTraceId ?? traceId,
        };
        return { event, created: true, updated: false };
      })();
  const record: ErrorEvent = {
    ...result.event,
    traceId,
    lastTraceId: result.event.lastTraceId ?? traceId,
  };
  const output: RecordedError = {
    ...record,
    record,
    errorId: record.id,
    problemCode: record.problemCode ?? problemCodeOf(record.fingerprint ?? ''),
    traceId,
    lastTraceId: record.lastTraceId ?? traceId,
    created: result.created,
    updated: result.updated,
  };
  for (const sink of [...recordedSinks]) {
    try {
      sink(record, {
        created: result.created,
        updated: result.updated,
        traceId,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      });
    } catch {
      // sink 失败不得吞掉用户错误。
    }
  }
  return output;
}

/**
 * 事件转发路径专用：ErrorStore 写入/校验失败不得阻断可见错误事件；
 * 失败时返回纯函数派生的兜底身份（errorId/problemCode/fingerprint/traceId）供 renderer 展示。
 */
export function recordErrorSafe(store: ErrorStore, input: RecordErrorInput): RecordedError {
  try {
    return recordError(store, input);
  } catch {
    const traceId = input.traceId ?? randomUUID();
    const id = input.id ?? `err-${randomUUID()}`;
    const createdAt = input.createdAt ?? Date.now();
    const mapped = resolveSourceIdentity(String(input.source ?? ''));
    const component = input.component ?? mapped.component;
    const errorCode = normalizeErrorCode(input.errorCode ?? mapped.errorCode);
    const messageTemplate = normalizeMessageTemplate(String(input.message ?? ''));
    const identity = problemIdentity({ component, errorCode, message: messageTemplate });
    const record: ErrorEvent = {
      id,
      message: messageTemplate,
      source: String(input.source ?? ''),
      createdAt,
      read: false,
      fingerprint: identity.fingerprint,
      problemCode: identity.problemCode,
      component: identity.component,
      errorCode: identity.errorCode,
      messageTemplate: identity.messageTemplate,
      occurrences: 1,
      firstSeen: createdAt,
      lastSeen: createdAt,
      lastTraceId: traceId,
      traceId,
    };
    return {
      ...record,
      record,
      errorId: id,
      problemCode: identity.problemCode,
      traceId,
      lastTraceId: traceId,
      created: false,
      updated: false,
    };
  }
}

export function createErrorRecorder(store: ErrorStore): (input: RecordErrorInput) => RecordedError {
  return (input) => recordError(store, input);
}
