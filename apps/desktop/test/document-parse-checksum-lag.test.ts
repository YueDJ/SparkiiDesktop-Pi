import { createHash } from 'node:crypto';
import { closeSync, mkdtempSync, openSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { verifyArchiveChecksum } from '../scripts/document-parse-checksum.mjs';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('document-parse archive SHA-256 streaming', () => {
  it('keeps main-thread lag < 50 ms for an 88 MiB archive', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkii-dp-lag-'));
    dirs.push(dir);
    const size = 88 * 1024 * 1024;
    const archive = join(dir, 'archive.7z.exe');
    const chunk = Buffer.alloc(1024 * 1024, 0x5a);
    const hash = createHash('sha256');
    const fd = openSync(archive, 'w');
    try {
      for (let written = 0; written < size; written += chunk.length) {
        const len = Math.min(chunk.length, size - written);
        const slice = len === chunk.length ? chunk : chunk.subarray(0, len);
        writeSync(fd, slice);
        hash.update(slice);
      }
    } finally {
      closeSync(fd);
    }
    const checksums = join(dir, 'checksums.json');
    const expected = hash.digest('hex');
    // JSON file creation is deliberately tiny; checksum parsing is synchronous but small.
    writeFileSyncJson(checksums, { archive: expected });

    let last = performance.now();
    let maxLag = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      const lag = now - last - 5;
      if (lag > maxLag) maxLag = lag;
      last = now;
    }, 5);
    try {
      await expect(verifyArchiveChecksum(archive, checksums)).resolves.toBe(expected);
    } finally {
      clearInterval(timer);
    }
    expect(maxLag).toBeLessThan(50);
  }, 30_000);
});

function writeFileSyncJson(path: string, value: unknown): void {
  // Keep this file self-contained without importing fs writeFileSync separately.
  const fd = openSync(path, 'w');
  try {
    writeSync(fd, Buffer.from(JSON.stringify(value), 'utf8'));
  } finally {
    closeSync(fd);
  }
}
