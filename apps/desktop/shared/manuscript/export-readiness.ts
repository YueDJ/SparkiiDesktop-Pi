/**
 * 成品就绪度：**未完成态**的三类阻断项 + 待人工替换清单（P0-4 的裁定，单一实现）。
 *
 * owner 2026-12-03 口径：
 *  - **素材占位图允许存在**（导出后人工替换，不强制），但导出完成时必须给
 *    「共 N 处素材待人工替换」清单（弹窗 + 可复制 + 主界面一行摘要）；
 *  - **必须拦导出并列清单**的三类：① 裸 `pending:` 字面量（语法泄漏）② 目录/域无结果
 *    （页码空）③ 空章节（有章标题、正文为空）。这三类与既有的 `FIGURE_UNRESOLVED`
 *    走**同一套闸门**（`compileDocx` 返回 `ok:false` + 可复制清单，主进程落 `denied` 审计），
 *    不另开一套口径。
 *
 * 纯函数、无 I/O：编译期（docx-compile-service）与界面体检（manuscript-health）共用同一份判据。
 */
import { chapterHeadingText } from './heading-text.js';
import type { CaptionNumbering } from './numbering.js';
import { blockText, type ManuscriptBlock } from './parse.js';
import type { TocPageTarget } from './toc-pages.js';

/** 三类未完成态（P0-4 的裁定，顺序固定：先语法泄漏，再页码，再空章）。 */
export type IncompleteCode = 'PENDING_LITERAL' | 'TOC_UNRESOLVED' | 'EMPTY_CHAPTER';

export interface IncompleteItem {
  code: IncompleteCode;
  /** 一行标题（哪一章/哪一张图）。 */
  label: string;
  /** 位置（`第 3 章` / `第 7 段` / `目录`）。 */
  where: string;
  /** 为什么拦：给人看的一句话。 */
  reason: string;
}

/** 一处待人工替换的素材（占位图 / 表格待填列 / 封面字段）。 */
export interface PendingMaterialItem {
  code: 'FIGURE_PLACEHOLDER' | 'TABLE_PLACEHOLDER' | 'COVER_FIELD';
  /** 素材名 / 字段名（写进清单的那句话）。 */
  label: string;
  /** 在哪儿（`第 3 章` / `封面`）。 */
  where: string;
  /** 建议规格（占位图有，封面字段没有）。 */
  hint?: string;
}

export interface ExportReadinessInput {
  blocks: ManuscriptBlock[];
  /** 引用改写后的正文（`resolved.text`）；没有就按原文扫。 */
  textOf?: (index: number) => string | undefined;
  numbering: CaptionNumbering;
  /** bookmark → 页码（导出期量出来/算出来的静态页码）。 */
  tocPages?: ReadonlyMap<string, number> | Record<string, number>;
  /**
   * 测量轮：页码还没算出来。此时不判「目录页码为空」——
   * 第一轮编译就是为了拿一份可转 PDF 的稿子，第二轮才回填页码。
   */
  measuring?: boolean;
  /**
   * 交付模式：未完成态三类全部要拦（裸 pending: / 目录页码空 / 空章）。
   * 导出链路（`ipc.ts`）开这个开关；测试/预览这类草稿编译不开——草稿不交出去。
   */
  deliverable?: boolean;
  /** 界面上被跳过、根本没进编译的空章节名（`buildExportChapters` 的 EMPTY_CHAPTER）。 */
  emptyChapters?: string[];
  /** 目录定位条目（缺省由 `tocTargets()` 算）；编译器把同一份传进来，两边不可能各算一遍。 */
  targets?: TocPageTarget[];
  /** 一级标题的显示文本（含章号）；缺省用 `chapterHeadingText(block.chapter, text)`。 */
  headingTextOf?: (block: Extract<ManuscriptBlock, { kind: 'heading' }>) => string;
}

