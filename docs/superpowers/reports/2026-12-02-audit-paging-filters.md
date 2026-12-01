# 审计页分页 / 时间窗与三维筛选（F5 + X3），并区分失败与空记录

base `main` @ `a2149fc`（本工作区先 `git fetch` + `git rebase origin/main`：`origin/main` = `a2149fc`，`git merge-base --is-ancestor a2149fc HEAD` 通过）。
修复 commit：`ee45161` — `feat(desktop): page and filter the audit log in the main process`（本报告为紧随其后的 docs 提交）。
对应审计复核 `docs/superpowers/reports/2026-12-02-audit-recheck.md` 的 F5（P1-7：全量取数 + `失败=空记录`）与 X3（P2-1：缺三维筛选），并落实 `DESIGN.md:86`「筛选（智能体 / 事件类型 / 结果）+ 导出」。

## 1. 契约：`queryAudit` 向后兼容

`sparkii:queryAudit` 的 filter 只**新增可选**字段，`limit` / `cursor` 都不传时逐字保留旧行为——返回完整 `AuditEvent[]`：

| 用途 | 调用 | 返回 |
|---|---|---|
| 账号抽屉导出、审计页导出 | `queryAudit({})` / `queryAudit(当前筛选)` | `AuditEvent[]`（完整集合，字段与旧版一致） |
| 设置页「本地检查记录」 | `queryAudit({ resource: 'auto-update' })` | `AuditEvent[]` |
| 审计页首屏 / 翻页 | `queryAudit({ ...筛选, limit: 100, cursor? })` | `AuditPage` |

- 分页参数：`limit`（夹在 1..500，缺省 100）+ `cursor`（不透明 `<ts>:<id>` keyset）。选 keyset 而不是 offset：翻页期间头部插入新记录时不会重复或跳条（有用例覆盖）。
- 筛选字段：`agent`（智能体 = 会话 `profileId`）、`eventType`（`action` 的第一段，`tool.read` → `tool`）、`result`（`executed` / `not-executed`，沿用审计页原判定：只有 `denied` / `expired` 算未执行）。三者可与旧的 `已执行/未执行` 下拉叠加，也可与 `actor` / `resource` / `sessionId` 等 Store 条件叠加。
- 原有 Store 条件（`actor` / `action` / `resource` / `sessionId` / `taskId` / `actionId` / `capability`）继续下推到 `AuditStore.query` 的 SQL；`agent` / `eventType` / `result` / 分页在 Store 之上、主进程内完成。
- `AuditPage = { rows, nextCursor, hasMore, total, facets }`，`facets` 按**完整数据集**统计智能体 / 事件类型 / 结果计数，供下拉选项使用（筛某一维时其它选项不会自己缩短）。

## 2. 实现落点

| 文件 | 改动 |
|---|---|
| `apps/desktop/src/audit/audit-query.ts`（新增） | 纯逻辑：下推字段白名单、三维过滤、keyset 分页、分面、响应归一化。主进程与渲染层共用，避免两端各写一套判定。 |
| `apps/desktop/electron/main/ipc.ts` | 仅 `sparkii:queryAudit` 一段：下推 Store 条件 → 分页请求时按 `sessionId → 会话 profileId → profile.manifest.displayName` 临时补 `agentId` / `agentName`（**不改审计表结构**）→ `buildAuditPage`。会话库读不到只丢智能体维度，不让整页失败。 |
| `apps/desktop/src/audit/AuditView.tsx` | 三维筛选 + 三态 + 分页加载 + 导出取全量。 |
| `apps/desktop/electron/preload/api-types.ts` | `queryAudit` 上加契约注释（联合返回类型见下节说明）。 |

`agentId` / `agentName` 只在分页响应里补，**完整数组响应不补**，所以导出 JSONL 的字段与旧版完全相同（有用例断言 JSONL 里不出现 `agentId`）。

## 3. 审计页状态与列表

- **三态**：`loading`（首屏「正在读取审计记录…」）/ `error`（`role="alert"` 显示具体错误 + 「重试」按钮，`重试` 直接重发）/ `ready`（有数据或**真的**没有记录）。IPC reject 时先清空行，绝不显示成「暂无审计记录」（用例断言错误态下查不到该文案）。
- **空态区分**：无筛选 → 「暂无审计记录」；有筛选 → 「没有匹配的审计记录」；表格视图用同一文案占一行。
- **不一次挂全部行**：选分页加载而不是虚拟化（风险更小，且不需要改行结构）。首屏 100 条，底部「已显示 N / 总数 条」+「加载更多」按游标追加；请求期间按钮禁用，避免用旧游标翻页。
- **刷新不闪空**：已有行时切筛选不整页淡成 loading，先就地按本地过滤重算，再以新一页覆盖（旧版数组桩因此仍然即时响应）。
- 代际计数丢弃过期响应：快速连点筛选时旧响应写不进状态。
- 时间线 / 表格两种视图的行结构未动；表格「智能体」列在有 `agentName` 时显示智能体名，否则保持原来的 `会话 xxxxxxxx`。时间线仍是默认视图、行映射与徽标语义不变。

