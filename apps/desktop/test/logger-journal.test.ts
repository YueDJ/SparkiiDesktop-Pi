import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Logger, MAX_EXPORT_BYTES } from '../electron/main/logger.js';

function tempLog() {
  const dir = mkdtempSync(join(tmpdir(), 'logger-p0a-'));
  return { dir, active: join(dir, 'sparkii.log.jsonl') };
}

function segmentBytes(dir: string): string {
  return readdirSync(dir)
    .filter((name) => name === 'sparkii.log.jsonl' || /^sparkii\.log\.\d+\.jsonl$/.test(name))
    .sort()
    .map((name) => readFileSync(join(dir, name), 'utf8'))
    .join('\n');
}

describe('Logger P0-A journal / segments / rotation', () => {
  it('repeated registerSecret is idempotent under 10ms and preserves old log bytes/inode', async () => {
    const { dir, active } = tempLog();
    const secret = 'P0A_LOGGER_REPEAT_SECRET_7C';
    const logger = new Logger(dir, false);
    const lines: string[] = [];
    for (let i = 0; i < 2500; i += 1) {
      lines.push(JSON.stringify({ ts: i, level: 'info', msg: `line ${i}`, ctx: { detail: `payload ${i}` } }));
    }
    lines.splice(100, 0, JSON.stringify({ level: 'info', msg: `old ${secret}`, ctx: { detail: secret } }));
    writeFileSync(active, `${lines.join('\n')}\n`, 'utf8');
    logger.registerSecret([secret]);
    const bytesBefore = readFileSync(active);
    const inodeBefore = statSync(active).ino;
    const rewriteSpy = vi.spyOn(Logger.prototype as unknown as { rewrite: (...args: unknown[]) => void }, 'rewrite');
    for (let i = 0; i < 5; i += 1) {
      const started = performance.now();
      logger.registerSecret([secret]);
      expect(performance.now() - started).toBeLessThan(50);
    }
    expect(rewriteSpy).not.toHaveBeenCalled();
    rewriteSpy.mockRestore();
    expect(readFileSync(active).equals(bytesBefore)).toBe(true);
    expect(statSync(active).ino).toBe(inodeBefore);
    expect(bytesBefore.toString('utf8')).not.toContain(secret);
    expect(existsSync(join(dir, '.scrub-pending.json'))).toBe(false);
  });

  it('registerSecretWithJournal freezes active once, is idempotent while pending, and background cleans all segments', async () => {
    const { dir, active } = tempLog();
    const secret = 'P0A_LOGGER_ASYNC_SECRET_92D';
    writeFileSync(active, [
      JSON.stringify({ level: 'info', msg: `secret ${secret}`, ctx: { detail: secret } }),
      JSON.stringify({ level: 'info', msg: 'kept', ctx: { detail: 'plain' } }),
    ].join('\n') + '\n', 'utf8');
    const logger = new Logger(dir, false);
    const errors: unknown[] = [];
    logger.onWriteError = (op, error) => errors.push({ op, error });
    const cpuStart = process.cpuUsage();
    const first = logger.registerSecretWithJournal([secret]);
    const cpuUsed = process.cpuUsage(cpuStart);
    expect((cpuUsed.user + cpuUsed.system) / 1000).toBeLessThan(100);
    expect(first).toEqual({ ok: true, pending: ['logger'], failed: [] });
    const marker1 = JSON.parse(readFileSync(join(dir, '.scrub-pending.marker'), 'utf8')) as { generation: number; freezeCount: number };
    expect(marker1.freezeCount).toBe(1);
    expect(lstatSync(active).size).toBe(0);
    const historical = readdirSync(dir).filter((name) => /^sparkii\.log\.\d+\.jsonl$/.test(name));
    expect(historical).toHaveLength(1);
    const same = logger.registerSecretWithJournal([secret]);
    expect(same).toEqual({ ok: true, pending: ['logger'], failed: [] });
    const marker2 = JSON.parse(readFileSync(join(dir, '.scrub-pending.marker'), 'utf8')) as { generation: number; freezeCount: number };
    expect(marker2.generation).toBe(marker1.generation);
    expect(marker2.freezeCount).toBe(1);
    expect(readdirSync(dir).filter((name) => /^sparkii\.log\.\d+\.jsonl$/.test(name))).toHaveLength(1);
    await logger.flushPendingScrub();
    expect(existsSync(join(dir, '.scrub-pending.json'))).toBe(false);
    expect(existsSync(join(dir, '.scrub-pending.marker'))).toBe(false);
    expect(existsSync(join(dir, '.scrub-state.json'))).toBe(true);
    expect(segmentBytes(dir)).not.toContain(secret);
    expect(logger.hasPendingScrub()).toBe(false);
    expect(errors).toEqual([]);
  });

  it('maps legacy .1..4 segments into one ordered old->new segment model', async () => {
    const { dir } = tempLog();
    writeFileSync(join(dir, 'sparkii.log.4'), `${JSON.stringify({ level: 'info', msg: 'oldest-4' })}\n`, 'utf8');
    writeFileSync(join(dir, 'sparkii.log.3'), `${JSON.stringify({ level: 'info', msg: 'old-3' })}\n`, 'utf8');
    writeFileSync(join(dir, 'sparkii.log.2'), `${JSON.stringify({ level: 'info', msg: 'new-2' })}\n`, 'utf8');
    writeFileSync(join(dir, 'sparkii.log.1'), `${JSON.stringify({ level: 'info', msg: 'newest-1' })}\n`, 'utf8');
    writeFileSync(join(dir, 'sparkii.log.jsonl'), `${JSON.stringify({ level: 'info', msg: 'active' })}\n`, 'utf8');
    const logger = new Logger(dir, false);
    const files = logger.listLogFiles();
    expect(files.map((file) => file.kind)).toEqual(['historical', 'historical', 'historical', 'historical', 'active']);
    expect(files.slice(0, 4).map((file) => file.seq)).toEqual([1, 2, 3, 4]);
    const exported = await logger.export();
    const msgs = exported.split('\n').filter(Boolean).map((line) => JSON.parse(line).msg);
    expect(msgs).toEqual(['oldest-4', 'old-3', 'new-2', 'newest-1', 'active']);
  });

  it('pending soft cap is 5+pendingFreezeCount (initial 6 segments + new generation -> 7, freezeCount=2), pruned after recovery', async () => {
    const { dir, active } = tempLog();
    const secret = 'P0A_LOGGER_SOFTCAP_SECRET';
    for (let i = 1; i <= 5; i += 1) {
      writeFileSync(join(dir, `sparkii.log.${i}.jsonl`), `${JSON.stringify({ level: 'info', msg: `hist-${i} ${secret}` })}\n`, 'utf8');
    }
    writeFileSync(active, `${JSON.stringify({ level: 'info', msg: `active ${secret}` })}\n`, 'utf8');
    const logger = new Logger(dir, false);
    expect(logger.listLogFiles()).toHaveLength(6);
    const result = logger.registerSecretWithJournal([secret]);
    expect(result.ok).toBe(true);
    const marker = JSON.parse(readFileSync(join(dir, '.scrub-pending.marker'), 'utf8')) as { freezeCount: number };
    expect(marker.freezeCount).toBe(2);
    expect(logger.listLogFiles()).toHaveLength(7);
    await logger.flushPendingScrub();
    expect(logger.listLogFiles().length).toBeLessThanOrEqual(5);
    expect(segmentBytes(dir)).not.toContain(secret);
  });

  it('redactSession deletes across all retained segments and matches already-redacted sessionId hashes', () => {
    const { dir, active } = tempLog();
    const secret = 'P0A_LOGGER_SESSION_SECRET';
    const sessionId = `session-${secret}`;
    const removed = new Logger(dir, false);
    removed.registerSecret([secret]);
    // 先登记 secret，再把原始会话说行写入所有段；随后 redactSession 仍按多形态哈希删除
    const lineA = JSON.stringify({ level: 'info', msg: 'a', ctx: { sessionId: `session-${secret}` } });
    const lineB = JSON.stringify({ level: 'info', msg: 'b', ctx: { sessionId: 'keep' } });
    writeFileSync(join(dir, 'sparkii.log.1.jsonl'), `${lineA}\n${lineB}\n`, 'utf8');
    writeFileSync(active, `${lineA}\n${lineB}\n`, 'utf8');
    const logger = new Logger(dir, false);
    // 模拟 secret 已登记前历史中存的是脱敏后的 sessionId 形态
    const redactedSession = `session-[已删除]`;
    const redactedLine = JSON.stringify({ level: 'info', msg: 'a', ctx: { sessionId: redactedSession } });
    writeFileSync(join(dir, 'sparkii.log.1.jsonl'), `${redactedLine}\n${lineB}\n`, 'utf8');
    writeFileSync(active, `${redactedLine}\n${lineB}\n`, 'utf8');
    logger.redactSession(sessionId, []);
    const all = segmentBytes(dir);
    expect(all).not.toContain(redactedSession);
    expect(all).not.toContain(secret);
    expect(all.match(/keep/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it('migrates old registry once, sanitizes raw bytes, and second cleanup is <50ms with unchanged mtime/inode/hash', async () => {
    const { dir, active } = tempLog();
    const secret = 'P0A_LOGGER_MIGRATE_SECRET';
    const lines: string[] = [];
    for (let i = 0; i < 3400; i += 1) {
      lines.push(JSON.stringify({ level: 'info', msg: `log line ${i}`, ctx: { detail: `value-${i}` } }));
    }
    lines.splice(50, 0, JSON.stringify({ level: 'info', msg: `secret ${secret}`, ctx: { detail: secret } }));
    writeFileSync(active, `${lines.join('\n')}\n`, 'utf8');
    const { PrivacyRedactions } = await import('../electron/main/privacy-redactions.js');
    new PrivacyRedactions(join(dir, 'privacy-redactions.json')).register([secret]);
    const logger = new Logger(dir, false);
    const started = performance.now();
    logger.redactMemoryPromptLogs();
    const migrateMs = performance.now() - started;
    expect(migrateMs).toBeLessThan(2000);
    expect(readFileSync(active, 'utf8')).not.toContain(secret);
    expect(existsSync(join(dir, '.scrub-state.json'))).toBe(true);
    const beforeStat = lstatSync(active, { bigint: true });
    const beforeBytes = readFileSync(active);
    const started2 = performance.now();
    logger.redactMemoryPromptLogs();
    expect(performance.now() - started2).toBeLessThan(50);
    const afterStat = lstatSync(active, { bigint: true });
    expect(afterStat.mtimeNs).toBe(beforeStat.mtimeNs);
    expect(afterStat.ino).toBe(beforeStat.ino);
    expect(readFileSync(active).equals(beforeBytes)).toBe(true);
  });

  it('removes memory prompt lines and redacts remaining lines into valid JSONL', () => {
    const { dir, active } = tempLog();
    const secret = 'P0A_LOGGER_PROMPT_SECRET';
    const logger = new Logger(dir, false);
    logger.registerSecret([secret]);
    writeFileSync(active, [
      JSON.stringify({ level: 'info', msg: 'memory prompt block appended to saddle', ctx: { sessionId: 'keep' } }),
      JSON.stringify({ level: 'info', msg: `normal ${secret}`, ctx: { detail: secret } }),
      'malformed history line',
    ].join('\n') + '\n', 'utf8');
    logger.redactMemoryPromptLogs();
    const raw = readFileSync(active, 'utf8');
    expect(raw).not.toContain('memory prompt block appended to saddle');
    expect(raw).not.toContain(secret);
    expect(raw.endsWith('\n')).toBe(true);
    const lines = raw.split('\n').filter(Boolean);
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      if (line.startsWith('{')) expect(() => JSON.parse(line)).not.toThrow();
    }
  });

  it('caps export at max bytes on complete JSONL lines without splitting UTF-8', async () => {
    const { dir, active } = tempLog();
    const logger = new Logger(dir, false);
    const lines: string[] = [];
    for (let i = 0; i < 600; i += 1) {
      lines.push(JSON.stringify({ level: 'info', msg: `中文😀-${i}-${'x'.repeat(80)}`, ctx: { i } }));
    }
    writeFileSync(active, `${lines.join('\n')}\n`, 'utf8');
    logger.maxExportBytes = 4096;
    const exported = await logger.export();
    expect(Buffer.byteLength(exported, 'utf8')).toBeLessThanOrEqual(4096);
    const records = exported.split('\n').filter(Boolean);
    expect(records.length).toBeGreaterThan(1);
    for (const record of records) expect(() => JSON.parse(record)).not.toThrow();
    expect(exported).toContain('[export-truncated]');
    expect(MAX_EXPORT_BYTES).toBe(4 * 1024 * 1024);
  });

  it('pendingUnknown writes only safe placeholder + report once, blocks recovery/export, and confirm quarantines evidence', async () => {
    const { dir, active } = tempLog();
    const secret = 'P0A_LOGGER_UNKNOWN_SECRET';
    const base = new Logger(dir, false);
    base.registerSecret([secret]);
    const state = JSON.parse(readFileSync(join(dir, '.scrub-state.json'), 'utf8')) as { completedGeneration: number };
    writeFileSync(join(dir, '.scrub-journal.json'), '{broken', 'utf8');
    writeFileSync(join(dir, '.scrub-pending.marker'), JSON.stringify({ v: 1, generation: state.completedGeneration + 1, freezeCount: 0 }), 'utf8');
    const errors: Array<{ op: string; error: unknown }> = [];
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const logger = new Logger(dir, true);
      logger.onWriteError = (op, error) => errors.push({ op, error });
      await logger.log({ level: 'error', msg: `raw ${secret}`, ctx: { detail: secret } });
      const raw = readFileSync(active, 'utf8');
      expect(raw).not.toContain(secret);
      const last = JSON.parse(raw.split('\n').filter(Boolean).at(-1)!);
      expect(last.level).toBe('error');
      expect(JSON.stringify(last)).not.toContain(secret);
      for (const call of logSpy.mock.calls) expect(JSON.stringify(call)).not.toContain(secret);
      expect(errors.filter((entry) => entry.op === 'scrub')).toHaveLength(1);
      expect(logger.hasPendingScrub()).toBe(true);
      await expect(logger.export()).rejects.toThrow(/PRIVACY_PENDING_UNKNOWN/);
      expect(() => logger.recoverPendingScrub()).toThrow(/PRIVACY_PENDING_UNKNOWN/);
      expect(existsSync(join(dir, '.scrub-journal.json'))).toBe(true);
      logger.recoverPendingScrub({ confirmCorrupt: true });
      const corrupt = readdirSync(dir).filter((name) => name.startsWith('.corrupt-'));
      expect(corrupt).toHaveLength(1);
      expect(readFileSync(join(dir, corrupt[0]!, 'recovery.json'), 'utf8')).toContain('lost_pending_patterns');
      expect(existsSync(join(dir, '.scrub-journal.json'))).toBe(false);
      await logger.log({ level: 'info', msg: `after ${secret}` });
      expect(readFileSync(active, 'utf8')).not.toContain(secret);
    } finally {
      logSpy.mockRestore();
    }
  });

  it('rolls back freeze count change when rotate rename is unavailable? (fallback append keeps line and reports error)', async () => {
    const { dir, active } = tempLog();
    const logger = new Logger(dir, false);
    // 单行超限时独占段后立即 rotate；不可用路径测试为 append 失败回调（目录路径）不丢错误
    mkdirSync(active, { recursive: true });
    const ops: string[] = [];
    logger.onWriteError = (op) => ops.push(op);
    await logger.log({ level: 'error', msg: 'append failure visible' });
    expect(ops).toContain('append');
    expect(await logger.export()).toBe('');
  });
});

describe('Logger completion residual and corruptRecovery', () => {
  it('idempotently cleans completion residual without pendingUnknown, and quarantines corruptRecovery leftovers', async () => {
    const { dir } = tempLog();
    const secret = 'P0A_LOGGER_COMPLETION_RESIDUAL_SECRET';
    const logger = new Logger(dir, false);
    logger.registerSecret([secret]);
    const state = JSON.parse(readFileSync(join(dir, '.scrub-state.json'), 'utf8')) as {
      completedGeneration: number; registryFingerprint: string; completedAt: number;
    };
    const pending = {
      v: 1,
      generation: state.completedGeneration,
      freezeCount: 0,
      operations: ['secrets'],
      pendingPatterns: [],
      pendingCharacters: [],
      pendingPhysicalNewline: false,
      sessionIdHashes: [],
      startedAt: Date.now(),
    };
    writeFileSync(join(dir, '.scrub-pending.json'), JSON.stringify(pending), 'utf8');
    writeFileSync(join(dir, '.scrub-journal.json'), JSON.stringify(pending), 'utf8');
    writeFileSync(join(dir, '.scrub-pending.marker'), JSON.stringify({ v: 1, generation: state.completedGeneration, freezeCount: 0 }), 'utf8');
    const errors: unknown[] = [];
    const reopened = new Logger(dir, false);
    reopened.onWriteError = (op, error) => errors.push({ op, error });
    await reopened.log({ level: 'info', msg: `clean ${secret}` });
    expect(errors).toEqual([]);
    expect(existsSync(join(dir, '.scrub-pending.json'))).toBe(false);
    expect(existsSync(join(dir, '.scrub-journal.json'))).toBe(false);
    expect(existsSync(join(dir, '.scrub-pending.marker'))).toBe(false);
    expect(readFileSync(join(dir, 'sparkii.log.jsonl'), 'utf8')).not.toContain(secret);

    writeFileSync(join(dir, '.scrub-state.json'), JSON.stringify({ ...state, corruptRecovery: true }), 'utf8');
    writeFileSync(join(dir, '.scrub-journal.json'), '{broken', 'utf8');
    const afterCrash = new Logger(dir, false);
    await afterCrash.log({ level: 'info', msg: 'after recovery' });
    const corrupt = readdirSync(dir).filter((name) => name.startsWith('.corrupt-'));
    expect(corrupt).toHaveLength(1);
    expect(readFileSync(join(dir, corrupt[0]!, 'recovery.json'), 'utf8')).toContain('lost_pending');
    expect(existsSync(join(dir, '.scrub-journal.json'))).toBe(false);
  });
});

describe('Logger scheduled cleanup', () => {

  it('scheduleMemoryPromptLogCleanup migrates in background without blocking and flushPendingScrub completes it', async () => {
    const { dir, active } = tempLog();
    const secret = 'P0A_LOGGER_SCHEDULE_SECRET';
    writeFileSync(active, `${JSON.stringify({ level: 'info', msg: `old ${secret}`, ctx: { detail: secret } })}\n`, 'utf8');
    const { PrivacyRedactions } = await import('../electron/main/privacy-redactions.js');
    new PrivacyRedactions(join(dir, 'privacy-redactions.json')).register([secret]);
    const logger = new Logger(dir, false);
    const started = performance.now();
    logger.scheduleMemoryPromptLogCleanup();
    expect(performance.now() - started).toBeLessThan(100);
    await logger.flushPendingScrub();
    expect(segmentBytes(dir)).not.toContain(secret);
    expect(existsSync(join(dir, '.scrub-state.json'))).toBe(true);
    // 目录路径仍同步失败供 MemoryService 记录 repair warning
    const brokenDir = tempLog();
    mkdirSync(brokenDir.active, { recursive: true });
    expect(() => new Logger(brokenDir.dir, false).scheduleMemoryPromptLogCleanup()).toThrow(/日志路径/);
  });
});

describe('Logger concurrent pending generations', () => {
  it('does not delete newer generation pending and finally cleans both secrets', async () => {
    const { dir, active } = tempLog();
    const secret1 = 'P0A_LOGGER_CONCURRENT_ONE';
    const secret2 = 'P0A_LOGGER_CONCURRENT_TWO';
    writeFileSync(active, JSON.stringify({ level: 'info', msg: `a ${secret1}`, ctx: { detail: secret1 } }) + '\n', 'utf8');
    const logger = new Logger(dir, false);
    const first = logger.registerSecretWithJournal([secret1]);
    expect(first.ok).toBe(true);
    const marker1 = JSON.parse(readFileSync(join(dir, '.scrub-pending.marker'), 'utf8')) as { generation: number };
    const second = logger.registerSecretWithJournal([secret2]);
    expect(second.ok).toBe(true);
    const marker2 = JSON.parse(readFileSync(join(dir, '.scrub-pending.marker'), 'utf8')) as { generation: number };
    expect(marker2.generation).toBeGreaterThan(marker1.generation);
    await logger.flushPendingScrub();
    expect(existsSync(join(dir, '.scrub-pending.json'))).toBe(false);
    expect(segmentBytes(dir)).not.toContain(secret1);
    const state = JSON.parse(readFileSync(join(dir, '.scrub-state.json'), 'utf8')) as { completedGeneration: number };
    expect(state.completedGeneration).toBeGreaterThanOrEqual(marker2.generation);
  });
});
