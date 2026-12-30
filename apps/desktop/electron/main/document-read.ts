import { constants as fsConstants } from 'node:fs';
import { access, readFile, stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import {
  averageQuality,
  buildOcrStructure,
  buildPdfStructure,
  buildTextStructure,
  parseDocument,
  parseDocxWithStructure,
  PDF_TABLE_UNSUPPORTED_WARNING,
  pdfPagesToMarkdown,
  probePdf as probePdfDefault,
  shouldUseStructure,
  xlsxToMarkdown,
  ConnectorError,
  type DocumentKind,
  type DocumentStructure,
  type ParsedDocument,
  type PdfPageText,
  type ToolImage,
  type ToolResult,
  type OcrNoiseFilterOptions,
} from '@sparkii/connectors';
import {
  DOCUMENT_PARSE_DISK_FULL,
  DOCUMENT_PARSE_NOT_READY,
  MIN_DOCUMENT_PARSE_DISK_BYTES,
  diskFreeBytes as diskFreeBytesDefault,
  ensureDocumentParse as ensureDocumentParseDefault,
  needsDocumentParse as needsDocumentParseDefault,
  needsDocumentParseRender as needsDocumentParseRenderDefault,
} from './document-parse-layout.js';
import {
  DOCUMENT_PARSE_RENDER_NOT_READY,
  DOCUMENT_PARSE_SPAWN_FAILED,
  DOCUMENT_PARSE_STOPPED,
  DOCUMENT_PARSE_TIMEOUT,
  getDocumentParseSupervisor,
  type DocumentParseJob,
} from './document-parse-supervisor.js';
import type { ParseResult, RenderResult } from './document-parse-rpc.js';

export type ProbePdfResult = {
  textLayer: string;
  pageCount: number;
  pages: string[];
  /** W2：每页文本 item 的坐标/顺序；无文本层时省缺。 */
  pageItems?: PdfPageText[];
};

export type DocumentReadImageLimits = {
  maxWidth?: number;
  maxHeight?: number;
  maxBytes?: number;
  jpegQuality?: number;
};

export type DocumentReadContext = {
  profileId: string;
  sessionId: string;
  actor?: string;
  requestId?: string;
  agentDisplayName?: string;
  supportsVision?: boolean;
  imageLimits?: DocumentReadImageLimits;
  /** 可选：OCR 水印/页眉页脚可配置黑名单（未提供时用 connector 默认规则） */
  ocrNoiseFilter?: OcrNoiseFilterOptions;
};

export type RenderPagesJob = Pick<
  DocumentParseJob,
  'sessionId' | 'agentDisplayName' | 'fileName' | 'path'
> & {
  pageStart?: number;
  pageLimit?: number;
  maxWidth?: number;
  maxHeight?: number;
  maxBytes?: number;
  jpegQuality?: number;
  timeoutMs?: number;
};

export type ExecuteDocumentReadDeps = {
  enqueueParse?: (job: DocumentParseJob) => Promise<ParseResult>;
  enqueueRender?: (job: RenderPagesJob) => Promise<RenderResult>;
  diskFreeBytes?: () => Promise<number>;
  needsDocumentParse?: () => boolean;
  ensureDocumentParse?: () => Promise<void>;
  needsRenderRuntime?: () => boolean;
  probePdf?: (path: string) => Promise<ProbePdfResult>;
  lowQualityThreshold?: number;
  /** 可选：OCR 水印/页眉页脚可配置黑名单/模式（优先于 ctx.ocrNoiseFilter） */
  ocrNoiseFilter?: OcrNoiseFilterOptions;
  log?: (entry: { fileName?: string; engine?: string; code?: string; error?: string }) => void;
};

const PHOTO_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png']);
const OFFICE_EXTENSIONS = new Set(['.txt', '.md', '.csv', '.docx', '.xlsx']);
const DEFAULT_PAGE_LIMIT = 5;
const DEFAULT_MAX_WIDTH = 2000;
const DEFAULT_MAX_HEIGHT = 2000;
const DEFAULT_MAX_BYTES = 4718592;
const DEFAULT_JPEG_QUALITY = 80;
const DEFAULT_LOW_QUALITY_THRESHOLD = 0.35;
const DEFAULT_MAX_TOTAL_BYTES = 16 * 1024 * 1024;

const FILE_MISSING_COPY = '文件不存在或路径已失效，请确认 input/ 下的原件，或重新导入。';
const FILE_DIRECTORY_COPY = '路径指向的是文件夹，请指定 input/ 下的具体文件。';
const FILE_DENIED_COPY = '没有权限读取该文件，请检查文件权限后重试。';
const FILE_ENCRYPTED_COPY = '该 PDF 已加密，无法直接读取；请解除密码后重新导入。';
const FILE_CORRUPT_COPY = '文档已损坏或无法解析；请确认文件完整后重新导入。';
const FILE_UNSUPPORTED_COPY = '暂不支持读取该文件类型。';
const PAGE_LIMIT_COPY = '请求的页码超出文档范围，请检查 pageStart 后重试。';
const RENDER_TOO_LARGE_COPY = '页面图片过大，无法安全读取；请减少页数或改用文字版。';
const NO_VISION_COPY = '当前模型不支持图片识别，无法读取扫描件；请换用支持图片识别的模型，或先把文件转成可复制文本。';

function kindOf(ext: string): DocumentKind | null {
  if (ext === '.pdf') return 'pdf';
  if (ext === '.docx') return 'docx';
  if (ext === '.xlsx') return 'xlsx';
  if (ext === '.txt' || ext === '.md' || ext === '.csv') return 'text';
  if (PHOTO_EXTENSIONS.has(ext)) return 'image';
  return null;
}

function fail(code: string, message: string): ToolResult {
  return { ok: false, error: { code, message } };
}

/** Audit payload for `tool.read` / `document.read`. Never includes markdown/images/base64. */
export function documentReadAuditSummary(
  args: Record<string, unknown>,
  result: ToolResult,
): string {
  const first = Array.isArray(args.documents) ? args.documents[0] : undefined;
  const fileName = typeof first === 'string' && first.length > 0 ? basename(first) : undefined;
  const summary: {
    fileName?: string;
    engine?: string;
    pageCount?: number;
    score?: number;
    skippedModules?: string[];
    error?: string;
  } = {};
  if (fileName) summary.fileName = fileName;

  if (!result.ok) {
    const message = result.error?.message;
    if (typeof message === 'string' && message.length > 0) summary.error = message;
    return JSON.stringify(summary);
  }

  const data = result.data;
  if (data && typeof data === 'object') {
    const rec = data as {
      engine?: unknown;
      meta?: {
        pageCount?: unknown;
        quality?: { score?: unknown };
        skippedModules?: unknown;
      };
    };
    if (typeof rec.engine === 'string') summary.engine = rec.engine;
    const meta = rec.meta;
    if (meta && typeof meta === 'object') {
      if (typeof meta.pageCount === 'number') summary.pageCount = meta.pageCount;
      const score = meta.quality?.score;
      if (typeof score === 'number') summary.score = score;
      if (Array.isArray(meta.skippedModules)) {
        summary.skippedModules = meta.skippedModules.filter((item): item is string => typeof item === 'string');
      }
    }
  }
  return JSON.stringify(summary);
}

function withIgnored(
  meta: ParsedDocument['meta'],
  documents: unknown[],
): ParsedDocument['meta'] {
  const ignoredCount = documents.length - 1;
  if (ignoredCount > 0) return { ...meta, ignoredCount };
  return meta;
}

function errorCodeOf(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' && code.length > 0 ? code : undefined;
}

function mapKnownError(code: string | undefined, message: string): ToolResult | null {
  switch (code) {
    case 'FILE_NOT_FOUND':
      return fail('FILE_NOT_FOUND', FILE_MISSING_COPY);
    case 'ENCRYPTED':
      return fail('CONNECTOR_IO', FILE_ENCRYPTED_COPY);
    case 'UNSUPPORTED':
      return fail('CONNECTOR_UNSUPPORTED', FILE_UNSUPPORTED_COPY);
    case 'ABORTED':
    case 'DOCUMENT_PARSE_STOPPED':
      return fail('CONNECTOR_IO', DOCUMENT_PARSE_STOPPED);
    case 'TIMEOUT':
      return fail('CONNECTOR_IO', DOCUMENT_PARSE_TIMEOUT);
    case 'CORRUPT':
    case 'PARSE_FAILED':
      return fail('CONNECTOR_IO', FILE_CORRUPT_COPY);
    case 'PAGE_LIMIT':
      return fail('CONNECTOR_IO', PAGE_LIMIT_COPY);
    case 'RENDER_TOO_LARGE':
      return fail('CONNECTOR_IO', RENDER_TOO_LARGE_COPY);
    case 'DISK_FULL':
      return fail('CONNECTOR_IO', DOCUMENT_PARSE_DISK_FULL);
    case 'NOT_READY':
      return fail('CONNECTOR_IO', DOCUMENT_PARSE_NOT_READY);
    case 'STOPPED':
      return fail('CONNECTOR_IO', DOCUMENT_PARSE_STOPPED);
    default:
      break;
  }
  if (message === DOCUMENT_PARSE_STOPPED || message === DOCUMENT_PARSE_SPAWN_FAILED
    || message === DOCUMENT_PARSE_NOT_READY || message === DOCUMENT_PARSE_DISK_FULL
    || message === DOCUMENT_PARSE_TIMEOUT || message === DOCUMENT_PARSE_RENDER_NOT_READY) {
    return fail('CONNECTOR_IO', message);
  }
  return null;
}

function connectorFail(err: unknown): ToolResult {
  if (err instanceof ConnectorError) {
    const mapped = mapKnownError(errorCodeOf(err), err.message);
    if (mapped) return mapped;
    return fail(err.code, err.message);
  }
  const code = errorCodeOf(err);
  const message = err instanceof Error && err.message.trim().length > 0
    ? err.message
    : DOCUMENT_PARSE_NOT_READY;
  const mapped = mapKnownError(code, message);
  if (mapped) return mapped;
  return fail('CONNECTOR_IO', message);
}

async function preflightFile(path: string): Promise<ToolResult | null> {
  try {
    const info = await stat(path);
    if (info.isDirectory()) return fail('CONNECTOR_IO', FILE_DIRECTORY_COPY);
    await access(path, fsConstants.R_OK);
    return null;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'EACCES' || code === 'EPERM') return fail('CONNECTOR_IO', FILE_DENIED_COPY);
    return fail('FILE_NOT_FOUND', FILE_MISSING_COPY);
  }
}

