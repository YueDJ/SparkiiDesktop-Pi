import { useEffect, useRef, useState } from 'react';
import { ChatMessage, Markdown } from '@sparkii/ui';
import { StandardChatSurface, type StandardChatProps } from '../../../src/surface/standard-chat.js';
import {
  KnowledgeDatasetPicker,
  loadRagDatasets,
  type RagDatasetLoadState,
} from '../../../src/surface/KnowledgeDatasetPicker.js';
import {
  KnowledgeAnswerBubble,
  parseKnowledgeTurn,
  RAG_REFUSE_TEXT,
} from '../../../src/surface/knowledge-citations.js';
import { decideTitle, firstAssistantProvider, firstAssistantText, firstUserText, placeholderOf } from '../../general/surface/title.js';
import { stripDoneSentinelsForProvider } from '@sparkii/ui/trailing-sentinel';
import type { KnowledgeSelection } from '../../../electron/preload/api-types.js';
import type { SparkiiApi } from '../../../src/types/sparkii-api.js';

function sparkiiApi(): SparkiiApi {
  return ((window as unknown as { sparkii?: SparkiiApi }).sparkii ?? {}) as SparkiiApi;
}

function defaultSelection(
  agentId: string,
  settings: unknown,
  datasets: Array<{ id: string }>,
): KnowledgeSelection {
  const rag = (settings as { rag?: { bindings?: Array<{ agentId?: string; defaultDatasetId?: string }> } } | null)?.rag;
  const bindings = Array.isArray(rag?.bindings) ? rag.bindings : [];
  const defaultId = bindings.find((b) => b.agentId === agentId)?.defaultDatasetId;
  const allowed = new Set(datasets.map((d) => d.id));
  const id = defaultId && allowed.has(defaultId) ? defaultId : datasets[0]?.id;
  return id ? { mode: 'ids', datasetIds: [id] } : { mode: 'ids', datasetIds: [] };
}

