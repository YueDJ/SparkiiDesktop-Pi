import { execFile } from 'node:child_process';
import {
  lstat,
  realpath,
  stat,
} from 'node:fs/promises';
import { win32, posix } from 'node:path';
import {
  isWin32Path,
  type ProtectedRoot,
  type WorkspacePathInfo,
  type WorkspacePathProbe,
} from '@sparkii/approval';

export interface WindowsPlatformOptions {
  home: string;
  windowsDir: string;
  programFiles: string;
  programFilesX86?: string;
  programData?: string;
  appData: string;
  localAppData: string;
  dataDir: string;
  volumes?: string[];
  credentialDirs?: string[];
  installDirs?: string[];
  /** Windows attribute reader; injectable for non-symlink reparse-point regressions. */
  readReparsePointAttribute?: (path: string) => Promise<number>;
}

const WINDOWS_DEVICE_PATH = /^\\\\[.?]\\(?!UNC\\)/i;
const WINDOWS_DEVICE_NAME =
  /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const MISSING_CODES = new Set(['ENOENT', 'ENOTDIR']);
const FILE_ATTRIBUTE_REPARSE_POINT = 16;

async function readWindowsReparsePointAttribute(path: string): Promise<number> {
  const powershell = process.env.SystemRoot
    ? win32.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe';
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(
      powershell,
      [
        '-NoLogo', '-NoProfile', '-NonInteractive',
        '-Command',
        '[int]([System.IO.File]::GetAttributes($env:SPARKII_REPARSE_PATH) -band [System.IO.FileAttributes]::ReparsePoint)',
      ],
      {
        windowsHide: true,
        timeout: 5_000,
        maxBuffer: 1024,
        encoding: 'utf8',
        env: { ...process.env, SPARKII_REPARSE_PATH: path },
      },
      (error, output) => error ? reject(error) : resolve(output),
    );
  });
  const rawAttribute = stdout.trim();
  if (rawAttribute !== '0' && rawAttribute !== String(FILE_ATTRIBUTE_REPARSE_POINT)) {
    throw new Error('Windows reparse-point attribute probe returned an invalid result');
  }
  return Number(rawAttribute);
}

async function isReparsePointAt(
  path: string,
  link: Awaited<ReturnType<typeof lstat>>,
  readAttribute: (path: string) => Promise<number>,
): Promise<boolean> {
  // POSIX 上只有一种「重解析点」：符号链接。mount point / junction 是 win32 专有属性，
  // Linux 上既不存在，也不该起 powershell 去问。
  if (!isWin32Path(path)) return link.isSymbolicLink();
  return isWindowsReparsePoint(path, link, readAttribute);
}

async function isWindowsReparsePoint(
  path: string,
  link: Awaited<ReturnType<typeof lstat>>,
  readAttribute: (path: string) => Promise<number>,
): Promise<boolean> {
  // Node exposes symlinks (including junctions), but not the generic Windows
  // FILE_ATTRIBUTE_REPARSE_POINT bit used by mount points and placeholders.
  if (link.isSymbolicLink()) return true;
  return await readAttribute(path) === FILE_ATTRIBUTE_REPARSE_POINT;
}

function stripExtendedPrefix(value: string): string {
  if (/^\\\\\?\\UNC\\/i.test(value)) return `\\\\${value.slice(8)}`;
  if (/^\\\\\?\\[a-z]:/i.test(value)) return value.slice(4);
  return value;
}

