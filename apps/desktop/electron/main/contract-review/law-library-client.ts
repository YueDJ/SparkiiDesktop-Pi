/**
 * 平台法规库快照客户端（W3 唯一 owner，N6；contract §8 / spec §3.5.1）。
 *
 * - GET {base_url}/api/v1/client/contract-review/law-library/{id}[?version=<v>]
 *   spk_ 鉴权；强 ETag 不透明；If-None-Match 304 空体；
 * - 200 校验 id/version/checksum/entries 统一 checksum 后原子写
 *   <dataDir>/contract-review/users/<userKey>/law-library/<id>/<version>-<checksum短>.json；
 * - 错误语义：401/112 走会话失效（不删缓存/内置）、403 保留、404/409 用本地有效快照
 *   并返回 mismatch/current_version/current_checksum、5xx/网络保留缓存并可重试；
 *   仅无任何有效快照才禁引用；离线内置快照兜底；
 * - D4：配置 pointer version > 本地快照 version 时给更新提示（唯一允许按 YYYY.MM 比较处）；
 * - 依赖注入 fetch/session/fs/根目录，可单测，不读写全局用户目录。
 */
import { promises as nodeFs } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import type { LawLibraryStatus } from '../../../shared/contract-review/domain.js';
import {
  LawSnapshotValidationError,
  loadBundledLawSnapshot,
  validateLawSnapshot,
  type ValidatedLawSnapshot,
} from '../../../shared/contract-review/law/snapshot.js';
import type { PinnedLawLibraryRef } from '../../../shared/contract-review/types-config.js';

export interface LawLibraryFs {
  readdir(path: string): Promise<string[]>;
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  writeFile(path: string, data: string, encoding: 'utf8'): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  mkdir(path: string, options: { recursive: true }): Promise<unknown>;
  unlink(path: string): Promise<void>;
}

const defaultFs: LawLibraryFs = {
  readdir: (path) => nodeFs.readdir(path),
  readFile: (path, encoding) => nodeFs.readFile(path, encoding),
  writeFile: (path, data, encoding) => nodeFs.writeFile(path, data, encoding),
  rename: (oldPath, newPath) => nodeFs.rename(oldPath, newPath),
  mkdir: (path, options) => nodeFs.mkdir(path, options),
  unlink: (path) => nodeFs.unlink(path),
};

export interface LawLibraryPointerInput {
  id?: string;
  version?: string;
  checksum?: string;
}

export type LawLibraryErrorKind =
  | 'auth'
  | 'forbidden'
  | 'not_found'
  | 'version_mismatch'
  | 'server'
  | 'network'
  | 'invalid'
  | 'none';

export interface LawLibraryClientError {
  kind: LawLibraryErrorKind;
  status?: number;
  retryable: boolean;
  message: string;
  currentVersion?: string;
  currentChecksum?: string;
}

export interface LawLibraryClientOptions {
  baseUrl: string;
  /** spk_ token（字符串或 provider；不落盘/不打日志） */
  token: string | (() => string | null | Promise<string | null>);
  userKey: string;
  /** 数据根目录；缓存路径 = <dataDir>/contract-review/users/<userKey>/law-library/<id>/<version>-<checksum短>.json */
  dataDir: string;
  fetchImpl?: typeof fetch;
  fs?: LawLibraryFs;
  now?: () => number;
  /** 内置离线快照；undefined = 使用打包 library.json（校验失败 fail loud）；null = 禁用内置兜底（测试用） */
  bundledSnapshot?: ValidatedLawSnapshot | null;
  onAuthFailure?: (reason: 'unauthorized' | 'expired' | 'revoked') => void | Promise<void>;
  /** 网络/5xx 尝试次数（默认 1；测试可注入 >1 + sleep 验证重试） */
  maxAttempts?: number;
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  etag?: string;
  timeoutMs?: number;
  log?: (level: 'info' | 'warn' | 'error', message: string, context?: Record<string, unknown>) => void;
}

