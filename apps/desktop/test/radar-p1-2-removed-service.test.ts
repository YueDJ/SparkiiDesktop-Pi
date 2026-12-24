// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuditStore } from '@sparkii/approval';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentDataService, AgentDataSessionRegistry } from '../electron/main/agent-data-service.js';
import { ExternalServiceHub } from '../electron/main/external-service.js';
import { registerTenderRadarExternalService } from '../electron/main/external-service-registration.js';
import { handleRadarReadForbidden } from '../electron/main/external-service-registry.js';
import { RadarLifecycleService } from '../electron/main/radar-lifecycle-service.js';
import { RadarSyncCoordinator } from '../electron/main/radar-sync-coordinator.js';
import { RadarCapabilityProbe } from '../electron/main/radar-capability-probe.js';
import type { RadarAccountResolution } from '../electron/main/tender-radar-account.js';
import type { Runtime } from '../electron/main/runtime.js';

const bases: string[] = [];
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
afterEach(() => {
  vi.restoreAllMocks();
  for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true });
});

describe('P1-2 B4/B5 removed tombstones, detail 404 shared delete path and read-forbidden cleanup', () => {
  it('cached detail-404 advances tombstone revision (+1), blocks stale same-revision re-upsert, preserves existing excluded and cleans unknown orphans without tombstone', async () => {
    const base = tempDir('radar-p1-2-removed-');
    const service = new RadarLifecycleService({ dataDir: base, now: () => 1000 });
    const events: Array<Record<string, unknown>> = [];
    service.onCacheChanged((event) => events.push(event as unknown as Record<string, unknown>));

    service.upsertTenderFromList('user-A', { id: 'T-1', revision: 5, title: '待下线商机', archiveState: 'active' });
    service.upsertAnnotation('user-A', { id: 'N1', tenderId: 'T-1', body: '批注', authorId: 'u', authorName: 'u', createdAt: 't', updatedAt: 't' });
    service.upsertAttachmentIndex('user-A', {
      tenderId: 'T-1', attachmentId: 'a1', attachmentsVersion: 0, path: 'p', name: 'n', contentType: 'c',
      sizeBytes: 1, downloadedAt: 1, lastAccessAt: 1, superseded: 0, archivedOwner: 0,
    });
    // 404 is ambiguous -> neutral reason 'unknown', never a false 'deleted' assertion.
    // Non-delete reasons keep the cached row/annotations/attachment index (§3.4).
    const recorded = await service.recordRemovedFromDetail('user-A', 'T-1', 'unknown');
    expect(recorded).toMatchObject({ recorded: true, reason: 'unknown' });
    expect(service.listRemoved('user-A')).toMatchObject([{ id: 'T-1', reason: 'unknown', revision: 6, lastTitle: '待下线商机', acknowledged: 0 }]);
    expect(service.getTender('user-A', 'T-1')).toMatchObject({ id: 'T-1', hidden: 1, hiddenReason: 'unknown', revision: 5 });
    expect(service.listAnnotations('user-A', 'T-1')).toHaveLength(1);
    expect(service.listAttachmentIndex('user-A', 'T-1')).toHaveLength(1);
    expect(events).toEqual(expect.arrayContaining([expect.objectContaining({ reason: 'tender-removed', tenderId: 'T-1', removedReason: 'unknown', deleted: false })]));
    // Stale same-revision (r5) item cannot revive the hidden row or erase the r6 tombstone.
    service.upsertTenderFromList('user-A', { id: 'T-1', revision: 5, title: 'stale-revive', archiveState: 'active' });
    expect(service.getTender('user-A', 'T-1')).toMatchObject({ hidden: 1, hiddenReason: 'unknown' });
    expect(service.listRemoved('user-A')[0]).toMatchObject({ reason: 'unknown', revision: 6 });

    // Existing higher-priority excluded tombstone is preserved, but a cached row still gets the
    // shared delete cleanup (row/annotations/attachment index removed, revision advances).
    service.upsertTenderFromList('user-A', { id: 'T-EX', revision: 3, title: '已排除商机', archiveState: 'active' });
    service.upsertAnnotation('user-A', { id: 'N-EX', tenderId: 'T-EX', body: '排除批注', authorId: 'u', authorName: 'u', createdAt: 't', updatedAt: 't' });
    service.upsertAttachmentIndex('user-A', {
      tenderId: 'T-EX', attachmentId: 'ex1', attachmentsVersion: 0, path: 'p-ex', name: 'n', contentType: 'c',
      sizeBytes: 1, downloadedAt: 1, lastAccessAt: 1, superseded: 0, archivedOwner: 0,
    });
    expect(service.writeRemoved('user-A', { id: 'T-EX', reason: 'excluded', revision: 3 })).toBe(true);
    const repeated = await service.recordRemovedFromDetail('user-A', 'T-EX', 'deleted');
    expect(repeated).toMatchObject({ recorded: true, reason: 'excluded', existing: true });
    expect(service.listRemoved('user-A').find((row) => row.id === 'T-EX')).toMatchObject({ reason: 'excluded', revision: 4 });
    expect(service.getTender('user-A', 'T-EX')).toBeUndefined();
    expect(service.listAnnotations('user-A', 'T-EX')).toEqual([]);
    expect(service.listAttachmentIndex('user-A', 'T-EX')).toEqual([]);

    // Unknown id: no tombstone / no removed count, but orphan attachment cleanup still runs.
    service.upsertAttachmentIndex('user-A', {
      tenderId: 'T-ORPHAN', attachmentId: 'o1', attachmentsVersion: 0, path: 'orphan', name: 'o', contentType: 'c',
      sizeBytes: 1, downloadedAt: 1, lastAccessAt: 1, superseded: 0, archivedOwner: 0,
    });
    const beforeUnknown = service.listRemoved('user-A').length;
    const orphan = await service.recordRemovedFromDetail('user-A', 'T-ORPHAN', 'deleted');
    expect(orphan).toMatchObject({ recorded: false, reason: null });
    expect(service.listRemoved('user-A').length).toBe(beforeUnknown);
    expect(service.listRemoved('user-A').some((row) => row.id === 'T-ORPHAN')).toBe(false);
    expect(service.listAttachmentIndex('user-A', 'T-ORPHAN')).toEqual([]);

    expect(service.acknowledgeRemoved('user-A', 'T-1')).toBe(1);
    expect(service.listRemoved('user-A').find((row) => row.id === 'T-1')).toMatchObject({ acknowledged: 1 });

    // #13 evidence: ETag 304 gate only for complete detail at the same revision.
    service.upsertTenderFromList('user-B', { id: 'T-2', revision: 4, title: 'B', archiveState: 'active' });
    expect(service.canUseDetail304('user-B', 'T-2')).toBe(false);
    service.upsertTenderFromDetail('user-B', { id: 'T-2', revision: 4, title: 'B', archiveState: 'active', attachments: [] });
    expect(service.canUseDetail304('user-B', 'T-2')).toBe(true);
    service.upsertTenderFromWrite('user-B', { id: 'T-2', revision: 4, title: 'B', archiveState: 'active' });
    expect(service.canUseDetail304('user-B', 'T-2')).toBe(false);
    service.close();
  });

  it('P1-5 hook failures keep attachment index retryable on detail 404, and a retry clears it', async () => {
    const base = tempDir('radar-p1-2-removed-hook-');
    const cleanupErrors: Array<{ reason: string; code: string; count: number }> = [];
    const service = new RadarLifecycleService({
      dataDir: base, now: () => 1000,
      onAttachmentCleanupError: (event) => cleanupErrors.push(event),
    });
    service.upsertTenderFromList('user-A', { id: 'T-HOOK', revision: 2, title: '清理失败', archiveState: 'active' });
    service.upsertAttachmentIndex('user-A', {
      tenderId: 'T-HOOK', attachmentId: 'a1', attachmentsVersion: 0, path: 'p', name: 'n', contentType: 'c',
      sizeBytes: 1, downloadedAt: 1, lastAccessAt: 1, superseded: 0, archivedOwner: 0,
    });
    let fail = true;
    const hook = vi.fn(async (accountKey: string, tenderId: string) => {
      if (fail) return { ok: false, failedCount: 1, failureCodes: { EACCES: 1 } };
      service.deleteAttachmentIndex(accountKey, tenderId, 'a1', 0);
      return { ok: true, failedCount: 0 };
    });
    service.setAttachmentCleanupHook(hook);
    const first = await service.recordRemovedFromDetail('user-A', 'T-HOOK', 'deleted');
    expect(first).toMatchObject({ recorded: true, reason: 'deleted' });
    expect(hook).toHaveBeenCalledWith('user-A', 'T-HOOK', 'deleted');
    // Failed byte delete keeps index row retryable and reports the cleanup error.
    expect(service.listAttachmentIndex('user-A', 'T-HOOK')).toHaveLength(1);
    expect(cleanupErrors.at(-1)).toMatchObject({ reason: 'attachment-cleanup-failed', code: 'EACCES', count: 1 });
    fail = false;
    const retry = await service.recordRemovedFromDetail('user-A', 'T-HOOK', 'deleted');
    expect(retry).toMatchObject({ recorded: false, reason: 'deleted', existing: true });
    expect(hook).toHaveBeenCalledTimes(2);
    expect(service.listAttachmentIndex('user-A', 'T-HOOK')).toEqual([]);
    service.close();
  });

  it('existing band_reject/archived/unknown tombstones keep row/annotations/attachment index and reason on 404 (never overwritten by higher-rev deleted)', async () => {
    const base = tempDir('radar-p1-2-removed-non-delete-');
    const service = new RadarLifecycleService({ dataDir: base, now: () => 1000 });
    const cleanupHook = vi.fn(async (accountKey: string, tenderId?: string) => {
      if (tenderId) service.deleteTenderAttachmentIndex(accountKey, tenderId);
      else service.deleteAccountAttachmentIndex(accountKey);
      return { ok: true, failedCount: 0 };
    });
    service.setAttachmentCleanupHook(cleanupHook);
    const events: Array<Record<string, unknown>> = [];
    service.onCacheChanged((event) => events.push(event as unknown as Record<string, unknown>));

    for (const reason of ['band_reject', 'archived', 'unknown'] as const) {
      const id = `T-${reason}`;
      service.upsertTenderFromList('user-A', {
        id, revision: 5, title: `保留 ${reason}`, archiveState: reason === 'archived' ? 'archived' : 'active',
      });
      service.upsertAnnotation('user-A', { id: `N-${reason}`, tenderId: id, body: '保留批注', authorId: 'u', authorName: 'u', createdAt: 't', updatedAt: 't' });
      service.upsertAttachmentIndex('user-A', {
        tenderId: id, attachmentId: `a-${reason}`, attachmentsVersion: 0, path: `p-${reason}`, name: 'n', contentType: 'c',
        sizeBytes: 1, downloadedAt: 1, lastAccessAt: 1, superseded: 0, archivedOwner: 0,
      });
      expect(service.writeRemoved('user-A', { id, reason, revision: 5 })).toBe(true);
      const result = await service.recordRemovedFromDetail('user-A', id, 'unknown');
      expect(result).toMatchObject({ reason, existing: true });
      // Row, annotations and attachment index/bytes survive; cleanup hook never ran for non-delete reasons.
      expect(service.getTender('user-A', id)).toMatchObject({ id, revision: 5 });
      expect(service.listAnnotations('user-A', id)).toHaveLength(1);
      expect(service.listAttachmentIndex('user-A', id)).toHaveLength(1);
      expect(cleanupHook).not.toHaveBeenCalled();
      expect(service.listRemoved('user-A').find((row) => row.id === id)).toMatchObject({ reason, revision: 6 });
      expect(events).toEqual(expect.arrayContaining([expect.objectContaining({ reason: 'tender-removed', tenderId: id, removedReason: reason, deleted: false })]));
    }

    // Existing band_reject tombstone + row must keep its reason/row/attachments even when a
    // detail 404 arrives with incoming 'deleted' at a higher revision (never overwrite to deleted).
    service.upsertTenderFromList('user-A', { id: 'T-UPGRADE', revision: 7, title: '保持降档', archiveState: 'active' });
    service.upsertAnnotation('user-A', { id: 'N-UP', tenderId: 'T-UPGRADE', body: '保留批注', authorId: 'u', authorName: 'u', createdAt: 't', updatedAt: 't' });
    service.upsertAttachmentIndex('user-A', {
      tenderId: 'T-UPGRADE', attachmentId: 'up1', attachmentsVersion: 0, path: 'p-up', name: 'n', contentType: 'c',
      sizeBytes: 1, downloadedAt: 1, lastAccessAt: 1, superseded: 0, archivedOwner: 0,
    });
    expect(service.writeRemoved('user-A', { id: 'T-UPGRADE', reason: 'band_reject', revision: 7 })).toBe(true);
    const preserved = await service.recordRemovedFromDetail('user-A', 'T-UPGRADE', 'deleted', { fallbackRevision: 7 });
    expect(preserved).toMatchObject({ recorded: true, reason: 'band_reject', existing: true });
    expect(service.getTender('user-A', 'T-UPGRADE')).toMatchObject({ id: 'T-UPGRADE', revision: 7, hidden: 1, hiddenReason: 'band_reject' });
    expect(service.listAnnotations('user-A', 'T-UPGRADE')).toHaveLength(1);
    expect(service.listAttachmentIndex('user-A', 'T-UPGRADE')).toHaveLength(1);
    expect(service.listRemoved('user-A').find((row) => row.id === 'T-UPGRADE')).toMatchObject({ reason: 'band_reject', revision: 8 });
    expect(cleanupHook).not.toHaveBeenCalled();
    service.close();
  });

  it('coordinator forbidden broadcast + local forbidden action are idempotent: ACCESS_DISABLED kept, generation unchanged, no second cleanup', async () => {
    const base = tempDir('radar-p1-2-forbidden-idempotent-');
    const audit = { append: vi.fn(async (event: Record<string, unknown>) => ({ ...event, id: 'audit', ts: 1 })) } as unknown as AuditStore;
    const storage = safeStorage();
    const agentData = new AgentDataService({ dataDir: base, audit, storage });
    const sessions = new AgentDataSessionRegistry();
    sessions.register('session-1', 'user-1');
    const resolution: RadarAccountResolution = { state: 'confirmed', accountKey: 'user-A' };
    const loginTicket = { value: 'fixture-login-ticket' };
    const handleAuthFailure = vi.fn(() => { loginTicket.value = ''; });
    const platform = { resolveAccount: () => resolution, knowledgeConnection: () => null, ticket: () => loginTicket.value, handleAuthFailure };
    const lifecycle = new RadarLifecycleService({ dataDir: base, resolveAccount: () => resolution });
    const events: Array<Record<string, unknown>> = [];
    lifecycle.onCacheChanged((event) => events.push(event as unknown as Record<string, unknown>));
    const cleanupHook = vi.fn(async (accountKey: string, tenderId?: string) => {
      if (tenderId) lifecycle.deleteTenderAttachmentIndex(accountKey, tenderId);
      else lifecycle.deleteAccountAttachmentIndex(accountKey);
      return { ok: true, failedCount: 0 };
    });
    lifecycle.setAttachmentCleanupHook(cleanupHook);
    const runtime = {
      dataDir: base, audit, subject: { userId: 'user-1' }, agentData, agentDataSessions: sessions,
      chatSessions: new Map(), executor: { register: vi.fn() }, platform, radarLifecycle: lifecycle,
    } as unknown as Runtime;
    const hub = new ExternalServiceHub({
      dataDir: base, audit, safeStorage: storage, fetchImpl: vi.fn(async () => json({ code: 404 }, 404)) as unknown as typeof fetch,
    });
    registerTenderRadarExternalService(hub, runtime);
    lifecycle.ensureSyncState('user-A');
    lifecycle.upsertTenderFromList('user-A', { id: 'T-1', revision: 3, title: '缓存', archiveState: 'active' });
    lifecycle.upsertAttachmentIndex('user-A', {
      tenderId: 'T-1', attachmentId: 'a1', attachmentsVersion: 0, path: 'p', name: 'n', contentType: 'c',
      sizeBytes: 1, downloadedAt: 1, lastAccessAt: 1, superseded: 0, archivedOwner: 0,
    });
    lifecycle.commitSyncToken('user-A', 'tok-before', { full: true });
    const generationBefore = lifecycle.getSyncState('user-A')?.generation;
    const coordinator = new RadarSyncCoordinator({
      lifecycle, capabilities: new RadarCapabilityProbe({}), resolveAccount: () => resolution,
      request: async () => ({ ok: false, error: { code: 'FORBIDDEN' } }),
    });
    await coordinator.handleReadForbidden('user-A', 'ACCESS_DISABLED');
    expect(lifecycle.getSyncState('user-A')).toMatchObject({ syncToken: null, rebuilding: 0, lastErrorCode: 'ACCESS_DISABLED', generation: generationBefore });
    expect(events).toEqual(expect.arrayContaining([expect.objectContaining({ reason: 'forbidden', code: 'ACCESS_DISABLED' })]));
    const forbiddenEventsBefore = events.filter((event) => event.reason === 'forbidden').length;

    const forbidden = await hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.forbidden', { code: 'FORBIDDEN' });
    expect(forbidden).toMatchObject({ ok: true, data: { forbidden: true, cleared: true, skipped: true } });
    // Original code preserved, generation not advanced, cleanup hook not called a second time.
    expect(lifecycle.getSyncState('user-A')).toMatchObject({ syncToken: null, rebuilding: 0, lastErrorCode: 'ACCESS_DISABLED', generation: generationBefore });
    expect(events.filter((event) => event.reason === 'forbidden')).toHaveLength(forbiddenEventsBefore);
    expect(cleanupHook).not.toHaveBeenCalled();
    // Read 403 never clears the login ticket or invokes the 401 auth-failure path.
    expect(loginTicket.value).toBe('fixture-login-ticket');
    expect(handleAuthFailure).not.toHaveBeenCalled();
    lifecycle.close();
  });

  it('ensureMetadataCleared overwrites SYNC_TOKEN_INVALID rebuild state with read-403 forbidden code and emits read-forbidden', () => {
    const base = tempDir('radar-p1-2-rebuild-403-');
    const service = new RadarLifecycleService({ dataDir: base, now: () => 1000 });
    const events: Array<Record<string, unknown>> = [];
    service.onCacheChanged((event) => events.push(event as unknown as Record<string, unknown>));
    // Simulate SYNC_TOKEN_INVALID first-full rebuild: rebuilding=1, token null, metadata rows 0,
    // lastErrorCode carries the non-forbidden rebuild error.
    service.clearAccountMetadataCache('user-A');
    service.recordSyncError('user-A', 'SYNC_TOKEN_INVALID');
    expect(service.getSyncState('user-A')).toMatchObject({ rebuilding: 1, syncToken: null, lastErrorCode: 'SYNC_TOKEN_INVALID' });
    service.ensureMetadataCleared('user-A', 'FORBIDDEN');
    expect(service.getSyncState('user-A')).toMatchObject({ syncToken: null, rebuilding: 1, lastErrorCode: 'FORBIDDEN' });
    expect(events).toEqual(expect.arrayContaining([expect.objectContaining({ reason: 'read-forbidden', code: 'FORBIDDEN' })]));
    // Idempotent repeat with another code preserves FORBIDDEN and skips duplicate broadcast.
    const generation = service.getSyncState('user-A')?.generation;
    const forbiddenEvents = events.filter((event) => event.reason === 'read-forbidden').length;
    service.ensureMetadataCleared('user-A', 'ACCESS_DISABLED');
    expect(service.getSyncState('user-A')).toMatchObject({ lastErrorCode: 'FORBIDDEN', generation });
    expect(events.filter((event) => event.reason === 'read-forbidden')).toHaveLength(forbiddenEvents);
    service.close();
  });

  it('local actions expose removed.list/record/ack and forbidden cleanup with original error code preservation', async () => {
    const base = tempDir('radar-p1-2-actions-');
    const audit = { append: vi.fn(async (event: Record<string, unknown>) => ({ ...event, id: 'audit', ts: 1 })) } as unknown as AuditStore;
    const storage = safeStorage();
    const agentData = new AgentDataService({ dataDir: base, audit, storage });
    const sessions = new AgentDataSessionRegistry();
    sessions.register('session-1', 'user-1');
    const resolution: RadarAccountResolution = { state: 'confirmed', accountKey: 'user-A' };
    const platform = { resolveAccount: () => resolution, knowledgeConnection: () => null };
    const lifecycle = new RadarLifecycleService({ dataDir: base, resolveAccount: () => resolution });
    const events: Array<Record<string, unknown>> = [];
    lifecycle.onCacheChanged((event) => events.push(event as unknown as Record<string, unknown>));
    const runtime = {
      dataDir: base, audit, subject: { userId: 'user-1' }, agentData, agentDataSessions: sessions,
      chatSessions: new Map(), executor: { register: vi.fn() }, platform, radarLifecycle: lifecycle,
    } as unknown as Runtime;
    const hub = new ExternalServiceHub({
      dataDir: base, audit, safeStorage: storage, fetchImpl: vi.fn(async () => json({ code: 404 }, 404)) as unknown as typeof fetch,
    });
    registerTenderRadarExternalService(hub, runtime);

    lifecycle.upsertTenderFromList('user-A', { id: 'T-1', revision: 7, title: '缓存商机', archiveState: 'active' });
    expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.removed.record', { id: 'T-unknown', reason: 'deleted' }))
      .toMatchObject({ ok: true, data: { recorded: false, reason: null } });
    expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.removed.record', { id: 'T-1', reason: 'deleted' }))
      .toMatchObject({ ok: true, data: { recorded: true, reason: 'deleted' } });
    // Tombstone revision must advance beyond cached r7 so stale same-revision items cannot revive it.
    expect(lifecycle.listRemoved('user-A')[0]).toMatchObject({ revision: 8 });

    const listed = await hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.removed.list', {});
    expect(listed).toMatchObject({ ok: true, data: { items: [{ id: 'T-1', reason: 'deleted', lastTitle: '缓存商机', acknowledged: 0 }] } });
    expect(JSON.stringify(listed)).not.toContain('user-A');
    expect(JSON.stringify(listed)).not.toContain('accountKey');
    expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.removed.ack', {}))
      .toMatchObject({ ok: true, data: { acknowledged: 1 } });

    // Read 403 cleanup: metadata/token/attachment index cleared for the account; other account untouched.
    lifecycle.upsertTenderFromList('user-A', { id: 'T-9', revision: 8, title: 'A', archiveState: 'active' });
    lifecycle.upsertAttachmentIndex('user-A', {
      tenderId: 'T-9', attachmentId: 'a1', attachmentsVersion: 0, path: 'p', name: 'n', contentType: 'c',
      sizeBytes: 1, downloadedAt: 1, lastAccessAt: 1, superseded: 0, archivedOwner: 0,
    });
    lifecycle.upsertTenderFromList('user-B', { id: 'T-B', revision: 1, title: 'B', archiveState: 'active' });
    // First the hub path records ACCESS_DISABLED (original code) and emits forbidden.
    await handleRadarReadForbidden(runtime, { serviceId: 'tender-radar', code: 'ACCESS_DISABLED' });
    expect(lifecycle.getSyncState('user-A')).toMatchObject({ syncToken: null, rebuilding: 1, lastErrorCode: 'ACCESS_DISABLED' });
    expect(events).toEqual(expect.arrayContaining([expect.objectContaining({ reason: 'forbidden', code: 'ACCESS_DISABLED' })]));
    expect(lifecycle.listTenders('user-A')).toEqual([]);
    expect(lifecycle.listAttachmentIndex('user-A')).toEqual([]);
    // Follow-up renderer local action must not overwrite ACCESS_DISABLED with FORBIDDEN.
    const forbidden = await hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.forbidden', { code: 'FORBIDDEN' });
    expect(forbidden).toMatchObject({ ok: true, data: { forbidden: true, cleared: true } });
    expect(lifecycle.getSyncState('user-A')?.lastErrorCode).toBe('ACCESS_DISABLED');
    expect(lifecycle.listTenders('user-B')).toMatchObject([{ id: 'T-B' }]);
    // Login state is not touched by read-403 cleanup.
    expect(resolution).toEqual({ state: 'confirmed', accountKey: 'user-A' });
    lifecycle.close();
  });
});

