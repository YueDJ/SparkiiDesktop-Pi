/** Pure contracts for the Tender Radar connector. No URL, token or fetch belongs here. */

export interface TenderRadarRequestOptions {
  signal?: AbortSignal;
  /** Conditional read: send `If-None-Match: <etag>` and surface 304 explicitly. */
  ifNoneMatch?: string;
}

export interface TenderRadarWriteOptions extends TenderRadarRequestOptions {
  /** Reuse the same key when retrying one user action from the UI. */
  idempotencyKey?: string;
  /** Optional optimistic lock header (`W/"<revision>"`), sent as `If-Match`. */
  ifMatch?: string;
}

/**
 * Main-process transport boundary. The transport owns the base URL, credential
 * injection, timeout, IPC and wire encoding; renderer code only sees relative paths.
 * `idempotencyKey` must be sent as the `Idempotency-Key` header by the transport.
 */
export interface TenderRadarTransportRequest {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  query?: Readonly<Record<string, string | number | boolean | undefined>>;
  json?: unknown;
  /** Raw bytes are used by attachment upload; main decides the multipart encoding. */
  bytes?: Uint8Array;
  headers?: Readonly<Record<string, string>>;
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface TenderRadarTransportResponse<T> {
  status: number;
  headers: Readonly<Record<string, string>>;
  data: T;
}

export type TenderRadarConditionalRead<T> =
  | { notModified: true; etag?: string; cacheControl?: string }
  | { notModified: false; status: number; data: T; etag?: string; cacheControl?: string };

export interface TenderRadarSseEvent<T> {
  id?: string;
  event?: string;
  data: T;
  retry?: number;
}

export interface TenderRadarSseOptions extends TenderRadarRequestOptions {
  /** Main owns reconnection; this permits resuming the last delivered event. */
  lastEventId?: string;
}

export interface TenderRadarTransport {
  request<T>(request: TenderRadarTransportRequest): Promise<TenderRadarTransportResponse<T>>;
  subscribe<T>(
    request: TenderRadarTransportRequest,
    options?: TenderRadarSseOptions,
  ): AsyncIterable<TenderRadarSseEvent<T>>;
}

export type TenderRadarErrorCode =
  | 'VALIDATION_ERROR'
  | 'AUTHENTICATION_REQUIRED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'REVISION_CONFLICT'
  | 'TENDER_ARCHIVED'
  | 'TENDER_DELETED'
  | 'PRECONDITION_REQUIRED'
  | 'SYNC_TOKEN_INVALID'
  | 'IDEMPOTENCY_CONFLICT'
  | 'RESULT_NOT_EXPORTABLE'
  | 'ACCESS_DISABLED'
  | 'CLIENT_UPGRADE_REQUIRED'
  | 'ANALYSIS_ALREADY_COMPLETE'
  | 'QUOTA_EXCEEDED'
  | 'RATE_LIMITED'
  | 'SOURCE_UNAVAILABLE'
  | 'SERVICE_UNAVAILABLE'
  | 'TRANSPORT_ERROR'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'INTERNAL_ERROR';

/** Archive lifecycle state of a tender. Older servers omit the field entirely. */
export type TenderArchiveState = 'active' | 'archived';
export type TenderArchiveReason = 'deadline_passed' | 'manual';

/**
 * Exact `error.current` shape (contract v1.1 §4). Display-name fields such as
 * `claimedByName` are deliberately absent; the client resolves names locally.
 */
export interface TenderConflictCurrent {
  id: string;
  revision: number;
  contentVersion: number;
  attachmentsVersion: number;
  archiveState: TenderArchiveState;
  archivedAt: string | null;
  archiveReason: TenderArchiveReason | null;
  deadline: string | null;
  followUpStatus: TenderFollowUpStatus;
  claimedBy: string;
  title: string;
  updatedAt: string;
  deletedAt: string | null;
}

const CONFLICT_CURRENT_KEYS = [
  'id', 'revision', 'contentVersion', 'attachmentsVersion', 'archiveState',
  'archivedAt', 'archiveReason', 'deadline', 'followUpStatus', 'claimedBy',
  'title', 'updatedAt', 'deletedAt',
] as const;

/**
 * Keep exactly the contract 13-key `current` shape; drop extra/display-name fields, validate
 * id/revision and fill missing nullable fields with null so cache merges never write `undefined`.
 */
export function normalizeConflictCurrent(raw: unknown): TenderConflictCurrent | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  if (!CONFLICT_CURRENT_KEYS.some((key) => Object.prototype.hasOwnProperty.call(source, key))) return undefined;
  const id = typeof source.id === 'string' && source.id.trim() ? source.id : undefined;
  const revision = typeof source.revision === 'number' && Number.isSafeInteger(source.revision) && source.revision >= 0
    ? source.revision : undefined;
  const nonNegativeInt = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const contentVersion = nonNegativeInt(source.contentVersion);
  const attachmentsVersion = nonNegativeInt(source.attachmentsVersion);
  const archiveState = source.archiveState === 'active' || source.archiveState === 'archived' ? source.archiveState : undefined;
  const followUpStatus = source.followUpStatus === 'new' || source.followUpStatus === 'following'
    || source.followUpStatus === 'won' || source.followUpStatus === 'lost' || source.followUpStatus === 'paused'
    ? source.followUpStatus : undefined;
  const claimedBy = typeof source.claimedBy === 'string' ? source.claimedBy : undefined;
  const title = typeof source.title === 'string' ? source.title : undefined;
  const updatedAt = typeof source.updatedAt === 'string' && source.updatedAt ? source.updatedAt : undefined;
  // N4: missing required contract fields must not be fabricated as 0/empty facts; reject the partial current.
  if (!id || revision === undefined || contentVersion === undefined || attachmentsVersion === undefined
    || !archiveState || !followUpStatus || claimedBy === undefined || title === undefined || updatedAt === undefined) {
    return undefined;
  }
  const nullableString = (value: unknown): string | null | undefined => {
    if (value === undefined || value === null) return null;
    return typeof value === 'string' ? value : undefined;
  };
  const archivedAt = nullableString(source.archivedAt);
  const deadline = nullableString(source.deadline);
  const deletedAt = nullableString(source.deletedAt);
  const rawReason = source.archiveReason;
  const archiveReason = rawReason === undefined || rawReason === null
    ? null
    : rawReason === 'deadline_passed' || rawReason === 'manual' ? rawReason : undefined;
  if (archivedAt === undefined || deadline === undefined || deletedAt === undefined || archiveReason === undefined) return undefined;
  const output: TenderConflictCurrent = {
    id,
    revision,
    contentVersion,
    attachmentsVersion,
    archiveState,
    archivedAt,
    archiveReason,
    deadline,
    followUpStatus,
    claimedBy,
    title,
    updatedAt,
    deletedAt,
  };
  return output;
}

