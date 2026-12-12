# 审计页「打开即卡死」根因与整改（2026-12-12）

范围：`packages/approval/src/audit.ts`、`apps/desktop/electron/main/ipc.ts`（`sparkii:queryAudit`）、
`apps/desktop/src/audit/*`、`packages/ui/src/patterns/AuditTimeline.tsx`、`apps/desktop/electron/main/index.ts`（维护调度）。
不改平台仓、不改 `web/src`、不 push、不开 PR。三个 `windows-sandbox` exe 未构建、未提交。

## 1. 结论

打开审计卡死的主因**不在渲染**，也不是「全表 SELECT 慢」——是 `AuditStore.redact()` 的
`marker = this.marker()` **默认参数逐字段求值**：一条查询调 585,374 次 `redact()`，每次都在
`marker()` 里重跑两条 `db.prepare().all()`（`audit_redactions` + `audit_redaction_characters`）
加 4 次 sha256。这一项单独占 10.66 s / 11.6 s（实测），全表 SELECT 只有 286 ms。

更深一层：审计数据模型没有降噪、没有保留策略。84,510 行里 74,075 行（87.6%）是
`workspace-file.read`，单条 payload 平均 152 字符——它不是审计，是流水。任何查询优化都只是
推迟问题，所以这次同时做了**降噪 + 90 天/5 万行归档**。

## 2. 实测环境

- 机器：owner 本机（Windows），数据目录 `%LOCALAPPDATA%\SparkiiDesktop\data`。
- 数据库：`audit.db` 32,108,544 B + WAL 4,124,152 B，**84,510 行**，15 列合计约 23.8 MB 文本，
  `ts` 覆盖 2026-08-31 → 2026-12-12；`sqlite_master` 里只有主键自动索引，`ts` 无二级索引；
  登记表 `audit_redactions` / `audit_redaction_characters` 都是 0 行，且没有
  `audit.db.privacy-redactions.json`（即这台机器上**一个脱敏模式都没登记**）。
- 增长曲线（按本地日）：11-30 3,368 行 → **12-01 43,182 行** → 12-02 18,656 行 → 12-03 6,080 行。
  单日 4.3 万行是 agent 反复读工作区文件造成的。
- 驱动：真实 `better-sqlite3@13.0.3`（win32-x64 prebuild）+ 真实 `AuditStore`；测量脚本另用
  `node:sqlite` shim 做交叉验证（两者结论一致，绝对值差约 2 倍，量级一致）。

## 3. 耗时分解表（改前，同一份 84,510 行库）

| 段 | 实测 | 说明 |
|---|---|---|
| SQL `SELECT * FROM audit … ORDER BY ts DESC` | 286 ms（冷）/ 100~322 ms（暖） | 84,510 行 × 15 列；无 LIMIT、`ts` 无索引 → 全表扫 + 无索引排序 |
| `mapRow()` 逐行脱敏 | **10,657 ms** | 84,510 行 × 平均 6.9 个非空文本字段 = **585,374 次 `redact()`** |
| ↳ 其中 `marker()` 默认参数 | **≈10.9 s**（585,374 × 18.6 µs） | 每次 2 条 `db.prepare().all()` + 4 次 sha256 |
| ↳ 反证：同一 mapping，marker 提到循环外算一次 | **24 ms** | 485 倍差距 → 主因确认 |
| `withAgents` 全量重建对象 | 3 ms | 84,510 个对象 |
| `buildAuditPage`（JS 层过滤 + 排序 + 切片 + 分面） | 20 ms | 分页在 JS 层做，本身不贵 |
| IPC 序列化（只回 100 行、46 KB） | 12 ms（首调）/ <1 ms | 不是瓶颈 |
| 渲染首屏（100 行时间线 + `toLocaleString('zh-CN')` ×100） | 5.2 ms（DOM 计算）/ 94.3 ms（jsdom 首挂，含 1 次 IPC 调度） | 不是瓶颈，**不需要虚拟化** |
| **合计（打开到可交互）** | **19.7 s ~ 90.5 s** | 4 次实测：19,745 / 26,403 / 33,648 / 90,502 ms（GC 抖动），全程同步阻塞主进程 |

