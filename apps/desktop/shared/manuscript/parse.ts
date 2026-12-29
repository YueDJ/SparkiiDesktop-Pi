/**
 * 正文解析的**唯一**入口（设计 §5 第 9/10 行、附录 A/C5）。
 *
 * 三层，别混：
 *  1. **块边界**（`parseBlocks` / `serializeBlocks` / `isBlockAnchorLine` /
 *     `firstBlockAnchorIndex`）：`<!-- block:blk-8-5 -->` 这类锚点的位置与写法。
 *     三个消费者（`block-merge` / `block-ownership` / 渲染层）都吃这一份，不再
 *     各写一条正则。锚点语法**一个字节都不许改**：id 是块归属与三方合并的身份。
 *  2. **章头**（`chapterLevel` / `matchHeadingLine` / `plainChapterTitle` /
 *     `stripRepeatedChapterHeading`）：这一行是不是标题、标题的素文怎么算。
 *     阅读态章头与导出共用；两边各写一遍就会出现「屏幕认了、导出没认」。
 *  3. **语义块**（`parseManuscript`）：Markdown 子集 → 标题/段落/图/表/列表。
 *     导出渲染器与阅读态共用它（阅读态只多一步「引用换号」）。
 *
 * 纯函数、无 I/O、不认识资产状态（B1）。
 */
import {
  IMAGE_BLOCK_LINE,
  TABLE_NOTE_LINE,
} from './refs.js';
import { normalizeTypography } from './typography.js';
import {
  normalizeTableContainer,
  parseTableBlock,
  parseTableCaption,
  scanMarkdownTables,
  type TableDiagnostic,
} from './table.js';

export {
  inferAlign,
  mergeCells,
  mergeSplitTableBlocks,
  normalizeTableContainer,
  normalizeManuscriptTables,
  normalizeTableMarkdown,
  parseTableBlock,
  parseTableFromLines,
  parseTableCaption,
  scanMarkdownTables,
  splitTableRow,
  splitTableSegments,
  stripPipeSyntax,
} from './table.js';
export type {
  CellAlign,
  DegradedPipeBlock,
  MarkdownTableScan,
  MergeCell,
  MergedTable,
  RenderSegment,
  ScannedTable,
  TableBlock,
  TableDiagnostic,
  TableDiagnosticCode,
  TableMerge,
  TableModel,
} from './table.js';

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

/**
 * 锚点语法（**字节级契约**）：`<!-- block:blk-8-5 -->`。
 * 下面三个正则全部由这个片段拼出来——改语法是改块身份，只允许在这里改一次。
 */
const ANCHOR_PATTERN = String.raw`<!--\s*block:([^\s>]+)\s*-->`;
const BLOCK_ANCHOR = new RegExp(ANCHOR_PATTERN, 'g');
const BLOCK_ANCHOR_LINE = new RegExp(`^[ \\t]*${ANCHOR_PATTERN}[ \\t]*$`);
const BLOCK_ANCHOR_ANY = new RegExp(ANCHOR_PATTERN);

/** 一整行就是一个块锚点（不认行内出现：正文里提到锚点写法不是锚点）。 */
export function isBlockAnchorLine(line: string): boolean {
  return BLOCK_ANCHOR_LINE.test(String(line ?? ''));
}

/** 文本里第一个块锚点的起始下标（没有返回 -1）。补丁尾巴从这里切。 */
export function firstBlockAnchorIndex(text: string): number {
  const match = BLOCK_ANCHOR_ANY.exec(String(text ?? ''));
  return match ? match.index : -1;
}

/**
 * 一整行只是结构标记（块锚点或 HTML 注释），不是正文。
 * 「这一章有没有内容」类判定（新章/空章/空正文）全用这一份：三处各写一遍
 * `/^<!--.*-->$/` 时，缩进过的锚点会有一处认不出。
 */