describe('P1-2 M2 uncached search detail 404 fallback revision/title tombstones', () => {
  it('uncached row with fallbackRevision writes deleted tombstone rev+1/lastTitle, cleans attachments, blocks stale upsert; no revision writes none', async () => {
    const base = tempDir('radar-p1-2-m2-');
    const service = new RadarLifecycleService({ dataDir: base, now: () => 1000 });
    try {
      const cleanupHook = vi.fn(async (accountKey: string, tenderId?: string) => {
        if (tenderId) service.deleteTenderAttachmentIndex(accountKey, tenderId);
        return { ok: true, failedCount: 0 };
      });
      service.setAttachmentCleanupHook(cleanupHook);
      service.upsertAttachmentIndex('user-A', {
        tenderId: 'T-SEARCH', attachmentId: 'a1', attachmentsVersion: 0, path: 'p', name: 'n', contentType: 'c',
        sizeBytes: 1, downloadedAt: 1, lastAccessAt: 1, superseded: 0, archivedOwner: 0,
      });
      const recorded = await service.recordRemovedFromDetail('user-A', 'T-SEARCH', 'unknown', { fallbackRevision: 12, fallbackTitle: '搜索未缓存' });
      expect(recorded).toMatchObject({ recorded: true, reason: 'deleted', existing: false });
      expect(service.getTender('user-A', 'T-SEARCH')).toBeUndefined();
      expect(service.getRemoved('user-A', 'T-SEARCH')).toMatchObject({ reason: 'deleted', revision: 13, lastTitle: '搜索未缓存' });
      expect(service.listAttachmentIndex('user-A', 'T-SEARCH')).toEqual([]);
      expect(cleanupHook).toHaveBeenCalledWith('user-A', 'T-SEARCH', 'deleted');
      // Stale rev12 list/delta upsert cannot revive the removed row or lower the tombstone.
      service.upsertTenderFromList('user-A', { id: 'T-SEARCH', revision: 12, title: 'stale-revive', archiveState: 'active' });
      expect(service.getTender('user-A', 'T-SEARCH')).toBeUndefined();
      expect(service.getRemoved('user-A', 'T-SEARCH')).toMatchObject({ reason: 'deleted', revision: 13, lastTitle: '搜索未缓存' });
      expect(service.listRemoved('user-A')).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'T-SEARCH', reason: 'deleted', revision: 13, lastTitle: '搜索未缓存' }),
      ]));

      // No row/existing/fallbackRevision: never fabricate a tombstone/revision; orphan cleanup still runs for deleted.
      const noRev = await service.recordRemovedFromDetail('user-A', 'T-NOREV', 'deleted');
      expect(noRev).toMatchObject({ recorded: false, reason: null });
      expect(service.getRemoved('user-A', 'T-NOREV')).toBeUndefined();
      expect(service.listRemoved('user-A').some((row) => row.id === 'T-NOREV')).toBe(false);

      // refreshTenderDetailWithEtag supports fallbackRevision/title and preserves an existing tombstone reason.
      const request404 = async () => ({ status: 404, data: { error: { code: 'NOT_FOUND', message: 'gone' } }, headers: {} });
      const refreshed = await service.refreshTenderDetailWithEtag('user-A', 'T-REFRESH', request404, { fallbackRevision: 12, fallbackTitle: '刷新搜索行' });
      expect(refreshed).toMatchObject({ ok: false, status: 404, code: 'NOT_FOUND' });
      expect(service.getRemoved('user-A', 'T-REFRESH')).toMatchObject({ reason: 'deleted', revision: 13, lastTitle: '刷新搜索行' });
      service.upsertTenderFromList('user-A', { id: 'T-REFRESH', revision: 12, title: 'stale-refresh', archiveState: 'active' });
      expect(service.getTender('user-A', 'T-REFRESH')).toBeUndefined();

      service.upsertTenderFromList('user-A', { id: 'T-EX-REFRESH', revision: 7, title: '已排除刷新行', archiveState: 'active' });
      expect(service.writeRemoved('user-A', { id: 'T-EX-REFRESH', reason: 'excluded', revision: 7 })).toBe(true);
      await service.refreshTenderDetailWithEtag('user-A', 'T-EX-REFRESH', request404, { fallbackRevision: 7, fallbackTitle: '已排除刷新行' });
      expect(service.getRemoved('user-A', 'T-EX-REFRESH')?.reason).toBe('excluded');
      expect(service.getTender('user-A', 'T-EX-REFRESH')).toBeUndefined();
    } finally {
      service.close();
    }
  });

  it('local action removed.record forwards revision/title to create tombstone for uncached row', async () => {
    const base = tempDir('radar-p1-2-m2-action-');
    const audit = { append: vi.fn(async (event: Record<string, unknown>) => ({ ...event, id: 'audit', ts: 1 })) } as unknown as AuditStore;
    const storage = safeStorage();
    const agentData = new AgentDataService({ dataDir: base, audit, storage });
    const sessions = new AgentDataSessionRegistry();
    sessions.register('session-1', 'user-1');
    const resolution: RadarAccountResolution = { state: 'confirmed', accountKey: 'user-A' };
    const platform = { resolveAccount: () => resolution, knowledgeConnection: () => null };
    const lifecycle = new RadarLifecycleService({ dataDir: base, resolveAccount: () => resolution });
    try {
      const runtime = {
        dataDir: base, audit, subject: { userId: 'user-1' }, agentData, agentDataSessions: sessions,
        chatSessions: new Map(), executor: { register: vi.fn() }, platform, radarLifecycle: lifecycle,
      } as unknown as Runtime;
      const hub = new ExternalServiceHub({
        dataDir: base, audit, safeStorage: storage, fetchImpl: vi.fn(async () => json({ code: 404 }, 404)) as unknown as typeof fetch,
      });
      registerTenderRadarExternalService(hub, runtime);
      expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.removed.record', {
        id: 'T-SEARCH', reason: 'unknown', revision: 12, title: '搜索未缓存',
      })).toMatchObject({ ok: true, data: { recorded: true, reason: 'deleted', existing: false } });
      expect(lifecycle.getRemoved('user-A', 'T-SEARCH')).toMatchObject({ reason: 'deleted', revision: 13, lastTitle: '搜索未缓存' });
      expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.removed.record', {
        id: 'T-NOREV', reason: 'unknown',
      })).toMatchObject({ ok: true, data: { recorded: false, reason: null } });
      expect(lifecycle.getRemoved('user-A', 'T-NOREV')).toBeUndefined();
    } finally {
      lifecycle.close();
    }
  });
});

