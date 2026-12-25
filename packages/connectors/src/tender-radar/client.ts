import {
  TenderRadarError,
  isValidIdempotencyKey,
  isValidIfMatch,
  NEWS_CLIENT_LIMIT_MAX,
  isStage,
  normalizeAccountConflictCurrent,
  normalizeConflictCurrent,
  normalizeContactConflictCurrent,
  normalizeOpportunityConflictCurrent,
  normalizeStageList,
  type AccountList,
  type AccountListQuery,
  type AccountObject,
  type Analysis,
  type AnalysisExport,
  type AnalysisFeedback,
  type AnalysisFeedbackInput,
  type AnnotationCreateInput,
  type AnnotationDeleteWriteResult,
  type AnnotationImportInput,
  type AnnotationImportResult,
  type AnnotationLifecycleEcho,
  type AnnotationList,
  type AnnotationUpdateInput,
  type AnnotationWriteResult,
  type AnalysisProgress,
  type Contact,
  type ContactList,
  type ContactListQuery,
  type ContactWriteInput,
  type CreateAnalysisInput,
  type CreateAnalysisResult,
  type CurrentUser,
  type Digest,
  type NewsDetailItem,
  type NewsItem,
  type NewsListQuery,
  type NewsPage,
  type OpportunityArchiveWriteInput,
  type OpportunityDetail,
  type OpportunityList,
  type OpportunityListQuery,
  type OpportunityStageWriteInput,
  type OpportunityWriteOptions,
  type OpportunityWriteResult,
  type P2TenderWriteAdditive,
  type ProductCard,
  type SharedOpportunityInput,
  type SharedOpportunityRequest,
  type SharedOpportunityResult,
  type SimilarCase,
  type SimilarCasesQuery,
  type SimilarCasesResult,
  type SourceHealth,
  type TenderClaim,
  type TenderDelta,
  type TenderDeltaQuery,
  type TenderDetail,
  type TenderDocument,
  type TenderFollowUp,
  type TenderList,
  type TenderListQuery,
  type TenderRadarConditionalRead,
  type TenderRelease,
  type TenderRadarErrorCode,
  type TenderRadarRequestOptions,
  type TenderRadarSseEvent,
  type TenderRadarSseOptions,
  type TenderRadarTransport,
  type TenderRadarTransportRequest,
  type TenderRadarTransportResponse,
  type TenderRadarWriteOptions,
  type TenderTimelineItem,
  type TenantConfig,
  type UpdateTenderStatusInput,
  type UploadAttachmentInput,
  type UploadAttachmentResult,
  type Usage,
} from './types.js';
import { containsContactData } from './redaction.js';
import {
  normalizeAccountList, normalizeAccountObject,
  normalizeAnnotation, normalizeAnnotationImportResult, normalizeAnnotationList,
  normalizeContactList, normalizeContactWriteResult,
  normalizeCurrentUser, normalizeDocument, normalizeNewsDetail, normalizeNewsLegacy, normalizeNewsPage,
  normalizeOpportunityDetail, normalizeOpportunityList, normalizeOpportunityWriteResult,
  normalizeSimilarCases, normalizeSimilarCasesPage, normalizeTender, normalizeTenderDelta, normalizeTenderList,
  normalizeTimeline, normalizeUsage,
} from './normalize.js';

export * from './types.js';

/** 同类中标接口的固定口径：只拉中标同行（搜索型同类没有 UI 入口），一页 20 条。 */
const SIMILAR_KIND_AWARD = 'award';
const SIMILAR_PAGE_LIMIT = 20;

export interface TenderRadarClientOptions {
  transport: TenderRadarTransport;
  /** Override only to replay a key; otherwise a key is generated for every write. */
  generateIdempotencyKey?: () => string;
  maxRetries?: number;
  retryDelayMs?: number;
  sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
}

const ERROR_CODES: ReadonlySet<string> = new Set<TenderRadarErrorCode>([
  'VALIDATION_ERROR', 'AUTHENTICATION_REQUIRED', 'FORBIDDEN', 'NOT_FOUND',
  'CONFLICT', 'REVISION_CONFLICT', 'TENDER_ARCHIVED', 'TENDER_DELETED',
  'STAGE_TRANSITION_INVALID', 'PAUSED_REQUIRES_FOLLOWING', 'ACCOUNT_CONFLICT',
  'PRECONDITION_REQUIRED', 'SYNC_TOKEN_INVALID', 'IDEMPOTENCY_CONFLICT',
  'RESULT_NOT_EXPORTABLE', 'ACCESS_DISABLED', 'CLIENT_UPGRADE_REQUIRED',
  'ANALYSIS_ALREADY_COMPLETE', 'QUOTA_EXCEEDED', 'RATE_LIMITED',
  'SOURCE_UNAVAILABLE', 'SERVICE_UNAVAILABLE', 'TRANSPORT_ERROR', 'CANCELLED',
  'INTERNAL_ERROR',
]);

const SHARED_OPPORTUNITY_FIELDS = [
  'title', 'buyer', 'region', 'category', 'budget', 'deadline',
  'description', 'sourceUrl', 'uploadIds',
] as const;

const HTTP_ERROR_MAP: Readonly<Record<number, TenderRadarErrorCode>> = {
  400: 'VALIDATION_ERROR',
  401: 'AUTHENTICATION_REQUIRED',
  402: 'QUOTA_EXCEEDED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  422: 'VALIDATION_ERROR',
  428: 'PRECONDITION_REQUIRED',
  429: 'RATE_LIMITED',
  500: 'INTERNAL_ERROR',
  502: 'SERVICE_UNAVAILABLE',
  503: 'SOURCE_UNAVAILABLE',
  504: 'SERVICE_UNAVAILABLE',
};

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function header(headers: Readonly<Record<string, string>>, name: string): string | undefined {
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : headers[key];
}

function defaultSleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new TenderRadarError('CANCELLED', '请求已取消'));
      return;
    }
    const timer = setTimeout(done, milliseconds);
    const onAbort = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(new TenderRadarError('CANCELLED', '请求已取消'));
    };
    function done(): void {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

let fallbackKeySequence = 0;

function defaultIdempotencyKey(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  fallbackKeySequence += 1;
  return `tender-radar-${Date.now()}-${fallbackKeySequence}-${Math.random().toString(36).slice(2)}`;
}

/** Runtime whitelist: reject every non-business field instead of silently forwarding it. */
export function buildSharedOpportunityRequest(input: SharedOpportunityInput): SharedOpportunityRequest {
  const source = record(input);
  for (const key of Object.keys(source)) {
    if (!(SHARED_OPPORTUNITY_FIELDS as readonly string[]).includes(key)) {
      throw new TenderRadarError('VALIDATION_ERROR', `共享商机包含禁止字段：${key}`);
    }
  }
  if (typeof source.title !== 'string' || !source.title.trim()) {
    throw new TenderRadarError('VALIDATION_ERROR', '共享商机标题不能为空');
  }
  const output: Record<string, unknown> = { title: source.title.trim() };
  for (const key of SHARED_OPPORTUNITY_FIELDS) {
    if (key === 'title' || source[key] === undefined) continue;
    const value = source[key];
    if (key === 'budget') {
      const budget = record(value);
      if (Object.keys(budget).some((field) => field !== 'amount' && field !== 'currency')) {
        throw new TenderRadarError('VALIDATION_ERROR', '预算包含禁止字段');
      }
      if (typeof budget.amount !== 'number' || !Number.isFinite(budget.amount) || budget.amount < 0
        || budget.currency !== 'CNY') {
        throw new TenderRadarError('VALIDATION_ERROR', '预算必须为有效的 CNY 金额');
      }
      output.budget = { amount: budget.amount, currency: 'CNY' };
    } else if (key === 'uploadIds') {
      if (!Array.isArray(value) || value.some((id) => typeof id !== 'string' || !id.trim())) {
        throw new TenderRadarError('VALIDATION_ERROR', 'uploadIds 必须是非空字符串数组');
      }
      output.uploadIds = [...value] as string[];
    } else {
      if (typeof value !== 'string') {
        throw new TenderRadarError('VALIDATION_ERROR', `${key} 必须为字符串`);
      }
      output[key] = value;
    }
  }
  if (typeof output.sourceUrl === 'string' && !/^https?:\/\//i.test(output.sourceUrl)) {
    throw new TenderRadarError('VALIDATION_ERROR', 'sourceUrl 必须为 http/https 地址');
  }
  return output as unknown as SharedOpportunityRequest;
}

function annotationLifecycleEcho(raw: unknown): AnnotationLifecycleEcho {
  const source = record(raw);
  const echo: AnnotationLifecycleEcho = {};
  if (typeof source.revision === 'number' && Number.isSafeInteger(source.revision) && source.revision >= 0) echo.revision = source.revision;
  if (typeof source.contentVersion === 'number' && Number.isSafeInteger(source.contentVersion) && source.contentVersion >= 0) echo.contentVersion = source.contentVersion;
  if (typeof source.attachmentsVersion === 'number' && Number.isSafeInteger(source.attachmentsVersion) && source.attachmentsVersion >= 0) echo.attachmentsVersion = source.attachmentsVersion;
  if (source.archiveState === 'active' || source.archiveState === 'archived') echo.archiveState = source.archiveState;
  if (source.archivedAt === null || typeof source.archivedAt === 'string') echo.archivedAt = source.archivedAt as string | null;
  if (source.archiveReason === null || source.archiveReason === 'deadline_passed' || source.archiveReason === 'manual') {
    echo.archiveReason = source.archiveReason as AnnotationLifecycleEcho['archiveReason'];
  }
  return echo;
}

function mappedError(status: number, data: unknown, headers: Readonly<Record<string, string>>): TenderRadarError {
  const payload = record(data);
  const nested = record(payload.error);
  const suppliedCode = nested.code ?? payload.code;
  const code = typeof suppliedCode === 'string' && ERROR_CODES.has(suppliedCode)
    ? suppliedCode as TenderRadarErrorCode
    : HTTP_ERROR_MAP[status] ?? 'INTERNAL_ERROR';
  const message = nested.message ?? payload.message ?? `招标雷达请求失败（HTTP ${status}）`;
  const retryAfter = Number(header(headers, 'retry-after'));
  const rawCurrent = nested.current;
  // ACCOUNT_CONFLICT never carries/parses `current` (contract v1.2 §7.3).
  const skipCurrent = code === 'ACCOUNT_CONFLICT';
  const current = skipCurrent ? undefined : normalizeConflictCurrent(rawCurrent);
  let opportunityCurrent = skipCurrent ? undefined : normalizeOpportunityConflictCurrent(nested.opportunityCurrent);
  let accountCurrent = skipCurrent ? undefined : normalizeAccountConflictCurrent(nested.accountCurrent);
  let contactCurrent = skipCurrent ? undefined : normalizeContactConflictCurrent(nested.contactCurrent);
  // The wire contract puts the shape in `error.current`; dispatch by shape (P1 13 keys first,
  // then opportunity 18 keys / account / contact) without ever mixing them.
  if (!skipCurrent && current === undefined) {
    if (opportunityCurrent === undefined) opportunityCurrent = normalizeOpportunityConflictCurrent(rawCurrent);
    if (accountCurrent === undefined && opportunityCurrent === undefined) accountCurrent = normalizeAccountConflictCurrent(rawCurrent);
    if (contactCurrent === undefined && opportunityCurrent === undefined && accountCurrent === undefined) {
      contactCurrent = normalizeContactConflictCurrent(rawCurrent);
    }
  }
  const allowedNextStages = skipCurrent ? undefined : normalizeStageList(nested.allowedNextStages);
  return new TenderRadarError(code, String(message), {
    status,
    requestId: header(headers, 'x-request-id'),
    retryable: status === 429 || status >= 500,
    retryAfterMs: Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter * 1000 : undefined,
    ...(current !== undefined ? { current } : {}),
    ...(opportunityCurrent !== undefined ? { opportunityCurrent } : {}),
    ...(accountCurrent !== undefined ? { accountCurrent } : {}),
    ...(contactCurrent !== undefined ? { contactCurrent } : {}),
    ...(allowedNextStages !== undefined ? { allowedNextStages } : {}),
  });
}

function tenderWriteAdditive(raw: unknown): P2TenderWriteAdditive {
  const source = record(raw);
  const additive: P2TenderWriteAdditive = {};
  if (typeof source.opportunityId === 'string' && source.opportunityId) additive.opportunityId = source.opportunityId;
  if (isStage(source.stage)) additive.stage = source.stage;
  if (typeof source.paused === 'boolean') additive.paused = source.paused;
  const allowed = normalizeStageList(source.allowedNextStages);
  if (allowed !== undefined) additive.allowedNextStages = allowed;
  const rollback = normalizeStageList(source.adminRollbackStages);
  if (rollback !== undefined) additive.adminRollbackStages = rollback;
  if (source.accountId === null) additive.accountId = null;
  else if (typeof source.accountId === 'string') additive.accountId = source.accountId;
  if (source.accountMatch === null) additive.accountMatch = null;
  else if (source.accountMatch === 'exact_credit' || source.accountMatch === 'exact_name' || source.accountMatch === 'created') {
    additive.accountMatch = source.accountMatch;
  }
  if (typeof source.creditCodeMissing === 'boolean') additive.creditCodeMissing = source.creditCodeMissing;
  return additive;
}

function crmCodePoints(value: string): number {
  return [...value].length;
}

/** Shared P2 `q` pre-check (contract v1.3 §6.1.1/§6.3.0; spec §3.2 table). */
function crmSearchQuery(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') throw new TenderRadarError('VALIDATION_ERROR', '搜索关键词不能超过 128 字');
  const trimmed = raw.trim();
  if (crmCodePoints(raw) > 128 || crmCodePoints(trimmed) > 128) {
    throw new TenderRadarError('VALIDATION_ERROR', '搜索关键词不能超过 128 字');
  }
  return trimmed ? trimmed : undefined;
}

function crmLimit(value: unknown, fallback?: number): number | undefined {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 100) {
    throw new TenderRadarError('VALIDATION_ERROR', '每页条数需为 1–100 的整数');
  }
  return value;
}

