/**
 * 上传文件的上限（F4 / P1-12）。
 *
 * 真机问题：采购包一次可以拖 5 个文件，renderer 里 `file.arrayBuffer()` /
 * `file.text()` 全量读 + `XLSX.read` 同步解析 + AOA→CSV→逐行 `parseCsv` 三重物化，
 * 没有任何上限。一张 80MB 的计划表就足以让窗口卡死几十秒（甚至 OOM）。
 *
 * 上限只做两件事：**上传处就地拒绝**（读都不读）和**解析后行数兜底**。
 * 两者都是用户可见的中文原因，不是静默截断——截断会让审核结论建立在半张表上。
 */

/** 单个文件字节上限：10 MB（真实采购计划表通常 < 2 MB）。 */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
/** 单个文件数据行上限：5 万行（含表头的 AOA 行数上限是它 + 1）。 */
export const MAX_UPLOAD_ROWS = 50_000;

export type UploadLimitCode = 'TOO_LARGE' | 'TOO_MANY_ROWS';

export interface UploadLimitViolation {
  code: UploadLimitCode;
  /** 直接展示给用户的句子（含文件与实测值）。 */
  message: string;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '未知大小';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatCount(count: number): string {
  if (!Number.isFinite(count) || count < 0) return '未知';
  if (count < 10_000) return String(count);
  return `${(count / 10_000).toFixed(1)} 万`;
}

/** 上传处的第一道闸：只看 `file.size`，**不读内容**。 */
export function uploadSizeViolation(file: { name: string; size: number }): UploadLimitViolation | null {
  if (!Number.isFinite(file.size) || file.size <= MAX_UPLOAD_BYTES) return null;
  return {
    code: 'TOO_LARGE',
    message: `「${file.name}」有 ${formatBytes(file.size)}，超过单文件 ${formatBytes(MAX_UPLOAD_BYTES)} 上限；`
      + '请按月份/物料拆成多个文件后再上传。',
  };
}

/** 解析后的第二道闸：行数。超限的整份文件直接拒绝，绝不截断半张表。 */
export function rowCountViolation(rowCount: number, name: string): UploadLimitViolation | null {
  if (!Number.isFinite(rowCount) || rowCount <= MAX_UPLOAD_ROWS) return null;
  return {
    code: 'TOO_MANY_ROWS',
    message: `「${name}」有 ${formatCount(rowCount)} 行，超过单文件 ${formatCount(MAX_UPLOAD_ROWS)} 行上限；`
      + '请按月份/物料拆成多个文件后再上传。',
  };
}
