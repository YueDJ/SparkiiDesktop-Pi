// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuditStore } from '@sparkii/approval';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentDataService, AgentDataSessionRegistry } from '../electron/main/agent-data-service.js';
import { registerTenderRadarExternalService } from '../electron/main/external-service-registration.js';
import { ExternalServiceHub } from '../electron/main/external-service.js';
import type { Runtime } from '../electron/main/runtime.js';

const bases: string[] = [];
const OWNER = 'session:session-1';
const item = (id: string) => ({
  kind: 'private', id, title: `商机 ${id}`, region: '深圳', category: '直饮水',
  createdAt: '2026-11-28T00:00:00.000Z', updatedAt: '2026-11-28T00:00:00.000Z',
  attachments: [], timeline: [],
});

function fixture(options: { failSealValue?: string; fetchImpl?: typeof fetch } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'sparkii-tender-local-actions-'));
  bases.push(base);
  const audit = { append: vi.fn(async (event: Record<string, unknown>) => ({ ...event, id: 'audit', ts: Date.now() })) } as unknown as AuditStore;
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => {
      if (value === options.failSealValue) throw new Error('seal failed');
      return Buffer.concat([Buffer.from('enc:'), Buffer.from(value).reverse()]);
    },
    decryptString: (value: Buffer) => Buffer.from(value.subarray(4)).reverse().toString('utf8'),
  };
  const agentData = new AgentDataService({ dataDir: base, audit, safeStorage });
  const agentDataSessions = new AgentDataSessionRegistry();
  agentDataSessions.register('session-1', 'user-1');
  const runtime = {
    dataDir: base,
    audit,
    subject: { userId: 'user-1' },
    agentData,
    agentDataSessions,
    chatSessions: new Map(),
    executor: { register: vi.fn() },
  } as unknown as Runtime;
  const hub = new ExternalServiceHub({
    dataDir: base,
    audit,
    safeStorage,
    fetchImpl: options.fetchImpl ?? vi.fn() as unknown as typeof fetch,
    confirmAction: async () => true,
  });
  registerTenderRadarExternalService(hub, runtime);
  return { base, audit, agentData, agentDataSessions, runtime, hub };
}

async function load(hub: ExternalServiceHub) {
  const result = await hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.load', {});
  expect(result.ok).toBe(true);
  return result.ok ? result.data as { manual: Array<Record<string, unknown>>; privacyRevision: number; privacyState: string } : undefined;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true });
});

