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
 * 放过不下就换行（`wrapCategoryLabel`）、竖排或省略，不像结构图那样是不可预知的长中文。
 */
import { EXPORT_PALETTE, type DiagramSpec, type FigureType, isDataFigure } from './figure-converter.js';
import { FIGURE_BODY_WIDTH_PX } from '../figure-print.js';
import { FIGURE_HEIGHT_CAP_PX, type FigureKind } from '../figure-size.js';
import { FONT, LINE, esc, frameHeight, headOf, lineCount, textWidth, tokensOf } from './figure-frame.js';

/** 图体内边距：左右各 16px（与标题区的视觉留白对齐）。 */
const CHART_PAD = 16;
/** SVG 画布宽（= 版心 − 两侧内边距）。 */
const CHART_W = FIGURE_BODY_WIDTH_PX - CHART_PAD * 2;
/**
 * 绘图区高度的上限（不含图例与类目名）：240px 是第 1/2 批的天然尺寸。
 *
 * **现在只是上限**——实际高度由 `plotHeightOf()` 按「整图不超过类型上限」倒算：
 * 第 2 批实测数据图天然 379px（上限 245），只能靠缩放挤进去，而缩到 245 就把 9pt
 * 的字缩成 5.8pt。字不能缩，那就让**图自己变扁**：绘图区让出多余的高度。
 */
const PLOT_H = 240;
/** 绘图区高度的下限：再矮就看不出趋势（245 上限下实际落在 84~100）。 */
const PLOT_H_MIN = 84;
/** 图例行高（与 `LINE.sub` 一致的整数行高，12px 字号）。 */
const LEGEND_H = 18;

const P = EXPORT_PALETTE;
const INK = P.text;
const INK2 = P.textSecondary;
const GRID = P.neutral.rule;
const AXIS = P.neutral.line;

/** 数据图的右上角标签：有单位就显示单位（甘特图的 unit 是时间轴粒度，不是量纲）。 */
export function dataUnitOf(spec: DiagramSpec): string | undefined {
  if (spec.type === 'gantt') return undefined;
  const unit = String(spec.unit ?? '').trim();
  return unit ? `单位：${unit}` : undefined;
}

