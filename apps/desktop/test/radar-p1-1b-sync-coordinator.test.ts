// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuditStore } from '@sparkii/approval';
import type { RadarCapabilities } from '@sparkii/connectors';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentDataService } from '../electron/main/agent-data-service.js';
import { RadarCapabilityProbe } from '../electron/main/radar-capability-probe.js';
import { RadarLifecycleService, type RadarCacheChangedEvent } from '../electron/main/radar-lifecycle-service.js';
import {
  RADAR_SYNC_LIMIT, RadarSyncCoordinator,
  type RadarSyncRequestInput, type RadarSyncRequestResult, type RadarSyncScheduler,
} from '../electron/main/radar-sync-coordinator.js';
import { TenderRadarAttachmentCache } from '../electron/main/tender-radar-attachment-cache.js';
import { handleRadarAccountChange } from '../electron/main/tender-radar-account-change.js';
import type { RadarAccountResolution } from '../electron/main/tender-radar-account.js';

const bases: string[] = [];
const FIXTURE_TOKEN = 'fixture-credential-not-real';
const PRINCIPAL = { principalId: 'user-1', sessionId: 'session-1' };
const ALL_TRUE: RadarCapabilities = { lifecycle: true, delta: true, annotations: true, writeIdempotency: true };

function tempDir(prefix: string): string {
  const base = mkdtempSync(join(tmpdir(), prefix));
  bases.push(base);
  return base;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function ok(data: unknown, headers: Record<string, string> = {}): RadarSyncRequestResult {
  return { ok: true, status: 200, headers, data };
}

function fail(code: string, status: number, extra: Record<string, unknown> = {}): RadarSyncRequestResult {
  return { ok: false, status, error: { code, message: code, ...extra } };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
}

interface FakeScheduler extends RadarSyncScheduler {
  advance(ms: number): Promise<void>;
  pending(): number;
  delays(): number[];
}

function createFakeScheduler(start = 1_700_000_000_000): FakeScheduler {
  let now = start;
  let sequence = 0;
  interface Timer { fn: () => void; at: number; delay: number; }
  const timers = new Map<number, Timer>();
  const recordedDelays: number[] = [];
  const scheduler: FakeScheduler = {
    now: () => now,
    setTimeout: (fn, ms) => {
      sequence += 1;
      const id = sequence;
      recordedDelays.push(ms);
      timers.set(id, { fn, at: now + ms, delay: ms });
      return id;
    },
    clearTimeout: (handle) => {
      if (typeof handle === 'number') timers.delete(handle);
    },
    pending: () => timers.size,
    delays: () => [...recordedDelays],
    advance: async (ms) => {
      now += ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= now).sort((a, b) => a[1].at - b[1].at);
        if (!due.length) break;
        const [id, timer] = due[0];
        timers.delete(id);
        timer.fn();
        await flushMicrotasks();
      }
      await flushMicrotasks();
    },
  };
  return scheduler;
}

function tender(id: string, revision: number, extra: Record<string, unknown> = {}) {
  return {
    id, title: `商机 ${id}`, revision, archiveState: 'active', archivedAt: null, archiveReason: null,
    version: 1, contentVersion: 1, attachmentsVersion: 0, updatedAt: '2026-12-24T10:00:00+08:00', ...extra,
  };
}

function deltaPage(input: {
  items?: unknown[]; removed?: Array<{ id: string; reason: string; revision: number }>;
  nextCursor?: string | null; hasMore?: boolean; syncToken?: string | null;
}) {
  return {
    items: input.items ?? [],
    removed: input.removed ?? [],
    nextCursor: input.nextCursor ?? null,
    hasMore: input.hasMore ?? false,
    syncToken: input.syncToken ?? null,
  };
}

async function probeReady(probe: RadarCapabilityProbe, accountKey: string, capabilities: RadarCapabilities = ALL_TRUE) {
  const snapshot = await probe.probe({
    accountKey,
    baseUrl: 'https://radar.example',
    token: FIXTURE_TOKEN,
    fetchImpl: (async () => jsonResponse({ userId: accountKey, capabilities })) as unknown as typeof fetch,
  });
  expect(snapshot.state).toBe('ready');
}

async function probeLegacy(probe: RadarCapabilityProbe, accountKey: string) {
  const snapshot = await probe.probe({
    accountKey,
    baseUrl: 'https://radar.example',
    token: FIXTURE_TOKEN,
    fetchImpl: (async () => jsonResponse({ userId: accountKey, roles: ['sales'] })) as unknown as typeof fetch,
  });
  expect(snapshot.state).toBe('legacy');
}

interface RequestRecord {
  query: Record<string, string | number | boolean | undefined>;
  headers: Record<string, string>;
  aborted: boolean;
}

function createHarness(options: {
  resolution?: RadarAccountResolution;
  now?: number;
  clearAccountAttachmentBytes?: (accountKey: string, reason: string) => Promise<void> | void;
  reprobeCapabilities?: (accountKey: string) => Promise<void> | void;
} = {}) {
  const base = tempDir('radar-p1-1b-sync-');
  const scheduler = createFakeScheduler(options.now);
  const lifecycle = new RadarLifecycleService({ dataDir: base, now: scheduler.now });
  const probe = new RadarCapabilityProbe({ now: scheduler.now });
  let resolution: RadarAccountResolution = options.resolution ?? { state: 'confirmed', accountKey: 'user-A' };
  const calls: RequestRecord[] = [];
  let handler: (input: RadarSyncRequestInput, index: number) => Promise<RadarSyncRequestResult> =
    async () => { throw new Error('handler not configured'); };
  const coordinator = new RadarSyncCoordinator({
    lifecycle,
    capabilities: probe,
    resolveAccount: () => resolution,
    request: async (input) => {
      const record: RequestRecord = {
        query: { ...(input.query ?? {}) },
        headers: { ...(input.headers ?? {}) },
        aborted: false,
      };
      calls.push(record);
      input.signal?.addEventListener('abort', () => { record.aborted = true; }, { once: true });
      return handler(input, calls.length - 1);
    },
    now: scheduler.now,
    scheduler,
    ...(options.clearAccountAttachmentBytes ? { clearAccountAttachmentBytes: options.clearAccountAttachmentBytes } : {}),
    ...(options.reprobeCapabilities ? { reprobeCapabilities: options.reprobeCapabilities } : {}),
  });
  const events: RadarCacheChangedEvent[] = [];
  lifecycle.onCacheChanged((event) => events.push(event));
  return {
    base, scheduler, lifecycle, probe, coordinator, calls, events,
    setHandler(next: (input: RadarSyncRequestInput, index: number) => Promise<RadarSyncRequestResult>) { handler = next; },
    setResolution(next: RadarAccountResolution) { resolution = next; },
    cleanup() {
      coordinator.dispose();
      lifecycle.close();
    },
  };
}

function safeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString('utf8'),
  };
}

function createAgentData(base: string) {
  const audit = { append: vi.fn(async (event: Record<string, unknown>) => ({ ...event, id: 'audit', ts: 1 })) } as unknown as AuditStore;
  return new AgentDataService({ dataDir: base, audit, storage: safeStorage() });
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const base of bases.splice(0)) {
    try { rmSync(base, { recursive: true, force: true }); } catch { /* Windows may still hold a DB handle after a failed assertion */ }
  }
});

