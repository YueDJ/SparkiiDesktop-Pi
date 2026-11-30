// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TENDER_RADAR_SERVICE, TENDER_RADAR_TOOL_DECLARATIONS } from '@sparkii/connectors';
import type { AuditStore } from '@sparkii/approval';
import { AgentDataService, AgentDataSessionRegistry } from '../electron/main/agent-data-service.js';
import { ExternalServiceHub } from '../electron/main/external-service.js';
import { createTenderRadarLocalExecutor } from '../electron/main/tender-radar-local-tools.js';
import { TenderRadarViewSnapshots } from '../electron/main/tender-radar-view-snapshot.js';
import { createTenderRadarLocalActions } from '../electron/main/tender-radar-local-actions.js';

const bases: string[] = [];
const OWNER = 'session:local-session';
const PRINCIPAL = { principalId: 'local-user', sessionId: 'local-session' };
const privateItem = {
  kind: 'private', id: 'M-1', title: '本地商机', region: '深圳', category: '直饮水', status: 'new',
  createdAt: '2026-11-27T00:00:00Z', updatedAt: '2026-11-27T00:00:00Z', attachments: [], timeline: [],
};

function fixture(withExecutor = true) {
  const base = mkdtempSync(join(tmpdir(), 'sparkii-tender-local-'));
  bases.push(base);
  const events: Array<Record<string, unknown>> = [];
  const audit = { append: vi.fn(async (event: Record<string, unknown>) => { events.push(event); return { ...event, id: 'audit', ts: 1 }; }) } as unknown as AuditStore;
  const store = new AgentDataService({ dataDir: base, audit, safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(value),
    decryptString: (value) => value.toString('utf8'),
  } });
  const sessions = new AgentDataSessionRegistry();
  sessions.register('local-session', 'local-user');
  const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 })) as unknown as typeof fetch;
  const hub = new ExternalServiceHub({ dataDir: base, audit, safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(value),
    decryptString: (value) => value.toString('utf8'),
  }, fetchImpl });
  const snapshots = new TenderRadarViewSnapshots();
  const executor = createTenderRadarLocalExecutor(store, sessions, snapshots);
  const localAction = createTenderRadarLocalActions({ agentData: store, agentDataSessions: sessions, subject: { userId: 'local-user' } } as never, snapshots);
  hub.register({
    id: TENDER_RADAR_SERVICE, defaultMode: 'live', credentialRequired: true,
    tools: [...TENDER_RADAR_TOOL_DECLARATIONS], targetArgument: 'targetTenderId',
    ...(withExecutor ? { localExecutor: executor } : {}),
    localAction,
    quietLocalActions: ['view.snapshot'],
    mockTransport: async () => ({ status: 200, headers: {}, data: {} }),
  });
  return { base, hub, store, sessions, events, fetchImpl, executor, snapshots };
}

async function seed(context: ReturnType<typeof fixture>, extra: Record<string, unknown> = {}) {
  expect(await context.store.write('tender-radar', 'personal/store.json', JSON.stringify({
    manual: [privateItem], shared: [], overlays: { 'M-1': [{ id: 'N-1', tenderId: 'M-1', text: '电话 13800138000', createdAt: '', basedOn: 0 }] },
    isolatedSessions: [], privacy: { privateModelAllowed: true, personalContextAllowed: true }, ...extra,
  }), PRINCIPAL)).toEqual({ ok: true });
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true });
});

