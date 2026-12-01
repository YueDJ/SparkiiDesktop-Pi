# 审计页真机三修：横向溢出 / 智能体筛选不渲染 / 分页兜底

base `origin/main` @ `90a0486`（开工 `git fetch` 后 rebase，`HEAD` 直接就是 `origin/main`，无需重放）。
修复 commit：`b5d1ec9` — `fix(desktop): fit the audit page to the viewport and attribute its rows`（本报告为紧随其后的 docs 提交）。
真机现象来自 1280 窗口下打开审计页：`.ui-surface-body` scrollWidth 3778 / clientWidth 990；只有「全部事件类型」「全部结果」两个下拉；`window.sparkii.queryAudit({limit:100})` 一次返回 59166 长的数组、另一次 0 行。

## 1. 横向溢出（.ui-audit-item 里那串 JSON）

根因：时间线的详情行整段是 `actor · 时间 · payloadSummary`，`payloadSummary` 真机上是一串没有断点的 JSON；`.ui-audit-item` 与 `.ui-muted` 都没有 `overflow-wrap`，min-content 宽度就是整条字符串，于是把 grid 项、`.ui-settings-content`、`.ui-surface-body` 一路顶开。

改法（`packages/ui/src/styles.css` + `packages/ui/src/patterns/AuditTimeline.tsx`）：

- 详情从元信息行里拆出来，单独成 `.ui-audit-detail`：`overflow-wrap: anywhere` + `word-break: break-word` + `white-space: pre-wrap`，默认 `-webkit-line-clamp: 2` 折成两行，超过 180 字符给「展开详情 / 收起详情」按钮看全。
- `.ui-audit-item` / `.ui-audit-timeline` / `.ui-audit-action` / `.ui-audit-meta` 补 `min-width: 0` 与断行规则，块级 flex 列不再被内容撑开。
- 表格视图：`apps/desktop/src/styles.css` 给 `.audit-card-table th/td` 加 `overflow-wrap: anywhere`（动作名与会话 id 同样可能是无断点长串）。

**真实浏览器实测**（Orca 内置 Chromium，同一份 CSS + 同样的 3.7k 字符 JSON，`.ui-surface-body` 内容宽 990 / 790 对应 1280 / 1024）：

| 场景 | scrollClientWidth | scrollScrollWidth |
|---|---|---|
| 旧 CSS（`90a0486` 的 `packages/ui/src/styles.css`）990 | 980 | **24 905**（item 24 665 vs 699） |
| 新 CSS 990 | 980 | **980** |
| 新 CSS 790 | 780 | **780** |
| 新 CSS 表格 990 / 790 | 980 / 780 | **980 / 780** |

旧 CSS 复现了同一类溢出（数值比真机大是因为实验用的 JSON 更长），新 CSS 在两个宽度上 `scrollWidth == clientWidth`，没有横向滚动。

## 2. 智能体筛选不渲染

根因：`facets.agents` 来自 `sessionId → 会话 profileId` 的映射，而我原来用的是 `rt.chatSessions.list()`。`ChatSessionStore.list()` 返回的是**脱敏后**的记录（`safeRecord` 会把 `id` / `profileId` 等字段按 `chat-sessions.db.privacy-redactions.json` 换成标记），而审计行的 `session_id` 是写入当时的原值、由**审计库自己**的登记表脱敏——两套登记表各自为政，真机上一条也对不上，agent 分面因此全空，下拉整个不渲染（还有另一个触发面：登记文件缺失/损坏时 `list()` 直接抛，原来那段 `catch` 会把整张映射表清空）。

改法：

- `ChatSessionStore.profileBindings()`（新增，主进程内部用）：`SELECT id, profile_id FROM chat_sessions` 的原始映射，不走脱敏、不解密；join 两端因此同源。原始 id 只在主进程算归属，渲染层拿到的仍只有 `agentId` / 展示名。用例：登记隐私模式后 `list()` 里查不到的 id，`profileBindings()` 仍在。
- `ipc.ts` 的 `queryAudit` 改用 `profileBindings()`；仍包在 `try/catch` 里——会话库读不到时只丢智能体维度，不让整页失败。
- 新增「未归属会话」桶（`__unattributed__`）：sessionId 缺失或会话已删除的审计行也能被筛出来，不会是「点到某个智能体后剩一片空白」。真机上多数 `workspace-file.read` 若指向已删除会话，也会落进这个桶而不是消失。
- 筛选器**始终渲染**：解析不出归属时下拉显示「全部智能体（暂不可用）」并给一行说明「会话归属暂不可用：只能按「全部智能体」或「未归属会话」筛选，其它维度不受影响」；`attributionAvailable` 由主进程显式回传，不再靠「分面是否为空」猜。

## 3. 分页可疑：全量数组被当成一页

`90a0486` 主进程的分页判定是 `limit` / `cursor` 都没传才走旧全量路径，传了必分页；渲染层原来对「分页请求拿到数组」的响应直接本地过滤当一页渲染，于是 59k 行会一次挂满 DOM，看起来就像「分页没生效」。改法：

