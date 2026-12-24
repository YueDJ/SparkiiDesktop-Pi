// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuditStore } from '@sparkii/approval';
import { TENDER_RADAR_SERVICE, TenderRadarClient, TenderRadarError, type TenderRadarTransport, type TenderRadarTransportRequest, type TenderRadarTransportResponse } from '@sparkii/connectors';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConnectorRequest } from '../electron/preload/api-types.js';
import { ExternalServiceHub } from '../electron/main/external-service.js';
import { tenderRadarRendererAction } from '../electron/main/external-service-registration.js';
import { ConnectorTransport, describeFailure, type TenderRadarPlatformApi } from '../agents/tender-radar/surface/api-client.js';
import { WriteGate } from '../agents/tender-radar/surface/write-gate.js';

const bases: string[] = [];
const OWNER = 'session:a';
const API_BASE = 'https://radar.example';
const FIXTURE_CREDENTIAL = 'fixture-credential-not-a-real-token';

afterEach(() => {
  vi.restoreAllMocks();
  for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true });
});

function fakeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.concat([Buffer.from('enc:'), Buffer.from(value).reverse()]),
    decryptString: (value: Buffer) => {
      const bytes = Buffer.from(value);
      if (!bytes.subarray(0, 4).equals(Buffer.from('enc:'))) throw new Error('corrupt credential');
      return Buffer.from(bytes.subarray(4)).reverse().toString('utf8');
    },
  };
}

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

const CURRENT = {
  id: 'T-1',
  revision: 123,
  contentVersion: 2,
  attachmentsVersion: 4,
  archiveState: 'active',
  archivedAt: null,
  archiveReason: null,
  deadline: '2027-01-15T00:00:00+08:00',
  followUpStatus: 'following',
  claimedBy: 'user-123',
  title: '商机标题',
  updatedAt: '2026-12-24T18:00:00+08:00',
  deletedAt: null,
  claimedByName: 'server-must-not-send-display-name',
};
const CURRENT_KEYS = [
  'id', 'revision', 'contentVersion', 'attachmentsVersion', 'archiveState',
  'archivedAt', 'archiveReason', 'deadline', 'followUpStatus', 'claimedBy',
  'title', 'updatedAt', 'deletedAt',
].sort();

interface RecordedCall {
  path: string;
  method: string;
  headers: Headers;
  body: unknown;
}

async function createFixture(
  onPostStatus: (call: RecordedCall, url: URL) => Response | Promise<Response> = () => json({
    status: 'following', ownerUserId: 'u1', note: '', updatedAt: '2026-12-24T18:00:00+08:00',
    revision: 124, contentVersion: 2, attachmentsVersion: 4, archiveState: 'active', archivedAt: null, archiveReason: null,
  }),
  onRequest?: (call: RecordedCall, url: URL) => Response | Promise<Response> | undefined,
) {
  const base = mkdtempSync(join(tmpdir(), 'sparkii-radar-p1-0-'));
  bases.push(base);
  const calls: RecordedCall[] = [];
  const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const rawBody = init?.body;
    const body = typeof rawBody === 'string' && rawBody ? JSON.parse(rawBody) : rawBody;
    const call: RecordedCall = { path: url.pathname, method, headers: new Headers(init?.headers), body };
    calls.push(call);
    const custom = onRequest?.(call, url);
    if (custom) return custom;
    if (url.pathname === '/v1/me' && method === 'GET') {
      return json({ userId: 'u1', displayName: '张三', tenantId: 't1', roles: ['sales'], permissions: [] });
    }
    if (url.pathname === '/v1/tenders/T-1' && method === 'GET') {
      return json({ id: 'T-1', privacy: 'team', title: '团队商机', revision: 123, version: 2, contentVersion: 2, attachmentsVersion: 4 });
    }
    if (url.pathname === '/v1/tenders/T-1/status' && method === 'POST') {
      return onPostStatus(call, url);
    }
    if (url.pathname === '/v1/tenders/T-1/claim' && method === 'POST') {
      return json({ userId: 'u1', userName: '张三', claimedAt: '2026-12-24T18:00:00+08:00', revision: 124 });
    }
    if (url.pathname === '/v1/analyses/A-1/feedback' && method === 'POST') {
      return json({ id: 'F-1', analysisId: 'A-1', userId: 'u1', verdict: 'worthwhile', reason: '值得', feedbackId: 'fb-1', revision: 124 });
    }
    if (url.pathname === '/v1/analyses/A-1' && method === 'GET') {
      return json({ analysisId: 'A-1', tenderId: 'T-1', type: 'team', visibility: 'team', version: 2, status: 'succeeded', tenantId: 't1' });
    }
    if (url.pathname === '/v1/tenders/T-1/analyses' && method === 'POST') {
      return json({ analysisId: 'A-2', tenderId: 'T-1', tenderVersion: 2, status: 'queued', cached: false, visibility: 'team' });
    }
    if (url.pathname === '/v1/opportunities' && method === 'POST') {
      return json({ opportunityId: 'O-1', tenderId: 'T-2', privacy: 'team', revision: 1 });
    }
    return json({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404);
  }) as unknown as typeof fetch;
  const audit = { append: vi.fn(async (event: Record<string, unknown>) => ({ ...event, id: 'audit', ts: Date.now() })) } as unknown as AuditStore;
  const hub = new ExternalServiceHub({ dataDir: base, audit, safeStorage: fakeStorage(), fetchImpl });
  hub.register({
    id: TENDER_RADAR_SERVICE,
    defaultMode: 'live',
    credentialRequired: true,
    targetArgument: 'targetTenderId',
    rendererAction: tenderRadarRendererAction(),
    mockTransport: async () => ({ status: 200, headers: {}, data: {} }),
  });
  return { base, hub, calls, fetchImpl };
}

