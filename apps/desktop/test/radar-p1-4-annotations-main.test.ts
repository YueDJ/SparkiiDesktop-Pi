// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuditStore } from '@sparkii/approval';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TENDER_RADAR_SERVICE, TenderRadarClient } from '@sparkii/connectors';
import type { ConnectorRequest, ConnectorRequestResult } from '../electron/preload/api-types.js';
import { AgentDataService, AgentDataSessionRegistry } from '../electron/main/agent-data-service.js';
import { ExternalServiceHub } from '../electron/main/external-service.js';
import { registerTenderRadarExternalService } from '../electron/main/external-service-registration.js';
import { handleRadarReadForbidden, requestRadarAccountStillCurrent } from '../electron/main/external-service-registry.js';
import { RadarCapabilityProbe } from '../electron/main/radar-capability-probe.js';
import { RadarSyncCoordinator } from '../electron/main/radar-sync-coordinator.js';
import { TenderRadarAttachmentCache } from '../electron/main/tender-radar-attachment-cache.js';
import { RadarLifecycleService } from '../electron/main/radar-lifecycle-service.js';
import { TenderRadarViewSnapshots } from '../electron/main/tender-radar-view-snapshot.js';
import { ConnectorTransport, type TenderRadarPlatformApi } from '../agents/tender-radar/surface/api-client.js';
import type { Runtime } from '../electron/main/runtime.js';

const bases: string[] = [];
const services: RadarLifecycleService[] = [];
const coordinators: RadarSyncCoordinator[] = [];
const OWNER = 'session:session-1';
const PRINCIPAL = { principalId: 'user-1', sessionId: 'session-1' };
const API_BASE = 'https://radar.example';
const FIXTURE_CREDENTIAL = 'fixture-credential-not-a-real-token';

afterEach(() => {
  vi.restoreAllMocks();
  for (const coordinator of coordinators.splice(0)) { try { coordinator.dispose(); } catch { /* already disposed */ } }
  for (const service of services.splice(0)) { try { service.close(); } catch { /* already closed */ } }
  for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const base = mkdtempSync(join(tmpdir(), prefix));
  bases.push(base);
  return base;
}

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function fakeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.concat([Buffer.from('enc:'), Buffer.from(value).reverse()]),
    decryptString: (value: Buffer) => Buffer.from(value.subarray(4)).reverse().toString('utf8'),
  };
}

interface RecordedCall {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Headers;
  body: unknown;
  rawUrl: string;
}

type Handler = (call: RecordedCall, url: URL) => Response | Promise<Response> | undefined;

function annotationFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: 'A1', tenderId: 'T1', authorId: 'u1', authorName: '张三', body: '原始批注',
    visibility: 'team', createdAt: '2026-12-25T10:00:00+08:00', updatedAt: '2026-12-25T10:00:00+08:00',
    editedAt: null, source: 'platform', canEdit: true,
    ...overrides,
  };
}

function tenderFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: 'T1', title: '测试商机', privacy: 'team', kind: 'announcement', buyer: '', region: '',
    category: '直饮水', publishedAt: '2026-12-20T00:00:00+08:00', updatedAt: '2026-12-24T00:00:00+08:00',
    version: 1, contentVersion: 1, attachmentsVersion: 1, revision: 5, archiveState: 'active',
    archivedAt: null, archiveReason: null, sources: [], summary: '', hasDetail: false,
    ...overrides,
  };
}

function fullCurrent(overrides: Record<string, unknown> = {}) {
  return {
    id: 'T1', revision: 20, contentVersion: 1, attachmentsVersion: 1, archiveState: 'active',
    archivedAt: null, archiveReason: null, deadline: null, followUpStatus: 'following', claimedBy: 'u1',
    title: '测试商机', updatedAt: '2026-12-25T12:00:00+08:00', deletedAt: null,
    ...overrides,
  };
}

function createFixture(initialHandler?: Handler, options: { platformMode?: boolean; withCoordinator?: boolean } = {}) {
  const platformMode = options.platformMode !== false;
  const base = tempDir('radar-p1-4-');
  let handler: Handler = initialHandler ?? (() => undefined);
  const calls: RecordedCall[] = [];
  const audit = { append: vi.fn(async (event: Record<string, unknown>) => ({ ...event, id: 'audit', ts: 1 })) } as unknown as AuditStore;
  const storage = fakeStorage();
  const agentData = new AgentDataService({ dataDir: base, audit, safeStorage: storage });
  const agentDataSessions = new AgentDataSessionRegistry();
  agentDataSessions.register('session-1', 'user-1');
  let resolution: { state: 'confirmed'; accountKey: string } | { state: 'local'; accountKey: 'local' } | { state: 'unconfirmed' } = { state: 'confirmed', accountKey: 'user-A' };
  const platform = {
    resolveAccount: () => resolution,
    knowledgeConnection: () => null,
  };
  const cleanupErrors: Array<{ reason: string; code: string; count: number }> = [];
  const events: Array<Record<string, unknown>> = [];
  const lifecycle = new RadarLifecycleService({
    dataDir: base, resolveAccount: () => resolution,
    onAttachmentCleanupError: (event) => { cleanupErrors.push(event); },
  });
  lifecycle.onCacheChanged((event) => { events.push(event as unknown as Record<string, unknown>); });
  services.push(lifecycle);
  const snapshots = new TenderRadarViewSnapshots();
  const runtime = {
    dataDir: base, audit, subject: { userId: 'user-1' }, agentData, agentDataSessions,
    chatSessions: new Map(), executor: { register: vi.fn() }, platform, radarLifecycle: lifecycle, radarSnapshots: snapshots,
    radarCapabilities: {
      snapshot: () => ({
        state: 'ready', legacy: false, confirmed: true, stale: false,
        enabled: { lifecycle: true, delta: true, annotations: true, writeIdempotency: true },
      }),
    },
  } as unknown as Runtime;
  let coordinator: RadarSyncCoordinator | undefined;
  let attachmentCache: TenderRadarAttachmentCache | undefined;
  if (options.withCoordinator) {
    attachmentCache = new TenderRadarAttachmentCache({
      agentData, lifecycle,
      resolveAccount: () => resolution,
    });
    coordinator = new RadarSyncCoordinator({
      lifecycle,
      capabilities: new RadarCapabilityProbe(),
      resolveAccount: () => resolution,
      request: async () => ({ ok: false, error: { code: 'CONNECTOR_IO', message: 'unused in read-403 fixture' } }),
      clearAccountAttachmentBytes: async (accountKey, reason) => {
        const principal = agentDataSessions.currentDesktop('user-1');
        if (!principal) return;
        await attachmentCache!.clearAccountAttachments(accountKey, principal, reason);
      },
    });
    coordinators.push(coordinator);
    runtime.radarSyncCoordinator = coordinator;
  }
  const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const rawBody = init?.body;
    let body: unknown = rawBody;
    if (typeof rawBody === 'string') {
      try { body = JSON.parse(rawBody); } catch { body = rawBody; }
    }
    const call: RecordedCall = { method, path: url.pathname, query: url.searchParams, headers: new Headers(init?.headers), body, rawUrl: url.toString() };
    calls.push(call);
    const custom = handler(call, url);
    if (custom) return custom;
    if (url.pathname === '/v1/me' && method === 'GET') {
      return json({ userId: 'u1', displayName: '张三', tenantId: 't1', roles: ['admin'], permissions: [] });
    }
    if (url.pathname === '/v1/tenders/T1' && method === 'GET') return json(tenderFixture());
    return json({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404);
  }) as unknown as typeof fetch;
  const hub = new ExternalServiceHub({
    dataDir: base, audit, safeStorage: storage, fetchImpl,
    ...(platformMode ? {
      platformTicket: () => FIXTURE_CREDENTIAL,
      platformRoute: () => true,
      platformBaseUrl: () => API_BASE,
      radarAccount: () => resolution,
    } : {}),
    onReadForbidden: async ({ serviceId, code, accountKey }) => {
      const currentAccountKey = requestRadarAccountStillCurrent(runtime, accountKey);
      if (!currentAccountKey) return;
      if (runtime.radarSyncCoordinator) {
        const normalized = code === 'PLATFORM_ACCESS_DISABLED' || code === 'ACCESS_DISABLED' ? 'ACCESS_DISABLED' : 'FORBIDDEN';
        await runtime.radarSyncCoordinator.handleReadForbidden(currentAccountKey, normalized);
        return;
      }
      await handleRadarReadForbidden(runtime, { serviceId, ...(code ? { code } : {}) });
    },
  });
  registerTenderRadarExternalService(hub, runtime);
  return {
    base, audit, agentData, agentDataSessions, lifecycle, runtime, platform, hub, calls, fetchImpl, cleanupErrors, events, coordinator, attachmentCache,
    setHandler(next: Handler) { handler = next; },
    setResolution(next: typeof resolution) { resolution = next; },
    async ready() {
      expect(await hub.saveConfig(OWNER, TENDER_RADAR_SERVICE, { mode: 'live', baseUrl: API_BASE, token: FIXTURE_CREDENTIAL })).toMatchObject({ ok: true });
      calls.length = 0;
    },
  };
}

