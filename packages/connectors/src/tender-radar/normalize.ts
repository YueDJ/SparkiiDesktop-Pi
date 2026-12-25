/**
 * Wire → type decoding for the Tender Radar connector.
 *
 * `client.ts` used to hand the transport payload straight back as a type: fine while the
 * server matched it, wrong the moment a field changes shape (budget as a number,
 * `change_fields` as a map, analysis statuses inside `detail`). Everything here is
 * total: an unknown payload returns an empty-ish value instead of throwing, because an
 * older server must not crash the page.
 */
import type {
  AccountListItem, AccountList, AccountMatch, AccountObject, Annotation, AnnotationImportItem, AnnotationImportResult, AnnotationImportSkipped, AnnotationList, AnnotationSource,
  AnnotationTenderRevision, Contact, ContactList, CurrentUser, DocumentPage, Money, NewsDetailItem, NewsItem, NewsPage, OpportunityArchiveReason, OpportunityDetail, OpportunityList, OpportunityListItem, OpportunityWriteResult, RadarCapabilities,
  ScoreUnavailable, ScoreUnavailableCode, SimilarBasis, SimilarBasisKey, SimilarCase, SimilarCasesResult, Stage, Tender,
  TenderAward, TenderDelta, TenderDeltaRemoved, TenderDetail, TenderDocument, TenderFacts, TenderRemovedReason,
  TenderAttachmentParseFailureReason, TenderTimelineItem, TenderVersion, TimelineKind, Usage,
} from './types.js';
import { isStage, normalizeCapabilities, normalizeStageList } from './types.js';

const REMOVED_REASONS: ReadonlySet<string> = new Set<TenderRemovedReason>([
  'deleted', 'excluded', 'archived', 'unarchived', 'band_reject', 'unknown',
]);

/** Values that describe a machine state, not an event. 服务端把状态词塞进 detail 时不当人话。 */
const STATUS_WORDS: ReadonlySet<string> = new Set([
  'succeeded', 'queued', 'running', 'failed', 'cancelled',
]);

function looksLikeJson(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.startsWith('{') || trimmed.startsWith('[');
}

/** `detail` 上解码出来的三件事：平台句子（可为 `[]`）/ 字段名 / 作业状态。 */
type DecodedDetail = Pick<TenderTimelineItem, 'changes' | 'changedFields' | 'status' | 'detail'>;

/**
 * `detail` 是 JSON 时的语义：
 * - 数组（真机的 `"[]"`，以及 `["预算 300万→260万"]`）→ 平台比对结果；空数组是「没有差异」；
 * - 对象（真机的 `{"deadline":true,…}`）→ 只有哪些字段动过，值不搬（不编 before/after）。
 * 解析不了就当没有 detail：宁可少一句解释，也不把原始 JSON 印给人看。
 */
function decodeJsonDetail(value: unknown): DecodedDetail {
  let parsed: unknown;
  try {
    parsed = typeof value === 'string' ? JSON.parse(value) : value;
  } catch {
    return {};
  }
  if (Array.isArray(parsed)) {
    const sentences = changeSentences(parsed);
    return sentences === undefined ? {} : { changes: sentences };
  }
  const source = record(parsed);
  const values = Object.values(source);
  // 只有「字段 → 布尔」这种形状才是平台的字段 map；`{stage,progress}` 这种作业状态对象
  // 不是变更清单，把它的键当字段名报给用户就是编。
  if (!values.length) return { changes: [] };
  if (!values.every((value) => typeof value === 'boolean')) return {};
  const fields = changedFieldNames(source);
  return fields.length ? { changedFields: fields } : { changes: [] };
}

