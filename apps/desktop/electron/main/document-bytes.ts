import {
  lstat as fsLstat,
  readFile as fsReadFile,
  realpath as fsRealpath,
  stat as fsStat,
} from 'node:fs/promises';
import { basename, extname, resolve } from 'node:path';
import { isPathInside } from './workspace.js';
import {
  documentPreflightError,
  type DocumentReadFailure,
  type DocumentReadErrorKind,
} from '../../shared/contract-review/document-errors.js';

export type DocumentKind = 'pdf' | 'docx' | 'xlsx' | 'txt' | 'image';

export type ReadDocumentBytesResult =
  | { kind: DocumentKind; fileName: string; fileSize: number; bytes: ArrayBuffer }
  | DocumentReadFailure;

export type DocumentPathSource = 'chooser' | 'drop' | 'review';

export const PREVIEW_EXTENSIONS = ['.pdf', '.docx', '.xlsx', '.txt', '.md', '.csv', '.jpg', '.jpeg', '.png'] as const;
export const DEFAULT_CHOOSE_EXTENSIONS = ['pdf', 'docx', 'xlsx', 'txt', 'md'] as const;
export const MAX_DOCUMENT_BYTES = 40 * 1024 * 1024;
/** 仅 drop 授权带 30 分钟 TTL；chooser/review（主进程已在合法 owner 校验后恢复）保持原进程内有效语义。 */
export const DOCUMENT_GRANT_TTL_MS = 30 * 60 * 1000;
export const MAX_DOCUMENT_PATH_LENGTH = 4096;
const MAX_GRANTED_PATHS = 64;
/** OneDrive/Files On-Demand 短暂唤醒重试：3 次退避，总等待约 1.1s，不长时间卡住 IPC。 */
export const DEFAULT_DOCUMENT_READ_RETRY_DELAYS_MS = [150, 350, 600] as const;

interface GrantRecord {
  source: DocumentPathSource;
  expiresAt: number;
  canonicalPath?: string;
}

const granted = new Map<string, GrantRecord>();