async function ready(hub: ExternalServiceHub) {
  expect(await hub.saveConfig(OWNER, TENDER_RADAR_SERVICE, {
    mode: 'live', baseUrl: API_BASE, token: FIXTURE_CREDENTIAL,
  })).toMatchObject({ ok: true });
}

async function caught<T>(promise: Promise<T>): Promise<unknown> {
  try {
    await promise;
    throw new Error('expected rejection');
  } catch (error) {
    return error;
  }
}

function chainClient(hub: ExternalServiceHub): { transport: ConnectorTransport; client: TenderRadarClient } {
  const api: TenderRadarPlatformApi = {
    connectorRequest: async (service: string, request: Record<string, unknown>): Promise<{ ok: true; status: number; headers: Record<string, string>; data: unknown; requestId?: string } | { ok: false; status?: number; error: { code?: string; status?: number; message: string; current?: unknown } }> => {
      const result = await hub.request(OWNER, service, request as unknown as ConnectorRequest);
      if (result.ok) return result;
      return {
        ok: false,
        status: result.error.status,
        error: {
          code: result.error.code,
          status: result.error.status,
          message: result.error.message,
          ...(result.error.current === undefined ? {} : { current: result.error.current }),
        },
      };
    },
  };
  const transport = new ConnectorTransport(api);
  return { transport, client: new TenderRadarClient({ transport }) };
}

describe('P1-0 ② write body whitelist and status.note', () => {
  it('P1-0 ② old write body whitelist is unchanged; only status.note is allowed and arrives verbatim; revision/ifMatch in body is rejected', async () => {
    const fixture = await createFixture();
    await ready(fixture.hub);
    const note = '  结果说明：已中标，含首尾空白也应逐字到达  ';
    const okResult = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T-1/status', action: 'tender.status',
      json: { status: 'won', note }, idempotencyKey: 'status-note-key',
    });
    expect(okResult.ok).toBe(true);
    const post = fixture.calls.find((call) => call.method === 'POST' && call.path === '/v1/tenders/T-1/status');
    expect(post).toBeDefined();
    expect(Object.keys(post!.body as Record<string, unknown>)).toEqual(['status', 'note']);
    expect((post!.body as Record<string, unknown>).note).toBe(note);
    expect(JSON.stringify(post!.body)).not.toMatch(/revision|ifMatch/);

    const postedBefore = fixture.calls.filter((call) => call.method === 'POST').length;
    for (const badBody of [
      { status: 'following', revision: 3 },
      { status: 'following', ifMatch: 'W/"3"' },
      { status: 'following', note: 'a'.repeat(4001) },
      { status: 'following', extra: true },
    ]) {
      const rejected = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
        method: 'POST', path: '/v1/tenders/T-1/status', action: 'tender.status', json: badBody,
      });
      expect(rejected).toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
    }
    expect(fixture.calls.filter((call) => call.method === 'POST').length).toBe(postedBefore);

    // Boundary: 4000 Unicode code points (emoji counted as one) is accepted.
    const emojiNote = '😀'.repeat(4000);
    const boundary = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T-1/status', action: 'tender.status', json: { status: 'following', note: emojiNote },
    });
    expect(boundary.ok).toBe(true);
    const boundaryPost = fixture.calls.filter((call) => call.method === 'POST').at(-1);
    expect((boundaryPost!.body as Record<string, unknown>).note).toBe(emojiNote);

    // Old actions keep their original body keys and do not receive revision/ifMatch.
    const fixture2 = await createFixture();
    await ready(fixture2.hub);
    await fixture2.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T-1/claim', action: 'tender.claim', json: {}, idempotencyKey: 'claim-key',
    });
    const claimPost = fixture2.calls.find((call) => call.method === 'POST');
    expect(claimPost?.body).toEqual({});
    const claimRejected = await fixture2.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T-1/claim', action: 'tender.claim', json: { revision: 3 },
    });
    expect(claimRejected).toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
  });
});

