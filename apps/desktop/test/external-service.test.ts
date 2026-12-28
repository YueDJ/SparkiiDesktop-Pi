// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuditStore } from '@sparkii/approval';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConnectorRequest } from '../electron/preload/api-types.js';
import { ExternalServiceHub, type ExternalServiceDefinition } from '../electron/main/external-service.js';

const bases: string[] = [];
const TOKEN = 'super-secret-token-value';

function fakeStorage(available = true) {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (value: string) => Buffer.concat([Buffer.from('enc:'), Buffer.from(value).reverse()]),
    decryptString: (value: Buffer) => {
      const bytes = Buffer.from(value);
      if (!bytes.subarray(0, 4).equals(Buffer.from('enc:'))) throw new Error('corrupt credential');
      return Buffer.from(bytes.subarray(4)).reverse().toString('utf8');
    },
  };
}

function headerRecord(init?: RequestInit): Record<string, string> {
  const raw = init?.headers;
  if (!raw) return {};
  if (raw instanceof Headers) return Object.fromEntries(raw.entries());
  if (Array.isArray(raw)) return Object.fromEntries(raw);
  return { ...(raw as Record<string, string>) };
}

function json(data: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(data), { status: init.status ?? 200, headers: { 'content-type': 'application/json', ...init.headers } });
}

function definition(
  mockTransport = vi.fn(async () => ({ status: 200, headers: {}, data: { mock: true } })),
  subscriptionComplete: ExternalServiceDefinition['subscriptionComplete'] = () => true,
): ExternalServiceDefinition {
  return {
    id: 'radar', defaultMode: 'live', credentialRequired: true, mockTransport, subscriptionComplete,
    rendererAction: async ({ action, request, transport, confirm }) => {
      if (action !== 'test.write' || !await confirm('test write')) {
        return { ok: false, error: { code: 'ACTION_DENIED', message: 'action denied' } };
      }
      return transport(request);
    },
  };
}

function fixture(fetchImpl: typeof fetch = vi.fn(async () => json({ ok: true })) as unknown as typeof fetch, serviceDefinition?: ExternalServiceDefinition) {
  const base = mkdtempSync(join(tmpdir(), 'sparkii-external-service-'));
  bases.push(base);
  const dataDir = join(base, 'data');
  const events: Array<Record<string, unknown>> = [];
  const audit = { append: vi.fn(async (event: Record<string, unknown>) => {
    events.push(event);
    return { ...event, id: 'audit', ts: Date.now() };
  }) } as unknown as AuditStore;
  const mockTransport = vi.fn(async () => ({ status: 200, headers: {}, data: { mock: true } }));
  const service = serviceDefinition ?? definition(mockTransport);
  const hub = new ExternalServiceHub({ dataDir, audit, safeStorage: fakeStorage(), fetchImpl, confirmAction: async () => true });
  hub.register(service);
  return { base, dataDir, events, audit, fetchImpl, hub, mockTransport };
}

async function configure(hub: ExternalServiceHub, overrides: Partial<{ mode: 'mock' | 'live'; baseUrl: string; token: string; timeoutMs: number }> = {}) {
  const result = await hub.saveConfig('session:a', 'radar', {
    mode: 'live', baseUrl: 'https://radar.example', token: TOKEN, ...overrides,
  });
  expect(result).toMatchObject({ ok: true });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true });
});

