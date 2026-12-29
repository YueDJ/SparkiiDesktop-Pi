import { createHash } from 'node:crypto';

export const SESSION_CONTENT_TTL_DAYS = 30;
export const SESSION_TOOL_RESULT_MAX_BYTES = 256 * 1024;
export const SESSION_BASH_COMMAND_MAX_BYTES = 64 * 1024;
export const WRITE_REFERENCE_NOTE = '正文已引用化，需要时请重新 read 该文件';
export const SERIALIZE_ERROR_NOTE = '内容序列化失败，已省略原始正文';
export const OMITTED_RESULT_NOTE = '原始内容已省略（历史兼容：不再视为序列化错误）';
export const OMITTED_WRITE_ARGS_NOTE = '历史写入正文已省略，需要时请重新 read 文件确认';
export const OMITTED_EDIT_ARGS_NOTE = '历史编辑差异已省略，需要时请重新 read 文件确认';
export const LEGACY_MARKER_NOTE = '旧版本已省略原始正文';
export const BASH_TTL_COMMAND_PLACEHOLDER = '<命令正文已过 TTL，已省略>';
export const BASH_TTL_COMMAND_NOTE = '命令正文已过 TTL，需要时重新执行';
export const READ_TTL_NOTE = '内容已过 TTL，需要时重新读取';
export const BASH_TTL_OUTPUT_NOTE = '输出已过 TTL，需要时重新执行';
export const TRUNCATION_MARKER_RE = /\[truncated: totalBytes=(\d+), sha256=([0-9a-f]{64})\]$/;
export const WRITE_ERROR_SUMMARY_MAX_BYTES = 1024;
export const WRITE_ACK_SAFE_MAX_BYTES = 512;
export const WORKSPACE_HINT = '历史写入正文已省略，需要时请重新 read 当前文件';

const TTL_MS = SESSION_CONTENT_TTL_DAYS * 24 * 60 * 60 * 1000;
const LEGACY_APPROVAL_TYPES = new Set(['approval_required', 'approval_resolved']);
const WRITE_RESULT_ALLOWED_KEYS = new Set(['ok', 'path', 'bytes', 'backupPath']);
const SAFE_REDACT_MARKERS = new Set(['omitted', 'ttl-expired', 'legacy-redacted']);

export type SessionContentPolicyAction = 'unchanged' | 'redacted' | 'omitted' | 'removed' | 'error';
export type SessionContentPolicySeverity = 'info' | 'warn' | 'error';

export interface SessionContentPolicyError {
  code: 'serialize-error';
  message: string;
}

export interface SessionContentPolicyDiagnostic {
  code: string;
  severity: SessionContentPolicySeverity;
  message: string;
}

