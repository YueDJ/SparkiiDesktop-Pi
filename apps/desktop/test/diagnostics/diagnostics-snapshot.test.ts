// @vitest-environment node
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { collectDiagnosticsSnapshot } from '../../electron/main/diagnostics/diagnostics-snapshot.js';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sparkii-snapshot-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function seedDbs(dataDir: string) {
  const errorsDb = join(dataDir, 'errors.db');
  const db = new Database(errorsDb);
  db.exec(`CREATE TABLE error_events (
    id TEXT PRIMARY KEY, message TEXT NOT NULL, source TEXT NOT NULL, created_at INTEGER NOT NULL,
    read INTEGER NOT NULL DEFAULT 0, fingerprint TEXT NOT NULL, component TEXT NOT NULL,
    error_code TEXT NOT NULL, message_template TEXT NOT NULL, occurrences INTEGER NOT NULL DEFAULT 1,
    first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, last_trace_id TEXT
  )`);
  db.prepare('INSERT INTO error_events VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
    'e1', 'safe <FILE> failed', 'main', 1000, 0, 'a'.repeat(64), 'main', 'MAIN_ERROR', 'safe <FILE> failed', 1, 1000, 1000, null,
  );
  db.close();
  const auditDb = join(dataDir, 'audit.db');
  const adb = new Database(auditDb);
  adb.exec('CREATE TABLE audit (id TEXT PRIMARY KEY, ts INTEGER, actor TEXT, action TEXT)');
  adb.prepare('INSERT INTO audit VALUES (?,?,?,?)').run('a1', 1000, 'agent', 'tool.read');
  adb.close();
}

