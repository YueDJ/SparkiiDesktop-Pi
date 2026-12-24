// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuditStore } from '@sparkii/approval';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentDataService, AgentDataSessionRegistry } from '../electron/main/agent-data-service.js';
import { ExternalServiceHub } from '../electron/main/external-service.js';
import { registerTenderRadarExternalService } from '../electron/main/external-service-registration.js';
import { RadarLifecycleService } from '../electron/main/radar-lifecycle-service.js';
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

describe('P1-2 removed tombstones / detail 404 and read-forbidden local actions', () => {
  it('records detail-404 tombstones only for cached ids, clears annotation/attachment index, lists and acknowledges them', () => {
    const base = tempDir('radar-p1-2-removed-');
    const service = new RadarLifecycleService({ dataDir: base, now: () => 1000 });
    const events: Array<Record<string, unknown>> = [];
    service.onCacheChanged((event) => events.push(event as unknown as Record<string, unknown>));

    // Unknown id is idempotently ignored (no tombstone, no count).
    expect(service.recordRemovedFromDetail('user-A', 'T-unknown', 'deleted')).toBe(false);
    expect(service.listRemoved('user-A')).toEqual([]);
    expect(events).toEqual([]);

    service.upsertTenderFromList('user-A', { id: 'T-1', revision: 5, title: '待删除商机', archiveState: 'active' });
    service.upsertAnnotation('user-A', { id: 'N1', tenderId: 'T-1', body: '批注', authorId: 'u', authorName: 'u', createdAt: 't', updatedAt: 't' });
    service.upsertAttachmentIndex('user-A', {
      tenderId: 'T-1', attachmentId: 'a1', attachmentsVersion: 0, path: 'p', name: 'n', contentType: 'c',
      sizeBytes: 1, downloadedAt: 1, lastAccessAt: 1, superseded: 0, archivedOwner: 0,
    });
    expect(service.recordRemovedFromDetail('user-A', 'T-1', 'deleted')).toBe(true);
    expect(service.listRemoved('user-A')).toMatchObject([{ id: 'T-1', reason: 'deleted', revision: 5, lastTitle: '待删除商机', acknowledged: 0 }]);
    expect(service.getTender('user-A', 'T-1')).toBeUndefined();
    expect(service.listAnnotations('user-A', 'T-1')).toEqual([]);
    expect(service.listAttachmentIndex('user-A', 'T-1')).toEqual([]);
    expect(events).toEqual(expect.arrayContaining([expect.objectContaining({ reason: 'tender-removed', tenderId: 'T-1' })]));

    expect(service.acknowledgeRemoved('user-A')).toBe(1);
    expect(service.listRemoved('user-A')[0]).toMatchObject({ acknowledged: 1 });
    // Already removed/cached row gone: repeating 404 is idempotently ignored (no duplicate count).
    expect(service.recordRemovedFromDetail('user-A', 'T-1', 'deleted')).toBe(false);
    expect(service.listRemoved('user-A')).toHaveLength(1);

    // #13 evidence: ETag 304 gate only for complete detail at the same revision.
    service.upsertTenderFromList('user-B', { id: 'T-2', revision: 4, title: 'B', archiveState: 'active' });
    expect(service.canUseDetail304('user-B', 'T-2')).toBe(false);
    service.upsertTenderFromDetail('user-B', { id: 'T-2', revision: 4, title: 'B', archiveState: 'active', attachments: [] });
    expect(service.canUseDetail304('user-B', 'T-2')).toBe(true);
    service.upsertTenderFromWrite('user-B', { id: 'T-2', revision: 4, title: 'B', archiveState: 'active' });
    expect(service.canUseDetail304('user-B', 'T-2')).toBe(false);
    service.close();
  });

  it('local actions expose removed.list/record/ack and forbidden cache cleanup without leaking accountKey', async () => {
    const base = tempDir('radar-p1-2-actions-');
    const audit = { append: vi.fn(async (event: Record<string, unknown>) => ({ ...event, id: 'audit', ts: 1 })) } as unknown as AuditStore;
    const storage = safeStorage();
    const agentData = new AgentDataService({ dataDir: base, audit, storage });
    const sessions = new AgentDataSessionRegistry();
    sessions.register('session-1', 'user-1');
    const resolution: RadarAccountResolution = { state: 'confirmed', accountKey: 'user-A' };
    const platform = { resolveAccount: () => resolution, knowledgeConnection: () => null };
    const lifecycle = new RadarLifecycleService({ dataDir: base, resolveAccount: () => resolution });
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
      .toMatchObject({ ok: true, data: { recorded: false } });
    expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.removed.record', { id: 'T-1', reason: 'deleted' }))
      .toMatchObject({ ok: true, data: { recorded: true } });

    const listed = await hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.removed.list', {});
    expect(listed).toMatchObject({ ok: true, data: { items: [{ id: 'T-1', reason: 'deleted', lastTitle: '缓存商机', acknowledged: 0 }] } });
    expect(JSON.stringify(listed)).not.toContain('user-A');
    expect(JSON.stringify(listed)).not.toContain('accountKey');
    expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.removed.ack', {}))
      .toMatchObject({ ok: true, data: { acknowledged: 1 } });
    const acked = await hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.removed.list', {});
    expect((acked as { data: { items: Array<{ acknowledged: number }> } }).data.items[0]?.acknowledged).toBe(1);

    // Read 403 cleanup: metadata/token/attachment index cleared for the account; other account untouched.
    lifecycle.upsertTenderFromList('user-A', { id: 'T-9', revision: 8, title: 'A', archiveState: 'active' });
    lifecycle.ensureSyncState('user-A');
    lifecycle.commitSyncToken('user-A', 'token-A', { full: true });
    lifecycle.upsertAnnotation('user-A', { id: 'N1', tenderId: 'T-9', body: 'a', authorId: 'u', authorName: 'u', createdAt: 't', updatedAt: 't' });
    lifecycle.upsertAttachmentIndex('user-A', {
      tenderId: 'T-9', attachmentId: 'a1', attachmentsVersion: 0, path: 'p', name: 'n', contentType: 'c',
      sizeBytes: 1, downloadedAt: 1, lastAccessAt: 1, superseded: 0, archivedOwner: 0,
    });
    lifecycle.upsertTenderFromList('user-B', { id: 'T-B', revision: 1, title: 'B', archiveState: 'active' });
    const forbidden = await hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.forbidden', {});
    expect(forbidden).toMatchObject({ ok: true, data: { forbidden: true, cleared: true } });
    expect(lifecycle.listTenders('user-A')).toEqual([]);
    expect(lifecycle.listAnnotations('user-A')).toEqual([]);
    expect(lifecycle.listRemoved('user-A')).toEqual([]);
    expect(lifecycle.listAttachmentIndex('user-A')).toEqual([]);
    expect(lifecycle.getSyncState('user-A')).toMatchObject({ syncToken: null, rebuilding: 1 });
    expect(lifecycle.listTenders('user-B')).toMatchObject([{ id: 'T-B' }]);
    // Login state is not touched by the read-403 local action.
    expect(resolution).toEqual({ state: 'confirmed', accountKey: 'user-A' });
    lifecycle.close();
  });
});