describe('P1-2 M3 lifecycle=false + delta=true capability window gating', () => {
  it('coordinator omits archiveState/includeReject, syncs active rows normally, defensively filters archived rows and archived/unarchived removed', async () => {
    const base = tempDir('radar-p1-2-m3-coord-');
    const resolution: RadarAccountResolution = { state: 'confirmed', accountKey: 'user-A' };
    const lifecycle = new RadarLifecycleService({ dataDir: base, resolveAccount: () => resolution, now: () => 1000 });
    try {
      const queries: Array<Record<string, unknown>> = [];
      const capabilities = {
        snapshot: () => ({ state: 'ready', legacy: false, confirmed: true, enabled: { lifecycle: false, delta: true, annotations: false, writeIdempotency: true } }),
      } as unknown as RadarCapabilityProbe;
      const coordinator = new RadarSyncCoordinator({
        lifecycle, capabilities, resolveAccount: () => resolution,
        request: async (request) => {
          queries.push({ ...(request.query ?? {}) });
          return {
            ok: true, status: 200,
            data: {
              items: [
                { id: 'T-active', revision: 1, title: '活跃', archiveState: 'active', updatedAt: '2026-12-24T10:00:00+08:00', version: 1, contentVersion: 1, attachmentsVersion: 1, archivedAt: null, archiveReason: null },
                { id: 'T-arch', revision: 1, title: '归档', archiveState: 'archived', archivedAt: '2026-12-20T00:00:00+08:00', updatedAt: '2026-12-24T10:00:00+08:00', version: 1, contentVersion: 1, attachmentsVersion: 1, archiveReason: 'manual' },
              ],
              removed: [
                { id: 'T-active', reason: 'unarchived', revision: 1 },
                { id: 'T-arch', reason: 'archived', revision: 1 },
              ],
              nextCursor: null, hasMore: false, syncToken: 'tok-m3',
            },
          };
        },
        now: () => 1000,
      });
      try {
        const result = await coordinator.sync('manual');
        expect(result).toMatchObject({ ok: true, status: 'synced' });
        expect(queries).toHaveLength(1);
        expect(queries[0]).not.toHaveProperty('archiveState');
        expect(queries[0]).not.toHaveProperty('includeReject');
        expect(queries[0]).toMatchObject({ limit: 100 });
        expect(lifecycle.listTenders('user-A').map((row) => row.id)).toEqual(['T-active']);
        expect(lifecycle.listTenders('user-A', { archiveState: 'archived' })).toEqual([]);
        expect(lifecycle.listRemoved('user-A')).toEqual([]);
      } finally {
        coordinator.dispose();
      }
    } finally {
      lifecycle.close();
    }
  });

  it('legacy service sync and local-action fallback omit archiveState/includeReject when ready lifecycle=false delta=true and filter archived', async () => {
    const base = tempDir('radar-p1-2-m3-service-');
    const resolution: RadarAccountResolution = { state: 'confirmed', accountKey: 'user-A' };
    const lifecycle = new RadarLifecycleService({ dataDir: base, resolveAccount: () => resolution, now: () => 1000 });
    try {
      const queries: Array<Record<string, string | number>> = [];
      lifecycle.setSyncRequester(async (request) => {
        queries.push({ ...(request.query ?? {}) });
        return {
          status: 200,
          data: {
            items: [
              { id: 'T-active-2', revision: 1, title: '活跃2', archiveState: 'active', updatedAt: '2026-12-24T10:00:00+08:00', version: 1, contentVersion: 1, attachmentsVersion: 1, archivedAt: null, archiveReason: null },
              { id: 'T-arch-2', revision: 1, title: '归档2', archiveState: 'archived', archivedAt: '2026-12-20T00:00:00+08:00', updatedAt: '2026-12-24T10:00:00+08:00', version: 1, contentVersion: 1, attachmentsVersion: 1, archiveReason: 'manual' },
            ],
            removed: [{ id: 'T-active-2', reason: 'archived', revision: 1 }],
            nextCursor: null, hasMore: false, syncToken: 'tok-m3-service',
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
      expect(lifecycle.listTenders('user-A', { archiveState: 'archived' })).toEqual([]);
      expect(lifecycle.listRemoved('user-A').some((row) => row.id === 'T-active-2')).toBe(false);

      // Local-action fallback without coordinator must gate the same way.
      const audit = { append: vi.fn(async (event: Record<string, unknown>) => ({ ...event, id: 'audit', ts: 1 })) } as unknown as AuditStore;
      const storage = safeStorage();
      const agentData = new AgentDataService({ dataDir: base, audit, storage });
      const sessions = new AgentDataSessionRegistry();
      sessions.register('session-1', 'user-1');
      const platform = { resolveAccount: () => resolution, knowledgeConnection: () => null };
      const runtime = {
        dataDir: base, audit, subject: { userId: 'user-1' }, agentData, agentDataSessions: sessions,
        chatSessions: new Map(), executor: { register: vi.fn() }, platform, radarLifecycle: lifecycle,
        radarCapabilities: {
          snapshot: () => ({ state: 'ready', legacy: false, confirmed: true, enabled: { lifecycle: false, delta: true, annotations: false, writeIdempotency: true } }),
        },
      } as unknown as Runtime;
      const hub = new ExternalServiceHub({
        dataDir: base, audit, safeStorage: storage, fetchImpl: vi.fn(async () => json({ code: 404 }, 404)) as unknown as typeof fetch,
      });
      registerTenderRadarExternalService(hub, runtime);
      // Reset state so the fallback starts a fresh full delta.
      lifecycle.clearAccountMetadataCache('user-A');
      const before = queries.length;
      const action = await hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.sync', {});
      expect(action).toMatchObject({ ok: true, data: { ok: true, status: 'synced' } });
      expect(queries.length).toBe(before + 1);
      expect(queries.at(-1)).not.toHaveProperty('archiveState');
      expect(queries.at(-1)).not.toHaveProperty('includeReject');
      expect(lifecycle.listTenders('user-A').map((row) => row.id)).toEqual(['T-active-2']);
    } finally {
      lifecycle.close();
    }
  });
});
