import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { isTrustAnchorPath } from "@sparkii/approval";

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
  | 'DIRECTORY'
  | 'INVALID_PATH';

export type GuardedReadPath =
  | { ok: true; canonicalPath: string }
  | {
      ok: false;
      code: Exclude<WorkspacePathErrorCode, 'DIRECTORY' | 'INVALID_PATH'>;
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

export interface ResolveGuardedPathOptions {
  /** Defer hard-link rejection to the post-Main defense-in-depth check. */
  deferHardlink?: boolean;
}

/**
 * Local defense-in-depth for Pi-native read tools. Main still authorizes the
 * same target first in production; this guard prevents symlink escapes, trust
 * anchor disclosure and hard-link alias reads if that wrapper is bypassed.
 */
export async function resolveGuardedReadPath(
  root: string,
  target: string,
  skillsDir?: string,
  options: ResolveGuardedPathOptions = {},
): Promise<GuardedReadPath> {
  let canonicalRoot: string | undefined;
  try {
    canonicalRoot = await realpath(root);
  } catch {
    canonicalRoot = undefined;
  }
  const candidate = await canonicalOrMissing(resolve(target));
  if (isPlatformReservedPath(candidate.canonicalPath)) {
    return {
      ok: false,
      code: 'PLATFORM_RESERVED',
      message: '.sparkii 是平台保留目录',
      resolvedPath: candidate.canonicalPath,
    };
  }
  let canonicalSkills: string | undefined;
  if (skillsDir) {
    try { canonicalSkills = await realpath(skillsDir); } catch { canonicalSkills = undefined; }
  }
  if (!canonicalRoot && !canonicalSkills) {
    return {
      ok: false,
      code: 'WORKSPACE_NOT_CREATED',
      message: 'workspace not created',
      resolvedPath: candidate.canonicalPath,
    };
  }
  const allowed = Boolean(canonicalRoot && isPathInside(canonicalRoot, candidate.canonicalPath))
    || Boolean(canonicalSkills && isPathInside(canonicalSkills, candidate.canonicalPath));
  if (!allowed) {
    return {
      ok: false,
      code: 'OUTSIDE_WORKSPACE',
      message: 'outside workspace',
      resolvedPath: candidate.canonicalPath,
    };
  }
  if (isTrustAnchorPath(candidate.canonicalPath)) {
    return {
      ok: false,
      code: 'TRUST_ANCHOR',
      message: 'trust anchor is protected',
      resolvedPath: candidate.canonicalPath,
    };
  }
  if (candidate.exists && !options.deferHardlink) {
    const info = await lstat(candidate.canonicalPath, { bigint: true });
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
    case 'INVALID_PATH':
      return {
        message: `拒绝访问：[INVALID_PATH] 路径 "${rawPath}" 无效（工作区根：${workspaceRoot}）。请提供工作区内的相对路径或绝对路径。`,
        suggestion: '请提供工作区内的相对路径或绝对路径',
      };
  }
}

/**
 * Single relative-path baseline for agent tools: relative paths always resolve
 * against workspaceRoot (never the Pi session/anchor cwd), then run the same
 * canonical / reserved / trust-anchor / hard-link checks as guarded reads.
 */
export async function resolveWorkspacePath(
  workspaceRoot: string,
  rawPath: string,
  options: ResolveWorkspacePathOptions = {},
): Promise<ResolvedWorkspacePath> {
  const root = resolve(workspaceRoot);
  const raw = typeof rawPath === 'string' ? rawPath.trim() : '';
  const lexical = raw
    ? (isAbsolute(raw) ? resolve(raw) : resolve(root, raw))
    : root;

  const insideRoot = isPathInside(root, lexical);
  const insideSkills = Boolean(options.skillsDir && isPathInside(options.skillsDir, lexical));
  if (!insideRoot && !insideSkills) {
    const { message, suggestion } = guardErrorMessage('OUTSIDE_WORKSPACE', raw, lexical, root);
    return {
      ok: false,
      rawPath: raw,
      resolvedPath: lexical,
      workspaceRoot: root,
      code: 'OUTSIDE_WORKSPACE',
      message,
      suggestion,
    };
  }
  if (isPlatformReservedPath(lexical)) {
    const { message, suggestion } = guardErrorMessage('PLATFORM_RESERVED', raw, lexical, root);
    return {
      ok: false,
      rawPath: raw,
      resolvedPath: lexical,
      workspaceRoot: root,
      code: 'PLATFORM_RESERVED',
      message,
      suggestion,
    };
  }

  const guarded = await resolveGuardedReadPath(root, lexical, options.skillsDir, options);
  if (!guarded.ok) {
    const resolvedPath = guarded.resolvedPath ?? lexical;
    const { message, suggestion } = guardErrorMessage(guarded.code, raw, resolvedPath, root);
    return {
      ok: false,
      rawPath: raw,
      resolvedPath,
      workspaceRoot: root,
      code: guarded.code,
      message,
      suggestion,
    };
  }

  const canonicalRoot = await realpath(root).catch(() => root);
  const rel = relative(isPathInside(root, guarded.canonicalPath) ? root : canonicalRoot, guarded.canonicalPath);
  return {
    ok: true,
    rawPath: raw,
    absolutePath: lexical,
    canonicalPath: guarded.canonicalPath,
    workspaceRoot: root,
    relativePath: rel ? rel.replace(/\\/g, '/') : '.',
  };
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
