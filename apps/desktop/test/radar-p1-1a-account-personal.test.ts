// @vitest-environment node
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuditStore } from '@sparkii/approval';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentDataService, AgentDataSessionRegistry } from '../electron/main/agent-data-service.js';
import { ExternalServiceHub } from '../electron/main/external-service.js';
import { registerTenderRadarExternalService, tenderRadarRemoteExecutor } from '../electron/main/external-service-registration.js';
import { PLATFORM_SESSION_KEY, PlatformSession } from '../electron/main/platform-session.js';
import { RadarCapabilityProbe } from '../electron/main/radar-capability-probe.js';
import { RadarLifecycleService } from '../electron/main/radar-lifecycle-service.js';
import { TenderRadarAttachmentCache } from '../electron/main/tender-radar-attachment-cache.js';
import { TenderRadarViewSnapshots } from '../electron/main/tender-radar-view-snapshot.js';
import { handleRadarAccountChange, type RadarAccountChangeDeps } from '../electron/main/tender-radar-account-change.js';
import {
  resolveAccount as resolveAccountPure, ticketFingerprint, type RadarAccountResolution,
} from '../electron/main/tender-radar-account.js';
import { loadSettings } from '../electron/main/settings.js';
import type { Runtime } from '../electron/main/runtime.js';

const bases: string[] = [];
const OWNER = 'session:session-1';
const PRINCIPAL = { principalId: 'user-1', sessionId: 'session-1' };

class MemorySecrets {
  data = new Map<string, string>();
  async get(name: string) { return this.data.get(name) ?? null; }
  async set(name: string, value: string) { this.data.set(name, value); }
  async delete(name: string) { return this.data.delete(name); }
  isEncryptionAvailable() { return true; }
}

function tempDir(prefix: string): string {
  const base = mkdtempSync(join(tmpdir(), prefix));
  bases.push(base);
  return base;
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

const PEM = (() => {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return publicKey.export({ type: 'spki', format: 'pem' }).toString();
})();

interface RouterState {
  token: string;
  sessionId: string;
  loginUser?: { id?: string; email?: string };
  bootstrapUser?: string;
  bootstrapFail?: boolean;
}

function platformRouter(state: RouterState) {
  return async (input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (url.endsWith('/public_key')) return json({ pem: PEM });
    if (url.endsWith('/api/v1/client/login')) {
      return json({
        code: 0,
        data: {
          token: state.token,
          session_id: state.sessionId,
          expires_at: '2030-01-01T00:00:00Z',
          ...(state.loginUser ? { user: state.loginUser } : {}),
        },
      });
    }
    if (url.endsWith('/api/v1/client/bootstrap')) {
      if (state.bootstrapFail) throw new Error('offline');
      const userId = state.bootstrapUser ?? state.loginUser?.id ?? 'user-A';
      return json({
        code: 0,
        data: {
          contract_version: 'v1',
          server: { base_url: 'https://platform.example', api_prefix: '/api/v1', radar_prefix: '/v1' },
          user: { id: userId, display_name: userId, roles: ['sales'], email: state.loginUser?.email ?? 'a@example.com' },
          tenant: { knowledge_datasets: [], features: { tenderRadar: true } },
          session: { session_id: state.sessionId, expires_at: '2030-01-01T00:00:00Z' },
          policy: {},
        },
      });
    }
    if (url.endsWith('/api/v1/client/logout')) return json({ code: 0 });
    return json({ code: 404 }, 404);
  };
}

function createSession(base: string, secrets: MemorySecrets, fetchImpl: typeof fetch) {
  return new PlatformSession({
    dataDir: base, secrets, clientVersion: '0.1.8', fetchImpl, deviceName: 'TEST / user',
    probeTimeoutMs: 100, requestTimeoutMs: 100,
  });
}

function localFixture(base: string, platform: unknown) {
  const audit = { append: vi.fn(async (event: Record<string, unknown>) => ({ ...event, id: 'audit', ts: 1 })) } as unknown as AuditStore;
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.concat([Buffer.from('enc:'), Buffer.from(value).reverse()]),
    decryptString: (value: Buffer) => Buffer.from(value.subarray(4)).reverse().toString('utf8'),
  };
  const agentData = new AgentDataService({ dataDir: base, audit, safeStorage });
  const agentDataSessions = new AgentDataSessionRegistry();
  agentDataSessions.register('session-1', 'user-1');
  const runtime = {
    dataDir: base, audit, subject: { userId: 'user-1' }, agentData, agentDataSessions,
    chatSessions: new Map(), executor: { register: vi.fn() }, platform,
  } as unknown as Runtime;
  const hub = new ExternalServiceHub({
    dataDir: base, audit, safeStorage, fetchImpl: vi.fn(async () => json({ code: 404 }, 404)) as unknown as typeof fetch,
  });
  registerTenderRadarExternalService(hub, runtime);
  return { hub, agentData, agentDataSessions, runtime, audit };
}

function manualItem(id: string, title = `商机 ${id}`) {
  return {
    kind: 'private', id, title, region: '深圳', category: '直饮水',
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
    attachments: [], timeline: [],
  };
}

function emptyOldStore(extra: Record<string, unknown> = {}) {
  return {
    manual: [], shared: [], overlays: {}, isolatedSessions: [], annotationDrafts: {},
    privacy: { privateModelAllowed: false, personalContextAllowed: false },
    privacyRevision: 0, privacyState: 'active', ...extra,
  };
}

function fixedAccountFixture(base: string, initial: RadarAccountResolution) {
  let resolution = initial;
  const platform = {
    resolveAccount: () => resolution,
    knowledgeConnection: () => null,
  };
  const fixture = localFixture(base, platform);
  return {
    ...fixture,
    setAccount(next: RadarAccountResolution) { resolution = next; },
    account: () => resolution,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true });
});