export class TenderRadarError extends Error {
  readonly retryable: boolean;
  readonly current?: TenderConflictCurrent;

  constructor(
    public readonly code: TenderRadarErrorCode,
    message: string,
    options: {
      status?: number;
      requestId?: string;
      retryable?: boolean;
      retryAfterMs?: number;
      cause?: unknown;
      current?: TenderConflictCurrent | unknown;
    } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'TenderRadarError';
    this.status = options.status;
    this.requestId = options.requestId;
    this.retryAfterMs = options.retryAfterMs;
    this.retryable = options.retryable ?? false;
    this.current = options.current === undefined ? undefined : normalizeConflictCurrent(options.current);
  }

  readonly status?: number;
  readonly requestId?: string;
  readonly retryAfterMs?: number;
}

export interface TenderListQuery {
  cursor?: string;
  limit?: number;
  updatedSince?: string;
  hasDetail?: boolean;
  q?: string;
  category?: string;
  region?: string;
  status?: TenderFollowUpStatus;
  minScore?: number;
  scope?: 'team' | 'mine';
  /** P1 server-side filters (older servers ignore unknown query keys). */
  archiveState?: TenderArchiveState | 'all';
  buyer?: string;
  deadlineFrom?: string;
  deadlineTo?: string;
}

export interface PageInfo {
  cursor?: string;
  hasMore: boolean;
  /** Optional server-side total for the current query (older servers omit it). */
  total?: number;
}

export interface TenderList {
  items: Tender[];
  page: PageInfo;
}

export type TenderKind = 'intent' | 'announcement' | 'correction' | 'result' | 'manual';
export type TenderFollowUpStatus = 'new' | 'following' | 'won' | 'lost' | 'paused';
export type ScoreBand = 'strong' | 'follow' | 'watch' | 'reject' | 'excluded';
export type ScoreConfidence = 'high' | 'medium' | 'low';

