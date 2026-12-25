import type { ComponentType } from 'react';
import type { ChatEntry } from '@sparkii/ui';

export interface AgentDescriptor {
  id: string;
  name: string;
  surfaceType: string;
  knowledge?: {
    enabled: boolean;
    picker: 'hidden' | 'session';
    backend: 'bm25' | 'sparkiirag';
  };
}

export interface CustomSessionEntry {
  kind: 'custom';
  id: string;
  customType: string;
  data: Record<string, unknown>;
  timestamp?: number;
}

/** Unified session timeline entry: the platform chat entry types plus Pi custom JSONL rows. */
export type SessionEntry = ChatEntry | CustomSessionEntry;

export interface AgentSession {
  entries: SessionEntry[];
  streaming: boolean;
  status?: 'idle' | 'running' | 'done' | 'failed';
  result?: Record<string, unknown>;
  /** 快照读取中（首次进入 / 切会话 / 压缩重开）。 */
  loading?: boolean;
  /** 快照读取失败的原因；非 null 时 entries 仍是上一次成功快照，可调用 retry。 */
  error?: string | null;
  /** 重新读取快照；失败期间到达的事件会按序回放。 */
  retry?(): void;
  /** 当前 entries 属于哪条会话；切换会话后快照到达前不得拿上一条会话的 entries 判标题/内容。 */
  loadedSessionId?: string | null;
  meta: {
    model?: string | null;
    contextUsage?: { tokens?: number | null; contextWindow?: number; percent?: number | null } | null;
    workspacePath?: string | null;
    workspaceKind?: 'auto' | 'user';
    currentStep?: string | null;
    /** 会话输入文件（由平台从 workspace/DB 暴露），供自定义 surface 作为输入/原文使用。 */
    inputs?: { path: string; name?: string; missing?: boolean }[];
  };
}

export interface AgentSurfaceActions {
  newSession(): void;
  /**
   * 绑定“刚建出来的会话”：只跟随草稿（frame 还没绑会话时），否则不动作。
   * 首条 prompt 异步回来时走它——晚到的结果不能把用户从正在看的会话拖走。
   */
  openSession(id: string, title?: string): void;
  /**
   * 用户自己发起的“打开这条会话”（对话记录点一行、新建对话之后切到新会话）：
   * 与点侧栏那一行等价，无论 frame 当前是否已绑会话都要切过去。
   * 不提供时 surface 退回 openSession（旧行为）。
   */
  focusSession?(id: string): void;
  startWorkflow(payload: Record<string, unknown>): void | Promise<{ sessionId?: string }>;
  review(action: string, payload: Record<string, unknown>): void;
  /**
   * 请求导出。宿主在失败时必须 reject（而不是静默吞掉），surface 才能把
   * busy/success/error 三态摆给用户。返回 void 的老实现仍然合法。
   */
  requestExport(payload?: Record<string, unknown>): void | Promise<void>;
  /** 平台文件对话框；返回用户选择的文件路径（取消时无 path）。 */
  chooseDocument(opts?: { extensions?: string[] }): Promise<{ path?: string }>;
  /**
   * 跳到系统设置的指定 pane（如 `llm` / `knowledge`）。
   * 供"消息发不出去"这类提示给出一步到位的动作；宿主未提供时提示只写路径。
   */
  openSettings?(pane?: string): void;
  /**
   * 切到另一个智能体的页面（不改它的会话）：雷达导入超 8s 的「去标书写作」走它。
   * 不提供时那个次级动作不出现。
   */
  openAgent?(agentId: string): void;
  /**
   * 打开平台登录门（壳层现成的 `openPlatformLogin`）：F1「这台机器上的平台连接已过期」
   * 的 `[重新连接]` 直接调它。**不新开 IPC、不跳设置页**——重连本来就该回原位。
   */
  openPlatformLogin?(): void;
  /** 读取用户已选/会话输入/工作区内的文档字节，供 Agent 预览。 */
  readDocumentBytes(path: string): Promise<
    | { kind: 'pdf' | 'docx' | 'xlsx' | 'txt' | 'image'; fileName: string; fileSize: number; bytes: ArrayBuffer }
    | import('../../shared/contract-review/document-errors.js').DocumentReadFailure
  >;
}

export interface AgentSurfaceProps {
  agent: AgentDescriptor;
  sessionId: string | null;
  mode: 'live' | 'history';
  session: AgentSession;
  actions: AgentSurfaceActions;
  title?: string;
}

export type AgentSurfaceComponent = ComponentType<AgentSurfaceProps>;
