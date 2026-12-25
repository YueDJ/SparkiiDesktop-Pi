import {
  TenderRadarError,
  type Analysis,
  type AnalysisProgress,
  type AnalysisSummary,
  type CurrentUser,
  type Digest,
  type NewsDetailItem,
  type NewsItem,
  type ProductCard,
  type SharedOpportunityResult,
  type SimilarCase,
  type SourceHealth,
  type TenderAttachment,
  type TenderDetail,
  type TenderFacts,
  type TenderKind,
  type TenderRadarSseEvent,
  type TenderRadarSseOptions,
  type TenderRadarTransport,
  type TenderRadarTransportRequest,
  type TenderRadarTransportResponse,
  type TenderScore,
  type ScoreUnavailable,
  type TenderTimelineItem,
  type TenderVersion,
  type TenantConfig,
  type UploadAttachmentResult,
  type Usage,
} from './types.js';

export const TENDER_RADAR_FIXTURE_KIND = 'fixture';
export const TENDER_RADAR_MOCK_MODE = 'mock';
export const TENDER_RADAR_DEMO_NOTICE = '演示 fixture 数据，仅用于开发与契约测试，不是生产数据';

const timestamp = '2026-11-27T08:00:00.000Z';

/* ------------------------------------------------------------------ *
 * 演示 fixture：12 条商机，混合有分/未分、3 天内/远期/已截止，
 * 其中 1 条带完整 facts、1 条 versions 是 map 形状、1 条 timeline 带原始状态词。
 * 日期按「今天」相对生成，所以浏览器里永远能同时看到近截止与远期。
 * ------------------------------------------------------------------ */
const fixtureNow = Date.now();
function fixtureDay(offset: number): string {
  const date = new Date(fixtureNow);
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() + offset);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
function fixtureAt(offsetDays: number, hour = 9): string {
  const date = new Date(fixtureNow);
  date.setHours(hour, 0, 0, 0);
  date.setDate(date.getDate() + offsetDays);
  return date.toISOString();
}
const DEMO_DIMENSIONS: Array<[string, number, string]> = [
  ['品类匹配', 30, '品类与直饮水设备高度重合'],
  ['场景/客户', 15, '医院场景已有同类交付'],
  ['规模/预算', 15, '预算与常规项目量级接近'],
  ['资质门槛', 15, '需提供安装资质与水质检测报告'],
  ['区域/服务', 10, '本地有服务网点'],
  ['时间/可投性', 10, '报名窗口只剩 3 天'],
  ['竞争/历史', 5, '历史中标以本地代理为主'],
];
/** 契约：total === sum(dimensions)。旧 fixture 手造过 77 vs 86 的矛盾值，这里统一按总分分配。 */
function demoDimensionScores(total: number): number[] {
  const safe = Math.max(0, Math.min(100, Math.round(total)));
  const values = DEMO_DIMENSIONS.map(([, max]) => Math.min(max, Math.floor((max * safe) / 100)));
  let remainder = safe - values.reduce((sum, value) => sum + value, 0);
  for (let index = 0; index < values.length && remainder > 0; index += 1) {
    const room = DEMO_DIMENSIONS[index]![1] - values[index]!;
    const added = Math.min(room, remainder);
    values[index]! += added;
    remainder -= added;
  }
  return values;
}
const demoBand = (total: number): 'strong' | 'follow' | 'watch' | 'reject' => (
  total >= 80 ? 'strong' : total >= 65 ? 'follow' : total >= 45 ? 'watch' : 'reject'
);
const demoScore = (
  total: number,
  reasons: string[], risks: string[] = [], blockers: string[] = [],
): TenderScore => {
  const scores = demoDimensionScores(total);
  return {
    type: 'quick', total, band: demoBand(total), confidence: 'high',
    dimensions: DEMO_DIMENSIONS.map(([key, max, reason], index) => ({ key, score: scores[index]!, max, reason, evidence: [] })),
    reasons, risks, blockers, rubricVersion: 'demo', modelVersion: 'demo',
  };
};

function demoTender(args: {
  id: string; title: string; kind?: TenderKind; buyer: string; region: string; category: string;
  budget?: number; deadlineOffset: number; score?: TenderScore; facts?: TenderFacts;
  scoreUnavailable?: ScoreUnavailable;
  attachments?: TenderAttachment[]; versions?: TenderVersion[]; version?: number;
  hasDetail?: boolean; summary?: string; analysisSummary?: AnalysisSummary;
}): TenderDetail {
  const publishedAt = fixtureAt(-8);
  return {
    id: args.id, title: args.title, kind: args.kind ?? 'announcement', buyer: args.buyer, region: args.region,
    category: args.category,
    ...(args.budget === undefined ? {} : { budget: { amount: args.budget, currency: 'CNY' as const } }),
    deadline: fixtureDay(args.deadlineOffset), publishedAt, updatedAt: publishedAt, version: args.version ?? 1,
    sources: [{ id: 'demo-source', name: '演示招标来源', sourceUrl: 'https://example.invalid/demo' }],
    summary: args.summary ?? '演示标讯，不对应任何真实采购项目。',
    ...(args.score ? { score: args.score } : {}),
    ...(args.scoreUnavailable ? { scoreUnavailable: args.scoreUnavailable } : {}),
    ...(args.facts ? { facts: args.facts } : {}),
    hasDetail: args.hasDetail ?? Boolean(args.score),
    privacy: 'team',
    ...(args.analysisSummary ? { analysisSummary: args.analysisSummary } : {}),
    attachments: args.attachments ?? [],
    versions: args.versions ?? [{ version: 1, publishedAt, changedFields: [] }],
  };
}

