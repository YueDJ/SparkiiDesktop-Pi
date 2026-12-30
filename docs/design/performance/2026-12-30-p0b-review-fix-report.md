# P0-B 结尾审核 B1–B2 修复记录（2026-12-30）

- 审核报告：`perf-design-review-1/docs/design/performance/2026-12-30-performance-impl-review-p0b.md`（BLOCK B1–B2）
- 被修复提交：`9ef57f70`
- 本修复仅覆盖 B1/B2 与对应可证伪测试；两个 caveat（真实 SFX/打包 smoke、P1-1 完整 prune）保持非代码阻塞，仍需构建机/洁净 CI 执行。

## B1 启动页安全隔离（splash 无 preload / 导航守卫提前）

- 新增 `apps/desktop/electron/main/boot-window.ts`：
  - `createSplashWindowOptions()`：无 `preload`，`contextIsolation:true`、`nodeIntegration:false`、`sandbox:true`。
  - `createAppWindowOptions()`：仅应用窗口装配 `preload`。
  - `lockSplashNavigation()`：在 splash 首次加载前安装 `setWindowOpenHandler(() => ({action:'deny'}))` 与 `will-navigate -> preventDefault()`。
- `index.ts`：启动早期创建独立 `splashWin`（无 preload），立即 `lockSplashNavigation` 再 `loadBootSplash`；`assemble` 完成后才创建带 preload 的应用 `win`；应用页加载 + 背景色就绪后 `win.show()` 并销毁 `splashWin`；启动失败/装配失败在 `splashWin` 上展示错误并关闭尚未就绪的应用窗口。
- 测试：`boot-splash.test.ts` 断言 splash options 无 preload/含安全三开关、app options 有 preload、`lockSplashNavigation` 拒绝新窗口并阻止导航、index 创建顺序与销毁时机。真实隔离 Electron probe（临时数据目录/runtime/tools）实测：`splashHasApi="undefined"`、`navigationBlocked=true`、启动页期间窗口数=1、进入应用页后 `appHasApi="object"`、仅剩 `index.html` 窗口。

## B2 更新后台扫描 abort 语义与 state 原子提交

- `installer.ts`：`StartupVerifyOptions`/`PruneOptions` 增加 `signal?: AbortSignal`；`StartupVerdict` 增加可判别 `aborted?`；`verifyStartupWith` 入口、`readSentinel`/`readInstallResult` 后、各分支 `rm`/`chain`/`logUpdateEvent`/`prune` 前后检查 abort，中止返回 `{pending:true, reason:'ABORTED', aborted:true}` 且不继续删除/审计/链写入；成功分支先做 signal-aware prune 再删哨兵/结果，prune 内部逐删除点/审计/链前检查 signal 并采用 audit-before-chain 顺序；过期分支同样先 prune 后清哨兵。
- `service.ts`：`startupScan` 不再在 `verifyStartupWith` 前写共享 `state.*`/`tamperLatched`；将 `signal: scanAbort.signal` 传入 `verifyStartupWith`；仅在 verify 返回且最终 `!aborted` 后一次性提交 `state.*` 与 tamper latch；`mirrorSaysStateWasDestroyed` 保持在 `enforceFloorFromMirror` 写前/后与审计前检查 abort。
- 测试：`update-background-scan.test.ts` 新增 B2 矩阵：预中止、sentinel/install-result 读取与 JSON parse 阶段 abort、成功 prune 审计触发 abort、prune 入口 abort（保留快照/哨兵/结果、审计/链为 0）、过期分支 abort、`startupScan` 在 verify 期间 `shutdown()` 注入后哨兵/结果/链/state 未污染且新实例完整重扫成功、mirror 读阶段 abort 阻止状态重建与审计。

## 定向验证结果

- `pnpm typecheck` → EXIT=0（全部 workspace Done）
- `pnpm lint` → `✖ 101 problems (0 errors, 101 warnings)`（与基线一致）
- `pnpm --filter @sparkii/desktop build:main` → EXIT=0（native exe 构建产物已还原）
- P0-B 定向回归（审核列 11 文件 + update 全套 + update 状态/遍历/设置/平台源）：**39 files passed / 680 passed | 2 skipped (682)**。
- `boot-splash` + `update-background-scan` 专项：**2 files / 19 tests passed**。
- 受影响的既有 `update/install-startup-verify`、`install-transaction`、`service`、`power-cut` 等测试全部通过。