describe('P1-1b RadarSyncCoordinator delta paging and token commit', () => {
  it('multi-page full sync only commits token on hasMore=false; next page uses nextCursor as since; hasMore token never persisted', async () => {
    const h = createHarness();
    await probeReady(h.probe, 'user-A');
    const observedAtRequest: Array<{ since: unknown; state: ReturnType<RadarLifecycleService['getSyncState']> }> = [];
    h.setHandler(async (input) => {
      observedAtRequest.push({ since: input.query?.since, state: h.lifecycle.getSyncState('user-A') });
      const page = observedAtRequest.length;
      if (page === 1) {
        expect(input.query).toMatchObject({ archiveState: 'all', limit: RADAR_SYNC_LIMIT });
        expect(input.query?.since).toBeUndefined();
        return ok(deltaPage({
          items: [tender('T-1', 1)],
          nextCursor: 'cursor-page-2',
          hasMore: true,
          syncToken: 'token-from-hasMore-page-must-not-persist',
        }));
      }
      expect(input.query?.since).toBe('cursor-page-2');
      // Page 1 was hasMore=true: token and rebuilding flags must not have moved yet.
      expect(h.lifecycle.getSyncState('user-A')).toMatchObject({ syncToken: null, rebuilding: 1, generation: 2 });
      return ok(deltaPage({ items: [tender('T-2', 1)], hasMore: false, syncToken: 'tok-full' }));
    });
    const result = await h.coordinator.sync('manual');
    expect(result).toMatchObject({ ok: true, status: 'synced', pages: 2, itemsAccepted: 2 });
    expect(h.calls).toHaveLength(2);
    expect(observedAtRequest[0].state?.syncToken ?? null).toBeNull();
    const state = h.lifecycle.getSyncState('user-A')!;
    expect(state).toMatchObject({ syncToken: 'tok-full', rebuilding: 0, generation: 2, lastErrorCode: null });
    expect(state.lastFullSyncAt).toBe(h.scheduler.now());
    expect(h.lifecycle.listTenders('user-A').map((row) => row.id).sort()).toEqual(['T-1', 'T-2']);
    h.setHandler(async () => { throw new Error('unused'); });
    h.cleanup();
  });

  it('incremental page 2 failure keeps old token and merged rows; automatic retry replays from old token idempotently', async () => {
    const h = createHarness();
    await probeReady(h.probe, 'user-A');
    // Seed committed full cache.
    h.lifecycle.upsertTenderFromList('user-A', tender('T-1', 1));
    h.lifecycle.ensureSyncState('user-A');
    h.lifecycle.commitSyncToken('user-A', 'tok-old', { full: true });
    const genBefore = h.lifecycle.getSyncState('user-A')!.generation;

    let mode: 'fail' | 'succeed' = 'fail';
    h.setHandler(async (input) => {
      if (h.calls.length === 1) {
        expect(input.query?.since).toBe('tok-old');
      }
      if (mode === 'fail') {
        if (h.calls.length === 1) {
          return ok(deltaPage({
            items: [tender('T-1', 2, { title: '第 2 页前的更新' }), tender('T-2', 1)],
            nextCursor: 'inc-cursor-2',
            hasMore: true,
            syncToken: 'token-hasMore-must-not-persist',
          }));
        }
        expect(input.query?.since).toBe('inc-cursor-2');
        return fail('SERVICE_UNAVAILABLE', 503);
      }
      expect(input.query?.since).toBe('tok-old');
      // Retry from old token returns same rows; idempotent merge must not duplicate or downgrade.
      return ok(deltaPage({
        items: [tender('T-1', 2, { title: '第 2 页前的更新' }), tender('T-2', 1), tender('T-3', 1)],
        hasMore: false,
        syncToken: 'tok-next',
      }));
    });

    const failed = await h.coordinator.sync('manual');
    expect(failed).toMatchObject({ ok: false, status: 'offline_stale', errorCode: 'SERVICE_UNAVAILABLE' });
    expect(h.calls.map((call) => call.query.since)).toEqual(['tok-old', 'inc-cursor-2']);
    expect(h.lifecycle.getSyncState('user-A')).toMatchObject({ syncToken: 'tok-old', rebuilding: 0, generation: genBefore });
    // Partially merged rows remain visible (incremental failure does not clear cache).
    expect(h.lifecycle.getTender('user-A', 'T-1')).toMatchObject({ revision: 2, title: '第 2 页前的更新' });
    expect(h.lifecycle.getTender('user-A', 'T-2')).toMatchObject({ revision: 1 });
    expect(h.lifecycle.listTenders('user-A')).toHaveLength(2);
    expect(failed.retryScheduled).toBe(true);
    expect(h.scheduler.pending()).toBe(1);

    mode = 'succeed';
    const callsBeforeRetry = h.calls.length;
    await h.scheduler.advance(30_000);
    expect(h.calls.length).toBe(callsBeforeRetry + 1);
    expect(h.calls.at(-1)?.query.since).toBe('tok-old');
    expect(h.lifecycle.getSyncState('user-A')).toMatchObject({ syncToken: 'tok-next', rebuilding: 0 });
    expect(h.lifecycle.listTenders('user-A')).toHaveLength(3);
    expect(h.lifecycle.listTenders('user-A').find((row) => row.id === 'T-1')).toMatchObject({ revision: 2, title: '第 2 页前的更新' });
    expect(h.scheduler.pending()).toBe(0);
    h.cleanup();
  });

  it('first full sync clears old generation before the first request, hides partial rows while rebuilding, and restart clears partial with a new generation', async () => {
    const h = createHarness();
    await probeReady(h.probe, 'user-A');
    h.lifecycle.upsertTenderFromList('user-A', tender('T-old', 9, { title: '旧代缓存' }));
    h.lifecycle.ensureSyncState('user-A');
    h.lifecycle.commitSyncToken('user-A', 'tok-old', { full: true });
    h.lifecycle.upsertAnnotation('user-A', {
      id: 'N-1', tenderId: 'T-old', body: 'x', authorId: 'u', authorName: 'u', createdAt: 't', updatedAt: 't',
    });
    h.lifecycle.writeRemoved('user-A', { id: 'T-old', reason: 'deleted', revision: 10 });
    // Token missing/empty => next run is a first full sync (old committed rows must be cleared at start).
    h.lifecycle.database.prepare('UPDATE radar_sync_state SET sync_token = NULL WHERE account_key = ?').run('user-A');
    const genBefore = h.lifecycle.getSyncState('user-A')!.generation;
    const rawCount = (): number => (h.lifecycle.database.prepare('SELECT COUNT(*) AS n FROM radar_tender WHERE account_key = ?').get('user-A') as { n: number }).n;

    let phase: 'fail' | 'recover' = 'fail';
    const firstRequestSnapshots: Array<{ rawRows: number; annotations: number; removed: number; generation: number }> = [];
    h.setHandler(async (input, index) => {
      firstRequestSnapshots.push({
        rawRows: rawCount(),
        annotations: h.lifecycle.listAnnotations('user-A').length,
        removed: h.lifecycle.listRemoved('user-A').length,
        generation: h.lifecycle.getSyncState('user-A')!.generation,
      });
      if (phase === 'fail') {
        if (index === 0) {
          // Full sync defensive: even an abnormal removed entry is ignored while full.
          return ok(deltaPage({
            items: [tender('T-partial', 1)],
            removed: [{ id: 'T-partial', reason: 'deleted', revision: 1 }],
            nextCursor: 'full-cursor-2',
            hasMore: true,
          }));
        }
        return fail('INTERNAL_ERROR', 500);
      }
      return ok(deltaPage({ items: [tender('T-recovered', 1)], hasMore: false, syncToken: 'tok-new' }));
    });
    const failed = await h.coordinator.sync('manual');
    expect(failed.ok).toBe(false);
    expect(firstRequestSnapshots[0]).toEqual({ rawRows: 0, annotations: 0, removed: 0, generation: genBefore + 1 });
    expect(firstRequestSnapshots[1]).toMatchObject({ rawRows: 1, generation: genBefore + 1 });
    // Page 1 full: removed ignored, row exists raw but is invisible while rebuilding.
    expect(h.lifecycle.getSyncState('user-A')).toMatchObject({ rebuilding: 1, syncToken: null, generation: genBefore + 1, lastErrorCode: 'INTERNAL_ERROR' });
    expect(h.lifecycle.listTenders('user-A')).toEqual([]);
    expect(h.lifecycle.getTender('user-A', 'T-partial')).toBeUndefined();
    expect(rawCount()).toBe(1);
    expect(h.lifecycle.getRemoved('user-A', 'T-partial')).toBeUndefined();

    // Restart from rebuilding=1 -> new generation, clears partial row before request.
    phase = 'recover';
    const result = await h.coordinator.sync('manual');
    expect(result).toMatchObject({ ok: true, status: 'synced', itemsAccepted: 1 });
    const lastSnapshot = firstRequestSnapshots.at(-1)!;
    expect(lastSnapshot).toMatchObject({ rawRows: 0, generation: genBefore + 2 });
    expect(h.lifecycle.getSyncState('user-A')).toMatchObject({ rebuilding: 0, syncToken: 'tok-new', generation: genBefore + 2, lastErrorCode: null });
    expect(h.lifecycle.listTenders('user-A').map((row) => row.id)).toEqual(['T-recovered']);
    h.cleanup();
  });

  it('single all bucket: archived row arrives as an items update (archive_state archived), not as removed', async () => {
    const h = createHarness();
    await probeReady(h.probe, 'user-A');
    h.lifecycle.upsertTenderFromList('user-A', tender('T-1', 1));
    h.lifecycle.ensureSyncState('user-A');
    h.lifecycle.commitSyncToken('user-A', 'tok-1', { full: true });
    h.setHandler(async () => ok(deltaPage({
      items: [tender('T-1', 2, { archiveState: 'archived', archivedAt: '2026-12-25T00:00:00+08:00', archiveReason: 'manual' })],
      removed: [],
      hasMore: false,
      syncToken: 'tok-2',
    })));
    const result = await h.coordinator.sync('manual');
    expect(result).toMatchObject({ ok: true, status: 'synced', itemsAccepted: 1, removedApplied: 0 });
    expect(h.lifecycle.listRemoved('user-A')).toEqual([]);
    expect(h.lifecycle.getRemoved('user-A', 'T-1')).toBeUndefined();
    expect(h.lifecycle.getTender('user-A', 'T-1')).toMatchObject({
      archiveState: 'archived', archivedAt: '2026-12-25T00:00:00+08:00', archiveReason: 'manual', revision: 2, detailRevision: null,
    });
    expect(h.lifecycle.listTenders('user-A', { archiveState: 'all' }).map((row) => row.id)).toEqual(['T-1']);
    h.cleanup();
  });
});

