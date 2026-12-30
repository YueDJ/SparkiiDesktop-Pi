import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { AuditStore } from '@sparkii/approval';
import {
  PlatformLlmController,
  PLATFORM_LLM_KEY,
  PLATFORM_LLM_KEY_OWNER,
  type PlatformLlmSessionLike,
  type PlatformLlmSecretStore,
} from '../electron/main/platform-llm.js';
import { Logger } from '../electron/main/logger.js';
import { ErrorStore } from '../electron/main/error-store.js';
import type { PlatformStatusView } from '../electron/preload/api-types.js';

const KEY = 'sk-spk-p0a-on-secret-0123456789abcdefghijk';
const KEY_2 = 'sk-spk-p0a-on-secret-rotated-0123456789abcdef';

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

class SpySecrets implements PlatformLlmSecretStore {
  data = new Map<string, string>();
  setCalls: Array<{ name: string; value: string }> = [];
  failOnce = new Set<string>();
  async get(name: string): Promise<string | null> { return this.data.get(name) ?? null; }
  async set(name: string, value: string): Promise<void> {
    this.setCalls.push({ name, value });
    if (this.failOnce.has(name)) {
      this.failOnce.delete(name);
      throw new Error(`injected DPAPI failure for ${name}`);
    }
    this.data.set(name, value);
  }
  async delete(name: string): Promise<boolean> { return this.data.delete(name); }
}

function makePlatform(owner = 'https://rag.corp.com|u-1') {
  const status: PlatformStatusView = {
    state: 'live',
    baseUrl: 'https://rag.corp.com',
    managed: true,
    source: 'platform',
    features: { tenderRadar: false },
    datasets: [],
    firstRun: false,
    remembered: true,
    gatewayBaseUrl: 'https://rag.corp.com/api/v1/llm/v1',
    localFallback: 'on',
  };
  let ticket: string | null = 'spk_test_ticket';
  let currentOwner = owner;
  const platform: PlatformLlmSessionLike & {
    setOwner(value: string): void;
    logout(): void;
  } = {
    platformSessionExists: () => Boolean(ticket),
    ticket: () => ticket,
    status: () => status,
    subscribe: () => () => undefined,
    bootstrap: async () => 'ok',
    handleAuthFailure: async () => undefined,
    platformUserId: () => currentOwner.split('|')[1],
    secretAccountKey: () => ticket ? currentOwner : undefined,
    setOwner(value: string) { currentOwner = value; },
    logout() { ticket = null; status.state = 'loggedOut'; },
  };
  return { platform, status };
}

function makeFetch(keyState: { key: string }) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/api/v1/client/llm')) {
      return json({
        code: 0,
        data: {
          mode: 'gateway',
          wire: 'openai-completions',
          base_url: 'https://rag.corp.com/api/v1/llm/v1',
          model: 'deepseek-flash',
          context_window: 131072,
          capabilities: ['chat'],
          token_source: 'api_key',
          key: keyState.key,
        },
      });
    }
    return json({ code: 404 });
  }) as unknown as typeof fetch;
}

function makeController(opts: {
  secrets?: SpySecrets;
  onSecret?: (secret: string) => unknown;
  hasPending?: () => boolean;
  recover?: () => Promise<unknown> | unknown;
  keyState?: { key: string };
  platformOwner?: string;
  logs?: Array<{ level: string; msg: string; ctx?: Record<string, unknown> }>;
} = {}) {
  const secrets = opts.secrets ?? new SpySecrets();
  const keyState = opts.keyState ?? { key: KEY };
  const { platform } = makePlatform(opts.platformOwner);
  const logs = opts.logs ?? [];
  const controller = new PlatformLlmController({
    platform,
    secrets,
    clientVersion: '1.0.0',
    fetchImpl: makeFetch(keyState),
    scheduler: { setTimeout: () => ({ cancel: () => undefined }) },
    ...(opts.onSecret ? { onSecret: opts.onSecret as never } : {}),
    ...(opts.hasPending ? { hasPendingPrivacyWork: opts.hasPending } : {}),
    ...(opts.recover ? { recoverPendingPrivacy: opts.recover as never } : {}),
    log: (level, msg, ctx) => { logs.push({ level, msg, ...(ctx ? { ctx } : {}) }); },
  });
  return { controller, secrets, keyState, logs, platform };
}

