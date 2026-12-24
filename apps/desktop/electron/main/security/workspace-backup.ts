import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdir, readdir, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

export const WORKSPACE_BACKUP_TTL_DAYS = 7;
const TTL_MS = WORKSPACE_BACKUP_TTL_DAYS * 24 * 60 * 60 * 1000;

export class WorkspaceBackupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceBackupError';
  }
  readonly code = 'BACKUP_FAILED' as const;
}

export function workspaceBackupPath(
  dataDir: string,
  sessionId: string,
  actionId: string,
  canonicalPath: string,
): string {
  const key = createHash('sha256')
    .update(canonicalPath.replace(/\\/g, '/').toLowerCase())
    .digest('hex')
    .slice(0, 16);
  return join(dataDir, 'workspace-backups', sessionId, actionId, `${key}-${basename(canonicalPath)}`);
}

export async function backupExistingFile(opts: {
  dataDir: string;
  sessionId: string;
  actionId: string;
  canonicalPath: string;
}): Promise<{ backupPath: string } | null> {
  let info;
  try {
    info = await lstat(opts.canonicalPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new WorkspaceBackupError(error instanceof Error ? error.message : String(error));
  }
  if (!info.isFile()) return null;
  const backupPath = workspaceBackupPath(opts.dataDir, opts.sessionId, opts.actionId, opts.canonicalPath);
  try {
    await mkdir(dirname(backupPath), { recursive: true });
    await copyFile(opts.canonicalPath, backupPath);
  } catch (error) {
    throw new WorkspaceBackupError(error instanceof Error ? error.message : String(error));
  }
  return { backupPath };
}

async function removeOldEntries(dir: string, cutoff: number): Promise<number> {
  let removed = 0;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    // 清理绝不跟随符号链接/junction；遇到链接直接跳过（避免用户可控 basename 引向外部目录）。
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      removed += await removeOldEntries(full, cutoff);
      const left = await readdir(full).catch(() => [] as string[]);
      if (left.length === 0) await rm(full, { recursive: true, force: true });
      continue;
    }
    const info = await lstat(full).catch(() => undefined);
    if (info && !info.isSymbolicLink() && info.mtimeMs < cutoff) {
      await rm(full, { force: true });
      removed += 1;
    }
  }
  return removed;
}

export async function pruneExpiredWorkspaceBackups(
  dataDir: string,
  now = Date.now(),
  ttlMs = TTL_MS,
): Promise<number> {
  return removeOldEntries(join(dataDir, 'workspace-backups'), now - ttlMs);
}
