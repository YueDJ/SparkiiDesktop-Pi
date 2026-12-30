// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { RadarCapabilities } from '@sparkii/connectors';
import { RadarLifecycleService, type RadarCacheChangedEvent } from '../electron/main/radar-lifecycle-service.js';
import {
  RADAR_SYNC_INTERVAL_MS,
  RadarSyncCoordinator,
  type RadarSyncRequestResult,
  type RadarSyncScheduler,
} from '../electron/main/radar-sync-coordinator.js';
import type { RadarCapabilityProbe } from '../electron/main/radar-capability-probe.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'radar-perf-'));
  dirs.push(dir);
  return dir;
}

function tender(id: string, revision: number, extra: Record<string, unknown> = {}) {
  return {
    id, title: `商机 ${id}`, revision, archiveState: 'active', archivedAt: null, archiveReason: null,
    version: 1, contentVersion: 1, attachmentsVersion: 0,
    updatedAt: '2026-12-24T10:00:00+08:00', ...extra,
  };
}

function deltaPage(input: {
  items?: unknown[]; removed?: Array<{ id: string; reason: string; revision: number }>;
  nextCursor?: string | null; hasMore?: boolean; syncToken?: string | null;
}) {
  return {
    items: input.items ?? [],
    removed: input.removed ?? [],
    nextCursor: input.nextCursor ?? null,
    hasMore: input.hasMore ?? false,
    syncToken: input.syncToken ?? null,
  };
}

function fakeCapabilities(caps: RadarCapabilities = { lifecycle: true, delta: true, annotations: true, writeIdempotency: true }): RadarCapabilityProbe {
  const snapshot = {
    state: 'ready', legacy: false, confirmed: true, enabled: caps,
  };
  return {
    snapshot: () => snapshot,
    deltaEnabled: () => caps.delta === true,
    lifecycleEnabled: () => caps.lifecycle === true,
    annotationsEnabled: () => caps.annotations === true,
    writeIdempotencyEnabled: () => caps.writeIdempotency === true,
  } as unknown as RadarCapabilityProbe;
}

function seedRows(lifecycle: RadarLifecycleService, accountKey: string, count: number): number {
  const state = lifecycle.ensureSyncState(accountKey);
  const stmt = lifecycle.database.prepare(`
    INSERT INTO radar_tender(
      account_key, id, revision, detail_revision, content_version, attachments_version,
      archive_state, archived_at, archive_reason, title, buyer, deadline, updated_at,
      payload_json, fetched_at, hidden, hidden_reason, generation
    ) VALUES (?, ?, 1, NULL, 1, 0, 'active', NULL, NULL, ?, NULL, NULL, '2026-12-24T10:00:00+08:00', ?, 1, 0, NULL, ?)
  `);
  const run = lifecycle.database.transaction(() => {
    for (let i = 0; i < count; i += 1) {
      const id = `seed-${i}`;
      stmt.run(accountKey, id, `Seed ${id}`, JSON.stringify(tender(id, 1)), state.generation);
    }
  });
  run();
  return state.generation;
}

function createFakeScheduler() {
  let now = 1_700_000_000_000;
  const timers = new Map<number, { fn: () => void; at: number }>();
  const delays: number[] = [];
  let seq = 0;
  const scheduler: RadarSyncScheduler = {
    now: () => now,
    setTimeout: (fn, ms) => {
      seq += 1;
      delays.push(ms);
      timers.set(seq, { fn, at: now + ms });
      return seq;
    },
    clearTimeout: (handle) => { if (typeof handle === 'number') timers.delete(handle); },
  };
  return {
    scheduler,
    delays: () => [...delays],
    pending: () => timers.size,
    async advance(ms: number) {
      now += ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= now).sort((a, b) => a[1].at - b[1].at);
        if (!due.length) break;
        const [id, t] = due[0]!;
        timers.delete(id);
        t.fn();
        for (let i = 0; i < 10; i += 1) await Promise.resolve();
        await new Promise<void>((r) => setImmediate(r));
      }
    },
  };
}

