/**
 * Spike entry: the shipping modules, bundled for an Electron main process so the
 * acceptance run uses the *product* renderer (resident offscreen window, CSS
 * zoom, 2-D tiling) and the *product* `toHtml()` — not a copy.
 */
export {
  toHtml,
  htmlRenderTarget,
  FIGURE_HTML_WIDTH,
  FIGURE_HTML_MAX_HEIGHT,
} from '../../apps/desktop/agents/bid-writing/surface/figure-html.js';
export {
  normalizeSpec,
  toSvg,
  toDrawioXml,
} from '../../apps/desktop/agents/bid-writing/surface/figure-converter.js';
export { createElectronSvgRenderer } from '../../apps/desktop/electron/main/security/electron-svg-renderer.js';
export { shellDocument, svgDimensions } from '../../apps/desktop/electron/main/security/render-diagram-service.js';
export { FIGURE_TARGET_WIDTH_PX } from '../../apps/desktop/shared/figure-print.js';
