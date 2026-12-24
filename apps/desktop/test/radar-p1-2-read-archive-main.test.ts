// @vitest-environment node
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuditStore } from '@sparkii/approval';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentDataService, AgentDataSessionRegistry } from '../electron/main/agent-data-service.js';
import { ExternalServiceHub } from '../electron/main/external-service.js';
import { registerTenderRadarExternalService } from '../electron/main/external-service-registration.js';
import { PLATFORM_SESSION_KEY, PlatformSession } from '../electron/main/platform-session.js';
import { RadarCapabilityProbe, type RadarCapabilitySnapshot } from '../electron/main/radar-capability-probe.js';
import { RadarLifecycleService } from '../electron/main/radar-lifecycle-service.js';
import { RadarSyncCoordinator } from '../electron/main/radar-sync-coordinator.js';
import { wireRadarLifecycleTransport } from '../electron/main/radar-lifecycle-transport.js';
import { TenderRadarAttachmentCache } from '../electron/main/tender-radar-attachment-cache.js';
import type { RadarAccountResolution } from '../electron/main/tender-radar-account.js';
import type { Runtime } from '../electron/main/runtime.js';

const bases: string[] = [];
const OWNER = 'session:session-1';
const PRINCIPAL = { principalId: 'user-1', sessionId: 'session-1' };

function tempDir(prefix: string): string {
  const base = mkdtempSync(join(tmpdir(), prefix));
  bases.push(base);
  return base;
}

function safeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString('utf8'),
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true });
});

class MemorySecrets {
  data = new Map<string, string>();
  async get(name: string) { return this.data.get(name) ?? null; }
  async set(name: string, value: string) { this.data.set(name, value); }
  async delete(name: string) { return this.data.delete(name); }
  isEncryptionAvailable() { return true; }
}

const PEM = (() => {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return publicKey.export({ type: 'spki', format: 'pem' }).toString();
})();

function platformRouter() {
  return async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    if (url.endsWith('/public_key')) return json({ pem: PEM });
    if (url.endsWith('/api/v1/client/login')) {
      return json({ code: 0, data: { token: 'spk_user_a', session_id: 's-a', expires_at: '2030-01-01T00:00:00Z', user: { id: 'user-A', email: 'a@example.com' } } });
    }
    if (url.endsWith('/api/v1/client/bootstrap')) {
      return json({
        code: 0,
        data: {
          contract_version: 'v1',
          server: { base_url: 'https://platform.example', api_prefix: '/api/v1', radar_prefix: '/v1' },
          user: { id: 'user-A', display_name: 'user-A', roles: ['sales'], email: 'a@example.com' },
          tenant: { knowledge_datasets: [], features: { tenderRadar: true } },
          session: { session_id: 's-a', expires_at: '2030-01-01T00:00:00Z' },
          policy: {},
        },
      });
    }
    if (url.endsWith('/api/v1/client/logout')) return json({ code: 0 });
    return json({ code: 404 }, 404);
  };
}

async function loggedInPlatformSession(base: string) {
  const secrets = new MemorySecrets();
  const session = new PlatformSession({
    dataDir: base, secrets, clientVersion: '0.1.8',
    fetchImpl: platformRouter() as unknown as typeof fetch,
    deviceName: 'TEST / user', probeTimeoutMs: 100, requestTimeoutMs: 100,
  });
  await session.init();
  expect(await session.login({ baseUrl: 'https://platform.example', email: 'a@example.com', password: 'pw' })).toEqual({ ok: true });
  expect(session.resolveAccount()).toEqual({ state: 'confirmed', accountKey: 'user-A' });
  return { secrets, session };
}

function fakeProbe(overrides: Partial<RadarCapabilitySnapshot> = {}): RadarCapabilityProbe {
  const full: RadarCapabilitySnapshot = {
    state: 'ready', legacy: false, confirmed: true,
    enabled: { lifecycle: true, delta: true, annotations: false, writeIdempotency: true },
    ...overrides,
  };
  return {
    snapshot: () => full,
    deltaEnabled: () => full.state === 'ready' && full.enabled.delta === true,
    lifecycleEnabled: () => full.state === 'ready' && full.enabled.lifecycle === true,
    annotationsEnabled: () => full.state === 'ready' && full.enabled.annotations === true,
    writeIdempotencyEnabled: () => full.state === 'ready' && full.enabled.writeIdempotency === true,
    toolWriteAllowed: () => full.confirmed,
    toolWriteRequiresIfMatch: () => full.state === 'ready' && full.enabled.lifecycle === true,
  } as unknown as RadarCapabilityProbe;
}

