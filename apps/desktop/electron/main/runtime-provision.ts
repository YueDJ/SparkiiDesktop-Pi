import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  needsProvision,
  needsSearchTools,
  resolveRuntimeToolsDir,
  resolveRuntimePaths,
  resolveSearchToolPaths,
  SEARCH_TOOL_FILENAMES,
} from './runtime-layout.js';
import { ensureDocumentParse } from './document-parse-layout.js';

export interface EnsureRuntimeOptions {
  archivePath?: string | null;
  env?: NodeJS.ProcessEnv;
  toolsDir?: string | null;
  resourcesPath?: string;
  /** Compatibility wrapper only: default false (document-parse is lazy/extracted on demand). */
  includeDocumentParse?: boolean;
  signal?: AbortSignal;
  deps?: RuntimeProvisionDeps;
}

export interface RuntimeProvisionDeps {
  extract?: (archivePath: string, dest: string, signal?: AbortSignal) => Promise<void>;
}

function abortError(): Error {
  const error = new Error('runtime provisioning aborted');
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

export function runtimeArchivePath(
  env: NodeJS.ProcessEnv = process.env,
  resourcesPath?: string,
): string | null {
  const candidates = [
    env.SPARKII_RUNTIME_ARCHIVE,
    resourcesPath ? join(resourcesPath, 'runtime', 'portable-git.7z.exe') : undefined,
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

export function runtimeToolsPath(
  env: NodeJS.ProcessEnv = process.env,
  resourcesPath?: string,
): string | null {
  const candidates = [
    env.SPARKII_RUNTIME_TOOLS_DIR,
    resourcesPath ? join(resourcesPath, 'runtime', 'tools') : undefined,
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

const searchToolsInflight = new Map<string, Promise<void>>();
const portableGitInflight = new Map<string, Promise<void>>();

/** Copy the small search-tool pair first, independently of Portable Git. Single-flight per root. */
export async function ensureSearchTools(
  env: NodeJS.ProcessEnv = process.env,
  toolsDir?: string | null,
  opts: { signal?: AbortSignal } = {},
): Promise<void> {
  throwIfAborted(opts.signal);
  if (!needsSearchTools(env)) return;
  if (!toolsDir || !existsSync(toolsDir)) return;
  const root = resolveRuntimePaths(env).root;
  const existing = searchToolsInflight.get(root);
  if (existing) return existing;
  const run = (async () => {
    throwIfAborted(opts.signal);
    const runtimeToolsDir = resolveRuntimeToolsDir(env);
    const missing = SEARCH_TOOL_FILENAMES.filter((filename) => !existsSync(join(toolsDir, filename)));
    if (missing.length > 0) {
      throw new Error(`search tools missing from ${toolsDir}: ${missing.join(', ')}`);
    }
    mkdirSync(runtimeToolsDir, { recursive: true });
    for (const filename of SEARCH_TOOL_FILENAMES) {
      throwIfAborted(opts.signal);
      copyFileSync(join(toolsDir, filename), join(runtimeToolsDir, filename));
    }
  })();
  searchToolsInflight.set(root, run);
  try {
    await run;
  } finally {
    if (searchToolsInflight.get(root) === run) searchToolsInflight.delete(root);
  }
}

/** Extract only Portable Git; independent from search tools and document-parse. Single-flight per root. */
export async function ensurePortableGit(opts: EnsureRuntimeOptions = {}): Promise<void> {
  const env = opts.env ?? process.env;
  throwIfAborted(opts.signal);
  if (!needsProvision(env)) return;
  const root = resolveRuntimePaths(env).root;
  const existing = portableGitInflight.get(root);
  if (existing) return existing;
  const run = (async () => {
    throwIfAborted(opts.signal);
    const archivePath = opts.archivePath ?? runtimeArchivePath(env, opts.resourcesPath);
    if (!archivePath || !existsSync(archivePath)) return;
    const extract = opts.deps?.extract ?? extractRuntimeArchive;
    await extract(archivePath, resolveRuntimePaths(env).portableGitDir, opts.signal);
  })();
  portableGitInflight.set(root, run);
  try {
    await run;
  } finally {
    if (portableGitInflight.get(root) === run) portableGitInflight.delete(root);
  }
}

export async function ensureRuntime(opts: EnsureRuntimeOptions = {}): Promise<void> {
  const env = opts.env ?? process.env;
  throwIfAborted(opts.signal);
  await ensurePortableGit(opts);
  await ensureSearchTools(env, opts.toolsDir, { signal: opts.signal });
  if (opts.includeDocumentParse === true) {
    try {
      await ensureDocumentParse(env, { resourcesPath: opts.resourcesPath });
    } catch {
      // Missing or failed document-parse must never block Portable Git.
    }
  }
}

export interface RuntimeVerification {
  root: string;
  bashPath: string;
  gitPath: string;
  fdPath: string;
  rgPath: string;
  ready: boolean;
  bashVersion: string | null;
  gitVersion: string | null;
  fdReady: boolean;
  rgReady: boolean;
  fdVersion: string | null;
  rgVersion: string | null;
  error: string | null;
}

const verifiedByRoot = new Map<string, RuntimeVerification>();

function baseVerification(
  env: NodeJS.ProcessEnv,
  overrides: Partial<RuntimeVerification> = {},
): RuntimeVerification {
  const paths = resolveRuntimePaths(env);
  const searchPaths = resolveSearchToolPaths(env);
  return {
    root: paths.root,
    bashPath: paths.bashPath,
    gitPath: paths.gitPath,
    fdPath: searchPaths.fdPath,
    rgPath: searchPaths.rgPath,
    ready: false,
    bashVersion: null,
    gitVersion: null,
    fdReady: existsSync(searchPaths.fdPath),
    rgReady: existsSync(searchPaths.rgPath),
    fdVersion: null,
    rgVersion: null,
    error: null,
    ...overrides,
  };
}

/**
 * Non-spawning diagnostics snapshot. Only a real successful verifyRuntime() updates
 * the cached ready/versions; while runtime files exist but verification is pending we
 * return a complete RuntimeVerification-shaped pending result.
 */
export function getCachedRuntimeVerification(env: NodeJS.ProcessEnv = process.env): RuntimeVerification {
  const paths = resolveRuntimePaths(env);
  const runtimePresent = existsSync(paths.bashPath) && existsSync(paths.gitPath);
  if (!runtimePresent) {
    verifiedByRoot.delete(paths.root);
    return baseVerification(env, { ready: false, error: 'runtime not provisioned' });
  }
  const cached = verifiedByRoot.get(paths.root);
  if (cached?.ready) return { ...cached };
  return baseVerification(env, { ready: false, error: 'runtime verify pending' });
}

export async function verifyRuntime(env: NodeJS.ProcessEnv = process.env): Promise<RuntimeVerification> {
  const paths = resolveRuntimePaths(env);
  const searchPaths = resolveSearchToolPaths(env);
  const fdReady = existsSync(searchPaths.fdPath);
  const rgReady = existsSync(searchPaths.rgPath);
  const ready = existsSync(paths.bashPath) && existsSync(paths.gitPath);
  if (!ready) {
    verifiedByRoot.delete(paths.root);
    return baseVerification(env, { ready: false, error: 'runtime not provisioned' });
  }
  const [bashVersion, gitVersion, fdVersion, rgVersion] = await Promise.all([
    capture(paths.bashPath, ['--version']),
    capture(paths.bashPath, ['-c', 'git --version']),
    fdReady ? capture(searchPaths.fdPath, ['--version']) : Promise.resolve(null),
    rgReady ? capture(searchPaths.rgPath, ['--version']) : Promise.resolve(null),
  ]);
  const result: RuntimeVerification = baseVerification(env, {
    ready: true,
    bashVersion,
    gitVersion,
    fdReady,
    rgReady,
    fdVersion,
    rgVersion,
    error: null,
  });
  verifiedByRoot.set(paths.root, result);
  return result;
}

function capture(command: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { windowsHide: true });
    let output = '';
    child.stdout?.on('data', (d: Buffer) => { output += d.toString(); });
    child.stderr?.on('data', (d: Buffer) => { output += d.toString(); });
    child.on('error', () => resolve(null));
    child.on('close', () => resolve(output.trim() || null));
  });
}

function extractRuntimeArchive(archivePath: string, dest: string, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const child = spawn(archivePath, [`-o${dest}`, '-y'], { windowsHide: true });
    let settled = false;
    const finishOk = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const finishErr = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const cleanup = (): void => {
      signal?.removeEventListener?.('abort', onAbort);
    };
    const onAbort = (): void => {
      try { child.kill(); } catch { /* process may already be gone */ }
      finishErr(abortError());
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
    child.once('error', (err) => finishErr(err));
    child.once('close', (code) => {
      if (code === 0) finishOk();
      else finishErr(new Error(`Portable Git extraction failed with exit code ${code}`));
    });
  });
}
