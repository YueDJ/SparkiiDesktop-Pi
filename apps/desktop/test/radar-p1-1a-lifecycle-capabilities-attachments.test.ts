// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuditStore } from '@sparkii/approval';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentDataService, AgentDataSessionRegistry } from '../electron/main/agent-data-service.js';
import { ExternalServiceHub } from '../electron/main/external-service.js';
import { registerTenderRadarExternalService } from '../electron/main/external-service-registration.js';
import { RadarCapabilityProbe } from '../electron/main/radar-capability-probe.js';
import {
  RADAR_LIFECYCLE_SCHEMA_VERSION, radarLifecycleSchemaVersion,
} from '../electron/main/radar-lifecycle-db.js';
import { RadarLifecycleService } from '../electron/main/radar-lifecycle-service.js';
import {
  accountAttachmentPath, accountAttachmentRoot, attachmentCacheVersionInfo, attachmentRelativeKey,
  legacyAttachmentPath, TenderRadarAttachmentCache,
} from '../electron/main/tender-radar-attachment-cache.js';
import type { RadarAccountResolution } from '../electron/main/tender-radar-account.js';
import type { Runtime } from '../electron/main/runtime.js';

const bases: string[] = [];
const PRINCIPAL = { principalId: 'user-1', sessionId: 'session-1' };
const OWNER = 'session:session-1';

function tempDir(prefix: string): string {
  const base = mkdtempSync(join(tmpdir(), prefix));
  bases.push(base);
  return base;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function safeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString('utf8'),
  };
}

function agentDataFixture(base: string) {
  const audit = { append: vi.fn(async (event: Record<string, unknown>) => ({ ...event, id: 'audit', ts: 1 })) } as unknown as AuditStore;
  const storage = safeStorage();
  return { audit, storage, agentData: new AgentDataService({ dataDir: base, audit, storage }) };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true });
});

