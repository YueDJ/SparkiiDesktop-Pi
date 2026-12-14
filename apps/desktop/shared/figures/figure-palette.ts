/**
 * 导出图表的**调色板**——单一真相，从这里出去。
 *
 * 为什么单拉一个文件（而不是留在 `agents/bid-writing/surface/figure-converter.ts`）：
 * 主进程的导出链路（`electron/main/ipc.ts` → `shared/figures/*`）与智能体层的模板
 * （结构图 / 数据图）必须共用同一份色值，而 `shared/` 不许反过来 import 智能体层。
 * 所以色值的事实定义在这里，`figure-converter.ts` 只做 re-export（对外 API 不变）。
 *
 * 导出物永远浅色：docx 内嵌图与 .drawio 会被打印、贴进 Word、发给客户，
 * 不能跟随用户界面的深色主题。这些值是导出资产，不是 UI token；
 * 改主题时不要动这里，也不要把它接成 var(--color-*)。
 */
const CANVAS = {
  blue: { fill: '#EFF6FF', stroke: '#2563EB', text: '#1E293B' },
  green: { fill: '#F0FDF4', stroke: '#15803D', text: '#1E293B' },
  orange: { fill: '#FFF7ED', stroke: '#C2410C', text: '#1E293B' },
} as const;

const NEUTRAL = { line: '#94A3B8', rule: '#E2E8F0', lifeline: '#CBD5E1' } as const;

/**
 * P2-6 黑白打印的**第二编码**（明度 + 纹理 + 线型）。
 *
 * 结构图/流程图按分组下标套 .tone-0…5：fill 的灰阶亮度依次变深（243→155，
 * 相邻差 14–21，旧值 ≤10），并叠加斜纹/点纹/横纹/交叉纹与实/虚/点边框；
 * 黑白打印或复印后仍能分辨每一组。颜色是浅色导出资产，不跟 UI 主题。
 */
export const GRAY_TONES = [
  { fill: '#F7FAFF', border: 'solid', size: 'auto', pattern: 'none' },
  {
    fill: '#EDF4FF', border: 'solid', size: 'auto',
    pattern: 'repeating-linear-gradient(45deg, transparent 0 6px, rgba(15,23,42,.20) 6px 8px)',
  },
  {
    fill: '#E1EDFF', border: 'dashed', size: '8px 8px',
    pattern: 'radial-gradient(rgba(15,23,42,.30) 1.1px, transparent 1.3px)',
  },
  {
    fill: '#D4E3FB', border: 'dashed', size: 'auto',
    pattern: 'repeating-linear-gradient(0deg, transparent 0 5px, rgba(15,23,42,.22) 5px 7px)',
  },
  {
    fill: '#C6D8F5', border: 'dotted', size: 'auto',
    pattern: 'repeating-linear-gradient(-45deg, transparent 0 5px, rgba(15,23,42,.22) 5px 7px), repeating-linear-gradient(45deg, transparent 0 5px, rgba(15,23,42,.14) 5px 7px)',
  },
  {
    fill: '#B9CEEF', border: 'dotted', size: 'auto',
    pattern: 'repeating-linear-gradient(90deg, transparent 0 5px, rgba(15,23,42,.22) 5px 7px), repeating-linear-gradient(0deg, transparent 0 5px, rgba(15,23,42,.16) 5px 7px)',
  },
] as const;

export const EXPORT_PALETTE = {
  background: '#FFFFFF',
  text: '#1E293B',
  textSecondary: '#475569',
  canvas: CANVAS,
  /** 连接线/分隔线/泳道线（与语义色无关的中性灰，所有类型共用）。 */
  neutral: NEUTRAL,
  /**
   * 数据图（柱/线/饼/雷达/甘特）的系列色序。
   *
   * 这里**不新增色值**：前三个就是 `canvas` 的三个描边色，第 4/5 个借用正文次要色与
   * 中性线色——系列超过 3 个时宁可借中性灰，也不另起一套色板（打印/黑白仍靠纹理区分）。
   */
  series: [CANVAS.blue.stroke, CANVAS.green.stroke, CANVAS.orange.stroke, '#475569', NEUTRAL.line] as const,
  /**
   * 数据来源小字（图右下角）+ 表下注 + 封面占位框：P1-5 从 `#8A8F98`（白底 3.25:1）
   * 提到 `#6B7280`（白底 4.83:1，WCAG AA 正文 ≥4.5:1）；三处语义同一灰。
   */
  source: '#6B7280',
  /** P2-6 黑白第二编码的灰阶色（同一份来源，图表测试的白名单也读它）。 */
  tones: GRAY_TONES,
  /** .drawio 默认节点样式；与内嵌图的 blue 组一致。 */
  drawio: { fill: '#EFF6FF', stroke: '#2563EB' },
} as const;
