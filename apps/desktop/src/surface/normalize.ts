import type { ChatEntry } from '@sparkii/ui';
import {
  applyChatEvent as uiApplyChatEvent,
  findLastUnresolvedTool,
  isRecoveredAssistantFailure,
  normalizeSessionEntries as uiNormalizeSessionEntries,
} from '@sparkii/ui';
import type { CustomSessionEntry, SessionEntry } from './contract.js';

export type { CustomSessionEntry } from './contract.js';

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}

function parseTimestamp(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const n = Date.parse(value);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

const LEGACY_APPROVAL_CUSTOM_TYPES = new Set(['approval_required', 'approval_resolved']);

function isLegacyApprovalEntry(raw: unknown): boolean {
  const rec = asRecord(raw);
  const entry = rec.type === 'entry_appended' ? asRecord(rec.entry) : rec;
  return entry.type === 'custom'
    && LEGACY_APPROVAL_CUSTOM_TYPES.has(String(entry.customType ?? ''));
}

function customFrom(raw: unknown): CustomSessionEntry | null {
  const rec = asRecord(raw);
  const entry = rec.type === 'entry_appended' ? asRecord(rec.entry) : rec;
  if (String(entry.type) !== 'custom') return null;
  return {
    kind: 'custom',
    id: String(entry.id ?? ''),
    customType: String(entry.customType ?? ''),
    data: asRecord(entry.data),
    timestamp: parseTimestamp(entry.timestamp),
  };
}

function stepIdOf(e: CustomSessionEntry): string {
  return String(e.data.stepId ?? '');
}

/** JSONL is `toolCall` → custom rows → `toolResult`. Flushing at each custom would otherwise
 *  emit a running card, then a second completed card that cannot pair across the gap. */
function mergeChatChunk(out: SessionEntry[], chunk: ChatEntry[]): void {
  for (const entry of chunk) {
    if (entry.kind === 'tool' && entry.result !== undefined) {
      const idx = findLastUnresolvedTool(out as ChatEntry[], entry.toolName, entry.toolCallId);
      if (idx >= 0) {
        const target = out[idx] as Extract<SessionEntry, { kind: 'tool' }>;
        out[idx] = {
          ...target,
          result: entry.result,
          awaitingApproval: false,
          ...(entry.isError ? { isError: true } : {}),
        };
        continue;
      }
    }
    out.push(entry);
  }
}

/**
 * 桌面端会按 custom 行把聊天切块分别归一化；无 Pi id 的失败 assistant 需要跨分块全局唯一的回退身份，
 * 否则每个 chunk 从 seq:0 重置，相对位置相同的旧/新失败会得到相同 sourceEntryId 与关闭签名。
 * 用原始 entries 下标补一个稳定 id，重开/刷新同一历史时保持一致。
 */
function withGlobalSequenceId(raw: unknown, index: number): unknown {
  const rec = asRecord(raw);
  if (rec.type === 'entry_appended') {
    const inner = asRecord(rec.entry);
    if (inner.type === 'message' && !(typeof inner.id === 'string' && inner.id)) {
      return { ...rec, entry: { ...inner, id: `seq:${index}` } };
    }
    return raw;
  }
  if (rec.type === 'message' && !(typeof rec.id === 'string' && rec.id)) {
    return { ...rec, id: `seq:${index}` };
  }
  return raw;
}

/** Normalize a session history into the unified timeline (chat + custom JSONL rows, original order). */
export function normalizeSessionEntries(entries: unknown[]): SessionEntry[] {
  const out: SessionEntry[] = [];
  const chatBuf: unknown[] = [];
  const flushChat = () => {
    if (!chatBuf.length) return;
    mergeChatChunk(out, uiNormalizeSessionEntries(chatBuf));
    chatBuf.length = 0;
  };
  // 先跨 custom 行收集 context_edit(null) 的省略目标，避免失败尝试夹在自定义行之间时漏删。
  const omittedIds = new Set<string>();
  for (const raw of entries) {
    const entry = asRecord(asRecord(raw).type === 'entry_appended' ? asRecord(raw).entry : raw);
    if (entry.type === 'context_edit' && typeof entry.targetId === 'string' && entry.replacement === null) {
      omittedIds.add(entry.targetId);
    }
  }
  for (let index = 0; index < entries.length; index += 1) {
    const e = entries[index];
    if (isLegacyApprovalEntry(e)) continue;
    const rawEntry = asRecord(asRecord(e).type === 'entry_appended' ? asRecord(e).entry : e);
    if (typeof rawEntry.id === 'string' && omittedIds.has(rawEntry.id)) continue;
    if (rawEntry.type === 'context_edit') continue;
    const c = customFrom(e);
    if (c) {
      flushChat();
      out.push(c);
    } else {
      chatBuf.push(withGlobalSequenceId(e, index));
    }
  }
  flushChat();
  // 跨 custom 行的恢复判定：失败 assistant 之后的成功 assistant 即使在下一个 chat 分块，也要移除旧失败历史。
  const recovered = new Set<number>();
  for (let i = 0; i < out.length; i += 1) {
    const entry = out[i]!;
    if (entry.kind === 'message' && entry.role === 'assistant' && entry.errorMessage
      && isRecoveredAssistantFailure(out as unknown as ChatEntry[], i)) {
      recovered.add(i);
    }
  }
  return recovered.size > 0 ? out.filter((_entry, index) => !recovered.has(index)) : out;
}

/** Apply a single live event onto the current timeline (chat + custom JSONL rows). */
export function applySurfaceEvent(entries: SessionEntry[], ev: unknown): SessionEntry[] {
  if (isLegacyApprovalEntry(ev)) return entries;
  const c = customFrom(ev);
  if (c) {
    if (c.id && entries.some((e) => e.id === c.id)) return entries;
    return [...entries, c];
  }
  // Everything else (messages, tool executions, lifecycle) shares the chat projection, so a live
  // session and a history replay produce the same normalized entry shape.
  return uiApplyChatEvent(entries as ChatEntry[], ev);
}

export interface WorkflowTimeline {
  status: 'idle' | 'running' | 'done' | 'failed';
  step?: string;
}

export function deriveWorkflowTimeline(entries: SessionEntry[]): WorkflowTimeline {
  const steps = entries.filter((e): e is CustomSessionEntry =>
    e.kind === 'custom' && (e.customType === 'workflow_step_start' || e.customType === 'workflow_step_end'),
  );
  if (steps.length === 0) return { status: 'idle' };

  const failed = steps.find((s) => s.customType === 'workflow_step_end' && String(s.data.status ?? '') === 'failed');
  if (failed) return { status: 'failed', step: stepIdOf(failed) };

  const starts = steps.filter((s) => s.customType === 'workflow_step_start');
  const ends = steps.filter((s) => s.customType === 'workflow_step_end');
  const lastStart = starts[starts.length - 1];
  const lastEnd = ends[ends.length - 1];
  if (ends.length >= starts.length && lastStart && lastEnd && stepIdOf(lastEnd) === stepIdOf(lastStart)) {
    return { status: 'done', step: stepIdOf(lastEnd) };
  }
  return { status: 'running', step: lastStart ? stepIdOf(lastStart) : undefined };
}

export function extractWorkflowResult(entries: SessionEntry[]): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const e of entries) {
    if (e.kind !== 'custom' || e.customType !== 'workflow_step_end') continue;
    const stepId = stepIdOf(e);
    if (stepId && 'output' in e.data) result[stepId] = e.data.output;
  }
  return result;
}
