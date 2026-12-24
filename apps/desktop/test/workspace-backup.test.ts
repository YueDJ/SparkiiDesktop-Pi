import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  WORKSPACE_BACKUP_TTL_DAYS,
  backupExistingFile,
  pruneExpiredWorkspaceBackups,
  workspaceBackupPath,
} from '../electron/main/security/workspace-backup.js';

describe('workspace backup', () => {
  it('uses the documented path shape', () => {
    const path = workspaceBackupPath('C:/data', 's1', 'a1', 'C:/Users/me/a.txt');
    expect(path.replace(/\\/g, '/')).toMatch(/C:\/data\/workspace-backups\/s1\/a1\/[0-9a-f]{16}-a\.txt$/);
  });

  it('copies an existing file before overwrite and returns null for a missing file', async () => {
    const base = mkdtempSync(join(tmpdir(), 'sparkii-backup-'));
    const target = join(base, 'old.txt');
    writeFileSync(target, 'old-content');
    const backed = await backupExistingFile({ dataDir: join(base, 'data'), sessionId: 's1', actionId: 'a1', canonicalPath: target });
    expect(backed).not.toBeNull();
    expect(readFileSync(backed!.backupPath, 'utf8')).toBe('old-content');
    expect(await backupExistingFile({ dataDir: join(base, 'data'), sessionId: 's1', actionId: 'a2', canonicalPath: join(base, 'missing.txt') })).toBeNull();
  });

  it('prunes backups older than seven days only', async () => {
    const base = mkdtempSync(join(tmpdir(), 'sparkii-backup-prune-'));
    const target = join(base, 'f.txt');
    writeFileSync(target, 'x');
    const dataDir = join(base, 'data');
    const old = await backupExistingFile({ dataDir, sessionId: 's-old', actionId: 'a1', canonicalPath: target });
    const fresh = await backupExistingFile({ dataDir, sessionId: 's-new', actionId: 'a2', canonicalPath: target });
    const eightDaysAgo = new Date(Date.now() - (WORKSPACE_BACKUP_TTL_DAYS + 1) * 24 * 60 * 60 * 1000);
    utimesSync(old!.backupPath, eightDaysAgo, eightDaysAgo);
    expect(await pruneExpiredWorkspaceBackups(dataDir)).toBeGreaterThanOrEqual(1);
    expect(existsSync(old!.backupPath)).toBe(false);
    expect(existsSync(fresh!.backupPath)).toBe(true);
  });

  it('returns null for a directory target and reports backup failures', async () => {
    const base = mkdtempSync(join(tmpdir(), 'sparkii-backup-dir-'));
    const dir = join(base, 'dir');
    mkdirSync(dir);
    expect(await backupExistingFile({ dataDir: join(base, 'data'), sessionId: 's1', actionId: 'a1', canonicalPath: dir })).toBeNull();
    const target = join(base, 'file.txt');
    writeFileSync(target, 'x');
    const blocker = join(base, 'blocker');
    writeFileSync(blocker, 'not-a-dir');
    await expect(backupExistingFile({ dataDir: blocker, sessionId: 's1', actionId: 'a1', canonicalPath: target }))
      .rejects.toMatchObject({ code: 'BACKUP_FAILED' });
  });
});
