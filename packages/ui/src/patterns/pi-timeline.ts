import { toolResultFailed } from './chat-detail-level.js';
import { stripDoneSentinelsForProvider } from './trailing-sentinel.js';

/**
 * Pi 的事件与条目类型是开放集合：管道整包透传，未知 `type` 也要留在列表里（详情级默认 debug）。
 * 已知值列出来只是为了让标签/状态映射有补全，不是允许名单。
 */
export type TimelineEventType =
  | (string & {})
  | 'agent_start'
  | 'agent_end'
  | 'agent_settled'
  | 'turn_start'
  | 'turn_end'
  | 'compaction_start'
  | 'compaction_end'
  | 'compaction'
  | 'model_change'
  | 'thinking_level_change'
  | 'session_info'
  | 'custom_message'
  | 'branch_summary'
  | 'custom'
  | 'label'
  | 'auto_retry_start'
  | 'auto_retry_end'
  | 'summarization_retry_scheduled'
  | 'summarization_retry_attempt_start'
  | 'summarization_retry_finished'
  | 'runtime_error'
  | 'prompt_error';

export type TimelineStatus = 'info' | 'running' | 'ok' | 'warn' | 'error';

export type ChatEntry =
  | {
      kind: 'message';
      id: string;
      role: 'user' | 'assistant';
      text: string;
      thinking?: string;
      /** Provider identity (e.g. sparkii-gateway) used for source-aware [DONE] cleanup. */
      provider?: string;
      streaming: boolean;
      /** 模型/流失败原因（assistant stopReason=error/aborted 或空响应）。 */
      errorMessage?: string;
      stopReason?: string;
      /** Pi 消息时间戳；用于稳定识别/持久化已关闭的失败条。 */
      timestamp?: number;
      /** Pi JSONL 原始条目 id；无时间戳时用于区分同文案的不同失败事件（不存原文）。 */
      sourceEntryId?: string;
      errorId?: string;
      problemCode?: string;
      traceId?: string;
    }
  | {
      kind: 'tool';
      id: string;
      toolName: string;
      input: unknown;
      /** `tool_execution_update` 的中途结果；`result` 到达前才有值。 */
      partialResult?: unknown;
      result?: unknown;
      isError?: boolean;
      awaitingApproval?: boolean;
      toolCallId?: string;
      approvalRequestId?: string;
    }
  | {
      kind: 'event';
      id: string;
      event: TimelineEventType;
      label: string;
      detail?: string;
      status?: TimelineStatus;
      timestamp?: number;
      payload?: unknown;
    };

const id = (prefix: string) => `${prefix}${Date.now()}-${Math.random().toString(16).slice(2)}`;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}


function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => (asRecord(block).type === 'text' ? String(asRecord(block).text ?? '') : ''))
    .join('');
}

function contentThinking(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const thinking = content
    .filter((block) => asRecord(block).type === 'thinking')
    .map((block) => String(asRecord(block).thinking ?? ''))
    .join('');
  return thinking || undefined;
}

export function findLastUnresolvedTool(entries: ChatEntry[], toolName: string, toolCallId?: string): number {
  if (toolCallId) {
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (entry.kind === 'tool' && entry.result === undefined && entry.toolCallId === toolCallId) return i;
    }
  }
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.kind === 'tool' && entry.result === undefined && entry.toolName === toolName) return i;
  }
  return -1;
}

function eventLabel(type: TimelineEventType, _raw: Record<string, unknown>): string {
  switch (type) {
    case 'agent_start': return 'Pi 开始处理';
    case 'agent_end': return 'Pi 处理完成';
    case 'agent_settled': return 'Pi 已就绪';
    case 'turn_start': return '新一轮开始';
    case 'turn_end': return '新一轮结束';
    case 'compaction_start': return '开始压缩上下文';
    case 'compaction_end': return '上下文压缩完成';
    case 'compaction': return '上下文压缩';
    case 'model_change': return '模型切换';
    case 'thinking_level_change': return '思考强度调整';
    case 'session_info': return '会话信息';
    case 'custom_message': return '自定义消息';
    case 'branch_summary': return '分支摘要';
    case 'custom': return '自定义记录';
    case 'label': return '会话标记';
    case 'auto_retry_start': return '自动重试开始';
    case 'auto_retry_end': return '自动重试结束';
    case 'summarization_retry_scheduled': return '摘要重试已安排';
    case 'summarization_retry_attempt_start': return '摘要重试开始';
    case 'summarization_retry_finished': return '摘要重试完成';
    case 'runtime_error': return '运行时错误';
    case 'prompt_error': return '模型请求失败';
    default: return type;
  }
}

