import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { executeDocumentRead, documentReadAuditSummary } from '../electron/main/document-read.js';
import { DOCUMENT_PARSE_NOT_READY } from '../electron/main/document-parse-layout.js';
import {
  DOCUMENT_PARSE_RENDER_NOT_READY,
  DOCUMENT_PARSE_STOPPED,
} from '../electron/main/document-parse-supervisor.js';
import { ParseRpcError, type RenderResult } from '../electron/main/document-parse-rpc.js';

const FORBIDDEN = /worker|sidecar|OCR|Paddle|JSON-RPC/i;
const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const ctx = { profileId: 'bid-writing', sessionId: 's1', actor: 'tester', agentDisplayName: '标书写作' };
const visionCtx = {
  ...ctx,
  supportsVision: true,
  imageLimits: { maxWidth: 1000, maxHeight: 1200, maxBytes: 200_000, jpegQuality: 70 },
};
const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  dirs.length = 0;
});

async function scanPdf(): Promise<{ dir: string; path: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'scan-vision-'));
  dirs.push(dir);
  const path = join(dir, 'scan.pdf');
  await writeFile(path, '%PDF-1.4\n%%EOF\n');
  return { dir, path };
}

function renderResult(over: Partial<RenderResult> = {}): RenderResult {
  const pages = Array.from({ length: 2 }, (_, index) => ({
    page: index + 1,
    total: 5,
    mimeType: 'image/jpeg' as const,
    data: `QUJDRA${index}=`,
    width: 800,
    height: 600,
    bytes: 1234,
  }));
  return {
    total: 5,
    pageStart: 1,
    pageLimit: 5,
    renderedPages: pages.map((p) => ({ page: p.page, width: p.width, height: p.height, bytes: p.bytes, quality: 80 })),
    truncated: true,
    remainingPages: 3,
    nextPage: 3,
    pages,
    ...over,
  };
}

const baseDeps = () => ({
  needsDocumentParse: () => false,
  ensureDocumentParse: async () => {},
  diskFreeBytes: async () => 10 * 1024 ** 3,
  needsRenderRuntime: () => false,
});

