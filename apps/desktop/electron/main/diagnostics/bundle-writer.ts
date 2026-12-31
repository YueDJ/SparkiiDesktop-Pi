// W5 bundle writer: crash-safe target replacement + staging cleanup.
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  renameSync, rmSync, statSync, writeSync, fsyncSync,
} from 'node:fs';
import { open as openAsync } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { DiagnosticsSourceError, type DiagnosticsErrorCode } from './source-errors.js';

export type WriterStep =
  | 'partial-ready'
  | 'journal-prepared'
  | 'backed-up'
  | 'committing'
  | 'verified'
  | 'bak-removed'
  | 'journal-removed';

export interface StagingMarker {
  v: 1;
  app: 'sparkii';
  appId: 'com.sparkii.desktop';
  dataDir: string;
  pid: number;
  createdAt: number;
  opId: string;
}

export interface PendingReplaceJournal {
  v: 2;
  bundleId: string;
  target: string;
  bak: string;
  partial: string;
  expectedBytes: number;
  expectedSha256: string;
  phase: 'prepared' | 'backed-up' | 'committing';
  createdAt: number;
}

export interface WriteBundleOptions {
  dataDir: string;
  bundleId: string;
  expectedBytes: number;
  expectedSha256: string;
  onStep?: (step: WriterStep) => void | Promise<void>;
  renameFile?: (from: string, to: string) => void;
  copyFile?: (from: string, to: string) => void;
}

function sha256File(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function errorCodeOf(error: unknown): string {
  return error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code ?? '') : '';
}

function mapWriteError(error: unknown): DiagnosticsErrorCode {
  const code = errorCodeOf(error);
  if (code === 'ENOSPC' || code === 'EDQUOT') return 'DIAG_DISK_FULL';
  if (code === 'EACCES' || code === 'EPERM') return 'DIAG_PERMISSION_DENIED';
  return 'DIAG_WRITE_FAILED';
}

function writePrivateFileSync(file: string, content: string | Buffer): void {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  const fd = openSync(temp, 'wx', 0o600);
  try {
    const data = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    let offset = 0;
    while (offset < data.length) {
      offset += writeSync(fd, data, offset, data.length - offset, offset);
    }
    fsyncSync(fd);
  } catch (error) {
    try { closeSync(fd); } catch { /* ignore */ }
    try { rmSync(temp, { force: true }); } catch { /* ignore */ }
    throw error;
  }
  closeSync(fd);
  renameSync(temp, file);
}

async function copyAndVerifyPartial(sourcePath: string, partialPath: string, expectedBytes: number, expectedSha256: string): Promise<void> {
  const source = await openAsync(sourcePath, 'r');
  let target;
  try {
    target = await openAsync(partialPath, 'wx', 0o600);
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let position = 0;
    for (;;) {
      const { bytesRead } = await source.read(buffer, 0, buffer.length, position);
      if (bytesRead <= 0) break;
      let written = 0;
      while (written < bytesRead) {
        const result = await target.write(buffer, written, bytesRead - written, position + written);
        if (result.bytesWritten <= 0) throw new DiagnosticsSourceError('DIAG_WRITE_FAILED');
        written += result.bytesWritten;
      }
      position += bytesRead;
    }
    await target.sync();
    await target.close();
    target = undefined;
  } catch (error) {
    try { await target?.close(); } catch { /* ignore */ }
    try { rmSync(partialPath, { force: true }); } catch { /* ignore */ }
    if (error instanceof DiagnosticsSourceError) throw error;
    throw new DiagnosticsSourceError(mapWriteError(error));
  } finally {
    try { await source.close(); } catch { /* ignore */ }
  }
  if (statSync(partialPath).size !== expectedBytes || sha256File(partialPath) !== expectedSha256) {
    try { rmSync(partialPath, { force: true }); } catch { /* ignore */ }
    throw new DiagnosticsSourceError('DIAG_WRITE_FAILED');
  }
}

function journalPathFor(dataDir: string): string {
  return join(dataDir, 'diagnostics', 'pending-replace.json');
}

function removeFileQuiet(file: string): void {
  try { rmSync(file, { force: true }); } catch { /* ignore */ }
}

