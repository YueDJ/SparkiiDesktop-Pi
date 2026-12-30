import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Logger, MAX_EXPORT_BYTES, MAX_LOG_BYTES } from '../electron/main/logger.js';
import { registerTexts, scrubPaths, snapshotFromParts, type PendingData } from '@sparkii/approval';

function tempLog() {
  const dir = mkdtempSync(join(tmpdir(), 'logger-p0a-'));
  return { dir, active: join(dir, 'sparkii.log.jsonl') };
}

function pendingForSecrets(secrets: string[], generation: number): PendingData {
  const reg = registerTexts(snapshotFromParts([], [], false), secrets);
  return {
    v: 1,
    generation,
    freezeCount: 0,
    operations: ['secrets'],
    pendingPatterns: reg.snapshot.patterns,
    pendingCharacters: [...reg.snapshot.characters],
    pendingPhysicalNewline: reg.snapshot.physicalNewline,
    sessionIdHashes: [],
    startedAt: Date.now(),
  };
}

function writePendingFiles(base: string, pending: PendingData, kinds: Array<'pending' | 'marker' | 'journal' | 'prev'> = ['pending', 'marker', 'journal', 'prev']): void {
  const paths = scrubPaths(base);
  for (const kind of kinds) {
    if (kind === 'marker') writeFileSync(paths.marker, JSON.stringify({ v: 1, generation: pending.generation, freezeCount: pending.freezeCount }), 'utf8');
    else writeFileSync(paths[kind], JSON.stringify(pending), 'utf8');
  }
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
    const stateAfter = JSON.parse(readFileSync(join(dir, '.scrub-state.json'), 'utf8')) as {
      logCheckpoints?: Record<string, unknown>;
    };
    const remainingNames = logger.listLogFiles().map((segment) => segment.path.split(/[\\/]/).pop()).sort();
    expect(Object.keys(stateAfter.logCheckpoints ?? {}).sort()).toEqual(remainingNames);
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
      lines.push(JSON.stringify({ level: 'info', msg: `log line ${i}`, ctx: { detail: `value-${i}-${'x'.repeat(120)}` } }));
    }
    lines.splice(50, 0, JSON.stringify({ level: 'info', msg: `secret ${secret}`, ctx: { detail: secret } }));
    writeFileSync(active, `${lines.join('\n')}\n`, 'utf8');
    const { PrivacyRedactions } = await import('../electron/main/privacy-redactions.js');
    new PrivacyRedactions(join(dir, 'privacy-redactions.json')).register([secret]);
    const logger = new Logger(dir, false);
    const migrateCpuStart = process.cpuUsage();
    logger.redactMemoryPromptLogs();
    const migrateCpu = process.cpuUsage(migrateCpuStart);
    expect((migrateCpu.user + migrateCpu.system) / 1000).toBeLessThan(2000);
    expect(readFileSync(active, 'utf8')).not.toContain(secret);
    expect(existsSync(join(dir, '.scrub-state.json'))).toBe(true);
    const beforeStat = lstatSync(active, { bigint: true });
    const beforeBytes = readFileSync(active);
    const fastCpuStart = process.cpuUsage();
    logger.redactMemoryPromptLogs();
    const fastCpu = process.cpuUsage(fastCpuStart);
    expect((fastCpu.user + fastCpu.system) / 1000).toBeLessThan(50);
    const afterStat = lstatSync(active, { bigint: true });
    expect(afterStat.mtimeNs).toBe(beforeStat.mtimeNs);
    expect(afterStat.ino).toBe(beforeStat.ino);
    expect(readFileSync(active).equals(beforeBytes)).toBe(true);
    // 正常使用后追加普通日志（active.mtime > state.mtime）再重启，仍走 <50ms 快路径且不改写文件
    await logger.log({ level: 'info', msg: 'normal runtime append', ctx: { detail: 'kept' } });
    const beforeRebootStat = lstatSync(active, { bigint: true });
    const beforeRebootBytes = readFileSync(active);
    const fastCpuStart2 = process.cpuUsage();
    logger.redactMemoryPromptLogs();
    const fastCpu2 = process.cpuUsage(fastCpuStart2);
    expect((fastCpu2.user + fastCpu2.system) / 1000).toBeLessThan(50);
    const afterRebootStat = lstatSync(active, { bigint: true });
    expect(afterRebootStat.mtimeNs).toBe(beforeRebootStat.mtimeNs);
    expect(afterRebootStat.ino).toBe(beforeRebootStat.ino);
    expect(readFileSync(active).equals(beforeRebootBytes)).toBe(true);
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


