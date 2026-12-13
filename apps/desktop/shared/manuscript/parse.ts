/**
 * 正文解析的**唯一**入口（设计 §5 第 9/10 行、附录 A/C5）。
 *
 * 两层，别混：
 *  1. **块边界**（`parseBlocks` / `serializeBlocks`）：`<!-- block:blk-8-5 -->`
 *     这类锚点的位置与写法。三个消费者（`block-merge` / `chapter-heads` /
 *     `block-ownership` / 渲染层）都吃这一份，不再各写一条正则。
 *     锚点语法**一个字节都不许改**：id 是块归属与三方合并的身份。
 *  2. **语义块**（`parseManuscript`）：Markdown 子集 → 标题/段落/图/表/列表。
 *     导出渲染器与阅读态共用它（阅读态只多一步「引用换号」）。
 *
 * 纯函数、无 I/O、不认识资产状态（B1）。
 */
import {
  IMAGE_BLOCK_LINE,
  TABLE_CAPTION_LINE,
  TABLE_NOTE_LINE,
} from './refs.js';

// ── 块边界 ──────────────────────────────────────────────────────────────────

/**
 * 一个块：`anchor` 是锚点原文（写进 DOM 之外的任何地方都逐字保留），`content`
 * 是锚点之后、下一个锚点之前的**原始字节**（含行尾空格、空行数、缩进）。
 * `lead` 只在第一块上有值（第一个锚点之前的正文，老文件可能没有锚点前缀）。
 */
export interface Block {
  id: string;
  content: string;
  /** 锚点原文，如 `<!-- block:blk-8-5 -->`；手工合成的块没有这个字段。 */
  anchor?: string;
  /** 第一个锚点之前的字节（只有第一块携带）。 */
  lead?: string;
  /** 归一后的偏移（测试定位用）。 */
  start?: number;
  end?: number;
}

const BLOCK_ANCHOR = /<!--\s*block:([^\s>]+)\s*-->/g;

/** CRLF / CR → LF：**唯一允许的字节改变**（附录 C5 normalize 口径）。 */
export function normalizeNewlines(text: string): string {
  return String(text ?? '').replace(/\r\n?/g, '\n');
}

/**
 * 按块锚点切边界。没有锚点时返回空数组（调用方自己决定「整篇算一块」的兜底，
 * 三方合并与渲染层各有各的老口径——这里不替它们猜）。
 *
 * 不做任何「顺手规范化」：锚点带不带空格、行尾空格、块间空行数全部原样留在
 * `anchor` / `content` 里，round-trip 才可能逐字节相等。
 */
export function parseBlocks(text: string): Block[] {
  const source = normalizeNewlines(text);
  const matches: Array<{ id: string; start: number; bodyStart: number; anchor: string }> = [];
  let match: RegExpExecArray | null;
  BLOCK_ANCHOR.lastIndex = 0;
  while ((match = BLOCK_ANCHOR.exec(source)) !== null) {
    matches.push({
      id: match[1],
      start: match.index,
      bodyStart: match.index + match[0].length,
      anchor: match[0],
    });
  }
  const blocks: Block[] = [];
  for (let i = 0; i < matches.length; i++) {
    const start = matches[i].bodyStart;
    const end = i + 1 < matches.length ? matches[i + 1].start : source.length;
    blocks.push({
      id: matches[i].id,
      content: source.slice(start, end),
      anchor: matches[i].anchor,
      ...(i === 0 ? { lead: source.slice(0, matches[0].start) } : {}),
      start: matches[i].start,
      end,
    });
  }
  return blocks;
}

/**
 * 反向序列化。**只吃 blocks，不吃原始字节**（附录 C5 的防假绿口径）：
 *  - 解析出来的块带着自己的锚点原文与块间空白 ⇒ 逐字节还原（CRLF 已在 parse 时折叠）；
 *  - 手工合成的块（三方合并/加锚点）没有原文 ⇒ 按 `<!-- block:id -->\n` + `\n\n` 拼接，
 *    这是老 `serializeBlocks` 的口径，写回正文时仍然合法。
 */
export function serializeBlocks(blocks: Block[]): string {
  if (blocks.length === 0) return '';
  const parsed = blocks.every((block) => typeof block.anchor === 'string');
  if (parsed) {
    return blocks
      .map((block, index) => `${index === 0 ? block.lead ?? '' : ''}${block.anchor}${normalizeNewlines(block.content)}`)
      .join('');
  }
  return `${normalizeNewlines(blocks[0].lead ?? '')}${blocks
    .map((block) => `${block.anchor ?? `<!-- block:${block.id} -->`}\n${normalizeNewlines(block.content)}`)
    .join('\n\n')}\n`;
}

