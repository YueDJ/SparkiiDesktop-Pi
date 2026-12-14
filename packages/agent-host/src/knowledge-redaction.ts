/**
 * 知识正文剥离的纯函数集合（无 IO，主进程 sweep 与 Pi 运行时持久化共用）。
 *
 * 磁盘上的工具名不止一种写法：连接器注册的是 `knowledge.search`，而 Pi 运行时把
 * 工具名当 function name 下发（点号非法），回写会话时记的是 `knowledge_search`。
 */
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

function scrubToolResult(message: Record<string, unknown>): boolean {
  if (!isKnowledgeSearchTool(message.toolName)) return false;
  if (!Array.isArray(message.content)) return false;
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

const wrappedManagers = new WeakSet<object>();

/**
 * 给 pi SessionManager 加持久化前剥离：`appendMessage` 写盘前把知识检索正文换掉。
 * 幂等（同一个 manager 只包一次）；返回原 manager 方便链式使用。
 */
export function wrapSessionManagerPersistence<T extends { appendMessage(message: unknown): unknown }>(sessionManager: T): T {
  if (wrappedManagers.has(sessionManager as object)) return sessionManager;
  wrappedManagers.add(sessionManager as object);
  const original = sessionManager.appendMessage.bind(sessionManager);
  sessionManager.appendMessage = (message: unknown) => {
    const { value } = redactKnowledgeMessageForPersistence(message);
    return original(value);
  };
  return sessionManager;
}