export interface Money {
  amount: number;
  currency: 'CNY';
}

export interface ScoreDimension {
  key: string;
  /**
   * 平台给的中文维度名（真机 7/7 维都有）。`reason` 常为空，所以界面优先用它；
   * 老服务端没有这个键时才退回客户端自己的维度字典。
   */
  label?: string;
  score: number;
  max: number;
  reason: string;
  evidence: string[];
}

export interface TenderScore {
  type: 'quick' | 'detail';
  total: number;
  band: ScoreBand;
  confidence: ScoreConfidence;
  dimensions: ScoreDimension[];
  reasons: string[];
  risks: string[];
  blockers: string[];
  rubricVersion: string;
  modelVersion: string;
}

/** Why a tender has no score yet. A state, not a fact: never goes into TenderFacts. */
export type ScoreUnavailableCode =
  | 'not_queued' | 'pending' | 'budget' | 'model_unbound' | 'rubric_invalid'
  | 'model_output' | 'provider' | 'timeout' | 'failed';
export interface ScoreUnavailable {
  code: ScoreUnavailableCode;
  reason: string;
  retryable: boolean;
}

export interface TenderSource {
  id: string;
  name: string;
  sourceId?: string;
  sourceUrl?: string;
}

export type TenderAttachmentParseStatus =
  | 'pending' | 'parsing' | 'parsed' | 'failed' | 'no_text_layer';

export type TenderAttachmentParseFailureReason =
  | 'timeout' | 'unsupported' | 'download_failed' | 'corrupt' | 'no_text_layer';

export interface TenderAttachment {
  id: string;
  name: string;
  contentType: string;
  size?: number;
  /** Closed set; `no_text_layer` is a non-failure outcome (scanned PDF without a text layer). */
  parseStatus: TenderAttachmentParseStatus;
  /**
   * Machine reason for failed / no_text_layer rows. Absent for parsed/parsing and legacy
   * failed rows (never fabricated from `error` text).
   */
  parseFailureReason?: TenderAttachmentParseFailureReason;
  /** 该附件总页数（新服务端恒出现，0 表示未量出/解析前失败）；老数据可能缺席。 */
  pageCount?: number;
  /** 平台识别出的名字（招标文件 / 评分办法），白名单命中才有；识别不出来不给。 */
  displayName?: string;
  /** 仅 parseStatus="failed" 才给；平台解析诊断原文（最多 200 字），不二次转码。 */
  error?: string;
}

export interface TenderAward {
  winnerName: string;
  money?: Money;
  awardedAt?: string;
}

/**
 * Platform facts that arrive on the tender but are not part of the list contract.
 * All optional: an older server simply sends none of them.
 */
export interface TenderFacts {
  bidNo?: string;
  bidMethod?: string;
  agencyName?: string;
  signupDeadline?: string;
  categoryNames?: string[];
  brandNames?: string[];
  awards?: TenderAward[];
  hasBidFile?: boolean;
  summary?: string;
}

export interface TenderVersion {
  version: number;
  publishedAt: string;
  /** Server raw value: may be an array or a map behind the type, never render it directly. */
  changedFields: string[];
  /**
   * Platform-written Chinese sentences ("预算 300万→260万"). Render verbatim, never rebuild.
   * Three states are different facts: `undefined` = old server sent nothing, `[]` = the
   * platform compared the snapshots and found no field diff, non-empty = real changes.
   */
  changes?: string[];
}

export interface Tender {
  id: string;
  title: string;
  kind: TenderKind;
  buyer: string;
  region: string;
  category: string;
  budget?: Money;
  deadline?: string;
  publishedAt: string;
  updatedAt: string;
  version: number;
  sources: TenderSource[];
  summary: string;
  facts?: TenderFacts;
  score?: TenderScore;
  scoreUnavailable?: ScoreUnavailable;
  hasDetail: boolean;
  privacy: 'team';
  claim?: TenderClaim;
  followUp?: TenderFollowUp;
  analysisSummary?: AnalysisSummary;
  /** P1 additive lifecycle/version fields. Absent = old server; `null` = explicit no value. */
  revision?: number;
  contentVersion?: number;
  attachmentsVersion?: number;
  archiveState?: TenderArchiveState;
  archivedAt?: string | null;
  archiveReason?: TenderArchiveReason | null;
  /** Detail-only additive field; never rendered to end users. */
  archiveOverride?: boolean;
}

