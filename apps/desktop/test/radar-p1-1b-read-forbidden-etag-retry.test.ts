// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuditStore } from '@sparkii/approval';
import type { RadarCapabilities } from '@sparkii/connectors';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentDataService, AgentDataSessionRegistry } from '../electron/main/agent-data-service.js';
import { ExternalServiceHub, type ExternalServiceDefinition } from '../electron/main/external-service.js';
import { registerTenderRadarExternalService } from '../electron/main/external-service-registration.js';
import { requestRadarAccountStillCurrent } from '../electron/main/external-service-registry.js';
import { handleRadarAccountChange } from '../electron/main/tender-radar-account-change.js';
import { RadarCapabilityProbe } from '../electron/main/radar-capability-probe.js';
import { RadarLifecycleService } from '../electron/main/radar-lifecycle-service.js';
import { RadarSyncCoordinator, type RadarSyncRequestResult } from '../electron/main/radar-sync-coordinator.js';
import { TenderRadarAttachmentCache } from '../electron/main/tender-radar-attachment-cache.js';
import type { RadarAccountResolution } from '../electron/main/tender-radar-account.js';
import { RadarApi } from '../agents/tender-radar/surface/api-client.js';
import type { Runtime } from '../electron/main/runtime.js';

const bases: string[] = [];
const FIXTURE_TOKEN = 'fixture-credential-not-real';
const OWNER = 'session:session-1';
const PRINCIPAL = { principalId: 'user-1', sessionId: 'session-1' };
const ALL_TRUE: RadarCapabilities = { lifecycle: true, delta: true, annotations: true, writeIdempotency: true };

function tempDir(prefix: string): string {
  const base = mkdtempSync(join(tmpdir(), prefix));
  bases.push(base);
  return base;
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function safeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString('utf8'),
  };
}

function tender(id: string, revision: number, extra: Record<string, unknown> = {}) {
  return {
    id, title: `商机 ${id}`, revision, archiveState: 'active', archivedAt: null, archiveReason: null,
    version: 1, contentVersion: 1, attachmentsVersion: 0, updatedAt: '2026-12-24T10:00:00+08:00', ...extra,
  };
}

function okDelta(data: unknown): RadarSyncRequestResult {
  return { ok: true, status: 200, data };
}

async function probeReady(probe: RadarCapabilityProbe, accountKey: string) {
  const snapshot = await probe.probe({
    accountKey,
    baseUrl: 'https://radar.example',
    token: FIXTURE_TOKEN,
    fetchImpl: (async () => json({ userId: accountKey, capabilities: ALL_TRUE })) as unknown as typeof fetch,
  });
  expect(snapshot.state).toBe('ready');
}

interface HubCall {
  method: string;
  path: string;
  headers: Headers;
  body: unknown;
  signal?: AbortSignal;
}

