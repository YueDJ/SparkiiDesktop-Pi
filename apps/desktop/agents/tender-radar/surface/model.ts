import type { Analysis, DocumentPage, ScoreBand, ScoreUnavailableCode, Tender, TenderAttachment, TenderDocument, TenderFacts, TenderScore, TenderTimelineItem, TenderVersion } from '@sparkii/connectors';
import { redactContactData } from '@sparkii/connectors/src/tender-radar/index.js';

export { containsContactData, redactContactData } from '@sparkii/connectors/src/tender-radar/index.js';

export const AGENT_ID = 'tender-radar';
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
export interface PersonalNote { id: string; tenderId: string; anchor?: string; text: string; createdAt: string; basedOn: number }
export interface SharedManualRecord { privateId: string; tenderId: string; sharedAt: string; item: PrivateOpportunity }
export interface PersonalStoreData {
  manual: PrivateOpportunity[];
  shared: SharedManualRecord[];
  overlays: Record<string, PersonalNote[]>;
  isolatedSessions: string[];
  privacy?: PrivacyFlags;
}
export type SortKey = 'recommended' | 'latest' | 'deadline' | 'score' | 'budget';
export interface Filters { q: string; category: string; region: string; band: string; status: string; urgent: boolean; hasDetail: boolean; scope: Scope; sort: SortKey }
export const DEFAULT_FILTERS: Filters = { q: '', category: 'all', region: 'all', band: 'all', status: 'all', urgent: false, hasDetail: false, scope: 'all', sort: 'recommended' };
export const isPrivate = (item: Opportunity): item is PrivateOpportunity => item.kind === 'private';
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
  return items.filter((item) => {
    if (filters.scope === 'team' && isPrivate(item)) return false;
    if (filters.scope === 'private' && !isPrivate(item)) return false;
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
export function teamTabs(): DetailTab[] { return ['team', 'personal', 'original', 'attachments', 'cases']; }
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
  /** One readable sentence (legacy path). */
  detail?: string;
  /** Platform sentences, rendered one per line and never re-formatted. */
  details?: string[];
}
export interface DocumentGroup {
  key: string;
  title: string;
  text: string;
  kind: 'page' | 'announcement' | 'attachment' | 'unlabeled';
}

/**
 * 原文分组只有一条分支：
 * - 老形状（没有任何 source）→ 按 page 分组，保持今天的渲染；
 * - 新形状 → 公告合并成一段，附件按 attachmentId + page 分，无 source 的条目单独置尾；
 * - 混合数据也走新形状，但不会把无 source 的条目并进公告（不替它编来源）。
 * 数组顺序是公告唯一的顺序依据，这里不做按 page 重排。
 */
export function groupDocumentPages(pages: DocumentPage[]): DocumentGroup[] {
  const structured = pages.some((page) => page.source !== undefined);
  if (!structured) {
    const groups = new Map<number, string[]>();
    for (const page of pages) {
      const bucket = groups.get(page.page) ?? [];
      bucket.push(page.text);
      groups.set(page.page, bucket);
    }
    return [...groups.entries()].map(([number, texts]) => ({
      key: `page-${number}`,
      title: `第 ${number} 页`,
      text: texts.join('\n\n'),
      kind: 'page',
    }));
  }
  const announcement = pages.filter((page) => page.source === 'announcement').map((page) => page.text);
  const groups: DocumentGroup[] = [];
  if (announcement.length) {
    groups.push({ key: 'announcement', title: '公告正文', text: announcement.join('\n\n'), kind: 'announcement' });
  }
  const attachments = new Map<string, { name: string; page: number; pageCount?: number; texts: string[] }>();
  for (const page of pages) {
    if (page.source !== 'attachment' && page.source !== 'attachment_text') continue;
    const attachmentId = page.attachmentId ?? 'attachment';
    const key = `${attachmentId}:${page.source === 'attachment_text' ? 'text' : page.page}`;
    const name = page.displayName ?? '附件';
    const bucket = attachments.get(key) ?? { name, page: page.page, ...(page.pageCount !== undefined ? { pageCount: page.pageCount } : {}), texts: [] };
    bucket.texts.push(page.text);
    attachments.set(key, bucket);
  }
  const attachmentKeys = [...attachments.keys()];
  for (const key of attachmentKeys) {
    const group = attachments.get(key)!;
    const isTextLayer = key.endsWith(':text');
    groups.push({
      key: `attachment-${key}`,
      title: isTextLayer ? `${group.name} · 文字层` : `${group.name} · 第 ${group.page} 页`,
      text: group.texts.join('\n\n'),
      kind: 'attachment',
    });
  }
  const unlabeled = pages.filter((page) => page.source === undefined).map((page) => page.text);
  if (unlabeled.length) {
    groups.push({ key: 'unlabeled', title: '未标注来源的内容', text: unlabeled.join('\n\n'), kind: 'unlabeled' });
  }
  return groups;
}

const PLATFORM_MISSING = '平台未提供';
const LOCAL_MISSING = '未录入';

export function moneyText(amount?: number): string | undefined {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return undefined;
  return `¥${(amount / 10_000).toLocaleString('zh-CN', { maximumFractionDigits: 1 })} 万`;
}

function factRow(key: string, label: string, raw: string | undefined, hint: string): FactRow {
  const value = raw?.trim();
  return value ? { key, label, value, tone: 'value' } : { key, label, value: '—', hint, tone: 'missing' };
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
    factRow('deadline', '公告截止', item.deadline, PLATFORM_MISSING),
    factRow('signupDeadline', '报名截止', facts.signupDeadline, PLATFORM_MISSING),
    factRow('bidNo', '招标编号', facts.bidNo, PLATFORM_MISSING),
    factRow('bidMethod', '采购方式', facts.bidMethod, PLATFORM_MISSING),
    factRow('agencyName', '代理机构', facts.agencyName, PLATFORM_MISSING),
    factRow('brandNames', '品牌要求', facts.brandNames?.join('、'), PLATFORM_MISSING),
    factRow('hasBidFile', '标书文件', facts.hasBidFile === undefined ? undefined : facts.hasBidFile ? '已提供' : '未提供', PLATFORM_MISSING),
    awards
      ? { key: 'awards', label: '中标结果', value: awards, tone: 'value' }
      : item.kind === 'result'
        ? { key: 'awards', label: '中标结果', value: '—', hint: '平台还没有收录中标结果', tone: 'missing' }
        : absentRow('awards', '中标结果', '尚未开标'),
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
    return { verdict: 'skip', label: '已过截止', reasons: [`公告截止已过 ${-left} 天`], nextAction: '归档，不再投入', retry: false };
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

/** 两个截止分开算：报名截止已过、公告截止未到时，不能再显示「还有 N 天」。 */
export function deadlineState(item: Opportunity, now = Date.now()): DeadlineState {
  const left = daysLeft(item.deadline, now);
  const signup = isPrivate(item) ? null : daysLeft(item.facts?.signupDeadline, now);
  if (left === null && signup === null) {
    return { state: 'unknown', label: '截止时间未提供', days: null, signupDays: null };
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
 * 服务端的维度键没有 7 维中文字典。有 reason 就用 reason；
 * 键识别不出且没有 reason 就整项不显示，绝不出现「category 12/30」。
 */
export function dimensionLabel(key: string, reason?: string): string | null {
  // 本地规则评分的 reason 是一句通用说明，认得出的维度名优先；服务端的英文键靠 reason。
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
 * - `changes: []` → 平台确认这个版本没有字段差异，只保留「发布 vN」；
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

/** 时间线 + 版本 → 人话。识别不了的条目整条不显示。 */
export function buildChangeFeed(item: Opportunity, timeline: TenderTimelineItem[]): ChangeEntry[] {
  if (isPrivate(item)) {
    return item.timeline.map((entry) => ({ id: entry.id, at: entry.at, title: entry.title, ...(entry.detail ? { detail: entry.detail } : {}) }));
  }
  const entries: ChangeEntry[] = [];
  const versions: TenderVersion[] = 'versions' in item && Array.isArray(item.versions) ? item.versions : [];
  for (const version of versions) {
    entries.push({ id: `version-${version.version}`, at: version.publishedAt, title: `发布 v${version.version}`, ...versionChange(version) });
  }
  for (const event of timeline) {
    const suffix = event.detail ? { detail: event.detail } : {};
    if (event.kind === 'published') entries.push({ id: event.id, at: event.occurredAt, title: '公告发布', ...suffix });
    else if (event.kind === 'correction') entries.push({ id: event.id, at: event.occurredAt, title: '修正', ...suffix });
    else if (event.kind === 'claimed') entries.push({ id: event.id, at: event.occurredAt, title: `${event.actor?.trim() || '同事'}认领`, ...suffix });
    else if (event.kind === 'analysis') entries.push({ id: event.id, at: event.occurredAt, title: '生成 / 重算详评', ...suffix });
    else if (event.kind === 'status') {
      const status = event.detail?.trim();
      entries.push({ id: event.id, at: event.occurredAt, title: `状态改为 ${status ? STATUS_FILTER_LABELS[status as FilterStatus] ?? status : '已更新'}` });
    } else if (event.kind === 'news') entries.push({ id: event.id, at: event.occurredAt, title: '相关动态', ...suffix });
  }
  // 变更流按时间从新到旧：打开详情先看到最新一条，而不是从最早的事件往下翻。
  return entries.sort((a, b) => {
    const left = Date.parse(a.at);
    const right = Date.parse(b.at);
    if (!Number.isFinite(left) && !Number.isFinite(right)) return 0;
    if (!Number.isFinite(left)) return 1;
    if (!Number.isFinite(right)) return -1;
    return right - left;
  });
}

const PARTIAL_REASON_ORDER = ['skipped_budget', 'announcement_content_gaps', 'requirements_not_extracted'] as const;

/** 徽标只放短标签（头部最窄 420），完整句子落在报告头的整行说明区。 */
const PARTIAL_REASON_SHORT_LABELS: Record<string, string> = {
  skipped_budget: '本次未读取原文',
  announcement_content_gaps: '原文有缺失',
  requirements_not_extracted: '要求未抽取',
};

export const SKIPPED_BUDGET_REASON = '本次详评未能读取招标原文（本期抓取额度已用完），结论仅基于公告字段，请以原文为准。';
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

export interface EvidenceBasis { main: string; details: string[] }

/**
 * 「依据」区的优先级阶梯：只显示一条主因，tooltip 按同序列出所有成立的事实。
 * `skipped_budget` / 平台没有原文 / 原文有缺口 是三件不同的事，措辞不合并。
 * 第 5 级用“已加载的文档是不是这条商机的”推导，不靠 boolean 标记：
 * 换商机、重新拉取、拉取失败都不会留下旧的「未发现缺失」。
 */
export function evidenceBasis(
  tenderId: string,
  analysis: Pick<Analysis, 'warnings'> | null | undefined,
  document: TenderDocument | null | undefined,
): EvidenceBasis {
  const details: string[] = [];
  if (warningCodesOf(analysis).has('skipped_budget')) details.push('本次未读取原文（今日抓取额度已用完）');
  const loaded = document && document.tenderId === tenderId ? document : null;
  if (loaded?.status === 'missing') details.push('平台还没有这条商机的原文');
  if (loaded?.status === 'outdated') details.push('公告已更新，正文还没重新抓取');
  const gaps = loaded?.contentGaps?.length ?? 0;
  if (gaps > 0) details.push(`原文有缺失（${gaps} 处）`);
  if (!details.length) return { main: loaded ? '原文未发现缺失' : '平台原文', details };
  return { main: details[0], details };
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
export function localExport(item: Opportunity): string {
  const body = [item.title, `品类：${item.category}`, `地区：${item.region}`, `采购人：${item.buyer ?? '待补充'}`, `截止：${item.deadline ?? '待确认'}`, `快评：${item.score?.total ?? '未评分'}`, item.kind === 'private' ? item.description ?? '' : item.summary];
  return body.filter(Boolean).join('\n\n');
}
