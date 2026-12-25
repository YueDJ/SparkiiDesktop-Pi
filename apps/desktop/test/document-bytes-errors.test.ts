import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createDroppedDocumentGranter,
  createReadGrantedDocumentBytes,
  DEFAULT_DOCUMENT_READ_RETRY_DELAYS_MS,
  grantDocumentPath,
  grantDocumentPathFromDrop,
  isCloudDocumentPath,
  isDocumentPathAllowed,
  isUnsafeDroppedPath,
  readGrantedDocumentBytes,
  resetGrantedDocumentPaths,
} from '../electron/main/document-bytes.js';
import {
  DEFAULT_PREFLIGHT_ERROR_MESSAGE,
  documentErrorMessage,
  documentPreflightError,
  hasFilePathLikeText,
  preflightErrorMessage,
} from '../shared/contract-review/document-errors.js';

afterEach(() => {
  resetGrantedDocumentPaths();
  vi.useRealTimers();
});

function errnoError(code: string, errno?: number): NodeJS.ErrnoException {
  const error = new Error(`${code}: synthetic failure`) as NodeJS.ErrnoException;
  error.code = code;
  if (errno !== undefined) error.errno = errno;
  return error;
}

describe('grantDocumentPathFromDrop', () => {
  it('rejects nonexistent paths, directories and unsupported extensions without granting them', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'doc-drop-grant-'));
    const missing = join(dir, 'gone.pdf');
    const badExt = join(dir, 'tool.exe');
    await writeFile(badExt, 'MZ');
    await mkdir(join(dir, 'folder.pdf'));

    const missingRes = await grantDocumentPathFromDrop(missing);
    expect(missingRes).toMatchObject({ ok: false, error: { code: 'DOCUMENT_MISSING' } });
    expect(isDocumentPathAllowed(missing, {})).toBe(false);

    const badExtRes = await grantDocumentPathFromDrop(badExt);
    expect(badExtRes).toMatchObject({ ok: false, error: { code: 'DOCUMENT_UNSUPPORTED' } });
    expect(isDocumentPathAllowed(badExt, {})).toBe(false);

    const dirRes = await grantDocumentPathFromDrop(join(dir, 'folder.pdf'));
    expect(dirRes).toMatchObject({ ok: false, error: { code: 'DOCUMENT_NOT_FILE' } });
    expect(isDocumentPathAllowed(join(dir, 'folder.pdf'), {})).toBe(false);
  });

  it('rejects UNC/device/relative/alias and trailing-dot/space paths before touching the filesystem', () => {
    const unsafe = [
      '\\\\\\\\server\\\\share\\\\contract.pdf',
      '//server/share/contract.pdf',
      '\\\\?\\C:\\tmp\\contract.pdf',
      '\\\\.\\pipe\\contract.pdf',
      'relative/contract.pdf',
      'C:relative.pdf',
      '/tmp/contract.pdf/',
      '/tmp/folder /contract.pdf',
      '/tmp/contract.pdf.',
      '/tmp/contract.pdf ',
      '/tmp/contract\u0000.pdf',
      `/tmp/${'a'.repeat(5000)}.pdf`,
    ];
    for (const path of unsafe) expect(isUnsafeDroppedPath(path)).toBe(true);
    expect(isUnsafeDroppedPath('/tmp/合同（中文）.pdf')).toBe(false);
    expect(isUnsafeDroppedPath('C:\\Users\\me\\合同.pdf')).toBe(false);
    expect(isUnsafeDroppedPath('C:\\Users\\me\\CON.pdf')).toBe(true);
  });

  it('rejects symlinks and symlink-resolved aliases without granting', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'doc-drop-symlink-'));
    const target = join(dir, 'real.pdf');
    const link = join(dir, 'link.pdf');
    const symlinkGranter = createDroppedDocumentGranter({
      lstat: async (path) => ({
        isFile: () => true,
        isSymbolicLink: () => path === link,
      }) as any,
      realpath: async (path) => path,
      isCloudPath: () => false,
    });
    const res = await symlinkGranter(link);
    expect(res).toMatchObject({ ok: false, error: { code: 'DOCUMENT_DENIED' } });
    expect(isDocumentPathAllowed(link, {})).toBe(false);

    // realpath 指向不同文件名（symlink/8.3 别名）也拒绝
    const aliasGranter = createDroppedDocumentGranter({
      lstat: async () => ({ isFile: () => true, isSymbolicLink: () => false }) as any,
      realpath: async () => target,
      isCloudPath: () => false,
    });
    const aliasRes = await aliasGranter(link);
    expect(aliasRes).toMatchObject({ ok: false, error: { code: 'DOCUMENT_DENIED' } });
    expect(isDocumentPathAllowed(link, {})).toBe(false);
  });

  it('canonicalizes an absolute path with .. and grants it with TTL', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'doc-drop-ok-'));
    const dropped = join(dir, 'sub', '..', '合同（中文路径）.pdf');
    const onDisk = join(dir, '合同（中文路径）.pdf');
    await mkdir(join(dir, 'sub'), { recursive: true });
    await writeFile(onDisk, '%PDF-1.4');
    const canonical = await realpath(onDisk);

    const granted = await grantDocumentPathFromDrop(dropped);
    expect(granted).toEqual({ ok: true, path: canonical });
    expect(isDocumentPathAllowed(canonical, {})).toBe(true);
    const read = await readGrantedDocumentBytes(canonical, {});
    expect(read).toMatchObject({ kind: 'pdf', fileName: '合同（中文路径）.pdf' });
  });

  it('expires drop grants after the TTL, keeps chooser grants valid, and keeps arbitrary paths denied', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'doc-drop-ttl-'));
    const dropped = join(dir, 'contract.pdf');
    const chosen = join(dir, 'chosen.pdf');
    const arbitrary = join(dir, 'other.pdf');
    await writeFile(dropped, '%PDF-1.4');
    await writeFile(chosen, '%PDF-1.4');
    await writeFile(arbitrary, '%PDF-1.4');
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-25T00:00:00.000Z'));

    await expect(readGrantedDocumentBytes(arbitrary, {})).resolves.toEqual({ error: 'denied' });
    grantDocumentPath(dropped, 'drop', { ttlMs: 1000 });
    grantDocumentPath(chosen, 'chooser');
    expect(isDocumentPathAllowed(dropped, {})).toBe(true);
    expect(isDocumentPathAllowed(chosen, {})).toBe(true);
    vi.advanceTimersByTime(1001);
    expect(isDocumentPathAllowed(dropped, {})).toBe(false);
    await expect(readGrantedDocumentBytes(dropped, {})).resolves.toEqual({ error: 'denied' });
    expect(isDocumentPathAllowed(chosen, {})).toBe(true);
    await expect(readGrantedDocumentBytes(chosen, {})).resolves.toMatchObject({ kind: 'pdf', fileName: 'chosen.pdf' });
    expect(isDocumentPathAllowed(arbitrary, {})).toBe(false);
  });

  it('re-checks canonical target on read so a drop grant cannot be redirected via symlink/.. alias or TOCTOU replacement', async () => {
    const real = '/tmp/real.pdf';
    const alias = '/tmp/link/../real.pdf';
    grantDocumentPath(alias, 'drop', { canonicalPath: real });
    const readAliasSymlink = createReadGrantedDocumentBytes({
      stat: async () => ({ isFile: () => true, size: 4 }) as any,
      readFile: async () => Buffer.from('%PDF'),
      lstat: async () => ({ isFile: () => true, isSymbolicLink: () => true }) as any,
      realpath: async () => real,
      isCloudPath: () => false,
    });
    await expect(readAliasSymlink(alias, {})).resolves.toEqual({ error: 'denied' });

    const readRedirected = createReadGrantedDocumentBytes({
      stat: async () => ({ isFile: () => true, size: 4 }) as any,
      readFile: async () => Buffer.from('%PDF'),
      lstat: async () => ({ isFile: () => true, isSymbolicLink: () => false }) as any,
      realpath: async () => '/tmp/evil.pdf',
      isCloudPath: () => false,
    });
    await expect(readRedirected(alias, {})).resolves.toEqual({ error: 'denied' });
  });
});

