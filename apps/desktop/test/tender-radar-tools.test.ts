// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TENDER_RADAR_SERVICE, TENDER_RADAR_TOOL_DECLARATIONS } from '@sparkii/connectors';
import type { AuditStore } from '@sparkii/approval';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExternalServiceHub } from '../electron/main/external-service.js';
import { assembleExternalServices } from '../electron/main/external-service-registry.js';
import { tenderRadarContextFiles, tenderRadarRemoteExecutor, tenderRadarRendererAction } from '../electron/main/external-service-registration.js';
import { AgentDataService, AgentDataSessionRegistry } from '../electron/main/agent-data-service.js';
import { buildViewSnapshot, DEFAULT_FILTERS } from '../agents/tender-radar/surface/model.js';
import { sanitizeViewSnapshot } from '../electron/main/tender-radar-view-snapshot.js';

const bases: string[] = [];
const OWNER = 'session:user-1';
const SHARED_TEAM_RECORD = {
  privateId: 'T-1', tenderId: 'T-1', sharedAt: '2026-11-27T00:00:00Z',
  item: {
    kind: 'private', id: 'T-1', title: 'Team tender', buyer: 'Buyer', region: '上海市', category: '直饮水',
    status: 'following', createdAt: '2026-11-27T00:00:00Z', updatedAt: '2026-11-27T00:00:00Z',
    attachments: [], timeline: [], analysisSummary: { analysisId: 'A-1', version: 2 },
  },
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
}

function fixture(options: {
  roles?: unknown; target?: unknown; userId?: string; tenantId?: string;
  enforceConfigRole?: boolean;
  analysisStatus?: string; cancelConflict?: boolean;
  /** 每次读服务端商机都回调（count 从 1 开始）：用例用它模拟“两次复核之间被别的写改掉了”。 */
  onTenderRead?: (count: number, setTarget: (value: unknown) => void) => void;
  /** 每次读服务端分析都回调（count 从 1 开始）：钉“写入前会对分析与商机的绑定再核一次”。 */
  onAnalysisRead?: (count: number, setAnalysis: (value: unknown) => void) => void;
  onAnalysis?: (setTarget: (value: unknown) => void) => void;
  onAttachment?: (setTarget: (value: unknown) => void) => void;
  /** Team tenders the platform list returned; they are never written into the local shared catalogue. */
  platformTeam?: string[];
  /** Team analyses the platform holds for those tenders; each one carries a `tenderId` binding. */
  platformAnalysis?: string[];
  /** Override the response for `GET /v1/tenders/:id` (used to model a 4xx verification failure). */
  tenderReadResponse?: (tenderId: string) => Response | undefined;
  /** Override a single attachment download response (content-type / headers / failures). */
  attachmentResponse?: (attachmentId: string) => Response | undefined;
  /** Override `/v1/me` (e.g. simulate a 401 with a platform x-request-id). */
  meResponse?: () => Response | undefined;
  log?: (level: 'info' | 'warn' | 'error', msg: string, ctx?: Record<string, unknown>) => void;
} = {}) {
  const base = mkdtempSync(join(tmpdir(), 'sparkii-tender-tools-'));
  bases.push(base);
  const calls: Array<{ url: string; method: string; headers: Headers; body: unknown }> = [];
  let target = Object.prototype.hasOwnProperty.call(options, 'target') ? options.target : {
    id: 'T-1', privacy: 'team', title: 'Team tender',
    analysisSummary: { analysisId: 'A-1', type: 'team', version: 2, status: 'succeeded' },
  };
  let analysis: unknown = { analysisId: 'A-1', tenderId: 'T-1', type: 'team', visibility: 'team', version: 2, status: 'succeeded' };
  let tenderReads = 0;
  let analysisReads = 0;
  const readTarget = (): Response => {
    const snapshot = target;
    tenderReads += 1;
    options.onTenderRead?.(tenderReads, (value) => { target = value; });
    return json(snapshot);
  };
  const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const rawBody = init?.body;
    const body = typeof rawBody === 'string' ? JSON.parse(rawBody) : rawBody;
    calls.push({ url: url.toString(), method, headers: new Headers(init?.headers), body });
    const customTenderRead = /^\/v1\/tenders\/([^/]+)$/.exec(url.pathname);
    if (customTenderRead && method === 'GET' && options.tenderReadResponse) {
      const custom = options.tenderReadResponse(customTenderRead[1]!);
      if (custom) return custom;
    }
    if (url.pathname === '/v1/me' && options.meResponse) {
      const custom = options.meResponse();
      if (custom) return custom;
    }
    if (url.pathname === '/v1/me') return json({
      userId: options.userId === undefined ? 'user-1' : options.userId,
      tenantId: options.tenantId === undefined ? 'tenant-1' : options.tenantId,
      roles: options.roles === undefined ? ['admin'] : options.roles,
    });
    if (url.pathname === '/v1/tenders/T-1' && method === 'GET') return readTarget();
    const platformTarget = /^\/v1\/tenders\/([^/]+)$/.exec(url.pathname);
    if (platformTarget && method === 'GET' && (options.platformTeam ?? []).includes(platformTarget[1])) {
      const record = target as { id?: unknown } | null;
      const snapshot = record && record.id === platformTarget[1] ? record : { id: platformTarget[1], privacy: 'team', title: 'Platform team tender' };
      // 先快照、再回调：回调改掉的是“下一次读”的值，不是本次回包。
      tenderReads += 1;
      options.onTenderRead?.(tenderReads, (value) => { target = value; });
      return json(snapshot);
    }
    const platformTenderWrite = /^\/v1\/tenders\/([^/]+)\/(claim|status)$/.exec(url.pathname);
    if (platformTenderWrite && (options.platformTeam ?? []).includes(platformTenderWrite[1]) && (method === 'POST' || method === 'DELETE')) {
      return json(platformTenderWrite[2] === 'claim'
        ? { id: platformTenderWrite[1], userId: method === 'DELETE' ? null : 'user-1', claimedAt: '2026-12-13T00:00:00Z' }
        : { id: platformTenderWrite[1], privacy: 'team', accepted: true });
    }
    const platformAnalysisRead = /^\/v1\/analyses\/([^/]+)$/.exec(url.pathname);
    if (platformAnalysisRead && method === 'GET' && (options.platformAnalysis ?? []).includes(platformAnalysisRead[1])) return json(analysis);
    const platformAnalysisWrite = /^\/v1\/analyses\/([^/]+)\/(cancel|feedback|export)$/.exec(url.pathname);
    if (platformAnalysisWrite && method === 'POST' && (options.platformAnalysis ?? []).includes(platformAnalysisWrite[1])) {
      if (platformAnalysisWrite[2] === 'export') return new Response(new Uint8Array([80, 68, 70]), { headers: { 'content-type': 'application/pdf' } });
      if (platformAnalysisWrite[2] === 'cancel') return json({ analysisId: platformAnalysisWrite[1], tenderId: (options.platformTeam ?? [])[0], status: 'cancelled', progress: 100 });
      return json({ id: 'F-1', analysisId: platformAnalysisWrite[1], userId: 'user-1', ...(body as Record<string, unknown>) });
    }
    if (/^\/v1\/tenders\/[^/]+\/analyses$/.test(url.pathname) && method === 'POST') return json({ id: 'A-new', privacy: 'team', accepted: true });
    const attachmentMatch = /^\/v1\/tenders\/T-1\/attachments\/([^/]+)$/.exec(url.pathname);
    if (attachmentMatch && method === 'GET' && options.attachmentResponse) {
      const custom = options.attachmentResponse(decodeURIComponent(attachmentMatch[1]!));
      if (custom) return custom;
    }
    if (url.pathname === '/v1/tenders/T-1/attachments/A-1' && method === 'GET') {
      options.onAttachment?.((value) => { target = value; });
      return new Response(new Uint8Array([7, 8, 9]), { headers: { 'content-type': 'application/octet-stream', 'x-request-id': 'srv-attach-a1' } });
    }
    if (url.pathname === '/v1/tenders/T-1/status' && method === 'POST') return json({ id: 'T-1', privacy: 'team', accepted: true });
    if (url.pathname === '/v1/tenders/T-1/claim' && method === 'POST') return json({ userId: 'user-1', userName: 'Sales', claimedAt: '2026-11-27T00:00:00Z' });
    if (url.pathname === '/v1/analyses/A-1/feedback' && method === 'POST') return json({ id: 'F-1', analysisId: 'A-1', userId: 'user-1', ...body });
    if (url.pathname === '/v1/analyses/A-1/cancel' && method === 'POST') {
      if (options.cancelConflict) return json({ error: 'already terminal' }, 409);
      return json({ analysisId: 'A-1', tenderId: 'T-1', status: options.analysisStatus ?? 'cancelled', progress: 100, updatedAt: '2026-11-27T01:00:00Z' });
    }
    if (url.pathname === '/v1/analyses/A-1/status' && method === 'GET') return json({
      analysisId: 'A-1', tenderId: 'T-1', status: (analysis as { status?: unknown })?.status ?? options.analysisStatus ?? 'cancelled', progress: 100, updatedAt: '2026-11-27T01:00:00Z',
    });
    if (url.pathname === '/v1/tenders/T-1/analyses' && method === 'POST') return json({ id: 'A-1', privacy: 'team', accepted: true });
    if (url.pathname === '/v1/tenders' && method === 'GET') return json({ items: [{ id: 'T-1', privacy: 'team' }], page: { hasMore: false } });
    if (url.pathname === '/v1/analyses/A-1' && method === 'GET') {
      options.onAnalysis?.((value) => { target = value; });
      const snapshot = analysis;
      analysisReads += 1;
      options.onAnalysisRead?.(analysisReads, (value) => { analysis = value; });
      return json(snapshot);
    }
    if (url.pathname === '/v1/news' && method === 'GET') return json([{ id: 'N-1', title: 'Team news' }]);
    if (url.pathname === '/v1/sources/health' && method === 'GET') return json([{ id: 'S-1', status: 'healthy' }]);
    if (url.pathname === '/v1/uploads' && method === 'POST') return json({ uploadId: 'U-1', fileId: 'F-1' });
    return json({ error: 'not found' }, 404);
  }) as unknown as typeof fetch;
  const events: Array<Record<string, unknown>> = [];
  const logs: Array<{ level: string; msg: string; ctx?: Record<string, unknown> }> = [];
  const audit = { append: vi.fn(async (event: Record<string, unknown>) => {
    events.push(event);
    return { ...event, id: 'audit', ts: Date.now() };
  }) } as unknown as AuditStore;
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.concat([Buffer.from('enc:'), Buffer.from(value).reverse()]),
    decryptString: (value: Buffer) => Buffer.from(value.subarray(4)).reverse().toString('utf8'),
  };
  const agentData = new AgentDataService({ dataDir: base, audit, safeStorage });
  const agentDataSessions = new AgentDataSessionRegistry();
  agentDataSessions.register('user-1', 'user-1');
  const attachmentRequests: Array<{ method: string; path: string; responseType?: string }> = [];
  const contextFiles = tenderRadarContextFiles();
  const hub = new ExternalServiceHub({
    dataDir: base,
    audit,
    safeStorage,
    fetchImpl,
    log: options.log ?? ((level, msg, ctx) => { logs.push({ level, msg, ...(ctx ? { ctx } : {}) }); }),
    /*
     * 故意不提供 `confirmAction`：用户同意已经在**渲染层**（APP 内模态）完成。
     * 这一组用例钉的正是新契约：主进程不再弹原生确认框，也不再把“没配确认器”
     * 当成“用户拒绝”（以前那样会让所有写操作静默失败）。
     */
  });
  hub.register({
    id: TENDER_RADAR_SERVICE, defaultMode: 'live', credentialRequired: true,
    tools: [...TENDER_RADAR_TOOL_DECLARATIONS], targetArgument: 'targetTenderId',
    remoteExecutor: tenderRadarRemoteExecutor({ audit, agentData, agentDataSessions, subject: { userId: 'user-1' } } as never),
    rendererAction: tenderRadarRendererAction(),
    contextFiles: (input) => contextFiles({
      ...input,
      request: (request) => {
        attachmentRequests.push({ method: request.method, path: request.path, ...(request.responseType ? { responseType: request.responseType } : {}) });
        return input.request(request);
      },
    }),
    configRole: options.enforceConfigRole === false ? undefined : 'admin',
    mockTransport: async () => ({ status: 200, headers: {}, data: {} }),
  });
  return { base, hub, calls, events, logs, attachmentRequests, fetchImpl, agentData, agentDataSessions, setTarget: (value: unknown) => { target = value; }, setAnalysis: (value: unknown) => { analysis = value; } };
}

