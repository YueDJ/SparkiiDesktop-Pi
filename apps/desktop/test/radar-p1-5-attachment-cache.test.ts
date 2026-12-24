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
import { TenderRadarViewSnapshots } from '../electron/main/tender-radar-view-snapshot.js';
import { handleRadarAccountChange } from '../electron/main/tender-radar-account-change.js';
import {
  ATTACHMENT_ARCHIVE_MAX_BYTES, ATTACHMENT_CACHE_MAX_BYTES, ATTACHMENT_CACHE_MAX_FILES,
  ATTACHMENT_MAX_STORE_BYTES, ATTACHMENT_OLD_VERSION_KEEP, ATTACHMENT_TOTAL_MAX_BYTES,
  accountAttachmentPath, legacyAttachmentPath, TenderRadarAttachmentCache,
  type AttachmentCleanupLog,
} from '../electron/main/tender-radar-attachment-cache.js';
import { readLocalAttachmentCopyBytes, readTeamAttachmentBytes } from '../agents/tender-radar/surface/attachment-cache.js';
import type { Tender } from '@sparkii/connectors';
import type { RadarAccountResolution } from '../electron/main/tender-radar-account.js';
import type { Runtime } from '../electron/main/runtime.js';

const bases: string[] = [];
const lifecycles: RadarLifecycleService[] = [];
const OWNER = 'session:session-1';
const PRINCIPAL = { principalId: 'user-1', sessionId: 'session-1' };

function tempDir(prefix: string): string {
  const base = mkdtempSync(join(tmpdir(), prefix));
  bases.push(base);
  return base;
}
function rawJson(body: unknown, status = 200): Response {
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
function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}
function decode(content: string): number[] {
  return [...Buffer.from(content, 'base64')];
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const lifecycle of lifecycles.splice(0)) { try { lifecycle.close(); } catch { /* already closed */ } }
  for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true });
});

function cacheFixture(base: string, initial: RadarAccountResolution = { state: 'confirmed', accountKey: 'user-A' }, quota: Record<string, number> = {}) {
  const { agentData } = agentDataFixture(base);
  let resolution = initial;
  let clock = 1000;
  const logs: AttachmentCleanupLog[] = [];
  const cleanupErrors: Array<{ reason: string; code: string; count: number }> = [];
  const lifecycle = new RadarLifecycleService({
    dataDir: base, resolveAccount: () => resolution, now: () => clock,
    onAttachmentCleanupError: (event) => cleanupErrors.push(event),
  });
  lifecycles.push(lifecycle);
  const cache = new TenderRadarAttachmentCache({
    agentData, lifecycle, resolveAccount: () => resolution, now: () => clock,
    onLog: (log) => logs.push(log),
    ...quota,
  });
  return {
    agentData, lifecycle, cache, logs, cleanupErrors,
    setAccount(next: RadarAccountResolution) { resolution = next; },
    tick(value = 100) { clock += value; return clock; },
  };
}

describe('P1-5 attachment constants and index-driven read/write flow', () => {
  it('uses the exact deterministic quota constants and 2MB store limit', () => {
    expect(ATTACHMENT_CACHE_MAX_BYTES).toBe(512 * 1024 * 1024);
    expect(ATTACHMENT_ARCHIVE_MAX_BYTES).toBe(256 * 1024 * 1024);
    expect(ATTACHMENT_TOTAL_MAX_BYTES).toBe(768 * 1024 * 1024);
    expect(ATTACHMENT_CACHE_MAX_FILES).toBe(2000);
    expect(ATTACHMENT_OLD_VERSION_KEEP).toBe(1);
    expect(ATTACHMENT_MAX_STORE_BYTES).toBe(2 * 1024 * 1024);
  });

  it('acceptance ①/②/⑨: attachmentsVersion 0 uses v0, missing falls back to v<version>, bump misses and never reuses old bytes', async () => {
    const base = tempDir('radar-p1-5-version-');
    const fixture = cacheFixture(base);
    const v0Tender = { id: 'T-1', version: 3, attachmentsVersion: 0, archiveState: 'active' };
    const bytes0 = new Uint8Array([1, 2, 3]);
    const written0 = await fixture.cache.writeAttachment(PRINCIPAL, v0Tender, 'a1', 'a.pdf', bytes0);
    expect(written0).toMatchObject({ ok: true, indexVersion: 0, path: accountAttachmentPath('user-A', 'T-1', 'v0', 'a1', 'a.pdf') });
    expect(written0).toMatchObject({ ok: true, path: 'radar-cache/accounts/user-A/attachments/T-1/v0/a1.pdf' });
    expect(await fixture.cache.readAttachment(PRINCIPAL, v0Tender, 'a1', 'a.pdf')).toMatchObject({ ok: true, hit: true, indexVersion: 0 });

    // Version bump (e.g. parse completed): new key miss, old bytes are NOT reused.
    fixture.tick();
    const v1Tender = { ...v0Tender, attachmentsVersion: 1 };
    const miss = await fixture.cache.readAttachment(PRINCIPAL, v1Tender, 'a1', 'a.pdf');
    expect(miss).toMatchObject({ ok: true, hit: false, indexVersion: 1, path: 'radar-cache/accounts/user-A/attachments/T-1/v1/a1.pdf' });
    const bytes1 = new Uint8Array([9, 9]);
    expect(await fixture.cache.writeAttachment(PRINCIPAL, v1Tender, 'a1', 'a.pdf', bytes1)).toMatchObject({ ok: true, indexVersion: 1 });
    const read1 = await fixture.cache.readAttachment(PRINCIPAL, v1Tender, 'a1', 'a.pdf');
    expect(read1).toMatchObject({ ok: true, hit: true, indexVersion: 1 });
    expect(Array.from((read1 as { bytes: Uint8Array }).bytes)).toEqual([9, 9]);
    // The old version row is retained as a historical copy (KEEP=1) but is not the current hit key.
    expect(fixture.lifecycle.listAttachmentIndex('user-A').map((row) => [row.attachmentsVersion, row.path])).toEqual([
      [0, 'radar-cache/accounts/user-A/attachments/T-1/v0/a1.pdf'],
      [1, 'radar-cache/accounts/user-A/attachments/T-1/v1/a1.pdf'],
    ]);

    // Third version: old versions beyond KEEP are cleaned by quota (oldest first).
    fixture.tick();
    const v2Tender = { ...v0Tender, attachmentsVersion: 2 };
    expect(await fixture.cache.writeAttachment(PRINCIPAL, v2Tender, 'a1', 'a.pdf', new Uint8Array([7]))).toMatchObject({ ok: true });
    expect(fixture.lifecycle.listAttachmentIndex('user-A').map((row) => row.attachmentsVersion).sort()).toEqual([1, 2]);
    expect(await fixture.agentData.read('tender-radar', 'radar-cache/accounts/user-A/attachments/T-1/v0/a1.pdf', PRINCIPAL))
      .toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(await fixture.agentData.read('tender-radar', 'radar-cache/accounts/user-A/attachments/T-1/v1/a1.pdf', PRINCIPAL))
      .toMatchObject({ ok: true });

    // Missing attachmentsVersion falls back to v<version>; present 0 never falls back.
    const fallback = { id: 'T-V', version: 3, archiveState: 'active' };
    expect(await fixture.cache.writeAttachment(PRINCIPAL, fallback, 'a2', 'b.pdf', new Uint8Array([3, 3]))).toMatchObject({
      ok: true, indexVersion: -1, path: 'radar-cache/accounts/user-A/attachments/T-V/v3/a2.pdf',
    });
    expect(await fixture.cache.readAttachment(PRINCIPAL, { ...fallback, version: 4 }, 'a2', 'b.pdf'))
      .toMatchObject({ ok: true, hit: false, path: 'radar-cache/accounts/user-A/attachments/T-V/v4/a2.pdf' });
    // B3: overwriting the fallback -1 PK deletes the old v3 bytes instead of leaving an orphan.
    expect(await fixture.cache.writeAttachment(PRINCIPAL, { ...fallback, version: 4 }, 'a2', 'b.pdf', new Uint8Array([4, 4]))).toMatchObject({
      ok: true, path: 'radar-cache/accounts/user-A/attachments/T-V/v4/a2.pdf',
    });
    expect(await fixture.agentData.read('tender-radar', 'radar-cache/accounts/user-A/attachments/T-V/v3/a2.pdf', PRINCIPAL))
      .toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-V').map((row) => row.path))
      .toEqual(['radar-cache/accounts/user-A/attachments/T-V/v4/a2.pdf']);
    fixture.lifecycle.close();
  });

  it('lost cache file drops the stale index row and returns a miss for network refetch', async () => {
    const base = tempDir('radar-p1-5-missing-file-');
    const fixture = cacheFixture(base);
    const tender = { id: 'T-1', version: 1, attachmentsVersion: 0, archiveState: 'active' };
    expect(await fixture.cache.writeAttachment(PRINCIPAL, tender, 'a1', 'a.pdf', new Uint8Array([1, 2]))).toMatchObject({ ok: true });
    const row = fixture.lifecycle.getAttachmentIndex('user-A', 'T-1', 'a1', 0)!;
    await fixture.agentData.delete('tender-radar', row.path, PRINCIPAL);
    expect(await fixture.cache.readAttachment(PRINCIPAL, tender, 'a1', 'a.pdf')).toMatchObject({ ok: true, hit: false });
    expect(fixture.lifecycle.getAttachmentIndex('user-A', 'T-1', 'a1', 0)).toBeUndefined();
    fixture.lifecycle.close();
  });

  it('local actions expose index-driven read/store/copies/sync/cleanup without accountKey or paths', async () => {
    const base = tempDir('radar-p1-5-actions-');
    const { audit, storage, agentData } = agentDataFixture(base);
    let resolution: RadarAccountResolution = { state: 'confirmed', accountKey: 'user-A' };
    const lifecycle = new RadarLifecycleService({ dataDir: base, resolveAccount: () => resolution, now: () => 2000 });
    lifecycles.push(lifecycle);
    const cache = new TenderRadarAttachmentCache({ agentData, lifecycle, resolveAccount: () => resolution, now: () => 2000 });
    const sessions = new AgentDataSessionRegistry();
    sessions.register('session-1', 'user-1');
    const runtime = {
      dataDir: base, audit, subject: { userId: 'user-1' }, agentData, agentDataSessions: sessions,
      chatSessions: new Map(), executor: { register: vi.fn() },
      platform: { resolveAccount: () => resolution, knowledgeConnection: () => null },
      radarLifecycle: lifecycle, radarAttachments: cache, radarSnapshots: new TenderRadarViewSnapshots(),
    } as unknown as Runtime;
    const hub = new ExternalServiceHub({
      dataDir: base, audit, safeStorage: storage, fetchImpl: vi.fn(async () => rawJson({ code: 404 }, 404)) as unknown as typeof fetch,
    });
    registerTenderRadarExternalService(hub, runtime);
    const tender = { id: 'T-1', version: 3, attachmentsVersion: 0, archiveState: 'active' };
    const meta = {
      id: tender.id, version: tender.version, attachmentsVersion: tender.attachmentsVersion, archiveState: tender.archiveState,
    };
    const miss = await hub.invokeLocalAction(OWNER, 'tender-radar', 'attachment.read', { tender: meta, attachmentId: 'a1', name: 'a.pdf', contentType: 'application/pdf' });
    expect(miss).toMatchObject({ ok: true, data: { hit: false } });
    const bytes = new Uint8Array([4, 5, 6]);
    const stored = await hub.invokeLocalAction(OWNER, 'tender-radar', 'attachment.store', {
      tender: meta, attachmentId: 'a1', name: 'a.pdf', contentType: 'application/pdf', bytes: b64(bytes),
    });
    expect(stored).toMatchObject({ ok: true, data: { stored: true, cleanupFailed: false } });
    for (const response of [miss, stored]) {
      const text = JSON.stringify(response);
      expect(text).not.toContain('user-A');
      expect(text).not.toContain('accountKey');
      expect(text).not.toContain('radar-cache');
    }
    const hit = await hub.invokeLocalAction(OWNER, 'tender-radar', 'attachment.read', { tender: meta, attachmentId: 'a1', name: 'a.pdf', contentType: 'application/pdf' });
    expect(hit).toMatchObject({ ok: true, data: { hit: true } });
    expect(decode((hit as { data: { bytes: string } }).data.bytes)).toEqual([4, 5, 6]);

    // Long legacy names and missing/mistyped contentType must not break the old attachment path.
    const longName = `${'a'.repeat(300)}.pdf`;
    expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'attachment.read', {
      tender: meta, attachmentId: 'a2', name: longName, contentType: 123,
    })).toMatchObject({ ok: true, data: { hit: false } });
    expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'attachment.store', {
      tender: meta, attachmentId: 'a2', name: longName, bytes: b64(new Uint8Array([8, 8])),
    })).toMatchObject({ ok: true, data: { stored: true } });
    expect(lifecycle.getAttachmentIndex('user-A', 'T-1', 'a2', 0)).toMatchObject({ contentType: 'application/octet-stream' });

    const copies = await hub.invokeLocalAction(OWNER, 'tender-radar', 'attachment.copies', { tenderId: 'T-1' });
    expect(copies).toMatchObject({ ok: true });
    const copyRows = (copies as { data: { copies: Array<Record<string, unknown>> } }).data.copies;
    expect(copyRows).toHaveLength(2);
    expect(copyRows.find((row) => row.attachmentId === 'a1')).toMatchObject({ attachmentsVersion: 0, superseded: 0, archivedOwner: 0 });
    expect(JSON.stringify(copies)).not.toContain('radar-cache');
    expect(JSON.stringify(copies)).not.toContain('accountKey');

    // 2MB+ is never written to disk.
    const tooLarge = new Uint8Array(ATTACHMENT_MAX_STORE_BYTES + 1);
    expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'attachment.store', {
      tender: meta, attachmentId: 'big', name: 'big.pdf', contentType: 'application/pdf', bytes: b64(tooLarge),
    })).toMatchObject({ ok: true, data: { stored: false, tooLarge: true } });
    expect(lifecycle.getAttachmentIndex('user-A', 'T-1', 'big', 0)).toBeUndefined();

    // Supersede marking + local copy read.
    await hub.invokeLocalAction(OWNER, 'tender-radar', 'attachment.sync', {
      tender: { ...meta, archiveState: 'archived', attachments: [] },
    });
    const afterSync = await hub.invokeLocalAction(OWNER, 'tender-radar', 'attachment.copies', { tenderId: 'T-1' });
    for (const row of (afterSync as { data: { copies: Array<{ superseded: number; archivedOwner: number }> } }).data.copies) {
      expect(row).toMatchObject({ superseded: 1, archivedOwner: 1 });
    }
    const copyRead = await hub.invokeLocalAction(OWNER, 'tender-radar', 'attachment.read-copy', {
      tenderId: 'T-1', attachmentId: 'a1', attachmentsVersion: 0,
    });
    expect(copyRead).toMatchObject({ ok: true, data: { hit: true } });
    expect(decode((copyRead as { data: { bytes: string } }).data.bytes)).toEqual([4, 5, 6]);

    const cleanup = await hub.invokeLocalAction(OWNER, 'tender-radar', 'attachment.cleanup', {});
    expect(cleanup).toMatchObject({ ok: true });
    expect(JSON.stringify(cleanup)).not.toContain('radar-cache');

    // Unconfirmed identity fails closed for every new attachment action.
    resolution = { state: 'unconfirmed' };
    expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'attachment.read', { tender: meta, attachmentId: 'a1', name: 'a.pdf' }))
      .toMatchObject({ ok: false, error: { code: 'IDENTITY_UNCONFIRMED' } });
    expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'attachment.store', { tender: meta, attachmentId: 'a1', name: 'a.pdf', bytes: b64(bytes) }))
      .toMatchObject({ ok: false, error: { code: 'IDENTITY_UNCONFIRMED' } });
    lifecycle.close();
  });
});

