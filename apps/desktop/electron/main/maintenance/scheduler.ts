/**
 * Cooperative maintenance scheduler (P1-4): serial, low-priority background tasks
 * that yield back to the main event loop between chunks so no single synchronous
 * block exceeds the 100 ms hard ceiling.
 */
export function yieldToMain(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export interface ChunkOptions {
  batchSize?: number;
  signal?: AbortSignal;
  deadlineMs?: number;
  now?: () => number;
  onBatch?: (processed: number, total: number) => void;
}

/** Run `fn` over items in chunks, yielding between batches and honoring abort/deadline. */
export async function forEachChunked<T>(
  items: readonly T[],
  fn: (item: T, index: number) => void | Promise<void>,
  options: ChunkOptions = {},
): Promise<number> {
  const batchSize = Math.max(1, Math.trunc(options.batchSize ?? 50));
  const now = options.now ?? (() => Date.now());
  const startedAt = now();
  let processed = 0;
  for (let i = 0; i < items.length; i += batchSize) {
    if (options.signal?.aborted) break;
    if (options.deadlineMs !== undefined && processed > 0 && now() - startedAt >= options.deadlineMs) break;
    const end = Math.min(items.length, i + batchSize);
    for (let index = i; index < end; index += 1) {
      if (options.signal?.aborted) break;
      await fn(items[index]!, index);
      processed += 1;
    }
    options.onBatch?.(processed, items.length);
    if (end < items.length) await yieldToMain();
  }
  return processed;
}

export interface IdleTaskLog {
  level: 'info' | 'warn' | 'error';
  msg: string;
  ctx?: Record<string, unknown>;
}

export interface IdleTaskLogger {
  log(entry: IdleTaskLog): unknown;
}

export interface IdleTaskContext {
  signal: AbortSignal;
  yieldNow: () => Promise<void>;
  reportBatch: (processed: number, total?: number) => void;
}

export interface ScheduleOptions {
  logger?: IdleTaskLogger;
  delayMs?: number;
}

/**
 * Serial task queue for post-first-paint maintenance. `cancelAll()` aborts active tasks
 * and drops queued ones without blocking app quit (yield points let quit proceed).
 */
export class MaintenanceScheduler {
  private tail: Promise<unknown> = Promise.resolve();
  private readonly controllers = new Set<AbortController>();
  private cancelled = false;

  schedule<T>(
    name: string,
    fn: (ctx: IdleTaskContext) => Promise<T>,
    options: ScheduleOptions = {},
  ): Promise<T | undefined> {
    const controller = new AbortController();
    this.controllers.add(controller);
    const run = async (): Promise<T | undefined> => {
      if (options.delayMs && options.delayMs > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, options.delayMs);
          timer.unref?.();
        });
      }
      if (this.cancelled || controller.signal.aborted) return undefined;
      const startedAt = Date.now();
      void options.logger?.log({ level: 'info', msg: 'maintenance task start', ctx: { name } });
      try {
        const result = await fn({
          signal: controller.signal,
          yieldNow: yieldToMain,
          reportBatch: (processed, total) => {
            void options.logger?.log({
              level: 'info', msg: 'maintenance task batch', ctx: { name, processed, total },
            });
          },
        });
        void options.logger?.log({
          level: 'info', msg: 'maintenance task end',
          ctx: { name, elapsedMs: Date.now() - startedAt },
        });
        return result;
      } catch (error) {
        void options.logger?.log({
          level: 'error', msg: 'maintenance task failed',
          ctx: { name, error: error instanceof Error ? error.message : String(error) },
        });
        throw error;
      } finally {
        this.controllers.delete(controller);
      }
    };
    const task = this.tail.catch(() => undefined).then(run);
    this.tail = task.catch(() => undefined);
    return task;
  }

  /** Abort active tasks and drop queued ones; never waits (safe inside before-quit). */
  cancelAll(): void {
    this.cancelled = true;
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
  }

  isCancelled(): boolean {
    return this.cancelled;
  }
}
