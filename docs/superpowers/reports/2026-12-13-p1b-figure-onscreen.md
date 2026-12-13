# P1b 渲染层：图按版本读、pipeline 状态上屏、进度位与失败出口

- 日期：2026-12-13｜分支 `YueDJ/p1b-figure-onscreen`｜base `997ea413`（origin/main 未前进）｜设计依据：`…/2026-12-13-bid-writing-artifact-pipeline.md` v3.1 §5/§6/§8/§9-⑦
- 原始数据：`docs/superpowers/reports/2026-12-13-p1b-figure-onscreen.data.md`；真机截图：`docs/superpowers/reports/p1b-shots/`（17 张）
- 本 PR **只做 P1b 渲染层消费侧**（+ 三个出口所需的最小主进程入口）；`{{fig:}}`/`{{tab:}}`、导出闸门属 P2，PNG 写者收紧属 P3。

## 交付

- **按 `(path, version)` 读图（修 D2）**：`wysiwyg.tsx` 不再依赖 `[src, sessionId]`；版本来自 `pipeline` 快照的 `pngVersion` 或 `useArtifactVersions` 的版本表，版本变即重读；`use-figure-bytes.ts` 是显式 `idle/loading/failed/ready` 状态机（`data-figure-bytes` 可断言），失败不再与“尚未加载”同形。
- **blob 按版本缓存（N5）**：key = `sessionId + path + version`，同 path 同 version 只读一次字节（并发挂载共享 in-flight）；版本变化立即 revoke 旧 URL（`test/figure-onscreen.test.tsx` 断言 `revokeObjectURL(firstSrc)`）。
- **`usePipelineState(sessionId)`**：订阅既有 `sparkii:event:artifact`，用 `isPipelineEventPayload` 分流；**先按 seq 去重再合并 tasks**；不调任何 status 快照 API（测试用 `pipelineStatus/artifactsStatus/figureStatus` 三个 spy 断未调用）。Wysiwyg 与工作台共用同一通道，不新增 IPC 通道。
- **7×2 状态上屏**：每个图节点（含 `bw-fig-ph`、`pending:` 占位）都带 `data-figure-state` + `data-figure-ref`；`rendering` 是定高槽位「正在补齐图表 k/n」且不显示假图；`failed` 红卡带人话原因 + 重试/编辑图源/删除引用；`stale` 只写「源已更新，重绘中」；`manual` 带「人工图」角标，`specDrift` 时二选一（保留 / 用新源重绘）；`unmanaged` 提示「无结构化源，无法自动重绘」；`placeholder` 保持既有虚线块。
- **失败清单（渠道 4）**：顶栏「图表异常 N」与正文固定栏一行摘要都能打开 `PayloadDialog`（JSON 明细 + 复制），明细来自事件流，不轮询。
- **三个出口的主进程入口**：`figureRetry`（清零有界尝试后重新入队）、`figureKeepManual`（只清 `specDrift`，PNG 不动）、`figureRedraw`（必须带 `userConfirmed` 令牌；先备份原字节再写回，审计 `workspace-file.pipeline-user-confirmed`）。
- **同步 fork**：`standard-chat-bid.tsx` 与 `radar-chat-surface.tsx` 本轮未改，订阅/去抖口径仍逐字一致；`test/chat-fork-allowlist.test.ts` 绿，无需新增差异条目。

## 证据（红/绿）

| 完成门 | 结果 | 落点 |
|---|---|---|
| 同路径新版本 ⇒ blob 与 `data-figure-version` 都变 | 绿（事件换 v1→v2，两次读字节，旧 URL 被 revoke） | `figure-onscreen.test.tsx` |
| 每个图节点双属性、`bw-fig-ph` 无状态即红 | 绿（含占位与读图失败分支） | 同上 |
| 章内成品图节点数 == pipeline 快照 figures 数 | 绿（7 图 + 1 占位，占位单独计） | 同上 |
| 7×2 每格 DOM 属性 + 文案；`manual ∧ specDrift` 优先级 | 绿（14 格 + 漂移格 + 出口接线） | 同上 |
| UI 只订阅事件 | 绿（3 个 status spy 均未调用；通道集合只有 `artifact`） | 同上 |
| blob 复用/回收 | 绿（两图位一次读；版本变化 revoke 旧 URL） | 同上 |
| 真机：不点按钮 7 图自出（≤60s） | **绿：5698ms**，首个进度位「正在补齐图表 6/7」@1449ms | `.data.md` §1 |
| 真机：改一张 spec，不切章 ≤1.5s 换图 | **绿：1171ms**（版本 `2f2b6315…`→`5d15a140…`，blob src 同步变） | 同上 |
| 真机：进度位 | 绿（截图 `01-progress-slot.png`） | 同上 |
| 真机：失败红卡 + 原因 + 重试恢复 | 绿（坏 spec ⇒ `failed`「图源不是合法 JSON」，三出口；点重试后回到 `current`） | 同上 |
| 真机：删一张 PNG | **自动收敛**：`current → rendering → current` 823ms；**不出现红卡**（设计 §6：有 spec 缺位图 = `stale`，自动重编并提升）。红卡由“渲染失败”触发 | 同上 |
| `pnpm -r typecheck` | **0 错误** | `.data.md` §2 |
| 本机全量 `vitest run` | `404 passed / 2 failed / 3 skipped`；2 条为环境项（本机 Pi 装了 orca skills + web_fetch/web_search），与 P1a 记录同因，不在改动集 | `.data.md` §2 |
| CI（PR #137，run 49125069194，head `199a851c`） | **绿：`Test Files 405 passed / 4 skipped (409)`、`Tests 4651 passed / 47 skipped (4698)`、0 失败，168.09s**；run 日志失败文件集为空 | 见 PR #137 |

## 本期**没有**解决什么（别误读）

- **`{{fig:}}`/`{{tab:}}` 仍是字面量**：`resolveStructure`/`numberCaptions` 属 P2；屏幕与导出仍各解析各的。
- **导出仍缺图不失败**：docx 仍“缺图跳过、导出不失败”；`expectedVersion`/`VERSION_CHANGED` 属 P2。
- **`figure-batch.ts` 的 `NO_PNG` 分支仍在**：删除与 PNG 写者收紧属 P3（`index.tsx` 的生成/重绘仍直接 `renderDiagram`，在 allowlist 内）。
  → **P3 已收口（2026-12-13）**：`figure-batch.ts` 已删、allowlist 清零、面板只写 `.json`/`.drawio` +
  「重新检查并补齐」投递 reconcile；见 `DESIGN.md`『产物管线』与 `test/artifact-single-writer.test.ts`。
- **删 PNG 不产生红卡**：与完成门文字不一致，但遵循设计表（`stale` 自动重编，不是 `failed`）；若要“删图必须红卡”，需要先改设计语义（P2 导出闸门再收）。
- `usePipelineState` 与 `useArtifactVersions` 各自持有 seq 游标（同通道、两路分流）；如后续再加消费方，建议收口成一个共享 feed。
