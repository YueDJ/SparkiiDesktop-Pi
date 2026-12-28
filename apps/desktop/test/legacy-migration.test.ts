// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuditStore } from '@sparkii/approval';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExternalServiceHub, type ExternalServiceDefinition } from '../electron/main/external-service.js';
import { createKeyStore, createKnowledgeSecretStore } from '../electron/main/runtime.js';
import { Keyring } from '../electron/main/keyring.js';
import { PlatformSession } from '../electron/main/platform-session.js';
import { loadSettings, saveSettings } from '../electron/main/settings.js';

const bases: string[] = [];
afterEach(() => {
  for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true });
});

function secrets(available = true) {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (value: string) => Buffer.from(`enc:${value}`),
    decryptString: (value: Buffer) => value.toString('utf8').replace(/^enc:/, ''),
  };
}

function json(data: unknown): Response {
  return new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
}

function radar(): ExternalServiceDefinition {
  return {
    id: 'radar',
    defaultMode: 'live',
    credentialRequired: true,
    mockTransport: async () => ({ status: 200, headers: {}, data: {} }),
  };
}

function makeHub(options: {
  dataDir: string;
  fetchImpl: typeof fetch;
  platformTicket?: () => string | null;
  platformBaseUrl?: () => string | null;
  legacyBlocked?: () => boolean;
  onPlatformAuthFailure?: () => void;
}) {
  const audit = { append: vi.fn(async (event: unknown) => event) } as unknown as AuditStore;
  const hub = new ExternalServiceHub({
    dataDir: options.dataDir,
    audit,
    safeStorage: secrets() as never,
    fetchImpl: options.fetchImpl,
    ...(options.platformTicket ? { platformTicket: options.platformTicket } : {}),
    ...(options.platformBaseUrl ? { platformBaseUrl: options.platformBaseUrl } : {}),
    ...(options.legacyBlocked ? { legacyBlocked: options.legacyBlocked } : {}),
    ...(options.onPlatformAuthFailure ? { onPlatformAuthFailure: options.onPlatformAuthFailure } : {}),
  });
  hub.register(radar());
  return hub;
}

async function configure(hub: ExternalServiceHub) {
  const result = await hub.saveConfig('session:a', 'radar', {
    mode: 'live', baseUrl: 'https://radar.example', token: 'legacy-key',
  });
  expect(result).toMatchObject({ ok: true });
}

describe('legacy connection source gate', () => {
  it('never sends the old key when a platform session exists', async () => {
    const dataDir = join(mkdtempSync(join(tmpdir(), 'legacy-gate-')), 'data');
    bases.push(dataDir);
    const fetchImpl = vi.fn(async () => json({ ok: true })) as unknown as typeof fetch;
    const hub = makeHub({
      dataDir, fetchImpl,
      platformTicket: () => 'spk_platform',
      platformBaseUrl: () => 'https://radar.example',
    });
    await configure(hub);
    const result = await hub.request('session:a', 'radar', { method: 'GET', path: '/v1/tenders' });
    expect(result.ok).toBe(true);
    const [, init] = vi.mocked(fetchImpl).mock.calls[0];
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer spk_platform');
  });

  it('sends no Authorization at all when legacy is superseded', async () => {
    const dataDir = join(mkdtempSync(join(tmpdir(), 'legacy-gate-')), 'data');
    bases.push(dataDir);
    const fetchImpl = vi.fn(async () => json({ ok: true })) as unknown as typeof fetch;
    const hub = makeHub({ dataDir, fetchImpl, legacyBlocked: () => true });
    await configure(hub);
    await hub.request('session:a', 'radar', { method: 'GET', path: '/v1/tenders' });
    const [, init] = vi.mocked(fetchImpl).mock.calls[0];
    expect(new Headers(init?.headers).get('authorization')).toBeNull();
  });

  it('blocks the old knowledge store once superseded', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'legacy-kb-'));
    bases.push(dir);
    const keyring = new Keyring(join(dir, 'keyring'), secrets() as never);
    await keyring.set('apiKey.sparkiirag', 'legacy-rag-key');
    const store = createKnowledgeSecretStore(keyring, createKeyStore(keyring), async () => true);
    expect(await store.knowledgeToken('sparkiirag')).toBeNull();
  });

  it('makes superseded configs unusable and purges credentials while keeping the address', async () => {
    const dataDir = join(mkdtempSync(join(tmpdir(), 'legacy-supersede-')), 'data');
    bases.push(dataDir);
    const fetchImpl = vi.fn(async () => json({ ok: true })) as unknown as typeof fetch;
    const hub = makeHub({ dataDir, fetchImpl });
    await configure(hub);
    await hub.supersedeLegacy();
    // B2：`disabled` 不再被翻译成 `mock`，来源也不再默认为本机。
    expect(hub.getConfig('radar')).toMatchObject({ configured: false, mode: 'disabled', superseded: true, source: 'local', managed: false });
    await expect(hub.request('session:a', 'radar', { method: 'GET', path: '/v1/tenders' }))
      .resolves.toMatchObject({ ok: false });
    await hub.purgeLegacyCredentials();
    const config = JSON.parse(readFileSync(join(dataDir, 'external-services', 'radar.json'), 'utf8')) as Record<string, unknown>;
    expect(config.baseUrl).toBe('https://radar.example');
    expect(config.tokenEncrypted).toBeUndefined();
    expect(config.mode).toBe('disabled');
    expect(config.purgedAt).toBeTruthy();
  });
});

