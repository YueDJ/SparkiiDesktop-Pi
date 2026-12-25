import type { DocumentBlock, DocumentStructure, DocumentTable } from './types.js';
import {
  htmlToMarkdown,
  htmlToMarkdownChunks,
  parseHtml,
  type HtmlElement,
  type HtmlNode,
} from './html-markdown.js';
import { pdfPagesToMarkdown, type PdfPageText } from './native-markdown.js';
import {
  detectRepeatedEdgeNoise,
  isOcrNoiseLine,
  isRepeatedEdgeLine,
  type OcrNoiseFilterOptions,
} from './ocr-noise.js';

export {
  DEFAULT_OCR_HEADER_FOOTER_PATTERNS,
  DEFAULT_OCR_WATERMARK_BLACKLIST,
  DEFAULT_OCR_WATERMARK_PATTERNS,
  detectRepeatedEdgeNoise,
  isOcrNoiseLine,
  isOcrNoiseQuote,
  isOcrPageHeadingLine,
  type OcrNoiseFilterOptions,
} from './ocr-noise.js';

export const DOC_STRUCTURE_PARSER_VERSION = 'doc-struct-v1';

export interface StructureBuildResult {
  structure: DocumentStructure;
  warnings: string[];
}

type LocatorSource = NonNullable<DocumentBlock['locator']>['source'];

function blockId(kind: DocumentBlock['kind'], seq: number, charStart: number): string {
  return `blk-${kind}-${seq}-${charStart}`;
}

function isElementNode(node: HtmlNode): node is HtmlElement {
  return node.tag !== '#text';
}

const BLOCK_TAGS = new Set([
  'p', 'div', 'li', 'tr', 'td', 'th', 'table', 'thead', 'tbody', 'tfoot',
  'ul', 'ol', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre',
]);

function htmlTextContent(node: HtmlNode): string {
  if (!isElementNode(node)) return node.text;
  if (node.tag === 'img' || node.tag === 'style' || node.tag === 'script') return '';
  if (node.tag === 'br') return ' ';
  let out = '';
  for (const child of node.children) {
    const part = htmlTextContent(child);
    if (!part) continue;
    if (out && isElementNode(child) && BLOCK_TAGS.has(child.tag)) out += ' ';
    out += part;
  }
  return out;
}

function normalizePlain(raw: string): string {
  return raw.replace(/[ \t\r\n]+/g, ' ').trim();
}

function plainTextOf(node: HtmlNode): string {
  return normalizePlain(htmlTextContent(node));
}

function normalizeForCompare(raw: string): string {
  return raw.normalize('NFKC').replace(/[\s\u200b-\u200d\ufeff]+/g, '');
}

function lineKind(line: string): DocumentBlock['kind'] {
  if (/^#{1,6}\s+/.test(line)) return 'heading';
  if (/^(?:[-*+]|\d+[.)])\s+/.test(line)) return 'listItem';
  return 'paragraph';
}

interface LineRange {
  start: number;
  end: number;
  text: string;
}

function lineRanges(text: string, from = 0, to = text.length): LineRange[] {
  const out: LineRange[] = [];
  const slice = text.slice(from, to);
  const re = /[^\r\n]+/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(slice))) {
    const raw = match[0];
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const lead = raw.length - raw.trimStart().length;
    const start = from + match.index + lead;
    out.push({ start, end: start + trimmed.length, text: trimmed });
  }
  return out;
}

function splitPlainBlocks(
  text: string,
  source: LocatorSource,
  options: { page?: number; from?: number; to?: number; seqStart?: number } = {},
): DocumentBlock[] {
  const blocks: DocumentBlock[] = [];
  let seq = options.seqStart ?? 0;
  for (const line of lineRanges(text, options.from ?? 0, options.to ?? text.length)) {
    const kind = lineKind(line.text);
    const paragraphIndex = seq;
    blocks.push({
      id: blockId(kind, seq, line.start),
      kind,
      ...(options.page !== undefined ? { page: options.page } : {}),
      paragraph: paragraphIndex,
      charStart: line.start,
      charEnd: line.end,
      text: line.text,
      locator: {
        source,
        ...(options.page !== undefined ? { page: options.page } : {}),
        paragraphIndex,
      },
    });
    seq += 1;
  }
  return blocks;
}

