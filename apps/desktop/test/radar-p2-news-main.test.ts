// @vitest-environment node
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AuditStore } from '@sparkii/approval';
import { TENDER_RADAR_SERVICE, TenderRadarClient, type TenderRadarTransportRequest } from '@sparkii/connectors';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentDataService, AgentDataSessionRegistry } from '../electron/main/agent-data-service.js';
import { ExternalServiceHub } from '../electron/main/external-service.js';
import { registerTenderRadarExternalService } from '../electron/main/external-service-registration.js';
import { RadarCapabilityProbe } from '../electron/main/radar-capability-probe.js';
import { RadarLifecycleService } from '../electron/main/radar-lifecycle-service.js';
import { cleanNewsRead, parseAccountStore, serializeAccountStore } from '../electron/main/tender-radar-personal-store.js';
import { extractOpportunityId, P2_WRITE_ACTIONS } from '../electron/main/radar-opportunity-write.js';
import type { RadarAccountResolution } from '../electron/main/tender-radar-account.js';
import { PersonalStore } from '../agents/tender-radar/surface/personal-store.js';
import { ConnectorTransport, describeError, describeFailure } from '../agents/tender-radar/surface/api-client.js';
import type { Runtime } from '../electron/main/runtime.js';
import { radarCapabilityGates } from '../agents/tender-radar/surface/capability-gates.js';

const bases: string[] = [];
const OWNER = 'session:session-1';
const PRINCIPAL = { principalId: 'user-1', sessionId: 'session-1' };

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
    encryptString: (value: string) => Buffer.concat([Buffer.from('enc:'), Buffer.from(value)]),
    decryptString: (value: Buffer) => Buffer.from(value.subarray(4)).toString('utf8'),
  };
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
function accountPath(base: string, accountKey: string): string {
  return join(base, 'agent-data', 'tender-radar', 'user-1', 'personal', 'accounts', accountKey, 'store.json');
}
function oldPath(base: string): string {
  return join(base, 'agent-data', 'tender-radar', 'user-1', 'personal', 'store.json');
}
function seedFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, 'utf8');
}

function fixedAccountFixture(base: string, initial: RadarAccountResolution = { state: 'confirmed', accountKey: 'user-A' }) {
  let resolution = initial;
  let platformState = 'live';
  const platform = {
    resolveAccount: () => resolution,
    knowledgeConnection: () => null,
    status: () => ({ state: platformState }),
  };
  const audit = { append: vi.fn(async (event: Record<string, unknown>) => ({ ...event, id: 'audit', ts: 1 })) } as unknown as AuditStore;
  const agentData = new AgentDataService({ dataDir: base, audit, safeStorage: safeStorage() });
  const agentDataSessions = new AgentDataSessionRegistry();
  agentDataSessions.register('session-1', 'user-1');
  const runtime = {
    dataDir: base, audit, subject: { userId: 'user-1' }, agentData, agentDataSessions,
    chatSessions: new Map(), executor: { register: vi.fn() }, platform,
  } as unknown as Runtime;
  const hub = new ExternalServiceHub({
    dataDir: base, audit, safeStorage: safeStorage(),
    fetchImpl: vi.fn(async () => json({ code: 404 }, 404)) as unknown as typeof fetch,
  });
  registerTenderRadarExternalService(hub, runtime);
  return {
    hub, runtime, agentData, audit,
    setAccount(next: RadarAccountResolution) { resolution = next; },
    setPlatformState(next: string) { platformState = next; },
    async call(action: string, args: Record<string, unknown> = {}) {
      return hub.invokeLocalAction(OWNER, 'tender-radar', action, args) as Promise<{ ok: boolean; data?: Record<string, unknown>; error?: { code: string; message: string } }>;
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true });
});

