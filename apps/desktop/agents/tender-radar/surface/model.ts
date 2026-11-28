import type { Analysis, ScoreBand, Tender, TenderAttachment, TenderScore } from '@sparkii/connectors';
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
export function daysLeft(deadline?: string): number | null {
  if (!deadline) return null;
  const value = Date.parse(`${deadline.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(value)) return null;
  return Math.ceil((value - Date.now()) / 86_400_000);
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
  return {
    id: item.id, title: item.title, buyer: item.buyer, region: item.region, category: item.category,
    budget: isPrivate(item) ? item.budget : item.budget?.amount, deadline: item.deadline,
    description: isPrivate(item) ? item.description : item.summary,
    sourceUrl: isPrivate(item) ? item.sourceUrl : item.sources.find((source) => source.sourceUrl)?.sourceUrl,
    score: item.score, hasDetail: isPrivate(item) ? false : item.hasDetail,
    status: isPrivate(item) ? item.status ?? 'new' : item.followUp?.status ?? 'new',
    analysisSummary: isPrivate(item) ? undefined : item.analysisSummary,
  };
}
export function buildContextPack(args: {
  filters: Filters; items: Opportunity[]; selectedId: string | null; notes: PersonalNote[]; privacy: PrivacyFlags; analysis?: Analysis | null;
}) {
  const selected = args.items.find((item) => item.id === args.selectedId);
  const privateAllowed = Boolean(args.privacy.privateModelAllowed && selected && isPrivate(selected));
  const visible = filterOpportunities(args.items, args.filters);
  const modelItems = visible.filter((item) => !isPrivate(item) || args.privacy.privateModelAllowed);
  return {
    scope: args.filters.scope,
    filters: { category: args.filters.category, region: args.filters.region, band: args.filters.band },
    visibleTenderIds: modelItems.map((item) => item.id),
    selectedTenderId: args.privacy.privateModelAllowed || (selected && !isPrivate(selected)) ? selected?.id ?? null : null,
    selectedOpportunity: args.privacy.privateModelAllowed || (selected && !isPrivate(selected))
      ? selected ? modelOpportunity(selected) : null
      : null,
    teamAnalysisVersion: selected && !isPrivate(selected) ? selected.analysisSummary?.version ?? null : null,
    teamAnalysis: selected && !isPrivate(selected) && args.analysis ? {
      analysisId: args.analysis.analysisId, version: args.analysis.version, status: args.analysis.status,
      summary: args.analysis.summary, score: args.analysis.score,
      sections: args.analysis.sections.map(({ number, title, markdown }) => ({ number, title, markdown })),
      citations: args.analysis.citations,
    } : null,
    includePersonal: Boolean(args.privacy.personalContextAllowed),
    includePrivateTenders: args.privacy.privateModelAllowed,
    personalOverlaySummary: args.privacy.personalContextAllowed && selected
      ? args.notes.filter((note) => note.tenderId === selected.id).map((note) => redactContactData(note.text)) : null,
    privateContextAllowed: privateAllowed,
  };
}
export function buildModelPrompt(question: string, pack: ReturnType<typeof buildContextPack>): string {
  return redactContactData(`用户问题：${question}\n\nContext pack（仅以此为准）：\n${JSON.stringify(pack)}`);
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
