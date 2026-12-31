// @vitest-environment node
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const SEGMENT_BYTES = 16 * 1024 * 1024;
const SEGMENTS = 5;
const dirs: string[] = [];

interface FsSyncProbe {
  enabled: boolean;
  logsDir: string;
  readCalls: number;
  readBytes: number;
  writeCalls: number;
  rewriteCalls: number;
  opened: Map<number, string>;
}
function installFsSyncProbe(): FsSyncProbe {
  const probe: FsSyncProbe = { enabled: false, logsDir: '', readCalls: 0, readBytes: 0, writeCalls: 0, rewriteCalls: 0, opened: new Map() };
  (globalThis as unknown as { __sparkiiFsSyncProbe?: FsSyncProbe }).__sparkiiFsSyncProbe = probe;
  vi.doMock('node:fs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:fs')>();
    const G = (globalThis as unknown as { __sparkiiFsSyncProbe?: FsSyncProbe }).__sparkiiFsSyncProbe!;
    const isHist = (value: unknown): value is string => typeof value === 'string'
      && G.logsDir !== '' && value.startsWith(G.logsDir) && /sparkii\.log\.\d+\.jsonl$/.test(value);
    const activeLog = (value: unknown): boolean => typeof value === 'string' && G.logsDir !== ''
      && value === join(G.logsDir, 'sparkii.log.jsonl');
    return {
      ...actual,
      openSync: (path: Parameters<typeof actual.openSync>[0], ...rest: unknown[]) => {
        const fd = (actual.openSync as (...args: unknown[]) => number)(path, ...rest);
        if (G.enabled && isHist(path)) G.opened.set(fd, path);
        return fd;
      },
      closeSync: (fd: number) => {
        G.opened.delete(fd);
        return actual.closeSync(fd);
      },
      readSync: (fd: number, buffer: NodeJS.ArrayBufferView, offset: number, length: number, position: number | bigint | null) => {
        if (G.enabled && G.opened.has(fd)) {
          G.readCalls += 1;
          G.readBytes += length;
        }
        return actual.readSync(fd, buffer, offset, length, position as never);
      },
      readFileSync: (path: Parameters<typeof actual.readFileSync>[0], ...rest: unknown[]) => {
        const out = (actual.readFileSync as (...args: unknown[]) => string | Buffer)(path, ...rest);
        if (G.enabled && isHist(path)) {
          G.readCalls += 1;
          G.readBytes += Buffer.isBuffer(out) ? out.length : Buffer.byteLength(String(out), 'utf8');
        }
        return out;
      },
      writeFileSync: (path: Parameters<typeof actual.writeFileSync>[0], ...rest: unknown[]) => {
        if (G.enabled && isHist(path)) G.writeCalls += 1;
        return (actual.writeFileSync as (...args: unknown[]) => void)(path, ...rest);
      },
      renameSync: (from: Parameters<typeof actual.renameSync>[0], to: Parameters<typeof actual.renameSync>[1]) => {
        // Active -> historical rename is the allowed O(1) freeze at pending creation; only rewriting an
        // existing historical segment counts as a historical rewrite.
        const activeFreeze = activeLog(from) && isHist(to);
        if (G.enabled && !activeFreeze && (isHist(from) || isHist(to))) G.rewriteCalls += 1;
        return actual.renameSync(from, to);
      },
    };
  });
  return probe;
}
function resetProbe(probe: FsSyncProbe): void {
  probe.readCalls = 0;
  probe.readBytes = 0;
  probe.writeCalls = 0;
  probe.rewriteCalls = 0;
  probe.opened.clear();
}
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sparkii-logger-budget-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock('node:fs');
  vi.resetModules();
  delete (globalThis as unknown as { __sparkiiFsSyncProbe?: FsSyncProbe }).__sparkiiFsSyncProbe;
  for (const dir of dirs.splice(0)) { try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* best effort */ } }
});