async function ready(context: ReturnType<typeof fixture>, options: { store?: 'valid' | 'corrupt' | 'missing' } = {}) {
  expect(await context.hub.saveConfig(OWNER, TENDER_RADAR_SERVICE, {
    mode: 'live', baseUrl: 'https://radar.example', token: 'tool-secret',
  })).toMatchObject({ ok: true });
  if (options.store === 'corrupt') {
    expect(await context.agentData.write('tender-radar', 'personal/store.json', '{broken', { principalId: 'user-1', sessionId: 'user-1' })).toEqual({ ok: true });
  } else if (options.store !== 'missing') {
    expect(await context.agentData.write('tender-radar', 'personal/store.json', JSON.stringify({
      manual: [], shared: [SHARED_TEAM_RECORD], overlays: {}, isolatedSessions: [],
      privacy: { privateModelAllowed: false, personalContextAllowed: false }, privacyRevision: 0, privacyState: 'active',
    }), { principalId: 'user-1', sessionId: 'user-1' })).toEqual({ ok: true });
  }
  context.calls.length = 0;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true });
});

describe('P-TR5 renderer write fencing', () => {
  it('denies arbitrary renderer writes without a typed action', async () => {
    const context = fixture();
    await ready(context);
    expect(await context.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T-1/status', json: { status: 'following' },
    })).toMatchObject({ ok: false, error: { code: 'ACTION_REQUIRED' } });
    expect(context.calls).toEqual([]);
  });

  it('encodes attachment uploads as multipart with a neutral server filename', async () => {
    const context = fixture();
    await ready(context);
    const result = await context.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/uploads', action: 'attachment.upload',
      bytes: new Uint8Array([1, 2, 3]),
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'attachment; filename="13800138000-王主任.pdf"',
      },
    });
    expect(result.ok ? null : result.error).toBeNull();
    const upload = context.calls.find((call) => new URL(call.url).pathname === '/v1/uploads');
    expect(upload?.headers.get('content-type')).toMatch(/^multipart\/form-data; boundary=/);
    expect(upload?.headers.get('content-disposition')).toBeNull();
    const body = Buffer.from(upload?.body as ArrayBuffer);
    expect(body.includes(Buffer.from([1, 2, 3]))).toBe(true);
    expect(body.toString()).toMatch(/name="file"; filename="[0-9a-f-]+\.bin"/);
    expect(body.toString()).toContain('Content-Type: application/pdf');
    expect(body.toString()).not.toContain('13800138000');
    expect(body.toString()).not.toContain('王主任');
  });

  it('rejects renderer-supplied multipart metadata before any upload', async () => {
    const context = fixture();
    await ready(context);
    expect(await context.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/uploads', action: 'attachment.upload',
      bytes: new Uint8Array([1]), multipart: { field: 'file', filename: 'private-name.pdf', contentType: 'application/pdf' },
    })).toMatchObject({ ok: false, error: { code: 'ACTION_DENIED' } });
    expect(context.calls).toEqual([]);
  });

  it('executes a typed status action only after target validation and confirmation', async () => {
    const context = fixture();
    await ready(context);
    expect(await context.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T-1/status', action: 'tender.status', json: { status: 'following' },
    })).toMatchObject({ ok: true, status: 200 });
    expect(context.calls.map((call) => new URL(call.url).pathname)).toEqual(['/v1/me', '/v1/tenders/T-1', '/v1/me', '/v1/tenders/T-1', '/v1/tenders/T-1/status']);
    expect(context.calls.at(-1)?.body).toEqual({ status: 'following' });
  });

  it('lets a sales user create the confirmed team analysis through the renderer action', async () => {
    const context = fixture({ roles: ['sales'], enforceConfigRole: false });
    await ready(context);
    expect(await context.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T-1/analyses', action: 'analysis.create', json: { type: 'team' },
    })).toMatchObject({ ok: true, status: 200 });
    expect(context.calls.filter((call) => call.method === 'POST').map((call) => new URL(call.url).pathname))
      .toEqual(['/v1/tenders/T-1/analyses']);
  });

  it('revalidates the analysis and target binding before the write', async () => {
    // 第一次校验后服务端又出了新版分析：写入前那次复核必须拦住（不再有对话框，但两次复核还在）。
    const context = fixture({ onAnalysisRead: (count, setAnalysis) => {
      if (count === 1) setAnalysis({ analysisId: 'A-2', tenderId: 'T-1', type: 'team', visibility: 'team', version: 3, status: 'succeeded' });
    } });
    await ready(context);
    expect(await context.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/analyses/A-1/feedback', action: 'analysis.feedback',
      json: { verdict: 'worthwhile', reason: '值得' },
    })).toMatchObject({ ok: false, error: { code: 'ANALYSIS_DENIED' } });
    expect(context.calls.some((call) => call.method === 'POST')).toBe(false);
    expect(context.calls.filter((call) => call.method === 'GET' && new URL(call.url).pathname === '/v1/analyses/A-1')).toHaveLength(2);
  });

  it('rejects private targets and writes without any host-side confirmation prompt', async () => {
    const context = fixture({ target: { id: 'T-1', privacy: 'private' } });
    await ready(context);
    expect(await context.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T-1/status', action: 'tender.status', json: { status: 'following' },
    })).toMatchObject({ ok: false, error: { code: 'TARGET_DENIED' } });
    expect(context.calls.some((call) => call.method === 'POST')).toBe(false);

    // 新契约：用户同意在渲染层（APP 内模态），主进程不再弹原生确认框 —— 没配确认器也不能变成“用户拒绝”。
    const confirmedByRenderer = fixture();
    await ready(confirmedByRenderer);
    expect(await confirmedByRenderer.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T-1/status', action: 'tender.status', json: { status: 'following' },
    })).toMatchObject({ ok: true, status: 200 });
    expect(confirmedByRenderer.calls.filter((call) => call.method === 'POST')).toHaveLength(1);
    expect(confirmedByRenderer.events.some((event) => event.action === 'connector.action.denied')).toBe(false);
  });

  it('rejects an action when its method or route does not match the declared policy', async () => {
    const context = fixture();
    await ready(context);
    expect(await context.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T-1/status', action: 'tender.claim', json: {},
    })).toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
    expect(context.calls.some((call) => call.method === 'POST')).toBe(false);
  });

  it('allows explicit mock configuration without a live administrator role request', async () => {
    const context = fixture({ roles: ['sales'] });
    expect(await context.hub.saveConfig(OWNER, TENDER_RADAR_SERVICE, { mode: 'mock' }))
      .toMatchObject({ ok: true, configured: true, mode: 'mock' });
    expect(context.calls).toEqual([]);
  });

  it('requires admin for live configuration and binds credentials to their origin', async () => {
    const sales = fixture({ roles: ['sales'] });
    expect(await sales.hub.saveConfig(OWNER, TENDER_RADAR_SERVICE, {
      mode: 'live', baseUrl: 'https://radar.example', token: 'tool-secret',
    })).toMatchObject({ ok: false, error: { code: 'ROLE_DENIED' } });
    expect(await sales.hub.deleteCredential(OWNER, TENDER_RADAR_SERVICE)).toMatchObject({ ok: false });

    const context = fixture();
    await ready(context);
    expect(await context.hub.saveConfig(OWNER, TENDER_RADAR_SERVICE, {
      mode: 'live', baseUrl: 'https://other.example',
    })).toMatchObject({ ok: false, error: { code: 'CREDENTIAL_ORIGIN_MISMATCH' } });
  });
});

/**
 * 平台列表里的团队商机从来不会写进本机 `personal/store.json` 的 `data.shared`（那里只记
 * 「本机私有商机共享给团队」那一刻），所以本机目录既不是授权判据，也不是可写清单。
 * owner 2026-12-13：写操作全放开，授权以服务端为准。下面逐条钉住：
 *   • 不在本机目录里的平台团队商机，六个动作都可用，且「身份 + 目标回等」在确认前后各来一次；
 *   • 服务端说 privacy!=='team' 仍然拒绝，且一个写请求都不发；
 *   • 确认框、approval 复核、agent 工具路径与目录外读工具判定不变。
 */
