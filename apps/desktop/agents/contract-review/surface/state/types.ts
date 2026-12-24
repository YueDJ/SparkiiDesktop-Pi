/**
 * W6 渲染层本地 IPC 形状与归一化（只 import 冻结类型，不改 Main/preload）。
 *
 * 说明：W4/W5 的 preload 方法尚未合入 main；本文件按 W0 冻结 types-config /
 * domain + spec §4.4/§4.10/§4.6/§4.7 的契约定义宽松输入形状。对返回结果做
 * 归一化，兼容 `{meta,result,progress,decisions}`、`{review:{...},...}` 或
 * 直接 ReviewResultPackage 等实现形态；W4/W5 合入后只需保证字段名与冻结类型
 * 一致（见任务报告「W4/W5 接口需求」）。
 */
import type {
  BusinessLine,
  ContractProgress,
  NegotiationTier,
  ReviewDecision,
  ReviewItem,
  ReviewResultPackage,
  TemplateCheckSummary,
} from '../../../../shared/contract-review/domain.js';
import type {
  ConfigSummaryTemplate,
  ContractConfigViewState,
  ContractExportRequest,
  ContractExportResult,
  ContractPreflightDraftInput,
  ContractPreflightResult,
  ContractStartReviewRequest,
} from '../../../../shared/contract-review/types-config.js';

export type PreflightUiResult = ContractPreflightResult & {
  businessLines?: BusinessLine[];
  templateSummary?: ConfigSummaryTemplate | null;
};

export interface ContractStartReviewResult {
  reviewId?: string;
  sessionId?: string;
  progress?: unknown;
  error?: { code?: string; message?: string };
  ok?: boolean;
}

export interface SaveDecisionRequest {
  sessionId: string;
  reviewId: string;
  reviewPointId: string;
  action: 'accept' | 'ignore' | 'use_fallback' | 'needs_legal' | 'edit_text' | 'reset';
  /** 与 W4 DecisionAction / contract-ipc 实际读取一致（edit_text 必填） */
  finalText?: string;
  needsLegal?: boolean;
  note?: string;
}

export interface ContractReviewWindowApi {
  contractConfigState?(): Promise<ContractConfigViewState>;
  contractConfigRefresh?(req?: { forceAcl?: boolean }): Promise<ContractConfigViewState>;
  contractConfigUpdateNow?(): Promise<ContractConfigViewState>;
  openPlatformContractSettings?(): Promise<{ ok: boolean; error?: string }>;
  contractPreflight?(req: {
    sessionId: string;
    documentPath: string;
    draftInput?: ContractPreflightDraftInput;
  }): Promise<PreflightUiResult>;
  contractStartReview?(req: ContractStartReviewRequest): Promise<ContractStartReviewResult | unknown>;
  contractCancelReview?(req: { sessionId?: string; reviewId: string } | string): Promise<unknown>;
  contractGetReview?(req: { sessionId?: string; reviewId: string } | string, sessionId?: string): Promise<unknown>;
  contractListReviews?(req?: { sessionId?: string; scope?: string }): Promise<unknown>;
  contractSaveDecision?(req: SaveDecisionRequest): Promise<unknown>;
  contractExport?(req: ContractExportRequest): Promise<ContractExportResult>;
  parseDocumentPreview?(path: string, sessionId?: string | null, includeStructure?: boolean): Promise<unknown>;
  readDocumentBytes?(path: string, sessionId?: string | null): Promise<unknown>;
  openWorkspace?(path: string): Promise<unknown>;
  openPath?(path: string): Promise<unknown>;
  getPathForFile?(file: unknown): string;
  getLocalSubject?(): Promise<{ userId?: string; roles?: string[] }>;
  platformStatus?(): Promise<Record<string, unknown> & { roles?: string[] }>;
  listChatSessions?(profileId?: string, opts?: Record<string, unknown>): Promise<unknown>;
  getChatSession?(sessionId: string): Promise<unknown>;
  setChatTitle?(sessionId: string, title: string, source?: string): Promise<unknown>;
  on?(event: string, cb: (payload: unknown) => void): () => void;
  [key: string]: unknown;
}

export function reviewWindowApi(): ContractReviewWindowApi {
  return (((globalThis as any).window as any)?.sparkii ?? {}) as ContractReviewWindowApi;
}

export function hasModernContractApi(api: ContractReviewWindowApi = reviewWindowApi()): boolean {
  return typeof api.contractConfigState === 'function'
    || typeof api.contractPreflight === 'function'
    || typeof api.contractStartReview === 'function'
    || typeof api.contractListReviews === 'function'
    || typeof api.contractGetReview === 'function'
    || typeof api.contractExport === 'function';
}