export interface LawLibraryClientResult {
  snapshot: ValidatedLawSnapshot | null;
  source: 'platform' | 'cache' | 'bundled' | 'none';
  snapshotValid: boolean;
  versionAligned: boolean;
  mismatch: boolean;
  citationAllowed: boolean;
  configVersion: string | null;
  configChecksum?: string;
  updateAvailable: boolean;
  updateHint?: string;
  mismatchInfo?: { currentVersion?: string; currentChecksum?: string };
  error?: LawLibraryClientError;
  etag?: string;
  etagMatched?: boolean;
  cachedPath?: string;
  status: LawLibraryStatus;
}

const VERSION_RE = /^(\d{4})\.(\d{2})$/;

/** 仅 D4 更新提示允许按 YYYY.MM 比较大小；无效格式返回 null。 */
export function compareLawVersions(a: string, b: string): number | null {
  const ma = VERSION_RE.exec(a);
  const mb = VERSION_RE.exec(b);
  if (!ma || !mb) return null;
  const va = Number(ma[1]) * 100 + Number(ma[2]);
  const vb = Number(mb[1]) * 100 + Number(mb[2]);
  return va === vb ? 0 : va > vb ? 1 : -1;
}

export function isLawVersionHigher(candidate: string, baseline: string): boolean {
  return compareLawVersions(candidate, baseline) === 1;
}

const SAFE_CACHE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const LAW_CHECKSUM_RE = /^[0-9a-f]{64}$/;

function assertSafeCacheSegment(label: string, value: unknown, maxLength: number): asserts value is string {
  if (typeof value !== 'string'
    || value.length === 0
    || value.length > maxLength
    || value.includes('..')
    || !SAFE_CACHE_SEGMENT.test(value)) {
    throw new Error(`不安全的法规库缓存${label}`);
  }
}

/** N4 路径围栏：id/version/checksum/userKey 必须是安全单段，且解析结果落在 users/<userKey>/ 内。 */
export function lawCacheDir(dataDir: string, userKey: string, id: string): string {
  assertSafeCacheSegment('用户标识', userKey, 64);
  assertSafeCacheSegment('标识', id, 128);
  const usersRoot = resolve(join(dataDir, 'contract-review', 'users'));
  const userDir = resolve(join(dataDir, 'contract-review', 'users', userKey));
  if (userDir === usersRoot || !userDir.startsWith(usersRoot + sep)) {
    throw new Error('法规库缓存路径越界');
  }
  const dir = join(dataDir, 'contract-review', 'users', userKey, 'law-library', id);
  const resolvedDir = resolve(dir);
  if (!resolvedDir.startsWith(userDir + sep)) {
    throw new Error('法规库缓存路径越界');
  }
  return dir;
}

export function lawCacheFilePath(
  dataDir: string,
  userKey: string,
  id: string,
  version: string,
  checksum: string,
): string {
  assertSafeCacheSegment('版本', version, 64);
  if (typeof checksum !== 'string' || !LAW_CHECKSUM_RE.test(checksum)) {
    throw new Error('不安全的法规库缓存校验和');
  }
  const dir = lawCacheDir(dataDir, userKey, id);
  const file = join(dir, `${version}-${checksum.slice(0, 16)}.json`);
  const resolvedDir = resolve(dir);
  if (!resolve(file).startsWith(resolvedDir + sep)) {
    throw new Error('法规库缓存路径越界');
  }
  return file;
}

