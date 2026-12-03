/**
 * Generic Markdown + images → DOCX compiler (P1 main-process capability).
 * No business semantics. Parses a deterministic subset of Markdown (headings,
 * paragraphs, bullet lists, tables, images) into a DOCX via the existing `docx`
 * dep, and adds the two things a delivered bid document needs on its own:
 * a table of contents page and page numbers in the footer.
 *
 * Format decisions (see the delivery report for the trade-offs):
 *  - 目录 is a static list of headings, no page numbers and no TOC field: Word/
 *    WPS show it correctly on first open, nothing to "update".
 *  - Page numbers are real PAGE / NUMPAGES fields. Word repaginates them itself;
 *    WPS may need one 「更新域」 before the total shows up.
 *  - A Markdown table only becomes a `<w:tbl>` when it is a *complete* table
 *    (header row + separator row + rows with matching column counts). Anything
 *    else falls back to plain paragraphs, so a half-written table never loses
 *    text.
 */
export interface CompileImage {
  /** Reference as written in Markdown, e.g. figures/arch-3-2.png */
  ref: string;
  /** PNG bytes */
  data: Buffer;
}

export interface CompileSection {
  title: string;
  markdown: string;
}

export interface CompileResult {
  ok: boolean;
  docx?: Buffer;
  error?: string;
}

export type CellAlign = 'left' | 'center' | 'right';

/** Parsed manuscript — the shape the DOCX renderer walks (and the tests pin). */
export type ManuscriptBlock =
  | { kind: 'heading'; level: 1 | 2 | 3 | 4; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'bullet'; text: string }
  | { kind: 'image'; alt: string; ref: string }
  | { kind: 'table'; header: string[]; align: CellAlign[]; rows: string[][] };

export interface TocEntry {
  level: 1 | 2 | 3 | 4;
  text: string;
}

const TOC_TITLE = '目录';
/**
 * Table frame width in twips. The A4 text box is 11906 - 2 * 1440 = 9026 twips
 * (15.92cm with docx's default 1in margins); the table is drawn 26 twips
 * (0.05cm) narrower so a bordered table never lands on the page margin. Do not
 * "fix" it to 9026 — the gap is deliberate.
 */
const TABLE_WIDTH_DXA = 9000;

/**
 * Figure display width, in logical px at 96dpi (docx's own image unit:
 * 1px = 9525 EMU). 586px = 6.10in = 15.5cm, the print width the delivery
 * sample was measured at (299.9 ppi on A4, no margin overflow).
 *
 * It is a touch narrower than the 9000-twip table frame (15.88cm) on purpose:
 * 15.5cm is the width the delivery sample was measured at and it keeps a clear
 * gap to the margin, and a figure a hair small beats one 0.9cm over the edge.
 */
const FIGURE_WIDTH_PX = 586;

/** Resolve the width for an embedded image from its pixel dimensions if available. */
function imageSize(data: Buffer): { w: number; h: number } | null {
  // PNG IHDR: signature 8 + length 4 + 'IHDR' 4 + width 4 + height 4
  if (data.length > 24 && data.subarray(12, 16).toString('ascii') === 'IHDR') {
    const w = data.readUInt32BE(16);
    const h = data.readUInt32BE(20);
    if (w > 0 && h > 0) return { w, h };
  }
  return null;
}

/**
 * Display box for a figure, in logical px at 96dpi.
 *
 * Raster pixels are NOT display pixels: a 640px figure and a 1831px figure both
 * print at the same 15.5cm, only sharper. So a figure wider than the body width
 * is scaled *down* to fill it exactly, and a figure narrower than the body width
 * keeps its own pixel size — upscaling would only make it blurrier.
 */
export function imageDisplaySize(dims: { w: number; h: number }): { width: number; height: number } {
  const width = Math.max(1, Math.min(dims.w, FIGURE_WIDTH_PX));
  const height = Math.max(1, Math.round((dims.h * width) / dims.w));
  return { width, height };
}

/**
 * Split one Markdown table row into cells. `\|` is a literal pipe; the outer
 * pipes are optional. Returns null when the line is not a table row at all.
 */
