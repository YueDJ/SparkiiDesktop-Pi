/**
 * 浏览器安全的审批常量（不导入 node:* / better-sqlite3）。
 *
 * 渲染进程（`apps/desktop/src/trust/HighRiskApprovalDialog.tsx`）需要
 * `DEFAULT_APPROVAL_TIMEOUT_MS`；从包根入口 `@sparkii/approval` 值导入会把
 * `audit.ts -> better-sqlite3` 整条主进程依赖打进 renderer bundle，Electron
 * file:// 启动时初始化失败导致 #root 白屏。常量单独放这里，根入口照常 re-export。
 */
export const DEFAULT_APPROVAL_TIMEOUT_MS = 300_000;