describe('readGrantedDocumentBytes typed errors', () => {
  it('maps ENOENT to missing with code/errno metadata only', async () => {
    const path = join(tmpdir(), `doc-enoent-${Date.now()}.txt`);
    grantDocumentPath(path);
    const result = await readGrantedDocumentBytes(path, {});
    expect(result).toMatchObject({ error: 'missing', code: 'ENOENT' });
    expect(result).not.toHaveProperty('bytes');
    expect(result).not.toHaveProperty('content');
  });

  it('maps EACCES/EPERM to permission_denied instead of swallowing as missing', async () => {
    const read = createReadGrantedDocumentBytes({
      stat: async () => ({ isFile: () => true, size: 10 }) as any,
      readFile: async () => { throw errnoError('EACCES', -13); },
      isCloudPath: () => false,
    });
    const path = 'C:/tmp/no-permission.pdf';
    grantDocumentPath(path);
    const result = await read(path, {});
    expect(result).toMatchObject({ error: 'permission_denied', code: 'EACCES', errno: -13 });
    expect(JSON.stringify(result)).not.toContain('synthetic failure');
  });

  it('retries a OneDrive/Files On-Demand read and succeeds when hydration completes', async () => {
    let attempts = 0;
    const delays: number[] = [];
    const read = createReadGrantedDocumentBytes({
      stat: async () => ({ isFile: () => true, size: 4 }) as any,
      readFile: async () => {
        attempts += 1;
        if (attempts < 3) throw errnoError('EBUSY');
        return Buffer.from('%PDF');
      },
      isCloudPath: () => true,
      sleep: async (ms) => { delays.push(ms); },
    });
    const path = 'D:/OneDrive/项目/合同.pdf';
    grantDocumentPath(path);
    const result = await read(path, {});
    expect(attempts).toBe(3);
    expect(delays).toEqual(DEFAULT_DOCUMENT_READ_RETRY_DELAYS_MS.slice(0, 2));
    expect(result).toMatchObject({ kind: 'pdf', fileName: '合同.pdf', fileSize: 4 });
  });

  it('maps persistent OneDrive provider errors to cloud_not_local after bounded retries with no content leak', async () => {
    let attempts = 0;
    const delays: number[] = [];
    const read = createReadGrantedDocumentBytes({
      stat: async () => ({ isFile: () => true, size: 4 }) as any,
      readFile: async () => { attempts += 1; throw errnoError('EBUSY', -16); },
      isCloudPath: () => true,
      sleep: async (ms) => { delays.push(ms); },
    });
    const path = 'D:/OneDrive/项目/未下载.pdf';
    grantDocumentPath(path);
    const result = await read(path, {});
    expect(attempts).toBe(1 + DEFAULT_DOCUMENT_READ_RETRY_DELAYS_MS.length);
    expect(delays).toEqual([...DEFAULT_DOCUMENT_READ_RETRY_DELAYS_MS]);
    expect(delays.reduce((sum, ms) => sum + ms, 0)).toBeLessThan(2000);
    expect(result).toMatchObject({ error: 'cloud_not_local', code: 'EBUSY', errno: -16 });
    expect(JSON.stringify(result)).not.toContain('synthetic failure');
  });

  it('does not misclassify a deleted cloud file as cloud_not_local and does not retry ENOENT', async () => {
    let attempts = 0;
    const delays: number[] = [];
    const read = createReadGrantedDocumentBytes({
      stat: async () => ({ isFile: () => true, size: 4 }) as any,
      readFile: async () => { attempts += 1; throw errnoError('ENOENT'); },
      isCloudPath: () => true,
      sleep: async (ms) => { delays.push(ms); },
    });
    const path = 'D:/OneDrive/项目/deleted.pdf';
    grantDocumentPath(path);
    const result = await read(path, {});
    expect(attempts).toBe(1);
    expect(delays).toEqual([]);
    expect(result).toMatchObject({ error: 'missing', code: 'ENOENT' });
  });

  it('maps non-cloud EBUSY/EIO to busy/io_error', async () => {
    const busy = createReadGrantedDocumentBytes({
      stat: async () => ({ isFile: () => true, size: 4 }) as any,
      readFile: async () => { throw errnoError('EBUSY', -16); },
      isCloudPath: () => false,
    });
    grantDocumentPath('C:/tmp/busy.pdf');
    await expect(busy('C:/tmp/busy.pdf', {})).resolves.toMatchObject({ error: 'busy', code: 'EBUSY' });

    const io = createReadGrantedDocumentBytes({
      stat: async () => ({ isFile: () => true, size: 4 }) as any,
      readFile: async () => { throw errnoError('EIO', -5); },
      isCloudPath: () => false,
    });
    grantDocumentPath('C:/tmp/io.pdf');
    await expect(io('C:/tmp/io.pdf', {})).resolves.toMatchObject({ error: 'io_error', code: 'EIO' });
  });

  it('recognizes OneDrive paths from env or folder segments', () => {
    expect(isCloudDocumentPath('D:/OneDrive/项目/a.pdf', { OneDrive: 'D:/OneDrive' }, 'win32')).toBe(true);
    expect(isCloudDocumentPath('C:/Users/me/OneDrive - Corp/a.pdf', {}, 'win32')).toBe(true);
    expect(isCloudDocumentPath('C:/tmp/a.pdf', {}, 'win32')).toBe(false);
  });
});

