/**
 * Real-machine verification entry (skipped unless env is provided).
 * Run with:
 *   SPARKII_REAL_SCAN_PDF=<tmp copy of real scanned pdf> \
 *   SPARKII_REAL_RENDER_PY=<python with Pillow+pypdfium2> \
 *   pnpm vitest run apps/desktop/test/scan-pdf-realmachine.test.ts
 * Never reads/writes owner project data; only a temporary copy is used.
 */
import { spawnSync } from 'node:child_process';
import { cp, copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { documentReadAuditSummary, executeDocumentRead } from '../electron/main/document-read.js';
import { DOCUMENT_PARSE_NOT_READY } from '../electron/main/document-parse-layout.js';
import type { RenderResult } from '../electron/main/document-parse-rpc.js';

const sourcePdf = process.env.SPARKII_REAL_SCAN_PDF;
const renderPython = process.env.SPARKII_REAL_RENDER_PY;
const sourceProject = process.env.SPARKII_REAL_PROJECT;
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  dirs.length = 0;
});

async function tempCopy(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'scan-real-'));
  dirs.push(dir);
  const copy = join(dir, '29f.pdf');
  await copyFile(sourcePdf!, copy);
  return copy;
}

function renderWithPython(path: string): RenderResult {
  const pkg = join(process.cwd(), 'packages/document-parse');
  const script = [
    'import json,sys',
    'from sparkii_document_parse import light_ocr',
    's=light_ocr.render_pdf_pages(sys.argv[1],page_start=1,page_limit=5,max_width=2000,max_height=2000,max_bytes=4718592,jpeg_quality=80)',
    'pages=[f for f in s["frames"]]',
    'print(json.dumps({"total":s["total"],"pageStart":s["pageStart"],"pageLimit":s["pageLimit"],"truncated":s["truncated"],"remainingPages":s["remainingPages"],"nextPage":s["nextPage"],"pages":pages}))',
  ].join('\n');
  const out = spawnSync(renderPython!, ['-c', script, path], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, PYTHONPATH: pkg },
  });
  if (out.status !== 0) throw new Error(`render python failed: ${out.stderr.slice(0, 400)}`);
  const parsed = JSON.parse(out.stdout) as RenderResult & { pages: RenderResult['pages'] };
  return {
    ...parsed,
    renderedPages: parsed.pages.map((p) => ({ page: p.page, width: p.width, height: p.height, bytes: p.bytes })),
  };
}

function textPdf(): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    '<< /Length 118 >>\nstream\nBT /F1 12 Tf 72 720 Td (This is a selectable electronic contract with enough characters for native PDF parsing.) Tj ET\nendstream',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((obj, index) => {
    offsets.push(Buffer.byteLength(body));
    body += `${index + 1} 0 obj\n${obj}\nendobj\n`;
  });
  const xrefOffset = Buffer.byteLength(body);
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

