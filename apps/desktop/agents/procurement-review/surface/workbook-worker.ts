/**
 * 工作簿解析 worker（F4 / P1-12）。
 *
 * `XLSX.read` 是纯 CPU 的同步解析：放在 renderer 里会卡住整条 UI 线程
 * （拖入 5 MB 的计划表后，输入法、滚动、按钮全部停住数秒）。
 * 这里把「字节 → 行」整段搬到 worker 线程，renderer 只负责读字节和转移所有权。
 *
 * 解析实现本身仍在 `engine/parse.ts`（与 renderer 内退路、单元测试共用同一份），
 * 所以两边结果按定义一致。
 */
import { parseXlsxBuffer } from '../engine/parse.js';
import { rowCountViolation } from '../engine/upload-limits.js';

export interface WorkbookWorkerRequest {
  id: number;
  bytes: ArrayBuffer;
  name: string;
}

export type WorkbookWorkerResponse =
  | { id: number; ok: true; rows: Record<string, string>[] }
  | { id: number; ok: false; message: string };

// 声明成最小形状：tsconfig 的 lib 是 DOM（renderer 视角），没有 WebWorker 全局类型。
const ctx = self as unknown as {
  onmessage: ((event: MessageEvent<WorkbookWorkerRequest>) => void) | null;
  postMessage(message: WorkbookWorkerResponse): void;
};

ctx.onmessage = (event) => {
  const { id, bytes, name } = event.data;
  try {
    const rows = parseXlsxBuffer(bytes);
    const violation = rowCountViolation(rows.length, name);
    if (violation) {
      ctx.postMessage({ id, ok: false, message: violation.message });
      return;
    }
    ctx.postMessage({ id, ok: true, rows });
  } catch (error) {
    const reason = error instanceof Error && error.message ? error.message : '未知错误';
    ctx.postMessage({ id, ok: false, message: `「${name}」解析失败：${reason}` });
  }
};
