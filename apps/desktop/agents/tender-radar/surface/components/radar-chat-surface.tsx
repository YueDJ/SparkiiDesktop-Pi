/**
 * FORKED 2026-11-30 from src/surface/standard-chat.tsx @ 81f5b43 (platform chat).
 * Physical copy for the tender-radar agent: do not import the shared platform
 * component here. The tender-radar owner decides when to sync platform fixes.
 *
 * FORKED-FROM: src/surface/standard-chat.tsx @ 81f5b43
 * FORKED-AT: 2026-11-30
 * COUNTERPART: agents/bid-writing/surface/standard-chat-bid.tsx
 * OWNER: tender-radar
 * LAST-SYNCED: 2026-12-01
 * ALLOWED-PARAMS: contextMarkers, detailLevel, disableSendReason, draft, emptySessionView, headerExtra, hideAttachments, hideSessionHeader, onDetailLevelChange, renderAssistantMessage, sanitizeOutgoing, suggestions
 * （上面六个键由 test/chat-fork-allowlist.test.ts 校验：ALLOWED-PARAMS 必须与白名单里
 *  passedBy=radar|bid 的那组 prop 一致，所以这条注释不会烂成过期的自由文本。）
 *
 * Sync rule: when the platform chat gains a capability the radar panel needs (composer
 * controls, approval UI), port it here deliberately and add a test; never re-import the
 * platform component. Permission mode selection is retired in P0 and must not be forked
 * here. Radar-specific additions: hideAttachments (the agent has no file
 * tools), disableSendReason (mock mode), sanitizeOutgoing (contact redaction),
 * suggestions (empty-state prompts) and hideSessionHeader (the host draws its own header).
 * 允许存在但只有对侧接线的 prop（headerExtra / permissionMode / draft / emptySessionView /
 * renderAssistantMessage）以 ALLOWED-PARAMS 与白名单为准，不在注释里重描述。
 *
 * Synced 2026-12-01 from main @ 47d8e50: send feedback (prompt_error / 没模型 / 预检拒绝不再
 * 静默，复用 src/surface/send-feedback.ts，不另抄一份文案) and the chat-header detail level
 * switcher + the folded tool-call summary that keeps minimal mode auditable.
 * 雷达面板自己画头部（hideSessionHeader），所以那里的档位入口仍由宿主 index.tsx 决定。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { WheelEvent as ReactWheelEvent } from 'react';
import type { AgentSurfaceProps, CustomSessionEntry, SessionEntry } from '../../../../src/surface/contract.js';
import type { ChatAttachment, SparkiiApi } from '../../../../src/types/sparkii-api.js';
import { toolLabel } from './tool-labels.js';
import {
  Button,
  ChatComposer,
  ChatDetailLevelMenu,
  ToolCallSummary,
  useErrors,
  THINKING_LEVELS,
  DEFAULT_CHAT_DETAIL_LEVEL,
  isChatDetailLevel,
  isFoldedToolCall,
  isRecoveredAssistantFailure,
  shouldShowEntry,
  saveChatDetailLevel,
  type ChatEntry,
  type ChatDetailLevel,
  type ComposerAttachment,
  type ComposerSendOutcome,
} from '@sparkii/ui';
import {
  MODEL_NOTICE,
  RETRY_NOTICE,
  hasConfiguredModel,
  noticeForPromptError,
  noticeForPromptResult,
  type SendNotice,
} from '../../../../src/surface/send-feedback.js';
import {
  compatibilityIndex,
  modelRequirementNotice,
  type ModelCompatibilityInfo,
  type ModelNotice,
} from '../../../../src/surface/model-capability-notice.js';
import {
  AssistantRow,
  EventRow,
  FoldedToolCard,
  ToolRow,
  UserRow,
  type AssistantChatEntry,
  type ToolChatEntry,
} from '../../../../src/surface/chat-timeline-rows.js';
import { createFollowingCustomsIndex, type FollowingCustomsIndex } from '../../../../src/surface/chat-following-customs.js';
import { ChatErrorBanner } from '../../../../src/surface/chat-error-banner.js';
import { useSessionErrorDismissals } from '../../../../src/surface/session-error-dismissals.js';

export type ChatSuggestion = string | { label: string; prompt: string; skill?: string };

export type StandardChatProps = AgentSurfaceProps & {
  api?: SparkiiApi;
  active?: boolean;
  draft?: boolean;
  onSessionCreated?(sessionId: string, userText: string): void;
  renderApprovalCard?(entry: Extract<SessionEntry, { kind: 'tool' }>): ReactNode;
  hideWorkspace?: boolean;
  onBeforeSend?(): Promise<void>;
  emptyCopy?: { heading?: string; body?: string; hint?: string };
  /** 附加到每次 promptSession 的 context（如 allowDegradedKnowledge），与内置字段合并。 */
  promptOptions?: Record<string, unknown>;
  renderAssistantMessage?(args: {
    entry: AssistantChatEntry;
    following: CustomSessionEntry[];
  }): ReactNode;
  /** 宿主自绘整块头部时用 hideSessionHeader；这个插槽是给内建头部塞零散控件用的（标书塞「新建对话」）。 */
  headerExtra?: ReactNode;
  /** The radar agent has no filesystem tools, so uploading files would go nowhere. */
  hideAttachments?: boolean;
  /** Mock / unconfigured mode: composer stays visible but cannot send. */
  disableSendReason?: string;
  /** Applied to every outgoing prompt (contact redaction). */
  sanitizeOutgoing?(text: string): string;
  /** 快捷建议：纯文本，或与技能绑定的 { label, prompt, skill } —— prompt 带 `/skill` 前缀以便时间线显示技能 chip。 */
  suggestions?: ChatSuggestion[];
  /** 界面分隔行（上下文切换）：afterEntryId 之后插一行，只活在渲染树里。 */
  contextMarkers?: Array<{ id: string; afterEntryId: string | null; label: string }>;
  /** Hide the built-in title header when the host renders its own. */
  hideSessionHeader?: boolean;
  /** 新建会话时随首个 prompt 传下去的审批方式（未传则不携带，交给内核默认）。 */
  permissionMode?: string;
  /**
   * 没有会话也没有草稿时的首屏：
   * - `composer`（默认）：仍画面板，发送器以 disableSendReason 置灰（雷达侧滑面板）；
   * - `create-session`：换成“新建会话”引导屏（标书写字右栏）。
   */
  emptySessionView?: 'composer' | 'create-session';
  /**
   * 由宿主拼头部的面板（招标雷达侧滑面板）自己持有详略档：传入值后这里不再读写设置，
   * 一切以宿主为准；不传则保持旧行为（自己读设置、自己写回）。
   */
  detailLevel?: ChatDetailLevel;
  onDetailLevelChange?(level: ChatDetailLevel): void;
};