export default function KnowledgeQaSurface(props: StandardChatProps) {
  const api = props.api ?? sparkiiApi();
  const { agent, sessionId, session, title } = props;
  const sessionKey = sessionId ?? `draft:${agent.id}`;
  const [bySession, setBySession] = useState<Record<string, KnowledgeSelection>>({});
  const [resolvedDefault, setResolvedDefault] = useState<KnowledgeSelection | null>(null);
  const [datasetLoad, setDatasetLoad] = useState<RagDatasetLoadState>({ status: 'loading' });
  const [datasetReload, setDatasetReload] = useState(0);
  const [openDocState, setOpenDocState] = useState<{
    entryId: string;
    docKey: string;
    status: 'loading' | 'ok' | 'error';
    message?: string;
  } | null>(null);
  const prevSessionId = useRef(sessionId);
  const lastDecisionKey = useRef('');
  const selectionReadbacks = useRef<Map<string, Promise<KnowledgeSelection | null>>>(new Map());

  const readSavedSelection = (id: string): Promise<KnowledgeSelection | null> => {
    const cached = selectionReadbacks.current.get(id);
    if (cached) return cached;
    const raw = api.getSessionKnowledge?.(id);
    const pending = raw
      ? Promise.resolve(raw).then((result) => (result && result.ok ? result.selection ?? null : null)).catch(() => null)
      : Promise.resolve(null);
    selectionReadbacks.current.set(id, pending);
    return pending;
  };

  useEffect(() => {
    if (!sessionId) return;
    if (session.loadedSessionId !== undefined && session.loadedSessionId !== sessionId) return;
    const user = firstUserText(session.entries);
    const assistant = firstAssistantText(session.entries);
    const assistantProvider = firstAssistantProvider(session.entries);
    const decision = decideTitle({
      currentTitle: title,
      firstUserText: user,
      firstAssistantText: assistant,
    });
    if (decision.action === 'none') return;
    const key = `${sessionId}:${decision.action}:${decision.action === 'placeholder' ? decision.title : decision.prompt}`;
    if (lastDecisionKey.current === key) return;
    lastDecisionKey.current = key;

    if (decision.action === 'placeholder') {
      void api.setChatTitle?.(sessionId, decision.title, 'agent');
      return;
    }

    void (async () => {
      const result = await api.completeText?.(sessionId, decision.prompt);
      const next = stripDoneSentinelsForProvider(String(result?.text ?? ''), result?.provider ?? assistantProvider).trim().slice(0, 20);
      if (!result?.ok || !next) return;
      await api.setChatTitle?.(sessionId, next, 'agent');
    })();
  }, [sessionId, session.entries, title, api]);

  // 知识库列表只在这里读一次：默认选库与顶栏选库器共享同一份三态结果（loading/ok/error）。
  useEffect(() => {
    let cancelled = false;
    setDatasetLoad({ status: 'loading' });
    void Promise.all([
      loadRagDatasets(api),
      Promise.resolve(api.getSettings?.()).catch(() => ({})),
    ]).then(([listed, settings]) => {
      if (cancelled) return;
      setDatasetLoad(listed);
      const datasets = listed.status === 'ok' ? listed.datasets : [];
      setResolvedDefault(defaultSelection(agent.id, settings, datasets));
    }).catch((reason: unknown) => {
      if (cancelled) return;
      const detail = reason instanceof Error && reason.message
        ? reason.message
        : (reason ? String(reason) : '');
      setDatasetLoad({ status: 'error', error: detail || '知识库服务未连接' });
      setResolvedDefault({ mode: 'ids', datasetIds: [] });
    });
    return () => { cancelled = true; };
  }, [api, agent.id, datasetReload]);

  // 重挂载/打开历史会话时从主进程回读该会话保存的选库，避免 picker 回落默认库后
  // 追问把会话 selection 改写错库。
  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    void readSavedSelection(sessionId).then((saved) => {
      if (cancelled || !saved) return;
      setBySession((prev) => (prev[sessionId] ? prev : { ...prev, [sessionId]: saved }));
    });
    return () => { cancelled = true; };
  }, [api, sessionId]);

  useEffect(() => {
    const prev = prevSessionId.current;
    prevSessionId.current = sessionId;
    if (prev && !sessionId) {
      const draftKey = `draft:${agent.id}`;
      setBySession((prevMap) => {
        if (!(draftKey in prevMap)) return prevMap;
        const next = { ...prevMap };
        delete next[draftKey];
        return next;
      });
    }
  }, [sessionId, agent.id]);

  const selection = bySession[sessionKey] ?? resolvedDefault ?? { mode: 'ids', datasetIds: [] };
  const picker = agent.knowledge?.picker === 'session';

  return (
    <StandardChatSurface
      {...props}
      api={api}
      emptyCopy={{
        heading: agent.name,
        body: '可以询问制度条款。回答依据知识库检索结果。',
        hint: '开始提问，回答将依据知识库检索结果。',
      }}
      hideWorkspace
      hideToolNames={['knowledge.search', 'knowledge_search']}
      composerSkills={null}
      onSessionCreated={(id, text) => {
        setBySession((prev) => {
          const draftKey = `draft:${agent.id}`;
          const draft = prev[draftKey];
          if (!draft) return prev;
          return { ...prev, [id]: draft };
        });
        void api.setChatTitle?.(id, placeholderOf(text), 'agent');
        props.onSessionCreated?.(id, text);
      }}
      toolbarExtra={picker ? (
        <KnowledgeDatasetPicker
          api={api}
          value={selection}
          state={datasetLoad}
          onRetry={() => setDatasetReload((value) => value + 1)}
          onChange={(next) => {
            setBySession((prev) => ({ ...prev, [sessionKey]: next }));
            void api.setSessionKnowledge?.(sessionKey, next);
          }}
        />
      ) : undefined}
      onBeforeSend={async () => {
        const key = sessionId ?? `draft:${agent.id}`;
        // 回读未完成时不能抢先用默认库写回并覆盖已保存选库：先 await 会话选库恢复。
        const saved = sessionId && !bySession[key] ? await readSavedSelection(sessionId) : null;
        const current = bySession[key] ?? saved ?? resolvedDefault;
        if (!current || (current.mode === 'ids' && current.datasetIds.length === 0)) {
          if (datasetLoad.status === 'error') {
            throw new Error(`知识库平台不可用：知识库列表读取失败（${datasetLoad.error}），请稍后重试或检查平台连接`);
          }
          if (datasetLoad.status === 'loading') {
            throw new Error('知识库列表尚未读取完成，请稍后重试');
          }
          if (datasetLoad.datasets.length === 0) {
            throw new Error('暂无可用知识库，请先在设置 → 知识与数据中连接或创建知识库');
          }
          throw new Error('请选择知识库');
        }
        const result = await api.setSessionKnowledge?.(key, current);
        if (result && result.ok === false) throw new Error(result.error ?? '选库失败');
      }}
      renderAssistantMessage={({ entry, following }) => {
        const turn = following.map(parseKnowledgeTurn).find((item) => item !== null) ?? null;
        if (turn?.refused) {
          return <ChatMessage role="assistant" text={turn.text ?? RAG_REFUSE_TEXT} />;
        }
        if (turn && !turn.refused) {
          return (
            <KnowledgeAnswerBubble
              text={entry.text}
              thinking={entry.thinking}
              streaming={entry.streaming}
              documents={turn.documents}
              citations={turn.citations}
              openState={openDocState?.entryId === entry.id ? openDocState : null}
              onOpenDocument={(doc) => {
                const docKey = `${doc.backend ?? 'sparkiirag'}:${doc.datasetId}:${doc.documentId}`;
                setOpenDocState({ entryId: entry.id, docKey, status: 'loading' });
                const request = api.openRagDocument?.({
                  backend: doc.backend,
                  datasetId: doc.datasetId,
                  documentId: doc.documentId,
                  fileName: doc.documentName,
                });
                if (!request) {
                  setOpenDocState({ entryId: entry.id, docKey, status: 'error', message: '当前版本不支持打开原文' });
                  return;
                }
                void Promise.resolve(request).then((res) => {
                  if (!res?.ok) {
                    setOpenDocState({
                      entryId: entry.id,
                      docKey,
                      status: 'error',
                      message: res?.error || '无法打开原文',
                    });
                    return;
                  }
                  setOpenDocState({ entryId: entry.id, docKey, status: 'ok' });
                }).catch((reason: unknown) => {
                  setOpenDocState({
                    entryId: entry.id,
                    docKey,
                    status: 'error',
                    message: reason instanceof Error && reason.message ? reason.message : String(reason),
                  });
                });
              }}
            />
          );
        }
        if (!turn && !entry.text.trim() && !(entry.thinking ?? '').trim()) return null;
        return (
          <ChatMessage role="assistant" text={entry.text} thinking={entry.thinking} streaming={entry.streaming}>
            <Markdown text={entry.text} />
          </ChatMessage>
        );
      }}
      renderCustomEntry={(entry) => {
        const turn = parseKnowledgeTurn(entry);
        if (turn?.refused) return <ChatMessage role="assistant" text={turn.text ?? RAG_REFUSE_TEXT} />;
        return null;
      }}
    />
  );
}