/** 历史名（= 单位优先、否则类型名）：保留给旧调用点，新代码用 `dataUnitOf()` + 三段开关。 */
export function dataKindOf(spec: DiagramSpec): string {
  return dataUnitOf(spec) ?? KIND[spec.type];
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

/* ── 尺寸预算 ───────────────────────────────────────────────────────────── */

/**
 * 渲染误差余量（px）：图的逻辑高会经 PNG 像素（×300/96）再折回逻辑高，
 * 四舍五入可能多出 1px；留 6px 才不会因为 1px 触发「为保字号的放宽阶梯」。
 */
const BUDGET_MARGIN_PX = 6;

/**
 * 一张图**主体**能用的高度（px）：类型上限 − 共用框（图头 + 图页脚）− 固定块。
 *
 * 第 3 批的核心动作：以前主体高度是写死的（`PLOT_H = 240`、甘特行高 24），整图
 * 天然 379 / 537px，远超类型上限 245 / 310；编译器为保 9pt 只能放宽上限，于是上限
 * 形同虚设。现在反过来算：**先留出字要的位置，再把剩下的高度给绘图区**。
 *
 * 上限表只在 `shared/figure-size.ts` 一处（`FIGURE_HEIGHT_CAP_PX`），这里不写数。
 */
function bodyBudgetOf(spec: DiagramSpec, kind: FigureKind, fixed: number): number {
  const frame = frameHeight(
    spec.title,
    FIGURE_BODY_WIDTH_PX,
    1,
    headOf(spec, dataUnitOf(spec), KIND[spec.type]),
  );
  return Math.max(0, FIGURE_HEIGHT_CAP_PX[kind] - BUDGET_MARGIN_PX - frame - fixed);
}

/** 绘图区高度：能装就装满，但不超过 `PLOT_H`，也不低过 `PLOT_H_MIN`。 */
function plotHeightOf(spec: DiagramSpec, kind: FigureKind, fixed: number): number {
  const budget = bodyBudgetOf(spec, kind, fixed);
  return Math.max(PLOT_H_MIN, Math.min(PLOT_H, Math.floor(budget)));
}

export interface ChartFigure {
  /** 内联 SVG（画布宽 `CHART_W`，高度算出来）。 */
  svg: string;
  /** 模板专属的几条样式（`.body.chart` 等）；共用框在 `figure-frame.ts`。 */
  css: string;
  /** 页脚：左边一行概览，右边**数据来源**（宋体 12px 灰，右下角）。 */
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

/**
 * 横轴类目名最多折几行。2 行不够就 3 行；再长也继续折（宁可图高一点，不丢字）。
 */
export const CATEGORY_LABEL_MAX_LINES = 3;

/**
 * 类目名折行——**绝不用省略号丢字**（P0-item 107）。
 *
 * 「二氧化碳传感器」在 9 个类目时每行只装得下 3 个汉字，旧写法 `fitLines(..., 2)` 会把
 * 它截成「二氧化碳传感…」；评审看到省略号会以为我们漏了字。这里：
 *  1. 先按宽度贪心折行（中文按字、拉丁按词，行首禁则标点不单独起行）；
 *  2. 折出来的行数超过 `maxLines` 就**均分**到 `maxLines` 行（不截字）；
 *  3. 实际行数由本函数返回，调用方据此算横轴标签区高度（`labelH`）——区高自适应。
 *
 * 竖排（rotate）不采用：投标图里竖排中文更难读，折行才是正文里的常规排版。
 */
export function wrapCategoryLabel(
  text: string,
  maxWidth: number,
  fontPx: number,
  maxLines: number = CATEGORY_LABEL_MAX_LINES,
): string[] {
  const width = Math.max(8, maxWidth);
  const tokens = tokensOf(text).filter((token) => token !== ' ');
  const lines: string[] = [];
  let line = '';
  for (const token of tokens) {
    const tokenWidth = textWidth(token, fontPx);
    if (tokenWidth > width) {
      // 单个 token 比整行还宽（超长英文型号）：按字符硬切，切够为止。
      if (line) {
        lines.push(line);
        line = '';
      }
      let piece = '';
      for (const ch of token) {
        if (piece && textWidth(piece + ch, fontPx) > width) {
          lines.push(piece);
          piece = ch;
          continue;
        }
        piece += ch;
      }
      line = piece;
      continue;
    }
    if (line && textWidth(line + token, fontPx) > width) {
      lines.push(line);
      line = token;
      continue;
    }
    line += token;
  }
  if (line) lines.push(line);
  if (!lines.length) return [text];
  if (lines.length <= Math.max(1, maxLines)) return avoidOrphan(lines, text);
  return balanceLines(lines, maxLines);
}

/** 全是汉字（无拉丁词）：只有这样才敢按字均分，不然会把英文型号拆断。 */
function isCjkOnly(text: string): boolean {
  return !/[A-Za-z0-9]/.test(text);
}

/**
 * 把已有的贪心行结果按字均分——只为除掉两行时的孤字末行。
 * 「智能电表」贪心得到 3+1，均分成 2+2 才像话：「表」单独一行没人想看。
 * 三行的情况不动：贪心的 二氧化/碳传感/器 比均分的 二氧化/碳传/感器 好读
 * （后者把「传感器」拦腰砍在中间）。
 */
function avoidOrphan(lines: string[], text: string): string[] {
  if (lines.length !== 2) return lines;
  const chars = [...lines.join('')];
  if ([...lines[lines.length - 1]].length !== 1) return lines;
  if (!isCjkOnly(text) || lines.length * 2 > chars.length) return lines;
  return evenSplit(chars, lines.length);
}

/** 把字符按行数**均分**（多出来的字优先给前面几行），不截字、不拆意。 */
function evenSplit(chars: string[], lines: number): string[] {
  const base = Math.floor(chars.length / lines);
  const extra = chars.length % lines;
  const out: string[] = [];
  let at = 0;
  for (let k = 0; k < lines; k += 1) {
    const take = base + (k < extra ? 1 : 0);
    if (take <= 0) continue;
    out.push(chars.slice(at, at + take).join(''));
    at += take;
  }
  return out;
}

/** 行数超上限：把已有各行按字数均分到 `maxLines` 行（不截字，只重新分行）。 */
function balanceLines(lines: string[], maxLines: number): string[] {
  return evenSplit([...lines.join('')], maxLines);
}

function text(x: number, y: number, content: string, opts: TextOpts = {}): string {
  const size = opts.size ?? FONT.sub;
  const fills = opts.fill ?? INK2;
  const anchor = opts.anchor ? ` text-anchor="${opts.anchor}"` : '';
  const weight = opts.bold ? ' font-weight="700"' : '';
  const rotate = opts.rotate ? ` transform="rotate(${opts.rotate} ${x} ${y})"` : '';
  const fill = opts.fillExpr ? ` fill="${opts.fillExpr}"` : ` fill="${fills}"`;
  // `mark` 是给几何测试/上层选择的标记（如 `data-gantt-tick`）：不参与视觉。
  const mark = opts.mark ? ` ${opts.mark}` : '';
  return `<text x="${x}" y="${y}" font-size="${size}"${weight}${anchor}${fill}${rotate}${mark}>${esc(content)}</text>`;
}

interface TextOpts {
  size?: number;
  fill?: string;
  fillExpr?: string;
  anchor?: 'start' | 'middle' | 'end';
  bold?: boolean;
  rotate?: number;
  /** 原样写进 `<text>` 的属性（如 `data-node="x"`）。 */
  mark?: string;
}

/* ── 系列样式：颜色 + 第二标识（纹理 / dash / 点形）────────────────────── */

// P2-6：系列沿用 EXPORT_PALETTE 的描边/填充，黑白第二编码靠既有纹理 + 线上 dash/点形；
// 甘特分组再叠加边框 dash（见 groupDash）。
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

/** 甘特分组边框线型（第二编码，与填充纹理同用）：实/长虚/点/点划/短虚。 */
function groupDash(index: number): string {
  const dash = ['', '6 3', '2 2', '8 3 2 3', '4 2'][index % 5];
  return dash ? ` stroke-dasharray="${dash}"` : '';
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
  /** 显式截断时的纵轴起值（> 0），否则 null；非 null 就必须在图内标注。 */
  truncated: number | null;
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

/**
 * 纵轴范围。
 *
 * **缺省 min = 0**（柱和线一样）：截断纵轴会放大视觉波动，可用率 99.5~99.99 从 0 起
 * 才是诚实的读法。要截断必须 spec 显式写 `axis.min`，那种图会在图内印「纵轴自 X 起」。
 */
function scaleOf(values: number[], config?: { min?: number; max?: number }, target = 4): Scale {
  const finite = values.filter((value) => Number.isFinite(value));
  const rawMax = finite.length ? Math.max(...finite) : 0;
  const rawMin = finite.length ? Math.min(...finite) : 0;
  const forcedMin = typeof config?.min === 'number' && Number.isFinite(config.min) ? config.min : null;
  const forcedMax = typeof config?.max === 'number' && Number.isFinite(config.max) ? config.max : null;
  const min = forcedMin !== null ? forcedMin : Math.min(0, rawMin);
  // 全 0 / 所有值相同 → 跨度为 0：给 0..1 的正常区间，不然刻度会变成 1e-9 级、
  // 标签全印 "0" 还跑到画布外面（极值样本踩过）。
  const max = forcedMax !== null
    ? forcedMax
    : (rawMax - min < 1e-9 ? min + 1 : rawMax);
  const step = niceStep(max - min, target);
  // 显式给的 min/max 原样用（作者写 99.25 就是 99.25，不能偷偷改成 99.2）。
  const low = forcedMin !== null ? min : Math.floor(min / step) * step;
  const high = forcedMax !== null ? Math.max(max, low + step) : Math.ceil(max / step) * step;
  // 刻度以 low 为锚点按步长递增：截断时第一个刻度就是作者写的那个数。
  const ticks: number[] = [];
  for (let k = 0; k < 64; k += 1) {
    const tick = Number((low + k * step).toFixed(10));
    if (tick > high + 1e-9) break;
    ticks.push(tick);
  }
  if (ticks.length < 2) ticks.push(Number((low + step).toFixed(10)));
  // 顶部留白 12%：最高那根柱/那个点的数值标签必须写在自己上方，不留白就写不下。
  const headroom = forcedMax !== null ? 0 : (high - low) * 0.12;
  return { min: low, max: high + headroom, ticks, truncated: forcedMin !== null && low > 0 ? low : null };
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

/**
 * 绘图区宽度（**与高度无关**）：y 轴刻度槽 + 右端 4px 余量。
 *
 * 单拎出来是因为「类目名折几行」决定了标签区高度，而标签区高度又要从绘图区高度里
 * 让出来——先算宽、再算高，一轮就算完（不必先拿个假高度去试）。
 */
function plotWidthOf(scale: Scale): number {
  const gutter = Math.max(...scale.ticks.map((tick) => textWidth(formatValue(tick), FONT.sub))) + 10;
  return Math.max(80, CHART_W - gutter - 4);
}

function axisOf(scale: Scale, left: number, top: number, height: number): AxisPlan {
  const gutter = Math.max(...scale.ticks.map((tick) => textWidth(formatValue(tick), FONT.sub))) + 10;
  const x = left + gutter;
  const width = plotWidthOf(scale);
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
  const scale = scaleOf(axisValues.length ? axisValues : [0], spec.axis);
  // 截断（spec 显式给了 min）必须在图内说明，否则读者会以为波动有一整轴那么大。
  const noteH = scale.truncated !== null ? LINE.sub + 2 : 0;

  // 类目名折行（最多 3 行，**绝不省略**）：标签区高度跟着实际行数走（adapter）。
  const slotW = plotWidthOf(scale) / n;
  const innerW = Math.max(6, slotW - 12);
  const barW = stacked ? innerW : Math.max(2, (innerW - (m - 1) * 3) / m);
  const labels = categories.map((name) => wrapCategoryLabel(name, innerW, FONT.sub));
  const labelLines = Math.max(1, ...labels.map((lines) => lines.length));
  const labelH = labelLines * LINE.sub + 8;
  // 绘图区吃掉剩下的高度：整图（图头 + 图例 + 绘图区 + 类目名 + 页脚）落在类型上限内。
  const plotH = plotHeightOf(spec, 'data', legend.height + noteH + labelH);
  const axis = axisOf(scale, 0, legend.height + noteH, plotH);
  const note = scale.truncated !== null
    ? text(2, legend.height + LINE.sub, `纵轴自 ${formatValue(scale.truncated)} 起`, { size: FONT.sub, fill: INK2 })
    : '';
  const height = legend.height + noteH + plotH + labelH;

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
    // 类目名（折行，居中；不转 45°——投标图里竖排中文更难读）
    labels[ci].forEach((line, li) => {
      parts.push(text(slotX + slotW / 2, axis.bottom + 16 + li * LINE.sub, line, {
        size: FONT.sub, fill: INK2, anchor: 'middle',
      }));
    });
  }
  // 横向基线（0 或最低刻度）
  parts.push(`<line x1="${axis.x}" y1="${axis.bottom}" x2="${axis.x + axis.width}" y2="${axis.bottom}" stroke="${AXIS}" stroke-width="1.2"/>`);

  const summary = `${m} 个系列 · ${n} 个类目${stacked ? ' · 堆叠' : ''}`;
  return figure(spec, height, defsOf(0, m) + legend.html + note + parts.join(''), summary);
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
  // 缺省 min=0：可用率 99.5~99.99 老老实实画成贴顶的一条线；要看细节就显式写 axis.min，
  // 那时图里会印「纵轴自 99.25 起」——截断这件事必须读者看得见。
  const scale = scaleOf(all.length ? all : [0], spec.axis);
  const noteH = scale.truncated !== null ? LINE.sub + 2 : 0;
  const note = scale.truncated !== null
    ? text(2, legend.height + LINE.sub, `纵轴自 ${formatValue(scale.truncated)} 起`, { size: FONT.sub, fill: INK2 })
    : '';
  // 与柱状图同一口径：先按绘图区宽折类目名（宽与高无关），再把剩下的高度给绘图区。
  const plotW = plotWidthOf(scale);
  const labels = categories.map((name) => wrapCategoryLabel(name, Math.max(30, plotW / n - 4), FONT.sub));
  const labelLines = Math.max(1, ...labels.map((lines) => lines.length));
  const labelH = labelLines * LINE.sub + 8;
  const plotH = plotHeightOf(spec, 'data', legend.height + noteH + labelH);
  const axis = axisOf(scale, 0, legend.height + noteH, plotH);
  const height = legend.height + noteH + plotH + labelH;
  const slotW = axis.width / n;
  const step = n > 1 ? axis.width / (n - 1) : 0;
  const xOf = (ci: number) => (n > 1 ? axis.x + ci * step : axis.x + axis.width / 2);
  // 首尾两个类目要贴边对齐（middle 锚定会让标签越出画布右边，也会压到 y 轴刻度）。
  const edgeAnchor = (ci: number): 'start' | 'middle' | 'end' =>
    (n === 1 ? 'middle' : ci === 0 ? 'start' : ci === n - 1 ? 'end' : 'middle');

  const parts: string[] = [];
  parts.push(axis.grid);
  // 数值标签防重叠：先把 y 轴刻度的盒子占住，再逐点试「上方三层 → 下方一行」，
  // 全撞就省略——宁可少写几个数，也不许两块字压在一起。
  type Box = { l: number; r: number; t: number; b: number };
  const boxes: Box[] = axis.scale.ticks.map((tick) => {
    const ty = axis.y(tick);
    const width = textWidth(formatValue(tick), FONT.sub);
    return { l: axis.x - 6 - width, r: axis.x - 2, t: ty - 11, b: ty + 4 };
  });
  const hits = (box: Box) => boxes.some((other) => box.l < other.r && box.r > other.l && box.t < other.b && box.b > other.t);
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
      const anchor = edgeAnchor(ci);
      const left = anchor === 'start' ? point.x : anchor === 'end' ? point.x - w : point.x - w / 2;
      const candidates: Box[] = [0, 1, 2].map((tier) => {
        const baseline = point.y - 7 - tier * (LINE.sub + 4);
        return { l: left, r: left + w, t: baseline - 13, b: baseline + 3 };
      });
      candidates.push({ l: left, r: left + w, t: point.y + 9, b: point.y + 24 }); // 下方一行
      const chosen = candidates.find((box) => box.t > axis.top + 1 && box.b < axis.bottom - 1 && !hits(box));
      if (!chosen) return;
      boxes.push(chosen);
      parts.push(text(point.x, chosen.b - 3, label, { size: FONT.sub, fill: INK, anchor }));
    });
  });
  parts.push(`<line x1="${axis.x}" y1="${axis.bottom}" x2="${axis.x + axis.width}" y2="${axis.bottom}" stroke="${AXIS}" stroke-width="1.2"/>`);
  categories.forEach((name, ci) => {
    labels[ci].forEach((line, li) => {
      parts.push(text(xOf(ci), axis.bottom + 16 + li * LINE.sub, line, {
        size: FONT.sub, fill: INK2, anchor: edgeAnchor(ci),
      }));
    });
  });

  const summary = `${m} 个系列 · ${n} 个类目`;
  return figure(spec, height, defsOf(0, m) + legend.html + note + parts.join(''), summary);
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