/** Common 6-field lifecycle echo on every tender write response (contract §3.0-4). */
export interface TenderWriteLifecycle {
  revision?: number;
  contentVersion?: number;
  attachmentsVersion?: number;
  archiveState?: TenderArchiveState;
  archivedAt?: string | null;
  archiveReason?: TenderArchiveReason | null;
}

export interface TenderDetail extends Tender {
  attachments: TenderAttachment[];
  versions: TenderVersion[];
}

export interface DocumentPage {
  /** 公告与 attachment_text 恒为 0；附件才有真实页号。 */
  page: number;
  text: string;
  /** Wave 3 will group by this; Wave 1 only carries the type. Legacy payloads may omit it. */
  source: 'announcement' | 'attachment' | 'attachment_text';
  /** source === 'attachment' 时必填。 */
  attachmentId?: string;
  /** source === 'attachment' 时必填：该附件组的总页数。 */
  pageCount?: number;
  /**
   * source === 'attachment' 时才有：该附件组里整页没有可提取文字的页号（升序，没有则 `[]`）。
   * 契约保证组内每条 chunk 都带、不省略；字段**缺失**只可能是老服务端（我们不知道），
   * 所以客户端不许拿 `pageCount` 与已出现页号相减来补——那是替平台断言某页丢了字。
   */
  pagesWithoutText?: number[];
  /** source === 'announcement' 时必填：解析器的段落号（段号会重复）。 */
  paragraph?: number;
  /** 白名单命中才有，否则无。 */
  displayName?: string;
  /** chunk 落库序号；服务端已按 page_number ASC, ord ASC 排序。 */
  ord?: number;
}

export interface TenderDocument {
  tenderId: string;
  pages: DocumentPage[];
  contentHash?: string;
  /** Platform's read of the original document for the current version. */
  status?: TenderDocumentStatus;
  /** Holes in the stored text; only `length` is meaningful to the client. */
  contentGaps?: TenderContentGap[];
  source?: { kind: 'archived' | 'evidence'; name?: string; url?: string; fetchedAt?: string };
}

/** `ok` = current version has readable text; `missing` = no version does; `outdated` = only superseded versions do. */
export type TenderDocumentStatus = 'ok' | 'missing' | 'outdated';

/** One missing stretch of stored text; `paragraph` is only anchored inside one paragraph. */
export interface TenderContentGap {
  source?: 'announcement' | 'attachment' | 'attachment_text';
  /** attachment / attachment_text 缺口归属哪个附件；没有就只能算「未定位」。 */
  attachmentId?: string;
  ord?: number;
  paragraph?: number;
}

export type TimelineKind =
  | 'published' | 'correction' | 'claimed' | 'released' | 'analysis' | 'status' | 'news'
  | 'annotation' | 'feedback' | 'export' | 'attachment' | 'archived' | 'restored' | 'shared'
  // Unknown server kinds are preserved as a neutral event instead of being dropped.
  | (string & {});

/**
 * 分析事件的作业状态：平台把状态词塞在 `detail` 里（`succeeded` / `failed` …）。
 * 它是机器状态，不是给人看的一句话，所以单独解码、由渲染层说人话。
 */
export type TimelineEventStatus = 'succeeded' | 'failed' | 'cancelled' | 'queued' | 'running';

export interface TenderTimelineItem {
  id: string;
  kind: TimelineKind;
  occurredAt: string;
  /** 平台标题原文（例如 `版本 v1` / `生成quick分析` / `认领商机`）。不改写。 */
  title: string;
  detail?: string;
  /** 平台只给 userId 的认领人（UUID）；显示名在 `actorName` 或商机详情的 `claim.userName` 上。 */
  actor?: string;
  /**
   * 动作人显示名（PR #58 起每条都带）。查不到昵称时键不出现——这时才退回
   * 「某成员」+ id 进 title。
   */
  actorName?: string;
  /**
   * 平台写好的中文变更句子。`[]` 是平台比对后确认“没有差异”，
   * 与字段缺失（老服务端没发这个键）是两件事，必须保留成空数组。
   */
  changes?: string[];
  /** 老 wire 形状：`detail` 是字段 map，这里只留动过的字段名（没有 before/after 就不编）。 */
  changedFields?: string[];
  /** 分析事件的作业状态，原样保留（不折成一句“生成 / 重算详评”）。 */
  status?: TimelineEventStatus;
  /** 事件标题里的版本号（`版本 v1` → 1），用于与 `versions[]` 派生条目对齐而不重复。 */
  version?: number;
  /** P1 timeline additive fields (annotation/feedback/analysis/export/attachment/...). */
  edited?: boolean;
  payload?: Record<string, unknown>;
  visibility?: 'team';
}