function attachStructure(
  data: ParsedDocument,
  structure: DocumentStructure,
  warnings: string[] = [],
): ParsedDocument {
  const merged = [...(data.meta.warnings ?? []), ...warnings].filter(
    (item, index, list) => list.indexOf(item) === index,
  );
  return {
    ...data,
    structure,
    ...(merged.length > 0 ? { meta: { ...data.meta, warnings: merged } } : {}),
  };
}

function attachOcrStructure(
  result: ToolResult,
  includeStructure: boolean,
  noiseOptions?: OcrNoiseFilterOptions,
): ToolResult {
  if (!includeStructure || !result.ok) return result;
  const data = result.data as ParsedDocument | undefined;
  if (!data || typeof data.text !== 'string') return result;
  const built = buildOcrStructure(data.text, noiseOptions ?? {});
  return { ...result, data: attachStructure(data, built.structure, built.warnings) };
}

async function nativeDocument(
  path: string,
  ext: string,
  probed: ProbePdfResult | null,
  includeStructure: boolean,
): Promise<ParsedDocument> {
  const fileName = basename(path);
  if (ext === '.xlsx') {
    const text = await xlsxToMarkdown(path);
    const doc: ParsedDocument = { text, kind: 'xlsx', engine: 'native', meta: { fileName } };
    if (!includeStructure) return doc;
    const built = buildTextStructure(text, 'text');
    return attachStructure(doc, built.structure, built.warnings);
  }
  if (ext === '.pdf') {
    const pages = probed?.pages ?? [];
    const text = pdfPagesToMarkdown(pages);
    const doc: ParsedDocument = {
      text,
      kind: 'pdf',
      engine: 'native',
      meta: {
        fileName,
        pageCount: probed?.pageCount || pages.length,
        warnings: [PDF_TABLE_UNSUPPORTED_WARNING],
      },
    };
    if (!includeStructure) return doc;
    const built = buildPdfStructure({ text, pages, pageItems: probed?.pageItems });
    return attachStructure(doc, built.structure, built.warnings);
  }
  if (ext === '.docx' && includeStructure) {
    const buf = await readFile(path);
    const parsed = await parseDocxWithStructure(buf);
    const doc: ParsedDocument = { text: parsed.text, kind: 'docx', engine: 'native', meta: { fileName } };
    return attachStructure(doc, parsed.structure, parsed.warnings);
  }
  const doc = await parseDocument(path);
  if (!includeStructure) return doc;
  const built = buildTextStructure(doc.text, 'text');
  return attachStructure(doc, built.structure, built.warnings);
}

