import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { removeTempTree } from './support/remove-temp-tree.js';
import {
  PlatformSession,
  DEVICE_ID_KEY,
  PLATFORM_SESSION_KEY,
  normalizePlatformBaseUrl,
  platformKnowledgeFailure,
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
  for (const session of sessions.splice(0)) {
    session.abortPlatformRequests();
    // 先等后台任务（迁移 / 托管标记 / 启动探测）真的结束，再删临时目录：
    // 等的是各自的完成 promise，不是「让出一个事件循环碰运气」。
    await session.whenIdle();
  }
  // 仍有兜底重试：Windows 上刚关闭的句柄可能让 rm 短暂 EBUSY（见 support/remove-temp-tree.ts）。
  await removeTempTree(dir);
  dir = '';
});

async function setup(opts: {
  fetchImpl: Route;
  settings?: AppSettings;
  secrets?: MemorySecrets;
  now?: () => number;
  registerError?: (rec: { message: string; source: string }) => void;
  onBootstrapChanged?: (slice: any, userKey: string) => void;
  onAuthOrLogout?: (prevUserKey?: string) => void;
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
    ...(opts.registerError ? { registerError: opts.registerError } : {}),
    ...(opts.onBootstrapChanged ? { onBootstrapChanged: opts.onBootstrapChanged } : {}),
    ...(opts.onAuthOrLogout ? { onAuthOrLogout: opts.onAuthOrLogout } : {}),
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
    // start() 的探测也是 fire-and-forget：等它自己的完成点，不轮询状态。
    await session.whenIdle();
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

  it('prunes stale dataset bindings on bootstrap and keeps bindings that are still issued', async () => {
    const secrets = new MemorySecrets();
    const { session } = await setup({
      secrets,
      fetchImpl: (url) => url.endsWith('/api/v1/client/bootstrap') ? json(BOOTSTRAP) : json({ code: 404 }),
    });
    await primeReturning(secrets);
    await saveSettings(dir, {
      platform: { baseUrl: 'https://rag.corp.com', email: 'zhang@corp.com' },
      rag: { bindings: [
        { agentId: 'knowledge-qa', defaultDatasetId: 'ds_old_default' },
        { agentId: 'bid-writing', defaultDatasetId: 'ds_1' },
      ] },
    });
    await session.init();
    expect(await session.bootstrap()).toBe('ok');
    expect((await loadSettings(dir)).rag?.bindings).toEqual([
      { agentId: 'bid-writing', defaultDatasetId: 'ds_1' },
    ]);
  });

  it('keeps local dataset bindings when bootstrap reports tenant.partial=true', async () => {
    const secrets = new MemorySecrets();
    const partial = {
      code: 0,
      data: {
        ...BOOTSTRAP.data,
        tenant: { ...BOOTSTRAP.data.tenant, knowledge_datasets: [], partial: true },
      },
    };
    const { session } = await setup({
      secrets,
      fetchImpl: (url) => url.endsWith('/api/v1/client/bootstrap') ? json(partial) : json({ code: 404 }),
    });
    await primeReturning(secrets);
    const bindings = [
      { agentId: 'knowledge-qa', defaultDatasetId: 'ds_old_default' },
      { agentId: 'bid-writing', defaultDatasetId: 'ds_1' },
    ];
    await saveSettings(dir, {
      platform: { baseUrl: 'https://rag.corp.com', email: 'zhang@corp.com' },
      rag: { bindings },
    });
    await session.init();
    expect(await session.bootstrap()).toBe('ok');
    expect(session.status().state).toBe('live');
    expect(session.status().knowledgePartial).toBe(true);
    expect(session.status().datasets).toEqual([]);
    expect((await loadSettings(dir)).rag?.bindings).toEqual(bindings);
  });

  it('treats a missing or non-array knowledge_datasets as partial and preserves bindings', async () => {
    const secrets = new MemorySecrets();
    const malformed = {
      code: 0,
      data: {
        ...BOOTSTRAP.data,
        tenant: { features: { tenderRadar: true }, knowledge_datasets: 'unavailable' },
      },
    };
    const { session } = await setup({
      secrets,
      fetchImpl: (url) => url.endsWith('/api/v1/client/bootstrap') ? json(malformed) : json({ code: 404 }),
    });
    await primeReturning(secrets);
    const bindings = [{ agentId: 'knowledge-qa', defaultDatasetId: 'ds_old_default' }];
    await saveSettings(dir, {
      platform: { baseUrl: 'https://rag.corp.com', email: 'zhang@corp.com' },
      rag: { bindings },
    });
    await session.init();
    expect(await session.bootstrap()).toBe('ok');
    expect(session.status().knowledgePartial).toBe(true);
    expect((await loadSettings(dir)).rag?.bindings).toEqual(bindings);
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

  it('accepts an empty server.base_url and never treats it as a download origin', async () => {
    const secrets = new MemorySecrets();
    const { session } = await setup({
      secrets,
      fetchImpl: (url) => url.endsWith('/api/v1/client/bootstrap')
        ? json({ code: 0, data: { ...BOOTSTRAP.data, server: { ...BOOTSTRAP.data.server, base_url: '' } } })
        : json({ code: 404 }, 404),
    });
    await primeReturning(secrets);
    await session.init();
    await session.bootstrap();
    expect(session.status().state).toBe('live');
    // 空串是允许的（只用于校验回显）；API 调用回落到用户填写的登录地址，不拼下载链接。
    expect(session.status().baseUrl).toBe('https://rag.corp.com');
    expect(session.knowledgeConnection()).toEqual({ baseUrl: 'https://rag.corp.com', credential: 'spk_secret' });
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
    // 无票时 start() 在同步路径上就返回，不需要再等一段时间来证明「没有请求」。
    const callsBefore = counter.calls;
    session.start();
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

  it('my-refresh-reports-the-deployment-gate', async () => {
    // 接入关闭是部署闸门，不是网络问题：刷新必须报 PLATFORM_ACCESS_DISABLED，
    // 否则面板会把「该部署未开放客户端接入」和「无法连接平台」同时打在屏幕上。
    const secrets = new MemorySecrets();
    const { session } = await setup({
      secrets,
      fetchImpl: (url) => (url.endsWith('/api/v1/client/bootstrap')
        ? json({ code: 403, data: { reason: 'client_access_disabled' } })
        : json({ code: 0 })),
    });
    await primeReturning(secrets);
    await session.init();
    await session.bootstrap();
    expect(await session.refreshKnowledge()).toEqual({ ok: false, error: 'PLATFORM_ACCESS_DISABLED' });
    expect(session.status().state).toBe('degraded');
    expect(session.ticket()).toBe('spk_secret');
  });

  it('my-refresh-names-a-revoked-device', async () => {
    const secrets = new MemorySecrets();
    let revoked = false;
    const { session } = await setup({
      secrets,
      fetchImpl: (url) => {
        if (!url.endsWith('/api/v1/client/bootstrap')) return json({ code: 0 });
        return revoked
          ? json({ code: 112, data: { reason: 'revoked' } })
          : json(BOOTSTRAP);
      },
    });
    await primeReturning(secrets);
    await session.init();
    await session.bootstrap();
    expect(session.status().state).toBe('live');
    revoked = true;
    expect(await session.refreshKnowledge()).toEqual({ ok: false, error: 'SESSION_REVOKED' });
    expect(session.status().state).toBe('revoked');
  });

  it('keeps the ticket and shows access disabled, not a re-login prompt', async () => {
    const secrets = new MemorySecrets();
    let accessDisabled = true;
    const { session } = await setup({
      secrets,
      fetchImpl: (url) => {
        if (!url.endsWith('/api/v1/client/bootstrap')) return json({ code: 0 });
        return accessDisabled
          ? json({ code: 403, data: { reason: 'client_access_disabled' } })
          : json(BOOTSTRAP);
      },
    });
    await primeReturning(secrets);
    await session.init();
    await session.bootstrap();
    expect(session.status().state).toBe('degraded');
    expect(session.status().notice).toBe('access_disabled');
    expect(session.accessDisabled()).toBe(true);
    // 票与地址都保留：这是部署闸门，不是会话失效。
    expect(session.ticket()).toBe('spk_secret');
    expect(secrets.data.has(PLATFORM_SESSION_KEY)).toBe(true);
    expect(session.status().baseUrl).toBe('https://rag.corp.com');
    expect(session.status().state).not.toBe('expired');
    expect((await loadSettings(dir)).platform?.revoked).toBeUndefined();
    // 运维重新打开开关后，同一个会话直接恢复，不需要用户重新登录。
    accessDisabled = false;
    await session.retry();
    expect(session.status().state).toBe('live');
    expect(session.status().notice).toBeUndefined();
    expect(session.accessDisabled()).toBe(false);
  });

  it('blocks a login when client access is disabled and offers no retry loop', async () => {
    const secrets = new MemorySecrets();
    const { session } = await setup({
      secrets,
      fetchImpl: (url) => url.endsWith('/public_key')
        ? json({ pem: PEM })
        : json({ code: 403, data: { reason: 'client_access_disabled' } }),
    });
    await session.init();
    const result = await session.login({ baseUrl: 'https://rag.corp.com', email: 'a@b.c', password: 'x' });
    expect(result).toEqual({ ok: false, code: 'CLIENT_ACCESS_DISABLED' });
    expect(session.status().blocked).toBe('access');
    expect(session.status().state).toBe('loggedOut');
    expect(session.accessDisabled()).toBe(true);
    expect(secrets.data.has(PLATFORM_SESSION_KEY)).toBe(false);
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

describe('platform knowledge failure mapping', () => {
  const make = (exists = true) => ({
    platformSessionExists: vi.fn(() => exists),
    noteAccessDisabled: vi.fn(),
    handleAuthFailure: vi.fn(async () => {}),
  });

  it('maps the platform envelope reason client_access_disabled without expiring the session', () => {
    const platform = make();
    expect(platformKnowledgeFailure({ remoteReason: 'client_access_disabled', remoteCode: 403, status: 403 }, platform))
      .toEqual({ code: 'PLATFORM_ACCESS_DISABLED', message: '该部署未开放客户端接入' });
    expect(platform.noteAccessDisabled).toHaveBeenCalledTimes(1);
    expect(platform.handleAuthFailure).not.toHaveBeenCalled();
  });

  it('only 401 / 112 trigger the session-expired sequence', () => {
    const platform = make();
    expect(platformKnowledgeFailure({ status: 401 }, platform)).toMatchObject({ code: 'PLATFORM_SESSION_EXPIRED' });
    expect(platformKnowledgeFailure({ remoteCode: 112 }, platform)).toMatchObject({ code: 'PLATFORM_SESSION_EXPIRED' });
    expect(platform.handleAuthFailure).toHaveBeenCalledTimes(2);
    expect(platform.noteAccessDisabled).not.toHaveBeenCalled();
  });

  it('separates a revoked device from an expired ticket', () => {
    // 112 的 data.reason 决定下一步动作：注销要说「该设备已被注销」，过期才说登录失效。
    // 真机 2026-12-11 跑出来的是两者都被报成「登录已失效，请重新登录」。
    const revoked = make();
    expect(platformKnowledgeFailure({ remoteCode: 112, remoteReason: 'revoked', status: 200 }, revoked))
      .toEqual({ code: 'PLATFORM_SESSION_EXPIRED', message: '该设备已被注销，请重新登录' });
    expect(revoked.handleAuthFailure).toHaveBeenCalledWith('revoked');

    const expired = make();
    expect(platformKnowledgeFailure({ remoteCode: 112, remoteReason: 'expired', status: 200 }, expired))
      .toEqual({ code: 'PLATFORM_SESSION_EXPIRED', message: '平台登录已失效，请重新登录' });
    expect(expired.handleAuthFailure).toHaveBeenCalledWith('expired');

    const bare = make();
    expect(platformKnowledgeFailure({ remoteCode: 112, status: 200 }, bare).message).toBe('平台登录已失效，请重新登录');
    expect(bare.handleAuthFailure).toHaveBeenCalledWith('expired');
  });

  it('treats transport failure as unreachable and does nothing for an unrelated error', () => {
    const platform = make();
    expect(platformKnowledgeFailure({ code: 'CONNECTOR_IO' }, platform)).toMatchObject({ code: 'PLATFORM_UNREACHABLE' });
    expect(platformKnowledgeFailure({ code: 'CONNECTOR_DENIED' }, platform)).toBeNull();
    expect(platform.handleAuthFailure).not.toHaveBeenCalled();
    expect(platform.noteAccessDisabled).not.toHaveBeenCalled();
  });

  it('does nothing when there is no platform session', () => {
    const platform = make(false);
    expect(platformKnowledgeFailure({ remoteReason: 'client_access_disabled' }, platform)).toBeNull();
    expect(platform.noteAccessDisabled).not.toHaveBeenCalled();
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

  it('retries the legacy migration without rolling the login back when it fails', async () => {
    let fail = true;
    dir = await mkdtemp(join(tmpdir(), 'platform-session-'));
    await saveSettings(dir, { rag: { baseUrl: 'http://legacy:9380' } });
    const secrets = new MemorySecrets();
    const events: string[] = [];
    const disableLegacyServices = async () => {
      if (fail) throw new Error('disk full');
    };
    const route: Route = (url) => {
      if (url.endsWith('/public_key')) return json({ pem: PEM });
      if (url.endsWith('/api/v1/client/login')) return json({ code: 0, data: { token: 'spk_a', session_id: 's' } });
      if (url.endsWith('/bootstrap')) return json(BOOTSTRAP);
      return json({ code: 0 });
    };
    // 每一次「启动」都是真的触发点②：新实例 + init()，不是手工再排一次队。
    const launch = () => {
      const next = new PlatformSession({
        dataDir: dir,
        secrets,
        clientVersion: '3.1.8',
        fetchImpl: route as typeof fetch,
        deviceName: 'DESKTOP-1 / tester',
        onAudit: (event) => events.push(event.action),
        disableLegacyServices,
        probeTimeoutMs: 50,
        requestTimeoutMs: 50,
      });
      sessions.push(next);
      return next;
    };
    const session = launch();
    await session.init();
    const first = await session.login({ baseUrl: 'https://rag.corp.com', email: 'a@b.c', password: 'x' });
    expect(first.ok).toBe(true);
    // 迁移是登录的副作用：失败时不写标记、也不回滚票（§2.4）。
    expect((await loadSettings(dir)).legacy?.supersededAt).toBeFalsy();
    expect(secrets.data.has(PLATFORM_SESSION_KEY)).toBe(true);
    expect(session.status().state).not.toBe('loggedOut');

    // 下一个触发点补做一次：下次启动的迁移是 fire-and-forget，whenIdle 等它自己的 promise。
    fail = false;
    const next = launch();
    await next.init();
    await next.whenIdle();
    const at = (await loadSettings(dir)).legacy?.supersededAt;
    expect(at).toBeTruthy();

    // 成功之后幂等：再启动一次不重写、不重复审计。
    const third = launch();
    await third.init();
    await third.whenIdle();
    expect((await loadSettings(dir)).legacy?.supersededAt).toBe(at);
    expect(events.filter((event) => event === 'legacy_credentials_superseded')).toHaveLength(1);
  });

  it('migrates on the offline-start then bootstrap-recovered transition', async () => {
    let online = false;
    const secrets = new MemorySecrets();
    dir = await mkdtemp(join(tmpdir(), 'platform-session-'));
    await storeTicket(secrets);
    await saveSettings(dir, {
      platform: { baseUrl: 'https://rag.corp.com', email: 'zhang@corp.com' },
      rag: { baseUrl: 'http://legacy:9380' },
    });
    const triggers: string[] = [];
    const session = new PlatformSession({
      dataDir: dir,
      secrets,
      clientVersion: '3.1.8',
      fetchImpl: (async () => {
        if (!online) throw new Error('offline');
        return json(BOOTSTRAP);
      }) as typeof fetch,
      // 迁移的第 ① 步要碰旧连接（生产里是 externalServices.supersedeLegacy）：离线时同样失败。
      disableLegacyServices: async () => {
        if (!online) throw new Error('offline');
      },
      onAudit: (event) => {
        if (event.action === 'legacy_credentials_superseded') triggers.push(event.detail.trigger);
      },
      deviceName: 'x',
      probeTimeoutMs: 50,
      requestTimeoutMs: 50,
    });
    sessions.push(session);
    await session.init();
    // 启动触发点②已经跑完（失败）：这里等的是它自己的完成点。
    await session.whenIdle();
    expect(await session.bootstrap()).toBe('degraded');
    expect((await loadSettings(dir)).legacy?.supersededAt).toBeFalsy();
    online = true;
    expect(await session.bootstrap()).toBe('ok');
    // 触发点③（非 ok → ok）是 fire-and-forget：whenIdle 等的是它发起的那一个 promise。
    await session.whenIdle();
    expect((await loadSettings(dir)).legacy?.supersededAt).toBeTruthy();
    // 标记来自这次转换，不是启动补做（旧写法靠再排一次 startup 撞运气，两者顺序不确定）。
    expect(triggers).toEqual(['bootstrap']);
  });
});

describe('platform managed marker', () => {
  const loginRoutes: Route = (url) => {
    if (url.endsWith('/public_key')) return json({ pem: PEM });
    if (url.endsWith('/api/v1/client/login')) return json({ code: 0, data: { token: 'spk_a', session_id: 's-1' } });
    if (url.endsWith('/bootstrap')) return json(BOOTSTRAP);
    return json({ code: 0 });
  };

  it('writes managedSince as soon as the ticket lands, even when bootstrap fails', async () => {
    const { session } = await setup({
      fetchImpl: (url) => {
        if (url.endsWith('/public_key')) return json({ pem: PEM });
        if (url.endsWith('/client/login')) return json({ code: 0, data: { token: 'spk_a' } });
        if (url.endsWith('/bootstrap')) return json({ code: 500, message: 'boom' }, 500);
        return json({ code: 0 });
      },
    });
    await session.init();
    const result = await session.login({ baseUrl: 'https://rag.corp.com', email: 'a@b.c', password: 'x' });
    expect(result.ok).toBe(true);
    expect(result.bootstrapFailed).toBe(true);
    // 托管标记不依赖 bootstrap：降级也要记住「这台机器已交给平台」。
    expect((await loadSettings(dir)).legacy?.managedSince).toBeTruthy();
    expect(session.status().managed).toBe(true);
    expect(session.status().state).toBe('degraded');
  });

  it('keeps managed state after auth failure and plain logout, clears only on explicit request', async () => {
    const { session, events } = await setup({ fetchImpl: loginRoutes });
    await session.init();
    await session.login({ baseUrl: 'https://rag.corp.com', email: 'a@b.c', password: 'x' });
    await session.handleAuthFailure('expired');
    expect((await loadSettings(dir)).legacy?.managedSince).toBeTruthy();
    expect(session.status().managed).toBe(true);
    await session.logout();
    // 无票 + 托管标记：旧 Key 必须仍然取不出来（否则这个状态是旁路）。
    expect((await loadSettings(dir)).legacy?.managedSince).toBeTruthy();
    expect(session.status().managed).toBe(true);
    expect(await session.legacyKeyBlocked()).toBe(true);
    expect(session.platformRoute()).toBe(false);

    await session.logout({ clearManaged: true });
    expect((await loadSettings(dir)).legacy?.managedSince).toBeUndefined();
    expect(session.status().managed).toBe(false);
    expect(await session.legacyKeyBlocked()).toBe(false);
    expect(events.filter((event) => event === 'platform_managed_set')).toHaveLength(1);
    expect(events.filter((event) => event === 'platform_managed_cleared')).toHaveLength(1);
  });

  it('hands out a pure origin for same-origin radar and knowledge routing', async () => {
    const secrets = new MemorySecrets();
    dir = await mkdtemp(join(tmpdir(), 'platform-session-'));
    // 即使存量配置里的地址带了路径，交出去的也必须是 scheme+host。
    await saveSettings(dir, { platform: { baseUrl: 'https://rag.corp.com/legacy/path', email: 'zhang@corp.com' } });
    await storeTicket(secrets);
    const session = new PlatformSession({
      dataDir: dir,
      secrets,
      clientVersion: '3.1.8',
      fetchImpl: (async () => json({})) as typeof fetch,
      deviceName: 'x',
      probeTimeoutMs: 50,
      requestTimeoutMs: 50,
    });
    sessions.push(session);
    await session.init();
    expect(session.knowledgeConnection()).toEqual({
      baseUrl: 'https://rag.corp.com',
      credential: 'spk_secret',
    });
    expect(session.loginOrigin()).toBe('https://rag.corp.com');
  });

  it('reports a failed marker write instead of swallowing it', async () => {
    dir = await mkdtemp(join(tmpdir(), 'platform-session-'));
    const blocker = join(dir, 'not-a-directory');
    await writeFile(blocker, 'x');
    const errors: Array<{ message: string; source: string }> = [];
    const session = new PlatformSession({
      dataDir: join(blocker, 'nested'),
      secrets: new MemorySecrets(),
      clientVersion: '3.1.8',
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/public_key')) return json({ pem: PEM });
        if (url.endsWith('/api/v1/client/login')) return json({ code: 0, data: { token: 'spk_a' } });
        return json({ code: 0 });
      }) as typeof fetch,
      deviceName: 'x',
      registerError: (rec) => errors.push(rec),
      probeTimeoutMs: 50,
      requestTimeoutMs: 50,
    });
    sessions.push(session);
    await session.init();
    const result = await session.login({ baseUrl: 'https://rag.corp.com', email: 'a@b.c', password: 'x' });
    // 票有效 ⇒ 登录成功；但界面必须能说「登录状态无法保存」（不能静默）。
    expect(result.ok).toBe(true);
    expect(session.status().managedSaveFailed).toBe(true);
    expect(session.diagnostics().managedSaveFailed).toBe(true);
    expect(errors.some((rec) => rec.message.includes('登录状态'))).toBe(true);
  });
});


describe('platform bootstrap contract slice (W1)', () => {
  const fixtureBootstrapBody = (name: string) =>
    JSON.parse(readFileSync(join(__dirname, 'fixtures', 'contract-review', 'config', `${name}.json`), 'utf8')).response.body;

  it('exposes published bootstrap slice (app_configs/features/partial/roles) and fires onBootstrapChanged', async () => {
    const secrets = new MemorySecrets();
    const bootstraps: Array<{ slice: any; userKey: string }> = [];
    const { session } = await setup({
      secrets,
      onBootstrapChanged: (slice, userKey) => bootstraps.push({ slice, userKey }),
      fetchImpl: (url) => url.endsWith('/bootstrap')
        ? json(fixtureBootstrapBody('bootstrap-published-v3'))
        : json({ code: 404 }),
    });
    await primeReturning(secrets);
    await session.init();
    expect(await session.bootstrap()).toBe('ok');
    const slice = session.contractBootstrapSlice();
    expect(slice).toEqual({
      featureEnabled: true,
      appConfig: { status: 'published', configVersion: 3, updatedAt: '2026-12-22T16:40:12+08:00' },
      partial: false,
      roles: ['sales'],
    });
    expect(session.contractRoles()).toEqual(['sales']);
    // W6 管理员入口可见性用：platformStatus 暴露只读 roles（同样来自 bootstrap user.roles）
    expect(session.status().roles).toEqual(['sales']);
    expect(session.contractServerBaseUrl()).toBe('https://rag.corp.com');
    expect(session.contractAccount()).toMatchObject({
      origin: 'https://rag.corp.com',
      platformUserId: 'u-1',
      email: 'zhang@corp.com',
    });
    expect(session.contractUserKey()).toMatch(/^[0-9a-f]{16}$/);
    expect(bootstraps).toHaveLength(1);
    expect(bootstraps[0].slice).toEqual(slice);
    expect(bootstraps[0].userKey).toBe(session.contractUserKey());
    expect(JSON.stringify(slice)).not.toContain('spk_secret');
  });

  it('exposes bootstrap status:none slice without marking partial', async () => {
    const secrets = new MemorySecrets();
    const { session } = await setup({
      secrets,
      fetchImpl: (url) => url.endsWith('/bootstrap')
        ? json(fixtureBootstrapBody('bootstrap-none'))
        : json({ code: 404 }),
    });
    await primeReturning(secrets);
    await session.init();
    expect(await session.bootstrap()).toBe('ok');
    expect(session.contractBootstrapSlice()).toEqual({
      featureEnabled: false,
      appConfig: { status: 'none' },
      partial: false,
      roles: ['sales'],
    });
  });

  it('exposes partial failure slice: appConfig key absent + partial=true + feature=false', async () => {
    const secrets = new MemorySecrets();
    const { session } = await setup({
      secrets,
      fetchImpl: (url) => url.endsWith('/bootstrap')
        ? json(fixtureBootstrapBody('bootstrap-partial-missing-app-config'))
        : json({ code: 404 }),
    });
    await primeReturning(secrets);
    await session.init();
    expect(await session.bootstrap()).toBe('ok');
    const slice = session.contractBootstrapSlice();
    expect(slice.featureEnabled).toBe(false);
    expect(slice.partial).toBe(true);
    expect('appConfig' in slice).toBe(false);
    expect(slice.roles).toEqual(['sales']);
  });

  it('tolerates legacy bootstrap without app_configs/partial/contractReview fields as missing', async () => {
    const secrets = new MemorySecrets();
    const { session } = await setup({
      secrets,
      fetchImpl: (url) => url.endsWith('/bootstrap') ? json(BOOTSTRAP) : json({ code: 404 }),
    });
    await primeReturning(secrets);
    await session.init();
    expect(await session.bootstrap()).toBe('ok');
    const slice = session.contractBootstrapSlice();
    expect(slice.featureEnabled).toBe(false);
    expect(slice.partial).toBe(false);
    expect('appConfig' in slice).toBe(false);
    expect(slice.roles).toEqual(['sales']);
    expect(session.status().knowledgePartial).toBe(false);
  });

  it('fires onAuthOrLogout with previous userKey on logout and on auth failure', async () => {
    const secrets = new MemorySecrets();
    const logoutKeys: Array<string | undefined> = [];
    const { session } = await setup({
      secrets,
      onAuthOrLogout: (prev) => logoutKeys.push(prev),
      fetchImpl: (url) => url.endsWith('/bootstrap')
        ? json(fixtureBootstrapBody('bootstrap-published-v3'))
        : json({ code: 404 }),
    });
    await primeReturning(secrets);
    await session.init();
    expect(await session.bootstrap()).toBe('ok');
    const keyBefore = session.contractUserKey();
    await session.logout();
    expect(logoutKeys).toEqual([keyBefore]);

    const secrets2 = new MemorySecrets();
    const authKeys: Array<string | undefined> = [];
    const second = await setup({
      secrets: secrets2,
      onAuthOrLogout: (prev) => authKeys.push(prev),
      fetchImpl: (url) => url.endsWith('/bootstrap')
        ? json(fixtureBootstrapBody('bootstrap-published-v3'))
        : json({ code: 404 }),
    });
    await primeReturning(secrets2);
    await second.session.init();
    expect(await second.session.bootstrap()).toBe('ok');
    const keyBeforeFailure = second.session.contractUserKey();
    await second.session.handleAuthFailure('expired');
    expect(authKeys).toEqual([keyBeforeFailure]);
  });

  it('fires onAuthOrLogout(previous key) and onBootstrapChanged(new key) when logging into another account', async () => {
    const secrets = new MemorySecrets();
    const bootstrapCalls = { count: 0 };
    const bootstrapFor = (userId: string, email: string) => ({
      code: 0,
      data: {
        ...fixtureBootstrapBody('bootstrap-published-v3').data,
        user: { id: userId, display_name: userId, roles: ['sales'], email },
      },
    });
    const authEvents: Array<string | undefined> = [];
    const bootstrapEvents: Array<{ slice: any; userKey: string }> = [];
    const { session } = await setup({
      secrets,
      onAuthOrLogout: (prev) => authEvents.push(prev),
      onBootstrapChanged: (slice, userKey) => bootstrapEvents.push({ slice, userKey }),
      fetchImpl: (url) => {
        if (url.endsWith('/public_key')) return json({ pem: PEM });
        if (url.endsWith('/api/v1/client/login')) {
          return json({ code: 0, data: { token: 'spk_b', session_id: 's-2', user: { email: 'b@corp.com' } } });
        }
        if (url.endsWith('/bootstrap')) {
          bootstrapCalls.count += 1;
          return bootstrapCalls.count === 1
            ? json(bootstrapFor('u-1', 'zhang@corp.com'))
            : json(bootstrapFor('u-2', 'b@corp.com'));
        }
        return json({ code: 0 });
      },
    });
    await primeReturning(secrets);
    await session.init();
    expect(await session.bootstrap()).toBe('ok');
    const previousKey = session.contractUserKey();
    const login = await session.login({ baseUrl: 'https://rag.corp.com', email: 'b@corp.com', password: 'x' });
    expect(login.ok).toBe(true);
    await session.whenIdle();
    const nextKey = session.contractUserKey();
    expect(nextKey).not.toBe(previousKey);
    expect(authEvents).toContain(previousKey);
    expect(bootstrapEvents.at(-1)?.userKey).toBe(nextKey);
    expect(bootstrapEvents.at(-1)?.slice.roles).toEqual(['sales']);
  });
});

describe('platform llm policy fields', () => {
  it('parses policy.local_fallback: off respected, missing defaults to on', async () => {
    const secrets = new MemorySecrets();
    const withPolicy = (policy: Record<string, unknown>) => {
      return { code: 0, data: { ...BOOTSTRAP.data, policy } };
    };
    const { session } = await setup({
      secrets,
      fetchImpl: (url) => url.endsWith('/bootstrap')
        ? json(withPolicy({ gateway_base_url: 'http://host/api/v1/llm/v1', local_fallback: 'off' }))
        : json({ code: 404 }),
    });
    await primeReturning(secrets);
    await session.init();
    expect(await session.bootstrap()).toBe('ok');
    expect(session.status().localFallback).toBe('off');
    expect(session.status().gatewayBaseUrl).toBe('http://host/api/v1/llm/v1');
    expect(session.secretAccountKey()).toContain('https://rag.corp.com|');

    const secrets2 = new MemorySecrets();
    const second = await setup({
      secrets: secrets2,
      fetchImpl: (url) => url.endsWith('/bootstrap')
        ? json(withPolicy({ gateway_base_url: 'http://host/api/v1/llm/v1' }))
        : json({ code: 404 }),
    });
    await primeReturning(secrets2);
    await second.session.init();
    expect(await second.session.bootstrap()).toBe('ok');
    expect(second.session.status().localFallback).toBe('on');
  });

  it('streams platformLlm view through status() without exposing secrets', async () => {
    const secrets = new MemorySecrets();
    const { session } = await setup({
      secrets,
      fetchImpl: (url) => url.endsWith('/bootstrap') ? json(BOOTSTRAP) : json({ code: 404 }),
    });
    await primeReturning(secrets);
    await session.init();
    await session.bootstrap();
    session.setPlatformLlm({
      state: 'A', localMode: false, model: 'm-1', baseUrl: 'http://host/api/v1/llm/v1',
      contextWindow: 0, capabilities: ['chat'], capabilitiesDeclared: false,
      tokenSource: 'api_key', http: true,
    });
    const status = session.status();
    expect(status.platformLlm).toMatchObject({ state: 'A', model: 'm-1', http: true });
    expect(JSON.stringify(status)).not.toContain('sk-spk-');
    expect(JSON.stringify(status)).not.toContain('spk_secret');
  });
});

describe('R1 updater 专用平台会话票接口', () => {
  it('updateAuthContext 仅返回 origin + 票（主进程专用），status/preload 视图不含票，登出后立即为 null', async () => {
    const secrets = new MemorySecrets();
    await storeTicket(secrets);
    const { session } = await setup({
      secrets,
      fetchImpl: () => json({ code: 0, data: {} }),
    });
    await session.init();
    expect(session.updateAuthContext()).toEqual({ origin: 'https://rag.corp.com', ticket: 'spk_secret' });
    expect(JSON.stringify(session.status())).not.toContain('spk_secret');
    await session.logout();
    expect(session.updateAuthContext()).toBeNull();
  });
});
