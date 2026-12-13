/**
 * 搬家后的兼容入口（`shared/bid-project`）。
 *
 * 为什么搬：主进程（PR-2 的导入命令）必须复用**同一个** `project.json` 写路径与
 * 交接单落盘实现，而 `electron/main` 不许 import 智能体层（见 `arch-layer-boundaries`）。
 * 这些模块本来就是纯逻辑（`project-index` / `material-import` 只用 `SparkiiApi` 类型），
 * 所以整体搬到 `shared/bid-project/`，智能体层从这里转出去，**没有第二份实现**。
 */
export * from '../../../shared/bid-project/project-list-cache.js';