const tender: TenderDetail = demoTender({
  id: 'demo-tender-001',
  title: '[演示] 某园区直饮水设备采购',
  buyer: '演示采购单位', region: '演示市', category: '直饮水', budget: 800_000,
  deadlineOffset: 8,
  score: demoScore(86, ['近三年有同规模直饮水项目经验', '设备清单与自有产品线一致'], ['现场安装窗口只有 5 天']),
  // 完整 facts：首屏事实表在演示数据里没有一行是「平台未提供」。
  facts: {
    bidNo: 'DEMO-ZB-2026-001', bidMethod: '公开招标', agencyName: '演示招标代理有限公司',
    signupDeadline: fixtureDay(3), categoryNames: ['直饮水设备', '开水器'], brandNames: ['A.O. 史密斯', '美的'],
    awards: [], hasBidFile: true, summary: '采购 60 台直饮水设备，含 3 年维保。',
  },
  attachments: [{ id: 'demo-attachment-001', name: '演示需求.pdf', contentType: 'application/pdf', parseStatus: 'parsed' }],
  hasDetail: true,
  analysisSummary: { analysisId: 'demo-analysis-001', type: 'team', version: 1, status: 'succeeded', createdAt: timestamp },
  summary: '这是演示标讯，不对应任何真实采购项目。',
});

const demoTenders: TenderDetail[] = [
  tender,
  demoTender({
    id: 'demo-tender-002', title: '[演示] 某医院直饮水年度维保', buyer: '演示市人民医院', region: '演示市',
    category: '维保服务', budget: 260_000, deadlineOffset: 3,
    score: demoScore(72, ['维保服务与现有服务清单匹配'], ['需要本地驻场人员']),
    summary: '年度维保，含滤芯更换与水质检测。',
  }),
  demoTender({
    id: 'demo-tender-003', title: '[演示] 某高校开水器更新（未评分）', buyer: '演示大学', region: '演示市',
    category: '开水器', budget: 1_200_000, deadlineOffset: 2,
    // 服务端把 change_fields 发成 map；这里保留 wire 形状给 normalize 回归测试。
    version: 2,
    versions: [
      { version: 1, publishedAt: fixtureAt(-9), changedFields: [] },
      { version: 2, publishedAt: fixtureAt(-2), changedFields: [], change_fields: { budget: true, deadline: true } } as unknown as TenderVersion,
    ],
    summary: '更换 120 台开水器，含旧机拆除。',
  }),
  demoTender({
    id: 'demo-tender-004', title: '[演示] 某写字楼商用净水租赁', buyer: '演示置业有限公司', region: '演示市',
    category: '商用净水', budget: 960_000, deadlineOffset: 25,
    score: demoScore(91, ['租赁模式与客户预算匹配', '已有同楼宇案例']),
  }),
  demoTender({
    id: 'demo-tender-005', title: '[演示] 某园区直饮水设备维保', buyer: '演示产业园管委会', region: '演示市',
    category: '维保服务', budget: 90_000, deadlineOffset: 30,
    score: demoScore(28, ['服务半径超出本地覆盖'], [], ['要求 2 小时到场，本地无网点']),
  }),
  demoTender({
    id: 'demo-tender-006', title: '[演示] 某中学直饮水改造（原文未收录）', buyer: '演示中学', region: '演示市',
    category: '直饮水', deadlineOffset: 11, hasDetail: false,
    summary: '改造 3 栋教学楼的直饮水管线。',
  }),
  demoTender({
    id: 'demo-tender-007', title: '[演示] 某水务集团净水设备（未评分）', buyer: '演示水务集团', region: '演示市',
    category: '商用净水', budget: 3_400_000, deadlineOffset: 1,
  }),
  demoTender({
    id: 'demo-tender-008', title: '[演示] 某医院开水器维保服务', buyer: '演示市中医院', region: '演示市',
    category: '维保服务', budget: 150_000, deadlineOffset: 45,
    score: demoScore(58, ['维保频次与人员配置勉强匹配'], ['预算偏低']),
  }),
  demoTender({
    id: 'demo-tender-009', title: '[演示] 某产业园净水系统（已截止）', buyer: '演示产业园', region: '演示市',
    category: '商用净水', budget: 500_000, deadlineOffset: -4,
  }),
  demoTender({
    id: 'demo-tender-010', title: '[演示] 某大厦直饮水设备', buyer: '演示大厦管理处', region: '演示市',
    category: '直饮水', budget: 720_000, deadlineOffset: 60,
    score: demoScore(84, ['设备参数完全满足', '有同类大厦案例']),
  }),
  demoTender({
    id: 'demo-tender-011', title: '[演示] 某学校净水滤芯采购（未评分）', buyer: '演示实验小学', region: '演示市',
    category: '直饮水', budget: 60_000, deadlineOffset: 18,
  }),
  demoTender({
    id: 'demo-tender-012', title: '[演示] 某酒店直饮水改造（中标结果）', kind: 'result', buyer: '演示酒店管理公司',
    region: '演示市', category: '直饮水', budget: 480_000, deadlineOffset: 9,
    score: demoScore(68, ['改造范围与产品线匹配'], ['酒店营业期间施工受限']),
    facts: {
      bidNo: 'DEMO-ZB-2026-012', agencyName: '演示招标代理有限公司',
      awards: [{ winnerName: '演示环境工程有限公司', money: { amount: 462_000, currency: 'CNY' } }],
      hasBidFile: false,
    },
  }),
  // 未分态 A：可重算（timeout 是可恢复的）。
  demoTender({
    id: 'demo-tender-013', title: '[演示] 某园区净水设备采购（评分超时）', buyer: '演示园区运营公司',
    region: '演示市', category: '商用净水', budget: 640_000, deadlineOffset: 6,
    scoreUnavailable: { code: 'timeout', reason: '评分服务超时，可重新评分', retryable: true },
  }),
  // 未分态 B：平台正在评分（不可重算、无按钮，与 A 的观感必须不同）。
  demoTender({
    id: 'demo-tender-014', title: '[演示] 某医院净水系统改造（正在评分）', buyer: '演示市中心医院',
    region: '演示市', category: '直饮水', budget: 1_800_000, deadlineOffset: 4,
    scoreUnavailable: { code: 'pending', reason: '平台正在评分，请稍后查看', retryable: false },
  }),
  // 有效评分为 0 分：绝不能被当成「未评分」。
  demoTender({
    id: 'demo-tender-015', title: '[演示] 某工厂纯水设备（0 分结论）', buyer: '演示制造有限公司',
    region: '演示市', category: '商用净水', budget: 2_600_000, deadlineOffset: 14,
    score: demoScore(0, ['不在产品覆盖范围'], ['无同类项目经验']),
  }),
];