function singlePage(text: string): Array<{ page: number; charStart: number; charEnd: number }> {
  return [{ page: 1, charStart: 0, charEnd: text.length }];
}

function fallbackParagraphStructure(
  text: string,
  source: LocatorSource,
  warning: string,
): StructureBuildResult {
  const blocks = splitPlainBlocks(text, source, { page: 1 });
  return {
    structure: {
      parserVersion: DOC_STRUCTURE_PARSER_VERSION,
      text,
      blocks,
      pages: singlePage(text),
    },
    warnings: [warning],
  };
}

function collectHtmlBlockInfos(html: string): Array<{ text: string; kind: DocumentBlock['kind'] }> {
  const root = parseHtml(html);
  const infos: Array<{ text: string; kind: DocumentBlock['kind'] }> = [];
  const visit = (node: HtmlElement) => {
    for (const child of node.children) {
      if (!isElementNode(child)) continue;
      const tag = child.tag;
      if (/^h[1-6]$/.test(tag)) {
        infos.push({ text: plainTextOf(child), kind: 'heading' });
      } else if (tag === 'p') {
        infos.push({ text: plainTextOf(child), kind: 'paragraph' });
      } else if (tag === 'li') {
        const hasBlockChild = child.children.some((c) => isElementNode(c) && (c.tag === 'p' || c.tag === 'ul' || c.tag === 'ol'));
        if (hasBlockChild) visit(child);
        else infos.push({ text: plainTextOf(child), kind: 'listItem' });
      } else {
        visit(child);
      }
    }
  };
  visit(root);
  return infos.filter((info) => info.text.length > 0);
}

/** 无表格 docx：canonical text 来自 extractRawText；HTML 只用于推断块 kind（不改 canonical）。 */
export function buildDocxStructureFromRawText(text: string, html?: string): StructureBuildResult {
  const infos = html ? collectHtmlBlockInfos(html) : [];
  const normalizedInfos = infos.map((info) => ({ ...info, norm: normalizeForCompare(info.text) }));
  let infoCursor = 0;
  const blocks: DocumentBlock[] = [];
  let seq = 0;
  for (const line of lineRanges(text)) {
    const norm = normalizeForCompare(line.text);
    let kind: DocumentBlock['kind'] = lineKind(line.text);
    for (let i = infoCursor; i < normalizedInfos.length; i++) {
      if (normalizedInfos[i].norm === norm) {
        kind = normalizedInfos[i].kind;
        infoCursor = i + 1;
        break;
      }
    }
    const paragraphIndex = seq;
    blocks.push({
      id: blockId(kind, seq, line.start),
      kind,
      paragraph: paragraphIndex,
      charStart: line.start,
      charEnd: line.end,
      text: line.text,
      locator: { source: 'docx', paragraphIndex },
    });
    seq += 1;
  }
  return {
    structure: {
      parserVersion: DOC_STRUCTURE_PARSER_VERSION,
      text,
      blocks,
      tables: [],
      pages: singlePage(text),
    },
    warnings: [],
  };
}

function escapeGfmCell(text: string): string {
  return text.replace(/\r?\n/g, '<br>').replace(/\|/g, '\\|').trim();
}

function tableRows(table: HtmlElement): HtmlElement[] {
  const rows: HtmlElement[] = [];
  for (const child of table.children) {
    if (!isElementNode(child)) continue;
    if (child.tag === 'tr') rows.push(child);
    else if (child.tag === 'thead' || child.tag === 'tbody' || child.tag === 'tfoot') {
      for (const grand of child.children) {
        if (isElementNode(grand) && grand.tag === 'tr') rows.push(grand);
      }
    }
  }
  return rows;
}

function tableCells(tr: HtmlElement): HtmlElement[] {
  return tr.children.filter(
    (child): child is HtmlElement => isElementNode(child) && (child.tag === 'td' || child.tag === 'th'),
  );
}

