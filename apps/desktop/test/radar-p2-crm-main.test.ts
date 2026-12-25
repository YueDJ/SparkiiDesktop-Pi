// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuditStore } from '@sparkii/approval';
import { TENDER_RADAR_SERVICE, type TenderRadarTransportRequest } from '@sparkii/connectors';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentDataService, AgentDataSessionRegistry } from '../electron/main/agent-data-service.js';
import { ExternalServiceHub } from '../electron/main/external-service.js';
import { registerTenderRadarExternalService, tenderRadarRendererAction } from '../electron/main/external-service-registration.js';
import { RadarCapabilityProbe, type RadarCapabilitySnapshot } from '../electron/main/radar-capability-probe.js';
import { RadarLifecycleService } from '../electron/main/radar-lifecycle-service.js';
import { extractOpportunityId, P2_WRITE_ACTIONS, finalizeOpportunityWrite } from '../electron/main/radar-opportunity-write.js';
import type { RadarAccountResolution } from '../electron/main/tender-radar-account.js';
import type { Runtime } from '../electron/main/runtime.js';

const bases: string[] = [];
const lifecycles: RadarLifecycleService[] = [];
const OWNER = 'session:session-1';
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
afterEach(() => {
  vi.restoreAllMocks();
  for (const lifecycle of lifecycles.splice(0)) { try { lifecycle.close(); } catch { /* already closed */ } }
  for (const base of bases.splice(0)) { try { rmSync(base, { recursive: true, force: true }); } catch { /* windows handle lag */ } }
});

const baseTender = (over: Record<string, unknown> = {}) => ({
  id: 'T-1', title: '商机一', kind: 'announcement', buyer: '原始采购人', region: '深圳', category: '直饮水',
  publishedAt: '2026-12-01T00:00:00+08:00', updatedAt: '2026-12-02T00:00:00+08:00', version: 2,
  contentVersion: 2, attachmentsVersion: 1, revision: 501, archiveState: 'active', archivedAt: null, archiveReason: null,
  deadline: '2027-01-01', sources: [], summary: '', hasDetail: true, privacy: 'team', opportunityId: 'opp_1',
  ...over,
});

const WRITE_RESULT = {
  id: 'opp_1', opportunityId: 'opp_1', tenderId: 'T-1', revision: 502,
  contentVersion: 7, attachmentsVersion: 8, archiveState: 'archived', archivedAt: '2026-12-24T20:00:00+08:00',
  archiveReason: 'manual_abandoned', stage: 'following', paused: false, status: 'following',
  allowedNextStages: ['won', 'lost'], adminRollbackStages: [],
  ownerId: 'u1', ownerName: '张三', accountId: 'acc_1', accountMatch: 'exact_name', creditCodeMissing: false,
  title: '写后标题', updatedAt: '2026-12-24T20:00:00+08:00',
};

const OPPORTUNITY_CURRENT = {
  id: 'opp_1', opportunityId: 'opp_1', tenderId: 'T-1', revision: 503, archiveState: 'archived',
  archivedAt: '2026-12-24T21:00:00+08:00', archiveReason: 'deadline_passed', stage: 'submitted', paused: false, status: 'following',
  ownerId: null, ownerName: null, accountId: null, accountMatch: null, creditCodeMissing: false,
  allowedNextStages: ['won', 'lost'], adminRollbackStages: [], updatedAt: '2026-12-24T21:00:00+08:00',
};

function fakeProbe(snapshot: Partial<RadarCapabilitySnapshot>): RadarCapabilityProbe {
  const full: RadarCapabilitySnapshot = {
    state: 'ready', legacy: false, confirmed: true,
    enabled: { lifecycle: true, delta: false, annotations: false, writeIdempotency: true },
    ...snapshot,
  };
  return {
    snapshot: () => full,
    deltaEnabled: () => full.state === 'ready' && full.enabled.delta === true,
    lifecycleEnabled: () => full.state === 'ready' && full.enabled.lifecycle === true,
    annotationsEnabled: () => full.state === 'ready' && full.enabled.annotations === true,
    writeIdempotencyEnabled: () => full.state === 'ready' && full.enabled.writeIdempotency === true,
    crmEnabled: () => full.state === 'ready' && full.enabled.crm === true,
    toolWriteAllowed: () => full.confirmed,
    toolWriteRequiresIfMatch: () => full.state === 'ready' && full.enabled.lifecycle === true,
  } as unknown as RadarCapabilityProbe;
}