/** 占比低于这个值的扇区：不画扇区内标签，宁可并进「其他」，也不让标签互相踩。 */
const PIE_SMALL_PERCENT = 8;

interface PieSlice {
  name: string;
  value: number;
  percent: number;
  /** 合并进「其他」的明细（图例里逐条列出来）。 */
  details: string[];
  /** 纹理编号：合并项的纹理单独给，避免和真扇区撞。 */
  pattern: number;
}

/**
 * 扇区数据 → 可画扇区。
 *
 * 小扇区（< 8%）的百分比标签放不下（3° 的扇形里塞不下「3.6%」，引线又会穿过别的扇区），
 * 所以规则是：先试**外置标签**（引导线不交叉、不压别扇区、不进图例区）；
 * 试不成就把所有小扇区合成一个「其他 X%」，明细逐条列在图例里——
 * 图上只留读得清的标签，信息一条不少。
 */
function pieSlicesOf(items: Array<{ name: string; value: number }>, total: number, outer: number): PieSlice[] {
  const slices: PieSlice[] = items.map((item, index) => ({
    name: item.name,
    value: item.value,
    percent: (item.value / total) * 100,
    details: [],
    pattern: index,
  }));
  const small = slices.filter((slice) => slice.percent < PIE_SMALL_PERCENT);
  if (!small.length) return slices;
  if (outsideLabelsFit(slices, outer)) return slices;
  // 合并：小项并进「其他」，其余保持原顺序（确定性）。
  const merged: PieSlice = {
    name: '其他',
    value: small.reduce((sum, slice) => sum + slice.value, 0),
    percent: small.reduce((sum, slice) => sum + slice.percent, 0),
    details: small.map((slice) => `${slice.name} ${formatValue(slice.value)}（${slice.percent.toFixed(1)}%）`),
    pattern: 5,
  };
  const kept = slices.filter((slice) => slice.percent >= PIE_SMALL_PERCENT);
  // 「其他」放在最后（读者习惯：大头在前、零碎在后）。
  return [...kept, merged];
}

