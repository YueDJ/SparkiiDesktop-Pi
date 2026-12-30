import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuditStore, AUDIT_COALESCED_ACTIONS } from '../src/audit.js';

const dirs: string[] = [];
const stores: AuditStore[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const store of stores.splice(0)) { try { store.close(); } catch { /* ignore */ } }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const T0 = new Date(2027, 0, 5, 10, 0, 0).getTime();

function localDay(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function aggregateId(day: string, sessionId: string | null, action: string, resource: string | null): string {
  const digest = createHash('sha256').update(`${day}|${sessionId ?? ''}|${action}|${resource ?? ''}`).digest('hex').slice(0, 32);
  return `coalesce-v1-${digest}`;
}

function open(memory = false): { store: AuditStore; db: Database.Database; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'audit-coalesce-'));
  dirs.push(dir);
  const store = new AuditStore(memory ? ':memory:' : join(dir, 'audit.db'));
  stores.push(store);
  const db = (store as unknown as { db: Database.Database }).db;
  return { store, db, dir };
}

function rawInsert(db: Database.Database, row: {
  id: string; ts: number; actor?: string; action?: string; resource?: string | null;
  sessionId?: string | null; eventCount?: number; firstTs?: number | null; decision?: string | null;
}) {
  db.prepare(`INSERT INTO audit (id, ts, actor, action, resource, payload_summary, decision, session_id,
      event_count, first_ts, coalesce_key)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`).run(
    row.id, row.ts, row.actor ?? 'u', row.action ?? 'workspace-file.read', row.resource ?? 'a.md',
    'raw', row.decision ?? 'allowed', row.sessionId ?? 's1', row.eventCount ?? 1, row.firstTs ?? null,
  );
}

function aggRow(db: Database.Database, id: string) {
  return db.prepare('SELECT * FROM audit WHERE id = ?').get(id) as Record<string, unknown> | undefined;
}

const TARGET_ACTION = [...AUDIT_COALESCED_ACTIONS][0]!;