翻页 / 筛选 / 导出的实测（都再来一遍全表）：

| 操作 | 改前 | 备注 |
|---|---|---|
| 翻到第 2 页 | 19,836 / 36,017 ms | 每次都 `SELECT *` 全表再在 JS 里切 100 条 |
| 筛选 `eventType=tool` + `result=executed` | 18,210 ms | 这两个维度 SQL 里根本不存在，全靠 JS |
| 导出 JSONL | 19,957 ms | 34.5 MB |

**主进程被阻塞的证据**：查询期间用 5 ms 间隔的心跳定时器采样，整表 `SELECT *` 期间心跳
**0 次**（better-sqlite3 全同步，事件循环完全停摆）。这解释了为什么"卡死"的是整个应用
而不只是审计页——设置页、聊天、任何 IPC 都收不到响应。

## 4. 我认为更深的根因

按重要性排序：

1. **脱敏上下文在错误的层重复计算。** 脱敏应该在**写入口做一次**（`append()` 本来就做了，
   还会在 `redactTexts()` 后回填全表），读路径的逐字段 re-redact 只是安全网；可这条安全网
   被写成了"每字段两条 SQL"，把安全网变成了主负载。
2. **审计数据模型没有降噪。** 「能重放行为的才值得逐条留痕，只能证明读过的聚合即可」这条判据
   在代码里不存在，于是 `workspace-file.read` 逐条写，占 87.6% 的行数。
3. **审计表无界增长、无保留策略。** 全仓唯一"只增不删"的库（`error-store` 有 30 天 prune，
   `external-service` 有 30 天清理，审计没有）。查询优化对无界增长只能推迟问题。
4. **查询能力放错了层。** 分页/筛选/分面先在 JS 里做（`buildAuditPage`），于是存储层只能提供
   「全部行」，每一页都必须全表读。加 `LIMIT` 是结果，**把查询语义下推**才是根因修复。

## 5. 整改（按落地顺序）

### ① 降噪：高频读事件聚合，不再逐条留痕

- 新增 `AUDIT_COALESCED_ACTIONS`（`workspace-file.read` / `workspace-file.readBytes` / `agent-data.read`），
  判据写在代码注释里：**能重放行为的才逐条，只能证明"读过"的聚合即可**。
- `append()` 对这类动作按 `(本地日, 会话, action, 资源)` 聚合：同一行 `event_count + 1`、`ts` 推到最新、
  `first_ts`/`payloadSummary` 保留首次。`AuditEvent` 新增 `eventCount` / `firstTs`，时间线与表格显示 `·×N`。
- **拒绝 / 失败（denied / expired / failed）的读尝试永远逐条**：它证明的是"有人试过被拦"，
  不是"读过"。这条判据也写进了 `isCoalescable()` 的注释。
- 一次性迁移 `compactReadHistory()`：把存量读事件折成同样的聚合行（事务内、幂等、写自身审计
  `audit.coalesced`）。同一份真机库：**84,510 → 7,329 行**，79,577 条读事件 → 2,395 条聚合行
  （33 倍），耗时 631 ms，第二次调用返回 `null`（已迁移）。
- 我放弃了什么：没有采用"按会话聚合（不保留文件名）"。理由是"哪个文件被读过"才是可审计的事实，
  丢了它就只剩一个计数；按 `(日, 会话, 文件)` 聚合仍有 33 倍压缩，且 `resource` 上的筛选语义不变。

### ② 脱敏上下文实例级缓存

- `RedactionContext { patterns, characters, marker }` 一次算好、整条查询复用；`patterns()` /
  `characters()` / `marker()` 都读缓存；登记表变化（`persistRegistry`、`redactTexts`）时失效。