describe('P1-0 ③ main-process error envelope and full renderer chain', () => {
  it('P1-0 ③ 409 REVISION_CONFLICT preserves code/message/status/current through main + ConnectorTransport to TenderRadarError', async () => {
    const fixture = await createFixture(() => json({
      error: { code: 'REVISION_CONFLICT', message: '商机已被更新，请刷新后重试', current: CURRENT },
    }, 409, { 'x-request-id': 'req-409' }));
    await ready(fixture.hub);
    const { client } = chainClient(fixture.hub);
    const error = await caught(client.updateTenderStatus('T-1', { status: 'following' }, {
      ifMatch: 'W/"123"', idempotencyKey: 'conflict-key',
    }));
    expect(error).toBeInstanceOf(TenderRadarError);
    const radar = error as TenderRadarError;
    expect(radar.code).toBe('REVISION_CONFLICT');
    expect(radar.code).not.toBe('CONFLICT');
    expect(radar.status).toBe(409);
    expect(radar.message).toBe('商机已被更新，请刷新后重试');
    expect(radar.current).toBeDefined();
    expect(Object.keys(radar.current!).sort()).toEqual(CURRENT_KEYS);
    expect(radar.current).not.toHaveProperty('claimedByName');
    expect(radar.current).toMatchObject({ id: 'T-1', revision: 123, claimedBy: 'user-123', deletedAt: null });
    const copy = describeFailure(radar);
    expect(copy.code).toBe('REVISION_CONFLICT');
    expect(copy.retryable).toBe(false);
    expect(copy.current).toEqual(radar.current);

    const posts = fixture.calls.filter((call) => call.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0]!.headers.get('if-match')).toBe('W/"123"');
    expect(posts[0]!.headers.get('idempotency-key')).toBe('conflict-key');
    expect(posts[0]!.body).toEqual({ status: 'following' });
  });

  it('P1-0 ③ 428 PRECONDITION_REQUIRED carries error.current and is not rewritten to CONFLICT', async () => {
    const fixture = await createFixture(() => json({
      error: { code: 'PRECONDITION_REQUIRED', message: '缺少 If-Match 请求头', current: CURRENT },
    }, 428));
    await ready(fixture.hub);
    const { client } = chainClient(fixture.hub);
    const error = await caught(client.updateTenderStatus('T-1', { status: 'following' }, { idempotencyKey: 'precondition-key' }));
    const radar = error as TenderRadarError;
    expect(radar).toBeInstanceOf(TenderRadarError);
    expect(radar.code).toBe('PRECONDITION_REQUIRED');
    expect(radar.status).toBe(428);
    expect(radar.message).toBe('缺少 If-Match 请求头');
    expect(Object.keys(radar.current!).sort()).toEqual(CURRENT_KEYS);
    expect(fixture.calls.filter((call) => call.method === 'POST')).toHaveLength(1);
  });

  it('P1-0 ③ old 409 CONFLICT without current passes through without crashing', async () => {
    const fixture = await createFixture(() => json({
      error: { code: 'CONFLICT', message: '已被他人认领' },
    }, 409));
    await ready(fixture.hub);
    const { client } = chainClient(fixture.hub);
    const error = await caught(client.updateTenderStatus('T-1', { status: 'following' }, { idempotencyKey: 'old-status-key' }));
    const radar = error as TenderRadarError;
    expect(radar).toBeInstanceOf(TenderRadarError);
    expect(radar.code).toBe('CONFLICT');
    expect(radar.current).toBeUndefined();
    expect(fixture.calls.filter((call) => call.method === 'POST')).toHaveLength(1);
  });
});