/** 章名字典：chapter → 显示文本（`第 3 章 供应商资格与资信证明`）。 */
export function chapterHeadingMap(
  blocks: ManuscriptBlock[],
  headingTextOf?: (block: Extract<ManuscriptBlock, { kind: 'heading' }>) => string,
): Map<number, string> {
  const map = new Map<number, string>();
  for (const block of blocks) {
    if (block.kind !== 'heading' || block.level !== 1) continue;
    if (map.has(block.chapter)) continue;
    map.set(block.chapter, headingTextOf ? headingTextOf(block) : chapterHeadingText(block.chapter, block.text));
  }
  return map;
}

/** 裸 `pending:`（语法泄漏）：正文/表格/题注里都不许有，封面字段走占位框不在此列。 */
const PENDING_LITERAL = /pending:/i;

function excerptOf(text: string, at: number): string {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  const chars = [...flat];
  if (chars.length <= 40) return flat;
  const start = Math.max(0, Math.min(at, chars.length - 40));
  return `${start > 0 ? '…' : ''}${chars.slice(start, start + 39).join('')}…`;
}

/**
 * ① 裸 `pending:` 字面量：正文段落/列表/引用/表注/表格单元格/题注文字。
 * 图片块里的 `pending:名称` 是正当占位语法（导出前换成占位图），不算泄漏。
 */
export function pendingLiteralItems(input: ExportReadinessInput): IncompleteItem[] {
  const { blocks, numbering, textOf } = input;
  const chapters = chapterHeadingMap(blocks, input.headingTextOf);
  const items: IncompleteItem[] = [];
  for (const [index, block] of blocks.entries()) {
    const where = chapterTitleOf(block.chapter, chapters);
    if (block.kind === 'table') {
      const cells = [block.header, ...block.rows].flat();
      for (const cell of cells) {
        const hit = PENDING_LITERAL.exec(cell);
        if (!hit) continue;
        items.push({
          code: 'PENDING_LITERAL',
          label: `表 ${block.chapter}-${numbering.blockCaption.get(index)?.seq ?? '?'}`,
          where,
          reason: `表格单元格里有裸 pending: 字面量（${excerptOf(cell, hit.index)}）`,
        });
        break;
      }
      continue;
    }
    if (block.kind === 'image') {
      // 题注（图名）也会印在纸上：图名里带 pending: 同样是泄漏。
      const caption = numbering.blockCaption.get(index)?.text ?? block.alt;
      const hit = PENDING_LITERAL.exec(caption);
      if (!hit) continue;
      items.push({
        code: 'PENDING_LITERAL',
        label: numbering.blockCaption.get(index)?.label ?? '图片',
        where,
        reason: `图题里有裸 pending: 字面量（${excerptOf(caption, hit.index)}）`,
      });
      continue;
    }
    const raw = textOf ? (textOf(index) ?? blockText(block) ?? '') : (blockText(block) ?? '');
    const hit = PENDING_LITERAL.exec(raw);
    if (!hit) continue;
    items.push({
      code: 'PENDING_LITERAL',
      label: block.kind === 'heading' ? raw.trim() : `第 ${index + 1} 段`,
      where,
      reason: `正文里有裸 pending: 字面量（${excerptOf(raw, hit.index)}）`,
    });
  }
  return items;
}

/** ② 目录/域无结果：目录里的每一行都必须有算出来的页码。 */
export function tocUnresolvedItems(
  targets: TocPageTarget[],
  pages: ReadonlyMap<string, number> | Record<string, number> | undefined,
  opts: { measuring?: boolean; deliverable?: boolean } = {},
): IncompleteItem[] {
  // 测量轮（第一次编译，只为量页）不判页码；非交付模式（测试/预览）也不判。
  if (opts.measuring || !opts.deliverable) return [];
  if (!pages) {
    return [{
      code: 'TOC_UNRESOLVED',
      label: '目录',
      where: '目录',
      reason: '目录页码没有算出来（导出前没量到分页），交出去就是 123 行点线后空白',
    }];
  }
  const pageOf = (key: string): number | undefined => {
    const asMap = pages as ReadonlyMap<string, number>;
    if (typeof asMap.get === 'function') return asMap.get(key);
    return (pages as Record<string, number>)[key];
  };
  const items: IncompleteItem[] = [];
  for (const target of targets) {
    if (Number.isInteger(pageOf(target.key))) continue;
    items.push({
      code: 'TOC_UNRESOLVED',
      label: target.text,
      where: '目录',
      reason: '目录条目没有页码：这一行在正文里没定位到（标题/图题文字与成品不一致）',
    });
  }
  return items;
}