describe('legacy 30-day cleanup', () => {
  it('runs only after thirty days and records purgedAt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'legacy-clean-'));
    bases.push(dir);
    const old = new Date(Date.now() - 31 * 24 * 60 * 60_000).toISOString();
    await saveSettings(dir, { legacy: { supersededAt: old } });
    const purge = vi.fn(async () => {});
    const session = new PlatformSession({
      dataDir: dir,
      secrets: {
        isEncryptionAvailable: () => true,
        get: async () => null,
        set: async () => {},
        delete: async () => true,
      },
      clientVersion: '3.1.8',
      fetchImpl: (async () => json({})) as typeof fetch,
      purgeLegacySecrets: purge,
    });
    await session.init();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(purge).toHaveBeenCalledTimes(1);
    expect((await loadSettings(dir)).legacy?.purgedAt).toBeTruthy();
    expect(session.diagnostics().legacyCleanupFailure).toBeUndefined();
  });

  it('does not purge before thirty days', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'legacy-clean-'));
    bases.push(dir);
    await saveSettings(dir, { legacy: { supersededAt: new Date(Date.now() - 29 * 24 * 60 * 60_000).toISOString() } });
    const purge = vi.fn(async () => {});
    const session = new PlatformSession({
      dataDir: dir,
      secrets: {
        isEncryptionAvailable: () => true,
        get: async () => null,
        set: async () => {},
        delete: async () => true,
      },
      clientVersion: '3.1.8',
      fetchImpl: (async () => json({})) as typeof fetch,
      purgeLegacySecrets: purge,
    });
    await session.init();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(purge).not.toHaveBeenCalled();
  });

  it('surfaces a cleanup failure instead of swallowing it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'legacy-clean-'));
    bases.push(dir);
    await saveSettings(dir, { legacy: { supersededAt: new Date(Date.now() - 31 * 24 * 60 * 60_000).toISOString() } });
    const registerError = vi.fn();
    const session = new PlatformSession({
      dataDir: dir,
      secrets: {
        isEncryptionAvailable: () => true,
        get: async () => null,
        set: async () => {},
        delete: async () => true,
      },
      clientVersion: '3.1.8',
      fetchImpl: (async () => json({})) as typeof fetch,
      purgeLegacySecrets: async () => { throw new Error('disk full'); },
      registerError,
    });
    await session.init();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(registerError).toHaveBeenCalledWith(expect.objectContaining({ source: 'platform-session.legacy-cleanup' }));
    expect(session.diagnostics().legacyCleanupFailure).toContain('disk full');
  });
});
