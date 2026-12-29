/**
 * 知识正文剥离的纯函数集合（无 IO，主进程 sweep 与 Pi 运行时持久化共用）。
 *
 * 磁盘上的工具名不止一种写法：连接器注册的是 `knowledge.search`，而 Pi 运行时把
 * 工具名当 function name 下发（点号非法），回写会话时记的是 `knowledge_search`。
 */
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  SERIALIZE_ERROR_NOTE,
  redactSessionEntryForPersistence,
  type SessionContentPolicyDiagnostic,
  type SessionContentPolicyError,
  type SessionContentPolicyResult,
} from './session-content-policy.js';

const KNOWLEDGE_TURN = 'knowledge_turn';
const KNOWLEDGE_TOOL = 'knowledge.search';
const KNOWLEDGE_TOOL_NAMES = new Set([KNOWLEDGE_TOOL, KNOWLEDGE_TOOL.replace('.', '_')]);

function isKnowledgeSearchTool(name: unknown): boolean {
  return typeof name === 'string' && KNOWLEDGE_TOOL_NAMES.has(name.trim());
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 从工具结果的 JSON 里取命中数；取不到就视为不是知识检索结果。 */
function hitsOf(value: unknown, depth = 0): { hits: number; documents: unknown[] } | null {
  if (depth > 6 || !isRecord(value)) return null;
  const chunks = value.chunks;
  if (Array.isArray(chunks)) {
    return {
      hits: chunks.length,
      documents: Array.isArray(value.documents) ? value.documents : [],
    };
  }
  for (const key of ['data', 'result', 'content']) {
    const nested = hitsOf(value[key], depth + 1);
    if (nested) return nested;
  }
  return null;
}

function metadataDocuments(documents: unknown[]): Array<Record<string, unknown>> {
  return documents.flatMap((item) => {
    if (!isRecord(item)) return [];
    const documentId = typeof item.documentId === 'string' ? item.documentId : '';
    const documentName = typeof item.documentName === 'string' ? item.documentName : '';
    const datasetId = typeof item.datasetId === 'string' ? item.datasetId : '';
    if (!documentId && !documentName) return [];
    return [{
      documentId,
      documentName,
      datasetId,
      ...(item.backend === 'sparkiirag' || item.backend === 'sparkiionto' ? { backend: item.backend } : {}),
    }];
  });
}

function stripCitation(citation: unknown): { value: unknown; changed: boolean } {
  if (!isRecord(citation) || !Object.prototype.hasOwnProperty.call(citation, 'snippet')) {
    return { value: citation, changed: false };
  }
  const { snippet: _snippet, ...rest } = citation;
  return { value: rest, changed: true };
}

const DOCUMENT_READ_TOOL_NAMES = new Set(['document.read', 'document_read']);
export const DOCUMENT_IMAGE_REDACTED_PLACEHOLDER =
  '[document.read 页图已从历史记录剥离（不保存图片）；需要时请重新调用 document.read 读取对应页]';

function isDocumentReadTool(name: unknown): boolean {
  return typeof name === 'string' && DOCUMENT_READ_TOOL_NAMES.has(name.trim());
}

function stripImagesInJson(value: unknown, depth = 0): { value: unknown; changed: boolean } {
  if (depth > 6) return { value, changed: false };
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const res = stripImagesInJson(item, depth + 1);
      if (res.changed) changed = true;
      return res.value;
    });
    return changed ? { value: next, changed: true } : { value, changed: false };
  }
  if (!isRecord(value)) return { value, changed: false };
  let changed = false;
  const clone: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'images' && Array.isArray(entry)) {
      let localChanged = false;
      const nextImages = entry.map((item) => {
        if (!isRecord(item)) return item;
        if ('data' in item) {
          localChanged = true;
          const { data: _data, ...rest } = item;
          return rest;
        }
        return item;
      });
      if (localChanged) changed = true;
      clone[key] = nextImages;
      continue;
    }
    const nested = stripImagesInJson(entry, depth + 1);
    if (nested.changed) changed = true;
    clone[key] = nested.value;
  }
  return changed ? { value: clone, changed: true } : { value, changed: false };
}

function scrubDocumentToolResultText(text: string): { text: string; changed: boolean } {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return { text, changed: false }; }
  const stripped = stripImagesInJson(parsed);
  if (!stripped.changed) return { text, changed: false };
  return { text: JSON.stringify({ ...(stripped.value as Record<string, unknown>), redacted: true, note: '页图不落历史，需要时重新读取' }), changed: true };
}

