import { readFileSync } from 'node:fs';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { removeTempTree } from './support/remove-temp-tree.js';
import {
  clearConfigCache,
  configCachePath,
  contractUserKey,
  readConfigCache,
  reviewConfigSnapshotPath,
  writeConfigCache,
} from '../electron/main/contract-review/config-cache.js';
import {
  ContractConfigService,
  type ContractPlatformSession,
  type RetryScheduler,
} from '../electron/main/contract-review/config-service.js';
import { adaptContractConfig } from '../shared/contract-review/config/platform-adapter.js';
import { ContractLawLibraryRuntime } from '../electron/main/contract-review/law-library-runtime.js';
import { runContractOrchestrator } from '../electron/main/contract-review/orchestrator.js';
import { buildContractExportDocx } from '../electron/main/contract-review/export-docx.js';
import { loadBundledLawSnapshot } from '../shared/contract-review/law/snapshot.js';
import { loadSeed } from '../shared/contract-review/seed/load.js';
import { loadGoldenText, structureFromText } from './contract-fixture-helpers.js';
import { visibleText } from './contract-export-helpers.js';
import { zipText } from './zip-entry.js';
import type {
  BootstrapContractSlice,
  ConfigCacheFile,
  ContractConfigViewState,
  NormalizedReviewRule,
  PinnedConfigSnapshot,
} from '../shared/contract-review/types-config.js';

const FIXTURE_DIR = join(__dirname, 'fixtures', 'contract-review', 'config');
const ORIGIN = 'https://rag.corp.com';
const REVIEW_ID = 'rv_11111111-1111-4111-8111-111111111111';
const REVIEW_ID_2 = 'rv_22222222-2222-4222-8222-222222222222';
const USER_KEY = contractUserKey(ORIGIN, { platformUserId: 'u-1', email: 'zhang@corp.com' });

function fixture(name: string): any {
  return JSON.parse(readFileSync(join(FIXTURE_DIR, `${name}.json`), 'utf8'));
}

function fixtureResponse(name: string): Response {
  const f = fixture(name);
  const headers: Record<string, string> = { ...(f.response.headers ?? {}) };
  const body = f.response.body;
  if (body === null || body === undefined) {
    return new Response(null, { status: f.response.status, headers });
  }
  if (typeof body === 'string') {
    return new Response(body, { status: f.response.status, headers });
  }
  return new Response(JSON.stringify(body), { status: f.response.status, headers });
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
}

function publishedData(): any {
  return structuredClone(fixture('config-published-v3-ok').response.body.data);
}

function cacheFromFixture(
  name: string,
  overrides: Partial<ConfigCacheFile> = {},
): ConfigCacheFile {
  const f = fixture(name);
  const data = f.response.body.data;
  const config = adaptContractConfig(data);
  const etag = f.response.headers?.etag ?? '"cr-3-1a2b3c4d5e6f7081"';
  return {
    cacheVersion: 3,
    platformOrigin: ORIGIN,
    userKey: USER_KEY,
    etag,
    configVersion: config.configVersion,
    updatedAt: config.updatedAt,
    fetchedAt: '2026-12-24T09:00:00.000Z',
    lastCheckedAt: '2026-12-24T09:00:00.000Z',
    config,
    ...overrides,
  };
}

class FakePlatform implements ContractPlatformSession {
  token: string | null = 'spk_fixture';
  identity: { origin: string | null; platformUserId?: string; email?: string } = {
    origin: ORIGIN,
    platformUserId: 'u-1',
    email: 'zhang@corp.com',
  };
  authFailures: Array<'expired' | 'revoked'> = [];
  accessDisabledCount = 0;

  ticket(): string | null {
    return this.token;
  }

  contractAccount() {
    return { ...this.identity };
  }

  knowledgeConnection() {
    if (!this.token || !this.identity.origin) return null;
    return { baseUrl: this.identity.origin, credential: this.token };
  }

  handleAuthFailure(reason: 'expired' | 'revoked'): void {
    this.authFailures.push(reason);
    this.token = null;
  }

  noteAccessDisabled(): void {
    this.accessDisabledCount += 1;
  }
}

interface RecordedRequest {
  url: string;
  headers: Record<string, string>;
}

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;

function normalizeHeaders(input: RequestInit['headers']): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input) return out;
  if (input instanceof Headers) {
    input.forEach((value, key) => { out[key.toLowerCase()] = value; });
    return out;
  }
  if (Array.isArray(input)) {
    for (const [key, value] of input) out[String(key).toLowerCase()] = String(value);
    return out;
  }
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) out[key.toLowerCase()] = String(value);
  }
  return out;
}

let dir = '';
const services: ContractConfigService[] = [];

afterEach(async () => {
  for (const service of services.splice(0)) service.dispose();
  await removeTempTree(dir);
  dir = '';
});

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

interface SetupOptions {
  handler: Handler | Handler[];
  cache?: ConfigCacheFile | null;
  now?: () => number;
  scheduleRetry?: RetryScheduler;
  platform?: FakePlatform;
  requestTimeoutMs?: number;
  resolveLawSnapshot?: () => { id: string; version: string; checksum: string; source: 'platform' | 'cache' | 'bundled' | 'none' } | null;
}

async function setup(opts: SetupOptions) {
  dir = await mkdtemp(join(tmpdir(), 'contract-config-service-'));
  if (opts.cache) await writeConfigCache(dir, opts.cache);
  const requests: RecordedRequest[] = [];
  const handlers = Array.isArray(opts.handler) ? opts.handler : [opts.handler];
  let handlerIndex = 0;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, headers: normalizeHeaders(init?.headers) });
    const handler = handlers[Math.min(handlerIndex++, handlers.length - 1)];
    return handler(url, init ?? {});
  }) as typeof fetch;
  const platform = opts.platform ?? new FakePlatform();
  const service = new ContractConfigService({
    dataDir: dir,
    platform,
    clientVersion: '0.1.7',
    fetchImpl,
    now: opts.now ?? (() => 1766500000000),
    retryDelaysMs: [2000, 10000, 30000],
    ...(opts.scheduleRetry ? { scheduleRetry: opts.scheduleRetry } : {}),
    ...(opts.resolveLawSnapshot ? { resolveLawSnapshot: opts.resolveLawSnapshot } : {}),
    requestTimeoutMs: opts.requestTimeoutMs ?? 1000,
  });
  services.push(service);
  return { service, platform, requests, dir };
}

function controlledScheduler(): {
  scheduler: RetryScheduler;
  scheduled: Array<{ delay: number; run: () => void; cancelled: boolean }>;
} {
  const scheduled: Array<{ delay: number; run: () => void; cancelled: boolean }> = [];
  const scheduler: RetryScheduler = (delay, run) => {
    const entry = { delay, run, cancelled: false };
    scheduled.push(entry);
    return () => { entry.cancelled = true; };
  };
  return { scheduler, scheduled };
}

function readCacheText(path: string): Promise<string> {
  return readFile(path, 'utf8');
}