export function builtinConfigState(over: Partial<ContractConfigViewState> = {}): ContractConfigViewState {
  return {
    phase: 'unconfigured',
    source: 'builtin',
    userKey: 'local',
    knowledge: {
      datasetIds: [],
      datasets: [],
      missingDatasetCount: 0,
      datasetIdsEmptySemantics: 'none',
      topK: 0,
      similarityThreshold: 0,
    },
    lawLibrary: {
      configuredId: null,
      configuredVersion: null,
      configuredChecksum: null,
      snapshotId: null,
      snapshotVersion: null,
      snapshotChecksum: null,
      snapshotSource: 'none',
      versionAligned: true,
      snapshotValid: false,
    },
    configSummary: {
      source: 'builtin',
      configVersion: null,
      checklistLabel: '通用内置清单',
      company: {},
      role: { defaultOurRole: 'party_b' },
      businessLines: [],
      template: null,
    },
    ...over,
  };
}

export function normalizeConfigState(raw: unknown): ContractConfigViewState {
  const base = builtinConfigState();
  const rec = asRecord(raw);
  if (!rec) return base;
  const summary = asRecord(rec.configSummary);
  const knowledge = asRecord(rec.knowledge);
  const law = asRecord(rec.lawLibrary);
  return {
    ...base,
    ...(rec as any),
    phase: (rec.phase as ContractConfigViewState['phase']) ?? base.phase,
    source: (rec.source as ContractConfigViewState['source']) ?? base.source,
    userKey: typeof rec.userKey === 'string' ? rec.userKey : base.userKey,
    knowledge: {
      ...base.knowledge,
      ...(knowledge ?? {}),
      datasets: Array.isArray(knowledge?.datasets) ? knowledge.datasets : [],
      datasetIds: Array.isArray(knowledge?.datasetIds) ? knowledge.datasetIds : [],
      missingDatasetCount: typeof knowledge?.missingDatasetCount === 'number' ? knowledge.missingDatasetCount : 0,
      datasetIdsEmptySemantics: 'none',
    },
    lawLibrary: {
      ...base.lawLibrary,
      ...(law ?? {}),
      snapshotSource: (law?.snapshotSource as ContractConfigViewState['lawLibrary']['snapshotSource']) ?? 'none',
    },
    configSummary: {
      ...base.configSummary,
      ...(summary ?? {}),
      source: (summary?.source as 'enterprise' | 'builtin') ?? (rec.source === 'enterprise' || rec.source === 'cache' ? 'enterprise' : 'builtin'),
      configVersion: typeof summary?.configVersion === 'number' ? summary.configVersion : (rec.active && typeof (rec.active as any).configVersion === 'number' ? (rec.active as any).configVersion : null),
      checklistLabel: typeof summary?.checklistLabel === 'string' && summary.checklistLabel ? summary.checklistLabel : '通用内置清单',
      company: { ...(asRecord(summary?.company) ?? {}) },
      role: { defaultOurRole: 'party_b', ...(asRecord(summary?.role) ?? {}) } as any,
      businessLines: Array.isArray(summary?.businessLines) ? summary.businessLines : [],
      template: summary && 'template' in summary ? (summary.template as any) ?? null : null,
    },
  };
}

export interface ReviewListItem {
  reviewId: string;
  sessionId?: string;
  fileName: string;
  status: string;
  configVersion: number | null;
  configSource: 'enterprise' | 'builtin';
  checklistLabel: string;
  updatedAt?: string;
  createdAt?: string;
  documentPath?: string;
  summary?: {
    total?: number;
    mustFix?: number;
    negotiate?: number;
    lowConfirm?: number;
    needsLegal?: number;
  };
  progress?: ContractProgress | null;
  legacy?: boolean;
  userKey?: string;
  ownerKey?: string;
  raw?: Record<string, unknown>;
}

export interface LoadedReview {
  reviewId: string;
  meta: Record<string, any> | null;
  result: ReviewResultPackage | null;
  progress: ContractProgress | null;
  decisions: Record<string, ReviewDecision>;
  documentPath?: string;
  fileName?: string;
  status?: string;
  error?: string;
  /** W4 runtime-types：completed/partial/running/failed/cancelled/missing/invalid */
  resultState?: string;
  resultError?: string;
  summary?: ReviewResultPackage['summary'] | null;
}