function eventDetail(type: TimelineEventType, raw: Record<string, unknown>): string | undefined {
  const reason = typeof raw.reason === 'string' ? raw.reason : '';
  switch (type) {
    case 'agent_end':
      return raw.willRetry ? '将自动重试' : undefined;
    case 'compaction_start':
      return reason || undefined;
    case 'compaction_end': {
      const result = asRecord(raw.result);
      const before = result.tokensBefore ?? raw.tokensBefore;
      const after = result.estimatedTokensAfter ?? raw.estimatedTokensAfter;
      if (before === undefined && after === undefined) return raw.errorMessage ? String(raw.errorMessage) : undefined;
      const parts = [`${String(before ?? '?')} tokens`];
      if (after !== undefined) parts.push(`压缩后约 ${after} tokens`);
      return parts.join(' · ');
    }
    case 'compaction': {
      const before = raw.tokensBefore;
      const summary = typeof raw.summary === 'string' ? raw.summary : '';
      if (before === undefined) return summary || undefined;
      return `${summary ? `${summary} · ` : ''}${before} tokens`;
    }
    case 'model_change':
      return `${raw.provider ?? 'unknown'}/${raw.modelId ?? ''}`;
    case 'thinking_level_change':
      return raw.thinkingLevel ? String(raw.thinkingLevel) : raw.level ? String(raw.level) : undefined;
    case 'session_info':
      return raw.name ? `名称: ${String(raw.name)}` : undefined;
    case 'custom_message':
      return contentText(raw.content);
    case 'branch_summary':
      return typeof raw.summary === 'string' ? raw.summary : undefined;
    case 'label':
      return raw.label ? String(raw.label) : undefined;
    case 'auto_retry_start':
      return `第 ${raw.attempt}/${raw.maxAttempts} 次 · ${raw.delayMs}ms`;
    case 'auto_retry_end':
      return raw.success ? `第 ${raw.attempt} 次成功` : `第 ${raw.attempt} 次失败${raw.finalError ? `: ${raw.finalError}` : ''}`;
    case 'summarization_retry_scheduled':
      return `第 ${raw.attempt}/${raw.maxAttempts} 次 · ${raw.delayMs}ms`;
    case 'summarization_retry_attempt_start':
      return raw.source ? String(raw.source) : undefined;
    case 'runtime_error':
    case 'prompt_error':
      return typeof raw.message === 'string' ? raw.message : typeof raw.errorMessage === 'string' ? raw.errorMessage : undefined;
    default:
      return undefined;
  }
}

function eventStatus(type: TimelineEventType, _raw: Record<string, unknown>): TimelineStatus | undefined {
  switch (type) {
    case 'agent_start':
    case 'turn_start':
    case 'compaction_start':
    case 'auto_retry_start':
    case 'summarization_retry_attempt_start':
      return 'running';
    case 'agent_end':
    case 'agent_settled':
    case 'turn_end':
    case 'compaction_end':
    case 'auto_retry_end':
    case 'summarization_retry_finished':
      return 'ok';
    case 'runtime_error':
    case 'prompt_error':
      return 'error';
    case 'compaction':
    case 'model_change':
    case 'thinking_level_change':
    case 'session_info':
    case 'custom_message':
    case 'branch_summary':
    case 'custom':
    case 'label':
      return 'info';
    default:
      return undefined;
  }
}

function timelineEntry(type: TimelineEventType, raw: unknown): ChatEntry {
  const record = asRecord(raw);
  return {
    kind: 'event',
    id: id('ev'),
    event: type,
    label: eventLabel(type, record),
    detail: eventDetail(type, record),
    status: eventStatus(type, record),
    timestamp: typeof record.timestamp === 'number' ? record.timestamp : undefined,
    payload: raw,
  };
}