describe('contract config service · HTTP decision order and state machine', () => {
  it('304 empty body: cache hit with If-None-Match, no body parse/cache write/handleAuthFailure', async () => {
    const cache = cacheFromFixture('config-published-v3-ok');
    const { service, platform, requests } = await setup({
      cache,
      handler: () => fixtureResponse('config-304-empty-body'),
    });
    await service.init();
    const cachePath = configCachePath(dir, USER_KEY);
    const before = await readCacheText(cachePath);
    const state = await service.ensureFresh({ forceAcl: false, reason: 'open' });
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe(`${ORIGIN}/api/v1/client/contract-review/config`);
    expect(requests[0].headers.authorization).toBe('Bearer spk_fixture');
    expect(requests[0].headers['x-client-version']).toBe('0.1.7');
    expect(requests[0].headers['if-none-match']).toBe(cache.etag);
    expect(state.phase).toBe('ready');
    expect(state.source).toBe('cache');
    expect(state.active?.configVersion).toBe(3);
    expect(state.active?.etagMatched).toBe(true);
    expect(state.active?.stale).toBe(false);
    expect(state.lastError).toBeUndefined();
    expect(state.lastCheckedAt).not.toBe(cache.lastCheckedAt);
    expect(platform.authFailures).toEqual([]);
    expect(platform.token).toBe('spk_fixture');
    expect(await readCacheText(cachePath)).toBe(before);
  });

  it('304 defensive: without local cache, retries once without If-None-Match and accepts 200', async () => {
    const { service, requests } = await setup({
      handler: [
        () => new Response(null, { status: 304, headers: { etag: '"cr-3-1a2b3c4d5e6f7081"' } }),
        () => fixtureResponse('config-published-v3-ok'),
      ],
    });
    const state = await service.ensureFresh({ forceAcl: false, reason: 'manual' });
    expect(requests).toHaveLength(2);
    expect(requests[0].headers['if-none-match']).toBeUndefined();
    expect(requests[1].headers['if-none-match']).toBeUndefined();
    expect(state.phase).toBe('ready');
    expect(state.source).toBe('enterprise');
    expect(state.active?.configVersion).toBe(3);
  });

  it.each(['config-404-json-envelope', 'config-404-html'])(
    '404 JSON envelope and HTML: platform-unsupported fallback builtin, no auth clear/cache write/retry, 10min TTL (%s)',
    async (fixtureName) => {
      let now = 1766500000000;
      const cache = cacheFromFixture('config-published-v3-ok');
      const { service, platform, requests } = await setup({
        cache,
        now: () => now,
        scheduleRetry: controlledScheduler().scheduler,
        handler: [() => fixtureResponse(fixtureName), () => fixtureResponse('config-published-v3-ok')],
      });
      await service.init();
      const cachePath = configCachePath(dir, USER_KEY);
      const before = await readCacheText(cachePath);
      const state = await service.ensureFresh({ forceAcl: true, reason: 'login' });
      expect(state.phase).toBe('platform-unsupported');
      expect(state.source).toBe('builtin');
      expect(state.active).toBeUndefined();
      expect(state.configSummary.source).toBe('builtin');
      expect(state.configSummary.checklistLabel).toBe('通用内置清单');
      expect(state.lastError?.kind).toBe('platform-unsupported');
      expect(state.lastError?.retryable).toBe(false);
      expect(platform.authFailures).toEqual([]);
      expect(platform.token).toBe('spk_fixture');
      expect(await readCacheText(cachePath)).toBe(before);
      expect(requests).toHaveLength(1);

      // TTL 内不重复打点
      now += 9 * 60_000;
      await service.ensureFresh({ forceAcl: true, reason: 'login' });
      expect(requests).toHaveLength(1);

      // TTL 后再尝试可恢复
      now += 2 * 60_000;
      const recovered = await service.ensureFresh({ forceAcl: true, reason: 'manual' });
      expect(requests).toHaveLength(2);
      expect(recovered.phase).toBe('ready');
      expect(recovered.source).toBe('enterprise');
      expect(recovered.active?.configVersion).toBe(3);
    },
  );

  it.each(['config-502-non-json', 'config-200-non-json'])(
    'non-JSON (502/200 HTML): network failure preserves login+cache, persistent retryable error, no cache write (%s)',
    async (fixtureName) => {
      const cache = cacheFromFixture('config-published-v3-ok');
      const { scheduler, scheduled } = controlledScheduler();
      const { service, platform, requests } = await setup({
        cache,
        scheduleRetry: scheduler,
        handler: () => fixtureResponse(fixtureName),
      });
      await service.init();
      const cachePath = configCachePath(dir, USER_KEY);
      const before = await readCacheText(cachePath);
      const state = await service.ensureFresh({ forceAcl: false, reason: 'manual' });
      expect(state.phase).toBe('stale');
      expect(state.source).toBe('cache');
      expect(state.active?.configVersion).toBe(3);
      expect(state.active?.stale).toBe(true);
      expect(state.lastError?.kind).toBe('network');
      expect(state.lastError?.retryable).toBe(true);
      expect(platform.authFailures).toEqual([]);
      expect(platform.token).toBe('spk_fixture');
      expect(await readCacheText(cachePath)).toBe(before);
      expect(requests).toHaveLength(1);
      expect(scheduled.map((entry) => entry.delay)).toEqual([2000]);
    },
  );

  it('retry backoff 2s/10s/30s max 3 + manual retry recovers', async () => {
    const cache = cacheFromFixture('config-published-v3-ok');
    const { scheduler, scheduled } = controlledScheduler();
    let mode: 'fail' | 'v4' = 'fail';
    const v4 = publishedData();
    v4.config_version = 4;
    const { service, platform, requests } = await setup({
      cache,
      scheduleRetry: scheduler,
      handler: () => {
        if (mode === 'fail') return fixtureResponse('config-502-non-json');
        return jsonResponse({ code: 0, data: v4 }, 200, { etag: '"cr-4-1111111111111111"' });
      },
    });
    await service.init();
    await service.ensureFresh({ forceAcl: false, reason: 'manual' });
    expect(scheduled.map((entry) => entry.delay)).toEqual([2000]);

    scheduled[0].run();
    await service.whenIdle();
    expect(scheduled.map((entry) => entry.delay)).toEqual([2000, 10000]);

    scheduled[1].run();
    await service.whenIdle();
    expect(scheduled.map((entry) => entry.delay)).toEqual([2000, 10000, 30000]);

    scheduled[2].run();
    await service.whenIdle();
    expect(scheduled).toHaveLength(3);
    expect(requests).toHaveLength(4);
    expect(platform.authFailures).toEqual([]);
    expect(service.getState().phase).toBe('stale');

    // 手动重试成功 → ready + newVersion
    mode = 'v4';
    const state = await service.ensureFresh({ forceAcl: true, reason: 'manual' });
    expect(state.phase).toBe('ready');
    expect(state.source).toBe('enterprise');
    expect(state.active?.configVersion).toBe(4);
    expect(state.newVersion?.configVersion).toBe(4);
    expect(state.newVersion?.discoveredFrom).toBe('config');
    expect(state.lastError).toBeUndefined();
    expect(requests.at(-1)?.headers['if-none-match']).toBeUndefined();
  });

  it('same config_version with new ETag refreshes ACL only, preserves rules content and never sets newVersion', async () => {
    const baseConfig = adaptContractConfig(publishedData());
    const configWithOldRule: typeof baseConfig = {
      ...baseConfig,
      reviewRules: [{ ...baseConfig.reviewRules[0], id: 'old-rule', title: '旧规则' }],
    };
    const cache = cacheFromFixture('config-published-v3-ok', {
      config: configWithOldRule,
      etag: '"cr-3-1a2b3c4d5e6f7081"',
    });
    const { service, platform, requests } = await setup({
      cache,
      handler: () => fixtureResponse('config-200-same-version-new-etag-acl-changed'),
    });
    await service.init();
    const state = await service.ensureFresh({ forceAcl: false, reason: 'manual' });
    expect(requests[0].headers['if-none-match']).toBe('"cr-3-1a2b3c4d5e6f7081"');
    expect(state.phase).toBe('ready');
    expect(state.source).toBe('enterprise');
    expect(state.active?.configVersion).toBe(3);
    expect(state.active?.etagMatched).toBe(true);
    expect(state.newVersion).toBeUndefined();
    expect(state.knowledge.datasetIds).toEqual(['ds_contract_business']);
    expect(state.knowledge.missingDatasetCount).toBe(2);
    expect(state.knowledge.datasets).toEqual([{ id: 'ds_contract_business', name: '合同商务', docCount: 608 }]);
    expect(state.lastError).toBeUndefined();
    expect(platform.authFailures).toEqual([]);

    const internal = service.getInternal();
    expect(internal.active?.etag).toBe('"cr-3-9876543210fedcba"');
    expect(internal.active?.config.reviewRules[0].id).toBe('old-rule');
    const written = await readConfigCache(dir, { platformOrigin: ORIGIN, userKey: USER_KEY });
    expect(written?.etag).toBe('"cr-3-9876543210fedcba"');
    expect(written?.config.reviewRules[0].id).toBe('old-rule');
    expect(written?.config.knowledge.missingDatasetCount).toBe(2);
    const serialized = JSON.stringify(service.getState());
    expect(serialized).not.toContain('cr-3-9876543210fedcba');
    expect(serialized).not.toContain('cr-3-1a2b3c4d5e6f7081');
  });

  it('higher version sets newVersion; pin snapshot stays v3; UpdateNow forces no If-None-Match, applies and clears newVersion', async () => {
    const cache = cacheFromFixture('config-published-v3-ok');
    const v4Data = publishedData();
    v4Data.config_version = 4;
    const v4Response = () => jsonResponse({ code: 0, data: v4Data }, 200, {
      etag: '"cr-4-2222222222222222"',
    });
    const { service, requests } = await setup({
      cache,
      handler: [v4Response, v4Response],
    });
    await service.init();
    const pinnedV3 = await service.pinForReview(REVIEW_ID);
    expect(pinnedV3.source).toBe('enterprise');
    expect(pinnedV3.configVersion).toBe(3);
    const snapshotPath = reviewConfigSnapshotPath(dir, USER_KEY, REVIEW_ID);
    const snapshotBefore = await readFile(snapshotPath, 'utf8');

    const v4State = await service.ensureFresh({ forceAcl: false, reason: 'manual' });
    expect(v4State.active?.configVersion).toBe(4);
    expect(v4State.newVersion).toEqual({
      configVersion: 4,
      updatedAt: '2026-12-22T16:40:12+08:00',
      discoveredFrom: 'config',
    });
    expect(v4State.configSummary.configVersion).toBe(4);
    // 已有 pin 快照不受影响
    expect(await readFile(snapshotPath, 'utf8')).toBe(snapshotBefore);
    const pinnedV3Again = await service.pinForReview(REVIEW_ID_2);
    expect(pinnedV3Again.configVersion).toBe(4);

    const updated = await service.configUpdateNow();
    expect(requests[1].headers['if-none-match']).toBeUndefined();
    expect(updated.phase).toBe('ready');
    expect(updated.source).toBe('enterprise');
    expect(updated.active?.configVersion).toBe(4);
    expect(updated.newVersion).toBeUndefined();
  });

  it('data:null unconfigured falls back to builtin, clears active cache but keeps review pin snapshots', async () => {
    const cache = cacheFromFixture('config-published-v3-ok');
    const { service, platform, requests } = await setup({
      cache,
      handler: () => fixtureResponse('config-200-data-null-unconfigured'),
    });
    await service.init();
    await service.pinForReview(REVIEW_ID);
    const snapshotPath = reviewConfigSnapshotPath(dir, USER_KEY, REVIEW_ID);
    const snapshotBefore = await readFile(snapshotPath, 'utf8');

    const state = await service.ensureFresh({ forceAcl: true, reason: 'manual' });
    expect(requests[0].headers['if-none-match']).toBeUndefined();
    expect(state.phase).toBe('unconfigured');
    expect(state.source).toBe('builtin');
    expect(state.active).toBeUndefined();
    expect(state.newVersion).toBeUndefined();
    expect(state.configSummary).toEqual({
      source: 'builtin',
      configVersion: null,
      checklistLabel: '通用内置清单',
      company: {},
      role: { defaultOurRole: 'party_b' },
      businessLines: [],
      template: null,
    });
    expect(state.knowledge).toEqual({
      datasetIds: [],
      datasets: [],
      missingDatasetCount: 0,
      datasetIdsEmptySemantics: 'none',
      topK: 8,
      similarityThreshold: 0.55,
    });
    expect(platform.authFailures).toEqual([]);
    expect(platform.token).toBe('spk_fixture');
    expect(await readConfigCache(dir, { platformOrigin: ORIGIN, userKey: USER_KEY })).toBeNull();
    expect(await readFile(snapshotPath, 'utf8')).toBe(snapshotBefore);
  });

  it('500/code500: server failure keeps login+cache, retryable; manual success recovers v4+newVersion', async () => {
    const cache = cacheFromFixture('config-published-v3-ok');
    const { scheduler, scheduled } = controlledScheduler();
    const v4Data = publishedData();
    v4Data.config_version = 4;
    const { service, platform } = await setup({
      cache,
      scheduleRetry: scheduler,
      handler: [
        () => jsonResponse({ code: 500, message: 'SECRET_SERVER_MESSAGE' }, 500),
        () => jsonResponse({ code: 0, data: v4Data }, 200, { etag: '"cr-4-3333333333333333"' }),
      ],
    });
    await service.init();
    const cachePath = configCachePath(dir, USER_KEY);
    const before = await readCacheText(cachePath);
    const failed = await service.ensureFresh({ forceAcl: false, reason: 'manual' });
    expect(failed.phase).toBe('stale');
    expect(failed.source).toBe('cache');
    expect(failed.active?.configVersion).toBe(3);
    expect(failed.lastError?.kind).toBe('server');
    expect(failed.lastError?.retryable).toBe(true);
    expect(JSON.stringify(failed)).not.toContain('SECRET_SERVER_MESSAGE');
    expect(platform.authFailures).toEqual([]);
    expect(platform.token).toBe('spk_fixture');
    expect(await readCacheText(cachePath)).toBe(before);
    expect(scheduled.map((entry) => entry.delay)).toEqual([2000]);

    const ready = await service.ensureFresh({ forceAcl: false, reason: 'manual' });
    expect(ready.phase).toBe('ready');
    expect(ready.source).toBe('enterprise');
    expect(ready.active?.configVersion).toBe(4);
    expect(ready.newVersion?.configVersion).toBe(4);
    expect(ready.lastError).toBeUndefined();
  });

  it('invalid config response keeps old cache and reports readable invalid error without server message', async () => {
    const cache = cacheFromFixture('config-published-v3-ok');
    const invalidData = publishedData();
    invalidData.company.legal_name = '';
    const { service, platform } = await setup({
      cache,
      handler: () => jsonResponse(
        { code: 0, data: invalidData, message: 'SECRET_SERVER_MESSAGE' },
        200,
        { etag: '"cr-3-badbadbadbadbadb"' },
      ),
    });
    await service.init();
    const cachePath = configCachePath(dir, USER_KEY);
    const before = await readCacheText(cachePath);
    const state = await service.ensureFresh({ forceAcl: false, reason: 'manual' });
    expect(state.phase).toBe('stale');
    expect(state.source).toBe('cache');
    expect(state.active?.configVersion).toBe(3);
    expect(state.lastError?.kind).toBe('invalid');
    expect(state.lastError?.retryable).toBe(false);
    expect(state.lastError?.message).toContain('company.legal_name');
    expect(state.lastError?.message).not.toContain('SECRET_SERVER_MESSAGE');
    expect(platform.authFailures).toEqual([]);
    expect(await readCacheText(cachePath)).toBe(before);
  });

  it('version regression discards response, keeps active and old cache, sets regression error with no newVersion', async () => {
    const cache = cacheFromFixture('config-published-v3-ok');
    const oldData = publishedData();
    oldData.config_version = 2;
    const { service } = await setup({
      cache,
      handler: () => jsonResponse({ code: 0, data: oldData }, 200, { etag: '"cr-2-9999999999999999"' }),
    });
    await service.init();
    const cachePath = configCachePath(dir, USER_KEY);
    const before = await readCacheText(cachePath);
    const state = await service.ensureFresh({ forceAcl: false, reason: 'manual' });
    expect(state.phase).toBe('stale');
    expect(state.source).toBe('cache');
    expect(state.active?.configVersion).toBe(3);
    expect(state.newVersion).toBeUndefined();
    expect(state.lastError?.kind).toBe('regression');
    expect(state.lastError?.retryable).toBe(false);
    expect(JSON.stringify(state)).not.toContain('cr-2-9999999999999999');
    expect(await readCacheText(cachePath)).toBe(before);
  });
});

