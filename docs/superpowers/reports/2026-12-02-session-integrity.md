# 会话数据面与壳层正确性修复（第一批 S2 / S6 / S7 / S9）

基线：`main` @ `3790063`（本地 `origin/main` 与 HEAD 均指向该提交；本次 `git fetch` 因网络不可达失败，故以本地同名提交为基线，`git merge-base --is-ancestor 3790063 HEAD` 通过）。

## S2 · 会话快照失败被伪装成空会话

改法（`apps/desktop/src/surface/use-agent-session.ts`、`contract.ts`）：

- 数据面新增 `loading: boolean`、`error: string | null`、`retry(): void` 三个字段（`AgentSession` 上均为可选，旧 surface 不需要改）。
- 快照 reject 时不再清空已画内容、也不再放开事件闸门：保留上一次成功快照，记录错误原因，`retry()` 重新走同一 `open()`。
- 失败期间到达的 `chat-event` 继续留在缓冲里；重试成功后 `applySnapshotThenBuffer` 按原顺序回放。每次 `open()` 递增既有 generation，过期响应仍被丢弃。
- 切换会话时不再先 `setSession(EMPTY)`：新快照成功时以 `EMPTY` 为底重建（与旧行为一致），失败时屏上留的是上一条成功快照而不是空白。同会话重开（压缩）沿用旧 meta。
- `App.tsx` 的 `AgentFrame` 在活动 surface 上方渲染错误条（原因 + 重试），六个 surface 共用同一入口。

兼容性：只新增字段/返回值；`entries/streaming/status/result/meta` 语义不变，所有 surface 与 `AgentFrame` 的既有调用无需改签名。

## S6 · 会话删除无确认、无失败反馈

改法：

- `packages/ui/src/patterns/SessionList.tsx`：右键「删除」改为先弹确认框（复用 `Modal`），正文显示智能体名 + 会话名，取消不发 IPC，确认后才调用 `onDelete`。
- `apps/desktop/src/App.tsx` 的 `onDeleteSession`：只有 `deleteChatSession` 成功后才清本地覆盖名、清当前会话、刷新目录；reject 时原状态不动，并通过既有 `useErrors().reportError` 把「删除会话失败：…」送进报错中心（toast + 未读）。
- 归档 / 置顶 / 改名未动。

## S7 · falsy 工具结果永久「运行中」

改法（`packages/ui/src/patterns/ToolCard.tsx`）：

- 完成判定从真值判断改为 `result !== undefined`，与 `standard-chat` 一致；`false` / `0` / `''` / `null` 都渲染「完成」。
- 新增可选 `isError`：状态优先级为 `awaitingApproval` → `isError` → `result !== undefined` → 运行中；错误态不会被「完成」覆盖，等待审批优先于一切。
- 九个调用点全部接线 `isError={entry.isError === true}`：`surface/standard-chat.tsx`（折叠摘要 + 文档读取 + 普通工具）、`agents/bid-writing/surface/standard-chat-bid.tsx`、`agents/tender-radar/surface/components/radar-chat-surface.tsx` 各 3 处。

## S9 · 身份失败连带阻断智能体目录

改法（`apps/desktop/src/App.tsx`）：

- 启动 effect 里 `getLocalSubject` / `getSettings` / `listAgents` 三路并行、各自独立 `catch`；身份失败只影响姓名/角色，不再阻断目录。
- 目录抽成 `loadAgents()`，失败记录 `agentsError`；Shell 内容区顶部显示「智能体目录读取失败：原因」+「重试」，重试成功后清错并恢复目录，不再静默落到「还没有安装智能体」。
- 该 effect 后面的会话目录刷新未改（仍归性能批）。

## 测试

- `apps/desktop/test/use-agent-session.test.ts`：`keeps the last successful snapshot when a later reopen fails and retries it`、`reports a first-load failure and replays buffered events after retry`、`keeps the previous session on screen when switching to a session that fails to open`。
- `apps/desktop/test/app-general.test.tsx`：`shows the snapshot error in the active surface and retries in place`、`does not call IPC when the confirmation is cancelled`、`keeps the row and reports an error when the delete IPC fails`、`deletes the active session and returns to empty state`（改为走确认）、`still lists agents when the local subject lookup fails`、`shows a retryable catalog error instead of silently rendering an empty catalog`。
- `apps/desktop/test/session-list.test.tsx`：`shows the agent and session names and only deletes after confirmation`。
- `apps/desktop/test/tool-card.test.tsx`：`treats a falsy result (false|0|''|null) as completed`、`shows awaiting approval even when a result is already present`、`does not let completion override the error state`。
- `apps/desktop/test/standard-chat.test.tsx`：`renders an errored tool with a result as failed instead of completed`（同时断言等待审批优先）。
- 既有流程测试同步确认步骤：`apps/desktop/test/shell.test.tsx`、`apps/desktop/test/app-workflow.test.tsx`。

## 验证

- `pnpm -r --if-present run typecheck`：全绿（packages/ui、apps/desktop）。
- 定向套件（每次 ≤2 个）全绿：shell / approval-shell（20）、app-general（35）、ui-shell-patterns + standard-chat（58）、use-agent-session + tool-card（34）、session-list（3）、app-workflow + chat-surface-parity（17）、bid-writing-surface + app-bid-new-conversation（51）。
- 全量 `pnpm vitest run`：3487 通过。剩余失败均与本次改动无关且已在基线 `3790063` 复现或为负载型超时：`pi-sdk-host-tools`（web_fetch/web_search 默认暴露）、`pi-runtime-pool-skill-isolation`（本机 skills 串入）、`bid-writing-material-import` / `windows-sandbox-spike`（单独跑通过）。

## 未做项（受本批边界约束）

- 六个 surface 未各自画 loading 骨架；`loading` 已在共用数据面暴露，UI 由各 surface 后续按需消费。
- 未做任何 memo / 窗口化等性能优化。
