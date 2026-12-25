import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  documentKindOf,
  grantDocumentPath,
  isDocumentPathAllowed,
  MAX_DOCUMENT_BYTES,
  normalizeDocPath,
  readGrantedDocumentBytes,
  resetGrantedDocumentPaths,
} from '../electron/main/document-bytes.js';

afterEach(() => {
  resetGrantedDocumentPaths();
});

describe('documentKindOf', () => {
  it('maps preview extensions only', () => {
    expect(documentKindOf('a.pdf')).toBe('pdf');
    expect(documentKindOf('a.DOCX')).toBe('docx');
    expect(documentKindOf('a.txt')).toBe('txt');
    expect(documentKindOf('.png')).toBe('image');
    expect(documentKindOf('.jpg')).toBe('image');
    expect(documentKindOf('.jpeg')).toBe('image');
    expect(documentKindOf('a.jpg')).toBe('image');
    expect(documentKindOf('photo.JPEG')).toBe('image');
    // 招标文件的报价表常是 Excel：允许走解析通道（document.read 支持 xlsx）。
    expect(documentKindOf('a.xlsx')).toBe('xlsx');
    expect(documentKindOf('a.XLSX')).toBe('xlsx');
    // 文本类资料（.md/.csv）按 txt 读字节：标书工作台导入需要它们。
    expect(documentKindOf('a.md')).toBe('txt');
    expect(documentKindOf('a.csv')).toBe('txt');
    expect(documentKindOf('a.doc')).toBeNull();
  });

  it('keeps the preview byte cap at 40MB', () => {
    expect(MAX_DOCUMENT_BYTES).toBe(40 * 1024 * 1024);
  });
});

describe('readGrantedDocumentBytes', () => {
  it('denies paths that were not chosen or in the session', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'doc-bytes-'));
    const path = join(dir, 'secret.txt');
    await writeFile(path, 'nope');
    await expect(readGrantedDocumentBytes(path, {})).resolves.toEqual({ error: 'denied' });
  });

  it('reads a granted png as image', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'doc-bytes-'));
    const path = join(dir, 'photo.png');
    await writeFile(path, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    grantDocumentPath(path);
    const result = await readGrantedDocumentBytes(path, {});
    expect(result).toMatchObject({ kind: 'image', fileName: 'photo.png', fileSize: 4 });
    if ('error' in result) throw new Error('expected bytes');
    expect(result.bytes.byteLength).toBe(4);
  });

  it('reads a granted txt file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'doc-bytes-'));
    const path = join(dir, 'contract.txt');
    await writeFile(path, 'hello contract');
    grantDocumentPath(path);
    const result = await readGrantedDocumentBytes(path, {});
    expect(result).toMatchObject({ kind: 'txt', fileName: 'contract.txt', fileSize: 14 });
    if ('error' in result) throw new Error('expected bytes');
    expect(new TextDecoder().decode(result.bytes)).toBe('hello contract');
  });

  it('allows a session input without a prior grant', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'doc-bytes-'));
    const path = join(dir, 'input.txt');
    await writeFile(path, 'from-session');
    const result = await readGrantedDocumentBytes(path, { inputs: [{ path }] });
    expect(result).toMatchObject({ kind: 'txt', fileName: 'input.txt' });
  });

  it('allows a file inside the session workspace', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'doc-bytes-'));
    const path = join(dir, 'inside.txt');
    await writeFile(path, 'ws');
    const result = await readGrantedDocumentBytes(path, { workspacePath: dir });
    expect(result).toMatchObject({ kind: 'txt', fileName: 'inside.txt' });
  });

  it('rejects unsupported extensions even when granted', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'doc-bytes-'));
    const path = join(dir, 'legacy.doc');
    await writeFile(path, 'doc');
    grantDocumentPath(path);
    await expect(readGrantedDocumentBytes(path, {})).resolves.toEqual({ error: 'unsupported' });
  });

  it('reads a granted xlsx as spreadsheet bytes (报价表导入)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'doc-bytes-'));
    const path = join(dir, '报价表.xlsx');
    await writeFile(path, Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    grantDocumentPath(path);
    const result = await readGrantedDocumentBytes(path, {});
    expect(result).toMatchObject({ kind: 'xlsx', fileName: '报价表.xlsx', fileSize: 4 });
  });

  it('returns missing when the granted file is gone', async () => {
    const path = join(tmpdir(), `gone-${Date.now()}.txt`);
    grantDocumentPath(path);
    await expect(readGrantedDocumentBytes(path, {})).resolves.toMatchObject({ error: 'missing', code: 'ENOENT' });
  });

  it('returns too_large when the file exceeds the cap', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'doc-bytes-'));
    const path = join(dir, 'big.txt');
    await writeFile(path, 'too-big');
    grantDocumentPath(path);
    await expect(readGrantedDocumentBytes(path, {}, { maxBytes: 3 })).resolves.toEqual({ error: 'too_large' });
  });

  it('treats slash-normalized paths as the same grant', () => {
    grantDocumentPath('C:\\tmp\\a.txt');
    expect(isDocumentPathAllowed('C:/tmp/a.txt', {})).toBe(true);
  });

  it('folds drive and path case on Windows', () => {
    expect(normalizeDocPath('C:\\Tmp\\A.txt', 'win32')).toBe('c:/tmp/a.txt');
    expect(normalizeDocPath('C:\\Tmp\\A.txt', 'linux')).toBe('C:/Tmp/A.txt');
  });
});
