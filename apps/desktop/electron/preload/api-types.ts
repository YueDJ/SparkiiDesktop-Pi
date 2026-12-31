import type { RuntimePoolSnapshot } from '@sparkii/agent-host';
import type {
  ContractConfigRefreshRequest,
  ContractConfigViewState,
  ContractExportRequest,
  ContractExportResult,
  ContractPreflightRequest,
} from '../../shared/contract-review/types-config.js';
import type {
  ContractCancelReviewRequest,
  ContractCancelReviewResult,
  ContractGetReviewRequest,
  ContractGetReviewResult,
  ContractListReviewsRequest,
  ContractListReviewsResult,
  ContractPreflightIpcResult,
  ContractSaveDecisionRequest,
  ContractSaveDecisionResult,
  ContractStartReviewApiRequest,
  ContractStartReviewResult,
} from '../../shared/contract-review/runtime-types.js';
import type { DocumentStructure } from '@sparkii/connectors';
import type { ProjectAccountView, ProjectOwnershipKind } from '../../shared/bid-project/project-ownership.js';
import type { ProjectSourceSnapshot } from '../../shared/bid-project/project-store.js';
import type {
  DiagnosticsExportRecord, DiagnosticsExportRequest, DiagnosticsExportResult, DiagnosticsPreview,
  DiagnosticsSessionOption, RecentLogRow, RecentLogsResult,
} from '../../shared/diagnostics/types.js';
export type {
  DiagnosticsExportRecord, DiagnosticsExportRequest, DiagnosticsExportResult, DiagnosticsPreview,
  DiagnosticsProblemSummary, DiagnosticsSessionOption, DiagnosticsPreviewWindow, DiagnosticsRange,
  RecentLogRow, RecentLogsResult,
} from '../../shared/diagnostics/types.js';

export interface ProviderEntryInfo {
  id: string;
  name: string;
  kind: 'builtin' | 'custom';
  baseUrl: string;
  apiKeyAuth: boolean;
  oauthAuth: boolean;
  api?: 'openai-completions' | 'anthropic-messages';
}

export type ChatQueueName = 'steering' | 'followUp';

export type ChatQueueMutation =
  | { action: 'edit'; queue: ChatQueueName; index: number; text: string }
  | { action: 'delete'; queue: ChatQueueName; index: number }
  | { action: 'move'; queue: ChatQueueName; fromIndex: number; toIndex: number }
  | { action: 'transfer'; queue: ChatQueueName; index: number; targetQueue: ChatQueueName };

export interface ChatQueueState {
  streaming: boolean;
  steering: string[];
  followUp: string[];
  isCompacting?: boolean;
  contextUsage?: { tokens?: number | null; contextWindow?: number; percent?: number | null } | null;
}

export interface DraftPromptContext {
  profileId?: string;
  workspacePath?: string | null;
  workspaceKind?: 'auto' | 'user';
  model?: string | null;
  thinkingLevel?: string | null;
  permissionMode?: 'ask' | 'auto_review';
  /**
   * Opt into degraded knowledge mode: when the agent's RAG backend is not
   * configured, still open/prompt the session instead of failing the gate.
   * Product §15 requires the material line to keep working when RAG is down.
   * Defaults to false — agents whose knowledge line is mandatory (knowledge-qa)
   * keep the strict gate and its "configure RAG first" message.
   */
  allowDegradedKnowledge?: boolean;
  /** Serializable cross-agent handoff context; never interpreted as authority. */
  promptContext?: Record<string, unknown>;
  /** Optional main-authoritative external target guard before the handoff creates a session. */
  externalTarget?: { service: string; targetTenderId: string; action?: string };
  /** References to agent-owned data files, read and staged by main (not arbitrary paths). */
  files?: AgentDataFileRef[];
}

export interface AgentDataFileRef {
  agentId: string;
  path: string;
  name?: string;
}

export interface AgentDataErrorResult { ok: false; error: { code: string; message: string } }
export type AgentDataSimpleResult = { ok: true } | AgentDataErrorResult;
export type AgentDataReadResult = { ok: true; content: string } | AgentDataErrorResult;
export type AgentDataListResult = { ok: true; entries: Array<{ name: string; type: 'file' | 'directory' }> } | AgentDataErrorResult;
export type AgentDataSealResult = { ok: true; ref: string } | AgentDataErrorResult;
export type AgentDataUnsealResult = { ok: true; value: string } | AgentDataErrorResult;

export type ConnectorMode = 'mock' | 'live';
export interface ConnectorPublicConfig {
  ok: true;
  configured: boolean;
  mode: ConnectorMode | 'disabled';
  /** 来源：平台托管时地址与凭据都来自平台会话，旧文件只供诊断（不再翻译成 mock）。 */
  source: 'platform' | 'local';
  /** 平台托管（含 expired/revoked 的无票态）。托管态永不渲染手填入口。 */
  managed: boolean;
  /** 旧连接已被 supersede：只保留存在性，不参与连接。 */
  superseded?: boolean;
  baseUrl?: string;
  timeoutMs?: number;
}
export interface ConnectorSaveConfig {
  mode: ConnectorMode;
  baseUrl?: string;
  timeoutMs?: number;
  token?: string;
}
export interface ConnectorRequest {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  action?: string;
  query?: Record<string, string | number | boolean | undefined>;
  json?: unknown;
  bytes?: Uint8Array;
  /** Main-owned multipart metadata; renderer-supplied values are never trusted. */
  multipart?: { field: string; filename: string; contentType: string };
  headers?: Record<string, string>;
  idempotencyKey?: string;
  /** Internal main-owned hint: 0 disables transport retries (sync GET/writes). */
  maxRetries?: 0;
  signalId?: string;
  /** `bytes` forces the response body to stay raw bytes even for JSON/text/xml content-types (attachment downloads). */
  responseType?: 'bytes';
}
export type ConnectorRequestResult =
  | { ok: true; status: number; headers: Record<string, string>; data: unknown; requestId: string }
  | { ok: false; error: { code: string; status?: number; requestId?: string; retryable?: boolean; retryAfterMs?: number; message: string; current?: unknown; opportunityCurrent?: unknown; accountCurrent?: unknown; contactCurrent?: unknown; allowedNextStages?: string[] } };
export type ConnectorConfigResult = ConnectorPublicConfig | AgentDataErrorResult;
export type ConnectorSimpleResult = AgentDataSimpleResult;
export type ConnectorLocalActionResult = { ok: true; data?: unknown } | AgentDataErrorResult;
export type ConnectorSubscribeResult = { ok: true; subscriptionId: string } | AgentDataErrorResult;

export type ChooseDocumentOptions = { extensions?: string[] };

export type DocumentKind = 'pdf' | 'docx' | 'xlsx' | 'txt' | 'image';

import type { ContractDocumentErrorPayload, DocumentReadFailure } from '../../shared/contract-review/document-errors.js';

export type ReadDocumentBytesResult =
  | { kind: DocumentKind; fileName: string; fileSize: number; bytes: ArrayBuffer }
  | DocumentReadFailure;

export type GrantDocumentPathResult =
  | { ok: true; path: string }
  | { ok: false; error: ContractDocumentErrorPayload };

/** `sparkii:parseDocumentPreview`：渲染层预览用文档解析（扫描件走 OCR）。 */
export type ParseDocumentPreviewResult =
  | { ok: true; text: string; engine?: string; meta?: Record<string, unknown>; structure?: DocumentStructure }
  | { ok: false; error: string; code?: string }
  | DocumentReadFailure;