export type { AssistantChatEntry };

function isChatEntry(e: SessionEntry): e is ChatEntry {
  return e.kind === 'message' || e.kind === 'tool' || e.kind === 'event';
}


type QueueName = 'steering' | 'followUp';
type QueueMap = Record<QueueName, string[]>;

interface QueueGroupProps {
  title: string;
  queue: QueueName;
  items: string[];
  showGuide?: boolean;
  showReturn?: boolean;
  onEdit(queue: QueueName, index: number, text: string): void;
  onDelete(queue: QueueName, index: number): void;
  onTransfer(queue: QueueName, index: number, targetQueue: QueueName): void;
  onMove(queue: QueueName, fromIndex: number, toIndex: number): void;
}

function QueueGroup({
  title,
  queue,
  items,
  showGuide = false,
  showReturn = false,
  onEdit,
  onDelete,
  onTransfer,
  onMove,
}: QueueGroupProps) {
  const [editing, setEditing] = useState<number | null>(null);
  const [draft, setDraft] = useState('');
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [overIndex, setOverIndex] = useState<number | null>(null);
  if (items.length === 0) return null;

  const beginEdit = (index: number, text: string) => {
    setEditing(index);
    setDraft(text);
  };

  const saveEdit = () => {
    if (editing === null) return;
    const text = draft.trim();
    if (text) onEdit(queue, editing, text);
    setEditing(null);
    setDraft('');
  };

  return (
    <section className="chat-queue-group" data-testid={`queue-${queue}`}>
      <h4 className="chat-queue-title">{title}</h4>
      <div className="chat-queue-items">
        {items.map((text, index) => (
          <div
            key={`${queue}:${index}`}
            className={`chat-queue-item${overIndex === index ? ' chat-queue-item--over' : ''}`}
            draggable={editing !== index}
            onDragStart={(e) => {
              e.dataTransfer.setData('text/plain', String(index));
              setDragIndex(index);
            }}
            onDragOver={(e) => {
              e.preventDefault();
              if (dragIndex !== null && dragIndex !== index) setOverIndex(index);
            }}
            onDragLeave={() => {
              if (overIndex === index) setOverIndex(null);
            }}
            onDrop={(e) => {
              e.preventDefault();
              const fromIndex = Number(e.dataTransfer.getData('text/plain'));
              if (Number.isInteger(fromIndex) && fromIndex !== index) onMove(queue, fromIndex, index);
              setDragIndex(null);
              setOverIndex(null);
            }}
            onDragEnd={() => {
              setDragIndex(null);
              setOverIndex(null);
            }}
          >
            <span className="chat-queue-drag" title="拖动排序" aria-label="拖动排序">≡</span>
            {editing === index ? (
              <span className="chat-queue-edit">
                <textarea className="chat-queue-editor" value={draft} onChange={(e) => setDraft(e.target.value)} autoFocus />
                <button type="button" className="chat-queue-action" aria-label="保存" onClick={saveEdit}>保存</button>
                <button type="button" className="chat-queue-action" aria-label="取消" onClick={() => setEditing(null)}>取消</button>
              </span>
            ) : (
              <>
                <span className="chat-queue-text">{text}</span>
                <span className="chat-queue-actions">
                  {showGuide && (
                    <button type="button" className="chat-queue-guide" aria-label="引导" onClick={() => onTransfer(queue, index, 'steering')}>✧ 引导</button>
                  )}
                  {showReturn && (
                    <button type="button" className="chat-queue-return" aria-label="移回追加" onClick={() => onTransfer(queue, index, 'followUp')}>⇣ 移回追加</button>
                  )}
                  <button type="button" className="chat-queue-icon-btn" aria-label="编辑" title="编辑" onClick={() => beginEdit(index, text)}>✎</button>
                  <button type="button" className="chat-queue-icon-btn" aria-label="删除" title="删除" onClick={() => onDelete(queue, index)}>🗑</button>
                </span>
              </>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}

interface DraftQueueProps {
  drafts: QueueMap;
  onRemove(queue: QueueName, index: number): void;
  onRestore(queue: QueueName, index: number, behavior: 'steer' | 'followUp'): void;
}

function DraftQueue({ drafts, onRemove, onRestore }: DraftQueueProps) {
  const rows: Array<{ queue: QueueName; index: number; text: string }> = [
    ...drafts.steering.map((text, index) => ({ queue: 'steering' as const, index, text })),
    ...drafts.followUp.map((text, index) => ({ queue: 'followUp' as const, index, text })),
  ];
  if (rows.length === 0) return null;
  return (
    <section className="chat-draft-queue" data-testid="draft-queue">
      <h4 className="chat-queue-title">已停止草稿</h4>
      <div className="chat-queue-items">
        {rows.map((row) => (
          <div className="chat-queue-item chat-draft-item" key={`draft:${row.queue}:${row.index}`}>
            <span className="chat-queue-text">{row.text}</span>
            <span className="chat-queue-actions">
              <button type="button" className="chat-queue-return" onClick={() => onRestore(row.queue, row.index, row.queue === 'steering' ? 'steer' : 'followUp')}>
                {row.queue === 'steering' ? '重新引导' : '重新追加'}
              </button>
              <button type="button" className="chat-queue-icon-btn" aria-label="删除草稿" onClick={() => onRemove(row.queue, row.index)}>🗑</button>
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}

function resolveThinkingTarget(
  model: string | null,
  provider: string,
  defaultModel: string | null,
): { provider: string; modelId: string } | null {
  if (model) {
    const slash = model.indexOf('/');
    return slash >= 0
      ? { provider: model.slice(0, slash), modelId: model.slice(slash + 1) }
      : { provider, modelId: model };
  }
  if (defaultModel) return { provider, modelId: defaultModel };
  return null;
}

/** Normalize a possibly `provider/modelId` string to the bare model id, for key-based lookups. */
function modelIdOf(value: string | null | undefined): string {
  if (!value) return '';
  const slash = value.indexOf('/');
  return slash >= 0 ? value.slice(slash + 1) : value;
}

export function StandardChatSurface(props: StandardChatProps) {
  const { agent, sessionId, session, actions, title, api: apiOverride, active = true, draft, onSessionCreated, renderApprovalCard, hideWorkspace, onBeforeSend, emptyCopy, promptOptions, renderAssistantMessage, headerExtra, hideAttachments, disableSendReason, sanitizeOutgoing, suggestions, hideSessionHeader, emptySessionView = 'composer', contextMarkers } = props;
  const api = apiOverride ?? (window.sparkii as SparkiiApi);
  const { reportError } = useErrors();
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [surfaceError, setSurfaceError] = useState<{ id: string; reason: string; problemCode?: string; traceId?: string } | null>(null);
  const [sessionInterrupted, setSessionInterrupted] = useState<{ id: string; reason: string; problemCode?: string } | null>(null);
  const errorDismissals = useSessionErrorDismissals(sessionId);
  const lastSentTextRef = useRef('');
  const [queues, setQueues] = useState<QueueMap>({ steering: [], followUp: [] });
  const [drafts, setDrafts] = useState<QueueMap>({ steering: [], followUp: [] });
  const [models, setModels] = useState<string[]>([]);
  const [defaultModel, setDefaultModel] = useState<string | null>(null);
  const [model, setModel] = useState<string | null>(null);
  const [provider, setProvider] = useState<string>('deepseek');
  const platformManagedRef = useRef(false);
  platformManagedRef.current = provider === 'sparkii-gateway';
  const [supportsImages, setSupportsImages] = useState<Record<string, boolean>>({});
  const [visionWarning, setVisionWarning] = useState<string | null>(null);
  const [modelCompatibility, setModelCompatibility] = useState<Record<string, ModelCompatibilityInfo>>({});
  const [modelNotice, setModelNotice] = useState<ModelNotice | null>(null);
  // 软偏好提示只是「换一个更好」的建议：用户关掉后，本次会话里同一个模型不再弹。
  const [dismissedHintModel, setDismissedHintModel] = useState<string | null>(null);
  // 发不出去时必须说话：notice 说明原因与去处；正文与附件只留在 composer 里，
  // 对话区只标一条「未发送」，不再把同一段文字画成第二个气泡（会像发了两遍）。
  // 与平台对话区（src/surface/standard-chat.tsx）对齐：雷达原先只认 runtime_error，
  // 于是 prompt_error 一来，用户的话就消失了。
  const [sendNotice, setSendNotice] = useState<SendNotice | null>(null);
  const [unsent, setUnsent] = useState(false);
  // 模型选项是异步取的：加载完成前不知道“有没有配”，不能误判成没配而吞掉发送。
  const [modelOptionsLoaded, setModelOptionsLoaded] = useState(false);
  // 这次拦截是“发之前就知道没模型”造成的（而不是运行时回来的错）。
  const [blockedForModel, setBlockedForModel] = useState(false);
  const [thinkingLevels, setThinkingLevels] = useState<string[]>([...THINKING_LEVELS]);
  const [thinkingLevel, setThinkingLevel] = useState<string | null>(null);
  const [workspacePath, setWorkspacePath] = useState<string | null>(null);
  const [workspaceKind, setWorkspaceKind] = useState<'auto' | 'user'>('auto');
  const [contextUsage, setContextUsage] = useState<{ tokens?: number | null; contextWindow?: number; percent?: number | null } | null>(null);
  const [isCompacting, setIsCompacting] = useState(false);
  const [ownDetailLevel, setOwnDetailLevel] = useState<ChatDetailLevel>(DEFAULT_CHAT_DETAIL_LEVEL);
  // 受控时以宿主给的档位为准；不受控时用自己的状态（孤立使用/测试）。
  const detailLevel = props.detailLevel ?? ownDetailLevel;
  const [skills, setSkills] = useState<Array<{ name: string; description: string }> | null>(null);
  const modelRef = useRef(model);
  const sessionIdRef = useRef(sessionId);
  const isBusy = busy || session.streaming;
  const isBusyRef = useRef(isBusy);
  isBusyRef.current = isBusy;
  const suggestionItems = (suggestions ?? []).map((entry) => typeof entry === 'string' ? { label: entry, prompt: entry, skill: undefined } : entry);
  const skillNames = useMemo(
    () => (skills === null ? undefined : skills?.map((row) => row.name)),
    [skills],
  );

  useEffect(() => { modelRef.current = model; }, [model]);
  useEffect(() => { sessionIdRef.current = sessionId; }, [sessionId]);
  useEffect(() => {
    if (!sessionId && !draft) return;
    setSkills(null);
    let cancelled = false;
    let reportedMissing = false;
    const load = () => {
      if (typeof api.listAgentSkills !== 'function') {
        setSkills(null);
        if (!reportedMissing) {
          reportedMissing = true;
          reportError('无法加载技能列表', { source: agent.name });
        }
        return;
      }
      void api.listAgentSkills(agent.id).then(
        (result) => {
          if (cancelled) return;
          setSkills((result.skills ?? []).map((row) => ({
            name: row.name,
            description: row.description,
          })));
        },
        (error: unknown) => {
          if (cancelled) return;
          setSkills(null);
          const message = error instanceof Error ? error.message : String(error);
          reportError(message, { source: agent.name });
        },
      );
    };
    load();
    window.addEventListener('focus', load);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', load);
    };
  }, [agent.id, agent.name, api, draft, reportError, sessionId]);

  // ---- 消息列表自动跟随最新内容 ----
  // 跟随态：新内容到达自动贴底；用户上翻离开底部超过阈值后进入脱离态：绝不抢用户的滚动，
  // 只在右下角浮现「回到最新」按钮，脱离期间有新内容到达时按钮亮红点。
  const listRef = useRef<HTMLDivElement | null>(null);
  const stickRef = useRef(true); // true = 跟随底部
  const lastCountRef = useRef(0);
  const [detached, setDetached] = useState(false); // 用户已上翻离开底部
  const [hasNew, setHasNew] = useState(false); // 脱离期间有新内容到达

  const snapToBottom = () => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  };

  const jumpToLatest = () => {
    stickRef.current = true;
    setDetached(false);
    setHasNew(false);
    snapToBottom();
  };

  const onListScroll = () => {
    const el = listRef.current;
    if (!el) return;
    // 距底 24px 内视为「在底部」。阈值很小是安全的：内容增长只会改变 scrollHeight，
    // 不会移动 scrollTop，所以只有用户主动滚动才会离开底部。
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    if (nearBottom !== stickRef.current) {
      stickRef.current = nearBottom;
      setDetached(!nearBottom);
    }
  };

  const onListWheel = (e: ReactWheelEvent<HTMLDivElement>) => {
    // 向上滚动（含触控板）说明用户要回看历史：立刻脱离跟随，不等滚动距离累积——
    // 否则流式期间的逐帧贴底会和用户抢滚动，造成很难往上翻。
    if (stickRef.current && e.deltaY < 0) {
      stickRef.current = false;
      setDetached(true);
    }
  };

  // 每次渲染评估跟随状态：跟随中 → 贴底并清红点；脱离中 → 有新条目只亮红点，不滚动。
  useLayoutEffect(() => {
    const count = (session.entries ?? []).length;
    if (stickRef.current) {
      if (hasNew) setHasNew(false);
      snapToBottom();
    } else if (count > lastCountRef.current) {
      setHasNew(true);
    }
    lastCountRef.current = count;
  });

  // 切换会话：重置为跟随态（首个布局周期即贴底）。
  useEffect(() => {
    stickRef.current = true;
    setDetached(false);
    setHasNew(false);
  }, [sessionId]);

  // 忙碌（流式/工具执行）期间逐帧检查：仅当内容实际增长（scrollHeight 变化）才贴底，
  // 覆盖 React 感知不到的布局增长（图片、代码块等），同时避免与用户滚动抢位置。
  useEffect(() => {
    if (!isBusy) return undefined;
    let raf = 0;
    let lastHeight = listRef.current?.scrollHeight ?? 0;
    const tick = () => {
      const el = listRef.current;
      if (el && stickRef.current && el.scrollHeight !== lastHeight) {
        lastHeight = el.scrollHeight;
        el.scrollTop = el.scrollHeight;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [isBusy]);

  const refreshContext = () => {
    if (!sessionId) return;
    api.getChatState(sessionId).then((state: any) => {
      setContextUsage(state?.contextUsage ?? null);
      setIsCompacting(Boolean(state?.isCompacting));
    }).catch(() => {});
  };

  const refreshThinkingLevels = (m: string | null, prov = provider, def = defaultModel) => {
    const target = resolveThinkingTarget(m, prov, def);
    if (!target) { setThinkingLevels([...THINKING_LEVELS]); return; }
    api.listThinkingLevels(target.provider, target.modelId)
      .then((levels) => setThinkingLevels(levels?.length ? levels : [...THINKING_LEVELS]))
      .catch(() => setThinkingLevels([...THINKING_LEVELS]));
  };

  const refreshMeta = (availableModels: string[], activeProvider: string, defaultModelId: string | null) => {
    if (!sessionId) return;
    const requested = sessionId;
    api.getChatSession(requested).then((rec: any) => {
      if (sessionIdRef.current !== requested) return;
      if (rec?.workspacePath) setWorkspacePath(rec.workspacePath);
      if (rec?.workspaceKind === 'user' || rec?.workspaceKind === 'auto') setWorkspaceKind(rec.workspaceKind);
      if (rec?.thinkingLevel !== undefined) setThinkingLevel(rec.thinkingLevel ?? null);
      const storedModel = typeof rec?.model === 'string' ? rec.model : null;
      const slash = storedModel?.indexOf('/');
      const storedProvider = slash !== undefined && slash >= 0 ? storedModel.slice(0, slash) : null;
      const modelId = slash !== undefined && slash >= 0 ? storedModel.slice(slash + 1) : storedModel;
      const providerMatches = !storedProvider || storedProvider === activeProvider;
      const modelIsKnown = availableModels.length === 0
        || (storedModel !== null
          && providerMatches
          && (availableModels.includes(storedModel) || (modelId !== undefined && availableModels.includes(modelId))));
      if (storedModel && modelIsKnown) {
        setModel(storedModel);
        refreshThinkingLevels(storedModel, activeProvider, defaultModelId);
        return;
      }
      if (storedModel) void api.setChatModel(sessionId, null).catch(() => {});
      setModel(null);
      refreshThinkingLevels(null, activeProvider, defaultModelId);
    }).catch((e: any) => reportError(String(e?.message ?? e), { source: agent.name }));
  };

  const refreshModelOptions = () => {
    api.getModelOptions(agent.id).then((r: any) => {
      const nextProvider = r.provider ?? 'deepseek';
      const nextModels = r.models ?? [];
      const nextDefault = r.defaultModel ?? null;
      setModels(nextModels);
      setDefaultModel(nextDefault);
      setProvider(nextProvider);
      setSupportsImages(r.supportsImages ?? {});
      setModelCompatibility(compatibilityIndex(r.modelCompatibility));
      setModelOptionsLoaded(true);
      if (!sessionId) {
        setThinkingLevel(null);
        setThinkingLevels([...THINKING_LEVELS]);
        return;
      }
      refreshMeta(nextModels, nextProvider, nextDefault);
    }).catch((e: any) => reportError(String(e?.message ?? e), { source: agent.name }));
  };

  useEffect(() => {
    setBusy(false);
    setStopping(false);
    setQueues({ steering: [], followUp: [] });
    setDrafts({ steering: [], followUp: [] });
    setModel(null);
    setThinkingLevel(null);
    setSendNotice(null);
    setUnsent(false);
    setBlockedForModel(false);
    setSurfaceError(null);
    setSessionInterrupted(null);
    lastSentTextRef.current = '';
    // 会话换了，上一个会话的判定结果不再适用：等下次发送时按当前模型重新判。
    setModelNotice(null);
    setDismissedHintModel(null);
    setThinkingLevels([...THINKING_LEVELS]);
    setWorkspacePath(null);
    setWorkspaceKind('auto');
    setProvider('deepseek');
    setContextUsage(null);
    setIsCompacting(false);
    if (!sessionId) return;
    api.getChatState(sessionId).then((state: any) => {
      setQueues({ steering: state?.steering ?? [], followUp: state?.followUp ?? [] });
      setContextUsage(state?.contextUsage ?? null);
      setIsCompacting(Boolean(state?.isCompacting));
      if (state?.streaming) setBusy(true);
    }).catch((e: any) => reportError(String(e?.message ?? e), { source: agent.name }));
    const off1 = api.on('chat-event', (p: any) => {
      if (p?.sessionId !== sessionId) return;
      if (p?.type === 'message_end' || p?.type === 'message_update') {
        const msg = p?.message;
        if (msg && msg.role === 'assistant') {
          const blocks = Array.isArray(msg.content) ? msg.content : [];
          const hasContent = blocks.some((block: any) =>
            (block?.type === 'text' && String(block.text ?? '').trim().length > 0)
            || (block?.type === 'thinking' && String(block.thinking ?? '').trim().length > 0)
            || block?.type === 'toolCall');
          const failed = msg.stopReason === 'error' || msg.stopReason === 'aborted'
            || (typeof msg.errorMessage === 'string' && msg.errorMessage.trim().length > 0);
          if (hasContent && !failed) {
            // 自动重试/续写已产出成功 assistant 回复：清掉陈旧错误条。
            setSurfaceError(null);
            setSessionInterrupted(null);
          }
        }
      }
      if (p?.type === 'queue_update') {
        setQueues({ steering: p?.steering ?? [], followUp: p?.followUp ?? [] });
        return;
      }
      if (p?.type === 'agent_end') {
        setBusy(false);
        setStopping(false);
        refreshContext();
        return;
      }
      if (p?.type === 'agent_start') {
        setBusy(true);
        return;
      }
      if (p?.type === 'session_unbound') {
        const wasBusy = isBusyRef.current;
        setBusy(false);
        setStopping(false);
        if (wasBusy) {
          setSessionInterrupted({ id: `interrupt-${sessionId}`, reason: '会话进程已中断（可能已空闲释放或异常退出），本轮回答未完成，可重试。' });
        }
        return;
      }
      if (p?.type === 'runtime_error') {
        setBusy(false);
        setStopping(false);
        const reason = typeof p?.message === 'string' && p.message.trim() ? p.message : '模型请求失败（未返回详细原因）';
        setSurfaceError({
          id: typeof p?.errorId === 'string' ? p.errorId : `runtime-${Date.now()}`,
          reason,
          ...(typeof p?.problemCode === 'string' ? { problemCode: p.problemCode } : {}),
          ...(typeof p?.traceId === 'string' ? { traceId: p.traceId } : {}),
        });
        return;
      }
      if (p?.type === 'prompt_error') {
        // Pi 的 prompt 是“先回成功再说”的：没模型 / 没 API Key 这类校验失败只会走这里回来
        // （见 packages/agent-host/src/pi-sdk-runtime.ts）。不接它，发送就彻底静默了。
        setBusy(false);
        setStopping(false);
        const notice = noticeForPromptError(typeof p?.message === 'string' ? p.message : '', { platformManaged: platformManagedRef.current });
        setSendNotice({ ...notice, ...(typeof p?.problemCode === 'string' ? { problemCode: p.problemCode } : {}) });
        setBlockedForModel(false);
        return;
      }
      if (p?.type === 'compaction_start' || p?.type === 'compaction_end' || p?.type === 'agent_settled') refreshContext();
    });
    return () => { off1(); };
  }, [api, sessionId, agent.name]);

  useEffect(() => {
    if (sessionId) return;
    let cancelled = false;
    void Promise.resolve(api.allocateAutoWorkspace?.(agent.id)).then((r) => {
      if (!cancelled && r?.workspacePath) {
        setWorkspacePath(r.workspacePath);
        setWorkspaceKind('auto');
      }
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [api, agent.id, sessionId]);

  useEffect(() => {
    if (!active) return;
    refreshModelOptions();
  }, [sessionId, draft, active]);

  useEffect(() => {
    if (!active) return;
    // 受控（宿主画头部并持有档位）时不自己去读设置，避免两个真源。
    if (props.detailLevel !== undefined) return;
    api.getSettings().then((raw: any) => {
      if (isChatDetailLevel(raw?.chatDetailLevel)) setOwnDetailLevel(raw.chatDetailLevel);
    }).catch(() => {});
  }, [sessionId, draft, api, active, props.detailLevel]);

  const getLocalPath = (file: File): string => api.getPathForFile(file);

  // 空 promptOptions 保持第 5 参完全省略（既有调用方/测试依赖该调用形状）。
  const promptOptionsExtra = promptOptions && Object.keys(promptOptions).length > 0 ? promptOptions : undefined;
  const withExtra = (context: Record<string, unknown> | undefined) => {
    const merged = context ? { ...context, ...promptOptionsExtra } : promptOptionsExtra;
    return merged ? (merged as never) : undefined;
  };

  const outgoing = (value: string): string => (sanitizeOutgoing ? sanitizeOutgoing(value) : value);

  // 失败一律返回 { ok: false }，让 composer 保留草稿与附件（P1-2）：
  // 发送前的守卫（onBeforeSend，雷达的隐私闸门）拒发也算失败，文字与附件都留着。
  const send = async (text: string, attachments: ComposerAttachment[] = []): Promise<ComposerSendOutcome> => {
    jumpToLatest();
    const display = attachments.length ? `${attachments.map((a) => `📎 ${a.name}`).join(' ')}\n${text}` : text;
    const prompt = outgoing(display);
    const chatAttachments: ChatAttachment[] = attachments.map(({ path, name, size, type }) => ({ path, name, size, type }));
    const hasImage = attachments.some((a) => a.type?.startsWith('image/'));
    const selectedModel = model ?? defaultModel;
    const selectedModelId = modelIdOf(selectedModel);
    // 没模型就不发：正文与附件留在 composer 里，并说清为什么、下一步去哪里（不静默吞消息）。
    if (modelOptionsLoaded && !hasConfiguredModel(model, defaultModel)) {
      setUnsent(true);
      setSendNotice(MODEL_NOTICE);
      setBlockedForModel(true);
      return { ok: false };
    }
    lastSentTextRef.current = text;
    setUnsent(false);
    setSendNotice(null);
    setBlockedForModel(false);
    setVisionWarning(hasImage && selectedModel && supportsImages[selectedModelId] === false
      ? '当前模型不支持图片输入，发送后图片将被忽略，建议切换为支持视觉的模型。'
      : null);
    setModelNotice(modelRequirementNotice(modelCompatibility[selectedModelId]));

    if (isBusy && sessionId) {
      // 第 5 参（promptOptions）只在确实有时才出现，保持历史调用形状不变。
      const followUpExtra = withExtra(undefined);
      const followUp = async (): Promise<ComposerSendOutcome> => api.promptSession(
        sessionId,
        prompt,
        { behavior: 'followUp' },
        chatAttachments.length ? chatAttachments : undefined,
        ...(followUpExtra !== undefined ? [followUpExtra] : []),
      )
        .then((res: any) => {
          if (res?.ok === false) {
            setUnsent(true);
            setSendNotice(noticeForPromptResult(res, { platformManaged: provider === 'sparkii-gateway' })
              ?? { reason: `这条消息没有发出：${String(res?.error ?? 'followUp 失败')}`, pane: 'llm', actionLabel: '打开设置' });
            setBlockedForModel(false);
            reportError(String(res?.error ?? 'followUp 失败'), { source: agent.name });
            return { ok: false };
          }
          return { ok: true };
        })
        .catch((e: any) => {
          setUnsent(true);
          setSendNotice(noticeForPromptError(String(e?.message ?? e), { platformManaged: provider === 'sparkii-gateway' }));
          setBlockedForModel(false);
          reportError(String(e?.message ?? e), { source: agent.name });
          return { ok: false };
        });
      if (onBeforeSend) {
        try {
          await onBeforeSend();
        } catch (e: any) {
          reportError(String(e?.message ?? e), { source: agent.name });
          return { ok: false };
        }
      }
      return followUp();
    }

    setBusy(true);
    const proceed = async (): Promise<ComposerSendOutcome> => api.promptSession(
      sessionId,
      prompt,
      undefined,
      chatAttachments.length ? chatAttachments : undefined,
      withExtra(sessionId ? undefined : {
        profileId: agent.id,
        workspacePath,
        workspaceKind,
        model,
        thinkingLevel,
        ...(props.permissionMode ? { permissionMode: props.permissionMode } : {}),
      }),
    ).then((res: any) => {
      if (res?.ok === false) {
        // 预检拒绝（如知识库未配置）要绑在发送位置说清，而不是只丢进错误中心。
        setUnsent(true);
        setSendNotice(
          noticeForPromptResult(res, { platformManaged: provider === 'sparkii-gateway' })
          ?? { reason: `这条消息没有发出：${String(res?.error ?? '发送失败')}`, pane: 'llm', actionLabel: '打开设置' },
        );
        reportError(String(res?.error ?? '发送失败'), { source: agent.name });
        setBlockedForModel(false);
        setBusy(false);
        return { ok: false };
      }
      setUnsent(false);
      setSendNotice(null);
      setBlockedForModel(false);
      setSurfaceError(null);
      setSessionInterrupted(null);
      if (res?.promptId) setQueues({ steering: [], followUp: [] });
      if (!sessionId && res?.sessionId) {
        actions.openSession(res.sessionId);
        onSessionCreated?.(res.sessionId, display);
      }
      return { ok: true };
    }).catch((e: any) => {
      setUnsent(true);
      setSendNotice(noticeForPromptError(String(e?.message ?? e), { platformManaged: provider === 'sparkii-gateway' }));
      setBlockedForModel(false);
      reportError(String(e?.message ?? e), { source: agent.name });
      setBusy(false);
      return { ok: false };
    });

    if (onBeforeSend) {
      try {
        await onBeforeSend();
      } catch (e: any) {
        reportError(String(e?.message ?? e), { source: agent.name });
        setBusy(false);
        return { ok: false };
      }
    }
    return proceed();
  };

  const stop = () => {
    if (!sessionId || stopping) return;
    setStopping(true);
    api.abortChat(sessionId).then((res: any) => {
      setDrafts({ steering: res?.cleared?.steering ?? [], followUp: res?.cleared?.followUp ?? [] });
      setBusy(false);
      setStopping(false);
    }).catch((e: any) => {
      reportError(String(e?.message ?? e), { source: agent.name });
      setStopping(false);
    });
  };

  const mutateQueue = (mutation: { action: 'edit' | 'delete' | 'move' | 'transfer'; queue: QueueName; index?: number; text?: string; fromIndex?: number; toIndex?: number; targetQueue?: QueueName }) => {
    if (!sessionId) return;
    api.queueMutate(sessionId, mutation as any).catch((e: any) => reportError(String(e?.message ?? e), { source: agent.name }));
  };

  const restoreDraft = (queue: QueueName, index: number, behavior: 'steer' | 'followUp') => {
    if (!sessionId) return;
    const text = drafts[queue][index];
    if (!text) return;
    jumpToLatest();
    const proceed = () => api.promptSession(sessionId, outgoing(text), { behavior })
      .then(() => setDrafts((current) => {
        const next = { steering: [...current.steering], followUp: [...current.followUp] };
        next[queue].splice(index, 1);
        return next;
      }))
      .catch((e: any) => reportError(String(e?.message ?? e), { source: agent.name }));
    if (onBeforeSend) {
      void onBeforeSend().then(proceed).catch((e: any) => reportError(String(e?.message ?? e), { source: agent.name }));
      return;
    }
    void proceed();
  };

  const onModelChange = (next: string | null) => {
    setModel(next);
    setVisionWarning(null);
    setModelNotice(modelRequirementNotice(modelCompatibility[modelIdOf(next)]));
    if (sessionId) void api.setChatModel(sessionId, next);
    refreshThinkingLevels(next);
  };

  const onThinkingLevelChange = (next: string | null) => {
    setThinkingLevel(next);
    if (sessionId) void api.setChatThinkingLevel(sessionId, next);
  };

  // 详略档是一条平台设置：这里只把新选择写回同一份设置，不在会话里另存一份。
  // 受控时交给宿主（面板头部那个入口），写入逻辑也只有 saveChatDetailLevel 一份。
  const changeDetailLevel = (next: ChatDetailLevel) => {
    if (props.detailLevel !== undefined) {
      props.onDetailLevelChange?.(next);
      return;
    }
    setOwnDetailLevel(next);
    void saveChatDetailLevel(api, next).then(
      (result) => {
        if (!result.ok) reportError(result.error, { source: agent.name });
      },
      (e: any) => reportError(String(e?.message ?? e), { source: agent.name }),
    );
  };

  const chooseWorkspace = () => {
    api.chooseWorkspace({ defaultPath: workspacePath ?? undefined }).then(({ path }: any) => {
      if (path) {
        setWorkspacePath(path);
        setWorkspaceKind('user');
        if (sessionId) api.setChatWorkspace(sessionId, path).then(() => refreshMeta(models, provider, defaultModel));
      }
    });
  };
  const openWorkspace = () => {
    if (!workspacePath) return;
    void api.openWorkspace?.(workspacePath);
  };

  // The authoritative timeline is props.session.entries, normalized once by useAgentSession from
  // Pi's JSONL (live event increments and history replay produce the same ordered entries). We
  // render it directly. There is no local/optimistic timeline, so the display stays 1:1 with the
  // session truth source.
  const entries = session.entries ?? [];
  // 关联扫描只做一次遍历，流式追加只处理尾条（审计 P1-4）：不再每条 assistant 前后各扫一遍整表。
  const followingCustomsRef = useRef<FollowingCustomsIndex | null>(null);
  const followingCustoms = (followingCustomsRef.current ??= createFollowingCustomsIndex());
  followingCustoms.update(entries);
  // 模型没配好时先给一句前置提示（不是弹窗）：用户在按下发送前就知道会发生什么。
  const modelReady = hasConfiguredModel(model, defaultModel);
  const activeNotice: SendNotice | null = sendNotice
    ? (blockedForModel && modelReady ? RETRY_NOTICE : sendNotice)
    : (modelOptionsLoaded && !modelReady ? MODEL_NOTICE : null);

  // 默认（composer）：没有会话也照画面板，发送器用 disableSendReason 置灰（雷达侧滑面板）。
  // 只有明确要求 create-session 的宿主（标书写字右栏）才换成“新建会话”引导屏。
  if (emptySessionView === 'create-session' && !sessionId && !draft) {
    return (
      <div className="chat-empty">
        <h3>{emptyCopy?.heading ?? agent.name}</h3>
        <p>{emptyCopy?.body ?? '可以对话问答，也可以在工作区内编程：读代码、跑命令、改文件。'}</p>
        <Button variant="primary" onClick={() => actions.newSession()}>新建会话</Button>
      </div>
    );
  }

  const timeline: ReactNode[] = [];
  let lastUserText = '';
  const retryLast = () => {
    const text = lastSentTextRef.current || lastUserText;
    setSurfaceError(null);
    setSessionInterrupted(null);
    if (text.trim()) void send(text);
  };
  // 界面分隔行（上下文切换）：只活在消息流里，不是 SessionEntry —— 不落库、不进模型上下文。
  // 按 afterEntryId 挂在“切换那一刻的最后一条”后面；会话变了（条目对不上）就挂到末尾，
  // 宁可位置差一行，也不要把它插到别人会话的中间。
  const markersByEntry = new Map<string, Array<{ id: string; label: string }>>();
  const danglingMarkers: Array<{ id: string; label: string }> = [];
  const entryIds = new Set(entries.map((entry) => entry.id));
  for (const marker of contextMarkers ?? []) {
    if (!marker.afterEntryId) { danglingMarkers.push({ id: marker.id, label: marker.label }); continue; }
    if (!entryIds.has(marker.afterEntryId)) { danglingMarkers.push({ id: marker.id, label: marker.label }); continue; }
    const list = markersByEntry.get(marker.afterEntryId) ?? [];
    list.push({ id: marker.id, label: marker.label });
    markersByEntry.set(marker.afterEntryId, list);
  }
  const pushMarkers = (list: Array<{ id: string; label: string }> | undefined) => {
    for (const marker of list ?? []) {
      timeline.push(
        <div key={marker.id} className="chat-context-divider" role="separator" aria-label={marker.label} data-testid="chat-context-divider">
          <span>{marker.label}</span>
        </div>,
      );
    }
  };
  pushMarkers(danglingMarkers);
  let visibleCount = 0;
  // 极简档不画已完成的工具卡，但用户仍要能自查：把一次答复里被折叠的工具调用收起来，
  // 在答复末尾给一行“调用了 N 个工具 · 展开”（默认收起）。与平台对话区一致。
  let foldedTools: ToolChatEntry[] = [];
  const flushFoldedTools = () => {
    if (foldedTools.length === 0) return;
    const group = foldedTools;
    foldedTools = [];
    timeline.push(
      <ToolCallSummary key={`folded-tools:${group[0].id}`} count={group.length}>
        {group.map((entry) => (
          <FoldedToolCard key={entry.id} toolName={toolLabel(entry.toolName)} input={entry.input} result={entry.result} isError={entry.isError === true} />
        ))}
      </ToolCallSummary>,
    );
    visibleCount += 1;
  };
  for (let i = 0; i < entries.length; i++) {
    // 分隔行插在「切换时最后一条」之后：循环里到处是 continue，所以在这里补上一条的尾巴。
    if (i > 0) pushMarkers(markersByEntry.get(entries[i - 1]!.id));
    const entry = entries[i];
    if (entry.kind === 'message' && entry.role === 'assistant') {
      const failure = (entry as AssistantChatEntry).errorMessage;
      const recovered = failure ? isRecoveredAssistantFailure(entries as ChatEntry[], i) : false;
      const duplicateError = surfaceError?.reason === failure || sessionInterrupted?.reason === failure;
      if (failure && !recovered && !errorDismissals.isDismissed(entry as ChatEntry) && !duplicateError) {
        timeline.push(
          <ChatErrorBanner
            key={`err-${entry.id}`}
            id={entry.id}
            reason={failure}
            problemCode={(entry as AssistantChatEntry).problemCode}
            traceId={(entry as AssistantChatEntry).traceId}
            onDismiss={() => errorDismissals.dismissEntry(entry as ChatEntry)}
            onRetry={retryLast}
          />,
        );
        visibleCount += 1;
        if (!(entry as AssistantChatEntry).text.trim() && !((entry as AssistantChatEntry).thinking ?? '').trim()) continue;
      }
      const following = followingCustoms.get(entry.id);
      timeline.push(
        <AssistantRow
          key={entry.id}
          entry={entry as AssistantChatEntry}
          following={following}
          renderAssistantMessage={renderAssistantMessage}
        />,
      );
      visibleCount += 1;
      continue;
    }
    // 自定义条目只由 renderAssistantMessage 画在助手段内部；没有自定义渲染器时直接跳过。
    if (entry.kind === 'custom') continue;
    if (entry.kind === 'tool' && isFoldedToolCall(entry, detailLevel)) {
      // 被详略档折叠的工具调用：别让它们彻底消失，先攒着，等这次答复说完再给一行摘要。
      foldedTools.push(entry);
      continue;
    }
    if (!isChatEntry(entry) || !shouldShowEntry(entry, detailLevel)) continue;
    if (entry.kind === 'message') {
      // 用户发话：上一轮答复到此为止，摘要落在用户这句话之前。
      flushFoldedTools();
      lastUserText = entry.text;
      timeline.push(<UserRow key={entry.id} text={entry.text} skillNames={skillNames} />);
      visibleCount += 1;
      continue;
    }
    if (entry.kind === 'event') {
      timeline.push(<EventRow key={entry.id} entry={entry} />);
      visibleCount += 1;
      continue;
    }
    timeline.push(
      <ToolRow
        key={entry.id}
        entry={entry}
        label={toolLabel(entry.toolName)}
        detailLevel={detailLevel}
        renderApprovalCard={renderApprovalCard}
      />,
    );
    visibleCount += 1;
  }
  flushFoldedTools();
  if (entries.length > 0) pushMarkers(markersByEntry.get(entries[entries.length - 1]!.id));

  return (
    <div className="chat-surface">
      {hideSessionHeader ? null : (
        <header className="chat-surface-head">
          <b data-testid="chat-title">{title || '新对话'}</b>
          {headerExtra}
          <div style={{ marginLeft: 'auto' }}>
            <ChatDetailLevelMenu value={detailLevel} onChange={changeDetailLevel} />
          </div>
        </header>
      )}
      <div className="chat-list" ref={listRef} onScroll={onListScroll} onWheel={onListWheel}>
        {timeline}
        {surfaceError && (
          <ChatErrorBanner
            key={surfaceError.id}
            id={surfaceError.id}
            reason={surfaceError.reason}
            problemCode={surfaceError.problemCode}
            traceId={surfaceError.traceId}
            onDismiss={() => {
              errorDismissals.dismissReason(surfaceError.reason, entries as ChatEntry[]);
              setSurfaceError(null);
            }}
            onRetry={retryLast}
          />
        )}
        {sessionInterrupted && !surfaceError && (
          <ChatErrorBanner
            key={sessionInterrupted.id}
            id={sessionInterrupted.id}
            reason={sessionInterrupted.reason}
            problemCode={sessionInterrupted.problemCode}
            onDismiss={() => {
              errorDismissals.dismissReason(sessionInterrupted.reason, entries as ChatEntry[]);
              setSessionInterrupted(null);
            }}
            onRetry={retryLast}
          />
        )}
        {unsent && (
          <div className="chat-unsent-marker" data-testid="send-unsent-marker">
            未发送 · 内容与附件已保留在输入框
          </div>
        )}
        {activeNotice && (
          <div className="chat-error" data-testid="send-blocked" role={sendNotice ? 'alert' : 'status'}>
            <span>{activeNotice.reason}{activeNotice.problemCode ? ` · ${activeNotice.problemCode}` : ''}</span>
            {actions.openSettings && activeNotice.pane && activeNotice.actionLabel && (
              <Button variant="secondary" onClick={() => actions.openSettings?.(activeNotice.pane)}>
                {activeNotice.actionLabel}
              </Button>
            )}
          </div>
        )}
        {visibleCount === 0 && !isBusy && (
          <div className="chat-empty-inline">
            <div className="muted chat-hint">{emptyCopy?.hint ?? '开始对话，或让智能体在工作区里做点什么。'}</div>
            {suggestionItems.length ? (
              <div className="chat-suggestions" data-testid="chat-suggestions">
                {suggestionItems.map((item) => (
                  <button key={item.label} type="button" disabled={Boolean(disableSendReason)} onClick={() => send(item.prompt)}>
                    <span>{item.label}</span>
                    {item.skill ? <small className="suggestion-skill">{item.skill}</small> : null}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        )}
        {detached && (
          <button type="button" className="chat-scroll-latest" data-testid="scroll-latest" onClick={jumpToLatest} title="回到最新">
            <span aria-hidden="true">↓</span> 回到最新
            {hasNew && <span className="chat-scroll-latest-dot" aria-label="有新内容" />}
          </button>
        )}
      </div>
      <div className="chat-queue-area">
        <QueueGroup title="引导队列" queue="steering" items={queues.steering} showReturn
          onEdit={(queue, index, text) => mutateQueue({ action: 'edit', queue, index, text })}
          onDelete={(queue, index) => mutateQueue({ action: 'delete', queue, index })}
          onTransfer={(queue, index, targetQueue) => mutateQueue({ action: 'transfer', queue, index, targetQueue })}
          onMove={(queue, fromIndex, toIndex) => mutateQueue({ action: 'move', queue, fromIndex, toIndex })}
        />
        <QueueGroup title="追加队列" queue="followUp" items={queues.followUp} showGuide
          onEdit={(queue, index, text) => mutateQueue({ action: 'edit', queue, index, text })}
          onDelete={(queue, index) => mutateQueue({ action: 'delete', queue, index })}
          onTransfer={(queue, index, targetQueue) => mutateQueue({ action: 'transfer', queue, index, targetQueue })}
          onMove={(queue, fromIndex, toIndex) => mutateQueue({ action: 'move', queue, fromIndex, toIndex })}
        />
        <DraftQueue drafts={drafts} onRemove={(queue, index) => setDrafts((current) => {
          const next = { steering: [...current.steering], followUp: [...current.followUp] };
          next[queue].splice(index, 1);
          return next;
        })} onRestore={restoreDraft} />
      </div>
      {visionWarning && (
        <div className="muted chat-vision-warning" data-testid="vision-warning" role="alert">{visionWarning}</div>
      )}
      {modelNotice?.level === 'hard' && (
        <div className="chat-model-warning" data-testid="model-warning" role="alert">
          <span>{modelNotice.message}</span>
          {actions.openSettings && (
            <Button variant="secondary" onClick={() => actions.openSettings?.('llm')}>打开设置</Button>
          )}
        </div>
      )}
      {modelNotice?.level === 'soft' && dismissedHintModel !== modelIdOf(model ?? defaultModel) && (
        <div className="muted chat-model-hint" data-testid="model-hint" role="status">
          <span>{modelNotice.message}</span>
          <button
            type="button"
            className="chat-model-hint-close"
            data-testid="model-hint-close"
            aria-label="关闭提示"
            onClick={() => setDismissedHintModel(modelIdOf(model ?? defaultModel))}
          >×</button>
        </div>
      )}
      <ChatComposer
        busy={isBusy}
        stopping={stopping}
        workspacePath={workspacePath}
        getLocalPath={getLocalPath}
        onChooseWorkspace={chooseWorkspace}
        onOpenWorkspace={openWorkspace}
        hideWorkspace={hideWorkspace}
        modelProps={{
          model,
          defaultModel,
          models,
          thinkingLevel,
          thinkingLevels,
          onModelChange,
          onThinkingLevelChange,
        }}
        contextUsage={contextUsage}
        isCompacting={isCompacting}
        skills={skills}
        hideAttachments={hideAttachments}
        disabledReason={disableSendReason}
        onSend={send}
        onStop={stop}
      />
    </div>
  );
}

export const RadarChatSurface = StandardChatSurface;
export default StandardChatSurface;
