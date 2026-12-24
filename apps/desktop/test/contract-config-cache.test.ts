import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { removeTempTree } from './support/remove-temp-tree.js';
import {
  clearConfigCache,
  configCachePath,
  contractUserKey,
  contractUserDir,
  platformOriginOf,
  readConfigCache,
  reviewConfigSnapshotPath,
  writeConfigCache,
} from '../electron/main/contract-review/config-cache.js';
import { adaptContractConfig } from '../shared/contract-review/config/platform-adapter.js';
import type { ConfigCacheFile } from '../shared/contract-review/types-config.js';

const FIXTURE_DIR = join(__dirname, 'fixtures', 'contract-review', 'config');
const RAW_FIXTURE = JSON.parse(readFileSync(join(FIXTURE_DIR, 'config-published-v3-ok.json'), 'utf8'));

const ORIGIN = 'https://rag.corp.com';
const USER_A = contractUserKey(ORIGIN, { platformUserId: 'u-a', email: 'a@corp.com' });
const USER_B = contractUserKey(ORIGIN, { platformUserId: 'u-b', email: 'b@corp.com' });
const REVIEW_ID = 'rv_11111111-1111-4111-8111-111111111111';

let dir = '';
afterEach(async () => {
  await removeTempTree(dir);
  dir = '';
});

function cacheFile(overrides: Partial<ConfigCacheFile> = {}): ConfigCacheFile {
  return {
    cacheVersion: 3,
    platformOrigin: ORIGIN,
    userKey: USER_A,
    etag: '"cr-3-1a2b3c4d5e6f7081"',
    configVersion: 3,
    updatedAt: '2026-12-22T16:40:12+08:00',
    fetchedAt: '2026-12-24T10:00:00.000Z',
    lastCheckedAt: '2026-12-24T10:00:00.000Z',
    config: adaptContractConfig(RAW_FIXTURE.response.body.data),
    ...overrides,
  };
}