- `redact()` 的签名从 `(text, patterns = this.patterns(), marker = this.marker())` 改成
  `(text, ctx = this.redactions())`，从根上删掉"默认参数里跑 SQL"这个陷阱。
- 保留了读路径脱敏（安全网），因为回填失败时它仍是唯一防线（`audit.test.ts` 的
  "history cleanup rolls back" 用例锁住这一点）。
- 效果：同一份 mapping **11,642 ms → 24 ms**。

### ③ 分页 + 筛选下推 SQL，配幂等索引迁移

- `AuditStore` 新增 `queryPage({ limit, cursor, … })`：`(ts, id)` 双键游标 + `LIMIT n+1` 判 `hasMore`。
- 谓词下推：`actor/action/resource/session_id/task_id/action_id/capability`、`eventType`（`action` 前缀）、
  `result`（`denied|expired` vs 其余）、会话归属（`sessionIds` / `excludeSessionIds`）。
- 索引：`CREATE INDEX IF NOT EXISTS audit_ts_id ON audit(ts DESC, id DESC)` +
  `audit_coalesce_key`。**顺序很重要**：列迁移（`ALTER TABLE ADD COLUMN`）必须在建索引之前，
  否则老库一打开就 `no such column: coalesce_key`（这个坑实测踩过并修掉）。
- 保留了旧契约：不带 `limit`/`cursor` 时 `query()` 仍返回完整数组（导出与旧调用方依赖）。
- 我放弃了什么：没有给 `session_id` / `action` 单独建索引。理由是筛选后的行数本来就由
  `(ts, id)` 索引顺序扫描限制住了，多建索引只增加写放大；`eventType`/`result` 是表达式筛选，
  建索引需要表达式索引 + 迁移成本，收益不足。

### ④ facets 走 SQL 聚合（+ 15 秒计数缓存）

- `facetCounts()`：一次 `GROUP BY session_id, action, decision`（真机 84,510 行 → 962 组），
  再按 253 个会话 / 50 个 action 归并；`auditFacetsFromCounts()` 在渲染侧算同样的结构。
  以前是"整表拉进 JS 再 reduce"。
- 缓存 15 s TTL（`facetCache`）：facets 是下拉里的括号计数，行数据永远实时；
  归档/降噪这类结构性变化会立即失效。
- 分面语义保持「按完整数据集统计」——筛掉某一维时其余选项不会自己缩短。

### ⑤ `profileBindings()` 移出热路径

- 一次请求只读一次（`sessions.db` 204 KB，实测 0.0–0.2 ms），且**只在分页请求里读**；
  它现在用于两件事：把 `agent` 维度解析成 `sessionId` 集合下推，以及 facets 里给会话挂名字。
- 智能体维度不再 join 进查询：审计表没有 `agent` 列，也不为它改表。

### ⑥ 保留策略：90 天 + 5 万行，归档不删除

- 常量 `AUDIT_RETENTION_DAYS = 90`、`AUDIT_MAX_ROWS = 50_000`，谁先到算谁。
- `archive()`：把超出的行搬进 `audit-archive-YYYY-MM.db`（相同 schema + 相同索引，可直接当审计库打开），
  再删主库那批行。真机实测：**84,510 → 50,000 行，34,510 行搬进 5 个月度库，2,159 ms**，
  并写自身审计 `audit.archived :: 审计归档：搬走 34510 行到 5 个归档库（保留 90 天 / 50000 行，剩余 50000 行）`。
- 硬约束：归档写盘失败就抛错、不动主库（宁可留冗余，不可留空洞）；不使用 `id IN (?, …)` 批量
  （34,510 个变量会触发 `too many SQL variables`，改用临时表 `audit_doomed`）。