function crmAccountIdQuery(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') throw new TenderRadarError('VALIDATION_ERROR', '客户筛选无效');
  const trimmed = raw.trim();
  if (!trimmed || crmCodePoints(raw) > 64 || crmCodePoints(trimmed) > 64) {
    throw new TenderRadarError('VALIDATION_ERROR', '客户筛选无效');
  }
  return trimmed;
}

function requiredWriteOptions(options: OpportunityWriteOptions | undefined, method = 'opportunity write'): OpportunityWriteOptions {
  if (!options || typeof options !== 'object') throw new TenderRadarError('VALIDATION_ERROR', `${method} requires ifMatch and idempotencyKey`);
  if (typeof options.ifMatch !== 'string' || !isValidIfMatch(options.ifMatch)) {
    throw new TenderRadarError('VALIDATION_ERROR', 'If-Match must be W/"<revision>"');
  }
  if (typeof options.idempotencyKey !== 'string' || !isValidIdempotencyKey(options.idempotencyKey)) {
    throw new TenderRadarError('VALIDATION_ERROR', 'Idempotency-Key must be 1..128 characters');
  }
  return options;
}

const CONTACT_WRITE_KEYS = ['name', 'title', 'phone', 'email', 'wechat', 'isPrimary', 'note'] as const;

function contactWriteBody(input: ContactWriteInput): Record<string, unknown> {
  const source = record(input);
  const body: Record<string, unknown> = {};
  for (const key of CONTACT_WRITE_KEYS) {
    if (source[key] !== undefined) body[key] = source[key];
  }
  return body;
}

const NEWS_YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
function isValidCalendarDate(value: string): boolean {
  if (!NEWS_YMD_RE.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year!, month! - 1, day!));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month! - 1 && date.getUTCDate() === day;
}

export class TenderRadarClient {
  private readonly transport: TenderRadarTransport;
  private readonly generateKey: () => string;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly sleep: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
  /** Per-instance conditional read cache (never shared across accounts; cleared on account switch/write/conflict). */
  private readonly readCache = new Map<string, { etag: string; data: unknown }>();

  constructor(options: TenderRadarClientOptions) {
    this.transport = options.transport;
    this.generateKey = options.generateIdempotencyKey ?? defaultIdempotencyKey;
    this.maxRetries = Math.max(0, Math.floor(options.maxRetries ?? 2));
    this.retryDelayMs = Math.max(0, options.retryDelayMs ?? 100);
    this.sleep = options.sleep ?? defaultSleep;
  }

  clearReadCache(scope?: 'list' | 'detail' | 'news'): void {
    if (!scope) { this.readCache.clear(); return; }
    const prefix = `${scope}:`;
    for (const key of [...this.readCache.keys()]) if (key.startsWith(prefix)) this.readCache.delete(key);
  }

  private wireQuery(query: Record<string, unknown>): Record<string, string | number | boolean | undefined> {
    const wire: Record<string, string | number | boolean | undefined> = {};
    for (const [key, value] of Object.entries(query)) if (value !== undefined) wire[key] = value as string | number | boolean;
    return wire;
  }

  private fingerprint(query: Record<string, string | number | boolean | undefined>): string {
    return JSON.stringify(Object.keys(query).sort().map((key) => [key, query[key]]));
  }

  private decodeList(raw: unknown): TenderList {
    const source = record(raw);
    const items = normalizeTenderList({ items: source.items });
    const page = record(source.page);
    return {
      ...(source as unknown as TenderList),
      items,
      page: {
        ...(page as unknown as TenderList['page']),
        hasMore: page.hasMore === true,
      },
    };
  }

  listTenders(query: TenderListQuery = {}, options: TenderRadarRequestOptions = {}): Promise<TenderList> {
    const wireQuery = this.wireQuery(query as Record<string, unknown>);
    return this.cachedRead('list', this.fingerprint(wireQuery), {
      method: 'GET', path: '/v1/tenders', query: wireQuery, signal: options.signal,
    }, this.decodeList, options);
  }

  listTendersConditional(query: TenderListQuery = {}, options: TenderRadarRequestOptions = {}): Promise<TenderRadarConditionalRead<TenderList>> {
    const wireQuery = this.wireQuery(query as Record<string, unknown>);
    return this.conditionalRead('list', this.fingerprint(wireQuery), {
      method: 'GET', path: '/v1/tenders', query: wireQuery, signal: options.signal,
    }, this.decodeList, options);
  }

