import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AtomicWriteError, atomicWriteText } from '../electron/main/security/atomic-file.js';

function dir() {
  return mkdtempSync(join(tmpdir(), 'sparkii-atomic-'));
}

describe('atomicWriteText', () => {
  it('creates a new file and leaves no temp files', async () => {
    const base = dir();
    const target = join(base, 'a.txt');
    expect(await atomicWriteText(target, 'hello')).toBe('created');
    expect(readFileSync(target, 'utf8')).toBe('hello');
    expect(readdirSync(base)).toEqual(['a.txt']);
  });

  it('replaces an existing file atomically', async () => {
    const base = dir();
    const target = join(base, 'a.txt');
    writeFileSync(target, 'old');
    expect(await atomicWriteText(target, 'new')).toBe('modified');
    expect(readFileSync(target, 'utf8')).toBe('new');
    expect(readdirSync(base)).toEqual(['a.txt']);
  });

  it('fails edit integrity when mustExist is true and target is missing', async () => {
    const target = join(dir(), 'missing.txt');
    await expect(atomicWriteText(target, 'x', { mustExist: true }))
      .rejects.toMatchObject({ code: 'ATOMIC_WRITE_FAILED' });
  });

  it('cleans the temp file and leaves the original untouched when beforeRename fails', async () => {
    const base = dir();
    const target = join(base, 'a.txt');
    writeFileSync(target, 'old-bytes');
    await expect(atomicWriteText(target, 'new', {
      beforeRename: async () => { throw new WorkspaceBackupStub(); },
    })).rejects.toMatchObject({ code: 'BACKUP_FAILED' });
    expect(readFileSync(target, 'utf8')).toBe('old-bytes');
    expect(readdirSync(base)).toEqual(['a.txt']);
  });
});

class WorkspaceBackupStub extends Error {
  readonly code = 'BACKUP_FAILED' as const;
  constructor() { super('backup failed'); }
}

it('rejects a directory target', async () => {
  const base = dir();
  const sub = join(base, 'sub');
  await import('node:fs/promises').then((fs) => fs.mkdir(sub));
  await expect(atomicWriteText(sub, 'x')).rejects.toBeInstanceOf(AtomicWriteError);
});

it('keeps existing content when beforeRename does not fail and writes target', async () => {
  const base = dir();
  const target = join(base, 'a.txt');
  writeFileSync(target, 'old');
  let called = 0;
  expect(await atomicWriteText(target, 'new', {
    beforeRename: async () => { called += 1; },
  })).toBe('modified');
  expect(called).toBe(1);
  expect(readFileSync(target, 'utf8')).toBe('new');
  expect(existsSync(target)).toBe(true);
  expect(readdirSync(base)).toEqual(['a.txt']);
});