## 4. 导出仍是完整集合

- 审计页「导出」调用 `queryAudit(当前筛选)`（**不带** `limit` / `cursor`）→ 主进程返回完整数组 → JSONL。导出中显示「导出中…」，失败显示 `role="alert"` 的「导出失败：…」，不再静默。
- 账号抽屉「导出审计记录」（`App.tsx` 的 `exportAuditFromDrawer` → `queryAudit({})`）路径未改，仍拿完整 JSONL。

## 5. 验证

- `pnpm -r --if-present run typecheck`：`packages/ui` ✅、`apps/desktop`（renderer + electron 两套 tsconfig）✅。
- 套件（每次最多 2 个，均通过）：
  - `audit-view.test.tsx` + `audit-query.test.ts`：19 passed。
  - `ipc.test.ts` + `memory-audit-regression.test.ts`：221 passed。
  - `preload-api.test.ts` + `update-status-ui.test.tsx`：28 passed。
  - `settings.test.tsx` + `settings-redesign.test.tsx`：17 passed。
  - `ui-shell-patterns.test.tsx` + `app-general.test.tsx`：51 passed。
  - `shell.test.tsx` + `approval-shell.test.tsx`：21 passed。
- `npx eslint` 改动文件：无告警。
- 用例覆盖（对应用例要求）：
  1. 1000 条只取首页（`已显示 100 / 1000 条`，DOM 里恰好 100 行），点「加载更多」→ 200 条，且第二次请求带 `cursor=1699999901000:evt-0099`；keyset 在头部插入新记录后不重复不丢条。
  2. IPC reject → `role="alert"` 含「审计记录读取失败」+ 具体错误、不出现「暂无审计记录」；点「重试」后正常渲染。
  3. 智能体 + 事件类型 + 结果三维叠加：逐层断言剩余行，并断言最后一次请求是 `{ agent, eventType, result, limit }`；再加「已执行」落到「没有匹配的审计记录」。
  4. 250 条记录、只加载首页时导出：JSONL 250 行、含最后一条、最后一次请求不带 `limit` / `cursor`、不含 `agentId`。
- 未启动 Electron / dev server。

## 6. 已知取舍与遗留

1. **主进程仍全量读 SQLite 再过滤**：`AuditStore.query`（`packages/approval/src/audit.ts`）是本任务的禁区，没有 `LIMIT` / `decision` / 前缀条件，所以 `agent` / `eventType` / `result` / 分页在 Store 之上完成。传输量与渲染行数已经受控（一页 100 行），但记录很多时主进程仍会把整表读进内存再切片；要真正在 SQL 层分页，需要给 `AuditStore.query` 加可选 `limit` / `decision` / `actionPrefix` 并补脱敏映射，属于后续单独一条。
2. **`preload/api-types.ts` 的返回类型仍是 `Promise<unknown[]>`**：`SettingsView` 的 `SettingsApi.queryAudit?(filter: object): Promise<unknown[]>` 是更窄的本地签名，而设置页在本任务里不可改；改成 `Promise<unknown[] | AuditPage>` 会让 `App → SettingsView` 的赋值直接 typecheck 失败。因此联合类型放在 `src/audit/audit-query.ts`，`AuditView` 自己的 prop 类型（`Promise<unknown[] | AuditPage>`）是权威签名，`api-types.ts` 上只补了契约注释。要收敛这处不一致，需要允许改设置页的 `SettingsApi`。
3. **智能体维度靠会话表临时解析**：审计表没有 agent 列（本任务不改表结构），`agentId` 由 `chatSessions.list()` 的 `sessionId → profileId` 映射得出。没有 `sessionId` 的审计事件（技能安装、更新检查等）在选择某个智能体时会被排除，`facets.agents` 里也不出现——这是有意的（它们不属于任何智能体上下文）。
4. 智能体 / 事件类型下拉在分面为空时（旧版数组响应、会话库读不到）自动隐藏并回退到「全部」，避免用户被困在一个没有取消入口的空筛选里。