describe('P0-2 platform same-key idempotency and DPAPI retry', () => {
  it('registers secret once, writes DPAPI KEY+OWNER only once, and keeps old log prefix/inode unchanged', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'on-secret-idempotency-'));
    const logger = new Logger(dir, false);
    const audit = new AuditStore(join(dir, 'audit.db'));
    const errors = new ErrorStore(join(dir, 'errors.db'));
    await logger.log({ level: 'info', msg: 'before', ctx: { detail: 'x' } });
    await audit.append({ actor: 'u', action: 'old', payloadSummary: 'payload' });
    errors.append({ id: 'e1', message: 'error', source: 'x', createdAt: Date.now() });
    const calls = { logger: 0, audit: 0, errors: 0 };
    const recoverCalls = { count: 0 };
    const secrets = new SpySecrets();
    const logs: Array<{ level: string; msg: string; ctx?: Record<string, unknown> }> = [];
    const privacyPending = (): boolean => Boolean(logger.hasPendingScrub() || audit.hasPendingBackfill() || errors.hasPendingScrub());
    const controller = new PlatformLlmController({
      platform: makePlatform().platform,
      secrets,
      clientVersion: '1.0.0',
      fetchImpl: makeFetch({ key: KEY }),
      scheduler: { setTimeout: () => ({ cancel: () => undefined }) },
      onSecret: (secret: string) => {
        calls.logger += 1;
        calls.audit += 1;
        calls.errors += 1;
        const l = logger.registerSecretWithJournal([secret]);
        const a = audit.registerAndBackfill([secret]);
        const e = errors.registerAndBackfill([secret]);
        return {
          ok: l.ok && a.ok && e.ok,
          pending: [...(l.pending ?? []), ...(a.pending ?? []), ...(e.pending ?? [])],
          failed: [...(l.failed ?? []), ...(e.failed ?? [])],
        };
      },
      hasPendingPrivacyWork: privacyPending,
      recoverPendingPrivacy: async () => {
        recoverCalls.count += 1;
        await logger.flushPendingScrub();
        await audit.flushPendingBackfill();
        if (errors.hasPendingScrub()) errors.recoverPendingScrub();
        return { ok: true, pending: privacyPending() ? ['logger', 'audit'] : [], failed: [] };
      },
      log: (level, msg, ctx) => {
        logs.push({ level, msg, ...(ctx ? { ctx } : {}) });
        void logger.log({ level, msg, ctx });
      },
    });
    await controller.refreshFromPlatform('manual');
    expect(calls).toEqual({ logger: 1, audit: 1, errors: 1 });
    expect(secrets.setCalls.length).toBe(2);
    expect(secrets.setCalls.map((call) => call.name).sort()).toEqual([PLATFORM_LLM_KEY, PLATFORM_LLM_KEY_OWNER].sort());
    expect(privacyPending()).toBe(true);
    const logPath = join(dir, 'sparkii.log.jsonl');
    const prefix = readFileSync(logPath);
    const inode = statSync(logPath).ino;
    const setCallsAfterFirst = secrets.setCalls.length;
    // pending 期间刷新：触发恢复重试，不重复 onSecret / DPAPI / 不重写日志前缀与 inode
    await controller.refreshFromPlatform('manual');
    expect(calls).toEqual({ logger: 1, audit: 1, errors: 1 });
    expect(recoverCalls.count).toBeGreaterThanOrEqual(1);
    expect(secrets.setCalls.length).toBe(setCallsAfterFirst);
    expect(readFileSync(logPath).subarray(0, prefix.length).equals(prefix)).toBe(true);
    expect(statSync(logPath).ino).toBe(inode);
    for (let i = 0; i < 50 && privacyPending(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    await logger.flushPendingScrub();
    await audit.flushPendingBackfill();
    if (errors.hasPendingScrub()) errors.recoverPendingScrub();
    expect(privacyPending()).toBe(false);
    const callsAfterRecovery = { ...calls };
    const setCallsAfterRecovery = secrets.setCalls.length;
    for (let i = 0; i < 2; i += 1) await controller.refreshFromPlatform('manual');
    expect(calls).toEqual(callsAfterRecovery);
    expect(secrets.setCalls.length).toBe(setCallsAfterRecovery);
    expect(readFileSync(logPath).subarray(0, prefix.length).equals(prefix)).toBe(true);
    expect(statSync(logPath).ino).toBe(inode);
    expect(logs.some((entry) => entry.msg === 'platform_llm_secret_register_failed')).toBe(false);
    const raw = readFileSync(logPath, 'utf8');
    expect(raw).not.toContain(KEY);
    expect(logger.hasPendingScrub()).toBe(false);
    expect(audit.hasPendingBackfill()).toBe(false);
    expect(errors.hasPendingScrub()).toBe(false);
    controller.close();
    audit.close();
    errors.close();
  });

  it('retries DPAPI writes after first KEY or OWNER failure, then writes 0 on later refreshes', async () => {
    const secrets = new SpySecrets();
    secrets.failOnce.add(PLATFORM_LLM_KEY_OWNER);
    const onSecret = vi.fn(() => ({ ok: true, pending: [], failed: [] }));
    const { controller, logs } = makeController({ secrets, onSecret });
    await controller.refreshFromPlatform('manual');
    expect(secrets.setCalls.length).toBe(2);
    expect(logs.some((entry) => entry.msg === 'platform_llm_key_persist_failed')).toBe(true);
    await controller.refreshFromPlatform('manual');
    expect(secrets.setCalls.length).toBe(4);
    expect(secrets.data.get(PLATFORM_LLM_KEY)).toBe(KEY);
    expect(secrets.data.get(PLATFORM_LLM_KEY_OWNER)).toBe('https://rag.corp.com|u-1');
    await controller.refreshFromPlatform('manual');
    expect(secrets.setCalls.length).toBe(4);
    expect(onSecret).toHaveBeenCalledTimes(1);
    controller.close();
  });

  it('pending result does not warn and retries through recoverPendingPrivacy without re-registering', async () => {
    let pending = true;
    let recoverCalls = 0;
    const onSecret = vi.fn(() => ({ ok: true, pending: ['logger', 'audit'], failed: [] }));
    const logs: Array<{ level: string; msg: string; ctx?: Record<string, unknown> }> = [];
    const { controller } = makeController({
      onSecret,
      logs,
      hasPending: () => pending,
      recover: async () => {
        recoverCalls += 1;
        if (recoverCalls >= 1) pending = false;
        return { ok: true, pending: pending ? ['logger'] : [], failed: [] };
      },
    });
    await controller.refreshFromPlatform('manual');
    expect(onSecret).toHaveBeenCalledTimes(1);
    expect(logs.some((entry) => entry.msg === 'platform_llm_secret_register_failed')).toBe(false);
    await controller.refreshFromPlatform('manual');
    expect(recoverCalls).toBe(1);
    expect(onSecret).toHaveBeenCalledTimes(1);
    await controller.refreshFromPlatform('manual');
    expect(recoverCalls).toBe(1);
    expect(onSecret).toHaveBeenCalledTimes(1);
    expect(logs.some((entry) => entry.msg === 'platform_llm_secret_register_failed')).toBe(false);
    controller.close();
  });

  it('failed store result warns, keeps registered state unset for retry, and succeeds on next refresh', async () => {
    let attempt = 0;
    const onSecret = vi.fn(() => {
      attempt += 1;
      return attempt === 1
        ? { ok: false, pending: [], failed: ['logger'] }
        : { ok: true, pending: [], failed: [] };
    });
    const logs: Array<{ level: string; msg: string; ctx?: Record<string, unknown> }> = [];
    const secrets = new SpySecrets();
    const { controller } = makeController({ secrets, onSecret, logs });
    await controller.refreshFromPlatform('manual');
    expect(onSecret).toHaveBeenCalledTimes(1);
    expect(logs.filter((entry) => entry.msg === 'platform_llm_secret_register_failed')).toHaveLength(1);
    expect(secrets.setCalls.length).toBe(2);
    await controller.refreshFromPlatform('manual');
    expect(onSecret).toHaveBeenCalledTimes(2);
    expect(logs.filter((entry) => entry.msg === 'platform_llm_secret_register_failed')).toHaveLength(1);
    expect(secrets.setCalls.length).toBe(2);
    await controller.refreshFromPlatform('manual');
    expect(onSecret).toHaveBeenCalledTimes(2);
    controller.close();
  });

  it('rotating owner/key re-registers and rewrites; clearForLogout clears all four states', async () => {
    const secrets = new SpySecrets();
    const keyState = { key: KEY };
    const onSecret = vi.fn(() => ({ ok: true, pending: [], failed: [] }));
    const { controller, platform } = makeController({ secrets, onSecret, keyState });
    await controller.refreshFromPlatform('manual');
    expect(onSecret).toHaveBeenCalledTimes(1);
    expect(secrets.setCalls.length).toBe(2);
    keyState.key = KEY_2;
    await controller.refreshFromPlatform('manual');
    expect(onSecret).toHaveBeenCalledTimes(2);
    expect(secrets.setCalls.length).toBe(4);
    expect(secrets.data.get(PLATFORM_LLM_KEY)).toBe(KEY_2);
    await controller.clearForLogout();
    expect(secrets.data.has(PLATFORM_LLM_KEY)).toBe(false);
    expect(secrets.data.has(PLATFORM_LLM_KEY_OWNER)).toBe(false);
    // 清理四状态：同一平台恢复后重新登记与持久化
    platform.logout();
    await controller.refreshFromPlatform('manual');
    onSecret.mockClear();
    secrets.setCalls.length = 0;
    keyState.key = KEY;
    const fresh = makeController({ secrets, onSecret, keyState });
    await fresh.controller.refreshFromPlatform('manual');
    expect(onSecret).toHaveBeenCalledTimes(1);
    expect(secrets.setCalls.length).toBe(2);
    fresh.controller.close();
    controller.close();
  });
  it('retries both DPAPI writes when KEY fails or both fail, then writes 0', async () => {
    for (const failures of [[PLATFORM_LLM_KEY], [PLATFORM_LLM_KEY, PLATFORM_LLM_KEY_OWNER]]) {
      const secrets = new SpySecrets();
      failures.forEach((name) => secrets.failOnce.add(name));
      const onSecret = vi.fn(() => ({ ok: true, pending: [], failed: [] }));
      const { controller, logs } = makeController({ secrets, onSecret });
      await controller.refreshFromPlatform('manual');
      expect(secrets.setCalls.length).toBe(2);
      expect(logs.filter((entry) => entry.msg === 'platform_llm_key_persist_failed').length).toBeGreaterThanOrEqual(1);
      await controller.refreshFromPlatform('manual');
      expect(secrets.setCalls.length).toBe(4);
      expect(secrets.data.get(PLATFORM_LLM_KEY)).toBe(KEY);
      expect(secrets.data.get(PLATFORM_LLM_KEY_OWNER)).toBe('https://rag.corp.com|u-1');
      await controller.refreshFromPlatform('manual');
      expect(secrets.setCalls.length).toBe(4);
      expect(onSecret).toHaveBeenCalledTimes(1);
      controller.close();
    }
  });

  it('blocked pendingUnknown result alarms once and does not repeatedly retry register or recovery', async () => {
    let pending = true;
    const onSecret = vi.fn(() => ({ ok: false, pending: [], failed: ['logger'], blocked: true }));
    const recover = vi.fn(async () => ({ ok: false, pending: [], failed: ['privacy'], blocked: true }));
    const logs: Array<{ level: string; msg: string; ctx?: Record<string, unknown> }> = [];
    const secrets = new SpySecrets();
    const { controller } = makeController({ secrets, onSecret, logs, hasPending: () => pending, recover });
    await controller.refreshFromPlatform('manual');
    expect(onSecret).toHaveBeenCalledTimes(1);
    expect(logs.filter((entry) => entry.msg === 'platform_llm_secret_register_failed')).toHaveLength(1);
    expect(secrets.setCalls.length).toBe(2);
    await controller.refreshFromPlatform('manual');
    await controller.refreshFromPlatform('manual');
    expect(onSecret).toHaveBeenCalledTimes(1);
    expect(recover).not.toHaveBeenCalled();
    expect(secrets.setCalls.length).toBe(2);
    expect(logs.filter((entry) => entry.msg === 'platform_llm_secret_register_failed')).toHaveLength(1);
    pending = false;
    onSecret.mockReturnValue({ ok: true, pending: [], failed: [] });
    await controller.refreshFromPlatform('manual');
    expect(onSecret).toHaveBeenCalledTimes(2);
    expect(secrets.setCalls.length).toBe(2);
    controller.close();
  });

});
