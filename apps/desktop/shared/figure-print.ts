/**
 * 图表打印分辨率口径 — 单一来源（渲染器 / docx 编译 / 标书面板共用）。
 *
 * 图最终贴在 A4 版心上：版心宽 15.5cm = 586 逻辑 px @96dpi，产品口径要求
 * 打印 ≥300dpi，所以出图的目标像素宽是 round(586 × 300 / 96) = 1831。
 *
 * 链路是：本模块给出 `width`（SVG 自身逻辑尺寸）+ `scale`（放大到 1831 宽），
 * `electron/main/security/electron-svg-renderer.ts` 按
 * round(width × scale) × round(height × scale) 出图，
 * `docx-compile-service.ts` 再把这 1831px 按 15.5cm 显示 → 打印 300 ppi。
 *
 * 别在这里退回“按 SVG 原像素出图”：640×550 的图那样只有 99-210 ppi
 * （实测记录见 spike/ppi-fix/REPORT.md）。
 */

/** 版心宽，逻辑 px @96dpi（15.5cm）。docx 的图片单位也是 96dpi（1px = 9525 EMU）。 */
export const FIGURE_BODY_WIDTH_PX = 586;

/** 打印目标分辨率。 */
export const FIGURE_PRINT_DPI = 300;

/** 出图目标像素宽 = 1831（640×550 的图 → scale ≈ 2.861，即 spike 验过的 1831×1574）。 */
export const FIGURE_TARGET_WIDTH_PX = Math.round((FIGURE_BODY_WIDTH_PX * FIGURE_PRINT_DPI) / 96);

/** 把 `sourceWidth` 逻辑 px 的图放大到打印目标宽所需的倍率（不缩小，最小 1x）。 */
export function figurePrintScale(sourceWidth: number): number {
  const width = Number.isFinite(sourceWidth) && sourceWidth >= 1 ? sourceWidth : 1;
  return Math.max(1, FIGURE_TARGET_WIDTH_PX / width);
}

/**
 * `renderDiagram` 要用的渲染框：`width`/`height` 是 SVG 自己的逻辑尺寸（布局盒），
 * `scale` 把它放大到打印目标像素宽。尺寸解析与夹取口径同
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