function pushMessage(
  out: ChatEntry[],
  role: 'user' | 'assistant',
  text: string,
  thinking?: string,
  provider?: string,
  extra?: { errorMessage?: string; stopReason?: string; errorId?: string; problemCode?: string; traceId?: string; timestamp?: number; sourceEntryId?: string },
) {
  if (!text && !thinking && !extra?.errorMessage) return;
  out.push({
    kind: 'message', id: id('m'), role, text, thinking, streaming: false,
    ...(role === 'assistant' && provider ? { provider } : {}),
    ...(role === 'assistant' && extra?.errorMessage ? { errorMessage: extra.errorMessage } : {}),
    ...(role === 'assistant' && extra?.stopReason ? { stopReason: extra.stopReason } : {}),
    ...(role === 'assistant' && extra?.errorId ? { errorId: extra.errorId } : {}),
    ...(role === 'assistant' && extra?.problemCode ? { problemCode: extra.problemCode } : {}),
    ...(role === 'assistant' && extra?.traceId ? { traceId: extra.traceId } : {}),
    ...(role === 'assistant' && extra?.timestamp !== undefined ? { timestamp: extra.timestamp } : {}),
    ...(role === 'assistant' && extra?.sourceEntryId ? { sourceEntryId: extra.sourceEntryId } : {}),
  });
}

function assistantHasToolCall(content: unknown): boolean {
  return Array.isArray(content) && content.some((block) => asRecord(block).type === 'toolCall');
}

/**
 * 从 assistant 消息提取失败语义：
 *  - Pi 模型/流失败包成空 content + stopReason='error' + errorMessage（不 reject prompt）
 *  - stopReason='aborted' / 空响应（无 text/thinking/toolCall）不能静默丢弃
 */
export function assistantFailureOf(message: Record<string, unknown>, text: string, thinking?: string, final = true): {
  errorMessage?: string;
  stopReason?: string;
} {
  const stopReason = typeof message.stopReason === 'string' ? message.stopReason : undefined;
  const rawError = typeof message.errorMessage === 'string' ? message.errorMessage.trim() : '';
  if (stopReason === 'aborted') {
    // 用户主动停止：保留 stopReason 供状态机使用，但不当错误/不显示常驻错误条。
    return { stopReason };
  }
  if (stopReason === 'error' || rawError) {
    return { errorMessage: rawError || '模型请求失败（未返回详细原因）', ...(stopReason ? { stopReason } : {}) };
  }
  const hasContent = Boolean(text.trim() || (thinking ?? '').trim() || assistantHasToolCall(message.content));
  if (final && !hasContent && stopReason !== 'aborted') {
    return { errorMessage: '模型返回了空响应（没有正文、思考或工具调用）', ...(stopReason ? { stopReason } : {}) };
  }
  return stopReason ? { stopReason } : {};
}

function normalizeToolArguments(raw: unknown): Record<string, unknown> {
  const record = asRecord(raw);
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return record;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      return { value: raw };
    }
    return { value: raw };
  }
  return {};
}

