import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  PlatformLlmController,
  PLATFORM_LLM_KEY,
  PLATFORM_LLM_KEY_OWNER,
  normalizePlatformCapabilities,
  parseClientLlmPayload,
  type PlatformLlmSessionLike,
  type PlatformLlmScheduler,
  type PlatformLlmSecretStore,
} from '../electron/main/platform-llm.js';
import { createGatewayProxyHandler } from '../electron/main/platform-gateway-proxy.js';
import { resolveModelTarget } from '../electron/main/workflow.js';
import type { PlatformLlmView, PlatformStatusView } from '../electron/preload/api-types.js';

const LLM_DATA = {
  mode: 'gateway',
  wire: 'openai-completions',
  base_url: 'https://rag.corp.com/api/v1/llm/v1',
  model: 'deepseek-flash@HuaweiDeepSeek@Builtin',
  context_window: 131072,
  capabilities: ['chat', 'toolCall'],
  token_source: 'api_key',
  key: 'sk-spk-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
};

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

class MemorySecrets implements PlatformLlmSecretStore {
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

class FakeScheduler implements PlatformLlmScheduler {
  entries: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
  setTimeout(fn: () => void, ms: number) {
    const entry = { fn, ms, cancelled: false };
    this.entries.push(entry);
    return { cancel: () => { entry.cancelled = true; } };
  }
  delays(): number[] {
    return this.entries.filter((entry) => !entry.cancelled).map((entry) => entry.ms);
  }
  async fireByDelay(ms: number): Promise<void> {
    const entry = this.entries.find((candidate) => !candidate.cancelled && candidate.ms === ms);
    if (!entry) throw new Error(`no scheduled task at ${ms}ms; have ${this.delays().join(',')}`);
    entry.cancelled = true;
    entry.fn();
    await flush();
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

function makePlatform(initial: Partial<PlatformStatusView> = {}, initialTicket: string | null = 'spk_test_ticket') {
  const status: PlatformStatusView = {
    state: 'probing',
    baseUrl: 'https://rag.corp.com',
    managed: true,
    source: 'platform',
    features: { tenderRadar: false },
    datasets: [],
    firstRun: false,
    remembered: true,
    gatewayBaseUrl: 'https://rag.corp.com/api/v1/llm/v1',
    localFallback: 'on',
    ...initial,
  };
  let ticket: string | null = initialTicket;
  let owner = 'https://rag.corp.com|u-1';
  const bootstrapResult: 'ok' | 'degraded' | 'auth' | 'blocked' | 'no-session' = 'ok';
  const listeners = new Set<(s: PlatformStatusView) => void>();
  const calls = { bootstrap: 0, authFailures: [] as string[] };
  const platform: PlatformLlmSessionLike & {
    setStatus(patch: Partial<PlatformStatusView>): void;
    setOwner(value: string): void;
    setTicket(value: string | null): void;
    logout(): void;
    bootstrapResult: typeof bootstrapResult;
  } = {
    platformSessionExists: () => Boolean(ticket),
    ticket: () => ticket,
    status: () => status,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    bootstrap: async () => {
      calls.bootstrap += 1;
      return platform.bootstrapResult;
    },
    handleAuthFailure: async (reason) => {
      calls.authFailures.push(reason);
      ticket = null;
      status.state = reason === 'revoked' ? 'revoked' : 'expired';
      for (const listener of [...listeners]) listener(status);
    },
    platformUserId: () => 'u-1',
    secretAccountKey: () => ticket ? owner : undefined,
    setStatus(patch) {
      Object.assign(status, patch);
      for (const listener of [...listeners]) listener(status);
    },
    setOwner(value) { owner = value; },
    setTicket(value) { ticket = value; },
    logout() {
      ticket = null;
      status.state = 'loggedOut';
      for (const listener of [...listeners]) listener(status);
    },
    bootstrapResult,
  };
  return { platform, status, calls, listeners, getTicket: () => ticket };
}

function makeLlmFetch(opts: {
  llm?: (call: number) => Response | Promise<Response>;
  ping?: () => Response | Promise<Response>;
  gateway?: (input: string, init: RequestInit) => Response | Promise<Response>;
  llmData?: Record<string, unknown>;
} = {}) {
  let llmCalls = 0;
  const requests: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries((init?.headers ?? {}) as Record<string, string>)) headers[key.toLowerCase()] = value;
    requests.push({ url, method: init?.method ?? 'GET', headers, ...(typeof init?.body === 'string' ? { body: init.body } : {}) });
    if (url.endsWith('/api/v1/client/llm')) {
      llmCalls += 1;
      if (opts.llm) return opts.llm(llmCalls);
      return json({ code: 0, data: { ...LLM_DATA, ...(opts.llmData ?? {}) } }, 200, { 'cache-control': 'no-store' });
    }
    if (url.endsWith('/api/v1/client/ping')) {
      return opts.ping ? opts.ping() : new Response(null, { status: 200 });
    }
    if (url.endsWith('/chat/completions')) {
      if (opts.gateway) return opts.gateway(url, init ?? {});
      return json({ id: 'chatcmpl-1', object: 'chat.completion', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    }
    return json({ code: 404, message: 'not found' }, 404);
  }) as unknown as typeof fetch;
  return { fetchImpl: fetchImpl as unknown as typeof fetch & { mock: any }, requests, get llmCalls() { return llmCalls; } };
}

function makeHarness(opts: {
  platformStatus?: Partial<PlatformStatusView>;
  initialTicket?: string | null;
  onSecret?: (secret: string) => void;
  llm?: (call: number) => Response | Promise<Response>;
  ping?: () => Response | Promise<Response>;
  gateway?: (input: string, init: RequestInit) => Response | Promise<Response>;
  llmData?: Record<string, unknown>;
  secrets?: MemorySecrets;
  log?: (level: 'info' | 'warn' | 'error', msg: string, ctx?: Record<string, unknown>) => void;
} = {}) {
  const fakePlatform = makePlatform(opts.platformStatus, opts.initialTicket);
  const secrets = opts.secrets ?? new MemorySecrets();
  const scheduler = new FakeScheduler();
  const views: PlatformLlmView[] = [];
  const fakeFetch = makeLlmFetch({ llm: opts.llm, ping: opts.ping, gateway: opts.gateway, llmData: opts.llmData });
  const controller = new PlatformLlmController({
    platform: fakePlatform.platform,
    secrets,
    clientVersion: '1.2.3',
    fetchImpl: fakeFetch.fetchImpl,
    scheduler,
    ...(opts.onSecret ? { onSecret: opts.onSecret } : {}),
    onChange: (view) => views.push(view),
    ...(opts.log ? { log: opts.log } : {}),
    requestTimeoutMs: 100,
    pingTimeoutMs: 50,
  });
  controller.start();
  return { ...fakePlatform, secrets, scheduler, controller, views, fetch: fakeFetch };
}

async function activate(h: ReturnType<typeof makeHarness>): Promise<PlatformLlmView> {
  h.platform.setStatus({ state: 'live' });
  return await h.controller.refreshFromPlatform('manual');
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('platform llm parsing helpers', () => {
  it('normalizes capabilities closed set: unknown ignored, missing/empty -> [chat]', () => {
    expect(normalizePlatformCapabilities(undefined)).toEqual({ capabilities: ['chat'], declared: false });
    expect(normalizePlatformCapabilities([])).toEqual({ capabilities: ['chat'], declared: false });
    expect(normalizePlatformCapabilities(['fast', 'mystery'])).toEqual({ capabilities: ['chat'], declared: false });
    expect(normalizePlatformCapabilities(['vision', 'unknown', 'vision'])).toEqual({ capabilities: ['chat', 'vision'], declared: true });
    expect(normalizePlatformCapabilities(['toolCall', 'longContext', 'thinking', 'reasoning'])).toEqual({
      capabilities: ['chat', 'toolCall', 'longContext', 'thinking', 'reasoning'],
      declared: true,
    });
  });

  it('context_window missing/0 -> 0; token_source missing -> session; key optional', () => {
    const zero = parseClientLlmPayload({ ...LLM_DATA, context_window: 0 });
    expect(zero?.contextWindow).toBe(0);
    const missing = parseClientLlmPayload({ base_url: LLM_DATA.base_url, model: LLM_DATA.model });
    expect(missing?.contextWindow).toBe(0);
    expect(missing?.tokenSource).toBe('session');
    expect(missing?.key).toBeUndefined();
    expect(missing?.capabilities).toEqual(['chat']);
    expect(missing?.capabilitiesDeclared).toBe(false);
  });
});

describe('platform llm state machine A/B/C/D', () => {
  it('login success acquires key, stores it only in platform.llmKey, keeps local keys untouched', async () => {
    const secrets = new MemorySecrets();
    await secrets.set('apiKey.deepseek', 'sk-local-deepseek');
    const h = makeHarness({ secrets });
    const view = await activate(h);
    expect(view.state).toBe('A');
    expect(view.model).toBe(LLM_DATA.model);
    expect(view.baseUrl).toBe(LLM_DATA.base_url);
    expect(view.contextWindow).toBe(131072);
    expect(view.capabilities).toEqual(['chat', 'toolCall']);
    expect(view.tokenSource).toBe('api_key');
    expect(view.wire).toBe('openai-completions');
    expect(await secrets.get(PLATFORM_LLM_KEY)).toBe(LLM_DATA.key);
    expect(await secrets.get(PLATFORM_LLM_KEY_OWNER)).toBe('https://rag.corp.com|u-1');
    // 否定式：平台 Key 绝不覆盖本地 provider 的 apiKey
    expect(await secrets.get('apiKey.deepseek')).toBe('sk-local-deepseek');
    expect(await secrets.get('apiKey.sparkii-gateway')).toBeNull();
    expect(JSON.stringify(h.views)).not.toContain('sk-spk-');
    expect(h.fetch.requests.every((req) => !req.url.includes('sk-spk-'))).toBe(true);
    const llmReq = h.fetch.requests.find((req) => req.url.endsWith('/api/v1/client/llm'));
    expect(llmReq?.headers.authorization).toBe('Bearer spk_test_ticket');
    expect(llmReq?.headers['x-client-version']).toBe('1.2.3');
  });

  it('policy.gateway_base_url empty -> B without calling /client/llm', async () => {
    const h = makeHarness({ platformStatus: { gatewayBaseUrl: '' } });
    const view = await activate(h);
    expect(view.state).toBe('B');
    expect(h.fetch.requests).toHaveLength(0);
  });

  it('/client/llm code=113 -> B, keeps ticket and does not error', async () => {
    const h = makeHarness({ llm: () => json({ code: 113, message: 'llm not configured' }) });
    const view = await activate(h);
    expect(view.state).toBe('B');
    expect(view.error).toBeUndefined();
    expect(h.getTicket()).toBe('spk_test_ticket');
    expect(h.calls.authFailures).toEqual([]);
  });

  it('/client/llm network failure or 5xx -> unavailable "配置暂不可用，重试", NOT B, ticket kept', async () => {
    for (const outcome of ['network', 'server'] as const) {
      const h = makeHarness({
        llm: () => {
          if (outcome === 'server') return json({ code: 500, message: 'boom' }, 500);
          throw new Error('ECONNREFUSED');
        },
      });
      const view = await activate(h);
      expect(view.state).toBe('unavailable');
      expect(view.state).not.toBe('B');
      expect(view.error).toEqual({ code: 'config_unavailable', message: '配置暂不可用，重试' });
      expect(h.getTicket()).toBe('spk_test_ticket');
      expect(h.calls.authFailures).toEqual([]);
      expect(h.controller.localFallback()).toBe('on');
    }
  });

  it('/client/llm code=112 -> C and clears platform key + model cache', async () => {
    const secrets = new MemorySecrets();
    await secrets.set(PLATFORM_LLM_KEY, LLM_DATA.key);
    await secrets.set('apiKey.deepseek', 'sk-local');
    const h = makeHarness({
      secrets,
      llm: (call) => call === 1
        ? json({ code: 0, data: LLM_DATA })
        : json({ code: 112, data: { reason: 'revoked' }, message: 'session revoked' }),
    });
    expect((await activate(h)).state).toBe('A');
    expect(await secrets.get(PLATFORM_LLM_KEY)).toBe(LLM_DATA.key);
    const next = await h.controller.refreshFromPlatform('reload');
    expect(next.state).toBe('C');
    expect(h.calls.authFailures).toEqual(['revoked']);
    expect(await secrets.get(PLATFORM_LLM_KEY)).toBeNull();
    expect(await secrets.get(PLATFORM_LLM_KEY_OWNER)).toBeNull();
    expect(await secrets.get('apiKey.deepseek')).toBe('sk-local');
  });

  it('/client/llm 403/108 desktop_key_revoked is a business error (no logout, no D, no local switch)', async () => {
    const secrets = new MemorySecrets();
    await secrets.set(PLATFORM_LLM_KEY, 'sk-spk-old');
    const h = makeHarness({
      secrets,
      llm: () => json({ code: 108, message: 'desktop_key_revoked' }, 403),
    });
    const view = await h.controller.refreshFromPlatform('manual');
    expect(view.state).toBe('unavailable');
    expect(view.localMode).toBe(false);
    expect(view.error?.code).toBe('desktop_key_revoked');
    expect(h.calls.authFailures).toEqual([]);
    expect(h.getTicket()).toBe('spk_test_ticket');
    expect(await secrets.get(PLATFORM_LLM_KEY)).toBeNull();
    // BLOCK-1: 108 清空 config 后 unavailable 不得静默回落本地
    expect(h.controller.blocksLocalFallback()).toBe(true);
    expect(h.controller.activeModelTarget()).toBeNull();
    const local = { activeProviderId: 'deepseek', defaultModel: 'deepseek-flash' };
    expect(resolveModelTarget(local, 'chat', h.controller.activeModelTarget(), h.controller.blocksLocalFallback())).toBeNull();
    expect((await h.controller.useLocalModel()).ok).toBe(true);
    expect(h.controller.view().localMode).toBe(true);
    expect(h.controller.blocksLocalFallback()).toBe(false);
    expect(resolveModelTarget(local, 'chat', h.controller.activeModelTarget(), h.controller.blocksLocalFallback()))
      .toEqual({ provider: 'deepseek', modelId: 'deepseek-flash' });
  });

  it('/client/llm 103 decrypt_failed clears platform key and reports business error', async () => {
    const secrets = new MemorySecrets();
    await secrets.set(PLATFORM_LLM_KEY, 'sk-spk-old');
    const h = makeHarness({
      secrets,
      llm: () => json({ code: 103, message: 'client_api_key_decrypt_failed' }),
    });
    const view = await h.controller.refreshFromPlatform('manual');
    expect(view.state).toBe('unavailable');
    expect(view.error?.code).toBe('client_api_key_decrypt_failed');
    expect(view.error?.message).toContain('重新登录或联系管理员');
    expect(await secrets.get(PLATFORM_LLM_KEY)).toBeNull();
    expect(h.getTicket()).toBe('spk_test_ticket');
    // BLOCK-1: 103 清空 config 后 unavailable 不得静默回落本地
    expect(h.controller.blocksLocalFallback()).toBe(true);
    expect(h.controller.activeModelTarget()).toBeNull();
    expect(resolveModelTarget(
      { activeProviderId: 'deepseek', defaultModel: 'deepseek-flash' },
      'chat',
      h.controller.activeModelTarget(),
      h.controller.blocksLocalFallback(),
    )).toBeNull();
    expect((await h.controller.useLocalModel()).ok).toBe(true);
    expect(h.controller.view().localMode).toBe(true);
    expect(h.controller.blocksLocalFallback()).toBe(false);
  });

  it('token_source missing -> session; no key is stored', async () => {
    const h = makeHarness({ llmData: { token_source: undefined, key: undefined } });
    const view = await activate(h);
    expect(view.state).toBe('A');
    expect(view.tokenSource).toBe('session');
    expect(h.secrets.data.has(PLATFORM_LLM_KEY)).toBe(false);
  });

  it('capabilities dropped by gateway -> ["chat"] and no compatibility warning data', async () => {
    const h = makeHarness({ llmData: { capabilities: undefined } });
    const view = await activate(h);
    expect(view.capabilities).toEqual(['chat']);
    expect(view.capabilitiesDeclared).toBe(false);
  });

  it('gateway 403/429/402/502 do not trigger D or switch local; only 503 model_not_configured -> B', async () => {
    let mode: '403' | '429' | '402' | '502' | '503' = '403';
    const h = makeHarness({
      gateway: () => {
        if (mode === '403') return json({ error: { message: 'disabled', type: 'permission_error', code: 'client_access_disabled' } }, 403);
        if (mode === '429') return json({ error: { message: 'rate', type: 'rate_limit_error', code: 'rate_limited' } }, 429);
        if (mode === '402') return json({ error: { message: 'quota', type: 'insufficient_quota', code: 'quota_exceeded' } }, 402);
        if (mode === '502') return json({ error: { message: 'upstream', type: 'server_error', code: 'upstream_error' } }, 502);
        return json({ error: { message: 'no model', type: 'server_error', code: 'model_not_configured' } }, 503);
      },
    });
    expect((await activate(h)).state).toBe('A');
    for (const next of ['403', '429', '402', '502'] as const) {
      mode = next;
      const handler = createGatewayProxyHandler({
        authToken: 'local-token',
        credential: async () => {
          const cred = await h.controller.gatewayCredential();
          return cred ? { baseUrl: cred.baseUrl, bearer: cred.bearer } : null;
        },
        onInvalidApiKey: async () => null,
        onSessionInvalid: async (code) => h.controller.onGatewaySessionInvalid(code),
        onModelNotConfigured: () => h.controller.onGatewayModelNotConfigured(),
        fetchImpl: h.fetch.fetchImpl,
      });
      const response = await handler({
        method: 'POST',
        url: '/api/v1/llm/v1/chat/completions',
        headers: { authorization: 'Bearer local-token', 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(response.status).toBe(Number(next));
      expect(h.controller.view().state).toBe('A');
      expect(h.controller.view().localMode).toBe(false);
    }
    mode = '503';
    const handler = createGatewayProxyHandler({
      authToken: 'local-token',
      credential: async () => {
        const cred = await h.controller.gatewayCredential();
        return cred ? { baseUrl: cred.baseUrl, bearer: cred.bearer } : null;
      },
      onInvalidApiKey: async () => null,
      onSessionInvalid: async (code) => h.controller.onGatewaySessionInvalid(code),
      onModelNotConfigured: () => h.controller.onGatewayModelNotConfigured(),
      fetchImpl: h.fetch.fetchImpl,
    });
    const response = await handler({
      method: 'POST',
      url: '/api/v1/llm/v1/chat/completions',
      headers: { authorization: 'Bearer local-token', 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(response.status).toBe(503);
    expect(h.controller.view().state).toBe('B');
  });

  it('probe: consecutive 1 failure does NOT trigger D; consecutive 2 (2s apart) triggers D', async () => {
    let alive = false;
    const h = makeHarness({ ping: () => alive ? new Response(null, { status: 200 }) : new Response(null, { status: 503 }) });
    await activate(h);
    expect(h.controller.view().state).toBe('A');
    expect(h.scheduler.delays()).toContain(30_000);
    h.scheduler.entries = h.scheduler.entries.filter((entry) => entry.cancelled || entry.ms !== 30_000);
    expect(await h.controller.probeNow()).toBe(false);
    expect(h.controller.view().state).toBe('A');
    expect(h.scheduler.delays()).toContain(2_000);
    // 第二次失败（间隔 2s 的任务触发）
    await h.scheduler.fireByDelay(2_000);
    expect(h.controller.view().state).toBe('D');
    expect(h.controller.view().disconnectId).toBe(1);
    expect(h.controller.view().localMode).toBe(false);
    expect(h.scheduler.delays()).toContain(30_000);
    // 204 也算活
    alive = true;
    // D 态单次成功不恢复
    expect(await h.controller.probeNow()).toBe(true);
    expect(h.controller.view().state).toBe('D');
    expect(h.controller.view().recoverySeq).toBeUndefined();
  });

  it('probe treats 204 as alive; 1 successful ping resets failures', async () => {
    let pingStatus = 204;
    const h = makeHarness({ ping: () => new Response(null, { status: pingStatus }) });
    await activate(h);
    pingStatus = 500;
    expect(await h.controller.probeNow()).toBe(false);
    pingStatus = 204;
    expect(await h.controller.probeNow()).toBe(true);
    pingStatus = 500;
    expect(await h.controller.probeNow()).toBe(false);
    expect(h.controller.view().state).toBe('A');
  });

  it('D recovery: 30s two consecutive successful pings auto switch back + recoverySeq for toast', async () => {
    let alive = false;
    const h = makeHarness({ ping: () => alive ? new Response(null, { status: 200 }) : new Response(null, { status: 500 }) });
    await activate(h);
    await h.controller.probeNow();
    await h.scheduler.fireByDelay(2_000);
    expect(h.controller.view().state).toBe('D');
    // 不自动切本地：D 态未选择本地前仍指向平台模型（新请求会失败而不是悄悄走本地）
    expect(h.controller.activeModelTarget()).toEqual({ provider: 'sparkii-gateway', modelId: LLM_DATA.model });
    // D + local_fallback=on 由平台目标覆盖（不自动切本地），不靠 blocks 标志。
    expect(h.controller.blocksLocalFallback()).toBe(false);
    const ok = await h.controller.useLocalModel();
    expect(ok.ok).toBe(true);
    expect(h.controller.view().localMode).toBe(true);
    expect(h.controller.activeModelTarget()).toBeNull();
    expect(h.controller.blocksLocalFallback()).toBe(false);
    // 恢复探活间隔 30s
    expect(h.scheduler.delays()).toContain(30_000);
    alive = true;
    expect(await h.controller.probeNow()).toBe(true);
    expect(h.controller.view().state).toBe('D');
    expect(h.controller.view().localMode).toBe(true);
    expect(h.controller.view().recoverySeq).toBeUndefined();
    expect(h.scheduler.delays()).toContain(30_000);
    expect(await h.controller.probeNow()).toBe(true);
    expect(h.controller.view().state).toBe('A');
    expect(h.controller.view().localMode).toBe(false);
    expect(h.controller.view().recoverySeq).toBe(1);
  });

  it('local_fallback=off: B/D do not allow manual local entry; missing defaults to on', async () => {
    const off = makeHarness({ platformStatus: { localFallback: 'off' } });
    expect(off.controller.localFallback()).toBe('off');
    expect((await activate(off)).state).toBe('A');
    await off.controller.onGatewayModelNotConfigured();
    expect(off.controller.view().state).toBe('B');
    expect((await off.controller.useLocalModel()).ok).toBe(false);
    expect(off.controller.view().localMode).toBe(false);
    const missing = makeHarness({ platformStatus: { localFallback: undefined } });
    expect(missing.controller.localFallback()).toBe('on');
  });

  it('multi-account: switch owner clears key; B account cannot use A key', async () => {
    const secrets = new MemorySecrets();
    const h = makeHarness({ secrets });
    expect((await activate(h)).state).toBe('A');
    expect(await secrets.get(PLATFORM_LLM_KEY)).toBe(LLM_DATA.key);
    // 同一 session 换账号（尚未重拉）：旧 Key 不得再用
    h.platform.setOwner('https://rag.corp.com|u-2');
    expect(await h.controller.gatewayCredential()).toBeNull();
    expect(await secrets.get(PLATFORM_LLM_KEY)).toBeNull();
    // 重拉后得到 B 账号的新 Key
    const keyB = 'sk-spk-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const hB = makeHarness({
      secrets: await (async () => {
        const s = new MemorySecrets();
        await s.set(PLATFORM_LLM_KEY, LLM_DATA.key);
        await s.set(PLATFORM_LLM_KEY_OWNER, 'https://rag.corp.com|u-1');
        await s.set('apiKey.deepseek', 'sk-local');
        return s;
      })(),
      llmData: { key: keyB },
    });
    hB.platform.setOwner('https://rag.corp.com|u-2');
    const viewB = await activate(hB);
    expect(viewB.state).toBe('A');
    expect(await hB.secrets.get(PLATFORM_LLM_KEY)).toBe(keyB);
    expect(await hB.secrets.get(PLATFORM_LLM_KEY_OWNER)).toBe('https://rag.corp.com|u-2');
    expect(await hB.secrets.get('apiKey.deepseek')).toBe('sk-local');
  });

  it('logout clears platform.llmKey and cache; local apiKey survives', async () => {
    const secrets = new MemorySecrets();
    await secrets.set('apiKey.deepseek', 'sk-local');
    const h = makeHarness({ secrets });
    await activate(h);
    h.platform.logout();
    await h.controller.clearForLogout();
    expect(h.controller.view().state).toBe('C');
    expect(await secrets.get(PLATFORM_LLM_KEY)).toBeNull();
    expect(await secrets.get(PLATFORM_LLM_KEY_OWNER)).toBeNull();
    expect(await secrets.get('apiKey.deepseek')).toBe('sk-local');
  });

  it('periodic refresh every 5 minutes re-pulls bootstrap + /client/llm', async () => {
    const h = makeHarness();
    await activate(h);
    expect(h.scheduler.delays()).toContain(5 * 60_000);
    const before = h.fetch.requests.length;
    await h.controller.maintenanceTick();
    expect(h.calls.bootstrap).toBe(1);
    expect(h.fetch.requests.slice(before).some((req) => req.url.endsWith('/api/v1/client/llm'))).toBe(true);
    expect(h.controller.view().state).toBe('A');
  });

  it('http base_url sets http flag; https does not', async () => {
    const httpHarness = makeHarness({ llmData: { base_url: 'http://1.94.55.61/api/v1/llm/v1' } });
    expect((await activate(httpHarness)).http).toBe(true);
    const httpsHarness = makeHarness({ llmData: { base_url: 'https://rag.corp.com/api/v1/llm/v1' } });
    expect((await activate(httpsHarness)).http).toBe(false);
  });
});

describe('gateway proxy and 401 reload-once semantics', () => {
  function makeProxy(controller: PlatformLlmController, fetchImpl: typeof fetch) {
    return createGatewayProxyHandler({
      authToken: 'local-token',
      credential: async () => {
        const cred = await controller.gatewayCredential();
        return cred ? { baseUrl: cred.baseUrl, bearer: cred.bearer } : null;
      },
      onInvalidApiKey: async () => {
        const cred = await controller.reloadAfterInvalidApiKey();
        return cred ? { baseUrl: cred.baseUrl, bearer: cred.bearer } : null;
      },
      onSessionInvalid: async (code) => controller.onGatewaySessionInvalid(code),
      onModelNotConfigured: () => controller.onGatewayModelNotConfigured(),
      fetchImpl,
    });
  }

  it('GET /models forwards to platform /models with Bearer and applies the same auth/error handling; non-platform paths stay 404', async () => {
    const seen: Array<{ url: string; method: string; auth: string }> = [];
    const handler = createGatewayProxyHandler({
      authToken: 'local-token',
      credential: async () => ({ baseUrl: 'https://platform.example/api/v1/llm/v1', bearer: 'sk-spk-models-secret' }),
      onInvalidApiKey: async () => null,
      onSessionInvalid: async () => {},
      onModelNotConfigured: () => {},
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        seen.push({
          url: String(input),
          method: init?.method ?? 'GET',
          auth: String((init?.headers as Record<string, string>)?.authorization ?? ''),
        });
        return json({ object: 'list', data: [{ id: 'm-platform', object: 'model' }] }, 200, { 'x-request-id': 'models-req-1' });
      }) as typeof fetch,
    });
    const res = await handler({
      method: 'GET',
      url: '/api/v1/llm/v1/models',
      headers: { authorization: 'Bearer local-token', accept: 'application/json' },
      body: '',
    });
    expect(res.status).toBe(200);
    const modelsBody = typeof res.body === 'string' ? res.body : await new Response(res.body as ReadableStream).text();
    expect(JSON.parse(modelsBody).data[0].id).toBe('m-platform');
    expect(seen).toEqual([{ url: 'https://platform.example/api/v1/llm/v1/models', method: 'GET', auth: 'Bearer sk-spk-models-secret' }]);
    const notFound = await handler({
      method: 'GET',
      url: '/api/v1/llm/v1/other',
      headers: { authorization: 'Bearer local-token' },
      body: '',
    });
    expect(notFound.status).toBe(404);
    const suffixOnly = await handler({
      method: 'GET',
      url: '/api/v1/llm/v1/foo/models',
      headers: { authorization: 'Bearer local-token' },
      body: '',
    });
    expect(suffixOnly.status).toBe(404);
    const unauthorized = await handler({
      method: 'GET',
      url: '/api/v1/llm/v1/models',
      headers: { authorization: 'Bearer wrong-token' },
      body: '',
    });
    expect(unauthorized.status).toBe(401);
  });

  it('A refresh 500 keeps platform target and proxy answers 503 platform_unavailable (never local)', async () => {
    let fail = false;
    const h = makeHarness({
      llm: () => fail ? json({ code: 500, message: 'down' }, 500) : json({ code: 0, data: LLM_DATA }),
    });
    await activate(h);
    fail = true;
    await h.controller.refreshFromPlatform('manual');
    expect(h.controller.view().state).toBe('unavailable');
    expect(h.controller.activeModelTarget()).toEqual({ provider: 'sparkii-gateway', modelId: LLM_DATA.model });
    const proxy = makeProxy(h.controller, h.fetch.fetchImpl);
    const response = await proxy({
      method: 'POST',
      url: '/api/v1/llm/v1/chat/completions',
      headers: { authorization: 'Bearer local-token', 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(response.status).toBe(503);
    expect(String(response.body)).toContain('platform_unavailable');
  });

  it('GET /models retries once on 401 invalid_api_key after reloading credentials', async () => {
    let calls = 0;
    let reloads = 0;
    const auths: string[] = [];
    const logs: Array<{ msg: string; ctx?: Record<string, unknown> }> = [];
    const handler = createGatewayProxyHandler({
      authToken: 'local-token',
      log: (_level, msg, ctx) => logs.push({ msg, ...(ctx ? { ctx } : {}) }),
      credential: async () => ({ baseUrl: 'https://platform.example/api/v1/llm/v1', bearer: 'sk-spk-old' }),
      onInvalidApiKey: async () => {
        reloads += 1;
        return { baseUrl: 'https://platform.example/api/v1/llm/v1', bearer: 'sk-spk-new' };
      },
      onSessionInvalid: async () => {},
      onModelNotConfigured: () => {},
      fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        calls += 1;
        auths.push(String((init?.headers as Record<string, string>)?.authorization ?? ''));
        if (calls === 1) return json({ error: { message: 'bad key', type: 'authentication_error', code: 'invalid_api_key' } }, 401);
        return json({ object: 'list', data: [{ id: 'm-platform' }] }, 200);
      }) as typeof fetch,
    });
    const res = await handler({
      method: 'GET',
      url: '/api/v1/llm/v1/models',
      headers: { authorization: 'Bearer local-token' },
      body: '',
    });
    expect(res.status).toBe(200);
    expect(calls).toBe(2);
    expect(reloads).toBe(1);
    expect(auths).toEqual(['Bearer sk-spk-old', 'Bearer sk-spk-new']);
    const logged = logs.find((entry) => entry.msg === 'platform_gateway_request');
    expect(logged?.ctx).toMatchObject({ status: 200, retried: true });
  });

  it('logs sanitized gateway requests and SSE stream end with status, never body/key/token', async () => {
    const logs: Array<{ level: string; msg: string; ctx?: Record<string, unknown> }> = [];
    const sse = new ReadableStream<Uint8Array>({
      start(stream) {
        stream.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'));
        stream.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
        stream.close();
      },
    });
    const handler = createGatewayProxyHandler({
      authToken: 'local-token',
      credential: async () => ({ baseUrl: 'https://platform.example/api/v1/llm/v1', bearer: 'sk-spk-log-secret' }),
      onInvalidApiKey: async () => null,
      onSessionInvalid: async () => {},
      onModelNotConfigured: () => {},
      log: (level, msg, ctx) => logs.push({ level, msg, ...(ctx ? { ctx } : {}) }),
      fetchImpl: (async () => new Response(sse, {
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'x-request-id': 'gw-req-1' },
      })) as typeof fetch,
    });
    const res = await handler({
      method: 'POST',
      url: '/api/v1/llm/v1/chat/completions',
      headers: { authorization: 'Bearer local-token', 'content-type': 'application/json' },
      body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: 'sk-spk-body-secret' }] }),
    });
    expect(res.status).toBe(200);
    await new Response(res.body as ReadableStream).text();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const events = logs.filter((entry) => entry.msg === 'platform_gateway_request');
    expect(events.length).toBeGreaterThanOrEqual(2);
    expect(events[0]?.ctx).toMatchObject({
      method: 'POST',
      path: '/api/v1/llm/v1/chat/completions',
      status: 200,
      requestId: 'gw-req-1',
      retried: false,
    });
    expect(events.some((entry) => entry.ctx?.streamEnded === true && entry.ctx?.status === 200)).toBe(true);
    const serialized = JSON.stringify(logs);
    expect(serialized).not.toContain('sk-spk');
    expect(serialized).not.toContain('local-token');
    expect(serialized).not.toContain('body-secret');
  });

  it('omits model and injects Bearer sk-spk; streams SSE through', async () => {
    const sse = new ReadableStream<Uint8Array>({
      start(stream) {
        stream.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"你"}}]}\n\n'));
        stream.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
        stream.close();
      },
    });
    let seenBody = '';
    let seenAuth = '';
    const h = makeHarness({
      gateway: (_url, init) => {
        seenBody = String(init.body ?? '');
        seenAuth = String((init.headers as Record<string, string>).authorization ?? '');
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      },
    });
    await activate(h);
    const proxy = makeProxy(h.controller, h.fetch.fetchImpl);
    const response = await proxy({
      method: 'POST',
      url: '/api/v1/llm/v1/chat/completions',
      headers: { authorization: 'Bearer local-token', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'should-be-omitted', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('text/event-stream');
    expect(seenAuth).toBe(`Bearer ${LLM_DATA.key}`);
    expect(JSON.parse(seenBody)).toEqual({ stream: true, messages: [{ role: 'user', content: 'hi' }] });
    expect('model' in JSON.parse(seenBody)).toBe(false);
    const text = await new Response(response.body as ReadableStream).text();
    expect(text).toContain('data: [DONE]');
  });

  it('401 invalid_api_key: reload /client/llm once -> swap key -> retry original request once (success)', async () => {
    const newKey = 'sk-spk-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const authHeaders: string[] = [];
    let chatCalls = 0;
    const h = makeHarness({
      llm: (call) => json({ code: 0, data: { ...LLM_DATA, key: call === 1 ? LLM_DATA.key : newKey } }),
      gateway: (_url, init) => {
        chatCalls += 1;
        authHeaders.push(String((init.headers as Record<string, string>).authorization ?? ''));
        if (chatCalls === 1) return json({ error: { message: 'bad key', type: 'authentication_error', code: 'invalid_api_key' } }, 401);
        return json({ id: 'ok', object: 'chat.completion', model: LLM_DATA.model, choices: [{ message: { role: 'assistant', content: 'ok' } }] });
      },
    });
    await activate(h);
    const proxy = makeProxy(h.controller, h.fetch.fetchImpl);
    const response = await proxy({
      method: 'POST',
      url: '/api/v1/llm/v1/chat/completions',
      headers: { authorization: 'Bearer local-token', 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(response.status).toBe(200);
    expect(chatCalls).toBe(2);
    expect(authHeaders).toEqual([`Bearer ${LLM_DATA.key}`, `Bearer ${newKey}`]);
    expect(h.fetch.llmCalls).toBe(2);
    expect(await h.secrets.get(PLATFORM_LLM_KEY)).toBe(newKey);
    expect(h.controller.view().state).toBe('A');
    expect(h.controller.view().localMode).toBe(false);
  });

  it('401 invalid_api_key reload network failure keeps A and does not switch local', async () => {
    const h = makeHarness({
      llm: (call) => call === 1 ? json({ code: 0, data: LLM_DATA }) : json({ code: 500, message: 'down' }, 500),
      gateway: () => json({ error: { message: 'bad key', type: 'authentication_error', code: 'invalid_api_key' } }, 401),
    });
    await activate(h);
    const proxy = makeProxy(h.controller, h.fetch.fetchImpl);
    const response = await proxy({
      method: 'POST',
      url: '/api/v1/llm/v1/chat/completions',
      headers: { authorization: 'Bearer local-token', 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(response.status).toBe(401);
    expect(h.controller.view().state).toBe('A');
    expect(h.controller.view().localMode).toBe(false);
    expect(h.controller.activeModelTarget()).not.toBeNull();
    expect(h.getTicket()).toBe('spk_test_ticket');
    // BLOCK-9：恢复 A 后必须重新挂上 30s ping 探活（refresh 5min 之外）
    expect(h.scheduler.delays()).toContain(30_000);
    expect(h.scheduler.delays()).toContain(5 * 60_000);
  });

  it('401 invalid_api_key persists: reload called once total, error surfaced, no D/logout/local', async () => {
    const h = makeHarness({
      gateway: () => json({ error: { message: 'bad key', type: 'authentication_error', code: 'invalid_api_key' } }, 401),
    });
    await activate(h);
    const proxy = makeProxy(h.controller, h.fetch.fetchImpl);
    const response = await proxy({
      method: 'POST',
      url: '/api/v1/llm/v1/chat/completions',
      headers: { authorization: 'Bearer local-token', 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(response.status).toBe(401);
    expect(String(response.body)).toContain('invalid_api_key');
    expect(h.fetch.llmCalls).toBe(2); // initial acquire + exactly one reload
    expect(h.controller.view().state).toBe('A');
    expect(h.controller.view().localMode).toBe(false);
    expect(h.getTicket()).toBe('spk_test_ticket');
    expect(h.calls.authFailures).toEqual([]);
  });

  it('gateway 401 session_revoked/session_expired returns C (no D)', async () => {
    const h = makeHarness({
      llmData: { token_source: 'session', key: undefined },
      gateway: () => json({ error: { message: 'revoked', type: 'authentication_error', code: 'session_revoked' } }, 401),
    });
    await activate(h);
    const proxy = makeProxy(h.controller, h.fetch.fetchImpl);
    const response = await proxy({
      method: 'POST',
      url: '/api/v1/llm/v1/chat/completions',
      headers: { authorization: 'Bearer local-token', 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(response.status).toBe(401);
    expect(h.calls.authFailures).toEqual(['revoked']);
    expect(h.controller.view().state).toBe('C');
    expect(h.controller.view().localMode).toBe(false);
  });

  it('in-flight stream is not interrupted by a D transition', async () => {
    let closeStream: (() => void) | undefined;
    const sse = new ReadableStream<Uint8Array>({
      start(stream) {
        stream.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"first"}}]}\n\n'));
        closeStream = () => {
          stream.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
          stream.close();
        };
      },
    });
    const alive = false;
    const h = makeHarness({
      ping: () => alive ? new Response(null, { status: 200 }) : new Response(null, { status: 500 }),
      gateway: () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    });
    await activate(h);
    const proxy = makeProxy(h.controller, h.fetch.fetchImpl);
    const response = await proxy({
      method: 'POST',
      url: '/api/v1/llm/v1/chat/completions',
      headers: { authorization: 'Bearer local-token', 'content-type': 'application/json' },
      body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain('first');
    // 流进行中：连续两次 ping 失败进入 D
    await h.controller.probeNow();
    await h.scheduler.fireByDelay(2_000);
    expect(h.controller.view().state).toBe('D');
    expect(h.controller.view().localMode).toBe(false);
    // 已开始的流仍然读完
    closeStream?.();
    let rest = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      rest += new TextDecoder().decode(value);
    }
    expect(rest).toContain('[DONE]');
  });
});

describe('review BLOCK fixes', () => {
  it('B1: D + localMode maintenance refresh failure keeps D/localMode and 30s recovery still reaches A+toast', async () => {
    let alive = false;
    let failLlm = false;
    const h = makeHarness({
      llm: () => failLlm ? json({ code: 500, message: 'boom' }, 500) : json({ code: 0, data: LLM_DATA }),
      ping: () => alive ? new Response(null, { status: 200 }) : new Response(null, { status: 500 }),
    });
    await activate(h);
    await h.controller.probeNow();
    await h.scheduler.fireByDelay(2_000);
    expect(h.controller.view().state).toBe('D');
    expect((await h.controller.useLocalModel()).ok).toBe(true);
    expect(h.controller.view().state).toBe('D');
    expect(h.controller.view().localMode).toBe(true);
    const llmCallsBefore = h.fetch.llmCalls;
    failLlm = true;
    // 5 分钟维护定时器不在 D/localMode 下刷新配置
    await h.controller.maintenanceTick();
    expect(h.fetch.llmCalls).toBe(llmCallsBefore);
    expect(h.controller.view().state).toBe('D');
    expect(h.controller.view().localMode).toBe(true);
    expect(h.scheduler.delays()).toContain(30_000);
    // 即便有一次刷新（如恢复路径）失败，也必须保持 D/localMode 与 30s 恢复探活
    await h.controller.refreshFromPlatform('manual', { allowWhileDisconnected: true });
    expect(h.controller.view().state).toBe('D');
    expect(h.controller.view().localMode).toBe(true);
    expect(h.scheduler.delays()).toContain(30_000);
    // 恢复探活连续 2 次成功 -> 重拉配置并回 A + toast
    alive = true;
    failLlm = false;
    const beforeBootstrap = h.calls.bootstrap;
    const beforeLlm = h.fetch.llmCalls;
    expect(await h.controller.probeNow()).toBe(true);
    expect(h.controller.view().state).toBe('D');
    expect(await h.controller.probeNow()).toBe(true);
    expect(h.controller.view().state).toBe('A');
    expect(h.controller.view().localMode).toBe(false);
    expect(h.controller.view().recoverySeq).toBe(1);
    expect(h.calls.bootstrap).toBeGreaterThan(beforeBootstrap);
    expect(h.fetch.llmCalls).toBeGreaterThan(beforeLlm);
  });

  it('B3: D/unavailable keeps loopback provider; proxy returns 503 platform_unavailable, localMode removes provider', async () => {
    const alive = false;
    const h = makeHarness({
      ping: () => alive ? new Response(null, { status: 200 }) : new Response(null, { status: 500 }),
    });
    await activate(h);
    expect(await h.controller.proxyProvider()).not.toBeNull();
    await h.controller.probeNow();
    await h.scheduler.fireByDelay(2_000);
    expect(h.controller.view().state).toBe('D');
    const providerD = await h.controller.proxyProvider();
    expect(providerD).not.toBeNull();
    expect(providerD?.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/api\/v1\/llm\/v1$/);
    expect(await h.controller.gatewayCredential()).toBeNull();
    // 经 proxy 调用返回 503（不是 unknown model）
    const handler = createGatewayProxyHandler({
      authToken: 'local-token',
      credential: async () => null,
      onInvalidApiKey: async () => null,
      onSessionInvalid: async (code) => h.controller.onGatewaySessionInvalid(code),
      onModelNotConfigured: () => h.controller.onGatewayModelNotConfigured(),
      fetchImpl: h.fetch.fetchImpl,
    });
    const res503 = await handler({
      method: 'POST', url: '/api/v1/llm/v1/chat/completions',
      headers: { authorization: 'Bearer local-token', 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(res503.status).toBe(503);
    expect(String(res503.body)).toContain('platform_unavailable');
    // 用户显式本地模式移除平台 provider
    expect((await h.controller.useLocalModel()).ok).toBe(true);
    expect(await h.controller.proxyProvider()).toBeNull();
    // unavailable（已有 config）仍保留 provider
    let failLlm = false;
    const h2 = makeHarness({ llm: () => failLlm ? json({ code: 500, message: 'down' }, 500) : json({ code: 0, data: LLM_DATA }) });
    await activate(h2);
    failLlm = true;
    await h2.controller.refreshFromPlatform('manual');
    expect(h2.controller.view().state).toBe('unavailable');
    expect(await h2.controller.proxyProvider()).not.toBeNull();
    // unavailable 下保留最后平台目标，不静默切本地；手动选本地才进入 localMode
    expect(h2.controller.activeModelTarget()).toEqual({ provider: 'sparkii-gateway', modelId: LLM_DATA.model });
    expect((await h2.controller.useLocalModel()).ok).toBe(true);
    expect(h2.controller.view().localMode).toBe(true);
    expect(await h2.controller.proxyProvider()).toBeNull();
  });

  it('B4: blocksLocalFallback for B/D/unavailable with local_fallback=off; unavailable(on) keeps platform target', async () => {
    const on = makeHarness();
    await activate(on);
    expect(on.controller.blocksLocalFallback()).toBe(false);
    on.controller.onGatewayModelNotConfigured();
    expect(on.controller.view().state).toBe('B');
    expect(on.controller.blocksLocalFallback()).toBe(false);
    // B(on) useLocalModel 返回 ok 但不需 localMode（本地已可用）
    expect((await on.controller.useLocalModel()).ok).toBe(true);
    expect(on.controller.view().localMode).toBe(false);

    const off = makeHarness({ platformStatus: { localFallback: 'off' } });
    await activate(off);
    off.controller.onGatewayModelNotConfigured();
    expect(off.controller.view().state).toBe('B');
    expect(off.controller.blocksLocalFallback()).toBe(true);
    expect((await off.controller.useLocalModel()).ok).toBe(false);
    expect(off.controller.activeModelTarget()).toBeNull();

    const unavailable = makeHarness({ llm: () => json({ code: 500 }, 500) });
    await activate(unavailable);
    expect(unavailable.controller.view().state).toBe('unavailable');
    // BLOCK-1: 无 last config 的 unavailable 必须阻断自动本地
    expect(unavailable.controller.blocksLocalFallback()).toBe(true);
    expect(unavailable.controller.activeModelTarget()).toBeNull();
    const localSettings = { activeProviderId: 'deepseek', defaultModel: 'deepseek-flash' };
    expect(resolveModelTarget(
      localSettings, 'chat',
      unavailable.controller.activeModelTarget(), unavailable.controller.blocksLocalFallback(),
    )).toBeNull();
    expect((await unavailable.controller.useLocalModel()).ok).toBe(true);
    expect(unavailable.controller.view().localMode).toBe(true);
    expect(unavailable.controller.blocksLocalFallback()).toBe(false);
    expect(resolveModelTarget(
      localSettings, 'chat',
      unavailable.controller.activeModelTarget(), unavailable.controller.blocksLocalFallback(),
    )).toEqual({ provider: 'deepseek', modelId: 'deepseek-flash' });

    const fromB = makeHarness({ platformStatus: { gatewayBaseUrl: '' }, llm: () => json({ code: 500 }, 500) });
    await activate(fromB);
    expect(fromB.controller.view().state).toBe('B');
    fromB.platform.setStatus({ gatewayBaseUrl: 'https://rag.corp.com/api/v1/llm/v1' });
    await flush();
    expect(fromB.controller.view().state).toBe('unavailable');
    expect(fromB.controller.view().localMode).toBe(false);
    expect(fromB.controller.blocksLocalFallback()).toBe(true);
    expect(fromB.controller.activeModelTarget()).toBeNull();

    const unavailableOff = makeHarness({ platformStatus: { localFallback: 'off' }, llm: () => json({ code: 500 }, 500) });
    await activate(unavailableOff);
    expect(unavailableOff.controller.view().state).toBe('unavailable');
    expect(unavailableOff.controller.blocksLocalFallback()).toBe(true);
    expect(unavailableOff.controller.activeModelTarget()).toBeNull();
    expect(resolveModelTarget(
      { activeProviderId: 'deepseek', defaultModel: 'deepseek-flash' },
      'chat',
      unavailableOff.controller.activeModelTarget(),
      unavailableOff.controller.blocksLocalFallback(),
    )).toBeNull();

    const dOn = makeHarness({ ping: () => new Response(null, { status: 500 }) });
    await activate(dOn);
    await dOn.controller.probeNow();
    await dOn.scheduler.fireByDelay(2_000);
    expect(dOn.controller.view().state).toBe('D');
    expect(dOn.controller.activeModelTarget()).toEqual({ provider: 'sparkii-gateway', modelId: LLM_DATA.model });
    // 用户显式本地后 activeModelTarget=null（本地可用）
    await dOn.controller.useLocalModel();
    expect(dOn.controller.activeModelTarget()).toBeNull();

    const dOff = makeHarness({ platformStatus: { localFallback: 'off' }, ping: () => new Response(null, { status: 500 }) });
    await activate(dOff);
    await dOff.controller.probeNow();
    await dOff.scheduler.fireByDelay(2_000);
    expect(dOff.controller.view().state).toBe('D');
    expect(dOff.controller.blocksLocalFallback()).toBe(true);
  });

  it('B6: D retry re-pulls bootstrap + /client/llm and uses fresh base_url/model/key', async () => {
    let alive = false;
    let updated = false;
    const newKey = 'sk-spk-cccccccccccccccccccccccccccccccc';
    const h = makeHarness({
      ping: () => alive ? new Response(null, { status: 200 }) : new Response(null, { status: 500 }),
      llm: (call) => json({
        code: 0,
        data: updated ? {
          ...LLM_DATA,
          base_url: 'https://new.corp.com/api/v1/llm/v1',
          model: 'new-model-ref',
          key: newKey,
        } : LLM_DATA,
      }),
    });
    await activate(h);
    expect(h.fetch.llmCalls).toBe(1);
    await h.controller.probeNow();
    await h.scheduler.fireByDelay(2_000);
    expect(h.controller.view().state).toBe('D');
    alive = true;
    updated = true;
    const beforeBootstrap = h.calls.bootstrap;
    const retry = await h.controller.retry();
    expect(retry.ok).toBe(true);
    expect(h.calls.bootstrap).toBeGreaterThan(beforeBootstrap);
    expect(h.fetch.llmCalls).toBe(2);
    expect(h.controller.view().state).toBe('A');
    expect(h.controller.view().baseUrl).toBe('https://new.corp.com/api/v1/llm/v1');
    expect(h.controller.view().model).toBe('new-model-ref');
    expect(h.controller.view().recoverySeq).toBe(1);
    expect(await h.secrets.get(PLATFORM_LLM_KEY)).toBe(newKey);
  });

  it('B7: stale key cleanup on log out/auth failure/account-change even when C/inactive', async () => {
    const preseed = async () => {
      const secrets = new MemorySecrets();
      await secrets.set(PLATFORM_LLM_KEY, 'sk-spk-stale');
      await secrets.set(PLATFORM_LLM_KEY_OWNER, 'https://rag.corp.com|u-old');
      await secrets.set('apiKey.deepseek', 'sk-local');
      return secrets;
    };
    // 1) 新进程 loggedOut 启动：start() 清 stale key
    const secrets1 = await preseed();
    const h1 = makeHarness({ secrets: secrets1, platformStatus: { state: 'loggedOut', managed: false }, initialTicket: null });
    await h1.controller.clearForLogout();
    await flush();
    expect(await secrets1.get(PLATFORM_LLM_KEY)).toBeNull();
    expect(await secrets1.get(PLATFORM_LLM_KEY_OWNER)).toBeNull();
    expect(await secrets1.get('apiKey.deepseek')).toBe('sk-local');

    // 2) 未激活 C 态 + 账号变化 reason=logout（previous undefined）也清 keyring
    const secrets2 = await preseed();
    const h2 = makeHarness({ secrets: secrets2 });
    await h2.controller.onAccountChanged({ reason: 'logout' });
    expect(await secrets2.get(PLATFORM_LLM_KEY)).toBeNull();
    expect(await secrets2.get(PLATFORM_LLM_KEY_OWNER)).toBeNull();

    // 3) 未激活 C 态 + auth_failure 也清
    const secrets3 = await preseed();
    const h3 = makeHarness({ secrets: secrets3 });
    await h3.controller.onAccountChanged({ reason: 'auth_failure' });
    expect(await secrets3.get(PLATFORM_LLM_KEY)).toBeNull();
    expect(await secrets3.get(PLATFORM_LLM_KEY_OWNER)).toBeNull();

    // 4) platform-status 进入 expired 时无条件清（内存无 key/config、state C）
    const secrets4 = await preseed();
    const h4 = makeHarness({ secrets: secrets4 });
    h4.platform.setStatus({ state: 'expired' });
    await flush();
    expect(h4.controller.view().state).toBe('C');
    expect(await secrets4.get(PLATFORM_LLM_KEY)).toBeNull();
    expect(await secrets4.get(PLATFORM_LLM_KEY_OWNER)).toBeNull();
  });

  it('mode != gateway is not treated as A', async () => {
    const h = makeHarness({ llmData: { mode: 'direct' } });
    const view = await activate(h);
    expect(view.state).not.toBe('A');
    expect(view.state).toBe('unavailable');
    expect(view.error?.code).toBe('unsupported_mode');
  });

  it('registers acquired key via onSecret without exposing it in view', async () => {
    const seen: string[] = [];
    const h = makeHarness({ onSecret: (secret) => seen.push(secret) });
    const view = await activate(h);
    expect(seen).toContain(LLM_DATA.key);
    expect(JSON.stringify(view)).not.toContain(LLM_DATA.key);
  });
});

describe('old server / local fallback compatibility', () => {
  it.each([
    ['empty gateway_base_url', { platformStatus: { gatewayBaseUrl: '' }, llm: undefined }, 'B', false],
    ['llm 404', { llm: () => json({ code: 404, message: 'not found' }, 404) }, 'unavailable', true],
    ['llm 5xx', { llm: () => json({ code: 500, message: 'down' }, 500) }, 'unavailable', true],
  ] as const)('%s: platform ticket/settings remain; B(on) allows local, unavailable blocks local until manual', async (_name, opts, expectedState, blocked) => {
    const h = makeHarness({ ...(opts as any), platformStatus: { ...(opts as any).platformStatus, localFallback: undefined } });
    const view = await activate(h);
    expect(view.state).toBe(expectedState);
    expect(h.controller.blocksLocalFallback()).toBe(blocked);
    expect(h.controller.activeModelTarget()).toBeNull();
    expect(h.getTicket()).toBe('spk_test_ticket');
    expect(h.calls.authFailures).toEqual([]);
    expect(h.controller.localFallback()).toBe('on');
    if (expectedState === 'unavailable') {
      expect(resolveModelTarget(
        { activeProviderId: 'deepseek', defaultModel: 'deepseek-flash' },
        'chat',
        h.controller.activeModelTarget(),
        h.controller.blocksLocalFallback(),
      )).toBeNull();
    }
  });

  it('token_source=session keeps local key/settings and uses session ticket; transient 5xx keeps last platform target instead of silently using local', async () => {
    const secrets = new MemorySecrets();
    await secrets.set('apiKey.ollama', 'sk-local');
    let fail = false;
    const h = makeHarness({
      secrets,
      llmData: { token_source: 'session', key: undefined },
      llm: () => fail
        ? json({ code: 500 }, 500)
        : json({ code: 0, data: { ...LLM_DATA, token_source: 'session', key: undefined } }),
    });
    const view = await activate(h);
    expect(view.state).toBe('A');
    expect(view.tokenSource).toBe('session');
    expect(await secrets.get('apiKey.ollama')).toBe('sk-local');
    expect(await secrets.get(PLATFORM_LLM_KEY)).toBeNull();
    expect(await h.controller.gatewayCredential()).toEqual({
      baseUrl: LLM_DATA.base_url, tokenSource: 'session', bearer: 'spk_test_ticket',
    });
    fail = true;
    const after = await h.controller.refreshFromPlatform('manual');
    expect(after.state).toBe('unavailable');
    expect(h.controller.blocksLocalFallback()).toBe(false);
    // 保留最后一次有效平台目标：请求仍走 gateway 并由 gateway 如实报错，不静默 set_model 本地
    expect(h.controller.activeModelTarget()).toEqual({ provider: 'sparkii-gateway', modelId: LLM_DATA.model });
    expect(await h.controller.proxyProvider()).not.toBeNull();
    expect(await h.controller.gatewayCredential()).toBeNull();
    expect(h.getTicket()).toBe('spk_test_ticket');
    expect(await secrets.get('apiKey.ollama')).toBe('sk-local');
  });

  it('A refresh 500 keeps platform target + global-unavailable state; manual local still works without cancelling recovery', async () => {
    let fail = false;
    const h = makeHarness({ llm: () => fail ? json({ code: 500, message: 'down' }, 500) : json({ code: 0, data: LLM_DATA }) });
    await activate(h);
    fail = true;
    const next = await h.controller.refreshFromPlatform('manual');
    expect(next.state).toBe('unavailable');
    expect(next.error).toEqual({ code: 'config_unavailable', message: '配置暂不可用，重试' });
    expect(h.controller.activeModelTarget()).toEqual({ provider: 'sparkii-gateway', modelId: LLM_DATA.model });
    expect(await h.controller.proxyProvider()).not.toBeNull();
    expect(h.scheduler.delays()).toContain(5 * 60_000);
    expect((await h.controller.useLocalModel()).ok).toBe(true);
    expect(h.controller.view().localMode).toBe(true);
    expect(h.controller.activeModelTarget()).toBeNull();
    expect(h.controller.blocksLocalFallback()).toBe(false);
    expect(resolveModelTarget(
      { activeProviderId: 'deepseek', defaultModel: 'deepseek-flash' },
      'chat',
      h.controller.activeModelTarget(),
      h.controller.blocksLocalFallback(),
    )).toEqual({ provider: 'deepseek', modelId: 'deepseek-flash' });
    expect(h.scheduler.delays()).toContain(5 * 60_000);
  });

  it('logs config_loaded and refresh_failed with sanitized fields and never key/proxyToken', async () => {
    const logs: Array<{ level: string; msg: string; ctx?: Record<string, unknown> }> = [];
    let fail = false;
    const h = makeHarness({
      log: (level, msg, ctx) => logs.push({ level, msg, ...(ctx ? { ctx } : {}) }),
      llm: () => fail
        ? json({ code: 500, message: 'down' }, 500, { 'x-request-id': 'req-fail-1' })
        : json({ code: 0, data: LLM_DATA }, 200, { 'x-request-id': 'req-ok-1' }),
    });
    await activate(h);
    const loaded = logs.find((entry) => entry.msg === 'platform_llm_config_loaded');
    expect(loaded?.ctx).toMatchObject({
      model: LLM_DATA.model,
      capabilities: ['chat', 'toolCall'],
      capabilitiesDeclared: true,
      http: false,
      baseUrlOrigin: 'https://rag.corp.com',
      mode: 'gateway',
      wire: 'openai-completions',
    });
    fail = true;
    await h.controller.refreshFromPlatform('manual');
    const failed = logs.find((entry) => entry.msg === 'platform_llm_refresh_failed');
    expect(failed?.ctx).toMatchObject({ status: 500, requestId: 'req-fail-1' });
    expect(typeof failed?.ctx?.code).toBe('string');
    const serialized = JSON.stringify(logs);
    expect(serialized).not.toContain('sk-spk');
    expect(serialized).not.toContain(LLM_DATA.key);
    expect(serialized).not.toContain(h.controller.proxyToken());
  });
});

describe('loopback proxy session-invalid response timing', () => {
  it('writes 401 JSON back before clearing credentials and keeps listener alive', async () => {
    const h = makeHarness({
      llmData: { token_source: 'session', key: undefined },
      gateway: () => json({ error: { message: 'revoked', type: 'authentication_error', code: 'session_revoked' } }, 401),
    });
    await activate(h);
    const provider = await h.controller.proxyProvider();
    expect(provider).not.toBeNull();
    const res = await fetch(`${provider!.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${provider!.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = await res.json() as { error?: { code?: string } };
    expect(body.error?.code).toBe('session_revoked');
    expect(h.controller.view().state).toBe('C');
    // 旧 listener 已停止接新连接或旧 token 立即失效（不再返回 200/继续使用旧凭据）
    const secondOutcome = await fetch(`${provider!.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${provider!.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    }).then((res) => ({ status: res.status }), () => ({ status: null }));
    expect(secondOutcome.status === null || secondOutcome.status >= 400).toBe(true);
    await h.controller.close();
  });
});

describe('R2 BLOCK-8 and non-blocking fixes', () => {
  it('BLOCK-8: D recovery via /client/llm 113 enters B with 5-min timer re-armed; next refresh returns A', async () => {
    let alive = false;
    let response113 = false;
    const h = makeHarness({
      ping: () => alive ? new Response(null, { status: 200 }) : new Response(null, { status: 500 }),
      llm: () => response113 ? json({ code: 113, message: 'not configured' }) : json({ code: 0, data: LLM_DATA }),
    });
    await activate(h);
    await h.controller.probeNow();
    await h.scheduler.fireByDelay(2_000);
    expect(h.controller.view().state).toBe('D');
    expect(h.scheduler.delays()).not.toContain(5 * 60_000);
    alive = true;
    response113 = true;
    expect(await h.controller.probeNow()).toBe(true);
    expect(await h.controller.probeNow()).toBe(true);
    expect(h.controller.view().state).toBe('B');
    // D 恢复进入 B 后必须重新挂上 5 分钟刷新
    expect(h.scheduler.delays()).toContain(5 * 60_000);
    // 下一次定时刷新把 B 拉回 A
    response113 = false;
    const beforeBootstrap = h.calls.bootstrap;
    await h.scheduler.fireByDelay(5 * 60_000);
    for (let i = 0; i < 100 && h.controller.view().state !== 'A'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(h.controller.view().state).toBe('A');
    expect(h.calls.bootstrap).toBeGreaterThan(beforeBootstrap);
  });

  it('BLOCK-8: D recovery to unavailable (108) also re-arms 5-min refresh timer', async () => {
    let alive = false;
    let revoked = false;
    const h = makeHarness({
      ping: () => alive ? new Response(null, { status: 200 }) : new Response(null, { status: 500 }),
      llm: () => revoked ? json({ code: 108, message: 'desktop_key_revoked' }, 403) : json({ code: 0, data: LLM_DATA }),
    });
    await activate(h);
    await h.controller.probeNow();
    await h.scheduler.fireByDelay(2_000);
    expect(h.controller.view().state).toBe('D');
    alive = true;
    revoked = true;
    expect(await h.controller.probeNow()).toBe(true);
    expect(await h.controller.probeNow()).toBe(true);
    expect(h.controller.view().state).toBe('unavailable');
    expect(h.scheduler.delays()).toContain(5 * 60_000);
  });

  it('nonblock-1: logout→relogin rotates loopback proxy URL and token', async () => {
    const h = makeHarness();
    await activate(h);
    const first = await h.controller.proxyProvider();
    expect(first).not.toBeNull();
    h.platform.logout();
    for (let i = 0; i < 100 && h.controller.view().state !== 'C'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(h.controller.view().state).toBe('C');
    h.platform.setTicket('spk_relogin_ticket');
    h.platform.setOwner('https://rag.corp.com|u-1');
    h.platform.setStatus({ state: 'live', managed: true, baseUrl: 'https://rag.corp.com' });
    await h.controller.refreshFromPlatform('manual');
    expect(h.controller.view().state).toBe('A');
    const second = await h.controller.proxyProvider();
    expect(second).not.toBeNull();
    expect(second!.baseUrl).not.toBe(first!.baseUrl);
    expect(second!.token).not.toBe(first!.token);
    // 旧 token 不能拿来打新 listener（立即失效）
    const staleAuth = await fetch(`${second!.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${first!.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(staleAuth.status).toBe(401);
    await h.controller.close();
  });

  it('nonblock-2: D + local_fallback=off returns frozen local-fallback message, not proxy 503 target', async () => {
    const h = makeHarness({ platformStatus: { localFallback: 'off' }, ping: () => new Response(null, { status: 500 }) });
    await activate(h);
    await h.controller.probeNow();
    await h.scheduler.fireByDelay(2_000);
    expect(h.controller.view().state).toBe('D');
    expect(h.controller.blocksLocalFallback()).toBe(true);
    expect(h.controller.activeModelTarget()).toBeNull();
  });

  it('nonblock-3: A state rejects useLocalModel IPC call with explanation', async () => {
    const h = makeHarness();
    await activate(h);
    const result = await h.controller.useLocalModel();
    expect(result.ok).toBe(false);
    expect(result.error).toContain('平台模型正常时不能切换到本地模型');
    expect(h.controller.view().state).toBe('A');
    expect(h.controller.view().localMode).toBe(false);
  });

  it('nonblock-4: syncInitialState directly clears stale keyring on loggedOut/C startup', async () => {
    const secrets = new MemorySecrets();
    await secrets.set(PLATFORM_LLM_KEY, 'sk-spk-stale-startup');
    await secrets.set(PLATFORM_LLM_KEY_OWNER, 'https://rag.corp.com|u-old');
    await secrets.set('apiKey.deepseek', 'sk-local');
    const h = makeHarness({
      secrets,
      platformStatus: { state: 'loggedOut', managed: false },
      initialTicket: null,
    });
    expect(h.controller.view().state).toBe('C');
    expect(await secrets.get(PLATFORM_LLM_KEY)).toBe('sk-spk-stale-startup');
    await h.controller.syncInitialState();
    expect(await secrets.get(PLATFORM_LLM_KEY)).toBeNull();
    expect(await secrets.get(PLATFORM_LLM_KEY_OWNER)).toBeNull();
    expect(await secrets.get('apiKey.deepseek')).toBe('sk-local');
  });
});

describe('R3 manual local mode in unavailable', () => {
  it('useLocalModel in unavailable enters manual local mode while keeping 5-min refresh auto recovery', async () => {
    const h = makeHarness({ llm: () => json({ code: 500, message: 'down' }, 500) });
    await activate(h);
    expect(h.controller.view().state).toBe('unavailable');
    expect(h.scheduler.delays()).toContain(5 * 60_000);
    const result = await h.controller.useLocalModel();
    expect(result.ok).toBe(true);
    expect(h.controller.view().localMode).toBe(true);
    expect(h.controller.view().state).toBe('unavailable');
    expect(h.controller.activeModelTarget()).toBeNull();
    expect(h.scheduler.delays()).toContain(5 * 60_000);
  });
});
