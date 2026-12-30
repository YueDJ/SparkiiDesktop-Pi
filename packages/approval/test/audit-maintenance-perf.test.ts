import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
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

/** Process CPU time (ms) excludes OS preemption on oversubscribed parallel CI workers. */
function cpuMs(): number {
  // threadCpuUsage measures only this main thread (excludes OS preemption and background GC threads).
  const usage = typeof process.threadCpuUsage === 'function' ? process.threadCpuUsage() : process.cpuUsage();
  return (usage.user + usage.system) / 1000;
}
/** Measures actual synchronous CPU slices between cooperative yields (robust under parallel CI load). */
function startSliceMonitor(intervalMs = 10) {
  let sliceStart = cpuMs();
  let maxSlice = 0;
  let yields = 0;
  const timer = setInterval(() => {
    const now = cpuMs();
    maxSlice = Math.max(maxSlice, now - sliceStart);
    sliceStart = now;
  }, intervalMs);
  const yieldImpl = async () => {
    const now = cpuMs();
    maxSlice = Math.max(maxSlice, now - sliceStart);
    yields += 1;
    await new Promise<void>((resolve) => setImmediate(resolve));
    sliceStart = cpuMs();
  };
  return {
    yieldImpl,
    stop: () => {
      clearInterval(timer);
      maxSlice = Math.max(maxSlice, cpuMs() - sliceStart);
      return { maxSlice, yields };
    },
  };
}

function seed(store: AuditStore, count: number, baseTs: number, action = 'workspace-file.read') {
  const db = (store as unknown as { db: Database.Database }).db;
  const insert = db.prepare(`INSERT INTO audit
    (id, ts, actor, action, resource, payload_summary, decision, session_id, event_count)
    VALUES (?, ?, 'u', ?, ?, 'raw', 'allowed', ?, 1)`);
  db.transaction(() => {
    for (let i = 0; i < count; i += 1) {
      insert.run(`p-${i}`, baseTs + (i % 3600) * 1000, action, `f-${i % 50}.md`, `s-${i % 5}`);
    }
  })();
}

describe('P1-4 50k audit maintenance event-loop lag (<100ms hard)', () => {
  it('compactReadHistory on 50k single-day rows (auto fallback) stays under 100ms lag and conserves weight', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'audit-perf-compact-'));
    dirs.push(dir);
    const store = new AuditStore(join(dir, 'audit.db'));
    stores.push(store);
    const base = new Date(2027, 0, 5, 10, 0, 0).getTime();
    seed(store, 50_000, base);
    const monitor = startSliceMonitor();
    const result = await store.compactReadHistory({ yieldImpl: monitor.yieldImpl });
    const { maxSlice, yields } = monitor.stop();
    expect(yields).toBeGreaterThan(0);
    expect(maxSlice).toBeLessThan(100);
    expect(result?.coalesced).toBe(50_000);
    const rows = await store.query({ action: 'workspace-file.read', limit: 500 });
    const total = rows.reduce((sum, row) => sum + (row.eventCount ?? 1), 0);
    expect(total).toBe(50_000);
  }, 120_000);

  it('archive of ~49k rows stays under 100ms lag, deletes only after verify, and is idempotent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'audit-perf-archive-'));
    dirs.push(dir);
    const store = new AuditStore(join(dir, 'audit.db'));
    stores.push(store);
    const base = new Date(2027, 0, 5, 10, 0, 0).getTime();
    seed(store, 50_000, base, 'proposal.created');
    const monitor = startSliceMonitor();
    const result = await store.archive({ maxRows: 1_000, retentionDays: 90, now: base + 86_400_000, yieldImpl: monitor.yieldImpl });
    const { maxSlice, yields } = monitor.stop();
    expect(yields).toBeGreaterThan(0);
    expect(maxSlice).toBeLessThan(100);
    expect(result.archived).toBe(49_000);
    expect(result.remaining).toBe(1_000);
    const archivedDb = new Database(result.files[0]!);
    const archivedCount = archivedDb.prepare('SELECT count(*) AS c FROM audit').get() as { c: number };
    const archivedDistinct = archivedDb.prepare('SELECT count(DISTINCT id) AS c FROM audit').get() as { c: number };
    archivedDb.close();
    expect(archivedCount.c).toBe(49_000);
    expect(archivedDistinct.c).toBe(49_000);
    expect(await store.count({ action: 'proposal.created' })).toBe(1_000);
  }, 120_000);
});
