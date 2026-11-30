/**
 * Materialize renderer-supplied attachment bytes as a real file with its original
 * name and open it with the OS default handler.
 *
 * Why bytes and not a path: private attachments live in agent-data as `.bin`
 * blobs (the store has no reliable extension), and team attachments only exist on
 * the server until the user opens them. The renderer already holds the bytes for
 * both cases, so one IPC entry point keeps the trust surface small: main validates
 * the name/extension/size, writes into a fresh temp folder with 0600, and never
 * lets the renderer choose the destination path.
 *
 * Privacy: the temp copy is plaintext, so it is swept on every new open (older than
 * an hour) and on app quit; the UI says so for "我的商机" attachments.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';

/** Executable/script extensions are deliberately absent: opening them would run code. */
export const OPENABLE_EXTENSIONS: readonly string[] = [
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'csv', 'md', 'rtf', 'ofd',
  'png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'tif', 'tiff', 'zip',
];
const OPENABLE = new Set(OPENABLE_EXTENSIONS);
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_NAME = 120;
const SWEEP_OLDER_THAN_MS = 60 * 60_000;

export function sanitizeAttachmentName(name: unknown): string | null {
  if (typeof name !== 'string') return null;
  const cleaned = name
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[. ]+|[. ]+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') return null;
  if (cleaned.length <= MAX_NAME) return cleaned;
  // Truncate the stem, never the extension: a long but valid PDF must still open.
  const ext = extname(cleaned);
  if (!ext) return cleaned.slice(0, MAX_NAME);
  return `${cleaned.slice(0, MAX_NAME - ext.length).trim()}${ext}`;
}

/** Only the app window may ask main to materialize and open a file. */
export function isTrustedAttachmentSender(expected: number | undefined, actual: number | undefined): boolean {
  return expected !== undefined && actual !== undefined && expected === actual;
}

export function openableExtension(name: string): string | null {
  const ext = extname(name).replace(/^\./, '').toLowerCase();
  return ext && OPENABLE.has(ext) ? ext : null;
}

/** Drop leftover plaintext copies from earlier sessions. Failures are ignored. */
export async function sweepAttachmentTemp(tempRoot: string, olderThanMs = SWEEP_OLDER_THAN_MS): Promise<void> {
  let entries: string[];
  try { entries = await readdir(tempRoot); } catch { return; }
  const cutoff = Date.now() - olderThanMs;
  await Promise.all(entries.map(async (entry) => {
    const target = join(tempRoot, entry);
    try {
      const info = await stat(target);
      if (info.mtimeMs < cutoff) await rm(target, { recursive: true, force: true });
    } catch { /* entry vanished or is locked by the viewer */ }
  }));
}

export async function writeAttachmentForOpen(
  args: { name?: unknown; bytes?: unknown },
  tempRoot: string,
  open: (path: string) => Promise<string>,
): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  const name = sanitizeAttachmentName(args?.name);
  if (!name) return { ok: false, error: '附件名无效' };
  const extension = openableExtension(name);
  if (!extension) return { ok: false, error: '该文件类型不支持在本机直接打开，请先下载' };
  const bytes = args?.bytes;
  const buffer = bytes instanceof Uint8Array
    ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : bytes instanceof ArrayBuffer ? Buffer.from(bytes) : null;
  if (!buffer || buffer.byteLength === 0) return { ok: false, error: '附件内容为空' };
  if (buffer.byteLength > MAX_BYTES) return { ok: false, error: '附件超过 32 MB，请先下载后打开' };
  try {
    await sweepAttachmentTemp(tempRoot);
    const dir = join(tempRoot, randomUUID());
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const target = join(dir, name);
    await writeFile(target, buffer, { mode: 0o600, flag: 'wx' });
    const error = await open(target);
    if (error) return { ok: false, error };
    return { ok: true, path: target };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '无法打开附件' };
  }
}
