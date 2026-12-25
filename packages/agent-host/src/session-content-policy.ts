import { createHash } from 'node:crypto';

export const SESSION_CONTENT_TTL_DAYS = 30;
export const SESSION_TOOL_RESULT_MAX_BYTES = 256 * 1024;
export const SESSION_BASH_COMMAND_MAX_BYTES = 64 * 1024;
export const WRITE_REFERENCE_NOTE = '正文已引用化，需要时请重新 read 该文件';
export const SERIALIZE_ERROR_NOTE = '内容序列化失败，已省略原始正文';
export const BASH_TTL_COMMAND_PLACEHOLDER = '<命令正文已过 TTL，已省略>';
export const BASH_TTL_COMMAND_NOTE = '命令正文已过 TTL，需要时重新执行';
export const READ_TTL_NOTE = '内容已过 TTL，需要时重新读取';
export const BASH_TTL_OUTPUT_NOTE = '输出已过 TTL，需要时重新执行';
export const TRUNCATION_MARKER_RE = /\[truncated: totalBytes=(\d+), sha256=([0-9a-f]{64})\]$/;

const TTL_MS = SESSION_CONTENT_TTL_DAYS * 24 * 60 * 60 * 1000;
const LEGACY_APPROVAL_TYPES = new Set(['approval_required', 'approval_resolved']);

/**
 * Pi 原生 write/edit 工具的 toolResult 是纯文本确认（不含文件正文），例如：
 *  - write（Pi <=0.84）：`Successfully wrote 123 bytes to C:/ws/a.txt`
 *  - write（Pi 1.11）：`Successfully wrote to C:/ws/a.txt`
 *  - edit：`Successfully replaced 2 block(s) in C:/ws/a.txt.`
 * 它们不是 JSON；如果按「旧格式解析失败」处理，会把每条正常结果都改写成
 * serialize-error 占位并刷告警/错误记录（item 332 的日志风暴根因）。
 * 只放行这些明确的成功确认形态（单行、无正文），其余不可解析文本仍按旧语义替换。
 */
const PI_WRITE_ACK_RE = /^Successfully wrote(?: \d+ bytes)? to [^\r\n]+$/;
const PI_EDIT_ACK_RE = /^Successfully replaced \d+ block\(s\) in [^\r\n]+\.?$/;

function isSafeWriteEditAcknowledgement(text: string): boolean {
  return PI_WRITE_ACK_RE.test(text) || PI_EDIT_ACK_RE.test(text);
}

export interface SessionContentPolicyError {
  code: 'serialize-error';
  message: string;
}

export interface SessionContentPolicyResult {
  value: unknown;
  changed: boolean;
  remove?: true;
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
  // marker 附在最后一个 text part 末尾；若 budget=0 且 target 已有 part，不再超出：确保总字节 <= max。
  const actualTotal = next.reduce<number>((sum, part) => sum + (isRecord(part) && part.type === 'text' && typeof part.text === 'string' ? utf8Bytes(part.text) : 0), 0);
  if (actualTotal > SESSION_TOOL_RESULT_MAX_BYTES && targetIndex >= 0) {
    const overflow = actualTotal - SESSION_TOOL_RESULT_MAX_BYTES;
    const current = String((next[targetIndex] as { text?: string }).text ?? '');
    next[targetIndex] = { ...(next[targetIndex] as object), text: truncateUtf8Prefix(current, Math.max(0, utf8Bytes(current) - overflow)) };
  }
  return { content: next, changed: true };
}

function serializeErrorArgs(args: Record<string, unknown>, message: string): { args: Record<string, unknown>; changed: true; error: SessionContentPolicyError } {
  return {
    changed: true,
    error: { code: 'serialize-error', message },
    args: {
      path: typeof args.path === 'string' ? args.path : '',
      redacted: 'serialize-error',
      note: SERIALIZE_ERROR_NOTE,
    },
  };
}

function scrubWriteArgs(args: Record<string, unknown>): { args: Record<string, unknown>; changed: boolean; error?: SessionContentPolicyError } {
  if (!Object.prototype.hasOwnProperty.call(args, 'content')) return { args, changed: false };
  if (typeof args.content !== 'string') return serializeErrorArgs(args, 'write.content 不是字符串');
  try {
    const content = args.content;
    return {
      changed: true,
      args: {
        path: typeof args.path === 'string' ? args.path : '',
        sha256: sha256Hex(content),
        bytes: utf8Bytes(content),
        lineCount: lineCount(content),
        redacted: true,
        note: WRITE_REFERENCE_NOTE,
      },
    };
  } catch (error) {
    return serializeErrorArgs(args, error instanceof Error ? error.message : String(error));
  }
}