function asRecord(value: unknown): Record<string, any> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : null;
}

function pickString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
}

function defaultProgressFrom(raw: Record<string, any>, reviewId: string, sessionId?: string): ContractProgress | null {
  if (!raw || typeof raw !== 'object') return null;
  if (!raw.status && !raw.phase && !Array.isArray(raw.stages)) return null;
  return {
    reviewId: pickString(raw.reviewId, reviewId) ?? reviewId,
    sessionId: pickString(raw.sessionId, sessionId) ?? sessionId ?? '',
    runId: pickString(raw.runId) ?? '',
    status: (raw.status === 'completed' || raw.status === 'partial' || raw.status === 'failed' || raw.status === 'cancelled')
      ? raw.status
      : 'running',
    phase: raw.phase ?? 'parse',
    stages: Array.isArray(raw.stages) ? raw.stages : [],
    groups: Array.isArray(raw.groups) ? raw.groups : [],
    startedAt: pickString(raw.startedAt) ?? '',
    updatedAt: pickString(raw.updatedAt) ?? '',
    ...(raw.error && typeof raw.error === 'object'
      ? { error: { code: String(raw.error.code ?? ''), message: String(raw.error.message ?? '') } }
      : {}),
  };
}

function normalizeDecision(raw: any, reviewPointId?: string): ReviewDecision | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const id = pickString(rec.reviewPointId, reviewPointId);
  if (!id) return null;
  const status = rec.status === 'accepted' || rec.status === 'ignored' ? rec.status : 'pending';
  const tier: NegotiationTier = rec.chosenTier === 'must_hold' || rec.chosenTier === 'priority'
    || rec.chosenTier === 'concede' || rec.chosenTier === 'legal_confirm'
    ? rec.chosenTier
    : 'priority';
  return {
    reviewPointId: id,
    status,
    chosenTier: tier,
    finalText: typeof rec.finalText === 'string' ? rec.finalText : '',
    edited: rec.edited === true,
    needsLegal: rec.needsLegal === true,
    ...(typeof rec.note === 'string' ? { note: rec.note } : {}),
    updatedAt: pickString(rec.updatedAt) ?? new Date(0).toISOString(),
  };
}

function normalizeDecisionMap(raw: unknown): Record<string, ReviewDecision> {
  const out: Record<string, ReviewDecision> = {};
  if (!raw) return out;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const d = normalizeDecision(item);
      if (d) out[d.reviewPointId] = d;
    }
    return out;
  }
  const rec = asRecord(raw);
  if (!rec) return out;
  const inner = asRecord(rec.decisions);
  const source = inner ?? rec;
  for (const [key, value] of Object.entries(source)) {
    if (key === 'schemaVersion' || key === 'reviewId' || key === 'updatedAt' || key === 'digest') continue;
    const d = normalizeDecision(value, key);
    if (d) out[d.reviewPointId] = d;
  }
  return out;
}

export function normalizeLoadedReview(raw: unknown, fallbackReviewId = ''): LoadedReview {
  const root = asRecord(raw) ?? {};
  const nested = asRecord(root.review);
  const container = nested ?? root;
  const resultCandidate = asRecord(root.result) ?? asRecord(container.result)
    ?? (Array.isArray(container.items) ? container : null)
    ?? (Array.isArray(root.items) ? root : null);
  const meta = asRecord(root.meta) ?? asRecord(container.meta);
  const progressRaw = root.progress ?? container.progress
    ?? (root.stages || root.phase ? root : null);
  const reviewId = pickString(root.reviewId, container.reviewId, meta?.reviewId, fallbackReviewId) ?? fallbackReviewId;
  const progress = progressRaw ? defaultProgressFrom(asRecord(progressRaw) ?? {}, reviewId, pickString(root.sessionId, container.sessionId, meta?.sessionId)) : null;
  const decisions = normalizeDecisionMap(root.decisions ?? container.decisions ?? root.decisionsFile);
  const documentPath = pickString(
    meta?.document?.path,
    meta?.documentPath,
    root.documentPath,
    container.documentPath,
    resultCandidate?.documentPath,
  );
  const fileName = pickString(
    meta?.document?.fileName,
    resultCandidate?.document?.fileName,
    root.fileName,
    container.fileName,
  );
  const resultState = pickString(root.resultState, root.result_state);
  const resultError = pickString(root.resultError, root.result_error);
  const errorMessage = pickString(asRecord(root.error)?.message, asRecord(container.error)?.message);
  const summary = asRecord(root.summary) ?? resultCandidate?.summary ?? null;
  return {
    reviewId,
    meta,
    result: resultCandidate ? (resultCandidate as unknown as ReviewResultPackage) : null,
    progress,
    decisions,
    ...(documentPath ? { documentPath } : {}),
    ...(fileName ? { fileName } : {}),
    status: pickString(root.status, container.status, progress?.status, meta?.status, resultCandidate?.status),
    ...(resultState ? { resultState } : {}),
    ...(resultError ? { resultError } : {}),
    ...(errorMessage ? { error: errorMessage } : {}),
    ...(summary ? { summary: summary as ReviewResultPackage['summary'] } : {}),
  };
}

