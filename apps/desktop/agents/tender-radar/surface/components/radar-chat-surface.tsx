/**
 * FORKED 2026-11-30 from src/surface/standard-chat.tsx @ 81f5b43 (platform chat).
 * Physical copy for the tender-radar agent: do not import the shared platform
 * component here. The tender-radar owner decides when to sync platform fixes.
 *
 * Sync rule: when the platform chat gains a capability the radar panel needs (permission
 * mode, composer controls, approval UI), port it here deliberately and add a test; never
 * re-import the platform component. The platform PermissionModeSelect is intentionally not
 * forked: security/approval.yaml pins tender-radar to `allowedPermissionModes: [ask]`, and
 * profile-policy.test.ts asserts it. If that profile ever allows auto_review, add the
 * selector back here. Radar-specific additions: headerExtra (context chip + close), toolbarExtra
 * (privacy switches), hideAttachments (the agent has no file tools),
 * disableSendReason (mock mode), sanitizeOutgoing (contact redaction) and
 * suggestions (empty-state prompts).
 *
 * Synced 2026-12-01 from main @ 47d8e50: send feedback (prompt_error / 没模型 / 预检拒绝不再
 * 静默，复用 src/surface/send-feedback.ts，不另抄一份文案) and the chat-header detail level
 * switcher + the folded tool-call summary that keeps minimal mode auditable.
 * 雷达面板自己画头部（hideSessionHeader），所以那里的档位入口仍由宿主 index.tsx 决定。
 */