function normalizeSessionEntry(raw: unknown, out: ChatEntry[], fallbackSourceId?: string): void {
  const record = asRecord(raw);
  const type = String(record.type ?? '');
  if (type === 'message') {
    const message = asRecord(record.message);
    const role = String(message.role ?? '');
    const content = message.content;
    const provider = typeof message.provider === 'string' ? message.provider : undefined;
    const rawText = typeof message.text === 'string' ? message.text : contentText(content);
    const text = role === 'assistant' ? stripDoneSentinelsForProvider(rawText, provider) : rawText;
    const thinking = typeof message.thinking === 'string' ? message.thinking : contentThinking(content);
    const messageTimestamp = typeof message.timestamp === 'number' && Number.isFinite(message.timestamp)
      ? message.timestamp
      : typeof record.timestamp === 'number' && Number.isFinite(record.timestamp)
        ? record.timestamp
        : typeof record.timestamp === 'string' && Number.isFinite(Date.parse(record.timestamp))
          ? Date.parse(record.timestamp)
          : undefined;
    const sourceEntryId = typeof record.id === 'string' && record.id
      ? record.id
      : fallbackSourceId;
    if (role === 'user') {
      pushMessage(out, 'user', text);
      return;
    }
    if (role === 'assistant') {
      const failure = assistantFailureOf(message, text, thinking);
      const failedAssistant = Boolean(failure.errorMessage) || failure.stopReason === 'error';
      pushMessage(out, 'assistant', text, thinking, provider, {
        ...(failure.errorMessage ? { errorMessage: failure.errorMessage } : {}),
        ...(failure.stopReason ? { stopReason: failure.stopReason } : {}),
        ...(typeof message.errorId === 'string' ? { errorId: message.errorId } : {}),
        ...(typeof message.problemCode === 'string' ? { problemCode: message.problemCode } : {}),
        ...(messageTimestamp !== undefined ? { timestamp: messageTimestamp } : {}),
        ...(failedAssistant && sourceEntryId ? { sourceEntryId } : {}),
      });
      if (Array.isArray(content)) {
        for (const block of content) {
          const blockRec = asRecord(block);
          if (blockRec.type !== 'toolCall') continue;
          const toolCallId = typeof blockRec.id === 'string' ? blockRec.id : undefined;
          const toolName = String(blockRec.name ?? '');
          out.push({ kind: 'tool', id: id('t'), toolName, input: normalizeToolArguments(blockRec.arguments), toolCallId });
        }
      }
      return;
    }
    if (role === 'toolResult') {
      const toolCallId = typeof message.toolCallId === 'string' ? message.toolCallId : undefined;
      const toolName = String(message.toolName ?? '');
      const isError = message.isError === true || toolResultFailed(message) ? true : undefined;
      const idx = findLastUnresolvedTool(out, toolName, toolCallId);
      if (idx >= 0) {
        const target = out[idx] as Extract<ChatEntry, { kind: 'tool' }>;
        out[idx] = { ...target, result: message, isError, awaitingApproval: false };
      } else {
        out.push({ kind: 'tool', id: id('t'), toolName, input: {}, result: message, isError, toolCallId });
      }
      return;
    }
    if (role === 'bashExecution') {
      out.push({
        kind: 'tool',
        id: id('t'),
        toolName: 'bash',
        input: { command: message.command },
        result: { output: message.output, exitCode: message.exitCode, truncated: message.truncated },
      });
      return;
    }
    if (role === 'custom') {
      out.push(timelineEntry('custom_message', message));
      return;
    }
    if (role === 'branchSummary') {
      out.push(timelineEntry('branch_summary', message));
      return;
    }
    if (role === 'compactionSummary') {
      out.push(timelineEntry('compaction', message));
      return;
    }
    return;
  }

  switch (type) {
    case 'compaction':
      out.push(timelineEntry('compaction', record));
      return;
    case 'model_change':
      out.push(timelineEntry('model_change', record));
      return;
    case 'thinking_level_change':
      out.push(timelineEntry('thinking_level_change', record));
      return;
    case 'session_info':
      out.push(timelineEntry('session_info', record));
      return;
    case 'branch_summary':
      out.push(timelineEntry('branch_summary', record));
      return;
    case 'custom':
      out.push(timelineEntry('custom', record));
      return;
    case 'custom_message':
      out.push(timelineEntry('custom_message', record));
      return;
    case 'label':
      out.push(timelineEntry('label', record));
      return;
    default:
      return;
  }
}

function failedAssistantEntry(entry: ChatEntry): Extract<ChatEntry, { kind: 'message' }> | undefined {
  if (entry.kind !== 'message' || entry.role !== 'assistant') return undefined;
  return Boolean(entry.errorMessage) || entry.stopReason === 'error' ? entry : undefined;
}

/**
 * 失败 assistant 之后已有成功 assistant 回复 → 该失败已恢复，不应当作终态错误。
 * 手动重试会追加一条新的 user 消息（重试同一输入），因此恢复扫描必须跨后续 user 消息继续寻找成功回复；
 * 否则“失败 → 用户重试 → 成功”的历史在重开/切换后仍会留下永久错误条。
 */
