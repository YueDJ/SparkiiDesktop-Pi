# Desktop 首页：从「智能体目录」到「开工工作台」

- 日期：2026-12-01
- 基线：`main` `703ec49`（`git merge-base --is-ancestor 703ec49 HEAD` 通过；`git fetch` 因网络被拒，本地 `origin/main` 已是 703ec49）
- 设计依据：`docs/superpowers/design/2026-12-01-design-notes.md` §2 / §3.7 / §6.3–6.4 / §7 P0 / §8；布局 `2026-12-01-home-redesign.html`；颜色真源 `2026-12-01-theme-v2.html`
- 范围：P0，只用平台已有数据（sessions / runtimePool / approvals / 智能体清单），不接领域摘要

## 1. 做了哪些块

| 区块 | 行为 |
| --- | --- |
| 页头 | 时段问候 + 本机用户名；第二行是日期与真实待办数（审批数 + 运行池排队数，为 0 不写「0 项」）；`Ctrl K` 命令入口；「＋ 新建工作」按智能体建工作 |
| 继续上次工作 | 第一视觉层级。取全部未归档会话里 `updatedAt` 最新且可恢复的一项；项目型智能体按 `workspacePath` 归并，打开该项目最新会话；显示归属智能体、标题、上次位置（`session.state` 有才显示）、更新时间、主按钮「继续」。没有可恢复工作时整卡降级为「开始第一项工作」，按已安装智能体给 3 个快捷入口 |
| 待你处理 | 审批复用 `present()`：只有高风险才出 `RiskBadge` + `Countdown`；排队项来自 `runtimePool.queue`（真实队列位次），不可点（不假装能「打开」）；空态「没有待你处理的事项」，不用成功绿 |
| 智能体 | 按 `surfaceType` 分「平台工作面」（`workflow`/`custom`/`dashboard`/未声明）与「对话工作面」（`chat`），没有按 agentId 写分支。卡片显示运行/排队（来自运行池的真实任务数与排队位次）+ 一条真实摘要（该智能体最近一条可恢复工作标题，项目型取项目名），没有就整行不渲染；带「＋」 |
| 最近会话 | 跨智能体恢复索引：置顶在前、其余按 `updatedAt` 倒序，首屏 5 条，每行都显示归属智能体与时间；置顶有标记。超过 5 条才出现「查看全部 →」，它把焦点交给左栏会话搜索（`railSearchSignal`），不新造会话管理页 |
| 命令面板 | 只搜三类：固定命令（审批中心/审计/设置）、已安装智能体、已加载会话标题；面板底部明确写「只搜索命令、智能体与已加载的会话标题」，不暗示全文检索。`↑↓` 选择、`Enter` 执行、`Esc` / `Ctrl K` 关闭 |
| 1024 | `.home-platform-grid` 变单列紧凑行、`.home-tile-desc` 隐藏，名称 / 状态 / 最近会话都保留；`继续` 卡动作从右侧换到下方，避免绝对定位溢出 |

## 2. 纯函数与测试

`apps/desktop/src/platform/home-model.ts`（不读 IPC、不认识任何业务域）：

- `collectWorkItems(sessions, agents)`：可恢复会话集合（去归档、去空会话、去无标题），项目型按 `workspacePath` 归并。
- `selectContinueWork(sessions, agents)` / `pickContinueWork(items)`：最近可恢复项，**不看置顶**。
- `buildRecentWorkItems(sessions, agents, { limit })` / `sortRecentWork(items, { limit })`：置顶在前、其余按更新时间，缺时间排末尾。
- `groupAgentsBySurface(agents)`：`surfaceType === 'chat'` → 对话侧，其余 → 平台侧。
- `summarizeAgentRuntime(agent, runtimePool)`：真实运行数 / 排队数与位次，运行池缺席退回 `agent.status`。
- `summarizeAgentWork(items, agentId)`：卡片摘要；`formatWorkTime` / `greetingForHour` / `formatDateLabel`：相对时间与问候。

`apps/desktop/test/home-selectors.test.ts`（13 条）覆盖：归档会话排除、空会话排除、全是归档/空会话时返回 `null`（卡降级）、项目工作区去重（3 条会话 → 2 个项目、打开工作区最新会话、标题取 `workspaceName`）、置顶排在前但 `updatedAt` 保持原值且不影响「继续」选择、`limit` 与摘要、清单里没有的智能体（会话仍算真实工作）、surface 分组与未声明 `surfaceType` 的归属、运行/排队计数与退化、相对时间（刚刚/分钟前/今天/昨天/具体日期/无时间戳）。

