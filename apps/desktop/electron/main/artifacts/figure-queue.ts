/**
 * 图编译队列（设计 D1 / §3.2 / 附录 B3；任务 §1）。
 *
 * 不变量（每条都有测试，别"优化"掉）：
 *  1. key = `(workspaceId, name)`，任务身份 = `(specVersion, printProfile)`；
 *     同一身份**只编一次**；后写覆盖先写（运行中换了身份 ⇒ 结束后按新身份再跑一次，
 *     旧结果丢弃；排队中换了身份 ⇒ 原地替换，不新增队列位）。
 *  2. **并发恒 1**（单写者：`output/figures/<name>.png` 只有管线写）。
 *  3. **deadline 由队列强制执行**，不是观察谓词：每次队列位置变化/开始执行时
 *     重算 `deadlineAt`，到点把**正在执行**的任务置 `failed(TIMEOUT)` 并让位
 *     （`queuePosition` 全体前进、下一个任务开始）。未开始的任务到点只重算不判失败
 *     —— 否则前驱慢渲染/重试会误杀后面完全合法的任务；队列仍然必然前进，因为队首被强制执行。
 *  4. 重试有界：`maxAttempts = 3` 指**总渲染 3 次**；只对瞬时码
 *     （`RENDER_FAILED`/`IO_FAILED`）自动退避，`BACKOFF = [500, 2000]` 两项，
 *     **没有第 3 次退避**；第 3 次失败即终态，等 spec 版本变化或人点。
 */
import {
  BACKOFF_MS,
  MAX_ATTEMPTS,
  PER_RENDER_BUDGET_MS,
  backoffSum,
  isTransientError,
  type PipelineErrorCode,
} from '../../../shared/artifacts/pipeline-constants.js';

export interface FigureQueueJob {
  workspaceId: string;
  name: string;
  specVersion: string;
  printProfile: string;
}

export type FigureRenderOutcome =
  | { ok: true }
  | { ok: false; code: PipelineErrorCode; message: string };

export interface FigureQueueTaskView {
  name: string;
  specVersion: string;
  printProfile: string;
  queuePosition: number;
  /** 已开始的渲染次数（1..maxAttempts）。 */
  attempt: number;
  queuedAt: number;
  startedAt?: number;
  deadlineAt: number;
  running: boolean;
}

export interface FigureQueueFailure {
  code: PipelineErrorCode;
  message: string;
  attempts: number;
  terminal: boolean;
}

