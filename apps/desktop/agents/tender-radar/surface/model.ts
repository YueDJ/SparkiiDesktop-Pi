import type { ScoreBand, Tender, TenderAttachment, TenderScore } from '@sparkii/connectors';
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
  cachedTenders?: Tender[];
}
export type SortKey = 'recommended' | 'latest' | 'deadline' | 'score' | 'budget';
export interface Filters { q: string; category: string; region: string; band: string; status: string; urgent: boolean; hasDetail: boolean; scope: Scope; sort: SortKey }
export const DEFAULT_FILTERS: Filters = { q: '', category: 'all', region: 'all', band: 'all', status: 'all', urgent: false, hasDetail: false, scope: 'all', sort: 'recommended' };
export const isPrivate = (item: Opportunity): item is PrivateOpportunity => item.kind === 'private';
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
export function filterOpportunities(items: Opportunity[], filters: Filters): Opportunity[] {
  const query = filters.q.trim().toLocaleLowerCase();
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
    return (b.score?.total ?? -1) - (a.score?.total ?? -1) || deadlineTimestamp(a) - deadlineTimestamp(b);
  });
}
export function teamTabs(): DetailTab[] { return ['team', 'personal', 'original', 'attachments', 'timeline', 'cases']; }
export function privateTabs(): DetailTab[] { return ['team', 'personal', 'attachments', 'timeline']; }
export function tabsFor(item: Opportunity): DetailTab[] { return isPrivate(item) ? privateTabs() : teamTabs(); }
const DIMENSIONS: Array<[string, number]> = [['品类匹配', 30], ['场景/客户', 15], ['规模/预算', 15], ['资质门槛', 15], ['区域/服务', 10], ['时间/可投性', 10], ['竞争/历史', 5]];
export function scoreLocally(input: Pick<PrivateOpportunity, 'title' | 'description' | 'category' | 'region' | 'budget' | 'deadline'>): TenderScore {
  const text = `${input.title} ${input.description ?? ''}`.toLocaleLowerCase();
  const complete = [input.category, input.region, input.budget, input.deadline].filter(Boolean).length;
  let total = 42 + complete * 7;
  if (/净水|饮水|直饮水|开水器/.test(text)) total += 12;
  if (/维保|服务/.test(text)) total += 4;
  if (!input.deadline || (daysLeft(input.deadline) ?? -1) < 0) total -= 18;
  total = Math.max(0, Math.min(96, total));
  const band: ScoreBand = total >= 80 ? 'strong' : total >= 65 ? 'follow' : total >= 45 ? 'watch' : 'reject';
  return {
    type: 'quick', total, band, confidence: complete >= 3 ? 'medium' : 'low',
    dimensions: DIMENSIONS.map(([key, max], index) => ({ key, max, score: Math.round(max * Math.min(1, total / 100 + (index === 3 ? -0.1 : 0))), reason: '本地规则评分', evidence: [] })),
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
}) {
  const allowPrivate = args.privacy.privateModelAllowed;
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
    scope: args.filters.scope,
    filters: {
      q: redactContactData(args.filters.q), category: args.filters.category, region: args.filters.region, band: args.filters.band,
      status: args.filters.status, urgent: args.filters.urgent, hasDetail: args.filters.hasDetail, sort: args.filters.sort,
    },
    counts: args.counts,
    hiddenPrivateItems,
    visible,
    selected,
    ui: { ...args.ui, detailError: args.ui.detailError ? redactContactData(args.ui.detailError) : undefined },
    privacy: { privateModelAllowed: allowPrivate, personalContextAllowed: args.privacy.personalContextAllowed },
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