function scrubDocumentToolResult(message: Record<string, unknown>, content: unknown[]): unknown[] {
  let changed = false;
  let hadImage = false;
  const next: unknown[] = [];
  for (const part of content) {
    if (isRecord(part) && part.type === 'image') {
      changed = true;
      hadImage = true;
      continue;
    }
    if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') {
      const scrubbed = scrubDocumentToolResultText(part.text);
      if (scrubbed.changed) {
        changed = true;
        next.push({ ...part, text: scrubbed.text });
        continue;
      }
    }
    next.push(part);
  }
  if (!changed) return content;
  if (hadImage) {
    next.push({ type: 'text', text: DOCUMENT_IMAGE_REDACTED_PLACEHOLDER });
  }
  return next;
}

function scrubToolResult(message: Record<string, unknown>): boolean {
  if (!Array.isArray(message.content)) return false;
  const isKnowledge = isKnowledgeSearchTool(message.toolName);
  const isDocument = isDocumentReadTool(message.toolName);
  if (!isKnowledge && !isDocument) return false;
  if (isDocument) {
    const next = scrubDocumentToolResult(message, message.content);
    if (next === message.content) return false;
    message.content = next;
    return true;
  }
  let changed = false;
  const content = message.content.map((part) => {
    if (!isRecord(part) || part.type !== 'text' || typeof part.text !== 'string') return part;
    let parsed: unknown;
    try { parsed = JSON.parse(part.text); } catch { return part; }
    const found = hitsOf(parsed);
    if (!found) return part;
    changed = true;
    return {
      type: 'text',
      // 落盘只留命中数 + 文档元数据；正文需在线重取。
      text: JSON.stringify({
        redacted: true,
        hits: found.hits,
        documents: metadataDocuments(found.documents),
        note: '正文需在线重取',
      }),
    };
  });
  if (!changed) return false;
  message.content = content;
  return true;
}

/** 就地剥一条 entry；返回是否有改动。 */
export function scrubKnowledgeEntry(entry: unknown): boolean {
  if (!isRecord(entry)) return false;
  if (entry.type === 'custom' && entry.customType === KNOWLEDGE_TURN && isRecord(entry.data)) {
    const citations = entry.data.citations;
    if (!Array.isArray(citations)) return false;
    let changed = false;
    const next = citations.map((citation) => {
      const result = stripCitation(citation);
      if (result.changed) changed = true;
      return result.value;
    });
    if (!changed) return false;
    entry.data.citations = next;
    return true;
  }
  if (entry.type === 'message' && isRecord(entry.message)) {
    return scrubToolResult(entry.message);
  }
  return false;
}

/** 逐行处理一个 JSONL 文本；知识/内容策略 + 旧审批移除；不可解析行原样保留。 */
export function scrubKnowledgeSessionText(
  raw: string,
  now = Date.now(),
  onPolicyError?: (error: SessionContentPolicyError) => void,
  onDiagnostic?: (diagnostic: SessionContentPolicyDiagnostic) => void,
): { text: string; changed: boolean } {
  let changed = false;
  const next: string[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) { next.push(line); continue; }
    let entry: unknown;
    try { entry = JSON.parse(line); } catch { next.push(line); continue; }
    const knowledgeChanged = scrubKnowledgeEntry(entry);
    const policy = redactSessionEntryForPersistence(entry, now);
    for (const error of policy.errors ?? (policy.error ? [policy.error] : [])) onPolicyError?.(error);
    for (const diagnostic of policy.diagnostics ?? (policy.diagnostic ? [policy.diagnostic] : [])) {
      if (diagnostic.severity !== 'error') onDiagnostic?.(diagnostic);
    }
    if (policy.remove) { changed = true; continue; }
    if (knowledgeChanged || policy.changed) {
      changed = true;
      try {
        next.push(JSON.stringify(policy.value));
      } catch (error) {
        onPolicyError?.({ code: 'serialize-error', message: error instanceof Error ? error.message : String(error) });
        next.push(JSON.stringify({ type: 'custom', customType: 'serialize_error', data: { redacted: 'serialize-error', note: SERIALIZE_ERROR_NOTE } }));
      }
      continue;
    }
    next.push(line);
  }
  return { text: next.join('\n'), changed };
}

/**
 * 写盘前剥离：返回一份剥离了知识正文的消息副本，**不改原对象**。
 * 原消息仍留在本轮内存上下文里供模型回答；写入会话 JSONL 的只有元数据。
 */
export function redactKnowledgeMessageForPersistence(message: unknown): { value: unknown; changed: boolean } {
  if (!isRecord(message) || message.role !== 'toolResult') return { value: message, changed: false };
  const clone: Record<string, unknown> = { ...message };
  if (Array.isArray(message.content)) clone.content = [...message.content];
  const changed = scrubToolResult(clone);
  return changed ? { value: clone, changed: true } : { value: message, changed: false };
}