describe('P1-5 supersede / archive copies', () => {
  it('acceptance ③: archived + cleared attachment keeps local copy readable without network; missing copy reports unavailable', async () => {
    const base = tempDir('radar-p1-5-archive-copy-');
    const fixture = cacheFixture(base);
    const tender = { id: 'T-ARC', version: 2, attachmentsVersion: 1, archiveState: 'archived' };
    const bytes = new Uint8Array([7, 8, 9]);
    expect(await fixture.cache.writeAttachment(PRINCIPAL, tender, 'a1', 'old.pdf', bytes)).toMatchObject({ ok: true });
    expect(await fixture.cache.writeAttachment(PRINCIPAL, tender, 'a2', 'keep.pdf', new Uint8Array([1]))).toMatchObject({ ok: true });
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-ARC').every((row) => row.archivedOwner === 1)).toBe(true);

    // Platform clears a1 (attachments[] only contains a2 at the same attachmentsVersion).
    const synced = await fixture.cache.syncTenderMetadata(PRINCIPAL, { ...tender, attachments: ['a2'] });
    expect(synced).toMatchObject({ ok: true, flags: { superseded: 1 } });
    expect(fixture.lifecycle.getAttachmentIndex('user-A', 'T-ARC', 'a1', 1)).toMatchObject({ superseded: 1, archivedOwner: 1 });
    expect(fixture.lifecycle.getAttachmentIndex('user-A', 'T-ARC', 'a2', 1)).toMatchObject({ superseded: 0, archivedOwner: 1 });

    // The archived local copy is still readable from the index (no network involved).
    const copy = await fixture.cache.readLocalCopy(PRINCIPAL, 'T-ARC', 'a1', 1);
    expect(copy).toMatchObject({ ok: true, hit: true, name: 'old.pdf', contentType: 'application/octet-stream' });
    expect(Array.from((copy as { bytes: Uint8Array }).bytes)).toEqual([7, 8, 9]);

    // If the file/row was evicted (or never downloaded), local copy is a miss => platform-unavailable UI state.
    const row = fixture.lifecycle.getAttachmentIndex('user-A', 'T-ARC', 'a1', 1)!;
    await fixture.agentData.delete('tender-radar', row.path, PRINCIPAL);
    expect(await fixture.cache.readLocalCopy(PRINCIPAL, 'T-ARC', 'a1', 1)).toMatchObject({ ok: true, hit: false });
    expect(fixture.lifecycle.getAttachmentIndex('user-A', 'T-ARC', 'a1', 1)).toBeUndefined();
    expect(await fixture.cache.readLocalCopy(PRINCIPAL, 'T-ARC', 'never-downloaded', 1)).toMatchObject({ ok: true, hit: false });
    // a2 (current, not superseded) is still cached and downloadable/readable.
    expect(await fixture.cache.readAttachment(PRINCIPAL, tender, 'a2', 'keep.pdf')).toMatchObject({ ok: true, hit: true });
    fixture.lifecycle.close();
  });

  it('acceptance ④: deleted/excluded removed clears the tender index + bytes and leaves other tenders intact', async () => {
    const base = tempDir('radar-p1-5-removed-');
    const fixture = cacheFixture(base);
    fixture.lifecycle.upsertTenderFromList('user-A', { id: 'T-1', revision: 1, title: '删除', archiveState: 'active' });
    fixture.lifecycle.upsertTenderFromList('user-A', { id: 'T-2', revision: 1, title: '排除', archiveState: 'active' });
    fixture.lifecycle.upsertTenderFromList('user-A', { id: 'T-3', revision: 1, title: '保留', archiveState: 'active' });
    for (const id of ['T-1', 'T-2', 'T-3']) {
      expect(await fixture.cache.writeAttachment(PRINCIPAL, { id, version: 1, attachmentsVersion: 0, archiveState: 'active' }, 'a1', 'a.pdf', new Uint8Array([1])))
        .toMatchObject({ ok: true });
    }
    const t1Path = fixture.lifecycle.getAttachmentIndex('user-A', 'T-1', 'a1', 0)!.path;
    const t2Path = fixture.lifecycle.getAttachmentIndex('user-A', 'T-2', 'a1', 0)!.path;
    fixture.lifecycle.setAttachmentCleanupHook(async (accountKey, tenderId) => {
      await fixture.cache.clearTenderAttachments(accountKey, tenderId, PRINCIPAL);
    });
    expect(fixture.lifecycle.writeRemoved('user-A', { id: 'T-1', reason: 'deleted', revision: 2 })).toBe(true);
    await fixture.lifecycle.whenAttachmentCleanupsSettled();
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-1')).toEqual([]);
    expect(await fixture.agentData.read('tender-radar', t1Path, PRINCIPAL)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-2')).toHaveLength(1);
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-3')).toHaveLength(1);

    expect(fixture.lifecycle.writeRemoved('user-A', { id: 'T-2', reason: 'excluded', revision: 2 })).toBe(true);
    await fixture.lifecycle.whenAttachmentCleanupsSettled();
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-2')).toEqual([]);
    expect(await fixture.agentData.read('tender-radar', t2Path, PRINCIPAL)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-3')).toHaveLength(1);
    fixture.lifecycle.close();
  });
});

describe('P1-5 deterministic quota cleanup', () => {
  async function seed(
    fixture: ReturnType<typeof cacheFixture>,
    opts: { tenderId: string; attachmentId: string; version: number; size: number; lastAccess: number; downloadedAt?: number; archived?: boolean; superseded?: boolean },
  ) {
    const segment = opts.version >= 0 ? `v${opts.version}` : 'v1';
    const path = accountAttachmentPath('user-A', opts.tenderId, segment, opts.attachmentId, `${opts.attachmentId}.pdf`);
    await fixture.agentData.write('tender-radar', path, b64(new Uint8Array(opts.size)), PRINCIPAL);
    fixture.lifecycle.upsertAttachmentIndex('user-A', {
      tenderId: opts.tenderId,
      attachmentId: opts.attachmentId,
      attachmentsVersion: opts.version,
      path,
      name: `${opts.attachmentId}.pdf`,
      contentType: 'application/pdf',
      sizeBytes: opts.size,
      downloadedAt: opts.downloadedAt ?? opts.lastAccess,
      lastAccessAt: opts.lastAccess,
      superseded: opts.superseded ? 1 : 0,
      archivedOwner: opts.archived ? 1 : 0,
    });
    return path;
  }

  it('rule 1: non-archived historical versions above KEEP are removed oldest/superseded first; archived is exempt', async () => {
    const base = tempDir('radar-p1-5-rule1-');
    const fixture = cacheFixture(base, { state: 'confirmed', accountKey: 'user-A' }, { oldVersionKeep: 1 });
    const v0 = await seed(fixture, { tenderId: 'T-1', attachmentId: 'a1', version: 0, size: 10, lastAccess: 10, downloadedAt: 1 });
    const v1 = await seed(fixture, { tenderId: 'T-1', attachmentId: 'a1', version: 1, size: 10, lastAccess: 20, downloadedAt: 2, superseded: true });
    const v2 = await seed(fixture, { tenderId: 'T-1', attachmentId: 'a1', version: 2, size: 10, lastAccess: 30, downloadedAt: 3 });
    const arcV0 = await seed(fixture, { tenderId: 'T-ARC', attachmentId: 'a1', version: 0, size: 10, lastAccess: 10, downloadedAt: 1, archived: true });
    const arcV1 = await seed(fixture, { tenderId: 'T-ARC', attachmentId: 'a1', version: 1, size: 10, lastAccess: 20, downloadedAt: 2, archived: true });
    const arcV2 = await seed(fixture, { tenderId: 'T-ARC', attachmentId: 'a1', version: 2, size: 10, lastAccess: 30, downloadedAt: 3, archived: true });
    const result = await fixture.cache.cleanupAccount('user-A', PRINCIPAL, 'test');
    expect(result.ok).toBe(true);
    // superseded=1 preferred over oldest downloadedAt; keep=1 leaves v0 + v2.
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-1').map((row) => row.attachmentsVersion).sort()).toEqual([0, 2]);
    expect(await fixture.agentData.read('tender-radar', v1, PRINCIPAL)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(await fixture.agentData.read('tender-radar', v0, PRINCIPAL)).toMatchObject({ ok: true });
    expect(await fixture.agentData.read('tender-radar', v2, PRINCIPAL)).toMatchObject({ ok: true });
    // Archived historical versions are not limited by KEEP (no quota exceeded here).
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-ARC').map((row) => row.attachmentsVersion).sort()).toEqual([0, 1, 2]);
    for (const path of [arcV0, arcV1, arcV2]) expect(await fixture.agentData.read('tender-radar', path, PRINCIPAL)).toMatchObject({ ok: true });
    // Log has counts/bytes only (no paths/accountKey in serialized log).
    expect(fixture.cache.getLastCleanup('user-A')).toMatchObject({ reason: 'test', removedCount: 1, removedBytes: 10, failedCount: 0 });
    expect(JSON.stringify(fixture.cache.getLastCleanup('user-A'))).not.toContain('radar-cache');
    fixture.lifecycle.close();
  });

  it('rule 2: active over byte quota evicts non-current/superseded first, then oldest accessed active', async () => {
    const base = tempDir('radar-p1-5-rule2-');
    const fixture = cacheFixture(base, { state: 'confirmed', accountKey: 'user-A' }, {
      cacheMaxBytes: 100, archiveMaxBytes: 1000, totalMaxBytes: 1000, maxFiles: 100, oldVersionKeep: 99,
    });
    const old = await seed(fixture, { tenderId: 'T-1', attachmentId: 'a1', version: 0, size: 50, lastAccess: 900, downloadedAt: 1 });
    const currentA = await seed(fixture, { tenderId: 'T-1', attachmentId: 'a1', version: 1, size: 60, lastAccess: 500, downloadedAt: 2 });
    const currentB = await seed(fixture, { tenderId: 'T-2', attachmentId: 'b1', version: 1, size: 60, lastAccess: 300, downloadedAt: 3 });
    const result = await fixture.cache.cleanupAccount('user-A', PRINCIPAL, 'rule2');
    expect(result.activeBytes).toBeLessThanOrEqual(100);
    expect(result.remainingBytes).toBeLessThanOrEqual(1000);
    expect(result.remainingCount).toBeLessThanOrEqual(100);
    // Non-current old row evicted first even though it had the newest last_access_at; then oldest active (B).
    expect(await fixture.agentData.read('tender-radar', old, PRINCIPAL)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(await fixture.agentData.read('tender-radar', currentB, PRINCIPAL)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(await fixture.agentData.read('tender-radar', currentA, PRINCIPAL)).toMatchObject({ ok: true });
    expect(fixture.lifecycle.listAttachmentIndex('user-A').map((row) => row.tenderId)).toEqual(['T-1']);
    fixture.lifecycle.close();
  });

  it('rule 3/4: active is cleared before archive; archive historical then current; final total and file caps hold', async () => {
    const base = tempDir('radar-p1-5-rule3-');
    const fixture = cacheFixture(base, { state: 'confirmed', accountKey: 'user-A' }, {
      cacheMaxBytes: 100, archiveMaxBytes: 60, totalMaxBytes: 120, maxFiles: 10, oldVersionKeep: 99,
    });
    const active = await seed(fixture, { tenderId: 'T-A', attachmentId: 'a1', version: 1, size: 80, lastAccess: 100, downloadedAt: 1 });
    const arcOld = await seed(fixture, { tenderId: 'T-ARC', attachmentId: 'a1', version: 0, size: 50, lastAccess: 300, downloadedAt: 1, archived: true });
    const arcNew = await seed(fixture, { tenderId: 'T-ARC', attachmentId: 'a1', version: 1, size: 50, lastAccess: 900, downloadedAt: 2, archived: true });
    const result = await fixture.cache.cleanupAccount('user-A', PRINCIPAL, 'rule3');
    expect(result.activeBytes).toBeLessThanOrEqual(100);
    expect(result.archiveBytes).toBeLessThanOrEqual(60);
    expect(result.remainingBytes).toBeLessThanOrEqual(120);
    expect(result.remainingCount).toBeLessThanOrEqual(10);
    // Active kept (priority); archive historical evicted first, then archive current because total still over.
    expect(await fixture.agentData.read('tender-radar', active, PRINCIPAL)).toMatchObject({ ok: true });
    expect(await fixture.agentData.read('tender-radar', arcOld, PRINCIPAL)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(await fixture.agentData.read('tender-radar', arcNew, PRINCIPAL)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    fixture.lifecycle.close();

    // File cap hard constraint: 5 files > maxFiles 3 => final <= 3 (oldest access evicted).
    const base2 = tempDir('radar-p1-5-files-');
    const filesFixture = cacheFixture(base2, { state: 'confirmed', accountKey: 'user-A' }, {
      cacheMaxBytes: 1000, archiveMaxBytes: 1000, totalMaxBytes: 1000, maxFiles: 3, oldVersionKeep: 99,
    });
    for (let index = 1; index <= 5; index += 1) {
      await seed(filesFixture, { tenderId: `T-${index}`, attachmentId: 'a1', version: 0, size: 1, lastAccess: index * 10 });
    }
    const capResult = await filesFixture.cache.cleanupAccount('user-A', PRINCIPAL, 'files');
    expect(capResult.remainingCount).toBeLessThanOrEqual(3);
    expect(capResult.remainingBytes).toBeLessThanOrEqual(1000);
    expect(filesFixture.lifecycle.listAttachmentIndex('user-A').map((row) => row.tenderId).sort()).toEqual(['T-3', 'T-4', 'T-5']);
    filesFixture.lifecycle.close();
  });

  it('archived copies obey archive quota (archive is not never-evicted) while active stays under its own quota', async () => {
    const base = tempDir('radar-p1-5-archive-quota-');
    const fixture = cacheFixture(base, { state: 'confirmed', accountKey: 'user-A' }, {
      cacheMaxBytes: 1000, archiveMaxBytes: 60, totalMaxBytes: 1000, maxFiles: 100, oldVersionKeep: 1,
    });
    const older = await seed(fixture, { tenderId: 'T-ARC', attachmentId: 'old', version: 1, size: 40, lastAccess: 10, archived: true });
    const newer = await seed(fixture, { tenderId: 'T-ARC', attachmentId: 'new', version: 1, size: 40, lastAccess: 20, archived: true });
    const active = await seed(fixture, { tenderId: 'T-A', attachmentId: 'a1', version: 1, size: 90, lastAccess: 1 });
    const result = await fixture.cache.cleanupAccount('user-A', PRINCIPAL, 'archive-quota');
    expect(result.archiveBytes).toBeLessThanOrEqual(60);
    expect(result.activeBytes).toBeLessThanOrEqual(1000);
    expect(await fixture.agentData.read('tender-radar', older, PRINCIPAL)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(await fixture.agentData.read('tender-radar', newer, PRINCIPAL)).toMatchObject({ ok: true });
    expect(await fixture.agentData.read('tender-radar', active, PRINCIPAL)).toMatchObject({ ok: true });
    fixture.lifecycle.close();
  });

  it('startup idle background cleanup runs once and enforces quotas', async () => {
    const base = tempDir('radar-p1-5-startup-');
    const fixture = cacheFixture(base, { state: 'confirmed', accountKey: 'user-A' }, {
      cacheMaxBytes: 50, archiveMaxBytes: 1000, totalMaxBytes: 1000, maxFiles: 10, oldVersionKeep: 99,
    });
    const pathA = accountAttachmentPath('user-A', 'T-A', 'v1', 'a1', 'a.pdf');
    const pathB = accountAttachmentPath('user-A', 'T-B', 'v1', 'b1', 'b.pdf');
    for (const [tenderId, attachmentId, path, lastAccess] of [
      ['T-A', 'a1', pathA, 10], ['T-B', 'b1', pathB, 20],
    ] as const) {
      await fixture.agentData.write('tender-radar', path, b64(new Uint8Array(40)), PRINCIPAL);
      fixture.lifecycle.upsertAttachmentIndex('user-A', {
        tenderId, attachmentId, attachmentsVersion: 1, path, name: `${attachmentId}.pdf`, contentType: 'application/pdf',
        sizeBytes: 40, downloadedAt: lastAccess, lastAccessAt: lastAccess, superseded: 0, archivedOwner: 0,
      });
    }
    fixture.cache.scheduleIdleCleanup(() => PRINCIPAL, 5);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(fixture.cache.getLastCleanup('user-A')).toMatchObject({ reason: 'startup', removedCount: 1 });
    expect(fixture.lifecycle.listAttachmentIndex('user-A')).toHaveLength(1);
    expect(fixture.lifecycle.listAttachmentIndex('user-A')[0]!.tenderId).toBe('T-B');
    fixture.lifecycle.close();
  });

  it('writeAttachment triggers cleanup after each successful write', async () => {
    const base = tempDir('radar-p1-5-write-trigger-');
    const fixture = cacheFixture(base, { state: 'confirmed', accountKey: 'user-A' }, { oldVersionKeep: 0 });
    const tender = { id: 'T-1', version: 1, attachmentsVersion: 0, archiveState: 'active' };
    expect(await fixture.cache.writeAttachment(PRINCIPAL, tender, 'a1', 'a.pdf', new Uint8Array([1]))).toMatchObject({ ok: true });
    expect(await fixture.cache.writeAttachment(PRINCIPAL, { ...tender, attachmentsVersion: 1 }, 'a1', 'a.pdf', new Uint8Array([2]))).toMatchObject({ ok: true });
    // KEEP=0 removes the older version immediately after the new write.
    expect(fixture.lifecycle.listAttachmentIndex('user-A').map((row) => row.attachmentsVersion)).toEqual([1]);
    expect(fixture.cache.getLastCleanup('user-A')).toMatchObject({ reason: 'write', removedCount: 1 });
    fixture.lifecycle.close();
  });
});

describe('P1-5 legacy path ownership, unconfirmed and logout cleanup', () => {
  it('acceptance ⑦: legacy unowned path is owned only for confirmed accounts; delete failure is not silent; archived migrates too', async () => {
    const base = tempDir('radar-p1-5-legacy-');
    const fixture = cacheFixture(base);
    const legacy = legacyAttachmentPath('T-1', 3, 'a1', 'a.pdf');
    await fixture.agentData.write('tender-radar', legacy, b64(new Uint8Array([5, 6])), PRINCIPAL);

    // Unconfirmed never reads even the legacy path.
    fixture.setAccount({ state: 'unconfirmed' });
    const readSpy = vi.spyOn(fixture.agentData, 'read');
    expect(await fixture.cache.readAttachment(PRINCIPAL, { id: 'T-1', version: 3 }, 'a1', 'a.pdf'))
      .toMatchObject({ ok: false, error: { code: 'IDENTITY_UNCONFIRMED' } });
    expect(readSpy).not.toHaveBeenCalled();
    fixture.setAccount({ state: 'confirmed', accountKey: 'user-A' });

    // Delete failure rolls back the claimed account-root copy and surfaces the failure.
    const deleteSpy = vi.spyOn(fixture.agentData, 'delete').mockResolvedValueOnce({ ok: false, error: { code: 'DENIED', message: 'denied' } });
    expect(await fixture.cache.readAttachment(PRINCIPAL, { id: 'T-1', version: 3 }, 'a1', 'a.pdf'))
      .toMatchObject({ ok: false, error: { code: 'ATTACHMENT_MIGRATION_FAILED' } });
    deleteSpy.mockRestore();
    expect(fixture.lifecycle.listAttachmentIndex('user-A')).toEqual([]);
    expect(await fixture.agentData.read('tender-radar', legacy, PRINCIPAL)).toMatchObject({ ok: true });

    // Archived tender legacy path migrates to the account root and is marked archived_owner=1.
    const archived = await fixture.cache.readAttachment(PRINCIPAL, { id: 'T-1', version: 3, archiveState: 'archived' }, 'a1', 'a.pdf');
    expect(archived).toMatchObject({ ok: true, hit: true, migrated: true });
    expect(fixture.lifecycle.getAttachmentIndex('user-A', 'T-1', 'a1', -1)).toMatchObject({
      path: 'radar-cache/accounts/user-A/attachments/T-1/v3/a1.pdf', archivedOwner: 1,
    });
    expect(await fixture.agentData.read('tender-radar', legacy, PRINCIPAL)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });

    // Account B never reuses A's migrated bytes or the deleted legacy path.
    fixture.setAccount({ state: 'confirmed', accountKey: 'user-B' });
    expect(await fixture.cache.readAttachment(PRINCIPAL, { id: 'T-1', version: 3 }, 'a1', 'a.pdf')).toMatchObject({ ok: true, hit: false });
    fixture.lifecycle.close();
  });

  it('acceptance ⑥: logout/switch clears the account bytes/index and all unowned legacy paths', async () => {
    const base = tempDir('radar-p1-5-logout-');
    const fixture = cacheFixture(base);
    const accountTender = { id: 'T-A', version: 1, attachmentsVersion: 0, archiveState: 'active' };
    expect(await fixture.cache.writeAttachment(PRINCIPAL, accountTender, 'a1', 'a.pdf', new Uint8Array([1]))).toMatchObject({ ok: true });
    await fixture.agentData.write('tender-radar', legacyAttachmentPath('T-L', 2, 'a2', 'b.pdf'), b64(new Uint8Array([2])), PRINCIPAL);
    const snapshots = new TenderRadarViewSnapshots();
    snapshots.set(OWNER, { visible: [] }, 'user-1');
    const deps = { lifecycle: fixture.lifecycle, attachments: fixture.cache, snapshots, principal: PRINCIPAL };
    await handleRadarAccountChange(deps, { reason: 'logout', previousAccountKey: 'user-A', state: 'local' });
    expect(fixture.lifecycle.listAttachmentIndex('user-A')).toEqual([]);
    expect(await fixture.agentData.read('tender-radar', 'radar-cache/accounts/user-A/attachments/T-A/v0/a1.pdf', PRINCIPAL))
      .toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(await fixture.agentData.read('tender-radar', legacyAttachmentPath('T-L', 2, 'a2', 'b.pdf'), PRINCIPAL))
      .toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(snapshots.size).toBe(0);
    fixture.lifecycle.close();
  });
});

describe('P1-5 review fixes: failure retry, flags, last_access and surface request counts', () => {
  async function seedRow(
    fixture: ReturnType<typeof cacheFixture>,
    opts: { tenderId: string; attachmentId: string; version: number; size: number; lastAccess: number; archived?: boolean; superseded?: boolean },
  ) {
    const path = accountAttachmentPath('user-A', opts.tenderId, `v${opts.version >= 0 ? opts.version : 1}`, opts.attachmentId, `${opts.attachmentId}.pdf`);
    await fixture.agentData.write('tender-radar', path, b64(new Uint8Array(opts.size)), PRINCIPAL);
    fixture.lifecycle.upsertAttachmentIndex('user-A', {
      tenderId: opts.tenderId, attachmentId: opts.attachmentId, attachmentsVersion: opts.version, path,
      name: `${opts.attachmentId}.pdf`, contentType: 'application/pdf', sizeBytes: opts.size,
      downloadedAt: opts.lastAccess, lastAccessAt: opts.lastAccess, superseded: opts.superseded ? 1 : 0,
      archivedOwner: opts.archived ? 1 : 0,
    });
    return path;
  }

  it('B2: logout account-change logs byte-delete failure and keeps the attachment index for retry', async () => {
    const base = tempDir('radar-p1-5-account-change-fail-');
    const fixture = cacheFixture(base);
    fixture.lifecycle.upsertTenderFromList('user-A', { id: 'T-1', revision: 1, title: '商机', archiveState: 'active' });
    expect(await fixture.cache.writeAttachment(PRINCIPAL, { id: 'T-1', version: 1, attachmentsVersion: 0, archiveState: 'active' }, 'a1', 'a1.pdf', new Uint8Array([1]))).toMatchObject({ ok: true });
    const path = fixture.lifecycle.getAttachmentIndex('user-A', 'T-1', 'a1', 0)!.path;
    const log = vi.fn();
    vi.spyOn(fixture.agentData, 'delete').mockResolvedValueOnce({ ok: false, error: { code: 'DENIED', message: 'denied' } });
    await handleRadarAccountChange({ lifecycle: fixture.lifecycle, attachments: fixture.cache, principal: PRINCIPAL, log }, {
      reason: 'logout', previousAccountKey: 'user-A', state: 'local',
    });
    expect(log).toHaveBeenCalledWith('warn', 'radar_account_attachment_cleanup_failed', expect.objectContaining({ code: 'DENIED', count: 1 }));
    // The lifecycle metadata cleanup must not wipe the retryable attachment index on byte failure.
    expect(fixture.lifecycle.listAttachmentIndex('user-A')).toHaveLength(1);
    expect(await fixture.agentData.read('tender-radar', path, PRINCIPAL)).toMatchObject({ ok: true });
    expect(fixture.lifecycle.listTenders('user-A')).toEqual([]);
    await handleRadarAccountChange({ lifecycle: fixture.lifecycle, attachments: fixture.cache, principal: PRINCIPAL, log }, {
      reason: 'logout', previousAccountKey: 'user-A', state: 'local',
    });
    expect(fixture.lifecycle.listAttachmentIndex('user-A')).toEqual([]);
    expect(await fixture.agentData.read('tender-radar', path, PRINCIPAL)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    fixture.lifecycle.close();
  });

  it('B2: cleanup keeps the row+bytes on delete failure, records failure code/count, and retry enforces caps', async () => {
    const base = tempDir('radar-p1-5-cleanup-fail-');
    const fixture = cacheFixture(base, { state: 'confirmed', accountKey: 'user-A' }, {
      cacheMaxBytes: 50, archiveMaxBytes: 1000, totalMaxBytes: 1000, maxFiles: 10, oldVersionKeep: 99,
    });
    const path = await seedRow(fixture, { tenderId: 'T-1', attachmentId: 'a1', version: 0, size: 80, lastAccess: 10 });
    vi.spyOn(fixture.agentData, 'delete').mockResolvedValueOnce({ ok: false, error: { code: 'DENIED', message: 'denied' } });
    const failed = await fixture.cache.cleanupAccount('user-A', PRINCIPAL, 'failure');
    expect(failed).toMatchObject({
      ok: false, failedCount: 1, removedCount: 0, removedBytes: 0, remainingCount: 1, remainingBytes: 80,
      failureCodes: { DENIED: 1 },
    });
    // Failure not tracked as removed; row + file still visible for retry and the log has code/count only.
    expect(fixture.lifecycle.listAttachmentIndex('user-A')).toHaveLength(1);
    expect(await fixture.agentData.read('tender-radar', path, PRINCIPAL)).toMatchObject({ ok: true });
    expect(fixture.logs.at(-1)).toMatchObject({ reason: 'failure', failedCount: 1, failureCodes: { DENIED: 1 } });
    expect(JSON.stringify(fixture.logs.at(-1))).not.toContain('radar-cache');
    expect(JSON.stringify(fixture.logs.at(-1))).not.toContain('user-A');

    const retry = await fixture.cache.cleanupAccount('user-A', PRINCIPAL, 'retry');
    expect(retry).toMatchObject({ ok: true, failedCount: 0, removedCount: 1, removedBytes: 80, remainingCount: 0, remainingBytes: 0 });
    expect(fixture.lifecycle.listAttachmentIndex('user-A')).toEqual([]);
    expect(await fixture.agentData.read('tender-radar', path, PRINCIPAL)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    fixture.lifecycle.close();
  });

  it('B2: clearTenderAttachments/clearAccountAttachments keep index rows on delete failure and retry cleanly', async () => {
    const base = tempDir('radar-p1-5-clear-fail-');
    const fixture = cacheFixture(base);
    await fixture.lifecycle.upsertTenderFromList('user-A', { id: 'T-1', revision: 1, title: '删除', archiveState: 'active' });
    await fixture.lifecycle.upsertTenderFromList('user-A', { id: 'T-2', revision: 1, title: '保留', archiveState: 'active' });
    expect(await fixture.cache.writeAttachment(PRINCIPAL, { id: 'T-1', version: 1, attachmentsVersion: 0, archiveState: 'active' }, 'a1', 'a1.pdf', new Uint8Array([1]))).toMatchObject({ ok: true });
    expect(await fixture.cache.writeAttachment(PRINCIPAL, { id: 'T-1', version: 1, attachmentsVersion: 0, archiveState: 'active' }, 'a2', 'a2.pdf', new Uint8Array([2]))).toMatchObject({ ok: true });
    expect(await fixture.cache.writeAttachment(PRINCIPAL, { id: 'T-2', version: 1, attachmentsVersion: 0, archiveState: 'active' }, 'c1', 'c1.pdf', new Uint8Array([3]))).toMatchObject({ ok: true });
    const t1a1 = fixture.lifecycle.getAttachmentIndex('user-A', 'T-1', 'a1', 0)!.path;
    const originalDelete = fixture.agentData.delete.bind(fixture.agentData);
    const spy = vi.spyOn(fixture.agentData, 'delete').mockImplementation(async (agent, path, principal) => {
      if (path === t1a1) return { ok: false, error: { code: 'EACCES', message: 'denied' } };
      return originalDelete(agent, path, principal);
    });
    const failed = await fixture.cache.clearTenderAttachments('user-A', 'T-1', PRINCIPAL, 'deleted');
    expect(failed).toMatchObject({ ok: false, removedCount: 0, removedBytes: 0, failedCount: 1, failureCodes: { EACCES: 1 } });
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-1')).toHaveLength(2);
    expect(await fixture.agentData.read('tender-radar', t1a1, PRINCIPAL)).toMatchObject({ ok: true });
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-2')).toHaveLength(1);
    expect(fixture.logs.at(-1)).toMatchObject({ reason: 'deleted', failedCount: 1, failureCodes: { EACCES: 1 } });
    spy.mockRestore();
    const retried = await fixture.cache.clearTenderAttachments('user-A', 'T-1', PRINCIPAL, 'deleted');
    expect(retried).toMatchObject({ ok: true, removedCount: 2, removedBytes: 2, failedCount: 0 });
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-1')).toEqual([]);
    expect(await fixture.agentData.read('tender-radar', t1a1, PRINCIPAL)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-2')).toHaveLength(1);

    // Account cleanup: delete root failure keeps index rows; retry clears A and leaves B untouched.
    await fixture.agentData.write('tender-radar', accountAttachmentPath('user-B', 'T-B', 'v0', 'b1', 'b1.pdf'), b64(new Uint8Array([9])), PRINCIPAL);
    fixture.lifecycle.upsertAttachmentIndex('user-B', {
      tenderId: 'T-B', attachmentId: 'b1', attachmentsVersion: 0,
      path: accountAttachmentPath('user-B', 'T-B', 'v0', 'b1', 'b1.pdf'), name: 'b1.pdf', contentType: 'application/pdf',
      sizeBytes: 1, downloadedAt: 1, lastAccessAt: 1, superseded: 0, archivedOwner: 0,
    });
    vi.spyOn(fixture.agentData, 'delete').mockResolvedValueOnce({ ok: false, error: { code: 'DENIED', message: 'denied' } });
    await expect(fixture.cache.clearAccountAttachments('user-A', PRINCIPAL, 'logout'))
      .rejects.toMatchObject({ code: 'DENIED' });
    expect(fixture.lifecycle.listAttachmentIndex('user-A').length).toBeGreaterThan(0);
    expect(fixture.logs.at(-1)).toMatchObject({ reason: 'logout', failedCount: 1, failureCodes: { DENIED: 1 } });
    await fixture.cache.clearAccountAttachments('user-A', PRINCIPAL, 'logout');
    expect(fixture.lifecycle.listAttachmentIndex('user-A')).toEqual([]);
    expect(fixture.lifecycle.listAttachmentIndex('user-B')).toHaveLength(1);
    expect(await fixture.agentData.read('tender-radar', accountAttachmentPath('user-B', 'T-B', 'v0', 'b1', 'b1.pdf'), PRINCIPAL))
      .toMatchObject({ ok: true });
    fixture.lifecycle.close();
  });

  it('B2: deleted/excluded writeRemoved keeps index on hook delete failure and retries cleanly', async () => {
    const base = tempDir('radar-p1-5-removed-fail-');
    const fixture = cacheFixture(base);
    fixture.lifecycle.upsertTenderFromList('user-A', { id: 'T-1', revision: 1, title: '删除', archiveState: 'active' });
    expect(await fixture.cache.writeAttachment(PRINCIPAL, { id: 'T-1', version: 1, attachmentsVersion: 0, archiveState: 'active' }, 'a1', 'a1.pdf', new Uint8Array([1]))).toMatchObject({ ok: true });
    const path = fixture.lifecycle.getAttachmentIndex('user-A', 'T-1', 'a1', 0)!.path;
    fixture.lifecycle.setAttachmentCleanupHook((accountKey, tenderId, reason) =>
      fixture.cache.clearTenderAttachments(accountKey, tenderId, PRINCIPAL, reason));
    vi.spyOn(fixture.agentData, 'delete').mockResolvedValueOnce({ ok: false, error: { code: 'EACCES', message: 'denied' } });
    expect(fixture.lifecycle.writeRemoved('user-A', { id: 'T-1', reason: 'deleted', revision: 2 })).toBe(true);
    await fixture.lifecycle.whenAttachmentCleanupsSettled();
    // writeRemoved must not pre-delete index rows; failed byte delete leaves row + file retryable.
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-1')).toHaveLength(1);
    expect(await fixture.agentData.read('tender-radar', path, PRINCIPAL)).toMatchObject({ ok: true });
    expect(fixture.logs.at(-1)).toMatchObject({ failedCount: 1, failureCodes: { EACCES: 1 } });
    expect(fixture.cleanupErrors.at(-1)).toMatchObject({ reason: 'attachment-cleanup-failed', code: 'EACCES', count: 1 });
    const retry = await fixture.cache.clearTenderAttachments('user-A', 'T-1', PRINCIPAL, 'deleted');
    expect(retry).toMatchObject({ ok: true, failedCount: 0, removedCount: 1 });
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-1')).toEqual([]);
    expect(await fixture.agentData.read('tender-radar', path, PRINCIPAL)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    fixture.lifecycle.close();
  });

  it('superseded only follows current attachments[] membership; version bumps keep historical rows un-superseded', async () => {
    const base = tempDir('radar-p1-5-flags-');
    const fixture = cacheFixture(base);
    expect(await fixture.cache.writeAttachment(PRINCIPAL, { id: 'T-1', version: 3, attachmentsVersion: 0, archiveState: 'active' }, 'a1', 'a1.pdf', new Uint8Array([1]))).toMatchObject({ ok: true });
    // Version bump + attachment still listed => old version row is historical, NOT "platform cleared".
    fixture.lifecycle.upsertTenderFromDetail('user-A', {
      id: 'T-1', revision: 2, version: 3, attachmentsVersion: 1, archiveState: 'archived', title: 'T1',
      attachments: [{ id: 'a1', name: 'a1.pdf' }],
    });
    expect(fixture.lifecycle.getAttachmentIndex('user-A', 'T-1', 'a1', 0)).toMatchObject({ superseded: 0, archivedOwner: 1 });
    expect(await fixture.cache.writeAttachment(PRINCIPAL, { id: 'T-1', version: 3, attachmentsVersion: 1, archiveState: 'archived' }, 'a1', 'a1.pdf', new Uint8Array([2]))).toMatchObject({ ok: true });
    expect(fixture.lifecycle.getAttachmentIndex('user-A', 'T-1', 'a1', 0)).toMatchObject({ superseded: 0, archivedOwner: 1 });
    expect(fixture.lifecycle.getAttachmentIndex('user-A', 'T-1', 'a1', 1)).toMatchObject({ superseded: 0, archivedOwner: 1 });
    // Cleared attachments[] => both rows become superseded=1.
    fixture.lifecycle.upsertTenderFromDetail('user-A', {
      id: 'T-1', revision: 3, version: 3, attachmentsVersion: 2, archiveState: 'archived', title: 'T1', attachments: [],
    });
    expect(fixture.lifecycle.getAttachmentIndex('user-A', 'T-1', 'a1', 0)).toMatchObject({ superseded: 1, archivedOwner: 1 });
    expect(fixture.lifecycle.getAttachmentIndex('user-A', 'T-1', 'a1', 1)).toMatchObject({ superseded: 1, archivedOwner: 1 });
    fixture.lifecycle.close();
  });

  it('last_access_at updates on cache hit and local-copy read', async () => {
    const base = tempDir('radar-p1-5-touch-');
    const fixture = cacheFixture(base);
    const tender = { id: 'T-1', version: 1, attachmentsVersion: 0, archiveState: 'active' };
    expect(await fixture.cache.writeAttachment(PRINCIPAL, tender, 'a1', 'a1.pdf', new Uint8Array([1]))).toMatchObject({ ok: true });
    expect(fixture.lifecycle.getAttachmentIndex('user-A', 'T-1', 'a1', 0)!.lastAccessAt).toBe(1000);
    fixture.tick(100);
    expect(await fixture.cache.readAttachment(PRINCIPAL, tender, 'a1', 'a1.pdf')).toMatchObject({ ok: true, hit: true });
    expect(fixture.lifecycle.getAttachmentIndex('user-A', 'T-1', 'a1', 0)!.lastAccessAt).toBe(1100);
    fixture.tick(100);
    expect(await fixture.cache.readLocalCopy(PRINCIPAL, 'T-1', 'a1', 0)).toMatchObject({ ok: true, hit: true });
    expect(fixture.lifecycle.getAttachmentIndex('user-A', 'T-1', 'a1', 0)!.lastAccessAt).toBe(1200);
    fixture.lifecycle.close();
  });

  it('B4: surface reader counts network requests for version bump (same bytes) and zero requests for archived local copies', async () => {
    const base = tempDir('radar-p1-5-reader-');
    const { audit, storage, agentData } = agentDataFixture(base);
    const resolution: RadarAccountResolution = { state: 'confirmed', accountKey: 'user-A' };
    let clock = 1000;
    const lifecycle = new RadarLifecycleService({ dataDir: base, resolveAccount: () => resolution, now: () => clock });
    lifecycles.push(lifecycle);
    const cache = new TenderRadarAttachmentCache({ agentData, lifecycle, resolveAccount: () => resolution, now: () => clock });
    const sessions = new AgentDataSessionRegistry();
    sessions.register('session-1', 'user-1');
    const runtime = {
      dataDir: base, audit, subject: { userId: 'user-1' }, agentData, agentDataSessions: sessions,
      chatSessions: new Map(), executor: { register: vi.fn() },
      platform: { resolveAccount: () => resolution, knowledgeConnection: () => null },
      radarLifecycle: lifecycle, radarAttachments: cache, radarSnapshots: new TenderRadarViewSnapshots(),
    } as unknown as Runtime;
    const hub = new ExternalServiceHub({
      dataDir: base, audit, safeStorage: storage, fetchImpl: vi.fn(async () => rawJson({ code: 404 }, 404)) as unknown as typeof fetch,
    });
    registerTenderRadarExternalService(hub, runtime);
    const localAction = async (_service: string, action: string, args?: Record<string, unknown>) => {
      const result = await hub.invokeLocalAction(OWNER, 'tender-radar', action, args ?? {});
      if (result.ok) return { ok: true, data: result.data };
      return { ok: false, error: result.error };
    };
    const itemV0 = {
      id: 'T-1', version: 3, attachmentsVersion: 0, archiveState: 'active',
      attachments: [{ id: 'a1', name: 'a1.pdf', contentType: 'application/pdf' }],
    } as unknown as Tender;
    const sameBytes = new Uint8Array([1, 2, 3]);
    let networkCalls = 0;
    const getNetworkBytes = async () => { networkCalls += 1; return sameBytes; };
    const readV0 = () => readTeamAttachmentBytes({
      item: itemV0, attachmentId: 'a1',
      file: { name: 'a1.pdf', contentType: 'application/pdf' },
      localAction, legacyPath: 'unused', getNetworkBytes,
    });
    const first = await readV0();
    expect(first.bytes).toEqual(sameBytes);
    expect(networkCalls).toBe(1);
    const pathV0 = accountAttachmentPath('user-A', 'T-1', 'v0', 'a1', 'a1.pdf');
    expect(await agentData.read('tender-radar', pathV0, PRINCIPAL)).toMatchObject({ ok: true });
    expect(lifecycle.getAttachmentIndex('user-A', 'T-1', 'a1', 0)).toMatchObject({ path: pathV0 });
    const lastAccess0 = lifecycle.getAttachmentIndex('user-A', 'T-1', 'a1', 0)!.lastAccessAt;
    clock += 100;
    const second = await readV0();
    expect(second.bytes).toEqual(sameBytes);
    expect(networkCalls).toBe(1); // v0 hit: zero network
    expect(lifecycle.getAttachmentIndex('user-A', 'T-1', 'a1', 0)!.lastAccessAt).toBeGreaterThan(lastAccess0);

    // Bump to v1 with the SAME bytes: must fetch network once and store v1; v0 row stays but is not current hit.
    const itemV1 = { ...itemV0, attachmentsVersion: 1 } as unknown as Tender;
    const readV1 = () => readTeamAttachmentBytes({
      item: itemV1, attachmentId: 'a1',
      file: { name: 'a1.pdf', contentType: 'application/pdf' },
      localAction, legacyPath: 'unused', getNetworkBytes,
    });
    const bumped = await readV1();
    expect(bumped.bytes).toEqual(sameBytes);
    expect(networkCalls).toBe(2);
    const pathV1 = accountAttachmentPath('user-A', 'T-1', 'v1', 'a1', 'a1.pdf');
    expect(await agentData.read('tender-radar', pathV1, PRINCIPAL)).toMatchObject({ ok: true });
    expect(lifecycle.listAttachmentIndex('user-A', 'T-1').map((row) => [row.attachmentsVersion, row.path]).sort((a, b) => Number(a[0]) - Number(b[0])))
      .toEqual([[0, pathV0], [1, pathV1]]);
    const third = await readV1();
    expect(third.bytes).toEqual(sameBytes);
    expect(networkCalls).toBe(2); // v1 hit, old v0 not reused as current key either

    // Archived cleared copy: open + save simulations read local copy only, network request count stays flat.
    const archived = { id: 'T-ARC', version: 2, attachmentsVersion: 4, archiveState: 'archived' };
    expect(await cache.writeAttachment(PRINCIPAL, archived, 'old', 'old.pdf', new Uint8Array([7, 8]))).toMatchObject({ ok: true });
    await cache.syncTenderMetadata(PRINCIPAL, { ...archived, attachments: [] });
    const copy = cache.listTenderCopies('user-A', 'T-ARC')[0]!;
    expect(copy.superseded).toBe(1);
    const copyRef = { attachmentId: copy.attachmentId, attachmentsVersion: copy.attachmentsVersion, name: copy.name, contentType: copy.contentType };
    const callsBeforeCopy = networkCalls;
    const opened = await readLocalAttachmentCopyBytes({ tenderId: 'T-ARC', copy: copyRef, localAction });
    const saved = await readLocalAttachmentCopyBytes({ tenderId: 'T-ARC', copy: copyRef, localAction });
    expect(opened.bytes).toEqual(new Uint8Array([7, 8]));
    expect(saved.bytes).toEqual(new Uint8Array([7, 8]));
    expect(networkCalls).toBe(callsBeforeCopy); // open + save: 0 network requests
    lifecycle.close();
  });
});

describe('PR #195 R5-2/R5-3: attachment cleanup protocol and delta attachment flags', () => {
  const deltaItem = (over: Record<string, unknown> = {}) => ({
    id: 'T-1', title: 'T1', kind: 'announcement', buyer: 'B', region: 'R', category: 'C',
    publishedAt: '2026-12-01T00:00:00+08:00', updatedAt: '2026-12-02T00:00:00+08:00',
    version: 3, contentVersion: 2, attachmentsVersion: 0, revision: 2,
    archiveState: 'active', archivedAt: null, archiveReason: null, deadline: null,
    sources: [], summary: '', hasDetail: false, privacy: 'team',
    attachments: [{ id: 'a1', name: 'a1.pdf', contentType: 'application/pdf', parseStatus: 'parsed', size: 1 }],
    ...over,
  }) as unknown as Tender;

  it('R5-3 applyDeltaPage syncs archivedOwner/superseded and quota respects updated archive flags', async () => {
    const base = tempDir('radar-r5-3-delta-flags-');
    const fixture = cacheFixture(base, { state: 'confirmed', accountKey: 'user-A' }, {
      cacheMaxBytes: 20, archiveMaxBytes: 10, totalMaxBytes: 30, maxFiles: 20, oldVersionKeep: 99,
    });
    const activeMeta = (id: string) => ({ id, version: 3, attachmentsVersion: 0, archiveState: 'active' });
    expect(await fixture.cache.writeAttachment(PRINCIPAL, activeMeta('T-1'), 'a1', 'a1.pdf', new Uint8Array(8))).toMatchObject({ ok: true });
    fixture.tick(100);
    expect(await fixture.cache.writeAttachment(PRINCIPAL, activeMeta('T-2'), 'b1', 'b1.pdf', new Uint8Array(8))).toMatchObject({ ok: true });
    fixture.tick(100);
    expect(fixture.lifecycle.getAttachmentIndex('user-A', 'T-1', 'a1', 0)).toMatchObject({ archivedOwner: 0, superseded: 0 });

    // Delta archive item: flags must update through applyDeltaPage (not bypass syncAttachmentFlags).
    fixture.lifecycle.applyDeltaPage('user-A', {
      items: [deltaItem({ id: 'T-1', revision: 2, archiveState: 'archived', archivedAt: '2026-12-24T00:00:00+08:00', archiveReason: 'manual' })],
      removed: [], nextCursor: null, hasMore: false, syncToken: 'tok-r5-3-a',
    }, { full: false, archiveState: 'all', includeReject: 0, hasMore: false, syncToken: 'tok-r5-3-a' });
    expect(fixture.lifecycle.getAttachmentIndex('user-A', 'T-1', 'a1', 0)).toMatchObject({ archivedOwner: 1, superseded: 0 });

    // Quota check: active cap=20; T-1 (archived) must be exempt. Without delta flag sync it would be
    // active bytes 24 > 20 and evicted on the next write cleanup.
    fixture.tick(100);
    expect(await fixture.cache.writeAttachment(PRINCIPAL, activeMeta('T-3'), 'c1', 'c1.pdf', new Uint8Array(8))).toMatchObject({ ok: true });
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-1')).toHaveLength(1);
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-2')).toHaveLength(1);
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-3')).toHaveLength(1);

    // attachments[] removal => superseded=1; restore => superseded=0 (same delta path).
    fixture.lifecycle.applyDeltaPage('user-A', {
      items: [deltaItem({ id: 'T-1', revision: 3, archiveState: 'archived', attachments: [] })],
      removed: [], nextCursor: null, hasMore: false, syncToken: 'tok-r5-3-b',
    }, { full: false, archiveState: 'all', includeReject: 0, hasMore: false, syncToken: 'tok-r5-3-b' });
    expect(fixture.lifecycle.getAttachmentIndex('user-A', 'T-1', 'a1', 0)).toMatchObject({ archivedOwner: 1, superseded: 1 });

    fixture.lifecycle.applyDeltaPage('user-A', {
      items: [deltaItem({ id: 'T-1', revision: 4, archiveState: 'active', attachments: [{ id: 'a1', name: 'a1.pdf', contentType: 'application/pdf', parseStatus: 'parsed', size: 8 }] })],
      removed: [], nextCursor: null, hasMore: false, syncToken: 'tok-r5-3-c',
    }, { full: false, archiveState: 'all', includeReject: 0, hasMore: false, syncToken: 'tok-r5-3-c' });
    expect(fixture.lifecycle.getAttachmentIndex('user-A', 'T-1', 'a1', 0)).toMatchObject({ archivedOwner: 0, superseded: 0 });
    fixture.lifecycle.close();
  });

  it('R5-2 applyDeltaPage deleted/excluded failure keeps index+bytes, reports cleanup error, retry clears and logs non-zero stats', async () => {
    const base = tempDir('radar-r5-2-delta-removed-');
    const fixture = cacheFixture(base);
    fixture.lifecycle.setAttachmentCleanupHook((accountKey, tenderId, reason) =>
      fixture.cache.clearTenderAttachments(accountKey, tenderId, PRINCIPAL, reason));
    for (const id of ['T-del', 'T-exc']) {
      fixture.lifecycle.upsertTenderFromList('user-A', { id, revision: 1, title: id, archiveState: 'active' });
      expect(await fixture.cache.writeAttachment(PRINCIPAL, { id, version: 1, attachmentsVersion: 0, archiveState: 'active' }, 'a1', 'a1.pdf', new Uint8Array([1, 2])))
        .toMatchObject({ ok: true });
    }
    const paths = {
      'T-del': fixture.lifecycle.getAttachmentIndex('user-A', 'T-del', 'a1', 0)!.path,
      'T-exc': fixture.lifecycle.getAttachmentIndex('user-A', 'T-exc', 'a1', 0)!.path,
    };
    const spy = vi.spyOn(fixture.agentData, 'delete');
    const applyRemoved = (id: string, reason: 'deleted' | 'excluded') => fixture.lifecycle.applyDeltaPage('user-A', {
      items: [], removed: [{ id, reason, revision: 2 }], nextCursor: null, hasMore: false, syncToken: 'tok-removed',
    }, { full: false, archiveState: 'all', includeReject: 0, hasMore: false, syncToken: 'tok-removed' });

    for (const [id, reason] of [['T-del', 'deleted'], ['T-exc', 'excluded']] as const) {
      spy.mockResolvedValueOnce({ ok: false, error: { code: 'EACCES', message: 'denied' } });
      applyRemoved(id, reason);
      await fixture.lifecycle.whenAttachmentCleanupsSettled();
      expect(fixture.lifecycle.getTender('user-A', id)).toBeUndefined();
      expect(fixture.lifecycle.getRemoved('user-A', id)).toMatchObject({ reason, revision: 2 });
      // Negative assertion: failed byte deletion must keep both index row and bytes retryable.
      expect(fixture.lifecycle.listAttachmentIndex('user-A', id)).toHaveLength(1);
      expect(await fixture.agentData.read('tender-radar', paths[id], PRINCIPAL)).toMatchObject({ ok: true });
      expect(fixture.cleanupErrors.at(-1)).toMatchObject({ reason: 'attachment-cleanup-failed', code: 'EACCES', count: 1 });
      expect(fixture.logs.at(-1)).toMatchObject({ reason, failedCount: 1, failureCodes: { EACCES: 1 } });

      // Retry the same removed event: delete succeeds, index is removed only now, stats are non-zero.
      applyRemoved(id, reason);
      await fixture.lifecycle.whenAttachmentCleanupsSettled();
      expect(fixture.lifecycle.listAttachmentIndex('user-A', id)).toEqual([]);
      expect(await fixture.agentData.read('tender-radar', paths[id], PRINCIPAL)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
      expect(fixture.logs.at(-1)).toMatchObject({ reason, ok: true, failedCount: 0, removedCount: 1, removedBytes: 2 });
    }
    spy.mockRestore();
    fixture.lifecycle.close();
  });

  it('R5-2 refreshTenderDetailWithEtag 404 failure keeps index+bytes, reports cleanup error, retry clears index', async () => {
    const base = tempDir('radar-r5-2-detail404-');
    const fixture = cacheFixture(base);
    fixture.lifecycle.setAttachmentCleanupHook((accountKey, tenderId, reason) =>
      fixture.cache.clearTenderAttachments(accountKey, tenderId, PRINCIPAL, reason));
    fixture.lifecycle.upsertTenderFromDetail('user-A', { id: 'T-detail', revision: 5, title: 'Detail', archiveState: 'active' });
    expect(await fixture.cache.writeAttachment(PRINCIPAL, { id: 'T-detail', version: 1, attachmentsVersion: 0, archiveState: 'active' }, 'a1', 'a1.pdf', new Uint8Array([3])))
      .toMatchObject({ ok: true });
    const path = fixture.lifecycle.getAttachmentIndex('user-A', 'T-detail', 'a1', 0)!.path;
    const notFound = async () => ({ status: 404, headers: {}, data: { error: { code: 'NOT_FOUND', message: 'gone' } } });
    vi.spyOn(fixture.agentData, 'delete').mockResolvedValueOnce({ ok: false, error: { code: 'EACCES', message: 'denied' } });
    const failed = await fixture.lifecycle.refreshTenderDetailWithEtag('user-A', 'T-detail', notFound);
    expect(failed).toMatchObject({ ok: false, status: 404, code: 'NOT_FOUND' });
    expect(fixture.lifecycle.getTender('user-A', 'T-detail')).toBeUndefined();
    expect(fixture.lifecycle.getRemoved('user-A', 'T-detail')).toMatchObject({ reason: 'deleted' });
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-detail')).toHaveLength(1);
    expect(await fixture.agentData.read('tender-radar', path, PRINCIPAL)).toMatchObject({ ok: true });
    expect(fixture.cleanupErrors.at(-1)).toMatchObject({ reason: 'attachment-cleanup-failed', code: 'EACCES', count: 1 });
    expect(fixture.logs.at(-1)).toMatchObject({ reason: 'deleted', failedCount: 1, failureCodes: { EACCES: 1 } });

    const retried = await fixture.lifecycle.refreshTenderDetailWithEtag('user-A', 'T-detail', notFound);
    expect(retried).toMatchObject({ ok: false, status: 404, code: 'NOT_FOUND' });
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-detail')).toEqual([]);
    expect(await fixture.agentData.read('tender-radar', path, PRINCIPAL)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(fixture.logs.at(-1)).toMatchObject({ reason: 'deleted', ok: true, failedCount: 0, removedCount: 1, removedBytes: 1 });
    fixture.lifecycle.close();
  });

  it('R5-2 markTenderDeleted failure keeps index+bytes, reports cleanup error, retry clears index', async () => {
    const base = tempDir('radar-r5-2-mark-deleted-');
    const fixture = cacheFixture(base);
    fixture.lifecycle.setAttachmentCleanupHook((accountKey, tenderId, reason) =>
      fixture.cache.clearTenderAttachments(accountKey, tenderId, PRINCIPAL, reason));
    fixture.lifecycle.upsertTenderFromList('user-A', { id: 'T-mark', revision: 3, title: 'Mark', archiveState: 'active' });
    expect(await fixture.cache.writeAttachment(PRINCIPAL, { id: 'T-mark', version: 1, attachmentsVersion: 0, archiveState: 'active' }, 'a1', 'a1.pdf', new Uint8Array([4])))
      .toMatchObject({ ok: true });
    const path = fixture.lifecycle.getAttachmentIndex('user-A', 'T-mark', 'a1', 0)!.path;
    vi.spyOn(fixture.agentData, 'delete').mockResolvedValueOnce({ ok: false, error: { code: 'EACCES', message: 'denied' } });
    expect(await fixture.lifecycle.markTenderDeleted('user-A', 'T-mark', 'deleted', 4)).toBe(true);
    expect(fixture.lifecycle.getTender('user-A', 'T-mark')).toBeUndefined();
    expect(fixture.lifecycle.getRemoved('user-A', 'T-mark')).toMatchObject({ reason: 'deleted', revision: 4 });
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-mark')).toHaveLength(1);
    expect(await fixture.agentData.read('tender-radar', path, PRINCIPAL)).toMatchObject({ ok: true });
    expect(fixture.cleanupErrors.at(-1)).toMatchObject({ reason: 'attachment-cleanup-failed', code: 'EACCES', count: 1 });
    expect(fixture.logs.at(-1)).toMatchObject({ reason: 'deleted', failedCount: 1, failureCodes: { EACCES: 1 } });

    expect(await fixture.lifecycle.markTenderDeleted('user-A', 'T-mark', 'deleted', 4)).toBe(true);
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-mark')).toEqual([]);
    expect(await fixture.agentData.read('tender-radar', path, PRINCIPAL)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(fixture.logs.at(-1)).toMatchObject({ reason: 'deleted', ok: true, failedCount: 0, removedCount: 1, removedBytes: 1 });
    fixture.lifecycle.close();
  });

  it('R5-2 read 403 cleanup failure keeps index+bytes, reports cleanup error, retry clears index', async () => {
    const base = tempDir('radar-r5-2-forbidden-');
    const fixture = cacheFixture(base);
    fixture.lifecycle.setAttachmentCleaner(async (accountKey) => {
      try {
        await fixture.cache.clearAccountAttachments(accountKey, PRINCIPAL, 'forbidden');
        return { ok: true };
      } catch (error) {
        const code = typeof (error as { code?: unknown })?.code === 'string'
          ? (error as { code: string }).code : 'ATTACHMENT_CLEANUP_FAILED';
        return { ok: false, failedCount: 1, failureCodes: { [code]: 1 } };
      }
    });
    fixture.lifecycle.upsertTenderFromList('user-A', { id: 'T-1', revision: 1, title: 'T1', archiveState: 'active' });
    expect(await fixture.cache.writeAttachment(PRINCIPAL, { id: 'T-1', version: 1, attachmentsVersion: 0, archiveState: 'active' }, 'a1', 'a1.pdf', new Uint8Array([5])))
      .toMatchObject({ ok: true });
    const path = fixture.lifecycle.getAttachmentIndex('user-A', 'T-1', 'a1', 0)!.path;
    fixture.lifecycle.ensureSyncState('user-A');
    fixture.lifecycle.commitSyncToken('user-A', 'tok-403', { full: true });
    fixture.lifecycle.setSyncRequester(async () => ({
      status: 403, headers: {}, data: { error: { code: 'FORBIDDEN', message: 'no radar' } },
    }));
    vi.spyOn(fixture.agentData, 'delete').mockResolvedValueOnce({ ok: false, error: { code: 'EACCES', message: 'denied' } });
    const blocked = await fixture.lifecycle.sync({ accountKey: 'user-A' });
    expect(blocked).toMatchObject({ ok: false, status: 'forbidden', forbidden: true, error: { code: 'FORBIDDEN' } });
    expect(fixture.lifecycle.getTender('user-A', 'T-1')).toBeUndefined();
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-1')).toHaveLength(1);
    expect(await fixture.agentData.read('tender-radar', path, PRINCIPAL)).toMatchObject({ ok: true });
    expect(fixture.cleanupErrors.at(-1)).toMatchObject({ reason: 'attachment-cleanup-failed', code: 'EACCES', count: 1 });
    expect(fixture.logs.at(-1)).toMatchObject({ reason: 'forbidden', failedCount: 1, failureCodes: { EACCES: 1 } });

    const retried = await fixture.lifecycle.sync({ accountKey: 'user-A' });
    expect(retried).toMatchObject({ ok: false, status: 'forbidden', forbidden: true });
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-1')).toEqual([]);
    expect(await fixture.agentData.read('tender-radar', path, PRINCIPAL)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(fixture.logs.at(-1)).toMatchObject({ reason: 'forbidden', ok: true, failedCount: 0, removedCount: 1, removedBytes: 1 });
    fixture.lifecycle.close();
  });
});