export function isRecoveredAssistantFailure(entries: readonly ChatEntry[], index: number): boolean {
  const entry = entries[index];
  if (!entry || !failedAssistantEntry(entry)) return false;
  for (let i = index + 1; i < entries.length; i++) {
    const next = entries[i]!;
    if (next.kind === 'message' && next.role === 'assistant' && !failedAssistantEntry(next)
      && next.stopReason !== 'aborted') {
      return true;
    }
  }
  return false;
}

/** 清理当前轮已恢复的失败尝试：整条移除失败的 assistant 条目，与重开投影移除已恢复失败保持一致。 */
function clearTurnFailures(entries: ChatEntry[]): ChatEntry[] {
  let lastUserIdx = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    const item = entries[i]!;
    if (item.kind === 'message' && item.role === 'user') { lastUserIdx = i; break; }
  }
  let changed = false;
  const out: ChatEntry[] = [];
  for (let i = 0; i < entries.length; i++) {
    const item = entries[i]!;
    if (i > lastUserIdx && failedAssistantEntry(item)) {
      changed = true;
      continue;
    }
    out.push(item);
  }
  return changed ? out : entries;
}

function withoutRecoveredFailures(entries: ChatEntry[]): ChatEntry[] {
  const recovered = new Set<number>();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (failedAssistantEntry(entry) && isRecoveredAssistantFailure(entries, i)) recovered.add(i);
  }
  if (recovered.size === 0) return entries;
  return entries.filter((_entry, index) => !recovered.has(index));
}

export function normalizeSessionEntries(entries: unknown[]): ChatEntry[] {
  // Pi 自动重试/溢出恢复用 context_edit(targetId, null) 把失败尝试从投影省略；历史重放必须同样消费，
  // 否则重开会话会重新画已恢复的失败尝试/常驻错误条。
  const omittedIds = new Set<string>();
  for (const raw of entries) {
    const rec = asRecord(raw);
    if (rec.type === 'context_edit' && typeof rec.targetId === 'string' && rec.replacement === null) {
      omittedIds.add(rec.targetId);
    }
  }
  const out: ChatEntry[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const rec = asRecord(entry);
    if (typeof rec.id === 'string' && omittedIds.has(rec.id)) continue;
    normalizeSessionEntry(entry, out, `seq:${index}`);
  }
  return withoutRecoveredFailures(out);
}

export function normalizeHistoricalSessionEntries(entries: unknown[]): ChatEntry[] {
  const body = normalizeSessionEntries(entries);
  if (body.length === 0) return body;
  return [
    timelineEntry('agent_start', {}),
    ...body,
    timelineEntry('agent_end', {}),
    timelineEntry('agent_settled', {}),
  ];
}

export function normalizeMessages(messages: unknown[]): ChatEntry[] {
  const out: ChatEntry[] = [];
  let n = 0;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    const record = asRecord(message);
    const role = record.role === 'user' ? 'user' : record.role === 'assistant' ? 'assistant' : null;
    const provider = typeof record.provider === 'string' ? record.provider : undefined;
    const rawText = typeof record.text === 'string' ? record.text : contentText(record.content);
    const text = role === 'assistant' ? stripDoneSentinelsForProvider(rawText, provider) : rawText;
    const thinking = typeof record.thinking === 'string' ? record.thinking : contentThinking(record.content);
    const failure = role === 'assistant' ? assistantFailureOf(record, text, thinking) : {};
    if (role && (text || thinking || failure.errorMessage)) {
      out.push({
        kind: 'message', id: `m${n++}`, role, text, thinking, streaming: false,
        ...(role === 'assistant' && provider ? { provider } : {}),
        ...(role === 'assistant' && failure.errorMessage ? { errorMessage: failure.errorMessage } : {}),
        ...(role === 'assistant' && failure.stopReason ? { stopReason: failure.stopReason } : {}),
        ...(role === 'assistant' && typeof record.errorId === 'string' ? { errorId: record.errorId } : {}),
        ...(role === 'assistant' && typeof record.problemCode === 'string' ? { problemCode: record.problemCode } : {}),
        ...(role === 'assistant' && typeof record.traceId === 'string' ? { traceId: record.traceId } : {}),
        ...(role === 'assistant' && typeof record.timestamp === 'number' && Number.isFinite(record.timestamp) ? { timestamp: record.timestamp } : {}),
        ...(role === 'assistant' && (failure.errorMessage || record.stopReason === 'error')
          ? { sourceEntryId: typeof record.id === 'string' && record.id ? record.id : `seq-msg:${index}` }
          : {}),
      });
    }
  }
  return withoutRecoveredFailures(out);
}

