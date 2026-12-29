/**
 * 聊天时间线的行组件（已完成的条目只渲染一次）。
 *
 * 流式每拍只换掉尾条对象：`applyChatEvent` 增量替换被改的那一条，其余条目引用不变。
 * 因此只要行组件是 `React.memo` 且 props 是「条目对象 + 基本类型 + 稳定回调」，
 * 历史行在每一拍都会被 React 直接跳过 —— Markdown 只重算真正变化的那一条。
 *
 * 语义与逐条内联渲染逐字相同（custom 折叠、工具卡配对、详略档、审批卡、`isError` 展示都在这里）。
 * 三个物理副本（平台 standard-chat、标书 standard-chat-bid、雷达 radar-chat-surface）共用本模块，
 * 侧栏差异只有调用处传进来的 `label`（工具名人话化）与 `skillNames`。
 */
import { memo, useState, type ReactNode } from 'react';
import {
  ChatMessage,
  LifecycleCard,
  Markdown,
  RecognitionQuality,
  ToolCard,
  isDocumentReadTool,
  parseLeadingSkillSlash,
  unwrapToolResult,
  type ChatDetailLevel,
  type ChatEntry,
  type RecognitionQualityValue,
} from '@sparkii/ui';
import type { CustomSessionEntry } from './contract.js';
import { parseUserContextMessage } from './context-message.js';
import { stripDoneSentinelsForProvider } from '@sparkii/ui/trailing-sentinel';

export type AssistantChatEntry = {
  kind: 'message';
  id: string;
  role: 'assistant';
  text: string;
  thinking?: string;
  provider?: string;
  streaming: boolean;
  errorMessage?: string;
  stopReason?: string;
  errorId?: string;
  problemCode?: string;
  traceId?: string;
};

export type ToolChatEntry = Extract<ChatEntry, { kind: 'tool' }>;
export type EventChatEntry = Extract<ChatEntry, { kind: 'event' }>;

/** Markdown 只按文本比较：文本没变就不重新解析，父级重渲染也不会白算。 */
const MemoMarkdown = memo(Markdown);

export const AssistantRow = memo(function AssistantRow({
  entry,
  following,
  renderAssistantMessage,
}: {
  entry: AssistantChatEntry;
  following: CustomSessionEntry[];
  renderAssistantMessage?(args: { entry: AssistantChatEntry; following: CustomSessionEntry[] }): ReactNode;
}) {
  const text = stripDoneSentinelsForProvider(entry.text, entry.provider);
  if (renderAssistantMessage) return <>{renderAssistantMessage({ entry: { ...entry, text }, following })}</>;
  // 空内容占位（例如仅含 toolCall 的 assistant 轮）不渲染成空白气泡；
  // 有 thinking / 文本时正常显示，工具卡由独立的工具行渲染。
  if (!text.trim() && !(entry.thinking ?? '').trim()) return null;
  return (
    <ChatMessage role="assistant" text={text} thinking={entry.thinking} streaming={entry.streaming}>
      <MemoMarkdown text={text} />
    </ChatMessage>
  );
});

export const UserRow = memo(function UserRow({ text, skillNames }: { text: string; skillNames?: readonly string[] }) {
  const [openSegment, setOpenSegment] = useState<number | null>(null);
  const contextMessage = parseUserContextMessage(text);
  if (contextMessage.segments.length > 0) {
    const body = contextMessage.body;
    return (
      <ChatMessage role="user" text={body}>
        <div className="ui-user-context" data-testid="user-context">
          {contextMessage.segments.map((segment, index) => (
            <div key={`${segment.kind}:${index}`} className="ui-user-context-seg">
              <button
                type="button"
                className="ui-user-context-summary"
                data-testid="user-context-summary"
                aria-expanded={openSegment === index}
                onClick={() => setOpenSegment((current) => current === index ? null : index)}
              >
                {segment.summary} · {openSegment === index ? '收起' : '查看'}
              </button>
              {openSegment === index && (
                <pre className="ui-user-context-raw" data-testid="user-context-raw">{segment.raw}</pre>
              )}
            </div>
          ))}
          {body ? <div className="ui-user-context-body">{body}</div> : null}
        </div>
      </ChatMessage>
    );
  }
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
});

export const EventRow = memo(function EventRow({ entry }: { entry: EventChatEntry }) {
  return <LifecycleCard entry={entry} />;
});

/**
 * 一条工具调用（含 `document.read` 的识别质量条与待审批的审批卡）。
 * `label` 是已经人话化过的工具名：各智能体的 tool-labels 在调用处解析，本模块不认业务。
 */
export const ToolRow = memo(function ToolRow({
  entry,
  label,
  detailLevel,
  renderApprovalCard,
}: {
  entry: ToolChatEntry;
  label: string;
  detailLevel: ChatDetailLevel;
  renderApprovalCard?(entry: ToolChatEntry): ReactNode;
}) {
  const approval = entry.awaitingApproval && renderApprovalCard ? renderApprovalCard(entry) : null;
  if (isDocumentReadTool(entry.toolName)) {
    const data = unwrapToolResult(entry.result)?.data as
      | { engine?: string; meta?: { quality?: RecognitionQualityValue; fileName?: string } }
      | undefined;
    const engine = data?.engine === 'native' || data?.engine === 'structure' || data?.engine === 'vision' ? data.engine : undefined;
    const qualityBar = (
      <RecognitionQuality
        quality={data?.meta?.quality}
        engine={engine}
        fileName={data?.meta?.fileName}
        compact={detailLevel === 'minimal'}
      />
    );
    if (detailLevel === 'minimal' && (engine === 'structure' || engine === 'vision')) return qualityBar;
    return (
      <>
        <ToolCard toolName={label} input={entry.input} result={entry.result} isError={entry.isError === true} awaitingApproval={entry.awaitingApproval} defaultOpen={detailLevel === 'debug'} />
        {qualityBar}
        {approval}
      </>
    );
  }
  return (
    <>
      <ToolCard toolName={label} input={entry.input} result={entry.result} isError={entry.isError === true} awaitingApproval={entry.awaitingApproval} defaultOpen={detailLevel === 'debug'} />
      {approval}
    </>
  );
});

/** 极简档收起的工具卡：工具名已人话化，`input/result` 引用稳定，展开状态留在组件内部。 */
export const FoldedToolCard = memo(ToolCard);
