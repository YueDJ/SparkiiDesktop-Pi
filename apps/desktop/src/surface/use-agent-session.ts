import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentSession, SessionEntry } from './contract.js';
import { applySurfaceEvent, deriveWorkflowTimeline, extractWorkflowResult } from './normalize.js';
import { applySnapshotThenBuffer, shouldRebuildOnCompaction, type SessionSnapshot } from './open-session.js';

const EMPTY: AgentSession = { entries: [], streaming: false, status: 'idle', meta: { currentStep: null } };

function withWorkflowFromEntries(
  session: AgentSession,
  entries: SessionEntry[],
  extra: Partial<AgentSession> = {},
): AgentSession {
  const timeline = deriveWorkflowTimeline(entries);
  return {
    ...session,
    ...extra,
    entries,
    status: timeline.status,
    result: extractWorkflowResult(entries),
    meta: {
      ...session.meta,
      ...extra.meta,
      currentStep: timeline.step ?? extra.meta?.currentStep ?? session.meta.currentStep,
    },
  };
}

function normalizeInputs(res: any): Array<{ path: string; name?: string; missing?: boolean }> | undefined {
  if (Array.isArray(res?.inputs)) {
    return res.inputs.map((i: any) => typeof i === 'string'
      ? { path: i }
      : {
          path: String(i?.path ?? ''),
          name: typeof i?.name === 'string' ? i.name : undefined,
          ...(i?.missing ? { missing: true } : {}),
        });
  }
  if (Array.isArray(res?.documents)) {
    return res.documents.map((i: any) => (typeof i === 'string' ? { path: i } : { path: String(i?.path ?? '') }));
  }
  return undefined;
}

/**
 * 一条会话只有一条数据面：先订阅、把事件缓冲住，再取一次快照，铺底那一下把快照和缓冲一起画上。
 *
 * `mode` 不在依赖里：从历史打开再续问不重开会话，否则新快照会把已画内容整表覆盖。
 *
 * 快照失败不再伪装成空会话：上一次成功快照原样留在屏上，`error` 给出原因，`retry()` 重开；
 * 失败期间到达的事件继续进缓冲（generation 判定丢弃过期响应），重试成功后按序回放。
 */
export function useAgentSession(agentId: string, sessionId: string | null, _mode: 'live' | 'history'): AgentSession {
  const [session, setSession] = useState<AgentSession>(EMPTY);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadedSessionId, setLoadedSessionId] = useState<string | null>(null);
  const generationRef = useRef(0);
  const retryRef = useRef<(() => void) | null>(null);
  // 同一条会话的重开（压缩）沿用旧 meta；切到另一条会话时快照是全新的，从 EMPTY 铺底。
  const loadedSessionIdRef = useRef<string | null>(null);

  const retry = useCallback(() => { retryRef.current?.(); }, []);

  useEffect(() => {
    if (!sessionId) {
      loadedSessionIdRef.current = null;
      retryRef.current = null;
      setSession(EMPTY);
      setLoadedSessionId(null);
      setLoading(false);
      setError(null);
      return;
    }

    const api = (window as any).sparkii;
    let disposed = false;
    const continuation = loadedSessionIdRef.current === sessionId;
    // 非 null 表示还在等快照（或上次失败等待重试）：这段时间事件只进缓冲，不画时间线。
    let buffer: unknown[] | null = [];

    const open = () => {
      const generation = ++generationRef.current;
      // 上一次已经铺底成功（或没有待重放的事件）才从空缓冲开始；失败/等待中的缓冲要保留。
      if (buffer === null) buffer = [];
      setLoading(true);
      setError(null);
      const snapshot = api?.openChatSession?.(sessionId);
      if (!snapshot?.then) {
        buffer = null;
        loadedSessionIdRef.current = sessionId;
        setLoadedSessionId(sessionId);
        setLoading(false);
        return;
      }
      snapshot.then((res: SessionSnapshot & Record<string, unknown>) => {
        if (disposed || generation !== generationRef.current) return; // 快照和它的缓冲一起丢
        const pending = buffer ?? [];
        buffer = null;
        loadedSessionIdRef.current = sessionId;
        setLoadedSessionId(sessionId);
        setLoading(false);
        setError(null);
        const entries = applySnapshotThenBuffer(res ?? {}, pending);
        const inputs = normalizeInputs(res);
        const snapshot = res as { workspacePath?: unknown; workspaceKind?: unknown };
        const workspacePath = typeof snapshot.workspacePath === 'string' ? snapshot.workspacePath : undefined;
        const workspaceKind = snapshot.workspaceKind === 'user' || snapshot.workspaceKind === 'auto'
          ? snapshot.workspaceKind
          : undefined;
        setSession((s) => withWorkflowFromEntries(continuation ? s : EMPTY, entries, {
          streaming: Boolean(res?.streaming),
          meta: {
            ...(continuation ? s.meta : EMPTY.meta),
            currentStep: (res as any)?.currentStep ?? null,
            inputs: inputs ?? (continuation ? s.meta.inputs : undefined),
            ...(workspacePath !== undefined ? { workspacePath } : {}),
            ...(workspaceKind !== undefined ? { workspaceKind } : {}),
          },
        }));
      }).catch((e: unknown) => {
        if (disposed || generation !== generationRef.current) return;
        // 不清空已画内容，也不放开缓冲：保住上一次成功快照，等 retry 时按序回放。
        setLoading(false);
        const message = e instanceof Error ? e.message : typeof e === 'string' ? e : '';
        setError(message || '会话读取失败');
      });
    };

    retryRef.current = open;

    // 先听后取：订阅必须早于 openChatSession，否则起步那几拍会掉。
    const offChat = api?.on?.('chat-event', (p: any) => {
      if (p?.sessionId !== sessionId) return;
      if (p?.type === 'session_unbound') {
        // 进程卸下了，转圈停掉，但已画的时间线留着。
        setSession((s) => (s.streaming ? { ...s, streaming: false } : s));
        return;
      }
      if (shouldRebuildOnCompaction(p)) {
        open();
        return;
      }
      if (buffer) {
        buffer.push(p);
        return;
      }
      setSession((s) => {
        const entries = applySurfaceEvent(s.entries, p);
        let streaming = s.streaming;
        if (p?.type === 'agent_start') streaming = true;
        else if (p?.type === 'agent_end' || p?.type === 'agent_settled') streaming = false;
        return withWorkflowFromEntries(s, entries, { streaming });
      });
    });

    open();

    return () => {
      disposed = true;
      generationRef.current += 1;
      offChat?.();
      if (retryRef.current === open) retryRef.current = null;
    };
  }, [agentId, sessionId]);

  return { ...session, loading, error, retry, loadedSessionId };
}
