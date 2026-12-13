// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TENDER_RADAR_SERVICE, TENDER_RADAR_TOOL_DECLARATIONS } from '@sparkii/connectors';
import type { AuditStore } from '@sparkii/approval';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExternalServiceHub } from '../electron/main/external-service.js';
import { assembleExternalServices } from '../electron/main/external-service-registry.js';
import { tenderRadarContextFiles, tenderRadarRemoteExecutor, tenderRadarRendererAction, tenderRadarTargetCatalog, TENDER_RADAR_TARGET_CATALOG_EXEMPT_ACTIONS } from '../electron/main/external-service-registration.js';
import { AgentDataService, AgentDataSessionRegistry } from '../electron/main/agent-data-service.js';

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
  enforceConfigRole?: boolean; approved?: boolean;
  analysisStatus?: string; cancelConflict?: boolean; onConfirmTarget?: (setTarget: (value: unknown) => void) => void;
  onConfirm?: (setAnalysis: (value: unknown) => void) => void;
  onAnalysis?: (setTarget: (value: unknown) => void) => void;
  onAttachment?: (setTarget: (value: unknown) => void) => void;
  /** Team tenders the platform list returned; they are never written into the local shared catalogue. */
  platformTeam?: string[];
  /** Team analyses the platform holds for those tenders; each one carries a `tenderId` binding. */
  platformAnalysis?: string[];
} = {}) {
  const base = mkdtempSync(join(tmpdir(), 'sparkii-tender-tools-'));
  bases.push(base);
  const calls: Array<{ url: string; method: string; headers: Headers; body: unknown }> = [];
  let target = Object.prototype.hasOwnProperty.call(options, 'target') ? options.target : {
    id: 'T-1', privacy: 'team', title: 'Team tender',
    analysisSummary: { analysisId: 'A-1', type: 'team', version: 2, status: 'succeeded' },
  };
  let analysis: unknown = { analysisId: 'A-1', tenderId: 'T-1', type: 'team', visibility: 'team', version: 2, status: 'succeeded' };
  const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const rawBody = init?.body;
    const body = typeof rawBody === 'string' ? JSON.parse(rawBody) : rawBody;
    calls.push({ url: url.toString(), method, headers: new Headers(init?.headers), body });
    if (url.pathname === '/v1/me') return json({
      userId: options.userId === undefined ? 'user-1' : options.userId,
      tenantId: options.tenantId === undefined ? 'tenant-1' : options.tenantId,
      roles: options.roles === undefined ? ['admin'] : options.roles,
    });
    if (url.pathname === '/v1/tenders/T-1' && method === 'GET') return json(target);
    const platformTarget = /^\/v1\/tenders\/([^/]+)$/.exec(url.pathname);
    if (platformTarget && method === 'GET' && (options.platformTeam ?? []).includes(platformTarget[1])) {
      const record = target as { id?: unknown } | null;
      return json(record && record.id === platformTarget[1] ? record : { id: platformTarget[1], privacy: 'team', title: 'Platform team tender' });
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
    if (url.pathname === '/v1/tenders/T-1/attachments/A-1' && method === 'GET') {
      options.onAttachment?.((value) => { target = value; });
      return new Response(new Uint8Array([7, 8, 9]), { headers: { 'content-type': 'application/octet-stream' } });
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
      return json(analysis);
    }
    if (url.pathname === '/v1/news' && method === 'GET') return json([{ id: 'N-1', title: 'Team news' }]);
    if (url.pathname === '/v1/sources/health' && method === 'GET') return json([{ id: 'S-1', status: 'healthy' }]);
    if (url.pathname === '/v1/uploads' && method === 'POST') return json({ uploadId: 'U-1', fileId: 'F-1' });
    return json({ error: 'not found' }, 404);
  }) as unknown as typeof fetch;
  const events: Array<Record<string, unknown>> = [];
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
  const hub = new ExternalServiceHub({
    dataDir: base,
    audit,
    safeStorage,
    fetchImpl,
    confirmAction: async () => {
      options.onConfirm?.((value) => { analysis = value; });
      options.onConfirmTarget?.((value) => { target = value; });
      return options.approved !== false;
    },
  });
  hub.register({
    id: TENDER_RADAR_SERVICE, defaultMode: 'live', credentialRequired: true,
    tools: [...TENDER_RADAR_TOOL_DECLARATIONS], targetArgument: 'targetTenderId',
    remoteExecutor: tenderRadarRemoteExecutor({ audit, agentData, agentDataSessions, subject: { userId: 'user-1' } } as never),
    rendererAction: tenderRadarRendererAction(),
    targetCatalog: tenderRadarTargetCatalog({ audit, agentData, agentDataSessions, subject: { userId: 'user-1' } } as never),
    targetCatalogExemptActions: TENDER_RADAR_TARGET_CATALOG_EXEMPT_ACTIONS,
    contextFiles: tenderRadarContextFiles(),
    configRole: options.enforceConfigRole === false ? undefined : 'admin',
    mockTransport: async () => ({ status: 200, headers: {}, data: {} }),
  });
  return { base, hub, calls, events, fetchImpl, agentData, agentDataSessions, setTarget: (value: unknown) => { target = value; }, setAnalysis: (value: unknown) => { analysis = value; } };
}

