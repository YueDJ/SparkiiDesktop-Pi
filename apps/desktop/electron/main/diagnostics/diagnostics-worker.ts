// W5 diagnostics worker_threads entry (gate/export; persistent jobs with jobId cancel).
import { parentPort } from 'node:worker_threads';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildBundle, type BundleLogSegment } from './bundle-builder.js';
import { readAuditEventsWindow } from './audit-readonly.js';
import { readProblemsWindow } from './error-store-readonly.js';
import { readAuditPatternSet, readPrivacyV1Registry, unionSnapshots } from './registry-readonly.js';
import { DiagnosticsSourceError } from './source-errors.js';
import type { DiagnosticsExportRequest, DiagnosticsSnapshot } from '../../../shared/diagnostics/types.js';

const nodeRequire = createRequire(import.meta.url);

export interface WorkerExportPayload {
  bundleId: string;
  generatedAt: number;
  request: DiagnosticsExportRequest;
  window: { from: number; to: number; range: DiagnosticsExportRequest['range']; clamped: boolean };
  stagingDir: string;
  safePaths: {
    dataDir: string;
    piAgentDir: string;
    errorsDb: string;
    auditDb: string;
    logsDir: string;
    sessionsDir?: string;
  };
  sessionFiles?: Array<{ sessionId: string; filePath: string }>;
  diagnosticsSnapshot: DiagnosticsSnapshot;
  targetFingerprint?: string;
}

interface JobMessage {
  jobId: string;
  kind: 'gate' | 'export' | 'preview';
  payload?: unknown;
}

const cancelled = new Set<string>();
const requirePort = parentPort;
if (!requirePort) throw new Error('diagnostics-worker must run in a worker thread');

function logSegmentFiles(logsDir: string): Array<{ name: string; path: string }> {
  let entries: string[] = [];
  try { entries = readdirSync(logsDir); } catch { return []; }
  const historical: Array<{ seq: number; name: string; path: string }> = [];
  let active: { name: string; path: string } | null = null;
  for (const name of entries) {
    const file = join(logsDir, name);
    let info;
    try { info = lstatSync(file); } catch { continue; }
    if (!info.isFile()) continue;
    if (name === 'sparkii.log.jsonl') { active = { name, path: file }; continue; }
    const m = /^sparkii\.log\.(\d+)\.jsonl$/.exec(name) ?? /^sparkii\.log\.([1-4])$/.exec(name);
    if (m) historical.push({ seq: Number(m[1]), name, path: file });
  }
  historical.sort((a, b) => b.seq - a.seq); // old -> new (highest seq oldest; active newest)
  const out = historical.map((item) => ({ name: item.name, path: item.path }));
  if (active) out.push(active);
  return out;
}

function loadLogSegments(logsDir: string): BundleLogSegment[] {
  const segments: BundleLogSegment[] = [];
  for (const file of logSegmentFiles(logsDir)) {
    let text = '';
    try { text = readFileSync(file.path, 'utf8'); } catch { continue; }
    const lines = text.split(/\r\n|\n|\r/);
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    segments.push({ name: file.name, lines });
  }
  return segments;
}

function assertSafePathInside(root: string, target: string): void {
  const normalizedRoot = root.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const normalizedTarget = target.replace(/\\/g, '/').toLowerCase();
  if (!(normalizedTarget === normalizedRoot || normalizedTarget.startsWith(`${normalizedRoot}/`))) {
    throw new DiagnosticsSourceError('DIAG_INVALID_REQUEST');
  }
}

function loadRegistries(safePaths: WorkerExportPayload['safePaths']) {
  const logs = readPrivacyV1Registry(join(safePaths.logsDir, 'privacy-redactions.json'));
  const errors = readPrivacyV1Registry(`${safePaths.errorsDb}.privacy-redactions.json`);
  const sessionsDb = join(safePaths.dataDir, 'sessions.db');
  const sessions = readPrivacyV1Registry(`${sessionsDb}.privacy-redactions.json`);
  const memory = readPrivacyV1Registry(join(safePaths.dataDir, 'memory', 'privacy-redactions.json'));
  const audit = readAuditPatternSet(`${safePaths.auditDb}.privacy-redactions.json`, safePaths.auditDb);
  return unionSnapshots(logs, errors, sessions, memory, audit);
}