type MessageEntry = Extract<ChatEntry, { kind: 'message' }>;
type ToolEntry = Extract<ChatEntry, { kind: 'tool' }>;

/** 流式槽是「`streaming === true` 的那条 assistant」，不是 `entries.at(-1)`：中间可能插了工具块或步骤行。 */
function streamingSlotIndex(entries: ChatEntry[]): number {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.kind === 'message' && entry.role === 'assistant' && entry.streaming) return i;
  }
  return -1;
}

function messageText(message: Record<string, unknown>, final = true): {
  text: string; thinking?: string; provider?: string; errorMessage?: string; stopReason?: string;
  errorId?: string; problemCode?: string; traceId?: string; timestamp?: number;
} {
  const text = typeof message.text === 'string' ? message.text : contentText(message.content);
  const thinking = typeof message.thinking === 'string' ? message.thinking : contentThinking(message.content);
  const failure = assistantFailureOf(message, text, thinking, final);
  const timestamp = typeof message.timestamp === 'number' && Number.isFinite(message.timestamp)
    ? message.timestamp
    : undefined;
  return {
    text,
    thinking,
    ...(typeof message.provider === 'string' ? { provider: message.provider } : {}),
    ...(failure.errorMessage ? { errorMessage: failure.errorMessage } : {}),
    ...(failure.stopReason ? { stopReason: failure.stopReason } : {}),
    ...(typeof message.errorId === 'string' ? { errorId: message.errorId } : {}),
    ...(typeof message.problemCode === 'string' ? { problemCode: message.problemCode } : {}),
    ...(typeof message.traceId === 'string' ? { traceId: message.traceId } : {}),
    ...(timestamp !== undefined ? { timestamp } : {}),
  };
}

/** 末条已是相同文本的同角色气泡则跳过，其余追加（`appendMessage` 不发 `entry_appended`，两条路都要能画）。 */
function appendUniqueMessage(
  entries: ChatEntry[],
  role: 'user' | 'assistant',
  rawText: string,
  thinking?: string,
  provider?: string,
  extra?: { errorMessage?: string; stopReason?: string; errorId?: string; problemCode?: string; traceId?: string; timestamp?: number; sourceEntryId?: string },
): ChatEntry[] {
  const text = role === 'assistant' ? stripDoneSentinelsForProvider(rawText, provider) : rawText;
  if (!text && !thinking && !extra?.errorMessage) return entries;
  const last = entries[entries.length - 1];
  if (last?.kind === 'message' && last.role === role && last.text === text
    && (last.errorMessage ?? '') === (extra?.errorMessage ?? '')) {
    if (role === 'assistant' && extra?.sourceEntryId && !last.sourceEntryId) {
      return [...entries.slice(0, -1), { ...last, sourceEntryId: extra.sourceEntryId }];
    }
    return entries;
  }
  return [...entries, {
    kind: 'message', id: id('m'), role, text, thinking, streaming: false,
    ...(role === 'assistant' && provider ? { provider } : {}),
    ...(role === 'assistant' && extra?.errorMessage ? { errorMessage: extra.errorMessage } : {}),
    ...(role === 'assistant' && extra?.stopReason ? { stopReason: extra.stopReason } : {}),
    ...(role === 'assistant' && extra?.errorId ? { errorId: extra.errorId } : {}),
    ...(role === 'assistant' && extra?.problemCode ? { problemCode: extra.problemCode } : {}),
    ...(role === 'assistant' && extra?.traceId ? { traceId: extra.traceId } : {}),
    ...(role === 'assistant' && extra?.timestamp !== undefined ? { timestamp: extra.timestamp } : {}),
    ...(role === 'assistant' && extra?.sourceEntryId ? { sourceEntryId: extra.sourceEntryId } : {}),
  }];
}