describe('P2-News main storage · newsRead account bucket (C2 §2.6 / §1.4)', () => {
  it('round-trip mark/load/overwrite/unmark; missing unmark is idempotent', async () => {
    const fixture = fixedAccountFixture(tempDir('radar-p2-news-crud-'));
    const marked = await fixture.call('radar.news.read.mark', { id: 'N-1', readAt: '2026-12-25T10:00:00+08:00' });
    expect(marked).toMatchObject({ ok: true, data: { newsRead: { 'N-1': '2026-12-25T10:00:00+08:00' } } });
    const loaded = await fixture.call('personal.load');
    expect(loaded).toMatchObject({ ok: true, data: { newsRead: { 'N-1': '2026-12-25T10:00:00+08:00' } } });
    const got = await fixture.call('radar.news.read.get');
    expect(got).toEqual({ ok: true, data: { newsRead: { 'N-1': '2026-12-25T10:00:00+08:00' } } });
    await fixture.call('radar.news.read.mark', { id: 'N-1', readAt: '2026-12-25T11:00:00+08:00' });
    expect((await fixture.call('radar.news.read.get')).data).toEqual({ newsRead: { 'N-1': '2026-12-25T11:00:00+08:00' } });
    const unmarked = await fixture.call('radar.news.read.unmark', { id: 'N-1' });
    expect(unmarked).toEqual({ ok: true, data: { newsRead: {} } });
    expect(await fixture.call('radar.news.read.unmark', { id: 'N-missing' })).toEqual({ ok: true, data: { newsRead: {} } });
    expect(await fixture.call('radar.news.read.mark', { id: 'bad/id', readAt: '2026-12-25T10:00:00+08:00' })).toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
    expect(await fixture.call('radar.news.read.mark', { id: 'N-2', readAt: 'not-a-time' })).toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
  });

  it('trims to 2000 newest with deterministic tie-break (same readAt drops lexicographically smaller ids) and drops invalid entries per-key', async () => {
    const base = tempDir('radar-p2-news-cap-');
    const fixture = fixedAccountFixture(base);
    const seeded: Record<string, string> = {};
    for (let index = 0; index < 2001; index += 1) {
      const id = `N-${String(index).padStart(4, '0')}`;
      seeded[id] = new Date(Date.parse('2026-01-01T00:00:00Z') + index * 1000).toISOString();
    }
    seeded['bad/id'] = '2026-01-01T00:00:00Z';
    seeded['N-bad-time'] = 'yesterday';
    seedFile(accountPath(base, 'user-A'), JSON.stringify({ manual: [], overlays: {}, annotationDrafts: {}, newsRead: seeded }));
    await fixture.call('radar.news.read.unmark', { id: 'N-does-not-exist' });
    const after = JSON.parse(readFileSync(accountPath(base, 'user-A'), 'utf8')) as { newsRead: Record<string, string> };
    expect(Object.keys(after.newsRead)).toHaveLength(2000);
    expect(after.newsRead['N-0000']).toBeUndefined();
    expect(after.newsRead['N-0001']).toBeDefined();
    expect(after.newsRead['N-2000']).toBeDefined();
    expect(after.newsRead['bad/id']).toBeUndefined();
    expect(after.newsRead['N-bad-time']).toBeUndefined();
    // Same readAt: keep lexicographically later 2000, drop N-0000.
    const tied: Record<string, string> = {};
    const same = '2026-03-01T00:00:00.000Z';
    for (let index = 0; index < 2001; index += 1) tied[`N-${String(index).padStart(4, '0')}`] = same;
    expect(Object.keys(cleanNewsRead(tied))).toHaveLength(2000);
    expect(cleanNewsRead(tied)['N-0000']).toBeUndefined();
    expect(cleanNewsRead(tied)['N-2000']).toBeDefined();
    expect(Object.keys(cleanNewsRead('not-an-object' as unknown))).toEqual([]);
    expect(Object.keys(cleanNewsRead([] as unknown))).toEqual([]);
    // Adding another entry after cap keeps the file at 2000 (never grows unbounded).
    await fixture.call('radar.news.read.mark', { id: 'N-new', readAt: '2027-01-01T00:00:00Z' });
    const next = JSON.parse(readFileSync(accountPath(base, 'user-A'), 'utf8')) as { newsRead: Record<string, string> };
    expect(Object.keys(next.newsRead)).toHaveLength(2000);
    expect(next.newsRead['N-new']).toBe('2027-01-01T00:00:00Z');
  });

  it('isolates newsRead across accounts; logout/switch never writes old bucket or shared/privacy', async () => {
    const base = tempDir('radar-p2-news-isolation-');
    const fixture = fixedAccountFixture(base);
    const old = emptyOldStore({ manual: [manualItem('M-old')] });
    seedFile(oldPath(base), JSON.stringify(old));
    const oldBytes = readFileSync(oldPath(base), 'utf8');
    await fixture.call('radar.news.read.mark', { id: 'N-A', readAt: '2026-12-25T10:00:00+08:00' });
    fixture.setAccount({ state: 'confirmed', accountKey: 'user-B' });
    const loadedB = await fixture.call('personal.load');
    expect((loadedB.data as { newsRead?: unknown }).newsRead).toEqual({});
    expect(JSON.stringify(loadedB.data)).not.toContain('N-A');
    fixture.setAccount({ state: 'local', accountKey: 'local' });
    expect(await fixture.call('radar.news.read.get')).toEqual({ ok: true, data: { newsRead: {} } });
    fixture.setAccount({ state: 'confirmed', accountKey: 'user-A' });
    expect((await fixture.call('radar.news.read.get')).data).toEqual({ newsRead: { 'N-A': '2026-12-25T10:00:00+08:00' } });
    expect(readFileSync(oldPath(base), 'utf8')).toBe(oldBytes);
    const oldJson = JSON.parse(readFileSync(oldPath(base), 'utf8')) as Record<string, unknown>;
    expect(oldJson).not.toHaveProperty('newsRead');
    const accountJson = JSON.parse(readFileSync(accountPath(base, 'user-A'), 'utf8')) as Record<string, unknown>;
    expect(accountJson).not.toHaveProperty('shared');
    expect(accountJson).not.toHaveProperty('privacy');
    expect(accountJson).not.toHaveProperty('isolatedSessions');
  });

  it('local/unconfirmed reject writes with IDENTITY_UNCONFIRMED and create no bucket/old file', async () => {
    const localBase = tempDir('radar-p2-news-local-');
    const local = fixedAccountFixture(localBase, { state: 'local', accountKey: 'local' });
    seedFile(oldPath(localBase), JSON.stringify(emptyOldStore()));
    const oldBytes = readFileSync(oldPath(localBase), 'utf8');
    expect(await local.call('radar.news.read.get')).toEqual({ ok: true, data: { newsRead: {} } });
    expect(await local.call('radar.news.read.mark', { id: 'N-1', readAt: '2026-12-25T10:00:00+08:00' })).toMatchObject({ ok: false, error: { code: 'IDENTITY_UNCONFIRMED' } });
    expect(await local.call('radar.news.read.unmark', { id: 'N-1' })).toMatchObject({ ok: false, error: { code: 'IDENTITY_UNCONFIRMED' } });
    expect(readFileSync(oldPath(localBase), 'utf8')).toBe(oldBytes);
    expect(existsSync(accountPath(localBase, 'local'))).toBe(false);

    const unconfirmedBase = tempDir('radar-p2-news-unconfirmed-');
    const unconfirmed = fixedAccountFixture(unconfirmedBase, { state: 'unconfirmed' });
    for (const [action, args] of [
      ['radar.news.read.get', {}],
      ['radar.news.read.mark', { id: 'N-1', readAt: '2026-12-25T10:00:00+08:00' }],
      ['radar.news.read.unmark', { id: 'N-1' }],
    ] as const) {
      expect(await unconfirmed.call(action, args as unknown as Record<string, unknown>)).toMatchObject({ ok: false, error: { code: 'IDENTITY_UNCONFIRMED' } });
    }
    expect(existsSync(join(unconfirmedBase, 'agent-data', 'tender-radar', 'user-1', 'personal'))).toBe(false);
  });

  it('expired/revoked platform status rejects radar.news.read.* (get/mark/unmark) without reading/writing the account bucket', async () => {
    const base = tempDir('radar-p2-news-expired-');
    const fixture = fixedAccountFixture(base);
    await fixture.call('radar.news.read.mark', { id: 'N-keep', readAt: '2026-12-25T10:00:00+08:00' });
    const before = readFileSync(accountPath(base, 'user-A'), 'utf8');
    for (const state of ['expired', 'revoked'] as const) {
      fixture.setPlatformState(state);
      for (const [action, args] of [
        ['radar.news.read.get', {}],
        ['radar.news.read.mark', { id: 'N-new', readAt: '2026-12-25T11:00:00+08:00' }],
        ['radar.news.read.unmark', { id: 'N-keep' }],
      ] as const) {
        const result = await fixture.call(action, args as unknown as Record<string, unknown>);
        expect(result, `${state} ${action}`).toMatchObject({ ok: false, error: { code: 'AUTHENTICATION_REQUIRED' } });
      }
      expect(readFileSync(accountPath(base, 'user-A'), 'utf8')).toBe(before);
    }
  });

  it('every account-bucket rewrite preserves newsRead; empty newsRead key omitted (B1); migrationCopy keeps existing newsRead', async () => {
    const base = tempDir('radar-p2-news-rewrite-');
    const fixture = fixedAccountFixture(base);
    await fixture.call('personal.notes.set', { tenderId: 'T-1', notes: [{ id: 'note-1', tenderId: 'T-1', text: '批注', createdAt: '2026-12-25T10:00:00Z', basedOn: 0 }] });
    expect(Object.keys(JSON.parse(readFileSync(accountPath(base, 'user-A'), 'utf8')) as Record<string, unknown>).sort())
      .toEqual(['annotationDrafts', 'manual', 'overlays']);
    await fixture.call('radar.news.read.mark', { id: 'N-1', readAt: '2026-12-25T10:00:00+08:00' });
    expect(Object.keys(JSON.parse(readFileSync(accountPath(base, 'user-A'), 'utf8')) as Record<string, unknown>).sort())
      .toEqual(['annotationDrafts', 'manual', 'newsRead', 'overlays']);
    await fixture.call('personal.notes.set', { tenderId: 'T-1', notes: [{ id: 'note-1', tenderId: 'T-1', text: '更新', createdAt: '2026-12-25T10:00:00Z', basedOn: 0 }] });
    await fixture.call('radar.annotation.draft.save', { tenderId: 'T-1', draft: { body: '草稿', updatedAt: '2026-12-25T10:00:00Z', baseRevision: 0 } });
    await fixture.call('personal.manual.save', { item: manualItem('M-1', '手动商机') });
    await fixture.call('personal.archive', { item: manualItem('M-1', '手动商机'), tenderId: 'T-1' });
    const afterRewrites = await fixture.call('personal.load');
    expect((afterRewrites.data as { newsRead?: unknown }).newsRead).toEqual({ 'N-1': '2026-12-25T10:00:00+08:00' });
    const accountJson = JSON.parse(readFileSync(accountPath(base, 'user-A'), 'utf8')) as Record<string, unknown>;
    expect(accountJson).not.toHaveProperty('shared');
    expect(accountJson).not.toHaveProperty('privacy');
    // unmark down to empty removes the key from disk.
    await fixture.call('radar.news.read.unmark', { id: 'N-1' });
    expect(Object.keys(JSON.parse(readFileSync(accountPath(base, 'user-A'), 'utf8')) as Record<string, unknown>).sort())
      .toEqual(['annotationDrafts', 'manual', 'overlays']);

    // migrationCopy preserves account newsRead already present; old bucket data copied without dropping it.
    await fixture.call('radar.news.read.mark', { id: 'N-keep', readAt: '2026-12-25T12:00:00+08:00' });
    seedFile(oldPath(base), JSON.stringify(emptyOldStore({ manual: [manualItem('M-old-copy')] })));
    expect(await fixture.call('personal.migration.copy')).toMatchObject({ ok: true });
    const migrated = JSON.parse(readFileSync(accountPath(base, 'user-A'), 'utf8')) as { newsRead?: Record<string, string> };
    expect(migrated.newsRead).toEqual({ 'N-keep': '2026-12-25T12:00:00+08:00' });
    const parsed = parseAccountStore(migrated);
    expect(parsed.newsRead).toEqual({ 'N-keep': '2026-12-25T12:00:00+08:00' });
    expect(JSON.parse(serializeAccountStore({ manual: [], overlays: {}, annotationDrafts: {}, newsRead: {} }))).toEqual({
      manual: [], overlays: {}, annotationDrafts: {},
    });
  });
});

