/**
 * 兼容导出别名：主进程唯一错误写入入口 `recordError()` 与 `onErrorRecorded` sink
 * 的真实实现在 `error-store.ts`（371 共享核心）。诊断包（372）可直接从
 * `error-store.ts` 或本文件 import，禁止另建第二套聚合/写入。
 */
export {
  recordError,
  recordErrorSafe,
  createErrorRecorder,
  onErrorRecorded,
  setErrorRecordedSink,
  type RecordErrorInput,
  type RecordedError,
  type ErrorRecordedMeta,
} from './error-store.js';
