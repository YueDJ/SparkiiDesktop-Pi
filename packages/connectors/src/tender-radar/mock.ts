import {
  TenderRadarError,
  type Analysis,
  type AnalysisProgress,
  type CurrentUser,
  type Digest,
  type NewsItem,
  type ProductCard,
  type SharedOpportunityResult,
  type SimilarCase,
  type SourceHealth,
  type Tender,
  type TenderDetail,
  type TenderRadarSseEvent,
  type TenderRadarSseOptions,
  type TenderRadarTransport,
  type TenderRadarTransportRequest,
  type TenderRadarTransportResponse,
  type TenderTimelineItem,
  type TenantConfig,
  type UploadAttachmentResult,
  type Usage,
} from './types.js';

export const TENDER_RADAR_FIXTURE_KIND = 'fixture';
export const TENDER_RADAR_MOCK_MODE = 'mock';
export const TENDER_RADAR_DEMO_NOTICE = '演示 fixture 数据，仅用于开发与契约测试，不是生产数据';

const timestamp = '2026-11-27T08:00:00.000Z';

const tender: TenderDetail = {
  id: 'demo-tender-001',
  title: '[演示] 某园区直饮水设备采购',
  kind: 'announcement',
  buyer: '演示采购单位',
  region: '演示市',
  category: '直饮水',
  budget: { amount: 800_000, currency: 'CNY' },
  deadline: '2026-12-20',
  publishedAt: timestamp,
  updatedAt: timestamp,
  version: 1,
  sources: [{ id: 'demo-source', name: '演示招标来源', sourceUrl: 'https://example.invalid/demo' }],
  summary: '这是演示标讯，不对应任何真实采购项目。',
  score: {
    type: 'quick', total: 86, band: 'strong', confidence: 'high', dimensions: [],
    reasons: ['演示匹配理由'], risks: ['演示风险'], blockers: [], rubricVersion: 'demo', modelVersion: 'demo',
  },
  hasDetail: true,
  privacy: 'team',
  analysisSummary: { analysisId: 'demo-analysis-001', type: 'team', version: 1, status: 'succeeded', createdAt: timestamp },
  attachments: [{ id: 'demo-attachment-001', name: '演示需求.pdf', contentType: 'application/pdf', parseStatus: 'parsed' }],
  versions: [{ version: 1, publishedAt: timestamp, changedFields: [] }],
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
  timeline: [
    { id: 'demo-event-001', kind: 'published', occurredAt: timestamp, title: '演示标讯发布' },
  ] satisfies TenderTimelineItem[],
  similar: [
    { id: 'demo-case-001', kind: 'case', title: '演示相似案例', similarity: 0.82, summary: '演示案例摘要' },
  ] satisfies SimilarCase[],
  news: [
    { id: 'demo-news-001', category: 'demo', title: '演示新闻', summary: '演示摘要', url: 'https://example.invalid/news', publishedAt: timestamp, source: '演示来源' },
  ] satisfies NewsItem[],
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

  constructor(options: { admin?: boolean } = {}) {
    this.currentUser = { ...this.fixture.me, roles: options.admin ? ['admin'] : [...this.fixture.me.roles] };
  }

  async request<T>(request: TenderRadarTransportRequest): Promise<TenderRadarTransportResponse<T>> {
    this.requests.push(request);
    if (request.signal?.aborted) throw new TenderRadarError('CANCELLED', '请求已取消');
    const { path } = request;
    if (path === '/v1/me') return response(this.currentUser) as TenderRadarTransportResponse<T>;
    if (path === '/v1/usage') return response(this.fixture.usage) as TenderRadarTransportResponse<T>;
    if (path === '/v1/news') return response(this.fixture.news) as TenderRadarTransportResponse<T>;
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
      const summary: Tender = this.fixture.tender;
      return response({ items: [summary], page: { cursor: 'end', hasMore: true } }) as TenderRadarTransportResponse<T>;
    }
    if (path === `/v1/tenders/${this.fixture.tender.id}`) return response(this.fixture.tender) as TenderRadarTransportResponse<T>;
    if (path === `/v1/tenders/${this.fixture.tender.id}/document`) {
      return response({ tenderId: this.fixture.tender.id, pages: [{ page: 1, text: TENDER_RADAR_DEMO_NOTICE }] }) as TenderRadarTransportResponse<T>;
    }
    if (path === `/v1/tenders/${this.fixture.tender.id}/attachments/${this.fixture.tender.attachments[0].id}`) {
      return response(new TextEncoder().encode(TENDER_RADAR_DEMO_NOTICE)) as TenderRadarTransportResponse<T>;
    }
    if (path === `/v1/tenders/${this.fixture.tender.id}/timeline`) return response(this.fixture.timeline) as TenderRadarTransportResponse<T>;
    if (path === `/v1/tenders/${this.fixture.tender.id}/similar`) return response(this.fixture.similar) as TenderRadarTransportResponse<T>;
    if (path === `/v1/tenders/${this.fixture.tender.id}/analyses` && request.method === 'POST') {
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
    if (path === `/v1/tenders/${this.fixture.tender.id}/claim`) {
      if (request.method === 'DELETE') return response({ released: true }) as TenderRadarTransportResponse<T>;
      return response({ userId: 'demo-user', userName: '演示用户', claimedAt: timestamp }) as TenderRadarTransportResponse<T>;
    }
    if (path === `/v1/tenders/${this.fixture.tender.id}/status`) {
      return response({ status: 'following', updatedAt: timestamp, ...record(request.json) }) as TenderRadarTransportResponse<T>;
    }
    if (path === '/v1/opportunities') {
      const result: SharedOpportunityResult = { opportunityId: 'demo-opportunity-001', tenderId: 'demo-tender-002', privacy: 'team' };
      return response(result) as TenderRadarTransportResponse<T>;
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

export function createTenderRadarMockTransport(): TenderRadarMockTransport {
  return new TenderRadarMockTransport();
}