/** 标题里的版本号（`版本 v1`）。平台没在标题里写版本就不猜。 */
function titleVersion(title: string): number | undefined {
  const match = /\bv(\d+)\b/i.exec(title);
  if (!match) return undefined;
  const version = Number(match[1]);
  return Number.isFinite(version) ? version : undefined;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function text(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/** Non-negative safe integer or undefined; never fabricate 0 from a missing/malformed field. */
function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

const PARSE_FAILURE_REASONS: ReadonlySet<string> = new Set<TenderAttachmentParseFailureReason>([
  'timeout', 'unsupported', 'download_failed', 'corrupt', 'no_text_layer',
]);

/**
 * Attachments stay tolerant: keep the row shape the server sent, but only forward the
 * contract's closed-set `parseFailureReason` and a valid non-negative integer `pageCount`.
 * Unknown/blank reasons are dropped (treated like legacy unknown data, never guessed from
 * `error`), `pageCount: 0` is a real value and must not be folded into "missing".
 */
function normalizeAttachment(raw: unknown): unknown {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const source = record(raw);
  const output: Record<string, unknown> = { ...source };
  const reason = source.parseFailureReason;
  if (typeof reason === 'string' && PARSE_FAILURE_REASONS.has(reason)) output.parseFailureReason = reason;
  else delete output.parseFailureReason;
  const pageCount = nonNegativeInt(source.pageCount);
  if (pageCount !== undefined) output.pageCount = pageCount;
  else delete output.pageCount;
  return output;
}

function money(value: unknown): Money | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return { amount: value, currency: 'CNY' };
  const source = record(value);
  if (typeof source.amount === 'number' && Number.isFinite(source.amount)) {
    return { amount: source.amount, currency: 'CNY' };
  }
  return undefined;
}

function textList(value: unknown): string[] | undefined {
  const items = list(value).map(text).filter((entry): entry is string => entry !== undefined);
  return items.length ? items : undefined;
}

/**
 * Pair `winnerNames` with `winnerMoneys` by index. A name without a money keeps the award
 * (money is optional); a money without a name is dropped — a blank winner name is worse
 * than a missing one.
 */
function awards(source: Record<string, unknown>): TenderAward[] | undefined {
  // 已经解码过的 awards 数组（演示 fixture / 新版服务端）优先；否则按序号配名字与金额。
  if (Array.isArray(source.awards)) {
    const decoded = source.awards.flatMap((entry) => {
      const award = record(entry);
      const winnerName = text(award.winnerName) ?? text(award.name);
      if (!winnerName) return [];
      const value = money(award.money);
      const awardedAt = text(award.awardedAt);
      return [{ winnerName, ...(value ? { money: value } : {}), ...(awardedAt ? { awardedAt } : {}) }];
    });
    return decoded.length ? decoded : undefined;
  }
  const names = list(source.winnerNames);
  const moneys = list(source.winnerMoneys);
  const awardsOut: TenderAward[] = [];
  for (let index = 0; index < names.length; index += 1) {
    const winnerName = text(names[index]);
    if (!winnerName) continue;
    const value = money(moneys[index]);
    awardsOut.push(value ? { winnerName, money: value } : { winnerName });
  }
  return awardsOut.length ? awardsOut : undefined;
}

const FACT_KEYS = ['bidNo', 'bidMethod', 'agencyName', 'signupDeadline', 'summary'] as const;

function factsFrom(source: Record<string, unknown>): TenderFacts | undefined {
  const facts: TenderFacts = {};
  for (const key of FACT_KEYS) {
    const value = text(source[key]);
    if (value !== undefined) facts[key] = value;
  }
  const categoryNames = textList(source.categoryNames);
  if (categoryNames) facts.categoryNames = categoryNames;
  const brandNames = textList(source.brandNames);
  if (brandNames) facts.brandNames = brandNames;
  const awardsOut = awards(source);
  if (awardsOut) facts.awards = awardsOut;
  if (typeof source.hasBidFile === 'boolean') facts.hasBidFile = source.hasBidFile;
  return Object.keys(facts).length ? facts : undefined;
}

/** 老 wire 的 map 形状只告诉我们哪些字段动过；值不再往界面搬，避免自己编 before/after。 */
function changedFieldNames(value: unknown): string[] {
  const fields: string[] = [];
  for (const [field, raw] of Object.entries(record(value))) {
    // `false` marks an unchanged field in the map shape; skip it.
    if (raw === false || raw === null || raw === undefined) continue;
    fields.push(field);
  }
  return fields;
}

/**
 * 平台写好的中文变更句子。`undefined` 表示老服务端根本没发这个键；
 * 空数组是平台比对后确认“无差异”，必须保留成 `[]` 而不是折成缺失。
 */
function changeSentences(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((entry) => {
    if (typeof entry !== 'string') return [];
    const sentence = entry.trim();
    return sentence ? [sentence] : [];
  });
}

const SCORE_UNAVAILABLE_CODES: ReadonlySet<string> = new Set<ScoreUnavailableCode>([
  'not_queued', 'pending', 'budget', 'model_unbound', 'rubric_invalid',
  'model_output', 'provider', 'timeout', 'failed',
]);

/** 未评分是状态不是事实字段：只在没有 score 时才解码保留。 */
function decodeScoreUnavailable(raw: unknown): ScoreUnavailable | undefined {
  const source = record(raw);
  const code = text(source.code);
  if (!code || !SCORE_UNAVAILABLE_CODES.has(code)) return undefined;
  if (typeof source.reason !== 'string' || typeof source.retryable !== 'boolean') return undefined;
  return { code: code as ScoreUnavailableCode, reason: source.reason.trim(), retryable: source.retryable };
}

export function normalizeVersion(raw: unknown): TenderVersion {
  const source = record(raw);
  const numeric = typeof source.version === 'number' ? source.version : Number(source.version);
  const version = Number.isFinite(numeric) ? numeric : 0;
  const publishedAt = text(source.publishedAt) ?? text(source.published_at) ?? '';
  // 服务端现在叫 change_fields；老 wire 名字一起兜住，避免解码层再丢一次。
  const changed = source.change_fields ?? source.changed_fields ?? source.changedFields;
  const changedFields = Array.isArray(changed) ? textList(changed) ?? [] : changedFieldNames(changed);
  // 人话差异是独立字段：缺失 / 空数组 / 有内容 是三种事实。
  const changes = changeSentences(source.changes);
  return { version, publishedAt, changedFields, ...(changes === undefined ? {} : { changes }) };
}

const WIRE_ONLY_KEYS = [
  'bidNo', 'bidMethod', 'agencyName', 'signupDeadline', 'categoryNames', 'brandNames',
  'winnerNames', 'winnerMoneys', 'hasBidFile',
] as const;

export function normalizeTender(raw: unknown): TenderDetail {
  return normalizeTenderShape(raw, true);
}

export function normalizeTenderShape(raw: unknown, detail: boolean): TenderDetail {
  const source = record(raw);
  const tender: Record<string, unknown> = { ...source };
  // 顶层这些键只该活在 facts 里；留着会让渲染层又看见两份真源。
  for (const key of WIRE_ONLY_KEYS) delete tender[key];
  // P1 撤回的列表批注计数：服务端不返回，客户端不保留/不编造。
  delete tender.annotationCount;
  // P1 additive lifecycle fields: parse explicitly; missing stays absent, explicit null stays null.
  const revision = nonNegativeInt(source.revision);
  if (revision !== undefined) tender.revision = revision; else delete tender.revision;
  const contentVersion = nonNegativeInt(source.contentVersion);
  if (contentVersion !== undefined) tender.contentVersion = contentVersion; else delete tender.contentVersion;
  const attachmentsVersion = nonNegativeInt(source.attachmentsVersion);
  if (attachmentsVersion !== undefined) tender.attachmentsVersion = attachmentsVersion; else delete tender.attachmentsVersion;
  if (source.archiveState === 'active' || source.archiveState === 'archived') tender.archiveState = source.archiveState;
  else delete tender.archiveState;
  if (source.archivedAt === null || typeof source.archivedAt === 'string') tender.archivedAt = source.archivedAt;
  else delete tender.archivedAt;
  if (source.archiveReason === null) tender.archiveReason = null;
  else if (source.archiveReason === 'deadline_passed' || source.archiveReason === 'manual') tender.archiveReason = source.archiveReason;
  else delete tender.archiveReason;
  if (detail && typeof source.archiveOverride === 'boolean') tender.archiveOverride = source.archiveOverride;
  else delete tender.archiveOverride;
  // P2 tender additive: list/delta/detail parse opportunityId/stage/paused; detail-only fields are stripped elsewhere.
  if (source.opportunityId === null) tender.opportunityId = null;
  else {
    const opportunityId = text(source.opportunityId);
    if (opportunityId !== undefined) tender.opportunityId = opportunityId; else delete tender.opportunityId;
  }
  if (isStage(source.stage)) tender.stage = source.stage; else delete tender.stage;
  if (typeof source.paused === 'boolean') tender.paused = source.paused; else delete tender.paused;
  if (detail) {
    if (Array.isArray(source.allowedNextStages)) {
      const stages: Stage[] = [];
      for (const entry of source.allowedNextStages) if (isStage(entry) && !stages.includes(entry)) stages.push(entry);
      tender.allowedNextStages = stages;
    } else delete tender.allowedNextStages;
    if (Array.isArray(source.adminRollbackStages)) {
      const stages: Stage[] = [];
      for (const entry of source.adminRollbackStages) if (isStage(entry) && !stages.includes(entry)) stages.push(entry);
      tender.adminRollbackStages = stages;
    } else delete tender.adminRollbackStages;
    if (source.accountId === null) tender.accountId = null;
    else {
      const accountId = text(source.accountId);
      if (accountId !== undefined) tender.accountId = accountId; else delete tender.accountId;
    }
    const accountMatch: AccountMatch | null | undefined = source.accountMatch === null
      ? null
      : source.accountMatch === 'exact_credit' || source.accountMatch === 'exact_name' || source.accountMatch === 'created'
        ? source.accountMatch : undefined;
    if (accountMatch !== undefined) tender.accountMatch = accountMatch; else delete tender.accountMatch;
    if (typeof source.creditCodeMissing === 'boolean') tender.creditCodeMissing = source.creditCodeMissing;
    else delete tender.creditCodeMissing;
  } else {
    for (const key of ['allowedNextStages', 'adminRollbackStages', 'accountId', 'accountMatch', 'creditCodeMissing']) {
      delete tender[key];
    }
  }
  // Deadline empty value stays omitted (legacy wire omits null; normalize null/blank away too).
  if (source.deadline === null || source.deadline === undefined) delete tender.deadline;
  else if (typeof source.deadline === 'string' && !source.deadline.trim()) delete tender.deadline;
  const budget = money(source.budget);
  if (budget) tender.budget = budget; else delete tender.budget;
  // 顶层 wire 字段（真实服务端）与已解码的 facts（演示 fixture）都收进同一份 facts。
  // 有 score 时 scoreUnavailable 只是过时的状态：绝不两条都往渲染层发。
  if (Object.keys(record(source.score)).length) {
    delete tender.scoreUnavailable;
  } else {
    const unavailable = decodeScoreUnavailable(source.scoreUnavailable);
    if (unavailable) tender.scoreUnavailable = unavailable; else delete tender.scoreUnavailable;
  }
  const facts = { ...(factsFrom(record(source.facts)) ?? {}), ...(factsFrom(source) ?? {}) };
  if (Object.keys(facts).length) tender.facts = facts; else delete tender.facts;
  if (Array.isArray(source.versions)) tender.versions = source.versions.map(normalizeVersion);
  if (Array.isArray(source.attachments)) tender.attachments = source.attachments.map(normalizeAttachment);
  return tender as unknown as TenderDetail;
}

/** A detail payload is a list today; tolerate a `{items: []}` envelope too. */
export function normalizeTenderList(raw: unknown): Tender[] {
  const items = Array.isArray(raw) ? raw : list(record(raw).items);
  return items.map((item) => normalizeTenderShape(item, false) as unknown as Tender);
}

/**
 * 时间线条目的唯一入口。识别不了的 kind / 缺标题才丢；`detail` 的四种形状
 * （人话 / 状态词 / JSON 数组 / JSON map）都要解码成字段，不能整条吞掉：
 * 真机 84 条 `detail:"[]"` 被整条丢弃，于是“公告发布过”这件事在界面上不存在。
 */
export function normalizeTimelineItem(raw: unknown): TenderTimelineItem | null {
  const source = record(raw);
  const kind = text(source.kind);
  // Any valid kind is never dropped; missing/blank/non-string kind cannot be rendered.
  if (!kind) return null;
  const rawPayload = record(source.payload);
  const hasPayload = source.payload !== null && typeof source.payload === 'object' && !Array.isArray(source.payload);
  const payload = hasPayload ? sanitizeTimelinePayload(kind, rawPayload) : rawPayload;
  const rawTitle = text(source.title);
  const P1_KINDS = new Set<TimelineKind>([
    'published', 'correction', 'claimed', 'released', 'analysis', 'status', 'news',
    'annotation', 'feedback', 'export', 'attachment', 'archived', 'restored', 'shared',
  ]);
  let title: string;
  if (kind === 'stage_changed') title = rawTitle ?? (payload.rollback === true ? '阶段回退' : '阶段变更');
  else if (kind === 'opportunity_archived') title = rawTitle ?? '商机归档';
  else if (kind === 'opportunity_unarchived') title = rawTitle ?? '商机恢复';
  else if (kind === 'account_linked') title = rawTitle ?? '关联客户';
  else if (P1_KINDS.has(kind)) title = rawTitle ?? '其他动态';
  // Unknown kinds always degrade to the neutral label and drop the raw title (B14).
  else title = '其他动态';
  const rawDetail = source.detail;
  let decoded: DecodedDetail = {};
  if (typeof rawDetail === 'string') {
    const trimmed = rawDetail.trim();
    if (looksLikeJson(trimmed)) decoded = decodeJsonDetail(trimmed);
    else if (trimmed && STATUS_WORDS.has(trimmed.toLowerCase())) decoded = { status: trimmed.toLowerCase() as TenderTimelineItem['status'] };
    else if (trimmed) decoded = { detail: trimmed };
  } else if (rawDetail !== undefined && rawDetail !== null) {
    // 数组 / 对象形状的 detail：两种都是结构化事实，不是“渲染不出人话”。
    decoded = decodeJsonDetail(rawDetail);
  }
  // 事件自己带 `changes`（真机 correction / published 都有）时以它为准：那是平台的句子原文。
  const eventChanges = Array.isArray(source.changes) ? changeSentences(source.changes) : undefined;
  const changes = eventChanges ?? decoded.changes;
  const version = typeof source.version === 'number' && Number.isFinite(source.version)
    ? source.version
    : titleVersion(title);
  // Keep the exact event id string (old namespaces `version-/claim-/job-/followup-`
  // and new hyphenated namespaces are stable keys; never parse or rewrite them).
  const rawId = typeof source.id === 'string' && source.id.trim() ? source.id : undefined;
  return {
    id: rawId ?? `${kind}-${text(source.occurredAt) ?? ''}-${title}`,
    kind: kind as TimelineKind,
    occurredAt: text(source.occurredAt) ?? '',
    title,
    ...(decoded.detail ? { detail: decoded.detail } : {}),
    ...(text(source.actor) ? { actor: text(source.actor) } : {}),
    // 名字缺失就让它缺失：空串不是“平台说这个人没名字”。
    ...(text(source.actorName) ? { actorName: text(source.actorName) } : {}),
    ...(changes === undefined ? {} : { changes }),
    ...(decoded.changedFields?.length ? { changedFields: decoded.changedFields } : {}),
    ...(decoded.status ? { status: decoded.status } : {}),
    ...(version === undefined ? {} : { version }),
    ...(typeof source.edited === 'boolean' ? { edited: source.edited } : {}),
    ...(hasPayload ? { payload } : {}),
    ...(source.visibility === 'team' ? { visibility: 'team' as const } : {}),
  };
}

export function normalizeTimeline(raw: unknown): TenderTimelineItem[] {
  const items = Array.isArray(raw) ? raw : list(record(raw).items);
  const seen = new Set<string>();
  const output: TenderTimelineItem[] = [];
  for (const item of items.map(normalizeTimelineItem)) {
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    output.push(item);
  }
  return output;
}

/** P1 delta response parser. Does not reuse `normalizeTenderList` envelope-only shape. */
export function normalizeTenderDelta(raw: unknown): TenderDelta {
  const source = record(raw);
  const removed: TenderDeltaRemoved[] = list(source.removed).flatMap((entry) => {
    const row = record(entry);
    const id = text(row.id);
    if (!id) return [];
    const rawReason = text(row.reason);
    const reason = rawReason && REMOVED_REASONS.has(rawReason) ? rawReason as TenderRemovedReason : 'unknown';
    const numeric = typeof row.revision === 'number' ? row.revision : Number(row.revision);
    return [{ id, reason, revision: Number.isFinite(numeric) ? numeric : 0 }];
  });
  const nextCursor = typeof source.nextCursor === 'string' && source.nextCursor ? source.nextCursor : null;
  const syncToken = typeof source.syncToken === 'string' && source.syncToken ? source.syncToken : null;
  return {
    items: normalizeTenderList({ items: source.items }),
    removed,
    nextCursor,
    hasMore: source.hasMore === true,
    syncToken,
  };
}

/** Team annotation object (contract v1.1 §2.4). Soft-delete fields are not in /v1 responses. */
export function normalizeAnnotation(raw: unknown): Annotation | null {
  const source = record(raw);
  const id = text(source.id);
  const tenderId = text(source.tenderId);
  if (!id || !tenderId) return null;
  const createdAt = text(source.createdAt) ?? '';
  const updatedAt = text(source.updatedAt) ?? createdAt;
  const sourceKind: AnnotationSource = source.source === 'local' ? 'local' : 'platform';
  return {
    id,
    tenderId,
    authorId: text(source.authorId) ?? '',
    authorName: text(source.authorName) ?? '',
    body: typeof source.body === 'string' ? source.body : '',
    visibility: 'team',
    createdAt,
    updatedAt,
    editedAt: typeof source.editedAt === 'string' && source.editedAt.trim() ? source.editedAt : null,
    source: sourceKind,
    canEdit: source.canEdit === true,
  };
}

export function normalizeAnnotationList(raw: unknown): AnnotationList {
  const source = record(raw);
  const rawItems = Array.isArray(raw) ? raw : list(source.items);
  const items = rawItems
    .map(normalizeAnnotation)
    .filter((item): item is Annotation => item !== null);
  const page = record(source.page);
  const cursor = text(page.cursor);
  return {
    items,
    page: {
      hasMore: page.hasMore === true,
      ...(cursor ? { cursor } : {}),
      ...(typeof page.total === 'number' && Number.isFinite(page.total) ? { total: page.total } : {}),
    },
  };
}

/** Parse `/v1/annotations/import` response; top-level `revision` is only a hint. */
export function normalizeAnnotationImportResult(raw: unknown): AnnotationImportResult {
  const source = record(raw);
  const importedItems: AnnotationImportItem[] = list(source.importedItems).flatMap((entry) => {
    const row = record(entry);
    const sourceLocalId = text(row.sourceLocalId);
    const tenderId = text(row.tenderId);
    const id = text(row.id);
    return sourceLocalId && tenderId && id ? [{ sourceLocalId, tenderId, id }] : [];
  });
  const skipped: AnnotationImportSkipped[] = list(source.skipped).flatMap((entry) => {
    const row = record(entry);
    const sourceLocalId = text(row.sourceLocalId);
    const reason = text(row.reason);
    if (!sourceLocalId || !reason) return [];
    const tenderId = text(row.tenderId);
    const existingId = text(row.existingId);
    return [{
      sourceLocalId,
      reason: reason as AnnotationImportSkipped['reason'],
      ...(tenderId ? { tenderId } : {}),
      ...(existingId ? { existingId } : {}),
    }];
  });
  const revisionValue = (value: unknown): number | undefined => {
    if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
      const parsed = Number(value.trim());
      return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
    }
    return undefined;
  };
  const tenderRevisions: AnnotationTenderRevision[] = list(source.tenderRevisions).flatMap((entry) => {
    const row = record(entry);
    const tenderId = text(row.tenderId);
    const revision = revisionValue(row.revision);
    return tenderId && revision !== undefined ? [{ tenderId, revision }] : [];
  });
  const imported = typeof source.imported === 'number' && Number.isFinite(source.imported)
    ? source.imported
    : importedItems.length;
  const revision = revisionValue(source.revision) ?? 0;
  return { imported, importedItems, skipped, tenderRevisions, revision };
}