/** 磁盘/摘要序列化用的 entry 副本：不修改内存 entry，只剥知识正文/引用片段。 */
export function redactKnowledgeEntryForSerialization(entry: unknown): { value: unknown; changed: boolean } {
  if (!isRecord(entry)) return { value: entry, changed: false };
  if (entry.type === 'custom' && entry.customType === KNOWLEDGE_TURN && isRecord(entry.data)) {
    const citations = entry.data.citations;
    if (!Array.isArray(citations)) return { value: entry, changed: false };
    let changed = false;
    const next = citations.map((citation) => {
      const result = stripCitation(citation);
      if (result.changed) changed = true;
      return result.value;
    });
    if (!changed) return { value: entry, changed: false };
    return { value: { ...entry, data: { ...entry.data, citations: next } }, changed: true };
  }
  if (entry.type === 'message' && isRecord(entry.message)) {
    const result = redactKnowledgeMessageForPersistence(entry.message);
    if (!result.changed) return { value: entry, changed: false };
    return { value: { ...entry, message: result.value }, changed: true };
  }
  return { value: entry, changed: false };
}

function applyPersistencePolicies(entry: unknown, now: number): SessionContentPolicyResult {
  try {
    const knowledge = redactKnowledgeEntryForSerialization(entry);
    const policy = redactSessionEntryForPersistence(knowledge.value, now);
    if (policy.changed) return policy;
    if (knowledge.changed) {
      return {
        value: knowledge.value,
        changed: true,
        action: 'redacted',
        severity: 'info',
        diagnostic: { code: 'knowledge-body-redacted', severity: 'info', message: '知识检索正文/图片本地已剥离' },
      };
    }
    return { value: knowledge.value, changed: false, action: 'unchanged' };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      value: entry,
      changed: false,
      action: 'error',
      severity: 'error',
      error: { code: 'serialize-error', message },
      errors: [{ code: 'serialize-error', message }],
    };
  }
}

function serializeEntryForDisk(
  entry: unknown,
  now: number,
  onError?: (error: SessionContentPolicyError) => void,
  reportError?: (error: SessionContentPolicyError) => void,
  onDiagnostic?: (diagnostic: SessionContentPolicyDiagnostic) => void,
): string | null {
  const result = applyPersistencePolicies(entry, now);
  const emit = reportError ?? onError;
  for (const error of result.errors ?? (result.error ? [result.error] : [])) emit?.(error);
  for (const diagnostic of result.diagnostics ?? (result.diagnostic ? [result.diagnostic] : [])) {
    if (diagnostic.severity !== 'error') onDiagnostic?.(diagnostic);
  }
  if (result.remove) return null;
  try {
    return `${JSON.stringify(result.value)}\n`;
  } catch (error) {
    emit?.({ code: 'serialize-error', message: error instanceof Error ? error.message : String(error) });
    return `${JSON.stringify({ type: 'custom', customType: 'serialize_error', data: { redacted: 'serialize-error', note: SERIALIZE_ERROR_NOTE } })}\n`;
  }
}

interface WrappableSessionManager {
  persist?: boolean;
  sessionFile?: string;
  flushed?: boolean;
  fileEntries?: unknown[];
  _hasConversation?: () => boolean;
  _persist?: (entry: unknown) => void;
  _rewriteFile?: () => void;
  getBranch?: (fromId?: string) => unknown[];
  [key: string]: unknown;
}

const wrappedManagers = new WeakSet<object>();

/**
 * 给 pi SessionManager 加磁盘序列化层剥离：
 *  - 内存 `fileEntries`/`byId` 保留完整消息，`buildSessionProjection()` 在本轮请求里
 *    仍把 chunks 正文交给模型；
 *  - 只有真正写 JSONL（`_persist` / `_rewriteFile`）时克隆并剥掉正文与 citation snippet；
 *  - `getBranch()` 同步返回剥离后的 entry 副本，保护 compaction / branch summary 的摘要输入，
 *    同时避免会话快照把正文带到 renderer。
 * 幂等（同一个 manager 只包一次）。
 */