describe('P-TR5 platform team tenders outside the local shared catalogue', () => {
  const PLATFORM_TEAM = 'T-platform-9';
  const PLATFORM_ANALYSIS = 'A-platform-9';
  const PLATFORM_TARGET = {
    id: PLATFORM_TEAM, privacy: 'team', title: 'Platform team tender',
    analysisSummary: { analysisId: PLATFORM_ANALYSIS, type: 'team', version: 2, status: 'succeeded' },
  };
  const PLATFORM_ANALYSIS_RECORD = {
    analysisId: PLATFORM_ANALYSIS, tenderId: PLATFORM_TEAM, type: 'team', visibility: 'team', version: 2, status: 'running',
  };

  /** The platform tender/analysis pair is never written into the local catalogue `ready()` installs. */
  const platformReady = async (options: Parameters<typeof fixture>[0] = {}) => {
    const context = fixture({
      roles: ['sales'], enforceConfigRole: false,
      platformTeam: [PLATFORM_TEAM], platformAnalysis: [PLATFORM_ANALYSIS], target: PLATFORM_TARGET,
      ...options,
    });
    await ready(context);
    context.setAnalysis(PLATFORM_ANALYSIS_RECORD);
    return context;
  };

  type PlatformWrite = {
    action: string;
    request: Record<string, unknown>;
    /** The one write this action may issue; everything before it must be a server re-check. */
    sequence: string[];
    /** Code when the server says the target is private before the confirmation dialog. */
    privateDenial: 'TARGET_DENIED' | 'ANALYSIS_DENIED';
  };

  /** `analysis.*` binds analysis→tender first, then runs the tender gate twice around the dialog. */
  const analysisWrite = (action: string, verb: string, json?: unknown): PlatformWrite => ({
    action,
    request: { method: 'POST', path: `/v1/analyses/${PLATFORM_ANALYSIS}/${verb}`, action, idempotencyKey: `${verb}-platform`, ...(json ? { json } : {}) },
    // verifyAnalysis → 身份/目标 → 确认框 → 身份/目标 → verifyAnalysis → 写。
    sequence: [
      `GET /v1/analyses/${PLATFORM_ANALYSIS}`, `GET /v1/tenders/${PLATFORM_TEAM}`, 'GET /v1/me',
      'GET /v1/me', `GET /v1/tenders/${PLATFORM_TEAM}`,
      'GET /v1/me', `GET /v1/tenders/${PLATFORM_TEAM}`,
      `GET /v1/analyses/${PLATFORM_ANALYSIS}`, `GET /v1/tenders/${PLATFORM_TEAM}`, 'GET /v1/me',
      `POST /v1/analyses/${PLATFORM_ANALYSIS}/${verb}`,
    ],
    privateDenial: 'ANALYSIS_DENIED',
  });

  const PLATFORM_WRITES: PlatformWrite[] = [
    {
      action: 'tender.claim',
      request: { method: 'POST', path: `/v1/tenders/${PLATFORM_TEAM}/claim`, action: 'tender.claim', idempotencyKey: 'claim-platform' },
      sequence: [
        'GET /v1/me', `GET /v1/tenders/${PLATFORM_TEAM}`,
        'GET /v1/me', `GET /v1/tenders/${PLATFORM_TEAM}`,
        `POST /v1/tenders/${PLATFORM_TEAM}/claim`,
      ],
      privateDenial: 'TARGET_DENIED',
    },
    {
      action: 'tender.release',
      request: { method: 'DELETE', path: `/v1/tenders/${PLATFORM_TEAM}/claim`, action: 'tender.release', idempotencyKey: 'release-platform' },
      sequence: [
        'GET /v1/me', `GET /v1/tenders/${PLATFORM_TEAM}`,
        'GET /v1/me', `GET /v1/tenders/${PLATFORM_TEAM}`,
        `DELETE /v1/tenders/${PLATFORM_TEAM}/claim`,
      ],
      privateDenial: 'TARGET_DENIED',
    },
    {
      action: 'tender.status',
      request: { method: 'POST', path: `/v1/tenders/${PLATFORM_TEAM}/status`, action: 'tender.status', json: { status: 'following' } },
      sequence: [
        'GET /v1/me', `GET /v1/tenders/${PLATFORM_TEAM}`,
        'GET /v1/me', `GET /v1/tenders/${PLATFORM_TEAM}`,
        `POST /v1/tenders/${PLATFORM_TEAM}/status`,
      ],
      privateDenial: 'TARGET_DENIED',
    },
    analysisWrite('analysis.cancel', 'cancel'),
    analysisWrite('analysis.feedback', 'feedback', { verdict: 'worthwhile', reason: '值得' }),
    analysisWrite('analysis.export', 'export'),
  ];

  it('creates a team analysis for a platform team tender that is not in the local catalogue', async () => {
    const context = fixture({ roles: ['sales'], enforceConfigRole: false, platformTeam: [PLATFORM_TEAM] });
    await ready(context);
    expect(await context.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: `/v1/tenders/${PLATFORM_TEAM}/analyses`, action: 'analysis.create', json: { type: 'team' },
    })).toMatchObject({ ok: true, status: 200 });
    // 服务端校验仍然在：身份 → 目标回等 → 身份 → 目标回等（二次校验）→ 真正写入。
    expect(context.calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual([
      'GET /v1/me', `GET /v1/tenders/${PLATFORM_TEAM}`,
      'GET /v1/me', `GET /v1/tenders/${PLATFORM_TEAM}`,
      `POST /v1/tenders/${PLATFORM_TEAM}/analyses`,
    ]);
    expect(context.events.filter((event) => event.action === 'connector.target.allowed')).toHaveLength(2);
  });

  it.each(PLATFORM_WRITES)('$action 在平台团队商机上通过，服务端复核与审计一次不少', async ({ action, request, sequence }) => {
    const context = await platformReady();
    const result = await context.hub.request(OWNER, TENDER_RADAR_SERVICE, request);
    expect(result).toMatchObject({ ok: true, status: 200 });
    if (action === 'analysis.export') expect((result as { data?: unknown }).data).toBeInstanceOf(Uint8Array);
    // 目录判定已不在路径上，但服务端复核一步没少：确认前后各一次身份 + 目标回等。
    expect(context.calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual(sequence);
    const allowed = context.events
      .filter((event) => event.action === 'connector.target.allowed')
      .map((event) => String(event.payloadSummary));
    expect(allowed).toEqual([
      expect.stringContaining(`action=renderer:${action}`),
      expect.stringContaining(`action=renderer-execute:${action}`),
    ]);
    expect(allowed.every((summary) => summary.includes(`targetTenderId=${PLATFORM_TEAM}`))).toBe(true);
    expect(context.events.some((event) => event.action === 'connector.action.completed' && String(event.payloadSummary).includes(`action=${action}`))).toBe(true);
  });

  it.each(PLATFORM_WRITES)('$action 在服务端说 private 时拒绝，且一个写请求都不发', async ({ action, request, privateDenial }) => {
    // 本机私有商机与平台上的私有商机在主进程里是同一件事：都不在本机 shared 目录，服务端都说
    // privacy!=='team'。改动前它们被目录预判挡成 TARGET_UNKNOWN，现在由服务端说 TARGET_DENIED；
    // analysis.* 更早一步（verifyAnalysis 的 analysis→tender 对应）就拒，所以报 ANALYSIS_DENIED。
    const context = await platformReady({ target: { id: PLATFORM_TEAM, privacy: 'private', analysisSummary: PLATFORM_TARGET.analysisSummary } });
    expect(await context.hub.request(OWNER, TENDER_RADAR_SERVICE, request))
      .toMatchObject({ ok: false, error: { code: privateDenial } });
    expect(context.calls.every((call) => call.method === 'GET')).toBe(true);
    // 拒绝一律留审计：目标闸有 target.denied，其它每一道都有 hub 级的 action.denied。
    expect(context.events.some((event) => event.action === 'connector.action.denied'
      && String(event.payloadSummary).includes(`action=${action}`))).toBe(true);
    if (privateDenial === 'TARGET_DENIED') {
      expect(context.events.some((event) => event.action === 'connector.target.denied' && event.decision === 'denied')).toBe(true);
    }
    expect(context.events.some((event) => event.action === 'connector.action.completed')).toBe(false);
  });

  it.each(PLATFORM_WRITES)('$action 在最后一次复核前目标变成 private 时给出 TARGET_DENIED，且没有写请求', async ({ action, request }) => {
    // 确认已搬到渲染层，但“执行前再核一次”不能省：这里让第二次复核（analysis.* 是第三次读）看到 private。
    const flipAfter = action.startsWith('analysis.') ? 2 : 1;
    const context = await platformReady({ onTenderRead: (count, setTarget) => {
      if (count === flipAfter) setTarget({ id: PLATFORM_TEAM, privacy: 'private', analysisSummary: PLATFORM_TARGET.analysisSummary });
    } });
    expect(await context.hub.request(OWNER, TENDER_RADAR_SERVICE, request))
      .toMatchObject({ ok: false, error: { code: 'TARGET_DENIED' } });
    expect(context.calls.every((call) => call.method === 'GET')).toBe(true);
    expect(context.events.some((event) => event.action === 'connector.target.denied'
      && String(event.payloadSummary).includes(`action=renderer-execute:${action}`))).toBe(true);
  });

  it('lets a renderer-confirmed write through without a host-side prompt or an audit denial', async () => {
    // 旧行为：没通过 `dialog.showMessageBox` 就回 APPROVAL_DENIED。新契约：主进程不弹、不拒，
    // 只校验与审计；用户同意由渲染层模态负责（顺序由渲染层用例钉住）。
    const context = await platformReady();
    expect(await context.hub.request(OWNER, TENDER_RADAR_SERVICE, PLATFORM_WRITES[0].request))
      .toMatchObject({ ok: true, status: 200 });
    expect(context.calls.filter((call) => call.method !== 'GET')).toHaveLength(1);
    expect(context.events.some((event) => event.action === 'connector.action.denied')).toBe(false);
    expect(context.events.some((event) => event.action === 'connector.action.completed')).toBe(true);
  });

  it('no longer consults the local catalogue for these writes even when the store is corrupt', async () => {
    const context = await platformReady();
    // 目录文件坏掉：写操作不该碰到它（否则会说「团队商机列表读不出来」）。
    expect(await context.agentData.write('tender-radar', 'personal/store.json', '{broken', { principalId: 'user-1', sessionId: 'user-1' })).toEqual({ ok: true });
    expect(await context.hub.request(OWNER, TENDER_RADAR_SERVICE, PLATFORM_WRITES[0].request)).toMatchObject({ ok: true, status: 200 });
    expect(context.events.some((event) => event.action === 'connector.target.unknown_denied')).toBe(false);
  });

  it.each(['valid', 'corrupt', 'missing'] as const)(
    'reads a platform team tender and analysis without the local store (%s) and never reads personal/store.json',
    async (storeState) => {
      const context = fixture({
        roles: ['sales'], enforceConfigRole: false,
        platformTeam: [PLATFORM_TEAM], platformAnalysis: [PLATFORM_ANALYSIS], target: PLATFORM_TARGET,
      });
      await ready(context, { store: storeState });
      context.setAnalysis(PLATFORM_ANALYSIS_RECORD);
      const readSpy = vi.spyOn(context.agentData, 'read');

      // Negative assertion: restoring the local catalogue gate makes this call fail with
      // TARGET_UNKNOWN / "target is not in the known team catalogue" before any request.
      const tender = await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'tender.get', { targetTenderId: PLATFORM_TEAM }, OWNER);
      expect(tender).toMatchObject({ ok: true, data: { id: PLATFORM_TEAM, title: 'Platform team tender' } });
      expect(JSON.stringify(tender)).not.toContain('known team catalogue');
      expect(context.calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual([
        'GET /v1/me', `GET /v1/tenders/${PLATFORM_TEAM}`, `GET /v1/tenders/${PLATFORM_TEAM}`,
      ]);

      context.calls.length = 0;
      const analysis = await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'analysis.get', { targetTenderId: PLATFORM_TEAM }, OWNER);
      expect(analysis).toMatchObject({ ok: true, data: { analysisId: PLATFORM_ANALYSIS, tenderId: PLATFORM_TEAM, version: 2 } });
      expect(context.calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual([
        'GET /v1/me', `GET /v1/tenders/${PLATFORM_TEAM}`,
        `GET /v1/analyses/${PLATFORM_ANALYSIS}`, `GET /v1/tenders/${PLATFORM_TEAM}`,
      ]);

      // The read path must not touch the local private store at all.
      expect(readSpy.mock.calls.filter(([, path]) => path === 'personal/store.json')).toHaveLength(0);
      expect(context.events.some((event) => event.action === 'connector.target.unknown_denied')).toBe(false);
      expect(context.events.filter((event) => event.action === 'connector.target.allowed'
        && String(event.payloadSummary).includes(`targetTenderId=${PLATFORM_TEAM}`))).toHaveLength(2);
    },
  );

  it('denies a server record whose privacy is not team after an HTTP 200, with zero data reads', async () => {
    const context = await platformReady({
      target: { id: PLATFORM_TEAM, privacy: 'private', analysisSummary: PLATFORM_TARGET.analysisSummary },
    });
    for (const toolName of ['tender.get', 'analysis.get']) {
      expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, toolName, { targetTenderId: PLATFORM_TEAM }, OWNER))
        .toMatchObject({ ok: false, error: { code: 'TARGET_DENIED' } });
    }
    expect(context.calls.some((call) => call.url.includes('/v1/analyses/'))).toBe(false);
    expect(context.events.some((event) => event.action === 'connector.target.denied' && event.decision === 'denied')).toBe(true);
  });

  it('keeps the server/transport error and fixed message when verification returns 4xx (never TARGET_DENIED)', async () => {
    const context = await platformReady({
      tenderReadResponse: (tenderId) => tenderId === PLATFORM_TEAM ? new Response('not found', { status: 404 }) : undefined,
    });
    for (const toolName of ['tender.get', 'analysis.get']) {
      const result = await context.hub.invokeTool(TENDER_RADAR_SERVICE, toolName, { targetTenderId: PLATFORM_TEAM }, OWNER);
      expect(result).toMatchObject({ ok: false, error: { message: 'target tender could not be verified' } });
      const code = (result as { error?: { code?: string } }).error?.code;
      expect(code).toBe('ROUTE_NOT_FOUND');
      expect(code).not.toBe('TARGET_DENIED');
      expect(JSON.stringify(result)).not.toContain('known team catalogue');
    }
    expect(context.calls.some((call) => call.url.includes('/v1/analyses/'))).toBe(false);
    expect(context.events.some((event) => event.action === 'connector.target.denied')).toBe(false);
  });

  it('reads by id from a list snapshot with selected:null and returns detail + analysis facts', async () => {
    const context = await platformReady({
      target: {
        ...PLATFORM_TARGET,
        buyer: 'Platform buyer',
        description: 'Full tender body facts',
        deadline: '2026-12-31',
      },
    });
    context.setAnalysis({ ...PLATFORM_ANALYSIS_RECORD, status: 'succeeded', summary: 'Team review verdict' });
    const rendererSnapshot = buildViewSnapshot({
      filters: DEFAULT_FILTERS,
      visible: [{
        id: PLATFORM_TEAM, title: 'Platform team tender', kind: 'announcement', buyer: 'Platform buyer',
        region: '上海市', category: '直饮水', publishedAt: '', updatedAt: '', version: 1,
        sources: [], summary: '', hasDetail: true, privacy: 'team',
      }],
      selected: null,
      counts: { visible: 1, total: 1, strong: 0, dueWithin7d: 0, following: 0 },
      privacy: { privateModelAllowed: false, personalContextAllowed: false },
      contextMode: 'list',
      ui: { view: 'list', offline: false, mode: 'live', chatOpen: true },
    });
    const snapshot = sanitizeViewSnapshot(rendererSnapshot, { privateModelAllowed: false, personalContextAllowed: false });
    expect(snapshot?.selected).toBeNull();
    const id = snapshot?.visible[0]?.id;
    expect(id).toBe(PLATFORM_TEAM);

    const detail = await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'tender.get', { targetTenderId: id }, OWNER);
    expect(detail).toMatchObject({
      ok: true, data: { id: PLATFORM_TEAM, title: 'Platform team tender', description: 'Full tender body facts' },
    });
    const analysis = await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'analysis.get', { targetTenderId: id }, OWNER);
    expect(analysis).toMatchObject({ ok: true, data: { analysisId: PLATFORM_ANALYSIS, tenderId: PLATFORM_TEAM, summary: 'Team review verdict' } });
    expect(JSON.stringify(detail)).toContain('Full tender body facts');
    expect(JSON.stringify(analysis)).toContain('Team review verdict');
  });

  it('keeps the server-side team+id check on the exempted path', async () => {
    const privateTarget = fixture({
      roles: ['sales'], enforceConfigRole: false, platformTeam: [PLATFORM_TEAM],
      target: { id: PLATFORM_TEAM, privacy: 'private' },
    });
    await ready(privateTarget);
    expect(await privateTarget.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: `/v1/tenders/${PLATFORM_TEAM}/analyses`, action: 'analysis.create', json: { type: 'team' },
    })).toMatchObject({ ok: false, error: { code: 'TARGET_DENIED' } });
    expect(privateTarget.calls.some((call) => call.method === 'POST')).toBe(false);
    expect(privateTarget.events.some((event) => event.action === 'connector.target.denied' && event.decision === 'denied')).toBe(true);
  });

  it('hands the off-catalogue tender to the single import command and makes no platform calls itself', async () => {
    const context = await platformReady();
    // PR-2：交接入口就是按钮路径的**同一个**命令，hub 只负责转发 + 翻译结果。
    const importer = vi.fn(async () => ({
      ok: true as const, projectId: 'bid-1', sessionId: 'bid-session', workspacePath: '/tmp/w', importedMaterials: 1, reused: false,
    }));
    context.hub.setBidImporter(importer);
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'bid.create_project', { targetTenderId: PLATFORM_TEAM }, OWNER))
      .toMatchObject({ ok: true, data: { sessionId: 'bid-session', projectId: 'bid-1', importedMaterials: 1 } });
    expect(importer).toHaveBeenCalledWith({
      owner: OWNER, serviceId: TENDER_RADAR_SERVICE, agentId: 'bid-writing',
      action: 'bid.create_project', targetTenderId: PLATFORM_TEAM, source: 'tool',
    });
    // 判定只做一次（在命令内部）：这里**不**再跑 teamTarget，也就没有第二次 `/v1/me`
    // 与第二次 `GET /v1/tenders/:id`（今天那条链是 3 + 3）。
    expect(context.calls).toEqual([]);
    // 两条 context.* 审计也由命令写：hub 不写第二条（否则失败时会变成两条）。
    expect(context.events.some((event) => event.action === 'connector.context.opened'
      || event.action === 'connector.context.blocked')).toBe(false);
  });

  it('loads attachments from the already verified target without a second target check', async () => {
    const verifiedTarget = { id: 'T-1', privacy: 'team', title: 'Team tender', attachments: [{ id: 'A-1', name: 'tender.pdf', contentType: 'application/pdf' }] };
    const context = fixture({ target: verifiedTarget });
    await ready(context);
    expect(await context.hub.loadImportAttachments({
      owner: OWNER, serviceId: TENDER_RADAR_SERVICE, targetTenderId: 'T-1',
      target: verifiedTarget,
      action: 'bid.create_project',
    })).toMatchObject({ ok: true, files: [{ name: 'tender.pdf', contentType: 'application/pdf' }] });
    // 只取附件：没有 `/v1/me`、没有 `GET /v1/tenders/:id`、没有 `:context-files` 复查。
    expect(context.calls.map((call) => `${call.method} ${new URL(call.url).pathname}`))
      .toEqual(['GET /v1/tenders/T-1/attachments/A-1']);
  });

  it('never opens bid-writing for a target the command rejects (no second verdict in the hub)', async () => {
    const context = await platformReady({ target: { id: PLATFORM_TEAM, privacy: 'private' } });
    const importer = vi.fn(async () => ({
      ok: false as const, code: 'TARGET_DENIED' as const, message: '这条商机不在你的团队可见范围内。', retryable: false,
    }));
    context.hub.setBidImporter(importer);
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'bid.create_project', { targetTenderId: PLATFORM_TEAM }, OWNER))
      .toMatchObject({ ok: false, error: { code: 'TARGET_DENIED' } });
    // hub 自己一个请求都没发：拒绝是命令里那一次 `GET /v1/tenders/:id` 得出的。
    expect(context.calls).toEqual([]);
    expect(importer).toHaveBeenCalledTimes(1);
    // 失败时只有命令写的那一条 `context.blocked`：hub 这里不许再补一条。
    expect(context.events.some((event) => event.action === 'connector.context.blocked')).toBe(false);
  });

  /**
   * 助手那条路：同一个写操作，工具名直接进名单（不是另造一份 renderer action 名）。
   * 工具路径的目标复核在执行器之前 —— 一遭 `GET /v1/tenders/:id`，不过确认框（确认由审批层负责）。
   */
  const ASSISTANT_WRITES = [
    {
      tool: 'tender.generate_analysis',
      args: { analysisType: 'team' },
      // 复核一遭 → 直接提交生成；分析 id 由服务端给，没有 analysis→tender 绑定可验。
      sequence: ['GET /v1/me', `GET /v1/tenders/${PLATFORM_TEAM}`, `POST /v1/tenders/${PLATFORM_TEAM}/analyses`],
    },
    {
      tool: 'tender.feedback',
      args: { verdict: 'worthwhile' },
      // 复核一遭 → verifyAnalysis（analysis→tender 对应 + 版本）→ 回读最新目标 → 才写。
      sequence: [
        'GET /v1/me', `GET /v1/tenders/${PLATFORM_TEAM}`,
        `GET /v1/analyses/${PLATFORM_ANALYSIS}`, `GET /v1/tenders/${PLATFORM_TEAM}`,
        `POST /v1/analyses/${PLATFORM_ANALYSIS}/feedback`,
      ],
    },
  ];

  it.each(ASSISTANT_WRITES)('$tool 在平台团队商机上通过，服务端复核与 target.allowed 都在', async ({ tool, args, sequence }) => {
    const context = await platformReady();
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, tool, { targetTenderId: PLATFORM_TEAM, ...args }, OWNER))
      .toMatchObject({ ok: true });
    expect(context.calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual(sequence);
    expect(context.events.some((event) => event.action === 'connector.target.allowed'
      && String(event.payloadSummary).includes(`action=${tool}`)
      && String(event.payloadSummary).includes(`targetTenderId=${PLATFORM_TEAM}`))).toBe(true);
    expect(context.events.some((event) => event.action === 'connector.tool.completed'
      && String(event.payloadSummary).includes(`action=${tool}`))).toBe(true);
  });

  it.each(ASSISTANT_WRITES)('$tool 在服务端说 private 时拒绝，且没有写请求', async ({ tool, args }) => {
    // 本机私有商机（不在目录、服务端说不是 team）在助手这条路上同样是拒绝，不是「未同步」。
    const context = await platformReady({ target: { id: PLATFORM_TEAM, privacy: 'private', analysisSummary: PLATFORM_TARGET.analysisSummary } });
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, tool, { targetTenderId: PLATFORM_TEAM, ...args }, OWNER))
      .toMatchObject({ ok: false, error: { code: 'TARGET_DENIED' } });
    expect(context.calls.every((call) => call.method === 'GET')).toBe(true);
    expect(context.events.some((event) => event.action === 'connector.target.denied' && event.decision === 'denied')).toBe(true);
    expect(context.events.some((event) => event.action === 'connector.tool.completed')).toBe(false);
  });

  it.each(ASSISTANT_WRITES)('$tool 的冻结提议复核也走服务端，不看目录', async ({ tool }) => {
    const context = await platformReady();
    expect(await context.hub.validateProposalTarget(OWNER, TENDER_RADAR_SERVICE, tool, { targetTenderId: PLATFORM_TEAM }))
      .toEqual({ ok: true });
    expect(context.calls.map((call) => `${call.method} ${new URL(call.url).pathname}`))
      .toEqual(['GET /v1/me', `GET /v1/tenders/${PLATFORM_TEAM}`]);
    expect(context.events.some((event) => event.action === 'connector.target.allowed'
      && String(event.payloadSummary).includes(`action=approval:${tool}`))).toBe(true);
  });

  it('tender.feedback 仍过 verifyAnalysis：详评和商机对不上就不写', async () => {
    const context = await platformReady();
    // 详评挂在另一条商机上（或在服务端已不属于 team）→ analysis→tender 对应不成立。
    context.setAnalysis({ analysisId: PLATFORM_ANALYSIS, tenderId: 'T-other-tender', type: 'team', visibility: 'team', version: 2, status: 'succeeded' });
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'tender.feedback', { targetTenderId: PLATFORM_TEAM, verdict: 'worthwhile' }, OWNER))
      .toMatchObject({ ok: false, error: { code: 'ANALYSIS_DENIED' } });
    expect(context.calls.some((call) => call.method === 'POST')).toBe(false);
    expect(context.events.some((event) => event.action === 'connector.analysis.denied' && event.decision === 'denied')).toBe(true);
  });

  it('tender.generate_analysis 在服务端说 private 时连生成请求都不发', async () => {
    const context = await platformReady({ target: { id: PLATFORM_TEAM, privacy: 'private' } });
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'tender.generate_analysis', { targetTenderId: PLATFORM_TEAM, analysisType: 'team' }, OWNER))
      .toMatchObject({ ok: false, error: { code: 'TARGET_DENIED' } });
    expect(context.calls.map((call) => `${call.method} ${new URL(call.url).pathname}`))
      .toEqual(['GET /v1/me', `GET /v1/tenders/${PLATFORM_TEAM}`]);
  });

  it('applies the same exemption to the frozen-proposal re-check as to a direct tool call', async () => {
    const context = await platformReady();
    const payload = { targetTenderId: PLATFORM_TEAM };
    expect(await context.hub.validateProposalTarget(OWNER, TENDER_RADAR_SERVICE, 'tender.claim', payload)).toEqual({ ok: true });
    expect(context.events.some((event) => event.action === 'connector.target.allowed'
      && String(event.payloadSummary).includes('approval:tender.claim'))).toBe(true);
    // 直接调用同一条工具也走服务端复核（否则同一动作在两种权限模式下结果不一致）。
    context.calls.length = 0;
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'tender.claim', payload, OWNER)).toMatchObject({ ok: true });
    expect(context.calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual([
      'GET /v1/me', `GET /v1/tenders/${PLATFORM_TEAM}`, `POST /v1/tenders/${PLATFORM_TEAM}/claim`,
    ]);
    // approval 复核仍然服务端说了算：同一提议、目标变 private → 拒绝。
    context.setTarget({ id: PLATFORM_TEAM, privacy: 'private' });
    expect(await context.hub.validateProposalTarget(OWNER, TENDER_RADAR_SERVICE, 'tender.claim', payload))
      .toMatchObject({ ok: false, error: { code: 'TARGET_DENIED' } });
  });

});