interface Recorded { method: string; path: string; query?: Record<string, unknown>; headers: Record<string, string>; body?: unknown; idem?: string }
function fixture(options: { fetch: (req: Recorded, init: RequestInit) => Response | Promise<Response>; snapshot?: Partial<RadarCapabilitySnapshot>; onReadForbidden?: (input: unknown) => void | Promise<void>; onRadarReadForbidden?: (code: 'FORBIDDEN' | 'ACCESS_DISABLED', accountKey: string | undefined) => void | Promise<void> }) {
  const base = tempDir('radar-p2-crm-main-');
  const resolution: RadarAccountResolution = { state: 'confirmed', accountKey: 'user-A' };
  const audit = { append: vi.fn(async (event: Record<string, unknown>) => ({ ...event, id: 'audit', ts: 1 })) } as unknown as AuditStore;
  const agentData = new AgentDataService({ dataDir: base, audit, storage: safeStorage() });
  const agentDataSessions = new AgentDataSessionRegistry();
  agentDataSessions.register('session-1', 'user-1');
  const lifecycle = new RadarLifecycleService({ dataDir: base, resolveAccount: () => resolution, now: () => 1000 });
  lifecycles.push(lifecycle);
  const calls: Recorded[] = [];
  const logs: Array<{ level: string; msg: string; ctx?: Record<string, unknown> }> = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(Object.fromEntries(new Headers(init?.headers).entries()))) headers[key.toLowerCase()] = value;
    const record: Recorded = {
      method: (init?.method ?? 'GET').toUpperCase(),
      path: url.pathname,
      ...(url.search ? { query: Object.fromEntries(url.searchParams.entries()) } : {}),
      headers,
      ...(typeof init?.body === 'string' && init.body ? { body: JSON.parse(init.body) as unknown } : {}),
      ...(headers['idempotency-key'] ? { idem: headers['idempotency-key'] } : {}),
    };
    calls.push(record);
    return await options.fetch(record, init ?? {});
  }) as unknown as typeof fetch;
  const runtime = {
    dataDir: base, audit, subject: { userId: 'user-1' }, agentData, agentDataSessions,
    chatSessions: new Map(), executor: { register: vi.fn() },
    platform: { resolveAccount: () => resolution, knowledgeConnection: () => null, status: () => ({ state: 'live' }) },
    radarLifecycle: lifecycle,
    radarCapabilities: fakeProbe(options.snapshot ?? {}),
  } as unknown as Runtime;
  const hub = new ExternalServiceHub({
    dataDir: base, audit, safeStorage: safeStorage(), fetchImpl,
    platformTicket: () => 'spk_platform_ticket',
    platformRoute: () => true,
    platformManaged: () => false,
    legacyBlocked: () => false,
    platformBaseUrl: () => 'https://platform.example',
    platformLoginOrigin: () => 'https://platform.example',
    radarLifecycle: () => lifecycle,
    radarAccount: () => resolution,
    log: (level, msg, ctx) => { logs.push({ level, msg, ...(ctx ? { ctx } : {}) }); },
    onReadForbidden: options.onReadForbidden ?? (async () => undefined),
    ...(options.onRadarReadForbidden ? { onRadarReadForbidden: options.onRadarReadForbidden } : {}),
  });
  registerTenderRadarExternalService(hub, runtime);
  runtime.externalServices = hub;
  return {
    hub, runtime, lifecycle, calls, logs, base,
    request(action: string | undefined, req: Omit<TenderRadarTransportRequest, 'signal'>, idem?: string) {
      return hub.request(OWNER, TENDER_RADAR_SERVICE, { ...req, ...(action ? { action } : {}), ...(idem ? { idempotencyKey: idem } : {}) } as never);
    },
  };
}