function tableCaption(table: HtmlElement): string | undefined {
  const caption = table.children.find(
    (child): child is HtmlElement => isElementNode(child) && child.tag === 'caption',
  );
  if (!caption) return undefined;
  const text = plainTextOf(caption);
  return text.length > 0 ? text : undefined;
}

function findCellOffset(text: string, cellText: string, from: number, tableEnd: number): number {
  if (!cellText) return Math.min(from, tableEnd);
  for (const candidate of [escapeGfmCell(cellText), cellText]) {
    if (!candidate) continue;
    const at = text.indexOf(candidate, from);
    if (at >= 0 && at < tableEnd) return at;
  }
  return -1;
}

/**
 * 有表格 docx：canonical text 与 structure 走同一 htmlToMarkdown 管线；
 * DocumentTable 从同一 HTML DOM 的 colspan/rowspan 构建（不能从 GFM 反推）。
 */
export function buildDocxStructureFromHtml(html: string, text: string): StructureBuildResult {
  const builtText = htmlToMarkdown(html);
  if (builtText !== text) {
    return fallbackParagraphStructure(
      text,
      'docx',
      'structure fallback: canonical HTML text mismatch; blocks rebuilt from canonical text without tables',
    );
  }
  const chunks = htmlToMarkdownChunks(html);
  const blocks: DocumentBlock[] = [];
  const tables: DocumentTable[] = [];
  let cursor = 0;
  let seq = 0;
  let tableSeq = 0;
  let failed = false;

  for (const chunk of chunks) {
    let idx = text.indexOf(chunk.rendered, cursor);
    if (idx < 0) idx = text.indexOf(chunk.rendered);
    if (idx < 0) {
      failed = true;
      break;
    }
    const node = chunk.node;
    const chunkEnd = idx + chunk.rendered.length;

    if (node?.tag === 'table') {
      tableSeq += 1;
      const tableId = `tbl-${tableSeq}-${idx}`;
      const id = blockId('table', seq, idx);
      const paragraphIndex = seq;
      const rows: DocumentTable['rows'] = [];
      const trs = tableRows(node);
      const occupied: boolean[][] = [];
      let cellCursor = idx;

      trs.forEach((tr, rowIndex) => {
        let colIndex = 0;
        const cells: DocumentTable['rows'][number]['cells'] = [];
        for (const td of tableCells(tr)) {
          while (occupied[rowIndex]?.[colIndex]) colIndex += 1;
          const colSpan = Math.max(1, Number.parseInt(td.attrs.colspan ?? '1', 10) || 1);
          const rawRowSpan = Math.max(1, Number.parseInt(td.attrs.rowspan ?? '1', 10) || 1);
          const rowSpan = Math.min(rawRowSpan, Math.max(1, trs.length - rowIndex));
          const cellText = plainTextOf(td);
          let charStart = findCellOffset(text, cellText, Math.max(cellCursor, idx), chunkEnd);
          if (charStart < 0) charStart = Math.min(cellCursor, chunkEnd);
          const charEnd = cellText
            ? Math.min(charStart + cellText.length, chunkEnd)
            : charStart;
          cells.push({
            colIndex,
            text: cellText,
            charStart,
            charEnd,
            ...(rowSpan > 1 ? { rowSpan } : {}),
            ...(colSpan > 1 ? { colSpan } : {}),
          });
          if (cellText) cellCursor = Math.max(cellCursor, charStart + cellText.length);
          for (let dr = 0; dr < rowSpan; dr += 1) {
            occupied[rowIndex + dr] ??= [];
            for (let dc = 0; dc < colSpan; dc += 1) occupied[rowIndex + dr][colIndex + dc] = true;
          }
          colIndex += colSpan;
        }
        rows.push({ rowIndex, cells });
      });

      const caption = tableCaption(node);
      tables.push({
        id: tableId,
        blockId: id,
        ...(caption ? { caption } : {}),
        charStart: idx,
        charEnd: chunkEnd,
        rows,
      });
      blocks.push({
        id,
        kind: 'table',
        paragraph: paragraphIndex,
        charStart: idx,
        charEnd: chunkEnd,
        text: text.slice(idx, chunkEnd),
        tableId,
        locator: { source: 'docx', paragraphIndex },
      });
      seq += 1;
      cursor = chunkEnd;
      continue;
    }

    if (node && (node.tag === 'ul' || node.tag === 'ol')) {
      let lineStart = 0;
      for (const line of chunk.rendered.split('\n')) {
        const trimmed = line.trim();
        if (trimmed) {
          const lead = line.length - line.trimStart().length;
          const start = idx + lineStart + lead;
          const end = start + trimmed.length;
          const kind: DocumentBlock['kind'] = 'listItem';
          const paragraphIndex = seq;
          blocks.push({
            id: blockId(kind, seq, start),
            kind,
            paragraph: paragraphIndex,
            charStart: start,
            charEnd: end,
            text: text.slice(start, end),
            locator: { source: 'docx', paragraphIndex },
          });
          seq += 1;
        }
        lineStart += line.length + 1;
      }
      cursor = chunkEnd;
      continue;
    }

    const tag = node?.tag ?? '';
    const kind: DocumentBlock['kind'] = /^h[1-6]$/.test(tag) ? 'heading' : 'paragraph';
    const paragraphIndex = seq;
    blocks.push({
      id: blockId(kind, seq, idx),
      kind,
      paragraph: paragraphIndex,
      charStart: idx,
      charEnd: chunkEnd,
      text: text.slice(idx, chunkEnd),
      locator: { source: 'docx', paragraphIndex },
    });
    seq += 1;
    cursor = chunkEnd;
  }

  if (failed) {
    return fallbackParagraphStructure(
      text,
      'docx',
      'structure fallback: HTML block could not be mapped into canonical text; tables omitted',
    );
  }
  return {
    structure: {
      parserVersion: DOC_STRUCTURE_PARSER_VERSION,
      text,
      blocks,
      tables,
      pages: singlePage(text),
    },
    warnings: [],
  };
}

