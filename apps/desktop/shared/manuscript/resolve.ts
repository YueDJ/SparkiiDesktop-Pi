/**
 * 结构解析 = 「正文 → 块 + 图号/表号 + 字面编号」的**唯一**派生（设计 §3 / B1 / I3）。
 *
 * `resolveStructure(chapters)` **只吃正文版本**：
 *  - 不认识 PNG、不认识 spec、不认识管线任务；资产状态由 `deriveFigureState` 单独算；
 *  - 断言：改一张 PNG ⇒ `resolveStructure` 调用计数 0（§9-②）。
 *
 * 阅读态与导出都调它：导出拿到 blocks+numbering 去排 DOCX 段落，阅读态拿到同一张
 * label 表把 `{{fig:x}}` / `{{tab:x}}` 换成「图 5-1」。两边不存在第二套编号。
 */
import type { ManuscriptBlock, ManuscriptChapter } from './parse.js';
import { blockText, parseManuscript } from './parse.js';
import { numberCaptions, type CaptionEntry, type CaptionNumbering } from './numbering.js';
import { LITERAL_LABEL, REF_PLACEHOLDER, figureKey } from './refs.js';
import { sha256Hex } from './hash.js';

/** 结构里的一个图（图号是纯派生物，不随字节成败漂移）。 */
export interface StructureFigure {
  name: string;
  label: string;
  chapter: number;
  seq: number;
  blockIndex: number;
  /** 图片块的文件引用（`figures/x.png`）。 */
  ref: string;
  /** 题注文字（图片 alt）。 */
  text: string;
}

/** 结构里的一个表。 */
export interface StructureTable {
  name: string;
  label: string;
  chapter: number;
  seq: number;
  blockIndex: number;
  text: string;
}

/** 正文里已经写死的字面编号（体检用它报「与重排后的编号对不上」）。 */
export interface StructureLiteral {
  /** `图 1-2` / `表 3-1`（已归一空格与半角横线）。 */
  text: string;
  blockIndex: number;
  chapter: number;
}

/** 标题位置（与 `chapter-heads.ts` 的章头口径对照用）。 */
export interface StructureHead {
  blockIndex: number;
  level: 1 | 2 | 3 | 4;
  title: string;
}

export interface ManuscriptStructure {
  /** `sha256(所有章节 markdown + 章号)`：正文一变就变，资产变化不影响它。 */
  structureVersion: string;
  blocks: ManuscriptBlock[];
  figures: StructureFigure[];
  tables: StructureTable[];
  literals: StructureLiteral[];
  heads: StructureHead[];
  numbering: CaptionNumbering;
}

/**
 * 正文 → 结构。**不接收任何资产/位图状态**（评审 B1）：调用方就算有 PNG 也传不进来，
 * 「图号随成败漂移」在类型层面就不成立。
 */
export function resolveStructure(chapters: ManuscriptChapter[]): ManuscriptStructure {
  const safe = (chapters ?? []).map((chapter) => ({
    file: String(chapter.file ?? ''),
    title: String(chapter.title ?? ''),
    number: Number.isInteger(chapter.number) ? Number(chapter.number) : undefined,
    markdown: String(chapter.markdown ?? ''),
  }));
  const blocks = parseManuscript(safe);
  const numbering = numberCaptions(blocks);
  const figures: StructureFigure[] = numbering.figures.map((entry) => ({
    name: entry.name,
    label: entry.label,
    chapter: entry.chapter,
    seq: entry.seq,
    blockIndex: indexOfCaption(numbering, entry),
    ref: entry.ref ?? '',
    text: entry.text,
  }));
  const tables: StructureTable[] = numbering.tables.map((entry) => ({
    name: entry.name,
    label: entry.label,
    chapter: entry.chapter,
    seq: entry.seq,
    blockIndex: indexOfCaption(numbering, entry),
    text: entry.text,
  }));
  const literals: StructureLiteral[] = [];
  const heads: StructureHead[] = [];
  for (const [blockIndex, block] of blocks.entries()) {
    if (block.kind === 'heading') {
      const title = block.text.trim();
      if (title) heads.push({ blockIndex, level: block.level, title });
    }
    const text = blockText(block);
    if (text === null) continue;
    // 占位符先摘掉：我们自己换上去的新号不能被当成「作者写死的号」。
    const scan = text.replace(REF_PLACEHOLDER, '');
    for (const match of scan.matchAll(LITERAL_LABEL)) {
      literals.push({
        text: `${match[1]} ${match[2]}-${match[3]}`,
        blockIndex,
        chapter: block.chapter,
      });
    }
  }
  return {
    structureVersion: structureVersionOf(safe),
    blocks,
    figures,
    tables,
    literals,
    heads,
    numbering,
  };
}