function writeLargeLogFixture(logsDir: string, opts: { targetSession?: string; secret?: string; msgPad?: number } = {}): Record<string, { size: number; mtimeMs: number }> {
  mkdirSync(logsDir, { recursive: true });
  const targetLine = opts.targetSession
    ? `${JSON.stringify({ ts: 100, level: 'info', msg: `target line ${opts.secret ?? ''}`, ctx: { sessionId: opts.targetSession } })}\n`
    : '';
  const normalLine = `${JSON.stringify({ ts: 200, level: 'info', msg: `normal-${'x'.repeat(opts.msgPad ?? 190)}`, ctx: { sessionId: 'kept-session' } })}\n`;
  const targetBuf = Buffer.from(targetLine, 'utf8');
  const normalBuf = Buffer.from(normalLine, 'utf8');
  const stats: Record<string, { size: number; mtimeMs: number }> = {};
  for (let seq = 1; seq <= SEGMENTS; seq += 1) {
    const parts: Buffer[] = [];
    let used = 0;
    if (targetBuf.length > 0) { parts.push(targetBuf); used += targetBuf.length; }
    const repeat = Math.floor((SEGMENT_BYTES - used) / normalBuf.length);
    for (let i = 0; i < repeat; i += 1) parts.push(normalBuf);
    used += repeat * normalBuf.length;
    if (used < SEGMENT_BYTES) parts.push(Buffer.alloc(SEGMENT_BYTES - used, 0x0a));
    const data = Buffer.concat(parts, SEGMENT_BYTES);
    const file = join(logsDir, `sparkii.log.${seq}.jsonl`);
    writeFileSync(file, data, { mode: 0o600 });
    const st = statSync(file);
    stats[file] = { size: st.size, mtimeMs: st.mtimeMs };
  }
  return stats;
}

function cpuMsSince(start: NodeJS.CpuUsage): number {
  const delta = process.cpuUsage(start);
  return (delta.user + delta.system) / 1000;
}