- `normalizeAuditResponse(response, filter, { paged: true })`：分页请求收到**数组**时只保留前 `limit` 行、`hasMore=false`、`pagingUnsupported=true`；页面显示「主进程返回的是完整记录集（N 条）而不是一页，已只显示前 M 条；请重启应用完成更新后再试」。不再悄悄当成一页，也不再挂 59k 行。
- 分页响应本身再夹一次 `slice(0, limit)`：即使主进程把整表塞进 `rows`，单页也不超过 limit。
- 事件类型分面按出现次数降序，下拉只列前 `FACET_MENU_LIMIT = 12` 个（当前选中的那一项即使掉出前 12 也保留，否则取消不了筛选），并注明「事件类型下拉只列出现次数最多的 12 个（共 N 个）」。智能体分面同样限 12 个。

**「0 行」那次**：`{limit:100}` 在 `90a0486` 的代码里走不到旧全量分支（`limit !== undefined` 必分页），所以 59166 数组只能来自**不含分页逻辑的构建**（安装包 / `dist-electron` 早于 4bac00c）。0 行最可能是另一个实例的空 audit.db。这两点都能在真机上用一句话判定，见第 5 节。

## 4. 验证

- `pnpm -r --if-present run typecheck`：`packages/ui` ✅、`apps/desktop`（renderer + electron）✅；`npx eslint` 改动文件 0 error（`ipc.test.ts` 里 1 条与本次无关的既有 warning）。
- 套件（每次最多 2 个，均通过）：`audit-view` + `audit-query` 27；`ipc` 194；`chat-session-store` + `memory-audit-regression` 47；`settings` + `update-status-ui` 34；`shell` + `ui-shell-patterns` 35；`preload-api` + `approval-shell` 7；`app-general` + `packages/ui/test` 50。
- 新增/更新的用例：
  - `ipc.test.ts`「sparkii:queryAudit paging at production audit volume」：按真机形状造 **59 166 行**，断言 `{limit:100}` 返回 `rows.length === 100`、`total === 59166`、`hasMore`、`nextCursor` 精确等于第 100 行的 `ts:id`；第二页从 `evt-000100` 起且与首页无交集；游标越过末尾返回 0 行且 `hasMore=false`；`{}` 仍返回完整 59166 数组且不带 `agentId`；`profileBindings` 覆盖 `sess-bid/sess-contract`、其余为「未归属会话」；`profileBindings` 抛错时页面仍返回 100 行、分面只剩未归属桶。
  - `audit-view.test.tsx`：整表数组只挂 100 行 + 提示 + 没有「加载更多」；归属不可用时下拉仍可用并说明；3 千字符 JSON 折成两行并可展开/收起；20 个事件类型时下拉只列 12 个并注明。
  - `audit-query.test.ts`：`pagingUnsupported` 判定与单页夹取、分面按次数降序 + `takeFacetOptions` 保留选中项、未归属桶筛选、`attributionAvailable`。
  - `chat-session-store.test.ts`：隐私登记后 `list()` 的 id 变了、`profileBindings()` 仍是原始 id（正是真机对不上号的那条断链）。
- 未启动 Electron / dev server；布局证据来自 Orca 内置浏览器（headless），临时 HTML 与 CSS 副本放在系统临时目录，未进仓库。

## 5. 真机需要的验证点

1. **确认构建包含 `b5d1ec9`**：DevTools 里跑 `await window.sparkii.queryAudit({limit:5})`——应返回对象 `{rows:[…5], nextCursor, hasMore:true, total:N}`；若仍返回纯数组，说明跑的是旧 `dist-electron`/旧安装包（这正是 59166 数组的来源），重建后再测。
2. 审计页首屏：`.ui-surface-body` 的 `scrollWidth === clientWidth`（1280 与 1024 各看一次），时间线详情折成两行、点「展开详情」能看全；切「表格」视图同样没有横向滚动条。
3. 智能体下拉出现且列出真实智能体名 + 计数；若显示「全部智能体（暂不可用）」，说明 `chat_sessions` 里没有对应行（会话已删除）或会话库读不到，此时应能看到「未归属会话「计数接近全量，而不是下拉消失。
4. 首屏「已显示 100 / N 条」，点「加载更多」变成 200/N 并继续翻页；翻页期间不要出现重复行。
5. 账号抽屉「导出审计记录」仍是完整 JSONL（行数 = 审计总数，且不含 `agentId` / `agentName` 字段）。

## 6. 遗留

1. **主进程仍整表读再切片**：`AuditStore.query`（`packages/approval/src/audit.ts`）没有 `LIMIT` / `decision` / 前缀条件下推，`agent` / `eventType` / `result` 必须在 Store 之上过滤，因此分页只能「读全表 → 过滤 → 切一页」。真机 5.9 万行在登记表为空时约几百毫秒可接受，但隐私登记模式变多后每次翻页都会重算全表脱敏，这是下一个该做的性能项（给 Store 加可选 `limit` / `before` / `decision` 并在无维度筛选时真正下推 `LIMIT`）。
2. **`preload/api-types.ts` 的 `queryAudit` 仍声明为 `Promise<unknown[]>`**：`SettingsView` 的 `SettingsApi.queryAudit?(filter: object): Promise<unknown[]>` 是更窄的本地签名，改联合返回类型会让 `App → SettingsView` 的赋值 typecheck 失败；联合类型放在 `src/audit/audit-query.ts`，`AuditView` 自己的 prop 类型是权威签名。
3. 智能体归属依赖会话表：审计表没有 agent 列（不改表结构），会话被删掉的历史行只能进「未归属会话」。要长期可归因，得在审计写入时落一个 agent 字段（需要改表 + 迁移，另开一条）。
