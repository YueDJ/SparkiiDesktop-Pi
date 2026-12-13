/**
 * 测试用的注入时钟（P1 deadline / 退避 / 对账周期都不许靠真实 20s）。
 *
 * `advance(ms)` 按到期顺序执行定时器，每次回调用 setImmediate 冲刷微任务，
 * 这样队列里 `render()` 的 promise 链也能按顺序推进。
 */
export interface FakeClock {
  now(): number;
  setTimer(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimer(handle: ReturnType<typeof setTimeout>): void;
  advance(ms: number): Promise<void>;
  advanceTo(target: number): Promise<void>;
  pendingTimers(): number;
}

export async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

export function createFakeClock(start = 1_700_000_000_000): FakeClock {
  let current = start;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();

  const runDue = async (target: number) => {
    for (;;) {
      const due = [...timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((left, right) => left[1].at - right[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      current = due[1].at;
      due[1].fn();
      await flushMicrotasks();
    }
    current = target;
    await flushMicrotasks();
  };

  return {
    now: () => current,
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { at: current + Math.max(0, ms), fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (handle) => {
      timers.delete(handle as unknown as number);
    },
    advance: (ms) => runDue(current + ms),
    advanceTo: (target) => runDue(target),
    pendingTimers: () => timers.size,
  };
}