describe('tender radar local actions', () => {
  it('serializes concurrent personal saves without losing updates', async () => {
    const { hub } = fixture();
    const results = await Promise.all(['M1', 'M2', 'M3'].map((id) => hub.invokeLocalAction(
      OWNER, 'tender-radar', 'personal.manual.save', { item: item(id) },
    )));
    expect(results.every((result) => result.ok)).toBe(true);
    expect((await load(hub))?.manual.map((entry) => entry.id).sort()).toEqual(['M1', 'M2', 'M3']);
  });

  it('rejects plaintext contact references instead of persisting them', async () => {
    const { hub, agentData } = fixture();
    const result = await hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.manual.save', {
      item: { ...item('M1'), contact: { name: 'plaintext-contact', phone: { ref: 'plaintext-phone' } } },
    });
    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
    expect((await load(hub))?.manual).toEqual([]);
    const stored = await agentData.read('tender-radar', 'personal/store.json', { principalId: 'user-1', sessionId: 'session-1' });
    expect(stored.ok && stored.content).not.toContain('plaintext-contact');
  });

  it('cleans newly sealed references when the manual save mutation fails', async () => {
    const { hub, agentData } = fixture();
    const deleteSealed = vi.spyOn(agentData, 'deleteSealed');
    const result = await hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.manual.save', {
      item: { ...item('M1'), category: undefined },
      contactSecrets: { name: 'private-name', phone: 'private-phone' },
    });
    expect(result).toMatchObject({ ok: false });
    expect(deleteSealed).toHaveBeenCalledTimes(2);
    expect((await load(hub))?.manual).toEqual([]);
  });

  it('cleans the first sealed reference when a later seal fails', async () => {
    const { hub, agentData } = fixture({ failSealValue: 'private-phone' });
    const deleteSealed = vi.spyOn(agentData, 'deleteSealed');
    const result = await hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.manual.save', {
      item: item('M1'), contactSecrets: { name: 'private-name', phone: 'private-phone' },
    });
    expect(result).toMatchObject({ ok: false });
    expect(deleteSealed).toHaveBeenCalledTimes(1);
    expect((await load(hub))?.manual).toEqual([]);
  });

  it('stores equal contact values under independent sealed references', async () => {
    const { hub, agentData } = fixture();
    expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.manual.save', {
      item: item('M1'), contactSecrets: { name: 'same-private', phone: 'same-private' },
    })).toMatchObject({ ok: true });
    const contact = (await load(hub))?.manual[0].contact as { name: { ref: string }; phone: { ref: string } };
    expect(contact.name.ref).not.toBe(contact.phone.ref);
    expect(await agentData.unseal('tender-radar', contact.name.ref, { principalId: 'user-1', sessionId: 'session-1' }))
      .toMatchObject({ ok: true, value: 'same-private' });
    expect(await agentData.unseal('tender-radar', contact.phone.ref, { principalId: 'user-1', sessionId: 'session-1' }))
      .toMatchObject({ ok: true, value: 'same-private' });
  });

  it('preserves contact references and fails closed when ciphertext deletion fails', async () => {
    const { hub, agentData } = fixture();
    expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.manual.save', {
      item: item('M1'), contactSecrets: { name: 'private-name', phone: 'private-phone' },
    })).toMatchObject({ ok: true });
    const before = await load(hub);
    const contact = before?.manual[0].contact as { name: { ref: string }; phone: { ref: string } };
    const deleteSealed = vi.spyOn(agentData, 'deleteSealed').mockResolvedValue({ ok: false, error: { code: 'IO', message: 'delete failed' } });
    expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.contact.delete', { ownerId: 'M1' }))
      .toMatchObject({ ok: false, error: { code: 'IO' } });
    expect(deleteSealed).toHaveBeenCalledTimes(1);
    expect((await load(hub))?.manual[0].contact).toEqual(contact);
    expect(await agentData.unseal('tender-radar', contact.name.ref, { principalId: 'user-1', sessionId: 'session-1' }))
      .toMatchObject({ ok: true, value: 'private-name' });
  });

  it('removes contact references only after every ciphertext is deleted', async () => {
    const { hub, agentData } = fixture();
    expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.manual.save', {
      item: item('M1'), contactSecrets: { name: 'private-name', phone: 'private-phone' },
    })).toMatchObject({ ok: true });
    const contact = (await load(hub))?.manual[0].contact as { name: { ref: string }; phone: { ref: string } };
    expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.contact.delete', { ownerId: 'M1' }))
      .toMatchObject({ ok: true });
    expect((await load(hub))?.manual[0].contact).toBeUndefined();
    expect(await agentData.unseal('tender-radar', contact.name.ref, { principalId: 'user-1', sessionId: 'session-1' }))
      .toMatchObject({ ok: false });
    expect(await agentData.unseal('tender-radar', contact.phone.ref, { principalId: 'user-1', sessionId: 'session-1' }))
      .toMatchObject({ ok: false });
  });

  it('sanitizes malformed nested records at the main store boundary', async () => {
    const { hub, agentData } = fixture();
    const validTender = {
      id: 'T-1', title: '团队商机', kind: 'announcement', buyer: '采购单位', region: '广州', category: '直饮水',
      publishedAt: '2026-11-01', updatedAt: '2026-11-01', version: 1, sources: [], summary: '团队摘要',
      hasDetail: false, privacy: 'team',
    };
    await agentData.write('tender-radar', 'personal/store.json', JSON.stringify({
      manual: [{ ...item('M1'), timeline: [null], attachments: [null] }],
      shared: [], isolatedSessions: [], overlays: { 'T-1': 'bad', 'T-2': [null] },
      cachedTenders: [{ id: 'T-bad', privacy: 'team' }, validTender],
      privacy: { privateModelAllowed: false, personalContextAllowed: false }, privacyRevision: 0, privacyState: 'active',
    }), { principalId: 'user-1', sessionId: 'session-1' });
    const result = await hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.load', {});
    expect(result.ok).toBe(true);
    expect(result.ok ? result.data : undefined).toMatchObject({
      manual: [], overlays: { 'T-2': [] },
    });
    // 平台商机副本已删除：读到旧键时原位清理，磁盘上不再保留。
    expect(result.ok ? result.data : {}).not.toHaveProperty('cachedTenders');
    const stored = await agentData.read('tender-radar', 'personal/store.json', { principalId: 'user-1', sessionId: 'session-1' });
    expect(stored.ok ? stored.content : '').not.toContain('cachedTenders');
  });

  it('fails closed when persisted privacy metadata is malformed', async () => {
    const { hub, agentData } = fixture();
    await agentData.write('tender-radar', 'personal/store.json', JSON.stringify({
      manual: [], shared: [], overlays: {}, isolatedSessions: [],
      privacy: { privateModelAllowed: 'yes', personalContextAllowed: false }, privacyRevision: 0, privacyState: 'active',
    }), { principalId: 'user-1', sessionId: 'session-1' });
    expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.load', {}))
      .toMatchObject({ ok: false, error: { code: 'LOCAL_STORE_INVALID' } });
  });

  it('refuses old session admission when the privacy store disappears', async () => {
    const { runtime, agentData, agentDataSessions } = fixture();
    expect(await runtime.sessionCreated!('session-1', 'tender-radar')).toEqual({ ok: true });
    expect(await runtime.sessionPromptGuard!('session-1', 'tender-radar')).toEqual({ ok: true });
    expect(await agentData.delete('tender-radar', 'personal/store.json', { principalId: 'user-1', sessionId: 'session-1' }))
      .toEqual({ ok: true });
    expect(await runtime.sessionPromptGuard!('session-1', 'tender-radar'))
      .toMatchObject({ ok: false, error: { code: 'SESSION_ISOLATION_UNAVAILABLE' } });
    expect(agentDataSessions.principalForSession('session-1')?.principalId).toBe('user-1');
  });

  it('production registration allows team reads from a missing local store and never reads personal/store.json', async () => {
    const calls: string[] = [];
    const jsonResponse = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
    const fetchImpl = vi.fn(async (input: URL | RequestInfo) => {
      const url = new URL(String(input));
      calls.push(`${url.pathname}`);
      if (url.pathname === '/v1/me') return jsonResponse({ userId: 'user-1', tenantId: 'tenant-1', roles: ['admin'] });
      if (url.pathname === '/v1/tenders/T-platform-9') return jsonResponse({
        id: 'T-platform-9', privacy: 'team', title: 'Platform team tender',
        analysisSummary: { analysisId: 'A-platform-9', type: 'team', version: 2, status: 'succeeded' },
      });
      if (url.pathname === '/v1/analyses/A-platform-9') return jsonResponse({
        analysisId: 'A-platform-9', tenderId: 'T-platform-9', type: 'team', visibility: 'team', version: 2, status: 'succeeded',
      });
      return new Response(JSON.stringify({ error: 'not found' }), { status: 404, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const { hub, agentData } = fixture({ fetchImpl });
    expect(await hub.saveConfig(OWNER, 'tender-radar', {
      mode: 'live', baseUrl: 'https://radar.example', token: 'tool-secret',
    })).toMatchObject({ ok: true });
    calls.length = 0;
    const readSpy = vi.spyOn(agentData, 'read');
    const tender = await hub.invokeTool('tender-radar', 'tender.get', { targetTenderId: 'T-platform-9' }, OWNER);
    expect(tender).toMatchObject({ ok: true, data: { id: 'T-platform-9', title: 'Platform team tender' } });
    const analysis = await hub.invokeTool('tender-radar', 'analysis.get', { targetTenderId: 'T-platform-9' }, OWNER);
    expect(analysis).toMatchObject({ ok: true, data: { analysisId: 'A-platform-9', tenderId: 'T-platform-9' } });
    expect(readSpy.mock.calls.filter(([, path]) => path === 'personal/store.json')).toHaveLength(0);
    expect(JSON.stringify(tender)).not.toContain('known team catalogue');
    expect(calls).toContain('/v1/tenders/T-platform-9');
    expect(calls).toContain('/v1/analyses/A-platform-9');
  });

  it('invalidates old sessions across a persisted revocation recovery', async () => {
    const { hub, runtime, agentDataSessions } = fixture();
    const principal = { principalId: 'user-1', sessionId: 'session-1' };
    expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.privacy.prepare', {
      privacy: { privateModelAllowed: true, personalContextAllowed: true },
    })).toMatchObject({ ok: true });
    expect(await runtime.sessionCreated!('session-1', 'tender-radar')).toEqual({ ok: true });
    expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.privacy.prepare', {
      privacy: { privateModelAllowed: false, personalContextAllowed: false },
    })).toMatchObject({ ok: true, data: { revision: 1, restricting: true } });
    expect(await runtime.sessionPromptGuard!('session-1', 'tender-radar'))
      .toMatchObject({ ok: false, error: { code: 'SESSION_ISOLATED' } });

    expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'personal.privacy.recover', {}))
      .toMatchObject({ ok: true, data: { recovered: true } });
    expect(await runtime.sessionPromptGuard!('session-1', 'tender-radar'))
      .toMatchObject({ ok: false, error: { code: 'SESSION_ISOLATED' } });
    agentDataSessions.register('session-2', 'user-1');
    expect(await runtime.sessionCreated!('session-2', 'tender-radar')).toEqual({ ok: true });
    expect(await runtime.sessionPromptGuard!('session-2', 'tender-radar')).toEqual({ ok: true });
    expect((await load(hub))?.privacyRevision).toBe(2);
    expect(principal.sessionId).toBe('session-1');
  });

  it('persists and reads validated per-session privacy flags on disk through the main action', async () => {
    const { hub, agentData } = fixture();
    const record = {
      privateModelAllowed: true,
      personalContextAllowed: false,
      recordedAt: '2026-12-16T00:00:00.000Z',
      lastContext: { mode: 'tender' as const, tenderId: 'T-1' },
    };
    expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'session.flags.write', { sessionId: 'session-1', record }))
      .toEqual({ ok: true, data: { record } });
    const stored = await agentData.read('tender-radar', 'privacy/session-flags/session-1.json', { principalId: 'user-1', sessionId: 'session-1' });
    expect(stored.ok && JSON.parse(stored.content)).toEqual(record);
    expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'session.flags.read', { sessionId: 'session-1' }))
      .toEqual({ ok: true, data: { record } });
    // Missing or corrupt ledgers read as "no record", never as guessed defaults.
    expect(await hub.invokeLocalAction('desktop:user-1', 'tender-radar', 'session.flags.read', { sessionId: 'session-missing' }))
      .toEqual({ ok: true, data: { record: null } });
    expect(await agentData.write('tender-radar', 'privacy/session-flags/session-1.json', 'not json', { principalId: 'user-1', sessionId: 'session-1' }))
      .toEqual({ ok: true });
    expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'session.flags.read', { sessionId: 'session-1' }))
      .toEqual({ ok: true, data: { record: null } });
  });

  it('rejects malicious session ids, invalid flag schemas and cross-session access', async () => {
    const { hub, agentData, runtime } = fixture();
    const record = { privateModelAllowed: true, personalContextAllowed: true, recordedAt: '2026-12-16T00:00:00.000Z' };
    for (const sessionId of ['../other', 'a/b', 'a\\b', '', 7, null]) {
      expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'session.flags.read', { sessionId }))
        .toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
      expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'session.flags.write', { sessionId, record }))
        .toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
    }
    for (const bad of [
      null,
      { privateModelAllowed: 'yes', personalContextAllowed: false, recordedAt: '' },
      { privateModelAllowed: true, personalContextAllowed: false },
      { privateModelAllowed: true, personalContextAllowed: false, recordedAt: '' , lastContext: { mode: 'tmr' } },
      { privateModelAllowed: true, personalContextAllowed: false, recordedAt: '', lastContext: { mode: 'tender', tenderId: 9 } },
    ]) {
      expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'session.flags.write', { sessionId: 'session-1', record: bad }))
        .toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
    }
    // A session-scoped principal cannot read or overwrite another session's ledger.
    runtime.agentDataSessions!.register('session-2', 'user-1');
    expect(await hub.invokeLocalAction(OWNER, 'tender-radar', 'session.flags.write', { sessionId: 'session-2', record }))
      .toMatchObject({ ok: false, error: { code: 'PRINCIPAL_DENIED' } });
    expect(await hub.invokeLocalAction('session:session-1', 'tender-radar', 'session.flags.read', { sessionId: 'session-2' }))
      .toMatchObject({ ok: false, error: { code: 'PRINCIPAL_DENIED' } });
    // The desktop principal of the same user keeps read access to history sessions.
    expect(await hub.invokeLocalAction('desktop:user-1', 'tender-radar', 'session.flags.read', { sessionId: 'session-2' }))
      .toEqual({ ok: true, data: { record: null } });
    // Another principal has a separate namespace and cannot see user-1's session flags.
    runtime.agentDataSessions!.register('session-other', 'user-2');
    expect(await hub.invokeLocalAction('session:session-other', 'tender-radar', 'session.flags.read', { sessionId: 'session-other' }))
      .toEqual({ ok: true, data: { record: null } });
    expect(await agentData.read('tender-radar', 'privacy/session-flags/session-other.json', { principalId: 'user-2', sessionId: 'session-other' }))
      .toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });
});
