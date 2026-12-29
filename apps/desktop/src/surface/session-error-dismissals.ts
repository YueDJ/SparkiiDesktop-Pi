import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChatEntry } from '@sparkii/ui';

/**
 * 会话内失败条的关闭状态。
 * 实时错误条（surfaceError）与历史失败 assistant 是两条渲染路径，关闭实时条后不能让历史回退条重新冒出来；
 * 关闭状态按 sessionId 持久化到 localStorage，切走/重开同一会话仍保持关闭，切到其它会话互不影响。
 */
interface StoredDismissals {
  keys: string[];
  reasons: Array<{ reason: string; at: number }>;
}

interface DismissalState extends StoredDismissals {
  sessionId: string;
}

const STORAGE_PREFIX = 'sparkii:chat-dismissed-errors:v1:';
const EMPTY: StoredDismissals = { keys: [], reasons: [] };
const memoryFallback = new Map<string, StoredDismissals>();

function sanitize(raw: unknown): StoredDismissals {
  if (!raw || typeof raw !== 'object') return EMPTY;
  const rec = raw as Partial<StoredDismissals>;
  const keys = Array.isArray(rec.keys)
    ? rec.keys.filter((key): key is string => typeof key === 'string').slice(-200)
    : [];
  const reasons = Array.isArray(rec.reasons)
    ? rec.reasons
      .filter((item): item is { reason: string; at: number } =>
        Boolean(item) && typeof (item as { reason?: unknown }).reason === 'string'
        && typeof (item as { at?: unknown }).at === 'number' && Number.isFinite((item as { at: number }).at))
      .slice(-50)
    : [];
  return { keys, reasons };
}

function readDismissals(sessionId: string): StoredDismissals {
  let storageAvailable = false;
  let raw: string | null = null;
  try {
    if (typeof localStorage !== 'undefined') {
      storageAvailable = true;
      raw = localStorage.getItem(`${STORAGE_PREFIX}${sessionId}`);
    }
  } catch {
    storageAvailable = false;
    raw = null;
  }
  if (storageAvailable) {
    if (raw === null) return EMPTY;
    try {
      return sanitize(JSON.parse(raw));
    } catch {
      return EMPTY;
    }
  }
  return memoryFallback.get(sessionId) ?? EMPTY;
}

function writeDismissals(sessionId: string, value: StoredDismissals): void {
  const safe = sanitize(value);
  memoryFallback.set(sessionId, safe);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(`${STORAGE_PREFIX}${sessionId}`, JSON.stringify(safe));
    }
  } catch {
    // 存储不可用（隐私模式/配额满）时仍保留模块内 fallback，当前窗口重开/切换不复活。
  }
}

/** 失败条稳定签名：优先用 Pi 消息时间戳（实时与 JSONL 重开一致），无时间戳时退化为错误正文+文本。 */
export function failureSignature(entry: ChatEntry): string | null {
  if (entry.kind !== 'message' || entry.role !== 'assistant') return null;
  if (!entry.errorMessage && entry.stopReason !== 'error') return null;
  const timestamp = typeof entry.timestamp === 'number' && Number.isFinite(entry.timestamp)
    ? String(entry.timestamp)
    : '';
  return `${timestamp}\u0000${entry.errorMessage ?? ''}\u0000${entry.text}`;
}

function failureTimestamp(entry: ChatEntry): number | undefined {
  if (entry.kind !== 'message') return undefined;
  return typeof entry.timestamp === 'number' && Number.isFinite(entry.timestamp) ? entry.timestamp : undefined;
}

export interface SessionErrorDismissals {
  isDismissed(entry: ChatEntry): boolean;
  dismissEntry(entry: ChatEntry): void;
  dismissReason(reason: string, entries?: readonly ChatEntry[]): void;
}

export function useSessionErrorDismissals(sessionId: string | null | undefined): SessionErrorDismissals {
  const sid = typeof sessionId === 'string' ? sessionId : '';
  const [state, setState] = useState<DismissalState>(() => ({
    sessionId: sid,
    ...(sid ? readDismissals(sid) : EMPTY),
  }));
  const sessionRef = useRef(sid);

  useEffect(() => {
    sessionRef.current = sid;
    setState({ sessionId: sid, ...(sid ? readDismissals(sid) : EMPTY) });
  }, [sid]);

  const persist = useCallback((next: StoredDismissals) => {
    if (!sid) return;
    writeDismissals(sid, next);
    setState({ sessionId: sid, ...next });
  }, [sid]);

  const isDismissed = useCallback((entry: ChatEntry): boolean => {
    if (!sid || state.sessionId !== sid) return false;
    const signature = failureSignature(entry);
    if (!signature) return false;
    if (state.keys.includes(signature)) return true;
    const reason = entry.kind === 'message' ? entry.errorMessage ?? '' : '';
    if (!reason) return false;
    const timestamp = failureTimestamp(entry);
    return state.reasons.some((item) => item.reason === reason
      && (timestamp === undefined || timestamp <= item.at));
  }, [sid, state]);

  const dismissEntry = useCallback((entry: ChatEntry) => {
    if (!sid || sessionRef.current !== sid) return;
    const signature = failureSignature(entry);
    if (!signature) return;
    const current = readDismissals(sid);
    if (current.keys.includes(signature)) return;
    persist({ ...current, keys: [...current.keys, signature].slice(-200) });
  }, [sid, persist]);

  const dismissReason = useCallback((reason: string, entries: readonly ChatEntry[] = []) => {
    if (!sid || !reason || sessionRef.current !== sid) return;
    const current = readDismissals(sid);
    const keys = new Set(current.keys);
    for (const entry of entries) {
      if (entry.kind !== 'message' || entry.role !== 'assistant' || entry.errorMessage !== reason) continue;
      const signature = failureSignature(entry);
      if (signature) keys.add(signature);
    }
    // 有具体历史条目时按签名精准关闭；同时保留原因+关闭时刻兜底（覆盖实时/重开时间戳形态差异），
    // 仅覆盖不晚于关闭时刻的失败，避免遮住之后同文的新失败。
    const reasons = [
      ...current.reasons.filter((item) => item.reason !== reason),
      { reason, at: Date.now() },
    ].slice(-50);
    persist({ keys: [...keys].slice(-200), reasons });
  }, [sid, persist]);

  return useMemo(() => ({ isDismissed, dismissEntry, dismissReason }), [isDismissed, dismissEntry, dismissReason]);
}
