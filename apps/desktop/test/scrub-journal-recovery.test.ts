import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AuditStore, registryFingerprintParts } from '@sparkii/approval';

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
    await store.recoverPendingScrub();
    expect(existsSync(`${path}.scrub-state.json`)).toBe(true);
    await expect(store.archive({ maxRows: 1 })).resolves.toBeDefined();
    store.close();
  });
});
