/**
 * 数据图 / 甘特图的 **HTML+内联 SVG 模板**（手写，不引 ECharts）。
 *
 * 三条设计约束（决定了下面的写法）：
 *
 * 1. **只画 spec 给的数**：不插值、不"合理推测"、不把 0 当缺失。缺失就是 `null`，
 *    那一根柱/那一个点不画；0 就是 0，照常画一条零高柱并标 0。
 * 2. **确定性**：没有 `Date.now()` / 随机 id / 动画 / 外部字体。pattern / marker 的 id
 *    都是按系列下标拼出来的常量；同一 spec 两次渲染出同一份字符串（打印口径见
 *    `shared/figure-print.ts`）。坐标全部由本模块**算**出来，不靠运行时测量——
 *    所以布局盒高度也是算出来的（`chartFigure().height`）。
 * 3. **黑白可读**：颜色只是第一标识，第二标识是纹理/线型/点形——
 *    柱用斜纹填充密度，线用 dash + 点形状，饼用纹理 + 百分比标签，雷达用 dash + 顶点形状。
 *    把图转灰度后仍然能区分系列（`spike/p2a/out/bw-contact-sheet.png` 是证据）。
 *
 * 为什么 svg 而不是像结构图那样用 flex 盒子：数据图要的是**坐标精确**（网格线、
 * 扇区角度、折线拐点、甘特条与时间轴刻度对齐）。这些用 CSS 盒子做只能近似，
 * 而 SVG 的 `<text>` 不折行这个毛病在这里可控——标签是我们自己按像素量过的，
 * 放过不下就换行（`fitLines`）、竖排或省略，不像结构图那样是不可预知的长中文。
 */
import { EXPORT_PALETTE, type DiagramSpec, type FigureType, isDataFigure } from './figure-converter.js';
import { FIGURE_BODY_WIDTH_PX } from '../../../shared/figure-print.js';
import { FONT, LINE, esc, lineCount, textWidth, tokensOf } from './figure-frame.js';

/** 图体内边距：左右各 16px（与标题区的视觉留白对齐）。 */
const CHART_PAD = 16;
/** SVG 画布宽（= 版心 − 两侧内边距）。 */
const CHART_W = FIGURE_BODY_WIDTH_PX - CHART_PAD * 2;
/** 绘图区高度（不含图例与类目名）。 */
const PLOT_H = 240;
/** 图例行高（与 11.5px 字号的整数行高一致）。 */
const LEGEND_H = 18;

const P = EXPORT_PALETTE;
const INK = P.text;
const INK2 = P.textSecondary;
const GRID = P.neutral.rule;
const AXIS = P.neutral.line;

/** 数据图的右上角标签：有单位就显示单位（结构图那边显示类型名）。 */
export function dataKindOf(spec: DiagramSpec): string {
  if (spec.type !== 'gantt' && spec.unit) return `单位：${spec.unit}`;
  return KIND[spec.type];
}

const KIND: Record<FigureType, string> = {
  architecture: '架构图',
  topology: '网络拓扑',
  flowchart: '流程图',
  sequence: '时序图',
  'chart-bar': '柱状图',
  'chart-line': '折线图',
  'chart-pie': '饼图',
  'chart-radar': '雷达图',
  gantt: '甘特图',
};

export interface ChartFigure {
  /** 内联 SVG（画布宽 `CHART_W`，高度算出来）。 */
  svg: string;
  /** 模板专属的几条样式（`.body.chart` 等）；共用框在 `figure-frame.ts`。 */
  css: string;
  /** 页脚：左边一行概览，右边**数据来源**（宋体 11.5px 灰，右下角）。 */
  footer: string;
  /** 图体高度（不含标题区/页脚，由 `toHtml()` 加起来）。 */
  height: number;
}

/* ── 数值与文字 ─────────────────────────────────────────────────────────── */

/** 数值标签：按原值显示，超过 3 位小数截到 2 位（末尾 0 去掉，不补零、不换算单位）。 */
export function formatValue(value: number): string {
  if (!Number.isFinite(value)) return '';
  if (Number.isInteger(value)) return String(value);
  return value.toFixed(2).replace(/\.?0+$/, '');
}

/** 按宽度切行（最多 maxLines），超出部分截断加省略号：标签不重叠的第一道闸。 */
function fitLines(text: string, maxWidth: number, fontPx: number, maxLines: number): string[] {
  const tokens = tokensOf(text).filter((token) => token !== ' ');
  const lines: string[] = [];
  let line = '';
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (textWidth(line + token, fontPx) <= maxWidth) {
      line += token;
      continue;
    }
    if (line) {
      lines.push(line);
      line = '';
      if (lines.length >= maxLines) break;
    }
    if (textWidth(token, fontPx) > maxWidth) {
      // 单个 token 比整行还宽（超长英文型号名）：硬切。
      let piece = '';
      for (const ch of token) {
        if (textWidth(`${piece}${ch}…`, fontPx) > maxWidth) break;
        piece += ch;
      }
      lines.push(`${piece}…`);
      line = '';
      if (lines.length >= maxLines) break;
      continue;
    }
    line = token;
  }
  if (line && lines.length < maxLines) lines.push(line);
  if (lines.length === maxLines) {
    // 还有没排下的内容 → 最后一行补省略号（只截显示，不改 spec 里的字）。
    const used = lines.join('');
    const total = tokens.join('');
    if (used.length < total.length && !lines[lines.length - 1].endsWith('…')) {
      let last = lines[maxLines - 1];
      while (last && textWidth(`${last}…`, fontPx) > maxWidth) last = last.slice(0, -1);
      lines[maxLines - 1] = `${last}…`;
    }
  }
  return lines;
}

/** 单行截断（甘特图左侧任务名）。 */
function fitOneLine(text: string, maxWidth: number, fontPx: number): string {
  if (textWidth(text, fontPx) <= maxWidth) return text;
  let out = '';
  for (const ch of text) {
    if (textWidth(`${out}${ch}…`, fontPx) > maxWidth) break;
    out += ch;
  }
  return `${out}…`;
}

function text(x: number, y: number, content: string, opts: TextOpts = {}): string {
  const size = opts.size ?? FONT.sub;
  const fills = opts.fill ?? INK2;
  const anchor = opts.anchor ? ` text-anchor="${opts.anchor}"` : '';
  const weight = opts.bold ? ' font-weight="700"' : '';
  const rotate = opts.rotate ? ` transform="rotate(${opts.rotate} ${x} ${y})"` : '';
  const fill = opts.fillExpr ? ` fill="${opts.fillExpr}"` : ` fill="${fills}"`;
  return `<text x="${x}" y="${y}" font-size="${size}"${weight}${anchor}${fill}${rotate}>${esc(content)}</text>`;
}