async function ready(context: ReturnType<typeof fixture>) {
  expect(await context.hub.saveConfig(OWNER, TENDER_RADAR_SERVICE, {
    mode: 'live', baseUrl: 'https://radar.example', token: 'tool-secret',
  })).toMatchObject({ ok: true });
  expect(await context.agentData.write('tender-radar', 'personal/store.json', JSON.stringify({
    manual: [], shared: [SHARED_TEAM_RECORD], overlays: {}, isolatedSessions: [],
    privacy: { privateModelAllowed: false, personalContextAllowed: false }, privacyRevision: 0, privacyState: 'active',
  }), { principalId: 'user-1', sessionId: 'user-1' })).toEqual({ ok: true });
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

  it('revalidates the analysis and target binding after confirmation', async () => {
    const context = fixture({ onConfirm: (setAnalysis) => setAnalysis({
      analysisId: 'A-2', tenderId: 'T-1', type: 'team', visibility: 'team', version: 3, status: 'succeeded',
    }) });
    await ready(context);
    expect(await context.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/analyses/A-1/feedback', action: 'analysis.feedback',
      json: { verdict: 'worthwhile', reason: '值得' },
    })).toMatchObject({ ok: false, error: { code: 'ANALYSIS_DENIED' } });
    expect(context.calls.some((call) => call.method === 'POST')).toBe(false);
    expect(context.calls.filter((call) => call.method === 'GET' && new URL(call.url).pathname === '/v1/analyses/A-1')).toHaveLength(2);
  });

  it('rejects private targets and unapproved typed writes before the write request', async () => {
    const context = fixture({ target: { id: 'T-1', privacy: 'private' } });
    await ready(context);
    expect(await context.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T-1/status', action: 'tender.status', json: { status: 'following' },
    })).toMatchObject({ ok: false, error: { code: 'TARGET_DENIED' } });
    expect(context.calls.some((call) => call.method === 'POST')).toBe(false);

    const unapproved = fixture({ approved: false });
    await ready(unapproved);
    expect(await unapproved.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T-1/status', action: 'tender.status', json: { status: 'following' },
    })).toMatchObject({ ok: false, error: { code: 'APPROVAL_DENIED' } });
    expect(unapproved.calls.some((call) => call.method === 'POST')).toBe(false);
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

  it.each(PLATFORM_WRITES)('$action 在确认之后目标变成 private 时给出 TARGET_DENIED，且没有写请求', async ({ action, request }) => {
    const context = await platformReady({ onConfirmTarget: (setTarget) => setTarget({ id: PLATFORM_TEAM, privacy: 'private' }) });
    expect(await context.hub.request(OWNER, TENDER_RADAR_SERVICE, request))
      .toMatchObject({ ok: false, error: { code: 'TARGET_DENIED' } });
    expect(context.calls.every((call) => call.method === 'GET')).toBe(true);
    expect(context.events.some((event) => event.action === 'connector.target.denied'
      && String(event.payloadSummary).includes(`action=renderer-execute:${action}`))).toBe(true);
  });

  it.each(PLATFORM_WRITES)('$action 在用户取消确认框时不写，也不动用服务端', async ({ request }) => {
    const context = await platformReady({ approved: false });
    expect(await context.hub.request(OWNER, TENDER_RADAR_SERVICE, request))
      .toMatchObject({ ok: false, error: { code: 'APPROVAL_DENIED' } });
    expect(context.calls.every((call) => call.method === 'GET')).toBe(true);
    // 取消发生在确认框处：确认后的那次目标复核根本不该发生。
    expect(context.events.some((event) => event.action === 'connector.target.allowed'
      && String(event.payloadSummary).includes('action=renderer-execute:'))).toBe(false);
  });

  it('no longer consults the local catalogue for these writes, and still fails closed for reads', async () => {
    const context = await platformReady();
    // 目录文件坏掉：豁免的写操作不该碰到它（否则会说「团队商机列表读不出来」）。
    expect(await context.agentData.write('tender-radar', 'personal/store.json', '{broken', { principalId: 'user-1', sessionId: 'user-1' })).toEqual({ ok: true });
    expect(await context.hub.request(OWNER, TENDER_RADAR_SERVICE, PLATFORM_WRITES[0].request)).toMatchObject({ ok: true, status: 200 });
    expect(context.events.some((event) => event.action === 'connector.target.unknown_denied')).toBe(false);
    // 不在名单里的读工具仍然先过目录，并且诚实地报「目录读不出来 / 不在目录里」。
    context.calls.length = 0;
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'tender.get', { targetTenderId: 'T-not-listed' }, OWNER))
      .toMatchObject({ ok: false, error: { code: 'TARGET_CATALOG_UNAVAILABLE' } });
    expect(context.calls).toEqual([]);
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

  it('hands the same off-catalogue tender to bid-writing only after both handoff checks pass', async () => {
    const context = await platformReady();
    const open = vi.fn(async () => ({ ok: true as const, data: { sessionId: 'bid-session' } }));
    context.hub.setContextOpener(open);
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'bid.create_project', { targetTenderId: PLATFORM_TEAM }, OWNER))
      .toEqual({ ok: true, data: { sessionId: 'bid-session' } });
    // 三遭服务端复核：交接前一遭、contextFiles 自己一遭、`:context-files` 复查一遭。
    expect(context.calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual([
      'GET /v1/me', `GET /v1/tenders/${PLATFORM_TEAM}`,
      'GET /v1/me', `GET /v1/tenders/${PLATFORM_TEAM}`,
      'GET /v1/me', `GET /v1/tenders/${PLATFORM_TEAM}`,
    ]);
    const allowed = context.events
      .filter((event) => event.action === 'connector.target.allowed')
      .map((event) => String(event.payloadSummary));
    // 关键：`:context-files` 那一步也放行（只归一化 action 名，复核本身没少）。
    expect(allowed).toEqual([
      expect.stringContaining('action=bid.create_project '),
      expect.stringContaining('action=bid.create_project '),
      expect.stringContaining('action=bid.create_project:context-files'),
    ]);
    expect(open).toHaveBeenCalledWith(OWNER, expect.objectContaining({
      agentId: 'bid-writing', action: 'bid.create_project',
      context: expect.objectContaining({ promptContext: expect.objectContaining({ targetTenderId: PLATFORM_TEAM }) }),
    }));
    expect(context.events.some((event) => event.action === 'connector.context.opened')).toBe(true);
  });

  it('lets the open-agent handoff chain through for the same tender, :context-files step included', async () => {
    const context = await platformReady();
    // 渲染层预检与 `openAgentWithContext` 走的是这两步：同一个 action 先 validateTarget，再 contextFiles。
    expect(await context.hub.validateTarget(OWNER, TENDER_RADAR_SERVICE, PLATFORM_TEAM, 'bid.create_project')).toEqual({ ok: true });
    expect(await context.hub.contextFiles(OWNER, TENDER_RADAR_SERVICE, PLATFORM_TEAM, 'bid.create_project'))
      .toMatchObject({ ok: true, files: [] });
    expect(context.events.some((event) => event.action === 'connector.target.allowed'
      && String(event.payloadSummary).includes('action=bid.create_project:context-files'))).toBe(true);
  });

  it('never opens bid-writing for an off-catalogue target the server calls private', async () => {
    const context = await platformReady({ target: { id: PLATFORM_TEAM, privacy: 'private' } });
    const open = vi.fn(async () => ({ ok: true as const }));
    context.hub.setContextOpener(open);
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'bid.create_project', { targetTenderId: PLATFORM_TEAM }, OWNER))
      .toMatchObject({ ok: false, error: { code: 'TARGET_DENIED' } });
    expect(open).not.toHaveBeenCalled();
    expect(context.events.some((event) => event.action === 'connector.context.blocked' && event.decision === 'denied')).toBe(false);
  });

  it('keeps the catalogue pre-filter for the read tools the owner did not open', async () => {
    const context = await platformReady();
    // 读工具不写任何东西，也不在名单里：口径不变，先问目录，一个请求都不发。
    for (const toolName of ['tender.get', 'analysis.get']) {
      expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, toolName, { targetTenderId: PLATFORM_TEAM }, OWNER))
        .toMatchObject({ ok: false, error: { code: 'TARGET_UNKNOWN' } });
    }
    expect(context.calls).toEqual([]);
    expect(context.events.filter((event) => event.action === 'connector.target.unknown_denied')).toHaveLength(2);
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

  it('does not read the local catalogue for an exempted write on another service, which keeps its own list', async () => {
    const context = await platformReady();
    context.hub.register({
      id: 'team-tenders-other', defaultMode: 'mock', credentialRequired: false,
      tools: [...TENDER_RADAR_TOOL_DECLARATIONS], targetArgument: 'targetTenderId',
      targetCatalog: async () => ({ ok: true, ids: [] }),
      remoteExecutor: async () => ({ ok: true, data: { written: true } }),
      mockTransport: async () => ({ status: 200, headers: {}, data: {} }),
    });
    // 同一个 action 名、另一个服务：它没声明豁免名单，目录预判（以及 TARGET_UNKNOWN）原样保留。
    expect(await context.hub.invokeTool('team-tenders-other', 'tender.claim', { targetTenderId: PLATFORM_TEAM }, OWNER))
      .toMatchObject({ ok: false, error: { code: 'TARGET_UNKNOWN' } });
    expect(context.calls).toEqual([]);
  });
});

