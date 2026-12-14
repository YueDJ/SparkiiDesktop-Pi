/**
 * Generic Markdown + images → DOCX compiler (P1 main-process capability).
 * No business semantics. Parses a deterministic subset of Markdown (headings,
 * paragraphs, bullet lists, tables, images) into a DOCX via the existing `docx`
 * dep, and adds the two things a delivered bid document needs on its own:
 * a table of contents page and page numbers in the footer.
 *
 * Format decisions (see the delivery report for the trade-offs):
 *  - 目录与图目录/表目录同构：`标题 <TAB 点线> <PAGEREF>`，页码是 PAGEREF 域，
 *    标题段落带 `_toc_<序>` bookmark；域没刷新时只是页码空着，文字与点线照常显示。
 *    不用 TOC 域：WPS 12 无视 `w:updateFields`，还得用户手动「更新域」。
 *  - 图题/表题与编号也在导出期静态重排（P1b）：`图 {章}-{序}` / `表 {章}-{序}`，
 *    章 = 章节下标 + 1，序 = 该章内图/表各自从 1 开始。不用 SEQ/REF 域：WPS 12 无视
 *    `w:updateFields`，同一份文件 WPS 导 PDF 仍是旧号（spike 实测）。
 *  - 图目录/表目录用 PAGEREF 域取页码（Word 与 WPS 都会自动刷），不用 TOC 域。
 *  - 表格 `<`/`^` 合并单元格照 `w:gridSpan` / `w:vMerge` 写；vMerge 续行必须补空单元格，
 *    否则列错位。
 *  - Page numbers are real PAGE / NUMPAGES fields. Word repaginates them itself;
 *    WPS may need one 「更新域」 before the total shows up.
 *  - A Markdown table only becomes a `<w:tbl>` when it is a *complete* table
 *    (header row + separator row + rows with matching column counts). Anything
 *    else falls back to plain paragraphs, so a half-written table never loses
 *    text.
 */
import { BODY_WIDTH_PX, BODY_WIDTH_TWIP, TWIP_PER_PX } from '../../../shared/docx-metrics.js';
import { EXPORT_PALETTE } from '../../../shared/figures/figure-palette.js';
import {
  FIGURE_HEIGHT_CAP_PX,
  figureKindOfRef,
  fitFigureSize,
  type FigureKind,
} from '../../../shared/figure-size.js';
import {
  DEFAULT_BID_PROFILE,
  bodyWidthTwipOf,
  type DocxFormatProfile,
} from './docx-format-profile.js';
// 单一解析与编号（P2）：解析/编号/引用改写不再住在导出服务里。
import {
  blockText,
  inferAlign,
  parseManuscript,
  parseTableBlock,
  splitTableRow,
  tocEntries,
  tocEntriesWithBookmarks,
  type CellAlign,
  type ManuscriptBlock,
  type ManuscriptChapter,
  type TocBookmarkEntry,
  type TocEntry,
} from '../../../shared/manuscript/parse.js';
import {
  labelsOf,
  numberCaptions,
  type CaptionEntry,
  type CaptionNumbering,
} from '../../../shared/manuscript/numbering.js';
import {
  resolveReferences,
  resolveStructure,
  unresolvedFigureBlocks,
  type UnresolvedFigure,
} from '../../../shared/manuscript/resolve.js';
import { figureKey } from '../../../shared/manuscript/refs.js';
import { chapterHeadingText } from '../../../shared/manuscript/heading-text.js';
import type { TocPageTarget } from '../../../shared/manuscript/toc-pages.js';
import {
  incompleteStateItems,
  pendingMaterials,
  pendingTableColumns,
  type IncompleteItem,
  type PendingMaterialItem,
} from '../../../shared/manuscript/export-readiness.js';
import { versionOf } from '../artifacts/version.js';

// 既有调用点（测试/界面）仍从本模块 import 这些纯函数：转出去，不复制实现。
export {
  blockText,
  inferAlign,
  labelsOf,
  numberCaptions,
  parseManuscript,
  parseTableBlock,
  resolveReferences,
  splitTableRow,
  tocEntries,
  tocEntriesWithBookmarks,
  figureKey,
};
export type {
  CaptionEntry,
  CaptionNumbering,
  CellAlign,
  IncompleteItem,
  ManuscriptBlock,
  PendingMaterialItem,
  TocBookmarkEntry,
  TocEntry,
  TocPageTarget,
  UnresolvedFigure,
};

export interface CompileImage {
  /** Reference as written in Markdown, e.g. figures/arch-3-2.png */
  ref: string;
  /** PNG bytes */
  data: Buffer;
  /**
   * 图类型（规范第 2 批的档位）：调用方从 `output/figures/<name>.json` 的 `type` 解。
   * 不传就按引用名兜底（`pending-*` → 素材占位，其余 → `unknown` = 不擅自缩）。
   */
  kind?: FigureKind;
  /**
   * 导出时钉住的版本（I8）：调用方在发请求前按 `artifactsVersions` 取到的 sha256 前 16 位。
   * 编译期实际字节的版本与它不符 ⇒ 返回 `VERSION_CHANGED`，**不许**静默用旧/新字节。
   */
  expectedVersion?: string;
}

/** 交给 `compileDocx()` 的一章（= `shared/manuscript` 的正文形状）。 */
export type CompileSection = ManuscriptChapter;

export interface CompileResult {
  ok: boolean;
  docx?: Buffer;
  error?: string;
  /**
   * 交付闸门的失败码（B7 / P0-4）：
   *  - `FIGURE_UNRESOLVED`：有图块没有字节 ⇒ 导出被拦，`figures` 列清单；
   *  - `VERSION_CHANGED`：编译期产物版本与导出携带的期望版本不符 ⇒ `changes` 列清单；
   *  - `INCOMPLETE_STATE`：未完成态（裸 `pending:` / 目录页码空 / 空章节）⇒ `items` 列清单。
   *    与上面两个码**同一套闸门**（同一个返回值形状、同一条 `denied` 审计）。
   */
  code?: 'FIGURE_UNRESOLVED' | 'VERSION_CHANGED' | 'INCOMPLETE_STATE' | string;
  /** 缺字节的图块（`FIGURE_UNRESOLVED` 时给出；哪张图、哪一章、什么原因）。 */
  figures?: UnresolvedFigure[];
  /** 版本变化的图片（`VERSION_CHANGED` 时给出；审计里落 `{ref, version}`）。 */
  changes?: Array<{ ref: string; version: string; expectedVersion: string }>;
  /** 三类未完成态（`INCOMPLETE_STATE` 时给出；每类都能单独定位）。 */
  items?: IncompleteItem[];
  /** 待人工替换清单（导出成功时给出：占位图 + 封面字段）。 */
  materials?: PendingMaterialItem[];
  /** 目录页码要定位的条目（文档顺序）：测量轮用它去 PDF 里找页。 */
  tocTargets?: TocPageTarget[];
  /** 目录条目数（含图目录/表目录），体检用。 */
  tocEntryCount?: number;
  /**
   * 导出体检：正文引用了不存在的图/表、正文里的字面编号与重排后的编号对不上。
   * 一条都不阻断导出——稿子照出，但用户必须看见（UI 侧要显示这几行）。
   */
  warnings: string[];
  /** 本次导出实际用的编号表（阅读态 parity 测试/体检共用）。 */
  labels?: { figures: Array<{ name: string; label: string }>; tables: Array<{ name: string; label: string }> };
}

/**
 * 封面能用到的真实字段（《视觉规范》E1/H-2 的产品决定）：只写 `project.json` 里
 * 已有的项，不新建公司档案。没有来源的要素一律印 `pending:` 占位，等人填。
 */
export interface CompileCover {
  /** 招标编号/项目编号（project.json → projectCode）。 */
  projectCode?: string | null;
}

