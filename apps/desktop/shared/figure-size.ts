/**
 * 图高上限 / 图内最小字号 —— 单一来源（《标书成品视觉规范》第 2 批：图的尺寸与留白）。
 *
 * 为什么要有这个模块：图的高度上限以前是**一个**数（`FIGURE_MAX_HEIGHT_PX = 512`，
 * 0.55 版心高），一张 1:1 的竖图就能把整页吃掉；而数据图（柱/线/饼/雷达）根本不需要
 * 那么高——每多 100px 就是页面上多 100px 的白。所以上限按**图类型**分档，档位、字号
 * 下限、放宽阶梯都钉在这一份文件里：编译器的判定、占位图的渲染尺寸、测试的口径
 * 三处必须是同一组数（各写一份必然 drift）。
 *
 * 位置：`shared/`——主进程（`docx-compile-service.ts` / `ipc.ts`）与智能体层
 * （`figure-placeholder.ts`、出图模板）都要用它，所以不能待在某一侧。
 *
 * ## 百分比的分母
 *
 * 规范的档位是「占版心高的百分比」（0.30 / 0.38 / 0.40 / 0.46）。这里的基准取
 * **816px**（= 577 × √2，A4 纵向整页的逻辑高），与规范第 2 批给出的 px 上限
 * （245 / 310 / 330 / 375）逐项一致。真实版心高按 profile 算是 930px（16838 − 2×1440
 * twip = 698pt），所以这些上限折算成「占真实版心高」是 0.26 / 0.33 / 0.36 / 0.40 ——
 * 比规范写的比例**更严**，不会更松。
 *
 * ## 最小字号与缩放的冲突
 *
 * 图是位图：缩放多少，图里的字就跟着缩多少。出图模板的字号梯底现在是 12.67px
 * （12.67 × 0.75 ≈ **9.5pt**），所以图在**天然尺寸**下就已经贴着 9.5pt 下限；再往下缩，
 * 字就一定小于 9pt。规范的处理办法是「优先保字号：把高度上限放宽一档，并记一条
 * warning」，所以这里给出一条**放宽阶梯**：一档一档往上试，直到字能读为止，
 * 最宽到第 1 批的 512px。连 512 都守不住 9pt 时（图天然就比 512 还高）按 512 收尾：
 * 这是唯一破 9pt 的情形，`minFontPt` 会如实报出来，调用方必须发 warning。
 */

/** 图类型（按规范第 2 批的档位分组，不是 DiagramSpec 的 type）。 */
export type FigureKind = 'data' | 'gantt' | 'structure' | 'pending' | 'unknown';

/**
 * 上限的基准高（逻辑 px @96dpi）：A4 纵向整页 577 × √2 = 816。
 *
 * 第 1 批把「版心高 698pt」当 930px 用过，但规范第 2 批的 px 上限（245/310/330/375）
 * 是按 816 算出来的整数档，这里跟规范对齐（见文件头「百分比的分母」）。
 */
export const FIGURE_CAP_BASIS_PX = 816;

/**
 * 各类型的高度上限（逻辑 px @96dpi）：
 *  - `data`（柱/线/饼/雷达）0.30 → 245px：数据图不需要高，高了全是浪费；
 *  - `gantt` 0.38 → 310px：任务多时确实要高度，但别吃满页；
 *  - `pending`（素材占位）0.32 → 261px：占位只是「这里缺东西」，不替将来的扫描件占整页
 *    （第 3 批：0.40 / 330px 时最后一张占位图仍然会把一整页占掉、空 63%，再矮一档）；
 *  - `structure`（架构/拓扑/流程/时序）0.46 → 375px：信息密度高，允许更高；
 *  - `unknown`（认不出来源的图，比如用户自己贴的照片）512px = 第 1 批的 0.55 版心高：
 *    对不认识的图不擅自缩小（一张营业执照扫描件本来就该占大半页）。
 *
 * 注意：512 是「放宽」的最后一档，不是硬天花板；再牛的图要死保 9pt 时允许回到天然尺寸，
 * 但不超过一页（`FIGURE_PAGE_FIT_PX`）。
 */
export const FIGURE_HEIGHT_CAP_PX: Record<FigureKind, number> = {
  data: Math.round(0.3 * FIGURE_CAP_BASIS_PX), // 245
  gantt: Math.round(0.38 * FIGURE_CAP_BASIS_PX), // 310
  pending: Math.round(0.32 * FIGURE_CAP_BASIS_PX), // 261
  structure: Math.round(0.46 * FIGURE_CAP_BASIS_PX), // 375
  unknown: 512,
};

