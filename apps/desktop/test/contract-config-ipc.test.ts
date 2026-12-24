import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { removeTempTree } from './support/remove-temp-tree.js';
import { contractUserKey, writeConfigCache } from '../electron/main/contract-review/config-cache.js';
import { ContractConfigService } from '../electron/main/contract-review/config-service.js';
import {
  isPlatformAdminRoles,
  registerContractReviewIpc,
  resolvePlatformContractSettingsUrl,
  type ContractIpcPlatform,
} from '../electron/main/contract-review/contract-ipc.js';
import { adaptContractConfig } from '../shared/contract-review/config/platform-adapter.js';
import { CONTRACT_IPC_CHANNELS } from '../shared/contract-review/types-config.js';
import { readFileSync } from 'node:fs';

const mocks = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const openExternal = vi.fn(async (_url: string) => undefined);
  return { handlers, openExternal };
});

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
      mocks.handlers.set(channel, fn);
    },
  },
  shell: {
    openExternal: mocks.openExternal,
  },
}));

const FIXTURE_DIR = join(__dirname, 'fixtures', 'contract-review', 'config');
const ORIGIN = 'https://rag.corp.com';
const USER_KEY = contractUserKey(ORIGIN, { platformUserId: 'u-1', email: 'zhang@corp.com' });

function fixtureResponse(name: string): Response {
  const f = JSON.parse(readFileSync(join(FIXTURE_DIR, `${name}.json`), 'utf8'));
  const headers: Record<string, string> = { ...(f.response.headers ?? {}) };
  const body = f.response.body;
  if (body === null || body === undefined) return new Response(null, { status: f.response.status, headers });
  if (typeof body === 'string') return new Response(body, { status: f.response.status, headers });
  return new Response(JSON.stringify(body), { status: f.response.status, headers });
}

function fixtureData(name: string): any {
  return JSON.parse(readFileSync(join(FIXTURE_DIR, `${name}.json`), 'utf8')).response.body.data;
}

class FakePlatform implements ContractIpcPlatform {
  token: string | null = 'spk_fixture';
  roles: string[] = ['admin'];
  baseUrl: string | null = `${ORIGIN}/some/path`;
  authFailures: Array<'expired' | 'revoked'> = [];

  ticket(): string | null { return this.token; }
  contractAccount() { return { origin: ORIGIN, platformUserId: 'u-1', email: 'zhang@corp.com' }; }
  knowledgeConnection() { return this.token ? { baseUrl: ORIGIN, credential: this.token } : null; }
  handleAuthFailure(reason: 'expired' | 'revoked') { this.authFailures.push(reason); this.token = null; }
  noteAccessDisabled(): void {}
  contractRoles(): string[] { return [...this.roles]; }
  contractServerBaseUrl(): string | null { return this.baseUrl; }
}

let dir = '';
const services: ContractConfigService[] = [];
const cleanups: Array<() => void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const service of services.splice(0)) service.dispose();
  mocks.handlers.clear();
  mocks.openExternal.mockClear();
  await removeTempTree(dir);
  dir = '';
});

async function setupIpc(opts: {
  handler?: (url: string, init: RequestInit) => Response | Promise<Response>;
  cache?: boolean;
  platform?: FakePlatform;
  openExternal?: (url: string) => Promise<void> | void;
}) {
  dir = await mkdtemp(join(tmpdir(), 'contract-config-ipc-'));
  if (opts.cache) {
    const data = fixtureData('config-published-v3-ok');
    const config = adaptContractConfig(data);
    const f = JSON.parse(readFileSync(join(FIXTURE_DIR, 'config-published-v3-ok.json'), 'utf8'));
    await writeConfigCache(dir, {
      cacheVersion: 3,
      platformOrigin: ORIGIN,
      userKey: USER_KEY,
      etag: f.response.headers.etag,
      configVersion: 3,
      updatedAt: config.updatedAt,
      fetchedAt: '2026-12-24T09:00:00.000Z',
      lastCheckedAt: '2026-12-24T09:00:00.000Z',
      config,
    });
  }
  const requests: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    const rawHeaders = init?.headers;
    if (rawHeaders && !(rawHeaders instanceof Headers) && !Array.isArray(rawHeaders)) {
      for (const [key, value] of Object.entries(rawHeaders)) {
        if (value !== undefined) headers[key.toLowerCase()] = String(value);
      }
    }
    requests.push({ url: String(input), headers });
    return (opts.handler ?? (() => fixtureResponse('config-published-v3-ok')))(String(input), init ?? {});
  }) as typeof fetch;
  const platform = opts.platform ?? new FakePlatform();
  const service = new ContractConfigService({
    dataDir: dir,
    platform,
    clientVersion: '0.1.7',
    fetchImpl,
    now: () => 1766500000000,
  });
  services.push(service);
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const window = { webContents: { send: (channel: string, payload: unknown) => { sent.push({ channel, payload }); } } };
  registerContractReviewIpc({
    configService: service,
    platform,
    getWindow: () => window,
    ...(opts.openExternal ? { openExternal: opts.openExternal } : {}),
  });
  return { service, platform, requests, sent };
}

