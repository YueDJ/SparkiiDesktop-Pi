/**
 * 合同审核 P0 · 按用户隔离的平台配置缓存（W1）。
 *
 * 路径：<dataDir>/contract-review/users/<userKey>/config-cache.json
 * - userKey = sha256(platformOrigin + "\n" + (platformUserId || platformEmail || "unknown")).slice(0, 16)
 * - 只存归一化配置 + opaque etag/ACL 缓存，不存原始信封/票。
 * - 原子写（临时文件 + rename）；损坏/旧版本/无关用户或 origin 缓存隔离为 .corrupt-<ts> 并丢弃。
 * - 清除只删 active config-cache.json，不碰 reviews/ 下的 pin 快照。
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { isNormalizedContractConfig } from '../../../shared/contract-review/config/platform-adapter.js';
import type { ConfigCacheFile } from '../../../shared/contract-review/types-config.js';

export const CONFIG_CACHE_VERSION = 3 as const;
const USER_KEY_RE = /^[0-9a-f]{16}$/;

export interface ContractIdentity {
  platformUserId?: string;
  email?: string;
}

/** 只接受 http/https 的纯 origin（scheme + host + port）。 */
export function platformOriginOf(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** 平台账号隔离键（仅哈希前 16 位；不含邮箱/票原文）。 */
export function contractUserKey(platformOrigin: string, identity: ContractIdentity): string {
  const account = identity.platformUserId || identity.email || 'unknown';
  return createHash('sha256')
    .update(`${platformOrigin}\n${account}`, 'utf8')
    .digest('hex')
    .slice(0, 16);
}

export function assertSafeContractUserKey(userKey: string): void {
  if (typeof userKey !== 'string' || !USER_KEY_RE.test(userKey)) {
    throw new Error('无效的合同审核用户标识');
  }
}

/** <dataDir>/contract-review/users/<userKey>，并做路径围栏断言。 */
export function contractUserDir(dataDir: string, userKey: string): string {
  assertSafeContractUserKey(userKey);
  const root = resolve(dataDir, 'contract-review', 'users');
  const dir = resolve(root, userKey);
  if (dir !== root && !dir.startsWith(root + sep)) {
    throw new Error('合同审核缓存路径越界');
  }
  return dir;
}

export function configCachePath(dataDir: string, userKey: string): string {
  return join(contractUserDir(dataDir, userKey), 'config-cache.json');
}

export interface ReadConfigCacheOptions {
  platformOrigin: string;
  userKey: string;
  now?: () => number;
  onCorrupt?: (info: { file: string; reason: string; quarantinedTo?: string }) => void;
}

function corruptStamp(now: () => number): string {
  return new Date(now()).toISOString().replace(/[:.]/g, '-');
}

async function quarantineCache(
  file: string,
  reason: string,
  now: () => number,
  onCorrupt?: ReadConfigCacheOptions['onCorrupt'],
): Promise<void> {
  const stamp = corruptStamp(now);
  let target = file.replace(/config-cache\.json$/, `config-cache.corrupt-${stamp}.json`);
  try {
    await rename(file, target);
  } catch {
    try {
      target = file.replace(/config-cache\.json$/, `config-cache.corrupt-${stamp}-${randomUUID().slice(0, 6)}.json`);
      await rename(file, target);
    } catch {
      target = '';
    }
  }
  onCorrupt?.({ file, reason, ...(target ? { quarantinedTo: target } : {}) });
}

function isCacheFile(value: unknown, expected: { platformOrigin: string; userKey: string }): value is ConfigCacheFile {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  if (rec.cacheVersion !== CONFIG_CACHE_VERSION) return false;
  if (typeof rec.platformOrigin !== 'string' || rec.platformOrigin !== expected.platformOrigin) return false;
  if (typeof rec.userKey !== 'string' || rec.userKey !== expected.userKey) return false;
  if (typeof rec.etag !== 'string') return false;
  if (typeof rec.configVersion !== 'number' || !Number.isInteger(rec.configVersion) || rec.configVersion < 1) return false;
  if (typeof rec.updatedAt !== 'string' || typeof rec.fetchedAt !== 'string' || typeof rec.lastCheckedAt !== 'string') return false;
  if (!isNormalizedContractConfig(rec.config)) return false;
  if (rec.config.configVersion !== rec.configVersion) return false;
  return true;
}

/**
 * 读取当前用户配置缓存。
 * 不存在 → null；解析失败/旧版本/origin 或 userKey 不匹配/schema 失败 → 隔离为 `.corrupt-*` 并返回 null。
 */
export async function readConfigCache(
  dataDir: string,
  opts: ReadConfigCacheOptions,
): Promise<ConfigCacheFile | null> {
  const file = configCachePath(dataDir, opts.userKey);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (code === 'ENOENT') return null;
    opts.onCorrupt?.({ file, reason: 'read_failed' });
    return null;
  }
  const now = opts.now ?? (() => Date.now());
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    await quarantineCache(file, 'invalid_json', now, opts.onCorrupt);
    return null;
  }
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const rec = parsed as Record<string, unknown>;
    if (rec.cacheVersion !== CONFIG_CACHE_VERSION) {
      await quarantineCache(file, 'unsupported_cache_version', now, opts.onCorrupt);
      return null;
    }
    if (rec.platformOrigin !== opts.platformOrigin || rec.userKey !== opts.userKey) {
      await quarantineCache(file, 'identity_mismatch', now, opts.onCorrupt);
      return null;
    }
  }
  if (!isCacheFile(parsed, { platformOrigin: opts.platformOrigin, userKey: opts.userKey })) {
    await quarantineCache(file, 'schema_invalid', now, opts.onCorrupt);
    return null;
  }
  return parsed;
}

function validateCacheForWrite(cache: ConfigCacheFile): void {
  if (!isCacheFile(cache, { platformOrigin: cache.platformOrigin, userKey: cache.userKey })) {
    throw new Error('配置缓存格式无效，拒绝写入');
  }
}

/** 原子写配置缓存：临时文件 + rename；失败不破坏旧文件。 */
export async function writeConfigCache(dataDir: string, cache: ConfigCacheFile): Promise<void> {
  validateCacheForWrite(cache);
  const dir = contractUserDir(dataDir, cache.userKey);
  const file = join(dir, 'config-cache.json');
  await mkdir(dir, { recursive: true });
  const temp = join(dir, `config-cache.json.tmp-${process.pid}-${randomUUID()}`);
  try {
    await writeFile(temp, JSON.stringify(cache), 'utf8');
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** 清除 active 配置缓存（status:none / data:null / 401 / 112 / 换号 / 登出）。保留 reviews pin 快照。 */
export async function clearConfigCache(dataDir: string, userKey: string): Promise<void> {
  const file = configCachePath(dataDir, userKey);
  await rm(file, { force: true }).catch(() => undefined);
}

/** 审核 pin 快照路径：<dataDir>/contract-review/users/<userKey>/reviews/<reviewId>/config-snapshot.json。 */
export function reviewConfigSnapshotPath(dataDir: string, userKey: string, reviewId: string): string {
  const reviewIdRe = /^rv_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  if (!reviewIdRe.test(reviewId)) throw new Error('无效的审核标识');
  const reviewsRoot = resolve(contractUserDir(dataDir, userKey), 'reviews');
  const reviewDir = resolve(reviewsRoot, reviewId);
  if (!reviewDir.startsWith(reviewsRoot + sep)) throw new Error('审核路径越界');
  return join(reviewDir, 'config-snapshot.json');
}