  getTender(tenderId: string, options: TenderRadarRequestOptions = {}): Promise<TenderDetail> {
    const id = this.id(tenderId);
    return this.cachedRead('detail', id, this.read(`/v1/tenders/${id}`, options), (raw) => normalizeTender(raw), options);
  }

  getTenderConditional(tenderId: string, options: TenderRadarRequestOptions = {}): Promise<TenderRadarConditionalRead<TenderDetail>> {
    const id = this.id(tenderId);
    return this.conditionalRead('detail', id, this.read(`/v1/tenders/${id}`, options), (raw) => normalizeTender(raw), options);
  }

  getTenderDocument(tenderId: string, options: TenderRadarRequestOptions = {}): Promise<TenderDocument> {
    return this.request<unknown>(this.read(`/v1/tenders/${this.id(tenderId)}/document`, options))
      .then(normalizeDocument);
  }

  getTenderAttachment(
    tenderId: string,
    attachmentId: string,
    options: TenderRadarRequestOptions = {},
  ): Promise<Uint8Array> {
    return this.request<Uint8Array>(this.read(
      `/v1/tenders/${this.id(tenderId)}/attachments/${this.id(attachmentId)}`, options,
    ));
  }

  getTenderTimeline(tenderId: string, options: TenderRadarRequestOptions = {}): Promise<TenderTimelineItem[]> {
    return this.request<unknown>(this.read(`/v1/tenders/${this.id(tenderId)}/timeline`, options))
      .then(normalizeTimeline);
  }