interface TextOpts {
  size?: number;
  fill?: string;
  fillExpr?: string;
  anchor?: 'start' | 'middle' | 'end';
  bold?: boolean;
  rotate?: number;
}

/* ── 系列样式：颜色 + 第二标识（纹理 / dash / 点形）────────────────────── */

const SERIES_STROKE: readonly string[] = P.series;
const SERIES_FILL: readonly string[] = [
  P.canvas.blue.fill,
  P.canvas.green.fill,
  P.canvas.orange.fill,
  P.neutral.rule,
  P.neutral.rule,
];
/** 折线线型：实线 / 长虚线 / 点线 / 点划线 / 短虚线（黑白下也分得开）。 */
const SERIES_DASH: readonly string[] = ['', '7 3', '2 2', '9 3 2 3', '4 2'];
/** 点形状：圆 / 方 / 三角 / 菱形 / 叉。 */
const SERIES_MARK: readonly string[] = ['circle', 'square', 'triangle', 'diamond', 'cross'];

function strokeOf(index: number): string {
  return SERIES_STROKE[index % SERIES_STROKE.length];
}

function fillOf(index: number): string {
  return SERIES_FILL[index % SERIES_FILL.length];
}

/**
 * 纹理定义（每个系列一片 `<pattern>`）。下标 0 是实心（无纹理），
 * 1 斜纹、2 交叉纹、3 横纹、4 点纹——灰度打印时靠密度区分。
 */
function patternDef(id: string, index: number): string {
  const color = strokeOf(index);
  switch (index % 5) {
    case 1:
      return `<pattern id="${id}" width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="7" stroke="${color}" stroke-width="1.2"/></pattern>`;
    case 2:
      return `<pattern id="${id}" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="6" stroke="${color}" stroke-width="1"/><line x1="0" y1="0" x2="6" y2="0" stroke="${color}" stroke-width="1"/></pattern>`;
    case 3:
      return `<pattern id="${id}" width="5" height="5" patternUnits="userSpaceOnUse"><line x1="0" y1="1" x2="5" y2="1" stroke="${color}" stroke-width="1.2"/></pattern>`;
    case 4:
      return `<pattern id="${id}" width="6" height="6" patternUnits="userSpaceOnUse"><circle cx="3" cy="3" r="1.1" fill="${color}"/></pattern>`;
    default:
      return '';
  }
}

/** 一个系列在图例里的色块（实心底 + 纹理，和柱/扇区/条一致）。 */
function swatch(x: number, y: number, index: number, id: string): string {
  const pattern = index % 5 === 0 ? '' : ` fill="url(#${id})"`;
  return `<rect x="${x}" y="${y}" width="14" height="10" rx="2" fill="${fillOf(index)}" stroke="${strokeOf(index)}" stroke-width="1.2"/>${
    pattern ? `<rect x="${x}" y="${y}" width="14" height="10" rx="2"${pattern}/>` : ''
  }`;
}

interface LegendPlan {
  html: string;
  height: number;
}

/** 图例：从左往右排，超过画布宽就换行（行数参与高度计算）。 */
function legendOf(first: number, names: string[]): LegendPlan {
  if (!names.length) return { html: '', height: 0 };
  const parts: string[] = [];
  let x = 0;
  let row = 0;
  names.forEach((name, position) => {
    const index = first + position;
    const label = `${name}`;
    const width = 14 + 6 + textWidth(label, FONT.sub) + 16;
    if (x > 0 && x + width > CHART_W) {
      row += 1;
      x = 0;
    }
    const y = row * LEGEND_H + 2;
    parts.push(swatch(x, y + 2, index, `pt-${index}`));
    parts.push(text(x + 20, y + 11, label, { size: FONT.sub, fill: INK2 }));
    x += width;
  });
  return { html: parts.join(''), height: (row + 1) * LEGEND_H };
}

/** 图例 + 纹理的 `<defs>`（id 是常量，保证确定性）。 */
function defsOf(first: number, count: number): string {
  const defs: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const def = patternDef(`pt-${first + i}`, first + i);
    if (def) defs.push(def);
  }
  return defs.length ? `<defs>${defs.join('')}</defs>` : '';
}

/* ── 坐标轴 ─────────────────────────────────────────────────────────────── */

interface Scale {
  min: number;
  max: number;
  ticks: number[];
}

/** 1 / 2 / 2.5 / 5 × 10^k 的"整齐"刻度（投标图不要 0.37 这种刻度）。 */
function niceStep(range: number, target: number): number {
  if (!Number.isFinite(range) || range <= 0) return 1;
  const rough = range / Math.max(1, target);
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  const normalized = rough / magnitude;
  const step = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 2.5 ? 2.5 : normalized <= 5 ? 5 : 10;
  return step * magnitude;
}

function scaleOf(values: number[], target = 4, zeroBaseline = true): Scale {
  const finite = values.filter((value) => Number.isFinite(value));
  const rawMax = finite.length ? Math.max(...finite) : 0;
  const rawMin = finite.length ? Math.min(...finite) : 0;
  const min = zeroBaseline ? Math.min(0, rawMin) : rawMin;
  const max = Math.max(rawMax, min + 1, 1e-9);
  const step = niceStep(max - min, target);
  const low = Math.floor(min / step) * step;
  const high = Math.ceil(max / step) * step;
  const ticks: number[] = [];
  // 用整数倍步长累加，避免 0.1+0.2 的浮点毛刺进刻度标签。
  const first = Math.round(low / step);
  const last = Math.round(high / step);
  for (let k = first; k <= last; k += 1) ticks.push(Number((k * step).toFixed(10)));
  const top = high === low ? low + step : high;
  // 顶部留白 12%：最高那根柱/那个点的数值标签必须写在自己上方，不留白就写不下。
  return { min: low, max: top + (top - low) * 0.12, ticks };
}

interface AxisPlan {
  /** 绘图区左边界（= y 轴标签宽度 + 间距）。 */
  x: number;
  /** 绘图区宽度。 */
  width: number;
  /** 顶部 y（绘图区上边）。 */
  top: number;
  /** 底部 y（绘图区下边 = 最低刻度线）。 */
  bottom: number;
  scale: Scale;
  /** 值 → 像素 y。 */
  y: (value: number) => number;
  /** 网格线 + 轴标签（不含类目名）。 */
  grid: string;
}