/**
 * 小扇区能不能安全地放外置标签：标签盒必须留在「饼和图例之间」那条带子里，
 * 且彼此不重叠（上下至少差一行）。任何一条不满足就退回合并。
 */
function outsideLabelsFit(slices: PieSlice[], outer: number): boolean {
  const cx = CHART_PAD + outer - CHART_PAD / 2;
  const legendX = cx + outer + 22;
  // 与 pieChart 的圆心同一口径（顶部 12 + 半径/图例高度的一半；这里按半径算，更保守）。
  const cy = 12 + outer;
  const boxes: Array<{ left: number; right: number; top: number; bottom: number }> = [];
  for (const slice of slices) {
    if (slice.percent >= PIE_SMALL_PERCENT) continue;
    const mid = -90 + (slice.percent / 100) * 360; // 只看角度宽度，位置取保守中点
    const rad = (mid * Math.PI) / 180;
    const x = cx + Math.cos(rad) * (outer + 14);
    const y = cy + Math.sin(rad) * (outer + 14);
    const width = textWidth(`${slice.percent.toFixed(1)}%`, FONT.sub) + 4;
    const left = Math.cos(rad) >= 0 ? x : x - width;
    const box = { left, right: left + width, top: y - 13, bottom: y + 2 };
    // 带子 = 画布左右边距 … 图例左边界；高度也必须在画布里。
    if (box.left < 2 || box.right > legendX - 6 || box.top < 2 || box.bottom > cy + outer) return false;
    if (boxes.some((other) => box.left < other.right && box.right > other.left && box.top < other.bottom && box.bottom > other.top)) {
      return false;
    }
    boxes.push(box);
  }
  return true;
}

