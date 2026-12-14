/**
 * 上传表格 → 行对象的读取入口（F4 / P1-12）。
 *
 * 三层责任分清楚，谁也别越界：
 *   ① **上传处**：只看 `file.size`，超限就地拒绝 —— 一个字节都不读（`uploadSizeViolation`）。
 *   ② **解析**：`.xlsx` 交给 worker（`workbook-worker.ts`），renderer 只读字节 + 转移所有权。
 *   ③ **兜底**：环境里没有 Worker（jsdom / 旧引擎）或 worker 起不来（file:// 受限）时，
 *      退回 renderer 内同一份 `parseXlsxBuffer` —— 慢一点，但功能绝不因此失效。
 *
 * 行数上限在 worker 与兜底两条路上都查，超限整份拒绝，绝不截断半张表。
 */
import { parseCsv, parseXlsxBuffer } from '../engine/parse.js';
import { rowCountViolation, uploadSizeViolation } from '../engine/upload-limits.js';
import type { WorkbookWorkerResponse } from './workbook-worker.js';

export type TableRows =
  | { ok: true; rows: Record<string, string>[] }
  | { ok: false; message: string };

/** worker 的最小形状（不引 WebWorker lib，jsdom 里也能塞假实现）。 */
export interface ParseWorker {
  onmessage: ((event: MessageEvent<WorkbookWorkerResponse>) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onmessageerror?: ((event: unknown) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
  terminate?(): void;
}

export interface WorkbookParseDeps {
  /** 建一个解析 worker；返回 `null` 表示这个环境没有 worker。 */
  spawn?: () => ParseWorker | null;
  /** renderer 内退路（默认就是 worker 里那一份 `parseXlsxBuffer`）。 */
  inline?: (bytes: ArrayBuffer) => Record<string, string>[];
}

function defaultSpawn(): ParseWorker | null {
  // 一旦某次 worker 起不来（file:// 下的 origin 限制等），后续文件直接走兜底：
  // 不要每个文件都白试一次“建 worker → 报错 → 重新读字节”。
  if (workerBroken || typeof Worker === 'undefined') return null;
  try {
    // Vite 会把 `new URL(..., import.meta.url)` 识别成 worker 入口并单独打包。
    return new Worker(new URL('./workbook-worker.ts', import.meta.url), { type: 'module' }) as unknown as ParseWorker;
  } catch {
    // file:// 下的 origin 限制可能让构造直接抛：交给兜底，不让上传功能崩。
    workerBroken = true;
    return null;
  }
}

/** 上传处第一道闸：不读内容，只看大小。返回给用户看的中文原因，或 null（放行）。 */
export function checkUploadFile(file: { name: string; size: number }): string | null {
  const violation = uploadSizeViolation(file);
  return violation ? violation.message : null;
}

export function isWorkbookName(name: string): boolean {
  return name.toLowerCase().endsWith('.xlsx');
}

function parseFailure(name: string, reason: string): TableRows {
  return { ok: false, message: `「${name}」解析失败：${reason}` };
}

/** 行数第二道闸 + 空表/无有效表头/0 数据行 fail-closed（worker 与兜底路径都过）。 */
function gateRows(rows: Record<string, string>[], name: string): TableRows {
  if (!Array.isArray(rows) || rows.length === 0) {
    return parseFailure(name, '表格为空或没有数据行');
  }
  const headers = Object.keys(rows[0] ?? {});
  if (!headers.some((header) => header.trim() !== '')) {
    return parseFailure(name, '缺少有效表头');
  }
  const hasContent = rows.some((row) => Object.values(row).some((value) => String(value ?? '').trim() !== ''));
  if (!hasContent) return parseFailure(name, '表格为空或没有有效数据行');
  const violation = rowCountViolation(rows.length, name);
  if (violation) return { ok: false, message: violation.message };
  return { ok: true, rows };
}

type WorkerOutcome = TableRows | 'fallback';

/** 这个进程里 worker 已经证明不可用（一次就够，别每个文件都试）。 */
let workerBroken = false;

/** 在 worker 里解析一份字节；任何 worker 侧异常都退化成 `'fallback'`，不抛给调用方。 */
function parseInWorker(
  spawn: () => ParseWorker | null,
  bytes: ArrayBuffer,
  name: string,
): Promise<WorkerOutcome> {
  let worker: ParseWorker | null = null;
  try {
    worker = spawn();
  } catch {
    worker = null;
  }
  if (!worker) return Promise.resolve('fallback');
  const live = worker;
  return new Promise<WorkerOutcome>((resolve) => {
    let settled = false;
    const done = (outcome: WorkerOutcome) => {
      if (settled) return;
      settled = true;
      try { live.terminate?.(); } catch { /* 已经没了 */ }
      resolve(outcome);
    };
    live.onmessage = (event) => {
      const data = event?.data;
      if (!data || typeof data.ok !== 'boolean') { done('fallback'); return; }
      if (data.ok) done(gateRows(data.rows ?? [], name));
      else {
        const raw = data.message || '表格解析失败';
        done(raw.includes(name) ? { ok: false, message: raw } : parseFailure(name, raw));
      }
    };
    live.onerror = () => { workerBroken = true; done('fallback'); };
    if (live.onmessageerror !== undefined) live.onmessageerror = () => { workerBroken = true; done('fallback'); };
    try {
      // 转移所有权：字节在 worker 线程里反序列化，renderer 不做任何解析。
      live.postMessage({ id: 1, bytes, name }, [bytes]);
    } catch {
      done('fallback');
    }
  });
}

/**
 * 读一份上传的表格文件。
 *
 * 超限文件在**读到内容之前**就被拒绝（`size`）；worker 不可用/失败时才用 renderer
 * 内退路，并且重新取一份字节（上一份已被转移/作废）。`File` 可以重复 `arrayBuffer()`。
 */
export async function readTableRows(file: File, deps: WorkbookParseDeps = {}): Promise<TableRows> {
  const sizeMessage = checkUploadFile(file);
  if (sizeMessage) return { ok: false, message: sizeMessage };

  if (!isWorkbookName(file.name)) {
    // .csv / .txt：本来就是文本，一次 `text()` + 一次逐行切分，没有额外物化。
    const rows = parseCsv(await file.text());
    return gateRows(rows, file.name);
  }

  const spawn = deps.spawn ?? defaultSpawn;
  const inline = deps.inline ?? parseXlsxBuffer;
  const outcome = await parseInWorker(spawn, await file.arrayBuffer(), file.name);
  if (outcome !== 'fallback') return outcome;
  // 退路：worker 无法使用（例如 file:// 下的 origin 限制）。重新读一份字节。
  try {
    return gateRows(inline(await file.arrayBuffer()), file.name);
  } catch (error) {
    const reason = error instanceof Error && error.message ? error.message : '未知错误';
    return parseFailure(file.name, reason);
  }
}