export function isStructuralLine(line: string): boolean {
  const text = String(line ?? '').trim();
  if (!text) return false;
  return isBlockAnchorLine(text) || (text.startsWith('<!--') && text.endsWith('-->'));
}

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
  const source = normalizeNewlines(text);
  const scan = scanMarkdownTables(source);
  const protectedLines = new Set<number>();
  for (const entry of scan.tables) {
    const start = entry.captionLine ?? entry.startLine;
    for (let line = start; line < entry.endLine; line++) protectedLines.add(line);
  }
  for (const entry of scan.degraded) {
    for (let line = entry.startLine; line < entry.endLine; line++) protectedLines.add(line);
  }
  const lines = source.split('\n');
  const blocks: Array<{ id: string; content: string }> = [];
  let buffer: string[] = [];
  const flush = () => {
    if (!buffer.length) return;
    const content = buffer.join('\n');
    if (content.trim() !== '') blocks.push({ id: idFor(blocks.length), content });
    buffer = [];
  };
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = /^\s{0,3}(```+|~~~+)/.exec(line);
    if (fenceMatch) {
      if (!fence) fence = fenceMatch[1][0].repeat(3);
      else if (line.trimStart().startsWith(fence)) fence = null;
      buffer.push(line);
      continue;
    }
    if (fence) {
      buffer.push(line);
      continue;
    }
    // Old block anchors are boundaries, not content. Inside a table they are
    // stripped (the table stays one block); outside they split blocks and the
    // caller's idFor rewrites them — never nest an old anchor in a new block.
    if (isBlockAnchorLine(line)) {
      if (protectedLines.has(i)) continue;
      flush();
      continue;
    }
    if (!line.trim()) {
      if (protectedLines.has(i)) {
        buffer.push(line);
        continue;
      }
      flush();
      continue;
    }
    buffer.push(line);
  }
  flush();
  return serializeBlocks(blocks);
}

// ── 语义块（Markdown 子集） ────────────────────────────────────────────────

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
  | {
    kind: 'table';
    header: string[];
    align: import('./table.js').CellAlign[];
    rows: string[][];
    caption: string;
    chapter: number;
    /** Shared Table IR diagnostics (auto-repair/degrade/caption) — optional for old callers. */
    diagnostics?: TableDiagnostic[];
    merges?: import('./table.js').TableMerge[];
    sourceLine?: number;
  }
  /**
   * 表下注（规范 C7）：紧跟在表格块下方的那行 `[^表 8-1] 数据来源：…`。
   * `text` 已经是去掉了 `[^…]` 锚与行首「注：」的正文（只印「数据来源：…」）。
   */
  | { kind: 'tableNote'; text: string; chapter: number };

export interface TocEntry {
  level: 1 | 2 | 3 | 4;
  text: string;
}

/** 表题缺省时的兜底标题：取最近的节标题（去掉前面的 1.1 编号），没有就用章标题。 */
function fallbackTableCaption(lastHeading: string, sectionTitle: string): string {
  const source = (lastHeading || sectionTitle).trim();
  const cleaned = source
    .replace(/^\s*(?:第\s*[0-9一二三四五六七八九十百]+\s*章|[0-9]+(?:\.[0-9]+)*)[.、．\s]*/, '')
    .trim();
  return normalizeTypography(cleaned || source || '未命名表格');
}

/** Markdown subset → blocks. Section titles become level-1 headings. */
export function parseManuscript(chapters: ManuscriptChapter[]): ManuscriptBlock[] {
  const blocks: ManuscriptBlock[] = [];
  for (const [sectionIndex, section] of chapters.entries()) {
    // 章号优先用调用方给的一级章号（8.3 → 8），缺省才是章节下标 + 1。
    const given = Number(section.number);
    const chapter = Number.isInteger(given) && given > 0 ? given : sectionIndex + 1;
    const title = normalizeTypography(String(section.title ?? '').trim());
    if (title) blocks.push({ kind: 'heading', level: 1, text: title, chapter });
    let leadBlock = true;
    const lines = normalizeNewlines(String(section.markdown ?? '')).split('\n');
    const tableScan = scanMarkdownTables(String(section.markdown ?? ''));
    const scannedByStart = new Map(tableScan.tables.map((entry) => [entry.startLine, entry]));
    const degradedByStart = new Map(tableScan.degraded.map((entry) => [entry.startLine, entry]));
    /**
     * P1-1：正文里只有 `###` 没有 `##` 时（本项目 10 章 50 节全是 `###`），
     * Markdown 的层级是断的——按「最小可用层级」上提一档：3→2、4→3。
     * 这样二级标题真的落到 Heading2（黑体四号 14pt），而不是与正文同号的 Heading3。
     * 有 `##` 的正常稿子完全不动。
     *
     * 层级判定要**先去掉开头重复的章标题**：阅读态用 `stripRepeatedChapterHeading()`
     * 去掉它再解析，导出态在循环里跳过它；两边若各自按原始行判断，会一个 3 级一个 2 级
     * （2026-12-15 的 parity 测试就是这么炸的）。
     */
    const levelEntries: Array<{ level: number; text: string }> = [];
    let levelFirst = true;
    for (const raw of lines) {
      const text = raw.trim();
      if (!text || text.startsWith('<!--')) continue;
      if (levelFirst && isRepeatedLeadingHeading(text, title)) { levelFirst = false; continue; }
      levelFirst = false;
      const heading = matchHeadingLine(text);
      if (heading) levelEntries.push({ level: heading.level, text: heading.text });
    }
    const levels = levelEntries.map((entry) => entry.level);
    // 只有当 `###` 的编号本身就是「x.y」（二级）时才上提；`### 8.3.1` 是真正的三级，
    // 不能因为稿子里没有 `##` 就把它提成二级（导出章节归并的单测钉住这一条）。
    const numericDepth = (text: string): number => {
      const match = /^\s*(\d+(?:\.\d+)*)/.exec(text);
      return match ? match[1].split('.').length : 0;
    };
    const compactable = levelEntries.filter((entry) => entry.level >= 3);
    const compactHeadings = !levels.includes(2)
      && compactable.length > 0
      && compactable.every((entry) => numericDepth(entry.text) <= entry.level - 1);
    const displayLevel = (level: 1 | 2 | 3 | 4): 1 | 2 | 3 | 4 => {
      if (!compactHeadings) return level;
      return level >= 3 ? ((level - 1) as 1 | 2 | 3 | 4) : level;
    };
    let lastHeading = title;
    let codeFence: string | null = null;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      // 块锚点是结构，不是正文。
      if (line.startsWith('<!--')) continue;
      const fenceMatch = /^(`{3,}|~{3,})/.exec(line);
      if (fenceMatch) {
        const marker = fenceMatch[1][0].repeat(3);
        codeFence = codeFence ? null : marker;
        blocks.push({ kind: 'paragraph', text: normalizeTypography(line), chapter });
        leadBlock = false;
        continue;
      }
      if (codeFence) {
        blocks.push({ kind: 'paragraph', text: normalizeTypography(line), chapter });
        continue;
      }
      // True 4-space indented code lines stay verbatim paragraphs (never
      // bullets/tables/degraded pipe text); list-contained 4-space tables are
      // not marked as code by the shared line-context scan.
      if (tableScan.codeLines[i]) {
        const codeContainer = normalizeTableContainer(lines[i]);
        const codeText = codeContainer.quoted ? codeContainer.content.trim() : line;
        blocks.push({
          kind: codeContainer.quoted ? 'quote' : 'paragraph',
          text: normalizeTypography(codeText),
          chapter,
        });
        leadBlock = false;
        continue;
      }
      const first = leadBlock;
      leadBlock = false;

      const degraded = degradedByStart.get(i);
      if (degraded) {
        const text = degraded.text
          .split('\n')
          .map((part) => normalizeTypography(part))
          .join('\n')
          .trim();
        if (text) {
          blocks.push({
            kind: 'paragraph',
            text,
            chapter,
            diagnostics: degraded.diagnostics,
          } as ManuscriptBlock);
        }
        i = degraded.endLine - 1;
        continue;
      }
      const scanned = scannedByStart.get(i);
      const table = scanned?.table ?? parseTableBlock(lines, i);
      if (table) {
        const previous = blocks[blocks.length - 1];
        let caption = '';
        if (
          previous
          && (previous.kind === 'paragraph' || previous.kind === 'quote' || previous.kind === 'heading')
        ) {
          const parsedCaption = parseTableCaption(previous.text);
          if (parsedCaption) {
            caption = parsedCaption;
            blocks.pop();
          }
        }
        // P1-2：表题必填——源稿漏写 `表：` 时用所在小节标题兜底，绝不让「表 X-Y」空着。
        if (!caption) caption = fallbackTableCaption(lastHeading, title);
        const header = table.header.map((cell) => normalizeTypography(cell));
        const rows = table.rows.map((row) => row.map((cell) => normalizeTypography(cell)));
        const diagnostics: TableDiagnostic[] = [...(scanned?.diagnostics ?? table.diagnostics)];
        const finalDiagnostics = caption && !scanned?.captionLine
          ? diagnostics.filter((item) => item.code !== 'CAPTION_MISSING')
          : diagnostics;
        blocks.push({
          kind: 'table',
          header,
          align: table.align,
          rows,
          caption,
          chapter,
          diagnostics: finalDiagnostics,
          merges: table.merges,
          sourceLine: table.sourceLine ?? i + 1,
        });
        // 表下注：表格块下方紧跟的 `[^表 x-x] 数据来源：…`（中间允许空行）。
        let cursor = table.next;
        while (cursor < lines.length && !lines[cursor].trim()) cursor += 1;
        const note = TABLE_NOTE_LINE.exec(lines[cursor]?.trim() ?? '');
        const noteText = note ? normalizeTypography(note[1].trim().replace(/^注\s*[：:]\s*/, '').trim()) : '';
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
        blocks.push({ kind: 'image', alt: normalizeTypography(img[1]), ref: img[2].trim(), chapter });
        continue;
      }
      const h = matchHeadingLine(line);
      if (h) {
        // 章节文件常以「重复自己的章标题」开头：屏幕上已由章头渲染，导出再打一遍
        // 就是同一行字出现两次。只丢这个开头的重复标题，其余一律不动。
        // 判定与阅读态同一个函数（`plainChapterTitle`），口径不许分叉。
        if (first && isRepeatedLeadingHeading(line, title)) continue;
        const headingText = normalizeTypography(h.text);
        blocks.push({ kind: 'heading', level: displayLevel(h.level), text: headingText, chapter });
        lastHeading = headingText;
        continue;
      }
      const bullet = /^[-*]\s+(.*)$/.exec(line);
      if (bullet) {
        blocks.push({ kind: 'bullet', text: normalizeTypography(bullet[1]), chapter });
        continue;
      }
      // Ordered list: 1. / 1) — rendered as a real Word numbered list.
      const ordered = /^\d{1,2}[.)]\s+(.*)$/.exec(line);
      if (ordered) {
        blocks.push({ kind: 'ordered', text: normalizeTypography(ordered[1]), chapter });
        continue;
      }
      const quote = /^>\s?(.*)$/.exec(line);
      if (quote && quote[1].trim()) {
        blocks.push({ kind: 'quote', text: normalizeTypography(quote[1]), chapter });
        continue;
      }
      blocks.push({ kind: 'paragraph', text: normalizeTypography(line), chapter });
    }
  }
  return blocks;
}

// ── 章头（标题行） ────────────────────────────────────────────────────────

/** 1 for "3", 2 for "3.1", 3 for "3.1.4" — the outline depth of a chapter id. */
export function chapterLevel(chapterId: string): number {
  return Math.max(1, String(chapterId ?? '').split('.').filter(Boolean).length);
}

/**
 * ATX 标题行：`## 5.2 总体架构`（`#` 后必须有空白）。只认行首；`>`/代码块上下文
 * 由调用方自己按行处理（与本模块的其它行级规则一致）。
 */
const HEADING_LINE = /^(#{1,6})[ \t]+(.*)$/;

/** 一行 → 标题；不是标题返回 null。层级夹到 1..4，与 `ManuscriptBlock` 对齐。 */
export function matchHeadingLine(line: string): { level: 1 | 2 | 3 | 4; text: string } | null {
  const match = HEADING_LINE.exec(String(line ?? ''));
  if (!match) return null;
  return { level: Math.min(4, match[1].length) as 1 | 2 | 3 | 4, text: match[2].trim() };
}

/**
 * 标题 / 章名的**素文**：去掉大纲编号（`5.2`、`第5章`、`一、`）与所有空白。
 * 「标题是不是在重复章名」只按它比——比原字符串会被半角点/空格/顿号骗过。
 *
 * 数字口径与老行为逐字一致（`^[0-9]+(\.[0-9]+)*[.、．]?`），只**多认**了 `第…节/条`
 * 与 `一、` 两种中文编号（老章头口径是这三处的并集）。
 */
export function plainChapterTitle(text: string): string {
  return String(text ?? '')
    .replace(/\s+/g, '')
    .replace(/^第[0-9一二三四五六七八九十百]+(?:\.[0-9]+)*[章节条]/, '')
    .replace(/^[0-9]+(?:\.[0-9]+)*[.、．]?/, '')
    .replace(/^[一二三四五六七八九十百]+[、.．]/, '');
}

/** 这一行是不是「只是把章名再说一遍」的标题行（阅读态与导出同一个判断）。 */
export function isRepeatedLeadingHeading(line: string, title: string): boolean {
  const heading = matchHeadingLine(line);
  const wanted = plainChapterTitle(title);
  return Boolean(heading && wanted && plainChapterTitle(heading.text) === wanted);
}

export interface LeadingRepeatedHeading {
  /** 那条标题行的原文（不带行尾换行）。 */
  line: string;
  /** 去掉它（和紧随的一个空行）之后的正文。 */
  rest: string;
}

/**
 * 正文开头的重复章标题。CRLF 先折叠成 LF（唯一允许的字节变化）；第一条非空行
 * 是标题、且素文等于章名素文时返回它，其余一律 null。
 */
export function leadingRepeatedHeading(markdown: string, title: string): LeadingRepeatedHeading | null {
  if (!plainChapterTitle(title)) return null;
  const leading = normalizeNewlines(markdown).replace(/^[ \t]*\n/, '');
  const breakAt = leading.indexOf('\n');
  const line = breakAt < 0 ? leading : leading.slice(0, breakAt);
  if (!isRepeatedLeadingHeading(line, title)) return null;
  const rest = (breakAt < 0 ? '' : leading.slice(breakAt + 1)).replace(/^[ \t]*\n/, '');
  return { line, rest };
}

/**
 * 阅读态口径：重复的章标题让位给页面上已经渲染的章头，别把同一个标题印两遍。
 * 整章只有这条标题时**原样保留**（去掉它会读成"这一章没有内容"）；其余情况逐字
 * 返回去掉标题后的正文（导出口径不同：导出跳过它就行，见 `parseManuscript`）。
 */
export function stripRepeatedChapterHeading(content: string, title: string): string {
  const raw = String(content ?? '');
  const repeated = leadingRepeatedHeading(raw, title);
  if (!repeated) return raw;
  return repeated.rest.trim() ? repeated.rest : raw;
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
