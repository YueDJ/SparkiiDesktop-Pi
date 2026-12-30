import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyArchiveChecksum } from '../../scripts/document-parse-checksum.mjs';
import { resolveRuntimeRoot } from './runtime-layout.js';

export const DOCUMENT_PARSE_ARCHIVE_NAME = 'sparkii-document-parse.7z.exe';

export interface DocumentParsePaths {
  root: string;
  exe: string;
  ready: string;
  models: string;
}

export interface EnsureDocumentParseOptions {
  archivePath?: string | null;
  resourcesPath?: string;
}

export function resolveDocumentParsePaths(env: NodeJS.ProcessEnv = process.env): DocumentParsePaths {
  const root = join(resolveRuntimeRoot(env), 'document-parse');
  return {
    root,
    exe: join(root, 'bin', 'sparkii-document-parse.exe'),
    ready: join(root, 'models', 'baseline', 'READY'),
    models: join(root, 'models'),
  };
}

export const DOCUMENT_PARSE_NOT_READY = '文档解析尚未就绪，请到设置 → 文档解析查看。';
export const DOCUMENT_PARSE_DISK_FULL = '磁盘空间不足，无法准备文档解析。';
export const MIN_DOCUMENT_PARSE_DISK_BYTES = 512 * 1024 ** 2;

/** True when the exe or baseline READY sentinel is missing. */
export function needsDocumentParse(env: NodeJS.ProcessEnv = process.env): boolean {
  const paths = resolveDocumentParsePaths(env);
  return !existsSync(paths.exe) || !existsSync(paths.ready);
}

/**
 * Page rendering only needs the exe/bundled pypdfium2+Pillow runtime, not the
 * OCR model sentinel. Kept separate so missing OCR models never block vision.
 */
export function needsDocumentParseRender(env: NodeJS.ProcessEnv = process.env): boolean {
  const paths = resolveDocumentParsePaths(env);
  return !existsSync(paths.exe);
}

function runtimeDocumentParseDir(): string[] {
  return [
    join(dirname(fileURLToPath(import.meta.url)), '../../runtime/document-parse'),
    join(process.cwd(), 'apps/desktop/runtime/document-parse'),
    join(process.cwd(), 'runtime/document-parse'),
  ];
}

function repoArchiveCandidates(): string[] {
  return runtimeDocumentParseDir().map((dir) => join(dir, DOCUMENT_PARSE_ARCHIVE_NAME));
}

function repoChecksumsCandidates(): string[] {
  return runtimeDocumentParseDir().map((dir) => join(dir, 'checksums.json'));
}

/**
 * Unified resources root: explicit argument > SPARKII_RESOURCES_PATH > Electron process.resourcesPath.
 * Pure Node tests have no process.resourcesPath and simply skip that candidate.
 */
export function resolveResourcesPath(
  env: NodeJS.ProcessEnv = process.env,
  explicit?: string,
): string | undefined {
  if (typeof explicit === 'string' && explicit.length > 0) return explicit;
  if (typeof env.SPARKII_RESOURCES_PATH === 'string' && env.SPARKII_RESOURCES_PATH.length > 0) {
    return env.SPARKII_RESOURCES_PATH;
  }
  const fromProcess = (process as { resourcesPath?: string }).resourcesPath;
  return typeof fromProcess === 'string' && fromProcess.length > 0 ? fromProcess : undefined;
}

export function documentParseArchivePath(
  env: NodeJS.ProcessEnv = process.env,
  resourcesPath?: string,
): string | null {
  const override = env.SPARKII_DOCUMENT_PARSE_ARCHIVE;
  if (override) {
    return existsSync(override) ? override : null;
  }
  const resolvedResources = resolveResourcesPath(env, resourcesPath);
  const candidates = [
    resolvedResources ? join(resolvedResources, 'runtime', 'document-parse', DOCUMENT_PARSE_ARCHIVE_NAME) : undefined,
    ...repoArchiveCandidates(),
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

export function documentParseChecksumsPath(
  env: NodeJS.ProcessEnv = process.env,
  resourcesPath?: string,
): string {
  if (env.SPARKII_DOCUMENT_PARSE_CHECKSUMS) {
    return env.SPARKII_DOCUMENT_PARSE_CHECKSUMS;
  }
  const resolvedResources = resolveResourcesPath(env, resourcesPath);
  const candidates = [
    resolvedResources ? join(resolvedResources, 'runtime', 'document-parse', 'checksums.json') : undefined,
    ...repoChecksumsCandidates(),
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return candidates.find((candidate): candidate is string => Boolean(candidate))
    ?? join(process.cwd(), 'apps/desktop/runtime/document-parse', 'checksums.json');
}

const inflightEnsure = new Map<string, Promise<void>>();

/**
 * Extract the 7z SFX when present. If the archive is missing, skip — do not throw.
 * `document.read` still fails with NOT_READY when nothing was extracted.
 * Concurrent calls for the same destination/archive/checksums share one extraction.
 */
export async function ensureDocumentParse(
  env: NodeJS.ProcessEnv = process.env,
  opts: EnsureDocumentParseOptions = {},
): Promise<void> {
  if (!needsDocumentParse(env)) return;
  const archivePath = opts.archivePath !== undefined
    ? opts.archivePath
    : documentParseArchivePath(env, opts.resourcesPath);
  if (!archivePath || !existsSync(archivePath)) {
    return;
  }
  const dest = resolveDocumentParsePaths(env).root;
  const checksumsPath = documentParseChecksumsPath(env, opts.resourcesPath);
  const key = `${dest}\u0000${archivePath}\u0000${checksumsPath}`;
  const existing = inflightEnsure.get(key);
  if (existing) return existing;
  const run = (async () => {
    await verifyArchiveChecksum(archivePath, checksumsPath);
    mkdirSync(dest, { recursive: true });
    await extractArchive(archivePath, dest);
  })();
  inflightEnsure.set(key, run);
  try {
    await run;
  } finally {
    if (inflightEnsure.get(key) === run) inflightEnsure.delete(key);
  }
}

export async function diskFreeBytes(targetPath?: string, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const probe = targetPath ?? resolveDocumentParsePaths(env).root;
  try {
    const stats = await statfs(probe);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    try {
      const stats = await statfs(dirname(probe));
      return Number(stats.bavail) * Number(stats.bsize);
    } catch {
      return Number.MAX_SAFE_INTEGER;
    }
  }
}

function extractArchive(archivePath: string, dest: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(archivePath, [`-o${dest}`, '-y'], { windowsHide: true });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`document-parse extraction failed with exit code ${code}`));
    });
  });
}