function createHubFixture(options: { platformMode?: boolean } = {}) {
  const base = tempDir('radar-p1-1b-hub-');
  let now = 1000;
  const audit = { append: vi.fn(async (event: Record<string, unknown>) => ({ ...event, id: 'audit', ts: 1 })) } as unknown as AuditStore;
  const agentData = new AgentDataService({ dataDir: base, audit, storage: safeStorage() });
  const lifecycle = new RadarLifecycleService({ dataDir: base, now: () => now });
  const probe = new RadarCapabilityProbe({ now: () => now });
  let resolution: RadarAccountResolution = { state: 'confirmed', accountKey: 'user-A' };
  const attachments = new TenderRadarAttachmentCache({
    agentData, lifecycle, now: () => now, resolveAccount: () => resolution,
  });
  const coordinator = new RadarSyncCoordinator({
    lifecycle,
    capabilities: probe,
    resolveAccount: () => resolution,
    request: async () => okDelta({ items: [], removed: [], nextCursor: null, hasMore: false, syncToken: 'tok' }),
    now: () => now,
    clearAccountAttachmentBytes: async (accountKey, reason) => {
      await attachments.clearAccountAttachments(accountKey, PRINCIPAL, reason);
    },
  });
  const calls: HubCall[] = [];
  let respond: (call: HubCall) => Response | Promise<Response> = () => json({ error: { code: 'NOT_FOUND', message: 'no route' } }, 404);
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const rawBody = init?.body;
    const call: HubCall = {
      method: init?.method ?? 'GET',
      path: url.pathname,
      headers: new Headers(init?.headers),
      body: typeof rawBody === 'string' && rawBody ? JSON.parse(rawBody) : rawBody,
      ...(init?.signal ? { signal: init.signal } : {}),
    };
    calls.push(call);
    return respond(call);
  }) as unknown as typeof fetch;
  let platformTicket: string | null = FIXTURE_TOKEN;
  const onPlatformAuthFailure = vi.fn(() => { platformTicket = null; });
  const onPlatformAccessDisabled = vi.fn();
  const hub = new ExternalServiceHub({
    dataDir: base,
    audit,
    safeStorage: safeStorage(),
    fetchImpl,
    ...(options.platformMode ? {
      platformTicket: () => platformTicket,
      platformRoute: () => true,
      platformManaged: () => true,
      platformBaseUrl: () => 'https://radar.example',
      legacyBlocked: () => false,
    } : {}),
    onPlatformAuthFailure,
    onPlatformAccessDisabled,
    radarLifecycle: () => lifecycle,
    radarAccount: () => resolution,
    onRadarReadForbidden: async (code, requestAccountKey) => {
      const currentKey = requestRadarAccountStillCurrent({ platform: { resolveAccount: () => resolution } } as unknown as Runtime, requestAccountKey);
      if (!currentKey) return;
      await coordinator.handleReadForbidden(currentKey, code);
    },
    onRadarAuthRequired: (requestAccountKey) => {
      const currentKey = requestRadarAccountStillCurrent({ platform: { resolveAccount: () => resolution } } as unknown as Runtime, requestAccountKey);
      if (!currentKey) return;
      coordinator.handleAuthRequired(currentKey, 'AUTHENTICATION_REQUIRED');
    },
  });
  const definition: ExternalServiceDefinition = {
    id: 'tender-radar',
    defaultMode: 'live',
    credentialRequired: true,
    mockTransport: async () => ({ status: 200, headers: {}, data: {} }),
    rendererAction: async ({ request, transport }) => transport({ ...request, action: undefined }),
  };
  hub.register(definition);
  return {
    base, agentData, lifecycle, probe, attachments, coordinator, hub, calls,
    setNow(value: number) { now = value; },
    now: () => now,
    setResolution(next: RadarAccountResolution) { resolution = next; },
    setRespond(next: (call: HubCall) => Response | Promise<Response>) { respond = next; },
    onPlatformAuthFailure,
    onPlatformAccessDisabled,
    getPlatformTicket: () => platformTicket,
    setPlatformTicket: (next: string | null) => { platformTicket = next; },
    async configure() {
      if (options.platformMode) return;
      expect(await hub.saveConfig(OWNER, 'tender-radar', {
        mode: 'live', baseUrl: 'https://radar.example', token: FIXTURE_TOKEN,
      })).toMatchObject({ ok: true });
    },
    cleanup() {
      coordinator.dispose();
      lifecycle.close();
    },
  };
}

async function seedCache(h: ReturnType<typeof createHubFixture>, opts: { attachment?: boolean } = {}) {
  await probeReady(h.probe, 'user-A');
  h.lifecycle.ensureSyncState('user-A');
  h.lifecycle.upsertTenderFromDetail('user-A', tender('T-1', 5, { privacy: 'team', attachments: [] }));
  h.lifecycle.upsertTenderFromList('user-A', tender('T-0', 1));
  h.lifecycle.upsertAnnotation('user-A', {
    id: 'N-1', tenderId: 'T-1', body: 'b', authorId: 'u', authorName: 'u', createdAt: 't', updatedAt: 't',
  });
  h.lifecycle.writeRemoved('user-A', { id: 'T-0', reason: 'deleted', revision: 2 });
  h.lifecycle.commitSyncToken('user-A', 'tok-old', { full: true });
  if (opts.attachment !== false) {
    await h.attachments.writeAttachment(PRINCIPAL, { id: 'T-1', version: 1, attachmentsVersion: 0 }, 'a1', 'a.pdf', new Uint8Array([1, 2, 3]));
  }
}

const ATTACHMENT_BYTES_PATH = 'radar-cache/accounts/user-A/attachments/T-1/v0/a1.pdf';

afterEach(() => {
  vi.restoreAllMocks();
  for (const base of bases.splice(0)) {
    try { rmSync(base, { recursive: true, force: true }); } catch { /* ignore Windows handle on failed test */ }
  }
});