function serializeSnapshot(snapshot: ValidatedLawSnapshot): string {
  return JSON.stringify({
    id: snapshot.id,
    version: snapshot.version,
    ...(snapshot.updatedAt ? { updated_at: snapshot.updatedAt } : {}),
    checksum: snapshot.checksum,
    entry_count: snapshot.entryCount,
    entries: snapshot.entries,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function matchesPointer(snapshot: ValidatedLawSnapshot, pointer: LawLibraryPointerInput): boolean {
  if (pointer.id && snapshot.id !== pointer.id) return false;
  if (pointer.version && snapshot.version !== pointer.version) return false;
  if (pointer.checksum && snapshot.checksum !== pointer.checksum) return false;
  return true;
}

function pointerHasConstraint(pointer: LawLibraryPointerInput): boolean {
  return Boolean(pointer.id || pointer.version || pointer.checksum);
}

function buildStatus(
  result: Pick<LawLibraryClientResult, 'snapshot' | 'source' | 'snapshotValid' | 'versionAligned' | 'configVersion' | 'configChecksum'>,
  pointer: LawLibraryPointerInput,
): LawLibraryStatus {
  return {
    versionAligned: result.versionAligned,
    snapshotValid: result.snapshotValid,
    configVersion: result.configVersion,
    ...(result.configChecksum ? { configChecksum: result.configChecksum } : {}),
    snapshotId: result.snapshot?.id ?? pointer.id ?? '',
    snapshotVersion: result.snapshot?.version ?? '',
    ...(result.snapshot ? { snapshotChecksum: result.snapshot.checksum } : {}),
    snapshotSource: result.source,
  };
}

interface LocalSnapshots {
  cache: Array<{ snapshot: ValidatedLawSnapshot; path: string }>;
  bundled: { snapshot: ValidatedLawSnapshot; source: 'bundled' } | null;
}

async function loadLocalSnapshots(
  pointer: LawLibraryPointerInput,
  options: LawLibraryClientOptions,
  fs: LawLibraryFs,
): Promise<LocalSnapshots> {
  const id = pointer.id ?? 'prc-contract-law';
  const dir = lawCacheDir(options.dataDir, options.userKey, id);
  const cache: Array<{ snapshot: ValidatedLawSnapshot; path: string }> = [];
  let files: string[] = [];
  try {
    files = await fs.readdir(dir);
  } catch {
    files = [];
  }
  const jsonFiles = files.filter((name) => name.endsWith('.json') && !name.includes('.tmp')).sort().reverse();
  for (const name of jsonFiles) {
    const path = join(dir, name);
    try {
      const rawText = await fs.readFile(path, 'utf8');
      const parsed = JSON.parse(rawText) as unknown;
      const validation = validateLawSnapshot(parsed, pointer.id ? { expectedId: pointer.id } : undefined);
      if (validation.valid && validation.snapshot) {
        cache.push({ snapshot: validation.snapshot, path });
      }
    } catch {
      // 无效/损坏缓存文件忽略（自身校验失败不可用）
    }
  }
  let bundled: LocalSnapshots['bundled'] = null;
  if (options.bundledSnapshot === null) {
    bundled = null;
  } else {
    const snapshot = options.bundledSnapshot ?? loadBundledLawSnapshot();
    if (!pointer.id || snapshot.id === pointer.id) {
      bundled = { snapshot, source: 'bundled' };
    }
  }
  return { cache, bundled };
}

interface PickedLocal {
  snapshot: ValidatedLawSnapshot;
  source: 'cache' | 'bundled';
  path?: string;
  aligned: boolean;
}

function pickAlignedLocal(local: LocalSnapshots, pointer: LawLibraryPointerInput): PickedLocal | null {
  const cacheMatch = local.cache.find((entry) => matchesPointer(entry.snapshot, pointer));
  if (cacheMatch) {
    return { snapshot: cacheMatch.snapshot, source: 'cache', path: cacheMatch.path, aligned: true };
  }
  if (local.bundled && matchesPointer(local.bundled.snapshot, pointer)) {
    return { snapshot: local.bundled.snapshot, source: 'bundled', aligned: true };
  }
  return null;
}

function pickAnyLocal(local: LocalSnapshots, pointer: LawLibraryPointerInput): PickedLocal | null {
  const aligned = pickAlignedLocal(local, pointer);
  if (aligned) return aligned;
  if (local.cache.length > 0) {
    const first = local.cache[0]!;
    return { snapshot: first.snapshot, source: 'cache', path: first.path, aligned: false };
  }
  if (local.bundled) {
    return { snapshot: local.bundled.snapshot, source: 'bundled', aligned: false };
  }
  return null;
}

function pickCacheFirst(local: LocalSnapshots, pointer: LawLibraryPointerInput): PickedLocal | null {
  const alignedCache = local.cache.find((entry) => matchesPointer(entry.snapshot, pointer));
  if (alignedCache) {
    return { snapshot: alignedCache.snapshot, source: 'cache', path: alignedCache.path, aligned: true };
  }
  if (local.cache.length > 0) {
    const first = local.cache[0]!;
    const aligned = matchesPointer(first.snapshot, pointer);
    return { snapshot: first.snapshot, source: 'cache', path: first.path, aligned };
  }
  if (local.bundled) {
    const aligned = matchesPointer(local.bundled.snapshot, pointer);
    return { snapshot: local.bundled.snapshot, source: 'bundled', aligned };
  }
  return null;
}

function makeResultFromLocal(
  picked: PickedLocal | null,
  pointer: LawLibraryPointerInput,
  error: LawLibraryClientError | undefined,
  extra: {
    forceMismatch?: boolean;
    mismatchInfo?: { currentVersion?: string; currentChecksum?: string };
    etagMatched?: boolean;
    etag?: string;
  } = {},
): LawLibraryClientResult {
  const configVersion = pointer.version ?? null;
  const configChecksum = pointer.checksum;
  const mismatchInfo = extra.mismatchInfo;
  if (!picked) {
    const updateTarget = mismatchInfo?.currentVersion;
    const updateAvailable = Boolean(
      updateTarget && pointer.version && isLawVersionHigher(updateTarget, pointer.version),
    );
    const result: LawLibraryClientResult = {
      snapshot: null,
      source: 'none',
      snapshotValid: false,
      versionAligned: false,
      mismatch: pointerHasConstraint(pointer) || Boolean(extra.forceMismatch),
      citationAllowed: false,
      configVersion,
      ...(configChecksum ? { configChecksum } : {}),
      updateAvailable,
      ...(updateAvailable && updateTarget && pointer.version
        ? { updateHint: `法规库有新版本快照可更新（平台 ${updateTarget}，本地无有效快照）` }
        : {}),
      ...(mismatchInfo ? { mismatchInfo } : {}),
      ...(error ? { error } : {}),
      ...(extra.etagMatched !== undefined ? { etagMatched: extra.etagMatched } : {}),
      ...(extra.etag ? { etag: extra.etag } : {}),
      status: buildStatus({
        snapshot: null, source: 'none', snapshotValid: false, versionAligned: false,
        configVersion, ...(configChecksum ? { configChecksum } : {}),
      }, pointer),
    };
    return result;
  }

  const versionAligned = picked.aligned && !extra.forceMismatch;
  const mismatch = versionAligned ? false : pointerHasConstraint(pointer) || extra.forceMismatch === true;
  const snapshotVersion = picked.snapshot.version;
  const targetVersion = mismatchInfo?.currentVersion ?? pointer.version;
  const updateAvailable = Boolean(targetVersion && isLawVersionHigher(targetVersion, snapshotVersion));
  const result: LawLibraryClientResult = {
    snapshot: picked.snapshot,
    source: picked.source,
    snapshotValid: true,
    versionAligned,
    mismatch,
    citationAllowed: true,
    configVersion,
    ...(configChecksum ? { configChecksum } : {}),
    updateAvailable,
    ...(updateAvailable && targetVersion
      ? { updateHint: `法规库有新版本快照可更新（平台/配置 ${targetVersion}，本地快照 ${snapshotVersion}）` }
      : {}),
    ...(mismatchInfo ? { mismatchInfo } : {}),
    ...(error ? { error } : {}),
    ...(extra.etagMatched !== undefined ? { etagMatched: extra.etagMatched } : {}),
    ...(extra.etag ? { etag: extra.etag } : {}),
    ...(picked.path ? { cachedPath: picked.path } : {}),
    status: buildStatus({
      snapshot: picked.snapshot,
      source: picked.source,
      snapshotValid: true,
      versionAligned,
      configVersion,
      ...(configChecksum ? { configChecksum } : {}),
    }, pointer),
  };
  return result;
}

async function atomicWrite(fs: LawLibraryFs, path: string, content: string): Promise<void> {
  await fs.mkdir(dirname(path), { recursive: true });
  const temp = `${path}.tmp`;
  await fs.writeFile(temp, content, 'utf8');
  await fs.rename(temp, path);
}

function parseCurrentInfo(data: unknown): { currentVersion?: string; currentChecksum?: string } {
  if (!isRecord(data)) return {};
  const currentVersion = data.current_version ?? data.currentVersion;
  const currentChecksum = data.current_checksum ?? data.currentChecksum;
  return {
    ...(typeof currentVersion === 'string' ? { currentVersion } : {}),
    ...(typeof currentChecksum === 'string' ? { currentChecksum } : {}),
  };
}

function invalidCachePointerResult(
  pointer: LawLibraryPointerInput,
  message: string,
): LawLibraryClientResult {
  const configVersion = pointer.version ?? null;
  const configChecksum = pointer.checksum;
  const error: LawLibraryClientError = { kind: 'invalid', retryable: false, message };
  return {
    snapshot: null,
    source: 'none',
    snapshotValid: false,
    versionAligned: false,
    mismatch: true,
    citationAllowed: false,
    configVersion,
    ...(configChecksum ? { configChecksum } : {}),
    updateAvailable: false,
    error,
    status: buildStatus({
      snapshot: null,
      source: 'none',
      snapshotValid: false,
      versionAligned: false,
      configVersion,
      ...(configChecksum ? { configChecksum } : {}),
    }, pointer),
  };
}

export class LawLibraryClient {
  private readonly options: LawLibraryClientOptions;
  private readonly fs: LawLibraryFs;
  private readonly fetchImpl: typeof fetch;
  private readonly etagByKey = new Map<string, string>();

  constructor(options: LawLibraryClientOptions) {
    this.options = options;
    this.fs = options.fs ?? defaultFs;
    this.fetchImpl = options.fetchImpl ?? fetch;
    if (options.etag) this.etagByKey.set('', options.etag);
  }

  private async getToken(): Promise<string> {
    if (typeof this.options.token === 'function') {
      const value = await this.options.token();
      return value ?? '';
    }
    return this.options.token ?? '';
  }

  private async callAuth(reason: 'unauthorized' | 'expired' | 'revoked'): Promise<void> {
    if (!this.options.onAuthFailure) return;
    try {
      await this.options.onAuthFailure(reason);
    } catch {
      // 会话失效回调异常不阻断快照回退
    }
  }

  private getEtag(key: string): string | undefined {
    return this.etagByKey.get(key) ?? this.etagByKey.get('');
  }

  private setEtag(key: string, etag: string | undefined): void {
    if (etag) {
      this.etagByKey.set(key, etag);
      this.etagByKey.set('', etag);
    }
  }

  async resolve(pointerInput: PinnedLawLibraryRef | LawLibraryPointerInput = {}): Promise<LawLibraryClientResult> {
    const pointer: LawLibraryPointerInput = {
      id: pointerInput.id,
      version: pointerInput.version,
      checksum: pointerInput.checksum,
    };
    // N4：恶意/非法指针（../、绝对路径等）在触碰 fs/网络前直接拒绝。
    try {
      lawCacheDir(this.options.dataDir, this.options.userKey, pointer.id ?? 'prc-contract-law');
      if (pointer.version !== undefined) assertSafeCacheSegment('版本', pointer.version, 64);
      if (pointer.checksum !== undefined && !LAW_CHECKSUM_RE.test(pointer.checksum)) {
        throw new Error('不安全的法规库缓存校验和');
      }
    } catch (error) {
      return invalidCachePointerResult(
        pointer,
        error instanceof Error ? error.message : '法规库缓存路径无效，已拒绝访问',
      );
    }
    const local = await loadLocalSnapshots(pointer, this.options, this.fs);
    const maxAttempts = Math.max(1, this.options.maxAttempts ?? 1);
    const retryDelayMs = this.options.retryDelayMs ?? 0;
    const sleep = this.options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const id = pointer.id ?? 'prc-contract-law';
    const baseUrl = this.options.baseUrl.replace(/\/+$/, '');
    const query = pointer.version ? `?version=${encodeURIComponent(pointer.version)}` : '';
    const url = `${baseUrl}/api/v1/client/contract-review/law-library/${encodeURIComponent(id)}${query}`;
    const token = await this.getToken();
    const etagKey = `${id}|${pointer.version ?? ''}`;
    const ifNoneMatch = this.getEtag(etagKey);
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(ifNoneMatch ? { 'If-None-Match': ifNoneMatch } : {}),
    };

    let lastError: LawLibraryClientError | null = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let response: Response | null = null;
      let networkError: string | null = null;
      try {
        const controller = typeof AbortController !== 'undefined' && this.options.timeoutMs
          ? new AbortController()
          : null;
        const timer = controller && this.options.timeoutMs
          ? setTimeout(() => controller.abort(), this.options.timeoutMs)
          : null;
        try {
          response = await this.fetchImpl(url, {
            method: 'GET',
            headers,
            ...(controller ? { signal: controller.signal } : {}),
          });
        } finally {
          if (timer) clearTimeout(timer);
        }
      } catch (error) {
        networkError = error instanceof Error ? error.message : String(error);
      }

      if (networkError || !response) {
        lastError = { kind: 'network', retryable: true, message: `法规库快照请求失败：${networkError ?? 'network error'}` };
        if (attempt < maxAttempts) {
          if (retryDelayMs > 0) await sleep(retryDelayMs);
          continue;
        }
        return makeResultFromLocal(pickAnyLocal(local, pointer), pointer, lastError);
      }

      const status = response.status;
      const etag = response.headers?.get?.('etag') ?? undefined;
      if (status === 304) {
        const picked = pickCacheFirst(local, pointer);
        this.setEtag(etagKey, etag ?? ifNoneMatch);
        return makeResultFromLocal(picked, pointer, undefined, {
          etagMatched: true,
          ...(etag ? { etag } : {}),
        });
      }

      let rawText = '';
      try {
        rawText = typeof response.text === 'function' ? await response.text() : '';
      } catch {
        rawText = '';
      }
      let body: unknown = null;
      let bodyInvalid = false;
      if (rawText.trim().length > 0) {
        try {
          body = JSON.parse(rawText) as unknown;
        } catch {
          bodyInvalid = true;
        }
      }

      // 非 JSON 5xx 也按 server 处理；200 非 JSON → invalid
      if (status >= 500) {
        lastError = { kind: 'server', status, retryable: true, message: `法规库服务暂不可用（HTTP ${status}）` };
        if (attempt < maxAttempts) {
          if (retryDelayMs > 0) await sleep(retryDelayMs);
          continue;
        }
        return makeResultFromLocal(pickAnyLocal(local, pointer), pointer, lastError);
      }
      if (status === 401) {
        const reason = isRecord(body) && isRecord(body.data) && body.data.reason === 'expired'
          ? 'expired'
          : isRecord(body) && isRecord(body.data) && body.data.reason === 'revoked'
            ? 'revoked'
            : 'unauthorized';
        await this.callAuth(reason);
        lastError = { kind: 'auth', status, retryable: false, message: '登录已失效，无法更新法规库快照（将使用本地有效快照）' };
        return makeResultFromLocal(pickAnyLocal(local, pointer), pointer, lastError);
      }
      if (status === 403) {
        lastError = { kind: 'forbidden', status, retryable: false, message: '法规库快照访问被禁用（将使用本地有效快照）' };
        return makeResultFromLocal(pickAnyLocal(local, pointer), pointer, lastError);
      }
      if (status === 404) {
        lastError = { kind: 'not_found', status, retryable: false, message: '平台未找到该法规库快照（将使用本地有效快照）' };
        const picked = pickAnyLocal(local, pointer);
        return makeResultFromLocal(picked, pointer, lastError, { forceMismatch: Boolean(picked) });
      }
      if (status === 409) {
        const mismatchInfo = parseCurrentInfo(isRecord(body) ? (isRecord(body.data) ? body.data : body) : undefined);
        lastError = {
          kind: 'version_mismatch',
          status,
          retryable: false,
          message: '平台法规库版本与配置指针不一致（将使用本地有效快照）',
          ...mismatchInfo,
        };
        const picked = pickAnyLocal(local, pointer);
        return makeResultFromLocal(picked, pointer, lastError, { forceMismatch: true, mismatchInfo });
      }
      if (status !== 200) {
        lastError = { kind: 'invalid', status, retryable: false, message: `法规库快照响应异常（HTTP ${status}）` };
        return makeResultFromLocal(pickAnyLocal(local, pointer), pointer, lastError);
      }
      if (bodyInvalid) {
        lastError = { kind: 'network', status, retryable: true, message: '法规库快照响应不是合法 JSON' };
        if (attempt < maxAttempts) {
          if (retryDelayMs > 0) await sleep(retryDelayMs);
          continue;
        }
        return makeResultFromLocal(pickAnyLocal(local, pointer), pointer, lastError);
      }

      // HTTP 200 JSON 信封
      let data: unknown = body;
      if (isRecord(body) && typeof body.code === 'number' && body.code !== 0) {
        const code = body.code;
        const reason = isRecord(body.data) && typeof body.data.reason === 'string' ? body.data.reason : undefined;
        if (code === 401) {
          await this.callAuth('unauthorized');
          lastError = { kind: 'auth', status, retryable: false, message: '登录已失效，无法更新法规库快照（将使用本地有效快照）' };
          return makeResultFromLocal(pickAnyLocal(local, pointer), pointer, lastError);
        }
        if (code === 112) {
          const authReason = reason === 'revoked' ? 'revoked' : reason === 'expired' ? 'expired' : 'expired';
          await this.callAuth(authReason);
          lastError = { kind: 'auth', status, retryable: false, message: '平台会话已过期/被吊销（将使用本地有效快照）' };
          return makeResultFromLocal(pickAnyLocal(local, pointer), pointer, lastError);
        }
        if (code === 403) {
          lastError = { kind: 'forbidden', status, retryable: false, message: '法规库快照访问被禁用（将使用本地有效快照）' };
          return makeResultFromLocal(pickAnyLocal(local, pointer), pointer, lastError);
        }
        if (code === 404) {
          lastError = { kind: 'not_found', status, retryable: false, message: '平台未找到该法规库快照（将使用本地有效快照）' };
          const picked = pickAnyLocal(local, pointer);
          return makeResultFromLocal(picked, pointer, lastError, { forceMismatch: Boolean(picked) });
        }
        if (code === 409) {
          const mismatchInfo = parseCurrentInfo(body.data);
          lastError = {
            kind: 'version_mismatch',
            status,
            retryable: false,
            message: '平台法规库版本与配置指针不一致（将使用本地有效快照）',
            ...mismatchInfo,
          };
          const picked = pickAnyLocal(local, pointer);
          return makeResultFromLocal(picked, pointer, lastError, { forceMismatch: true, mismatchInfo });
        }
        if (code >= 500) {
          lastError = { kind: 'server', status, retryable: true, message: `法规库服务暂不可用（code ${code}）` };
          if (attempt < maxAttempts) {
            if (retryDelayMs > 0) await sleep(retryDelayMs);
            continue;
          }
          return makeResultFromLocal(pickAnyLocal(local, pointer), pointer, lastError);
        }
        lastError = { kind: 'invalid', status, retryable: false, message: `法规库快照响应异常（code ${code}）` };
        return makeResultFromLocal(pickAnyLocal(local, pointer), pointer, lastError);
      }
      if (isRecord(body) && typeof body.code === 'number' && body.code === 0) {
        data = body.data;
      }
      if (data === null || data === undefined || !isRecord(data)) {
        lastError = { kind: 'invalid', status, retryable: false, message: '法规库快照响应缺少 data' };
        return makeResultFromLocal(pickAnyLocal(local, pointer), pointer, lastError);
      }

      const validation = validateLawSnapshot(data, pointer.id ? { expectedId: pointer.id } : undefined);
      if (!validation.valid || !validation.snapshot) {
        lastError = {
          kind: 'invalid',
          status,
          retryable: false,
          message: `法规库快照校验失败：${validation.errors.slice(0, 3).join('; ')}`,
        };
        return makeResultFromLocal(pickAnyLocal(local, pointer), pointer, lastError);
      }
      const snapshot = validation.snapshot;
      let cachePath: string;
      try {
        cachePath = lawCacheFilePath(this.options.dataDir, this.options.userKey, snapshot.id, snapshot.version, snapshot.checksum);
      } catch (error) {
        return invalidCachePointerResult(
          pointer,
          error instanceof Error ? error.message : '法规库缓存路径无效，已拒绝写入',
        );
      }
      try {
        await atomicWrite(this.fs, cachePath, serializeSnapshot(snapshot));
      } catch (error) {
        this.options.log?.('warn', 'law snapshot cache write failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      this.setEtag(etagKey, etag);
      const versionAligned = matchesPointer(snapshot, pointer);
      const mismatch = !versionAligned;
      const configVersion = pointer.version ?? null;
      const configChecksum = pointer.checksum;
      const targetVersion = pointer.version;
      const updateAvailable = Boolean(targetVersion && isLawVersionHigher(targetVersion, snapshot.version));
      const result: LawLibraryClientResult = {
        snapshot,
        source: 'platform',
        snapshotValid: true,
        versionAligned,
        mismatch,
        citationAllowed: true,
        configVersion,
        ...(configChecksum ? { configChecksum } : {}),
        updateAvailable,
        ...(updateAvailable && targetVersion
          ? { updateHint: `法规库有新版本快照可更新（配置 ${targetVersion}，本地快照 ${snapshot.version}）` }
          : {}),
        ...(etag ? { etag } : {}),
        cachedPath: cachePath,
        status: buildStatus({
          snapshot,
          source: 'platform',
          snapshotValid: true,
          versionAligned,
          configVersion,
          ...(configChecksum ? { configChecksum } : {}),
        }, pointer),
      };
      return result;
    }

    // 理论不可达（循环内均 return/continue）
    return makeResultFromLocal(
      pickAnyLocal(local, pointer),
      pointer,
      lastError ?? { kind: 'network', retryable: true, message: '法规库快照请求失败' },
    );
  }
}

/** 便捷函数入口；每次调用新建 client（需要保持 ETag/内存缓存时复用 LawLibraryClient 实例）。 */
export function resolveLawLibrary(
  pointer: LawLibraryPointerInput,
  options: LawLibraryClientOptions,
): Promise<LawLibraryClientResult> {
  return new LawLibraryClient(options).resolve(pointer);
}

export { LawSnapshotValidationError };