describe.skipIf(!sourcePdf)('real-machine scanned PDF verification', () => {
  const ctx = { profileId: 'bid-writing', sessionId: 'real-verify', actor: 'tester', agentDisplayName: '标书写作' };

  it('local OCR succeeds on real 5-page scanned PDF copy', async () => {
    const copy = await tempCopy();
    const out = await executeDocumentRead({ documents: [copy] }, ctx);
    expect(out.ok).toBe(true);
    const data = out.data as { text: string; engine: string; meta: { pageCount?: number; quality?: { score: number } } };
    expect(data.engine).toBe('structure');
    expect(data.meta.pageCount).toBe(5);
    expect(data.text.length).toBeGreaterThan(100);
    expect(data.text).toMatch(/[\u4e00-\u9fff]{10}/);
    expect(data.text).not.toMatch(/^[\x00-\x08]+$/);
    expect(out.images).toBeUndefined();
    const summary = documentReadAuditSummary({ documents: [copy] }, out);
    expect(summary).toContain('structure');
    expect(summary).toContain('29f.pdf');
    expect(summary).not.toContain(data.text.slice(0, 20));
  }, 90_000);

  it('OCR unavailable falls back to real rendered page images when model supports vision', async () => {
    const copy = await tempCopy();
    const deps = {
      needsDocumentParse: () => true,
      ensureDocumentParse: async () => { throw new Error('OCR models missing (simulated)'); },
      needsRenderRuntime: () => false,
      enqueueRender: async (job: { path: string }) => renderWithPython(job.path),
      enqueueParse: async () => { throw new Error('should not OCR'); },
    };
    const visionCtx = { ...ctx, supportsVision: true, imageLimits: { maxWidth: 2000, maxHeight: 2000, maxBytes: 4718592, jpegQuality: 80 } };
    const out = await executeDocumentRead({ documents: [copy] }, visionCtx, deps);
    expect(out.ok).toBe(true);
    const data = out.data as { text: string; engine: string; meta: { pageCount: number; truncated: boolean } };
    expect(data.engine).toBe('vision');
    expect(data.meta.pageCount).toBe(5);
    expect(data.meta.truncated).toBe(false);
    expect(out.images).toHaveLength(5);
    for (const img of out.images ?? []) {
      expect(img.mimeType).toBe('image/jpeg');
      expect(img.width).toBeLessThanOrEqual(2000);
      expect(img.height).toBeLessThanOrEqual(2000);
      expect(img.bytes).toBeLessThanOrEqual(4718592);
      expect(Buffer.from(img.data, 'base64').subarray(0, 3).toString('hex')).toBe('ffd8ff');
    }
    expect(data.text).not.toContain(out.images![0]!.data);
    const summary = documentReadAuditSummary({ documents: [copy] }, out);
    expect(summary).toContain('vision');
    expect(summary).not.toContain(out.images![0]!.data);
    expect(summary).not.toContain(data.text.slice(0, 20));
  }, 90_000);

  it('OCR unavailable + model without vision returns explicit error without images', async () => {
    const copy = await tempCopy();
    const deps = {
      needsDocumentParse: () => true,
      ensureDocumentParse: async () => { throw new Error('OCR models missing (simulated)'); },
      needsRenderRuntime: () => false,
      enqueueRender: async () => { throw new Error('must not render for non-vision model'); },
      enqueueParse: async () => { throw new Error('no OCR'); },
    };
    const noVision = await executeDocumentRead({ documents: [copy] }, ctx, deps);
    expect(noVision.ok).toBe(false);
    expect(noVision.images).toBeUndefined();
    expect(noVision.error?.message).toBe(DOCUMENT_PARSE_NOT_READY);
    // 空识别结果 + 无 vision：明确建议换支持图片识别的模型/转文字版。
    const empty = await executeDocumentRead({ documents: [copy] }, ctx, {
      needsDocumentParse: () => false,
      ensureDocumentParse: async () => {},
      enqueueParse: async () => ({ markdown: '  ', pages: [{ page: 1, score: 0.1 }] }),
    });
    expect(empty.ok).toBe(false);
    expect(empty.error?.message).toContain('不支持图片识别');
    expect(empty.images).toBeUndefined();
  }, 60_000);

  it.skipIf(!sourceProject)('isolated copy of existing broken project: new session document.read succeeds, index is not auto-rebuilt', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'scan-project-copy-'));
    dirs.push(dir);
    const workspace = join(dir, 'project');
    await cp(sourceProject!, workspace, { recursive: true });
    const pdfName = '29f392791219dcd79419c1d635491ed3575a06d8.pdf';
    const pdfPath = join(workspace, 'input', pdfName);
    const mdPath = join(workspace, 'input', `${pdfName}.md`);
    const indexPath = join(workspace, 'input', '.index', 'chunks.json');
    const indexBefore = await readFile(indexPath, 'utf8');
    expect(indexBefore).toContain('二进制资料');
    // 原坏项目没有 .md（复制副本同样没有）
    await expect(readFile(mdPath, 'utf8')).rejects.toThrow();

    const out = await executeDocumentRead({ documents: [pdfPath] }, { ...ctx, sessionId: 'isolated-new-session' });
    expect(out.ok).toBe(true);
    const data = out.data as { engine: string; text: string; meta: { pageCount?: number } };
    expect(data.engine).toBe('structure');
    expect(data.meta.pageCount).toBe(5);
    expect(data.text).toMatch(/[\u4e00-\u9fff]{10}/);

    // 验证索引不自动重建：document.read 不写 .md / chunks.json。
    await expect(readFile(mdPath, 'utf8')).rejects.toThrow();
    expect(await readFile(indexPath, 'utf8')).toBe(indexBefore);
  }, 90_000);

  it('selectable text PDF remains native and never invokes OCR/render', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'scan-native-'));
    dirs.push(dir);
    const path = join(dir, 'electronic.pdf');
    await writeFile(path, textPdf());
    const enqueueParse = async () => { throw new Error('OCR must not run for text PDF'); };
    const enqueueRender = async () => { throw new Error('render must not run for text PDF'); };
    const out = await executeDocumentRead({ documents: [path] }, { ...ctx, supportsVision: true }, {
      enqueueParse,
      enqueueRender,
    });
    expect(out.ok).toBe(true);
    const data = out.data as { engine: string; text: string };
    expect(data.engine).toBe('native');
    expect(data.text).toContain('selectable electronic contract');
    expect(out.images).toBeUndefined();
  }, 30_000);
});