/**
 * 一页上限（逻辑 px @96dpi）：一张图再高也不能超过一整页（816 = A4 纵向整页高）。
 *
 * 放宽阶梯走完还守不住 9pt 时，就按**天然尺寸**出图（保字号），只拿这个值当兵底：
 * 自然高度超过一整页的图反正也放不进页面，那才不得不再压（并 warning）。
 */
export const FIGURE_PAGE_FIT_PX = FIGURE_CAP_BASIS_PX;

/** 逻辑 px → pt（96dpi：1px = 0.75pt）。 */
export const PX_TO_PT = 0.75;

/** 出图模板字号梯的底（`shared/figures/figure-frame.ts` 的 `FONT.sub`），逻辑 px @96dpi。 */
export const FIGURE_MIN_FONT_PX = 12.67;

/** 图内最小字号（pt）：小五 9pt 是旧红线，P2-5 把目标提到 **9.5pt**（离 8.625 有 0.875 余量）。 */
export const FIGURE_MIN_FONT_PT = 9.5;

/** 字号比较的容差（px → pt 的取整误差，0.05pt 以内不算破线）。 */
const FONT_PT_EPSILON = 0.05;

/**
 * 放宽阶梯：该类型命中上限后，为保 9pt 允许往上试的档位（含首档，升序）。
 *
 * 顺序就是规范的档位梯度（数据图最严 → 结构图最宽），最后兜到 512px；
 * 512 那一档不再往上升——它就是第 1 批已验收的「一页放得下的最大图」。
 * 档位按数值排序（占位档 261 比甘特 310 低，写死的数组顺序靠不住）。
 */
export function figureRelaxLadder(kind: FigureKind): number[] {
  const steps = [
    FIGURE_HEIGHT_CAP_PX.data,
    FIGURE_HEIGHT_CAP_PX.gantt,
    FIGURE_HEIGHT_CAP_PX.pending,
    FIGURE_HEIGHT_CAP_PX.structure,
    FIGURE_HEIGHT_CAP_PX.unknown,
  ];
  const cap = FIGURE_HEIGHT_CAP_PX[kind];
  const ladder = [...new Set(steps)].sort((a, b) => a - b).filter((step) => step >= cap);
  return ladder.length ? ladder : [cap];
}

/** `DiagramSpec.type` → 规范档位。认不出来的一律 `unknown`（不擅自缩小）。 */
export function figureKindOfSpecType(type: unknown): FigureKind {
  const value = String(type ?? '').trim().toLowerCase();
  if (value === 'chart-bar' || value === 'chart-line' || value === 'chart-pie' || value === 'chart-radar') {
    return 'data';
  }
  if (value === 'gantt') return 'gantt';
  if (value === 'architecture' || value === 'topology' || value === 'flowchart' || value === 'sequence') {
    return 'structure';
  }
  return 'unknown';
}

/**
 * 图片引用 → 档位（不看 `.json` 源就能定的那部分）：`figures/pending-xx.png` 是素材占位。
 * 其它引用交给调用方读 `<name>.json` 的 `type`（`figureKindOfSpecType()`）。
 */
export function figureKindOfRef(ref: unknown): FigureKind {
  const base = String(ref ?? '')
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    ?.replace(/\.png$/i, '');
  return base && base.startsWith('pending-') ? 'pending' : 'unknown';
}

/** 缩放倍率 → 图内落地的字号（pt）。 */
export function figureMinFontPtOf(scale: number, minFontPx: number = FIGURE_MIN_FONT_PX): number {
  return minFontPx * PX_TO_PT * scale;
}

/**
 * 缩放倍率的下限：再小就把图里最小的字压到 9pt 以下。
 * 字号梯底 12px 时下限正好是 1（天然尺寸就已经贴着下限）。
 */
export function figureScaleFloor(minFontPx: number = FIGURE_MIN_FONT_PX): number {
  const designPt = Math.max(1, minFontPx) * PX_TO_PT;
  return FIGURE_MIN_FONT_PT / designPt;
}