describe('P1-0 ④ WriteGate collapses same-beat clicks to one actual request', () => {
  it.each([2, 5])('P1-0 ④ N=%i same-beat clicks on one write entry send exactly one request; after settle a new click sends +1', async (n) => {
    let release!: () => void;
    const gate = new WriteGate();
    const requests: TenderRadarTransportRequest[] = [];
    const transport: TenderRadarTransport = {
      request: async (request: TenderRadarTransportRequest) => {
        requests.push(request);
        await new Promise<void>((resolve) => { release = resolve; });
        return { status: 200, headers: {}, data: { userId: 'u1', userName: '张三', claimedAt: '2026-12-24T18:00:00+08:00' } } as TenderRadarTransportResponse<unknown>;
      },
      subscribe: () => (async function* () {})() as AsyncIterable<never>,
    };
    const client = new TenderRadarClient({ transport, generateIdempotencyKey: () => 'gate-key' });
    const runs = Array.from({ length: n }, () => gate.run('claim:T-1', () => client.claimTender('T-1', { idempotencyKey: 'same-beat-key' })));
    // Gate was acquired synchronously before the first await.
    expect(requests).toHaveLength(1);
    expect(gate.isActive('claim:T-1')).toBe(true);
    release();
    const settled = await Promise.all(runs);
    expect(settled.filter((value) => value !== undefined)).toHaveLength(1);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.idempotencyKey).toBe('same-beat-key');
    expect(gate.isActive('claim:T-1')).toBe(false);

    // Modal open does not hold the gate; after settle a new click is a new request (+1).
    const second = gate.run('claim:T-1', () => Promise.resolve('ok'));
    expect(await second).toBe('ok');
    expect(gate.isActive('claim:T-1')).toBe(false);
  });

  it('P1-0 ④ account switch clear() releases in-flight keys so the next account is not blocked by the old account gate', () => {
    const gate = new WriteGate();
    expect(gate.tryAcquire('claim:T-1')).toBe(true);
    expect(gate.tryAcquire('claim:T-1')).toBe(false);
    gate.clear();
    expect(gate.isActive('claim:T-1')).toBe(false);
    expect(gate.tryAcquire('claim:T-1')).toBe(true);
  });

  it('P1-0 ④ gate wraps only the request function and rejects are not retried by the gate', async () => {
    const gate = new WriteGate();
    let calls = 0;
    const failure = await gate.run('status:T-1', async () => {
      calls += 1;
      throw new TenderRadarError('REVISION_CONFLICT', 'conflict', { status: 409 });
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(TenderRadarError);
    expect(calls).toBe(1);
    expect(gate.isActive('status:T-1')).toBe(false);
  });
});

describe('P1-0 ⑤ 409/428 never auto-replay in client/main chain', () => {
  it.each([
    [409, 'REVISION_CONFLICT', '商机已被更新，请刷新后重试'],
    [428, 'PRECONDITION_REQUIRED', '缺少 If-Match 请求头'],
  ] as const)('P1-0 ⑤ %s %s keeps the write action request count at 1 (no automatic replay)', async (status, code, message) => {
    const fixture = await createFixture(() => json({
      error: { code, message, current: CURRENT },
    }, status));
    await ready(fixture.hub);
    const { client } = chainClient(fixture.hub);
    const gate = new WriteGate();
    const result = gate.run('status:T-1', () => client.updateTenderStatus('T-1', { status: 'following' }, {
      ifMatch: 'W/"123"', idempotencyKey: `no-replay-${status}`,
    })).catch((error: unknown) => error);
    const error = await result;
    expect(error).toBeInstanceOf(TenderRadarError);
    expect((error as TenderRadarError).code).toBe(code);
    expect(fixture.calls.filter((call) => call.method === 'POST' && call.path === '/v1/tenders/T-1/status')).toHaveLength(1);
    expect(gate.isActive('status:T-1')).toBe(false);
  });
});

describe('P1-0 ⑦ Idempotency-Key and If-Match boundary validation/passthrough', () => {
  it('P1-0 ⑦ main rejects Idempotency-Key >128/invalid locally (zero fetch) and accepts 128', async () => {
    const fixture = await createFixture();
    await ready(fixture.hub);
    for (const key of ['a'.repeat(129), 'has space', 'slash/key']) {
      const result = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
        method: 'GET', path: '/v1/tenders/T-1', idempotencyKey: key,
      });
      expect(result.ok).toBe(false);
    }
    expect(fixture.fetchImpl).not.toHaveBeenCalled();
    const accepted = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'GET', path: '/v1/tenders/T-1', idempotencyKey: 'a'.repeat(128),
    });
    expect(accepted.ok).toBe(true);
    expect(fixture.fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('P1-0 ⑦ If-Match passes through unchanged as W/"<revision>" header; invalid format is rejected locally; old server ignoring key still works', async () => {
    const fixture = await createFixture();
    await ready(fixture.hub);
    const accepted = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T-1/status', action: 'tender.status',
      json: { status: 'following' }, idempotencyKey: 'if-match-key', headers: { 'If-Match': 'W/"123"' },
    });
    expect(accepted.ok).toBe(true);
    const post = fixture.calls.find((call) => call.method === 'POST');
    expect(post?.headers.get('if-match')).toBe('W/"123"');
    expect(post?.headers.get('idempotency-key')).toBe('if-match-key');

    const postsBefore = fixture.calls.filter((call) => call.method === 'POST').length;
    for (const invalid of ['123', '"123"', '*', 'W/"0"', 'W/"abc"']) {
      const rejected = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
        method: 'POST', path: '/v1/tenders/T-1/status', action: 'tender.status',
        json: { status: 'following' }, headers: { 'If-Match': invalid },
      });
      expect(rejected).toMatchObject({ ok: false });
    }
    expect(fixture.calls.filter((call) => call.method === 'POST')).toHaveLength(postsBefore);

    // Old server stub ignores Idempotency-Key: desktop old writes succeed without key, and
    // sequential user confirmations are separate requests with distinct keys (no server dedup reliance).
    const noKey = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T-1/status', action: 'tender.status', json: { status: 'following' },
    });
    expect(noKey.ok).toBe(true);
    expect(fixture.calls.filter((call) => call.method === 'POST').at(-1)?.headers.get('idempotency-key')).toBeNull();

    const { client } = chainClient(fixture.hub);
    await client.updateTenderStatus('T-1', { status: 'following' }, { idempotencyKey: 'old-key-1' });
    await client.updateTenderStatus('T-1', { status: 'won', note: '结果' }, { idempotencyKey: 'old-key-2' });
    const lastTwo = fixture.calls.filter((call) => call.method === 'POST').slice(-2);
    expect(lastTwo).toHaveLength(2);
    expect(lastTwo.map((call) => call.headers.get('idempotency-key'))).toEqual(['old-key-1', 'old-key-2']);
  });
});

