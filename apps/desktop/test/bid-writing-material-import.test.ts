/**
 * 导入即解析（标书旅程第 1 步断点）：用户导入 PDF/DOCX/XLSX 时，
 * 除了原件字节，还要把解析出的正文落成 `input/<原名>.md` 并进项目私有索引，
 * 让 knowledge.search / 资料检索能命中招标文件里的条款。
 *
 * 这里用**真实字节**跑通：fixtures/native.docx 是仓库里已有的最小 docx，
 * 解析走主进程真实的 `executeDocumentRead`（mammoth 原生通道，不联网、不需要
 * Python 解析服务），工作区用临时目录做真实落盘，索引读回真实 chunks.json。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { executeDocumentRead } from '../electron/main/document-read.js';
import {
  MAX_PARSE_BYTES,
  derivedTextRel,
  importMaterialFiles,
  isParseableDocument,
  type MaterialImportApi,
} from '../agents/bid-writing/surface/material-import.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const DOCX_FIXTURE = join(HERE, 'fixtures', 'native.docx');

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
  roots.length = 0;
});

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'bid-import-'));
  roots.push(root);
  return root;
}

/**
 * A real-disk workspace api: every write lands under `root/`, so assertions read
 * the same bytes the user would see in the workspace tree.
 */
function makeApi(root: string) {
  const abs = (rel: string) => join(root, rel);
  const api = {
    workspaceWrite: vi.fn(async ({ path, content }: { path: string; content: string }) => {
      await mkdir(dirname(abs(path)), { recursive: true });
      await writeFile(abs(path), content, 'utf8');
      return { ok: true as const, op: 'write' as const, path };
    }),
    workspaceWriteBytes: vi.fn(async ({ path, bytesBase64 }: { path: string; bytesBase64: string }) => {
      await mkdir(dirname(abs(path)), { recursive: true });
      await writeFile(abs(path), Buffer.from(bytesBase64, 'base64'));
      return { ok: true as const, op: 'writeBytes' as const, path };
    }),
    workspaceRead: vi.fn(async ({ path }: { path: string }) => {
      try {
        return { ok: true as const, op: 'read' as const, path, content: await readFile(abs(path), 'utf8') };
      } catch {
        return { ok: false as const, code: 'INVALID' as const, reason: 'missing' };
      }
    }),
    workspaceList: vi.fn(async ({ path }: { path: string }) => {
      const base = path && path !== '.' ? abs(path) : root;
      try {
        return { ok: true as const, op: 'list' as const, path, entries: await readdir(base) };
      } catch {
        return { ok: true as const, op: 'list' as const, path, entries: [] as string[] };
      }
    }),
    // 真实解析通道：与 agent 侧 document.read 同一条管线（这里走原生 docx/xlsx/txt）。
    parseDocumentPreview: vi.fn(async (path: string) => {
      const out = await executeDocumentRead(
        { documents: [path] },
        { profileId: 'bid-writing', sessionId: 's1' },
        { enqueueParse: async () => ({ markdown: '', pages: [] }) },
      );
      if (!out.ok) return { ok: false as const, error: out.error?.message ?? '文档解析失败' };
      const data = out.data as { text?: string; engine?: string };
      return { ok: true as const, text: data.text ?? '', engine: data.engine };
    }),
  };
  return api as unknown as MaterialImportApi & typeof api;
}

function bufferOf(buf: Buffer): ArrayBuffer {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
}

describe('material-import helpers', () => {
  it('treats only pdf/docx/xlsx as parseable documents', () => {
    expect(isParseableDocument('招标文件.pdf')).toBe(true);
    expect(isParseableDocument('评分办法.DOCX')).toBe(true);
    expect(isParseableDocument('报价表.xlsx')).toBe(true);
    expect(isParseableDocument('资料.zip')).toBe(false);
    expect(isParseableDocument('说明.txt')).toBe(false);
  });

  it('derives the text file next to the original without eating its extension', () => {
    expect(derivedTextRel('input/招标文件.pdf')).toBe('input/招标文件.pdf.md');
  });
});