/**
 * 给没有锚点的正文补块锚点（老文件迁移）。每段一个块，块 id 由调用方给。
 * 这是唯一的「造块」入口：块 id 是归属校验的身份，随机生成会立刻违反
 * `block-ownership` 的契约。
 */
export function addBlockAnchors(text: string, idFor: (index: number) => string): string {
  const paragraphs = normalizeNewlines(text).split(/\n\s*\n/);
  return serializeBlocks(paragraphs.map((content, index) => ({ id: idFor(index), content })));
}

// ── 语义块（Markdown 子集） ────────────────────────────────────────────────

export type CellAlign = 'left' | 'center' | 'right';

/**
 * 一篇正文（导出链叫「章节」）。`number` 是**一级章号**（`8.3` 那一节 → 8）：
 * 图号/表号靠它，`# xxx` 小节标题不会把图推进下一章。
 */
export interface ManuscriptChapter {
  /** 工作区相对路径（`output/manuscript/09-….md`）；阅读态没有文件时为空。 */
  file?: string;
  title: string;
  markdown: string;
  number?: number;
}

export type ManuscriptBlock =
  | { kind: 'heading'; level: 1 | 2 | 3 | 4; text: string; chapter: number }
  | { kind: 'paragraph'; text: string; chapter: number }
  | { kind: 'bullet'; text: string; chapter: number }
  | { kind: 'ordered'; text: string; chapter: number }
  | { kind: 'quote'; text: string; chapter: number }
  | { kind: 'image'; alt: string; ref: string; chapter: number }
  | { kind: 'table'; header: string[]; align: CellAlign[]; rows: string[][]; caption: string; chapter: number }
  /**
   * 表下注（规范 C7）：紧跟在表格块下方的那行 `[^表 8-1] 数据来源：…`。
   * `text` 已经是去掉了 `[^…]` 锚与行首「注：」的正文（只印「数据来源：…」）。
   */
  | { kind: 'tableNote'; text: string; chapter: number };

