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
import { PLATFORM_LLM_KEY, PLATFORM_PROVIDER_ID } from '../electron/main/platform-llm.js';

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
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      seenUrls.push(url.pathname);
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
    const logger = { log: vi.fn(async (entry: unknown) => { logs.push(JSON.stringify(entry)); }), export: async () => '' } as any;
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
    expect(logs.join('\n')).not.toContain(platformKey);

    // models.json: 保留本地 provider，平台 provider 指向本地 loopback proxy，且不含平台 Key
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

    // Pi 子进程只拿 loopback token，不是平台 Key
    const proxyToken = await rt.keyFor(PLATFORM_PROVIDER_ID);
    expect(proxyToken).toBeTruthy();
    expect(proxyToken).not.toBe(platformKey);
    expect(await rt.keyFor('ollama')).toBe('sk-local-ollama');
    expect(rt.platformLlm?.activeModelTarget()).toEqual({ provider: PLATFORM_PROVIDER_ID, modelId: 'qwen3:4b' });
    // Pi 请求里出现的是 /client/llm，而不是自拼 gateway_base_url 下的路由
    expect(seenUrls).toContain('/api/v1/client/llm');

    // 登出：清平台 Key，本地 key/provider 仍在
    await rt.platform.logout();
    await waitUntil(async () => (await keyring.get(PLATFORM_LLM_KEY)) === null);
    expect(rt.platformLlm?.view().state).toBe('C');
    expect(await keyring.get('apiKey.ollama')).toBe('sk-local-ollama');
    expect(await keyring.get(PLATFORM_LLM_KEY)).toBeNull();
  }, 20_000);
});
