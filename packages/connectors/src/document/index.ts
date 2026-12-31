import { readFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { ConnectorError, type Connector, type ToolHandler } from '../types.js';
import { PDF_TABLE_UNSUPPORTED_WARNING, docxToMarkdown, workbookToMarkdown } from './native-markdown.js';
import { buildTextStructure, parseDocxWithStructure } from './structure.js';
import { unwrapCjsDefaultExport } from './cjs-interop.js';
import type { ParsedDocument } from './types.js';

export type {
  DocumentBlock,
  DocumentEngine,
  DocumentKind,
  DocumentStructure,
  DocumentTable,
  ParsedDocument,
  RecognitionLevel,
  RecognitionQuality,
} from './types.js';
export { averageQuality, recognitionLevel } from './quality.js';
export { shouldUseStructure } from './route.js';
export {
  docxToMarkdown,
  PDF_TABLE_UNSUPPORTED_WARNING,
  pdfPagesToMarkdown,
  probePdf,
  sheetToMarkdown,
  workbookToMarkdown,
  xlsxToMarkdown,
} from './native-markdown.js';
export type { PdfPageText, PdfTextItem } from './native-markdown.js';
export { htmlToMarkdown, htmlToMarkdownChunks, parseHtml } from './html-markdown.js';
export { unwrapCjsDefaultExport } from './cjs-interop.js';
export {
  DOC_STRUCTURE_PARSER_VERSION,
  buildDocxStructureFromHtml,
  buildDocxStructureFromRawText,
  buildOcrStructure,
  buildPdfStructure,
  buildTextStructure,
  parseDocxWithStructure,
} from './structure.js';
export type { BuildPdfStructureInput, StructureBuildResult } from './structure.js';
export {
  DEFAULT_OCR_HEADER_FOOTER_PATTERNS,
  DEFAULT_OCR_WATERMARK_BLACKLIST,
  DEFAULT_OCR_WATERMARK_PATTERNS,
  detectRepeatedEdgeNoise,
  getOcrNoiseOptions,
  isOcrDeterministicNoiseLine,
  isOcrDocumentStructure,
  isOcrHeaderFooterLine,
  isOcrNoiseLine,
  isOcrNoiseQuote,
  isOcrPageHeadingLine,
  isOcrWatermarkLine,
  isOcrWeakHeaderFooterLine,
  OCR_STRUCTURE_PARSER_VERSION,
  parseOcrPageHeadingLine,
  prepareOcrQuote,
  registerOcrNoiseOptions,
} from './ocr-noise.js';
export type { OcrNoiseFilterOptions, PreparedOcrQuote, RepeatedEdgeNoise } from './ocr-noise.js';

export interface ParseDocumentOptions {
  /** 仅当为 true 时附带 ParsedDocument.structure；默认不计算（输出逐字不变）。 */
  includeStructure?: boolean;
}

export async function parseDocument(path: string, options: ParseDocumentOptions = {}): Promise<ParsedDocument> {
  const ext = extname(path).toLowerCase();
  if (!['.txt', '.md', '.csv', '.pdf', '.docx', '.xlsx'].includes(ext)) {
    throw new ConnectorError('CONNECTOR_UNSUPPORTED', `unsupported extension: ${ext}`);
  }
  const buf = await readFile(path).catch((e) => {
    throw new ConnectorError('CONNECTOR_IO', `cannot read ${path}: ${(e as Error).message}`);
  });
  const fileName = basename(path);
  const includeStructure = options.includeStructure === true;
  if (ext === '.txt' || ext === '.md' || ext === '.csv') {
    const text = buf.toString('utf8');
    const doc: ParsedDocument = { text, kind: 'text', engine: 'native', meta: { fileName } };
    if (!includeStructure) return doc;
    return { ...doc, structure: buildTextStructure(text, 'text').structure };
  }
  if (ext === '.pdf') return parsePdf(path, buf, fileName, includeStructure);
  if (ext === '.docx') return parseDocx(path, buf, fileName, includeStructure);
  if (ext === '.xlsx') return parseXlsx(path, buf, fileName, includeStructure);
  throw new ConnectorError('CONNECTOR_UNSUPPORTED', `unsupported extension: ${ext}`);
}

async function parsePdf(
  _path: string,
  buf: Buffer,
  fileName: string,
  includeStructure: boolean,
): Promise<ParsedDocument> {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await getDocument({ data: new Uint8Array(buf) }).promise;
  const pages: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    pages.push(content.items.map((it: any) => it.str).join(' '));
  }
  const text = pages.join('\n');
  const parsed: ParsedDocument = {
    text,
    kind: 'pdf',
    engine: 'native',
    meta: { fileName, pageCount: doc.numPages, warnings: [PDF_TABLE_UNSUPPORTED_WARNING] },
  };
  if (!includeStructure) return parsed;
  // parseDocument 既有 PDF 文本形态是 pages.join('\n')（不改为 # 第 N 页，保持 text 逐字不变）；
  // document.read 的 native PDF 走 probePdf → pdfPagesToMarkdown，由 buildPdfStructure 生成页/行锚点。
  const built = buildTextStructure(text, 'pdf');
  let cursor = 0;
  const pageRanges = pages.map((pageText, index) => {
    const charStart = cursor;
    const charEnd = charStart + pageText.length;
    cursor = charEnd + 1;
    return { page: index + 1, charStart, charEnd };
  });
  const blocks = built.structure.blocks.map((block) => {
    const page = pageRanges.find((range) => block.charStart >= range.charStart && block.charStart <= range.charEnd)?.page ?? 1;
    return {
      ...block,
      page,
      locator: block.locator
        ? { ...block.locator, source: 'pdf' as const, page }
        : { source: 'pdf' as const, page },
    };
  });
  return {
    ...parsed,
    structure: { ...built.structure, blocks, pages: pageRanges },
  };
}