export async function writeBundleZip(
  stagedZipPath: string,
  targetPath: string,
  opts: WriteBundleOptions,
): Promise<{ replaced: 'direct' | 'fallback'; bytes: number; sha256: string }> {
  const absoluteTarget = resolve(targetPath);
  const targetDir = dirname(absoluteTarget);
  const partial = join(targetDir, `.${opts.bundleId}.partial`);
  const bak = join(targetDir, `.sparkii-diag-bak-${opts.bundleId}`);
  const journalFile = journalPathFor(opts.dataDir);
  const baseJournal: PendingReplaceJournal = {
    v: 2, bundleId: opts.bundleId, target: absoluteTarget, bak, partial,
    expectedBytes: opts.expectedBytes, expectedSha256: opts.expectedSha256, phase: 'prepared', createdAt: Date.now(),
  };
  // B5: write the recovery journal BEFORE creating <targetDir>/.<bundleId>.partial so a crash or failure
  // during copy leaves no sensitive partial without a recovery record. The journal is removed on success.
  try {
    mkdirSync(dirname(journalFile), { recursive: true });
    writePrivateFileSync(journalFile, JSON.stringify(baseJournal));
  } catch (error) {
    throw new DiagnosticsSourceError(mapWriteError(error));
  }
  try {
    mkdirSync(targetDir, { recursive: true });
    await copyAndVerifyPartial(stagedZipPath, partial, opts.expectedBytes, opts.expectedSha256);
  } catch (error) {
    removeFileQuiet(partial);
    removeFileQuiet(journalFile);
    if (error instanceof DiagnosticsSourceError) throw error;
    throw new DiagnosticsSourceError(mapWriteError(error));
  }
  try {
    await opts.onStep?.('partial-ready');
  } catch (error) {
    removeFileQuiet(partial);
    removeFileQuiet(journalFile);
    throw error;
  }
  const rename = opts.renameFile ?? renameSync;
  const copyFile = opts.copyFile ?? copyFileSync;

  let directOk = false;
  try {
    rename(partial, absoluteTarget);
    directOk = true;
  } catch (error) {
    const code = errorCodeOf(error);
    if (!['EPERM', 'EEXIST', 'EBUSY'].includes(code)) {
      removeFileQuiet(partial);
      removeFileQuiet(journalFile);
      throw new DiagnosticsSourceError(mapWriteError(error));
    }
  }
  if (directOk) {
    // Direct replacement committed; no fallback journal/bak needed.
    removeFileQuiet(journalFile);
    await opts.onStep?.('verified');
    return { replaced: 'direct', bytes: opts.expectedBytes, sha256: opts.expectedSha256 };
  }

  // Fallback: journal already exists (phase prepared); copy target -> bak (never move).
  await opts.onStep?.('journal-prepared');

  const targetExisted = existsSync(absoluteTarget);
  if (targetExisted) {
    try {
      copyFile(absoluteTarget, bak);
      try { const bakFd = openSync(bak, 'r+'); try { fsyncSync(bakFd); } finally { closeSync(bakFd); } } catch { /* best effort fsync */ }
      const targetSha = sha256File(absoluteTarget);
      if (statSync(bak).size !== statSync(absoluteTarget).size || sha256File(bak) !== targetSha) {
        throw new DiagnosticsSourceError('DIAG_WRITE_FAILED');
      }
      const journal: PendingReplaceJournal = { ...baseJournal, phase: 'backed-up' };
      writePrivateFileSync(journalFile, JSON.stringify(journal));
    } catch (error) {
      removeFileQuiet(bak);
      removeFileQuiet(partial);
      removeFileQuiet(journalFile);
      if (error instanceof DiagnosticsSourceError) throw error;
      throw new DiagnosticsSourceError(mapWriteError(error));
    }
  }
  await opts.onStep?.('backed-up');

  try {
    const journal: PendingReplaceJournal = { ...baseJournal, phase: 'committing' };
    writePrivateFileSync(journalFile, JSON.stringify(journal));
    rename(partial, absoluteTarget);
  } catch (error) {
    if (targetExisted && existsSync(bak)) {
      try {
        rmSync(absoluteTarget, { force: true });
        rename(bak, absoluteTarget);
        removeFileQuiet(partial);
        removeFileQuiet(journalFile);
      } catch { /* keep journal+bak+partial for next recovery */ }
    } else {
      removeFileQuiet(partial);
      removeFileQuiet(journalFile);
    }
    if (error instanceof DiagnosticsSourceError) throw error;
    throw new DiagnosticsSourceError(mapWriteError(error));
  }
  await opts.onStep?.('committing');

  const verified = existsSync(absoluteTarget)
    && statSync(absoluteTarget).size === opts.expectedBytes
    && sha256File(absoluteTarget) === opts.expectedSha256;
  if (!verified) {
    let restored = false;
    if (existsSync(bak)) {
      try {
        rmSync(absoluteTarget, { force: true });
        rename(bak, absoluteTarget);
        restored = true;
      } catch { /* keep journal for recovery */ }
    }
    if (restored) {
      removeFileQuiet(partial);
      removeFileQuiet(journalFile);
    }
    throw new DiagnosticsSourceError('DIAG_WRITE_FAILED');
  }
  await opts.onStep?.('verified');
  removeFileQuiet(bak);
  await opts.onStep?.('bak-removed');
  removeFileQuiet(journalFile);
  await opts.onStep?.('journal-removed');
  return { replaced: 'fallback', bytes: opts.expectedBytes, sha256: opts.expectedSha256 };
}

