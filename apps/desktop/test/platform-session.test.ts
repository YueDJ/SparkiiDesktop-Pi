import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PlatformSession,
  DEVICE_ID_KEY,
  PLATFORM_SESSION_KEY,
  normalizePlatformBaseUrl,
} from '../electron/main/platform-session.js';
import { loadSettings, saveSettings, type AppSettings } from '../electron/main/settings.js';

class MemorySecrets {
  readonly data = new Map<string, string>();
  available = true;
  isEncryptionAvailable(): boolean { return this.available; }
  async get(name: string): Promise<string | null> { return this.data.get(name) ?? null; }
  async set(name: string, value: string): Promise<void> {
    if (!this.available) throw new Error('DPAPI unavailable');
    this.data.set(name, value);
  }
  async delete(name: string): Promise<boolean> { return this.data.delete(name); }
}

type Route = (url: string, init: RequestInit) => Promise<Response> | Response;
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

const BOOTSTRAP = {
  code: 0,
  data: {
    contract_version: 'v1',
    server: { base_url: 'https://rag.corp.com', api_prefix: '/api/v1', radar_prefix: '/v1' },
    user: { id: 'u-1', display_name: '张三', roles: ['sales'], email: 'zhang@corp.com' },
    tenant: {
      knowledge_datasets: [{ id: 'ds_1', name: '公司制度', doc_count: 128 }],
      features: { tenderRadar: true },
    },
    session: { session_id: 's-1', expires_at: '2030-01-01T00:00:00Z' },
    policy: { min_client_version: '', llm_mode: 'gateway' },
  },
};

const PEM = (() => {
  // A throwaway 1024-bit RSA key is enough to exercise the double-base64 padding path.
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return publicKey.export({ type: 'spki', format: 'pem' }).toString();
})();

let dir = '';
const sessions: PlatformSession[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) session.abortPlatformRequests();
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = '';
});

async function setup(opts: {
  fetchImpl: Route;
  settings?: AppSettings;
  secrets?: MemorySecrets;
  now?: () => number;
}) {
  dir = await mkdtemp(join(tmpdir(), 'platform-session-'));
  if (opts.settings) await saveSettings(dir, opts.settings);
  const secrets = opts.secrets ?? new MemorySecrets();
  const events: string[] = [];
  const counter = { calls: 0 };
  const session = new PlatformSession({
    dataDir: dir,
    secrets,
    clientVersion: '3.1.8',
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      counter.calls += 1;
      return opts.fetchImpl(String(input), init ?? {});
    }) as typeof fetch,
    now: opts.now,
    deviceName: 'DESKTOP-1 / tester',
    onAudit: (event) => events.push(event.action),
    probeTimeoutMs: 50,
    requestTimeoutMs: 50,
  });
  sessions.push(session);
  return {
    session,
    secrets,
    events,
    counter,
  };
}

async function storeTicket(secrets: MemorySecrets) {
  await secrets.set(PLATFORM_SESSION_KEY, JSON.stringify({
    version: 1,
    token: 'spk_secret',
    sessionId: 's-1',
    expiresAt: '2030-01-01T00:00:00Z',
    baseUrl: 'https://rag.corp.com',
    email: 'zhang@corp.com',
  }));
}

async function primeReturning(secrets: MemorySecrets) {
  await saveSettings(dir, { platform: { baseUrl: 'https://rag.corp.com', email: 'zhang@corp.com' } });
  await storeTicket(secrets);
}

