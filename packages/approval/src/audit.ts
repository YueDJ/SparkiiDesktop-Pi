import Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { ResourceScope, SecurityRisk } from './security/types.js';
import {
  DEFAULT_MARKERS,
  findMatches,
  fingerprintText,
  redactWithSnapshot,
  registerTexts,
  registryFingerprintParts,
  snapshotFromParts,
  solveMarker,
  sortPatterns,
  type RedactionPattern,
  type RedactionSnapshot,
  type RegisterResult,
} from './redaction-core.js';
import {
  finalizeScrubGeneration,
  inspectScrub,
  mergePendingData,
  privacyJournalCorruptError,
  privacyPendingUnknownError,
  quarantineResidualFiles,
  scrubPaths,
  withPendingGeneration,
  writePendingSequence,
  writeScrubState,
  yieldToMain,
  type PendingData,
  type ScrubInspection,
} from './scrub-state.js';

export interface AuditEvent {
  id: string; ts: number; actor: string; action: string;
  resource?: string; payloadSummary?: string;
  decision?: 'approved' | 'denied' | 'expired' | 'allowed' | 'auto-approved' | 'failed' | string;
  modelRoute?: string;
  sessionId?: string;
  taskId?: string;
  actionId?: string;
  ruleId?: string;
  capability?: string;
  payloadHash?: string;
  risk?: SecurityRisk | string;
  scope?: ResourceScope | string;
  platform?: string;
  sandboxVersion?: string;
  /**
   * 聚合行：这一行代表 `eventCount` 次同质事件（降噪后的高频读事件）。
   * 缺省（undefined）等价于 1，逐条留痕的事件永远不带这个字段。
   */
  eventCount?: number;
  /** 聚合行里最早一次发生的时间；只有 eventCount >= 2 时才有意义。 */
  firstTs?: number;
}

interface AuditRow {
  id: string; ts: number; actor: string; action: string;
  resource: string | null; payload_summary: string | null;
  decision: string | null; model_route: string | null; session_id: string | null;
  task_id: string | null; action_id: string | null; rule_id: string | null;
  capability: string | null; payload_hash: string | null;
  risk: string | null; scope: string | null;
  platform: string | null; sandbox_version: string | null;
  event_count: number | null; first_ts: number | null; coalesce_key: string | null;
}


/**
 * 一次算好、整条查询复用的脱敏上下文。
 *
 * 曾经的写法是 `redact(text, patterns = this.patterns(), marker = this.marker())`：
 * 默认参数**每次调用**都会求值，于是「逐行逐字段脱敏」变成「每个字段两条
 * `db.prepare().all()`（patterns + characters）加一次 sha256 探测」。真机 84,510 行、
 * 每行约 6.9 个非空文本字段 = 585,374 次调用，实测 10.66 秒——打开审计卡死的唯一主因。
 * 现在上下文按实例缓存，一次查询只算一次（同一份 mapping 从 11,642 ms 降到 24 ms）。
 */
type RedactionContext = RedactionSnapshot;

/** 审计主表与配套登记表；主库和归档库共用同一份 schema，归档之后能直接当审计库打开。 */
const AUDIT_TABLE_SQL = `CREATE TABLE IF NOT EXISTS audit (
      id TEXT PRIMARY KEY, ts INTEGER, actor TEXT, action TEXT,
      resource TEXT, payload_summary TEXT, decision TEXT, model_route TEXT,
      session_id TEXT, task_id TEXT, action_id TEXT, rule_id TEXT,
      capability TEXT, payload_hash TEXT, platform TEXT, sandbox_version TEXT,
      risk TEXT, scope TEXT,
      event_count INTEGER NOT NULL DEFAULT 1, first_ts INTEGER, coalesce_key TEXT);
      CREATE TABLE IF NOT EXISTS audit_redactions (
        hash TEXT PRIMARY KEY, length INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS audit_redaction_characters (
        hash TEXT PRIMARY KEY)`;

/**
 * 索引与列迁移必须分开：老库的 audit 表还没有 coalesce_key 列，
 * 建索引一定要排在 `ALTER TABLE ADD COLUMN` 之后，否则老库一打开就报错。
 */
const AUDIT_INDEX_SQL = `CREATE INDEX IF NOT EXISTS audit_ts_id ON audit(ts DESC, id DESC);
      CREATE INDEX IF NOT EXISTS audit_coalesce_key ON audit(coalesce_key)`;

export const AUDIT_V2_MIGRATION = '2026-12-24-audit-v2';

export function ensureAuditV2Columns(db: Database.Database): void {
  const cols = db.prepare('PRAGMA table_info(audit)').all() as Array<{ name: string }>;
  for (const column of ['risk', 'scope']) {
    if (!cols.some((c) => c.name === column)) {
      db.exec(`ALTER TABLE audit ADD COLUMN ${column} TEXT`);
    }
  }
}

export interface AuditArchiveResult {
  archived: number;
  /** 主库剩余行数，统计于写入 `audit.archived` 自身审计之前。 */
  remaining: number;
  files: string[];
  cutoffTs: number;
}

/**
 * 降噪：哪些 action 属于「流水」而不是「审计」。
 *
 * 判据（新增 action 时按这条判断，不要凭喜好加）：
 *   能**重放行为**的才值得逐条留痕；只能证明「读过 / 取过」的，聚合即可。
 * `workspace-file.read` 在真机上占 84,510 行里的 74,075 行（87.6%），单条 payload
 * 平均 152 字符，而它唯一能证明的事实就是「这个会话在某天读过这个文件 N 次」。
 * 同一 (本地日, 会话, action, 资源) 折叠成一行：真机 78,490 条读事件折成 1,976 条（39.7 倍），
 * 而「哪个文件、哪个会话、几次、首末时间」一个都没丢。
 */
export const AUDIT_COALESCED_ACTIONS: ReadonlySet<string> = new Set([
  'workspace-file.read',
  'workspace-file.readBytes',
  'agent-data.read',
]);

/**
 * 保留策略：90 天 + 5 万行，谁先到算谁；超出部分**归档**（搬到 audit-archive-YYYY-MM.db），
 * 不是静默删除。与 error-store 的 30 天不同：本地动作审计比错误日志值钱，所以留得更久，
 * 口径写在 docs/audits/2026-12-audit-freeze.md。
 */
export const AUDIT_RETENTION_DAYS = 90;
export const AUDIT_MAX_ROWS = 50_000;

/** 审计页一页的默认 / 最大条数；下推到 SQL 的 LIMIT 用这两个值。 */
export const AUDIT_DEFAULT_PAGE_SIZE = 100;
export const AUDIT_MAX_PAGE_SIZE = 500;

/**
 * 查询条件。语义维度（事件类型 / 结果 / 会话归属）也在这一层表达，
 * 因为只有这里能把它变成 SQL 谓词；放到上层就又变成“把整表拉出来再 filter”。
 */
export interface AuditQuery {
  actor?: string; action?: string; resource?: string; sessionId?: string;
  taskId?: string; actionId?: string; capability?: string;
  /** 事件类型 = action 里第一个点之前的前缀（`tool.read` → `tool`）。 */
  eventType?: string;
  /** 结果维度：只有 denied / expired 算「未执行」。 */
  result?: 'all' | 'executed' | 'not-executed';
  /**
   * 智能体（profileId）维度：在 IPC 层解析成 sessionId 集合后下推。
   * 审计表里没有 agent 列（也不应该为它改表），先把归属算成会话集合再查。
   */
  sessionIds?: readonly string[];
  /** 未归属会话（session_id 为空或不在已绑定集合里）。 */
  excludeSessionIds?: readonly string[];
  /** 分页：不传 limit / cursor 时仍返回完整数组（导出与旧调用方依赖这个契约）。 */
  limit?: number;
  cursor?: string;
}

export interface AuditPageResult {
  rows: AuditEvent[];
  nextCursor: string | null;
  hasMore: boolean;
}

/** 分面用的 SQL 聚合结果：只带计数，不带行。 */
export interface AuditFacetCounts {
  total: number;
  notExecuted: number;
  actions: Array<{ action: string | null; count: number }>;
  sessions: Array<{ sessionId: string | null; count: number }>;
}

/** 游标是不透明字符串 `<ts>:<id>`，与渲染层 `audit-query.ts` 的编码保持一致。 */
function decodeAuditCursorValue(cursor?: string): { ts: number; id: string } | null {
  if (!cursor) return null;
  const separator = cursor.indexOf(':');
  if (separator <= 0) return null;
  const ts = Number(cursor.slice(0, separator));
  const id = cursor.slice(separator + 1);
  if (!Number.isFinite(ts) || !id) return null;
  return { ts, id };
}

/** 审计保留策略：90 天 + 5 万行，谁先到算谁（与 error-store 的 30 天不同，见 docs）。 */

const TEXT_COLUMNS = [
  'actor', 'action', 'resource', 'payload_summary', 'decision', 'model_route',
  'session_id', 'task_id', 'action_id', 'rule_id', 'capability', 'payload_hash',
  'risk', 'scope', 'platform', 'sandbox_version',
] as const;

function fingerprint(value: string): string {
  return fingerprintText(value);
}

/** 本地日桶（YYYY-MM-DD）：聚合窗口按天切，跨日不合并，否则「什么时候读的」就糊了。 */
function dayBucket(ts: number): string {
  const date = new Date(ts);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** 聚合键：同一天、同一会话、同一动作、同一资源 = 同一行。 */
export function auditCoalesceKey(row: Pick<AuditEvent, 'ts' | 'action'> & { sessionId?: string; resource?: string }): string {
  return `${dayBucket(row.ts)}|${row.sessionId ?? ''}|${row.action}|${row.resource ?? ''}`;
}

/** Deterministic aggregate row id (V3-B2): sha256(day|session|action|resource) first 32 hex. */
function coalesceAggregateId(day: string, sessionId: string | null, action: string, resource: string | null): string {
  const digest = createHash('sha256')
    .update(`${day}|${sessionId ?? ''}|${action}|${resource ?? ''}`)
    .digest('hex')
    .slice(0, 32);
  return `coalesce-v1-${digest}`;
}

/** Same ordering as SQLite BINARY MAX(actor) (UTF-8 byte order, not JS UTF-16). */
function compareUtf8(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
}

function maxUtf8Actor(current: string | null | undefined, candidate: string | null | undefined): string {
  if (current === null || current === undefined) return candidate ?? '';
  if (candidate === null || candidate === undefined) return current;
  return compareUtf8(current, candidate) >= 0 ? current : candidate;
}

const ARCHIVE_DIR_LOCKS = new Map<string, Promise<unknown>>();

function archiveLockKey(dir: string): string {
  const abs = resolve(dir);
  return process.platform === 'win32' ? abs.replace(/\\/g, '/').toLowerCase() : abs;
}

async function withArchiveDirLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const key = archiveLockKey(dir);
  const previous = ARCHIVE_DIR_LOCKS.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(fn);
  const tail = run.catch(() => undefined);
  ARCHIVE_DIR_LOCKS.set(key, tail);
  try {
    return await run;
  } finally {
    if (ARCHIVE_DIR_LOCKS.get(key) === tail) ARCHIVE_DIR_LOCKS.delete(key);
  }
}