/** `/v1/me`: preserve old fields; do not invent capabilities when the field is absent. */
export function normalizeCurrentUser(raw: unknown): CurrentUser {
  const source = record(raw);
  const output: Record<string, unknown> = { ...source };
  const capabilities: RadarCapabilities | undefined = normalizeCapabilities(source.capabilities);
  if (capabilities) output.capabilities = capabilities; else delete output.capabilities;
  return output as unknown as CurrentUser;
}

/**
 * 客户端认识的 document / pages[] / contentGaps[] / source 键。多出来的键进 `unmapped`：
 * 「平台发了但客户端没认」与「决定不用」（见测试里的 CLIENT_IGNORES）是两件事，不能混。
 * 这张表只服务一件事：字段漂移时红在一个地方，而不是像 attachmentId 那样悄无声息少几个月。
 */
const DOCUMENT_KEYS = ['tenderId', 'pages', 'contentHash', 'status', 'contentGaps', 'source'] as const;
const DOCUMENT_PAGE_KEYS = ['page', 'text', 'source', 'attachmentId', 'pageCount', 'pagesWithoutText', 'paragraph', 'displayName', 'ord'] as const;
const CONTENT_GAP_KEYS = ['source', 'attachmentId', 'ord', 'paragraph'] as const;
const DOCUMENT_SOURCE_KEYS = ['kind', 'name', 'url', 'fetchedAt'] as const;

