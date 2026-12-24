/**
 * 知识正文剥离的纯函数集合（无 IO，主进程 sweep 与 Pi 运行时持久化共用）。
 *
 * 磁盘上的工具名不止一种写法：连接器注册的是 `knowledge.search`，而 Pi 运行时把
 * 工具名当 function name 下发（点号非法），回写会话时记的是 `knowledge_search`。
 */
import { appendFileSync, closeSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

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

/** 逐行处理一个 JSONL 文本；不可解析的行原样保留（崩溃残留不能把整份会话弄丢）。 */
export function scrubKnowledgeSessionText(raw: string): { text: string; changed: boolean } {
  let changed = false;
  const lines = raw.split('\n');
  const next = lines.map((line) => {
    if (!line.trim()) return line;
    let entry: unknown;
    try { entry = JSON.parse(line); } catch { return line; }
    if (!scrubKnowledgeEntry(entry)) return line;
    changed = true;
    return JSON.stringify(entry);
  });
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

function serializeEntryForDisk(entry: unknown): string {
  return `${JSON.stringify(redactKnowledgeEntryForSerialization(entry).value)}\n`;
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
export function wrapSessionManagerPersistence<T extends { appendMessage(message: unknown): unknown }>(sessionManager: T): T {
  if (wrappedManagers.has(sessionManager as object)) return sessionManager;
  wrappedManagers.add(sessionManager as object);
  const manager = sessionManager as unknown as WrappableSessionManager;
  manager._persist = function persistRedacted(this: WrappableSessionManager, entry: unknown): void {
    if (!this.persist || !this.sessionFile) return;
    if (!this.flushed) {
      if (this._hasConversation && !this._hasConversation()) return;
      // Pi 1.8+ 不再在打开会话时创建会话目录（延后到首次真正写文件）。
      // 本函数覆盖了 SessionManager._persist，因此必须自己补齐目录创建。
      mkdirSync(dirname(this.sessionFile), { recursive: true });
      const fd = openSync(this.sessionFile, 'wx');
      try {
        for (const item of this.fileEntries ?? []) writeFileSync(fd, serializeEntryForDisk(item));
      } finally {
        closeSync(fd);
      }
      this.flushed = true;
    } else {
      appendFileSync(this.sessionFile, serializeEntryForDisk(entry));
    }
  };
  manager._rewriteFile = function rewriteRedacted(this: WrappableSessionManager): void {
    if (!this.persist || !this.sessionFile) return;
    // 同 _persist：Pi 1.8+ 用文件写入触发目录创建，这里覆盖了原实现，需要显式建目录。
    mkdirSync(dirname(this.sessionFile), { recursive: true });
    const fd = openSync(this.sessionFile, 'w');
    try {
      for (const item of this.fileEntries ?? []) writeFileSync(fd, serializeEntryForDisk(item));
    } finally {
      closeSync(fd);
    }
  };
  const originalGetBranch = manager.getBranch;
  if (typeof originalGetBranch === 'function') {
    manager.getBranch = function getBranchRedacted(this: WrappableSessionManager, fromId?: string): unknown[] {
      return originalGetBranch.call(manager, fromId).map((entry) => redactKnowledgeEntryForSerialization(entry).value);
    };
  }
  return sessionManager;
}
