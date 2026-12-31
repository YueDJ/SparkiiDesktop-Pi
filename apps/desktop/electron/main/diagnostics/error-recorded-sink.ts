// W3: onErrorRecorded -> Logger.event('error.recorded') sink (no message/body).
import { randomUUID } from 'node:crypto';
import { ID_RE } from '../../../shared/diagnostics/schema.mjs';
import { onErrorRecorded, type ErrorEvent, type ErrorRecordedMeta } from '../error-store.js';

interface EventLoggerLike {
  event(name: string, fields?: Record<string, unknown>): Promise<void> | void;
}

const registered = new WeakSet<object>();

export function registerErrorRecordedLoggerSink(logger: EventLoggerLike | undefined): void {
  if (!logger || typeof logger !== 'object' || typeof logger.event !== 'function') return;
  if (registered.has(logger)) return;
  registered.add(logger);
  onErrorRecorded((record, meta: ErrorRecordedMeta) => {
    try {
      const metaTrace = typeof meta.traceId === 'string' && ID_RE.test(meta.traceId) ? meta.traceId : '';
      const recordTrace = typeof record.lastTraceId === 'string' && ID_RE.test(record.lastTraceId) ? record.lastTraceId : '';
      const traceId = metaTrace || recordTrace || randomUUID();
      const fields: Record<string, unknown> = {
        traceId,
        ...(typeof record.component === 'string' ? { component: record.component } : {}),
        ...(typeof record.errorCode === 'string' ? { errorCode: record.errorCode } : {}),
        ...(typeof record.fingerprint === 'string' ? { fingerprint: record.fingerprint } : {}),
        ...(typeof record.problemCode === 'string' ? { problemCode: record.problemCode } : {}),
        ...(typeof meta.sessionId === 'string' && ID_RE.test(meta.sessionId) ? { sessionId: meta.sessionId } : {}),
      };
      const out = logger.event('error.recorded', fields);
      if (out && typeof (out as Promise<void>).catch === 'function') {
        void (out as Promise<void>).catch(() => undefined);
      }
    } catch { /* sink failure must never affect recordError */ }
  });
}

export type { ErrorEvent, ErrorRecordedMeta };