describe('P2-News capabilities probe additive bits and renderer data', () => {
  it('probe persists six-bit snapshot, keeps legacy four-key enabled, gates newsPaging/crm independently', async () => {
    const sixProbe = new RadarCapabilityProbe({
      fetchImpl: vi.fn(async () => json({ userId: 'u1', capabilities: { lifecycle: true, delta: false, annotations: true, writeIdempotency: false, newsPaging: true, crm: false } })) as unknown as typeof fetch,
      now: () => 5000,
    });
    const six = await sixProbe.probe({ accountKey: 'user-A', baseUrl: 'https://platform.example', token: 't' });
    expect(six).toMatchObject({ state: 'ready', legacy: false, confirmed: true });
    expect(six.capabilities).toEqual({ lifecycle: true, delta: false, annotations: true, writeIdempotency: false, newsPaging: true, crm: false });
    expect(sixProbe.newsPagingEnabled('user-A')).toBe(true);
    expect(sixProbe.crmEnabled('user-A')).toBe(false);

    const legacyProbe = new RadarCapabilityProbe({
      fetchImpl: vi.fn(async () => json({ userId: 'u1', roles: ['sales'] })) as unknown as typeof fetch,
    });
    const legacy = await legacyProbe.probe({ accountKey: 'user-B', baseUrl: 'https://platform.example', token: 't' });
    expect(legacy).toMatchObject({ state: 'legacy', legacy: true });
    expect(legacy.enabled).toEqual({ lifecycle: false, delta: false, annotations: false, writeIdempotency: false });
    expect(Object.keys(legacy.enabled)).toHaveLength(4);
    expect(legacyProbe.newsPagingEnabled('user-B')).toBe(false);
    expect(legacyProbe.crmEnabled('user-B')).toBe(false);

    const partialProbe = new RadarCapabilityProbe({
      fetchImpl: vi.fn(async () => json({ capabilities: { lifecycle: false, delta: true, annotations: false, writeIdempotency: true, newsPaging: false, crm: true } })) as unknown as typeof fetch,
    });
    const partial = await partialProbe.probe({ accountKey: 'user-C', baseUrl: 'https://platform.example', token: 't' });
    expect(partial).toMatchObject({ state: 'ready', legacy: false });
    expect(partialProbe.newsPagingEnabled('user-C')).toBe(false);
    expect(partialProbe.crmEnabled('user-C')).toBe(true);
    expect(partialProbe.newsPagingEnabled('missing')).toBe(false);
    expect(partialProbe.crmEnabled(undefined)).toBe(false);

    const base = tempDir('radar-p2-news-capability-action-');
    const fixture = fixedAccountFixture(base);
    const fallback = await fixture.call('radar.capabilities.get');
    expect((fallback.data as { enabled: Record<string, boolean> }).enabled).toEqual({ lifecycle: false, delta: false, annotations: false, writeIdempotency: false });
    expect(Object.keys((fallback.data as { enabled: Record<string, boolean> }).enabled)).toHaveLength(4);
    fixture.runtime.radarCapabilities = sixProbe;
    const withProbe = await fixture.call('radar.capabilities.get');
    expect(withProbe.data).toMatchObject({
      state: 'ready',
      capabilities: { newsPaging: true, crm: false },
      enabled: { newsPaging: true, crm: false },
    });
  });

  it('renderer capability gates expose required newsPaging/crm booleans and treat missing/legacy/unknown as false', () => {
    expect(radarCapabilityGates(null)).toMatchObject({ newsPaging: false, crm: false });
    expect(radarCapabilityGates({ state: 'legacy', legacy: true })).toMatchObject({ newsPaging: false, crm: false });
    expect(radarCapabilityGates({ state: 'capability_unknown' })).toMatchObject({ newsPaging: false, crm: false });
    expect(radarCapabilityGates({ state: 'ready', enabled: { lifecycle: true } })).toMatchObject({
      lifecycle: true, newsPaging: false, crm: false,
    });
    expect(radarCapabilityGates({ state: 'ready', enabled: { newsPaging: true, crm: false } })).toMatchObject({
      newsPaging: true, crm: false,
    });
    expect(radarCapabilityGates({ state: 'ready', enabled: { newsPaging: false, crm: true } })).toMatchObject({
      newsPaging: false, crm: true,
    });
  });

  it('renderer PersonalStore normalizes newsRead (invalid dropped, cap 2000), clears on switch, drops stale old-account load', async () => {
    const many: Record<string, string> = {};
    for (let index = 0; index < 2001; index += 1) many[`N-${String(index).padStart(4, '0')}`] = '2026-12-25T10:00:00Z';
    many['bad/id'] = '2026-12-25T10:00:00Z';
    many['N-bad-time'] = 'nope';
    const store = new PersonalStore({
      connectorLocalAction: async (_service, action) => action === 'personal.load'
        ? { ok: true, data: { manual: [], shared: [], overlays: {}, annotationDrafts: {}, isolatedSessions: [], newsRead: many } }
        : { ok: true, data: {} },
    } as never);
    const loaded = await store.load();
    expect(Object.keys(loaded.newsRead ?? {})).toHaveLength(2000);
    expect(loaded.newsRead?.['N-0000']).toBeUndefined();
    expect(loaded.newsRead?.['N-2000']).toBeDefined();
    expect(loaded.newsRead?.['bad/id']).toBeUndefined();
    expect(loaded.newsRead?.['N-bad-time']).toBeUndefined();
    expect(store.resetForAccountSwitch().newsRead).toEqual({});
    expect(store.snapshot().newsRead).toEqual({});

    let resolveStale!: (value: unknown) => void;
    const staleStore = new PersonalStore({
      connectorLocalAction: async () => await new Promise((resolve) => { resolveStale = resolve; }) as never,
    } as never);
    const pending = staleStore.load();
    staleStore.resetForAccountSwitch();
    resolveStale({ ok: true, data: { manual: [], shared: [], overlays: {}, annotationDrafts: {}, isolatedSessions: [], newsRead: { 'N-old': '2026-12-25T10:00:00Z' } } });
    await pending;
    expect(staleStore.snapshot().newsRead).toEqual({});
  });
});

