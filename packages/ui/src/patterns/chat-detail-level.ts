import type { ChatEntry } from './pi-timeline.js';

export type ChatDetailLevel = 'minimal' | 'standard' | 'debug';

export const CHAT_DETAIL_LEVELS: readonly ChatDetailLevel[] = ['minimal', 'standard', 'debug'] as const;
export const DEFAULT_CHAT_DETAIL_LEVEL: ChatDetailLevel = 'standard';

export function isChatDetailLevel(value: unknown): value is ChatDetailLevel {
  return value === 'minimal' || value === 'standard' || value === 'debug';
}

export function chatDetailLevelLabel(level: ChatDetailLevel): string {
  switch (level) {
    case 'minimal':
      return '简洁';
    case 'standard':
      return '标准';
    case 'debug':
      return '调试';
  }
}

const LEVEL_RANK: Record<ChatDetailLevel, number> = {
  minimal: 0,
  standard: 1,
  debug: 2,
};

/** 详略档只靠这两个方法读/写平台设置；SparkiiApi 天然满足，测试也能给一个假的。 */
export interface ChatDetailLevelSettingsPort {
  getSettings(): Promise<unknown>;
  saveSettings(settings: unknown): Promise<unknown>;
}

export type ChatDetailLevelSaveResult = { ok: true } | { ok: false; error: string };

/**
 * 把详略档写回那一份设置（单一来源，会话里不另存）。
 *
 * 每个能切档的地方（聊天头部、雷达面板头部）都走这里，不各自写一份 setter：
 * - `saveSettings` 是字段级 merge，但主进程最后会用它重写 Pi 的 models.json；自定义服务商
 *   (`providers`) 必须原样带上，否则会被空列表覆盖（见 electron/main/ipc.ts 的 saveSettings）。
 * - 写入是异步的：调用方先把界面切过去（立刻生效），再用返回值决定要不要报错。
 */
export async function saveChatDetailLevel(
  port: ChatDetailLevelSettingsPort,
  level: ChatDetailLevel,
): Promise<ChatDetailLevelSaveResult> {
  const current = (await port.getSettings()) as { providers?: unknown } | undefined;
  const result = (await port.saveSettings({
    chatDetailLevel: level,
    ...(Array.isArray(current?.providers) ? { providers: current.providers } : {}),
  })) as { ok?: boolean; error?: string } | undefined;
  if (result && result.ok === false) {
    return { ok: false, error: result.error ?? '聊天信息详细程度没有保存' };
  }
  return { ok: true };
}

/** 只列已知事件；查不到的（Pi 新加的、我们还没认的）落到 `?? 'debug'`，留在列表但不刷标准视图。 */
const EVENT_MIN_LEVEL: Record<string, ChatDetailLevel | undefined> = {
  runtime_error: 'minimal',
  prompt_error: 'minimal',
  compaction_start: 'standard',
  compaction_end: 'standard',
  compaction: 'standard',
  custom_message: 'standard',
  branch_summary: 'standard',
  session_info: 'standard',
  custom: 'standard',
  label: 'standard',
  agent_start: 'debug',
  agent_end: 'debug',
  agent_settled: 'debug',
  turn_start: 'debug',
  turn_end: 'debug',
  model_change: 'debug',
  thinking_level_change: 'debug',
  auto_retry_start: 'debug',
  auto_retry_end: 'debug',
  summarization_retry_scheduled: 'debug',
  summarization_retry_attempt_start: 'debug',
  summarization_retry_finished: 'debug',
};

function hasFailureCode(rec: Record<string, unknown>): boolean {
  const exitCode = rec.exitCode;
  return (typeof exitCode === 'number' && exitCode !== 0)
    || (typeof exitCode === 'string' && exitCode !== '0');
}

/**
 * 工具结果真实是否失败：同时看顶层与 Pi 包装（`{ content: [{ text: '<json>' }] }` / history toolResult），
 * 不只看 `isError` 事件位 —— 历史 JSONL 与返回 `{ ok: false }` 的工具都不能被画成「完成」。
 */
export function toolResultFailed(result: unknown): boolean {
  const raw = asRecord(result);
  if (raw && hasFailureCode(raw)) return true;
  const body = unwrapToolResult(result);
  if (!body) return false;
  if (hasFailureCode(body)) return true;
  if (body.ok === false || body.success === false) return true;
  if (body.error !== undefined && body.error !== null) return true;
  if (body.approved === false && typeof body.status === 'string'
    && ['denied', 'expired', 'failed'].includes(body.status)) return true;
  return false;
}

function toolResultIsImportant(result: unknown): boolean {
  return toolResultFailed(result);
}

export function isDocumentReadTool(name: string | undefined): boolean {
  return name === 'document.read' || name === 'document_read';
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function contentText(rec: Record<string, unknown>): string | undefined {
  const content = rec.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const block of content) {
    const blockRec = asRecord(block);
    if (typeof blockRec?.text === 'string') parts.push(blockRec.text);
  }
  return parts.length ? parts.join('') : undefined;
}

function hasDataEngine(rec: Record<string, unknown>): boolean {
  const data = asRecord(rec.data);
  return typeof data?.engine === 'string';
}

/** Unwrap Pi/history wraps to the logical ToolResult `{ ok, data?, error? }`. */
export function unwrapToolResult(result: unknown): Record<string, unknown> | undefined {
  let current: unknown = result;
  for (let i = 0; i < 3; i++) {
    const rec = asRecord(current);
    if (!rec) return undefined;
    if (hasDataEngine(rec) || typeof rec.ok === 'boolean' || rec.error !== undefined) return rec;
    const text = contentText(rec);
    if (typeof text !== 'string') return undefined;
    try {
      current = JSON.parse(text) as unknown;
    } catch {
      return undefined;
    }
  }
  const rec = asRecord(current);
  if (!rec) return undefined;
  if (hasDataEngine(rec) || typeof rec.ok === 'boolean' || rec.error !== undefined) return rec;
  return undefined;
}

function structureDocumentRead(result: unknown): boolean {
  const data = unwrapToolResult(result)?.data;
  if (!data || typeof data !== 'object') return false;
  const engine = (data as { engine?: string }).engine;
  return engine === 'structure' || engine === 'vision';
}

/**
 * 这一条工具调用在当前详略档下被折叠了吗？
 *
 * 折叠不等于丢掉：聊天区用它来数「一次答复里藏了几个工具调用」，好在极简档下仍然给
 * 一行可展开的摘要（见 ToolCallSummary），用户能自查智能体做了什么。
 */
export function isFoldedToolCall(entry: ChatEntry, level: ChatDetailLevel): boolean {
  return entry.kind === 'tool' && !shouldShowEntry(entry, level);
}

export function shouldShowEntry(entry: ChatEntry, level: ChatDetailLevel): boolean {
  if (entry.kind === 'message') return true;

  if (entry.kind === 'tool') {
    if (level === 'minimal') {
      return Boolean(entry.awaitingApproval) || entry.isError === true || toolResultIsImportant(entry.result)
        || (isDocumentReadTool(entry.toolName) && structureDocumentRead(entry.result));
    }
    return true;
  }

  const min = EVENT_MIN_LEVEL[entry.event] ?? 'debug';
  return LEVEL_RANK[level] >= LEVEL_RANK[min];
}