/**
 * 饼图半径：从数据图高度上限倒算（`bodyH = max(直径, 图例高) + 24`，那 24 是上下呼吸），
 * 夹在 72…108。
 *
 * 图例比直径高时（多扇区 / 「其他」有明细）半径不是撑高的那个，`bodyH` 仍由图例行数
 * 决定——那时图就不在 245px 上限内，要由编译器的放宽阶梯报出来（宁可报，也不缩字）。
 */
function pieOuterOf(spec: DiagramSpec): number {
  return Math.max(72, Math.min(108, Math.floor((bodyBudgetOf(spec, 'data', 0) - 24) / 2)));
}

function pieChart(spec: DiagramSpec): ChartFigure {
  const items = (spec.items ?? [])
    .filter((item) => typeof item.value === 'number' && (item.value as number) > 0)
    .map((item) => ({ name: item.name, value: item.value as number }));
  if (!items.length) return emptyFigure('（没有饼图数据：spec 缺 items 或值全为 0）');
  const donut = spec.donut === true;
  const total = items.reduce((sum, item) => sum + item.value, 0);
  const outer = pieOuterOf(spec);
  const slices = pieSlicesOf(items, total, outer);
  // 饼图也一样得让出高度：直径从类型上限倒算（下限 72px 半径，再小就分不清扇区）。
  // 不是在后面缩整张图——缩图就等于缩字。
  const inner = donut ? Math.round(outer * 0.575) : 0;
  const diameter = outer * 2;
  const cx = CHART_PAD + outer - CHART_PAD / 2;
  const legendX = cx + outer + 22;
  const legendW = CHART_W - legendX;
  // 图例行数 = 扇区数 + 「其他」的明细行数。
  const legendRows = slices.reduce((sum, slice) => sum + 1 + slice.details.length, 0);
  const rows = legendRows * LEGEND_H;
  const bodyH = Math.max(diameter, rows) + 24;
  const cy = 12 + Math.max(diameter, rows) / 2;

  const parts: string[] = [];
  let angle = -90;
  const labels: string[] = [];
  slices.forEach((slice) => {
    const sweep = (slice.percent / 100) * 360;
    const end = angle + sweep;
    const path = arcPath(cx, cy, outers(outer, inner), angle, end);
    // 扇区用 EXPORT_PALETTE 的**实色**（与结构图的实色分组标签一致），
    // 白色 1.5px 描边把相邻扇区分开；斜纹只在灰度下起作用，用白色低对比叠一层。
    parts.push(`<path d="${path}" fill="${sliceColor(slice.pattern)}" stroke="${P.background}" stroke-width="1.5"/>`);
    const hatch = pieHatch(slice.pattern);
    if (hatch) parts.push(`<path d="${path}" fill="url(#${hatch})"/>`);
    const mid = angle + sweep / 2;
    const rad = (mid * Math.PI) / 180;
    if (slice.percent >= PIE_SMALL_PERCENT) {
      // 够大的扇区：百分比写在扇区里（0.68R 处，深色底配白字）。
      labels.push(text(cx + Math.cos(rad) * outer * 0.68, cy + Math.sin(rad) * outer * 0.68 + 4, `${slice.percent.toFixed(1)}%`, {
        size: FONT.sub, fill: inkOn(sliceColor(slice.pattern)), anchor: 'middle', bold: true,
      }));
    } else {
      // 走到这里只可能是「外置放得下」的那一种：引导线从扇区边缘拉出一小段。
      const x1 = cx + Math.cos(rad) * (outer + 3);
      const y1 = cy + Math.sin(rad) * (outer + 3);
      const x2 = cx + Math.cos(rad) * (outer + 13);
      const y2 = cy + Math.sin(rad) * (outer + 13);
      const right = Math.cos(rad) >= 0;
      labels.push(`<line x1="${round(x1)}" y1="${round(y1)}" x2="${round(x2)}" y2="${round(y2)}" stroke="${AXIS}" stroke-width="1"/>`);
      labels.push(text(x2 + (right ? 3 : -3), y2 + 4, `${slice.percent.toFixed(1)}%`, {
        size: FONT.sub, fill: INK2, anchor: right ? 'start' : 'end',
      }));
    }
    angle = end;
  });

  // 图例（右侧）：名称 + 原值 + 百分比；「其他」下面逐条列明细。
  const legend: string[] = [];
  let row = 0;
  slices.forEach((slice) => {
    const y = 12 + row * LEGEND_H;
    legend.push(pieSwatch(legendX, y + 2, slice.pattern));
    legend.push(text(legendX + 20, y + 11, fitOneLine(slice.name, legendW - 74, FONT.sub), { size: FONT.sub, fill: INK2 }));
    legend.push(text(CHART_W - 4, y + 11, `${formatValue(slice.value)}（${slice.percent.toFixed(1)}%）`, {
      size: FONT.sub, fill: INK2, anchor: 'end',
    }));
    row += 1;
    slice.details.forEach((detail) => {
      const detailY = 12 + row * LEGEND_H;
      legend.push(text(legendX + 20, detailY + 10, `· ${fitOneLine(detail, legendW - 26, FONT.sub)}`, {
        size: FONT.sub, fill: INK2,
      }));
      row += 1;
    });
  });

  if (donut) {
    // 内环放合计（这是环图而不是饼图的理由：一眼看到总量）。
    legend.push(text(cx, cy - 2, formatValue(total), { size: FONT.title, fill: INK, anchor: 'middle', bold: true }));
    legend.push(text(cx, cy + LINE.sub, '合计', { size: FONT.sub, fill: INK2, anchor: 'middle' }));
  }

  const summary = `${items.length} 项 · 合计 ${formatValue(total)}`;
  const defs = pieDefs(slices.map((slice) => slice.pattern));
  const svgParts = [defs, ...parts, ...labels, ...legend].join('');
  return figure(spec, bodyH, svgParts, summary);
}

