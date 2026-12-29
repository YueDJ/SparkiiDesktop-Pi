/**
 * 商机详情页「说真话 + 不丢数据」批：四组断言各钉住一个“现在在骗用户/丢数据”的点。
 *
 * 1. 额度：`limit=0` 是退化数据（真实租户 0/0，平台实际仍接受），客户端不许据此禁用生成；
 *    真的被平台 429/QUOTA_EXCEEDED 拒绝时才说额度，并写清是哪一档、什么时候重置。
 * 2. 错误：超时 / 取消 / 没拿到响应 / 平台 5xx / 鉴权 / 未知 六类各有说法与 `retryable`；
 *    「未知」的文案里不出现“网络”。
 * 3. 时间线：`detail:"[]"` 照样出事件行（未变更）；分析类型（quick/detail/team）与失败态保留；
 *    认领人显示名字，只有 UUID 时显示「某成员」并把 id 放进 title。
 * 4. 首屏：维度 `reason` 为空仍显示 `label + score/max`；截止是「还剩 N 天（MM-DD HH:mm）」
 *    且原始 ISO 在 title；有「谁在跟」；原文缺失只写能验证的判据。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TenderDetail, TenderDocument, TenderTimelineItem, Usage } from '@sparkii/connectors';
import { TenderRadarMockTransport, type TenderRadarTransportRequest, type TenderRadarTransportResponse } from '../../../packages/connectors/src/tender-radar/index.js';
import { normalizeTimeline } from '../../../packages/connectors/src/tender-radar/index.js';
import { TenderRadarError } from '@sparkii/connectors/src/tender-radar/index.js';
import TenderRadarSurface from '../agents/tender-radar/surface/index.js';
import { ApprovalInboxProvider } from '../src/trust/ApprovalInbox.js';
import { RadarApi, describeError, describeFailure } from '../agents/tender-radar/surface/api-client.js';
import { PersonalStore } from '../agents/tender-radar/surface/personal-store.js';
import { RadarDetail, type DetailActions } from '../agents/tender-radar/surface/components/radar-detail.js';
import {
  analysisQuota, buildChangeFeed, deadlineCopy, followersOf, quotaFailureCopy, quotaScopeNote, quotaWarning,
  type Opportunity,
} from '../agents/tender-radar/surface/model.js';
import { createTenderRadarLocalActions } from '../electron/main/tender-radar-local-actions.js';
import { TenderRadarViewSnapshots } from '../electron/main/tender-radar-view-snapshot.js';
import { installMemoryStorage } from './fixtures/memory-storage.js';
import type { AgentSurfaceProps } from '../src/surface/contract.js';

/* ------------------------------------------------------------------ *
 * 1. 额度：不许用本地推算决定“能不能生成”
 * ------------------------------------------------------------------ */

const DEGENERATE_USAGE: Usage = {
  periodStart: '2026-12-01T00:00:00+08:00',
  periodEnd: '2027-01-01T00:00:00+08:00',
  resetAt: '2027-01-01T00:00:00+08:00',
  budget: { amount: 0, currency: 'CNY' },
  used: { amount: 2.97, currency: 'CNY' },
  remaining: { amount: 0, currency: 'CNY' },
  todayTokens: 0,
  cacheHitRate: 0,
  automaticUsage: { used: 0, limit: 0 },
  perTender: [],
};

describe('quota · 0/0 is unknown, not “used up”', () => {
  it('treats a degenerate used/limit pair as unknown and never warns', () => {
    const quota = analysisQuota(DEGENERATE_USAGE);
    expect(quota.known).toBe(false);
    expect(quota.exhausted).toBe(false);
    expect(quotaWarning(quota)).toBeNull();
  });

  it('warns only when the platform gave real numbers and they are exhausted', () => {
    const quota = analysisQuota({ ...DEGENERATE_USAGE, automaticUsage: { used: 3, limit: 3 } });
    expect(quota.known).toBe(true);
    expect(quotaWarning(quota)).toContain('每人每日团队详评次数已用完');
    // 四档额度必须点名，不能只说“额度”。
    expect(quotaScopeNote()).toContain('每月 token');
    expect(quotaScopeNote()).toContain('今日正文抓取');
  });

  it('still says which quota and when it resets after a real 429', () => {
    const copy = quotaFailureCopy(analysisQuota(DEGENERATE_USAGE));
    expect(copy).toContain('QUOTA_EXCEEDED');
    expect(copy).toContain('每人每日团队详评次数');
    expect(copy).toContain('01-01 00:00');
    // 退化数据要直说读不出来，不许写成“用完了”。
    expect(copy).not.toContain('已用完');
  });
});