/** 一次 mammoth 解析同时产出 canonical text 与 structure（docx 有表/无表分支遵循 T2 结论）。 */
export async function parseDocxWithStructure(buf: Buffer): Promise<{
  text: string;
  structure: DocumentStructure;
  warnings: string[];
}> {
  const mammoth = await import('mammoth');
  const { value: html } = await mammoth.convertToHtml(
    { buffer: buf },
    { convertImage: mammoth.images.imgElement(() => Promise.resolve({ src: '' })) },
  );
  const hasTable = /<table[\s>]/i.test(html);
  if (hasTable) {
    const text = htmlToMarkdown(html);
    const result = buildDocxStructureFromHtml(html, text);
    return { text, structure: result.structure, warnings: result.warnings };
  }
  const { value: text } = await mammoth.extractRawText({ buffer: buf });
  const result = buildDocxStructureFromRawText(text, html);
  return { text, structure: result.structure, warnings: result.warnings };
}

export interface BuildPdfStructureInput {
  text: string;
  pages: string[];
  pageItems?: PdfPageText[];
}

function pdfPageLineGroups(
  pageText: string,
  page: PdfPageText | undefined,
): Array<{ start: number; end: number; itemIndex?: number }> {
  const items = page?.items ?? [];
  if (items.length === 0) {
    const trimmed = pageText.trim();
    if (!trimmed) return [];
    const start = pageText.length - pageText.trimStart().length;
    return [{ start, end: start + trimmed.length }];
  }
  const joined = items.map((it) => it.str).join(' ');
  if (joined !== pageText) {
    const trimmed = pageText.trim();
    if (!trimmed) return [];
    const start = pageText.length - pageText.trimStart().length;
    return [{ start, end: start + trimmed.length, itemIndex: items[0].itemIndex }];
  }
  const groups: Array<{ start: number; end: number; itemIndex?: number }> = [];
  let pos = 0;
  let groupStart = 0;
  let groupItemIndex: number | undefined;
  items.forEach((item, index) => {
    if (groupItemIndex === undefined) {
      groupItemIndex = item.itemIndex;
      groupStart = pos;
    }
    pos += item.str.length;
    const isEnd = item.hasEOL === true || index === items.length - 1;
    if (isEnd) {
      const raw = pageText.slice(groupStart, pos);
      const trimmed = raw.trim();
      if (trimmed) {
        const lead = raw.length - raw.trimStart().length;
        groups.push({ start: groupStart + lead, end: groupStart + lead + trimmed.length, itemIndex: groupItemIndex });
      }
      groupItemIndex = undefined;
    }
    if (index < items.length - 1) pos += 1; // join(' ') separator
  });
  return groups;
}