describe('P2 CRM-A main · whitelist/headers/validation & B7 stripIfMatch', () => {
  it('exports the single four-element P2_WRITE_ACTIONS set and validates extractOpportunityId', () => {
    expect([...P2_WRITE_ACTIONS].sort()).toEqual(['account.contact.create', 'contact.update', 'opportunity.archive', 'opportunity.stage']);
    expect(extractOpportunityId('/v1/opportunities/opp_1/stage')).toBe('opp_1');
    expect(extractOpportunityId('/v1/opportunities/opp_1/archive')).toBe('opp_1');
    expect(extractOpportunityId('/v1/opportunities/opp_1/unarchive')).toBeUndefined();
    expect(extractOpportunityId('/v1/opportunities/../stage')).toBeUndefined();
  });

  it('opportunity.stage: accepts PUT exactKeys only; rejects extra keys/revision/invalid stage/note>4000/nonbool paused/missing headers with 0 HTTP', async () => {
    const f = fixture({
      snapshot: { enabled: { lifecycle: true, delta: false, annotations: false, writeIdempotency: true, crm: true } },
      fetch: () => json(WRITE_RESULT),
    });
    const base = { method: 'PUT' as const, path: '/v1/opportunities/opp_1/stage', json: { stage: 'following' } };
    const headers = { 'If-Match': 'W/"501"' };
    const cases: Array<[string, unknown, string | undefined]> = [
      ['extra key', { ...base, json: { stage: 'following', revision: 2 } }, 'k1'],
      ['ifMatch in body', { ...base, json: { stage: 'following', ifMatch: 'x' } }, 'k2'],
      ['bad stage', { ...base, json: { stage: 'paused' } }, 'k3'],
      ['bad paused', { ...base, json: { stage: 'following', paused: 'yes' } }, 'k4'],
      ['note too long', { ...base, json: { stage: 'following', note: '字'.repeat(4001) } }, 'k5'],
      ['missing If-Match', base, 'k6'],
      ['missing idempotency', { ...base, headers }, undefined],
      ['bad idempotency chars', { ...base, headers }, 'bad key'],
      ['wrong method', { ...base, method: 'PATCH' as never, headers }, 'k7'],
    ];
    for (const [, request, idem] of cases) {
      const result = await f.request('opportunity.stage', request as never, idem);
      expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
    }
    expect(f.calls).toHaveLength(0);
    // paused:true + stage:'lead' is NOT rejected locally (server answers 422).
    const p = fixture({ fetch: () => json({ error: { code: 'PAUSED_REQUIRES_FOLLOWING', message: 'paused is only allowed when stage is following' } }, 422) });
    const paused = await p.request('opportunity.stage', { method: 'PUT', path: '/v1/opportunities/opp_1/stage', json: { stage: 'lead', paused: true }, headers }, 'k-422');
    expect(paused).toMatchObject({ ok: false, error: { code: 'PAUSED_REQUIRES_FOLLOWING', status: 422 } });
    expect(p.calls).toHaveLength(1);
    expect(p.calls[0]).toMatchObject({ method: 'PUT', path: '/v1/opportunities/opp_1/stage', body: { stage: 'lead', paused: true }, idem: 'k-422' });
  });

  it('If-Match is passed verbatim even when cache revision is newer; B7 crm:true+lifecycle:false keeps If-Match and succeeds', async () => {
    const f = fixture({
      snapshot: { state: 'ready', confirmed: true, enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false, crm: true } },
      fetch: () => json(WRITE_RESULT),
    });
    f.lifecycle.upsertTenderFromDetail('user-A', baseTender({ revision: 999 }));
    const result = await f.request('opportunity.stage', {
      method: 'PUT', path: '/v1/opportunities/opp_1/stage', json: { stage: 'following' },
      headers: { 'If-Match': 'W/"501"' },
    }, 'stage-key-1');
    expect(result.ok).toBe(true);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.headers['if-match']).toBe('W/"501"');
    expect(f.calls[0]?.idem).toBe('stage-key-1');
  });

  it('opportunity.archive: reason omitted or manual_abandoned only; admin/deadline_passed/extra keys rejected 0 HTTP', async () => {
    const f = fixture({ fetch: () => json(WRITE_RESULT) });
    for (const reason of ['admin', 'deadline_passed']) {
      const bad = await f.request('opportunity.archive', {
        method: 'POST', path: '/v1/opportunities/opp_1/archive', json: { reason },
        headers: { 'If-Match': 'W/"501"' },
      }, `bad-${reason}`);
      expect(bad).toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
    }
    const extra = await f.request('opportunity.archive', {
      method: 'POST', path: '/v1/opportunities/opp_1/archive', json: { reason: 'manual_abandoned', extra: 1 },
      headers: { 'If-Match': 'W/"501"' },
    }, 'extra');
    expect(extra).toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
    expect(f.calls).toHaveLength(0);
    const ok = await f.request('opportunity.archive', {
      method: 'POST', path: '/v1/opportunities/opp_1/archive', json: { reason: 'manual_abandoned' },
      headers: { 'If-Match': 'W/"501"' },
    }, 'archive-key');
    expect(ok.ok).toBe(true);
    expect(f.calls[0]).toMatchObject({ method: 'POST', path: '/v1/opportunities/opp_1/archive', body: { reason: 'manual_abandoned' } });
    const omitted = fixture({ fetch: () => json(WRITE_RESULT) });
    expect((await omitted.request('opportunity.archive', {
      method: 'POST', path: '/v1/opportunities/opp_1/archive',
      headers: { 'If-Match': 'W/"501"' },
    }, 'archive-key-2')).ok).toBe(true);
    expect(omitted.calls[0]?.body).toEqual({});
  });

  it('unregistered P2 writes rejected with 0 HTTP; P1 opportunity.share action remains registered', async () => {
    const f = fixture({ fetch: () => json({ opportunityId: 'opp_1', tenderId: 'T-1', privacy: 'team' }) });
    const blocked: Array<[string, string, Record<string, unknown>?]> = [
      ['POST', '/v1/opportunities/opp_1/unarchive'],
      ['POST', '/v1/accounts', { name: 'x' }],
      ['PATCH', '/v1/accounts/acc_1', { name: 'x' }],
      ['DELETE', '/v1/accounts/acc_1'],
      ['POST', '/v1/accounts/acc_1/aliases', { alias: 'x' }],
      ['DELETE', '/v1/accounts/acc_1/aliases/al_1'],
      ['DELETE', '/v1/contacts/ct_1'],
      ['POST', '/v1/opportunities/opp_1/contacts', { name: 'x' }],
      ['POST', '/api/v1/radar/admin/merge', {}],
    ];
    for (const [method, path, body] of blocked) {
      const res = await f.request(undefined, { method: method as never, path, ...(body ? { json: body } : {}), ...(method !== 'DELETE' ? { headers: { 'If-Match': 'W/"1"' } } : {}) }, 'unreg');
      expect(res.ok).toBe(false);
    }
    expect(f.calls).toHaveLength(0);
    const share = await f.request('opportunity.share', { method: 'POST', path: '/v1/opportunities', json: { title: '手动商机' } }, 'share-key');
    expect(share.ok).toBe(true);
    expect(f.calls).toHaveLength(1);
  });

  it('contacts create/update validation: limits, exactKeys, If-Match/Idempotency required, If-Match verbatim, PII never in errors/logs', async () => {
    const contact = {
      id: 'ct_1', accountId: 'acc_1', name: '李四', title: '采购经理', phone: '13800000000', email: 'li@example.invalid',
      wechat: 'wx_li', isPrimary: true, note: null, revision: 13, createdAt: '2026-12-24T19:00:00+08:00', updatedAt: '2026-12-24T19:00:00+08:00',
    };
    const f = fixture({ fetch: (req) => req.method === 'POST' ? json(contact, 201) : json({ ...contact, revision: 14 }) });
    const goodHeaders = { 'If-Match': 'W/"12"' };
    const badCreates: Array<[Record<string, unknown>, string | undefined]> = [
      [{ is_primary: true }, 'k1'],
      [{ name: '' }, 'k2'],
      [{ name: 'a'.repeat(129) }, 'k3'],
      [{ name: '李四', title: 'a'.repeat(129) }, 'k4'],
      [{ name: '李四', phone: '1'.repeat(65) }, 'k5'],
      [{ name: '李四', email: 'a'.repeat(257) }, 'k6'],
      [{ name: '李四', wechat: 'a'.repeat(129) }, 'k7'],
      [{ name: '李四', note: 'a'.repeat(1025) }, 'k8'],
      [{ name: '李四', isPrimary: 'yes' }, 'k9'],
    ];
    for (const [jsonBody, idem] of badCreates) {
      const res = await f.request('account.contact.create', { method: 'POST', path: '/v1/accounts/acc_1/contacts', json: jsonBody, headers: goodHeaders }, idem);
      expect(res).toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
    }
    // Missing headers
    expect((await f.request('account.contact.create', { method: 'POST', path: '/v1/accounts/acc_1/contacts', json: { name: '李四' } }, 'k10')).ok).toBe(false);
    expect((await f.request('account.contact.create', { method: 'POST', path: '/v1/accounts/acc_1/contacts', json: { name: '李四' }, headers: goodHeaders })).ok).toBe(false);
    expect(f.calls).toHaveLength(0);
    const created = await f.request('account.contact.create', {
      method: 'POST', path: '/v1/accounts/acc_1/contacts',
      json: { name: '李四', phone: '13800000000', email: 'li@example.invalid', isPrimary: true, title: '', note: '' },
      headers: goodHeaders,
    }, 'contact-key-1');
    expect(created.ok).toBe(true);
    expect(f.calls[0]).toMatchObject({ method: 'POST', path: '/v1/accounts/acc_1/contacts', body: { name: '李四', phone: '13800000000', email: 'li@example.invalid', isPrimary: true, title: '', note: '' } });
    expect(f.calls[0]?.headers['if-match']).toBe('W/"12"');
    expect(f.calls[0]?.idem).toBe('contact-key-1');
    // PATCH: at least one key; null clears optional; name cannot be null; contact revision If-Match.
    const badPatch = await f.request('contact.update', { method: 'PATCH', path: '/v1/contacts/ct_1', json: {}, headers: { 'If-Match': 'W/"13"' } }, 'patch-bad');
    expect(badPatch.ok).toBe(false);
    const badPatchName = await f.request('contact.update', { method: 'PATCH', path: '/v1/contacts/ct_1', json: { name: null }, headers: { 'If-Match': 'W/"13"' } }, 'patch-bad2');
    expect(badPatchName.ok).toBe(false);
    expect(f.calls).toHaveLength(1);
    const patched = await f.request('contact.update', {
      method: 'PATCH', path: '/v1/contacts/ct_1', json: { name: '李四改', title: null, phone: '', isPrimary: false },
      headers: { 'If-Match': 'W/"13"' },
    }, 'patch-key');
    expect(patched.ok).toBe(true);
    expect(f.calls[1]).toMatchObject({ method: 'PATCH', path: '/v1/contacts/ct_1', body: { name: '李四改', title: null, phone: '', isPrimary: false } });
    expect(f.calls[1]?.headers['if-match']).toBe('W/"13"');
    // PII never in logs or error messages.
    const failure = fixture({ fetch: () => json({ error: { code: 'VALIDATION_ERROR', message: 'invalid contact field' } }, 400) });
    const failed = await failure.request('account.contact.create', { method: 'POST', path: '/v1/accounts/acc_1/contacts', json: { name: '李四', phone: '13912345678', email: 'secret@example.invalid' }, headers: goodHeaders }, 'ct-fail');
    expect(failed.ok).toBe(false);
    expect(JSON.stringify(failed)).not.toContain('13912345678');
    expect(JSON.stringify(failed)).not.toContain('secret@example.invalid');
    expect(JSON.stringify(failure.logs)).not.toContain('13912345678');
    expect(JSON.stringify(failure.logs)).not.toContain('secret@example.invalid');
  });
});