describe('P1-1b SYNC_TOKEN_INVALID rebuild, 403/401 and account lifecycle', () => {
  it('delta 403 failure emits sync-status forbidden and revokes cache/bytes (delta path guard)', async () => {
    const clearBytes = vi.fn(async () => undefined);
    const h = createHarness({ clearAccountAttachmentBytes: clearBytes });
    await probeReady(h.probe, 'user-A');
    h.lifecycle.ensureSyncState('user-A');
    h.lifecycle.upsertTenderFromDetail('user-A', tender('T-1', 5));
    h.lifecycle.commitSyncToken('user-A', 'tok-old', { full: true });
    h.setHandler(async () => fail('FORBIDDEN', 403));
    const result = await h.coordinator.sync('manual');
    expect(result).toMatchObject({ ok: false, status: 'forbidden', errorCode: 'FORBIDDEN' });
    expect(h.lifecycle.listTenders('user-A')).toEqual([]);
    expect(h.lifecycle.getSyncState('user-A')).toMatchObject({ syncToken: null, lastErrorCode: 'FORBIDDEN' });
    const lastStatus = h.events.filter((event) => event.reason === 'sync-status').at(-1);
    expect(lastStatus).toMatchObject({ status: 'forbidden', errorCode: 'FORBIDDEN' });
    expect(h.calls.at(-1)?.aborted).toBe(false);
    // clearAccountAttachmentBytes hook is invoked through the forbidden revocation path.
    expect(clearBytes).toHaveBeenCalledWith('user-A', 'permission-revoked');
    expect(h.lifecycle.listAttachmentIndex('user-A')).toEqual([]);
    h.cleanup();
  });

  it('delta 304 keeps token/rows and only updates last_synced_at (no token/rebuilding/data mutation)', async () => {
    const h = createHarness();
    await probeReady(h.probe, 'user-A');
    h.lifecycle.upsertTenderFromList('user-A', tender('T-1', 1));
    h.lifecycle.ensureSyncState('user-A');
    h.lifecycle.commitSyncToken('user-A', 'tok-1', { full: true });
    const lastFull = h.lifecycle.getSyncState('user-A')?.lastFullSyncAt;
    await h.scheduler.advance(5000);
    h.setHandler(async () => ({ ok: true, status: 304, headers: {}, data: null }));
    const result = await h.coordinator.sync('manual');
    expect(result).toMatchObject({ ok: true, status: 'synced' });
    expect(h.calls).toHaveLength(1);
    expect(h.lifecycle.getSyncState('user-A')).toMatchObject({
      syncToken: 'tok-1', rebuilding: 0, lastSyncedAt: h.scheduler.now(), lastFullSyncAt: lastFull, lastErrorCode: null,
    });
    expect(h.lifecycle.listTenders('user-A')).toHaveLength(1);
    h.cleanup();
  });

  it('SYNC_TOKEN_INVALID does not loop old token, rebuilds once via first-full, clears metadata/index but keeps bytes and user data', async () => {
    const h = createHarness();
    await probeReady(h.probe, 'user-A');
    const agentData = createAgentData(h.base);
    const bytesPath = 'radar-cache/accounts/user-A/attachments/T-1/v0/a1.pdf';
    await agentData.write('tender-radar', bytesPath, Buffer.from([1, 2, 3]).toString('base64'), PRINCIPAL);
    await agentData.write('tender-radar', 'personal/store.json', '{"manual":[],"shared":[]}', PRINCIPAL);
    await agentData.write('tender-radar', 'personal/accounts/user-A/store.json', '{"manual":[],"overlays":{}}', PRINCIPAL);
    const beforeUserBytes = await agentData.read('tender-radar', 'personal/accounts/user-A/store.json', PRINCIPAL);
    h.lifecycle.upsertTenderFromList('user-A', tender('T-old', 1));
    h.lifecycle.ensureSyncState('user-A');
    h.lifecycle.commitSyncToken('user-A', 'tok-stale', { full: true });
    h.lifecycle.upsertAnnotation('user-A', {
      id: 'N-1', tenderId: 'T-old', body: 'b', authorId: 'u', authorName: 'u', createdAt: 't', updatedAt: 't',
    });
    h.lifecycle.writeRemoved('user-A', { id: 'T-old', reason: 'deleted', revision: 2 });
    h.lifecycle.upsertAttachmentIndex('user-A', {
      tenderId: 'T-1', attachmentId: 'a1', attachmentsVersion: 0, path: bytesPath, name: 'a1.pdf',
      contentType: 'application/pdf', sizeBytes: 3, downloadedAt: 1, lastAccessAt: 1, superseded: 0, archivedOwner: 0,
    });
    const genBefore = h.lifecycle.getSyncState('user-A')!.generation;

    h.setHandler(async (input, index) => {
      if (index === 0) {
        expect(input.query?.since).toBe('tok-stale');
        return fail('SYNC_TOKEN_INVALID', 400);
      }
      // Rebuild first full: no since; never old token again.
      expect(input.query?.since).toBeUndefined();
      return ok(deltaPage({ items: [tender('T-new', 1)], hasMore: false, syncToken: 'tok-after-rebuild' }));
    });
    const result = await h.coordinator.sync('manual');
    expect(result).toMatchObject({ ok: true, status: 'synced' });
    expect(h.calls).toHaveLength(2);
    expect(h.calls.filter((call) => call.query.since === 'tok-stale')).toHaveLength(1);
    const state = h.lifecycle.getSyncState('user-A')!;
    expect(state).toMatchObject({ syncToken: 'tok-after-rebuild', rebuilding: 0, generation: genBefore + 1, lastErrorCode: null });
    expect(h.lifecycle.listTenders('user-A').map((row) => row.id)).toEqual(['T-new']);
    expect(h.lifecycle.listAnnotations('user-A')).toEqual([]);
    expect(h.lifecycle.listRemoved('user-A')).toEqual([]);
    expect(h.lifecycle.listAttachmentIndex('user-A')).toEqual([]);
    // Attachment BYTES are kept for re-hit/quota cleanup; user buckets untouched.
    expect(await agentData.read('tender-radar', bytesPath, PRINCIPAL)).toMatchObject({ ok: true });
    expect(await agentData.read('tender-radar', 'personal/accounts/user-A/store.json', PRINCIPAL)).toEqual(beforeUserBytes);
    expect(await agentData.read('tender-radar', 'personal/store.json', PRINCIPAL)).toMatchObject({ ok: true });
    h.cleanup();
  });

  it('SYNC_TOKEN_INVALID rebuild failure auto-retries <=2 (30s/2min) with first-full only and never reuses old token', async () => {
    const h = createHarness();
    await probeReady(h.probe, 'user-A');
    h.lifecycle.ensureSyncState('user-A');
    h.lifecycle.commitSyncToken('user-A', 'tok-stale', { full: true });
    h.setHandler(async (input, index) => {
      if (index === 0) {
        expect(input.query?.since).toBe('tok-stale');
        return fail('SYNC_TOKEN_INVALID', 400);
      }
      expect(input.query?.since).toBeUndefined();
      return fail('INTERNAL_ERROR', 500);
    });
    const started = await h.coordinator.sync('manual');
    expect(started).toMatchObject({ ok: false, status: 'rebuilding', errorCode: 'INTERNAL_ERROR', retryScheduled: true });
    expect(h.calls).toHaveLength(2);
    await h.scheduler.advance(30_000);
    expect(h.calls).toHaveLength(3);
    await h.scheduler.advance(120_000);
    expect(h.calls).toHaveLength(4);
    await h.scheduler.advance(120_000);
    // Total rebuild HTTP = 3 (initial full + 2 retries); old token used exactly once before rebuild.
    expect(h.calls).toHaveLength(4);
    expect(h.calls.filter((call) => call.query.since === 'tok-stale')).toHaveLength(1);
    expect(h.calls.slice(1).every((call) => call.query.since === undefined)).toBe(true);
    expect(h.lifecycle.getSyncState('user-A')).toMatchObject({ rebuilding: 1, syncToken: null });
    expect(h.scheduler.delays()).toEqual([30_000, 120_000]);
    h.cleanup();
  });

  it('403 read GET (FORBIDDEN/ACCESS_DISABLED) revokes cache/bytes/token and marks forbidden; write 403 leaves cache/token untouched', async () => {
    const base = tempDir('radar-p1-1b-forbidden-');
    const scheduler = createFakeScheduler();
    const lifecycle = new RadarLifecycleService({ dataDir: base, now: scheduler.now });
    const probe = new RadarCapabilityProbe({ now: scheduler.now });
    await probeReady(probe, 'user-A');
    const agentData = createAgentData(base);
    const attachments = new TenderRadarAttachmentCache({
      agentData, lifecycle, now: scheduler.now,
      resolveAccount: () => ({ state: 'confirmed', accountKey: 'user-A' }),
    });
    const coordinator = new RadarSyncCoordinator({
      lifecycle,
      capabilities: probe,
      resolveAccount: () => ({ state: 'confirmed', accountKey: 'user-A' }),
      request: async () => ok(deltaPage({ items: [], syncToken: 'tok' })),
      scheduler,
      now: scheduler.now,
      clearAccountAttachmentBytes: async (accountKey, reason) => {
        await attachments.clearAccountAttachments(accountKey, PRINCIPAL, reason);
      },
    });
    const seed = async () => {
      lifecycle.ensureSyncState('user-A');
      lifecycle.upsertTenderFromDetail('user-A', tender('T-1', 5));
      lifecycle.upsertTenderFromList('user-A', tender('T-2', 1));
      lifecycle.upsertAnnotation('user-A', {
        id: 'N-1', tenderId: 'T-1', body: 'b', authorId: 'u', authorName: 'u', createdAt: 't', updatedAt: 't',
      });
      lifecycle.writeRemoved('user-A', { id: 'T-2', reason: 'deleted', revision: 1 });
      lifecycle.commitSyncToken('user-A', 'tok-before-forbidden', { full: true });
      await attachments.writeAttachment(PRINCIPAL, { id: 'T-1', version: 1, attachmentsVersion: 0 }, 'a1', 'a.pdf', new Uint8Array([1, 2, 3]));
    };

    await seed();
    const bytes = 'radar-cache/accounts/user-A/attachments/T-1/v0/a1.pdf';
    expect(await agentData.read('tender-radar', bytes, PRINCIPAL)).toMatchObject({ ok: true });
    await coordinator.handleReadForbidden('user-A', 'FORBIDDEN');
    expect(lifecycle.listTenders('user-A')).toEqual([]);
    expect(lifecycle.listAnnotations('user-A')).toEqual([]);
    expect(lifecycle.listRemoved('user-A')).toEqual([]);
    expect(lifecycle.listAttachmentIndex('user-A')).toEqual([]);
    expect(await agentData.read('tender-radar', bytes, PRINCIPAL)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(lifecycle.getSyncState('user-A')).toMatchObject({
      syncToken: null, rebuilding: 0, lastErrorCode: 'FORBIDDEN',
    });
    expect(coordinator.getStatus()).toMatchObject({ status: 'forbidden', errorCode: 'FORBIDDEN' });

    // Recovery after permission restored: no token -> first full (since omitted).
    const calls: Array<Record<string, unknown>> = [];
    const recover = new RadarSyncCoordinator({
      lifecycle,
      capabilities: probe,
      resolveAccount: () => ({ state: 'confirmed', accountKey: 'user-A' }),
      request: async (input) => {
        calls.push({ ...(input.query ?? {}) });
        return ok(deltaPage({ items: [tender('T-1', 6)], hasMore: false, syncToken: 'tok-recovered' }));
      },
      scheduler,
      now: scheduler.now,
    });
    expect(await recover.sync('manual')).toMatchObject({ ok: true, status: 'synced' });
    expect(calls[0].since).toBeUndefined();
    expect(lifecycle.getSyncState('user-A')).toMatchObject({ syncToken: 'tok-recovered', lastErrorCode: null });
    recover.dispose();

    // ACCESS_DISABLED uses the same revocation branch with raw code recorded.
    await seed();
    await coordinator.handleReadForbidden('user-A', 'ACCESS_DISABLED');
    expect(lifecycle.getSyncState('user-A')).toMatchObject({ syncToken: null, lastErrorCode: 'ACCESS_DISABLED' });
    expect(coordinator.getStatus().status).toBe('forbidden');

    // 401: status auth_required, no auto-retry, cache/token kept.
    await seed();
    let authCalls = 0;
    const authCoordinator = new RadarSyncCoordinator({
      lifecycle,
      capabilities: probe,
      resolveAccount: () => ({ state: 'confirmed', accountKey: 'user-A' }),
      request: async () => { authCalls += 1; return fail('AUTHENTICATION_REQUIRED', 401); },
      scheduler,
      now: scheduler.now,
    });
    const authResult = await authCoordinator.sync('manual');
    expect(authResult).toMatchObject({ ok: false, status: 'auth_required', errorCode: 'AUTHENTICATION_REQUIRED', retryScheduled: false });
    expect(authCalls).toBe(1);
    expect(scheduler.pending()).toBe(0);
    expect(lifecycle.getSyncState('user-A')).toMatchObject({ syncToken: 'tok-before-forbidden', lastErrorCode: 'AUTHENTICATION_REQUIRED' });
    expect(lifecycle.listTenders('user-A')).toHaveLength(2);
    // Automatic trigger does not retry auth_required.
    expect(await authCoordinator.sync('timer')).toMatchObject({ skipped: 'auth_required' });
    expect(authCalls).toBe(1);
    authCoordinator.dispose();
    coordinator.dispose();
    lifecycle.close();
  });

  it('logout aborts in-flight sync and clears cloud cache/sync state via account-change cleanup', async () => {
    const h = createHarness();
    await probeReady(h.probe, 'user-A');
    h.lifecycle.upsertTenderFromList('user-A', tender('T-A', 1));
    h.lifecycle.ensureSyncState('user-A');
    h.lifecycle.commitSyncToken('user-A', 'tok-A', { full: true });
    let release: ((value: RadarSyncRequestResult) => void) | undefined;
    h.setHandler(() => new Promise<RadarSyncRequestResult>((resolve) => { release = resolve; }));
    const pending = h.coordinator.sync('manual');
    await flushMicrotasks();
    expect(h.calls).toHaveLength(1);
    await handleRadarAccountChange({
      lifecycle: h.lifecycle,
      capabilities: h.probe,
      syncCoordinator: h.coordinator,
    }, { reason: 'logout', previousAccountKey: 'user-A', state: 'local' });
    expect(h.calls[0].aborted).toBe(true);
    expect(h.lifecycle.getSyncState('user-A')).toBeUndefined();
    expect(h.lifecycle.listTenders('user-A')).toEqual([]);
    release?.(ok(deltaPage({ items: [tender('T-late', 1)], hasMore: false, syncToken: 'tok-late' })));
    expect(await pending).toMatchObject({ skipped: 'aborted' });
    expect(h.lifecycle.getTender('user-A', 'T-late')).toBeUndefined();
    h.cleanup();
  });

  it('account switch abort in-flight sync (epoch) and clears old cloud cache; late result never writes; unconfirmed sends no delta/writes no DB', async () => {
    const h = createHarness();
    await probeReady(h.probe, 'user-A');
    h.lifecycle.upsertTenderFromList('user-A', tender('T-A', 1));
    h.lifecycle.ensureSyncState('user-A');
    h.lifecycle.commitSyncToken('user-A', 'tok-A', { full: true });

    let resolveLate: ((value: RadarSyncRequestResult) => void) | undefined;
    h.setHandler(() => new Promise<RadarSyncRequestResult>((resolve) => { resolveLate = resolve; }));
    const pending = h.coordinator.sync('manual');
    await flushMicrotasks();
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].aborted).toBe(false);

    await handleRadarAccountChange({
      lifecycle: h.lifecycle,
      capabilities: h.probe,
      syncCoordinator: h.coordinator,
    }, {
      reason: 'login',
      previousAccountKey: 'user-A',
      nextAccountKey: 'user-B',
      state: 'confirmed',
    });
    expect(h.calls[0].aborted).toBe(true);
    expect(h.lifecycle.getTender('user-A', 'T-A')).toBeUndefined();
    expect(h.lifecycle.getSyncState('user-A')).toBeUndefined();

    // Even if the old request resolves after cleanup, its epoch is stale and must write nothing.
    resolveLate?.(ok(deltaPage({ items: [tender('T-ghost', 1)], hasMore: false, syncToken: 'tok-ghost' })));
    await flushMicrotasks();
    const aborted = await pending;
    expect(aborted.skipped).toBe('aborted');
    expect(h.lifecycle.getTender('user-A', 'T-ghost')).toBeUndefined();
    expect(h.lifecycle.getSyncState('user-A')).toBeUndefined();

    // Unconfirmed identity: no delta request, no DB writes.
    h.setResolution({ state: 'unconfirmed' });
    const callsBefore = h.calls.length;
    const unconfirmed = await h.coordinator.sync('manual');
    expect(unconfirmed).toMatchObject({ ok: false, skipped: 'identity_unconfirmed', status: 'identity_unconfirmed' });
    expect(h.calls.length).toBe(callsBefore);
    expect(h.lifecycle.getSyncState('user-B')).toBeUndefined();
    h.cleanup();
  });
});