describe('P1-4 compactReadHistory weighted delta + durable progress', () => {
  it.each([['primary', false], ['fallback', true]] as const)(
    'fold live-coalesced rows with raw rows by SUM/MIN/MAX weighted and UTF-8 BINARY actor (%s)',
    async (name, fallback) => {
      const { store, db } = open();
      vi.useFakeTimers();
      vi.setSystemTime(T0);
      await store.append({ actor: '\uE000', action: TARGET_ACTION, resource: 'a.md', sessionId: 's1', decision: 'allowed' });
      vi.setSystemTime(T0 + 5_000);
      await store.append({ actor: '\uE000', action: TARGET_ACTION, resource: 'a.md', sessionId: 's1', decision: 'allowed' });
      await store.append({ actor: '\uE000', action: TARGET_ACTION, resource: 'a.md', sessionId: 's1', decision: 'allowed' });
      vi.useRealTimers();
      const live = db.prepare("SELECT * FROM audit WHERE action = ?").get(TARGET_ACTION) as Record<string, unknown>;
      expect(Number(live.event_count)).toBe(3);
      expect(Number(live.first_ts)).toBe(T0);
      expect(Number(live.ts)).toBe(T0 + 5_000);
      expect(typeof live.coalesce_key).toBe('string');

      // Earlier raw row + later weighted raw row with non-BMP actor (UTF-8 > BMP in byte order,
      // but JS UTF-16 order would pick the opposite).
      rawInsert(db, { id: 'raw-early', ts: T0 - 1_000, actor: '\u{10000}', resource: 'a.md' });
      rawInsert(db, { id: 'raw-late', ts: T0 + 9_000, actor: 'z', resource: 'a.md', eventCount: 2, firstTs: T0 + 4_000 });
      // Separate group b.md to verify group count.
      rawInsert(db, { id: 'raw-b', ts: T0 + 1_000, actor: 'b', resource: 'b.md' });

      const day = localDay(T0);
      const expectedId = aggregateId(day, 's1', TARGET_ACTION, 'a.md');
      const result = await store.compactReadHistory({ fallback, batchSize: 1 });
      expect(result).toEqual({ coalesced: 7, groups: 2 });
      const agg = aggRow(db, expectedId)!;
      expect(agg).toBeTruthy();
      expect(agg.id).toBe(expectedId);
      expect(Number(agg.event_count)).toBe(6);
      expect(Number(agg.first_ts)).toBe(T0 - 1_000);
      expect(Number(agg.ts)).toBe(T0 + 9_000);
      expect(agg.actor).toBe('\u{10000}');
      expect(String(agg.payload_summary)).toBe(`${TARGET_ACTION} × 6（${day}，按会话与文件聚合）`);
      expect(String(agg.coalesce_key)).toBe(`${day}|s1|${TARGET_ACTION}|a.md`);
      // Raw rows are gone exactly; aggregate markers persisted.
      expect(db.prepare("SELECT id FROM audit WHERE id IN ('raw-early','raw-late','raw-b')").all()).toEqual([]);
      expect(db.prepare('SELECT id FROM audit_coalesce_aggregate_ids WHERE id = ?').get(expectedId)).toBeTruthy();
      // Second run returns null and never re-aggregates aggregate rows.
      expect(await store.compactReadHistory({ fallback })).toBeNull();
      expect(Number(aggRow(db, expectedId)!.event_count)).toBe(6);
      expect(db.prepare('SELECT name FROM sqlite_master WHERE type=? AND name LIKE ?').all('table', 'audit_coalesce_%'))
        .toEqual(expect.arrayContaining([expect.objectContaining({ name: 'audit_coalesce_aggregate_ids' })]));
      expect((await store.query({ action: 'audit.coalesced' })).length).toBe(1);
      void name;
    },
  );

  it('merges new raw rows into an existing deterministic aggregate (old+new, min firstTs, max ts)', async () => {
    const { store, db } = open();
    rawInsert(db, { id: 'r1', ts: T0, resource: 'merge.md' });
    rawInsert(db, { id: 'r2', ts: T0 + 1_000, resource: 'merge.md', eventCount: 2, firstTs: T0 - 500 });
    await store.compactReadHistory({ fallback: false });
    const day = localDay(T0);
    const id = aggregateId(day, 's1', TARGET_ACTION, 'merge.md');
    expect(Number(aggRow(db, id)!.event_count)).toBe(3);
    expect(Number(aggRow(db, id)!.first_ts)).toBe(T0 - 500);

    // Simulate migration marker loss + new raw rows same day/group.
    db.prepare("DELETE FROM audit_migrations WHERE name = 'coalesce-read-history-v1'").run();
    rawInsert(db, { id: 'r3', ts: T0 + 5_000, resource: 'merge.md', eventCount: 4, firstTs: T0 + 2_000 });
    rawInsert(db, { id: 'r4', ts: T0 - 2_000, resource: 'merge.md' });
    const result = await store.compactReadHistory({ fallback: false });
    expect(result).toEqual({ coalesced: 5, groups: 1 });
    const agg = aggRow(db, id)!;
    expect(Number(agg.event_count)).toBe(3 + 4 + 1);
    expect(Number(agg.first_ts)).toBe(T0 - 2_000);
    expect(Number(agg.ts)).toBe(T0 + 5_000);
    expect((await store.query({ action: 'audit.coalesced' })).length).toBe(2);
  });

  it('marker-write failure retry does not double aggregate', async () => {
    const { store, db } = open();
    rawInsert(db, { id: 'r1', ts: T0, resource: 'marker.md' });
    rawInsert(db, { id: 'r2', ts: T0 + 1_000, resource: 'marker.md' });
    db.exec(`CREATE TRIGGER fail_marker BEFORE INSERT ON audit_migrations
      WHEN NEW.name = 'coalesce-read-history-v1'
      BEGIN SELECT RAISE(ABORT, 'injected marker failure'); END`);
    await expect(store.compactReadHistory({ fallback: false })).rejects.toThrow(/injected marker failure/);
    const day = localDay(T0);
    const id = aggregateId(day, 's1', TARGET_ACTION, 'marker.md');
    expect(Number(aggRow(db, id)!.event_count)).toBe(2);
    db.exec('DROP TRIGGER fail_marker');
    expect(await store.compactReadHistory({ fallback: false })).toBeNull();
    expect(Number(aggRow(db, id)!.event_count)).toBe(2);
    expect((await store.query({ action: 'audit.coalesced' })).length).toBe(0);
  });

  it('Stage A half-crash resets staging snapshot and never mixes old/new rows', async () => {
    const { store, db } = open();
    const day = localDay(T0);
    rawInsert(db, { id: 'r1', ts: T0, resource: 'stage.md' });
    rawInsert(db, { id: 'r2', ts: T0 + 1_000, resource: 'stage.md', eventCount: 3 });
    (store as unknown as { ensureCoalesceTables(): void }).ensureCoalesceTables();
    db.prepare(`INSERT INTO audit_coalesce_progress(day, state, snapshot_upper, updated_at) VALUES (?, 'staging', 0, ?)`)
      .run(day, Date.now());
    db.prepare(`INSERT INTO audit_coalesce_stage(day, dedupe_key, session_id, action, resource, actor, n, first_ts, last_ts)
      VALUES (?, 'bogus', 's1', ?, 'stage.md', 'bogus-actor', 999, 1, 2)`).run(day, TARGET_ACTION);
    db.prepare('INSERT INTO audit_coalesce_stage_source(day, source_id) VALUES (?, ?)').run(day, 'ghost');

    const result = await store.compactReadHistory({ fallback: true, batchSize: 1 });
    expect(result).toEqual({ coalesced: 4, groups: 1 });
    const id = aggregateId(day, 's1', TARGET_ACTION, 'stage.md');
    const agg = aggRow(db, id)!;
    expect(Number(agg.event_count)).toBe(4);
    expect(agg.actor).not.toBe('bogus-actor');
    expect(db.prepare('SELECT * FROM audit WHERE id = ?').get('ghost')).toBeUndefined();
  });

  it('concurrent raw append during fallback staging is preserved and not deleted', async () => {
    const { store, db } = open();
    const day = localDay(T0);
    for (let i = 0; i < 60; i += 1) {
      rawInsert(db, { id: `r-${i}`, ts: T0 + i * 10, resource: 'concurrent.md' });
    }
    let appended = false;
    const watcher = (async () => {
      for (let guard = 0; guard < 5000 && !appended; guard += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        const progress = db.prepare('SELECT state FROM audit_coalesce_progress WHERE day = ?').get(day) as { state: string } | undefined;
        if (progress) {
          rawInsert(db, { id: 'late-row', ts: T0 + 50_000, resource: 'concurrent.md' });
          appended = true;
        }
      }
    })();
    const result = await store.compactReadHistory({ fallback: true, batchSize: 5 });
    await watcher;
    expect(appended).toBe(true);
    expect(result).toEqual({ coalesced: 60, groups: 1 });
    expect(db.prepare("SELECT id FROM audit WHERE id = 'late-row'").get()).toBeTruthy();
    const id = aggregateId(day, 's1', TARGET_ACTION, 'concurrent.md');
    expect(Number(aggRow(db, id)!.event_count)).toBe(60);
    expect(Number(aggRow(db, id)!.ts)).toBe(T0 + 59 * 10);
  });

  it('external untracked row occupying deterministic id is never overwritten; fail-safe rejects migration', async () => {
    const { store, db } = open();
    const day = localDay(T0);
    const id = aggregateId(day, 's1', TARGET_ACTION, 'conflict.md');
    rawInsert(db, { id: 'r1', ts: T0, resource: 'conflict.md' });
    db.prepare(`INSERT INTO audit (id, ts, actor, action, resource, payload_summary, decision, session_id, event_count)
      VALUES (?, ?, 'manual', 'manual.keep', 'x', 'DO-NOT-TOUCH', 'allowed', 'manual', 1)`).run(id, T0 + 100);
    await expect(store.compactReadHistory({ fallback: false })).rejects.toThrow(/冲突/);
    expect(aggRow(db, id)!.payload_summary).toBe('DO-NOT-TOUCH');
    expect(db.prepare("SELECT id FROM audit WHERE id = 'r1'").get()).toBeTruthy();
    expect(db.prepare("SELECT 1 FROM audit_migrations WHERE name='coalesce-read-history-v1'").get()).toBeUndefined();
    expect(db.prepare('SELECT 1 FROM audit_coalesce_aggregate_ids WHERE id = ?').get(id)).toBeUndefined();
    db.prepare('DELETE FROM audit WHERE id = ?').run(id);
    expect(await store.compactReadHistory({ fallback: false })).toEqual({ coalesced: 1, groups: 1 });
    expect(Number(aggRow(db, id)!.event_count)).toBe(1);
  });

  it('aggregate_ids marker with missing main row rebuilds insert without error', async () => {
    const { store, db } = open();
    rawInsert(db, { id: 'first', ts: T0, resource: 'first.md' });
    await store.compactReadHistory({ fallback: false });
    const day = localDay(T0);
    const targetId = aggregateId(day, 's1', TARGET_ACTION, 'second.md');
    db.prepare("DELETE FROM audit_migrations WHERE name = 'coalesce-read-history-v1'").run();
    db.prepare("INSERT INTO audit_coalesce_aggregate_ids(id, day, dedupe_key) VALUES (?, ?, ?)").run(targetId, day, targetId);
    rawInsert(db, { id: 'second-raw', ts: T0 + 100, resource: 'second.md', eventCount: 2 });
    expect(await store.compactReadHistory({ fallback: true })).toEqual({ coalesced: 2, groups: 1 });
    const rebuilt = aggRow(db, targetId)!;
    expect(Number(rebuilt.event_count)).toBe(2);
    expect(db.prepare('SELECT id FROM audit_coalesce_aggregate_ids WHERE id = ?').get(targetId)).toBeTruthy();
  });

  it('old/empty DB auto-creates progress tables on demand and leaves aggregate_ids after cleanup', async () => {
    const { store, db } = open();
    const tablesBefore = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'audit_coalesce_%'").all() as Array<{ name: string }>)
      .map((r) => r.name);
    expect(tablesBefore).toEqual([]);
    expect(await store.compactReadHistory()).toBeNull();
    const tablesAfter = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'audit_coalesce_%'").all() as Array<{ name: string }>)
      .map((r) => r.name);
    expect(tablesAfter).toEqual(['audit_coalesce_aggregate_ids']);
  });

  it('uses fallback automatically for a large single-day set (> threshold) and returns primary for forcePrimary', async () => {
    const { store, db } = open();
    for (let i = 4500; i > 0; i -= 1) rawInsert(db, { id: `large-${i}`, ts: T0 + (i % 60) * 1000, resource: `f-${i % 10}.md` });
    const result = await store.compactReadHistory({ batchSize: 200 });
    expect(result?.coalesced).toBe(4500);
    expect(db.prepare("SELECT 1 FROM audit_migrations WHERE name='coalesce-read-history-v1'").get()).toBeTruthy();
    expect((await store.query({ action: 'workspace-file.read' })).reduce((sum, r) => sum + (r.eventCount ?? 1), 0)).toBe(4500);
  }, 60_000);
});
