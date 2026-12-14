/**
 * 每日分析额度的**三种边界**（契约 `contract-v1.md` §14.2、`contract-v1-detail-delivery.md` §2）。
 *
 * 1. `dailyAnalysis.limit = 0` **表示不限**（当期没配预算也按不限处理）：不许显示「还剩 0 次」，
 *    也不许显示 0%。
 * 2. 成员已可读 `/v1/usage`（200 只回 `dailyAnalysis`）；未放行的账号仍是 403 `FORBIDDEN`。
 *    403 静默**不显示次数**——不报错、不显示 0、不显示“未知”，生成按钮也不因此禁用。
 * 3. `used >= limit > 0` → 「今日已用完（明日 0 点重置）」且按钮 disabled；
 *    这句只说每日次数这一档，月成本 / 今日正文抓取各是各的（`quotaScopeNote`）。
 *
 * 另附：**读不到 `dailyAnalysis`**（部署前的旧 `/v1/usage`）时不出额度行——不猜、不印 0。
 *
 * 变异探针记录见 `docs/operations/mutation-audit.md`（2026-12-14 那几行）。
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SimilarCasesResult, TenderDetail, Usage } from '@sparkii/connectors';
import { TenderRadarMockTransport, type TenderRadarTransportRequest, type TenderRadarTransportResponse } from '../../../packages/connectors/src/tender-radar/index.js';
import TenderRadarSurface from '../agents/tender-radar/surface/index.js';
import { ApprovalInboxProvider } from '../src/trust/ApprovalInbox.js';
import { RadarApi } from '../agents/tender-radar/surface/api-client.js';
import { PersonalStore } from '../agents/tender-radar/surface/personal-store.js';
import { RadarDetail, type DetailActions } from '../agents/tender-radar/surface/components/radar-detail.js';
import { analysisQuota, dailyQuota, dailyQuotaBlocked, dailyQuotaLine, quotaFailureCopy, quotaWarning } from '../agents/tender-radar/surface/model.js';
import { createTenderRadarLocalActions } from '../electron/main/tender-radar-local-actions.js';
import { TenderRadarViewSnapshots } from '../electron/main/tender-radar-view-snapshot.js';
import { installMemoryStorage } from './fixtures/memory-storage.js';
import type { AgentSurfaceProps } from '../src/surface/contract.js';

const BASE_USAGE: Usage = {
  periodStart: '2026-12-01T00:00:00+08:00',
  periodEnd: '2027-01-01T00:00:00+08:00',
  resetAt: '2027-01-01T00:00:00+08:00',
  budget: { amount: 500, currency: 'CNY' },
  used: { amount: 42.5, currency: 'CNY' },
  remaining: { amount: 457.5, currency: 'CNY' },
  todayTokens: 1000,
  cacheHitRate: 0.4,
  automaticUsage: { used: 0, limit: 0 },
  perTender: [],
};

const withDaily = (used: number, limit: number): Usage => ({
  ...BASE_USAGE,
  dailyAnalysis: { used, limit, resetAt: '2026-12-15T00:00:00+08:00' },
});

/** 成员形态 200：只有 `dailyAnalysis`，没有 `automaticUsage` 等管理员字段。 */
const memberUsage = (used: number, limit: number): Usage => ({
  dailyAnalysis: { used, limit, resetAt: '2026-12-15T00:00:00+08:00' },
}) as Usage;

afterEach(cleanup);