describe('platform session state machine', () => {
  it('starts loggedOut and flags first run when nothing is stored', async () => {
    const { session } = await setup({ fetchImpl: () => json({}) });
    const status = await session.init();
    expect(status.state).toBe('loggedOut');
    expect(status.firstRun).toBe(true);
    expect(status.source).toBe('local');
    expect(session.platformSessionExists()).toBe(false);
  });

  it('bootstraps a stored ticket into live and exposes only a derived view', async () => {
    const secrets = new MemorySecrets();
    const { session } = await setup({
      secrets,
      fetchImpl: (url) => url.endsWith('/api/v1/client/bootstrap')
        ? json(BOOTSTRAP, 200, { 'x-session-expires-at': '2031-01-01T00:00:00Z' })
        : json({ code: 404 }),
    });
    await primeReturning(secrets);
    const initial = await session.init();
    expect(initial.state).toBe('probing');
    expect(initial.firstRun).toBe(false);
    session.start();
    await waitFor(() => session.status().state !== 'probing');
    const status = session.status();
    expect(status.state).toBe('live');
    expect(status.source).toBe('platform');
    expect(status.displayName).toBe('张三');
    expect(status.features.tenderRadar).toBe(true);
    expect(status.datasets).toEqual([{ id: 'ds_1', name: '公司制度', docCount: 128 }]);
    expect(session.platformUserId()).toBe('u-1');
    expect(session.knowledgeConnection()).toEqual({ baseUrl: 'https://rag.corp.com', credential: 'spk_secret' });
    const serialized = JSON.stringify(status);
    expect(serialized).not.toContain('spk_secret');
    expect(serialized).not.toMatch(/"(token|ticket|password)"/);
  });

  it('sends x-request-id and keeps the server-issued id in diagnostics', async () => {
    const secrets = new MemorySecrets();
    const { session } = await setup({
      secrets,
      fetchImpl: (url, init) => {
        expect(new Headers(init.headers as HeadersInit).get('x-request-id')).toBeTruthy();
        return url.endsWith('/api/v1/client/bootstrap')
          ? json(BOOTSTRAP, 200, { 'x-request-id': 'srv-123' })
          : json({ code: 404 }, 404);
      },
    });
    await primeReturning(secrets);
    await session.init();
    await session.bootstrap();
    expect(session.diagnostics().lastRequestId).toBe('srv-123');
  });

  it('keeps the ticket and enters degraded on a network failure or non-JSON response', async () => {
    const secrets = new MemorySecrets();
    let html = false;
    const { session } = await setup({
      secrets,
      fetchImpl: () => html
        ? new Response('<html>502</html>', { status: 200, headers: { 'content-type': 'text/html' } })
        : Promise.reject(new Error('offline')),
    });
    await primeReturning(secrets);
    await session.init();
    await session.bootstrap();
    expect(session.status().state).toBe('degraded');
    expect(session.status().failure).toBe('network');
    // 断网时列表区是 0 行：内存 read model 从未建立，磁盘上也没有那批数据。
    expect(session.status().datasets).toEqual([]);
    expect(session.status().source).toBe('local');
    expect(secrets.data.has(PLATFORM_SESSION_KEY)).toBe(true);
    html = true;
    await session.bootstrap();
    expect(session.status().state).toBe('degraded');
    expect(secrets.data.has(PLATFORM_SESSION_KEY)).toBe(true);
  });

  it('runs the 112 revoked sequence in order: state, abort, clear ticket, keep address', async () => {
    const secrets = new MemorySecrets();
    const { session, events, counter } = await setup({
      secrets,
      fetchImpl: (url) => {
        if (url.endsWith('/api/v1/client/bootstrap')) return json({ code: 112, data: { reason: 'revoked' } });
        return json({ code: 0 });
      },
    });
    await primeReturning(secrets);
    await session.init();
    const seen: string[] = [];
    (session as unknown as { options: { onStatus?: (status: { state: string }) => void } }).options.onStatus =
      (status) => seen.push(status.state);
    await session.bootstrap();
    expect(session.status().state).toBe('revoked');
    expect(seen[0]).toBe('probing');
    expect(seen).toContain('revoked');
    expect(secrets.data.has(PLATFORM_SESSION_KEY)).toBe(false);
    expect(session.ticket()).toBeNull();
    const settings = await loadSettings(dir);
    expect(settings.platform?.baseUrl).toBe('https://rag.corp.com');
    expect(settings.platform?.email).toBe('zhang@corp.com');
    expect(settings.platform?.revoked).toMatchObject({ sessionId: 's-1' });
    expect(events).toContain('client_session_revoked');
    // revoked 不自动重试：再调 start() 也不会发请求（只有用户点登录可以）。
    const callsBefore = counter.calls;
    session.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(counter.calls).toBe(callsBefore);
  });

  it('aborts in-flight platform requests when the session is revoked', async () => {
    const secrets = new MemorySecrets();
    let release: (() => void) | undefined;
    const { session } = await setup({
      secrets,
      fetchImpl: (url, init) => {
        if (!url.endsWith('/api/v1/client/bootstrap')) return json({ code: 0 });
        // Hang until the registry aborts this request.
        return new Promise<Response>((_resolve, reject) => {
          const signal = init.signal as AbortSignal | undefined;
          release = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          signal?.addEventListener('abort', () => release?.(), { once: true });
        });
      },
    });
    await primeReturning(secrets);
    await session.init();
    const pending = session.bootstrap();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const sequence: string[] = [];
    (session as unknown as { options: { onStatus?: (status: { state: string }) => void } }).options.onStatus =
      (status) => sequence.push(status.state);
    await session.handleAuthFailure('revoked');
    await pending;
    // State is written before the abort/cleanup, and the cloud request was cut.
    expect(sequence[0]).toBe('revoked');
    expect(session.status().state).toBe('revoked');
    expect(session.ticket()).toBeNull();
  });

  it('treats 401 as expired and does not write a revoked marker', async () => {
    const secrets = new MemorySecrets();
    const { session } = await setup({
      secrets,
      fetchImpl: (url) => url.endsWith('/api/v1/client/bootstrap')
        ? json({ code: 401, data: null }, 401)
        : json({ code: 0 }),
    });
    await primeReturning(secrets);
    await session.init();
    await session.bootstrap();
    expect(session.status().state).toBe('expired');
    expect(secrets.data.has(PLATFORM_SESSION_KEY)).toBe(false);
    const settings = await loadSettings(dir);
    expect(settings.platform?.revoked).toBeUndefined();
    expect(settings.platform?.baseUrl).toBe('https://rag.corp.com');
  });
});

