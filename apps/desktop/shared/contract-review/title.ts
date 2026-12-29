export function stripLastExt(fileName: string): string {
  return fileName.replace(/\.[^./\\]+$/, '');
}

const MAX_TITLE_LENGTH = 24;

/**
 * 合同会话标题：保留可读文件名（含扩展名，与结果页文件条一致）。
 * 以前剥掉扩展名会把 `contract.docx` 显示成裸 `contract`（像工作区目录名，缺陷 #18）；
 * 现在保留最后一次扩展名，超过 24 字时截主文件名、保留扩展名。
 */
export function contractSessionTitle(fileName: string): string {
  const rawPath = String(fileName ?? '').trim();
  const raw = rawPath.split(/[\\/]/).filter(Boolean).pop() ?? rawPath;
  if (!raw) return '合同审核';
  const base = stripLastExt(raw).trim();
  if (!base) return '合同审核';
  const extMatch = /\.[^./\\]+$/.exec(raw);
  const ext = extMatch ? extMatch[0] : '';
  if (!ext || ext.length >= MAX_TITLE_LENGTH) return `${base}${ext}`.slice(0, MAX_TITLE_LENGTH);
  const room = Math.max(1, MAX_TITLE_LENGTH - ext.length);
  return `${base.slice(0, room)}${ext}`;
}
