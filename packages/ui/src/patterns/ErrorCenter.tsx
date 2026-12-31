import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button } from '../primitives/Button.js';
import { EmptyState } from '../primitives/EmptyState.js';
import { IconButton } from '../primitives/IconButton.js';
import { CloseIcon, WarningIcon } from '../icons/index.js';
import { ErrorNotice } from './ErrorNotice.js';

export interface ErrorRecord {
  id: string;
  message: string;
  source: string;
  createdAt: number;
  read: boolean;
  fingerprint?: string;
  problemCode?: string;
  component?: string;
  errorCode?: string;
  messageTemplate?: string;
  occurrences?: number;
  firstSeen?: number;
  lastSeen?: number;
  lastTraceId?: string | null;
  clientRequestId?: string;
}

export interface ErrorPage {
  items: ErrorRecord[];
  totalGroups: number;
  unreadGroups: number;
  hasMore: boolean;
  /** 服务端已消费到的下一页 offset（缺省时由 items 长度推导）。 */
  nextOffset?: number;
}

export interface ErrorStoreAdapter {
  load?(): Promise<ErrorRecord[]>;
  loadPage(opts?: { limit?: number; offset?: number }): Promise<ErrorPage>;
  append(rec: Omit<ErrorRecord, 'read'>): Promise<ErrorRecord>;
  clearOne(id: string): Promise<void>;
  clearAll(): Promise<void>;
  markAllRead(): Promise<void>;
  subscribe?(handler: (record: ErrorRecord) => void): () => void;
}

function groupKey(rec: ErrorRecord): string {
  return rec.fingerprint ?? rec.id;
}

function countUnread(records: ErrorRecord[]): number {
  return records.reduce((sum, rec) => sum + (rec.read ? 0 : 1), 0);
}

/** 兜底按 groupKey 去重：同 fingerprint（或同 id）只留一条，优先保留权威/未临时行。 */
function dedupeRecords(records: ErrorRecord[]): ErrorRecord[] {
  const out: ErrorRecord[] = [];
  const index = new Map<string, number>();
  for (const rec of records) {
    const key = groupKey(rec);
    const existingIdx = index.get(key);
    if (existingIdx === undefined) {
      index.set(key, out.length);
      out.push(rec);
      continue;
    }
    const prev = out[existingIdx]!;
    const preferred = prev.fingerprint ? prev : rec.fingerprint ? rec : prev;
    const other = preferred === prev ? rec : prev;
    out[existingIdx] = {
      ...other,
      ...preferred,
      // 保留更早的 clientRequestId 关联与更完整的聚合信息
      clientRequestId: preferred.clientRequestId ?? other.clientRequestId,
      occurrences: Math.max(1, preferred.occurrences ?? 1, other.occurrences ?? 1),
      firstSeen: Math.min(
        preferred.firstSeen ?? preferred.createdAt,
        other.firstSeen ?? other.createdAt,
      ),
      lastSeen: Math.max(
        preferred.lastSeen ?? preferred.createdAt,
        other.lastSeen ?? other.createdAt,
      ),
    };
  }
  return out;
}

interface MergeOutcome {
  records: ErrorRecord[];
  previous?: ErrorRecord;
  added: boolean;
  removedTemps: ErrorRecord[];
}

/**
 * 把 incoming（主进程权威记录或加载页记录）合并进本地列表：
 *  - 命中优先级：fingerprint 精确匹配 → 需要清理的乐观临时行（同 id / clientRequestId）→ 无 fingerprint 的 id 匹配；
 *  - 若同时存在旧聚合行 + 乐观临时行，合并成一条并删除临时/重复行；
 *  - 不在这里做未读增量，调用方按 records + hidden 计数统一重算。
 */