/**
 * 归一化结果：`unmapped` 是回包里客户端没有分支去认的键（`pages[2].heading` 这种带路径的）。
 * 它只在测试里断言，**不写日志**：上线后刷“不认识的键”是运维噪声，该看见它的是写代码的人。
 */
export interface NormalizedDocument {
  document: TenderDocument;
  unmapped: string[];
}

function collectUnmapped(target: string[], prefix: string, value: unknown, known: readonly string[]): void {
  for (const key of Object.keys(record(value))) {
    if (!(known as readonly string[]).includes(key)) target.push(prefix ? `${prefix}.${key}` : key);
  }
}

export function normalizeDocumentWithReport(raw: unknown): NormalizedDocument {
  const source = record(raw);
  const unmapped: string[] = [];
  collectUnmapped(unmapped, '', source, DOCUMENT_KEYS);
  const pages = list(source.pages).flatMap((entry, index) => {
    const page = record(entry);
    if (typeof page.text !== 'string') return [];
    collectUnmapped(unmapped, `pages[${index}]`, page, DOCUMENT_PAGE_KEYS);
    const pageSource: DocumentPage['source'] | undefined = page.source === 'announcement'
      || page.source === 'attachment' || page.source === 'attachment_text' ? page.source : undefined;
    // 数组顺序是公告唯一的顺序依据；这里绝不按 page 重排。
    return [{
      page: typeof page.page === 'number' ? page.page : index,
      text: page.text,
      // 老 payload 可能还没有 source；原样缺失（渲染层据此走「原文暂不完整」）。
      ...(pageSource ? { source: pageSource } : {}),
      ...(text(page.attachmentId) ? { attachmentId: text(page.attachmentId) } : {}),
      ...(pageSource === 'attachment' && typeof page.pageCount === 'number' ? { pageCount: page.pageCount } : {}),
      // 页级缺口只对附件下发。数组在就照抄（`[]` 是「平台比过、没有占页」），缺失就让它缺失。
      ...(pageSource === 'attachment' && Array.isArray(page.pagesWithoutText)
        ? { pagesWithoutText: page.pagesWithoutText.filter((value): value is number => typeof value === 'number' && Number.isFinite(value)) }
        : {}),
      ...(pageSource === 'announcement' && typeof page.paragraph === 'number' ? { paragraph: page.paragraph } : {}),
      ...(text(page.displayName) ? { displayName: text(page.displayName) } : {}),
      ...(typeof page.ord === 'number' ? { ord: page.ord } : {}),
    } as DocumentPage];
  });
  const rawSource = record(source.source);
  const kind = rawSource.kind === 'archived' || rawSource.kind === 'evidence' ? rawSource.kind : undefined;
  const status: TenderDocument['status'] = source.status === 'ok' || source.status === 'missing' || source.status === 'outdated'
    ? source.status
    : undefined;
  // 空数组也是事实（平台比过、没有缺口），不能折成缺失。
  const contentGaps = Array.isArray(source.contentGaps) ? source.contentGaps.map((gap, index) => {
    collectUnmapped(unmapped, `contentGaps[${index}]`, gap, CONTENT_GAP_KEYS);
    return record(gap);
  }) as TenderDocument['contentGaps'] : undefined;
  // 顺序与文档结构一致：顶层 → pages[] → contentGaps[] → source，测试与日志读起来是同一棵树。
  collectUnmapped(unmapped, 'source', rawSource, DOCUMENT_SOURCE_KEYS);
  const document: TenderDocument = {
    tenderId: text(source.tenderId) ?? '',
    pages,
    ...(text(source.contentHash) ? { contentHash: text(source.contentHash) } : {}),
    ...(status ? { status } : {}),
    ...(contentGaps === undefined ? {} : { contentGaps }),
    ...(kind ? {
      source: {
        kind,
        ...(text(rawSource.name) ? { name: text(rawSource.name) } : {}),
        ...(text(rawSource.url) ? { url: text(rawSource.url) } : {}),
        ...(text(rawSource.fetchedAt) ? { fetchedAt: text(rawSource.fetchedAt) } : {}),
      },
    } : {}),
  };
  return { document, unmapped };
}

