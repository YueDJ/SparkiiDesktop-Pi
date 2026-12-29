import type { AccountListItem, AccountMatch, Analysis, Contact, DocumentPage, NewsDetailItem, NewsItem, OpportunityArchiveReason, ScoreBand, ScoreUnavailableCode, SimilarBasis, SimilarBasisKey, SimilarCase, Stage, Tender, TenderAttachment, TenderContentGap, TenderDocument, TenderFacts, TenderScore, TenderTimelineItem, TenderVersion, Usage } from '@sparkii/connectors';
import { NEWS_CLIENT_LIMIT_MAX, NEWS_PAGE_LIMIT } from '@sparkii/connectors/src/tender-radar/index.js';
export { NEWS_CLIENT_LIMIT_MAX, NEWS_PAGE_LIMIT };
import { containsContactData, redactContactData } from '@sparkii/connectors/src/tender-radar/index.js';

export { containsContactData, redactContactData };

export const AGENT_ID = 'tender-radar';
export const UNCONFIGURED_RADAR_ERROR = '招标雷达尚未配置。请先在 设置 → 知识与数据 登录平台。';
export const UNCONFIGURED_RADAR_ERROR_MANAGED = '招标雷达尚未配置。请联系管理员在平台侧完成招标雷达配置后重试。';
export const UNCONFIGURED_CHAT_REASON = '招标雷达尚未配置，暂不能对话。请先在 设置 → 知识与数据 登录平台。';
export const UNCONFIGURED_CHAT_REASON_MANAGED = '招标雷达尚未配置，暂不能对话。请联系管理员在平台侧完成招标雷达配置后重试。';
/** 平台托管态隐藏了「设置 → 知识与数据」，未配置时只能指向平台侧管理员；本机非托管保留设置入口。 */
export function unconfiguredRadarCopy(platformManaged: boolean): string {
  return platformManaged ? UNCONFIGURED_RADAR_ERROR_MANAGED : UNCONFIGURED_RADAR_ERROR;
}
export function unconfiguredChatReason(platformManaged: boolean): string {
  return platformManaged ? UNCONFIGURED_CHAT_REASON_MANAGED : UNCONFIGURED_CHAT_REASON;
}
export type Scope = 'all' | 'team' | 'private';
export type DetailTab = 'team' | 'personal' | 'original' | 'attachments' | 'timeline' | 'cases';
export interface LocalAttachment { id: string; name: string; size: number; type?: string; storagePath?: string }
export interface SealedContact { name?: { ref: string }; phone?: { ref: string } }
export interface LocalTimelineItem { id: string; at: string; title: string; detail?: string }
export type LocalFollowUpStatus = 'new' | 'viewed' | 'ignored' | 'following';
export const LOCAL_STATUS_NAMES: Record<LocalFollowUpStatus, string> = { new: '新商机', viewed: '已看', ignored: '已忽略', following: '跟进中' };
export type FilterStatus = LocalFollowUpStatus | 'won' | 'lost' | 'paused';
/** Every status the dropdown can offer; team-only entries come after the local ones. */
export const STATUS_FILTER_LABELS: Record<FilterStatus, string> = { ...LOCAL_STATUS_NAMES, won: '已中标', lost: '未中标', paused: '已暂停' };
/** Local rows never carry a team status, so offering one inside 团队/我的 can only empty the list. */
export const LOCAL_ONLY_STATUSES: readonly FilterStatus[] = ['viewed', 'ignored'];
export const TEAM_ONLY_STATUSES: readonly FilterStatus[] = ['won', 'lost', 'paused'];
/**
 * Statuses the current scope can actually produce. `all` holds both kinds of rows, so it keeps
 * every option; a narrowed scope drops the other side's statuses instead of filtering itself empty.
 */
export function statusFiltersFor(scope: Scope): FilterStatus[] {
  const keys = Object.keys(STATUS_FILTER_LABELS) as FilterStatus[];
  if (scope === 'all') return keys;
  const excluded = scope === 'private' ? TEAM_ONLY_STATUSES : LOCAL_ONLY_STATUSES;
  return keys.filter((key) => !excluded.includes(key));
}
export function statusAppliesTo(scope: Scope, status: string): boolean {
  return status === 'all' || statusFiltersFor(scope).includes(status as FilterStatus);
}
export interface PrivateOpportunity {
  kind: 'private';
  id: string;
  title: string;
  buyer?: string;
  region?: string;
  category: string;
  budget?: number;
  deadline?: string;
  description?: string;
  sourceUrl?: string;
  status?: LocalFollowUpStatus;
  createdAt: string;
  updatedAt: string;
  score?: TenderScore;
  contact?: SealedContact;
  attachments: LocalAttachment[];
  timeline: LocalTimelineItem[];
}
export type Opportunity = Tender | PrivateOpportunity;
export interface PersonalNote {
  id: string; tenderId: string; anchor?: string; text: string; createdAt: string; basedOn: number;
  /** P1 additive import mapping fields (old records omit them). */
  platformNoteId?: string;
  syncState?: 'local' | 'imported' | 'skipped';
  skipReason?: string;
  importedAt?: string;
}
export interface AnnotationDraft {
  annotationId?: string;
  body: string;
  updatedAt: string;
  baseRevision: number;
}
export interface SharedManualRecord { privateId: string; tenderId: string; sharedAt: string; item: PrivateOpportunity }
export interface PersonalStoreData {
  manual: PrivateOpportunity[];
  shared: SharedManualRecord[];
  overlays: Record<string, PersonalNote[]>;
  annotationDrafts: Record<string, AnnotationDraft>;
  isolatedSessions: string[];
  newsRead?: Record<string, string>;
  privacy?: PrivacyFlags;
}
export type SortKey = 'recommended' | 'latest' | 'deadline' | 'score' | 'budget';
export type ArchiveSegment = 'active' | 'archived' | 'all';
export interface Filters {
  q: string; category: string; region: string; band: string; status: string; urgent: boolean; hasDetail: boolean;
  scope: Scope; sort: SortKey;
  /** P1 server-search fields (kept optional so older filter objects keep working). */
  buyer?: string; deadlineFrom?: string; deadlineTo?: string;
  /** Local cache view lifecycle segment (default 活跃). */
  archiveState?: ArchiveSegment;
}
export const DEFAULT_FILTERS: Filters = {
  q: '', category: 'all', region: 'all', band: 'all', status: 'all', urgent: false, hasDetail: false,
  scope: 'all', sort: 'recommended', buyer: '', deadlineFrom: '', deadlineTo: '', archiveState: 'active',
};
export const isPrivate = (item: Opportunity): item is PrivateOpportunity => item.kind === 'private';

/** Archive lifecycle helpers shared by list/detail/copy (design §4.3 / §9.3). */
export const UNCLAIMED_ARCHIVED_RESULT_HINT = '只有认领人或管理员（可代管理）可以回填这条商机的中标/未中标结果。';
export const ARCHIVED_RESULT_ACTION_NOTE = '归档商机只能回填中标或未中标结果';
export const ARCHIVED_READONLY_NOTE = '归档商机仅支持结果回填、批注、反馈、导出与只读查看。';
export const ARCHIVED_BANNER_NOTE = '仍可查看详情、原文、附件与时间线；可回填中标结果、追加批注、提交反馈和导出；不能认领、推进状态或生成新详评。';
export function tenderArchiveReasonLabel(reason?: string | null): string {
  if (reason === 'deadline_passed') return '截止已过（自动归档）';
  if (reason === 'manual') return '管理员归档';
  return '平台未说明归档原因';
}
/** Compatible alias copy for the tender mirror layer (`manual` only). */
export function tenderArchiveReasonAlias(reason?: string | null): string | undefined {
  return reason === 'manual' ? '手动归档' : undefined;
}
export function opportunityArchiveReasonLabel(reason?: OpportunityArchiveReason | string | null): string | null {
  if (reason === 'manual_abandoned') return '主动放弃';
  if (reason === 'admin' || reason === 'manual') return '管理员归档';
  if (reason === 'deadline_passed') return '截止已过（自动归档）';
  return null;
}
/** P1 compatibility wrapper for the tender mirror layer. */
export function archiveReasonLabel(reason?: string | null): string {
  return tenderArchiveReasonLabel(reason);
}
export function isArchivedTeam(item: Opportunity): boolean {
  return !isPrivate(item) && item.archiveState === 'archived';
}
/**
 * Contract `claimedBy` presence is the CURRENT platform claim only (contract §4/§9.16).
 * `followUp` is the latest historical follow-up row and may still name a previous
 * owner after release; it must never be used to decide whether an archived row is claimed.
 */
