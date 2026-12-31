// @vitest-environment node
import Database from 'better-sqlite3';
import { build } from 'esbuild';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { DiagnosticsWorkerClient } from '../../electron/main/diagnostics/diagnostics-worker-client.js';
import { createDiagnosticsStaging, cleanupStagingDir } from '../../electron/main/diagnostics/bundle-writer.js';
import { resolveProblemCodes } from '../../electron/main/problem-identity.js';
import { verifyBundle } from '../../../../scripts/diagnostics/verify-bundle.mjs';
import type { DiagnosticsSnapshot } from '../../shared/diagnostics/types.js';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sparkii-worker-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function snapshot(): DiagnosticsSnapshot {
  return {
    app: { version: '0.2.6', electron: '44', chrome: '140', node: '26', platform: 'win32', arch: 'x64' },
    runtime: { ready: true, bashVersion: '5', gitVersion: '2', fdVersion: '1', rgVersion: '1', fdReady: true, rgReady: true, error: null },
    platform: { state: 'live', managed: true, lastRequestId: null, managedSince: null, managedSaveFailed: false, legacyCleanupFailed: false, legacyCleanupErrorCode: null },
    knowledgeScrub: { at: null, scanned: null, scrubbed: null, failed: 0 },
    update: { phase: 'idle', currentVersion: '0.2.6', availableVersion: null, lastReason: 'none' },
    settingsSafe: { logLevel: 'info', maxAgents: 4, queueEnabled: true, chatDetailLevel: 'standard' },
    health: { logger: { ok: true, segments: 1 }, errorsDb: { ok: true, count: 1 }, auditDb: { ok: true, count: 0 }, privacyRecoveryFailed: false, privacyRecoveryCodes: [] },
    environment: { os: 'win32-x64', locale: 'zh-CN', timezone: 'UTC', displayScale: 1, runtimeProvisioned: true },
  };
}

async function bundleWorker(): Promise<string> {
  const root = mkdtempSync(join(resolve('apps/desktop'), '.tmp-worker-test-'));
  dirs.push(root);
  const outfile = join(root, 'worker.mjs');
  await build({
    entryPoints: [resolve('apps/desktop/electron/main/diagnostics/diagnostics-worker.ts')],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    external: ['electron', 'better-sqlite3', 'jszip', 'pdfjs-dist'],
    banner: { js: "import { createRequire as nodeCreateRequire } from 'module'; const require = nodeCreateRequire(import.meta.url);" },
    logLevel: 'silent',
  });
  return outfile;
}

