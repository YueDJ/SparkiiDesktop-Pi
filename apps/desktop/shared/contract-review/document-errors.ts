/**
 * 合同文档读取失败的类型化错误与用户可操作文案。
 *
 * 主进程只把错误码 / 底层 errno 元数据带回渲染层，绝不带文件内容或原始异常 message；
 * 两边共用同一份 code → 人话映射，避免 WorkbenchHome 再把所有失败吞成一句泛化文案。
 */

export type DocumentReadErrorKind =
  | 'missing'
  | 'unsupported'
  | 'too_large'
  | 'denied'
  | 'permission_denied'
  | 'cloud_not_local'
  | 'busy'
  | 'io_error'
  | 'not_file';

export interface DocumentReadFailure {
  error: DocumentReadErrorKind;
  /** 底层错误码（ENOENT/EACCES/EBUSY/EIO 等）；仅元数据，不含内容。 */
  code?: string;
  errno?: number;
}

export interface ContractDocumentErrorPayload {
  code: string;
  message: string;
  fsCode?: string;
  errno?: number;
}

export const DEFAULT_PREFLIGHT_ERROR_MESSAGE = '无法完成审核前识别，请检查文件后重试';

const DOCUMENT_ERROR_COPY: Record<string, string> = {
  DOCUMENT_DENIED: '没有权限读取该合同文档，请重新选择合同文件或确认文件位置后重试',
  denied: '没有权限读取该合同文档，请重新选择合同文件或确认文件位置后重试',
  DOCUMENT_PERMISSION_DENIED: '没有权限读取该合同文件，请检查文件访问权限后重试',
  permission_denied: '没有权限读取该合同文件，请检查文件访问权限后重试',
  DOCUMENT_CLOUD_NOT_LOCAL: '文件尚未下载到本地，请在 OneDrive 或 SharePoint 中设为「始终保留在此设备上」或下载完成后重试',
  cloud_not_local: '文件尚未下载到本地，请在 OneDrive 或 SharePoint 中设为「始终保留在此设备上」或下载完成后重试',
  DOCUMENT_MISSING: '文件不存在或路径已失效，请确认合同文件后重试',
  missing: '文件不存在或路径已失效，请确认合同文件后重试',
  DOCUMENT_UNSUPPORTED: '暂不支持读取该文件类型，请选择 PDF、DOCX 或 TXT 文件',
  unsupported: '暂不支持读取该文件类型，请选择 PDF、DOCX 或 TXT 文件',
  DOCUMENT_TOO_LARGE: '合同文件过大，无法读取',
  too_large: '合同文件过大，无法读取',
  DOCUMENT_BUSY: '文件暂时被占用，请关闭正在使用该文件的程序后重试',
  busy: '文件暂时被占用，请关闭正在使用该文件的程序后重试',
  DOCUMENT_IO_ERROR: '读取合同文件失败，请确认文件可访问后重试',
  io_error: '读取合同文件失败，请确认文件可访问后重试',
  DOCUMENT_PARSE_FAILED: '合同文件解析失败，请确认文件未损坏后重试',
  DOCUMENT_NOT_FILE: '请选择具体的合同文件，不能选择文件夹',
  not_file: '请选择具体的合同文件，不能选择文件夹',
};

const KIND_TO_CODE: Record<DocumentReadErrorKind, string> = {
  denied: 'DOCUMENT_DENIED',
  permission_denied: 'DOCUMENT_PERMISSION_DENIED',
  cloud_not_local: 'DOCUMENT_CLOUD_NOT_LOCAL',
  missing: 'DOCUMENT_MISSING',
  unsupported: 'DOCUMENT_UNSUPPORTED',
  too_large: 'DOCUMENT_TOO_LARGE',
  busy: 'DOCUMENT_BUSY',
  io_error: 'DOCUMENT_IO_ERROR',
  not_file: 'DOCUMENT_NOT_FILE',
};