export function normalizeDocument(raw: unknown): TenderDocument {
  return normalizeDocumentWithReport(raw).document;
}

const SIMILAR_BASIS_KEYS: ReadonlySet<string> = new Set<SimilarBasisKey>(['category', 'region', 'amount']);

/**
 * `basis` 三态：缺失（老服务端，undefined） / `[]`（平台确认没命中） / 有值。
 * 未知 key 丢掉（不发明维度名）；未知 band 保留（渲染层走中性词）。
 */
function similarBasis(raw: unknown): SimilarBasis[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const entries: SimilarBasis[] = [];
  for (const item of raw) {
    const entry = record(item);
    const key = text(entry.key);
    const band = text(entry.band);
    if (!key || !SIMILAR_BASIS_KEYS.has(key) || !band) continue;
    const fit = typeof entry.fit === 'number' ? entry.fit : Number(entry.fit);
    entries.push({ key: key as SimilarBasisKey, band, ...(Number.isFinite(fit) ? { fit } : {}) });
  }
  return entries;
}

export function normalizeSimilarCase(raw: unknown): SimilarCase | null {
  const source = record(raw);
  const id = text(source.id);
  const title = text(source.title);
  if (!id || !title) return null;
  const similarity = typeof source.similarity === 'number' ? source.similarity : Number(source.similarity);
  const kind = source.kind === 'tender' || source.kind === 'award' || source.kind === 'case' ? source.kind : 'case';
  const winnerMoney = money(source.winnerMoney);
  const basis = similarBasis(source.basis);
  return {
    id,
    kind,
    title,
    similarity: Number.isFinite(similarity) ? similarity : 0,
    summary: text(source.summary) ?? '',
    ...(text(source.sourceUrl) ? { sourceUrl: text(source.sourceUrl) } : {}),
    ...(text(source.region) ? { region: text(source.region) } : {}),
    ...(text(source.winnerName) ? { winnerName: text(source.winnerName) } : {}),
    ...(winnerMoney ? { winnerMoney } : {}),
    ...(text(source.awardedAt) ? { awardedAt: text(source.awardedAt) } : {}),
    ...(basis === undefined ? {} : { basis }),
  };
}

export function normalizeSimilarCases(raw: unknown): SimilarCase[] {
  const items = Array.isArray(raw) ? raw : list(record(raw).items);
  return items
    .map(normalizeSimilarCase)
    .filter((item): item is SimilarCase => item !== null);
}

