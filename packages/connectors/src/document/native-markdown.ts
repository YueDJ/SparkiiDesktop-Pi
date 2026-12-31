import { readFile } from 'node:fs/promises';
import type { CellObject, WorkBook, WorkSheet } from 'xlsx';
import { ConnectorError } from '../types.js';
import { htmlToMarkdown } from './html-markdown.js';
import { unwrapCjsDefaultExport } from './cjs-interop.js';

/** PDF 只做文本层抽取，没有表格结构识别：单元格会被拍平成一行文字。 */
export function pdfPagesToMarkdown(pages: string[]): string {
  return pages.map((text, i) => `# 第 ${i + 1} 页\n${text}`).join('\n\n');
}

/** Explicit warning for callers: PDF tables are flattened to text, never faked as GFM. */
export const PDF_TABLE_UNSUPPORTED_WARNING =
  'PDF 仅抽取文本层，表格结构未识别：单元格会被拍平成文字，如需保留表格请提供原 DOCX/XLSX。';

interface SheetRange {
  start: { row: number; col: number };
  end: { row: number; col: number };
}

function colName(index: number): string {
  let name = '';
  let n = index + 1;
  while (n > 0) {
    const mod = (n - 1) % 26;
    name = String.fromCharCode(65 + mod) + name;
    n = Math.floor((n - 1) / 26);
  }
  return name;
}

function parseRange(ref: string | undefined): SheetRange | null {
  if (!ref) return null;
  const [from, to = from] = ref.split(':');
  const parse = (addr: string) => {
    const m = /^\$?([A-Za-z]+)\$?(\d+)$/.exec(addr);
    if (!m) return null;
    const col = [...m[1].toUpperCase()].reduce((sum, ch) => sum * 26 + (ch.charCodeAt(0) - 64), 0) - 1;
    return { row: Number.parseInt(m[2], 10) - 1, col };
  };
  const start = parse(from);
  const end = parse(to);
  if (!start || !end) return null;
  return {
    start: { row: Math.min(start.row, end.row), col: Math.min(start.col, end.col) },
    end: { row: Math.max(start.row, end.row), col: Math.max(start.col, end.col) },
  };
}

function cellText(cell: CellObject | undefined): string {
  if (!cell || cell.t === 'z') return '';
  if (typeof cell.w === 'string' && cell.w.length > 0) return cell.w;
  if (typeof cell.v === 'string') return cell.v;
  if (typeof cell.v === 'number' || typeof cell.v === 'boolean') return String(cell.v);
  if (cell.v instanceof Date) return cell.v.toISOString();
  if (typeof cell.f === 'string' && cell.f.length > 0) return `=${cell.f}`;
  return '';
}

function escapeCell(text: string): string {
  return text.replace(/\r?\n/g, '<br>').replace(/\|/g, '\\|').trim();
}

/**
 * 一个 sheet 转成「表名标题 + 一张 GFM 表」。
 * 无表头语义可依赖：首行当表头（报价表/评分表普遍如此），其余行是数据行。
 * 合并单元格 GFM 不支持：用 `<`（横向）/ `^`（纵向）保留合并语义，文字不丢。
 */
export function sheetToMarkdown(sheet: WorkSheet, sheetName: string): string {
  const heading = `## ${sheetName}`;
  const range = parseRange(sheet['!ref']);
  if (!range) return `${heading}\n\n（空工作表）`;

  const rows: string[][] = [];
  for (let r = range.start.row; r <= range.end.row; r++) {
    const row: string[] = [];
    for (let c = range.start.col; c <= range.end.col; c++) {
      row[c - range.start.col] = cellText(sheet[colName(c) + (r + 1)] as CellObject | undefined);
    }
    rows[r - range.start.row] = row;
  }

  const merges = sheet['!merges'] ?? [];
  for (const merge of merges) {
    const topRow = merge.s.r - range.start.row;
    const topCol = merge.s.c - range.start.col;
    if (!rows[topRow]) continue;
    for (let r = merge.s.r; r <= merge.e.r; r++) {
      const row = rows[r - range.start.row];
      if (!row) continue;
      for (let c = merge.s.c; c <= merge.e.c; c++) {
        const at = c - range.start.col;
        if (at < 0 || at >= row.length) continue;
        if (r === merge.s.r && c === merge.s.c) continue;
        // Preserve merge semantics: `<` horizontal, `^` vertical.
        row[at] = r === merge.s.r ? '<' : '^';
      }
    }
    const top = rows[topRow];
    if (top && topCol >= 0 && topCol < top.length && (top[topCol] ?? '') === '') {
      // Keep the top-left cell present even if blank so markers still align.
      top[topCol] = '';
    }
  }

  const isBlank = (row: string[] | undefined) => !row || row.every((cell) => (cell ?? '').trim() === '');
  while (rows.length > 0 && isBlank(rows[rows.length - 1])) rows.pop();
  if (rows.length === 0) return `${heading}\n\n（空工作表）`;
  let width = rows.reduce((max, row) => Math.max(max, row.length), 0);
  while (width > 1 && rows.every((row) => (row[width - 1] ?? '').trim() === '')) width -= 1;

  const line = (row: string[]) => {
    const cells: string[] = [];
    for (let i = 0; i < width; i++) cells.push(escapeCell(row[i] ?? ''));
    return `| ${cells.join(' | ')} |`;
  };
  const [header = [], ...body] = rows;
  const out = [heading, '', line(header), `| ${new Array(width).fill('---').join(' | ')} |`];
  for (const row of body) out.push(line(row));
  return out.join('\n');
}