describe('platform login', () => {
  it('reports an unsupported platform as a full-page block', async () => {
    const { session } = await setup({ fetchImpl: () => json({ code: 404 }, 404) });
    await session.init();
    const result = await session.login({ baseUrl: 'https://rag.corp.com', email: 'a@b.c', password: 'x' });
    expect(result).toEqual({ ok: false, code: 'UNSUPPORTED' });
    expect(session.status().blocked).toBe('unsupported');
  });

  it('maps 109 / 403 reasons / 112 / 115 to the login screen copy', async () => {
    for (const [body, expected] of [
      [{ code: 109 }, 'BAD_CREDENTIALS'],
      [{ code: 403, data: { reason: 'account_disabled' } }, 'ACCOUNT_DISABLED'],
      [{ code: 403, data: { reason: 'client_access_disabled' } }, 'CLIENT_ACCESS_DISABLED'],
      [{ code: 112, data: { reason: 'expired' } }, 'SESSION_EXPIRED'],
      [{ code: 107 }, 'RATE_LIMITED'],
    ] as const) {
      const { session } = await setup({
        fetchImpl: (url) => url.endsWith('/public_key')
          ? json({ pem: PEM })
          : json(body),
      });
      await session.init();
      const result = await session.login({ baseUrl: 'https://rag.corp.com', email: 'a@b.c', password: 'x' });
      expect(result.code).toBe(expected);
    }
  });

  it('stores the ticket + device id on success and immediately bootstraps', async () => {
    const secrets = new MemorySecrets();
    const calls: string[] = [];
    const { session, events } = await setup({
      secrets,
      fetchImpl: (url, init) => {
        calls.push(url);
        if (url.endsWith('/public_key')) return json({ pem: PEM });
        if (url.endsWith('/api/v1/client/login')) {
          const body = JSON.parse(String(init.body)) as Record<string, string>;
          expect(body.device_id).toMatch(/^[0-9a-f-]{36}$/);
          expect(body.password).toMatch(/^[A-Za-z0-9+/=]+$/);
          expect(body.password).not.toContain('secret-pw');
          return json({
            code: 0,
            data: { token: 'spk_new', session_id: 's-9', expires_at: '2030-01-01T00:00:00Z', user: { id: 'u-1', email: 'a@b.c' } },
          });
        }
        if (url.endsWith('/api/v1/client/bootstrap')) return json(BOOTSTRAP);
        return json({ code: 0 });
      },
    });
    await session.init();
    const result = await session.login({ baseUrl: 'https://rag.corp.com', email: 'a@b.c', password: 'secret-pw' });
    expect(result.ok).toBe(true);
    expect(calls.filter((url) => url.endsWith('/public_key'))).toHaveLength(1);
    expect(calls.some((url) => url.endsWith('/api/v1/client/bootstrap'))).toBe(true);
    expect(secrets.data.has(DEVICE_ID_KEY)).toBe(true);
    expect(JSON.parse(secrets.data.get(PLATFORM_SESSION_KEY)!)).toMatchObject({ token: 'spk_new', baseUrl: 'https://rag.corp.com' });
    const settings = await loadSettings(dir);
    expect(settings.platform?.email).toBe('a@b.c');
    expect(settings.platform?.lastLoginAt).toBeTruthy();
    // Password / ticket / dataset names never reach settings.json.
    const settingsText = await readFile(join(dir, 'settings.json'), 'utf8');
    expect(settingsText).not.toContain('secret-pw');
    expect(settingsText).not.toContain('spk_new');
    expect(settingsText).not.toContain('公司制度');
    expect(events).toContain('client_login_success');
  });

  it('does not count a failed bootstrap as a login failure', async () => {
    const { session } = await setup({
      fetchImpl: (url) => {
        if (url.endsWith('/public_key')) return json({ pem: PEM });
        if (url.endsWith('/api/v1/client/login')) return json({ code: 0, data: { token: 'spk_x', session_id: 's' } });
        return Promise.reject(new Error('offline'));
      },
    });
    await session.init();
    const result = await session.login({ baseUrl: 'https://rag.corp.com', email: 'a@b.c', password: 'pw' });
    expect(result).toEqual({ ok: true, bootstrapFailed: true });
    expect(session.status().state).toBe('degraded');
    expect(session.status().state).not.toBe('loggedOut');
  });

  it('forces a re-probe on every user login even when unsupported was cached', async () => {
    let calls = 0;
    const { session } = await setup({
      fetchImpl: (url) => {
        if (url.endsWith('/public_key')) { calls += 1; return json({ code: 404 }, 404); }
        return json({ code: 109 });
      },
    });
    await session.init();
    expect((await session.probePublicKey({ baseUrl: 'https://rag.corp.com' })).kind).toBe('unsupported');
    expect((await session.probePublicKey({ baseUrl: 'https://rag.corp.com' })).kind).toBe('unsupported');
    expect(calls).toBe(1);
    await session.login({ baseUrl: 'https://rag.corp.com', email: 'a@b.c', password: 'x' });
    expect(calls).toBe(2);
  });

  it('expires an unsupported probe after ten minutes', async () => {
    let now = 0;
    let calls = 0;
    const { session } = await setup({
      now: () => now,
      fetchImpl: (url) => {
        if (url.endsWith('/public_key')) { calls += 1; return json({ code: 404 }, 404); }
        return json({ code: 0 });
      },
    });
    await session.init();
    await session.probePublicKey({ baseUrl: 'https://rag.corp.com' });
    now = 9 * 60_000;
    await session.probePublicKey({ baseUrl: 'https://rag.corp.com' });
    expect(calls).toBe(1);
    now = 11 * 60_000;
    await session.probePublicKey({ baseUrl: 'https://rag.corp.com' });
    expect(calls).toBe(2);
  });

  it('keeps the device id across re-login and a fresh data directory changes it', async () => {
    const secrets = new MemorySecrets();
    await secrets.set(DEVICE_ID_KEY, '11111111-1111-4111-8111-111111111111');
    const seen: string[] = [];
    const route = (url: string, init: RequestInit) => {
      if (url.endsWith('/public_key')) return json({ pem: PEM });
      if (url.endsWith('/api/v1/client/login')) {
        seen.push((JSON.parse(String(init.body)) as { device_id: string }).device_id);
        return json({ code: 0, data: { token: 'spk_a', session_id: 's' } });
      }
      return json(BOOTSTRAP);
    };
    const first = await setup({ secrets, fetchImpl: route });
    await first.session.init();
    await first.session.login({ baseUrl: 'https://rag.corp.com', email: 'a@b.c', password: 'x' });
    // 换号：登出只清票，device-id 保留。
    await first.session.logout();
    expect(secrets.data.get(DEVICE_ID_KEY)).toBe('11111111-1111-4111-8111-111111111111');
    await first.session.login({ baseUrl: 'https://rag.corp.com', email: 'other@b.c', password: 'x' });
    expect(seen).toEqual(['11111111-1111-4111-8111-111111111111', '11111111-1111-4111-8111-111111111111']);
  });

  it('keeps the ticket only in memory when DPAPI is unavailable', async () => {
    const secrets = new MemorySecrets();
    secrets.available = false;
    const { session } = await setup({
      secrets,
      fetchImpl: (url) => {
        if (url.endsWith('/public_key')) return json({ pem: PEM });
        if (url.endsWith('/api/v1/client/login')) return json({ code: 0, data: { token: 'spk_mem', session_id: 's' } });
        return json(BOOTSTRAP);
      },
    });
    await session.init();
    const result = await session.login({ baseUrl: 'https://rag.corp.com', email: 'a@b.c', password: 'x' });
    expect(result.ok).toBe(true);
    expect(secrets.data.has(PLATFORM_SESSION_KEY)).toBe(false);
    expect(session.status().remembered).toBe(false);
    expect(session.ticket()).toBe('spk_mem');
  });
});