export interface FigureQueueDeps {
  render(job: FigureQueueJob): Promise<FigureRenderOutcome>;
  now(): number;
  /** 队列状态变化（位置/开始/结束/失败）：管线据此重算并发布 snapshot diff。 */
  onTransition(workspaceId: string): void;
  /** 每次失败都记（`terminal` 决定是否终态）；管线把它写进 state.json 恢复缓存。 */
  onFailure?(job: FigureQueueJob, failure: FigureQueueFailure): void;
  onSuccess?(job: FigureQueueJob): void;
  setTimer?(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimer?(handle: ReturnType<typeof setTimeout>): void;
}

export interface FigureQueue {
  /** 投递一个身份；返回 false = 同身份已在队列里/正在跑（去重，不算新入队）。 */
  enqueue(job: FigureQueueJob): boolean;
  jobOf(workspaceId: string, name: string): FigureQueueTaskView | null;
  jobs(workspaceId: string): FigureQueueTaskView[];
  /** 累计入队次数（测试断言「20 次 spec 变更 20 次入队」）。 */
  enqueuedCount(workspaceId?: string, name?: string): number;
  /** 队列排空（测试用；真实调用方不需要 await）。 */
  idle(workspaceId: string): Promise<void>;
  dispose(): void;
}

interface Task {
  workspaceId: string;
  name: string;
  desired: { specVersion: string; printProfile: string };
  /** 当前身份已开始的渲染次数（0 = 还没开始）。 */
  attempt: number;
  queuedAt: number;
  readyAt: number;
  running: boolean;
  startedAt?: number;
  deadlineAt: number;
  queuePosition: number;
  /** 让"过期的 render 结果/超时"失效。 */
  token: number;
  retryHandle?: ReturnType<typeof setTimeout>;
  deadlineHandle?: ReturnType<typeof setTimeout>;
}

export function createFigureQueue(deps: FigureQueueDeps): FigureQueue {
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle));
  const tasks = new Map<string, Task>();
  const enqueued = new Map<string, number>();
  const idleWaiters = new Map<string, Array<() => void>>();
  let disposed = false;

  const keyOf = (workspaceId: string, name: string) => `${workspaceId}\u0000${name}`;
  const now = () => deps.now();

  const viewOf = (task: Task): FigureQueueTaskView => ({
    name: task.name,
    specVersion: task.desired.specVersion,
    printProfile: task.desired.printProfile,
    queuePosition: task.queuePosition,
    attempt: Math.max(task.attempt, task.running ? 1 : task.attempt),
    queuedAt: task.queuedAt,
    ...(task.startedAt === undefined ? {} : { startedAt: task.startedAt }),
    deadlineAt: task.deadlineAt,
    running: task.running,
  });

  const tasksOf = (workspaceId: string): Task[] =>
    [...tasks.values()].filter((task) => task.workspaceId === workspaceId);

  const settleIdle = (workspaceId: string) => {
    if (tasksOf(workspaceId).length > 0) return;
    const waiters = idleWaiters.get(workspaceId);
    idleWaiters.delete(workspaceId);
    for (const resolve of waiters ?? []) resolve();
  };

  /**
   * 队列位置变化 / 开始执行时重算 deadline（设计 §3.2）。运行中任务锚 `startedAt`，
   * 排队中任务锚 `now`——排队任务的旧 deadline 不会生效（位置一变就刷新）。
   */
  const recompute = (workspaceId: string) => {
    const ordered = tasksOf(workspaceId).sort((left, right) => {
      if (left.running !== right.running) return left.running ? -1 : 1;
      if (left.queuedAt !== right.queuedAt) return left.queuedAt - right.queuedAt;
      return left.name.localeCompare(right.name);
    });
    ordered.forEach((task, index) => {
      task.queuePosition = index + 1;
      const attemptsBeforeThisRender = task.running ? Math.max(0, task.attempt - 1) : task.attempt;
      const anchor = task.running ? task.startedAt ?? now() : now();
      task.deadlineAt = anchor + PER_RENDER_BUDGET_MS + backoffSum(attemptsBeforeThisRender);
    });
  };

  const transition = (workspaceId: string) => {
    if (disposed) return;
    deps.onTransition(workspaceId);
    settleIdle(workspaceId);
  };

  const clearTaskTimers = (task: Task) => {
    if (task.retryHandle !== undefined) {
      clearTimer(task.retryHandle);
      task.retryHandle = undefined;
    }
    if (task.deadlineHandle !== undefined) {
      clearTimer(task.deadlineHandle);
      task.deadlineHandle = undefined;
    }
  };

  const remove = (task: Task) => {
    clearTaskTimers(task);
    tasks.delete(keyOf(task.workspaceId, task.name));
  };

  const armDeadline = (task: Task) => {
    if (task.deadlineHandle !== undefined) clearTimer(task.deadlineHandle);
    const wait = Math.max(0, task.deadlineAt - now());
    task.deadlineHandle = setTimer(() => {
      task.deadlineHandle = undefined;
      if (!task.running) return;
      // 到点：强制失败 + 让位（并发 1，让位 = pump 会挑下一个）。
      const job: FigureQueueJob = {
        workspaceId: task.workspaceId,
        name: task.name,
        specVersion: task.desired.specVersion,
        printProfile: task.desired.printProfile,
      };
      task.token += 1; // 迟到的 render 结果作废
      task.running = false;
      task.startedAt = undefined;
      remove(task);
      deps.onFailure?.(job, {
        code: 'TIMEOUT',
        message: `渲染超过 deadline（${PER_RENDER_BUDGET_MS}ms + 退避），已释放队列位`,
        attempts: task.attempt,
        terminal: true,
      });
      recompute(task.workspaceId);
      transition(task.workspaceId);
      pump(task.workspaceId);
    }, wait);
  };

  const start = (task: Task) => {
    task.running = true;
    task.startedAt = now();
    task.attempt += 1;
    const token = (task.token += 1);
    const job: FigureQueueJob = {
      workspaceId: task.workspaceId,
      name: task.name,
      specVersion: task.desired.specVersion,
      printProfile: task.desired.printProfile,
    };
    recompute(task.workspaceId);
    armDeadline(task);
    transition(task.workspaceId);

    void (async () => {
      let outcome: FigureRenderOutcome;
      try {
        outcome = await deps.render(job);
      } catch (error) {
        outcome = {
          ok: false,
          code: 'RENDER_FAILED',
          message: error instanceof Error ? error.message : String(error),
        };
      }
      // 超时/被后写覆盖：旧结果一律丢。
      if (task.token !== token || !task.running) return;
      task.running = false;
      task.startedAt = undefined;
      if (task.deadlineHandle !== undefined) {
        clearTimer(task.deadlineHandle);
        task.deadlineHandle = undefined;
      }

      const stillCurrent = task.desired.specVersion === job.specVersion
        && task.desired.printProfile === job.printProfile;

      if (outcome.ok) {
        if (stillCurrent) {
          remove(task);
          deps.onSuccess?.(job);
        } else {
          // 后写覆盖先写：身份变了就不算完成，按新身份再跑。
          task.attempt = 0;
          task.queuedAt = now();
          task.readyAt = now();
        }
        recompute(task.workspaceId);
        transition(task.workspaceId);
        pump(task.workspaceId);
        return;
      }

      if (!stillCurrent) {
        task.attempt = 0;
        task.queuedAt = now();
        task.readyAt = now();
        recompute(task.workspaceId);
        transition(task.workspaceId);
        pump(task.workspaceId);
        return;
      }

      const retryable = isTransientError(outcome.code) && task.attempt < MAX_ATTEMPTS;
      const failure: FigureQueueFailure = {
        code: outcome.code,
        message: outcome.message,
        attempts: task.attempt,
        terminal: !retryable,
      };
      deps.onFailure?.(job, failure);

      if (!retryable) {
        remove(task);
        recompute(task.workspaceId);
        transition(task.workspaceId);
        pump(task.workspaceId);
        return;
      }

      // 退避：BACKOFF 只有两项（第 1、2 次失败后），没有第 3 次退避。
      const delay = BACKOFF_MS[task.attempt - 1] ?? 0;
      task.readyAt = now() + delay;
      task.queuedAt = now();
      recompute(task.workspaceId);
      transition(task.workspaceId);
      task.retryHandle = setTimer(() => {
        task.retryHandle = undefined;
        if (disposed) return;
        pump(task.workspaceId);
        transition(task.workspaceId);
      }, delay);
      pump(task.workspaceId);
    })();
  };

  function pump(workspaceId: string) {
    if (disposed) return;
    const list = tasksOf(workspaceId);
    if (list.some((task) => task.running)) return;
    const current = now();
    const ready = list
      .filter((task) => task.readyAt <= current)
      .sort((left, right) => (left.queuedAt - right.queuedAt) || left.name.localeCompare(right.name));
    if (ready.length === 0) {
      settleIdle(workspaceId);
      return;
    }
    start(ready[0]);
  }

  return {
    enqueue(job) {
      if (disposed) return false;
      const key = keyOf(job.workspaceId, job.name);
      const existing = tasks.get(key);
      const sameIdentity = (task: Task) =>
        task.desired.specVersion === job.specVersion && task.desired.printProfile === job.printProfile;
      if (existing && sameIdentity(existing)) return false;

      if (existing) {
        // 后写覆盖先写：只换身份，不新增队列位；旧结果由 token 作废。
        existing.desired = { specVersion: job.specVersion, printProfile: job.printProfile };
        existing.attempt = 0;
        existing.queuedAt = now();
        existing.readyAt = now();
      } else {
        tasks.set(key, {
          workspaceId: job.workspaceId,
          name: job.name,
          desired: { specVersion: job.specVersion, printProfile: job.printProfile },
          attempt: 0,
          queuedAt: now(),
          readyAt: now(),
          running: false,
          deadlineAt: now() + PER_RENDER_BUDGET_MS,
          queuePosition: 0,
          token: 0,
        });
      }
      enqueued.set(key, (enqueued.get(key) ?? 0) + 1);
      recompute(job.workspaceId);
      transition(job.workspaceId);
      pump(job.workspaceId);
      return true;
    },

    jobOf(workspaceId, name) {
      const task = tasks.get(keyOf(workspaceId, name));
      return task ? viewOf(task) : null;
    },

    jobs(workspaceId) {
      return tasksOf(workspaceId)
        .sort((left, right) => left.queuePosition - right.queuePosition)
        .map(viewOf);
    },

    enqueuedCount(workspaceId, name) {
      let total = 0;
      for (const [key, count] of enqueued) {
        if (workspaceId !== undefined && !key.startsWith(`${workspaceId}\u0000`)) continue;
        if (name !== undefined && key !== keyOf(workspaceId ?? '', name)) continue;
        total += count;
      }
      return total;
    },

    idle(workspaceId) {
      if (tasksOf(workspaceId).length === 0) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const waiters = idleWaiters.get(workspaceId) ?? [];
        waiters.push(resolve);
        idleWaiters.set(workspaceId, waiters);
      });
    },

    dispose() {
      disposed = true;
      for (const task of tasks.values()) clearTaskTimers(task);
      tasks.clear();
      for (const waiters of idleWaiters.values()) for (const resolve of waiters) resolve();
      idleWaiters.clear();
    },
  };
}

export { MAX_ATTEMPTS, PER_RENDER_BUDGET_MS, BACKOFF_MS };