function mergeIncoming(records: ErrorRecord[], incoming: ErrorRecord, opts: { tempIds?: string[] } = {}): MergeOutcome {
  const tempIds = new Set(opts.tempIds ?? []);
  const incomingId = incoming.id;
  if (incoming.clientRequestId) tempIds.add(incoming.clientRequestId);
  const isTempMatch = (rec: ErrorRecord): boolean =>
    !rec.fingerprint && (
      tempIds.has(rec.id)
      || (rec.clientRequestId !== undefined && tempIds.has(rec.clientRequestId))
      || rec.id === incomingId
      || (incoming.clientRequestId !== undefined && rec.clientRequestId === incoming.clientRequestId)
    );
  const removedTemps = records.filter(isTempMatch);
  const removeSet = new Set<ErrorRecord>(removedTemps);
  if (incoming.fingerprint) {
    const fpMatches = records.filter((r) => r.fingerprint === incoming.fingerprint);
    if (fpMatches.length > 0) {
      const primary = fpMatches[0]!;
      for (const match of fpMatches) removeSet.add(match);
      const merged: ErrorRecord = {
        ...primary,
        ...incoming,
        clientRequestId: primary.clientRequestId ?? incoming.clientRequestId,
        occurrences: Math.max(1, incoming.occurrences ?? primary.occurrences ?? 1),
        firstSeen: Math.min(primary.firstSeen ?? primary.createdAt, incoming.firstSeen ?? incoming.createdAt),
        lastSeen: Math.max(primary.lastSeen ?? primary.createdAt, incoming.lastSeen ?? incoming.createdAt),
      };
      const next = [merged, ...records.filter((r) => !removeSet.has(r))];
      return { records: dedupeRecords(next), previous: primary, added: false, removedTemps };
    }
  }
  if (removedTemps.length > 0) {
    const primary = removedTemps[0]!;
    const merged: ErrorRecord = {
      ...primary,
      ...incoming,
      clientRequestId: primary.clientRequestId ?? incoming.clientRequestId,
      occurrences: Math.max(1, incoming.occurrences ?? 1),
      firstSeen: incoming.firstSeen ?? primary.firstSeen ?? incoming.createdAt,
      lastSeen: incoming.lastSeen ?? incoming.lastSeen ?? incoming.createdAt,
    };
    const next = [merged, ...records.filter((r) => !removeSet.has(r))];
    return { records: dedupeRecords(next), previous: primary, added: false, removedTemps };
  }
  return { records: dedupeRecords([incoming, ...records]), previous: undefined, added: true, removedTemps: [] };
}