describe('platform session misc', () => {
  it('normalizes only safe deployment addresses', () => {
    expect(normalizePlatformBaseUrl('https://rag.corp.com/')).toBe('https://rag.corp.com');
    expect(normalizePlatformBaseUrl('rag.corp.com')).toBe('https://rag.corp.com');
    expect(normalizePlatformBaseUrl('ftp://rag.corp.com')).toBeNull();
    expect(normalizePlatformBaseUrl('https://u:p@rag.corp.com')).toBeNull();
    expect(normalizePlatformBaseUrl('https://rag.corp.com/?x=1')).toBeNull();
  });

  it('records an explicit skippedLoginAt fact instead of an empty platform object', async () => {
    const { session, secrets } = await setup({ fetchImpl: () => json({}) });
    await session.init();
    await session.dismissGate();
    const platform = (await loadSettings(dir)).platform;
    expect(Object.keys(platform ?? {})).toEqual(['skippedLoginAt']);
    expect(Date.parse(platform?.skippedLoginAt ?? '')).not.toBeNaN();
    expect(session.status().firstRun).toBe(false);
    // 下一次启动仍然是无票状态（登录门由 App 按 state==='loggedOut' 决定）。
    const again = new PlatformSession({
      dataDir: dir,
      secrets,
      clientVersion: '3.1.8',
      fetchImpl: (async () => json({})) as typeof fetch,
      deviceName: 'DESKTOP-1 / tester',
      probeTimeoutMs: 50,
      requestTimeoutMs: 50,
    });
    sessions.push(again);
    const status = await again.init();
    expect(status.state).toBe('loggedOut');
    expect(status.firstRun).toBe(false);
  });

  it('runs the superseded transaction after a successful login and rolls back on failure', async () => {
    let fail = false;
    const { session } = await setup({
      settings: { rag: { baseUrl: 'http://legacy:9380' } },
      fetchImpl: (url) => {
        if (url.endsWith('/public_key')) return json({ pem: PEM });
        if (url.endsWith('/api/v1/client/login')) return json({ code: 0, data: { token: 'spk_a', session_id: 's' } });
        if (url.endsWith('/bootstrap')) return json(BOOTSTRAP);
        return json({ code: 0 });
      },
    });
    (session as unknown as { options: { disableLegacyServices?: () => Promise<void> } }).options.disableLegacyServices = async () => {
      if (fail) throw new Error('disk full');
    };
    await session.init();
    const first = await session.login({ baseUrl: 'https://rag.corp.com', email: 'a@b.c', password: 'x' });
    expect(first.ok).toBe(true);
    expect((await loadSettings(dir)).legacy?.supersededAt).toBeTruthy();

    // Rollback path: a second fresh session with a failing transaction.
    dir = await mkdtemp(join(tmpdir(), 'platform-session-'));
    const secrets = new MemorySecrets();
    fail = true;
    const second = new PlatformSession({
      dataDir: dir,
      secrets,
      clientVersion: '3.1.8',
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/public_key')) return json({ pem: PEM });
        if (url.endsWith('/api/v1/client/login')) return json({ code: 0, data: { token: 'spk_b', session_id: 's' } });
        if (url.endsWith('/bootstrap')) return json(BOOTSTRAP);
        return json({ code: 0 });
      }) as typeof fetch,
      deviceName: 'x',
      disableLegacyServices: async () => { throw new Error('disk full'); },
      probeTimeoutMs: 50,
      requestTimeoutMs: 50,
    });
    sessions.push(second);
    await saveSettings(dir, { rag: { baseUrl: 'http://legacy:9380' } });
    await second.init();
    const result = await second.login({ baseUrl: 'https://rag.corp.com', email: 'a@b.c', password: 'x' });
    expect(result.ok).toBe(false);
    expect(secrets.data.has(PLATFORM_SESSION_KEY)).toBe(false);
    expect(second.status().state).toBe('loggedOut');
  });
});

function waitFor(predicate: () => boolean, timeout = 2000): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - start > timeout) return reject(new Error('timeout'));
      setTimeout(tick, 5);
    };
    tick();
  });
}
