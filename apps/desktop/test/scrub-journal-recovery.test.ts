import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AuditStore, registerTexts, registryFingerprintParts, scrubPaths, snapshotFromParts, type PendingData,
} from '@sparkii/approval';

function tempAudit() {
  const dir = mkdtempSync(join(tmpdir(), 'audit-scrub-'));
  const path = join(dir, 'audit.db');
  const store = new AuditStore(path);
  return { dir, path, store };
}

function stateOf(path: string) {
  return JSON.parse(readFileSync(`${path}.scrub-state.json`, 'utf8')) as {
    v: number; completedGeneration: number; registryFingerprint: string; completedAt: number; corruptRecovery?: boolean;
  };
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

function writePendingFiles(prefixBase: string, pending: PendingData, kinds: Array<'pending' | 'marker' | 'journal' | 'prev'> = ['pending', 'marker', 'journal', 'prev']) {
  const paths = scrubPaths(prefixBase);
  for (const kind of kinds) {
    if (kind === 'marker') writeFileSync(paths.marker, JSON.stringify({ v: 1, generation: pending.generation, freezeCount: pending.freezeCount }), 'utf8');
    else writeFileSync(paths[kind], JSON.stringify(pending), 'utf8');
  }
}

describe('AuditStore scrub journal/state lifecycle', () => {
  it('repeats same secret without table scan/rewrite and keeps database bytes stable', async () => {
    const { path, store } = tempAudit();
    await store.append({ actor: 'u', action: 'old', payloadSummary: 'plain' });
    store.redactTexts(['P0A_AUDIT_REPEAT_SECRET']);
    const dbBefore = readFileSync(path);
    for (let i = 0; i < 5; i += 1) {
      const started = performance.now();
      expect(store.redactTexts(['P0A_AUDIT_REPEAT_SECRET'])).toBe(0);
      expect(performance.now() - started).toBeLessThan(50);
    }
    expect(readFileSync(path).equals(dbBefore)).toBe(true);
    expect(existsSync(`${path}.scrub-pending.json`)).toBe(false);
    expect(stateOf(path).completedGeneration).toBeGreaterThanOrEqual(1);
    store.close();
  });

  it('keeps live redaction when registry persistence fails and retries same secret to completion', async () => {
    const { dir, path, store } = tempAudit();
    const secret = 'P0A_AUDIT_PERSIST_FAIL_SECRET';
    await store.append({ actor: 'u', action: 'old', payloadSummary: `before ${secret}` });
    const original = store['persistRegistry'].bind(store);
    let fail = true;
    store['persistRegistry'] = (patterns, characters) => {
      if (fail) throw new Error('injected registry failure');
      return original(patterns, characters);
    };
    expect(() => store.redactTexts([secret])).toThrow('injected registry failure');
    expect(JSON.stringify(await store.query({}))).not.toContain(secret);
    expect(await store.exportJsonl()).not.toContain(secret);
    expect(existsSync(`${path}.scrub-pending.json`)).toBe(true);
    fail = false;
    store.redactTexts([secret]);
    expect(JSON.stringify(await store.query({}))).not.toContain(secret);
    expect(existsSync(`${path}.scrub-pending.json`)).toBe(false);
    expect(stateOf(path).completedGeneration).toBeGreaterThanOrEqual(1);
    const raw = [path, `${path}-wal`].filter(existsSync).map((file) => readFileSync(file).toString('utf8')).join('\n');
    expect(raw).not.toContain(secret);
    expect(dir.length).toBeGreaterThan(0);
    store.close();
  });

  it('keeps pending when UPDATE backfill fails and finishes on retry', async () => {
    const { path, store } = tempAudit();
    const secret = 'P0A_AUDIT_UPDATE_FAIL_SECRET';
    await store.append({ actor: 'u', action: 'old', payloadSummary: secret });
    const db = (store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => unknown; all: (...args: unknown[]) => unknown[] } } }).db;
    const prepare = db.prepare.bind(db);
    let fail = true;
    db.prepare = ((sql: string) => {
      const statement = prepare(sql);
      if (fail && sql.startsWith('UPDATE audit SET')) return { ...statement, run: () => { throw new Error('injected update failure'); } };
      return statement;
    }) as typeof db.prepare;
    expect(() => store.redactTexts([secret])).toThrow('injected update failure');
    expect(JSON.stringify(await store.query({}))).not.toContain(secret);
    expect(existsSync(`${path}.scrub-pending.json`)).toBe(true);
    fail = false;
    store.redactTexts([secret]);
    expect(existsSync(`${path}.scrub-pending.json`)).toBe(false);
    expect(await store.exportJsonl()).not.toContain(secret);
    store.close();
  });

  it('allocates strictly monotonic generations and survives registry-write failure before release', async () => {
    const { path, store } = tempAudit();
    await store.append({ actor: 'u', action: 'old', payloadSummary: 'x' });
    store.redactTexts(['P0A_AUDIT_GEN_ONE']);
    const g1 = stateOf(path).completedGeneration;
    const original = store['persistRegistry'].bind(store);
    store['persistRegistry'] = () => { throw new Error('injected registry failure'); };
    expect(() => store.redactTexts(['P0A_AUDIT_GEN_TWO'])).toThrow();
    const marker = JSON.parse(readFileSync(`${path}.scrub-pending.marker`, 'utf8')) as { generation: number };
    const sidecar = JSON.parse(readFileSync(`${path}.scrub-pending.json`, 'utf8')) as { generation: number };
    expect(marker.generation).toBeGreaterThan(g1);
    expect(sidecar.generation).toBe(marker.generation);
    store['persistRegistry'] = original;
    store.redactTexts(['P0A_AUDIT_GEN_TWO']);
    const g2 = stateOf(path).completedGeneration;
    expect(g2).toBe(marker.generation);
    store.redactTexts(['P0A_AUDIT_GEN_THREE']);
    expect(stateOf(path).completedGeneration).toBeGreaterThan(g2);
    store.close();
  });

  it('classifies corrupt residual with old state as pendingUnknown, blocks read/write, and confirms quarantine', async () => {
    const { dir, path, store } = tempAudit();
    const secret = 'P0A_AUDIT_CORRUPT_PENDING_SECRET';
    await store.append({ actor: 'u', action: 'old', payloadSummary: secret });
    store.redactTexts([secret]);
    const oldState = stateOf(path);
    // 旧 state G + 不可解析残余（generation 未知）必须 pendingUnknown，不得当完成残留删除
    writeFileSync(`${path}.scrub-journal.json`, '{broken', 'utf8');
    writeFileSync(`${path}.scrub-pending.marker`, JSON.stringify({ v: 1, generation: oldState.completedGeneration + 1, freezeCount: 0 }), 'utf8');
    store.close();

    const reopened = new AuditStore(path);
    await expect(reopened.query({})).rejects.toThrow(/PRIVACY_PENDING_UNKNOWN/);
    await expect(reopened.exportJsonl()).rejects.toThrow(/PRIVACY_PENDING_UNKNOWN/);
    await expect(reopened.append({ actor: 'u', action: 'future', payloadSummary: secret })).rejects.toThrow(/PRIVACY_PENDING_UNKNOWN/);
    expect(existsSync(`${path}.scrub-journal.json`)).toBe(true);
    expect(() => reopened.recoverPendingScrub()).toThrow(/PRIVACY_PENDING_UNKNOWN/);
    await reopened.recoverPendingScrub({ confirmCorrupt: true });
    expect(existsSync(`${path}.scrub-journal.json`)).toBe(false);
    expect(existsSync(`${path}.scrub-pending.marker`)).toBe(false);
    expect(stateOf(path).corruptRecovery).toBe(true);
    expect(stateOf(path).completedGeneration).toBeGreaterThanOrEqual(oldState.completedGeneration + 1);
    const corruptDirs = readdirSync(dir).filter((name) => name.startsWith('.corrupt-'));
    expect(corruptDirs.length).toBe(1);
    expect(readFileSync(join(dir, corruptDirs[0]!, 'recovery.json'), 'utf8')).toContain('lost_pending');
    await expect(reopened.query({})).resolves.toBeDefined();
    // confirmCorrupt 后下一代 generation 仍严格大于 completedGeneration
    reopened.redactTexts(['P0A_AUDIT_AFTER_CONFIRM']);
    expect(stateOf(path).completedGeneration).toBeGreaterThan(oldState.completedGeneration + 1);
    reopened.close();
  });

  it('blocks archive for old registry without marker and allows empty registry archive', async () => {
    const fresh = tempAudit();
    expect(await fresh.store.archive({ maxRows: 1 })).toEqual({ archived: 0, remaining: 0, files: [], cutoffTs: expect.any(Number) });
    fresh.store.close();

    const dir = mkdtempSync(join(tmpdir(), 'audit-old-registry-'));
    const path = join(dir, 'audit.db');
    const registryPath = `${path}.privacy-redactions.json`;
    const snapshot = {
      patterns: [{ hash: 'a'.repeat(64), length: 4 }],
      characters: ['b'.repeat(64)],
      physicalNewline: false,
    };
    writeFileSync(registryPath, JSON.stringify({ patterns: snapshot.patterns, characters: snapshot.characters }), 'utf8');
    const store = new AuditStore(path);
    expect(registryFingerprintParts(snapshot.patterns, snapshot.characters, false)).toMatch(/^[0-9a-f]{64}$/);
    await expect(store.archive({ maxRows: 1 })).rejects.toThrow(/隐私迁移|阻断/);
    await expect(store.exportJsonl()).rejects.toThrow(/PRIVACY_MIGRATION_PENDING/);
    await store.recoverPendingScrub();
    expect(existsSync(`${path}.scrub-state.json`)).toBe(true);
    await expect(store.exportJsonl()).resolves.toBeDefined();
    await expect(store.archive({ maxRows: 1 })).resolves.toBeDefined();
    store.close();
  });
  it('treats unknown residual + valid pending copy as pendingUnknown and quarantines only on confirm', async () => {
    const { dir, path, store } = tempAudit();
    const secret1 = 'REVIEW_AUDIT_ALPHA_KNOWN';
    const secret2 = 'REVIEW_AUDIT_BETA_PENDINGONLY';
    const secret3 = 'REVIEW_AUDIT_GAMMA_UNKNOWNONLY';
    await store.append({ actor: 'u', action: 'old', payloadSummary: secret1 });
    store.redactTexts([secret1]);
    const state = stateOf(path);
    await store.append({ actor: 'u', action: 'leak', payloadSummary: `${secret2} ${secret3}` });
    store.close();
    const pending = pendingForSecrets([secret2], state.completedGeneration + 1);
    writePendingFiles(`${path}.scrub`, pending);
    writeFileSync(`${path}.scrub-unknown-new.json`, '{broken', 'utf8');
    const reopened = new AuditStore(path);
    await expect(reopened.query({})).rejects.toThrow(/PRIVACY_PENDING_UNKNOWN/);
    await expect(reopened.exportJsonl()).rejects.toThrow(/PRIVACY_PENDING_UNKNOWN/);
    await expect(reopened.append({ actor: 'u', action: 'future', payloadSummary: secret3 })).rejects.toThrow(/PRIVACY_PENDING_UNKNOWN/);
    await expect(reopened.archive({ maxRows: 1 })).rejects.toThrow(/PRIVACY_PENDING_UNKNOWN/);
    expect(existsSync(`${path}.scrub-unknown-new.json`)).toBe(true);
    expect(existsSync(`${path}.scrub-pending.json`)).toBe(true);
    expect(() => reopened.recoverPendingScrub()).toThrow(/PRIVACY_PENDING_UNKNOWN/);
    await reopened.recoverPendingScrub({ confirmCorrupt: true });
    expect(existsSync(`${path}.scrub-unknown-new.json`)).toBe(false);
    const corruptDirs = readdirSync(dir).filter((name) => name.startsWith('.corrupt-'));
    expect(corruptDirs).toHaveLength(1);
    expect(readFileSync(join(dir, corruptDirs[0]!, 'recovery.json'), 'utf8')).toContain('lost_pending_patterns');
    expect(stateOf(path).corruptRecovery).toBe(true);
    expect(JSON.stringify(await reopened.query({}))).not.toContain(secret2);
    await reopened.append({ actor: 'u', action: 'future', payloadSummary: secret2 });
    expect(JSON.stringify(await reopened.query({}))).not.toContain(secret2);
    reopened.close();
  });

  it('cleans completion residual across crash subsets without pendingUnknown or lost warnings', async () => {
    const secret = 'P0A_AUDIT_CRASH_MATRIX';
    for (const kinds of [
      ['pending', 'marker', 'journal'] as const,
      ['pending', 'marker'] as const,
      ['journal', 'marker'] as const,
      ['marker'] as const,
      ['pending', 'journal'] as const,
    ]) {
      const { dir: caseDir, path, store } = tempAudit();
      await store.append({ actor: 'u', action: 'old', payloadSummary: secret });
      store.redactTexts([secret]);
      const state = stateOf(path);
      store.close();
      const pending = pendingForSecrets([secret], state.completedGeneration);
      writePendingFiles(`${path}.scrub`, pending, [...kinds]);
      const errors: unknown[] = [];
      const spy = console.error;
      console.error = (...args: unknown[]) => errors.push(args);
      try {
        const reopened = new AuditStore(path);
        expect(JSON.stringify(await reopened.query({}))).not.toContain(secret);
        expect(existsSync(`${path}.scrub-pending.json`)).toBe(false);
        expect(existsSync(`${path}.scrub-journal.json`)).toBe(false);
        expect(existsSync(`${path}.scrub-pending.marker`)).toBe(false);
        expect(readdirSync(caseDir).filter((name) => name.includes('scrub-cleanup'))).toEqual([]);
        expect(errors).toEqual([]);
        reopened.close();
      } finally {
        console.error = spy;
      }
    }
  });

  it('recovers state-less valid pending and retries same secret without losing redaction', async () => {
    const { path, store } = tempAudit();
    const secret = 'P0A_AUDIT_STATE_MISSING_SECRET';
    await store.append({ actor: 'u', action: 'old', payloadSummary: secret });
    store.close();
    const pending = pendingForSecrets([secret], 1);
    writePendingFiles(`${path}.scrub`, pending);
    const reopened = new AuditStore(path);
    expect(JSON.stringify(await reopened.query({}))).not.toContain(secret);
    await reopened.recoverPendingScrub();
    expect(existsSync(`${path}.scrub-pending.json`)).toBe(false);
    expect(stateOf(path).completedGeneration).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(await reopened.query({}))).not.toContain(secret);
    reopened.close();
  });

  it('handles concurrent new generation during cooperative backfill and keeps both redacted', async () => {
    const { path, store } = tempAudit();
    const secretA = 'P0A_AUDIT_CONCURRENT_A';
    const secretB = 'P0A_AUDIT_CONCURRENT_B';
    const rows = (store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => unknown } } }).db;
    for (let i = 0; i < 1200; i += 1) rows.prepare('INSERT INTO audit (id, ts, actor, action, payload_summary) VALUES (?,?,?,?,?)')
      .run(`r-${i}`, 1000 + i, 'u', 'x', `row ${secretA} ${i}`);
    const first = store.redactTextsCooperative([secretA]);
    const second = store.redactTexts([secretB]);
    expect(second).toBeGreaterThanOrEqual(0);
    await first;
    expect(JSON.stringify(await store.query({}))).not.toContain(secretA);
    expect(JSON.stringify(await store.query({}))).not.toContain(secretB);
    expect(existsSync(`${path}.scrub-pending.json`)).toBe(false);
    expect(stateOf(path).completedGeneration).toBeGreaterThanOrEqual(1);
    const raw = [path, `${path}-wal`].filter(existsSync).map((file) => readFileSync(file).toString('utf8')).join('\n');
    expect(raw).not.toContain(secretA);
    expect(raw).not.toContain(secretB);
    store.close();
  });

  it('blocks export/archive/mutations when a single named pending copy is corrupt but redundant copy is valid', async () => {
    const { path, store } = tempAudit();
    const secret = 'P0A_AUDIT_NAMED_CORRUPT_SECRET';
    await store.append({ actor: 'u', action: 'old', payloadSummary: secret });
    store.close();
    const pending = pendingForSecrets([secret], 1);
    writePendingFiles(`${path}.scrub`, pending, ['pending', 'marker']);
    writeFileSync(`${path}.scrub-journal.json`, '{broken', 'utf8');
    const reopened = new AuditStore(path);
    expect(JSON.stringify(await reopened.query({}))).not.toContain(secret);
    await expect(reopened.exportJsonl()).rejects.toThrow(/JOURNAL_CORRUPT/);
    await expect(reopened.archive({ maxRows: 1 })).rejects.toThrow(/JOURNAL_CORRUPT/);
    await expect(reopened.redactTextsCooperative([secret])).rejects.toThrow(/JOURNAL_CORRUPT/);
    expect(() => reopened.redactTexts([secret])).toThrow(/JOURNAL_CORRUPT/);
    expect(() => reopened.recoverPendingScrub()).toThrow(/JOURNAL_CORRUPT/);
    await reopened.recoverPendingScrub({ confirmCorrupt: true });
    expect(existsSync(`${path}.scrub-journal.json`)).toBe(false);
    expect(JSON.stringify(await reopened.query({}))).not.toContain(secret);
    reopened.close();
  });

  it('cooperative audit backfill on 29,738 changed rows stays under 100ms max lag and cleans raw db/wal without VACUUM', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'audit-coop-perf-'));
    const path = join(dir, 'audit.db');
    const store = new AuditStore(path);
    const secret = 'P0A_AUDIT_COOP_PERF_SECRET_1234567890';
    const db = (store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => unknown }; transaction: (fn: () => void) => () => void; exec: (sql: string) => unknown } }).db;
    let vacuumCalls = 0;
    const originalExec = db.exec.bind(db);
    db.exec = ((sql: string) => {
      if (sql.includes('VACUUM')) vacuumCalls += 1;
      return originalExec(sql);
    }) as typeof db.exec;
    db.transaction(() => {
      const insert = db.prepare('INSERT INTO audit (id, ts, actor, action, resource, payload_summary, decision, event_count) VALUES (?,?,?,?,?,?,?,1)');
      for (let i = 0; i < 29738; i += 1) {
        insert.run(`id-${i}`, 1_700_000_000_000 + i, 'u', 'tool.read', 'f',
          i % 10 === 0 ? `secret ${secret} payload ${i} ${'x'.repeat(80)}` : `normal payload ${i}`, null);
      }
    })();
    let maxChunkCpuMs = 0;
    const originalChunk = store['updateAuditColumnChunk'].bind(store);
    store['updateAuditColumnChunk'] = (...args: unknown[]) => {
      const cpuStart = process.cpuUsage();
      const result = originalChunk(...args);
      const cpu = process.cpuUsage(cpuStart);
      maxChunkCpuMs = Math.max(maxChunkCpuMs, (cpu.user + cpu.system) / 1000);
      return result;
    };
    const started = performance.now();
    const changed = await store.redactTextsCooperative([secret]);
    const elapsed = performance.now() - started;
    expect(changed).toBeGreaterThan(0);
    expect(maxChunkCpuMs).toBeLessThan(100);
    expect(vacuumCalls).toBe(0);
    expect(elapsed).toBeLessThan(20000);
    const raw = [path, `${path}-wal`].filter(existsSync).map((file) => readFileSync(file).toString('utf8')).join('\n');
    expect(raw).not.toContain(secret);
    expect(existsSync(`${path}.scrub-pending.json`)).toBe(false);
    expect(stateOf(path).completedGeneration).toBeGreaterThanOrEqual(1);
    store.close();
  }, 30000);

});