/** demo-tender-002 故意带原始状态词与 JSON：normalize 之后应该只剩人话。 */
const demoTimeline: Record<string, unknown[]> = {
  'demo-tender-001': [
    { id: 'demo-event-001', kind: 'published', occurredAt: fixtureAt(-8), title: '演示标讯发布' },
  ],
  'demo-tender-002': [
    { id: 'demo-event-201', kind: 'published', occurredAt: fixtureAt(-6), title: '公告发布' },
    { id: 'demo-event-202', kind: 'analysis', occurredAt: fixtureAt(-5), title: '生成团队详评', detail: 'succeeded' },
    { id: 'demo-event-203', kind: 'correction', occurredAt: fixtureAt(-4), title: '更正公告', detail: '{"budget":true,"deadline":false}' },
    { id: 'demo-event-204', kind: 'claimed', occurredAt: fixtureAt(-3), title: '认领', actor: '演示用户' },
    { id: 'demo-event-205', kind: 'status', occurredAt: fixtureAt(-2), title: '状态变更', detail: 'following' },
  ],
  'demo-tender-003': [
    { id: 'demo-event-301', kind: 'published', occurredAt: fixtureAt(-9), title: '公告发布' },
    { id: 'demo-event-302', kind: 'correction', occurredAt: fixtureAt(-2), title: '更正公告', detail: '调整预算与截止时间' },
  ],
};

const demoSimilar: Record<string, SimilarCase[]> = {
  'demo-tender-001': [
    { id: 'demo-case-001', kind: 'award', title: '演示同类中标', similarity: 0.82, summary: '演示案例摘要', region: '广州', winnerName: '演示饮水设备有限公司', winnerMoney: { amount: 318_000, currency: 'CNY' }, awardedAt: fixtureAt(-45), basis: [{ key: 'category', band: 'same_family', fit: 1 }, { key: 'region', band: 'same_city', fit: 1 }] },
  ],
  'demo-tender-012': [
    { id: 'demo-case-012', kind: 'award', title: '演示同类中标', similarity: 0.76, summary: '同类酒店改造中标', region: '佛山', winnerName: '演示环境工程有限公司', winnerMoney: { amount: 462_000, currency: 'CNY' }, awardedAt: fixtureAt(-30), basis: [{ key: 'category', band: 'overlap', fit: 0.75 }, { key: 'region', band: 'same_province', fit: 0.6 }, { key: 'amount', band: 'near', fit: 0.7 }] },
  ],
};

const progress: AnalysisProgress = {
  analysisId: 'demo-analysis-001', tenderId: tender.id, status: 'succeeded', stage: 'completed',
  progress: 100, message: '演示分析已完成', updatedAt: timestamp,
};

const analysis: Analysis = {
  analysisId: progress.analysisId, tenderId: tender.id, tenderVersion: 1, type: 'team',
  status: 'succeeded', version: 1, visibility: 'team', summary: '演示团队详评摘要',
  sections: Array.from({ length: 10 }, (_, index) => ({
    number: index + 1, title: `演示第 ${index + 1} 节`, markdown: '演示内容，不是生产报告。', citations: [],
  })),
  citations: [], score: tender.score, rubricVersion: 'demo', modelVersion: 'demo',
  triggeredBy: 'demo-user', createdAt: timestamp, completedAt: timestamp,
};