export function normalizeReviewListResult(
  raw: unknown,
  currentUserKey?: string,
  sessionId?: string,
): ReviewListItem[] {
  const list = Array.isArray(raw)
    ? raw
    : (Array.isArray(asRecord(raw)?.reviews)
      ? asRecord(raw)!.reviews
      : Array.isArray(asRecord(raw)?.items)
        ? asRecord(raw)!.items
        : Array.isArray(asRecord(raw)?.list)
          ? asRecord(raw)!.list
          : []);
  const out: ReviewListItem[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    const rec = asRecord(entry);
    if (!rec) continue;
    const meta = asRecord(rec.meta);
    const result = asRecord(rec.result);
    const progress = rec.progress ? defaultProgressFrom(asRecord(rec.progress) ?? {}, pickString(rec.reviewId, rec.id) ?? '', sessionId) : null;
    const legacy = rec.legacy === true || rec.mode === 'legacy' || rec.kind === 'legacy';
    const reviewId = pickString(rec.reviewId, rec.id, rec.review_id, meta?.reviewId);
    const legacySessionId = pickString(rec.sessionId, rec.session_id, meta?.sessionId);
    const key = reviewId ?? (legacy && legacySessionId ? `legacy:${legacySessionId}` : undefined);
    if (!key || seen.has(key)) continue;
    const ownerKey = pickString(rec.userKey, rec.user_key, rec.ownerKey, rec.owner_key, meta?.userKey, meta?.user_key);
    if (currentUserKey && ownerKey && ownerKey !== currentUserKey) continue;
    const fileName = pickString(
      rec.fileName,
      rec.file_name,
      rec.documentName,
      meta?.document?.fileName,
      result?.document?.fileName,
      rec.title,
      legacySessionId ? '旧版本地会话' : undefined,
    ) ?? '未命名合同';
    const status = pickString(rec.status, progress?.status, meta?.status, result?.status, legacy ? 'completed' : undefined) ?? 'completed';
    const summaryRaw = asRecord(rec.summary) ?? asRecord(result?.summary);
    // W4 ContractListReviewsResult 把计数平铺在 item 上（total/mustFix/negotiate/lowConfirm/needsLegal，
    // 无嵌套 summary）；同时兼容嵌套形状。
    const flatSummary = {
      total: typeof rec.total === 'number' ? rec.total : undefined,
      mustFix: typeof rec.mustFix === 'number' ? rec.mustFix : undefined,
      negotiate: typeof rec.negotiate === 'number' ? rec.negotiate : undefined,
      lowConfirm: typeof rec.lowConfirm === 'number' ? rec.lowConfirm : undefined,
      needsLegal: typeof rec.needsLegal === 'number' ? rec.needsLegal : undefined,
    };
    const item: ReviewListItem = {
      reviewId: key,
      fileName,
      status,
      configVersion: typeof rec.configVersion === 'number'
        ? rec.configVersion
        : (typeof rec.config_version === 'number' ? rec.config_version : (typeof meta?.configVersion === 'number' ? meta.configVersion : null)),
      configSource: (rec.configSource ?? rec.config_source ?? meta?.configSource) === 'enterprise' ? 'enterprise' : 'builtin',
      checklistLabel: pickString(rec.checklistLabel, rec.checklist_label, meta?.checklistLabel, result?.input?.checklistLabel, rec.configSource === 'enterprise' ? undefined : '通用内置清单') ?? '通用内置清单',
      ...(pickString(rec.updatedAt, rec.updated_at, meta?.updatedAt) ? { updatedAt: pickString(rec.updatedAt, rec.updated_at, meta?.updatedAt) } : {}),
      ...(pickString(rec.createdAt, rec.created_at, meta?.createdAt) ? { createdAt: pickString(rec.createdAt, rec.created_at, meta?.createdAt) } : {}),
      ...(pickString(rec.documentPath, rec.document_path, meta?.document?.path) ? { documentPath: pickString(rec.documentPath, rec.document_path, meta?.document?.path) } : {}),
      summary: summaryRaw || Object.values(flatSummary).some((v) => typeof v === 'number') ? {
        total: typeof summaryRaw?.total === 'number' ? summaryRaw.total : flatSummary.total,
        mustFix: typeof summaryRaw?.mustFix === 'number' ? summaryRaw.mustFix : flatSummary.mustFix,
        negotiate: typeof summaryRaw?.negotiate === 'number' ? summaryRaw.negotiate : flatSummary.negotiate,
        lowConfirm: typeof summaryRaw?.lowConfirm === 'number' ? summaryRaw.lowConfirm : flatSummary.lowConfirm,
        needsLegal: typeof summaryRaw?.needsLegal === 'number' ? summaryRaw.needsLegal : flatSummary.needsLegal,
      } : undefined,
      progress,
      ...(legacy ? { legacy: true } : {}),
      ...(ownerKey ? { userKey: ownerKey, ownerKey } : {}),
      ...(legacySessionId ? { sessionId: legacySessionId } : {}),
      raw: rec,
    };
    seen.add(key);
    out.push(item);
  }
  return out;
}