/** 扇区实色：前 5 个直接用 EXPORT_PALETTE.series；「其他」用中性灰。 */
function sliceColor(pattern: number): string {
  return pattern >= 5 ? P.neutral.line : strokeOf(pattern);
}

/** WCAG 相对亮度（sRGB → 线性）：用来在实色扇区上选字色。 */
function relativeLuma(hex: string): number {
  const value = Number.parseInt(hex.replace('#', ''), 16);
  const channel = (raw: number) => {
    const c = raw / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const r = channel((value >> 16) & 0xff);
  const g = channel((value >> 8) & 0xff);
  const b = channel(value & 0xff);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** 实色底上选字色：白字/墨字谁的对比度高就用谁（#94A3B8 上白字只有 2.5:1，要换黑）。 */
function inkOn(fill: string): string {
  const contrast = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  const base = relativeLuma(fill);
  return contrast(base, relativeLuma(P.text)) >= contrast(base, 1) ? P.text : P.background;
}

/** 扇区斜纹 id（0 = 实色无纹）。 */
function pieHatch(pattern: number): string | null {
  return pattern === 0 ? null : `ph-${pattern}`;
}

/**
 * 斜纹定义：白色低密度线条，**只叠在实色上面**。
 *
 * 为什么还要它：EXPORT_PALETTE 的蓝/绿/橙在灰度下的亮度只差 4~11 级
 * （95.7 / 100.4 / 88.6），纯色扇区转黑白后几乎一样深。斜纹把亮度拉开一档，
 * 间距按扇区序号递减（12→9→7px），既是纹理也是第二标识。
 */
function pieDefs(patterns: number[]): string {
  const ids = [...new Set(patterns)].filter((pattern) => pattern !== 0);
  if (!ids.length) return '';
  const color = P.background;
  const defs = ids.map((pattern) => {
    const id = `ph-${pattern}`;
    const spacing = [0, 12, 9, 7, 9, 10][pattern % 6] || 9;
    if (pattern % 6 === 4) {
      return `<pattern id="${id}" width="${spacing}" height="${spacing}" patternUnits="userSpaceOnUse"><circle cx="${spacing / 2}" cy="${spacing / 2}" r="1.4" fill="${color}" opacity="0.75"/></pattern>`;
    }
    const second = pattern % 6 === 2
      ? `<line x1="0" y1="0" x2="${spacing}" y2="0" stroke="${color}" stroke-width="1" opacity="0.75"/>`
      : '';
    return `<pattern id="${id}" width="${spacing}" height="${spacing}" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="${spacing}" stroke="${color}" stroke-width="1" opacity="0.75"/>${second}</pattern>`;
  });
  return `<defs>${defs.join('')}</defs>`;
}

/** 图例色块：实色 + 同款斜纹（与扇区一致，黑白打印也对得上）。 */
function pieSwatch(x: number, y: number, pattern: number): string {
  const hatch = pieHatch(pattern);
  return `<rect x="${x}" y="${y}" width="14" height="10" rx="2" fill="${sliceColor(pattern)}" stroke="${P.neutral.line}" stroke-width="0.8"/>${
    hatch ? `<rect x="${x}" y="${y}" width="14" height="10" rx="2" fill="url(#${hatch})"/>` : ''
  }`;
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
  // 雷达图同样按上限倒算半径（上下留：顶部标签 30 + 底部 24）。
  const legend = legendOf(0, series.map((s) => s.name));
  const radius = Math.max(80, Math.min(118, Math.floor((bodyBudgetOf(spec, 'data', legend.height) - 54) / 2)));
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
  /** 轴的量纲说明（印在轴左端）：`周` / `月` / `日`。 */
  unit: string;
}

/**
 * 刻度步长的候选（周轴：每几周一个标签）。
 *
 * 为什么要选步长而不直接每格一个标签：标签放不下时以前是**默默不印**（每列只有 22px，
 * 「第 1 周」要 38px），结果整条时间轴一根刻度字都没有——图变成一条无参照的网格
 * （owner 点名的不合格项）。现在反过来：先保"字能放下"，放不下就**隔几周一标**。
 */
const WEEK_STEPS = [1, 2, 3, 4, 6, 8, 12, 16, 26, 52] as const;

/** 时间轴至少要有的标签数（少了就不叫时间轴了）。 */
const GANTT_MIN_TICKS = 3;

/** 一张图上标签之间至少留的空白（px）。 */
const TICK_LABEL_GAP = 10;

/**
 * 选一个“标签放得下”的步长：返回标签所在的周序号（0 起）。
 *
 * `pxPerDay` 是绘图区的日宽度。先找最密的步长（1 周）——放不下就往上抬一档；
 * 抬到底也放不下就用最后一档（宁可不均匀也不能无字）；标数不足 `GANTT_MIN_TICKS`
 * 时反过来缩一档（短工期的图靠标签本身短，例如只有两周时步长 1 仍能放下）。
 */
function weekTickWeeks(totalWeeks: number, pxPerDay: number, labelOf: (week: number) => string): number[] {
  const widestOf = (step: number): number => {
    let widest = 0;
    for (let week = 0; week < totalWeeks; week += step) widest = Math.max(widest, textWidth(labelOf(week), FONT.sub));
    return widest;
  };
  let chosen = WEEK_STEPS[WEEK_STEPS.length - 1];
  for (const step of WEEK_STEPS) {
    if (step * 7 * pxPerDay >= widestOf(step) + TICK_LABEL_GAP) {
      chosen = step;
      break;
    }
  }
  // 标签太少（短图）：把步长收紧一档，凑到至少 3 个刻。
  while (chosen > 1 && Math.ceil(totalWeeks / chosen) < GANTT_MIN_TICKS) {
    const previous = [...WEEK_STEPS].filter((step) => step < chosen).pop();
    if (!previous) break;
    const spacing = previous * 7 * pxPerDay;
    if (spacing < widestOf(previous) + TICK_LABEL_GAP) break;
    chosen = previous;
  }
  const weeks: number[] = [];
  for (let week = 0; week < totalWeeks; week += chosen) weeks.push(week);
  return weeks;
}

function ganttAxisOf(rows: GanttRow[], spec: DiagramSpec, pxPerDay: number): GanttAxis {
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
      // 周刻度：对齐到起点所在周的周一（真实投标排期都是按周对齐的），
      // 再按“标签放得下”隔周印（而不是放不下就一个字也不印）。
      const weekday = ((startDay % 7) + 7) % 7; // 1970-01-01 是周四 → 0 = 周四
      const toMonday = (weekday + 6) % 7; // 周四→3（周一在 3 天前）
      const dateAt = (offset: number) => {
        const date = dateOf(startDay + offset);
        return `${date.getUTCMonth() + 1}/${date.getUTCDate()}`;
      };
      const totalWeeks = Math.max(1, Math.ceil((spanDays + toMonday) / 7));
      const weeks = weekTickWeeks(totalWeeks, pxPerDay, (week) => dateAt(week * 7 - toMonday));
      for (const week of weeks) {
        const day = week * 7 - toMonday;
        if (day < 0 || day > spanDays) continue;
        ticks.push({ day, label: dateAt(day) });
      }
    }
  } else if (month) {
    // 周基准 + 月刻度：每 4 周一条（相对周，不编日历），同样按宽度选步长。
    const totalWeeks = Math.max(1, Math.ceil(spanDays / 7));
    const weeks = weekTickWeeks(totalWeeks, pxPerDay, (week) => `第 ${week + 1} 周`);
    for (const week of weeks) ticks.push({ day: week * 7, label: `第 ${week + 1} 周` });
  } else {
    const totalWeeks = Math.max(1, Math.ceil(spanDays / 7));
    const weeks = weekTickWeeks(totalWeeks, pxPerDay, (week) => `第 ${week + 1} 周`);
    for (const week of weeks) ticks.push({ day: week * 7, label: `第 ${week + 1} 周` });
  }
  const span = Math.max(1, (ticks.length ? ticks[ticks.length - 1].day : 0) + (month ? 31 : 7), last - first + 1);
  const unit = month ? '月' : byDate ? '日' : '周';
  return { month, origin: first, span, ticks, unit };
}

