export function stripLastExt(fileName: string): string {
  return fileName.replace(/\.[^./\\]+$/, '');
}

const MAX_TITLE_LENGTH = 20;
/** 泛化 ASCII 文件名 stem：`contract.docx` 只显示 `contract` 会像工作区目录名（缺陷 #18）。 */
const GENERIC_ASCII_STEMS = new Set(['contract']);

/**
 * 合同会话标题：既有契约 = 审核文件名去掉扩展名后的 stem（最长 20 字），
 * 主进程 preflight/startReview、历史回填与侧栏共用这一口径。
 * 唯一例外：`contract.docx` 这类泛化 stem 保留扩展名，避免侧栏只显示裸 `contract`。
 */
export function contractSessionTitle(fileName: string): string {
  const rawPath = String(fileName ?? '').trim();
  const raw = rawPath.split(/[\\/]/).filter(Boolean).pop() ?? rawPath;
  if (!raw) return '合同审核';
  const base = stripLastExt(raw).trim();
  if (!base) return '合同审核';
  if (GENERIC_ASCII_STEMS.has(base.toLowerCase())) return raw.slice(0, MAX_TITLE_LENGTH);
  return base.slice(0, MAX_TITLE_LENGTH);
}