describe('scan/pdf vision routing (R3 truth table)', () => {
  it('falls back to vision page images when OCR fails and model supports images', async () => {
    const { path } = await scanPdf();
    const enqueueParse = vi.fn(async () => {
      throw new ParseRpcError('PARSE_FAILED', 'document parse failed');
    });
    const enqueueRender = vi.fn(async () => renderResult());
    const out = await executeDocumentRead({ documents: [path] }, visionCtx, {
      ...baseDeps(),
      enqueueParse,
      enqueueRender,
      probePdf: async () => ({ textLayer: '', pageCount: 5, pages: [] }),
    });
    expect(enqueueParse).toHaveBeenCalledTimes(1);
    expect(enqueueRender).toHaveBeenCalledWith(expect.objectContaining({
      path,
      fileName: 'scan.pdf',
      pageStart: 1,
      pageLimit: 5,
      maxWidth: 1000,
      maxHeight: 1200,
      maxBytes: 200_000,
      jpegQuality: 70,
    }));
    expect(out.ok).toBe(true);
    const data = out.data as {
      engine: string;
      text: string;
      meta: { pageCount: number; truncated: boolean; remainingPages: number; nextPage: number; warnings: string[] };
    };
    expect(data.engine).toBe('vision');
    expect(data.text).toContain('第 1-2 页');
    expect(data.text).toContain('pageStart=3');
    expect(data.text).not.toContain('QUJDRA');
    expect(data.meta.pageCount).toBe(5);
    expect(data.meta.truncated).toBe(true);
    expect(data.meta.remainingPages).toBe(3);
    expect(data.meta.nextPage).toBe(3);
    expect(data.meta.warnings.join('\n')).toContain('剩余 3 页');
    expect(out.images).toHaveLength(2);
    expect(out.images![0]).toMatchObject({ page: 1, total: 5, mimeType: 'image/jpeg', width: 800, height: 600, bytes: 1234 });
    expect(out.images![0]!.data).toBe('QUJDRA0=');
  });

  it('renders even when OCR model sentinel is missing (runtime decoupled)', async () => {
    const { path } = await scanPdf();
    const enqueueParse = vi.fn();
    const enqueueRender = vi.fn(async () => renderResult({ total: 1, truncated: false, remainingPages: 0, nextPage: null, pages: [{
      page: 1, total: 1, mimeType: 'image/jpeg', data: 'QQ==', width: 1, height: 1, bytes: 1,
    }] }));
    const out = await executeDocumentRead({ documents: [path] }, visionCtx, {
      ...baseDeps(),
      needsDocumentParse: () => true,
      ensureDocumentParse: async () => { throw new Error('missing models'); },
      needsRenderRuntime: () => false,
      enqueueParse,
      enqueueRender,
      probePdf: async () => ({ textLayer: '', pageCount: 1, pages: [] }),
    });
    expect(enqueueParse).not.toHaveBeenCalled();
    expect(enqueueRender).toHaveBeenCalledTimes(1);
    expect(out.ok).toBe(true);
    expect((out.data as { engine: string }).engine).toBe('vision');
  });

  it('passes pageStart/pageLimit for continuation reads', async () => {
    const { path } = await scanPdf();
    const enqueueRender = vi.fn(async () => renderResult({ pageStart: 4, truncated: false, remainingPages: 0, nextPage: null }));
    await executeDocumentRead({ documents: [path], pageStart: 4, pageLimit: 2 }, visionCtx, {
      ...baseDeps(),
      enqueueParse: async () => { throw new Error('boom'); },
      enqueueRender,
      probePdf: async () => ({ textLayer: '', pageCount: 5, pages: [] }),
    });
    expect(enqueueRender).toHaveBeenCalledWith(expect.objectContaining({ pageStart: 4, pageLimit: 2 }));
  });

  it('keeps low-quality OCR text and also returns vision images when supported', async () => {
    const { path } = await scanPdf();
    const enqueueRender = vi.fn(async () => renderResult());
    const out = await executeDocumentRead({ documents: [path] }, visionCtx, {
      ...baseDeps(),
      enqueueParse: async () => ({ markdown: '# 第 1 页\n模糊文字', pages: [{ page: 1, score: 0.1 }] }),
      enqueueRender,
      probePdf: async () => ({ textLayer: '', pageCount: 5, pages: [] }),
    });
    expect(out.ok).toBe(true);
    const data = out.data as { engine: string; text: string; meta: { warnings?: string[] } };
    expect(data.engine).toBe('vision');
    expect(data.text).toContain('模糊文字');
    expect(data.text).toContain('低置信度');
    expect(data.meta.warnings?.join('\n')).toContain('置信度较低');
    expect(out.images).toHaveLength(2);
  });

  it('low-quality OCR without vision keeps text and adds explicit low-quality warning', async () => {
    const { path } = await scanPdf();
    const enqueueRender = vi.fn();
    const out = await executeDocumentRead({ documents: [path] }, ctx, {
      ...baseDeps(),
      enqueueParse: async () => ({ markdown: '# 第 1 页\n模糊文字', pages: [{ page: 1, score: 0.1 }] }),
      enqueueRender,
      probePdf: async () => ({ textLayer: '', pageCount: 1, pages: [] }),
    });
    expect(enqueueRender).not.toHaveBeenCalled();
    expect(out.ok).toBe(true);
    expect(out.images).toBeUndefined();
    const data = out.data as { engine: string; text: string; meta: { warnings?: string[]; quality?: { score: number } } };
    expect(data.engine).toBe('structure');
    expect(data.text).toContain('模糊文字');
    expect(data.meta.quality?.score).toBeCloseTo(0.1);
    expect(data.meta.warnings?.join('\n')).toContain('置信度较低');
    expect(data.meta.warnings?.join('\n')).toContain('核对原文');
  });

  it('caps total page-image bytes per call and reports continuation metadata', async () => {
    const { path } = await scanPdf();
    const sixMb = 6 * 1024 * 1024;
    const pages = Array.from({ length: 4 }, (_, index) => ({
      page: index + 1,
      total: 4,
      mimeType: 'image/jpeg' as const,
      data: 'QQ==',
      width: 10,
      height: 10,
      bytes: sixMb,
    }));
    const out = await executeDocumentRead({ documents: [path] }, visionCtx, {
      ...baseDeps(),
      enqueueParse: async () => { throw new Error('boom'); },
      enqueueRender: async () => ({
        total: 4,
        pageStart: 1,
        pageLimit: 4,
        renderedPages: pages.map((p) => ({ page: p.page, width: 10, height: 10, bytes: sixMb, quality: 80 })),
        truncated: false,
        remainingPages: 0,
        nextPage: null,
        pages,
      }),
      probePdf: async () => ({ textLayer: '', pageCount: 4, pages: [] }),
    });
    expect(out.ok).toBe(true);
    expect(out.images).toHaveLength(2);
    const data = out.data as { text: string; meta: { truncated: boolean; remainingPages: number; nextPage: number; warnings?: string[] } };
    expect(data.meta.truncated).toBe(true);
    expect(data.meta.remainingPages).toBe(2);
    expect(data.meta.nextPage).toBe(3);
    expect(data.meta.warnings?.join('\n')).toContain('剩余 2 页');
    expect(data.text).toContain('pageStart=3');
  });

  it('keeps low-quality OCR text with warning when vision rendering fails', async () => {
    const { path } = await scanPdf();
    const out = await executeDocumentRead({ documents: [path] }, visionCtx, {
      ...baseDeps(),
      enqueueParse: async () => ({ markdown: '# 第 1 页\n模糊文字', pages: [{ page: 1, score: 0.1 }] }),
      enqueueRender: async () => { throw new ParseRpcError('CORRUPT', 'corrupt'); },
      probePdf: async () => ({ textLayer: '', pageCount: 1, pages: [] }),
    });
    expect(out.ok).toBe(true);
    const data = out.data as { engine: string; text: string; meta: { warnings?: string[] } };
    expect(data.engine).toBe('structure');
    expect(data.text).toContain('模糊文字');
    expect(data.meta.warnings?.join('\n')).toContain('未能生成页图');
  });

  it('returns explicit actionable error when OCR fails and model has no vision', async () => {
    const { path } = await scanPdf();
    const enqueueRender = vi.fn();
    const out = await executeDocumentRead({ documents: [path] }, ctx, {
      ...baseDeps(),
      enqueueParse: async () => { throw new ParseRpcError('PARSE_FAILED', 'document parse failed'); },
      enqueueRender,
      probePdf: async () => ({ textLayer: '', pageCount: 2, pages: [] }),
    });
    expect(enqueueRender).not.toHaveBeenCalled();
    expect(out.ok).toBe(false);
    expect(out.error?.message).not.toContain('document parse failed');
    expect(out.error?.message).toMatch(/无法解析|损坏/);
    expect(out.images).toBeUndefined();
  });

  it('returns explicit error when OCR returns empty text and model has no vision', async () => {
    const { path } = await scanPdf();
    const out = await executeDocumentRead({ documents: [path] }, ctx, {
      ...baseDeps(),
      enqueueParse: async () => ({ markdown: '   ', pages: [{ page: 1, score: 0.2 }] }),
      probePdf: async () => ({ textLayer: '', pageCount: 1, pages: [] }),
    });
    expect(out.ok).toBe(false);
    expect(out.error?.message).toContain('当前模型不支持图片识别');
    expect(out.error?.message).not.toMatch(FORBIDDEN);
  });

  it('does not fall back to vision after a user stop/abort', async () => {
    const { path } = await scanPdf();
    const enqueueRender = vi.fn();
    const out = await executeDocumentRead({ documents: [path] }, visionCtx, {
      ...baseDeps(),
      enqueueParse: async () => { throw new Error(DOCUMENT_PARSE_STOPPED); },
      enqueueRender,
      probePdf: async () => ({ textLayer: '', pageCount: 2, pages: [] }),
    });
    expect(enqueueRender).not.toHaveBeenCalled();
    expect(out).toEqual({ ok: false, error: { code: 'CONNECTOR_IO', message: DOCUMENT_PARSE_STOPPED } });
  });

  it('returns NOT_READY for OCR unavailable when model has no vision (locked copy preserved)', async () => {
    const { path } = await scanPdf();
    const out = await executeDocumentRead({ documents: [path] }, ctx, {
      needsDocumentParse: () => true,
      ensureDocumentParse: async () => { throw new Error('missing'); },
      enqueueParse: vi.fn(),
      probePdf: async () => ({ textLayer: '', pageCount: 1, pages: [] }),
    });
    expect(out).toEqual({ ok: false, error: { code: 'CONNECTOR_IO', message: DOCUMENT_PARSE_NOT_READY } });
  });

  it('errors clearly when render runtime is missing even if OCR models missing too', async () => {
    const { path } = await scanPdf();
    const out = await executeDocumentRead({ documents: [path] }, visionCtx, {
      needsDocumentParse: () => false,
      ensureDocumentParse: async () => {},
      needsRenderRuntime: () => true,
      enqueueParse: async () => { throw new ParseRpcError('PARSE_FAILED', 'document parse failed'); },
      probePdf: async () => ({ textLayer: '', pageCount: 1, pages: [] }),
    });
    expect(out.ok).toBe(false);
    expect(out.error?.message).toBe(DOCUMENT_PARSE_RENDER_NOT_READY);
    expect(out.error?.message).not.toMatch(FORBIDDEN);
  });
});