function chainClient(hub: ExternalServiceHub): { transport: ConnectorTransport; client: TenderRadarClient } {
  const api: TenderRadarPlatformApi = {
    connectorRequest: async (service: string, request: Record<string, unknown>): Promise<{ ok: true; status: number; headers: Record<string, string>; data: unknown; requestId?: string } | { ok: false; status?: number; error: { code?: string; status?: number; message: string; current?: unknown } }> => {
      const result = await hub.request(OWNER, service, request as unknown as ConnectorRequest);
      if (result.ok) return result;
      return {
        ok: false, status: result.error.status,
        error: {
          code: result.error.code, status: result.error.status, message: result.error.message,
          ...(result.error.current === undefined ? {} : { current: result.error.current }),
        },
      };
    },
  };
  const transport = new ConnectorTransport(api);
  return { transport, client: new TenderRadarClient({ transport }) };
}

function seedTender(fixture: ReturnType<typeof createFixture>, accountKey = 'user-A', tender = tenderFixture()) {
  fixture.lifecycle.ensureSyncState(accountKey);
  fixture.lifecycle.upsertTenderFromList(accountKey, tender);
}

function tableCount(fixture: ReturnType<typeof createFixture>, table: string, accountKey = 'user-A'): number {
  const row = fixture.lifecycle.database.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE account_key = ?`).get(accountKey) as { count: number };
  return row.count;
}

function tableCountForTender(fixture: ReturnType<typeof createFixture>, table: string, tenderId: string, accountKey = 'user-A'): number {
  const row = fixture.lifecycle.database.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE account_key = ? AND tender_id = ?`).get(accountKey, tenderId) as { count: number };
  return row.count;
}

describe('P1-4 annotation actions, cache backfill and If-Match passthrough', () => {
  it('client + main round trip: trimmed body, verbatim captured If-Match, unique key, annotation/parent backfill, import per-tender revisions only', async () => {
    const fixture = createFixture();
    await fixture.ready();
    seedTender(fixture, 'user-A', tenderFixture({ id: 'T1', revision: 5 }));
    seedTender(fixture, 'user-A', tenderFixture({ id: 'T2', revision: 10, title: '二号商机' }));
    fixture.lifecycle.replaceTenderAnnotations('user-A', 'T1', [annotationFixture({ id: 'A1', tenderId: 'T1' })], { tenderRevision: 5, complete: true });
    const { client } = chainClient(fixture.hub);

    fixture.setHandler((call) => {
      if (call.method === 'POST' && call.path === '/v1/tenders/T1/annotations') {
        expect(call.body).toEqual({ body: '发布正文', visibility: 'team' });
        expect(call.headers.get('if-match')).toBe('W/"5"');
        expect(call.headers.get('idempotency-key')).toBe('create-key');
        return json({ ...annotationFixture({ id: 'A2', body: '发布正文' }), revision: 6, contentVersion: 1, attachmentsVersion: 1, archiveState: 'active', archivedAt: null, archiveReason: null }, 201);
      }
      if (call.method === 'PATCH' && call.path === '/v1/annotations/A1') {
        expect(call.body).toEqual({ body: '编辑后的正文' });
        // Cache revision has moved to 6; the captured old revision W/"5" must not be replaced.
        expect(call.headers.get('if-match')).toBe('W/"5"');
        expect(call.headers.get('idempotency-key')).toBe('edit-key');
        return json({ ...annotationFixture({ id: 'A1', body: '编辑后的正文', editedAt: '2026-12-25T11:00:00+08:00' }), revision: 7 });
      }
      if (call.method === 'DELETE' && call.path === '/v1/annotations/A1') {
        expect(call.body).toBeUndefined();
        expect(call.headers.get('if-match')).toBe('W/"5"');
        return json({ id: 'A1', deletedAt: '2026-12-25T12:00:00+08:00', revision: 8 });
      }
      if (call.method === 'POST' && call.path === '/v1/annotations/import') {
        expect(call.headers.get('idempotency-key')).toBe('import-key');
        const body = call.body as { items: Array<Record<string, unknown>> };
        expect(body.items.map((item) => Object.keys(item).sort())).toEqual([
          ['body', 'createdAt', 'sourceLocalId', 'tenderId'],
          ['body', 'createdAt', 'sourceLocalId', 'tenderId'],
        ]);
        expect(body.items.map((item) => item.body)).toEqual(['导入一', '导入二']);
        return json({
          imported: 2,
          importedItems: [
            { sourceLocalId: 'note-1', tenderId: 'T1', id: 'ann-i1' },
            { sourceLocalId: 'note-2', tenderId: 'T2', id: 'ann-i2' },
          ],
          skipped: [],
          tenderRevisions: [{ tenderId: 'T1', revision: 21 }, { tenderId: 'T2', revision: 31 }],
          revision: 99,
          contentVersion: 2, attachmentsVersion: 2, archiveState: 'active', archivedAt: null, archiveReason: null,
        });
      }
      return undefined;
    });

    await client.createAnnotation('T1', { body: '  发布正文  ', visibility: 'team' }, { ifMatch: 'W/"5"', idempotencyKey: 'create-key' });
    expect(fixture.lifecycle.getTender('user-A', 'T1')?.revision).toBe(6);
    expect(fixture.lifecycle.findAnnotation('user-A', 'A2')?.body).toBe('发布正文');
    expect(fixture.lifecycle.getAnnotationState('user-A', 'T1')).toMatchObject({ complete: true, tenderRevision: 6 });

    await client.updateAnnotation('A1', { body: '  编辑后的正文  ' }, { ifMatch: 'W/"5"', idempotencyKey: 'edit-key' });
    expect(fixture.lifecycle.getTender('user-A', 'T1')?.revision).toBe(7);
    expect(fixture.lifecycle.findAnnotation('user-A', 'A1')?.body).toBe('编辑后的正文');

    await client.deleteAnnotation('A1', { ifMatch: 'W/"5"', idempotencyKey: 'delete-key' });
    expect(fixture.lifecycle.getTender('user-A', 'T1')?.revision).toBe(8);
    expect(fixture.lifecycle.findAnnotation('user-A', 'A1')).toBeUndefined();

    await client.importAnnotations({
      items: [
        { tenderId: 'T1', sourceLocalId: 'note-1', body: '  导入一  ', createdAt: '2026-12-25T10:00:00+08:00' },
        { tenderId: 'T2', sourceLocalId: 'note-2', body: '导入二', createdAt: '2026-12-25T10:00:00.000Z' },
      ],
    }, { idempotencyKey: 'import-key' });
    // Per-tender revisions only; top-level revision=99 is never written to any row.
    expect(fixture.lifecycle.getTender('user-A', 'T1')?.revision).toBe(21);
    expect(fixture.lifecycle.getTender('user-A', 'T2')?.revision).toBe(31);
    expect(fixture.lifecycle.getTender('user-A', 'T1')?.revision).not.toBe(99);
    expect(fixture.lifecycle.getTender('user-A', 'T2')?.revision).not.toBe(99);
    expect(fixture.lifecycle.findAnnotation('user-A', 'ann-i1')?.body).toBe('导入一');
    expect(fixture.lifecycle.findAnnotation('user-A', 'ann-i2')?.tenderId).toBe('T2');
  });

  it('missing If-Match header is forwarded as-is (server decides 428); cache-miss parent still forwards without local 404/428 fabrication', async () => {
    const fixture = createFixture();
    await fixture.ready();
    seedTender(fixture);
    fixture.setHandler((call) => {
      if (call.method === 'PATCH' && call.path === '/v1/annotations/A-missing') {
        expect(call.headers.get('if-match')).toBeNull();
        return json(annotationFixture({ id: 'A-missing', body: '好' }));
      }
      if (call.method === 'PATCH' && call.path === '/v1/annotations/A1') {
        expect(call.headers.get('if-match')).toBeNull();
        return json({ error: { code: 'PRECONDITION_REQUIRED', message: '缺少 If-Match 请求头' } }, 428);
      }
      return undefined;
    });
    // A-missing is not in radar_annotation_cache: main must not fabricate 404/409/428.
    const unknownParent = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'PATCH', path: '/v1/annotations/A-missing', action: 'annotation.update', json: { body: '好' },
      idempotencyKey: 'k-no-parent',
    });
    expect(unknownParent).toMatchObject({ ok: true });

    seedTender(fixture, 'user-A', tenderFixture({ id: 'T1', revision: 9 }));
    fixture.lifecycle.replaceTenderAnnotations('user-A', 'T1', [annotationFixture({ id: 'A1' })], { tenderRevision: 9, complete: true });
    fixture.calls.length = 0;
    const missingHeader = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'PATCH', path: '/v1/annotations/A1', action: 'annotation.update', json: { body: '好' },
      idempotencyKey: 'k-missing-header',
    });
    expect(missingHeader).toMatchObject({ ok: false, error: { code: 'PRECONDITION_REQUIRED' } });
    expect(fixture.calls.filter((call) => call.method === 'PATCH')).toHaveLength(1);
    expect(fixture.calls.filter((call) => call.method === 'PATCH')[0]!.headers.get('if-match')).toBeNull();
  });
});

