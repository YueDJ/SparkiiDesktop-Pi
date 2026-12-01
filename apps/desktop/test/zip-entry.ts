/**
 * Minimal ZIP entry reader for DOCX XML assertions in tests.
 *
 * Packer output is a plain ZIP with local file headers first, so walking the
 * local headers is enough — no dependency on a zip library being hoisted.
 */
import { inflateRawSync } from 'node:zlib';

export function zipText(bytes: Uint8Array | Buffer, name: string): string {
  const buf = Buffer.from(bytes);
  let i = 0;
  while (i + 30 <= buf.length && buf.readUInt32LE(i) === 0x04034b50) {
    const method = buf.readUInt16LE(i + 8);
    const compSize = buf.readUInt32LE(i + 18);
    const nameLen = buf.readUInt16LE(i + 26);
    const extraLen = buf.readUInt16LE(i + 28);
    const file = buf.subarray(i + 30, i + 30 + nameLen).toString();
    const start = i + 30 + nameLen + extraLen;
    const data = buf.subarray(start, start + compSize);
    if (file === name) {
      const raw = method === 0 ? data : inflateRawSync(data);
      return raw.toString('utf8');
    }
    i = start + compSize;
  }
  throw new Error(`zip entry not found: ${name}`);
}

/** Entry names in the archive (useful to find footer1.xml / header1.xml). */
export function zipNames(bytes: Uint8Array | Buffer): string[] {
  const buf = Buffer.from(bytes);
  const names: string[] = [];
  let i = 0;
  while (i + 30 <= buf.length && buf.readUInt32LE(i) === 0x04034b50) {
    const compSize = buf.readUInt32LE(i + 18);
    const nameLen = buf.readUInt16LE(i + 26);
    const extraLen = buf.readUInt16LE(i + 28);
    names.push(buf.subarray(i + 30, i + 30 + nameLen).toString());
    i = i + 30 + nameLen + extraLen + compSize;
  }
  return names;
}
