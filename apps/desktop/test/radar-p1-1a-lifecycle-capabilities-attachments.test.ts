// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuditStore } from '@sparkii/approval';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentDataService, AgentDataSessionRegistry } from '../electron/main/agent-data-service.js';
import { ExternalServiceHub } from '../electron/main/external-service.js';
import { registerTenderRadarExternalService, tenderRadarRemoteExecutor } from '../electron/main/external-service-registration.js';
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
    const columnsOf = (table: string) => (service.database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name).sort();
    expect(columnsOf('radar_sync_state')).toEqual([
      'account_key', 'archive_state', 'generation', 'include_reject', 'last_error_at', 'last_error_code',
      'last_full_sync_at', 'last_synced_at', 'rebuilding', 'stage_cursor', 'sync_token',
    ]);
    expect(columnsOf('radar_tender')).toEqual([
      'account_key', 'archive_reason', 'archive_state', 'archived_at', 'attachments_version', 'buyer',
      'content_version', 'deadline', 'detail_revision', 'fetched_at', 'generation', 'hidden', 'hidden_reason',
      'id', 'payload_json', 'revision', 'title', 'updated_at',
    ]);
    expect(columnsOf('radar_tender_removed')).toEqual([
      'account_key', 'acknowledged', 'id', 'last_title', 'reason', 'removed_at', 'revision',
    ]);
    expect(columnsOf('radar_annotation_cache')).toEqual([
      'account_key', 'author_id', 'author_name', 'body', 'can_edit', 'created_at', 'edited_at', 'fetched_at',
      'id', 'source', 'tender_id', 'tender_revision', 'updated_at',
    ]);
    expect(columnsOf('radar_attachment_cache')).toEqual([
      'account_key', 'archived_owner', 'attachment_id', 'attachments_version', 'content_type', 'downloaded_at',
      'last_access_at', 'name', 'path', 'size_bytes', 'superseded', 'tender_id',
    ]);
    expect(columnsOf('radar_meta')).toEqual(['key', 'value']);
    service.close();
  });

  it('refuses to downgrade/overwrite a newer schema_version', () => {
    const base = tempDir('radar-p1-1a-schema-v2-');
    const service = new RadarLifecycleService({ dataDir: base });
    service.database.prepare("UPDATE radar_meta SET value = '2' WHERE key = 'schema_version'").run();
    service.close();
    expect(() => new RadarLifecycleService({ dataDir: base })).toThrow(/newer than supported/);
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
    // Rows written while rebuilding are hidden until token commit (list, getTender and 304 gate).
    service.upsertTenderFromList('user-A', { id: 'T-1', revision: 2, title: 'new', archiveState: 'active' });
    expect(service.listTenders('user-A')).toEqual([]);
    expect(service.getTender('user-A', 'T-1')).toBeUndefined();
    expect(service.canUseDetail304('user-A', 'T-1')).toBe(false);
    // A page with hasMore=true must never persist the token or clear rebuilding.
    expect(service.commitSyncToken('user-A', 'token-must-not-stick', { hasMore: true, full: true })).toBe(false);
    expect(service.getSyncState('user-A')).toMatchObject({ syncToken: null, rebuilding: 1, generation: 2 });
    expect(service.getTender('user-A', 'T-1')).toBeUndefined();
    expect(service.commitSyncToken('user-A', 'token-new', { hasMore: false, full: true })).toBe(true);
    expect(service.listTenders('user-A').map((row) => row.title)).toEqual(['new']);
    expect(service.getTender('user-A', 'T-1')?.title).toBe('new');
    // A row from a stale generation is not visible even after rebuilding ends.
    service.database.prepare("UPDATE radar_sync_state SET generation = generation + 1 WHERE account_key = 'user-A'").run();
    expect(service.getTender('user-A', 'T-1')).toBeUndefined();
    expect(service.canUseDetail304('user-A', 'T-1')).toBe(false);
    service.database.prepare("UPDATE radar_sync_state SET generation = generation - 1 WHERE account_key = 'user-A'").run();

    service.upsertTenderFromList('user-A', { id: 'T-2', revision: 1, title: 'A2', archiveState: 'archived' });
    service.upsertTenderFromList('user-B', { id: 'T-1', revision: 1, title: 'B1', archiveState: 'active' });
    service.upsertAnnotation('user-A', { id: 'N1', tenderId: 'T-1', body: 'a', authorId: 'u', authorName: 'u', createdAt: 't', updatedAt: 't' });
    service.upsertAnnotation('user-B', { id: 'N1', tenderId: 'T-1', body: 'b', authorId: 'u', authorName: 'u', createdAt: 't', updatedAt: 't' });
    service.upsertTenderFromList('user-A', { id: 'T-9', revision: 2, title: '待删除', archiveState: 'active' });
    expect(service.writeRemoved('user-A', { id: 'T-9', reason: 'deleted', revision: 3 })).toBe(true);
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

  it('tombstones ignore unknown ids and stale revisions; only accepted upserts clear tombstones', () => {
    const base = tempDir('radar-p1-1a-removed-');
    const service = new RadarLifecycleService({ dataDir: base, now: () => 1000 });
    service.upsertTenderFromList('user-A', { id: 'T-1', revision: 5, title: 'old', archiveState: 'active' });
    // Unknown ids are idempotently ignored: no tombstone, no counter event.
    const events: Array<Record<string, unknown>> = [];
    service.onCacheChanged((event) => events.push(event as unknown as Record<string, unknown>));
    expect(service.writeRemoved('user-A', { id: 'T-unknown', reason: 'deleted', revision: 1 })).toBe(false);
    expect(service.getRemoved('user-A', 'T-unknown')).toBeUndefined();
    expect(events).toEqual([]);
    // Removed revision older than the cached tender is ignored.
    expect(service.writeRemoved('user-A', { id: 'T-1', reason: 'deleted', revision: 4 })).toBe(false);
    expect(service.getRemoved('user-A', 'T-1')).toBeUndefined();
    // Existing id with a newer revision writes the tombstone and keeps the cached title.
    expect(service.writeRemoved('user-A', { id: 'T-1', reason: 'deleted', revision: 5 })).toBe(true);
    expect(service.getRemoved('user-A', 'T-1')).toMatchObject({ reason: 'deleted', revision: 5, lastTitle: 'old' });
    // Stale upsert (incoming revision < cached row) must NOT clear the tombstone/hidden state.
    service.upsertTenderFromList('user-A', { id: 'T-1', revision: 4, title: 'stale-title', archiveState: 'active' });
    expect(service.getRemoved('user-A', 'T-1')).toMatchObject({ revision: 5 });
    expect(service.getTender('user-A', 'T-1')?.title).toBe('old');
    // Accepted upsert clears the tombstone.
    service.upsertTenderFromList('user-A', { id: 'T-1', revision: 6, title: 'recovered', archiveState: 'active' });
    expect(service.getRemoved('user-A', 'T-1')).toBeUndefined();
    expect(service.getTender('user-A', 'T-1')?.title).toBe('recovered');
    service.close();
  });

  it('newer removed revision blocks same-revision stale upsert: tombstone kept and row never revived', () => {
    const base = tempDir('radar-p1-1a-removed-newer-');
    const service = new RadarLifecycleService({ dataDir: base, now: () => 1000 });
    service.upsertTenderFromList('user-A', { id: 'T-1', revision: 5, title: 'old', archiveState: 'active' });
    // Removed revision (6) is newer than the cached row revision (5).
    expect(service.writeRemoved('user-A', { id: 'T-1', reason: 'deleted', revision: 6 })).toBe(true);
    expect(service.getRemoved('user-A', 'T-1')).toMatchObject({ revision: 6, reason: 'deleted' });
    // Same revision as the cached row (5) is stale relative to the newer tombstone: ignored, not revived.
    service.upsertTenderFromList('user-A', { id: 'T-1', revision: 5, title: 'stale-revive', archiveState: 'active' });
    expect(service.getRemoved('user-A', 'T-1')).toMatchObject({ revision: 6, reason: 'deleted' });
    expect(service.getTender('user-A', 'T-1')).toMatchObject({ revision: 5, title: 'old' });
    // Detail at the same stale revision is also blocked and cannot clear tombstone/detail state.
    service.upsertTenderFromDetail('user-A', { id: 'T-1', revision: 5, title: 'stale-detail' });
    expect(service.getRemoved('user-A', 'T-1')).toMatchObject({ revision: 6 });
    expect(service.getTender('user-A', 'T-1')?.detailRevision).toBeNull();
    // Even if the cached row is gone (deleted from radar_tender), a stale upsert must not re-insert it.
    service.database.prepare("DELETE FROM radar_tender WHERE account_key = 'user-A' AND id = 'T-1'").run();
    service.upsertTenderFromList('user-A', { id: 'T-1', revision: 5, title: 'stale-reinsert', archiveState: 'active' });
    expect(service.getTender('user-A', 'T-1')).toBeUndefined();
    expect(service.getRemoved('user-A', 'T-1')).toMatchObject({ revision: 6 });
    // Incoming revision >= tombstone revision is accepted, clears the tombstone and stores the fresh row.
    expect(service.upsertTenderFromList('user-A', { id: 'T-1', revision: 6, title: 'fresh', archiveState: 'active' }))
      .toMatchObject({ revision: 6, title: 'fresh' });
    expect(service.getRemoved('user-A', 'T-1')).toBeUndefined();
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
    // Renderer responses never expose platform userId/accountKey.
    expect(JSON.stringify(snapshot)).not.toContain('user-A');
    expect(JSON.stringify(snapshot)).not.toContain('accountKey');
    const tenderGet = await hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.tender.get', { id: 'T-1' });
    expect(tenderGet).toMatchObject({ ok: true, data: { id: 'T-1' } });
    expect(JSON.stringify(tenderGet)).not.toContain('user-A');
    expect(JSON.stringify(tenderGet)).not.toContain('accountKey');
    // Local action tender.get also hides partial rows while rebuilding.
    lifecycle.beginFullSync('user-A');
    lifecycle.upsertTenderFromList('user-A', { id: 'T-2', revision: 1, title: 'partial', archiveState: 'active' });
    expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.tender.get', { id: 'T-2' }))
      .toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    const rebuildingSnapshot = await hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.snapshot', {});
    expect((rebuildingSnapshot as { data: { rows: unknown[] } }).data.rows).toEqual([]);
    lifecycle.commitSyncToken('user-A', 'token-rebuilt', { full: true });
    expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.tender.get', { id: 'T-2' }))
      .toMatchObject({ ok: true, data: { id: 'T-2' } });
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
    expect(probe.toolWriteAllowed('user-A')).toBe(true);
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
      // Every per-bit gating helper (the consumption surface) reflects only its own bit.
      expect(fixture.probe.lifecycleEnabled('u1'), bit).toBe(capabilities.lifecycle);
      expect(fixture.probe.deltaEnabled('u1'), bit).toBe(capabilities.delta);
      expect(fixture.probe.annotationsEnabled('u1'), bit).toBe(capabilities.annotations);
      expect(fixture.probe.writeIdempotencyEnabled('u1'), bit).toBe(capabilities.writeIdempotency);
      expect(fixture.probe.toolWriteAllowed('u1'), bit).toBe(true);
      expect(fixture.probe.toolWriteRequiresIfMatch('u1'), bit).toBe(capabilities.lifecycle);
      expect(fixture.paths, bit).toEqual(['/v1/me']);
    }
    // Object present but all bits false is still not legacy (per-bit gating).
    const allFalse = probeFixture(async () => json({ userId: 'u1', capabilities: {} }));
    const allFalseSnap = await allFalse.probe.probe({ accountKey: 'u1', baseUrl: 'https://platform.example', token: 't' });
    expect(allFalseSnap).toMatchObject({ state: 'ready', legacy: false, confirmed: true });
    expect(allFalseSnap.enabled).toEqual({ lifecycle: false, delta: false, annotations: false, writeIdempotency: false });
    expect(allFalse.probe.toolWriteAllowed('u1')).toBe(true);
    expect(allFalse.probe.toolWriteRequiresIfMatch('u1')).toBe(false);
  });

  it('capability gating consumption: legacy/partial confirmed allow tool writes, lifecycle controls If-Match requirement, unknown blocks', async () => {
    const runtimeFor = (probe: RadarCapabilityProbe) => ({
      platform: { resolveAccount: () => ({ state: 'confirmed', accountKey: 'user-A' }) },
      radarCapabilities: probe,
    }) as unknown as Runtime;
    const runWrite = async (runtime: Runtime) => {
      const request = vi.fn(async () => ({ ok: true as const, data: {} }));
      const result = await tenderRadarRemoteExecutor(runtime)({
        toolName: 'tender.status', args: { targetTenderId: 'T-1', status: 'following' }, owner: OWNER,
        targetTenderId: 'T-1', target: { id: 'T-1' }, request,
      });
      return { result, request };
    };

    // Old server (no capabilities) = legacy: tool writes are still allowed without If-Match, delta is disabled.
    const legacy = probeFixture(async () => json({ userId: 'u1', tenantId: 't1', roles: ['sales'] }));
    await legacy.probe.probe({ accountKey: 'user-A', baseUrl: 'https://platform.example', token: 't' });
    expect(legacy.probe.deltaEnabled('user-A')).toBe(false);
    expect(legacy.probe.toolWriteAllowed('user-A')).toBe(true);
    const legacyWrite = await runWrite(runtimeFor(legacy.probe));
    expect(legacyWrite.result).toMatchObject({ ok: true });
    expect(legacyWrite.request).toHaveBeenCalledTimes(1);

    // Partial false: lifecycle=false keeps writes available but not requiring If-Match; other bits stay enabled.
    const partial = probeFixture(async () => json({ capabilities: { lifecycle: false, delta: true, annotations: true, writeIdempotency: true } }));
    await partial.probe.probe({ accountKey: 'user-A', baseUrl: 'https://platform.example', token: 't' });
    expect(partial.probe.lifecycleEnabled('user-A')).toBe(false);
    expect(partial.probe.deltaEnabled('user-A')).toBe(true);
    expect(partial.probe.annotationsEnabled('user-A')).toBe(true);
    expect(partial.probe.writeIdempotencyEnabled('user-A')).toBe(true);
    expect(partial.probe.toolWriteAllowed('user-A')).toBe(true);
    expect(partial.probe.toolWriteRequiresIfMatch('user-A')).toBe(false);
    const partialWrite = await runWrite(runtimeFor(partial.probe));
    expect(partialWrite.result).toMatchObject({ ok: true });
    expect(partialWrite.request).toHaveBeenCalledTimes(1);

    // lifecycle=true requires If-Match for tool writes (capability consumer signal).
    const lifecycle = probeFixture(async () => json({ capabilities: { lifecycle: true, delta: false, annotations: false, writeIdempotency: false } }));
    await lifecycle.probe.probe({ accountKey: 'user-A', baseUrl: 'https://platform.example', token: 't' });
    expect(lifecycle.probe.lifecycleEnabled('user-A')).toBe(true);
    expect(lifecycle.probe.toolWriteRequiresIfMatch('user-A')).toBe(true);
    expect(lifecycle.probe.deltaEnabled('user-A')).toBe(false);

    // Unknown (never probed) blocks tool writes completely.
    const unknown = new RadarCapabilityProbe();
    const unknownWrite = await runWrite(runtimeFor(unknown));
    expect(unknownWrite.result).toMatchObject({ ok: false, error: { code: 'CAPABILITY_UNKNOWN' } });
    expect(unknownWrite.request).not.toHaveBeenCalled();
    expect([...legacy.paths, ...partial.paths, ...lifecycle.paths].every((path) => path === '/v1/me')).toBe(true);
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

  it('hanging /v1/me times out to capability_unknown / keeps last confirmed and aborts the fetch signal', async () => {
    let mode: 'hang' | 'ready' = 'hang';
    let aborted = false;
    const probe = new RadarCapabilityProbe({
      timeoutMs: 40,
      now: () => 5000,
      fetchImpl: ((_input: RequestInfo | URL, init?: RequestInit) => {
        if (mode === 'hang') {
          init?.signal?.addEventListener('abort', () => { aborted = true; });
          return new Promise<Response>(() => { /* never settles */ });
        }
        return Promise.resolve(json({ capabilities: { lifecycle: true, delta: true, annotations: true, writeIdempotency: true } }));
      }) as unknown as typeof fetch,
    });
    const started = Date.now();
    const first = await probe.probe({ accountKey: 'u1', baseUrl: 'https://platform.example', token: 't' });
    expect(first).toMatchObject({ state: 'capability_unknown', confirmed: false, lastError: 'timeout' });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(aborted).toBe(true);
    // A confirmed snapshot is retained (stale) when a later probe hangs.
    mode = 'ready';
    expect((await probe.probe({ accountKey: 'u1', baseUrl: 'https://platform.example', token: 't' })).state).toBe('ready');
    mode = 'hang';
    aborted = false;
    const stale = await probe.probe({ accountKey: 'u1', baseUrl: 'https://platform.example', token: 't' });
    expect(stale).toMatchObject({ state: 'ready', confirmed: true, stale: true, lastError: 'timeout' });
    expect(stale.enabled).toEqual({ lifecycle: true, delta: true, annotations: true, writeIdempotency: true });
    expect(aborted).toBe(true);
  });

  it('malformed capabilities field is invalid (keeps last confirmed) instead of being misclassified as legacy', async () => {
    let mode: 'ok' | 'bad' = 'ok';
    const probe = new RadarCapabilityProbe({
      fetchImpl: (async () => json(mode === 'ok'
        ? { capabilities: { lifecycle: true, delta: true, annotations: true, writeIdempotency: true } }
        : { capabilities: 'broken' })) as unknown as typeof fetch,
      now: () => 5000,
    });
    // First malformed response with no confirmed snapshot stays capability_unknown/invalid.
    const badProbe = new RadarCapabilityProbe({
      fetchImpl: (async () => json({ capabilities: ['broken'] })) as unknown as typeof fetch,
    });
    expect(await badProbe.probe({ accountKey: 'u1', baseUrl: 'https://platform.example', token: 't' }))
      .toMatchObject({ state: 'capability_unknown', lastError: 'invalid', confirmed: false });
    expect((await probe.probe({ accountKey: 'u1', baseUrl: 'https://platform.example', token: 't' })).state).toBe('ready');
    mode = 'bad';
    const stale = await probe.probe({ accountKey: 'u1', baseUrl: 'https://platform.example', token: 't' });
    expect(stale).toMatchObject({ state: 'ready', confirmed: true, stale: true, lastError: 'invalid', legacy: false });
    expect(stale.enabled).toEqual({ lifecycle: true, delta: true, annotations: true, writeIdempotency: true });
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

  it('fallback v<version> bump (no attachmentsVersion) misses the old index/path and never reuses old bytes', async () => {
    const base = tempDir('radar-p1-1a-att-fallback-bump-');
    const fixture = attachmentFixture(base, { state: 'confirmed', accountKey: 'user-A' });
    const v3 = { id: 'T-V', version: 3, archiveState: 'active' };
    const v4 = { id: 'T-V', version: 4, archiveState: 'active' };
    expect(await fixture.cache.writeAttachment(PRINCIPAL, v3, 'a1', 'a.pdf', new Uint8Array([3, 3]))).toMatchObject({
      ok: true, indexVersion: -1, path: 'radar-cache/accounts/user-A/attachments/T-V/v3/a1.pdf',
    });
    const readV3 = await fixture.cache.readAttachment(PRINCIPAL, v3, 'a1', 'a.pdf');
    expect(readV3).toMatchObject({ ok: true, hit: true, indexVersion: -1 });
    expect(Array.from((readV3 as { bytes: Uint8Array }).bytes)).toEqual([3, 3]);
    // v3 -> v4 fallback bump: the -1 index row still points at v3; path mismatch must be a miss, not old bytes.
    const missV4 = await fixture.cache.readAttachment(PRINCIPAL, v4, 'a1', 'a.pdf');
    expect(missV4).toMatchObject({ ok: true, hit: false, indexVersion: -1, path: 'radar-cache/accounts/user-A/attachments/T-V/v4/a1.pdf' });
    expect(await fixture.cache.writeAttachment(PRINCIPAL, v4, 'a1', 'a.pdf', new Uint8Array([4, 4]))).toMatchObject({
      ok: true, path: 'radar-cache/accounts/user-A/attachments/T-V/v4/a1.pdf',
    });
    const readV4 = await fixture.cache.readAttachment(PRINCIPAL, v4, 'a1', 'a.pdf');
    expect(readV4).toMatchObject({ ok: true, hit: true });
    expect(Array.from((readV4 as { bytes: Uint8Array }).bytes)).toEqual([4, 4]);
    // Reading the older fallback version after v4 is indexed must also miss (never v4 bytes).
    const readOldV3 = await fixture.cache.readAttachment(PRINCIPAL, v3, 'a1', 'a.pdf');
    expect(readOldV3).toMatchObject({ ok: true, hit: false });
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
