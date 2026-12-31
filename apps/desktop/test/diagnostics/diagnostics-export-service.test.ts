// @vitest-environment node
import Database from 'better-sqlite3';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveProblemCodes } from '../../electron/main/problem-identity.js';
import {
  DiagnosticsExportService, normalizeDiagnosticsExportRequest, type DiagnosticsWorkerLike,
} from '../../electron/main/diagnostics/diagnostics-export-service.js';
import { DiagnosticsSourceError } from '../../electron/main/diagnostics/source-errors.js';
import { encodeExportAuditSummary, listDiagnosticsExports } from '../../electron/main/diagnostics/export-history.js';
import type { DiagnosticsSnapshot } from '../../shared/diagnostics/types.js';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sparkii-export-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const FP = 'a'.repeat(64);
const CODE = resolveProblemCodes([FP]).get(FP)!;

function snapshot(over: Partial<DiagnosticsSnapshot> = {}): DiagnosticsSnapshot {
  return {
    app: { version: '0.2.6', electron: '44', chrome: '140', node: '26', platform: 'win32', arch: 'x64' },
    runtime: { ready: true, bashVersion: '5', gitVersion: '2', fdVersion: '1', rgVersion: '1', fdReady: true, rgReady: true, error: null },
    platform: { state: 'live', managed: true, lastRequestId: null, managedSince: null, managedSaveFailed: false, legacyCleanupFailed: false, legacyCleanupErrorCode: null },
    knowledgeScrub: { at: null, scanned: null, scrubbed: null, failed: 0 },
    update: { phase: 'idle', currentVersion: '0.2.6', availableVersion: null, lastReason: 'none' },
    settingsSafe: { logLevel: 'info', maxAgents: 4, queueEnabled: true, chatDetailLevel: 'standard' },
    health: { logger: { ok: true, segments: 1 }, errorsDb: { ok: true, count: 1 }, auditDb: { ok: true, count: 0 }, privacyRecoveryFailed: false, privacyRecoveryCodes: [] },
    environment: { os: 'win32-x64', locale: 'zh-CN', timezone: 'UTC', displayScale: 1, runtimeProvisioned: true },
    ...over,
  };
}

interface Fixture {
  root: string;
  dataDir: string;
  logsDir: string;
  errorsDb: string;
  auditDb: string;
  piAgentDir: string;
  sessionFile: string;
}