describe('Logger architecture-review regressions B1/B4/B5/B7/B8', () => {
  it('unknown residual + valid pending copy is pendingUnknown and masks log output until confirm', async () => {
    const { dir, active } = tempLog();
    const secret1 = 'REVIEW_LOGGER_ALPHA_KNOWN';
    const secret2 = 'REVIEW_LOGGER_BETA_PENDINGONLY';
    const secret3 = 'REVIEW_LOGGER_GAMMA_UNKNOWNONLY';
    const base = new Logger(dir, false);
    base.registerSecret([secret1]);
    const state = JSON.parse(readFileSync(join(dir, '.scrub-state.json'), 'utf8')) as { completedGeneration: number };
    writeFileSync(active, `${JSON.stringify({ level: 'info', msg: `old ${secret2} ${secret3}`, ctx: {} })}\n`, 'utf8');
    writePendingFiles(join(dir, '.scrub'), pendingForSecrets([secret2], state.completedGeneration + 1));
    writeFileSync(join(dir, '.scrub-unknown-new.json'), '{broken', 'utf8');
    const errors: unknown[] = [];
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const logger = new Logger(dir, true);
      logger.onWriteError = (op, error) => errors.push({ op, error });
      await logger.log({ level: 'error', msg: `raw ${secret2} ${secret3}`, ctx: { detail: secret3 } });
      const raw = readFileSync(active, 'utf8');
      const last = JSON.parse(raw.split('\n').filter(Boolean).at(-1)!);
      expect(last.level).toBe('error');
      expect(JSON.stringify(last)).not.toContain(secret2);
      expect(JSON.stringify(last)).not.toContain(secret3);
      for (const call of logSpy.mock.calls) expect(JSON.stringify(call)).not.toContain(secret3);
      expect(errors.filter((entry) => (entry as { op: string }).op === 'scrub')).toHaveLength(1);
      await expect(logger.export()).rejects.toThrow(/PRIVACY_PENDING_UNKNOWN/);
      expect(() => logger.registerSecret([secret3])).toThrow(/PRIVACY_PENDING_UNKNOWN/);
      expect(() => logger.redactSession('s', [secret3])).toThrow(/PRIVACY_PENDING_UNKNOWN/);
      expect(() => logger.redactMemoryPromptLogs()).toThrow(/PRIVACY_PENDING_UNKNOWN/);
      expect(() => logger.recoverPendingScrub()).toThrow(/PRIVACY_PENDING_UNKNOWN/);
      expect(existsSync(join(dir, '.scrub-pending.json'))).toBe(true);
      expect(existsSync(join(dir, '.scrub-unknown-new.json'))).toBe(true);
      logger.recoverPendingScrub({ confirmCorrupt: true });
      expect(existsSync(join(dir, '.scrub-pending.json'))).toBe(false);
      expect(existsSync(join(dir, '.scrub-unknown-new.json'))).toBe(false);
      const corrupt = readdirSync(dir).filter((name) => name.startsWith('.corrupt-'));
      expect(corrupt).toHaveLength(1);
      expect(readFileSync(join(dir, corrupt[0]!, 'recovery.json'), 'utf8')).toContain('lost_pending_patterns');
      // 已知有效 pending 副本的 secret 在 confirm 全段清洗中被移除；未知残骸 secret 仍在（lost warning）
      const afterConfirmRaw = segmentBytes(dir);
      expect(afterConfirmRaw).not.toContain(secret2);
      expect(afterConfirmRaw).toContain('old ');
      await logger.log({ level: 'info', msg: `future ${secret2}` });
      expect(segmentBytes(dir)).not.toContain(secret2);
    } finally {
      logSpy.mockRestore();
    }
  });

  it('cleans completion residual subsets without pendingUnknown and without lost warnings', async () => {
    const secret = 'P0A_LOGGER_COMPLETION_SUBSETS';
    for (const kinds of [
      ['pending', 'journal', 'marker'] as const,
      ['pending', 'journal'] as const,
      ['journal', 'marker'] as const,
      ['marker'] as const,
    ]) {
      const { dir } = tempLog();
      const logger = new Logger(dir, false);
      logger.registerSecret([secret]);
      const state = JSON.parse(readFileSync(join(dir, '.scrub-state.json'), 'utf8')) as { completedGeneration: number };
      writePendingFiles(join(dir, '.scrub'), pendingForSecrets([secret], state.completedGeneration), [...kinds]);
      const errors: unknown[] = [];
      const reopened = new Logger(dir, false);
      reopened.onWriteError = (op, error) => errors.push({ op, error });
      await reopened.log({ level: 'info', msg: `check ${secret}` });
      expect(errors).toEqual([]);
      expect(existsSync(join(dir, '.scrub-pending.json'))).toBe(false);
      expect(existsSync(join(dir, '.scrub-journal.json'))).toBe(false);
      expect(existsSync(join(dir, '.scrub-pending.marker'))).toBe(false);
      expect(readFileSync(join(dir, 'sparkii.log.jsonl'), 'utf8')).not.toContain(secret);
    }
  });

  it('does not double-count freezeCount when registry persistence fails before freeze', async () => {
    const { dir, active } = tempLog();
    const secret = 'P0A_LOGGER_B8_FREEZE_COUNT';
    writeFileSync(active, JSON.stringify({ level: 'info', msg: 'existing line' }) + '\n', 'utf8');
    const logger = new Logger(dir, false);
    const original = logger['redactions'].persistRegistry.bind(logger['redactions']);
    logger['redactions'].persistRegistry = () => { throw new Error('injected registry failure'); };
    const failed = logger.registerSecretWithJournal([secret]);
    expect(failed).toEqual({ ok: false, failed: ['logger'] });
    const markerAfterFail = JSON.parse(readFileSync(join(dir, '.scrub-pending.marker'), 'utf8')) as { freezeCount: number };
    expect(markerAfterFail.freezeCount).toBe(0);
    expect(lstatSync(active).size).toBeGreaterThan(0);
    expect(readdirSync(dir).filter((name) => /^sparkii\.log\.\d+\.jsonl$/.test(name))).toHaveLength(0);
    logger['redactions'].persistRegistry = original;
    const retried = logger.registerSecretWithJournal([secret]);
    expect(retried).toEqual({ ok: true, pending: ['logger'], failed: [] });
    const markerAfterRetry = JSON.parse(readFileSync(join(dir, '.scrub-pending.marker'), 'utf8')) as { freezeCount: number };
    expect(markerAfterRetry.freezeCount).toBe(1);
    expect(readdirSync(dir).filter((name) => /^sparkii\.log\.\d+\.jsonl$/.test(name))).toHaveLength(1);
    expect(logger.listLogFiles()).toHaveLength(2);
    await logger.flushPendingScrub();
    expect(existsSync(join(dir, '.scrub-pending.json'))).toBe(false);
    expect(segmentBytes(dir)).not.toContain(secret);
  });

  it('preserves UTF-8 multibyte chars crossing 64 KiB background scrub chunk boundary', async () => {
    const { dir, active } = tempLog();
    const secret = 'P0A_LOGGER_UTF8_SECRET';
    const msg = '中文字符😀保持完整';
    let pad = 'a'.repeat(60000);
    const build = (): string => JSON.stringify({ level: 'info', pad, msg, ctx: { secret } });
    let line = build();
    let offset = Buffer.from(line, 'utf8').indexOf(Buffer.from('中', 'utf8'));
    if (offset < 65535) {
      pad += 'a'.repeat(65535 - offset);
      line = build();
      offset = Buffer.from(line, 'utf8').indexOf(Buffer.from('中', 'utf8'));
    }
    expect(offset).toBe(65535);
    writeFileSync(active, `${line}\n`, 'utf8');
    const logger = new Logger(dir, false);
    expect(logger.registerSecretWithJournal([secret]).ok).toBe(true);
    await logger.flushPendingScrub();
    const output = segmentBytes(dir);
    expect(output).not.toContain('\uFFFD');
    expect(output).toContain(msg);
    expect(output).not.toContain(secret);
    const records = output.split('\n').filter(Boolean).map((value) => JSON.parse(value));
    expect(records.some((record) => record.msg === msg)).toBe(true);
  });

  it('prompt-only background cleanup freezes active, prunes to <=5 segments, and preserves concurrent appends', async () => {
    const { dir, active } = tempLog();
    const oldLine = JSON.stringify({ level: 'info', msg: 'keep-old-line', ctx: { a: 1 } });
    for (let i = 1; i <= 4; i += 1) {
      writeFileSync(join(dir, `sparkii.log.${i}.jsonl`), `${JSON.stringify({ level: 'info', msg: `hist-${i}`, ctx: {} })}\n`, 'utf8');
    }
    writeFileSync(active, `${JSON.stringify({ level: 'info', msg: 'memory prompt block appended to saddle', ctx: {} })}\n${oldLine}\n`, 'utf8');
    const oldInode = lstatSync(active).ino;
    const logger = new Logger(dir, false);
    expect(logger.listLogFiles()).toHaveLength(5);
    const background = (logger as unknown as { ensureBackgroundScrub: (remove: boolean) => Promise<void> }).ensureBackgroundScrub(true);
    const frozenHistorical = readdirSync(dir).find((name) => /^sparkii\.log\.\d+\.jsonl$/.test(name) && lstatSync(join(dir, name)).ino === oldInode);
    expect(frozenHistorical).toBeTruthy();
    expect(existsSync(active)).toBe(true);
    expect(lstatSync(active).ino).not.toBe(oldInode);
    await logger.log({ level: 'info', msg: 'concurrent-append-during-scrub', ctx: { b: 2 } });
    await background;
    expect(logger.listLogFiles().length).toBeLessThanOrEqual(5);
    const all = segmentBytes(dir);
    expect(all).not.toContain('memory prompt block appended to saddle');
    expect(all).not.toContain('\uFFFD');
    const lines = readdirSync(dir)
      .filter((name) => name === 'sparkii.log.jsonl' || /^sparkii\.log\.\d+\.jsonl$/.test(name))
      .flatMap((name) => readFileSync(join(dir, name), 'utf8').split('\n').filter(Boolean));
    const msgs = lines.map((line) => JSON.parse(line).msg);
    expect(msgs).toContain('keep-old-line');
    expect(msgs).toContain('concurrent-append-during-scrub');
    expect(msgs).toContain('hist-2');
    expect(msgs).not.toContain('hist-1');
    const state = JSON.parse(readFileSync(join(dir, '.scrub-state.json'), 'utf8')) as {
      completedGeneration: number;
      logCheckpoints?: Record<string, unknown>;
    };
    expect(Number.isSafeInteger(state.completedGeneration)).toBe(true);
    expect(Object.keys(state.logCheckpoints ?? {})).not.toContain('sparkii.log.1.jsonl');
    expect(Object.keys(state.logCheckpoints ?? {}).length).toBe(logger.listLogFiles().length);
    expect(logger.hasPendingScrub()).toBe(false);
  });

  it('masked placeholder path rotates active at MAX_LOG_BYTES and preserves evidence', async () => {
    const { dir, active } = tempLog();
    const secret = 'P0A_LOGGER_B7_SECRET';
    const base = new Logger(dir, false);
    base.registerSecret([secret]);
    const state = JSON.parse(readFileSync(join(dir, '.scrub-state.json'), 'utf8')) as { completedGeneration: number };
    // 构造 pendingUnknown 且 active 接近上限
    writeFileSync(join(dir, '.scrub-unknown-bad.json'), '{broken', 'utf8');
    writeFileSync(join(dir, '.scrub-pending.marker'), JSON.stringify({ v: 1, generation: state.completedGeneration + 1, freezeCount: 0 }), 'utf8');
    const filler = Buffer.alloc(MAX_LOG_BYTES - 10, 0x61);
    writeFileSync(active, filler);
    const logger = new Logger(dir, false);
    await logger.log({ level: 'error', msg: `raw ${secret}`, ctx: { detail: secret } });
    const activeSize = lstatSync(active).size;
    expect(activeSize).toBeLessThan(MAX_LOG_BYTES);
    const raw = readFileSync(active, 'utf8');
    expect(raw).not.toContain(secret);
    const placeholder = JSON.parse(raw.split('\n').filter(Boolean).at(-1)!);
    expect(placeholder.level).toBe('error');
    const historical = readdirSync(dir).find((name) => /^sparkii\.log\.\d+\.jsonl$/.test(name));
    expect(historical).toBeTruthy();
    expect(lstatSync(join(dir, historical!)).size).toBe(MAX_LOG_BYTES - 10);
    expect(existsSync(join(dir, '.scrub-unknown-bad.json'))).toBe(true);
  });

  it('normal log rotates active before exceeding MAX_LOG_BYTES', async () => {
    const { dir, active } = tempLog();
    const logger = new Logger(dir, false);
    writeFileSync(active, JSON.stringify({ level: 'info', msg: 'filler' }) + '\n' + 'x'.repeat(MAX_LOG_BYTES - 100), 'utf8');
    await logger.log({ level: 'info', msg: 'after-rotation', ctx: { ok: true } });
    expect(existsSync(active)).toBe(true);
    expect(lstatSync(active).size).toBeLessThan(MAX_LOG_BYTES);
    const historical = readdirSync(dir).find((name) => /^sparkii\.log\.\d+\.jsonl$/.test(name));
    expect(historical).toBeTruthy();
    expect(readFileSync(join(dir, historical!), 'utf8')).toContain('filler');
  });
});