describe('document.read error grading (R1-B)', () => {
  it('reports missing file without spawning parse or render', async () => {
    const enqueueParse = vi.fn();
    const enqueueRender = vi.fn();
    const out = await executeDocumentRead({ documents: ['/no/such/dir/missing.pdf'] }, ctx, {
      enqueueParse,
      enqueueRender,
    });
    expect(out.ok).toBe(false);
    expect(out.error?.message).toContain('文件不存在或路径已失效');
    expect(out.error?.message).not.toMatch(FORBIDDEN);
    expect(enqueueParse).not.toHaveBeenCalled();
    expect(enqueueRender).not.toHaveBeenCalled();
  });

  it('reports directory path clearly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'scan-dir-'));
    dirs.push(dir);
    await mkdir(join(dir, 'folder.pdf'));
    const out = await executeDocumentRead({ documents: [join(dir, 'folder.pdf')] }, ctx, { enqueueParse: vi.fn() });
    expect(out.ok).toBe(false);
    expect(out.error?.message).toContain('文件夹');
  });

  it('real probePdf encrypted fixture returns encrypted copy even with OCR not ready and no vision', async () => {
    const path = join(fixtures, 'encrypted.pdf');
    const enqueueParse = vi.fn();
    const enqueueRender = vi.fn();
    const out = await executeDocumentRead({ documents: [path] }, ctx, {
      needsDocumentParse: () => true,
      ensureDocumentParse: async () => { throw new Error('OCR models missing'); },
      diskFreeBytes: async () => 10 * 1024 ** 3,
      enqueueParse,
      enqueueRender,
    });
    expect(out.ok).toBe(false);
    expect(out.error?.message).toContain('已加密');
    expect(out.error?.message).not.toMatch(FORBIDDEN);
    expect(enqueueParse).not.toHaveBeenCalled();
    expect(enqueueRender).not.toHaveBeenCalled();
  });

  it('real probePdf text PDF fixture stays native without OCR/render', async () => {
    const enqueueParse = vi.fn();
    const enqueueRender = vi.fn();
    const out = await executeDocumentRead({ documents: [join(fixtures, 'electronic.pdf')] }, {
      ...ctx,
      supportsVision: true,
    }, { enqueueParse, enqueueRender });
    expect(out.ok).toBe(true);
    const data = out.data as { engine: string; text: string };
    expect(data.engine).toBe('native');
    expect(data.text).toContain('selectable electronic contract');
    expect(enqueueParse).not.toHaveBeenCalled();
    expect(enqueueRender).not.toHaveBeenCalled();
  });

  it('real probePdf corrupt fixture falls through to actionable parse error', async () => {
    const out = await executeDocumentRead({ documents: [join(fixtures, 'corrupt.pdf')] }, ctx, {
      ...baseDeps(),
      enqueueParse: async () => { throw new ParseRpcError('PARSE_FAILED', 'document parse failed'); },
    });
    expect(out.ok).toBe(false);
    expect(out.error?.message).not.toContain('document parse failed');
    expect(out.error?.message).toContain('已损坏');
    expect(out.error?.message).not.toMatch(FORBIDDEN);
  });

  it('maps encrypted PDF probe failure to actionable copy', async () => {
    const { path } = await scanPdf();
    const enqueueParse = vi.fn();
    const out = await executeDocumentRead({ documents: [path] }, ctx, {
      enqueueParse,
      probePdf: async () => {
        const err = new Error('Password required');
        err.name = 'PasswordException';
        throw err;
      },
    });
    expect(out.ok).toBe(false);
    expect(out.error?.message).toContain('已加密');
    expect(out.error?.message).not.toMatch(FORBIDDEN);
    expect(enqueueParse).not.toHaveBeenCalled();
  });

  it('maps corrupt/parse RPC failure to Chinese message without bare document parse failed', async () => {
    const { path } = await scanPdf();
    const out = await executeDocumentRead({ documents: [path] }, ctx, {
      ...baseDeps(),
      enqueueParse: async () => { throw new ParseRpcError('CORRUPT', 'document parse failed'); },
      probePdf: async () => ({ textLayer: '', pageCount: 1, pages: [] }),
    });
    expect(out.ok).toBe(false);
    expect(out.error?.message).not.toContain('document parse failed');
    expect(out.error?.message).toContain('已损坏');
    expect(out.error?.message).not.toMatch(FORBIDDEN);
  });

  it('maps timeout to retryable Chinese copy', async () => {
    const { path } = await scanPdf();
    const out = await executeDocumentRead({ documents: [path] }, ctx, {
      ...baseDeps(),
      enqueueParse: async () => { throw new ParseRpcError('TIMEOUT', 'timeout'); },
      probePdf: async () => ({ textLayer: '', pageCount: 1, pages: [] }),
    });
    expect(out.ok).toBe(false);
    expect(out.error?.message).toContain('超时');
  });

  it('does not OCR or render native text PDFs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'native-pdf-'));
    dirs.push(dir);
    const path = join(dir, 'contract.pdf');
    await writeFile(path, 'x');
    const enqueueParse = vi.fn();
    const enqueueRender = vi.fn();
    const page = '甲方应当在本合同生效后十个工作日内支付预付款。';
    const out = await executeDocumentRead({ documents: [path] }, visionCtx, {
      enqueueParse,
      enqueueRender,
      probePdf: async () => ({
        textLayer: Array.from({ length: 6 }, () => page).join('\n'),
        pageCount: 6,
        pages: Array.from({ length: 6 }, () => page),
      }),
    });
    expect(out.ok).toBe(true);
    expect((out.data as { engine: string }).engine).toBe('native');
    expect(enqueueParse).not.toHaveBeenCalled();
    expect(enqueueRender).not.toHaveBeenCalled();
  });

  it('audit summary for vision omits image base64 and body text', () => {
    const secret = 'QUJDREVGR0hJSktMTU5PUA==';
    const summary = documentReadAuditSummary(
      { documents: ['C:/docs/scan.pdf'] },
      {
        ok: true,
        data: {
          text: '已附上第 1-2 页图片',
          engine: 'vision',
          meta: { fileName: 'scan.pdf', pageCount: 5 },
        },
        images: [{ page: 1, total: 5, mimeType: 'image/jpeg', data: secret, width: 1, height: 1, bytes: 1 }],
      },
    );
    expect(summary).toContain('scan.pdf');
    expect(summary).toContain('vision');
    expect(summary).not.toContain(secret);
    expect(summary).not.toContain('已附上');
  });
});
