import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";

export function isPathInside(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`) && rel !== ".");
}

export type WorkspacePathErrorCode =
  | 'WORKSPACE_NOT_CREATED'
  | 'OUTSIDE_WORKSPACE'
  | 'TRUST_ANCHOR'
  | 'HARDLINK'
  | 'PLATFORM_RESERVED'
  | 'REPARSE_POINT'
  | 'DIRECTORY'
  | 'INVALID_PATH';

export type GuardedReadPath =
  | { ok: true; canonicalPath: string }
  | {
      ok: false;
      code: Exclude<WorkspacePathErrorCode, 'DIRECTORY'>;
      message: string;
      resolvedPath?: string;
    };

/**
 * 平台保留目录：`.sparkii/` 是记忆模块的工作区侧真相源，agent 工具一律读写拒绝。
 * 按路径段判断，避免把 `foo.sparkii.md` 之类的普通文件误伤。
 */
export function isPlatformReservedPath(target: string): boolean {
  const segments = resolve(target).replace(/\\/g, '/').split('/');
  return segments.some((segment) => segment.toLowerCase() === '.sparkii');
}

async function canonicalOrMissing(target: string): Promise<{
  canonicalPath: string;
  exists: boolean;
}> {
  try {
    return { canonicalPath: await realpath(target), exists: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    const parent = dirname(target);
    if (parent === target) return { canonicalPath: target, exists: false };
    const nearest = await canonicalOrMissing(parent);
    return {
      canonicalPath: resolve(nearest.canonicalPath, basename(target)),
      exists: false,
    };
  }
}

async function hasReparseComponent(path: string): Promise<string | undefined> {
  let current = resolve(path);
  for (;;) {
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) return current;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    }
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/** Return the first existing symlink/junction component below base, if any. */
async function findReparseComponent(base: string, target: string): Promise<string | undefined> {
  const rel = relative(resolve(base), resolve(target));
  if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return undefined;
  }
  let current = resolve(base);
  for (const part of rel.split(sep).filter(Boolean)) {
    current = resolve(current, part);
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
      throw error;
    }
    if (info.isSymbolicLink()) return current;
  }
  return undefined;
}

export interface ResolveGuardedPathOptions {
  /** Defer hard-link rejection to the post-Main defense-in-depth check. */
  deferHardlink?: boolean;
}

/**
 * Local defense-in-depth for Pi-native read tools. Main authorizes every target
 * first; this guard only refuses hard denies (`.sparkii`, reparse/hard-link
 * identity aliases). Workspace-root and credential-name decisions belong to
 * Main's policy engine and are intentionally not repeated here.
 */
export async function resolveAuthorizedReadPath(
  canonicalPath: string,
  options: ResolveGuardedPathOptions & { rejectReparse?: boolean } = {},
): Promise<GuardedReadPath> {
  const absoluteInput = resolve(canonicalPath);
  const candidate = await canonicalOrMissing(absoluteInput);
  if (isPlatformReservedPath(candidate.canonicalPath)) {
    return {
      ok: false,
      code: 'PLATFORM_RESERVED',
      message: '.sparkii 是平台保留目录',
      resolvedPath: candidate.canonicalPath,
    };
  }
  if (options.rejectReparse) {
    const link = await hasReparseComponent(absoluteInput);
    if (link) {
      return {
        ok: false,
        code: 'REPARSE_POINT',
        message: `路径组件是符号链接：${link}`,
        resolvedPath: link,
      };
    }
  }
  if (candidate.exists && !options.deferHardlink) {
    const info = await lstat(candidate.canonicalPath, { bigint: true });
    if (info.isSymbolicLink()) {
      return {
        ok: false,
        code: 'REPARSE_POINT',
        message: '目标是符号链接',
        resolvedPath: candidate.canonicalPath,
      };
    }
    if (!info.isDirectory() && info.nlink > 1n) {
      return {
        ok: false,
        code: 'HARDLINK',
        message: 'hard-linked file is protected',
        resolvedPath: candidate.canonicalPath,
      };
    }
  }
  return { ok: true, canonicalPath: candidate.canonicalPath };
}

export interface ResolveWorkspacePathOptions extends ResolveGuardedPathOptions {
  skillsDir?: string;
  /**
   * Reject any existing symlink/junction/reparse component below the workspace
   * (or skills) root. Mutation tools must never follow a link and hand the
   * linked target to Main as if it were an ordinary path.
   */
  rejectReparse?: boolean;
}

export type ResolvedWorkspacePath =
  | {
      ok: true;
      rawPath: string;
      absolutePath: string;
      canonicalPath: string;
      workspaceRoot: string;
      relativePath: string;
    }
  | {
      ok: false;
      rawPath: string;
      resolvedPath: string;
      workspaceRoot: string;
      code: Exclude<WorkspacePathErrorCode, 'DIRECTORY'>;
      message: string;
      suggestion: string;
    };

function guardErrorMessage(
  code: Exclude<WorkspacePathErrorCode, 'DIRECTORY'>,
  rawPath: string,
  resolvedPath: string,
  workspaceRoot: string,
): { message: string; suggestion: string } {
  switch (code) {
    case 'OUTSIDE_WORKSPACE':
      return {
        message: `拒绝访问：[OUTSIDE_WORKSPACE] 路径 "${rawPath}" 解析为 "${resolvedPath}"，不在工作区内（当前工作区根：${workspaceRoot}）。请使用相对工作区根的路径（如 input/manifest.md）或位于工作区内的绝对路径。`,
        suggestion: `请改用相对工作区根 ${workspaceRoot} 的路径，例如 input/manifest.md`,
      };
    case 'PLATFORM_RESERVED':
      return {
        message: `拒绝访问：[PLATFORM_RESERVED] 路径 "${rawPath}" 解析为 "${resolvedPath}"：.sparkii 是平台保留目录（工作区根：${workspaceRoot}）。请改用不带 .sparkii 的工作区路径。`,
        suggestion: '请改用不带 .sparkii 的工作区路径',
      };
    case 'TRUST_ANCHOR':
      return {
        message: `拒绝访问：[TRUST_ANCHOR] 路径 "${rawPath}" 指向受保护的信任锚文件（${resolvedPath}，工作区根：${workspaceRoot}），不能由智能体工具读写。`,
        suggestion: '请改用工作区内的普通项目文件',
      };
    case 'HARDLINK':
      return {
        message: `拒绝访问：[HARDLINK] 路径 "${rawPath}" 指向受保护的硬链接别名（hard-linked file is protected，${resolvedPath}，工作区根：${workspaceRoot}）。`,
        suggestion: '请读取该文件在工作区内的原始文件路径，或复制成独立文件后再操作',
      };
    case 'WORKSPACE_NOT_CREATED':
      return {
        message: `拒绝访问：[WORKSPACE_NOT_CREATED] 工作区尚未创建（${workspaceRoot}）。请先创建文件或指定工作区后再访问 "${rawPath}"。`,
        suggestion: '请先让智能体创建文件，或在输入框上方指定工作区',
      };
    case 'REPARSE_POINT':
      return {
        message: `拒绝访问：[REPARSE_POINT] 路径 "${rawPath}" 的组件 "${resolvedPath}" 是符号链接/junction/重解析点（工作区根：${workspaceRoot}），智能体工具不会跟随链接读写或删除其目标。请改用工作区内普通文件或目录的实际路径。`,
        suggestion: '请改用工作区内普通文件或目录的实际路径，不要通过符号链接或 junction 访问',
      };
    case 'INVALID_PATH':
      return {
        message: `拒绝访问：[INVALID_PATH] 路径 "${rawPath}" 无效（工作区根：${workspaceRoot}）。请提供工作区根相对路径或绝对路径。`,
        suggestion: '请提供工作区根相对路径或绝对路径',
      };
  }
}

/**
 * Mutation/relative-path preflight: resolves relative paths against
 * workspaceRoot and rejects only hard denies (empty path, `.sparkii`, reparse,
 * hard-link aliases). Workspace containment and credential-name policy are
 * decided by Main after it receives the absolute target.
 */
export async function preflightToolPath(
  workspaceRoot: string,
  rawPath: string,
): Promise<ResolvedWorkspacePath> {
  const root = resolve(workspaceRoot);
  const raw = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!raw) {
    return {
      ok: false,
      rawPath: raw,
      resolvedPath: root,
      workspaceRoot: root,
      code: 'INVALID_PATH',
      message: '路径不能为空',
      suggestion: '请提供相对工作区根或绝对路径',
    };
  }
  const absolute = isAbsolute(raw) ? resolve(raw) : resolve(root, raw);
  if (isPlatformReservedPath(absolute)) {
    const { message, suggestion } = guardErrorMessage('PLATFORM_RESERVED', raw, absolute, root);
    return {
      ok: false,
      rawPath: raw,
      resolvedPath: absolute,
      workspaceRoot: root,
      code: 'PLATFORM_RESERVED',
      message,
      suggestion,
    };
  }
  const canonicalRoot = await realpath(root).catch(() => root);
  const insideLexical = isPathInside(root, absolute);
  const insideCanonical = isPathInside(canonicalRoot, absolute);
  let linked: string | undefined;
  if (insideLexical) {
    linked = await findReparseComponent(root, absolute);
  } else if (insideCanonical) {
    linked = await findReparseComponent(canonicalRoot, absolute);
  } else {
    linked = await hasReparseComponent(absolute);
  }
  if (linked) {
    const { message, suggestion } = guardErrorMessage('REPARSE_POINT', raw, linked, root);
    return {
      ok: false,
      rawPath: raw,
      resolvedPath: linked,
      workspaceRoot: root,
      code: 'REPARSE_POINT',
      message,
      suggestion,
    };
  }
  const checked = await resolveAuthorizedReadPath(absolute, { rejectReparse: false });
  if (!checked.ok) {
    const resolvedPath = checked.resolvedPath ?? absolute;
    const { message, suggestion } = guardErrorMessage(checked.code, raw, resolvedPath, root);
    return {
      ok: false,
      rawPath: raw,
      resolvedPath,
      workspaceRoot: root,
      code: checked.code,
      message,
      suggestion,
    };
  }
  const rel = relative(canonicalRoot, checked.canonicalPath);
  return {
    ok: true,
    rawPath: raw,
    absolutePath: absolute,
    canonicalPath: checked.canonicalPath,
    workspaceRoot: root,
    relativePath: rel ? rel.replace(/\\/g, '/') : '.',
  };
}

/** @deprecated Legacy wrapper; delegates to resolveAuthorizedReadPath and ignores root/skillsDir containment. */
export async function resolveGuardedReadPath(
  _root: string,
  target: string,
  _skillsDir?: string,
  options: ResolveGuardedPathOptions = {},
): Promise<GuardedReadPath> {
  return resolveAuthorizedReadPath(resolve(target), { ...options, rejectReparse: true });
}

/** @deprecated Legacy wrapper; delegates to preflightToolPath and ignores legacy options. */
export async function resolveWorkspacePath(
  workspaceRoot: string,
  rawPath: string,
  _options: ResolveWorkspacePathOptions = {},
): Promise<ResolvedWorkspacePath> {
  return preflightToolPath(workspaceRoot, rawPath);
}

/**
 * Containment check that accepts both the lexical workspace root and its
 * canonical target (workspace root itself may be a symlink/junction).
 */
export async function isPathWithinWorkspace(
  workspaceRoot: string,
  target: string,
  skillsDir?: string,
): Promise<boolean> {
  const root = resolve(workspaceRoot);
  const resolvedTarget = resolve(target);
  if (isPathInside(root, resolvedTarget)) return true;
  const canonicalRoot = await realpath(root).catch(() => root);
  if (isPathInside(canonicalRoot, resolvedTarget)) return true;
  if (skillsDir) {
    const skills = resolve(skillsDir);
    if (isPathInside(skills, resolvedTarget)) return true;
    const canonicalSkills = await realpath(skills).catch(() => skills);
    if (isPathInside(canonicalSkills, resolvedTarget)) return true;
  }
  return false;
}

export class WorkspaceGuardError extends Error {
  constructor(
    public readonly code: Exclude<WorkspacePathErrorCode, 'DIRECTORY'>,
    message: string,
    public readonly rawPath?: string,
    public readonly resolvedPath?: string,
    public readonly workspaceRoot?: string,
  ) {
    super(message);
    this.name = 'WorkspaceGuardError';
  }
}

export function workspaceGuardError(resolved: Extract<ResolvedWorkspacePath, { ok: false }>): WorkspaceGuardError {
  return new WorkspaceGuardError(
    resolved.code,
    resolved.message,
    resolved.rawPath,
    resolved.resolvedPath,
    resolved.workspaceRoot,
  );
}