export function normalizeStartReviewResult(raw: unknown): ContractStartReviewResult {
  const rec = asRecord(raw) ?? {};
  const nested = asRecord(rec.review);
  const reviewId = pickString(rec.reviewId, rec.review_id, nested?.reviewId, asRecord(rec.meta)?.reviewId);
  const sessionId = pickString(rec.sessionId, rec.session_id, nested?.sessionId, asRecord(rec.meta)?.sessionId);
  const errorRec = asRecord(rec.error);
  return {
    ...(reviewId ? { reviewId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(rec.progress ? { progress: rec.progress } : {}),
    ...(rec.ok === false ? { ok: false } : { ok: true }),
    ...(errorRec ? { error: { code: pickString(errorRec.code), message: pickString(errorRec.message) } } : {}),
  };
}

export function normalizeDecisionSaveResult(raw: unknown, reviewPointId: string): ReviewDecision | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  if (rec.decision) return normalizeDecision(rec.decision, reviewPointId);
  if (rec.reviewPointId || rec.status) return normalizeDecision(rec, reviewPointId);
  if (rec.decisions) return normalizeDecisionMap(rec)[reviewPointId] ?? null;
  return null;
}

export function emptyReviewFromList(item: ReviewListItem): LoadedReview {
  return {
    reviewId: item.reviewId,
    meta: { reviewId: item.reviewId, document: { fileName: item.fileName, ...(item.documentPath ? { path: item.documentPath } : {}) }, configSource: item.configSource, configVersion: item.configVersion },
    result: null,
    progress: item.progress ?? null,
    decisions: {},
    ...(item.documentPath ? { documentPath: item.documentPath } : {}),
    fileName: item.fileName,
    status: item.status,
  };
}

export function findingTitle(item: ReviewItem): string {
  const ruleEvidence = item.evidence?.find((e) => e.kind === 'rule') as { kind: 'rule'; title?: string } | undefined;
  if (ruleEvidence?.title && ruleEvidence.title.trim()) return ruleEvidence.title.trim();
  const firstLine = (item.rationale ?? '').split(/[\n。]/).map((s) => s.trim()).find(Boolean);
  if (firstLine) return firstLine.length > 48 ? `${firstLine.slice(0, 48)}…` : firstLine;
  return item.ruleId ? `${item.ruleId} 审查发现` : item.reviewPointId;
}

export function templateCheckText(check: TemplateCheckSummary | null | undefined): string {
  if (!check) return '未配置模板';
  if (check.status === 'unavailable' || check.templateAccess === 'forbidden' || check.templateAccess === 'missing') {
    return check.templateAccess === 'missing' || check.reason === 'template_missing'
      ? '模板不可用（模板缺失）'
      : '模板不可用（无权访问）';
  }
  if (check.reason === 'comparison_disabled' || check.comparisonEnabled === false) return '模板检查未启用';
  if (check.reason === 'no_template' || check.templateAccess === 'none') return '未配置模板（模板检查已跳过）';
  if (check.reason === 'template_invalid') return '模板配置异常（模板检查已跳过）';
  if (check.reason === 'clauses_invalid') return '模板条款异常（模板检查已跳过）';
  if (check.reason === 'rule_missing') return '模板检查规则缺失（已跳过）';
  return '模板检查已执行';
}
