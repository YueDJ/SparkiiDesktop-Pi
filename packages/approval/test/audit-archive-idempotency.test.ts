import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AuditStore } from '../src/audit.js';

const dirs: string[] = [];
const stores: AuditStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) { try { store.close(); } catch { /* ignore */ } }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const LEGACY_SCHEMA = `CREATE TABLE audit (
  id TEXT PRIMARY KEY, ts INTEGER, actor TEXT, action TEXT,
  resource TEXT, payload_summary TEXT, decision TEXT, model_route TEXT,
  session_id TEXT, task_id TEXT, action_id TEXT, rule_id TEXT,
  capability TEXT, payload_hash TEXT, platform TEXT, sandbox_version TEXT,
  event_count INTEGER NOT NULL DEFAULT 1, first_ts INTEGER, coalesce_key TEXT)`;

function setup(rowCount = 6) {
  const dir = mkdtempSync(join(tmpdir(), 'audit-archive-idem-'));
  dirs.push(dir);
  const store = new AuditStore(join(dir, 'audit.db'));
  stores.push(store);
  const db = (store as unknown as { db: Database.Database }).db;
  const now = new Date(2027, 2, 10, 12, 0, 0).getTime();
  const insert = db.prepare(`INSERT INTO audit
    (id, ts, actor, action, resource, payload_summary, decision, risk, scope, event_count, first_ts)
    VALUES (?, ?, 'agent', ?, ?, ?, ?, ?, ?, 1, ?)`);
  for (let i = 0; i < rowCount; i += 1) {
    const ts = now - (rowCount - i) * 1000;
    insert.run(`row-${i}`, ts, 'action.ask', `f-${i}`, `summary-${i}`, 'allowed', 'write', 'external', ts);
  }
  const archiveDir = join(dir, 'archive');
  mkdirSync(archiveDir, { recursive: true });
  return { dir, store, db, archiveDir, now };
}

function archiveFile(archiveDir: string): string {
  return join(archiveDir, 'audit-archive-2027-03.db');
}

describe('P1-4 audit archive idempotency (B8)', () => {
  it('mid-write failure keeps main rows intact; retry upserts without constraint and archives each id once', async () => {
    const { store, archiveDir, db } = setup(6);
    const before = db.prepare('SELECT id, ts, payload_summary FROM audit ORDER BY id').all();
    const file = archiveFile(archiveDir);
    const old = new Database(file);
    old.exec(LEGACY_SCHEMA);
    old.exec(`CREATE TRIGGER fail_mid BEFORE INSERT ON audit WHEN NEW.id = 'row-3'
      BEGIN SELECT RAISE(ABORT, 'injected mid-archive failure'); END`);
    old.close();

    await expect(store.archive({ maxRows: 0, archiveBatchSize: 2, archiveDir })).rejects.toThrow(/injected/);
    // Main DB untouched and no audit.archived event appended.
    const after = db.prepare('SELECT id, ts, payload_summary FROM audit ORDER BY id').all();
    expect(after).toEqual(before);
    expect(await store.query({ action: 'audit.archived' })).toHaveLength(0);

    const cleanup = new Database(file);
    cleanup.exec('DROP TRIGGER fail_mid');
    // First batch committed before the second batch failed -> 2 rows exist; ensure legacy 19-col got risk/scope.
    const partial = cleanup.prepare('SELECT count(*) AS c FROM audit').get() as { c: number };
    expect(partial.c).toBeGreaterThan(0);
    expect(cleanup.prepare('PRAGMA table_info(audit)').all()).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'risk' }), expect.objectContaining({ name: 'scope' }),
    ]));
    cleanup.close();

    const result = await store.archive({ maxRows: 0, archiveBatchSize: 2, archiveDir });
    expect(result.archived).toBe(6);
    expect(result.remaining).toBe(0);
    const archived = new Database(file);
    const counts = archived.prepare('SELECT count(*) AS total, count(DISTINCT id) AS distinctIds FROM audit').get() as {
      total: number; distinctIds: number;
    };
    expect(counts).toEqual({ total: 6, distinctIds: 6 });
    const ids = (archived.prepare('SELECT id FROM audit ORDER BY id').all() as Array<{ id: string }>).map((r) => r.id);
    expect(ids).toEqual(['row-0', 'row-1', 'row-2', 'row-3', 'row-4', 'row-5']);
    archived.close();
    // Only the audit.archived notice remains in main DB.
    expect(await store.count()).toBe(1);
    expect(await store.count({ action: 'audit.archived' })).toBe(1);
  });

  it('verification before main delete catches a silently-skipped archive row and retries safely', async () => {
    const { store, archiveDir } = setup(5);
    const file = archiveFile(archiveDir);
    const old = new Database(file);
    old.exec(LEGACY_SCHEMA);
    old.exec(`CREATE TRIGGER skip_row BEFORE INSERT ON audit WHEN NEW.id = 'row-2'
      BEGIN SELECT RAISE(IGNORE); END`);
    old.close();

    await expect(store.archive({ maxRows: 0, archiveBatchSize: 2, archiveDir })).rejects.toThrow(/归档校验失败/);
    expect(await store.count()).toBe(5);
    expect(await store.query({ action: 'audit.archived' })).toHaveLength(0);

    const cleanup = new Database(file);
    cleanup.exec('DROP TRIGGER skip_row');
    cleanup.close();
    const result = await store.archive({ maxRows: 0, archiveBatchSize: 2, archiveDir });
    expect(result.archived).toBe(5);
    const archived = new Database(file);
    expect((archived.prepare('SELECT count(*) AS c FROM audit').get() as { c: number }).c).toBe(5);
    archived.close();
    expect((await store.query({ action: 'audit.archived' })).length).toBe(1);
  });

  it('concurrent archive calls on the same canonical archive path serialize without losing rows', async () => {
    const { store, archiveDir } = setup(4);
    const variant = join(archiveDir, '.');
    // Hold the module lock via two concurrent archive calls on the same store/runtime.
    const [first, second] = await Promise.all([
      store.archive({ maxRows: 0, archiveBatchSize: 2, archiveDir }),
      store.archive({ maxRows: 0, archiveBatchSize: 2, archiveDir: variant }),
    ]);
    expect(first.archived + second.archived).toBeGreaterThanOrEqual(4);
    const archived = new Database(archiveFile(archiveDir));
    const ids = (archived.prepare('SELECT id FROM audit ORDER BY id').all() as Array<{ id: string }>).map((r) => r.id);
    for (let i = 0; i < 4; i += 1) expect(ids.filter((id) => id === `row-${i}`)).toHaveLength(1);
    // Archive DB never contains the coalesce progress/stage tables (P1-4).
    expect(archived.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'audit_coalesce_%'").all()).toEqual([]);
    archived.close();
    // Second call archives the first audit.archived notice and writes its own -> one notice remains.
    expect(await store.count()).toBe(1);
  });
});