describe('P-TR3 configuration and credential privacy', () => {
  it('injects the token only in main and never returns it in config or audit', async () => {
    const fetchImpl = vi.fn(async () => json({ value: 1 }, { headers: { 'set-cookie': 'session=secret', authorization: 'Bearer response-secret', 'x-request-id': 'req-1' } })) as unknown as typeof fetch;
    const { hub, dataDir, events } = fixture(fetchImpl);
    const saved = await hub.saveConfig('session:a', 'radar', { mode: 'live', baseUrl: 'https://radar.example', token: TOKEN });
    expect(JSON.stringify(saved)).not.toContain(TOKEN);
    expect(JSON.stringify(hub.getConfig('radar'))).not.toContain(TOKEN);
    const configText = readFileSync(join(dataDir, 'external-services', 'radar.json'), 'utf8');
    expect(configText).not.toContain(TOKEN);
    const result = await hub.request('session:a', 'radar', { method: 'GET', path: '/v1/me' });
    expect(result).toMatchObject({ ok: true, requestId: 'req-1' });
    if (result.ok) {
      expect(result.headers.authorization).toBeUndefined();
      expect(result.headers['set-cookie']).toBeUndefined();
    }
    const [, init] = vi.mocked(fetchImpl).mock.calls[0];
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${TOKEN}`);
    expect(init?.redirect).toBe('error');
    expect(JSON.stringify(events)).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it.each([
    { baseUrl: 'https://evil.example', tokenOrigin: 'https://radar.example' },
    { baseUrl: 'https://radar.example', tokenOrigin: undefined },
  ])('rejects a credential whose origin binding no longer matches %j', async (tampered) => {
    const { hub, dataDir, fetchImpl } = fixture();
    await configure(hub);
    const file = join(dataDir, 'external-services', 'radar.json');
    const config = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    const next = { ...config, ...tampered };
    if (tampered.tokenOrigin === undefined) delete next.tokenOrigin;
    writeFileSync(file, JSON.stringify(next));
    vi.mocked(fetchImpl).mockClear();
    expect(await hub.request('session:a', 'radar', { method: 'GET', path: '/v1/me' }))
      .toMatchObject({ ok: false, error: { code: 'CREDENTIAL_ORIGIN_MISMATCH' } });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('does not fall back to mock when live is unconfigured', async () => {
    const { hub, fetchImpl, mockTransport } = fixture();
    const result = await hub.request('session:a', 'radar', { method: 'GET', path: '/v1/me' });
    expect(result).toMatchObject({ ok: false, error: { code: 'NOT_CONFIGURED' } });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(mockTransport).not.toHaveBeenCalled();
  });

  it('fails closed on DPAPI loss and corrupted ciphertext', async () => {
    const { hub, dataDir } = fixture();
    expect(await hub.saveConfig('session:a', 'radar', { mode: 'live', baseUrl: 'https://radar.example', token: TOKEN })).toMatchObject({ ok: true });
    const file = join(dataDir, 'external-services', 'radar.json');
    const config = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...config, tokenEncrypted: 'not-base64!' }));
    expect(await hub.request('session:a', 'radar', { method: 'GET', path: '/v1/me' })).toMatchObject({ ok: false, error: { code: 'CREDENTIAL_CORRUPT' } });
    const unavailable = new ExternalServiceHub({ dataDir: join(dataDir, 'unavailable'), audit: { append: async () => ({}) } as unknown as AuditStore, safeStorage: fakeStorage(false), fetchImpl: vi.fn() as unknown as typeof fetch });
    unavailable.register(definition());
    expect(await unavailable.saveConfig('session:a', 'radar', { mode: 'live', baseUrl: 'https://radar.example', token: TOKEN })).toMatchObject({ ok: false, error: { code: 'DPAPI_UNAVAILABLE' } });
  });

  it('deletes the stored credential without changing mode or base URL', async () => {
    const { hub, dataDir } = fixture();
    await configure(hub);
    expect(await hub.deleteCredential('session:a', 'radar')).toEqual({ ok: true });
    const text = readFileSync(join(dataDir, 'external-services', 'radar.json'), 'utf8');
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain('tokenEncrypted');
    expect(hub.getConfig('radar')).toMatchObject({ mode: 'live', baseUrl: 'https://radar.example', configured: false });
  });

  it.each(['https://radar.example', 'http://localhost:8080', 'http://127.0.0.1', 'http://10.2.3.4', 'http://192.168.1.2', 'http://172.16.0.1', 'http://[::1]:8080'])('accepts controlled origin %s', async (baseUrl) => {
    const { hub } = fixture();
    expect(await hub.saveConfig('session:a', 'radar', { mode: 'live', baseUrl, token: TOKEN })).toMatchObject({ ok: true });
  });

  it.each(['http://radar.example', 'http://172.32.0.1', 'https://user:pass@radar.example', 'https://radar.example/path', 'https://radar.example?x=1', 'https://radar.example#x', 'file:///tmp/x', '//radar.example'])('rejects unsafe base URL %s', async (baseUrl) => {
    const { hub, fetchImpl } = fixture();
    expect(await hub.saveConfig('session:a', 'radar', { mode: 'live', baseUrl, token: TOKEN })).toMatchObject({ ok: false });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('platform ticket and verified roles (no 12h exchange)', () => {
  const userDefinition = (): ExternalServiceDefinition => ({ ...definition(), configRole: 'admin' });

  it('uses the platform ticket for requests and identity without any exchange call', async () => {
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push(url.pathname);
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer spk_platform');
      if (url.pathname === '/v1/me') return json({ userId: 'alice', tenantId: 'tenant-1', roles: ['admin'] });
      return json({ ok: true });
    }) as unknown as typeof fetch;
    const base = mkdtempSync(join(tmpdir(), 'sparkii-no-exchange-'));
    bases.push(base);
    const dataDir = join(base, 'data');
    const audit = { append: vi.fn(async (event: unknown) => event) } as unknown as AuditStore;
    // 与装配根一致：三个选项从**同一个**平台会话事实推导。旧测试造了
    // `platformTicket: 'spk' + legacyBlocked: false`——生产不可能出现（有票恰好
    // 会让闸门为真），于是它一直在给“平台分支不可达”发绿灯。
    const ticket: string | null = 'spk_platform';
    const hub = new ExternalServiceHub({
      dataDir, audit, safeStorage: fakeStorage(), fetchImpl,
      platformTicket: () => ticket,
      platformRoute: () => ticket !== null,
      platformManaged: () => ticket !== null,
      legacyBlocked: () => ticket !== null,
      platformBaseUrl: () => 'https://radar.example',
    });
    hub.register(userDefinition());
    // 托管态下 saveConfig 本来就被闸门拒绝（步 8）；写一份旧文件只用来证明
    // 请求路径完全不看它的凭据/地址，而是用平台票 + 平台 origin。
    mkdirSync(join(dataDir, 'external-services'), { recursive: true });
    writeFileSync(join(dataDir, 'external-services', 'radar.json'), JSON.stringify({
      mode: 'live', baseUrl: 'https://radar.example',
      tokenEncrypted: fakeStorage().encryptString(TOKEN).toString('base64'), tokenOrigin: 'https://radar.example',
    }));
    expect(await hub.request('session:a', 'radar', { method: 'GET', path: '/v1/tenders' })).toMatchObject({ ok: true });
    expect(await hub.identity('session:a', 'radar')).toEqual({ userId: 'alice', tenantId: 'tenant-1', roles: ['admin'] });
    expect(calls).not.toContain('/v1/auth/token');
    // 12h 票与兑换凭据都不再落盘。
    expect(readFileSync(join(dataDir, 'external-services', 'radar.json'), 'utf8')).not.toContain('userToken');
  });

  it('routes to the platform origin even when the stored file still points at an old host (P1)', async () => {
    const origins: string[] = [];
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      origins.push(url.origin);
      urls.push(url.toString());
      return json({ ok: true });
    }) as unknown as typeof fetch;
    const base = mkdtempSync(join(tmpdir(), 'sparkii-platform-origin-'));
    bases.push(base);
    const dataDir = join(base, 'data');
    const events: Array<Record<string, unknown>> = [];
    const audit = {
      append: vi.fn(async (event: Record<string, unknown>) => { events.push(event); return event; }),
    } as unknown as AuditStore;
    const ticket = 'spk_platform';
    const hub = new ExternalServiceHub({
      dataDir, audit, safeStorage: fakeStorage(), fetchImpl,
      platformTicket: () => ticket,
      platformRoute: () => true,
      platformManaged: () => true,
      legacyBlocked: () => true,
      platformBaseUrl: () => 'https://platform.example',
    });
    hub.register(definition());
    // 旧文件里还是旧 host：平台态下它必须一次也不被使用。
    mkdirSync(join(dataDir, 'external-services'), { recursive: true });
    writeFileSync(join(dataDir, 'external-services', 'radar.json'), JSON.stringify({
      mode: 'live', baseUrl: 'http://127.0.0.1:8000', tokenEncrypted: Buffer.from('enc:' + TOKEN).toString('base64'), tokenOrigin: 'http://127.0.0.1:8000',
    }));
    expect(await hub.request('session:a', 'radar', { method: 'GET', path: '/v1/tenders' })).toMatchObject({ ok: true });
    expect(origins).toEqual(['https://platform.example']);
    // 路径是客户端常量 `/v1`，不是 server.radar_prefix / api_prefix 拼出来的。
    expect(urls).toEqual(['https://platform.example/v1/tenders']);
    // 诊断可读：审计的 request 事件带 origin，且整条审计里没有旧 host。
    const request = events.find((event) => event.action === 'connector.request');
    expect(String(request?.payloadSummary)).toContain('origin=https://platform.example');
    expect(JSON.stringify(events)).not.toContain('127.0.0.1:8000');
  });

  it('reads and supersedes a legacy file whose baseUrl is the platform cleartext origin', async () => {
    const seen: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      seen.push(new URL(String(input)).origin);
      return json({ ok: true });
    }) as unknown as typeof fetch;
    const base = mkdtempSync(join(tmpdir(), 'sparkii-legacy-cleartext-'));
    bases.push(base);
    const dataDir = join(base, 'data');
    const ticket = 'spk_platform';
    const hub = new ExternalServiceHub({
      dataDir, audit: { append: vi.fn(async (event: unknown) => event) } as unknown as AuditStore,
      safeStorage: fakeStorage(), fetchImpl, platformTicket: () => ticket,
      platformRoute: () => true, platformManaged: () => true, legacyBlocked: () => true,
      platformBaseUrl: () => 'http://203.0.113.9',
      platformLoginOrigin: () => 'http://203.0.113.9',
    });
    hub.register(definition());
    mkdirSync(join(dataDir, 'external-services'), { recursive: true });
    // 真机复现（owner 的 tender-radar.json）：旧文件里就是平台同一个明文 origin。
    // 读配置时必须用与请求相同的白名单，否则 getConfig / supersede 都会直接抛
    // 'cleartext HTTP is allowed only for loopback/private development origins'。
    writeFileSync(join(dataDir, 'external-services', 'radar.json'), JSON.stringify({
      mode: 'live', baseUrl: 'http://203.0.113.9',
      tokenEncrypted: fakeStorage().encryptString('legacy-key').toString('base64'),
      tokenOrigin: 'http://203.0.113.9',
    }));
    expect(hub.getConfig('radar')).toMatchObject({ configured: true, baseUrl: 'http://203.0.113.9' });
    expect(await hub.request('session:a', 'radar', { method: 'GET', path: '/v1/tenders' })).toMatchObject({ ok: true });
    expect(seen).toEqual(['http://203.0.113.9']);

    await hub.supersedeLegacy();
    const stored = JSON.parse(readFileSync(join(dataDir, 'external-services', 'radar.json'), 'utf8')) as Record<string, unknown>;
    expect(stored).toMatchObject({ mode: 'disabled', superseded: true, baseUrl: 'http://203.0.113.9' });
  });

  it('maps a plain-text 404 to ROUTE_NOT_FOUND and logs the server request id', async () => {
    const fetchImpl = vi.fn(async () => new Response('404 page not found', {
      status: 404,
      headers: { 'content-type': 'text/plain', 'x-request-id': 'srv-req-123' },
    })) as unknown as typeof fetch;
    const base = mkdtempSync(join(tmpdir(), 'sparkii-route-404-'));
    bases.push(base);
    const dataDir = join(base, 'data');
    const log = vi.fn();
    const ticket = 'spk_platform';
    const hub = new ExternalServiceHub({
      dataDir, audit: { append: vi.fn(async (event: unknown) => event) } as unknown as AuditStore,
      safeStorage: fakeStorage(), fetchImpl, platformTicket: () => ticket,
      platformRoute: () => true, platformManaged: () => true, legacyBlocked: () => true,
      platformBaseUrl: () => 'https://radar.example',
      platformLoginOrigin: () => 'https://radar.example',
      log,
    });
    hub.register(definition());
    mkdirSync(join(dataDir, 'external-services'), { recursive: true });
    writeFileSync(join(dataDir, 'external-services', 'radar.json'), JSON.stringify({ mode: 'live', baseUrl: 'https://radar.example' }));
    const result = await hub.request('session:a', 'radar', { method: 'GET', path: '/v1/does-not-exist' });
    // `/v1` 未匹配路径是纯文本 404，不是信封：不能崩在 JSON 解析上。
    expect(result).toMatchObject({ ok: false, error: { code: 'ROUTE_NOT_FOUND', status: 404 } });
    const failed = log.mock.calls.filter(([, msg]) => msg === 'external_request_failed');
    expect(failed).toHaveLength(1);
    expect(failed[0][2]).toMatchObject({
      service: 'radar', path: '/v1/does-not-exist', origin: 'https://radar.example',
      status: 404, requestId: 'srv-req-123', errorCode: 'ROUTE_NOT_FOUND', nonJson: 'text/plain',
    });
  });

  it('treats a superseded (disabled) config as platform-managed instead of failing', async () => {
    const fetchImpl = vi.fn(async () => json({ ok: true })) as unknown as typeof fetch;
    const base = mkdtempSync(join(tmpdir(), 'sparkii-platform-disabled-'));
    bases.push(base);
    const dataDir = join(base, 'data');
    const hub = new ExternalServiceHub({
      dataDir, audit: { append: vi.fn(async (event: unknown) => event) } as unknown as AuditStore,
      safeStorage: fakeStorage(), fetchImpl,
      platformTicket: () => 'spk_platform',
      platformRoute: () => true,
      platformManaged: () => true,
      legacyBlocked: () => true,
      platformBaseUrl: () => 'https://platform.example',
    });
    hub.register(definition());
    mkdirSync(join(dataDir, 'external-services'), { recursive: true });
    writeFileSync(join(dataDir, 'external-services', 'radar.json'), JSON.stringify({
      mode: 'disabled', baseUrl: 'https://old.example', superseded: true,
    }));
    // 托管态：文件里的 disabled 是平台接管，界面要说「由平台提供」而不是「已停用」。
    expect(hub.getConfig('radar')).toMatchObject({
      configured: true, mode: 'disabled', superseded: true, source: 'platform', managed: true, baseUrl: 'https://platform.example',
    });
    expect(await hub.request('session:a', 'radar', { method: 'GET', path: '/v1/tenders' })).toMatchObject({ ok: true });
    const [, init] = vi.mocked(fetchImpl).mock.calls[0];
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer spk_platform');
  });

  it('refuses config writes while platform-managed and never writes the file', async () => {
    const base = mkdtempSync(join(tmpdir(), 'sparkii-platform-write-gate-'));
    bases.push(base);
    const dataDir = join(base, 'data');
    const hub = new ExternalServiceHub({
      dataDir, audit: { append: vi.fn(async (event: unknown) => event) } as unknown as AuditStore,
      safeStorage: fakeStorage(), fetchImpl: vi.fn(async () => json({ ok: true })) as unknown as typeof fetch,
      platformTicket: () => 'spk_platform',
      platformRoute: () => true,
      platformManaged: () => true,
      legacyBlocked: () => true,
      platformBaseUrl: () => 'https://platform.example',
    });
    hub.register(definition());
    expect(await hub.saveConfig('session:a', 'radar', { mode: 'live', baseUrl: 'https://old.example', token: TOKEN }))
      .toMatchObject({ ok: false, error: { code: 'PLATFORM_MANAGED' } });
    expect(existsSync(join(dataDir, 'external-services', 'radar.json'))).toBe(false);
  });

  it('allows cleartext only when the bootstrap origin matches the login origin, logs it once, and still rejects a hand-filled public HTTP origin', async () => {
    const seen: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      seen.push(new URL(String(input)).origin);
      return json({ ok: true });
    }) as unknown as typeof fetch;
    const base = mkdtempSync(join(tmpdir(), 'sparkii-platform-cleartext-'));
    bases.push(base);
    const dataDir = join(base, 'data');
    const ticket = 'spk_platform';
    const log = vi.fn();
    const hub = new ExternalServiceHub({
      dataDir, audit: { append: vi.fn(async (event: unknown) => event) } as unknown as AuditStore,
      safeStorage: fakeStorage(), fetchImpl, platformTicket: () => ticket,
      platformRoute: () => true, platformManaged: () => true, legacyBlocked: () => true,
      platformBaseUrl: () => 'http://203.0.113.9',
      platformLoginOrigin: () => 'http://203.0.113.9',
      log,
    });
    hub.register(definition());
    mkdirSync(join(dataDir, 'external-services'), { recursive: true });
    writeFileSync(join(dataDir, 'external-services', 'radar.json'), JSON.stringify({ mode: 'live', baseUrl: 'http://127.0.0.1:8000' }));
    // 平台下发与登录地址同源：现网 http://1.94.55.61，登录已走同一条连接，雷达不能反着拒绝。
    expect(await hub.request('session:a', 'radar', { method: 'GET', path: '/v1/tenders' })).toMatchObject({ ok: true });
    expect(await hub.request('session:a', 'radar', { method: 'GET', path: '/v1/news' })).toMatchObject({ ok: true });
    expect(seen).toEqual(['http://203.0.113.9', 'http://203.0.113.9']);
    // 一次性可数日志：两次请求只一行，字段可用 event/origin/reason 检索。
    const plaintextLogs = log.mock.calls.filter(([, msg]) => String(msg).includes('plaintext_origin_allowed'));
    expect(plaintextLogs).toHaveLength(1);
    expect(String(plaintextLogs[0][1])).toContain('origin=http://203.0.113.9');
    expect(String(plaintextLogs[0][1])).toContain('reason=platform_issued');
    expect(plaintextLogs[0][2]).toMatchObject({ event: 'plaintext_origin_allowed', origin: 'http://203.0.113.9', reason: 'platform_issued' });

    // 被篡改的 bootstrap：下发 origin 与登录地址不同源 → 仍拒绝。
    const tampered = new ExternalServiceHub({
      dataDir: join(base, 'tampered'),
      audit: { append: vi.fn(async (event: unknown) => event) } as unknown as AuditStore,
      safeStorage: fakeStorage(), fetchImpl, platformTicket: () => ticket,
      platformRoute: () => true, platformManaged: () => true, legacyBlocked: () => true,
      platformBaseUrl: () => 'http://203.0.113.9',
      platformLoginOrigin: () => 'http://198.51.100.7',
    });
    tampered.register(definition());
    mkdirSync(join(base, 'tampered', 'external-services'), { recursive: true });
    writeFileSync(join(base, 'tampered', 'external-services', 'radar.json'), JSON.stringify({ mode: 'live', baseUrl: 'http://127.0.0.1:8000' }));
    expect(await tampered.request('session:a', 'radar', { method: 'GET', path: '/v1/tenders' }))
      .toMatchObject({ ok: false, error: { code: 'CONNECTOR_IO' } });

    // 手填的明文公网地址（非平台 origin）仍被拒绝：saveConfig 直接拦住。
    const strict = new ExternalServiceHub({
      dataDir: join(base, 'strict'),
      audit: { append: vi.fn(async (event: unknown) => event) } as unknown as AuditStore,
      safeStorage: fakeStorage(), fetchImpl,
    });
    strict.register(definition());
    expect(await strict.saveConfig('session:a', 'radar', { mode: 'live', baseUrl: 'http://203.0.113.9', token: TOKEN }))
      .toMatchObject({ ok: false });
  });

  it('sends x-client-version on platform requests and refuses renderer spoofing', async () => {
    const seen: Array<Record<string, string>> = [];
    const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      seen.push(headerRecord(init));
      return json({ ok: true });
    }) as unknown as typeof fetch;
    const base = mkdtempSync(join(tmpdir(), 'sparkii-version-header-'));
    bases.push(base);
    const hub = new ExternalServiceHub({
      dataDir: join(base, 'data'),
      audit: { append: vi.fn(async (event: unknown) => event) } as unknown as AuditStore,
      safeStorage: fakeStorage(),
      fetchImpl,
      platformTicket: () => 'spk_platform',
      platformBaseUrl: () => 'https://radar.example',
      clientVersion: '3.1.8',
    });
    hub.register(definition());
    expect(await hub.request('session:a', 'radar', { method: 'GET', path: '/v1/tenders' })).toMatchObject({ ok: true });
    expect(seen[0]['x-client-version']).toBe('3.1.8');
    expect(seen[0]['x-request-id']).toBeTruthy();
    // renderer 不能自带/覆盖版本头（属于受保护头）。
    const spoof = await hub.request('session:a', 'radar', {
      method: 'GET', path: '/v1/tenders', headers: { 'x-client-version': '9.9.9' },
    });
    expect(spoof).toMatchObject({ ok: false });
  });

  it('maps radar ACCESS_DISABLED to the access-disabled copy without touching the session', async () => {
    const onPlatformAccessDisabled = vi.fn();
    const fetchImpl = vi.fn(async () => json({ error: { code: 'ACCESS_DISABLED', message: 'client access disabled' } }, { status: 403 })) as unknown as typeof fetch;
    const base = mkdtempSync(join(tmpdir(), 'sparkii-access-disabled-'));
    bases.push(base);
    const hub = new ExternalServiceHub({
      dataDir: join(base, 'data'),
      audit: { append: vi.fn(async (event: unknown) => event) } as unknown as AuditStore,
      safeStorage: fakeStorage(),
      fetchImpl,
      platformTicket: () => 'spk_platform',
      platformBaseUrl: () => 'https://radar.example',
      onPlatformAccessDisabled,
    });
    hub.register(definition());
    const result = await hub.request('session:a', 'radar', { method: 'GET', path: '/v1/tenders' });
    expect(result).toMatchObject({ ok: false, error: { code: 'PLATFORM_ACCESS_DISABLED', message: '该部署未开放客户端接入' } });
    expect(onPlatformAccessDisabled).toHaveBeenCalledTimes(1);
    // 只重放一次的平台票逻辑不会把 403 当成 401 去重试。
    expect(vi.mocked(fetchImpl)).toHaveBeenCalledTimes(1);
  });

  it('rejects a non-admin role at save time and never calls an exchange endpoint', async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe('/v1/me');
      return json({ userId: 'alice', tenantId: 'tenant-1', roles: ['sales'] });
    }) as unknown as typeof fetch;
    const { hub } = fixture(fetchImpl, userDefinition());
    expect(await hub.saveConfig('session:a', 'radar', { mode: 'live', baseUrl: 'https://radar.example', token: TOKEN }))
      .toMatchObject({ ok: false, error: { code: 'ROLE_DENIED' } });
    expect(vi.mocked(fetchImpl).mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual(['/v1/me']);
  });

  it('routes tender-radar to the current platform origin even when the legacy file has an older cleartext platform host', async () => {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(input), auth: new Headers(init?.headers).get('authorization') });
      return json({ items: [], page: { hasMore: false } });
    }) as unknown as typeof fetch;
    const base = mkdtempSync(join(tmpdir(), 'sparkii-legacy-old-platform-'));
    bases.push(base);
    const dataDir = join(base, 'data');
    const log = vi.fn();
    const events: Array<Record<string, unknown>> = [];
    const audit = {
      append: vi.fn(async (event: Record<string, unknown>) => { events.push(event); return event; }),
    } as unknown as AuditStore;
    const ticket = 'spk_platform';
    const hub = new ExternalServiceHub({
      dataDir, audit, safeStorage: fakeStorage(), fetchImpl, log,
      platformTicket: () => ticket,
      platformRoute: () => true,
      platformManaged: () => true,
      legacyBlocked: () => true,
      platformBaseUrl: () => 'http://113.46.158.86',
      platformLoginOrigin: () => 'http://113.46.158.86',
    });
    hub.register({ ...definition(), id: 'tender-radar' });
    mkdirSync(join(dataDir, 'external-services'), { recursive: true });
    writeFileSync(join(dataDir, 'external-services', 'tender-radar.json'), JSON.stringify({
      mode: 'disabled', superseded: true,
      baseUrl: 'http://1.94.55.61', tokenOrigin: 'http://1.94.55.61',
      tokenEncrypted: fakeStorage().encryptString('legacy-key').toString('base64'),
    }));

    // getConfig must not validate the old legacy cleartext origin in platform mode.
    expect(hub.getConfig('tender-radar')).toMatchObject({
      ok: true, configured: true, source: 'platform', managed: true, baseUrl: 'http://113.46.158.86',
    });
    const result = await hub.request('session:a', 'tender-radar', { method: 'GET', path: '/v1/opportunities' });
    expect(result).toMatchObject({ ok: true });
    expect(seen).toEqual([{ url: 'http://113.46.158.86/v1/opportunities', auth: 'Bearer spk_platform' }]);
    const failures = log.mock.calls.filter(([, msg]) => msg === 'external_request_failed');
    expect(failures).toEqual([]);
    expect(log.mock.calls.some(([, msg, ctx]) => msg === 'external_request_failed' && (ctx as { errorCode?: string })?.errorCode === 'CONNECTOR_DENIED')).toBe(false);

    await expect(hub.supersedeLegacy()).resolves.toBeUndefined();
    await expect(hub.purgeLegacyCredentials()).resolves.toBeUndefined();
    const stored = JSON.parse(readFileSync(join(dataDir, 'external-services', 'tender-radar.json'), 'utf8')) as Record<string, unknown>;
    expect(stored).toMatchObject({ mode: 'disabled', superseded: true, baseUrl: 'http://1.94.55.61' });
    expect(stored.tokenEncrypted).toBeUndefined();
    expect(stored.purgedAt).toBeTruthy();
  });

  it('does not bypass legacy validation when platform is managed but route is false and ticket is null', async () => {
    const fetchImpl = vi.fn(async () => json({ ok: true })) as unknown as typeof fetch;
    const base = mkdtempSync(join(tmpdir(), 'sparkii-managed-no-ticket-'));
    bases.push(base);
    const dataDir = join(base, 'data');
    const log = vi.fn();
    const events: Array<Record<string, unknown>> = [];
    const audit = {
      append: vi.fn(async (event: Record<string, unknown>) => { events.push(event); return event; }),
    } as unknown as AuditStore;
    const hub = new ExternalServiceHub({
      dataDir, audit, safeStorage: fakeStorage(), fetchImpl, log,
      platformManaged: () => true,
      legacyBlocked: () => true,
      platformBaseUrl: () => 'http://113.46.158.86',
      platformLoginOrigin: () => 'http://113.46.158.86',
      platformTicket: () => null,
      platformRoute: () => false,
    });
    hub.register({ ...definition(), id: 'tender-radar' });
    mkdirSync(join(dataDir, 'external-services'), { recursive: true });
    writeFileSync(join(dataDir, 'external-services', 'tender-radar.json'), JSON.stringify({
      mode: 'live', baseUrl: 'http://1.94.55.61', tokenOrigin: 'http://1.94.55.61',
      tokenEncrypted: fakeStorage().encryptString('legacy-key').toString('base64'),
    }));

    expect(() => hub.getConfig('tender-radar')).toThrow(/cleartext HTTP is allowed only for loopback\/private development origins/);
    const result = await hub.request('session:a', 'tender-radar', { method: 'GET', path: '/v1/opportunities' });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).toContain('cleartext HTTP is allowed only for loopback/private development origins');
    const failures = log.mock.calls.filter(([, msg]) => msg === 'external_request_failed');
    expect(failures).toHaveLength(1);
    expect(failures[0][2]).toMatchObject({
      service: 'tender-radar', method: 'GET', path: '/v1/opportunities',
      origin: 'http://1.94.55.61', phase: 'preflight', requestId: result.error.requestId,
    });
    expect(String((failures[0][2] as { error?: unknown }).error))
      .toContain('cleartext HTTP is allowed only for loopback/private development origins');
    const denied = events.find((event) => event.action === 'connector.request.denied');
    expect(String(denied?.payloadSummary)).toContain('phase=preflight');
  });

  it('does not treat a Promise platform ticket as an active sync platform route for getConfig', () => {
    const base = mkdtempSync(join(tmpdir(), 'sparkii-async-ticket-getconfig-'));
    bases.push(base);
    const dataDir = join(base, 'data');
    const hub = new ExternalServiceHub({
      dataDir,
      audit: { append: vi.fn(async (event: unknown) => event) } as unknown as AuditStore,
      safeStorage: fakeStorage(),
      fetchImpl: vi.fn(async () => json({ ok: true })) as unknown as typeof fetch,
      platformManaged: () => true,
      platformBaseUrl: () => 'http://113.46.158.86',
      platformLoginOrigin: () => 'http://113.46.158.86',
      platformRoute: () => true,
      platformTicket: async () => 'spk_platform',
    });
    hub.register({ ...definition(), id: 'tender-radar' });
    mkdirSync(join(dataDir, 'external-services'), { recursive: true });
    writeFileSync(join(dataDir, 'external-services', 'tender-radar.json'), JSON.stringify({
      mode: 'live', baseUrl: 'http://1.94.55.61', tokenOrigin: 'http://1.94.55.61',
    }));
    expect(() => hub.getConfig('tender-radar')).toThrow(/cleartext HTTP is allowed only for loopback\/private development origins/);
  });

  it('refuses to send the platform ticket to the legacy host when platformBaseUrl is missing', async () => {
    const fetchImpl = vi.fn(async () => json({ ok: true })) as unknown as typeof fetch;
    const base = mkdtempSync(join(tmpdir(), 'sparkii-missing-platform-base-'));
    bases.push(base);
    const dataDir = join(base, 'data');
    const log = vi.fn();
    const events: Array<Record<string, unknown>> = [];
    const audit = {
      append: vi.fn(async (event: Record<string, unknown>) => { events.push(event); return event; }),
    } as unknown as AuditStore;
    const hub = new ExternalServiceHub({
      dataDir, audit, safeStorage: fakeStorage(), fetchImpl, log,
      platformTicket: () => 'spk_platform_ticket',
      platformRoute: () => true,
      platformManaged: () => true,
      legacyBlocked: () => true,
      platformBaseUrl: () => null,
      platformLoginOrigin: () => 'http://113.46.158.86',
    });
    hub.register({ ...definition(), id: 'tender-radar' });
    mkdirSync(join(dataDir, 'external-services'), { recursive: true });
    writeFileSync(join(dataDir, 'external-services', 'tender-radar.json'), JSON.stringify({
      mode: 'live', baseUrl: 'https://old.example', tokenOrigin: 'https://old.example',
      tokenEncrypted: fakeStorage().encryptString('legacy-key').toString('base64'),
    }));

    const result = await hub.request('session:a', 'tender-radar', { method: 'GET', path: '/v1/opportunities' });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).toContain('platform base URL is missing');
    expect(JSON.stringify(log.mock.calls)).not.toContain('spk_platform_ticket');
    const failures = log.mock.calls.filter(([, msg]) => msg === 'external_request_failed');
    expect(failures).toHaveLength(1);
    expect(failures[0][2]).toMatchObject({
      service: 'tender-radar', method: 'GET', path: '/v1/opportunities',
      origin: 'https://old.example', phase: 'preflight', requestId: result.error.requestId,
    });
    expect(String((failures[0][2] as { error?: unknown }).error)).toContain('platform base URL is missing');
    const denied = events.find((event) => event.action === 'connector.request.denied');
    expect(String(denied?.payloadSummary)).toContain(`requestId=${result.error.requestId}`);
    expect(String(denied?.payloadSummary)).toContain('phase=preflight');
  });

  it('keeps legacy preflight failures diagnosable with method/path/origin/phase/error instead of only CONNECTOR_DENIED', async () => {
    const fetchImpl = vi.fn(async () => json({ ok: true })) as unknown as typeof fetch;
    const base = mkdtempSync(join(tmpdir(), 'sparkii-preflight-failure-'));
    bases.push(base);
    const dataDir = join(base, 'data');
    const log = vi.fn();
    const events: Array<Record<string, unknown>> = [];
    const audit = {
      append: vi.fn(async (event: Record<string, unknown>) => { events.push(event); return event; }),
    } as unknown as AuditStore;
    const hub = new ExternalServiceHub({ dataDir, audit, safeStorage: fakeStorage(), fetchImpl, log });
    hub.register({ ...definition(), id: 'tender-radar' });
    mkdirSync(join(dataDir, 'external-services'), { recursive: true });
    writeFileSync(join(dataDir, 'external-services', 'tender-radar.json'), JSON.stringify({
      mode: 'live', baseUrl: 'http://1.94.55.61', tokenOrigin: 'http://1.94.55.61',
      tokenEncrypted: fakeStorage().encryptString(TOKEN).toString('base64'),
    }));

    const result = await hub.request('session:a', 'tender-radar', { method: 'GET', path: '/v1/opportunities' });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).toContain('cleartext HTTP is allowed only for loopback/private development origins');
    const requestId = result.error.requestId;
    expect(requestId).toBeTruthy();

    const failures = log.mock.calls.filter(([, msg]) => msg === 'external_request_failed');
    expect(failures).toHaveLength(1);
    const ctx = failures[0][2] as Record<string, unknown>;
    expect(ctx).toMatchObject({
      service: 'tender-radar', method: 'GET', path: '/v1/opportunities',
      origin: 'http://1.94.55.61', phase: 'preflight', requestId,
    });
    expect(String(ctx.error)).toContain('cleartext HTTP is allowed only for loopback/private development origins');
    expect(JSON.stringify(ctx)).not.toContain(TOKEN);
    // No bare preflight failure without phase/path.
    expect(log.mock.calls.some(([, msg, c]) => msg === 'external_request_failed'
      && (c as { errorCode?: string })?.errorCode === 'CONNECTOR_DENIED'
      && !(c as { phase?: string })?.phase && !(c as { path?: string })?.path)).toBe(false);
    const denied = events.find((event) => event.action === 'connector.request.denied');
    expect(String(denied?.payloadSummary)).toContain(`requestId=${requestId}`);
    expect(String(denied?.payloadSummary)).toContain('phase=preflight');
  });

  it('still allows a loopback/private legacy cleartext baseUrl outside platform mode', async () => {
    const seen: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      seen.push(String(input));
      return json({ ok: true });
    }) as unknown as typeof fetch;
    const { hub } = fixture(fetchImpl);
    expect(await hub.saveConfig('session:a', 'radar', {
      mode: 'live', baseUrl: 'http://127.0.0.1:8000', token: TOKEN,
    })).toMatchObject({ ok: true });
    expect(await hub.request('session:a', 'radar', { method: 'GET', path: '/v1/opportunities' })).toMatchObject({ ok: true });
    expect(seen).toEqual(['http://127.0.0.1:8000/v1/opportunities']);
  });
});

describe('P-TR3 request boundary, retries and cancellation', () => {
  it.each([
    '/v2/me', 'v1/me', '//evil.example/x', '/v1/../admin', '/v1/%2e%2e/admin',
    '/v1/a%2Fb', '/v1/a%5Cb', '/v1/a\\b', '/v1/a:b', '/v1/a?x=1', '/v1/a#x', '/v1/a\0b',
  ])('rejects unsafe connector path %j without fetching', async (path) => {
    const { hub, fetchImpl } = fixture();
    await configure(hub);
    vi.mocked(fetchImpl).mockClear();
    expect(await hub.request('session:a', 'radar', { method: 'GET', path })).toMatchObject({ ok: false });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('keeps query data on the configured origin and permits encoded ids', async () => {
    const fetchImpl = vi.fn(async () => json({ ok: true })) as unknown as typeof fetch;
    const { hub } = fixture(fetchImpl);
    await configure(hub);
    vi.mocked(fetchImpl).mockClear();
    expect(await hub.request('session:a', 'radar', { method: 'GET', path: '/v1/tenders/A%20B', query: { next: 'https://evil.example/x', scope: 'team' } })).toMatchObject({ ok: true });
    const url = String(vi.mocked(fetchImpl).mock.calls[0][0]);
    expect(url.startsWith('https://radar.example/v1/tenders/A%20B?')).toBe(true);
    expect(new URL(url).origin).toBe('https://radar.example');
    expect(new URL(url).searchParams.get('next')).toBe('https://evil.example/x');
  });

  it('rejects redirects even with an injected fetch and never follows them', async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'https://evil.example/steal' } })) as unknown as typeof fetch;
    const { hub } = fixture(fetchImpl);
    await configure(hub);
    vi.mocked(fetchImpl).mockClear();
    expect(await hub.request('session:a', 'radar', { method: 'GET', path: '/v1/me' })).toMatchObject({ ok: false, error: { code: 'REDIRECT_DENIED' } });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('rejects renderer attempts to override protected headers', async () => {
    const { hub, fetchImpl } = fixture();
    await configure(hub);
    vi.mocked(fetchImpl).mockClear();
    for (const headers of [{ authorization: 'Bearer attacker' }, { Host: 'evil.example' }, { 'x-sparkii-owner': 'admin' }, { 'content-length': '1' }]) {
      expect(await hub.request('session:a', 'radar', { method: 'GET', path: '/v1/me', headers })).toMatchObject({ ok: false });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('retries GET (<=1+2 HTTP) but never writes (429/5xx/Idempotency-Key are exactly 1 HTTP attempt, §3.7 N6)', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(json({ error: true }, { status: 503, headers: { 'retry-after': '0' } }))
      .mockResolvedValueOnce(json({ error: true }, { status: 429, headers: { 'retry-after': '0' } }))
      .mockResolvedValue(json({ ok: true })) as unknown as typeof fetch;
    const { hub } = fixture(fetchImpl);
    await configure(hub);
    vi.mocked(fetchImpl).mockClear();
    const request: ConnectorRequest = { method: 'POST', path: '/v1/tenders/T-1/status', action: 'test.write', json: { status: 'following' }, idempotencyKey: 'action-1' };
    // N6: writes (including Idempotency-Key/old endpoints) auto-retry 0 times: exactly 1 HTTP.
    expect(await hub.request('session:a', 'radar', request)).toMatchObject({ ok: false });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(new Headers(vi.mocked(fetchImpl).mock.calls[0]?.[1]?.headers).get('idempotency-key')).toBe('action-1');

    // 429 on a write is also not replayed.
    vi.mocked(fetchImpl).mockReset();
    vi.mocked(fetchImpl).mockImplementation(async () => json({ error: { code: 'RATE_LIMITED', message: 'slow' } }, { status: 429, headers: { 'retry-after': '0' } }));
    expect(await hub.request('session:a', 'radar', request)).toMatchObject({ ok: false, error: { code: 'RATE_LIMITED' } });
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // GET still retries up to 2 times (3 HTTP attempts total) with Retry-After honored.
    vi.mocked(fetchImpl).mockReset();
    vi.mocked(fetchImpl)
      .mockResolvedValueOnce(json({ error: true }, { status: 503, headers: { 'retry-after': '0' } }))
      .mockResolvedValueOnce(json({ error: true }, { status: 429, headers: { 'retry-after': '0' } }))
      .mockResolvedValue(json({ ok: true }));
    expect(await hub.request('session:a', 'radar', { method: 'GET', path: '/v1/me' })).toMatchObject({ ok: true });

    // Non-sync GET still retries in the transport single layer: 1 initial + 2 retries = 3 HTTP max.
    vi.mocked(fetchImpl).mockReset();
    vi.mocked(fetchImpl).mockImplementation(async () => json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'down' } }, { status: 503, headers: { 'retry-after': '0' } }));
    expect(await hub.request('session:a', 'radar', { method: 'GET', path: '/v1/tenders/T-1' })).toMatchObject({ ok: false });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('honors Retry-After before retrying', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(json({}, { status: 429, headers: { 'retry-after': '1' } }))
      .mockResolvedValueOnce(json({ ok: true })) as unknown as typeof fetch;
    const { hub } = fixture(fetchImpl);
    await configure(hub);
    vi.mocked(fetchImpl).mockClear();
    const pending = hub.request('session:a', 'radar', { method: 'GET', path: '/v1/me' });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toMatchObject({ ok: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('cancels an in-flight request and enforces timeout', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn((_url: URL | RequestInfo, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    })) as unknown as typeof fetch;
    const { hub } = fixture(fetchImpl);
    await configure(hub, { timeoutMs: 1000 });
    vi.mocked(fetchImpl).mockClear();
    const pending = hub.request('session:a', 'radar', { method: 'GET', path: '/v1/me' }, 'signal-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.cancel('session:b', 'radar', 'signal-1')).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(hub.cancel('session:a', 'radar', 'signal-1')).toEqual({ ok: true });
    expect(await pending).toMatchObject({ ok: false, error: { code: 'ABORTED' } });

    const timed = hub.request('session:a', 'radar', { method: 'GET', path: '/v1/me' }, 'signal-2');
    await vi.advanceTimersByTimeAsync(1000);
    expect(await timed).toMatchObject({ ok: false, error: { code: 'ABORTED' } });
  });

  it('returns an explicit result for pre-registration cancellation and rejects signal id theft', async () => {
    const { hub } = fixture();
    await configure(hub);
    expect(hub.cancel('session:a', 'radar', 'later')).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(await hub.request('session:a', 'radar', { method: 'GET', path: '/v1/me' }, 'later')).toMatchObject({ ok: true });

    const fetchImpl = vi.fn((_url: URL | RequestInfo, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    })) as unknown as typeof fetch;
    const other = fixture(fetchImpl);
    await configure(other.hub);
    vi.mocked(fetchImpl).mockClear();
    const first = other.hub.request('session:a', 'radar', { method: 'GET', path: '/v1/me' }, 'shared-signal');
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    expect(await other.hub.request('session:b', 'radar', { method: 'GET', path: '/v1/me' }, 'shared-signal')).toMatchObject({ ok: false });
    expect(other.hub.cancel('session:b', 'radar', 'shared-signal')).toMatchObject({ ok: false });
    expect(other.hub.cancel('session:a', 'radar', 'shared-signal')).toEqual({ ok: true });
    expect(await first).toMatchObject({ ok: false, error: { code: 'ABORTED' } });
  });

  it('fails closed before fetch when audit is unavailable', async () => {
    const { hub, fetchImpl, audit } = fixture();
    await configure(hub);
    vi.mocked(fetchImpl).mockClear();
    vi.mocked(audit.append).mockRejectedValue(new Error('audit down'));
    expect(await hub.request('session:a', 'radar', { method: 'GET', path: '/v1/me' })).toMatchObject({ ok: false });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('P-TR3 SSE parsing, resume and ownership', () => {
  it('parses multiline data, event ids and retry fields', async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(encoder.encode('id: evt-1\nevent: progress\nretry: 0\ndata: hello\ndata: world\n\n'));
      controller.close();
    } });
    const fetchImpl = vi.fn(async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } })) as unknown as typeof fetch;
    const { hub } = fixture(fetchImpl);
    await configure(hub);
    const events: unknown[] = [];
    expect(await hub.subscribe('session:a', 'radar', { method: 'GET', path: '/v1/events' }, (event) => events.push(event))).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toEqual({ id: 'evt-1', event: 'progress', retry: 0, data: 'hello\nworld' });
  });

  it('reconnects with last-event-id after a stream failure', async () => {
    const encoder = new TextEncoder();
    const fetchImpl = vi.fn()
      .mockImplementationOnce(async () => {
        let sent = false;
        return new Response(new ReadableStream<Uint8Array>({ start(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(encoder.encode('id: evt-1\nretry: 0\ndata: {"n":1}\n\n'));
          }
          setTimeout(() => controller.error(new Error('disconnected')), 10);
        } }), { headers: { 'content-type': 'text/event-stream' } });
      })
      .mockImplementationOnce(async () => new Response(new ReadableStream<Uint8Array>({ start(controller) {
        controller.enqueue(encoder.encode('id: evt-2\ndata: {"n":2}\n\n'));
        controller.close();
      } }), { headers: { 'content-type': 'text/event-stream' } })) as unknown as typeof fetch;
    const { hub } = fixture(fetchImpl, definition(undefined, (_request, event) => (event as { id?: string }).id === 'evt-2'));
    await configure(hub);
    const events: unknown[] = [];
    expect(await hub.subscribe('session:a', 'radar', { method: 'GET', path: '/v1/events' }, (event) => events.push(event))).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(events).toHaveLength(2));
    const headers = new Headers(vi.mocked(fetchImpl).mock.calls[1][1]?.headers);
    expect(headers.get('last-event-id')).toBe('evt-1');
    expect(headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
  });

  it('resumes with last-event-id after a non-terminal clean EOF', async () => {
    const encoder = new TextEncoder();
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({ start(controller) {
        controller.enqueue(encoder.encode('id: evt-1\nretry: 0\ndata: {"n":1}\n\n'));
        controller.close();
      } }), { headers: { 'content-type': 'text/event-stream' } }))
      .mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({ start(controller) {
        controller.enqueue(encoder.encode('id: evt-2\ndata: {"n":2}\n\n'));
        controller.close();
      } }), { headers: { 'content-type': 'text/event-stream' } })) as unknown as typeof fetch;
    const { hub } = fixture(fetchImpl, definition(undefined, (_request, event) => (event as { id?: string }).id === 'evt-2'));
    await configure(hub);
    const events: unknown[] = [];
    expect(await hub.subscribe('session:a', 'radar', { method: 'GET', path: '/v1/events' }, (event) => events.push(event))).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(events).toHaveLength(2));
    expect(new Headers(vi.mocked(fetchImpl).mock.calls[1][1]?.headers).get('last-event-id')).toBe('evt-1');
  });

  it('emits SSE_RECONNECT_EXHAUSTED after repeated non-terminal clean EOFs', async () => {
    const encoder = new TextEncoder();
    const fetchImpl = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(encoder.encode('id: evt-1\nretry: 0\ndata: {"n":1}\n\n'));
      controller.close();
    } }), { headers: { 'content-type': 'text/event-stream' } })) as unknown as typeof fetch;
    const { hub } = fixture(fetchImpl, definition(undefined, () => false));
    await configure(hub);
    const events: unknown[] = [];
    expect(await hub.subscribe('session:a', 'radar', { method: 'GET', path: '/v1/events' }, (event) => events.push(event))).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'error', error: { code: 'SSE_RECONNECT_EXHAUSTED', message: 'SSE stream failed' } }));
  });

  it('unsubscribes only for the owner and aborts the live stream', async () => {
    let streamSignal: AbortSignal | undefined;
    const fetchImpl = vi.fn((_url: URL | RequestInfo, init?: RequestInit) => {
      streamSignal = init?.signal ?? undefined;
      return new Promise<Response>(() => undefined);
    }) as unknown as typeof fetch;
    const { hub } = fixture(fetchImpl);
    await configure(hub);
    const subscribed = await hub.subscribe('session:a', 'radar', { method: 'GET', path: '/v1/events' }, () => undefined);
    expect(subscribed.ok).toBe(true);
    if (!subscribed.ok) return;
    await vi.waitFor(() => expect(streamSignal).toBeDefined());
    expect(hub.unsubscribe('session:b', subscribed.subscriptionId)).toMatchObject({ ok: false });
    expect(hub.unsubscribe('session:a', subscribed.subscriptionId)).toEqual({ ok: true });
    expect(streamSignal?.aborted).toBe(true);
  });

  it('keeps a long-lived SSE stream alive past timeoutMs and across a quiet period', async () => {
    const encoder = new TextEncoder();
    const fetchImpl = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        // Headers arrive immediately; the first byte is quieter than timeoutMs (1000ms).
        setTimeout(() => controller.enqueue(encoder.encode('id: e1\ndata: {"n":1}\n\n')), 1150);
        setTimeout(() => controller.enqueue(encoder.encode('id: e2\ndata: {"n":2}\n\n')), 1250);
      },
    }), { headers: { 'content-type': 'text/event-stream' } })) as unknown as typeof fetch;
    const { hub } = fixture(fetchImpl, definition(undefined, (_request, event) => (event as { data?: { n?: number } }).data?.n === 2));
    await configure(hub, { timeoutMs: 1000 });
    const events: unknown[] = [];
    expect(await hub.subscribe('session:a', 'radar', { method: 'GET', path: '/v1/events' }, (event) => events.push(event))).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(events).toHaveLength(2), { timeout: 3000 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(events.map((event) => (event as { data?: { n?: number } }).data?.n)).toEqual([1, 2]);
  });

  it('still maps a header timeout to SSE_TIMEOUT even when fetch never resolves and ignores abort', async () => {
    const fetchImpl = vi.fn(() => new Promise<Response>(() => undefined)) as unknown as typeof fetch;
    const { hub } = fixture(fetchImpl);
    await configure(hub, { timeoutMs: 1000 });
    vi.useFakeTimers();
    const events: unknown[] = [];
    expect(await hub.subscribe('session:a', 'radar', { method: 'GET', path: '/v1/events' }, (event) => events.push(event))).toMatchObject({ ok: true });
    await vi.advanceTimersByTimeAsync(8000);
    expect(events).toContainEqual({ type: 'error', error: { code: 'SSE_TIMEOUT', message: 'SSE stream failed' } });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('maps explicit unsubscribe during body read to ABORTED (not SSE_TIMEOUT) and cancels the reader', async () => {
    const encoder = new TextEncoder();
    let cancelled = false;
    let streamSignal: AbortSignal | undefined;
    const fetchImpl = vi.fn((_url: URL | RequestInfo, init?: RequestInit) => {
      streamSignal = init?.signal ?? undefined;
      return Promise.resolve(new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(encoder.encode('id: e1\ndata: {"n":1}\n\n')); },
        cancel() { cancelled = true; },
      }), { headers: { 'content-type': 'text/event-stream' } }));
    }) as unknown as typeof fetch;
    const { hub } = fixture(fetchImpl, definition(undefined, () => false));
    await configure(hub);
    const events: unknown[] = [];
    const subscribed = await hub.subscribe('session:a', 'radar', { method: 'GET', path: '/v1/events' }, (event) => events.push(event));
    expect(subscribed.ok).toBe(true);
    if (!subscribed.ok) return;
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(hub.unsubscribe('session:a', subscribed.subscriptionId)).toEqual({ ok: true });
    await vi.waitFor(() => expect(cancelled).toBe(true));
    expect(events.some((event) => (event as { type?: string }).type === 'error')).toBe(false);
    expect(streamSignal?.aborted).toBe(true);
  });

  it('closes all operations and subscriptions belonging to one session', async () => {
    const { hub } = fixture();
    await configure(hub);
    const subscribed = await hub.subscribe('session:a', 'radar', { method: 'GET', path: '/v1/events' }, () => undefined);
    expect(subscribed.ok).toBe(true);
    if (!subscribed.ok) return;
    hub.closeSession('a');
    expect(hub.unsubscribe('session:a', subscribed.subscriptionId)).toMatchObject({ ok: false });
  });
});