export type SimilarBasisKey = 'category' | 'region' | 'amount';

/**
 * 平台给的一维匹配依据。`band` 的**语义在服务端**（`same_family` / `same_city` / `close` …），
 * 客户端只把 band 换成措辞，见 `docs/design/similar-basis-wording.md`。
 * `fit` 只做诊断用，界面永不显示；`band` 保持 `string`（未知 band 走中性词，不能丢）。
 */
export interface SimilarBasis {
  key: SimilarBasisKey;
  band: string;
  fit?: number;
}

export interface SimilarCase {
  id: string;
  kind: 'tender' | 'award' | 'case';
  title: string;
  similarity: number;
  summary: string;
  sourceUrl?: string;
  /** 地区：只在卡片上陈述事实，不参与匹配判断。 */
  region?: string;
  winnerName?: string;
  winnerMoney?: Money;
  awardedAt?: string;
  /**
   * 服务端算好的命中维度（只列贡献非零的维度）。缺失 = 老服务端没给，**不要自己推**；
   * 空数组 = 平台明确说没有任何维度命中。两种都不渲染命中行。
   */
  basis?: SimilarBasis[];
}

/** 中标同行只读一页；顺序与分页都由服务端决定（`similar.go`）。 */
export interface SimilarCasesQuery extends TenderRadarRequestOptions {
  cursor?: string;
  limit?: number;
}

/**
 * `/similar` 的一页。`total` 是**按相似度排好序的全部历史条数**（`page.total`），
 * 不是一页的条数，也不是某个时间窗内的条数：客户端不自己数、也不自己加窗口。
 * 老服务端没有 `total`（`undefined`）——那时什么都不说，不写 0。
 */
export interface SimilarCasesResult {
  items: SimilarCase[];
  total?: number;
  hasMore?: boolean;
  cursor?: string;
}

export interface TenderClaim extends TenderWriteLifecycle {
  userId: string;
  userName: string;
  claimedAt: string;
  expiresAt?: string;
}

export interface TenderFollowUp extends TenderWriteLifecycle {
  status: TenderFollowUpStatus;
  ownerUserId?: string;
  /**
   * 平台给的跟进人显示名。查不到昵称时**键不出现**（不是空串）：缺失就走
   * 「某成员」+ id 进 title，绝不把 id 当人名印出来。
   */
  ownerName?: string;
  note?: string;
  updatedAt: string;
}

export interface UpdateTenderStatusInput {
  status: TenderFollowUpStatus;
  note?: string;
}

export type AnalysisType = 'quick' | 'detail' | 'team';
export type AnalysisStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
export type AnalysisStage = 'queued' | 'reading_documents' | 'matching_products' | 'retrieving_cases' | 'generating_report' | 'completed';

export interface CreateAnalysisInput {
  type: AnalysisType;
  tenderVersion?: number;
  force?: boolean;
  reason?: 'regenerate';
}

export interface AnalysisSummary {
  analysisId: string;
  type: AnalysisType;
  version: number;
  status: AnalysisStatus;
  createdAt: string;
}

export interface CreateAnalysisResult extends TenderWriteLifecycle {
  analysisId: string;
  tenderId: string;
  tenderVersion: number;
  status: AnalysisStatus;
  cached: boolean;
  etaSeconds?: number;
  estimatedTokens?: number;
  estimatedCost?: number;
  visibility: 'team';
}

export interface AnalysisProgress extends TenderWriteLifecycle {
  analysisId: string;
  tenderId: string;
  status: AnalysisStatus;
  stage: AnalysisStage;
  progress: number;
  message?: string;
  updatedAt: string;
  error?: { code: string; message: string };
  /**
   * 队位：**只有 `status=queued` 时才有**（同 priority 组内更早入队且仍 queued 的条数 + 1）。
   * 终态没有这个键；老服务端也没有。缺失就不说排队。
   */
  queuePosition?: number;
  /** 非终态的预计秒数（终态没有这个键，不是 0）。缺失就不说预计。 */
  etaSeconds?: number;
  /** `false` = 平台用实测中位数；`true` = 样本不足 5 条，退回静态值（界面标「估算中」）。 */
  etaEstimated?: boolean;
}

