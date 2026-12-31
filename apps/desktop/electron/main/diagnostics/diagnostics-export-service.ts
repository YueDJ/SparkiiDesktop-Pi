// W5/W6 diagnostics previewToken + export service (main process only; save dialog in main).
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  PREVIEW_PROBLEMS_MAX, PREVIEW_TOKEN_MAX, PREVIEW_TOKEN_TTL_MS, PROBLEM_CODE_RE, PROBLEM_WINDOW_MAX_MS,
  PROBLEM_WINDOW_PAD_MS, SESSION_FILES_MAX, SESSION_ID_RE, TRACE_ID_RE, isValidSessionId,
} from '../../../shared/diagnostics/schema.mjs';
import type {
  DiagnosticsExportRecord, DiagnosticsExportRequest, DiagnosticsExportResult, DiagnosticsPreview,
  DiagnosticsProblemSummary, DiagnosticsRange, DiagnosticsSessionOption, DiagnosticsSnapshot,
} from '../../../shared/diagnostics/types.js';
import { resolveProblemCodes } from '../problem-identity.js';
import { openReadonlyErrors, listFingerprintsReadOnly, readProblemsWindow } from './error-store-readonly.js';
import { readAuditEventsWindow } from './audit-readonly.js';
import {
  cleanupStagingDir, createDiagnosticsStaging, recoverPendingReplace, sweepStaleStaging, writeBundleZip,
} from './bundle-writer.js';
import { DiagnosticsWorkerClient } from './diagnostics-worker-client.js';
import { DiagnosticsSourceError, type DiagnosticsErrorCode } from './source-errors.js';
import { listDiagnosticsExports, writeExportAudit, type AuditAppendLike, type AuditQueryLike } from './export-history.js';

export interface DiagnosticsWorkerLike {
  runExport(payload: unknown): Promise<Record<string, unknown>>;
  dispose?(): Promise<void> | void;
}

export interface DiagnosticsExportServiceDeps {
  dataDir: string;
  logsDir?: string;
  errorsDbPath?: string;
  auditDbPath?: string;
  piAgentDir?: string;
  sessionsDbPath?: string;
  getSnapshot: () => Promise<DiagnosticsSnapshot>;
  listSessions?: () => Array<{ sessionId: string; updatedAt: number }>;
  resolveSessionFile?: (sessionId: string) => { filePath: string } | { error: { code: string; message: string } };
  showSaveDialog?: (defaultPath: string) => Promise<{ canceled: boolean; filePath?: string }>;
  worker?: DiagnosticsWorkerLike;
  audit?: AuditAppendLike & AuditQueryLike;
  now?: () => number;
  recovery?: () => Promise<void> | void;
  showInFolder?: (filePath: string) => void;
  recordErrorSafe?: (input: { message: string; source: string; component?: string; errorCode?: string; sessionId?: string }) => unknown;
  writeOnStep?: (step: string) => void | Promise<void>;
}

interface PreviewTokenRecord {
  token: string;
  requestHash: string;
  range: DiagnosticsRange;
  window: { from: number; to: number; range: DiagnosticsRange; clamped: boolean };
  issuedAt: number;
  expiresAt: number;
  state: 'unused' | 'in_flight' | 'used';
  problemFingerprint?: string;
  problemCodes?: string[];
}

const ALLOWED_REQUEST_KEYS = new Set(['range', 'problemCode', 'includeSessions', 'sessionIds', 'keepFileNames']);
const RANGE_MS: Record<Exclude<DiagnosticsRange, 'problem'>, number> = {
  '1h': 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
};

function stableRequestJson(request: DiagnosticsExportRequest): string {
  const ordered: Record<string, unknown> = { range: request.range };
  if (request.problemCode !== undefined) ordered.problemCode = request.problemCode;
  ordered.includeSessions = request.includeSessions === true;
  ordered.sessionIds = [...(request.sessionIds ?? [])].sort();
  ordered.keepFileNames = request.keepFileNames === true;
  return JSON.stringify(ordered);
}

function requestHashOf(request: DiagnosticsExportRequest): string {
  return createHash('sha256').update(stableRequestJson(request)).digest('hex');
}