function tender(id: string, revision: number, extra: Record<string, unknown> = {}) {
  return {
    id, title: `商机 ${id}`, revision, archiveState: 'active', archivedAt: null, archiveReason: null,
    version: 1, contentVersion: 1, attachmentsVersion: 1, updatedAt: '2026-12-24T10:00:00+08:00',
    attachments: [], ...extra,
  };
}

async function detailFixture(base: string, fetchImpl: typeof fetch, options: { withCoordinator?: boolean } = {}) {
  const { secrets, session } = await loggedInPlatformSession(base);
  const audit = { append: vi.fn(async (event: Record<string, unknown>) => ({ ...event, id: 'audit', ts: 1 })) } as unknown as AuditStore;
  const agentData = new AgentDataService({ dataDir: base, audit, storage: safeStorage() });
  const sessions = new AgentDataSessionRegistry();
  sessions.register('session-1', 'user-1');
  const lifecycle = new RadarLifecycleService({ dataDir: base, resolveAccount: () => session.resolveAccount(), now: () => 1000 });
  const attachments = new TenderRadarAttachmentCache({ agentData, lifecycle, resolveAccount: () => session.resolveAccount(), now: () => 1000 });
  const coordinator = options.withCoordinator ? new RadarSyncCoordinator({
    lifecycle, capabilities: fakeProbe(), resolveAccount: () => session.resolveAccount(),
    request: async () => ({ ok: true, status: 200, data: { items: [], removed: [], nextCursor: null, hasMore: false, syncToken: 'tok-coord' } }),
    now: () => 1000,
    clearAccountAttachmentBytes: async (accountKey, reason) => {
      await attachments.clearAccountAttachments(accountKey, PRINCIPAL, reason);
    },
  }) : undefined;
  const runtime = {
    dataDir: base, audit, subject: { userId: 'user-1' }, agentData, agentDataSessions: sessions,
    chatSessions: new Map(), executor: { register: vi.fn() },
    platform: session, radarLifecycle: lifecycle, radarAttachments: attachments,
    radarCapabilities: fakeProbe(),
    ...(coordinator ? { radarSyncCoordinator: coordinator } : {}),
  } as unknown as Runtime;
  const hub = new ExternalServiceHub({
    dataDir: base, audit, safeStorage: safeStorage(), fetchImpl,
    platformTicket: () => 'spk_platform_ticket',
    platformRoute: () => true, platformManaged: () => false, legacyBlocked: () => false,
    platformBaseUrl: () => 'https://platform.example', platformLoginOrigin: () => 'https://platform.example',
    onPlatformAuthFailure: () => { void session.handleAuthFailure('expired'); },
    ...(coordinator ? {
      onRadarReadForbidden: async (code, accountKey) => {
        if (!accountKey) return;
        await coordinator.handleReadForbidden(accountKey, code);
      },
    } : {}),
  });
  registerTenderRadarExternalService(hub, runtime);
  runtime.externalServices = hub;
  wireRadarLifecycleTransport(runtime, hub);
  return { lifecycle, attachments, agentData, session, secrets, hub, runtime, coordinator };
}

function simpleFixture() {
  const base = tempDir('radar-p1-2-main-');
  const audit = { append: vi.fn(async (event: Record<string, unknown>) => ({ ...event, id: 'audit', ts: 1 })) } as unknown as AuditStore;
  const agentData = new AgentDataService({ dataDir: base, audit, storage: safeStorage() });
  const sessions = new AgentDataSessionRegistry();
  sessions.register('session-1', 'user-1');
  const resolution: RadarAccountResolution = { state: 'confirmed', accountKey: 'user-A' };
  const lifecycle = new RadarLifecycleService({ dataDir: base, resolveAccount: () => resolution, now: () => 5000 });
  const runtime = {
    dataDir: base, audit, subject: { userId: 'user-1' }, agentData, agentDataSessions: sessions,
    chatSessions: new Map(), executor: { register: vi.fn() },
    platform: { resolveAccount: () => resolution, knowledgeConnection: () => null },
    radarLifecycle: lifecycle,
  } as unknown as Runtime;
  const hub = new ExternalServiceHub({
    dataDir: base, audit, safeStorage: safeStorage(),
    fetchImpl: vi.fn(async () => new Response('{}', { status: 404 })) as unknown as typeof fetch,
  });
  registerTenderRadarExternalService(hub, runtime);
  return { lifecycle, hub };
}