export function splitTableRow(line: string): string[] | null {
  const text = line.trim();
  if (!text.includes('|')) return null;
  const cells: string[] = [];
  let cell = '';
  let started = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && text[i + 1] === '|') {
      cell += '|';
      i++;
      continue;
    }
    if (ch === '|') {
      if (!started && cell.trim() === '') {
        // leading pipe — does not open a cell
        started = true;
        cell = '';
        continue;
      }
      cells.push(cell.trim());
      cell = '';
      started = true;
      continue;
    }
    cell += ch;
  }
  // Trailing pipe leaves nothing behind; a real cell keeps its text.
  if (cell.trim() !== '' || !text.trimEnd().endsWith('|')) cells.push(cell.trim());
  if (!started) return null;
  return cells;
}

/** `|---|:---:|---:|` → per-column alignment; null when it is not a separator. */
function parseSeparator(line: string, columns: number): CellAlign[] | null {
  const cells = splitTableRow(line);
  if (!cells || cells.length !== columns) return null;
  const align: CellAlign[] = [];
  for (const cell of cells) {
    if (!/^:?-{1,}:?$/.test(cell)) return null;
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    align.push(left && right ? 'center' : right ? 'right' : 'left');
  }
  return align;
}

interface TableBlock {
  header: string[];
  align: CellAlign[];
  rows: string[][];
  /** index of the first line after the table */
  next: number;
}

/**
 * Parse a complete table starting at `start`. Half-formed tables (no separator,
 * ragged column counts) return null so the caller keeps the raw lines as
 * paragraphs — losing a cell is worse than losing the table formatting.
 */
export function parseTableBlock(lines: string[], start: number): TableBlock | null {
  const header = splitTableRow(lines[start] ?? '');
  if (!header || header.length < 2) return null;
  const align = parseSeparator(lines[start + 1] ?? '', header.length);
  if (!align) return null;
  const rows: string[][] = [];
  let i = start + 2;
  for (; i < lines.length; i++) {
    const cells = splitTableRow(lines[i]);
    if (!cells) break;
    if (cells.length !== header.length) return null;
    rows.push(cells);
  }
  return { header, align, rows, next: i };
}

/** Markdown subset → blocks. Section titles become level-1 headings. */
export function parseManuscript(sections: CompileSection[]): ManuscriptBlock[] {
  const blocks: ManuscriptBlock[] = [];
  for (const section of sections) {
    const title = String(section.title ?? '').trim();
    blocks.push({ kind: 'heading', level: 1, text: title });
    // A chapter file often starts by repeating its own title as a heading; keep
    // the text in the body (it is the author's manuscript) but flag it so the
    // 目录 does not list the same chapter twice.
    const titleKey = plainHeadingText(title);
    let leadBlock = true;
    const lines = String(section.markdown ?? '').replace(/\r/g, '').split('\n');
    for (let i = 0; i < lines.length; i++) {
      const first = leadBlock;
      leadBlock = false;
      const line = lines[i].trim();
      if (!line) continue;
      // Anchor comments → skip.
      if (line.startsWith('<!--')) continue;

      const table = parseTableBlock(lines, i);
      if (table) {
        blocks.push({ kind: 'table', header: table.header, align: table.align, rows: table.rows });
        i = table.next - 1;
        continue;
      }
      // Image: ![alt](ref)
      const img = /^!\[([^\]]*)\]\(([^)]+)\)$/.exec(line);
      if (img) {
        blocks.push({ kind: 'image', alt: img[1], ref: img[2].trim() });
        continue;
      }
      // Headings: # … ####
      const h = /^(#{1,6})\s+(.*)$/.exec(line);
      if (h) {
        const level = Math.min(4, h[1].length) as 1 | 2 | 3 | 4;
        const text = h[2].trim();
        // 章节文件常以「重复自己的章标题」开头（`## 5.2 总体架构` 在章「5.2 总体架构」下）。
        // 屏幕上那块标题已经由章节头渲染过了，导出再打一遍就是同一行字出现两次，
        // 用户回 Word 第一件事就是删它。只丢这个开头的重复标题，其余一律不动。
        if (first && titleKey && plainHeadingText(text) === titleKey) continue;
        blocks.push({ kind: 'heading', level, text });
        continue;
      }
      // Bullet: - / *
      const bullet = /^[-*]\s+(.*)$/.exec(line);
      if (bullet) {
        blocks.push({ kind: 'bullet', text: bullet[1] });
        continue;
      }
      blocks.push({ kind: 'paragraph', text: line });
    }
  }
  return blocks;
}

function plainHeadingText(text: string): string {
  return text
    .replace(/\s+/g, '')
    .replace(/^[0-9]+(?:\.[0-9]+)*[.、．]?/, '')
    .replace(/^第[0-9一二三四五六七八九十百]+[章节条]/, '');
}

