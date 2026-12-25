/**
 * 合同审核 W4 运行时 IPC 载荷/视图类型（additive；不修改 W0 冻结 domain/types-config）。
 * 所有 review IPC 都校验 reviewId 格式 + session/user/owner 归属。
 */
import type {
  BusinessLine,
  ContractProgress,
  ReviewDecision,
  ReviewDecisionsFile,
  ReviewResultPackage,
} from './domain.js';
import type { DecisionAction } from './decisions.js';
import type {
  ConfigSummaryTemplate,
  ContractPreflightResult,
  ContractStartReviewInput,
  ContractStartReviewRequest,
  PinnedConfigSnapshot,
} from './types-config.js';

/** 新增进度事件频道（不修改 CONTRACT_IPC_CHANNELS 冻结表；preload 用 on('contract-review-progress')）。 */
export const CONTRACT_REVIEW_PROGRESS_EVENT = 'sparkii:event:contract-review-progress';

export interface ContractReviewError {
  code: string;
  message: string;
  retryable?: boolean;
  /** 底层错误码/errno 元数据（仅元数据，不含内容）。 */
  fsCode?: string;
  errno?: number;
}

export interface ContractStartReviewResultSuccess {
  ok: true;
  reviewId: string;
  sessionId: string;
  resumed: boolean;
}
export interface ContractStartReviewResultFailure {
  ok: false;
  error: ContractReviewError;
}
export type ContractStartReviewResult =
  | ContractStartReviewResultSuccess
  | ContractStartReviewResultFailure;

export interface ContractReviewWindowDocumentMeta {
  fileName: string;
  path: string;
  kind: 'pdf' | 'docx' | 'txt';
  sha256?: string;
  pageCount?: number;
  parserVersion?: string;
}

export interface ContractReviewMetaFile {
  schemaVersion: 1;
  reviewId: string;
  sessionId: string;
  userKey: string;
  owner: { userKey: string; sessionId: string };
  /** R6 scopeKey：登录=当前 userKey；本地/未登录='local' */
  scopeKey?: string;
  documentPath: string;
  document: ContractReviewWindowDocumentMeta;
  input: ContractStartReviewInput;
  createdAt: string;
  updatedAt: string;
  status: 'running' | 'completed' | 'partial' | 'failed' | 'cancelled';
  seedVersion: string;
  configSource: 'enterprise' | 'builtin';
  configVersion: number | null;
  lawLibrary: {
    id: string;
    version: string;
    checksum: string;
    snapshotSource: 'platform' | 'cache' | 'bundled' | 'none';
  };
  engineVersion?: string;
}

export interface ContractGetReviewRequest {
  sessionId: string;
  reviewId: string;
}

export type ContractReviewResultState = 'completed' | 'partial' | 'running' | 'failed' | 'cancelled' | 'missing' | 'invalid';

export interface ContractGetReviewResultSuccess {
  ok: true;
  reviewId: string;
  meta: ContractReviewMetaFile;
  progress: ContractProgress | null;
  result: ReviewResultPackage | null;
  resultState: ContractReviewResultState;
  resultError?: string;
  decisions: ReviewDecisionsFile | null;
  decisionsRecovered?: boolean;
  summary: ReviewResultPackage['summary'] | null;
}
export interface ContractGetReviewResultFailure {
  ok: false;
  error: ContractReviewError;
}
export type ContractGetReviewResult =
  | ContractGetReviewResultSuccess
  | ContractGetReviewResultFailure;

export interface ContractListReviewsRequest {
  /** 可选：仅列该会话的审核（仍只扫当前 userKey） */
  sessionId?: string;
}

export interface ContractReviewListItem {
  reviewId: string;
  sessionId: string;
  fileName?: string;
  documentPath?: string;
  status: ContractReviewMetaFile['status'];
  progressStatus?: ContractProgress['status'];
  configVersion: number | null;
  configSource: 'enterprise' | 'builtin';
  seedVersion: string;
  createdAt: string;
  updatedAt: string;
  total?: number;
  mustFix?: number;
  negotiate?: number;
  lowConfirm?: number;
  needsLegal?: number;
  sessionMissing?: boolean;
}
export interface ContractListReviewsResultSuccess {
  ok: true;
  reviews: ContractReviewListItem[];
}
export interface ContractListReviewsResultFailure {
  ok: false;
  error: ContractReviewError;
}
export type ContractListReviewsResult =
  | ContractListReviewsResultSuccess
  | ContractListReviewsResultFailure;

export interface ContractSaveDecisionRequest extends DecisionAction {
  sessionId: string;
  reviewId: string;
}
export interface ContractSaveDecisionResultSuccess {
  ok: true;
  reviewId: string;
  decisions: ReviewDecisionsFile;
  decision: ReviewDecision;
  summary: ReviewResultPackage['summary'];
  changed: boolean;
}
export interface ContractSaveDecisionResultFailure {
  ok: false;
  error: ContractReviewError;
}
export type ContractSaveDecisionResult =
  | ContractSaveDecisionResultSuccess
  | ContractSaveDecisionResultFailure;

export interface ContractCancelReviewRequest {
  sessionId: string;
  reviewId?: string;
}
export interface ContractCancelReviewResult {
  ok: boolean;
  cancelled?: boolean;
  error?: ContractReviewError;
}

export interface ContractReviewProgressEvent {
  reviewId: string;
  sessionId: string;
  progress: ContractProgress;
}

export type ContractStartReviewPayload = ContractStartReviewRequest & {
  resume?: boolean;
};

/**
 * preload/W6 实际调用形状：新审核传 input；resume 唯一路径可不带 input。
 * 与 contract-ipc.ts 的 startReview handler 分支一致。
 */
export type ContractStartReviewApiRequest =
  | ContractStartReviewRequest
  | { sessionId: string; reviewId: string; resume: true; documentPath?: string };

/** contractPreflight handler 实际返回：冻结字段 + W3/W4 additive 的脱敏业务线/模板摘要；文档读取/解析失败返回带错误码的结构化失败。 */
export interface ContractPreflightIpcSuccess extends ContractPreflightResult {
  ok?: true;
  businessLines?: BusinessLine[];
  templateSummary?: ConfigSummaryTemplate | null;
}
export interface ContractPreflightIpcFailure {
  ok: false;
  error: ContractReviewError;
}
export type ContractPreflightIpcResult = ContractPreflightIpcSuccess | ContractPreflightIpcFailure;

/** 主进程运行参数（contract-ipc → ipc.ts runtime → orchestrator）。 */
export interface ContractReviewRunArgs {
  reviewId: string;
  sessionId: string;
  userKey: string;
  scopeKey?: string;
  documentPath: string;
  input: ContractStartReviewInput;
  snapshot: PinnedConfigSnapshot;
  resume?: boolean;
  runId: string;
  isCancelled?: () => boolean;
}

export type { ContractStartReviewInput };