export interface FigureFitInput {
  kind: FigureKind;
  /** 位图自身像素尺寸。 */
  dims: { w: number; h: number };
  /** 版心内可用的显示宽（逻辑 px）。 */
  maxWidthPx: number;
  /** 图内最小字号（设计 px @96dpi）；缺省 = 字号梯底 12px（9pt）。 */
  minFontPx?: number;
}

export interface FigureFit {
  /** 显示宽（逻辑 px，等比缩放后的结果）。 */
  width: number;
  /** 显示高（逻辑 px）。 */
  height: number;
  /** 最终命中的高度上限（逻辑 px）。 */
  capPx: number;
  /** 规范建议的上限（放宽前）。 */
  suggestedCapPx: number;
  /** 为保字号放宽了几档（0 = 一档没放宽）。 */
  relaxedSteps: number;
  /** 缩放倍率（1 = 没缩）。 */
  scale: number;
  /** 图内最小字号落地值（pt）。 */
  minFontPt: number;
}

/** 按宽缩到版心（不放大）后的天然高。 */
function naturalHeight(dims: { w: number; h: number }, width: number): number {
  return Math.max(1, Math.round((dims.h * width) / Math.max(1, dims.w)));
}

/** 在给定高上限下等比缩（宽也跟着缩），返回显示尺寸。 */
function fitWithin(dims: { w: number; h: number }, width: number, capPx: number): { width: number; height: number } {
  const height = naturalHeight(dims, width);
  if (height <= capPx) return { width, height };
  return { width: Math.max(1, Math.round((dims.w * capPx) / Math.max(1, dims.h))), height: capPx };
}

/**
 * 一张图的显示尺寸（逻辑 px）：先按版心宽缩，再按**类型**的高度上限缩；
 * 缩到字会小于 9pt 时按放宽阶梯往上让一档（`relaxedSteps > 0`，调用方记一条 warning）；
 * 阶梯走完仍不够——**优先保字号**：回到天然尺寸（再高也只到一页上限 `FIGURE_PAGE_FIT_PX`）。
 *
 * 缩放永远等比（宽跟着缩、由调用方居中），绝不压扁。
 */
export function fitFigureSize(input: FigureFitInput): FigureFit {
  const minFontPx = input.minFontPx && input.minFontPx > 0 ? input.minFontPx : FIGURE_MIN_FONT_PX;
  const width = Math.max(1, Math.min(input.dims.w, input.maxWidthPx));
  const natural = naturalHeight(input.dims, width);
  const suggestedCapPx = FIGURE_HEIGHT_CAP_PX[input.kind];
  const ladder = figureRelaxLadder(input.kind);
  const floor = figureScaleFloor(minFontPx);

  // 天然尺寸本来就在上限内：不缩、不放宽（此时图内字就是设计字号的 9pt）。
  if (natural <= suggestedCapPx) {
    return {
      width,
      height: natural,
      capPx: suggestedCapPx,
      suggestedCapPx,
      relaxedSteps: 0,
      scale: 1,
      minFontPt: figureMinFontPtOf(1, minFontPx),
    };
  }
  for (const [step, capPx] of ladder.entries()) {
    const fitted = fitWithin(input.dims, width, capPx);
    const scale = fitted.height / natural;
    const minFontPt = figureMinFontPtOf(scale, minFontPx);
    if (scale >= floor - 1e-6 || minFontPt >= FIGURE_MIN_FONT_PT - FONT_PT_EPSILON) {
      return { ...fitted, capPx, suggestedCapPx, relaxedSteps: step, scale, minFontPt };
    }
  }
  // 所有档位都会破 9pt 底线：按最后一档（512px = 第 1 批已验收的硬上限）收尾，
  // 并把落地的字号记在 `minFontPt` 里——调用方要发 warning，不能默默小下去。
  // 为什么不像「保字号」那样退回天然尺寸：实测那会把 541px 的图推成单独一页，
  // 空白反而从 23.6% 升到 28.0%（页数 16 → 17）。图多高是软目标，但“整页空白”更丑；
  // 所以这里取「放宽到最宽一档」：最多少 0.5pt 字，换来一页不空。
  const capPx = ladder[ladder.length - 1];
  const fitted = fitWithin(input.dims, width, Math.min(capPx, FIGURE_PAGE_FIT_PX));
  const scale = fitted.height / natural;
  return {
    ...fitted,
    capPx,
    suggestedCapPx,
    relaxedSteps: ladder.length,
    scale,
    minFontPt: figureMinFontPtOf(scale, minFontPx),
  };
}