/**
 * Table-of-contents entries: every heading, in document order.
 *
 * A chapter file that repeats its own title is already dropped by
 * `parseManuscript`, so a chapter is never listed twice.
 */
export function tocEntries(blocks: ManuscriptBlock[]): TocEntry[] {
  const entries: TocEntry[] = [];
  for (const block of blocks) {
    if (block.kind !== 'heading') continue;
    const text = block.text.trim();
    if (!text) continue;
    entries.push({ level: block.level, text });
  }
  return entries;
}

/** Strip **bold** / `code` markers — used for width measuring. */
function stripInline(text: string): string {
  return text.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1');
}

/** East-Asian characters occupy roughly two Latin character widths. */
function displayWidth(text: string): number {
  let width = 0;
  for (const ch of stripInline(text)) {
    width += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1;
  }
  return width;
}

/** Proportional column widths (twips) from the longest cell in each column. */
export function columnWidths(header: string[], rows: string[][]): number[] {
  const weights = header.map((cell, ci) => {
    const longest = Math.max(displayWidth(cell), ...rows.map((r) => displayWidth(r[ci] ?? '')));
    return Math.min(48, Math.max(4, longest));
  });
  const total = weights.reduce((a, b) => a + b, 0) || 1;
  const widths = weights.map((w) => Math.max(720, Math.round((TABLE_WIDTH_DXA * w) / total)));
  // Correct rounding drift so the table still spans the body width.
  const drift = TABLE_WIDTH_DXA - widths.reduce((a, b) => a + b, 0);
  widths[widths.length - 1] += drift;
  return widths;
}

/**
 * Compile sections into a DOCX buffer. `docx` is dynamically imported so this
 * module stays importable in tests that don't need the real library.
 */