function handlerOf(channel: string): (...args: unknown[]) => unknown {
  const handler = mocks.handlers.get(channel);
  if (!handler) throw new Error(`handler not registered: ${channel}`);
  return handler;
}

describe('contract config IPC (frozen channel names, sanitized payload, open settings validation)', () => {
  it('registers only frozen config channels and forbidden aliases/admin proxies are absent', async () => {
    await setupIpc({});
    const channels = [...mocks.handlers.keys()].sort();
    expect(channels).toEqual([
      CONTRACT_IPC_CHANNELS.configRefresh,
      CONTRACT_IPC_CHANNELS.configState,
      CONTRACT_IPC_CHANNELS.configUpdateNow,
      CONTRACT_IPC_CHANNELS.openPlatformSettings,
      // W4 Append: preflight/review/decisions/cancel（不含 W5 contractExport，不含 contractResume）
      CONTRACT_IPC_CHANNELS.preflight,
      CONTRACT_IPC_CHANNELS.startReview,
      CONTRACT_IPC_CHANNELS.cancelReview,
      CONTRACT_IPC_CHANNELS.getReview,
      CONTRACT_IPC_CHANNELS.listReviews,
      CONTRACT_IPC_CHANNELS.saveDecision,
    ].sort());
    expect(mocks.handlers.has(CONTRACT_IPC_CHANNELS.export)).toBe(false);
    expect(mocks.handlers.has('sparkii:contractResume')).toBe(false);
    expect(mocks.handlers.has('sparkii:contractGetConfigState')).toBe(false);
    expect(mocks.handlers.has('sparkii:contractRefreshConfig')).toBe(false);
    for (const channel of mocks.handlers.keys()) {
      expect(channel).not.toMatch(/admin/i);
      expect(channel).not.toMatch(/\/api\/v1\//);
    }
    expect(CONTRACT_IPC_CHANNELS.configState).toBe('sparkii:contractConfigState');
    expect(CONTRACT_IPC_CHANNELS.configRefresh).toBe('sparkii:contractConfigRefresh');
    expect(CONTRACT_IPC_CHANNELS.configUpdateNow).toBe('sparkii:contractConfigUpdateNow');
    expect(CONTRACT_IPC_CHANNELS.configEvent).toBe('sparkii:event:contract-config');
    expect(CONTRACT_IPC_CHANNELS.openPlatformSettings).toBe('sparkii:openPlatformContractSettings');
  });

  it('contractConfigState returns sanitized view state and change event carries sanitized payload', async () => {
    const { service, sent, requests } = await setupIpc({
      handler: () => fixtureResponse('config-published-v3-ok'),
    });
    const state = await service.ensureFresh({ forceAcl: true, reason: 'manual' });
    expect(state.phase).toBe('ready');

    const ipcState = await handlerOf(CONTRACT_IPC_CHANNELS.configState)({} as unknown) as any;
    expect(ipcState.phase).toBe('ready');
    expect(ipcState.source).toBe('enterprise');
    expect(ipcState.active).toMatchObject({ configVersion: 3, etagMatched: false });
    expect(ipcState.configSummary.company.legalName).toBe('辰普森（上海）数字科技有限公司');
    const serialized = JSON.stringify(ipcState);
    expect(serialized).not.toContain('cr-3-1a2b3c4d5e6f7081');
    expect(serialized).not.toContain('spk_fixture');
    expect(serialized).not.toContain('reviewRules');
    expect(serialized).not.toContain('大小写金额不一致');
    expect(serialized).not.toContain('甲方、乙方的全称、统一社会信用代码');
    expect(ipcState.active.etag).toBeUndefined();
    expect(requests).toHaveLength(1);

    expect(sent.some((entry) => entry.channel === CONTRACT_IPC_CHANNELS.configEvent)).toBe(true);
    const eventPayload = sent.filter((entry) => entry.channel === CONTRACT_IPC_CHANNELS.configEvent).at(-1)?.payload;
    const eventSerialized = JSON.stringify(eventPayload);
    expect(eventSerialized).not.toContain('cr-3-1a2b3c4d5e6f7081');
    expect(eventSerialized).not.toContain('spk_fixture');
    expect(eventSerialized).not.toContain('大小写金额不一致');
  });

  it('contractConfigRefresh honors forceAcl=true (no If-None-Match) and ignores non-boolean forceAcl', async () => {
    const { requests } = await setupIpc({
      cache: true,
      handler: () => fixtureResponse('config-200-same-version-new-etag-acl-changed'),
    });
    const handler = handlerOf(CONTRACT_IPC_CHANNELS.configRefresh);
    const state = await handler({}, { forceAcl: true }) as any;
    expect(state.phase).toBe('ready');
    expect(requests[0].headers['if-none-match']).toBeUndefined();

    await handler({}, { forceAcl: 'yes' });
    expect(requests[1].headers['if-none-match']).toBe('"cr-3-9876543210fedcba"');
  });

  it('contractConfigUpdateNow forces no If-None-Match and clears newVersion', async () => {
    const v4 = fixtureData('config-published-v3-ok');
    v4.config_version = 4;
    let calls = 0;
    const { service, requests } = await setupIpc({
      cache: true,
      handler: () => {
        calls += 1;
        return new Response(JSON.stringify({ code: 0, data: v4 }), {
          status: 200,
          headers: { 'content-type': 'application/json', etag: '"cr-4-6666666666666666"' },
        });
      },
    });
    await service.init();
    const discovered = await service.ensureFresh({ forceAcl: false, reason: 'manual' });
    expect(discovered.newVersion?.configVersion).toBe(4);

    const updated = await handlerOf(CONTRACT_IPC_CHANNELS.configUpdateNow)({} as unknown) as any;
    expect(calls).toBe(2);
    expect(requests[1].headers['if-none-match']).toBeUndefined();
    expect(updated.active.configVersion).toBe(4);
    expect(updated.newVersion).toBeUndefined();
    expect(updated.lastError).toBeUndefined();
  });

  it('openPlatformContractSettings enforces admin role and same-origin http/https URL via shell.openExternal', async () => {
    const platform = new FakePlatform();
    const { platform: used } = await setupIpc({ platform });
    const handler = handlerOf(CONTRACT_IPC_CHANNELS.openPlatformSettings);

    // 非管理员：拒绝
    used.roles = ['sales'];
    expect(await handler({} as unknown)).toEqual({ ok: false, error: '仅管理员可打开平台设置' });
    expect(mocks.openExternal).not.toHaveBeenCalled();

    // 管理员 + 合法 https（server.base_url 带路径也只取同源 origin）
    used.roles = ['admin'];
    used.baseUrl = `${ORIGIN}/some/path`;
    expect(await handler({} as unknown)).toEqual({ ok: true });
    expect(mocks.openExternal).toHaveBeenCalledWith(`${ORIGIN}/user-setting/contract-review-settings`);

    // super_admin + http 同源
    used.roles = ['sales', 'super_admin'];
    used.baseUrl = 'http://10.0.0.1:8080/prefix';
    expect(await handler({} as unknown)).toEqual({ ok: true });
    expect(mocks.openExternal).toHaveBeenLastCalledWith('http://10.0.0.1:8080/user-setting/contract-review-settings');

    // 非法协议 / userinfo / 空地址：拒绝
    used.roles = ['admin'];
    used.baseUrl = 'ftp://rag.corp.com';
    expect(await handler({} as unknown)).toEqual({ ok: false, error: '平台地址无效或不受支持' });
    used.baseUrl = 'https://user:pass@rag.corp.com';
    expect(await handler({} as unknown)).toEqual({ ok: false, error: '平台地址无效或不受支持' });
    used.baseUrl = '';
    expect(await handler({} as unknown)).toEqual({ ok: false, error: '平台地址无效或不受支持' });
    expect(mocks.openExternal).toHaveBeenCalledTimes(2);
  });

  it('validates platform role and settings URL helpers without accepting arbitrary paths', () => {
    expect(isPlatformAdminRoles(['admin'])).toBe(true);
    expect(isPlatformAdminRoles(['super_admin'])).toBe(true);
    expect(isPlatformAdminRoles(['sales', 'admin'])).toBe(true);
    expect(isPlatformAdminRoles(['sales'])).toBe(false);
    expect(isPlatformAdminRoles([])).toBe(false);

    expect(resolvePlatformContractSettingsUrl('https://rag.corp.com/x?y=1')).toBe(
      'https://rag.corp.com/user-setting/contract-review-settings',
    );
    expect(resolvePlatformContractSettingsUrl('http://rag.corp.com:8080')).toBe(
      'http://rag.corp.com:8080/user-setting/contract-review-settings',
    );
    expect(resolvePlatformContractSettingsUrl('javascript:alert(1)')).toBeNull();
    expect(resolvePlatformContractSettingsUrl('file:///c:/x')).toBeNull();
    expect(resolvePlatformContractSettingsUrl('https://user@rag.corp.com')).toBeNull();
    expect(resolvePlatformContractSettingsUrl(null)).toBeNull();
    expect(resolvePlatformContractSettingsUrl('')).toBeNull();
  });
});
