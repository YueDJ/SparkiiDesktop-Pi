// @vitest-environment node
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const SEGMENT_BYTES = 16 * 1024 * 1024;
const SEGMENTS = 5;
const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sparkii-logger-budget-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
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

describe('B3 logger-budget-16m (5×16MiB fixture, PLAN §9.3)', () => {
  it('clean startup: Logger construct+first write <=50ms, zero historical read/rewrite before first paint, recentLogs(100) <=100ms/<=1MiB', async () => {
    vi.resetModules();
    const { Logger, markFirstPaint } = await import('../electron/main/logger.js');
    const logsDir = join(tempDir(), 'logs');
    const before = writeLargeLogFixture(logsDir);

    const tStart = performance.now();
    const logger = new Logger(logsDir, false);
    await logger.log({ level: 'info', msg: 'first write after startup', ctx: { sessionId: 'kept-session' } });
    const startupMs = performance.now() - tStart;
    expect(startupMs, `startup=${startupMs.toFixed(2)}ms`).toBeLessThanOrEqual(50);

    // No historical segment was read/rewritten synchronously (bytes/mtime unchanged).
    for (const [file, prev] of Object.entries(before)) {
      const now = statSync(file);
      expect(now.size, file).toBe(prev.size);
      expect(now.mtimeMs, file).toBe(prev.mtimeMs);
    }

    const recentStart = performance.now();
    const recent = await logger.recentLogs({ limit: 100 });
    const recentMs = performance.now() - recentStart;
    expect(recent.ok).toBe(true);
    if (!recent.ok) return;
    expect(recent.rows.length).toBeGreaterThan(0);
    expect(recent.rows.length).toBeLessThanOrEqual(100);
    expect(recentMs, `recentLogs=${recentMs.toFixed(2)}ms`).toBeLessThanOrEqual(100);
    markFirstPaint();
  }, 60_000);

  it('MemoryService pending startup uses deferred logger sink: <=100ms logger slice, zero historical rewrite before first paint, flush yields and removes target', async () => {
    vi.resetModules();
    const { Logger, markFirstPaint } = await import('../electron/main/logger.js');
    const { MemoryService } = await import('../electron/main/memory/service.js');
    const dataDir = tempDir();
    const logsDir = join(dataDir, 'logs');
    const targetSession = 'removed-budget-session';
    const secret = 'BUDGET_SECRET_TARGET_0123456789';
    const before = writeLargeLogFixture(logsDir, { targetSession, secret, msgPad: 50_000 });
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
    logger.redactSessionDeferred = (sid: string, texts: string[]) => {
      const t = performance.now();
      originalDeferred(sid, texts);
      deferredSyncMs += performance.now() - t;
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
    expect(loggerConstructMs + deferredSyncMs, `loggerConstructor=${loggerConstructMs.toFixed(2)}ms deferredSync=${deferredSyncMs.toFixed(2)}ms`).toBeLessThanOrEqual(100);
    expect(deferredSyncMs, `deferredSync=${deferredSyncMs.toFixed(2)}ms`).toBeLessThanOrEqual(100);
    expect(memoryStartupMs, `MemoryService startup total (incl. store baseline)=${memoryStartupMs.toFixed(2)}ms`).toBeLessThanOrEqual(2000);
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
    const lagTimer = setInterval(() => {
      const now = performance.now();
      maxLag = Math.max(maxLag, now - lastTick - 5);
      lastTick = now;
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

    const recentStart = performance.now();
    const recent = await logger.recentLogs({ limit: 100 });
    const recentMs = performance.now() - recentStart;
    expect(recent.ok).toBe(true);
    if (recent.ok) expect(recent.rows.length).toBeLessThanOrEqual(100);
    expect(recentMs, `recentLogs=${recentMs.toFixed(2)}ms`).toBeLessThanOrEqual(100);
  }, 120_000);

  it('onSecret/registerSecretWithJournal keeps the synchronous slice bounded and removes secret after background flush', async () => {
    vi.resetModules();
    const { Logger, markFirstPaint } = await import('../electron/main/logger.js');
    const logsDir = join(tempDir(), 'logs');
    const secret = 'ON_SECRET_BUDGET_SECRET_987654321';
    const before = writeLargeLogFixture(logsDir, { targetSession: 'kept-session', msgPad: 7000 });
    const logger = new Logger(logsDir, false);
    await logger.log({ level: 'info', msg: `holds ${secret}`, ctx: { sessionId: 'kept-session' } });

    const t = performance.now();
    const res = logger.registerSecretWithJournal([secret]);
    const syncMs = performance.now() - t;
    expect(res.ok).toBe(true);
    expect(syncMs, `onSecret sync=${syncMs.toFixed(2)}ms`).toBeLessThanOrEqual(100);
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