describe('W4 diagnostics snapshot DTO + privacy health gate', () => {
  it('sanitizes platform/update/runtime/environment fields and omits paths/free text', async () => {
    const dataDir = tempDir();
    seedDbs(dataDir);
    const snapshot = await collectDiagnosticsSnapshot({
      dataDir,
      appVersion: '0.2.6',
      appLocale: 'zh-CN',
      timezone: 'Asia/Shanghai',
      displayScale: 1.5,
      runtimeVerification: {
        ready: true,
        bashVersion: 'GNU bash, version 5.2.26(1)-release (x86_64-pc-msys)',
        gitVersion: 'git version 2.55.0.windows.3',
        fdVersion: 'fd 10.5.0',
        rgVersion: 'ripgrep 15.2.0',
        fdReady: true,
        rgReady: true,
        error: null,
        root: 'C:/secret/runtime',
        bashPath: 'C:/secret/bash.exe',
      } as any,
      platform: {
        status: () => ({ state: 'degraded', managed: true, managedSaveFailed: false, failure: 'network' }),
        managedByPlatform: () => true,
        diagnostics: () => ({
          legacyCleanupFailure: '清理失败 C:\\Users\\alice\\secret DISK_FULL',
          lastRequestId: 'req-1234567890123456',
          managedSince: '2026-12-01T00:00:00.000Z',
          managedSaveFailed: true,
        }),
      },
      knowledgeScrub: { diagnostics: () => ({ at: 12345, scanned: 3, scrubbed: 2, failed: 1 }) },
      updateState: {
        phase: 'downloading', currentVersion: '0.2.6', errorCode: 'DISK_FULL C:/secret/path',
        remote: { version: '0.2.7', summary: 'secret text', baseUrl: 'https://example.com' },
        progress: { percent: 50, savePath: 'C:/Users/alice/secret.exe' },
        baseUrl: 'https://platform.example', password: 'secret',
      },
      settings: { logLevel: 'warn', maxAgents: 4, queueEnabled: false, chatDetailLevel: 'debug', baseUrl: 'https://secret' },
      logger: { privacyHealth: () => ({ ok: true, segments: 2 }) },
      memory: {
        privacyHealthSnapshot: () => ({
          privacyJournalFailure: '', pendingPrivacy: false, truthBlocked: false,
          privacyRecoveryWarnings: [], recoveryWarnings: ['MemoryStore index rebuilt (non-privacy)'], privacyRecoveryFailed: false,
        }),
      },
    });
    expect(snapshot.app.version).toBe('0.2.6');
    expect(snapshot.app.electron).toBeDefined();
    expect(snapshot.runtime).toMatchObject({
      ready: true, bashVersion: '5.2.26', gitVersion: '2.55.0.windows.3', fdVersion: '10.5.0', rgVersion: '15.2.0',
      fdReady: true, rgReady: true, error: null,
    });
    expect(snapshot.platform).toEqual({
      state: 'degraded', managed: true, lastRequestId: 'req-1234567890123456',
      managedSince: '2026-12-01T00:00:00.000Z', managedSaveFailed: true,
      legacyCleanupFailed: true, legacyCleanupErrorCode: 'DISK_FULL',
    });
    expect(snapshot.update).toEqual({
      phase: 'downloading', currentVersion: '0.2.6', availableVersion: '0.2.7', lastReason: 'disk',
    });
    expect(snapshot.settingsSafe).toEqual({ logLevel: 'warn', maxAgents: 4, queueEnabled: false, chatDetailLevel: 'debug' });
    expect(snapshot.environment).toMatchObject({ os: `${process.platform}-${process.arch}`, locale: 'zh-CN', timezone: 'Asia/Shanghai', displayScale: 1.5, runtimeProvisioned: true });
    expect(snapshot.health).toMatchObject({
      logger: { ok: true, segments: 2 },
      errorsDb: { ok: true, count: 1 },
      auditDb: { ok: true, count: 1 },
      privacyRecoveryFailed: false,
      privacyRecoveryCodes: [],
    });
    const json = JSON.stringify(snapshot);
    for (const forbidden of ['alice', 'C:/secret', 'C:\\\\secret', 'example.com', 'platform.example', 'password', 'secret text', 'index rebuilt']) {
      expect(json).not.toContain(forbidden);
    }
  });

  it('ignores legacy/unused pending paths (rewrite-journal/redaction-pending) to avoid permanent false blocks', async () => {
    const dataDir = tempDir();
    seedDbs(dataDir);
    mkdirSync(join(dataDir, 'logs'), { recursive: true });
    mkdirSync(join(dataDir, 'memory'), { recursive: true });
    writeFileSync(join(dataDir, 'logs', '.rewrite-journal.json'), '{}');
    writeFileSync(join(dataDir, 'errors.db.redaction-pending.json'), '{}');
    writeFileSync(join(dataDir, 'audit.db.redaction-pending.json'), '{}');
    writeFileSync(join(dataDir, 'sessions.db.redaction-pending.json'), '{}');
    writeFileSync(join(dataDir, 'memory', '.redaction-pending.json'), '{}');
    const snap = await collectDiagnosticsSnapshot({
      dataDir,
      platform: { status: () => ({ state: 'loggedOut' }), managedByPlatform: () => false, diagnostics: () => ({}) },
      logger: { privacyHealth: () => ({ ok: true, segments: 0 }), hasPendingScrub: () => false, hasBlockingPrivacyCorruption: () => false },
      errors: { hasPendingScrub: () => false, hasBlockingPrivacyCorruption: () => false },
      audit: { hasPendingBackfill: () => false, hasBlockingPrivacyCorruption: () => false },
      memory: { privacyHealthSnapshot: () => ({ privacyJournalFailure: '', pendingPrivacy: false, truthBlocked: false, privacyRecoveryWarnings: [], recoveryWarnings: [], privacyRecoveryFailed: false }) },
      settings: {},
    });
    expect(snap.health.privacyRecoveryFailed).toBe(false);
    expect(snap.health.privacyRecoveryCodes).toEqual([]);
  });

  it('aggregates privacy failures from pending files/getters but ignores normal -state.json and active truth-batch journal', async () => {
    const dataDir = tempDir();
    seedDbs(dataDir);
    // Positive: normal completed scrub state files and active truth-batch journal are not failures.
    mkdirSync(join(dataDir, 'logs'), { recursive: true });
    writeFileSync(join(dataDir, 'logs', '.scrub-state.json'), '{}');
    writeFileSync(join(dataDir, 'errors.db.scrub-state.json'), '{}');
    writeFileSync(join(dataDir, 'audit.db.scrub-state.json'), '{}');
    mkdirSync(join(dataDir, 'memory'), { recursive: true });
    writeFileSync(join(dataDir, 'memory', '.truth-batch-journal.json'), '{}');
    writeFileSync(join(dataDir, 'memory', '.truth-write-block.json'), '');
    // Remove the write-block? Actually truth-write-block is a real block marker; test non-privacy memory warnings instead.
    rmSync(join(dataDir, 'memory', '.truth-write-block.json'));
    const healthy = await collectDiagnosticsSnapshot({
      dataDir,
      runtimeVerification: { ready: false, error: 'runtime not provisioned', bashVersion: null, gitVersion: null, fdVersion: null, rgVersion: null, fdReady: false, rgReady: false } as any,
      platform: { status: () => ({ state: 'loggedOut' }), managedByPlatform: () => false, diagnostics: () => ({}) },
      logger: { privacyHealth: () => ({ ok: true, segments: 0 }), hasPendingScrub: () => false, hasBlockingPrivacyCorruption: () => false },
      errors: { hasPendingScrub: () => false, hasBlockingPrivacyCorruption: () => false },
      audit: { hasPendingBackfill: () => false, hasBlockingPrivacyCorruption: () => false },
      memory: { privacyHealthSnapshot: () => ({ privacyJournalFailure: '', pendingPrivacy: false, truthBlocked: false, privacyRecoveryWarnings: [], recoveryWarnings: ['non privacy warning'], privacyRecoveryFailed: false }) },
      settings: {},
    });
    expect(healthy.health.privacyRecoveryFailed).toBe(false);
    expect(healthy.health.privacyRecoveryCodes).toEqual([]);

    const cases: Array<[string, () => void, string]> = [
      ['logger', () => writeFileSync(join(dataDir, 'logs', '.scrub-pending.marker'), '{}'), 'logger'],
      ['errors', () => writeFileSync(join(dataDir, 'errors.db.scrub-pending.json'), '{}'), 'errors'],
      ['audit', () => writeFileSync(join(dataDir, 'audit.db.scrub-pending.json'), '{}'), 'audit'],
      ['memory', () => writeFileSync(join(dataDir, 'memory', '.privacy-write-block.json'), '{}'), 'memory'],
      ['register', () => writeFileSync(join(dataDir, 'privacy-register-journal.json'), '{}'), 'register'],
    ];
    for (const [label, setup, code] of cases) {
      setup();
      const snap = await collectDiagnosticsSnapshot({
        dataDir,
        platform: { status: () => ({ state: 'loggedOut' }), managedByPlatform: () => false, diagnostics: () => ({}) },
        logger: { privacyHealth: () => ({ ok: true, segments: 0 }), hasPendingScrub: () => false, hasBlockingPrivacyCorruption: () => false },
        errors: { hasPendingScrub: () => false, hasBlockingPrivacyCorruption: () => false },
        audit: { hasPendingBackfill: () => false, hasBlockingPrivacyCorruption: () => false },
        memory: { privacyHealthSnapshot: () => ({ privacyJournalFailure: '', pendingPrivacy: false, truthBlocked: false, privacyRecoveryWarnings: [], recoveryWarnings: [], privacyRecoveryFailed: false }) },
        settings: {},
      });
      expect(snap.health.privacyRecoveryFailed, label).toBe(true);
      expect(snap.health.privacyRecoveryCodes, label).toContain(code);
    }

    // MemoryService snapshot signals fail closed even with no marker files.
    const memorySnap = await collectDiagnosticsSnapshot({
      dataDir: tempDir(),
      platform: { status: () => ({ state: 'loggedOut' }), managedByPlatform: () => false, diagnostics: () => ({}) },
      logger: { privacyHealth: () => ({ ok: true, segments: 0 }), hasPendingScrub: () => false, hasBlockingPrivacyCorruption: () => false },
      memory: { privacyHealthSnapshot: () => ({ privacyJournalFailure: 'broken', pendingPrivacy: false, truthBlocked: false, privacyRecoveryWarnings: [], recoveryWarnings: [], privacyRecoveryFailed: true }) },
      settings: {},
    });
    expect(memorySnap.health.privacyRecoveryCodes).toContain('memory');
    expect(memorySnap.health.privacyRecoveryFailed).toBe(true);
  });
});