type OcrOutcome =
  | { kind: 'ok'; result: ToolResult; markdown: string; score: number }
  | { kind: 'empty'; markdown: string; pages: Array<{ page: number; score: number }> }
  | { kind: 'error'; result: ToolResult; code?: string; stopped?: boolean; fallbackable: boolean };

async function runOcr(
  path: string,
  kind: DocumentKind,
  ctx: DocumentReadContext,
  documents: unknown[],
  pageCount: number,
  deps: Required<Pick<ExecuteDocumentReadDeps, 'enqueueParse' | 'diskFreeBytes' | 'needsDocumentParse' | 'ensureDocumentParse'>>,
): Promise<OcrOutcome> {
  try {
    if (deps.needsDocumentParse()) {
      const free = await deps.diskFreeBytes();
      if (free < MIN_DOCUMENT_PARSE_DISK_BYTES) {
        return { kind: 'error', result: fail('CONNECTOR_IO', DOCUMENT_PARSE_DISK_FULL), code: 'DISK_FULL', fallbackable: false };
      }
    }
    try {
      await deps.ensureDocumentParse();
    } catch {
      return { kind: 'error', result: fail('CONNECTOR_IO', DOCUMENT_PARSE_NOT_READY), code: 'NOT_READY', fallbackable: true };
    }
    if (deps.needsDocumentParse()) {
      return { kind: 'error', result: fail('CONNECTOR_IO', DOCUMENT_PARSE_NOT_READY), code: 'NOT_READY', fallbackable: true };
    }
    const fileName = basename(path);
    const result = await deps.enqueueParse({
      sessionId: ctx.sessionId,
      agentDisplayName: ctx.agentDisplayName ?? ctx.profileId,
      fileName,
      path,
      modules: ['baseline'],
      ...(pageCount > 0 ? { total: pageCount } : {}),
    });
    const pages = Array.isArray(result.pages) ? result.pages : [];
    const markdown = typeof result.markdown === 'string' ? result.markdown : '';
    if (markdown.trim().length === 0) {
      return { kind: 'empty', markdown, pages };
    }
    const data: ParsedDocument = {
      text: markdown,
      kind,
      engine: 'structure',
      meta: withIgnored(
        {
          fileName,
          ...(pages.length > 0 ? { pageCount: pages.length } : {}),
          quality: averageQuality(pages),
        },
        documents,
      ),
    };
    return {
      kind: 'ok',
      result: { ok: true, data },
      markdown,
      score: averageQuality(pages).score,
    };
  } catch (err) {
    const code = errorCodeOf(err);
    const message = err instanceof Error ? err.message : String(err);
    if (code === 'ABORTED' || code === 'DOCUMENT_PARSE_STOPPED' || message === DOCUMENT_PARSE_STOPPED) {
      return { kind: 'error', result: fail('CONNECTOR_IO', DOCUMENT_PARSE_STOPPED), code: 'DOCUMENT_PARSE_STOPPED', stopped: true, fallbackable: false };
    }
    if (code === 'ENCRYPTED' || code === 'CORRUPT' || code === 'FILE_NOT_FOUND' || code === 'UNSUPPORTED' || code === 'PAGE_LIMIT') {
      return { kind: 'error', result: connectorFail(err), code, fallbackable: false };
    }
    const mapped = connectorFail(err);
    return { kind: 'error', result: mapped, code, fallbackable: true };
  }
}