- **VACUUM 不在打开路径上**：`compact()` 只在"登记新秘密后回填"里跑；归档/降噪都不 VACUUM
  （31 MB 库上 VACUUM 是一两秒整库重写）。
- 维护调度：`index.ts` 的 `scheduleAuditMaintenance()` 在启动 8 秒后跑（一次性降噪 + 归档），
  失败只写日志，`SPARKII_AUDIT_RETENTION=off` 可整体跳过。
- 与 `error-store` 的 30 天不一致，**这是刻意的**：本地动作审计比错误日志值钱，所以留得更久。
- 我放弃了什么：没有做"真删"。`deleteFromArchive` 之类的显式清空需要独立设置项与二次确认，
  超出本次范围；归档已经能把主库压到 5 万行以内，真删的收益是磁盘而不是延迟。

## 6. 改前 / 改后数字（同一台机器、同一份数据）

### 6.1 同一份 84,510 行库，只上 ②③④⑤（未降噪）

| 段 | 改前 | 改后 | 倍数 |
|---|---|---|---|
| 打开 #1（冷） | 19,745 ~ 26,403 ms | **77.3 ms**（facets 69.7 首次付） | ~255× |
| 打开 #2 / #3 | 26,403 / 33,648 ms | **0.9 / 0.5 ms** | ~2.6 万× |
| SQL 取页 | 全表（19.7 s） | **0.3–1.3 ms**（索引 + LIMIT） | — |
| 翻到第 2 页 | 19,836 ms | **1.0 ms** | ~2 万× |
| 筛选（事件类型+结果） | 18,210 ms | **49.7 ms** | 366× |
| 筛选（智能体） | 18,210 ms | **42.7 ms** | 427× |
| 筛选（未归属会话） | 18,210 ms | **28.7 ms** | 634× |
| 导出 JSONL（34.5 MB） | 19,957 ms | **237 ms** | 84× |

### 6.2 再加 ① 降噪之后（同一份库 → 7,329 行）

| 段 | 改前（84,510 行） | 改后（7,329 行） | 倍数 |
|---|---|---|---|
| 打开 #1 | 19,745 ms | **24.7 ms**（facets 8.8） | 800× |
| 打开 #2 / #3 | 26,403 / 33,648 ms | **1.3 / 0.7 ms** | 2 万×+ |
| 翻页 | 19,836 ms | **0.8 ms** | 2.4 万× |
| 筛选（事件类型+结果） | 18,210 ms | **5.7 ms** | 3,194× |
| 筛选（智能体 / 未归属） | 18,210 ms | **2.9 / 2.1 ms** | — |
| 导出（2.3 MB） | 19,957 ms | **31 ms** | 644× |
| 主进程阻塞（打开路径） | 整段 19.7 s 全阻塞 | **0.0 ms**（一页 + facets 一次同步块 < 0.1 ms） | — |

### 6.3 验收判据

| 判据 | 要求 | 实测 |
|---|---|---|
| 打开审计到可交互 | < 1 s | **24.7 ms**（降噪后）/ **77.3 ms**（未降噪的库） |
| 翻页 | < 300 ms | **0.8 ms** / 1.0 ms |
| 筛选 | < 300 ms | **2.1–5.7 ms** / 28.7–49.7 ms |

## 7. 验证方式

- **打开到可交互**：`.audit-perf/harness.ts` 复刻 `sparkii:queryAudit` 在主进程里的全部工作
  （`queryPage` → `facetCounts` → `count` → 挂 agent → `structuredClone` 跨 IPC 形状），
  对真实 `AuditStore` + 真实 `better-sqlite3` 计时；容器用的是真实库副本。
- **主进程未被同步阻塞**：查询期间 5 ms 心跳采样 + 对"一页 + facets"这一个同步块单独计时
  （0.0 ms）。改前同一探针在整表 `SELECT *` 期间拿到 0 次心跳。