describe('P1-1a radar-lifecycle.db schema v1 and RadarLifecycleService scaffold', () => {
  it('creates schema v1 tables/indexes/meta with detail_revision and generation/rebuilding columns', () => {
    const base = tempDir('radar-p1-1a-schema-');
    const service = new RadarLifecycleService({ dataDir: base });
    expect(RADAR_LIFECYCLE_SCHEMA_VERSION).toBe(1);
    expect(service.schemaVersion()).toBe(1);
    expect(radarLifecycleSchemaVersion(service.database)).toBe(1);
    const tables = (service.database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map((row) => row.name);
    for (const table of ['radar_sync_state', 'radar_tender', 'radar_tender_removed', 'radar_annotation_cache', 'radar_attachment_cache', 'radar_meta']) {
      expect(tables).toContain(table);
    }
    const indexes = (service.database.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map((row) => row.name);
    for (const index of ['idx_radar_tender_rev', 'idx_radar_tender_archive', 'idx_radar_tender_updated', 'idx_radar_removed_time', 'idx_radar_ann_tender', 'idx_radar_att_lru', 'idx_radar_att_tender']) {
      expect(indexes).toContain(index);
    }
    const tenderCols = (service.database.prepare('PRAGMA table_info(radar_tender)').all() as Array<{ name: string }>).map((row) => row.name);
    expect(tenderCols).toEqual(expect.arrayContaining(['detail_revision', 'generation', 'payload_json', 'fetched_at', 'hidden', 'hidden_reason']));
    const syncCols = (service.database.prepare('PRAGMA table_info(radar_sync_state)').all() as Array<{ name: string }>).map((row) => row.name);
    expect(syncCols).toEqual(expect.arrayContaining(['generation', 'rebuilding', 'sync_token', 'stage_cursor', 'last_error_code']));
    service.close();
  });

  it('detail_revision integrity: only complete detail writes detail_revision; list/delta/write/conflict keep it NULL', () => {
    const base = tempDir('radar-p1-1a-detail-');
    const service = new RadarLifecycleService({ dataDir: base, now: () => 1000 });
    const baseTender = { id: 'T-1', title: '标题', revision: 5, archiveState: 'active', version: 2, attachmentsVersion: 0 };
    const listRow = service.upsertTenderFromList('user-A', baseTender);
    expect(listRow?.detailRevision).toBeNull();
    expect(service.canUseDetail304('user-A', 'T-1')).toBe(false);

    const deltaRow = service.upsertTenderFromList('user-A', { ...baseTender, revision: 5, title: 'delta' }, 'delta');
    expect(deltaRow?.detailRevision).toBeNull();

    const detailRow = service.upsertTenderFromDetail('user-A', { ...baseTender, revision: 5, attachments: [] });
    expect(detailRow?.detailRevision).toBe(5);
    expect(service.canUseDetail304('user-A', 'T-1')).toBe(true);

    // A later list/delta upsert at the same revision invalidates detail completeness.
    expect(service.upsertTenderFromList('user-A', { ...baseTender, revision: 5, title: 'list-again' })?.detailRevision).toBeNull();
    expect(service.canUseDetail304('user-A', 'T-1')).toBe(false);
    expect(service.upsertTenderFromDetail('user-A', { ...baseTender, revision: 6 })?.detailRevision).toBe(6);
    expect(service.canUseDetail304('user-A', 'T-1')).toBe(true);

    // Non-complete write backfill and conflict current merge both clear detail_revision.
    expect(service.upsertTenderFromWrite('user-A', { ...baseTender, revision: 7 })?.detailRevision).toBeNull();
    expect(service.canUseDetail304('user-A', 'T-1')).toBe(false);
    expect(service.upsertTenderFromDetail('user-A', { ...baseTender, revision: 8 })?.detailRevision).toBe(8);
    expect(service.upsertTenderFromConflictCurrent('user-A', { ...baseTender, revision: 8, title: 'conflict' })?.detailRevision).toBeNull();
    expect(service.canUseDetail304('user-A', 'T-1')).toBe(false);
    // A lower revision cannot overwrite a newer cached row.
    const stale = service.upsertTenderFromDetail('user-A', { ...baseTender, revision: 7, title: 'stale' });
    expect(stale?.revision).toBe(8);
    expect(stale?.title).toBe('conflict');

    // Account isolation: same id in account B is independent.
    expect(service.getTender('user-B', 'T-1')).toBeUndefined();
    service.upsertTenderFromList('user-B', { ...baseTender, title: 'B 标题' });
    expect(service.getTender('user-B', 'T-1')?.title).toBe('B 标题');
    expect(service.getTender('user-A', 'T-1')?.title).toBe('conflict');
    service.close();
  });

  it('generation/rebuilding clears on full sync start; token commits only with hasMore=false; clearAccountCloudCache isolates accounts', () => {
    const base = tempDir('radar-p1-1a-sync-');
    const service = new RadarLifecycleService({ dataDir: base, now: () => 1000 });
    service.ensureSyncState('user-A');
    service.upsertTenderFromList('user-A', { id: 'T-1', revision: 1, title: 'old', archiveState: 'active' });
    service.commitSyncToken('user-A', 'token-old', { full: true });
    expect(service.getSyncState('user-A')).toMatchObject({ syncToken: 'token-old', rebuilding: 0, generation: 1 });
    expect(service.listTenders('user-A')).toHaveLength(1);

    const generation = service.beginFullSync('user-A');
    expect(generation).toBe(2);
    expect(service.getSyncState('user-A')).toMatchObject({ syncToken: null, rebuilding: 1, generation: 2 });
    expect(service.listTenders('user-A')).toEqual([]);
    // Rows written while rebuilding are hidden until token commit.
    service.upsertTenderFromList('user-A', { id: 'T-1', revision: 2, title: 'new', archiveState: 'active' });
    expect(service.listTenders('user-A')).toEqual([]);
    service.commitSyncToken('user-A', 'token-new', { full: true });
    expect(service.listTenders('user-A').map((row) => row.title)).toEqual(['new']);

    service.upsertTenderFromList('user-A', { id: 'T-2', revision: 1, title: 'A2', archiveState: 'archived' });
    service.upsertTenderFromList('user-B', { id: 'T-1', revision: 1, title: 'B1', archiveState: 'active' });
    service.upsertAnnotation('user-A', { id: 'N1', tenderId: 'T-1', body: 'a', authorId: 'u', authorName: 'u', createdAt: 't', updatedAt: 't' });
    service.upsertAnnotation('user-B', { id: 'N1', tenderId: 'T-1', body: 'b', authorId: 'u', authorName: 'u', createdAt: 't', updatedAt: 't' });
    service.writeRemoved('user-A', { id: 'T-9', reason: 'deleted', revision: 3 });
    service.upsertAttachmentIndex('user-A', {
      tenderId: 'T-1', attachmentId: 'a1', attachmentsVersion: 0, path: 'p', name: 'n', contentType: 'c',
      sizeBytes: 1, downloadedAt: 1, lastAccessAt: 1, superseded: 0, archivedOwner: 0,
    });
    service.clearAccountCloudCache('user-A');
    expect(service.getTender('user-A', 'T-1')).toBeUndefined();
    expect(service.listAnnotations('user-A')).toEqual([]);
    expect(service.getRemoved('user-A', 'T-9')).toBeUndefined();
    expect(service.getSyncState('user-A')).toBeUndefined();
    expect(service.listAttachmentIndex('user-A')).toEqual([]);
    // Account B untouched.
    expect(service.getTender('user-B', 'T-1')?.title).toBe('B1');
    expect(service.listAnnotations('user-B')).toHaveLength(1);
    service.close();
  });

  it('emits radar-cache-changed events and exposes local-action snapshot/placeholder sync without network', async () => {
    const base = tempDir('radar-p1-1a-actions-');
    const { audit, storage, agentData } = agentDataFixture(base);
    let resolution: RadarAccountResolution = { state: 'confirmed', accountKey: 'user-A' };
    const platform = { resolveAccount: () => resolution, knowledgeConnection: () => null };
    const lifecycle = new RadarLifecycleService({ dataDir: base, resolveAccount: () => resolution });
    const events: Array<Record<string, unknown>> = [];
    const off = lifecycle.onCacheChanged((event) => events.push(event as unknown as Record<string, unknown>));
    lifecycle.upsertTenderFromList('user-A', { id: 'T-1', revision: 3, title: '缓存商机', archiveState: 'active' });
    expect(events.at(-1)).toMatchObject({ type: 'radar-cache-changed', reason: 'tender-upserted', tenderId: 'T-1', revision: 3, detailRevision: null });
    lifecycle.upsertTenderFromDetail('user-A', { id: 'T-1', revision: 3, title: '缓存商机', archiveState: 'active' });
    expect(events.at(-1)).toMatchObject({ reason: 'detail-cached', detailRevision: 3 });
    off();

    const sessions = new AgentDataSessionRegistry();
    sessions.register('session-1', 'user-1');
    const fetchImpl = vi.fn(async () => json({ code: 404 }, 404)) as unknown as typeof fetch;
    const runtime = {
      dataDir: base, audit, subject: { userId: 'user-1' }, agentData, agentDataSessions: sessions,
      chatSessions: new Map(), executor: { register: vi.fn() }, platform, radarLifecycle: lifecycle,
    } as unknown as Runtime;
    const hub = new ExternalServiceHub({ dataDir: base, audit, safeStorage: storage, fetchImpl });
    registerTenderRadarExternalService(hub, runtime);
    const snapshot = await hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.snapshot', {});
    expect(snapshot).toMatchObject({ ok: true });
    const data = (snapshot as { data: { accountState: string; rows: Array<{ id: string; detailRevision: number | null }> } }).data;
    expect(data.accountState).toBe('confirmed');
    expect(data.rows).toHaveLength(1);
    expect(data.rows[0]).toMatchObject({ id: 'T-1', detailRevision: 3 });
    // unconfirmed rejects snapshot and creates no row.
    resolution = { state: 'unconfirmed' };
    expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.snapshot', {}))
      .toMatchObject({ ok: false, error: { code: 'IDENTITY_UNCONFIRMED' } });
    resolution = { state: 'confirmed', accountKey: 'user-A' };
    const sync = await hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.sync', {});
    expect(sync).toMatchObject({ ok: true, data: { skipped: true, reason: 'delta-not-implemented' } });
    expect(fetchImpl).not.toHaveBeenCalled();
    lifecycle.close();
  });
});

describe('P1-1a /v1/me capability probe framework', () => {
  function probeFixture(handler: (url: string, init?: RequestInit) => Promise<Response>) {
    const paths: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      paths.push(new URL(url).pathname);
      return handler(url, init);
    }) as unknown as typeof fetch;
    return { probe: new RadarCapabilityProbe({ fetchImpl, now: () => 5000 }), paths, fetchImpl };
  }

  it('missing capabilities in old-server 200 => legacy, never probes /delta and disables new paths', async () => {
    const { probe, paths } = probeFixture(async () => json({ userId: 'u1', tenantId: 't1', roles: ['sales'] }));
    const snap = await probe.probe({ accountKey: 'user-A', baseUrl: 'https://platform.example', token: 'spk_a' });
    expect(snap).toMatchObject({ state: 'legacy', legacy: true, confirmed: true });
    expect(snap.enabled).toEqual({ lifecycle: false, delta: false, annotations: false, writeIdempotency: false });
    expect(paths).toEqual(['/v1/me']);
    expect(probe.deltaEnabled('user-A')).toBe(false);
    expect(probe.lifecycleEnabled('user-A')).toBe(false);
    expect(probe.annotationsEnabled('user-A')).toBe(false);
    expect(probe.writeIdempotencyEnabled('user-A')).toBe(false);
    expect(probe.toolWriteRequiresIfMatch('user-A')).toBe(false);
  });

  it('full capabilities enable all four paths; partial false bits disable only their own path without whole-package legacy', async () => {
    const full = probeFixture(async () => json({ userId: 'u1', capabilities: { lifecycle: true, delta: true, annotations: true, writeIdempotency: true } }));
    expect((await full.probe.probe({ accountKey: 'u1', baseUrl: 'https://platform.example', token: 't' })).enabled)
      .toEqual({ lifecycle: true, delta: true, annotations: true, writeIdempotency: true });
    expect(full.probe.toolWriteAllowed('u1')).toBe(true);
    expect(full.probe.toolWriteRequiresIfMatch('u1')).toBe(true);
    expect(full.paths).toEqual(['/v1/me']);

    const cases = [
      ['lifecycle', { lifecycle: false, delta: true, annotations: true, writeIdempotency: true }],
      ['delta', { lifecycle: true, delta: false, annotations: true, writeIdempotency: true }],
      ['annotations', { lifecycle: true, delta: true, annotations: false, writeIdempotency: true }],
      ['writeIdempotency', { lifecycle: true, delta: true, annotations: true, writeIdempotency: false }],
    ] as const;
    for (const [bit, capabilities] of cases) {
      const fixture = probeFixture(async () => json({ userId: 'u1', capabilities }));
      const snap = await fixture.probe.probe({ accountKey: 'u1', baseUrl: 'https://platform.example', token: 't' });
      expect(snap.state, bit).toBe('ready');
      expect(snap.legacy, bit).toBe(false);
      expect(snap.capabilities, bit).toEqual(capabilities);
      expect(snap.enabled, bit).toEqual(capabilities);
      expect(fixture.paths, bit).toEqual(['/v1/me']);
    }
    // Object present but all bits false is still not legacy (per-bit gating).
    const allFalse = probeFixture(async () => json({ userId: 'u1', capabilities: {} }));
    const allFalseSnap = await allFalse.probe.probe({ accountKey: 'u1', baseUrl: 'https://platform.example', token: 't' });
    expect(allFalseSnap).toMatchObject({ state: 'ready', legacy: false, confirmed: true });
    expect(allFalseSnap.enabled).toEqual({ lifecycle: false, delta: false, annotations: false, writeIdempotency: false });
  });

  it('network failure first => capability_unknown and blocks tool writes; later failures keep last confirmed capabilities', async () => {
    let mode: 'network' | 'ready' = 'network';
    const paths: string[] = [];
    const probe = new RadarCapabilityProbe({
      fetchImpl: (async (input: RequestInfo | URL) => {
        paths.push(new URL(String(input)).pathname);
        if (mode === 'network') throw new Error('offline');
        return json({ userId: 'u1', capabilities: { lifecycle: true, delta: false, annotations: true, writeIdempotency: false } });
      }) as unknown as typeof fetch,
      now: () => 5000,
    });
    const first = await probe.probe({ accountKey: 'user-A', baseUrl: 'https://platform.example', token: 't' });
    expect(first).toMatchObject({ state: 'capability_unknown', confirmed: false, lastError: 'network' });
    expect(probe.toolWriteAllowed('user-A')).toBe(false);
    expect(probe.deltaEnabled('user-A')).toBe(false);
    expect(paths).toEqual(['/v1/me']);

    mode = 'ready';
    const ready = await probe.probe({ accountKey: 'user-A', baseUrl: 'https://platform.example', token: 't' });
    expect(ready).toMatchObject({ state: 'ready', confirmed: true });
    expect(ready.stale).toBeUndefined();
    expect(ready.enabled).toEqual({ lifecycle: true, delta: false, annotations: true, writeIdempotency: false });

    mode = 'network';
    const stale = await probe.probe({ accountKey: 'user-A', baseUrl: 'https://platform.example', token: 't' });
    expect(stale).toMatchObject({ state: 'ready', confirmed: true, stale: true, lastError: 'network' });
    expect(stale.enabled).toEqual({ lifecycle: true, delta: false, annotations: true, writeIdempotency: false });
    expect(probe.toolWriteAllowed('user-A')).toBe(true);
    expect(paths.every((path) => path === '/v1/me')).toBe(true);
  });

  it('capability state is isolated per account and cleared on switch/logout', async () => {
    const { probe, paths } = probeFixture(async (url, init) => {
      const auth = new Headers(init?.headers).get('authorization');
      if (auth === 'Bearer token-A') {
        return json({ userId: 'user-A', capabilities: { lifecycle: true, delta: true, annotations: true, writeIdempotency: true } });
      }
      return json({ userId: 'user-B' }); // legacy
    });
    expect((await probe.probe({ accountKey: 'user-A', baseUrl: 'https://platform.example', token: 'token-A' })).state).toBe('ready');
    expect((await probe.probe({ accountKey: 'user-B', baseUrl: 'https://platform.example', token: 'token-B' })).state).toBe('legacy');
    expect(probe.snapshot('user-A').state).toBe('ready');
    expect(probe.snapshot('user-B').state).toBe('legacy');
    expect(probe.deltaEnabled('user-A')).toBe(true);
    expect(probe.deltaEnabled('user-B')).toBe(false);
    probe.clear('user-A');
    expect(probe.snapshot('user-A').state).toBe('capability_unknown');
    expect(probe.snapshot('user-B').state).toBe('legacy');
    probe.clear();
    expect(probe.snapshot('user-B').state).toBe('capability_unknown');
    expect(paths.every((path) => path === '/v1/me')).toBe(true);
  });
});