describe('P1-1b removed handling matrix', () => {
  it('unknown removed ignored; stale ignored; deleted/excluded clear attachment bytes+index+annotations; band_reject hides; archived/unarchived move; item restore clears tombstone+hidden', async () => {
    const base = tempDir('radar-p1-1b-removed-');
    const scheduler = createFakeScheduler();
    const lifecycle = new RadarLifecycleService({ dataDir: base, now: scheduler.now });
    const probe = new RadarCapabilityProbe({ now: scheduler.now });
    await probeReady(probe, 'user-A');
    const agentData = createAgentData(base);
    const attachments = new TenderRadarAttachmentCache({
      agentData, lifecycle, now: scheduler.now,
      resolveAccount: () => ({ state: 'confirmed', accountKey: 'user-A' }),
    });
    lifecycle.setAttachmentCleanupHook(async (accountKey, tenderId, reason) => {
      const result = await attachments.clearTenderAttachments(accountKey, tenderId, PRINCIPAL, reason);
      return result;
    });
    const coordinator = new RadarSyncCoordinator({
      lifecycle,
      capabilities: probe,
      resolveAccount: () => ({ state: 'confirmed', accountKey: 'user-A' }),
      request: async () => ok(deltaPage({ items: [], syncToken: 'tok' })),
      scheduler,
      now: scheduler.now,
    });

    const rows = [
      tender('T-del', 2, { title: '待删除商机' }),
      tender('T-exc', 2, { title: '待排除商机' }),
      tender('T-arch', 2, { title: '将归档商机' }),
      tender('T-unarch', 2, { title: '将恢复商机', archiveState: 'archived', archivedAt: '2026-12-01T00:00:00+08:00', archiveReason: 'manual' }),
      tender('T-band', 2, { title: '将不推荐商机' }),
      tender('T-unknown', 2, { title: '未知原因商机' }),
      tender('T-stale', 3, { title: '新版本商机' }),
      tender('T-recover', 4, { title: '被隐藏后恢复' }),
    ];
    for (const row of rows) lifecycle.upsertTenderFromList('user-A', row);
    lifecycle.ensureSyncState('user-A');
    lifecycle.commitSyncToken('user-A', 'tok-1', { full: true });
    // Pre-hide T-recover as band_reject with a tombstone so item restore can clear it.
    lifecycle.writeRemoved('user-A', { id: 'T-recover', reason: 'band_reject', revision: 4 });
    lifecycle.database.prepare('UPDATE radar_tender SET hidden = 1, hidden_reason = ? WHERE account_key = ? AND id = ?')
      .run('band_reject', 'user-A', 'T-recover');
    // Make T-stale row revision 5 so removed revision 4 is stale.
    lifecycle.upsertTenderFromList('user-A', tender('T-stale', 5, { title: '新版本商机' }));

    // Annotations + attachment bytes for deleted/excluded/band_reject.
    for (const tenderId of ['T-del', 'T-exc', 'T-band']) {
      lifecycle.upsertAnnotation('user-A', {
        id: `N-${tenderId}`, tenderId, body: 'b', authorId: 'u', authorName: 'u', createdAt: 't', updatedAt: 't',
      });
      await attachments.writeAttachment(PRINCIPAL, { id: tenderId, version: 1, attachmentsVersion: 0 }, 'a1', 'a.pdf', new Uint8Array([1, 2, 3]));
    }
    // Pre-seed attachment + annotation for an id that is NOT in radar_tender/tombstones:
    // an unknown-id removed entry must not clear any of them.
    lifecycle.upsertAnnotation('user-A', {
      id: 'N-never-cached', tenderId: 'T-never-cached', body: 'keep', authorId: 'u', authorName: 'u', createdAt: 't', updatedAt: 't',
    });
    await attachments.writeAttachment(PRINCIPAL, { id: 'T-never-cached', version: 1, attachmentsVersion: 0 }, 'a1', 'a.pdf', new Uint8Array([9]));
    const bytesPath = (id: string) => `radar-cache/accounts/user-A/attachments/${id}/v0/a1.pdf`;

    const removedTick: number[] = [];
    const events: RadarCacheChangedEvent[] = [];
    lifecycle.onCacheChanged((event) => events.push(event));
    let removedCountInSnapshot = 0;
    lifecycle.onCacheChanged((event) => {
      if (event.reason === 'tender-removed') removedCountInSnapshot += 1;
    });

    let appliedPage = false;
    const coordinator2 = new RadarSyncCoordinator({
      lifecycle,
      capabilities: probe,
      resolveAccount: () => ({ state: 'confirmed', accountKey: 'user-A' }),
      request: async () => {
        appliedPage = true;
        return ok(deltaPage({
          items: [tender('T-recover', 5, { title: '恢复后的商机' })],
          removed: [
            { id: 'T-never-cached', reason: 'deleted', revision: 10 },
            { id: 'T-stale', reason: 'deleted', revision: 4 },
            { id: 'T-del', reason: 'deleted', revision: 3 },
            { id: 'T-exc', reason: 'excluded', revision: 3 },
            { id: 'T-arch', reason: 'archived', revision: 3 },
            { id: 'T-unarch', reason: 'unarchived', revision: 3 },
            { id: 'T-band', reason: 'band_reject', revision: 3 },
            { id: 'T-unknown', reason: 'mystery-new-reason', revision: 3 },
          ],
          hasMore: false,
          syncToken: 'tok-2',
        }));
      },
      scheduler,
      now: scheduler.now,
    });
    const result = await coordinator2.sync('manual');
    expect(appliedPage).toBe(true);
    expect(result).toMatchObject({ ok: true, status: 'synced', removedApplied: 6, removedIgnored: 2 });
    await lifecycle.whenAttachmentCleanupsSettled();

    // Unknown id: no tombstone, no count, no cleanup (pre-seeded attachment/annotation survive).
    expect(lifecycle.getRemoved('user-A', 'T-never-cached')).toBeUndefined();
    expect(lifecycle.listAnnotations('user-A', 'T-never-cached')).toHaveLength(1);
    expect(lifecycle.listAttachmentIndex('user-A', 'T-never-cached')).toHaveLength(1);
    expect(await agentData.read('tender-radar', bytesPath('T-never-cached'), PRINCIPAL)).toMatchObject({ ok: true });
    // Stale removed ignored; newer row remains.
    expect(lifecycle.getRemoved('user-A', 'T-stale')).toBeUndefined();
    expect(lifecycle.getTender('user-A', 'T-stale')).toMatchObject({ revision: 5 });
    // deleted/excluded: row gone, tombstone with last_title, annotation cache cleared, bytes+index cleared.
    for (const [id, reason, title] of [['T-del', 'deleted', '待删除商机'], ['T-exc', 'excluded', '待排除商机']] as const) {
      expect(lifecycle.getTender('user-A', id)).toBeUndefined();
      expect(lifecycle.getRemoved('user-A', id)).toMatchObject({ reason, lastTitle: title, revision: 3 });
      expect(lifecycle.listAnnotations('user-A', id)).toEqual([]);
      expect(lifecycle.listAttachmentIndex('user-A', id)).toEqual([]);
      expect(await agentData.read('tender-radar', bytesPath(id), PRINCIPAL)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    }
    // archived: row kept, archive_state changed, removed note recorded, attachments kept.
    expect(lifecycle.getTender('user-A', 'T-arch')).toMatchObject({ archiveState: 'archived', revision: 2 });
    expect(lifecycle.getRemoved('user-A', 'T-arch')).toMatchObject({ reason: 'archived' });
    // unarchived: state active, removed record cleared.
    expect(lifecycle.getTender('user-A', 'T-unarch')).toMatchObject({ archiveState: 'active' });
    expect(lifecycle.getRemoved('user-A', 'T-unarch')).toBeUndefined();
    // band_reject: hidden but payload/attachments retained; default list hides it.
    const band = lifecycle.getTender('user-A', 'T-band');
    expect(band).toMatchObject({ hidden: 1, hiddenReason: 'band_reject', revision: 2 });
    expect(lifecycle.getRemoved('user-A', 'T-band')).toMatchObject({ reason: 'band_reject' });
    expect(lifecycle.listAttachmentIndex('user-A', 'T-band')).toHaveLength(1);
    expect(await agentData.read('tender-radar', bytesPath('T-band'), PRINCIPAL)).toMatchObject({ ok: true });
    expect(lifecycle.listTenders('user-A').some((row) => row.id === 'T-band')).toBe(false);
    // unknown reason with cached row: hidden + tombstone unknown, payload kept.
    const unknownRow = lifecycle.getTender('user-A', 'T-unknown');
    expect(unknownRow).toMatchObject({ hidden: 1, hiddenReason: 'unknown', revision: 2 });
    expect(lifecycle.getRemoved('user-A', 'T-unknown')).toMatchObject({ reason: 'unknown' });
    // items restore cleared tombstone+hidden.
    expect(lifecycle.getTender('user-A', 'T-recover')).toMatchObject({ hidden: 0, hiddenReason: null, revision: 5, title: '恢复后的商机' });
    expect(lifecycle.getRemoved('user-A', 'T-recover')).toBeUndefined();
    expect(lifecycle.listTenders('user-A').some((row) => row.id === 'T-recover')).toBe(true);
    expect(removedTick).toEqual([]);
    expect(removedCountInSnapshot).toBeGreaterThan(0);
    coordinator2.dispose();
    coordinator.dispose();
    lifecycle.close();
  });
});

describe('P1-1b capability gating, legacy and unconfirmed', () => {
  it('legacy, delta=false and capability_unknown send no /delta and write no sync state; cached rows are untouched', async () => {
    // legacy (missing capabilities on /v1/me)
    const legacy = createHarness();
    legacy.lifecycle.upsertTenderFromList('user-A', tender('T-legacy', 1));
    await probeLegacy(legacy.probe, 'user-A');
    const legacyResult = await legacy.coordinator.sync('manual');
    expect(legacyResult).toMatchObject({ skipped: 'legacy', status: 'legacy' });
    expect(legacy.calls).toHaveLength(0);
    expect(legacy.lifecycle.getSyncState('user-A')).toBeUndefined();
    expect(legacy.lifecycle.listTenders('user-A').map((row) => row.id)).toEqual(['T-legacy']);
    legacy.cleanup();

    // capabilities object present but delta=false: per-bit gating, not legacy package, still no /delta.
    const deltaFalse = createHarness();
    deltaFalse.lifecycle.upsertTenderFromList('user-A', tender('T-delta-false', 1));
    await probeReady(deltaFalse.probe, 'user-A', { lifecycle: true, delta: false, annotations: true, writeIdempotency: true });
    const deltaFalseResult = await deltaFalse.coordinator.sync('manual');
    expect(deltaFalseResult).toMatchObject({ skipped: 'legacy', status: 'legacy' });
    expect(deltaFalse.calls).toHaveLength(0);
    expect(deltaFalse.lifecycle.getSyncState('user-A')).toBeUndefined();
    expect(deltaFalse.lifecycle.listTenders('user-A').map((row) => row.id)).toEqual(['T-delta-false']);
    deltaFalse.cleanup();

    // capability_unknown: never probed / network failed => no request, no state.
    const unknown = createHarness();
    const unknownResult = await unknown.coordinator.sync('manual');
    expect(unknownResult).toMatchObject({ skipped: 'capability_unknown', status: 'capability_unknown' });
    expect(unknown.calls).toHaveLength(0);
    expect(unknown.lifecycle.getSyncState('user-A')).toBeUndefined();
    unknown.cleanup();

    // Old server /delta JSON 404 stub is never requested (legacy list path stays; no rows deleted).
    const oldServer = createHarness();
    oldServer.lifecycle.upsertTenderFromList('user-A', tender('T-old-server', 1));
    await probeLegacy(oldServer.probe, 'user-A');
    oldServer.setHandler(async () => ({ ok: false, status: 404, error: { code: 'NOT_FOUND', message: 'route /v1/tenders/delta not found' } }));
    await oldServer.coordinator.sync('manual');
    expect(oldServer.calls).toHaveLength(0);
    expect(oldServer.lifecycle.listTenders('user-A')).toHaveLength(1);
    oldServer.cleanup();
  });
});

describe('P1-1b retry budgets, triggers, single-flight, MAX_PAGES and status broadcast', () => {
  it('incremental failure budget: transport 1 HTTP per failure, coordinator <=3 retries (30s/2min/10min), total <=4 HTTP; 5xx keeps cache rows', async () => {
    const h = createHarness();
    await probeReady(h.probe, 'user-A');
    h.lifecycle.upsertTenderFromList('user-A', tender('T-1', 1));
    h.lifecycle.upsertTenderFromList('user-A', tender('T-2', 1));
    h.lifecycle.ensureSyncState('user-A');
    h.lifecycle.commitSyncToken('user-A', 'tok-1', { full: true });
    h.setHandler(async () => fail('SERVICE_UNAVAILABLE', 503));

    const first = await h.coordinator.sync('manual');
    expect(first).toMatchObject({ ok: false, status: 'offline_stale', errorCode: 'SERVICE_UNAVAILABLE', retryScheduled: true });
    expect(h.calls).toHaveLength(1);
    // 5xx keeps cached rows (never falls back to manual-only / empty).
    expect(h.lifecycle.listTenders('user-A')).toHaveLength(2);
    expect(h.coordinator.getStatus()).toMatchObject({ status: 'offline_stale', errorCode: 'SERVICE_UNAVAILABLE', lastSyncedAt: h.lifecycle.getSyncState('user-A')?.lastSyncedAt });
    expect(h.events.filter((event) => event.reason === 'sync-status').at(-1)).toMatchObject({ status: 'offline_stale', errorCode: 'SERVICE_UNAVAILABLE' });

    await h.scheduler.advance(30_000);
    expect(h.calls).toHaveLength(2);
    await h.scheduler.advance(120_000);
    expect(h.calls).toHaveLength(3);
    await h.scheduler.advance(600_000);
    expect(h.calls).toHaveLength(4);
    await h.scheduler.advance(600_000);
    expect(h.calls).toHaveLength(4);
    expect(h.scheduler.pending()).toBe(0);
    expect(h.scheduler.delays()).toEqual([30_000, 120_000, 600_000]);
    h.cleanup();
  });

  it('rebuild failure budget <=2 retries (30s/2min) total <=3 HTTP; token never written; rebuilding stays 1; 429 honors retryAfterMs', async () => {
    const h = createHarness();
    await probeReady(h.probe, 'user-A');
    h.setHandler(async () => fail('INTERNAL_ERROR', 500));
    const first = await h.coordinator.sync('manual');
    expect(first).toMatchObject({ ok: false, status: 'rebuilding', errorCode: 'INTERNAL_ERROR', retryScheduled: true });
    expect(h.calls).toHaveLength(1);
    expect(h.lifecycle.getSyncState('user-A')).toMatchObject({ rebuilding: 1, syncToken: null, lastErrorCode: 'INTERNAL_ERROR' });
    await h.scheduler.advance(30_000);
    expect(h.calls).toHaveLength(2);
    await h.scheduler.advance(120_000);
    expect(h.calls).toHaveLength(3);
    await h.scheduler.advance(120_000);
    expect(h.calls).toHaveLength(3);
    expect(h.scheduler.pending()).toBe(0);
    expect(h.scheduler.delays()).toEqual([30_000, 120_000]);
    expect(h.lifecycle.getSyncState('user-A')).toMatchObject({ rebuilding: 1, syncToken: null });
    h.cleanup();

    // 429 rate_limited respects retryAfterMs delay.
    const rate = createHarness();
    await probeReady(rate.probe, 'user-A');
    rate.lifecycle.ensureSyncState('user-A');
    rate.lifecycle.commitSyncToken('user-A', 'tok-1', { full: true });
    rate.setHandler(async () => fail('RATE_LIMITED', 429, { retryAfterMs: 7_000 }));
    const rateResult = await rate.coordinator.sync('manual');
    expect(rateResult).toMatchObject({ ok: false, status: 'rate_limited', retryAfterMs: 7_000, retryScheduled: true });
    expect(rate.scheduler.delays()).toEqual([7_000]);
    expect(rate.lifecycle.getSyncState('user-A')).toMatchObject({ syncToken: 'tok-1', lastErrorCode: 'RATE_LIMITED' });
    rate.cleanup();
  });

  it('timer pauses during offline/5xx backoff, does not reset N6 budget and total sync HTTP stays <=4', async () => {
    const h = createHarness();
    await probeReady(h.probe, 'user-A');
    h.lifecycle.ensureSyncState('user-A');
    h.lifecycle.commitSyncToken('user-A', 'tok-1', { full: true });
    h.setHandler(async () => fail('SERVICE_UNAVAILABLE', 503));
    const stop = h.coordinator.startPeriodicTimer(300_000);
    const first = await h.coordinator.sync('manual');
    expect(first).toMatchObject({ ok: false, status: 'offline_stale', retryScheduled: true });
    expect(h.calls).toHaveLength(1);
    await h.scheduler.advance(30_000);
    expect(h.calls).toHaveLength(2);
    await h.scheduler.advance(120_000);
    expect(h.calls).toHaveLength(3);
    // 5min periodic tick fires while in exhausted backoff: must not send a fresh delta or reset attempts.
    await h.scheduler.advance(300_000);
    expect(h.calls).toHaveLength(3);
    expect(await h.coordinator.sync('timer')).toMatchObject({ skipped: 'backoff' });
    expect(h.calls).toHaveLength(3);
    // Third scheduled retry -> total 4 HTTP; subsequent 5min/10min ticks remain skipped.
    await h.scheduler.advance(300_000);
    expect(h.calls).toHaveLength(4);
    await h.scheduler.advance(600_000);
    await h.scheduler.advance(600_000);
    expect(h.calls).toHaveLength(4);
    stop();
    expect(await h.coordinator.sync('timer')).toMatchObject({ skipped: 'backoff' });
    h.cleanup();
  });

  it('online recovery: stale online bypasses cooldown and resets backoff; fresh online preserves pending retry timer', async () => {
    const h = createHarness();
    await probeReady(h.probe, 'user-A');
    h.lifecycle.ensureSyncState('user-A');
    h.lifecycle.commitSyncToken('user-A', 'tok-1', { full: true });
    await h.scheduler.advance(120_000); // last sync is stale (>60s)
    let mode: 'fail' | 'succeed' = 'fail';
    h.setHandler(async () => mode === 'fail'
      ? fail('SERVICE_UNAVAILABLE', 503)
      : ok(deltaPage({ items: [tender('T-1', 1)], hasMore: false, syncToken: 'tok-2' })));
    const failed = await h.coordinator.sync('manual');
    expect(failed).toMatchObject({ ok: false, retryScheduled: true });
    expect(h.calls).toHaveLength(1);
    // 10s after failure (inside 30s cooldown): stale online must trigger immediately and reset backoff.
    await h.scheduler.advance(10_000);
    mode = 'succeed';
    const online = await h.coordinator.notifyOnline();
    expect(online).toMatchObject({ ok: true, status: 'synced' });
    expect(h.calls).toHaveLength(2);
    expect(h.scheduler.pending()).toBe(0);
    expect(h.lifecycle.getSyncState('user-A')).toMatchObject({ syncToken: 'tok-2', lastErrorCode: null });
    h.cleanup();

    // Fresh (non-stale) online is skipped but must keep the pending retry timer/state alive.
    const f = createHarness();
    await probeReady(f.probe, 'user-A');
    f.lifecycle.ensureSyncState('user-A');
    f.lifecycle.commitSyncToken('user-A', 'tok-1', { full: true });
    f.setHandler(async (_input, index) => index === 0
      ? fail('SERVICE_UNAVAILABLE', 503)
      : ok(deltaPage({ items: [], hasMore: false, syncToken: 'tok-2' })));
    await f.coordinator.sync('manual');
    await f.scheduler.advance(10_000);
    expect(await f.coordinator.notifyOnline()).toMatchObject({ skipped: 'fresh' });
    expect(f.scheduler.pending()).toBe(1);
    expect(f.calls).toHaveLength(1);
    await f.scheduler.advance(20_000);
    expect(f.calls).toHaveLength(2);
    expect(f.lifecycle.getSyncState('user-A')).toMatchObject({ syncToken: 'tok-2' });
    f.cleanup();
  });

  it('timer is skipped while rebuilding=1; capability_unknown manual/foreground re-probe /v1/me while timer does not; /v1/me 403 stays capability_unknown with zero delta', async () => {
    const rebuildHarness = createHarness();
    await probeReady(rebuildHarness.probe, 'user-A');
    rebuildHarness.lifecycle.ensureSyncState('user-A');
    rebuildHarness.lifecycle.beginFullSync('user-A');
    rebuildHarness.setHandler(async () => ok(deltaPage({ items: [], hasMore: false, syncToken: 'tok-rebuild' })));
    expect(await rebuildHarness.coordinator.sync('timer')).toMatchObject({ skipped: 'rebuilding' });
    expect(rebuildHarness.calls).toHaveLength(0);
    rebuildHarness.cleanup();

    let probeMode: 'forbidden' | 'ready' = 'forbidden';
    let reprobes = 0;
    const ref: { current?: ReturnType<typeof createHarness> } = {};
    const h = createHarness({
      reprobeCapabilities: async (accountKey) => {
        reprobes += 1;
        const fetchImpl = (async () => probeMode === 'ready'
          ? jsonResponse({ userId: accountKey, capabilities: ALL_TRUE })
          : jsonResponse({ error: { code: 'FORBIDDEN', message: 'no radar' } }, 403)) as unknown as typeof fetch;
        await ref.current!.probe.probe({ accountKey, baseUrl: 'https://radar.example', token: FIXTURE_TOKEN, fetchImpl });
      },
    });
    ref.current = h;
    h.setHandler(async () => ok(deltaPage({ items: [tender('T-1', 1)], hasMore: false, syncToken: 'tok-1' })));
    expect(await h.coordinator.sync('timer')).toMatchObject({ skipped: 'capability_unknown' });
    expect(reprobes).toBe(0);
    expect(await h.coordinator.sync('manual')).toMatchObject({ skipped: 'capability_unknown' });
    expect(reprobes).toBe(1);
    expect(h.probe.snapshot('user-A')).toMatchObject({ state: 'capability_unknown', legacy: false, confirmed: false });
    expect(h.calls).toHaveLength(0);
    expect(h.lifecycle.getSyncState('user-A')).toBeUndefined();
    probeMode = 'ready';
    expect(await h.coordinator.sync('foreground')).toMatchObject({ ok: true, status: 'synced' });
    expect(reprobes).toBe(2);
    expect(h.calls).toHaveLength(1);
    h.cleanup();
  });

  it('clicking refresh N times while in-flight joins the same Promise: strictly 1 delta request; next manual sends +1', async () => {
    const h = createHarness();
    await probeReady(h.probe, 'user-A');
    let release: (() => void) | undefined;
    h.setHandler(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return ok(deltaPage({ items: [], hasMore: false, syncToken: 'tok-1' }));
    });
    const promises = Array.from({ length: 5 }, () => h.coordinator.sync('manual'));
    await flushMicrotasks();
    expect(h.calls).toHaveLength(1);
    release?.();
    const results = await Promise.all(promises);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(h.calls).toHaveLength(1);
    // After completion a new manual refresh issues exactly 1 new request.
    h.setHandler(async () => ok(deltaPage({ items: [], hasMore: false, syncToken: 'tok-2' })));
    expect(await h.coordinator.sync('manual')).toMatchObject({ ok: true });
    expect(h.calls).toHaveLength(2);
    h.cleanup();
  });

  it('triggers: foreground needs visible + >=60s stale; timer skipped hidden/rebuilding; primary cooldown 30s; online resets backoff and triggers when >=60s', async () => {
    const h = createHarness();
    await probeReady(h.probe, 'user-A');
    h.setHandler(async (_input, index) => ok(deltaPage({ items: [tender('T-1', index + 1)], hasMore: false, syncToken: `tok-${index + 1}` })));
    const startup = await h.coordinator.sync('startup');
    expect(startup).toMatchObject({ ok: true });
    expect(h.calls).toHaveLength(1);
    // Cooldown blocks auto trigger within 30s.
    expect(await h.coordinator.sync('timer')).toMatchObject({ skipped: 'cooldown' });
    await h.scheduler.advance(20_000);
    // Foreground: not stale yet (<60s).
    expect(await h.coordinator.sync('foreground')).toMatchObject({ skipped: 'fresh' });
    await h.scheduler.advance(40_000);
    // Hidden window: foreground/timer skipped.
    h.coordinator.setVisible(false);
    expect(await h.coordinator.sync('foreground')).toMatchObject({ skipped: 'hidden' });
    expect(await h.coordinator.sync('timer')).toMatchObject({ skipped: 'hidden' });
    h.coordinator.setVisible(true);
    const foreground = await h.coordinator.sync('foreground');
    expect(foreground).toMatchObject({ ok: true });
    expect(h.calls).toHaveLength(2);

    // Timer triggers when visible + live (after cooldown/stale).
    await h.scheduler.advance(300_000);
    const timer = await h.coordinator.sync('timer');
    expect(timer).toMatchObject({ ok: true });
    expect(h.calls).toHaveLength(3);

    // Online: <60s since last sync no trigger; >=60s triggers once after resetting backoff.
    expect(await h.coordinator.notifyOnline()).toMatchObject({ skipped: 'fresh' });
    await h.scheduler.advance(60_000);
    expect(await h.coordinator.notifyOnline()).toMatchObject({ ok: true });
    expect(h.calls).toHaveLength(4);
    h.cleanup();
  });

  it('MAX_PAGES=1000 is treated as failure: no token commit, rebuilding stays 1, explicit error code', async () => {
    const h = createHarness();
    await probeReady(h.probe, 'user-A');
    h.setHandler(async () => ok(deltaPage({ items: [], nextCursor: 'more', hasMore: true, syncToken: null })));
    const result = await h.coordinator.sync('manual');
    expect(result).toMatchObject({ ok: false, status: 'validation_error', errorCode: 'MAX_PAGES_EXCEEDED', retryScheduled: false });
    expect(h.calls).toHaveLength(1000);
    expect(h.lifecycle.getSyncState('user-A')).toMatchObject({ rebuilding: 1, syncToken: null, lastErrorCode: 'MAX_PAGES_EXCEEDED' });
    expect(h.lifecycle.listTenders('user-A')).toEqual([]);
    h.cleanup();
  }, 20_000);

  it('status broadcast carries epoch/status/lastSyncedAt/errorCode and never accountKey or userId; local action exposes public status', async () => {
    const h = createHarness();
    await probeReady(h.probe, 'user-A');
    h.setHandler(async () => ok(deltaPage({ items: [tender('T-1', 1)], hasMore: false, syncToken: 'tok-1' })));
    await h.coordinator.sync('manual');
    const statusEvents = h.events.filter((event) => event.reason === 'sync-status');
    expect(statusEvents.length).toBeGreaterThanOrEqual(2);
    expect(statusEvents.some((event) => event.status === 'syncing')).toBe(true);
    const synced = statusEvents.at(-1)!;
    expect(synced).toMatchObject({ status: 'synced', errorCode: null, type: 'radar-cache-changed' });
    expect(typeof synced.epoch).toBe('number');
    expect(synced.lastSyncedAt).toBe(h.scheduler.now());
    const serialized = JSON.stringify(h.events);
    expect(serialized).not.toContain('user-A');
    expect(serialized).not.toContain('accountKey');
    h.cleanup();
  });
});

