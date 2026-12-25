import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createReadGrantedDocumentBytes,
  grantDocumentPath,
  grantDocumentPathFromDrop,
  isCloudDocumentPath,
  isDocumentPathAllowed,
  readGrantedDocumentBytes,
  resetGrantedDocumentPaths,
} from '../electron/main/document-bytes.js';
import {
  DEFAULT_PREFLIGHT_ERROR_MESSAGE,
  documentErrorMessage,
  documentPreflightError,
  preflightErrorMessage,
} from '../shared/contract-review/document-errors.js';

afterEach(() => {
  resetGrantedDocumentPaths();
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
    expect(dirRes).toMatchObject({ ok: false, error: { code: 'DOCUMENT_MISSING' } });
    expect(isDocumentPathAllowed(join(dir, 'folder.pdf'), {})).toBe(false);
  });

  it('grants an existing supported document and keeps arbitrary paths denied', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'doc-drop-ok-'));
    const dropped = join(dir, '合同（中文路径）.pdf');
    const arbitrary = join(dir, 'other.pdf');
    await writeFile(dropped, '%PDF-1.4');
    await writeFile(arbitrary, '%PDF-1.4');

    await expect(readGrantedDocumentBytes(arbitrary, {})).resolves.toEqual({ error: 'denied' });
    const granted = await grantDocumentPathFromDrop(dropped);
    expect(granted).toEqual({ ok: true });
    expect(isDocumentPathAllowed(dropped, {})).toBe(true);
    expect(isDocumentPathAllowed(arbitrary, {})).toBe(false);
    const read = await readGrantedDocumentBytes(dropped, {});
    expect(read).toMatchObject({ kind: 'pdf', fileName: '合同（中文路径）.pdf' });
    expect(await readGrantedDocumentBytes(arbitrary, {})).toEqual({ error: 'denied' });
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

  it('retries a OneDrive/Files On-Demand read once and succeeds when hydration completes', async () => {
    let attempts = 0;
    const read = createReadGrantedDocumentBytes({
      stat: async () => ({ isFile: () => true, size: 4 }) as any,
      readFile: async () => {
        attempts += 1;
        if (attempts === 1) throw errnoError('EBUSY');
        return Buffer.from('%PDF');
      },
      isCloudPath: () => true,
      retryDelayMs: 0,
    });
    const path = 'D:/OneDrive/项目/合同.pdf';
    grantDocumentPath(path);
    const result = await read(path, {});
    expect(attempts).toBe(2);
    expect(result).toMatchObject({ kind: 'pdf', fileName: '合同.pdf', fileSize: 4 });
  });

  it('maps persistent OneDrive provider errors to cloud_not_local with no content leak', async () => {
    const read = createReadGrantedDocumentBytes({
      stat: async () => ({ isFile: () => true, size: 4 }) as any,
      readFile: async () => { throw errnoError('EBUSY', -16); },
      isCloudPath: () => true,
      retryDelayMs: 0,
    });
    const path = 'D:/OneDrive/项目/未下载.pdf';
    grantDocumentPath(path);
    const result = await read(path, {});
    expect(result).toMatchObject({ error: 'cloud_not_local', code: 'EBUSY', errno: -16 });
    expect(JSON.stringify(result)).not.toContain('synthetic failure');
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
    expect(documentErrorMessage('cloud_not_local')).toContain('尚未下载到本地');
    expect(documentPreflightError({ error: 'cloud_not_local', code: 'EIO', errno: 5 })).toMatchObject({
      code: 'DOCUMENT_CLOUD_NOT_LOCAL',
      fsCode: 'EIO',
      errno: 5,
    });
  });

  it('preflightErrorMessage prefers structured codes and never echoes raw JSON/stack content', () => {
    expect(preflightErrorMessage({ ok: false, error: { code: 'DOCUMENT_CLOUD_NOT_LOCAL', message: 'x' } }))
      .toContain('尚未下载到本地');
    expect(preflightErrorMessage({ code: 'DOCUMENT_PERMISSION_DENIED' })).toContain('访问权限');
    expect(preflightErrorMessage(new Error('{"stack":"secret"}'))).toBe(DEFAULT_PREFLIGHT_ERROR_MESSAGE);
    expect(preflightErrorMessage(new Error('at foo.ts:1\nsecret'))).toBe(DEFAULT_PREFLIGHT_ERROR_MESSAGE);
    expect(preflightErrorMessage({ error: { message: 'SECRET_BODY_SHOULD_NOT_LEAK' } })).not.toContain('SECRET_BODY_SHOULD_NOT_LEAK');
  });
});
