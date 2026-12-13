/**
 * 图编译队列（任务 §1 / 设计 §3.2 / 附录 B3）。
 *
 * 断的是四件事：
 *  1. 同 `(specVersion, printProfile)` 只编一次；后写覆盖先写不新增队列位；
 *  2. 失败**确有重试**（3 次渲染 + 500/2000 退避），第 3 次即停（没有第 4 次退避）；
 *  3. `TIMEOUT` 到点由队列强制执行：failed(TIMEOUT) + 释放队列位 + 下一个开始；
 *  4. 队列位置变化时 `deadlineAt` **被重算**（旧值不生效），未到 deadline 不提前判失败。
 */
import { describe, expect, it } from 'vitest';
import {
  createFigureQueue,
  type FigureQueueFailure,
  type FigureQueueJob,
  type FigureRenderOutcome,
} from '../electron/main/artifacts/figure-queue.js';
import {
  BACKOFF_MS,
  MAX_ATTEMPTS,
  PER_RENDER_BUDGET_MS,
  backoffSum,
} from '../shared/artifacts/pipeline-constants.js';
import { createFakeClock, flushMicrotasks } from './support/fake-clock.js';

interface Harness {
  queue: ReturnType<typeof createFigureQueue>;
  clock: ReturnType<typeof createFakeClock>;
  calls: FigureQueueJob[];
  failures: Array<{ job: FigureQueueJob; failure: FigureQueueFailure }>;
  enqueue(name: string, specVersion: string): boolean;
  settle(): Promise<void>;
}

function harness(
  render: (job: FigureQueueJob, call: number) => Promise<FigureRenderOutcome>,
  names?: { workspaceId?: string },
): Harness {
  const clock = createFakeClock();
  const calls: FigureQueueJob[] = [];
  const failures: Harness['failures'] = [];
  const workspaceId = names?.workspaceId ?? 'ws1';
  const queue = createFigureQueue({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onTransition: () => {},
    onFailure: (job, failure) => failures.push({ job, failure }),
    render: (job) => {
      calls.push(job);
      return render(job, calls.length);
    },
  });
  return {
    queue,
    clock,
    calls,
    failures,
    enqueue: (name, specVersion) => queue.enqueue({ workspaceId, name, specVersion, printProfile: 'p1' }),
    settle: async () => {
      await flushMicrotasks(12);
    },
  };
}

describe('去重与后写覆盖', () => {
  it('同一 (specVersion, printProfile) 只编一次（重复投递被去重）', async () => {
    const test = harness(async () => ({ ok: true }));
    expect(test.enqueue('fig-a', 'v1')).toBe(true);
    expect(test.enqueue('fig-a', 'v1')).toBe(false);
    await test.settle();
    expect(test.calls).toHaveLength(1);
    expect(test.queue.jobOf('ws1', 'fig-a')).toBeNull();
  });

  it('20 次 spec 变更 = 20 次入队，最后按最新身份收敛（后写覆盖先写）', async () => {
    const test = harness(async () => ({ ok: true }));
    for (let index = 1; index <= 20; index += 1) {
      expect(test.enqueue('fig-a', `v${index}`)).toBe(true);
    }
    expect(test.queue.enqueuedCount('ws1', 'fig-a')).toBe(20);
    await test.settle();
    expect(test.queue.jobOf('ws1', 'fig-a')).toBeNull();
    expect(test.calls.at(-1)?.specVersion).toBe('v20');
    // 运行中被覆盖的中间身份不各跑一遍：首身份 + 最终身份即可。
    expect(test.calls.length).toBeLessThanOrEqual(2);
  });
});

describe('有界重试（确有重试发生）', () => {
  it('RENDER_FAILED 三次：500ms → 2000ms 退避后各重试一次，第 3 次即停', async () => {
    const test = harness(async () => ({ ok: false, code: 'RENDER_FAILED', message: 'boom' }));
    test.enqueue('fig-a', 'v1');
    await test.settle();
    expect(test.calls).toHaveLength(1);
    expect(test.failures).toHaveLength(1);
    expect(test.failures[0].failure).toMatchObject({ attempts: 1, terminal: false });

    await test.clock.advance(BACKOFF_MS[0]);
    expect(test.calls).toHaveLength(2);
    expect(test.failures[1].failure).toMatchObject({ attempts: 2, terminal: false });

    await test.clock.advance(BACKOFF_MS[1]);
    expect(test.calls).toHaveLength(3);
    expect(test.failures[2].failure).toMatchObject({ attempts: MAX_ATTEMPTS, terminal: true });

    // 没有第 3 次退避：再推进很久也不会出现第 4 次渲染。
    await test.clock.advance(60_000);
    expect(test.calls).toHaveLength(3);
    expect(test.queue.jobOf('ws1', 'fig-a')).toBeNull();
  });

  it('永久码（BAD_SOURCE）不自动重试', async () => {
    const test = harness(async () => ({ ok: false, code: 'BAD_SOURCE', message: 'bad' }));
    test.enqueue('fig-a', 'v1');
    await test.settle();
    await test.clock.advance(60_000);
    expect(test.calls).toHaveLength(1);
    expect(test.failures).toHaveLength(1);
    expect(test.failures[0].failure).toMatchObject({ code: 'BAD_SOURCE', terminal: true });
  });

  it('spec 版本变化后的新身份 attempts 重置（不会继承旧的失败次数）', async () => {
    let failCount = 0;
    const test = harness(async (job) => {
      if (job.specVersion === 'v1' && failCount < 2) {
        failCount += 1;
        return { ok: false, code: 'RENDER_FAILED', message: 'boom' };
      }
      return { ok: true };
    });
    test.enqueue('fig-a', 'v1');
    await test.settle();
    await test.clock.advance(BACKOFF_MS[0]);
    expect(test.failures).toHaveLength(2);
    test.enqueue('fig-a', 'v2');
    await test.settle();
    expect(test.calls.at(-1)).toMatchObject({ specVersion: 'v2' });
    expect(test.queue.jobOf('ws1', 'fig-a')).toBeNull();
  });
});