describe('P-TR2 controlled team attachment handoff', () => {
  it('reads only attachments from the already verified team target (no re-check)', async () => {
    const verifiedTarget = {
      id: 'T-1', privacy: 'team', title: 'Team tender',
      attachments: [{ id: 'A-1', name: '../招标 需求.pdf', contentType: 'application/pdf', parseStatus: 'parsed' }],
    };
    const context = fixture({ target: verifiedTarget });
    await ready(context);
    const result = await context.hub.loadImportAttachments({
      owner: OWNER, serviceId: TENDER_RADAR_SERVICE, targetTenderId: 'T-1', target: verifiedTarget, action: 'bid.create_project',
    });
    expect(result).toMatchObject({ ok: true, files: [{ name: '招标 需求.pdf', contentType: 'application/pdf' }] });
    if (result.ok) expect(new Uint8Array(result.files[0].bytes)).toEqual(new Uint8Array([7, 8, 9]));
    // 一次附件 GET，**没有**第二次 `GET /v1/tenders/T-1`、没有 `/v1/me`。
    expect(context.calls.map((call) => `${call.method} ${new URL(call.url).pathname}`))
      .toEqual(['GET /v1/tenders/T-1/attachments/A-1']);
  });

  it('downloads the attachments for the command (bytes are the command input, not a chat prompt)', async () => {
    const context = fixture({ target: {
      id: 'T-1', privacy: 'team', title: 'Team tender',
      attachments: [{ id: 'A-1', name: 'tender.pdf', contentType: 'application/pdf', parseStatus: 'parsed' }],
    } });
    await ready(context);
    const importer = vi.fn(async () => ({
      ok: true as const, projectId: 'bid-1', sessionId: 'bid-session', workspacePath: '/tmp/w', importedMaterials: 1, reused: false,
    }));
    context.hub.setBidImporter(importer);
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'bid.create_project', { targetTenderId: 'T-1' }, OWNER))
      .toMatchObject({ ok: true, data: { sessionId: 'bid-session', note: expect.stringContaining('项目已建好') } });
    // 工具路径没有自己的建会话/取附件实现：它只调一次命令，也不发平台请求。
    expect(importer).toHaveBeenCalledTimes(1);
    expect(context.calls).toEqual([]);
  });

  it('zero attachments contract: attachments: [] and missing attachments both return ok:true files:[]', async () => {
    // 否定式回归：若把零附件当失败，这条必红（item 81 / plan §6-C6）。
    const emptyContext = fixture({ target: { id: 'T-1', privacy: 'team', title: 'Team tender', attachments: [] } });
    await ready(emptyContext);
    await expect(emptyContext.hub.loadImportAttachments({
      owner: OWNER, serviceId: TENDER_RADAR_SERVICE, targetTenderId: 'T-1',
      target: { id: 'T-1', privacy: 'team', title: 'Team tender', attachments: [] }, action: 'bid.create_project',
    })).resolves.toEqual({ ok: true, files: [] });
    expect(emptyContext.calls).toEqual([]);

    const missingContext = fixture({ target: { id: 'T-1', privacy: 'team', title: 'Team tender' } });
    await ready(missingContext);
    await expect(missingContext.hub.loadImportAttachments({
      owner: OWNER, serviceId: TENDER_RADAR_SERVICE, targetTenderId: 'T-1',
      target: { id: 'T-1', privacy: 'team', title: 'Team tender' }, action: 'bid.create_project',
    })).resolves.toEqual({ ok: true, files: [] });
    expect(missingContext.calls).toEqual([]);
  });

  it('downloads attachments as raw bytes even when the response content-type is application/json or text/*', async () => {
    const raw = '{"tender":"正文"}';
    const target = {
      id: 'T-1', privacy: 'team', title: 'Team tender',
      attachments: [{ id: 'A-1', name: 'note.json', contentType: 'application/json', parseStatus: 'parsed' }],
    };
    const context = fixture({
      target,
      attachmentResponse: () => new Response(raw, { headers: { 'content-type': 'application/json', 'x-request-id': 'srv-attach-json' } }),
    });
    await ready(context);
    const result = await context.hub.loadImportAttachments({
      owner: OWNER, serviceId: TENDER_RADAR_SERVICE, targetTenderId: 'T-1', target, action: 'bid.create_project',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.files[0]?.bytes).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(result.files[0]!.bytes)).toBe(raw);
    // The request must ask for raw bytes explicitly (not decode JSON/text by content-type).
    expect(context.calls.map((call) => `${call.method} ${new URL(call.url).pathname}`))
      .toEqual(['GET /v1/tenders/T-1/attachments/A-1']);
    expect(context.attachmentRequests[0]).toMatchObject({ method: 'GET', responseType: 'bytes' });
  });

  it('reports a non-byte attachment response as ATTACHMENT_UNREADABLE with the real requestId and a non-sensitive log', async () => {
    const contextFiles = tenderRadarContextFiles();
    const logs: Array<{ msg: string; ctx?: Record<string, unknown> }> = [];
    const requests: unknown[] = [];
    const result = await contextFiles({
      owner: OWNER, targetTenderId: 'T-1',
      target: { id: 'T-1', privacy: 'team', attachments: [{ id: 'A-1', name: 'a.pdf', contentType: 'application/pdf' }] },
      request: async (request) => {
        requests.push(request);
        return { ok: true, status: 200, headers: { 'content-type': 'application/json' }, data: { decoded: true }, requestId: 'req-unread-1' };
      },
      log: (_level, msg, ctx) => { logs.push({ msg, ...(ctx ? { ctx } : {}) }); },
    });
    expect(result).toMatchObject({ ok: false, error: { code: 'ATTACHMENT_UNREADABLE', requestId: 'req-unread-1' } });
    expect(requests[0]).toMatchObject({ responseType: 'bytes' });
    expect(logs.some((entry) => entry.ctx?.reason === 'attachment_unreadable'
      && entry.ctx?.attachmentId === 'A-1' && entry.ctx?.status === 200
      && entry.ctx?.contentType === 'application/json')).toBe(true);
  });

  it('reports invalid attachment metadata as ATTACHMENT_METADATA_INVALID with no requestId and no attachment GET', async () => {
    const target = {
      id: 'T-1', privacy: 'team', title: 'Team tender',
      attachments: [{ id: 'A-1', name: '...', contentType: 'application/pdf' }],
    };
    const context = fixture({ target });
    await ready(context);
    const result = await context.hub.loadImportAttachments({
      owner: OWNER, serviceId: TENDER_RADAR_SERVICE, targetTenderId: 'T-1', target, action: 'bid.create_project',
    });
    expect(result).toMatchObject({ ok: false, error: { code: 'ATTACHMENT_METADATA_INVALID' } });
    expect(result.ok ? undefined : result.error.requestId).toBeUndefined();
    expect(context.calls).toEqual([]);
    expect(context.logs.some((entry) => entry.ctx?.reason === 'attachment_metadata_invalid')).toBe(true);
  });

  it('reports cumulative >16 MB as ATTACHMENT_TOO_LARGE with the attachment GET requestId and byte diagnostics', async () => {
    const nineMb = 9 * 1024 * 1024;
    const target = {
      id: 'T-1', privacy: 'team', title: 'Team tender',
      attachments: [
        { id: 'A-1', name: 'one.bin', contentType: 'application/octet-stream', parseStatus: 'parsed' },
        { id: 'A-2', name: 'two.bin', contentType: 'application/octet-stream', parseStatus: 'parsed' },
      ],
    };
    const context = fixture({
      target,
      attachmentResponse: (id) => new Response(new Uint8Array(nineMb), {
        headers: { 'content-type': 'application/octet-stream', 'x-request-id': `srv-attach-${id}` },
      }),
    });
    await ready(context);
    const result = await context.hub.loadImportAttachments({
      owner: OWNER, serviceId: TENDER_RADAR_SERVICE, targetTenderId: 'T-1', target, action: 'bid.create_project',
    });
    expect(result).toMatchObject({ ok: false, error: { code: 'ATTACHMENT_TOO_LARGE', requestId: 'srv-attach-A-2' } });
    expect(context.calls.map((call) => `${call.method} ${new URL(call.url).pathname}`))
      .toEqual(['GET /v1/tenders/T-1/attachments/A-1', 'GET /v1/tenders/T-1/attachments/A-2']);
    expect(context.logs.some((entry) => entry.ctx?.reason === 'attachments_too_large'
      && entry.ctx?.attachmentId === 'A-2' && entry.ctx?.byteLength === nineMb)).toBe(true);
  });

  it('reports a failed attachment download as ATTACHMENT_DOWNLOAD_FAILED and keeps the server requestId', async () => {
    const failingTarget = {
      id: 'T-1', privacy: 'team', title: 'Team tender',
      attachments: [{ id: 'A-404', name: 'tender.pdf', contentType: 'application/pdf', parseStatus: 'parsed' }],
    };
    const context = fixture({
      target: failingTarget,
      attachmentResponse: () => new Response('{"error":"missing"}', {
        status: 404,
        headers: { 'content-type': 'application/json', 'x-request-id': 'srv-attach-404' },
      }),
    });
    await ready(context);
    expect(await context.hub.loadImportAttachments({
      owner: OWNER, serviceId: TENDER_RADAR_SERVICE, targetTenderId: 'T-1', target: failingTarget, action: 'bid.create_project',
    })).toMatchObject({ ok: false, error: { code: 'ATTACHMENT_DOWNLOAD_FAILED', requestId: 'srv-attach-404' } });
    expect(context.logs.some((entry) => entry.ctx?.reason === 'attachment_download_failed'
      && entry.ctx?.attachmentId === 'A-404' && entry.ctx?.status === 404)).toBe(true);
  });

  it('propagates platform requestId from target 403 and /v1/me 401 into resolveImportTarget errors', async () => {
    const targetDenied = fixture({
      tenderReadResponse: () => new Response('{"error":"forbidden"}', {
        status: 403, headers: { 'content-type': 'application/json', 'x-request-id': 'srv-target-403' },
      }),
    });
    await ready(targetDenied);
    expect(await targetDenied.hub.resolveImportTarget(OWNER, TENDER_RADAR_SERVICE, 'T-1', 'bid.create_project'))
      .toMatchObject({ ok: false, error: { requestId: 'srv-target-403' } });

    let failMe = false;
    const roleDenied = fixture({
      meResponse: () => failMe
        ? new Response('{"error":"unauthorized"}', {
          status: 401, headers: { 'content-type': 'application/json', 'x-request-id': 'srv-me-401' },
        })
        : undefined,
    });
    await ready(roleDenied);
    failMe = true;
    expect(await roleDenied.hub.resolveImportTarget(OWNER, TENDER_RADAR_SERVICE, 'T-1', 'bid.create_project'))
      .toMatchObject({ ok: false, error: { requestId: 'srv-me-401' } });
  });

  it('fails closed without downloading when the target is private or forged', async () => {
    const privateContext = fixture({ target: { id: 'T-1', privacy: 'private' } });
    await ready(privateContext);
    // 这一次复核就是命令内部那一次：private 必须落 TARGET_DENIED（不许并进 TARGET_UNKNOWN）。
    expect(await privateContext.hub.resolveImportTarget(OWNER, TENDER_RADAR_SERVICE, 'T-1', 'bid.create_project'))
      .toMatchObject({ ok: false, error: { code: 'TARGET_DENIED' } });
    expect(privateContext.calls.some((call) => call.url.includes('/attachments/'))).toBe(false);

    const forgedContext = fixture({ target: { id: 'T-OTHER', privacy: 'team' } });
    await ready(forgedContext);
    expect(await forgedContext.hub.resolveImportTarget(OWNER, TENDER_RADAR_SERVICE, 'T-1', 'bid.create_project'))
      .toMatchObject({ ok: false, error: { code: 'TARGET_DENIED' } });
    expect(forgedContext.calls.some((call) => call.url.includes('/attachments/'))).toBe(false);
  });
});