function axisOf(values: number[], left: number, top: number, height: number, zeroBaseline = true): AxisPlan {
  const scale = scaleOf(values, 4, zeroBaseline);
  const gutter = Math.max(...scale.ticks.map((tick) => textWidth(formatValue(tick), FONT.sub))) + 10;
  const x = left + gutter;
  const width = Math.max(80, left + CHART_W - x - 4);
  const bottom = top + height;
  const span = scale.max - scale.min || 1;
  const y = (value: number) => bottom - ((value - scale.min) / span) * height;
  const lines: string[] = [];
  for (const tick of scale.ticks) {
    const ty = Math.round(y(tick) * 100) / 100;
    lines.push(`<line x1="${x}" y1="${ty}" x2="${x + width}" y2="${ty}" stroke="${GRID}" stroke-width="1"/>`);
    lines.push(text(x - 6, ty + 4, formatValue(tick), { size: FONT.sub, fill: INK2, anchor: 'end' }));
  }
  // 零轴（负值图才有意义）加粗一档：正负分开看。
  if (scale.min < 0) {
    const zy = Math.round(y(0) * 100) / 100;
    lines.push(`<line x1="${x}" y1="${zy}" x2="${x + width}" y2="${zy}" stroke="${AXIS}" stroke-width="1.2"/>`);
  }
  return { x, width, top, bottom, scale, y, grid: lines.join('') };
}

/* ── 柱状图 ─────────────────────────────────────────────────────────────── */

function barChart(spec: DiagramSpec): ChartFigure {
  const categories = spec.categories ?? [];
  const series = spec.series ?? [];
  const stacked = spec.stacked === true;
  const showValues = spec.showValues !== false;
  if (!categories.length || !series.length) return emptyFigure('（没有类目数据：spec 缺 categories 或 series）');

  const n = categories.length;
  const m = series.length;
  const values: Array<Array<number | null>> = series.map((s) =>
    categories.map((_, ci) => (typeof s.values[ci] === 'number' ? (s.values[ci] as number) : null)),
  );
  // 堆叠：类目总高 = 各系列非缺失值之和（负值不堆，堆叠图不画负段）。
  const totals = categories.map((_, ci) => {
    if (!stacked) {
      let peak = 0;
      for (let si = 0; si < m; si += 1) {
        const value = values[si][ci];
        if (typeof value === 'number') peak = Math.max(peak, value);
      }
      return peak;
    }
    let sum = 0;
    for (let si = 0; si < m; si += 1) {
      const value = values[si][ci];
      if (typeof value === 'number' && value > 0) sum += value;
    }
    return sum;
  });

  const legend = legendOf(0, series.map((s) => s.name));
  const axisValues = stacked ? totals : values.flat().filter((value): value is number => typeof value === 'number');
  const axis = axisOf(axisValues.length ? axisValues : [0], 0, legend.height, PLOT_H);

  const slotW = axis.width / n;
  const innerW = Math.max(6, slotW - 12);
  const barW = stacked ? innerW : Math.max(2, (innerW - (m - 1) * 3) / m);
  // 类目名：放过两行；两行还放不下就截断加省略号（不转 45°——投标图里竖排中文更难读）。
  const labelLines = Math.max(1, ...categories.map((name) => fitLines(name, innerW, FONT.sub, 2).length));
  const labelH = labelLines * LINE.sub + 8;
  const height = legend.height + PLOT_H + labelH;

  const parts: string[] = [];
  parts.push(axis.grid);
  for (let ci = 0; ci < n; ci += 1) {
    const slotX = axis.x + ci * slotW;
    if (stacked) {
      let cumulative = 0;
      for (let si = 0; si < m; si += 1) {
        const value = values[si][ci];
        if (typeof value !== 'number' || value <= 0) continue;
        const yTop = axis.y(cumulative + value);
        const yBottom = axis.y(cumulative);
        cumulative += value;
        const h = Math.max(0, yBottom - yTop);
        if (h <= 0) continue;
        parts.push(barRect(slotX + 6, yTop, barW, h, si));
        // 段内数值：段高 ≥ 16px 且放得下才写（否则只靠顶部合计，宁可少写也不重叠）。
        const label = formatValue(value);
        if (showValues && h >= 16 && textWidth(` ${label} `, FONT.sub) <= barW) {
          parts.push(text(slotX + 6 + barW / 2, yTop + h / 2 + 4, label, { size: FONT.sub, fill: INK, anchor: 'middle' }));
        }
      }
      if (showValues && totals[ci] > 0) {
        parts.push(text(slotX + 6 + barW / 2, axis.y(totals[ci]) - 5, formatValue(totals[ci]), {
          size: FONT.sub, fill: INK, anchor: 'middle', bold: true,
        }));
      }
    } else {
      for (let si = 0; si < m; si += 1) {
        const value = values[si][ci];
        if (typeof value !== 'number') continue;
        const barX = slotX + 6 + si * (barW + 3);
        const yValue = axis.y(value);
        const yZero = axis.y(0);
        const top = Math.min(yValue, yZero);
        const h = Math.abs(yZero - yValue);
        if (h > 0) parts.push(barRect(barX, top, barW, h, si));
        if (!showValues) continue;
        const label = formatValue(value);
        const labelW = textWidth(label, FONT.sub);
        const centerX = barX + barW / 2;
        const labelY = value >= 0 ? top - 5 : top + h + 12;
        if (barW >= labelW + 2) {
          parts.push(text(centerX, labelY, label, { size: FONT.sub, fill: INK, anchor: 'middle' }));
        } else if (barW >= 9) {
          // 窄柱：数值竖排（rotate -90），贴柱顶内侧；再窄就省略（二选一：竖排优先，省略兜底）。
          parts.push(text(centerX + 3.5, top - 3, label, { size: FONT.sub, fill: INK, anchor: 'start', rotate: -90 }));
        }
      }
    }
    // 类目名（最多两行，居中）
    const lines = fitLines(categories[ci], innerW, FONT.sub, 2);
    lines.forEach((line, li) => {
      parts.push(text(slotX + slotW / 2, axis.bottom + 16 + li * LINE.sub, line, {
        size: FONT.sub, fill: INK2, anchor: 'middle',
      }));
    });
  }
  // 横向基线（0 或最低刻度）
  parts.push(`<line x1="${axis.x}" y1="${axis.bottom}" x2="${axis.x + axis.width}" y2="${axis.bottom}" stroke="${AXIS}" stroke-width="1.2"/>`);

  const summary = `${m} 个系列 · ${n} 个类目${stacked ? ' · 堆叠' : ''}`;
  return figure(spec, height, defsOf(0, m) + legend.html + parts.join(''), summary);
}