/**
 * PDF native structure：page ranges 按 `# 第 N 页` 分段；页内 blocks 对应页文本行/段，
 * 无文本层时仅保留页级锚点（不伪造 bbox）。
 */
export function buildPdfStructure(input: BuildPdfStructureInput): StructureBuildResult {
  const pages = input.pages;
  const expected = pdfPagesToMarkdown(pages);
  if (expected !== input.text) {
    return fallbackParagraphStructure(
      input.text,
      'pdf',
      'structure fallback: PDF page text mismatch; blocks rebuilt from canonical text',
    );
  }
  const pageItemsByPage = new Map<number, PdfPageText>();
  for (const page of input.pageItems ?? []) pageItemsByPage.set(page.page, page);

  const blocks: DocumentBlock[] = [];
  const pageRanges: Array<{ page: number; charStart: number; charEnd: number }> = [];
  let cursor = 0;
  let seq = 0;

  pages.forEach((pageText, index) => {
    const page = index + 1;
    const heading = `# 第 ${page} 页`;
    const headingStart = cursor;
    const headingEnd = headingStart + heading.length;
    const contentStart = headingEnd + 1;
    const contentEnd = contentStart + pageText.length;
    pageRanges.push({ page, charStart: headingStart, charEnd: contentEnd });

    const headingSeq = seq;
    blocks.push({
      id: blockId('heading', headingSeq, headingStart),
      kind: 'heading',
      page,
      paragraph: headingSeq,
      charStart: headingStart,
      charEnd: headingEnd,
      text: input.text.slice(headingStart, headingEnd),
      locator: { source: 'pdf', page, paragraphIndex: headingSeq },
    });
    seq += 1;

    for (const group of pdfPageLineGroups(pageText, pageItemsByPage.get(page))) {
      const start = contentStart + group.start;
      const end = contentStart + group.end;
      const paragraphIndex = seq;
      blocks.push({
        id: blockId('paragraph', seq, start),
        kind: 'paragraph',
        page,
        paragraph: paragraphIndex,
        charStart: start,
        charEnd: end,
        text: input.text.slice(start, end),
        locator: {
          source: 'pdf',
          page,
          ...(group.itemIndex !== undefined ? { itemIndex: group.itemIndex } : {}),
          paragraphIndex,
        },
      });
      seq += 1;
    }

    cursor = contentEnd + 2; // '\n\n' between pages
  });

  return {
    structure: {
      parserVersion: DOC_STRUCTURE_PARSER_VERSION,
      text: input.text,
      blocks,
      pages: pageRanges,
    },
    warnings: [],
  };
}

const PAGE_HEADING_RE = /^#\s*第\s*(\d+)\s*页\s*$/gm;

interface OcrPageLines {
  page: number;
  lines: LineRange[];
}

/** 过滤页内的水印/页眉页脚，并计算跨页重复首尾行；保持原始 char offsets。 */
function filterOcrPageLines(
  pages: Array<{ page: number; lines: LineRange[] }>,
  options: OcrNoiseFilterOptions,
): OcrPageLines[] {
  const staticFiltered = pages.map((page) => ({
    page: page.page,
    lines: page.lines.filter((line) => !isOcrNoiseLine(line.text, options)),
  }));
  const repeated = detectRepeatedEdgeNoise(
    staticFiltered.map((page) => page.lines.map((line) => line.text)),
    options,
  );
  return staticFiltered.map((page) => {
    const lines = page.lines.filter((line, index) => (
      !isRepeatedEdgeLine(line.text, index, page.lines.length, repeated)
    ));
    return { page: page.page, lines };
  });
}

/**
 * OCR / structure 引擎 markdown 按 `# 第 N 页` 生成 page anchors 与段落 blocks（无 bbox）。
 *
 * - `# 第 N 页` 只生成 page anchor，不进入 clause 正文（也不生成 heading block）；
 * - 扫描 App 水印、页眉页脚（含跨页重复首尾行）不进入 blocks；
 * - `structure.text` 保持 OCR markdown 原文不变，char offsets / 文本 sha / JSON 结构与既有消费方兼容。
 */
