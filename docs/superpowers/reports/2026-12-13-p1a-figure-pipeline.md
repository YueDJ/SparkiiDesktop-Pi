# P1a 图管线（主进程）：spec 落盘即编译、队列强制 deadline、派生键、历史项目自动收敛、内部身份

- 日期：2026-12-13｜分支 `YueDJ/p1a-figure-pipeline`｜PR #136｜base `95cbfeea`（origin/main 未前进）｜设计依据：`docs/superpowers/plans/2026-12-13-bid-writing-artifact-pipeline.md` v3.1 §8 的 **P1 主进程半边**
- 原始数据与探针脚本：`docs/superpowers/reports/2026-12-13-p1a-figure-pipeline.data.md`
- 本 PR **只做 P1a**；渲染层按版本读图 / 进度与红卡 UI（P1b）、`{{fig:}}`/`{{tab:}}` 解析与导出闸门（P2）不在本期。

## 交付

- **编译队列**（`electron/main/artifacts/figure-queue.ts`）：key `(workspaceId,name)`、身份 `(specVersion,printProfile)`、并发恒 1、同身份只编一次、后写覆盖先写；deadline 是**队列强制执行**（每次位置变化/开始执行重算，到点 `failed(TIMEOUT)` 并让位）；常量唯一来源 `shared/artifacts/pipeline-constants.ts`：`perRenderBudget=20s`、`maxAttempts=3`（总渲染 3 次）、`BACKOFF=[500,2000]`（**不存在第 3 次退避**，常量注释写明）。
- **派生键与出处**（`shared/artifacts/figure-provenance.ts` + `render-diagram-service.ts`）：PNG 追加 tEXt `sparkii`=`{specHash,printProfile,renderer}`，与 `mxfile` 并存；`manual`（无 sparkii，也不是老管线 mxfile）永不覆盖；`stale` 自动重编并**原子提升**（`writeBytes` 内部 temp+rename）；`.drawio` 也判出处。
- **历史项目收敛**（`pipeline.ts`）：打开项目即注册 → reconcile 枚举 `output/figures/*` → 有 spec 无位图 / 出处过期逐张投递；reconcile 与 watcher 忽略点文件、`*.tmp`、`output/versions/**`、`output/.pipeline/**`。
- **pipeline 事件**（`shared/artifacts/pipeline-events.ts`）：沿用 `sparkii:event:artifact` 通道，`kind:'pipeline'`，载荷为**状态快照 diff**（`asset` 7 值 × `reference` 2 值 + `queuePosition/attempt/deadlineAt/code/reason/specVersion/pngVersion/warnings`）；每次 artifact 变化与每轮 reconcile 后重算受影响 figure，与上次发布值不同即发，因此 `manual`/`unmanaged`/`placeholder` 也能到屏幕。
- **内部身份**（`pipeline-principal.ts` + `workspace-file-service.ts` 的 `createWorkspaceFileFence`）：`actor:'artifact-pipeline'`；op 仅 `write/writeBytes`；路径仅 `output/figures/*.(png|drawio)` 与 `output/.pipeline/(manual-backup|staging)/*`；**同一个 `verifyTarget`**；禁 0 字节、禁覆盖无出处图、禁 rename/delete/move；人工写回 `userConfirmed` + 专用 `ruleId`，顺序 `admission → backup → write → audit`；租约只用于归属，无会话时用 workspace 级身份继续对账。
- **收编导出期第二个 PNG 写者**：`ipc.ts` 的 `pending:` 出图改走 `pipeline.renderPlaceholder()`（PNG + staging 指纹都经 principal），不再有第二条 PNG 写路径。
- **共享层搬迁**：`shared/figures/` 承接 converter/html/bands/band-html/chart-html 的运行时依赖；`agents/**` 保留 re-export 桩；新增「shared/figures 对 agents 的 **runtime** import 为 0」守卫（附录 A 口径）。
- **单写者守卫**（`test/artifact-single-writer.test.ts`）：P1 只要求**新代码不得新增 PNG 写者**；现存写者逐条 allowlist + 到期期次（`ipc.ts` handler→P3、`figure-batch.ts`→P3、`index.tsx`→P3）。自检用例保证「新写一个 PNG 写者」会红。

## 证据（红/绿）

