/**
 * 合同审核导出文件名：拒绝式校验（N6）与默认建议名生成。
 *
 * - `validateExportFileName` 先拒绝后放行：绝不把 `../evil`、`a/b`、`CON` 等
 *   恶意/非法输入静默清洗成合法名；非法输入返回人类可读错误，不进入审批。
 * - `sanitizeFileName` 仅用于生成默认建议名（用户没有输入时）。
 */
import { sanitizeFileName } from '../../safe-filename.js';
import type { ContractExportKind } from '../types-config.js';

export const MAX_EXPORT_FILE_NAME_LENGTH = 120;

export interface ExportFileNameOk {
  ok: true;
  fileName: string;
}

export interface ExportFileNameInvalid {
  ok: false;
  code: 'EXPORT_FILENAME_INVALID';
  message: string;
}

export type ExportFileNameValidation = ExportFileNameOk | ExportFileNameInvalid;

const ILLEGAL_CHARS = /[<>:"/\\|?*]/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

function invalid(message: string): ExportFileNameInvalid {
  return { ok: false, code: 'EXPORT_FILENAME_INVALID', message };
}

/**
 * 校验用户输入的导出文件名（APP 内输入，非原生保存框）。
 * 合法后统一 `.docx` 扩展名；非法一律拒绝，不做“清洗后放行”。
 */
export function validateExportFileName(raw: unknown): ExportFileNameValidation {
  if (typeof raw !== 'string') return invalid('文件名无效：请输入文件名');
  if (raw.length === 0) return invalid('文件名不能为空');
  if (raw.length > MAX_EXPORT_FILE_NAME_LENGTH) {
    return invalid(`文件名过长（最多 ${MAX_EXPORT_FILE_NAME_LENGTH} 个字符）`);
  }
  if (raw !== raw.trim()) return invalid('文件名不能以空白开头或结尾');
  if (CONTROL_CHARS.test(raw)) return invalid('文件名不能包含控制字符');
  if (ILLEGAL_CHARS.test(raw)) return invalid('文件名不能包含 / \\ : * ? " < > | 等字符');
  if (raw.includes('..')) return invalid('文件名不能包含 ..');
  if (raw === '.' || raw === '..') return invalid('文件名无效');
  if (raw.startsWith('.') || raw.endsWith('.') || raw.endsWith(' ')) {
    return invalid('文件名不能以点或空格结尾，也不能以点开头');
  }
  if (!/\.docx$/i.test(raw)) return invalid('文件名必须以 .docx 结尾');
  const stem = raw.slice(0, -'.docx'.length);
  if (!stem) return invalid('文件名不能为空');
  if (stem.startsWith('.') || stem.endsWith('.') || stem.endsWith(' ')) {
    return invalid('文件名不能以点或空格结尾，也不能以点开头');
  }
  if (WINDOWS_RESERVED.test(raw) || WINDOWS_RESERVED.test(stem)) {
    return invalid('文件名不能使用 Windows 保留名（如 CON、PRN、AUX、NUL、COM1、LPT1）');
  }
  // 统一扩展名小写 `.docx`，其余字符逐字保留。
  return { ok: true, fileName: `${stem}.docx` };
}

const KIND_SUFFIX: Record<ContractExportKind, string> = {
  opinion: '审查意见书',
  revised: '修订版',
  clean: '清洁版',
};

/** 默认建议文件名（只在用户未输入时使用；仍会经过 validateExportFileName）。 */
export function suggestExportFileName(contractName: unknown, kind: ContractExportKind): string {
  const rawBase = typeof contractName === 'string' && contractName.trim() ? contractName : '合同';
  const sanitized = sanitizeFileName(rawBase, { maxLength: 80 }) || '合同';
  const stem = sanitized.replace(/\.(docx?|pdf|txt|md)$/i, '').trim() || '合同';
  const suffix = KIND_SUFFIX[kind] ?? '导出';
  return `${stem}_${suffix}.docx`.slice(0, MAX_EXPORT_FILE_NAME_LENGTH);
}

/** 固定导出目录（相对当前会话工作区）。 */
export const CONTRACT_EXPORT_REL_DIR = 'output/contract-review';

export function contractExportRelPath(fileName: string): string {
  return `${CONTRACT_EXPORT_REL_DIR}/${fileName}`;
}