export interface AnalysisCitation {
  id: string;
  kind: 'tender_document' | 'knowledge' | 'inference';
  title: string;
  locator?: string;
  excerpt?: string;
  /** R/F（招标要求 / 招标事实）也是 tender_document，只有这个字段能分辨。 */
  ref?: 'evidence' | 'requirement' | 'fact';
}

export interface AnalysisSection {
  number: number;
  title: string;
  markdown: string;
  citations: string[];
}

/** `code` values the client knows how to say in Chinese; anything else stays unlabelled. */
export interface AnalysisWarning {
  code?: string;
  /** Platform sentence for the same code; the client shows its own copy, keyed by code. */
  message?: string;
}

export interface Analysis {
  analysisId: string;
  tenderId: string;
  tenderVersion: number;
  type: AnalysisType;
  status: AnalysisStatus;
  version: number;
  visibility: 'team';
  summary: string;
  sections: AnalysisSection[];
  citations: AnalysisCitation[];
  score?: TenderScore;
  rubricVersion: string;
  modelVersion: string;
  knowledgeSnapshot?: string;
  triggeredBy: string;
  createdAt: string;
  completedAt?: string;
  /** Partially successful analysis (e.g. body parsed, requirements missing). Wave 1: type only. */
  partial?: boolean;
  /** Platform warnings; only `code` is read, and only through the known-label table. */
  warnings?: AnalysisWarning[];
  tokens?: number;
  estimatedCost?: number;
  cost?: number;
}

export interface AnalysisFeedbackInput {
  verdict: 'worthwhile' | 'not_worthwhile';
  reason: string;
}

export interface AnalysisFeedback extends AnalysisFeedbackInput, TenderWriteLifecycle {
  id: string;
  analysisId: string;
  userId: string;
  createdAt: string;
}

export interface AnalysisExport extends TenderWriteLifecycle {
  exportId: string;
  url: string;
  expiresAt: string;
}

/**
 * Deliberately excludes contact/phone/overlay/private fields. Only this business
 * whitelist can cross the main-process boundary for a shared opportunity.
 */
export interface SharedOpportunityRequest {
  title: string;
  buyer?: string;
  region?: string;
  category?: string;
  budget?: Money;
  deadline?: string;
  description?: string;
  sourceUrl?: string;
  uploadIds?: string[];
}

export type SharedOpportunityInput = SharedOpportunityRequest;

export interface SharedOpportunityResult extends TenderWriteLifecycle {
  opportunityId: string;
  tenderId: string;
  privacy: 'team';
}

export interface UploadAttachmentInput {
  filename: string;
  contentType: string;
  bytes: Uint8Array;
}

export interface UploadAttachmentResult {
  uploadId: string;
  fileId: string;
  url?: string;
}

export interface NewsItem {
  id: string;
  category: string;
  title: string;
  summary: string;
  url: string;
  publishedAt: string;
  source: string;
}

/** Additive fields appear ONLY on the parameterized `/v1/news` branch and `/v1/news/:id` (contract §3.1#17/#18). */
export interface NewsAdditiveFields {
  kind?: string;
  issuer?: string;
  channel?: string;
  effectiveFrom?: string | null;
  effectiveTo?: string | null;
  revision?: number;
}

export interface NewsDetailItem extends NewsItem, NewsAdditiveFields {}

export interface NewsListQuery {
  from?: string;
  to?: string;
  limit?: number;
  cursor?: string;
}

export interface NewsPage {
  items: NewsDetailItem[];
  page: PageInfo;
}

export interface SourceHealth {
  id: string;
  name: string;
  status: 'healthy' | 'degraded' | 'failing';
  lastSuccessAt?: string;
  lastFailureAt?: string;
  failureReason?: string;
  nextRetryAt?: string;
}