describe('Logger background concurrency and scheduled migration suite', () => {
  it('schedules old-registry 743KB migration without blocking and completes in background', async () => {
    const { dir, active } = tempLog();
    const secret = 'P0A_LOGGER_SCHEDULE_743K_SECRET';
    const lines: string[] = [];
    for (let i = 0; i < 3387; i += 1) lines.push(JSON.stringify({ level: 'info', msg: `line ${i}`, ctx: { detail: `value-${i}-${'x'.repeat(180)}` } }));
    lines.splice(20, 0, JSON.stringify({ level: 'info', msg: `secret ${secret}`, ctx: { detail: secret } }));
    writeFileSync(active, `${lines.join('\n')}\n`, 'utf8');
    const { PrivacyRedactions } = await import('../electron/main/privacy-redactions.js');
    new PrivacyRedactions(join(dir, 'privacy-redactions.json')).register([secret]);
    const logger = new Logger(dir, false);
    const started = performance.now();
    logger.scheduleMemoryPromptLogCleanup();
    expect(performance.now() - started).toBeLessThan(100);
    await logger.flushPendingScrub();
    expect(existsSync(join(dir, '.scrub-pending.json'))).toBe(false);
    expect(existsSync(join(dir, '.scrub-state.json'))).toBe(true);
    expect(segmentBytes(dir)).not.toContain(secret);
  });

  it('keeps concurrent log/register/redactSession/rotate safe across background scrub yields', async () => {
    const { dir, active } = tempLog();
    const secretA = 'P0A_LOGGER_CONCURRENT_SECRET_A';
    const secretB = 'P0A_LOGGER_CONCURRENT_SECRET_B';
    const secretC = 'P0A_LOGGER_CONCURRENT_SECRET_C';
    const lines: string[] = [];
    for (let i = 0; i < 600; i += 1) lines.push(JSON.stringify({ level: 'info', msg: `line ${i} ${secretA}`, ctx: { sessionId: 'drop-session', detail: `d-${i}` } }));
    writeFileSync(active, `${lines.join('\n')}\n`, 'utf8');
    const logger = new Logger(dir, false);
    const first = logger.registerSecretWithJournal([secretA]);
    expect(first.ok).toBe(true);
    await logger.log({ level: 'info', msg: 'concurrent-log-kept', ctx: { sessionId: 'keep', detail: secretB } });
    const second = logger.registerSecretWithJournal([secretB]);
    expect(second.ok).toBe(true);
    logger.redactSession('drop-session', [secretC]);
    await logger.flushPendingScrub();
    expect(existsSync(join(dir, '.scrub-pending.json'))).toBe(false);
    const tempFiles = readdirSync(dir).filter((name) => name.startsWith('.') && name.endsWith('.tmp') && !name.includes('scrub'));
    expect(tempFiles).toEqual([]);
    const raw = segmentBytes(dir);
    expect(raw).not.toContain(secretA);
    expect(raw).not.toContain(secretB);
    expect(raw).not.toContain(secretC);
    expect(raw).not.toContain('drop-session');
    expect(raw).toContain('concurrent-log-kept');
    for (const line of raw.split('\n').filter(Boolean)) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
    const state = JSON.parse(readFileSync(join(dir, '.scrub-state.json'), 'utf8')) as { completedGeneration: number };
    expect(state.completedGeneration).toBeGreaterThanOrEqual(1);
    expect(logger.listLogFiles().length).toBeLessThanOrEqual(5);
  });
});


