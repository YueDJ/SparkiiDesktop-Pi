function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const TOOL_IMAGE_PLACEHOLDER = '[页图已省略，仅本轮模型可见；需要时重新调用 document.read]';

function stripImageBlock(): Record<string, unknown> {
  return { type: 'text', text: TOOL_IMAGE_PLACEHOLDER };
}

function stripImagesArray(items: unknown[]): unknown[] {
  return items.map((item) => {
    if (!isRecord(item)) return item;
    if (typeof item.data === 'string') {
      const { data: _data, ...meta } = item;
      return meta;
    }
    return sanitizeValue(item, true);
  });
}

/**
 * Clone a chat event for renderer forwarding while removing page-image base64
 * payloads from toolResults/events. The model still receives the original
 * in-memory message this turn; renderer events and UI never hold image data.
 * Non-tool user attachment image blocks are left untouched.
 */
export function redactChatEventForRenderer<T>(event: T): T {
  return sanitizeValue(event, false) as T;
}

function isToolResultMessage(rec: Record<string, unknown>): boolean {
  if (rec.role === 'toolResult') return true;
  const toolName = rec.toolName;
  return toolName === 'document_read' || toolName === 'document.read';
}

function sanitizeValue(value: unknown, inToolResult: boolean): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (inToolResult && isRecord(item) && item.type === 'image' && typeof item.data === 'string') {
        return stripImageBlock();
      }
      return sanitizeValue(item, inToolResult);
    });
  }
  if (!isRecord(value)) return value;
  const childToolResult = inToolResult || isToolResultMessage(value);
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'images' && Array.isArray(entry)) {
      out[key] = stripImagesArray(entry);
      continue;
    }
    if (key === 'content' || key === 'message' || key === 'data' || key === 'details') {
      out[key] = sanitizeValue(entry, childToolResult);
      continue;
    }
    if (key === 'result' || key === 'partialResult') {
      out[key] = sanitizeValue(entry, true);
      continue;
    }
    // 防御性递归所有普通对象键（覆盖 entry/entry_appended 等未来事件面）。
    out[key] = sanitizeValue(entry, childToolResult);
  }
  return out;
}