describe('P-TR5 external tool target fencing', () => {
  it.each([
    {}, { targetTenderId: undefined }, { targetTenderId: null }, { targetTenderId: '../T-1' },
    { targetTenderId: 'T-1/other' }, { targetTenderId: 'C:T-1' }, { targetTenderId: 'x'.repeat(201) },
  ])('fails closed for missing or forged target %j before any network request', async (args) => {
    const context = fixture();
    await ready(context);
    const result = await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'tender.status', { ...args, status: 'following' }, OWNER);
    expect(result).toMatchObject({ ok: false });
    expect(context.calls).toEqual([]);
  });

  it.each([
    { roles: [] }, { roles: ['viewer'] }, { roles: 'sales' }, { userId: 1 }, { tenantId: null },
  ])('fails closed when /v1/me has no legitimate role or identity: %j', async (options) => {
    const context = fixture({ ...options, enforceConfigRole: false });
    await ready(context);
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'tender.status', { targetTenderId: 'T-1', status: 'following' }, OWNER)).toMatchObject({ ok: false, error: { code: 'ROLE_DENIED' } });
    expect(context.calls.some((call) => call.method === 'POST')).toBe(false);
    expect(context.calls.some((call) => call.url.endsWith('/v1/tenders/T-1'))).toBe(false);
  });

  it.each([
    null, { id: 'forged', privacy: 'team' }, { id: 'T-1', privacy: 'private' },
    { id: 'T-1' }, 'T-1',
  ])('fails closed for mismatched or non-team target response %j', async (target) => {
    const context = fixture({ target });
    await ready(context);
    const result = await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'tender.status', { targetTenderId: 'T-1', status: 'following' }, OWNER);
    expect(result).toMatchObject({ ok: false, error: { code: 'TARGET_DENIED' } });
    expect(context.calls.some((call) => call.method === 'POST')).toBe(false);
    expect(context.events.some((event) => event.action === 'connector.target.denied' && event.decision === 'denied')).toBe(true);
  });

  it('revalidates the frozen target at approval and again immediately before execution', async () => {
    const context = fixture();
    await ready(context);
    const payload = { targetTenderId: 'T-1', status: 'following' };
    expect(await context.hub.validateProposalTarget(OWNER, TENDER_RADAR_SERVICE, 'tender.status', payload)).toEqual({ ok: true });
    expect(context.events.some((event) => event.action === 'connector.target.allowed' && String(event.payloadSummary).includes('approval:tender.status'))).toBe(true);
    context.calls.length = 0;
    context.setTarget({ id: 'T-1', privacy: 'private' });
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'tender.status', payload, OWNER)).toMatchObject({ ok: false, error: { code: 'TARGET_DENIED' } });
    expect(context.calls.some((call) => call.method === 'POST')).toBe(false);
    expect(context.events.some((event) => event.action === 'connector.target.allowed' && String(event.payloadSummary).includes('tender.status'))).toBe(true);
  });

  it('sends safe-looking unknown ids to the server and rejects forged/non-safe ids before identity or target requests', async () => {
    const context = fixture();
    await ready(context);
    const shaped = 'private-note-content';
    const result = await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'tender.get', { targetTenderId: shaped }, OWNER);
    // There is no local catalogue gate anymore: a valid-shaped id reaches the server and gets its verdict.
    expect(result).toMatchObject({ ok: false, error: { message: 'target tender could not be verified' } });
    expect((result as { error?: { code?: string } }).error?.code).not.toBe('TARGET_UNKNOWN');
    expect((result as { error?: { code?: string } }).error?.code).not.toBe('TARGET_DENIED');
    expect(context.calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual([
      'GET /v1/me', `GET /v1/tenders/${shaped}`,
    ]);
    expect(context.events.some((event) => event.action === 'connector.target.unknown_denied')).toBe(false);
    // safeTargetId still rejects free-text/forged ids before any network request.
    context.calls.length = 0;
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'tender.get', { targetTenderId: '私有批注：王主任 13800138000' }, OWNER))
      .toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
    expect(context.calls).toEqual([]);
    expect(context.events.some((event) => event.action === 'connector.target.unknown_denied')).toBe(false);
  });

  it('rejects unknown tools and declarations without executors', async () => {
    const context = fixture();
    await ready(context);
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'unknown.tool', { targetTenderId: 'T-1' }, OWNER)).toMatchObject({ ok: false, error: { code: 'UNKNOWN_TOOL' } });
    expect(await context.hub.invokeTool('unknown-service', 'tender.get', {}, OWNER)).toMatchObject({ ok: false });
    expect(context.calls).toEqual([]);
  });
});