export interface Usage {
  periodStart: string;
  periodEnd: string;
  resetAt: string;
  budget: Money;
  used: Money;
  remaining: Money;
  todayTokens: number;
  cacheHitRate: number;
  automaticUsage: { used: number; limit: number };
  /**
   * 每日团队详评次数（契约 §14.2）。成员可读 `/v1/usage`（200 只含这一块）；管理员回包全字段不变；
   * 未放行的账号仍 403。
   * `limit = 0` **表示不限**（当期没配预算也按不限处理）：不许显示成「还剩 0 次」。
   * 部署前的回包没有这一个键 —— 缺失就是「读不到」，客户端不显示次数、不猜。
   */
  dailyAnalysis?: DailyAnalysisUsage;
  perTender: Array<{ tenderId: string; tokens: number; cost: Money }>;
  perUser?: Array<{ userId: string; tokens: number; cost: Money }>;
}

/** `used` 与 429 判定同口径（detail/report/rematch）；`resetAt` 是次日零点。 */
export interface DailyAnalysisUsage {
  used: number;
  limit: number;
  resetAt?: string;
}

/** `/v1/me.capabilities` four booleans (contract v1.1 §3.1#0). */
export interface RadarCapabilities {
  lifecycle: boolean;
  delta: boolean;
  annotations: boolean;
  writeIdempotency: boolean;
}

/**
 * Missing `capabilities` (old server) = legacy. An object present with individual
 * false bits is NOT legacy: each bit disables only its own path.
 */
export interface RadarCapabilityReport {
  legacy: boolean;
  capabilities?: RadarCapabilities;
  enabled: RadarCapabilities;
}

export function resolveCapabilities(input: unknown): RadarCapabilityReport {
  const source = input !== null && typeof input === 'object' && !Array.isArray(input)
    ? input as Record<string, unknown>
    : {};
  const raw = source.capabilities;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    const disabled: RadarCapabilities = { lifecycle: false, delta: false, annotations: false, writeIdempotency: false };
    return { legacy: true, enabled: disabled };
  }
  const parsed = raw as Record<string, unknown>;
  const capabilities: RadarCapabilities = {
    lifecycle: parsed.lifecycle === true,
    delta: parsed.delta === true,
    annotations: parsed.annotations === true,
    writeIdempotency: parsed.writeIdempotency === true,
  };
  return { legacy: false, capabilities, enabled: { ...capabilities } };
}

export function normalizeCapabilities(raw: unknown): RadarCapabilities | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  return {
    lifecycle: source.lifecycle === true,
    delta: source.delta === true,
    annotations: source.annotations === true,
    writeIdempotency: source.writeIdempotency === true,
  };
}

export interface CurrentUser {
  userId: string;
  displayName: string;
  tenantId: string;
  roles: Array<'sales' | 'admin'>;
  permissions: string[];
  /** Absent on old servers = legacy mode (do not turn absence into all-false). */
  capabilities?: RadarCapabilities;
}

export interface Digest {
  generatedAt: string;
  newTenders: Tender[];
  strongMatches: Tender[];
  deadlineSoon: Tender[];
  analyzed: Tender[];
}

export interface ProductCard {
  id: string;
  type: 'product' | 'qualification' | 'case' | 'network';
  title: string;
  summary: string;
  attributes: Record<string, string>;
}

export interface TenantConfig {
  tenantId: string;
  knowledgeDatasetIds: string[];
  budget?: Money;
  automaticAnalysis: {
    enabled: boolean;
    dailyLimit: number;
  };
  features: Record<string, boolean>;
}

/* ------------------------------------------------------------------ *
 * P1-0 delta / annotations / import / version helpers
 * ------------------------------------------------------------------ */

export type TenderRemovedReason = 'deleted' | 'excluded' | 'archived' | 'unarchived' | 'band_reject' | 'unknown';

export interface TenderDeltaRemoved {
  id: string;
  reason: TenderRemovedReason;
  revision: number;
}

export interface TenderDeltaQuery {
  since?: string;
  limit?: number;
  archiveState?: TenderArchiveState | 'all';
  includeReject?: boolean;
}

export interface TenderDelta {
  items: Tender[];
  removed: TenderDeltaRemoved[];
  nextCursor: string | null;
  hasMore: boolean;
  syncToken: string | null;
}

export type AnnotationVisibility = 'team';
export type AnnotationSource = 'platform' | 'local';