function indexOfCaption(numbering: CaptionNumbering, entry: CaptionEntry): number {
  for (const [index, caption] of numbering.blockCaption) {
    if (caption === entry) return index;
  }
  return -1;
}

/** 结构版本：只由正文（文件/标题/章号/正文）决定，与任何资产字节无关。 */
export function structureVersionOf(chapters: ManuscriptChapter[]): string {
  const payload = (chapters ?? [])
    .map((chapter) => [
      String(chapter.file ?? ''),
      String(chapter.title ?? ''),
      Number.isInteger(chapter.number) ? String(chapter.number) : '',
      String(chapter.markdown ?? ''),
    ].join('\u0000'))
    .join('\u0001');
  return sha256Hex(payload);
}

// ── 引用改写 ────────────────────────────────────────────────────────────────

/** 一次建表、多次改写（阅读态按块渲染时用）。 */
export interface ReferenceLookup {
  figuresByName: Map<string, CaptionEntry>;
  tablesByName: Map<string, CaptionEntry>;
  validLabels: Set<string>;
}

export function createReferenceLookup(numbering: CaptionNumbering): ReferenceLookup {
  const figuresByName = new Map<string, CaptionEntry>();
  for (const entry of numbering.figures) {
    if (entry.name && !figuresByName.has(entry.name)) figuresByName.set(entry.name, entry);
  }
  const tablesByName = new Map<string, CaptionEntry>();
  for (const entry of numbering.tables) {
    if (entry.name && !tablesByName.has(entry.name)) tablesByName.set(entry.name, entry);
  }
  return {
    figuresByName,
    tablesByName,
    validLabels: new Set([
      ...numbering.figures.map((entry) => entry.label),
      ...numbering.tables.map((entry) => entry.label),
    ]),
  };
}

export interface ReferenceResolveOptions {
  /** 没有可交付字节的图名：标签后缀「（未出图）」（阅读态用；导出走闸门）。 */
  unresolved?: ReadonlySet<string>;
  /** 找不到对应图/表的引用换成什么（默认 `图 ?` / `表 ?`）。 */
  missingLabel?: (kind: 'fig' | 'tab', name: string) => string;
}

/** 找出引用对应的编号条目；名称两种写法（带不带扩展名）都认。 */
export function captionFor(
  lookup: ReferenceLookup,
  kind: 'fig' | 'tab',
  name: string,
): CaptionEntry | undefined {
  return kind === 'fig'
    ? lookup.figuresByName.get(figureKey(name)) ?? lookup.figuresByName.get(name)
    : lookup.tablesByName.get(name);
}

/**
 * 把一个字符串里的 `{{fig:x}}` / `{{tab:x}}` 换成编号（纯展示/导出前改写）。
 * 阅读态与导出**都**走这一个实现：两边各写一遍 replace，迟早一边漏掉一种写法。
 */
export function applyReferenceLabels(
  text: string,
  lookup: ReferenceLookup,
  opts: ReferenceResolveOptions = {},
): string {
  return String(text ?? '').replace(REF_PLACEHOLDER, (_match, kind: string, rawName: string) => {
    const name = rawName.trim();
    const entry = captionFor(lookup, kind === 'fig' ? 'fig' : 'tab', name);
    if (!entry) {
      const label = kind === 'fig' ? '图' : '表';
      return opts.missingLabel ? opts.missingLabel(kind as 'fig' | 'tab', name) : `${label} ?`;
    }
    const suffix = kind === 'fig' && opts.unresolved?.has(entry.name) ? '（未出图）' : '';
    return `${entry.label}${suffix}`;
  });
}

