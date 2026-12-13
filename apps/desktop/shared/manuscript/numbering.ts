/**
 * 图号/表号的**唯一**分配处（设计 §5 第 4 行）：从 `docx-compile-service` 移进来，
 * 阅读态与导出共用同一张表。
 *
 * 口径（I4）：图号只依赖「章号 + 块序 + 图块存在」，**不随字节成败漂移**：
 *  - 缺第 2 张图时，第 3 张仍是 `图 5-3`（缺图不占号是旧契约，P2 推翻）；
 *  - 缺字节由交付闸门在导出时拦下并列出清单，不由编号层静默短路。
 *
 * 所以这里**没有** `imageExists` 选项：它是「两套口径」的入口（B7 的旧契约）。
 */
import type { ManuscriptBlock } from './parse.js';
import { figureKey } from './refs.js';

/** 一张图/一张表在本次解析里得到的号。 */
export interface CaptionEntry {
  /** 编号，如 `图 1-2`。 */
  label: string;
  /** 题注文字：图的 `alt` / 表的 `表：` 后面那句话（没有就是空串）。 */
  text: string;
  /** 题注段落的 bookmark 名（PAGEREF 的目标；≤ 40 字符、不带空格）。 */
  bookmark: string;
  chapter: number;
  seq: number;
  /** 正文 `{{fig:name}}` / `{{tab:name}}` 的查找键。 */
  name: string;
  /** 图片块的文件引用（`figures/x.png`）；表格为空串。 */
  ref?: string;
}

/** 编号结果：顺序与正文一致，`blockCaption` 让渲染器按块下标找到自己的号。 */
export interface CaptionNumbering {
  figures: CaptionEntry[];
  tables: CaptionEntry[];
  blockCaption: Map<number, CaptionEntry>;
}

/**
 * 给每个图片块/表格块分配 `图 {章}-{序}` / `表 {章}-{序}`。
 *
 * 章 = 块所属 section 的章号（`block.chapter`），序 = 该章内图/表各自从 1 开始。
 * **每个图块都占号**：没有字节的图也在表里（交付闸门靠这张表点名）。
 */
export function numberCaptions(blocks: ManuscriptBlock[]): CaptionNumbering {
  const counters = new Map<number, { fig: number; tab: number }>();
  const counterOf = (chapter: number) => {
    let counter = counters.get(chapter);
    if (!counter) {
      counter = { fig: 0, tab: 0 };
      counters.set(chapter, counter);
    }
    return counter;
  };
  const figures: CaptionEntry[] = [];
  const tables: CaptionEntry[] = [];
  const blockCaption = new Map<number, CaptionEntry>();
  for (const [index, block] of blocks.entries()) {
    if (block.kind === 'image') {
      const counter = counterOf(block.chapter);
      counter.fig += 1;
      const entry: CaptionEntry = {
        label: `图 ${block.chapter}-${counter.fig}`,
        text: block.alt.trim(),
        bookmark: `_fig_${block.chapter}_${counter.fig}`,
        chapter: block.chapter,
        seq: counter.fig,
        name: figureKey(block.ref),
        ref: block.ref,
      };
      figures.push(entry);
      blockCaption.set(index, entry);
      continue;
    }
    if (block.kind === 'table') {
      const counter = counterOf(block.chapter);
      counter.tab += 1;
      const entry: CaptionEntry = {
        label: `表 ${block.chapter}-${counter.tab}`,
        text: block.caption.trim(),
        bookmark: `_tab_${block.chapter}_${counter.tab}`,
        chapter: block.chapter,
        seq: counter.tab,
        name: block.caption.trim(),
      };
      tables.push(entry);
      blockCaption.set(index, entry);
    }
  }
  return { figures, tables, blockCaption };
}

/** 编号表的对外形状（阅读态/导出/体检拿同一份；不再各算一遍）。 */
export function labelsOf(numbering: CaptionNumbering): {
  figures: Array<{ name: string; label: string }>;
  tables: Array<{ name: string; label: string }>;
} {
  return {
    figures: numbering.figures.map(({ name, label }) => ({ name, label })),
    tables: numbering.tables.map(({ name, label }) => ({ name, label })),
  };
}
