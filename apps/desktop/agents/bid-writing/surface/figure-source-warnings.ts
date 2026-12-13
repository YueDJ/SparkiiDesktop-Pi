/**
 * 导出体检里的**数据图来源**检查（P2a，P2 收口）。
 *
 * 以前这里自己去读 `output/figures/*.json` → 归一 spec → `figureWarnings()`，
 * 等于在主进程管线之外**再做一套结论**：管线说 `current`、界面说「未注明数据来源」，
 * 两边各说各话（评审 §5 第 1 行）。
 *
 * 现在只吃**管线状态**：`pipeline` 事件里的每张图快照带 `warnings`（由管线在读到 spec
 * 时用 `figureWarnings(spec)` 算好），这里只做去重与稳定排序。没有快照就是没有结论，
 * 不再回退去读文件——第二套结论正是 P2 要拆掉的东西。
 */
import type { PipelineFigureSnapshot } from '../../../shared/artifacts/pipeline-events.js';

/**
 * 项目里所有图的数据来源体检结果（去重、稳定顺序）。
 *
 * `tasks` = `usePipelineState(...).tasks`（状态只来自 `pipeline` 事件，不来自磁盘）。
 * 空表 = 该会话还没收到管线快照（例如列表页导出），此时不编造结论。
 */
export function figureSourceWarnings(
  tasks: ReadonlyMap<string, PipelineFigureSnapshot>,
): string[] {
  const warnings = new Set<string>();
  for (const name of [...tasks.keys()].sort()) {
    const task = tasks.get(name);
    for (const warning of task?.warnings ?? []) {
      if (warning) warnings.add(warning);
    }
  }
  return [...warnings];
}