export function createDiagnosticsStaging(dataDir: string, opId = randomUUID()): { dir: string; marker: StagingMarker } {
  const dir = join(tmpdir(), `sparkii-diag-${opId}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* Windows ACL inherited */ }
  const marker: StagingMarker = {
    v: 1, app: 'sparkii', appId: 'com.sparkii.desktop', dataDir: resolve(dataDir), pid: process.pid, createdAt: Date.now(), opId,
  };
  writePrivateFileSync(join(dir, 'staging.marker'), JSON.stringify(marker));
  return { dir, marker };
}

export function cleanupStagingDir(dir: string): void {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCodeOf(error) !== 'ESRCH';
  }
}

export function sweepStaleStaging(dataDir: string, opts: { tmpRoot?: string; now?: () => number } = {}): string[] {
  const root = opts.tmpRoot ?? tmpdir();
  const removed: string[] = [];
  let entries: string[];
  try { entries = readdirSync(root); } catch { return removed; }
  const wantedDataDir = resolve(dataDir);
  for (const name of entries) {
    if (!name.startsWith('sparkii-diag-')) continue;
    const dir = join(root, name);
    try {
      const info = lstatSync(dir);
      if (!info.isDirectory() || info.isSymbolicLink()) continue;
      const markerFile = join(dir, 'staging.marker');
      if (!existsSync(markerFile)) continue;
      let marker: Partial<StagingMarker>;
      try { marker = JSON.parse(readFileSync(markerFile, 'utf8')) as Partial<StagingMarker>; } catch { continue; }
      if (marker.v !== 1 || marker.app !== 'sparkii' || marker.appId !== 'com.sparkii.desktop') continue;
      if (typeof marker.dataDir !== 'string' || resolve(marker.dataDir) !== wantedDataDir) continue;
      if (typeof marker.pid !== 'number') continue;
      if (marker.pid === process.pid || pidAlive(marker.pid)) continue;
      rmSync(dir, { recursive: true, force: true });
      removed.push(dir);
    } catch { /* skip foreign/unreadable entries */ }
  }
  return removed;
}

function validateJournal(raw: unknown): PendingReplaceJournal | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (rec.v !== 2 || typeof rec.bundleId !== 'string' || typeof rec.target !== 'string'
    || typeof rec.bak !== 'string' || typeof rec.partial !== 'string'
    || typeof rec.expectedBytes !== 'number' || typeof rec.expectedSha256 !== 'string'
    || !['prepared', 'backed-up', 'committing'].includes(String(rec.phase))) return null;
  return rec as unknown as PendingReplaceJournal;
}

export function recoverPendingReplace(
  dataDir: string,
  opts: { backupDirs?: string[] } = {},
): { action: string; recovered: boolean } {
  const journalFile = journalPathFor(dataDir);
  const backupDirs = new Set(opts.backupDirs ?? []);
  let result: { action: string; recovered: boolean } = { action: 'none', recovered: false };
  if (existsSync(journalFile)) {
    let journal: PendingReplaceJournal | null = null;
    try { journal = validateJournal(JSON.parse(readFileSync(journalFile, 'utf8'))); } catch { journal = null; }
    if (!journal) {
      // Even when the journal JSON is corrupted/truncated, salvage any target/partial/bak paths still present in
      // the raw text so production callers do not need to know every previous save directory for orphan cleanup.
      try {
        const raw = readFileSync(journalFile, 'utf8');
        for (const match of raw.matchAll(/"(?:target|partial|bak)"\s*:\s*"((?:[^"\\]|\\.)*)"/g)) {
          try {
            const decoded = JSON.parse(`"${match[1]}"`) as string;
            if (decoded) backupDirs.add(dirname(decoded));
          } catch { /* ignore malformed path fragment */ }
        }
      } catch { /* ignore unreadable journal */ }
      removeFileQuiet(journalFile);
      result = { action: 'journal-invalid-cleaned', recovered: false };
    } else {
      const { target, bak, partial, expectedBytes, expectedSha256, phase } = journal;
      const targetExists = existsSync(target);
      const bakExists = existsSync(bak);
      const partialExists = existsSync(partial);
      const targetMatches = targetExists && statSync(target).size === expectedBytes && sha256File(target) === expectedSha256;
      if (targetMatches) {
        removeFileQuiet(bak);
        removeFileQuiet(partial);
        removeFileQuiet(journalFile);
        result = { action: 'committed-cleaned', recovered: true };
      } else if (!targetExists && bakExists) {
        try {
          mkdirSync(dirname(target), { recursive: true });
          renameSync(bak, target);
          removeFileQuiet(partial);
          removeFileQuiet(journalFile);
          result = { action: 'restored-old', recovered: true };
        } catch {
          result = { action: 'restore-failed', recovered: false };
        }
      } else if (!targetExists && partialExists) {
        const partialMatches = statSync(partial).size === expectedBytes && sha256File(partial) === expectedSha256;
        if (partialMatches) {
          try {
            mkdirSync(dirname(target), { recursive: true });
            renameSync(partial, target);
            removeFileQuiet(bak);
            removeFileQuiet(journalFile);
            result = { action: 'completed', recovered: true };
          } catch {
            result = { action: 'complete-failed', recovered: false };
          }
        } else {
          removeFileQuiet(partial);
          removeFileQuiet(journalFile);
          result = { action: 'prepared-cleaned', recovered: false };
        }
      } else if (targetExists && bakExists) {
        try {
          rmSync(target, { force: true });
          renameSync(bak, target);
          removeFileQuiet(partial);
          removeFileQuiet(journalFile);
          result = { action: 'restored-old', recovered: true };
        } catch {
          result = { action: 'restore-failed', recovered: false };
        }
      } else if (phase === 'prepared' && targetExists) {
        removeFileQuiet(bak);
        removeFileQuiet(partial);
        removeFileQuiet(journalFile);
        result = { action: 'prepared-cleaned', recovered: false };
      } else {
        result = { action: 'unresolved', recovered: false };
      }
    }
  }
  const cleanOrphanPartials = result.action === 'none' || result.action === 'journal-invalid-cleaned';
  for (const dir of backupDirs) {
    try {
      if (!existsSync(dir)) continue;
      for (const name of readdirSync(dir)) {
        if (name.startsWith('.sparkii-diag-bak-')) {
          const bak = join(dir, name);
          const bundleId = name.slice('.sparkii-diag-bak-'.length);
          const target = join(dir, bundleId);
          if (existsSync(target)) removeFileQuiet(bak);
          else {
            try { renameSync(bak, target); } catch { /* keep for manual recovery */ }
          }
          continue;
        }
        if (cleanOrphanPartials && /^\.[A-Za-z0-9_-]{1,64}\.partial$/.test(name)) {
          removeFileQuiet(join(dir, name));
        }
      }
    } catch { /* best effort */ }
  }
  return result;
}

export function stagingMarkerPath(dir: string): string {
  return join(dir, 'staging.marker');
}

export function basenameForError(file: string): string {
  return basename(file);
}