/**
 * 正文引用改写 + 两条体检（从 docx 服务移进来，阅读态/导出共用）：
 *  1. `{{fig:name}}` / `{{tab:name}}` 找不到对应的图/表 → 落成 `图 ?` 并告警；
 *  2. 正文里已经写死的 `图 1-2` / `表 3-1` 与本次重排后的编号对不上 → 告警。
 *
 * 两条都**不阻断导出**（缺字节才拦，见交付闸门）。
 */
export function resolveReferences(
  blocks: ManuscriptBlock[],
  numbering: CaptionNumbering,
): { text: Map<number, string>; warnings: string[] } {
  const lookup = createReferenceLookup(numbering);
  const text = new Map<number, string>();
  const warnings: string[] = [];
  let ordinal = 0;
  for (const [index, block] of blocks.entries()) {
    const raw = blockText(block);
    if (raw === null) continue;
    ordinal += 1;
    const literalScan = raw.replace(REF_PLACEHOLDER, '');
    const replaced = applyReferenceLabels(raw, lookup, {
      missingLabel: (kind, name) => {
        const label = kind === 'fig' ? '图' : '表';
        warnings.push(`正文引用了不存在的${label} ${name}（第 ${ordinal} 段）`);
        return `${label} ?`;
      },
    });
    for (const match of literalScan.matchAll(LITERAL_LABEL)) {
      const label = `${match[1]} ${match[2]}-${match[3]}`;
      if (!lookup.validLabels.has(label)) {
        warnings.push(`正文里的字面编号 ${label} 与本次重排后的编号对不上（第 ${ordinal} 段）`);
      }
    }
    text.set(index, replaced);
  }
  return { text, warnings };
}

// ── 交付闸门：缺字节的图块（唯一判据） ─────────────────────────────────────

/** 一张「有图块、没字节」的图：导出闸门与体检都按这一条判。 */
export interface UnresolvedFigure {
  /** `{{fig:}}` 的查找键（图片文件名去扩展名）。 */
  name: string;
  /** 图片块的文件引用（`figures/x.png`）。 */
  ref: string;
  /** 它占的号（`图 7-2`）。 */
  label: string;
  chapter: number;
  /** 结构里的块下标（体检定位到章/行用）。 */
  blockIndex: number;
  /** 人话原因：为什么没有字节。 */
  reason: string;
}

/**
 * 缺字节的图块清单 —— **导出闸门与 `FIGURE_UNRESOLVED` 体检的唯一判据**。
 *
 * `hasBytes` 由调用方给（导出 = 本次真正嵌进去的字节表；体检 = 管线状态里的
 * `reference`）。判据本身只有一条：图块在结构里占号，但没有可交付字节。
 * 编号**不跳过**它（缺图不占号的旧契约已推翻）。
 */
export function unresolvedFigureBlocks(
  blocks: ManuscriptBlock[],
  numbering: CaptionNumbering,
  hasBytes: (entry: CaptionEntry) => boolean,
  reasonOf: (entry: CaptionEntry) => string = () => '没有可用的图片字节（PNG 缺失或还没出图）',
): UnresolvedFigure[] {
  const out: UnresolvedFigure[] = [];
  for (const [blockIndex, block] of blocks.entries()) {
    if (block.kind !== 'image') continue;
    const entry = numbering.blockCaption.get(blockIndex);
    if (!entry) continue;
    if (hasBytes(entry)) continue;
    out.push({
      name: entry.name,
      ref: block.ref,
      label: entry.label,
      chapter: entry.chapter,
      blockIndex,
      reason: reasonOf(entry),
    });
  }
  return out;
}