describe('user-facing document error copy', () => {
  it('maps each error code to actionable copy without leaking internals', () => {
    expect(documentErrorMessage('DOCUMENT_DENIED')).toContain('没有权限');
    expect(documentErrorMessage('DOCUMENT_PERMISSION_DENIED')).toContain('访问权限');
    expect(documentErrorMessage('DOCUMENT_CLOUD_NOT_LOCAL')).toContain('尚未下载到本地');
    expect(documentErrorMessage('DOCUMENT_CLOUD_NOT_LOCAL')).toContain('OneDrive');
    expect(documentErrorMessage('DOCUMENT_UNSUPPORTED')).toContain('暂不支持');
    expect(documentErrorMessage('DOCUMENT_MISSING')).toContain('不存在');
    expect(documentErrorMessage('DOCUMENT_PARSE_FAILED')).toContain('解析失败');
    expect(documentErrorMessage('DOCUMENT_NOT_FILE')).toContain('不能选择文件夹');
    expect(documentErrorMessage('cloud_not_local')).toContain('尚未下载到本地');
    expect(documentPreflightError({ error: 'cloud_not_local', code: 'EIO', errno: 5 })).toMatchObject({
      code: 'DOCUMENT_CLOUD_NOT_LOCAL',
      fsCode: 'EIO',
      errno: 5,
    });
  });

  it('preflightErrorMessage prefers structured codes and never echoes raw JSON/stack/paths', () => {
    expect(preflightErrorMessage({ ok: false, error: { code: 'DOCUMENT_CLOUD_NOT_LOCAL', message: 'x' } }))
      .toContain('尚未下载到本地');
    expect(preflightErrorMessage({ code: 'DOCUMENT_PERMISSION_DENIED' })).toContain('访问权限');
    expect(preflightErrorMessage(new Error('{"stack":"secret"}'))).toBe(DEFAULT_PREFLIGHT_ERROR_MESSAGE);
    expect(preflightErrorMessage(new Error('at foo.ts:1\nsecret'))).toBe(DEFAULT_PREFLIGHT_ERROR_MESSAGE);
    expect(preflightErrorMessage({ error: { message: 'SECRET_BODY_SHOULD_NOT_LEAK' } })).not.toContain('SECRET_BODY_SHOULD_NOT_LEAK');
    expect(preflightErrorMessage(new Error('无法读取文件 C:\\Users\\me\\合同.pdf'))).toBe(DEFAULT_PREFLIGHT_ERROR_MESSAGE);
    expect(preflightErrorMessage(new Error('无法读取文件 /home/me/合同.pdf'))).toBe(DEFAULT_PREFLIGHT_ERROR_MESSAGE);
    expect(preflightErrorMessage(new Error('无法读取 “C:\\Users\\me\\合同.pdf”'))).toBe(DEFAULT_PREFLIGHT_ERROR_MESSAGE);
    expect(hasFilePathLikeText('无法读取文件 /home/me/合同.pdf')).toBe(true);
    expect(hasFilePathLikeText('请选择合同文件或确认文件位置')).toBe(false);
  });
});
