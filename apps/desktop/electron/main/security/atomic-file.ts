import { randomUUID } from 'node:crypto';
import { lstat, open, rename, rm, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

export class AtomicWriteError extends Error {
  constructor(
    public readonly code: 'IO_FAILED' | 'ATOMIC_WRITE_FAILED' | 'BACKUP_FAILED',
    message: string,
  ) {
    super(message);
    this.name = 'AtomicWriteError';
  }
}

export interface AtomicWriteOptions {
  mustExist?: boolean;
  beforeRename?: () => Promise<void>;
}

async function writeAtomicBuffer(
  target: string,
  data: string | Buffer,
  encoding: 'utf8' | undefined,
  opts: AtomicWriteOptions,
): Promise<'created' | 'modified'> {
  const temp = join(dirname(target), `.${basename(target)}.sparkii-${randomUUID()}.tmp`);
  let handle: FileHandle | undefined;
  try {
    const current = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (opts.mustExist && !current) {
      throw new AtomicWriteError('ATOMIC_WRITE_FAILED', 'edit target does not exist');
    }
    if (current?.isSymbolicLink()) {
      throw new AtomicWriteError('ATOMIC_WRITE_FAILED', 'write target is a symbolic link');
    }
    if (current && !current.isFile()) {
      throw new AtomicWriteError('ATOMIC_WRITE_FAILED', 'write target is not a file');
    }
    handle = await open(temp, 'wx');
    if (encoding) {
      await handle.writeFile(data as string, encoding);
    } else {
      await handle.writeFile(data as Buffer);
    }
    await handle.sync();
    await handle.close();
    handle = undefined;
    await opts.beforeRename?.();
    await rename(temp, target);
    return current ? 'modified' : 'created';
  } catch (error) {
    try { await handle?.close(); } catch { /* already closed */ }
    try { await rm(temp, { force: true }); } catch { /* cleanup best effort */ }
    if (error && typeof error === 'object' && 'code' in error) throw error;
    throw new AtomicWriteError(
      'ATOMIC_WRITE_FAILED',
      error instanceof Error ? error.message : String(error),
    );
  }
}

export async function atomicWriteText(
  target: string,
  content: string,
  opts: AtomicWriteOptions = {},
): Promise<'created' | 'modified'> {
  return writeAtomicBuffer(target, content, 'utf8', opts);
}

export async function atomicWriteBytes(
  target: string,
  buffer: Buffer,
  opts: AtomicWriteOptions = {},
): Promise<'created' | 'modified'> {
  return writeAtomicBuffer(target, buffer, undefined, opts);
}