export interface Annotation {
  id: string;
  tenderId: string;
  authorId: string;
  authorName: string;
  body: string;
  visibility: AnnotationVisibility;
  createdAt: string;
  updatedAt: string;
  editedAt: string | null;
  source: AnnotationSource;
  canEdit: boolean;
}

export interface AnnotationList {
  items: Annotation[];
  page: PageInfo;
}

export interface AnnotationCreateInput {
  body: string;
  visibility?: AnnotationVisibility;
}

export interface AnnotationUpdateInput {
  body: string;
}

export interface AnnotationImportItemInput {
  tenderId: string;
  sourceLocalId: string;
  body: string;
  createdAt: string;
}

export interface AnnotationImportInput {
  items: AnnotationImportItemInput[];
}

export type AnnotationImportSkipReason =
  | 'tender_not_visible' | 'tender_deleted' | 'tender_excluded' | 'invalid' | 'duplicate';

export interface AnnotationImportItem {
  sourceLocalId: string;
  tenderId: string;
  id: string;
}

export interface AnnotationImportSkipped {
  sourceLocalId: string;
  tenderId?: string;
  reason: AnnotationImportSkipReason;
  existingId?: string;
}

export interface AnnotationTenderRevision {
  tenderId: string;
  revision: number;
}

/**
 * `revision` at the top level is only a hint (max across tenders); per-tender
 * backfill MUST use `tenderRevisions`.
 */
export interface AnnotationImportResult {
  imported: number;
  importedItems: AnnotationImportItem[];
  skipped: AnnotationImportSkipped[];
  tenderRevisions: AnnotationTenderRevision[];
  revision: number;
}

export interface AnnotationDeleteResult {
  id: string;
  deletedAt: string;
}

/** Write responses carry the same 6-field lifecycle echo as tender writes (contract §3.0-4). */
export type AnnotationLifecycleEcho = Pick<
  Tender, 'revision' | 'contentVersion' | 'attachmentsVersion' | 'archiveState' | 'archivedAt' | 'archiveReason'
>;

export type AnnotationWriteResult = Annotation & AnnotationLifecycleEcho;
export type AnnotationDeleteWriteResult = AnnotationDeleteResult & AnnotationLifecycleEcho;

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const IF_MATCH_RE = /^W\/"[1-9]\d*"$/;

export function isValidIdempotencyKey(value: unknown): value is string {
  return typeof value === 'string' && IDEMPOTENCY_KEY_RE.test(value);
}

export function isValidIfMatch(value: unknown): value is string {
  return typeof value === 'string' && IF_MATCH_RE.test(value);
}

/** Format the single contract-valid weak ETag for a positive integer revision. */
export function formatIfMatch(revision: number | string): string {
  const text = String(revision);
  if (!/^[1-9]\d*$/.test(text)) throw new TenderRadarError('VALIDATION_ERROR', 'If-Match revision must be a positive integer');
  return `W/"${text}"`;
}

/**
 * Analysis `tenderVersion` = `contentVersion` (fallback to legacy `version`).
 * Never use `revision`: revision is only for If-Match/ETag/delta.
 */
export function tenderVersion(tender: Pick<Tender, 'contentVersion' | 'version'>): number | undefined {
  if (typeof tender.contentVersion === 'number' && Number.isFinite(tender.contentVersion)) return tender.contentVersion;
  if (typeof tender.version === 'number' && Number.isFinite(tender.version)) return tender.version;
  return undefined;
}

export const resolveTenderVersion = tenderVersion;

/**
 * Attachment cache version segment: `v<attachmentsVersion>` whenever the field is
 * present as a finite number (including 0), otherwise fallback `v<version>`.
 */
export function attachmentVersionKey(tender: Pick<Tender, 'attachmentsVersion' | 'version'>): string {
  if (typeof tender.attachmentsVersion === 'number' && Number.isFinite(tender.attachmentsVersion)) {
    return `v${tender.attachmentsVersion}`;
  }
  return `v${tender.version}`;
}

export const attachmentVersionSegment = attachmentVersionKey;
export const attachmentsVersionKey = attachmentVersionKey;

/* Common aliases for callers that use the contract wording directly. */
export type ArchiveState = TenderArchiveState;
export type ArchiveReason = TenderArchiveReason;
export type TenderRadarCapabilities = RadarCapabilities;
export const tenderContentVersion = tenderVersion;
export const attachmentCacheVersion = attachmentVersionKey;
