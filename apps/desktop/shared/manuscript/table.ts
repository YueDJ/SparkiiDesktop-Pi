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
  | 'MALFORMED'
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
}

/**
 * Normalize a markdown line's container prefix:
 *  - blockquote `> > |...|` → `|...|` (quoted flag)
 *  - list continuation `  |...|` or `- |...|` → `|...|` (list flag)
 * Plain indentation is left for `trim()` callers (GFM allows up to 3 spaces).
 */
export function normalizeTableContainer(line: string): ContainerLine {
  let text = String(line ?? '');
  let quoted = false;
  while (/^\s{0,3}>\s?/.test(text)) {
    text = text.replace(/^\s{0,3}>\s?/, '');
    quoted = true;
  }
  let listIndented = false;
  const listMarker = /^\s{0,3}(?:[-*+]|\d{1,3}[.)])[ \t]+(.*)$/.exec(text);
  if (listMarker && listMarker[1].trimStart().startsWith('|')) {
    text = listMarker[1];
    listIndented = true;
  } else if (/^\s{2,}\|/.test(text)) {
    // Continuation line indented under a list item (`- 项\n  |...|`).
    listIndented = true;
  }
  return { content: text, quoted, listIndented };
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

function parseSeparatorCells(cells: string[], columns: number): Array<CellAlign | null> | null {
  if (!isDelimiterRowCells(cells)) return null;
  const aligned = cells.slice(0, columns).map(alignFromDelimiterCell);
  while (aligned.length < columns) aligned.push(null);
  return aligned;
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

/**
 * Markdown 合并语法 → 显式网格：
 *  - 单元格内容为 `<`：与**左**侧单元格横向合并（colSpan 累加）；
 *  - 单元格内容为 `^`：与**上**方单元格纵向合并（vMerge continue），
 *    上一行对应格自动变成 restart；
 *  - 其余照常。
 */
export function mergeCells(header: string[], rows: string[][]): MergedTable {
  const source = [header, ...rows].map((cells) => {
    const specs: MergeCell[] = [];
    for (const raw of cells) {
      const cell = String(raw ?? '').trim();
      if (cell === '<' && specs.length > 0) {
        specs[specs.length - 1].colSpan += 1;
        continue;
      }
      specs.push({
        text: cell === '^' ? '' : cell,
        colSpan: 1,
        vMerge: cell === '^' ? 'continue' : 'none',
        rowSpan: 1,
      });
    }
    return specs;
  });
  const columns = Math.max(1, ...source.map((row) => row.reduce((sum, cell) => sum + cell.colSpan, 0)));
  // 短行补空单元格：列数对齐是 FIXED 布局的前提。
  for (const row of source) {
    let filled = row.reduce((sum, cell) => sum + cell.colSpan, 0);
    while (filled < columns) {
      row.push({ text: '', colSpan: 1, vMerge: 'none', rowSpan: 1 });
      filled += 1;
    }
  }
  // 竖向合并：续行指向上一行覆盖同一逻辑列的那一格，并把那一格标成 restart。
  for (const cell of source[0] ?? []) {
    if (cell.vMerge === 'continue') cell.vMerge = 'none';
  }
  for (let ri = 1; ri < source.length; ri++) {
    let col = 0;
    for (const cell of source[ri]) {
      if (cell.vMerge === 'continue') {
        let aboveCol = 0;
        let above: MergeCell | undefined;
        for (const candidate of source[ri - 1]) {
          if (col >= aboveCol && col < aboveCol + candidate.colSpan) {
            above = candidate;
            break;
          }
          aboveCol += candidate.colSpan;
        }
        if (above) {
          if (above.vMerge === 'none') above.vMerge = 'restart';
        } else {
          // 上面没有可接的格子：当普通空单元格，不让 XML 里出现孤立的 continue。
          cell.vMerge = 'none';
        }
      }
      col += cell.colSpan;
    }
  }
  // 计算 restart 格的纵向跨度（预览的 rowSpan / IR merges 共用）。
  for (let ri = 0; ri < source.length; ri++) {
    let col = 0;
    for (const cell of source[ri]) {
      if (cell.vMerge === 'restart') {
        let span = 1;
        for (let rj = ri + 1; rj < source.length; rj++) {
          let c = 0;
          let match: MergeCell | undefined;
          for (const candidate of source[rj]) {
            if (col >= c && col < c + candidate.colSpan) {
              match = candidate;
              break;
            }
            c += candidate.colSpan;
          }
          if (match && match.vMerge === 'continue') span += 1;
          else break;
        }
        cell.rowSpan = span;
      }
      col += cell.colSpan;
    }
  }
  return { columns, rows: source };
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
    return [...cells, ...Array.from({ length: columns - cells.length }, () => '')];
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
  const delimiter = cells.slice(first, end);
  const body = cells.slice(end);
  if (!header.length || !delimiter.length) return null;
  return { header, delimiter, body };
}

/**
 * Parse a table starting at `start`. Tolerant by contract:
 *  - 1+ columns accepted (single-column tables are real tables);
 *  - separator / body rows are padded/truncated to the header width with
 *    diagnostics instead of rejecting the whole table;
 *  - single-line compressed tables (`| a | b |---|---|`), blockquote tables
 *    (`> |...|`), list-indented tables, and anchors/blank lines inside the
 *    table are all handled here;
 *  - `\|` stays a literal pipe, `<br>` becomes a real newline;
 *  - when the line is not a table at all (no separator), returns null — callers
 *    degrade pipe-looking text through `stripPipeSyntax()`/`scanMarkdownTables()`.
 */
export function parseTableBlock(lines: string[], start: number): TableBlock | null {
  const rawLine = lines[start];
  if (rawLine === undefined) return null;
  const container = normalizeTableContainer(rawLine);
  const headerContent = container.content.trim();
  if (!headerContent || isStructuralText(headerContent) || isFenceLine(headerContent)) return null;
  if (HEADING_LINE.test(headerContent)) return null;

  const diagnostics: TableDiagnostic[] = [];
  if (container.quoted) pushDiagnostic(diagnostics, 'QUOTED_TABLE', '引用块内的表格已识别', start + 1);
  if (container.listIndented) pushDiagnostic(diagnostics, 'LIST_TABLE', '列表内的缩进表格已识别', start + 1);

  const rawHeaderCells = splitTableRow(container.content);
  if (!rawHeaderCells || rawHeaderCells.length === 0) return null;

  // ── 单行压缩表：`| 项 | 要求 |---|---|` ──────────────────────────────────
  if (headerContent.startsWith('|')) {
    const compressed = parseCompressedTable(rawHeaderCells);
    if (compressed) {
      const header = compressed.header.map((cell) => normalizeCellText(cell, diagnostics, start + 1));
      const columns = header.length;
      const delimiter = repairRowWidth(
        compressed.delimiter.map((cell) => cell.trim()),
        columns,
        diagnostics,
        start + 1,
        '分隔行',
      );
      const rows: string[][] = [];
      if (compressed.body.length) {
        const cells = compressed.body.map((cell) => normalizeCellText(cell, diagnostics, start + 1));
        rows.push(repairRowWidth(cells, columns, diagnostics, start + 1, '表体行'));
      }
      const explicit = delimiter.map(alignFromDelimiterCell);
      const align = inferAlign(header, rows, explicit);
      const merged = mergeCells(header, rows);
      pushDiagnostic(diagnostics, 'SINGLE_LINE', '单行压缩表格已展开为多行', start + 1);
      if (columns === 1) pushDiagnostic(diagnostics, 'SINGLE_COLUMN', '这是单列表格', start + 1);
      return {
        header,
        align,
        rows,
        merges: mergesFromMerged(merged),
        diagnostics,
        sourceLine: start + 1,
        sourceLines: 1,
        next: start + 1,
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
  const sepContainer = normalizeTableContainer(lines[separatorIndex]);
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
  const sepCells = repairRowWidth(
    sepCellsRaw.map((cell) => cell.trim()),
    columns,
    diagnostics,
    separatorIndex + 1,
    '分隔行',
  );
  if (sepCellsRaw.length !== columns) {
    pushDiagnostic(
      diagnostics,
      'SEPARATOR_REPAIRED',
      `分隔行与表头列数不一致，已按表头补齐/截断（${columns} 列）`,
      separatorIndex + 1,
    );
  }
  const explicit = parseSeparatorCells(sepCells, columns) ?? Array.from({ length: columns }, () => null);

  // ── 表体（遇到空行/块锚点时向前看：若后面还是表行就合并继续）──────────────
  const rows: string[][] = [];
  let i = separatorIndex + 1;
  let lastConsumed = separatorIndex;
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
      const nextContent = normalizeTableContainer(lines[j]).content.trim();
      if (!nextContent.startsWith('|') || isFenceLine(nextContent)) break;
      // A blank line between two tables: if the next line is a header followed
      // by a separator row, it is a new table — do not swallow it as a row.
      const afterNext = lines[j + 1] !== undefined
        ? normalizeTableContainer(lines[j + 1]).content.trim()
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
    if (isFenceLine(trimmedRaw)) break;
    const containerLine = normalizeTableContainer(raw);
    const content = containerLine.content.trim();
    if (!content || HEADING_LINE.test(content)) break;
    if (/^表\s*[：:]/.test(content.replace(/^[*_#\s]+/, ''))) break;
    if (!content.includes('|')) break;
    // Table started with outer pipes: keep requiring leading pipe so a prose
    // sentence containing `a | b` right after the table is not swallowed.
    if (usesOuterPipes && !content.startsWith('|')) break;
    const rawCells = splitTableRow(containerLine.content);
    if (!rawCells) break;
    if (isDelimiterRowCells(rawCells)) break;
    if (!rows.length && containerLine.quoted) {
      pushDiagnostic(diagnostics, 'QUOTED_TABLE', '引用块内的表格已识别', i + 1);
    }
    if (!rows.length && containerLine.listIndented) {
      pushDiagnostic(diagnostics, 'LIST_TABLE', '列表内的缩进表格已识别', i + 1);
    }
    const normalized = rawCells.map((cell) => normalizeCellText(cell, diagnostics, i + 1));
    rows.push(repairRowWidth(normalized, columns, diagnostics, i + 1, '表体行'));
    lastConsumed = i;
    i += 1;
  }

  const align = inferAlign(header, rows, explicit);
  const merged = mergeCells(header, rows);
  if (columns === 1) pushDiagnostic(diagnostics, 'SINGLE_COLUMN', '这是单列表格', start + 1);
  return {
    header,
    align,
    rows,
    merges: mergesFromMerged(merged),
    diagnostics,
    sourceLine: start + 1,
    sourceLines: lastConsumed - start + 1,
    next: lastConsumed + 1,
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
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = /^\s{0,3}(```+|~~~+)/.exec(line);
    if (fenceMatch) {
      if (!fence) {
        fence = fenceMatch[1][0].repeat(3);
        fenced.add(i);
        continue;
      }
      if (line.trimStart().startsWith(fence)) {
        fence = null;
        fenced.add(i);
        continue;
      }
    }
    if (fence) fenced.add(i);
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

  return { lines, tables, degraded };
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
    : code === 'DEGRADED' || code === 'MALFORMED'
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
  for (const entry of scan.tables) {
    const start = entry.captionLine ?? entry.startLine;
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
