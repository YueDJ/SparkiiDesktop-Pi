// @vitest-environment node
import { readIpcSource } from './ipc-source-helper.js';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetAuditThrottle } from '../electron/main/update/audit.js';
import { pendingVersionDir, stateFilePath } from '../electron/main/update/dirs.js';
import { verifyArtifactBytes } from '../electron/main/update/downloader.js';
import {
  auditChainPath, installResultPath, sentinelPath, verifyStartupWith,
  type InstallResultRecord, type SentinelRecord,
} from '../electron/main/update/installer.js';
import { scanPending, verifyCompanion, type ScanOptions } from '../electron/main/update/local-artifacts.js';
import { initUpdateService, type UpdateDeps } from '../electron/main/update/service.js';
import type { ChannelJson, ReleaseJson } from '../electron/main/update/types.js';
import { signatureInput } from '../electron/main/update/verifier.js';

const KID = 'test-key-1';
const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const KEYS = {
  [KID]: { pem: publicKey as string, notBefore: '2000-01-01T00:00:00.000Z', notAfter: '2099-12-31T23:59:59.000Z' },
};
function signEnvelope(bytes: Buffer, kid = KID): string {
  return JSON.stringify({ kid, signature: sign(null, Buffer.from(signatureInput(bytes, kid)), privateKey).toString('base64') });
}
const VERSION = '0.3.0';
const NAME = `Sparkii-${VERSION}-win-x64.exe`;
const NOW = Date.parse('2026-11-06T05:00:00.000Z');

function buildCompanion(artifact: Buffer) {
  const sha512 = createHash('sha512').update(artifact).digest('base64');
  const release: ReleaseJson = {
    schemaVersion: 2, product: 'Sparkii', channel: 'stable', platform: 'win-x64',
    sequence: 7, nonce: 'nonce-A',
    publishedAt: new Date(NOW - 3600_000).toISOString(),
    expiresAt: new Date(NOW + 72 * 3600_000).toISOString(),
    version: VERSION, minSupportedVersion: '0.1.0',
    rollback: false, allowDowngrade: false, mandatory: false, mandatoryAfter: null,
    rollout: { percentage: 100, salt: 's' },
    releaseNotes: { summary: 's', highlights: ['h'] },
    artifact: { name: NAME, bytes: artifact.length, sha512, url: `releases/${VERSION}/${NAME}` },
    requires: { minOSBuild: '10.0.0', minFreeDiskBytes: 0 },
  };
  const releaseBytes = Buffer.from(JSON.stringify(release), 'utf8');
  const channel: ChannelJson = {
    schemaVersion: 1, product: 'Sparkii', channel: 'stable', platform: 'win-x64',
    sequence: release.sequence, targetVersion: release.version,
    manifestPath: `releases/${release.version}/release.json`,
    manifestSha256: createHash('sha256').update(releaseBytes).digest('hex'),
    signaturePath: `releases/${release.version}/release.json.sig`,
    publishedAt: release.publishedAt,
  };
  const channelBytes = Buffer.from(JSON.stringify(channel), 'utf8');
  return {
    release,
    files: {
      'release.json': releaseBytes,
      'release.json.sig': Buffer.from(signEnvelope(releaseBytes)),
      'channel.json': channelBytes,
      'channel.json.sig': Buffer.from(signEnvelope(channelBytes)),
      [NAME]: artifact,
    } as Record<string, Buffer>,
  };
}

function writePending(dataDir: string, files: Record<string, Buffer>): string {
  const vdir = pendingVersionDir(dataDir, VERSION);
  mkdirSync(vdir, { recursive: true });
  for (const [name, body] of Object.entries(files)) writeFileSync(join(vdir, name), body);
  return vdir;
}

function scanOpts(signal?: AbortSignal): ScanOptions & { audit: { append: ReturnType<typeof vi.fn> } } {
  return {
    currentVersion: '0.1.0',
    keys: KEYS,
    lastSeenSequence: null,
    nonceFor: () => null,
    now: () => NOW,
    audit: { append: vi.fn(async () => ({})) },
    ...(signal ? { signal } : {}),
  };
}