describe('P1-2 main read path: archiveState windows and removed tombstones', () => {
  it('listTenders active/archived/all filters by archive state; band_reject delta removed hides row via real applyRemoved', () => {
    const { lifecycle } = simpleFixture();
    try {
      lifecycle.upsertTenderFromList('user-A', tender('T-active', 1));
      lifecycle.upsertTenderFromList('user-A', tender('T-arch', 1, { archiveState: 'archived', archivedAt: '2026-12-20T12:00:00+08:00', archiveReason: 'manual' }));
      lifecycle.upsertTenderFromList('user-A', tender('T-rej', 1));
      lifecycle.ensureSyncState('user-A');
      lifecycle.applyDeltaPage('user-A', {
        items: [], removed: [{ id: 'T-rej', reason: 'band_reject', revision: 2 }],
        nextCursor: null, hasMore: false, syncToken: 'tok-1',
      }, { full: false, archiveState: 'all', includeReject: 0, hasMore: false, syncToken: 'tok-1' });
      expect(lifecycle.getTender('user-A', 'T-rej')).toMatchObject({ hidden: 1, hiddenReason: 'band_reject' });
      expect(lifecycle.listTenders('user-A', { archiveState: 'active' }).map((row) => row.id)).toEqual(['T-active']);
      expect(lifecycle.listTenders('user-A', { archiveState: 'archived' }).map((row) => row.id)).toEqual(['T-arch']);
      expect(lifecycle.listTenders('user-A', { archiveState: 'all' }).map((row) => row.id).sort()).toEqual(['T-active', 'T-arch']);
    } finally { lifecycle.close(); }
  });

  it('snapshot returns removed rows without accountKey; real delta removed creates tombstones; unknown id ignored; acknowledge works', async () => {
    const { lifecycle, hub } = simpleFixture();
    try {
      lifecycle.upsertTenderFromList('user-A', tender('T-del', 4, { title: '已删商机' }));
      lifecycle.upsertTenderFromList('user-A', tender('T-ex', 5, { title: '不可见商机' }));
      lifecycle.upsertTenderFromList('user-A', tender('T-active', 1, { title: '活跃商机' }));
      lifecycle.ensureSyncState('user-A');
      lifecycle.applyDeltaPage('user-A', {
        items: [],
        removed: [
          { id: 'T-del', reason: 'deleted', revision: 4 },
          { id: 'T-ex', reason: 'excluded', revision: 5 },
          { id: 'T-unknown', reason: 'deleted', revision: 9 },
        ],
        nextCursor: null, hasMore: false, syncToken: 'tok-2',
      }, { full: false, archiveState: 'all', includeReject: 0, hasMore: false, syncToken: 'tok-2' });
      expect(lifecycle.listRemoved('user-A')).toHaveLength(2);
      expect(lifecycle.getRemoved('user-A', 'T-unknown')).toBeUndefined();

      const snapshot = await hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.snapshot', {});
      expect(snapshot).toMatchObject({ ok: true });
      const data = (snapshot as { data: { rows: Array<{ id: string }>; removed: Array<Record<string, unknown>> } }).data;
      expect(data.rows.map((row) => row.id)).toEqual(['T-active']);
      expect(data.removed).toHaveLength(2);
      expect(data.removed.find((row) => row.id === 'T-del')).toMatchObject({ reason: 'deleted', revision: 4, lastTitle: '已删商机', acknowledged: 0 });
      expect(data.removed.find((row) => row.id === 'T-ex')).toMatchObject({ reason: 'excluded', revision: 5 });
      for (const row of data.rows) expect(row).not.toHaveProperty('accountKey');
      for (const row of data.removed) expect(row).not.toHaveProperty('accountKey');
      expect(JSON.stringify(snapshot)).not.toContain('user-A');
      expect(JSON.stringify(snapshot)).not.toContain('accountKey');

      const ackOne = await hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.removed.acknowledge', {});
      expect(ackOne).toMatchObject({ ok: true, data: { updated: 2 } });
      expect(lifecycle.listRemoved('user-A').every((row) => row.acknowledged === 1)).toBe(true);

      expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.removed.acknowledge', { id: '../../etc' }))
        .toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
      // removed.get returns reason for the detail offline panel.
      expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.removed.get', { id: 'T-ex' }))
        .toMatchObject({ ok: true, data: { removed: { id: 'T-ex', reason: 'excluded' } } });
    } finally { lifecycle.close(); }
  });
});