export interface ChatAttachment {
  path: string;
  name: string;
  size?: number;
  type?: string;
}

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
  traceId?: string;
  sessionId?: string;
}

export interface ErrorPage {
  items: ErrorRecord[];
  totalGroups: number;
  unreadGroups: number;
  hasMore: boolean;
  nextOffset: number;
}

export interface OpenChatSessionResult {
  /** 已提交条目：进程活着时是 `getBranch()`，已释放时是 JSONL 正文（不含 header）。 */
  entries?: unknown[];
  /** 未入树的那句 assistant 全文；进程已释放时恒为 null。 */
  streamingMessage?: unknown | null;
  /** 来自 `get_state.isStreaming`；气泡是否转圈只看这个字段。 */
  streaming?: boolean;
  inputs?: Array<{ path: string; name?: string; missing?: boolean }>;
}

export type KnowledgeSelection =
  | { mode: 'ids'; datasetIds: string[] }
  | { mode: 'all' };

/** 远端知识后端的判别值（`bm25` 是本地语料，不经凭据与网络）。 */
export type KnowledgeBackendId = 'sparkiirag' | 'sparkiionto';

export type KnowledgeAgentBinding = { agentId: string; defaultDatasetId: string };

/** `sparkii:saveKnowledgeSettings` 的写入载荷：URL 写严格，空 token 不覆盖已存凭据。 */
export type KnowledgeSettingsPartial = {
  baseUrl?: string;
  similarityThreshold?: number;
  vectorSimilarityWeight?: number;
  bindings?: KnowledgeAgentBinding[];
  apiKey?: string;
};

/** 探活可带入未保存的临时值（设置页"测试连接"先测后存）。 */
export type KnowledgeProbeOverride = { baseUrl?: string; apiKey?: string | null };

/**
 * 大模型服务商的探活覆盖：地址与 API 类型取设置页当前表单值。
 * Key 不进这里（仍走第二个参数），留空时主进程回退到已保存的 Key。
 */
export type ProviderProbeOverrideInput = {
  baseUrl?: string;
  api?: 'openai-completions' | 'anthropic-messages';
};

export type KnowledgeProbeError = {
  code: string;
  message: string;
  reason: 'unreachable' | 'unauthorized' | 'forbidden' | 'unsupported' | 'unhealthy' | 'invalid_config';
};

export type KnowledgeProbeDataset = { id: string; name: string };

export type KnowledgeProbeResult = {
  ok: boolean;
  backend: KnowledgeBackendId;
  /** 归一化后的地址（探活实际使用的那个）。 */
  baseUrl?: string;
  /** 仅 Onto 的 `/info` 能力协商结果。 */
  info?: {
    product: string;
    version: string;
    api_version: string;
    deployment_profile: string;
    retrieval: { backend: string; semantic_embeddings: boolean };
    capabilities: Record<string, boolean>;
  };
  datasets?: KnowledgeProbeDataset[];
  error?: KnowledgeProbeError;
};

/** `sparkii:probeOntologyGraph` 的图谱自检结果（只读，失败不阻断保存）。 */
export type OntologyGraphProbeResult = {
  ok: boolean;
  nodeCount?: number;
  edgeCount?: number;
  nodeTypes?: Record<string, number>;
  error?: string;
};


/** 自动更新共享数据类型：结构等价地重复声明契约 §3，字段名逐字一致。
 *  preload 层不得 import `electron/main/update/*`，故在此本地声明并导出。 */
export type UpdatePhase =
  | 'disabled' | 'idle' | 'checking' | 'available' | 'downloading'
  | 'readyToInstall' | 'installing' | 'restarting' | 'completed'
  | 'rolledBack' | 'error';

export interface UpdateProgress {
  percent: number;
  bytesDownloaded: number;
  bytesTotal: number;
  savePath: string | null;
}

export interface RemoteUpdateInfo {
  version: string;
  sequence: number;
  nonce: string;
  publishedAt: string;
  expiresAt: string;
  summary: string;
  highlights: string[];
  bytes: number;
  minSupportedVersion: string;
  allowDowngrade: boolean;
}

export interface LocalUpdateInfo {
  version: string;
  sequence: number;
  nonce: string;
  artifactPath: string;
  bytes: number;
  sha512: string;
  expiresAt: string;
  valid: boolean;
}

export type UpdateAuthState = 'ok' | 'logged_out' | 'auth_required' | 'access_denied';

export interface UpdateState {
  phase: UpdatePhase;
  currentVersion: string;
  baseUrl: string | null;
  autoCheck: boolean;
  lastCheckedAt: number | null;
  lastSuccessAt: number | null;
  remote: RemoteUpdateInfo | null;
  local: LocalUpdateInfo | null;
  progress: UpdateProgress | null;
  choiceRequired: boolean;
  errorCode: string | null;
  stateTampered: boolean;
  /** 平台更新鉴权态：未登录（不检查）/ 已登录但 401 需要登录 / 403 接入被关闭 / ok。 */
  authState?: UpdateAuthState;
  httpWarning: boolean;
  pendingApprovals: number;
  activeSessions: number;
}

export interface UpdateSettingsPublic {
  baseUrl: string;
  autoCheck: boolean;
  checkIntervalHours: number;
  checkOnStartup: boolean;
  startupDelaySeconds: number;
  checkOnNetworkResume: boolean;
  checkOnSystemResume: boolean;
  remindIntervalHours: number;
  requestTimeoutMs: number;
  autoDownload: false;
  isHttp: boolean;
  /** 更新源类型（不暴露票）：platform=登录态平台鉴权源（设置页只读）；manual/none=手填或未配置。 */
  source?: 'manual' | 'platform' | 'none';
}

export interface UpdateSettingsPatch {
  baseUrl?: string;
  autoCheck?: boolean;
  checkIntervalHours?: number;
  checkOnStartup?: boolean;
  startupDelaySeconds?: number;
  checkOnNetworkResume?: boolean;
  checkOnSystemResume?: boolean;
  remindIntervalHours?: number;
  requestTimeoutMs?: number;
}

export interface UpdateActionResult {
  ok: boolean;
  reason?: string;
  message?: string;
}

export interface UpdateStatusSummary {
  phase: UpdatePhase;
  percent: number | null;
  label: string;
  version: string | null;
}

/** Generic workspace file operation request/result (platform capability, no business semantics). */
/**
 * P0 产物版本事件（设计 §4.1）。`path` 永远是工作区相对路径；渲染层不接触绝对路径。
 * `kind`：P0 只发 `'artifact'`；`'pipeline'` 是 P1 的运行时状态事件，字段先定义好。
 */
export type ArtifactChangeKind = 'artifact' | 'pipeline';

export interface ArtifactChange {
  path: string;
  version: string;
  kind: ArtifactChangeKind;
  /** 只在该路径已经不存在时出现；此时 `version` 为空串。 */
  deleted?: true;
}

export interface ArtifactEventPayload {
  workspaceId: string;
  seq: number;
  changes: ArtifactChange[];
}

/**
 * P1 管线运行时状态（设计 §4.1 / 附录 B5）：与 artifact 同通道、`kind:'pipeline'`。
 *
 * 渲染层（P1b）只订阅 `api.on('artifact')`，用 `isPipelineEventPayload` 区分两种载荷：
 * `pipeline` 载荷的 `changes` 恒为空数组（P0 的版本消费方会自然忽略），状态在 `tasks[]`。
 */
import type { PipelineFigureSnapshot } from '../../shared/artifacts/pipeline-events.js';

