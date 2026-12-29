import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChatEntry } from '@sparkii/ui';

/**
 * 会话内失败条的关闭状态。
 * - 实时错误条（surfaceError）与历史失败 assistant 是两条渲染路径：关闭实时条必须同时关闭对应历史回退条；
 * - 持久层只保存不透明标识（时间戳/条目 id 的稳定 hash）与关闭时间，绝不保存错误原文、模型正文或路径；
 * - localStorage 写失败/不可用/损坏时使用按会话的内存权威回退，当前窗口重开/切换不复活；
 * - 关闭状态按 sessionId 隔离，并在会话被删除（主进程 session-deleted 事件）时同步清理。
 */
interface StoredDismissals {
  version: 2;
  savedAt: number;
  keys: string[];
  reasons: Array<{ h: string; at: number }>;
}

interface DismissalState extends StoredDismissals {
  sessionId: string;
  ephemeral: string[];
}

const STORAGE_PREFIX = 'sparkii:chat-dismissed-errors:v2:';
const LEGACY_STORAGE_PREFIX = 'sparkii:chat-dismissed-errors:v1:';
const DISMISSAL_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const EMPTY: StoredDismissals = { version: 2, savedAt: 0, keys: [], reasons: [] };
const memoryFallback = new Map<string, StoredDismissals>();
const writeFailedSessions = new Set<string>();
const runtimeEntryIds = new WeakMap<object, string>();
let runtimeEntrySeq = 0;

/** 不可逆的稳定摘要：只用于本地比较，不把错误/正文原文写进持久存储。 */
function hashOpaque(input: string): string {
  let h1 = 1779033703;
  let h2 = 3144134277;
  let h3 = 1013904242;
  let h4 = 2773480762;
  for (let i = 0; i < input.length; i += 1) {
    const k = input.charCodeAt(i);
    h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
    h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
    h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
    h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
  }
  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
  h1 ^= h2 ^ h3 ^ h4;
  h2 ^= h1;
  h3 ^= h1;
  h4 ^= h1;
  return [h1, h2, h3, h4].map((value) => (value >>> 0).toString(16).padStart(8, '0')).join('');
}

const KEY_RE = /^(?:t:\d+:[0-9a-f]{16}|s:[0-9a-f]{32}:[0-9a-f]{16})$/;
const REASON_HASH_RE = /^[0-9a-f]{32}$/;

function sanitize(raw: unknown): StoredDismissals {
  if (!raw || typeof raw !== 'object') return EMPTY;
  const rec = raw as Partial<StoredDismissals>;
  if (rec.version !== 2) return EMPTY;
  const keys = Array.isArray(rec.keys)
    ? rec.keys.filter((key): key is string => typeof key === 'string' && KEY_RE.test(key)).slice(-200)
    : [];
  const reasons = Array.isArray(rec.reasons)
    ? rec.reasons
      .filter((item): item is { h: string; at: number } =>
        Boolean(item)
        && typeof (item as { h?: unknown }).h === 'string'
        && REASON_HASH_RE.test((item as { h: string }).h)
        && typeof (item as { at?: unknown }).at === 'number'
        && Number.isFinite((item as { at: number }).at))
      .slice(-50)
    : [];
  const savedAt = typeof rec.savedAt === 'number' && Number.isFinite(rec.savedAt) ? rec.savedAt : 0;
  return { version: 2, savedAt, keys, reasons };
}

function expired(value: StoredDismissals): boolean {
  return value.savedAt > 0 && Date.now() - value.savedAt > DISMISSAL_TTL_MS;
}

function storageKey(sessionId: string): string {
  return `${STORAGE_PREFIX}${sessionId}`;
}

function legacyStorageKey(sessionId: string): string {
  return `${LEGACY_STORAGE_PREFIX}${sessionId}`;
}

function cleanupLegacyStorage(sessionId: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(legacyStorageKey(sessionId));
  } catch {
    // ignore storage unavailable
  }
}

/** 升级后一次性清理旧 v1 明文键（可能含错误/正文）；即使会话不再打开也不残留。 */
function cleanupAllLegacyStorage(): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const doomed: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key?.startsWith(LEGACY_STORAGE_PREFIX)) doomed.push(key);
    }
    for (const key of doomed) localStorage.removeItem(key);
  } catch {
    // ignore storage unavailable
  }
}

cleanupAllLegacyStorage();

