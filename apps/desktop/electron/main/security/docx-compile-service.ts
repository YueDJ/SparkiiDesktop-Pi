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
import { BODY_WIDTH_PX, BODY_WIDTH_TWIP } from '../../../shared/docx-metrics.js';
import { DEFAULT_BID_PROFILE, type DocxFormatProfile } from './docx-format-profile.js';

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
  | { kind: 'ordered'; text: string }
  | { kind: 'quote'; text: string }
  | { kind: 'image'; alt: string; ref: string }
  | { kind: 'table'; header: string[]; align: CellAlign[]; rows: string[][] };

export interface TocEntry {
  level: 1 | 2 | 3 | 4;
  text: string;
}

const TOC_TITLE = '目录';
/**
 * Table frame width in twips — the body width (A4 11906 − left 1797 − right 1440 = 8669),
 * not a number of its own. A bordered table that is wider lands on the right page
 * margin; the old 9000 was 331 twip (0.58cm) past it.
 */
const TABLE_WIDTH_DXA = BODY_WIDTH_TWIP;

/**
 * Figure display width, in logical px at 96dpi (docx's own image unit:
 * 1px = 9525 EMU). Same body width as the table frame: a figure wider than the
 * text box prints over the right margin.
 */
const FIGURE_WIDTH_PX = BODY_WIDTH_PX;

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
 * Raster pixels are NOT display pixels: a 640px figure and a 1803px figure both
 * print at the same body width, only sharper. So a figure wider than the body
 * width is scaled *down* to fill it exactly, and a figure narrower than the body
 * width keeps its own pixel size — upscaling would only make it blurrier.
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
      // Ordered list: 1. / 1) — rendered as a real Word numbered list, the
      // ordinal must not survive as literal text.
      const ordered = /^\d{1,2}[.)]\s+(.*)$/.exec(line);
      if (ordered) {
        blocks.push({ kind: 'ordered', text: ordered[1] });
        continue;
      }
      // Block quote: `> text` — left border + indent, the `>` is markup only.
      const quote = /^>\s?(.*)$/.exec(line);
      if (quote && quote[1].trim()) {
        blocks.push({ kind: 'quote', text: quote[1] });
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

/** Strip **bold** / *italic* / `code` / [text](url) markers — used for width measuring. */
function stripInline(text: string): string {
  return text
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1');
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
export function columnWidths(
  header: string[],
  rows: string[][],
  total: number = TABLE_WIDTH_DXA,
): number[] {
  const weights = header.map((cell, ci) => {
    const longest = Math.max(displayWidth(cell), ...rows.map((r) => displayWidth(r[ci] ?? '')));
    return Math.min(48, Math.max(4, longest));
  });
  const weightSum = weights.reduce((a, b) => a + b, 0) || 1;
  const widths = weights.map((w) => Math.max(720, Math.round((total * w) / weightSum)));
  // Correct rounding drift so the table still spans the body width.
  const drift = total - widths.reduce((a, b) => a + b, 0);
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
  /** 排版规格；默认值就是中文投标规格，招标文件有格式要求时传 `resolveProfile()` 的结果。 */
  profile: DocxFormatProfile = DEFAULT_BID_PROFILE,
): Promise<CompileResult> {
  try {
    const {
      Document, Packer, Paragraph, HeadingLevel, ImageRun, TextRun, AlignmentType,
      Table, TableRow, TableCell, WidthType, BorderStyle, Footer, Header, PageNumber, ShadingType,
      TableLayoutType, ExternalHyperlink, LevelFormat,
    } = await import('docx');
    const byRef = new Map(images.map((i) => [i.ref.replace(/\\/g, '/'), i.data]));
    const blocks = parseManuscript(sections);
    const toc = tocEntries(blocks);
    // 每个连续的有序列表单独编号：两个列表之间隔着正文时，第二个从 1 重新开始。
    const orderedListOf = new Map<number, number>();
    let listCount = 0;
    for (const [index, block] of blocks.entries()) {
      if (block.kind !== 'ordered') continue;
      const previous = blocks[index - 1];
      if (!previous || previous.kind !== 'ordered') listCount++;
      orderedListOf.set(index, listCount);
    }
    // 首行缩进：Word 认 firstLineChars（字符单位），WPS 只认 firstLine（twip）——两个都写：
    // 200 = 2 字符 × 12pt × 20 twip/pt = 480 twip。
    const firstLineTwip = Math.round((profile.firstLineChars / 100) * (profile.bodySizeHalfPt / 2) * 20);
    // WPS 12 不继承 docDefaults 里的段落属性（缩进/行距），只在段落自己身上认；
    // 所以样式表写一份（Word 用），正文段落再显式写一份（WPS 用），两边都按 200 + 360。
    const bodyIndent = { firstLineChars: profile.firstLineChars, firstLine: firstLineTwip };
    const bodySpacing = { line: profile.line, lineRule: profile.lineRule, after: 0 };

    type InlineChild = import('docx').TextRun | import('docx').ExternalHyperlink;

    /**
     * Inline Markdown → docx runs: **bold**, *italic*, `code`, [text](url).
     * One implementation for body paragraphs, list items, headings and table
     * cells — two regexes would drift and leave markers in the delivered file.
     */
    const inlineRuns = (text: string, opts: { bold?: boolean; size?: number } = {}): InlineChild[] => {
      const bold = opts.bold ?? false;
      const runs: InlineChild[] = [];
      const pattern = /\*\*([^*]+)\*\*|\*([^*]+)\*|`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)/g;
      const plain = (value: string) => new TextRun({ text: value, bold: bold || undefined, size: opts.size });
      let last = 0;
      for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
        if (m.index > last) runs.push(plain(text.slice(last, m.index)));
        if (m[1] !== undefined) {
          runs.push(new TextRun({ text: m[1], bold: true, size: opts.size }));
        } else if (m[2] !== undefined) {
          runs.push(new TextRun({ text: m[2], bold: bold || undefined, italics: true, size: opts.size }));
        } else if (m[3] !== undefined) {
          runs.push(new TextRun({ text: m[3], bold: bold || undefined, font: 'Consolas', size: opts.size }));
        } else {
          runs.push(new ExternalHyperlink({
            link: m[5],
            children: [new TextRun({ text: m[4], style: 'Hyperlink', size: opts.size })],
          }));
        }
        last = m.index + m[0].length;
      }
      if (last < text.length) runs.push(plain(text.slice(last)));
      return runs;
    };

    const alignOf = (code: CellAlign) => (code === 'center'
      ? AlignmentType.CENTER
      : code === 'right' ? AlignmentType.RIGHT : AlignmentType.LEFT);

    const renderTable = (block: Extract<ManuscriptBlock, { kind: 'table' }>) => {
      const widths = columnWidths(block.header, block.rows, TABLE_WIDTH_DXA);
      const rows = [block.header, ...block.rows].map((cells, ri) => new TableRow({
        tableHeader: ri === 0,
        children: cells.map((cell, ci) => new TableCell({
          width: { size: widths[ci], type: WidthType.DXA },
          shading: ri === 0 ? { fill: 'F2F2F2', type: ShadingType.CLEAR, color: 'auto' } : undefined,
          children: [new Paragraph({
            alignment: alignOf(block.align[ci] ?? 'left'),
            indent: { firstLineChars: 0, firstLine: 0 },
            children: inlineRuns(cell, { bold: ri === 0, size: profile.tableTextSizeHalfPt }),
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
          indent: { left: (entry.level - 1) * 320, firstLineChars: 0, firstLine: 0 },
          spacing: { after: 60 },
          children: [new TextRun({ text: entry.text })],
        }));
      }
    }

    // ── 正文 ────────────────────────────────────────────────────────────────
    // 封面只放标题，正文一律另起一页（封面是第一页，不跟正文挤在一起）。
    let firstBody = true;
    for (const [index, block] of blocks.entries()) {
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
            heading: level,
            pageBreakBefore: breakBefore || undefined,
            children: inlineRuns(block.text),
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
            indent: { firstLineChars: 0, firstLine: 0 },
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
            spacing: bodySpacing,
            // 列表不能继承正文的首行缩进：显式清零，整体左缩进 480 twip（约 0.85cm）。
            indent: { firstLine: 0, firstLineChars: 0, left: 480 },
            children: [new TextRun({ text: '• ' }), ...inlineRuns(block.text)],
          }));
          break;
        case 'ordered':
          // 真 Word 编号列表：序号由 numbering 生成，不能以文本形式留在段落里。
          children.push(new Paragraph({
            pageBreakBefore: breakBefore || undefined,
            spacing: bodySpacing,
            indent: { firstLine: 0, firstLineChars: 0, left: 480 },
            numbering: { reference: `bid-ordered-${(orderedListOf.get(index) ?? 1) - 1}`, level: 0 },
            children: inlineRuns(block.text),
          }));
          break;
        case 'quote':
          children.push(new Paragraph({
            pageBreakBefore: breakBefore || undefined,
            spacing: bodySpacing,
            indent: { left: 480, firstLineChars: 0, firstLine: 0 },
            border: { left: { style: BorderStyle.SINGLE, size: 12, color: 'A6A6A6', space: 8 } },
            children: inlineRuns(block.text),
          }));
          break;
        default:
          children.push(new Paragraph({
            pageBreakBefore: breakBefore || undefined,
            spacing: bodySpacing,
            indent: bodyIndent,
            children: inlineRuns(block.text),
          }));
      }
    }

    // ── 页眉：项目名（宋体 9pt 居中 + 下框线），封面（首页）不显示 ────────
    const headerText = (profile.headerText ?? '').trim() || title.trim();
    const pageHeader = new Header({
      children: [new Paragraph({
        alignment: AlignmentType.CENTER,
        indent: { firstLineChars: 0, firstLine: 0 },
        border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: '000000', space: 1 } },
        children: [new TextRun({ text: headerText, font: profile.font, size: profile.headerSizeHalfPt })],
      })],
    });
    const coverHeader = new Header({ children: [new Paragraph({ children: [] })] });

    // ── 页脚：第 X 页 / 共 Y 页（宋体 9pt，封面不显示）────────────────────
    const footerType = { font: profile.font, size: profile.footerSizeHalfPt };
    const pageFooter = new Footer({
      children: [new Paragraph({
        alignment: AlignmentType.CENTER,
        indent: { firstLineChars: 0, firstLine: 0 },
        children: [
          new TextRun({ text: '第 ', ...footerType }),
          new TextRun({ children: [PageNumber.CURRENT], ...footerType }),
          new TextRun({ text: ' 页 / 共 ', ...footerType }),
          new TextRun({ children: [PageNumber.TOTAL_PAGES], ...footerType }),
          new TextRun({ text: ' 页', ...footerType }),
        ],
      })],
    });
    const coverFooter = new Footer({ children: [new Paragraph({ children: [] })] });

    // ── 样式：中文投标默认规格（字体三元组 + 小四 + 1.5 倍行距 + 首行缩进 2 字）──
    const headingStyle = (size: number) => ({
      run: { font: profile.headingFont, size, bold: false, color: '000000' },
      paragraph: { spacing: { before: 240, after: 240 }, indent: { firstLineChars: 0, firstLine: 0 } },
    });

    const doc = new Document({
      styles: {
        default: {
          document: {
            run: { font: profile.font, size: profile.bodySizeHalfPt },
            paragraph: {
              spacing: { line: profile.line, lineRule: profile.lineRule, after: 0 },
              indent: { firstLineChars: profile.firstLineChars },
            },
          },
          title: {
            run: { font: profile.font, size: profile.titleSizeHalfPt, bold: false, color: '000000' },
            paragraph: {
              alignment: AlignmentType.CENTER,
              spacing: { before: 240, after: 240 },
              indent: { firstLineChars: 0, firstLine: 0 },
            },
          },
          heading1: headingStyle(profile.headingSizesHalfPt.h1),
          heading2: headingStyle(profile.headingSizesHalfPt.h2),
          heading3: headingStyle(profile.headingSizesHalfPt.h3),
          heading4: headingStyle(profile.headingSizesHalfPt.h3),
        },
      },
      numbering: {
        config: Array.from({ length: Math.max(1, listCount) }, (_, index) => ({
          reference: `bid-ordered-${index}`,
          levels: [{
            level: 0,
            format: LevelFormat.DECIMAL,
            text: '%1.',
            alignment: AlignmentType.START,
            style: { paragraph: { indent: { left: 480, hanging: 240 } } },
          }],
        })),
      },
      sections: [{
        properties: {
          titlePage: true,
          page: {
            size: {
              width: profile.page.width,
              height: profile.page.height,
              orientation: profile.page.orientation,
            },
            margin: { ...profile.margins },
          },
        },
        headers: { default: pageHeader, first: coverHeader },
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