function replaceStreamingSlot(entries: ChatEntry[], message: Record<string, unknown>, streaming: boolean): ChatEntry[] {
  const { text: rawText, thinking, provider, errorMessage, stopReason, errorId, problemCode, traceId, timestamp } = messageText(message, !streaming);
  const text = stripDoneSentinelsForProvider(rawText, provider);
  const hasText = Boolean(text.trim() || (thinking ?? '').trim());
  const hasToolCall = assistantHasToolCall(message.content);
  const final = !streaming;
  // 失败（stopReason=error/errorMessage）或最终空响应必须保留为可见条目；aborted（用户停止）与工具-only 不占空错误气泡。
  const failure = errorMessage ?? (final && !hasText && !hasToolCall && stopReason !== 'aborted' ? '模型返回了空响应（没有正文、思考或工具调用）' : undefined);
  const hasContent = hasText || Boolean(failure);
  const extras = {
    ...(failure ? { errorMessage: failure } : {}),
    ...(stopReason ? { stopReason } : {}),
    ...(errorId ? { errorId } : {}),
    ...(problemCode ? { problemCode } : {}),
    ...(traceId ? { traceId } : {}),
    ...(timestamp !== undefined ? { timestamp } : {}),
  };
  const idx = streamingSlotIndex(entries);
  if (idx < 0) {
    if (!hasContent) return entries;
    const appended: ChatEntry[] = [...entries, {
      kind: 'message', id: id('m'), role: 'assistant', text, thinking, streaming,
      ...(provider ? { provider } : {}),
      ...extras,
    }];
    // 极端流式：没有 streaming 槽（无 message_start/update）直接成功 message_end，同步清掉已恢复失败历史（与重开投影一致）。
    return !failure && (hasText || hasToolCall) ? withoutRecoveredFailures(appended) : appended;
  }
  const next = [...entries];
  if (!hasContent) {
    next.splice(idx, 1);
    return next;
  }
  const slot = next[idx] as MessageEntry;
  const { errorMessage: _oldError, stopReason: _oldStop, errorId: _oldErrorId, problemCode: _oldProblem, traceId: _oldTrace, ...baseSlot } = slot;
  next[idx] = { ...baseSlot, text, thinking, streaming, ...(provider ? { provider } : {}), ...extras };
  // 成功正文/工具调用到达：此前的失败尝试已恢复，直接同步清理数据面（含跨 user 手动重试），与重开投影一致。
  return !failure && (hasText || hasToolCall) ? withoutRecoveredFailures(next) : next;
}

function findToolByCallId(entries: ChatEntry[], toolCallId: string | undefined, toolName: string): number {
  if (toolCallId) {
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (entry.kind === 'tool' && entry.toolCallId === toolCallId) return i;
    }
    return -1;
  }
  return findLastUnresolvedTool(entries, toolName);
}