describe('contract config service · auth/forbidden/version codes', () => {
  it('401 clears ticket + current user cache (auth-required), keeps in-progress pin snapshot', async () => {
    const cache = cacheFromFixture('config-published-v3-ok');
    const { service, platform, requests } = await setup({
      cache,
      handler: () => jsonResponse({ code: 401, message: 'SECRET_SERVER_MESSAGE' }),
    });
    await service.init();
    await service.pinForReview(REVIEW_ID);
    const snapshotPath = reviewConfigSnapshotPath(dir, USER_KEY, REVIEW_ID);
    const snapshotBefore = await readFile(snapshotPath, 'utf8');
    const state = await service.ensureFresh({ forceAcl: false, reason: 'manual' });
    expect(requests).toHaveLength(1);
    expect(platform.authFailures).toEqual(['expired']);
    expect(platform.token).toBeNull();
    expect(state.phase).toBe('auth-required');
    expect(state.source).toBe('builtin');
    expect(state.active).toBeUndefined();
    expect(state.lastError?.kind).toBe('auth');
    expect(state.lastError?.retryable).toBe(false);
    expect(state.lastError?.message).not.toContain('SECRET_SERVER_MESSAGE');
    expect(await readConfigCache(dir, { platformOrigin: ORIGIN, userKey: USER_KEY })).toBeNull();
    expect(await readFile(snapshotPath, 'utf8')).toBe(snapshotBefore);
    // 登录失效后不自动重试
    expect(await service.ensureFresh({ forceAcl: false, reason: 'open' })).toMatchObject({ phase: 'auth-required' });
    expect(requests).toHaveLength(1);
  });

  it('112 revoked clears ticket + cache without retry and keeps pin snapshot', async () => {
    const cache = cacheFromFixture('config-published-v3-ok');
    const { service, platform } = await setup({
      cache,
      handler: () => jsonResponse({ code: 112, data: { reason: 'revoked' }, message: 'secret' }),
    });
    await service.init();
    await service.pinForReview(REVIEW_ID);
    const snapshotPath = reviewConfigSnapshotPath(dir, USER_KEY, REVIEW_ID);
    const snapshotBefore = await readFile(snapshotPath, 'utf8');
    const state = await service.ensureFresh({ forceAcl: false, reason: 'manual' });
    expect(platform.authFailures).toEqual(['revoked']);
    expect(platform.token).toBeNull();
    expect(state.phase).toBe('auth-required');
    expect(state.lastError?.message).toContain('注销');
    expect(await readConfigCache(dir, { platformOrigin: ORIGIN, userKey: USER_KEY })).toBeNull();
    expect(await readFile(snapshotPath, 'utf8')).toBe(snapshotBefore);
  });

  it('403 client_access_disabled keeps ticket/cache, no relogin prompt, no retry', async () => {
    const cache = cacheFromFixture('config-published-v3-ok');
    const { scheduler, scheduled } = controlledScheduler();
    const { service, platform } = await setup({
      cache,
      scheduleRetry: scheduler,
      handler: () => jsonResponse({ code: 403, data: { reason: 'client_access_disabled' }, message: 'forbidden' }),
    });
    await service.init();
    const state = await service.ensureFresh({ forceAcl: false, reason: 'manual' });
    expect(platform.authFailures).toEqual([]);
    expect(platform.accessDisabledCount).toBe(1);
    expect(platform.token).toBe('spk_fixture');
    expect(state.phase).toBe('access-disabled');
    expect(state.source).toBe('cache');
    expect(state.active?.configVersion).toBe(3);
    expect(state.lastError?.kind).toBe('forbidden');
    expect(state.lastError?.retryable).toBe(false);
    expect(state.lastError?.message).toContain('未开放客户端接入');
    expect(scheduled).toEqual([]);
    expect(await readConfigCache(dir, { platformOrigin: ORIGIN, userKey: USER_KEY })).not.toBeNull();
  });

  it('403 acl_not_ready falls back to builtin with 权限未就绪, keeps ticket/cache file, no retry, recovers later', async () => {
    const cache = cacheFromFixture('config-published-v3-ok');
    const { scheduler, scheduled } = controlledScheduler();
    const { service, platform, requests } = await setup({
      cache,
      scheduleRetry: scheduler,
      handler: [() => fixtureResponse('config-200-403-acl-not-ready'), () => fixtureResponse('config-published-v3-ok')],
    });
    await service.init();
    const cachePath = configCachePath(dir, USER_KEY);
    const before = await readCacheText(cachePath);
    const state = await service.ensureFresh({ forceAcl: false, reason: 'manual' });
    expect(platform.authFailures).toEqual([]);
    expect(platform.token).toBe('spk_fixture');
    expect(state.phase).toBe('ready');
    expect(state.source).toBe('builtin');
    expect(state.active).toBeUndefined();
    expect(state.configSummary.source).toBe('builtin');
    expect(state.lastError?.kind).toBe('forbidden');
    expect(state.lastError?.retryable).toBe(false);
    expect(state.lastError?.message).toBe('权限未就绪');
    expect(scheduled).toEqual([]);
    expect(await readCacheText(cachePath)).toBe(before);

    const recovered = await service.ensureFresh({ forceAcl: true, reason: 'manual' });
    expect(requests).toHaveLength(2);
    expect(recovered.phase).toBe('ready');
    expect(recovered.source).toBe('enterprise');
    expect(recovered.active?.configVersion).toBe(3);
    expect(recovered.lastError).toBeUndefined();
  });

  it('403 account_disabled follows session invalidation path and clears cache', async () => {
    const cache = cacheFromFixture('config-published-v3-ok');
    const { service, platform } = await setup({
      cache,
      handler: () => jsonResponse({ code: 403, data: { reason: 'account_disabled' }, message: 'disabled' }),
    });
    await service.init();
    const state = await service.ensureFresh({ forceAcl: false, reason: 'manual' });
    expect(platform.authFailures).toEqual(['expired']);
    expect(state.phase).toBe('auth-required');
    expect(state.lastError?.message).toContain('账号已停用');
    expect(await readConfigCache(dir, { platformOrigin: ORIGIN, userKey: USER_KEY })).toBeNull();
  });

  it('115 version blocked keeps ticket/cache and is non-retryable with upgrade message', async () => {
    const cache = cacheFromFixture('config-published-v3-ok');
    const { scheduler, scheduled } = controlledScheduler();
    const { service, platform } = await setup({
      cache,
      scheduleRetry: scheduler,
      handler: () => jsonResponse({ code: 115, data: { required_version: '9.9.9' }, message: 'upgrade' }),
    });
    await service.init();
    const state = await service.ensureFresh({ forceAcl: false, reason: 'manual' });
    expect(platform.authFailures).toEqual([]);
    expect(platform.token).toBe('spk_fixture');
    expect(state.phase).toBe('stale');
    expect(state.source).toBe('cache');
    expect(state.active?.configVersion).toBe(3);
    expect(state.lastError?.retryable).toBe(false);
    expect(state.lastError?.message).toContain('升级');
    expect(state.lastError?.message).toContain('9.9.9');
    expect(scheduled).toEqual([]);
    expect(await readConfigCache(dir, { platformOrigin: ORIGIN, userKey: USER_KEY })).not.toBeNull();
  });

  it('321 / HTTP 503 auth_not_active degrades without logout and without retry', async () => {
    const cache = cacheFromFixture('config-published-v3-ok');
    const { scheduler, scheduled } = controlledScheduler();
    const { service, platform } = await setup({
      cache,
      scheduleRetry: scheduler,
      handler: [
        () => jsonResponse({ code: 321, message: 'not active' }),
        () => new Response('<html>503</html>', { status: 503, headers: { 'content-type': 'text/html' } }),
      ],
    });
    await service.init();
    const state = await service.ensureFresh({ forceAcl: false, reason: 'manual' });
    expect(platform.authFailures).toEqual([]);
    expect(platform.token).toBe('spk_fixture');
    expect(state.lastError?.message).toContain('授权尚未激活');
    expect(state.lastError?.retryable).toBe(false);
    expect(scheduled).toEqual([]);
    expect(await readConfigCache(dir, { platformOrigin: ORIGIN, userKey: USER_KEY })).not.toBeNull();

    const state503 = await service.ensureFresh({ forceAcl: false, reason: 'manual' });
    expect(platform.authFailures).toEqual([]);
    expect(platform.token).toBe('spk_fixture');
    expect(state503.lastError?.retryable).toBe(false);
    expect(await readConfigCache(dir, { platformOrigin: ORIGIN, userKey: USER_KEY })).not.toBeNull();
  });
});