/** 只改两条路径的 mock 传输：/v1/usage 给退化数据，POST analyses 回 429 + QUOTA_EXCEEDED。 */
class QuotaTransport extends TenderRadarMockTransport {
  usage: Usage = DEGENERATE_USAGE;
  override async request<T>(request: TenderRadarTransportRequest): Promise<TenderRadarTransportResponse<T>> {
    if (request.path === '/v1/usage') {
      this.requests.push(request);
      return { status: 200, headers: {}, data: this.usage } as TenderRadarTransportResponse<T>;
    }
    if (request.method === 'POST' && /^\/v1\/tenders\/[^/]+\/analyses$/.test(request.path)) {
      this.requests.push(request);
      return {
        status: 429,
        headers: { 'x-request-id': 'req-quota-1' },
        data: { code: 'QUOTA_EXCEEDED', message: 'quota exceeded' },
      } as TenderRadarTransportResponse<T>;
    }
    return super.request<T>(request);
  }
}

function memoryStore() {
  const files = new Map<string, string>();
  const sealedValues = new Map<string, string>();
  let sealedCount = 0;
  const agentData = {
    read: async (_agent: string, path: string) => files.has(path) ? { ok: true as const, content: files.get(path)! } : { ok: false as const, error: { code: 'NOT_FOUND', message: 'missing' } },
    mutate: async (_agent: string, path: string, _principal: unknown, mutate: (current: string | undefined) => string) => {
      const content = mutate(files.get(path));
      files.set(path, content);
      return { ok: true as const, content };
    },
    seal: async (_agent: string, value: string) => { sealedCount += 1; const ref = `ref-${sealedCount}`; sealedValues.set(ref, value); return { ok: true as const, ref }; },
    deleteSealed: async (_agent: string, ref: string) => { sealedValues.delete(ref); return { ok: true }; },
  };
  const sessions = { currentDesktop: (principalId: string) => ({ principalId }), principalForSession: () => undefined };
  const localAction = createTenderRadarLocalActions({ agentData, agentDataSessions: sessions, subject: { userId: 'local-user' } } as never, new TenderRadarViewSnapshots());
  return new PersonalStore({
    agentDataRead: async (_agent, path) => files.has(path) ? { ok: true, content: files.get(path)! } : { ok: false, status: 404, error: 'missing' },
    agentDataWrite: async (_agent, path, content) => { files.set(path, content); return { ok: true }; },
    agentDataSeal: async (_agent, value) => { sealedCount += 1; const ref = `ref-${sealedCount}`; sealedValues.set(ref, value); return { ok: true, ref }; },
    agentDataUnseal: async (_agent, ref) => sealedValues.has(ref) ? { ok: true, value: sealedValues.get(ref)! } : { ok: false, error: 'missing' },
    agentDataDeleteSealed: async () => ({ ok: true }),
    connectorLocalAction: async (_service, action, args) => localAction('desktop:local-user', action, args ?? {}),
  });
}