describe('importMaterialFiles — 导入即解析', () => {
  it('writes the docx text into input/ and indexes the real sentences', async () => {
    const root = await tempRoot();
    const api = makeApi(root);
    const bytes = bufferOf(await readFile(DOCX_FIXTURE));

    const out = await importMaterialFiles(api, {
      sessionId: 's1',
      workspacePath: root,
      files: [{ name: '招标文件.docx', bytes }],
    });

    expect(out.saved).toEqual(['招标文件.docx']);

    // 原件仍在
    const original = await readFile(join(root, 'input', '招标文件.docx'));
    expect(original.byteLength).toBe(bytes.byteLength);

    // 解析出的正文落成 input/<原名>.md
    const derived = await readFile(join(root, 'input', '招标文件.docx.md'), 'utf8');
    expect(derived).toContain('docx body text');
    expect(derived).toContain('由本地解析生成');
    expect(derived).not.toContain('由平台从');

    // manifest 里能同时找到原件与解析文本
    const manifest = await readFile(join(root, 'input', 'manifest.md'), 'utf8');
    expect(manifest).toContain('- 招标文件.docx');
    expect(manifest).toContain('- 招标文件.docx.md');

    // 索引里有来自该文件的真实文字，检索能命中
    const index = JSON.parse(await readFile(join(root, 'input', '.index', 'chunks.json'), 'utf8')) as {
      chunks: Array<{ file: string; text: string }>;
    };
    expect(index.chunks.some((c) => c.text.includes('docx body text'))).toBe(true);
    expect(out.materials.some((m) => m.name === '招标文件.docx')).toBe(true);
    expect(out.notices).toEqual([]);
  });

  it('surfaces parser meta.warnings (PDF table flattening) in the import notice', async () => {
    const root = await tempRoot();
    const api = makeApi(root);
    const pdf = Buffer.from('%PDF-1.4\n%%EOF\n');
    const warning = 'PDF 仅抽取文本层，表格结构未识别：单元格会被拍平成文字，如需保留表格请提供原 DOCX/XLSX。';
    const out = await importMaterialFiles({
      ...api,
      parseDocumentPreview: vi.fn(async () => ({
        ok: true as const,
        text: '招标文件正文',
        engine: 'native',
        meta: { fileName: '招标文件.pdf', pageCount: 2, warnings: [warning] },
      })),
    }, {
      sessionId: 's1',
      workspacePath: root,
      files: [{ name: '招标文件.pdf', bytes: bufferOf(pdf) }],
    });
    expect(out.saved).toEqual(['招标文件.pdf']);
    expect(out.notices.join('\n')).toContain('表格结构未识别');
    const derived = await readFile(join(root, 'input', '招标文件.pdf.md'), 'utf8');
    expect(derived).toContain('招标文件正文');
  });

  it('keeps the original and explains a scanned pdf in plain words', async () => {
    const root = await tempRoot();
    const api = makeApi(root);
    const scan = Buffer.from('%PDF-1.4\n%%EOF\n');

    const out = await importMaterialFiles({
      ...api,
      parseDocumentPreview: vi.fn(async () => ({ ok: true as const, text: '   \n\n ' })),
    }, {
      sessionId: 's1',
      workspacePath: root,
      files: [{ name: '扫描件.pdf', bytes: bufferOf(scan) }],
    });

    expect(out.saved).toEqual(['扫描件.pdf']);
    expect(out.notices.join('\n')).toContain('扫描件');
    expect(out.notices.join('\n')).toContain('已保留原件');
    expect(out.notices.join('\n')).toContain('document.read');
    expect(out.notices.join('\n')).not.toMatch(/worker|sidecar|OCR|Paddle|JSON-RPC/i);
    // 原件在、没有假造的空 .md
    expect((await readFile(join(root, 'input', '扫描件.pdf'))).byteLength).toBe(scan.byteLength);
    await expect(readFile(join(root, 'input', '扫描件.pdf.md'), 'utf8')).rejects.toThrow();
  });

  it('keeps the original and surfaces the parse error instead of failing silently', async () => {
    const root = await tempRoot();
    const api = makeApi(root);
    const pdf = Buffer.from('%PDF-1.7\n%%EOF\n');

    const out = await importMaterialFiles({
      ...api,
      parseDocumentPreview: vi.fn(async () => ({ ok: false as const, error: '文档解析服务未就绪' })),
    }, {
      sessionId: 's1',
      workspacePath: root,
      files: [{ name: '加密.pdf', bytes: bufferOf(pdf) }],
    });

    expect(out.saved).toEqual(['加密.pdf']);
    expect(out.notices.join('\n')).toContain('文档解析服务未就绪');
    expect(out.notices.join('\n')).toContain('已保留原件');
    expect((await readFile(join(root, 'input', '加密.pdf'))).byteLength).toBe(pdf.byteLength);
    await expect(readFile(join(root, 'input', '加密.pdf.md'), 'utf8')).rejects.toThrow();
  });

  it('skips parsing for oversized documents but still keeps the original', async () => {
    const root = await tempRoot();
    const api = makeApi(root);
    const big = Buffer.alloc(MAX_PARSE_BYTES + 1, 0x25);

    const out = await importMaterialFiles(api, {
      sessionId: 's1',
      workspacePath: root,
      files: [{ name: '大图纸.pdf', bytes: bufferOf(big) }],
    });

    expect(api.parseDocumentPreview).not.toHaveBeenCalled();
    expect(out.notices.join('\n')).toContain('20 MB');
    expect((await readFile(join(root, 'input', '大图纸.pdf'))).byteLength).toBe(big.byteLength);
  });

  it('leaves unsupported types (.zip) on the legacy path without crashing', async () => {
    const root = await tempRoot();
    const api = makeApi(root);
    const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]);

    const out = await importMaterialFiles(api, {
      sessionId: 's1',
      workspacePath: root,
      files: [
        { name: '附件.zip', bytes: bufferOf(zip) },
        { name: '评分办法.txt', bytes: bufferOf(Buffer.from('技术分 60 分', 'utf8')) },
      ],
    });

    expect(out.saved).toEqual(['附件.zip', '评分办法.txt']);
    expect(api.parseDocumentPreview).not.toHaveBeenCalled();
    expect((await readFile(join(root, 'input', '附件.zip'))).byteLength).toBe(zip.byteLength);
    // 文本资料仍按原文进索引
    const index = JSON.parse(await readFile(join(root, 'input', '.index', 'chunks.json'), 'utf8')) as {
      chunks: Array<{ file: string; text: string }>;
    };
    expect(index.chunks.some((c) => c.file === 'input/评分办法.txt' && c.text.includes('技术分 60 分'))).toBe(true);
    // 二进制原件不得以 utf8 乱码/base64 形式污染索引
    expect(index.chunks.every((c) => !/UEsDB|JVBER/.test(c.text))).toBe(true);
    expect(index.chunks.some((c) => c.file === 'input/附件.zip' && c.text.includes('document.read'))).toBe(true);
  });

  it('keeps readable Chinese attachment names and only strips path/illegal characters', async () => {
    const root = await tempRoot();
    const api = makeApi(root);
    const body = bufferOf(Buffer.from('验收资料', 'utf8'));

    const out = await importMaterialFiles(api, {
      sessionId: 's1',
      workspacePath: root,
      files: [{ name: '../发布稿-电子竞价文件-广东省阳江监狱（第二包）?.txt', bytes: body }],
    });

    expect(out.saved).toEqual(['发布稿-电子竞价文件-广东省阳江监狱（第二包）_.txt']);
    expect(out.materials.map((m) => m.name)).toContain('发布稿-电子竞价文件-广东省阳江监狱（第二包）_.txt');
    expect(await readFile(join(root, 'input', '发布稿-电子竞价文件-广东省阳江监狱（第二包）_.txt'), 'utf8')).toBe('验收资料');
    expect(await readFile(join(root, 'input', 'manifest.md'), 'utf8')).toContain('- 发布稿-电子竞价文件-广东省阳江监狱（第二包）_.txt');
  });

  it('does not clobber a file that already exists in input/', async () => {
    const root = await tempRoot();
    const api = makeApi(root);
    const first = bufferOf(Buffer.from('第一版', 'utf8'));
    const second = bufferOf(Buffer.from('第二版', 'utf8'));

    await importMaterialFiles(api, { sessionId: 's1', workspacePath: root, files: [{ name: '需求.txt', bytes: first }] });
    const out = await importMaterialFiles(api, {
      sessionId: 's1', workspacePath: root, files: [{ name: '需求.txt', bytes: second }],
    });

    expect(out.saved).toEqual(['需求_2.txt']);
    expect(await readFile(join(root, 'input', '需求.txt'), 'utf8')).toBe('第一版');
    expect(await readFile(join(root, 'input', '需求_2.txt'), 'utf8')).toBe('第二版');
  });
});