describe('P1-2 B1 detail main action: real 404 tombstone/cleanup and 403 cache+token/keep login', () => {
  it('detail action 404: tombstone + list row removed + attachment index/bytes cleanup; snapshot refresh does not revive; excluded tombstone reason preserved', async () => {
    const base = tempDir('radar-p1-2-detail-404-');
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      calls.push(`${url.pathname}`);
      if (url.pathname === '/v1/tenders/T-1') return json({ error: { code: 'NOT_FOUND', message: 'gone' } }, 404);
      if (url.pathname === '/v1/tenders/T-ex') return json({ error: { code: 'NOT_FOUND', message: 'gone' } }, 404);
      return json({ code: 404 }, 404);
    }) as unknown as typeof fetch;
    const fixture = await detailFixture(base, fetchImpl);
    try {
      const row = tender('T-1', 5, { title: '详情删除商机' });
      fixture.lifecycle.upsertTenderFromDetail('user-A', row);
      fixture.lifecycle.ensureSyncState('user-A');
      fixture.lifecycle.commitSyncToken('user-A', 'tok-old', { full: true });
      const written = await fixture.attachments.writeAttachment(PRINCIPAL, row as never, 'a1', 'a.pdf', new Uint8Array([1, 2]));
      expect(written.ok).toBe(true);
      expect(fixture.lifecycle.getTender('user-A', 'T-1')).toBeTruthy();
      expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-1')).toHaveLength(1);

      const detail = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.tender.detail', { id: 'T-1', conditional: true });
      expect(detail).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
      expect(calls.filter((path) => path === '/v1/tenders/T-1')).toHaveLength(1);
      expect(fixture.lifecycle.getTender('user-A', 'T-1')).toBeUndefined();
      expect(fixture.lifecycle.getRemoved('user-A', 'T-1')).toMatchObject({ reason: 'deleted', lastTitle: '详情删除商机' });
      expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-1')).toEqual([]);
      if (written.ok) {
        expect(await fixture.agentData.read('tender-radar', written.path, PRINCIPAL)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
      }
      // List/snapshot refresh never revives the deleted row (tombstone blocks stale re-upsert).
      fixture.lifecycle.upsertTenderFromList('user-A', row as never);
      expect(fixture.lifecycle.getTender('user-A', 'T-1')).toBeUndefined();
      const snapshot = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.snapshot', {});
      const snapshotData = snapshot as { data: { rows: Array<{ id: string }>; removed: Array<{ id: string; reason: string }> } };
      expect(snapshotData.data.rows.some((entry) => entry.id === 'T-1')).toBe(false);
      expect(snapshotData.data.removed.find((entry) => entry.id === 'T-1')?.reason).toBe('deleted');
      // Existing excluded tombstone reason is preserved on detail 404 (not overwritten with deleted).
      fixture.lifecycle.upsertTenderFromDetail('user-A', tender('T-ex', 7, { title: '排除商机' }));
      fixture.lifecycle.applyDeltaPage('user-A', {
        items: [], removed: [{ id: 'T-ex', reason: 'excluded', revision: 7 }],
        nextCursor: null, hasMore: false, syncToken: 'tok-old',
      }, { full: false, archiveState: 'all', includeReject: 0, hasMore: false, syncToken: 'tok-old' });
      const excluded = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.tender.detail', { id: 'T-ex' });
      expect(excluded).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
      expect(fixture.lifecycle.getRemoved('user-A', 'T-ex')?.reason).toBe('excluded');
      expect(await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.removed.get', { id: 'T-ex' }))
        .toMatchObject({ ok: true, data: { removed: { reason: 'excluded' } } });
    } finally { fixture.lifecycle.close(); }
  });

  it('detail action 403: clears cache/index/bytes + syncToken, never clears login ticket; child read cleanup action has same forbidden semantics', async () => {
    const base = tempDir('radar-p1-2-detail-403-');
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/tenders/T-1') return json({ error: { code: 'FORBIDDEN', message: 'no radar' } }, 403);
      return json({ code: 404 }, 404);
    }) as unknown as typeof fetch;
    const fixture = await detailFixture(base, fetchImpl);
    try {
      const row = tender('T-1', 5, { title: '权限收回商机' });
      fixture.lifecycle.upsertTenderFromDetail('user-A', row);
      fixture.lifecycle.ensureSyncState('user-A');
      fixture.lifecycle.commitSyncToken('user-A', 'tok-old', { full: true });
      const written = await fixture.attachments.writeAttachment(PRINCIPAL, row as never, 'a1', 'a.pdf', new Uint8Array([3]));
      expect(written.ok).toBe(true);
      expect(fixture.lifecycle.getTender('user-A', 'T-1')).toBeTruthy();
      expect(await fixture.secrets.get(PLATFORM_SESSION_KEY)).not.toBeNull();

      const detail = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.tender.detail', { id: 'T-1' });
      expect(detail).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
      expect(fixture.lifecycle.getTender('user-A', 'T-1')).toBeUndefined();
      expect(fixture.lifecycle.listTenders('user-A')).toEqual([]);
      expect(fixture.lifecycle.getSyncState('user-A')?.syncToken).toBeNull();
      expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-1')).toEqual([]);
      if (written.ok) {
        expect(await fixture.agentData.read('tender-radar', written.path, PRINCIPAL)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
      }
      // 403 never clears the login ticket / session; only 401 does.
      expect(await fixture.secrets.get(PLATFORM_SESSION_KEY)).not.toBeNull();
      expect(fixture.session.resolveAccount()).toEqual({ state: 'confirmed', accountKey: 'user-A' });

      // Child read cleanup (timeline/document/attachment 403) uses the same whole-permission revocation branch.
      fixture.lifecycle.upsertTenderFromDetail('user-A', row);
      fixture.lifecycle.ensureSyncState('user-A');
      fixture.lifecycle.commitSyncToken('user-A', 'tok-old-2', { full: true });
      expect(await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.read.cleanup', { code: 'ACCESS_DISABLED', tenderId: 'T-1' }))
        .toMatchObject({ ok: true, data: { kind: 'forbidden', code: 'ACCESS_DISABLED' } });
      expect(fixture.lifecycle.getTender('user-A', 'T-1')).toBeUndefined();
      expect(fixture.lifecycle.getSyncState('user-A')?.syncToken).toBeNull();
      expect(await fixture.secrets.get(PLATFORM_SESSION_KEY)).not.toBeNull();
    } finally { fixture.lifecycle.close(); }
  });

  it('child read cleanup action NOT_FOUND marks tombstone + removes row/attachments and returns reason', async () => {
    const base = tempDir('radar-p1-2-child-404-');
    const fixture = await detailFixture(base, vi.fn(async () => json({ code: 404 }, 404)) as unknown as typeof fetch);
    try {
      const row = tender('T-doc', 5, { title: '文档下线商机' });
      fixture.lifecycle.upsertTenderFromDetail('user-A', row);
      fixture.lifecycle.ensureSyncState('user-A');
      fixture.lifecycle.commitSyncToken('user-A', 'tok-doc', { full: true });
      const written = await fixture.attachments.writeAttachment(PRINCIPAL, row as never, 'a1', 'a.pdf', new Uint8Array([4]));
      expect(written.ok).toBe(true);
      const cleaned = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.read.cleanup', { code: 'NOT_FOUND', tenderId: 'T-doc' });
      expect(cleaned).toMatchObject({ ok: true, data: { kind: 'removed', removed: { id: 'T-doc', reason: 'deleted' } } });
      expect(fixture.lifecycle.getTender('user-A', 'T-doc')).toBeUndefined();
      expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-doc')).toEqual([]);
    } finally { fixture.lifecycle.close(); }
  });
});