- **滚动 / 过滤不卡**（可复现步骤）：设置 → 记录与更新 → 审计 → 时间线；下拉「事件类型 → tool」→
  「结果 → 已执行」→ 滚到底 → 「加载更多」→ 切「表格」→ 切回「时间线」→ 点「导出」。
  客观证据即 6.2 表；行数据永远实时，只有下拉括号计数可能滞后 ≤ 15 s。
- **渲染层**：`AuditView` 100 行首屏在 jsdom 里 94.3 ms（含一次 IPC promise 调度，是上界）、
  二次挂载 27.9 ms。**没有加虚拟列表**——瓶颈不在渲染，加虚拟化只会掩盖数据层问题。
- **单测 / tsc**：`tsc --noEmit -p tsconfig.json` 与 `-p tsconfig.electron.json` 均 0 错误。
  全量 `vitest run` 改前 210 条失败 / 改后 208 条，**新增失败 0 条**（逐条 diff 过；
  失败集是 windows-sandbox 等与本改动无关的既有失败，本机用 `--ignore-scripts` 安装缺 native exe）。
  新增 `packages/approval/test/audit-paging.test.ts`（9 例）钉住：索引存在、游标分页不重不漏、
  四类筛选下推、facets 与内存版一致、降噪只折"成功读"、`compactReadHistory` 幂等、归档是搬家不是删除。

## 8. 改动文件

| 文件 | 改了什么 |
|---|---|
| `packages/approval/src/audit.ts` | 脱敏上下文缓存；`queryPage`/`count`/`facetCounts` 下推；索引与列迁移；降噪写入 + `compactReadHistory`；`archive`；常量 `AUDIT_RETENTION_DAYS`/`AUDIT_MAX_ROWS`/`AUDIT_COALESCED_ACTIONS` |
| `apps/desktop/electron/main/ipc.ts` | `sparkii:queryAudit`：筛选/分页下推、facets 走聚合、agent 维度解析成会话集合、无筛选时省掉 `count` |
| `apps/desktop/src/audit/audit-query.ts` | `resolveAgentScope`、`auditFacetsFromCounts`（纯函数，可测）；`AuditQueryRow` 增 `eventCount`/`firstTs` |
| `apps/desktop/src/audit/AuditView.tsx` | 聚合行显示 `·×N` |
| `packages/ui/src/patterns/AuditTimeline.tsx` | 聚合行显示 `共 N 次（首 …）` |
| `apps/desktop/electron/main/index.ts` | `scheduleAuditMaintenance()`：启动后空闲期跑降噪 + 归档，`SPARKII_AUDIT_RETENTION=off` 可关 |
| `apps/desktop/test/ipc.test.ts` | 假 AuditStore 补齐 `queryPage`/`count`/`facetCounts`，并新增断言「分页不再走全表 `query`」 |

## 9. 后续（本次明确不做）

1. **真删 / 归档清理**：需要独立设置项 + 二次确认，且要先有"取证保留"开关。
2. **facets 预聚合表**：现在每次 8.8 ms（7,329 行）/ 69.7 ms（84,510 行），够用；
   若行数再上一个量级，应落 `audit_facets(day, session_id, action, decision, count)` 增量表。
3. **读路径脱敏的最终归属**：如果确认"写入口脱敏 + 回填"足够，可以把读路径的 re-redact
   降级为"仅在存在登记模式时执行"（现在已经是便宜路径，但不是零成本）。
4. **`workspace-file.read` 的写入口**：更好的做法是在 `workspace-file-service.ts` 里按会话累计
   再落库，本文只在 `AuditStore` 层做聚合（不动调用方，避免影响沙箱审计语义）。

## 10. 数据说明

压测用的是 owner 机器 `audit.db` 的**本机副本**（工作区内 `.audit-perf/` 下的多个一次性目录），
全程只读/只改副本，从未写回原库。**曾把 `audit.db` 拷到工作区副本做压测，已删除**（逐文件删除，
未提交、未打包、未上传）。