export type {
  PipelineAssetState,
  PipelineReferenceState,
  PipelineFigureSnapshot,
  PipelineEventPayload,
  PipelineReconcileInfo,
  PipelineLeaseInfo,
} from '../../shared/artifacts/pipeline-events.js';
export { isPipelineEventPayload } from '../../shared/artifacts/pipeline-events.js';
export type { PipelineErrorCode } from '../../shared/artifacts/pipeline-constants.js';

/** 渲染层只持有 sessionId；`workspaceId` 由主进程按规范化根路径哈希算出来。 */
export interface ArtifactWorkspaceRef {
  workspaceId: string;
  /** 主进程当前事件序号：渲染层用它挡住挂载前/重放的旧载荷。 */
  seq: number;
}

/** 快照读的一条结果：版本 + 文本（见 `artifactsSnapshot`）。 */
export interface ArtifactSnapshotEntry {
  version: string;
  text: string;
}

export interface WorkspaceFileRequest {
  sessionId: string;
  /** Workspace-relative path. */
  path: string;
  content?: string;
  /** Base64 payload for the generic binary write capability. */
  bytesBase64?: string;
  to?: string;
}
export type WorkspaceFileResult =
  | { ok: true; op: string; path: string; content?: string; bytesBase64?: string; entries?: string[] }
  | { ok: false; code: 'DENIED' | 'INVALID' | 'IO_FAILED' | 'NO_SESSION' | 'NO_WORKSPACE'; reason: string };

/** 导出编译结果：写入结果 + 导出体检（正文引用/字面编号对不上时的提示）+ 本次格式摘要。 */
export type CompileDocxResult = WorkspaceFileResult & {
  warnings?: string[];
  /** 本次导出实际按哪套格式走（来自 `input/requirements.json` 的 `kind:'format'` 条目）。 */
  format?: import('../../shared/docx-format-summary.js').CompileFormatSummary;
  /** 交付闸门：缺字节的图块（`FIGURE_UNRESOLVED` 时给出；哪张图、哪一章、什么原因）。 */
  figures?: import('../../shared/manuscript/resolve.js').UnresolvedFigure[];
  /** 导出期版本变化（`VERSION_CHANGED` 时给出；审计里落 `{ref, version}`）。 */
  changes?: Array<{ ref: string; version: string; expectedVersion: string }>;
  /** 三类未完成态（`INCOMPLETE_STATE` 时给出：裸 pending: / 目录页码空 / 空章）。 */
  items?: import('../../shared/manuscript/export-readiness.js').IncompleteItem[];
  /**
   * 「共 N 处素材待人工替换」清单（导出成功时给出：素材占位图 + 封面字段）。
   * 占位图允许导出（owner 口径：导出后人工替换），但清单必须一并给出。
   */
  materials?: import('../../shared/manuscript/export-readiness.js').PendingMaterialItem[];
  /** 目录页码是怎么得到的（条目数 / 复量是否对齐 / 用的哪个转换器）。 */
  toc?: {
    entries: number;
    verified: boolean;
    corrections: number;
    pageCount: number;
    converter: string;
  };
};

/** P10 — generic workspace-root relocation result (no agent/business semantics). */
export type RelocateWorkspaceResult =
  | { ok: true; workspacePath: string }
  | {
      ok: false;
      code: string;
      reason: string;
      keptBothCopies?: boolean;
    };

/** Payload broadcast on `sparkii:event:workspace-relocated` after a successful move. */
export interface WorkspaceRelocatedEvent {
  sessionId: string;
  workspacePath: string;
}

/** A row returned by listChatSessions (generic platform shape, no business semantics). */
export interface ChatSessionListItem {
  id: string;
  /** Pi jsonl name; may be absent for sessions before their first turn. */
  title?: string;
  firstMessage: string;
  profileId?: string;
  /** Bound workspace root, used by project-scoped surfaces to group sessions. */
  workspacePath?: string;
  updatedAt: number;
  piFile: string | null;
  pinned: boolean;
  archived: boolean;
  sortOrder: number | null;
  empty?: boolean;
}

/**
 * 只读判重结果：`project.json.source.targetTenderId` 命中的那一份（没有 = `null`）。
 *
 * 存在理由：导入成功就切到标书写作，雷达 surface 卸载、渲染层的幂等 `Map` 随之销毁；
 * 跨导航的「同一商机不重复建项目」只能读盘上的 `project.json`。没有它，用户
 * 「切回雷达再点一次」就会多出一份项目 + 一条会话（真机实测）。
 */
export interface BidImportLookupInfo {
  /** 那一份项目的会话 id：拿到后只调 `openAgentSession`，不新建任何东西。 */
  sessionId: string;
  /** `project.json.name`（按钮次行「项目：<项目名>」用）。 */
  projectName?: string;
  /** `project.json.status`：`setup` / `drafting` / `exported`（本片只用来显示一句话）。 */
  status?: string;
  /** `source.importedAt`：多份并存时主进程已按它取最新的一份。 */
  importedAt?: number;
  /** `source.snapshot`（旧项目没有 / 非法字段按缺失）。 */
  snapshot?: ProjectSourceSnapshot;
}

export interface ProjectClaimConflictInfo {
  sessionId: string;
  projectId?: string;
  name?: string;
  targetTenderId: string;
  existingSessionId?: string;
  existingProjectId?: string;
  existingProjectName?: string;
  reason?: 'same-tender';
}

export interface ProjectClaimSucceededInfo {
  projectId: string;
  name: string;
  sessionId: string;
}

export interface ProjectClaimFailedInfo {
  projectId?: string;
  name?: string;
  sessionId: string;
  code: 'CLAIM_FAILED' | 'CLAIM_CONFLICT';
  message?: string;
}

export interface ProjectClaimBatchResult {
  ok: boolean;
  code?: 'IDENTITY_UNCONFIRMED' | 'CLAIM_FAILED' | 'CLAIM_CONFLICT';
  message?: string;
  retryable?: boolean;
  succeeded: ProjectClaimSucceededInfo[];
  conflicts: ProjectClaimConflictInfo[];
  failed: ProjectClaimFailedInfo[];
}

export interface ProjectOwnershipView {
  state: 'confirmed' | 'unconfirmed' | 'local';
  /** 不透明账号作用域（不含 userId 原文）。 */
  scopeId?: string;
  /** sessionId → 归属分类（由主进程按当前账号计算）。 */
  ownership: Record<string, ProjectOwnershipKind>;
}

export interface ProjectClaimPrecheckResult {
  ok: boolean;
  code?: 'IDENTITY_UNCONFIRMED' | 'CLAIM_FAILED';
  message?: string;
  conflicts: ProjectClaimConflictInfo[];
  failed?: ProjectClaimFailedInfo[];
}

/**
 * PR-2：
 * 「发交接单 + 建会话 + 建项目 + 打开」的**唯一**命令结果（成功判定点 = 主进程）。
 * `ok:true` 只在 `project.json` 落盘之后、且只发一次导航；`ok:false` 已在主进程回滚完成。
 */
export type BidImportCommandCode =
  | 'PLATFORM_OFFLINE'
  | 'PLATFORM_EXPIRED'
  | 'ROLE_DENIED'
  | 'TARGET_UNKNOWN'
  | 'TARGET_DENIED'
  | 'ATTACHMENT_FAILED'
  | 'ATTACHMENT_TOO_LARGE'
  | 'ATTACHMENT_UNREADABLE'
  | 'ATTACHMENT_METADATA_INVALID'
  | 'ATTACHMENT_DOWNLOAD_FAILED'
  | 'WORKSPACE_FAILED'
  | 'PROJECT_COMMIT_FAILED'
  | 'ALREADY_IMPORTING'
  | 'OPEN_FAILED'
  | 'IDENTITY_UNCONFIRMED';