function serviceDeps(dataDir: string, audit: { append: ReturnType<typeof vi.fn> }, over: Partial<UpdateDeps> = {}): UpdateDeps {
  return {
    dataDir,
    currentVersion: '0.1.0',
    isPackaged: true,
    resourcesPath: join(dataDir, 'resources'),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    audit: audit as unknown as UpdateDeps['audit'],
    sendEvent: vi.fn(),
    loadSettings: async () => ({ update: { baseUrl: '', autoCheck: false } }) as never,
    ...over,
    saveSettings: async () => {},
    keyringSecret: async () => Buffer.alloc(32, 7),
    now: () => NOW,
    keys: KEYS,
    updater: null as never,
    freeDiskBytes: 10 ** 12,
  };
}

const HOUR = 3_600_000;
const TTL = 30 * 60_000;
const OLD_VERSION = '0.1.0';
const TARGET_VERSION = '0.3.0';
const PKG_SHA = createHash('sha512').update('pkg').digest('base64');

function plantInstalledTxn(dir: string, opts: { expired?: boolean; withResult?: boolean; txnId?: string } = {}) {
  const txnId = opts.txnId ?? 'txn-success';
  const now = Date.now();
  const snapshotPath = join(dir, 'updates', 'snapshots', txnId);
  mkdirSync(snapshotPath, { recursive: true });
  writeFileSync(join(snapshotPath, 'manifest.json'), JSON.stringify({
    schemaVersion: 1, txnId, createdAt: now, files: [], excluded: ['updates'],
  }));
  const record: SentinelRecord = {
    schemaVersion: 1,
    txnId,
    phase: 'watchdog-started',
    fromVersion: OLD_VERSION,
    targetVersion: TARGET_VERSION,
    packageSha512: PKG_SHA,
    artifactPath: join(pendingVersionDir(dir, TARGET_VERSION), NAME),
    installDir: 'D:\\software\\SparkiiPi',
    snapshotPath,
    snapshotManifestPath: join(snapshotPath, 'manifest.json'),
    resultPath: installResultPath(dir),
    watchdogPath: join(dir, 'updates', 'update-watchdog.mjs'),
    createdAt: now - HOUR,
    expiresAt: opts.expired ? now - 1_000 : now + TTL,
    writer: 'main',
  };
  mkdirSync(join(dir, 'updates'), { recursive: true });
  writeFileSync(sentinelPath(dir), JSON.stringify(record, null, 2), 'utf8');
  if (opts.withResult !== false) {
    const result: InstallResultRecord = {
      ok: true,
      exitCode: 0,
      targetVersion: TARGET_VERSION,
      packageSha512: PKG_SHA,
      parentGoneAt: new Date(now).toISOString(),
      spawnedAt: new Date(now).toISOString(),
      writtenAt: new Date(now).toISOString(),
      writer: 'watchdog',
    };
    writeFileSync(installResultPath(dir), JSON.stringify(result, null, 2), 'utf8');
  }
  return { txnId, snapshotPath };
}

let dirs: string[] = [];
beforeEach(() => resetAuditThrottle());
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