describe('P1-1b read GET 403 whole-permission revocation vs write 403 (hub transport)', () => {
  const readPaths = [
    '/v1/tenders',
    '/v1/tenders/T-1',
    '/v1/tenders/T-1/timeline',
    '/v1/tenders/T-1/document',
    '/v1/tenders/T-1/attachments/a1',
    '/v1/tenders/T-1/annotations',
  ];

  it('any /v1 read GET 403 FORBIDDEN (platform ticket mode) clears metadata/index/bytes/token, records raw code, forbidden status, keeps login ticket untouched', async () => {
    const h = createHubFixture({ platformMode: true });
    await h.configure();
    for (const path of readPaths) {
      await seedCache(h);
      expect(h.lifecycle.listTenders('user-A').length).toBeGreaterThan(0);
      expect(await h.agentData.read('tender-radar', ATTACHMENT_BYTES_PATH, PRINCIPAL)).toMatchObject({ ok: true });
      h.setRespond(() => json({ error: { code: 'FORBIDDEN', message: 'no radar access' } }, 403));
      const result = await h.hub.request(OWNER, 'tender-radar', { method: 'GET', path });
      expect(result, path).toMatchObject({ ok: false, error: { code: 'FORBIDDEN', status: 403 } });
      expect(h.lifecycle.listTenders('user-A'), path).toEqual([]);
      expect(h.lifecycle.listAnnotations('user-A'), path).toEqual([]);
      expect(h.lifecycle.listRemoved('user-A'), path).toEqual([]);
      expect(h.lifecycle.listAttachmentIndex('user-A'), path).toEqual([]);
      expect(await h.agentData.read('tender-radar', ATTACHMENT_BYTES_PATH, PRINCIPAL), path)
        .toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
      expect(h.lifecycle.getSyncState('user-A'), path).toMatchObject({ syncToken: null, rebuilding: 0, lastErrorCode: 'FORBIDDEN' });
      expect(h.coordinator.getStatus(), path).toMatchObject({ status: 'forbidden', errorCode: 'FORBIDDEN' });
    }
    // 403 read must never trigger ticket clearing (only 401 does); platform ticket stays present.
    expect(h.onPlatformAuthFailure).not.toHaveBeenCalled();
    expect(h.getPlatformTicket()).toBe(FIXTURE_TOKEN);
    h.cleanup();
  });

  it('read GET 403 ACCESS_DISABLED uses the same revocation branch (platform branch records raw ACCESS_DISABLED)', async () => {
    const h = createHubFixture({ platformMode: true });
    await seedCache(h);
    h.setRespond(() => json({ error: { code: 'ACCESS_DISABLED', message: 'client access disabled' } }, 403));
    const result = await h.hub.request(OWNER, 'tender-radar', { method: 'GET', path: '/v1/tenders/T-1/annotations' });
    expect(result).toMatchObject({ ok: false, error: { code: 'PLATFORM_ACCESS_DISABLED', status: 403 } });
    expect(h.onPlatformAccessDisabled).toHaveBeenCalledTimes(1);
    expect(h.onPlatformAuthFailure).not.toHaveBeenCalled();
    expect(h.lifecycle.listTenders('user-A')).toEqual([]);
    expect(h.lifecycle.listAnnotations('user-A')).toEqual([]);
    expect(h.lifecycle.listAttachmentIndex('user-A')).toEqual([]);
    expect(await h.agentData.read('tender-radar', ATTACHMENT_BYTES_PATH, PRINCIPAL)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(h.lifecycle.getSyncState('user-A')).toMatchObject({ syncToken: null, lastErrorCode: 'ACCESS_DISABLED' });
    expect(h.coordinator.getStatus()).toMatchObject({ status: 'forbidden', errorCode: 'ACCESS_DISABLED' });
    expect(h.getPlatformTicket()).toBe(FIXTURE_TOKEN);
    h.cleanup();
  });

  it('write 403 (FORBIDDEN/ACCESS_DISABLED) is action-level only: cache metadata, attachment bytes/index, token and login ticket stay intact', async () => {
    const h = createHubFixture({ platformMode: true });
    await h.configure();
    await seedCache(h);
    const tokenBefore = h.lifecycle.getSyncState('user-A')?.syncToken;
    h.setRespond(() => json({ error: { code: 'FORBIDDEN', message: 'not allowed' } }, 403));
    const forbidden = await h.hub.request(OWNER, 'tender-radar', {
      method: 'POST', path: '/v1/tenders/T-1/status', action: 'test.write', json: { status: 'following' }, idempotencyKey: 'fixture-key',
    });
    expect(forbidden).toMatchObject({ ok: false, error: { code: 'FORBIDDEN', status: 403 } });
    expect(h.calls).toHaveLength(1);
    expect(h.lifecycle.listTenders('user-A')).toHaveLength(2);
    expect(h.lifecycle.listAnnotations('user-A')).toHaveLength(1);
    expect(h.lifecycle.listRemoved('user-A')).toHaveLength(1);
    expect(h.lifecycle.listAttachmentIndex('user-A')).toHaveLength(1);
    expect(await h.agentData.read('tender-radar', ATTACHMENT_BYTES_PATH, PRINCIPAL)).toMatchObject({ ok: true });
    expect(h.lifecycle.getSyncState('user-A')).toMatchObject({ syncToken: tokenBefore, lastErrorCode: null });
    expect(h.coordinator.getStatus().status).not.toBe('forbidden');

    // ACCESS_DISABLED write: same action-level rule, cache untouched.
    h.setRespond(() => json({ error: { code: 'ACCESS_DISABLED', message: 'disabled' } }, 403));
    const accessDisabled = await h.hub.request(OWNER, 'tender-radar', {
      method: 'POST', path: '/v1/tenders/T-1/status', action: 'test.write', json: { status: 'following' }, idempotencyKey: 'fixture-key-2',
    });
    expect(accessDisabled).toMatchObject({ ok: false, error: { status: 403 } });
    expect(h.calls).toHaveLength(2);
    expect(h.lifecycle.listTenders('user-A')).toHaveLength(2);
    expect(h.lifecycle.listAttachmentIndex('user-A')).toHaveLength(1);
    expect(h.lifecycle.getSyncState('user-A')).toMatchObject({ syncToken: tokenBefore, lastErrorCode: null });
    expect(h.onPlatformAuthFailure).not.toHaveBeenCalled();
    expect(h.getPlatformTicket()).toBe(FIXTURE_TOKEN);
    h.cleanup();
  });

  it('platform ticket 401 never auto-replays (exactly 1 HTTP), triggers auth_required + clears ticket once, and keeps cache/token/attachments', async () => {
    const h = createHubFixture({ platformMode: true });
    await seedCache(h);
    h.setRespond(() => json({ error: { code: 'AUTHENTICATION_REQUIRED', message: 'login expired' } }, 401));
    const read = await h.hub.request(OWNER, 'tender-radar', { method: 'GET', path: '/v1/tenders/T-1' });
    expect(read).toMatchObject({ ok: false, error: { code: 'PLATFORM_SESSION_EXPIRED', status: 401 } });
    expect(h.calls).toHaveLength(1);
    expect(h.onPlatformAuthFailure).toHaveBeenCalledTimes(1);
    expect(h.getPlatformTicket()).toBeNull();
    expect(h.lifecycle.listTenders('user-A')).toHaveLength(2);
    expect(h.lifecycle.listAnnotations('user-A')).toHaveLength(1);
    expect(h.lifecycle.listRemoved('user-A')).toHaveLength(1);
    expect(h.lifecycle.listAttachmentIndex('user-A')).toHaveLength(1);
    expect(await h.agentData.read('tender-radar', ATTACHMENT_BYTES_PATH, PRINCIPAL)).toMatchObject({ ok: true });
    expect(h.lifecycle.getSyncState('user-A')).toMatchObject({ syncToken: 'tok-old', lastErrorCode: 'AUTHENTICATION_REQUIRED' });
    expect(h.coordinator.getStatus()).toMatchObject({ status: 'auth_required', errorCode: 'AUTHENTICATION_REQUIRED' });
    h.cleanup();
  });
});

describe('P1-1b ETag/304 boundary through main transport + detail cache', () => {
  it('complete detail cache sends If-None-Match and 304 only refreshes fetched_at; list/delta/write/conflict rows must fetch 200 with no condition', async () => {
    const h = createHubFixture();
    await h.configure();
    await probeReady(h.probe, 'user-A');
    h.lifecycle.upsertTenderFromDetail('user-A', tender('T-1', 5, { privacy: 'team', attachments: [], title: '完整详情' }));

    let saw304 = false;
    h.setNow(5000);
    h.setRespond((call) => {
      expect(call.headers.get('if-none-match')).toBe('W/"5"');
      saw304 = true;
      return new Response(null, { status: 304 });
    });
    const cached = await h.hub.request(OWNER, 'tender-radar', { method: 'GET', path: '/v1/tenders/T-1' });
    expect(cached).toMatchObject({ ok: true, status: 200, data: { id: 'T-1', title: '完整详情', revision: 5 } });
    expect(h.calls).toHaveLength(1);
    expect(saw304).toBe(true);
    expect(h.lifecycle.getTender('user-A', 'T-1')).toMatchObject({ fetchedAt: 5000, detailRevision: 5, revision: 5 });
    expect(h.lifecycle.getSyncState('user-A')).toBeUndefined();

    // List/delta cache row (detail_revision=NULL) must NOT send If-None-Match and must receive 200.
    h.lifecycle.upsertTenderFromList('user-A', tender('T-2', 4, { privacy: 'team', attachments: [] }));
    expect(h.lifecycle.detailEtag('user-A', 'T-2')).toBeUndefined();
    h.setNow(7000);
    let detailRequests = 0;
    h.setRespond((call) => {
      detailRequests += 1;
      if (detailRequests === 1) {
        expect(call.headers.get('if-none-match')).toBeNull();
        return json(tender('T-2', 4, { privacy: 'team', attachments: [], title: '200 完整详情' }));
      }
      expect(call.headers.get('if-none-match')).toBe('W/"4"');
      return new Response(null, { status: 304 });
    });
    const first = await h.hub.request(OWNER, 'tender-radar', { method: 'GET', path: '/v1/tenders/T-2' });
    expect(first).toMatchObject({ ok: true, status: 200, data: { id: 'T-2', revision: 4 } });
    expect(h.lifecycle.getTender('user-A', 'T-2')).toMatchObject({ detailRevision: 4, fetchedAt: 7000 });
    const second = await h.hub.request(OWNER, 'tender-radar', { method: 'GET', path: '/v1/tenders/T-2' });
    expect(second).toMatchObject({ ok: true, status: 200 });
    expect(detailRequests).toBe(2);

    // Write backfill / conflict current merge clear detail_revision => next detail request must be unconditional 200.
    h.lifecycle.upsertTenderFromWrite('user-A', tender('T-2', 4, { privacy: 'team', attachments: [], title: 'write' }));
    expect(h.lifecycle.detailEtag('user-A', 'T-2')).toBeUndefined();
    h.setNow(9000);
    h.setRespond((call) => {
      expect(call.headers.get('if-none-match')).toBeNull();
      return json(tender('T-2', 4, { privacy: 'team', attachments: [], title: '200 after write' }));
    });
    expect(await h.hub.request(OWNER, 'tender-radar', { method: 'GET', path: '/v1/tenders/T-2' })).toMatchObject({ ok: true, status: 200 });
    expect(h.lifecycle.getTender('user-A', 'T-2')).toMatchObject({ detailRevision: 4, fetchedAt: 9000, title: '200 after write' });

    h.lifecycle.upsertTenderFromConflictCurrent('user-A', tender('T-2', 4, { privacy: 'team', attachments: [], title: 'conflict' }));
    h.setNow(10_000);
    h.setRespond((call) => {
      expect(call.headers.get('if-none-match')).toBeNull();
      return json(tender('T-2', 4, { privacy: 'team', attachments: [], title: '200 after conflict' }));
    });
    expect(await h.hub.request(OWNER, 'tender-radar', { method: 'GET', path: '/v1/tenders/T-2' })).toMatchObject({ ok: true, status: 200 });
    expect(h.lifecycle.getTender('user-A', 'T-2')).toMatchObject({ detailRevision: 4, fetchedAt: 10_000 });

    // Different account never reuses another account's 304 cache.
    h.setResolution({ state: 'confirmed', accountKey: 'user-B' });
    h.setRespond((call) => {
      expect(call.headers.get('if-none-match')).toBeNull();
      return json({ ...tender('T-1', 5, { privacy: 'team', attachments: [] }), title: 'B 详情' });
    });
    const bDetail = await h.hub.request(OWNER, 'tender-radar', { method: 'GET', path: '/v1/tenders/T-1' });
    expect(bDetail).toMatchObject({ ok: true, status: 200, data: { title: 'B 详情' } });
    expect(h.lifecycle.getTender('user-B', 'T-1')).toMatchObject({ detailRevision: 5 });
    expect(h.lifecycle.getTender('user-A', 'T-1')).toMatchObject({ title: '完整详情' });
    h.cleanup();
  });

  it('list ETag is reused only for the exact same account+request fingerprint; delta never sends If-None-Match', async () => {
    const h = createHubFixture();
    await h.configure();
    await probeReady(h.probe, 'user-A');
    let listHits = 0;
    h.setRespond((call) => {
      if (call.path === '/v1/tenders/delta') {
        expect(call.headers.get('if-none-match')).toBeNull();
        return json({ items: [], removed: [], nextCursor: null, hasMore: false, syncToken: 'tok-delta' });
      }
      listHits += 1;
      if (call.headers.get('if-none-match') === '"list-etag-1"') {
        return new Response(null, { status: 304 });
      }
      expect(call.headers.get('if-none-match')).toBeNull();
      return json({ items: [tender('T-1', 1)], page: { hasMore: false, total: 1 } }, 200, { etag: '"list-etag-1"' });
    });
    const query = { limit: 100, archiveState: 'all' };
    const first = await h.hub.request(OWNER, 'tender-radar', { method: 'GET', path: '/v1/tenders', query });
    expect(first).toMatchObject({ ok: true, status: 200, data: { items: [{ id: 'T-1' }] } });
    const second = await h.hub.request(OWNER, 'tender-radar', { method: 'GET', path: '/v1/tenders', query });
    expect(second).toMatchObject({ ok: true, status: 200, data: { items: [{ id: 'T-1' }] } });
    expect(listHits).toBe(2);
    expect(h.lifecycle.getSyncState('user-A')).toBeUndefined();
    // Different cursor/filter fingerprint => no stale If-None-Match.
    const nextPage = await h.hub.request(OWNER, 'tender-radar', { method: 'GET', path: '/v1/tenders', query: { ...query, cursor: 'next' } });
    expect(nextPage).toMatchObject({ ok: true });
    // Different account with the same query => no cross-account ETag reuse.
    h.setResolution({ state: 'confirmed', accountKey: 'user-B' });
    const bList = await h.hub.request(OWNER, 'tender-radar', { method: 'GET', path: '/v1/tenders', query });
    expect(bList).toMatchObject({ ok: true });
    // Delta never sends If-None-Match by default.
    const delta = await h.hub.requestSync(OWNER, 'tender-radar', {
      method: 'GET', path: '/v1/tenders/delta', query: { archiveState: 'all', limit: 100 },
    });
    expect(delta).toMatchObject({ ok: true });
    expect(listHits).toBe(4);
    // /v1/tenders/delta must never be misclassified as detail id "delta" / upserted as a tender.
    expect(h.lifecycle.getTender('user-A', 'delta')).toBeUndefined();
    expect((h.lifecycle.database.prepare('SELECT COUNT(*) AS n FROM radar_tender WHERE id = ?').get('delta') as { n: number }).n).toBe(0);
    h.cleanup();
  });

  it('late A read-GET 403/401 after switch to B are ignored for B cache/state/attachments/ticket and in-flight A request is aborted', async () => {
    for (const lateCase of [
      { status: 403, body: { error: { code: 'FORBIDDEN', message: 'old account revoked' } } },
      { status: 401, body: { error: { code: 'AUTHENTICATION_REQUIRED', message: 'old account expired' } } },
    ] as const) {
      const h = createHubFixture({ platformMode: true });
      await probeReady(h.probe, 'user-A');
      await seedCache(h);
      let resolveA: ((response: Response) => void) | undefined;
      h.setRespond((call) => call.path === '/v1/tenders/T-1'
        ? new Promise<Response>((resolve) => { resolveA = resolve; })
        : json({ error: { code: 'NOT_FOUND', message: 'no route' } }, 404));
      const pending = h.hub.request(OWNER, 'tender-radar', { method: 'GET', path: '/v1/tenders/T-1' });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(resolveA).toBeDefined();
      const callA = h.calls.at(-1)!;
      expect(callA.signal?.aborted ?? false).toBe(false);

      // Switch account A→B: runtime aborts in-flight external ops + clears A cache; B starts fresh with own cache.
      h.hub.abortAllOperations();
      h.setResolution({ state: 'confirmed', accountKey: 'user-B' });
      await handleRadarAccountChange({
        lifecycle: h.lifecycle,
        capabilities: h.probe,
        syncCoordinator: h.coordinator,
        attachments: h.attachments,
        principal: PRINCIPAL,
      }, { reason: 'login', previousAccountKey: 'user-A', nextAccountKey: 'user-B', state: 'confirmed' });
      expect(callA.signal?.aborted).toBe(true);
      await probeReady(h.probe, 'user-B');
      h.lifecycle.ensureSyncState('user-B');
      h.lifecycle.upsertTenderFromDetail('user-B', tender('T-B', 5, { privacy: 'team', attachments: [] }));
      h.lifecycle.upsertAnnotation('user-B', {
        id: 'N-B', tenderId: 'T-B', body: 'b', authorId: 'u', authorName: 'u', createdAt: 't', updatedAt: 't',
      });
      h.lifecycle.writeRemoved('user-B', { id: 'T-B0', reason: 'deleted', revision: 1 });
      h.lifecycle.commitSyncToken('user-B', 'tok-B', { full: true });
      await h.attachments.writeAttachment(PRINCIPAL, { id: 'T-B', version: 1, attachmentsVersion: 0 }, 'b1', 'b.pdf', new Uint8Array([4, 5, 6]));
      const bPath = 'radar-cache/accounts/user-B/attachments/T-B/v0/b1.pdf';
      expect(await h.agentData.read('tender-radar', bPath, PRINCIPAL)).toMatchObject({ ok: true });

      // Old account A response lands late (mock ignores abort). Must not touch B.
      resolveA!(json(lateCase.body, lateCase.status));
      const late = await pending;
      expect(late).toMatchObject({ ok: false });
      expect(h.lifecycle.getTender('user-B', 'T-B')).toMatchObject({ revision: 5 });
      expect(h.lifecycle.listAnnotations('user-B', 'T-B')).toHaveLength(1);
      expect(h.lifecycle.listAttachmentIndex('user-B')).toHaveLength(1);
      expect(await h.agentData.read('tender-radar', bPath, PRINCIPAL)).toMatchObject({ ok: true });
      expect(h.lifecycle.getSyncState('user-B')).toMatchObject({ syncToken: 'tok-B', lastErrorCode: null });
      expect(h.coordinator.getStatus().status).not.toBe('forbidden');
      expect(h.onPlatformAuthFailure).not.toHaveBeenCalled();
      expect(h.getPlatformTicket()).toBe(FIXTURE_TOKEN);
      h.cleanup();
    }
  });

  it('registry account guard ignores stale request account keys for both 403 and 401 callbacks', () => {
    const runtimeFor = (account: RadarAccountResolution) => ({ platform: { resolveAccount: () => account } }) as unknown as Runtime;
    expect(requestRadarAccountStillCurrent(runtimeFor({ state: 'confirmed', accountKey: 'user-B' }), 'user-A')).toBeUndefined();
    expect(requestRadarAccountStillCurrent(runtimeFor({ state: 'confirmed', accountKey: 'user-B' }), 'user-B')).toBe('user-B');
    expect(requestRadarAccountStillCurrent(runtimeFor({ state: 'unconfirmed' }), 'user-A')).toBeUndefined();
    expect(requestRadarAccountStillCurrent(runtimeFor({ state: 'local', accountKey: 'local' }), 'user-A')).toBeUndefined();
    expect(requestRadarAccountStillCurrent(runtimeFor({ state: 'confirmed', accountKey: 'user-A' }), undefined)).toBeUndefined();
  });

  it('read GET 403 is never bypassed by a matching If-None-Match', async () => {
    const h = createHubFixture({ platformMode: true });
    await h.configure();
    await seedCache(h);
    h.setRespond((call) => {
      expect(call.headers.get('if-none-match')).toBe('W/"5"');
      return json({ error: { code: 'FORBIDDEN', message: 'revoked' } }, 403);
    });
    const result = await h.hub.request(OWNER, 'tender-radar', { method: 'GET', path: '/v1/tenders/T-1' });
    expect(result).toMatchObject({ ok: false, error: { code: 'FORBIDDEN', status: 403 } });
    expect(h.lifecycle.listTenders('user-A')).toEqual([]);
    expect(h.lifecycle.getSyncState('user-A')).toMatchObject({ syncToken: null, lastErrorCode: 'FORBIDDEN' });
    h.cleanup();
  });
});

describe('P1-1b retry budgets at transport/renderer layers', () => {
  it('non-sync GET transport single layer <=1+2; sync GET forced maxRetries=0 (1 HTTP); writes 0 retries even with Idempotency-Key', async () => {
    const h = createHubFixture();
    await h.configure();
    h.setRespond(() => json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'down' } }, 503, { 'retry-after': '0' }));
    const nonSync = await h.hub.request(OWNER, 'tender-radar', { method: 'GET', path: '/v1/tenders/T-1' });
    expect(nonSync).toMatchObject({ ok: false, error: { code: 'SERVICE_UNAVAILABLE', status: 503 } });
    expect(h.calls).toHaveLength(3);

    h.calls.splice(0);
    const sync = await h.hub.requestSync(OWNER, 'tender-radar', {
      method: 'GET', path: '/v1/tenders/delta', query: { archiveState: 'all', limit: 100 },
    });
    expect(sync).toMatchObject({ ok: false, error: { code: 'SERVICE_UNAVAILABLE', status: 503 } });
    expect(h.calls).toHaveLength(1);

    h.calls.splice(0);
    h.setRespond(() => json({ error: { code: 'RATE_LIMITED', message: 'slow' } }, 429, { 'retry-after': '0' }));
    const write = await h.hub.request(OWNER, 'tender-radar', {
      method: 'POST', path: '/v1/tenders/T-1/status', action: 'test.write', json: { status: 'following' }, idempotencyKey: 'fixture-idempotency-key',
    });
    expect(write).toMatchObject({ ok: false, error: { code: 'RATE_LIMITED', status: 429 } });
    expect(h.calls).toHaveLength(1);
    h.cleanup();
  });

  it('renderer RadarApi client maxRetries=0 does not stack retries on top of the main transport', async () => {
    const connectorRequest = vi.fn(async () => { throw new Error('ECONNREFUSED'); });
    const fakeApi = {
      connectorGetConfig: async () => ({ ok: true as const, configured: true, mode: 'live' as const }),
      connectorRequest,
      on: () => () => {},
    };
    const api = new RadarApi(fakeApi as never);
    await expect(api.client.listTenders({ limit: 100 })).rejects.toMatchObject({ code: 'TRANSPORT_ERROR' });
    expect(connectorRequest).toHaveBeenCalledTimes(1);
    connectorRequest.mockClear();
    await expect(api.client.updateTenderStatus('T-1', { status: 'following' }, { idempotencyKey: 'renderer-write-key' }))
      .rejects.toMatchObject({ code: 'TRANSPORT_ERROR' });
    expect(connectorRequest).toHaveBeenCalledTimes(1);
  });
});