/** 仅按 code 查文案；未知 code 返回 null（让调用方决定安全回退）。 */
export function documentErrorMessage(code: string | undefined | null): string | null {
  if (!code) return null;
  const key = String(code).trim();
  if (!key) return null;
  return DOCUMENT_ERROR_COPY[key] ?? null;
}

/** 把 document-bytes 的类型化失败转成 preflight/grant 的公共错误载荷（仅元数据）。 */
export function documentPreflightError(failure: DocumentReadFailure): ContractDocumentErrorPayload {
  const code = KIND_TO_CODE[failure.error] ?? 'DOCUMENT_IO_ERROR';
  return {
    code,
    message: documentErrorMessage(code) ?? DEFAULT_PREFLIGHT_ERROR_MESSAGE,
    ...(typeof failure.code === 'string' && failure.code ? { fsCode: failure.code } : {}),
    ...(typeof failure.errno === 'number' ? { errno: failure.errno } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** 粗判文本是否带本地/网络绝对路径，避免把含中文文件名的绝对路径回显到界面。 */
export function hasFilePathLikeText(text: string): boolean {
  const value = String(text ?? '');
  if (!value) return false;
  if (/[A-Za-z]:[\\/]/.test(value)) return true;
  if (/\\\\[^\s]+/.test(value)) return true;
  if (/file:\/\//i.test(value)) return true;
  // POSIX 绝对路径：要求出现在开头/空白/引号/括号后，避免误伤“甲方/乙方”这类中文斜杠词。
  if (/(^|[\s(（"'“‘])\/(?:[^\s/]+\/)+/.test(value)) return true;
  if (/["'“‘(（]\/(?:[^\s/]+\/)*[^\s"'”’）)]+["'”’）)]/.test(value)) return true;
  return false;
}

function isSafeHumanMessage(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed) return false;
  if (trimmed.length > 200) return false;
  if (/[[{]/.test(trimmed.slice(0, 1))) return false;
  if (/[\r\n]/.test(trimmed)) return false;
  if (/\bat\s+\S+:\d+/.test(trimmed) || /stack/i.test(trimmed)) return false;
  // 原始底层 IO 文本往往带路径/系统语言；只接受面向用户的短句。
  if (/\b(E[A-Z]{2,}|errno|ENOENT|EACCES|EPERM|EBUSY|EIO)\b/.test(trimmed)) return false;
  if (/^[A-Z0-9_]+$/.test(trimmed)) return false;
  if (hasFilePathLikeText(trimmed)) return false;
  return true;
}

/**
 * 渲染层展示 preflight 错误：优先按结构化错误码映射人话；
 * 未知/非安全文本回退到固定文案，绝不直接回显 JSON/堆栈/底层异常原文。
 */
export function preflightErrorMessage(error: unknown): string {
  if (typeof error === 'string') {
    return documentErrorMessage(error) ?? (isSafeHumanMessage(error) ? error.trim() : DEFAULT_PREFLIGHT_ERROR_MESSAGE);
  }
  if (!isRecord(error)) return DEFAULT_PREFLIGHT_ERROR_MESSAGE;
  const nested = isRecord(error.error) ? error.error : null;
  const code = nonEmptyString(nested?.code)
    ?? nonEmptyString(error.code)
    ?? (typeof error.error === 'string' ? nonEmptyString(error.error) : null);
  if (code) {
    const mapped = documentErrorMessage(code);
    if (mapped) return mapped;
  }
  const message = nonEmptyString(nested?.message)
    ?? (typeof error.error === 'string' ? nonEmptyString(error.error) : null)
    ?? nonEmptyString(error.message);
  if (message) {
    const mapped = documentErrorMessage(message);
    if (mapped) return mapped;
    if (isSafeHumanMessage(message) && !/^SECRET_/.test(message)) {
      // 只保留明显属于产品文案的中文/常见错误提示，避免把未知异常 message 当结论展示。
      if (/[\u4e00-\u9fff]/.test(message)) return message;
    }
  }
  return DEFAULT_PREFLIGHT_ERROR_MESSAGE;
}