function mockWindow() {
  const sparkii = {
    createSession: vi.fn(async () => ({ ok: true as const, sessionId: 'session-1' })),
    promptSession: vi.fn(async () => ({ ok: true as const })),
    abortChat: vi.fn(async () => ({ ok: true as const })),
    isolateSession: vi.fn(async () => ({ ok: true as const })),
    connectorValidateTarget: vi.fn(async () => ({ ok: true })),
    connectorGetConfig: vi.fn(async () => ({ ok: true as const, configured: true, mode: 'live' as const })),
    connectorSaveConfig: vi.fn(async () => ({ ok: true as const, configured: true, mode: 'live' as const })),
    openAgentWithContext: vi.fn(async () => ({ ok: true, sessionId: 'bid-session' })),
    openAgentSession: vi.fn(async () => ({ ok: true as const })),
    bidImportTender: vi.fn(async () => ({ ok: true, sessionId: 'bid-session', projectId: 'bid-1', workspacePath: 'C:/ws/bid', importedMaterials: 0, reused: false })),
    bidImportLookup: vi.fn(async () => null),
    bidImportLookupBatch: vi.fn(async () => ({})),
    connectorLocalAction: vi.fn(async () => ({ ok: true as const, data: { revision: 1 } })),
    openChatSession: vi.fn(async () => ({ entries: [] as unknown[] })),
    on: vi.fn(() => () => undefined),
    completeText: vi.fn(),
    getChatState: vi.fn(async () => ({ streaming: false, steering: [], followUp: [], contextUsage: null })),
    getChatSession: vi.fn(async () => ({ workspacePath: 'C:/ws/radar', workspaceKind: 'auto' as const })),
    getSettings: vi.fn(async () => ({ chatDetailLevel: 'standard' })),
    getModelOptions: vi.fn(async () => ({ defaultModel: 'deepseek-v4-flash', models: ['deepseek-v4-flash'], provider: 'deepseek', supportsImages: {}, compatibleModels: [] })),
    listThinkingLevels: vi.fn(async () => ['low', 'medium']),
    listAgentSkills: vi.fn(async () => ({ skills: [] })),
    setChatModel: vi.fn(async () => ({ ok: true })),
    setChatThinkingLevel: vi.fn(async () => ({ ok: true })),
    setChatTitle: vi.fn(async () => ({ ok: true })),
    queueMutate: vi.fn(async () => ({ ok: true, steering: [], followUp: [] })),
    allocateAutoWorkspace: vi.fn(async () => ({ workspacePath: 'C:/ws/radar' })),
    getPathForFile: vi.fn(() => 'C:/tmp/file'),
    agentDataRead: vi.fn(async () => ({ ok: false as const, error: 'missing' })),
    agentDataWrite: vi.fn(async () => ({ ok: true as const })),
    openAttachmentFile: vi.fn(async () => ({ ok: true as const, path: 'C:/tmp/x' })),
    listPendingApprovals: vi.fn(async () => []),
    decideApproval: vi.fn(async () => ({ ok: true as const, status: 'approved' as const })),
  };
  (window as unknown as { sparkii: unknown }).sparkii = sparkii;
  return sparkii;
}

const props: AgentSurfaceProps = {
  agent: { id: 'tender-radar', name: '招标雷达', surfaceType: 'custom' }, sessionId: null, mode: 'live',
  session: { entries: [], streaming: false, meta: {} },
  actions: { newSession: vi.fn(), openSession: vi.fn(), startWorkflow: vi.fn(), review: vi.fn(), requestExport: vi.fn(), chooseDocument: vi.fn(), readDocumentBytes: vi.fn() },
};