export function normalizeDiagnosticsExportRequest(raw: unknown): DiagnosticsExportRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new DiagnosticsSourceError('DIAG_INVALID_REQUEST');
  const rec = raw as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (!ALLOWED_REQUEST_KEYS.has(key)) throw new DiagnosticsSourceError('DIAG_INVALID_REQUEST');
  }
  if (rec.range !== '1h' && rec.range !== '24h' && rec.range !== '7d' && rec.range !== 'problem') {
    throw new DiagnosticsSourceError('DIAG_INVALID_REQUEST');
  }
  const range = rec.range as DiagnosticsRange;
  let problemCode: string | undefined;
  if (range === 'problem') {
    if (typeof rec.problemCode !== 'string' || !PROBLEM_CODE_RE.test(rec.problemCode)) {
      throw new DiagnosticsSourceError('DIAG_INVALID_REQUEST');
    }
    problemCode = rec.problemCode;
  } else if (rec.problemCode !== undefined && rec.problemCode !== null) {
    throw new DiagnosticsSourceError('DIAG_INVALID_REQUEST');
  }
  if (rec.includeSessions !== undefined && typeof rec.includeSessions !== 'boolean') {
    throw new DiagnosticsSourceError('DIAG_INVALID_REQUEST');
  }
  const includeSessions = rec.includeSessions === true;
  if (rec.keepFileNames !== undefined && typeof rec.keepFileNames !== 'boolean') {
    throw new DiagnosticsSourceError('DIAG_INVALID_REQUEST');
  }
  const keepFileNames = rec.keepFileNames === true;
  if (keepFileNames && !includeSessions) throw new DiagnosticsSourceError('DIAG_INVALID_REQUEST');
  let sessionIds: string[] = [];
  if (rec.sessionIds !== undefined) {
    if (!Array.isArray(rec.sessionIds) || rec.sessionIds.some((id) => typeof id !== 'string' || !isValidSessionId(id))) {
      throw new DiagnosticsSourceError('DIAG_INVALID_REQUEST');
    }
    sessionIds = [...new Set(rec.sessionIds as string[])].sort();
  }
  if (includeSessions) {
    if (sessionIds.length === 0 || sessionIds.length > SESSION_FILES_MAX) throw new DiagnosticsSourceError('DIAG_INVALID_REQUEST');
  } else if (sessionIds.length > 0) {
    throw new DiagnosticsSourceError('DIAG_INVALID_REQUEST');
  }
  return {
    range,
    ...(problemCode ? { problemCode } : {}),
    includeSessions,
    ...(sessionIds.length ? { sessionIds } : {}),
    keepFileNames,
  };
}

function messageForCode(code: DiagnosticsErrorCode | string): string {
  switch (code) {
    case 'DIAG_INVALID_REQUEST': return '请求参数无效';
    case 'DIAG_UNKNOWN_PROBLEM': return '未找到唯一匹配的问题编号，请重新预览';
    case 'DIAG_BUSY': return '诊断包操作正在进行中，请稍候重试';
    case 'DIAG_CANCELED': return '已取消';
    case 'DIAG_PRIVACY_VERIFY_FAILED': return '隐私脱敏状态未就绪或校验失败，请稍后重试';
    case 'DIAG_ERROR_STORE_UNAVAILABLE': return '错误记录暂时不可读取，请稍后重试';
    case 'DIAG_SOURCE_UNAVAILABLE': return '部分本地数据源暂时不可读取，请稍后重试';
    case 'DIAG_SESSION_NOT_FOUND': return '所选会话不存在或不可读取';
    case 'DIAG_WORKER_FAILED': return '诊断包生成失败，请重试';
    case 'DIAG_DISK_FULL': return '磁盘空间不足';
    case 'DIAG_PERMISSION_DENIED': return '没有写入权限';
    case 'DIAG_WRITE_FAILED': return '写入诊断包失败，请重试';
    default: return '诊断包操作失败';
  }
}

function retryableCode(code: string): boolean {
  return code !== 'DIAG_INVALID_REQUEST' && code !== 'DIAG_UNKNOWN_PROBLEM' && code !== 'DIAG_PERMISSION_DENIED';
}

function validTrace(value: unknown): value is string {
  return typeof value === 'string' && TRACE_ID_RE.test(value);
}