`apps/desktop/test/home-view.test.tsx`（10 条，jsdom 结构与交互）：问候与真实待办数、`Ctrl K` 打开面板、继续卡的主按钮带正确 `agentId + sessionId`、没有上次位置时不写「上次停在」、无工作时降级为「开始第一项工作」并给智能体入口、高风险才出风险与倒计时且排队项单列、按 surfaceType 分组且无会话时不留假摘要、最近会话 5 条且每行有归属智能体、「查看全部」交给左栏搜索、命令面板只命中命令/智能体/会话标题。

## 3. 降级规则

- 没有可恢复工作 → 继续卡整张换成「开始第一项工作」；没有智能体 → 文案改为「还没有安装智能体」。
- 会话没有 `state` → 不显示「上次停在」，不编造章节/进度；没有 `updatedAt` → 不出时间。
- 卡片摘要取不到 → 不渲染摘要行（不留空白占位、不写「暂无」）。
- 审批只有高风险才加风险徽标与倒计时；运行池缺失 → 状态退回 `agent.status`，界面只写「运行中 / 排队 / 空闲」，不写数量以外的推断。
- 空会话（`listChatSessions` 的 `empty` 标记）与归档会话不进「继续」和「最近会话」，但仍在左栏可见。

## 4. 改动清单

- 新增 `apps/desktop/src/platform/home-model.ts`、`apps/desktop/src/platform/home.css`、`apps/desktop/test/home-selectors.test.ts`
- 重写 `apps/desktop/src/platform/HomeView.tsx`（只组合区块；索引、排序、分组、时间格式化全在 `home-model.ts`）
- `apps/desktop/src/App.tsx`（最小接线）：把 `sessions` / `runtimePool` / `pendingList` 与 `onOpenSession`、`onFocusSessionSearch` 传给 HomeView；会话目录把 `empty` 标记带进 `ShellSession`；`railSearchSignal` 交给 Shell
- `packages/ui/src/patterns/Shell.tsx`：`ShellSession.empty?: boolean` 类型字段；`ShellProps.railSearchSignal?: number` + 一条 effect 打开左栏会话搜索（**未改顶栏、未改账号抽屉、未改设置页**）
- `apps/desktop/src/styles.css`：删掉旧的 `.home*` 规则（首页样式只留在 `home.css`，不留第二套真源）
- 测试：`apps/desktop/test/home-view.test.tsx` 重写；`app-general.test.tsx`、`app-workflow.test.tsx`、`app-knowledge.test.tsx`、`approval-shell.test.tsx` 把「首页已渲染」的哨兵从旧问候文案 `/工作台 · 上午好/` 换成 `home-greeting` 测试点（问候随时段变化，文案断言会随运行时刻飘）；首页与左栏同时出现同一标题的几处断言改为按 `session-<id>` 行或作用域内查询

## 5. 验证

- `pnpm -r --if-present run typecheck` → `packages/ui` / `apps/desktop` 均 Done（含 electron tsconfig）。
- `pnpm vitest run apps/desktop/test/home-view.test.tsx apps/desktop/test/home-selectors.test.ts` → 23 passed。
- 既有 shell 套件（按「一次最多 2 个套件」分批，全部 0 失败）：`shell.test.tsx` + `legacy-shell-retirement.test.ts` → 20 passed；`ui-shell-patterns.test.tsx` + `legacy-shell-retirement.test.ts` → 14 passed；`approval-trust.test.tsx` + `app-bid-new-conversation.test.tsx` → 11 passed；`approval.test.tsx` + `approval-diff.test.tsx` → 5 passed；`tender-radar-surface.test.tsx` + `ui-business-patterns.test.tsx` → 46 passed。改动波及的渲染 `App` 的套件逐一复跑：`app-general` + `approval-shell` → 35 passed，`app-workflow` + `app-knowledge` → 15 passed。
- `pnpm exec eslint`（改动文件）→ 0 error；`pnpm build:renderer` 通过（CSS 解析、home.css import 有效）。
- 布局实测（真实 CSS + 真实组件 DOM，headless Chrome，非 Electron）：把 `.home-workspace` 放进主区宽度容器后量横向溢出。

| 窗口 | 主区宽度 | 首页宽度 | 继续/待办列 | 下区两列 | 平台网格 | 描述行 | 横向溢出 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1280 | 1072 | 1022 | 636 / 369 | 564 / 441 | 3 列 | 显示 | 无（`scrollWidth == clientWidth`） |
| 1024 | 840 | 790 | 470 / 303 | 402 / 372 | 单列紧凑行（336） | 隐藏 | 无 |