function positiveInt(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

async function runVision(
  path: string,
  kind: DocumentKind,
  args: Record<string, unknown>,
  ctx: DocumentReadContext,
  documents: unknown[],
  deps: ExecuteDocumentReadDeps,
  extras: { ocrMarkdown?: string; lowQuality?: boolean } = {},
): Promise<ToolResult> {
  const needsRender = deps.needsRenderRuntime ?? (() => needsDocumentParseRenderDefault());
  if (needsRender()) {
    try {
      await (deps.ensureDocumentParse ?? (() => ensureDocumentParseDefault(process.env, { resourcesPath: process.resourcesPath })))();
    } catch {
      // fall through to explicit render runtime error
    }
  }
  if (needsRender()) {
    return fail('CONNECTOR_IO', DOCUMENT_PARSE_RENDER_NOT_READY);
  }
  const limits = ctx.imageLimits ?? {};
  const pageStart = positiveInt(args.pageStart, 1);
  const pageLimit = Math.min(20, positiveInt(args.pageLimit, DEFAULT_PAGE_LIMIT));
  const fileName = basename(path);
  const enqueueRender = deps.enqueueRender ?? ((job: RenderPagesJob) => getDocumentParseSupervisor().enqueueRender(job));
  try {
    const rendered = await enqueueRender({
      sessionId: ctx.sessionId,
      agentDisplayName: ctx.agentDisplayName ?? ctx.profileId,
      fileName,
      path,
      pageStart,
      pageLimit,
      maxWidth: positiveInt(limits.maxWidth, DEFAULT_MAX_WIDTH),
      maxHeight: positiveInt(limits.maxHeight, DEFAULT_MAX_HEIGHT),
      maxBytes: positiveInt(limits.maxBytes, DEFAULT_MAX_BYTES),
      jpegQuality: positiveInt(limits.jpegQuality, DEFAULT_JPEG_QUALITY),
    });
    let images: ToolImage[] = rendered.pages.map((page) => ({
      page: page.page,
      total: page.total,
      mimeType: 'image/jpeg',
      data: page.data,
      width: page.width,
      height: page.height,
      bytes: page.bytes,
    }));
    if (images.length === 0) {
      return fail('CONNECTOR_IO', FILE_CORRUPT_COPY);
    }
    const total = rendered.total;
    // 单次总字节上限（单页已受 maxBytes 限制）；超出时截断并显式提示续读，不静默丢页。
    const totalByteLimit = Math.max(
      positiveInt(limits.maxBytes, DEFAULT_MAX_BYTES),
      DEFAULT_MAX_TOTAL_BYTES,
    );
    let keptBytes = 0;
    const cappedImages: ToolImage[] = [];
    for (const image of images) {
      if (cappedImages.length > 0 && keptBytes + image.bytes > totalByteLimit) break;
      cappedImages.push(image);
      keptBytes += image.bytes;
    }
    const byteCapped = cappedImages.length < images.length;
    images = cappedImages;
    const firstPage = images[0]!.page;
    const lastPage = images[images.length - 1]!.page;
    const truncated = rendered.truncated || byteCapped;
    const remainingPages = Math.max(rendered.total - lastPage, 0);
    const nextPage = remainingPages > 0 ? lastPage + 1 : undefined;
    const warnings: string[] = [];
    if (truncated) {
      warnings.push(`仅提供第 ${firstPage}-${lastPage} 页，共 ${total} 页；剩余 ${remainingPages} 页可用 document.read 指定 pageStart=${nextPage ?? lastPage + 1} 继续读取。`);
    }
    if (extras.lowQuality) {
      warnings.push('本地文字识别置信度较低，页图用于模型核对原文。');
    }
    const intro = `已附上《${fileName}》第 ${firstPage}-${lastPage} 页图片（共 ${total} 页）。请直接查看页图识别内容，并按“${fileName} + 第 N 页”引用来源；不确定或图片不清的内容请如实说明。${truncated ? `本次仅读取第 ${firstPage}-${lastPage} 页，剩余 ${remainingPages} 页可继续指定 pageStart=${nextPage ?? lastPage + 1} 读取。` : ''}`;
    const text = extras.ocrMarkdown
      ? `${intro}\n\n本地文字识别参考（低置信度，可能有误）：\n${extras.ocrMarkdown}`
      : intro;
    const data: ParsedDocument = {
      text,
      kind,
      engine: 'vision',
      meta: withIgnored(
        {
          fileName,
          pageCount: total,
          pageStart: rendered.pageStart,
          pageLimit: rendered.pageLimit,
          truncated,
          remainingPages,
          ...(typeof nextPage === 'number' ? { nextPage } : {}),
          ...(warnings.length ? { warnings } : {}),
        },
        documents,
      ),
    };
    if (args.includeStructure === true) {
      const built = buildOcrStructure(text, deps.ocrNoiseFilter ?? ctx.ocrNoiseFilter ?? {});
      return { ok: true, data: attachStructure(data, built.structure, built.warnings), images };
    }
    return { ok: true, data, images };
  } catch (err) {
    const mapped = connectorFail(err);
    // A user-visible failure from render should still be actionable and not leak internals.
    return mapped;
  }
}

export async function executeDocumentRead(
  args: Record<string, unknown>,
  ctx: DocumentReadContext,
  deps?: ExecuteDocumentReadDeps,
): Promise<ToolResult> {
  const documents = args.documents;
  if (!Array.isArray(documents) || documents.length === 0) {
    return fail('CONNECTOR_IO', 'no document provided');
  }
  const path = String(documents[0] ?? '');
  if (!path) return fail('CONNECTOR_IO', 'no document provided');

  const includeStructure = args.includeStructure === true;
  const ext = extname(path).toLowerCase();
  const kind = kindOf(ext);
  if (!kind) return fail('CONNECTOR_UNSUPPORTED', `unsupported extension: ${ext || '(none)'}`);

  const preflightError = await preflightFile(path);
  if (preflightError) return preflightError;

  const enqueueParse = deps?.enqueueParse
    ?? ((job: DocumentParseJob) => getDocumentParseSupervisor().enqueueParse(job));
  const diskFreeBytes = deps?.diskFreeBytes ?? (() => diskFreeBytesDefault());
  const needs = deps?.needsDocumentParse ?? (() => needsDocumentParseDefault());
  const ensure = deps?.ensureDocumentParse ?? (() => ensureDocumentParseDefault(process.env, { resourcesPath: process.resourcesPath }));
  const probePdf = deps?.probePdf ?? probePdfDefault;
  const lowQualityThreshold = deps?.lowQualityThreshold ?? DEFAULT_LOW_QUALITY_THRESHOLD;

  try {
    const ocrNoiseOptions = deps?.ocrNoiseFilter ?? ctx.ocrNoiseFilter;
    let probed: ProbePdfResult | null = null;
    let textLayer: string | null = '';
    let pageCount = 1;
    if (ext === '.pdf') {
      try {
        probed = await probePdf(path);
        textLayer = probed.textLayer;
        pageCount = probed.pageCount || 0;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const name = err && typeof err === 'object' && 'name' in err ? String((err as { name?: unknown }).name) : '';
        if (errorCodeOf(err) === 'ENCRYPTED' || /password/i.test(name) || /password|encrypt/i.test(message)) {
          return fail('CONNECTOR_IO', FILE_ENCRYPTED_COPY);
        }
        textLayer = null;
        pageCount = 0;
      }
    } else if (OFFICE_EXTENSIONS.has(ext)) {
      textLayer = '';
      pageCount = 1;
    } else if (PHOTO_EXTENSIONS.has(ext)) {
      textLayer = '';
      pageCount = 1;
    }

    if (shouldUseStructure({
      ext,
      textLayer: ext === '.pdf' ? textLayer : (PHOTO_EXTENSIONS.has(ext) ? '' : ''),
      pageCount,
    })) {
      const ocr = await runOcr(path, kind, ctx, documents, pageCount, {
        enqueueParse,
        diskFreeBytes,
        needsDocumentParse: needs,
        ensureDocumentParse: ensure,
      });
      const supportsVision = ctx.supportsVision === true && ext === '.pdf';
      if (ocr.kind === 'ok') {
        if (ocr.score < lowQualityThreshold) {
          if (supportsVision) {
            const vision = await runVision(path, kind, args, ctx, documents, deps ?? {}, {
              ocrMarkdown: ocr.markdown,
              lowQuality: true,
            });
            if (vision.ok) return vision;
            const data = ocr.result.data as ParsedDocument;
            return attachOcrStructure({
              ...ocr.result,
              data: {
                ...data,
                meta: { ...data.meta, warnings: ['本地文字识别置信度较低，且未能生成页图；请核对原文。'] },
              },
            }, includeStructure, ocrNoiseOptions);
          }
          // 无 vision：保留 OCR 文本不丢弃，但必须给模型/用户明确低质量警告。
          const data = ocr.result.data as ParsedDocument;
          return attachOcrStructure({
            ...ocr.result,
            data: {
              ...data,
              meta: {
                ...data.meta,
                warnings: [...(data.meta.warnings ?? []), '本地文字识别置信度较低，请核对原文并谨慎引用。'],
              },
            },
          }, includeStructure, ocrNoiseOptions);
        }
        return attachOcrStructure(ocr.result, includeStructure, ocrNoiseOptions);
      }
      if (ocr.kind === 'empty') {
        if (supportsVision) {
          return runVision(path, kind, args, ctx, documents, deps ?? {});
        }
        return fail('CONNECTOR_UNSUPPORTED', NO_VISION_COPY);
      }
      // error
      if (ocr.stopped || !ocr.fallbackable) return ocr.result;
      if (supportsVision) {
        return runVision(path, kind, args, ctx, documents, deps ?? {});
      }
      return ocr.result;
    }

    const doc = await nativeDocument(path, ext, probed, includeStructure);
    return {
      ok: true,
      data: {
        ...doc,
        engine: 'native',
        meta: withIgnored({ ...doc.meta, fileName: basename(path) }, documents),
      } satisfies ParsedDocument,
    };
  } catch (err) {
    return connectorFail(err);
  }
}

