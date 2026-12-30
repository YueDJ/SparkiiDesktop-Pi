import { describe, expect, it } from 'vitest';
import {
  MaintenanceScheduler,
  forEachChunked,
  yieldToMain,
} from '../electron/main/maintenance/scheduler.js';

describe('P1-4 cooperative maintenance scheduler', () => {
  it('yieldToMain gives timers/immediates a chance to run', async () => {
    let ran = false;
    setImmediate(() => { ran = true; });
    await yieldToMain();
    expect(ran).toBe(true);
  });

  it('forEachChunked processes in batches, yields, and honors abort/deadline', async () => {
    const seen: number[] = [];
    const batches: Array<[number, number]> = [];
    const processed = await forEachChunked(Array.from({ length: 12 }, (_, i) => i), (item) => { seen.push(item); }, {
      batchSize: 5,
      onBatch: (done, total) => batches.push([done, total]),
    });
    expect(processed).toBe(12);
    expect(seen).toEqual(Array.from({ length: 12 }, (_, i) => i));
    expect(batches).toEqual([[5, 12], [10, 12], [12, 12]]);

    const controller = new AbortController();
    let count = 0;
    const aborted = await forEachChunked(Array.from({ length: 20 }, (_, i) => i), () => {
      count += 1;
      if (count === 3) controller.abort();
    }, { batchSize: 2, signal: controller.signal });
    expect(aborted).toBeLessThan(20);
    expect(count).toBe(aborted);

    let now = 0;
    const bounded = await forEachChunked(Array.from({ length: 100 }, (_, i) => i), () => { now += 10; }, {
      batchSize: 5,
      now: () => now,
      deadlineMs: 30,
    });
    expect(bounded).toBeLessThan(100);
  });

  it('serializes tasks, logs start/batch/end, and cancelAll aborts active + drops queued', async () => {
    const logs: Array<{ level: string; msg: string; ctx?: Record<string, unknown> }> = [];
    const logger = { log: (entry: { level: string; msg: string; ctx?: Record<string, unknown> }) => { logs.push(entry); } };
    const scheduler = new MaintenanceScheduler();
    const order: string[] = [];
    const first = scheduler.schedule('first', async (ctx) => {
      order.push('first:start');
      ctx.reportBatch(5, 10);
      await ctx.yieldNow();
      order.push('first:end');
      return 1;
    }, { logger });
    const second = scheduler.schedule('second', async () => {
      order.push('second');
      return 2;
    }, { logger });
    await expect(Promise.all([first, second])).resolves.toEqual([1, 2]);
    expect(order).toEqual(['first:start', 'first:end', 'second']);
    expect(logs.map((l) => l.msg)).toEqual(expect.arrayContaining([
      'maintenance task start', 'maintenance task batch', 'maintenance task end',
    ]));
    expect(logs.some((l) => l.ctx?.name === 'first')).toBe(true);

    const cancelScheduler = new MaintenanceScheduler();
    let started = false;
    let aborted = false;
    const active = cancelScheduler.schedule('active', async ({ signal, yieldNow }) => {
      started = true;
      signal.addEventListener('abort', () => { aborted = true; });
      await yieldNow();
      return 'done';
    });
    const queued = cancelScheduler.schedule('queued', async () => 'queued');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(started).toBe(true);
    cancelScheduler.cancelAll();
    expect(aborted).toBe(true);
    await expect(queued).resolves.toBeUndefined();
    await expect(active).resolves.toBe('done');
  });
});