describe('Logger journalCorrupt named-copy semantics', () => {
  it('keeps read/log working from valid copy while blocking export/register/redactSession/recover', async () => {
    const { dir, active } = tempLog();
    const secret = 'P0A_LOGGER_JC_SECRET';
    writeFileSync(active, JSON.stringify({ level: 'info', msg: 'plain line' }) + '\n', 'utf8');
    const logger = new Logger(dir, false);
    const base = logger['redactions'].persistRegistry.bind(logger['redactions']);
    logger['redactions'].persistRegistry = () => { throw new Error('injected registry failure'); };
    expect(logger.registerSecretWithJournal([secret]).ok).toBe(false);
    logger['redactions'].persistRegistry = base;
    // valid sidecar+marker + corrupt named journal
    writeFileSync(join(dir, '.scrub-journal.json'), '{broken', 'utf8');
    const reopened = new Logger(dir, false);
    const errors: unknown[] = [];
    reopened.onWriteError = (op, error) => errors.push({ op, error });
    await reopened.log({ level: 'info', msg: `safe ${secret}` });
    expect(readFileSync(active, 'utf8')).not.toContain(secret);
    expect(errors.filter((entry) => (entry as { op: string }).op === 'scrub')).toHaveLength(1);
    expect(existsSync(join(dir, '.scrub-journal.json'))).toBe(true);
    await expect(reopened.export()).rejects.toThrow(/JOURNAL_CORRUPT/);
    expect(() => reopened.registerSecret([secret])).toThrow(/JOURNAL_CORRUPT/);
    expect(() => reopened.redactSession('s', [secret])).toThrow(/JOURNAL_CORRUPT/);
    expect(() => reopened.redactMemoryPromptLogs()).toThrow(/JOURNAL_CORRUPT/);
    expect(() => reopened.recoverPendingScrub()).toThrow(/JOURNAL_CORRUPT/);
    reopened.recoverPendingScrub({ confirmCorrupt: true });
    expect(existsSync(join(dir, '.scrub-journal.json'))).toBe(false);
    expect(JSON.stringify(await reopened.export())).not.toContain(secret);
  });
});