| 完成门 | 结果 | 落点 |
|---|---|---|
| 同 spec 版本只编一次 | 绿 | `figure-queue.test.ts`、`figure-pipeline.test.ts` |
| 20 次 spec 变更 20 次入队、最终 current | 绿（`enqueuedCount==20`；端到端最终 current、重编 ≤21） | 同上 |
| manual 不被覆盖 | 绿（字节逐字未动，仅 `specDrift`） | `figure-pipeline.test.ts` |
| 渲染失败 3 次即停且**确有重试** | 绿（1→2→3 次，500/2000 退避，无第 4 次） | `figure-queue.test.ts` |
| TIMEOUT 到点释放队列位并前进 | 绿（未到期不误杀；到期 `failed(TIMEOUT)`，下一个 `queuePosition=1` 开跑） | `figure-queue.test.ts` |
| principal 三条负例 + denied + 顺序 | 绿（穿越 / 0 字节 / 覆盖 manual；admission 拒 → 无落盘 → 审计 denied） | `pipeline-principal.test.ts` |
| 删 `state.json` 重开 ⇒ 渲染 ≤3 且回 failed | 绿 | `figure-pipeline.test.ts` |
| tEXt 正反例（`sparkii` / `mxfile` / 坏 JSON / 近似 keyword） | 绿 | `figure-provenance.test.ts` |
| 7×2 状态判定 + 快照 diff | 绿 | `figure-state.test.ts`、`pipeline-events.test.ts` |
| 真机：7/7 current ≤60s、不点按钮 | **绿：3156ms** | `.data.md` §1 |
| 真机：改一张 spec → PNG 版本变化 | **绿：427ms**（版本 `645871ec…`→`0df05dbb…`） | `.data.md` §1 |
| `pnpm -r typecheck` | **0 错误** | `.data.md` §2 |
| CI | **绿：run 49119651764（head 780e9b10），`Test Files 402 passed / 4 skipped (406)`、`Tests 4618 passed / 47 skipped (4665)`、0 失败，190.74s（首次 run 有 1 条 tender-radar UI 用例 10s 超时，原样重跑通过；该文件不在本 PR 改动集内）** | 见 PR #136 |

## 本期**没有**解决什么（别误读）

- **正文仍显示虚线框**：阅读态图节点没有 `data-figure-state` / `data-figure-ref`，`rendering`/`failed`/`stale` 的 UI 表现是 P1b；本期只保证事件里有状态。
- **`{{fig:}}`/`{{tab:}}` 仍漏字面量**：`resolveStructure`/`numberCaptions` 属 P2，阅读态与导出仍各解析各的。
- **导出仍缺图闸门**：docx 仍「缺图跳过、导出不失败」；`expectedVersion`/`VERSION_CHANGED` 是 P2。
- **`figure-source-warnings` 仍是渲染层单独读**：管线快照已带 `warnings[]`，但 UI 切到管线真源要等 P1b；本期不删旧读法（避免半套 UI）。
- **现存 PNG 写者未清零**：`ipc.ts` 通用 handler、`figure-batch.ts`、`index.tsx` 两处仍在 allowlist，P3 收紧到「全仓只有 `artifacts/**`」。
- `wysiwyg.tsx` 字节读法、`figure-batch.ts` 删除、列表页 `artifactSnapshot`：未动（P1b/P2/P3）。

## 给 P1b 的接口

- **通道/载荷**：`sparkii:event:artifact`；`{ workspaceId, seq, kind:'pipeline', changes: [], tasks: PipelineFigureSnapshot[], reconcile?: { lastTickAt, error? }, lease?: { sessionId: string|null } }`。`seq` 与 P0 artifact 事件**共用**全局单调序列；`changes` 恒空（P0 消费方自然忽略）。
- **单个 task**：`{ name, asset, reference, specDrift?, queuePosition?, attempt?, deadlineAt?, code?, reason?, attempts?, specVersion?, pngVersion?, warnings? }`；`asset ∈ {unmanaged,placeholder,manual,current,stale,rendering,failed}`，`reference ∈ {resolved,unresolved}`。判据与显示优先级见 `shared/artifacts/figure-state.ts`。
- **订阅方式**：继续用 `useArtifactVersions` 的同一个 `api.on('artifact')`；用 `isPipelineEventPayload(payload)` 分流（`preload/api-types.ts` 已导出）。注意 P0 hook 目前对 `changes.length===0` 的载荷会提前 return（不推进 `seq`），P1b 需要在分流 pipeline 时**先按 seq 去重再更新快照**，不要把 pipeline 载荷塞进 `versions`/`batch`。
- **拉取**：`artifactsVersions({sessionId, paths})` 仍返回 `{path: version}`；PNG 读到新版本即重取字节（P1b 的 blob 按版本缓存）。