describe('P0-6 radar apply performance + event deferral', () => {
  it('100-item single page stays under the 50 ms hard synchronous budget (deferEvents and default sync)', () => {
    const base = tempDir();
    const lifecycle = new RadarLifecycleService({ dataDir: base, now: () => 1000 });
    try {
      const generation = seedRows(lifecycle, 'user-perf', 5000);
      // Warm up JIT / SQLite page cache with an empty page on the same generation.
      lifecycle.applyDeltaPageForCoordinator('user-perf', {
        items: [], removed: [], full: false, generation, hasMore: true, syncToken: null, now: 1000, deferEvents: true,
      });
      const items = Array.from({ length: 100 }, (_, i) => tender(
        i < 70 ? `seed-${i}` : `new-${i}`,
        i < 70 ? 2 : 1,
        i === 0 ? { attachments: [{ id: 'att-1' }] } : undefined,
      ));
      const removed = Array.from({ length: 5 }, (_, i) => ({
        id: `seed-${100 + i}`, reason: 'archived', revision: 2,
      }));
      const t0 = performance.now();
      const deferred = lifecycle.applyDeltaPageForCoordinator('user-perf', {
        items, removed, full: false, generation, hasMore: false, syncToken: 'tok-perf',
        now: 1000, deferEvents: true,
      });
      const deferMs = performance.now() - t0;
      expect(deferred.applied).toBe(true);
      expect(deferred.events).toHaveLength(105);
      expect(deferred.committed).toBe(true);
      expect(deferMs).toBeLessThan(50);

      // Default synchronous call includes event dispatch inside the same synchronous block.
      const items2 = Array.from({ length: 100 }, (_, i) => tender(`sync-${i}`, 1));
      const events: RadarCacheChangedEvent[] = [];
      const unsubscribe = lifecycle.onCacheChanged((event) => events.push(event));
      const t1 = performance.now();
      const syncResult = lifecycle.applyDeltaPageForCoordinator('user-perf', {
        items: items2, removed: [], full: false, generation, hasMore: true, syncToken: null, now: 1000,
      });
      const syncMs = performance.now() - t1;
      unsubscribe();
      expect(syncResult.applied).toBe(true);
      expect(syncResult).not.toHaveProperty('events');
      expect(events).toHaveLength(100);
      expect(syncMs).toBeLessThan(50);
    } finally {
      lifecycle.close();
    }
  });

  it('1000-item 10-page coordinator delta stays under 100 ms max event-loop lag with ordered events', async () => {
    const base = tempDir();
    const lifecycle = new RadarLifecycleService({ dataDir: base, now: () => 1000 });
    const events: RadarCacheChangedEvent[] = [];
    lifecycle.onCacheChanged((event) => events.push(event));
    lifecycle.ensureSyncState('user-A');
    let pageIndex = 0;
    const coordinator = new RadarSyncCoordinator({
      lifecycle,
      capabilities: fakeCapabilities(),
      resolveAccount: () => ({ state: 'confirmed', accountKey: 'user-A' }),
      request: async (): Promise<RadarSyncRequestResult> => {
        const p = pageIndex;
        pageIndex += 1;
        return {
          ok: true,
          status: 200,
          data: deltaPage({
            items: Array.from({ length: 100 }, (_, i) => tender(`T-${p}-${i}`, 1)),
            nextCursor: p < 9 ? `cursor-${p + 1}` : null,
            hasMore: p < 9,
            syncToken: p === 9 ? 'tok-final' : null,
          }),
        };
      },
      yieldToMain: () => new Promise<void>((resolve) => setImmediate(resolve)),
    });
    let lastTick = performance.now();
    let maxLag = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      const lag = now - lastTick - 5;
      if (lag > maxLag) maxLag = lag;
      lastTick = now;
    }, 5);
    try {
      const result = await coordinator.sync('manual');
      expect(result).toMatchObject({ ok: true, status: 'synced', pages: 10, itemsAccepted: 1000 });
      const upserted = events.filter((event) => event.reason === 'tender-upserted');
      expect(upserted).toHaveLength(1000);
      expect(upserted[0]?.tenderId).toBe('T-0-0');
      expect(upserted.at(-1)?.tenderId).toBe('T-9-99');
      expect(events.filter((event) => event.reason === 'sync-status').length).toBe(2);
      expect(events.some((event) => event.reason === 'rebuilding-started')).toBe(true);
      expect(lifecycle.getSyncState('user-A')).toMatchObject({ syncToken: 'tok-final' });
      expect(maxLag).toBeLessThan(100);
    } finally {
      clearInterval(timer);
      coordinator.dispose();
      lifecycle.close();
    }
  });

  it('drops remaining old-account events after epoch/account switch, clears queue, keeps committed token isolated', async () => {
    const base = tempDir();
    const lifecycle = new RadarLifecycleService({ dataDir: base, now: () => 1000 });
    const events: RadarCacheChangedEvent[] = [];
    lifecycle.onCacheChanged((event) => events.push(event));
    lifecycle.ensureSyncState('user-A');
    lifecycle.ensureSyncState('user-B');
    let yieldCount = 0;
    let resolveFirstYield!: () => void;
    const firstYield = new Promise<void>((resolve) => { resolveFirstYield = resolve; });
    const coordinator = new RadarSyncCoordinator({
      lifecycle,
      capabilities: fakeCapabilities(),
      resolveAccount: () => ({ state: 'confirmed', accountKey: 'user-A' }),
      request: async (): Promise<RadarSyncRequestResult> => ({
        ok: true,
        status: 200,
        data: deltaPage({
          items: Array.from({ length: 100 }, (_, i) => tender(`A-${i}`, 1)),
          hasMore: false,
          syncToken: 'tok-old-committed',
        }),
      }),
      yieldToMain: async () => {
        yieldCount += 1;
        if (yieldCount === 1) {
          resolveFirstYield();
          return;
        }
        // Second batch boundary: simulate account switch/abort while old events remain queued.
        coordinator.abortAll();
      },
    });
    const syncPromise = coordinator.sync('manual');
    await firstYield;
    await new Promise<void>((resolve) => setImmediate(resolve));
    const result = await syncPromise;
    expect(result.skipped).toBe('aborted');
    expect(events.length).toBeLessThan(100);
    expect(events.every((event) => event.tenderId?.startsWith('A-') !== false)).toBe(true);
    // Token was committed inside the page transaction and is not rolled back on event discard.
    expect(lifecycle.getSyncState('user-A')).toMatchObject({ syncToken: 'tok-old-committed' });
    // New account state stays unpolluted and can commit its own token.
    expect(lifecycle.getSyncState('user-B')?.syncToken ?? null).toBeNull();
    const committed = lifecycle.applyDeltaPageForCoordinator('user-B', {
      items: [tender('B-1', 1)], removed: [], full: false,
      generation: lifecycle.getSyncState('user-B')!.generation,
      hasMore: false, syncToken: 'tok-new-B', now: 1000, deferEvents: true,
    });
    expect(committed).toMatchObject({ applied: true, committed: true });
    expect(lifecycle.getSyncState('user-B')).toMatchObject({ syncToken: 'tok-new-B' });
    expect(lifecycle.getSyncState('user-A')).toMatchObject({ syncToken: 'tok-old-committed' });
    coordinator.dispose();
    lifecycle.close();
  });

  it('startPeriodicTimer defaults to 300_000 first beat and honors deterministic production offset', async () => {
    const base = tempDir();
    const lifecycle = new RadarLifecycleService({ dataDir: base, now: () => 111000 });
    const fake = createFakeScheduler();
    const coordinator = new RadarSyncCoordinator({
      lifecycle,
      capabilities: fakeCapabilities(),
      resolveAccount: () => ({ state: 'local', accountKey: 'local' }),
      request: async () => ({ ok: true, status: 200, data: deltaPage({}) }),
      scheduler: fake.scheduler,
    });
    try {
      const stop = coordinator.startPeriodicTimer();
      expect(fake.delays()).toEqual([RADAR_SYNC_INTERVAL_MS]);
      expect(RADAR_SYNC_INTERVAL_MS).toBe(300_000);
      stop();
      // Clear recorded timer; next start uses production offset.
      const offset = 123_456;
      const offsetCoordinator = new RadarSyncCoordinator({
        lifecycle,
        capabilities: fakeCapabilities(),
        resolveAccount: () => ({ state: 'local', accountKey: 'local' }),
        request: async () => ({ ok: true, status: 200, data: deltaPage({}) }),
        scheduler: fake.scheduler,
        initialPeriodicDelayMs: offset,
      });
      const stop2 = offsetCoordinator.startPeriodicTimer();
      expect(fake.delays().at(-1)).toBe(offset);
      expect(fake.pending()).toBeGreaterThan(0);
      stop2();
      offsetCoordinator.dispose();
    } finally {
      coordinator.dispose();
      lifecycle.close();
    }
  });

  it('keeps DB-dependent revision/tombstone/generation decisions inside the transaction', () => {
    const base = tempDir();
    const lifecycle = new RadarLifecycleService({ dataDir: base, now: () => 1000 });
    try {
      const generation = lifecycle.ensureSyncState('user-A').generation;
      const first = lifecycle.applyDeltaPageForCoordinator('user-A', {
        items: [tender('T-1', 5, { title: 'v5' })], removed: [], full: false,
        generation, hasMore: true, syncToken: null, now: 1000, deferEvents: true,
      });
      expect(first.itemsAccepted).toBe(1);
      // Stale same-path item below stored revision is rejected by the SQL WHERE/revision decision.
      const stale = lifecycle.applyDeltaPageForCoordinator('user-A', {
        items: [tender('T-1', 4, { title: 'stale' })], removed: [], full: false,
        generation, hasMore: true, syncToken: null, now: 1000, deferEvents: true,
      });
      expect(stale.itemsAccepted).toBe(0);
      expect(stale.diagnostics).toContain('stale-item-ignored');
      expect(lifecycle.getTender('user-A', 'T-1')?.title).toBe('v5');
      // Tombstone newer than an incoming item blocks accepting it and keeps the removed row.
      const removed = lifecycle.applyDeltaPageForCoordinator('user-A', {
        items: [], removed: [{ id: 'T-1', reason: 'deleted', revision: 7 }], full: false,
        generation, hasMore: true, syncToken: null, now: 1000, deferEvents: true,
      });
      expect(removed.removedApplied).toBe(1);
      const blocked = lifecycle.applyDeltaPageForCoordinator('user-A', {
        items: [tender('T-1', 6, { title: 'revived' })], removed: [], full: false,
        generation, hasMore: true, syncToken: null, now: 1000, deferEvents: true,
      });
      expect(blocked.itemsAccepted).toBe(0);
      expect(blocked.diagnostics).toContain('stale-item-blocked-by-tombstone');
      expect(lifecycle.getTender('user-A', 'T-1')).toBeUndefined();
      // Stale generation is rejected atomically.
      const wrongGen = lifecycle.applyDeltaPageForCoordinator('user-A', {
        items: [tender('T-2', 1)], removed: [], full: false,
        generation: generation + 9, hasMore: false, syncToken: 'bad', now: 1000, deferEvents: true,
      });
      expect(wrongGen).toMatchObject({ applied: false, itemsAccepted: 0, committed: false });
      expect(lifecycle.getTender('user-A', 'T-2')).toBeUndefined();
    } finally {
      lifecycle.close();
    }
  });

  it('runtime wires a deterministic production offset (source contract)', () => {
    const desktopRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
    const repoRoot = join(desktopRoot, '..', '..');
    const runtime = readFileSync(join(repoRoot, 'apps/desktop/electron/main/runtime.ts'), 'utf8');
    expect(runtime).toContain('export function radarInitialPeriodicDelayMs');
    expect(runtime).toContain("initialPeriodicDelayMs: radarInitialPeriodicDelayMs(opts.dataDir, opts.version ?? '0.0.0')");
  });
});
