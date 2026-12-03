/**
 * 导出格式摘要 — 让用户看见「这次导出到底按哪套格式走」的口径。
 *
 * 主进程在导出前把 `input/requirements.json` 的 `kind:'format'` 条目解成一份 profile
 * （`electron/main/security/docx-compile-profile.ts`），摘要行就由这里生成；渲染层把
 * `CompileFormatSummary` 原样显示在导出提示里，**不在界面侧重算**——两处各算一遍迟早
 * 出现「界面说宋体、文件里是仿宋」。
 *
 * 只依赖 profile 的字段，不 import 主进程模块：渲染层也要（间接）用到这份类型。
 */
import { TWIP_PER_CM } from './docx-metrics.js';

/** 摘要需要的 profile 片段（`DocxFormatProfile` 结构上兼容）。 */
export interface FormatSummaryProfile {
  font: { eastAsia: string };
  bodySizeHalfPt: number;
  line: number;
  lineRule: 'auto' | 'exact' | 'atLeast';
  margins: { left: number; gutter: number };
  figureNumbering: string;
  captionPlacement: { figure: 'above' | 'below'; table: 'above' | 'below' };
  pageNumbering: { shown: boolean; countCover: boolean };
}

/** 一条招标格式要求 → 落到了哪些设置。 */
export interface CompileFormatBinding {
  /** 要求原文（原样，供人工核对）。 */
  text: string;
  /** 落到的设置（人话）；空数组 = 识别了但与默认值一致（没有改动）。 */
  settings: string[];
}

/** 导出结果里回给界面的格式摘要。 */
export interface CompileFormatSummary {
  /** 一行摘要，含前缀：`本次导出格式：宋体小四 / 1.5 倍行距 / …`。 */
  line: string;
  /** false = 没有 `kind:'format'` 要求（或读不到 requirements.json），走默认中文投标格式。 */
  fromRequirements: boolean;
  /** `kind:'format'` 的条目总数（含识别不了的）。 */
  requirementCount: number;
  /** 识别不了的条目原文（不猜，交人工核对）。 */
  unresolved: string[];
  /** 逐条：要求 → 设置。 */
  bindings: CompileFormatBinding[];
}

/** 中文号数 ← half-point（只用于摘要；未收录的按「N 磅」显示）。 */
const SIZE_LABELS: Array<[number, string]> = [
  [18, '小五'],
  [21, '五号'],
  [24, '小四'],
  [28, '四号'],
  [30, '小三'],
  [32, '三号'],
  [36, '小二'],
  [44, '二号'],
];

/** half-point → 「小四」/「13 磅」。 */
export function sizeLabelOf(halfPt: number): string {
  const hit = SIZE_LABELS.find(([value]) => value === halfPt);
  return hit ? hit[1] : `${halfPt % 2 === 0 ? halfPt / 2 : (halfPt / 2).toFixed(1)} 磅`;
}

/** twip → 「3.17cm」（两三位小数，够人工核对页边距）。 */
export function cmLabelOf(twip: number): string {
  return `${(twip / TWIP_PER_CM).toFixed(2)}cm`;
}

/** 行距 → 「1.5 倍行距」/「固定 22 磅行距」/「单倍行距」。 */
export function lineLabelOf(line: number, lineRule: 'auto' | 'exact' | 'atLeast'): string {
  if (lineRule === 'auto') {
    if (line === 240) return '单倍行距';
    const multiple = line / 240;
    return `${Number.isInteger(multiple) ? multiple : multiple.toFixed(2)} 倍行距`;
  }
  const pounds = line / 20;
  const value = Number.isInteger(pounds) ? pounds : pounds.toFixed(1);
  return lineRule === 'atLeast' ? `最小 ${value} 磅行距` : `固定 ${value} 磅行距`;
}

/** 题注位置 → 「表题在表上」。 */
export function captionPlacementLabelOf(placement: { figure: 'above' | 'below'; table: 'above' | 'below' }): string {
  const table = placement.table === 'above' ? '表题在表上' : '表题在表下';
  if (placement.figure === 'below') return table;
  return `${table}、图题在图下改为图上`;
}

/** 「宋体小四」：正文字体 + 正文字号，摘要把两件事并成一项（招标条款里也是一起写的）。 */
export function bodyLabelOf(profile: FormatSummaryProfile): string {
  return `${profile.font.eastAsia}${sizeLabelOf(profile.bodySizeHalfPt)}`;
}

/**
 * 摘要主体（不含「本次导出格式：」前缀）：`宋体小四 / 1.5 倍行距 / 左边距 3.17cm / 图号 1-1`。
 *
 * 只列**会让人一眼看出差异**的四项：正文字体字号、行距、左边距、图号。装订线/题注位置/
 * 页码这类只有非默认值时才追加，默认导出不该变成一长串读完没人看的清单。
 */
export function describeFormatProfile(profile: FormatSummaryProfile): string {
  const parts = [
    bodyLabelOf(profile),
    lineLabelOf(profile.line, profile.lineRule),
    `左边距 ${cmLabelOf(profile.margins.left)}`,
    `图号 ${profile.figureNumbering}`,
  ];
  if (profile.margins.gutter > 0) parts.push(`装订线 ${cmLabelOf(profile.margins.gutter)}`);
  if (profile.captionPlacement.table === 'below' || profile.captionPlacement.figure === 'above') {
    parts.push(captionPlacementLabelOf(profile.captionPlacement));
  }
  if (!profile.pageNumbering.shown) parts.push('无页码');
  else if (!profile.pageNumbering.countCover) parts.push('封面不计页码');
  return parts.join(' / ');
}