  /** Team annotations for one tender (contract default limit=50; desktop fetch loop passes limit=100). */
  listAnnotations(
    tenderId: string,
    query: { limit?: number; cursor?: string } = {},
    options: TenderRadarRequestOptions = {},
  ): Promise<AnnotationList> {
    const limit = query.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new TenderRadarError('VALIDATION_ERROR', 'annotations limit must be 1..100');
    }
    const wireQuery: Record<string, string | number | undefined> = { limit };
    if (query.cursor !== undefined) {
      if (typeof query.cursor !== 'string' || !query.cursor) {
        throw new TenderRadarError('VALIDATION_ERROR', 'annotations cursor must be non-empty');
      }
      wireQuery.cursor = query.cursor;
    }
    return this.request<unknown>({ ...this.read(`/v1/tenders/${this.id(tenderId)}/annotations`, options), query: wireQuery })
      .then(normalizeAnnotationList);
  }

  createAnnotation(
    tenderId: string,
    input: AnnotationCreateInput,
    options: TenderRadarWriteOptions = {},
  ): Promise<AnnotationWriteResult> {
    return this.write<unknown>(`/v1/tenders/${this.id(tenderId)}/annotations`, input, options)
      .then((raw) => {
        const annotation = normalizeAnnotation(raw);
        if (!annotation) throw new TenderRadarError('INTERNAL_ERROR', 'invalid annotation response');
        return { ...annotation, ...annotationLifecycleEcho(raw) };
      });
  }

  updateAnnotation(
    annotationId: string,
    input: AnnotationUpdateInput,
    options: TenderRadarWriteOptions = {},
  ): Promise<AnnotationWriteResult> {
    return this.write<unknown>(`/v1/annotations/${this.id(annotationId)}`, input, options, 'PATCH')
      .then((raw) => {
        const annotation = normalizeAnnotation(raw);
        if (!annotation) throw new TenderRadarError('INTERNAL_ERROR', 'invalid annotation response');
        return { ...annotation, ...annotationLifecycleEcho(raw) };
      });
  }

  deleteAnnotation(
    annotationId: string,
    options: TenderRadarWriteOptions = {},
  ): Promise<AnnotationDeleteWriteResult> {
    return this.write<unknown>(`/v1/annotations/${this.id(annotationId)}`, undefined, options, 'DELETE')
      .then((raw) => {
        const source = record(raw);
        const id = typeof source.id === 'string' ? source.id : annotationId;
        const deletedAt = typeof source.deletedAt === 'string' ? source.deletedAt : '';
        return { id, deletedAt, ...annotationLifecycleEcho(raw) };
      });
  }

  importAnnotations(
    input: AnnotationImportInput,
    options: TenderRadarWriteOptions = {},
  ): Promise<AnnotationImportResult> {
    return this.write<unknown>('/v1/annotations/import', input, options)
      .then(normalizeAnnotationImportResult);
  }

  getTenderDelta(query: TenderDeltaQuery = {}, options: TenderRadarRequestOptions = {}): Promise<TenderDelta> {
    const wireQuery: Record<string, string | number | boolean | undefined> = {};
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined) continue;
      wireQuery[key] = typeof value === 'boolean' ? (value ? 1 : 0) : value;
    }
    return this.request<unknown>({ ...this.read('/v1/tenders/delta', options), query: wireQuery })
      .then(normalizeTenderDelta);
  }

  /**
   * 只请求**中标同行**（`kind=award`）：搜索型同类没有 UI 入口，也就没有必要拉回来。
   * 顺序完全按服务端返回：不排序、不分组，客户端只追加。
   */
  getSimilarCases(tenderId: string, options: SimilarCasesQuery = {}): Promise<SimilarCase[]> {
    const query: Record<string, string | number> = {
      kind: SIMILAR_KIND_AWARD,
      limit: options.limit ?? SIMILAR_PAGE_LIMIT,
    };
    if (options.cursor) query.cursor = options.cursor;
    return this.request<unknown>({ ...this.read(`/v1/tenders/${this.id(tenderId)}/similar`, options), query })
      .then(normalizeSimilarCases);
  }

  /**
   * 同一页，但把 `page.total` 一起带回来：界面要说「共 N 条」（按相似度序的全部历史）。
   * 只要行、不要条数的调用方继续用 `getSimilarCases`。
   */
  getSimilarCasesPage(tenderId: string, options: SimilarCasesQuery = {}): Promise<SimilarCasesResult> {
    const query: Record<string, string | number> = {
      kind: SIMILAR_KIND_AWARD,
      limit: options.limit ?? SIMILAR_PAGE_LIMIT,
    };
    if (options.cursor) query.cursor = options.cursor;
    return this.request<unknown>({ ...this.read(`/v1/tenders/${this.id(tenderId)}/similar`, options), query })
      .then(normalizeSimilarCasesPage);
  }

  createAnalysis(
    tenderId: string,
    input: CreateAnalysisInput = { type: 'team' },
    options: TenderRadarWriteOptions = {},
  ): Promise<CreateAnalysisResult> {
    return this.write<CreateAnalysisResult>(`/v1/tenders/${this.id(tenderId)}/analyses`, input, options);
  }

  getAnalysis(analysisId: string, options: TenderRadarRequestOptions = {}): Promise<Analysis> {
    return this.request<Analysis>(this.read(`/v1/analyses/${this.id(analysisId)}`, options));
  }

  getAnalysisStatus(analysisId: string, options: TenderRadarRequestOptions = {}): Promise<AnalysisProgress> {
    return this.request<AnalysisProgress>(this.read(`/v1/analyses/${this.id(analysisId)}/status`, options));
  }

  subscribeAnalysisEvents(
    analysisId: string,
    options: TenderRadarSseOptions = {},
  ): AsyncIterable<TenderRadarSseEvent<AnalysisProgress>> {
    const request = this.read(`/v1/analyses/${this.id(analysisId)}/events`, options);
    return this.transport.subscribe<AnalysisProgress>(request, { signal: options.signal, lastEventId: options.lastEventId });
  }

  cancelAnalysis(analysisId: string, options: TenderRadarWriteOptions = {}): Promise<AnalysisProgress> {
    return this.write<AnalysisProgress>(`/v1/analyses/${this.id(analysisId)}/cancel`, {}, options);
  }

  submitAnalysisFeedback(
    analysisId: string,
    input: AnalysisFeedbackInput,
    options: TenderRadarWriteOptions = {},
  ): Promise<AnalysisFeedback> {
    return this.write<AnalysisFeedback>(`/v1/analyses/${this.id(analysisId)}/feedback`, input, options);
  }

  /** Missing analysis IDs fail before a transport call, including local/private exports. */
  exportAnalysis(
    analysisId: string | null | undefined,
    options: TenderRadarWriteOptions = {},
  ): Promise<AnalysisExport> {
    if (typeof analysisId !== 'string' || !analysisId.trim()) {
      throw new TenderRadarError('VALIDATION_ERROR', '团队详评导出必须提供 analysis id');
    }
    return this.write<AnalysisExport>(`/v1/analyses/${this.id(analysisId)}/export`, {}, options);
  }

  claimTender(tenderId: string, options: TenderRadarWriteOptions = {}): Promise<TenderClaim> {
    return this.write<unknown>(`/v1/tenders/${this.id(tenderId)}/claim`, {}, options)
      .then((raw) => ({ ...(raw as TenderClaim), ...tenderWriteAdditive(raw) }));
  }

  releaseClaim(tenderId: string, options: TenderRadarWriteOptions = {}): Promise<TenderRelease> {
    return this.write<unknown>(`/v1/tenders/${this.id(tenderId)}/claim`, undefined, options, 'DELETE')
      .then((raw) => ({ ...(raw as TenderRelease), ...tenderWriteAdditive(raw) }));
  }

  updateTenderStatus(
    tenderId: string,
    input: UpdateTenderStatusInput,
    options: TenderRadarWriteOptions = {},
  ): Promise<TenderFollowUp> {
    return this.write<unknown>(`/v1/tenders/${this.id(tenderId)}/status`, input, options)
      .then((raw) => ({ ...(raw as TenderFollowUp), ...tenderWriteAdditive(raw) }));
  }

  createSharedOpportunity(
    input: SharedOpportunityInput,
    options: TenderRadarWriteOptions = {},
  ): Promise<SharedOpportunityResult> {
    return this.write<SharedOpportunityResult>('/v1/opportunities', buildSharedOpportunityRequest(input), options);
  }

  uploadAttachment(input: UploadAttachmentInput, options: TenderRadarWriteOptions = {}): Promise<UploadAttachmentResult> {
    if (!input.filename.trim() || /[\r\n\0]/.test(input.filename) || containsContactData(input.filename)) {
      throw new TenderRadarError('VALIDATION_ERROR', '附件文件名无效');
    }
    if (!/^[\w.+-]+\/[\w.+-]+$/.test(input.contentType)) {
      throw new TenderRadarError('VALIDATION_ERROR', '附件 contentType 无效');
    }
    const request = this.writeRequest('/v1/uploads', options);
    return this.request<UploadAttachmentResult>({
      ...request,
      bytes: input.bytes,
      headers: { ...(request.headers ?? {}), 'Content-Type': input.contentType },
    });
  }

  /** No-parameter legacy branch: top-level array, ONLY the legacy 7 fields. */
  listNews(options: TenderRadarRequestOptions = {}): Promise<NewsItem[]> {
    return this.cachedRead('news', 'legacy', this.read('/v1/news', options), normalizeNewsLegacy, options);
  }

  listNewsLegacyConditional(options: TenderRadarRequestOptions = {}): Promise<TenderRadarConditionalRead<NewsItem[]>> {
    return this.conditionalRead('news', 'legacy', this.read('/v1/news', options), normalizeNewsLegacy, options);
  }

  /** Parameterized branch (from/to/limit/cursor/kind): {items, page} with additive fields. */
  listNewsPage(query: NewsListQuery = {}, options: TenderRadarRequestOptions = {}): Promise<NewsPage> {
    let wireQuery: Record<string, string | number | boolean | undefined>;
    try { wireQuery = this.newsPageQuery(query); }
    catch (error) { return Promise.reject(error); }
    return this.cachedRead('news', `page:${this.fingerprint(wireQuery)}`, {
      ...this.read('/v1/news', options), query: wireQuery,
    }, normalizeNewsPage, options);
  }

  listNewsPageConditional(query: NewsListQuery = {}, options: TenderRadarRequestOptions = {}): Promise<TenderRadarConditionalRead<NewsPage>> {
    let wireQuery: Record<string, string | number | boolean | undefined>;
    try { wireQuery = this.newsPageQuery(query); }
    catch (error) { return Promise.reject(error); }
    return this.conditionalRead('news', `page:${this.fingerprint(wireQuery)}`, {
      ...this.read('/v1/news', options), query: wireQuery,
    }, normalizeNewsPage, options);
  }

  private newsPageQuery(query: NewsListQuery): Record<string, string | number | boolean | undefined> {
    const wire: Record<string, string | number | boolean | undefined> = {};
    if (query.from !== undefined) {
      if (typeof query.from !== 'string' || !query.from) {
        throw new TenderRadarError('VALIDATION_ERROR', '日期格式无效，需为 YYYY-MM-DD');
      }
      if (!query.from.includes('T')) {
        if (!isValidCalendarDate(query.from)) throw new TenderRadarError('VALIDATION_ERROR', '日期格式无效，需为 YYYY-MM-DD');
      }
      wire.from = query.from;
    }
    if (query.to !== undefined) {
      if (typeof query.to !== 'string' || !query.to) {
        throw new TenderRadarError('VALIDATION_ERROR', '日期格式无效，需为 YYYY-MM-DD');
      }
      if (!query.to.includes('T')) {
        if (!isValidCalendarDate(query.to)) throw new TenderRadarError('VALIDATION_ERROR', '日期格式无效，需为 YYYY-MM-DD');
      }
      wire.to = query.to;
    }
    if (typeof wire.from === 'string' && typeof wire.to === 'string'
      && NEWS_YMD_RE.test(wire.from) && NEWS_YMD_RE.test(wire.to) && wire.from > wire.to) {
      throw new TenderRadarError('VALIDATION_ERROR', '开始日期不能晚于结束日期');
    }
    if (query.limit !== undefined) {
      const limit = query.limit;
      // Desktop client self-limit is <= 50 (NEWS_CLIENT_LIMIT_MAX); server range stays 1..100.
      if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > NEWS_CLIENT_LIMIT_MAX) {
        throw new TenderRadarError('VALIDATION_ERROR', '每页条数需为 1–50 的整数');
      }
      wire.limit = limit;
    }
    if (query.cursor !== undefined) {
      if (typeof query.cursor !== 'string') throw new TenderRadarError('VALIDATION_ERROR', 'cursor 必须为字符串');
      wire.cursor = query.cursor;
    }
    if (query.kind !== undefined) {
      if (query.kind !== 'news' && query.kind !== 'policy') {
        throw new TenderRadarError('VALIDATION_ERROR', 'kind 仅支持 news 或 policy');
      }
      wire.kind = query.kind;
    }
    if (!Object.keys(wire).length) {
      throw new TenderRadarError('VALIDATION_ERROR', 'news page query requires at least one of from/to/limit/cursor/kind');
    }
    return wire;
  }

  getNews(id: string, options: TenderRadarRequestOptions = {}): Promise<NewsDetailItem> {
    const encoded = this.id(id);
    return this.cachedRead('news', `detail:${encoded}`, this.read(`/v1/news/${encoded}`, options), normalizeNewsDetail, options);
  }

  getNewsConditional(id: string, options: TenderRadarRequestOptions = {}): Promise<TenderRadarConditionalRead<NewsDetailItem>> {
    const encoded = this.id(id);
    return this.conditionalRead('news', `detail:${encoded}`, this.read(`/v1/news/${encoded}`, options), normalizeNewsDetail, options);
  }

  /* ------------------------ P2 CRM-A endpoints ------------------------ */

  listOpportunities(query: OpportunityListQuery = {}, options: TenderRadarRequestOptions = {}): Promise<OpportunityList> {
    let wireQuery: Record<string, string | number | boolean | undefined>;
    try {
      const wire: Record<string, string | number | boolean | undefined> = {};
      if (query.scope !== undefined) {
        if (query.scope !== 'active' && query.scope !== 'archived' && query.scope !== 'all') {
          throw new TenderRadarError('VALIDATION_ERROR', 'scope must be active, archived or all');
        }
        wire.scope = query.scope;
      }
      if (query.stage !== undefined) {
        const raw = String(query.stage);
        const parts = raw.split(',');
        if (!parts.length || parts.some((part) => !isStage(part))) {
          throw new TenderRadarError('VALIDATION_ERROR', 'stage must be one of lead, following, bidding, submitted, won, lost');
        }
        wire.stage = parts.join(',');
      }
      const accountId = crmAccountIdQuery(query.accountId);
      if (accountId !== undefined) wire.accountId = accountId;
      const q = crmSearchQuery(query.q);
      if (q !== undefined) wire.q = q;
      if (query.mine !== undefined) {
        if (query.mine !== 0 && query.mine !== 1) throw new TenderRadarError('VALIDATION_ERROR', 'mine must be 0 or 1');
        wire.mine = query.mine;
      }
      if (query.from !== undefined) {
        if (typeof query.from !== 'string' || !query.from.trim()) throw new TenderRadarError('VALIDATION_ERROR', 'from must be a non-empty string');
        wire.from = query.from;
      }
      if (query.to !== undefined) {
        if (typeof query.to !== 'string' || !query.to.trim()) throw new TenderRadarError('VALIDATION_ERROR', 'to must be a non-empty string');
        wire.to = query.to;
      }
      const limit = crmLimit(query.limit);
      if (limit !== undefined) wire.limit = limit;
      if (typeof query.cursor === 'string' && query.cursor) wire.cursor = query.cursor;
      wireQuery = wire;
    } catch (error) { return Promise.reject(error); }
    return this.request<unknown>({ ...this.read('/v1/opportunities', options), query: wireQuery })
      .then(normalizeOpportunityList);
  }

  getOpportunity(id: string, options: TenderRadarRequestOptions = {}): Promise<OpportunityDetail> {
    return this.request<unknown>(this.read(`/v1/opportunities/${this.id(id)}`, options))
      .then(normalizeOpportunityDetail);
  }

  getOpportunityTimeline(id: string, options: TenderRadarRequestOptions = {}): Promise<TenderTimelineItem[]> {
    return this.request<unknown>(this.read(`/v1/opportunities/${this.id(id)}/timeline`, options))
      .then(normalizeTimeline);
  }

  updateOpportunityStage(id: string, body: OpportunityStageWriteInput, options: OpportunityWriteOptions): Promise<OpportunityWriteResult> {
    let request: TenderRadarTransportRequest;
    try {
      const writeOptions = requiredWriteOptions(options, 'opportunity.stage');
      const source = record(body);
      if (!isStage(source.stage)) throw new TenderRadarError('VALIDATION_ERROR', 'stage must be one of lead, following, bidding, submitted, won, lost');
      if (source.paused !== undefined && typeof source.paused !== 'boolean') throw new TenderRadarError('VALIDATION_ERROR', 'paused must be a boolean');
      if (source.note !== undefined && typeof source.note !== 'string') throw new TenderRadarError('VALIDATION_ERROR', 'note must be a string');
      const json: Record<string, unknown> = { stage: source.stage };
      if (source.paused !== undefined) json.paused = source.paused;
      if (source.note !== undefined) json.note = source.note;
      request = {
        ...this.writeRequest(`/v1/opportunities/${this.id(id)}/stage`, writeOptions),
        method: 'PUT',
        json,
      };
    } catch (error) { return Promise.reject(error); }
    return this.request<unknown>(request).then(normalizeOpportunityWriteResult);
  }

  archiveOpportunity(id: string, body: OpportunityArchiveWriteInput = {}, options: OpportunityWriteOptions): Promise<OpportunityWriteResult> {
    let request: TenderRadarTransportRequest;
    try {
      const writeOptions = requiredWriteOptions(options, 'opportunity.archive');
      const source = record(body);
      const json: Record<string, unknown> = {};
      if (source.reason !== undefined) {
        if (source.reason !== 'manual_abandoned') throw new TenderRadarError('VALIDATION_ERROR', 'reason must be manual_abandoned');
        json.reason = source.reason;
      }
      request = {
        ...this.writeRequest(`/v1/opportunities/${this.id(id)}/archive`, writeOptions),
        method: 'POST',
        json,
      };
    } catch (error) { return Promise.reject(error); }
    return this.request<unknown>(request).then(normalizeOpportunityWriteResult);
  }

  listAccounts(query: AccountListQuery = {}, options: TenderRadarRequestOptions = {}): Promise<AccountList> {
    let wireQuery: Record<string, string | number | boolean | undefined>;
    try {
      const wire: Record<string, string | number | boolean | undefined> = {};
      const q = crmSearchQuery(query.q);
      if (q !== undefined) wire.q = q;
      const limit = crmLimit(query.limit);
      if (limit !== undefined) wire.limit = limit;
      if (typeof query.cursor === 'string' && query.cursor) wire.cursor = query.cursor;
      wireQuery = wire;
    } catch (error) { return Promise.reject(error); }
    return this.request<unknown>({ ...this.read('/v1/accounts', options), query: wireQuery })
      .then(normalizeAccountList);
  }

  getAccount(id: string, options: TenderRadarRequestOptions = {}): Promise<AccountObject> {
    return this.request<unknown>(this.read(`/v1/accounts/${this.id(id)}`, options))
      .then(normalizeAccountObject);
  }

  listAccountContacts(accountId: string, query: ContactListQuery = {}, options: TenderRadarRequestOptions = {}): Promise<ContactList> {
    let wireQuery: Record<string, string | number | boolean | undefined>;
    try {
      const limit = crmLimit(query.limit, 50)!;
      const wire: Record<string, string | number | boolean | undefined> = { limit };
      if (typeof query.cursor === 'string' && query.cursor) wire.cursor = query.cursor;
      wireQuery = wire;
    } catch (error) { return Promise.reject(error); }
    return this.request<unknown>({ ...this.read(`/v1/accounts/${this.id(accountId)}/contacts`, options), query: wireQuery })
      .then(normalizeContactList);
  }

  createAccountContact(accountId: string, input: ContactWriteInput, options: OpportunityWriteOptions): Promise<Contact> {
    let request: TenderRadarTransportRequest;
    try {
      const writeOptions = requiredWriteOptions(options, 'account.contact.create');
      request = {
        ...this.writeRequest(`/v1/accounts/${this.id(accountId)}/contacts`, writeOptions),
        method: 'POST',
        json: contactWriteBody(input),
      };
    } catch (error) { return Promise.reject(error); }
    return this.request<unknown>(request).then((raw) => {
      const contact = normalizeContactWriteResult(raw);
      if (!contact) throw new TenderRadarError('INTERNAL_ERROR', 'invalid contact response');
      return contact;
    });
  }

  updateContact(contactId: string, input: ContactWriteInput, options: OpportunityWriteOptions): Promise<Contact> {
    let request: TenderRadarTransportRequest;
    try {
      const writeOptions = requiredWriteOptions(options, 'contact.update');
      request = {
        ...this.writeRequest(`/v1/contacts/${this.id(contactId)}`, writeOptions),
        method: 'PATCH',
        json: contactWriteBody(input),
      };
    } catch (error) { return Promise.reject(error); }
    return this.request<unknown>(request).then((raw) => {
      const contact = normalizeContactWriteResult(raw);
      if (!contact) throw new TenderRadarError('INTERNAL_ERROR', 'invalid contact response');
      return contact;
    });
  }

  getDigest(options: TenderRadarRequestOptions = {}): Promise<Digest> {
    return this.request<Digest>(this.read('/v1/digest', options));
  }

  listProductCards(options: TenderRadarRequestOptions = {}): Promise<ProductCard[]> {
    return this.request<ProductCard[]>(this.read('/v1/product-cards', options));
  }

  getTenantConfig(options: TenderRadarRequestOptions = {}): Promise<TenantConfig> {
    return this.request<TenantConfig>(this.read('/v1/config/tenant', options));
  }

  updateTenantConfig(input: TenantConfig, options: TenderRadarWriteOptions = {}): Promise<TenantConfig> {
    return this.write<TenantConfig>('/v1/config/tenant', input, options, 'PUT');
  }

  getSourceHealth(options: TenderRadarRequestOptions = {}): Promise<SourceHealth[]> {
    return this.request<SourceHealth[]>(this.read('/v1/sources/health', options));
  }

  getUsage(options: TenderRadarRequestOptions = {}): Promise<Usage> {
    return this.request<unknown>(this.read('/v1/usage', options)).then(normalizeUsage);
  }

  getMe(options: TenderRadarRequestOptions = {}): Promise<CurrentUser> {
    return this.request<unknown>(this.read('/v1/me', options)).then(normalizeCurrentUser);
  }

  private id(value: string): string {
    if (typeof value !== 'string' || !value.trim()) {
      throw new TenderRadarError('VALIDATION_ERROR', '资源 id 不能为空');
    }
    return encodeURIComponent(value);
  }

  private read(path: string, options: TenderRadarRequestOptions): TenderRadarTransportRequest {
    this.throwIfCancelled(options.signal);
    return { method: 'GET', path, signal: options.signal };
  }

  private writeRequest(path: string, options: TenderRadarWriteOptions): TenderRadarTransportRequest {
    this.throwIfCancelled(options.signal);
    let idempotencyKey: string;
    if (options.idempotencyKey !== undefined) {
      if (!isValidIdempotencyKey(options.idempotencyKey)) {
        throw new TenderRadarError('VALIDATION_ERROR', 'Idempotency-Key must be 1..128 characters');
      }
      idempotencyKey = options.idempotencyKey;
    } else {
      idempotencyKey = this.generateKey();
      if (!isValidIdempotencyKey(idempotencyKey)) {
        throw new TenderRadarError('VALIDATION_ERROR', 'Idempotency-Key must be 1..128 characters');
      }
    }
    let headers: Record<string, string> | undefined;
    if (options.ifMatch !== undefined) {
      if (!isValidIfMatch(options.ifMatch)) {
        throw new TenderRadarError('VALIDATION_ERROR', 'If-Match must be W/"<revision>"');
      }
      headers = { 'If-Match': options.ifMatch };
    }
    return {
      method: 'POST',
      path,
      idempotencyKey,
      ...(headers ? { headers } : {}),
      signal: options.signal,
    };
  }

  private write<T>(
    path: string,
    json: unknown,
    options: TenderRadarWriteOptions,
    method: 'POST' | 'PUT' | 'PATCH' | 'DELETE' = 'POST',
  ): Promise<T> {
    const request = { ...this.writeRequest(path, options), method, json };
    return this.request<T>(request);
  }

  private throwIfCancelled(signal?: AbortSignal): void {
    if (signal?.aborted) throw new TenderRadarError('CANCELLED', '请求已取消', { cause: signal.reason });
  }

  private async requestEnvelope<T>(request: TenderRadarTransportRequest): Promise<TenderRadarTransportResponse<T>> {
    // Design §3.7 N6: writes (including keyed writes and legacy writes) never auto-retry.
    const retryable = request.method === 'GET';
    for (let attempt = 0; ; attempt += 1) {
      this.throwIfCancelled(request.signal);
      try {
        const response = await this.transport.request<T>(request);
        this.throwIfCancelled(request.signal);
        if (response.status === 304) return response;
        if (response.status >= 200 && response.status < 300) return response;
        const error = mappedError(response.status, response.data, response.headers);
        if (!retryable || !error.retryable || attempt >= this.maxRetries) throw error;
        await this.retryDelay(attempt, error, request.signal);
      } catch (caught) {
        this.throwIfCancelled(request.signal);
        const error = caught instanceof TenderRadarError
          ? caught
          : new TenderRadarError('TRANSPORT_ERROR', '无法连接招标雷达服务', { retryable: true, cause: caught });
        if (!retryable || !error.retryable || attempt >= this.maxRetries) throw error;
        await this.retryDelay(attempt, error, request.signal);
      }
    }
  }

  private async conditionalRead<T>(
    scope: 'list' | 'detail' | 'news',
    key: string,
    request: TenderRadarTransportRequest,
    decode: (raw: unknown) => T,
    options: TenderRadarRequestOptions,
  ): Promise<TenderRadarConditionalRead<T>> {
    const cacheKey = `${scope}:${key}`;
    const cached = this.readCache.get(cacheKey);
    const ifNoneMatch = options.ifNoneMatch ?? cached?.etag;
    const headers = ifNoneMatch
      ? { ...(request.headers ?? {}), 'If-None-Match': ifNoneMatch }
      : request.headers;
    const response = await this.requestEnvelope<unknown>({ ...request, ...(headers ? { headers } : {}) });
    const etag = header(response.headers, 'etag') ?? undefined;
    const cacheControl = header(response.headers, 'cache-control') ?? undefined;
    if (response.status === 304) {
      return { notModified: true, ...(etag ? { etag } : ifNoneMatch ? { etag: ifNoneMatch } : {}), ...(cacheControl ? { cacheControl } : {}) };
    }
    const data = decode(response.data);
    if (etag) this.readCache.set(cacheKey, { etag, data });
    else if (cached) this.readCache.delete(cacheKey);
    return { notModified: false, status: response.status, data, ...(etag ? { etag } : {}), ...(cacheControl ? { cacheControl } : {}) };
  }

  private async cachedRead<T>(
    scope: 'list' | 'detail' | 'news',
    key: string,
    request: TenderRadarTransportRequest,
    decode: (raw: unknown) => T,
    options: TenderRadarRequestOptions,
  ): Promise<T> {
    const cacheKey = `${scope}:${key}`;
    const result = await this.conditionalRead(scope, key, request, decode, options);
    if (!result.notModified) return result.data;
    const cached = this.readCache.get(cacheKey);
    if (!cached) throw new TenderRadarError('INTERNAL_ERROR', '304 Not Modified without a local cached response');
    return cached.data as T;
  }

  private async request<T>(request: TenderRadarTransportRequest): Promise<T> {
    const response = await this.requestEnvelope<T>(request);
    if (response.status === 304) throw new TenderRadarError('INTERNAL_ERROR', '304 Not Modified for an unconditional request');
    return response.data;
  }

  private async retryDelay(attempt: number, error: TenderRadarError, signal?: AbortSignal): Promise<void> {
    const delay = error.retryAfterMs ?? this.retryDelayMs * 2 ** attempt;
    await this.sleep(delay, signal);
  }
}