describe('额度 · 三种边界只按平台字段读', () => {
  it('reads limit=0 as unlimited instead of “0 left”', () => {
    const quota = dailyQuota(withDaily(7, 0), 'ok');
    expect(quota.state).toBe('unlimited');
    const line = dailyQuotaLine(quota);
    expect(line).toContain('不限');
    expect(line).not.toContain('0 次');
    expect(line).not.toContain('还剩 0');
    expect(dailyQuotaBlocked(quota)).toBe(false);
  });

  it('says nothing at all for an account not cleared for radar access (/v1/usage 403)', () => {
    const quota = dailyQuota(null, 'forbidden');
    expect(quota.state).toBe('forbidden');
    expect(dailyQuotaLine(quota)).toBeNull();
    expect(dailyQuotaBlocked(quota)).toBe(false);
  });

  it('says “今日已用完（明日 0 点重置）” and blocks the button when used >= limit', () => {
    const quota = dailyQuota(withDaily(5, 5), 'ok');
    expect(quota.state).toBe('exhausted');
    expect(dailyQuotaLine(quota)).toContain('今日已用完（明日 0 点重置）');
    expect(dailyQuotaBlocked(quota)).toBe(true);
  });

  it('reports the remaining count when the platform gave real numbers', () => {
    const quota = dailyQuota(withDaily(2, 5), 'ok');
    expect(quota.state).toBe('available');
    expect(dailyQuotaLine(quota)).toContain('已用 2/5');
    expect(dailyQuotaBlocked(quota)).toBe(false);
  });

  it('stays silent before the platform ships `dailyAnalysis`', () => {
    // 部署前的 `/v1/usage` 没有这一个键：不显示次数，也不显示 0 或“未知”。
    const quota = dailyQuota(BASE_USAGE, 'ok');
    expect(quota.state).toBe('unknown');
    expect(dailyQuotaLine(quota)).toBeNull();
    expect(dailyQuotaBlocked(quota)).toBe(false);
  });
});

/* ------------------------------------------------------------------ *
 * 成员形态 200（只有 dailyAnalysis）：analysisQuota 以它为准
 * ------------------------------------------------------------------ */

describe('成员形态 200 · analysisQuota 读取 dailyAnalysis', () => {
  it('reads the member dailyAnalysis numbers instead of falling back to unknown', () => {
    const quota = analysisQuota(memberUsage(5, 10));
    expect(quota.known).toBe(true);
    expect(quota.used).toBe(5);
    expect(quota.limit).toBe(10);
    expect(quota.exhausted).toBe(false);
    expect(quotaWarning(quota)).toBeNull();
  });

  it('warns when the member dailyAnalysis numbers are exhausted', () => {
    const quota = analysisQuota(memberUsage(10, 10));
    expect(quota.known).toBe(true);
    expect(quota.exhausted).toBe(true);
    expect(quotaWarning(quota)).toContain('每人每日团队详评次数已用完');
  });

  it('treats dailyAnalysis limit=0 as unlimited, neither exhausted nor unknown', () => {
    const quota = analysisQuota(memberUsage(0, 0));
    expect(quota.known).toBe(true);
    expect(quota.exhausted).toBe(false);
    expect(quotaWarning(quota)).toBeNull();
    const copy = quotaFailureCopy(quota);
    expect(copy).toContain('不限');
    expect(copy).not.toContain('读不到有效');
    expect(copy).not.toContain('已用完');
    expect(copy).not.toContain('0 次');
  });

  it('writes 已用 5/10 and never says the daily count is unreadable after a real 429', () => {
    const copy = quotaFailureCopy(analysisQuota(memberUsage(5, 10)));
    expect(copy).toContain('已用 5/10');
    expect(copy).not.toContain('读不到有效的每日次数');
    expect(copy).not.toContain('读不到有效');
  });

  it('keeps an absent dailyAnalysis with automaticUsage 0/0 unknown', () => {
    const quota = analysisQuota(BASE_USAGE);
    expect(quota.known).toBe(false);
    expect(quota.exhausted).toBe(false);
    expect(quotaWarning(quota)).toBeNull();
    expect(dailyQuota(BASE_USAGE, 'ok').state).toBe('unknown');
  });
});

/* ------------------------------------------------------------------ *
 * 详情页：额度行 + 生成按钮
 * ------------------------------------------------------------------ */

