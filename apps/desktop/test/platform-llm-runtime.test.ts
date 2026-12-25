import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(`enc:${value}`),
    decryptString: (buffer: Buffer) => buffer.toString().replace(/^enc:/, ''),
  },
}));

import { assemble, type Runtime } from '../electron/main/runtime.js';
import { Keyring } from '../electron/main/keyring.js';
import { PLATFORM_LLM_KEY, PLATFORM_LLM_KEY_OWNER, PLATFORM_PROVIDER_ID } from '../electron/main/platform-llm.js';
import { UNKNOWN_CONTEXT_WINDOW, writePiModelsConfig } from '../electron/main/pi-model-config.js';
import { PLATFORM_SESSION_KEY } from '../electron/main/platform-session.js';

const repoRoot = join(__dirname, '..', '..', '..');
const generalDir = join(repoRoot, 'apps', 'desktop', 'agents', 'general');

const dirs: string[] = [];
const runtimes: Runtime[] = [];
const originalFetch = globalThis.fetch;

afterEach(async () => {
  globalThis.fetch = originalFetch;
  for (const rt of runtimes.splice(0)) {
    rt.platformLlm?.close();
    rt.audit.close();
    rt.chatSessions.close();
    rt.errors.close();
  }
  for (const dir of dirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* sqlite handle delay */ }
  }
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json' },
});

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!(await predicate())) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('platform llm runtime wiring', () => {
  it('login acquires sk-spk key into platform.llmKey without touching local apiKey/provider config', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'platform-llm-runtime-'));
    dirs.push(dataDir);
    const localProviders = [
      { id: 'ollama', name: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions' },
    ];
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({
      activeProviderId: 'ollama',
      providers: localProviders,
      defaultModel: 'qwen2.5',
    }));
    const keyring = new Keyring(join(dataDir, 'keyring'), {
      isEncryptionAvailable: () => true,
      encryptString: (value: string) => Buffer.from(`enc:${value}`),
      decryptString: (buffer: Buffer) => buffer.toString().replace(/^enc:/, ''),
    });
    await keyring.set('apiKey.ollama', 'sk-local-ollama');

    const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const platformKey = 'sk-spk-runtimekey0123456789abcdefghijklmnopqrstuvwxyz';
    const seenUrls: string[] = [];
    let pingAlive = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.hostname === '127.0.0.1') return originalFetch(input, init);
      seenUrls.push(url.pathname);
      if (url.pathname === '/api/v1/client/ping') {
        return new Response(null, { status: pingAlive ? 200 : 503 });
      }
      if (url.pathname === '/api/v1/llm/v1/chat/completions') {
        return json({ id: 'chatcmpl-1', object: 'chat.completion', model: 'qwen3:4b', choices: [{ message: { role: 'assistant', content: 'ok' } }] });
      }
      if (url.pathname === '/api/v1/client/login/public_key') return json({ pem });
      if (url.pathname === '/api/v1/client/login') {
        return json({ code: 0, data: { token: 'spk_runtime_ticket', session_id: 's-1', user: { id: 'user-A', email: 'a@example.com' } } });
      }
      if (url.pathname === '/api/v1/client/bootstrap') {
        return json({
          code: 0,
          data: {
            server: { base_url: 'https://platform.example' },
            user: { id: 'user-A', display_name: 'A', roles: ['sales'], email: 'a@example.com' },
            tenant: { knowledge_datasets: [], features: { tenderRadar: true } },
            session: { session_id: 's-1' },
            policy: { llm_mode: 'gateway', gateway_base_url: 'https://platform.example/api/v1/llm/v1', local_fallback: 'on' },
          },
        });
      }
      if (url.pathname === '/api/v1/client/llm') {
        return json({
          code: 0,
          data: {
            mode: 'gateway',
            wire: 'openai-completions',
            base_url: 'http://1.94.55.61/api/v1/llm/v1',
            model: 'qwen3:4b',
            context_window: 0,
            capabilities: ['chat'],
            token_source: 'api_key',
            key: platformKey,
          },
        });
      }
      if (url.pathname === '/api/v1/client/logout') return json({ code: 0 });
      if (url.pathname === '/v1/me') return json({ userId: 'user-A', tenantId: 't1', roles: ['sales'] });
      return json({ code: 404 }, 404);
    }) as typeof fetch;

    const logs: string[] = [];
    const registerSecret = vi.fn();
    const logger = { log: vi.fn(async (entry: unknown) => { logs.push(JSON.stringify(entry)); }), export: async () => '', registerSecret } as any;
    const rt = await assemble({
      profiles: [{ id: 'general', dir: generalDir }],
      dataDir, allowUnsigned: true, version: '1.0.0',
      logger,
    });
    runtimes.push(rt);
    await rt.platform.init();
    const login = await rt.platform.login({ baseUrl: 'https://platform.example', email: 'a@example.com', password: 'pw' });
    expect(login).toEqual({ ok: true });
    await rt.platform.whenIdle();
    await waitUntil(async () => rt.platformLlm?.view().state === 'A' && (await keyring.get(PLATFORM_LLM_KEY)) === platformKey);

    const view = rt.platform.status().platformLlm!;
    expect(view.state).toBe('A');
    expect(view.model).toBe('qwen3:4b');
    expect(view.baseUrl).toBe('http://1.94.55.61/api/v1/llm/v1');
    expect(view.http).toBe(true);
    expect(view.capabilities).toEqual(['chat']);
    expect(view.contextWindow).toBe(0);

    // 否定式：平台 Key 只进 platform.llmKey，本地 apiKey.<provider> 与 providers 原样保留
    expect(await keyring.get(PLATFORM_LLM_KEY)).toBe(platformKey);
    expect(await keyring.get('apiKey.ollama')).toBe('sk-local-ollama');
    expect(await keyring.get(`apiKey.${PLATFORM_PROVIDER_ID}`)).toBeNull();
    const settingsRaw = await readFile(join(dataDir, 'settings.json'), 'utf8');
    expect(settingsRaw).not.toContain(platformKey);
    expect(JSON.parse(settingsRaw).providers).toEqual(localProviders);
    expect(JSON.parse(settingsRaw).defaultModel).toBe('qwen2.5');
    expect(JSON.stringify(rt.platform.status())).not.toContain(platformKey);
    expect(registerSecret).toHaveBeenCalledWith([platformKey]);
    expect(logs.join('\n')).not.toContain(platformKey);

    // models.json: 保留本地 provider，平台 provider 指向本地 loopback proxy，且不含平台 Key
    await rt.syncPiModelConfig?.();
    await waitUntil(async () => {
      try {
        const cfg = JSON.parse(await readFile(join(dataDir, 'pi-agent', 'models.json'), 'utf8'));
        return Boolean(cfg.providers?.[PLATFORM_PROVIDER_ID]?.baseUrl?.startsWith('http://127.0.0.1:'));
      } catch { return false; }
    });
    const modelsRaw = await readFile(join(dataDir, 'pi-agent', 'models.json'), 'utf8');
    expect(modelsRaw).not.toContain(platformKey);
    const models = JSON.parse(modelsRaw);
    expect(models.providers.ollama).toEqual({ baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions' });
    expect(models.providers[PLATFORM_PROVIDER_ID].baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/api\/v1\/llm\/v1$/);
    expect(models.providers[PLATFORM_PROVIDER_ID].models[0].id).toBe('qwen3:4b');
    // B5：context_window=0 不写 128000 人工上限；写足够大哨兵以避免 Pi 本地压缩/超限
    expect(models.providers[PLATFORM_PROVIDER_ID].models[0].contextWindow).toBe(UNKNOWN_CONTEXT_WINDOW);
    expect(models.providers[PLATFORM_PROVIDER_ID].models[0].contextWindow).not.toBe(128_000);
    expect(models.providers[PLATFORM_PROVIDER_ID].models[0].maxTokens).toBe(16_384);

    // Pi 子进程只拿 loopback token，不是平台 Key
    const proxyToken = await rt.keyFor(PLATFORM_PROVIDER_ID);
    expect(proxyToken).toBeTruthy();
    expect(proxyToken).not.toBe(platformKey);
    expect(await rt.keyFor('ollama')).toBe('sk-local-ollama');
    expect(rt.platformLlm?.activeModelTarget()).toEqual({ provider: PLATFORM_PROVIDER_ID, modelId: 'qwen3:4b' });
    // Pi 请求里出现的是 /client/llm，而不是自拼 gateway_base_url 下的路由
    expect(seenUrls).toContain('/api/v1/client/llm');

    // B3：D 态 models.json 仍保留平台 provider；请求经 loopback proxy 得 503 platform_unavailable
    await rt.platformLlm!.probeNow();
    await rt.platformLlm!.probeNow();
    expect(rt.platformLlm!.view().state).toBe('D');
    await rt.syncPiModelConfig?.();
    await waitUntil(async () => {
      const cfg = JSON.parse(await readFile(join(dataDir, 'pi-agent', 'models.json'), 'utf8'));
      return Boolean(cfg.providers?.[PLATFORM_PROVIDER_ID]?.baseUrl?.startsWith('http://127.0.0.1:'));
    });
    const dModels = JSON.parse(await readFile(join(dataDir, 'pi-agent', 'models.json'), 'utf8'));
    const proxyBase = dModels.providers[PLATFORM_PROVIDER_ID].baseUrl as string;
    const token = await rt.keyFor(PLATFORM_PROVIDER_ID);
    const dRes = await fetch(`${proxyBase}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(dRes.status).toBe(503);
    expect(await dRes.text()).toContain('platform_unavailable');

    // 用户手动切本地 -> 平台 provider 才从 models.json 移除
    expect((await rt.platformLlm!.useLocalModel()).ok).toBe(true);
    await rt.syncPiModelConfig?.();
    await waitUntil(async () => {
      const cfg = JSON.parse(await readFile(join(dataDir, 'pi-agent', 'models.json'), 'utf8'));
      return !cfg.providers?.[PLATFORM_PROVIDER_ID];
    });

    // 恢复探活连续 2 次成功 -> 重拉配置回 A，平台 provider 恢复且 proxy 可用
    pingAlive = true;
    await rt.platformLlm!.probeNow();
    await rt.platformLlm!.probeNow();
    expect(rt.platformLlm!.view().state).toBe('A');
    expect(rt.platformLlm!.view().localMode).toBe(false);
    expect(rt.platformLlm!.view().recoverySeq).toBe(1);
    await rt.syncPiModelConfig?.();
    await waitUntil(async () => {
      const cfg = JSON.parse(await readFile(join(dataDir, 'pi-agent', 'models.json'), 'utf8'));
      return Boolean(cfg.providers?.[PLATFORM_PROVIDER_ID]?.baseUrl?.startsWith('http://127.0.0.1:'));
    });
    const aModels = JSON.parse(await readFile(join(dataDir, 'pi-agent', 'models.json'), 'utf8'));
    const aRes = await fetch(`${aModels.providers[PLATFORM_PROVIDER_ID].baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await rt.keyFor(PLATFORM_PROVIDER_ID)}`, 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(aRes.status).toBe(200);

    // 登出：清平台 Key，本地 key/provider 仍在
    await rt.platform.logout();
    await waitUntil(async () => (await keyring.get(PLATFORM_LLM_KEY)) === null);
    expect(rt.platformLlm?.view().state).toBe('C');
    expect(await keyring.get('apiKey.ollama')).toBe('sk-local-ollama');
    expect(await keyring.get(PLATFORM_LLM_KEY)).toBeNull();
  }, 20_000);
});

describe('platform llm runtime account generation and unconfirmed logout', () => {
  it('real PlatformSession A→B switch replaces platform.llmKey and owner; local key unchanged', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'platform-llm-switch-'));
    dirs.push(dataDir);
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({
      activeProviderId: 'ollama',
      providers: [{ id: 'ollama', name: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions' }],
      defaultModel: 'local-model',
    }));
    const keyring = new Keyring(join(dataDir, 'keyring'), {
      isEncryptionAvailable: () => true,
      encryptString: (value: string) => Buffer.from(`enc:${value}`),
      decryptString: (buffer: Buffer) => buffer.toString().replace(/^enc:/, ''),
    });
    await keyring.set('apiKey.ollama', 'sk-local-ollama');
    const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const keyA = 'sk-spk-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const keyB = 'sk-spk-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const authOf = (init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      return String(headers.authorization ?? headers.Authorization ?? '');
    };
    const userFor = (auth: string) => auth.includes('spk_A')
      ? { id: 'user-A', email: 'a@example.com', name: 'A' }
      : { id: 'user-B', email: 'b@example.com', name: 'B' };
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.hostname === '127.0.0.1') return originalFetch(input, init);
      const auth = authOf(init);
      if (url.pathname === '/api/v1/client/login/public_key') return json({ pem });
      if (url.pathname === '/api/v1/client/login') {
        const email = JSON.parse(String(init?.body ?? '{}')).email as string;
        const isB = email === 'b@example.com';
        return json({
          code: 0,
          data: {
            token: isB ? 'spk_B' : 'spk_A',
            session_id: isB ? 's-b' : 's-a',
            user: { id: isB ? 'user-B' : 'user-A', email },
          },
        });
      }
      if (url.pathname === '/api/v1/client/bootstrap') {
        const which = auth.includes('spk_B') ? userFor('spk_B') : userFor('spk_A');
        return json({
          code: 0,
          data: {
            server: { base_url: 'https://platform.example' },
            user: { id: which.id, display_name: which.name, roles: ['sales'], email: which.email },
            tenant: { knowledge_datasets: [], features: { tenderRadar: true } },
            session: { session_id: auth.includes('spk_B') ? 's-b' : 's-a' },
            policy: { llm_mode: 'gateway', gateway_base_url: 'https://platform.example/api/v1/llm/v1', local_fallback: 'on' },
          },
        });
      }
      if (url.pathname === '/api/v1/client/llm') {
        const isB = auth.includes('spk_B');
        return json({
          code: 0,
          data: {
            mode: 'gateway', wire: 'openai-completions',
            base_url: 'https://platform.example/api/v1/llm/v1',
            model: isB ? 'model-b' : 'model-a',
            context_window: 0, capabilities: ['chat'],
            token_source: 'api_key', key: isB ? keyB : keyA,
          },
        });
      }
      if (url.pathname === '/api/v1/client/logout') return json({ code: 0 });
      if (url.pathname === '/v1/me') return json({ userId: auth.includes('spk_B') ? 'user-B' : 'user-A', tenantId: 't1', roles: ['sales'] });
      return json({ code: 404 }, 404);
    }) as typeof fetch;

    const rt = await assemble({ profiles: [{ id: 'general', dir: generalDir }], dataDir, allowUnsigned: true, version: '1.0.0' });
    runtimes.push(rt);
    await rt.platform.init();
    expect(await rt.platform.login({ baseUrl: 'https://platform.example', email: 'a@example.com', password: 'pw' })).toEqual({ ok: true });
    await waitUntil(async () => rt.platformLlm?.view().state === 'A' && (await keyring.get(PLATFORM_LLM_KEY)) === keyA);
    expect(await keyring.get(PLATFORM_LLM_KEY_OWNER)).toBe('https://platform.example|user-A');
    expect(await keyring.get('apiKey.ollama')).toBe('sk-local-ollama');

    expect(await rt.platform.login({ baseUrl: 'https://platform.example', email: 'b@example.com', password: 'pw' })).toEqual({ ok: true });
    await waitUntil(async () => rt.platformLlm?.view().state === 'A' && (await keyring.get(PLATFORM_LLM_KEY)) === keyB);
    expect(await keyring.get(PLATFORM_LLM_KEY_OWNER)).toBe('https://platform.example|user-B');
    expect(rt.platformLlm?.view().model).toBe('model-b');
    expect(await keyring.get(PLATFORM_LLM_KEY)).not.toBe(keyA);
    expect(await keyring.get('apiKey.ollama')).toBe('sk-local-ollama');
    const settingsRaw = await readFile(join(dataDir, 'settings.json'), 'utf8');
    expect(settingsRaw).not.toContain(keyA);
    expect(settingsRaw).not.toContain(keyB);
    expect(JSON.parse(settingsRaw).defaultModel).toBe('local-model');
  }, 20_000);

  it('unconfirmed stored-ticket logout clears stale platform.llmKey/owner but keeps local key', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'platform-llm-unconfirmed-'));
    dirs.push(dataDir);
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({
      platform: { baseUrl: 'https://platform.example', email: 'a@example.com' },
      activeProviderId: 'ollama',
      providers: [{ id: 'ollama', name: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions' }],
    }));
    const keyring = new Keyring(join(dataDir, 'keyring'), {
      isEncryptionAvailable: () => true,
      encryptString: (value: string) => Buffer.from(`enc:${value}`),
      decryptString: (buffer: Buffer) => buffer.toString().replace(/^enc:/, ''),
    });
    await keyring.set('apiKey.ollama', 'sk-local-ollama');
    await keyring.set(PLATFORM_SESSION_KEY, JSON.stringify({
      version: 1, token: 'spk_unconfirmed', sessionId: 's-u',
      baseUrl: 'https://platform.example', email: 'a@example.com',
    }));
    await keyring.set(PLATFORM_LLM_KEY, 'sk-spk-stale-old');
    await keyring.set(PLATFORM_LLM_KEY_OWNER, 'https://platform.example|spk_old');
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/v1/client/bootstrap') return json({ code: 500, message: 'down' }, 500);
      if (url.pathname === '/api/v1/client/logout') return json({ code: 0 });
      return json({ code: 404 }, 404);
    }) as typeof fetch;

    const rt = await assemble({ profiles: [{ id: 'general', dir: generalDir }], dataDir, allowUnsigned: true, version: '1.0.0' });
    runtimes.push(rt);
    await rt.platform.init();
    await rt.platformLlm?.syncInitialState();
    rt.platform.start();
    await rt.platform.whenIdle();
    expect(rt.platform.status().state).toBe('degraded');
    expect(rt.platform.platformUserId()).toBeUndefined();
    expect(await keyring.get(PLATFORM_LLM_KEY)).toBe('sk-spk-stale-old');
    await rt.platform.logout();
    await waitUntil(async () => (await keyring.get(PLATFORM_LLM_KEY)) === null);
    expect(await keyring.get(PLATFORM_LLM_KEY_OWNER)).toBeNull();
    expect(await keyring.get('apiKey.ollama')).toBe('sk-local-ollama');
    expect(rt.platformLlm?.view().state).toBe('C');
  }, 20_000);
});

describe('pi models.json unknown context window sentinel', () => {
  it('missing or 0 contextWindow never writes the artificial 128k limit', async () => {
    for (const contextWindow of [0, undefined] as const) {
      const dir = mkdtempSync(join(tmpdir(), 'pi-models-unknown-'));
      dirs.push(dir);
      await writePiModelsConfig(dir, [{ id: 'ollama', name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions' }], {
        id: PLATFORM_PROVIDER_ID,
        baseUrl: 'http://127.0.0.1:9999/api/v1/llm/v1',
        model: 'm-1',
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        capabilities: ['chat'],
      });
      const cfg = JSON.parse(await readFile(join(dir, 'models.json'), 'utf8'));
      const model = cfg.providers[PLATFORM_PROVIDER_ID].models[0];
      expect(model.contextWindow).toBe(UNKNOWN_CONTEXT_WINDOW);
      expect(model.contextWindow).not.toBe(128_000);
      expect(model.maxTokens).toBe(16_384);
      // 本地自定义 provider 仍原样保留
      expect(cfg.providers.ollama).toEqual({ baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions' });
    }
  });
});