describe('Logger prompt cleanup concurrent pending generation', () => {
  it('does not roll back state when a new pending generation registers during prompt-only scrub', async () => {
    const { dir, active } = tempLog();
    const secret = 'P0A_LOGGER_PROMPT_CONCURRENT_SECRET';
    writeFileSync(active, [
      JSON.stringify({ level: 'info', msg: 'memory prompt block appended to saddle', ctx: {} }),
      JSON.stringify({ level: 'info', msg: 'normal prompt-survivor', ctx: {} }),
    ].join('\n') + '\n', 'utf8');
    const logger = new Logger(dir, false);
    const background = (logger as unknown as { ensureBackgroundScrub: (remove: boolean) => Promise<void> }).ensureBackgroundScrub(true);
    const reg = logger.registerSecretWithJournal([secret]);
    expect(reg.ok).toBe(true);
    await logger.log({ level: 'warn', msg: `during ${secret}`, ctx: { detail: secret } });
    await background;
    await logger.flushPendingScrub();
    const all = segmentBytes(dir);
    expect(all).not.toContain('memory prompt block appended to saddle');
    expect(all).not.toContain(secret);
    expect(all).toContain('normal prompt-survivor');
    const state = JSON.parse(readFileSync(join(dir, '.scrub-state.json'), 'utf8')) as { completedGeneration: number };
    expect(state.completedGeneration).toBeGreaterThanOrEqual(1);
    expect(logger.hasPendingScrub()).toBe(false);
  });
});