describe('P-TR5 team read tools', () => {
  it.each(['tender.search', 'news.list', 'sources.health'])('%s validates identity and role without requiring a target', async (toolName) => {
    const context = fixture();
    await ready(context);
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, toolName, {}, OWNER)).toMatchObject({ ok: true });
    expect(context.calls.map((call) => new URL(call.url).pathname)).toEqual(['/v1/me', toolName === 'tender.search' ? '/v1/tenders' : toolName === 'news.list' ? '/v1/news' : '/v1/sources/health']);
  });

  it.each(['tender.search', 'news.list', 'sources.health'])('%s makes no data request when the role is denied', async (toolName) => {
    const context = fixture({ roles: ['viewer'], enforceConfigRole: false });
    await ready(context);
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, toolName, {}, OWNER)).toMatchObject({ ok: false, error: { code: 'ROLE_DENIED' } });
    expect(context.calls.map((call) => new URL(call.url).pathname)).toEqual(['/v1/me']);
  });

  it('forces team scope and forwards only validated search filters', async () => {
    const context = fixture();
    await ready(context);
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'tender.search', {
      q: '净水', category: '直饮水', region: '上海市', status: 'following', minScore: 80,
      hasDetail: true, cursor: 'next', limit: 20,
    }, OWNER)).toMatchObject({ ok: true });
    const url = new URL(context.calls[1].url);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      scope: 'team', q: '净水', category: '直饮水', region: '上海市', status: 'following',
      minScore: '80', hasDetail: 'true', cursor: 'next', limit: '20',
    });
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'tender.search', { scope: 'mine', targetTenderId: 'T-1' }, OWNER))
      .toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
    expect(context.calls).toHaveLength(2);
  });

  it('reads only the current analysis bound to the revalidated team target', async () => {
    const context = fixture();
    await ready(context);
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'analysis.get', { targetTenderId: 'T-1' }, OWNER))
      .toMatchObject({ ok: true, data: { analysisId: 'A-1', tenderId: 'T-1', version: 2 } });
    expect(context.calls.map((call) => new URL(call.url).pathname)).toEqual(['/v1/me', '/v1/tenders/T-1', '/v1/analyses/A-1', '/v1/tenders/T-1']);
  });

  it('rejects an analysis when the team target changes while the analysis is being read', async () => {
    const context = fixture({ onAnalysis: (setTarget) => setTarget({
      id: 'T-1', privacy: 'private', analysisSummary: { analysisId: 'A-1', type: 'team', version: 2 },
    }) });
    await ready(context);
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'analysis.get', { targetTenderId: 'T-1' }, OWNER))
      .toMatchObject({ ok: false, error: { code: 'ANALYSIS_DENIED' } });
    expect(context.calls.map((call) => new URL(call.url).pathname)).toEqual(['/v1/me', '/v1/tenders/T-1', '/v1/analyses/A-1', '/v1/tenders/T-1']);
    expect(context.events.some((event) => event.action === 'connector.analysis.denied' && event.decision === 'denied')).toBe(true);
  });

  it('blocks free-text filters and cursors while either private context switch is enabled', async () => {
    const context = fixture();
    await ready(context);
    expect(await context.agentData.write('tender-radar', 'personal/store.json', JSON.stringify({
      manual: [], shared: [SHARED_TEAM_RECORD], overlays: {}, isolatedSessions: [],
      privacy: { privateModelAllowed: true, personalContextAllowed: false },
    }), { principalId: 'user-1', sessionId: 'user-1' })).toEqual({ ok: true });
    for (const filter of [{ q: '私有补充内容' }, { category: '私有补充内容' }, { region: '私有补充内容' }, { cursor: '私有补充内容' }]) {
      context.calls.length = 0;
      expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'tender.search', filter, OWNER))
        .toMatchObject({ ok: false, error: { code: 'PRIVACY_DENIED' } });
      expect(context.calls.map((call) => new URL(call.url).pathname)).toEqual(['/v1/me']);
    }
    context.calls.length = 0;
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'tender.search', { status: 'following', minScore: 80, limit: 20 }, OWNER))
      .toMatchObject({ ok: true });
    const url = new URL(context.calls.at(-1)!.url);
    expect(Object.fromEntries(url.searchParams)).toEqual({ scope: 'team', status: 'following', minScore: '80', limit: '20' });
  });

  it('does not request an analysis when the current target has none', async () => {
    const context = fixture({ target: { id: 'T-1', privacy: 'team' } });
    await ready(context);
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'analysis.get', { targetTenderId: 'T-1' }, OWNER))
      .toMatchObject({ ok: false, error: { code: 'ANALYSIS_UNAVAILABLE' } });
    expect(context.calls.some((call) => call.url.includes('/v1/analyses/'))).toBe(false);
  });

  it.each([
    { analysisId: 'A-other', tenderId: 'T-1', type: 'team', visibility: 'team', version: 2 },
    { analysisId: 'A-1', tenderId: 'T-other', type: 'team', visibility: 'team', version: 2 },
    { analysisId: 'A-1', tenderId: 'T-1', type: 'quick', visibility: 'team', version: 2 },
    { analysisId: 'A-1', tenderId: 'T-1', type: 'team', visibility: 'private', version: 2 },
    { analysisId: 'A-1', tenderId: 'T-1', type: 'team', visibility: 'team', version: 1 },
  ])('rejects an analysis not matching the current shared target %j', async (analysis) => {
    const context = fixture();
    await ready(context);
    context.setAnalysis(analysis);
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'analysis.get', { targetTenderId: 'T-1' }, OWNER))
      .toMatchObject({ ok: false, error: { code: 'ANALYSIS_DENIED' } });
    expect(context.events.some((event) => event.action === 'connector.analysis.denied' && event.decision === 'denied')).toBe(true);
  });

  it('never reads an analysis for a private target', async () => {
    const context = fixture({ target: { id: 'T-1', privacy: 'private', analysisSummary: { analysisId: 'A-1', type: 'team', version: 2 } } });
    await ready(context);
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'analysis.get', { targetTenderId: 'T-1' }, OWNER))
      .toMatchObject({ ok: false, error: { code: 'TARGET_DENIED' } });
    expect(context.calls.some((call) => call.url.includes('/v1/analyses/'))).toBe(false);
  });
});