function normalizedWindowsPath(value: string): string {
  const stripped = stripExtendedPrefix(String(value).trim());
  const normalized = win32.normalize(stripped.replace(/\//g, '\\'));
  return normalized.length > 3
    ? normalized.replace(/[\\/]+$/, '')
    : normalized;
}

function validateWindowsPath(value: string): string {
  const original = String(value ?? '').trim();
  if (WINDOWS_DEVICE_PATH.test(original)) {
    throw new Error('Windows device paths are not allowed');
  }
  if (!original || !win32.isAbsolute(original)) {
    throw new Error('Windows path must be absolute');
  }
  const normalized = normalizedWindowsPath(original);
  const afterRoot = normalized.slice(2);
  if (afterRoot.includes(':')) {
    throw new Error('Windows alternate data streams are not allowed');
  }
  for (const segment of normalized.split(/[\\/]+/)) {
    if (WINDOWS_DEVICE_NAME.test(segment)) {
      throw new Error('Windows reserved device names are not allowed');
    }
  }
  return normalized;
}

export function windowsPathKey(value: string): string {
  const normalized = normalizedWindowsPath(value).replace(/\\/g, '/');
  return normalized.replace(/\/+$/, normalized.endsWith('/') ? '/' : '').toLowerCase();
}

/*
 * 路径形态决定解析语义（不是宿主平台）：
 *
 * 产品的围栏对象是 win32 路径，但 `workspace-file-service.integration` 那组
 * "真探针 + 真符号链接/硬链接"用例用的是**真实临时目录**（Linux 上是 `/tmp/…`）。
 * 探针把任何输入都当 win32 路径处理时，`validateWindowsPath('/tmp/x')` 会直接抛
 * "Windows path must be absolute"，于是工作区准入在 Linux 上永远失败——用例号称
 * "REAL probe"，实际一条产品路径都没走到。
 *
 * 所以这里按**输入的形态**选语义：`C:\` / `\\srv` 这类走 win32，其余走 POSIX。
 * Windows 上的所有真实调用都命中前者，行为一字不变。
 */
/** 两种路径实现共有的子集：dirname / basename / join / relative / normalize / isAbsolute。 */
interface PathOps {
  dirname(path: string): string;
  basename(path: string): string;
  join(...paths: string[]): string;
  relative(from: string, to: string): string;
  normalize(path: string): string;
  isAbsolute(path: string): boolean;
}

function pathOps(value: string): PathOps {
  return isWin32Path(value) ? win32 : posix;
}

/** 非 win32 形态的绝对路径校验：只接受 POSIX 绝对路径，其余拒绝（fail closed）。 */
function validatePosixPath(value: string): string {
  const original = String(value ?? '').trim();
  if (!original || original.includes('\u0000')) {
    throw new Error('Path must be absolute');
  }
  if (!posix.isAbsolute(original)) throw new Error('Path must be absolute');
  const normalized = posix.normalize(original);
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

/** 形态感知的绝对路径校验 + 归一。 */
function validatePath(value: string): string {
  return isWin32Path(value) ? validateWindowsPath(value) : validatePosixPath(value);
}

/** 形态感知的归一（不校验）。 */
function normalizePath(value: string): string {
  if (!isWin32Path(value)) {
    const normalized = posix.normalize(value);
    return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
  }
  return normalizedWindowsPath(value);
}

/** 形态感知的比较键：win32 大小写不敏感，POSIX 保持大小写敏感（与文件系统一致）。 */
function comparisonKey(value: string): string {
  if (isWin32Path(value)) return windowsPathKey(value);
  const normalized = normalizePath(value);
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

interface IdentityStats {
  dev?: number | bigint;
  ino?: number | bigint;
  mode: number | bigint;
  size: number | bigint;
  mtimeMs: number | bigint;
}

function objectIdentity(stats: IdentityStats): string {
  const ino = BigInt(stats.ino ?? 0);
  if (ino !== 0n) return `win-object:${String(stats.dev ?? 0)}:${ino}`;
  return `win-stat:${String(stats.mode)}:${String(stats.size)}:${String(stats.mtimeMs)}`;
}

async function nearestExisting(target: string): Promise<{
  path: string;
  missing: string[];
}> {
  const ops = pathOps(target);
  let current = target;
  const missing: string[] = [];
  while (true) {
    try {
      await lstat(current, { bigint: true });
      return { path: current, missing };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!code || !MISSING_CODES.has(code)) throw error;
      const parent = ops.dirname(current);
      if (parent === current) throw error;
      missing.unshift(ops.basename(current));
      current = parent;
    }
  }
}

function isSameOrDescendantKey(root: string, target: string): boolean {
  const normalizedRoot = comparisonKey(root);
  const normalizedTarget = comparisonKey(target);
  if (normalizedTarget === normalizedRoot) return true;
  const prefix = normalizedRoot.endsWith('/') || normalizedRoot.endsWith('\\')
    ? normalizedRoot
    : `${normalizedRoot}/`;
  return normalizedTarget.startsWith(prefix);
}

export function createWindowsPathProbe(
  opts: WindowsPlatformOptions,
): WorkspacePathProbe {
  const readReparsePointAttribute = opts.readReparsePointAttribute
    ?? readWindowsReparsePointAttribute;
  const inspect = async (value: string): Promise<WorkspacePathInfo> => {
    const target = validatePath(value);
    const ops = pathOps(target);
    const nearest = await nearestExisting(target);
    const nearestReal = normalizePath(await realpath(nearest.path));
    const nearestStats = await stat(nearest.path, { bigint: true });
    const nearestLink = await lstat(nearest.path, { bigint: true });
    const exists = nearest.missing.length === 0;
    const canonical = exists
      ? nearestReal
      : ops.join(nearestReal, ...nearest.missing);
    const closestIdentity = objectIdentity(nearestStats);
    return {
      displayPath: String(value),
      canonicalPath: normalizePath(canonical),
      identity: exists
        ? closestIdentity
        : `missing:${closestIdentity}:${comparisonKey(
          ops.relative(nearestReal, canonical),
        )}`,
      nearestExistingAncestor: nearestReal,
      isDirectory: exists ? nearestStats.isDirectory() : false,
      isReparsePoint: await isReparsePointAt(
        nearest.path,
        nearestLink,
        readReparsePointAttribute,
      ),
      exists,
      linkCount: exists ? Number(nearestStats.nlink) : undefined,
    };
  };

  return {
    inspect,
    async isSameOrDescendant(root, target) {
      const [left, right] = await Promise.all([inspect(root), inspect(target)]);
      return isSameOrDescendantKey(left.canonicalPath, right.canonicalPath);
    },
    async isSameObject(left, right) {
      const [a, b] = await Promise.all([inspect(left), inspect(right)]);
      if (a.exists && b.exists) return a.identity === b.identity;
      return comparisonKey(a.canonicalPath) === comparisonKey(b.canonicalPath);
    },
  };
}

export function windowsProtectedRoots(
  opts: WindowsPlatformOptions,
): ProtectedRoot[] {
  const credentials = opts.credentialDirs ?? [
    win32.join(opts.home, '.ssh'),
    win32.join(opts.home, '.aws'),
    win32.join(opts.home, '.config'),
    win32.join(opts.home, '.gnupg'),
    win32.join(opts.home, '.git-credentials'),
    win32.join(opts.home, '.gitconfig'),
  ];
  const startupDirs = [
    win32.join(opts.appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup'),
    ...(opts.programData
      ? [win32.join(opts.programData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'StartUp')]
      : []),
  ];
  const rawRoots: ProtectedRoot[] = [
    { path: opts.home, policy: 'boundary', riskClass: 'deny' },
    ...(opts.volumes ?? []).map((path) => ({
      path,
      policy: 'boundary' as const,
      riskClass: 'deny' as const,
    })),
    { path: opts.windowsDir, policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'system' },
    { path: opts.programFiles, policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'app-data' },
    ...(opts.programFilesX86
      ? [{
          path: opts.programFilesX86,
          policy: 'closure' as const,
          riskClass: 'high-risk' as const,
          highRiskCategory: 'app-data' as const,
        }]
      : []),
    ...(opts.programData
      ? [{
          path: opts.programData,
          policy: 'closure' as const,
          riskClass: 'high-risk' as const,
          highRiskCategory: 'system' as const,
        }]
      : []),
    ...startupDirs.map((path) => ({
      path,
      policy: 'closure' as const,
      riskClass: 'high-risk' as const,
      highRiskCategory: 'startup' as const,
    })),
    { path: opts.appData, policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'app-data' },
    {
      path: win32.join(opts.appData, 'SparkiiDesktop'),
      policy: 'closure',
      riskClass: 'high-risk',
      highRiskCategory: 'app-data',
    },
    { path: opts.localAppData, policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'app-data' },
    { path: opts.dataDir, policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'app-data' },
    ...(opts.installDirs ?? []).filter(Boolean).map((path) => ({
      path,
      policy: 'closure' as const,
      riskClass: 'high-risk' as const,
      highRiskCategory: 'app-data' as const,
    })),
    ...credentials.map((path) => ({
      path,
      policy: 'closure' as const,
      riskClass: 'high-risk' as const,
      highRiskCategory: 'credentials' as const,
    })),
  ];

  const seen = new Set<string>();
  return rawRoots.map((root) => ({
    ...root,
    path: normalizedWindowsPath(root.path).replace(/\\/g, '/'),
  })).filter((root) => {
    const key = windowsPathKey(root.path);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
