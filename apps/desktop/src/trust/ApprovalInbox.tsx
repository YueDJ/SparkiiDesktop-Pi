import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Proposal } from '@sparkii/approval';
import type { SparkiiApi } from '../types/sparkii-api.js';

export type ApprovalDecisionResult =
  | { ok: true; status: 'approved' | 'denied' }
  | { ok: false; status: 'expired' | 'failed'; error: { code: string; message: string } };

interface InboxValue {
  proposals: ReadonlyMap<string, Proposal>;
  claimed: ReadonlySet<string>;
  claim(id: string): void;
  release(id: string): void;
  decide(
    id: string,
    approved: boolean,
    note?: string,
    scope?: 'once' | 'session' | 'trust-dir',
  ): Promise<ApprovalDecisionResult>;
  decideMany(ids: string[], approved: boolean, note?: string): Promise<{ ok: boolean; decided: number; skipped: number }>;
  onDecided(cb: () => void): () => void;
}

const InboxContext = createContext<InboxValue | null>(null);

function isPendingProposal(value: unknown): value is Proposal {
  if (!value || typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  return typeof rec.id === 'string'
    && typeof rec.requestId === 'string'
    && typeof rec.sessionId === 'string'
    && rec.status === 'pending';
}

export function ApprovalInboxProvider({ api, children }: { api: SparkiiApi; children: ReactNode }) {
  const [proposals, setProposals] = useState<Map<string, Proposal>>(new Map());
  const [claimed, setClaimed] = useState<Set<string>>(new Set());
  const decidedCbs = useRef(new Set<() => void>());

  const refresh = useCallback(async () => {
    const list = (await api.listPendingApprovals()) as unknown[];
    const next = new Map<string, Proposal>();
    for (const item of list) {
      if (isPendingProposal(item)) next.set(item.id, item);
    }
    setProposals(next);
  }, [api]);

  useEffect(() => {
    void refresh();
    return api.on('approval', (raw: unknown) => {
      if (!isPendingProposal(raw)) {
        const id = (raw as Record<string, unknown> | undefined)?.id;
        if (typeof id === 'string') {
          setProposals((prev) => {
            if (!prev.has(id)) return prev;
            const next = new Map(prev);
            next.delete(id);
            return next;
          });
          setClaimed((prev) => {
            if (!prev.has(id)) return prev;
            const next = new Set(prev);
            next.delete(id);
            return next;
          });
        }
        return;
      }
      setProposals((prev) => {
        const next = new Map(prev);
        next.set(raw.id, raw);
        return next;
      });
    });
  }, [refresh, api]);

  const claim = useCallback((id: string) => {
    setClaimed((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  }, []);

  const release = useCallback((id: string) => {
    setClaimed((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }, []);

  const onDecided = useCallback((cb: () => void) => {
    decidedCbs.current.add(cb);
    return () => { decidedCbs.current.delete(cb); };
  }, []);

  const decide = useCallback(async (
    id: string,
    approved: boolean,
    note?: string,
    scope?: 'once' | 'session' | 'trust-dir',
  ): Promise<ApprovalDecisionResult> => {
    try {
      await api.decideApproval(id, approved, note, scope);
      // 只有决定真正落盘成功才把卡片从列表移走；失败时保留原位，由卡片显示错误与重试。
      setProposals((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Map(prev);
        next.delete(id);
        return next;
      });
      for (const cb of decidedCbs.current) cb();
      return { ok: true, status: approved ? 'approved' : 'denied' };
    } catch (e) {
      const err = e as Error;
      return { ok: false, status: 'failed', error: { code: err.name, message: err.message } };
    }
  }, [api]);

  const decideMany = useCallback(async (ids: string[], approved: boolean, note?: string) => {
    const batch = (api as unknown as {
      decideApprovalsBatch?: (ids: string[], approved: boolean, note?: string) => Promise<{
        ok: true; results: Array<{ id: string; status: string }>; decided: number; skippedHighRisk: number; skippedRequiresIndividual?: number;
      }>;
    }).decideApprovalsBatch;
    if (typeof batch === 'function') {
      try {
        const res = await batch.call(api, ids, approved, note);
        // 仅移除真正已决（approved/denied）的提案；skipped（高风险/requireApproval/已失效）保留在本地等待逐条处理。
        const removed = new Set(
          (res?.results ?? [])
            .filter((item) => item.status === 'approved' || item.status === 'denied')
            .map((item) => item.id),
        );
        for (const id of ids) {
          if (!res?.results) removed.add(id); // 兼容旧 mock 未返回 results
        }
        setProposals((prev) => {
          const next = new Map(prev);
          let changed = false;
          for (const id of removed) {
            if (next.delete(id)) changed = true;
          }
          return changed ? next : prev;
        });
        for (const cb of decidedCbs.current) cb();
        return {
          ok: true,
          decided: res?.decided ?? removed.size,
          skipped: (res?.skippedHighRisk ?? 0) + (res?.skippedRequiresIndividual ?? 0),
        };
      } catch (e) {
        return { ok: false, decided: 0, skipped: 0 };
      }
    }
    let decided = 0;
    for (const id of ids) {
      const res = await decide(id, approved, note);
      if (res.ok) decided += 1;
    }
    return { ok: true, decided, skipped: ids.length - decided };
  }, [api, decide]);

  const value = useMemo<InboxValue>(() => ({
    proposals,
    claimed,
    claim,
    release,
    decide,
    decideMany,
    onDecided,
  }), [proposals, claimed, claim, release, decide, decideMany, onDecided]);

  return <InboxContext.Provider value={value}>{children}</InboxContext.Provider>;
}

export function useApprovalInbox(): InboxValue {
  const value = useContext(InboxContext);
  if (!value) throw new Error('useApprovalInbox must be used within ApprovalInboxProvider');
  return value;
}

/** 设置页等可选嵌入点：不在审批 Provider 内时返回 null，不破坏独立渲染/测试。 */
export function useOptionalApprovalInbox(): InboxValue | null {
  return useContext(InboxContext);
}

export function useSessionApprovals(sessionId: string | null) {
  const { proposals, decide } = useApprovalInbox();
  const waiting = useMemo(() => {
    if (sessionId == null) return [];
    return [...proposals.values()].filter((p) =>
      p.sessionId === sessionId && p.status === 'pending' && p.risk !== 'high-risk',
    );
  }, [proposals, sessionId]);
  return {
    waiting,
    approve: (id: string, opts?: { note?: string }) => decide(id, true, opts?.note),
    reject: (id: string, opts?: { note?: string }) => decide(id, false, opts?.note),
  };
}