describe('P-TR5 analysis cancellation', () => {
  it.each(['queued', 'running'])('cancels a %s analysis even before the tender summary changes', async (status) => {
    const context = fixture();
    await ready(context);
    context.setAnalysis({ analysisId: 'A-1', tenderId: 'T-1', type: 'team', visibility: 'team', version: 2, status });
    expect(await context.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/analyses/A-1/cancel', action: 'analysis.cancel', idempotencyKey: 'cancel-A-1',
    })).toMatchObject({ ok: true, status: 200, data: { analysisId: 'A-1', tenderId: 'T-1', status: 'cancelled' } });
    expect(context.calls.filter((call) => call.method === 'POST').map((call) => new URL(call.url).pathname)).toEqual(['/v1/analyses/A-1/cancel']);
    expect(context.calls.filter((call) => call.method === 'POST')[0].headers.get('idempotency-key')).toBeTruthy();
  });

  it.each([
    { analysisId: 'A-2', tenderId: 'T-1', type: 'team', visibility: 'team', version: 2, status: 'running' },
    { analysisId: 'A-1', tenderId: 'T-other', type: 'team', visibility: 'team', version: 2, status: 'running' },
    { analysisId: 'A-1', tenderId: 'T-1', type: 'quick', visibility: 'team', version: 2, status: 'running' },
    { analysisId: 'A-1', tenderId: 'T-1', type: 'team', visibility: 'private', version: 2, status: 'running' },
    { analysisId: 'A-1', tenderId: 'T-1', type: 'team', visibility: 'team', tenantId: 'tenant-other', status: 'running' },
  ])('rejects cancellation for an unbound or cross-tenant analysis %j', async (analysis) => {
    const context = fixture();
    await ready(context);
    context.setAnalysis(analysis);
    expect(await context.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/analyses/A-1/cancel', action: 'analysis.cancel',
    })).toMatchObject({ ok: false, error: { code: 'ANALYSIS_DENIED' } });
    expect(context.calls.some((call) => call.method === 'POST')).toBe(false);
  });

  it('revalidates the team target before cancellation', async () => {
    // 分析写路径：verifyAnalysis 读一次商机，两次目标复核各读一次；第二次复核必须看到 private。
    const context = fixture({ onTenderRead: (count, setTarget) => {
      if (count === 2) setTarget({ id: 'T-1', privacy: 'private' });
    } });
    await ready(context);
    context.setAnalysis({ analysisId: 'A-1', tenderId: 'T-1', type: 'team', visibility: 'team', version: 2, status: 'running' });
    expect(await context.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/analyses/A-1/cancel', action: 'analysis.cancel',
    })).toMatchObject({ ok: false });
    expect(context.calls.some((call) => call.method === 'POST')).toBe(false);
  });

  it.each(['succeeded', 'failed', 'cancelled'])('reads the terminal status after a server 409 for an already %s analysis', async (status) => {
    const context = fixture({ cancelConflict: true });
    await ready(context);
    context.setAnalysis({ analysisId: 'A-1', tenderId: 'T-1', type: 'team', visibility: 'team', version: 2, status });
    expect(await context.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/analyses/A-1/cancel', action: 'analysis.cancel',
    })).toMatchObject({ ok: true, status: 200, data: { analysisId: 'A-1', tenderId: 'T-1', status } });
    expect(context.calls.filter((call) => call.method === 'POST').map((call) => new URL(call.url).pathname)).toEqual(['/v1/analyses/A-1/cancel']);
    expect(context.calls.at(-1)?.url.endsWith('/v1/analyses/A-1/status')).toBe(true);
  });
});

describe('P-TR5 tool dispatch and idempotency', () => {
  it('dispatches tender.get only after identity, role and exact target checks', async () => {
    const context = fixture();
    await ready(context);
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'tender.get', { targetTenderId: 'T-1' }, OWNER)).toMatchObject({ ok: true });
    expect(context.calls.map((call) => new URL(call.url).pathname)).toEqual(['/v1/me', '/v1/tenders/T-1', '/v1/tenders/T-1']);
    expect(context.calls.every((call) => call.method === 'GET')).toBe(true);
  });

  it('uses distinct idempotency keys for separate shared writes and forced regenerations', async () => {
    const context = fixture();
    await ready(context);
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'tender.status', { targetTenderId: 'T-1', status: 'following' }, OWNER)).toMatchObject({ ok: true });
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'tender.status', { targetTenderId: 'T-1', status: 'won' }, OWNER)).toMatchObject({ ok: true });
    const generate = { targetTenderId: 'T-1', analysisType: 'team', force: true };
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'tender.generate_analysis', generate, OWNER)).toMatchObject({ ok: true });
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'tender.generate_analysis', generate, OWNER)).toMatchObject({ ok: true });
    const writes = context.calls.filter((call) => call.method === 'POST');
    expect(writes).toHaveLength(4);
    const keys = writes.map((call) => call.headers.get('idempotency-key'));
    expect(keys.every((key) => key && key.length > 20)).toBe(true);
    expect(new Set(keys).size).toBe(4);
    expect(writes[2].body).toEqual({ type: 'team', force: true, reason: 'regenerate' });
    expect(writes[3].body).toEqual({ type: 'team', force: true, reason: 'regenerate' });
  });

  it('rejects model-supplied free text on shared write tools before any request', async () => {
    const context = fixture();
    await ready(context);
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'tender.status', { targetTenderId: 'T-1', status: 'following', note: '私人批注' }, OWNER))
      .toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'tender.feedback', { targetTenderId: 'T-1', verdict: 'worthwhile', reason: '私人批注' }, OWNER))
      .toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
    expect(context.calls).toEqual([]);
  });

  it('does not send target data when role or target validation fails', async () => {
    const context = fixture({ roles: [], enforceConfigRole: false });
    await ready(context);
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'tender.generate_analysis', { targetTenderId: 'T-1', analysisType: 'team' }, OWNER)).toMatchObject({ ok: false });
    expect(context.calls.some((call) => call.method === 'POST')).toBe(false);
  });

  it('claims and submits feedback only for the revalidated current team analysis', async () => {
    const context = fixture();
    await ready(context);
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'tender.claim', { targetTenderId: 'T-1' }, OWNER))
      .toMatchObject({ ok: true, data: { userId: 'user-1' } });
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'tender.feedback', { targetTenderId: 'T-1', verdict: 'worthwhile' }, OWNER))
      .toMatchObject({ ok: true, data: { analysisId: 'A-1', verdict: 'worthwhile' } });
    expect(context.calls.filter((call) => call.method === 'POST').map((call) => new URL(call.url).pathname))
      .toEqual(['/v1/tenders/T-1/claim', '/v1/analyses/A-1/feedback']);
    expect(context.calls.filter((call) => call.method === 'POST').every((call) => Boolean(call.headers.get('idempotency-key')))).toBe(true);
    expect(context.calls.filter((call) => call.method === 'POST')[1].body).toEqual({ verdict: 'worthwhile', reason: '值得' });
    context.calls.length = 0;
    context.setTarget({ id: 'T-1', privacy: 'private', analysisSummary: { analysisId: 'A-1', type: 'team', version: 2 } });
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'tender.feedback', { targetTenderId: 'T-1', verdict: 'worthwhile' }, OWNER))
      .toMatchObject({ ok: false, error: { code: 'TARGET_DENIED' } });
    expect(context.calls.some((call) => call.method === 'POST')).toBe(false);
  });

  it('does not submit feedback when the current analysis binding changes', async () => {
    const context = fixture();
    await ready(context);
    context.setAnalysis({ analysisId: 'A-1', tenderId: 'T-1', type: 'team', visibility: 'private', version: 2 });
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'tender.feedback', { targetTenderId: 'T-1', verdict: 'worthwhile' }, OWNER))
      .toMatchObject({ ok: false, error: { code: 'ANALYSIS_DENIED' } });
    expect(context.calls.some((call) => call.method === 'POST')).toBe(false);
  });

  it('does not submit feedback when the team target changes during analysis verification', async () => {
    const context = fixture({ onAnalysis: (setTarget) => setTarget({
      id: 'T-1', privacy: 'private', analysisSummary: { analysisId: 'A-1', type: 'team', version: 2 },
    }) });
    await ready(context);
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'tender.feedback', { targetTenderId: 'T-1', verdict: 'worthwhile' }, OWNER))
      .toMatchObject({ ok: false, error: { code: 'ANALYSIS_DENIED' } });
    expect(context.calls.some((call) => call.method === 'POST')).toBe(false);
    expect(context.calls.filter((call) => call.method === 'GET' && new URL(call.url).pathname === '/v1/tenders/T-1')).toHaveLength(2);
  });

  it('bid.create_project fails closed when the import command is not wired', async () => {
    const context = fixture();
    await ready(context);
    const result = await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'bid.create_project', { targetTenderId: 'T-1' }, OWNER);
    expect(result).toMatchObject({ ok: false, error: { code: 'CONTEXT_OPEN_UNAVAILABLE' } });
    expect(context.calls).toEqual([]);
    // 命令根本没跑：这一条是唯一的一条（没有命令内的第二条）。
    expect(context.events.filter((event) => event.action === 'connector.context.blocked')).toHaveLength(1);
  });

  it('bid.create_project delegates to the one command and reports the built project', async () => {
    const context = fixture();
    await ready(context);
    const importer = vi.fn(async () => ({
      ok: true as const, projectId: 'bid-9', sessionId: 'bid-session', workspacePath: '/tmp/w', importedMaterials: 0, reused: false,
    }));
    context.hub.setBidImporter(importer);
    const result = await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'bid.create_project', { targetTenderId: 'T-1' }, OWNER);
    expect(result).toMatchObject({ ok: true, data: { sessionId: 'bid-session', projectId: 'bid-9', importedMaterials: 0 } });
    expect(importer).toHaveBeenCalledWith({
      owner: OWNER, serviceId: TENDER_RADAR_SERVICE, agentId: 'bid-writing',
      action: 'bid.create_project', targetTenderId: 'T-1', source: 'tool',
    });
    // 命令内部才发平台请求（复核 + 附件）；hub 这里一个都不发。
    expect(context.calls).toEqual([]);
    // `context.opened` 由命令写（按钮/工具只写一条）：hub 不许再补。
    expect(context.events.filter((event) => String(event.action).startsWith('connector.context.'))).toHaveLength(0);
  });

  it('bid.create_project fails closed for a forged target before calling the command', async () => {
    const context = fixture({ target: { id: 'T-1', privacy: 'private' } });
    await ready(context);
    const importer = vi.fn(async () => ({ ok: true as const, projectId: 'x', sessionId: 'y', workspacePath: '/z', importedMaterials: 0, reused: false }));
    context.hub.setBidImporter(importer);
    for (const targetTenderId of ['../T-1', 'T-1/other', 'C:T-1', '']) {
      expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'bid.create_project', { targetTenderId }, OWNER))
        .toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
    }
    expect(importer).not.toHaveBeenCalled();
    expect(context.calls).toEqual([]);
  });

  it('registers all executable declarations in the platform executor', async () => {
    const context = fixture();
    const registered = new Map<string, unknown>();
    const runtime = {
      dataDir: context.base,
      audit: { append: async (event: Record<string, unknown>) => ({ ...event, id: 'audit', ts: 1 }) },
      executor: { register: (name: string, handler: unknown) => registered.set(name, handler) },
      agents: new Map([[TENDER_RADAR_SERVICE, {}]]),
    };
    const hub = assembleExternalServices(runtime as never, {
      isEncryptionAvailable: () => true,
      encryptString: (value: string) => Buffer.from(value),
      decryptString: (value: Buffer) => value.toString('utf8'),
    });
    expect(hub.serviceForTool('tender.get')?.id).toBe(TENDER_RADAR_SERVICE);
    expect([...registered.keys()]).toEqual(TENDER_RADAR_TOOL_DECLARATIONS.map((tool) => tool.name));
    expect(hub.executableTools(TENDER_RADAR_SERVICE)).toHaveLength(TENDER_RADAR_TOOL_DECLARATIONS.length);
  });

  it('fails closed for isolated or damaged privacy markers before any prompt dispatch', async () => {
    const context = fixture();
    const audit = { append: vi.fn(async (event: Record<string, unknown>) => ({ ...event, id: 'audit', ts: 1 })) };
    const sessions = new AgentDataSessionRegistry();
    sessions.register('session-1', 'user-1');
    sessions.register('session-2', 'user-1');
    sessions.register('session-3', 'user-1');
    const agentData = new AgentDataService({
      dataDir: context.base, audit: audit as never,
      safeStorage: { isEncryptionAvailable: () => true, encryptString: (value) => Buffer.from(value), decryptString: (value) => value.toString('utf8') },
    });
    const runtime = {
      dataDir: context.base, audit, executor: { register: vi.fn() }, agentData, agentDataSessions: sessions,
      chatSessions: { get: (id: string) => ({ profileId: id === 'general-session' ? 'general' : TENDER_RADAR_SERVICE }) },
      agents: new Map([[TENDER_RADAR_SERVICE, {}]]),
    };
    assembleExternalServices(runtime as never, {
      isEncryptionAvailable: () => true,
      encryptString: (value: string) => Buffer.from(value),
      decryptString: (value: Buffer) => value.toString('utf8'),
    });
    const hooks = runtime as unknown as {
      sessionCreated: NonNullable<import('../electron/main/runtime.js').Runtime['sessionCreated']>;
      sessionPromptGuard: NonNullable<import('../electron/main/runtime.js').Runtime['sessionPromptGuard']>;
      sessionIsolation: NonNullable<import('../electron/main/runtime.js').Runtime['sessionIsolation']>;
    };
    expect(await hooks.sessionCreated('session-1', TENDER_RADAR_SERVICE)).toEqual({ ok: true });
    expect(await hooks.sessionCreated('session-2', TENDER_RADAR_SERVICE)).toEqual({ ok: true });
    expect(await hooks.sessionCreated('session-3', TENDER_RADAR_SERVICE)).toEqual({ ok: true });
    expect(await hooks.sessionPromptGuard('session-1', TENDER_RADAR_SERVICE)).toEqual({ ok: true });
    expect(await hooks.sessionIsolation('session-1')).toEqual({ ok: true });
    expect(await hooks.sessionPromptGuard('session-1', TENDER_RADAR_SERVICE)).toMatchObject({ ok: false, error: { code: 'SESSION_ISOLATED' } });
    expect(await hooks.sessionPromptGuard('session-2', TENDER_RADAR_SERVICE)).toMatchObject({ ok: false, error: { code: 'SESSION_ISOLATED' } });
    expect(await hooks.sessionPromptGuard('session-3', TENDER_RADAR_SERVICE)).toMatchObject({ ok: false, error: { code: 'SESSION_ISOLATED' } });
    expect(audit.append).toHaveBeenCalledWith(expect.objectContaining({ action: 'session.prompt_denied', decision: 'denied' }));
    sessions.register('session-6', 'user-1');
    expect(await hooks.sessionCreated('session-6', TENDER_RADAR_SERVICE)).toEqual({ ok: true });
    await agentData.write(TENDER_RADAR_SERVICE, 'privacy/sessions/session-6.json', '{broken', sessions.principalForSession('session-6')!);
    expect(await hooks.sessionPromptGuard('session-6', TENDER_RADAR_SERVICE)).toMatchObject({ ok: false, error: { code: 'SESSION_ISOLATION_UNAVAILABLE' } });
    sessions.register('session-4', 'user-1');
    expect(await hooks.sessionCreated('session-4', TENDER_RADAR_SERVICE)).toEqual({ ok: true });
    expect(await hooks.sessionPromptGuard('session-4', TENDER_RADAR_SERVICE)).toEqual({ ok: true });
    sessions.register('session-5', 'user-1');
    expect(await hooks.sessionCreated('session-5', TENDER_RADAR_SERVICE)).toEqual({ ok: true });
    vi.spyOn(agentData, 'write').mockRejectedValueOnce(new Error('disk unavailable'));
    expect(await hooks.sessionIsolation('session-5')).toMatchObject({ ok: false, error: { code: 'SESSION_ISOLATION_UNAVAILABLE' } });
    expect(await hooks.sessionPromptGuard('session-5', TENDER_RADAR_SERVICE)).toMatchObject({ ok: false, error: { code: 'SESSION_ISOLATED' } });
    expect(await hooks.sessionPromptGuard('general-session', 'general')).toEqual({ ok: true });
    expect(await hooks.sessionIsolation('general-session')).toEqual({ ok: true });
  });
});