export function normalizeDocPath(path: string, platform = process.platform): string {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function lookupKeys(path: string): string[] {
  const raw = typeof path === 'string' ? path.trim() : '';
  if (!raw) return [];
  const keys = new Set<string>();
  keys.add(normalizeDocPath(raw));
  try {
    keys.add(normalizeDocPath(resolve(raw)));
  } catch { /* malformed path: raw key still works for exact matches */ }
  return [...keys];
}

function pruneExpiredGrants(now = Date.now()): void {
  for (const [key, record] of granted) {
    if (record.expiresAt <= now) granted.delete(key);
  }
  while (granted.size > MAX_GRANTED_PATHS) {
    const oldest = granted.keys().next();
    if (oldest.done) break;
    granted.delete(oldest.value);
  }
}

export function grantDocumentPath(
  path: string,
  source: DocumentPathSource = 'chooser',
  opts?: { ttlMs?: number; canonicalPath?: string },
): void {
  const trimmed = typeof path === 'string' ? path.trim() : '';
  if (!trimmed) return;
  const now = Date.now();
  const expiresAt = source === 'drop' ? now + (opts?.ttlMs ?? DOCUMENT_GRANT_TTL_MS) : Number.POSITIVE_INFINITY;
  const record: GrantRecord = {
    source,
    expiresAt,
    ...(opts?.canonicalPath ? { canonicalPath: opts.canonicalPath } : {}),
  };
  const keys = new Set<string>(lookupKeys(trimmed));
  if (opts?.canonicalPath) {
    for (const key of lookupKeys(opts.canonicalPath)) keys.add(key);
  }
  for (const key of keys) {
    granted.delete(key);
    granted.set(key, record);
  }
  pruneExpiredGrants(now);
}

function findGrantRecord(path: string): GrantRecord | null {
  const now = Date.now();
  for (const key of lookupKeys(path)) {
    const record = granted.get(key);
    if (!record) continue;
    if (record.expiresAt <= now) {
      granted.delete(key);
      continue;
    }
    return record;
  }
  return null;
}

export function getDocumentGrantSource(path: string): DocumentPathSource | null {
  return findGrantRecord(path)?.source ?? null;
}

export function resetGrantedDocumentPaths(): void {
  granted.clear();
}

export function documentKindOf(path: string): DocumentKind | null {
  let ext = extname(path).toLowerCase();
  if (!ext) {
    const base = basename(path).toLowerCase();
    if (base.startsWith('.')) ext = base;
  }
  if (ext === '.pdf') return 'pdf';
  if (ext === '.docx') return 'docx';
  // 招标文件常见报价表是 Excel：与 pdf/docx 同样允许走解析通道（document.read 主线
  // 的 executeDocumentRead 已支持 xlsx），否则拖入 .xlsx 会停在 'unsupported'。
  if (ext === '.xlsx') return 'xlsx';
  if (ext === '.txt' || ext === '.md' || ext === '.csv') return 'txt';
  if (ext === '.jpg' || ext === '.jpeg' || ext === '.png') return 'image';
  return null;
}

export function isDocumentPathAllowed(
  path: string,
  access: { inputs?: { path: string }[]; workspacePath?: string | null },
): boolean {
  const keys = lookupKeys(path);
  if (keys.length === 0) return false;
  const now = Date.now();
  for (const key of keys) {
    const record = granted.get(key);
    if (!record) continue;
    if (record.expiresAt <= now) {
      granted.delete(key);
      continue;
    }
    return true;
  }
  if (access.inputs?.some((item) => {
    const inputKeys = new Set(lookupKeys(item.path));
    return keys.some((key) => inputKeys.has(key));
  })) return true;
  if (access.workspacePath && isPathInside(access.workspacePath, path)) return true;
  return false;
}

function errnoCodeOf(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && code.trim() ? code.trim() : undefined;
}

function errnoNumberOf(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const errno = (error as { errno?: unknown }).errno;
  return typeof errno === 'number' && Number.isFinite(errno) ? errno : undefined;
}

function readFailure(
  error: DocumentReadErrorKind,
  original?: unknown,
): DocumentReadFailure {
  const code = errnoCodeOf(original);
  const errno = errnoNumberOf(original);
  return {
    error,
    ...(code ? { code } : {}),
    ...(errno !== undefined ? { errno } : {}),
  };
}

/** OneDrive / Files On-Demand 路径判定：环境变量根目录优先，其次常见目录名。 */
export function isCloudDocumentPath(
  path: string,
  env: NodeJS.ProcessEnv = process.env,
  platform = process.platform,
): boolean {
  if (!path) return false;
  const normalized = normalizeDocPath(path, platform);
  const roots = [env.OneDrive, env.OneDriveCommercial, env.OneDriveConsumer]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .map((value) => normalizeDocPath(value.trim(), platform));
  for (const root of roots) {
    if (normalized === root || normalized.startsWith(`${root}/`)) return true;
  }
  const slashed = path.replace(/\\/g, '/');
  return /(^|\/)(onedrive|onedrive - [^/]+|sharepoint)(\/|$)/i.test(slashed);
}

const cloudTransientCodes = new Set(['EBUSY', 'EIO', 'EAGAIN', 'ETIMEDOUT', 'UNKNOWN']);
const cloudRetryBlockedCodes = new Set(['EACCES', 'EPERM', 'ENOENT', 'ENOTDIR']);

function isRetryableCloudError(error: unknown): boolean {
  const code = errnoCodeOf(error);
  if (!code) return true;
  if (cloudRetryBlockedCodes.has(code)) return false;
  return cloudTransientCodes.has(code) || !/^E[A-Z0-9]+$/.test(code);
}

export function classifyDocumentReadError(
  error: unknown,
  opts: { cloudPath: boolean; statSucceeded: boolean },
): DocumentReadFailure {
  const code = errnoCodeOf(error);
  if (code === 'EACCES' || code === 'EPERM') return readFailure('permission_denied', error);
  if (code === 'ENOENT' || code === 'ENOTDIR') return readFailure('missing', error);
  if (opts.cloudPath) {
    // OneDrive/Files On-Demand：stat 已成功但 readFile 失败（未水合/提供程序异常），
    // 或 stat 本身就撞到提供程序瞬时错误，统一提示用户把文件设为始终保留/下载后重试。
    if (opts.statSucceeded) return readFailure('cloud_not_local', error);
    if (cloudTransientCodes.has(code ?? '') || !code) return readFailure('cloud_not_local', error);
  }
  if (code === 'EBUSY') return readFailure('busy', error);
  if (code === 'EIO') return readFailure('io_error', error);
  return readFailure('io_error', error);
}

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

/** 拖拽路径的纯格式校验：拒绝 UNC/设备路径、相对路径、尾随点/空格、控制字符与超长路径。 */
export function isUnsafeDroppedPath(rawPath: string): boolean {
  if (typeof rawPath !== 'string' || !rawPath) return true;
  if (rawPath.length > MAX_DOCUMENT_PATH_LENGTH) return true;
  if (rawPath !== rawPath.trim()) return true;
  if (/[\u0000-\u001f\u007f]/.test(rawPath)) return true;
  if (/[\\/]$/.test(rawPath)) return true;
  // UNC / 设备命名空间（\\server\share、\\?\C:\、\\.\pipe 等）。
  if (rawPath.startsWith('\\\\') || rawPath.startsWith('//')) return true;
  if (/^[A-Za-z]:[\\/]/.test(rawPath)) {
    const segments = rawPath.slice(2).split(/[\\/]+/).filter(Boolean);
    if (segments.some((segment) => segment.endsWith('.') || segment.endsWith(' '))) return true;
    if (segments.some((segment) => WINDOWS_RESERVED_NAME.test(segment))) return true;
    return false;
  }
  if (rawPath.startsWith('/') && !rawPath.startsWith('//')) {
    const segments = rawPath.split('/').filter(Boolean);
    if (segments.some((segment) => segment.endsWith('.') || segment.endsWith(' '))) return true;
    return false;
  }
  return true;
}

export interface DroppedDocumentGranterDeps {
  lstat?: (path: string) => Promise<{ isFile(): boolean; isSymbolicLink(): boolean }>;
  realpath?: (path: string) => Promise<string>;
  isCloudPath?: (path: string) => boolean;
}

/**
 * 校验用户意图路径（拖拽）后再授权：只接受本地绝对路径、存在、非 symlink、普通文件且扩展名受支持；
 * 拒绝 UNC/设备路径与不安全的路径形态。校验失败不写入 grant 表。
 */
export function createDroppedDocumentGranter(deps: DroppedDocumentGranterDeps = {}) {
  const lstat = deps.lstat ?? ((path: string) => fsLstat(path));
  const realpath = deps.realpath ?? ((path: string) => fsRealpath(path));
  const cloudCheck = deps.isCloudPath ?? ((path: string) => isCloudDocumentPath(path));

  return async function grantDocumentPathFromDropWithDeps(path: string): Promise<
    | { ok: true; path: string }
    | { ok: false; error: ReturnType<typeof documentPreflightError> }
  > {
    const raw = typeof path === 'string' ? path : '';
    if (!raw) return { ok: false, error: documentPreflightError({ error: 'missing' }) };
    if (isUnsafeDroppedPath(raw)) {
      return { ok: false, error: documentPreflightError({ error: 'denied' }) };
    }
    if (!documentKindOf(raw)) {
      return { ok: false, error: documentPreflightError({ error: 'unsupported' }) };
    }
    const resolved = resolve(raw);
    let info: { isFile(): boolean; isSymbolicLink(): boolean };
    try {
      info = await lstat(resolved);
    } catch (error) {
      return {
        ok: false,
        error: documentPreflightError(classifyDocumentReadError(error, { cloudPath: cloudCheck(raw), statSucceeded: false })),
      };
    }
    if (info.isSymbolicLink()) {
      return { ok: false, error: documentPreflightError({ error: 'denied' }) };
    }
    if (!info.isFile()) {
      return { ok: false, error: documentPreflightError({ error: 'not_file' }) };
    }
    let real: string;
    try {
      real = await realpath(resolved);
    } catch (error) {
      return {
        ok: false,
        error: documentPreflightError(classifyDocumentReadError(error, { cloudPath: cloudCheck(raw), statSucceeded: false })),
      };
    }
    if (normalizeDocPath(real) !== normalizeDocPath(resolved)) {
      // 路径中任一组件是 symlink/junction/短名别名：拒绝，避免扩展名校验与实际读取目标不一致。
      return { ok: false, error: documentPreflightError({ error: 'denied' }) };
    }
    let realInfo: { isFile(): boolean; isSymbolicLink(): boolean };
    try {
      realInfo = await lstat(real);
    } catch (error) {
      return {
        ok: false,
        error: documentPreflightError(classifyDocumentReadError(error, { cloudPath: cloudCheck(real), statSucceeded: false })),
      };
    }
    if (realInfo.isSymbolicLink()) {
      return { ok: false, error: documentPreflightError({ error: 'denied' }) };
    }
    if (!realInfo.isFile()) {
      return { ok: false, error: documentPreflightError({ error: 'not_file' }) };
    }
    grantDocumentPath(real, 'drop', { canonicalPath: real });
    return { ok: true, path: real };
  };
}

export const grantDocumentPathFromDrop = createDroppedDocumentGranter();

export interface ReadGrantedDocumentBytesDeps {
  stat?: (path: string) => Promise<{ isFile(): boolean; size: number }>;
  readFile?: (path: string) => Promise<Buffer>;
  lstat?: (path: string) => Promise<{ isFile(): boolean; isSymbolicLink(): boolean }>;
  realpath?: (path: string) => Promise<string>;
  isCloudPath?: (path: string) => boolean;
  sleep?: (ms: number) => Promise<void>;
  retryDelayMs?: number;
  retryDelaysMs?: readonly number[];
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function createReadGrantedDocumentBytes(deps: ReadGrantedDocumentBytesDeps = {}) {
  const stat = deps.stat ?? ((path: string) => fsStat(path) as Promise<{ isFile(): boolean; size: number }>);
  const readFile = deps.readFile ?? ((path: string) => fsReadFile(path) as Promise<Buffer>);
  const lstat = deps.lstat ?? ((path: string) => fsLstat(path) as Promise<{ isFile(): boolean; isSymbolicLink(): boolean }>);
  const realpath = deps.realpath ?? ((path: string) => fsRealpath(path));
  const cloudCheck = deps.isCloudPath ?? ((path: string) => isCloudDocumentPath(path));
  const sleep = deps.sleep ?? defaultSleep;
  const retryDelays = deps.retryDelaysMs
    ?? (deps.retryDelayMs !== undefined
      ? [deps.retryDelayMs, deps.retryDelayMs]
      : [...DEFAULT_DOCUMENT_READ_RETRY_DELAYS_MS]);

  const withCloudRetry = async <T>(op: () => Promise<T>, cloudPath: boolean): Promise<T> => {
    let lastError: unknown;
    for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
      try {
        return await op();
      } catch (error) {
        lastError = error;
        if (!cloudPath || !isRetryableCloudError(error) || attempt >= retryDelays.length) throw error;
        const delay = Math.max(0, Number(retryDelays[attempt]) || 0);
        if (delay > 0) await sleep(delay);
      }
    }
    throw lastError;
  };

  return async function readGrantedDocumentBytesWithDeps(
    path: string,
    access: { inputs?: { path: string }[]; workspacePath?: string | null },
    opts?: { maxBytes?: number },
  ): Promise<ReadDocumentBytesResult> {
    const kind = documentKindOf(path);
    if (!kind) return { error: 'unsupported' };
    if (!isDocumentPathAllowed(path, access)) return { error: 'denied' };
    const maxBytes = opts?.maxBytes ?? MAX_DOCUMENT_BYTES;
    const cloudPath = cloudCheck(path);
    const grantRecord = findGrantRecord(path);
    if (grantRecord?.canonicalPath) {
      // drop 授权绑定 canonical realpath：读取前复核实际路径未变成 symlink/别名（防 symlink+.. 与 TOCTOU）。
      try {
        const linkInfo = await lstat(path);
        if (linkInfo.isSymbolicLink()) return { error: 'denied' };
        const actual = await realpath(path);
        if (normalizeDocPath(actual) !== normalizeDocPath(grantRecord.canonicalPath)) return { error: 'denied' };
      } catch (error) {
        return classifyDocumentReadError(error, { cloudPath, statSucceeded: false });
      }
    }
    let info: { isFile(): boolean; size: number };
    try {
      info = await withCloudRetry(() => stat(path), cloudPath);
    } catch (error) {
      return classifyDocumentReadError(error, { cloudPath, statSucceeded: false });
    }
    if (!info.isFile()) return { error: 'not_file' };
    if (info.size > maxBytes) return { error: 'too_large' };
    try {
      const buf = await withCloudRetry(() => readFile(path), cloudPath);
      const bytes = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
      return { kind, fileName: basename(path), fileSize: info.size, bytes };
    } catch (error) {
      return classifyDocumentReadError(error, { cloudPath, statSucceeded: true });
    }
  };
}

export const readGrantedDocumentBytes = createReadGrantedDocumentBytes();