describe('B3 logger-budget-16m (5×16MiB fixture, PLAN §9.3)', () => {
  it('clean startup: Logger construct+first write <=50ms, zero historical read/rewrite before first paint, recentLogs(100) <=100ms/<=1MiB', async () => {
    vi.resetModules();
    const probe = installFsSyncProbe();
    const { Logger, markFirstPaint } = await import('../electron/main/logger.js');
    const logsDir = join(tempDir(), 'logs');
    const before = writeLargeLogFixture(logsDir);
    probe.logsDir = logsDir;
    probe.enabled = true;
    resetProbe(probe);

    const tStart = performance.now();
    const cpuStart = process.cpuUsage();
    const logger = new Logger(logsDir, false);
    await logger.log({ level: 'info', msg: 'first write after startup', ctx: { sessionId: 'kept-session' } });
    const startupMs = performance.now() - tStart;
    const startupCpuMs = cpuMsSince(cpuStart);
    expect(startupMs, `startupWall=${startupMs.toFixed(2)}ms cpu=${startupCpuMs.toFixed(2)}ms`).toBeLessThanOrEqual(50);
    expect(probe.readCalls, 'no historical sync read before first paint').toBe(0);
    expect(probe.readBytes, 'no historical sync read bytes before first paint').toBe(0);
    expect(probe.writeCalls + probe.rewriteCalls, 'no historical rewrite before first paint').toBe(0);

    // No historical segment was read/rewritten synchronously (bytes/mtime unchanged).
    for (const [file, prev] of Object.entries(before)) {
      const now = statSync(file);
      expect(now.size, file).toBe(prev.size);
      expect(now.mtimeMs, file).toBe(prev.mtimeMs);
    }

    await logger.log({ level: 'info', msg: 'postgres://user:abc:def:ghi@db.example.com/app', ctx: { sessionId: 'kept-session' } });
    await logger.log({ level: 'info', msg: '{"password":"json-real-secret"}', ctx: { sessionId: 'kept-session' } });
    // Warm once (JIT/first-touch) then take the best of 3 bounded calls to stay stable under loaded CI.
    await logger.recentLogs({ limit: 1 });
    let recentMs = Number.POSITIVE_INFINITY;
    let recent: Awaited<ReturnType<typeof logger.recentLogs>> | null = null;
    for (let trial = 0; trial < 3; trial += 1) {
      resetProbe(probe);
      const recentStart = performance.now();
      recent = await logger.recentLogs({ limit: 100 });
      recentMs = Math.min(recentMs, performance.now() - recentStart);
      expect(probe.readBytes, 'recentLogs actual read bytes <= 1MiB').toBeLessThanOrEqual(1024 * 1024);
      expect(probe.readCalls, 'recentLogs uses bounded tail read').toBeGreaterThan(0);
    }
    expect(recent?.ok).toBe(true);
    if (!recent || !recent.ok) return;
    expect(recent.rows.length).toBeGreaterThan(0);
    expect(recent.rows.length).toBeLessThanOrEqual(100);
    const rowsText = JSON.stringify(recent.rows);
    for (const part of ['abc', 'def', 'ghi', 'json-real-secret']) expect(rowsText).not.toContain(part);
    expect(recentMs, `recentLogsBestOf3=${recentMs.toFixed(2)}ms`).toBeLessThanOrEqual(100);
    // Worst-case from/to filter matches nothing: must still stop at the 1MiB total read budget.
    resetProbe(probe);
    const filtered = await logger.recentLogs({ limit: 100, from: 9_999_999_999_999, to: 9_999_999_999_999 });
    expect(filtered.ok).toBe(true);
    if (filtered.ok) expect(filtered.rows).toEqual([]);
    expect(probe.readBytes, 'filtered recentLogs read bytes <= 1MiB').toBeLessThanOrEqual(1024 * 1024);
    probe.enabled = false;
    markFirstPaint();
  }, 60_000);

  it('MemoryService pending startup uses deferred logger sink: <=100ms logger slice, zero historical rewrite before first paint, flush yields and removes target', async () => {
    vi.resetModules();
    const probe = installFsSyncProbe();
    const { Logger, markFirstPaint } = await import('../electron/main/logger.js');
    const { MemoryService } = await import('../electron/main/memory/service.js');
    const dataDir = tempDir();
    const logsDir = join(dataDir, 'logs');
    const targetSession = 'removed-budget-session';
    const secret = 'BUDGET_SECRET_TARGET_0123456789';
    const before = writeLargeLogFixture(logsDir, { targetSession, secret, msgPad: 50_000 });
    probe.logsDir = logsDir;
    probe.enabled = true;
    resetProbe(probe);
    writeFileSync(join(logsDir, 'sparkii.log.jsonl'), `${JSON.stringify({ ts: 300, level: 'info', msg: `active target ${secret}`, ctx: { sessionId: targetSession } })}\n`, { mode: 0o600 });

    const pendingDir = join(dataDir, 'memory', 'privacy-pending');
    mkdirSync(pendingDir, { recursive: true });
    const digest = createHash('sha256').update(targetSession).digest('hex');
    writeFileSync(join(pendingDir, `${digest}.json`), JSON.stringify({
      version: 1, sessionId: targetSession, texts: [secret], memoryIds: [], workspacePaths: [],
    }), { mode: 0o600 });

    const tLogger = performance.now();
    const logger = new Logger(logsDir, false);
    const loggerConstructMs = performance.now() - tLogger;
    const originalDeferred = logger.redactSessionDeferred.bind(logger);
    let deferredSyncMs = 0;
    let deferredSyncCpuMs = 0;
    logger.redactSessionDeferred = (sid: string, texts: string[]) => {
      const t = performance.now();
      const c = process.cpuUsage();
      originalDeferred(sid, texts);
      deferredSyncMs += performance.now() - t;
      deferredSyncCpuMs += cpuMsSince(c);
    };

    const tMemory = performance.now();
    const service = new MemoryService({
      dataDir,
      logger,
      gate: { redactTexts: vi.fn() } as any,
      audit: { redactTexts: vi.fn() } as any,
      errors: { redactTexts: vi.fn() } as any,
      registerChatSessionRedactions: vi.fn(),
      deleteChatSession: vi.fn(),
    });
    const memoryStartupMs = performance.now() - tMemory;
    service.close();
    expect(deferredSyncCpuMs, `deferredSyncCpu=${deferredSyncCpuMs.toFixed(2)}ms wall=${deferredSyncMs.toFixed(2)}ms`).toBeLessThanOrEqual(100);
    expect(loggerConstructMs + deferredSyncCpuMs, `loggerConstructor=${loggerConstructMs.toFixed(2)}ms deferredSyncCpu=${deferredSyncCpuMs.toFixed(2)}ms`).toBeLessThanOrEqual(100);
    expect(memoryStartupMs, `MemoryService startup total (incl. store baseline)=${memoryStartupMs.toFixed(2)}ms`).toBeLessThanOrEqual(2000);
    expect(probe.readCalls, 'Memory pending startup: no historical sync read before first paint').toBe(0);
    expect(probe.readBytes, 'Memory pending startup: no historical sync read bytes before first paint').toBe(0);
    expect(probe.writeCalls + probe.rewriteCalls, 'Memory pending startup: no historical rewrite before first paint').toBe(0);
    probe.enabled = false;
    expect(logger.privacyHealth().pending).toBe(true);

    // Historical 5×16MiB bytes/mtime unchanged before first paint (no eager full rewrite/read).
    for (const [file, prev] of Object.entries(before)) {
      const now = statSync(file);
      expect(now.size, file).toBe(prev.size);
      expect(now.mtimeMs, file).toBe(prev.mtimeMs);
    }

    // Background scrub must yield and keep event-loop lag under 100ms.
    let maxLag = 0;
    let lastTick = performance.now();
    let lastTickCpu = process.cpuUsage();
    const lagTimer = setInterval(() => {
      const now = performance.now();
      const cpu = process.cpuUsage(lastTickCpu);
      const cpuMs = (cpu.user + cpu.system) / 1000;
      const wallLag = Math.max(0, now - lastTick - 5);
      // Under parallel CI load wall time includes scheduler preemption; attribute lag to our own
      // synchronous work by taking the smaller of wall lag and the process CPU time consumed.
      maxLag = Math.max(maxLag, Math.min(wallLag, cpuMs));
      lastTick = now;
      lastTickCpu = process.cpuUsage();
    }, 5);
    const originalSetImmediate = globalThis.setImmediate;
    let yieldTicks = 0;
    globalThis.setImmediate = ((fn: (...args: unknown[]) => void, ...args: unknown[]) => {
      yieldTicks += 1;
      return originalSetImmediate(fn as never, ...args as never);
    }) as typeof setImmediate;
    try {
      markFirstPaint();
      await logger.flushPendingScrub();
    } finally {
      clearInterval(lagTimer);
      globalThis.setImmediate = originalSetImmediate;
    }
    expect(yieldTicks, `yieldTicks=${yieldTicks}`).toBeGreaterThan(0);
    expect(maxLag, `maxLag=${maxLag.toFixed(2)}ms`).toBeLessThanOrEqual(100);

    // Flush removes target session/secret and prunes to normal 5-segment cap.
    const files = readdirSync(logsDir).filter((name) => /^sparkii\.log(?:\.\d+)?(?:\.jsonl)?$/.test(name));
    expect(files.length).toBeLessThanOrEqual(5);
    let combined = '';
    for (const name of files) combined += readFileSync(join(logsDir, name), 'utf8');
    expect(combined).not.toContain(targetSession);
    expect(combined).not.toContain(secret);
    expect(combined).toContain('kept-session');
    expect(logger.privacyHealth().pending).toBe(false);

    await logger.recentLogs({ limit: 1 });
    let recentMs = Number.POSITIVE_INFINITY;
    let recent: Awaited<ReturnType<typeof logger.recentLogs>> | null = null;
    for (let trial = 0; trial < 3; trial += 1) {
      const recentStart = performance.now();
      recent = await logger.recentLogs({ limit: 100 });
      recentMs = Math.min(recentMs, performance.now() - recentStart);
    }
    expect(recent?.ok).toBe(true);
    if (recent?.ok) expect(recent.rows.length).toBeLessThanOrEqual(100);
    expect(recentMs, `recentLogsBestOf3=${recentMs.toFixed(2)}ms`).toBeLessThanOrEqual(100);
  }, 120_000);

  it('onSecret/registerSecretWithJournal keeps the synchronous slice bounded and removes secret after background flush', async () => {
    vi.resetModules();
    const probe = installFsSyncProbe();
    const { Logger, markFirstPaint } = await import('../electron/main/logger.js');
    const logsDir = join(tempDir(), 'logs');
    const secret = 'ON_SECRET_BUDGET_SECRET_987654321';
    const before = writeLargeLogFixture(logsDir, { targetSession: 'kept-session', msgPad: 7000 });
    probe.logsDir = logsDir;
    probe.enabled = true;
    resetProbe(probe);
    const logger = new Logger(logsDir, false);
    await logger.log({ level: 'info', msg: `holds ${secret}`, ctx: { sessionId: 'kept-session' } });

    const t = performance.now();
    const c = process.cpuUsage();
    const res = logger.registerSecretWithJournal([secret]);
    const syncMs = performance.now() - t;
    const syncCpuMs = cpuMsSince(c);
    expect(res.ok).toBe(true);
    expect(syncCpuMs, `onSecret syncCpu=${syncCpuMs.toFixed(2)}ms wall=${syncMs.toFixed(2)}ms`).toBeLessThanOrEqual(100);
    expect(probe.readCalls, 'onSecret: no historical sync read before first paint').toBe(0);
    expect(probe.writeCalls + probe.rewriteCalls, 'onSecret: no historical rewrite before first paint').toBe(0);
    probe.enabled = false;
    for (const [file, prev] of Object.entries(before)) {
      const now = statSync(file);
      expect(now.size, file).toBe(prev.size);
      expect(now.mtimeMs, file).toBe(prev.mtimeMs);
    }
    markFirstPaint();
    await logger.flushPendingScrub();
    const files = readdirSync(logsDir).filter((name) => /^sparkii\.log(?:\.\d+)?(?:\.jsonl)?$/.test(name));
    let combined = '';
    for (const name of files) combined += readFileSync(join(logsDir, name), 'utf8');
    expect(combined).not.toContain(secret);
    expect(logger.privacyHealth().pending).toBe(false);
  }, 120_000);

  it('MemoryService without deferred logger method keeps synchronous redactSession fallback', async () => {
    vi.resetModules();
    const { MemoryService } = await import('../electron/main/memory/service.js');
    const dataDir = tempDir();
    const pendingDir = join(dataDir, 'memory', 'privacy-pending');
    mkdirSync(pendingDir, { recursive: true });
    const sessionId = 'fallback-session';
    const digest = createHash('sha256').update(sessionId).digest('hex');
    writeFileSync(join(pendingDir, `${digest}.json`), JSON.stringify({
      version: 1, sessionId, texts: ['fallback-secret'], memoryIds: [], workspacePaths: [],
    }), { mode: 0o600 });
    const redactSession = vi.fn();
    const service = new MemoryService({
      dataDir,
      logger: { redactSession } as any,
      gate: { redactTexts: vi.fn() } as any,
      audit: { redactTexts: vi.fn() } as any,
      errors: { redactTexts: vi.fn() } as any,
      registerChatSessionRedactions: vi.fn(),
      deleteChatSession: vi.fn(),
    });
    try {
      expect(redactSession).toHaveBeenCalledWith(sessionId, ['fallback-secret']);
    } finally {
      service.close();
    }
  });
});