describe('contract config cache (per-user isolation, atomic write, corruption quarantine)', () => {
  it('derives the documented 16-hex userKey from platform origin + user identity', () => {
    const expected = createHash('sha256')
      .update(`${ORIGIN}\nu-a`, 'utf8')
      .digest('hex')
      .slice(0, 16);
    expect(USER_A).toBe(expected);
    expect(USER_A).toMatch(/^[0-9a-f]{16}$/);
    expect(contractUserKey(ORIGIN, { platformUserId: 'u-a', email: 'other@corp.com' })).toBe(expected);
    expect(contractUserKey(ORIGIN, { email: 'a@corp.com' })).not.toBe(expected);
    expect(contractUserKey(ORIGIN, {})).toBe(
      createHash('sha256').update(`${ORIGIN}\nunknown`, 'utf8').digest('hex').slice(0, 16),
    );
    expect(USER_B).not.toBe(USER_A);
    expect(platformOriginOf('https://rag.corp.com/path?x=1')).toBe('https://rag.corp.com');
    expect(platformOriginOf('http://10.0.0.1:8080/x')).toBe('http://10.0.0.1:8080');
    expect(platformOriginOf('ftp://rag.corp.com')).toBeNull();
    expect(platformOriginOf('https://user:pass@rag.corp.com')).toBeNull();
    expect(platformOriginOf('')).toBeNull();
  });

  it('writes and reads a cache file containing only normalized config + opaque etag (no raw envelope/ticket)', async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-cache-'));
    const cache = cacheFile();
    await writeConfigCache(dir, cache);
    const file = configCachePath(dir, USER_A);
    expect(file).toContain(join('contract-review', 'users', USER_A, 'config-cache.json'));
    const raw = await readFile(file, 'utf8');
    expect(raw).not.toContain('spk_');
    expect(raw).not.toContain('"message":"success"');
    expect(raw).not.toContain('config_version');
    expect(raw).not.toContain('review_rules');
    const parsed = JSON.parse(raw);
    expect(parsed.cacheVersion).toBe(3);
    expect(parsed.platformOrigin).toBe(ORIGIN);
    expect(parsed.userKey).toBe(USER_A);
    expect(parsed.etag).toBe('"cr-3-1a2b3c4d5e6f7081"');
    expect(parsed.configVersion).toBe(3);

    const loaded = await readConfigCache(dir, { platformOrigin: ORIGIN, userKey: USER_A });
    expect(loaded).toEqual(cache);
    expect(loaded?.config.knowledge.datasetIdsEmptySemantics).toBe('none');
    expect(loaded?.etag).toBe('"cr-3-1a2b3c4d5e6f7081"');
  });

  it('overwrites atomically and leaves no temp files behind', async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-cache-'));
    await writeConfigCache(dir, cacheFile());
    const updated = cacheFile({
      etag: '"cr-4-aaaaaaaaaaaaaaaa"',
      configVersion: 4,
      config: { ...cacheFile().config, configVersion: 4 },
      lastCheckedAt: '2026-12-24T11:00:00.000Z',
    });
    await writeConfigCache(dir, updated);
    const files = await readdir(contractUserDir(dir, USER_A));
    expect(files).toEqual(['config-cache.json']);
    const loaded = await readConfigCache(dir, { platformOrigin: ORIGIN, userKey: USER_A });
    expect(loaded?.configVersion).toBe(4);
    expect(loaded?.etag).toBe('"cr-4-aaaaaaaaaaaaaaaa"');
  });

  it('quarantines corrupted JSON as config-cache.corrupt-* and returns null', async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-cache-'));
    const file = configCachePath(dir, USER_A);
    await mkdir(contractUserDir(dir, USER_A), { recursive: true });
    await writeFile(file, '{not-json', 'utf8');
    const onCorrupt = vi.fn();
    const loaded = await readConfigCache(dir, {
      platformOrigin: ORIGIN,
      userKey: USER_A,
      onCorrupt,
      now: () => 1766000000000,
    });
    expect(loaded).toBeNull();
    expect(onCorrupt).toHaveBeenCalledWith(expect.objectContaining({ reason: 'invalid_json' }));
    const files = await readdir(contractUserDir(dir, USER_A));
    expect(files.some((name) => name.startsWith('config-cache.corrupt-'))).toBe(true);
    expect(files).not.toContain('config-cache.json');
  });

  it('discards old cacheVersion, schema-invalid, unrelated-user and wrong-origin caches', async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-cache-'));
    const file = configCachePath(dir, USER_A);
    await mkdir(contractUserDir(dir, USER_A), { recursive: true });

    await writeFile(file, JSON.stringify({ ...cacheFile(), cacheVersion: 2 }), 'utf8');
    const onOld = vi.fn();
    expect(await readConfigCache(dir, { platformOrigin: ORIGIN, userKey: USER_A, onCorrupt: onOld })).toBeNull();
    expect(onOld).toHaveBeenCalledWith(expect.objectContaining({ reason: 'unsupported_cache_version' }));

    await writeFile(file, JSON.stringify(cacheFile()), 'utf8');
    const onOrigin = vi.fn();
    expect(await readConfigCache(dir, {
      platformOrigin: 'https://other.corp.com',
      userKey: USER_A,
      onCorrupt: onOrigin,
    })).toBeNull();
    expect(onOrigin).toHaveBeenCalledWith(expect.objectContaining({ reason: 'identity_mismatch' }));

    await writeFile(file, JSON.stringify({
      ...cacheFile(),
      config: { ...cacheFile().config, knowledge: { ...cacheFile().config.knowledge, datasetIdsEmptySemantics: 'all' } },
    }), 'utf8');
    const onSchema = vi.fn();
    expect(await readConfigCache(dir, { platformOrigin: ORIGIN, userKey: USER_A, onCorrupt: onSchema })).toBeNull();
    expect(onSchema).toHaveBeenCalledWith(expect.objectContaining({ reason: 'schema_invalid' }));

    // file was quarantined each time; final dir has no active cache
    const files = await readdir(contractUserDir(dir, USER_A));
    expect(files).not.toContain('config-cache.json');
  });

  it('isolates users by directory and clears only active cache while keeping reviews snapshots', async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-cache-'));
    const cacheA = cacheFile();
    const cacheB = cacheFile({ userKey: USER_B, etag: '"cr-3-bbbbbbbbbbbbbbbb"' });
    await writeConfigCache(dir, cacheA);
    await writeConfigCache(dir, cacheB);
    const snapshotPath = reviewConfigSnapshotPath(dir, USER_A, REVIEW_ID);
    await mkdir(join(snapshotPath, '..'), { recursive: true });
    await writeFile(snapshotPath, JSON.stringify({ schemaVersion: 1, reviewId: REVIEW_ID }), 'utf8');

    expect(contractUserDir(dir, USER_A)).not.toBe(contractUserDir(dir, USER_B));
    await clearConfigCache(dir, USER_A);
    expect(await readConfigCache(dir, { platformOrigin: ORIGIN, userKey: USER_A })).toBeNull();
    expect(await readConfigCache(dir, { platformOrigin: ORIGIN, userKey: USER_B })).not.toBeNull();
    expect(JSON.parse(await readFile(snapshotPath, 'utf8')).reviewId).toBe(REVIEW_ID);
  });

  it('enforces path safety for userKey/reviewId and rejects mismatched cache configVersion', async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-cache-'));
    expect(() => configCachePath(dir, '../evil')).toThrow(/用户标识/);
    expect(() => configCachePath(dir, 'alice')).toThrow(/用户标识/);
    expect(() => reviewConfigSnapshotPath(dir, USER_A, '../../escape')).toThrow(/审核标识/);
    expect(() => reviewConfigSnapshotPath(dir, USER_A, 'rv_notuuid')).toThrow(/审核标识/);

    const mismatch = cacheFile({
      configVersion: 4,
      config: { ...cacheFile().config, configVersion: 3 },
    });
    await expect(writeConfigCache(dir, mismatch)).rejects.toThrow(/缓存格式无效/);
    await expect(writeConfigCache(dir, { ...cacheFile(), userKey: 'not-hex' })).rejects.toThrow();
  });
});