async function runGate(): Promise<Record<string, unknown>> {
  const Database = nodeRequire('better-sqlite3') as typeof import('better-sqlite3');
  const JSZip = nodeRequire('jszip') as typeof import('jszip');
  const dir = mkdtempSync(join(tmpdir(), 'sparkii-diag-gate-'));
  try {
    const dbPath = join(dir, 'gate.db');
    const db = new Database(dbPath);
    db.exec('CREATE TABLE probe (v INTEGER); INSERT INTO probe VALUES (1);');
    db.close();
    const readonly = new Database(dbPath, { readonly: true, fileMustExist: true });
    let dbOk = false;
    try {
      const row = readonly.prepare('SELECT 1 AS ok FROM probe').get() as { ok?: number } | undefined;
      dbOk = row?.ok === 1;
    } finally { readonly.close(); }
    const zip = new JSZip();
    zip.file('sessions/test.jsonl', JSON.stringify({ v: 1, ts: 1, role: 'user', sessionId: 'test', text: 'gate' }), { createFolders: false });
    const data = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', createFolders: false } as never);
    const zipBuffer = Buffer.isBuffer(data) ? data : Buffer.from(data as Uint8Array);
    const zipPath = join(dir, 'gate.zip');
    writeFileSync(zipPath, zipBuffer, { mode: 0o600 });
    const zipEntries = Object.keys(zip.files);
    const mtime = Date.now();
    return { dbOk, zipBytes: zipBuffer.length, zipEntries, mtime, node: process.version, workerPid: process.pid };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function runExport(jobId: string, payload: WorkerExportPayload): Promise<Record<string, unknown>> {
  const safe = payload.safePaths;
  for (const target of [safe.errorsDb, safe.auditDb]) {
    if (typeof target !== 'string' || !target) throw new DiagnosticsSourceError('DIAG_INVALID_REQUEST');
  }
  assertSafePathInside(safe.dataDir, safe.logsDir);
  if (!existsSync(payload.stagingDir)) throw new DiagnosticsSourceError('DIAG_INVALID_REQUEST');
  const registries = loadRegistries(safe);
  const logs = loadLogSegments(safe.logsDir);
  const logSegmentsCount = logs.length;
  const auditRows = readAuditEventsWindow(safe.auditDb, { from: payload.window.from, to: payload.window.to });
  const problems = readProblemsWindow(safe.errorsDb, { from: payload.window.from, to: payload.window.to });
  const sessions: Array<{ sessionId: string; filePath: string }> = [];
  if (payload.request.includeSessions === true) {
    const sessionsRoot = safe.sessionsDir ?? join(safe.piAgentDir, 'sessions');
    for (const spec of payload.sessionFiles ?? []) {
      assertSafePathInside(sessionsRoot, spec.filePath);
      sessions.push(spec);
    }
  }
  const built = await buildBundle({
    bundleId: payload.bundleId,
    generatedAt: payload.generatedAt,
    request: payload.request,
    window: payload.window,
    snapshot: payload.diagnosticsSnapshot,
    logSegments: logs,
    auditRows,
    problems,
    registrySnapshots: [registries],
    sessions: sessions.map((item) => ({ sessionId: item.sessionId, filePath: item.filePath })),
    knownPaths: {
      dataDir: safe.dataDir,
      piAgentDir: safe.piAgentDir,
      homeDir: process.env.USERPROFILE ?? process.env.HOME,
      workdirs: [],
    },
    logSegmentsCount,
    targetFingerprint: payload.targetFingerprint,
    degraded: [],
  });
  if (cancelled.has(jobId)) throw new DiagnosticsSourceError('DIAG_CANCELED');
  const zipPath = join(payload.stagingDir, 'bundle.zip');
  writeFileSync(zipPath, built.zip, { mode: 0o600 });
  return {
    zipPath,
    bytes: built.zip.length,
    sha256: createHash('sha256').update(built.zip).digest('hex'),
    manifestSha256: built.manifestSha256,
    files: built.files,
    manifest: built.manifest,
    counts: (built.manifest as { counts?: unknown }).counts ?? {},
    truncated: built.truncated,
    sourcesDegraded: built.sourcesDegraded,
  };
}

requirePort.on('message', async (raw: unknown) => {
  if (!raw || typeof raw !== 'object') return;
  const msg = raw as Partial<JobMessage> & { type?: string };
  if (msg.type === 'cancel' && typeof msg.jobId === 'string') {
    cancelled.add(msg.jobId);
    return;
  }
  if (typeof msg.jobId !== 'string' || !msg.kind) return;
  const jobId = msg.jobId;
  try {
    let result: Record<string, unknown>;
    if (msg.kind === 'gate') result = await runGate();
    else if (msg.kind === 'export') result = await runExport(jobId, msg.payload as WorkerExportPayload);
    else throw new DiagnosticsSourceError('DIAG_INVALID_REQUEST');
    if (cancelled.has(jobId)) {
      requirePort.postMessage({ jobId, ok: false, error: { code: 'DIAG_CANCELED', message: '已取消' } });
      return;
    }
    requirePort.postMessage({ jobId, ok: true, result });
  } catch (error) {
    const code = error instanceof DiagnosticsSourceError ? error.code : (error as { code?: string } | null)?.code === 'DIAG_CANCELED'
      ? 'DIAG_CANCELED' : 'DIAG_WORKER_FAILED';
    const message = code === 'DIAG_PRIVACY_VERIFY_FAILED'
      ? '隐私脱敏校验失败'
      : code === 'DIAG_SESSION_NOT_FOUND' ? '所选会话不存在或不可读取'
        : code === 'DIAG_INVALID_REQUEST' ? '请求参数无效'
          : code === 'DIAG_CANCELED' ? '已取消' : '诊断包生成失败';
    requirePort.postMessage({ jobId, ok: false, error: { code, message } });
  }
});