/** 导出期选项（P0-1 / P0-4）：目录静态页码、测量轮、界面跳过的空章。 */
export interface CompileDocxOptions {
  /**
   * bookmark → 页码（**算出来的静态数字**，不是 PAGEREF 域）：
   * 导出链路先用它自己的分页引擎把这份稿子量一遍（WPS 转 PDF + pdfjs 定位），
   * 再回填到目录行。WPS 12 不刷域，本项目必顶两次，所以目录页码只能是静态数字。
   */
  tocPages?: ReadonlyMap<string, number> | Record<string, number>;
  /**
   * 测量轮（第一次编译）：目录页码还没算出来，允许目录行留空——
   * 这一份 docx 拿来转 PDF 量页，不是交付件。
   */
  measuring?: boolean;
  /**
   * 交付模式：未完成态三类全部要拦（裸 pending: / 目录页码空 / 空章）。
   * 导出链路（`ipc.ts`）开；测试/预览这类草稿编译不开（草稿不交出去）。
   */
  deliverable?: boolean;
  /** 界面上被跳过、没进编译的空章节名（`buildExportChapters` 的 EMPTY_CHAPTER）。 */
  emptyChapters?: string[];
}

const TOC_TITLE = '目录';
/**
 * Table frame width in twips — the body width of the *current profile*
 * (default: A4 11906 − left 1797 − right 1440 = 8669, i.e. `BODY_WIDTH_TWIP`),
 * not a number of its own. A bordered table that is wider lands on the right page
 * margin; the old hard-coded 9000 was 331 twip (0.58cm) past it.
 *
 * 招标文件改了页边距时表宽必须跟着变：`bodyWidthTwipOf(profile)` 与 `w:pgMar`
 * 用的是同一条式子，二者不可能各说各话。
 */
const TABLE_WIDTH_DXA = BODY_WIDTH_TWIP;

/**
 * 单元格左右内边距（twip）＝ **108**（0.19cm，Word 的默认值）。
 *
 * 为什么要显式写进 docx（第 3 批）：不写 `w:tblCellMar` 时，Word/WPS 会拿「表样式」
 * 或自己的默认值兜底——真机上 WPS 12 就按 0 处理，「序号｜设备名称」「数量｜单位」
 * 两处表头紧贴边框（解压 docx 数 `w:tblCellMar` 块数 = 0）。归零的内边距也会把下面
 * 列的宽窄算法一起带偏：列宽只够容纳文字，不含边距，于是字一定贴边。
 *
 * 上下写 0：行高由单倍行距（`SINGLE_LINE_TWIP`）定，不再叠一层上下内边距——
 * 那会让 3 行表比正文段落高出一截，一页少放两行。
 */
export const TABLE_CELL_MARGIN_DXA = 108;

/**
 * 单元格上下内边距（twip）= **40**（2pt）。P2-1：旧口径上下写 0，五号字贴着表格
 * 横线；规范 §八-7 给了 `tblCellMar 上下 40 twip`，行高由单倍行距定，不再叠一层
 * 夸张的上下留白。
 */
export const TABLE_CELL_VERTICAL_MARGIN_DXA = 40;

/**
 * 一列的最小宽度（twip）＝ 左右单元格边距（108×2）＋ 五号字**两个汉字**（≈ 420）。
 * 再窄就不是一列了：真机上「单位」列被压到 90 twip，那一列只剩半截。
 *
 * 720 是「两个汉字不带边距」的老口径——含边距后表头（尤其两字表头 + 居中）在 WPS 里
 * 仍然贴边，所以下限提到 **900**（第 3 批）。单个列的下限还会被它**自己的表头文字**
 * 抬高（见 `columnFloorDxa()`）：表头比「两个汉字」长时就按表头算。
 */
export const TABLE_COLUMN_MIN_DXA = 900;

/**
 * 一个「半个汉字」宽多少 twip：五号字（10.5pt）一个汉字 = 210 twip，CJK 记 2 个单位。
 *
 * 与 `displayWidth()` 的「CJK 算 2、拉丁算 1」同一把尺子：所以 1 个单位 = 105 twip。
 */
export const TABLE_HALF_CJK_DXA = 105;

/**
 * 一列的宽度下限（twip）：能**完整容纳该列表头**的一行字，且不小于 `TABLE_COLUMN_MIN_DXA`。
 *
 * 表头是这一列最不能折行的内容（「设备名称」「数量」折成两行比列窄更难看），所以
 * 下限按表头自身的显示宽度算：`displayWidth × 105 + 左右边距 216`，再取 900 的底。
 * 长表头（「规格型号（mm）」）因此会把这一列钉得更宽，短表头（「序号」）回到 900。
 */
export function columnFloorDxa(headerCell: string): number {
  return Math.max(TABLE_COLUMN_MIN_DXA, displayWidth(headerCell) * TABLE_HALF_CJK_DXA + TABLE_CELL_MARGIN_DXA * 2);
}

/**
 * 表格线宽（docx 的 border `size` = 1/8 pt）：1pt = 8、0.75pt = 6、0.5pt = 4、1.5pt = 12。
 *
 * 《视觉规范》C1 的产品决定：默认「全框 + 分级黑线」（外框 1pt / 表头下线 1pt / 内部 0.5pt，
 * 全黑，不再用 808080）；招标条款点名「三线表」时切 three-line（顶底 1.5pt / 栏目线 0.75pt /
 * 无竖线）。表头底纹只在 grid 下保留极浅一档 F7F7F7（三线表无底纹）。
 */
const GRID_BORDER = { outer: 8, header: 8, inner: 4 } as const;
const THREE_LINE_BORDER = { outer: 12, header: 6 } as const;
const TABLE_BORDER_COLOR = '000000';
/** 表内与题注单倍行距（twip）：表格是矩阵不是段落，1.5 倍会让 3 行表高出约 40%。 */
const SINGLE_LINE_TWIP = 240;
/**
 * 表下注/图下来源的灰色：与图下「数据来源」小字同一值（`EXPORT_PALETTE.source`，
 * docx 的 color 不带 `#`）。两处必须一样淡，否则同一份文件里两种注。
 */
const EXPORT_SOURCE_COLOR = EXPORT_PALETTE.source.replace('#', '');

/**
 * Figure display width, in logical px at 96dpi (docx's own image unit:
 * 1px = 9525 EMU). Same body width as the table frame: a figure wider than the
 * text box prints over the right margin.
 */
const FIGURE_WIDTH_PX = BODY_WIDTH_PX;

/**
 * 图显示高度的上限（逻辑 px）——**不再是一个数**：按图类型分档（《视觉规范》第 2 批）。
 *
 * 分档表、字号下限（9pt = 12px）、放宽阶梯全在 `shared/figure-size.ts`：
 * 数据图 245 / 甘特 310 / 素材占位 326 / 结构图 375 / 认不出来源的图 512。
 * 第 1 批的 512 保留为 `unknown` 那一档（对用户自己贴的照片不擅自缩），也是放宽阶梯的
 * 顶端——超出这一档才真的没地方可让。
 */
export const FIGURE_MAX_HEIGHT_PX = FIGURE_HEIGHT_CAP_PX.unknown;

/**
 * 按当前 profile 的版心算出的图宽上限（逻辑 px）：边距变窄时**不**放大图片
 * （出图侧仍按 577px 渲染，放大只会糊），边距变宽时缩到新版心内。
 */