/** ③ 空章节：一级标题下面一个字都没有（含界面上被跳过的空章）。 */
export function emptyChapterItems(input: ExportReadinessInput): IncompleteItem[] {
  const { blocks } = input;
  const chapters = chapterHeadingMap(blocks, input.headingTextOf);
  const items: IncompleteItem[] = [];
  let current: { chapter: number; title: string; hasBody: boolean } | null = null;
  const flush = () => {
    if (current && !current.hasBody) {
      items.push({
        code: 'EMPTY_CHAPTER',
        label: current.title,
        where: current.title,
        reason: '有章标题、正文为空：印出来是一张只有一行黑体字的空页',
      });
    }
    current = null;
  };
  for (const block of blocks) {
    if (block.kind === 'heading' && block.level === 1) {
      flush();
      const title = chapters.get(block.chapter) ?? chapterHeadingText(block.chapter, block.text);
      current = { chapter: block.chapter, title, hasBody: false };
      continue;
    }
    if (!current) continue;
    if (block.kind === 'heading') continue;
    // 任何一个非标题块（正文/表/图/表注）都算「有正文」。
    current.hasBody = true;
  }
  flush();
  for (const title of input.emptyChapters ?? []) {
    const clean = String(title ?? '').trim();
    if (!clean) continue;
    items.push({
      code: 'EMPTY_CHAPTER',
      label: clean,
      where: clean,
      reason: '有章标题、正文为空：导出时被跳过，交出去就是漏了一章',
    });
  }
  return items;
}

/**
 * 三类未完成态合并（导出闸门的唯一判据）。
 *
 * 顺序固定：裸 `pending:` → 目录页码 → 空章节；同类内按正文顺序。
 */
export function incompleteStateItems(input: ExportReadinessInput): IncompleteItem[] {
  // 闸门只在**交付模式**生效：草稿编译（测试/预览）不拦，但也不会宣称「可交付」。
  if (!input.deliverable) return [];
  return [
    ...pendingLiteralItems(input),
    ...tocUnresolvedItems(input.targets ?? tocTargets(input), input.tocPages, {
      ...(input.measuring ? { measuring: true } : {}),
      deliverable: true,
    }),
    ...emptyChapterItems(input),
  ];
}

/**
 * 目录/图目录/表目录要定位的条目，**按正文出现顺序**（标题与图/表题混排）：
 * 测量器是按页顺序向后找的，条目顺序必须是文档顺序。
 */
export function tocTargets(input: ExportReadinessInput): TocPageTarget[] {
  const { blocks, numbering } = input;
  const targets: TocPageTarget[] = [];
  // 标题 bookmark 的口径与 `tocEntriesWithBookmarks()` 一致：只数标题（`_toc_<序>`）。
  let headingCount = 0;
  for (const [index, block] of blocks.entries()) {
    if (block.kind === 'heading') {
      const text = input.headingTextOf
        ? input.headingTextOf(block)
        : block.level === 1 ? chapterHeadingText(block.chapter, block.text) : block.text;
      const clean = String(text ?? '').trim();
      if (!clean) continue;
      headingCount += 1;
      targets.push({ key: `_toc_${headingCount}`, text: clean });
      continue;
    }
    const caption = numbering.blockCaption.get(index);
    if (!caption) continue;
    const line = [caption.label, caption.text].filter(Boolean).join(' ');
    targets.push({ key: caption.bookmark, text: line });
  }
  return targets;
}

function chapterTitleOf(chapter: number, chapters: Map<number, string>): string {
  return chapters.get(chapter) ?? `第 ${chapter} 章`;
}

/**
 * 需要显式占位的金额/税率型列（P2-4）：表 1-2 报价表的三列金额全空——
 * 留空在纸上看起来像「漏填」，模板占位必须是显式的 `________`，并进待替换清单。
 */
export const TABLE_AMOUNT_HEADER = /(?:金额|税率|单价|合价|总价)/;