function mapRow(r: AuditRow): AuditEvent {
  const eventCount = typeof r.event_count === 'number' ? r.event_count : 1;
  const firstTs = typeof r.first_ts === 'number' ? r.first_ts : undefined;
  return {
    id: r.id, ts: r.ts, actor: r.actor, action: r.action,
    resource: r.resource ?? undefined, payloadSummary: r.payload_summary ?? undefined,
    decision: r.decision as AuditEvent['decision'] | undefined, modelRoute: r.model_route ?? undefined,
    sessionId: r.session_id ?? undefined,
    taskId: r.task_id ?? undefined,
    actionId: r.action_id ?? undefined,
    ruleId: r.rule_id ?? undefined,
    capability: r.capability ?? undefined,
    payloadHash: r.payload_hash ?? undefined,
    risk: r.risk ?? undefined,
    scope: r.scope ?? undefined,
    platform: r.platform ?? undefined,
    sandboxVersion: r.sandbox_version ?? undefined,
    ...(eventCount > 1 ? { eventCount, ...(firstTs !== undefined ? { firstTs } : {}) } : {}),
  };
}

export class AuditStore {
  private db: Database.Database;
  private readonly dbPath: string;
  private readonly registryFile: string;
  private registryPatterns: RedactionPattern[] = [];
  private registryCharacters = new Set<string>();
  private blocked = false;
  private readonly scrubBasePath: string;
  private readonly inMemory: boolean;
  private memoryCompletedGeneration = 0;
  private memoryCompletedFingerprint = '';
  private memoryPending: PendingData | null = null;
  private lastInspection: ScrubInspection | null = null;
  private pendingScrubPromise: Promise<void> | null = null;
  private pendingBackfillPromise: Promise<number> | null = null;
  private reportedWarningKey = '';
  /**
   * 分面聚合缓存。facets 是**计数器**（下拉里的括号数字），不是行数据；
   * 真机上一次聚合扫描是 84.5k 行 / 118 ms，而翻页、切筛选都会再要一次。
   * 给 15 秒 TTL：行数据永远实时，只有括号里的计数可能滞后 ≤ 15 s，
   * 降到 8k 行（降噪后）时聚合只要 ~12 ms，这个缓存反而不再关键，但低成本保留。
   */
  private facetCache: { at: number; counts: AuditFacetCounts } | null = null;
  private static readonly FACET_TTL_MS = 15_000;
  constructor(file: string) {
    this.dbPath = file;
    this.registryFile = `${file}.privacy-redactions.json`;
    this.scrubBasePath = `${file}.scrub`;
    this.inMemory = file === ':memory:';
    this.loadRegistry();
    this.db = new Database(file);
    this.db.pragma('secure_delete = ON');
    this.db.pragma('journal_mode = WAL');
    this.db.exec(AUDIT_TABLE_SQL);
    const cols = this.db.prepare("PRAGMA table_info(audit)").all() as Array<{ name: string; type: string }>;
    for (const column of [
      'session_id', 'task_id', 'action_id', 'rule_id', 'capability',
      'payload_hash', 'platform', 'sandbox_version',
    ]) {
      if (!cols.some((c) => c.name === column)) {
        this.db.exec(`ALTER TABLE audit ADD COLUMN ${column} TEXT`);
      }
    }
    // 降噪所需的聚合列（幂等迁移）：event_count = 这一行代表几次事件，
    // first_ts = 其中最早一次，coalesce_key = (日|会话|动作|资源) 聚合键。
    if (!cols.some((c) => c.name === 'event_count')) {
      this.db.exec('ALTER TABLE audit ADD COLUMN event_count INTEGER NOT NULL DEFAULT 1');
    }
    if (!cols.some((c) => c.name === 'first_ts')) {
      this.db.exec('ALTER TABLE audit ADD COLUMN first_ts INTEGER');
    }
    if (!cols.some((c) => c.name === 'coalesce_key')) {
      this.db.exec('ALTER TABLE audit ADD COLUMN coalesce_key TEXT');
    }
    ensureAuditV2Columns(this.db);
    this.db.exec(`CREATE TABLE IF NOT EXISTS audit_migrations (
      name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)`);
    this.applyAuditV2Migration();
    // 幂等索引迁移。审计页按 (ts DESC, id DESC) 游标取页；之前没有任何二级索引，
    // 每一页都要全表扫 + 无索引排序（84.5k 行实测 100~300 ms，且随行数线性增长）。
    // 建索引是一次性成本（84.5k 行 36 ms），之后一页 0.2 ms。
    this.db.exec(AUDIT_INDEX_SQL);
  }

  /** 幂等迁移标记：同一次迁移不允许跑两次。 */
  private migrationApplied(name: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM audit_migrations WHERE name = ?').get(name));
  }

  private markMigration(name: string): void {
    this.db.prepare('INSERT OR REPLACE INTO audit_migrations(name, applied_at) VALUES (?, ?)').run(name, Date.now());
  }

  private applyAuditV2Migration(): void {
    if (this.migrationApplied(AUDIT_V2_MIGRATION)) return;
    const run = this.db.transaction(() => {
      const proposalRows = this.db.prepare(
        "SELECT id, resource, payload_summary FROM audit WHERE action = 'proposal.created'",
      ).all() as Array<{ id: string; resource: string | null; payload_summary: string | null }>;
      const updateSummary = this.db.prepare('UPDATE audit SET payload_summary = ? WHERE id = ?');
      for (const row of proposalRows) {
        const summary = `legacy-proposal:${row.resource ?? 'unknown'}:${row.id.slice(0, 16)}`;
        if (row.payload_summary !== summary) updateSummary.run(summary, row.id);
      }
      const ontologyRows = this.db.prepare(
        "SELECT id, payload_summary FROM audit WHERE action = 'tool.read' AND resource = 'ontology.query' AND payload_summary IS NOT NULL",
      ).all() as Array<{ id: string; payload_summary: string }>;
      for (const row of ontologyRows) {
        if (row.payload_summary.startsWith('legacy-ontology-query:')) continue;
        updateSummary.run(`legacy-ontology-query:${fingerprint(row.payload_summary).slice(0, 16)}`, row.id);
      }
      this.markMigration(AUDIT_V2_MIGRATION);
    });
    run();
    this.facetCache = null;
  }
  private loadRegistry(): void {
    let info;
    try { info = lstatSync(this.registryFile, { bigint: true }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n) throw new Error('审计隐私登记文件不安全');
    const parsed = JSON.parse(readFileSync(this.registryFile, 'utf8')) as { patterns?: unknown; characters?: unknown };
    if (!Array.isArray(parsed.patterns) || !Array.isArray(parsed.characters)
      || parsed.patterns.some((pattern) => !pattern || typeof pattern.hash !== 'string'
        || !/^[0-9a-f]{64}$/.test(pattern.hash) || !Number.isSafeInteger(pattern.length) || pattern.length <= 0)
      || parsed.characters.some((hash) => typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash))) {
      throw new Error('审计隐私登记文件损坏');
    }
    this.registryPatterns = parsed.patterns as RedactionPattern[];
    this.registryCharacters = new Set(parsed.characters as string[]);
  }

  private assertUnblocked(): void {
    if (this.blocked) throw new Error('审计隐私写入阻断标记仍生效');
  }

  private reportWarningOnce(error: Error & { code?: string }): void {
    const key = `${error.code ?? ''}:${error.message}`;
    if (key === this.reportedWarningKey) return;
    this.reportedWarningKey = key;
    try { console.error(`[audit-private] ${error.message}`); } catch { /* best effort */ }
  }