describe('P1-2 B5 lifecycle=false + delta=true main window falls back to active', () => {
  it('coordinator omits archiveState on delta request, filters archived rows defensively, and keeps active rows', async () => {
    const base = tempDir('radar-p1-2-b5-coord-');
    const resolution: RadarAccountResolution = { state: 'confirmed', accountKey: 'user-A' };
    const lifecycle = new RadarLifecycleService({ dataDir: base, resolveAccount: () => resolution, now: () => 1000 });
    try {
      const queries: Array<Record<string, unknown>> = [];
      const probe = fakeProbe({ enabled: { lifecycle: false, delta: true, annotations: false, writeIdempotency: true } });
      const coordinator = new RadarSyncCoordinator({
        lifecycle,
        capabilities: probe,
        resolveAccount: () => resolution,
        request: async (request) => {
          queries.push({ ...(request.query ?? {}) });
          return {
            ok: true, status: 200,
            data: {
              items: [tender('T-active', 1), tender('T-arch', 1, { archiveState: 'archived', archivedAt: '2026-12-20T00:00:00+08:00' })],
              removed: [], nextCursor: null, hasMore: false, syncToken: 'tok-b5',
            },
          };
        },
        now: () => 1000,
      });
      const result = await coordinator.sync('manual');
      expect(result).toMatchObject({ ok: true, status: 'synced' });
      expect(queries[0]).not.toHaveProperty('archiveState');
      expect(queries[0]).not.toHaveProperty('includeReject');
      expect(queries[0]).toMatchObject({ limit: 100 });
      expect(lifecycle.listTenders('user-A').map((row) => row.id)).toEqual(['T-active']);
      expect(lifecycle.listTenders('user-A', { archiveState: 'archived' })).toEqual([]);
    } finally { lifecycle.close(); }
  });

  it('legacy lifecycle service sync omits archiveState/includeReject when enabled.lifecycle=false', async () => {
    const base = tempDir('radar-p1-2-b5-service-');
    const resolution: RadarAccountResolution = { state: 'confirmed', accountKey: 'user-A' };
    const lifecycle = new RadarLifecycleService({ dataDir: base, resolveAccount: () => resolution, now: () => 1000 });
    try {
      const queries: Array<Record<string, unknown>> = [];
      lifecycle.setSyncRequester(async (request) => {
        queries.push({ ...(request.query ?? {}) });
        return {
          status: 200,
          data: {
            items: [tender('T-active-2', 1), tender('T-arch-2', 1, { archiveState: 'archived' })],
            removed: [], nextCursor: null, hasMore: false, syncToken: 'tok-legacy-b5',
          },
        };
      });
      const result = await lifecycle.sync({
        accountKey: 'user-A',
        capabilities: { state: 'ready', confirmed: true, enabled: { delta: true, lifecycle: false } },
      });
      expect(result).toMatchObject({ ok: true, status: 'synced' });
      expect(queries[0]).not.toHaveProperty('archiveState');
      expect(queries[0]).not.toHaveProperty('includeReject');
      expect(lifecycle.listTenders('user-A').map((row) => row.id)).toEqual(['T-active-2']);
    } finally { lifecycle.close(); }
  });
});

