/**
 * Bid-writing conversation wrapper.
 *
 * Physical isolation: this wrapper renders the forked `standard-chat-bid.tsx`
 * (never src/surface/standard-chat.tsx) and owns a bid-local two-phase title
 * policy in `title.ts`. Changes here cannot affect general chat or workflow.
 */
import { useEffect, useRef } from 'react';
import { StandardChatSurface, type StandardChatProps } from './standard-chat-bid.js';
import type { SparkiiApi } from '../../../src/types/sparkii-api.js';
import { decideTitle, firstAssistantProvider, firstAssistantText, firstUserText, placeholderOf } from './title.js';
import { stripDoneSentinelsForProvider } from '../../../shared/trailing-sentinel.js';

function sparkiiApi(): SparkiiApi {
  return ((window as unknown as { sparkii?: SparkiiApi }).sparkii ?? {}) as SparkiiApi;
}

export default function BidChatSurface(props: StandardChatProps) {
  const { sessionId, session, title, api: apiOverride } = props;
  const lastDecisionKey = useRef('');
  // 切会话后的第一帧，props.session.entries 还是上一条会话的：useAgentSession 是在
  // effect 里才把 session 清空的，所以「新 sessionId + 旧 entries」这一帧真实存在。
  // 拿它去起标题就是串台 —— 新建的对话会被安上前一条对话的首条消息（再传给对话记录），
  // 用户看到两条对话同一个名字。所以先记下这一批（属于别人的）entries，不发言。
  const staleEntries = useRef<{ sessionId: string; entries: unknown } | null>(null);

  // Two-phase title, parallel to general chat but on the bid-local copy.
  // A project session already carries project.json.name as its title, so the
  // decision is normally 'none' and the project name is never overwritten.
  useEffect(() => {
    if (!sessionId) return;
    const seen = staleEntries.current;
    if (!seen || seen.sessionId !== sessionId) {
      staleEntries.current = { sessionId, entries: session.entries };
      return;
    }
    // entries 还是切换那一帧的那批（等价于没读到本会话的内容）→ 不拿它起标题。
    if (seen.entries === session.entries) return;
    const assistantProvider = firstAssistantProvider(session.entries);
    const decision = decideTitle({
      currentTitle: title,
      firstUserText: firstUserText(session.entries),
      firstAssistantText: firstAssistantText(session.entries),
    });
    if (decision.action === 'none') return;
    const key = `${sessionId}:${decision.action}:${decision.action === 'placeholder' ? decision.title : decision.prompt}`;
    if (lastDecisionKey.current === key) return;
    lastDecisionKey.current = key;

    const api = apiOverride ?? sparkiiApi();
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
  }, [sessionId, session.entries, title, apiOverride]);

  const onSessionCreated = (id: string, userText: string) => {
    props.onSessionCreated?.(id, userText);
    void (async () => {
      const api = apiOverride ?? sparkiiApi();
      let projectName: string | undefined;
      try {
        const record = await api.getChatSession?.(id) as { workspacePath?: string } | null | undefined;
        if (record?.workspacePath) {
          const read = await api.workspaceRead?.({ sessionId: id, path: 'project.json' });
          if (read?.ok && typeof read.content === 'string') {
            const parsed = JSON.parse(read.content) as { name?: unknown };
            if (typeof parsed?.name === 'string' && parsed.name.trim()) projectName = parsed.name.trim();
          }
        }
      } catch { /* keep the local placeholder */ }
      void api.setChatTitle?.(id, projectName ?? placeholderOf(userText), 'agent');
    })();
  };

  return <StandardChatSurface {...props} onSessionCreated={onSessionCreated} />;
}