export function hasCurrentClaim(item: { claim?: { userId?: string; userName?: string } | null } | null | undefined): boolean {
  const claim = item?.claim;
  if (!claim) return false;
  return Boolean((typeof claim.userId === 'string' && claim.userId.trim()) || (typeof claim.userName === 'string' && claim.userName.trim()));
}
export function isClaimedTeam(item: Opportunity): boolean {
  if (isPrivate(item)) return false;
  return hasCurrentClaim(item);
}
export function formatArchiveDate(value?: string | null): string {
  if (!value) return '时间未知';
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return String(value).slice(0, 10);
  const date = new Date(at);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
export function formatArchiveDateTime(value?: string | null): string {
  if (!value) return '时间未知';
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return String(value).slice(0, 16);
  const date = new Date(at);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${formatArchiveDate(value)} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
function tenderArchiveReasonText(reason?: string | null): string {
  const label = tenderArchiveReasonLabel(reason);
  const alias = tenderArchiveReasonAlias(reason);
  return alias ? `${label}（${alias}）` : label;
}
export function archiveBannerLine(item: Opportunity): string {
  if (!isArchivedTeam(item)) return '';
  const tender = item as Tender;
  return `已归档 · ${formatArchiveDateTime(tender.archivedAt)} · ${tenderArchiveReasonText(tender.archiveReason)}`;
}
export function archiveListMeta(item: Opportunity): string | null {
  if (!isArchivedTeam(item)) return null;
  const tender = item as Tender;
  if (!tender.archivedAt) return tenderArchiveReasonText(tender.archiveReason);
  return `归档于 ${formatArchiveDate(tender.archivedAt)} · ${tenderArchiveReasonText(tender.archiveReason)}`;
}
/**
 * 「这一轮对话带什么上下文」是用户的显式选择，不再靠“有没有选中商机”推。
 *
 * `none` 是用户主动的“不给上下文”，和 `list`（给当前列表）是两件事：模型必须能分清
 * “用户不想给”与“面板状态拿不到”（后者是快照过期/TTL）。
 */
export type ContextMode = 'tender' | 'list' | 'none';
export const CONTEXT_MODES: readonly ContextMode[] = ['tender', 'list', 'none'];
export function isContextMode(value: unknown): value is ContextMode {
  return (CONTEXT_MODES as readonly unknown[]).includes(value);
}
/**
 * 筛选摘要：上下文 chip 的「当前列表」项与下拉项共用一句话。
 * 没有筛选时直说“未筛选”，不编造一个空字符串让界面出现「」这种空洞。
 */
export function summarizeFilters(filters: Filters): string {
  const parts: string[] = [];
  if (filters.scope === 'team') parts.push('团队');
  else if (filters.scope === 'private') parts.push('我的');
  if (filters.q.trim()) parts.push(`搜「${redactContactData(filters.q.trim())}」`);
  if (filters.buyer?.trim()) parts.push(`采购人 ${redactContactData(filters.buyer.trim())}`);
  if (filters.deadlineFrom?.trim()) parts.push(`截止≥${filters.deadlineFrom.trim()}`);
  if (filters.deadlineTo?.trim()) parts.push(`截止<${filters.deadlineTo.trim()}`);
  if (filters.archiveState && filters.archiveState !== 'active') parts.push(filters.archiveState === 'archived' ? '已归档' : '全部（含归档）');
  if (filters.category !== 'all') parts.push(`品类 ${filters.category}`);
  if (filters.region !== 'all') parts.push(`地区 ${filters.region}`);
  if (filters.band !== 'all') parts.push(bandLabel(filters.band) ?? '匹配度');
  if (filters.status !== 'all') parts.push(STATUS_FILTER_LABELS[filters.status as FilterStatus] ?? filters.status);
  if (filters.urgent) parts.push('仅紧急');
  if (filters.hasDetail) parts.push('已有详评');
  return parts.length ? parts.join(' · ') : '未筛选';
}
export interface ContextOption { mode: ContextMode; label: string; disabled?: boolean }
/**
 * chip 下拉的三项。文案把「会送给模型的是什么」写进标签里，不靠颜色或图标暗示。
 * 没有选中商机时「当前商机」不可选（宁缺一个禁用项，也不要选完什么都不会发生的空项）。
 */
export function contextOptions(args: { selectedTitle?: string | null; count: number; summary: string }): ContextOption[] {
  const title = args.selectedTitle?.trim();
  return [
    title
      ? { mode: 'tender', label: `当前商机：${title}` }
      : { mode: 'tender', label: '当前商机：尚未打开商机', disabled: true },
    { mode: 'list', label: `当前列表：${args.count} 条 · ${args.summary}` },
    { mode: 'none', label: '不带上下文' },
  ];
}
/** 消息流里的界面分隔行文案：说的是“从下一条起”，不是“已经改了历史”。 */
export function contextSwitchNote(label: string): string {
  return `${label} · 从下一条消息起生效`;
}
export function teamAttachments(item: Tender): TenderAttachment[] {
  return 'attachments' in item && Array.isArray(item.attachments) ? item.attachments : [];
}
export const opportunityId = (item: Opportunity): string => item.id;
export function daysLeft(deadline?: string, now = Date.now()): number | null {
  if (!deadline) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(deadline.trim());
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const target = new Date(year, month - 1, day);
  // A rolled-over date (2026-02-31) is not a deadline we can count.
  if (target.getFullYear() !== year || target.getMonth() !== month - 1 || target.getDate() !== day) return null;
  const today = new Date(now);
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  // Both ends sit on a local midnight, so DST days round to a whole day instead of drifting.
  return Math.round((target.getTime() - startOfToday.getTime()) / 86_400_000);
}
function itemBudget(item: Opportunity): number { return isPrivate(item) ? item.budget ?? -1 : item.budget?.amount ?? -1; }
function itemTimestamp(item: Opportunity): number { const value = isPrivate(item) ? item.createdAt : item.publishedAt; const parsed = Date.parse(value); return Number.isFinite(parsed) ? parsed : 0; }
function deadlineTimestamp(item: Opportunity): number { const parsed = Date.parse(`${item.deadline?.slice(0, 10) ?? ''}T00:00:00Z`); return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY; }
function scoredTotal(item: Opportunity): number | null {
  const total = item.score?.total;
  return typeof total === 'number' && Number.isFinite(total) ? total : null;
}
/**
 * 推荐排序：有分且未截止 → 未评分且未截止 → 已截止 / 无截止。
 * 未评分不按 -1 沉底，而是按截止时间升序排；已截止的排最后（不能再投，也不该占首屏）。
 */
function recommendedRank(item: Opportunity, now: number): number {
  const left = daysLeft(item.deadline, now);
  if (left === null || left < 0) return 2;
  return scoredTotal(item) === null ? 1 : 0;
}
export function filterOpportunities(items: Opportunity[], filters: Filters): Opportunity[] {
  const query = filters.q.trim().toLocaleLowerCase();
  // 排序只读一次“今天”，避免比较器跨午夜前后不一致。
  const now = Date.now();
  const archive = filters.archiveState ?? 'active';
  return items.filter((item) => {
    if (filters.scope === 'team' && isPrivate(item)) return false;
    if (filters.scope === 'private' && !isPrivate(item)) return false;
    if (isPrivate(item)) {
      if (archive === 'archived') return false;
    } else {
      const state = item.archiveState ?? 'active';
      if (archive !== 'all' && state !== archive) return false;
    }
    if (query && !`${item.title} ${item.buyer ?? ''} ${item.region} ${item.category}`.toLocaleLowerCase().includes(query)) return false;
    if (filters.category !== 'all' && item.category !== filters.category) return false;
    if (filters.region !== 'all' && item.region !== filters.region) return false;
    if (filters.band !== 'all' && item.score?.band !== filters.band) return false;
    if (filters.hasDetail && (isPrivate(item) || !item.hasDetail)) return false;
    if (filters.status !== 'all' && (isPrivate(item) ? (item.status ?? 'new') !== filters.status : item.followUp?.status !== filters.status)) return false;
    const left = daysLeft(item.deadline);
    if (filters.urgent && (left === null || left > 7 || left < 0)) return false;
    return true;
  }).sort((a, b) => {
    if (filters.sort === 'latest') return itemTimestamp(b) - itemTimestamp(a);
    if (filters.sort === 'deadline') return deadlineTimestamp(a) - deadlineTimestamp(b);
    if (filters.sort === 'score') return (b.score?.total ?? -1) - (a.score?.total ?? -1);
    if (filters.sort === 'budget') return itemBudget(b) - itemBudget(a);
    const rank = recommendedRank(a, now) - recommendedRank(b, now);
    if (rank !== 0) return rank;
    const scored = scoredTotal(b) ?? 0;
    const other = scoredTotal(a) ?? 0;
    return scored - other || deadlineTimestamp(a) - deadlineTimestamp(b);
  });
}
// 团队侧只去掉 timeline（「我的补充」是既有功能，保留）；时间线并入 team 面板底部折叠区。
export function teamTabs(): DetailTab[] { return ['original', 'team', 'personal', 'attachments', 'cases']; }
// 本地时间线产品已定「留在原处」：私有行保留自己的 tab，不并入团队面板折叠区。
export function privateTabs(): DetailTab[] { return ['team', 'personal', 'attachments', 'timeline']; }
export function tabsFor(item: Opportunity): DetailTab[] { return isPrivate(item) ? privateTabs() : teamTabs(); }

/* ------------------------------------------------------------------ *
 * 决策页：事实表 / 结论 / 截止 / 维度名 / 变更流。纯函数，渲染层只读这里。
 * ------------------------------------------------------------------ */

export interface FactRow {
  key: string;
  label: string;
  value: string;
  hint?: string;
  /** 界面上写剩 N 天，原始 ISO 放这里（title），两个都要。 */
  title?: string;
  tone: 'value' | 'missing' | 'none';
}
export interface Decision {
  verdict: 'bid' | 'watch' | 'skip' | 'unscored' | 'insufficient';
  label: string;
  reasons: string[];
  nextAction: string;
  /** 只有平台说 retryable 才给重算入口；pending 永远不给。 */
  retry: boolean;
  /** 只进 tooltip / 明细，不进正文；未知 code 一律不给。 */
  code?: ScoreUnavailableCode;
}
export interface DeadlineState {
  state: 'open' | 'closed' | 'signup-closed' | 'unknown';
  label: string;
  days: number | null;
  signupDays: number | null;
}
export interface ChangeEntry {
  id: string; at: string; title: string;
  kind?: string;
  /** One readable sentence (legacy path). */
  detail?: string;
  /** Platform sentences, rendered one per line and never re-formatted. */
  details?: string[];
  /** 标题的 tooltip：认领人只有 UUID 时把 id 放这里，不把它拼进标题。 */
  hint?: string;
  /** P2 additive: rollback badge / actor name (never raw unknown title). */
  badge?: string;
  actorName?: string;
}
/* ------------------------------------------------------------------ *
 * 招标原文：按来源分区（公告 / 各附件 / 附件文本 / 未标注来源）。
 *
 * 只有一条分支：`hasStructuredPages`。老平台（pages 里没有 source）走 legacy 按页渲染；
 * 新平台按 source 分区；混合数据也走分区，但无 source 的条目单独成组（不替它编来源）。
 * 分组键是 `attachmentId`：两个 PDF 都有第 1/2/3 页，只按 page 分会互相吞。
 * ------------------------------------------------------------------ */

export type DocumentGroupKind = 'page' | 'announcement' | 'attachment' | 'attachment_text' | 'unlabeled';

/** 原文里的一块：正文，或一个缺口标记（缺口只在确定性成立时插）。 */
export interface DocumentBlock {
  kind: 'text' | 'gap';
  text: string;
  /** gap 块合并进来的缺口个数；只数落在这个位置的缺口单元，不数正文。 */
  count?: number;
  /** 段号/页号锚点：`announcement:p2` / `att:a1:p3`；legacy 与无来源的块没有锚点。 */
  anchor?: string;
}

export interface DocumentGroup {
  key: string;
  kind: DocumentGroupKind;
  title: string;
  /** 附件的平台识别名（白名单命中才有）；有值时它就是段头标题，tooltip 说明「按招标文件内容识别」。 */
  displayName?: string;
  attachmentId?: string;
  /** 附件组总页数，直接读 `attachments[]` 行 / 同源 chunk 的 `pageCount`，只取正数，不自己数页。 */
  pageCount?: number;
  /**
   * 附件组里整页没有可提取文字的页号（升序）。只读平台 `pagesWithoutText` 且非空才带；
   * 字段缺失不补、`[]` 不写——两者都是「没什么可说的」。
   */
  pagesWithoutText?: number[];
  /** 附件是否出现在 `attachments[]` 里；false → 段头标「未出现在附件列表」，序号接在已列出附件之后。 */
  listed?: boolean;
  /**
   * 附件的显示序号（1 起）：在 `attachments[]` 里就取数组下标 + 1，
   * 不在列表里的排在其后继续递增。**每个附件都有**，段头回落时就是「附件 2 · 6 页」这种有序有量的写法。
   */
  ordinal?: number;
  /** legacy 页组的页码。 */
  page?: number;
  blocks: DocumentBlock[];
}

/** 有没有结构化 source；混合数据也算（无 source 的条目会单独成组）。 */
export function hasStructuredPages(pages: readonly DocumentPage[]): boolean {
  return pages.some((page) => page.source !== undefined);
}

export type DocumentAnchor =
  | { kind: 'announcement'; paragraph: number }
  | { kind: 'attachment'; attachmentId: string; page: number };

/** 锚点只由平台字段生成：公告存段号（page 恒 0），附件存 attachmentId + 真实页码。 */
export function documentAnchor(
  page: Pick<DocumentPage, 'source' | 'page' | 'attachmentId' | 'paragraph'>,
): string | null {
  if (page.source === 'announcement' && typeof page.paragraph === 'number') return `announcement:p${page.paragraph}`;
  if ((page.source === 'attachment' || page.source === 'attachment_text') && page.attachmentId) {
    return `att:${page.attachmentId}:p${page.page}`;
  }
  return null;
}

/** 解析锚点；解析不出来（批注里手写的自由文本）返回 null，绝不猜它的含义。 */
export function parseDocumentAnchor(anchor: string | null | undefined): DocumentAnchor | null {
  const value = anchor?.trim();
  if (!value) return null;
  const announcement = /^announcement:p(\d+)$/.exec(value);
  if (announcement) return { kind: 'announcement', paragraph: Number(announcement[1]) };
  const attachment = /^att:(.+):p(\d+)$/.exec(value);
  if (attachment) return { kind: 'attachment', attachmentId: attachment[1]!, page: Number(attachment[2]) };
  return null;
}

export const documentGapLabel = (count: number): string => `（内容缺失 ${count} 处）`;

/**
 * 页级缺口的措辞（升序 + 中文顿号）：`第 3 页没有可提取的文字` / `第 2、5 页没有可提取的文字`。
 * 只说「没有可提取的文字」，不说「缺失 / 丢失 / 数据不全」：图片页是同一个形状，
 * 平台只说这一页没抽出字，没有说数据丢了。
 */
export const pageGapLabel = (pages: readonly number[]): string => {
  const ordered = [...new Set(pages.filter((page) => Number.isFinite(page)))].sort((a, b) => a - b);
  return `第 ${ordered.join('、')} 页没有可提取的文字`;
};

/**
 * 平台报的「整页没有可提取文字」的页号：只读 `pagesWithoutText`，别的一概不推。
 *
 * - 字段**缺失**（老服务端）与 `[]`（平台比过、没有这种页）都返回空数组，调用方据此**什么都不说**；
 * - 绝不拿 `pageCount` 减已出现的页号来补：那会把「我们不知道」写成「第 3 页没字」；
 * - 契约只对 `source === 'attachment'` 下发；公告 / `attachment_text` 没有分页概念，
 *   即使字段意外带了也不认（公告组永远不做页级核对）。
 */
export function pagesWithoutTextOf(chunks: readonly DocumentPage[]): number[] {
  const found = new Set<number>();
  for (const chunk of chunks) {
    if (chunk.source !== 'attachment') continue;
    if (!Array.isArray(chunk.pagesWithoutText)) continue;
    for (const page of chunk.pagesWithoutText) if (Number.isFinite(page)) found.add(page);
  }
  return [...found].sort((a, b) => a - b);
}

/** 整份原文里的页级缺口（只可能来自附件组）；字段缺失与 `[]` 都是空数组。 */
export function pageGapsOf(document: TenderDocument | null | undefined): number[] {
  return pagesWithoutTextOf(document?.pages ?? []);
}

/** 正在合并的一段（公告的一段 / 附件的一页 / 文字层的一条）与它的原始 chunk。 */
interface DraftBlock { parts: DocumentPage[]; paragraph?: number }

function draftText(block: DraftBlock): string {
  // 同段 chunk 之间不加分隔符；整段拼完才 trim 一次（逐块 trim 会吃掉边界空格）。
  return block.parts.map((part) => part.text).join('').trim();
}

function blocksOf(draft: DraftBlock[], marks: Map<number, Set<string>>): DocumentBlock[] {
  const blocks: DocumentBlock[] = [];
  for (let index = 0; index <= draft.length; index += 1) {
    const units = marks.get(index);
    if (units?.size) blocks.push({ kind: 'gap', text: documentGapLabel(units.size), count: units.size });
    const block = draft[index];
    if (!block) continue;
    const anchor = documentAnchor(block.parts[0]!);
    blocks.push({ kind: 'text', text: draftText(block), ...(anchor ? { anchor } : {}) });
  }
  return blocks;
}

/** 缺掉的序号：只看组内已有的最小/最大序号之间的洞，不猜组外。 */
function missingBetween(values: number[], floor: number): number[] {
  const present = [...new Set(values)].sort((a, b) => a - b);
  if (!present.length) return [];
  const seen = new Set(present);
  const from = Math.min(floor, present[0]!);
  const missing: number[] = [];
  for (let value = from; value <= present[present.length - 1]!; value += 1) {
    if (!seen.has(value)) missing.push(value);
  }
  return missing;
}

function minOrd(block: DraftBlock): number | undefined {
  const ords = block.parts.flatMap((part) => (typeof part.ord === 'number' ? [part.ord] : []));
  return ords.length ? Math.min(...ords) : undefined;
}

/** 缺口插在「第一个序号大于它的块」之前；没有更大的序号就落到组末。 */
function insertAt(draft: DraftBlock[], missing: number, pick: (block: DraftBlock) => number | undefined): number {
  for (let index = 0; index < draft.length; index += 1) {
    const value = pick(draft[index]!);
    if (value !== undefined && value > missing) return index;
  }
  return draft.length;
}

function addUnit(marks: Map<number, Set<string>>, at: number, unit: string): void {
  const units = marks.get(at) ?? new Set<string>();
  units.add(unit);
  marks.set(at, units);
}

/**
 * 平台缺口的归属。组键 = `attachmentId ?? source`；客户端不替缺口挑组（挑就是编）。
 */
type GapTarget =
  | { group: 'announcement' }
  | { group: 'attachment'; attachmentId: string }
  | { group: 'attachment_text' };

function gapTarget(gap: TenderContentGap): GapTarget | null {
  if (gap.source === 'announcement') return { group: 'announcement' };
  if (gap.source === 'attachment_text') return { group: 'attachment_text' };
  if (gap.source === 'attachment' && gap.attachmentId) return { group: 'attachment', attachmentId: gap.attachmentId };
  return null;
}

/**
 * 缺口的位置信号：`ord` 是被丢掉那块自己的序号，组内从 1 开始、跳段落也连续（平台确认）；
 * 公告额外认 `paragraph`（段号只在段内成立，所以 `ord` 优先）；附件与文字层只认 `ord`。
 * 两个都没有 → 这条缺口定位不了，计入「未定位」。
 */
function gapPosition(gap: TenderContentGap, group: GapTarget['group']): { key: 'ord' | 'paragraph'; value: number } | null {
  if (typeof gap.ord === 'number') return { key: 'ord', value: gap.ord };
  if (group === 'announcement' && typeof gap.paragraph === 'number') return { key: 'paragraph', value: gap.paragraph };
  return null;
}

/** 把一条平台缺口按它自己的序号放入标记表；没有位置信号就不画（交给 tooltip 的「未定位」）。 */
function markPlatformGap(
  marks: Map<number, Set<string>>,
  draft: DraftBlock[],
  gap: TenderContentGap,
  group: GapTarget['group'],
): void {
  const position = gapPosition(gap, group);
  if (!position) return;
  const at = position.key === 'ord'
    ? insertAt(draft, position.value, minOrd)
    : insertAt(draft, position.value, (block) => block.paragraph);
  addUnit(marks, at, `${position.key}:${position.value}`);
}

/**
 * 公告：按数组顺序（page 恒 0，不是顺序依据），相邻且 paragraph 相同的 chunk 直接拼。
 *
 * 缺口位置以平台的 `contentGaps[].ord` 为准（它是「被丢掉那块自己的序号」，位置是平台给的）；
 * 平台只给了 `paragraph` 时才用段号（段号只在段内成立，ord 优先）。两者都没有就不画标记，
 * 只在「依据」的 tooltip 里计一次「未定位」。
 *
 * 客户端不重推平台已经说过的事：`contentGaps` 只要存在（契约只有 `[]` 与非空两种状态）就以平台为准。
 * 组内序号连续性检测只服务一种数据：结构化了 pages 却没有 `contentGaps` 字段的**老服务端回包**
 * （真实老平台没有 `source`，走的是 legacy 按页渲染，不会两边同时说话）。
 * 那个分支是**兼容，不是契约状态**：契约里没有「字段缺失」这一条，所以不要为它编语义。
 *
 * `ord` 的语义（平台侧确认，`34da030f` 实测：公告组 1–4，某个 PDF 组 1–37）：
 * **按来源组从 1 开始、组内跳段落也连续**。所以跨组不能比较（组键 = `attachmentId ?? source`），
 * 而组内段号跳号与 ord 跳号可能同时成立：只标一次，取 ord 位置（更精确）。
 */
function announcementGroup(chunks: DocumentPage[], gaps: TenderContentGap[] | undefined): DocumentGroup {
  const draft: DraftBlock[] = [];
  for (const chunk of chunks) {
    const last = draft[draft.length - 1];
    if (last && typeof chunk.paragraph === 'number' && last.paragraph === chunk.paragraph) last.parts.push(chunk);
    else draft.push({ parts: [chunk], ...(typeof chunk.paragraph === 'number' ? { paragraph: chunk.paragraph } : {}) });
  }
  const marks = new Map<number, Set<string>>();
  if (gaps) {
    for (const gap of gaps) {
      if (gapTarget(gap)?.group === 'announcement') markPlatformGap(marks, draft, gap, 'announcement');
    }
  } else {
    // 夹具/历史回包：平台没给缺口字段，只能看组内序号连续性（ord 优先，回落段号）。
    const ords = chunks.flatMap((chunk) => (typeof chunk.ord === 'number' ? [chunk.ord] : []));
    if (ords.length) {
      for (const missing of missingBetween(ords, Math.min(...ords))) {
        addUnit(marks, insertAt(draft, missing, minOrd), `ord:${missing}`);
      }
    } else {
      const paragraphs = chunks.flatMap((chunk) => (typeof chunk.paragraph === 'number' ? [chunk.paragraph] : []));
      for (const missing of missingBetween(paragraphs, 1)) {
        addUnit(marks, insertAt(draft, missing, (block) => block.paragraph), `para:${missing}`);
      }
    }
  }
  return { key: 'announcement', kind: 'announcement', title: '公告正文', blocks: blocksOf(draft, marks) };
}

/** 平台页数只认正数：缺失 / 0 / 负数都不写页数，绝不出现「0 页」。 */
function positivePageCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function nonEmptyDisplayName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * 附件在界面上的唯一显示名：displayName 有值时优先用它；
 * 否则回落「附件 N」，有正数 pageCount 才追加「 · M 页」。
 * 附件 tab 列表行、原文段头、解析失败说明都走这一个函数。
 */
export function attachmentDisplayName(ordinal: number, displayName?: string, pageCount?: number): string {
  const name = nonEmptyDisplayName(displayName);
  if (name) return name;
  const pages = positivePageCount(pageCount);
  return `附件 ${ordinal}${pages === undefined ? '' : ` · ${pages} 页`}`;
}

interface AttachmentChunkMeta {
  displayName?: string;
  pageCount?: number;
}

/** 从原文 chunk 收集每个 attachmentId 的同一份平台元数据（只认 source === 'attachment'）。 */
function chunkAttachmentMeta(pages: readonly DocumentPage[]): Map<string, AttachmentChunkMeta> {
  const result = new Map<string, AttachmentChunkMeta>();
  for (const page of pages) {
    if (page.source !== 'attachment' || !page.attachmentId) continue;
    const current = result.get(page.attachmentId) ?? {};
    if (current.displayName === undefined) {
      const displayName = nonEmptyDisplayName(page.displayName);
      if (displayName) current.displayName = displayName;
    }
    if (current.pageCount === undefined) {
      const pageCount = positivePageCount(page.pageCount);
      if (pageCount !== undefined) current.pageCount = pageCount;
    }
    result.set(page.attachmentId, current);
  }
  return result;
}

/**
 * 附件行的元数据优先；行上没写的 displayName / pageCount 才用同源 chunk 回落。
 * 附件行写了 pageCount（哪怕 0 / 负数）就以附件行为准，不拿 chunk 盖掉。
 */
function resolveAttachmentMeta(
  row: DocumentAttachmentMeta | undefined,
  chunk: AttachmentChunkMeta | undefined,
): AttachmentChunkMeta {
  const displayName = nonEmptyDisplayName(row?.displayName) ?? chunk?.displayName;
  const pageCount = row?.pageCount !== undefined
    ? positivePageCount(row.pageCount)
    : chunk?.pageCount;
  return {
    ...(displayName ? { displayName } : {}),
    ...(pageCount !== undefined ? { pageCount } : {}),
  };
}

/**
 * 按 `attachments[]` 顺序给出每个附件的显示名（下标 + 1 就是 N）。
 * 商机详情「附件」tab 与原文段头共用它，保证同一个 attachmentId 在两处一致。
 */
export function attachmentLabels(
  attachments: readonly DocumentAttachmentMeta[],
  document?: Pick<TenderDocument, 'pages'> | null,
): string[] {
  const chunkMeta = chunkAttachmentMeta(document?.pages ?? []);
  return attachments.map((row, index) => {
    const meta = resolveAttachmentMeta(row, chunkMeta.get(row.id));
    return attachmentDisplayName(index + 1, meta.displayName, meta.pageCount);
  });
}

/**
 * 一个附件一页一块：按 page 升序；同页多 chunk 直接拼（它们是同一页的连续切片）。
 * `meta` 是该附件已解析好的平台元数据（pageCount / displayName）：附件行优先，
 * 行上没带的用同源 chunk 回落（不自己数页、不拿正文首行当文件名）。
 */
function attachmentGroup(
  chunks: DocumentPage[],
  gaps: TenderContentGap[],
  attachmentId: string,
  index: number | null,
  meta: AttachmentChunkMeta,
  ordinal: number,
): DocumentGroup {
  const byPage = new Map<number, DocumentPage[]>();
  for (const chunk of chunks) {
    const bucket = byPage.get(chunk.page) ?? [];
    bucket.push(chunk);
    byPage.set(chunk.page, bucket);
  }
  const draft: DraftBlock[] = [...byPage.keys()].sort((a, b) => a - b).map((page) => ({ parts: byPage.get(page)! }));
  const marks = new Map<number, Set<string>>();
  // 附件组只认 ord（页号不是缺口序号），跨组不比较。
  for (const gap of gaps) {
    const target = gapTarget(gap);
    if (target?.group !== 'attachment' || target.attachmentId !== attachmentId) continue;
    markPlatformGap(marks, draft, gap, 'attachment');
  }
  const pageCount = meta.pageCount;
  // 页级缺口只读平台字段：没有 `pagesWithoutText` 就一个字都不写（不用 pageCount 相减兜底）。
  const pagesWithoutText = pagesWithoutTextOf(chunks);
  const displayName = meta.displayName;
  // 段头标题就是统一显示名：displayName 优先，否则「附件 N · M 页」（pageCount 非正数时只写「附件 N」）。
  const title = attachmentDisplayName(ordinal, displayName, pageCount);
  return {
    key: `attachment-${attachmentId}`,
    kind: 'attachment',
    title,
    ...(displayName ? { displayName } : {}),
    attachmentId,
    ordinal,
    ...(pageCount !== undefined ? { pageCount } : {}),
    ...(pagesWithoutText.length ? { pagesWithoutText } : {}),
    listed: index !== null,
    blocks: blocksOf(draft, marks),
  };
}

/** 附件文本（未取得文件）：自成一组，排在各附件之后，不混进公告。 */
function textLayerGroup(chunks: DocumentPage[], gaps: TenderContentGap[]): DocumentGroup {
  const draft: DraftBlock[] = chunks.map((chunk) => ({ parts: [chunk] }));
  const marks = new Map<number, Set<string>>();
  for (const gap of gaps) {
    if (gapTarget(gap)?.group !== 'attachment_text') continue;
    markPlatformGap(marks, draft, gap, 'attachment_text');
  }
  return { key: 'attachment-text', kind: 'attachment_text', title: '附件文本（未取得文件）', blocks: blocksOf(draft, marks) };
}

/** 无 source 的条目（混合数据）：单独一组排在最后，不并进公告。 */
function unlabeledGroup(chunks: DocumentPage[]): DocumentGroup {
  return {
    key: 'unlabeled',
    kind: 'unlabeled',
    title: '未标注来源的内容',
    blocks: chunks.map((chunk) => ({ kind: 'text', text: chunk.text.trim() })),
  };
}

/** legacy（老平台没有 source）：按 page 分组，保持按页渲染。 */
function legacyGroups(pages: readonly DocumentPage[]): DocumentGroup[] {
  const byPage = new Map<number, string[]>();
  for (const page of pages) {
    const bucket = byPage.get(page.page) ?? [];
    bucket.push(page.text);
    byPage.set(page.page, bucket);
  }
  return [...byPage.entries()].map(([number, texts]) => ({
    key: `page-${number}`,
    kind: 'page' as const,
    // `page <= 0` 不是页码：公告正文（`page` 恒 0）与上游转换文本都不分页，
    // 把 0 当页码就会在界面上印出「第 0 页」。老形状里分不出公告/附件，只能说「公告正文」。
    title: number > 0 ? `第 ${number} 页` : '公告正文',
    page: number,
    blocks: [{ kind: 'text' as const, text: texts.join('\n\n') }],
  }));
}

/**
 * 原文分组。`attachments` 是 `attachments[]` 的顺序与平台元数据：附件序号按它来，不在里面的排最后。
 * `document.contentGaps` 缺失时完全不提缺口——那是**老服务端兼容**，不是契约状态（契约只有 `[]` 与非空）。
 */
export function documentGroups(document: TenderDocument, attachments: readonly DocumentAttachmentMeta[] = []): DocumentGroup[] {
  const attachmentIds = attachments.map((attachment) => attachment.id);
  const metaOf = (id: string) => attachments.find((attachment) => attachment.id === id);
  const pages = document.pages ?? [];
  if (!hasStructuredPages(pages)) return legacyGroups(pages);
  const gaps = document.contentGaps;
  const groups: DocumentGroup[] = [];
  const announcement = pages.filter((page) => page.source === 'announcement');
  if (announcement.length) groups.push(announcementGroup(announcement, gaps));
  const byAttachment = new Map<string, DocumentPage[]>();
  for (const page of pages) {
    if (page.source !== 'attachment' || !page.attachmentId) continue;
    const bucket = byAttachment.get(page.attachmentId) ?? [];
    bucket.push(page);
    byAttachment.set(page.attachmentId, bucket);
  }
  const ordered = [...new Set(attachmentIds)].filter((id) => byAttachment.has(id));
  const unlisted = [...byAttachment.keys()].filter((id) => !attachmentIds.includes(id));
  const chunkMeta = chunkAttachmentMeta(pages);
  // 序号按 attachments[] 下标给；不在列表里的排在所有已列出附件之后继续递增。
  let unlistedOrdinal = attachments.length;
  for (const id of ordered) {
    const index = attachmentIds.indexOf(id);
    groups.push(attachmentGroup(byAttachment.get(id)!, gaps ?? [], id, index, resolveAttachmentMeta(metaOf(id), chunkMeta.get(id)), index + 1));
  }
  for (const id of unlisted) {
    groups.push(attachmentGroup(byAttachment.get(id)!, gaps ?? [], id, null, resolveAttachmentMeta(undefined, chunkMeta.get(id)), unlistedOrdinal += 1));
  }
  const textLayer = pages.filter((page) => page.source === 'attachment_text');
  if (textLayer.length) groups.push(textLayerGroup(textLayer, gaps ?? []));
  const unlabeled = pages.filter((page) => page.source === undefined);
  if (unlabeled.length) groups.push(unlabeledGroup(unlabeled));
  return groups;
}

/** 原文分组只需要 `attachments[]` 的两件平台元数据，不把文件名（内容哈希）带进原文。 */
export interface DocumentAttachmentMeta {
  id: string;
  /** 平台给的解析状态；`failed` 是失败，`no_text_layer` 是非失败的无文字层。 */
  parseStatus?: string;
  /** 失败/无文字层的机器码（闭集）；老数据缺席时不猜、不补。 */
  parseFailureReason?: string;
  /** 该附件总页数（平台给）；chunk 上没带时用它。 */
  pageCount?: number;
  /** 平台识别出的名字（招标文件 / 评分办法）；识别不出来就没有。 */
  displayName?: string;
}

const PARSE_FAILURE_REASON_LABELS: Readonly<Record<string, string>> = {
  timeout: '解析超时',
  unsupported: '不支持的类型',
  download_failed: '下载失败',
  corrupt: '文件损坏',
  no_text_layer: '无文字层',
};

/** Only known closed-set codes get a Chinese label; unknown/legacy codes stay silent. */
export function parseFailureReasonLabel(reason?: string): string | undefined {
  return reason ? PARSE_FAILURE_REASON_LABELS[reason] : undefined;
}

/**
 * 平台报了缺口、但我们画不到任何一组的处数：组归属拿不到，或者拿到了却没有位置信号（无 ord/段落号）。
 * 这些缺口不画在别的组里，只在 tooltip 里说明。与分组共用 `gapTarget` / `gapPosition`，不另写一套判据。
 */
export function unlocatedGapCount(document: TenderDocument | null | undefined): number {
  const gaps = document?.contentGaps;
  if (!gaps?.length) return 0;
  const pages = document!.pages ?? [];
  const hasAnnouncement = pages.some((page) => page.source === 'announcement');
  const hasTextLayer = pages.some((page) => page.source === 'attachment_text');
  const attachmentIds = new Set(pages.flatMap((page) => (page.source === 'attachment' && page.attachmentId ? [page.attachmentId] : [])));
  return gaps.filter((gap) => {
    const target = gapTarget(gap);
    if (!target || !gapPosition(gap, target.group)) return true;
    if (target.group === 'announcement') return !hasAnnouncement;
    if (target.group === 'attachment_text') return !hasTextLayer;
    return !attachmentIds.has(target.attachmentId);
  }).length;
}

const PLATFORM_MISSING = '平台未提供';
const LOCAL_MISSING = '未录入';

export function moneyText(amount?: number): string | undefined {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return undefined;
  // 「万」只在 >= 1 万时用。1 万以下折成万会把 150 元显示成「¥0 万」、1200 元显示成
  // 「¥0.1 万」（真值 1000，差 17%）；这些金额直接用元读起来才准。
  // 元档四舍五入到整元（元以下的分位不是这张卡要读的信息），所以 9999.6 →「¥10,000」，
  // 档位只由入参决定，不会出现「元档数字 + 万单位」的混合读数。
  // 负数（如 -150）会原样渲染成「¥-150」：金额为负本身就是服务端数据问题，显示出来比藏起来好排查。
  // 若将来加入退款/冲账语义（负数是合法的），这里要重新判一次该不该显示符号。
  if (amount < 10_000) return `¥${Math.round(amount).toLocaleString('zh-CN')}`;
  return `¥${(amount / 10_000).toLocaleString('zh-CN', { maximumFractionDigits: 1 })} 万`;
}

function factRow(key: string, label: string, raw: string | undefined, hint: string): FactRow {
  const value = raw?.trim();
  return value ? { key, label, value, tone: 'value' } : { key, label, value: '—', hint, tone: 'missing' };
}
/**
 * 截止行：界面上是「还剩 N 天（MM-DD HH:mm）」，原始 ISO 进 title。
 * 已经不存在的值（未提供 / 过期格式）仍然走原来那一行“— + 提示”。
 */
function deadlineRow(key: string, label: string, iso: string | undefined, hint: string, now = Date.now()): FactRow {
  const trimmed = iso?.trim();
  const text = deadlineCountdown(trimmed, now);
  if (!trimmed || !text) return factRow(key, label, iso, hint);
  return { key, label, value: text, tone: 'value', ...(trimmed === text ? {} : { title: trimmed }) };
}
function absentRow(key: string, label: string, value: string): FactRow {
  return { key, label, value, tone: 'none' };
}

/**
 * 私有行与团队行共用同一张表的唯一入口。私有行只拿本地字段，绝不出现平台字段的空行。
 */
export function factsOf(item: Opportunity): FactRow[] {
  if (isPrivate(item)) {
    return [
      factRow('buyer', '采购人', item.buyer, LOCAL_MISSING),
      factRow('region', '地区', item.region, LOCAL_MISSING),
      factRow('category', '品类', item.category, LOCAL_MISSING),
      factRow('budget', '预算', moneyText(item.budget), LOCAL_MISSING),
      factRow('deadline', '截止时间', item.deadline, LOCAL_MISSING),
      factRow('description', '标的说明', item.description?.replace(/\s+/g, ' ').slice(0, 160), LOCAL_MISSING),
    ];
  }
  const facts: TenderFacts = item.facts ?? {};
  const awards = facts.awards?.length
    ? facts.awards
      .map((award) => `${award.winnerName}${award.money ? ` ${moneyText(award.money.amount)}` : ''}`)
      .join('；')
    : undefined;
  return [
    factRow('buyer', '采购人', item.buyer, PLATFORM_MISSING),
    factRow('region', '地区', item.region, PLATFORM_MISSING),
    factRow('categoryNames', '品类', facts.categoryNames?.join('、') ?? item.category, PLATFORM_MISSING),
    factRow('budget', '预算', moneyText(item.budget?.amount), PLATFORM_MISSING),
    deadlineRow('deadline', '投标截止', item.deadline, PLATFORM_MISSING),
    deadlineRow('signupDeadline', '报名截止', facts.signupDeadline, PLATFORM_MISSING),
    factRow('bidNo', '招标编号', facts.bidNo, PLATFORM_MISSING),
    factRow('bidMethod', '采购方式', facts.bidMethod, PLATFORM_MISSING),
    factRow('agencyName', '代理机构', facts.agencyName, PLATFORM_MISSING),
    factRow('brandNames', '品牌要求', facts.brandNames?.join('、'), PLATFORM_MISSING),
    factRow('hasBidFile', '标书文件', facts.hasBidFile === undefined ? undefined : facts.hasBidFile ? '已提供' : '未提供', PLATFORM_MISSING),
    awards
      ? { key: 'awards', label: '中标结果', value: awards, tone: 'value' }
      : item.kind === 'result'
        ? { key: 'awards', label: '中标结果', value: '—', hint: '平台还没有收录中标结果', tone: 'missing' }
        : absentRow('awards', '中标结果', '尚未公布结果'),
  ];
}

/**
 * 结论只从「分数 + 硬门槛 + 截止」来。没有分数就没有依据：
 * unscored 分支不输出投标 / 观望 / 放弃这类建议。
 */
export function decisionOf(item: Opportunity, now = Date.now()): Decision {
  const total = scoredTotal(item);
  if (total === null) {
    const unavailable = isPrivate(item) ? undefined : item.scoreUnavailable;
    const pending = unavailable?.code === 'pending';
    const reason = unavailable?.reason.trim() || (isPrivate(item) ? '还没有本地评分' : '平台还没有评分结果');
    // 有 scoreUnavailable 时只信它：没有字段（旧服务端）才保留原来的「生成评分」入口。
    const retry = unavailable ? unavailable.retryable && !pending : !isPrivate(item);
    return {
      verdict: 'unscored',
      label: pending ? '平台正在评分' : '还没评分',
      reasons: [reason],
      nextAction: pending ? '等平台评分完成' : retry ? '重算评分' : '按平台说明处理后再看',
      retry,
      ...(unavailable ? { code: unavailable.code } : {}),
    };
  }
  const score = item.score as TenderScore;
  // 私有行只有本地规则分：可跟进 / 先观望，不下指令式结论；缺预算或截止时不给倾向。
  if (isPrivate(item)) {
    const missing: string[] = [];
    if (item.budget === undefined) missing.push('预算');
    if (!item.deadline) missing.push('截止时间');
    if (missing.length) {
      return {
        verdict: 'insufficient',
        label: '信息不全',
        reasons: [`还缺：${missing.join('、')}`],
        nextAction: `还缺：${missing.join('、')}；补齐后再判断`,
        retry: false,
      };
    }
    const left = daysLeft(item.deadline, now);
    const canFollow = (score.band === 'strong' || score.band === 'follow') && (left === null || left >= 0);
    const reasons = (score.reasons ?? []).map((entry) => entry.trim()).filter(Boolean).slice(0, 2);
    if (!reasons.length) reasons.push(`本地估算 ${total} 分`);
    return {
      verdict: 'watch',
      label: canFollow ? '可跟进' : '先观望',
      reasons,
      nextAction: canFollow ? '补齐资质与案例后再定' : '等更明确的信息再定',
      retry: false,
    };
  }
  const left = daysLeft(item.deadline, now);
  if (left !== null && left < 0) {
    return { verdict: 'skip', label: '已过截止', reasons: [`投标截止已过 ${-left} 天`], nextAction: '归档，不再投入', retry: false };
  }
  const blockers = (score.blockers ?? []).map((entry) => entry.trim()).filter(Boolean);
  if (blockers.length) {
    return { verdict: 'skip', label: '存在硬性门槛', reasons: blockers.slice(0, 2), nextAction: '先确认门槛是否可满足', retry: false };
  }
  const reasons = (score.reasons ?? []).map((entry) => entry.trim()).filter(Boolean).slice(0, 2);
  if (!reasons.length) reasons.push(`匹配度 ${total}`);
  if (score.band === 'strong') {
    return {
      verdict: 'bid', label: '建议投标', reasons,
      nextAction: left !== null && left <= 7 ? `优先推进，${left} 天内截止` : '安排投标准备', retry: false,
    };
  }
  if (score.band === 'follow') {
    return { verdict: 'watch', label: '先跟进', reasons, nextAction: '补齐资质与案例后再定', retry: false };
  }
  if (score.band === 'watch') {
    return { verdict: 'watch', label: '建议观望', reasons, nextAction: '等公告补充或更明确的评分', retry: false };
  }
  return { verdict: 'skip', label: '不建议投入', reasons, nextAction: '跳过，把时间留给有分的商机', retry: false };
}

/** 两个截止分开算：报名截止已过、投标截止未到时，不能再显示「还有 N 天」。 */
export function deadlineState(item: Opportunity, now = Date.now()): DeadlineState {
  const left = daysLeft(item.deadline, now);
  const signup = isPrivate(item) ? null : daysLeft(item.facts?.signupDeadline, now);
  if (left === null && signup === null) {
    return { state: 'unknown', label: '投标截止未提供', days: null, signupDays: null };
  }
  if (signup !== null && signup < 0 && (left === null || left >= 0)) {
    return { state: 'signup-closed', label: '报名已截止', days: left, signupDays: signup };
  }
  if (left !== null && left < 0) {
    return { state: 'closed', label: `已截止 ${-left} 天`, days: left, signupDays: signup };
  }
  const label = left === null
    ? `报名还有 ${signup} 天`
    : left === 0 ? '今天截止' : `还有 ${left} 天`;
  return { state: 'open', label, days: left, signupDays: signup };
}

/**
 * 平台给的带时区 ISO → `MM-DD HH:mm`。**不换算时区**：公告写的是 +08:00，
 * 搬到本机时区（CI 上是 UTC）会把“2026-12-12 00:00”读成前一天 16:00。
 */
export function clockText(value?: string | null): string | null {
  if (!value) return null;
  const full = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(value.trim());
  if (full) return `${full[2]}-${full[3]} ${full[4]}:${full[5]}`;
  const dayOnly = /^(\d{4})-(\d{2})-(\d{2})/.exec(value.trim());
  return dayOnly ? `${dayOnly[2]}-${dayOnly[3]}` : null;
}

/**
 * 截止时间的人话：`还剩 N 天（MM-DD HH:mm）`。期限本身仍是平台的 ISO，
 * 所以调用方必须把 ISO 放进 title，两个一起给。
 */
export function deadlineCountdown(iso: string | undefined, now = Date.now()): string | null {
  const left = daysLeft(iso, now);
  if (left === null) return null;
  const stamp = clockText(iso);
  const suffix = stamp ? `（${stamp}）` : '';
  if (left < 0) return `已截止 ${-left} 天${suffix}`;
  if (left === 0) return `今天截止${suffix}`;
  return `还剩 ${left} 天${suffix}`;
}

/** 详情页首屏的截止行：投标截止优先，其次报名截止；两个都没有就直说没有。 */
export function deadlineCopy(item: Opportunity, now = Date.now()): { text: string; iso?: string } {
  const iso = item.deadline?.trim() || undefined;
  const text = deadlineCountdown(iso, now);
  if (text) return { text, ...(iso ? { iso } : {}) };
  const signup = isPrivate(item) ? undefined : item.facts?.signupDeadline?.trim();
  const signupText = deadlineCountdown(signup, now);
  if (signupText) return { text: `报名截止 ${signupText}`, iso: signup };
  return { text: '投标截止未提供' };
}

/* ------------------------------------------------------------------ *
 * 首屏事实条（决策页的五格）：采购人 / 投标截止 / 预算 / 品类 / 匹配度。
 *
 * 与 `factsOf` 的分工：`factsOf` 是「关键事实」明细表（12 行，二屏仍可用），
 * 这里只取决策页第一眼要的五格，**任何状态都显示已知值**，未知写 `—` 而不是留空，
 * 也不因为某格缺失就整页换成骨架。
 * ------------------------------------------------------------------ */

export type FactCellKey = 'buyer' | 'deadline' | 'budget' | 'category' | 'score';

export interface FactCell {
  key: FactCellKey;
  label: string;
  /** 主读数。未知一律 `—`（不是空串，也不是「暂无」）。 */
  value: string;
  /** 值后面的弱化后缀（`/100`）；只有分格才用。 */
  unit?: string;
  /** 未知格的一句说明，只进 title，不进正文。 */
  hint?: string;
  /** 原始值（截止的 ISO）放这里，人读的句子留在 `value`。 */
  title?: string;
  tone: 'value' | 'missing' | 'urgent';
}

const NOT_PROVIDED = '平台未提供';

/**
 * 五格读数。所有值都来自列表行 / 详情回包已有的字段，不探测、不推算：
 * - `deadline` 读 `deadlineCopy`（投标截止优先，其次报名截止），原始 ISO 进 title；
 * - `score` 只认 `score.total`，没有分时给 `—`，`unit` 只在有分时出现。
 */
export function factStripOf(item: Opportunity, now = Date.now()): FactCell[] {
  const facts = isPrivate(item) ? undefined : item.facts;
  const buyer = item.buyer?.trim();
  const category = (facts?.categoryNames?.length ? facts.categoryNames.join('、') : item.category)?.trim();
  const budget = moneyText(isPrivate(item) ? item.budget : item.budget?.amount);
  // 截止：`deadlineCopy` 已经做过「投标截止 → 报名截止 → 都没有」的三段判断，这里只取读数。
  const cutoff = deadlineCopy(item, now);
  const days = daysLeft(item.deadline, now) ?? (isPrivate(item) ? null : daysLeft(item.facts?.signupDeadline, now));
  const total = item.score?.total;
  const hasScore = typeof total === 'number' && Number.isFinite(total);
  return [
    buyer
      ? { key: 'buyer', label: '采购人', value: buyer, tone: 'value' }
      : { key: 'buyer', label: '采购人', value: '—', tone: 'missing', hint: isPrivate(item) ? LOCAL_MISSING : NOT_PROVIDED },
    cutoff.iso
      ? { key: 'deadline', label: '投标截止', value: cutoff.text, tone: days !== null && days >= 0 && days <= 7 ? 'urgent' : 'value', title: cutoff.iso }
      : { key: 'deadline', label: '投标截止', value: '—', tone: 'missing', hint: isPrivate(item) ? LOCAL_MISSING : NOT_PROVIDED },
    budget
      ? { key: 'budget', label: '预算', value: budget, tone: 'value' }
      : { key: 'budget', label: '预算', value: '—', tone: 'missing', hint: isPrivate(item) ? LOCAL_MISSING : NOT_PROVIDED },
    category
      ? { key: 'category', label: '品类', value: category, tone: 'value' }
      : { key: 'category', label: '品类', value: '—', tone: 'missing', hint: isPrivate(item) ? LOCAL_MISSING : NOT_PROVIDED },
    hasScore
      ? { key: 'score', label: '匹配度', value: String(total), unit: '/ 100', tone: 'value' }
      : { key: 'score', label: '匹配度', value: '—', tone: 'missing', hint: isPrivate(item) ? '还没有本地评分' : '平台还没有评分结果' },
  ];
}

/**
 * 服务端的维度键没有 7 维中文字典，但真机 7/7 维都带了 `label`。
 * 优先级：平台 `label` → 客户端维度字典 → 平台 `reason`。三个都没有才不显示，
 * 绝不出现「category 12/30」，也绝不因为 `reason` 为空就把 20/25 整项丢掉。
 */
export function dimensionLabel(key: string, reason?: string, label?: string): string | null {
  const provided = label?.trim();
  if (provided) return provided;
  if (DIMENSIONS.some(([name]) => name === key)) return key;
  const trimmed = reason?.trim();
  return trimmed || null;
}

const CHANGE_FIELD_LABELS: Record<string, string> = {
  budget: '预算', deadline: '截止时间', signupDeadline: '报名截止', title: '标题',
  buyer: '采购人', region: '地区', category: '品类', summary: '摘要',
};
const changeFieldLabel = (field: string): string => CHANGE_FIELD_LABELS[field] ?? field;

/**
 * 版本差异有三种输入，不能合并成一个兜底：
 * - `changes` 有内容 → 平台写好的中文句子，逐条原样直出；
 * - `changes: []` → 平台确认这个版本没有字段差异（时间线事件那边会写「未变更」）；
 * - `changes` 缺失（老服务端）→ 只知道字段动过，说「字段有更新」，一个数值都不编。
 */
function versionChange(version: TenderVersion): Pick<ChangeEntry, 'detail' | 'details'> {
  const sentences = Array.isArray(version.changes)
    ? version.changes.map((note) => note.trim()).filter(Boolean)
    : undefined;
  if (sentences?.length) return { details: sentences };
  if (sentences !== undefined) return {};
  const fields = [...new Set((version.changedFields ?? []).filter(Boolean))];
  return fields.length ? { detail: `字段有更新：${fields.map(changeFieldLabel).join('、')}` } : {};
}

/** 平台事件的 `changes` 三态：有句子 / `[]`（平台比过、没有差异）/ 缺失。 */
function eventChange(event: TenderTimelineItem): Pick<ChangeEntry, 'detail' | 'details'> {
  if (Array.isArray(event.changes)) {
    const sentences = event.changes.map((note) => note.trim()).filter(Boolean);
    // 空数组是事实，不是空白：平台比过，确认这次发布没有字段差异。
    return sentences.length ? { details: sentences } : { detail: '未变更' };
  }
  // 老 wire 把一句人话塞在 detail 里；它比“字段名清单”更具体，优先用它。
  if (event.detail?.trim()) return { detail: event.detail.trim() };
  const fields = [...new Set((event.changedFields ?? []).filter(Boolean))];
  return fields.length ? { detail: `字段有更新：${fields.map(changeFieldLabel).join('、')}` } : {};
}

/** 平台只给分析作业的机器状态；这里只换成短词，不合并“生成 / 重算”。 */
const EVENT_STATUS_LABELS: Record<string, string> = {
  succeeded: '已完成', failed: '失败', cancelled: '已取消', queued: '排队中', running: '进行中',
};
/**
 * 分析事件标题原样保留（真机标题就是 `生成quick分析` / `生成detail分析` / `生成team分析`），
 * 只在后面追一个结果：quick/detail/team 与失败态都不能被抹成同一句。
 */
function analysisEntry(event: TenderTimelineItem): ChangeEntry {
  const label = EVENT_STATUS_LABELS[event.status ?? ''];
  const failed = event.status === 'failed';
  return {
    id: event.id,
    at: event.occurredAt,
    title: `${event.title}${label ? ` · ${label}` : ''}`,
    ...eventChange(event),
    // 失败不写原因：平台没发原因，不编。
    ...(failed && !event.detail ? { hint: '平台没有给出失败原因' } : {}),
  };
}

/**
 * 详评进度的排队 / 预计（PR #58）：界面唯一的算术出口。
 *
 * 契约只有三种情形，界面不许自己造第四种：
 *  - `status=queued` 才有 `queuePosition`（同 priority 组内更早入队且仍 queued 的条数 + 1）；
 *  - 非终态才有 `etaSeconds`（终态这两个键都没有，不是 0）；
 *  - `etaEstimated=true` 才标「估算中」（样本 <5 条时的静态值）。
 *
 * 因此这里对“字段不在 / 字段是垃圾”一律返回空：不写「排队第 null 位」，
 * 也不把 20 秒算成「预计约 0 分钟」。终态即使带着脏的 queue/eta 也不显示。
 */
export interface AnalysisTiming {
  /** 卡片上那一行；一个字段都没有时是 `undefined`（界面不画空行）。 */
  line?: string;
  queuePosition?: number;
  etaMinutes?: number;
  /** 只有真的给出预计、且平台说是估算时才是 true。 */
  estimated: boolean;
}
export function analysisTiming(progress?: { status?: string; queuePosition?: number; etaSeconds?: number; etaEstimated?: boolean } | null): AnalysisTiming {
  const empty: AnalysisTiming = { estimated: false };
  if (!progress) return empty;
  // 终态：契约里两个键都不给；脏数据也不许把它们显示成“还在排”。
  if (['succeeded', 'failed', 'cancelled'].includes(progress.status ?? '')) return empty;
  const position = progress.queuePosition;
  const queuePosition = typeof position === 'number' && Number.isSafeInteger(position) && position >= 1 ? position : undefined;
  const seconds = progress.etaSeconds;
  const etaMinutes = typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0
    ? Math.max(1, Math.round(seconds / 60))
    : undefined;
  const parts = [
    queuePosition === undefined ? undefined : `排队第 ${queuePosition} 位`,
    etaMinutes === undefined ? undefined : `预计约 ${etaMinutes} 分钟`,
  ].filter((part): part is string => part !== undefined);
  return {
    ...(parts.length ? { line: parts.join(' · ') } : {}),
    ...(queuePosition === undefined ? {} : { queuePosition }),
    ...(etaMinutes === undefined ? {} : { etaMinutes }),
    // 没有预计就不说“估算中”：那是两个不同的断言。
    estimated: etaMinutes !== undefined && progress.etaEstimated === true,
  };
}

/**
 * 平台偶尔把 userId 塞进 `userName`（UUID 形态），这不是人名。
 * 只认“不像 id 的短字符串”为显示名；其余一律降级成「某成员」。
 */
export function isOpaqueUserId(value?: string | null): boolean {
  const id = value?.trim();
  if (!id) return false;
  return /^[0-9a-f]{16,}$/i.test(id) || /^[0-9a-f-]{30,36}$/i.test(id);
}

/**
 * 认领人显示口径（唯一出口）：有名用名，没名或名其实是 id 时写「某成员」，
 * id 只放 title。任何地方都不许把 UUID 当可见人名印出来。
 */
export function claimDisplay(claim?: { userId?: string; userName?: string; claimedAt?: string } | null): { value: string; title?: string } {
  if (!claim) return { value: '未认领' };
  const name = claim.userName?.trim();
  const id = claim.userId?.trim();
  if (name && !isOpaqueUserId(name)) return { value: name, ...(claim.claimedAt ? { title: `认领于 ${claim.claimedAt}` } : {}) };
  return { value: '某成员', ...(id ? { title: `认领人 id：${id}（平台没有下发显示名）` } : {}) };
}

/**
 * 认领 / 跟进人的显示口径（唯一出口）：
 *
 * - **当前有效认领（active `claim`）优先**：认领人的 userId / userName（兼容 claimedBy/claimedByName）
 *   是当前真实 owner；平台 legacy `followUp.ownerName` 可能仍残留旧管理员（旧 /status 遗留），
 *   不得盖过 active claim；
 * - 无 active claim 时才回退 legacy `followUp.ownerName`（老服务端 / 无 claim 场景不回归）；
 * - 名字缺失、或“名字”其实是 userId（UUID 形态）→ 「某成员」，id 只放 title。
 *
 * 任何地方都不许把 UUID 当可见人名印出来。
 */
export function ownerDisplay(item: Opportunity): { value: string; title?: string };
export function ownerDisplay(ownerName?: string | null, ownerId?: string | null): string;
export function ownerDisplay(itemOrName: Opportunity | string | null | undefined, ownerId?: string | null): { value: string; title?: string } | string {
  if (itemOrName && typeof itemOrName === 'object') {
    const item = itemOrName;
    const followUp = 'followUp' in item ? item.followUp : undefined;
    const claim = ('claim' in item ? item.claim : undefined) as
      | { userId?: string; userName?: string; claimedAt?: string; claimedBy?: string; claimedByName?: string }
      | null
      | undefined;
    const followName = followUp?.ownerName?.trim();
    const followId = followUp?.ownerUserId?.trim();
    const claimId = claim?.userId?.trim() || claim?.claimedBy?.trim();
    const claimNameRaw = claim?.userName?.trim() || claim?.claimedByName?.trim();
    const claimName = claimNameRaw && !isOpaqueUserId(claimNameRaw) ? claimNameRaw : '';
    const activeClaim = Boolean(claim && (claimId || claimNameRaw));
    if (activeClaim) {
      if (claimName) {
        return {
          value: claimName,
          ...(claim?.claimedAt ? { title: `认领于 ${claim.claimedAt}` } : claimId ? { title: `认领人 id：${claimId}` } : {}),
        };
      }
      // Claim identity exists but no usable display name: only use legacy followUp.ownerName
      // when it belongs to the SAME active owner id (never a stale previous admin).
      if (followName && !isOpaqueUserId(followName) && followId && claimId && followId === claimId) {
        return { value: followName, ...(claimId ? { title: `认领人 id：${claimId}` } : {}) };
      }
      const id = claimId ?? followId;
      return { value: '某成员', ...(id ? { title: `认领人 id：${id}（平台没有下发显示名）` } : {}) };
    }
    // No active claim: fall back to legacy followUp owner (previous behavior).
    if (followName && !isOpaqueUserId(followName)) return { value: followName, ...(followId ? { title: `认领人 id：${followId}` } : {}) };
    const fromClaim = claimDisplay(claim);
    if (fromClaim.value !== '某成员' && fromClaim.value !== '未认领') return fromClaim;
    const id = followId ?? claimId;
    if (!id) return fromClaim;
    return { value: '某成员', title: `认领人 id：${id}（平台没有下发显示名）` };
  }
  return opportunityOwnerLabel(itemOrName ?? null, ownerId ?? null).value;
}

export function claimActorName(item: Opportunity, actor?: string, actorName?: string): { name: string; hint?: string } {
  const named = actorName?.trim();
  const id = actor?.trim();
  // 时间线的 `actorName` 是平台给的动作人名字（PR #58）：先认它，再退回旧推导。
  if (named && !isOpaqueUserId(named)) return { name: named, ...(id && id !== named ? { hint: `操作人 id：${id}` } : {}) };
  const claim = 'claim' in item ? item.claim : undefined;
  const fromClaim = claim?.userName?.trim();
  if (id && claim && claim.userId === id && fromClaim && !isOpaqueUserId(fromClaim)) return { name: fromClaim };
  if (!id) return { name: '某成员' };
  // 一个纯 id 不能当人名：显示「某成员」，把 id 放进 title。
  if (isOpaqueUserId(id)) {
    return { name: '某成员', hint: `认领人 id：${id}（平台没有下发显示名）` };
  }
  // 平台自己发的是一个人名（老服务端 / 演示数据），原样用。
  return { name: id };
}

/** 时间线 + 版本 → 人话。只丢“kind / 标题都不认识”的条目。 */
export function buildChangeFeed(item: Opportunity, timeline: TenderTimelineItem[]): ChangeEntry[] {
  if (isPrivate(item)) {
    return item.timeline.map((entry) => ({ id: entry.id, at: entry.at, title: entry.title, ...(entry.detail ? { detail: entry.detail } : {}) }));
  }
  const entries: ChangeEntry[] = [];
  const versions: TenderVersion[] = 'versions' in item && Array.isArray(item.versions) ? item.versions : [];
  // `v1` 必须写清是哪一种版本：这里全部是公告（招标公告）的版本。
  const byVersion = new Map<number, ChangeEntry>();
  for (const version of versions) {
    const entry: ChangeEntry = { id: `version-${version.version}`, at: version.publishedAt, title: `公告版本 v${version.version}`, ...versionChange(version) };
    byVersion.set(version.version, entry);
    entries.push(entry);
  }
  for (const event of timeline) {
    if (event.kind === 'published' || event.kind === 'correction') {
      const version = event.version;
      const known = version === undefined ? undefined : byVersion.get(version);
      if (known) {
        // 同一件事的两个真源（timeline 事件 + versions[]）：合成一行，不重复两次。
        if (!known.at && event.occurredAt) known.at = event.occurredAt;
        if (!known.detail && !known.details) Object.assign(known, eventChange(event));
        continue;
      }
      entries.push({
        id: event.id,
        at: event.occurredAt,
        title: `公告${event.kind === 'correction' ? '修正' : '发布'}${version === undefined ? '' : ` · 版本 v${version}`}`,
        ...eventChange(event),
      });
    } else if (event.kind === 'claimed') {
      const actor = claimActorName(item, event.actor, event.actorName);
      entries.push({
        id: event.id, at: event.occurredAt, title: `${actor.name}认领商机`,
        ...(actor.hint ? { hint: actor.hint } : {}),
        ...eventChange(event),
      });
    } else if (event.kind === 'released') {
      const actor = claimActorName(item, event.actor, event.actorName);
      entries.push({ id: event.id, at: event.occurredAt, title: `${actor.name}取消认领`, ...(actor.hint ? { hint: actor.hint } : {}), ...eventChange(event) });
    } else if (event.kind === 'analysis') {
      entries.push(analysisEntry(event));
    } else if (event.kind === 'status') {
      const status = event.detail?.trim();
      entries.push({ id: event.id, at: event.occurredAt, title: `状态改为 ${status ? STATUS_FILTER_LABELS[status as FilterStatus] ?? status : '已更新'}` });
    } else if (event.kind === 'news') {
      entries.push({ id: event.id, at: event.occurredAt, title: '相关动态', ...eventChange(event) });
    } else if (event.kind === 'annotation') {
      const deleted = event.payload?.deleted === true;
      const actor = event.actorName?.trim();
      entries.push({
        id: event.id, at: event.occurredAt,
        title: `团队批注${deleted ? ' · 已删除' : event.edited ? ' · 已编辑' : ''}`,
        ...(actor ? { detail: `${actor}${event.detail?.trim() ? `：${event.detail.trim()}` : ''}` } : eventChange(event)),
        ...(deleted ? { hint: '这条批注已软删除，事件保留' } : {}),
      });
    } else if (event.kind === 'feedback') {
      const raw = typeof event.payload?.verdict === 'string' ? event.payload.verdict : '';
      const verdict = /^(?:worthwhile|worth|yes|true)$/i.test(raw) ? '值得' : /^(?:not_worthwhile|not-worth|no|false)$/i.test(raw) ? '不值得' : '';
      entries.push({ id: event.id, at: event.occurredAt, title: '详评反馈', ...(verdict ? { detail: `判定：${verdict}` } : eventChange(event)) });
    } else if (event.kind === 'export') {
      entries.push({ id: event.id, at: event.occurredAt, title: '导出简报', ...eventChange(event) });
    } else if (event.kind === 'attachment') {
      entries.push({ id: event.id, at: event.occurredAt, title: '附件更新', ...eventChange(event) });
    } else if (event.kind === 'archived') {
      const reason = typeof event.payload?.archiveReason === 'string' ? event.payload.archiveReason : null;
      entries.push({ id: event.id, at: event.occurredAt, title: '商机已归档', ...eventChange(event), ...(reason ? { details: [tenderArchiveReasonText(reason)] } : {}) });
    } else if (event.kind === 'restored') {
      entries.push({ id: event.id, at: event.occurredAt, title: '商机已恢复', ...(eventChange(event)) });
    } else if (event.kind === 'shared') {
      entries.push({ id: event.id, at: event.occurredAt, title: '商机已共享', ...eventChange(event) });
    } else if (event.kind === 'stage_changed' || event.kind === 'opportunity_archived'
      || event.kind === 'opportunity_unarchived' || event.kind === 'account_linked') {
      entries.push(timelineEventDetail(event));
    } else {
      // Unknown server kinds degrade neutrally: always `其他动态`; never leak the raw title into hint/tooltip/detail (B14).
      entries.push({ id: event.id, at: event.occurredAt, title: '其他动态' });
    }
  }
  // 变更流按时间从新到旧：打开详情先看到最新一条，而不是从最早的事件往下翻。
  const seen = new Set<string>();
  const deduped = entries.filter((entry) => {
    if (seen.has(entry.id)) return false;
    seen.add(entry.id);
    return true;
  });
  return deduped.sort((a, b) => {
    const left = Date.parse(a.at);
    const right = Date.parse(b.at);
    if (!Number.isFinite(left) && !Number.isFinite(right)) return 0;
    if (!Number.isFinite(left)) return 1;
    if (!Number.isFinite(right)) return -1;
    return right - left;
  });
}

/**
 * 「谁在跟」：认领人 / 跟进状态 / 最近一次动作。三个都是平台已有的事实，
 * 之前一个都没显示（认领人只当 boolean、状态只在 select 里）。
 */
export interface FollowRow { key: string; label: string; value: string; title?: string }
export function followersOf(item: Opportunity, timeline: TenderTimelineItem[], now = Date.now()): FollowRow[] {
  if (isPrivate(item)) return [];
  const claimed = ownerDisplay(item);
  const status = item.followUp?.status;
  const latest = buildChangeFeed(item, timeline)[0];
  return [
    { key: 'claim', label: '认领人', value: claimed.value, ...(claimed.title ? { title: claimed.title } : {}) },
    { key: 'status', label: '跟进状态', value: status ? STATUS_FILTER_LABELS[status as FilterStatus] ?? '状态未知' : '状态未知' },
    // 平台没给发生时间就只写动作，不补一个“—”。
    { key: 'latest', label: '最近动作', value: latest ? (latest.at ? `${latest.title} · ${formatWhen(latest.at, now)}` : latest.title) : '平台还没有变更记录' },
  ];
}

const PARTIAL_REASON_ORDER = ['skipped_budget', 'announcement_content_gaps', 'requirements_not_extracted'] as const;

/** 徽标只放短标签（头部最窄 420），完整句子落在报告头的整行说明区。 */
const PARTIAL_REASON_SHORT_LABELS: Record<string, string> = {
  skipped_budget: '本次未读取原文',
  announcement_content_gaps: '原文有缺失',
  requirements_not_extracted: '要求未抽取',
};

export const SKIPPED_BUDGET_REASON = '本次详评未能读取招标原文（今日正文抓取额度已用完），结论仅基于公告字段，请以原文为准。';
const REQUIREMENTS_REASON = '正文已直接阅读，但招标要求未能完整抽取；要求与匹配结果可能缺失。';
/** `gaps` 为 null 时不写处数：客户端只接受平台 `contentGaps.length`，绝不自数。 */
const announcementGapsReason = (gaps: number | null): string =>
  gaps === null ? '原文有缺失，依据不完整。' : `原文有缺失（${gaps} 处），依据不完整。`;

function warningCodesOf(analysis: Pick<Analysis, 'warnings'> | null | undefined): Set<string> {
  const codes = (Array.isArray(analysis?.warnings) ? analysis.warnings : []).flatMap((warning) =>
    typeof warning?.code === 'string' ? [warning.code] : []);
  return new Set(codes);
}

export interface PartialNotice { badge: string; reasons: string[] }

/**
 * 只在 `partial === true` 时返回标注；`false` 与缺失都不标（我们从不宣称“完整”）。
 * 原因按平台定的严重程度排序：额度 → 缺口 → 要求未抽取；未知 code 只降到「部分完成」。
 * `gapCount` 只接受 `document.contentGaps.length`（>0），客户端绝不自己数缺口。
 */
export function partialNotice(
  analysis: Pick<Analysis, 'partial' | 'warnings'> | null | undefined,
  gapCount: number | null = null,
): PartialNotice | null {
  if (analysis?.partial !== true) return null;
  const codes = warningCodesOf(analysis);
  const reasons: string[] = [];
  if (codes.has('skipped_budget')) reasons.push(SKIPPED_BUDGET_REASON);
  if (codes.has('announcement_content_gaps')) reasons.push(announcementGapsReason(gapCount));
  if (codes.has('requirements_not_extracted')) reasons.push(REQUIREMENTS_REASON);
  const worst = PARTIAL_REASON_ORDER.find((code) => codes.has(code));
  return {
    badge: worst ? `部分完成：${PARTIAL_REASON_SHORT_LABELS[worst]}` : '部分完成',
    reasons,
  };
}

/* ------------------------------------------------------------------ *
 * 首屏「风险与缺口」：只用今天真能拿到的判据。
 *
 * 四个来源（都不推、不近似）：
 * 1. `score.blockers[]` —— 平台判的硬性门槛；
 * 2. `score.risks[]` —— 平台评分里的风险句（同样是平台写的，不是我们推的）；
 * 3. 原文/附件四象限 —— `facts.hasBidFile` × `attachments.length`，两边矛盾时把两边都说出来；
 * 4. 详评 `warnings`（`skipped_budget` 等）与已加载的 `document.status`（missing / outdated）。
 *
 * 资质对标（`qualification.required[]`）平台还没有端点：这里**没有**这个分支，
 * 也不拿正文里的句子顶替。判据为空时只说“平台没有下发”，不编风险。
 * ------------------------------------------------------------------ */

export type RiskTone = 'risk' | 'warn';

export interface RiskItem {
  key: string;
  tone: RiskTone;
  /** 一行结论（加粗那半句）。 */
  title: string;
  /** 一句可验证的说明。 */
  body: string;
  /** 出口：二屏对应的 tab；没有出口就不渲染动作。 */
  target?: DetailTab;
  actionLabel?: string;
}

/**
 * 缺口列表。`document` 只在用户真读过原文时才有（详情页不预取 `/document`），
 * 所以没加载就不提状态：那不是「没有缺口」，那是我们还没问。
 */
export function riskItemsOf(args: {
  item: Opportunity;
  analysis?: Pick<Analysis, 'partial' | 'warnings'> | null;
  attachments?: readonly DocumentAttachmentMeta[];
  document?: TenderDocument | null;
  gapCount?: number | null;
}): RiskItem[] {
  const { item, analysis = null, attachments = [], document = null, gapCount = null } = args;
  if (isPrivate(item)) {
    // 私有行只有本地规则分：它的「风险」是我们自己的提醒，不冒充平台判据。
    return (item.score?.risks ?? [])
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((text, index) => ({ key: `local-risk-${index}`, tone: 'warn' as const, title: text, body: '本地规则评分给出的提醒，不是平台判据。' }));
  }
  const items: RiskItem[] = [];
  const score = item.score as TenderScore | undefined;
  for (const [index, blocker] of (score?.blockers ?? []).entries()) {
    const text = blocker.trim();
    if (!text) continue;
    items.push({
      key: `blocker-${index}`,
      tone: 'risk',
      title: text,
      body: '平台把这条列为硬性门槛：满足不了就不建议投入，先确认能不能满足再看分数。',
    });
  }
  for (const [index, risk] of (score?.risks ?? []).entries()) {
    const text = risk.trim();
    if (!text) continue;
    items.push({ key: `risk-${index}`, tone: 'warn', title: text, body: '平台评分里点名的风险；原始判据只在原文里，这里不替它补细节。', target: 'original', actionLabel: '看原文' });
  }
  // 四象限：标书文件字段 × 附件列表。两边一致时不造风险，说不清时不猜。
  const hasBidFile = item.facts?.hasBidFile;
  const fileCount = attachments.length;
  if (hasBidFile === true && fileCount === 0) {
    items.push({
      key: 'bid-file-empty-attachments',
      tone: 'warn',
      title: '平台标记「有标书文件」，附件列表却是空的',
      body: '两处字段对不上：招标文件这一块现在打不开，评分办法与技术需求只能从公告正文里找。',
      target: 'attachments',
      actionLabel: '看附件',
    });
  }
  if (hasBidFile === false && fileCount > 0) {
    items.push({
      key: 'bid-file-missing-but-attachments',
      tone: 'warn',
      title: `平台标记「没有标书文件」，但附件列表有 ${fileCount} 份`,
      body: '两处字段对不上：附件列表里的那几份仍可以打开、下载，以附件列表为准。',
      target: 'attachments',
      actionLabel: '看附件',
    });
  }
  if (hasBidFile === false && fileCount === 0) {
    items.push({
      key: 'bid-file-absent',
      tone: 'warn',
      title: '平台没有这条商机的标书文件',
      body: '评分办法、技术需求这类附件都不在平台上；招标原文里只有公告正文（能抓到多少算多少）。',
      target: 'original',
      actionLabel: '看原文',
    });
  }
  const partial = partialNotice(analysis, gapCount);
  for (const [index, reason] of (partial?.reasons ?? []).entries()) {
    items.push({
      key: `warning-${index}`,
      tone: 'warn',
      title: partial?.badge ?? '部分完成',
      body: reason,
      target: 'team',
      actionLabel: '读详评',
    });
  }
  if (document?.status === 'missing') {
    items.push({
      key: 'document-missing',
      tone: 'warn',
      title: '平台任何版本都没有抓取到正文',
      body: '公告正文与附件正文都没有：本机补不全，等平台重新抓取。判断只能基于列表字段。',
      target: 'original',
      actionLabel: '看原文',
    });
  }
  if (document?.status === 'outdated') {
    items.push({
      key: 'document-outdated',
      tone: 'warn',
      title: '当前版本没有正文，只有旧版本有',
      body: '旧版正文不下发到客户端，所以这里打不开；平台重新抓取当前版本后会出现。',
      target: 'original',
      actionLabel: '看原文',
    });
  }
  return items;
}

/** 判据为空时的中性说明：只说平台没下发什么，不断言“没有风险”。 */
export const RISK_EMPTY_NOTE = '平台没有下发硬性门槛、评分风险或资质要求字段；原文与附件也没有可核对的缺口。这一块没有判据，不是「没有风险」。';

/** 私有行的同一块说明：这里没有平台字段，只有本地规则分。 */
export const LOCAL_RISK_EMPTY_NOTE = '本地规则只按品类、字段完整度与截止时间算分，没有硬门槛判据。这一块没有可核对的风险。';

export type WriteIntent = 'claim' | 'release' | 'status' | 'feedback' | 'export' | 'cancel-analysis';
export interface WriteConfirmCopy { title: string; body: string; confirmLabel: string; hint?: string }

/**
 * APP 内写操作确认的唯一文案源（原来这些句子写在主进程的原生弹框里）。
 * 硬规定：文案等于行为——新建分析就说新建分析，只改状态就说只改状态，不写
 * 「会更新团队商机记录」这种把新建说成更新的句子。
 */
export function writeConfirmCopy(intent: WriteIntent, args: {
  item?: { title?: string; archiveState?: string; claim?: { userId?: string; userName?: string } | null; followUp?: { ownerUserId?: string; ownerName?: string } | null };
  status?: string;
} = {}): WriteConfirmCopy {
  switch (intent) {
    case 'claim':
      return {
        title: '认领并跟进',
        body: `认领后这条商机记在你名下，团队里其他人能看到是谁在跟；商机字段不变，也不新建分析。${args.item?.title ? `\n${args.item.title}` : ''}`,
        confirmLabel: '确认认领',
      };
    case 'release':
      return { title: '取消认领', body: '取消后这条商机回到未认领，团队其他成员可以认领；商机字段不变。', confirmLabel: '确认取消' };
    case 'status': {
      const label = args.status ? STATUS_FILTER_LABELS[args.status as FilterStatus] ?? args.status : '新状态';
      const archived = args.item?.archiveState === 'archived';
      const resultFill = args.status === 'won' || args.status === 'lost';
      if (archived && resultFill) {
        const unclaimed = !hasCurrentClaim(args.item);
        return {
          title: args.status === 'won' ? '回填中标结果' : '回填未中标结果',
          body: `把结果回填为「${label}」；归档商机只能回填中标或未中标结果，其它状态不可改。`,
          confirmLabel: '确认回填',
          ...(unclaimed ? { hint: UNCLAIMED_ARCHIVED_RESULT_HINT } : {}),
        };
      }
      return {
        title: '更新跟进状态',
        body: `把跟进状态改为「${label}」，可附一条结果说明（≤4000 字）。不新建分析、不改商机其它内容。`,
        confirmLabel: '确认更新',
      };
    }
    case 'feedback':
      return { title: '提交详评反馈', body: '平台只记下你对这条详评的判定（值得 / 不值得）；不改商机记录，也不生成新详评。', confirmLabel: '确认提交' };
    case 'export':
      return { title: '导出团队简报', body: '平台会新建一份当前详评的简报文件并记录审计；不改动商机，也不重新生成详评。', confirmLabel: '确认导出' };
    case 'cancel-analysis':
      return { title: '取消团队详评', body: '取消后正在生成的这次详评会停在中途；已产出的部分结果不会再保留。', confirmLabel: '确认取消' };
  }
}

/** 生成确认框里那行「这到底是什么行为」：之前写「会更新团队商机记录」，实际是新建分析。 */
export const GENERATE_CONFIRM_NOTE = '平台会新建一次团队详评分析（消耗额度），不改动商机的其它字段；已有上一版详评时生成的是新版本。';

/**
 * 「下一步」卡里那句「为什么是它」。只陈述三类已经有的事实：谁在跟、导入带几份附件、详评是不是部分结果。
 * 不写「建议立即投标」这类越权指令（那是判断区的事）。
 */
export function nextStepReason(args: {
  item: Opportunity;
  attachmentCount: number;
  claimName?: string | null;
  partial?: PartialNotice | null;
}): string {
  const { item, attachmentCount, claimName, partial = null } = args;
  if (isPrivate(item)) return '共享后团队才能看到这条；联系人、电话与我的补充不会跟着共享。';
  const withFiles = attachmentCount > 0
    ? `导入写作会带上 ${attachmentCount} 份附件，不会自动开始写。`
    : '平台没有附件，导入写作只用公告字段，不会自动开始写。';
  if (partial) return `详评这次只拿到一部分：先认领并去原文核对，再决定要不要导入。${withFiles}`;
  if (claimName?.trim()) return `${claimName.trim()} 已经在跟这条商机；${withFiles}`;
  return `先认领，团队里其他人就不会重复跟进；${withFiles}`;
}

/**
 * 团队详评摘要的前三行（首屏只给钩子，全文在二屏）：
 * 取平台 `sections[]` 的顺序（不排序），每节一句话；
 * markdown 的标题、粗体与表格分隔行不进摘要（裸 `|---|` 不进 UI）。
 */
export function reportSummaryOf(
  analysis: Pick<Analysis, 'sections'> | null | undefined,
  limit = 3,
): Array<{ key: string; title: string; text: string }> {
  const sections = Array.isArray(analysis?.sections) ? analysis.sections : [];
  return sections.slice(0, limit).flatMap((section) => {
    const text = firstSentence(section.markdown);
    if (!text) return [];
    return [{ key: `section-${section.number}`, title: section.title, text }];
  });
}

/** 一段 markdown 的第一句人话：跳过标题/表格/围栏代码，剥掉行内标记。 */
function firstSentence(markdown: string, max = 90): string {
  for (const raw of markdown.split(/\n+/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('```') || line.startsWith('|') || /^[-=]{2,}$/.test(line)) continue;
    const text = line
      .replace(/^[-*+>]\s+/, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/[*_`]/g, '')
      .trim();
    if (text.length < 4) continue;
    return text.length > max ? `${text.slice(0, max)}…` : text;
  }
  return '';
}

export interface EvidenceBasis {
  main: string;
  details: string[];
  /**
   * 页级事实的独立第二行（只在 `contentGaps` 已经占了主行时才出现）。
   * `contentGaps` 与页级缺口是两件事，永不合并成一句。
   */
  pageGap?: string;
}

/**
 * 「依据」区的优先级阶梯：只显示一条主因，tooltip 按同序列出所有成立的事实。
 * `skipped_budget` / 平台没有原文 / 原文有缺口 / 页级有洞 是四件不同的事，措辞不合并。
 * 第 5 级用“已加载的文档是不是这条商机的”推导，不靠 boolean 标记：
 * 换商机、重新拉取、拉取失败都不会留下旧的「未发现缺失」。
 * 另外第 5 级还要求文档**真的报过** `contentGaps`（契约只有 `[]` 与非空两种状态）：
 * 字段缺失只可能是老服务端，它不知道缺口这回事，所以只能停在「平台原文」，不能代它说「未发现缺失」。
 *
 * 页级缺口的判据只有平台的 `pagesWithoutText`（`pageGapsOf`）：字段缺失与 `[]` 都不出声。
 * 页级有洞时主行把页级事实写出来（`原文已加载，第 3 页没有可提取的文字`），不说「未发现缺失」：
 * 用户问的就是「齐不齐」，那是我们唯一能验证的那句真话。
 * `contentGaps` 非空时主行仍是有 N 处缺口，页级事实变成一句独立的第二行（`pageGap`）。
 */
export function evidenceBasis(
  tenderId: string,
  analysis: Pick<Analysis, 'warnings'> | null | undefined,
  document: TenderDocument | null | undefined,
): EvidenceBasis {
  const details: string[] = [];
  if (warningCodesOf(analysis).has('skipped_budget')) details.push('本次未读取原文（今日正文抓取额度已用完）');
  const loaded = document && document.tenderId === tenderId ? document : null;
  // 契约 §1.4：`missing` = 任何版本都没有正文；`outdated` = 当前版本没有、旧版本有。
  // 两句不同，且都不许说成「平台没有这条商机」（那是另一件事）。
  if (loaded?.status === 'missing') details.push('任何版本都没有正文');
  if (loaded?.status === 'outdated') details.push('当前版本没有正文，旧版本有（我们这边看不到旧版内容）');
  const gaps = loaded?.contentGaps?.length ?? 0;
  if (gaps > 0) {
    details.push(`原文有缺失（${gaps} 处）`);
    // 处数只取平台数；定位不到的缺口不画进任何一组，在这里说明。
    const unlocated = unlocatedGapCount(loaded);
    if (unlocated > 0) details.push(`另有 ${unlocated} 处未定位`);
  }
  // `contentGaps` 缺失 = 老服务端不知道缺口这件事（不是契约状态），不能据此声称没缺失。
  const platformComparedGaps = loaded?.contentGaps !== undefined;
  // 页级：只复述平台给的洞，缺失 / `[]` 都不写（也不写「各页都有文字」这种正面结论）。
  const pageGaps = pageGapsOf(loaded);
  const pageSentence = pageGaps.length ? pageGapLabel(pageGaps) : null;
  const pageSecondLine = pageGaps.length
    ? `另有 ${pageGaps.length} 页没有可提取的文字（第 ${pageGaps.join('、')} 页）`
    : null;

  if (!details.length) {
    // 页级有洞比「未发现缺失」更具体，所以提到主行；仍是一句可验证的真话。
    if (loaded && pageSentence) {
      const pageOnly = `原文已加载，${pageSentence}`;
      return { main: pageOnly, details: [pageOnly] };
    }
    if (!loaded || !platformComparedGaps) return { main: '平台原文', details };
    return { main: '原文未发现缺失', details };
  }
  // 主行已经被更严重的事占着：页级事实自己占一行，不合并进「有 N 处缺失」。
  if (pageSecondLine) {
    details.push(pageSecondLine);
    return { main: details[0], details, pageGap: pageSecondLine };
  }
  return { main: details[0], details };
}

/**
 * 原文缺什么：只写能从平台字段验证的判据（document.status / 附件解析状态 / 已有哪类正文），
 * 不写「可能不全」这种暗示式兜底：那是把“我们不知道”说成“我们知道”。
 */
export function originalScopeNotes(document: TenderDocument, attachments: readonly DocumentAttachmentMeta[] = []): string[] {
  const notes: string[] = [];
  if (document.status === 'missing') notes.push('平台任何版本都没有抓取到正文（状态：未抓取）');
  // 旧版本的正文不下发（契约 §1.4：只返回当前版本），所以这里必须写明看不到，不假装能打开。
  if (document.status === 'outdated') notes.push('公告已更新：当前版本没有正文，旧版本有；旧版内容我们这边看不到（状态：待重抓）');
  const labels = attachmentLabels(attachments, document);
  const rows = attachments.map((attachment, index) => ({ attachment, name: labels[index]! }));
  const failed = rows.filter(({ attachment }) => attachment.parseStatus === 'failed');
  if (failed.length) {
    const names = failed.map(({ attachment, name }) => {
      const reason = parseFailureReasonLabel(attachment.parseFailureReason);
      return reason ? `${name}（${reason}）` : name;
    });
    notes.push(`${failed.length} 个附件解析失败，平台没有它们的正文：${names.join('、')}`);
  }
  // `no_text_layer` 不是失败：单独一句中性说明，不进入上面的失败统计。
  const noTextLayer = rows.filter(({ attachment }) => attachment.parseStatus === 'no_text_layer');
  if (noTextLayer.length) {
    notes.push(`${noTextLayer.length} 个附件无文字层，内容未纳入证据：${noTextLayer.map(({ name }) => name).join('、')}`);
  }
  const pages = document.pages ?? [];
  const hasAnnouncement = pages.some((page) => page.source === 'announcement');
  const hasAttachmentText = pages.some((page) => page.source === 'attachment' || page.source === 'attachment_text');
  if (hasAnnouncement && !hasAttachmentText) notes.push('平台只收录了公告正文，没有附件（招标文件）的正文');
  if (!hasAnnouncement && hasAttachmentText) notes.push('平台只收录了附件正文，没有公告正文');
  return notes;
}

/* ------------------------------------------------------------------ *
 * 额度：四种不同的额度四套说法。客户端**不推算能不能生成**：
 * 每日次数优先读 `dailyAnalysis`（成员 200 也能拿到）；缺失时回落 `automaticUsage`，
 * 那一档的 `{limit:0,used:0}` 是退化数据时必须当“未知”，
 * 允许用户发出请求；真实结论由平台的 429 / QUOTA_EXCEEDED 回答。
 * ------------------------------------------------------------------ */

export type QuotaKind = 'analysis-daily' | 'month-tokens' | 'month-cost' | 'detail-fetch-today';

/** 四种额度互不相干，文案里必须点名是哪一种。 */
export const QUOTA_KIND_LABELS: Readonly<Record<QuotaKind, string>> = {
  'analysis-daily': '每人每日团队详评次数',
  'month-tokens': '每月 token 额度',
  'month-cost': '每月成本额度',
  'detail-fetch-today': '今日正文抓取额度',
};

/** 「本次生成消耗的是哪一档」：确认框里就写这句，不让人猜。 */
export const GENERATE_QUOTA_KIND: QuotaKind = 'analysis-daily';

export interface AnalysisQuota {
  /** 平台给了明确的 used/limit 才算已知；`automaticUsage` 的 `0/0`、负数、缺字段都是“未知”；`dailyAnalysis` 的 `limit=0` 是「不限」。 */
  known: boolean;
  exhausted: boolean;
  used?: number;
  limit?: number;
  /** 计费周期的重置时间（平台原文）。日次数与月额度不是同一个周期。 */
  resetAt?: string;
  /** 平台是否真的报过用量；没读到 /v1/usage 与读到 0/0 是两件事，但都不能推出“用完了”。 */
  read: boolean;
}

const positive = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

/**
 * 每日详评次数的读音：以 `dailyAnalysis` 为准（成员 200 的 `/v1/usage` 只有这一块，它就是
 * 「每日团队详评次数」这一档）；缺失时才回落 `automaticUsage`（老服务端 / 管理员历史回包）。
 *
 * - `dailyAnalysis` 给了数字就是已知；`limit = 0` 按契约是「不限」，永不算用完。
 * - `automaticUsage` 的 `limit <= 0` 是退化数据（本租户真机 `0/0`，平台实际仍接受），一律当未知。
 * 未知时不给警告、不禁用按钮。
 */
export function analysisQuota(usage: Usage | null | undefined): AnalysisQuota {
  const daily = usage?.dailyAnalysis;
  const dailyUsed = positive(daily?.used);
  const dailyLimit = positive(daily?.limit);
  const hasDaily = dailyUsed !== undefined && dailyLimit !== undefined;
  const fallbackUsed = positive(usage?.automaticUsage?.used);
  const fallbackLimit = positive(usage?.automaticUsage?.limit);
  const used = hasDaily ? dailyUsed : fallbackUsed;
  const limit = hasDaily ? dailyLimit : fallbackLimit;
  const resetAt = usage?.resetAt?.trim() || usage?.periodEnd?.trim() || undefined;
  const known = hasDaily ? true : used !== undefined && limit !== undefined && limit > 0;
  return {
    known,
    exhausted: known && limit! > 0 && used! >= limit!,
    ...(used === undefined ? {} : { used }),
    ...(limit === undefined ? {} : { limit }),
    ...(resetAt ? { resetAt } : {}),
    read: usage !== null && usage !== undefined,
  };
}

/** 日档额度的重置口径：平台只给了计费周期，没给“日”的边界；每日 0 点是可验证的那句。 */
const DAILY_RESET = '每天 0 点（本机时区）重新计数';
const periodReset = (resetAt?: string): string =>
  resetAt ? `本月计费周期 ${clockText(resetAt) ?? resetAt} 重置` : '本月计费周期的重置时间平台没有提供';

/** 确认框里的额度警告：只有平台给了明确数字且真的用完才说。 */
export function quotaWarning(quota: AnalysisQuota): string | null {
  if (!quota.known || !quota.exhausted) return null;
  return `${QUOTA_KIND_LABELS[GENERATE_QUOTA_KIND]}已用完（已用 ${quota.used}/${quota.limit}）；${DAILY_RESET}。继续生成可能产生超额费用。`;
}

/** 确认框里的常态提示：说清这次消耗的是哪一档，不提前断言“够/不够”。 */
export function quotaScopeNote(): string {
  const others = (['month-tokens', 'month-cost', 'detail-fetch-today'] as QuotaKind[]).map((kind) => `「${QUOTA_KIND_LABELS[kind]}」`).join('');
  return `本次消耗的是「${QUOTA_KIND_LABELS[GENERATE_QUOTA_KIND]}」，与${others}是四档独立额度。`;
}

/**
 * 平台真的回了额度码（429 / QUOTA_EXCEEDED）之后的那句：点名档位 + 重置口径。
 * 共享码只说“额度不够”时，我们至少把四档拆开、把已知周期写出来，不自己断言是哪一档。
 */
export function quotaFailureCopy(quota: AnalysisQuota): string {
  const head = `平台拒绝了这次生成：额度不够（QUOTA_EXCEEDED）。最可能是「${QUOTA_KIND_LABELS[GENERATE_QUOTA_KIND]}」这一档，${DAILY_RESET}；另三档「${QUOTA_KIND_LABELS['month-tokens']}」「${QUOTA_KIND_LABELS['month-cost']}」「${QUOTA_KIND_LABELS['detail-fetch-today']}」分别按${periodReset(quota.resetAt)}与次日 0 点恢复。`;
  if (quota.known && quota.used !== undefined && quota.limit !== undefined) {
    if (quota.limit === 0) return `${head}本机读到的每日次数：不限（平台已用 ${quota.used}）。`;
    return `${head}本机读到的每日次数：已用 ${quota.used}/${quota.limit}。`;
  }
  // 0/0 这类退化数据：说“读不出来”，不当成“用完了”。
  return `${head}本机读不到有效的每日次数（平台返回 ${quota.used ?? '—'}/${quota.limit ?? '—'}，按“未知”处理）。`;
}
/* ------------------------------------------------------------------ *
 * 每日团队详评次数：契约 `contract-v1.md` §14.2 的 `/v1/usage.dailyAnalysis`。
 *
 * 三件事必须分清，它们是三个不同的事实：
 * - `limit = 0` **表示不限**（当期没配预算也按不限处理）：绝不显示「还剩 0 次」、也不换算百分比；
 * - 成员也能拿到 `/v1/usage`（200 只含 `dailyAnalysis`）；未放行的账号仍是 403：
 *   **不显示次数**（不报错、不显示 0、不显示“未知”），生成按钮也不因此禁用——拿不到数不等于用完了；
 * - `used >= limit > 0` 才是真用完：一句「今日已用完（明日 0 点重置）」，按钮 disabled。
 *
 * 部署前的回包没有 `dailyAnalysis`：读不到就不出声（`unknown`），不猜一个 0 出来。
 * ------------------------------------------------------------------ */

export type DailyQuotaAccess = 'unread' | 'ok' | 'forbidden';
export type DailyQuotaState = 'unread' | 'forbidden' | 'unknown' | 'unlimited' | 'available' | 'exhausted';

export interface DailyQuota {
  state: DailyQuotaState;
  used?: number;
  limit?: number;
  resetAt?: string;
}

/** 「读不到额度」的两种性质：403 是权限（未放行的账号），其余是故障。 */
export function usageForbidden(reason: unknown): boolean {
  if (!reason || typeof reason !== 'object') return false;
  const error = reason as { code?: unknown; status?: unknown };
  return error.status === 403 || error.code === 'FORBIDDEN';
}

/** 每日次数只读平台字段；`limit = 0` = 不限。 */
export function dailyQuota(usage: Usage | null | undefined, access: DailyQuotaAccess = 'ok'): DailyQuota {
  if (access === 'forbidden') return { state: 'forbidden' };
  if (access === 'unread') return { state: 'unread' };
  const daily = usage?.dailyAnalysis;
  const used = positive(daily?.used);
  const limit = positive(daily?.limit);
  if (used === undefined || limit === undefined) return { state: 'unknown' };
  const resetAt = typeof daily?.resetAt === 'string' && daily.resetAt.trim() ? daily.resetAt.trim() : undefined;
  const base = { used, limit, ...(resetAt ? { resetAt } : {}) };
  if (limit === 0) return { state: 'unlimited', ...base };
  if (used >= limit) return { state: 'exhausted', ...base };
  return { state: 'available', ...base };
}

const DAILY_QUOTA_LABEL = '团队详评次数';

/**
 * 额度那一行。`null` = 一行都不渲染（403 / 读不到）：未放行的账号不该被一个他无权看的数字继续困扰。
 * 「今日已用完（明日 0 点重置）」里的「明日 0 点」是契约口径（`resetAt` = 次日零点）；
 * 具体时刻放在 `title` 里，不把 ISO 印在人读的句子里。
 */
export function dailyQuotaLine(quota: DailyQuota): string | null {
  switch (quota.state) {
    case 'unlimited': return `${DAILY_QUOTA_LABEL}：不限`;
    case 'available': return `${DAILY_QUOTA_LABEL}：已用 ${quota.used}/${quota.limit}`;
    case 'exhausted': return `${DAILY_QUOTA_LABEL}：今日已用完（明日 0 点重置）`;
    default: return null;
  }
}

export function dailyQuotaBlocked(quota: DailyQuota): boolean {
  return quota.state === 'exhausted';
}

/** 按钮的 `title`：只说已经被平台证实的那件事（当日次数用完 + 明日恢复）。 */
export function dailyQuotaBlockedReason(quota: DailyQuota): string | null {
  if (!dailyQuotaBlocked(quota)) return null;
  return `${DAILY_QUOTA_LABEL}已用完：明日 0 点重置后恢复（平台口径）。`;
}

const DIMENSIONS: Array<[string, number]> = [['品类匹配', 30], ['场景/客户', 15], ['规模/预算', 15], ['资质门槛', 15], ['区域/服务', 10], ['时间/可投性', 10], ['竞争/历史', 5]];
/** 可显示的评分档位；`excluded` 是状态不是分数档，永不进徽标/筛选项。 */
export const SCORE_BANDS = ['strong', 'follow', 'watch', 'reject'] as const;
const SCORE_BAND_LABELS: Record<(typeof SCORE_BANDS)[number], string> = {
  strong: '强匹配', follow: '可跟进', watch: '观察', reject: '不匹配',
};
/** 未知/excluded band 返回 null：宁可不渲染徽标，也不把英文枚举打到界面上。 */
export function bandLabel(band?: string): string | null {
  return (SCORE_BANDS as readonly string[]).includes(band ?? '')
    ? SCORE_BAND_LABELS[band as (typeof SCORE_BANDS)[number]]
    : null;
}

/**
 * 中标同行 `basis[]` 的措辞表。**语义在服务端（band），措辞在客户端**；
 * 平台新增 band 时这张表要同步，同步点还有 `docs/design/similar-basis-wording.md`。
 * 已知 key + 未约定的 band 走中性词是刻意的：宁可不精确，也不能说错。
 */
const SIMILAR_BASIS_WORDING: Readonly<Record<SimilarBasisKey, Readonly<Record<string, string>>>> = {
  category: { same_family: '同品类', overlap: '品类相近' },
  region: { same_city: '同城', same_province: '同省' },
  amount: { close: '金额接近', near: '金额档接近', far: '金额差距较大' },
};

/** 固定渲染顺序；不依赖 `basis` 数组顺序（契约写了顺序固定，但排一次是零成本）。 */
const SIMILAR_BASIS_ORDER: readonly SimilarBasisKey[] = ['category', 'region', 'amount'];

/** 已知 key、未约定的 band：说“相近”，但不说具体是什么相近。 */
export const SIMILAR_BASIS_NEUTRAL = '该维度相近';
/** `basis` 缺失或为空时的 tooltip：只陈述“平台没给”，不替平台推。 */
export const SIMILAR_BASIS_MISSING = '平台未提供匹配依据';

/**
 * 同类中标区的台头文案。
 *
 * 只说「按相似度排序」与「全部历史」两件平台事实：**不暗示任何时间窗**
 * （没有「近 3 个月」「今年」这类词），也不把一页说成全部（条数另说）。
 */
export const SIMILAR_HISTORY_CAPTION = '按相似度排序的全部历史';

/**
 * 「最近一家」：平台排在最前的那一行（`items[0]`，相似度最高），不自己排序。
 * 中标人优先；没有中标人（`kind=tender`）时才退到标题。日期只写有值的那一半。
 */
export function similarLatestLine(row: SimilarCase | undefined): string | null {
  if (!row) return null;
  const who = row.winnerName?.trim() || row.title?.trim();
  if (!who) return null;
  const when = row.awardedAt ? formatWhen(row.awardedAt) : undefined;
  return `最近一家：${when ? `${who} · ${when}` : who}`;
}

/** 一维 band → 措辞；未知 key 返回 null（不发明维度名）。 */
export function basisWording(key: string, band: string): string | null {
  const table = SIMILAR_BASIS_WORDING[key as SimilarBasisKey];
  if (!table) return null;
  return Object.prototype.hasOwnProperty.call(table, band) ? table[band]! : SIMILAR_BASIS_NEUTRAL;
}

/**
 * 把 `basis` 收成一行（例：「同品类 · 同城 · 金额接近」）。
 * 空数组 / 缺失 / 没有任何可用维度 → `''`，调用方据此不渲染命中行。
 */
export function describeBasis(basis?: readonly SimilarBasis[] | null): string {
  if (!Array.isArray(basis) || basis.length === 0) return '';
  const byKey = new Map<SimilarBasisKey, string>();
  for (const entry of basis) {
    if (!entry || typeof entry.key !== 'string' || typeof entry.band !== 'string') continue;
    // 同一个 key 只算一次（契约不会重复；重复时取第一条，避免顺序影响结果）。
    if (byKey.has(entry.key as SimilarBasisKey)) continue;
    const wording = basisWording(entry.key, entry.band);
    if (wording) byKey.set(entry.key as SimilarBasisKey, wording);
  }
  return SIMILAR_BASIS_ORDER.filter((key) => byKey.has(key)).map((key) => byKey.get(key)!).join(' · ');
}

/**
 * 「接口还没上线」与「请求失败」必须分开：404 / 501 / not-implemented 是平台在回答我们，
 * 网络错误与 5xx 是我们的问题。按结构判断 `TenderRadarError`（跨 bundle 不用 instanceof）。
 */
export function similarEndpointMissing(reason: unknown): boolean {
  if (!reason || typeof reason !== 'object') return false;
  const error = reason as { code?: unknown; status?: unknown; message?: unknown };
  if (error.status === 404 || error.status === 501) return true;
  if (error.code === 'NOT_FOUND') return true;
  return typeof error.message === 'string' && /not[\s_-]?implemented|未实现|未开放|unsupported/i.test(error.message);
}
export function scoreLocally(input: Pick<PrivateOpportunity, 'title' | 'description' | 'category' | 'region' | 'budget' | 'deadline'>): TenderScore {
  const text = `${input.title} ${input.description ?? ''}`.toLocaleLowerCase();
  const complete = [input.category, input.region, input.budget, input.deadline].filter(Boolean).length;
  const intended = Math.max(0, Math.min(96, 42 + complete * 7 + (/净水|饮水|直饮水|开水器/.test(text) ? 12 : 0) + (/维保|服务/.test(text) ? 4 : 0) - (!input.deadline || (daysLeft(input.deadline) ?? -1) < 0 ? 18 : 0)));
  // 契约：total === sum(dimensions)。先算分项，再求和出 total，避免 85 vs 86 的自相矛盾。
  const dimensions = DIMENSIONS.map(([key, max], index) => {
    const ratio = Math.min(1, intended / 100 + (index === 3 ? -0.1 : 0));
    return { key, max, score: Math.max(0, Math.min(max, Math.round(max * ratio))), reason: '本地规则评分', evidence: [] };
  });
  const total = dimensions.reduce((sum, dimension) => sum + dimension.score, 0);
  const band: ScoreBand = total >= 80 ? 'strong' : total >= 65 ? 'follow' : total >= 45 ? 'watch' : 'reject';
  return {
    type: 'quick', total, band, confidence: complete >= 3 ? 'medium' : 'low',
    dimensions,
    reasons: ['按品类、字段完整度与截止时间进行本地规则评分'], risks: ['信息可能不完整，请核对公告'], blockers: [], rubricVersion: 'local-v1', modelVersion: 'rules',
  };
}
export interface PrivacyFlags { privateModelAllowed: boolean; personalContextAllowed: boolean }
function modelOpportunity(item: Opportunity) {
  const text = (value?: string) => value ? redactContactData(value) : value;
  return {
    id: item.id, title: text(item.title), buyer: text(item.buyer), region: text(item.region), category: text(item.category),
    budget: isPrivate(item) ? item.budget : item.budget?.amount, deadline: item.deadline,
    score: item.score?.total, band: item.score?.band,
    hasDetail: isPrivate(item) ? false : item.hasDetail,
    ...(isPrivate(item) ? { private: true as const } : {}),
  };
}
export interface ViewSnapshotCounts { visible: number; total: number; strong: number; dueWithin7d: number; following: number }
/**
 * Projection of the current surface state, pushed to main so the model can look at
 * "the screen" through `radar.view.get` instead of receiving an injected context pack.
 * Private rows only leave the renderer when the user enabled "我的商机"; main re-checks
 * the persisted switches before serving the snapshot.
 */
export function buildViewSnapshot(args: {
  filters: Filters; visible: Opportunity[]; selected: Opportunity | null; counts: ViewSnapshotCounts;
  privacy: PrivacyFlags; selectedDetail?: { analysisVersion?: number; analysisStatus?: string; attachments?: number; tab?: string } | null;
  ui: { view: 'list' | 'detail'; offline: boolean; mode: 'mock' | 'live' | null; detailError?: string | null; chatOpen: boolean };
  contextMode?: ContextMode;
}) {
  const allowPrivate = args.privacy.privateModelAllowed;
  const contextMode: ContextMode = args.contextMode ?? 'list';
  // 「不带上下文」= 推空内容而不是停推。停推会让 TTL（10 分钟）到期后 radar.view.get 变成
  // “没有快照”，模型就分不清“用户不想给上下文”和“面板状态拿不到”。所以心跳照发，
  // 只是 visible/selected 清空、筛选条件不带（那些是行内容的线索），计数照留。
  const noContext = contextMode === 'none';
  const shell = {
    scope: args.filters.scope,
    contextMode,
    counts: args.counts,
    ui: { ...args.ui, detailError: args.ui.detailError ? redactContactData(args.ui.detailError) : undefined },
    privacy: { privateModelAllowed: allowPrivate, personalContextAllowed: args.privacy.personalContextAllowed },
  };
  if (noContext) return { ...shell, filters: {}, hiddenPrivateItems: 0, visible: [], selected: null };
  // Count what is withheld so the model knows the view is partial instead of assuming
  // "no private rows = nothing private on screen".
  const hiddenPrivateItems = allowPrivate ? 0 : args.visible.filter((item) => isPrivate(item)).length;
  // Ship a bounded window; main trims to 30 and reports `truncated`, while counts.visible
  // carries the full matching count so the model never mistakes the window for the list.
  const visible = args.visible
    .filter((item) => allowPrivate || !isPrivate(item))
    .slice(0, 60)
    .map(modelOpportunity);
  const selected = args.selected && (allowPrivate || !isPrivate(args.selected))
    ? { ...modelOpportunity(args.selected), ...(args.selectedDetail ?? {}) }
    : null;
  return {
    ...shell,
    filters: {
      q: redactContactData(args.filters.q), category: args.filters.category, region: args.filters.region, band: args.filters.band,
      status: args.filters.status, urgent: args.filters.urgent, hasDetail: args.filters.hasDetail, sort: args.filters.sort,
    },
    hiddenPrivateItems,
    visible,
    selected,
  };
}
/** Strip path separators and reserved characters so a Windows/macOS save dialog cannot fail silently. */
/** Extensions the main process will hand to the OS (kept in sync by a parity test). */
export const OPENABLE_ATTACHMENT_EXTENSIONS: readonly string[] = [
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'csv', 'md', 'rtf', 'ofd',
  'png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'tif', 'tiff', 'zip',
];
export function openableInPlace(name: string): boolean {
  const ext = /.([A-Za-z0-9]{1,8})$/.exec(name)?.[1]?.toLowerCase();
  return Boolean(ext && OPENABLE_ATTACHMENT_EXTENSIONS.includes(ext));
}
/**
 * 本地手动附件的最终文件名：原文件名命中联系方式脱敏时换成稳定回退名。
 * 回退 token 只保留字母与连字符（数字映射成字母），因此不会再命中电话/座机脱敏正则；
 * 保留原扩展名，让预览/本机打开/下载仍按原类型处理。
 */
function attachmentFallbackToken(attachmentId: string): string {
  const mapped = attachmentId.replace(/[0-9]/g, (digit) => 'ghijklmnop'[Number(digit)]!);
  const token = mapped.replace(/[^A-Za-z-]/g, '').replace(/-+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
  return token || 'file';
}
export function attachmentName(name: string, attachmentId: string): string {
  if (!containsContactData(name) && !/(?:\+?86[-\s]?)?1[3-9]\d{9}/.test(name)) return name;
  const ext = /\.([A-Za-z0-9]{1,8})$/.exec(name)?.[0] ?? '';
  return `附件-${attachmentFallbackToken(attachmentId)}${ext}`;
}
export function safeFilename(name: string, fallback = '下载'): string {
  const base = name
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[. ]+|[. ]+$/g, '')
    .slice(0, 120);
  return base || fallback;
}
export function formatWhen(value?: string | null, now = Date.now()): string {
  if (!value) return '—';
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return String(value).slice(0, 16);
  const date = new Date(at);
  const pad = (n: number) => String(n).padStart(2, '0');
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const sameDay = new Date(now).toDateString() === date.toDateString();
  if (sameDay) return `今天 ${time}`;
  const yesterday = new Date(now - 86_400_000);
  if (yesterday.toDateString() === date.toDateString()) return `昨天 ${time}`;
  const sameYear = new Date(now).getFullYear() === date.getFullYear();
  const datePart = sameYear ? `${pad(date.getMonth() + 1)}-${pad(date.getDate())}` : `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return `${datePart} ${time}`;
}
export function parseAnnouncementLocally(text: string): Partial<PrivateOpportunity> {
  const clean = redactContactData(text);
  const deadline = clean.match(/20\d{2}[-年/.]\d{1,2}[-月/.]\d{1,2}日?/)?.[0].replace(/[年月.]/g, '-').replace(/日$/, '').replace(/\//g, '-');
  const budget = clean.match(/(?:预算|金额)[^0-9]{0,8}(\d+(?:\.\d+)?)\s*(万|元)/);
  const category = ['直饮水', '商用净水', '办公饮水', '维保服务', '开水器'].find((value) => clean.includes(value));
  const region = clean.match(/(?:地区|地点)[：:\s]*([\p{Script=Han}]{2,12}(?:省|市|区))/u)?.[1];
  return {
    title: clean.split(/\n|[。；]/).find((line) => line.trim().length >= 4)?.slice(0, 100) || '粘贴的公告',
    description: clean.slice(0, 5000), deadline,
    category: category ?? '其他', region,
    budget: budget ? Number(budget[1]) * (budget[2] === '万' ? 10_000 : 1) : undefined,
  };
}
export function localExport(item: Opportunity, notes: readonly PersonalNote[] = []): string {
  const body = [item.title, `品类：${item.category}`, `地区：${item.region}`, `采购人：${item.buyer ?? '待补充'}`, `截止：${item.deadline ?? '待确认'}`, `快评：${item.score?.total ?? '未评分'}`, item.kind === 'private' ? item.description ?? '' : item.summary];
  const noteLines = notes.flatMap((note) => {
    const text = note.text.trim();
    if (!text) return [];
    const anchor = note.anchor?.trim();
    const createdAt = note.createdAt?.trim();
    const meta = [anchor ? `锚点：${anchor}` : '', createdAt ? `时间：${createdAt}` : ''].filter(Boolean).join(' · ');
    return [`- ${text}${meta ? `（${meta}）` : ''}`];
  });
  if (noteLines.length) body.push(`我的补充：\n${noteLines.join('\n')}`);
  return body.filter(Boolean).join('\n\n');
}

/* ------------------------------------------------------------------ *
 * P2-News pure model helpers (PR-1)
 * ------------------------------------------------------------------ */

export function newsKindLabel(kind?: string | null): string {
  if (kind === 'policy') return '政策';
  if (kind === 'news') return '新闻';
  return typeof kind === 'string' ? kind : '';
}

/** Display value for a nullable publishedAt: null/blank => no time line (never "未知"/fabricated). */
export function newsPublishedAt(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

export interface NewsFieldRow { key: string; label: string; value: string }

/** Detail field rows: only present non-blank values; missing/null never become placeholders. */
export function newsFieldRows(item: Partial<NewsDetailItem> | NewsItem | null | undefined): NewsFieldRow[] {
  if (!item || typeof item !== 'object') return [];
  const rows: NewsFieldRow[] = [];
  const add = (key: string, label: string, value: unknown): void => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (trimmed) rows.push({ key, label, value: trimmed });
  };
  add('issuer', '发布方', (item as Partial<NewsDetailItem>).issuer);
  add('channel', '渠道', (item as Partial<NewsDetailItem>).channel);
  add('effectiveFrom', '生效开始', (item as Partial<NewsDetailItem>).effectiveFrom);
  add('effectiveTo', '生效结束', (item as Partial<NewsDetailItem>).effectiveTo);
  return rows;
}

export interface NewsEmptyStateInput {
  pagingEnabled: boolean;
  filter?: 'all' | 'policy' | 'news';
  offline?: boolean;
  hasData?: boolean;
}

export function newsEmptyStateCopy(input: NewsEmptyStateInput): string {
  if (input.offline && input.hasData) return '离线 · 显示本次会话已加载的动态';
  if (input.offline) return '离线，动态需联网查看';
  if (input.pagingEnabled && input.filter && input.filter !== 'all') return `没有「${newsKindLabel(input.filter)}」动态`;
  if (input.pagingEnabled) return '当前时间窗内没有动态';
  return '暂无动态';
}

export interface NewsTickerState {
  busy: boolean;
  offline: boolean;
  offlineEmpty: boolean;
  status: { text: string; tone: 'ok' | 'warn' | 'busy' };
  message?: string;
}

export function newsTickerState(input: {
  loading?: boolean;
  offline?: boolean;
  hasData?: boolean;
  errorText?: string | null;
  errorCode?: string | null;
}): NewsTickerState {
  const hasData = input.hasData === true;
  if (input.loading) {
    return { busy: true, offline: input.offline === true, offlineEmpty: false, status: { text: '正在加载动态', tone: 'busy' }, message: '正在加载动态…' };
  }
  if (input.offline) {
    return {
      busy: false, offline: true, offlineEmpty: !hasData,
      status: { text: '离线', tone: 'warn' },
      message: hasData ? '离线 · 显示本次会话已加载的动态' : '离线，动态需联网查看',
    };
  }
  if (input.errorText) {
    return {
      busy: false, offline: false, offlineEmpty: false,
      status: { text: '动态暂不可用', tone: 'warn' },
      message: input.errorCode === 'VALIDATION_ERROR' ? `动态查询参数无效：${input.errorText}` : `动态暂不可用：${input.errorText}`,
    };
  }
  return { busy: false, offline: false, offlineEmpty: false, status: { text: '动态已加载', tone: 'ok' } };
}

export function unreadCount(newsRead?: Record<string, string> | null, items: ReadonlyArray<{ id: string }> = []): number {
  const map = newsRead && typeof newsRead === 'object' ? newsRead : {};
  return items.filter((item) => !Object.prototype.hasOwnProperty.call(map, item.id)).length;
}

export interface NewsDetailCopy {
  summary: string;
  sourceLine: string | null;
  timeLine: string | null;
  effectiveLine: string | null;
  kindLine: string | null;
  url: string | null;
}

export function newsDetailCopy(item: Partial<NewsDetailItem> | NewsItem | null | undefined): NewsDetailCopy {
  const source = item && typeof item === 'object' ? item as Partial<NewsDetailItem> : {};
  const summary = typeof source.summary === 'string' && source.summary.trim() ? source.summary : '平台未提供摘要';
  const fieldRows = newsFieldRows(source);
  const fieldValue = (key: string): string | undefined => fieldRows.find((row) => row.key === key)?.value;
  const sourceParts: string[] = [];
  if (typeof source.source === 'string' && source.source.trim()) sourceParts.push(`来源：${source.source.trim()}`);
  const issuer = fieldValue('issuer');
  const channel = fieldValue('channel');
  if (issuer) sourceParts.push(`发布方：${issuer}`);
  if (channel) sourceParts.push(`渠道：${channel}`);
  const sourceLine = sourceParts.length ? sourceParts.join(' · ') : null;
  const publishedAt = newsPublishedAt(source.publishedAt ?? null);
  const timeLine = publishedAt ? `发布时间：${publishedAt}` : null;
  const from = fieldValue('effectiveFrom') ?? null;
  const to = fieldValue('effectiveTo') ?? null;
  const effectiveLine = from && to ? `生效时间：${from} 至 ${to}` : from ? `生效时间：${from}` : to ? `生效时间：至 ${to}` : null;
  const kindLine = typeof source.kind === 'string' && source.kind.trim() ? newsKindLabel(source.kind) : null;
  const url = typeof source.url === 'string' && source.url.trim() ? source.url.trim() : null;
  return { summary, sourceLine, timeLine, effectiveLine, kindLine, url };
}

/* ------------------------------------------------------------------ *
 * P2 CRM-A model helpers (spec §3.1#21)
 * ------------------------------------------------------------------ */

export const STAGE_LABELS: Record<Stage, string> = {
  lead: '线索',
  following: '跟进',
  bidding: '投标中',
  submitted: '已投标',
  won: '已中标',
  lost: '未中标',
};
export const STAGE_FILTER_LABELS: Record<Stage, string> = STAGE_LABELS;
export const STAGE_FILTER_OPTIONS: ReadonlyArray<{ value: Stage | ''; label: string }> = [
  { value: '', label: '全部' },
  { value: 'lead', label: STAGE_LABELS.lead },
  { value: 'following', label: STAGE_LABELS.following },
  { value: 'bidding', label: STAGE_LABELS.bidding },
  { value: 'submitted', label: STAGE_LABELS.submitted },
  { value: 'won', label: STAGE_LABELS.won },
  { value: 'lost', label: STAGE_LABELS.lost },
];

export function stageLabel(stage?: string | null): string {
  if (stage && Object.prototype.hasOwnProperty.call(STAGE_LABELS, stage)) return STAGE_LABELS[stage as Stage];
  return stage ?? '';
}

/** Legacy `status` mirror fallback for abnormal responses missing `stage` (spec §3.3). */
export function stageFromStatusMirror(status?: string | null): { stage: Stage; paused: boolean; hint?: string } {
  if (status === 'won') return { stage: 'won', paused: false };
  if (status === 'lost') return { stage: 'lost', paused: false };
  if (status === 'paused') return { stage: 'following', paused: true, hint: '旧状态字段：已暂停，按阶段规则显示为跟进' };
  if (status === 'following') return { stage: 'following', paused: false };
  return { stage: 'lead', paused: false };
}

export function accountMatchBaseCopy(accountMatch?: AccountMatch | string | null): string | null {
  if (accountMatch === 'exact_credit') return '客户按统一社会信用代码精确匹配';
  if (accountMatch === 'exact_name') return '客户信息由平台按名称精确匹配建立，待管理员核实/可归并';
  if (accountMatch === 'created') return '客户由平台按名称新建，待管理员核实/可归并';
  return null;
}

export function accountMatchCopy(accountMatch?: AccountMatch | string | null, creditCodeMissing = false): string | null {
  const base = accountMatchBaseCopy(accountMatch);
  if (!base) return null;
  return creditCodeMissing ? `${base} · 统一社会信用代码缺失` : base;
}

export function creditCodeMissingMarker(creditCodeMissing?: boolean): string | null {
  return creditCodeMissing === true ? '统一社会信用代码缺失' : null;
}

export function opportunityOwnerLabel(ownerName?: string | null, ownerId?: string | null): { value: string; title?: string } {
  const id = typeof ownerId === 'string' ? ownerId.trim() : '';
  if (!id) return { value: '未认领' };
  const name = typeof ownerName === 'string' ? ownerName.trim() : '';
  if (name && !isOpaqueUserId(name)) return { value: name, title: `认领人 id：${id}` };
  return { value: '已认领（其他成员）', title: `认领人 id：${id}（平台没有下发显示名）` };
}

export function ownerDisplayByFields(ownerName?: string | null, ownerId?: string | null): string {
  return opportunityOwnerLabel(ownerName, ownerId).value;
}

export function opportunityClientCol(accountId?: string | null, accountName?: string | null): string {
  if (!accountId) return '未关联客户';
  return accountName?.trim() || '未关联客户';
}

export function accountDisplayName(account?: { name?: string } | null, fallback?: string | null): string {
  return account?.name?.trim() || fallback?.trim() || '未关联客户';
}

export function accountListCols(item: AccountListItem): {
  name: string;
  creditCode: string | null;
  creditCodeMissing: boolean;
  aliasCount: number;
  opportunityCount: number;
  updatedAt: string;
} {
  return {
    name: item.name,
    creditCode: item.creditCode ?? null,
    creditCodeMissing: item.creditCodeMissing === true,
    aliasCount: item.aliasCount,
    opportunityCount: item.opportunityCount,
    updatedAt: item.updatedAt,
  };
}

export function opportunityTitle(title?: string | null): string {
  return title?.trim() || '未命名跟进';
}

export function opportunityUpdatedAt(value?: string | null): string {
  return formatWhen(value ?? '') || (value ?? '');
}

export function opportunityEmptyCopy(filtered: boolean): { title: string; hint: string } {
  return filtered
    ? { title: '没有符合条件的跟进', hint: '清除筛选后可查看全部在跟商机。' }
    : { title: '还没有在跟的商机', hint: '在「招标公告」里认领一条，它会出现在这里。' };
}

/** B8/B17: unified local contact write-back (upsert + primary clearing + createdAt/id sort; no second GET). */
export function applyContactWriteLocal(contacts: readonly Contact[], contact: Contact): Contact[] {
  const exists = contacts.some((item) => item.id === contact.id);
  let next: Contact[] = exists
    ? contacts.map((item) => (item.id === contact.id ? contact : item))
    : [...contacts, contact];
  if (contact.isPrimary === true) {
    next = next.map((item) => (
      item.id !== contact.id && item.accountId === contact.accountId && item.isPrimary
        ? { ...item, isPrimary: false }
        : item
    ));
  }
  return next.sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
    if (a.id === b.id) return 0;
    return a.id < b.id ? -1 : 1;
  });
}

const P1_TIMELINE_KINDS = new Set([
  'published', 'correction', 'claimed', 'released', 'analysis', 'status', 'news',
  'annotation', 'feedback', 'export', 'attachment', 'archived', 'restored', 'shared',
]);
const P2_TIMELINE_KINDS = new Set(['stage_changed', 'opportunity_archived', 'opportunity_unarchived', 'account_linked']);

export function timelineKindLabel(kind: string): string {
  if (kind === 'stage_changed') return '阶段变更';
  if (kind === 'opportunity_archived') return '商机归档';
  if (kind === 'opportunity_unarchived') return '商机恢复';
  if (kind === 'account_linked') return '关联客户';
  return '其他动态';
}

function timelineActorLine(event: TenderTimelineItem): string | undefined {
  const name = event.actorName?.trim();
  if (name && !isOpaqueUserId(name)) return name;
  const id = event.actor?.trim();
  if (id && !isOpaqueUserId(id)) return id;
  return undefined;
}

/** Shared P2/P1 event renderer; unknown kinds are always neutral `其他动态` and never leak raw titles. */
export function timelineEventDetail(event: TenderTimelineItem): ChangeEntry {
  const base: ChangeEntry = { id: event.id, at: event.occurredAt, title: event.title, kind: event.kind };
  const actorName = timelineActorLine(event);
  const withActor = actorName ? { ...base, actorName } : base;
  if (!P1_TIMELINE_KINDS.has(event.kind) && !P2_TIMELINE_KINDS.has(event.kind)) {
    return { id: event.id, at: event.occurredAt, title: '其他动态', kind: event.kind, ...(actorName ? { actorName } : {}) };
  }
  if (event.kind === 'stage_changed') {
    const payload = event.payload ?? {};
    const from = typeof payload.from === 'string' ? payload.from : undefined;
    const to = typeof payload.to === 'string' ? payload.to : undefined;
    const rollback = payload.rollback === true;
    const pausedFrom = payload.pausedFrom === true;
    const pausedTo = payload.pausedTo === true;
    const note = typeof payload.note === 'string' && payload.note.trim() ? payload.note.trim() : undefined;
    const title = event.title?.trim() || (rollback ? '阶段回退' : '阶段变更');
    let detail: string | undefined;
    if (from && to && from === to) {
      if (pausedFrom !== pausedTo) detail = `暂停状态：${pausedTo ? '已暂停' : '未暂停'}`;
    } else if (from || to) detail = `${stageLabel(from)} → ${stageLabel(to)}`;
    if (note) detail = detail ? `${detail} · ${note}` : note;
    return {
      ...withActor,
      title,
      ...(detail ? { detail } : {}),
      ...(rollback ? { badge: '管理员回退' } : {}),
    };
  }
  if (event.kind === 'opportunity_archived') {
    const payload = event.payload ?? {};
    const reasonLabel = opportunityArchiveReasonLabel(typeof payload.reason === 'string' ? payload.reason : null);
    return {
      ...withActor,
      title: event.title?.trim() || '商机归档',
      ...(reasonLabel ? { detail: reasonLabel } : {}),
    };
  }
  if (event.kind === 'opportunity_unarchived') {
    const payload = event.payload ?? {};
    const reasonLabel = opportunityArchiveReasonLabel(typeof payload.previousReason === 'string' ? payload.previousReason : null);
    return {
      ...withActor,
      title: event.title?.trim() || '商机恢复',
      ...(reasonLabel ? { detail: `原归档原因：${reasonLabel}` } : {}),
    };
  }
  if (event.kind === 'account_linked') {
    const payload = event.payload ?? {};
    const copy = accountMatchBaseCopy(typeof payload.accountMatch === 'string' ? payload.accountMatch : null);
    const missing = payload.creditCodeMissing === true ? '统一社会信用代码缺失' : undefined;
    const detail = [copy, missing].filter(Boolean).join(' · ') || undefined;
    return { ...withActor, title: event.title?.trim() || '关联客户', ...(detail ? { detail } : {}) };
  }
  if (event.kind === 'claimed' || event.kind === 'released') {
    const name = timelineActorLine(event) ?? '某成员';
    return { ...withActor, title: `${name}${event.kind === 'claimed' ? '认领' : '取消认领'}商机`, ...eventChange(event) };
  }
  if (event.kind === 'analysis') return analysisEntry(event);
  if (event.kind === 'status') {
    const status = event.detail?.trim();
    return { ...withActor, title: `状态改为 ${status ? STATUS_FILTER_LABELS[status as FilterStatus] ?? status : '已更新'}` };
  }
  if (event.kind === 'published' || event.kind === 'correction') {
    return { ...withActor, title: event.title?.trim() || `公告${event.kind === 'correction' ? '修正' : '发布'}`, ...eventChange(event) };
  }
  return { ...withActor, title: event.title?.trim() || timelineKindLabel(event.kind), ...eventChange(event) };
}

/** Opportunity detail timeline: keep strict server order, dedupe by id (first wins), no local re-sort. */
export function buildOpportunityTimeline(events: TenderTimelineItem[]): Array<ChangeEntry & { rollback?: boolean }> {
  const seen = new Set<string>();
  const entries: Array<ChangeEntry & { rollback?: boolean }> = [];
  for (const event of events) {
    if (!event) continue;
    const id = typeof event.id === 'string' && event.id ? event.id : `${event.kind}-${event.occurredAt ?? ''}-${event.title}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const entry = timelineEventDetail({ ...event, id });
    entries.push({ ...entry, ...(event.kind === 'stage_changed' && event.payload?.rollback === true ? { rollback: true } : {}) });
  }
  return entries;
}

/** D4: locale-stable short deadline (`MM-DD HH:mm`), never a raw ISO slice. */
export function deadlineShort(value?: string | null): string {
  if (!value) return '待确认';
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return String(value).slice(0, 16);
  const date = new Date(at);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Effective stage for legacy status UI (additive stage first, else old status mirror). */
export function effectiveStageOf(item: Opportunity): Stage {
  if (isPrivate(item)) return 'lead';
  const direct = (item as { stage?: unknown }).stage;
  if (direct === 'lead' || direct === 'following' || direct === 'bidding' || direct === 'submitted' || direct === 'won' || direct === 'lost') return direct;
  return stageFromStatusMirror(item.followUp?.status).stage;
}

/** D7: contract §5.6 legacy /status is a no-op for terminal/bidding/submitted downgrades. */
export function legacyStatusBlockedReason(item: Opportunity, target: string): string | null {
  if (isPrivate(item)) return null;
  const archived = (item as { archiveState?: string }).archiveState === 'archived';
  if (archived && target !== 'won' && target !== 'lost') return '归档商机仅可回填中标或未中标结果。';
  if (target === 'won' || target === 'lost') return null;
  const stage = effectiveStageOf(item);
  if (stage === 'won' || stage === 'lost') return '终态不会通过旧状态接口降级，请联系管理员回退。';
  if (stage === 'bidding' || stage === 'submitted') return '当前阶段不会通过旧状态接口降级；请使用跟进阶段或联系管理员回退。';
  return null;
}

export function legacyStatusHint(item: Opportunity): string | null {
  if (isPrivate(item)) return null;
  const stage = effectiveStageOf(item);
  if (stage === 'won' || stage === 'lost') return '终态不会通过旧状态接口降级，请联系管理员回退。';
  if (stage === 'bidding' || stage === 'submitted') return '当前阶段不会通过旧状态接口降级；请使用跟进阶段或联系管理员回退。';
  return null;
}

export function legacyStatusValue(item: Opportunity): FilterStatus {
  if (!isPrivate(item)) {
    const direct = (item as { stage?: unknown }).stage;
    if (direct === 'lead' || direct === 'following' || direct === 'bidding' || direct === 'submitted' || direct === 'won' || direct === 'lost') {
      // 权威 additive stage wins over legacy followUp.status (old /status no-op can leave them stale).
      if (direct === 'won' || direct === 'lost') return direct;
      if (direct === 'following') return (item as { paused?: boolean }).paused === true ? 'paused' : 'following';
      if (direct === 'bidding' || direct === 'submitted') return 'following';
      return 'new';
    }
  }
  const status = !isPrivate(item) ? item.followUp?.status : item.status;
  if (status && Object.prototype.hasOwnProperty.call(STATUS_FILTER_LABELS, status)) return status as FilterStatus;
  return 'new';
}

export const P2_ARCHIVE_BANNER_NOTE = ARCHIVED_BANNER_NOTE;
export const CONTACTS_READONLY_NOTE = '已归档跟进的联系人仅供查看；新增或编辑联系人请在客户详情页操作。';
export const UNLINKED_ACCOUNT_CONTACT_NOTE = '该跟进尚未关联客户，暂不能添加联系人';
export const CONTACTS_MANAGE_IN_ACCOUNT_LABEL = '在客户详情中管理联系人';
export const LOCAL_CONTACT_ISOLATION_NOTE = '本机联系人不会自动同步到平台客户；需要共享请在平台联系人中重新录入';
export const ACCOUNT_ORIGINAL_BUYER_NOTE = '公告中的原始采购人名称保留在公告层，不因客户归并而改写。';
export const ACCOUNT_EMPTY_HINT = '客户由平台按公告采购人归并生成；疑似重复由管理员确认。';
export const MULTI_TENDER_NOTE = '多条公告由平台归并到同一跟进';
export const ACCOUNT_LINK_ORIGINAL_BUYER_NOTE = '原始采购人保留在公告中，客户归并由平台完成';