export interface SessionContentPolicyResult {
  value: unknown;
  changed: boolean;
  action: SessionContentPolicyAction;
  remove?: true;
  severity?: SessionContentPolicySeverity;
  diagnostic?: SessionContentPolicyDiagnostic;
  diagnostics?: SessionContentPolicyDiagnostic[];
  /** 仅真正内部序列化失败（如 JSON.stringify 抛错/循环引用）才填 error/errors。 */
  error?: SessionContentPolicyError;
  errors?: SessionContentPolicyError[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

function lineCount(value: string): number {
  return value.length === 0 ? 0 : value.split(/\r?\n/).length;
}

function truncateUtf8Prefix(value: string, maxBytes: number): string {
  if (utf8Bytes(value) <= maxBytes) return value;
  if (maxBytes <= 0) return '';
  const sliced = Buffer.from(value, 'utf8').subarray(0, maxBytes).toString('utf8');
  return sliced.replace(/\uFFFD+$/, '');
}

function entryTimestampMs(entry: Record<string, unknown>): number | undefined {
  const raw = entry.timestamp ?? (isRecord(entry.message) ? entry.message.timestamp : undefined);
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function isExpired(entry: Record<string, unknown>, now: number): boolean {
  const ts = entryTimestampMs(entry);
  return ts !== undefined && now - ts > TTL_MS;
}

function truncationDigest(text: string): { bytes: number; sha256: string } {
  const match = TRUNCATION_MARKER_RE.exec(text);
  // 只信任策略自身能产出的尺寸范围内（截断后的正文 <= 上限）的 marker；超限原文末尾的字面 marker 不算。
  if (match && utf8Bytes(text) <= SESSION_TOOL_RESULT_MAX_BYTES) {
    return { bytes: Number(match[1]), sha256: match[2]! };
  }
  return { bytes: utf8Bytes(text), sha256: sha256Hex(text) };
}

function normalizeToolResultContent(content: unknown[], expired: boolean, toolName: string): { content: unknown[]; changed: boolean } {
  const textParts = content.filter((part): part is Record<string, unknown> & { text: string } =>
    isRecord(part) && part.type === 'text' && typeof part.text === 'string');
  if (!textParts.length) return { content, changed: false };
  if (expired) {
    let changed = false;
    const next = content.map((part) => {
      if (!isRecord(part) || part.type !== 'text' || typeof part.text !== 'string') return part;
      try {
        const parsed = JSON.parse(part.text);
        if (isRecord(parsed) && parsed.redacted === 'ttl-expired') return part;
      } catch {
        // 原正文直接 TTL。
      }
      const digest = truncationDigest(part.text);
      changed = true;
      return {
        ...part,
        text: JSON.stringify({
          redacted: 'ttl-expired',
          sha256: digest.sha256,
          bytes: digest.bytes,
          note: toolName === 'read' ? READ_TTL_NOTE : BASH_TTL_OUTPUT_NOTE,
        }),
      };
    });
    return { content: changed ? next : content, changed };
  }
  const combined = textParts.map((part) => part.text).join('');
  const totalBytes = utf8Bytes(combined);
  if (totalBytes <= SESSION_TOOL_RESULT_MAX_BYTES) return { content, changed: false };
  const sha256 = sha256Hex(combined);
  const marker = `\n[truncated: totalBytes=${totalBytes}, sha256=${sha256}]`;
  let budget = Math.max(0, SESSION_TOOL_RESULT_MAX_BYTES - utf8Bytes(marker));
  let lastTruncatedIndex = -1;
  const next: unknown[] = content.map((part) => {
    if (!isRecord(part) || part.type !== 'text' || typeof part.text !== 'string') return part;
    const partBytes = utf8Bytes(part.text);
    if (budget >= partBytes) {
      budget -= partBytes;
      return part;
    }
    const head = truncateUtf8Prefix(part.text, budget);
    budget = 0;
    lastTruncatedIndex = content.indexOf(part);
    return { ...part, text: head };
  });
  const targetIndex: number = lastTruncatedIndex >= 0
    ? lastTruncatedIndex
    : next.reduce<number>((last, part, index) => (isRecord(part) && part.type === 'text' ? index : last), 0);
  const target = next[targetIndex] as Record<string, unknown> & { text?: string };
  next[targetIndex] = { ...target, text: `${target.text ?? ''}${marker}` };
  const actualTotal = next.reduce<number>((sum, part) => sum + (isRecord(part) && part.type === 'text' && typeof part.text === 'string' ? utf8Bytes(part.text) : 0), 0);
  if (actualTotal > SESSION_TOOL_RESULT_MAX_BYTES && targetIndex >= 0) {
    const overflow = actualTotal - SESSION_TOOL_RESULT_MAX_BYTES;
    const current = String((next[targetIndex] as { text?: string }).text ?? '');
    next[targetIndex] = { ...(next[targetIndex] as object), text: truncateUtf8Prefix(current, Math.max(0, utf8Bytes(current) - overflow)) };
  }
  return { content: next, changed: true };
}

function resultMeta(
  value: unknown,
  changed: boolean,
  action: SessionContentPolicyAction,
  diagnostic?: SessionContentPolicyDiagnostic,
  remove?: true,
): SessionContentPolicyResult {
  return {
    value,
    changed,
    action,
    ...(remove ? { remove: true } : {}),
    ...(diagnostic ? { diagnostic, severity: diagnostic.severity } : {}),
  };
}

export function sanitizeWriteErrorSummary(text: string): string {
  let out = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, ' ')
    .replace(/\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // 清理路径敏感段（保留可读失败语义，不把用户目录/文件名带给模型/日志）。
  out = out
    .replace(/(?:\\\\\?\\|\\\\|[A-Za-z]:[\\/])[^\s"'`<>|，。；：）)\]]+/g, '<path>')
    .replace(/(?:^|[\s(（])\/(?:Users|home|root|tmp|var|opt|etc|mnt|Volumes|private|data)\/[^\s"'`<>|，。；：）)\]]*/g, (m) => `${m.startsWith('/') ? '' : m[0]}<path>`);
  if (utf8Bytes(out) > WRITE_ERROR_SUMMARY_MAX_BYTES) {
    out = `${truncateUtf8Prefix(out, WRITE_ERROR_SUMMARY_MAX_BYTES - 1)}…`;
  }
  return out;
}

function isLegacySerializeMarker(parsed: Record<string, unknown>): boolean {
  const keys = Object.keys(parsed);
  return parsed.redacted === 'serialize-error' && keys.every((key) => key === 'redacted' || key === 'note');
}

function isNeutralOmittedMarker(parsed: Record<string, unknown>): boolean {
  const keys = Object.keys(parsed);
  return parsed.redacted === 'omitted' && keys.every((key) => key === 'redacted' || key === 'note');
}

function neutralOmittedText(note = OMITTED_RESULT_NOTE): string {
  return JSON.stringify({ redacted: 'omitted', note });
}

function sanitizedWriteResultText(message: Record<string, unknown>): string {
  if (message.isError === true) {
    return JSON.stringify({ ok: false, error: '历史写入失败原因已省略，请重新执行确认', omitted: true });
  }
  return neutralOmittedText();
}

interface WriteResultScrub {
  message: Record<string, unknown>;
  changed: boolean;
  action: SessionContentPolicyAction;
  diagnostics: SessionContentPolicyDiagnostic[];
  diagnostic?: SessionContentPolicyDiagnostic;
  errors?: SessionContentPolicyError[];
}

function scrubWriteEditContent(message: Record<string, unknown>): WriteResultScrub {
  const diagnostics: SessionContentPolicyDiagnostic[] = [];
  const hasContent = Object.prototype.hasOwnProperty.call(message, 'content');
  if (!hasContent) return { message, changed: false, action: 'unchanged', diagnostics };
  if (!Array.isArray(message.content)) {
    const text = message.isError === true && typeof message.content === 'string'
      ? JSON.stringify({ ok: false, error: sanitizeWriteErrorSummary(message.content) || '写入失败', omitted: true })
      : sanitizedWriteResultText(message);
    diagnostics.push({ code: 'write-result-content-not-array', severity: 'warn', message: 'write/edit toolResult content 不是数组，已安全省略' });
    return { message: { ...message, content: [{ type: 'text', text }] }, changed: true, action: 'omitted', diagnostics };
  }

  let changed = false;
  let action: SessionContentPolicyAction = 'unchanged';
  const noteDiagnostic = (diag: SessionContentPolicyDiagnostic, nextAction: SessionContentPolicyAction) => {
    diagnostics.push(diag);
    if (nextAction === 'omitted' || action === 'omitted') action = 'omitted';
    else if (nextAction === 'redacted' || action === 'redacted') action = 'redacted';
  };

  const content = message.content.map((part) => {
    if (!isRecord(part) || part.type !== 'text' || typeof part.text !== 'string') {
      changed = true;
      noteDiagnostic({ code: 'write-result-non-text', severity: 'warn', message: 'write/edit toolResult 含非文本内容，已安全省略' }, 'omitted');
      return { type: 'text', text: neutralOmittedText() };
    }
    const raw = part.text;
    if (raw.endsWith(`\n[${OMITTED_RESULT_NOTE}]`)) return part;
    const isError = message.isError === true;
    let parsed: unknown;
    let parsedOk = true;
    try { parsed = JSON.parse(raw); } catch { parsedOk = false; }
    if (parsedOk) {
      if (isRecord(parsed)) {
        if (isLegacySerializeMarker(parsed)) {
          // 旧版本写下的 serialize-error marker：识别为 legacy 已处理，只中性化 note，不再告警。
          const nextText = JSON.stringify({ redacted: 'omitted', note: LEGACY_MARKER_NOTE });
          if (raw !== nextText) {
            changed = true;
            noteDiagnostic({ code: 'legacy-serialize-marker', severity: 'info', message: '旧版 serialize-error 标记已中性化' }, 'redacted');
            return { ...part, text: nextText };
          }
          return part;
        }
        if (isNeutralOmittedMarker(parsed) || (typeof parsed.redacted === 'string' && SAFE_REDACT_MARKERS.has(parsed.redacted)
          && Object.keys(parsed).every((key) => ['redacted', 'note', 'sha256', 'bytes'].includes(key)))) {
          return part;
        }
        if (parsed.redacted === 'serialize-error') {
          changed = true;
          noteDiagnostic({ code: 'malformed-serialize-marker', severity: 'warn', message: '损坏的旧标记已 fail-closed 清理' }, 'omitted');
          return { ...part, text: sanitizedWriteResultText(message) };
        }
        const keys = Object.keys(parsed);
        const onlyAllowed = keys.every((key) => WRITE_RESULT_ALLOWED_KEYS.has(key));
        if (onlyAllowed) return part;
        const meta: Record<string, unknown> = {};
        for (const key of ['ok', 'path', 'bytes', 'backupPath']) {
          if (parsed[key] !== undefined) meta[key] = parsed[key];
        }
        changed = true;
        noteDiagnostic({ code: 'write-result-body-omitted', severity: 'info', message: 'write/edit toolResult 仅保留安全元数据' }, 'redacted');
        return { ...part, text: JSON.stringify(meta) };
      }
      changed = true;
      noteDiagnostic({ code: 'write-result-non-object', severity: 'warn', message: 'write/edit toolResult 不是对象，已安全省略' }, 'omitted');
      return { ...part, text: sanitizedWriteResultText(message) };
    }

    // JSON.parse 失败：按结构/语义分类，不再用成功文案正则白名单猜。
    if (raw.includes('"redacted":"serialize-error"') || raw.includes('"redacted": "serialize-error"')) {
      changed = true;
      noteDiagnostic({ code: 'malformed-serialize-marker', severity: 'warn', message: '损坏的 serialize-error 文本已 fail-closed 清理' }, 'omitted');
      return { ...part, text: sanitizedWriteResultText(message) };
    }
    if (isError) {
      const summary = sanitizeWriteErrorSummary(raw);
      if (!summary) {
        changed = true;
        noteDiagnostic({ code: 'write-error-summary-empty', severity: 'info', message: '空失败结果已规范化为可读摘要' }, 'redacted');
        return { ...part, text: '写入/编辑未执行（无更多错误信息）' };
      }
      if (summary !== raw) {
        changed = true;
        noteDiagnostic({ code: 'write-error-summary-sanitized', severity: 'info', message: '失败结果已清理控制字符/路径并截断' }, 'redacted');
        return { ...part, text: summary };
      }
      return part;
    }
    const bytes = utf8Bytes(raw);
    const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
    // 结构性判断（非成功文案正则白名单）：单行有界且带路径/文件定位的确认可原样保留；
    // 多行、超长或无法定位的未知文本只保留有界安全摘要/中性省略，绝不报 serialize-error。
    const hasPathOrFileLocation = /(?:[A-Za-z]:[\\/]|\/(?:Users|home|root|tmp|var|opt|etc|mnt|Volumes|private|data)\/|[\\/][^\s]+[\\/][^\s]+|[^\s/\\]+\.[A-Za-z0-9]{1,8}(?:\s|$|[.,;:!?]))/.test(raw);
    if (bytes <= WRITE_ACK_SAFE_MAX_BYTES && lines.length === 1 && hasPathOrFileLocation) {
      return part;
    }
    changed = true;
    noteDiagnostic({ code: 'write-result-body-omitted', severity: 'warn', message: 'write/edit toolResult 疑似含正文/未知文本，已安全省略正文' }, 'omitted');
    const first = lines[0]?.trim() ?? '';
    if (lines.length > 1 && first.length > 0 && utf8Bytes(first) <= 200 && !/[{}<>]/.test(first)) {
      return { ...part, text: `${first}\n[${OMITTED_RESULT_NOTE}]` };
    }
    return { ...part, text: neutralOmittedText() };
  });

  if (!changed) return { message, changed: false, action: 'unchanged', diagnostics };
  return { message: { ...message, content }, changed: true, action, diagnostics };
}

export const OMITTED_DETAILS_NOTE = '工具差异/正文细节已省略';

const SAFE_DETAILS_KEYS = new Set([
  'redacted', 'note', 'firstChangedLine', 'bytes', 'lineCount', 'ok', 'path', 'backupPath',
  'sha256', 'sha256Before', 'sha256After', 'truncated', 'status', 'kind', 'engine', 'format',
]);

function isSensitiveDetailsKey(key: string): boolean {
  const lower = key.toLowerCase();
  return /(?:diff|patch|oldtext|newtext|content|body|text|lines|preview|before|after|edits|output|raw|data)/.test(lower);
}

function scrubDetailsObject(input: Record<string, unknown>, depth = 0): { value: Record<string, unknown>; changed: boolean; omitted: boolean } {
  if (depth > 4) return { value: { redacted: 'omitted', note: OMITTED_DETAILS_NOTE }, changed: true, omitted: true };
  let changed = false;
  let omitted = false;
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(input)) {
    if (isSensitiveDetailsKey(key)) {
      changed = true;
      omitted = true;
      continue;
    }
    if (SAFE_DETAILS_KEYS.has(key)) {
      if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean' || val === null) {
        out[key] = val;
      } else {
        changed = true;
        omitted = true;
      }
      continue;
    }
    if (isRecord(val)) {
      const nested = scrubDetailsObject(val, depth + 1);
      if (nested.changed) changed = true;
      if (nested.omitted) omitted = true;
      if (Object.keys(nested.value).length > 0) out[key] = nested.value;
      continue;
    }
    if (Array.isArray(val)) {
      changed = true;
      omitted = true;
      continue;
    }
    // 未知标量：只保留短的安全不透明值（数字/布尔/短枚举），字符串一律视为潜在正文 fail-closed。
    if (typeof val === 'number' || typeof val === 'boolean' || val === null) {
      out[key] = val;
      continue;
    }
    changed = true;
    omitted = true;
  }
  if (omitted) {
    if (!('redacted' in out)) out.redacted = 'omitted';
    if (!('note' in out)) out.note = OMITTED_DETAILS_NOTE;
  }
  return { value: out, changed, omitted };
}

function scrubWriteEditDetails(message: Record<string, unknown>): { details: unknown; changed: boolean; action: SessionContentPolicyAction; diagnostic?: SessionContentPolicyDiagnostic } {
  if (!Object.prototype.hasOwnProperty.call(message, 'details')) return { details: message.details, changed: false, action: 'unchanged' };
  const details = message.details;
  if (details === undefined) return { details, changed: false, action: 'unchanged' };
  if (!isRecord(details)) {
    if (details === null) return { details, changed: false, action: 'unchanged' };
    return {
      details: { redacted: 'omitted', note: OMITTED_DETAILS_NOTE },
      changed: true,
      action: 'omitted',
      diagnostic: { code: 'write-result-details-omitted', severity: 'info', message: 'write/edit toolResult details 非对象，已 fail-closed 省略' },
    };
  }
  const scrubbed = scrubDetailsObject(details);
  if (!scrubbed.changed) return { details, changed: false, action: 'unchanged' };
  return {
    details: scrubbed.value,
    changed: true,
    action: scrubbed.omitted ? 'omitted' : 'redacted',
    diagnostic: { code: 'write-result-details-omitted', severity: 'info', message: 'write/edit toolResult details 中的 diff/patch/正文已安全省略' },
  };
}

function scrubWriteEditToolResult(message: Record<string, unknown>): WriteResultScrub {
  const content = scrubWriteEditContent(message);
  const details = scrubWriteEditDetails(message);
  if (!content.changed && !details.changed) return { message, changed: false, action: 'unchanged', diagnostics: [] };
  const diagnostics = [...content.diagnostics];
  if (details.diagnostic) diagnostics.push(details.diagnostic);
  const action: SessionContentPolicyAction = details.action === 'omitted' || content.action === 'omitted'
    ? 'omitted'
    : content.action !== 'unchanged' ? content.action : details.action;
  const nextMessage = details.changed
    ? { ...content.message, details: details.details }
    : content.message;
  return { message: nextMessage, changed: true, action, diagnostics };
}

function omittedArgs(
  args: Record<string, unknown>,
  toolName: 'write' | 'edit',
  diagnosticCode: string,
  diagnosticMessage: string,
): { args: Record<string, unknown>; changed: true; action: SessionContentPolicyAction; diagnostic: SessionContentPolicyDiagnostic } {
  return {
    changed: true,
    action: 'omitted',
    diagnostic: { code: diagnosticCode, severity: 'warn', message: diagnosticMessage },
    args: {
      path: typeof args.path === 'string' ? args.path : '',
      redacted: 'omitted',
      note: toolName === 'write' ? OMITTED_WRITE_ARGS_NOTE : OMITTED_EDIT_ARGS_NOTE,
    },
  };
}

function scrubWriteArgs(args: Record<string, unknown>): { args: Record<string, unknown>; changed: boolean; action: SessionContentPolicyAction; diagnostic?: SessionContentPolicyDiagnostic } {
  if (!Object.prototype.hasOwnProperty.call(args, 'content')) {
    if (args.redacted === 'serialize-error') return omittedArgs(args, 'write', 'legacy-write-args', '旧 write 参数标记已中性化');
    return { args, changed: false, action: 'unchanged' };
  }
  if (typeof args.content !== 'string') return omittedArgs(args, 'write', 'write-args-invalid', 'write.content 不是字符串，已 fail-closed 省略');
  const content = args.content;
  return {
    changed: true,
    action: 'redacted',
    diagnostic: { code: 'write-args-redacted', severity: 'info', message: 'write 正文本地已引用化' },
    args: {
      path: typeof args.path === 'string' ? args.path : '',
      sha256: sha256Hex(content),
      bytes: utf8Bytes(content),
      lineCount: lineCount(content),
      redacted: true,
      note: WRITE_REFERENCE_NOTE,
    },
  };
}

function scrubEditArgs(args: Record<string, unknown>): { args: Record<string, unknown>; changed: boolean; action: SessionContentPolicyAction; diagnostic?: SessionContentPolicyDiagnostic } {
  if (!Object.prototype.hasOwnProperty.call(args, 'edits')) {
    if (args.redacted === 'serialize-error') return omittedArgs(args, 'edit', 'legacy-edit-args', '旧 edit 参数标记已中性化');
    return { args, changed: false, action: 'unchanged' };
  }
  if (!Array.isArray(args.edits)) return omittedArgs(args, 'edit', 'edit-args-invalid', 'edit.edits 不是数组，已 fail-closed 省略');
  if (args.edits.length === 0) return { args, changed: false, action: 'unchanged' };
  const alreadyReference = args.edits.every((edit) =>
    isRecord(edit) && typeof edit.oldTextSha256 === 'string' && typeof edit.newTextSha256 === 'string'
      && !Object.prototype.hasOwnProperty.call(edit, 'oldText') && !Object.prototype.hasOwnProperty.call(edit, 'newText'));
  if (alreadyReference) return { args, changed: false, action: 'unchanged' };
  const valid = args.edits.every((edit) =>
    isRecord(edit) && typeof edit.oldText === 'string' && typeof edit.newText === 'string');
  if (!valid) return omittedArgs(args, 'edit', 'edit-args-invalid', 'edit.edits 形状无法识别，已 fail-closed 省略');
  const rawEdits = args.edits as Array<Record<string, unknown>>;
  const olds = rawEdits.map((edit) => edit.oldText as string);
  const news = rawEdits.map((edit) => edit.newText as string);
  const refs = rawEdits.map((edit, index) => {
    const oldText = olds[index]!;
    const newText = news[index]!;
    const startLine = typeof edit.startLine === 'number'
      ? edit.startLine
      : typeof args.startLine === 'number' ? args.startLine : 1;
    const endLine = typeof edit.endLine === 'number'
      ? edit.endLine
      : typeof args.endLine === 'number' ? args.endLine : Math.max(1, lineCount(oldText));
    return {
      range: { startLine, endLine },
      oldTextSha256: sha256Hex(oldText),
      newTextSha256: sha256Hex(newText),
      oldBytes: utf8Bytes(oldText),
      newBytes: utf8Bytes(newText),
    };
  });
  return {
    changed: true,
    action: 'redacted',
    diagnostic: { code: 'edit-args-redacted', severity: 'info', message: 'edit 差异本地已引用化' },
    args: {
      path: typeof args.path === 'string' ? args.path : '',
      sha256Before: sha256Hex(olds.join('\u0000')),
      sha256After: sha256Hex(news.join('\u0000')),
      bytesBefore: olds.reduce((sum, text) => sum + utf8Bytes(text), 0),
      bytesAfter: news.reduce((sum, text) => sum + utf8Bytes(text), 0),
      edits: refs,
      redacted: true,
      note: WRITE_REFERENCE_NOTE,
    },
  };
}

function scrubBashArgs(args: Record<string, unknown>, expired: boolean): { args: Record<string, unknown>; changed: boolean } {
  if (typeof args.command !== 'string') return { args, changed: false };
  if (expired) {
    if (args.redacted === 'ttl-expired' && args.command === BASH_TTL_COMMAND_PLACEHOLDER) return { args, changed: false };
    const commandSha256 = typeof args.commandSha256 === 'string' ? args.commandSha256 : sha256Hex(args.command);
    const commandLength = typeof args.commandLength === 'number' ? args.commandLength : utf8Bytes(args.command);
    return {
      changed: true,
      args: {
        command: BASH_TTL_COMMAND_PLACEHOLDER,
        commandSha256,
        commandLength,
        redacted: 'ttl-expired',
        note: BASH_TTL_COMMAND_NOTE,
      },
    };
  }
  const command = args.command;
  if (args.truncated === true && typeof args.commandSha256 === 'string' && typeof args.commandLength === 'number'
    && utf8Bytes(command) <= SESSION_BASH_COMMAND_MAX_BYTES) {
    return { args, changed: false };
  }
  const totalBytes = utf8Bytes(command);
  if (totalBytes <= SESSION_BASH_COMMAND_MAX_BYTES) return { args, changed: false };
  const sha256 = sha256Hex(command);
  const marker = `\n[truncated: commandLength=${totalBytes}, sha256=${sha256}]`;
  const headBudget = Math.max(0, SESSION_BASH_COMMAND_MAX_BYTES - utf8Bytes(marker));
  return {
    changed: true,
    args: {
      ...args,
      command: `${truncateUtf8Prefix(command, headBudget)}${marker}`,
      commandSha256: sha256,
      commandLength: totalBytes,
      truncated: true,
    },
  };
}

function scrubToolResultMessage(message: Record<string, unknown>, expired: boolean): WriteResultScrub & { errors?: SessionContentPolicyError[] } {
  const toolName = typeof message.toolName === 'string' ? message.toolName.trim() : '';
  if (toolName === 'write' || toolName === 'edit') {
    return scrubWriteEditToolResult(message);
  }
  if (toolName !== 'read' && toolName !== 'bash') return { message, changed: false, action: 'unchanged', diagnostics: [] };
  const content = typeof message.content === 'string'
    ? [{ type: 'text', text: message.content }]
    : Array.isArray(message.content) ? message.content : null;
  if (!content) return { message, changed: false, action: 'unchanged', diagnostics: [] };
  const normalized = normalizeToolResultContent(content, expired, toolName);
  if (!normalized.changed) return { message, changed: false, action: 'unchanged', diagnostics: [] };
  return {
    message: {
      ...message,
      ...(typeof message.content === 'string'
        ? { content: (normalized.content[0] as { text?: string }).text ?? message.content }
        : { content: normalized.content }),
    },
    changed: true,
    action: 'redacted',
    diagnostics: [],
    diagnostic: { code: 'tool-result-slimmed', severity: 'info', message: `${toolName} 结果已截断/过期省略` },
  };
}

function redactSessionEntryForPersistenceInner(entry: unknown, now = Date.now()): SessionContentPolicyResult {
  if (!isRecord(entry)) return resultMeta(entry, false, 'unchanged');
  if (entry.type === 'custom' && LEGACY_APPROVAL_TYPES.has(String(entry.customType ?? ''))) {
    return resultMeta(null, true, 'removed', { code: 'legacy-approval-removed', severity: 'info', message: '旧审批自定义条目已移除' }, true);
  }
  if (entry.type !== 'message' || !isRecord(entry.message)) return resultMeta(entry, false, 'unchanged');
  const message = entry.message;
  const expired = isExpired(entry, now);

  try {
    if (message.role === 'assistant' && Array.isArray(message.content)) {
      let changed = false;
      let action: SessionContentPolicyAction = 'unchanged';
      const diagnostics: SessionContentPolicyDiagnostic[] = [];
      const actionRank: Record<SessionContentPolicyAction, number> = { unchanged: 0, redacted: 1, omitted: 2, error: 3, removed: 4 };
      const recordResult = (nextAction: SessionContentPolicyAction, diagnostic?: SessionContentPolicyDiagnostic): void => {
        if (actionRank[nextAction] > actionRank[action]) action = nextAction;
        if (diagnostic) diagnostics.push(diagnostic);
      };
      const content = message.content.map((block) => {
        if (!isRecord(block) || block.type !== 'toolCall') return block;
        const toolName = String(block.name ?? '').trim();
        if (!isRecord(block.arguments)) {
          if (toolName === 'write' || toolName === 'edit') {
            changed = true;
            recordResult('omitted', { code: `${toolName}-arguments-invalid`, severity: 'warn', message: `${toolName} arguments 不是对象，已 fail-closed 省略` });
            return {
              ...block,
              arguments: {
                path: '',
                redacted: 'omitted',
                note: toolName === 'write' ? OMITTED_WRITE_ARGS_NOTE : OMITTED_EDIT_ARGS_NOTE,
              },
            };
          }
          return block;
        }
        let result: { args: Record<string, unknown>; changed: boolean; action?: SessionContentPolicyAction; diagnostic?: SessionContentPolicyDiagnostic } | null = null;
        if (toolName === 'write') {
          if ((block.arguments as Record<string, unknown>).redacted === 'serialize-error') {
            result = omittedArgs(block.arguments as Record<string, unknown>, 'write', 'legacy-write-args', '旧 write 参数标记已中性化');
          } else result = scrubWriteArgs(block.arguments);
        } else if (toolName === 'edit') {
          if ((block.arguments as Record<string, unknown>).redacted === 'serialize-error') {
            result = omittedArgs(block.arguments as Record<string, unknown>, 'edit', 'legacy-edit-args', '旧 edit 参数标记已中性化');
          } else result = scrubEditArgs(block.arguments);
        } else if (toolName === 'bash') {
          result = scrubBashArgs(block.arguments, expired);
        }
        if (!result || !result.changed) return block;
        changed = true;
        recordResult(result.action ?? 'redacted', result.diagnostic);
        return { ...block, arguments: result.args };
      });
      if (!changed) return resultMeta(entry, false, 'unchanged');
      const worst = diagnostics.reduce<SessionContentPolicyDiagnostic | undefined>((current, item) => {
        if (!current) return item;
        const rank = { info: 0, warn: 1, error: 2 } as const;
        return rank[item.severity] >= rank[current.severity] ? item : current;
      }, undefined);
      const res = resultMeta(
        { ...entry, message: { ...message, content } },
        true,
        action,
        worst,
      );
      if (diagnostics.length > 0) res.diagnostics = diagnostics;
      return res;
    }
    if (message.role === 'toolResult') {
      const scrubbed = scrubToolResultMessage(message, expired);
      if (!scrubbed.changed) return resultMeta(entry, false, 'unchanged');
      const diagnostics = scrubbed.diagnostics;
      const worst = diagnostics.reduce<SessionContentPolicyDiagnostic | undefined>((current, item) => {
        if (!current) return item;
        const rank = { info: 0, warn: 1, error: 2 } as const;
        return rank[item.severity] >= rank[current.severity] ? item : current;
      }, scrubbed.diagnostic);
      const res = resultMeta({ ...entry, message: scrubbed.message }, true, scrubbed.action, worst);
      res.diagnostics = diagnostics.length > 0 ? diagnostics : (worst ? [worst] : undefined);
      return res;
    }
    return resultMeta(entry, false, 'unchanged');
  } catch (error) {
    const messageText = error instanceof Error ? error.message : String(error);
    return {
      value: entry,
      changed: false,
      action: 'error',
      severity: 'error',
      error: { code: 'serialize-error', message: messageText },
      errors: [{ code: 'serialize-error', message: messageText }],
    };
  }
}

export function redactSessionEntryForPersistence(entry: unknown, now = Date.now()): SessionContentPolicyResult {
  try {
    return redactSessionEntryForPersistenceInner(entry, now);
  } catch (error) {
    const messageText = error instanceof Error ? error.message : String(error);
    return {
      value: entry,
      changed: false,
      action: 'error',
      severity: 'error',
      error: { code: 'serialize-error', message: messageText },
      errors: [{ code: 'serialize-error', message: messageText }],
    };
  }
}

const OMITTED_WRITE_CONTENT = '[历史写入正文已省略；如需确认当前文件内容请重新 read]';
const OMITTED_EDIT_OLD = '[历史编辑原文已省略]';
const OMITTED_EDIT_NEW = '[历史编辑目标文本已省略]';
const OMITTED_TOOL_RESULT = '[历史工具结果已省略]';

function legacyMarkerText(text: string): boolean {
  return /"(?:redacted)"\s*:\s*"serialize-error"/.test(text) || /内容序列化失败/.test(text);
}

function repairWriteEditArgs(toolName: string, args: unknown): unknown {
  const record = isRecord(args) ? args : {};
  const path = typeof record.path === 'string' ? record.path : '';
  const redacted = record.redacted === true || record.redacted === 'serialize-error' || record.redacted === 'omitted';
  if (toolName === 'write') {
    const content = typeof record.content === 'string' ? record.content : null;
    if (!redacted && content !== null) return args;
    const needsRepair = content === null || redacted;
    if (!needsRepair && keysOnly(record, ['path', 'content'])) return args;
    return { path, content: content ?? OMITTED_WRITE_CONTENT };
  }
  if (toolName === 'edit') {
    const edits = Array.isArray(record.edits) ? record.edits : null;
    const validEdits = edits?.filter((edit): edit is Record<string, unknown> => isRecord(edit)) ?? [];
    const hasSchema = validEdits.length > 0 && validEdits.every((edit) =>
      typeof edit.oldText === 'string' && typeof edit.newText === 'string');
    if (!redacted && hasSchema) return args;
    if (hasSchema && redacted) {
      // 已引用化/旧标记：重建 schema 合法的最小占位（保留 path 与编辑数量语义）。
      return {
        path,
        edits: validEdits.map(() => ({ oldText: OMITTED_EDIT_OLD, newText: OMITTED_EDIT_NEW })),
      };
    }
    const count = Math.max(1, validEdits.length || (Array.isArray(record.edits) ? record.edits.length : 0) || 1);
    return {
      path,
      edits: Array.from({ length: count }, () => ({ oldText: OMITTED_EDIT_OLD, newText: OMITTED_EDIT_NEW })),
    };
  }
  return args;
}

function keysOnly(record: Record<string, unknown>, allowed: string[]): boolean {
  return Object.keys(record).every((key) => allowed.includes(key));
}

function repairToolResultText(message: Record<string, unknown>, toolName: string): Record<string, unknown> {
  if (message.role !== 'toolResult') return message;
  let working = message;
  const detailsScrub = scrubWriteEditDetails(message);
  if (detailsScrub.changed) working = { ...working, details: detailsScrub.details };
  const content = working.content;
  const texts: string[] = [];
  if (typeof content === 'string') texts.push(content);
  else if (Array.isArray(content)) {
    for (const part of content) {
      if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') texts.push(part.text);
    }
  }
  const combined = texts.join('\n');
  const isWriteEdit = toolName === 'write' || toolName === 'edit';
  const needsRepair = texts.some(legacyMarkerText) || isWriteEdit;
  if (!needsRepair) return working;
  if (isWriteEdit && combined && !texts.some(legacyMarkerText)) {
    // 正常 write/edit 结果（成功 ack / 错误摘要）保留原语义；details 已单独剥除。
    return working;
  }
  const failure = working.isError === true;
  const replacement = isWriteEdit
    ? (failure
      ? '{"ok":false,"error":"历史写入失败结果已省略，请重新执行确认","omitted":true}'
      : '{"ok":true,"omitted":true,"note":"历史写入结果已省略；文件当前状态请重新 read"}')
    : OMITTED_TOOL_RESULT;
  if (typeof content === 'string') return { ...working, content: replacement };
  if (Array.isArray(content)) {
    const replaced = content.map((part) => {
      if (isRecord(part) && part.type === 'text' && typeof part.text === 'string' && (legacyMarkerText(part.text) || isWriteEdit)) {
        return { ...part, text: replacement };
      }
      return part;
    });
    return { ...working, content: replaced.length ? replaced : [{ type: 'text', text: replacement }] };
  }
  return { ...working, content: [{ type: 'text', text: replacement }] };
}

/**
 * 发给 provider 前的历史规范化：
 *  - 被 redact 的 write/edit toolCall 重建为 Pi 工具 schema 可接受的最小占位（path + 明确省略说明）；
 *  - 旧 serialize-error marker 一律替换为中性可读占位（不泄漏 serialize-error 文本）；
 *  - 保证每个 toolCall 都有匹配的 toolResult，删除无主 toolResult；幂等。
 */
export function normalizeHistoryMessagesForProvider(messages: unknown[]): unknown[] {
  if (!Array.isArray(messages)) return messages;
  let changed = false;

  // Pass 1：修复 assistant toolCall arguments / toolResult 文本，并收集 toolCall id。
  const toolCallIds = new Set<string>();
  const toolResultsById = new Map<string, { message: Record<string, unknown>; index: number }>();
  const pass1 = messages.map((rawMessage, index) => {
    if (!isRecord(rawMessage)) return rawMessage;
    let localChanged = false;
    const failedAssistant = rawMessage.role === 'assistant' && (
      rawMessage.stopReason === 'error'
      || (typeof rawMessage.errorMessage === 'string' && rawMessage.errorMessage.trim().length > 0)
    );
    if (failedAssistant) {
      // 失败 assistant（含带部分正文的失败尝试）不是合法 provider turn：其 toolCall 不登记归属，
      // 后续 toolResult 会作为孤儿一并折叠，避免严格网关 400。
      return rawMessage;
    }
    if (rawMessage.role === 'assistant' && Array.isArray(rawMessage.content)) {
      const content = rawMessage.content.map((block) => {
        if (!isRecord(block) || block.type !== 'toolCall') return block;
        const toolName = String(block.name ?? '').trim();
        const id = typeof block.id === 'string' ? block.id : '';
        if (toolName === 'write' || toolName === 'edit' || toolName === 'bash') {
          const nextArgs = toolName === 'bash' && isRecord(block.arguments) && block.arguments.redacted === 'ttl-expired'
            ? { ...block.arguments, command: BASH_TTL_COMMAND_PLACEHOLDER, note: typeof block.arguments.note === 'string' && block.arguments.note ? block.arguments.note : BASH_TTL_COMMAND_NOTE }
            : repairWriteEditArgs(toolName, block.arguments);
          if (nextArgs !== block.arguments) {
            localChanged = true;
            return { ...block, arguments: nextArgs };
          }
        }
        if (id) toolCallIds.add(id);
        return block;
      });
      // 第二次遍历只为收集 id（即使上面的 map 替换了对象，id 未变）。
      for (const block of content) {
        if (isRecord(block) && block.type === 'toolCall' && typeof block.id === 'string') toolCallIds.add(block.id);
      }
      if (localChanged) changed = true;
      return localChanged ? { ...rawMessage, content } : rawMessage;
    }
    if (rawMessage.role === 'toolResult') {
      const toolCallId = typeof rawMessage.toolCallId === 'string' ? rawMessage.toolCallId : '';
      const toolName = typeof rawMessage.toolName === 'string' ? rawMessage.toolName.trim() : '';
      const repaired = repairToolResultText(rawMessage, toolName);
      if (repaired !== rawMessage) localChanged = true;
      if (toolCallId) toolResultsById.set(toolCallId, { message: repaired as Record<string, unknown>, index });
      if (localChanged) changed = true;
      return repaired;
    }
    return rawMessage;
  });

  // Pass 2：删除无主 toolResult；为缺失结果的 toolCall 合成有界占位结果。
  // 缺失结果时先把该 assistant 之后连续出现的现有 toolResult 原序输出，再追加缺失占位，避免顺序错位。
  const out: unknown[] = [];
  for (let i = 0; i < pass1.length; i += 1) {
    const message = pass1[i];
    if (isRecord(message) && message.role === 'toolResult') {
      const toolCallId = typeof message.toolCallId === 'string' ? message.toolCallId : '';
      if (toolCallId && !toolCallIds.has(toolCallId)) {
        changed = true;
        continue; // 孤儿 toolResult：provider 协议会拒绝
      }
      out.push(message);
      continue;
    }
    if (isRecord(message) && message.role === 'assistant') {
      const failedAssistant = message.stopReason === 'error'
        || (typeof message.errorMessage === 'string' && message.errorMessage.trim().length > 0);
      if (failedAssistant) {
        changed = true;
        continue;
      }
      const blocks = Array.isArray(message.content)
        ? message.content
        : typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : [];
      const hasUseful = blocks.some((block) => isRecord(block) && (
        (block.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0)
        || (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim().length > 0)
        || block.type === 'toolCall'
      ));
      if (!hasUseful) {
        // 空/失败的 assistant 历史不是合法 provider turn：折叠丢弃，避免严格网关 400。
        changed = true;
        continue;
      }
      out.push(message);
      if (Array.isArray(message.content)) {
        const contentBlocks: unknown[] = message.content;
        const toolCalls = contentBlocks.filter((block): block is Record<string, unknown> =>
          isRecord(block) && block.type === 'toolCall');
        const missing = toolCalls.filter((block) => typeof block.id === 'string' && block.id && !toolResultsById.has(block.id));
        if (missing.length > 0) {
          // 先原序输出紧跟在 assistant 后的现有 toolResult（跳过孤儿）。
          let j = i + 1;
          while (j < pass1.length) {
            const candidate = pass1[j];
            if (!isRecord(candidate) || candidate.role !== 'toolResult') break;
            const following = candidate;
            const followingId = typeof following.toolCallId === 'string' ? following.toolCallId : '';
            if (followingId && !toolCallIds.has(followingId)) {
              changed = true;
            } else {
              out.push(following);
            }
            j += 1;
          }
          if (j > i + 1) i = j - 1;
          changed = true;
          for (const block of missing) {
            const toolName = String(block.name ?? '');
            const isWriteEdit = toolName === 'write' || toolName === 'edit';
            out.push({
              role: 'toolResult',
              toolCallId: block.id,
              toolName,
              content: [{
                type: 'text',
                text: isWriteEdit
                  ? '{"ok":false,"omitted":true,"error":"历史工具结果缺失，请重新读取/执行确认"}'
                  : '{omitted:true,note:"历史工具结果缺失"}',
              }],
              isError: true,
              timestamp: Date.now(),
            });
          }
        }
      }
      continue;
    }
    out.push(message);
  }
  return changed ? out : messages;
}