/** Explicitly labelled fixture bundle. Never enable this transport in production. */
export const TENDER_RADAR_DEMO_FIXTURE = Object.freeze({
  kind: TENDER_RADAR_FIXTURE_KIND,
  mode: TENDER_RADAR_MOCK_MODE,
  demonstrationOnly: true,
  notice: TENDER_RADAR_DEMO_NOTICE,
  tender,
  analysis,
  progress,
  me: {
    userId: 'demo-user', displayName: '演示用户', tenantId: 'demo-tenant', roles: ['sales'], permissions: [],
  } satisfies CurrentUser,
  timeline: demoTimeline['demo-tender-001'] as TenderTimelineItem[],
  similar: demoSimilar['demo-tender-001'] satisfies SimilarCase[],
  tenders: demoTenders,
  news: [
    { id: 'demo-news-001', category: 'demo', title: '演示新闻', summary: '演示摘要', url: 'https://example.invalid/news', publishedAt: timestamp, source: '演示来源' },
  ] satisfies NewsItem[],
  newsPage: [
    { id: 'demo-news-101', category: '政策', kind: 'policy', title: '演示政策动态', summary: '演示政策摘要', url: 'https://example.invalid/news/101', publishedAt: timestamp, source: '演示来源', issuer: '演示发布方', channel: 'web', effectiveFrom: '2026-11-01T00:00:00+08:00', effectiveTo: null, revision: 1 },
    { id: 'demo-news-102', category: '新闻', kind: 'news', title: '演示行业新闻', summary: '演示新闻摘要', url: 'https://example.invalid/news/102', publishedAt: null, source: '演示来源', revision: 2 },
    { id: 'demo-news-103', category: '新闻', kind: 'news', title: '演示缺省字段新闻', summary: '', url: '', publishedAt: timestamp, source: '演示来源', revision: 3 },
  ] satisfies NewsDetailItem[],
  sourceHealth: [
    { id: 'demo-source', name: '演示来源', status: 'healthy', lastSuccessAt: timestamp },
  ] satisfies SourceHealth[],
  usage: {
    periodStart: '2026-11-01', periodEnd: '2026-11-30', resetAt: '2026-12-01',
    budget: { amount: 10_000, currency: 'CNY' }, used: { amount: 1_200, currency: 'CNY' },
    remaining: { amount: 8_800, currency: 'CNY' }, todayTokens: 12_000, cacheHitRate: 0.6,
    automaticUsage: { used: 0, limit: 10 },
    perTender: [{ tenderId: tender.id, tokens: 12_000, cost: { amount: 1_200, currency: 'CNY' } }],
  } satisfies Usage,
  digest: {
    generatedAt: timestamp, newTenders: [tender], strongMatches: [tender],
    deadlineSoon: [tender], analyzed: [tender],
  } satisfies Digest,
  productCards: [{
    id: 'demo-product-001', type: 'product', title: '演示直饮水设备',
    summary: '演示产品能力卡', attributes: { category: '直饮水' },
  }] satisfies ProductCard[],
  tenantConfig: {
    tenantId: 'demo-tenant', knowledgeDatasetIds: ['demo-dataset'],
    budget: { amount: 10_000, currency: 'CNY' },
    automaticAnalysis: { enabled: false, dailyLimit: 10 },
    features: { teamAnalysis: true },
  } satisfies TenantConfig,
});

const demoAccount = {
  id: 'demo-account-001', name: '演示客户有限公司', creditCode: null, creditCodeMissing: true,
  revision: 12, aliases: [{ id: 'demo-alias-001', alias: '演示客户' }],
  createdAt: '2026-12-01T09:00:00+08:00', updatedAt: '2026-12-24T17:30:00+08:00',
};

const demoContact = {
  id: 'demo-contact-001', accountId: demoAccount.id, name: '演示联系人', title: '采购经理',
  phone: '13800000000', email: null, wechat: null, isPrimary: true, note: null,
  revision: 13, createdAt: '2026-12-24T19:00:00+08:00', updatedAt: '2026-12-24T19:00:00+08:00',
};

const demoOpportunities = [
  {
    id: 'demo-opportunity-001', opportunityId: 'demo-opportunity-001',
    primaryTenderId: 'demo-tender-001', tenderId: 'demo-tender-001',
    title: '[演示] 某园区直饮水设备采购', stage: 'following', paused: false, status: 'following',
    archiveState: 'active', ownerId: 'demo-user', ownerName: '演示用户',
    accountId: demoAccount.id, accountName: demoAccount.name,
    accountMatch: 'exact_name', creditCodeMissing: true, tenderCount: 1,
    revision: 1, updatedAt: '2026-12-24T18:00:00+08:00',
  },
  {
    id: 'demo-opportunity-002', opportunityId: 'demo-opportunity-002',
    primaryTenderId: 'demo-tender-002', tenderId: 'demo-tender-002',
    title: '[演示] 某医院直饮水年度维保', stage: 'lead', paused: false, status: 'new',
    archiveState: 'active', ownerId: null, ownerName: null,
    accountId: null, accountName: null,
    accountMatch: null, creditCodeMissing: false, tenderCount: 1,
    revision: 2, updatedAt: '2026-12-24T17:00:00+08:00',
  },
];

const demoOpportunityDetail = {
  ...demoOpportunities[0],
  stageChangedAt: '2026-12-24T18:00:00+08:00',
  archivedAt: null, archiveReason: null, archiveOverride: false,
  account: { id: demoAccount.id, name: demoAccount.name, creditCode: null, revision: demoAccount.revision },
  contacts: [demoContact],
  tenders: [{ id: 'demo-tender-001', title: '[演示] 某园区直饮水设备采购', isPrimary: true, archiveState: 'active', stage: 'following', paused: false, revision: 1 }],
  estimatedAmount: null,
  allowedNextStages: ['bidding'], adminRollbackStages: [],
  createdAt: '2026-12-01T09:00:00+08:00',
};