/**
 * `/similar` 的一页：行 + `page.total`。
 *
 * `total` 只读平台字段（按相似度序的全部历史条数）；缺失就是老服务端没给，
 * 不拿已返回的行数充当前 —— 那是把「只拿到一页」说成「一共就这么些」。
 * 回包直接是数组（老形状）时同样没有 `total`。
 */
export function normalizeSimilarCasesPage(raw: unknown): SimilarCasesResult {
  const items = normalizeSimilarCases(raw);
  const page = record(record(raw).page);
  const total = typeof page.total === 'number' && Number.isFinite(page.total) ? page.total : Number(page.total);
  return {
    items,
    ...(Number.isFinite(total) ? { total } : {}),
    ...(typeof page.hasMore === 'boolean' ? { hasMore: page.hasMore } : {}),
    ...(text(page.cursor) ? { cursor: text(page.cursor) } : {}),
  };
}

/**
 * `/v1/usage`：只把 `dailyAnalysis` 里的数字归一，其余字段原样透传（界面只用那几项）。
 *
 * 契约 §14.2：`limit = 0` **表示不限**，所以 0 是合法值，不能当「缺字段」扔掉；
 * `resetAt` 是次日零点，可选（老回包没有）。部署前的回包没有 `dailyAnalysis` 整块 —— 原样缺失。
 */
export function normalizeUsage(raw: unknown): Usage {
  const source = record(raw);
  const daily = record(source.dailyAnalysis);
  const used = typeof daily.used === 'number' ? daily.used : Number(daily.used);
  const limit = typeof daily.limit === 'number' ? daily.limit : Number(daily.limit);
  const hasDaily = Number.isFinite(used) && Number.isFinite(limit);
  const rest = { ...(source as unknown as Usage) };
  if (!hasDaily) {
    delete (rest as { dailyAnalysis?: unknown }).dailyAnalysis;
    return rest;
  }
  return {
    ...rest,
    dailyAnalysis: {
      used,
      limit,
      ...(text(daily.resetAt) ? { resetAt: text(daily.resetAt) } : {}),
    },
  } as Usage;
}

/** Normalize one old 7-field news row; legacy no-param branch must NOT gain additive fields. */
function normalizeLegacyNewsItem(raw: unknown): NewsItem {
  const source = record(raw);
  return {
    id: text(source.id) ?? '',
    category: text(source.category) ?? '',
    title: text(source.title) ?? '',
    summary: text(source.summary) ?? '',
    url: text(source.url) ?? '',
    publishedAt: text(source.publishedAt) ?? '',
    source: text(source.source) ?? '',
  };
}

function normalizeNewsDetailItem(raw: unknown): NewsDetailItem {
  const source = record(raw);
  const base = { ...normalizeLegacyNewsItem(raw), publishedAt: text(source.publishedAt) ?? null };
  const additive: Partial<NewsDetailItem> = {};
  const kind = text(source.kind); if (kind !== undefined) additive.kind = kind;
  const issuer = text(source.issuer); if (issuer !== undefined) additive.issuer = issuer;
  const channel = text(source.channel); if (channel !== undefined) additive.channel = channel;
  if (source.effectiveFrom === null) additive.effectiveFrom = null;
  else { const effectiveFrom = text(source.effectiveFrom); if (effectiveFrom !== undefined) additive.effectiveFrom = effectiveFrom; }
  if (source.effectiveTo === null) additive.effectiveTo = null;
  else { const effectiveTo = text(source.effectiveTo); if (effectiveTo !== undefined) additive.effectiveTo = effectiveTo; }
  const revision = nonNegativeInt(source.revision); if (revision !== undefined) additive.revision = revision;
  // Never expose platform snapshot/override internals even if a fixture/stub includes them.
  const cleaned = { ...base, ...additive } as NewsDetailItem & Record<string, unknown>;
  delete cleaned.snapshotKey;
  delete cleaned.rawSnapshot;
  delete cleaned.overrideJson;
  return cleaned;
}

/** `GET /v1/news` with no parameters: top-level legacy array with ONLY the old 7 fields. */
export function normalizeNewsLegacy(raw: unknown): NewsItem[] {
  // Legacy contract is a top-level array only; never parse `{items,page}` envelopes here.
  if (!Array.isArray(raw)) return [];
  return raw.map(normalizeLegacyNewsItem);
}

/** `GET /v1/news` with from/to/limit/cursor/kind: `{items, page}` plus additive fields. */
export function normalizeNewsPage(raw: unknown): NewsPage {
  // Robustness only (N7): an unexpected top-level array on the parameter branch degrades to
  // the legacy 7-field rows, never an empty page; capability decision never uses list shape.
  if (Array.isArray(raw)) {
    return { items: raw.map(normalizeLegacyNewsItem), page: { hasMore: false } };
  }
  const source = record(raw);
  const items = list(source.items).map(normalizeNewsDetailItem);
  const page = record(source.page);
  const hasMore = page.hasMore === true;
  const cursor = hasMore ? text(page.cursor) : undefined;
  return {
    items,
    page: {
      hasMore,
      ...(cursor ? { cursor } : {}),
    },
  };
}

export function normalizeNewsDetail(raw: unknown): NewsDetailItem {
  return normalizeNewsDetailItem(raw);
}

/* ------------------------------------------------------------------ *
 * P2 CRM-A normalizers (contract-p2 v1.3 §6/§8)
 * ------------------------------------------------------------------ */

function nullableText(value: unknown): string | null {
  return text(value) ?? null;
}

export function normalizeOpportunityArchiveReason(raw: unknown): OpportunityArchiveReason | null {
  if (raw === null || raw === undefined) return null;
  if (raw === 'manual') return 'admin';
  if (raw === 'manual_abandoned' || raw === 'admin' || raw === 'deadline_passed') return raw;
  return null;
}

function normalizeAccountMatch(raw: unknown): AccountMatch | null {
  return raw === 'exact_credit' || raw === 'exact_name' || raw === 'created' ? raw : null;
}