describe('contract config service · bootstrap slices and account switching', () => {
  it('bootstrap partial (missing app_configs key + partial=true): keeps cache, stale + bootstrap-partial, not unconfigured', async () => {
    const cache = cacheFromFixture('config-published-v3-ok');
    const { service, requests } = await setup({
      cache,
      handler: () => fixtureResponse('config-published-v3-ok'),
    });
    await service.init();
    const slice: BootstrapContractSlice = {
      featureEnabled: false,
      partial: true,
      roles: ['sales'],
    };
    await service.onBootstrapChanged(slice, USER_KEY);
    const state = service.getState();
    expect(state.phase).toBe('stale');
    expect(state.source).toBe('cache');
    expect(state.active?.configVersion).toBe(3);
    expect(state.lastError?.kind).toBe('bootstrap-partial');
    expect(state.lastError?.retryable).toBe(true);
    expect(state.configSummary.source).toBe('enterprise');
    expect(await readConfigCache(dir, { platformOrigin: ORIGIN, userKey: USER_KEY })).not.toBeNull();
    expect(requests).toHaveLength(0);

    // 仍尝试 §4：200 后恢复 ready
    const ready = await service.ensureFresh({ forceAcl: true, reason: 'login' });
    expect(ready.phase).toBe('ready');
    expect(ready.source).toBe('enterprise');
    expect(ready.lastError).toBeUndefined();
  });

  it('bootstrap appConfig null (parse error) behaves as conservative partial failure', async () => {
    const cache = cacheFromFixture('config-published-v3-ok');
    const { service } = await setup({ cache, handler: () => fixtureResponse('config-published-v3-ok') });
    await service.init();
    await service.onBootstrapChanged({
      featureEnabled: false,
      appConfig: null,
      partial: false,
      roles: [],
    }, USER_KEY);
    expect(service.getState()).toMatchObject({ phase: 'stale', source: 'cache' });
    expect(service.getState().lastError?.kind).toBe('bootstrap-partial');
  });

  it('bootstrap status:none clears active cache; later 5xx does not resurrect it; later 200 restores enterprise', async () => {
    const cache = cacheFromFixture('config-published-v3-ok');
    const v4Data = publishedData();
    v4Data.config_version = 4;
    const { service, platform, requests } = await setup({
      cache,
      handler: [
        () => jsonResponse({ code: 500, message: 'boom' }, 500),
        () => jsonResponse({ code: 0, data: v4Data }, 200, { etag: '"cr-4-4444444444444444"' }),
      ],
    });
    await service.init();
    await service.pinForReview(REVIEW_ID);
    const snapshotPath = reviewConfigSnapshotPath(dir, USER_KEY, REVIEW_ID);
    const snapshotBefore = await readFile(snapshotPath, 'utf8');
    await service.onBootstrapChanged({
      featureEnabled: false,
      appConfig: { status: 'none' },
      partial: false,
      roles: [],
    }, USER_KEY);
    expect(service.getState().phase).toBe('unconfigured');
    expect(service.getState().source).toBe('builtin');
    expect(service.getState().active).toBeUndefined();
    expect(await readConfigCache(dir, { platformOrigin: ORIGIN, userKey: USER_KEY })).toBeNull();
    expect(await readFile(snapshotPath, 'utf8')).toBe(snapshotBefore);

    const failed = await service.ensureFresh({ forceAcl: true, reason: 'manual' });
    expect(failed.phase).toBe('unconfigured');
    expect(failed.source).toBe('builtin');
    expect(failed.active).toBeUndefined();
    expect(failed.lastError?.retryable).toBe(true);
    expect(failed.configSummary.checklistLabel).toBe('通用内置清单');
    expect(failed.configSummary.company).toEqual({});
    expect(platform.authFailures).toEqual([]);
    expect(await readConfigCache(dir, { platformOrigin: ORIGIN, userKey: USER_KEY })).toBeNull();

    const restored = await service.ensureFresh({ forceAcl: true, reason: 'manual' });
    expect(requests).toHaveLength(2);
    expect(restored.phase).toBe('ready');
    expect(restored.source).toBe('enterprise');
    expect(restored.active?.configVersion).toBe(4);
    expect(restored.lastError).toBeUndefined();
    expect((await readConfigCache(dir, { platformOrigin: ORIGIN, userKey: USER_KEY }))?.configVersion).toBe(4);
  });

  it('bootstrap published pointer > active sets bootstrap newVersion; features=false alone never blocks request or clears cache', async () => {
    const cache = cacheFromFixture('config-published-v3-ok');
    const v4Data = publishedData();
    v4Data.config_version = 4;
    const { service, requests } = await setup({
      cache,
      handler: () => jsonResponse({ code: 0, data: v4Data }, 200, { etag: '"cr-4-5555555555555555"' }),
    });
    await service.init();
    await service.onBootstrapChanged({
      featureEnabled: true,
      appConfig: { status: 'published', configVersion: 4, updatedAt: '2026-12-23T00:00:00Z' },
      partial: false,
      roles: ['sales'],
    }, USER_KEY);
    expect(service.getState().active?.configVersion).toBe(3);
    expect(service.getState().newVersion).toEqual({
      configVersion: 4,
      updatedAt: '2026-12-23T00:00:00Z',
      discoveredFrom: 'bootstrap',
    });

    const ready = await service.ensureFresh({ forceAcl: true, reason: 'login' });
    expect(requests).toHaveLength(1);
    expect(ready.active?.configVersion).toBe(4);
    expect(ready.newVersion).toEqual({
      configVersion: 4,
      updatedAt: '2026-12-22T16:40:12+08:00',
      discoveredFrom: 'config',
    });

    // features=false 单独出现：不清缓存、不阻止请求
    const cache2 = cacheFromFixture('config-published-v3-ok');
    const second = await setup({ cache: cache2, handler: () => fixtureResponse('config-published-v3-ok') });
    await second.service.init();
    await second.service.onBootstrapChanged({
      featureEnabled: false,
      partial: false,
      roles: ['sales'],
    }, USER_KEY);
    expect(second.service.getState().active?.configVersion).toBe(3);
    const state = await second.service.ensureFresh({ forceAcl: true, reason: 'login' });
    expect(second.requests).toHaveLength(1);
    expect(state.phase).toBe('ready');
  });

  it('onAuthOrLogout clears only the previous user cache and keeps other users and review pins', async () => {
    const otherKey = contractUserKey(ORIGIN, { platformUserId: 'u-2', email: 'other@corp.com' });
    const cacheA = cacheFromFixture('config-published-v3-ok');
    const cacheB = cacheFromFixture('config-published-v3-ok', { userKey: otherKey });
    const { service } = await setup({
      cache: cacheA,
      handler: () => fixtureResponse('config-published-v3-ok'),
    });
    await writeConfigCache(dir, cacheB);
    await service.init();
    await service.pinForReview(REVIEW_ID);
    const snapshotPath = reviewConfigSnapshotPath(dir, USER_KEY, REVIEW_ID);
    await service.onAuthOrLogout(USER_KEY);
    expect(await readConfigCache(dir, { platformOrigin: ORIGIN, userKey: USER_KEY })).toBeNull();
    expect(await readConfigCache(dir, { platformOrigin: ORIGIN, userKey: otherKey })).not.toBeNull();
    expect(await readFile(snapshotPath, 'utf8')).toContain(REVIEW_ID);
    expect(service.getState().active).toBeUndefined();
    expect(service.getState().source).toBe('builtin');
  });
});