describe('P1-1a account identity and userId generation binding', () => {
  it('resolveAccount uses only confirmed userId/local states and never falls back to local with a ticket', () => {
    expect(resolveAccountPure({ hasTicket: false, authGeneration: 0, loggedOut: true }))
      .toEqual({ state: 'local', accountKey: 'local' });
    expect(resolveAccountPure({ hasTicket: true, authGeneration: 0 }))
      .toEqual({ state: 'unconfirmed' });
    const fingerprint = ticketFingerprint('spk_ticket');
    expect(resolveAccountPure({
      hasTicket: true,
      authGeneration: 2,
      persistedUserId: 'user-A',
      persistedBinding: { generation: 2, ticketFingerprint: fingerprint },
      currentTicketFingerprint: fingerprint,
    })).toEqual({ state: 'confirmed', accountKey: 'user-A' });
    // Mismatched binding generation/fingerprint => unconfirmed, never confirmed A / local.
    expect(resolveAccountPure({
      hasTicket: true,
      authGeneration: 3,
      persistedUserId: 'user-A',
      persistedBinding: { generation: 2, ticketFingerprint: fingerprint },
      currentTicketFingerprint: fingerprint,
    })).toEqual({ state: 'unconfirmed' });
    expect(resolveAccountPure({
      hasTicket: true,
      authGeneration: 2,
      persistedUserId: 'user-A',
      persistedBinding: { generation: 2, ticketFingerprint: ticketFingerprint('other') },
      currentTicketFingerprint: fingerprint,
    })).toEqual({ state: 'unconfirmed' });
    // In-memory model user only counts for the current auth generation.
    expect(resolveAccountPure({
      hasTicket: true, authGeneration: 4, modelUserId: 'user-A', modelGeneration: 3,
    })).toEqual({ state: 'unconfirmed' });
    expect(resolveAccountPure({
      hasTicket: true, authGeneration: 4, modelUserId: 'user-A', modelGeneration: 4,
    })).toEqual({ state: 'confirmed', accountKey: 'user-A' });
  });

  it('unconfirmed with a ticket rejects every local read/write and creates no account bucket or cloud cache', async () => {
    const base = tempDir('radar-p1-1a-unconfirmed-');
    const secrets = new MemorySecrets();
    await secrets.set(PLATFORM_SESSION_KEY, JSON.stringify({
      version: 1, token: 'spk_unconfirmed', sessionId: 's-u', baseUrl: 'https://platform.example', email: 'a@example.com',
    }));
    const session = createSession(base, secrets, platformRouter({ token: 'spk_unconfirmed', sessionId: 's-u' }) as unknown as typeof fetch);
    await session.init();
    expect(session.resolveAccount()).toEqual({ state: 'unconfirmed' });
    const fixture = localFixture(base, session);
    const readSpy = vi.spyOn(fixture.agentData, 'read');
    expect(await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.load', {}))
      .toMatchObject({ ok: false, error: { code: 'IDENTITY_UNCONFIRMED' } });
    expect(await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.manual.save', { item: manualItem('M1') }))
      .toMatchObject({ ok: false, error: { code: 'IDENTITY_UNCONFIRMED' } });
    expect(await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.annotation.draft.save', {
      tenderId: 'T-1', draft: { body: '草稿', updatedAt: '2026-12-24T10:00:00Z', baseRevision: 0 },
    })).toMatchObject({ ok: false, error: { code: 'IDENTITY_UNCONFIRMED' } });
    const toolWrite = await fixture.hub.invokeTool('tender-radar', 'personal.notes.save', { targetTenderId: 'T-1', text: '补充' }, OWNER);
    expect(toolWrite).toMatchObject({ ok: false, error: { code: 'IDENTITY_UNCONFIRMED' } });
    const request = vi.fn(async () => ({ ok: true as const, data: {} }));
    const remoteWrite = await tenderRadarRemoteExecutor(fixture.runtime)({
      toolName: 'tender.status', args: { targetTenderId: 'T-1', status: 'following' }, owner: OWNER,
      targetTenderId: 'T-1', target: { id: 'T-1' }, request,
    });
    expect(remoteWrite).toMatchObject({ ok: false, error: { code: 'IDENTITY_UNCONFIRMED' } });
    expect(request).not.toHaveBeenCalled();
    expect(readSpy).not.toHaveBeenCalled();
    expect(existsSync(join(base, 'agent-data', 'tender-radar', 'user-1', 'personal', 'accounts'))).toBe(false);
    expect(existsSync(join(base, 'agent-data', 'tender-radar', 'user-1', 'personal', 'store.json'))).toBe(false);
  });

  it('login persists userId+binding atomically; offline restart with the persisted binding reads the same account; bootstrap failure never writes the local bucket', async () => {
    const base = tempDir('radar-p1-1a-offline-');
    const secrets = new MemorySecrets();
    const routerState: RouterState = { token: 'spk_a', sessionId: 's-a', loginUser: { id: 'user-A', email: 'a@example.com' }, bootstrapUser: 'user-A' };
    const session1 = createSession(base, secrets, platformRouter(routerState) as unknown as typeof fetch);
    await session1.init();
    expect(await session1.login({ baseUrl: 'https://platform.example', email: 'a@example.com', password: 'pw' })).toEqual({ ok: true });
    expect(session1.resolveAccount()).toEqual({ state: 'confirmed', accountKey: 'user-A' });
    const settings = await loadSettings(base);
    expect(settings.platform?.userId).toBe('user-A');
    expect(settings.platform?.userIdBinding).toEqual({ generation: 1, ticketFingerprint: ticketFingerprint('spk_a'), sessionId: 's-a' });
    const settingsText = readFileSync(join(base, 'settings.json'), 'utf8');
    expect(settingsText).not.toContain('spk_a');
    expect(settingsText).not.toContain('pw');

    const fixture = localFixture(base, session1);
    const oldStore = emptyOldStore({
      manual: [manualItem('M-local', '本机商机')],
      privacyRevision: 3,
      privacy: { privateModelAllowed: true, personalContextAllowed: false },
    });
    await fixture.agentData.write('tender-radar', 'personal/store.json', JSON.stringify(oldStore), PRINCIPAL);
    const oldBytesBefore = readFileSync(join(base, 'agent-data', 'tender-radar', 'user-1', 'personal', 'store.json'), 'utf8');
    expect(await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.manual.save', { item: manualItem('M-A', '账号A商机') }))
      .toMatchObject({ ok: true });
    expect(readFileSync(join(base, 'agent-data', 'tender-radar', 'user-1', 'personal', 'store.json'), 'utf8')).toBe(oldBytesBefore);

    // Offline restart: same persisted ticket + binding, network down -> degraded but still confirmed A.
    const offlineFetch = vi.fn(async () => { throw new Error('offline'); }) as unknown as typeof fetch;
    const session2 = createSession(base, secrets, offlineFetch);
    await session2.init();
    session2.start();
    await session2.whenIdle();
    expect(session2.status().state).toBe('degraded');
    expect(session2.resolveAccount()).toEqual({ state: 'confirmed', accountKey: 'user-A' });
    const fixture2 = localFixture(base, session2);
    const loaded = await fixture2.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.load', {});
    expect(loaded).toMatchObject({ ok: true });
    const data = (loaded as { data: { manual: Array<{ id: string }>; shared: unknown[]; privacyRevision: number } }).data;
    expect(data.manual.map((entry) => entry.id)).toEqual(['M-A']);
    expect(data.privacyRevision).toBe(3);
    expect(readFileSync(join(base, 'agent-data', 'tender-radar', 'user-1', 'personal', 'store.json'), 'utf8')).toBe(oldBytesBefore);
    expect(existsSync(join(base, 'agent-data', 'tender-radar', 'user-1', 'personal', 'accounts', 'local'))).toBe(false);
  });

  it('N3: login A -> new login B without user.id + bootstrap failure => unconfirmed, never reads A; later bootstrap B binds B', async () => {
    const base = tempDir('radar-p1-1a-switch-');
    const secrets = new MemorySecrets();
    const routerState: RouterState = { token: 'spk_a', sessionId: 's-a', loginUser: { id: 'user-A', email: 'a@example.com' }, bootstrapUser: 'user-A' };
    const session = createSession(base, secrets, platformRouter(routerState) as unknown as typeof fetch);
    await session.init();
    expect(await session.login({ baseUrl: 'https://platform.example', email: 'a@example.com', password: 'pw' })).toEqual({ ok: true });
    const fixture = localFixture(base, session);
    expect(await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.manual.save', { item: manualItem('M-A', 'A 的商机') }))
      .toMatchObject({ ok: true });
    const accountAPath = join(base, 'agent-data', 'tender-radar', 'user-1', 'personal', 'accounts', 'user-A', 'store.json');
    const accountABytes = readFileSync(accountAPath, 'utf8');

    // Login B response has no user.id and bootstrap is offline.
    routerState.token = 'spk_b';
    routerState.sessionId = 's-b';
    routerState.loginUser = { email: 'b@example.com' };
    routerState.bootstrapFail = true;
    expect(await session.login({ baseUrl: 'https://platform.example', email: 'b@example.com', password: 'pw' }))
      .toEqual({ ok: true, bootstrapFailed: true });
    expect(session.resolveAccount()).toEqual({ state: 'unconfirmed' });
    const settingsAfterLogin = await loadSettings(base);
    expect(settingsAfterLogin.platform?.userId).toBeUndefined();
    expect(settingsAfterLogin.platform?.userIdBinding).toBeUndefined();
    const readSpy = vi.spyOn(fixture.agentData, 'read');
    expect(await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.load', {}))
      .toMatchObject({ ok: false, error: { code: 'IDENTITY_UNCONFIRMED' } });
    expect(readSpy.mock.calls.some(([, path]) => path.includes('personal/accounts/user-A'))).toBe(false);
    expect(readFileSync(accountAPath, 'utf8')).toBe(accountABytes);

    // Network returns and bootstrap identifies B.
    routerState.bootstrapFail = false;
    routerState.bootstrapUser = 'user-B';
    expect(await session.bootstrap()).toBe('ok');
    expect(session.resolveAccount()).toEqual({ state: 'confirmed', accountKey: 'user-B' });
    const settingsAfterB = await loadSettings(base);
    expect(settingsAfterB.platform?.userId).toBe('user-B');
    expect(settingsAfterB.platform?.userIdBinding?.ticketFingerprint).toBe(ticketFingerprint('spk_b'));
    expect(await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.manual.save', { item: manualItem('M-B', 'B 的商机') }))
      .toMatchObject({ ok: true });
    const loadedB = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.load', {});
    expect((loadedB as { data: { manual: Array<{ id: string }> } }).data.manual.map((entry) => entry.id)).toEqual(['M-B']);
    expect(readFileSync(accountAPath, 'utf8')).toBe(accountABytes);
  });

  it('logout/auth-failure clear the userId binding and keep account user buckets while hiding them', async () => {
    const base = tempDir('radar-p1-1a-logout-');
    const secrets = new MemorySecrets();
    const routerState: RouterState = { token: 'spk_a', sessionId: 's-a', loginUser: { id: 'user-A', email: 'a@example.com' }, bootstrapUser: 'user-A' };
    const session = createSession(base, secrets, platformRouter(routerState) as unknown as typeof fetch);
    await session.init();
    expect(await session.login({ baseUrl: 'https://platform.example', email: 'a@example.com', password: 'pw' })).toEqual({ ok: true });
    const fixture = localFixture(base, session);
    expect(await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.manual.save', { item: manualItem('M-A') }))
      .toMatchObject({ ok: true });
    await fixture.agentData.write('tender-radar', 'personal/store.json', JSON.stringify(emptyOldStore({
      manual: [manualItem('M-local')],
      privacyRevision: 5,
      privacy: { privateModelAllowed: true, personalContextAllowed: false },
    })), PRINCIPAL);
    const accountPath = join(base, 'agent-data', 'tender-radar', 'user-1', 'personal', 'accounts', 'user-A', 'store.json');
    const oldBytes = readFileSync(join(base, 'agent-data', 'tender-radar', 'user-1', 'personal', 'store.json'), 'utf8');
    expect(await session.logout()).toEqual({ ok: true });
    expect(session.resolveAccount()).toEqual({ state: 'local', accountKey: 'local' });
    const settings = await loadSettings(base);
    expect(settings.platform?.userId).toBeUndefined();
    expect(settings.platform?.userIdBinding).toBeUndefined();
    expect(existsSync(accountPath)).toBe(true);
    expect(readFileSync(join(base, 'agent-data', 'tender-radar', 'user-1', 'personal', 'store.json'), 'utf8')).toBe(oldBytes);
    const loadedLocal = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.load', {});
    const localData = (loadedLocal as { data: { manual: Array<{ id: string }>; privacyRevision: number } }).data;
    expect(localData.manual.map((entry) => entry.id)).toEqual(['M-local']);
    expect(localData.privacyRevision).toBe(5);

    // Re-login same account then auth failure also clears the binding.
    expect(await session.login({ baseUrl: 'https://platform.example', email: 'a@example.com', password: 'pw' })).toEqual({ ok: true });
    expect(session.resolveAccount()).toEqual({ state: 'confirmed', accountKey: 'user-A' });
    await session.handleAuthFailure('expired');
    expect(session.resolveAccount().state).not.toBe('confirmed');
    const afterFailure = await loadSettings(base);
    expect(afterFailure.platform?.userId).toBeUndefined();
    expect(afterFailure.platform?.userIdBinding).toBeUndefined();
  });

  it('B success clears A cloud cache, sync state, attachment index/bytes, legacy paths, snapshots and capability state', async () => {
    const base = tempDir('radar-p1-1a-switch-cleanup-');
    const audit = { append: vi.fn(async (event: Record<string, unknown>) => ({ ...event, id: 'audit', ts: 1 })) } as unknown as AuditStore;
    const safeStorage = {
      isEncryptionAvailable: () => true,
      encryptString: (value: string) => Buffer.from(value),
      decryptString: (value: Buffer) => value.toString('utf8'),
    };
    const agentData = new AgentDataService({ dataDir: base, audit, safeStorage });
    const secrets = new MemorySecrets();
    const routerState: RouterState = { token: 'spk_a', sessionId: 's-a', loginUser: { id: 'user-A', email: 'a@example.com' }, bootstrapUser: 'user-A' };
    let deps: RadarAccountChangeDeps = {};
    const sessionRef: { current?: PlatformSession } = {};
    const session = new PlatformSession({
      dataDir: base, secrets, clientVersion: '0.1.8',
      fetchImpl: platformRouter(routerState) as unknown as typeof fetch,
      deviceName: 'TEST / user', probeTimeoutMs: 100, requestTimeoutMs: 100,
      onAccountChanged: async (change) => { await handleRadarAccountChange(deps, change); },
    });
    sessionRef.current = session;
    await session.init();
    const lifecycle = new RadarLifecycleService({ dataDir: base, resolveAccount: () => session.resolveAccount(), now: () => 1_700_000_000_000 });
    const attachments = new TenderRadarAttachmentCache({ agentData, lifecycle, resolveAccount: () => session.resolveAccount(), now: () => 1_700_000_000_000 });
    const snapshots = new TenderRadarViewSnapshots();
    const probe = new RadarCapabilityProbe({ now: () => 1_700_000_000_000 });
    deps = { lifecycle, capabilities: probe, attachments, snapshots, principal: PRINCIPAL };

    expect(await session.login({ baseUrl: 'https://platform.example', email: 'a@example.com', password: 'pw' })).toEqual({ ok: true });
    lifecycle.upsertTenderFromList('user-A', { id: 'T-A', revision: 1, title: 'A 商机', archiveState: 'active' });
    lifecycle.ensureSyncState('user-A');
    lifecycle.commitSyncToken('user-A', 'token-A', { full: true });
    expect(lifecycle.listTenders('user-A')).toHaveLength(1);
    expect(await attachments.writeAttachment(PRINCIPAL, { id: 'T-A', version: 1, attachmentsVersion: 0 }, 'a1', 'a.pdf', new Uint8Array([1, 2, 3])))
      .toMatchObject({ ok: true });
    await agentData.write('tender-radar', 'radar-cache/attachments/T-A/v1/a1.pdf', Buffer.from([9]).toString('base64'), PRINCIPAL);
    snapshots.set('session:session-1', { visible: [] }, 'user-1');
    const readyFetch = vi.fn(async () => json({ userId: 'user-A', capabilities: { lifecycle: true, delta: true, annotations: true, writeIdempotency: true } })) as unknown as typeof fetch;
    expect((await probe.probe({ accountKey: 'user-A', baseUrl: 'https://platform.example', token: 'spk_a', fetchImpl: readyFetch })).state).toBe('ready');
    // User bucket A exists and must survive the account switch.
    await agentData.write('tender-radar', 'personal/accounts/user-A/store.json', JSON.stringify({ manual: [manualItem('M-A')], overlays: {}, annotationDrafts: {} }), PRINCIPAL);

    routerState.token = 'spk_b';
    routerState.sessionId = 's-b';
    routerState.loginUser = { id: 'user-B', email: 'b@example.com' };
    routerState.bootstrapUser = 'user-B';
    expect(await session.login({ baseUrl: 'https://platform.example', email: 'b@example.com', password: 'pw' })).toEqual({ ok: true });
    expect(session.resolveAccount()).toEqual({ state: 'confirmed', accountKey: 'user-B' });
    expect(lifecycle.listTenders('user-A')).toEqual([]);
    expect(lifecycle.getSyncState('user-A')).toBeUndefined();
    expect(lifecycle.listAttachmentIndex('user-A')).toEqual([]);
    expect(await agentData.read('tender-radar', 'radar-cache/accounts/user-A/attachments/T-A/v0/a1.pdf', PRINCIPAL))
      .toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(await agentData.read('tender-radar', 'radar-cache/attachments/T-A/v1/a1.pdf', PRINCIPAL))
      .toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(snapshots.size).toBe(0);
    expect(probe.snapshot('user-A').state).toBe('capability_unknown');
    expect(await agentData.read('tender-radar', 'personal/accounts/user-A/store.json', PRINCIPAL)).toMatchObject({ ok: true });

    // Logout runs the same cleanup for the current account (B) but keeps all user buckets.
    lifecycle.upsertTenderFromList('user-B', { id: 'T-B', revision: 1, title: 'B 商机', archiveState: 'active' });
    expect(await attachments.writeAttachment(PRINCIPAL, { id: 'T-B', version: 1, attachmentsVersion: 0 }, 'b1', 'b.pdf', new Uint8Array([7])))
      .toMatchObject({ ok: true });
    await agentData.write('tender-radar', 'radar-cache/attachments/T-B/v1/b1.pdf', Buffer.from([8]).toString('base64'), PRINCIPAL);
    await agentData.write('tender-radar', 'personal/accounts/user-B/store.json', JSON.stringify({ manual: [manualItem('M-B')], overlays: {}, annotationDrafts: {} }), PRINCIPAL);
    snapshots.set('session:session-1', { visible: [] }, 'user-1');
    expect(await session.logout()).toEqual({ ok: true });
    expect(session.resolveAccount()).toEqual({ state: 'local', accountKey: 'local' });
    expect(lifecycle.listTenders('user-B')).toEqual([]);
    expect(lifecycle.listAttachmentIndex('user-B')).toEqual([]);
    expect(await agentData.read('tender-radar', 'radar-cache/accounts/user-B/attachments/T-B/v0/b1.pdf', PRINCIPAL))
      .toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(await agentData.read('tender-radar', 'radar-cache/attachments/T-B/v1/b1.pdf', PRINCIPAL))
      .toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(snapshots.size).toBe(0);
    expect(await agentData.read('tender-radar', 'personal/accounts/user-A/store.json', PRINCIPAL)).toMatchObject({ ok: true });
    expect(await agentData.read('tender-radar', 'personal/accounts/user-B/store.json', PRINCIPAL)).toMatchObject({ ok: true });
    lifecycle.close();
  }, 15_000);

  it('capability_unknown blocks first tool writes without issuing any request', async () => {
    const base = tempDir('radar-p1-1a-capability-guard-');
    const fixture = fixedAccountFixture(base, { state: 'confirmed', accountKey: 'user-A' });
    fixture.runtime.radarCapabilities = new RadarCapabilityProbe();
    const request = vi.fn(async () => ({ ok: true as const, data: {} }));
    const write = await tenderRadarRemoteExecutor(fixture.runtime)({
      toolName: 'tender.status', args: { targetTenderId: 'T-1', status: 'following' }, owner: OWNER,
      targetTenderId: 'T-1', target: { id: 'T-1' }, request,
    });
    expect(write).toMatchObject({ ok: false, error: { code: 'CAPABILITY_UNKNOWN' } });
    expect(request).not.toHaveBeenCalled();
  });
});

describe('P1-1a local buckets, merged view and personal.* routing', () => {
  const draft = (body: string) => ({ body, updatedAt: '2026-12-24T10:00:00+08:00', baseRevision: 2 });

  it('account bucket never stores shared/privacy; merged view reads old shared/privacy read-only; A data never appears in B', async () => {
    const base = tempDir('radar-p1-1a-buckets-');
    const fixture = fixedAccountFixture(base, { state: 'confirmed', accountKey: 'user-A' });
    const oldStore = emptyOldStore({
      manual: [manualItem('M-local', '旧桶本机商机')],
      shared: [{ privateId: 'M-shared', tenderId: 'T-shared', sharedAt: '2026-12-01T00:00:00Z', item: manualItem('M-shared') }],
      overlays: { 'T-old': [{ id: 'N-old', tenderId: 'T-old', text: '旧桶批注', createdAt: '2026-12-01T00:00:00Z', basedOn: 0 }] },
      privacy: { privateModelAllowed: true, personalContextAllowed: false },
      privacyRevision: 7, privacyState: 'active',
    });
    const oldPath = join(base, 'agent-data', 'tender-radar', 'user-1', 'personal', 'store.json');
    await fixture.agentData.write('tender-radar', 'personal/store.json', JSON.stringify(oldStore), PRINCIPAL);
    const oldBytes = readFileSync(oldPath, 'utf8');
    const accountAPath = join(base, 'agent-data', 'tender-radar', 'user-1', 'personal', 'accounts', 'user-A', 'store.json');
    await fixture.agentData.write('tender-radar', 'personal/accounts/user-A/store.json', JSON.stringify({
      manual: [manualItem('M-A', 'A 的商机')],
      overlays: { 'T-A': [{ id: 'N-A', tenderId: 'T-A', text: 'A 的批注', createdAt: '2026-12-01T00:00:00Z', basedOn: 0 }] },
      annotationDrafts: { 'T-A': draft('A 草稿') },
      // Hostile extras must be ignored, never read into the merged view, and stripped on write.
      shared: [{ privateId: 'M-fake', tenderId: 'T-fake', sharedAt: '2026-12-01T00:00:00Z', item: manualItem('M-fake') }],
      privacy: { privateModelAllowed: false, personalContextAllowed: true },
      isolatedSessions: ['EVIL'],
    }), PRINCIPAL);
    const accountABytes = readFileSync(accountAPath, 'utf8');

    const loadedA = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.load', {});
    expect(loadedA).toMatchObject({ ok: true });
    const dataA = (loadedA as { data: Record<string, unknown> }).data;
    expect((dataA.manual as Array<{ id: string }>).map((entry) => entry.id)).toEqual(['M-A']);
    expect(Object.keys(dataA.overlays as Record<string, unknown>)).toEqual(['T-A']);
    expect(Object.keys(dataA.annotationDrafts as Record<string, unknown>)).toEqual(['T-A']);
    expect((dataA.shared as Array<{ privateId: string }>).map((entry) => entry.privateId)).toEqual(['M-shared']);
    expect(dataA.privacyRevision).toBe(7);
    expect(dataA.privacy).toEqual({ privateModelAllowed: true, personalContextAllowed: false });
    expect(dataA.isolatedSessions).toEqual([]);
    // personal.load is a read-only aggregation: neither file changed.
    expect(readFileSync(oldPath, 'utf8')).toBe(oldBytes);
    expect(readFileSync(accountAPath, 'utf8')).toBe(accountABytes);

    // A write to the account bucket strips shared/privacy and leaves the old bucket untouched.
    expect(await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.notes.set', {
      tenderId: 'T-A', notes: [{ id: 'N-A', tenderId: 'T-A', text: '更新后的批注', createdAt: '2026-12-01T00:00:00Z', basedOn: 0 }],
    })).toMatchObject({ ok: true });
    const accountAJson = JSON.parse(readFileSync(accountAPath, 'utf8')) as Record<string, unknown>;
    expect(Object.keys(accountAJson).sort()).toEqual(['annotationDrafts', 'manual', 'overlays']);
    expect(accountAJson).not.toHaveProperty('shared');
    expect(accountAJson).not.toHaveProperty('privacy');
    expect(readFileSync(oldPath, 'utf8')).toBe(oldBytes);

    // Account B sees only its own bucket + old shared read-only; never A manual/overlays/drafts.
    fixture.setAccount({ state: 'confirmed', accountKey: 'user-B' });
    await fixture.agentData.write('tender-radar', 'personal/accounts/user-B/store.json', JSON.stringify({
      manual: [manualItem('M-B', 'B 的商机')], overlays: {}, annotationDrafts: {},
    }), PRINCIPAL);
    const loadedB = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.load', {});
    const dataB = (loadedB as { data: Record<string, unknown> }).data;
    expect((dataB.manual as Array<{ id: string }>).map((entry) => entry.id)).toEqual(['M-B']);
    expect(dataB.overlays).toEqual({});
    expect(dataB.annotationDrafts).toEqual({});
    expect((dataB.shared as Array<{ privateId: string }>).map((entry) => entry.privateId)).toEqual(['M-shared']);
    expect(dataB.privacyRevision).toBe(7);
    expect(JSON.stringify(dataB)).not.toContain('M-A');
    expect(JSON.stringify(dataB)).not.toContain('A 草稿');
  });

  it('archiveShared writes shared only to the old bucket, retries idempotently after partial failure, and privacy switches are not reset by switching', async () => {
    const base = tempDir('radar-p1-1a-archive-');
    const fixture = fixedAccountFixture(base, { state: 'confirmed', accountKey: 'user-A' });
    const oldPath = join(base, 'agent-data', 'tender-radar', 'user-1', 'personal', 'store.json');
    await fixture.agentData.write('tender-radar', 'personal/store.json', JSON.stringify(emptyOldStore({ manual: [manualItem('M-local')] })), PRINCIPAL);
    expect(await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.manual.save', { item: manualItem('M-A', 'A 商机') }))
      .toMatchObject({ ok: true });
    expect(await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.notes.set', {
      tenderId: 'M-A', notes: [{ id: 'N-A', tenderId: 'M-A', text: 'A 批注', createdAt: '2026-12-01T00:00:00Z', basedOn: 0 }],
    })).toMatchObject({ ok: true });
    const oldBytesBefore = readFileSync(oldPath, 'utf8');

    // Fail the second (account bucket) mutation once to simulate a partial archive.
    let failNextAccountMutate = true;
    const originalMutate = fixture.agentData.mutate.bind(fixture.agentData);
    vi.spyOn(fixture.agentData, 'mutate').mockImplementation(async (agentId, path, principal, mutator) => {
      if (failNextAccountMutate && path.includes('/accounts/')) {
        failNextAccountMutate = false;
        return { ok: false, error: { code: 'IO', message: 'simulated write failure' } };
      }
      return originalMutate(agentId, path, principal, mutator);
    });
    const first = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.archive', {
      item: manualItem('M-A', 'A 商机'), tenderId: 'T-arch',
    });
    expect(first).toMatchObject({ ok: false, error: { code: 'IO' } });
    const oldAfterFailure = JSON.parse(readFileSync(oldPath, 'utf8')) as { shared: Array<{ privateId: string; tenderId: string }>; manual: Array<{ id: string }> };
    expect(oldAfterFailure.shared.some((entry) => entry.privateId === 'M-A' && entry.tenderId === 'T-arch')).toBe(true);
    expect(oldAfterFailure.manual.map((entry) => entry.id)).toContain('M-local');
    // Manual still exists in account bucket -> retry completes idempotently.
    const retried = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.archive', {
      item: manualItem('M-A', 'A 商机'), tenderId: 'T-arch',
    });
    expect(retried).toMatchObject({ ok: true });
    const retriedData = (retried as { data: { manual: Array<{ id: string }>; shared: Array<{ privateId: string }>; overlays: Record<string, Array<{ id: string; tenderId: string }>> } }).data;
    expect(retriedData.manual.map((entry) => entry.id)).not.toContain('M-A');
    expect(retriedData.shared.filter((entry) => entry.privateId === 'M-A' && entry.tenderId === 'T-arch')).toHaveLength(1);
    expect(retriedData.overlays['T-arch']?.map((note) => note.id)).toEqual(['N-A']);
    const accountAJson = JSON.parse(readFileSync(join(base, 'agent-data', 'tender-radar', 'user-1', 'personal', 'accounts', 'user-A', 'store.json'), 'utf8')) as Record<string, unknown>;
    expect(accountAJson).not.toHaveProperty('shared');
    expect((accountAJson.manual as Array<{ id: string }>).map((entry) => entry.id)).not.toContain('M-A');
    const oldAfterRetry = JSON.parse(readFileSync(oldPath, 'utf8')) as { shared: Array<{ privateId: string }> };
    expect(oldAfterRetry.shared.filter((entry) => entry.privateId === 'M-A')).toHaveLength(1);
    expect(oldAfterRetry).not.toEqual(JSON.parse(oldBytesBefore));

    // Privacy switch writes old bucket only and survives account switch.
    expect(await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.privacy.prepare', {
      privacy: { privateModelAllowed: true, personalContextAllowed: true },
    })).toMatchObject({ ok: true });
    expect(await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.privacy.prepare', {
      privacy: { privateModelAllowed: false, personalContextAllowed: true },
    })).toMatchObject({ ok: true, data: { revision: 1, restricting: true } });
    const privacyBeforeSwitch = JSON.parse(readFileSync(oldPath, 'utf8')) as {
      privacyRevision: number; privacyState: string; privacy: { personalContextAllowed: boolean };
    };
    expect(privacyBeforeSwitch.privacyRevision).toBe(1);
    expect(privacyBeforeSwitch.privacyState).toBe('revoking');
    expect(privacyBeforeSwitch.privacy.personalContextAllowed).toBe(true);
    fixture.setAccount({ state: 'confirmed', accountKey: 'user-B' });
    const loadedB = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.load', {});
    expect(loadedB).toMatchObject({ ok: true, data: { privacyRevision: 1, privacy: { personalContextAllowed: true } } });
    expect(readFileSync(oldPath, 'utf8')).toContain('"privacyRevision":1');
  });

  it('contact.delete removes sealed refs from the current account manual and the old shared record without touching old manual', async () => {
    const base = tempDir('radar-p1-1a-contact-');
    const fixture = fixedAccountFixture(base, { state: 'confirmed', accountKey: 'user-A' });
    const oldPath = join(base, 'agent-data', 'tender-radar', 'user-1', 'personal', 'store.json');
    await fixture.agentData.write('tender-radar', 'personal/store.json', JSON.stringify(emptyOldStore({
      manual: [manualItem('M-local')],
    })), PRINCIPAL);
    expect(await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.manual.save', {
      item: manualItem('M-A'), contactSecrets: { name: '张主任', phone: '13800138000' },
    })).toMatchObject({ ok: true });
    const manualContact = (await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.load', {})) as {
      data: { manual: Array<{ id: string; contact?: { name?: { ref: string }; phone?: { ref: string } } }>; privacyRevision: number };
    };
    const accountContact = manualContact.data.manual.find((entry) => entry.id === 'M-A')?.contact;
    expect(accountContact?.name?.ref).toBeTruthy();
    // Old shared record has its own sealed refs.
    const sharedName = await fixture.agentData.seal('tender-radar', '李主任', PRINCIPAL);
    const sharedPhone = await fixture.agentData.seal('tender-radar', '13900139000', PRINCIPAL);
    expect(sharedName.ok && sharedPhone.ok).toBe(true);
    const sharedRefs = { name: { ref: (sharedName as { ref: string }).ref }, phone: { ref: (sharedPhone as { ref: string }).ref } };
    const oldWithShared = emptyOldStore({
      manual: [manualItem('M-local')],
      shared: [{ privateId: 'M-shared', tenderId: 'T-shared', sharedAt: '2026-12-01T00:00:00Z', item: { ...manualItem('M-shared'), contact: sharedRefs } }],
    });
    await fixture.agentData.write('tender-radar', 'personal/store.json', JSON.stringify(oldWithShared), PRINCIPAL);
    const oldManualBefore = JSON.stringify(JSON.parse(readFileSync(oldPath, 'utf8')).manual);
    // Remove manual account refs and old shared refs for ownerId T-shared? Use manual owner id and shared tender id separately:
    // First remove shared record contact by its tenderId.
    expect(await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.contact.delete', { ownerId: 'T-shared' }))
      .toMatchObject({ ok: true });
    expect(await fixture.agentData.unseal('tender-radar', sharedRefs.name.ref, PRINCIPAL)).toMatchObject({ ok: false });
    expect(JSON.parse(readFileSync(oldPath, 'utf8')).shared[0].item.contact).toBeUndefined();
    expect(JSON.stringify(JSON.parse(readFileSync(oldPath, 'utf8')).manual)).toBe(oldManualBefore);
    // Then remove the current account manual contact.
    expect(await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.contact.delete', { ownerId: 'M-A' }))
      .toMatchObject({ ok: true });
    expect(await fixture.agentData.unseal('tender-radar', accountContact!.name!.ref, PRINCIPAL)).toMatchObject({ ok: false });
    const loaded = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.load', {});
    expect((loaded as { data: { manual: Array<{ id: string; contact?: unknown }>; shared: Array<{ item: { contact?: unknown } }> } }).data.manual[0].contact).toBeUndefined();
    expect((loaded as { data: { shared: Array<{ item: { contact?: unknown } }> } }).data.shared[0].item.contact).toBeUndefined();
  }, 15_000);
});