export function createMemoryErrorStore(): ErrorStoreAdapter {
  let records: ErrorRecord[] = [];
  let seq = 0;
  const listeners = new Set<(record: ErrorRecord) => void>();
  const upsert = (rec: Omit<ErrorRecord, 'read'>): ErrorRecord => {
    const fingerprint = rec.fingerprint
      ?? `mem:${rec.component ?? ''}|${rec.errorCode ?? ''}|${rec.source}|${rec.messageTemplate ?? rec.message}`;
    const existing = records.find((r) => r.fingerprint === fingerprint);
    if (existing) {
      const next: ErrorRecord = {
        ...existing,
        ...rec,
        fingerprint,
        read: existing.read,
        occurrences: Math.max(1, existing.occurrences ?? 1) + 1,
        firstSeen: existing.firstSeen ?? existing.createdAt,
        lastSeen: Math.max(existing.lastSeen ?? existing.createdAt, rec.createdAt),
      };
      records = records.map((r) => (groupKey(r) === groupKey(next) ? next : r));
      for (const cb of listeners) cb(next);
      return next;
    }
    const next: ErrorRecord = {
      ...rec,
      fingerprint,
      read: false,
      occurrences: 1,
      firstSeen: rec.createdAt,
      lastSeen: rec.createdAt,
    };
    records = [next, ...records];
    for (const cb of listeners) cb(next);
    return next;
  };
  return {
    load: async () => records,
    loadPage: async ({ limit = 500, offset = 0 } = {}) => {
      const items = records.slice(offset, offset + limit);
      const nextOffset = offset + items.length;
      return {
        items,
        totalGroups: records.length,
        unreadGroups: records.filter((r) => !r.read).length,
        hasMore: nextOffset < records.length,
        nextOffset,
      };
    },
    append: async (rec) => {
      seq += 1;
      return upsert({ ...rec, id: rec.id || `mem-${seq}` });
    },
    clearOne: async (id) => {
      records = records.filter((r) => r.id !== id);
    },
    clearAll: async () => {
      records = [];
    },
    markAllRead: async () => {
      records = records.map((r) => ({ ...r, read: true }));
    },
    subscribe: (handler) => {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
  };
}

interface ErrorsValue {
  records: ErrorRecord[];
  unreadCount: number;
  totalGroups: number;
  hasMore: boolean;
  loadMore(): void;
  toast: ErrorRecord | null;
  /** `id` 由主进程给出时复用它：错误中心同一次故障只留一行。 */
  reportError(message: string, opts?: { source?: string; id?: string; errorCode?: string; component?: string }): void;
  dismissToast(id: string): void;
  clearOne(id: string): void;
  clearAll(): void;
  markAllRead(): void;
}

const ErrorsContext = createContext<ErrorsValue | null>(null);

const NOOP: ErrorsValue = {
  records: [],
  unreadCount: 0,
  totalGroups: 0,
  hasMore: false,
  loadMore: () => {},
  toast: null,
  reportError: () => {},
  dismissToast: () => {},
  clearOne: () => {},
  clearAll: () => {},
  markAllRead: () => {},
};

export function useErrors(): ErrorsValue {
  return useContext(ErrorsContext) ?? NOOP;
}

function makeId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  return `err-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function ErrorProvider({ store, children }: { store: ErrorStoreAdapter; children: ReactNode }) {
  const [records, setRecords] = useState<ErrorRecord[]>([]);
  const [unreadGroups, setUnreadGroups] = useState(0);
  const [totalGroups, setTotalGroups] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [toast, setToast] = useState<ErrorRecord | null>(null);
  const [appendNotice, setAppendNotice] = useState<{ message: string; retry?: () => void } | null>(null);
  const recordsRef = useRef<ErrorRecord[]>([]);
  const hiddenUnreadRef = useRef(0);
  const hiddenTotalRef = useRef(0);
  const nextOffsetRef = useRef(0);
  const reconcileSeqRef = useRef(0);

  /** 统一发布：未读/总数 = 分页页外隐藏部分 + 当前已加载去重列表重算，避免增量 ±1 漂移。 */
  const publish = useCallback((
    nextRecords: ErrorRecord[],
    hidden?: { unread?: number; total?: number },
  ) => {
    if (hidden?.unread !== undefined) hiddenUnreadRef.current = Math.max(0, hidden.unread);
    if (hidden?.total !== undefined) hiddenTotalRef.current = Math.max(0, hidden.total);
    const deduped = dedupeRecords(nextRecords);
    const unread = hiddenUnreadRef.current + countUnread(deduped);
    const total = Math.max(deduped.length, hiddenTotalRef.current + deduped.length);
    recordsRef.current = deduped;
    setRecords(deduped);
    setUnreadGroups(unread);
    setTotalGroups(total);
  }, []);

  /** 以服务端权威 total/unreadGroups 重算页外 hidden 部分；请求序号防止旧响应覆盖新计数。 */
  const reconcileHiddenCounts = useCallback(() => {
    const seq = ++reconcileSeqRef.current;
    let request: Promise<ErrorPage>;
    try {
      request = store.loadPage({ limit: 1, offset: 0 });
    } catch {
      return;
    }
    request.then((page) => {
      if (seq !== reconcileSeqRef.current) return;
      const loaded = recordsRef.current;
      const total = Number(page.totalGroups);
      const unread = Number(page.unreadGroups);
      if (!Number.isFinite(total) || !Number.isFinite(unread)) return;
      const hiddenUnread = Math.max(0, unread - countUnread(loaded));
      const hiddenTotal = Math.max(0, total - loaded.length);
      publish(loaded, { unread: hiddenUnread, total: hiddenTotal });
    }).catch(() => {});
  }, [store, publish]);

  const applyServerRecord = useCallback((incoming: ErrorRecord, opts: { announce?: boolean } = {}) => {
    const loadedBefore = recordsRef.current;
    const wasLoaded = loadedBefore.some((r) => groupKey(r) === groupKey(incoming)
      || (incoming.clientRequestId !== undefined && r.clientRequestId === incoming.clientRequestId));
    const outcome = mergeIncoming(loadedBefore, incoming);
    // 页外组未加载时：先做无歧义的乐观扣减（仅有旧组且所有页外组都未读、新状态仍未读才扣），
    // 随后永远以服务端 total/unreadGroups 对账，避免页外已读组重现/冷却转未读被本地瞎减。
    const hiddenTotalBefore = hiddenTotalRef.current;
    const hiddenUnreadBefore = hiddenUnreadRef.current;
    if (!wasLoaded && (incoming.occurrences ?? 1) > 1 && hiddenTotalBefore > 0) {
      hiddenTotalRef.current = Math.max(0, hiddenTotalBefore - 1);
      if (!incoming.read && hiddenUnreadBefore >= hiddenTotalBefore && hiddenUnreadRef.current > 0) {
        hiddenUnreadRef.current = Math.max(0, hiddenUnreadRef.current - 1);
      }
    }
    publish(outcome.records);
    if (!wasLoaded && hiddenTotalBefore > 0) reconcileHiddenCounts();
    setToast((cur) => {
      const matches = cur && (
        cur.id === incoming.id
        || groupKey(cur) === groupKey(incoming)
        || (incoming.clientRequestId !== undefined && cur.clientRequestId === incoming.clientRequestId)
      );
      const previous = outcome.previous;
      const wasRead = previous?.read === true && previous.fingerprint === incoming.fingerprint;
      const recurringUnread = previous !== undefined
        && previous.fingerprint === incoming.fingerprint
        && !previous.read && !incoming.read && (incoming.occurrences ?? 1) > 1;
      if (matches) {
        if (incoming.read || recurringUnread) return null;
        return incoming;
      }
      if ((opts.announce ?? true) && !incoming.read && (outcome.added || wasRead)) return incoming;
      return cur;
    });
  }, [publish, reconcileHiddenCounts]);

  useEffect(() => {
    let cancelled = false;
    const applyLoaded = (page: ErrorPage) => {
      if (cancelled) return;
      const list = Array.isArray(page.items) ? page.items : [];
      let merged = [...recordsRef.current];
      for (const rec of list) {
        merged = mergeIncoming(merged, rec).records;
      }
      const hiddenUnread = page.unreadGroups === undefined ? 0 : Math.max(0, page.unreadGroups - countUnread(merged));
      const hiddenTotal = page.totalGroups === undefined ? 0 : Math.max(0, page.totalGroups - merged.length);
      nextOffsetRef.current = typeof page.nextOffset === 'number' && Number.isFinite(page.nextOffset)
        ? page.nextOffset
        : list.length;
      publish(merged, { unread: hiddenUnread, total: hiddenTotal });
      const total = Number(page.totalGroups);
      setHasMore(Number.isFinite(total) ? nextOffsetRef.current < total : page.hasMore === true);
    };
    store.loadPage({ limit: 500 }).then(applyLoaded).catch(() => {});
    const off = store.subscribe?.((record) => applyServerRecord(record, { announce: true }));
    return () => {
      cancelled = true;
      reconcileSeqRef.current += 1;
      off?.();
    };
  }, [store, applyServerRecord, publish]);

  const reportError = useCallback((message: string, opts?: { source?: string; id?: string; errorCode?: string; component?: string }) => {
    const clientRequestId = makeId();
    const optimistic: ErrorRecord = {
      id: opts?.id ?? clientRequestId,
      clientRequestId,
      message,
      source: opts?.source ?? '通用智能体',
      createdAt: Date.now(),
      read: false,
      ...(opts?.errorCode ? { errorCode: opts.errorCode } : {}),
      ...(opts?.component ? { component: opts.component } : {}),
    };
    const existing = recordsRef.current.find((r) => r.id === optimistic.id
      || (r.clientRequestId !== undefined && r.clientRequestId === optimistic.clientRequestId));
    if (!existing) {
      // 本地乐观行改变了 loaded 列表：使基于旧 loaded 的在途 reconcile 失效，避免旧 hidden 计数覆盖。
      reconcileSeqRef.current += 1;
      publish([optimistic, ...recordsRef.current]);
      setToast(optimistic);
    }
    const sendAppend = () => {
      store.append(optimistic).then((authoritative) => {
      // 兼容旧测试 mock 返回空占位：只有带回真实消息/指纹的权威记录才替换乐观行。
      if (!authoritative || (!authoritative.message && !authoritative.fingerprint)) return;
      const outcome = mergeIncoming(recordsRef.current, authoritative, {
        tempIds: [optimistic.id, optimistic.clientRequestId!],
      });
      publish(outcome.records);
      if (hiddenTotalRef.current > 0) reconcileHiddenCounts();
      setToast((cur) => {
        const matches = cur && (cur.id === optimistic.id || cur.id === authoritative.id
          || cur.clientRequestId === optimistic.clientRequestId);
        if (!matches) return cur;
        // notifier 已先把权威 toast（带编号/指纹）呈现出来：保留它，避免随后 promise 到达又清掉。
        if (cur.id === authoritative.id && (cur.problemCode !== undefined || cur.fingerprint !== undefined)) return cur;
        const previous = outcome.previous;
        const previousUnreadSameGroup = previous !== undefined && previous.fingerprint === authoritative.fingerprint && !previous.read;
        const recurringUnread = previousUnreadSameGroup && (authoritative.occurrences ?? 1) > 1 && !authoritative.read;
        if (authoritative.read || recurringUnread) return null;
        return authoritative;
      });
      }).catch(() => {
        setAppendNotice({
          message: '错误提示未能写入通知中心，请稍后重试',
          retry: () => {
            setAppendNotice(null);
            sendAppend();
          },
        });
      });
    };
    sendAppend();
  }, [store, publish, reconcileHiddenCounts]);

  const dismissToast = useCallback((id: string) => {
    setToast((cur) => (cur?.id === id ? null : cur));
  }, []);

  const clearOne = useCallback((id: string) => {
    const target = recordsRef.current.find((r) => r.id === id);
    if (!target) return;
    // 服务端删除一行会让已消费前缀后的行整体前移 1：同步回退 offset；若删的是页外并入组，
    // 最多多取 1 条重复由 mergeIncoming 去重吸收。
    if (nextOffsetRef.current > 0) nextOffsetRef.current -= 1;
    // 本地删除后 loaded 已变化：丢弃旧 reconcile 响应，等服务端删除完成后再权威对账。
    reconcileSeqRef.current += 1;
    publish(recordsRef.current.filter((r) => r.id !== id));
    store.clearOne(id).then(() => {
      if (hiddenTotalRef.current > 0) reconcileHiddenCounts();
    }).catch(() => {
      if (hiddenTotalRef.current > 0 || hiddenUnreadRef.current > 0) reconcileHiddenCounts();
    });
  }, [store, publish, reconcileHiddenCounts]);

  const clearAll = useCallback(() => {
    reconcileSeqRef.current += 1;
    nextOffsetRef.current = 0;
    publish([], { unread: 0, total: 0 });
    setHasMore(false);
    setToast(null);
    store.clearAll().catch(() => {});
  }, [store, publish]);

  const loadMore = useCallback(() => {
    if (!hasMore) return;
    // offset 必须用服务端已消费前缀，而不是本地 records 长度（页外组 notifier 并入会让两者分叉）。
    const offset = nextOffsetRef.current;
    store.loadPage({ limit: 500, offset }).then((page) => {
      reconcileSeqRef.current += 1;
      const items = Array.isArray(page.items) ? page.items : [];
      const nextOffset = typeof page.nextOffset === 'number' && Number.isFinite(page.nextOffset)
        ? page.nextOffset
        : offset + items.length;
      nextOffsetRef.current = nextOffset;
      let merged = [...recordsRef.current];
      for (const rec of items) merged = mergeIncoming(merged, rec).records;
      const hiddenUnread = Math.max(0, Number(page.unreadGroups ?? 0) - countUnread(merged));
      const hiddenTotal = Math.max(0, Number(page.totalGroups ?? merged.length) - merged.length);
      publish(merged, { unread: hiddenUnread, total: hiddenTotal });
      const total = Number(page.totalGroups);
      setHasMore(Number.isFinite(total) ? nextOffset < total : page.hasMore === true);
    }).catch(() => {});
  }, [hasMore, store, publish]);

  const markAllRead = useCallback(() => {
    // 先使在途 reconcile 失效：旧快照 unreadGroups>0 绝不能把刚清 0 的未读数覆盖回来。
    reconcileSeqRef.current += 1;
    const next = recordsRef.current.map((r) => (r.read ? r : { ...r, read: true }));
    // 只清未读；保留页外 hiddenTotal，绝不把完整 totalGroups 当隐藏数量再相加。
    publish(next, { unread: 0 });
    // 无论是成功还是失败，都以服务端权威计数校正页外 hidden 未读数（失败时回滚显示真实未读）。
    store.markAllRead().then(() => {
      reconcileHiddenCounts();
    }).catch(() => {
      reconcileHiddenCounts();
    });
  }, [store, publish, reconcileHiddenCounts]);

  const value = useMemo<ErrorsValue>(() => ({
    records,
    unreadCount: unreadGroups,
    totalGroups: Math.max(totalGroups, records.length),
    hasMore,
    loadMore,
    toast,
    reportError,
    dismissToast,
    clearOne,
    clearAll,
    markAllRead,
  }), [records, unreadGroups, totalGroups, hasMore, loadMore, toast, reportError, dismissToast, clearOne, clearAll, markAllRead]);

  return (
    <ErrorsContext.Provider value={value}>
      {children}
      <ErrorToaster />
      {appendNotice && (
        <ErrorNotice
          message={appendNotice.message}
          errorCode="ERROR_APPEND_FAILED"
          onRetry={appendNotice.retry}
          onClose={() => setAppendNotice(null)}
          testId="error-append-notice"
        />
      )}
    </ErrorsContext.Provider>
  );
}

export function ErrorToaster() {
  const { toast, dismissToast } = useErrors();
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (!toast || paused) return;
    const timer = setTimeout(() => dismissToast(toast.id), 5000);
    return () => clearTimeout(timer);
  }, [toast, paused, dismissToast]);

  if (!toast) return null;

  return (
    <div
      className="ui-error-toast"
      role="alert"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
    >
      <WarningIcon />
      <div className="ui-error-toast-msg">
        {toast.message}
        {toast.problemCode && <span className="ui-error-problem-code"> · {toast.problemCode}</span>}
      </div>
      <button type="button" className="ui-error-toast-close" aria-label="关闭" onClick={() => dismissToast(toast.id)}>
        <CloseIcon />
      </button>
    </div>
  );
}

async function copyProblemCode(code: string): Promise<boolean> {
  try {
    const clip = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
    if (!clip || typeof clip.writeText !== 'function') return false;
    await clip.writeText(code);
    return true;
  } catch {
    return false;
  }
}

export function ErrorCenterPanel({ onExportDiagnostics }: { onExportDiagnostics?: (opts?: { problemCode?: string }) => void } = {}) {
  const { records, unreadCount, clearOne, clearAll, markAllRead, hasMore, loadMore } = useErrors();
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [copyFailureKey, setCopyFailureKey] = useState<string | null>(null);
  const toggle = (key: string) => setExpanded((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });

  return (
    <div className="ui-error-center">
      <div className="ui-error-center-actions">
        {onExportDiagnostics && <Button size="sm" data-testid="error-center-export-diagnostics" onClick={() => onExportDiagnostics()}>导出诊断包…</Button>}
        <Button size="sm" onClick={markAllRead} disabled={unreadCount === 0}>全部标为已读</Button>
        <Button size="sm" variant="danger" onClick={clearAll} disabled={records.length === 0}>全部清空</Button>
      </div>
      {records.length === 0 ? (
        <EmptyState title="暂无报错记录" />
      ) : (
        <div className="ui-error-center-list">
          {records.map((r) => {
            const key = groupKey(r);
            const occurrences = Math.max(1, r.occurrences ?? 1);
            const firstSeen = r.firstSeen ?? r.createdAt;
            const lastSeen = r.lastSeen ?? r.createdAt;
            const open = expanded.has(key);
            return (
              <div key={key} className={`ui-error-center-row${r.read ? '' : ' ui-error-center-row--unread'}`} data-testid="error-center-row" data-fingerprint={r.fingerprint ?? ''}>
                <WarningIcon />
                <div className="ui-error-center-main">
                  <div className="ui-error-center-msg">
                    {r.message}
                    {occurrences > 1 && <span className="ui-error-occurrences" data-testid="error-occurrences"> ×{occurrences}</span>}
                  </div>
                  <div className="ui-error-center-meta">
                    {r.problemCode && (
                      <>
                        <button
                          type="button"
                          className="ui-error-problem-code-btn"
                          data-testid="error-problem-code"
                          title="复制问题编号"
                          onClick={async () => {
                            setCopyFailureKey(null);
                            const ok = await copyProblemCode(r.problemCode!);
                            if (!ok) setCopyFailureKey(key);
                          }}
                        >
                          复制编号 · {r.problemCode}
                        </button>
                        {copyFailureKey === key && (
                          <span className="ui-error-copy-failed" role="status" data-testid="error-copy-failed">复制失败，请手动复制编号</span>
                        )}
                        <button
                          type="button"
                          className="ui-error-export-problem"
                          data-testid="error-export-problem"
                          onClick={() => onExportDiagnostics?.({ problemCode: r.problemCode! })}
                        >
                          导出此问题
                        </button>
                      </>
                    )}
                    <span> {r.source} · {formatTime(lastSeen)}</span>
                    {occurrences > 1 && <span> · 首次 {formatTime(firstSeen)}</span>}
                    <button
                      type="button"
                      className="ui-error-detail-toggle"
                      data-testid="error-detail-toggle"
                      aria-expanded={open}
                      onClick={() => toggle(key)}
                    >
                      {open ? '收起详情' : '展开详情'}
                    </button>
                  </div>
                  {open && (
                    <div className="ui-error-detail" data-testid="error-detail">
                      <div>来源：{r.source}{r.component ? ` · ${r.component}` : ''}{r.errorCode ? ` · ${r.errorCode}` : ''}</div>
                      <div>问题编号：{r.problemCode ?? '—'} · 次数：{occurrences}</div>
                      <div>首次：{new Date(firstSeen).toLocaleString('zh-CN')} · 最近：{new Date(lastSeen).toLocaleString('zh-CN')}</div>
                      {r.lastTraceId && <div>Trace：{r.lastTraceId}</div>}
                      {r.messageTemplate && <div>归一化：{r.messageTemplate}</div>}
                    </div>
                  )}
                </div>
                <IconButton label="删除" size="sm" onClick={() => clearOne(r.id)}><CloseIcon /></IconButton>
              </div>
            );
          })}
        </div>
      )}
      {hasMore && (
        <div className="ui-error-center-more" data-testid="error-has-more">
          <Button size="sm" onClick={loadMore}>加载更多（还有未显示的问题组）</Button>
        </div>
      )}
    </div>
  );
}