describe('P1-1b local action + broadcast public surface', () => {
  it('radar.lifecycle.sync / snapshot / status expose epoch/status/last_synced_at/error code and never accountKey/userId', async () => {
    const base = tempDir('radar-p1-1b-actions-');
    const audit = { append: vi.fn(async (event: Record<string, unknown>) => ({ ...event, id: 'audit', ts: 1 })) } as unknown as AuditStore;
    const agentData = new AgentDataService({ dataDir: base, audit, storage: safeStorage() });
    const sessions = new AgentDataSessionRegistry();
    sessions.register('session-1', 'user-1');
    const resolution: RadarAccountResolution = { state: 'confirmed', accountKey: 'user-A' };
    const lifecycle = new RadarLifecycleService({ dataDir: base, now: () => 5000 });
    const probe = new RadarCapabilityProbe({ now: () => 5000 });
    await probeReady(probe, 'user-A');
    let syncCalls = 0;
    const coordinator = new RadarSyncCoordinator({
      lifecycle,
      capabilities: probe,
      resolveAccount: () => resolution,
      request: async () => {
        syncCalls += 1;
        return okDelta({
          items: [tender('T-1', 1)],
          removed: [],
          nextCursor: null,
          hasMore: false,
          syncToken: 'tok-action',
        });
      },
      now: () => 5000,
    });
    const events: Array<Record<string, unknown>> = [];
    lifecycle.onCacheChanged((event) => events.push(event as unknown as Record<string, unknown>));
    const runtime = {
      dataDir: base,
      audit,
      subject: { userId: 'user-1' },
      agentData,
      agentDataSessions: sessions,
      chatSessions: new Map(),
      executor: { register: vi.fn() },
      platform: { resolveAccount: () => resolution, knowledgeConnection: () => null },
      radarLifecycle: lifecycle,
      radarCapabilities: probe,
      radarSyncCoordinator: coordinator,
    } as unknown as Runtime;
    const hub = new ExternalServiceHub({ dataDir: base, audit, safeStorage: safeStorage(), fetchImpl: vi.fn(async () => json({ code: 404 }, 404)) as unknown as typeof fetch });
    registerTenderRadarExternalService(hub, runtime);

    const sync = await hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.sync', { trigger: 'manual' });
    expect(sync).toMatchObject({ ok: true, data: { ok: true, status: 'synced', errorCode: null, pages: 1 } });
    expect(syncCalls).toBe(1);
    const syncData = (sync as { data: Record<string, unknown> }).data;
    expect(typeof syncData.epoch).toBe('number');
    expect(syncData.lastSyncedAt).toBe(5000);
    expect(JSON.stringify(sync)).not.toContain('user-A');
    expect(JSON.stringify(sync)).not.toContain('accountKey');

    const snapshot = await hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.snapshot', {});
    expect(snapshot).toMatchObject({ ok: true });
    expect((snapshot as { data: { rows: Array<{ id: string }> } }).data.rows.map((row) => row.id)).toEqual(['T-1']);
    expect(JSON.stringify(snapshot)).not.toContain('user-A');
    expect(JSON.stringify(snapshot)).not.toContain('accountKey');

    const status = await hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.sync.status', {});
    expect(status).toMatchObject({ ok: true, data: { status: 'synced', errorCode: null, lastSyncedAt: 5000 } });
    expect(JSON.stringify(status)).not.toContain('user-A');
    expect(JSON.stringify(status)).not.toContain('accountKey');

    const statusEvents = events.filter((event) => event.reason === 'sync-status');
    expect(statusEvents.some((event) => event.status === 'syncing')).toBe(true);
    expect(statusEvents.at(-1)).toMatchObject({ status: 'synced', epoch: syncData.epoch, lastSyncedAt: 5000, errorCode: null });
    expect(JSON.stringify(events)).not.toContain('user-A');
    expect(JSON.stringify(events)).not.toContain('accountKey');

    coordinator.dispose();
    lifecycle.close();
  });

  it('unconfirmed local action sync rejects IDENTITY_UNCONFIRMED without sending delta or writing DB', async () => {
    const base = tempDir('radar-p1-1b-actions-unconfirmed-');
    const audit = { append: vi.fn(async (event: Record<string, unknown>) => ({ ...event, id: 'audit', ts: 1 })) } as unknown as AuditStore;
    const agentData = new AgentDataService({ dataDir: base, audit, storage: safeStorage() });
    const sessions = new AgentDataSessionRegistry();
    sessions.register('session-1', 'user-1');
    const resolution: RadarAccountResolution = { state: 'unconfirmed' };
    const lifecycle = new RadarLifecycleService({ dataDir: base, resolveAccount: () => resolution });
    const probe = new RadarCapabilityProbe();
    let syncCalls = 0;
    const coordinator = new RadarSyncCoordinator({
      lifecycle,
      capabilities: probe,
      resolveAccount: () => resolution,
      request: async () => { syncCalls += 1; return okDelta({ items: [], removed: [], nextCursor: null, hasMore: false, syncToken: 'x' }); },
    });
    const runtime = {
      dataDir: base, audit, subject: { userId: 'user-1' }, agentData, agentDataSessions: sessions,
      chatSessions: new Map(), executor: { register: vi.fn() },
      platform: { resolveAccount: () => resolution, knowledgeConnection: () => null },
      radarLifecycle: lifecycle, radarCapabilities: probe, radarSyncCoordinator: coordinator,
    } as unknown as Runtime;
    const hub = new ExternalServiceHub({ dataDir: base, audit, safeStorage: safeStorage(), fetchImpl: vi.fn(async () => json({ code: 404 }, 404)) as unknown as typeof fetch });
    registerTenderRadarExternalService(hub, runtime);
    expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.sync', { trigger: 'manual' }))
      .toMatchObject({ ok: false, error: { code: 'IDENTITY_UNCONFIRMED' } });
    expect(syncCalls).toBe(0);
    expect(lifecycle.listTenders('local')).toEqual([]);
    expect(lifecycle.getSyncState('user-A')).toBeUndefined();
    coordinator.dispose();
    lifecycle.close();
  });
});