describe('P1-1b ETag/304 boundary via lifecycle detail cache', () => {
  it('detailEtag only when detail_revision==revision; list/delta/write/conflict rows never send If-None-Match; 304 only touches fetched_at', () => {
    const base = tempDir('radar-p1-1b-etag-');
    let now = 1000;
    const lifecycle = new RadarLifecycleService({ dataDir: base, now: () => now });
    const full = { ...tender('T-1', 5), privacy: 'team', attachments: [] };
    lifecycle.upsertTenderFromList('user-A', full);
    expect(lifecycle.detailEtag('user-A', 'T-1')).toBeUndefined();
    expect(lifecycle.canUseDetail304('user-A', 'T-1')).toBe(false);

    lifecycle.upsertTenderFromDetail('user-A', full);
    expect(lifecycle.detailEtag('user-A', 'T-1')).toBe('W/"5"');
    expect(lifecycle.canUseDetail304('user-A', 'T-1')).toBe(true);
    now = 2000;
    expect(lifecycle.touchTenderFetchedAt('user-A', 'T-1')).toBe(true);
    expect(lifecycle.getTender('user-A', 'T-1')).toMatchObject({
      revision: 5, detailRevision: 5, fetchedAt: 2000, payload: expect.objectContaining({ id: 'T-1' }),
    });
    // Different account has no cache -> no conditional header.
    expect(lifecycle.detailEtag('user-B', 'T-1')).toBeUndefined();

    // Write backfill / conflict current merge clear detail_revision => no If-None-Match.
    lifecycle.upsertTenderFromWrite('user-A', { ...full, revision: 5, title: 'write' });
    expect(lifecycle.detailEtag('user-A', 'T-1')).toBeUndefined();
    lifecycle.upsertTenderFromDetail('user-A', full);
    expect(lifecycle.detailEtag('user-A', 'T-1')).toBe('W/"5"');
    lifecycle.upsertTenderFromConflictCurrent('user-A', { ...full, revision: 5, title: 'conflict' });
    expect(lifecycle.detailEtag('user-A', 'T-1')).toBeUndefined();
    lifecycle.close();
  });
});