export function buildOcrStructure(
  text: string,
  options: OcrNoiseFilterOptions = {},
): StructureBuildResult {
  const headings: Array<{ page: number; index: number; lineEnd: number }> = [];
  PAGE_HEADING_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PAGE_HEADING_RE.exec(text))) {
    const index = match.index;
    const lineEnd = text.indexOf('\n', index);
    headings.push({
      page: Number.parseInt(match[1] ?? '1', 10) || 1,
      index,
      lineEnd: lineEnd === -1 ? text.length : lineEnd,
    });
  }
  if (headings.length === 0) {
    const rawLines = lineRanges(text);
    const repeated = detectRepeatedEdgeNoise([rawLines.map((line) => line.text)], options);
    const blocks: DocumentBlock[] = [];
    let seq = 0;
    const kept = rawLines.filter((line, index) => (
      !isOcrNoiseLine(line.text, options)
      && !isRepeatedEdgeLine(line.text, index, rawLines.length, repeated)
    ));
    for (const line of kept) {
      const kind = lineKind(line.text);
      const paragraphIndex = seq;
      blocks.push({
        id: blockId(kind, seq, line.start),
        kind,
        page: 1,
        paragraph: paragraphIndex,
        charStart: line.start,
        charEnd: line.end,
        text: line.text,
        locator: { source: 'ocr', page: 1, paragraphIndex },
      });
      seq += 1;
    }
    return {
      structure: {
        parserVersion: DOC_STRUCTURE_PARSER_VERSION,
        text,
        blocks,
        pages: singlePage(text),
      },
      warnings: ['structure: OCR page headings not found; using single page-level fallback'],
    };
  }

  const pageRanges: Array<{ page: number; charStart: number; charEnd: number }> = [];
  const rawPages: Array<{ page: number; lines: LineRange[] }> = [];
  const firstHeading = headings[0]!;
  const preHeadingLines = firstHeading.index > 0
    ? lineRanges(text, 0, firstHeading.index)
    : [];
  headings.forEach((heading, i) => {
    const nextIndex = headings[i + 1]?.index ?? text.length;
    let sectionEnd = nextIndex;
    while (sectionEnd > heading.lineEnd + 1 && /\s/.test(text[sectionEnd - 1] ?? '')) sectionEnd -= 1;
    pageRanges.push({ page: heading.page, charStart: heading.index, charEnd: sectionEnd });
    const contentStart = Math.min(heading.lineEnd + 1, sectionEnd);
    const lines = lineRanges(text, contentStart, sectionEnd);
    rawPages.push({
      page: heading.page,
      lines: i === 0 ? [...preHeadingLines, ...lines] : lines,
    });
  });

  const filteredPages = filterOcrPageLines(rawPages, options);
  const blocks: DocumentBlock[] = [];
  let seq = 0;
  for (const page of filteredPages) {
    for (const line of page.lines) {
      const kind = lineKind(line.text);
      const paragraphIndex = seq;
      blocks.push({
        id: blockId(kind, seq, line.start),
        kind,
        page: page.page,
        paragraph: paragraphIndex,
        charStart: line.start,
        charEnd: line.end,
        text: line.text,
        locator: { source: 'ocr', page: page.page, paragraphIndex },
      });
      seq += 1;
    }
  }
  return {
    structure: {
      parserVersion: DOC_STRUCTURE_PARSER_VERSION,
      text,
      blocks,
      pages: pageRanges,
    },
    warnings: [],
  };
}

/** txt/md/csv/xlsx 等简单文本：按行/空行切段落 blocks，offset 直接映射。 */
export function buildTextStructure(text: string, source: LocatorSource = 'text'): StructureBuildResult {
  const blocks = splitPlainBlocks(text, source, { page: 1 });
  return {
    structure: {
      parserVersion: DOC_STRUCTURE_PARSER_VERSION,
      text,
      blocks,
      pages: singlePage(text),
    },
    warnings: [],
  };
}