export function workbookToMarkdown(wb: WorkBook): string {
  return wb.SheetNames.map((name) => sheetToMarkdown(wb.Sheets[name], name)).join('\n\n');
}

export async function xlsxToMarkdown(path: string): Promise<string> {
  const buf = await readFile(path).catch((e) => {
    throw new ConnectorError('CONNECTOR_IO', `cannot read ${path}: ${(e as Error).message}`);
  });
  const XLSX = unwrapCjsDefaultExport(await import('xlsx'));
  const wb = XLSX.read(buf, { type: 'buffer' });
  return workbookToMarkdown(wb);
}

/**
 * docx → Markdown，保留表格结构。
 * 有表格：convertToHtml + 本地 HTML→Markdown（表格输出 GFM，正文与表格顺序不变）；
 * 没有表格：退回 extractRawText，保持与旧版逐字一致。
 * 图片不落文本（与 extractRawText 一致），只保留其它文字。
 */
export async function docxToMarkdown(buf: Buffer): Promise<string> {
  const mammoth = unwrapCjsDefaultExport(await import('mammoth'));
  const { value: html } = await mammoth.convertToHtml(
    { buffer: buf },
    // 占位 src：图片不落 Markdown，这里只是避免 mammoth 把 base64 内联进 HTML。
    { convertImage: mammoth.images.imgElement(() => Promise.resolve({ src: '' })) },
  );
  if (!/<table[\s>]/i.test(html)) {
    const { value } = await mammoth.extractRawText({ buffer: buf });
    return value;
  }
  return htmlToMarkdown(html);
}

export interface PdfTextItem {
  str: string;
  transform: number[];
  width: number;
  height: number;
  hasEOL?: boolean;
  itemIndex: number;
}

export interface PdfPageText {
  page: number;
  width: number;
  height: number;
  items: PdfTextItem[];
}

export async function probePdf(path: string): Promise<{
  textLayer: string;
  pageCount: number;
  pages: string[];
  /** 每页文本 item 的坐标/顺序（W2：供 structure 映射；无文本层时省略，避免伪造坐标）。 */
  pageItems?: PdfPageText[];
}> {
  try {
    const buf = await readFile(path);
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const doc = await getDocument({
      data: new Uint8Array(buf),
      disableFontFace: true,
      useSystemFonts: true,
    }).promise;
    const pages: string[] = [];
    const pageItems: PdfPageText[] = [];
    let hasAnyItem = false;
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      const items = Array.isArray(content.items) ? content.items : [];
      pages.push(items.map((it: any) => 'str' in it ? String(it.str ?? '') : '').join(' '));
      const textItems: PdfTextItem[] = [];
      items.forEach((it: any, index: number) => {
        if (!it || typeof it !== 'object' || !('str' in it)) return;
        const str = String(it.str ?? '');
        if (str.length === 0) return;
        hasAnyItem = true;
        const rawTransform = Array.isArray(it.transform) ? it.transform.map(Number) : [];
        const transform = rawTransform.length === 6 && rawTransform.every(Number.isFinite)
          ? rawTransform
          : [1, 0, 0, 1, 0, 0];
        const width = Number.isFinite(Number(it.width)) ? Number(it.width) : 0;
        const height = Number.isFinite(Number(it.height)) ? Number(it.height) : 0;
        textItems.push({
          str,
          transform,
          width,
          height,
          ...(it.hasEOL === true ? { hasEOL: true } : {}),
          itemIndex: index,
        });
      });
      let width = 0;
      let height = 0;
      if (typeof page.getViewport === 'function') {
        const viewport = page.getViewport({ scale: 1 });
        width = Number(viewport?.width) || 0;
        height = Number(viewport?.height) || 0;
      }
      pageItems.push({ page: i, width, height, items: textItems });
    }
    const textLayer = pages.every((p) => p === '') ? '' : pages.join('\n');
    return {
      textLayer,
      pageCount: doc.numPages,
      pages,
      ...(hasAnyItem ? { pageItems } : {}),
    };
  } catch (err) {
    if (err instanceof ConnectorError) throw err;
    const record = err && typeof err === 'object' ? err as { name?: unknown; message?: unknown } : {};
    const name = typeof record.name === 'string' ? record.name : '';
    const message = err instanceof Error ? err.message : typeof record.message === 'string' ? record.message : '';
    if (/password/i.test(name) || /password|encrypt/i.test(message)) {
      throw new ConnectorError('ENCRYPTED', 'document is encrypted');
    }
    throw new ConnectorError('CONNECTOR_IO', '无法读取该文件。');
  }
}