export function applyChatEvent(entries: ChatEntry[], ev: unknown): ChatEntry[] {
  const raw = asRecord(ev);
  const type = String(raw.type ?? '');

  if (type === 'message_start' || type === 'message_update' || type === 'message_end') {
    const message = asRecord(raw.message);
    const role = String(message.role ?? 'assistant');
    if (role === 'user') {
      const { text } = messageText(message);
      return appendUniqueMessage(entries, 'user', text);
    }
    if (role !== 'assistant') return entries;
    // 全文换槽。`delta` 是 Pi 内部「这一 tick 新字」，不当合成规则用。
    return replaceStreamingSlot(entries, message, type !== 'message_end');
  }

  if (type === 'entry_appended') {
    const entry = asRecord(raw.entry);
    if (String(entry.type) === 'context_edit') {
      if (typeof entry.targetId === 'string' && entry.replacement === null) {
        return clearTurnFailures(entries);
      }
      return entries;
    }
    if (String(entry.type) === 'message') {
      const message = asRecord(entry.message);
      const role = String(message.role ?? '');
      if (role !== 'user' && role !== 'assistant') {
        const out: ChatEntry[] = [];
        normalizeSessionEntry(entry, out);
        return out.length ? [...entries, ...out] : entries;
      }
      const { text, thinking, provider, errorMessage, stopReason, errorId, problemCode, traceId, timestamp } = messageText(message);
      const sourceEntryId = typeof entry.id === 'string' && entry.id ? entry.id : undefined;
      const next = appendUniqueMessage(entries, role, text, thinking, provider, {
        ...(errorMessage ? { errorMessage } : {}),
        ...(stopReason ? { stopReason } : {}),
        ...(errorId ? { errorId } : {}),
        ...(problemCode ? { problemCode } : {}),
        ...(traceId ? { traceId } : {}),
        ...(timestamp !== undefined ? { timestamp } : {}),
        ...(sourceEntryId ? { sourceEntryId } : {}),
      });
      return role === 'assistant' && !errorMessage && stopReason !== 'aborted' ? withoutRecoveredFailures(next) : next;
    }
    const out: ChatEntry[] = [];
    normalizeSessionEntry(entry, out);
    return out.length ? [...entries, ...out] : entries;
  }

  if (type === 'tool_execution_start') {
    return [...entries, {
      kind: 'tool',
      id: id('t'),
      toolName: String(raw.toolName ?? ''),
      input: raw.args ?? raw.params ?? raw.input ?? {},
      toolCallId: typeof raw.toolCallId === 'string' ? raw.toolCallId : undefined,
    }];
  }

  if (type === 'tool_execution_update') {
    const toolCallId = typeof raw.toolCallId === 'string' ? raw.toolCallId : undefined;
    const idx = findToolByCallId(entries, toolCallId, String(raw.toolName ?? ''));
    if (idx < 0) return entries;
    const next = [...entries];
    const target = next[idx] as ToolEntry;
    next[idx] = { ...target, partialResult: raw.partialResult };
    return next;
  }

  if (type === 'tool_execution_end') {
    const toolCallId = typeof raw.toolCallId === 'string' ? raw.toolCallId : undefined;
    const toolName = String(raw.toolName ?? '');
    const idx = findToolByCallId(entries, toolCallId, toolName);
    const isError = raw.isError === true || toolResultFailed(raw.result) ? true : undefined;
    if (idx < 0) {
      return [...entries, {
        kind: 'tool',
        id: id('t'),
        toolName,
        input: raw.args ?? raw.params ?? {},
        result: raw.result,
        isError,
        toolCallId,
      }];
    }
    const next = [...entries];
    const target = next[idx] as ToolEntry;
    const { partialResult: _dropped, ...rest } = target;
    next[idx] = { ...rest, result: raw.result, isError, awaitingApproval: false };
    return next;
  }

  if (type === 'bash_execution_update') {
    // Pi 每个输出块一条；折进已有 bash 工具块，不要每块都新开 kind:event。
    const bashId = typeof raw.id === 'string' ? raw.id : undefined;
    const idx = findToolByCallId(entries, bashId, 'bash');
    if (idx < 0) return entries;
    const delta = typeof raw.delta === 'string' ? raw.delta : '';
    const next = [...entries];
    const target = next[idx] as ToolEntry;
    const prev = typeof target.partialResult === 'string' ? target.partialResult : '';
    next[idx] = { ...target, partialResult: prev + delta };
    return next;
  }

  if (type === 'auto_retry_start') {
    // Pi 自动重试：撤掉上一拍失败尝试留下的错误 assistant 条目（同一轮尚未成功），避免成功重试后残留错误条。
    return [...clearTurnFailures(entries), timelineEntry('auto_retry_start', raw)];
  }

  if (type === 'compaction_end' && raw.willRetry === true) {
    // 上下文溢出自动压缩恢复：失败尝试已进入 recovery，不再保留常驻错误条；后续成功会进一步清空。
    return [...clearTurnFailures(entries), timelineEntry(type, raw)];
  }

  if (type === 'agent_end') {
    const finalized = entries.map((entry) =>
      entry.kind === 'message' && entry.role === 'assistant' && entry.streaming
        ? { ...entry, streaming: false }
        : entry,
    );
    return [...finalized, timelineEntry('agent_end', raw)];
  }

  if (type === 'thinking_level_changed') {
    return [...entries, timelineEntry('thinking_level_change', raw)];
  }
  if (type === 'session_info_changed') {
    return [...entries, timelineEntry('session_info', raw)];
  }

  if (!type) return entries;
  // 未知 `type` 留在列表里（`kind:'event'`、label 就是原 type）。详情级默认 debug，聊天不会被生命周期卡刷屏。
  return [...entries, timelineEntry(type, raw)];
}
