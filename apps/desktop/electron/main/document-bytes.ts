import { readFile as fsReadFile, stat as fsStat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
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

export type DocumentPathSource = 'chooser' | 'drop';

export const PREVIEW_EXTENSIONS = ['.pdf', '.docx', '.xlsx', '.txt', '.md', '.csv', '.jpg', '.jpeg', '.png'] as const;
export const DEFAULT_CHOOSE_EXTENSIONS = ['pdf', 'docx', 'xlsx', 'txt', 'md'] as const;
export const MAX_DOCUMENT_BYTES = 40 * 1024 * 1024;

const granted = new Map<string, { source: DocumentPathSource }>();

export function normalizeDocPath(path: string, platform = process.platform): string {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function grantDocumentPath(path: string, source: DocumentPathSource = 'chooser'): void {
  const trimmed = path.trim();
  if (trimmed) granted.set(normalizeDocPath(trimmed), { source });
}

export function getDocumentGrantSource(path: string): DocumentPathSource | null {
  const key = normalizeDocPath(path.trim());
  return key ? granted.get(key)?.source ?? null : null;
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
  const normalized = normalizeDocPath(path);
  if (!normalized) return false;
  if (granted.has(normalized)) return true;
  if (access.inputs?.some((item) => normalizeDocPath(item.path) === normalized)) return true;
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

export function classifyDocumentReadError(
  error: unknown,
  opts: { cloudPath: boolean; statSucceeded: boolean },
): DocumentReadFailure {
  const code = errnoCodeOf(error);
  if (code === 'EACCES' || code === 'EPERM') return readFailure('permission_denied', error);
  if (opts.cloudPath) {
    // OneDrive/Files On-Demand：stat 已成功但 readFile 失败（未水合/提供程序异常），
    // 或 stat 本身就撞到提供程序瞬时错误，统一提示用户把文件设为始终保留/下载后重试。
    if (opts.statSucceeded) return readFailure('cloud_not_local', error);
    if (code === 'ENOENT') return readFailure('missing', error);
    if (code === 'EBUSY' || code === 'EIO' || code === 'EAGAIN' || code === 'ETIMEDOUT' || code === 'UNKNOWN' || !code) {
      return readFailure('cloud_not_local', error);
    }
  }
  if (code === 'ENOENT') return readFailure('missing', error);
  if (code === 'EBUSY') return readFailure('busy', error);
  if (code === 'EIO') return readFailure('io_error', error);
  return readFailure('io_error', error);
}

/**
 * 校验用户意图路径（拖拽）后再授权：只接受已存在、是普通文件、扩展名受支持的路径。
 * 校验失败不写入 grant 表；任意路径未经授权仍然被 readGrantedDocumentBytes 拒绝。
 */
export async function grantDocumentPathFromDrop(path: string): Promise<
  | { ok: true }
  | { ok: false; error: ReturnType<typeof documentPreflightError> }
> {
  const trimmed = typeof path === 'string' ? path.trim() : '';
  if (!trimmed) {
    return { ok: false, error: documentPreflightError({ error: 'missing' }) };
  }
  if (!documentKindOf(trimmed)) {
    return { ok: false, error: documentPreflightError({ error: 'unsupported' }) };
  }
  try {
    const info = await fsStat(trimmed);
    if (!info.isFile()) return { ok: false, error: documentPreflightError({ error: 'missing' }) };
  } catch (error) {
    return { ok: false, error: documentPreflightError(classifyDocumentReadError(error, { cloudPath: false, statSucceeded: false })) };
  }
  grantDocumentPath(trimmed, 'drop');
  return { ok: true };
}

export interface ReadGrantedDocumentBytesDeps {
  stat?: (path: string) => Promise<{ isFile(): boolean; size: number }>;
  readFile?: (path: string) => Promise<Buffer>;
  isCloudPath?: (path: string) => boolean;
  sleep?: (ms: number) => Promise<void>;
  retryDelayMs?: number;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function createReadGrantedDocumentBytes(deps: ReadGrantedDocumentBytesDeps = {}) {
  const stat = deps.stat ?? ((path: string) => fsStat(path) as Promise<{ isFile(): boolean; size: number }>);
  const readFile = deps.readFile ?? ((path: string) => fsReadFile(path) as Promise<Buffer>);
  const cloudCheck = deps.isCloudPath ?? ((path: string) => isCloudDocumentPath(path));
  const sleep = deps.sleep ?? defaultSleep;
  const retryDelayMs = deps.retryDelayMs ?? 150;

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
    let info: { isFile(): boolean; size: number };
    try {
      try {
        info = await stat(path);
      } catch (error) {
        const code = errnoCodeOf(error);
        const transientCloudStat = cloudPath
          && code !== 'EACCES' && code !== 'EPERM' && code !== 'ENOENT';
        if (!transientCloudStat) throw error;
        await sleep(retryDelayMs);
        info = await stat(path);
      }
    } catch (error) {
      return classifyDocumentReadError(error, { cloudPath, statSucceeded: false });
    }
    if (!info.isFile()) return { error: 'missing' };
    if (info.size > maxBytes) return { error: 'too_large' };
    try {
      let buf: Buffer;
      try {
        buf = await readFile(path);
      } catch (error) {
        const code = errnoCodeOf(error);
        const canRetryCloud = cloudPath && code !== 'EACCES' && code !== 'EPERM';
        if (!canRetryCloud) {
          return classifyDocumentReadError(error, { cloudPath, statSucceeded: true });
        }
        // OneDrive/Files On-Demand 短暂唤醒：给提供程序一次机会完成水合。
        await sleep(retryDelayMs);
        try {
          buf = await readFile(path);
        } catch (retryError) {
          return classifyDocumentReadError(retryError, { cloudPath, statSucceeded: true });
        }
      }
      const bytes = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
      return { kind, fileName: basename(path), fileSize: info.size, bytes };
    } catch (error) {
      return classifyDocumentReadError(error, { cloudPath, statSucceeded: true });
    }
  };
}

export const readGrantedDocumentBytes = createReadGrantedDocumentBytes();