describe('P1-4 conflicts, 403 action scope and write no-retry', () => {
  it('409/428 merges current, clears detail_revision, auto-refreshes detail at most once without If-None-Match, and never replays the write', async () => {
    const fixture = createFixture();
    await fixture.ready();
    fixture.lifecycle.ensureSyncState('user-A');
    fixture.lifecycle.upsertTenderFromDetail('user-A', tenderFixture({ revision: 9 }));
    fixture.lifecycle.replaceTenderAnnotations('user-A', 'T1', [annotationFixture({ id: 'A1' })], { tenderRevision: 9, complete: true });
    expect(fixture.lifecycle.canUseDetail304('user-A', 'T1')).toBe(true);

    let mode: 'conflict' | 'precondition' = 'conflict';
    fixture.setHandler((call) => {
      if (call.method === 'PATCH' && call.path === '/v1/annotations/A1') {
        if (mode === 'conflict') {
          return json({ error: { code: 'REVISION_CONFLICT', message: '商机已被更新', current: fullCurrent({ revision: 20 }) } }, 409);
        }
        return json({ error: { code: 'PRECONDITION_REQUIRED', message: '缺少 If-Match 请求头' } }, 428);
      }
      if (call.method === 'GET' && call.path === '/v1/tenders/T1') {
        return json(tenderFixture({ revision: mode === 'conflict' ? 20 : 21 }));
      }
      return undefined;
    });

    const conflict = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'PATCH', path: '/v1/annotations/A1', action: 'annotation.update', json: { body: '新版' },
      headers: { 'If-Match': 'W/"9"' }, idempotencyKey: 'conflict-key',
    });
    expect(conflict).toMatchObject({ ok: false, error: { code: 'REVISION_CONFLICT' } });
    expect((conflict as Extract<ConnectorRequestResult, { ok: false }>).error.current).toMatchObject({ revision: 20 });
    // Write exactly once; auto detail refresh at most once and never conditional.
    expect(fixture.calls.filter((call) => call.method === 'PATCH')).toHaveLength(1);
    const detailGets = fixture.calls.filter((call) => call.method === 'GET' && call.path === '/v1/tenders/T1');
    expect(detailGets).toHaveLength(1);
    expect(detailGets[0]!.headers.get('if-none-match')).toBeNull();
    expect(fixture.lifecycle.getTender('user-A', 'T1')?.revision).toBe(20);
    expect(fixture.lifecycle.getTender('user-A', 'T1')?.detailRevision).toBe(20);

    fixture.calls.length = 0;
    mode = 'precondition';
    const precondition = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'PATCH', path: '/v1/annotations/A1', action: 'annotation.update', json: { body: '新版' },
      idempotencyKey: 'precondition-key',
    });
    expect(precondition).toMatchObject({ ok: false, error: { code: 'PRECONDITION_REQUIRED' } });
    expect(fixture.calls.filter((call) => call.method === 'PATCH')).toHaveLength(1);
    expect(fixture.calls.filter((call) => call.method === 'GET' && call.path === '/v1/tenders/T1')).toHaveLength(1);
    expect(fixture.calls.filter((call) => call.method === 'PATCH').length).toBe(1);
    expect(fixture.lifecycle.getTender('user-A', 'T1')?.detailRevision).toBe(21);
  });

  it('write 403 stays action-level (cache/syncToken untouched, no retry); write 500/429 is exactly one HTTP attempt', async () => {
    const fixture = createFixture();
    await fixture.ready();
    seedTender(fixture);
    fixture.lifecycle.commitSyncToken('user-A', 'tok-keep', { full: true });
    fixture.lifecycle.replaceTenderAnnotations('user-A', 'T1', [annotationFixture({ id: 'A1' })], { tenderRevision: 5, complete: true });

    fixture.setHandler((call) => {
      if (call.method === 'POST' && call.path === '/v1/tenders/T1/annotations') {
        return json({ error: { code: 'FORBIDDEN', message: '当前账号无权修改这条批注' } }, 403);
      }
      return undefined;
    });
    const forbidden = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T1/annotations', action: 'annotation.create',
      json: { body: '批注', visibility: 'team' }, headers: { 'If-Match': 'W/"5"' }, idempotencyKey: 'forbid-key',
    });
    expect(forbidden).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
    // Read-403 cleanup branch must NOT run for a write 403.
    expect(tableCount(fixture, 'radar_tender')).toBe(1);
    expect(tableCount(fixture, 'radar_annotation_cache')).toBe(1);
    expect(fixture.lifecycle.getSyncState('user-A')?.syncToken).toBe('tok-keep');
    expect(tableCount(fixture, 'radar_annotation_state')).toBe(1);
    expect(fixture.calls.filter((call) => call.method === 'POST')).toHaveLength(1);

    fixture.calls.length = 0;
    fixture.setHandler(() => json({ error: { code: 'INTERNAL_ERROR', message: 'boom' } }, 500));
    const failed = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T1/annotations', action: 'annotation.create',
      json: { body: '批注', visibility: 'team' }, headers: { 'If-Match': 'W/"5"' }, idempotencyKey: 'server-error-key',
    });
    expect(failed).toMatchObject({ ok: false });
    expect(fixture.calls.filter((call) => call.method === 'POST')).toHaveLength(1);

    fixture.calls.length = 0;
    fixture.setHandler(() => json({ error: { code: 'RATE_LIMITED', message: 'slow down' } }, 429));
    const limited = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T1/annotations', action: 'annotation.create',
      json: { body: '批注', visibility: 'team' }, headers: { 'If-Match': 'W/"5"' }, idempotencyKey: 'rate-key',
    });
    expect(limited).toMatchObject({ ok: false });
    expect(fixture.calls.filter((call) => call.method === 'POST')).toHaveLength(1);
  });
});