const demoOpportunityTimeline = [
  { id: 'audit-1', kind: 'stage_changed', occurredAt: '2026-12-24T18:00:00+08:00', title: '阶段变更', actor: 'demo-user', actorName: '演示用户', edited: false, visibility: 'team',
    payload: { from: 'lead', to: 'following', pausedFrom: false, pausedTo: false, rollback: false, tenderId: 'demo-tender-001' } },
  { id: 'audit-2', kind: 'opportunity_archived', occurredAt: '2026-12-24T17:00:00+08:00', title: '商机归档', edited: false, visibility: 'team',
    payload: { reason: 'manual_abandoned', previousStage: 'following', archiveStateBefore: 'active', archiveStateAfter: 'archived', tenderId: 'demo-tender-001' } },
];

function demoOpportunityWriteResult(id: string): Record<string, unknown> {
  const base = demoOpportunities.find((row) => row.opportunityId === id) ?? demoOpportunities[0]!;
  return {
    id: base.opportunityId, opportunityId: base.opportunityId, tenderId: base.tenderId, revision: base.revision + 1,
    contentVersion: 1, attachmentsVersion: 1, archiveState: 'active', archivedAt: null, archiveReason: null,
    stage: base.stage, paused: base.paused, status: base.status, allowedNextStages: ['bidding'], adminRollbackStages: [],
    ownerId: base.ownerId, ownerName: base.ownerName, accountId: base.accountId, accountMatch: base.accountMatch,
    creditCodeMissing: base.creditCodeMissing, title: base.title, updatedAt: timestamp,
  };
}