function ganttChart(spec: DiagramSpec): ChartFigure {
  const rows = ganttRows(spec);
  if (!rows.length) return emptyFigure('（没有甘特任务：spec 缺 tasks）');

  // 左侧任务名列：宽度按最长名字（封顶 176px），超出的名字单行截断。
  const nameW = Math.min(
    176,
    Math.max(96, Math.max(...rows.map((row) => textWidth(row.name, FONT.node))) + 18),
  );
  /** 轴区：刻度线 4px + 标签行（字墨 13px） + 呼吸，共 22px（再高就把甘特图顶出 310px 上限）。 */
  const axisH = 22;
  // 组名行高：12px 粗体字的字盒 16px + 2px 呼吸，再压就会压到下一行的任务名。
  const GROUP_H = 18;
  const bodyTop = 0;
  const timelineX = nameW + 8;
  const timelineW = CHART_W - timelineX - 2;
  // 时间轴要先知道“一天多少像素”才能选“几个周印一个标签”——以前是先定刻度再看宽度，
  // 放不下就 return（一个字也不印），于是 16 周的排期图上只剩一片没有参照的网格。
  const spanGuess = Math.max(1, ...rows.map((row) => row.start + row.days)) - Math.min(...rows.map((row) => row.start)) + 1;
  const axis = ganttAxisOf(rows, spec, timelineW / spanGuess);

  const groups: Array<{ key: string; rows: GanttRow[] }> = [];
  rows.forEach((row) => {
    const found = groups.find((group) => group.key === row.group);
    if (found) found.rows.push(row);
    else groups.push({ key: row.group, rows: [row] });
  });

  // 行高从甘特图上限倒算（第 3 批）：以前写死 24px，3 个分组 10 个任务就是 537px，
  // 超出上限 310 一大截，编译器只能放宽。现在把剩下的高度平均到每一行，
  // 夹在 17…24：17px 是「9px 条 + 上下各 4px」的硬底，再矮任务名就会相互压字（13px 字的行盒 17px）。
  const groupBands = groups.filter((group) => Boolean(group.key)).length;
  const budget = bodyBudgetOf(spec, 'gantt', axisH);
  const rowH = Math.max(
    17,
    Math.min(24, Math.floor((budget - groupBands * GROUP_H) / Math.max(1, rows.length))),
  );

  let y = bodyTop;
  const xOf = (day: number) => round(timelineX + ((day - axis.origin) / axis.span) * timelineW);

  const parts: string[] = [];
  const patternIds: string[] = [];
  groups.forEach((group, groupIndex) => {
    const groupTop = y;
    if (group.key) {
      parts.push(`<rect x="0" y="${groupTop}" width="${CHART_W}" height="${GROUP_H}" fill="${P.neutral.rule}" opacity="0.55"/>`);
      parts.push(text(2, groupTop + 13, group.key, { size: FONT.band, fill: INK, bold: true }));
      y += GROUP_H;
    }
    group.rows.forEach((row) => {
      const rowTop = y;
      parts.push(text(2, rowTop + rowH / 2 + 4, fitOneLine(row.name, nameW - 6, FONT.node), {
        size: FONT.node, fill: INK,
      }));
      const x1 = xOf(row.start);
      if (row.milestone) {
        // 里程碑：菱形（不占工期，画在起点上）
        parts.push(`<path d="M${x1} ${rowTop + rowH / 2 - 6} L${x1 + 6} ${rowTop + rowH / 2} L${x1} ${rowTop + rowH / 2 + 6} L${x1 - 6} ${rowTop + rowH / 2} Z" fill="${strokeOf(groupIndex)}" stroke="${strokeOf(groupIndex)}"${groupDash(groupIndex)}/>`);
      } else {
        const x2 = Math.max(x1 + 2, xOf(row.start + row.days));
        const barH = Math.min(13, Math.max(9, rowH - 6));
        const barY = rowTop + (rowH - barH) / 2;
        const id = `pt-${groupIndex}`;
        if (groupIndex % 5 !== 0) patternIds.push(id);
        parts.push(
          `<rect x="${x1}" y="${barY}" width="${round(x2 - x1)}" height="${barH}" rx="2" fill="${fillOf(groupIndex)}" stroke="${strokeOf(groupIndex)}" stroke-width="1.2"${groupDash(groupIndex)}/>${
            groupIndex % 5 === 0 ? '' : `<rect x="${x1}" y="${barY}" width="${round(x2 - x1)}" height="${barH}" rx="2" fill="url(#${id})"/>`
          }`,
        );
      }
      y += rowH;
    });
    // 分组之间的分隔线（浅，不与网格抢）
    parts.push(`<line x1="0" y1="${y}" x2="${CHART_W}" y2="${y}" stroke="${GRID}" stroke-width="1"/>`);
  });

  // ── 时间轴：基线 + 刻度线 + 标签（标签只印放得下的那些步长，绝不“放不下就不印”）──
  const plotBottom = y;
  const axisY = plotBottom + 4;
  parts.push(`<line x1="${timelineX - 4}" y1="${axisY}" x2="${CHART_W - 2}" y2="${axisY}" stroke="${AXIS}" stroke-width="1.2" data-gantt-axis="1"/>`);
  axis.ticks.forEach((tick) => {
    const x = xOf(tick.day);
    // 竖网格：给读者对齐任务条用（浅，不抢刻度）。
    parts.push(`<line x1="${x}" y1="${bodyTop}" x2="${x}" y2="${axisY}" stroke="${GRID}" stroke-width="1"/>`);
    // 刻度线：轴下面一小截。
    parts.push(`<line x1="${x}" y1="${axisY}" x2="${x}" y2="${axisY + 4}" stroke="${AXIS}" stroke-width="1.2"/>`);
    const labelW = textWidth(tick.label, FONT.sub);
    // 首尾标签贴边时改用左/右对齐，不许出画布（出画布=被裁字）。
    const anchor: 'start' | 'middle' | 'end' = x - labelW / 2 < timelineX
      ? 'start'
      : x + labelW / 2 > CHART_W - 2
        ? 'end'
        : 'middle';
    const textX = anchor === 'start' ? timelineX : anchor === 'end' ? CHART_W - 2 : x;
    parts.push(text(textX, axisY + 16, tick.label, { size: FONT.sub, fill: INK2, anchor, mark: 'data-gantt-tick="1"' }));
  });
  // 轴名/量纲：没有日期时就是“序号轴”，必须写明单位，否则读者不知道 1 格代表什么。
  parts.push(text(2, axisY + 16, `时间（${axis.unit}）`, { size: FONT.sub, fill: INK2 }));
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

/**
 * 页脚：**只印数据来源**（宋体 12px 灰，右下角）。
 *
 * 左边那句「3 个系列 · 6 个类目」是开发视角的统计元信息，不是图的内容——
 * 正文的图题已经说明了这是什么图，图里再印一行统计数字会让评标专家以为是数据。
 * 需要调试时把 `CHART_FOOTER_SUMMARY` 打开（默认关），生产输出保持空白。
 */
export const CHART_FOOTER_SUMMARY = false;

function footerOf(spec: DiagramSpec, summary: string): string {
  const source = String(spec.source ?? '').trim();
  const label = source ? `数据来源：${source}` : '数据来源：未注明';
  const left = CHART_FOOTER_SUMMARY ? `<div class="fsum">${esc(summary)}</div>` : '';
  return `<div class="ftr"><div class="frow">${left}<div class="fsrc">${esc(label)}</div></div></div>`;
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