  private persistRegistry(patterns: RedactionPattern[], characters: Set<string>): void {
    const sortedPatterns = sortPatterns(patterns);
    const sortedCharacters = [...characters].sort();
    if (this.registryFile === ':memory:.privacy-redactions.json') {
      this.registryPatterns = sortedPatterns;
      this.registryCharacters = new Set(sortedCharacters);
      this.blocked = false;
      return;
    }
    try {
      mkdirSync(dirname(this.registryFile), { recursive: true });
      const temp = join(dirname(this.registryFile), `.audit-${randomUUID()}.tmp`);
      try {
        writeFileSync(temp, JSON.stringify({ patterns: sortedPatterns, characters: sortedCharacters }), { flag: 'wx', mode: 0o600 });
        renameSync(temp, this.registryFile);
        const info = lstatSync(this.registryFile, { bigint: true });
        if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n) throw new Error('审计隐私登记文件不安全');
      } finally {
        rmSync(temp, { force: true });
      }
      this.registryPatterns = sortedPatterns;
      this.registryCharacters = new Set(sortedCharacters);
      this.blocked = false;
    } catch (error) {
      this.blocked = true;
      throw error;
    }
  }

  private loadPersistentPatterns(): RedactionPattern[] {
    return sortPatterns([
      ...this.registryPatterns,
      ...(this.db.prepare('SELECT hash, length FROM audit_redactions ORDER BY length DESC').all() as RedactionPattern[]),
    ]);
  }

  private loadPersistentCharacters(): Set<string> {
    return new Set([
      ...this.registryCharacters,
      ...(this.db.prepare('SELECT hash FROM audit_redaction_characters').all() as Array<{ hash: string }>).map((row) => row.hash),
    ]);
  }

  private persistentFingerprint(): string {
    return registryFingerprintParts(this.loadPersistentPatterns(), this.loadPersistentCharacters(), false);
  }

  private inspectPrivacyState(): {
    inspection: ScrubInspection;
    pendingUnknown: boolean;
    journalCorrupt: boolean;
    pending: PendingData | null;
    persistentPatterns: RedactionPattern[];
    persistentCharacters: Set<string>;
    persistentFingerprint: string;
    registryHasPatterns: boolean;
    completionMarkerMatches: boolean;
    needsMigration: boolean;
    liveSnapshot: RedactionSnapshot;
  } {
    const persistentPatterns = this.loadPersistentPatterns();
    const persistentCharacters = this.loadPersistentCharacters();
    const persistentFingerprint = registryFingerprintParts(persistentPatterns, persistentCharacters, false);
    const inspection: ScrubInspection = this.inMemory
      ? {
        case: 'none',
        pendingFilesExist: false,
        completionResidual: false,
        completionCleanupFailed: false,
        pendingUnknown: false,
        journalCorrupt: false,
        pendingCopyCorrupt: false,
        markerPresent: false,
        validCopies: [],
        stateExists: false,
        residuals: [],
        residualFiles: [],
        maxGeneration: this.memoryCompletedGeneration,
        nextGeneration: this.memoryCompletedGeneration + 1,
      }
      : inspectScrub(this.scrubBasePath, persistentFingerprint, {
        cleanupCompletionResidual: true,
        onCleanupError: () => {
          const error = new Error('隐私脱敏完成残留清理失败') as Error & { code?: string };
          error.code = 'PRIVACY_SCRUB_CLEANUP_FAILED';
          this.reportWarningOnce(error);
        },
      });
    this.lastInspection = inspection;
    let pending = inspection.case === 'B' ? inspection.pending ?? null : null;
    if (!pending && inspection.case === 'C' && inspection.validCopies.length > 0) {
      for (const copy of inspection.validCopies) pending = mergePendingData(pending, copy);
    }
    if (this.memoryPending) {
      const hasParts = this.memoryPending.pendingPatterns.length > 0 || this.memoryPending.pendingCharacters.length > 0
        || this.memoryPending.pendingPhysicalNewline || this.memoryPending.operations.length > 0
        || this.memoryPending.sessionIdHashes.length > 0;
      if (hasParts) pending = mergePendingData(pending, this.memoryPending);
    }
    if (!pending && this.memoryPending) {
      const patternKeys = new Set(persistentPatterns.map((pattern) => `${pattern.length}:${pattern.hash}`));
      const covered = this.memoryPending.pendingPatterns.every((pattern) => patternKeys.has(`${pattern.length}:${pattern.hash}`))
        && this.memoryPending.pendingCharacters.every((character) => persistentCharacters.has(character))
        && (!this.memoryPending.pendingPhysicalNewline || false)
        && this.memoryPending.operations.length === 0;
      if (covered) this.memoryPending = null;
    }
    const pendingUnknown = inspection.pendingUnknown;
    const journalCorrupt = inspection.journalCorrupt;
    if (pendingUnknown) this.reportWarningOnce(privacyPendingUnknownError());
    else if (journalCorrupt) this.reportWarningOnce(privacyJournalCorruptError());
    const patterns = [...persistentPatterns, ...(pending?.pendingPatterns ?? [])];
    const characters = new Set<string>([...persistentCharacters, ...(pending?.pendingCharacters ?? [])]);
    const physicalNewline = pending?.pendingPhysicalNewline ?? false;
    const liveSnapshot = snapshotFromParts(patterns, characters, physicalNewline, { markerError: '无法生成安全的审计脱敏标记' });
    const registryHasPatterns = persistentPatterns.length > 0 || persistentCharacters.size > 0;
    const completionMarkerMatches = !registryHasPatterns || (this.inMemory
      ? this.memoryCompletedFingerprint === persistentFingerprint
        && this.memoryCompletedGeneration >= inspection.maxGeneration
      : Boolean(
        inspection.state
        && inspection.state.registryFingerprint === persistentFingerprint
        && inspection.state.completedGeneration >= inspection.maxGeneration,
      ));
    const needsMigration = registryHasPatterns && (inspection.pendingFilesExist || !completionMarkerMatches);
    return {
      inspection,
      pendingUnknown,
      journalCorrupt,
      pending,
      persistentPatterns,
      persistentCharacters,
      persistentFingerprint,
      registryHasPatterns,
      completionMarkerMatches,
      needsMigration,
      liveSnapshot,
    };
  }

  /**
   * 脱敏上下文的唯一构造点：持久化 registry/DB ∪ 有效 pending 副本 ∪ 进程内 pending。
   */
  private redactions(): RedactionContext {
    const state = this.inspectPrivacyState();
    if (state.pendingUnknown) throw privacyPendingUnknownError();
    return state.liveSnapshot;
  }

  private invalidateRedactions(): void {
    /* 每次读取按需重建 live snapshot，无需显式缓存失效 */
  }

  private loadPatterns(): RedactionPattern[] {
    return this.redactions().patterns;
  }

  private loadCharacters(): Set<string> {
    return this.redactions().characters;
  }

  private patterns(): RedactionPattern[] {
    return this.redactions().patterns;
  }

  marker(candidates: readonly string[] = DEFAULT_MARKERS): string {
    const ctx = this.redactions();
    if (candidates === DEFAULT_MARKERS) return ctx.marker;
    return solveMarker(ctx.patterns, ctx.characters, candidates);
  }

  contains(text: string): boolean {
    const ctx = this.redactions();
    return findMatches(text, ctx.patterns).length > 0;
  }

  private containsValueWithPatterns(value: unknown, patterns: RedactionPattern[]): boolean {
    if (typeof value === 'string') return findMatches(value, patterns).length > 0;
    if (Array.isArray(value)) return value.some((item) => this.containsValueWithPatterns(item, patterns));
    if (value !== null && typeof value === 'object') {
      return Object.entries(value as Record<string, unknown>).some(([key, child]) =>
        findMatches(key, patterns).length > 0 || this.containsValueWithPatterns(child, patterns));
    }
    return false;
  }

  containsValue(value: unknown): boolean {
    return this.containsValueWithPatterns(value, this.redactions().patterns);
  }

  redactText(text: string): string {
    return this.redact(text);
  }

  redactValue(value: unknown): { value: unknown; redacted: boolean } {
    const ctx = this.redactions();
    const { patterns, marker } = ctx;
    const redacted = this.containsValueWithPatterns(value, patterns);
    const scrub = (item: unknown): unknown => {
      if (typeof item === 'string') return this.redact(item, ctx);
      if (Array.isArray(item)) return item.map(scrub);
      if (item !== null && typeof item === 'object') {
        const entries = Object.entries(item as Record<string, unknown>).map(([key, child]) => [this.redact(key, ctx), scrub(child)] as const);
        if (new Set(entries.map(([key]) => key)).size !== entries.length) return marker;
        return Object.fromEntries(entries);
      }
      return item;
    };
    const output = scrub(value);
    if (this.containsValueWithPatterns(output, patterns)) throw new Error('审计脱敏输出仍包含登记模式');
    return { value: output, redacted };
  }

  private redact(text: string, ctx: RedactionContext = this.redactions()): string {
    return redactWithSnapshot(ctx, text, ctx.marker, '审计脱敏输出仍包含登记模式');
  }

  private mapRow(row: AuditRow, ctx: RedactionContext = this.redactions()): AuditEvent {
    const event = mapRow(row);
    const r = (value: string): string => this.redact(value, ctx);
    return {
      ...event,
      actor: r(event.actor),
      action: r(event.action),
      ...(event.resource !== undefined ? { resource: r(event.resource) } : {}),
      ...(event.payloadSummary !== undefined ? { payloadSummary: r(event.payloadSummary) } : {}),
      ...(event.decision !== undefined ? { decision: r(event.decision) } : {}),
      ...(event.modelRoute !== undefined ? { modelRoute: r(event.modelRoute) } : {}),
      ...(event.sessionId !== undefined ? { sessionId: r(event.sessionId) } : {}),
      ...(event.taskId !== undefined ? { taskId: r(event.taskId) } : {}),
      ...(event.actionId !== undefined ? { actionId: r(event.actionId) } : {}),
      ...(event.ruleId !== undefined ? { ruleId: r(event.ruleId) } : {}),
      ...(event.capability !== undefined ? { capability: r(event.capability) } : {}),
      ...(event.payloadHash !== undefined ? { payloadHash: r(event.payloadHash) } : {}),
      ...(event.risk !== undefined ? { risk: r(event.risk) } : {}),
      ...(event.scope !== undefined ? { scope: r(event.scope) } : {}),
      ...(event.platform !== undefined ? { platform: r(event.platform) } : {}),
      ...(event.sandboxVersion !== undefined ? { sandboxVersion: r(event.sandboxVersion) } : {}),
    };
  }

  private static readonly INSERT_SQL = `INSERT INTO audit (
      id, ts, actor, action, resource, payload_summary, decision, model_route,
      session_id, task_id, action_id, rule_id, capability, payload_hash,
      platform, sandbox_version, risk, scope, event_count, first_ts, coalesce_key
    ) VALUES (
      @id, @ts, @actor, @action, @resource, @payloadSummary, @decision, @modelRoute,
      @sessionId, @taskId, @actionId, @ruleId, @capability, @payloadHash,
      @platform, @sandboxVersion, @risk, @scope, @eventCount, @firstTs, @coalesceKey
    )`;

  /** Idempotent archive write (B8): id conflict overwrites all columns with the current main row. */
  private static readonly ARCHIVE_UPSERT_SQL = `INSERT INTO audit (
      id, ts, actor, action, resource, payload_summary, decision, model_route,
      session_id, task_id, action_id, rule_id, capability, payload_hash,
      platform, sandbox_version, risk, scope, event_count, first_ts, coalesce_key
    ) VALUES (
      @id, @ts, @actor, @action, @resource, @payloadSummary, @decision, @modelRoute,
      @sessionId, @taskId, @actionId, @ruleId, @capability, @payloadHash,
      @platform, @sandboxVersion, @risk, @scope, @eventCount, @firstTs, @coalesceKey
    ) ON CONFLICT(id) DO UPDATE SET
      ts = excluded.ts, actor = excluded.actor, action = excluded.action, resource = excluded.resource,
      payload_summary = excluded.payload_summary, decision = excluded.decision, model_route = excluded.model_route,
      session_id = excluded.session_id, task_id = excluded.task_id, action_id = excluded.action_id,
      rule_id = excluded.rule_id, capability = excluded.capability, payload_hash = excluded.payload_hash,
      platform = excluded.platform, sandbox_version = excluded.sandbox_version, risk = excluded.risk,
      scope = excluded.scope, event_count = excluded.event_count, first_ts = excluded.first_ts,
      coalesce_key = excluded.coalesce_key`;

  private insertParams(full: AuditEvent, coalesceKey: string | null): Record<string, unknown> {
    return {
      id: full.id, ts: full.ts, actor: full.actor, action: full.action,
      resource: full.resource ?? null, payloadSummary: full.payloadSummary ?? null,
      decision: full.decision ?? null, modelRoute: full.modelRoute ?? null, sessionId: full.sessionId ?? null,
      taskId: full.taskId ?? null, actionId: full.actionId ?? null, ruleId: full.ruleId ?? null,
      capability: full.capability ?? null, payloadHash: full.payloadHash ?? null,
      platform: full.platform ?? null, sandboxVersion: full.sandboxVersion ?? null,
      risk: full.risk ?? null, scope: full.scope ?? null,
      eventCount: full.eventCount ?? 1, firstTs: full.firstTs ?? full.ts, coalesceKey,
    };
  }

  async append(ev: Omit<AuditEvent, 'id' | 'ts'>): Promise<AuditEvent> {
    const ctx = this.redactions();
    const full: AuditEvent = { ...ev, id: randomUUID(), ts: Date.now() };
    for (const column of TEXT_COLUMNS) {
      const key = column === 'payload_summary' ? 'payloadSummary'
        : column === 'model_route' ? 'modelRoute'
          : column === 'session_id' ? 'sessionId'
            : column === 'task_id' ? 'taskId'
              : column === 'action_id' ? 'actionId'
                : column === 'rule_id' ? 'ruleId'
                  : column === 'payload_hash' ? 'payloadHash'
                    : column === 'sandbox_version' ? 'sandboxVersion'
                      : column as keyof AuditEvent;
      const value = full[key];
      if (typeof value === 'string') Object.assign(full, { [key]: this.redact(value, ctx) });
    }
    // 长度上限必须在脱敏之后施加：先截断会把登记过的秘密切成不完整的片段，
    // 使指纹匹配再也认不出来，明文前缀就会被持久化。
    if (typeof full.payloadSummary === 'string' && full.payloadSummary.length > 512) {
      full.payloadSummary = full.payloadSummary.slice(0, 512);
    }
    if (this.isCoalescable(full)) return this.appendCoalesced(full);
    this.db.prepare(AuditStore.INSERT_SQL).run(this.insertParams(full, null));
    return full;
  }

  /**
   * 降噪判据（只有“流水”才折叠，安全事件永远逐条留痕）：
   *   1. action 在 AUDIT_COALESCED_ACTIONS 里（一类“只能证明读过”的动作）；
   *   2. 这一条是**成功**的。denied / expired / failed 的读尝试必须一行一条，
   *      因为它证明的是“有人试过而被拦”，而不是“读过”。
   */
  private isCoalescable(full: AuditEvent): boolean {
    if (!AUDIT_COALESCED_ACTIONS.has(full.action)) return false;
    const decision = full.decision;
    return decision === undefined || decision === 'allowed' || decision === 'approved' || decision === 'auto-approved';
  }

  /**
   * 聚合写入：同一 (本地日, 会话, action, 资源) 只占一行，重复发生只把 event_count +1、
   * ts 推到最新；first_ts / payloadSummary 保留首次那次。审计依然能回答“哪个会话、
   * 哪一天、读过哪个文件、几次、首末时间”。
   *
   * 代价：这些行不再是 append-only（会被 UPDATE）。只在上面两条判据都成立时发生，
   * 且被折叠的本来就是可重复的读流水。
   */
  private appendCoalesced(full: AuditEvent): AuditEvent {
    const key = auditCoalesceKey(full);
    const latest = this.db.prepare(
      'SELECT id, event_count, first_ts FROM audit WHERE coalesce_key = @key ORDER BY ts DESC LIMIT 1',
    ).get({ key }) as { id: string; event_count: number | null; first_ts: number | null } | undefined;
    if (latest) {
      this.db.prepare('UPDATE audit SET ts = @ts, event_count = event_count + 1 WHERE id = @id')
        .run({ ts: full.ts, id: latest.id });
      return {
        ...full,
        id: latest.id,
        eventCount: (latest.event_count ?? 1) + 1,
        ...(typeof latest.first_ts === 'number' ? { firstTs: latest.first_ts } : {}),
      };
    }
    this.db.prepare(AuditStore.INSERT_SQL).run(this.insertParams(full, key));
    return full;
  }

  private where(parts: { clauses: string[] }): string {
    return parts.clauses.length ? `WHERE ${parts.clauses.join(' AND ')}` : '';
  }

  /**
   * 把语义筛选翻成 SQL 谓词。这里唯一的“重活”是 SQL 自己：分页 / 筛选 / 事件类型 /
   * 结果 / 会话归属全部下推，不再把整表拉进 JS 再 filter。
   */
  private predicate(query: AuditQuery): { clauses: string[]; params: Record<string, unknown> } {
    const ctx = this.redactions();
    const clauses: string[] = [];
    const params: Record<string, unknown> = {};
    const equals = (column: string, raw: string | undefined, key: string): void => {
      if (raw === undefined) return;
      clauses.push(`${column} = @${key}`);
      params[key] = this.redact(raw, ctx);
    };
    equals('actor', query.actor, 'actor');
    equals('action', query.action, 'action');
    equals('resource', query.resource, 'resource');
    equals('session_id', query.sessionId, 'sessionId');
    equals('task_id', query.taskId, 'taskId');
    equals('action_id', query.actionId, 'actionId');
    equals('capability', query.capability, 'capability');
    if (query.eventType) {
      // 事件类型 = action 第一个点之前的前缀；没有点就是 action 本身。
      const type = this.redact(query.eventType, ctx);
      clauses.push('(action = @eventType OR substr(action, 1, length(@eventTypeDot)) = @eventTypeDot)');
      params.eventType = type;
      params.eventTypeDot = `${type}.`;
    }
    // 与审计页的“已执行 / 未执行”判定保持一致：只有 denied / expired 算未执行。
    if (query.result === 'not-executed') clauses.push("decision IN ('denied','expired')");
    else if (query.result === 'executed') clauses.push("(decision IS NULL OR decision NOT IN ('denied','expired'))");
    if (query.sessionIds) {
      if (query.sessionIds.length === 0) clauses.push('0 = 1');
      else {
        const keys = query.sessionIds.map((value, index) => {
          params[`sid${index}`] = this.redact(value, ctx);
          return `@sid${index}`;
        });
        clauses.push(`session_id IN (${keys.join(', ')})`);
      }
    }
    if (query.excludeSessionIds && query.excludeSessionIds.length > 0) {
      const keys = query.excludeSessionIds.map((value, index) => {
        params[`xsid${index}`] = this.redact(value, ctx);
        return `@xsid${index}`;
      });
      clauses.push(`(session_id IS NULL OR session_id NOT IN (${keys.join(', ')}))`);
    }
    return { clauses, params };
  }

  /** 旧契约：不带 limit 时返回**完整数组**（导出与旧调用方依赖它）。 */
  async query(filter: AuditQuery = {}): Promise<AuditEvent[]> {
    const ctx = this.redactions();
    const predicate = this.predicate(filter);
    const limit = filter.limit === undefined ? ''
      : ` LIMIT ${Math.min(Math.max(Math.trunc(filter.limit), 1), AUDIT_MAX_PAGE_SIZE)}`;
    const rows = this.db.prepare(
      `SELECT * FROM audit ${this.where(predicate)} ORDER BY ts DESC, id DESC${limit}`,
    ).all(predicate.params) as AuditRow[];
    return rows.map((row) => this.mapRow(row, ctx));
  }

  /**
   * 游标分页（(ts, id) 双键，倒序）。一页就是一次索引查找 + LIMIT，与表里有多少行无关：
   * 84.5k 行的库上实测 0.2 ms，改动前是每页 10~13 秒（每页都要把整表再读一遍）。
   */
  async queryPage(filter: AuditQuery & { limit: number }): Promise<AuditPageResult> {
    const ctx = this.redactions();
    const predicate = this.predicate(filter);
    const limit = Math.min(Math.max(Math.trunc(filter.limit), 1), AUDIT_MAX_PAGE_SIZE);
    const clauses = [...predicate.clauses];
    const params: Record<string, unknown> = { ...predicate.params };
    const cursor = decodeAuditCursorValue(filter.cursor);
    if (cursor) {
      clauses.push('(ts < @cursorTs OR (ts = @cursorTs AND id < @cursorId))');
      params.cursorTs = cursor.ts;
      params.cursorId = cursor.id;
    }
    // 多取一条只为判断 hasMore，不让渲染层去猜“还有没有下一页”。
    params.pageLimit = limit + 1;
    const rows = this.db.prepare(
      `SELECT * FROM audit ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
       ORDER BY ts DESC, id DESC LIMIT @pageLimit`,
    ).all(params) as AuditRow[];
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const events = page.map((row) => this.mapRow(row, ctx));
    const last = events[events.length - 1];
    return {
      rows: events,
      nextCursor: hasMore && last ? `${last.ts}:${last.id}` : null,
      hasMore,
    };
  }

  /** 当前筛选下的总条数（用于“已显示 X / Y 条”），走同一个 SQL 谓词。 */
  async count(filter: AuditQuery = {}): Promise<number> {
    const predicate = this.predicate(filter);
    const row = this.db.prepare(`SELECT count(*) AS c FROM audit ${this.where(predicate)}`)
      .get(predicate.params) as { c: number } | undefined;
    return row?.c ?? 0;
  }

  /**
   * 分面统计走 SQL 聚合，不在 JS 里遍历整表：一次 GROUP BY 出 (会话, action, decision)
   * 三元组（真机 84,510 行 → 962 组），再按 253 个会话 / 50 个 action 归并。
   * 分面按**完整数据集**统计（筛掉某一维时其它选项不会自己缩短），与改动前语义一致。
   */
  async facetCounts(options: { fresh?: boolean } = {}): Promise<AuditFacetCounts> {
    if (!options.fresh && this.facetCache && Date.now() - this.facetCache.at < AuditStore.FACET_TTL_MS) {
      return this.facetCache.counts;
    }
    const ctx = this.redactions();
    const rows = this.db.prepare(`SELECT session_id AS sessionId, action AS action, decision AS decision, count(*) AS count
      FROM audit GROUP BY session_id, action, decision`).all() as Array<{
        sessionId: string | null; action: string | null; decision: string | null; count: number }>;
    const actions = new Map<string | null, number>();
    const sessions = new Map<string | null, number>();
    let total = 0;
    let notExecuted = 0;
    for (const row of rows) {
      total += row.count;
      // 分面里的 action / sessionId 也要过读路径脱敏：它们会直接显示在下拉里。
      const action = row.action === null ? null : this.redact(row.action, ctx);
      const sessionId = row.sessionId === null ? null : this.redact(row.sessionId, ctx);
      actions.set(action, (actions.get(action) ?? 0) + row.count);
      sessions.set(sessionId, (sessions.get(sessionId) ?? 0) + row.count);
      if (row.decision === 'denied' || row.decision === 'expired') notExecuted += row.count;
    }
    const counts: AuditFacetCounts = {
      total,
      notExecuted,
      actions: [...actions].map(([action, count]) => ({ action, count })),
      sessions: [...sessions].map(([sessionId, count]) => ({ sessionId, count })),
    };
    this.facetCache = { at: Date.now(), counts };
    return counts;
  }
  private buildRegistrationPlan(texts: string[], options: { operation?: string } = {}): {
    skip: boolean;
    pending: PendingData | null;
    generation?: number;
    snapshot: RedactionSnapshot;
    expectedFingerprint: string;
    registration: RegisterResult;
    hadPendingBefore: boolean;
  } {
    const state = this.inspectPrivacyState();
    if (state.pendingUnknown) throw privacyPendingUnknownError();
    if (state.journalCorrupt) throw privacyJournalCorruptError();
    const values = [...new Set(texts.filter((text) => typeof text === 'string' && text.length > 0))];
    const registration = registerTexts(state.liveSnapshot, values);
    const effectiveChanged = registration.patternsChanged || registration.charactersChanged;
    const existingPending = state.pending;
    const migrationNeeded = state.needsMigration || (state.registryHasPatterns && !state.completionMarkerMatches);
    if (!effectiveChanged && !existingPending && !migrationNeeded && !this.memoryPending) {
      return {
        skip: true,
        pending: null,
        snapshot: state.liveSnapshot,
        expectedFingerprint: state.persistentFingerprint,
        registration,
        hadPendingBefore: false,
      };
    }
    const needNewGeneration = effectiveChanged || !existingPending;
    let pending: PendingData | null;
    let generation: number | undefined;
    const proposedSnapshot = registration.snapshot;
    if (needNewGeneration) {
      generation = Math.max(
        state.inspection.nextGeneration,
        (existingPending?.generation ?? 0) + 1,
        (state.inspection.state?.completedGeneration ?? 0) + 1,
        this.memoryCompletedGeneration + 1,
      );
      const operation = effectiveChanged ? (options.operation ?? 'secrets') : 'migration';
      const diskPatternKeys = new Set(state.persistentPatterns.map((pattern) => `${pattern.length}:${pattern.hash}`));
      const deltaPatterns = proposedSnapshot.patterns.filter((pattern) => !diskPatternKeys.has(`${pattern.length}:${pattern.hash}`));
      const deltaCharacters = [...proposedSnapshot.characters].filter((character) => !state.persistentCharacters.has(character));
      pending = withPendingGeneration(existingPending, generation, {
        operation,
        patterns: deltaPatterns,
        characters: deltaCharacters,
        physicalNewline: proposedSnapshot.physicalNewline,
        freezeCount: existingPending?.freezeCount ?? 0,
      });
      if (!this.inMemory) writePendingSequence(scrubPaths(this.scrubBasePath), pending, existingPending);
      this.memoryPending = pending;
    } else {
      pending = existingPending;
      generation = pending?.generation;
    }
    const allPatterns = sortPatterns([
      ...state.persistentPatterns,
      ...(pending?.pendingPatterns ?? []),
      ...proposedSnapshot.patterns,
    ]);
    const allCharacters = new Set<string>([
      ...state.persistentCharacters,
      ...(pending?.pendingCharacters ?? []),
      ...proposedSnapshot.characters,
    ]);
    const physicalNewline = pending?.pendingPhysicalNewline ?? proposedSnapshot.physicalNewline;
    const registryDiffers = registryFingerprintParts(
      this.registryPatterns, this.registryCharacters, false,
    ) !== registryFingerprintParts(allPatterns, allCharacters, false);
    if (registryDiffers) this.persistRegistry(allPatterns, allCharacters);
    const dbPatterns = this.db.prepare('SELECT hash, length FROM audit_redactions').all() as RedactionPattern[];
    const dbChars = new Set((this.db.prepare('SELECT hash FROM audit_redaction_characters').all() as Array<{ hash: string }>).map((row) => row.hash));
    const dbPatternKeys = new Set(dbPatterns.map((pattern) => `${pattern.length}:${pattern.hash}`));
    const missingPatterns = allPatterns.filter((pattern) => !dbPatternKeys.has(`${pattern.length}:${pattern.hash}`));
    const missingCharacters = [...allCharacters].filter((character) => !dbChars.has(character));
    if (missingPatterns.length || missingCharacters.length) {
      this.db.transaction(() => {
        const insert = this.db.prepare('INSERT OR IGNORE INTO audit_redactions(hash, length) VALUES (?, ?)');
        const insertCharacter = this.db.prepare('INSERT OR IGNORE INTO audit_redaction_characters(hash) VALUES (?)');
        for (const pattern of missingPatterns) insert.run(pattern.hash, pattern.length);
        for (const character of missingCharacters) insertCharacter.run(character);
      })();
    }
    const expectedFingerprint = registryFingerprintParts(allPatterns, allCharacters, false);
    const snapshot = snapshotFromParts(allPatterns, allCharacters, physicalNewline, { markerError: '无法生成安全的审计脱敏标记' });
    return {
      skip: false,
      pending: pending ?? null,
      ...(generation !== undefined ? { generation } : {}),
      snapshot,
      expectedFingerprint,
      registration,
      hadPendingBefore: Boolean(existingPending),
    };
  }

  private updateAuditColumnChunk(column: typeof TEXT_COLUMNS[number], rows: Array<{ __rid: number; id: string; value: string }>, snapshot: RedactionSnapshot, stats: { changed: number; chunks?: number }): void {
    const update = this.db.prepare(`UPDATE audit SET ${column} = ? WHERE id = ?`);
    this.db.transaction(() => {
      for (const row of rows) {
        const value = redactWithSnapshot(snapshot, row.value, snapshot.marker, '审计脱敏输出仍包含登记模式');
        if (value !== row.value) {
          update.run(value, row.id);
          stats.changed += 1;
        }
      }
    })();
    const ids = rows.map((row) => row.__rid);
    const placeholders = ids.map(() => '?').join(',');
    const verify = this.db.prepare(`SELECT rowid AS __rid, ${column} AS value FROM audit WHERE rowid IN (${placeholders})`).all(...ids) as Array<{ __rid: number; value: string | null }>;
    for (const row of verify) {
      if (typeof row.value === 'string' && findMatches(row.value, snapshot.patterns).length > 0) {
        throw new Error('审计脱敏输出校验失败');
      }
    }
  }

  private backfillAuditSync(snapshot: RedactionSnapshot): number {
    const stats = { changed: 0 };
    for (const column of TEXT_COLUMNS) {
      let lastRowId: number | null = null;
      for (;;) {
        const rows = (lastRowId === null
          ? this.db.prepare(`SELECT rowid AS __rid, id, ${column} AS value FROM audit WHERE ${column} IS NOT NULL ORDER BY rowid LIMIT 500`).all()
          : this.db.prepare(`SELECT rowid AS __rid, id, ${column} AS value FROM audit WHERE ${column} IS NOT NULL AND rowid > ? ORDER BY rowid LIMIT 500`).all(lastRowId)) as Array<{ __rid: number; id: string; value: string }>;
        if (!rows.length) break;
        this.updateAuditColumnChunk(column, rows, snapshot, stats);
        lastRowId = rows[rows.length - 1]!.__rid;
      }
    }
    return stats.changed;
  }

  private async backfillAuditCooperative(snapshot: RedactionSnapshot): Promise<number> {
    const stats: { changed: number; chunks: number } = { changed: 0, chunks: 0 };
    for (const column of TEXT_COLUMNS) {
      let lastRowId: number | null = null;
      for (;;) {
        const rows = (lastRowId === null
          ? this.db.prepare(`SELECT rowid AS __rid, id, ${column} AS value FROM audit WHERE ${column} IS NOT NULL ORDER BY rowid LIMIT 100`).all()
          : this.db.prepare(`SELECT rowid AS __rid, id, ${column} AS value FROM audit WHERE ${column} IS NOT NULL AND rowid > ? ORDER BY rowid LIMIT 100`).all(lastRowId)) as Array<{ __rid: number; id: string; value: string }>;
        if (!rows.length) break;
        this.updateAuditColumnChunk(column, rows, snapshot, stats);
        stats.chunks += 1;
        if (stats.chunks % 8 === 0) {
          try { this.db.pragma('wal_checkpoint(PASSIVE)'); } catch { /* checkpoint is best-effort in cooperative path */ }
        }
        lastRowId = rows[rows.length - 1]!.__rid;
        await yieldToMain();
      }
    }
    return stats.changed;
  }

  private checkpointAfterCooperative(): void {
    try { this.db.pragma('wal_checkpoint(PASSIVE)'); } catch { /* ignore checkpoint errors in cooperative path */ }
    try { this.db.pragma('wal_checkpoint(TRUNCATE)'); } catch { /* busy must not fail cooperative backfill */ }
  }

  private compactAfterBackfill(changed: number, forceVacuum = false): void {
    const freelist = Number(this.db.pragma('freelist_count', { simple: true }) ?? 0);
    if (changed > 0 || freelist > 0 || forceVacuum) {
      this.compact();
      return;
    }
    const checkpoint = this.db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>;
    if (checkpoint.some((result) => result.busy !== 0)) throw new Error('审计数据库 WAL 清理被占用');
  }

  private completePlanFinalize(plan: { generation?: number; expectedFingerprint: string; hadPendingBefore?: boolean }): boolean {
    if (plan.generation === undefined) return true;
    if (this.inMemory) {
      this.memoryCompletedGeneration = Math.max(this.memoryCompletedGeneration, plan.generation);
      this.memoryCompletedFingerprint = plan.expectedFingerprint;
      if (this.memoryPending && this.memoryPending.generation <= plan.generation) this.memoryPending = null;
      this.lastInspection = null;
      return true;
    }
    const finalized = finalizeScrubGeneration(
      this.scrubBasePath,
      plan.generation,
      plan.expectedFingerprint,
      () => this.persistentFingerprint() === plan.expectedFingerprint,
    );
    if (finalized) {
      if (this.memoryPending && this.memoryPending.generation <= plan.generation) this.memoryPending = null;
      this.lastInspection = null;
    }
    return finalized;
  }

  redactTexts(texts: string[], opts?: { sync?: boolean }): number {
    void opts;
    const plan = this.buildRegistrationPlan(texts);
    if (plan.skip) return 0;
    const changed = this.backfillAuditSync(plan.snapshot);
    this.compactAfterBackfill(changed, Boolean(plan.hadPendingBefore));
    const finalized = this.completePlanFinalize(plan);
    if (!finalized) {
      if (!this.hasPendingBackfill()) return changed;
      throw new Error('审计隐私回填期间出现新登记，请重试');
    }
    return changed;
  }

  async redactTextsCooperative(texts: string[]): Promise<number> {
    const plan = this.buildRegistrationPlan(texts);
    if (plan.skip) return 0;
    const total = await this.runCooperativePlan(plan);
    return total;
  }

  private async runCooperativePlan(plan: { skip: boolean; generation?: number; snapshot: RedactionSnapshot; expectedFingerprint: string; hadPendingBefore?: boolean }): Promise<number> {
    if (plan.skip) return 0;
    const changed = await this.backfillAuditCooperative(plan.snapshot);
    this.checkpointAfterCooperative();
    this.completePlanFinalize(plan);
    let total = changed;
    let guard = 0;
    while (this.hasPendingBackfill() && guard < 8) {
      guard += 1;
      const next = this.buildRegistrationPlan([]);
      if (next.skip) break;
      total += await this.backfillAuditCooperative(next.snapshot);
      this.checkpointAfterCooperative();
      this.completePlanFinalize(next);
    }
    return total;
  }

  registerAndBackfill(texts: string[]): { ok: boolean; pending?: string[]; failed?: string[] } {
    try {
      const plan = this.buildRegistrationPlan(texts);
      if (plan.skip) return { ok: true, pending: [], failed: [] };
      void this.startCooperativeBackfill(plan).catch((error) => {
        const wrapped = error instanceof Error ? error : new Error(String(error));
        this.reportWarningOnce(wrapped as Error & { code?: string });
      });
      return { ok: true, pending: ['audit'], failed: [] };
    } catch (error) {
      const wrapped = error instanceof Error ? error : new Error(String(error));
      this.reportWarningOnce(wrapped as Error & { code?: string });
      return { ok: false, failed: ['audit'] };
    }
  }

  private startCooperativeBackfill(plan: { skip: boolean; generation?: number; snapshot: RedactionSnapshot; expectedFingerprint: string; hadPendingBefore?: boolean }): Promise<number> {
    const task = async (): Promise<number> => this.runCooperativePlan(plan);
    if (this.pendingBackfillPromise) {
      const previous = this.pendingBackfillPromise.catch(() => 0);
      const chained = previous.then(() => task()).finally(() => {
        if (this.pendingBackfillPromise === chained) this.pendingBackfillPromise = null;
      });
      this.pendingBackfillPromise = chained;
      return chained;
    }
    const chained = task().finally(() => {
      if (this.pendingBackfillPromise === chained) this.pendingBackfillPromise = null;
    });
    this.pendingBackfillPromise = chained;
    return chained;
  }

  async flushPendingBackfill(): Promise<void> {
    let guard = 0;
    while ((this.pendingBackfillPromise || this.hasPendingBackfill()) && guard < 8) {
      guard += 1;
      if (this.pendingBackfillPromise) {
        await this.pendingBackfillPromise.catch(() => undefined);
        continue;
      }
      const plan = this.buildRegistrationPlan([]);
      if (plan.skip) break;
      await this.startCooperativeBackfill(plan).catch(() => undefined);
    }
  }

  hasBlockingPrivacyCorruption(): boolean {
    try {
      const state = this.inspectPrivacyState();
      return state.pendingUnknown || state.journalCorrupt;
    } catch {
      return true;
    }
  }

  hasPendingBackfill(): boolean {
    try {
      const state = this.inspectPrivacyState();
      return state.pendingUnknown
        || state.journalCorrupt
        || state.inspection.case === 'B'
        || state.inspection.pendingFilesExist
        || state.needsMigration
        || Boolean(this.memoryPending)
        || Boolean(this.pendingBackfillPromise);
    } catch {
      return true;
    }
  }

  recoverPendingScrub(opts: { confirmCorrupt?: boolean } = {}): Promise<void> {
    const state = this.inspectPrivacyState();
    if (state.pendingUnknown || state.journalCorrupt) {
      if (opts.confirmCorrupt !== true) {
        throw state.pendingUnknown ? privacyPendingUnknownError() : privacyJournalCorruptError();
      }
      this.recoverCorruptSync(state.inspection, state.liveSnapshot);
      return Promise.resolve();
    }
    if (!state.pending && !state.inspection.pendingFilesExist && !state.needsMigration) return Promise.resolve();
    const plan = this.buildRegistrationPlan([]);
    if (plan.skip) return Promise.resolve();
    return this.startCooperativeBackfill(plan).then(() => undefined);
  }

  private recoverCorruptSync(inspection: ScrubInspection, cleanSnapshot?: RedactionSnapshot): void {
    const persistentPatterns = this.loadPersistentPatterns();
    const persistentCharacters = this.loadPersistentCharacters();
    const knownSnapshot = cleanSnapshot ?? snapshotFromParts(persistentPatterns, persistentCharacters, false, { markerError: '无法生成安全的审计脱敏标记' });
    const mergedPatterns = sortPatterns([...persistentPatterns, ...knownSnapshot.patterns]);
    const mergedCharacters = new Set<string>([...persistentCharacters, ...knownSnapshot.characters]);
    const snapshot = snapshotFromParts(mergedPatterns, mergedCharacters, knownSnapshot.physicalNewline, {
      markerError: '无法生成安全的审计脱敏标记',
    });
    if (registryFingerprintParts(this.registryPatterns, this.registryCharacters, false)
      !== registryFingerprintParts(mergedPatterns, mergedCharacters, false)) {
      this.persistRegistry(mergedPatterns, mergedCharacters);
    }
    const dbPatterns = this.db.prepare('SELECT hash, length FROM audit_redactions').all() as RedactionPattern[];
    const dbPatternKeys = new Set(dbPatterns.map((pattern) => `${pattern.length}:${pattern.hash}`));
    const dbChars = new Set((this.db.prepare('SELECT hash FROM audit_redaction_characters').all() as Array<{ hash: string }>).map((row) => row.hash));
    const missingPatterns = mergedPatterns.filter((pattern) => !dbPatternKeys.has(`${pattern.length}:${pattern.hash}`));
    const missingCharacters = [...mergedCharacters].filter((character) => !dbChars.has(character));
    if (missingPatterns.length || missingCharacters.length) {
      this.db.transaction(() => {
        const insert = this.db.prepare('INSERT OR IGNORE INTO audit_redactions(hash, length) VALUES (?, ?)');
        const insertCharacter = this.db.prepare('INSERT OR IGNORE INTO audit_redaction_characters(hash) VALUES (?)');
        for (const pattern of missingPatterns) insert.run(pattern.hash, pattern.length);
        for (const character of missingCharacters) insertCharacter.run(character);
      })();
    }
    const mergedFingerprint = registryFingerprintParts(mergedPatterns, mergedCharacters, false);
    const changed = this.backfillAuditSync(snapshot);
    this.compactAfterBackfill(changed, true);
    const completedGeneration = Math.max(
      inspection.state?.completedGeneration ?? 0,
      inspection.marker?.generation ?? 0,
      ...inspection.residuals
        .filter((residual) => residual.parseableWithGeneration && residual.generation !== undefined)
        .map((residual) => residual.generation!),
      0,
    );
    const warnings = [
      '丢失 pending patterns（挂起脱敏模式登记）',
      '丢失 pending session 删除（待删除会话登记）',
    ];
    console.error(`[audit-private] ${warnings.join('；')}`);
    if (!this.inMemory) {
      writeScrubState(scrubPaths(this.scrubBasePath), {
        v: 2,
        completedGeneration,
        registryFingerprint: mergedFingerprint,
        completedAt: Date.now(),
        corruptRecovery: true,
      });
      quarantineResidualFiles(scrubPaths(this.scrubBasePath), inspection.residualFiles, {
        warnings: [
          { type: 'lost_pending_patterns', message: warnings[0]! },
          { type: 'lost_pending_sessions', message: warnings[1]! },
        ],
      });
    } else {
      this.memoryCompletedGeneration = Math.max(this.memoryCompletedGeneration, completedGeneration);
    }
    this.memoryPending = null;
    this.lastInspection = null;
  }

  /**
   * VACUUM 只在“登记新秘密后的回填”和显式维护里跑，永远不在审计页打开路径上：
   * 31 MB 的库上 VACUUM 是一两秒的整库重写，把它放进页面打开路径等于自己制造卡顿。
   */
  private compact(): void {
    this.db.pragma('secure_delete = ON');
    const checkpoint = this.db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>;
    if (checkpoint.some((result) => result.busy !== 0)) throw new Error('审计数据库 WAL 清理被占用');
    this.db.exec('VACUUM');
    const finalCheckpoint = this.db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>;
    if (finalCheckpoint.some((result) => result.busy !== 0)) throw new Error('审计数据库最终 WAL 清理被占用');
  }

  async exportJsonl(): Promise<string> {
    const state = this.inspectPrivacyState();
    if (state.pendingUnknown) throw privacyPendingUnknownError();
    if (state.journalCorrupt) throw privacyJournalCorruptError();
    if ((state.needsMigration || (state.registryHasPatterns && !state.completionMarkerMatches))
      && !state.pending) {
      const error = new Error('PRIVACY_MIGRATION_PENDING: 审计隐私迁移尚未完成，导出已阻断') as Error & { code?: string };
      error.code = 'PRIVACY_MIGRATION_PENDING';
      throw error;
    }
    const ctx = state.liveSnapshot;
    const rows = this.db.prepare('SELECT * FROM audit ORDER BY ts ASC').all() as AuditRow[];
    return rows.map((row) => JSON.stringify(this.mapRow(row, ctx))).join('\n');
  }

  /**
   * 保留策略：90 天 + 5 万行，谁先到算谁。超出部分是**搬家**不是删除——
   * 搬进 `audit-archive-YYYY-MM.db`（相同 schema），再从主库删行。
   *
   * 三条硬约束：
   *   1. 归档写盘失败就抛错，绝不静默删（宁可不缩，不能不完整）；
   *   2. 搬完写一条自身审计（audit.archived），用户/审计方能看见“搬走了多少”；
   *   3. 不在这里跑 VACUUM（见 compact() 的注释）。
   */
  async archive(options: {
    retentionDays?: number; maxRows?: number; archiveDir?: string; now?: number; archiveBatchSize?: number;
    yieldImpl?: () => Promise<void>;
  } = {}): Promise<AuditArchiveResult> {
    const archiveDir = options.archiveDir ?? join(dirname(this.dbPath), 'archive');
    // Module-level canonical-path single-writer lock (B8): concurrent archive writes to the same
    // archive directory serialize; a failed run leaves the main DB untouched and is retryable.
    return withArchiveDirLock(archiveDir, async () => {
      const savedAutocheckpoint = Number(this.db.pragma('wal_autocheckpoint', { simple: true }));
      this.db.pragma('wal_autocheckpoint = 0');
      const yieldNow = options.yieldImpl ?? yieldToMain;
      try {
      const privacyState = this.inspectPrivacyState();
      if (privacyState.pendingUnknown) throw privacyPendingUnknownError();
      if (privacyState.journalCorrupt) throw privacyJournalCorruptError();
      if (privacyState.inspection.case === 'B' || privacyState.needsMigration
        || privacyState.inspection.pendingFilesExist) {
        const error = new Error('审计隐私迁移或回填未完成，归档已阻断') as Error & { code?: string };
        error.code = 'PRIVACY_MIGRATION_PENDING';
        throw error;
      }
      const retentionDays = options.retentionDays ?? AUDIT_RETENTION_DAYS;
      const maxRows = options.maxRows ?? AUDIT_MAX_ROWS;
      const now = options.now ?? Date.now();
      const writeBatch = Math.max(1, Math.min(200, Math.trunc(options.archiveBatchSize ?? 200)));
      const scanBatch = Math.max(writeBatch, 500);
      const cutoffTs = now - retentionDays * 24 * 60 * 60 * 1000;
      const total = await this.count();
      const excess = Math.max(total - maxRows, 0);

      // Doomed rows live in a temp table (variable limit safe for tens of thousands of ids).
      // Populate in cursor-paged chunks so no single SELECT/INSERT blocks the event loop.
      this.db.exec('CREATE TEMP TABLE IF NOT EXISTS audit_doomed (id TEXT PRIMARY KEY)');
      this.db.exec('DELETE FROM audit_doomed');
      const insertDoomed = this.db.prepare('INSERT OR IGNORE INTO audit_doomed(id) VALUES (?)');
      let cursorTs = Number.MIN_SAFE_INTEGER;
      let cursorId = '';
      for (;;) {
        const rows = this.db.prepare(`SELECT id, ts FROM audit
          WHERE ts < @cutoff AND (ts > @cursorTs OR (ts = @cursorTs AND id > @cursorId))
          ORDER BY ts ASC, id ASC LIMIT @limit`).all({
          cutoff: cutoffTs, cursorTs, cursorId, limit: scanBatch,
        }) as Array<{ id: string; ts: number }>;
        if (!rows.length) break;
        for (const row of rows) insertDoomed.run(row.id);
        cursorTs = Number(rows[rows.length - 1]!.ts);
        cursorId = rows[rows.length - 1]!.id;
        await yieldNow();
      }
      if (excess > 0) {
        let scanned = 0;
        cursorTs = Number.MIN_SAFE_INTEGER;
        cursorId = '';
        while (scanned < excess) {
          const limit = Math.min(scanBatch, excess - scanned);
          const rows = this.db.prepare(`SELECT id, ts FROM audit
            WHERE (ts > @cursorTs OR (ts = @cursorTs AND id > @cursorId))
            ORDER BY ts ASC, id ASC LIMIT @limit`).all({ cursorTs, cursorId, limit }) as Array<{ id: string; ts: number }>;
          if (!rows.length) break;
          for (const row of rows) insertDoomed.run(row.id);
          cursorTs = Number(rows[rows.length - 1]!.ts);
          cursorId = rows[rows.length - 1]!.id;
          scanned += rows.length;
          await yieldNow();
        }
      }
      const doomed = this.db.prepare('SELECT count(*) AS c FROM audit_doomed').get() as { c: number };
      if (!doomed.c) {
        this.db.exec('DROP TABLE IF EXISTS audit_doomed');
        return { archived: 0, remaining: total, files: [], cutoffTs };
      }

      mkdirSync(archiveDir, { recursive: true });
      const archiveHandles = new Map<string, {
        db: Database.Database; file: string; upsert: { run: (params: Record<string, unknown>) => unknown }; ids: string[];
        written: number; checkpointed: number;
      }>();
      const ensureArchive = (month: string) => {
        let handle = archiveHandles.get(month);
        if (handle) return handle;
        const file = join(archiveDir, `audit-archive-${month}.db`);
        const archive = new Database(file);
        archive.pragma('busy_timeout = 5000');
        archive.pragma('secure_delete = ON');
        archive.pragma('journal_mode = WAL');
        archive.pragma('synchronous = NORMAL');
        archive.pragma('wal_autocheckpoint = 0');
        archive.exec(AUDIT_TABLE_SQL);
        ensureAuditV2Columns(archive); // old 19-column archive DBs get risk/scope before upsert
        archive.exec(AUDIT_INDEX_SQL);
        handle = { db: archive, file, upsert: archive.prepare(AuditStore.ARCHIVE_UPSERT_SQL), ids: [], written: 0, checkpointed: 0 };
        archiveHandles.set(month, handle);
        files.push(file);
        return handle;
      };
      const files: string[] = [];
      let archivedRows = 0;
      try {
        // Stream doomed rows ordered by (ts,id) in small chunks; write to per-month archive DBs.
        let lastTs = Number.MIN_SAFE_INTEGER;
        let lastId = '';
        for (;;) {
          const chunk = this.db.prepare(`SELECT a.* FROM audit a
            JOIN audit_doomed d ON d.id = a.id
            WHERE a.ts > @lastTs OR (a.ts = @lastTs AND a.id > @lastId)
            ORDER BY a.ts ASC, a.id ASC LIMIT @limit`).all({
            lastTs, lastId, limit: writeBatch,
          }) as AuditRow[];
          if (!chunk.length) break;
          const byMonth = new Map<string, AuditRow[]>();
          for (const row of chunk) {
            const month = dayBucket(row.ts).slice(0, 7);
            const bucket = byMonth.get(month) ?? [];
            bucket.push(row);
            byMonth.set(month, bucket);
          }
          for (const [month, bucket] of byMonth) {
            const handle = ensureArchive(month);
            handle.db.transaction(() => {
              for (const row of bucket) {
                handle.upsert.run({
                  id: row.id, ts: row.ts, actor: row.actor, action: row.action,
                  resource: row.resource, payloadSummary: row.payload_summary,
                  decision: row.decision, modelRoute: row.model_route, sessionId: row.session_id,
                  taskId: row.task_id, actionId: row.action_id, ruleId: row.rule_id,
                  capability: row.capability, payloadHash: row.payload_hash,
                  platform: row.platform, sandboxVersion: row.sandbox_version,
                  risk: row.risk ?? null, scope: row.scope ?? null,
                  eventCount: row.event_count ?? 1, firstTs: row.first_ts, coalesceKey: row.coalesce_key,
                });
                handle.ids.push(row.id);
                archivedRows += 1;
              }
            })();
            handle.written += bucket.length;
            if (handle.written - handle.checkpointed >= 4_000) {
              handle.db.pragma('wal_checkpoint(PASSIVE)');
              handle.checkpointed = handle.written;
              await yieldNow();
            }
          }
          lastTs = Number(chunk[chunk.length - 1]!.ts);
          lastId = chunk[chunk.length - 1]!.id;
          await yieldNow();
        }
        if (archivedRows !== doomed.c) {
          throw new Error('审计归档行数不一致，放弃归档');
        }
        // Verify every doomed id is present in its archive DB before touching the main DB.
        for (const [month, handle] of archiveHandles) {
          for (let i = 0; i < handle.ids.length; i += writeBatch) {
            const ids = handle.ids.slice(i, i + writeBatch);
            const placeholders = ids.map(() => '?').join(', ');
            const found = handle.db.prepare(`SELECT count(*) AS c FROM audit WHERE id IN (${placeholders})`)
              .get(...ids) as { c: number };
            if (found.c !== ids.length) {
              throw new Error(`审计归档校验失败：${month} 缺 ${ids.length - found.c} 行`);
            }
            await yieldNow();
          }
        }
      } finally {
        for (const handle of archiveHandles.values()) {
          try {
            // Durability gate before main delete: sync WAL under FULL and fold into the archive DB file.
            handle.db.pragma('synchronous = FULL');
            handle.db.pragma('wal_checkpoint(TRUNCATE)');
          } catch { /* keep close best-effort */ }
          try { handle.db.close(); } catch { /* ignore close error */ }
        }
      }
      // All archive files written, verified and checkpointed: delete main rows in bounded chunks.
      // Crash mid-delete is safe: remaining rows are re-uploaded idempotently by upsert on retry.
      const deleteBatch = 2_000;
      for (;;) {
        const ids = (this.db.prepare('SELECT id FROM audit_doomed LIMIT ?').all(deleteBatch) as Array<{ id: string }>)
          .map((row) => row.id);
        if (!ids.length) break;
        const placeholders = ids.map(() => '?').join(', ');
        this.runMaintenanceTransaction(() => {
          this.db.prepare(`DELETE FROM audit WHERE id IN (${placeholders})`).run(...ids);
          this.db.prepare(`DELETE FROM audit_doomed WHERE id IN (${placeholders})`).run(...ids);
        });
        await yieldNow();
      }
      this.db.exec('DROP TABLE IF EXISTS audit_doomed');
      this.facetCache = null;
      const remaining = await this.count();
      await this.append({
        actor: 'system',
        action: 'audit.archived',
        resource: 'audit.db',
        decision: 'allowed',
        payloadSummary: `审计归档：搬走 ${archivedRows} 行到 ${files.length} 个归档库（保留 ${retentionDays} 天 / ${maxRows} 行，剩余 ${remaining} 行）`,
      }).catch(() => undefined);
      return { archived: archivedRows, remaining, files, cutoffTs };
      } finally {
        this.db.pragma(`wal_autocheckpoint = ${savedAutocheckpoint}`);
      }
    });
  }

  /** Maintenance-only transaction: WAL NORMAL avoids per-commit fsync spikes; restores FULL before yielding. */
  private runMaintenanceTransaction<T>(fn: () => T): T {
    const original = Number(this.db.pragma('synchronous', { simple: true }));
    if (original === 2) {
      this.db.pragma('synchronous = NORMAL');
      try {
        return this.db.transaction(fn)();
      } finally {
        this.db.pragma('synchronous = FULL');
      }
    }
    return this.db.transaction(fn)();
  }

  private ensureCoalesceTables(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS audit_coalesce_progress (
        day TEXT PRIMARY KEY, state TEXT NOT NULL, snapshot_upper INTEGER, updated_at INTEGER);
      CREATE TABLE IF NOT EXISTS audit_coalesce_stage (
        day TEXT, dedupe_key TEXT, session_id TEXT, action TEXT, resource TEXT, actor TEXT,
        n INTEGER, first_ts INTEGER, last_ts INTEGER, payload_summary TEXT,
        PRIMARY KEY(day, dedupe_key));
      CREATE TABLE IF NOT EXISTS audit_coalesce_stage_source (
        day TEXT, source_id TEXT, PRIMARY KEY(day, source_id));
      CREATE TABLE IF NOT EXISTS audit_coalesce_aggregate_ids (
        id TEXT PRIMARY KEY, day TEXT, dedupe_key TEXT);
    `);
  }

  private upsertCoalesceAggregate(delta: {
    id: string; day: string; sessionId: string | null; action: string; resource: string | null;
    actor: string; n: number; firstTs: number; lastTs: number;
  }): void {
    const existing = this.db.prepare(`SELECT a.*, m.id AS __tracked
      FROM audit a LEFT JOIN audit_coalesce_aggregate_ids m ON m.id = a.id WHERE a.id = ?`)
      .get(delta.id) as (AuditRow & { __tracked?: string | null }) | undefined;
    const tracked = existing?.__tracked;
    if (existing && !tracked) {
      // External/manual row occupies the deterministic id: never overwrite; keep raw rows & fail migration.
      throw new Error(`审计聚合外部 id 冲突（未跟踪行占用）: ${delta.id}`);
    }
    if (!existing) {
      this.db.prepare(AuditStore.INSERT_SQL).run({
        id: delta.id, ts: delta.lastTs, actor: delta.actor, action: delta.action, resource: delta.resource,
        payloadSummary: `${delta.action} × ${delta.n}（${delta.day}，按会话与文件聚合）`,
        decision: 'allowed', modelRoute: null, sessionId: delta.sessionId,
        taskId: null, actionId: null, ruleId: null, capability: null, payloadHash: null,
        platform: null, sandboxVersion: null, risk: null, scope: null,
        eventCount: delta.n, firstTs: delta.firstTs,
        coalesceKey: `${delta.day}|${delta.sessionId ?? ''}|${delta.action}|${delta.resource ?? ''}`,
      });
      this.db.prepare('INSERT OR IGNORE INTO audit_coalesce_aggregate_ids(id, day, dedupe_key) VALUES (?, ?, ?)')
        .run(delta.id, delta.day, delta.id);
      return;
    }
    // Weighted merge (V3-B2/V4-B2): existing aggregate weight + incoming source weight.
    const newCount = (existing.event_count ?? 1) + delta.n;
    const firstTs = Math.min(existing.first_ts ?? existing.ts, delta.firstTs);
    const lastTs = Math.max(existing.ts, delta.lastTs);
    const actor = maxUtf8Actor(existing.actor, delta.actor);
    this.db.prepare(`UPDATE audit SET ts = @ts, actor = @actor, event_count = @eventCount,
        first_ts = @firstTs, payload_summary = @payloadSummary, coalesce_key = @coalesceKey WHERE id = @id`).run({
      id: delta.id,
      ts: lastTs,
      actor,
      eventCount: newCount,
      firstTs,
      payloadSummary: `${delta.action} × ${newCount}（${delta.day}，按会话与文件聚合）`,
      coalesceKey: `${delta.day}|${delta.sessionId ?? ''}|${delta.action}|${delta.resource ?? ''}`,
    });
  }

  private compactDayPrimary(day: string, actions: string[], placeholders: string): { weight: number; groups: number } {
    let weight = 0;
    let groups = 0;
    this.db.exec('CREATE TEMP TABLE IF NOT EXISTS audit_coalesce_current_sources (id TEXT PRIMARY KEY)');
    this.runMaintenanceTransaction(() => {
      const selected = this.db.prepare(`SELECT id FROM audit
        WHERE date(ts / 1000, 'unixepoch', 'localtime') = ?
          AND action IN (${placeholders})
          AND id NOT IN (SELECT id FROM audit_coalesce_aggregate_ids)`).all(day, ...actions) as Array<{ id: string }>;
      this.db.exec('DELETE FROM audit_coalesce_current_sources');
      const insertId = this.db.prepare('INSERT OR IGNORE INTO audit_coalesce_current_sources(id) VALUES (?)');
      for (const row of selected) insertId.run(row.id);
      const groupRows = this.db.prepare(`SELECT
          session_id AS sessionId, action AS action, resource AS resource,
          MAX(actor) AS actor, SUM(COALESCE(event_count, 1)) AS n,
          MIN(COALESCE(first_ts, ts)) AS firstTs, MAX(ts) AS lastTs
        FROM audit WHERE id IN (SELECT id FROM audit_coalesce_current_sources)
        GROUP BY session_id, action, resource`).all() as Array<{
        sessionId: string | null; action: string; resource: string | null;
        actor: string | null; n: number; firstTs: number; lastTs: number;
      }>;
      for (const group of groupRows) {
        const id = coalesceAggregateId(day, group.sessionId, group.action, group.resource);
        this.upsertCoalesceAggregate({
          id, day, sessionId: group.sessionId, action: group.action, resource: group.resource,
          actor: group.actor ?? '', n: Number(group.n), firstTs: Number(group.firstTs), lastTs: Number(group.lastTs),
        });
        weight += Number(group.n);
        groups += 1;
      }
      // Delete ONLY the exact raw row ids selected in this transaction (never action+day).
      this.db.prepare('DELETE FROM audit WHERE id IN (SELECT id FROM audit_coalesce_current_sources)').run();
      this.db.prepare(`INSERT OR REPLACE INTO audit_coalesce_progress(day, state, snapshot_upper, updated_at)
        VALUES (?, 'done', (SELECT COALESCE(MAX(rowid), 0) FROM audit), ?)`).run(day, Date.now());
    });
    this.db.exec('DROP TABLE IF EXISTS temp.audit_coalesce_current_sources');
    return { weight, groups };
  }

  private async compactDayFallback(
    day: string, actions: string[], placeholders: string, batchSize: number, yieldNow: () => Promise<void>,
  ): Promise<{ weight: number; groups: number }> {
    const progress = this.db.prepare('SELECT state FROM audit_coalesce_progress WHERE day = ?').get(day) as
      { state: string } | undefined;
    if (!progress || progress.state !== 'staged') {
      // Stage A start: always reset this day's staging snapshot (half-crash retry cannot mix snapshots).
      let snapshotUpper = 0;
      this.runMaintenanceTransaction(() => {
        this.db.prepare('DELETE FROM audit_coalesce_stage WHERE day = ?').run(day);
        this.db.prepare('DELETE FROM audit_coalesce_stage_source WHERE day = ?').run(day);
        const maxRow = this.db.prepare('SELECT COALESCE(MAX(rowid), 0) AS upper FROM audit').get() as { upper: number };
        snapshotUpper = Number(maxRow.upper);
        this.db.prepare(`INSERT OR REPLACE INTO audit_coalesce_progress(day, state, snapshot_upper, updated_at)
          VALUES (?, 'staging', ?, ?)`).run(day, snapshotUpper, Date.now());
      });
      let cursor = 0;
      const insertSourceStatement = this.db.prepare('INSERT OR IGNORE INTO audit_coalesce_stage_source(day, source_id) VALUES (?, ?)');
      const upsertStageStatement = this.db.prepare(`INSERT INTO audit_coalesce_stage
          (day, dedupe_key, session_id, action, resource, actor, n, first_ts, last_ts, payload_summary)
        VALUES (@day, @dedupeKey, @sessionId, @action, @resource, @actor, @n, @firstTs, @lastTs, NULL)
        ON CONFLICT(day, dedupe_key) DO UPDATE SET
          n = audit_coalesce_stage.n + excluded.n,
          first_ts = MIN(audit_coalesce_stage.first_ts, excluded.first_ts),
          last_ts = MAX(audit_coalesce_stage.last_ts, excluded.last_ts),
          actor = CASE
            WHEN audit_coalesce_stage.actor IS NULL THEN excluded.actor
            WHEN excluded.actor IS NULL THEN audit_coalesce_stage.actor
            WHEN excluded.actor > audit_coalesce_stage.actor THEN excluded.actor
            ELSE audit_coalesce_stage.actor END`);
      for (;;) {
        const rows = this.db.prepare(`SELECT rowid AS __rid, id, ts, actor, action, resource, session_id, event_count, first_ts
          FROM audit WHERE rowid > ? AND rowid <= ?
            AND date(ts / 1000, 'unixepoch', 'localtime') = ?
            AND action IN (${placeholders})
            AND id NOT IN (SELECT id FROM audit_coalesce_aggregate_ids)
          ORDER BY rowid LIMIT ?`).all(cursor, snapshotUpper, day, ...actions, batchSize) as Array<{
          __rid: number; id: string; ts: number; actor: string | null; action: string; resource: string | null;
          session_id: string | null; event_count: number | null; first_ts: number | null;
        }>;
        if (!rows.length) break;
        this.runMaintenanceTransaction(() => {
          for (const row of rows) {
            const inserted = insertSourceStatement.run(day, row.id);
            if (inserted.changes === 0) continue;
            const dedupeKey = coalesceAggregateId(day, row.session_id, row.action, row.resource);
            const deltaN = Number(row.event_count ?? 1);
            const deltaFirst = Math.min(Number(row.first_ts ?? row.ts), Number(row.ts));
            const deltaLast = Number(row.ts);
            const deltaActor = row.actor ?? '';
            upsertStageStatement.run({
              day, dedupeKey, sessionId: row.session_id, action: row.action, resource: row.resource,
              actor: deltaActor, n: deltaN, firstTs: deltaFirst, lastTs: deltaLast,
            });
          }
        });
        cursor = Number(rows[rows.length - 1]!.__rid);
        await yieldNow();
      }
      this.runMaintenanceTransaction(() => {
        this.db.prepare(`UPDATE audit_coalesce_progress SET state = 'staged', updated_at = ? WHERE day = ?`)
          .run(Date.now(), day);
      });
    }
    // Stage B: stream stage_source rows in small id chunks (JOIN live audit rows), re-weight
    // each group's delta from current audit rows, merge upsert, delete exact source ids in the
    // same transaction. Crashing mid-way only leaves the remaining stage_source rows.
    let weight = 0;
    const processedGroups = new Set<string>();
    let lastRid = -1;
    for (;;) {
      const batch = this.db.prepare(`SELECT ss.source_id AS sourceId, ss.rowid AS __rid,
          a.id AS auditId, a.ts AS ts, a.actor AS actor, a.event_count AS event_count,
          a.first_ts AS first_ts, a.session_id AS session_id, a.action AS action, a.resource AS resource
        FROM audit_coalesce_stage_source ss
        LEFT JOIN audit a ON a.id = ss.source_id AND a.id NOT IN (SELECT id FROM audit_coalesce_aggregate_ids)
        WHERE ss.rowid > ? AND +ss.day = ?
        ORDER BY ss.rowid LIMIT ?`).all(lastRid, day, batchSize) as Array<{
        sourceId: string; __rid: number; auditId: string | null; ts: number | null; actor: string | null;
        event_count: number | null; first_ts: number | null; session_id: string | null;
        action: string | null; resource: string | null;
      }>;
      if (!batch.length) break;
      lastRid = Number(batch[batch.length - 1]!.__rid);
      this.runMaintenanceTransaction(() => {
        const groups = new Map<string, {
          sessionId: string | null; action: string; resource: string | null;
          n: number; firstTs: number; lastTs: number; actor: string;
        }>();
        const rawIds: string[] = [];
        for (const row of batch) {
          if (!row.auditId || row.ts === null || row.action === null) continue;
          const key = `${row.session_id ?? ''}\u0000${row.action}\u0000${row.resource ?? ''}`;
          let group = groups.get(key);
          if (!group) {
            group = {
              sessionId: row.session_id, action: row.action, resource: row.resource,
              n: 0, firstTs: Number.POSITIVE_INFINITY, lastTs: Number.NEGATIVE_INFINITY, actor: '',
            };
            groups.set(key, group);
          }
          const deltaN = Number(row.event_count ?? 1);
          group.n += deltaN;
          const first = Number(row.first_ts ?? row.ts);
          if (first < group.firstTs) group.firstTs = first;
          if (Number(row.ts) > group.lastTs) group.lastTs = Number(row.ts);
          group.actor = rawIds.length === 0 ? (row.actor ?? '') : maxUtf8Actor(group.actor, row.actor ?? '');
          rawIds.push(row.auditId);
        }
        for (const group of groups.values()) {
          if (!Number.isFinite(group.firstTs) || !Number.isFinite(group.lastTs)) continue;
          const id = coalesceAggregateId(day, group.sessionId, group.action, group.resource);
          this.upsertCoalesceAggregate({
            id, day, sessionId: group.sessionId, action: group.action, resource: group.resource,
            actor: group.actor, n: group.n, firstTs: group.firstTs, lastTs: group.lastTs,
          });
          weight += group.n;
          processedGroups.add(id);
        }
        // Delete only the exact raw ids accounted for in this batch (never action+day).
        if (rawIds.length) {
          const placeholders = rawIds.map(() => '?').join(', ');
          this.db.prepare(`DELETE FROM audit WHERE id IN (${placeholders})
            AND id NOT IN (SELECT id FROM audit_coalesce_aggregate_ids)`).run(...rawIds);
        }
        const sourceIds = batch.map((row) => row.sourceId);
        const placeholders = sourceIds.map(() => '?').join(', ');
        this.db.prepare(`DELETE FROM audit_coalesce_stage_source WHERE day = ? AND source_id IN (${placeholders})`)
          .run(day, ...sourceIds);
      });
      await yieldNow();
    }
    this.runMaintenanceTransaction(() => {
      const remaining = this.db.prepare('SELECT count(*) AS c FROM audit_coalesce_stage_source WHERE day = ?')
        .get(day) as { c: number };
      if (remaining.c === 0) {
        this.db.prepare(`UPDATE audit_coalesce_progress SET state = 'done', updated_at = ? WHERE day = ?`)
          .run(Date.now(), day);
      }
    });
    return { weight, groups: processedGroups.size };
  }

  /**
   * 历史降噪（一次性、幂等，P1-4）：确定性聚合 id + progress 表 + 加权 delta。
   * - primary：按本地日单个短事务，SQL GROUP BY 计算 SUM(COALESCE(event_count,1)) /
   *   MIN(COALESCE(first_ts,ts)) / MAX(ts) / MAX(actor)，只删本事务选出的精确原始 id。
   * - fallback（T0 单日 >100ms 才启用）：Stage A 每日重置 staging 快照，Stage B 按
   *   stage_source 精确 source_id 分片重算 delta 并删除，事务内合并+删除幂等可重试。
   * 所有日完成后先写迁移标记再做 audit.coalesced 告知（沿用既有语义），最后清理
   * progress/stage/stage_source，保留 audit_coalesce_aggregate_ids 防二次聚合。
   */
  async compactReadHistory(opts: {
    fallback?: boolean; batchSize?: number; yieldImpl?: () => Promise<void>;
  } = {}): Promise<{ coalesced: number; groups: number } | null> {
    const migration = 'coalesce-read-history-v1';
    if (this.migrationApplied(migration)) return null;
    const savedAutocheckpoint = Number(this.db.pragma('wal_autocheckpoint', { simple: true }));
    this.db.pragma('wal_autocheckpoint = 0');
    const yieldNow = opts.yieldImpl ?? yieldToMain;
    try {
    this.ensureCoalesceTables();
    const actions = [...AUDIT_COALESCED_ACTIONS];
    const placeholders = actions.map(() => '?').join(', ');
    const explicitFallback = opts.fallback === true || process.env.SPARKII_AUDIT_COALESCE_FALLBACK === '1';
    const forcePrimary = opts.fallback === false;
    const autoFallbackRows = 4000;
    const batchSize = Math.max(1, Math.min(200, Math.trunc(opts.batchSize ?? 200)));
    // Chunked row-by-row scan avoids a single full-table date() GROUP BY sync block (>100ms on 50k rows).
    const dayCounts = new Map<string, number>();
    const aggregateIds = new Set((this.db.prepare('SELECT id FROM audit_coalesce_aggregate_ids').all() as Array<{ id: string }>).map((row) => row.id));
    const actionSet = new Set(actions);
    let scanCursor = 0;
    for (;;) {
      const rows = this.db.prepare('SELECT rowid AS __rid, id, ts, action FROM audit WHERE rowid > ? ORDER BY rowid LIMIT 2000')
        .all(scanCursor) as Array<{ __rid: number; id: string; ts: number; action: string }>;
      if (!rows.length) break;
      for (const row of rows) {
        if (!actionSet.has(row.action) || aggregateIds.has(row.id)) continue;
        const day = dayBucket(Number(row.ts));
        dayCounts.set(day, (dayCounts.get(day) ?? 0) + 1);
      }
      scanCursor = Number(rows[rows.length - 1]!.__rid);
      await yieldToMain();
    }
    const dayStats = [...dayCounts.entries()].sort(([left], [right]) => left.localeCompare(right))
      .map(([day, rawRows]) => ({ day, rawRows }));
    let totalWeight = 0;
    let totalGroups = 0;
    for (const { day, rawRows } of dayStats) {
      const progress = this.db.prepare('SELECT state FROM audit_coalesce_progress WHERE day = ?').get(day) as
        { state: string } | undefined;
      if (progress?.state === 'done') continue;
      const useFallback = explicitFallback || (!forcePrimary && Number(rawRows) > autoFallbackRows);
      const result = useFallback
        ? await this.compactDayFallback(day, actions, placeholders, batchSize, yieldNow)
        : this.compactDayPrimary(day, actions, placeholders);
      totalWeight += result.weight;
      totalGroups += result.groups;
      await yieldNow();
    }
    this.markMigration(migration);
    this.facetCache = null;
    if (totalWeight > 0) {
      await this.append({
        actor: 'system',
        action: 'audit.coalesced',
        resource: 'audit.db',
        decision: 'allowed',
        payloadSummary: `审计降噪：${totalWeight} 条高频读事件折成 ${totalGroups} 条聚合行（按会话/日/文件）`,
      }).catch(() => undefined);
    }
    // Cleanup is best-effort; aggregate_ids is retained permanently to prevent double aggregation.
    try {
      this.db.exec(`DROP TABLE IF EXISTS audit_coalesce_stage;
        DROP TABLE IF EXISTS audit_coalesce_stage_source;
        DROP TABLE IF EXISTS audit_coalesce_progress;`);
    } catch { /* best-effort cleanup after migration marker is durable */ }
    return totalWeight > 0 ? { coalesced: totalWeight, groups: totalGroups } : null;
    } finally {
      this.db.pragma(`wal_autocheckpoint = ${savedAutocheckpoint}`);
    }
  }
  close(): void { this.db.close(); }
}
