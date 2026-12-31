// @vitest-environment node
import JSZip from 'jszip';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { readBundleZip, crc32 } from '../../../../scripts/diagnostics/bundle-reader.mjs';
import { buildBundle } from '../../electron/main/diagnostics/bundle-builder.js';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sparkii-verify-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function writeZip(files: Record<string, string | Buffer>, opts: { compress?: boolean } = {}): Promise<string> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) zip.file(name, content, { createFolders: false });
  const buf = await zip.generateAsync({ type: 'nodebuffer', ...(opts.compress === false ? { compression: 'STORE' } : { compression: 'DEFLATE' }) });
  const path = join(tempDir(), 'test.zip');
  writeFileSync(path, buf);
  return path;
}

describe('W5 bundle-reader + verify CLI', () => {
  it('crc32 matches known vector and reader verifies entry contents', async () => {
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
    const path = await writeZip({ 'README.txt': 'hello' });
    const { entries } = await readBundleZip(path);
    expect(entries.get('README.txt')?.toString('utf8')).toBe('hello');
  });

  it('rejects directory, traversal, backslash, duplicate, unknown and over-ratio entries', async () => {
    const dirPath = join(tempDir(), 'dir.zip');
    const z = new JSZip();
    z.file('sessions/', '');
    writeFileSync(dirPath, await z.generateAsync({ type: 'nodebuffer' }));
    await expect(readBundleZip(dirPath)).rejects.toThrow();

    const unknown = await writeZip({ 'evil.txt': 'x' });
    await expect(readBundleZip(unknown)).rejects.toThrow(/unknown entry/);
    const allowed = await readBundleZip(unknown, { allowUnknown: true });
    expect(allowed.warnings.length).toBe(1);

    const traversal = await writeZip({ '../README.txt': 'x' });
    await expect(readBundleZip(traversal)).rejects.toThrow();

    const backslash = await writeZip({ 'sessions\\evil.jsonl': 'x' });
    await expect(readBundleZip(backslash)).rejects.toThrow();

    const bomb = await writeZip({ 'README.txt': '0'.repeat(5 * 1024 * 1024) });
    await expect(readBundleZip(bomb)).rejects.toThrow(/compression ratio/);
  });

  it('r3 verify rejects a validly shaped bundle whose summary leaks a JSON quoted-key credential', async () => {
    const built = await buildBundle({
      bundleId: 'cli-leak-1', generatedAt: 2000,
      request: { range: '24h', includeSessions: false, keepFileNames: false },
      window: { from: 0, to: 5000, range: '24h', clamped: false },
      snapshot: {
        app: { version: '0.2.6', electron: '44', chrome: '140', node: '26', platform: 'win32', arch: 'x64' },
        runtime: { ready: true, bashVersion: '5', gitVersion: '2', fdVersion: '1', rgVersion: '1', fdReady: true, rgReady: true, error: null },
        platform: { state: 'live', managed: true, lastRequestId: null, managedSince: null, managedSaveFailed: false, legacyCleanupFailed: false, legacyCleanupErrorCode: null },
        knowledgeScrub: { at: null, scanned: null, scrubbed: null, failed: 0 },
        update: { phase: 'idle', currentVersion: '0.2.6', availableVersion: null, lastReason: 'none' },
        settingsSafe: { logLevel: 'info', maxAgents: 4, queueEnabled: true, chatDetailLevel: 'standard' },
        health: { logger: { ok: true, segments: 1 }, errorsDb: { ok: true, count: 0 }, auditDb: { ok: true, count: 0 }, privacyRecoveryFailed: false, privacyRecoveryCodes: [] },
        environment: { os: 'win32-x64', locale: 'zh-CN', timezone: 'UTC', displayScale: 1, runtimeProvisioned: true },
      },
      logSegments: [], auditRows: [], problems: { rows: [], totalGroups: 0, totalOccurrences: 0 },
    });
    const zip = await JSZip.loadAsync(built.zip);
    const summary = (await zip.file('summary.md')!.async('string')) + '\n{"password":"real secret"}\n';
    const summaryBuf = Buffer.from(summary, 'utf8');
    zip.file('summary.md', summaryBuf);
    const manifest = JSON.parse(await zip.file('manifest.json')!.async('string'));
    const meta = manifest.files.find((f: { path: string }) => f.path === 'summary.md');
    meta.bytes = summaryBuf.length;
    const { createHash } = await import('node:crypto');
    meta.sha256 = createHash('sha256').update(summaryBuf).digest('hex');
    zip.file('manifest.json', JSON.stringify(manifest));
    const path = join(tempDir(), 'leak.zip');
    writeFileSync(path, await zip.generateAsync({ type: 'nodebuffer' }));
    const res = spawnSync(process.execPath, [resolve('scripts/diagnostics/verify-bundle.mjs'), path], { encoding: 'utf8' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('summary.md failed privacy verification');
  });

  it('verify CLI returns VERIFY_OK (exit 0) for a complete valid bundle and VERIFY_FAILED (exit 1) for bad zip', async () => {
    const now = 10_000_000_000;
    const built = await buildBundle({
      bundleId: 'cli-good-1',
      generatedAt: now,
      request: { range: '24h', includeSessions: false, keepFileNames: false },
      window: { from: now - 86_400_000, to: now, range: '24h', clamped: false },
      snapshot: {
        app: { version: '0.2.6', electron: '44', chrome: '140', node: '26', platform: 'win32', arch: 'x64' },
        runtime: { ready: true, bashVersion: '5', gitVersion: '2', fdVersion: '1', rgVersion: '1', fdReady: true, rgReady: true, error: null },
        platform: { state: 'live', managed: true, lastRequestId: null, managedSince: null, managedSaveFailed: false, legacyCleanupFailed: false, legacyCleanupErrorCode: null },
        knowledgeScrub: { at: null, scanned: null, scrubbed: null, failed: 0 },
        update: { phase: 'idle', currentVersion: '0.2.6', availableVersion: null, lastReason: 'none' },
        settingsSafe: { logLevel: 'info', maxAgents: 4, queueEnabled: true, chatDetailLevel: 'standard' },
        health: { logger: { ok: true, segments: 1 }, errorsDb: { ok: true, count: 0 }, auditDb: { ok: true, count: 0 }, privacyRecoveryFailed: false, privacyRecoveryCodes: [] },
        environment: { os: 'win32-x64', locale: 'zh-CN', timezone: 'UTC', displayScale: 1, runtimeProvisioned: true },
      },
      logSegments: [],
      auditRows: [],
      problems: { rows: [], totalGroups: 0, totalOccurrences: 0 },
    });
    const good = join(tempDir(), 'good.zip');
    writeFileSync(good, built.zip);
    const result = spawnSync(process.execPath, [resolve('scripts/diagnostics/verify-bundle.mjs'), good], { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('VERIFY_OK');
    expect(result.stderr).not.toContain('VERIFY_FAILED');
    const bad = await writeZip({ 'README.txt': 'hi' });
    const failed = spawnSync(process.execPath, [resolve('scripts/diagnostics/verify-bundle.mjs'), bad], { encoding: 'utf8' });
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain('VERIFY_FAILED');
    const missing = join(tempDir(), 'missing.zip');
    const res2 = spawnSync(process.execPath, [resolve('scripts/diagnostics/verify-bundle.mjs'), missing], { encoding: 'utf8' });
    expect(res2.status).toBe(1);
    expect(res2.stderr).toContain('VERIFY_FAILED');
  });
});