export type BidImportCommandResult =
  | {
    ok: true;
    projectId: string;
    sessionId: string;
    workspacePath: string;
    importedMaterials: number;
    reused: boolean;
    /** 提交点之后才发现的残留（目前只有「交接目录删不掉」）。 */
    residue?: string[];
  }
  | {
    ok: false;
    code: BidImportCommandCode;
    message: string;
    retryable: boolean;
    /** Platform x-request-id from the failing (or last attachment) request, when one was made. */
    requestId?: string;
    residue?: string[];
  };

/** ── 记忆模块（renderer 视图类型；主进程是真相源） ─────────────────────── */
export type MemoryStatusView = 'active' | 'pending' | 'superseded';
export interface MemorySourceView { sessionId: string; excerpt: string; kind: 'extracted' | 'explicit' }
export interface MemoryEntryViewApi {
  id: string;
  text: string;
  status: MemoryStatusView;
  pinned: boolean;
  importance: number;
  createdAt: number;
  updatedAt: number;
  source: MemorySourceView | null;
  supersededBy: string | null;
  pendingOp: {
    op: 'ADD' | 'UPDATE' | 'SUPERSEDE';
    targetId?: string;
    proposedText?: string;
    projectId?: string;
    degradedFrom?: string;
  } | null;
  scope: string;
  usage: { lastAccessedAt: number | null; accessCount: number };
  sourceDeleted: boolean;
  projectId?: string;
  workspacePath?: string;
}
export interface MemoryScopeViewApi {
  scope: string;
  kind: 'user' | 'agent' | 'project' | 'episode';
  label: string;
  agentId?: string;
  projectId?: string;
  workspacePath?: string;
  archived?: boolean;
  corrupt?: boolean;
  warning?: string;
  entries: MemoryEntryViewApi[];
}
export interface MemorySettingsApi {
  enabled: boolean;
  autoExtract: boolean;
  idleConsolidation: boolean;
  halfLifeDays: { user: number; agent: number; project: number; episode: number };
  budgets: { user: number; agent: number; project: number };
  extractionDebounceMs: number;
  minUserTurns: number;
  consolidateIdleMinutes: number;
  consolidateIntervalHours: number;
}
export interface MemoryListResultApi {
  scopes: MemoryScopeViewApi[];
  pending: MemoryEntryViewApi[];
  agents: Array<{ id: string; name: string }>;
  projects: Array<{ projectId: string; workspacePath: string; name?: string }>;
  settings: MemorySettingsApi;
  ftsAvailable: boolean;
  warnings: string[];
}
export interface MemoryAddRequestApi {
  scope: string;
  text: string;
  pinned?: boolean;
  agentId?: string;
  workspacePath?: string;
  workspaceKind?: 'auto' | 'user';
  sessionId?: string;
  excerpt?: string;
}
export interface MemorySearchHitApi {
  id: string;
  scope: string;
  text: string;
  kind: 'memory' | 'episode';
  status?: MemoryStatusView;
  score: number;
  projectId?: string;
  workspacePath?: string;
  sessionId?: string;
  summary?: string;
}

export interface PlatformDatasetView {
  id: string;
  name: string;
  docCount: number;
}

export type PlatformLocalFallback = 'on' | 'off';
export type PlatformLlmCapability = 'chat' | 'toolCall' | 'reasoning' | 'thinking' | 'vision' | 'longContext';
export type PlatformLlmTokenSource = 'api_key' | 'session';
export type PlatformLlmState = 'A' | 'B' | 'C' | 'D' | 'unavailable';
export interface PlatformLlmErrorView {
  code: string;
  message?: string;
}
/**
 * 平台模型状态机 A/B/C/D 的只读派生视图（契约 §5 / §9 / §13）。
 * 绝不含平台 Key、会话票或任何可直接重放的凭据。
 */
export interface PlatformLlmView {
  state: PlatformLlmState;
  /** 用户在 D 态手动选择本地模型后为 true；界面据此常驻显示本地模式状态条。 */
  localMode: boolean;
  /** 断连事件序号：同一序号只弹一次 D 弹窗。 */
  disconnectId?: number;
  /** 自动恢复切回平台的序号：变化时界面弹一次「已恢复平台连接，切回平台模型」toast。 */
  recoverySeq?: number;
  baseUrl?: string;
  model?: string;
  contextWindow?: number;
  capabilities?: PlatformLlmCapability[];
  /** capabilities 是否由平台显式声明（缺失/空 = false，界面不弹兼容性警告）。 */
  capabilitiesDeclared?: boolean;
  wire?: 'openai-completions';
  tokenSource?: PlatformLlmTokenSource;
  /** base_url 为明文 http:// 时为 true（设置页显示一行提示）。 */
  http?: boolean;
  error?: PlatformLlmErrorView;
  refreshing?: boolean;
}

/**
 * `platform:status` 的只读模型（设计 v1.2 §3.3 第 2 条）。
 * 这里**永远不出现**票面值、密码或任何可直接重放的凭据：只有派生视图。
 */
export interface PlatformStatusView {
  state: 'loggedOut' | 'probing' | 'live' | 'degraded' | 'expired' | 'revoked';
  baseUrl: string;
  displayName?: string;
  email?: string;
  source: 'platform' | 'local';
  expiresAt?: string;
  features: { tenderRadar: boolean };
  /** 平台下发的模型路由地址（`policy.gateway_base_url`）。空/缺省 = 平台未提供，客户端回落本机配置。 */
  gatewayBaseUrl?: string;
  /** `policy.local_fallback`：缺失按 `on`；只约束已登录态 B/D，C 不受约束。 */
  localFallback?: PlatformLocalFallback;
  /** 平台模型状态机 A/B/C/D 与平台下发的模型配置（不含 Key/票）。 */
  platformLlm?: PlatformLlmView;
  datasets: PlatformDatasetView[];
  /** 本次 bootstrap 的知识库部分是降级结果（如平台 DB/ACL 抖动）：不清登录、保留本地默认绑定，界面灰显列表。 */
  knowledgePartial?: boolean;
  /** 首启且未做选择：界面据此在启动时出登录门（后续启动不出）。 */
  firstRun: boolean;
  /** 整页阻断：版本过低、平台不提供账号登录，或部署未开放客户端接入。 */
  blocked?: 'version' | 'unsupported' | 'access';
  requiredVersion?: string;
  /** 机器可读的状态附注（界面只按它选文案，不显示服务端 message）。 */
  notice?: 'access_disabled' | 'account_disabled' | 'auth_not_active' | 'server_error';
  /** 上一次自动请求的失败归类；`degraded` 时用于「无法连接平台 + 重试」。 */
  failure?: 'network' | 'server';
  /** DPAPI 不可用时为 false：界面要说「本次登录不会被记住」。 */
  remembered: boolean;
  deviceName?: string;
  revokedAt?: string;
  /**
   * 这台机器是否由平台托管（票未清即托管，含 expired / revoked / 登录回滚后的无票态）。
   * 唯一判据，界面不得再用 `state ∈ {live,degraded,probing}` 自行推导。
   */
  managed: boolean;
  /** 托管开始时间（持久化标记）；只用于诊断与文案。 */
  managedSince?: string;
  /** 托管标记落盘失败：界面必须能说「登录状态无法保存」，不能静默。 */
  managedSaveFailed?: boolean;
  /**
   * 平台 bootstrap 下发的 user.roles 只读副本（未登录/未 bootstrap 为 []）。
   * 仅用于界面按角色显示管理员入口（Main 的 openPlatformContractSettings 仍独立校验）；不含票/秘密。
   */
  roles?: string[];
}