describe('P0-4 background scan / abort / B5', () => {
  it('re-hashes same-size tampered bytes even when mtime is restored, deletes package, writes audit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkii-bg-scan-'));
    dirs.push(dir);
    const artifact = Buffer.from('ARTIFACT-BYTES-0123456789-ABCDEF-XYZ');
    const companion = buildCompanion(artifact);
    const vdir = writePending(dir, companion.files);
    const artifactPath = join(vdir, NAME);
    const original = statSync(artifactPath);
    const tampered = Buffer.from(artifact);
    tampered[0] = tampered[0]! ^ 0xff;
    expect(tampered.length).toBe(artifact.length);
    writeFileSync(artifactPath, tampered);
    utimesSync(artifactPath, original.atime, original.mtime);
    const opts = scanOpts();
    const locals = await scanPending(dir, opts);
    expect(locals).toEqual([]);
    expect(existsSync(vdir)).toBe(false);
    expect(opts.audit.append).toHaveBeenCalled();
    const calls = opts.audit.append.mock.calls as Array<[Record<string, unknown>]>;
    const failed = calls.filter((c) => c[0].action === 'update.verify-failed');
    expect(failed.length).toBeGreaterThan(0);
    expect(String(failed.at(-1)![0].payloadSummary)).toContain('ARTIFACT_INVALID');
  });

  it('verifyArtifactBytes returns ABORTED (never ARTIFACT_INVALID) when aborted mid-stream', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkii-bg-abort-'));
    dirs.push(dir);
    const artifact = Buffer.alloc(16 * 1024 * 1024, 0x61);
    const path = join(dir, 'large.bin');
    writeFileSync(path, artifact);
    const sha512 = createHash('sha512').update(artifact).digest('base64');
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 0);
    const result = await verifyArtifactBytes(path, sha512, artifact.length, { signal: controller.signal });
    expect(result).toEqual({ ok: false, reason: 'ABORTED', aborted: true });
    const preAborted = new AbortController();
    preAborted.abort();
    expect(await verifyArtifactBytes(path, sha512, artifact.length, { signal: preAborted.signal }))
      .toEqual({ ok: false, reason: 'ABORTED', aborted: true });
  });

  it('verifyCompanion short-circuits on abort at read/JSON/stream phases without audit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkii-bg-companion-'));
    dirs.push(dir);

    // Read phase: abort in microtask while four readFile promises are pending.
    const small = buildCompanion(Buffer.from('small-artifact-bytes'));
    const vdir1 = writePending(dir, small.files);
    const c1 = new AbortController();
    queueMicrotask(() => c1.abort());
    const opts1 = scanOpts(c1.signal);
    const r1 = await verifyCompanion(vdir1, opts1);
    expect(r1).toMatchObject({ ok: false, reason: 'ABORTED', aborted: true });
    expect(opts1.audit.append).not.toHaveBeenCalled();
    expect(existsSync(vdir1)).toBe(true);

    // JSON parse phase: abort during JSON.parse; no audit, no delete.
    const vdir2 = writePending(dir, small.files);
    const c2 = new AbortController();
    const originalParse = JSON.parse;
    const parseSpy = vi.spyOn(JSON, 'parse').mockImplementation((text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) => {
      c2.abort();
      return originalParse(text, reviver);
    });
    const opts2 = scanOpts(c2.signal);
    const r2 = await verifyCompanion(vdir2, opts2);
    parseSpy.mockRestore();
    expect(r2).toMatchObject({ ok: false, reason: 'ABORTED', aborted: true });
    expect(opts2.audit.append).not.toHaveBeenCalled();
    expect(existsSync(vdir2)).toBe(true);

    // Stream/sha512 phase: abort while hashing the artifact; no audit, no delete.
    const big = buildCompanion(Buffer.alloc(16 * 1024 * 1024, 0x62));
    const vdir3 = writePending(dir, big.files);
    const c3 = new AbortController();
    setTimeout(() => c3.abort(), 0);
    const opts3 = scanOpts(c3.signal);
    const r3 = await verifyCompanion(vdir3, opts3);
    expect(r3).toMatchObject({ ok: false, reason: 'ABORTED', aborted: true });
    expect(opts3.audit.append).not.toHaveBeenCalled();
    expect(existsSync(vdir3)).toBe(true);
  });

  it('scanPending abort keeps the pending package and writes no verify-failed audit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkii-bg-scan-abort-'));
    dirs.push(dir);
    const big = buildCompanion(Buffer.alloc(16 * 1024 * 1024, 0x63));
    const vdir = writePending(dir, big.files);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 0);
    const opts = scanOpts(controller.signal);
    const locals = await scanPending(dir, opts);
    expect(locals).toEqual([]);
    expect(existsSync(vdir)).toBe(true);
    expect(opts.audit.append).not.toHaveBeenCalled();
  });

  it('whenReady waits for the single-flight startupScan; getState waits for ready; shutdown aborts without delete/audit/state', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkii-bg-service-'));
    dirs.push(dir);
    const big = buildCompanion(Buffer.alloc(16 * 1024 * 1024, 0x64));
    writePending(dir, big.files);
    const audit = { append: vi.fn(async () => ({})) };
    const svc = initUpdateService(serviceDeps(dir, audit));

    const scan = svc.startupScan();
    expect(svc.startupScan()).toBe(scan);
    let readySettled = false;
    const ready = svc.whenReady().then(() => { readySettled = true; });
    let stateSettled = false;
    const statePromise = svc.getState().then((state) => { stateSettled = true; return state; });
    await Promise.resolve();
    expect(readySettled).toBe(false);
    expect(stateSettled).toBe(false);
    await scan;
    await ready;
    expect(readySettled).toBe(true);
    await expect(svc.whenReady()).resolves.toBeUndefined();
    const state = await statePromise;
    expect(stateSettled).toBe(true);
    expect(state.local?.version).toBe(VERSION);
    expect(state.phase).toBe('readyToInstall');

    // New instance: abort during scan via shutdown; package stays, no audit, no state write, whenReady settles.
    const dir2 = mkdtempSync(join(tmpdir(), 'sparkii-bg-service-abort-'));
    dirs.push(dir2);
    const big2 = buildCompanion(Buffer.alloc(16 * 1024 * 1024, 0x65));
    const vdir2 = writePending(dir2, big2.files);
    const audit2 = { append: vi.fn(async () => ({})) };
    const svc2 = initUpdateService(serviceDeps(dir2, audit2));
    const scan2 = svc2.startupScan();
    const shutdown = svc2.shutdown();
    await expect(Promise.all([scan2.catch(() => undefined), shutdown])).resolves.toBeDefined();
    await expect(svc2.whenReady()).resolves.toBeUndefined();
    expect(existsSync(vdir2)).toBe(true);
    expect(existsSync(stateFilePath(dir2))).toBe(false);
    expect(audit2.append.mock.calls.some((c) => (c[0] as { action?: string }).action === 'update.verify-failed')).toBe(false);

    // Next instance rescans completely and succeeds.
    const audit3 = { append: vi.fn(async () => ({})) };
    const svc3 = initUpdateService(serviceDeps(dir2, audit3));
    await svc3.startupScan();
    const state3 = await svc3.getState();
    expect(state3.local?.version).toBe(VERSION);
    expect(state3.phase).toBe('readyToInstall');
    expect(existsSync(vdir2)).toBe(true);
  });

  it('index/ipc fast init + whenReady gate source contract', () => {
    const desktopRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
    const repoRoot = join(desktopRoot, '..', '..');
    const index = readFileSync(join(repoRoot, 'apps/desktop/electron/main/index.ts'), 'utf8');
    expect(index).toContain('updateService = initUpdateService(deps)');
    expect(index).not.toContain('await updateService.startupScan()');
    expect(index).toContain('void scanService.startupScan().catch');
    expect(index).toContain('whenReady().then');
    expect(index).toContain('update startup scan failed');
    const ipc = readIpcSource();
    expect(ipc).toContain('await s.whenReady()');
    expect(ipc).toContain("ipcMain.handle('sparkii:getAppVersion', withUpdateService(");
    expect(ipc).toContain('whenReady(): Promise<void>');
  });
});