function makeFixture(now: number): Fixture {
  const root = tempDir();
  const dataDir = join(root, 'data');
  const logsDir = join(dataDir, 'logs');
  const piAgentDir = join(dataDir, 'pi-agent');
  const sessionsDir = join(piAgentDir, 'sessions');
  mkdirSync(logsDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  const errorsDb = join(dataDir, 'errors.db');
  const db = new Database(errorsDb);
  db.exec(`CREATE TABLE error_events (
    id TEXT PRIMARY KEY, message TEXT, source TEXT, created_at INTEGER, read INTEGER, fingerprint TEXT,
    component TEXT, error_code TEXT, message_template TEXT, occurrences INTEGER, first_seen INTEGER, last_seen INTEGER, last_trace_id TEXT
  )`);
  db.prepare(`INSERT INTO error_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    'err-1', 'secret message C:\\Users\\alice\\file.docx', 'main', now - 1000, 0, FP,
    'main', 'MAIN_ERROR', '错误模板 <FILE>', 3, now - 10_000, now - 1000, 'trace-1',
  );
  db.close();
  const auditDb = join(dataDir, 'audit.db');
  const adb = new Database(auditDb);
  adb.exec(`CREATE TABLE audit (
    id TEXT PRIMARY KEY, ts INTEGER, actor TEXT, action TEXT, decision TEXT, rule_id TEXT, capability TEXT,
    payload_hash TEXT, risk TEXT, scope TEXT, event_count INTEGER, first_ts INTEGER, session_id TEXT, task_id TEXT, action_id TEXT
  )`);
  adb.close();
  writeFileSync(join(logsDir, 'sparkii.log.jsonl'), `${JSON.stringify({ v: 1, ts: now - 2000, kind: 'diag', level: 'info', component: 'main', event: 'app.ready' })}\n`);
  const sessionFile = join(sessionsDir, 's1.jsonl');
  writeFileSync(sessionFile, `${JSON.stringify({ type: 'message', ts: now - 1000, message: { role: 'user', content: 'hello' } })}\n`);
  return { root, dataDir, logsDir, errorsDb, auditDb, piAgentDir, sessionFile };
}

function makeService(fx: Fixture, over: {
  now?: () => number;
  worker?: DiagnosticsWorkerLike;
  showSaveDialog?: (name: string) => Promise<{ canceled: boolean; filePath?: string }>;
  snapshotOverride?: DiagnosticsSnapshot;
  auditRecords?: Array<Record<string, unknown>>;
  appended?: Array<Record<string, unknown>>;
  shown?: string[];
  errors?: Array<Record<string, unknown>>;
  destPath?: string;
} = {}) {
  const captured: Array<Record<string, unknown>> = [];
  const appended = over.appended ?? [];
  const audit = {
    append: (event: Record<string, unknown>) => { appended.push(event); },
    query: async () => over.auditRecords ?? [],
  };
  const worker: DiagnosticsWorkerLike = over.worker ?? {
    runExport: async (payload: unknown) => {
      captured.push(payload as Record<string, unknown>);
      const p = payload as { stagingDir: string; bundleId: string };
      const bytes = Buffer.from('fake-zip-bytes');
      const { createHash } = await import('node:crypto');
      const zipPath = join(p.stagingDir, 'bundle.zip');
      writeFileSync(zipPath, bytes);
      return {
        zipPath, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
        manifestSha256: 'b'.repeat(64),
        files: [{ path: 'README.txt' }],
        manifest: {
          counts: { problems: 1 }, problems: [{ problemCode: CODE }],
        },
        truncated: {}, sourcesDegraded: [],
      };
    },
  };
  let dest = over.destPath ?? join(fx.root, 'out', 'export.zip');
  const service = new DiagnosticsExportService({
    dataDir: fx.dataDir,
    logsDir: fx.logsDir,
    errorsDbPath: fx.errorsDb,
    auditDbPath: fx.auditDb,
    piAgentDir: fx.piAgentDir,
    getSnapshot: async () => over.snapshotOverride ?? snapshot(),
    listSessions: () => [{ sessionId: 's1', updatedAt: 1234 }, { sessionId: 'bad id', updatedAt: 5 }, { sessionId: 's2', updatedAt: 9999 }],
    resolveSessionFile: (id) => id === 's1' ? { filePath: fx.sessionFile } : { error: { code: 'DIAG_SESSION_NOT_FOUND', message: 'missing' } },
    showSaveDialog: over.showSaveDialog ?? (async () => ({ canceled: false, filePath: dest })),
    worker,
    audit,
    now: over.now,
    showInFolder: (file) => { over.shown?.push(file); },
    recordErrorSafe: (input) => {
      over.errors?.push(input as unknown as Record<string, unknown>);
      return { record: { problemCode: 'E-123456789ABC' } };
    },
  });
  return { service, captured, appended, getDest: () => dest, setDest: (p: string) => { dest = p; } };
}

describe('W5 diagnostics export service previewToken + export flow', () => {
  it('normalizeDiagnosticsExportRequest enforces allowlist/ranges/keepFileNames/session limits', () => {
    expect(normalizeDiagnosticsExportRequest({ range: '1h' })).toEqual({ range: '1h', includeSessions: false, keepFileNames: false });
    expect(normalizeDiagnosticsExportRequest({ range: '24h', includeSessions: true, sessionIds: ['s1', 's1'], keepFileNames: true }))
      .toEqual({ range: '24h', includeSessions: true, sessionIds: ['s1'], keepFileNames: true });
    expect(() => normalizeDiagnosticsExportRequest({ range: 'problem' })).toThrow(/DIAG_INVALID_REQUEST|请求|参数/);
    expect(() => normalizeDiagnosticsExportRequest({ range: 'problem', problemCode: CODE, keepFileNames: true })).toThrow(DiagnosticsSourceError);
    expect(() => normalizeDiagnosticsExportRequest({ range: '1h', secret: 1 } as unknown)).toThrow(DiagnosticsSourceError);
    expect(() => normalizeDiagnosticsExportRequest({ range: '1h', includeSessions: false, sessionIds: ['s1'] })).toThrow(DiagnosticsSourceError);
    expect(() => normalizeDiagnosticsExportRequest({ range: '1h', keepFileNames: true })).toThrow(DiagnosticsSourceError);
    expect(() => normalizeDiagnosticsExportRequest({ range: '1h', includeSessions: true, sessionIds: [] })).toThrow(DiagnosticsSourceError);
    expect(() => normalizeDiagnosticsExportRequest({ range: '1h', includeSessions: true, sessionIds: ['a', 'b', 'c', 'd', 'e', 'f'] })).toThrow(DiagnosticsSourceError);
    expect(() => normalizeDiagnosticsExportRequest({ range: '24h', problemCode: CODE })).toThrow(DiagnosticsSourceError);
    expect(() => normalizeDiagnosticsExportRequest({ range: 'problem', problemCode: 'E-123' })).toThrow(DiagnosticsSourceError);
  });

  it('preview computes fixed windows, tokens, counts, sessions and problem target resolution', async () => {
    const now = 10_000_000_000;
    const fx = makeFixture(now);
    const { service } = makeService(fx, { now: () => now });
    const p1 = await service.preview({ range: '24h', includeSessions: true, sessionIds: ['s1'] });
    expect(p1.previewToken).toMatch(/^[0-9a-f]{32}$/);
    expect(p1.window).toEqual({ from: now - 24 * 3600_000, to: now, range: '24h', clamped: false });
    expect(p1.requestEcho).toEqual({ range: '24h', includeSessions: true, sessionIds: ['s1'], keepFileNames: false });
    expect(p1.containsSensitive).toBe(true);
    expect(p1.sessions).toEqual([{ sessionId: 's1', updatedAt: 1234 }]);
    expect(p1.problems[0]).toMatchObject({ problemCode: CODE, fingerprint: FP, occurrences: 3, traceIds: ['trace-1'] });
    expect(p1.counts.problems).toBe(1);
    expect(p1.counts.logSegments).toBe(1);
    expect(p1.counts.events).toBeGreaterThanOrEqual(1);

    const p2 = await service.preview({ range: 'problem', problemCode: CODE });
    expect(p2.previewToken).not.toBe(p1.previewToken);
    expect(p2.window).toEqual({ from: now - 10_000 - 300_000, to: now, range: 'problem', clamped: false });
    expect(p2.requestEcho.problemCode).toBe(CODE);
    expect(p2.containsSensitive).toBe(false);

    await expect(service.preview({ range: 'problem', problemCode: 'E-000000000000' }))
      .rejects.toMatchObject({ code: 'DIAG_UNKNOWN_PROBLEM' });
    const snapshotFail = makeService(fx, { now: () => now, snapshotOverride: snapshot({ health: { ...snapshot().health, privacyRecoveryFailed: true } }) });
    await expect(snapshotFail.service.preview({ range: '1h' })).rejects.toMatchObject({ code: 'DIAG_PRIVACY_VERIFY_FAILED' });
    await expect(service.preview({ range: '1h', includeSessions: true, sessionIds: ['missing'] }))
      .resolves.toMatchObject({ blocking: { code: 'DIAG_SESSION_NOT_FOUND' }, previewToken: '' });
    expect(service.listSessions()).toEqual([{ sessionId: 's2', updatedAt: 9999 }, { sessionId: 's1', updatedAt: 1234 }]);
  });

  it('export success uses single-use token, writes target, audits, tracks show-in-folder, and rejects reuse', async () => {
    const now = 10_000_000_000;
    const fx = makeFixture(now);
    const appended: Array<Record<string, unknown>> = [];
    const shown: string[] = [];
    const destPath = join(fx.root, 'out', 'bundle.zip');
    const { service, captured } = makeService(fx, { now: () => now, appended, shown, destPath });
    const preview = await service.preview({ range: '1h' });
    const result = await service.export({ request: { range: '1h' }, previewToken: preview.previewToken });
    expect(result.ok).toBe(true);
    expect(result.filePath).toBe(destPath);
    expect(result.bytes).toBeGreaterThan(0);
    expect(readFileSync(destPath, 'utf8')).toBe('fake-zip-bytes');
    expect(captured).toHaveLength(1);
    const payload = captured[0] as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual([
      'bundleId', 'diagnosticsSnapshot', 'generatedAt', 'request', 'safePaths', 'sessionFiles', 'stagingDir', 'window',
    ]);
    expect((payload.safePaths as Record<string, unknown>).logsDir).toBe(fx.logsDir);
    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({ action: 'diagnostics.bundle.exported', payloadSummary: expect.any(String) });
    expect(Buffer.byteLength(String(appended[0]!.payloadSummary), 'utf8')).toBeLessThanOrEqual(500);

    const reused = await service.export({ request: { range: '1h' }, previewToken: preview.previewToken });
    expect(reused.ok).toBe(false);
    expect(reused.error?.code).toBe('DIAG_BUSY');
    const bundleId = result.bundleId!;
    expect(service.showDiagnosticsInFolder(bundleId)).toEqual({ ok: true });
    expect(shown).toEqual([destPath]);
    expect(service.showDiagnosticsInFolder('unknown')).toMatchObject({ ok: false, error: { code: 'DIAG_INVALID_REQUEST' } });
    await service.dispose();
  });

  it('cancel keeps token unused and audits canceled; failed worker resets token for retry', async () => {
    const now = 10_000_000_000;
    const fx = makeFixture(now);
    const appended: Array<Record<string, unknown>> = [];
    let cancel = true;
    let failWorker = false;
    const { service } = makeService(fx, {
      now: () => now,
      appended,
      showSaveDialog: async () => cancel ? { canceled: true } : { canceled: false, filePath: join(fx.root, 'out', 'retry.zip') },
      worker: {
        runExport: async (payload: unknown) => {
          if (failWorker) throw new DiagnosticsSourceError('DIAG_WORKER_FAILED');
          const p = payload as { stagingDir: string };
          const bytes = Buffer.from('retry-zip');
          const { createHash } = await import('node:crypto');
          const zipPath = join(p.stagingDir, 'bundle.zip');
          writeFileSync(zipPath, bytes);
          return { zipPath, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), manifestSha256: 'c'.repeat(64), files: [], manifest: { counts: { problems: 0 }, problems: [] }, truncated: {}, sourcesDegraded: [] };
        },
      },
    });
    const p = await service.preview({ range: '24h' });
    const canceled = await service.export({ request: { range: '24h' }, previewToken: p.previewToken });
    expect(canceled).toMatchObject({ ok: false, canceled: true, error: { code: 'DIAG_CANCELED' } });
    expect(appended.at(-1)).toMatchObject({ action: 'diagnostics.bundle.canceled' });
    cancel = false;
    failWorker = true;
    const failed = await service.export({ request: { range: '24h' }, previewToken: p.previewToken });
    expect(failed.ok).toBe(false);
    expect(failed.error?.code).toBe('DIAG_WORKER_FAILED');
    expect(failed.error?.problemCode).toBe('E-123456789ABC');
    expect(appended.at(-1)).toMatchObject({ action: 'diagnostics.bundle.failed', payloadSummary: expect.stringContaining('DIAG_WORKER_FAILED') });
    failWorker = false;
    let retryPath = '';
    const { service: service2 } = makeService(fx, {
      now: () => now,
      showSaveDialog: async () => { retryPath = join(fx.root, 'out', 'retry2.zip'); return { canceled: false, filePath: retryPath }; },
      worker: {
        runExport: async (payload: unknown) => {
          const p2 = payload as { stagingDir: string };
          const bytes = Buffer.from('retry2');
          const { createHash } = await import('node:crypto');
          const zipPath = join(p2.stagingDir, 'bundle.zip');
          writeFileSync(zipPath, bytes);
          return { zipPath, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), manifestSha256: 'd'.repeat(64), files: [], manifest: { counts: { problems: 0 }, problems: [] }, truncated: {}, sourcesDegraded: [] };
        },
      },
    });
    const p2 = await service2.preview({ range: '24h' });
    const ok = await service2.export({ request: { range: '24h' }, previewToken: p2.previewToken });
    expect(ok.ok).toBe(true);
    expect(retryPath).toBeTruthy();
    expect(readFileSync(retryPath, 'utf8')).toBe('retry2');
    await service.dispose();
    await service2.dispose();
  });

  it('rejects mismatched/expired tokens, concurrent exports, and privacy-blocked export', async () => {
    const nowRef = { value: 10_000_000_000 };
    const fx = makeFixture(nowRef.value);
    let releaseDialog: (() => void) | undefined;
    const dialogGate = new Promise<void>((resolve) => { releaseDialog = resolve; });
    let blockDialog = false;
    const { service } = makeService(fx, {
      now: () => nowRef.value,
      showSaveDialog: async (name) => {
        if (blockDialog) await dialogGate;
        return { canceled: true, filePath: name };
      },
    });
    const preview = await service.preview({ range: '1h' });
    const mismatch = await service.export({ request: { range: '24h' }, previewToken: preview.previewToken });
    expect(mismatch.error?.code).toBe('DIAG_INVALID_REQUEST');
    const unknownToken = await service.export({ request: { range: '1h' }, previewToken: '0'.repeat(32) });
    expect(unknownToken.error?.code).toBe('DIAG_INVALID_REQUEST');
    const extraField = await service.export({ request: { range: '1h', window: { from: 0, to: 9999999999999 } } as unknown, previewToken: preview.previewToken });
    expect(extraField.error?.code).toBe('DIAG_INVALID_REQUEST');

    blockDialog = true;
    const first = service.export({ request: { range: '1h' }, previewToken: preview.previewToken });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const concurrent = await service.export({ request: { range: '1h' }, previewToken: preview.previewToken });
    expect(concurrent.error?.code).toBe('DIAG_BUSY');
    releaseDialog?.();
    const firstResult = await first;
    expect(firstResult.ok).toBe(false);
    expect(firstResult.canceled).toBe(true);
    blockDialog = false;

    const expiredPreview = await service.preview({ range: '1h' });
    nowRef.value += 10 * 60 * 1000 + 1;
    const expired = await service.export({ request: { range: '1h' }, previewToken: expiredPreview.previewToken });
    expect(expired.error?.code).toBe('DIAG_INVALID_REQUEST');

    const failFx = makeFixture(nowRef.value);
    const fail = makeService(failFx, {
      now: () => nowRef.value,
      snapshotOverride: snapshot({ health: { ...snapshot().health, privacyRecoveryFailed: true } }),
    });
    const noPreview = await fail.service.export({ request: { range: '1h' }, previewToken: 'x' });
    expect(noPreview.error?.code).toBe('DIAG_PRIVACY_VERIFY_FAILED');
    await service.dispose();
    await fail.service.dispose();
  });

  it('export-history encodes <=500B compact audit summary and lists tolerant history records', async () => {
    const summary = encodeExportAuditSummary({
      bundleId: 'b'.repeat(64), from: 1, to: 2, range: 'problem', includeSessions: true, keepFileNames: true,
      fileCount: 7, bytes: 12345, problemCount: 500, problemCodes: Array.from({ length: 200 }, (_, i) => `E-${i.toString(16).padStart(12, '0').toUpperCase()}`),
      errorCode: 'DIAG_WORKER_FAILED',
    });
    expect(Buffer.byteLength(summary, 'utf8')).toBeLessThanOrEqual(500);
    const rows = await listDiagnosticsExports({
      query: async () => [
        { action: 'diagnostics.bundle.exported', ts: 2000, payloadSummary: summary },
        { action: 'diagnostics.bundle.failed', ts: 1000, payloadSummary: '{bad' },
        { action: 'other.action', ts: 3000, payloadSummary: '{}' },
        { action: 'diagnostics.bundle.canceled', ts: 500, payloadSummary: JSON.stringify({ v: 1, b: 'x', f: 1, t: 2, r: '1h', s: 0, k: 0, n: 0, z: 0, pc: 0, c: [], cx: 0 }) },
      ],
    }, 5);
    expect(rows.map((r) => r.action)).toEqual(['exported', 'failed', 'canceled']);
    expect(rows[0]).toMatchObject({ bundleId: 'b'.repeat(64), range: 'problem', includeSessions: true, keepFileNames: true, fileCount: 7, bytes: 12345, problemCount: 500, problemsTruncated: true });
    expect(rows[1]).toMatchObject({ bundleId: 'unknown', range: 'unknown', action: 'failed' });
    expect(rows[2]).toMatchObject({ bundleId: 'x', range: '1h' });
    expect(await listDiagnosticsExports(undefined)).toEqual([]);
  });
});