describe('P2 CRM-A main · write backfill/conflict/delete/cache boundaries', () => {
  it('stage success finalizes cache once: SQL columns+payload+attachment flags+detail_revision NULL+broadcast, no second GET; archive reason mirrored two values', async () => {
    const f = fixture({ fetch: () => json(WRITE_RESULT) });
    f.lifecycle.upsertTenderFromDetail('user-A', baseTender({ revision: 501, archiveOverride: true, attachmentCache: undefined }));
    f.lifecycle.upsertAttachmentIndex('user-A', {
      tenderId: 'T-1', attachmentId: 'a1', attachmentsVersion: 8, path: 'attachment-cache/a1',
      name: 'a.pdf', contentType: 'application/pdf', sizeBytes: 10, downloadedAt: 1, lastAccessAt: 1,
    });
    const events: Array<{ reason?: string; tenderId?: string }> = [];
    f.lifecycle.onCacheChanged((event) => events.push(event));
    const result = await f.request('opportunity.stage', {
      method: 'PUT', path: '/v1/opportunities/opp_1/stage', json: { stage: 'following', note: 'ok' },
      headers: { 'If-Match': 'W/"501"' },
    }, 'stage-1');
    expect(result.ok).toBe(true);
    expect(f.calls).toHaveLength(1);
    const row = f.lifecycle.getTender('user-A', 'T-1')!;
    expect(row).toMatchObject({
      revision: 502, detailRevision: null, contentVersion: 7, attachmentsVersion: 8,
      archiveState: 'archived', archivedAt: '2026-12-24T20:00:00+08:00', archiveReason: 'manual',
      title: '写后标题', updatedAt: '2026-12-24T20:00:00+08:00', buyer: '原始采购人', deadline: '2027-01-01',
    });
    const payload = row.payload as Record<string, unknown>;
    expect(payload).toMatchObject({
      opportunityId: 'opp_1', stage: 'following', paused: false, archiveReason: 'manual', archiveOverride: true,
      accountId: 'acc_1', accountMatch: 'exact_name', creditCodeMissing: false,
      allowedNextStages: ['won', 'lost'], adminRollbackStages: [],
    });
    expect(payload.followUp).toMatchObject({ status: 'following', updatedAt: '2026-12-24T20:00:00+08:00', ownerUserId: 'u1', ownerName: '张三' });
    expect(payload.claim).toMatchObject({ userId: 'u1', userName: '张三' });
    expect(f.lifecycle.listTenders('user-A', { archiveState: 'archived' }).map((entry) => entry.id)).toEqual(['T-1']);
    expect(f.lifecycle.getAttachmentIndex('user-A', 'T-1', 'a1', 8)?.archivedOwner).toBe(1);
    expect(events.filter((event) => event.reason === 'write-backfill')).toHaveLength(1);
  });

  it('archiveReason mirror maps all three P2 reasons to P1 two values; null stays null; no fabricated cache row when missing', async () => {
    const f = fixture({ fetch: () => json(WRITE_RESULT) });
    f.lifecycle.upsertTenderFromDetail('user-A', baseTender({ revision: 1 }));
    const row = f.lifecycle.applyOpportunityWriteResponse('user-A', 'T-1', 'opp_1', { ...WRITE_RESULT, archiveReason: 'deadline_passed' });
    expect(row?.archiveReason).toBe('deadline_passed');
    const row2 = f.lifecycle.applyOpportunityWriteResponse('user-A', 'T-1', 'opp_1', { ...WRITE_RESULT, revision: 504, archiveReason: 'admin' });
    expect(row2?.archiveReason).toBe('manual');
    const row3 = f.lifecycle.applyOpportunityWriteResponse('user-A', 'T-1', 'opp_1', { ...WRITE_RESULT, revision: 505, archiveState: 'archived', archiveReason: null });
    expect(row3?.archiveReason).toBeNull();
    // N5: no existing row -> no insert, no broadcast, no throw.
    const before = f.lifecycle.listTenders('user-A').length;
    const events: unknown[] = [];
    f.lifecycle.onCacheChanged((event) => events.push(event));
    expect(f.lifecycle.applyOpportunityWriteResponse('user-A', 'T-missing', 'opp-missing', { ...WRITE_RESULT, tenderId: 'T-missing', opportunityId: 'opp-missing' })).toBeUndefined();
    expect(f.lifecycle.applyOpportunityConflictCurrent('user-A', { ...OPPORTUNITY_CURRENT, id: 'opp-missing', opportunityId: 'opp-missing', tenderId: 'T-missing' }, 'REVISION_CONFLICT')).toBeUndefined();
    expect(f.lifecycle.listTenders('user-A')).toHaveLength(before);
    expect(events).toHaveLength(0);
  });

  it('409 REVISION_CONFLICT merges current only on existing fields + auto detail refresh <=1 (no If-None-Match); STAGE_TRANSITION_INVALID keeps allowedNextStages; 422/403/404 no cache changes', async () => {
    let mode: 'conflict' | 'transition' | 'paused' | 'notfound' = 'conflict';
    const f = fixture({
      fetch: (req) => {
        if (req.path === '/v1/tenders/T-1' && req.method === 'GET') return json({ error: { code: 'NOT_FOUND', message: 'refresh unavailable' } }, 404);
        if (mode === 'conflict') return json({ error: { code: 'REVISION_CONFLICT', message: '商机已被更新', current: OPPORTUNITY_CURRENT } }, 409);
        if (mode === 'transition') return json({ error: { code: 'STAGE_TRANSITION_INVALID', message: 'stage transition is not allowed', current: OPPORTUNITY_CURRENT, allowedNextStages: ['won', 'lost'] } }, 409);
        if (mode === 'paused') return json({ error: { code: 'PAUSED_REQUIRES_FOLLOWING', message: 'paused is only allowed when stage is following' } }, 422);
        return json({ error: { code: 'NOT_FOUND', message: 'not visible' } }, 404);
      },
    });
    f.lifecycle.upsertTenderFromDetail('user-A', baseTender({ revision: 501, title: '保留标题', contentVersion: 5, attachmentsVersion: 6, archiveReason: null, archiveOverride: true, buyer: '保留采购人', deadline: '2027-02-02' }));
    const events: Array<{ reason?: string }> = [];
    f.lifecycle.onCacheChanged((event) => events.push(event));
    const conflict = await f.request('opportunity.stage', {
      method: 'PUT', path: '/v1/opportunities/opp_1/stage', json: { stage: 'following' },
      headers: { 'If-Match': 'W/"501"' },
    }, 'conflict-1');
    expect(conflict).toMatchObject({ ok: false, error: { code: 'REVISION_CONFLICT' } });
    expect(f.calls.filter((call) => call.method === 'PUT')).toHaveLength(1);
    expect(f.calls.filter((call) => call.method === 'GET' && call.path === '/v1/tenders/T-1')).toHaveLength(1);
    const detailGet = f.calls.find((call) => call.method === 'GET' && call.path === '/v1/tenders/T-1')!;
    expect(detailGet.headers['if-none-match']).toBeUndefined();
    const row = f.lifecycle.getTender('user-A', 'T-1')!;
    expect(row).toMatchObject({
      revision: 503, detailRevision: null, archiveState: 'archived', archiveReason: 'deadline_passed',
      title: '保留标题', contentVersion: 5, attachmentsVersion: 6, buyer: '保留采购人', deadline: '2027-02-02',
    });
    expect(row.payload).toMatchObject({ stage: 'submitted', paused: false, opportunityId: 'opp_1' });
    expect(row.payload).not.toHaveProperty('ownerId');
    expect((row.payload as Record<string, unknown>).claim).toBeUndefined();
    // STAGE_TRANSITION_INVALID propagates allowedNextStages and does not auto GET tender detail.
    mode = 'transition';
    const beforeGets = f.calls.filter((call) => call.method === 'GET').length;
    const transition = await f.request('opportunity.stage', {
      method: 'PUT', path: '/v1/opportunities/opp_1/stage', json: { stage: 'won' },
      headers: { 'If-Match': 'W/"503"' },
    }, 'transition-1');
    expect(transition).toMatchObject({ ok: false, error: { code: 'STAGE_TRANSITION_INVALID', allowedNextStages: ['won', 'lost'] } });
    expect(f.calls.filter((call) => call.method === 'GET').length).toBe(beforeGets);
    // 422 no cache change
    mode = 'paused';
    const before = JSON.stringify(f.lifecycle.getTender('user-A', 'T-1')?.payload);
    const paused = await f.request('opportunity.stage', {
      method: 'PUT', path: '/v1/opportunities/opp_1/stage', json: { stage: 'lead', paused: true },
      headers: { 'If-Match': 'W/"503"' },
    }, 'paused-1');
    expect(paused).toMatchObject({ ok: false, error: { code: 'PAUSED_REQUIRES_FOLLOWING' } });
    expect(JSON.stringify(f.lifecycle.getTender('user-A', 'T-1')?.payload)).toBe(before);
    // 404 write: row retained, no tombstone, 0 detail refresh.
    mode = 'notfound';
    const getsBefore = f.calls.filter((call) => call.method === 'GET').length;
    const notfound = await f.request('opportunity.stage', {
      method: 'PUT', path: '/v1/opportunities/opp_1/stage', json: { stage: 'bidding' },
      headers: { 'If-Match': 'W/"503"' },
    }, 'notfound-1');
    expect(notfound).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(f.calls.filter((call) => call.method === 'GET').length).toBe(getsBefore);
    expect(f.lifecycle.getTender('user-A', 'T-1')).toBeDefined();
    expect(f.lifecycle.listRemoved?.('user-A') ?? []).toEqual([]);
  });

  it('TENDER_DELETED (with and without current) uses markTenderDeleted/deleteTenderCompletely: row/tombstone/attachment index cleanup + broadcast; no replay', async () => {
    for (const withCurrent of [false, true]) {
      const f = fixture({
        fetch: () => json(withCurrent
          ? { error: { code: 'TENDER_DELETED', message: '商机已删除', current: { ...OPPORTUNITY_CURRENT, revision: 502 } } }
          : { error: { code: 'TENDER_DELETED', message: '商机已删除' } }, 409),
      });
      f.lifecycle.upsertTenderFromDetail('user-A', baseTender({ revision: 501 }));
      f.lifecycle.upsertAttachmentIndex('user-A', {
      tenderId: 'T-1', attachmentId: 'a1', attachmentsVersion: 8, path: 'attachment-cache/a1',
        name: 'a.pdf', contentType: 'application/pdf', sizeBytes: 10, downloadedAt: 1, lastAccessAt: 1,
      });
      const events: Array<{ reason?: string; tenderId?: string; deleted?: boolean }> = [];
      f.lifecycle.onCacheChanged((event) => events.push(event));
      const result = await f.request('opportunity.stage', {
        method: 'PUT', path: '/v1/opportunities/opp_1/stage', json: { stage: 'following' },
        headers: { 'If-Match': 'W/"501"' },
      }, `deleted-${withCurrent}`);
      expect(result).toMatchObject({ ok: false, error: { code: 'TENDER_DELETED' } });
      expect(f.calls).toHaveLength(1);
      expect(f.lifecycle.getTender('user-A', 'T-1')).toBeUndefined();
      expect(f.lifecycle.listTenders('user-A')).toEqual([]);
      expect(f.lifecycle.listAttachmentIndex('user-A', 'T-1')).toEqual([]);
      const removed = f.lifecycle.database.prepare('SELECT id, revision FROM radar_tender_removed WHERE account_key = ?').all('user-A') as Array<{ id: string; revision: number }>;
      expect(removed.map((row) => row.id)).toEqual(['T-1']);
      expect(events.some((event) => event.reason === 'tender-removed' && event.tenderId === 'T-1' && event.deleted === true)).toBe(true);
    }
  });

  it('read 403 on /v1/opportunities enters the shared forbidden hook (and no CRM SQLite tables/schema changes)', async () => {
    const onRadarReadForbidden = vi.fn(async () => undefined);
    const onReadForbidden = vi.fn(async () => undefined);
    const f = fixture({
      fetch: () => json({ error: { code: 'FORBIDDEN', message: '无权限' } }, 403),
      onRadarReadForbidden,
      onReadForbidden,
    });
    const result = await f.request(undefined, { method: 'GET', path: '/v1/opportunities/opp_1' });
    expect(result).toMatchObject({ ok: false, error: { code: 'FORBIDDEN', status: 403 } });
    expect(onRadarReadForbidden).toHaveBeenCalledWith('FORBIDDEN', 'user-A');
    expect(onReadForbidden).toHaveBeenCalledWith(expect.objectContaining({ serviceId: TENDER_RADAR_SERVICE, status: 403, code: 'FORBIDDEN' }));
    const tables = f.lifecycle.database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>;
    expect(tables.some((table) => /radar_(opportunity|account|contact)/.test(table.name))).toBe(false);
    const version = f.lifecycle.database.prepare("SELECT value FROM radar_meta WHERE key = 'schema_version'").get() as { value: string };
    expect(Number(version.value)).toBeGreaterThan(0);
  });

  it('DELETE claim additive legacy response is merged into cache additive fields and passed through', async () => {
    const f = fixture({
      fetch: () => json({
        released: true, opportunityId: 'opp_1', stage: 'following', paused: true,
        allowedNextStages: ['bidding'], adminRollbackStages: [], accountId: 'acc_1',
        accountMatch: 'exact_credit', creditCodeMissing: false,
        revision: 6, contentVersion: 2, attachmentsVersion: 3, archiveState: 'active', archivedAt: null, archiveReason: null,
      }),
    });
    f.lifecycle.upsertTenderFromDetail('user-A', baseTender({ revision: 5 }));
    const releaseBody = {
      released: true, opportunityId: 'opp_1', stage: 'following', paused: true,
      allowedNextStages: ['bidding'], adminRollbackStages: [], accountId: 'acc_1',
      accountMatch: 'exact_credit', creditCodeMissing: false,
      revision: 6, contentVersion: 2, attachmentsVersion: 3, archiveState: 'active', archivedAt: null, archiveReason: null,
    };
    const transport = vi.fn(async () => ({ ok: true as const, status: 200, headers: {}, data: releaseBody, requestId: 'release-req' }));
    const renderer = tenderRadarRendererAction(f.runtime);
    const result = await renderer({
      owner: 'session:session-1', action: 'tender.release',
      request: { method: 'DELETE', path: '/v1/tenders/T-1/claim', headers: { 'If-Match': 'W/"5"' }, idempotencyKey: 'release-key' },
      transport: transport as never,
      validateTarget: async () => ({ ok: true }),
      confirm: async () => true,
    });
    expect(result.ok).toBe(true);
    expect(transport).toHaveBeenCalledTimes(1);
    const row = f.lifecycle.getTender('user-A', 'T-1')!;
    expect(row.revision).toBe(6);
    expect(row.payload).toMatchObject({
      opportunityId: 'opp_1', stage: 'following', paused: true, allowedNextStages: ['bidding'],
      adminRollbackStages: [], accountId: 'acc_1', accountMatch: 'exact_credit', creditCodeMissing: false,
    });
    expect((row.payload as Record<string, unknown>).claim).toBeUndefined();
  });

  it('DELETE claim clears cached claim and followUp ownerName/ownerUserId so no owner residual remains', async () => {
    const f = fixture({ fetch: () => json({ released: true, revision: 6 }) });
    f.lifecycle.upsertTenderFromDetail('user-A', baseTender({
      revision: 5,
      claim: { userId: 'u1', userName: '张三', claimedAt: '2026-12-24T18:00:00+08:00' },
      followUp: { status: 'following', ownerUserId: 'u1', ownerName: '张三', updatedAt: '2026-12-24T18:00:00+08:00' },
    }));
    const row = f.lifecycle.applyWriteResponse('user-A', 'T-1', { released: true, revision: 6 }, 'tender.release');
    expect(row?.revision).toBe(6);
    const payload = row?.payload as Record<string, unknown> & { followUp?: Record<string, unknown> };
    expect(payload.claim).toBeUndefined();
    expect(payload.followUp).toMatchObject({ status: 'following' });
    expect(payload.followUp).not.toHaveProperty('ownerUserId');
    expect(payload.followUp).not.toHaveProperty('ownerName');
    expect(payload).not.toHaveProperty('ownerId');
    expect(payload).not.toHaveProperty('ownerName');
  });

  it('428 PRECONDITION_REQUIRED with opportunity current merges current then auto-refreshes tender detail once (200) with no If-None-Match and no write replay', async () => {
    const f = fixture({
      fetch: (req) => {
        if (req.method === 'GET' && req.path === '/v1/tenders/T-1') {
          return json(baseTender({ revision: 503, title: '详情刷新标题', archiveState: 'archived', archiveReason: 'manual', archivedAt: '2026-12-24T21:00:00+08:00', updatedAt: '2026-12-24T21:00:00+08:00' }));
        }
        return json({ error: { code: 'PRECONDITION_REQUIRED', message: '缺少 If-Match 请求头', current: OPPORTUNITY_CURRENT } }, 428);
      },
    });
    f.lifecycle.upsertTenderFromDetail('user-A', baseTender({ revision: 501, title: '旧标题' }));
    const result = await f.request('opportunity.stage', {
      method: 'PUT', path: '/v1/opportunities/opp_1/stage', json: { stage: 'following' },
      headers: { 'If-Match': 'W/"501"' },
    }, 'precondition-key');
    expect(result).toMatchObject({ ok: false, error: { code: 'PRECONDITION_REQUIRED', status: 428 } });
    expect(f.calls.filter((call) => call.method === 'PUT')).toHaveLength(1);
    const gets = f.calls.filter((call) => call.method === 'GET' && call.path === '/v1/tenders/T-1');
    expect(gets).toHaveLength(1);
    expect(gets[0]?.headers['if-none-match']).toBeUndefined();
    const row = f.lifecycle.getTender('user-A', 'T-1')!;
    expect(row).toMatchObject({ revision: 503, detailRevision: 503, title: '详情刷新标题', archiveState: 'archived', archiveReason: 'manual' });
  });

  it('TENDER_DELETED with no existing cache row never inserts a row/tombstone/broadcast and leaves the error readable (with/without current)', async () => {
    for (const withCurrent of [false, true]) {
      const f = fixture({
        fetch: () => json(withCurrent
          ? { error: { code: 'TENDER_DELETED', message: '商机已删除', current: { ...OPPORTUNITY_CURRENT, tenderId: 'T-missing', id: 'opp-missing', opportunityId: 'opp-missing' } } }
          : { error: { code: 'TENDER_DELETED', message: '商机已删除' } }, 409),
      });
      const events: unknown[] = [];
      f.lifecycle.onCacheChanged((event) => events.push(event));
      const result = await f.request('opportunity.stage', {
        method: 'PUT', path: '/v1/opportunities/opp-missing/stage', json: { stage: 'following' },
        headers: { 'If-Match': 'W/"1"' },
      }, 'missing-key');
      expect(result).toMatchObject({ ok: false, error: { code: 'TENDER_DELETED' } });
      expect(f.calls).toHaveLength(1);
      expect(f.lifecycle.listTenders('user-A')).toEqual([]);
      expect(f.lifecycle.listRemoved('user-A')).toEqual([]);
      expect(events).toEqual([]);
    }
  });

  it('contact update 409 passes contactCurrent shape through without PII or cache changes', async () => {
    const f = fixture({
      snapshot: { enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false, crm: true } },
      fetch: () => json({ error: { code: 'REVISION_CONFLICT', message: '资源已被更新', current: { id: 'ct_1', accountId: 'acc_1', name: '李四', revision: 14, updatedAt: '2026-12-24T20:00:00+08:00', phone: '13800000000' } } }, 409),
    });
    f.lifecycle.upsertTenderFromDetail('user-A', baseTender({ revision: 5 }));
    const before = JSON.stringify(f.lifecycle.getTender('user-A', 'T-1'));
    const result = await f.request('contact.update', {
      method: 'PATCH', path: '/v1/contacts/ct_1', json: { title: '新职位' },
      headers: { 'If-Match': 'W/"13"' },
    }, 'contact-conflict-key');
    expect(result).toMatchObject({ ok: false, error: { code: 'REVISION_CONFLICT', status: 409 } });
    const error = (result as { error: { contactCurrent?: Record<string, unknown> } }).error;
    expect(error.contactCurrent).toEqual({ id: 'ct_1', accountId: 'acc_1', name: '李四', revision: 14, updatedAt: '2026-12-24T20:00:00+08:00' });
    expect(JSON.stringify(result)).not.toContain('13800000000');
    expect(JSON.stringify(f.lifecycle.getTender('user-A', 'T-1'))).toBe(before);
    expect(f.calls).toHaveLength(1);
  });

  it('finalizeOpportunityWrite awaits lifecycle deletion and supports deferred result ordering', async () => {
    const f = fixture({ fetch: () => json(WRITE_RESULT) });
    f.lifecycle.upsertTenderFromDetail('user-A', baseTender({ revision: 501 }));
    let resolveDelete!: (value: boolean) => void;
    const deferred = new Promise<boolean>((resolve) => { resolveDelete = resolve; });
    const mark = vi.spyOn(f.lifecycle, 'markTenderDeleted').mockImplementation(async () => deferred);
    const events: string[] = [];
    f.lifecycle.onCacheChanged((event) => events.push(event.reason ?? ''));
    const pending = finalizeOpportunityWrite(f.runtime, 'user-A', 'opp_1', 'opportunity.stage', {
      ok: false, error: { code: 'TENDER_DELETED', message: '商机已删除' },
    });
    let settled = false;
    void pending.then(() => { settled = true; });
    await Promise.resolve();
    expect(mark).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    resolveDelete(true);
    await pending;
    expect(settled).toBe(true);
  });
});