function makeWorkerFixture(now: number) {
  const root = tempDir();
  const dataDir = join(root, 'data');
  const logsDir = join(dataDir, 'logs');
  const piAgentDir = join(dataDir, 'pi-agent');
  const sessionsDir = join(piAgentDir, 'sessions');
  mkdirSync(logsDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(join(logsDir, 'sparkii.log.jsonl'), [
    JSON.stringify({ ts: now - 1000, level: 'info', msg: 'legacy line' }),
    JSON.stringify({ v: 1, ts: now - 500, kind: 'diag', level: 'info', component: 'main', event: 'app.ready', traceId: 'trace-1' }),
  ].join('\n') + '\n');
  const fp = 'b'.repeat(64);
  const errorsDb = join(dataDir, 'errors.db');
  const db = new Database(errorsDb);
  db.exec(`CREATE TABLE error_events (
    id TEXT PRIMARY KEY, message TEXT, source TEXT, created_at INTEGER, read INTEGER, fingerprint TEXT,
    component TEXT, error_code TEXT, message_template TEXT, occurrences INTEGER, first_seen INTEGER, last_seen INTEGER, last_trace_id TEXT
  )`);
  db.prepare('INSERT INTO error_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'err-1', 'message', 'main', now - 600, 0, fp, 'main', 'MAIN_ERROR', '模板 <FILE>', 2, now - 800, now - 600, 'trace-1',
  );
  db.close();
  const auditDb = join(dataDir, 'audit.db');
  const adb = new Database(auditDb);
  adb.exec(`CREATE TABLE audit (
    id TEXT PRIMARY KEY, ts INTEGER, actor TEXT, action TEXT, decision TEXT, rule_id TEXT, capability TEXT,
    payload_hash TEXT, risk TEXT, scope TEXT, event_count INTEGER, first_ts INTEGER, session_id TEXT, task_id TEXT, action_id TEXT
  )`);
  adb.prepare('INSERT INTO audit VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'a-1', now - 400, 'system', 'tool.read', 'executed', 'r1', 'connector.invoke', 'a'.repeat(64), 'write', 'team', 2, now - 500, 's1', null, null,
  );
  adb.close();
  const sessionFile = join(sessionsDir, 's1.jsonl');
  writeFileSync(sessionFile, `${JSON.stringify({ type: 'message', ts: now - 300, message: { role: 'user', content: 'hello' } })}\n`);
  return { root, dataDir, logsDir, errorsDb, auditDb, piAgentDir, sessionsDir, sessionFile, fp };
}

describe('W5 diagnostics worker_threads gate/export', () => {
  it('bundled worker runs the six-step gate contract (better-sqlite3 readonly + JSZip entry)', async () => {
    const workerPath = await bundleWorker();
    const client = new DiagnosticsWorkerClient({ workerUrl: pathToFileURL(workerPath) });
    try {
      const result = await client.runGate();
      expect(result.dbOk).toBe(true);
      expect(result.zipEntries).toEqual(['sessions/test.jsonl']);
      expect(Number(result.zipBytes)).toBeGreaterThan(0);
      expect(typeof result.mtime).toBe('number');
      expect(result.node).toBe(process.version);
      expect(client.stats()).toMatchObject({ started: 1, restarts: 0, hasWorker: true });
      const gate2 = await client.runGate();
      expect(gate2.dbOk).toBe(true);
      expect(client.stats()).toMatchObject({ started: 1, restarts: 0 });
    } finally {
      await client.dispose();
    }
  }, 30_000);

  it('worker export writes a verifiable zip from readonly errors/audit/log sources + optional session', async () => {
    const workerPath = await bundleWorker();
    const now = 10_000_000_000;
    const fx = makeWorkerFixture(now);
    const client = new DiagnosticsWorkerClient({ workerUrl: pathToFileURL(workerPath) });
    const staging = createDiagnosticsStaging(fx.dataDir);
    try {
      const result = await client.runExport({
        bundleId: 'worker-bundle-1',
        generatedAt: now,
        request: { range: '1h', includeSessions: true, sessionIds: ['s1'], keepFileNames: false },
        window: { from: now - 3600_000, to: now, range: '1h', clamped: false },
        stagingDir: staging.dir,
        safePaths: {
          dataDir: fx.dataDir, piAgentDir: fx.piAgentDir, errorsDb: fx.errorsDb, auditDb: fx.auditDb,
          logsDir: fx.logsDir, sessionsDir: fx.sessionsDir,
        },
        sessionFiles: [{ sessionId: 's1', filePath: fx.sessionFile }],
        diagnosticsSnapshot: snapshot(),
      });
      expect(typeof result.zipPath).toBe('string');
      expect(existsSync(String(result.zipPath))).toBe(true);
      expect(Number(result.bytes)).toBeGreaterThan(0);
      expect((result.manifest as { counts: { events: number; problems: number; sessions: number } }).counts)
        .toMatchObject({ events: 3, problems: 1, sessions: 1 });
      const verified = await verifyBundle(String(result.zipPath));
      expect(verified.ok).toBe(true);
      expect(verified.manifest.scope).toMatchObject({ includeSessions: true, keepFileNames: false, sessionIds: ['s1'] });
      expect(verified.manifest.problems[0].problemCode).toBe(resolveProblemCodes([fx.fp]).get(fx.fp));
    } finally {
      cleanupStagingDir(staging.dir);
      await client.dispose();
    }
  }, 30_000);

  it('worker rejects unsafe paths and missing staging with stable error codes', async () => {
    const workerPath = await bundleWorker();
    const fx = makeWorkerFixture(10_000_000_000);
    const client = new DiagnosticsWorkerClient({ workerUrl: pathToFileURL(workerPath) });
    try {
      await expect(client.runExport({
        bundleId: 'bad', generatedAt: 1,
        request: { range: '1h', includeSessions: false, keepFileNames: false },
        window: { from: 0, to: 10_000_000_000, range: '1h', clamped: false },
        stagingDir: join(fx.root, 'does-not-exist'),
        safePaths: { dataDir: fx.dataDir, piAgentDir: fx.piAgentDir, errorsDb: fx.errorsDb, auditDb: fx.auditDb, logsDir: fx.logsDir },
        diagnosticsSnapshot: snapshot(),
      })).rejects.toMatchObject({ code: 'DIAG_INVALID_REQUEST' });
      const staging = createDiagnosticsStaging(fx.dataDir);
      try {
        await expect(client.runExport({
          bundleId: 'bad2', generatedAt: 1,
          request: { range: '1h', includeSessions: true, sessionIds: ['s1'] },
          window: { from: 0, to: 10_000_000_000, range: '1h', clamped: false },
          stagingDir: staging.dir,
          safePaths: { dataDir: fx.dataDir, piAgentDir: fx.piAgentDir, errorsDb: fx.errorsDb, auditDb: fx.auditDb, logsDir: fx.logsDir, sessionsDir: fx.sessionsDir },
          sessionFiles: [{ sessionId: 's1', filePath: join(fx.root, 'outside.jsonl') }],
          diagnosticsSnapshot: snapshot(),
        })).rejects.toMatchObject({ code: 'DIAG_INVALID_REQUEST' });
      } finally {
        cleanupStagingDir(staging.dir);
      }
      expect(client.stats().hasWorker).toBe(true);
    } finally {
      await client.dispose();
    }
  }, 30_000);
});