function scrubEditArgs(args: Record<string, unknown>): { args: Record<string, unknown>; changed: boolean; error?: SessionContentPolicyError } {
  if (!Object.prototype.hasOwnProperty.call(args, 'edits')) return { args, changed: false };
  if (!Array.isArray(args.edits)) return serializeErrorArgs(args, 'edit.edits 不是数组');
  if (args.edits.length === 0) return { args, changed: false };
  const alreadyReference = args.edits.every((edit) =>
    isRecord(edit) && typeof edit.oldTextSha256 === 'string' && typeof edit.newTextSha256 === 'string'
      && !Object.prototype.hasOwnProperty.call(edit, 'oldText') && !Object.prototype.hasOwnProperty.call(edit, 'newText'));
  if (alreadyReference) return { args, changed: false };
  const valid = args.edits.every((edit) =>
    isRecord(edit) && typeof edit.oldText === 'string' && typeof edit.newText === 'string');
  if (!valid) return serializeErrorArgs(args, 'edit.edits 形状无法识别');
  try {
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
  } catch (error) {
    return serializeErrorArgs(args, error instanceof Error ? error.message : String(error));
  }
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

function scrubToolResultMessage(message: Record<string, unknown>, expired: boolean): { message: Record<string, unknown>; changed: boolean; errors?: SessionContentPolicyError[] } {
  const toolName = typeof message.toolName === 'string' ? message.toolName.trim() : '';
  if (toolName === 'write' || toolName === 'edit') {
    const markerText = JSON.stringify({ redacted: 'serialize-error', note: SERIALIZE_ERROR_NOTE });
    const errors: SessionContentPolicyError[] = [];
    if (!Array.isArray(message.content)) {
      if (!Object.prototype.hasOwnProperty.call(message, 'content')) return { message, changed: false };
      errors.push({ code: 'serialize-error', message: 'write/edit toolResult content 不是数组' });
      return { message: { ...message, content: [{ type: 'text', text: markerText }] }, changed: true, errors };
    }
    let changed = false;
    const allowedKeys = new Set(['ok', 'path', 'bytes', 'backupPath']);
    const content = message.content.map((part) => {
      if (!isRecord(part) || part.type !== 'text' || typeof part.text !== 'string') {
        changed = true;
        errors.push({ code: 'serialize-error', message: 'write/edit toolResult 包含非文本内容' });
        return { type: 'text', text: markerText };
      }
      let parsed: unknown;
      try { parsed = JSON.parse(part.text); } catch {
        if (isSafeWriteEditAcknowledgement(part.text)) return part;
        changed = true;
        errors.push({ code: 'serialize-error', message: 'write/edit toolResult 不是合法 JSON' });
        return { ...part, text: markerText };
      }
      if (!isRecord(parsed)) {
        changed = true;
        errors.push({ code: 'serialize-error', message: 'write/edit toolResult 不是对象' });
        return { ...part, text: markerText };
      }
      const keys = Object.keys(parsed);
      const onlyAllowed = keys.every((key) => allowedKeys.has(key));
      const alreadySerializeError = parsed.redacted === 'serialize-error' && keys.every((key) => key === 'redacted' || key === 'note');
      if (alreadySerializeError) return part;
      if (parsed.redacted === 'serialize-error') {
        changed = true;
        errors.push({ code: 'serialize-error', message: 'write/edit toolResult serialize-error 形状非法' });
        return { ...part, text: markerText };
      }
      if (onlyAllowed) return part; // 已是元数据形状：不再改写，保证幂等
      const meta: Record<string, unknown> = {};
      for (const key of ['ok', 'path', 'bytes', 'backupPath']) {
        if (parsed[key] !== undefined) meta[key] = parsed[key];
      }
      changed = true;
      return { ...part, text: JSON.stringify(meta) };
    });
    if (!changed) return { message, changed: false };
    return { message: { ...message, content }, changed: true, ...(errors.length ? { errors } : {}) };
  }
  if (toolName !== 'read' && toolName !== 'bash') return { message, changed: false };
  const content = typeof message.content === 'string'
    ? [{ type: 'text', text: message.content }]
    : Array.isArray(message.content) ? message.content : null;
  if (!content) return { message, changed: false };
  const normalized = normalizeToolResultContent(content, expired, toolName);
  if (!normalized.changed) return { message, changed: false };
  return {
    message: {
      ...message,
      ...(typeof message.content === 'string'
        ? { content: (normalized.content[0] as { text?: string }).text ?? message.content }
        : { content: normalized.content }),
    },
    changed: true,
  };
}

export function redactSessionEntryForPersistence(entry: unknown, now = Date.now()): SessionContentPolicyResult {
  if (!isRecord(entry)) return { value: entry, changed: false };
  if (entry.type === 'custom' && LEGACY_APPROVAL_TYPES.has(String(entry.customType ?? ''))) {
    return { value: null, changed: true, remove: true };
  }
  if (entry.type !== 'message' || !isRecord(entry.message)) return { value: entry, changed: false };
  const message = entry.message;
  const expired = isExpired(entry, now);
  if (message.role === 'assistant' && Array.isArray(message.content)) {
    let changed = false;
    const errors: SessionContentPolicyError[] = [];
    const content = message.content.map((block) => {
      if (!isRecord(block) || block.type !== 'toolCall') return block;
      const toolName = String(block.name ?? '').trim();
      if (!isRecord(block.arguments)) {
        if (toolName === 'write' || toolName === 'edit') {
          changed = true;
          errors.push({ code: 'serialize-error', message: `${toolName} arguments 不是对象` });
          return { ...block, arguments: { redacted: 'serialize-error', note: SERIALIZE_ERROR_NOTE } };
        }
        return block;
      }
      let result: { args: Record<string, unknown>; changed: boolean; error?: SessionContentPolicyError } | null = null;
      if (toolName === 'write') result = scrubWriteArgs(block.arguments);
      else if (toolName === 'edit') result = scrubEditArgs(block.arguments);
      else if (toolName === 'bash') result = scrubBashArgs(block.arguments, expired);
      if (!result || !result.changed) return block;
      changed = true;
      if (result.error) errors.push(result.error);
      return { ...block, arguments: result.args };
    });
    if (!changed) return { value: entry, changed: false };
    return {
      value: { ...entry, message: { ...message, content } },
      changed: true,
      ...(errors.length ? { error: errors[errors.length - 1], errors } : {}),
    };
  }
  if (message.role === 'toolResult') {
    const scrubbed = scrubToolResultMessage(message, expired);
    if (!scrubbed.changed) return { value: entry, changed: false };
    const errors = scrubbed.errors ?? [];
    return {
      value: { ...entry, message: scrubbed.message },
      changed: true,
      ...(errors.length ? { error: errors[errors.length - 1], errors } : {}),
    };
  }
  return { value: entry, changed: false };
}

export function normalizeHistoryMessagesForProvider(messages: unknown[]): unknown[] {
  let changed = false;
  const next = messages.map((message) => {
    if (!isRecord(message)) return message;
    if (message.role === 'assistant' && Array.isArray(message.content)) {
      let localChanged = false;
      const content = message.content.map((block) => {
        if (!isRecord(block) || block.type !== 'toolCall' || !isRecord(block.arguments)) return block;
        const toolName = String(block.name ?? '').trim();
        const args = block.arguments;
        if (toolName === 'write' || toolName === 'edit') {
          if (args.redacted === 'serialize-error') {
            if (typeof args.note === 'string' && args.note.length > 0) return block;
            localChanged = true;
            return { ...block, arguments: { ...args, note: SERIALIZE_ERROR_NOTE } };
          }
          if (args.redacted !== true) return block;
          if (typeof args.note === 'string' && args.note.length > 0) return block;
          localChanged = true;
          return { ...block, arguments: { ...args, note: WRITE_REFERENCE_NOTE } };
        }
        if (toolName === 'bash' && args.redacted === 'ttl-expired') {
          const command = args.command === BASH_TTL_COMMAND_PLACEHOLDER ? args.command : BASH_TTL_COMMAND_PLACEHOLDER;
          const note = typeof args.note === 'string' && args.note.length > 0 ? args.note : BASH_TTL_COMMAND_NOTE;
          if (args.command === command && args.note === note) return block;
          localChanged = true;
          return {
            ...block,
            arguments: {
              ...args,
              command,
              note,
            },
          };
        }
        return block;
      });
      if (!localChanged) return message;
      changed = true;
      return { ...message, content };
    }
    return message;
  });
  return changed ? next : messages;
}