function readDismissals(sessionId: string): StoredDismissals {
  if (!sessionId) return EMPTY;
  // 写失败过的会话以内存为权威（不能因 getItem 返回 null/旧值把关闭状态丢掉）；
  // 若 localStorage 已恢复可用，重试把内存权威状态补写回去（重试/降级恢复）。
  if (writeFailedSessions.has(sessionId)) {
    const fallback = memoryFallback.get(sessionId) ?? EMPTY;
    if (expired(fallback)) {
      clearSessionErrorDismissals(sessionId);
      return EMPTY;
    }
    try {
      if (typeof localStorage === 'undefined') throw new Error('localStorage unavailable');
      const flushed: StoredDismissals = { ...fallback, savedAt: Date.now() };
      localStorage.setItem(storageKey(sessionId), JSON.stringify(flushed));
      memoryFallback.set(sessionId, flushed);
      writeFailedSessions.delete(sessionId);
      return flushed;
    } catch {
      return fallback;
    }
  }
  let storageAvailable = false;
  let raw: string | null = null;
  try {
    if (typeof localStorage !== 'undefined') {
      storageAvailable = true;
      raw = localStorage.getItem(storageKey(sessionId));
      cleanupLegacyStorage(sessionId);
    }
  } catch {
    storageAvailable = false;
    raw = null;
  }
  if (!storageAvailable) return memoryFallback.get(sessionId) ?? EMPTY;
  if (raw === null) {
    // localStorage 有 API 但无值：若此前没有写失败，不应拿成功写入留下的 module fallback 冒充；
    // 当前会话曾经写失败时已在上面提前返回内存权威。
    return EMPTY;
  }
  try {
    const parsed = sanitize(JSON.parse(raw));
    if (expired(parsed)) {
      // 过期关闭记录同步清理，不无限期保留本地状态。
      clearSessionErrorDismissals(sessionId);
      return EMPTY;
    }
    return parsed;
  } catch {
    // 损坏的存储 JSON 降级到内存回退；没有内存记录时保持空（不崩溃、不复活错误）。
    const fallback = memoryFallback.get(sessionId) ?? EMPTY;
    if (!expired(fallback)) return fallback;
    clearSessionErrorDismissals(sessionId);
    return EMPTY;
  }
}

function writeDismissals(sessionId: string, value: StoredDismissals): StoredDismissals {
  const safe: StoredDismissals = { ...sanitize(value), savedAt: Date.now() };
  if (!sessionId) return safe;
  memoryFallback.set(sessionId, safe);
  try {
    if (typeof localStorage === 'undefined') throw new Error('localStorage unavailable');
    localStorage.setItem(storageKey(sessionId), JSON.stringify(safe));
    writeFailedSessions.delete(sessionId);
  } catch {
    writeFailedSessions.add(sessionId);
  }
  return safe;
}

/** 删除/隐私擦除会话时清理关闭状态（含旧 v1 明文版键），防止删除后残留。 */
export function clearSessionErrorDismissals(sessionId: string): void {
  if (!sessionId) return;
  memoryFallback.delete(sessionId);
  writeFailedSessions.delete(sessionId);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(storageKey(sessionId));
      localStorage.removeItem(legacyStorageKey(sessionId));
    }
  } catch {
    // ignore storage unavailable
  }
}

function runtimeEntryKey(entry: ChatEntry): string {
  const ref = entry as unknown as object;
  let existing = runtimeEntryIds.get(ref);
  if (!existing) {
    runtimeEntrySeq += 1;
    existing = `r${runtimeEntrySeq}`;
    runtimeEntryIds.set(ref, existing);
  }
  return existing;
}

/**
 * 失败条不透明标识：
 *  - 有 Pi 条目 id：`s:<sourceIdHash32>:<contentHash16>`（旧/新同文案事件精准区分，不落原文）；
 *  - 仅有 Pi 消息时间戳：`t:<timestamp>:<contentHash16>`（实时与 JSONL 重开一致，不落原文）；
 *  - 两者都没有：无稳定身份，返回 null（不得跨事件/重开持久抑制）。
 */
function failureContentHash(entry: ChatEntry): string | null {
  if (entry.kind !== 'message' || entry.role !== 'assistant') return null;
  if (!entry.errorMessage && entry.stopReason !== 'error') return null;
  return hashOpaque(`${entry.stopReason ?? ''}\u0000${entry.errorMessage ?? ''}\u0000${entry.text}`).slice(0, 16);
}

function failureKeys(entry: ChatEntry): string[] {
  const contentHash = failureContentHash(entry);
  if (!contentHash) return [];
  if (entry.kind !== 'message') return [];
  const keys: string[] = [];
  const sourceId = typeof entry.sourceEntryId === 'string' && entry.sourceEntryId ? entry.sourceEntryId : undefined;
  if (sourceId) keys.push(`s:${hashOpaque(sourceId)}:${contentHash}`);
  const timestamp = typeof entry.timestamp === 'number' && Number.isFinite(entry.timestamp)
    ? Math.trunc(entry.timestamp)
    : undefined;
  if (timestamp !== undefined) keys.push(`t:${timestamp}:${contentHash}`);
  return keys;
}

/** 关闭时写入的主身份：有 Pi 条目 id 用精确条目身份，否则用时间戳身份；都没有返回 null。 */
export function failureSignature(entry: ChatEntry): string | null {
  const keys = failureKeys(entry);
  return keys[0] ?? null;
}

function failureTimestamp(entry: ChatEntry): number | undefined {
  if (entry.kind !== 'message') return undefined;
  return typeof entry.timestamp === 'number' && Number.isFinite(entry.timestamp) ? entry.timestamp : undefined;
}