describe('P1-1a attachment account root keys, index and legacy ownership', () => {
  function attachmentFixture(base: string, initial: RadarAccountResolution) {
    const { agentData } = agentDataFixture(base);
    let resolution = initial;
    const lifecycle = new RadarLifecycleService({ dataDir: base, resolveAccount: () => resolution, now: () => 1234 });
    const cache = new TenderRadarAttachmentCache({
      agentData, lifecycle, resolveAccount: () => resolution, now: () => 1234,
    });
    return {
      agentData, lifecycle, cache,
      setAccount(next: RadarAccountResolution) { resolution = next; },
    };
  }

  it('account-root keys use v<attachmentsVersion> when present (including 0) and only fall back to v<version> when missing/null', () => {
    expect(attachmentCacheVersionInfo({ id: 'T-1', version: 3, attachmentsVersion: 0 }))
      .toEqual({ segment: 'v0', indexVersion: 0, hasAttachmentsVersion: true });
    expect(attachmentCacheVersionInfo({ id: 'T-1', version: 3, attachmentsVersion: 2 }))
      .toEqual({ segment: 'v2', indexVersion: 2, hasAttachmentsVersion: true });
    expect(attachmentCacheVersionInfo({ id: 'T-1', version: 3 }))
      .toEqual({ segment: 'v3', indexVersion: -1, hasAttachmentsVersion: false });
    expect(attachmentCacheVersionInfo({ id: 'T-1', version: 3, attachmentsVersion: null }))
      .toEqual({ segment: 'v3', indexVersion: -1, hasAttachmentsVersion: false });
    const path = accountAttachmentPath('user-A', 'T-1', 'v0', 'a1', '文件.PDF');
    expect(path).toBe('radar-cache/accounts/user-A/attachments/T-1/v0/a1.pdf');
    expect(accountAttachmentRoot('user-A')).toBe('radar-cache/accounts/user-A/attachments');
    expect(attachmentRelativeKey('T-1', 'v0', 'a1', '文件.PDF')).toBe('T-1/v0/a1.pdf');
    expect(legacyAttachmentPath('T-1', 3, 'a1', 'a.pdf')).toBe('radar-cache/attachments/T-1/v3/a1.pdf');
  });

  it('writes/reads under the account root; version bump misses the new key and never reuses old bytes', async () => {
    const base = tempDir('radar-p1-1a-att-version-');
    const fixture = attachmentFixture(base, { state: 'confirmed', accountKey: 'user-A' });
    const v0Tender = { id: 'T-1', version: 3, attachmentsVersion: 0, archiveState: 'active' };
    const bytes0 = new Uint8Array([1, 2, 3, 4]);
    const written0 = await fixture.cache.writeAttachment(PRINCIPAL, v0Tender, 'a1', 'a.pdf', bytes0);
    expect(written0).toMatchObject({
      ok: true, indexVersion: 0, path: 'radar-cache/accounts/user-A/attachments/T-1/v0/a1.pdf',
    });
    const read0 = await fixture.cache.readAttachment(PRINCIPAL, v0Tender, 'a1', 'a.pdf');
    expect(read0).toMatchObject({ ok: true, hit: true, indexVersion: 0 });
    expect(Array.from((read0 as { bytes: Uint8Array }).bytes)).toEqual([1, 2, 3, 4]);

    // attachmentsVersion bump => new key miss (must fetch from network, not reuse v0 bytes).
    const v1Tender = { ...v0Tender, attachmentsVersion: 1 };
    const miss = await fixture.cache.readAttachment(PRINCIPAL, v1Tender, 'a1', 'a.pdf');
    expect(miss).toMatchObject({ ok: true, hit: false, indexVersion: 1, path: 'radar-cache/accounts/user-A/attachments/T-1/v1/a1.pdf' });
    const bytes1 = new Uint8Array([9, 9]);
    expect(await fixture.cache.writeAttachment(PRINCIPAL, v1Tender, 'a1', 'a.pdf', bytes1)).toMatchObject({ ok: true });
    const read1 = await fixture.cache.readAttachment(PRINCIPAL, v1Tender, 'a1', 'a.pdf');
    expect(read1).toMatchObject({ ok: true, hit: true, indexVersion: 1 });
    expect(Array.from((read1 as { bytes: Uint8Array }).bytes)).toEqual([9, 9]);
    // Old version copy is not deleted eagerly (P1-5 quota), but is no longer the current hit key.
    expect(fixture.lifecycle.listAttachmentIndex('user-A').map((row) => row.attachmentsVersion)).toEqual([0, 1]);
    fixture.lifecycle.close();
  });

  it('legacy unowned path is owned/migrated once for a confirmed account (old key deleted) and never reused across accounts', async () => {
    const base = tempDir('radar-p1-1a-att-legacy-');
    const fixture = attachmentFixture(base, { state: 'confirmed', accountKey: 'user-A' });
    const legacyPath = 'radar-cache/attachments/T-2/v3/a2.pdf';
    await fixture.agentData.write('tender-radar', legacyPath, Buffer.from([5, 6, 7]).toString('base64'), PRINCIPAL);
    const tender = { id: 'T-2', version: 3, archiveState: 'active' };
    const migrated = await fixture.cache.readAttachment(PRINCIPAL, tender, 'a2', 'a2.pdf');
    expect(migrated).toMatchObject({ ok: true, hit: true, migrated: true, indexVersion: -1 });
    expect(Array.from((migrated as { bytes: Uint8Array }).bytes)).toEqual([5, 6, 7]);
    expect(migrated).toMatchObject({ path: 'radar-cache/accounts/user-A/attachments/T-2/v3/a2.pdf' });
    expect(await fixture.agentData.read('tender-radar', 'radar-cache/accounts/user-A/attachments/T-2/v3/a2.pdf', PRINCIPAL))
      .toMatchObject({ ok: true });
    expect(await fixture.agentData.read('tender-radar', legacyPath, PRINCIPAL))
      .toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(fixture.lifecycle.getAttachmentIndex('user-A', 'T-2', 'a2', -1)).toMatchObject({
      path: 'radar-cache/accounts/user-A/attachments/T-2/v3/a2.pdf',
    });
    // Second hit reads the new index/path, not the legacy path.
    const second = await fixture.cache.readAttachment(PRINCIPAL, tender, 'a2', 'a2.pdf');
    expect(second).toMatchObject({ ok: true, hit: true });
    expect((second as { migrated?: boolean }).migrated).toBeUndefined();

    // Account B cannot reuse the unowned path (it was deleted) nor A's account-root bytes.
    fixture.setAccount({ state: 'confirmed', accountKey: 'user-B' });
    const missB = await fixture.cache.readAttachment(PRINCIPAL, tender, 'a2', 'a2.pdf');
    expect(missB).toMatchObject({ ok: true, hit: false });
    expect((missB as { path: string }).path).toBe('radar-cache/accounts/user-B/attachments/T-2/v3/a2.pdf');
    expect(await fixture.agentData.read('tender-radar', 'radar-cache/accounts/user-B/attachments/T-2/v3/a2.pdf', PRINCIPAL))
      .toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    fixture.lifecycle.close();
  });

  it('known attachmentsVersion never uses legacy v<version> bytes as the new key; unconfirmed reads/writes fail closed', async () => {
    const base = tempDir('radar-p1-1a-att-guards-');
    const fixture = attachmentFixture(base, { state: 'confirmed', accountKey: 'user-A' });
    const legacyPath = 'radar-cache/attachments/T-3/v3/a3.pdf';
    await fixture.agentData.write('tender-radar', legacyPath, Buffer.from([1]).toString('base64'), PRINCIPAL);
    const known = { id: 'T-3', version: 3, attachmentsVersion: 2, archiveState: 'active' };
    const miss = await fixture.cache.readAttachment(PRINCIPAL, known, 'a3', 'a3.pdf');
    expect(miss).toMatchObject({ ok: true, hit: false });
    expect(await fixture.agentData.read('tender-radar', 'radar-cache/accounts/user-A/attachments/T-3/v2/a3.pdf', PRINCIPAL))
      .toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });

    // Unconfirmed: no legacy read, no account path/index write.
    fixture.setAccount({ state: 'unconfirmed' });
    const readSpy = vi.spyOn(fixture.agentData, 'read');
    expect(await fixture.cache.readAttachment(PRINCIPAL, { id: 'T-3', version: 3 }, 'a3', 'a3.pdf'))
      .toMatchObject({ ok: false, error: { code: 'IDENTITY_UNCONFIRMED' } });
    expect(readSpy).not.toHaveBeenCalled();
    expect(await fixture.cache.writeAttachment(PRINCIPAL, { id: 'T-3', version: 3 }, 'a3', 'a3.pdf', new Uint8Array([2])))
      .toMatchObject({ ok: false, error: { code: 'IDENTITY_UNCONFIRMED' } });
    expect(fixture.lifecycle.listAttachmentIndex('user-A')).toEqual([]);

    // Cleanup: account root deletion + legacy path cleanup.
    fixture.setAccount({ state: 'confirmed', accountKey: 'user-A' });
    expect(await fixture.cache.writeAttachment(PRINCIPAL, { id: 'T-4', version: 1 }, 'a4', 'a4.pdf', new Uint8Array([4])))
      .toMatchObject({ ok: true });
    fixture.setAccount({ state: 'confirmed', accountKey: 'user-B' });
    expect(await fixture.cache.writeAttachment(PRINCIPAL, { id: 'T-4', version: 1 }, 'a4', 'a4.pdf', new Uint8Array([5])))
      .toMatchObject({ ok: true });
    await fixture.cache.clearAccountAttachments('user-A', PRINCIPAL);
    expect(fixture.lifecycle.listAttachmentIndex('user-A')).toEqual([]);
    expect(await fixture.agentData.read('tender-radar', 'radar-cache/accounts/user-A/attachments/T-4/v1/a4.pdf', PRINCIPAL))
      .toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(fixture.lifecycle.listAttachmentIndex('user-B')).toHaveLength(1);
    await fixture.cache.clearLegacyPaths(PRINCIPAL);
    expect(await fixture.agentData.read('tender-radar', legacyPath, PRINCIPAL))
      .toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    fixture.lifecycle.close();
  });
});
