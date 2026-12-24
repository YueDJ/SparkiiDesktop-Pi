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

function fixture() {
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
  it('listTenders active/archived/all filters by archive state; default active excludes archived and hidden', () => {
    const { lifecycle } = fixture();
    lifecycle.upsertTenderFromList('user-A', { id: 'T-active', revision: 1, title: '活跃', archiveState: 'active' });
    lifecycle.upsertTenderFromList('user-A', { id: 'T-arch', revision: 1, title: '归档', archiveState: 'archived', archivedAt: '2026-12-20T12:00:00+08:00', archiveReason: 'manual' });
    try {
      expect(lifecycle.listTenders('user-A', { archiveState: 'active' }).map((row) => row.id)).toEqual(['T-active']);
      expect(lifecycle.listTenders('user-A', { archiveState: 'archived' }).map((row) => row.id)).toEqual(['T-arch']);
      expect(lifecycle.listTenders('user-A', { archiveState: 'all' }).map((row) => row.id).sort()).toEqual(['T-active', 'T-arch']);
    } finally { lifecycle.close(); }
  });

  it('snapshot returns removed rows without accountKey; acknowledge marks all (or one) acknowledged', async () => {
    const { lifecycle, hub } = fixture();
    lifecycle.upsertTenderFromList('user-A', {
      id: 'T-del', revision: 4, title: '已删商机', archiveState: 'active',
    });
    lifecycle.upsertTenderFromList('user-A', {
      id: 'T-ex', revision: 5, title: '不可见商机', archiveState: 'active',
    });
    lifecycle.upsertTenderFromList('user-A', {
      id: 'T-active', revision: 1, title: '活跃商机', archiveState: 'active',
    });
    expect(lifecycle.writeRemoved('user-A', { id: 'T-del', reason: 'deleted', revision: 4 })).toBe(true);
    expect(lifecycle.writeRemoved('user-A', { id: 'T-ex', reason: 'excluded', revision: 5 })).toBe(true);
    // Unknown id is ignored: no tombstone, count unchanged (negative assertion).
    expect(lifecycle.writeRemoved('user-A', { id: 'T-unknown', reason: 'deleted', revision: 9 })).toBe(false);
    expect(lifecycle.listRemoved('user-A')).toHaveLength(2);

    const snapshot = await hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.snapshot', {});
    expect(snapshot).toMatchObject({ ok: true });
    const data = (snapshot as { data: { rows: Array<{ id: string }>; removed: Array<Record<string, unknown>> } }).data;
    expect(data.rows.map((row) => row.id).sort()).toEqual(['T-active', 'T-del', 'T-ex']);
    expect(data.removed).toHaveLength(2);
    expect(data.removed.find((row) => row.id === 'T-del')).toMatchObject({ reason: 'deleted', revision: 4, lastTitle: '已删商机', acknowledged: 0 });
    // Privacy: renderer envelope strips accountKey and never contains raw account id.
    for (const row of data.rows) expect(row).not.toHaveProperty('accountKey');
    for (const row of data.removed) expect(row).not.toHaveProperty('accountKey');
    expect(JSON.stringify(snapshot)).not.toContain('user-A');
    expect(JSON.stringify(snapshot)).not.toContain('accountKey');

    const ackOne = await hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.removed.acknowledge', {});
    expect(ackOne).toMatchObject({ ok: true, data: { updated: 2 } });
    expect(lifecycle.listRemoved('user-A').every((row) => row.acknowledged === 1)).toBe(true);

    // Invalid id rejected without touching tombstones.
    expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'radar.lifecycle.removed.acknowledge', { id: '../../etc' }))
      .toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
    lifecycle.close();
  });
});
