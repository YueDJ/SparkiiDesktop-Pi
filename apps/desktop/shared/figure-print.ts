/**
 * 图表打印分辨率口径 — 单一来源（渲染器 / docx 编译 / 标书面板共用）。
 *
 * 图最终贴在 A4 版心上：版心宽取自 `docx-metrics.ts`（8669 twip → 向下取整 577 逻辑 px @96dpi），
 * 产品口径要求打印 ≥300dpi，所以出图的目标像素宽是 round(577 × 300 / 96) = 1803。
 *
 * 链路是：本模块给出 `width`（SVG 自身逻辑尺寸）+ `scale`（放大到 1803 宽），
 * `electron/main/security/electron-svg-renderer.ts` 按
 * round(width × scale) × round(height × scale) 出图，
 * `docx-compile-service.ts` 再把这 1803px 按版心宽 577px 显示 → 打印 300 ppi。
 *
 * 别在这里退回“按 SVG 原像素出图”：640×550 的图那样只有 99-210 ppi
 * （实测记录见 spike/ppi-fix/REPORT.md）。
 */
import { BODY_WIDTH_PX } from './docx-metrics.js';

/** 版心宽，逻辑 px @96dpi（577px = 8655 twip，比 8669 的版心留 14 twip 余量）。 */
export const FIGURE_BODY_WIDTH_PX = BODY_WIDTH_PX;

/** 打印目标分辨率。 */
export const FIGURE_PRINT_DPI = 300;

/** 出图目标像素宽 = 1803（640×550 的图 → scale ≈ 2.817）。 */
export const FIGURE_TARGET_WIDTH_PX = Math.round((FIGURE_BODY_WIDTH_PX * FIGURE_PRINT_DPI) / 96);

/**
 * 把 `sourceWidth` 逻辑 px 的图变成打印目标宽 1803px 所需的倍率。
 *
 * 这是**精确**倍率，不夹在 ≥1：源图比 1803 还宽时按 <1 缩小（2040 → 0.884）。
 * 理由是这个目标宽本来就是承诺本身 —— 1803px 贴在 15.29cm 版心上就是 300ppi，
 * 源图再宽只是多出来的像素：既不会更清楚（打印已到 300ppi，多出的量被丢掉），
 * 又会让目标框超出屏幕（Windows offscreen 窗口宽被夹到 1920），把宽图变成
 * 根本画不出来的图。CSS `zoom` 缩小是**重新光栅化**（不是重采样），中文标签
 * 仍是按最终像素画出来的矢量字形，实测颜色数没有退化（见验证报告）。
 */
export function figurePrintScale(sourceWidth: number): number {
  const width = Number.isFinite(sourceWidth) && sourceWidth >= 1 ? sourceWidth : 1;
  return FIGURE_TARGET_WIDTH_PX / width;
}

/**
 * `renderDiagram` 要用的渲染框：`width`/`height` 是 SVG 自己的逻辑尺寸（布局盒），
 * `scale` 把它缩放（源图比目标宽时 <1）到打印目标像素宽 1803px。尺寸解析与夹取口径同
 * `render-diagram-service.ts` 的 `svgDimensions()`（1..4096，找不到就 800×500）。
 */
export function figureRenderTarget(svg: string): { width: number; height: number; scale: number } {
  const number = (re: RegExp): number | undefined => {
    const match = re.exec(svg);
    return match ? Number(match[1]) : undefined;
  };
  const viewBox = /viewBox="\d+\s+\d+\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)"/.exec(svg);
  const clamp = (value: number) => Math.min(4096, Math.max(1, Math.round(value)));
  const width = clamp(number(/width="(\d+(?:\.\d+)?)"/) ?? Number(viewBox?.[1] ?? 800));
  const height = clamp(number(/height="(\d+(?:\.\d+)?)"/) ?? Number(viewBox?.[2] ?? 500));
  return { width, height, scale: figurePrintScale(width) };
}