export interface TocEntry {
  level: 1 | 2 | 3 | 4;
  text: string;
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

/** `|---|:---:|---:|` → 逐列对齐；`null` = 该列没写 `:`（留给 `inferAlign()` 兜底）。 */
function parseSeparator(line: string, columns: number): Array<CellAlign | null> | null {
  const cells = splitTableRow(line);
  if (!cells || cells.length !== columns) return null;
  const align: Array<CellAlign | null> = [];
  for (const cell of cells) {
    if (!/^:?-{1,}:?$/.test(cell)) return null;
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    // 没写冒号的列不能当场定成 left：数字列要靠内容推断（《视觉规范》C4）。
    if (!left && !right) {
      align.push(null);
      continue;
    }
    align.push(left && right ? 'center' : right ? 'right' : 'left');
  }
  return align;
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

export interface TableBlock {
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
  const separator = parseSeparator(lines[start + 1] ?? '', header.length);
  if (!separator) return null;
  const rows: string[][] = [];
  let i = start + 2;
  for (; i < lines.length; i++) {
    const cells = splitTableRow(lines[i]);
    if (!cells) break;
    if (cells.length !== header.length) return null;
    rows.push(cells);
  }
  return { header, align: inferAlign(header, rows, separator), rows, next: i };
}

/** Markdown subset → blocks. Section titles become level-1 headings. */
export function parseManuscript(chapters: ManuscriptChapter[]): ManuscriptBlock[] {
  const blocks: ManuscriptBlock[] = [];
  for (const [sectionIndex, section] of chapters.entries()) {
    // 章号优先用调用方给的一级章号（8.3 → 8），缺省才是章节下标 + 1。
    const given = Number(section.number);
    const chapter = Number.isInteger(given) && given > 0 ? given : sectionIndex + 1;
    const title = String(section.title ?? '').trim();
    if (title) blocks.push({ kind: 'heading', level: 1, text: title, chapter });
    const titleKey = plainHeadingText(title);
    let leadBlock = true;
    const lines = normalizeNewlines(String(section.markdown ?? '')).split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      // 块锚点是结构，不是正文。
      if (line.startsWith('<!--')) continue;
      const first = leadBlock;
      leadBlock = false;

      const table = parseTableBlock(lines, i);
      if (table) {
        const previous = blocks[blocks.length - 1];
        let caption = '';
        if (previous && previous.kind === 'paragraph' && TABLE_CAPTION_LINE.test(previous.text)) {
          caption = previous.text.replace(TABLE_CAPTION_LINE, '$1').trim();
          blocks.pop();
        }
        blocks.push({ kind: 'table', header: table.header, align: table.align, rows: table.rows, caption, chapter });
        // 表下注：表格块下方紧跟的 `[^表 x-x] 数据来源：…`（中间允许空行）。
        let cursor = table.next;
        while (cursor < lines.length && !lines[cursor].trim()) cursor += 1;
        const note = TABLE_NOTE_LINE.exec(lines[cursor]?.trim() ?? '');
        const noteText = note ? note[1].trim().replace(/^注\s*[：:]\s*/, '').trim() : '';
        if (noteText) {
          blocks.push({ kind: 'tableNote', text: noteText, chapter });
          i = cursor;
        } else {
          i = table.next - 1;
        }
        continue;
      }
      const img = IMAGE_BLOCK_LINE.exec(line);
      if (img) {
        blocks.push({ kind: 'image', alt: img[1], ref: img[2].trim(), chapter });
        continue;
      }
      const h = /^(#{1,6})\s+(.*)$/.exec(line);
      if (h) {
        const level = Math.min(4, h[1].length) as 1 | 2 | 3 | 4;
        const text = h[2].trim();
        // 章节文件常以「重复自己的章标题」开头：屏幕上已由章头渲染，导出再打一遍
        // 就是同一行字出现两次。只丢这个开头的重复标题，其余一律不动。
        if (first && titleKey && plainHeadingText(text) === titleKey) continue;
        blocks.push({ kind: 'heading', level, text, chapter });
        continue;
      }
      const bullet = /^[-*]\s+(.*)$/.exec(line);
      if (bullet) {
        blocks.push({ kind: 'bullet', text: bullet[1], chapter });
        continue;
      }
      // Ordered list: 1. / 1) — rendered as a real Word numbered list.
      const ordered = /^\d{1,2}[.)]\s+(.*)$/.exec(line);
      if (ordered) {
        blocks.push({ kind: 'ordered', text: ordered[1], chapter });
        continue;
      }
      const quote = /^>\s?(.*)$/.exec(line);
      if (quote && quote[1].trim()) {
        blocks.push({ kind: 'quote', text: quote[1], chapter });
        continue;
      }
      blocks.push({ kind: 'paragraph', text: line, chapter });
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

/** 目录行：标题条目 + 它的 bookmark（`PAGEREF` 的目标）。 */
export interface TocBookmarkEntry extends TocEntry {
  bookmark: string;
}

/**
 * 标题条目 + 每个标题段落的 bookmark，一次算完。
 * 目录行（`标题 …… 页码`）与正文标题段落必须引用同一个名字。
 */
export function tocEntriesWithBookmarks(blocks: ManuscriptBlock[]): {
  entries: TocBookmarkEntry[];
  bookmarkOf: Map<number, string>;
} {
  const entries: TocBookmarkEntry[] = [];
  const bookmarkOf = new Map<number, string>();
  for (const [index, block] of blocks.entries()) {
    if (block.kind !== 'heading') continue;
    const text = block.text.trim();
    if (!text) continue;
    const bookmark = `_toc_${entries.length + 1}`;
    entries.push({ level: block.level, text, bookmark });
    bookmarkOf.set(index, bookmark);
  }
  return { entries, bookmarkOf };
}

export function tocEntries(blocks: ManuscriptBlock[]): TocEntry[] {
  return tocEntriesWithBookmarks(blocks).entries.map(({ level, text }) => ({ level, text }));
}

/** 正文里带字的那几种块（用于「第 N 段」定位与引用改写）。 */
export function blockText(block: ManuscriptBlock): string | null {
  return 'text' in block ? block.text : null;
}

/**
 * 大纲条目 id → 一级章号：`8.3`/`8` → 8，`8.3.1` → 8；`A`/`blk-8`/空 → null。
 * 阅读态与导出都靠它把「这一节」归到「第几章」——图号按章数。
 */
export function topLevelChapterNumber(id: string | undefined | null): number | null {
  const match = /^\s*(\d+)(?:\s*[.．]\s*\d+)*\s*$/.exec(String(id ?? ''));
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isInteger(value) && value > 0 ? value : null;
}