/** 一根柱：浅色底 + 描边 + 纹理（黑白可读的第二标识）。 */
function barRect(x: number, y: number, w: number, h: number, index: number): string {
  const id = `pt-${index}`;
  const overlay = index % 5 === 0 ? '' : `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="url(#${id})"/>`;
  return `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${fillOf(index)}" stroke="${strokeOf(index)}" stroke-width="1.2"/>${overlay}`;
}

/* ── 折线图 ─────────────────────────────────────────────────────────────── */

function lineChart(spec: DiagramSpec): ChartFigure {
  const categories = spec.categories ?? [];
  const series = spec.series ?? [];
  const showValues = spec.showValues !== false;
  const smooth = spec.smooth === true;
  if (!categories.length || !series.length) return emptyFigure('（没有类目数据：spec 缺 categories 或 series）');

  const n = categories.length;
  const m = series.length;
  const legend = legendOf(0, series.map((s) => s.name));
  const all = series.flatMap((s) => s.values.filter((value): value is number => typeof value === 'number'));
  // 折线不强行从 0 起：可用率 99.5~99.99 从 0 起画就是一条贴顶的直线（看图的人什么也读不出）。
  const axis = axisOf(all.length ? all : [0], 0, legend.height, PLOT_H, false);
  const slotW = axis.width / n;
  const step = n > 1 ? axis.width / (n - 1) : 0;
  const xOf = (ci: number) => (n > 1 ? axis.x + ci * step : axis.x + axis.width / 2);
  // 首尾两个类目要贴边对齐（middle 锚定会让标签越出画布右边，也会压到 y 轴刻度）。
  const edgeAnchor = (ci: number): 'start' | 'middle' | 'end' =>
    (n === 1 ? 'middle' : ci === 0 ? 'start' : ci === n - 1 ? 'end' : 'middle');

  const labelLines = Math.max(1, ...categories.map((name) => fitLines(name, Math.max(30, slotW - 4), FONT.sub, 2).length));
  const labelH = labelLines * LINE.sub + 8;
  const height = legend.height + PLOT_H + labelH;

  const parts: string[] = [];
  parts.push(axis.grid);
  // 数值标签防重叠：同一个 x 附近已经放过标签就往上抬一层，两层都撞就省略。
  const placed: Array<{ x: number; w: number; tier: number }> = [];
  series.forEach((s, si) => {
    const points = categories.map((_, ci) => {
      const value = s.values[ci];
      return typeof value === 'number' ? { x: xOf(ci), y: axis.y(value), value } : null;
    });
    const solid = points.filter((point): point is { x: number; y: number; value: number } => point !== null);
    if (!solid.length) return;
    const dash = SERIES_DASH[si % SERIES_DASH.length];
    const dashAttr = dash ? ` stroke-dasharray="${dash}"` : '';
    parts.push(
      `<path d="${pathOf(solid, smooth)}" fill="none" stroke="${strokeOf(si)}" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"${dashAttr}/>`,
    );
    solid.forEach((point) => parts.push(markerOf(point.x, point.y, si)));
    if (!showValues) return;
    solid.forEach((point, ci) => {
      const label = formatValue(point.value);
      const w = textWidth(label, FONT.sub);
      if (w + 4 > slotW) return; // 类目太密：整张图就别写数值了（写上去必撞）
      let tier = 0;
      while (tier < 2 && placed.some((p) => p.x === point.x && p.tier === tier)) tier += 1;
      if (tier >= 2) return;
      placed.push({ x: point.x, w, tier });
      const labelY = point.y - 7 - tier * LINE.sub;
      parts.push(text(point.x, labelY, label, { size: FONT.sub, fill: INK, anchor: edgeAnchor(ci) }));
    });
  });
  parts.push(`<line x1="${axis.x}" y1="${axis.bottom}" x2="${axis.x + axis.width}" y2="${axis.bottom}" stroke="${AXIS}" stroke-width="1.2"/>`);
  categories.forEach((name, ci) => {
    fitLines(name, Math.max(30, slotW - 4), FONT.sub, 2).forEach((line, li) => {
      parts.push(text(xOf(ci), axis.bottom + 16 + li * LINE.sub, line, {
        size: FONT.sub, fill: INK2, anchor: edgeAnchor(ci),
      }));
    });
  });

  const summary = `${m} 个系列 · ${n} 个类目`;
  return figure(spec, height, defsOf(0, m) + legend.html + parts.join(''), summary);
}

/** 折线路径：默认直线；`smooth:true` 时才用 Catmull-Rom → 三次贝塞尔（确定性）。 */
function pathOf(points: Array<{ x: number; y: number }>, smooth: boolean): string {
  if (!points.length) return '';
  const round = (value: number) => Math.round(value * 100) / 100;
  if (points.length === 1) return `M${round(points[0].x)} ${round(points[0].y)}`;
  if (!smooth) {
    return points.map((point, i) => `${i ? 'L' : 'M'}${round(point.x)} ${round(point.y)}`).join(' ');
  }
  let path = `M${round(points[0].x)} ${round(points[0].y)}`;
  for (let i = 0; i < points.length - 1; i += 1) {
    const p0 = points[i - 1] ?? points[i];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[i + 2] ?? p2;
    const c1x = p1.x + (p2.x - p0.x) / 6;
    const c1y = p1.y + (p2.y - p0.y) / 6;
    const c2x = p2.x - (p3.x - p1.x) / 6;
    const c2y = p2.y - (p3.y - p1.y) / 6;
    path += ` C${round(c1x)} ${round(c1y)} ${round(c2x)} ${round(c2y)} ${round(p2.x)} ${round(p2.y)}`;
  }
  return path;
}

/** 数据点：形状本身也是第二标识（圆/方/三角/菱形/叉）。 */
function markerOf(x: number, y: number, index: number): string {
  const color = strokeOf(index);
  switch (SERIES_MARK[index % SERIES_MARK.length]) {
    case 'square':
      return `<rect x="${x - 2.6}" y="${y - 2.6}" width="5.2" height="5.2" fill="${P.background}" stroke="${color}" stroke-width="1.4"/>`;
    case 'triangle':
      return `<path d="M${x} ${y - 3.4} L${x + 3.2} ${y + 2.6} L${x - 3.2} ${y + 2.6} Z" fill="${P.background}" stroke="${color}" stroke-width="1.4"/>`;
    case 'diamond':
      return `<path d="M${x} ${y - 3.4} L${x + 3.4} ${y} L${x} ${y + 3.4} L${x - 3.4} ${y} Z" fill="${P.background}" stroke="${color}" stroke-width="1.4"/>`;
    case 'cross':
      return `<path d="M${x - 3} ${y - 3} L${x + 3} ${y + 3} M${x + 3} ${y - 3} L${x - 3} ${y + 3}" stroke="${color}" stroke-width="1.6" fill="none"/>`;
    default:
      return `<circle cx="${x}" cy="${y}" r="2.8" fill="${P.background}" stroke="${color}" stroke-width="1.6"/>`;
  }
}