describe('P0-4 B2 verifyStartupWith abort + state commit atomicity', () => {
  it('pre-aborted verifyStartupWith returns ABORTED without deleting or auditing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkii-b2-pre-'));
    dirs.push(dir);
    const { snapshotPath } = plantInstalledTxn(dir);
    const controller = new AbortController();
    controller.abort();
    const audit = { append: vi.fn(async () => ({})) };
    const verdict = await verifyStartupWith(dir, TARGET_VERSION, { audit, signal: controller.signal });
    expect(verdict).toMatchObject({ ok: false, pending: true, reason: 'ABORTED', aborted: true });
    expect(existsSync(sentinelPath(dir))).toBe(true);
    expect(existsSync(installResultPath(dir))).toBe(true);
    expect(existsSync(snapshotPath)).toBe(true);
    expect(existsSync(auditChainPath(dir))).toBe(false);
    expect(audit.append).not.toHaveBeenCalled();
  });

  it('abort during sentinel/result read (JSON parse) returns ABORTED with no side effects', async () => {
    for (const abortAt of [1, 2]) {
      const dir = mkdtempSync(join(tmpdir(), `sparkii-b2-read-${abortAt}-`));
      dirs.push(dir);
      const { snapshotPath } = plantInstalledTxn(dir);
      const controller = new AbortController();
      const originalParse = JSON.parse;
      let parseCalls = 0;
      const spy = vi.spyOn(JSON, 'parse').mockImplementation((text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) => {
        const parsed = originalParse(text, reviver);
        parseCalls += 1;
        if (parseCalls === abortAt) controller.abort();
        return parsed;
      });
      const audit = { append: vi.fn(async () => ({})) };
      const verdict = await verifyStartupWith(dir, TARGET_VERSION, { audit, signal: controller.signal });
      spy.mockRestore();
      expect(verdict).toMatchObject({ reason: 'ABORTED', aborted: true, pending: true });
      expect(existsSync(sentinelPath(dir))).toBe(true);
      expect(existsSync(installResultPath(dir))).toBe(true);
      expect(existsSync(snapshotPath)).toBe(true);
      expect(existsSync(auditChainPath(dir))).toBe(false);
      expect(audit.append).not.toHaveBeenCalled();
    }
  });

  it('abort during success-prune audit preserves sentinel/result and skips completed audit/chain', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkii-b2-prune-audit-'));
    dirs.push(dir);
    const { snapshotPath } = plantInstalledTxn(dir);
    const controller = new AbortController();
    const audit = {
      append: vi.fn(async () => {
        if (audit.append.mock.calls.length === 1) controller.abort();
        return {};
      }),
    };
    const verdict = await verifyStartupWith(dir, TARGET_VERSION, { audit, signal: controller.signal });
    expect(verdict).toMatchObject({ reason: 'ABORTED', aborted: true });
    expect(existsSync(sentinelPath(dir))).toBe(true);
    expect(existsSync(installResultPath(dir))).toBe(true);
    expect(existsSync(snapshotPath)).toBe(true);
    expect(existsSync(auditChainPath(dir))).toBe(false);
    const actions = (audit.append.mock.calls as Array<[Record<string, unknown>]>).map((c) => c[0].action);
    expect(actions).not.toContain('update.completed');
    expect(audit.append).toHaveBeenCalledTimes(1);
  });

  it('abort at prune entry leaves snapshots/sentinel/result intact with zero audit/chain', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkii-b2-prune-entry-'));
    dirs.push(dir);
    const { snapshotPath } = plantInstalledTxn(dir);
    let reads = 0;
    const signal = {
      get aborted() { reads += 1; return reads >= 5; },
    } as unknown as AbortSignal;
    const audit = { append: vi.fn(async () => ({})) };
    const verdict = await verifyStartupWith(dir, TARGET_VERSION, { audit, signal, keep: 0 });
    expect(verdict).toMatchObject({ reason: 'ABORTED', aborted: true });
    expect(existsSync(sentinelPath(dir))).toBe(true);
    expect(existsSync(installResultPath(dir))).toBe(true);
    expect(existsSync(snapshotPath)).toBe(true);
    expect(existsSync(auditChainPath(dir))).toBe(false);
    expect(audit.append).not.toHaveBeenCalled();
  });

  it('expired branch abort during prune preserves sentinel and writes no chain', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkii-b2-expired-'));
    dirs.push(dir);
    plantInstalledTxn(dir, { expired: true, withResult: false });
    const controller = new AbortController();
    const audit = {
      append: vi.fn(async () => {
        if (audit.append.mock.calls.length === 1) controller.abort();
        return {};
      }),
    };
    const verdict = await verifyStartupWith(dir, OLD_VERSION, { audit, signal: controller.signal });
    expect(verdict).toMatchObject({ reason: 'ABORTED', aborted: true });
    expect(existsSync(sentinelPath(dir))).toBe(true);
    expect(existsSync(auditChainPath(dir))).toBe(false);
    expect(audit.append).toHaveBeenCalledTimes(1);
  });

  it('startupScan abort injected during verifyStartupWith leaves txn records/chain/state untouched; next instance rescans', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkii-b2-service-'));
    dirs.push(dir);
    plantInstalledTxn(dir);
    const sendEvent = vi.fn();
    const holder: { svc?: ReturnType<typeof initUpdateService> } = {};
    const audit = {
      append: vi.fn(async () => {
        if (audit.append.mock.calls.length === 1) void holder.svc?.shutdown();
        return {};
      }),
    };
    const svc = initUpdateService(serviceDeps(dir, audit, {
      currentVersion: TARGET_VERSION,
      sendEvent,
      loadSettings: async () => ({ update: { baseUrl: '', autoCheck: true } }) as never,
    }));
    holder.svc = svc;
    await svc.startupScan();
    await expect(svc.whenReady()).resolves.toBeUndefined();
    expect(existsSync(sentinelPath(dir))).toBe(true);
    expect(existsSync(installResultPath(dir))).toBe(true);
    expect(existsSync(auditChainPath(dir))).toBe(false);
    const actions = (audit.append.mock.calls as Array<[Record<string, unknown>]>).map((c) => c[0].action);
    expect(actions).not.toContain('update.completed');
    expect(sendEvent).not.toHaveBeenCalled();
    const state = await svc.getState();
    expect(state.local).toBeNull();
    expect(state.phase).toBe('idle');

    // A fresh instance rescans completely and cleans the completed txn.
    const audit2 = { append: vi.fn(async () => ({})) };
    const svc2 = initUpdateService(serviceDeps(dir, audit2, { currentVersion: TARGET_VERSION }));
    await svc2.startupScan();
    expect(existsSync(sentinelPath(dir))).toBe(false);
    expect(existsSync(installResultPath(dir))).toBe(false);
    const completed = (audit2.append.mock.calls as Array<[Record<string, unknown>]>).some((c) => c[0].action === 'update.completed');
    expect(completed).toBe(true);
  });

  it('mirror abort before enforceFloorFromMirror write prevents state rebuild/audit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkii-b2-mirror-'));
    dirs.push(dir);
    const holder: { svc?: ReturnType<typeof initUpdateService> } = {};
    const audit = { append: vi.fn(async () => ({})) };
    const svc = initUpdateService(serviceDeps(dir, audit, {
      currentVersion: TARGET_VERSION,
      seqMirror: {
        read: async () => {
          void holder.svc?.shutdown();
          return { sequence: 5, nonce: 'mirror-nonce' };
        },
        write: async () => {},
      },
    }));
    holder.svc = svc;
    await svc.startupScan();
    expect(existsSync(stateFilePath(dir))).toBe(false);
    expect(audit.append).not.toHaveBeenCalled();
  });

  it('B1: startupScan in-flight logout during verify discards stale auth/baseUrl/local/phase and emits nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkii-b1-logout-'));
    dirs.push(dir);
    plantInstalledTxn(dir);
    const session = { baseUrl: 'https://old.example', ticket: 'spk_old_ticket', loggedIn: true };
    let enteredResolve!: () => void;
    let releaseAudit!: () => void;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    const gate = new Promise<void>((resolve) => { releaseAudit = resolve; });
    let firstAudit = true;
    const audit = {
      append: vi.fn(async () => {
        if (firstAudit) {
          firstAudit = false;
          enteredResolve();
          await gate;
        }
        return {};
      }),
    };
    const sendEvent = vi.fn();
    const svc = initUpdateService(serviceDeps(dir, audit, {
      currentVersion: TARGET_VERSION,
      sendEvent,
      loadSettings: async () => ({ platform: { baseUrl: session.baseUrl }, update: {} }) as never,
      isPlatformLoggedIn: () => session.loggedIn,
      getPlatformUpdateAuth: () => (session.loggedIn && session.ticket
        ? { origin: session.baseUrl, ticket: session.ticket } : null),
    }));
    const scan = svc.startupScan();
    await entered;
    session.loggedIn = false;
    session.ticket = '';
    expect(await svc.onPlatformSessionChanged()).toBe(true);
    const emitsAfterSwitch = sendEvent.mock.calls.length;
    expect(emitsAfterSwitch).toBe(1);
    const stateAtSwitch = sendEvent.mock.calls.at(-1)?.[1] as Record<string, unknown>;
    expect(stateAtSwitch).toMatchObject({ authState: 'logged_out', baseUrl: null });
    releaseAudit();
    await scan;
    await expect(svc.whenReady()).resolves.toBeUndefined();
    // Stale scan must not emit/overwrite the new logged_out session state.
    expect(sendEvent.mock.calls.length).toBe(emitsAfterSwitch);
    const state = await svc.getState();
    expect(state.authState).toBe('logged_out');
    expect(state.baseUrl).toBeNull();
    expect(state.remote).toBeNull();
    expect(state.local).toBeNull();
    expect(state.phase).toBe('idle');
    expect(state.stateTampered).toBe(false);
  });

  it('B1: startupScan in-flight account switch during verify never overwrites new origin/auth state or emits', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkii-b1-switch-'));
    dirs.push(dir);
    plantInstalledTxn(dir);
    const session = {
      baseUrl: 'https://old.example', ticket: 'spk_old_ticket', loggedIn: true,
      oldOrigin: 'https://old.example', newOrigin: 'https://new.example',
    };
    let enteredResolve!: () => void;
    let releaseAudit!: () => void;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    const gate = new Promise<void>((resolve) => { releaseAudit = resolve; });
    let firstAudit = true;
    const audit = {
      append: vi.fn(async () => {
        if (firstAudit) {
          firstAudit = false;
          enteredResolve();
          await gate;
        }
        return {};
      }),
    };
    const sendEvent = vi.fn();
    const svc = initUpdateService(serviceDeps(dir, audit, {
      currentVersion: TARGET_VERSION,
      sendEvent,
      loadSettings: async () => ({ platform: { baseUrl: session.baseUrl }, update: {} }) as never,
      isPlatformLoggedIn: () => session.loggedIn,
      getPlatformUpdateAuth: () => (session.loggedIn && session.ticket
        ? { origin: session.baseUrl, ticket: session.ticket } : null),
    }));
    const scan = svc.startupScan();
    await entered;
    session.baseUrl = session.newOrigin;
    session.ticket = 'spk_new_ticket';
    expect(await svc.onPlatformSessionChanged()).toBe(true);
    const emitsAfterSwitch = sendEvent.mock.calls.length;
    expect(emitsAfterSwitch).toBe(1);
    releaseAudit();
    await scan;
    await expect(svc.whenReady()).resolves.toBeUndefined();
    expect(sendEvent.mock.calls.length).toBe(emitsAfterSwitch);
    const state = await svc.getState();
    expect(state.authState).toBe('ok');
    expect(state.baseUrl).toBe('https://new.example/sparkii-updates/');
    expect(state.remote).toBeNull();
    expect(state.local).toBeNull();
    expect(state.phase).toBe('idle');
  });

  it('B2: startupScan ABORTED during verify with non-ok live auth must not mutate authState', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkii-b2-authstate-'));
    dirs.push(dir);
    plantInstalledTxn(dir);
    let enteredResolve!: () => void;
    let releaseAudit!: () => void;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    const gate = new Promise<void>((resolve) => { releaseAudit = resolve; });
    let firstAudit = true;
    const audit = {
      append: vi.fn(async () => {
        if (firstAudit) {
          firstAudit = false;
          enteredResolve();
          await gate;
        }
        return {};
      }),
    };
    const sendEvent = vi.fn();
    const svc = initUpdateService(serviceDeps(dir, audit, {
      currentVersion: TARGET_VERSION,
      sendEvent,
      loadSettings: async () => ({ platform: { baseUrl: 'https://old.example' }, update: {} }) as never,
      isPlatformLoggedIn: () => false,
      getPlatformUpdateAuth: () => null,
    }));
    const scan = svc.startupScan();
    await entered;
    const shutdownPromise = svc.shutdown();
    releaseAudit();
    await scan;
    await shutdownPromise;
    await expect(svc.whenReady()).resolves.toBeUndefined();
    expect(sendEvent).not.toHaveBeenCalled();
    // skipUpdate emits the in-memory state without refreshing authState from settings.
    await expect(svc.skipUpdate({ version: '0.0.1' })).resolves.toMatchObject({ ok: true });
    const emitted = sendEvent.mock.calls.at(-1)?.[1] as Record<string, unknown>;
    expect(emitted.authState).toBe('ok');
    expect(emitted.stateTampered).toBe(false);
  });

  it('B3: mirror state-deleted abort during verify does not latch tamper; completed scan still latches STATE_TAMPERED', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkii-b3-abort-'));
    dirs.push(dir);
    plantInstalledTxn(dir);
    let calls = 0;
    let enteredResolve!: () => void;
    let releaseAudit!: () => void;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    const gate = new Promise<void>((resolve) => { releaseAudit = resolve; });
    const audit = {
      append: vi.fn(async () => {
        calls += 1;
        if (calls === 2) {
          enteredResolve();
          await gate;
        }
        return {};
      }),
    };
    const svc = initUpdateService(serviceDeps(dir, audit, {
      currentVersion: TARGET_VERSION,
      seqMirror: {
        read: async () => ({ sequence: 5, nonce: 'mirror-nonce' }),
        write: async () => {},
      },
    }));
    const scan = svc.startupScan();
    await entered;
    const shutdownPromise = svc.shutdown();
    releaseAudit();
    await scan;
    await shutdownPromise;
    await expect(svc.whenReady()).resolves.toBeUndefined();
    expect((await svc.getState()).stateTampered).toBe(false);
    const next = await svc.checkForUpdate(true);
    expect(next.reason).not.toBe('STATE_TAMPERED');
    expect(next).toMatchObject({ ok: false, reason: 'NO_BASE_URL' });

    // Non-aborted completion must still latch STATE_TAMPERED for a deleted state file.
    const dir2 = mkdtempSync(join(tmpdir(), 'sparkii-b3-complete-'));
    dirs.push(dir2);
    plantInstalledTxn(dir2);
    const audit2 = { append: vi.fn(async () => ({})) };
    const svc2 = initUpdateService(serviceDeps(dir2, audit2, {
      currentVersion: TARGET_VERSION,
      seqMirror: {
        read: async () => ({ sequence: 5, nonce: 'mirror-nonce' }),
        write: async () => {},
      },
    }));
    await svc2.startupScan();
    expect((await svc2.getState()).stateTampered).toBe(true);
    expect(await svc2.checkForUpdate(true)).toMatchObject({ ok: false, reason: 'STATE_TAMPERED' });
  });

});