describe('PR-1 shared tender additive · legacy write applyWriteResponse merge', () => {
  it('merges present P2 additive fields into cached payload; missing keys untouched; archiveReason remains P1 two-value whitelist', () => {
    const base = tempDir('radar-p2-news-legacy-write-additive-');
    const lifecycle = new RadarLifecycleService({ dataDir: base, now: () => 1000 });
    lifecycle.upsertTenderFromList('user-A', {
      id: 'T-1', title: '公告一', revision: 5, contentVersion: 2, attachmentsVersion: 1,
      archiveState: 'active', archivedAt: null, archiveReason: null, buyer: '采购人', deadline: '2027-01-01',
      sources: [], summary: '', privacy: 'team',
    });
    lifecycle.applyWriteResponse('user-A', 'T-1', {
      revision: 6, contentVersion: 2, attachmentsVersion: 1, archiveState: 'archived',
      archivedAt: '2026-12-25T00:00:00+08:00', archiveReason: 'manual_abandoned',
    }, 'tender.status');
    const before = lifecycle.getTender('user-A', 'T-1');
    expect(before?.payload).not.toHaveProperty('stage');
    expect(before?.payload).not.toHaveProperty('opportunityId');
    expect(before?.payload).not.toHaveProperty('accountMatch');
    expect(before?.archiveReason).toBeNull();
    lifecycle.applyWriteResponse('user-A', 'T-1', {
      revision: 7, contentVersion: 2, attachmentsVersion: 1, archiveState: 'archived',
      archivedAt: '2026-12-25T00:00:00+08:00', archiveReason: 'manual',
      opportunityId: 'OP-1', stage: 'following', paused: true,
      allowedNextStages: ['bidding', 'bogus'], adminRollbackStages: ['lead', 'lead'],
      accountId: 'ACC-1', accountMatch: 'exact_credit', creditCodeMissing: false,
    }, 'tender.status');
    const after = lifecycle.getTender('user-A', 'T-1');
    expect(after?.revision).toBe(7);
    expect(after?.archiveReason).toBe('manual');
    expect(after?.payload).toMatchObject({
      opportunityId: 'OP-1', stage: 'following', paused: true,
      allowedNextStages: ['bidding'], adminRollbackStages: ['lead'],
      accountId: 'ACC-1', accountMatch: 'exact_credit', creditCodeMissing: false,
      buyer: '采购人', deadline: '2027-01-01',
    });
    expect(after?.payload).not.toHaveProperty('archiveOverride');
    // Invalid/absent additive fields are dropped, never fabricated.
    lifecycle.applyWriteResponse('user-A', 'T-1', {
      revision: 8, stage: 'bogus', paused: 'yes', accountMatch: 'bogus', creditCodeMissing: 'no',
    }, 'tender.status');
    const next = lifecycle.getTender('user-A', 'T-1');
    expect(next?.payload).toMatchObject({ opportunityId: 'OP-1', stage: 'following', paused: true, accountMatch: 'exact_credit' });
    lifecycle.close();
  });
});