长中文标题（24 字项目名 + 12 字章节）在 1280 / 1024 均未让继续卡标题溢出（省略号 + `title` 提示）。

## 6. 未做（按任务范围）

- agent 领域摘要（标书进度、合同风险、雷达商机）、`AgentHomeSummary` provider、`HomeSnapshot` 聚合读模型：P1，本轮不接，也没有假数字。
- 新会话系统、公告栏、第二套会话管理页：不做；「查看全部」只聚焦左栏搜索。
- 壳层收敛（顶栏只留审批/通知/账号、账号抽屉、设置·外观）：另一条工作流，未触碰。
- 命令面板不做全文检索、不做跨工作区文件搜索、不做最近使用排序持久化。

## 7. 真机待验点

1. 实窗 1280 / 1024 下首页无横向溢出、两档都不挤掉主按钮（本报告只有静态 DOM 实测，未启动 Electron）。
2. `Ctrl K` 与输入框焦点在真实 Tauri/Electron 窗口下的表现（是否被顶栏或窗口快捷键抢、`Esc` 是否先关面板再退页面）。
3. 「查看全部」在左栏有会话分组时的聚焦效果（`railSearchSignal` 打开搜索框后 `autoFocus` 是否拿到焦点、光标是否在输入框内）。
4. 会话刚建档、`updatedAt` 为 0 或后端时间超前本机时的展示（应只有时刻或干脆不显示，不出现「-3 分钟前」）。
5. 项目型智能体多条会话指向同一 `workspacePath` 时，首页「继续」与左栏项目行打开的是同一条会话（本报告用纯函数与 mock 数据断言，未跑真实项目目录）。
6. 深色主题下的首页观感（token 已全部走 `var(--color-*)`，但未在真窗对照 `theme-v2.html` 深色画面）。

## 8. 修订（2026-12-01 真机反馈，1280×860 实数据）

真机跑第一版后 owner 指出两处，已改在同一分支：

### 8.1 平台工作面 1280 也只用两列

三列时每张卡只有约 160px（卡内给名字的宽度 74px），真实智能体名「合同审核智能体」「标书写作智能体」被截成「合同审核智…」。现在 `.home-platform-grid` 在宽窗就是 `repeat(2, minmax(0, 1fr))`，另外把 `.home-tile-name` 放宽到最多两行（`-webkit-line-clamp: 2`）作为二次保险；1024 的紧凑行仍强制单行省略，长度不变。

实测（真实 CSS + 真实 DOM，headless Chrome，主区 1072 = 1280 窗口减左栏）：

| 窗口 | 平台网格 | 卡片宽度 | 名字可用宽度 | 最长名字换行 | 横向溢出 |
| --- | --- | --- | --- | --- | --- |
| 1280 | 两列 257 / 257 | 257 | 171 | 1 行，未截断 | 无 |
| 1024 | 单列紧凑行 368 | 368 | 182 | 1 行，未截断 | 无 |

（三列时同一测法为卡 135 / 名字 74，与 owner 的观察一致。）对话工作面在 1024 仍为两列 180px，名字同样单行不截断。

### 8.2 会话目录未返回时给骨架，不画空态

`App` 新增 `sessionsLoaded`：第一次 `listChatSessions` 成功（或该 API 缺失 / 目录读取失败）后置 `true`，并随 `sessions` / `runtimePool` 一起传给 `HomeView`。`HomeView` 在 `sessionsLoaded === false` 时：

- 「继续上次工作」卡保留 eyebrow，内容换骨架条，不写「还没有可恢复的会话」，也不出现「开始第一项工作」按钮；
- 「最近会话」换 3 行骨架，不写「还没有会话」；

骨架为 `.home-skeleton*`（`--color-controlBg` + 1px 边），`role="status"` + `aria-label="正在加载会话"`，`prefers-reduced-motion: no-preference` 下才有 1.4s 呼吸动画。`sessionsLoaded` 缺省为 `true`，不影响其它调用方与已有测试。

测试：`home-view.test.tsx` 新增 2 条（加载中只有骨架、没有空态文案；加载完成后切回真实空态），两套 home 测试 25 passed；`pnpm -r --if-present run typecheck` 通过。

### 8.3 仍未在真窗验证

- 1280/1024 的实窗列宽与名字显示（本节数据来自 headless Chrome + 真实 DOM/CSS，owner 会用真机复量）；
- 骨架到真实数据的切换时机与是否有闪烁（真机首次目录 2–3 秒的实测量值未在本分支记录）。
