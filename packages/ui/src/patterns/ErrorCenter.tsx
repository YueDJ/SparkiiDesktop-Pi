import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button } from '../primitives/Button.js';
import { EmptyState } from '../primitives/EmptyState.js';
import { IconButton } from '../primitives/IconButton.js';
import { CloseIcon, WarningIcon } from '../icons/index.js';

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

function mergeRecords(records: ErrorRecord[], incoming: ErrorRecord): { records: ErrorRecord[]; previous?: ErrorRecord; added: boolean } {
  const key = groupKey(incoming);
  const idx = records.findIndex((r) => groupKey(r) === key || r.id === incoming.id
    || (incoming.clientRequestId !== undefined && r.clientRequestId === incoming.clientRequestId)
    || (r.clientRequestId !== undefined && incoming.id === r.clientRequestId));
  if (idx >= 0) {
    const previous = records[idx]!;
    const next = [...records];
    next[idx] = { ...previous, ...incoming };
    return { records: next, previous, added: false };
  }
  return { records: [incoming, ...records], added: true };
}

export function createMemoryErrorStore(): ErrorStoreAdapter {
  let records: ErrorRecord[] = [];
  let seq = 0;
  const listeners = new Set<(record: ErrorRecord) => void>();
  const upsert = (rec: Omit<ErrorRecord, 'read'>): ErrorRecord => {
    const fingerprint = rec.fingerprint ?? `mem-${rec.message.length}-${rec.source}`;
    const existing = records.find((r) => (r.fingerprint ?? r.id) === fingerprint);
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
    loadPage: async ({ limit = 500, offset = 0 } = {}) => ({
      items: records.slice(offset, offset + limit),
      totalGroups: records.length,
      unreadGroups: records.filter((r) => !r.read).length,
      hasMore: offset + limit < records.length,
    }),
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
  const recordsRef = useRef<ErrorRecord[]>([]);
  const unreadRef = useRef(0);
  const totalRef = useRef(0);

  const publish = useCallback((
    nextRecords: ErrorRecord[],
    nextUnread: number,
    nextTotal: number,
  ) => {
    recordsRef.current = nextRecords;
    unreadRef.current = Math.max(0, nextUnread);
    totalRef.current = Math.max(nextRecords.length, nextTotal);
    setRecords(nextRecords);
    setUnreadGroups(unreadRef.current);
    setTotalGroups(totalRef.current);
  }, []);

  const applyServerRecord = useCallback((incoming: ErrorRecord, opts: { announce?: boolean } = {}) => {
    const result = mergeRecords(recordsRef.current, incoming);
    let unread = unreadRef.current;
    let total = totalRef.current;
    if (result.added) {
      total += 1;
      if (!incoming.read) unread += 1;
    } else if (result.previous && result.previous.read !== incoming.read) {
      unread += incoming.read ? -1 : 1;
    }
    publish(result.records, unread, total);
    setToast((cur) => {
      const matches = cur && (cur.id === incoming.id || groupKey(cur) === groupKey(incoming)
        || (incoming.clientRequestId !== undefined && cur.clientRequestId === incoming.clientRequestId));
      if (matches) return incoming;
      if ((opts.announce ?? true) && result.added && !incoming.read) return incoming;
      return cur;
    });
  }, [publish]);

  useEffect(() => {
    let cancelled = false;
    const applyLoaded = (list: ErrorRecord[], pageUnread?: number, pageTotal?: number, pageHasMore?: boolean) => {
      if (cancelled) return;
      const merged = [...recordsRef.current];
      for (const rec of list) {
        const result = mergeRecords(merged, rec);
        if (result.added) merged.unshift(rec);
        else merged.splice(0, merged.length, ...result.records);
      }
      const unread = pageUnread ?? merged.filter((r) => !r.read).length;
      const total = pageTotal ?? merged.length;
      publish(merged, unread, total);
      setHasMore(pageHasMore === true);
    };
    store.loadPage({ limit: 500 }).then((page) => applyLoaded(page.items, page.unreadGroups, page.totalGroups, page.hasMore)).catch(() => {});
    const off = store.subscribe?.((record) => applyServerRecord(record, { announce: true }));
    return () => { cancelled = true; off?.(); };
  }, [store, applyServerRecord, publish]);

  const reportError = useCallback((message: string, opts?: { source?: string; id?: string; errorCode?: string; component?: string }) => {
    const optimistic: ErrorRecord = {
      id: opts?.id ?? makeId(),
      clientRequestId: opts?.id ?? makeId(),
      message,
      source: opts?.source ?? '通用智能体',
      createdAt: Date.now(),
      read: false,
      ...(opts?.errorCode ? { errorCode: opts.errorCode } : {}),
      ...(opts?.component ? { component: opts.component } : {}),
    };
    const existing = recordsRef.current.find((r) => r.id === optimistic.id);
    if (!existing) {
      publish([optimistic, ...recordsRef.current], unreadRef.current + 1, totalRef.current + 1);
      setToast(optimistic);
    }
    store.append(optimistic).then((authoritative) => {
      // 兼容旧测试 mock 返回空占位：只有带回真实消息/指纹的权威记录才替换乐观行。
      if (!authoritative || (!authoritative.message && !authoritative.fingerprint)) return;
      // 主进程聚合记录为唯一真相：按 fingerprint/id/clientRequestId 替换乐观临时行，不双行/双计数。
      const before = recordsRef.current;
      const temp = before.find((r) => r.id === optimistic.id && !r.fingerprint);
      const otherExisting = before.find((r) => r !== temp
        && (groupKey(r) === groupKey(authoritative) || r.id === authoritative.id));
      const remaining = temp ? before.filter((r) => r !== temp) : before;
      const merged = mergeRecords(remaining, authoritative);
      let unread = unreadRef.current - (temp && !temp.read ? 1 : 0);
      if (otherExisting) {
        if (otherExisting.read !== authoritative.read) unread += authoritative.read ? -1 : 1;
      } else if (!authoritative.read) {
        unread += 1;
      }
      const total = Math.max(merged.records.length, totalRef.current - (temp ? 1 : 0) + (otherExisting ? 0 : 1));
      publish(merged.records, unread, total);
      const recurring = (authoritative.occurrences ?? 1) > 1;
      setToast((cur) => {
        if (cur?.id === optimistic.id || cur?.id === authoritative.id) return recurring ? null : authoritative;
        return cur;
      });
    }).catch(() => {});
  }, [store, publish]);

  const dismissToast = useCallback((id: string) => {
    setToast((cur) => (cur?.id === id ? null : cur));
  }, []);

  const clearOne = useCallback((id: string) => {
    const target = recordsRef.current.find((r) => r.id === id);
    if (!target) return;
    const next = recordsRef.current.filter((r) => r.id !== id);
    publish(next, unreadRef.current - (target.read ? 0 : 1), totalRef.current - 1);
    store.clearOne(id).catch(() => {});
  }, [store, publish]);

  const clearAll = useCallback(() => {
    publish([], 0, 0);
    setHasMore(false);
    setToast(null);
    store.clearAll().catch(() => {});
  }, [store, publish]);

  const loadMore = useCallback(() => {
    if (!hasMore) return;
    store.loadPage({ limit: 500, offset: recordsRef.current.length }).then((page) => {
      const merged = [...recordsRef.current];
      for (const rec of page.items) {
        const result = mergeRecords(merged, rec);
        merged.splice(0, merged.length, ...result.records);
      }
      publish(merged, page.unreadGroups, page.totalGroups);
      setHasMore(page.hasMore);
    }).catch(() => {});
  }, [hasMore, store, publish]);

  const markAllRead = useCallback(() => {
    const next = recordsRef.current.map((r) => (r.read ? r : { ...r, read: true }));
    publish(next, 0, totalRef.current);
    store.markAllRead().catch(() => {});
  }, [store, publish]);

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

function copyProblemCode(code: string): void {
  try {
    void navigator.clipboard?.writeText(code);
  } catch {
    // 剪贴板不可用时仍显示编号供手动选中复制。
  }
}

export function ErrorCenterPanel() {
  const { records, unreadCount, clearOne, clearAll, markAllRead, hasMore, loadMore } = useErrors();
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const toggle = (key: string) => setExpanded((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });

  return (
    <div className="ui-error-center">
      <div className="ui-error-center-actions">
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
                      <button
                        type="button"
                        className="ui-error-problem-code-btn"
                        data-testid="error-problem-code"
                        title="复制问题编号"
                        onClick={() => r.problemCode && copyProblemCode(r.problemCode)}
                      >
                        {r.problemCode}
                      </button>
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