const item = {
  id: 'T-quota', title: '额度商机', kind: 'announcement', buyer: '采购单位', region: '广州', category: '直饮水',
  deadline: '2099-01-01', publishedAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z', version: 1,
  sources: [], summary: '', hasDetail: true, privacy: 'team', attachments: [], versions: [],
} as unknown as TenderDetail;

function detailActions(): DetailActions {
  return {
    generate: vi.fn(), cancel: vi.fn(), export: vi.fn(), share: vi.fn(), claim: vi.fn(), status: vi.fn(),
    feedback: vi.fn(), saveNote: vi.fn(async () => undefined), deleteNote: vi.fn(async () => undefined),
    loadOriginal: vi.fn(async () => ({ tenderId: item.id, pages: [] })), loadTimeline: vi.fn(async () => []),
    loadCases: vi.fn(async (): Promise<SimilarCasesResult> => ({ items: [] })),
    readAttachment: vi.fn(async () => ({ name: 'x', bytes: new Uint8Array() })),
    openAttachment: vi.fn(async () => undefined), saveAttachment: vi.fn(async () => undefined),
    loadContact: vi.fn(async () => ({})), deleteContact: vi.fn(async () => undefined),
  };
}

function renderDetail(quota: ReturnType<typeof dailyQuota>) {
  render(<RadarDetail
    item={item as never} items={[item as never]} notes={[]} analysis={null} progress={null}
    busy={false} error={null} onError={vi.fn()} onSelect={vi.fn()} actions={detailActions()} localContactAvailable={false}
    quota={quota}
  />);
}

function generateButton(): HTMLButtonElement {
  return screen.getByTestId('generate-detail') as HTMLButtonElement;
}

describe('详情页 · 额度行与生成按钮', () => {
  it('writes 不限 and keeps the button clickable when the limit is 0', () => {
    renderDetail(dailyQuota(withDaily(0, 0), 'ok'));
    expect(screen.getByTestId('quota-line').textContent).toContain('不限');
    expect(screen.queryByText(/还剩 0 次/)).toBeNull();
    expect(screen.queryByText(/已用完/)).toBeNull();
    expect(generateButton().disabled).toBe(false);
  });

  it('shows no quota line at all for the 403 case and keeps the button clickable', () => {
    renderDetail(dailyQuota(null, 'forbidden'));
    expect(screen.queryByTestId('quota-line')).toBeNull();
    // 不显示 0、不显示「还剩」、也不把读不到说成“未知”。
    expect(screen.queryByText(/0\/0/)).toBeNull();
    expect(screen.queryByText(/还剩 \d+ 次/)).toBeNull();
    expect(screen.queryByText(/额度暂不可用/)).toBeNull();
    expect(generateButton().disabled).toBe(false);
  });

  it('writes 今日已用完（明日 0 点重置）and disables the button when the quota is used up', () => {
    renderDetail(dailyQuota(withDaily(5, 5), 'ok'));
    expect(screen.getByTestId('quota-line').textContent).toContain('今日已用完（明日 0 点重置）');
    expect(generateButton().disabled).toBe(true);
    expect(generateButton().getAttribute('title')).toContain('明日 0 点重置');
  });
});

/* ------------------------------------------------------------------ *
 * 工作台：成员形态 200 显示真实次数；/v1/usage 403 不许变成错误横幅
 * ------------------------------------------------------------------ */

class UsageForbiddenTransport extends TenderRadarMockTransport {
  override async request<T>(request: TenderRadarTransportRequest): Promise<TenderRadarTransportResponse<T>> {
    if (request.path === '/v1/usage') {
      this.requests.push(request);
      return { status: 403, headers: { 'x-request-id': 'req-usage-403' }, data: { code: 'FORBIDDEN', message: 'forbidden' } } as TenderRadarTransportResponse<T>;
    }
    return super.request<T>(request);
  }
}