describe('P0b unified executor real external hub integration', () => {
  it('bid.create_project contextHandoff skips outer target validation, runs real hub importer once and post-write guard keeps success', async () => {
    const platformTeam = 'T-p0b-handoff';
    const context = fixture({
      roles: ['sales'], enforceConfigRole: false, platformTeam: [platformTeam],
      platformAnalysis: [], target: { id: platformTeam, privacy: 'team', title: 'Platform team tender' },
    });
    await ready(context);
    const importer = vi.fn(async () => ({
      ok: true as const, projectId: 'bid-p0b', sessionId: 'bid-session', workspacePath: '/tmp/w', importedMaterials: 1, reused: false,
    }));
    context.hub.setBidImporter(importer);
    const { createConnectorActionExecutor } = await import('../electron/main/security/connector-action-executor.js');
    let guardCalls = 0;
    const validateProposalTarget = vi.fn(async () => ({ ok: true as const }));
    const events: any[] = [];
    const audit = {
      containsValue: () => false,
      engineAction: vi.fn(async (e: any) => { events.push(e.type); }),
      businessProvenance: vi.fn(async () => {}),
      engineProvenance: vi.fn(async (e: any) => { events.push(e.type); }),
    };
    const gateway = { issue: vi.fn(() => ({ id: 'lease-1', fingerprint: 'fp' })), execute: vi.fn(async (_a: any, _l: any, _g: any, fn: any) => fn()) };
    const executor = createConnectorActionExecutor({
      broker: {} as any, gate: {} as any, audit, isCurrentAdmission: () => true,
      pathProbe: { inspect: async (p: string) => ({ displayPath: p, canonicalPath: p, identity: p, nearestExistingAncestor: p, isDirectory: false, isReparsePoint: false, exists: false }) } as any,
      buildOldFileSummaryLines: async () => [], authorizeTarget: async (t: string) => ({ kind: 'path', value: t, scope: 'workspace' }),
      dataDir: 'C:/data', capabilityGateway: gateway as any, resolveExportPath: async () => undefined,
      external: {
        sessionPromptGuard: async () => { guardCalls += 1; return guardCalls === 1 ? { ok: true } : { ok: false, error: { code: 'SESSION_ISOLATED', message: 'changed' } }; },
        validateProposalTarget,
        invokeTool: async (action: any) => context.hub.invokeTool('tender-radar', 'bid.create_project', action.payload as Record<string, unknown>, OWNER),
      },
      document: {} as any, knowledge: {} as any,
    });
    const grant = { taskId: 'task-p0b', sessionId: 'user-1', agentId: 'tender-radar', profileId: 'tender-radar', actorId: 'user-1', workspaceRoot: 'C:/ws', expiresAt: Date.now() + 60_000 } as any;
    const action = { id: 'a-p0b', subjectId: 'user-1', taskId: 'task-p0b', sessionId: 's-p0b', agentId: 'tender-radar', profileId: 'tender-radar', toolName: 'bid.create_project', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector-target', value: `connector-target:${platformTeam}`, scope: 'external' }], payload: { targetTenderId: platformTeam }, payloadHash: 'h', risk: 'write', reason: '创建投标项目', externalEffect: 'connector' } as any;
    const out = await executor.executeConnectorAction(action, grant, { approvedHighRisk: false, actionId: 'a-p0b', approvedPayloadHash: 'h' }, audit, { assertOwner: () => {} });
    expect(out).toMatchObject({ result: { projectId: 'bid-p0b', sessionId: 'bid-session' } });
    expect(validateProposalTarget).not.toHaveBeenCalled();
    expect(importer).toHaveBeenCalledTimes(1);
    expect(importer).toHaveBeenCalledWith(expect.objectContaining({ action: 'bid.create_project', targetTenderId: platformTeam }));
    expect(events).toContain('connector.guard-post-failed');
    expect(events).not.toContain('action.failed');
    expect(gateway.issue).toHaveBeenCalledTimes(1);
    expect(gateway.execute).toHaveBeenCalledTimes(1);
  });

  it('external read through unified executor uses real hub target validation and reports failures as tool.read.failed', async () => {
    const platformTeam = 'T-p0b-read';
    const context = fixture({
      roles: ['sales'], enforceConfigRole: false, platformTeam: [platformTeam],
      target: { id: platformTeam, privacy: 'private', title: 'Private target' },
    });
    await ready(context);
    const { createConnectorActionExecutor } = await import('../electron/main/security/connector-action-executor.js');
    const audit = { containsValue: () => false, engineAction: vi.fn(async () => {}), businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async () => {}) };
    const executor = createConnectorActionExecutor({
      broker: {} as any, gate: {} as any, audit, isCurrentAdmission: () => true,
      pathProbe: {} as any, buildOldFileSummaryLines: async () => [], authorizeTarget: async () => ({ kind: 'path', value: 'C:/ws', scope: 'workspace' }),
      dataDir: 'C:/data', capabilityGateway: {} as any, resolveExportPath: async () => undefined,
      external: { sessionPromptGuard: async () => ({ ok: true }), invokeTool: async (action: any) => context.hub.invokeTool('tender-radar', 'tender.get', action.payload as Record<string, unknown>, OWNER) },
      document: {} as any, knowledge: {} as any,
    });
    const grant = { taskId: 'task-p0b', sessionId: 'user-1', agentId: 'tender-radar', profileId: 'tender-radar', actorId: 'user-1', workspaceRoot: 'C:/ws', expiresAt: Date.now() + 60_000 } as any;
    const action = { id: 'a-read', subjectId: 'user-1', taskId: 'task-p0b', sessionId: 's-p0b', agentId: 'tender-radar', profileId: 'tender-radar', toolName: 'tender.get', capability: 'connector.invoke', approvalClass: 'auto', resources: [{ kind: 'connector-target', value: `connector-target:${platformTeam}`, scope: 'external' }], payload: { targetTenderId: platformTeam }, payloadHash: 'h', risk: 'read', reason: '读', externalEffect: 'connector' } as any;
    const out = await executor.executeConnectorRead(action, grant, { approvedHighRisk: false, actionId: 'a-read', approvedPayloadHash: 'h' }, audit, { assertOwner: () => {} });
    expect(out).toMatchObject({ failure: { decision: 'failed', ruleId: 'action.execution-failed' } });
    expect(audit.engineAction).toHaveBeenCalledWith(expect.objectContaining({ type: 'action.failed' }));
    expect(audit.engineProvenance).toHaveBeenCalledWith(expect.objectContaining({ type: 'tool.read.failed' }));
  });
});