export function wrapSessionManagerPersistence<T extends { appendMessage(message: unknown): unknown }>(
  sessionManager: T,
  options: {
    now?: () => number;
    onError?: (error: SessionContentPolicyError) => void;
    onDiagnostic?: (diagnostic: SessionContentPolicyDiagnostic) => void;
  } = {},
): T {
  if (wrappedManagers.has(sessionManager as object)) return sessionManager;
  wrappedManagers.add(sessionManager as object);
  const manager = sessionManager as unknown as WrappableSessionManager;
  const currentNow = (): number => options.now?.() ?? Date.now();
  // 稳定 dedupe key：同一 entry/同一问题在 _persist/_rewriteFile/getBranch 反复重放时只报一次。
  const reportedKeys = new Set<string>();
  const reportedDiagnostics = new Set<string>();
  const entryKey = (entry: unknown): string => {
    if (isRecord(entry) && typeof entry.id === 'string' && entry.id) return `id:${entry.id}`;
    try { return `hash:${createHash('sha256').update(JSON.stringify(entry ?? null)).digest('hex').slice(0, 24)}`; } catch { return 'hash:unserializable'; }
  };
  const stableErrorKey = (entry: unknown, error: SessionContentPolicyError): string =>
    `${entryKey(entry)}|${error.code}|${error.message}`;
  const reportOnce = (entry: unknown, error: SessionContentPolicyError): void => {
    const key = stableErrorKey(entry, error);
    if (reportedKeys.has(key)) return;
    reportedKeys.add(key);
    options.onError?.(error);
  };
  const reportResult = (entry: unknown, result: SessionContentPolicyResult): void => {
    for (const error of result.errors ?? (result.error ? [result.error] : [])) reportOnce(entry, error);
    for (const diagnostic of result.diagnostics ?? (result.diagnostic ? [result.diagnostic] : [])) {
      if (diagnostic.severity === 'error') continue;
      const key = `${entryKey(entry)}|${diagnostic.code}|${diagnostic.severity}`;
      if (reportedDiagnostics.has(key)) continue;
      reportedDiagnostics.add(key);
      options.onDiagnostic?.(diagnostic);
    }
  };
  manager._persist = function persistRedacted(this: WrappableSessionManager, entry: unknown): void {
    if (!this.persist || !this.sessionFile) return;
    const now = currentNow();
    if (!this.flushed) {
      if (this._hasConversation && !this._hasConversation()) return;
      // Pi 1.8+ 不再在打开会话时创建会话目录（延后到首次真正写文件）。
      // 本函数覆盖了 SessionManager._persist，因此必须自己补齐目录创建。
      mkdirSync(dirname(this.sessionFile), { recursive: true });
      const fd = openSync(this.sessionFile, 'wx');
      try {
        for (const item of this.fileEntries ?? []) {
          const result = applyPersistencePolicies(item, now);
          reportResult(item, result);
          if (result.remove) continue;
          try { writeFileSync(fd, `${JSON.stringify(result.value)}\n`); }
          catch (error) { reportOnce(item, { code: 'serialize-error', message: error instanceof Error ? error.message : String(error) }); writeFileSync(fd, `${JSON.stringify({ type: 'custom', customType: 'serialize_error', data: { redacted: 'serialize-error', note: SERIALIZE_ERROR_NOTE } })}\n`); }
        }
      } finally {
        closeSync(fd);
      }
      this.flushed = true;
    } else {
      const result = applyPersistencePolicies(entry, now);
      reportResult(entry, result);
      if (!result.remove) {
        try { appendFileSync(this.sessionFile, `${JSON.stringify(result.value)}\n`); }
        catch (error) { reportOnce(entry, { code: 'serialize-error', message: error instanceof Error ? error.message : String(error) }); appendFileSync(this.sessionFile, `${JSON.stringify({ type: 'custom', customType: 'serialize_error', data: { redacted: 'serialize-error', note: SERIALIZE_ERROR_NOTE } })}\n`); }
      }
    }
  };
  manager._rewriteFile = function rewriteRedacted(this: WrappableSessionManager): void {
    if (!this.persist || !this.sessionFile) return;
    const now = currentNow();
    // 同 _persist：Pi 1.8+ 用文件写入触发目录创建，这里覆盖了原实现，需要显式建目录。
    mkdirSync(dirname(this.sessionFile), { recursive: true });
    const fd = openSync(this.sessionFile, 'w');
    try {
      for (const item of this.fileEntries ?? []) {
        const result = applyPersistencePolicies(item, now);
        reportResult(item, result);
        if (result.remove) continue;
        try { writeFileSync(fd, `${JSON.stringify(result.value)}\n`); }
        catch (error) { reportOnce(item, { code: 'serialize-error', message: error instanceof Error ? error.message : String(error) }); writeFileSync(fd, `${JSON.stringify({ type: 'custom', customType: 'serialize_error', data: { redacted: 'serialize-error', note: SERIALIZE_ERROR_NOTE } })}\n`); }
      }
    } finally {
      closeSync(fd);
    }
  };
  const originalGetBranch = manager.getBranch;
  if (typeof originalGetBranch === 'function') {
    manager.getBranch = function getBranchRedacted(this: WrappableSessionManager, fromId?: string): unknown[] {
      const now = currentNow();
      const out: unknown[] = [];
      for (const entry of originalGetBranch.call(manager, fromId)) {
        const result = applyPersistencePolicies(entry, now);
        reportResult(entry, result);
        if (result.remove) continue;
        out.push(result.value);
      }
      return out;
    };
  }
  return sessionManager;
}
