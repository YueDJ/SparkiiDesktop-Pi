/**
 * re-export 桩（P1 共享层搬迁，设计附录 A）。
 *
 * 数据图（柱/线/饼/雷达/甘特）的 HTML 模板。运行时代码已经搬到 `apps/desktop/shared/figures/figure-chart-html.ts`：
 * `shared/**` 不许 runtime import `agents/**`，所以纯逻辑必须住在中立层。
 * 这里保留同名导出只为**不打断智能体层既有 import 与测试**；P3 删桩并改调用点。
 */
export * from '../../../shared/figures/figure-chart-html.js';