describe('P1-4 read 403 cleanup, cache completeness, pagination and drafts', () => {
  it('GET annotations 403 clears metadata cache + sync token (keeps login state) while pagination cursor never writes syncToken; drafts survive cache rebuild', async () => {
    const fixture = createFixture();
    await fixture.ready();
    seedTender(fixture);
    fixture.lifecycle.commitSyncToken('user-A', 'tok-old', { full: true });
    fixture.lifecycle.replaceTenderAnnotations('user-A', 'T1', [annotationFixture({ id: 'A1' })], { tenderRevision: 5, complete: true });
    fixture.lifecycle.writeRemoved('user-A', { id: 'T1', reason: 'deleted', revision: 6 });
    fixture.lifecycle.upsertAttachmentIndex('user-A', {
      tenderId: 'T1', attachmentId: 'att1', attachmentsVersion: 1, path: 'radar-cache/accounts/user-A/attachments/T1/v1/att1.pdf',
      name: 'a.pdf', contentType: 'application/pdf', sizeBytes: 10, downloadedAt: 1, lastAccessAt: 1, superseded: false, archivedOwner: false,
    });
    const saved = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.annotation.draft.save', {
      tenderId: 'T1', draft: { body: '重建也要在', updatedAt: '2026-12-25T10:00:00Z', baseRevision: 5 },
    });
    expect(saved).toMatchObject({ ok: true });

    fixture.setHandler((call) => {
      if (call.method === 'GET' && call.path === '/v1/tenders/T1/annotations') {
        return json({ error: { code: 'FORBIDDEN', message: '无权限' } }, 403);
      }
      return undefined;
    });
    const denied = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'GET', path: '/v1/tenders/T1/annotations', query: { limit: 100, cursor: 'c2' },
    });
    expect(denied).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
    const getCall = fixture.calls.find((call) => call.path === '/v1/tenders/T1/annotations');
    expect(getCall?.query.get('limit')).toBe('100');
    expect(getCall?.query.get('cursor')).toBe('c2');
    expect(tableCount(fixture, 'radar_tender')).toBe(0);
    expect(tableCount(fixture, 'radar_annotation_cache')).toBe(0);
    expect(tableCount(fixture, 'radar_annotation_state')).toBe(0);
    expect(tableCount(fixture, 'radar_tender_removed')).toBe(0);
    expect(tableCount(fixture, 'radar_attachment_cache')).toBe(0);
    const state = fixture.lifecycle.getSyncState('user-A');
    expect(state?.syncToken).toBeNull();
    expect(state?.rebuilding).toBe(1);
    expect(state?.lastErrorCode).toBe('FORBIDDEN');
    // Account identity / login route is untouched by a read 403.
    expect(fixture.platform.resolveAccount()).toEqual({ state: 'confirmed', accountKey: 'user-A' });
    const loaded = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.load', {});
    expect((loaded as { data: { annotationDrafts: Record<string, { body: string }> } }).data.annotationDrafts.T1?.body).toBe('重建也要在');

    // Cache rebuild (beginFullSync) must not touch personal drafts either.
    fixture.lifecycle.beginFullSync('user-A');
    const afterRebuild = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.load', {});
    expect((afterRebuild as { data: { annotationDrafts: Record<string, { body: string }> } }).data.annotationDrafts.T1?.body).toBe('重建也要在');

    // Pagination GET on annotations never writes syncToken.
    fixture.lifecycle.commitSyncToken('user-A', 'tok-stay', { full: true });
    fixture.setHandler((call) => call.method === 'GET' && call.path === '/v1/tenders/T1/annotations'
      ? json({ items: [annotationFixture({ id: 'A-page' })], page: { hasMore: false } })
      : undefined);
    const listed = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'GET', path: '/v1/tenders/T1/annotations', query: { limit: 100, cursor: 'next-page' },
    });
    expect(listed).toMatchObject({ ok: true });
    expect(fixture.lifecycle.getSyncState('user-A')?.syncToken).toBe('tok-stay');
  });

  it('cache completeness: complete load stores tender_revision, truncated/partial load leaves tender_revision NULL; empty complete list still records state', async () => {
    const fixture = createFixture();
    await fixture.ready();
    const service = fixture.lifecycle;
    expect(service.replaceTenderAnnotations('user-A', 'T1', [], { tenderRevision: 5, complete: true }))
      .toMatchObject({ complete: true, tenderRevision: 5 });
    expect(service.getAnnotationState('user-A', 'T1')).toMatchObject({ complete: true, tenderRevision: 5 });
    expect(service.listAnnotations('user-A', 'T1')).toEqual([]);

    const partial = service.replaceTenderAnnotations('user-A', 'T1', [annotationFixture({ id: 'A1' })], { tenderRevision: 5, complete: false });
    expect(partial).toMatchObject({ complete: false, tenderRevision: null });
    expect(service.listAnnotations('user-A', 'T1')[0]?.tenderRevision).toBeNull();
    expect(service.getAnnotationState('user-A', 'T1')).toMatchObject({ complete: false, tenderRevision: null });

    const complete = service.replaceTenderAnnotations('user-A', 'T1', [annotationFixture({ id: 'A1' })], { tenderRevision: 6, complete: true });
    expect(complete).toMatchObject({ complete: true, tenderRevision: 6 });
    expect(service.listAnnotations('user-A', 'T1')[0]?.tenderRevision).toBe(6);

    // Local action round-trip exposes state + items without leaking account_key.
    const read = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.annotation.cache.get', { tenderId: 'T1' });
    expect(read).toMatchObject({ ok: true, data: { state: { complete: true, tenderRevision: 6 } } });
    expect(JSON.stringify(read)).not.toContain('accountKey');
  });
});