function normalizeOpportunityItem(raw: unknown): OpportunityListItem | null {
  const source = record(raw);
  const opportunityId = text(source.opportunityId) ?? text(source.id);
  if (!opportunityId) return null;
  const primaryTenderId = text(source.primaryTenderId) ?? text(source.tenderId) ?? '';
  const tenderId = text(source.tenderId) ?? primaryTenderId;
  const accountId = nullableText(source.accountId);
  const ownerId = nullableText(source.ownerId);
  const item: Record<string, unknown> = {
    id: opportunityId,
    opportunityId,
    primaryTenderId,
    tenderId,
    title: typeof source.title === 'string' ? source.title : '',
    status: typeof source.status === 'string' && source.status ? source.status : 'new',
    paused: typeof source.paused === 'boolean' ? source.paused : false,
    archiveState: source.archiveState === 'archived' ? 'archived' : 'active',
    ownerId,
    ownerName: nullableText(source.ownerName),
    accountId,
    accountName: accountId === null ? null : nullableText(source.accountName),
    accountMatch: normalizeAccountMatch(source.accountMatch),
    creditCodeMissing: source.creditCodeMissing === true,
    revision: nonNegativeInt(source.revision) ?? 0,
    updatedAt: text(source.updatedAt) ?? '',
  };
  if (isStage(source.stage)) item.stage = source.stage;
  const tenderCount = nonNegativeInt(source.tenderCount);
  if (tenderCount !== undefined) item.tenderCount = tenderCount;
  return item as unknown as OpportunityListItem;
}

export const normalizeOpportunityListItem = normalizeOpportunityItem;

export function normalizeOpportunityList(raw: unknown): OpportunityList {
  if (Array.isArray(raw)) {
    return { items: raw.map(normalizeOpportunityItem).filter((item): item is OpportunityListItem => item !== null), page: { hasMore: false } };
  }
  const source = record(raw);
  const items = list(source.items).map(normalizeOpportunityItem).filter((item): item is OpportunityListItem => item !== null);
  const page = record(source.page);
  const hasMore = page.hasMore === true;
  const cursor = hasMore ? text(page.cursor) : undefined;
  return { items, page: { hasMore, ...(cursor ? { cursor } : {}) } };
}

export function normalizeOpportunityDetail(raw: unknown): OpportunityDetail {
  const source = record(raw);
  const opportunityId = text(source.opportunityId) ?? text(source.id) ?? '';
  const primaryTenderId = text(source.primaryTenderId) ?? text(source.tenderId) ?? '';
  const accountId = nullableText(source.accountId);
  const rawAccount = record(source.account);
  const accountIdOfAccount = text(rawAccount.id);
  const accountNameOfAccount = text(rawAccount.name);
  const account = accountId !== null && accountIdOfAccount && accountNameOfAccount
    ? {
      id: accountIdOfAccount,
      name: accountNameOfAccount,
      creditCode: nullableText(rawAccount.creditCode),
      revision: nonNegativeInt(rawAccount.revision) ?? 0,
    }
    : null;
  const contacts = list(source.contacts).flatMap((entry) => {
    const contact = normalizeContact(entry);
    return contact ? [contact] : [];
  });
  const tenders = list(source.tenders).flatMap((entry) => {
    const row = record(entry);
    const id = text(row.id);
    if (!id) return [];
    return [{
      id,
      title: typeof row.title === 'string' ? row.title : '',
      isPrimary: row.isPrimary === true,
      archiveState: row.archiveState === 'archived' ? 'archived' as const : 'active' as const,
      ...(isStage(row.stage) ? { stage: row.stage } : {}),
      paused: typeof row.paused === 'boolean' ? row.paused : false,
      revision: nonNegativeInt(row.revision) ?? 0,
    }];
  });
  const estimated = typeof source.estimatedAmount === 'number' && Number.isFinite(source.estimatedAmount) ? source.estimatedAmount : null;
  const detail: Record<string, unknown> = {
    id: opportunityId,
    opportunityId,
    primaryTenderId,
    tenderId: text(source.tenderId) ?? primaryTenderId,
    title: typeof source.title === 'string' ? source.title : '',
    paused: typeof source.paused === 'boolean' ? source.paused : false,
    status: typeof source.status === 'string' && source.status ? source.status : 'new',
    stageChangedAt: nullableText(source.stageChangedAt),
    archiveState: source.archiveState === 'archived' ? 'archived' : 'active',
    archivedAt: nullableText(source.archivedAt),
    archiveReason: normalizeOpportunityArchiveReason(source.archiveReason),
    archiveOverride: source.archiveOverride === true,
    ownerId: nullableText(source.ownerId),
    ownerName: nullableText(source.ownerName),
    accountId,
    account,
    accountName: accountId === null ? null : (nullableText(source.accountName) ?? account?.name ?? null),
    accountMatch: normalizeAccountMatch(source.accountMatch),
    creditCodeMissing: source.creditCodeMissing === true,
    contacts,
    tenders,
    estimatedAmount: estimated,
    revision: nonNegativeInt(source.revision) ?? 0,
    allowedNextStages: normalizeStageList(source.allowedNextStages) ?? [],
    adminRollbackStages: normalizeStageList(source.adminRollbackStages) ?? [],
    createdAt: text(source.createdAt) ?? '',
    updatedAt: text(source.updatedAt) ?? '',
  };
  if (isStage(source.stage)) detail.stage = source.stage;
  const tenderCount = nonNegativeInt(source.tenderCount);
  if (tenderCount !== undefined) detail.tenderCount = tenderCount;
  return detail as unknown as OpportunityDetail;
}

export function normalizeOpportunityWriteResult(raw: unknown): OpportunityWriteResult {
  const source = record(raw);
  const opportunityId = text(source.opportunityId) ?? text(source.id) ?? '';
  const result: Record<string, unknown> = { id: opportunityId, opportunityId };
  const tenderId = text(source.tenderId);
  if (tenderId !== undefined) result.tenderId = tenderId;
  const revision = nonNegativeInt(source.revision);
  if (revision !== undefined) result.revision = revision;
  const contentVersion = nonNegativeInt(source.contentVersion);
  if (contentVersion !== undefined) result.contentVersion = contentVersion;
  const attachmentsVersion = nonNegativeInt(source.attachmentsVersion);
  if (attachmentsVersion !== undefined) result.attachmentsVersion = attachmentsVersion;
  if (source.archiveState === 'active' || source.archiveState === 'archived') result.archiveState = source.archiveState;
  if (Object.prototype.hasOwnProperty.call(source, 'archivedAt')) result.archivedAt = nullableText(source.archivedAt);
  if (Object.prototype.hasOwnProperty.call(source, 'archiveReason')) result.archiveReason = normalizeOpportunityArchiveReason(source.archiveReason);
  if (isStage(source.stage)) result.stage = source.stage;
  if (typeof source.paused === 'boolean') result.paused = source.paused;
  if (typeof source.status === 'string' && source.status) result.status = source.status;
  const allowed = normalizeStageList(source.allowedNextStages);
  if (allowed !== undefined) result.allowedNextStages = allowed;
  const rollback = normalizeStageList(source.adminRollbackStages);
  if (rollback !== undefined) result.adminRollbackStages = rollback;
  if (Object.prototype.hasOwnProperty.call(source, 'ownerId')) result.ownerId = nullableText(source.ownerId);
  if (Object.prototype.hasOwnProperty.call(source, 'ownerName')) result.ownerName = nullableText(source.ownerName);
  if (Object.prototype.hasOwnProperty.call(source, 'accountId')) result.accountId = nullableText(source.accountId);
  if (Object.prototype.hasOwnProperty.call(source, 'accountMatch')) result.accountMatch = normalizeAccountMatch(source.accountMatch);
  if (typeof source.creditCodeMissing === 'boolean') result.creditCodeMissing = source.creditCodeMissing;
  if (typeof source.title === 'string') result.title = source.title;
  const updatedAt = text(source.updatedAt);
  if (updatedAt !== undefined) result.updatedAt = updatedAt;
  return result as unknown as OpportunityWriteResult;
}

