# 2026-12-02 启动/空闲 IPC 性能修复（F1 / F6 / F7）

日期：2026-12-02
来源：`docs/superpowers/reports/2026-12-02-audit-recheck.md` 的 F1（P1-1）、F6（P2-5）、F7（P2-6）
基线：`main` HEAD `4de2b24`；`git fetch` 后 `origin/main` = `4de2b24`，`git merge-base --is-ancestor 4de2b24 HEAD` 通过
提交：`99e07fa` perf(sessions) F1、`6eb89e4` perf(contract) F6、`1097809` perf(shell) F7（分支 `YueDJ/startup-polling-perf`，未 push、未合并 main、未开 PR）
范围：只改 `apps/desktop/src/App.tsx`、`apps/desktop/agents/contract-review/surface/index.tsx`、`packages/ui/src/patterns/Shell.tsx` 与各自测试；未动标准聊天渲染、标书 surface、采购解析、首页与账号抽屉。
未启动 Electron / dev server；未 push / 未合并 / 未开 PR。

## 1. 调用次数对照（实测）

用一个临时用例（已删除）在 6 个智能体、2 个 projectScoped 工作区的同一份 mock 上统计启动阶段调用，
分别对修复前（`git stash` 掉 `App.tsx`）与修复后运行：

| 启动阶段调用 | 修复前 | 修复后 |
|---|---|---|
| `listChatSessions`（全量） | 6（每个智能体一轮） | 1 |
| `workspaceRead({path:'project.json'})` | 12（6 轮 × 2 工作区） | 2（每工作区 1 次） |

单智能体操作（打开历史会话 / 重命名 / 删除 / 归档）现在只发
`listChatSessions(agentId, { includeEmpty: true })`，主进程按 `profileId` 过滤（`ipc.ts` 里已有该参数，本次只让它生效，未改 IPC 形状、未新增 IPC）。

会话内容事件的 300ms 防抖刷新仍是全量（它本来就是"任何会话都可能变了"），但同一工作区的 `project.json` 不再重读。

## 2. F1（P1-1）启动不再按智能体数量重复拉全量

`apps/desktop/src/App.tsx`

- `refreshSessions(agentId?)` 现在把 `agentId` 传给 `api.listChatSessions`；不传 = 全量（启动、内容事件防抖）。
- 启动 effect（原 `agents.map(a => refreshSessions(a.id))`）改为**一次**全量，`catalogRefreshedRef` 保证只跑一次；
  与 `sessionsLoaded` 口径一致（第一次目录响应或失败后首页离开骨架态）。智能体目录失败后重试成功仍会补上这一次全量。
- 按 `profileId` 刷新时 `setSessions` 只替换**该智能体的那一桶**：响应里没有别的智能体的行，不能因为"不在响应里"就把它们删掉。
- `project.json` 名称改用 `projectNameCacheRef`：键是 `workspacePath`，失效键是该工作区在本次目录里的最新 `updatedAt`
  （会话 jsonl mtime 的代理；磁盘内容变了会话也会动），另加 `PROJECT_NAME_CACHE_TTL_MS = 60s` 兜住"只改了项目名、会话没动"的情况。
  同一次刷新内仍按工作区去重。

测试（`apps/desktop/test/app-general.test.tsx`，新 `describe('App session catalog requests (F1)')`）：

- `lists the whole catalog once at startup and only refreshes the asked agent afterwards`
  —— 3 个智能体启动只 1 次 `listChatSessions(undefined, {includeEmpty:true})`；打开历史会话发 `listChatSessions('general', …)`；切到别的智能体不再出现全量调用。
- `reads project.json once per workspace across repeated catalog refreshes`
  —— 启动 + 两次内容事件刷新（共 3 次目录调用）后 `project.json` 仍只读 1 次。
- 修复前红：分别报 `expected 1 times, but got 3` 与 `expected 3 to be 1`。

## 3. F6（P2-5）合同页空闲不再每 3 秒两个 IPC

`apps/desktop/agents/contract-review/surface/index.tsx`（`ModelEffortBar`）