describe('PR-1 shared error chain and rendererAction extension point', () => {
  it('P2_WRITE_ACTIONS is the single four-action set and extractOpportunityId validates paths', () => {
    expect([...P2_WRITE_ACTIONS].sort()).toEqual([
      'account.contact.create', 'contact.update', 'opportunity.archive', 'opportunity.stage',
    ]);
    expect(extractOpportunityId('/v1/opportunities/OP-1/stage')).toBe('OP-1');
    expect(extractOpportunityId('/v1/opportunities/OP%2D1/archive')).toBe('OP-1');
    expect(extractOpportunityId('/v1/opportunities/OP-1/unarchive')).toBeUndefined();
    expect(extractOpportunityId('/v1/opportunities/%2F..%2F/stage')).toBeUndefined();
  });

  it('main → ConnectorTransport → TenderRadarError keeps four current shapes, allowedNextStages, ACCOUNT_CONFLICT and FailureCopy fields', async () => {
    const opportunityCurrent = {
      id: 'OP-1', opportunityId: 'OP-1', tenderId: 'T-1', revision: 9, archiveState: 'active',
      archivedAt: null, archiveReason: 'manual', stage: 'following', paused: false, status: 'following',
      ownerId: null, ownerName: null, accountId: 'ACC-1', accountMatch: 'exact_credit', creditCodeMissing: false,
      allowedNextStages: ['following', 'bidding', 'bogus'], adminRollbackStages: ['lead'], updatedAt: '2026-12-25T00:00:00+08:00',
    };
    const accountCurrent = { id: 'ACC-1', name: '客户 1', creditCode: null, revision: 3, updatedAt: '2026-12-25T00:00:00+08:00' };
    const contactCurrent = { id: 'C-1', accountId: 'ACC-1', name: '联系人', revision: 2, updatedAt: '2026-12-25T00:00:00+08:00' };
    const tenderCurrent = {
      id: 'T-1', revision: 5, contentVersion: 2, attachmentsVersion: 1, archiveState: 'active',
      archivedAt: null, archiveReason: null, deadline: null, followUpStatus: 'following', claimedBy: '', title: '公告',
      updatedAt: '2026-12-25T00:00:00+08:00', deletedAt: null,
    };
    let mode: 'opportunity' | 'account' | 'contact' | 'tender' | 'account_conflict' = 'opportunity';
    const fetchImpl = vi.fn(async () => {
      if (mode === 'account_conflict') return json({ error: { code: 'ACCOUNT_CONFLICT', message: 'account still has contacts', current: opportunityCurrent } }, 409);
      if (mode === 'opportunity') {
        return json({ error: { code: 'STAGE_TRANSITION_INVALID', message: 'stage transition is not allowed', current: opportunityCurrent, allowedNextStages: ['following', 'bidding', 'bogus'] } }, 409);
      }
      if (mode === 'account') return json({ error: { code: 'REVISION_CONFLICT', message: 'conflict', current: accountCurrent } }, 409);
      if (mode === 'contact') return json({ error: { code: 'REVISION_CONFLICT', message: 'conflict', current: contactCurrent } }, 409);
      return json({ error: { code: 'REVISION_CONFLICT', message: 'conflict', current: tenderCurrent } }, 409);
    }) as unknown as typeof fetch;
    const base = tempDir('radar-p2-news-error-chain-');
    const audit = { append: vi.fn(async (event: Record<string, unknown>) => ({ ...event, id: 'audit', ts: 1 })) } as unknown as AuditStore;
    const runtime = { dataDir: base, audit, subject: { userId: 'user-1' }, executor: { register: vi.fn() } } as unknown as Runtime;
    const hub = new ExternalServiceHub({
      dataDir: base, audit, safeStorage: safeStorage(), fetchImpl,
      platformTicket: () => 'spk_ticket',
      platformRoute: () => true,
      platformBaseUrl: () => 'https://platform.example',
      platformManaged: () => false,
      legacyBlocked: () => false,
      radarAccount: () => ({ state: 'confirmed', accountKey: 'user-A' }),
    });
    registerTenderRadarExternalService(hub, runtime);
    // tsc check: ConnectorRequestResult.error accepts all five fields.
    const typedError = { ok: false as const, error: { code: 'X', message: 'm', current: {}, opportunityCurrent: {}, accountCurrent: {}, contactCurrent: {}, allowedNextStages: ['following'] } };
    expect(typedError.error.allowedNextStages).toEqual(['following']);
    const transport = new ConnectorTransport({
      connectorRequest: async (_service: string, request: TenderRadarTransportRequest) =>
        await hub.request(OWNER, TENDER_RADAR_SERVICE, request as never),
    } as never);
    const getError = async () => {
      try {
        await transport.request({ method: 'GET', path: '/v1/news/N-1' });
        throw new Error('expected rejection');
      } catch (error) { return error as Error & Record<string, unknown>; }
    };
    mode = 'opportunity';
    const op = await getError();
    expect(op.code).toBe('STAGE_TRANSITION_INVALID');
    expect(op.current).toBeUndefined();
    expect(op.opportunityCurrent).toMatchObject({ opportunityId: 'OP-1', archiveReason: 'admin', allowedNextStages: ['following', 'bidding'], adminRollbackStages: ['lead'] });
    expect(op.allowedNextStages).toEqual(['following', 'bidding']);
    expect(String(op.message)).not.toContain('following');
    const failure = describeFailure(op);
    expect(failure).toMatchObject({
      code: 'STAGE_TRANSITION_INVALID',
      retryable: false,
      message: '服务端不允许这次阶段变更，没有提交。',
      allowedNextStages: ['following', 'bidding'],
    });
    expect(failure.opportunityCurrent).toEqual(op.opportunityCurrent);
    expect('status' in failure).toBe(false);
    expect(describeError(op)).not.toContain('following');
    expect(describeError(op)).not.toContain('"allowedNextStages"');

    mode = 'account';
    const account = await getError();
    expect(account.accountCurrent).toEqual(accountCurrent);
    expect(account.current).toBeUndefined();
    expect(account.opportunityCurrent).toBeUndefined();
    mode = 'contact';
    const contact = await getError();
    expect(contact.contactCurrent).toEqual(contactCurrent);
    expect(contact.accountCurrent).toBeUndefined();
    mode = 'tender';
    const tender = await getError();
    expect(tender.current).toMatchObject({ id: 'T-1', revision: 5 });
    expect(tender.opportunityCurrent).toBeUndefined();
    mode = 'account_conflict';
    const accountConflict = await getError();
    expect(accountConflict.code).toBe('ACCOUNT_CONFLICT');
    expect(accountConflict.current).toBeUndefined();
    expect(accountConflict.accountCurrent).toBeUndefined();
    expect(accountConflict.opportunityCurrent).toBeUndefined();
    const conflictCopy = describeFailure(accountConflict);
    expect(conflictCopy).toMatchObject({
      code: 'ACCOUNT_CONFLICT',
      retryable: false,
      message: '客户名称、信用代码或别名已被占用，或该客户仍有关联联系人，没有提交。',
    });
    expect(conflictCopy.current).toBeUndefined();
  });
});
