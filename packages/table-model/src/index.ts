/**
 * 正文表格的**唯一**解析器与中间表示（Table IR）。
 *
 * 病灶（0.2.2 用户反馈「招标文件里的表格未正确导出」）：
 *  - 旧 `parseTableBlock()` 要求 ≥2 列、分隔行/表体逐格严格相等，任何不齐整
 *    都让整张表返回 null，随后落成普通段落，把裸 Markdown 管道印进 Word；
 *  - 预览（Wysiwyg/ReactMarkdown）、导出（parseManuscript）、体检
 *    （manuscript-health）各自维护一套表格判断，口径分裂；
 *  - `<br>` 单元格换行、引用块表（`> |...|`）、块锚点/空行切表、单列、单行
 *    压缩、加粗/标题式表题、合并标记 `<`/`^` 都只有部分消费者认识。
 *
 * 所以这里收口成一份纯函数：
 *  - `parseTableBlock()`：从某一行开始解析一张表，宽容修补并记 diagnostics；
 *  - `scanMarkdownTables()`：扫描整篇文档，识别表格（含表题、锚点/空行穿插）
 *    与无法成表的裸管道块（降级成去语法可读文本）；
 *  - `mergeCells()`：`<`/`^` 合并标记 → 显式网格（IR 的 merges 同源）；
 *  - `mergeSplitTableBlocks()`：预览层把被块锚点切开的表格片段重新拼起来渲染。
 *
 * 纯函数、无 I/O、不依赖 React/DOM/docx。所有消费者只吃这一份。
 */

export type CellAlign = 'left' | 'center' | 'right';

export type TableDiagnosticCode =
  | 'RAGGED_ROW'
  | 'CAPTION_MISSING'
  | 'UNESCAPED_PIPE'
  | 'HTML_BR'
  | 'SINGLE_COLUMN'
  | 'ANCHOR_SPLIT'
  | 'BLANK_LINE_SPLIT'
  | 'QUOTED_TABLE'
  | 'LIST_TABLE'
  | 'SINGLE_LINE'
  | 'SEPARATOR_REPAIRED'
  | 'DEGRADED';

export interface TableDiagnostic {
  code: TableDiagnosticCode;
  message: string;
  /** 1-based line number relative to the parsed markdown, when known. */
  line?: number;
}

export interface TableMerge {
  /** 0-based row index (0 = header). */
  row: number;
  /** 0-based logical column index. */
  col: number;
  rowSpan: number;
  colSpan: number;
}

export interface TableBlock {
  header: string[];
  align: CellAlign[];
  rows: string[][];
  /** Merges derived from `<` / `^` markers via the same layout as docx. */
  merges: TableMerge[];
  diagnostics: TableDiagnostic[];
  /** Normalized caption text (without leading `表：`), when one was found. */
  caption?: string;
  /** 1-based line number of the table header in the source markdown. */
  sourceLine?: number;
  /** Number of source lines covered by the table (including gaps merged in). */
  sourceLines?: number;
  /** index of the first line after the table (0-based into the input lines). */
  next: number;
}

export type TableModel = TableBlock;

export interface MergeCell {
  text: string;
  /** 横向合并占几列（≥1）。 */
  colSpan: number;
  /** 纵向合并：首格 restart、续行 continue、不合并 none。 */
  vMerge: 'none' | 'restart' | 'continue';
  /** 纵向合并占几行（≥1；restart 格标实际跨度，continue 格保持 1）。 */
  rowSpan: number;
}

export interface MergedTable {
  /** 逻辑列数（= 各列 colSpan 之和的最大值）。 */
  columns: number;
  /** 行序：第一行是表头。 */
  rows: MergeCell[][];
}

export interface ScannedTable {
  table: TableBlock;
  /** 0-based header line index. */
  startLine: number;
  /** 0-based exclusive end line index. */
  endLine: number;
  caption?: string;
  captionLine?: number;
  diagnostics: TableDiagnostic[];
}

export interface DegradedPipeBlock {
  /** 0-based inclusive start line. */
  startLine: number;
  /** 0-based exclusive end line. */
  endLine: number;
  lines: string[];
  /** Readable text with pipe syntax stripped (separator rows omitted). */
  text: string;
  hasSeparator: boolean;
  quoted: boolean;
  diagnostics: TableDiagnostic[];
}

export interface MarkdownTableScan {
  lines: string[];
  /** Lines inside fence / indent code blocks (true indented-code context). */
  codeLines: boolean[];
  tables: ScannedTable[];
  degraded: DegradedPipeBlock[];
}

const DELIMITER_CELL = /^:?-+:?$/;
const FENCE_LINE = /^\s{0,3}(```+|~~~+)/;
const HEADING_LINE = /^#{1,6}[ \t]+\S/;

function normalizeNewlines(text: string): string {
  return String(text ?? '').replace(/\r\n?/g, '\n');
}

/** Structural line (block anchor / HTML comment) without re-declaring parse.ts' anchor regex. */
function isStructuralText(raw: string): boolean {
  const text = String(raw ?? '').trim();
  if (!text) return false;
  return text.startsWith('<!--') && text.endsWith('-->');
}

function isFenceLine(line: string): boolean {
  return FENCE_LINE.test(String(line ?? ''));
}

export interface ContainerLine {
  /** Content after stripping blockquote / list-container prefixes. */
  content: string;
  quoted: boolean;
  listIndented: boolean;
  /** Visual indentation after stripping blockquote markers (tab = 4). */
  indent: number;
}

/** Count leading spaces (tab = 4) so 4-space indented code blocks are not tables. */
export function leadingIndent(line: string): number {
  const match = /^[ \t]*/.exec(String(line ?? ''))?.[0] ?? '';
  let width = 0;
  for (const ch of match) width += ch === '\t' ? 4 : 1;
  return width;
}

/** A standalone 4-space indented code line (no list context). */
export function isIndentedCodeLine(line: string): boolean {
  const text = String(line ?? '');
  if (!text.trim()) return false;
  return leadingIndent(text) >= 4;
}

/**
 * Content indentation of a list item marker (`- ` → 2, `1. ` → 3, `10. ` → 4).
 * Used to distinguish a list-contained 4-space GFM table from a standalone
 * 4-space indented code block.
 */
function listItemContentIndent(line: string): number | null {
  const raw = String(line ?? '');
  const match = /^([ \t]*)((?:[-*+])|(?:\d{1,3}[.)]))([ \t]+)/.exec(raw);
  if (!match) return null;
  return leadingIndent(match[1]) + match[2].length + leadingIndent(match[3]);
}

/**
 * Context-aware indented-code check: inside a list item, content indented to
 * the list content indent (including 4 spaces for `- item` / `1. item`) is a
 * normal list continuation (GFM allows a nested table there); only 4 columns
 * *beyond* the list content indent (or 4 spaces with no list context) is code.
 */
function isIndentedCodeForTable(line: string, listContentIndent: number | null): boolean {
  const raw = String(line ?? '');
  if (!raw.trim()) return false;
  const container = normalizeTableContainer(raw);
  const indent = container.indent;
  if (listContentIndent === null) return indent >= 4;
  if (indent < listContentIndent) return indent >= 4;
  return indent >= listContentIndent + 4;
}

export interface LineContexts {
  /** Line is inside a fenced code block or a true 4-space indented code block. */
  code: boolean[];
  /** Line belongs to a fenced code block (including fence delimiters). */
  fence: boolean[];
  /** Active list content indent for the line (null when outside a list). */
  listContentIndent: Array<number | null>;
}

const lineContextCache = new WeakMap<string[], LineContexts>();

/**
 * Single source of truth for fence / indented-code / list context. Both
 * `scanMarkdownTables` and `parseTableBlock` consume this so they can never
 * disagree about whether a 4-space line is code or a list-contained table.
 */
export function computeLineContexts(lines: string[]): LineContexts {
  const cached = lineContextCache.get(lines);
  if (cached) return cached;
  const count = lines.length;
  const code: boolean[] = Array.from({ length: count }, () => false);
  const fenceLines: boolean[] = Array.from({ length: count }, () => false);
  const listContentIndent: Array<number | null> = Array.from({ length: count }, () => null);
  let fence: string | null = null;
  let activeListIndent: number | null = null;
  for (let i = 0; i < count; i += 1) {
    const line = lines[i];
    const fenceMatch = /^\s{0,3}(```+|~~~+)/.exec(line);
    if (fence) {
      code[i] = true;
      fenceLines[i] = true;
      if (line.trimStart().startsWith(fence)) {
        fence = null;
        activeListIndent = null;
      }
      listContentIndent[i] = activeListIndent;
      continue;
    }
    if (fenceMatch) {
      code[i] = true;
      fenceLines[i] = true;
      fence = fenceMatch[1][0].repeat(3);
      // Leaving list context when entering a fence prevents it leaking past
      // the fence into following standalone 4-space code blocks.
      activeListIndent = null;
      listContentIndent[i] = activeListIndent;
      continue;
    }
    if (isIndentedCodeForTable(line, activeListIndent)) {
      code[i] = true;
      listContentIndent[i] = activeListIndent;
      continue;
    }
    const container = normalizeTableContainer(line);
    const currentListIndent = listItemContentIndent(line);
    if (currentListIndent !== null) {
      activeListIndent = currentListIndent;
    } else if (String(line ?? '').trim() && activeListIndent !== null && container.indent < activeListIndent) {
      activeListIndent = null;
    }
    listContentIndent[i] = activeListIndent;
  }
  const result: LineContexts = { code, fence: fenceLines, listContentIndent };
  lineContextCache.set(lines, result);
  return result;
}