describe('PR #204 R2阻断修复：搜索态未缓存详情 404 tombstone + coordinator detail 403 + coordinator removed', () => {
  it('R2 detail 404 for uncached search row with revision writes deleted tombstone at revision+1; snapshot/removed keep it; stale upsert blocked; no revision creates no tombstone', async () => {
    const base = tempDir('radar-p1-2-r2-uncached-');
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.startsWith('/v1/tenders/')) return json({ error: { code: 'NOT_FOUND', message: 'gone' } }, 404);
      return json({ code: 404 }, 404);
    }) as unknown as typeof fetch;
    const fixture = await detailFixture(base, fetchImpl);
    try {
      // Search result was never written to main cache; UI passes its known revision+title.
      const detail = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.tender.detail', {
        id: 'T-search', revision: 12, title: '搜索命中',
      });
      expect(detail).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
      expect(fixture.lifecycle.getTender('user-A', 'T-search')).toBeUndefined();
      expect(fixture.lifecycle.getRemoved('user-A', 'T-search')).toMatchObject({
        reason: 'deleted', revision: 13, lastTitle: '搜索命中',
      });
      const snapshot = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.snapshot', {});
      const snapshotData = snapshot as { data: { rows: Array<{ id: string }>; removed: Array<{ id: string; reason: string; revision: number }> } };
      expect(snapshotData.data.rows.some((row) => row.id === 'T-search')).toBe(false);
      expect(snapshotData.data.removed.find((row) => row.id === 'T-search')).toMatchObject({ reason: 'deleted', revision: 13 });
      expect(await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.removed.get', { id: 'T-search' }))
        .toMatchObject({ ok: true, data: { removed: { id: 'T-search', reason: 'deleted', revision: 13 } } });
      // Stale list/delta upsert with the old revision cannot revive the removed row.
      fixture.lifecycle.upsertTenderFromList('user-A', tender('T-search', 12, { title: 'stale-revive' }));
      expect(fixture.lifecycle.getTender('user-A', 'T-search')).toBeUndefined();
      expect(fixture.lifecycle.getRemoved('user-A', 'T-search')?.revision).toBe(13);

      // No revision available: never fabricate a tombstone/revision.
      const noRev = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.tender.detail', { id: 'T-norev' });
      expect(noRev).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
      expect(fixture.lifecycle.getRemoved('user-A', 'T-norev')).toBeUndefined();
      const cleanupNoRev = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.read.cleanup', {
        code: 'NOT_FOUND', tenderId: 'T-norev',
      });
      expect(cleanupNoRev).toMatchObject({ ok: true, data: { kind: 'not_found' } });
      expect(fixture.lifecycle.getRemoved('user-A', 'T-norev')).toBeUndefined();

      // No-revision read.cleanup also cleans orphan attachment index/bytes without writing a tombstone.
      const orphanMeta = tender('T-orphan', 3);
      const orphan = await fixture.attachments.writeAttachment(PRINCIPAL, orphanMeta as never, 'a1', 'a.pdf', new Uint8Array([9]));
      expect(orphan.ok).toBe(true);
      expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-orphan')).toHaveLength(1);
      const cleanupOrphan = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.read.cleanup', {
        code: 'NOT_FOUND', tenderId: 'T-orphan',
      });
      expect(cleanupOrphan).toMatchObject({ ok: true, data: { kind: 'not_found' } });
      expect(fixture.lifecycle.getRemoved('user-A', 'T-orphan')).toBeUndefined();
      expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-orphan')).toEqual([]);
      if (orphan.ok) {
        expect(await fixture.agentData.read('tender-radar', orphan.path, PRINCIPAL)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
      }
      // Child cleanup with UI revision/title writes tombstone (uncached row still respects known revision).
      const childCleanup = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.read.cleanup', {
        code: 'NOT_FOUND', tenderId: 'T-child-uncached', revision: 5, title: '子资源未缓存',
      });
      expect(childCleanup).toMatchObject({ ok: true, data: { kind: 'removed', removed: { id: 'T-child-uncached', reason: 'deleted', revision: 6, lastTitle: '子资源未缓存' } } });
      expect(fixture.lifecycle.getRemoved('user-A', 'T-child-uncached')).toMatchObject({ revision: 6, lastTitle: '子资源未缓存' });
    } finally { fixture.lifecycle.close(); }
  });

  it('R1 detail 403 with coordinator wired: forbidden status + cache/index/bytes/token cleared, login ticket retained', async () => {
    const base = tempDir('radar-p1-2-r1-coord-');
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/tenders/T-1') return json({ error: { code: 'FORBIDDEN', message: 'no radar' } }, 403);
      return json({ code: 404 }, 404);
    }) as unknown as typeof fetch;
    const fixture = await detailFixture(base, fetchImpl, { withCoordinator: true });
    try {
      expect(fixture.coordinator).toBeTruthy();
      const row = tender('T-1', 5, { title: '协调器403商机' });
      fixture.lifecycle.upsertTenderFromDetail('user-A', row);
      fixture.lifecycle.ensureSyncState('user-A');
      fixture.lifecycle.commitSyncToken('user-A', 'tok-old', { full: true });
      const written = await fixture.attachments.writeAttachment(PRINCIPAL, row as never, 'a1', 'a.pdf', new Uint8Array([7]));
      expect(written.ok).toBe(true);
      const events: Array<Record<string, unknown>> = [];
      fixture.lifecycle.onCacheChanged((event) => events.push(event as unknown as Record<string, unknown>));

      const detail = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.tender.detail', { id: 'T-1' });
      expect(detail).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
      expect(fixture.coordinator!.getStatus().status).toBe('forbidden');
      expect(fixture.lifecycle.getTender('user-A', 'T-1')).toBeUndefined();
      expect(fixture.lifecycle.listTenders('user-A')).toEqual([]);
      expect(fixture.lifecycle.getSyncState('user-A')?.syncToken).toBeNull();
      expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-1')).toEqual([]);
      if (written.ok) {
        expect(await fixture.agentData.read('tender-radar', written.path, PRINCIPAL)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
      }
      expect(events.some((event) => event.reason === 'permission-revoked' || event.type === 'radar-cache-changed')).toBe(true);
      expect(await fixture.secrets.get(PLATFORM_SESSION_KEY)).not.toBeNull();
      expect(fixture.session.resolveAccount()).toEqual({ state: 'confirmed', accountKey: 'user-A' });
    } finally { fixture.lifecycle.close(); }
  });

  it('R2 coordinator removed fixture: deleted/excluded/unknown/band_reject tombstones and removedReason events', async () => {
    const base = tempDir('radar-p1-2-r2-coord-removed-');
    const resolution: RadarAccountResolution = { state: 'confirmed', accountKey: 'user-A' };
    const lifecycle = new RadarLifecycleService({ dataDir: base, resolveAccount: () => resolution, now: () => 1000 });
    try {
      const events: Array<Record<string, unknown>> = [];
      lifecycle.onCacheChanged((event) => events.push(event as unknown as Record<string, unknown>));
      let call = 0;
      const coordinator = new RadarSyncCoordinator({
        lifecycle,
        capabilities: fakeProbe(),
        resolveAccount: () => resolution,
        request: async () => {
          call += 1;
          if (call === 1) {
            return {
              ok: true, status: 200,
              data: {
                items: [
                  tender('T-del', 1), tender('T-ex', 1), tender('T-unk', 1), tender('T-rej', 1), tender('T-keep', 1),
                ],
                removed: [], nextCursor: null, hasMore: false, syncToken: 'tok-r1',
              },
            };
          }
          return {
            ok: true, status: 200,
            data: {
              items: [],
              removed: [
                { id: 'T-del', reason: 'deleted', revision: 2 },
                { id: 'T-ex', reason: 'excluded', revision: 2 },
                { id: 'T-unk', reason: 'unknown', revision: 2 },
                { id: 'T-rej', reason: 'band_reject', revision: 2 },
              ],
              nextCursor: null, hasMore: false, syncToken: 'tok-r2',
            },
          };
        },
        now: () => 1000,
      });
      expect(await coordinator.sync('manual')).toMatchObject({ ok: true, status: 'synced' });
      expect(await coordinator.sync('manual')).toMatchObject({ ok: true, status: 'synced' });
      expect(lifecycle.listTenders('user-A', { archiveState: 'all' }).map((row) => row.id)).toEqual(['T-keep']);
      expect(lifecycle.listRemoved('user-A').map((row) => ({ id: row.id, reason: row.reason })).sort((a, b) => a.id.localeCompare(b.id))).toEqual([
        { id: 'T-del', reason: 'deleted' },
        { id: 'T-ex', reason: 'excluded' },
        { id: 'T-rej', reason: 'band_reject' },
        { id: 'T-unk', reason: 'unknown' },
      ]);
      const expectedEventReasons: Record<string, string> = {
        'T-del': 'deleted', 'T-ex': 'excluded', 'T-unk': 'unknown', 'T-rej': 'band_reject',
      };
      for (const [id, reason] of Object.entries(expectedEventReasons)) {
        expect(events.some((event) => event.reason === 'tender-removed' && event.tenderId === id && event.removedReason === reason)).toBe(true);
      }
    } finally { lifecycle.close(); }
  });
});