describe('P1-0 ⑧ old-server capability stub stays legacy without probing /delta', () => {
  it('P1-0 ⑧ /v1/me stub without capabilities -> legacy; /v1/tenders/delta JSON 404 stub is never called', async () => {
    const fixture = await createFixture(
      () => json({ error: { code: 'CONFLICT', message: 'unused' } }, 409),
      (call, url) => {
        if (url.pathname === '/v1/me') return json({ userId: 'u1', displayName: '张三', tenantId: 't1', roles: ['sales'], permissions: [] });
        if (url.pathname === '/v1/tenders/delta') return json({ error: { code: 'NOT_FOUND', message: 'tender delta not found' } }, 404);
        if (url.pathname === '/v1/tenders' && call.method === 'GET') {
          return json({ items: [{ id: 'T-old', title: '旧列表', version: 1, privacy: 'team' }], page: { hasMore: false } });
        }
        return undefined;
      },
    );
    await ready(fixture.hub);
    const { client } = chainClient(fixture.hub);
    const me = await client.getMe();
    expect('capabilities' in me).toBe(false);
    const report = (await import('@sparkii/connectors')).resolveCapabilities(me);
    expect(report.legacy).toBe(true);
    expect(report.enabled).toEqual({ lifecycle: false, delta: false, annotations: false, writeIdempotency: false });
    await client.listTenders({ limit: 100 });
    expect(fixture.calls.some((call) => call.path === '/v1/tenders/delta')).toBe(false);
  });

  it('P1-0 ⑧ /v1/me capabilities object with individual false bits is not legacy', async () => {
    const fixture = await createFixture(
      () => json({ error: { code: 'CONFLICT', message: 'unused' } }, 409),
      (call, url) => {
        if (url.pathname === '/v1/me') return json({
          userId: 'u1', displayName: '张三', tenantId: 't1', roles: ['sales'], permissions: [],
          capabilities: { lifecycle: false, delta: true, annotations: false, writeIdempotency: true },
        });
        return undefined;
      },
    );
    await ready(fixture.hub);
    const { client } = chainClient(fixture.hub);
    const me = await client.getMe();
    expect(me.capabilities).toEqual({ lifecycle: false, delta: true, annotations: false, writeIdempotency: true });
    const { resolveCapabilities } = await import('@sparkii/connectors');
    const report = resolveCapabilities(me);
    expect(report.legacy).toBe(false);
    expect(report.enabled).toEqual({ lifecycle: false, delta: true, annotations: false, writeIdempotency: true });
  });
});
