import { describe, it, expect, vi, afterEach } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { readdir } from 'node:fs/promises';
import { fetchAndCacheDocument, resolveCachePath, safeCacheFileName, SAFE_CACHE_EXTENSIONS } from '../electron/main/rag-open.js';

let dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  dirs = [];
});

describe('fetchAndCacheDocument', () => {
  it('writes bytes once and skips fetch on the second call', async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'rag-cache-'));
    dirs.push(cacheDir);
    const fetchDocument = vi.fn(async () => new Uint8Array([1, 2, 3]));
    const first = await fetchAndCacheDocument({
      client: { fetchDocument },
      cacheDir,
      datasetId: 'law',
      documentId: 'd1',
      fileName: '高温作业津贴办法.pdf',
    });
    expect(first.path).toMatch(/d1\.pdf$/);
    expect(await readFile(first.path)).toEqual(Buffer.from([1, 2, 3]));
    expect(fetchDocument).toHaveBeenCalledTimes(1);

    const second = await fetchAndCacheDocument({
      client: { fetchDocument },
      cacheDir,
      datasetId: 'law',
      documentId: 'd1',
      fileName: '高温作业津贴办法.pdf',
    });
    expect(second.path).toBe(first.path);
    expect(fetchDocument).toHaveBeenCalledTimes(1);
  });

  it('keeps the same documentId in separate caches per backend', async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'rag-cache-'));
    dirs.push(cacheDir);
    const fetchDocument = vi.fn(async () => new Uint8Array([9, 9]));
    const rag = await fetchAndCacheDocument({
      client: { fetchDocument },
      cacheDir,
      backend: 'sparkiirag',
      datasetId: 'law',
      documentId: 'shared-doc',
      fileName: '办法.pdf',
    });
    const onto = await fetchAndCacheDocument({
      client: { fetchDocument },
      cacheDir,
      backend: 'sparkiionto',
      datasetId: 'd264d494',
      documentId: 'shared-doc',
      fileName: '办法.pdf',
    });
    const norm = (p: string) => p.replace(/\\/g, '/');
    expect(norm(rag.path)).toMatch(/\/sparkiirag\/law\/shared-doc\.pdf$/);
    expect(norm(onto.path)).toMatch(/\/sparkiionto\/d264d494\/shared-doc\.pdf$/);
    expect(onto.path).not.toBe(rag.path);
    expect(fetchDocument).toHaveBeenCalledTimes(2);
  });

  it('still reads the legacy flat cache path instead of re-downloading', async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'rag-cache-'));
    dirs.push(cacheDir);
    await writeFile(join(cacheDir, 'legacy.pdf'), Buffer.from([7]));
    const fetchDocument = vi.fn(async () => new Uint8Array([1]));
    const out = await fetchAndCacheDocument({
      client: { fetchDocument },
      cacheDir,
      backend: 'sparkiionto',
      datasetId: 'd264d494',
      documentId: 'legacy',
      fileName: 'legacy.pdf',
    });
    expect(out.path).toBe(join(cacheDir, 'legacy.pdf'));
    expect(fetchDocument).not.toHaveBeenCalled();
  });

  it('does not let a dataset id escape the cache directory', async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'rag-cache-'));
    dirs.push(cacheDir);
    const fetchDocument = vi.fn(async () => new Uint8Array([1]));
    const out = await fetchAndCacheDocument({
      client: { fetchDocument },
      cacheDir,
      backend: 'sparkiionto',
      datasetId: '../..',
      documentId: '../escape',
      fileName: 'a.pdf',
    });
    expect(out.path.startsWith(cacheDir)).toBe(true);
  });

  it('caches a 20MB document in full on success', async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'rag-cache-'));
    dirs.push(cacheDir);
    const bytes = new Uint8Array(20 * 1024 * 1024);
    bytes[0] = 1;
    bytes[bytes.length - 1] = 2;
    const fetchDocument = vi.fn(async () => bytes);
    const out = await fetchAndCacheDocument({
      client: { fetchDocument },
      cacheDir,
      backend: 'sparkiirag',
      datasetId: 'ds',
      documentId: 'big',
      fileName: '大文档.pdf',
    });
    expect((await readFile(out.path)).byteLength).toBe(bytes.byteLength);
    expect(fetchDocument).toHaveBeenCalledTimes(1);
  });

  it('whitelists safe cache extensions case-insensitively and drops unsafe names', () => {
    expect(SAFE_CACHE_EXTENSIONS.has('.pdf')).toBe(true);
    expect(safeCacheFileName('a.PDF')).toBe('.pdf');
    expect(safeCacheFileName('doc.docx')).toBe('.docx');
    expect(safeCacheFileName('evil.exe')).toBe('');
    expect(safeCacheFileName('secret.env')).toBe('');
    expect(safeCacheFileName(undefined)).toBe('');
  });

  it('resolveCachePath rejects traversal and escapes while allowing descendants', () => {
    const cacheDir = join(tmpdir(), 'rag-cache-root');
    expect(() => resolveCachePath(cacheDir, ['..'], 'x.pdf')).toThrow('cache path escapes rag-cache');
    expect(() => resolveCachePath(cacheDir, ['ds'], '../../x.pdf')).toThrow('cache path escapes rag-cache');
    const ok = resolveCachePath(cacheDir, ['sparkiirag', 'ds'], 'x.pdf');
    expect(relative(cacheDir, ok)).toBe(join('sparkiirag', 'ds', 'x.pdf'));
  });

  it('bounds sanitized segments and file names and never writes unsafe extensions', async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'rag-cache-'));
    dirs.push(cacheDir);
    const fetchDocument = vi.fn(async () => new Uint8Array([1, 2]));
    const out = await fetchAndCacheDocument({
      client: { fetchDocument },
      cacheDir,
      backend: 'sparkiirag',
      datasetId: 'd'.repeat(300),
      documentId: 'x'.repeat(300),
      fileName: 'long.PDF',
    });
    const parts = relative(cacheDir, out.path).split(/[\\/]/);
    expect(parts).toHaveLength(3);
    expect(parts[1]!.length).toBeLessThanOrEqual(120);
    expect(parts[2]!.length).toBeLessThanOrEqual(255);
    expect(parts[2]!.endsWith('.pdf')).toBe(true);
    const bad = await fetchAndCacheDocument({
      client: { fetchDocument }, cacheDir, backend: 'sparkiirag', datasetId: 'ds', documentId: 'doc1', fileName: 'evil.exe',
    });
    expect(bad.path.endsWith('.exe')).toBe(false);
    expect(existsSync(bad.path)).toBe(true);
  });

  it('leaves no cache file when the download fails or times out', async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'rag-cache-'));
    dirs.push(cacheDir);
    for (const [id, message] of [['fail', '原文下载失败（HTTP 500）'], ['slow', '原文下载超时（180 秒）']] as const) {
      const fetchDocument = vi.fn(async () => { throw new Error(message); });
      await expect(fetchAndCacheDocument({
        client: { fetchDocument },
        cacheDir,
        backend: 'sparkiirag',
        datasetId: 'ds',
        documentId: id,
        fileName: '文档.pdf',
      })).rejects.toThrow(message);
    }
    expect(await readdir(cacheDir)).toEqual([]);
  });
});