describe('quota · limit=0 still sends the request and reports the platform 429 truthfully', () => {
  beforeEach(() => { mockWindow(); installMemoryStorage(); });
  afterEach(() => cleanup());

  it('keeps the generate button enabled, sends POST, then shows quota copy with the reset date', async () => {
    const transport = new QuotaTransport();
    const store = memoryStore();
    const radar = new RadarApi({}, transport);
    const api = (window as unknown as { sparkii: never }).sparkii;
    render(<ApprovalInboxProvider api={api}><TenderRadarSurface {...props} radarApi={radar} personalStore={store} /></ApprovalInboxProvider>);
    await screen.findByTestId('mock-badge');
    fireEvent.click(await screen.findByText('[演示] 某园区直饮水设备采购'));
    const generate = await screen.findByRole('button', { name: /生成.*详评/ });
    // limit=0 不许当成“用完了”：按钮必须可点。
    expect((generate as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(generate);
    const dialog = await screen.findByRole('dialog');
    // 退化数据不产生额度警告，但要说清这次消耗的是哪一档。
    expect(within(dialog).queryByTestId('quota-warning')).toBeNull();
    expect(within(dialog).getByTestId('quota-scope').textContent).toContain('每人每日团队详评次数');
    fireEvent.click(within(dialog).getByRole('button', { name: '确认并生成' }));
    // 请求真的发出去了（不是本地拦下的）。
    await waitFor(() => expect(transport.requests.some((request) => request.method === 'POST' && /\/analyses$/.test(request.path))).toBe(true));
    const banner = await screen.findByRole('alert');
    expect(banner.textContent).toContain('QUOTA_EXCEEDED');
    expect(banner.textContent).toContain('每人每日团队详评次数');
    // 带重置日（usage.resetAt）。
    expect(banner.textContent).toContain('01-01 00:00');
    expect(banner.textContent).not.toContain('网络');
  });
});

/* ------------------------------------------------------------------ *
 * 2. 错误：按类型说人话 + retryable
 * ------------------------------------------------------------------ */

describe('errors · six kinds, six sentences, one retryable flag each', () => {
  it('names the timeout duration and allows a retry', () => {
    const failure = describeFailure(new TenderRadarError('TIMEOUT', '平台在 120 秒内没有返回结果'));
    expect(failure.message).toContain('120 秒');
    expect(failure.message).toContain('重试');
    expect(failure.retryable).toBe(true);
    // 英文 ABORTED 不许漏到界面上。
    expect(describeError(new Error('ABORTED'))).not.toBe('ABORTED');
  });

  it('says a cancellation is a cancellation, not an error', () => {
    const failure = describeFailure(new TenderRadarError('CANCELLED', '请求已取消'));
    expect(failure.message).toContain('你取消了这次操作');
    expect(failure.message).not.toContain('失败');
    expect(failure.retryable).toBe(false);
  });

  it('keeps “cannot reach the platform” for the no-response case only', () => {
    const failure = describeFailure(new TenderRadarError('TRANSPORT_ERROR', '没有连上招标雷达平台'));
    expect(failure.message).toContain('连不上招标雷达平台');
    expect(failure.retryable).toBe(true);
  });

  it('reports a platform 5xx with its status and code', () => {
    const failure = describeFailure(new TenderRadarError('SERVICE_UNAVAILABLE', 'bad gateway', { status: 502 }));
    expect(failure.message).toContain('HTTP 502');
    expect(failure.message).toContain('SERVICE_UNAVAILABLE');
    expect(failure.retryable).toBe(true);
  });

  it('sends an expired session to the login step, without a retry', () => {
    const failure = describeFailure(new TenderRadarError('AUTHENTICATION_REQUIRED', 'PLATFORM_SESSION_EXPIRED', { status: 401 }));
    expect(failure.message).toContain('重新登录');
    expect(failure.retryable).toBe(false);
  });

  it('never calls an unknown error a network problem', () => {
    const failure = describeFailure(new TenderRadarError('INTERNAL_ERROR', 'weird thing happened'));
    expect(failure.message).toContain('未知错误');
    expect(failure.message).toContain('诊断 id');
    // 断言字符串：未知错误里不许出现“网络”二字。
    expect(failure.message).not.toContain('网络');
    expect(failure.retryable).toBe(false);
    // 空码 / 没有码的错误也一样。
    expect(describeFailure(undefined).message).not.toContain('网络');
    expect(describeFailure(new Error('Cannot read properties of undefined')).message).toContain('未知错误');
  });

  it('classifies a main-process ABORTED as a timeout with the configured limit', async () => {
    const transport = new (await import('../agents/tender-radar/surface/api-client.js')).ConnectorTransport({
      connectorRequest: async () => { throw new Error('ABORTED'); },
    } as never);
    transport.setTimeoutMs(120_000);
    const failure = await transport.request({ method: 'GET', path: '/v1/tenders' }).catch((reason: unknown) => reason);
    const copy = describeFailure(failure);
    expect(copy.code).toBe('TIMEOUT');
    expect(copy.message).toContain('120 秒');
    expect(copy.retryable).toBe(true);
  });
});

/* ------------------------------------------------------------------ *
 * 3. 时间线：不丢事件、不合并成一句话
 * ------------------------------------------------------------------ */

const CLAIM_USER_ID = 'c9fae8f357bd4a20b21275bee9080393';
const tenderBase = {
  id: 'T-timeline', title: '时间线商机', kind: 'announcement', buyer: '采购单位', region: '广州', category: '直饮水',
  deadline: '2099-01-01', publishedAt: '2026-12-10T00:00:00+08:00', updatedAt: '2026-12-10T00:00:00+08:00', version: 2,
  sources: [], summary: '', hasDetail: false, privacy: 'team', attachments: [],
} as unknown as TenderDetail;

/** 真机形状（raw timeline）：published `detail:"[]"` + `changes:[]`、correction 的 JSON map、analysis 成败、认领 UUID。 */
const rawTimeline = [
  { id: 'e1', kind: 'published', occurredAt: '2026-12-10T00:00:00+08:00', title: '版本 v1', detail: '[]', changes: [] },
  { id: 'e2', kind: 'correction', occurredAt: '2026-12-11T00:00:00+08:00', title: '版本 v2', detail: '{"deadline":true,"summary":true}', changes: ['投标截止时间 无→2026-12-11'] },
  { id: 'e3', kind: 'analysis', occurredAt: '2026-12-12T17:23:34+08:00', title: '生成detail分析', detail: 'failed' },
  { id: 'e4', kind: 'analysis', occurredAt: '2026-12-12T18:00:00+08:00', title: '生成quick分析', detail: 'succeeded' },
  { id: 'e5', kind: 'claimed', occurredAt: '2026-12-13T00:00:00+08:00', title: '认领商机', actor: CLAIM_USER_ID },
];

function feedOf(claim?: Opportunity['claim']) {
  const item = {
    ...tenderBase,
    ...(claim ? { claim } : {}),
    // 真机 versions[] 是倒序的（v2 → v1），且每个版本都带 changes。
    versions: [
      { version: 2, publishedAt: '2026-12-11T00:00:00+08:00', changedFields: ['deadline', 'summary'], changes: [] },
      { version: 1, publishedAt: '2026-12-10T00:00:00+08:00', changedFields: [], changes: [] },
    ],
  } as Opportunity;
  return buildChangeFeed(item, normalizeTimeline(rawTimeline));
}

describe('timeline · no event is dropped and no type is flattened', () => {
  it('keeps the empty-diff event as a row that says 未变更', () => {
    const entry = feedOf().find((row) => row.title === '公告版本 v1');
    expect(entry).toBeTruthy();
    // `detail:"[]"` 以前把整条事件吞掉；现在是「平台比过、没有差异」。
    expect(entry?.detail).toBe('未变更');
  });

  it('says what the version number is a version of', () => {
    const titles = feedOf().map((row) => row.title);
    expect(titles).toContain('公告版本 v2');
    expect(titles.every((title) => !/^发布 v\d+$/.test(title))).toBe(true);
  });

  it('keeps the analysis type and the failed state', () => {
    const titles = feedOf().map((row) => row.title);
    expect(titles).toContain('生成quick分析 · 已完成');
    expect(titles).toContain('生成detail分析 · 失败');
    // 不能又合并成一句“生成 / 重算详评”。
    expect(titles.every((title) => !title.includes('生成 / 重算详评'))).toBe(true);
  });

  it('prints the claimer name from claim.userName, never the raw uuid', () => {
    const named = feedOf({ userId: CLAIM_USER_ID, userName: '王工', claimedAt: '2026-12-13T00:00:00+08:00' });
    const entry = named.find((row) => row.title.includes('认领'));
    expect(entry?.title).toBe('王工认领商机');
    expect(entry?.title).not.toContain(CLAIM_USER_ID);
  });

  it('falls back to 某成员 and keeps the id in the tooltip when there is no display name', () => {
    const entry = feedOf({ userId: CLAIM_USER_ID, userName: '', claimedAt: '2026-12-13T00:00:00+08:00' })
      .find((row) => row.title.includes('认领'));
    expect(entry?.title).toBe('某成员认领商机');
    expect(entry?.title).not.toContain(CLAIM_USER_ID);
    expect(entry?.hint).toContain(CLAIM_USER_ID);
  });
});

/* ------------------------------------------------------------------ *
 * 4. 首屏：不把已知数据“优化”掉
 * ------------------------------------------------------------------ */

const base = {
  id: 'T-first', title: '首屏商机', kind: 'announcement', buyer: '采购单位', region: '广州', category: '直饮水',
  deadline: '2099-01-05T00:00:00+08:00', publishedAt: '2026-12-01T00:00:00+08:00', updatedAt: '2026-12-01T00:00:00+08:00',
  version: 1, sources: [], summary: '', hasDetail: false, privacy: 'team', attachments: [],
} as unknown as TenderDetail;

const PLATFORM_DIMENSIONS = [
  { key: 'category', label: '品类/产品线匹配', score: 20, max: 25, reason: '', evidence: [] },
  { key: 'technology', label: '技术参数/处理能力', score: 12, max: 20, reason: '', evidence: [] },
  { key: 'scale', label: '项目规模/预算匹配', score: 6, max: 15, reason: '', evidence: [] },
  { key: 'qualification', label: '资质/门槛', score: 8, max: 15, reason: '', evidence: [] },
];

function actions(timeline: TenderTimelineItem[] = [], document: TenderDocument | null = null): DetailActions {
  return {
    generate: vi.fn(), cancel: vi.fn(), export: vi.fn(), share: vi.fn(), claim: vi.fn(), status: vi.fn(), feedback: vi.fn(),
    saveNote: vi.fn(async () => undefined), deleteNote: vi.fn(async () => undefined),
    loadOriginal: vi.fn(async () => document ?? { tenderId: base.id, pages: [] }),
    loadTimeline: vi.fn(async () => timeline), loadCases: vi.fn(async () => ({ items: [] })),
    readAttachment: vi.fn(async () => ({ name: 'x', bytes: new Uint8Array() })),
    openAttachment: vi.fn(async () => undefined), saveAttachment: vi.fn(async () => undefined),
    loadContact: vi.fn(async () => ({})), deleteContact: vi.fn(async () => undefined),
  };
}

function renderDetail(overrides: Partial<Opportunity> = {}, timeline: TenderTimelineItem[] = [], document: TenderDocument | null = null) {
  const item = {
    ...base,
    score: { type: 'quick', total: 46, band: 'watch', confidence: 'low', dimensions: PLATFORM_DIMENSIONS, reasons: [], risks: [], blockers: [], rubricVersion: 'm1', modelVersion: 'deepseek-flash' },
    ...overrides,
  } as unknown as Opportunity;
  const detailActions = actions(timeline, document);
  render(<RadarDetail item={item} items={[item]} notes={[]} analysis={null} progress={null} busy={false} error={null}
    onError={vi.fn()} onSelect={vi.fn()} actions={detailActions} localContactAvailable={false} />);
  return detailActions;
}

describe('first screen · known data is rendered, not “optimised away”', () => {
  afterEach(cleanup);

  it('renders every dimension with label + score/max even when reason is empty', () => {
    renderDetail();
    const panel = screen.getByTestId('fit-panel');
    expect(panel.querySelectorAll('[data-dim]').length).toBe(4);
    const first = panel.querySelector('[data-dim="category"]')!;
    expect(first.textContent).toContain('品类/产品线匹配');
    expect(first.textContent).toContain('20');
    expect(first.textContent).toContain('/25');
  });

  it('shows the deadline as remaining days with the raw ISO kept in the title', () => {
    renderDetail();
    const copy = deadlineCopy({ ...base } as Opportunity, Date.parse('2099-01-02T12:00:00+08:00'));
    expect(copy.text).toMatch(/还剩 \d+ 天（01-0\d 00:00）/);
    const shown = screen.getByTestId('deadline-copy');
    expect(shown.textContent).toMatch(/还剩 \d+ 天（01-0\d 00:00）/);
    expect(shown.getAttribute('title')).toBe('2099-01-05T00:00:00+08:00');
  });

  it('tells who is following: claimer, status and the latest action', () => {
    const timeline = normalizeTimeline([
      { id: 'a1', kind: 'claimed', occurredAt: '2026-12-12T09:00:00+08:00', title: '认领商机', actor: CLAIM_USER_ID },
    ]);
    const rows = followersOf({
      ...tenderBase,
      claim: { userId: CLAIM_USER_ID, userName: '王工', claimedAt: '2026-12-12T09:00:00+08:00' },
      followUp: { status: 'following', updatedAt: '2026-12-12T09:00:00+08:00' },
    } as Opportunity, timeline);
    expect(rows.find((row) => row.key === 'claim')?.value).toBe('王工');
    expect(rows.find((row) => row.key === 'status')?.value).toBe('跟进中');
    expect(rows.find((row) => row.key === 'latest')?.value).toContain('王工认领商机');

    renderDetail({ claim: { userId: CLAIM_USER_ID, userName: '王工', claimedAt: '2026-12-12T09:00:00+08:00' }, followUp: { status: 'following', updatedAt: '2026-12-12T09:00:00+08:00' } as never }, timeline);
    const block = screen.getByTestId('who-follows');
    expect(block.textContent).toContain('王工');
    expect(block.textContent).toContain('跟进中');
    expect(block.textContent).toContain('最近动作');
  });

  it('states the actual reason the original text is missing, with no “也许不全” hedge', async () => {
    const doc: TenderDocument = { tenderId: base.id, pages: [], status: 'missing' };
    renderDetail({}, [], doc);
    fireEvent.click(screen.getByRole('tab', { name: /^招标原文/ }));
    const empty = await screen.findByTestId('original-empty');
    // 契约 §1.4 的 `missing`：任何版本都没有正文（不是“可能只包含部分内容”那种暗示）。
    expect(empty.textContent).toContain('任何版本都没有正文');
    expect(empty.getAttribute('data-document-status')).toBe('missing');
    expect(document.body.textContent).not.toContain('可能只包含部分内容');
    expect(document.body.textContent).not.toContain('原文可能不全');
  });
});