export function normalizeAccountObject(raw: unknown): AccountObject {
  const source = record(raw);
  const aliases = list(source.aliases).flatMap((entry) => {
    const row = record(entry);
    const id = text(row.id);
    const alias = text(row.alias);
    return id && alias ? [{ id, alias }] : [];
  });
  return {
    id: text(source.id) ?? '',
    name: typeof source.name === 'string' ? source.name : '',
    creditCode: nullableText(source.creditCode),
    creditCodeMissing: source.creditCodeMissing === true,
    revision: nonNegativeInt(source.revision) ?? 0,
    aliases,
    createdAt: text(source.createdAt) ?? '',
    updatedAt: text(source.updatedAt) ?? '',
  };
}

export function normalizeAccountListItem(raw: unknown): AccountListItem {
  const source = record(raw);
  return {
    id: text(source.id) ?? '',
    name: typeof source.name === 'string' ? source.name : '',
    creditCode: nullableText(source.creditCode),
    creditCodeMissing: source.creditCodeMissing === true,
    aliasCount: nonNegativeInt(source.aliasCount) ?? 0,
    opportunityCount: nonNegativeInt(source.opportunityCount) ?? 0,
    revision: nonNegativeInt(source.revision) ?? 0,
    updatedAt: text(source.updatedAt) ?? '',
  };
}

export function normalizeAccountList(raw: unknown): AccountList {
  if (Array.isArray(raw)) {
    return { items: raw.map(normalizeAccountListItem), page: { hasMore: false } };
  }
  const source = record(raw);
  const items = list(source.items).map(normalizeAccountListItem).filter((item) => item.id);
  const page = record(source.page);
  const hasMore = page.hasMore === true;
  const cursor = hasMore ? text(page.cursor) : undefined;
  return { items, page: { hasMore, ...(cursor ? { cursor } : {}) } };
}

function rawNullableText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return value.trim() ? value : null;
}

export function normalizeContact(raw: unknown): Contact | null {
  const source = record(raw);
  const id = text(source.id);
  const accountId = text(source.accountId);
  if (!id || !accountId) return null;
  return {
    id,
    accountId,
    name: typeof source.name === 'string' ? source.name : '',
    title: rawNullableText(source.title),
    phone: rawNullableText(source.phone),
    email: rawNullableText(source.email),
    wechat: rawNullableText(source.wechat),
    isPrimary: source.isPrimary === true,
    note: rawNullableText(source.note),
    revision: nonNegativeInt(source.revision) ?? 0,
    createdAt: text(source.createdAt) ?? '',
    updatedAt: text(source.updatedAt) ?? '',
  };
}

export function normalizeContactWriteResult(raw: unknown): Contact | null {
  return normalizeContact(raw);
}

export function normalizeContactList(raw: unknown): ContactList {
  if (Array.isArray(raw)) {
    return { items: raw.map(normalizeContact).filter((item): item is Contact => item !== null), page: { hasMore: false } };
  }
  const source = record(raw);
  const items = list(source.items).map(normalizeContact).filter((item): item is Contact => item !== null);
  const page = record(source.page);
  const hasMore = page.hasMore === true;
  const cursor = hasMore ? text(page.cursor) : undefined;
  return { items, page: { hasMore, ...(cursor ? { cursor } : {}) } };
}

function sanitizeTimelinePayload(kind: string, source: Record<string, unknown>): Record<string, unknown> {
  if (kind === 'stage_changed') {
    const payload: Record<string, unknown> = {};
    if (isStage(source.from)) payload.from = source.from;
    if (isStage(source.to)) payload.to = source.to;
    if (typeof source.pausedFrom === 'boolean') payload.pausedFrom = source.pausedFrom;
    if (typeof source.pausedTo === 'boolean') payload.pausedTo = source.pausedTo;
    if (typeof source.rollback === 'boolean') payload.rollback = source.rollback;
    const note = text(source.note);
    if (note) payload.note = note;
    const tenderId = text(source.tenderId);
    if (tenderId) payload.tenderId = tenderId;
    return payload;
  }
  if (kind === 'opportunity_archived') {
    const payload: Record<string, unknown> = {};
    const reason = normalizeOpportunityArchiveReason(source.reason);
    if (reason) payload.reason = reason;
    if (isStage(source.previousStage)) payload.previousStage = source.previousStage;
    if (source.archiveStateBefore === 'active' || source.archiveStateBefore === 'archived') payload.archiveStateBefore = source.archiveStateBefore;
    if (source.archiveStateAfter === 'active' || source.archiveStateAfter === 'archived') payload.archiveStateAfter = source.archiveStateAfter;
    const tenderId = text(source.tenderId);
    if (tenderId) payload.tenderId = tenderId;
    return payload;
  }
  if (kind === 'opportunity_unarchived') {
    const payload: Record<string, unknown> = {};
    payload.previousReason = normalizeOpportunityArchiveReason(source.previousReason);
    if (isStage(source.stage)) payload.stage = source.stage;
    const tenderId = text(source.tenderId);
    if (tenderId) payload.tenderId = tenderId;
    return payload;
  }
  if (kind === 'account_linked') {
    const payload: Record<string, unknown> = {};
    const accountId = text(source.accountId);
    if (accountId) payload.accountId = accountId;
    const accountMatch = normalizeAccountMatch(source.accountMatch);
    if (accountMatch) payload.accountMatch = accountMatch;
    if (typeof source.creditCodeMissing === 'boolean') payload.creditCodeMissing = source.creditCodeMissing;
    const previousAccountId = text(source.previousAccountId);
    if (previousAccountId) payload.previousAccountId = previousAccountId;
    return payload;
  }
  return source;
}