/** 成员形态的 `/v1/usage`：200，只有 dailyAnalysis（没有 automaticUsage）。 */
class MemberUsageTransport extends TenderRadarMockTransport {
  private readonly usage: { used: number; limit: number };
  constructor(usage: { used: number; limit: number }) { super(); this.usage = usage; }
  override async request<T>(request: TenderRadarTransportRequest): Promise<TenderRadarTransportResponse<T>> {
    if (request.path === '/v1/usage') {
      this.requests.push(request);
      return {
        status: 200,
        headers: {},
        data: { dailyAnalysis: { used: this.usage.used, limit: this.usage.limit, resetAt: '2026-12-15T00:00:00+08:00' } },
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

async function openWorkspaceWithUsage(transport: TenderRadarMockTransport) {
  const radar = new RadarApi({}, transport);
  const api = (window as unknown as { sparkii: never }).sparkii;
  render(<ApprovalInboxProvider api={api}><TenderRadarSurface {...props} radarApi={radar} personalStore={memoryStore()} /></ApprovalInboxProvider>);
  await screen.findByTestId('mock-badge');
  fireEvent.click(await screen.findByText('[演示] 某园区直饮水设备采购'));
}

describe('工作台 · 成员形态 200 显示真实次数、按钮按次数可用', () => {
  beforeEach(() => { mockWindow(); installMemoryStorage(); });

  it('shows 团队详评次数：已用 5/10 for a member and keeps the generate button enabled', async () => {
    await openWorkspaceWithUsage(new MemberUsageTransport({ used: 5, limit: 10 }));
    const line = await screen.findByTestId('quota-line');
    expect(line.textContent).toContain('团队详评次数：已用 5/10');
    const generate = screen.getByTestId('generate-detail') as HTMLButtonElement;
    expect(generate.disabled).toBe(false);
    fireEvent.click(generate);
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).not.toContain('读不到有效');
  });

  it('shows 今日已用完（明日 0 点重置）and disables generate when member dailyAnalysis is exhausted', async () => {
    await openWorkspaceWithUsage(new MemberUsageTransport({ used: 10, limit: 10 }));
    const line = await screen.findByTestId('quota-line');
    expect(line.textContent).toContain('今日已用完（明日 0 点重置）');
    const generate = screen.getByTestId('generate-detail') as HTMLButtonElement;
    expect(generate.disabled).toBe(true);
  });

  it('shows 不限 for member dailyAnalysis 0/0 without saying 0 次 or unknown', async () => {
    await openWorkspaceWithUsage(new MemberUsageTransport({ used: 0, limit: 0 }));
    const line = await screen.findByTestId('quota-line');
    expect(line.textContent).toContain('不限');
    expect(line.textContent).not.toContain('还剩 0 次');
    expect(line.textContent).not.toContain('已用完');
    expect(screen.queryByText(/未知/)).toBeNull();
    const generate = screen.getByTestId('generate-detail') as HTMLButtonElement;
    expect(generate.disabled).toBe(false);
  });
});

describe('工作台 · 未放行账号 403 不报错、不显示次数、按钮可用', () => {
  beforeEach(() => { mockWindow(); installMemoryStorage(); });

  it('keeps the workspace quiet for an account not cleared for radar access (/v1/usage 403)', async () => {
    await openWorkspaceWithUsage(new UsageForbiddenTransport());

    // 不报错：既没有额度错误横幅，也没有“未知/0 次”这类折腾。
    expect(screen.queryByText(/额度与动态暂不可用/)).toBeNull();
    expect(screen.queryByText(/额度暂不可用/)).toBeNull();
    expect(screen.queryByTestId('quota-line')).toBeNull();
    expect(screen.queryByText(/0\/0|还剩 0 次/)).toBeNull();

    // 生成按钮照常可点（不许因为拿不到 usage 就禁用）。
    const generate = screen.getByTestId('generate-detail');
    expect((generate as HTMLButtonElement).disabled).toBe(false);
  });
});