function figureWidthPxOf(profile: DocxFormatProfile): number {
  return Math.min(FIGURE_WIDTH_PX, Math.floor(bodyWidthTwipOf(profile) / TWIP_PER_PX));
}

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
export function imageDisplaySize(
  dims: { w: number; h: number },
  /** 版心内可用的显示宽（逻辑 px）；缺省 = 默认版心 577px。 */
  maxWidthPx: number = FIGURE_WIDTH_PX,
  /** 显示高上限（逻辑 px）；缺省 = 0.55 版心高（512px）。 */
  maxHeightPx: number = FIGURE_MAX_HEIGHT_PX,
): { width: number; height: number } {
  const width = Math.max(1, Math.min(dims.w, maxWidthPx));
  let height = Math.max(1, Math.round((dims.h * width) / dims.w));
  // 先按宽缩放，再限高（等比）：竖长图不能占满整页把图题挤到下一页。
  if (height > maxHeightPx) {
    height = maxHeightPx;
    return { width: Math.max(1, Math.round((dims.w * height) / dims.h)), height };
  }
  return { width, height };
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

/**
 * 表格列宽（twip）——按内容比例分配，**总和恒等于版心宽**（`total`，默认 8669）。
 *
 * 两条硬规则（P0-item 105）：
 *  1. 每列先按「该列最长内容」分权重（CJK 算 2、拉丁算 1，夹在 4..48）；
 *     不管列数多少、内容多长，**总和都等于版心**，一个 twip 都不许超（旧写法给
 *     每列套 720 的下限，5 列长内容时总和 9299、漂移全塞给最后一列 →「单位」列只剩 90）。
 *  2. 有列被比例分得比下限还窄时：把那些列**钉在下限**，剩下的宽按权重再分给其余的列；
 *     反复直到没有列低于下限。内容最长的列拿到剩下的全部空间，长文字在单元格内折行
 *     （Word 的表格单元格本来就折行，这里只是把列宽让出来）。
 */
export function columnWidths(
  header: string[],
  rows: string[][],
  total: number = TABLE_WIDTH_DXA,
): number[] {
  const columns = header.length;
  if (columns === 0) return [];
  const weights = header.map((cell, ci) => {
    const longest = Math.max(displayWidth(cell), ...rows.map((r) => displayWidth(r[ci] ?? '')));
    return Math.min(48, Math.max(4, longest));
  });
  // 每列的下限按**它自己的表头**算（第 3 批）；P1-4 再加一条：**列内短词不许被劈开**。
  // 如「设备产权与移交」「税费与发票」这类 ≤8 个汉字的整句单元格，列宽必须装得下
  // 整个词（p1 表 9-1 有 6 处词内断行）。长段落不参与这个下限，否则表格必爆。
  const SHORT_CELL_MAX_UNITS = 16;
  const contentFloor = (col: number): number => {
    let max = 0;
    for (const row of rows) {
      const value = String(row[col] ?? '').trim();
      if (!value || value === '^' || value === '<') continue;
      const units = displayWidth(value);
      if (units > SHORT_CELL_MAX_UNITS) continue;
      max = Math.max(max, units * TABLE_HALF_CJK_DXA + TABLE_CELL_MARGIN_DXA * 2);
    }
    return max;
  };
  // 列多到版心均分连下限都分不到时（列数 > 9）下限让位于版心，绝不反过来撑破版心。
  const floors = header.map((cell, col) => Math.min(
    Math.max(columnFloorDxa(cell), contentFloor(col)),
    Math.floor(total / columns),
  ));
  const pinned = new Array<boolean>(columns).fill(false);
  let widths: number[] = [...floors];
  for (;;) {
    const pinnedWidth = floors.reduce((sum, floor, i) => (pinned[i] ? sum + floor : sum), 0);
    const free = total - pinnedWidth;
    const freeWeight = weights.reduce((sum, w, i) => (pinned[i] ? sum : sum + w), 0) || 1;
    widths = weights.map((w, i) => (pinned[i] ? floors[i] : (free * w) / freeWeight));
    let narrowed = false;
    for (let i = 0; i < columns; i += 1) {
      if (!pinned[i] && widths[i] < floors[i]) {
        pinned[i] = true;
        narrowed = true;
      }
    }
    if (!narrowed) break;
  }
  return roundToTotal(widths, total);
}

/**
 * 取整到 twip，且**总和正好等于** `total`。
 *
 * 小数部分大的列先补 1（并列时给更宽的那列）：误差始终在 ±1 twip 以内，
 * 不会像旧写法那样把全部漂移都塞给最后一列（「单位」列因此只剩 90 twip，
 * 真机 PDF 里那半截列就是这么来的）。
 */
function roundToTotal(values: number[], total: number): number[] {
  const floors = values.map((value) => Math.max(1, Math.floor(value)));
  let rest = Math.round(total) - floors.reduce((a, b) => a + b, 0);
  const order = values
    .map((value, index) => ({ index, frac: value - Math.floor(value), value }))
    .sort((a, b) => b.frac - a.frac || b.value - a.value || a.index - b.index);
  for (let k = 0; rest > 0; k += 1) {
    floors[order[k % order.length].index] += 1;
    rest -= 1;
  }
  // rest < 0 只会来自上面 1 twip 的地板（列数比版心 twip 还多）：从最窄的列里扣。
  for (let k = 0; rest < 0; k += 1) {
    const idx = order[(order.length - 1 - (k % order.length) + order.length) % order.length].index;
    if (floors[idx] <= 1) break;
    floors[idx] -= 1;
    rest += 1;
  }
  return floors;
}

/** 合并模型里的一格（已解成 docx 能直接用的属性）。 */
export interface MergeCell {
  text: string;
  /** 横向合并占几列（≥1）。 */
  colSpan: number;
  /** 纵向合并：首格 restart、续行 continue、不合并 none。 */
  vMerge: 'none' | 'restart' | 'continue';
}

export interface MergedTable {
  /** 逻辑列数（= 各列 colSpan 之和的最大值）。 */
  columns: number;
  /** 行序：第一行是表头。 */
  rows: MergeCell[][];
}

/**
 * Markdown 合并语法 → docx 属性：
 *  - 单元格内容为 `<`：与**左**侧单元格横向合并（columnSpan 累加）；
 *  - 单元格内容为 `^`：与**上**方单元格纵向合并（vMerge continue），
 *    上一行对应格自动变成 restart；
 *  - 其余照常。
 *
 * 行首的孤立 `<` 第一列无处可并，原样当文字保留（不吞内容）。
 * 续行仍然占一格（vMerge continue 的空单元格）：少一格 Word 会把后面的列
 * 整体左移，两页对比就错列了。
 */
export function mergeCells(header: string[], rows: string[][]): MergedTable {
  const source = [header, ...rows].map((cells) => {
    const specs: MergeCell[] = [];
    for (const raw of cells) {
      const cell = raw.trim();
      if (cell === '<' && specs.length > 0) {
        specs[specs.length - 1].colSpan += 1;
        continue;
      }
      specs.push({
        text: cell === '^' ? '' : cell,
        colSpan: 1,
        vMerge: cell === '^' ? 'continue' : 'none',
      });
    }
    return specs;
  });
  const columns = Math.max(1, ...source.map((row) => row.reduce((sum, cell) => sum + cell.colSpan, 0)));
  // 短行补空单元格：列数对齐是 FIXED 布局的前提。
  for (const row of source) {
    let filled = row.reduce((sum, cell) => sum + cell.colSpan, 0);
    while (filled < columns) {
      row.push({ text: '', colSpan: 1, vMerge: 'none' });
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
  return { columns, rows: source };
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
  /** 封面可用字段（招标编号…）；没有来源的封面要素印占位框（不进正文文字）。 */
  cover: CompileCover = {},
  /** 导出期选项：目录静态页码 / 测量轮 / 空章节清单（P0-1 / P0-4）。 */
  options: CompileDocxOptions = {},
): Promise<CompileResult> {
  try {
    const {
      Document, Packer, Paragraph, HeadingLevel, ImageRun, TextRun, AlignmentType,
      Table, TableRow, TableCell, WidthType, BorderStyle, Footer, Header, PageNumber, ShadingType,
      TableLayoutType, ExternalHyperlink, LevelFormat, Tab,
      TabStopType, LeaderType, VerticalMergeType, BookmarkStart, BookmarkEnd,
      bookmarkUniqueNumericIdGen, SectionType, NumberFormat,
    } = await import('docx');
    const byRef = new Map(images.map((i) => [i.ref.replace(/\\/g, '/'), i.data]));
    const imageData = (ref: string) => byRef.get(ref) ?? byRef.get(ref.replace(/^\.\//, ''));
    /** 图类型（档位）：调用方从 `output/figures/<name>.json` 的 `type` 解出来。 */
    const kindByRef = new Map(
      images
        .filter((i) => i.kind)
        .map((i) => [i.ref.replace(/\\/g, '/'), i.kind as FigureKind] as const),
    );
    // 单一解析与编号（P2）：导出不再自己 parseManuscript 一遍，也不吃资产状态做编号。
    const structure = resolveStructure(sections);
    const blocks = structure.blocks;
    const numbering = structure.numbering;
    // 图题/表题与正文引用：导出期静态重排（不用 SEQ/REF 域，WPS 下域不刷新）。
    const resolved = resolveReferences(blocks, numbering);
    /**
     * 图目录只列真图（P2-7）：`pending-*` 素材占位不进图目录——上一版 35 条图目录里
     * 28 条是「授权代表近期社保证明」这类素材名，看起来像清单不像技术标。
     */
    const realFigures = numbering.figures.filter((entry) => !entry.name.startsWith('pending-'));
    /**
     * 一级标题的印刷文本（P0-3）：`第 3 章 供应商资格与资信证明`。
     * 正文 H1、目录行、图目录/表目录同源：三处不可能各说各话。
     */
    const headingTextOf = (block: ManuscriptBlock, index: number): string => {
      const text = resolved.text.get(index) ?? ('text' in block ? block.text : '');
      return block.kind === 'heading' && block.level === 1
        ? chapterHeadingText(block.chapter, text)
        : text;
    };
    // 目录行与正文标题共用一份 bookmark（`_toc_<序>`）：两边各数一道标题迟早错位。
    // 条目文字与 H1 同源（带章号）。
    const toc: TocBookmarkEntry[] = [];
    const headingBookmark = new Map<number, string>();
    /** 目录/图目录/表目录的定位条目（文档顺序）：测量轮拿去 PDF 里找页。 */
    const pageTargets: TocPageTarget[] = [];
    for (const [index, block] of blocks.entries()) {
      if (block.kind === 'heading') {
        const text = String(headingTextOf(block, index) ?? '').trim();
        if (!text) continue;
        const bookmark = `_toc_${toc.length + 1}`;
        toc.push({ level: block.level, text, bookmark });
        headingBookmark.set(index, bookmark);
        pageTargets.push({ key: bookmark, text });
        continue;
      }
      const caption = numbering.blockCaption.get(index);
      if (!caption) continue;
      // 素材占位图不进图目录（P2-7），也不占目录页码定位。
      if (block.kind === 'image' && caption.name.startsWith('pending-')) continue;
      pageTargets.push({
        key: caption.bookmark,
        text: [caption.label, caption.text].filter(Boolean).join(' '),
      });
    }
    /** 静态目录页码（P0-1）：bookmark → 算出来的页数；测量轮没有就是 null。 */
    const tocPageOf = (bookmark: string): number | null => {
      const source = options.tocPages;
      if (!source) return null;
      const value = source instanceof Map ? source.get(bookmark) : (source as Record<string, number>)[bookmark];
      const page = Number(value);
      return Number.isInteger(page) && page > 0 ? page : null;
    };
    // 交付闸门（B7-(a)）：缺字节的图块**拦住导出并列清单**，不静默跳过、不塞占位框。
    // 判据与 `FIGURE_UNRESOLVED` 体检同一个函数（`unresolvedFigureBlocks`）。
    const unresolved = unresolvedFigureBlocks(
      blocks,
      numbering,
      (entry) => Boolean(imageData(entry.ref ?? '')),
      (entry) => {
        const bytes = imageData(entry.ref ?? '');
        return bytes
          ? '图片字节不可用'
          : `没有 ${entry.ref || `${entry.name}.png`} 的图片字节（文件缺失或还没出图）`;
      },
    );
    if (unresolved.length > 0) {
      return {
        ok: false,
        code: 'FIGURE_UNRESOLVED',
        error: `${unresolved.length} 张图没有可交付字节，导出被拦下`,
        figures: unresolved,
        warnings: unresolved.map((item) => `${item.label} ${item.name}（第 ${item.chapter} 章）：${item.reason}`),
        labels: labelsOf(numbering),
      };
    }
    // 版本钉住（I8）：期望版本由调用方在导出前取，编译期字节版本不符 ⇒ 失败列清单。
    const versionChanged = images
      .filter((image) => image.expectedVersion && versionOf(image.data) !== image.expectedVersion)
      .map((image) => ({
        ref: image.ref,
        version: versionOf(image.data),
        expectedVersion: String(image.expectedVersion),
      }));
    if (versionChanged.length > 0) {
      return {
        ok: false,
        code: 'VERSION_CHANGED',
        error: `${versionChanged.length} 张图在编译期间版本变了，导出被拦下`,
        changes: versionChanged,
        warnings: versionChanged.map((item) => `${item.ref} 的版本从 ${item.expectedVersion} 变成 ${item.version}`),
        labels: labelsOf(numbering),
      };
    }
    // 未完成态闸门（P0-4）：三类（裸 pending: / 目录页码空 / 空章）与上面的缺图闸门
    // **同一套返回值形状**：ok:false + 清单，主进程落同一条 denied 审计。
    // 测量轮就检前两类——它已经能判（页码类别显式跳过），不必等一次 4 秒的转 PDF。
    const incomplete = incompleteStateItems({
      blocks,
      numbering,
      textOf: (index) => resolved.text.get(index),
      tocPages: options.tocPages,
      ...(options.measuring ? { measuring: true } : {}),
      ...(options.deliverable ? { deliverable: true } : {}),
      ...(options.emptyChapters?.length ? { emptyChapters: options.emptyChapters } : {}),
      targets: pageTargets,
    });
    if (incomplete.length > 0) {
      return {
        ok: false,
        code: 'INCOMPLETE_STATE',
        error: `${incomplete.length} 处未完成（交出去就是错的），导出被拦下`,
        items: incomplete,
        warnings: incomplete.map((item) => `${item.where}：${item.reason}`),
        labels: labelsOf(numbering),
      };
    }
    const warnings = [...resolved.warnings];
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
    // 版心宽与图宽都从 profile 推（默认 8669 twip / 577px）：页边距改了这两个数必须一起改，
    // 否则表格压右页边距。
    const bodyWidthDxa = bodyWidthTwipOf(profile);
    const figureWidthPx = figureWidthPxOf(profile);
    /** 题注间距：贴图/贴表的一侧紧（before/after = 120），朝外一侧松（240）。 */
    const captionSpacingOf = (kind: 'figure' | 'table') => {
      const tight = kind === 'figure' ? profile.captionGap.figureBefore : profile.captionGap.tableAfter;
      const loose = kind === 'figure' ? profile.captionGap.figureAfter : profile.captionGap.tableBefore;
      return profile.captionPlacement[kind] === 'above'
        ? { before: loose, after: tight }
        : { before: tight, after: loose };
    };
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

    /**
     * 题注 bookmark（PAGEREF 的目标）。
     *
     * 不用 `new Bookmark({...})`：它每个实例自带一个从 1 开头的 id 生成器，多张图
     * 会得到重复的 `w:id`（Word 对这种文件并不放心）。这里共用一个生成器，
     * id 逐个递增，名字用 `_fig_1_2` / `_tab_3_1`。
     */
    const bookmarkIdGen = bookmarkUniqueNumericIdGen();
    const bookmarkedRun = (name: string, run: import('docx').TextRun): import('docx').ParagraphChild[] => {
      const linkId = bookmarkIdGen();
      return [new BookmarkStart(name, linkId), run, new BookmarkEnd(linkId)] as unknown as import('docx').ParagraphChild[];
    };

    /**
     * 表下注（规范 C7）：小五宋体 9pt、灰、左对齐、与表格间距 3pt（60 twip）。
     *
     * 与图下「数据来源」小字同一视觉：同一灰色、同一字号、同样不写「注：」。
     * 不写 firstLineChars：笔记不该首行缩进（缩进会让它看着像正文）。
     */
    const tableNoteParagraph = (text: string) => new Paragraph({
      alignment: AlignmentType.LEFT,
      spacing: { before: 60, after: 0, line: SINGLE_LINE_TWIP, lineRule: 'auto' },
      indent: { firstLineChars: 0, firstLine: 0 },
      children: [new TextRun({
        text,
        size: 18, // 小五 = 9pt（half-point 18）
        color: EXPORT_SOURCE_COLOR,
        font: profile.font,
      })],
    });

    /** 题注段落：居中、宋体五号（sz=21）、带 bookmark 供 PAGEREF。
     *
     * 默认图题在图下、表题在表上（招标文件规定反了就按 `profile.captionPlacement`）；
     * 间距不对称：贴图/贴表的一侧紧（`before`/`after` = 120），朝外一侧松（240）。
     * 图题后面紧跟表题时，两段间距 = 图题 after + 表题 before——真机上「图 2-2 的题注
     * 下沿顶着表 2-1 的表题」就是这段缺口。
     */
    const captionParagraph = (
      entry: CaptionEntry,
      kind: 'figure' | 'table',
      opts: { keepNext?: boolean } = {},
    ) => new Paragraph({
      alignment: AlignmentType.CENTER,
      // C3：题注也吃单倍行距（以前只设了 before/after，继承了正文 1.5 倍）。
      spacing: { ...captionSpacingOf(kind), line: SINGLE_LINE_TWIP, lineRule: 'auto' as const },
      keepNext: opts.keepNext || undefined,
      indent: { firstLineChars: 0, firstLine: 0 },
      children: bookmarkedRun(entry.bookmark, new TextRun({
        text: [entry.label, entry.text].filter(Boolean).join(' '),
        font: profile.font,
        size: profile.captionSizeHalfPt,
      })),
    });

    const renderTable = (block: Extract<ManuscriptBlock, { kind: 'table' }>) => {
      // 合并后的逻辑列：列宽按逻辑列算（被合并的列只有首格带字），
      // 再把每格宽度改成它跨过的那几列之和——总数依旧等于版心 8669 twip。
      const merged = mergeCells(block.header, block.rows);
      const logicalRows = merged.rows.map((row) => {
        const line: string[] = [];
        for (const cell of row) {
          line.push(cell.text);
          for (let k = 1; k < cell.colSpan; k++) line.push('');
        }
        return line;
      });
      const widths = columnWidths(logicalRows[0] ?? [], logicalRows.slice(1), bodyWidthDxa);
      // 线型只在 profile 里定一次（F12：一页里不许出现两种表格线型）。
      const threeLine = profile.tableBorderStyle === 'three-line';
      const borderSize = threeLine ? THREE_LINE_BORDER : GRID_BORDER;
      const none = { style: BorderStyle.NONE, size: 0, color: TABLE_BORDER_COLOR };
      const line = (size: number) => ({ style: BorderStyle.SINGLE, size, color: TABLE_BORDER_COLOR });
      const tableBorders = threeLine
        ? {
          top: line(borderSize.outer),
          bottom: line(borderSize.outer),
          left: none,
          right: none,
          insideHorizontal: none,
          insideVertical: none,
        }
        : {
          top: line(borderSize.outer),
          bottom: line(borderSize.outer),
          left: line(borderSize.outer),
          right: line(borderSize.outer),
          insideHorizontal: line(GRID_BORDER.inner),
          insideVertical: line(GRID_BORDER.inner),
        };
      // P2-4：报价表的金额/税率列留空看起来像漏填——显式写 `________` 占位，
      // 右对齐（C4 数字列口径），并在待替换清单里单独点名。
      const placeholderCols = new Set(pendingTableColumns(block.header, block.rows));
      const rows = merged.rows.map((row, ri) => {
        let col = 0;
        const cells = row.map((cell) => {
          const colIndex = col;
          const span = Math.min(cell.colSpan, Math.max(1, widths.length - col));
          const width = widths.slice(col, col + span).reduce((a, b) => a + b, 0);
          const isPlaceholderCell = ri > 0 && span === 1 && !cell.text.trim() && placeholderCols.has(colIndex);
          const cellText = isPlaceholderCell ? '________' : cell.text;
          const cellAlign = placeholderCols.has(colIndex) ? 'right' : (block.align[col] ?? 'left');
          // C8：合并表头（跨列且在第一行）居中加粗 + 下框线，否则评审分不清
          // 「一个跨 3 列的表头」和「后面 2 列空着」。
          const mergedHeader = ri === 0 && span > 1;
          col += span;
          return new TableCell({
            width: { size: width, type: WidthType.DXA },
            columnSpan: span > 1 ? span : undefined,
            verticalMerge: cell.vMerge === 'none' ? undefined
              : cell.vMerge === 'restart' ? VerticalMergeType.RESTART : VerticalMergeType.CONTINUE,
            // C2：grid 保留极浅一档底纹；三线表不加底纹（学术惯例）。
            shading: !threeLine && ri === 0
              ? { fill: 'F7F7F7', type: ShadingType.CLEAR, color: 'auto' }
              : undefined,
            // 表头下线：grid 1pt、三线表 0.75pt（表体内线在 table 级已去掉）。
            borders: ri === 0 ? { bottom: line(borderSize.header) } : undefined,
            children: [new Paragraph({
              alignment: mergedHeader ? AlignmentType.CENTER : alignOf(cellAlign),
              // C3：表内单倍行距（五号字 1.5 倍 → 行盒 ≈21pt， 3 行表高约 +40%）。
              spacing: { line: SINGLE_LINE_TWIP, lineRule: 'auto', before: 0, after: 0 },
              indent: { firstLineChars: 0, firstLine: 0 },
              children: inlineRuns(cellText, { bold: ri === 0, size: profile.tableTextSizeHalfPt }),
            })],
          });
        });
        // C5：一行不许被劈成两页（半行字挪到下一页是评审最容易看到的不专业）。
        return new TableRow({ tableHeader: ri === 0, cantSplit: true, children: cells });
      });
      const tableWidth = widths.reduce((a, b) => a + b, 0);
      // C6：导出后自检（不阻断）。列宽算法本来就保证总和 = 版心，这里防的是以后
      // 有人改了 columnWidths 或页边距却没同步。
      if (tableWidth !== bodyWidthDxa) {
        warnings.push(`表格列宽总和 ${tableWidth} twip ≠ 版心 ${bodyWidthDxa} twip，导出后可能压右页边距。`);
      }
      return new Table({
        // 宽度写成 dxa（= 列宽之和，即 A4 正文宽）；不用百分比，避免 Word/WPS
        // 对 "100%" 这类写法扯皮。FIXED 布局让列宽说了算，不被自动布局改写。
        width: { size: tableWidth, type: WidthType.DXA },
        layout: TableLayoutType.FIXED,
        columnWidths: widths,
        // 单元格内边距**显式写进 docx**（左右 108 twip = 0.19cm，上下 40 twip = 2pt）：
        // 不写这块时 WPS 12 按 0 处理，表头文字紧贴边框（第 3 批的真机毛病）；
        // 上下 0 会让五号字贴着横线（P2-1），给 2pt 呼吸。
        margins: {
          top: TABLE_CELL_VERTICAL_MARGIN_DXA,
          bottom: TABLE_CELL_VERTICAL_MARGIN_DXA,
          left: TABLE_CELL_MARGIN_DXA,
          right: TABLE_CELL_MARGIN_DXA,
        },
        borders: tableBorders,
        rows,
      });
    };

    // ── 封面（E1）────────────────────────────────────────────────────────
    // 字体只用 2 种（黑体 + 宋体），不用色块/装饰线。真实数据只有项目名与
    // projectCode；投标人/日期/正副本/文件类型**没有输入来源**。
    //
    // P0-2：这里**以前印 `pending:名称` 字面量**——语法漏进了印刷面（审计 p1 五处）。
    // 现在渲染成**占位框**（虚线框 + 浅灰底 + 灰字「此处填写：…」），与正文里素材占位图
    // 同一种表现（那里写「此处插入：…」），并统一归到「待人工替换」清单。
    const coverFields: string[] = [];
    const coverSize = { title: 44, doc: 52, type: 44, meta: 32 };
    const coverLine = (
      text: string,
      opts: {
        font: DocxFormatProfile['font'];
        size: number;
        bold?: boolean;
        before?: number;
        after?: number;
        align?: (typeof AlignmentType)[keyof typeof AlignmentType];
      },
    ) => new Paragraph({
      alignment: opts.align ?? AlignmentType.CENTER,
      spacing: {
        before: opts.before ?? 0,
        after: opts.after ?? 0,
        line: SINGLE_LINE_TWIP,
        lineRule: 'auto' as const,
      },
      indent: { firstLineChars: 0, firstLine: 0 },
      children: [new TextRun({
        text,
        font: opts.font,
        size: opts.size,
        bold: opts.bold || undefined,
        color: '000000',
      })],
    });
    /**
     * 封面占位框（P0-2）：虚线框 + 浅灰底 + 灰字，**不是** `pending:` 字面量。
     * 框里写「此处填写：字段名」——与素材占位图的「此处插入：…」同一句话术。
     *
     * 用**单元格表格**做框，不用段落边框：相邻段落的边框在 Word/WPS 里会**合并成
     * 一个大框**（真机 p1 上五个字段挤进同一个框，看不出各是各的）。
     */
    const coverPlaceholder = (
      label: string,
      opts: {
        before?: number;
        width?: number;
        align?: (typeof AlignmentType)[keyof typeof AlignmentType];
      } = {},
    ): import('docx').FileChild[] => {
      coverFields.push(label);
      const width = opts.width ?? bodyWidthDxa;
      const line = { style: BorderStyle.DASHED, size: 4, color: EXPORT_SOURCE_COLOR, space: 6 };
      const spacer = opts.before
        ? [new Paragraph({
          spacing: { before: opts.before, after: 0, line: SINGLE_LINE_TWIP, lineRule: 'auto' as const },
          indent: { firstLineChars: 0, firstLine: 0 },
          children: [],
        })]
        : [];
      return [
        ...spacer,
        new Table({
          alignment: opts.align === AlignmentType.RIGHT ? AlignmentType.RIGHT : AlignmentType.CENTER,
          width: { size: width, type: WidthType.DXA },
          columnWidths: [width],
          layout: TableLayoutType.FIXED,
          borders: { top: line, bottom: line, left: line, right: line, insideHorizontal: line, insideVertical: line },
          rows: [new TableRow({
            cantSplit: true,
            children: [new TableCell({
              width: { size: width, type: WidthType.DXA },
              shading: { fill: 'F7F8FA', type: ShadingType.CLEAR, color: 'auto' },
              children: [new Paragraph({
                alignment: AlignmentType.CENTER,
                spacing: { before: 120, after: 120, line: SINGLE_LINE_TWIP, lineRule: 'auto' as const },
                indent: { firstLineChars: 0, firstLine: 0 },
                children: [new TextRun({
                  text: `此处填写：${label}`,
                  font: profile.font,
                  size: 18, // 小五 9pt：与表注/占位图注同号，一眼看出「这是待填」
                  color: EXPORT_SOURCE_COLOR,
                })],
              })],
            })],
          })],
        }),
      ];
    };
    const projectCode = String(cover.projectCode ?? '').trim();
    const children: import('docx').FileChild[] = [
      // 右上角：正本 / 副本（无来源 → 占位框；窄框靠右，符合「右上角注明正副本」）。
      ...coverPlaceholder('正本或副本', { align: AlignmentType.RIGHT, width: 2600 }),
      // 上 1/4：项目名称（全称）。
      coverLine(title, { font: profile.headingFont, size: coverSize.title, before: 1920 }),
      // 中部：投标文件 + 文件类型。
      coverLine('投标文件', { font: profile.headingFont, size: coverSize.doc, before: 960 }),
      ...coverPlaceholder('文件类型（技术标 / 商务标）', { before: 240 }),
      // 下 1/3：采购编号（与公告/正文用词统一；P2-8 旧口径在这里写「招标编号」）。
      ...(projectCode
        ? [coverLine(`采购编号：${projectCode}`, { font: profile.font, size: coverSize.meta, before: 2400 })]
        : coverPlaceholder('采购编号', { before: 2400 })),
      // 下 1/4：投标人名称（盖章位）。
      ...coverPlaceholder('投标人全称（盖章）', { before: 600 }),
      // 最下：成文日期（中文数字写法：二〇二五年十二月）。
      ...coverPlaceholder('投标日期（例：二〇二五年十二月）', { before: 1200 }),
    ];
    /** 封面单独一节：无页眉页脚、不占正文页码（P1-11）。 */
    const coverEnd = children.length;

    // ── 目录（与图目录同构：标题行 + TAB 点线 + **静态页码**）────────────
    // P0-1：目录页码**不是 PAGEREF 域**（WPS 12 不刷域，本项目已踩过两次；
    // 上一版成品 123 条目录全是空页码）。页码由导出链路算好（`options.tocPages`），
    // 这里只写数字。测量轮（`options.measuring`）还没有页码，先留空——
    // 那一份 docx 只用来转 PDF 量页，不交出去（最终轮缺页码会被闸门拦）。
    // 只有两处以上标题才值得单独一页；单章节的稿子直接进正文。
    const hasToc = toc.length > 1;
    /** 目录行末尾的页码：有就算出来的数字，测量轮留空。 */
    const tocPageRuns = (bookmark: string): import('docx').TextRun[] => {
      const page = tocPageOf(bookmark);
      return page === null
        ? [new TextRun({ children: [new Tab()] })]
        : [new TextRun({ children: [new Tab()] }), new TextRun({ text: String(page), font: profile.font })];
    };
    if (hasToc) {
      children.push(new Paragraph({
        text: TOC_TITLE,
        heading: HeadingLevel.HEADING_1,
        alignment: AlignmentType.CENTER,
      }));
      for (const entry of toc) {
        // P2-7：层级明显化——一级加粗、每级缩进 2 字 480 twip、目录行单倍行距。
        const left = (entry.level - 1) * 480;
        children.push(new Paragraph({
          indent: { left, firstLineChars: 0, firstLine: 0 },
          spacing: { after: 60, line: SINGLE_LINE_TWIP, lineRule: 'auto' },
          // 右制表位固定在版心右边界（twip）：制表位是从左页边距算的，不随段落缩进移动，
          // 所以一/二/三级目录的点线都停在同一条竖线上。
          tabStops: [{ type: TabStopType.RIGHT, position: bodyWidthDxa, leader: LeaderType.DOT }],
          children: [
            ...inlineRuns(entry.text, { bold: entry.level === 1 }),
            ...tocPageRuns(entry.bookmark),
          ],
        }));
      }
    }

    // ── 图目录 / 表目录（在标题目录之后；没有图/表就不输出该清单）────────
    // 页码同样走**静态数字**（P0-1）：以前是 PAGEREF 域，WPS 不刷就全空。
    // 要不要出这两张清单只看「有没有图/表」，与章节数无关：只写一章的稿子照样要图目录。
    const captionList = (listTitle: string, entries: CaptionEntry[], newPage: boolean) => {
      children.push(new Paragraph({
        text: listTitle,
        heading: HeadingLevel.HEADING_1,
        alignment: AlignmentType.CENTER,
        pageBreakBefore: newPage || undefined,
        // 清单与小标题不许被页界拆开（与目录页合并后，小标题落在页底的情况真会出现）。
        keepNext: true,
      }));
      for (const entry of entries) {
        children.push(new Paragraph({
          indent: { firstLineChars: 0, firstLine: 0 },
          spacing: { after: 60, line: SINGLE_LINE_TWIP, lineRule: 'auto' },
          // 点线到版心右边界（twip）：`图 1-1 系统总体架构 ...... 3`
          tabStops: [{ type: TabStopType.RIGHT, position: bodyWidthDxa, leader: LeaderType.DOT }],
          children: [
            new TextRun({ text: [entry.label, entry.text].filter(Boolean).join(' ') }),
            ...tocPageRuns(entry.bookmark),
          ],
        }));
      }
    };
    // 图目录 / 表目录**紧跟标题目录，不另起页**（第 3 批）：以前图目录固定另起一页，
    // 于是「目录 / 图目录+表目录」两页各空掉一半（真机 54.9% + 53.7%）。三份清单
    // 本来就都是点线 + 页码，装得下就同页；装不下时由 Word 自己顺排到下一页。
    // 没有标题目录（单章节稿子）时才需要自己另起一页，否则会顶着封面。
    if (realFigures.length > 0) captionList('图目录', realFigures, !hasToc);
    if (numbering.tables.length > 0) captionList('表目录', numbering.tables, !hasToc && realFigures.length === 0);
    /** 目录/图目录/表目录单独一节（P1-11）：罗马页码独立序列，正文另起一节从第 1 页。 */
    const frontEnd = children.length;

    // 为保可读性（图内最小字号 9.5pt）超出建议高度的图：汇总成**一条**体检，
    // 不让每张数据图都在导出体检里刷一行（那样用户就不看了）。
    const oversizedFigures: Array<{ label: string; height: number; suggested: number }> = [];

    // ── 正文 ────────────────────────────────────────────────────────────────
    // 正文另起一节（P1-11：section break nextPage 自动换页，不再用段落 pageBreakBefore）。
    for (const [index, block] of blocks.entries()) {
      const breakBefore = false;
      const caption = numbering.blockCaption.get(index);
      const text = resolved.text.get(index) ?? ('text' in block ? block.text : '');
      // 表格下沿与后续正文之间留 12pt（profile.blockGap）：正文不顶着表格下框线开始。
      // 其它块后面保持原样（正文段之间不要凭空多出间距）。
      const previous = blocks[index - 1];
      const textSpacing = previous && (previous.kind === 'table' || previous.kind === 'tableNote')
        ? { ...bodySpacing, before: profile.blockGap }
        : bodySpacing;

      switch (block.kind) {
        case 'heading': {
          const level = block.level === 1 ? HeadingLevel.HEADING_1
            : block.level === 2 ? HeadingLevel.HEADING_2
              : block.level === 3 ? HeadingLevel.HEADING_3 : HeadingLevel.HEADING_4;
          // 标题段落带 bookmark：目录行的页码指向它（页码是算好的数字，不是域）。
          const name = headingBookmark.get(index);
          const linkId = name ? bookmarkIdGen() : 0;
          // P0-3：一级标题印章号（`第 3 章 …`），目录/图号/交叉引用因此同一套数字。
          const runs = inlineRuns(block.level === 1 ? headingTextOf(block, index) : text);
          children.push(new Paragraph({
            heading: level,
            // P1（本轮改）：一级标题**不再强行另起页**。
            // 旧口径（规范 B3）每章另起页，实测 47 页里有 7 页版心占用 <55%，
            // 其中 4 页是章末页（每章尾巴都空半页）。改成连续排布 + 段前 24pt，
            // 靠 keepNext/段间距定位章；封面之后仍另起一页（`breakBefore`）。
            pageBreakBefore: breakBefore || undefined,
            // B3：标题不许落在页底最后一行（keepNext）+ 显式 widowControl
            // （不依赖 Word/WPS 各自不同的默认值）。
            keepNext: true,
            widowControl: true,
            children: name
              ? [new BookmarkStart(name, linkId), ...runs, new BookmarkEnd(linkId)] as unknown as import('docx').ParagraphChild[]
              : runs,
          }));
          break;
        }
        case 'table':
          // 表题在表上方（keepNext：不许和表格分到两页）。没写 `表：` 也要编号，
          // 只是题注文字为空——空题比断号强（重排连续性是硬要求）。
          // 招标要求「表题在表下」时句序倒过来（表在前、题在后）。
          if (caption && profile.captionPlacement.table === 'above') {
            children.push(captionParagraph(caption, 'table', { keepNext: true }));
          }
          children.push(renderTable(block));
          if (caption && profile.captionPlacement.table === 'below') {
            children.push(captionParagraph(caption, 'table'));
          }
          break;
        case 'image': {
          const data = imageData(block.ref);
          // 闸门在前面已按同一判据拦过：走到这里还没有字节就是实现错误，
          // 绝不静默跳过（旧契约 `if (!data) break` 已推翻）。
          if (!data) throw new Error(`图片字节在闸门之后消失：${block.ref}`);
          const dims = imageSize(data) ?? { w: 600, h: 300 };
          // 类型：引用名是 `pending-*` 就是素材占位（名称权威），否则看调用方从 spec 里解的。
          const kind: FigureKind = figureKindOfRef(block.ref) === 'pending'
            ? 'pending'
            : (kindByRef.get(block.ref.replace(/\\/g, '/')) ?? 'unknown');
          const fit = fitFigureSize({ kind, dims, maxWidthPx: figureWidthPx });
          // 为保 9pt 往放宽阶梯上让过档：记下来，最后汇总成一条体检。
          if (fit.relaxedSteps > 0) {
            oversizedFigures.push({
              label: caption?.label ?? (block.alt || block.ref),
              height: fit.height,
              suggested: fit.suggestedCapPx,
            });
          }
          const captionAbove = Boolean(caption) && profile.captionPlacement.figure === 'above';
          // 图题在图上时：题注先出（keepNext 把它和下面的图绑在一起）。
          if (captionAbove) children.push(captionParagraph(caption!, 'figure', { keepNext: true }));
          children.push(new Paragraph({
            alignment: AlignmentType.CENTER,
            indent: { firstLineChars: 0, firstLine: 0 },
            // D5：图前留白 12pt（以前没有 before，图紧贴正文末行）。
            spacing: { before: 240, after: 0 },
            pageBreakBefore: breakBefore || undefined,
            keepNext: caption && !captionAbove ? true : undefined,
            children: [new ImageRun({
              type: 'png',
              data: new Uint8Array(data),
              // docx takes px @96dpi here (1px = 9525 EMU), not raster pixels.
              // 宽高已按类型上限等比缩过（`fitFigureSize`）：段落居中，图跟着居中。
              transformation: { width: fit.width, height: fit.height },
              altText: { name: block.alt || block.ref, title: block.alt || '图', description: block.alt || '' },
            })],
          }));
          // 图题在图下方（默认）：`图 1-1 {alt}`，居中、宋体五号、带 bookmark。
          if (caption && !captionAbove) children.push(captionParagraph(caption, 'figure'));
          break;
        }
        case 'tableNote':
          // 表下注（规范 C7）：`[^表 8-1] 数据来源：…` 渲染成小五宋体（9pt）、灰、
          // 左对齐、与表格间距 3pt；`[^…]` 只是锚，不印；「注：」也不印。
          children.push(tableNoteParagraph(block.text));
          break;
        case 'bullet':
          children.push(new Paragraph({
            pageBreakBefore: breakBefore || undefined,
            spacing: textSpacing,
            // 列表不能继承正文的首行缩进：显式清零，整体左缩进 480 twip（约 0.85cm）。
            indent: { firstLine: 0, firstLineChars: 0, left: 480 },
            children: [new TextRun({ text: '• ' }), ...inlineRuns(text)],
          }));
          break;
        case 'ordered':
          // 真 Word 编号列表：序号由 numbering 生成，不能以文本形式留在段落里。
          children.push(new Paragraph({
            pageBreakBefore: breakBefore || undefined,
            spacing: textSpacing,
            indent: { firstLine: 0, firstLineChars: 0, left: 480 },
            numbering: { reference: `bid-ordered-${(orderedListOf.get(index) ?? 1) - 1}`, level: 0 },
            children: inlineRuns(text),
          }));
          break;
        case 'quote':
          children.push(new Paragraph({
            pageBreakBefore: breakBefore || undefined,
            spacing: textSpacing,
            indent: { left: 480, firstLineChars: 0, firstLine: 0 },
            border: { left: { style: BorderStyle.SINGLE, size: 12, color: 'A6A6A6', space: 8 } },
            children: inlineRuns(text),
          }));
          break;
        default:
          children.push(new Paragraph({
            pageBreakBefore: breakBefore || undefined,
            spacing: textSpacing,
            indent: bodyIndent,
            children: inlineRuns(text),
          }));
      }
    }
    if (oversizedFigures.length) {
      // 一条汇总，不是每张图一行：数据图天然就贴着 9pt 下限，不然导出体检会变成噪声。
      const names = oversizedFigures.slice(0, 3).map((f) => `${f.label}（${f.height}px）`).join('、');
      const more = oversizedFigures.length > 3 ? ` 等 ${oversizedFigures.length} 张` : '';
      warnings.push(
        `这 ${oversizedFigures.length} 张图超出建议高度（${oversizedFigures[0].suggested}px）：` +
        `${names}${more} 为保可读性（图内最小字号 9.5pt）已放宽高度上限；要更矮的图需改出图模板。`,
      );
    }

    // ── 页眉：项目名（宋体 9pt 居中 + 下框线），封面（首页）不显示 ────────
    const headerText = (profile.headerText ?? '').trim() || title.trim();
    const pageHeader = new Header({
      children: [new Paragraph({
        alignment: AlignmentType.CENTER,
        indent: { firstLineChars: 0, firstLine: 0 },
        // P1-10：页眉下框线 0.75pt(sz 6) → 0.5pt(sz 4)，规范 E4 建议值。
        border: { bottom: { style: BorderStyle.SINGLE, size: 4, color: '000000', space: 1 } },
        children: [new TextRun({ text: headerText, font: profile.font, size: profile.headerSizeHalfPt })],
      })],
    });
    const emptyHeader = new Header({ children: [new Paragraph({ children: [] })] });

    // ── 页脚（P1-11 分节）：封面无页眉页脚；目录用罗马数字独立序列；正文从第 1 页。
    // 正文的「共 Y 页」用 SECTIONPAGES（本节页数），不能再写 NUMPAGES——它含封面与目录。
    const footerType = { font: profile.font, size: profile.footerSizeHalfPt };
    const countCover = profile.pageNumbering.countCover;
    const emptyFooter = new Footer({ children: [new Paragraph({ children: [] })] });
    const frontFooter = profile.pageNumbering.shown
      ? new Footer({
        children: [new Paragraph({
          alignment: AlignmentType.CENTER,
          indent: { firstLineChars: 0, firstLine: 0 },
          children: [
            new TextRun({ text: '第 ', ...footerType }),
            new TextRun({ children: [PageNumber.CURRENT], ...footerType }),
            new TextRun({ text: ' 页', ...footerType }),
          ],
        })],
      })
      : emptyFooter;
    const bodyFooter = profile.pageNumbering.shown
      ? new Footer({
        children: [new Paragraph({
          alignment: AlignmentType.CENTER,
          indent: { firstLineChars: 0, firstLine: 0 },
          children: [
            new TextRun({ text: '第 ', ...footerType }),
            new TextRun({ children: [PageNumber.CURRENT], ...footerType }),
            ...(countCover
              ? [
                new TextRun({ text: ' 页 / 共 ', ...footerType }),
                new TextRun({ children: [PageNumber.TOTAL_PAGES_IN_SECTION], ...footerType }),
                new TextRun({ text: ' 页', ...footerType }),
              ]
              : [new TextRun({ text: ' 页', ...footerType })]),
          ],
        })],
      })
      : emptyFooter;

    // ── 样式：中文投标默认规格（字体三元组 + 小四 + 1.5 倍行距 + 首行缩进 2 字）──
    // B4：标题段间距梯度（上松下紧）——段前 > 段后，标题才「属于」下面的正文。
    // 硬编码在 compile 层，不进 profile：招标文件只规定字号字体，不规定段间距。
    const HEADING_SPACING = {
      h1: { before: 480, after: 240 },
      h2: { before: 240, after: 120 },
      h3: { before: 120, after: 60 },
      h4: { before: 60, after: 0 },
    } as const;
    const headingStyle = (
      size: number,
      spacing: { before: number; after: number },
      opts: { font?: DocxFormatProfile['font']; bold?: boolean } = {},
    ) => ({
      run: {
        font: opts.font ?? profile.headingFont,
        size,
        bold: opts.bold ?? false,
        color: '000000',
      },
      paragraph: {
        spacing,
        keepNext: true,
        widowControl: true,
        indent: { firstLineChars: 0, firstLine: 0 },
      },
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
          heading1: headingStyle(profile.headingSizesHalfPt.h1, HEADING_SPACING.h1),
          heading2: headingStyle(profile.headingSizesHalfPt.h2, HEADING_SPACING.h2),
          heading3: headingStyle(profile.headingSizesHalfPt.h3, HEADING_SPACING.h3),
          // B2：四级标题必须与三级「看起来不一样」——宋体加粗小四（黑体常规留给 1–3 级）。
          heading4: headingStyle(profile.headingSizesHalfPt.h3, HEADING_SPACING.h4, {
            font: profile.font,
            bold: true,
          }),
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
      sections: (() => {
        const pageBase = {
          size: {
            width: profile.page.width,
            height: profile.page.height,
            orientation: profile.page.orientation,
          },
          margin: { ...profile.margins },
        };
        const coverChildren = children.slice(0, coverEnd);
        const frontChildren = children.slice(coverEnd, frontEnd);
        const bodyChildren = children.slice(frontEnd);
        const sections: Array<import('docx').ISectionOptions> = [{
          properties: { page: pageBase },
          headers: { default: emptyHeader },
          footers: { default: emptyFooter },
          children: coverChildren,
        }];
        if (frontChildren.length > 0) {
          sections.push({
            properties: {
              type: SectionType.NEXT_PAGE,
              page: {
                ...pageBase,
                ...(profile.pageNumbering.shown
                  ? { pageNumbers: { start: 1, formatType: NumberFormat.LOWER_ROMAN } }
                  : {}),
              },
            },
            headers: { default: pageHeader },
            footers: { default: frontFooter },
            children: frontChildren,
          });
        }
        sections.push({
          properties: {
            type: SectionType.NEXT_PAGE,
            page: {
              ...pageBase,
              ...(profile.pageNumbering.shown
                ? { pageNumbers: { start: 1, formatType: NumberFormat.DECIMAL } }
                : {}),
            },
          },
          headers: { default: pageHeader },
          footers: { default: bodyFooter },
          children: bodyChildren,
        });
        return sections;
      })(),
    });
    const docx = await Packer.toBuffer(doc);
    // 「共 N 处素材待人工替换」清单（P0-4）：占位图 + 封面字段。
    // 占位图允许导出（owner 口径：导出后人工替换），但清单必须一并给出。
    const materials = pendingMaterials(
      { blocks, numbering },
      coverFields,
    );
    return {
      ok: true,
      docx: Buffer.from(docx),
      warnings,
      labels: labelsOf(numbering),
      materials,
      tocTargets: pageTargets,
      tocEntryCount: toc.length + realFigures.length + numbering.tables.length,
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error), warnings: [] };
  }
}