describe('deadline 由队列强制执行', () => {
  it('到点：failed(TIMEOUT) + 队列位释放 + 下一个开始', async () => {
    const pending = new Map<string, Promise<FigureRenderOutcome>>();
    const test = harness(async (job) => {
      const promise = new Promise<FigureRenderOutcome>(() => {});
      pending.set(job.name, promise);
      return promise;
    });
    test.enqueue('fig-a', 'v1');
    await test.settle();
    test.enqueue('fig-b', 'v1');
    await test.settle();
    expect(test.calls.map((call) => call.name)).toEqual(['fig-a']);
    expect(test.queue.jobOf('ws1', 'fig-b')?.queuePosition).toBe(2);

    // 未到 deadline：不得提前判失败。
    await test.clock.advance(PER_RENDER_BUDGET_MS - 1);
    expect(test.failures).toHaveLength(0);
    expect(test.queue.jobOf('ws1', 'fig-a')?.running).toBe(true);

    await test.clock.advance(2);
    expect(test.failures).toHaveLength(1);
    expect(test.failures[0].failure).toMatchObject({ code: 'TIMEOUT', terminal: true });
    expect(test.queue.jobOf('ws1', 'fig-a')).toBeNull();
    // 让位：下一个开始，位置前进。
    expect(test.calls.map((call) => call.name)).toEqual(['fig-a', 'fig-b']);
    expect(test.queue.jobOf('ws1', 'fig-b')).toMatchObject({ running: true, queuePosition: 1 });
    void pending;
  });

  it('队列位置变化时 deadlineAt 被重算（旧值不生效）', async () => {
    let releaseFirst: (() => void) | null = null;
    const test = harness(async (job) => {
      if (job.name === 'fig-a') {
        return new Promise<FigureRenderOutcome>((resolve) => {
          releaseFirst = () => resolve({ ok: true });
        });
      }
      return new Promise<FigureRenderOutcome>(() => {});
    });
    test.enqueue('fig-a', 'v1');
    await test.settle();
    test.enqueue('fig-b', 'v1');
    await test.settle();

    const firstDeadline = test.queue.jobOf('ws1', 'fig-b')!.deadlineAt;
    // 10s 后 fig-a 完成（图 A 的渲染在 10s 内结束，不触发自己的 deadline）。
    await test.clock.advance(10_000);
    releaseFirst!();
    await test.settle();

    const started = test.queue.jobOf('ws1', 'fig-b')!;
    expect(started.running).toBe(true);
    expect(started.deadlineAt).toBeGreaterThan(firstDeadline);
    expect(started.deadlineAt).toBe(test.clock.now() + PER_RENDER_BUDGET_MS + backoffSum(0));

    // 推进到"旧 deadline + 1s"：仍未到新 deadline，不得失败。
    const beforeNewDeadline = started.deadlineAt - test.clock.now() - 1_000;
    await test.clock.advance(beforeNewDeadline);
    expect(test.failures).toHaveLength(0);
    await test.clock.advance(1_500);
    expect(test.failures.at(-1)?.failure.code).toBe('TIMEOUT');
  });

  it('退避等待期间 deadline 计入已用退避（attempt 2 的期限更长）', async () => {
    const test = harness(async (job, call) => (call === 1
      ? { ok: false, code: 'RENDER_FAILED', message: 'boom' }
      : new Promise<FigureRenderOutcome>(() => {})));
    test.enqueue('fig-a', 'v1');
    await test.settle();
    await test.clock.advance(BACKOFF_MS[0]);
    const running = test.queue.jobOf('ws1', 'fig-a')!;
    expect(running.running).toBe(true);
    expect(running.attempt).toBe(2);
    expect(running.deadlineAt).toBe(test.clock.now() + PER_RENDER_BUDGET_MS + backoffSum(1));
    await test.clock.advance(PER_RENDER_BUDGET_MS + backoffSum(1) + 1);
    expect(test.failures.at(-1)?.failure.code).toBe('TIMEOUT');
  });
});