export async function compileDocx(
  sections: CompileSection[],
  images: CompileImage[],
  title: string,
): Promise<CompileResult> {
  try {
    const {
      Document, Packer, Paragraph, HeadingLevel, ImageRun, TextRun, AlignmentType,
      Table, TableRow, TableCell, WidthType, BorderStyle, Footer, PageNumber, ShadingType,
      TableLayoutType,
    } = await import('docx');
    const byRef = new Map(images.map((i) => [i.ref.replace(/\\/g, '/'), i.data]));
    const blocks = parseManuscript(sections);
    const toc = tocEntries(blocks);

    /** Inline runs for a table cell: **bold** and `code`. */
    const cellRuns = (text: string, bold = false) => {
      const runs: import('docx').TextRun[] = [];
      const pattern = /\*\*([^*]+)\*\*|`([^`]+)`/g;
      let last = 0;
      for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
        if (m.index > last) runs.push(new TextRun({ text: text.slice(last, m.index), bold }));
        if (m[1] !== undefined) runs.push(new TextRun({ text: m[1], bold: true }));
        else runs.push(new TextRun({ text: m[2], font: 'Consolas' }));
        last = m.index + m[0].length;
      }
      if (last < text.length) runs.push(new TextRun({ text: text.slice(last), bold }));
      return runs;
    };

    const alignOf = (code: CellAlign) => (code === 'center'
      ? AlignmentType.CENTER
      : code === 'right' ? AlignmentType.RIGHT : AlignmentType.LEFT);

    const renderTable = (block: Extract<ManuscriptBlock, { kind: 'table' }>) => {
      const widths = columnWidths(block.header, block.rows);
      const rows = [block.header, ...block.rows].map((cells, ri) => new TableRow({
        tableHeader: ri === 0,
        children: cells.map((cell, ci) => new TableCell({
          width: { size: widths[ci], type: WidthType.DXA },
          shading: ri === 0 ? { fill: 'F2F2F2', type: ShadingType.CLEAR, color: 'auto' } : undefined,
          children: [new Paragraph({
            alignment: alignOf(block.align[ci] ?? 'left'),
            children: cellRuns(cell, ri === 0),
          })],
        })),
      }));
      return new Table({
        // 宽度写成 dxa（= 列宽之和，即 A4 正文宽）；不用百分比，避免 Word/WPS
        // 对 "100%" 这类写法扯皮。FIXED 布局让列宽说了算，不被自动布局改写。
        width: { size: widths.reduce((a, b) => a + b, 0), type: WidthType.DXA },
        layout: TableLayoutType.FIXED,
        columnWidths: widths,
        borders: {
          top: { style: BorderStyle.SINGLE, size: 4, color: '808080' },
          bottom: { style: BorderStyle.SINGLE, size: 4, color: '808080' },
          left: { style: BorderStyle.SINGLE, size: 4, color: '808080' },
          right: { style: BorderStyle.SINGLE, size: 4, color: '808080' },
          insideHorizontal: { style: BorderStyle.SINGLE, size: 4, color: '808080' },
          insideVertical: { style: BorderStyle.SINGLE, size: 4, color: '808080' },
        },
        rows,
      });
    };

    const children: import('docx').FileChild[] = [
      new Paragraph({ text: title, heading: HeadingLevel.TITLE, alignment: AlignmentType.CENTER }),
    ];

    // ── 目录（静态：只列标题，不写页码，Word/WPS 打开即正确）───────────────
    // 只有两处以上标题才值得单独一页；单章节的稿子直接进正文。
    const hasToc = toc.length > 1;
    if (hasToc) {
      children.push(new Paragraph({
        text: TOC_TITLE,
        heading: HeadingLevel.HEADING_1,
        alignment: AlignmentType.CENTER,
        pageBreakBefore: true,
      }));
      for (const entry of toc) {
        children.push(new Paragraph({
          indent: { left: (entry.level - 1) * 320 },
          spacing: { after: 60 },
          children: [new TextRun({ text: entry.text })],
        }));
      }
    }

    // ── 正文 ────────────────────────────────────────────────────────────────
    // 封面只放标题，正文一律另起一页（封面是第一页，不跟正文挤在一起）。
    let firstBody = true;
    for (const block of blocks) {
      const breakBefore = firstBody && block.kind !== 'table' && block.kind !== 'image';
      if (firstBody && (block.kind === 'table' || block.kind === 'image')) {
        children.push(new Paragraph({ pageBreakBefore: true, children: [] }));
      }
      firstBody = false;

      switch (block.kind) {
        case 'heading': {
          const level = block.level === 1 ? HeadingLevel.HEADING_1
            : block.level === 2 ? HeadingLevel.HEADING_2
              : block.level === 3 ? HeadingLevel.HEADING_3 : HeadingLevel.HEADING_4;
          children.push(new Paragraph({
            text: block.text,
            heading: level,
            pageBreakBefore: breakBefore || undefined,
          }));
          break;
        }
        case 'table':
          children.push(renderTable(block));
          break;
        case 'image': {
          const data = byRef.get(block.ref) ?? byRef.get(block.ref.replace(/^\.\//, ''));
          if (!data) break; // missing image: skip, never fail the export
          const dims = imageSize(data) ?? { w: 600, h: 300 };
          const size = imageDisplaySize(dims);
          children.push(new Paragraph({
            alignment: AlignmentType.CENTER,
            pageBreakBefore: breakBefore || undefined,
            children: [new ImageRun({
              type: 'png',
              data: new Uint8Array(data),
              // docx takes px @96dpi here (1px = 9525 EMU), not raster pixels.
              transformation: { width: size.width, height: size.height },
              altText: { name: block.alt || block.ref, title: block.alt || '图', description: block.alt || '' },
            })],
          }));
          break;
        }
        case 'bullet':
          children.push(new Paragraph({
            pageBreakBefore: breakBefore || undefined,
            children: [new TextRun({ text: `• ${block.text}` })],
          }));
          break;
        default:
          children.push(new Paragraph({
            pageBreakBefore: breakBefore || undefined,
            children: [new TextRun({ text: block.text })],
          }));
      }
    }

    // ── 页脚：第 X 页 / 共 Y 页（封面不显示）────────────────────────────────
    const pageFooter = new Footer({
      children: [new Paragraph({
        alignment: AlignmentType.CENTER,
        children: [
          new TextRun({ text: '第 ' }),
          new TextRun({ children: [PageNumber.CURRENT] }),
          new TextRun({ text: ' 页 / 共 ' }),
          new TextRun({ children: [PageNumber.TOTAL_PAGES] }),
          new TextRun({ text: ' 页' }),
        ],
      })],
    });
    const coverFooter = new Footer({ children: [new Paragraph({ children: [] })] });

    const doc = new Document({
      sections: [{
        properties: { titlePage: true },
        footers: { default: pageFooter, first: coverFooter },
        children,
      }],
    });
    const docx = await Packer.toBuffer(doc);
    return { ok: true, docx: Buffer.from(docx) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