describe('P1-1a annotationDrafts validation, privacy and lifecycle', () => {
  it('draft save -> load -> still there (trimmed fields), delete after publish success removes it; trim-empty deletes', async () => {
    const base = tempDir('radar-p1-1a-drafts-');
    const fixture = fixedAccountFixture(base, { state: 'confirmed', accountKey: 'user-A' });
    const saved = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.annotation.draft.save', {
      tenderId: 'T-1',
      draft: { annotationId: 'N-1', body: '  正文内容  ', updatedAt: '2026-12-24T10:00:00+08:00', baseRevision: 5 },
    });
    expect(saved).toMatchObject({ ok: true });
    const loaded = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.load', {});
    const draft = (loaded as { data: { annotationDrafts: Record<string, { annotationId?: string; body: string; updatedAt: string; baseRevision: number }> } }).data.annotationDrafts['T-1'];
    expect(draft).toEqual({ annotationId: 'N-1', body: '正文内容', updatedAt: '2026-12-24T10:00:00+08:00', baseRevision: 5 });
    // Publish success calls draft.delete; reload no longer has the draft.
    expect(await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.annotation.draft.delete', { tenderId: 'T-1' }))
      .toMatchObject({ ok: true });
    const afterDelete = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.load', {});
    expect((afterDelete as { data: { annotationDrafts: Record<string, unknown> } }).data.annotationDrafts).toEqual({});

    expect(await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.annotation.draft.save', {
      tenderId: 'T-1', draft: { body: '保留草稿', updatedAt: '2026-12-24T10:00:00Z', baseRevision: 1 },
    })).toMatchObject({ ok: true });
    // Trim-empty body deletes the draft key instead of storing an empty body.
    expect(await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.annotation.draft.save', {
      tenderId: 'T-1', draft: { body: '   \n\t ', updatedAt: '2026-12-24T10:00:00Z', baseRevision: 1 },
    })).toMatchObject({ ok: true });
    const emptyLoaded = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.load', {});
    expect((emptyLoaded as { data: { annotationDrafts: Record<string, unknown> } }).data.annotationDrafts).toEqual({});
  });

  it('rejects invalid drafts and contact data without overwriting the old draft; accepts 20000 emoji boundary and enforces 1000 entries', async () => {
    const base = tempDir('radar-p1-1a-draft-invalid-');
    const fixture = fixedAccountFixture(base, { state: 'confirmed', accountKey: 'user-A' });
    const save = (tenderId: unknown, draft: unknown) => fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.annotation.draft.save', { tenderId, draft });
    const good = { body: '旧草稿', updatedAt: '2026-12-24T10:00:00Z', baseRevision: 3 };
    expect(await save('T-1', good)).toMatchObject({ ok: true });
    const current = async () => {
      const loaded = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.load', {});
      return (loaded as { data: { annotationDrafts: Record<string, Record<string, unknown>> } }).data.annotationDrafts;
    };

    for (const [tenderId, bad] of [
      ['../bad', good],
      ['T-1', { ...good, body: 'a'.repeat(20_001) }],
      ['T-1', { ...good, body: '😀'.repeat(20_001) }],
      ['T-1', { ...good, baseRevision: -1 }],
      ['T-1', { ...good, baseRevision: 1.5 }],
      ['T-1', { ...good, updatedAt: 'not-a-timestamp' }],
      ['T-1', { ...good, annotationId: '../bad' }],
    ] as const) {
      const result = await save(tenderId, bad);
      expect(result, JSON.stringify(bad).slice(0, 80)).toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
      expect((await current())['T-1']).toMatchObject({ body: '旧草稿', baseRevision: 3 });
    }
    const contact = await save('T-1', { ...good, body: '联系电话 13800138000' });
    expect(contact).toMatchObject({ ok: false, error: { code: 'CONTACT_DATA_DENIED' } });
    expect((await current())['T-1']).toMatchObject({ body: '旧草稿' });

    // 20000 code points (4-byte emoji = 80000 UTF-8 bytes) is accepted.
    const emoji = '😀'.repeat(20_000);
    expect(await save('T-emoji', { body: emoji, updatedAt: '2026-12-24T10:00:00Z', baseRevision: 0 })).toMatchObject({ ok: true });
    expect((await current())['T-emoji']?.body).toBe(emoji);

    // Limit: 1000 entries max; new key rejected, overwriting an existing key still allowed.
    const drafts = Object.fromEntries(Array.from({ length: 1000 }, (_, index) => [`T-${index}`, {
      body: '草稿', updatedAt: '2026-12-24T10:00:00Z', baseRevision: 0,
    }]));
    await fixture.agentData.write('tender-radar', 'personal/accounts/user-A/store.json', JSON.stringify({
      manual: [], overlays: {}, annotationDrafts: drafts,
    }), PRINCIPAL);
    expect(await save('T-overflow', { body: '新草稿', updatedAt: '2026-12-24T10:00:00Z', baseRevision: 0 }))
      .toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
    expect(await save('T-0', { body: '覆盖旧键', updatedAt: '2026-12-24T10:00:00Z', baseRevision: 0 })).toMatchObject({ ok: true });
    expect((await current())['T-0']?.body).toBe('覆盖旧键');
  }, 15_000);

  it('drafts are isolated per account and unconfirmed identities cannot save/delete drafts', async () => {
    const base = tempDir('radar-p1-1a-draft-isolation-');
    const fixture = fixedAccountFixture(base, { state: 'confirmed', accountKey: 'user-A' });
    expect(await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.annotation.draft.save', {
      tenderId: 'T-1', draft: { body: 'A 的草稿', updatedAt: '2026-12-24T10:00:00Z', baseRevision: 0 },
    })).toMatchObject({ ok: true });
    fixture.setAccount({ state: 'confirmed', accountKey: 'user-B' });
    const loadedB = await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.load', {});
    expect((loadedB as { data: { annotationDrafts: Record<string, unknown> } }).data.annotationDrafts).toEqual({});
    fixture.setAccount({ state: 'unconfirmed' });
    expect(await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.load', {}))
      .toMatchObject({ ok: false, error: { code: 'IDENTITY_UNCONFIRMED' } });
    expect(await fixture.hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.annotation.draft.delete', { tenderId: 'T-1' }))
      .toMatchObject({ ok: false, error: { code: 'IDENTITY_UNCONFIRMED' } });
  });
});