function reasonHash(reason: string): string {
  return hashOpaque(reason);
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
    ephemeral: [],
  }));
  const sessionRef = useRef(sid);

  useEffect(() => {
    sessionRef.current = sid;
    setState({ sessionId: sid, ...(sid ? readDismissals(sid) : EMPTY), ephemeral: [] });
  }, [sid]);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const api = (window as unknown as { sparkii?: { on?: (channel: string, cb: (payload: unknown) => void) => () => void } }).sparkii;
    const off = api?.on?.('session-deleted', (payload) => {
      const rec = payload && typeof payload === 'object' ? payload as { sessionId?: unknown } : {};
      const deleted = typeof rec.sessionId === 'string' ? rec.sessionId : '';
      if (!deleted) return;
      clearSessionErrorDismissals(deleted);
      if (deleted === sid) setState({ sessionId: sid, ...EMPTY, ephemeral: [] });
    });
    const onStorage = (event: StorageEvent): void => {
      if (!sid) return;
      if (event.key !== storageKey(sid) && event.key !== legacyStorageKey(sid)) return;
      setState((prev) => ({ sessionId: sid, ...readDismissals(sid), ephemeral: prev.sessionId === sid ? prev.ephemeral : [] }));
    };
    window.addEventListener('storage', onStorage);
    return () => {
      off?.();
      window.removeEventListener('storage', onStorage);
    };
  }, [sid]);

  const activeState = state.sessionId === sid
    ? state
    : { sessionId: sid, ...(sid ? readDismissals(sid) : EMPTY), ephemeral: [] };

  const persist = useCallback((next: StoredDismissals, extraEphemeral: string[] = []) => {
    if (!sid) return;
    const stored = writeDismissals(sid, next);
    setState((prev) => ({
      sessionId: sid,
      ...stored,
      ephemeral: [
        ...new Set([
          ...(prev.sessionId === sid ? prev.ephemeral : []),
          ...extraEphemeral,
        ]),
      ].slice(-200),
    }));
  }, [sid]);

  const isDismissed = useCallback((entry: ChatEntry): boolean => {
    if (!sid) return false;
    const candidates = failureKeys(entry);
    if (candidates.some((key) => activeState.keys.includes(key))) return true;
    if (activeState.ephemeral.includes(runtimeEntryKey(entry))) return true;
    // reason+at 兜底只适用于有有限时间戳的条目：无时间戳条目绝不按文案永久吞掉后续新失败。
    const timestamp = failureTimestamp(entry);
    if (timestamp === undefined) return false;
    const reason = entry.kind === 'message' ? entry.errorMessage ?? '' : '';
    if (!reason) return false;
    const hashed = reasonHash(reason);
    return activeState.reasons.some((item) => item.h === hashed && timestamp <= item.at);
  }, [sid, activeState]);

  const dismissEntry = useCallback((entry: ChatEntry) => {
    if (!sid || sessionRef.current !== sid) return;
    const signature = failureSignature(entry);
    if (signature) {
      const current = readDismissals(sid);
      if (current.keys.includes(signature)) return;
      persist({ ...current, keys: [...current.keys, signature].slice(-200) });
      return;
    }
    // 无稳定事件身份（无时间戳/无 Pi 条目 id）：只在当前视图按对象身份关闭，不持久化、不跨事件抑制。
    const key = runtimeEntryKey(entry);
    setState((prev) => {
      const base = prev.sessionId === sid
        ? prev
        : { sessionId: sid, ...readDismissals(sid), ephemeral: [] as string[] };
      if (base.ephemeral.includes(key)) return base;
      return { ...base, ephemeral: [...base.ephemeral, key].slice(-200) };
    });
  }, [sid, persist]);

  const dismissReason = useCallback((reason: string, entries: readonly ChatEntry[] = []) => {
    if (!sid || !reason || sessionRef.current !== sid) return;
    const current = readDismissals(sid);
    const keys = new Set(current.keys);
    const ephemeral: string[] = [];
    let matchedAny = false;
    for (const entry of entries) {
      if (entry.kind !== 'message' || entry.role !== 'assistant' || entry.errorMessage !== reason) continue;
      matchedAny = true;
      const signature = failureSignature(entry);
      if (signature) keys.add(signature);
      else ephemeral.push(runtimeEntryKey(entry));
    }
    const hashed = reasonHash(reason);
    // 只有“实时条关闭时还没有对应历史失败条目”（entries 中未匹配到任何失败）才使用 reason+关闭时刻兜底；
    // 已匹配到历史条目时用精确事件键，避免同时间戳/同文案的新失败被 reason 兜底误吞。
    const reasons = matchedAny
      ? current.reasons
      : [
        ...current.reasons.filter((item) => item.h !== hashed),
        { h: hashed, at: Date.now() },
      ].slice(-50);
    persist({ version: 2, savedAt: Date.now(), keys: [...keys].slice(-200), reasons }, ephemeral);
  }, [sid, persist]);

  return useMemo(() => ({ isDismissed, dismissEntry, dismissReason }), [isDismissed, dismissEntry, dismissReason]);
}