export type PlatformLoginErrorCode =
  | 'BAD_CREDENTIALS'
  | 'ACCOUNT_DISABLED'
  | 'CLIENT_ACCESS_DISABLED'
  | 'FORBIDDEN'
  | 'SESSION_EXPIRED'
  | 'SESSION_REVOKED'
  | 'RATE_LIMITED'
  | 'VERSION_BLOCKED'
  | 'AUTH_NOT_ACTIVE'
  | 'UNSUPPORTED'
  | 'NETWORK'
  | 'INVALID_URL'
  | 'UNKNOWN';

export interface PlatformLoginResult {
  ok: boolean;
  code?: PlatformLoginErrorCode;
  requiredVersion?: string;
  /** 登录成功但配置读取失败：票有效，按登录成功处理（设计 v1.2 §2.2 第 7 步）。 */
  bootstrapFailed?: boolean;
}

export interface SparkiiApi {
  /**
   * Relocate a session's fixed workspace root to a user-chosen empty directory.
   * Platform capability — no business/agent branching. sessionId is unchanged.
   */
  relocateWorkspace(sessionId: string, newPath: string): Promise<RelocateWorkspaceResult>;
  workspaceRead(req: WorkspaceFileRequest): Promise<WorkspaceFileResult>;
  workspaceReadBytes(req: WorkspaceFileRequest): Promise<WorkspaceFileResult>;
  workspaceWrite(req: WorkspaceFileRequest): Promise<WorkspaceFileResult>;
  /** Generic binary write into the fixed workspace (PDF/DOCX/image/etc.). */
  workspaceWriteBytes(req: WorkspaceFileRequest): Promise<WorkspaceFileResult>;
  workspaceList(req: WorkspaceFileRequest): Promise<WorkspaceFileResult>;
  workspaceMkdir(req: WorkspaceFileRequest): Promise<WorkspaceFileResult>;
  workspaceDelete(req: WorkspaceFileRequest): Promise<WorkspaceFileResult>;
  workspaceRename(req: WorkspaceFileRequest): Promise<WorkspaceFileResult>;
  workspaceMove(req: WorkspaceFileRequest): Promise<WorkspaceFileResult>;
  /**
   * P0 产物版本：按路径取当前版本（内容 sha256）。path 必须是工作区相对路径；
   * 绝对路径 / 穿越 / 忽略项在主体服务里被丢弃，不会出现在返回里。
   */
  artifactsVersions(req: { sessionId: string; paths: string[] }): Promise<Record<string, string>>;
  /**
   * P3 统一快照接口：一次 fenced 读同时拿到 `version`（内容 sha256）与文本。
   * 列表页读**没打开的项目**只走它（`project-list-cache` 的失效键 = 版本）。
   */
  artifactsSnapshot(req: { sessionId: string; paths: string[] }): Promise<Record<string, ArtifactSnapshotEntry>>;
  /** P0：sessionId → workspaceId（+ 当前事件序号），渲染层据此过滤产物事件。 */
  artifactsResolveWorkspace(req: { sessionId: string }): Promise<ArtifactWorkspaceRef>;
  /** P1b 图位出口：人点「重试」→ 清零有界尝试并重新入队（不写正文、不改图源）。 */
  figureRetry(req: { sessionId: string; name: string }): Promise<{ ok: boolean; reason?: string }>;
  /** P1b：人工图 + 源已变时选「保留人工图」→ 只清 specDrift，不动 PNG。 */
  figureKeepManual(req: { sessionId: string; name: string }): Promise<{ ok: boolean; reason?: string }>;
  /** P1b：人工图 + 源已变时选「用新源重绘」→ 必须带 userConfirmed 令牌（先备份再写回）。 */
  figureRedraw(req: { sessionId: string; name: string; token: string }): Promise<{ ok: boolean; reason?: string }>;
  /**
   * P3「重新检查并补齐」：向管线投递一次 reconcile（不是第二个渲染入口）。
   * 成功后带本次对账发布的图快照，渲染层用与导出闸门同一判据列出还缺什么。
   */
  figureReconcile(req: { sessionId: string }): Promise<{
    ok: boolean;
    reason?: string;
    figures?: PipelineFigureSnapshot[];
  }>;
  /** Generic SVG/HTML → PNG render (bundled Chromium) written into the fixed workspace. */
  renderDiagram(req: {
    sessionId: string;
    path: string;
    /** 历史调用：手写/生成的 SVG 片段（服务层会套白底 shell）。 */
    svg?: string;
    /** 新口径：自包含 HTML 文档（结构图模板），给了它就整份用它。 */
    html?: string;
    sourceXml?: string;
    width?: number;
    height?: number;
    scale?: number;
  }): Promise<WorkspaceFileResult>;
  /** Generic MD + images → DOCX compile (user-initiated export). */
  compileDocx(req: {
    sessionId: string;
    outPath: string;
    title: string;
    chapters: Array<{ title: string; markdown: string; number?: number }>;
    images: string[];
    /** imageRef → 导出前取到的版本（I8）：编译期不符 ⇒ VERSION_CHANGED。 */
    imageVersions?: Record<string, string>;
    /** 封面可用字段：只写 project.json 里已有的项（没有的来源印占位框，不印 pending: 字面量）。 */
    cover?: { projectCode?: string | null };
    /** 界面上被跳过的空章节（只有标题、没正文）：与「空章」同一类未完成态，导出要拦。 */
    emptyChapters?: string[];
  }): Promise<CompileDocxResult>;
  getLocalSubject(): Promise<{ userId: string; roles: string[] }>;
  chooseDocument(opts?: ChooseDocumentOptions): Promise<{ path?: string }>;
  /**
   * 拖拽文件授权：路径只在 preload 内由 webUtils.getPathForFile(file) 从真实系统拖拽 File 取得，
   * renderer 不能传任意路径字符串；主进程还会校验主窗口 senderFrame、本地路径与文件类型。
   */
  grantDroppedDocument(file: File): Promise<GrantDocumentPathResult>;
  readDocumentBytes(path: string, sessionId?: string | null): Promise<ReadDocumentBytesResult>;
  /** 渲染层预览用文档解析：扫描版 PDF 走 OCR，权限与 readDocumentBytes 一致。 */
  parseDocumentPreview(path: string, sessionId?: string | null, includeStructure?: boolean): Promise<ParseDocumentPreviewResult>;
  runWorkflow(id: string, input: Record<string, unknown>): Promise<{ ok: boolean; sessionId?: string }>;
  prompt(text: string): Promise<{ ok: boolean }>;
  openChatSession(sessionId: string): Promise<OpenChatSessionResult>;
  listChatSessions(profileId?: string, opts?: { includeEmpty?: boolean }): Promise<ChatSessionListItem[]>;
  getChatSession(sessionId: string): Promise<unknown>;
  /**
   * Create an empty workspace-bound session WITHOUT dispatching a prompt (P9).
   * Returns the sessionId so callers can write workspace files / resume with a
   * later promptSession(sessionId, …). No LLM turn is triggered by this call.
   */
  createSession(context?: DraftPromptContext): Promise<{ ok: boolean; sessionId?: string; workspacePath?: string }>;
  openAgentWithContext(agentId: string, context?: DraftPromptContext, files?: AgentDataFileRef[]): Promise<{ ok: boolean; sessionId?: string; workspacePath?: string; error?: string }>;
  /**
   * 把已有会话交回壳层（不新建任何东西，「导入到标书写作」成功后的「打开标书项目」用它）。
   * 只接受与本进程会话表里归属一致的 (agentId, sessionId)，否则 fail-closed。
   */
  openAgentSession(agentId: string, sessionId: string): Promise<AgentDataSimpleResult>;
  /**
   * 只读判重：这个 `targetTenderId` 是不是已经导入过一份项目（PR-4a 跨导航幂等）。
   * **不新建会话/工作区、不写文件**；没有、读不到、被拒都是 `null`（调用方回落普通导入）。
   */
  bidImportLookup(agentId: string, targetTenderId: string): Promise<BidImportLookupInfo | null>;
  /**
   * 只读判重的**批量**版（PR-4 的列表行）：一次 IPC 拿整张列表的「哪条已导入」。
   * 返回 `targetTenderId → 最新一份`（同一商机多份时取 `source.importedAt` 最新，即 supersede）；
   * 没有导入过的商机**不在**返回对象里。同样不建会话/工作区、不写文件。
   */
  bidImportLookupBatch(agentId: string, targetTenderIds: string[]): Promise<Record<string, BidImportLookupInfo>>;
  /**
   * PR-2 的唯一导入命令（主进程）：复核一次 → 附件 → 建会话 → 交接单 → **提交 project.json**
   * → 只发一次导航。失败已在主进程回滚（残留走 `residue`）。
   */
  bidImportTender(request: {
    agentId: string;
    targetTenderId: string;
    source?: 'renderer' | 'tool';
    /** P2 additive: 机会详情导入时携带的机会 id（判重仍只看 targetTenderId）。 */
    opportunityId?: string;
    /** F4 的「新建一份」：显式新建第二份，跳过“已导入就复用”的判重（旧的不删）。 */
    force?: boolean;
  }): Promise<BidImportCommandResult>;
  /** P1-6：当前账号身份（渲染层只拿 {state, scopeId, email}，scopeId 为不透明值）。 */
  projectAccount(): Promise<ProjectAccountView>;
  /** P1-6：主进程按当前账号返回 sessionId → 归属分类（manual/current/unclaimed/foreign）。 */
  projectOwnership(): Promise<ProjectOwnershipView>;
  /** P1-6：旧交接单统一由主进程提交（accountId/snapshot 由主进程裁定）。 */
  projectImportFromHandoff(input: { sessionId: string }): Promise<{
    ok: boolean;
    projectId?: string;
    name?: string;
    savedCount?: number;
    residue?: string[];
    code?: 'IDENTITY_UNCONFIRMED' | 'NO_HANDOFF' | 'INVALID_ARGS' | 'PROJECT_COMMIT_FAILED';
    message?: string;
    retryable?: boolean;
  }>;
  /** P1-6：认领前冲突预检（只读）。 */
  projectClaimPrecheck(input: {
    items?: Array<{ sessionId: string; projectId?: string }>;
    sessionId?: string;
    projectId?: string;
  }): Promise<ProjectClaimPrecheckResult>;
  /** P1-6：旧 local 雷达项目认领（逐项原子写；accountId 由主进程解析）。 */
  projectClaim(input: {
    items?: Array<{ sessionId: string; projectId?: string }>;
    sessionId?: string;
    projectId?: string;
  }): Promise<ProjectClaimBatchResult>;
  agentDataRead(agentId: string, path: string, sessionId?: string): Promise<AgentDataReadResult>;
  agentDataWrite(agentId: string, path: string, content: string, sessionId?: string): Promise<AgentDataSimpleResult>;
  agentDataList(agentId: string, path: string, sessionId?: string): Promise<AgentDataListResult>;
  agentDataDelete(agentId: string, path: string, sessionId?: string): Promise<AgentDataSimpleResult>;
  agentDataSeal(agentId: string, value: string, sessionId?: string): Promise<AgentDataSealResult>;
  agentDataUnseal(agentId: string, ref: string, sessionId?: string): Promise<AgentDataUnsealResult>;
  agentDataDeleteSealed(agentId: string, ref: string, sessionId?: string): Promise<AgentDataSimpleResult>;
  connectorGetConfig(service: string, sessionId?: string): Promise<ConnectorConfigResult>;
  connectorSaveConfig(service: string, config: ConnectorSaveConfig, sessionId?: string): Promise<ConnectorConfigResult>;
  connectorDeleteCredential(service: string, sessionId?: string): Promise<ConnectorSimpleResult>;
  connectorRequest(service: string, request: ConnectorRequest, sessionId?: string): Promise<ConnectorRequestResult>;
  connectorCancel(service: string, operationId: string, sessionId?: string): Promise<ConnectorSimpleResult>;
  connectorSubscribe(service: string, request: ConnectorRequest, sessionId?: string): Promise<ConnectorSubscribeResult>;
  connectorUnsubscribe(subscriptionId: string): Promise<ConnectorSimpleResult>;
  /** Main-authoritative button-path guard shared with tool execution. */
  connectorValidateTarget(service: string, targetTenderId: string, action?: string, sessionId?: string): Promise<ConnectorSimpleResult>;
  connectorLocalAction(service: string, action: string, args?: Record<string, unknown>, sessionId?: string): Promise<ConnectorLocalActionResult>;
  promptSession(sessionId: string | null, text: string, options?: { behavior?: 'steer' | 'followUp' }, attachments?: ChatAttachment[], context?: DraftPromptContext): Promise<{ ok: boolean; sessionId?: string; behavior?: 'prompt' | 'steer' | 'followUp' }>;
  isolateSession(sessionId: string): Promise<AgentDataSimpleResult>;
  abortChat(sessionId: string): Promise<{ ok: boolean; cleared?: { steering: string[]; followUp: string[] } }>;
  getChatState(sessionId: string): Promise<ChatQueueState>;
  queueMutate(sessionId: string, mutation: ChatQueueMutation): Promise<{ ok: boolean; steering: string[]; followUp: string[] }>;
  setChatTitle(sessionId: string, title: string, source?: 'user' | 'agent'): Promise<{ ok: boolean; reason?: 'locked' }>;
  completeText(sessionId: string, text: string): Promise<{ ok: boolean; text?: string; provider?: string }>;
  listMemories(): Promise<MemoryListResultApi>;
  addMemory(req: MemoryAddRequestApi): Promise<MemoryEntryViewApi>;
  updateMemory(id: string, patch: { text?: string; pinned?: boolean; status?: 'active' | 'superseded' }): Promise<MemoryEntryViewApi>;
  deleteMemory(id: string, opts?: { mode?: 'normal' | 'privacy'; includeHistory?: boolean }): Promise<{ ok: true; removed: string[] }>;
  resolvePending(id: string, decision: 'approve' | 'reject'): Promise<{ ok: true; message?: string; entry?: MemoryEntryViewApi }>;
  archiveProject(workspacePath: string, archived: boolean): Promise<{ ok: true }>;
  getMemorySettings(): Promise<MemorySettingsApi>;
  saveMemorySettings(partial: Partial<MemorySettingsApi>): Promise<MemorySettingsApi>;
  rebuildMemoryIndex(): Promise<{ entries: number; corrupt: string[] }>;
  repairProjectMemory(workspacePath: string, mode: 'empty' | 'replace', content?: string): Promise<{ ok: true }>;
  searchMemory(query: string, opts?: { limit?: number; includeHistory?: boolean }): Promise<MemorySearchHitApi[]>;
  setSessionPinned(sessionId: string, pinned: boolean, profileId?: string): Promise<{ ok: boolean }>;
  setSessionArchived(sessionId: string, archived: boolean, profileId?: string): Promise<{ ok: boolean }>;
  setSessionOrder(sessionId: string, sortOrder: number | null, profileId?: string): Promise<{ ok: boolean }>;
  setChatModel(sessionId: string, model: string | null): Promise<{ ok: boolean }>;
  setChatThinkingLevel(sessionId: string, level: string | null): Promise<{ ok: boolean }>;
  setChatWorkspace(sessionId: string, path: string | null): Promise<{ ok: boolean }>;
  updateWorkflowState(sessionId: string, entry: Record<string, unknown>): Promise<{ ok: boolean }>;
  requestExportReport(sessionId: string, summary: Record<string, unknown>): Promise<{ ok: boolean; approved: boolean; error?: { code: string; message: string } }>;
  allocateAutoWorkspace(agentId: string): Promise<{ workspacePath: string }>;
  chooseWorkspace(opts?: { defaultPath?: string }): Promise<{ path?: string }>;
  openWorkspace(path: string): Promise<{ ok: boolean; error?: string }>;
  /** Write attachment bytes to a temp file with their real name and open them with the OS handler. */
  openAttachmentFile(args: { name: string; bytes: ArrayBuffer | Uint8Array }): Promise<{ ok: boolean; path?: string; error?: string }>;
  listUserSkills(): Promise<{
    agent: { id: string; name: string } | null;
    skills: Array<{ name: string; description: string; hasScripts: boolean; warnings: string[]; kind?: 'skill' | 'pack'; skillCount?: number }>;
  }>;
  listAgentSkills(agentId: string): Promise<{
    skills: Array<{ name: string; description: string; hasScripts: boolean; warnings: string[] }>;
  }>;
  previewUserSkill(sourceDir: string): Promise<
    | { ok: true; skill: { name: string; description: string; hasScripts: boolean; warnings: string[]; kind?: 'skill' | 'pack'; skillCount?: number }; destName: string }
    | { ok: false; reason: string; diagnostics?: string[] }
  >;
  chooseSkillFolder(): Promise<{ path?: string }>;
  importUserSkill(opts: { sourceDir: string; overwrite?: boolean }): Promise<
    { ok: true; name: string } | { ok: false; reason: string; name?: string; diagnostics?: string[] }
  >;
  uninstallUserSkill(opts: { name: string }): Promise<{ ok: true } | { ok: false; reason: string }>;
  openUserSkillsDir(): Promise<{ ok: true; path: string } | { ok: false; reason: string }>;
  getPathForFile(file: File): string;
  getModelOptions(agentId?: string): Promise<{ defaultModel: string | null; models: string[]; provider: string; supportsImages?: Record<string, boolean>; modelRequirements?: { requires: string[]; prefers?: string[] }; compatibleModels?: string[]; incompatibleModels?: string[]; modelCompatibility?: Array<{ modelId: string; compatible: boolean; missing: string[]; missingPreferred?: string[]; registered: boolean }> }>;
  listThinkingLevels(providerId: string, modelId: string): Promise<string[]>;
  deleteChatSession(sessionId: string): Promise<{ ok: boolean }>;
  getRuntimePool(): Promise<RuntimePoolSnapshot>;
  getDocumentParse(): Promise<{
    status: 'stopped' | 'starting' | 'parsing' | 'idle' | 'resident';
    fileName?: string;
    agentDisplayName?: string;
    page?: number;
    total?: number;
    idleRemainingSec?: number;
    waiting: Array<{ sessionId: string; agentDisplayName: string; fileName: string }>;
    circuitOpen?: boolean;
  }>;
  stopDocumentParse(): Promise<void>;
  releaseDocumentParse(): Promise<void>;
  cancelDocumentParseLoad(): Promise<void>;
  cancelQueuedSession(queueId: string): Promise<{ ok: boolean }>;
  releaseSessionSlot(sessionId: string): Promise<{ ok: boolean }>;
  listAgents(): Promise<Array<{
    id: string;
    name: string;
    surfaceType?: string;
    projectScoped?: boolean;
    declaresOntologyTools?: boolean;
    knowledge?: { enabled: boolean; picker: 'hidden' | 'session'; backend: 'bm25' | 'sparkiirag' };
  }>>;
  probeOntologyGraph(): Promise<OntologyGraphProbeResult>;
  listPendingApprovals(): Promise<unknown[]>;
  decideApproval(id: string, approved: boolean, note?: string, approvalScope?: 'once' | 'session' | 'trust-dir'): Promise<unknown>;
  decideApprovalsBatch?(ids: string[], approved: boolean, note?: string): Promise<{ ok: true; results: Array<{ id: string; status: 'approved' | 'denied' | 'skipped' | 'failed'; error?: string }>; decided: number; skippedHighRisk: number; skippedRequiresIndividual?: number }>;
  listSessionApprovals?(): Promise<SessionApprovalView[]>;
  revokeSessionApproval?(input: { sessionId: string; kind: 'shell' | 'tool'; toolName?: string; resourceKey?: string }): Promise<{ ok: boolean; revoked?: boolean }>;
  revokeAllSessionApprovals?(sessionId: string): Promise<{ ok: boolean; revoked?: number }>;
  auditApprovalUiAction?(action: 'pause-auto-popup' | 'resume-auto-popup' | 'dismiss-drawer'): Promise<{ ok: boolean }>;
  listTrustedDirs(): Promise<TrustedDirView[]>;
  addTrustedDir(path: string): Promise<{ ok: true; entry: TrustedDirView } | { ok: false; error: { code: string; message: string } }>;
  removeTrustedDir(path: string): Promise<{ ok: boolean }>;
  /**
   * 审计查询。不传 `limit` / `cursor` 时返回完整 `AuditEvent[]`（导出与旧调用方依赖这一点）；
   * 传了分页参数时返回 `AuditPage`（`{ rows, nextCursor, hasMore, total, facets }`）。
   * 实际联合类型见 `src/audit/audit-query.ts`；此处保持 `unknown[]` 是为了不破坏
   * `SettingsApi.queryAudit` 的窄签名。
   */
  queryAudit(filter: object): Promise<unknown[]>;
  getSettings(): Promise<unknown>;
  saveSettings(settings: unknown): Promise<unknown>;
  saveRagSettings(partial: {
    baseUrl?: string;
    similarityThreshold?: number;
    vectorSimilarityWeight?: number;
    bindings?: Array<{ agentId: string; defaultDatasetId: string }>;
    apiKey?: string;
  }): Promise<{ ok: boolean; error?: string }>;
  saveKnowledgeSettings(backend: KnowledgeBackendId, partial: KnowledgeSettingsPartial): Promise<{ ok: boolean; error?: string }>;
  saveDocumentParseSettings(partial: { idleMinutes: number; keepResident: boolean }): Promise<{ ok: true }>;
  listDocumentParseModules(): Promise<Array<{
    id: string;
    label: string;
    bundled?: boolean;
    installed: boolean;
    canDownload: boolean;
  }>>;
  retryDocumentParse(): Promise<{ ok: true }>;
  importDocumentParseModule(path?: string): Promise<{ ok: boolean; error?: string }>;
  downloadDocumentParseModule(id: string): Promise<{ ok: boolean; error?: string }>;
  testRagConnection(apiKey?: string | null): Promise<{ ok: boolean; datasets?: Array<{ id: string; name: string }>; error?: string }>;
  listRagDatasets(apiKey?: string | null): Promise<{ ok: boolean; datasets?: Array<{ id: string; name: string }>; error?: string }>;
  testKnowledgeConnection(backend: KnowledgeBackendId, override?: KnowledgeProbeOverride): Promise<KnowledgeProbeResult>;
  listKnowledgeDatasets(backend: KnowledgeBackendId, override?: KnowledgeProbeOverride): Promise<KnowledgeProbeResult>;
  getSessionKnowledge(sessionId: string): Promise<{ ok: boolean; selection: KnowledgeSelection | null; error?: string }>;
  setSessionKnowledge(sessionId: string, selection: KnowledgeSelection): Promise<{ ok: boolean; error?: string }>;
  openRagDocument(args: { backend?: KnowledgeBackendId; datasetId: string; documentId: string; fileName?: string }): Promise<{ ok: boolean; path?: string; error?: string }>;
  getApiKey(provider: string): Promise<string | null>;
  listProviders(): Promise<ProviderEntryInfo[]>;
  listModels(provider: string, apiKey?: string | null, override?: ProviderProbeOverrideInput): Promise<{ ok: boolean; models?: string[]; httpStatus?: number; reason?: string; error?: string }>;
  testConnection(provider: string, apiKey?: string | null, override?: ProviderProbeOverrideInput): Promise<{ ok: boolean; latencyMs?: number; httpStatus?: number; reason?: string; error?: string }>;
  /** 平台登录门的只读状态（不含票面值 / 密码）。 */
  platformStatus(): Promise<PlatformStatusView>;
  platformLogin(input: { baseUrl: string; email: string; password: string; remember?: boolean }): Promise<PlatformLoginResult>;
  platformLogout(input?: { clearManaged?: boolean }): Promise<{ ok: boolean }>;
  /** 用户点「重试」：重新拉一次 bootstrap（不清票）。 */
  platformRetry(): Promise<{ ok: boolean }>;
  /** 平台模型重试：重拉 bootstrap + `/api/v1/client/llm`（不清票）。 */
  platformLlmRetry(): Promise<{ ok: boolean }>;
  /** D 态用户手动选择本地模型：进入本地模式并开始恢复探活（不自动切换）。 */
  platformLlmUseLocal(): Promise<{ ok: boolean; error?: string }>;
  /** 「先不登录，只用本地 Agent」：只在首启写入标记，后续启动不再出门。 */
  platformDismiss(): Promise<{ ok: boolean }>;
  /** 用户主动点「登录」前强制重探 public_key。 */
  platformProbe(input?: { baseUrl?: string }): Promise<{ kind: 'ok' | 'unsupported' | 'network' }>;
  /** 重新拉取知识库数据集（平台模式下实时取，不落盘）。 */
  platformRefreshKnowledge(): Promise<{ ok: boolean; error?: string }>;
  /** 合同审核平台配置只读视图（脱敏 configSummary，无 etag/票/规则全文/clauses 原文）。 */
  contractConfigState(): Promise<ContractConfigViewState>;
  /** 刷新合同审核配置（forceAcl=true 强制无 If-None-Match；普通/强制单飞分键）。 */
  contractConfigRefresh(req?: ContractConfigRefreshRequest): Promise<ContractConfigViewState>;
  /** 立即更新：强制无 If-None-Match 拉取、应用并清除 newVersion。 */
  contractConfigUpdateNow(): Promise<ContractConfigViewState>;
  /** 管理员打开平台合同审核设置（Main 校验角色与 server.base_url 同源同 http/https）。 */
  openPlatformContractSettings(): Promise<{ ok: boolean; error?: string }>;
  /** R3 审核前 preflight：确定性识别合同类型/我方身份 + 规则清单预览（不返回规则全文/clauses 原文）。 */
  contractPreflight(req: ContractPreflightRequest): Promise<ContractPreflightIpcResult>;
  /** W4 开始审核（新审核）或唯一 resume 路径（resume:true + reviewId）。 */
  contractStartReview(req: ContractStartReviewApiRequest): Promise<ContractStartReviewResult>;
  /** 取消进行中的审核（设取消标记 + abort；进度标 cancelled）。 */
  contractCancelReview(req: ContractCancelReviewRequest): Promise<ContractCancelReviewResult>;
  /** 读取审核记录/进度/结果/复核决策（校验 reviewId/session/user/owner）。 */
  contractGetReview(req: ContractGetReviewRequest): Promise<ContractGetReviewResult>;
  /** 当前 userKey 的最近审核列表（不展示其它账号）。 */
  contractListReviews(req?: ContractListReviewsRequest): Promise<ContractListReviewsResult>;
  /** 保存复核决策（accept/ignore/use_fallback/needs_legal/edit_text/reset，幂等）。 */
  contractSaveDecision(req: ContractSaveDecisionRequest): Promise<ContractSaveDecisionResult>;
  /** W5 导出入口（本 PR 仅暴露 preload invoke；handler 由 W5 合并后 Append）。 */
  contractExport(req: ContractExportRequest): Promise<ContractExportResult>;
  /** @deprecated 兼容旧 IPC：内部会 prune；新代码/通知中心/372 请使用 listErrorsPage。 */
  listErrors(): Promise<ErrorRecord[]>;
  recentLogs(opts?: { limit?: number; from?: number; to?: number }): Promise<RecentLogsResult>;
  diagnosticsPreview(request: DiagnosticsExportRequest): Promise<DiagnosticsPreview>;
  diagnosticsListSessions(): Promise<DiagnosticsSessionOption[]>;
  diagnosticsExport(input: { request: DiagnosticsExportRequest; previewToken: string }): Promise<DiagnosticsExportResult>;
  listDiagnosticsExports(): Promise<DiagnosticsExportRecord[]>;
  showDiagnosticsInFolder(input: { bundleId: string }): Promise<{ ok: true } | { ok: false; error: { code: string; message: string } }>;
  listErrorsPage(opts?: { limit?: number; cursor?: number | string; offset?: number }): Promise<ErrorPage>;
  /** @deprecated 旧拼写别名；新代码用 listErrorsPage。 */
  listErrorPage?(opts?: { limit?: number; cursor?: number | string; offset?: number }): Promise<ErrorPage>;
  appendError(rec: { id: string; message: string; source: string; createdAt: number; component?: string; errorCode?: string; traceId?: string; sessionId?: string }): Promise<ErrorRecord>;
  clearError(id: string): Promise<{ ok: boolean }>;
  clearErrors(): Promise<{ ok: boolean }>;
  markAllErrorsRead(): Promise<{ ok: boolean }>;
  windowMinimize(): Promise<boolean>;
  windowToggleMaximize(): Promise<boolean>;
  windowClose(): Promise<boolean>;
  windowIsMaximized(): Promise<boolean>;
  on(channel: string, cb: (payload: unknown) => void): () => void;
  getAppVersion(): Promise<string>;
  getUpdateState(): Promise<UpdateState>;
  checkForUpdate(force?: boolean): Promise<UpdateActionResult>;
  downloadUpdate(opts: { version: string }): Promise<UpdateActionResult>;
  cancelDownload(): Promise<UpdateActionResult>;
  installUpdate(opts: { version: string }): Promise<UpdateActionResult>;
  clearDownloaded(opts: { version: string }): Promise<UpdateActionResult>;
  deferUpdate(): Promise<UpdateActionResult>;
  skipUpdate(opts: { version: string }): Promise<UpdateActionResult>;
  getUpdateSettings(): Promise<UpdateSettingsPublic>;
  saveUpdateSettings(partial: UpdateSettingsPatch): Promise<UpdateActionResult>;
  resetInstallId(): Promise<UpdateActionResult>;
}

export interface TrustedDirView {
  path: string;
  addedAt: number;
  source: 'settings' | 'approval-card';
}

export interface SessionApprovalView {
  sessionId: string;
  sessionTitle?: string;
  kind: 'shell' | 'tool';
  toolName?: string;
  resourceKey?: string;
}