/** 表格里哪些列属于「金额型且有空单元格」——返回列下标（空数组 = 不需要占位）。 */
export function pendingTableColumns(header: string[], rows: string[][]): number[] {
  const columns: number[] = [];
  for (let col = 0; col < header.length; col += 1) {
    if (!TABLE_AMOUNT_HEADER.test(header[col] ?? '')) continue;
    const hasEmpty = rows.some((row) => {
      const value = String(row[col] ?? '').trim();
      return value === '';
    });
    if (hasEmpty) columns.push(col);
  }
  return columns;
}

/** 待人工替换清单：占位图（每个图块一处）+ 表格待填列 + 封面字段。 */
export function pendingMaterials(
  input: ExportReadinessInput,
  coverFields: string[],
): PendingMaterialItem[] {
  const { blocks, numbering } = input;
  const chapters = chapterHeadingMap(blocks, input.headingTextOf);
  const items: PendingMaterialItem[] = [];
  for (const [index, block] of blocks.entries()) {
    if (block.kind !== 'image') continue;
    // 引用名是 `pending-*` 就是素材占位（名称权威：`shared/figures/figure-placeholder.ts`）。
    const ref = String(block.ref ?? '').replace(/\\/g, '/').split('/').pop() ?? '';
    if (!ref.startsWith('pending-')) continue;
    const caption = numbering.blockCaption.get(index);
    items.push({
      code: 'FIGURE_PLACEHOLDER',
      label: caption?.text || block.alt || ref.replace(/\.png$/i, ''),
      where: chapterTitleOf(block.chapter, chapters),
      hint: 'A4 扫描件，300dpi',
    });
  }
  for (const [index, block] of blocks.entries()) {
    if (block.kind !== 'table') continue;
    const columns = pendingTableColumns(block.header, block.rows);
    if (columns.length === 0) continue;
    const caption = numbering.blockCaption.get(index);
    const fields = columns
      .map((col) => openlessHeaderOf(block.header[col] ?? ''))
      .filter(Boolean)
      .join('/');
    items.push({
      code: 'TABLE_PLACEHOLDER',
      label: `${caption ? `${caption.label} ${caption.text}` : '表格'}（${fields}列待填）`,
      where: chapterTitleOf(block.chapter, chapters),
      hint: '按报价表逐项填写，页面上已用 ________ 显式占位',
    });
  }
  for (const field of coverFields) {
    items.push({ code: 'COVER_FIELD', label: field, where: '封面' });
  }
  return items;
}

/** 列名去掉括号里的单位：`不含税金额（元）` → `不含税金额`。 */
function openlessHeaderOf(header: string): string {
  return String(header ?? '').replace(/[（(].*?[）)]\s*$/, '').trim();
}

/** 清单的一行话（弹窗 / 复制 / 主界面摘要共用同一句）。 */
export function pendingMaterialsSummary(items: PendingMaterialItem[]): string {
  const figures = items.filter((item) => item.code === 'FIGURE_PLACEHOLDER').length;
  const tables = items.filter((item) => item.code === 'TABLE_PLACEHOLDER').length;
  const cover = items.filter((item) => item.code === 'COVER_FIELD').length;
  if (items.length === 0) return '共 0 处素材待人工替换';
  const parts = [
    figures > 0 ? `占位图 ${figures} 处` : '',
    tables > 0 ? `表格字段 ${tables} 处` : '',
    cover > 0 ? `封面字段 ${cover} 处` : '',
  ]
    .filter(Boolean)
    .join(' + ');
  return `共 ${items.length} 处素材待人工替换（${parts}）`;
}

/** 清单的可复制正文（每行：哪一处、在哪儿、怎么补）。 */
export function pendingMaterialsPayload(items: PendingMaterialItem[]): string {
  return items
    .map((item, index) => {
      const kind = item.code === 'COVER_FIELD'
        ? '封面字段'
        : item.code === 'TABLE_PLACEHOLDER' ? '表格待填' : '素材占位图';
      const hint = item.hint ? ` · 建议 ${item.hint}` : '';
      return `${index + 1}. [${kind}] 《${item.where}》 ${item.label}${hint}`;
    })
    .join('\n');
}