/* ── 饼图 / 环图 ────────────────────────────────────────────────────────── */

function pieChart(spec: DiagramSpec): ChartFigure {
  const items = (spec.items ?? []).filter((item) => typeof item.value === 'number' && (item.value as number) > 0);
  if (!items.length) return emptyFigure('（没有饼图数据：spec 缺 items 或值全为 0）');
  const donut = spec.donut === true;
  const total = items.reduce((sum, item) => sum + (item.value as number), 0);
  const outer = 108;
  const inner = donut ? 62 : 0;
  const diameter = outer * 2;
  const cx = CHART_PAD + outer - CHART_PAD / 2;
  const legendX = cx + outer + 22;
  const legendW = CHART_W - legendX;
  const rows = items.length * LEGEND_H;
  const bodyH = Math.max(diameter, rows) + 24;
  const cy = 12 + Math.max(diameter, rows) / 2;

  const parts: string[] = [];
  let angle = -90;
  const labels: string[] = [];
  items.forEach((item, index) => {
    const value = item.value as number;
    const sweep = (value / total) * 360;
    const end = angle + sweep;
    const slice = arcPath(cx, cy, outers(outer, inner), angle, end);
    parts.push(
      `<path d="${slice}" fill="${fillOf(index)}" stroke="${strokeOf(index)}" stroke-width="1.2"/>${
        index % 5 === 0 ? '' : `<path d="${slice}" fill="url(#pt-${index})"/>`
      }`,
    );
    const percent = total > 0 ? (value / total) * 100 : 0;
    const percentLabel = `${percent >= 10 || percent === 0 ? percent.toFixed(1) : percent.toFixed(1)}%`;
    const mid = (angle + end) / 2;
    const rad = (mid * Math.PI) / 180;
    if (sweep >= 18) {
      // 扇区够大：百分比写在扇区里（离圆心 0.68R），不引辅助线。
      const rx = cx + Math.cos(rad) * outer * 0.68;
      const ry = cy + Math.sin(rad) * outer * 0.68;
      labels.push(text(rx, ry + 4, percentLabel, { size: FONT.sub, fill: INK, anchor: 'middle', bold: true }));
    } else {
      // 细扇区：百分比挪到外面，引一条短线（否则字挤在 3° 的扇形里读不出）。
      const x1 = cx + Math.cos(rad) * (outer + 4);
      const y1 = cy + Math.sin(rad) * (outer + 4);
      const x2 = cx + Math.cos(rad) * (outer + 14);
      const y2 = cy + Math.sin(rad) * (outer + 14);
      labels.push(`<line x1="${round(x1)}" y1="${round(y1)}" x2="${round(x2)}" y2="${round(y2)}" stroke="${AXIS}" stroke-width="1"/>`);
      labels.push(text(x2 + (Math.cos(rad) >= 0 ? 2 : -2), y2 + 4, percentLabel, {
        size: FONT.sub, fill: INK2, anchor: Math.cos(rad) >= 0 ? 'start' : 'end',
      }));
    }
    angle = end;
  });

  // 图例（右侧）：名称 + 原值 + 百分比（三个都写，黑白打印也不丢信息）。
  const legend: string[] = [];
  items.forEach((item, index) => {
    const value = item.value as number;
    const y = 12 + index * LEGEND_H;
    const percent = total > 0 ? ((value / total) * 100).toFixed(1) : '0.0';
    const label = fitOneLine(item.name, legendW - 74, FONT.sub);
    legend.push(swatch(legendX, y + 2, index, `pt-${index}`));
    legend.push(text(legendX + 20, y + 11, label, { size: FONT.sub, fill: INK2 }));
    legend.push(text(CHART_W - 4, y + 11, `${formatValue(value)}（${percent}%）`, {
      size: FONT.sub, fill: INK2, anchor: 'end',
    }));
  });

  if (donut) {
    // 内环放合计（这是环图而不是饼图的理由：一眼看到总量）。
    legend.push(text(cx, cy - 2, formatValue(total), { size: FONT.title, fill: INK, anchor: 'middle', bold: true }));
    legend.push(text(cx, cy + LINE.sub, '合计', { size: FONT.sub, fill: INK2, anchor: 'middle' }));
  }

  const summary = `${items.length} 项 · 合计 ${formatValue(total)}`;
  const svgParts = [defsOf(0, items.length), ...parts, ...labels, ...legend].join('');
  return figure(spec, bodyH, svgParts, summary);
}

