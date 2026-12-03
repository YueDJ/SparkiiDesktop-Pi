/**
 * 版心口径 — 单一来源（docx 编译器 / 表格列宽 / 出图目标 / 图显示宽都从这里取）。
 *
 * 换算依据：1 inch = 1440 twip = 96 CSS px，所以 1 twip = 1/15 px。
 * A4 纵向页宽 11906 twip；Word 中文版「普通」页边距 左 1797（留装订线）、右 1440，
 * 版心宽 = 11906 − 1797 − 1440 = 8669 twip = 15.29cm。
 *
 * 图显示宽向下取整到 577px（577 × 15 = 8655 twip），留 14 twip 余量；
 * 绝不能向上取整成 578px：578 × 15 = 8670 > 8669，图会压出右页边距（真机 −0.005cm）。
 *
 * 别在别处再写 9000 / 586 / 1831 这类数：它们分别比版心宽 331 twip、8 px、
 * 25 px，表格与图会压右页边距（P1a 之前就是这样）。
 */

/** 版心宽（twip）。= A4 11906 − 左边距 1797 − 右边距 1440。 */
export const BODY_WIDTH_TWIP = 8669;

/** twip ↔ 逻辑 px 的换算率：1440 twip = 1 inch = 96 px。 */
export const TWIP_PER_PX = 15;

/** 版心宽（逻辑 px @96dpi）= floor(8669 / 15) = 577（向下取整，留 14 twip 余量）。
 *  docx 图片单位也是 96dpi（1px = 9525 EMU）。 */
export const BODY_WIDTH_PX = Math.floor(BODY_WIDTH_TWIP / TWIP_PER_PX);

/** 1cm 对应的 twip（用于把招标文件里的 cm 页边距换算成 docx 的 twip）。 */
export const TWIP_PER_CM = 566.929;