export class DiagnosticsExportService {
  private readonly deps: DiagnosticsExportServiceDeps;
  private readonly dataDir: string;
  private readonly logsDir: string;
  private readonly errorsDbPath: string;
  private readonly auditDbPath: string;
  private readonly piAgentDir: string;
  private readonly tokens = new Map<string, PreviewTokenRecord>();
  private readonly recentBundles = new Map<string, string>();
  private readonly knownSaveDirs = new Set<string>();
  private exportInFlight = false;
  private worker: DiagnosticsWorkerLike | null;
  private readonly ownsWorker: boolean;
  private disposed = false;

  constructor(deps: DiagnosticsExportServiceDeps) {
    this.deps = deps;
    this.dataDir = deps.dataDir;
    this.logsDir = deps.logsDir ?? join(deps.dataDir, 'logs');
    this.errorsDbPath = deps.errorsDbPath ?? join(deps.dataDir, 'errors.db');
    this.auditDbPath = deps.auditDbPath ?? join(deps.dataDir, 'audit.db');
    this.piAgentDir = deps.piAgentDir ?? join(deps.dataDir, 'pi-agent');
    if (deps.worker) {
      this.worker = deps.worker;
      this.ownsWorker = false;
    } else {
      this.worker = new DiagnosticsWorkerClient();
      this.ownsWorker = true;
    }
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private pruneTokens(nowMs: number): void {
    for (const [key, record] of this.tokens) {
      if (record.expiresAt <= nowMs || record.state === 'used') {
        if (record.state !== 'in_flight') this.tokens.delete(key);
      }
    }
    while (this.tokens.size > PREVIEW_TOKEN_MAX) {
      const first = this.tokens.keys().next();
      if (first.done) break;
      const rec = this.tokens.get(first.value);
      if (rec?.state === 'in_flight') break;
      this.tokens.delete(first.value);
    }
  }

  private resolveProblemTarget(problemCode: string): { fingerprint: string; firstSeen: number; lastSeen: number } {
    const allFps = listFingerprintsReadOnly(this.errorsDbPath);
    const codes = resolveProblemCodes(allFps);
    const matches = [...codes.entries()].filter(([, code]) => code === problemCode).map(([fp]) => fp);
    if (matches.length === 0) throw new DiagnosticsSourceError('DIAG_UNKNOWN_PROBLEM');
    if (matches.length > 1) throw new DiagnosticsSourceError('DIAG_UNKNOWN_PROBLEM');
    const fingerprint = matches[0]!;
    let handle;
    try {
      handle = openReadonlyErrors(this.errorsDbPath);
      const row = handle.db.prepare('SELECT first_seen, last_seen FROM error_events WHERE fingerprint = ? LIMIT 1')
        .get(fingerprint) as { first_seen?: unknown; last_seen?: unknown } | undefined;
      if (!row) throw new DiagnosticsSourceError('DIAG_UNKNOWN_PROBLEM');
      const firstSeen = Number(row.first_seen ?? 0) || 0;
      const lastSeen = Number(row.last_seen ?? firstSeen) || firstSeen;
      return { fingerprint, firstSeen, lastSeen };
    } catch (error) {
      if (error instanceof DiagnosticsSourceError) throw error;
      throw new DiagnosticsSourceError('DIAG_ERROR_STORE_UNAVAILABLE');
    } finally {
      try { handle?.close(); } catch { /* ignore */ }
    }
  }

  private computeWindow(request: DiagnosticsExportRequest, nowMs: number): {
    window: { from: number; to: number; range: DiagnosticsRange; clamped: boolean };
    problemFingerprint?: string;
  } {
    if (request.range === 'problem') {
      const target = this.resolveProblemTarget(request.problemCode!);
      let from = Math.max(0, target.firstSeen - PROBLEM_WINDOW_PAD_MS);
      let to = target.lastSeen + PROBLEM_WINDOW_PAD_MS;
      if (to > nowMs) to = nowMs;
      if (to < from) to = from;
      let clamped = false;
      if (to - from > PROBLEM_WINDOW_MAX_MS) {
        from = to - PROBLEM_WINDOW_MAX_MS;
        clamped = true;
      }
      return {
        window: { from, to, range: 'problem', clamped },
        problemFingerprint: target.fingerprint,
      };
    }
    const to = Math.floor(nowMs / 1000) * 1000;
    const from = to - RANGE_MS[request.range];
    return { window: { from, to, range: request.range, clamped: false } };
  }

  private logSegmentsForPreview(): Array<{ name: string; path: string; size: number }> {
    let entries: string[] = [];
    try { entries = readdirSync(this.logsDir); } catch { return []; }
    const out: Array<{ name: string; path: string; size: number }> = [];
    for (const name of entries) {
      if (!/^sparkii\.log(?:\.\d+)?(?:\.jsonl)?$/.test(name)) continue;
      const full = join(this.logsDir, name);
      try {
        const info = statSync(full);
        if (info.isFile()) out.push({ name, path: full, size: info.size });
      } catch { /* ignore */ }
    }
    return out;
  }

  private estimateEvents(window: { from: number; to: number }): { count: number; logSegments: number } {
    const segments = this.logSegmentsForPreview();
    let count = 0;
    for (const segment of segments) {
      let text = '';
      try { text = readFileSync(segment.path, 'utf8'); } catch { continue; }
      for (const line of text.split(/\r\n|\n|\r/)) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line) as { ts?: unknown };
          if (typeof rec.ts === 'number' && rec.ts >= window.from && rec.ts <= window.to) count += 1;
        } catch { /* malformed lines are not counted in preview */ }
      }
    }
    try {
      count += readAuditEventsWindow(this.auditDbPath, { from: window.from, to: window.to }).length;
    } catch (error) {
      if (error instanceof DiagnosticsSourceError) throw error;
      throw new DiagnosticsSourceError('DIAG_SOURCE_UNAVAILABLE');
    }
    return { count, logSegments: segments.length };
  }

  private resolveSessions(request: DiagnosticsExportRequest): {
    metadata: DiagnosticsSessionOption[];
    files: Array<{ sessionId: string; filePath: string }>;
    blocking?: { code: string; message: string };
  } {
    const sessionIds = request.sessionIds ?? [];
    if (!request.includeSessions || sessionIds.length === 0) return { metadata: [], files: [] };
    const known = new Map((this.deps.listSessions?.() ?? []).map((item) => [item.sessionId, item.updatedAt]));
    const metadata: DiagnosticsSessionOption[] = [];
    const files: Array<{ sessionId: string; filePath: string }> = [];
    for (const sessionId of sessionIds) {
      if (!SESSION_ID_RE.test(sessionId)) return { metadata, files, blocking: { code: 'DIAG_SESSION_NOT_FOUND', message: messageForCode('DIAG_SESSION_NOT_FOUND') } };
      const resolved = this.deps.resolveSessionFile?.(sessionId);
      if (!resolved || 'error' in resolved || !resolved.filePath) {
        return { metadata, files, blocking: { code: 'DIAG_SESSION_NOT_FOUND', message: messageForCode('DIAG_SESSION_NOT_FOUND') } };
      }
      files.push({ sessionId, filePath: resolved.filePath });
      metadata.push({ sessionId, updatedAt: typeof known.get(sessionId) === 'number' ? known.get(sessionId)! : 0 });
    }
    return { metadata, files };
  }

  async preview(rawRequest: unknown): Promise<DiagnosticsPreview> {
    const request = normalizeDiagnosticsExportRequest(rawRequest);
    const snapshot = await this.deps.getSnapshot();
    if (snapshot.health.privacyRecoveryFailed) throw new DiagnosticsSourceError('DIAG_PRIVACY_VERIFY_FAILED');
    const nowMs = this.now();
    const { window, problemFingerprint } = this.computeWindow(request, nowMs);
    const problemsWindow = readProblemsWindow(this.errorsDbPath, { from: window.from, to: window.to });
    let rows = problemsWindow.rows;
    let totalGroups = problemsWindow.totalGroups;
    let totalOccurrences = problemsWindow.totalOccurrences;
    if (request.range === 'problem' && problemFingerprint) {
      rows = rows.filter((row) => row.fingerprint === problemFingerprint);
      totalGroups = rows.length;
      totalOccurrences = rows.reduce((sum, row) => sum + row.occurrences, 0);
    }
    const problems: DiagnosticsProblemSummary[] = rows.slice(0, PREVIEW_PROBLEMS_MAX).map((row) => ({
      problemCode: row.problemCode,
      fingerprint: row.fingerprint,
      component: row.component,
      errorCode: row.errorCode,
      occurrences: row.occurrences,
      occurrenceBasis: 'error-store-30d',
      firstSeen: row.firstSeen,
      lastSeen: row.lastSeen,
      traceIds: validTrace(row.lastTraceId) ? [row.lastTraceId] : [],
    }));
    const problemsOmitted = Math.max(0, totalGroups - problems.length);
    const eventEstimate = this.estimateEvents(window);
    const sessions = this.resolveSessions(request);
    const warnings: string[] = [];
    const blocking = sessions.blocking;
    const counts = {
      events: eventEstimate.count,
      problems: totalGroups,
      sessions: sessions.files.length,
      logSegments: eventEstimate.logSegments,
      estimatedBytes: Math.max(1024, eventEstimate.count * 120 + Math.min(rows.length, 5000) * 300 + sessions.files.length * 512),
    };
    const containsSensitive = request.includeSessions === true;
    let previewToken = '';
    if (!blocking) {
      this.pruneTokens(nowMs);
      const token = randomBytes(16).toString('hex');
      const record: PreviewTokenRecord = {
        token,
        requestHash: requestHashOf(request),
        range: request.range,
        window,
        issuedAt: nowMs,
        expiresAt: nowMs + PREVIEW_TOKEN_TTL_MS,
        state: 'unused',
        ...(problemFingerprint ? { problemFingerprint } : {}),
        ...(request.range === 'problem' && request.problemCode ? { problemCodes: [request.problemCode] } : {}),
      };
      this.tokens.set(token, record);
      previewToken = token;
      void totalOccurrences;
    }
    return {
      previewToken,
      window,
      counts,
      problems,
      problemsOmitted,
      sessions: sessions.metadata,
      warnings,
      ...(blocking ? { blocking } : {}),
      containsSensitive,
      requestEcho: request,
    };
  }

  private validateToken(request: DiagnosticsExportRequest, tokenValue: unknown, nowMs: number): PreviewTokenRecord {
    if (typeof tokenValue !== 'string' || !tokenValue) throw new DiagnosticsSourceError('DIAG_INVALID_REQUEST');
    const record = this.tokens.get(tokenValue);
    if (!record) throw new DiagnosticsSourceError('DIAG_INVALID_REQUEST');
    if (record.expiresAt <= nowMs) {
      this.tokens.delete(tokenValue);
      throw new DiagnosticsSourceError('DIAG_INVALID_REQUEST');
    }
    if (record.state === 'in_flight' || record.state === 'used') throw new DiagnosticsSourceError('DIAG_BUSY');
    if (record.range !== request.range || record.requestHash !== requestHashOf(request)) {
      throw new DiagnosticsSourceError('DIAG_INVALID_REQUEST');
    }
    if (request.range === 'problem') {
      if (!record.problemFingerprint) throw new DiagnosticsSourceError('DIAG_UNKNOWN_PROBLEM');
      const current = this.resolveProblemTarget(request.problemCode!);
      if (current.fingerprint !== record.problemFingerprint) throw new DiagnosticsSourceError('DIAG_UNKNOWN_PROBLEM');
    }
    return record;
  }

  async export(input: unknown, maybeToken?: unknown): Promise<DiagnosticsExportResult> {
    if (this.disposed) return { ok: false, error: { code: 'DIAG_WORKER_FAILED', message: messageForCode('DIAG_WORKER_FAILED'), retryable: true } };
    if (this.exportInFlight) {
      return { ok: false, error: { code: 'DIAG_BUSY', message: messageForCode('DIAG_BUSY'), retryable: true } };
    }
    this.exportInFlight = true;
    let tokenRecord: PreviewTokenRecord | null = null;
    let request: DiagnosticsExportRequest | null = null;
    let tokenValue = typeof maybeToken === 'string' ? maybeToken : '';
    let stagingDir = '';
    let auditInfo = {
      bundleId: 'unknown', from: 0, to: 0, range: 'unknown', includeSessions: false, keepFileNames: false,
      fileCount: 0, bytes: 0, problemCount: 0, problemCodes: [] as string[],
    };
    try {
      if (input && typeof input === 'object' && !Array.isArray(input) && ('request' in input || 'previewToken' in input) && maybeToken === undefined) {
        const wrapper = input as { request?: unknown; previewToken?: unknown };
        request = normalizeDiagnosticsExportRequest(wrapper.request);
        tokenValue = typeof wrapper.previewToken === 'string' ? wrapper.previewToken : '';
      } else {
        request = normalizeDiagnosticsExportRequest(input);
      }
      const nowMs = this.now();
      const snapshot = await this.deps.getSnapshot();
      if (snapshot.health.privacyRecoveryFailed) throw new DiagnosticsSourceError('DIAG_PRIVACY_VERIFY_FAILED');
      tokenRecord = this.validateToken(request, tokenValue, nowMs);
      const sessions = this.resolveSessions(request);
      if (sessions.blocking) throw new DiagnosticsSourceError('DIAG_SESSION_NOT_FOUND');
      tokenRecord.state = 'in_flight';
      try { await this.deps.recovery?.(); } catch { /* snapshot gate above remains authoritative */ }
      recoverPendingReplace(this.dataDir, { backupDirs: [...this.knownSaveDirs] });
      sweepStaleStaging(this.dataDir);

      const bundleId = randomBytes(16).toString('hex');
      const rangeLabel = request.range;
      const defaultName = `Sparkii-diagnostics-${rangeLabel}-${bundleId.slice(0, 8)}.zip`;
      const savePath = this.deps.showSaveDialog ? await this.deps.showSaveDialog(defaultName) : { canceled: true };
      auditInfo = {
        bundleId, from: tokenRecord.window.from, to: tokenRecord.window.to, range: tokenRecord.window.range,
        includeSessions: request.includeSessions === true, keepFileNames: request.keepFileNames === true,
        fileCount: 0, bytes: 0, problemCount: 0, problemCodes: [],
      };
      if (savePath.canceled || !savePath.filePath) {
        tokenRecord.state = 'unused';
        await writeExportAudit(this.deps.audit, 'canceled', { ...auditInfo, errorCode: 'DIAG_CANCELED' });
        return { ok: false, canceled: true, bundleId, error: { code: 'DIAG_CANCELED', message: messageForCode('DIAG_CANCELED'), retryable: true } };
      }

      this.knownSaveDirs.add(dirname(savePath.filePath));
      recoverPendingReplace(this.dataDir, { backupDirs: [dirname(savePath.filePath)] });
      const staging = createDiagnosticsStaging(this.dataDir);
      stagingDir = staging.dir;
      const result = await this.worker!.runExport({
        bundleId,
        generatedAt: nowMs,
        request,
        window: tokenRecord.window,
        stagingDir,
        safePaths: {
          dataDir: this.dataDir,
          piAgentDir: this.piAgentDir,
          errorsDb: this.errorsDbPath,
          auditDb: this.auditDbPath,
          logsDir: this.logsDir,
          sessionsDir: join(this.piAgentDir, 'sessions'),
        },
        sessionFiles: sessions.files,
        diagnosticsSnapshot: snapshot,
        ...(tokenRecord.problemFingerprint ? { targetFingerprint: tokenRecord.problemFingerprint } : {}),
      });
      const zipPath = typeof result.zipPath === 'string' ? result.zipPath : '';
      const bytes = typeof result.bytes === 'number' ? result.bytes : -1;
      const sha256 = typeof result.sha256 === 'string' ? result.sha256 : '';
      const manifestSha256 = typeof result.manifestSha256 === 'string' ? result.manifestSha256 : '';
      if (!zipPath || !existsSync(zipPath) || bytes < 0 || !/^[0-9a-f]{64}$/.test(sha256)) {
        throw new DiagnosticsSourceError('DIAG_WORKER_FAILED');
      }
      const written = await writeBundleZip(zipPath, savePath.filePath, {
        dataDir: this.dataDir,
        bundleId,
        expectedBytes: bytes,
        expectedSha256: sha256,
        onStep: this.deps.writeOnStep,
      });
      cleanupStagingDir(stagingDir);
      stagingDir = '';
      tokenRecord.state = 'used';
      this.recentBundles.set(bundleId, savePath.filePath);
      this.knownSaveDirs.add(dirname(savePath.filePath));
      while (this.recentBundles.size > 64) {
        const first = this.recentBundles.keys().next();
        if (first.done) break;
        this.recentBundles.delete(first.value);
      }
      const manifest = result.manifest && typeof result.manifest === 'object' ? result.manifest as Record<string, unknown> : {};
      const manifestProblems = Array.isArray(manifest.problems) ? manifest.problems as Array<{ problemCode?: unknown }> : [];
      const manifestCounts = manifest.counts && typeof manifest.counts === 'object' ? manifest.counts as { problems?: unknown } : {};
      auditInfo = {
        ...auditInfo,
        fileCount: Array.isArray(result.files) ? result.files.length + 1 : 1,
        bytes: written.bytes,
        problemCount: typeof manifestCounts.problems === 'number' ? manifestCounts.problems : manifestProblems.length,
        problemCodes: manifestProblems.map((p) => p.problemCode).filter((c): c is string => typeof c === 'string'),
      };
      await writeExportAudit(this.deps.audit, 'exported', auditInfo);
      return {
        ok: true,
        bundleId,
        filePath: savePath.filePath,
        bytes: written.bytes,
        manifestSha256: manifestSha256 || undefined,
      };
    } catch (error) {
      const code = error instanceof DiagnosticsSourceError ? error.code : 'DIAG_WORKER_FAILED';
      if (tokenRecord && tokenRecord.state === 'in_flight') tokenRecord.state = 'unused';
      if (stagingDir) cleanupStagingDir(stagingDir);
      if (request) {
        await writeExportAudit(this.deps.audit, 'failed', { ...auditInfo, errorCode: code });
      }
      let failureProblemCode: string | undefined;
      try {
        const recorded = this.deps.recordErrorSafe?.({
          message: `诊断包导出失败（${code}）`,
          source: 'main',
          component: 'main',
          errorCode: 'DIAGNOSTICS_EXPORT_FAILED',
        }) as { problemCode?: unknown; record?: { problemCode?: unknown } } | undefined;
        const candidate = recorded?.problemCode ?? recorded?.record?.problemCode;
        if (typeof candidate === 'string' && PROBLEM_CODE_RE.test(candidate)) failureProblemCode = candidate;
      } catch { /* best effort */ }
      return {
        ok: false,
        error: {
          code,
          message: messageForCode(code),
          retryable: retryableCode(code),
          ...(failureProblemCode ? { problemCode: failureProblemCode } : {}),
        },
      };
    } finally {
      this.exportInFlight = false;
    }
  }

  listSessions(): DiagnosticsSessionOption[] {
    const raw = this.deps.listSessions?.() ?? [];
    return raw
      .filter((item) => isValidSessionId(item.sessionId) && Number.isFinite(item.updatedAt))
      .map((item) => ({ sessionId: item.sessionId, updatedAt: item.updatedAt }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  knownSaveDirsSnapshot(): string[] {
    return [...this.knownSaveDirs];
  }

  async listExports(limit = 5): Promise<DiagnosticsExportRecord[]> {
    return listDiagnosticsExports(this.deps.audit, limit);
  }

  showDiagnosticsInFolder(bundleId: unknown): { ok: true } | { ok: false; error: { code: string; message: string } } {
    if (typeof bundleId !== 'string' || !bundleId) {
      return { ok: false, error: { code: 'DIAG_INVALID_REQUEST', message: messageForCode('DIAG_INVALID_REQUEST') } };
    }
    const filePath = this.recentBundles.get(bundleId);
    if (!filePath) return { ok: false, error: { code: 'DIAG_INVALID_REQUEST', message: '未找到本次导出的诊断包' } };
    try { this.deps.showInFolder?.(filePath); } catch { /* best effort */ }
    return { ok: true };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.ownsWorker && this.worker && typeof this.worker.dispose === 'function') {
      try { await this.worker.dispose(); } catch { /* ignore */ }
    }
  }
}