describe('P1-4 drafts, limits, migration copy and old-server capability gating', () => {
  it('draft save/load/delete, trim boundary, 20k emoji, privacy/illegal rejection keeps old value, 1000 cap', async () => {
    const fixture = createFixture();
    await fixture.ready();
    const save = (tenderId: unknown, draft: unknown) => fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.annotation.draft.save', { tenderId, draft });
    const loadDrafts = async () => {
      const loaded = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.load', {});
      return (loaded as { data: { annotationDrafts: Record<string, Record<string, unknown>> } }).data.annotationDrafts;
    };

    const emoji = '😀'.repeat(20_000);
    expect(await save('T1', { body: `  ${emoji}  `, updatedAt: '2026-12-25T10:00:00Z', baseRevision: 5, annotationId: 'A1' })).toMatchObject({ ok: true });
    let drafts = await loadDrafts();
    expect(drafts.T1).toEqual({ annotationId: 'A1', body: emoji, updatedAt: '2026-12-25T10:00:00Z', baseRevision: 5 });
    // Illegal/contact drafts are rejected without changing the previous value.
    expect(await save('T1', { body: '电话 13800138000', updatedAt: '2026-12-25T10:00:00Z', baseRevision: 5 }))
      .toMatchObject({ ok: false, error: { code: 'CONTACT_DATA_DENIED' } });
    expect(drafts.T1?.body).toBe(emoji);
    expect(await save('T1', { body: '😀'.repeat(20_001), updatedAt: '2026-12-25T10:00:00Z', baseRevision: 5 }))
      .toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
    expect(await save('T1', { body: 'ok', updatedAt: 'not-a-date', baseRevision: 5 }))
      .toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
    expect(await save('T1', { body: 'ok', updatedAt: '2026-12-25T10:00:00Z', baseRevision: -1 }))
      .toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
    expect(await save('../bad', { body: 'ok', updatedAt: '2026-12-25T10:00:00Z', baseRevision: 0 }))
      .toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
    drafts = await loadDrafts();
    expect(drafts.T1?.body).toBe(emoji);
    // Whitespace-only save deletes the draft key (trim-first semantics).
    expect(await save('T1', { body: '   ', updatedAt: '2026-12-25T10:00:00Z', baseRevision: 5 })).toMatchObject({ ok: true });
    expect(await loadDrafts()).toEqual({});
    // Publish success path deletes draft.
    expect(await save('T2', { body: '发布前草稿', updatedAt: '2026-12-25T10:00:00Z', baseRevision: 1 })).toMatchObject({ ok: true });
    expect(await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.annotation.draft.delete', { tenderId: 'T2' })).toMatchObject({ ok: true });
    expect(await loadDrafts()).toEqual({});

    // 1000-draft cap rejects a new key and keeps previous drafts.
    const full: Record<string, unknown> = {};
    for (let index = 0; index < 1000; index += 1) {
      full[`T-${index}`] = { body: `草稿${index}`, updatedAt: '2026-12-25T10:00:00Z', baseRevision: 0 };
    }
    await fixture.agentData.write('tender-radar', 'personal/accounts/user-A/store.json', JSON.stringify({ manual: [], overlays: {}, annotationDrafts: full }), PRINCIPAL);
    expect(await save('T-overflow', { body: '溢出', updatedAt: '2026-12-25T10:00:00Z', baseRevision: 0 }))
      .toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
    const kept = await loadDrafts();
    expect(Object.keys(kept)).toHaveLength(1000);
    expect(kept['T-overflow']).toBeUndefined();
  });

  it('migration copy copies old-bucket data to the account bucket only (no import request) and localOnly leaves old bucket untouched', async () => {
    const fixture = createFixture();
    await fixture.ready();
    const oldStore = {
      manual: [{
        kind: 'private', id: 'M1', title: '本机商机', region: '深圳', category: '直饮水',
        createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', attachments: [], timeline: [],
      }],
      shared: [],
      overlays: { T1: [{ id: 'note-1', tenderId: 'T1', text: '本机批注', createdAt: '2026-12-24T10:00:00Z', basedOn: 0 }] },
      isolatedSessions: [],
      annotationDrafts: { T1: { body: '本机草稿', updatedAt: '2026-12-24T10:00:00Z', baseRevision: 1 } },
      privacy: { privateModelAllowed: false, personalContextAllowed: false },
      privacyRevision: 2,
      privacyState: 'active',
    };
    const oldPath = join(fixture.base, 'agent-data', 'tender-radar', 'user-1', 'personal', 'store.json');
    await fixture.agentData.write('tender-radar', 'personal/store.json', JSON.stringify(oldStore), PRINCIPAL);
    const oldBytes = readFileSync(oldPath, 'utf8');
    const status = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.migration.status', {});
    expect(status).toMatchObject({ ok: true, data: { needed: true, counts: { notes: 1, manual: 1, drafts: 1 } } });
    const copied = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.migration.copy', {});
    expect(copied).toMatchObject({ ok: true });
    // Copy is local-only: zero HTTP requests (no annotation import sent).
    expect(fixture.calls).toHaveLength(0);
    expect(readFileSync(oldPath, 'utf8')).toBe(oldBytes);
    const accountPath = join(fixture.base, 'agent-data', 'tender-radar', 'user-1', 'personal', 'accounts', 'user-A', 'store.json');
    const account = JSON.parse(readFileSync(accountPath, 'utf8')) as Record<string, unknown>;
    expect(Object.keys(account).sort()).toEqual(['annotationDrafts', 'manual', 'overlays']);
    expect((account.annotationDrafts as Record<string, { body: string }>).T1?.body).toBe('本机草稿');
    expect(await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.migration.status', {}))
      .toMatchObject({ ok: true, data: { needed: false } });

    // Local-only on another fresh account bucket keeps old data untouched and writes no account file.
    const fixture2 = createFixture();
    await fixture2.ready();
    await fixture2.agentData.write('tender-radar', 'personal/store.json', JSON.stringify(oldStore), PRINCIPAL);
    const oldBytes2 = readFileSync(join(fixture2.base, 'agent-data', 'tender-radar', 'user-1', 'personal', 'store.json'), 'utf8');
    const localOnly = await fixture2.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.migration.local_only', {});
    expect(localOnly, JSON.stringify(localOnly)).toMatchObject({ ok: true });
    expect(readFileSync(join(fixture2.base, 'agent-data', 'tender-radar', 'user-1', 'personal', 'store.json'), 'utf8')).toBe(oldBytes2);
    expect(await fixture2.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.migration.status', {}))
      .toMatchObject({ ok: true, data: { needed: false } });
  });

  it('B10 migration copy refuses to merge >1000 drafts and never overwrites existing account drafts; <=1000 merges account-first', async () => {
    const makeDraft = (label: string) => ({ body: `草稿-${label}`, updatedAt: '2026-12-25T10:00:00Z', baseRevision: 0 });
    const fixture = createFixture();
    await fixture.ready();
    const accountDrafts: Record<string, unknown> = {};
    for (let index = 0; index < 800; index += 1) accountDrafts[`acc-${index}`] = makeDraft(`acc-${index}`);
    const accountPath = join(fixture.base, 'agent-data', 'tender-radar', 'user-1', 'personal', 'accounts', 'user-A', 'store.json');
    await fixture.agentData.write('tender-radar', 'personal/accounts/user-A/store.json', JSON.stringify({ manual: [], overlays: {}, annotationDrafts: accountDrafts }), PRINCIPAL);
    const oldDrafts: Record<string, unknown> = {};
    for (let index = 0; index < 500; index += 1) oldDrafts[`old-${index}`] = makeDraft(`old-${index}`);
    const oldPath = join(fixture.base, 'agent-data', 'tender-radar', 'user-1', 'personal', 'store.json');
    await fixture.agentData.write('tender-radar', 'personal/store.json', JSON.stringify({
      manual: [], shared: [], overlays: {}, isolatedSessions: [], annotationDrafts: oldDrafts,
      privacy: { privateModelAllowed: false, personalContextAllowed: false }, privacyRevision: 0, privacyState: 'active',
    }), PRINCIPAL);
    const accountBytes = readFileSync(accountPath, 'utf8');
    const oldBytes = readFileSync(oldPath, 'utf8');
    const refused = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.migration.copy', {});
    expect(refused).toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
    expect(readFileSync(accountPath, 'utf8')).toBe(accountBytes);
    expect(readFileSync(oldPath, 'utf8')).toBe(oldBytes);
    // <=1000: account drafts stay, old drafts fill remaining slots, no loss.
    const oldSmall: Record<string, unknown> = {};
    for (let index = 0; index < 150; index += 1) oldSmall[`old-${index}`] = makeDraft(`old-${index}`);
    await fixture.agentData.write('tender-radar', 'personal/store.json', JSON.stringify({
      manual: [], shared: [], overlays: {}, isolatedSessions: [], annotationDrafts: oldSmall,
      privacy: { privateModelAllowed: false, personalContextAllowed: false }, privacyRevision: 0, privacyState: 'active',
    }), PRINCIPAL);
    expect(await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.migration.copy', {})).toMatchObject({ ok: true });
    const loaded = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.load', {});
    const drafts = (loaded as { data: { annotationDrafts: Record<string, unknown> } }).data.annotationDrafts;
    expect(Object.keys(drafts)).toHaveLength(950);
    expect(drafts['acc-0']).toBeDefined();
    expect(drafts['acc-799']).toBeDefined();
    expect(drafts['old-149']).toBeDefined();
  });

  it('B1 read 403 attachment cleanup failure keeps index+bytes retryable and reports error; retry clears; non-tender service is ignored', async () => {
    const fixture = createFixture();
    await fixture.ready();
    const cache = new TenderRadarAttachmentCache({
      agentData: fixture.agentData, lifecycle: fixture.lifecycle,
      resolveAccount: () => ({ state: 'confirmed', accountKey: 'user-A' }),
    });
    fixture.lifecycle.setAttachmentCleaner(async (accountKey, tenderId, reason) => {
      if (tenderId) return { ok: false, failedCount: 1, failureCodes: { UNEXPECTED: 1 } };
      try {
        await cache.clearAccountAttachments(accountKey, PRINCIPAL, reason ?? 'forbidden');
        return { ok: true };
      } catch (error) {
        const code = typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : 'ATTACHMENT_CLEANUP_FAILED';
        return { ok: false, failedCount: 1, failureCodes: { [code]: 1 } };
      }
    });
    seedTender(fixture);
    expect(await cache.writeAttachment(PRINCIPAL, { id: 'T1', version: 1, attachmentsVersion: 1, archiveState: 'active' }, 'att1', 'a.pdf', new Uint8Array([1, 2, 3])))
      .toMatchObject({ ok: true });
    const index = fixture.lifecycle.getAttachmentIndex('user-A', 'T1', 'att1', 1)!;
    fixture.lifecycle.replaceTenderAnnotations('user-A', 'T1', [annotationFixture({ id: 'A1' })], { tenderRevision: 5, complete: true });
    fixture.lifecycle.commitSyncToken('user-A', 'tok-403', { full: true });
    const spy = vi.spyOn(fixture.agentData, 'delete').mockResolvedValueOnce({ ok: false, error: { code: 'EACCES', message: 'denied' } });
    await handleRadarReadForbidden(fixture.runtime, { serviceId: 'tender-radar', code: 'FORBIDDEN' });
    expect(fixture.lifecycle.getTender('user-A', 'T1')).toBeUndefined();
    expect(fixture.lifecycle.listAnnotations('user-A', 'T1')).toEqual([]);
    expect(fixture.lifecycle.getAnnotationState('user-A', 'T1')).toBeUndefined();
    // Byte delete failed: index + bytes retained for retry, failure reported (not swallowed).
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T1')).toHaveLength(1);
    expect(await fixture.agentData.read('tender-radar', index.path, PRINCIPAL)).toMatchObject({ ok: true });
    expect(fixture.cleanupErrors.at(-1)).toMatchObject({ reason: 'attachment-cleanup-failed', code: 'EACCES', count: 1 });
    expect(fixture.lifecycle.getSyncState('user-A')?.syncToken).toBeNull();
    expect(fixture.lifecycle.getSyncState('user-A')?.lastErrorCode).toBe('FORBIDDEN');
    expect(fixture.platform.resolveAccount()).toEqual({ state: 'confirmed', accountKey: 'user-A' });
    spy.mockRestore();
    await handleRadarReadForbidden(fixture.runtime, { serviceId: 'tender-radar', code: 'FORBIDDEN' });
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T1')).toEqual([]);
    expect(await fixture.agentData.read('tender-radar', index.path, PRINCIPAL)).toMatchObject({ ok: false });

    // Non tender-radar service 403 must not clear radar metadata/index.
    seedTender(fixture, 'user-A', tenderFixture({ id: 'T2', revision: 3, title: '二号商机' }));
    fixture.lifecycle.upsertAttachmentIndex('user-A', {
      tenderId: 'T2', attachmentId: 'b1', attachmentsVersion: 1, path: 'radar-cache/accounts/user-A/attachments/T2/v1/b1.pdf',
      name: 'b.pdf', contentType: 'application/pdf', sizeBytes: 1, downloadedAt: 1, lastAccessAt: 1, superseded: false, archivedOwner: false,
    });
    fixture.lifecycle.commitSyncToken('user-A', 'tok-stay', { full: true });
    await handleRadarReadForbidden(fixture.runtime, { serviceId: 'other-service', code: 'FORBIDDEN' });
    expect(fixture.lifecycle.getTender('user-A', 'T2')).toBeDefined();
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T2')).toHaveLength(1);
    expect(fixture.lifecycle.getSyncState('user-A')?.syncToken).toBe('tok-stay');
  });

  it('B2 annotation TENDER_DELETED uses shared delete helper (tombstone + caches + attachment cleanup + event current/deleted) with one request', async () => {
    const fixture = createFixture();
    await fixture.ready();
    seedTender(fixture);
    fixture.lifecycle.replaceTenderAnnotations('user-A', 'T1', [annotationFixture({ id: 'A1' })], { tenderRevision: 5, complete: true });
    fixture.lifecycle.upsertAttachmentIndex('user-A', {
      tenderId: 'T1', attachmentId: 'att1', attachmentsVersion: 1, path: 'radar-cache/accounts/user-A/attachments/T1/v1/att1.pdf',
      name: 'a.pdf', contentType: 'application/pdf', sizeBytes: 1, downloadedAt: 1, lastAccessAt: 1, superseded: false, archivedOwner: false,
    });
    const cleanerCalls: Array<[string, string | undefined, string | undefined]> = [];
    fixture.lifecycle.setAttachmentCleaner((accountKey, tenderId, reason) => {
      cleanerCalls.push([accountKey, tenderId, reason]);
      if (tenderId) fixture.lifecycle.deleteTenderAttachmentIndex(accountKey, tenderId);
      return { ok: true };
    });
    fixture.setHandler((call) => call.method === 'POST' && call.path === '/v1/tenders/T1/annotations'
      ? json({ error: { code: 'TENDER_DELETED', message: 'gone', current: fullCurrent({ revision: 20, deletedAt: '2026-12-25T12:00:00+08:00' }) } }, 409)
      : undefined);
    fixture.events.length = 0;
    fixture.calls.length = 0;
    const result = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T1/annotations', action: 'annotation.create',
      json: { body: '批注', visibility: 'team' }, headers: { 'If-Match': 'W/"5"' }, idempotencyKey: 'deleted-key',
    });
    expect(result).toMatchObject({ ok: false, error: { code: 'TENDER_DELETED' } });
    expect((result as Extract<ConnectorRequestResult, { ok: false }>).error.current).toMatchObject({ revision: 20 });
    expect(fixture.calls.filter((call) => call.method === 'POST')).toHaveLength(1);
    expect(fixture.lifecycle.getTender('user-A', 'T1')).toBeUndefined();
    expect(fixture.lifecycle.getRemoved('user-A', 'T1')).toMatchObject({ reason: 'deleted', revision: 20 });
    expect(fixture.lifecycle.listAnnotations('user-A', 'T1')).toEqual([]);
    expect(fixture.lifecycle.getAnnotationState('user-A', 'T1')).toBeUndefined();
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T1')).toEqual([]);
    expect(cleanerCalls.at(-1)).toEqual(['user-A', 'T1', 'deleted']);
    const event = [...fixture.events].reverse().find((entry) => entry.tenderId === 'T1' && entry.deleted === true);
    expect(event).toMatchObject({ tenderId: 'T1', revision: 20, deleted: true, code: 'TENDER_DELETED' });
    expect((event?.current as { revision?: number } | undefined)?.revision).toBe(20);
  });

  it('B2 annotation REVISION_CONFLICT merges claim/followUp from current and event carries current; no write replay', async () => {
    const fixture = createFixture();
    await fixture.ready();
    fixture.lifecycle.ensureSyncState('user-A');
    fixture.lifecycle.upsertTenderFromDetail('user-A', tenderFixture({
      revision: 5,
      claim: { userId: 'u1', userName: '旧名', claimedAt: '2026-12-20T00:00:00+08:00' },
      followUp: { status: 'new', ownerUserId: 'u1', ownerName: '旧名', updatedAt: '2026-12-20T00:00:00+08:00' },
    }));
    fixture.lifecycle.replaceTenderAnnotations('user-A', 'T1', [annotationFixture({ id: 'A1' })], { tenderRevision: 5, complete: true });
    fixture.setHandler((call) => {
      if (call.method === 'PATCH' && call.path === '/v1/annotations/A1') {
        return json({ error: { code: 'REVISION_CONFLICT', message: 'stale', current: fullCurrent({ revision: 21, claimedBy: 'u2', followUpStatus: 'following' }) } }, 409);
      }
      return undefined;
    });
    fixture.events.length = 0;
    fixture.calls.length = 0;
    const result = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'PATCH', path: '/v1/annotations/A1', action: 'annotation.update', json: { body: '改' },
      headers: { 'If-Match': 'W/"5"' }, idempotencyKey: 'conflict-claim',
    });
    expect(result).toMatchObject({ ok: false, error: { code: 'REVISION_CONFLICT' } });
    expect(fixture.calls.filter((call) => call.method === 'PATCH')).toHaveLength(1);
    const detailGets = fixture.calls.filter((call) => call.method === 'GET' && call.path === '/v1/tenders/T1');
    expect(detailGets).toHaveLength(1);
    expect(detailGets[0]!.headers.get('if-none-match')).toBeNull();
    const row = fixture.lifecycle.getTender('user-A', 'T1')!;
    const payload = row.payload as { claim?: { userId?: string }; followUp?: { status?: string; ownerUserId?: string } };
    expect(payload.claim).toMatchObject({ userId: 'u2' });
    expect(payload.followUp).toMatchObject({ status: 'following', ownerUserId: 'u2' });
    const event = [...fixture.events].reverse().find((entry) => entry.reason === 'conflict-current');
    expect(event).toMatchObject({ tenderId: 'T1', revision: 21 });
    expect((event?.current as { id?: string; revision?: number } | undefined)).toMatchObject({ id: 'T1', revision: 21 });
  });

  it('B9 annotation delete success updates complete annotation_state tender_revision (and keeps rows coherent); create/update monotonic', async () => {
    const fixture = createFixture();
    await fixture.ready();
    seedTender(fixture);
    fixture.lifecycle.replaceTenderAnnotations('user-A', 'T1', [annotationFixture({ id: 'A1' }), annotationFixture({ id: 'A2' })], { tenderRevision: 5, complete: true });
    fixture.setHandler((call) => call.method === 'DELETE' && call.path === '/v1/annotations/A1'
      ? json({ id: 'A1', deletedAt: '2026-12-25T12:00:00+08:00', revision: 9 })
      : undefined);
    const result = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'DELETE', path: '/v1/annotations/A1', action: 'annotation.delete',
      headers: { 'If-Match': 'W/"5"' }, idempotencyKey: 'delete-state-key',
    });
    expect(result).toMatchObject({ ok: true });
    expect(fixture.lifecycle.getAnnotationState('user-A', 'T1')).toMatchObject({ complete: true, tenderRevision: 9 });
    expect(fixture.lifecycle.listAnnotations('user-A', 'T1').map((row) => row.tenderRevision)).toEqual([9]);
    expect(fixture.lifecycle.listAnnotations('user-A', 'T1').map((row) => row.id)).toEqual(['A2']);
    // Replayed lower revision must not lower complete state or cached rows.
    fixture.lifecycle.applyAnnotationWrite('user-A', 'T1', annotationFixture({ id: 'A3' }), 7);
    expect(fixture.lifecycle.getAnnotationState('user-A', 'T1')).toMatchObject({ complete: true, tenderRevision: 9 });
    expect(fixture.lifecycle.findAnnotation('user-A', 'A3')?.tenderRevision).toBe(9);
  });

  it('old-server/per-bit capabilities gate annotation writes with zero HTTP requests (annotations=false / writeIdempotency=false)', async () => {
    const fixture = createFixture();
    await fixture.ready();
    const probe = new RadarCapabilityProbe({ fetchImpl: vi.fn(async () => json({
      userId: 'u1', displayName: '张三', tenantId: 't1', roles: ['sales'],
      capabilities: { lifecycle: true, delta: true, annotations: false, writeIdempotency: true },
    })) as unknown as typeof fetch });
    fixture.runtime.radarCapabilities = probe;
    await probe.probe({ accountKey: 'user-A', baseUrl: API_BASE, token: FIXTURE_CREDENTIAL });
    fixture.fetchImpl.mockClear();
    const blocked = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T1/annotations', action: 'annotation.create',
      json: { body: '批注', visibility: 'team' }, headers: { 'If-Match': 'W/"5"' }, idempotencyKey: 'cap-key',
    });
    expect(blocked).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
    expect(fixture.fetchImpl).not.toHaveBeenCalled();

    const probe2 = new RadarCapabilityProbe({ fetchImpl: vi.fn(async () => json({
      userId: 'u1', displayName: '张三', tenantId: 't1', roles: ['sales'],
      capabilities: { lifecycle: true, delta: true, annotations: true, writeIdempotency: false },
    })) as unknown as typeof fetch });
    fixture.runtime.radarCapabilities = probe2;
    await probe2.probe({ accountKey: 'user-A', baseUrl: API_BASE, token: FIXTURE_CREDENTIAL });
    fixture.fetchImpl.mockClear();
    const noKey = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T1/annotations', action: 'annotation.create',
      json: { body: '批注', visibility: 'team' }, headers: { 'If-Match': 'W/"5"' }, idempotencyKey: 'cap-key-2',
    });
    expect(noKey).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
    expect(fixture.fetchImpl).not.toHaveBeenCalled();
  });
});