/**
 * Normalize a markdown line's container prefix:
 *  - blockquote `> > |...|` → `|...|` (quoted flag)
 *  - list marker `- |...|` → `|...|` (list flag)
 *  - 2-3 space continuation only when the caller confirms a list context
 *  - >=4 spaces are indented code (caller rejects/skips)
 */
export function normalizeTableContainer(
  line: string,
  opts: { listContext?: boolean } = {},
): ContainerLine {
  let text = String(line ?? '');
  let quoted = false;
  while (/^\s{0,3}>\s?/.test(text)) {
    text = text.replace(/^\s{0,3}>\s?/, '');
    quoted = true;
  }
  const indent = leadingIndent(text);
  let listIndented = false;
  const listMarker = /^\s{0,3}(?:[-*+]|\d{1,3}[.)])[ \t]+(.*)$/.exec(text);
  if (listMarker && listMarker[1].trimStart().startsWith('|')) {
    text = listMarker[1];
    listIndented = true;
  } else if (opts.listContext && indent > 0) {
    listIndented = true;
  }
  return { content: text, quoted, listIndented, indent };
}

/**
 * Split one Markdown table row into cells. `\|` is a literal pipe; the outer
 * pipes are optional. Returns null when the line is not a table row at all.
 */
export function splitTableRow(line: string): string[] | null {
  const text = String(line ?? '').trim();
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

function isDelimiterRowCells(cells: string[]): boolean {
  return cells.length > 0 && cells.every((cell) => DELIMITER_CELL.test(cell.trim()));
}

function isDelimiterLine(line: string): boolean {
  const content = normalizeTableContainer(line).content;
  const cells = splitTableRow(content);
  return Boolean(cells && isDelimiterRowCells(cells));
}

function alignFromDelimiterCell(cell: string): CellAlign | null {
  const text = cell.trim();
  if (!DELIMITER_CELL.test(text)) return null;
  const left = text.startsWith(':');
  const right = text.endsWith(':');
  // 没写冒号的列不能当场定成 left：数字列要靠内容推断（《视觉规范》C4）。
  if (!left && !right) return null;
  return left && right ? 'center' : right ? 'right' : 'left';
}

/**
 * 数字形态：`419` / `5.76` / `±0.5` / `≤20%` / `1,200` / `2026-04-01` 都算。
 * 至少含一个数字才算（`-`、`（）` 这种纯符号不算数字列）。
 */
const NUMERIC_CELL = /^[\d.,%±<>≤≥~／/（）()-]+$/;

/**
 * C4 对齐兜底：一列里 ≥80% 的非空单元格是数字形态 → 右对齐，否则左对齐。
 * markdown 显式写了 `:---:` / `---:` 的列以显式为准（现状行为不变）。
 */
export function inferAlign(
  header: string[],
  rows: string[][],
  explicit: Array<CellAlign | null>,
): CellAlign[] {
  const columns = Math.max(header.length, ...rows.map((row) => row.length));
  return Array.from({ length: columns }, (_, col) => {
    const given = explicit[col];
    if (given) return given;
    // 合并标记 `<` / `^` 不是数据（它们是网格结构），不参与 80% 分母。
    const values = rows
      .map((row) => (row[col] ?? '').trim())
      .filter((value) => value !== '' && value !== '^' && value !== '<');
    if (values.length === 0) return 'left';
    const numeric = values.filter((value) => /\d/.test(value) && NUMERIC_CELL.test(value)).length;
    return numeric / values.length >= 0.8 ? 'right' : 'left';
  });
}

interface MergeSpec {
  cell: MergeCell;
  continuation: boolean;
}

interface RowRange {
  cell: MergeCell;
  start: number;
  end: number;
}

function parseMergeSpecs(cells: string[]): MergeSpec[] {
  const specs: MergeSpec[] = [];
  for (const raw of cells) {
    const text = String(raw ?? '').trim();
    if (text === '<' && specs.length > 0) {
      specs[specs.length - 1].cell.colSpan += 1;
      continue;
    }
    const continuation = text === '^';
    specs.push({
      cell: {
        text: continuation ? '' : text,
        colSpan: 1,
        vMerge: continuation ? 'continue' : 'none',
        rowSpan: 1,
      },
      continuation,
    });
  }
  return specs;
}

function rowRanges(row: MergeCell[]): RowRange[] {
  const ranges: RowRange[] = [];
  let col = 0;
  for (const cell of row) {
    const start = col;
    col += cell.colSpan;
    ranges.push({ cell, start, end: col });
  }
  return ranges;
}

function findAboveRange(ranges: RowRange[], col: number): RowRange | undefined {
  return ranges.find((range) => col >= range.start && col < range.end);
}

function appendCellText(cell: MergeCell | undefined, value: string): void {
  const text = String(value ?? '').trim();
  if (!cell || !text) return;
  cell.text = cell.text ? `${cell.text} / ${text}` : text;
}

function findTopCell(rows: MergeCell[][], fromRow: number, col: number): MergeCell | undefined {
  for (let ri = fromRow; ri >= 0; ri -= 1) {
    const range = findAboveRange(rowRanges(rows[ri] ?? []), col);
    if (!range) return undefined;
    if (range.cell.vMerge === 'continue') continue;
    return range.cell;
  }
  return undefined;
}

function emptyMergeCell(): MergeCell {
  return { text: '', colSpan: 1, vMerge: 'none', rowSpan: 1 };
}

/**
 * Raw-column aligned row builder (raw row supplies at least as many columns as
 * the header grid). Columns are walked left to right against the previous
 * row's ranges:
 *  - a range that contains continuation tokens becomes one full-width
 *    continuation at the range start; content tokens inside it are folded into
 *    the restart cell with a diagnostic;
 *  - content cells are clipped at the start of the next continuation range so
 *    they never cross a vertical merge boundary; remaining raw columns beyond
 *    the header grid are folded into the last content cell with a diagnostic.
 */
function buildRawAlignedRow(
  specs: MergeSpec[],
  prevRow: MergeCell[],
  columns: number,
  resultRows: MergeCell[][],
  diagnostics?: TableDiagnostic[],
): MergeCell[] {
  const ranges = rowRanges(prevRow);
  const tokens: MergeSpec[] = [];
  for (const spec of specs) {
    for (let k = 0; k < spec.cell.colSpan; k += 1) tokens.push(spec);
  }
  const rangeHasContinuation = ranges.map((range) => {
    for (let col = range.start; col < Math.min(range.end, tokens.length); col += 1) {
      if (tokens[col] && tokens[col].cell.vMerge === 'continue') return true;
    }
    return false;
  });
  const outRow: MergeCell[] = [];
  const processed = new Set<MergeSpec>();
  let col = 0;
  while (col < columns) {
    const rangeIndex = ranges.findIndex((range) => col >= range.start && col < range.end);
    const range = rangeIndex >= 0 ? ranges[rangeIndex] : undefined;
    if (range && rangeHasContinuation[rangeIndex] && col === range.start) {
      const end = Math.min(range.end, columns);
      const slice = tokens.slice(range.start, end);
      const contentSpecs = [...new Set(slice.filter((spec) => spec && spec.cell.vMerge !== 'continue'))];
      const unprocessedContent = contentSpecs.filter((spec) => !processed.has(spec));
      const folded = unprocessedContent.map((spec) => spec.cell.text.trim()).filter(Boolean);
      for (const spec of slice) if (spec) processed.add(spec);
      if (range.cell.vMerge === 'none') range.cell.vMerge = 'restart';
      if (unprocessedContent.length > 0) {
        const top = findTopCell(resultRows, resultRows.length - 1, range.start) ?? range.cell;
        for (const text of folded) appendCellText(top, text);
        if (diagnostics) {
          pushDiagnostic(
            diagnostics,
            'RAGGED_ROW',
            `合并续行区域内混有内容单元格，已折叠进上方合并格并重建续格（${folded.join(' / ')}）`,
          );
        }
      }
      outRow.push({ text: '', colSpan: end - range.start, vMerge: 'continue', rowSpan: 1 });
      col = end;
      continue;
    }
    const token = tokens[col];
    if (!token) {
      outRow.push(emptyMergeCell());
      col += 1;
      continue;
    }
    if (token.cell.vMerge === 'continue') {
      // Continuation token outside any continuation-capable above range.
      token.cell.vMerge = 'none';
      token.cell.text = '';
      processed.add(token);
      if (diagnostics) {
        pushDiagnostic(diagnostics, 'RAGGED_ROW', '合并续行上方没有可合并的单元格，已转为普通空单元格');
      }
      outRow.push({ text: '', colSpan: 1, vMerge: 'none', rowSpan: 1 });
      col += 1;
      continue;
    }
    if (processed.has(token)) {
      col += 1;
      continue;
    }
    let span = Math.max(1, token.cell.colSpan);
    let nextContinuationStart = columns;
    for (let ri = 0; ri < ranges.length; ri += 1) {
      if (!rangeHasContinuation[ri]) continue;
      if (ranges[ri].start > col && ranges[ri].start < col + span) {
        nextContinuationStart = Math.min(nextContinuationStart, ranges[ri].start);
      }
    }
    const clipped = nextContinuationStart - col;
    if (clipped > 0 && clipped < span) {
      span = clipped;
      if (diagnostics) {
        pushDiagnostic(
          diagnostics,
          'RAGGED_ROW',
          `横向合并单元格跨过上方合并区边界，已按列拆分并重建合并格（${token.cell.text.trim()}）`,
        );
      }
    }
    span = Math.max(1, Math.min(span, columns - col));
    token.cell.colSpan = span;
    processed.add(token);
    outRow.push(token.cell);
    col += span;
  }
  const leftovers = specs.filter((spec) => !processed.has(spec));
  if (leftovers.length) {
    const texts: string[] = [];
    for (const spec of leftovers) {
      if (spec.cell.vMerge !== 'continue' && spec.cell.text.trim()) texts.push(spec.cell.text.trim());
    }
    if (texts.length) {
      const target = [...outRow].reverse().find((cell) => cell.vMerge !== 'continue')
        ?? outRow[outRow.length - 1];
      for (const text of texts) appendCellText(target, text);
      if (diagnostics) {
        pushDiagnostic(
          diagnostics,
          'RAGGED_ROW',
          `表体行展开后超出表格列数，已合并多余列（${texts.join(' / ')}）`,
        );
      }
    }
  }
  return outRow;
}

/**
 * Sequential expansion builder (raw row has fewer cells than the header grid).
 * A continuation expands to the full width of the above range; if earlier
 * content cells crossed that range's start, the crossing cell is split at the
 * boundary (left part kept, right part discarded/folded) so the continuation
 * always starts exactly at the above range start.
 */
function buildSequentialRow(
  specs: MergeSpec[],
  prevRow: MergeCell[],
  columns: number,
  resultRows: MergeCell[][],
  diagnostics?: TableDiagnostic[],
): MergeCell[] {
  const prevRanges = rowRanges(prevRow);
  const outRow: MergeCell[] = [];
  let col = 0;
  for (const spec of specs) {
    const cell = spec.cell;
    if (cell.vMerge !== 'continue') {
      if (col < columns) {
        outRow.push(cell);
        col += Math.max(1, cell.colSpan);
      } else {
        const target = [...outRow].reverse().find((item) => item.vMerge !== 'continue')
          ?? outRow[outRow.length - 1];
        if (target) appendCellText(target, cell.text);
        if (diagnostics && cell.text.trim()) {
          pushDiagnostic(
            diagnostics,
            'RAGGED_ROW',
            `表体行展开后超出表格列数，已合并多余列（${cell.text.trim()}）`,
          );
        }
      }
      continue;
    }
    const above = findAboveRange(prevRanges, col);
    if (!above) {
      cell.vMerge = 'none';
      cell.text = '';
      if (diagnostics) {
        pushDiagnostic(diagnostics, 'RAGGED_ROW', '合并续行上方没有可合并的单元格，已转为普通空单元格');
      }
      outRow.push(cell);
      col += cell.colSpan;
      continue;
    }
    if (col !== above.start) {
      const cut = above.start;
      const folded: string[] = [];
      const kept: MergeCell[] = [];
      let cursor = 0;
      for (const existing of outRow) {
        const start = cursor;
        const end = cursor + existing.colSpan;
        cursor = end;
        if (end <= cut) {
          kept.push(existing);
          continue;
        }
        if (start >= cut) {
          if (existing.vMerge !== 'continue' && existing.text.trim()) folded.push(existing.text.trim());
          continue;
        }
        // Cell crosses the merge boundary: keep its left part, drop the part
        // inside the merge range (the text stays in the kept left part).
        const left = cut - start;
        if (left > 0) {
          existing.colSpan = left;
          kept.push(existing);
        }
      }
      outRow.length = 0;
      outRow.push(...kept);
      col = cut;
      if (folded.length) {
        const top = findTopCell(resultRows, resultRows.length - 1, above.start) ?? above.cell;
        for (const text of [...folded].reverse()) appendCellText(top, text);
      }
      if (diagnostics) {
        pushDiagnostic(
          diagnostics,
          'RAGGED_ROW',
          folded.length
            ? `合并续行与上方跨列错位，已按合并区起点重建并折叠多余单元格（${folded.join(' / ')}）`
            : '合并续行与上方跨列错位，已按合并区起点重建并拆分跨界单元格',
        );
      }
    }
    const width = above.end - col;
    if (width <= 0) {
      cell.vMerge = 'none';
      cell.text = '';
      outRow.push(cell);
      col += cell.colSpan;
      continue;
    }
    if (above.cell.vMerge === 'none') above.cell.vMerge = 'restart';
    if (cell.colSpan < width && diagnostics) {
      pushDiagnostic(
        diagnostics,
        'RAGGED_ROW',
        `合并续行仅覆盖 ${cell.colSpan} 列，已按上方跨列补齐到 ${width} 列`,
      );
    }
    outRow.push({ text: '', colSpan: width, vMerge: 'continue', rowSpan: 1 });
    col += width;
  }
  return outRow;
}

function normalizeMergedRow(
  row: MergeCell[],
  columns: number,
  diagnostics?: TableDiagnostic[],
): MergeCell[] {
  const kept: MergeCell[] = [];
  const overflowTexts: string[] = [];
  let col = 0;
  let overflowed = false;
  for (const cell of row) {
    if (col >= columns) {
      overflowed = true;
      if (cell.vMerge !== 'continue' && cell.text.trim()) overflowTexts.push(cell.text.trim());
      continue;
    }
    const allowed = Math.min(cell.colSpan, columns - col);
    if (allowed !== cell.colSpan) {
      overflowed = true;
      cell.colSpan = allowed;
    }
    kept.push(cell);
    col += cell.colSpan;
  }
  if (overflowTexts.length) {
    const target = [...kept].reverse().find((cell) => cell.vMerge !== 'continue')
      ?? kept[kept.length - 1];
    for (const text of overflowTexts) appendCellText(target, text);
    overflowed = true;
  }
  if (overflowed && diagnostics) {
    pushDiagnostic(
      diagnostics,
      'RAGGED_ROW',
      overflowTexts.length
        ? `表体行展开后超出表格列数，已合并多余列（${overflowTexts.join(' / ')}）`
        : '表体行展开后超出表格列数，已截断超出合并区的列宽',
    );
  }
  let filled = kept.reduce((sum, cell) => sum + cell.colSpan, 0);
  while (filled < columns) {
    kept.push(emptyMergeCell());
    filled += 1;
  }
  return kept;
}

/**
 * Final invariant pass: every row sums to `columns`; every continue cell starts
 * at the same logical column and has the same colSpan as the cell directly
 * above, and that above cell is restart/continue (never a plain cell). Any
 * invalid marker is deterministically downgraded to an ordinary empty cell
 * with a diagnostic instead of emitting dangling vMerge/continue XML.
 */
function enforceMergeInvariant(
  rows: MergeCell[][],
  columns: number,
  diagnostics?: TableDiagnostic[],
): MergeCell[][] {
  const normalized = rows.map((row) => normalizeMergedRow(row, columns, diagnostics));
  for (const cell of normalized[0] ?? []) {
    if (cell.vMerge === 'continue') {
      cell.vMerge = 'none';
      cell.text = '';
      if (diagnostics) {
        pushDiagnostic(diagnostics, 'RAGGED_ROW', '表头中的合并续行标记无上方单元格，已转为普通空单元格');
      }
    }
  }
  for (let ri = 1; ri < normalized.length; ri += 1) {
    const prevRanges = rowRanges(normalized[ri - 1]);
    let cursor = 0;
    for (const cell of normalized[ri]) {
      const start = cursor;
      cursor += cell.colSpan;
      if (cell.vMerge !== 'continue') continue;
      const above = findAboveRange(prevRanges, start);
      if (!above || above.start !== start || above.end - above.start !== cell.colSpan) {
        cell.vMerge = 'none';
        cell.text = '';
        if (diagnostics) {
          pushDiagnostic(diagnostics, 'RAGGED_ROW', '合并续行与上方单元格不对齐，已降级为普通空单元格');
        }
        continue;
      }
      if (above.cell.vMerge === 'none') {
        above.cell.vMerge = 'restart';
        if (diagnostics) {
          pushDiagnostic(diagnostics, 'RAGGED_ROW', '合并续行上方单元格未标记 restart，已按合并区补齐 restart');
        }
      }
    }
  }
  // Compute vertical spans and downgrade restarts that have no continuation.
  for (let ri = 0; ri < normalized.length; ri += 1) {
    let startCol = 0;
    for (const cell of normalized[ri]) {
      const cellStart = startCol;
      startCol += cell.colSpan;
      if (cell.vMerge !== 'restart') continue;
      let span = 1;
      for (let rj = ri + 1; rj < normalized.length; rj += 1) {
        let c = 0;
        let target: MergeCell | undefined;
        for (const candidate of normalized[rj]) {
          if (cellStart >= c && cellStart < c + candidate.colSpan) {
            target = candidate;
            break;
          }
          c += candidate.colSpan;
        }
        if (target && target.vMerge === 'continue' && target.colSpan === cell.colSpan) span += 1;
        else break;
      }
      cell.rowSpan = span;
      if (span <= 1) {
        cell.vMerge = 'none';
        if (diagnostics) {
          pushDiagnostic(diagnostics, 'RAGGED_ROW', '合并 restart 缺少下方续格，已恢复为普通单元格');
        }
      }
    }
  }
  return normalized;
}

/**
 * Markdown 合并语法 → 显式网格：
 *  - 单元格内容为 `<`：与**左**侧单元格横向合并（colSpan 累加）；
 *  - 单元格内容为 `^`：与**上**方单元格纵向合并（vMerge continue），
 *    上一行对应格自动变成 restart；
 *  - 其余照常。
 * Invariants: every row sums to `columns`; every continue starts at and spans
 * exactly its above restart/continue range; no dangling continue survives.
 */
export function mergeCells(
  header: string[],
  rows: string[][],
  diagnostics?: TableDiagnostic[],
): MergedTable {
  const headerSpecs = parseMergeSpecs(header);
  const columns = Math.max(1, headerSpecs.reduce((sum, spec) => sum + spec.cell.colSpan, 0));
  const headerRow: MergeCell[] = [];
  let headerCol = 0;
  for (const spec of headerSpecs) {
    if (spec.cell.vMerge === 'continue') {
      spec.cell.vMerge = 'none';
      spec.cell.text = '';
      if (diagnostics) {
        pushDiagnostic(diagnostics, 'RAGGED_ROW', '表头中的合并续行标记无上方单元格，已转为普通空单元格');
      }
    }
    headerRow.push(spec.cell);
    headerCol += spec.cell.colSpan;
  }
  while (headerCol < columns) {
    headerRow.push(emptyMergeCell());
    headerCol += 1;
  }
  const builtRows: MergeCell[][] = [headerRow];
  for (const cells of rows) {
    const specs = parseMergeSpecs(cells);
    const rawCount = specs.reduce((sum, spec) => sum + spec.cell.colSpan, 0);
    const prevRow = builtRows[builtRows.length - 1];
    const built = rawCount >= columns
      ? buildRawAlignedRow(specs, prevRow, columns, builtRows, diagnostics)
      : buildSequentialRow(specs, prevRow, columns, builtRows, diagnostics);
    builtRows.push(built);
  }
  const resultRows = enforceMergeInvariant(builtRows, columns, diagnostics);
  return { columns, rows: resultRows };
}

/** Flatten the merged grid into IR merge records (row 0 = header). */
export function mergesFromMerged(merged: MergedTable): TableMerge[] {
  const merges: TableMerge[] = [];
  for (let ri = 0; ri < merged.rows.length; ri++) {
    let col = 0;
    for (const cell of merged.rows[ri]) {
      if (cell.vMerge === 'continue') {
        col += cell.colSpan;
        continue;
      }
      const rowSpan = cell.vMerge === 'restart' ? Math.max(1, cell.rowSpan) : 1;
      if (cell.colSpan > 1 || rowSpan > 1) {
        merges.push({ row: ri, col, rowSpan, colSpan: cell.colSpan });
      }
      col += cell.colSpan;
    }
  }
  return merges;
}

function pushDiagnostic(
  list: TableDiagnostic[],
  code: TableDiagnosticCode,
  message: string,
  line?: number,
): void {
  if (list.some((item) => item.code === code && item.message === message && item.line === line)) return;
  list.push({ code, message, ...(line !== undefined ? { line } : {}) });
}

function normalizeCellText(
  raw: string,
  diagnostics?: TableDiagnostic[],
  line?: number,
): string {
  let text = String(raw ?? '').trim();
  if (/<br\s*\/?>/i.test(text)) {
    text = text.replace(/<br\s*\/?>/gi, '\n').replace(/\n{2,}/g, '\n');
    if (diagnostics) pushDiagnostic(diagnostics, 'HTML_BR', '单元格内 <br> 已转为真实换行', line);
  }
  return text;
}

function repairRowWidth(
  cells: string[],
  columns: number,
  diagnostics: TableDiagnostic[],
  line: number,
  label: string,
): string[] {
  if (cells.length === columns) return cells;
  pushDiagnostic(
    diagnostics,
    'RAGGED_ROW',
    `${label}有 ${cells.length} 格、表头有 ${columns} 列，已按表头补齐/合并多余格`,
    line,
  );
  if (cells.length < columns) {
    // A short row containing merge markers (^ / <) will be normalized by the
    // merged-grid layout (a `^` can cover multiple missing logical columns);
    // padding it early would add phantom cells after the merge expansion.
    if (cells.some((cell) => cell.trim() === '^' || cell.trim() === '<')) return cells;
    return [...cells, ...Array.from({ length: columns - cells.length }, () => '')];
  }
  if (label === '分隔行') {
    // Separator cells carry no content: truncate extras instead of joining them.
    return cells.slice(0, columns);
  }
  if (columns <= 1) {
    pushDiagnostic(diagnostics, 'UNESCAPED_PIPE', '表体行多出的单元格（可能有未转义 |）已合并到最后一列', line);
    return [cells.join(' / ')];
  }
  // 多出来的格（常见于单元格里写了未转义 `|`）：并入最后一列，文字不丢，
  // 也不把裸 `|` 重新带回正文。
  const kept = cells.slice(0, Math.max(1, columns - 1));
  const extra = cells.slice(Math.max(1, columns - 1));
  pushDiagnostic(diagnostics, 'UNESCAPED_PIPE', '表体行多出的单元格（可能有未转义 |）已并入最后一列', line);
  return [...kept, extra.join(' / ')];
}

interface CompressedTable {
  header: string[];
  delimiter: string[];
  body: string[];
}

function parseCompressedTable(cells: string[]): CompressedTable | null {
  const first = cells.findIndex((cell) => DELIMITER_CELL.test(cell.trim()));
  if (first <= 0) return null;
  let end = first;
  while (end < cells.length && DELIMITER_CELL.test(cells[end].trim())) end += 1;
  if (end === first) return null;
  const header = cells.slice(0, first);
  const delimiter = cells.slice(first, end).map((cell) => cell.trim());
  const body = cells.slice(end);
  if (!header.length || !delimiter.length) return null;
  // A compressed separator must carry a real GFM `---` cell; a legal header
  // cell containing plain text `-` / `--` must not be mistaken for a separator.
  if (!delimiter.some((cell) => /^:?-{3,}:?$/.test(cell))) return null;
  return { header, delimiter, body };
}

function nextSignificantIndex(lines: string[], from: number): number | null {
  for (let i = from; i < lines.length; i += 1) {
    const trimmed = String(lines[i] ?? '').trim();
    if (!trimmed || isStructuralText(trimmed)) continue;
    return i;
  }
  return null;
}

function isDelimiterLineAt(
  lines: string[],
  index: number,
  listContext = false,
  listContentIndent: number | null = null,
): boolean {
  const raw = lines[index];
  if (raw === undefined || isIndentedCodeForTable(raw, listContentIndent)) return false;
  const container = normalizeTableContainer(raw, { listContext });
  const cells = splitTableRow(container.content);
  return Boolean(cells && isDelimiterRowCells(cells));
}

function pushDiagnosticOnce(
  list: TableDiagnostic[],
  code: TableDiagnosticCode,
  message: string,
  line?: number,
): void {
  if (list.some((item) => item.code === code)) return;
  list.push({ code, message, ...(line !== undefined ? { line } : {}) });
}

function consumeTableBody(
  lines: string[],
  fromIndex: number,
  columns: number,
  diagnostics: TableDiagnostic[],
  opts: {
    usesOuterPipes: boolean;
    listContext: boolean;
    listContentIndent: number | null;
    initialRows: string[][];
    initialLastConsumed: number;
  },
): { rows: string[][]; lastConsumed: number } {
  const rows: string[][] = [...opts.initialRows];
  let i = fromIndex;
  let lastConsumed = opts.initialLastConsumed;
  while (i < lines.length) {
    const raw = lines[i];
    const trimmedRaw = String(raw ?? '').trim();
    if (!trimmedRaw || isStructuralText(trimmedRaw)) {
      let j = i + 1;
      while (j < lines.length) {
        const nextTrimmed = String(lines[j] ?? '').trim();
        if (!nextTrimmed || isStructuralText(nextTrimmed)) {
          j += 1;
          continue;
        }
        break;
      }
      if (j >= lines.length) break;
      const nextRaw = lines[j];
      if (isIndentedCodeForTable(nextRaw, opts.listContentIndent)) break;
      const nextContext = opts.listContext || opts.listContentIndent !== null;
      const nextContent = normalizeTableContainer(nextRaw, { listContext: nextContext }).content.trim();
      if (!nextContent.startsWith('|') || isFenceLine(nextContent)) break;
      // A blank line between two tables: if the next line is a header followed
      // by a separator row, it is a new table — do not swallow it as a row.
      const afterNextRaw = lines[j + 1];
      const afterNext = afterNextRaw !== undefined && !isIndentedCodeForTable(afterNextRaw, opts.listContentIndent)
        ? normalizeTableContainer(afterNextRaw, { listContext: nextContext }).content.trim()
        : '';
      const nextCells = splitTableRow(nextContent);
      const afterCells = afterNext ? splitTableRow(afterNext) : null;
      if (nextCells && afterCells && isDelimiterRowCells(afterCells) && !isDelimiterRowCells(nextCells)) break;
      // 空行/块锚点夹在表体中：记诊断并跳过，不让它把表切碎。
      const anchor = isStructuralText(trimmedRaw);
      pushDiagnostic(
        diagnostics,
        anchor ? 'ANCHOR_SPLIT' : 'BLANK_LINE_SPLIT',
        anchor ? '表体中夹着块锚点/注释，已跳过并保持整张表' : '表体行之间有空行，已合并为同一张表',
        i + 1,
      );
      i = j;
      continue;
    }
    if (isFenceLine(trimmedRaw) || isIndentedCodeForTable(raw, opts.listContentIndent)) break;
    const containerLine = normalizeTableContainer(raw, {
      listContext: opts.listContext || opts.listContentIndent !== null,
    });
    const content = containerLine.content.trim();
    if (!content || HEADING_LINE.test(content)) break;
    if (/^表\s*[：:]/.test(content.replace(/^[*_#\s]+/, ''))) break;
    if (!content.includes('|')) break;
    // Table started with outer pipes: keep requiring leading pipe so a prose
    // sentence containing `a | b` right after the table is not swallowed.
    if (opts.usesOuterPipes && !content.startsWith('|')) break;
    // Adjacent tables without a blank line: current line + next line being a
    // fresh header + separator means a new table starts here.
    const nextRawLine = lines[i + 1];
    if (nextRawLine !== undefined && !isIndentedCodeForTable(nextRawLine, opts.listContentIndent)) {
      const nextContainer = normalizeTableContainer(nextRawLine, {
        listContext: opts.listContext || opts.listContentIndent !== null,
      });
      const nextCells = splitTableRow(nextContainer.content);
      if (nextCells && isDelimiterRowCells(nextCells)) break;
    }
    const rawCells = splitTableRow(containerLine.content);
    if (!rawCells) break;
    if (isDelimiterRowCells(rawCells)) break;
    const normalized = rawCells.map((cell) => normalizeCellText(cell, diagnostics, i + 1));
    rows.push(repairRowWidth(normalized, columns, diagnostics, i + 1, '表体行'));
    lastConsumed = i;
    i += 1;
  }
  return { rows, lastConsumed };
}

/**
 * Parse a table starting at `start`. Tolerant by contract:
 *  - 1+ columns accepted (single-column tables are real tables);
 *  - separator / body rows are padded/truncated to the header width with
 *    diagnostics instead of rejecting the whole table;
 *  - single-line compressed tables (`| a | b |---|---|`) — plus their following
 *    body rows, blockquote tables (`> |...|`), list-indented tables, and
 *    anchors/blank lines inside the table are all handled here;
 *  - `\|` stays a literal pipe, `<br>` becomes a real newline;
 *  - when the line is not a table at all (no separator), returns null — callers
 *    degrade pipe-looking text through `stripPipeSyntax()`/`scanMarkdownTables()`.
 */
export function parseTableBlock(lines: string[], start: number): TableBlock | null {
  const rawLine = lines[start];
  if (rawLine === undefined) return null;
  const contexts = computeLineContexts(lines);
  if (contexts.code[start]) return null;
  const preContainer = normalizeTableContainer(rawLine);
  const headerListContentIndent = contexts.listContentIndent[start] ?? listItemContentIndent(rawLine);
  const headerListContext = preContainer.listIndented || headerListContentIndent !== null;
  const container = normalizeTableContainer(rawLine, { listContext: headerListContext });
  const headerContent = container.content.trim();
  if (!headerContent || isStructuralText(headerContent) || isFenceLine(headerContent)) return null;
  if (HEADING_LINE.test(headerContent)) return null;

  const diagnostics: TableDiagnostic[] = [];
  if (container.quoted) pushDiagnosticOnce(diagnostics, 'QUOTED_TABLE', '引用块内的表格已识别', start + 1);
  if (container.listIndented) pushDiagnosticOnce(diagnostics, 'LIST_TABLE', '列表内的缩进表格已识别', start + 1);

  const rawHeaderCells = splitTableRow(container.content);
  if (!rawHeaderCells || rawHeaderCells.length === 0) return null;

  // Does a normal separator row follow the header? If yes, always take the
  // standard two-row branch (a header cell like `--` must not trigger the
  // single-line compressed parser).
  const nextSigIndex = nextSignificantIndex(lines, start + 1);
  const nextIsSeparator = nextSigIndex !== null
    && isDelimiterLineAt(
      lines,
      nextSigIndex,
      headerListContext || container.listIndented,
      headerListContentIndent,
    );

  // ── 单行压缩表：`| 项 | 要求 |---|---|`（后面还可以跟多行表体）──────────
  if (!nextIsSeparator && headerContent.startsWith('|')) {
    const compressed = parseCompressedTable(rawHeaderCells);
    if (compressed) {
      const header = compressed.header.map((cell) => normalizeCellText(cell, diagnostics, start + 1));
      const columns = header.length;
      const delimiter = compressed.delimiter;
      if (delimiter.length !== columns) {
        pushDiagnostic(
          diagnostics,
          'RAGGED_ROW',
          `分隔行有 ${delimiter.length} 格、表头有 ${columns} 列，已按表头补齐/合并多余格`,
          start + 1,
        );
        pushDiagnostic(
          diagnostics,
          'SEPARATOR_REPAIRED',
          `分隔行与表头列数不一致，已按表头补齐/截断（${columns} 列）`,
          start + 1,
        );
      }
      const explicit = Array.from({ length: columns }, (_, col) => alignFromDelimiterCell(delimiter[col] ?? ''));
      const initialRows: string[][] = [];
      if (compressed.body.length) {
        const bodyCells = compressed.body.map((cell) => normalizeCellText(cell, diagnostics, start + 1));
        initialRows.push(repairRowWidth(bodyCells, columns, diagnostics, start + 1, '表体行'));
      }
      pushDiagnostic(diagnostics, 'SINGLE_LINE', '单行压缩表格已展开为多行', start + 1);
      if (columns === 1) pushDiagnostic(diagnostics, 'SINGLE_COLUMN', '这是单列表格', start + 1);
      const body = consumeTableBody(lines, start + 1, columns, diagnostics, {
        usesOuterPipes: true,
        listContext: headerListContext || container.listIndented,
        listContentIndent: headerListContentIndent,
        initialRows,
        initialLastConsumed: start,
      });
      const align = inferAlign(header, body.rows, explicit);
      const merged = mergeCells(header, body.rows, diagnostics);
      return {
        header,
        align,
        rows: body.rows,
        merges: mergesFromMerged(merged),
        diagnostics,
        sourceLine: start + 1,
        sourceLines: body.lastConsumed - start + 1,
        next: body.lastConsumed + 1,
      };
    }
  }

  const usesOuterPipes = headerContent.startsWith('|');
  const header = rawHeaderCells.map((cell) => normalizeCellText(cell, diagnostics, start + 1));

  // ── 找分隔行（允许表头/分隔行之间有空行、块锚点/注释）──────────────────
  let separatorIndex = start + 1;
  const gapLines: number[] = [];
  while (separatorIndex < lines.length) {
    const raw = lines[separatorIndex];
    const trimmed = String(raw ?? '').trim();
    if (!trimmed || isStructuralText(trimmed)) {
      gapLines.push(separatorIndex);
      separatorIndex += 1;
      continue;
    }
    break;
  }
  if (separatorIndex >= lines.length) return null;
  if (isIndentedCodeForTable(lines[separatorIndex], headerListContentIndent)) return null;
  const sepContainer = normalizeTableContainer(lines[separatorIndex], {
    listContext: headerListContext || container.listIndented,
  });
  const sepCellsRaw = splitTableRow(sepContainer.content);
  if (!sepCellsRaw || !isDelimiterRowCells(sepCellsRaw)) return null;

  if (gapLines.length) {
    const hasAnchor = gapLines.some((index) => isStructuralText(lines[index]));
    pushDiagnostic(
      diagnostics,
      'ANCHOR_SPLIT',
      hasAnchor ? '表头与分隔行之间夹着块锚点/注释，已合并为同一张表' : '表头与分隔行之间有空行，已合并为同一张表',
      start + 1,
    );
  }
  const columns = header.length;
  const sepCells = sepCellsRaw.map((cell) => cell.trim());
  if (sepCells.length !== columns) {
    pushDiagnostic(
      diagnostics,
      'RAGGED_ROW',
      `分隔行有 ${sepCells.length} 格、表头有 ${columns} 列，已按表头补齐/合并多余格`,
      separatorIndex + 1,
    );
    pushDiagnostic(
      diagnostics,
      'SEPARATOR_REPAIRED',
      `分隔行与表头列数不一致，已按表头补齐/截断（${columns} 列）`,
      separatorIndex + 1,
    );
  }
  const explicit = Array.from({ length: columns }, (_, col) => alignFromDelimiterCell(sepCells[col] ?? ''));
  const body = consumeTableBody(lines, separatorIndex + 1, columns, diagnostics, {
    usesOuterPipes,
    listContext: headerListContext || container.listIndented,
    listContentIndent: headerListContentIndent,
    initialRows: [],
    initialLastConsumed: separatorIndex,
  });
  const align = inferAlign(header, body.rows, explicit);
  const merged = mergeCells(header, body.rows, diagnostics);
  if (columns === 1) pushDiagnostic(diagnostics, 'SINGLE_COLUMN', '这是单列表格', start + 1);
  return {
    header,
    align,
    rows: body.rows,
    merges: mergesFromMerged(merged),
    diagnostics,
    sourceLine: start + 1,
    sourceLines: body.lastConsumed - start + 1,
    next: body.lastConsumed + 1,
  };
}

/** Parse a caption line: `表：x`, `表: x`, `**表：x**`, `**表：** x`, `### 表：x`, `> 表：x`. */
export function parseTableCaption(line: string): string | null {
  let text = normalizeTableContainer(line).content.trim();
  if (!text) return null;
  const heading = /^#{1,6}[ \t]+(.*)$/.exec(text);
  if (heading) text = heading[1].trim();
  // Whole-line emphasis: `**表：标题**` / `__表：标题__`.
  const whole = /^(\*\*|__|\*|_)([\s\S]*?)\1$/.exec(text);
  if (whole) text = whole[2].trim();
  // Prefix emphasis around `表：`: `**表：** 标题`.
  const match = /^(?:\*\*|__)?\s*表\s*[：:]\s*(?:\*\*|__)?\s*([\s\S]*?)\s*(?:\*\*|__)?$/.exec(text);
  if (!match) return null;
  const caption = match[1].trim().replace(/^(\*\*|__|\*|_)([\s\S]*?)\1$/, '$2').trim();
  return caption;
}

/** Strip pipe-table syntax from a non-table line into readable text (separator rows → ''). */
export function stripPipeSyntax(line: string): string {
  const container = normalizeTableContainer(line);
  const content = container.content.trim();
  if (!content) return '';
  const cells = splitTableRow(content);
  if (!cells) return content;
  if (isDelimiterRowCells(cells)) return '';
  return cells.map((cell) => cell.trim()).filter((cell) => cell !== '').join('  ');
}

function looksLikePipeTableSyntax(line: string): boolean {
  const trimmed = String(line ?? '').trim();
  if (!trimmed || isStructuralText(trimmed) || isFenceLine(trimmed)) return false;
  if (HEADING_LINE.test(trimmed)) return false;
  const container = normalizeTableContainer(line);
  const content = container.content.trim();
  if (!content) return false;
  if (content.startsWith('|')) return true;
  return isDelimiterRowCells(splitTableRow(content) ?? []);
}

/** Scan a markdown document for tables (with captions) and unparseable pipe blocks. */
export function scanMarkdownTables(markdown: string): MarkdownTableScan {
  const lines = normalizeNewlines(markdown).split('\n');
  const tables: ScannedTable[] = [];
  const degraded: DegradedPipeBlock[] = [];
  const consumed = new Set<number>();
  const fenced = new Set<number>();
  const contexts = computeLineContexts(lines);
  for (let i = 0; i < lines.length; i += 1) {
    if (contexts.code[i]) fenced.add(i);
  }

  const usedCaptions = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    if (consumed.has(i) || fenced.has(i)) continue;
    const trimmed = lines[i].trim();
    if (!trimmed || isStructuralText(trimmed) || HEADING_LINE.test(trimmed)) continue;
    const table = parseTableBlock(lines, i);
    if (!table) continue;
    // 表题：向上跳过空行/锚点，认加粗/标题/引用变体。
    let captionCursor = i - 1;
    while (captionCursor >= 0) {
      const prev = lines[captionCursor].trim();
      if (!prev || isStructuralText(prev)) {
        captionCursor -= 1;
        continue;
      }
      break;
    }
    let caption: string | undefined;
    let captionLine: number | undefined;
    if (captionCursor >= 0 && !usedCaptions.has(captionCursor)) {
      const parsedCaption = parseTableCaption(lines[captionCursor]);
      if (parsedCaption) {
        caption = parsedCaption;
        captionLine = captionCursor;
        usedCaptions.add(captionCursor);
      }
    }
    const diagnostics = [...table.diagnostics];
    if (!caption) {
      pushDiagnostic(diagnostics, 'CAPTION_MISSING', '表格上方缺少「表：标题」，导出会用章节标题兜底', i + 1);
    }
    const entry: ScannedTable = {
      table: { ...table, caption, diagnostics },
      startLine: i,
      endLine: table.next,
      ...(caption ? { caption } : {}),
      ...(captionLine !== undefined ? { captionLine } : {}),
      diagnostics,
    };
    tables.push(entry);
    for (let k = i; k < table.next; k++) consumed.add(k);
    i = Math.max(i, table.next - 1);
  }

  // 裸管道块：看起来像表（行首 `|` / 引用块 `> |` / 分隔行）但没能成表。
  for (let i = 0; i < lines.length; i++) {
    if (consumed.has(i) || fenced.has(i)) continue;
    if (!looksLikePipeTableSyntax(lines[i])) continue;
    const groupLines: string[] = [];
    let quoted = false;
    let hasSeparator = false;
    let j = i;
    while (j < lines.length) {
      if (consumed.has(j) || fenced.has(j)) break;
      const trimmed = lines[j].trim();
      if (trimmed && !looksLikePipeTableSyntax(lines[j]) && !isStructuralText(trimmed)) break;
      if (isStructuralText(trimmed)) {
        j += 1;
        continue;
      }
      if (!trimmed) break;
      if (normalizeTableContainer(lines[j]).quoted) quoted = true;
      if (isDelimiterLine(lines[j])) hasSeparator = true;
      groupLines.push(lines[j]);
      j += 1;
    }
    const cleaned = groupLines
      .map((line) => stripPipeSyntax(line))
      .filter((line) => line.trim() !== '');
    const diagnostics: TableDiagnostic[] = [];
    pushDiagnostic(
      diagnostics,
      'DEGRADED',
      hasSeparator
        ? '管道表格无法成表（可能缺少表头），已降级为去语法的可读文本'
        : '管道表格缺少分隔行，已降级为去语法的可读文本',
      i + 1,
    );
    degraded.push({
      startLine: i,
      endLine: j,
      lines: groupLines,
      text: cleaned.join('\n'),
      hasSeparator,
      quoted,
      diagnostics,
    });
    i = j - 1;
  }

  return { lines, codeLines: contexts.code, tables, degraded };
}

/** A markdown segment consumed by the preview renderer. */
export type RenderSegment =
  | { kind: 'markdown'; text: string }
  | { kind: 'table'; table: TableBlock; startLine: number; endLine: number }
  | { kind: 'degraded'; text: string; startLine: number; endLine: number };

/**
 * Split markdown into prose / table / degraded segments for preview rendering.
 * Tables include their normalized caption (caption line is removed from prose).
 */
export function splitTableSegments(markdown: string): RenderSegment[] {
  const scan = scanMarkdownTables(markdown);
  const lines = scan.lines;
  const occupied = new Map<number, ScannedTable | DegradedPipeBlock>();
  const ranged: Array<{ start: number; end: number; kind: 'table'; entry: ScannedTable } | { start: number; end: number; kind: 'degraded'; entry: DegradedPipeBlock }> = [];
  for (const entry of scan.tables) {
    const start = entry.captionLine ?? entry.startLine;
    for (let k = start; k < entry.endLine; k++) occupied.set(k, entry);
    ranged.push({ start, end: entry.endLine, kind: 'table', entry });
  }
  for (const entry of scan.degraded) {
    for (let k = entry.startLine; k < entry.endLine; k++) occupied.set(k, entry);
    ranged.push({ start: entry.startLine, end: entry.endLine, kind: 'degraded', entry });
  }
  ranged.sort((a, b) => a.start - b.start);
  const segments: RenderSegment[] = [];
  let proseBuffer: string[] = [];
  const flushProse = () => {
    const text = proseBuffer.join('\n');
    if (text.trim()) segments.push({ kind: 'markdown', text });
    proseBuffer = [];
  };
  // Walk lines, emitting ranges in order. Markdown code fences are left untouched.
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const fenceMatch = /^\s{0,3}(```+|~~~+)/.exec(lines[i]);
    if (fenceMatch) {
      if (!fence) fence = fenceMatch[1][0].repeat(3);
      else if (lines[i].trimStart().startsWith(fence)) fence = null;
      proseBuffer.push(lines[i]);
      continue;
    }
    if (fence) {
      proseBuffer.push(lines[i]);
      continue;
    }
    const range = ranged.find((item) => item.start === i);
    if (range) {
      flushProse();
      if (range.kind === 'table') {
        segments.push({
          kind: 'table',
          table: range.entry.table,
          startLine: range.start,
          endLine: range.end,
        });
      } else {
        segments.push({
          kind: 'degraded',
          text: range.entry.text,
          startLine: range.start,
          endLine: range.end,
        });
      }
      i = range.end - 1;
      continue;
    }
    if (occupied.has(i)) continue; // inside a range already emitted
    if (isStructuralText(lines[i])) continue; // block anchors / comments are metadata, not visible prose
    proseBuffer.push(lines[i]);
  }
  flushProse();
  return segments;
}

/**
 * Merge adjacent preview blocks whose boundary falls inside a table (e.g. a
 * block anchor between separator and body rows). `parseBlocks()` stays byte-
 * exact for merge/round-trip; only rendering re-joins the fragments.
 */
export function mergeSplitTableBlocks<T extends { content: string }>(blocks: T[]): T[] {
  if (blocks.length < 2) return blocks;
  const out: T[] = [];
  for (const block of blocks) {
    const previous = out[out.length - 1];
    if (previous && shouldMergeTableFragments(previous.content, block.content)) {
      out[out.length - 1] = { ...previous, content: `${previous.content.replace(/\s+$/, '')}\n${block.content.replace(/^\s*\n/, '')}` };
      continue;
    }
    out.push(block);
  }
  return out;
}

function lastNonEmptyLine(text: string): string {
  const lines = normalizeNewlines(text).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trim()) return lines[i];
  }
  return '';
}

function firstNonEmptyLines(text: string, count: number): string[] {
  return normalizeNewlines(text)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, count);
}

function shouldMergeTableFragments(previous: string, next: string): boolean {
  const prevLast = lastNonEmptyLine(previous);
  if (!prevLast || !prevLast.includes('|')) return false;
  const nextLines = firstNonEmptyLines(next, 2);
  if (!nextLines.length) return false;
  const first = nextLines[0];
  if (!looksLikePipeTableSyntax(first)) return false;
  // Anchor between header and separator: next starts with separator.
  if (isDelimiterLine(first)) return true;
  // Anchor between separator and body / between body rows: previous must end
  // with a table row or a separator and next must not be a fresh header+separator.
  if (!looksLikePipeTableSyntax(prevLast)) return false;
  if (nextLines[1] && isDelimiterLine(nextLines[1])) return false;
  // Previous ends with a caption? then not a table fragment.
  if (parseTableCaption(prevLast)) return false;
  return true;
}

/** Human-readable warning line for a table diagnostic. */
export function tableDiagnosticMessage(diagnostic: TableDiagnostic): string {
  const code = diagnostic.code;
  const prefix = code === 'RAGGED_ROW' || code === 'SEPARATOR_REPAIRED' || code === 'UNESCAPED_PIPE'
    ? `表格已自动补齐（${code}）`
    : code === 'DEGRADED'
      ? `表格已降级为可读文本（${code}）`
      : `表格诊断（${code}）`;
  return `${prefix}：${diagnostic.message}`;
}

export interface TableMarkdownFinding {
  chapterTitle: string;
  line: number;
  code: TableDiagnosticCode;
  message: string;
  severity: 'structure' | 'degraded';
}

/** Collect actionable table diagnostics (for export warnings / health). */
export function collectTableIssues(
  title: string,
  markdown: string,
): TableMarkdownFinding[] {
  const scan = scanMarkdownTables(markdown);
  const out: TableMarkdownFinding[] = [];
  for (const entry of scan.tables) {
    for (const diagnostic of entry.diagnostics) {
      if (diagnostic.code === 'CAPTION_MISSING') continue;
      if (diagnostic.code === 'HTML_BR' || diagnostic.code === 'QUOTED_TABLE' || diagnostic.code === 'LIST_TABLE' || diagnostic.code === 'SINGLE_COLUMN') continue;
      out.push({
        chapterTitle: title,
        line: diagnostic.line ?? entry.startLine + 1,
        code: diagnostic.code,
        message: diagnostic.message,
        severity: 'structure',
      });
    }
  }
  for (const group of scan.degraded) {
    out.push({
      chapterTitle: title,
      line: group.startLine + 1,
      code: 'DEGRADED',
      message: group.text ? `已降级为可读文本：${group.text.replace(/\s+/g, ' ').slice(0, 40)}` : '管道表格无法成表，已降级为可读文本',
      severity: 'degraded',
    });
  }
  return out;
}

/**
 * Optional explicit repair helper: rewrite deterministic bad tables into
 * canonical GFM. NEVER called automatically on author files (old data is read
 * tolerantly; writing back requires the caller's version snapshot/backup flow).
 */
export function normalizeTableMarkdown(markdown: string): string {
  const scan = scanMarkdownTables(markdown);
  const lines = [...scan.lines];
  const replacements: Array<{ start: number; end: number; lines: string[] }> = [];
  const hasStructuralLine = (start: number, end: number): boolean => {
    for (let i = start; i < end; i += 1) {
      if (isStructuralText(lines[i] ?? '')) return true;
    }
    return false;
  };
  for (const entry of scan.tables) {
    const start = entry.captionLine ?? entry.startLine;
    // Never rewrite a table that contains block anchors/comments: dropping or
    // moving them would break block-ownership identity. Leave it for manual edit.
    if (hasStructuralLine(start, entry.endLine)) continue;
    const out: string[] = [];
    if (entry.caption) out.push(`表：${entry.caption}`);
    const width = entry.table.header.length;
    const rowLine = (cells: string[]) => {
      const padded = [...cells];
      while (padded.length < width) padded.push('');
      return `| ${padded.slice(0, width).map((cell) => cell.replace(/\|/g, '\\|').replace(/\n/g, '<br>')).join(' | ')} |`;
    };
    out.push(rowLine(entry.table.header));
    out.push(`| ${entry.table.align.map((align) => (align === 'center' ? ':---:' : align === 'right' ? '---:' : '---')).join(' | ')} |`);
    for (const row of entry.table.rows) out.push(rowLine(row));
    replacements.push({ start, end: entry.endLine, lines: out });
  }
  for (const group of scan.degraded) {
    if (hasStructuralLine(group.startLine, group.endLine)) continue;
    replacements.push({ start: group.startLine, end: group.endLine, lines: group.text ? group.text.split('\n') : [] });
  }
  replacements.sort((a, b) => b.start - a.start);
  for (const replacement of replacements) {
    lines.splice(replacement.start, replacement.end - replacement.start, ...replacement.lines);
  }
  return lines.join('\n');
}

/** Alias used in design notes: lines → TableBlock. */
export const parseTableFromLines = parseTableBlock;
/** Optional explicit repair helper (never auto-written to author files). */
export const normalizeManuscriptTables = normalizeTableMarkdown;