describe('contract config service · single-flight, forceAcl, pin & sanitization', () => {
  it('single-flight keys by userKey+forceAcl: forceAcl never reuses normal in-flight, sends no If-None-Match, and wins over late 304', async () => {
    const cache = cacheFromFixture('config-published-v3-ok');
    let resolveNormal!: (response: Response) => void;
    const normalPromise = new Promise<Response>((resolve) => { resolveNormal = resolve; });
    const { service, requests } = await setup({
      cache,
      handler: (() => {
        if (requests.length === 0) return normalPromise;
        return fixtureResponse('config-200-same-version-new-etag-acl-changed');
      }) as Handler,
    });
    await service.init();
    const normalCall = service.ensureFresh({ forceAcl: false, reason: 'open' });
    await waitFor(() => requests.length >= 1);
    const forceCall = service.ensureFresh({ forceAcl: true, reason: 'start-review' });
    await waitFor(() => requests.length >= 2);
    expect(requests[0].headers['if-none-match']).toBe(cache.etag);
    expect(requests[1].headers['if-none-match']).toBeUndefined();
    const forceState = await forceCall;
    expect(forceState.phase).toBe('ready');
    expect(forceState.source).toBe('enterprise');
    expect(forceState.knowledge.datasetIds).toEqual(['ds_contract_business']);
    expect(forceState.knowledge.missingDatasetCount).toBe(2);

    const pinned = await service.pinForReview(REVIEW_ID);
    expect(pinned.configVersion).toBe(3);
    expect(pinned.knowledge.datasetIds).toEqual(['ds_contract_business']);
    expect(pinned.knowledge.missingDatasetCount).toBe(2);

    resolveNormal(new Response(null, { status: 304, headers: { etag: cache.etag } }));
    await normalCall;
    await service.whenIdle();
    const after = service.getInternal();
    expect(after.active?.etag).toBe('"cr-3-9876543210fedcba"');
    expect(after.active?.config.knowledge.missingDatasetCount).toBe(2);
  });

  it('normal single-flight reuses the same in-flight request for same userKey+forceAcl', async () => {
    let resolveFetch!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { resolveFetch = resolve; });
    const { service, requests } = await setup({
      cache: cacheFromFixture('config-published-v3-ok'),
      handler: () => pending,
    });
    await service.init();
    const first = service.ensureFresh({ forceAcl: false, reason: 'manual' });
    await waitFor(() => requests.length === 1);
    const second = service.ensureFresh({ forceAcl: false, reason: 'manual' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(requests).toHaveLength(1);
    resolveFetch(fixtureResponse('config-published-v3-ok'));
    await Promise.all([first, second]);
    expect(requests).toHaveLength(1);
  });

  it('pinForReview writes builtin canonical snapshot when unconfigured (no enterprise fields, seed/law recorded)', async () => {
    const { service } = await setup({
      handler: () => fixtureResponse('config-200-data-null-unconfigured'),
    });
    await service.init();
    await service.ensureFresh({ forceAcl: true, reason: 'manual' });
    const snapshot = await service.pinForReview(REVIEW_ID);
    expect(snapshot.source).toBe('builtin');
    expect(snapshot.configVersion).toBeNull();
    expect(snapshot.etag).toBeUndefined();
    expect(snapshot.seedVersion).toBe('2026.12.0');
    expect(snapshot.lawLibrary.id).toBe('prc-contract-law');
    expect(snapshot.lawLibrary.version).toBe('2026.12');
    expect(snapshot.lawLibrary.checksum).toBe('3bc337147ae64da9402e1bc586b6bd34a5e4113b1208f71755c3bea2bb8fe90f');
    expect(snapshot.lawSnapshotSource).toBe('bundled');
    expect(snapshot.config.company.legalName).toBe('');
    expect(snapshot.config.templates).toEqual([]);
    expect(snapshot.config.reviewRules).toEqual([]);
    expect(snapshot.knowledge.datasetIdsEmptySemantics).toBe('none');
    const stored = JSON.parse(await readFile(reviewConfigSnapshotPath(dir, USER_KEY, REVIEW_ID), 'utf8'));
    expect(stored.reviewId).toBe(REVIEW_ID);
    expect(stored.source).toBe('builtin');
    expect(stored.changelog).toBeUndefined();
  });

  it('view state is sanitized: no opaque etag/ticket/rule text/clause text; restricted template summary omits name/version', async () => {
    const forbidden = fixture('template-forbidden').payload;
    const data = publishedData();
    data.templates = [forbidden];
    const { service, platform } = await setup({
      handler: () => jsonResponse(
        { code: 0, data, message: 'SECRET_SERVER_MESSAGE' },
        200,
        { etag: '"cr-3-1a2b3c4d5e6f7081"' },
      ),
    });
    const state = await service.ensureFresh({ forceAcl: true, reason: 'manual' });
    const summary = state.configSummary;
    expect(summary.source).toBe('enterprise');
    expect(summary.configVersion).toBe(3);
    expect(summary.company).toEqual({
      legalName: '辰普森（上海）数字科技有限公司',
      aliases: ['辰普森', '辰普森科技'],
    });
    expect(summary.role).toEqual({ defaultOurRole: 'party_b', negotiationScale: 'balanced' });
    expect(summary.businessLines).toEqual(['bim', 'software', 'procurement']);
    expect(summary.template).toEqual({
      templateId: 'tpl_2026_software_dev',
      templateAccess: 'forbidden',
      lockedCount: 2,
      fillableCount: 2,
    });
    expect('version' in (summary.template ?? {})).toBe(false);
    expect('documentName' in (summary.template ?? {})).toBe(false);
    expect('clauses' in (summary.template ?? {})).toBe(false);
    const serialized = JSON.stringify(state);
    expect(serialized).not.toContain('cr-3-1a2b3c4d5e6f7081');
    expect(serialized).not.toContain('spk_fixture');
    expect(serialized).not.toContain('SECRET_SERVER_MESSAGE');
    expect(serialized).not.toContain('2026 版软件委托开发合同模板');
    expect(serialized).not.toContain('甲方、乙方的全称、统一社会信用代码');
    expect(serialized).not.toContain('大小写金额不一致');
    expect(serialized).not.toContain('合同总价大小写不一致');
    expect(serialized).not.toContain('合同总价为人民币（大写）');
    expect(serialized).not.toContain('"etag"');
    expect(state.active?.etagMatched).toBe(false);
    expect(state.knowledge.datasetIdsEmptySemantics).toBe('none');
    expect(platform.authFailures).toEqual([]);

    const internal = service.getInternal();
    expect(internal.active?.etag).toBe('"cr-3-1a2b3c4d5e6f7081"');
    expect(internal.active?.config.reviewRules[0].title).toBe('大小写金额不一致');
    // 受限模板内部仍保留 version/comparisonEnabled，但不保留 clauses/名称
    expect(internal.active?.config.templates[0].version).toBe('2026.12');
    expect(internal.active?.config.templates[0].clauses).toEqual([]);
    expect(internal.active?.config.templates[0].documentName).toBeUndefined();
    expect(JSON.stringify(internal)).toContain('cr-3-1a2b3c4d5e6f7081');

    // verify through onChange event too: sanitized payload only
    const events: ContractConfigViewState[] = [];
    const unsubscribe = service.onChange((view) => events.push(view));
    await service.ensureFresh({ forceAcl: false, reason: 'manual' });
    unsubscribe();
    expect(events.length).toBeGreaterThan(0);
    expect(JSON.stringify(events)).not.toContain('cr-3-1a2b3c4d5e6f7081');
    expect(JSON.stringify(events)).not.toContain('spk_fixture');
  });

  it('view state carries datasets/missing/empty-binding knowledge semantics without degrading to all datasets', async () => {
    const empty = await setup({
      handler: () => fixtureResponse('config-knowledge-empty-binding'),
    });
    const emptyState = await empty.service.ensureFresh({ forceAcl: true, reason: 'manual' });
    expect(emptyState.knowledge).toEqual({
      datasetIds: [],
      datasets: [],
      missingDatasetCount: 0,
      datasetIdsEmptySemantics: 'none',
      topK: 8,
      similarityThreshold: 0.55,
    });

    const missing = await setup({
      handler: () => fixtureResponse('config-datasets-missing-count'),
    });
    const missingState = await missing.service.ensureFresh({ forceAcl: true, reason: 'manual' });
    expect(missingState.knowledge.datasetIds).toEqual(['ds_contract_business']);
    expect(missingState.knowledge.datasets).toEqual([
      { id: 'ds_contract_business', name: '合同商务', docCount: 608 },
    ]);
    expect(missingState.knowledge.missingDatasetCount).toBe(2);
    expect(missingState.knowledge.datasetIdsEmptySemantics).toBe('none');

    const noAccess = await setup({
      handler: () => fixtureResponse('config-knowledge-no-accessible'),
    });
    const noAccessState = await noAccess.service.ensureFresh({ forceAcl: true, reason: 'manual' });
    expect(noAccessState.knowledge.datasetIds).toEqual([]);
    expect(noAccessState.knowledge.missingDatasetCount).toBe(2);
    expect(noAccessState.knowledge.datasetIdsEmptySemantics).toBe('none');
  });

  it('unknown fields/enums in service response are tolerated (rules skipped with diagnostics) and cached', async () => {
    const data = publishedData();
    data.future_top_level = { ok: true };
    data.review_rules.push({
      ...data.review_rules[0],
      id: 'unknown-severity-rule',
      severity: 'blocker',
    });
    const { service, platform } = await setup({
      handler: () => jsonResponse({ code: 0, data }, 200, { etag: '"cr-3-abcdefabcdefabcd"' }),
    });
    const state = await service.ensureFresh({ forceAcl: true, reason: 'manual' });
    expect(state.phase).toBe('ready');
    expect(state.source).toBe('enterprise');
    expect(state.active?.configVersion).toBe(3);
    const internal = service.getInternal();
    expect(internal.active?.config.reviewRules.map((rule) => rule.id)).toEqual(['pay-001']);
    expect(internal.active?.config.diagnostics.map((diag) => diag.code)).toContain('unknown_rule_severity');
    expect(platform.authFailures).toEqual([]);
    // 不把原始信封/票/服务端 message 落盘
    const raw = await readFile(configCachePath(dir, USER_KEY), 'utf8');
    expect(raw).not.toContain('spk_fixture');
    expect(raw).not.toContain('"message"');
    expect(raw).not.toContain('"ok":true');
  });

  it('logged out service does not fetch or expose enterprise cache; init reports auth-required/builtin', async () => {
    const cache = cacheFromFixture('config-published-v3-ok');
    const platform = new FakePlatform();
    platform.token = null;
    const { service, requests } = await setup({
      cache,
      platform,
      handler: () => fixtureResponse('config-published-v3-ok'),
    });
    const state = await service.init();
    expect(state.phase).toBe('auth-required');
    expect(state.source).toBe('builtin');
    expect(state.configSummary.checklistLabel).toBe('通用内置清单');
    const refreshed = await service.ensureFresh({ forceAcl: true, reason: 'login' });
    expect(refreshed.phase).toBe('auth-required');
    expect(requests).toHaveLength(0);
    // 未登录不加载企业缓存（文件仍存在但不展示）
    expect(await readConfigCache(dir, { platformOrigin: ORIGIN, userKey: USER_KEY })).not.toBeNull();
  });

  it('ignores cache from another origin and starts without it', async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-config-service-'));
    const oldOrigin = 'https://old.corp.com';
    const oldKey = contractUserKey(oldOrigin, { platformUserId: 'u-1', email: 'zhang@corp.com' });
    const oldCache = cacheFromFixture('config-published-v3-ok', {
      platformOrigin: oldOrigin,
      userKey: oldKey,
    });
    await writeConfigCache(dir, oldCache);
    const platform = new FakePlatform();
    const requests: RecordedRequest[] = [];
    const service = new ContractConfigService({
      dataDir: dir,
      platform,
      clientVersion: '0.1.7',
      fetchImpl: (async (input, init) => {
        requests.push({ url: String(input), headers: normalizeHeaders(init?.headers) });
        return fixtureResponse('config-published-v3-ok');
      }) as typeof fetch,
      now: () => 1766500000000,
    });
    services.push(service);
    const initState = await service.init();
    expect(initState.active).toBeUndefined();
    expect(initState.source).toBe('builtin');
    const state = await service.ensureFresh({ forceAcl: true, reason: 'manual' });
    expect(state.source).toBe('enterprise');
    expect(requests[0].headers['if-none-match']).toBeUndefined();
    expect(await readConfigCache(dir, { platformOrigin: oldOrigin, userKey: oldKey })).not.toBeNull();
    await clearConfigCache(dir, oldKey);
  });

  it('normal poll is skipped within 60s after a successful check (but manual/force still fetch)', async () => {
    let now = 1766500000000;
    const { service, requests } = await setup({
      now: () => now,
      handler: () => fixtureResponse('config-published-v3-ok'),
    });
    await service.ensureFresh({ forceAcl: true, reason: 'login' });
    expect(requests).toHaveLength(1);
    now += 30_000;
    await service.ensureFresh({ forceAcl: false, reason: 'open' });
    expect(requests).toHaveLength(1);
    now += 31_000;
    await service.ensureFresh({ forceAcl: false, reason: 'open' });
    expect(requests).toHaveLength(2);
    now += 1_000;
    await service.ensureFresh({ forceAcl: true, reason: 'manual' });
    expect(requests).toHaveLength(3);
  });
});