- 去掉无条件的 `setInterval(refresh, 3000)`。事件仍是主路径（`agent_end` / `agent_settled` / `compaction_end` / `message_end`）。
- 兜底轮询只在一个独立 effect 里、且 `running` 为真时存在：`session.streaming` / `session.status === 'running'`，
  或 `getChatState` 返回的 `streaming`。空闲即停表。
- 页面隐藏时不发：`document.visibilityState === 'hidden'` 直接跳过 tick；重新可见时补一次。
- `message_end` 与兜底 tick 的重复刷新用 `CONTEXT_REFRESH_MIN_GAP_MS = 500` 合并：两次同一对 RPC 至少间隔 500ms。
- 本 surface 自有的 `SparkiiWindowApi.getChatState` 局部类型补上已有的 `streaming?: boolean`（真实 IPC 早就返回它，不改形状）。

测试（`apps/desktop/test/contract-surface.test.tsx`，新 `describe('ContractAgentSurface — context state polling (F6)')`，fake timers）：

- 空闲会话推进 10s：`getChatState` 仍是 1 次（修复前 4 次）。
- 运行中会话推进 3.1s：兜底刷新仍在（≥2 次）。
- `message_end` 在兜底 tick 前 100ms 到达：只多 1 次；紧接着的 tick 不再重复（修复前多 1 次）。

## 4. F7（P2-6）Shell 的 `windowApi` 身份稳定

`packages/ui/src/patterns/Shell.tsx`

- `windowApi` 改为 `useMemo(() => (globalThis as any).window?.sparkii, [])`：只在首次 render 取一次桥对象。
  这正是问题来源——preload 每次访问 `window.sparkii` 都返回新的代理对象，render 时读就会每渲染换身份，
  使 `useEffect(..., [windowApi])` 每渲染退订/重订 `window-maximized` 并重发 `windowIsMaximized`。
- 行为不变，只改引用稳定性。

测试（`apps/desktop/test/shell.test.tsx`）：用 getter 模拟"每次访问都换对象"的桥，连续重渲染两次后
`on('window-maximized')` 仍只订阅 1 次、`windowIsMaximized` 仍只调 1 次、没有提前退订（修复前 `on` 被调 4 次）。

## 5. 验证

- `pnpm -r --if-present run typecheck`：`packages/ui`、`apps/desktop`（含 electron tsconfig）全绿。
- `npx eslint <改动的 6 个文件>`：0 error（1 个既有的 `reportBlocks` unused 警告，不在本次改动行）。
- 指定套件（每次 ≤2 个）：
  - `app-general.test.tsx` 37 passed
  - `app-workflow.test.tsx` + `approval-shell.test.tsx` 19 passed
  - `shell.test.tsx` + `contract-surface.test.tsx` 64 passed
  - `app-bid-new-conversation.test.tsx` + `bid-writing-project-list.test.ts(.tsx)` 49 passed
- 全量 `npx vitest run apps/desktop/test`：2981 passed / 17 skipped；唯一失败 `windows-sandbox-spike.test.ts`（原生 exe、超时抖动）重跑即过，与本次改动无关。
- `npx vitest run packages`：539 passed；2 个失败在 `packages/agent-host`（Pi 进程/技能隔离），已在未改动的基线上复现，属既有失败。

## 6. 已知边界

- `project.json` 名称缓存以 `workspacePath + 该工作区最新会话 updatedAt`(+60s TTL) 失效；如果某次只改 `project.json` 且既没动会话、又在 60s 内，侧栏项目名会短暂停留旧值。
- 单智能体刷新依赖主进程的 `profileId` 过滤（含"未认领孤儿行"）。渲染层在按智能体刷新时只取该 `profileId` 的桶，孤儿行仍只在全量刷新里落桶，与修复前一致。
- 合同页兜底轮询 3s 只在运行中出现，`message_end` 与 tick 500ms 内合并：极端情况下一次兜底 tick 会被跳过，下一次（3s 后）仍在。
