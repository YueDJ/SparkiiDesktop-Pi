// @vitest-environment node
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cleanupStagingDir, createDiagnosticsStaging, recoverPendingReplace, sweepStaleStaging, writeBundleZip,
} from '../../electron/main/diagnostics/bundle-writer.js';
import { DiagnosticsSourceError } from '../../electron/main/diagnostics/source-errors.js';

const dirs: string[] = [];
function tempDir(prefix = 'sparkii-writer-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function sha(buf: Buffer): string { return createHash('sha256').update(buf).digest('hex'); }

describe('W5 bundle-writer crash safety', () => {
  it('writes target directly via partial rename and reports step order', async () => {
    const root = tempDir();
    const dataDir = join(root, 'data');
    const staging = join(root, 'staged.zip');
    const target = join(root, 'out', 'bundle.zip');
    const payload = Buffer.from('direct-payload-'.repeat(100));
    writeFileSync(staging, payload);
    const steps: string[] = [];
    const res = await writeBundleZip(staging, target, {
      dataDir, bundleId: 'b1', expectedBytes: payload.length, expectedSha256: sha(payload),
      onStep: (step) => { steps.push(step); },
    });
    expect(res).toEqual({ replaced: 'direct', bytes: payload.length, sha256: sha(payload) });
    expect(steps).toEqual(['partial-ready', 'verified']);
    expect(readFileSync(target)).toEqual(payload);
    expect(readdirSync(join(root, 'out'))).toEqual(['bundle.zip']);
  });

  it('falls back via journal + copy bak on EPERM then verifies and cleans journal/bak', async () => {
    const root = tempDir();
    const dataDir = join(root, 'data');
    const staging = join(root, 'staged.zip');
    const target = join(root, 'out', 'bundle.zip');
    mkdirSync(join(root, 'out'), { recursive: true });
    writeFileSync(target, 'old-target');
    const payload = Buffer.from('fallback-payload'.repeat(100));
    writeFileSync(staging, payload);
    const steps: string[] = [];
    let renameCalls = 0;
    const res = await writeBundleZip(staging, target, {
      dataDir, bundleId: 'b2', expectedBytes: payload.length, expectedSha256: sha(payload),
      onStep: (step) => { steps.push(step); },
      renameFile: (from, to) => {
        if (to === target) {
          renameCalls += 1;
          if (renameCalls === 1) throw Object.assign(new Error('busy'), { code: 'EPERM' });
        }
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('node:fs').renameSync(from, to);
      },
    });
    expect(res.replaced).toBe('fallback');
    expect(steps).toEqual(['partial-ready', 'journal-prepared', 'backed-up', 'committing', 'verified', 'bak-removed', 'journal-removed']);
    expect(readFileSync(target)).toEqual(payload);
    expect(readdirSync(join(root, 'out'))).toEqual(['bundle.zip']);
    expect(existsSync(join(dataDir, 'diagnostics', 'pending-replace.json'))).toBe(false);
  });

  it('recovers after crash at committing (new target committed; removes bak/journal)', async () => {
    const root = tempDir();
    const dataDir = join(root, 'data');
    const staging = join(root, 'staged.zip');
    const target = join(root, 'out', 'bundle.zip');
    mkdirSync(join(root, 'out'), { recursive: true });
    writeFileSync(target, 'old-target');
    const payload = Buffer.from('crash-commit-payload'.repeat(100));
    writeFileSync(staging, payload);
    let renameCalls = 0;
    await expect(writeBundleZip(staging, target, {
      dataDir, bundleId: 'b3', expectedBytes: payload.length, expectedSha256: sha(payload),
      onStep: (step) => { if (step === 'committing') throw new Error('simulated crash'); },
      renameFile: (from, to) => {
        if (to === target) {
          renameCalls += 1;
          if (renameCalls === 1) throw Object.assign(new Error('busy'), { code: 'EEXIST' });
        }
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('node:fs').renameSync(from, to);
      },
    })).rejects.toThrow('simulated crash');
    expect(readFileSync(target)).toEqual(payload);
    expect(existsSync(join(dataDir, 'diagnostics', 'pending-replace.json'))).toBe(true);
    const recovered = recoverPendingReplace(dataDir);
    expect(recovered).toEqual({ action: 'committed-cleaned', recovered: true });
    expect(readFileSync(target)).toEqual(payload);
    expect(readdirSync(join(root, 'out'))).toEqual(['bundle.zip']);
  });

  it('restores old target after crash at backed-up', async () => {
    const root = tempDir();
    const dataDir = join(root, 'data');
    const staging = join(root, 'staged.zip');
    const target = join(root, 'out', 'bundle.zip');
    mkdirSync(join(root, 'out'), { recursive: true });
    writeFileSync(target, 'old-target');
    const payload = Buffer.from('crash-backed-up'.repeat(100));
    writeFileSync(staging, payload);
    let renameCalls = 0;
    await expect(writeBundleZip(staging, target, {
      dataDir, bundleId: 'b4', expectedBytes: payload.length, expectedSha256: sha(payload),
      onStep: (step) => { if (step === 'backed-up') throw new Error('simulated crash'); },
      renameFile: (from, to) => {
        if (to === target) {
          renameCalls += 1;
          if (renameCalls === 1) throw Object.assign(new Error('busy'), { code: 'EPERM' });
        }
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('node:fs').renameSync(from, to);
      },
    })).rejects.toThrow('simulated crash');
    expect(readFileSync(target, 'utf8')).toBe('old-target');
    const recovered = recoverPendingReplace(dataDir);
    expect(recovered.action).toBe('restored-old');
    expect(readFileSync(target, 'utf8')).toBe('old-target');
    expect(existsSync(join(dataDir, 'diagnostics', 'pending-replace.json'))).toBe(false);
    expect(readdirSync(join(root, 'out'))).toEqual(['bundle.zip']);
  });

  it('maps ENOSPC/EACCES to stable error codes and cleans partial/journal on failure', async () => {
    const root = tempDir();
    const dataDir = join(root, 'data');
    const staging = join(root, 'staged.zip');
    const target = join(root, 'out', 'bundle.zip');
    const payload = Buffer.from('payload'.repeat(100));
    writeFileSync(staging, payload);
    await expect(writeBundleZip(staging, target, {
      dataDir, bundleId: 'b5', expectedBytes: payload.length, expectedSha256: sha(payload),
      renameFile: () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); },
    })).rejects.toMatchObject({ code: 'DIAG_DISK_FULL' });
    expect(existsSync(target)).toBe(false);
    expect(existsSync(join(root, 'out', '.b5.partial'))).toBe(false);

    await expect(writeBundleZip(staging, target, {
      dataDir, bundleId: 'b6', expectedBytes: payload.length, expectedSha256: sha(payload),
      renameFile: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); },
    })).rejects.toMatchObject({ code: 'DIAG_PERMISSION_DENIED' });
    expect(existsSync(target)).toBe(false);
  });

  it('maps fallback copy failure to DIAG_PERMISSION_DENIED and leaves old target untouched', async () => {
    const root = tempDir();
    const dataDir = join(root, 'data');
    const staging = join(root, 'staged.zip');
    const target = join(root, 'out', 'bundle.zip');
    mkdirSync(join(root, 'out'), { recursive: true });
    writeFileSync(target, 'old-target');
    const payload = Buffer.from('payload2'.repeat(100));
    writeFileSync(staging, payload);
    let first = true;
    await expect(writeBundleZip(staging, target, {
      dataDir, bundleId: 'b7', expectedBytes: payload.length, expectedSha256: sha(payload),
      renameFile: (from, to) => {
        if (first) { first = false; throw Object.assign(new Error('busy'), { code: 'EPERM' }); }
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('node:fs').renameSync(from, to);
      },
      copyFile: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); },
    })).rejects.toMatchObject({ code: 'DIAG_PERMISSION_DENIED' });
    expect(readFileSync(target, 'utf8')).toBe('old-target');
    expect(readdirSync(join(root, 'out'))).toEqual(['bundle.zip']);
    expect(existsSync(join(dataDir, 'diagnostics', 'pending-replace.json'))).toBe(false);
  });

  it('staging marker + sweep removes only dead-pid dirs for same dataDir and keeps foreign dirs', () => {
    const tmpRoot = tempDir('sparkii-diag-tmp-');
    const dataDir = join(tempDir(), 'data');
    const otherDataDir = join(tempDir(), 'other-data');
    const live = createDiagnosticsStaging(dataDir, 'live-op');
    const deadDir = join(tmpRoot, 'sparkii-diag-dead-op');
    mkdirSync(deadDir, { recursive: true });
    const deadMarker = { v: 1, app: 'sparkii', appId: 'com.sparkii.desktop', dataDir, pid: 2147483646, createdAt: 1, opId: 'dead-op' };
    writeFileSync(join(deadDir, 'staging.marker'), JSON.stringify(deadMarker));
    const foreignDir = join(tmpRoot, 'sparkii-diag-foreign-op');
    mkdirSync(foreignDir, { recursive: true });
    writeFileSync(join(foreignDir, 'staging.marker'), JSON.stringify({ ...deadMarker, dataDir: otherDataDir, opId: 'foreign-op' }));
    const missingMarker = join(tmpRoot, 'sparkii-diag-no-marker');
    mkdirSync(missingMarker, { recursive: true });
    // live staging is in real tmpdir; move its marker dir concept by checking sweep retains our pid.
    const removed = sweepStaleStaging(dataDir, { tmpRoot });
    expect(removed).toContain(deadDir);
    expect(existsSync(deadDir)).toBe(false);
    expect(existsSync(foreignDir)).toBe(true);
    expect(existsSync(missingMarker)).toBe(true);
    // live dir in real tmpdir remains (same pid)
    sweepStaleStaging(dataDir);
    expect(existsSync(live.dir)).toBe(true);
    cleanupStagingDir(live.dir);
    expect(existsSync(live.dir)).toBe(false);
  });

  it('recoverPendingReplace restores orphaned bak in backup dirs and validates invalid journal', () => {
    const root = tempDir();
    const dataDir = join(root, 'data');
    const outDir = join(root, 'out');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, '.sparkii-diag-bak-abc'), 'old-bak');
    recoverPendingReplace(dataDir, { backupDirs: [outDir] });
    expect(readFileSync(join(outDir, 'abc'), 'utf8')).toBe('old-bak');
    expect(existsSync(join(outDir, '.sparkii-diag-bak-abc'))).toBe(false);
    mkdirSync(join(dataDir, 'diagnostics'), { recursive: true });
    writeFileSync(join(dataDir, 'diagnostics', 'pending-replace.json'), '{invalid');
    expect(recoverPendingReplace(dataDir).action).toBe('journal-invalid-cleaned');
  });

  it('B5: cleans partial+journal when partial-ready hook or copy fails before fallback', async () => {
    const root = tempDir();
    const dataDir = join(root, 'data');
    const staging = join(root, 'staged.zip');
    const target = join(root, 'out', 'bundle.zip');
    const payload = Buffer.from('pre-journal-payload'.repeat(50));
    writeFileSync(staging, payload);
    await expect(writeBundleZip(staging, target, {
      dataDir, bundleId: 'b9', expectedBytes: payload.length, expectedSha256: sha(payload),
      onStep: (step) => { if (step === 'partial-ready') throw new Error('partial hook crash'); },
    })).rejects.toThrow('partial hook crash');
    expect(existsSync(target)).toBe(false);
    expect(readdirSync(join(root, 'out'))).toEqual([]);
    expect(existsSync(join(dataDir, 'diagnostics', 'pending-replace.json'))).toBe(false);

    // Missing staged source (copy failure): journal was written first, both must be cleaned.
    const missingStaging = join(root, 'missing.zip');
    await expect(writeBundleZip(missingStaging, target, {
      dataDir, bundleId: 'b10', expectedBytes: payload.length, expectedSha256: sha(payload),
    })).rejects.toMatchObject({ code: 'DIAG_WRITE_FAILED' });
    expect(existsSync(target)).toBe(false);
    expect(readdirSync(join(root, 'out'))).toEqual([]);
    expect(existsSync(join(dataDir, 'diagnostics', 'pending-replace.json'))).toBe(false);
  });

  it('B5: recovery cleans pre-rename prepared partial/journal and orphan partials after invalid journal', () => {
    const root = tempDir();
    const dataDir = join(root, 'data');
    const outDir = join(root, 'out');
    mkdirSync(outDir, { recursive: true });
    mkdirSync(join(dataDir, 'diagnostics'), { recursive: true });
    // Simulate crash after partial copy completed but before rename: journal phase prepared + valid partial.
    const payload = Buffer.from('complete-partial');
    const target = join(outDir, 'bundle.zip');
    const partial = join(outDir, '.b11.partial');
    writeFileSync(partial, payload);
    const journal = {
      v: 2, bundleId: 'b11', target, bak: join(outDir, '.sparkii-diag-bak-b11'), partial,
      expectedBytes: payload.length, expectedSha256: sha(payload), phase: 'prepared', createdAt: Date.now() - 10,
    };
    writeFileSync(join(dataDir, 'diagnostics', 'pending-replace.json'), JSON.stringify(journal));
    expect(recoverPendingReplace(dataDir)).toEqual({ action: 'completed', recovered: true });
    expect(readFileSync(target)).toEqual(payload);
    expect(readdirSync(outDir)).toEqual(['bundle.zip']);

    // Simulate crash mid-copy: partial size/hash invalid -> cleanup without target.
    const partial2 = join(outDir, '.b12.partial');
    writeFileSync(partial2, 'truncated');
    const target2 = join(outDir, 'bundle2.zip');
    writeFileSync(join(dataDir, 'diagnostics', 'pending-replace.json'), JSON.stringify({
      ...journal, bundleId: 'b12', target: target2, partial: partial2, expectedBytes: payload.length,
    }));
    expect(recoverPendingReplace(dataDir)).toEqual({ action: 'prepared-cleaned', recovered: false });
    expect(existsSync(partial2)).toBe(false);
    expect(existsSync(target2)).toBe(false);

    // Invalid/truncated journal still exposes target partial dir in raw text -> cleanup without caller backupDirs.
    const orphanPartial = join(outDir, '.b13.partial');
    writeFileSync(orphanPartial, 'sensitive-partial');
    writeFileSync(join(dataDir, 'diagnostics', 'pending-replace.json'), `{"bundleId":"b13","target":${JSON.stringify(target)},"partial":${JSON.stringify(orphanPartial)}`);
    expect(recoverPendingReplace(dataDir).action).toBe('journal-invalid-cleaned');
    expect(existsSync(orphanPartial)).toBe(false);
    // Explicit backupDirs path remains supported for fully unparseable journal text.
    const orphan2 = join(outDir, '.b14.partial');
    writeFileSync(orphan2, 'sensitive-partial-2');
    writeFileSync(join(dataDir, 'diagnostics', 'pending-replace.json'), '{invalid');
    expect(recoverPendingReplace(dataDir, { backupDirs: [outDir] }).action).toBe('journal-invalid-cleaned');
    expect(existsSync(orphan2)).toBe(false);
  });

  it('throws DiagnosticsSourceError-compatible codes on expected size mismatch', async () => {
    const root = tempDir();
    const staging = join(root, 'staged.zip');
    const target = join(root, 'out', 'bundle.zip');
    const payload = Buffer.from('abc');
    writeFileSync(staging, payload);
    await expect(writeBundleZip(staging, target, {
      dataDir: join(root, 'data'), bundleId: 'b8', expectedBytes: 999, expectedSha256: sha(payload),
    })).rejects.toBeInstanceOf(DiagnosticsSourceError);
  });
});
