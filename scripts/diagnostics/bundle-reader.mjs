// Streaming read-only diagnostics bundle reader (yauzl) with strict entry/CRC/bomb checks.
import { createRequire } from 'node:module';
import { readFileSync, statSync } from 'node:fs';
import { isValidSessionId } from '../../apps/desktop/shared/diagnostics/schema.mjs';

const require = createRequire(import.meta.url);
const yauzl = require('yauzl');

export const FIXED_BUNDLE_FILES = new Set([
  'manifest.json', 'summary.md', 'events.jsonl', 'errors.jsonl', 'diagnostics.json', 'environment.txt', 'README.txt',
]);

export class BundleReadError extends Error {
  constructor(message) { super(message); this.name = 'BundleReadError'; }
}

let crcTable;
function getCrcTable() {
  if (crcTable) return crcTable;
  crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  return crcTable;
}
export function crc32(buffer) {
  const table = getCrcTable();
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) crc = table[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function allowedEntryName(name) {
  if (FIXED_BUNDLE_FILES.has(name)) return true;
  if (!name.startsWith('sessions/')) return false;
  const rest = name.slice('sessions/'.length);
  if (rest.includes('/') || !rest.endsWith('.jsonl')) return false;
  const sessionId = rest.slice(0, -'.jsonl'.length);
  return isValidSessionId(sessionId);
}

function validateEntryPath(name) {
  if (typeof name !== 'string' || name.length === 0) throw new BundleReadError('empty entry name');
  if (name.includes('\\')) throw new BundleReadError('backslash path rejected');
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) throw new BundleReadError('absolute path rejected');
  if (name.endsWith('/')) throw new BundleReadError('directory entry rejected');
  const parts = name.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) throw new BundleReadError('path traversal rejected');
}

function entryIsDirectoryOrLink(entry) {
  if (typeof entry.fileName !== 'string' || entry.fileName.endsWith('/')) return true;
  const external = (entry.externalFileAttributes >>> 16) & 0o170000;
  if (external === 0o040000 || external === 0o120000) return true;
  return false;
}

export async function readBundleZip(zipPath, opts = {}) {
  const allowUnknown = opts.allowUnknown === true;
  const maxEntries = opts.maxEntries ?? 64;
  const maxEntryBytes = opts.maxEntryBytes ?? 32 * 1024 * 1024;
  const maxTotalBytes = opts.maxTotalBytes ?? 64 * 1024 * 1024;
  const maxRatio = opts.maxCompressionRatio ?? 100;
  return await new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      try { if (zip) zip.close(); } catch { /* ignore */ }
      reject(error instanceof BundleReadError ? error : new BundleReadError(error instanceof Error ? error.message : 'invalid zip'));
    };
    let zip;
    try {
      const stat = statSync(zipPath);
      const maxZipBytes = opts.maxZipBytes ?? 128 * 1024 * 1024;
      if (!stat.isFile()) throw new BundleReadError('not a file');
      if (stat.size > maxZipBytes) throw new BundleReadError('zip file too large');
      const buffer = readFileSync(zipPath);
      yauzl.fromBuffer(buffer, { lazyEntries: true, autoClose: false, decodeStrings: true, validateEntrySizes: true, strictFileNames: true }, (err, opened) => {
        if (err || !opened) { fail(new BundleReadError('cannot open zip')); return; }
        zip = opened;
        const entries = new Map();
        const warnings = [];
        let entryCount = 0;
        let totalBytes = 0;
        const seenNames = new Set();
        const next = () => { try { zip.readEntry(); } catch (error) { fail(error); } };
        zip.on('error', (error) => fail(error));
        zip.on('end', () => {
          if (settled) return;
          settled = true;
          try { zip.close(); } catch { /* ignore */ }
          resolve({ entries, warnings });
        });
        zip.on('entry', (entry) => {
          try {
            if (settled) return;
            entryCount += 1;
            if (entryCount > maxEntries) throw new BundleReadError('too many entries');
            const name = entry.fileName;
            validateEntryPath(name);
            if (entryIsDirectoryOrLink(entry)) throw new BundleReadError('directory/symlink entry rejected');
            if (seenNames.has(name)) throw new BundleReadError('duplicate entry rejected');
            seenNames.add(name);
            if ((entry.generalPurposeBitFlag & 0x1) !== 0) throw new BundleReadError('encrypted entry rejected');
            if (entry.diskNumberStart !== undefined && entry.diskNumberStart !== 0) throw new BundleReadError('multi-disk zip rejected');
            const known = allowedEntryName(name);
            if (!known) {
              if (!allowUnknown) throw new BundleReadError('unknown entry rejected');
              warnings.push(`unknown entry ignored: ${name}`);
              next();
              return;
            }
            const uncompressed = Number(entry.uncompressedSize);
            const compressed = Number(entry.compressedSize);
            if (!Number.isSafeInteger(uncompressed) || uncompressed < 0 || !Number.isSafeInteger(compressed) || compressed < 0) {
              throw new BundleReadError('invalid entry sizes');
            }
            if (uncompressed > maxEntryBytes) throw new BundleReadError('entry too large: ' + name);
            if (uncompressed >= 4 * 1024 * 1024 && (compressed === 0 || uncompressed / compressed > maxRatio)) {
              throw new BundleReadError('compression ratio too high: ' + name);
            }
            totalBytes += uncompressed;
            if (totalBytes > maxTotalBytes) throw new BundleReadError('total uncompressed size too large');
            zip.openReadStream(entry, (streamErr, stream) => {
              if (streamErr || !stream) { fail(new BundleReadError('cannot read entry')); return; }
              const chunks = [];
              let readBytes = 0;
              stream.on('data', (chunk) => {
                readBytes += chunk.length;
                if (readBytes > maxEntryBytes || readBytes > uncompressed) {
                  try { stream.destroy(); } catch { /* ignore */ }
                  fail(new BundleReadError('entry exceeds declared size'));
                  return;
                }
                chunks.push(chunk);
              });
              stream.on('error', (error) => fail(error));
              stream.on('end', () => {
                if (settled) return;
                try {
                  if (readBytes !== uncompressed) throw new BundleReadError('entry size mismatch');
                  const data = Buffer.concat(chunks, readBytes);
                  const actualCrc = crc32(data);
                  if (actualCrc !== (entry.crc32 >>> 0)) throw new BundleReadError('entry CRC mismatch');
                  entries.set(name, data);
                  next();
                } catch (error) { fail(error); }
              });
            });
          } catch (error) { fail(error); }
        });
        next();
      });
    } catch (error) { fail(error); }
  });
}