describe('contract config service · transport failure & law library alignment view', () => {
  it('fetch timeout/transport failure is network failure: preserves cache/login, retryable, no auth failure', async () => {
    const cache = cacheFromFixture('config-published-v3-ok');
    const { scheduler, scheduled } = controlledScheduler();
    const { service, platform } = await setup({
      cache,
      scheduleRetry: scheduler,
      requestTimeoutMs: 15,
      handler: (_url, init) => new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      }),
    });
    await service.init();
    const state = await service.ensureFresh({ forceAcl: false, reason: 'manual' });
    expect(state.phase).toBe('stale');
    expect(state.source).toBe('cache');
    expect(state.active?.configVersion).toBe(3);
    expect(state.lastError?.kind).toBe('network');
    expect(state.lastError?.retryable).toBe(true);
    expect(platform.authFailures).toEqual([]);
    expect(platform.token).toBe('spk_fixture');
    expect(await readConfigCache(dir, { platformOrigin: ORIGIN, userKey: USER_KEY })).not.toBeNull();
    expect(scheduled.map((entry) => entry.delay)).toEqual([2000]);
  });

  it('views law library pointer alignment against bundled snapshot (D4 mismatch non-blocking)', async () => {
    const data = publishedData();
    data.law_library = {
      ...data.law_library,
      version: '2026.11',
      checksum: 'a'.repeat(64),
    };
    const { service } = await setup({
      handler: () => jsonResponse({ code: 0, data }, 200, { etag: '"cr-3-7777777777777777"' }),
    });
    const state = await service.ensureFresh({ forceAcl: true, reason: 'manual' });
    expect(state.phase).toBe('ready');
    expect(state.lawLibrary).toEqual({
      configuredId: 'prc-contract-law',
      configuredVersion: '2026.11',
      configuredChecksum: 'a'.repeat(64),
      snapshotId: 'prc-contract-law',
      snapshotVersion: '2026.12',
      snapshotChecksum: '3bc337147ae64da9402e1bc586b6bd34a5e4113b1208f71755c3bea2bb8fe90f',
      snapshotSource: 'bundled',
      versionAligned: false,
      snapshotValid: true,
    });
    // 不对齐仍可用本地有效快照（不阻断 ready）
    expect(state.configSummary.source).toBe('enterprise');
  });

  it('N4: resolveLawSnapshot 注入后视图/pin 反映 platform/cache 快照来源', async () => {
    const data = publishedData();
    const checksum = data.law_library.checksum as string;
    let resolved: { id: string; version: string; checksum: string; source: 'platform' | 'cache' | 'bundled' | 'none' } = {
      id: 'prc-contract-law', version: '2026.12', checksum, source: 'platform',
    };
    const { service } = await setup({
      handler: () => fixtureResponse('config-published-v3-ok'),
      resolveLawSnapshot: () => resolved,
    });
    const state = await service.ensureFresh({ forceAcl: true, reason: 'manual' });
    expect(state.lawLibrary).toMatchObject({
      configuredId: 'prc-contract-law',
      configuredVersion: '2026.12',
      configuredChecksum: checksum,
      snapshotId: 'prc-contract-law',
      snapshotVersion: '2026.12',
      snapshotChecksum: checksum,
      snapshotSource: 'platform',
      versionAligned: true,
      snapshotValid: true,
    });
    const pinned = await service.pinForReview(REVIEW_ID);
    expect(pinned.lawSnapshotSource).toBe('platform');
    expect(pinned.lawLibrary).toEqual({ id: 'prc-contract-law', version: '2026.12', checksum });

    resolved = { id: 'prc-contract-law', version: '2026.12', checksum, source: 'cache' };
    expect(service.getState().lawLibrary.snapshotSource).toBe('cache');
  });

  it('N4b D4 端到端：config pointer 2027.01 + 本地快照 2026.12 → pin 保留配置 pointer，结果/意见书提示+引用标快照版本，设置一致', async () => {
    const bundled = loadBundledLawSnapshot();
    const data = publishedData();
    data.law_library = { ...data.law_library, version: '2027.01', checksum: 'a'.repeat(64) };
    let lawRuntime: ContractLawLibraryRuntime | null = null;
    const lawFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/law-library/')) {
        return jsonResponse({
          code: 409,
          data: {
            reason: 'law_library_version_mismatch',
            current_version: bundled.version,
            current_checksum: bundled.checksum,
          },
        }, 409);
      }
      return jsonResponse({ code: 0, data }, 200, { etag: '"cr-3-7777777777777777"' });
    }) as typeof fetch;
    const { service } = await setup({
      handler: () => jsonResponse({ code: 0, data }, 200, { etag: '"cr-3-7777777777777777"' }),
      resolveLawSnapshot: () => lawRuntime?.resolveSnapshot() ?? null,
    });
    lawRuntime = new ContractLawLibraryRuntime({
      dataDir: dir,
      platform: {
        knowledgeConnection: () => ({ baseUrl: ORIGIN, credential: 'spk_fixture' }),
        handleAuthFailure: () => {},
        contractUserKey: () => USER_KEY,
      },
      fetchImpl: lawFetch,
    });
    const configPointer = { id: 'prc-contract-law', version: '2027.01', checksum: 'a'.repeat(64) };
    const preLaw = await lawRuntime.resolve(configPointer);
    expect(preLaw.versionAligned).toBe(false);
    expect(preLaw.snapshot?.version).toBe('2026.12');
    expect(preLaw.source).toBe('bundled');

    const state = await service.ensureFresh({ forceAcl: true, reason: 'manual' });
    expect(state.lawLibrary).toMatchObject({
      configuredId: 'prc-contract-law',
      configuredVersion: '2027.01',
      configuredChecksum: 'a'.repeat(64),
      snapshotId: 'prc-contract-law',
      snapshotVersion: '2026.12',
      snapshotChecksum: bundled.checksum,
      snapshotSource: 'bundled',
      versionAligned: false,
      snapshotValid: true,
    });

    const pinned = await service.pinForReview(REVIEW_ID);
    // 顶层 lawLibrary 保留配置 pointer（不被已解析的本地快照 2026.12 覆盖）
    expect(pinned.lawLibrary).toEqual(configPointer);
    expect(pinned.lawSnapshotSource).toBe('bundled');

    const seedRule = loadSeed().rules.find((rule) => rule.id === 'gen-001')!;
    const rule: NormalizedReviewRule = {
      id: seedRule.id,
      category: seedRule.category,
      title: seedRule.title,
      severity: seedRule.severity,
      enabled: true,
      checkpoints: [...seedRule.checkpoints],
      tiers: ['must_hold', 'priority', 'concede'],
      defaultTier: seedRule.defaultTier as NormalizedReviewRule['defaultTier'],
      revisions: { ...seedRule.revisions },
      basis: seedRule.basis,
    };
    const snapshot: PinnedConfigSnapshot = {
      ...pinned,
      config: { ...pinned.config, reviewRules: [rule], templates: [], businessLines: [] },
    };
    const text = loadGoldenText('golden-software-01');
    const orchReviewId = 'rv_33333333-3333-4333-8333-333333333333';
    const result = await runContractOrchestrator({
      reviewId: orchReviewId,
      sessionId: 'session-d4',
      userKey: USER_KEY,
      documentPath: 'C:/contracts/a.txt',
      input: { contractType: 'other', myRole: 'party_b', businessLines: [] },
      snapshot: { ...snapshot, reviewId: orchReviewId },
      document: {
        structure: structureFromText(text),
        fileName: 'a.txt',
        kind: 'txt',
        parserVersion: 'doc-struct-v1',
      },
    }, {
      dataDir: dir,
      sendPrompt: async (prompt: string) => {
        const payload = JSON.parse(prompt.slice('/skill:contract_review_group '.length));
        if (payload.group?.category === 'general') {
          const selected = payload.rules?.find((entry: any) => entry.ruleId === 'gen-001');
          const cp = selected?.checkPoints?.[0];
          const clause = payload.clauses?.[0];
          if (selected && cp && clause && Array.isArray(payload.lawHits) && payload.lawHits.length > 0) {
            return JSON.stringify({
              items: [{
                ruleId: 'gen-001',
                checkpointRef: cp.checkpointId,
                quote: clause.text,
                rationale: '总则条款',
                confidence: 0.8,
                lawRefIds: [payload.lawHits[0].refId],
              }],
            });
          }
        }
        return '{"items":[]}';
      },
      law: async ({ pointer, userKey }) => {
        const outcome = await lawRuntime!.resolve(pointer, userKey);
        return {
          snapshot: outcome.snapshot,
          status: outcome.status,
          citationAllowed: outcome.citationAllowed,
          versionAligned: outcome.versionAligned,
        };
      },
      sleep: async () => undefined,
      retryDelayMs: 0,
    });
    expect(result).not.toBeNull();
    expect(result!.lawLibraryVersion).toBe('2026.12');
    expect(result!.lawLibraryStatus).toMatchObject({
      versionAligned: false,
      configVersion: '2027.01',
      configChecksum: 'a'.repeat(64),
      snapshotVersion: '2026.12',
      snapshotChecksum: bundled.checksum,
      snapshotSource: 'bundled',
      snapshotValid: true,
    });
    const withLaw = result!.items.find((item) => item.legalBasisRefs.length > 0);
    expect(withLaw).toBeTruthy();
    expect(withLaw!.legalBasisRefs[0]!.version).toBe('2026.12');

    const built = await buildContractExportDocx('opinion', {
      result: result!,
      decisions: null,
      snapshot,
      timestamp: '2026-12-24T12:00:00.000Z',
    });
    const docText = visibleText(zipText(built.buffer, 'word/document.xml'));
    expect(docText).toContain('快照版本 ≠ 平台版本');
    expect(docText).toContain('v2026.12');
  }, 30000);
});