function demoData<T>(data: T): T {
  if (data instanceof Uint8Array) return data;
  const marker = { demonstrationOnly: true as const, fixture: TENDER_RADAR_FIXTURE_KIND };
  if (Array.isArray(data)) return data.map((item) => ({ ...marker, ...record(item) })) as T;
  return { ...marker, ...record(data) } as T;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function response<T>(data: T, status = 200): TenderRadarTransportResponse<T> {
  return { status, headers: { 'content-type': 'application/json', 'x-mock-fixture': TENDER_RADAR_FIXTURE_KIND }, data: demoData(data) };
}

function notFound(): TenderRadarTransportResponse<unknown> {
  return {
    status: 404,
    headers: { 'content-type': 'application/json' },
    data: { code: 'NOT_FOUND', message: '演示 fixture 中不存在该资源' },
  };
}

/**
 * In-memory fixture transport with no network access. It exists for explicit
 * opt-in development/tests and must not be selected by production configuration.
 */
export class TenderRadarMockTransport implements TenderRadarTransport {
  readonly mode = TENDER_RADAR_MOCK_MODE;
  readonly fixture = TENDER_RADAR_DEMO_FIXTURE;
  readonly requests: TenderRadarTransportRequest[] = [];
  private tenantConfig: TenantConfig = structuredClone(this.fixture.tenantConfig);
  private readonly currentUser: CurrentUser;
  private readonly capabilities?: Record<string, boolean>;
  private readonly newsParamArray: boolean;

  constructor(options: { admin?: boolean; capabilities?: Record<string, boolean>; newsParamArray?: boolean } = {}) {
    this.currentUser = { ...this.fixture.me, roles: options.admin ? ['admin'] : [...this.fixture.me.roles] };
    this.capabilities = options.capabilities ? { ...options.capabilities } : undefined;
    this.newsParamArray = options.newsParamArray === true;
  }

  private newsPageResponse<T>(request: TenderRadarTransportRequest): TenderRadarTransportResponse<T> {
    const invalid = (message: string): TenderRadarTransportResponse<T> => ({
      status: 400, headers: { 'content-type': 'application/json' },
      data: { error: { code: 'VALIDATION_ERROR', message } },
    }) as unknown as TenderRadarTransportResponse<T>;
    const query = request.query ?? {};
    if (this.newsParamArray) return response(this.fixture.news) as TenderRadarTransportResponse<T>;
    const from = query.from === undefined ? undefined : String(query.from);
    const to = query.to === undefined ? undefined : String(query.to);
    const ymd = /^\d{4}-\d{2}-\d{2}$/;
    const validDate = (value: string): boolean => {
      const [y, m, d] = value.split('-').map(Number);
      const dt = new Date(Date.UTC(y!, m! - 1, d!));
      return dt.getUTCFullYear() === y && dt.getUTCMonth() === m! - 1 && dt.getUTCDate() === d;
    };
    for (const value of [from, to]) {
      if (value === undefined || value.includes('T')) continue;
      if (!ymd.test(value) || !validDate(value)) return invalid('invalid date format');
    }
    if (from && to && ymd.test(from) && ymd.test(to) && from > to) return invalid('from must not be after to');
    if (query.limit !== undefined) {
      const raw = query.limit;
      const limit = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) return invalid('limit must be an integer between 1 and 100');
    }
    if (query.kind !== undefined) {
      const kind = String(query.kind);
      if (kind !== 'news' && kind !== 'policy') return invalid('kind must be news or policy');
    }
    if (query.cursor !== undefined) {
      const cursor = String(query.cursor);
      if (!cursor || cursor === 'bad' || cursor === 'invalid' || cursor === '!') return invalid('invalid cursor');
    }
    const kind = query.kind === undefined ? undefined : String(query.kind);
    const items = this.fixture.newsPage.filter((item) => !kind || item.kind === kind);
    return response({ items, page: { hasMore: false } }) as TenderRadarTransportResponse<T>;
  }

  async request<T>(request: TenderRadarTransportRequest): Promise<TenderRadarTransportResponse<T>> {
    this.requests.push(request);
    if (request.signal?.aborted) throw new TenderRadarError('CANCELLED', '请求已取消');
    const { path } = request;
    if (path === '/v1/me') {
      const me = this.capabilities ? { ...this.currentUser, capabilities: this.capabilities } : this.currentUser;
      return response(me) as TenderRadarTransportResponse<T>;
    }
    if (path === '/v1/usage') return response(this.fixture.usage) as TenderRadarTransportResponse<T>;
    if (path === '/v1/news') {
      const hasParams = Boolean(request.query && Object.keys(request.query).some((key) => request.query?.[key] !== undefined));
      if (!hasParams) return response(this.fixture.news) as TenderRadarTransportResponse<T>;
      return this.newsPageResponse<T>(request);
    }
    const newsDetailMatch = /^\/v1\/news\/([^/]+)$/.exec(path);
    if (newsDetailMatch) {
      let newsId: string;
      try { newsId = decodeURIComponent(newsDetailMatch[1]!); } catch { return notFound() as TenderRadarTransportResponse<T>; }
      const found = this.fixture.newsPage.find((item) => item.id === newsId);
      return found
        ? response(found) as TenderRadarTransportResponse<T>
        : ({ status: 404, headers: { 'content-type': 'application/json' }, data: { error: { code: 'NOT_FOUND', message: 'news not found' } } }) as unknown as TenderRadarTransportResponse<T>;
    }
    if (path === '/v1/digest') return response(this.fixture.digest) as TenderRadarTransportResponse<T>;
    if (path === '/v1/product-cards') return response(this.fixture.productCards) as TenderRadarTransportResponse<T>;
    if (path === '/v1/config/tenant') {
      if (request.method === 'GET') return response(this.tenantConfig) as TenderRadarTransportResponse<T>;
      if (request.method === 'PUT') {
        if (!this.currentUser.roles.includes('admin')) {
          return { status: 403, headers: {}, data: { code: 'FORBIDDEN', message: '仅管理员可修改租户配置' } } as TenderRadarTransportResponse<T>;
        }
        const input = record(request.json);
        const automatic = record(input.automaticAnalysis);
        const budget = record(input.budget);
        const features = record(input.features);
        this.tenantConfig = {
          tenantId: typeof input.tenantId === 'string' ? input.tenantId : this.tenantConfig.tenantId,
          knowledgeDatasetIds: Array.isArray(input.knowledgeDatasetIds)
            ? input.knowledgeDatasetIds.filter((id): id is string => typeof id === 'string')
            : this.tenantConfig.knowledgeDatasetIds,
          budget: typeof budget.amount === 'number' && budget.currency === 'CNY'
            ? { amount: budget.amount, currency: 'CNY' }
            : this.tenantConfig.budget,
          automaticAnalysis: {
            enabled: automatic.enabled === true,
            dailyLimit: typeof automatic.dailyLimit === 'number' && Number.isInteger(automatic.dailyLimit)
              ? Math.max(1, Math.min(10_000, automatic.dailyLimit))
              : this.tenantConfig.automaticAnalysis.dailyLimit,
          },
          features: Object.fromEntries(Object.entries(features).filter(([, value]) => typeof value === 'boolean')) as Record<string, boolean>,
        };
        return response(this.tenantConfig) as TenderRadarTransportResponse<T>;
      }
    }
    if (path === '/v1/sources/health') return response(this.fixture.sourceHealth) as TenderRadarTransportResponse<T>;
    if (path === '/v1/tenders') {
      const cursor = request.query?.cursor;
      if (cursor === 'end') return response({ items: [], page: { hasMore: false } }) as TenderRadarTransportResponse<T>;
      return response({ items: this.fixture.tenders, page: { cursor: 'end', hasMore: true } }) as TenderRadarTransportResponse<T>;
    }
    const tenderMatch = /^\/v1\/tenders\/([^/]+)$/.exec(path);
    if (tenderMatch) {
      const found = this.fixture.tenders.find((entry) => entry.id === decodeURIComponent(tenderMatch[1]!));
      return found ? response(found) as TenderRadarTransportResponse<T> : notFound() as TenderRadarTransportResponse<T>;
    }
    const documentMatch = /^\/v1\/tenders\/([^/]+)\/document$/.exec(path);
    if (documentMatch) {
      const id = decodeURIComponent(documentMatch[1]!);
      // demo-tender-006 故意没有原文：空态截图与测试用。
      const pages = id === 'demo-tender-006' ? [] : [{ page: 1, text: TENDER_RADAR_DEMO_NOTICE }];
      return response({ tenderId: id, pages }) as TenderRadarTransportResponse<T>;
    }
    if (path === `/v1/tenders/${this.fixture.tender.id}/attachments/${this.fixture.tender.attachments[0]!.id}`) {
      return response(new TextEncoder().encode(TENDER_RADAR_DEMO_NOTICE)) as TenderRadarTransportResponse<T>;
    }
    const timelineMatch = /^\/v1\/tenders\/([^/]+)\/timeline$/.exec(path);
    if (timelineMatch) {
      const id = decodeURIComponent(timelineMatch[1]!);
      return response(demoTimeline[id] ?? []) as TenderRadarTransportResponse<T>;
    }
    const similarMatch = /^\/v1\/tenders\/([^/]+)\/similar$/.exec(path);
    if (similarMatch) {
      const id = decodeURIComponent(similarMatch[1]!);
      // 与平台同口径：只回中标同行（kind=award），数组顺序即服务端排序，客户端原样渲染。
      const items = (demoSimilar[id] ?? []).filter((row) => row.kind === 'award');
      return response({ items, page: { hasMore: false, total: items.length } }) as TenderRadarTransportResponse<T>;
    }
    if (/^\/v1\/tenders\/[^/]+\/analyses$/.test(path) && request.method === 'POST') {
      return response({ analysisId: this.fixture.analysis.analysisId, tenderId: this.fixture.tender.id, tenderVersion: 1, status: 'queued', cached: false, visibility: 'team' }) as TenderRadarTransportResponse<T>;
    }
    if (path === `/v1/analyses/${this.fixture.analysis.analysisId}`) return response(this.fixture.analysis) as TenderRadarTransportResponse<T>;
    if (path === `/v1/analyses/${this.fixture.analysis.analysisId}/status`) return response(this.fixture.progress) as TenderRadarTransportResponse<T>;
    if (path === `/v1/analyses/${this.fixture.analysis.analysisId}/cancel`) return response({ ...this.fixture.progress, status: 'cancelled', stage: 'completed' }) as TenderRadarTransportResponse<T>;
    if (path === `/v1/analyses/${this.fixture.analysis.analysisId}/feedback`) {
      return response({ id: 'demo-feedback-001', analysisId: this.fixture.analysis.analysisId, userId: 'demo-user', createdAt: timestamp, ...record(request.json) }) as TenderRadarTransportResponse<T>;
    }
    if (path === `/v1/analyses/${this.fixture.analysis.analysisId}/export`) {
      return response({ exportId: 'demo-export-001', url: 'https://example.invalid/demo-export', expiresAt: '2026-11-28T08:00:00.000Z' }) as TenderRadarTransportResponse<T>;
    }
    if (/^\/v1\/tenders\/[^/]+\/claim$/.test(path)) {
      if (request.method === 'DELETE') return response({ released: true }) as TenderRadarTransportResponse<T>;
      return response({ userId: 'demo-user', userName: '演示用户', claimedAt: timestamp }) as TenderRadarTransportResponse<T>;
    }
    if (/^\/v1\/tenders\/[^/]+\/status$/.test(path)) {
      return response({ status: 'following', updatedAt: timestamp, ...record(request.json) }) as TenderRadarTransportResponse<T>;
    }
    if (path === '/v1/opportunities' && request.method === 'POST') {
      const result: SharedOpportunityResult = { opportunityId: 'demo-opportunity-001', tenderId: 'demo-tender-002', privacy: 'team' };
      return response(result) as TenderRadarTransportResponse<T>;
    }
    if (path === '/v1/opportunities' && request.method === 'GET') {
      const query = request.query ?? {};
      const scope = String(query.scope ?? 'active');
      const stage = query.stage === undefined ? undefined : String(query.stage).split(',');
      const accountId = query.accountId === undefined ? undefined : String(query.accountId);
      const q = query.q === undefined ? undefined : String(query.q).trim().toLowerCase();
      const mine = query.mine === undefined ? 0 : Number(query.mine);
      if (scope !== 'active' && scope !== 'archived' && scope !== 'all') {
        return { status: 400, headers: {}, data: { error: { code: 'VALIDATION_ERROR', message: 'invalid scope' } } } as TenderRadarTransportResponse<T>;
      }
      if (stage && stage.some((entry) => !['lead','following','bidding','submitted','won','lost'].includes(entry))) {
        return { status: 400, headers: {}, data: { error: { code: 'VALIDATION_ERROR', message: 'invalid stage' } } } as TenderRadarTransportResponse<T>;
      }
      if (query.accountId !== undefined && !accountId) {
        return { status: 400, headers: {}, data: { error: { code: 'VALIDATION_ERROR', message: 'accountId must be a non-empty id' } } } as TenderRadarTransportResponse<T>;
      }
      if (query.q !== undefined && [...String(query.q)].length > 128) {
        return { status: 400, headers: {}, data: { error: { code: 'VALIDATION_ERROR', message: 'q must be at most 128 characters' } } } as TenderRadarTransportResponse<T>;
      }
      if (query.mine !== undefined && mine !== 0 && mine !== 1) {
        return { status: 400, headers: {}, data: { error: { code: 'VALIDATION_ERROR', message: 'mine must be 0 or 1' } } } as TenderRadarTransportResponse<T>;
      }
      if (query.limit !== undefined) {
        const limit = Number(query.limit);
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
          return { status: 400, headers: {}, data: { error: { code: 'VALIDATION_ERROR', message: 'limit must be between 1 and 100' } } } as TenderRadarTransportResponse<T>;
        }
      }
      if (query.cursor === 'invalid' || query.cursor === 'bad') {
        return { status: 400, headers: {}, data: { error: { code: 'VALIDATION_ERROR', message: 'invalid cursor' } } } as TenderRadarTransportResponse<T>;
      }
      const items = demoOpportunities.filter((row) => {
        if (scope !== 'all' && row.archiveState !== scope) return false;
        if (stage && !stage.includes(row.stage)) return false;
        if (accountId !== undefined && row.accountId !== accountId) return false;
        if (q && !row.title.toLowerCase().includes(q)) return false;
        if (mine === 1 && row.ownerId !== 'demo-user') return false;
        return true;
      });
      return response({ items, page: { hasMore: false } }) as TenderRadarTransportResponse<T>;
    }
    const opportunityTimelineMatch = /^\/v1\/opportunities\/([^/]+)\/timeline$/.exec(path);
    if (opportunityTimelineMatch && request.method === 'GET') {
      return response(demoOpportunityTimeline) as TenderRadarTransportResponse<T>;
    }
    const opportunityStageMatch = /^\/v1\/opportunities\/([^/]+)\/stage$/.exec(path);
    if (opportunityStageMatch && request.method === 'PUT') {
      const id = decodeURIComponent(opportunityStageMatch[1]!);
      return response(demoOpportunityWriteResult(id)) as TenderRadarTransportResponse<T>;
    }
    const opportunityArchiveMatch = /^\/v1\/opportunities\/([^/]+)\/archive$/.exec(path);
    if (opportunityArchiveMatch && request.method === 'POST') {
      const id = decodeURIComponent(opportunityArchiveMatch[1]!);
      const result = demoOpportunityWriteResult(id);
      result.archiveState = 'archived';
      result.archiveReason = 'manual_abandoned';
      result.archivedAt = timestamp;
      return response(result) as TenderRadarTransportResponse<T>;
    }
    const opportunityMatch = /^\/v1\/opportunities\/([^/]+)$/.exec(path);
    if (opportunityMatch && request.method === 'GET') {
      const id = decodeURIComponent(opportunityMatch[1]!);
      if (id === 'missing') return notFound() as TenderRadarTransportResponse<T>;
      const base = demoOpportunities.find((row) => row.opportunityId === id);
      if (!base) return notFound() as TenderRadarTransportResponse<T>;
      const detail = base.accountId === null
        ? { ...demoOpportunityDetail, ...base, account: null, contacts: [], accountName: null, accountMatch: null, creditCodeMissing: false }
        : { ...demoOpportunityDetail, ...base };
      return response({ ...detail, id: base.opportunityId }) as TenderRadarTransportResponse<T>;
    }
    if (path === '/v1/accounts' && request.method === 'GET') {
      const query = request.query ?? {};
      if (query.q !== undefined && [...String(query.q)].length > 128) {
        return { status: 400, headers: {}, data: { error: { code: 'VALIDATION_ERROR', message: 'q must be at most 128 characters' } } } as TenderRadarTransportResponse<T>;
      }
      const q = query.q === undefined ? undefined : String(query.q).trim().toLowerCase();
      const items = [{ id: demoAccount.id, name: demoAccount.name, creditCode: demoAccount.creditCode, creditCodeMissing: demoAccount.creditCodeMissing, aliasCount: 1, opportunityCount: 1, revision: demoAccount.revision, updatedAt: demoAccount.updatedAt }]
        .filter((row) => !q || row.name.toLowerCase().includes(q));
      return response({ items, page: { hasMore: false } }) as TenderRadarTransportResponse<T>;
    }
    const accountContactsMatch = /^\/v1\/accounts\/([^/]+)\/contacts$/.exec(path);
    if (accountContactsMatch && request.method === 'GET') {
      return response({ items: [demoContact], page: { hasMore: false } }) as TenderRadarTransportResponse<T>;
    }
    if (accountContactsMatch && request.method === 'POST') {
      const body = record(request.json);
      return response({ ...demoContact, ...body, id: 'demo-contact-002', revision: 14 }, 201) as TenderRadarTransportResponse<T>;
    }
    const contactMatch = /^\/v1\/contacts\/([^/]+)$/.exec(path);
    if (contactMatch && request.method === 'PATCH') {
      const body = record(request.json);
      return response({ ...demoContact, ...body, revision: demoContact.revision + 1 }) as TenderRadarTransportResponse<T>;
    }
    const accountMatch = /^\/v1\/accounts\/([^/]+)$/.exec(path);
    if (accountMatch && request.method === 'GET') {
      const id = decodeURIComponent(accountMatch[1]!);
      if (id !== demoAccount.id) return notFound() as TenderRadarTransportResponse<T>;
      return response(demoAccount) as TenderRadarTransportResponse<T>;
    }
    if (path === '/v1/uploads') {
      const result: UploadAttachmentResult = { uploadId: 'demo-upload-001', fileId: 'demo-file-001' };
      return response(result) as TenderRadarTransportResponse<T>;
    }
    return notFound() as TenderRadarTransportResponse<T>;
  }

  async *subscribe<T>(
    request: TenderRadarTransportRequest,
    options: TenderRadarSseOptions = {},
  ): AsyncIterable<TenderRadarSseEvent<T>> {
    if (request.path !== `/v1/analyses/${this.fixture.analysis.analysisId}/events`) {
      throw new TenderRadarError('NOT_FOUND', '演示 fixture 不支持该 SSE 端点');
    }
    const events: TenderRadarSseEvent<AnalysisProgress>[] = [
      { id: '1', event: 'progress', data: { ...this.fixture.progress, status: 'queued', stage: 'queued', progress: 0, message: '演示排队中' } },
      { id: '2', event: 'progress', data: { ...this.fixture.progress, status: 'running', stage: 'generating_report', progress: 70, message: '演示生成中' } },
      { id: '3', event: 'done', data: demoData(this.fixture.progress) },
    ];
    const resumeAfter = options.lastEventId === undefined ? -1 : events.findIndex((event) => event.id === options.lastEventId);
    if (options.lastEventId !== undefined && resumeAfter < 0) throw new TenderRadarError('VALIDATION_ERROR', '未知的 SSE 续传游标');
    for (const event of events.slice(resumeAfter + 1)) {
      if (options.signal?.aborted || request.signal?.aborted) throw new TenderRadarError('CANCELLED', '订阅已取消');
      yield event as TenderRadarSseEvent<T>;
    }
  }
}

export function createTenderRadarMockTransport(options: { admin?: boolean; capabilities?: Record<string, boolean>; newsParamArray?: boolean } = {}): TenderRadarMockTransport {
  return new TenderRadarMockTransport(options);
}
