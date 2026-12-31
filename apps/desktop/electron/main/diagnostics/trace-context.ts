// Minimal request/trace context helpers for IPC/Pi error propagation (P0a).
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { ID_RE } from '../../../shared/diagnostics/schema.mjs';

export interface TraceContext {
  traceId: string;
  requestId?: string;
  sessionId?: string;
}

const storage = new AsyncLocalStorage<TraceContext>();

export function isValidTraceId(value: unknown): value is string {
  return typeof value === 'string' && ID_RE.test(value);
}

export function newTraceId(): string {
  return randomUUID();
}

export function currentTraceContext(): TraceContext | undefined {
  return storage.getStore();
}

export function currentTraceId(fallback?: string): string {
  const current = storage.getStore();
  if (current && isValidTraceId(current.traceId)) return current.traceId;
  if (isValidTraceId(fallback)) return fallback;
  return newTraceId();
}

export function runWithTraceContext<T>(meta: Partial<TraceContext> | undefined, fn: () => T): T {
  const traceId = isValidTraceId(meta?.traceId) ? meta!.traceId! : newTraceId();
  const context: TraceContext = {
    traceId,
    ...(isValidTraceId(meta?.requestId) ? { requestId: meta!.requestId! } : {}),
    ...(isValidTraceId(meta?.sessionId) ? { sessionId: meta!.sessionId! } : {}),
  };
  return storage.run(context, fn);
}

export interface TracedRequestMeta {
  traceId?: string;
  requestId?: string;
  sessionId?: string;
}

/** Wrap an IPC-style handler so leading positional args stay unchanged and an optional trailing meta is honored. */
export function withTraceMeta<Args extends unknown[], Result>(
  meta: TracedRequestMeta | undefined,
  fn: (...args: Args) => Promise<Result> | Result,
  ...args: Args
): Promise<Result> {
  return Promise.resolve().then(() => runWithTraceContext(meta, () => fn(...args)));
}