describe('tender-radar main-owned local tools', () => {
  it('requires a registered session principal before reading local data', async () => {
    const context = fixture();
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'personal.notes.get', { targetTenderId: 'M-1' }, 'session:forged'))
      .toMatchObject({ ok: false, error: { code: 'PRINCIPAL_DENIED' } });
    expect(await context.store.read('tender-radar', 'personal/store.json', PRINCIPAL)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(context.fetchImpl).not.toHaveBeenCalled();
  });

  it('enforces the persisted personal-context switch and redacts legacy contact data', async () => {
    const context = fixture();
    await seed(context, { privacy: { privateModelAllowed: true, personalContextAllowed: false } });
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'personal.notes.get', { targetTenderId: 'M-1' }, OWNER))
      .toMatchObject({ ok: false, error: { code: 'PRIVACY_DENIED' } });
    await seed(context);
    const result = await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'personal.notes.get', { targetTenderId: 'M-1' }, OWNER);
    expect(result).toMatchObject({ ok: true, data: { notes: [{ text: '[已移除联系资料]' }] } });
    expect(JSON.stringify(result)).not.toContain('13800138000');
    expect(context.fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects contact data and persists approved local writes with content-free audit', async () => {
    const context = fixture();
    await seed(context);
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'personal.notes.save', { targetTenderId: 'M-1', text: '联系 王主任 13800138000' }, OWNER))
      .toMatchObject({ ok: false, error: { code: 'CONTACT_DATA_DENIED' } });
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'personal.notes.save', { targetTenderId: 'M-1', text: '补充：需要核对资质' }, OWNER))
      .toMatchObject({ ok: true, data: { saved: true } });
    const followup = await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'personal.followup', { targetTenderId: 'M-1', status: 'following' }, OWNER);
    expect(followup.ok, JSON.stringify(followup)).toBe(true);
    expect(followup).toMatchObject({ ok: true, data: { status: 'following' } });
    const updated = await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'personal.manual.update', { targetTenderId: 'M-1', title: '更新后的商机' }, OWNER);
    expect(updated.ok, JSON.stringify(updated)).toBe(true);
    expect(updated).toMatchObject({ ok: true, data: { title: '更新后的商机' } });
    const saved = await context.store.read('tender-radar', 'personal/store.json', PRINCIPAL);
    expect(saved.ok && JSON.parse(saved.content).manual[0].status).toBe('following');
    expect(context.events.some((event) => event.action === 'connector.local-tool.completed' && String(event.payloadSummary).includes('targetTenderId=M-1'))).toBe(true);
    expect(JSON.stringify(context.events)).not.toContain('需要核对资质');
    expect(context.fetchImpl).not.toHaveBeenCalled();
  });

  it('denies model-driven personal writes while the matching privacy switch is closed', async () => {
    const context = fixture();
    await seed(context, { privacy: { privateModelAllowed: false, personalContextAllowed: false } });
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'personal.notes.save', { targetTenderId: 'M-1', text: '补充：需要核对资质' }, OWNER))
      .toMatchObject({ ok: false, error: { code: 'PRIVACY_DENIED' } });
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'personal.followup', { targetTenderId: 'M-1', status: 'following' }, OWNER))
      .toMatchObject({ ok: false, error: { code: 'PRIVACY_DENIED' } });
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'personal.manual.update', { targetTenderId: 'M-1', title: '更新后的商机' }, OWNER))
      .toMatchObject({ ok: false, error: { code: 'PRIVACY_DENIED' } });
    const saved = await context.store.read('tender-radar', 'personal/store.json', PRINCIPAL);
    expect(saved.ok && JSON.parse(saved.content).manual[0].title).toBe('本地商机');
    expect(saved.ok && JSON.parse(saved.content).manual[0].status).toBe('new');
    expect(context.fetchImpl).not.toHaveBeenCalled();
  });

  it('does not let local tools mutate shared targets or bypass approval target checks', async () => {
    const context = fixture();
    await seed(context);
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'personal.followup', { targetTenderId: 'T-1', status: 'following' }, OWNER))
      .toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(await context.hub.validateProposalTarget(OWNER, TENDER_RADAR_SERVICE, 'personal.followup', { targetTenderId: 'M-1', status: 'following' })).toEqual({ ok: true });
    expect(context.fetchImpl).not.toHaveBeenCalled();
  });

  it('fails closed without a local executor instead of falling through to HTTP', async () => {
    const context = fixture(false);
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'personal.followup', { targetTenderId: 'M-1', status: 'following' }, OWNER))
      .toMatchObject({ ok: false, error: { code: 'LOCAL_TOOL_UNAVAILABLE' } });
    expect(context.fetchImpl).not.toHaveBeenCalled();
  });

  it('serves the pushed view snapshot and drops private rows while the switch is closed', async () => {
    const context = fixture();
    await seed(context, { privacy: { privateModelAllowed: false, personalContextAllowed: false } });
    context.snapshots.set('session:local-session', {
      scope: 'all',
      filters: { category: '直饮水', q: '' },
      counts: { visible: 2, total: 2, strong: 1, dueWithin7d: 0, following: 0 },
      visible: [
        { id: 'T-1', title: '团队商机', region: '广州', category: '直饮水', score: 86, band: 'strong', hasDetail: true },
        { id: 'M-1', title: '本地私有机密', region: '深圳', category: '直饮水', score: 70, band: 'follow', hasDetail: false, private: true },
      ],
      selected: { id: 'M-1', title: '本地私有机密', region: '深圳', category: '直饮水', hasDetail: false, private: true },
      ui: { view: 'detail', offline: false, mode: 'mock', chatOpen: true },
    });
    const result = await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'radar.view.get', {}, OWNER);
    expect(result.ok).toBe(true);
    const data = (result as { data: Record<string, unknown> }).data;
    expect((data.visible as Array<Record<string, unknown>>).map((row) => row.id)).toEqual(['T-1']);
    expect(data.selected).toBeNull();
    expect(data.hiddenPrivateItems).toBe(2);
    expect(data.privacy).toEqual({ privateModelAllowed: false, personalContextAllowed: false });
    expect(JSON.stringify(result)).not.toContain('本地私有机密');
    expect(context.fetchImpl).not.toHaveBeenCalled();
  });

  it('includes private rows only after the persisted switch is on and never forwards unknown fields', async () => {
    const context = fixture();
    await seed(context);
    context.snapshots.set('session:local-session', {
      visible: [{ id: 'M-1', title: '联系王主任 13800138000', region: '深圳', category: '直饮水', hasDetail: false, private: true }],
      selected: null,
      notes: [{ text: '不应当出现在快照里' }],
      extra: 'ignore me',
    });
    const result = await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'radar.view.get', {}, OWNER);
    expect(result.ok).toBe(true);
    const data = (result as { data: Record<string, unknown> }).data;
    const visible = data.visible as Array<Record<string, unknown>>;
    expect(visible).toHaveLength(1);
    expect(String(visible[0].title)).not.toContain('13800138000');
    expect(JSON.stringify(result)).not.toContain('不应当出现在快照里');
    expect(JSON.stringify(result)).not.toContain('ignore me');
    expect(context.fetchImpl).not.toHaveBeenCalled();
  });

  it('reports the surface as not open when no snapshot was pushed', async () => {
    const context = fixture();
    await seed(context);
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'radar.view.get', {}, OWNER))
      .toMatchObject({ ok: true, data: { available: false, reason: 'surface-not-open' } });
    expect(context.fetchImpl).not.toHaveBeenCalled();
  });

  it('round-trips a renderer push through the local action and clears it when privacy tightens', async () => {
    const context = fixture();
    await seed(context, { privacy: { privateModelAllowed: true, personalContextAllowed: false } });
    const pushed = await context.hub.invokeLocalAction('session:local-session', TENDER_RADAR_SERVICE, 'view.snapshot', {
      snapshot: {
        scope: 'all',
        filters: { category: 'all' },
        counts: { visible: 1, total: 1, strong: 1, dueWithin7d: 0, following: 0 },
        visible: [{ id: 'T-1', title: '团队商机', region: '广州', category: '直饮水', score: 88, band: 'strong', hasDetail: true }],
        selected: null,
        ui: { view: 'list', offline: false, mode: 'live', chatOpen: true },
      },
    });
    expect(pushed.ok, JSON.stringify(pushed)).toBe(true);
    const read = await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'radar.view.get', {}, OWNER);
    expect(read.ok, JSON.stringify(read)).toBe(true);
    expect((read as { data: { visible: Array<{ id: string }> } }).data.visible.map((row) => row.id)).toEqual(['T-1']);
    // High-frequency projections must not flood the audit log.
    expect(context.events.some((event) => String(event.action).startsWith('connector.local-action') && JSON.stringify(event).includes('view.snapshot'))).toBe(false);
    // Tightening either switch drops every projection, not just the private rows.
    const tightened = await context.hub.invokeLocalAction('session:local-session', TENDER_RADAR_SERVICE, 'personal.privacy.prepare', {
      privacy: { privateModelAllowed: false, personalContextAllowed: false },
    });
    expect(tightened.ok, JSON.stringify(tightened)).toBe(true);
    expect(context.snapshots.size).toBe(0);
    expect(await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'radar.view.get', {}, OWNER))
      .toMatchObject({ ok: true, data: { available: false, reason: 'surface-not-open' } });
    expect(context.fetchImpl).not.toHaveBeenCalled();
  });

  it('treats a row as private when the id is in the local store even if the renderer forgot the flag', async () => {
    const context = fixture();
    await seed(context, { privacy: { privateModelAllowed: false, personalContextAllowed: false } });
    context.snapshots.set('session:local-session', {
      visible: [{ id: 'M-1', title: '本地商机', region: '深圳', category: '直饮水', hasDetail: false }],
      selected: null,
    });
    const result = await context.hub.invokeTool(TENDER_RADAR_SERVICE, 'radar.view.get', {}, OWNER);
    const data = (result as { data: { visible: unknown[]; hiddenPrivateItems: number } }).data;
    expect(data.visible).toHaveLength(0);
    expect(data.hiddenPrivateItems).toBe(1);
    expect(JSON.stringify(result)).not.toContain('本地商机');
  });
});