describe('P1-4 R2 review — B13 auto-refresh 404 tombstone and B15 legacy 403 guard', () => {
  it('B13 annotation conflict auto detail refresh 404 becomes tombstone (row/cache/attachment cleanup + deleted event)', async () => {
    const fixture = createFixture();
    await fixture.ready();
    seedTender(fixture);
    fixture.lifecycle.replaceTenderAnnotations('user-A', 'T1', [annotationFixture({ id: 'A1' })], { tenderRevision: 5, complete: true });
    fixture.lifecycle.upsertAttachmentIndex('user-A', {
      tenderId: 'T1', attachmentId: 'att1', attachmentsVersion: 1, path: 'radar-cache/accounts/user-A/attachments/T1/v1/att1.pdf',
      name: 'a.pdf', contentType: 'application/pdf', sizeBytes: 1, downloadedAt: 1, lastAccessAt: 1, superseded: false, archivedOwner: false,
    });
    fixture.setHandler((call) => {
      if (call.method === 'PATCH' && call.path === '/v1/annotations/A1') {
        return json({ error: { code: 'REVISION_CONFLICT', message: 'stale', current: fullCurrent({ revision: 21 }) } }, 409);
      }
      if (call.method === 'GET' && call.path === '/v1/tenders/T1') {
        return json({ error: { code: 'NOT_FOUND', message: 'gone' } }, 404);
      }
      return undefined;
    });
    fixture.events.length = 0;
    fixture.calls.length = 0;
    const result = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'PATCH', path: '/v1/annotations/A1', action: 'annotation.update', json: { body: '改' },
      headers: { 'If-Match': 'W/"5"' }, idempotencyKey: 'auto-404-key',
    });
    expect(result).toMatchObject({ ok: false, error: { code: 'TENDER_DELETED' } });
    expect((result as { error?: { current?: { deletedAt?: string | null } } }).error?.current?.deletedAt).toBeTruthy();
    expect(fixture.calls.filter((call) => call.method === 'PATCH')).toHaveLength(1);
    expect(fixture.calls.filter((call) => call.method === 'GET' && call.path === '/v1/tenders/T1')).toHaveLength(1);
    expect(fixture.lifecycle.getTender('user-A', 'T1')).toBeUndefined();
    expect(fixture.lifecycle.getRemoved('user-A', 'T1')).toMatchObject({ reason: 'deleted' });
    expect(fixture.lifecycle.listAnnotations('user-A', 'T1')).toEqual([]);
    expect(fixture.lifecycle.getAnnotationState('user-A', 'T1')).toBeUndefined();
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T1')).toEqual([]);
    const deletedEvent = [...fixture.events].reverse().find((entry) => entry.tenderId === 'T1' && entry.deleted === true);
    expect(deletedEvent).toBeDefined();
  });

  it('B13 applyConflictCurrent already deleted current skips the extra detail refresh GET', async () => {
    const fixture = createFixture();
    await fixture.ready();
    seedTender(fixture);
    fixture.setHandler((call) => call.method === 'PATCH' && call.path === '/v1/annotations/A1'
      ? json({ error: { code: 'REVISION_CONFLICT', message: 'deleted', current: fullCurrent({ revision: 22, deletedAt: '2026-12-25T12:00:00+08:00' }) } }, 409)
      : undefined);
    fixture.calls.length = 0;
    const result = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'PATCH', path: '/v1/annotations/A1', action: 'annotation.update', json: { body: '改' },
      headers: { 'If-Match': 'W/"5"' }, idempotencyKey: 'deleted-current-key',
    });
    expect(result).toMatchObject({ ok: false, error: { code: 'REVISION_CONFLICT' } });
    expect(fixture.calls.filter((call) => call.method === 'PATCH')).toHaveLength(1);
    expect(fixture.calls.filter((call) => call.method === 'GET' && call.path === '/v1/tenders/T1')).toHaveLength(0);
    expect(fixture.lifecycle.getTender('user-A', 'T1')).toBeUndefined();
    expect(fixture.lifecycle.getRemoved('user-A', 'T1')).toMatchObject({ reason: 'deleted' });
  });

  it('B15 legacy/non-platform GET 403 does not clear cache or create radar_sync_state/read-forbidden; platform GET 403 contrast cleans', async () => {
    const legacy = createFixture(undefined, { platformMode: false });
    await legacy.ready();
    // Seed tender/annotations without creating radar_sync_state, so we can prove legacy 403 creates none.
    legacy.lifecycle.upsertTenderFromList('user-A', tenderFixture());
    legacy.lifecycle.replaceTenderAnnotations('user-A', 'T1', [annotationFixture({ id: 'A1' })], { tenderRevision: 5, complete: true });
    legacy.lifecycle.upsertAttachmentIndex('user-A', {
      tenderId: 'T1', attachmentId: 'att1', attachmentsVersion: 1, path: 'radar-cache/accounts/user-A/attachments/T1/v1/att1.pdf',
      name: 'a.pdf', contentType: 'application/pdf', sizeBytes: 1, downloadedAt: 1, lastAccessAt: 1, superseded: false, archivedOwner: false,
    });
    legacy.events.length = 0;
    legacy.setHandler((call) => call.method === 'GET' && call.path === '/v1/tenders/T1/annotations'
      ? json({ error: { code: 'FORBIDDEN', message: 'no' } }, 403) : undefined);
    const denied = await legacy.hub.request(OWNER, TENDER_RADAR_SERVICE, { method: 'GET', path: '/v1/tenders/T1/annotations' });
    expect(denied).toMatchObject({ ok: false, error: { code: 'FORBIDDEN', status: 403 } });
    expect(legacy.lifecycle.getTender('user-A', 'T1')).toBeDefined();
    expect(legacy.lifecycle.listAnnotations('user-A', 'T1')).toHaveLength(1);
    expect(legacy.lifecycle.getAnnotationState('user-A', 'T1')).toMatchObject({ complete: true, tenderRevision: 5 });
    expect(legacy.lifecycle.listAttachmentIndex('user-A', 'T1')).toHaveLength(1);
    expect(legacy.lifecycle.getSyncState('user-A')).toBeUndefined();
    expect(legacy.events.some((event) => event.reason === 'read-forbidden')).toBe(false);

    const platform = createFixture();
    await platform.ready();
    seedTender(platform);
    platform.lifecycle.replaceTenderAnnotations('user-A', 'T1', [annotationFixture({ id: 'A1' })], { tenderRevision: 5, complete: true });
    platform.setHandler((call) => call.method === 'GET' && call.path === '/v1/tenders/T1/annotations'
      ? json({ error: { code: 'FORBIDDEN', message: 'no' } }, 403) : undefined);
    platform.events.length = 0;
    const platformDenied = await platform.hub.request(OWNER, TENDER_RADAR_SERVICE, { method: 'GET', path: '/v1/tenders/T1/annotations' });
    expect(platformDenied).toMatchObject({ ok: false, error: { code: 'FORBIDDEN', status: 403 } });
    expect(platform.lifecycle.getTender('user-A', 'T1')).toBeUndefined();
    expect(platform.lifecycle.listAnnotations('user-A', 'T1')).toEqual([]);
    expect(platform.lifecycle.getAnnotationState('user-A', 'T1')).toBeUndefined();
    expect(platform.lifecycle.getSyncState('user-A')).toMatchObject({ syncToken: null, rebuilding: 1, lastErrorCode: 'FORBIDDEN' });
    expect(platform.events.some((event) => event.reason === 'read-forbidden')).toBe(true);
  });

  it('B16 production coordinator read 403 clears all metadata/annotation state/attachment index+bytes, broadcasts read-forbidden, keeps identity, and is idempotent', async () => {
    const fixture = createFixture(undefined, { withCoordinator: true });
    await fixture.ready();
    seedTender(fixture);
    seedTender(fixture, 'user-A', tenderFixture({ id: 'T2', revision: 2, title: '二号商机' }));
    fixture.lifecycle.replaceTenderAnnotations('user-A', 'T1', [annotationFixture({ id: 'A1' })], { tenderRevision: 5, complete: true });
    fixture.lifecycle.writeRemoved('user-A', { id: 'T2', reason: 'deleted', revision: 2 });
    fixture.lifecycle.commitSyncToken('user-A', 'tok-before-coordinator-403', { full: true });
    expect(await fixture.attachmentCache!.writeAttachment(PRINCIPAL, { id: 'T1', version: 1, attachmentsVersion: 1, archiveState: 'active' }, 'att1', 'a.pdf', new Uint8Array([1, 2, 3])))
      .toMatchObject({ ok: true });
    const attachmentIndex = fixture.lifecycle.getAttachmentIndex('user-A', 'T1', 'att1', 1)!;
    expect(await fixture.agentData.read('tender-radar', attachmentIndex.path, PRINCIPAL)).toMatchObject({ ok: true });
    expect(tableCount(fixture, 'radar_tender')).toBe(2);
    expect(tableCount(fixture, 'radar_annotation_state')).toBe(1);
    expect(tableCount(fixture, 'radar_tender_removed')).toBe(1);
    expect(tableCount(fixture, 'radar_attachment_cache')).toBe(1);
    fixture.events.length = 0;
    fixture.setHandler((call) => call.method === 'GET' && call.path === '/v1/tenders/T1/annotations'
      ? json({ error: { code: 'FORBIDDEN', message: 'no' } }, 403) : undefined);

    const denied = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, { method: 'GET', path: '/v1/tenders/T1/annotations' });
    expect(denied).toMatchObject({ ok: false, error: { code: 'FORBIDDEN', status: 403 } });
    expect(tableCount(fixture, 'radar_tender')).toBe(0);
    expect(tableCount(fixture, 'radar_annotation_cache')).toBe(0);
    expect(tableCount(fixture, 'radar_annotation_state')).toBe(0);
    expect(tableCount(fixture, 'radar_tender_removed')).toBe(0);
    expect(tableCount(fixture, 'radar_attachment_cache')).toBe(0);
    expect(fixture.lifecycle.getSyncState('user-A')).toMatchObject({ syncToken: null, rebuilding: 0, lastErrorCode: 'FORBIDDEN' });
    expect(fixture.platform.resolveAccount()).toEqual({ state: 'confirmed', accountKey: 'user-A' });
    expect(await fixture.agentData.read('tender-radar', attachmentIndex.path, PRINCIPAL)).toMatchObject({ ok: false });
    expect(fixture.events.some((event) => event.reason === 'read-forbidden' && event.code === 'FORBIDDEN')).toBe(true);
    expect(fixture.events.some((event) => event.reason === 'permission-revoked' && event.errorCode === 'FORBIDDEN')).toBe(true);
    expect(fixture.coordinator!.getStatus()).toMatchObject({ errorCode: 'FORBIDDEN' });
    const generationAfterFirst = fixture.lifecycle.getSyncState('user-A')?.generation;

    // Consecutive 403 is idempotent: no leftover rows, token stays null, generation unchanged, identity untouched.
    const deniedAgain = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, { method: 'GET', path: '/v1/tenders/T1/annotations' });
    expect(deniedAgain).toMatchObject({ ok: false, error: { code: 'FORBIDDEN', status: 403 } });
    expect(fixture.lifecycle.getSyncState('user-A')).toMatchObject({
      syncToken: null, rebuilding: 0, lastErrorCode: 'FORBIDDEN', generation: generationAfterFirst,
    });
    expect(tableCount(fixture, 'radar_annotation_state')).toBe(0);
    expect(tableCount(fixture, 'radar_attachment_cache')).toBe(0);
    expect(fixture.platform.resolveAccount()).toEqual({ state: 'confirmed', accountKey: 'user-A' });
  });

  it('B16 production coordinator read 403 byte cleanup failure keeps attachment index/bytes retryable and reports onAttachmentCleanupError; retry clears', async () => {
    const fixture = createFixture(undefined, { withCoordinator: true });
    await fixture.ready();
    seedTender(fixture);
    fixture.lifecycle.replaceTenderAnnotations('user-A', 'T1', [annotationFixture({ id: 'A1' })], { tenderRevision: 5, complete: true });
    fixture.lifecycle.commitSyncToken('user-A', 'tok-retry-403', { full: true });
    expect(await fixture.attachmentCache!.writeAttachment(PRINCIPAL, { id: 'T1', version: 1, attachmentsVersion: 1, archiveState: 'active' }, 'att1', 'a.pdf', new Uint8Array([1, 2, 3])))
      .toMatchObject({ ok: true });
    const attachmentIndex = fixture.lifecycle.getAttachmentIndex('user-A', 'T1', 'att1', 1)!;
    fixture.setHandler((call) => call.method === 'GET' && call.path === '/v1/tenders/T1/annotations'
      ? json({ error: { code: 'FORBIDDEN', message: 'no' } }, 403) : undefined);
    const spy = vi.spyOn(fixture.agentData, 'delete').mockResolvedValueOnce({ ok: false, error: { code: 'EACCES', message: 'denied' } });

    const denied = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, { method: 'GET', path: '/v1/tenders/T1/annotations' });
    expect(denied).toMatchObject({ ok: false, error: { code: 'FORBIDDEN', status: 403 } });
    expect(tableCount(fixture, 'radar_annotation_state')).toBe(0);
    expect(tableCount(fixture, 'radar_tender')).toBe(0);
    expect(tableCount(fixture, 'radar_attachment_cache')).toBe(1);
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T1')).toHaveLength(1);
    expect(await fixture.agentData.read('tender-radar', attachmentIndex.path, PRINCIPAL)).toMatchObject({ ok: true });
    expect(fixture.cleanupErrors.at(-1)).toMatchObject({ reason: 'attachment-cleanup-failed', code: 'EACCES', count: 1 });
    expect(fixture.lifecycle.getSyncState('user-A')).toMatchObject({ syncToken: null, lastErrorCode: 'FORBIDDEN' });

    spy.mockRestore();
    const retried = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, { method: 'GET', path: '/v1/tenders/T1/annotations' });
    expect(retried).toMatchObject({ ok: false, error: { code: 'FORBIDDEN', status: 403 } });
    expect(tableCount(fixture, 'radar_attachment_cache')).toBe(0);
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T1')).toEqual([]);
    expect(await fixture.agentData.read('tender-radar', attachmentIndex.path, PRINCIPAL)).toMatchObject({ ok: false });
  });

  it('B17 coordinator delta removed deleted/excluded deletes both annotation_cache and annotation_state rows', () => {
    const fixture = createFixture();
    seedTender(fixture);
    seedTender(fixture, 'user-A', tenderFixture({ id: 'T2', revision: 5, title: '二号商机' }));
    fixture.lifecycle.replaceTenderAnnotations('user-A', 'T1', [annotationFixture({ id: 'A1' })], { tenderRevision: 5, complete: true });
    fixture.lifecycle.replaceTenderAnnotations('user-A', 'T2', [annotationFixture({ id: 'A2', tenderId: 'T2' })], { tenderRevision: 5, complete: true });
    const state = fixture.lifecycle.getSyncState('user-A')!;
    expect(fixture.lifecycle.getAnnotationState('user-A', 'T1')).toMatchObject({ tenderRevision: 5, complete: true });
    expect(fixture.lifecycle.getAnnotationState('user-A', 'T2')).toMatchObject({ tenderRevision: 5, complete: true });
    const result = fixture.lifecycle.applyDeltaPageForCoordinator('user-A', {
      items: [], removed: [
        { id: 'T1', reason: 'deleted', revision: 6 },
        { id: 'T2', reason: 'excluded', revision: 6 },
      ],
      full: false, generation: state.generation, hasMore: false, syncToken: 'tok-after-removed',
    });
    expect(result).toMatchObject({ applied: true, removedApplied: 2, committed: true });
    for (const id of ['T1', 'T2']) {
      expect(fixture.lifecycle.getTender('user-A', id)).toBeUndefined();
      expect(fixture.lifecycle.listAnnotations('user-A', id)).toEqual([]);
      expect(fixture.lifecycle.getAnnotationState('user-A', id)).toBeUndefined();
      expect(tableCountForTender(fixture, 'radar_annotation_cache', id)).toBe(0);
      expect(tableCountForTender(fixture, 'radar_annotation_state', id)).toBe(0);
    }
    expect(fixture.lifecycle.getRemoved('user-A', 'T1')).toMatchObject({ reason: 'deleted' });
    expect(fixture.lifecycle.getRemoved('user-A', 'T2')).toMatchObject({ reason: 'excluded' });
  });

  it('B14 ensureMetadataCleared idempotency: consecutive read 403s advance generation once and leave zero state rows', async () => {
    const fixture = createFixture();
    await fixture.ready();
    seedTender(fixture);
    fixture.lifecycle.replaceTenderAnnotations('user-A', 'T1', [annotationFixture({ id: 'A1' })], { tenderRevision: 5, complete: true });
    fixture.lifecycle.commitSyncToken('user-A', 'tok-before', { full: true });
    await handleRadarReadForbidden(fixture.runtime, { serviceId: 'tender-radar', code: 'FORBIDDEN' });
    const generationAfterFirst = fixture.lifecycle.getSyncState('user-A')?.generation;
    expect(tableCount(fixture, 'radar_tender')).toBe(0);
    expect(tableCount(fixture, 'radar_annotation_cache')).toBe(0);
    expect(tableCount(fixture, 'radar_annotation_state')).toBe(0);
    expect(fixture.lifecycle.getSyncState('user-A')?.syncToken).toBeNull();
    await handleRadarReadForbidden(fixture.runtime, { serviceId: 'tender-radar', code: 'FORBIDDEN' });
    expect(fixture.lifecycle.getSyncState('user-A')?.generation).toBe(generationAfterFirst);
    expect(tableCount(fixture, 'radar_annotation_state')).toBe(0);
  });
});