async function parseDocx(
  _path: string,
  buf: Buffer,
  fileName: string,
  includeStructure: boolean,
): Promise<ParsedDocument> {
  if (includeStructure) {
    const parsed = await parseDocxWithStructure(buf);
    return {
      text: parsed.text,
      kind: 'docx',
      engine: 'native',
      meta: { fileName, ...(parsed.warnings.length ? { warnings: parsed.warnings } : {}) },
      structure: parsed.structure,
    };
  }
  const text = await docxToMarkdown(buf);
  return { text, kind: 'docx', engine: 'native', meta: { fileName } };
}

async function parseXlsx(
  _path: string,
  buf: Buffer,
  fileName: string,
  includeStructure: boolean,
): Promise<ParsedDocument> {
  const XLSX = unwrapCjsDefaultExport(await import('xlsx'));
  const wb = XLSX.read(buf, { type: 'buffer' });
  const text = workbookToMarkdown(wb);
  const doc: ParsedDocument = { text, kind: 'xlsx', engine: 'native', meta: { fileName } };
  if (!includeStructure) return doc;
  return { ...doc, structure: buildTextStructure(text, 'text').structure };
}

const handler: ToolHandler = async () => ({
  ok: false,
  error: { code: 'CONNECTOR_DENIED', message: 'document.read must run on main' },
});

export const documentConnector: Connector = {
  id: 'document',
  tools: [{
    name: 'document.read',
    description: '读取并解析本地文档（PDF/Word/Excel/文本/图片）。扫描/图片 PDF 在模型支持图像时返回页图（图片内容）；可用 pageStart/pageLimit 续读后续页。',
    params: { type: 'object', properties: { documents: { type: 'array', items: { type: 'string' } }, pageStart: { type: 'number', description: '起始页（从 1 开始，仅扫描/图片 PDF 视觉读取使用）' }, pageLimit: { type: 'number', description: '本次最多读取页数（默认 5）' }, includeStructure: { type: 'boolean', description: '可选：返回带字符偏移的文档结构（合同审核定位用）；默认不计算' } }, required: ['documents'] },
    sideEffect: 'read',
    host: 'main',
    handler,
  }],
  async init() {},
};