/** 环半径（饼图 inner=0 时退回圆心）。 */
function outers(outer: number, inner: number): { outer: number; inner: number } {
  return { outer, inner };
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * 扇区路径。`inner=0` 是正常饼图；`inner>0` 是环形扇区（内外两段弧 + 两条径向边）。
 */
function arcPath(cx: number, cy: number, radii: { outer: number; inner: number }, startDeg: number, endDeg: number): string {
  const { outer, inner } = radii;
  const sweep = endDeg - startDeg;
  const rad = (deg: number) => (deg * Math.PI) / 180;
  const pt = (radius: number, deg: number) => `${round(cx + radius * Math.cos(rad(deg)))} ${round(cy + radius * Math.sin(rad(deg)))}`;
  // 整圆（单季 100%）：两段半圆，否则 arcPath 会退化成一条直线。
  if (sweep >= 359.999) {
    if (inner <= 0) {
      return `M${pt(outer, -90)} A${outer} ${outer} 0 1 1 ${pt(outer, 90)} A${outer} ${outer} 0 1 1 ${pt(outer, -90)} Z`;
    }
    return `M${pt(outer, -90)} A${outer} ${outer} 0 1 1 ${pt(outer, 90)} A${outer} ${outer} 0 1 1 ${pt(outer, -90)} Z M${pt(inner, -90)} A${inner} ${inner} 0 1 0 ${pt(inner, 90)} A${inner} ${inner} 0 1 0 ${pt(inner, -90)} Z`;
  }
  const large = sweep > 180 ? 1 : 0;
  if (inner <= 0) {
    return `M${round(cx)} ${round(cy)} L${pt(outer, startDeg)} A${outer} ${outer} 0 ${large} 1 ${pt(outer, endDeg)} Z`;
  }
  return `M${pt(outer, startDeg)} A${outer} ${outer} 0 ${large} 1 ${pt(outer, endDeg)} L${pt(inner, endDeg)} A${inner} ${inner} 0 ${large} 0 ${pt(inner, startDeg)} Z`;
}

/* ── 雷达图 ─────────────────────────────────────────────────────────────── */

function radarChart(spec: DiagramSpec): ChartFigure {
  const indicators = spec.indicators ?? [];
  const series = spec.series ?? [];
  if (indicators.length < 3 || !series.length) {
    return emptyFigure('（雷达图至少需要 3 个指标与 1 个系列）');
  }
  const n = indicators.length;
  const radius = 118;
  const cx = CHART_W / 2;
  const top = 30;
  const cy = top + radius;
  const angleOf = (index: number) => -90 + (360 / n) * index;
  const point = (index: number, ratio: number) => {
    const rad = (angleOf(index) * Math.PI) / 180;
    return { x: cx + Math.cos(rad) * radius * ratio, y: cy + Math.sin(rad) * radius * ratio };
  };
  const ringPoly = (ratio: number) =>
    indicators
      .map((_, index) => {
        const p = point(index, ratio);
        return `${round(p.x)} ${round(p.y)}`;
      })
      .join(' ');

  const parts: string[] = [];
  // 网格：4 圈（25/50/75/100%），不画多余刻度。
  [0.25, 0.5, 0.75, 1].forEach((ratio) => {
    parts.push(`<polygon points="${ringPoly(ratio)}" fill="none" stroke="${GRID}" stroke-width="1"/>`);
  });
  indicators.forEach((_, index) => {
    const p = point(index, 1);
    parts.push(`<line x1="${round(cx)}" y1="${round(cy)}" x2="${round(p.x)}" y2="${round(p.y)}" stroke="${AXIS}" stroke-width="1"/>`);
  });
  // 指标名 + 满分（投标自评雷达必须写满分，否则 8 分看不出好坏）。
  indicators.forEach((indicator, index) => {
    const p = point(index, 1.14);
    const cos = Math.cos((angleOf(index) * Math.PI) / 180);
    const anchor = cos > 0.3 ? 'start' : cos < -0.3 ? 'end' : 'middle';
    const lines = fitLines(indicator.name, 120, FONT.node, 2);
    const baseY = p.y + (cos >= 0 ? 0 : 0);
    lines.forEach((line, li) => {
      const offset = (lines.length - 1) * LINE.sub * 0.5;
      parts.push(text(p.x, baseY + li * LINE.sub - offset + 4, line, {
        size: FONT.node, fill: INK, anchor, bold: true,
      }));
    });
    parts.push(text(p.x, baseY + lines.length * LINE.sub - (lines.length - 1) * LINE.sub * 0.5 + 4, `满分 ${formatValue(indicator.max)}`, {
      size: FONT.sub, fill: INK2, anchor,
    }));
  });

  const legend = legendOf(0, series.map((s) => s.name));
  series.forEach((s, si) => {
    const points = indicators.map((indicator, index) => {
      const value = s.values[index];
      const ratio = typeof value === 'number' ? Math.max(0, Math.min(1, value / (indicator.max || 1))) : 0;
      return { ...point(index, ratio), value, index };
    });
    const polygon = points.map((p) => `${round(p.x)} ${round(p.y)}`).join(' ');
    const dash = SERIES_DASH[si % SERIES_DASH.length];
    parts.push(
      `<polygon points="${polygon}" fill="${fillOf(si)}" fill-opacity="0.45" stroke="${strokeOf(si)}" stroke-width="1.8"${dash ? ` stroke-dasharray="${dash}"` : ''}/>`,
    );
    points.forEach((p) => {
      if (typeof p.value !== 'number') return;
      parts.push(markerOf(p.x, p.y, si));
      // 数值标签朝**圆心**让 13px 再写：顶点外侧是「指标名 + 满分」，写在外面必撞。
      const dx = p.x - cx;
      const dy = p.y - cy;
      const length = Math.hypot(dx, dy) || 1;
      parts.push(text(p.x - (dx / length) * 13, p.y - (dy / length) * 13 + 4, formatValue(p.value), {
        size: FONT.sub, fill: INK, anchor: 'middle',
      }));
    });
  });

  const summary = `${n} 个指标 · ${series.length} 个系列`;
  const height = legend.height + cy + radius + 24;
  return figure(spec, height, `${defsOf(0, series.length)}${legend.html}${parts.join('')}`, summary);
}

/* ── 甘特图 ─────────────────────────────────────────────────────────────── */

const WEEK_RE = /^第?\s*(\d+(?:\.\d+)?)\s*周$/;
const DAY_RE = /^第?\s*(\d+(?:\.\d+)?)\s*(?:天|日)$/;
const DATE_RE = /^(\d{4})\s*[-/.年]\s*(\d{1,2})\s*(?:[-/.月]\s*(\d{1,2})\s*日?)?$/;

export interface GanttRow {
  name: string;
  group: string;
  /** 起点（相对项目第 1 天的天数，0 起）。 */
  start: number;
  /** 工期（天）；0 = 里程碑。 */
  days: number;
  milestone: boolean;
  /** 起点写法（week = 第N周/天数，date = 具体日期）——决定横轴刻度。 */
  kind: 'week' | 'date';
}

const DAY_MS = 86_400_000;

/** 日期 → 自 1970-01-01 起的天数（用 `Date.UTC`，不读本地时区、不碰 `Date.now()`）。 */
function dayNumberOf(year: number, month: number, day: number): number {
  return Math.floor(Date.UTC(year, month - 1, day) / DAY_MS);
}

/** 解析 `start`：`第3周` / `3周` / `第5天` / `2026-04-01` / `4`（第 4 个时间单位）。 */
export function parseGanttStart(raw: string, useWeeks: boolean): { day: number; kind: 'week' | 'date' } | null {
  const value = String(raw ?? '').trim();
  if (!value) return null;
  const week = WEEK_RE.exec(value);
  if (week) return { day: (Number(week[1]) - 1) * 7, kind: 'week' };
  const day = DAY_RE.exec(value);
  if (day) return { day: Math.max(0, Number(day[1]) - 1), kind: 'week' };
  const date = DATE_RE.exec(value);
  if (date) {
    const month = Number(date[2]);
    const dayOfMonth = date[3] === undefined ? 1 : Number(date[3]);
    if (month >= 1 && month <= 12 && dayOfMonth >= 1 && dayOfMonth <= 31) {
      return { day: dayNumberOf(Number(date[1]), month, dayOfMonth), kind: 'date' };
    }
  }
  const bare = Number(value.replace(/,/g, ''));
  if (Number.isFinite(bare)) return { day: Math.max(0, (bare - 1) * (useWeeks ? 7 : 1)), kind: useWeeks ? 'week' : 'date' };
  return null;
}

/** 解析 `duration`：`2周` / `3天` / `2.5周` / `5`（天数）。 */
export function parseGanttDuration(raw: string): number {
  const value = String(raw ?? '').trim();
  if (!value) return 1;
  const week = WEEK_RE.exec(value);
  if (week) return Number(week[1]) * 7;
  const day = DAY_RE.exec(value);
  if (day) return Number(day[1]);
  const bare = Number(value.replace(/,/g, ''));
  return Number.isFinite(bare) ? Math.max(0, bare) : 1;
}

/** spec 的 tasks → 可画的甘特行（对外导出：测试直接验解析）。 */
export function ganttRows(spec: DiagramSpec): GanttRow[] {
  const tasks = spec.tasks ?? [];
  const rawStart = tasks.map((task) => parseGanttStart(task.start, true));
  const dateCount = rawStart.filter((start) => start?.kind === 'date').length;
  // 先看写法再定基准：全日期 → 用绝对天；否则按「第 N 周」的相对天。
  const useWeeks = dateCount < Math.max(1, Math.ceil(tasks.length / 2));
  return tasks.map((task, index) => {
    const start = parseGanttStart(task.start, useWeeks) ?? { day: index * 7, kind: useWeeks ? 'week' : 'date' };
    const milestone = task.milestone === true;
    return {
      name: task.name,
      group: task.group ?? '',
      start: start.day,
      days: milestone ? 0 : Math.max(1, parseGanttDuration(task.duration)),
      milestone,
      kind: start.kind,
    };
  });
}

interface GanttAxis {
  month: boolean;
  origin: number;
  /** 时间轴总长（天）。 */
  span: number;
  ticks: Array<{ day: number; label: string }>;
}

function ganttAxisOf(rows: GanttRow[], spec: DiagramSpec): GanttAxis {
  const first = Math.min(...rows.map((row) => row.start));
  const last = Math.max(...rows.map((row) => row.start + row.days));
  const explicit = String(spec.unit ?? '').trim().toLowerCase();
  const byDate = rows.every((row) => row.kind === 'date');
  // 按"含首含尾"的天数算：8 个任务跨到第 8 周时，横轴要有 8 个周列，
  // 否则最后一个里程碑会正好压在右边界上（菱形被切掉一半）。
  const spanDays = Math.max(1, last - first + 1);
  const month = explicit === 'month'
    || (explicit !== 'week' && byDate && spanDays >= 75);
  const ticks: Array<{ day: number; label: string }> = [];
  if (byDate) {
    const startDay = dayNumberOf(1970, 1, 1) + first;
    const dateOf = (dayIndex: number) => new Date(dayIndex * DAY_MS);
    if (month) {
      // 月刻度：取覆盖范围内的每个月 1 号（第一个不早于起点）。
      const startDate = dateOf(startDay);
      let year = startDate.getUTCFullYear();
      let monthIndex = startDate.getUTCMonth();
      if (startDate.getUTCDate() > 1) monthIndex += 1;
      for (let guard = 0; guard < 240; guard += 1) {
        if (monthIndex > 11) {
          monthIndex = 0;
          year += 1;
        }
        const day = dayNumberOf(year, monthIndex + 1, 1) - dayNumberOf(1970, 1, 1) - first;
        if (day > spanDays) break;
        ticks.push({ day, label: `${monthIndex + 1}月` });
        monthIndex += 1;
      }
    } else {
      // 周刻度：对齐到起点所在周的周一（真实投标排期都是按周对齐的）。
      const weekday = ((startDay % 7) + 7) % 7; // 1970-01-01 是周四 → 0 = 周四
      const toMonday = (weekday + 6) % 7; // 周四→3（周一在 3 天前）
      let day = -toMonday;
      for (let guard = 0; guard < 520; guard += 1) {
        if (day > spanDays) break;
        const date = dateOf(startDay + day);
        if (day >= 0) ticks.push({ day, label: `${date.getUTCMonth() + 1}/${date.getUTCDate()}` });
        day += 7;
      }
    }
  } else if (month) {
    // 周基准 + 月刻度：每 4 周一条（相对周，不编日历）。
    for (let day = 0; day <= spanDays; day += 28) ticks.push({ day, label: `第 ${day / 7 + 1} 周` });
  } else {
    const weeks = Math.ceil(spanDays / 7);
    for (let week = 0; week < weeks; week += 1) ticks.push({ day: week * 7, label: `第 ${week + 1} 周` });
  }
  const span = Math.max(1, (ticks.length ? ticks[ticks.length - 1].day : 0) + (month ? 31 : 7), last - first + 1);
  return { month, origin: first, span, ticks };
}

function ganttChart(spec: DiagramSpec): ChartFigure {
  const rows = ganttRows(spec);
  if (!rows.length) return emptyFigure('（没有甘特任务：spec 缺 tasks）');
  const axis = ganttAxisOf(rows, spec);

  // 左侧任务名列：宽度按最长名字（封顶 176px），超出的名字单行截断。
  const nameW = Math.min(
    176,
    Math.max(96, Math.max(...rows.map((row) => textWidth(row.name, FONT.node))) + 18),
  );
  const axisH = 22;
  const ROW_H = 24;
  const GROUP_H = 20;

  const groups: Array<{ key: string; rows: GanttRow[] }> = [];
  rows.forEach((row) => {
    const found = groups.find((group) => group.key === row.group);
    if (found) found.rows.push(row);
    else groups.push({ key: row.group, rows: [row] });
  });

  const bodyTop = 0;
  let y = bodyTop;
  const timelineX = nameW + 8;
  const timelineW = CHART_W - timelineX - 2;
  const xOf = (day: number) => round(timelineX + ((day - axis.origin) / axis.span) * timelineW);

  const parts: string[] = [];
  const patternIds: string[] = [];
  groups.forEach((group, groupIndex) => {
    const groupTop = y;
    if (group.key) {
      parts.push(`<rect x="0" y="${groupTop}" width="${CHART_W}" height="${GROUP_H}" fill="${P.neutral.rule}" opacity="0.55"/>`);
      parts.push(text(2, groupTop + 14, group.key, { size: FONT.band, fill: INK, bold: true }));
      y += GROUP_H;
    }
    group.rows.forEach((row) => {
      const rowTop = y;
      parts.push(text(2, rowTop + ROW_H / 2 + 4, fitOneLine(row.name, nameW - 6, FONT.node), {
        size: FONT.node, fill: INK,
      }));
      const x1 = xOf(row.start);
      if (row.milestone) {
        // 里程碑：菱形（不占工期，画在起点上）
        parts.push(`<path d="M${x1} ${rowTop + ROW_H / 2 - 6} L${x1 + 6} ${rowTop + ROW_H / 2} L${x1} ${rowTop + ROW_H / 2 + 6} L${x1 - 6} ${rowTop + ROW_H / 2} Z" fill="${strokeOf(groupIndex)}" stroke="${strokeOf(groupIndex)}"/>`);
      } else {
        const x2 = Math.max(x1 + 2, xOf(row.start + row.days));
        const barH = 13;
        const barY = rowTop + (ROW_H - barH) / 2;
        const id = `pt-${groupIndex}`;
        if (groupIndex % 5 !== 0) patternIds.push(id);
        parts.push(
          `<rect x="${x1}" y="${barY}" width="${round(x2 - x1)}" height="${barH}" rx="2" fill="${fillOf(groupIndex)}" stroke="${strokeOf(groupIndex)}" stroke-width="1.2"/>${
            groupIndex % 5 === 0 ? '' : `<rect x="${x1}" y="${barY}" width="${round(x2 - x1)}" height="${barH}" rx="2" fill="url(#${id})"/>`
          }`,
        );
      }
      y += ROW_H;
    });
    // 分组之间的分隔线（浅，不与网格抢）
    parts.push(`<line x1="0" y1="${y}" x2="${CHART_W}" y2="${y}" stroke="${GRID}" stroke-width="1"/>`);
  });

  const plotBottom = y;
  // 竖线网格 + 刻度（刻度放在底部，横轴不画冗余小刻度）。
  axis.ticks.forEach((tick, index) => {
    const x = xOf(tick.day);
    parts.push(`<line x1="${x}" y1="${bodyTop}" x2="${x}" y2="${plotBottom}" stroke="${GRID}" stroke-width="1"/>`);
    const next = axis.ticks[index + 1]?.day ?? axis.origin + axis.span;
    const colW = xOf(next) - x;
    if (colW < textWidth(tick.label, FONT.sub) + 4) return;
    parts.push(text(x + 2, plotBottom + 15, tick.label, { size: FONT.sub, fill: INK2 }));
  });
  parts.push(`<line x1="${timelineX}" y1="${bodyTop}" x2="${timelineX}" y2="${plotBottom}" stroke="${AXIS}" stroke-width="1.2"/>`);

  const height = plotBottom + axisH;
  const milestones = rows.filter((row) => row.milestone).length;
  const summary = `${rows.length} 个任务 · ${groups.length} 个分组 · ${milestones} 个里程碑`;
  const defs = patternIds.length
    ? `<defs>${[...new Set(patternIds)].map((id) => patternDef(id, Number(id.slice(3)))).filter(Boolean).join('')}</defs>`
    : '';
  return figure(spec, height, defs + parts.join(''), summary);
}

/* ── 通用外壳 ───────────────────────────────────────────────────────────── */

const CHART_CSS = `
.body.chart{display:block;margin:0;padding:0}
.body.chart svg{display:block;margin:0 auto}
.ftr .fsum{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
`;

/** 页脚：左边概览，右边数据来源（宋体 11.5px 灰，右下角）。 */
function footerOf(spec: DiagramSpec, summary: string): string {
  const source = String(spec.source ?? '').trim();
  const label = source ? `数据来源：${source}` : '数据来源：未注明';
  return `<div class="ftr"><div class="frow"><div class="fsum">${esc(summary)}</div><div class="fsrc">${esc(label)}</div></div></div>`;
}

/**
 * 组装一张数据图：`<svg width=545 height=H viewBox="0 0 545 H">` +
 * 空图兜底（数据为空时也给一张能看的图，而不是 0×0 的破图）。
 */
function figure(spec: DiagramSpec, height: number, inner: string, summary: string): ChartFigure {
  const h = Math.max(80, Math.ceil(height));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${CHART_W}" height="${h}" viewBox="0 0 ${CHART_W} ${h}" role="img">${inner}</svg>`;
  return { svg, css: CHART_CSS, footer: footerOf(spec, summary), height: h };
}

/** 没数据也要有一张"看起来是图"的图：居中一句说明，盒高 140。 */
function emptyFigure(notice: string): ChartFigure {
  const height = 140;
  const inner = `<rect x="0.5" y="0.5" width="${CHART_W - 1}" height="${height - 1}" fill="none" stroke="${GRID}" stroke-width="1" rx="6"/>${text(
    CHART_W / 2,
    height / 2 + 4,
    notice,
    { size: FONT.node, fill: INK2, anchor: 'middle' },
  )}`;
  return {
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${CHART_W}" height="${height}" viewBox="0 0 ${CHART_W} ${height}" role="img">${inner}</svg>`,
    css: CHART_CSS,
    footer: '',
    height,
  };
}

/** 数据图入口：按类型分派到 5 套模板之一（每种都返回同一形状）。 */
export function chartFigure(spec: DiagramSpec): ChartFigure {
  if (!isDataFigure(spec.type)) return emptyFigure('（不是数据图）');
  switch (spec.type) {
    case 'chart-bar':
      return barChart(spec);
    case 'chart-line':
      return lineChart(spec);
    case 'chart-pie':
      return pieChart(spec);
    case 'chart-radar':
      return radarChart(spec);
    case 'gantt':
      return ganttChart(spec);
    default:
      return emptyFigure('（未知的图表类型）');
  }
}

/** 供测试与体检用：一张数据图的字符量（图上所有标签的宽度，用于判断会不会出框）。 */
export function widestLabel(spec: DiagramSpec): number {
  const candidates: string[] = [spec.title, ...(spec.categories ?? []), ...(spec.items ?? []).map((item) => item.name)];
  for (const series of spec.series ?? []) candidates.push(series.name);
  for (const indicator of spec.indicators ?? []) candidates.push(indicator.name);
  for (const task of spec.tasks ?? []) candidates.push(task.name);
  return Math.max(0, ...candidates.map((label) => textWidth(label, FONT.node)));
}

/** 折行行数（图表模板也用它算标签占位，导出给测试比对）。 */
export { lineCount };