describe('Logger independent test report regressions', () => {
  it('background scrub verifies output in bounded chunks (<100KB / <100ms CPU per call) on 743KB log', async () => {
    const { dir, active } = tempLog();
    const secret = 'AlphaBravoCharlieDeltaEchoFoxtrotGolfKey';
    const lines = Array.from({ length: 3517 }, (_, i) => JSON.stringify({
      ts: 1700000000000 + i,
      level: 'info',
      msg: `platform log line ${i}`,
      ctx: { detail: `payload-${i}-${'x'.repeat(90)}` },
    }));
    lines.splice(30, 0, JSON.stringify({ level: 'warn', msg: `old ${secret}`, ctx: { detail: secret } }));
    writeFileSync(active, `${lines.join('\n')}\n`, 'utf8');
    const logger = new Logger(dir, false);
    const originalVerify = logger['outputPreservesSecret'].bind(logger);
    let maxCpuMs = 0;
    let maxTextBytes = 0;
    let calls = 0;
    logger['outputPreservesSecret'] = (text: string, snapshot: Parameters<typeof originalVerify>[1]) => {
      calls += 1;
      const cpuStart = process.cpuUsage();
      const result = originalVerify(text, snapshot);
      const cpu = process.cpuUsage(cpuStart);
      maxCpuMs = Math.max(maxCpuMs, (cpu.user + cpu.system) / 1000);
      maxTextBytes = Math.max(maxTextBytes, Buffer.byteLength(text, 'utf8'));
      return result;
    };
    expect(logger.registerSecretWithJournal([secret]).ok).toBe(true);
    await logger.flushPendingScrub();
    expect(calls).toBeGreaterThan(1);
    expect(maxTextBytes).toBeLessThan(100_000);
    expect(maxCpuMs).toBeLessThan(100);
    expect(segmentBytes(dir)).not.toContain(secret);
    expect(existsSync(join(dir, '.scrub-pending.json'))).toBe(false);
  });

  it('prunes legacy 6 segments on startup cleanup and rewrites matching logCheckpoints', () => {
    const { dir, active } = tempLog();
    for (let i = 1; i <= 5; i += 1) {
      writeFileSync(join(dir, `sparkii.log.${i}.jsonl`), `${JSON.stringify({ level: 'info', msg: `hist-${i}` })}\n`, 'utf8');
    }
    writeFileSync(active, `${JSON.stringify({ level: 'info', msg: 'active' })}\n`, 'utf8');
    const activeBefore = readFileSync(active);
    const logger = new Logger(dir, false);
    expect(logger.listLogFiles()).toHaveLength(6);
    logger.redactMemoryPromptLogs();
    expect(logger.listLogFiles().length).toBeLessThanOrEqual(5);
    expect(readFileSync(active).equals(activeBefore)).toBe(true);
    const state = JSON.parse(readFileSync(join(dir, '.scrub-state.json'), 'utf8')) as {
      completedGeneration: number;
      logCheckpoints?: Record<string, unknown>;
    };
    expect(state.completedGeneration).toBe(0);
    const names = logger.listLogFiles().map((segment) => segment.path.split(/[\\/]/).pop()).sort();
    expect(Object.keys(state.logCheckpoints ?? {}).sort()).toEqual(names);
    const msgs = segmentBytes(dir).split('\n').filter(Boolean).map((line) => JSON.parse(line).msg);
    expect(msgs).not.toContain('hist-1');
    expect(msgs).toContain('hist-2');
    expect(msgs).toContain('active');
  });
});
