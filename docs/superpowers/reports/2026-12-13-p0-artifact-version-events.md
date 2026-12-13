# P0 观测底座：产物版本事件 + 正文重载改「前沿触发、按产物合并」

- 日期：2026-12-13｜分支 `YueDJ/p0-artifact-versions`｜代码 `b846e6fe`（base `dc8a544f`，`origin/main` 未前进）｜设计依据：`docs/superpowers/plans/2026-12-13-bid-writing-artifact-pipeline.md` v3 §4.1/§4.3/§8
- 范围：**只做 P0**（观测底座）。P1 的图管线、状态矩阵、`resolveStructure`、导出改造不在本 PR 内。
- 原始数据（20 轮逐轮样本、测量脚本、方法）：`docs/superpowers/reports/2026-12-13-p0-artifact-version-events.data.md`

## 症状①「写的时候看不到」的实测变化

| 口径 | 基线（本次事故） | P0 之后（真机 dev 构建，20 轮写盘→正文可见） |
|---|---|---|
| p50 | 7060ms | **281ms**（另一次复测 252ms） |
| p95 | 7060ms（单次样本） | **375ms**（另一次复测 300ms） |
| max | — | 483ms（复测 338ms） |

测量：`_electron.launch` 起 dev 构建 → 工作区显式指到本仓库内并断言前缀 → 宿主进程原子替换（temp+rename）正文 → 页面 MutationObserver 记「看到新文字」的时刻。逐轮样本与脚本见 data 文件。目标 p50 ≤300 / p95 ≤1000：**达标**。

## 改了什么

- **主进程**（`apps/desktop/electron/main/artifacts/`）：`version.ts`（版本 = 内容 sha256 前 16 位；不碰 mtime）、`paths.ts`（监听面 `output/**`/`project.json`/`input/**` + 忽略表 点文件、`*.tmp`、`output/versions/**`，与渲染层共用同一实现）、`watch.ts`（`fs.watch` 递归，只当提示）、`merge.ts`（**第一条立即发**，同批 80ms **按 path** 合并，后者覆盖先者）、`service.ts`（每个工作区一个 watcher；版本一律走 fenced `workspace-file-service` 的 `readBytes`——admission + 审计，**不按 workspacePath 裸读**；`workspaceId = sha256(canonicalRoot)` 前 16 位；`seq` 全局单调）。
- **IPC/preload**：`sparkii:artifactsVersions({sessionId, paths}) → {[path]: version}`、`sparkii:artifactsResolveWorkspace({sessionId}) → {workspaceId, seq}`；事件走 preload 既有 `api.on(channel)` → `sparkii:event:artifact`（没动 `ipc.ts` 的 chat-event send）。**P0 无任何新写盘路径。**
- **渲染层**：`useArtifactVersions(sessionId, paths)` 订阅事件、按 `workspaceId` 过滤、按 `seq` 去重（挂载时用 `resolveWorkspace` 返回的 seq 播种，跨刷新重放也挡）；`index.tsx:1780-1786` 的「依赖 `session.entries` + 1500ms 尾沿」整段删除，换成**产物版本事件前沿触发**；`session.entries` 只再驱动聊天列。`standard-chat-bid.tsx`/`radar-chat-surface.tsx` **未改**（聊天流式显示保持原样，`test/chat-fork-allowlist.test.ts` 仍绿，两份 fork 无漂移）。

## 8 条验收（红/绿证据）

| # | 断言 | 落点 | 证据 |
|---|---|---|---|
| ① | 一次写盘 ⇒ 恰好 1 次正文重读 | `test/bid-writing-body-refresh-causal.test.tsx`、`test/artifact-service.test.ts` | 绿（状态机回写 project.json 的 echo 只做轻量对账，不读正文） |
| ② | 连续 20 次写盘 ⇒ 20 次重读、不丢不重 | 同上 | 绿（正文读次数精确 == 20，停在「第 20 稿」） |
| ③ | 乱序 seq（先 5 后 3）丢弃、不回退 | 上述 + `test/artifact-versions-hook.test.tsx` | 绿（seq 3 不触发读、正文停 B；seq 6 照常生效） |
| ④ | 零 token tick：只发产物事件、不 rerender，正文必更新 | 上述 | 绿（首载静默 1.7s 后不再有任何尾沿定时器可"背锅"） |
| ⑤ | 逆否：只发 token（entries 变）⇒ 不重读；改回 entries 必红 | 上述 | 绿；**红演示**：把触发源临时改回 `session.entries` + 1500ms 尾随（旧实现），同一文件 5 红（零 token、读次数、20 次、乱序、逆否），恢复后 7 绿 |
| ⑥ | 忽略表：`.tmp`/点文件/`output/versions/**` 不产生重读 | `test/artifact-service.test.ts`（不读盘、不发事件）+ 渲染层兜底 | 绿 |
| ⑦ | 载荷无绝对路径 | `test/artifact-service.test.ts`、`test/artifact-versions-hook.test.tsx`、causal「明文路径」 | 绿（无盘符、无反斜杠、不含 workspace 根） |
| ⑧ | 既有套件不退化 + `pnpm -r typecheck` 0 错误 | 全量 `pnpm test` / `pnpm -r typecheck` | **CI（GitHub Actions，ubuntu）：`Test Files 395 passed | 4 skipped (399)`、`Tests 4562 passed | 47 skipped (4609)`、0 失败**（run 49112752902（head `8c91a9ad`），日志逐文件比对：五个新/改测试文件均 ✓）；`pnpm -r typecheck` 0 错误。本机全量另见 2 条 `packages/agent-host` 用例——**在 base 上 `git stash` 复跑同样失败**（本机环境），CI 绿；`project-source-lookup`/`windows-sandbox` 在全量并发下超时、单跑通过（负载相关）。 |

## P0 没有解决什么（别误读）

- **图管线（P1）**：PNG 的派生、队列、deadline 强制执行、自动提升、`pipeline` 事件的运行时状态（`queuePosition`/`failed(code)`）**都没有**。事件里的 `kind:'pipeline'` 只是先把字段定义好，P0 一条都不发。
- **`{{fig:}}`/`{{tab:}}` 字面量（P2）**：阅读态仍不解析，正文里照样能看到字面量；`resolveStructure`/`numberCaptions` 未落地。
- **导出缺图（P2）**：docx 仍会「缺图跳过、导出不失败」，交付闸门未建。
- **30s±10% 对账、无会话时的 workspace 级身份（设计 §4.2）**：本任务 P0 范围未包含 → 目前**漏一条 `fs.watch` 提示会一直等到下一次写盘**（时延问题，不影响已收到事件的正确性）。
- `wysiwyg.tsx` 的图字节读法（P1/P2）、`figure-batch`（P3）未动。

## 与 P1 的接口约定

- 事件：`sparkii:event:artifact`，载荷 `{ workspaceId, seq, changes: [{ path, version, kind, deleted? }] }`；`path` 永远是工作区相对 posix 路径，`version` = 内容 sha256 前 16 位，删除为 `version:'' + deleted:true`，`seq` 全局单调（渲染层丢弃 ≤ 已见值）。
- 拉取：`artifactsVersions({sessionId, paths})` 只返回命中监听面且未被忽略的路径；`artifactsResolveWorkspace({sessionId})` 额外返回当前 `seq` 供渲染层挡重放。
- `kind` 枚举已留 `'pipeline'`；P1 新增该 kind 时**不改**现有字段语义。