describe('P-TR2 controlled team attachment handoff', () => {
  it('reads only attachments from the verified team target and rechecks the target afterwards', async () => {
    const context = fixture({ target: {
      id: 'T-1', privacy: 'team', title: 'Team tender',
      attachments: [{ id: 'A-1', name: '../招标 需求.pdf', contentType: 'application/pdf', parseStatus: 'parsed' }],
    } });
    await ready(context);
    const result = await context.hub.contextFiles(OWNER, TENDER_RADAR_SERVICE, 'T-1', 'button');
    expect(result).toMatchObject({ ok: true, files: [{ name: '______.pdf', contentType: 'application/pdf' }] });
    if (result.ok) expect(new Uint8Array(result.files[0].bytes)).toEqual(new Uint8Array([7, 8, 9]));
    expect(context.calls.filter((call) => new URL(call.url).pathname === '/v1/tenders/T-1')).toHaveLength(2);
    expect(context.calls.filter((call) => new URL(call.url).pathname === '/v1/tenders/T-1/attachments/A-1')).toHaveLength(1);
  });

  it('passes verified team bytes into the generic opener for the chat tool path', async () => {
    const context = fixture({ target: {
      id: 'T-1', privacy: 'team', title: 'Team tender',
      attachments: [{ id: 'A-1', name: 'tender.pdf', contentType: 'application/pdf', parseStatus: 'parsed' }],
    } });
    await ready(context);
    const open = vi.fn(async () => ({ ok: true as const, data: { sessionId: 'bid-session' } }));
    context.hub.setContextOpener(open);
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'bid.create_project', { targetTenderId: 'T-1' }, OWNER))
      .toMatchObject({ ok: true, data: { sessionId: 'bid-session' } });
    expect(open).toHaveBeenCalledWith(OWNER, expect.objectContaining({
      agentId: 'bid-writing', action: 'bid.create_project',
      context: expect.objectContaining({ promptContext: expect.objectContaining({ targetTenderId: 'T-1', sourceTool: 'bid.create_project' }) }),
      files: [expect.objectContaining({ name: 'tender.pdf', bytes: new Uint8Array([7, 8, 9]) })],
    }));
  });

  it('rejects attachments when the team target content changes during download', async () => {
    const context = fixture({
      target: { id: 'T-1', privacy: 'team', title: 'Before', attachments: [{ id: 'A-1', name: 'tender.pdf', contentType: 'application/pdf', parseStatus: 'parsed' }] },
      onAttachment: (setTarget) => setTarget({ id: 'T-1', privacy: 'team', title: 'After', attachments: [{ id: 'A-1', name: 'tender.pdf', contentType: 'application/pdf', parseStatus: 'parsed' }] }),
    });
    await ready(context);
    expect(await context.hub.contextFiles(OWNER, TENDER_RADAR_SERVICE, 'T-1', 'button'))
      .toMatchObject({ ok: false, error: { code: 'TARGET_CHANGED' } });
    expect(context.events.some((event) => event.action === 'connector.target.changed_denied' && event.decision === 'denied')).toBe(true);
  });

  it('fails closed without downloading when the target is private or becomes private during handoff', async () => {
    const privateContext = fixture({ target: { id: 'T-1', privacy: 'private' } });
    await ready(privateContext);
    expect(await privateContext.hub.contextFiles(OWNER, TENDER_RADAR_SERVICE, 'T-1', 'button'))
      .toMatchObject({ ok: false, error: { code: 'TARGET_DENIED' } });
    expect(privateContext.calls.some((call) => call.url.includes('/attachments/'))).toBe(false);

    const changedContext = fixture({
      target: { id: 'T-1', privacy: 'team', attachments: [{ id: 'A-1', name: 'tender.pdf', contentType: 'application/pdf', parseStatus: 'parsed' }] },
      onAttachment: (setTarget) => setTarget({ id: 'T-1', privacy: 'private' }),
    });
    await ready(changedContext);
    expect(await changedContext.hub.contextFiles(OWNER, TENDER_RADAR_SERVICE, 'T-1', 'button'))
      .toMatchObject({ ok: false, error: { code: 'TARGET_DENIED' } });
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

  it('rejects a target outside the known team catalogue before identity or target requests', async () => {
    const context = fixture();
    await ready(context);
    const forged = 'private-note-content';
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'tender.get', { targetTenderId: forged }, OWNER))
      .toMatchObject({ ok: false, error: { code: 'TARGET_UNKNOWN' } });
    expect(context.calls).toEqual([]);
    const denied = context.events.filter((event) => event.action === 'connector.target.unknown_denied');
    expect(denied).toHaveLength(1);
    // 审计要能回答「哪个目标被挡了」，所以 id 记下来——落得进审计的只可能是 id 形态的串
    // （safeTargetId：字母数字 .:_- 且 ≤200 字符），自由文本在参数校验那一层就被拒。
    expect(String(denied[0].payloadSummary)).toBe(`action=tender.get targetTenderId=${forged}`);
    context.calls.length = 0;
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'tender.get', { targetTenderId: '私有批注：王主任 13800138000' }, OWNER))
      .toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
    expect(context.events.filter((event) => event.action === 'connector.target.unknown_denied')).toHaveLength(1);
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

  it('revalidates the team target after approval and before cancellation', async () => {
    const context = fixture({ onConfirmTarget: (setTarget) => setTarget({ id: 'T-1', privacy: 'private' }) });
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

  it('bid.create_project fails closed when the cross-agent session opener is unavailable', async () => {
    const context = fixture();
    await ready(context);
    const result = await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'bid.create_project', { targetTenderId: 'T-1' }, OWNER);
    expect(result).toMatchObject({ ok: false, error: { code: 'CONTEXT_OPEN_UNAVAILABLE' } });
    expect(context.calls.every((call) => call.method === 'GET')).toBe(true);
    expect(context.events.some((event) => event.action === 'connector.context.blocked' && event.decision === 'denied')).toBe(true);
  });

  it('bid.create_project opens bid-writing through the generic context bridge after target validation', async () => {
    const context = fixture();
    await ready(context);
    const opener = vi.fn(async () => ({ ok: true as const, data: { sessionId: 'bid-session' } }));
    context.hub.setContextOpener(opener);
    const result = await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'bid.create_project', { targetTenderId: 'T-1' }, OWNER);
    expect(result).toEqual({ ok: true, data: { sessionId: 'bid-session' } });
    expect(opener).toHaveBeenCalledWith(OWNER, {
      agentId: 'bid-writing', action: 'bid.create_project',
      context: {
        profileId: 'bid-writing',
        promptContext: {
          targetTenderId: 'T-1',
          tender: expect.objectContaining({ id: 'T-1', privacy: 'team', title: 'Team tender' }),
          sourceTool: 'bid.create_project',
        },
      },
      files: [],
    });
    expect(context.calls.every((call) => call.method === 'GET')).toBe(true);
    expect(context.events.some((event) => event.action === 'connector.context.opened')).toBe(true);
  });

  it('bid.create_project never opens a session for a private or forged target', async () => {
    const context = fixture({ target: { id: 'T-1', privacy: 'private' } });
    await ready(context);
    const opener = vi.fn(async () => ({ ok: true as const }));
    context.hub.setContextOpener(opener);
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'bid.create_project', { targetTenderId: 'T-1' }, OWNER))
      .toMatchObject({ ok: false, error: { code: 'TARGET_DENIED' } });
    expect(opener).not.toHaveBeenCalled();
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
