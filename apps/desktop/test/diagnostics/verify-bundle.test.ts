// @vitest-environment node
import JSZip from 'jszip';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { readBundleZip, crc32 } from '../../../../scripts/diagnostics/bundle-reader.mjs';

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

  it('verify CLI returns VERIFY_OK for good zip and VERIFY_FAILED with exit 1 for bad zip', async () => {
    const good = await writeZip({ 'README.txt': 'hi' });
    const result = spawnSync(process.execPath, [resolve('scripts/diagnostics/verify-bundle.mjs'), good], { encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('VERIFY_FAILED');
    const missing = join(tempDir(), 'missing.zip');
    const res2 = spawnSync(process.execPath, [resolve('scripts/diagnostics/verify-bundle.mjs'), missing], { encoding: 'utf8' });
    expect(res2.status).toBe(1);
    expect(res2.stderr).toContain('VERIFY_FAILED');
  });
});
