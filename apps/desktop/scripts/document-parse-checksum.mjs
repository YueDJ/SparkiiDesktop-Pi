import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { open } from 'node:fs/promises';

const HEX64 = /^[0-9a-fA-F]{64}$/;

const READ_CHUNK_BYTES = 512 * 1024;

export async function sha256File(path) {
  const hash = createHash('sha256');
  const handle = await open(path, 'r');
  const buf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  try {
    for (;;) {
      const { bytesRead } = await handle.read(buf, 0, READ_CHUNK_BYTES, null);
      if (bytesRead <= 0) break;
      hash.update(buf.subarray(0, bytesRead));
      // Cooperative yield after each bounded read; no per-chunk buffer allocation/GC spikes.
      await new Promise((resolve) => setImmediate(resolve));
    }
  } finally {
    await handle.close();
  }
  return hash.digest('hex');
}

export function readExpectedArchiveHash(checksumsPath) {
  if (!checksumsPath || !existsSync(checksumsPath)) {
    throw new Error('document-parse checksums.json missing');
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(checksumsPath, 'utf8'));
  } catch {
    throw new Error('document-parse checksums.json archive must be a 64-hex sha256');
  }
  const expected = parsed?.archive;
  if (typeof expected !== 'string' || !HEX64.test(expected)) {
    throw new Error('document-parse checksums.json archive must be a 64-hex sha256');
  }
  return expected;
}

export async function verifyArchiveChecksum(archivePath, checksumsPath) {
  const expected = readExpectedArchiveHash(checksumsPath);
  const actual = await sha256File(archivePath);
  if (actual.toLowerCase() !== expected.toLowerCase()) {
    throw new Error(`document-parse checksum mismatch: ${actual}`);
  }
  return actual;
}