import { Fragment, cloneElement, isValidElement, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { WheelEvent as ReactWheelEvent } from 'react';
import type { AgentSurfaceProps, CustomSessionEntry, SessionEntry } from '../../../../src/surface/contract.js';
import type { ChatAttachment, SparkiiApi } from '../../../../src/types/sparkii-api.js';
import { toolLabel } from './tool-labels.js';
import {
  Button,
  ChatMessage,
  ChatComposer,
  ChatDetailLevelMenu,
  ToolCard,
  ToolCallSummary,
  LifecycleCard,
  Markdown,
  RecognitionQuality,
  type RecognitionQualityValue,
  useErrors,
  THINKING_LEVELS,
  DEFAULT_CHAT_DETAIL_LEVEL,
  isChatDetailLevel,
  isDocumentReadTool,
  isFoldedToolCall,
  shouldShowEntry,
  saveChatDetailLevel,
  unwrapToolResult,
  parseLeadingSkillSlash,
  type ChatEntry,
  type ChatDetailLevel,
  type ComposerAttachment,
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

export type ChatSuggestion = string | { label: string; prompt: string; skill?: string };

export type StandardChatProps = AgentSurfaceProps & {
  api?: SparkiiApi;
  active?: boolean;
  draft?: boolean;
  onSessionCreated?(sessionId: string, userText: string): void;
  renderApprovalCard?(entry: Extract<SessionEntry, { kind: 'tool' }>): ReactNode;
  toolbarExtra?: ReactNode;
  hideWorkspace?: boolean;
  onBeforeSend?(): Promise<void>;
  emptyCopy?: { heading?: string; body?: string; hint?: string };
  hideToolNames?: string[];
  composerSkills?: Array<{ name: string; description: string }> | null;
  /** 附加到每次 promptSession 的 context（如 allowDegradedKnowledge），与内置字段合并。 */
  promptOptions?: Record<string, unknown>;
  renderAssistantMessage?(args: {
    entry: AssistantChatEntry;
    following: CustomSessionEntry[];
  }): ReactNode;
  renderCustomEntry?(entry: CustomSessionEntry): ReactNode | null;
  /** Radar panel chrome: context chip, privacy switches, close button. */
  headerExtra?: ReactNode;
  /** The radar agent has no filesystem tools, so uploading files would go nowhere. */
  hideAttachments?: boolean;
  /** Mock / unconfigured mode: composer stays visible but cannot send. */
  disableSendReason?: string;
  /** Applied to every outgoing prompt (contact redaction). */
  sanitizeOutgoing?(text: string): string;
  /** 快捷建议：纯文本，或与技能绑定的 { label, prompt, skill } —— prompt 带 `/skill` 前缀以便时间线显示技能 chip。 */
  suggestions?: ChatSuggestion[];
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

export type AssistantChatEntry = {
  kind: 'message';
  id: string;
  role: 'assistant';
  text: string;
  thinking?: string;
  streaming: boolean;
};

function isChatEntry(e: SessionEntry): e is ChatEntry {
  return e.kind === 'message' || e.kind === 'tool' || e.kind === 'event';
}

function followingCustomsUntilMessage(entries: SessionEntry[], start: number): CustomSessionEntry[] {
  const entry = entries[start];
  if (entry?.kind !== 'message' || entry.role !== 'assistant') return [];
  for (let j = start + 1; j < entries.length; j++) {
    const next = entries[j];
    if (next.kind === 'message' && next.role === 'assistant') return [];
    if (next.kind === 'message' && next.role === 'user') break;
  }
  let lo = 0;
  for (let j = start - 1; j >= 0; j--) {
    const candidate = entries[j];
    if (candidate?.kind === 'message' && candidate.role === 'user') {
      lo = j + 1;
      break;
    }
  }
  let hi = entries.length;
  for (let j = start + 1; j < entries.length; j++) {
    const candidate = entries[j];
    if (candidate?.kind === 'message' && candidate.role === 'user') {
      hi = j;
      break;
    }
  }
  const following: CustomSessionEntry[] = [];
  for (let j = lo; j < hi; j++) {
    if (entries[j].kind === 'custom') following.push(entries[j] as CustomSessionEntry);
  }
  return following;
}

function UserSkillMessage({ text, skillNames }: { text: string; skillNames?: readonly string[] }) {
  const parsed = parseLeadingSkillSlash(text, skillNames);
  if (!parsed) return <ChatMessage role="user" text={text} />;
  return (
    <ChatMessage role="user" text={text}>
      <span className="ui-chat-skill-line">
        <span className="ui-skill-chip" data-testid="timeline-skill-chip">技能 · {parsed.name}</span>
        {parsed.rest ? <span>{parsed.rest}</span> : null}
      </span>
    </ChatMessage>
  );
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
  const { agent, sessionId, session, actions, title, api: apiOverride, active = true, draft, onSessionCreated, renderApprovalCard, toolbarExtra, hideWorkspace, onBeforeSend, emptyCopy, hideToolNames, composerSkills, promptOptions, renderAssistantMessage, renderCustomEntry, headerExtra, hideAttachments, disableSendReason, sanitizeOutgoing, suggestions, hideSessionHeader, emptySessionView = 'composer' } = props;
  const api = apiOverride ?? (window.sparkii as SparkiiApi);
  const { reportError } = useErrors();
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [queues, setQueues] = useState<QueueMap>({ steering: [], followUp: [] });
  const [drafts, setDrafts] = useState<QueueMap>({ steering: [], followUp: [] });
  const [models, setModels] = useState<string[]>([]);
  const [defaultModel, setDefaultModel] = useState<string | null>(null);
  const [model, setModel] = useState<string | null>(null);
  const [provider, setProvider] = useState<string>('deepseek');
  const [supportsImages, setSupportsImages] = useState<Record<string, boolean>>({});
  const [visionWarning, setVisionWarning] = useState<string | null>(null);
  const [modelCompatibility, setModelCompatibility] = useState<Record<string, ModelCompatibilityInfo>>({});
  const [modelNotice, setModelNotice] = useState<ModelNotice | null>(null);
  // 软偏好提示只是「换一个更好」的建议：用户关掉后，本次会话里同一个模型不再弹。
  const [dismissedHintModel, setDismissedHintModel] = useState<string | null>(null);
  // 发不出去时必须说话：notice 说明原因与去处，unsent 留住用户刚打的字。
  // 与平台对话区（src/surface/standard-chat.tsx）对齐：雷达原先只认 runtime_error，
  // 于是 prompt_error 一来，用户的话就消失了。
  const [sendNotice, setSendNotice] = useState<SendNotice | null>(null);
  const [unsent, setUnsent] = useState<string | null>(null);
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
  const suggestionItems = (suggestions ?? []).map((entry) => typeof entry === 'string' ? { label: entry, prompt: entry, skill: undefined } : entry);
  const chatSkills = composerSkills !== undefined ? composerSkills : skills;
  const skillNames = chatSkills === null ? undefined : chatSkills?.map((row) => row.name);

  useEffect(() => { modelRef.current = model; }, [model]);
  useEffect(() => { sessionIdRef.current = sessionId; }, [sessionId]);
  useEffect(() => {
    if (composerSkills !== undefined) return;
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
  }, [agent.id, agent.name, api, composerSkills, draft, reportError, sessionId]);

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
    setUnsent(null);
    setBlockedForModel(false);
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
      if (p?.type === 'runtime_error') {
        // 带 errorId 的是主进程已经写入错误中心的那一行，由 App 统一上报；这里只管 Pi 自己的报错。
        if (typeof p?.errorId === 'string') return;
        reportError(typeof p?.message === 'string' ? p.message : 'Pi 运行时错误', { source: agent.name });
        return;
      }
      if (p?.type === 'prompt_error') {
        // Pi 的 prompt 是“先回成功再说”的：没模型 / 没 API Key 这类校验失败只会走这里回来
        // （见 packages/agent-host/src/pi-sdk-runtime.ts）。不接它，发送就彻底静默了。
        setBusy(false);
        setStopping(false);
        setSendNotice(noticeForPromptError(typeof p?.message === 'string' ? p.message : ''));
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

  const send = (text: string, attachments: ComposerAttachment[] = []) => {
    jumpToLatest();
    const display = attachments.length ? `${attachments.map((a) => `📎 ${a.name}`).join(' ')}\n${text}` : text;
    const prompt = outgoing(display);
    const chatAttachments: ChatAttachment[] = attachments.map(({ path, name, size, type }) => ({ path, name, size, type }));
    const hasImage = attachments.some((a) => a.type?.startsWith('image/'));
    const selectedModel = model ?? defaultModel;
    const selectedModelId = modelIdOf(selectedModel);
    // 没模型就不发：消息留在界面里，并说清为什么、下一步去哪里（不静默吞消息）。
    if (modelOptionsLoaded && !hasConfiguredModel(model, defaultModel)) {
      setUnsent(display);
      setSendNotice(MODEL_NOTICE);
      setBlockedForModel(true);
      return;
    }
    setUnsent(null);
    setSendNotice(null);
    setBlockedForModel(false);
    setVisionWarning(hasImage && selectedModel && supportsImages[selectedModelId] === false
      ? '当前模型不支持图片输入，发送后图片将被忽略，建议切换为支持视觉的模型。'
      : null);
    setModelNotice(modelRequirementNotice(modelCompatibility[selectedModelId]));

    if (isBusy && sessionId) {
      // 第 5 参（promptOptions）只在确实有时才出现，保持历史调用形状不变。
      const followUpExtra = withExtra(undefined);
      const followUp = () => api.promptSession(
        sessionId,
        prompt,
        { behavior: 'followUp' },
        chatAttachments.length ? chatAttachments : undefined,
        ...(followUpExtra !== undefined ? [followUpExtra] : []),
      )
        .catch((e: any) => reportError(String(e?.message ?? e), { source: agent.name }));
      if (onBeforeSend) {
        void onBeforeSend().then(followUp).catch((e: any) => reportError(String(e?.message ?? e), { source: agent.name }));
        return;
      }
      void followUp();
      return;
    }

    setBusy(true);
    const proceed = () => api.promptSession(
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
        setUnsent(display);
        setSendNotice(
          noticeForPromptResult(res)
          ?? { reason: `这条消息没有发出：${String(res?.error ?? '发送失败')}`, pane: 'llm', actionLabel: '打开设置' },
        );
        reportError(String(res?.error ?? '发送失败'), { source: agent.name });
        setBlockedForModel(false);
        setBusy(false);
        return;
      }
      setUnsent(null);
      setSendNotice(null);
      setBlockedForModel(false);
      if (!sessionId && res?.sessionId) {
        actions.openSession(res.sessionId);
        onSessionCreated?.(res.sessionId, display);
      }
    }).catch((e: any) => {
      setUnsent(display);
      setSendNotice(noticeForPromptError(String(e?.message ?? e)));
      setBlockedForModel(false);
      reportError(String(e?.message ?? e), { source: agent.name });
      setBusy(false);
    });

    if (onBeforeSend) {
      void onBeforeSend().then(proceed).catch((e: any) => {
        reportError(String(e?.message ?? e), { source: agent.name });
        setBusy(false);
      });
      return;
    }
    void proceed();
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
  const hideCompletedTools = new Set(hideToolNames ?? []);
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
  let visibleCount = 0;
  const foldedCustomIds = new Set<string>();
  // 极简档不画已完成的工具卡，但用户仍要能自查：把一次答复里被折叠的工具调用收起来，
  // 在答复末尾给一行“调用了 N 个工具 · 展开”（默认收起）。与平台对话区一致。
  let foldedTools: Array<Extract<ChatEntry, { kind: 'tool' }>> = [];
  const flushFoldedTools = () => {
    if (foldedTools.length === 0) return;
    const group = foldedTools;
    foldedTools = [];
    timeline.push(
      <ToolCallSummary key={`folded-tools:${group[0].id}`} count={group.length}>
        {group.map((entry) => (
          <ToolCard key={entry.id} toolName={toolLabel(entry.toolName)} input={entry.input} result={entry.result} isError={entry.isError === true} />
        ))}
      </ToolCallSummary>,
    );
    visibleCount += 1;
  };
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.kind === 'message' && entry.role === 'assistant') {
      const following = followingCustomsUntilMessage(entries, i);
      if (renderAssistantMessage) {
        for (const custom of following) foldedCustomIds.add(custom.id);
      }
      const rendered = renderAssistantMessage
        ? renderAssistantMessage({ entry: entry as AssistantChatEntry, following })
        : <ChatMessage role="assistant" text={entry.text} thinking={entry.thinking} streaming={entry.streaming}><Markdown text={entry.text} /></ChatMessage>;
      timeline.push(
        isValidElement(rendered)
          ? cloneElement(rendered, { key: entry.id })
          : <Fragment key={entry.id}>{rendered}</Fragment>,
      );
      visibleCount += 1;
      continue;
    }
    if (entry.kind === 'custom') {
      if (foldedCustomIds.has(entry.id)) continue;
      const custom = renderCustomEntry?.(entry) ?? null;
      if (custom) {
        timeline.push(<Fragment key={entry.id}>{custom}</Fragment>);
        visibleCount += 1;
      }
      continue;
    }
    if (entry.kind === 'tool' && isFoldedToolCall(entry, detailLevel)) {
      // 被详略档折叠的工具调用：别让它们彻底消失，先攒着，等这次答复说完再给一行摘要。
      const completed = entry.result !== undefined && !entry.awaitingApproval;
      if (!(hideCompletedTools.has(entry.toolName) && completed)) foldedTools.push(entry);
      continue;
    }
    if (!isChatEntry(entry) || !shouldShowEntry(entry, detailLevel)) continue;
    if (entry.kind === 'message') {
      // 用户发话：上一轮答复到此为止，摘要落在用户这句话之前。
      flushFoldedTools();
      timeline.push(<UserSkillMessage key={entry.id} text={entry.text} skillNames={skillNames} />);
      visibleCount += 1;
      continue;
    }
    if (entry.kind === 'event') {
      timeline.push(<LifecycleCard key={entry.id} entry={entry} />);
      visibleCount += 1;
      continue;
    }
    const completed = entry.result !== undefined && !entry.awaitingApproval;
    if (hideCompletedTools.has(entry.toolName) && completed && detailLevel !== 'debug') continue;
    if (isDocumentReadTool(entry.toolName)) {
      const data = unwrapToolResult(entry.result)?.data as
        | { engine?: string; meta?: { quality?: RecognitionQualityValue; fileName?: string } }
        | undefined;
      const engine = data?.engine === 'native' || data?.engine === 'structure' ? data.engine : undefined;
      const qualityBar = (
        <RecognitionQuality
          quality={data?.meta?.quality}
          engine={engine}
          fileName={data?.meta?.fileName}
          compact={detailLevel === 'minimal'}
        />
      );
      if (detailLevel === 'minimal' && engine === 'structure') {
        timeline.push(<Fragment key={entry.id}>{qualityBar}</Fragment>);
        visibleCount += 1;
        continue;
      }
      timeline.push(
        <Fragment key={entry.id}>
          <ToolCard toolName={toolLabel(entry.toolName)} input={entry.input} result={entry.result} isError={entry.isError === true} awaitingApproval={entry.awaitingApproval} defaultOpen={detailLevel === 'debug'} />
          {qualityBar}
          {entry.awaitingApproval && renderApprovalCard ? renderApprovalCard(entry) : null}
        </Fragment>,
      );
      visibleCount += 1;
      continue;
    }
    timeline.push(
      <Fragment key={entry.id}>
        <ToolCard toolName={toolLabel(entry.toolName)} input={entry.input} result={entry.result} isError={entry.isError === true} awaitingApproval={entry.awaitingApproval} defaultOpen={detailLevel === 'debug'} />
        {entry.awaitingApproval && renderApprovalCard ? renderApprovalCard(entry) : null}
      </Fragment>,
    );
    visibleCount += 1;
  }
  flushFoldedTools();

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
        {unsent !== null && (
          <div data-testid="send-blocked-text">
            <ChatMessage role="user" text={unsent} />
          </div>
        )}
        {activeNotice && (
          <div className="chat-error" data-testid="send-blocked" role={sendNotice ? 'alert' : 'status'}>
            <span>{activeNotice.reason}</span>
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
        toolbarExtra={(
          <>
            {toolbarExtra}
          </>
        )}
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
        skills={composerSkills !== undefined ? composerSkills : skills}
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
