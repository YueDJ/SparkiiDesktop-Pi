# SparkiiDesktop 0.2.x 性能优化实施设计稿 v7（v6 审核闭合版）

- 日期：2026-12-30
- 状态：**设计稿 v7，未实施**（不改产品代码、不开 PR）
- 依据：
  - 摸底报告：`docs/design/performance/2026-12-30-performance-audit.md`
  - 架构审核 v1/v2/v3/v4/v5/v6：`perf-design-review-1/docs/design/performance/2026-12-30-performance-design-review-v1.md`、`...-v2.md`、`...-v3.md`、`...-v4.md`、`...-v5.md`、`...-v6.md`
  - v1/v2/v3/v4/v5/v6 设计稿：同目录 `2026-12-30-performance-optimization-design.md`、`...-v2.md`、`...-v3.md`、`...-v4.md`、`...-v5.md`、`...-v6.md`（均保留）
- owner 决策：按摸底报告推荐，实施全部 **P0-1..P0-7** 与 **P1-1..P1-5**；流程 = 设计审核 → 实施 → 结尾审核 → 测试。
- v7 变更：只修订 v6 审核剩余的 1 条 BLOCK（V6-B1）：补 pending generation 全局严格单调分配规则（`nextGeneration`）与不可解析/未知 generation 残余 pending 文件的保守归类（不得误走完成残留，进入 pendingUnknown 或显式 `corruptRecovery` quarantine），并补对应可证伪测试/不变量；不改动 v6 其余主方案与 V5-B2 已闭合设计；保留 v1–v6 全部设计条目、两个已接受取舍约束与架构不变量。

---

## 0. v6 审核闭合表（V6-B1）

（仅一处最小修订；v6 主方案与 V5-B1/B2 已闭合部分保持不变。分歧：无。）

| 审核条 | 根因/物证 | v7 改动章节与闭合方式 | 为什么闭合 / 是否接受最小修法 |
|---|---|---|---|
| **V6-B1** | v6 完成残留判定依赖 `state.completedGeneration >= maxEffectiveGen` 与 fingerprint 匹配，但未定义 pending generation 全局严格单调分配（完成清理后文件被删，实现可能从 1 或 pending 内 max+1 重新计数，复用 ≤ completedGeneration 的编号）；上轮完成 state G、新 secret/session 写 pending 但 registry 未持久化前崩溃时，会被误判完成残留并删除新 pending，safeSnapshot 缺失新模式而输出明文/会话行未删；且 `maxEffectiveGen` 对残余文件 generation“可解析时”才计入，不可解析/损坏残骸被当作“无更高 gen”而走完成残留静默清理，破坏 fail-closed | §3.0 新增 **`nextGeneration()` 全局严格单调分配规则**：任何新 pending（sidecar/marker/journal/prev 及 confirmCorrupt 完成态）写入前，在同步临界区按 `G_new = max(state.completedGeneration ?? 0, marker.generation ?? 0, 所有有效/可解析 pending 副本与 prev 的 generation, 0) + 1` 分配并持久化到 sidecar→marker→journal；**绝不复用 ≤ state.completedGeneration 的编号**；`confirmCorrupt` 写 state 的 `completedGeneration` 同样纳入 `max(旧 state.completedGeneration, marker.gen, 有效/残余副本可解析 maxGen)`。§3.0 情形 A 增加保守条件：**仅当每一个残余 pending 文件（marker/sidecar/journal/prev 及未知同前缀残骸）均可解析且 generation ≤ state.completedGeneration 时才允许完成残留清理**；存在任何不可解析/损坏/缺 generation/未知 generation 的残余 pending 文件时，`corruptRecovery !== true` 一律进入 `pendingUnknown` 保守 fail-closed（不删除/不清文件、读阻断/安全占位/写导出阻断），仅 `corruptRecovery:true` 的显式隔离路径允许将其 rename/move 到 `.corrupt-<ts>/` 保留证据；P0-5 §4/§5、P0-7 读流程、I4/I10/I19/I26 同步引用该规则；新增断言 13 与测试计划/§8.2 用例：(a) 完成 generation G（state G）后新 secret/session 注册强制分配 G+1、registry 写前崩溃 → 重启走正常 pending/有效副本恢复，**不得完成残留/不得删 pending/读路径不输出明文**；(b) 构造不可解析残余 pending 文件 + 旧 state G → 必须 `pendingUnknown` 保守 fail-closed、不得删除文件（corruptRecovery:true 仅隔离证据），删掉 `nextGeneration` 单调 max+1 或把未知文件当无 generation 时测试失败 | **接受最小修法**。generation 生命周期内全局严格递增，完成残留无法覆盖新 pending；未知残骸不再被误当“无更高 gen”清理；原 V5-B1/B2 闭合结论保持；测试可证伪；无其他方案改动。 |

---

## 0.1 v5 审核闭合表（V5-B1..V5-B2，保留）

（所有修法均为最小增量；v4 主方案与两个已接受取舍约束保持不变。分歧：无。）

| 审核条 | 根因/物证 | v6 改动章节与闭合方式 | 为什么闭合 / 是否接受最小修法 |
|---|---|---|---|
| **V5-B1** | v5 成功完成后“删 pending/journal/prev 三份副本 → 最后删 marker”，而情形 B 规定“存在 marker 但无有效副本达到 marker.generation → pendingUnknown 锁死”；崩溃在删完副本与删 marker 之间会被误判 pendingUnknown，state 在清理后才写无法证明完成；显式 confirm 也有复制不删/重启再命中的风险 | §3.0/P0-5 §4/P0-7/P0-1 重写完成证明与清理顺序：①`*.scrub-state.json` 扩展 `{v:2, completedGeneration, registryFingerprint, completedAt, corruptRecovery?:boolean}`（旧 v1 无 completedGeneration 视为 0，I10 兼容）；回填+输出校验成功且在同步临界区确认 `当前 marker.generation === 本次 G` 且 registryFingerprint 与本次一致后，**先原子写 state（completedGeneration=G）+ 读回校验**，**再删三份 pending 副本，最后删 marker**；state 写失败不删任何文件保持 pending 重试。②`refreshResult` 先判完成残留：`state.registryFingerprint===当前 registryFingerprint && state.completedGeneration >= marker.generation（无 marker 时取有效副本最大 generation 与已删空情况）` 且不存在 generation > completedGeneration 的有效/待处理副本 → 视为“已完成清理残留”，普通恢复：幂等删除 generation ≤ completedGeneration 的残余副本与 marker 后按正常无 pending 运行，**不进入 pendingUnknown、不报警丢失、不丢行**；仅当 state 不匹配/缺失/落后（或有效副本 generation 更新）才走原 pending/情形 B。③`confirmCorrupt`：先用当前已知 registry 做全段清洗+校验，在同步临界区写 state `{completedGeneration=max(marker.gen,有效副本maxGen), registryFingerprint, corruptRecovery:true}` 并读回，再将所有原 pending 副本与 marker **rename/move 到 `.corrupt-<ts>/`（保留证据、原有效命名全部不存在）** 并写 `recovery.json` 警告；若崩溃在 state 写后/quarantine 中途，下次 refresh 按完成残留且 `corruptRecovery:true` 继续把剩余有效命名移入隔离目录（不删证据），不再次 pendingUnknown、不重复报错。④崩溃/并发测试：在写 state 前、写 state 后、删第1/2/3份副本后、删 marker 后、quarantine 移动中途分别断点重启（故障注入+新 instance/进程级 temp 目录），断言正常完成场景均不进入 pendingUnknown、不丢日志/审计/错误行、不出现 lost pending 警告；显式 confirm 后再次启动不 pendingUnknown、证据在 `.corrupt-<ts>/` 且两类丢失警告只记一次；并发“scrub 完成清理↔新 generation 注册”在同步临界区判定 generation/fingerprint 后一方让位，不删新 generation 文件。 | **接受最小修法**。完成证明先于任何删除，所有清理崩溃点幂等恢复且状态可证；正常清理残留不再误锁死；confirm quarantine 移出有效命名并保留证据；state 新字段有旧格式默认值；补全崩溃点/并发测试。 |
| **V5-B2** | v5 同时规定“每 generation 首次冻结 active”与“pending 时总段数≤6、禁止继续 freeze/rotate、只追加 active”；pending 未清且有 6 段时来新 secret：守 ≤6 则 active 含旧明文未被冻结/后台不碰 active、journal 永不清且 active 无界增长；按每代冻结则变 7 段突破硬断言 | §3.0/P0-5 §2/§3/§4、P0-2、I18/I25、§8.2 重写段上限与 active 清洗规则：**取消固定 ≤6 的异常硬上限与“禁止 freeze/rotate”**，改为可预测软上限 `segmentCap = MAX_LOG_SEGMENTS(5) + pendingFreezeCount`（正常路径仍硬上限 ≤5；`pendingFreezeCount` 持久化在 pending state/journal 并在启动时按 `max(persisted, max(0, listLogFiles().length-5))` 校正；`pruneToCap()` 成功后重置 0）。`pendingFreezeCount` 只在两类有界事件各 +1：①每个新 pending generation **首冻**（仅当 active 含注册前未清洗字节且非空；同 secret/无新操作重试 0；每 generation 最多 1 次）；②pending 期间 active 达到 `MAX_LOG_BYTES` 的 **size 轮转/冻结**（append 前检查 `currentSize + incomingBytes > MAX_LOG_BYTES && currentSize>0` 先冻结/轮转，单行巨大时独占一段后立即轮转；因此 active 始终 ≤MAX_LOG_BYTES，除非单个超限行）。**每次 freeze/rotate 都先把 active 冻结为历史段并立即清空新 active**，故新 generation 的旧 active 行必被纳入后台 scrub；暂停删除 oldest 直到 pending 清空，段数恒满足 `段数 ≤ 5 + pendingFreezeCount`（初始/遗留段数 ≥5 时等号成立；不足 5 段时按实际段数计）；journal/scrub/pendingUnknown 解除并写 state 后立即 `pruneToCap()` 删除 oldest 到 ≤5 并重置计数。取消“异常禁止 freeze/rotate”，改为只有 `pendingFreezeCount` 计数与公式约束；pendingUnknown/journalCorrupt 下继续冻结/轮转安全占位段仍受同公式约束。补测试：初始 5 段与 6 段（多代 pending）分别来新 secret→段数等于 5+pendingFreezeCount（如 7）、旧 active 明文被冻结段后台清洗、active 被重置非无界追加、active 越过 MAX_LOG_BYTES 时自动轮转、恢复后 pruneToCap≤5；同 secret 多次重试不增段/不增计数。 | **接受最小修法（选报告方案①并补齐 active 有界）**。矛盾消除：异常上限是明确的 `5 + pendingFreezeCount`，每个新 generation/size 轮转最多 +1；active 始终被冻结/清洗且不超过阈值；恢复后自动收敛 ≤5；测试按声明公式可证伪，不再要求无法同时满足的固定 ≤6。 |

---

## 0.2 v4 审核闭合表（V4-B1..V4-B4，保留）

（历史闭合记录；其中 V4-B3 的异常段上限与 V4-B4 的 marker 清理顺序已由 v6 V5-B1/B2 进一步修正。）

| 审核条 | 根因/物证 | v5 改动章节与闭合方式 | 为什么闭合 / 是否接受最小修法 |
|---|---|---|---|
| **V4-B1** | `electron-builder.config.mjs:31-48` 的 extraResources 只新增 modules.json，未复制源仓库存在的 `runtime/document-parse/README.md` 与 `runtime/document-parse/licenses/`；v4 的 packaged smoke/I14/§8.4 却强制断言 README/licenses 存在，按稿实施会测试失败/许可缺失 | P0-3 V3-B1、P1-1 §2–3、§7 I14、§8.4 修正：`electron-builder.config.mjs` 的 `extraResources` 与 modules.json 并列**追加** `{from:'runtime/document-parse/README.md', to:'runtime/document-parse/README.md'}` 与 `{from:'runtime/document-parse/licenses', to:'runtime/document-parse/licenses'}`（只增不改其他）；`prune-packaged-artifacts.mjs` 保留清单包含 `modules.json`/`checksums.json`/`README.md`/`licenses/**`，不按 `*.json`/`*.md` 误删；packaged 断言按实际 extraResources 清单校验（目录清单测试，`pnpm dist` 后核对 README/licenses 真存在）；源码存在文件同步列入。 | **接受最小修法**。打包内容与断言一致；第三方 README/licenses 实际随包（合规 I14）；prune 不误删；不改变其他 extraResources。 |
| **V4-B2** | `compactReadHistory` primary/fallback 用 `id NOT IN aggregate_ids` 后把现有 live-coalesced 行（`audit.ts:583-613` 生成 `event_count>1/first_ts/coalesce_key`，不在 aggregate_ids）当“原始行”；delta 若按 `count(*)`/`min(ts)` 自然实现会把一条 `event_count=40` 折成 1，丢失读事件计数与最早时间（旧 SQL `audit.ts:917-924` 正是 count/min） | P1-4 §3 delta 计算重写：primary/fallback 对每组显式加权：`n = SUM(COALESCE(event_count,1))`、`firstTs = MIN(COALESCE(first_ts, ts))`、`lastTs = MAX(ts)`、`actor = MAX(actor)`（以 SQLite `MAX(actor)`/BINARY UTF-8 字节序为准；分块合并使用同序 UTF-8 比较 helper，避免 JS UTF-16 差异）；权重字段一并进入 stage/upsertAggregate；已有 `coalesce_key`/`event_count>1` 行按同组 delta 加权合并而非行数；补测试：先 `AuditStore.append` 实时聚合出 `event_count=3/first_ts` 行，再跑 primary/fallback/标记重试/与确定性聚合混合，断言总 `event_count` 守恒、`firstTs=min`、`ts=max`、payload 总数正确且现有 `audit-paging.test.ts` 保持绿。 | **接受最小修法**。live-coalesced 计数/首末时间不丢失；与现有 appendCoalesced 语义一致；旧测试与新加权测试全绿。 |
| **V4-B3** | `registerSecretWithJournal` 在 pending 期间每次重试（5 分钟刷新/周期 scheduler）都再次冻结当前段+写 journal/registry，而 journal 未清/lease 暂停删除 oldest，会不断新增历史段突破 `MAX_LOG_SEGMENTS=5`；恢复后也无补齐裁剪定义，§8.2“总段数≤5”与机制矛盾 | P0-5 §2/§3/§4 与 P0-2：①`registerSecretWithJournal` 幂等：若已有 pending journal/in-flight scrub 且本次 texts 模式已被现有 registry/pending 覆盖（无新 patterns/characters/physicalNewline、无新 session 操作），直接返回 `{ok:true,pending:['logger']}`，**不重复写 journal/registry、不重复冻结当前段**；有新模式时只合并/journal+registry 一次，按 generation **每代最多冻结一次当前段**（当前段空则不冻结），并记录 pendingSet 指纹/in-flight singleflight；`storeKey`/周期重试检测 `Logger.hasPendingScrub()` 单飞，不重复触发；②段上限与裁剪：正常路径硬上限 ≤5（active+历史/冻结总段）；遇到 journal 未清/损坏/迁移未完成/段 lease 时暂停删 oldest，但**最多允许溢出 1 段（总 ≤6）**，且溢出期间禁止继续 freeze/rotate 新段（只向当前段追加，超 MAX_LOG_BYTES 也继续追加并可见告警）；journal 清空/scrub 完成/lease 释放后立即同步 `pruneToCap()` 按统一 old→new 删到 ≤5；③`Logger.export` 不无限等待后台 scrub：在同步临界区取一致段列表并用 live/safe snapshot 读取（pending 正常时读安全；journalCorrupt 按 §3.0 阻断），若有界等待超时走可见错误；④测试：pending 期间多次 5 分钟刷新/重试+持续 log，断言冻结/历史段数有界（正常≤5、异常最多溢出1段）、恢复后 `pruneToCap` 自动 ≤5、无日志行丢失且同 secret 无重复持久化/冻结。 | **接受最小修法**。pending 重试不重复冻结/不破上限；异常态有界（≤6）+恢复裁剪回≤5；导出不挂死；与 I18/I25/§8.2 一致。 |
| **V4-B4** | 若 journal 写成功但 registry 未持久化/崩溃，新 secret 的 `pendingPatterns/pendingCharacters/pendingPhysicalNewline` 只存损坏 journal；重启后内存 pending 为空，`safeSnapshot` 仅旧 registry/DB，不含该模式，读路径仍“安全”输出明文；`confirmCorrupt` 仅提示 session 删除丢失 | §3.0/P0-7/P0-5 重写 pending 冗余持久化与未知 pending fail-closed：新增 registry-adjacent pending marker `*.scrub-pending.marker` + sidecar `*.scrub-pending.json` + 上一代备份 `*.scrub-pending.prev.json`（0600/普通单链接，拒绝 symlink/硬链接，原子 temp+rename），写序固定 **完整 pending sidecar（含 pendingPatterns/Characters/physicalNewline/operations/sessionIdHashes/generation）→ marker → journal → registry**；读/refresh 合并所有有效副本（journal ∪ pending sidecar ∪ prev ∪ 内存 pending，按并集+max generation）；若至少一个完整有效副本存在，safeSnapshot 含全部 pending 模式可继续读脱敏；若**所有 pending 副本均损坏/缺失但存在任何 pending 文件/标记，或有效副本 generation < marker.generation（pendingUnknown=true）**，读路径不得宣称安全：进入保守 fail-closed—`Logger.log` 仅写无敏感 ctx 最小安全占位+onWriteError/stderr 报警（consoleEcho 也抑制原始 msg/ctx），`ErrorStore.list*/listPage/listReadOnly`、`AuditStore.query/mapRow` 阻断并返回/抛结构化 `PRIVACY_PENDING_UNKNOWN`（不返回明文、不清 journal），`export/archive/register/redactSession/recover` 同样阻断；仅显式 `recoverPendingScrub({confirmCorrupt:true})` 隔离所有损坏副本为 `.corrupt-<ts>`、记录“丢失 pending patterns 与 pending session 删除”警告、全段清洗后才清阻断并重建；新增场景测试：journal 写后 registry 失败+journal 损坏但 pending sidecar 有效→读仍脱敏；所有副本损坏→读阻断/安全占位/不泄明文；显式恢复后 raw 清洗无明文并记 lost pending patterns 警告。 | **接受最小修法（并加强）**。pending 模式不只存一个可损坏 journal；单副本损坏仍可脱敏，全部损坏则保守 fail-closed 阻断输出而非错误放行；confirmCorrupt 显式确认并记录 patterns/session 两类丢失警告；registry 损坏仍按 I3 抛错。 |

---

## 0.3 v3 审核闭合表（V3-B1..V3-B4，保留）

| 审核条 | 根因/物证 | v4 改动章节与闭合方式 | 为什么闭合 / 是否接受最小修法 |
|---|---|---|---|
| **V3-B1** | `electron-builder.config.mjs:31-48` 的 `extraResources` 只复制 archive/checksums，未复制源仓库存在的 `runtime/document-parse/modules.json`；v3 让打包态 catalog 读 `resources/runtime/document-parse/modules.json`，打包后 `loadModulesCatalog` 读失败 catch 返回 `[]`，列表/下载/导入失效 | P0-3 V2-B3 补充打包清单：`electron-builder.config.mjs` 的 `extraResources` **新增** `{from:'runtime/document-parse/modules.json', to:'runtime/document-parse/modules.json'}`（v4 审核发现 README/licenses 未实际列入 extraResources，已由 v5 V4-B1 补齐）；`prune-packaged-artifacts.mjs` 保留清单明确包含 `modules.json`/`checksums.json`/README/licenses，不得按 `*.json` 误删；packaged smoke 断言 `defaultModulesCatalogPath()` 指向 packaged resources 且可解析出 baseline/seal/formula/chart、`listDocumentParseModules` 未解压不误报已装、下载/导入手动路径能找到 catalog。 | **接受最小修法**。打包态 catalog 有文件可读；只增 extraResources 不改其他打包语义/许可；prune 不误删运行必需 JSON。 |
| **V3-B2** | P1-4 `compactReadHistory` primary 路径写 `progress(day,'done')` 但 progress 表 schema 只在 fallback 分支定义，primary 会 `no such table`；确定性聚合 id 的 `ON CONFLICT DO UPDATE` 可能用新子集覆盖旧 `eventCount/firstTs` 丢事件；fallback Stage A 半崩溃未定义清 stage/reset；aggregate 前缀可能与外部行冲突 | P1-4 §3 重写：`compactReadHistory` 入口统一 `ensureCoalesceTables()` 创建 `audit_coalesce_progress(day PRIMARY KEY, state, snapshot_upper, updated_at)` 与 `audit_coalesce_stage`/`audit_coalesce_stage_source`/`audit_coalesce_aggregate_ids`（主 audit DB，归档库忽略/不创建；`CREATE TABLE IF NOT EXISTS` 兼容旧库）primary/fallback 共用；确定性聚合行冲突改为**幂等合并语义**：已存在聚合行时按本次新原始行 delta 合并（`event_count=old+new`、`first_ts=min`、`ts=max`、`actor=max`、payloadSummary 按合并后总数重写；绝不覆盖减计数），重复事务不重复累加（源行与 stage_source 在同一事务删除）；用 `audit_coalesce_aggregate_ids` 跟踪生成 id，若 id 被非跟踪外部行占用则 fail-safe 选备用确定 id 或拒绝迁移该组，不覆盖外部行；fallback 每日先在同事务清空该日 stage/stage_source 并写 progress(day,'staging',snapshot_upper)（仅完成全部 chunk 才标 staged），崩溃从未完成日重新快照，Stage B 按 source_id 分批精确删除；明确迁移/清理顺序与 `audit.coalesced` 崩溃语义；新增已有聚合+新同组原始行、迁移标记失败重试、Stage A 半崩溃重启、progress 表旧库升级、并发 append 不丢事件、二次运行不二次聚合测试。 | **接受最小修法**。primary 不再缺表；聚合计数不丢失/不覆盖/不重复；fallback 半崩溃可重置重试；id 冲突 fail-safe；所有精确删除不删并发新事件。 |
| **V3-B3** | 生产 `onSecret` 调 `Logger.registerSecret` 仍同步全段重写，P0-5 仅启动/直接调用有后台冻结清洗，与 P0-2“日志回填可后台”/I16 矛盾；`sparkii.log.freeze-<seq>` 未纳入 `.1..4` 统一排序/最多 5 段上限/轮转淘汰/export 旧→新顺序 | P0-5 §2/§4 增加生产异步入口 `Logger.registerSecretWithJournal(texts): {ok,pending?,failed?}`：同步临界区写 journal+合并 live pending+持久化 registry，并立即冻结当前段到统一历史段队列，后台 scheduler 分块清洗冻结段；保留同步 `registerSecret` 仅直接测试/兼容；`runtime.ts` 生产 onSecret 改调异步入口，返回 pending 不阻塞平台 5 分钟刷新；**统一段模型**：所有历史段（旧 `.1..4` 启动时迁移映射+新冻结/轮转段 `sparkii.log.<seq>.jsonl`）由同一单调 seq 排序，`listLogFiles()` 返回统一 old→new，`MAX_LOG_SEGMENTS=5` 为含当前段+所有历史/冻结段的总上限；轮转/冻结创建新段时若超 5 段删除最旧，但 journal 未清/损坏/迁移未完成/段被 scrub lease 时暂停删除并记录溢出可见；export/迁移/清洗/轮转统一使用同一排序函数；补 freeze+旋转+多段 export 顺序/上限/journal 优先/并发测试。 | **接受最小修法（并细化）**。生产新 secret 只做同步轻量登记/冻结+后台分块清洗，主线程每块 <100ms、平台刷新 <500ms；冻结段与历史段统一排序与 5 段总上限，日志目录有界、导出顺序确定；同步直调 API 兼容现有测试。 |
| **V3-B4** | v3 §3.0 称损坏 journal 时“读仍用已知 snapshot 脱敏但 `export/register/redactSession/recover/archive` 阻断”，而 P0-7 §2 称 `refresh()` 损坏 journal 抛错；Logger.log/ErrorStore.listPage/AuditStore.query 都走 refresh/live snapshot，抛错会造成正常日志/查询异常或丢行，不抛又可能被误当已恢复 | 明确拆分“**读快照**”与“**恢复/变更操作**”：`PrivacyRedactions.refresh()`/读路径对 **registry** 损坏仍按既有 I3 抛错（保留 `privacy-redactions.test.ts` symlink/删除/初始化标记 fail-closed），但对 **sidecar journal 损坏**不抛错：构建 `refreshResult={snapshot(safe=有效 registry/DB + 已知内存 pending), journalCorrupt:true}`，返回/缓存 last-known safe snapshot，保留并绝不修改/覆盖/清理损坏 journal，触发一次 `onWriteError`/结构化报警/error-store；`Logger.log`、`ErrorStore.listPage/listReadOnly`、`AuditStore.query/mapRow` 读路径继续用 safe snapshot 脱敏成功且不清理 journal；`Logger.export`、`AuditStore.exportJsonl`、`AuditStore.archive`、`recoverPendingScrub`、`registerSecret`、`redactSession`、启动迁移在 `journalCorrupt` 时阻断并抛出/返回结构化错误（不得假装完成/不写 state/不删段）；`Logger.log` 若连 safe snapshot（registry 也不可用）都无法构建时不得静默丢行：捕获后调用 `onWriteError`/stderr 并写入无敏感 ctx 的最小安全 JSONL 占位（error 级别必可见），不输出原始明文；显式恢复 API `recoverPendingScrub({confirmCorrupt:true})` 才可复制隔离 `.corrupt-<ts>`（保留原证据）、执行全段清洗并记录丢失 pending session 删除警告后清阻断；新增损坏 journal 读可用/写阻断/日志不丢/导出阻断/显式恢复测试。 | **接受最小修法**。读路径不会因 journal 损坏抛错/丢日志；写/恢复/导出/归档 fail-closed 且不覆盖证据；registry 级损坏仍沿用既有 fail-closed 抛错；语义不再自相矛盾。 |

---

## 0.4 v2 审核闭合表（V2-B1..V2-B9，保留）

| 审核条 | 根因/物证 | v3 改动章节与闭合方式 | 为什么闭合 / 是否接受最小修法 |
|---|---|---|---|
| **V2-B1** | §3.0 与 P0-7 refresh/内存快照语义矛盾；journal 已写但 registry 落盘失败时 live snapshot 无 pending 模式；AuditStore 不合并 journal pending；损坏 journal 被“修复”丢失 sessionIdHashes（`privacy-redactions.ts:67-97,114-151`；`audit.ts:392-400`；`error-store.ts:106-124,158-159`；`logger.ts:208-225`） | 重写 §3.0 live snapshot 不变量（persisted registry/DB ∪ 有效 journal pending ∪ 进程内 pending）；明确“journal 原子写入成功 → **先合并进所有 store 的 live snapshot/pending** → 再持久化 registry/回填 → 成功清 pending/journal → 写 state”；registry 写失败保留内存 pending+journal 继续脱敏/阻断；AuditStore `pendingPatterns` 纳入 `loadPatterns/redactions/mapRow/query/exportJsonl`；损坏 journal fail-closed（保留证据、不覆盖、阻断操作/导出并报告，需显式恢复确认）；新增失败/损坏测试。 | **接受最小修法**。消除矛盾：任何时刻输出用的 live snapshot 都是“磁盘已登记 ∪ journal 已写 pending ∪ 进程内 pending”的并集；journal 损坏不得当无 pending，不得丢 sessionIdHashes。 |
| **V2-B2** | P0-5 统一跳过条件把 `redactSession` 也按 pattern 未变跳过；恢复过滤顺序未固定，若先 redactLine 则原 sessionId 变 marker 无法匹配 hash（`logger.ts:183-199`） | 拆分跳过条件：`registerSecret` 才可按“模式/物理换行未变 + 无 journal + marker匹配”跳过；`redactSession` 必须总是写 sessions 操作 journal 并执行过滤（即使 texts=[] 或模式未变）；定义过滤顺序：解析原始 JSON 行 → 读取原始 `entry.ctx?.sessionId` → 与 journal `sessionIdHashes`（含 raw/JSON 转义/当时脱敏形态哈希）匹配并删除行 → 剩余行再 `redactLine`；补同 texts 删不同会话、texts=[]、sessionId 含已登记 secret 的恢复测试。 | **接受最小修法**。会话删除不再可能因 pattern 未变被跳过；原始 sessionId 在脱敏前比较，兼容已脱敏形态的哈希记录；恢复可完成此前已请求的会话删除。 |
| **V2-B3** | 按需 `ensureDocumentParse` 在打包态找不到 `resources/runtime/document-parse` archive：`document-read.ts:543,420` 默认不传 resourcesPath，`document-parse-layout.ts:52-58,68-84` 候选在开发/打包路径不一致，找不到时静默 return，新装文档解析永久 NOT_READY | P0-3 §2 明确 `documentParseArchivePath/documentParseChecksumsPath/ensureDocumentParse` 默认 resourcesPath 解析：显式参数 > `env.SPARKII_RESOURCES_PATH` > `process.resourcesPath`（Node 单测无值时走仓库候选）；`document-read` 默认 ensure、`document-parse-modules` 列表/下载/导入、IPC 文档模块 handler 显式传 `{ resourcesPath: process.resourcesPath }`；modules catalog 路径同步支持 resourcesPath；新增打包态隔离首启 E2E（空 runtime → document.read/模块下载前触发 SHA-256+解压+READY）与 override/单测分支。 | **接受最小修法**。打包版按需解压重新可达；不改变 checksum/7z/错误码语义；开发/单测/环境变量 override 仍可用。 |
| **V2-B4** | P1-4 `compactReadHistory` 两阶段若按日期/action 批量删除，会删除 Stage A 之后并发新追加的读事件；聚合行 action 不变若 progress 丢失可能二次聚合（`audit.ts:912-962`；`audit-paging.test.ts:151-178`） | 重写 P1-4 §3：优先**按日单个短事务**（事务内无 await）：重读当天原始行（排除确定性聚合 id/已进度日）→ 插入确定性 id 聚合行（ON CONFLICT 幂等）→ 仅按本事务选出的精确原始 row id 删除 → 标记该日 done → 提交 → 日间 `await yieldToMain`；并发 append 在事务后/其他日保持原样不丢；若 T0 单日 >100ms 才启用 fallback：`audit_coalesce_stage_source(day,source_id)` 精确 id 集合 + stage 聚合，Stage B 只删 staged source_id，新行保留；明确 progress/stage/source 表 schema、清理、迁移标记与重启恢复，排除确定性聚合 id 防二次聚合；新增并发 append/中断重试/二次运行测试。 | **接受最小修法**。删除只按精确 row id，不删除并发新事件；中断重试/二次运行幂等且不二次聚合；按日短事务无 await 保持原子性。 |
| **V2-B5** | P1-4 `findSimilarPairs` 用原始长度差预过滤不是 `trigramSimilarity≥0.85` 必要条件；`trigramSimilarity` 先去空白+小写再算字符三元组 Jaccard（`ops.ts:89-102`），含空格/大小写/短串反例会被误丢 | 重写 P1-4 §5：移除原始长度公式；按 `trigramSimilarity` 完全相同归一化与 gram 集算法缓存每个 row 的 gram 集；过滤必要条件改为 `min(|A|,|B|)/max(|A|,|B|) >= 0.85`（J=inter/union≤min/max；短串/空串 `out.add(normalized)` 同样成立），再精确计算 `J=inter/union`（或调用原函数但使用缓存）；保持原始嵌套循环顺序/配对/PHASE_LIMIT 使输出序列逐项等价；加入空白/大小写/短串反例与随机属性测试。 | **接受最小修法**。不再漏任何 ≥0.85 pair；顺序等价；不改变合并提案语义与阈值。 |
| **V2-B6** | P1-1/P1-2 主进程 chunk 拆分后，chunk 内 `__dirname`/`import.meta.url` 相对路径层级变深；文档模块 catalog/archive、watchdog 候选、runtime 入口、index 资源/preload、updater-adapter createRequire 可能路径错位（`document-parse-modules.ts:43-45`、`document-parse-layout.ts:52-58`、`update/installer.ts:610-625`、`runtime.ts:80,249-252`、`index.ts:28,65-66,281,335,404,434`、`update/updater-adapter.ts:375`） | 新增 path-sensitive 审计清单（`rg "__dirname|import\\.meta\\.url"`）；明确这些模块**不得进入动态 chunk**：`index.ts`、`runtime.ts`、`document-parse-layout.ts`、`document-parse-modules.ts`、`update/installer.ts`、`update/updater-adapter.ts` 保持静态入口 chunk；同时为文档模块/update 路径引入稳定基准（`resolveMainDir()/process.resourcesPath/SPARKII_RESOURCES_PATH`，入口计算注入/函数参数），`document-parse-modules` 的 catalog 也走 resourcesPath；`build-main` metafile guard 断言 chunk 不含 path-sensitive 模块，packaged smoke 断言 catalog/watchdog/runtime/preload/agents/dist 路径解析。 | **接受最小修法**。chunk 化不再改变相对路径语义；动态拆分的域模块限于确认无路径依赖者；打包/开发路径 smoke 覆盖。 |
| **V2-B7** | P0-1/P0-5 后台日志清洗/迁移与同步 `log()`/轮转/并发 registerSession 缺少串行化，旧内容 rename 覆盖会丢清洗期间新追加行；固定 `.redact.tmp` 与 journal 并发写冲突；若保持同步大重写又违反 I16 <100ms | P0-5 新增 Logger 串行化与分段冻结设计：同步互斥临界区保护 append/轮转/journal 合并；长清洗只处理**冻结历史段**（先把当前段原子冻结轮转，新建当前段继续追加；仅处理冻结段），每段异步分块+让出，唯一随机 temp 文件名，rename 前校验源段身份/size/mtime 未变否则重读；`log()` 保持同步快路径，写入当前段并立即用含 pending 的 live snapshot/待删 sessionId 哈希过滤；直接同步方法 `registerSecret/redactSession/redactMemoryPromptLogs` 保留同步语义（兼容 logger tests/memory regression），启动后台调用改用 `scheduleMemoryPromptLogCleanup()` 且构造器先做同步可失败校验；journal 更新为同 tick 读-合并-原子写，单飞清洗 + generation 检测重入；新增各 yield 点并发 log/register/rotate 测试无丢行、无 journal 丢操作、无 temp 冲突。 | **接受最小修法**。冻结段保证清洗期间新日志写入另一个当前段不丢失；同步方法与后台清洗通过同步互斥/冻结隔离；journal 合并不丢操作；每块 <100ms 同时迁移不阻塞。 |
| **V2-B8** | P0-7/P1-4 `archive()` 前置条件把“无 marker”无条件算 pending；空 registry 新库也会阻断归档且打破现有 archive 测试（`audit-paging.test.ts:181-215`、`audit-migration.test.ts:125-165`）；若为绕过写空 marker 会掩盖 registry 丢失异常 | 明确两个独立谓词：`registryHasPatterns`（registry patterns/characters/physicalNewline 非空；Audit 同时检查 DB `audit_redactions`/`audit_redaction_characters` 行；Logger/Error 保持 `.initialized` 检测）与 `needsPrivacyMigration = registryHasPatterns && (journalExists || !completionMarkerMatches)`；`archive()` 仅阻断于 `hasPendingBackfill() || needsPrivacyMigration()`；空 registry 不要求 marker、正常归档；registry 有 patterns 无 marker 阻断并触发迁移；registry 文件缺失但 `.initialized` 存在按现有 `PrivacyRedactions` 抛错 fail-closed；新增三组测试。 | **接受最小修法**。干净库不再被误阻断；有空/有登记/异常缺失三类语义明确且 fail-closed，不破坏现有归档测试与 I3。 |
| **V2-B9** | P0-7 ErrorStore 读路径 redact `id` 后 `clearOne(id)` 仍 `DELETE WHERE id=redact(id)` 匹配不到原 id 行；`messageTemplate` 读映射未保持 `normalizeMessageTemplate`（`error-store.ts:106-124,369-371,385-395`；`ipc.ts:7116`；`App.tsx:149-162`） | P0-7 §4 明确读映射对展示字段：`messageTemplate` 必须 `normalizeMessageTemplate(redactWithSnapshot(row.message_template))`（与 `redactTexts` 一致）、`message/source/id/lastTraceId` 相同 snapshot 脱敏、聚合字段不改；`clearOne(id)` 改为事务内扫描 `SELECT id FROM error_events`，删除 raw id === 传入值 或 `redactWithSnapshot(rawId) === 传入值` 的全部匹配行（支持 pending/已脱敏 id/直接 raw id）；测试 pending 状态下 listPage 无明文、用返回 id 删除成功、回填后行为一致、raw id 直删兼容；`upsert` 返回也走同一 live 映射。 | **接受最小修法**。pending/回填失败期清除单条真实有效；messageTemplate 规范化与回填后一致；既有 raw id API 兼容；读输出仍无明文。 |

**两个 v2 非阻塞取舍（审核已接受，v3 纳入附加约束）**：
1. **P0-6 `deferEvents?: boolean`**：接受。v3 §4 P0-6 明确：`deferEvents` 缺省/false 时行为与返回字段逐字不变（现有直接调用测试 `radar-p1-4-annotations-main.test.ts:1019` 保持）；`deferEvents:true` 返回事件数组浅拷贝且不改变 `RadarDeltaPageResult` 其他字段；coordinator 正常路径事件顺序与旧实现逐条一致，账号/epoch 切换丢弃剩余旧事件；`emitPageEvents` 必须在 drain 完成前 await 或在 abort 清理，不留下未处理 Promise；token 已在最后一页事务提交，事件因 epoch 切换丢弃不回滚 token（旧账号数据不可见，测试断言无旧事件且旧 token 不污染新账号）；硬阈值 100 条单页 <50ms 必须阻断合并。
2. **P1-3 ContractSurface 同步包装 + 懒加载测试等待**：接受。v3 §5 P1-3 明确：测试必须等待真实 legacy 内容并保留全部既有断言（不能只等 fallback 消失/空 DOM）；补 ErrorBoundary 懒加载失败态测试与旧会话 `contract-ui-regression` 夹具；metafile/Vite manifest 断言主 chunk 不含 `LegacySurface.tsx`；若等待改造成本高，接受备选“测试前预加载 LegacySurface helper”，但不得删除懒加载；`generate-surface-bindings.mjs` 生成入口仍静态导入 `ContractAgentSurface`，仅 `LazyLegacy` 动态 import `LegacySurface`。

---

## 0.5 v1 审核闭合表（B1..B12，保留）

| B | 改了设计稿哪一节/怎么改 | 为什么闭合 / 是否接受最小修法 |
|---|---|---|
| **B1** | §3 P0-7“持久化 pending/backfill 状态”、§3 P0-5“journal/标记”、§3 P0-2“失败重试与 pending”、§7 I1/I4/I19 | **接受最小修法**。每个 store 用**独立 sidecar journal/state 文件**（不改 `privacy-redactions.json` 既有键集合，遵守 `privacy-redactions.test.ts:25-31`）；登记前先写 journal（只存 hashed patterns/characters 与 sessionId 哈希，不存明文 secret），回填 + checkpoint/VACUUM/重写校验全部成功后才清 journal/写完成标记；跳过条件严格为 `!patternsChanged && !physicalNewlineChanged && !pendingBackfill && 完成标记匹配`；失败保留 journal 并置 pending/阻断，同进程/重启/下一次入口都重试；`AuditStore.archive` 在 pending 未清时拒绝归档，避免把明文行搬入归档库。 |
| **B2** | §3 P0-1“一次性升级迁移标记”、§3 P0-5“scrub-state”、§3 P0-7“旧库/旧日志迁移”、§8.2 验收 | **接受最小修法**。日志增加一次性/按 registry 指纹校验的完成标记 `logs/.scrub-state.json`（存 registry 内容指纹而非明文）；升级后 marker 缺失或指纹不匹配 → 对全部保留段做一次受控批量清洗（有变化才重写，无变化仍写 marker）；Audit/Error 旧 registry 无完成标记按“一次全量回填”处理（Audit 后台协作式 + 归档阻断，Error 同步完成 + 读路径实时脱敏）；旧版本 0.2.4 无标记场景被覆盖。 |
| **B3** | §3 P0-7“ErrorStore 读路径事实与修法”、§5 P1-4“ErrorStore 保持同步”、§6 影响表、§8.2 测试 | **接受最小修法**。明确 `error-store.ts:106-125,302-365` 读路径当前**不做实时脱敏**；v2 取消 `ErrorStore` 异步分片回填，`redactTexts` 保持同步 + pending journal fail-closed；同时新增读路径实时 snapshot 脱敏（`toEvent/mapRows/list/listPage/listReadOnly` 的展示字段）作为 pending/失败/回填期间的纵深防御，并加入读路径否定式测试。 |
| **B4** | §3 P0-2“分离 registered 与 persisted 状态”、§8.2 平台回归 | **接受最小修法**。`PlatformLlmController` 分别跟踪 `registeredKey/owner`（`onSecret` 全部 store 成功才置位）与 `persistedKey/owner`（`secrets.set(KEY)` 与 `secrets.set(OWNER)` 都成功才置位）；`registerSecret` 仅在 registered 匹配时跳过，`secrets.set` 仅在 persisted 匹配时跳过；任一失败保留不匹配状态，下次 5 分钟刷新/重试会重新尝试；`readStoredKey` 只有本次进程已成功登记才跳过登记。补“首次 set 失败 → 第二次重试成功”和半写（KEY 成功 OWNER 失败）测试。 |
| **B5** | §4 P0-4 全面改写、§1 批次文件表、§8.3 验收、§3 B12 | **接受最小修法（移除安全 memo）**。取消 `verified-artifacts.ts`/size+mtime 跳过 SHA-512；每次 `startupScan` 都完整校验字节（后台 + 流式分片/必要时 worker，主线程 lag <100ms）；扫描完成前不放行 `readyToInstall`（IPC `whenReady` 门）；`runInstallTransaction` 安装前仍无条件重验；增加“同大小字节篡改并恢复 mtime”测试，断言仍被启动扫描/安装前检出 `ARTIFACT_INVALID`、删除坏包并写 `update.verify-failed` 审计。 |
| **B6** | §4 P0-3“动态 shell 就绪谓词与全部消费点”、§5 P1-3、§8.3 测试、§10 待确认点 | **接受最小修法**。`allowShellExecution` 改为 `boolean \| (() => boolean)`，`RuntimeActionRouter` 每次请求求值；`hostShellReport` 改为 live getter/原地更新；消费点 `ipc.ts:905,969,1082` 及 `runtime.ts:652,675,684-693` 全部统一动态就绪；同步更新 `test/legacy-shell-retirement.test.ts:68` 的正则断言为“动态就绪门存在且不依赖 AppContainer”，保留原意；补“无 runtime 启动 assemble → 拒绝 process.exec → 解压完成后同进程成功”测试。 |
| **B7** | §3 P0-5“完整 dirty journal 与恢复语义”、§7 I4/I18 | **接受最小修法**。journal 按操作记录 `{pendingPatterns? pendingCharacters? pendingPhysicalNewline? sessionIdHashes[], operations[]}`（不存明文 secret/原始 sessionId）；`registerSecret`/`redactSession` 入口先检查并重试 journal；journal 写入失败在修改 registry/日志前抛错 fail-closed；恢复时对所有保留段同时执行 secret 重写 + 待删 sessionId 行删除；轮转在 journal 未清时不得删除 oldest 段；日志写入 live 过滤带 pending sessionIdHash 的行；补“登记+会话删除中途崩溃 → 重启全段清理成功”测试。 |
| **B8** | §5 P1-4“归档幂等写入/单写者锁/验证后再删主库”、§8.4 测试 | **接受最小修法**。归档写入改幂等 upsert（`ON CONFLICT(id) DO UPDATE` 或 `INSERT OR REPLACE` + 全字段一致），保留“全部归档文件写入并逐月校验全部 doomed 行存在后，再删主库”；按归档库路径加进程内单写者锁（重入等待/拒绝）；新增“写一半抛错 → 主库完整 → 重试成功且归档每个 id 恰好一份/无 `SQLITE_CONSTRAINT`”失败注入测试。 |
| **B9** | §4 P0-6 全面改写、§8.3 雷达验收 | **接受最小修法**。T0 先跑 100 条真实结构 delta 基线；DB 依赖决策（tombstone/revision/generation/removed/token 提交）全部保留在事务内，只有纯字段规范化可事务前；事件发送改为 `deferEvents` 路由：默认调用保持旧同步行为（测试/兼容），coordinator 使用延迟队列按 ≤20 条/批、保持 schema/顺序、每批前检查 `isCurrent()`/account epoch，过期丢弃；页间任何 `await yield` 后必须 `isCurrent()` 再继续；验收改为**单一硬阈值**：100 条单页 apply（含事件派发路径）最大主线程同步块 <50ms、1000 条总 delta max event-loop lag <100ms，不达标不合并，需继续优化（Prepared/批量语句/降 limit 等），禁止放宽阈值。 |
| **B10** | §5 P1-1“构建侧改造”、§5 P1-2“按需 chunk 依赖构建”、§8.4 | **接受最小修法**。明确改造 `build-main.mjs`：主进程用 `outdir:'dist-electron/main'` + `splitting:true` + `chunkNames:'chunks/[name]-[hash]'` + `entryNames:'index'` + `metafile`，本地动态 import 才产出独立 chunk；`preload` 保持 CJS 单文件；保留 `pdfjs-dist` external 并在 packaged asar 验证其解析；新增“本地动态 import 不产生 chunk 即测试失败”的否证；`pi-runtime` 单入口方案同步更新 `resolvePiRuntimeEntry`/`transports`/`smoke-pi-runtime-bundle.mjs` 并处理 utility `MessageEvent.data` 与 fork 直接 message 差异。 |
| **B11** | §5 P1-3“LegacySurface 双引用懒加载与同步导出兼容”、§8.4、§10 | **接受最小修法**。`index.tsx:6,32` 与 `components/LegacyView.tsx:2` 都不得静态 import `LegacySurface.tsx`；新增 `LazyLegacy` 入口用 `React.lazy(() => import('./LegacySurface.js'))` + Suspense/ErrorBoundary；保留同步 `ContractSurface` named export 为同步包装组件（内部渲染 lazy + Suspense），`ContractAgentSurface` 旧会话分支同包装；`contract-surface.test.tsx` 改为等待懒加载完成（所有既有断言/功能保留）；验收 metafile 主 chunk 不含 LegacySurface，旧会话夹具/contract-surface 测试全绿。 |
| **B12** | §3 P0-2 否定式断言、§3 P0-7 否定式断言、§4 P0-4/P0-6、§8.2/8.3 | **全部改单一且可证伪**：①P0-2 改为“旧内容前缀/inode 不变、无 rewrite 临时文件、仅新增预期 `platform_request`/`platform_llm_config_loaded` 行、`secrets.set` 首次 KEY+OWNER 共 2 次后续 0 次”；②P0-7 区分批量 API（`withSnapshot`/批量方法 spy 断言每批 O(1) 次 refresh）与兼容单次 `redact/contains/size/usesCharacter/marker`（允许入口 fail-closed refresh，symlink/删除 registry 旧测试仍须抛错）；③P0-4 改硬阈值且移除 memo 析取；④P0-6 改硬阈值并补 100 条单页 + 1000 条总 delta max lag 与 `isCurrent` 测试；⑤所有“或记录目标”改为单一阈值或阻断项。 |

> 未拒绝任何 B 条；非阻塞建议的采纳情况见各节“v2 同步处理”与 §11。仍留给架构师确认的是 2 个实现取舍（非 BLOCK 分歧）：P0-6 新增 `deferEvents?:boolean` 默认向后兼容的事件路由；P1-3 懒加载后 `contract-surface.test.tsx` 需等待 Suspense（功能断言不变）。

---

## 1. 总览与分批

### 1.1 目标（对应摸底报告实测基线与 v2 修订）

| 场景 | 当前实测 | v2 目标 |
|---|---:|---:|
| 空数据 + 已解压 runtime 启动→窗口可见 | 6,274 ms | ≤ 7.5 s（不劣化） |
| 带 743 KB 真实日志副本热启动→窗口可见 | 56,151 ms | **≤ 8.5 s（基线 + 2 s）**，日志 mtime（迁移已完成时）不变 |
| 首次启动（无 runtime）：窗口/启动画面可见 | 95,042 ms 后才到 assemble 末尾 | **启动画面 ≤ 3 s 可见**；Portable Git/document-parse 后台/按需进行且可观测；`runtime/tools`（fd/rg）独立先复制 |
| 5 分钟平台刷新阻塞（`bootstrap`→`config_loaded` 空窗） | 33.9–65.0 s | **同 Key 刷新主线程阻塞 < 500 ms**；无整日志/全表回写 |
| 同 Key 重复登记日志 `Logger.registerSecret` | 2,953 行/633 KB：39,574 ms；3,387 行/743 KB：53,841 ms | **< 10 ms（幂等零额外工作）** |
| `AuditStore.redactTexts` 同模式重复调用（29,738 行） | 16,106 ms | **< 10 ms**；新模式回填主线程单次阻塞 ≤100 ms（协作式完成） |
| `Logger.redactMemoryPromptLogs` 启动清理（743 KB） | 48,267 ms | 无待清理/无迁移时 **< 50 ms 且不改写日志**；升级一次性迁移 ≤ 2 s（后台/首屏后） |
| `startupScan` pending 345 MB 安装包 | 窗口前每次 3,816 ms | 首屏后后台完整校验；主线程 event-loop lag <100 ms；窗口前不再 await；**不使用 size/mtime 跳过 SHA-512** |
| 15 分钟运行 event-loop lag | 每 300 s 对齐 30–60 s | 无 300 s 对齐尖峰；主线程单次硬上限 <100 ms（P0-A/P0-B 关键路径目标 <50 ms） |
| 安装包体积 | 911 MB 安装目录；app.asar 226 MB/15,730 文件 | `app.asar` ≤190 MB（较基线 −40 MB 以上）、文件数显著减少；pi-runtime 产物总大小 ≤18 MB（基线 31.1 MB）；主进程 bundle 支持真实独立 chunk |

### 1.2 批次划分与文件范围（v2）

| 批次 | 包含项 | 改动模块/文件（预估） | 依赖与合入边界 |
|---|---|---|---|
| **P0-A：脱敏/日志/周期卡死根治** | P0-1、P0-2、P0-5、P0-7 | `packages/approval/src/redaction-core.ts`（新）、`packages/approval/src/audit.ts`、`packages/approval/src/index.ts`、`apps/desktop/electron/main/privacy-redactions.ts`、`logger.ts`、`error-store.ts`、`chat-session-store.ts`、`platform-llm.ts`、`runtime.ts`（onSecret 接线 + `schedulePrivacyRecovery`）、`index.ts`（首屏后触发 privacy recovery）、`memory/service.ts`、对应 tests | **独立可合入**：不改启动阶段/窗口/更新扫描；消除最大卡死与启动日志重写；隐私核心高风险需逐条闭合 |
| **P0-B：启动解耦与周期任务减负** | P0-3、P0-4、P0-6 | `index.ts`、`runtime-provision.ts`、`document-parse-layout.ts`、`document-read.ts`、`document-parse-modules.ts`、`document-parse-supervisor.ts`（状态只读增强）、`runtime.ts`（动态 shell 就绪）、`security/runtime-action-router.ts`、`ipc.ts`（allowShell、diagnostics/direct runtime 状态、update ready 包装）、`update/local-artifacts.ts`、`update/downloader.ts`、`update/service.ts`、`update-bootstrap.ts`、`radar-sync-coordinator.ts`、`radar-lifecycle-service.ts`、`apps/desktop/public/boot.html`（新）、`test/legacy-shell-retirement.test.ts`、相关 tests | 可与 P0-A 独立合入，建议 A→B；**不存在 `update/verified-artifacts.ts`**（B5 已删除）；内部顺序 P0-3 → P0-4 → P0-6 |
| **P1：结构与体积瘦身** | P1-1..P1-5 | `electron-builder.config.mjs`、`scripts/build-main.mjs`、`scripts/smoke-pi-runtime-bundle.mjs`、`electron/pi-runtime/entry.ts`（新/合并）、`runtime.ts`（resolvePiRuntimeEntry）、`electron/main/ipc.ts` → `ipc/*`、`update/installer.ts`、`audit.ts`（归档/迁移）、`memory/consolidation.ts`、`knowledge-scrub.ts`、`agents/contract-review/surface/*`（LazyLegacy）、`packages/*/package.json`、`pnpm-lock.yaml`、打包后裁剪脚本（新）、相关 tests | 单批；内部顺序 P1-2 → P1-1 → P1-3 → P1-4 → P1-5；不改变 P0 外部契约 |

### 1.3 总原则

1. **隐私 fail-closed 优先于性能**：跳过/缓存/异步/轮转/迁移都必须可证明不泄露明文到任何磁盘、导出、日志、审计、错误中心、会话读取；证明不了一律保持同步或阻断。
2. **安全/契约语义冻结**：更新验签、STATE_TAMPERED、审计链、IPC 名/入参/错误码、key/账号代际绑定、数据格式/迁移兼容、当前版本 pending 包保留（`installer.ts:1369-1370` 等）不改。
3. **先取证再实施**：§2 的假设验证前置执行并记入基线；不得用未验证假设改安全/隐私逻辑。
4. **否定式测试可证伪**：不能出现与设计自身行为矛盾的断言或“或记录目标”析取阈值；删掉修复必须让断言失败。

---

## 2. 待验证假设的验证前置步骤（T0）

实施前在只读副本/隔离临时目录执行，产出 `docs/design/performance/2026-12-30-perf-baseline.md`（不写真实 owner data）。

| 假设 | 是否阻塞设计 | 最小验证步骤 | 结果不同时的设计调整 |
|---|---|---|---|
| H1 Defender 放大首启 | 否 | 临时目录开/关 Defender 排除分别测 Portable Git + document-parse 解压；记录 NSIS 全新安装到首屏时间 | 启动画面/后台进度更重要；不改解压/校验正确性 |
| H2 旧 data 目录叠加首启 | 否 | 真实 data 只读副本（不含/临时 keyring）测各阶段耗时、日志行数/审计行数 | 确认 P0-1/2/4 必做；旧 sessions/scrub 占比高则提前 P1-4 空闲调度 |
| H3 owner “10 分钟”体感 vs 5 分钟周期 | **是（验收口径）** | owner 日志统计 `platform_llm_config_loaded.tokenSource`（当前开发机 67/67 = api_key）与 bootstrap 周期（300.1s）；若为 `session` 则查 memory 10min/radar 600s/OS 扫描 | 若 owner 为 `session`，P0-2 仍对隐私/日志有益但不作为 owner 周期卡死唯一闭环，需追加 10 分钟来源修复后再关闭该项验收 |
| H4 微基准 vs Electron 差异 | 否 | 安装版隔离副本临时 `performance.now()` 打点（不改产品发布代码）测 `onSecret` 各步；生产观测以日志空窗为准 | 回归阈值用生产观测 + 同环境基准，不拿 Node 26 绝对值卡线 |
| H5 knowledge scrub 竞争 | 否 | 临时副本测 206 文件/36.3MB `sweep()` 耗时/最大阻塞/是否改写 | 若 >100ms 分段，P0-B 改为首屏后空闲调度 + 分片（纳入 P0-3 验收） |
| H6 MemoryService 其它同步 IO | 否 | 临时副本测 assemble 各子阶段；合成大 memory 测 truth-batch/store 构造 | 若 >1s 纳入 P0-B 后台/懒加载与 P1-4 |
| H7 渲染层大列表 | 否 | DevTools Performance 录 5 分钟 + `radar-cache-changed`/`platform-status` 计数 + Long Task | 显著则追加渲染侧节流（不混入 P0-A 隐私变更） |
| H8 STATE_TAMPERED | 否 | 读取真实 `update-state.json`/`errors.db` 最新记录；损坏副本验证现有行为 | P0-4 不改 STATE_TAMPERED/审计链；频繁出现单独立项 |
| H9 asar 冷读/AV | 否 | 冷启动计时 + ProcMon/Defender 事件记录读取；记录 asar 命中 | P1-1 目标按冷启动实测调整，不删功能依赖凑体积 |

---

## 3. P0-A 详细设计（P0-7 → P0-5 → P0-1 → P0-2）

### 3.0 P0-A 共享：持久化 pending/journal 与完成标记模型（闭合 B1/B2/B7）

为避免各 store 各写一套且不改既有 registry 文件格式，引入 **sidecar（旁路）文件模型**（所有文件 0600、atomic temp+rename、拒绝 symlink/硬链接/非普通文件）：

| store | 既有 registry（格式不动） | pending journal | 完成/迁移标记 | 未完成时的阻断语义 |
|---|---|---|---|---|
| Logger | `logs/privacy-redactions.json`（键严格为 `characters,patterns,physicalNewline,version`，`privacy-redactions.test.ts:25-31` 断言） | **冗余 pending 存储（V4-B4/V5-B1/B2）**：`logs/.scrub-pending.marker`（≤128B `{v:1,generation,freezeCount}`）+ `logs/.scrub-pending.json`（主 complete pending：`{v:1, generation, freezeCount, operations:['secrets','sessions','migration'], pendingPatterns:[{hash,length}], pendingCharacters:[hash], pendingPhysicalNewline:boolean, sessionIdHashes:[...], startedAt}`，无明文/无原始 sessionId）+ `logs/.scrub-journal.json`（同结构镜像，后写）+ `logs/.scrub-pending.prev.json`（上一代有效备份）；登记写序：**pending sidecar → marker → journal → registry**；全部 0600/原子 temp+rename/拒 symlink 硬链接；**完成写序（V5-B1，先证明后删除）**：回填+输出校验成功 → 同步临界区确认当前 marker.generation===本次 G 且 fingerprint 未变 → 原子写 state（completedGeneration=G）+读回校验 → 删除 pending/journal/prev → 最后删 marker；state 写失败不删任何 pending 文件； | `logs/.scrub-state.json`：`{v:2, completedGeneration, registryFingerprint, completedAt, corruptRecovery?:boolean}`（旧 `{v:1}` 无 completedGeneration 按 0、corruptRecovery=false 读取，I10 兼容） | 读/refresh 先判**完成残留**（见下）：`fingerprint 匹配 && completedGeneration >= marker.generation && 无 generation > completedGeneration 的有效/待处理副本` → 普通幂等清理残余副本与 marker 后按无 pending 正常运行，**不进入 pendingUnknown**；否则合并有效副本（并集+max generation）；存在 `generation >= marker.generation` 的有效完整副本即可读脱敏；**marker 存在但无有效完整副本达到 marker.generation（且非完成残留），或存在 pending 文件但无任何有效完整副本（且非完成残留）→ `pendingUnknown=true` 保守 fail-closed**；写/export/archive/recover 在 journalCorrupt/pendingUnknown 时阻断 |
| AuditStore | `audit.db.privacy-redactions.json`（旧格式） + `audit_redactions`/`audit_redaction_characters` 表 | 同 Logger 冗余模型：`audit.db.scrub-pending.marker` + `audit.db.scrub-pending.json` + `audit.db.scrub-journal.json` + `audit.db.scrub-pending.prev.json` | `audit.db.scrub-state.json`：同 Logger `{v:2, completedGeneration, registryFingerprint, completedAt, corruptRecovery?}`（旧数据无 state 按未完成/迁移处理） | 查询 `mapRow/query` 实时用 live/safeSnapshot（含 pendingPatterns）；完成残留先幂等清理不进 pendingUnknown；`pendingUnknown` 时 `query/mapRow` 与 `append` 阻断抛 `PRIVACY_PENDING_UNKNOWN`（不返回明文、不落原始 payload、不清 journal）；`exportJsonl/archive` 仅在 pending/journalCorrupt/pendingUnknown/needsPrivacyMigration 阻断（空 registry 不算）；正常写操作继续实时脱敏 |
| ErrorStore | `errors.db.privacy-redactions.json`（旧格式） | `errors.db.scrub-pending.marker` + `errors.db.scrub-pending.json` + `errors.db.scrub-journal.json` + `errors.db.scrub-pending.prev.json` | `errors.db.scrub-state.json`：同 Logger v2 字段（含 completedGeneration/corruptRecovery） | `redactTexts` 保持同步；读/写用 live/safeSnapshot；完成残留先幂等清理不进 pendingUnknown；`pendingUnknown` 时 `list*/listPage/listReadOnly/upsert/recordError` 阻断抛 `PRIVACY_PENDING_UNKNOWN`（不落原始 message/payload、不清 journal）；journal 未清时下次操作/启动重试；失败抛错给调用方（runtime 收集 allOk=false） |
| ChatSessionStore | `sessions.db.privacy-redactions.json` | 不新增（隐私删除走既有 `MemoryService` pending journal；`safeRecord` 读路径实时脱敏） | 不需要（历史行读时脱敏，无派生表） | `registerRedactions` 持久化失败抛错；`privacyDelete` 保持同步 + 既有阻断；不重建第二套 journal |

**live/safe snapshot 单一不变量（V2-B1/V3-B4/V4-B4 闭合，所有 store 同源）**：
```
liveSnapshot = 持久化 registry（文件 + Audit DB 登记表并集）
             ∪ 有效 sidecar pending/journal/prev 副本的 pendingPatterns/pendingCharacters/pendingPhysicalNewline
             ∪ 本进程尚未落盘的 pending 集合
```
- **pending generation 全局严格单调分配（V6-B1）**：任何新 pending 写入前（`registerSecret`/`registerSecretWithJournal`/`redactSession`/启动迁移/`confirmCorrupt` 等产生新 pending 或完成态的写入，无论是否已有 marker/副本/旧完成 state），必须在同一同步临界区内计算 `G_new = max(state.completedGeneration ?? 0, marker.generation ?? 0, 所有有效/可解析 pending 副本（sidecar/journal/prev）的 generation, 0) + 1`（`nextGeneration()`；`confirmCorrupt` 写入的 `completedGeneration` 及旧 state 也纳入 max 来源），并把该 `G_new` 持久化到 sidecar→marker→journal；**绝不复用 `≤ state.completedGeneration` 的编号**。完成清理删除副本/marker 后，`state.completedGeneration` 仍保证下一代 `G_new > completedGeneration`；若 state 缺失/不可解析则从现存 marker/副本/prev 的 max 递增，且不做任何清理前不降级重算。并发新登记与完成清理都经同一同步临界区，一方读取/分配的是交错后的最新 `state.completedGeneration/marker.generation`；仅纯重试恢复既有 pending 本身不重新分配 generation；一旦发生新模式/session 操作需重写/合并 pending，仍必须按上式分配 `G_new > max(旧 state.completedGeneration, 现有 pending generation)`。
- 登记顺序固定为（V4-B4/V5-B1 冗余持久化）：**计算 pending 变化 → 按 `nextGeneration()` 分配 `G_new`（不得复用 ≤ completedGeneration）→ 原子写完整 pending sidecar `.scrub-pending.json`（失败即抛错，不改任何内存/文件）→ 原子写 pending marker（含 generation=G_new/freezeCount）→ 原子写镜像 `.scrub-journal.json` → 在同一同步临界区把 pending 合并进各 store live snapshot/pendingPatterns → 持久化 registry/DB 登记/回填 → 校验输出 →（同步临界区复核 marker.generation===G && fingerprint 未变）→ 原子写 state（completedGeneration=G）并读回校验 → 删 pending/journal/prev → 最后删 marker**。至少一个完整有效副本存在时，即使 registry 落盘失败/DB 回滚/进程崩溃/单个副本损坏，读/写均使用含全部 pending 模式的 liveSnapshot 脱敏；marker 存在但无任何有效完整副本时 fail-closed，**除非命中完成残留（state 证明且全部残骸均可解析为 ≤completedGeneration）**。
- `PrivacyRedactions` 内存快照 = 磁盘 registry snapshot ∪ 有效 pending 副本 ∪ 内存 pending（写入 sidecar 后即合并）；`refresh()`/`refreshResult()` 读取并校验 registry + 所有 pending 副本：**registry** 的 `.initialized`/symlink/损坏仍按 I3 抛错；pending 副本按“有效副本并集 + max generation”，只要存在至少一个完整有效副本就可用其构建 safeSnapshot（读路径不抛错、保留损坏副本不覆盖、报警一次）；若所有 pending 副本均无效但存在 pending 文件/标记，先按情形 A 检查完成残留；非完成残留才返回 `{pendingUnknown:true}` 走保守 fail-closed（见下）。
- `AuditStore`/`ErrorStore` 维护同源 `pendingPatterns/pendingCharacters/pendingPhysicalNewline`（来自所有有效 pending 副本 + 进程内未落盘集合）；`loadPatterns()/loadCharacters()/redactions()/mapRow()/query/list*()` 使用并集；DB 表/registry 落盘失败不清 pending。
- **pending 损坏分层（V3-B4 + V4-B4 闭合）**：
  - **情形 A（完成残留，V5-B1/V6-B1 保守化）**：读/refresh 在任何 pendingUnknown 判定前先枚举**所有**残余 pending 文件（marker、sidecar、journal、prev 及同前缀未知残骸）并逐个解析：`allResidualParseable` = 每一个文件均可解析且含有效数字 `generation ≤ state.completedGeneration`（不得把不可解析/缺 generation/未知 generation 当作无更高 gen），`maxEffectiveGen = max(存在 marker 的 generation, 有效副本 generation, 全部可解析残余文件 generation)`；仅当 `state` 可解析且 `state.registryFingerprint === 当前 registryFingerprint` 且 `state.completedGeneration >= maxEffectiveGen` 且 **`allResidualParseable`**（且无 generation > state.completedGeneration 的有效副本/marker/文件）时，才视为上次已完成清理的残留：`corruptRecovery !== true` 时幂等删除 generation ≤ completedGeneration 的残余 pending 副本与 marker（删除顺序仍为副本先、marker 后；已删空则继续），`corruptRecovery === true` 时把这些残余文件（含不可解析残骸）**rename/move 到 `.corrupt-<ts>/`** 保留证据、不静默删除；完成后按无 pending 正常运行，**不抛 pendingUnknown、不写安全占位、不丢行、不报 lost pending 警告**。**V6-B1 否定式条件**：若存在任一不可解析/损坏/未知 generation 的残余 pending 文件，`corruptRecovery !== true` 时**不得进入情形 A**，必须转情形 C `pendingUnknown=true` 保守 fail-closed 且不删除任何文件；`corruptRecovery === true` 时仅允许显式 quarantine 路径移入 `.corrupt-<ts>/` 保留证据（仍不静默清理）。清理/移动失败仅可见报警并在下次重试；若任何可解析残余文件 generation > completedGeneration 则不走完成残留，转普通 pending/情形 C。
  - **情形 B（有效副本）**：至少一个完整有效 pending 副本（primary sidecar/journal/prev 任一）且其 generation ≥ marker.generation（marker 缺失时取有效副本 max generation），且非完成残留 → 读路径用有效副本并集构建 safeSnapshot，返回 `{snapshot, journalCorrupt:true/pendingCopyCorrupt:true}`（取决于哪些副本坏）；`Logger.log`、`ErrorStore.listPage/listReadOnly`、`AuditStore.query/mapRow` 继续脱敏且不修改损坏文件；仍不覆盖/不清理损坏副本。
  - **情形 C（pendingUnknown，保守 fail-closed）**：存在 pending marker（`.scrub-pending.marker`）或任何 pending 文件（`.scrub-pending.json`/`.scrub-journal.json`/`.scrub-pending.prev.json` 任一存在/曾声明 pending），但无任何有效完整副本达到 marker.generation（含所有副本损坏/缺失，或仅剩较旧代 prev 而 marker 声明更新代），**且不满足完成残留（state 缺失/不匹配/落后，或存在任一不可解析/未知 generation 残余 pending 文件且 `corruptRecovery !== true`）** → `pendingUnknown=true`，不得宣称 safeSnapshot 安全：`Logger.log` 仅写无敏感 ctx 的最小安全 JSONL 占位（error 级别可见，consoleEcho 也抑制原始 msg/ctx）+ `onWriteError`/stderr 报警；`ErrorStore.list*/listPage/listReadOnly/upsert/recordError`、`AuditStore.query/mapRow/append` 阻断并抛/返回结构化 `PRIVACY_PENDING_UNKNOWN`（**ingest 不得落原始 message/payload**；不返回明文、不清 journal）；`export/exportJsonl/archive/registerSecret/redactSession/recover` 同样阻断。仅显式 `recoverPendingScrub({confirmCorrupt:true})` 后恢复。
  - **情形 D：无任何 pending 文件/标记** → 正常无 pending 状态。
  - **恢复/变更/导出/归档阻断**：`recoverPendingScrub`、`registerSecret`（写 pending/registry）、`redactSession`、`Logger.export`、`AuditStore.exportJsonl`、`AuditStore.archive`、启动迁移在 `journalCorrupt` 或 `pendingUnknown` 时返回结构化错误/抛错阻断（不假装完成/不写 state/不删段/不当无 pending）；非损坏且 pending 正常的 `log/upsert/append` 继续用 liveSnapshot 脱敏；若连 registry 也损坏，写路径必须走可见失败（`onWriteError`/stderr）并仅写无敏感 ctx 最小安全 JSONL 占位（error 级别必可见），绝不输出明文或静默丢行。
  - **显式恢复 `confirmCorrupt`（V5-B1 顺序）**：仅 `recoverPendingScrub({confirmCorrupt:true})` 经人工/确认后：①记录“丢失 pending patterns”与“丢失 pending session 删除”两类警告到可见通道（logger/error-store 不可用则 stderr + `recovery.json`），先按当前已知 registry/liveSnapshot 做全段完整清洗并输出校验；②在同步临界区复核无更新 generation 介入后，写 state `{completedGeneration=max(旧 state.completedGeneration??0, marker.gen, 有效/残余副本可解析 maxGen, 0), registryFingerprint, completedAt, corruptRecovery:true}` 并读回校验（后续 `nextGeneration()` 必须 > 该 completedGeneration）；③将所有原 pending 副本与 marker **rename/move 到 `.corrupt-<ts>/`**（保留原证据，原有效命名必须不存在；跨设备时 copy+fsync+unlink）并写 `.corrupt-<ts>/recovery.json`（含两类丢失警告）；若②后崩溃，下次 refresh 命中情形 A `corruptRecovery:true` 继续 quarantine 剩余有效文件，不 pendingUnknown/不重复告警；③失败时 state 证明保留，后续启动重试 quarantine；④默认 `confirmCorrupt=false` 调用抛错拒绝；若单个有效冗余副本存在仍需显式确认或重建后恢复。

**P0-A 独立恢复调度**：P0-A 在 `runtime.ts`/`index.ts` 提供最小 `schedulePrivacyRecovery()`（首屏/`setImmediate` 空闲后执行，不等待 P1-4；失败写 onWriteError/日志并保留下次重试），依次调用各 store 的 `recoverPendingScrub()` 并触发旧 registry 一次性迁移（Logger/Audit/Error）；P1-4 实施后替换为统一 `MaintenanceScheduler`，语义不变。这样 P0-A 可独立合入并闭合 B2（旧审计库/旧错误库/旧日志的首次升级清洗），无需等待 P1。

**跳过回填的完整条件（所有 store 统一）**：
```
canSkip = !patternsChanged && !physicalNewlineChanged && !hasPendingJournal && completionMarkerMatches(registryFingerprint)
```
任一不满足必须执行回填/迁移；无完成标记的旧版本 registry 视为 `completionMarkerMatches=false`（闭合 B2）。

### P0-7 统一脱敏内核，消除多套 Registry/扫描实现

#### 根因复述
- 三套独立实现：`privacy-redactions.ts`（`refresh/register/matches/contains/marker/redact`，`apps/desktop/electron/main/privacy-redactions.ts:67-216`）；`packages/approval/src/audit.ts:192-216,392-502` 自建 `redactionVariants/fingerprint/findMatches/solveMarker/redact`；`logger.ts:128-198` 又包 `redactLine/redactValue/serializeVerified/rewrite`。
- `PrivacyRedactions.refresh()` 放在每个 `contains/redact/marker` 内部（`privacy-redactions.ts:67-97,170-216`），逐字符串 `lstatSync/readFileSync`；`AuditStore.redactTexts` 先 `persistRegistry`（`audit.ts:766`）再回填事务/`compact()`（`769-805`），失败后 registry 已更新而表未回填，后续同模式会被判“未变”永久跳过（B1）；旧版 `register` 先改内存/落盘后回填（B1/B2）；`ErrorStore` 读路径不脱敏（B3）。

#### 具体改动点（before → after）
1. **新建 `packages/approval/src/redaction-core.ts`（纯计算，无 fs/DB/Electron）**：
   - `RedactionPattern{hash,length}`、`RedactionSnapshot{patterns,characters,physicalNewline,marker}`、`RegisterResult{snapshot,patternsChanged,charactersChanged,physicalNewlineChanged}`。
   - `fingerprint=sha256 hex`；`redactionVariants(value)` 保留现有顺序/规则：`[value, JSON.stringify(value).slice(1,-1)]`；含 `[\r\n]` 时按 `/\r\n|\r|\n/` 取非空 fragment 追加 `fragment` 与其 JSON 转义变体（对齐 `audit.ts:192-200`、`privacy-redactions.ts:121-126`）。
   - `findMatches(text, patterns)` 按长度分组、每起点 hash 比对，返回按 `length desc, start asc`（对齐 `audit.ts:202-215`、`privacy-redactions.ts:154-167`）。
   - `solveMarker` 先候选 `['[已删除]','[REDACTED]','[removed]']`：每个字符不在 character 集且 `findMatches(candidate)===0`；否则 U+25A0 起逐码点找三连安全码点（对齐 `privacy-redactions.ts:183-196`、`audit.ts:424-440`）。
   - `registerTexts(snapshot, texts)` 返回新 snapshot + 变化标志，不修改入参；`redactWithSnapshot`/`containsWithSnapshot` 不 refresh。
   - `snapshotFromParts(patterns, characters, physicalNewline)` 严格校验（hash 64-hex、length 正整数、正则约束），生成 marker；错误语义沿用现有抛错。
2. **`apps/desktop/electron/main/privacy-redactions.ts`（文件适配器）**：
   - 保留旧公开签名：`register(texts): void`、`redact(text, marker?)`、`contains(text)`、`size`、`hasPhysicalNewlineSecret`、`usesCharacter`、`marker(candidates?)`；新增 `registerWithResult(texts): RegisterResult`、`refreshOnce(): RedactionSnapshot`、`withSnapshot(fn)`、`registryFingerprint()`、`snapshot()`。
   - **刷新边界（闭合 B12/P0-7 断言）**：`size`/`hasPhysicalNewlineSecret`/`usesCharacter`/`containsAcrossRecords`/兼容单次 `redact`/`marker` 在**入口各调用一次 `refresh()`**（保留删除/替换 symlink registry 后抛错行为，`privacy-redactions.test.ts:32-78` 不变）；批量 API（`withSnapshot`/`redactLines`/`registerWithResult`）只在入口刷新一次，内部逐字符串不再 refresh；`redact(text, marker?)` 若传入显式 marker 仍按旧逻辑校验输出不再匹配。
   - 持久化（V2-B1 修正）：内存 live snapshot 在 journal 写成功后**立即**合并 pending（即使随后 registry 落盘失败仍可脱敏）；磁盘 registry 写入仍先 temp+rename+lstat 校验，成功则把 pending 转为磁盘基线并保留 journal 至回填完成；失败清 temp/抛错但**不撤回 live pending**，保留 journal 供重试。**不改 registry JSON 键集合**（`privacy-redactions.test.ts:25-31`）。
   - 支持恢复用内部 API：`mergePendingRegistration(pendingPatterns, pendingCharacters, pendingPhysicalNewline)`（仅从 pending/journal hashed 数据合并，不接触明文）；`pendingSnapshot()`/`liveSnapshot()` 供调用方；`refresh()`/`refreshResult()` 以磁盘 registry 文件校验为准 + 与所有**有效 pending 副本（`.scrub-pending.json`/`.scrub-journal.json`/`.scrub-pending.prev.json`）并集+max generation** + 内存 pending 合并（同签名短路；**registry 损坏仍抛错**；有至少一个有效 pending 副本时 safeSnapshot 含全部 pending 模式，单个其他副本损坏不抛错并报警一次；**所有 pending 副本损坏/缺失但存在 pending 文件/标记且非完成残留 → `pendingUnknown=true` 保守 fail-closed，读阻断/安全占位**；见 §3.0）。`export/register/redactSession/recover` 入口检查 `journalCorrupt/pendingUnknown` 阻断并抛结构化错误。
3. **`AuditStore`（`packages/approval/src/audit.ts`）**：
   - 删除本地 `redactionVariants/fingerprint/findMatches/solveMarker/redact` 副本（`audit.ts:187-216,392-502`），改 import `redaction-core`。
   - 现有 registry 文件**没有 `physicalNewline` 字段**：`snapshotFromParts` 对旧 registry 缺省 `physicalNewline=false`；多行 secret 仍通过 `redactionVariants` 生成 fragment 变体并登记（与旧 `audit.ts` 行为一致），新写 registry 保持旧字段（`patterns, characters`）不变或仅忽略未知字段？**保持旧键结构 `{patterns,characters}`**，避免旧版本/测试格式变化；多行标志由 journal/pending 携带或直接按变体包含换行判断（写 registry 时保持兼容）。
   - `redactTexts(texts, opts?)` 拆分：
     - `registerPatterns`：对比 `registryPatterns + DB audit_redactions + journal/内存 pendingPatterns`（同时校验 DB 表是否缺行；旧库 registry 与表不一致以并集并把缺失写回）→ 计算新增 patterns/characters；先把 pending 合并进 `AuditStore` 内存 live snapshot/pendingPatterns（**早于 registry/DB 落盘**）→ 写 registry 文件与 DB 登记行（任一失败保留 pending+journal、不改 live 脱敏能力）→ **不触发全表扫描**。
     - 跳过条件：`!patternsChanged && !physicalNewlineChanged && !hasPendingJournal && noPendingInMemory && completionMarkerMatches && !journalCorrupt && !pendingUnknown` → 直接返回 0；任一不满足（含 pending/journal 存在/损坏/未知）必须恢复/回填或阻断。
     - 新增 `hasPendingBackfill()`、`recoverPendingScrub()`、`redactTextsCooperative(texts)`（**P0-7 即提供基础实现**：按列/行 ≤200 行分批 `SELECT/UPDATE`，每批 `await yieldToMain()` 让出；读/导出全程实时 snapshot 脱敏；供 P0-A 独立验收新模式回填 ≤100ms 主线程阻塞；P1-4 仅把它接入统一维护调度/归档流程）与保留同步 `redactTexts(texts)`（隐私删除仍同步 fail-closed；`opts.{sync?: boolean}` 内部用）。
     - 回填流程按 §3.0：写 journal → 持久化 registry/DB 登记（事务）→ 回填所有 16 列（snapshot 一次构造、每单元格 `redactWithSnapshot`）→ `wal_checkpoint`/VACUUM（仅 `changed>0` 或显式维护）→ 校验（输出不含登记模式）→ 清 journal → 写完成标记（含 registryFingerprint）。任一步失败保留 journal；`blocked=true` 仍保留在 registry 写失败场景；读/导出 `mapRow/query/exportJsonl` 继续使用当前 snapshot 实时脱敏。
     - **隐私迁移谓词（V2-B8 闭合）**：`registryHasPatterns = registryPatterns.length>0 || registryCharacters.size>0 || physicalNewline || DB audit_redactions/audit_redaction_characters 行数>0`；`needsPrivacyMigration = registryHasPatterns && (journalExists || !completionMarkerMatches)`；空 registry（无 patterns/无 DB 登记）不要求 marker、不阻断归档；AuditStore registry 文件缺失但 DB 登记表非空 → registryHasPatterns=true（按迁移/修复处理，不当空）；Logger/Error 的 registry 文件缺失但 `.initialized` 存在由 `PrivacyRedactions.refresh` 抛 `隐私脱敏登记文件缺失` fail-closed（I3）。
     - `archive()` 前置检查：`hasPendingBackfill() || needsPrivacyMigration() || journalCorrupt || pendingUnknown` → 抛结构化错误/延后（拒绝在未脱敏库上搬行）；**空 registry 正常归档**（现有 `audit-paging.test.ts:181-215`/`audit-migration.test.ts:125-165` 保持绿）；`archive` 写入幂等（B8，见 P1-4）。
   - 构造/迁移：`AuditStore` 构造后若 registry 有 patterns 但无完成标记/指纹不匹配，标记 `pendingBackfill=true`（不立即阻塞构造 16s）；由 P0-A `schedulePrivacyRecovery()`（首屏后空闲，P1-4 后换 MaintenanceScheduler）或首次 `redactTexts`/archive 前触发 `recoverPendingScrub()`；在未完成前查询/导出实时脱敏、归档阻断。迁移/回填成功前不得写完成标记或跳过。
4. **`ErrorStore`（`error-store.ts`）**：
   - 事实修正（B3）：`toEvent`（106-125）与 `mapRows/list/listPage/listReadOnly`（301-365）当前直接返回 DB 文本；**修法（V2-B9 闭合）**：`ErrorStore` 构造/读路径持有 live snapshot（含 pending），`toEvent`/`mapRows` 对展示字段做与 `redactTexts` 完全一致的映射：`messageTemplate = normalizeMessageTemplate(redactWithSnapshot(row.message_template))`、`id/message/source/lastTraceId` 用同一 snapshot 脱敏；`fingerprint/component/errorCode/read/occurrences/firstSeen/lastSeen` 聚合字段保持；`list/listPage/listReadOnly/upsert` 返回均走同一 live 映射，输出永远不含明文。
   - **`clearOne(id)`（V2-B9 闭合）**：不能再只 `DELETE WHERE id = this.redact(id)`；改为在事务内 `SELECT id FROM error_events`，删除 `rawId === id || redactWithSnapshot(rawId) === id` 的全部匹配行（同时兼容 UI 拿到的脱敏 id 与旧测试/调用传 raw id；id 脱敏碰撞时删除所有匹配可见行）；返回删除是否发生（IPC `{ok:true}` 形状不变）。
   - `redactTexts` **保持同步**（errors.db 当前 28 KB，不需要分片）：按 §3.0 写 journal → 合并 live pending → 保存 registry（`registerWithResult`）→ 全表扫描（一次 snapshot）→ 有变更才 DELETE/INSERT 重写 + WAL TRUNCATE → freelist>0 或 changed 才 VACUUM → 校验输出 → 清 journal/写完成标记；失败保留 journal/live pending 并抛出（runtime 收集 allOk=false；平台的 pending/重试见 P0-2），读路径实时脱敏兜底。
   - 构造时若旧 registry 无完成标记/指纹不匹配：记录 pending 并在首次构造后同步执行一次回填（28 KB 极小，fail-closed 优先；失败保留 journal，不阻塞读路径安全）。
   - 删除 v1 中“ErrorStore 分片 SELECT/UPDATE”方案（B3），P1-4 不再改 ErrorStore 为异步。
5. **`ChatSessionStore`**：`safeRecord` 已实时脱敏；`registerRedactions` 改用 `registerWithResult`，仅变化时落盘；不新增 DB 回填（现有行为），`privacyDelete` 同步 + 既有 MemoryService pending journal 保持（不造第二套）。

#### 语义不回归证明
- **隐私 fail-closed**：所有输出路径使用 liveSnapshot = 磁盘 registry/DB ∪ 所有有效 pending 副本 ∪ 进程内 pending（V2-B1/V4-B4）；Audit `mapRow/query`（正常时 `exportJsonl`）、Error `toEvent/listPage/listReadOnly`、Logger `log`（正常时 `export`）、Chat `safeRecord` 均实时使用 live snapshot；journal/pending 写成功但 registry 失败时 pending 仍在 live snapshot 中继续脱敏；**有效 pending 副本损坏但仍至少一个完整副本时读用 safeSnapshot 不抛错/不覆盖，export/exportJsonl/archive/register/redactSession/recover 阻断并报警（V3-B4）；所有 pending 副本损坏/缺失但存在 pending 文件/标记且非完成残留时 `pendingUnknown` 保守 fail-closed（读阻断/安全占位/不泄明文，V4-B4）**；跳过条件不成立时继续重试；磁盘旧明文被迁移/恢复清洗；审计归档仅在无 pending、无隐私迁移、无 journalCorrupt/pendingUnknown 时执行。
- **跨物理行 secret**：`redactionVariants` 逐字保留现有 newline/fragment/JSON 转义；统一核心黄金测试覆盖 LF/CRLF/CR/中文/emoji/损坏行/JSON 转义。
- **损坏/异常 registry fail-closed**：`privacy-redactions.test.ts` 的删除 registry、损坏 JSON、dangling symlink/junction、tombstone 测试（`privacy-redactions.test.ts:33-78`）全部保持；`PrivacyRedactions` 单次兼容方法入口 refresh 仍检测外部 registry 篡改并抛错；`AuditStore.blocked` 保留；`Logger.outputPreservesSecret` 校验失败抛错不写。
- **损坏 journal/pending 的读写分层语义（V3-B4/V4-B4）**：至少一个有效 pending 副本时，读路径（Logger.log/ErrorStore.list*/AuditStore.query/mapRow）用含全部 pending 模式的 safeSnapshot 成功脱敏、不抛错不丢行不覆盖/不清；**所有 pending 副本均损坏/缺失但存在 pending 文件/标记且非完成残留（pendingUnknown）时，读/写均保守 fail-closed（Logger.log 仅安全占位+报警，Error/Audit 读抛 `PRIVACY_PENDING_UNKNOWN`）**；恢复/变更/导出/归档阻断并报警；显式 `confirmCorrupt` 隔离证据、记录丢失 pending patterns + session 删除两类警告后才恢复。
- **数据格式兼容**：不改 `privacy-redactions.json` 键集合（B12/旧 tests）；Audit registry 保持 `{patterns,characters}`；`audit_redactions`/`audit_redaction_characters` 表结构不变；`audit.db.privacy-redactions.json` 旧格式可读，缺 `physicalNewline` 默认 false + 变体规则兼容；归档库格式不变。
- **状态一致性**：registry 文件与 DB 表可能短暂不一致（journal 未清）时，`loadPatterns` 取并集并把缺失登记补齐（不丢模式）；`AuditStore` 判定 `patternsChanged` 同时看 registry 文件、内存与 DB 表，避免“文件已写/表回滚”误判。

#### 否定式断言（v2 修正 B12）
1. **批量 API 刷新次数**：`withSnapshot(fn)`/`redactLines(lines)` 对 1,000 个字符串调用：`lstatSync`/`readFileSync` 次数 **O(1)**（每批 ≤2 次），不是 O(字符串数)；旧实现会失败。
2. **单次兼容行为**：`redact()` / `contains()` / `size` / `usesCharacter()` 在 registry 被删除/替换成 symlink 后**必须抛错**（`privacy-redactions.test.ts` 现有断言全通过）；不能声称“单次 redact 零 fs 调用”。
3. **重复登记零副作用**：同 secret 对 `AuditStore.redactTexts`、`ErrorStore.redactTexts`、`Logger.registerSecret` 各重复 5 次：journal/state 文件不新增写（仅首次）、表/日志文件内容哈希不变、无 VACUUM/SELECT 全表扫描（用注入 DB spy 或文件 mtime + query 计划/计数断言）。
4. **失败/崩溃回填重试**：注入 audit `persistRegistry` 后事务失败、SQLite busy、VACUUM 失败、进程崩溃（手工写 journal 模拟）后：读/导出无明文；再次调用同 secret（patternsChanged=false）仍执行回填并最终清 journal/写 state；删掉 pending 判定会失败。
5. **升级迁移**：无 `scrub-state` 的旧 registry + 含明文日志/审计/错误库副本：首次清理后 raw bytes 不含 secret、state 写入；第二次启动快路径零重写；删掉升级标记会失败。
6. **ErrorStore 读路径**：构造“registry 含 secret 但 DB 行仍为明文 + journal pending”的状态：`list/listPage/listReadOnly/诊断导出/upsert 返回` 全部不含 secret；`messageTemplate` 与 `normalizeMessageTemplate(redact(...))` 一致；用 `listPage` 返回的脱敏 id 调用 `clearOne(id)` **实际删除对应行**（raw id 直删也兼容）；回填后 DB raw bytes 不含 secret、行为不变。
7. **journal 写入成功 + registry 写失败 + 输出测试（V2-B1）**：对 Logger/Audit/Error 分别注入 registry/DB 持久化失败：含 secret 的新日志/审计查询导出/错误列表与导出全部脱敏（live snapshot 含 pending）；同 secret 再次调用仍重试回填（不因 patternsChanged=false 跳过）。
8. **损坏 journal/pending 读写分离（V3-B4/V4-B4）**：①单项副本损坏但另一 pending 副本有效：`Logger.log` 写入并脱敏（含仅在该 pending 中的新 secret）、ErrorStore.list*/AuditStore.query 仍脱敏可用、不修改/不清理损坏副本、报警一次；export/archive/register/redactSession/recover（无 confirm）阻断；②**journal 写成功 + registry 写失败/崩溃 + 全部 pending 副本损坏/缺失（marker/任一 pending 文件仍在）**：重开后 `pendingUnknown=true`，`Logger.log` 仅写无敏感 ctx 安全占位+onWriteError/stderr（consoleEcho 抑制 raw）、ErrorStore.list*/AuditStore.query 抛/返回 `PRIVACY_PENDING_UNKNOWN` 不返回明文、不清文件、export/archive/mutation 阻断；不得出现按旧 registry 输出的明文；③`recoverPendingScrub({confirmCorrupt:true})` 隔离所有损坏副本为 `.corrupt-*`、全段清洗按已知 registry、记录丢失 pending patterns 与 pending session 删除两类警告后清阻断；默认 confirmCorrupt=false 抛错；④registry 同时损坏时 `Logger.log` 不静默丢 error 行（可见失败/安全占位占一行）；⑤新增数据测试：先登记 secret 但模拟 registry 写失败且 journal 损坏（pending sidecar 分别有效/损坏两例），验证读路径分别脱敏与 fail-closed。
9. **空 registry 归档/blocking（V2-B8）**：全新 AuditStore（无 registry/marker）可 `archive()` 成功（现有 paging/migration 归档测试绿）；有 patterns 无 marker 的旧库 `archive()` 阻断并触发迁移；registry 文件缺失但 `.initialized` 存在（Logger/Error）按现有 fail-closed 抛错而非当空。
10. **黄金语义一致**：同一组夹具（含多行/中文/emoji/JSON 转义）新旧实现 `redact`/marker/匹配输出逐字一致。

#### 测试计划与目标
- 单测：`privacy-redactions.test.ts`、`packages/approval/test/audit.test.ts`、`audit-migration.test.ts`、新增 `redaction-core.test.ts`、`logger.test.ts`、`memory-r8-regression.test.ts`、`memory-audit-regression.test.ts`、新增 `error-store-redaction.test.ts`（读路径）、`scrub-journal-recovery.test.ts`（三 store 失败注入/崩溃恢复/升级迁移）。
- 性能目标：743 KB 日志同模式重复登记 **<10 ms**；29,738 行 audit 同模式 **<10 ms**；迁移一次性（旧 registry + 743 KB 日志）≤2 s（可后台）；新模式 audit 回填主线程单次阻塞 **≤100 ms**（P0-7 提供的 `redactTextsCooperative` 分片让出）；ErrorStore 同步回填 28 KB 目标 <100 ms。
- 回滚/风险：隐私核心高风险；保留旧私有函数对照测试与 golden 夹具，按文件分提交；若任一 fail-closed 测试失败一律回滚该提交，不得放宽断言。

---

### P0-5 Logger 结构与日志轮转（闭合 B1/B2/B7/B12/V3-B3/V3-B4 + 非阻塞建议 2/3）

#### 根因复述
- `Logger.log` 同步 `appendFileSync`（`logger.ts:221`），每条递归 `redactValue`/`serializeVerified`（`logger.ts:208-225`）；`registerSecret`/`redactSession`/`redactMemoryPromptLogs` 整文件读+逐行 `redactLine`+整文件 `rewrite`（`logger.ts:149-198`）；`PrivacyRedactions.refresh()` 每次字符串调用多次 sync stat/read（`privacy-redactions.ts:67-97,170-216`）；日志无轮转/上限。实测 3,387 行日志重写 53.8 s，启动清理 48.3 s。

#### 具体改动点（before → after）
1. **脱敏批处理**：依赖 P0-7；`redactLine(line, snapshot)`、`log` 入口一次 `refreshOnce`、`redactLines(lines)` 批量一次 snapshot；单行成本只剩内存匹配/序列化。
2. **串行化、统一段模型与冻结清洗（V2-B7 + V3-B3 闭合）**：
   - **统一段模型（V3-B3）**：每个日志段有单调 `seq`：当前活跃段固定 `sparkii.log.jsonl`（最新，order=+∞）；历史/冻结/轮转段统一命名 `sparkii.log.<seq>.jsonl`（seq 正整数单调递增）；启动时若存在旧 `.1..4` 命名，同步临界区内按“`.4`最旧…`.1`最新”映射重命名为 `sparkii.log.1..4.jsonl`（或维护等价顺序映射并统一由 `listLogFiles()` 输出，不再产生 `.1..4` 与 `freeze-*` 两套排序）。`listLogFiles()` 是唯一排序函数：返回 `{path, seq, kind:'active'|'historical'}[]`，**old→new**（历史按 seq 升序，active 最后），供 export/迁移/清洗/轮转/脚本使用。`MAX_LOG_SEGMENTS = 5` 是**总段数上限（含当前段 + 所有历史/冻结段）**，不再单独无限保留 freeze 段。
   - **同步互斥临界区**：`append/轮转/冻结/journal 读-合并-原子写/直接同步 registerSecret/redactSession/redactMemoryPromptLogs/registerSecretWithJournal 的同步登记段` 在同一个同步临界区（JS 单线程，临界区内禁止 `await`）完成；禁止并发改写同一段或同一 journal。
   - **冻结历史段再清洗（V4-B3/V5-B2 幂等/有界）**：后台迁移/恢复/异步 secret 回填启动前，同步临界区将当前 `sparkii.log.jsonl` 原子 rename 为下一个 seq 的历史段 `sparkii.log.<nextSeq>.jsonl`（读取目录最大 seq+1；冲突则递增；持有写时锁）并创建新的空当前段；该冻结段作为普通历史段纳入 `listLogFiles()` 与段上限公式 `5 + pendingFreezeCount`；后台只清洗冻结段/历史段，不碰当前活跃段；`log()` 继续向新当前段同步追加（含 liveSnapshot pending 脱敏/待删 sessionId 哈希过滤），清洗不覆盖清洗期间新增行。**冻结去重（V5-B2）**：同一 pending generation 最多冻结一次当前段（当前段为空/无注册前未清洗字节则不冻结，计 0）；同 secret/无新操作重试复用现有 journal/队列，**不重复冻结**；每次实际 freeze/rotate 时 `pendingFreezeCount += 1` 并同步写入 pending state/journal/marker（同步临界区），段数随之为 `5 + pendingFreezeCount`。
   - **分段分块 + 唯一 temp + 身份校验**：后台每个冻结段异步分块读取/脱敏/写入**唯一随机 temp 文件**（每操作/每段唯一，不固定 `.redact.tmp`），分块间 `await yieldToMain()`，每块 <100ms；最终 rename 前用 `lstat` 核对源段 identity/size/mtime 与读取时一致且冻结段未被修改（无其他写入者/清理 lease）；不一致则放弃 temp 重读重算；`outputPreservesSecret` 校验通过才 rename/发布；失败保留原段与 journal，不删段。
   - **单飞与 generation**：后台恢复/迁移/异步 secret 回填单飞；若期间发生新的 `registerSecretWithJournal/redactSession`（同步临界区先合并 journal/pending + 按 §3.0 `nextGeneration()` 分配严格递增的 G_new），当前 pass 检测到 generation 变化后继续/重启覆盖最新 pending；journal 合并总是在读-合并-原子写同一同步临界区完成，不丢 `sessionIdHashes`/pendingPatterns。
   - **同步直调 vs 生产异步入口（V3-B3）**：
     - `Logger.registerSecret(texts): void` 保留同步完整语义，仅直接测试/兼容/显式同步调用使用（现有 `logger.test.ts` 全通过）。
     - 新增 `Logger.registerSecretWithJournal(texts): {ok:boolean; pending?:string[]; failed?:string[]}`：同步临界区完成 **幂等检测 → 写/合并冗余 pending sidecar+journal（含 freezeCount）→ 合并 live pending → 持久化 registry → 若为新 generation 且 active 含注册前未清洗字节则冻结当前段一次（`pendingFreezeCount++`；active 空/已冻结则 0）**（均为毫秒级轻量操作），随后把冻结段/历史段分块清洗排入后台 scheduler/队列并保留 pending 直到全部成功；`pending` 返回需后台清洗的标志，`failed` 返回无法登记/损坏/pendingUnknown 错误；若 `journalCorrupt/pendingUnknown/registry 不可写` 返回 `{ok:false,failed:[...]}` 且不阻塞/不丢错。**幂等（V4-B3）**：**先判 `journalCorrupt/pendingUnknown`（存在则直接 `{ok:false,failed:[...]}` 阻断，不得因幂等返回 ok 绕过，即使另有有效冗余副本仍阻断变更/恢复）**；否则若已有 pending journal/`hasPendingScrub()` 且本次 texts 的模式/字符/physicalNewline 已被当前 registry ∪ pending 副本覆盖且无新 session 操作 → 直接返回 `{ok:true,pending:['logger'],failed:[]}`，不重写 pending/registry、不冻结当前段、不增 `pendingFreezeCount`、仅确保后台 scrub 单飞在跑；仅新模式/新 session 操作时合并 pending + 按 §3.0 `nextGeneration()` 分配严格递增的 `G_new > state.completedGeneration`（不得复用旧 generation），并按 V5-B2 规则为新 generation 冻结当前 active 一次（即使当前已有 6 段也允许，总数变为 `5 + pendingFreezeCount`，无固定 ≤6 矛盾）。`runtime.ts:499-507` 生产 `onSecret` 改调 `registerSecretWithJournal`（不再同步全段重写）；H16 目标：新 secret 的同步块 <100ms（743KB/大日志下仍只做登记+冻结），后台每块 <100ms，平台 `platform_llm_config_loaded` 空窗 <500ms；后台失败经 onWriteError/error-store 可见并保留 journal/pending 重试。
     - `registerSecret` 与 `registerSecretWithJournal`/后台清洗共用同一同步临界区/generation/段模型，避免并发覆盖。
   - **`MemoryService` 构造器/启动**：`logger.scheduleMemoryPromptLogCleanup?.()`（可选调用，兼容 `memory-r8-regression.test.ts:745-754` mock logger 无该方法；若有则先做同步轻量路径校验使“日志路径为目录”失败仍被构造器捕获为 repair warning），重活后台冻结段分块；`redactMemoryPromptLogs()` 同步直调仍立即生效（无 pending/无匹配快路径）。
   - **导出串行快照（V4-B3/V5-B2 关联修正）**：`export()` 在同步临界区获取一致段列表（历史+active，含顺序/identity）与 live/safe snapshot 后逐段脱敏读取，避免读到一半 rename 状态；pending 正常时因 liveSnapshot 含 pending 可直接脱敏输出，**不无限等待后台 scrub**（有界锁等待/超时走可见错误）；journalCorrupt/pendingUnknown 按 §3.0 阻断；`log()` 与 export 不互相破坏。**V5-B2 关联**：pending 期间 active 可能被 freeze/rotate 为新历史段，export 使用的段列表与读取需按 `listLogFiles()` old→new 一致性处理（读前/改名后校验 identity，缺失则重试或返回结构化可见错误，不得静默截断/半行）；被 pruneToCap 删除的 oldest 仅在没有 export 正在读取该段时删除。
3. **分段轮转、保留与补齐裁剪（统一上限/顺序，V3-B3/V4-B3/V5-B2）**：
   - 常量：`MAX_LOG_BYTES = 16 * 1024 * 1024`、`MAX_LOG_SEGMENTS = 5`（正常路径含 active+所有历史/冻结段硬上限）；**取消 `MAX_LOG_SEGMENTS_SOFT=6` 固定异常上限**，改为可预测软上限 `segmentCap = MAX_LOG_SEGMENTS + pendingFreezeCount`（`pendingFreezeCount` ≥0，每次实际 freeze/rotate +1 并持久化到 pending state/journal/marker；启动时按 `max(persisted, max(0, listLogFiles().length-5))` 校正，避免崩溃少计；`pruneToCap()` 成功重置为 0）。`pendingFreezeCount` 只由两类有界事件递增：①每个新 pending generation 的首次冻结（最多 1/代，同 secret 重试 0，active 空/无未清洗字节 0）；②pending 期间 active 达到 `MAX_LOG_BYTES` 的 size 轮转/freeze（append 前检查 `currentSize + incomingBytes > MAX_LOG_BYTES && currentSize > 0` 则先 freeze/rotate；单行超过阈值时独占一个段后立即 rotate，故 active ≤ MAX_LOG_BYTES，除非单个超限行）。
   - 正常路径：无 pending/lease/损坏时写入前若当前段将超阈值或需 freeze：创建新历史段（active rename→seq 历史+新 active）后若总段数 >5 删除最小 seq 的最旧段；rename/rm 失败回退追加当前段（不丢任何行）+可见错误。
   - **pending 路径（V5-B2）**：若 `hasPendingScrub()/journalCorrupt/pendingUnknown/迁移未完成`：暂停删除 oldest；**允许并按需继续 freeze/rotate（新 generation 冻结一次 + active 达阈值 size 轮转）**，每次实际创建新历史段必须 `pendingFreezeCount += 1`，段数 ≤ `5 + pendingFreezeCount`（初始/历史遗留段数 ≥5 时等号成立，不足 5 段时按实际段数；遗留多段启动时按 `max(persisted, max(0, len-5))` 校正）；不再出现“已达6禁止冻结导致 active 未清洗且无界增长”的矛盾；`log()` 始终写新 active（liveSnapshot 脱敏），因此每个新 generation 的旧 active 明文必进入冻结段由后台清洗；rename 失败回退当前段+可见错误（不丢行）。
   - **恢复补齐 `pruneToCap()`**：journal/pending 清空、scrub 完成、迁移完成、journalCorrupt/pendingUnknown 解除且 `pendingFreezeCount` 对应 generation 全部完成后（同步临界区），按统一 `listLogFiles()` old→new 删除除 active 外最小 seq 段直到总段数 ≤5，并将 `pendingFreezeCount=0` 持久化；启动时对 pending 正常且无残留的遗留段也调用（不删有 lease/未脱敏段；有 lease 跳过待释放后重试）；段数裁剪报告/日志可见。
   - 所有隐私操作遍历全部保留段（去重一行）：`registerSecret`/`registerSecretWithJournal`/`redactSession`/`redactMemoryPromptLogs`/`export` 都通过 `listLogFiles()`（统一 old→new 排序）；pending 期间 active 被 size 阈值自动轮转，保证后台始终能清洗到冻结段且 active 不无界膨胀。
4. **完整 journal 与跳过/过滤语义（V2-B2/V2-B1/V2-B7 闭合）**：
   - **冗余 pending 存储与写序（V4-B4/V5-B1/B2/V6-B1）**：`logs/.scrub-pending.marker`（含 generation/freezeCount）+ `logs/.scrub-pending.json`（主 complete pending，含 freezeCount）+ `logs/.scrub-journal.json`（镜像）+ `logs/.scrub-pending.prev.json`（上一代有效备份）；**generation 分配（V6-B1）**：每次新 pending 写入前在同一同步临界区按 §3.0 `nextGeneration()` 计算 `G_new = max(state.completedGeneration??0, marker.generation??0, 所有有效/可解析 pending 副本与 prev 的 generation, 0) + 1`，绝不复用 ≤ completedGeneration 的编号；登记写序固定 **pending sidecar → marker → journal → registry**，全部 0600/原子 temp+rename/拒 symlink 硬链接；**成功完成写序（V5-B1）**：在同一同步临界区（无 await）确认无更新 generation/fingerprint 变更（`marker.generation === G`）→ 原子写 state（completedGeneration=G）并读回校验 → 删除三份副本 → 最后删 marker（仅当 `marker.generation === G`；若期间有新 generation 介入则中止删除并让位给新 pending）；若清理拆为多步，每步删前复核 marker.generation===G，且只删除 generation ≤ G 的副本；下一代写入前才生成新 prev。`sessionId` 不存原值：`sessionIdHashes` 存多种形态 hash（raw/JSON 转义/当时 liveSnapshot 脱敏形态）；secret 只存 pendingPatterns/pendingCharacters/pendingPhysicalNewline 哈希数据。损坏按 §3.0 分层：完成残留按 state 证明先幂等清理/隔离不 pendingUnknown；有效副本并集安全；所有副本损坏/缺失且非完成残留（含任一不可解析/未知 generation 残骸且非 corruptRecovery:true）→ pendingUnknown 保守 fail-closed；恢复/export/隐私操作阻断。
   - **`registerSecret(texts)` 跳过条件（同步直调）**：入口先处理完成残留/重试 pending/journal/损坏阻断；`!patternsChanged && !physicalNewlineChanged && !hasPendingJournal && noPendingInMemory && markerMatches && !journalCorrupt && !pendingUnknown` 才返回（<10 ms）；否则按 pending sidecar→marker→journal→registry 写齐 + live pending → 逐段重写（同步直调）→ 校验成功后按 V5-B1 顺序先写 state（completedGeneration=G）并读回 → 清三份 pending 副本 → 最后删 marker。生产异步 `registerSecretWithJournal` 同条件但新模式下重写改为每 generation 首次冻结当前段（pendingFreezeCount++）+后台分块，已 pending 且无新模式直接返回 pending（不重复冻结/不增计数）；两者都返回/记录 journalCorrupt/pendingUnknown 阻断错误。
   - **`redactSession(sessionId, texts)` 永不使用 pattern-only 跳过**：只要被调用，无论 `texts=[]` 或所有 pattern 已登记/marker 匹配，都必须在同步临界区写入 `operations` 含 `'sessions'` 的 journal + `sessionIdHashes`（若 texts 有变化同时合并 secrets）→ 扫描全部保留段并删除匹配会话行 → 对剩余行应用 snapshot 脱敏 → 清该 journal 操作/写 state（若仍有其他 pending 则保留）。
   - **固定过滤顺序（V2-B2）**：对每个原始行，先 `JSON.parse` 取原始 `entry.ctx?.sessionId`（**在任何 `redactLine` 之前**），用 raw 相等或 hash(raw)/hash(redactWithSnapshot(raw))/记录中的 hash 集合匹配 `sessionIdHashes`；匹配则删除该行；不匹配的剩余行再用 live snapshot `redactLine`；损坏 JSON 行保持旧 `redactMalformedLine` 语义（仅应用脱敏，不误删）。恢复 journal 时对全部保留段执行同一顺序（同时完成 pending secrets 重写）。
   - **`registerSecret`/`redactSession` 入口先恢复**：先处理完成残留；否则若 pending 副本有效则按并集重试；若副本损坏但另有完整有效副本则读安全但写/恢复仍需显式确认或按完整副本重建；若 pendingUnknown 则直接阻断；部分段已脱敏可幂等重写；全部成功才清对应操作（V5-B1：先写 state completedGeneration=G 并读回；全清空时删三份副本并最后删 marker；仍有其他操作时更新副本/marker 保留且 state 只记录已完成 generation 不越权覆盖新操作）；轮转在 journal 未清时不得删 oldest 段。
5. **升级一次性迁移（闭合 B2，V2-B7 并发安全）**：
   - `logs/.scrub-state.json` 存 `{v:2, completedGeneration, registryFingerprint, completedAt, corruptRecovery?}`；`registryFingerprint = sha256(canonical(patterns, characters, physicalNewline))`；旧 `{v:1}` 读取 `completedGeneration=0/corruptRecovery=false`（不破坏旧数据，I10）；state 仅在回填/输出校验成功并同步临界区复核 generation/fingerprint 后先于删除写入；新 pending generation 一律按 §3.0 `nextGeneration()` 分配并严格 > `completedGeneration`（含 `confirmCorrupt` 写入的 completedGeneration）。
   - 启动后台（`MemoryService` 可选调用 `logger.scheduleMemoryPromptLogCleanup?.()`）与直接同步 `redactMemoryPromptLogs()` 共用流程：**先判完成残留（state completedGeneration/fingerprint 匹配，且全部残余 pending 文件可解析、gen ≤ completedGeneration）→ 幂等清理/隔离残余并正常继续，不误报 pendingUnknown；任一不可解析/未知 gen 残骸且非 corruptRecovery:true 则转 pendingUnknown 不删文件**；否则读全部 pending 副本——有有效副本则取其并集恢复（即使另一副本损坏也读安全，但恢复/变更/导出仍按损坏阻断并报警）；所有副本损坏/缺失但存在 pending 文件且非完成残留 → `pendingUnknown` 保守 fail-closed，仅显式 confirmCorrupt 恢复；无 marker/指纹不匹配且 registry 有 patterns 时执行一次全段迁移（冻结当前段→分块清洗→校验→同步临界区复核 generation/fingerprint →先写 state 并读回→删除 pending 副本→删 marker）；无差异不重写只写 state；标记匹配且无 pending 时仅快速 `includes('memory prompt block appended to saddle')` 扫描，无匹配零写盘 <50 ms；有匹配才解析过滤并重写该段；写 state 失败视为未完成保留全部 pending 下次重试。
   - 旧 0.2.4 无 marker/journal：首次升级触发一次受控清洗；清洗完成后后续启动快速路径。
6. **日志写入/轮转失败可见（非阻塞 #2）**：
   - `Logger` 新增 `onWriteError?: (op: 'append'|'rotate'|'scrub', error: unknown) => void`（构造/设置注入）；runtime/index 接线到 `process.stderr.write`/受控错误面，避免 logger→error-store→logger 递归；append/rotate/scrub 失败必须调用；error 级别写失败可见；轮转失败回退当前段写入，不丢行。**安全占位**：`pendingUnknown` 或 registry 不可构建 safeSnapshot 时，`log()` 必须在 consoleEcho/序列化前捕获并抑制原始 `entry.msg/ctx`（绝不输出 raw 到 console/file），调用 `onWriteError`（只传错误类别，不泄正文）并写入无敏感 ctx 的最小安全 JSONL 占位（保持合法行/error 级别可见，不丢行计数语义）。
7. **导出大小/IPC 上限（非阻塞 #2，边界精确）**：
   - `Logger.export()` 遍历全部保留段（旧→新）按 live snapshot 脱敏；`MAX_EXPORT_BYTES = 4 * 1024 * 1024`（可配）；超限时保留**最新完整 JSONL 行**（按完整行边界回退，且 UTF-8 字符不截断，因按行切片天然对齐码点/换行）并前置/附加合法 JSONL 截断记录；最终输出（含截断记录）总字节 **≤ MAX_EXPORT_BYTES**，且必须通过 `outputPreservesSecret` 校验，不泄露 secret；小日志行为不变。
   - 更新全部读取 `sparkii.log.jsonl` 的验证脚本（清单：`scripts/live-verify-decision-ia.mjs:30`、`scripts/live-verify-detail-fixes.mjs:29` 等），读取当前段 + 保留段逻辑，避免轮转后漏段。
8. **轮转与隐私删除（V5-B2）**：pending 期间允许 freeze/rotate active 以保证 active 有界并被清洗（不删 oldest）；oldest 删除仅在 journal/pending 清空或按隐私语义可删除后由 `pruneToCap()` 执行；被删除段已脱敏或按隐私语义删除；所有保留段均受 export 与后续清洗覆盖。

#### 语义不回归证明
- **隐私 fail-closed**：secret/session 操作覆盖全部保留段；journal 存 hashed 模式/sessionId 哈希；写 journal 失败先于 registry 修改 fail-closed；恢复幂等；读/导出实时 snapshot；`outputPreservesSecret` 校验每段输出，失败不发布临时文件。
- **失败可见/不丢日志**：append/rotate 失败有 `onWriteError` 可见路径且回退写当前段；error 日志不静默消失；轮转临时文件失败保留原段。
- **格式兼容**：JSONL schema/键不变；日志文件名当前段仍 `sparkii.log.jsonl`；导出合法 JSONL；registry 文件键不变。
- **导出契约**：`sparkii:diagnostics.logs` 仍为 JSONL 字符串；上限截断仅影响超 4 MB 时的尾部，带机器可读截断行；小日志测试不变。
- **轮转保留（V5-B2）**：正常路径硬上限 5 段；pending 期间软上限 `段数 ≤ 5 + pendingFreezeCount`（每新 generation 首冻/size 轮转最多 +1，初始或遗留段数 ≥5 时等号成立；active 始终 ≤MAX_LOG_BYTES 或单超限行独占段；恢复后 pruneToCap 自动回 ≤5 并重置计数）；轮转不删除未清理 journal 的段；隐私删除后所有保留段无该 session 行（与旧单文件行为一致，且更完整）。

#### 否定式断言
1. 同 secret 连续 `registerSecret`：当日志已有 marker 且无 journal 时，**仅**发生本次测试主动产生的日志行追加，**旧前缀字节与 inode 不变**、无 cleanup temp、无整文件 rewrite 调用（spy）；删掉判重/ marker 会重写文件。
2. 跨段场景（低阈值注入或构造 5 段）：登记 secret / `redactSession` 后**所有保留段**均不含该 secret / sessionId 行；只处理当前段的实现失败。
3. **V2-B2 会话删除专用**：同一 texts 再次 `redactSession` 删除不同 sessionId（模式全部已登记/marker 匹配）仍删除对应行；`redactSession(id, [])` 仍删除；sessionId 含已登记 secret 且日志已被先前 secret 注册脱敏时，按 journal 记录的形态哈希仍删除；过滤在 `redactLine` 之前用原始 ctx.sessionId 匹配（代理测试/日志夹具）。
4. 崩溃/失败注入（含 **V5-B1 清理窗口与并发**）：①登记阶段在写 pending sidecar/marker/journal/registry 后、第 2 段重写后分别抛错/重启：最终全段无 secret/sessionId、三份副本清除、state 写入；②**完成清理崩溃点**：分别在 state 写前、state 写失败、state 写入后、删第 1/2/3 份 pending 副本后、删 marker 后断点重启（新 Logger/ErrorStore/AuditStore 实例 + 同一 temp 目录）：state 写前/写失败崩溃仍为正常 pending 可恢复且原 pending 文件完整保留；state 写后任一清理崩溃点重启均命中“完成残留”**不得进入 pendingUnknown**、不抛 `PRIVACY_PENDING_UNKNOWN`、不写安全占位、不丢行、不报 lost pending 警告，且残名被幂等清理（否定式：若删掉 state 先写或完成残留判定，则删完副本/删 marker 前重启必然 pendingUnknown，测试失败）；③**B1 并发（可证伪）**：在清理删除第 1..3 份副本之间/删 marker 前，并发触发新 generation `registerSecretWithJournal`（新 secret/session 操作，同步临界区交错）：断言清理不得删除新 generation 的 sidecar/marker/journal、新 pending 完整保留可恢复、旧 generation 残名不导致 pendingUnknown、最终全段无旧/新 secret；再并发两个 store 的完成清理与新登记，断言无 lost pending/无明文/无错误删除；删掉同步临界区 generation 复核或“只删 generation ≤ completedGeneration 副本/仅 marker.gen===G 才删 marker”会删新文件、测试失败；④**confirmCorrupt 崩溃点**：写 state 后/quarantine 移动每份文件后重启：不再次 pendingUnknown、不重复两类警告、残余有效名继续移入 `.corrupt-<ts>/`、证据保留；若 state 后有效文件都在且 `corruptRecovery:true` 仍可判断为完成残留；⑤单副本损坏但冗余副本有效时读路径可用/写导出阻断且不被覆盖，全副本损坏且非完成残留时 pendingUnknown；删掉 state 先写或完成残留判定测试失败。
5. journal 写入失败：在 registry/日志修改前抛错，registry/日志字节不变（fail-closed）；删掉前置写会失败。
6. 升级迁移：构造旧 registry（无 state/journal）+ 含明文日志；首次清理/后台清理后 raw 文件无明文、state 写入；第二次启动 mtime/hash 不变（<50 ms）；删掉迁移标记会失败。
7. 轮转安全（V5-B2）：pending/journal 存在时触发 size 轮转：**允许 freeze/rotate active（pendingFreezeCount += 1，段数 ≤ 5 + pendingFreezeCount，初始 5 段时取等号，oldest 保留不删）**；active 在阈值前后不超过 `MAX_LOG_BYTES`（除单个超限行）；轮转 rename 失败时当前行仍写入当前段且 `onWriteError` 被调用；删掉回退/错误回调/计数测试失败。
8. **V2-B7/V3-B3 并发与后台 secret**：在后台迁移/恢复的每个 yield 点并发执行 `logger.log`（含 error 行）、第二次 `registerSecretWithJournal`/`registerSecret`、`redactSession`、轮转：最终日志行数 = 初始 + 新增（无丢失）、所有新增行已按最新 live snapshot 脱敏、无 temp 文件冲突、journal 操作无丢失、journal/state 最终一致；删掉冻结段/串行化会丢行或丢操作。
9. **V3-B3/V4-B3/V5-B2 生产异步入口与 pending 幂等/新 generation**：743 KB/大日志新 secret 调 `registerSecretWithJournal`：同步段只写 pending sidecar+journal/合并 pending/registry/每代首次冻结（若有未清洗 active），主线程同步块 **<100ms**；后台块均 <100ms，最终全段无明文、pending/journal 清/state 写；`platform_llm_config_loaded` 空窗 <500ms；**pending 期间多次同 secret 重试/5 分钟刷新+持续 log：不重复持久化/不重复冻结当前段、pendingFreezeCount 不增**，返回 `{ok:true,pending:['logger']}`；`Logger.hasPendingScrub()` 单飞；直接同步 `registerSecret` 仍完整立即生效（测试兼容）。
10. **统一段排序/软上限/裁剪（V5-B2）**：旧 `.1..4` + 多次 freeze/轮转 + active：`listLogFiles()` 仅一套严格 old→new 顺序；正常路径总段数 **≤5**；pending 路径总段数 **≤ `5 + pendingFreezeCount`**（初始/遗留已有 5 或 6 段时取等号：按每个新 generation 首次冻结与每次 active 超阈轮转各 +1、同 secret 重试 +0；初始 6 段时新 secret 冻结后为 7 段且 `pendingFreezeCount=2`），**不得出现固定 ≤6 与冻结矛盾**；新 secret 注册前 active 旧行位于新冻结段并由后台清洗（raw 无明文），active 被重置且随写随轮转保持 ≤MAX_LOG_BYTES（除单超限行）；恢复（pending/journal/state 完成）后 `pruneToCap()` 自动裁剪到 ≤5 并重置计数；export 按该顺序拼接且 4MB 行/UTF-8 边界；旧脚本读取顺序正确；删掉计数/轮转/裁剪会失败。
11. 导出：构造 >4 MB 多段日志（含多字节中文/emoji/超长行 + freeze 段），`export()` 返回合法 JSONL、不超过 4MB（含截断记录）、无半行/无拆字符、不含 secret；小日志导出与旧行为一致；pending 期间 active 被 size 轮转后 export 仍按 `listLogFiles()` old→new 顺序输出完整行（不丢旧段/不读 ENOENT）。
12. **现有同步测试兼容**：直接调用 `redactSession`/`redactMemoryPromptLogs` 后的即时 readFile 断言全部通过；`MemoryService` 构造器遇日志路径为目录仍同步产生 `旧记忆提示日志清理失败` repair warning（后台调度不吞错误）；mock logger 无 `scheduleMemoryPromptLogCleanup` 时可选调用不抛错；新增 pending marker/sidecar/state 文件后 `privacy-redactions.test.ts`/`logger.test.ts`/`error-store.test.ts`/`audit.test.ts` 原有目录/文件断言兼容（按白名单隐藏 sidecar 或更新预期），pending 文件存在性检查按 refresh 批量缓存 O(1) 不逐行 stat。
13. **V6-B1 pending generation 全局严格单调与未知残骸保守归类（可证伪）**：①完成 generation G（state `{completedGeneration:G, fingerprint:F}`）后，新 secret 或 `redactSession` 注册时新 pending 的 sidecar/marker/journal 必须携带 `G_new > G`（`G_new = max(state.completedGeneration, marker/副本/prev gen, 0)+1`，连续多个新操作逐次 +1，`confirmCorrupt` 写入的 completedGeneration 也计入 max）；若强制 registry 写前崩溃/写失败，重启必须按正常 pending/有效副本恢复并使用含新模式的 safeSnapshot（secret 不输出明文、session 行最终删除、pending 不被删、可回填完成后写 state `completedGeneration=G_new`），**不得命中完成残留/不得删除新 pending/不得按旧 registry 放行**；若测试实现复用 `≤ completedGeneration` 编号（如从 1 或 pending 内 max+1 重算），则重启后 state G ≥ 新 gen 命中情形 A 删除新 pending、泄露明文/残留 session 行，断言必然失败；②构造旧 state G + 任一不可解析/截断/损坏/缺 generation/未知 generation 的残余 pending 文件（sidecar/journal/prev/marker）：若不能证明所有残骸均可解析且 gen ≤ G，必须 `pendingUnknown=true` 保守 fail-closed（`Logger.log` 安全占位+报警、`Error/Audit` 读写抛/返 `PRIVACY_PENDING_UNKNOWN`、export/archive/register/redactSession/recover 阻断、**文件不被删除/不被清理**），不得走完成残留；`corruptRecovery:true` 显式路径仅将其 rename/move 至 `.corrupt-<ts>/` 保留证据；若把未知 gen 当“无更高 gen”或按原文只取可解析 gen，则可解析旧文件+损坏新文件时会被误判完成残留删文件，测试失败。

#### 测试计划与目标
- 单测扩展 `logger.test.ts` + 新增 `logger-journal.test.ts`：**V6-B1 generation 单调/未知残骸**：完成 G 后新 secret/session 写 pending 必须 `gen=G+1` 且 registry 写前崩溃重启走 pending 恢复（不完成残留/不删 pending/读无明文/session 行删除）；不可解析/未知 generation 残余 + 旧 state G 必须 pendingUnknown 保守 fail-closed 不删文件（corruptRecovery:true 仅隔离证据）；连续多代/confirmCorrupt 后下一代码点分配 > completedGeneration；删掉 nextGeneration 单调 max+1 或把未知文件当无 gen 即测试失败；无匹配/无迁移跳过（mtime 不变）；统一段模型旧 `.1..4` 迁移排序/正常≤5/pending 软上限 5+pendingFreezeCount（初始/遗留 5+ 段取等号）/恢复 `pruneToCap` 自动≤5 并重置计数/rename 失败回退/journal 未清或 lease 暂停删 oldest；**V5-B2 新 generation 并发/上限**：初始 5/6 段 + pending 多代 + 新 secret，断言段数 = 5+pendingFreezeCount、新 secret 旧 active 行被冻结清洗、active 阈值轮转且 ≤MAX_LOG_BYTES、同 secret 重试不增段；冗余 pending sidecar/marker/journal/prev 写序、单副本损坏读脱敏、全副本损坏且非完成残留 `pendingUnknown` 读阻断/安全占位；**V5-B1 完成清理崩溃/并发矩阵**：state 写前/写失败/写后/删副本 1/2/3/删 marker/quarantine 每次移动后重启，断言完成残留不进 pendingUnknown、不丢行、不误报 lost pending、confirm 后不复发且证据在 `.corrupt-<ts>/`；清理中途并发新 generation 注册不删新文件/不丢新 pending/不 pendingUnknown（删 generation 复核或限定删除范围即测试失败）；journal/pending 崩溃恢复（secret + sessionId 多形态哈希、损坏读写分层、confirmCorrupt 记录 lost pending patterns + session 两类警告）；升级 marker；导出截断 JSONL/UTF-8 多字节边界/含 freeze 段/不无限等待 scrub/轮转期间导出顺序完整；多行/损坏行；写错误回调/console 不泄 raw；同步方法兼容；`registerSecretWithJournal` 后台异步/pending 重试不重复冻结/大日志同步块 <100ms；后台各 yield 点并发 log/register/redactSession/rotate 无丢行/无操作丢失/无 temp 冲突；任务失败可见。
- 性能：743 KB 日志同 secret **<10 ms**；新 secret 首次同步登记/冻结 <100ms、后台块均 <100ms、总迁移目标 ≤2 s（不以此放宽 I16）；`redactMemoryPromptLogs` 无匹配 **<50 ms**；单行 `log()` P95 <1 ms；`platform_llm_config_loaded` 空窗 <500ms。
- 集成：`sparkii:diagnostics` 返回 JSONL 且不含 secret；脚本 `live-verify-decision-ia.mjs`/`live-verify-detail-fixes.mjs` 适配多段后运行通过。
- 回滚/风险：中；轮转/多段/导出变更风险，靠跨段与失败注入测试防护；可按提交回退轮转（保留 P0-7 缓存），回退后恢复单文件无限增长/高耗时但无隐私语义放宽。

---

### P0-1 移除/惰性化启动期无条件全日志重写（闭合 B2/B7 + 非阻塞 #1/#2）

#### 根因复述
- `MemoryService` 构造器无条件 `logger.redactMemoryPromptLogs()`（`memory/service.ts:133`），位于 `assemble`（`runtime.ts:302-318`）窗口前 `await`（`index.ts:287`）；旧实现即便无匹配行也全量 `redactLine`+`rewrite`（`logger.ts:157-169`），743 KB 实测 48,267 ms；客观上承载了旧版本“历史日志已登记 secret 兜底回填”（B2）。

#### 具体改动点（before → after）
- **同步直调 vs 启动后台语义（V2-B7 + V3-B3/B4 + 非阻塞 #6）**：
  - `Logger.redactMemoryPromptLogs()` 保持**同步完整语义**：直接调用时（现有 `logger.test.ts:26-59,360-370,448-487` 及诊断）同步执行所需 prompt 清理/恢复/迁移并立即返回/抛错（小日志下即生效；无匹配/已迁移时快路径 <50 ms）；有效 pending 副本下直接调用按并集恢复，若某副本损坏则抛结构化错误阻断恢复（读路径仍可用）；pendingUnknown 时直接调用抛错阻断（读路径保守 fail-closed，见 §3.0）。
  - `MemoryService` 构造器不再调用会阻塞 48s 的重活：改为调用 `logger.scheduleMemoryPromptLogCleanup?.()`（**可选调用**，兼容 `memory-r8-regression.test.ts:745-754` 注入 mock logger 无该方法；若存在则先在构造器当前栈做同步轻量校验：日志路径为目录等读失败同步抛错/返回错误，保证 `memory-audit-regression.test.ts:318-328` repair warning 仍同步产生），随后将冻结段分块迁移/恢复任务排入后台调度（P1-4 `MaintenanceScheduler` 或 P0-1 最小 runAfterPaint 队列），不阻塞窗口；失败经 onWriteError/error-store 可见并保留 journal/state 重试。
  - 后台恢复任务与 `log()`/轮转/同步方法通过 P0-5 冻结段/统一段模型/同步临界区/唯一 temp 隔离，不丢并发日志行、不破坏 journal；提供 `logger.flushPendingScrub()` 供测试/诊断 await 后台完成。
- `Logger.redactMemoryPromptLogs()` 流程：
  1. 无日志文件 → 直接返回（首次启动零开销）。
  2. 读 `logs/.scrub-pending.marker` / `.scrub-pending.json` / `.scrub-journal.json` / `.scrub-pending.prev.json` / `logs/.scrub-state.json`：**先判完成残留（state fingerprint 匹配、completedGeneration 覆盖所有残余有效 gen，且全部残余 pending 文件可解析且 gen ≤ completedGeneration；任一不可解析/未知 gen 残骸且非 corruptRecovery 时不得走完成残留而进入 pendingUnknown）→ 普通幂等清理残余（corruptRecovery 移入 `.corrupt-<ts>/`）后按无 pending 继续，不报 pendingUnknown/不丢行**；否则存在 pending 副本 → 按 §3.0/P0-5 取有效副本并集+max generation 完整恢复（secret + session 多形态哈希删除，冻结段分块），成功后**先写 state（completedGeneration=G）并读回→删副本→删 marker**；**至少一个有效 pending 副本时，读日志 (`Logger.log`) 用含全部 pending 的 safeSnapshot 脱敏不抛错不丢行；`redactMemoryPromptLogs/export/恢复/启动迁移` 阻断并报告；所有 pending 副本损坏/缺失但存在 pending 文件/标记且非完成残留（pendingUnknown）时 `Logger.log` 仅写安全占位+报警，`Error/Audit` 读/写抛 `PRIVACY_PENDING_UNKNOWN` fail-closed；显式 `confirmCorrupt` 先清洗校验+写 corruptRecovery state，再 rename/move 原文件到 `.corrupt-<ts>/` 保留证据，记录丢失 pending patterns + session 两类警告后恢复（见 §3.0/P0-7）**；marker 缺失/指纹不匹配且 registry 有 patterns → 一次全段迁移（见 P0-5 #5）；无差异不重写只写 state；有差异逐段唯一 temp+rename 原子替换并校验 `outputPreservesSecret`，全部成功按同样 state 先写后清；失败保留 pending/journal/旧 state。
  3. 无 pending/迁移需求时：对每个保留段做 `includes('memory prompt block appended to saddle')` 快速扫描；无匹配段不解析/不重写；有匹配段才逐行过滤（只删该 msg）并用 live snapshot 脱敏后原子重写；无匹配总耗时 <50 ms。
- `SPARKII_AUDIT_RETENTION=off` 不得跳过日志隐私清理/迁移（与审计保留开关无关）。

#### 语义不回归证明
- 旧 0.2.4 日志的 memory prompt 行清理、旧 registry 明文兜底（B2）由迁移/恢复覆盖；无匹配正常日志零重写；有匹配才过滤+脱敏；格式/行序/换行不变。
- 未完成清理期间读/导出/新写入实时脱敏（live snapshot 含有效 pending 副本，P0-5/P0-7）；磁盘清理未完成有 state/pending/journal 可重试，不永久留明文；有效副本损坏时读仍安全、恢复/导出阻断；全副本损坏且非完成残留 pendingUnknown 保守 fail-closed 而不静默丢。
- 现有 `logger.test.ts` 同步直调语义与 `memory-audit-regression` 构造器同步失败 warning 保留；后台化只改变启动路径调度，不改变直调 API 结果/错误。
- 与 P0-5 轮转/多段/并发语义一致：全部保留段覆盖，journal 未清/损坏时禁止删除 oldest（仍允许冻结/轮转 active 并按 5+pendingFreezeCount 软上限），后台冻结段不丢并发日志行。

#### 否定式断言
1. 743 KB 真实日志副本且 state 已匹配：`redactMemoryPromptLogs` 耗时 **<50 ms**、文件 mtime/inode/hash 不变、无 cleanup temp；删掉快速短路会退回 48 s 重写。
2. 旧版本数据副本（无 state，registry 含 secret，日志含明文）：触发恢复后 raw bytes 不含 secret、state 写入；第二次启动零重写；删掉升级迁移会失败。
3. 含 `memory prompt block appended to saddle` 行 + secret 行的日志：清理后 prompt 行消失、secret 脱敏、JSONL 可解析。
4. 含 pending/journal 的崩溃现场（含 sessionIdHashes）：恢复执行 secret 重写 + sessionId 行删除（全部保留段，原始 ctx.sessionId 先匹配再脱敏）；失败注入保留 pending/journal；单副本损坏时不被覆盖/从有效冗余副本取全部 pending；全副本损坏且非完成残留 pendingUnknown 不当无 pending（读阻断/安全占位）；**完成清理中途崩溃（state 写后/删除副本各步/删 marker 后）重启不误 pendingUnknown、不丢行、不误报丢失警告**；`confirmCorrupt` state 写后/quarantine 中途重启不复发且证据保留；删掉 state 先写/完成残留/移动隔离会失败。
5. 后台迁移/恢复每个 yield 点并发 `log()`（含 error）/`registerSecret`/`redactSession`/轮转：无行丢失、新行无 secret、journal 操作无丢失、无 temp 冲突；MemoryService 构造器在日志路径为目录时仍同步产生 warning；直调 `redactMemoryPromptLogs/redactSession` 立即生效。
6. 隔离热启动带真实日志副本：P0-A 完成后窗口 **≤8.5 s**（基线 6.27+2 s）；后台块主线程阻塞 <100ms；不得在日志导出/读取中看到明文。

#### 测试计划与目标
- 单测：`logger.test.ts`、新增 `logger-startup-cleanup.test.ts`（无文件/已迁移快路径/旧版本迁移/prompt 行/journal 崩溃/损坏 state/失败注入）。
- 真实性/集成：隔离临时目录复制真实 743 KB 日志测启动→窗口与日志 mtime；`sparkii:diagnostics` 读取安全；迁移后 raw 文件 secret 搜索为空。
- 回滚/风险：低-中（启动后台化可能延迟磁盘清理，但读路径实时安全）；回滚恢复启动重写/长耗时但不解除隐私保护。

---

### P0-2 平台刷新同 Key 幂等（闭合 B1/B4/B12）

#### 根因复述
- `refreshFromPlatform` 对 `api_key` 配置每次无条件 `await storeKey(parsed.key, owner)`（`platform-llm.ts:823-824`）；`storeKey` 每次 `registerSecret`（522-525）并写两条 DPAPI（527-528）；`registerSecret` → `runtime.ts:499-507 onSecret` 同步全量日志/审计/错误/会话脱敏（39–54 s + 16.1 s）。同 Key 未变化仍重复全量工作，周期 300 s。

#### 具体改动点（before → after）
1. **分离 registered 与 persisted 状态（B4）**：`PlatformLlmController` 新增字段（仅内存）：
   - `registeredKey?: string; registeredOwner?: string`（表示 `onSecret` 已对所有 store 成功登记）；
   - `persistedKey?: string; persistedOwner?: string`（表示 `secrets.set(PLATFORM_LLM_KEY)` 与 `secrets.set(PLATFORM_LLM_KEY_OWNER)` 两条均成功）。
   - `storeKey(key, owner)`：
     1. 内存当前 `this.key=key; this.owner=owner`（配置状态立即生效）；
     2. `needRegister = !(registeredKey===key && registeredOwner===owner)`；**此外即使 registered 匹配，只要任一 store `hasPendingJournal()/hasPendingBackfill()/journalCorrupt/pendingUnknown`（含 `Logger.hasPendingScrub()`，或 `PendingScrubRegistry` 报告 pending），也必须进入恢复/重试**（`needRecover = anyStoreHasPendingPrivacyWork()`，单飞）；`Logger.hasPendingScrub()` 为真时只触发后台 `flushPendingScrub()`/pending 重试，**不重新调用 `registerSecretWithJournal` 冻结/重写 journal**（若必须调用则幂等返回 pending，见 P0-5）；调用 `onSecret` 得到 `{ok,pending,failed}`（契约见下）；**仅当 `ok===true` 才设置 `registered*`（pending 可存在）**；`ok===false`/`failed` 时保留不匹配并仅对真正 failed 输出 `platform_llm_secret_register_failed` warn；**pending 不算失败、不 warn**，由每次刷新/周期 scheduler 检测 pending 并单飞重试直至清 pending/journal/state；pendingUnknown 只报警不反复尝试登记（需显式恢复）；下次刷新/定时重试再登记（不能在进程生命周期永久跳过）；
     3. `needPersist = !(persistedKey===key && persistedOwner===owner)`；若 need：**逐条独立 try**：写 KEY 成功后记录 `persistedKey`（仍在 owner 未成功时 `persistedOwner` 置 undefined，确保下次重试两条或至少补齐 owner），写 OWNER 成功后记录 `persistedOwner`；任一条失败 warn 且不把两条整体标记完成；下次刷新重试（幂等覆盖写，修复“写一半”）。
     4. 两条都成功后可记录 `persistedKey/owner`（失败时仅记录已成功那条或干脆都清空强制下次重试两条；设计取“失败时清空 persisted*，下次两条都重试”，最简单安全）。
   - `readStoredKey(owner)`：保留现有返回 key/null 语义；仅当 `registeredKey===storedKey && registeredOwner===owner && !anyStoreHasPendingPrivacyWork()` 时跳过 `registerSecret`，否则执行登记（登记抛错时按现有 catch 语义 warn 并返回已有 storedKey/null；不置 `registered*`，下次刷新重试，不能泄露）。
   - `onSecret` 回调（`runtime.ts:499-507`）：契约见下方第 2 点 `{ok,pending,failed}`；未提供/void 按 `{ok:true,pending:[],failed:[]}`（兼容单测/无 logger 场景，避免永久重复登记）；生产 `runtime.ts` 的 `onSecret` 逐 store 独立 try（保持“单 store 失败不阻断登录/刷新”），汇总 `{ok,pending,failed}`；Logger 使用 `registerSecretWithJournal` 后台回填（pending）；真正失败/阻断才记 `platform_llm_secret_register_failed` 可见日志。
   - `clearForLogout`/`deleteStoredKey` 清空 `this.key/owner` 时同时清空 `registered*/persisted*` 四个状态字段（避免跨账号代际误跳过）；key/owner 变更自然不匹配。
   - 周期 retry：`MaintenanceScheduler`（P1-4）或 P0-A `schedulePrivacyRecovery` 对仍存在的 pending journal 做有界周期重试（单飞防重入；不必等下一次 5 分钟 platform 刷新；Logger 走 `hasPendingScrub()`/`flushPendingScrub()` 单飞，不重复冻结/写 pending）；`storeKey` 每次刷新也检查 pending。
2. **`onSecret` store 幂等与失败重试（B1）**：
    - **`onSecret` 返回契约（V3-B3 融合，非阻塞 #4 明确）**：`onSecret?: (secret) => boolean | {ok:boolean; pending?:string[]; failed?:string[]} | void`；未提供/返回 void → `{ok:true,pending:[],failed:[]}`；boolean 按 ok 映射。
     - `ok=true` 当且仅当全部 store 完成**登记安全临界部分**（写/合并冗余 pending+journal、合并 live snapshot/pending、必要 registry/DB 登记，无 journalCorrupt/pendingUnknown/阻断）；`pending` 列出仅剩磁盘回填待后台的 store（如 Logger `registerSecretWithJournal`、Audit cooperative backfill）；`failed` 列出真正失败/阻断 store（含 journalCorrupt/pendingUnknown）。
     - `pending` **不**算失败：不触发 `platform_llm_secret_register_failed` warn；平台可置 `registered*`（登记安全已达），但仍通过 `anyStoreHasPendingPrivacyWork()` 在每次刷新/周期 scheduler 单飞触发恢复，不重复全量登记、不阻塞 5 分钟刷新；只有 `ok=false`/failed 才警告并保留 `registered*` 不匹配。
   - `Logger`：生产 `runtime.ts` onSecret 调 **`registerSecretWithJournal([secret])`**（同步登记/冻结<100ms + 后台分块回填，返回 `{ok,pending?,failed?}`）；直接同步 `registerSecret` 保留给测试/兼容（完整同步立即生效）；journalCorrupt 时返回 failed（读仍安全）。
   - `AuditStore`：调用 P0-7 的 `redactTextsCooperative`/`registerAndBackfill`，入口先恢复 journal；无变化且 marker 匹配 → <10 ms；登记写入成功后 `ok=true,pending` 直至回填完成；失败/损坏返回 failed 并保留 pending/journal。
   - `ErrorStore`：按 P0-7 同步 + pending；成功返回 ok（同步完成）；失败返回 failed。
   - `ChatSessionStore.registerRedactions`：按 P0-7 判重；失败返回 failed。
   - 任一 store 真正失败/阻断：平台不置 `registered*`，下一次 5 分钟刷新/周期重试重新调用 `onSecret`；若仅 pending：`registered*` 可匹配，但 `storeKey` 每次检查 `anyStoreHasPendingPrivacyWork()` 并单飞重试恢复；不会出现“模式已落盘但回填失败永久跳过”。
3. **`storeKey` 不再重复写 DPAPI**：同 key/owner 时 `persisted*` 匹配 → 0 次 `secrets.set`；首次写入两条各 1 次（共 2 次）；失败后下次重试 2 次直到成功。
4. **平台刷新其他行为保持**：仍每 5 分钟 `bootstrap()` + `/client/llm`；`platform_llm_config_loaded` 仍记录每次（日志会追加新行，B12 修正）；`emit()`/`syncPiModelConfig()` 保留（可内容比较跳过无变化 `models.json` 写，最终内容一致）。

#### 语义不回归证明
- **同 Key**：最终 `this.key/owner/config`、PlatformLlmView、`models.json` 内容与旧实现一致；每次 `platform_llm_config_loaded` 仍记录；无重复日志/审计回填；无重复 DPAPI 写。
- **换 Key/换账号/登出/失效**：owner/key 不匹配必然触发 `registerSecret` + 持久化；`clearForLogout` 清 registered/persisted；`platform.llmKeyOwner`/账号代际校验、旧 key 清理、平台 ticket 不进日志等契约不变（I5/I6）。
- **DPAPI 失败可恢复（B4）**：`persisted*` 仅两条都成功后匹配；首次失败后下一次刷新继续 `secrets.set`，不会进程内永久跳过；两条 set 均幂等覆盖；半写场景下次两条都重写。
- **隐私 fail-closed**：新 secret 首次登记全部 store 先写冗余 pending sidecar+journal/live pending/必要 registry 实时脱敏；生产 Logger 只同步登记/新 generation 首次冻结+后台回填（`registerSecretWithJournal`），pending 幂等重试不重复冻结/不突破 `5+pendingFreezeCount` 软上限；`onSecret` 明确返回 `{ok,pending,failed}`：仅真正失败/阻断 `ok=false,failed` 才不置 `registered*`；pending 不误报登录故障但周期/刷新继续单飞重试；单个 pending 副本损坏读仍安全，所有副本损坏且非完成残留 `pendingUnknown` 保守 fail-closed，写/导出阻断 failed。
- **平台契约/IPC**：平台 IPC 频道/状态/错误码不变；网络请求频率不变；Key 仍只存 keyring/内存。

#### 否定式断言（v2 修正 B12）
1. 模拟同 key/owner 连续 3 次刷新（测试同日多次 `refreshFromPlatform`/`storeKey`）：
   - 日志文件**旧前缀字节与 inode 不变**，仅追加预期的 `platform_request`/`platform_llm_config_loaded` 行；无 cleanup temp、无整文件 rewrite（spy `Logger.registerSecret`/rewrite 不执行）；
   - `AuditStore.redactTexts`/`ErrorStore.redactTexts`/Logger 登记入口不执行全表扫描/重写（spy 或 SQL SELECT 计数 0，文件 mtime 不变）；
   - `secrets.set` spy 次数：首次 KEY+OWNER **2 次**，后续刷新 **0 次**；删掉幂等会失败。
2. `secrets.set` 首次失败（KEY 失败或 OWNER 失败）：下一次同 key 刷新必须重试 `secrets.set`，最终 `persistedKey/owner` 匹配；同 key 第二次刷新后若成功则之后 0 次；删掉 persisted 状态会导致第二次不重试，测试失败。
3. 换 owner/key 刷新：`registerSecret` 与两条 `secrets.set` 必须执行；日志/审计/错误/会话新 secret 生效；跨账号旧 key 不复用（现有 `platform-llm`/`platform-session` 测试）。
4. 部分 store 失败注入（如 Logger journal 写失败/Audit registry 失败/journalCorrupt）：`onSecret` 返回 `{ok:false,failed:[...]}`、`registered*` 不置位并 warn；下一次同 key 刷新/定时重试补齐；失败期间读路径实时脱敏无明文（live snapshot 含 pending / safeSnapshot）；即使 registry 写失败但 journal 已写，输出仍无 secret。
5. **pending 后台重试/不误导（V4-B3/V5-B2）**：`onSecret` 在对 Logger/Audit 登记安全但回填 pending 时返回 `{ok:true,pending:['logger','audit'],failed:[]}`；`registered*` 可置位；不输出 `platform_llm_secret_register_failed`；每次刷新/周期 scheduler 检测 pending 走 `Logger.hasPendingScrub()` 单飞重试直至清 pending/journal/state，**多次重试不重复冻结当前段/不重复写 pending/registry、pendingFreezeCount 不增**；正常日志总段数保持 ≤5，pending 期间按声明软上限 `5 + pendingFreezeCount`（新 generation 或 active 超阈轮转各至多 +1），恢复后 `pruneToCap` 回 ≤5；后台耗时 <500ms；若后台失败下一次可重试；平台 `platform_llm_config_loaded` 空窗 <500ms；生产日志新 secret 同步块 <100ms（不随日志 80MB 增长）。
6. 15 分钟运行（真实/加速注入 scheduler）：`platform_request bootstrap`→`platform_llm_config_loaded` 空窗 **<500 ms**（原 33.9–65.0 s），无与 300 s 对齐的 >100 ms event-loop lag；删掉幂等回退长阻塞。
7. 登记文件损坏/symlink/journal 损坏：Logger/Audit/Error 仍 fail-closed 抛错/阻断；不得因幂等快速路径绕过（现有损坏测试 + 新增 spy）；`onSecret` 未提供时按 ok:true 不造成无限重试（mock 兼容测试）。
8. 重置/跨账号：`clearForLogout`/`deleteStoredKey` 后四个 registered/persisted 状态字段清空；换账号/换 key 必须重新登记与持久化。

#### 测试计划与目标
- 单测：`platform-llm.test.ts`、`platform-llm-runtime.test.ts`、`platform-session.test.ts`、`logger.test.ts`、`privacy-redactions.test.ts`、`audit.test.ts`、新增 `on-secret-idempotency.test.ts`（真实 Logger/Audit/Error temp 副本：同 key 无重写/仅预期日志追加/DPAPI spy 2→0/失败重试/部分 store 失败重试）、`platform-llm-key-persist-retry.test.ts`。
- 基准/真机：743 KB 日志 + 29,738 行 audit 副本同 key 重复 10 次：每次 <50 ms（严格 <10 ms store 入口；含日志追加与 IPC 可放宽到 <50 ms 硬阈值，失败即阻断）；15 分钟运行日志空窗 <500 ms；平台聊天/流式/退出/换号回归。
- 回滚/风险：中高（平台 Key/账号）；状态分离 + 矩阵测试；回滚恢复每 5 分钟长阻塞但不影响登录正确性。

---

## 4. P0-B 详细设计（P0-3 → P0-4 → P0-6）

### P0-3 首次启动 runtime provisioning 后台化 + 启动页 + 文档解析懒加载（闭合 B6/V3-B1 + 非阻塞 #1）

#### 根因复述
- `index.ts:268 await ensureRuntime` → `runtime-provision.ts:49-63`：Portable Git SFX 解压（实测 83,930 ms）、document-parse SHA-256（2,311 ms）+ 解压（15,451 ms）；`index.ts:276 await verifyRuntime` 再 spawn 4 进程 ~2 s；都在 `BrowserWindow`（`index.ts:324`）与 `show()`（`index.ts:437`）前。
- `document-read.ts:342-353,417-420` 已有按需 `ensureDocumentParse()`，启动期 eager 解压非必需；但缺少并发单飞/失败清理。
- **V2-B3**：打包版按需路径 `document-read.ts:543,420` 默认 `ensureDocumentParse()` 不传 resourcesPath；`document-parse-layout.ts:52-58,68-84` 只查 env override + 源码相对候选（打包后相对路径指向 asar 内而非 `resources/runtime/document-parse`），找不到 archive 时静默 return，新装文档解析/OCR/预览永久 NOT_READY；`document-parse-modules.ts:43-45` 的 modules catalog 同样依赖相对 `import.meta.url`。
- **B6**：`ipc.ts:905` 把 `rt.security.hostShellReport.status === 'available'` 固定成 `allowShellExecution` boolean；`runtime-action-router.ts:392` 在策略前用 `!== true` 拒绝 `SHELL_DISABLED`；`runtime.ts:652,675,684-693` 的 `hostShellReport`/`platformReadyFor` 是装配期快照。现有 `legacy-shell-retirement.test.ts:68` 正则断言旧表达式。

#### 具体改动点（before → after）
1. **启动页（splash）**：
   - 新增 `apps/desktop/public/boot.html`（Vite 构建进 `dist/boot.html`；纯 HTML/CSS，无 preload API 调用；显示应用名/正在准备运行环境/错误重试文案）。
   - `app.whenReady()`（`index.ts:261-439`）新顺序：
     1. 单实例锁保持提前（现有 `requestSingleInstanceLock` 不动）；`dataDir`/`Logger`/`loadSettings`（快速）；
     2. 创建 `BrowserWindow`（`show:false` 原安全配置），加载启动页并显示：
        - 生产：`win.loadFile(join(__dirname,'../../dist/boot.html'))` → `win.show()`（目标 ≤3 s 可见）；
        - 开发态 `VITE_DEV_SERVER_URL` 或 boot.html 不存在：用内联 `data:text/html` 启动页（或直接 dev server 加载），不依赖缺失文件；
     3. 启动后台任务：`ensureSearchTools` 先独立执行（8 MB，秒级，让 `runtime/tools` 尽早可用）；Portable Git 解压任务并行启动；`assemble` 不再等待 runtime 解压（见下）；
     4. `assemble` 完成后 `registerIpc`、安装导航守卫（必须在 `loadFile` 应用页前）、`win.loadFile(dist/index.html)`、`applyWindowBackground`；窗口从启动页切到应用；
     5. 启动页期间 `before-quit`：注册 abort/cleanup（终止进行中的 provisioning 子进程：给 `ensureRuntime`/extract `AbortSignal`，child.kill；保留部分目录，下次重试；不阻止退出）；不挂载尚未就绪的 rt 钩子前确保 `before-quit` 安全（已挂的 update 钩子等按现有顺序）。
   - 若 `assemble` 失败：启动页显示可读错误（通过受控 `executeJavaScript` 更新文本或错误 HTML），并写主进程日志；不白屏。
2. **拆分 runtime provision + 文档解析按需**：
   - `runtime-provision.ts`：导出 `ensureSearchTools`（先执行，独立单飞）、`ensurePortableGit`（仅 Portable Git，单飞，overridable deps 测试）、`verifyRuntime` 不变；`ensureRuntime` 保留为兼容包装但默认不再 eager 调用 `ensureDocumentParse`（或加 `{includeDocumentParse?: boolean}` 默认 false）；`index.ts` 不再 `await ensureRuntime` 在窗口前；provisioning 完成后执行 `verifyRuntime` 写 `runtime verify` 日志（失败写 `runtime ensure failed`，msg 兼容）。
   - **V2-B3 打包路径修正**：`document-parse-layout.ts`
     - 统一 `resolveResourcesPath(env, opts.resourcesPath)`：显式 `opts.resourcesPath` > `env.SPARKII_RESOURCES_PATH` > `(process as {resourcesPath?:string}).resourcesPath`（纯 Node 单测下为空则跳过该候选，保留仓库候选：`apps/desktop/runtime/document-parse`/`runtime/document-parse` 以及通过稳定 base 计算的 `runtime/document-parse`）；
     - `documentParseArchivePath`/`documentParseChecksumsPath`/`ensureDocumentParse` 均使用该 resolved resourcesPath；`document-read.ts:543,420` 默认 `ensureDocumentParse` 显式传 `{resourcesPath: process.resourcesPath}`；`document-parse-modules.ts` 的 `defaultModulesCatalogPath(resourcesPath?)`、`listDocumentParseModules/downloadDocumentParseModule/importDocumentParseModule` 接受/默认 resourcesPath（打包取 `resources/runtime/document-parse/modules.json`，开发/测试保留仓库候选）；IPC `listDocumentParseModules`/`importDocumentParseModule`/`downloadDocumentParseModule`（`ipc.ts:5727-5751`）在写 models/下载导入前 `await ensureDocumentParse(process.env,{resourcesPath:process.resourcesPath})`（若尚未解压则先准备，失败返回既有错误）；禁止向未解压 models 目录写入（先确保目录/READY）。
     - **V3-B1/V4-B1 打包资源落地**：`apps/desktop/electron-builder.config.mjs` 的 `extraResources` 与现有 archive/checksums 并列**仅新增以下三项**：①`{from:'runtime/document-parse/modules.json', to:'runtime/document-parse/modules.json'}`；②`{from:'runtime/document-parse/README.md', to:'runtime/document-parse/README.md'}`；③`{from:'runtime/document-parse/licenses', to:'runtime/document-parse/licenses'}`（源仓库这三者均存在；不改变其他 extraResources）；源文件 `apps/desktop/runtime/document-parse/{modules.json,README.md,licenses/**}` 必须随包进入 `resources/runtime/document-parse/`；`prune-packaged-artifacts.mjs` 保留清单明确包含 `runtime/document-parse/modules.json`、`checksums.json`、`README.md`、`licenses/**`，不得按 `*.json`/`*.md` 通配误删；打包断言按实际 `extraResources` 清单逐项校验存在（含 README/licenses），避免“断言要求但未打包”。
   - `document-parse-layout.ts:108-123` `ensureDocumentParse` 增加模块级单飞：`Map<key, Promise<void>>`（key=dest+archive+checksum）；同一时刻并发调用共享 Promise；**失败时 `finally` 从 map 删除**（不能缓存 rejected promise），下次调用重试；成功后可缓存已完成（或 `needsDocumentParse` 短路）；解压前 `mkdirSync(dest)` 仍保留（不能删除用户 optional models）；失败不写 READY，不伪装成功；错误向上抛出保留原错误语义。
   - `document-read.ts` 继续按需 `ensureDocumentParse()`；`getDocumentParse`/`listDocumentParseModules`（`document-parse-supervisor.ts:273-292`、`document-parse-modules.ts:99-110`）未就绪状态（V2 非阻塞 #2）：**不新增必填字段、不改变现有精确返回**（`ipc.test.ts:5851-5864` 期望 `{status:'stopped',waiting:[]}`；`DocumentParseSnapshot`/设置页 pane 维持既有 5 种 status）；未就绪时复用既有 stopped/idle 语义 + 既有 `DOCUMENT_PARSE_NOT_READY` 错误文案/设置提示；不谎报可解析；模块列表 `installed/canDownload` 现有结构不变（未解压时 `installed` 不误报）；下载/导入前 ensure 等待/失败提示。
     - 文档解析首次使用仍按 `document-read.ts` 报错路径 `DOCUMENT_PARSE_NOT_READY`/`DISK_FULL` 不变。
   - `sparkii:diagnostics`（`ipc.ts:6690-6696`）：`runtime: await verifyRuntime(process.env)` 改为返回缓存的最近验证结果（provisioning/定时验证更新；未开始/无 runtime 返回现有 `{ready:false,error:'runtime not provisioned'}` 保持既有测试形状；runtime 存在但 verify 尚未完成返回**完整 RuntimeVerification 形状**：`{ready:false, root, bashPath, fdReady, rgReady, versions, error:'runtime verify pending'}`（root/bashPath/versions 等由当前已解压/已知 provisioning 状态填充且不 spawn 新验证；所有字段齐全，既有 diagnostics IPC 测试/UI 预期不破坏），避免诊断页阻塞 spawn 4 进程/瞬时误报；缓存结果只在真实 `verifyRuntime` 成功后更新 `ready/versions`，pending 不缓存为已验证。
   - `verifyArchiveChecksum`/大归档：流式 SHA-256 已异步分块；T0/测试用 88 MB 归档测 event-loop lag，若 >50 ms 在 `hash.update` 每 N 个 chunk `await setImmediate`（保持哈希结果/校验错误不变）。Portable Git 解压/文档解压子进程本身不阻塞事件循环（spawn 异步），仅等待不阻塞窗口。
   - `knowledgeScrub.sweep()` 启动时 `void`：改为 P1-4 空闲调度/或在启动页切换后启动；先测 H5；不阻塞首屏；结果/error-store 语义不变。
3. **动态 shell 就绪（闭合 B6）**：
   - `security/host-shell.ts`：`HostShellAdapter` 契约（`packages/approval/src/security/host-shell.ts:34-38`）扩展同步 `canRun?(): boolean` 或 `canRun(): boolean`（建议必填/更新全部实现与测试桩：`apps/desktop/test/ipc.test.ts:8912`、`host-shell-adapter.test.ts`、`host-shell-integration.test.ts`；避免 typecheck 失败）；`createHostShellAdapter` 实现 `canRun()` = `platform==='win32' && existsSync(helperPath) && existsSync(bashPath)`（与 `helperMissing()` 同一判据）；`probe()` 仍返回完整 `HostShellProbeReport`（backend/status/executionBoundary/version/limitations 全部字段，`runtime-assemble.test.ts:368-378` 兼容），但每次调用重新测 `existsSync` 而非缓存；`run()` 已每次 `helperMissing()` 检查。
   - `runtime.ts`：
     - `RuntimeSecurity.hostShellReport` 改为 live getter/对象内部字段原地更新：`get hostShellReport(): HostShellProbeReport` 返回按当前 `hostShell.canRun()` 计算报告（不可变字段 backend/version/limitations；status 动态）；或 `refreshHostShellReport()` 在 provisioning 完成时原地改 `status`（需所有消费点读同一对象）。
     - `platformReadyFor`（`runtime.ts:684-693`）保持对 `process.exec` 判定 `hostShell.canRun()`/live `hostShellReport.status==='available'`；不改其它能力。
   - `ipc.ts:901-905`：`allowShellExecution` 传 **`() => rt.security?.hostShell.canRun() === true`**（动态谓词），不再传静态 boolean；`ipc.ts:969` `backend` 读 live report；`ipc.ts:1082` sandboxVersion 读 live/常量不变；如还有其它 `hostShellReport.status` 消费点（设计已列 905/969/1082，实施时用 `rg hostShellReport` 全查）统一改动态。
   - `security/runtime-action-router.ts`：`RuntimeActionRouterOptions.allowShellExecution?: boolean | (() => boolean)`（`runtime-action-router.ts:92`）；求值处（`392`）：`const allowed = typeof options.allowShellExecution === 'function' ? options.allowShellExecution() : options.allowShellExecution === true; if (action.capability === 'process.exec' && allowed !== true) ...`；每次动作请求重新求值。
   - `test/legacy-shell-retirement.test.ts:68`：更新正则断言为“runtime 存在动态就绪判断（如 `hostShell.canRun`/live `hostShellReport`）且 `platformReadyFor` 的 `process.exec` 依赖它，不依赖 AppContainer/sandbox”；仍保留 `researchSandbox` 不参与 readiness 的原意（`not.toMatch(/researchSandbox.*status|sandboxCapabilityDecision/)` 等）。
   - 加测试：空 runtime（bash 未解压）`assemble` 后 `allowShellExecution()` false → `runtime-action-router` 返回既有 `SHELL_DISABLED`；解压出 bash/helper 后同进程 `canRun()` true、同一 router 实例下一次 `process.exec` 成功（无需重建 runtime/重启）。启动前/解压前 `process.exec` 不会误放行。

#### 语义不回归证明
- **权限/沙箱**：runtime 未就绪时 process.exec 仍被 `SHELL_DISABLED` 拒绝，无越权；`hostShell.run` 自身每次 existsSync 检查 + Job Object 边界不变；`researchSandbox` 不参与 readiness；其它能力（fs/connector/memory）判定不变；审批/审计拒绝仍发生（router 在 deny 前 auditDenial 保持）；`HostShellAdapter` 接口/测试桩同步更新后类型检查通过且 live report 字段完整。
- **文档解析**：按需单飞成功/失败/重试语义；错误码/磁盘空间检查/进度/取消/子进程 idle/quit 清理不变；`document.read` 无 runtime 时先 NOT_READY（`fallbackable` 语义不变）而不是崩溃；用户 optional models 不被清理；`listDocumentParseModules` 不因未解压误报已安装。
- **打包按需路径（V2-B3/V3-B1/V4-B1）**：`resourcesPath` 解析在 Electron 打包态默认命中 `resources/runtime/document-parse`，开发/单测/override 路径仍工作；`modules.json`/`checksums.json`/`README.md`/`licenses/**` 均通过 `extraResources` 显式复制（三项新增条目）且不被 prune 误删；modules catalog 可读可解析 baseline/seal/formula/chart；模块 catalog/models 写入仅在确保解压后发生；不改变校验和/错误码/磁盘空间检查。
- **启动/窗口/导航**：splash 无 API、无 Node；导航守卫在应用页加载前安装；外链仍系统浏览器；主题背景加载后应用；单实例锁/退出钩子顺序保持；开发态路径不等缺失文件。
- **数据/运行时**：Portable Git/document-parse 路径、checksum、7z 参数、目录布局不变；只改调度与单飞；解压失败日志可见；不删除已有文件。
- **诊断 IPC**：`sparkii:diagnostics.runtime` 字段形状保持（RuntimeVerification），未就绪/已就绪值准确，不因缓存而谎报 ready（验证结果只在真实 verify 成功后更新）。

#### 否定式断言
1. 隔离清空 `SPARKII_RUNTIME_ROOT` + 新 data 启动安装版：启动画面/窗口可见 **≤3 s**；后台日志含 provision start/complete；`runtime/tools/fd.exe/rg.exe` 在各 ~3 s 内已复制可用（早于 Portable Git 完成）；删掉启动页/后台化/先复制工具会失败。
2. runtime 未就绪时经 IPC/工具调用 `process.exec`：返回既有 `SHELL_DISABLED`/未执行，审计拒绝仍产生；解压完成后同进程同一 router 再次调用成功；删掉 `allowShellExecution` 动态谓词会失败（B6 测试）。
3. 并发两次 `ensureDocumentParse()`（含一次失败注入）：成功场景哈希/解压 spy 各 1 次；失败场景第一次 rejected、map 清空、第二次重试并成功（不会永久失败）；`needsDocumentParse` 仍准确；删掉 finally 清理或单飞会失败。
4. **V2-B3/V3-B1/V4-B1 打包态按需解压与 catalog/许可**：隔离空 `SPARKII_RUNTIME_ROOT` + 安装版（打包 resourcesPath，不设 repo archive override）首次 `document.read`/`importDocumentParseModule`/`downloadDocumentParseModule` 触发 SHA-256 + 解压，生成 READY，解析成功；**packaged smoke 断言 `defaultModulesCatalogPath()` 位于 packaged resources、文件存在、解析出 baseline/seal/formula/chart，`listDocumentParseModules` 未解压不误报已装，下载/导入手动路径能找到 catalog；同时断言 `resources/runtime/document-parse/README.md` 与 `licenses/**` 存在（与 extraResources 三项清单一致）且未被 prune 删除**；缺失 archive/modules.json/README/licenses/override 路径/单测显式 resourcesPath 分支分别覆盖；若只查相对 `import.meta.url` 候选或 extraResources 漏 modules.json/README/licenses 会失败。
5. `document.parse` 未就绪状态：`getDocumentParse` 现有精确返回形状（`{status:'stopped',waiting:[]}`）不变、不谎报已装；下载/导入前 await ensure；未解压时不会向 models 写入 optional 包；删掉检查会失败；诊断 runtime 未验证时返回 pending 而非误报 not provisioned/不谎报 ready。
6. 88 MB document-parse SHA-256 基准主线程 lag **<50 ms**（流式/chunk yield）；诊断 IPC 不再因为调用 `verifyRuntime` 在未就绪时 spawn/阻塞；删掉缓存/分块会失败。
7. 开发态 `VITE_DEV_SERVER_URL` 启动无 `dist/boot.html` 仍能正常显示并加载；启动页期间退出不留下未清理的 provisioning 子进程（spy/kill 断言）；`HostShellAdapter`/`ipc.test`/`host-shell-*` 桩更新后 typecheck 与测试全绿。

#### 测试计划与目标
- 单测：`runtime-provision.test.ts`、`runtime-checksums.test.ts`、`runtime-layout.test.ts`、`runtime-assemble.test.ts`、`document-read`/`document-parse`/`snapshot` 相关测试、新增 `document-parse-singleflight.test.ts`、`runtime-dynamic-shell-ready.test.ts`、`legacy-shell-retirement.test.ts`（更新断言）、`boot-splash` 集成/烟测。
- 真机隔离：①全新 runtime 首启：画面 ≤3 s，后台解压完成后工具/文档解析就绪，日志记录；②已有 runtime：窗口 ≤3 s；③带日志副本：P0-A 后 ≤8.5 s；④运行中断网/退出/重试：无残缺 READY 误判、无可遗留子进程；⑤process.exec 同进程就绪前后测试。
- 回滚/风险：中-高（启动顺序/权限动态判断/文档解析触发）；动态谓词 + 失败注入测试防护；回滚恢复阻塞启动但无权限放宽；若动态 shell 测试发现新消费点必须补齐，不得回退为静态 true。

---

### P0-4 更新 `startupScan` 移出首屏 + 完整后台校验（闭合 B5/B12 + 非阻塞 #3/#4）

#### 根因复述
- `index.ts:396 await setupUpdateService` 在 `win.loadFile` 前，`index.ts:245 await updateService.startupScan()`；`startupScan`（`update/service.ts:1230-1310`）→ `scanPending`（`update/local-artifacts.ts:137-181`）→ `verifyCompanion` → `verifyArtifactBytes`（`local-artifacts.ts:126`；`downloader.ts:68-88`）全量 SHA-512 345 MB（实测 3.8 s），`pending/0.2.4` 因保留当前版本策略长期存在。
- v1 的 size/mtime sidecar 校验缓存可通过篡改同长度字节 + 恢复 mtime 绕过启动扫描 `valid` 判定（B5），故 **v2 完全移除安全 memo**，不生成/读取 `verified-artifacts.ts`。

#### 具体改动点（before → after）
1. **启动顺序/就绪门**：
   - **初始化时机（非阻塞 #4）**：`setupUpdateService` 在 `win.loadFile(dist/index.html)` **之前**完成快速初始化：`resolveUpdateHmacKey(rt.keyring)`（快速；失败保持现有 fail-closed 禁用更新语义）→ `initUpdateService(deps)` → `updateService` 赋值/注册 `before-quit` guard；**仅把 `startupScan()` 延后**（`const scanPromise = updateService.startupScan().catch(err => logger.warn(...))` 并在应用/启动页显示后调度）；这样 renderer 早期调用 update IPC 时 `hasUpdateService()` 为 true 并进入 `whenReady` 等待，不会误返回 `UPDATE_DISABLED_STATE` 兜底。`startUpdateScheduling` 在 `updateService.whenReady()` 之后启动（仍遵守 90s 启动延迟）。
   - `UpdateService` 新增 `whenReady(): Promise<void>`（init 时即创建，首次 scan settle/abort/异常/未启动均确定 resolve；暴露 `startupScan` 单飞 promise；`whenReady` settle 后再次调用仍立即 resolve）；`checkForUpdate/downloadUpdate/installUpdate/deferUpdate/skipUpdate/clearDownloaded/refreshTiming/getState/getSettings/saveSettings/resetInstallId` 等所有状态/动作入口在动作前等待 `ready`（异步等待不阻塞事件循环；`getState` ready 后返回一致快照；不提前触发下载/安装）。
   - `ipc.ts:7187-7188 withUpdateService` 修正为：
     ```ts
     const withUpdateService = <T>(fallback: T, fn: (s: UpdateServiceLike) => Promise<T> | T) =>
       async (...args: unknown[]): Promise<T> => {
         if (!hasUpdateService()) return fallback;
         const s = getUpdateService();
         await s.whenReady();
         return fn(s, ...args);
       };
     ```
     `UpdateServiceLike` 类型与 `apps/desktop/test/update-ipc.test.ts` 的 fake service 补 `whenReady(): Promise<void>`；`ipc.ts:7200-7201 getAppVersion` 同样经 `withUpdateService`（或先 `await s.whenReady()`）保持一致（版本显示最多等后台扫描完成，通常 <4s 且不阻塞窗口；若 `hasUpdateService` 为 false 仍返回 `app.getVersion()` 兜底不变）。
   - `startupScan` 背景异常仍写原 index catch 可见日志（`update service setup failed`/warn 等）；失败不得产生 unhandled rejection；`phase`/错误事件照旧。
   - **Abort 语义细化（非阻塞 #3/#8）**：`verifyArtifactBytes(filePath, expectedSha512, expectedBytes, opts?: { signal?: AbortSignal })` 返回值增加 `{ ok:false; reason:'ABORTED'; aborted:true }` 判别（或抛 `AbortError` 统一映射），仅当 `signal.aborted`/读流被 abort 时返回 ABORTED，**不当作 ARTIFACT_INVALID**；`verifyCompanion` 在入口、四文件 `Promise.all` 读取 catch、JSON parse catch、签名/哈希各 await 后以及 `fail()` 入口**先检查 `signal.aborted`**：aborted 时直接返回 aborted 结果、**不调用 `fail()`/不写 `update.verify-failed`**；`scanPending` 在每次 `verifyCompanion` 后、删除/审计前检查 abort（中止不 rm、不写审计）；`startupScan` 入口/各步骤（verifyAuditChain 前后、mirror/read、scanPending 前后、verifyStartupWith 前后）检查 abort，中止时不改 `state/phase/local`、不写审计/不删包；`UpdateService` 在 `initUpdateService` 时即创建 `whenReady()` promise（即使 scan 尚未启动/被 abort/异常也有确定 settle：settle 后 `whenReady` resolve，状态为 aborted/错误可读，绝不悬挂）；`shutdown` 先 `abort()` + `await whenReady()`/scan settle（有界）再关闭 updater；中止的扫描留给下次启动完整重扫；测试注入流中 abort（含四文件读/JSON parse 阶段 abort）断言无审计/无删除/无状态写入、无未处理 Promise、whenReady 必 settle、下次重扫成功。
2. **完整校验但非阻塞（替代 memo）**：
   - `verifyCompanion`/`scanPending` 保持**每次完整** `verifyArtifactBytes`（不读任何 size/mtime 缓存，不根据元数据跳过 SHA-512）；`valid` 判定只由完整签名/清单/字节校验通过后产生；失败（非 abort）仍删除坏包并写 `update.verify-failed` 审计（`local-artifacts.ts:148-165`）；abort 走上述短路不写不删。
   - `verifyArtifactBytes`（`downloader.ts:68-88`）仍异步 `createReadStream` 流式；为满足主线程 lag：在 `for await` 每读取 N 字节（如 8 MB）或检测到连续处理超时后 `await setImmediate()` 主动让出（不改变 hash 结果/bytes 校验）；若 T0 实测 345 MB 后台流式仍导致 lag >100ms，则把哈希计算移到 `worker_threads`/`utilityProcess`（传路径+期望值，只读文件；取消 signal），主线程仅 await 结果；验收主线程 max lag **<100ms**。
   - 首屏/启动阶段不再 await 345 MB；窗口可见时间与 pending 包是否存在无关；`startupScan` 后台完成前 `state.local` 不置 `readyToInstall`（`whenReady` 门保证 IPC 等 ready；UI 不提前标可安装）。
3. **安全边界（B5 闭合）**：
   - 移除 v1 的 `verified-artifacts.ts` sidecar/`releaseSigHash`/HMAC memo 设计；不再用本地可伪造 `size/mtimeNs` 作为任何安全判定输入。
   - `runInstallTransaction` 步骤 2 仍无条件 `verifyArtifactBytes`（`update/installer.ts` 顶部注释/实现保持），不因任何启动扫描结果跳过；篡改包在启动扫描和安装前均被拒绝。
   - `pending/<currentVersion>` 保留策略不变（`installer.ts:1363-1379`，尤其 `1369-1370 compareVersions===0` 保留恢复介质）；**不得删当前版本包来规避哈希**。
   - 补充“同大小字节篡改 + 恢复 mtimeNs（Windows SetFileTime 语义/测试用 `utimesSync` 还原）”：启动扫描重新哈希 → `verifyArtifactBytes` 失败 `ARTIFACT_INVALID` → `scanPending` 删除坏包并写 `update.verify-failed` 审计；安装事务同样拒绝。
4. **同进程幂等**：若同一次进程/同一启动周期内 `startupScan` 被重复调用（IPC/额外触发），用 in-flight promise 单飞返回同一结果；不跨进程缓存、不按元数据缓存；重复调用不重复读 345 MB。`whenReady` 只在首次 scan settle 后 resolve；若 scan 被 abort/shutdown 则后续新实例可重扫。

#### 语义不回归证明
- **更新安全**：指针形态/签名/manifestSha256/签名/sequence/publishedAt/expiresAt/version/artifact name/bytes/sha512 校验与错误 reason 完全保留；每次扫描完整字节校验；安装前无条件重验；非法/坏包删除与审计保留；`STATE_TAMPERED`/审计链/`update-state.json` 格式/MAC 不动（无 sidecar 隐患）。
- **启动/行为**：窗口不受 345 MB 哈希阻塞；`ready` 前 update IPC 异步等待，不改变返回体/错误码；`startUpdateScheduling` 在 ready 后启动，仍遵守 90s 启动延迟/活跃任务/离线/退避/手动规则；后台扫描失败写日志，不阻断应用启动。
- **保留策略**：当前版本 pending 包仍保留；快照/保留清理逻辑不变。
- **退出**：扫描中退出不写半状态/不写已关闭审计/不误删包；abort 后下次正常重扫。
- **IPC**：`withUpdateService`/`getAppVersion` 经 ready 等待，channel 名/返回值结构/错误码不变（等待只是异步延迟）。

#### 否定式断言
1. **同大小 + 恢复 mtime 篡改**：写入与合法包同大小的篡改字节并将 mtimeNs 恢复原值；启动扫描必须重新完整哈希并返回 `ARTIFACT_INVALID`、删除坏包、写 `update.verify-failed`；若仍用 size/mtime 缓存会失败（直接钉死 B5）。
2. 启动窗口不被扫描阻塞：`setupUpdateService` 在 `win.loadFile` 前**仅做快速初始化（含 HMAC/initUpdateService/服务赋值）**、不 await `startupScan`（时序 spy/日志证明）；含 345 MB pending 包启动→窗口 ≤ 基线+2 s（P0-A 后 ≤8.5 s）；后台哈希期间 event-loop lag max **<100 ms**；删掉后台化/让出/worker 会失败。
3. 扫描未完成时调用 `checkForUpdate/downloadUpdate/installUpdate/getUpdateState/getAppVersion`：`hasUpdateService()` 均为 true 且全部等待 ready 后返回，不出现 `UPDATE_DISABLED_STATE` 误兜底或“未校验先标 ready/下载”；`STATE_TAMPERED` 时 ready 后仍返回对应错误；`UpdateServiceLike` fake 均有 whenReady；删掉 ready 门控/提前 init 会失败。
4. **V2 abort 语义**：扫描/哈希读流中注入 abort：`verifyArtifactBytes` 返回 ABORTED（非 ARTIFACT_INVALID），`verifyCompanion`/`scanPending` 不写 `update.verify-failed`、不删除 pending 包、不改状态/不产生未处理 rejection；`whenReady` settle、shutdown 有界等待；下次完整重扫成功；若把 abort 当 ARTIFACT_INVALID 会误删坏包测试失败。
5. 安装前篡改：即使启动扫描已通过，安装前改动 pending 包字节 → `runInstallTransaction` 仍返回 `ARTIFACT_INVALID`；删掉安装前重验会失败。
6. 保留策略：安装/清理后 `pending/<currentVersion>` 仍在（`compareVersions===0` 保留）；删掉保留断言失败。
7. 同进程重复 `scanPending`/`startupScan` 调用：`verifyArtifactBytes` 只执行一次（in-flight 单飞）；跨进程重启仍重新完整校验（无持久缓存）；删掉单飞/引入持久 meta 缓存会被测试否定。

#### 测试计划与目标
- 单测：`update/local-artifacts.test.ts`、`update/service.test.ts`、`startup-verify`/`install-startup-verify.test.ts`、`update-state-mirror.test.ts`、`update-bootstrap.test.ts`、`update-ipc.test.ts`（fake service whenReady）、新增 `update-background-scan.test.ts`（ready 门控、quit abort 无审计/无删除/无写、重复调用单飞、同大小+mtime 篡改、日志可见）、`ipc` update 包装测试。
- 真机隔离：放 345MB 真实 pending 包启动 → 窗口不被 3.8 s 阻塞；后台扫描 lag <100ms；篡改同大小+mtime 包后启动 → 删除+审计；安装前重验拒绝；退出中止无残留。
- 目标：窗口前无 `startupScan` await；后台完整扫描 ≈3.8 s（可 worker）；主线程 max lag <100ms；ready 前无 `readyToInstall`；硬阈值不达标则阻断，不用“或记录”放宽。
- 回滚/风险：中（更新安全敏感）；移除 memo 后安全面最小；后台化/abort 测试保障；回滚恢复窗口前 await（启动变慢但不破坏更新正确性）。

---

### P0-6 雷达同步错相位与主线程事务减负（闭合 B9 + 非阻塞 #5）

#### 根因复述
- `RadarSyncCoordinator` 默认 `RADAR_SYNC_INTERVAL_MS=300_000`（`radar-sync-coordinator.ts:96,331-345`）与平台刷新同拍；`applyDeltaPageForCoordinator`（`radar-lifecycle-service.ts:1481-1665`）单事务内逐条 JSON 解析/upsert/`syncAttachmentFlags`/removed 处理，事务后同步逐条 `emitCacheChanged`（1658）全部在同一调用栈；100 条/页、最多 1000 页（`RADAR_SYNC_LIMIT=100`, `MAX_PAGES=1000`）；coordinator 页间 await 请求但无显式让出与事件派发预算。

#### 具体改动点（before → after）
1. **T0 基准先定基线**：构造 5,000 行合成库 + 100 条真实结构 delta（含 payload/attachments/archived/removed、变更/不变混合），测 `applyDeltaPageForCoordinator` 事务内阻塞、事件同步派发阻塞、1000 条（10 页）总 max lag；记录基线到 perf-baseline。**硬门槛**：100 条单页最大主线程同步块 <50 ms；1000 条总 delta max lag <100 ms。
2. **首拍相位偏移**：
   - `startPeriodicTimer(intervalMs = RADAR_SYNC_INTERVAL_MS, opts?: { initialDelayMs?: number })`：默认不传时首个 timeout 仍为 `intervalMs`（保护现有单测）；`runtime.ts` 生产装配传入确定性偏移（由 `dataDir|version` 派生、无网络、不依赖随机源/时钟时区，范围例如 60s–180s），使雷达首拍不与平台 300s 刷新同秒；后续仍间隔 300s（若未来加抖动需单测确认设计契约，本期不加）。`dispose/abortAll` 清理不变。
3. **事务内最小临界区**：
   - **只把纯字段规范化移到事务前**：items 的 `object` 形状校验、id 长度校验、`tenderColumns`（不访问 DB，仅 JSON/字段规范化）在事务前准备为数组；removed 条目的基本形状校验可在事务前分类。
   - **所有 DB 依赖决策留在事务内**：tombstone 查询/revision 比较、`SELECT revision,title`、`upsert ... WHERE excluded.revision >= radar_tender.revision`、`syncAttachmentFlags` 的 DB 查询/写入、removed 的 tender/existing 查询与删除、`generation` 校验、token 提交、`getSyncState` 等全部保持在单事务内；不得把任何依赖 DB 状态的判定移出事务。
   - 尽量复用 prepared statements（当前每次调用 `this.database.prepare` 多次）到事务外预 prepare（同一 connection/prepare 安全）；批量 `syncAttachmentFlags` 查询可优化为按需/预加载，但结果语义必须一致（测试覆盖 attachments/version/archiveState）。
   - 单事务保持页级原子性（items + removed + token 提交 if `!hasMore`）。
4. **事件派发移出 apply 同步栈（保持 schema/顺序/旧默认；审核接受附加约束）**：
   - `applyDeltaPageForCoordinator(accountKey, input)` 增加 `input.deferEvents?: boolean`（**缺省/false 时行为与返回值字段逐字不变**：直接同步发射、不返回 `events` 字段；保护 `radar-p1-4-annotations-main.test.ts:1019`）；`deferEvents:true` 时返回 `events` 为**浅拷贝数组**（每条 event 字段与旧实现一致），且不改变 `RadarDeltaPageResult` 其他字段（applied/itemsAccepted/removedApplied/removedIgnored/diagnostics/committed/lastSyncedAt 语义不变）。
   - `RadarSyncCoordinator.drain`（`radar-sync-coordinator.ts:574-583`）调用时传 `deferEvents:true`；然后 `await emitPageEvents(accountKey, epoch, applied.events)`（**必须在 `drain` 结束前 await，或在 abort/finally 清理队列，不能留下未处理 Promise**）：
     - 按顺序、每批 ≤20 条通过 `setImmediate`/microtask 让出后逐条 `lifecycle.emitCacheChanged(event)`；正常未切换时事件字段、类型、顺序与旧实现逐条一致（测试收集 listener 断言序列）；
     - 每批前检查 `this.currentEpoch`/`this.lastEpochByAccount.get(accountKey)`/account 仍匹配（`isCurrent(ctx)`）；若 epoch/account 变化，丢弃剩余旧事件并清理队列（既有 account-changed 清 UI；避免旧账号事件污染新账号）；
     - **token 语义**：最后一页的 token 已在事务内提交，若随后事件因 epoch 切换丢弃**不回滚已提交 token**（旧账号数据不可见且已清）；测试断言账号切换后无旧事件、旧 token 不会污染新账号行为；
     - 事件派发失败（listener 抛错）由 `emitCacheChanged` 现有 try/catch 隔离，不影响同步结果。
   - 在任何新增 `await yield`（页间、事件批、worker 边界）之后，继续下一页/提交前必须重新检查 `ctx.isCurrent()`；若已 aborted 返回 `abortedResult` 而非继续提交/发事件（`drain` 内 `isCurrent` 检查补全），并在 abort 路径清空未派发事件队列。
5. **清单位置**：页间在 `drain` 循环已有 `await request` 让出；在其后显式加 `await yieldToMain()`（仅 coordinator 测试可注入 scheduler/yield）并 `if (!ctx.isCurrent()) return aborted`；单页内事务不再内嵌 await/不拆事务。
6. **硬阈值不达标处理（闭合 B9 分支，不可绕过）**：若 T0 100 条单页 >50 ms，不得放宽阈值或仅靠页间让出；必须在该提交内继续优化并复测：预 prepare/批量语句/减少 per-item 查询/必要时把事件分片外移（已做）；如仍超阈值，设计升级为“页内拆成 staging 小批量事务 + generation 校验”，但需重新评审数据原子性，当前 v3 不默认开启。验收文档中禁止写“或记录目标”；不得用默认同步调用测法绕过事件延迟测试。

#### 语义不回归证明
- **同步协议/原子性**：items/removed/token 提交仍在同页单事务；generation 校验、`hasMore` 不提前提交、`token_invalid` 清缓存重建、403/401/backoff/retry、`whenAttachmentCleanupsSettled` 顺序不变；removed/tombstone/revision/generation 决策在事务内。
- **事件契约**：`radar-cache-changed` 事件字段/类型/顺序不变（默认调用同步；coordinator 延迟但正常路径逐条同序）；epoch/account 切换后不向新账号渲染旧账号事件（比旧实现更严格，符合账号隔离）。
- **定时语义**：默认 `startPeriodicTimer()` 首拍/间隔保持 300_000；生产首拍偏移确定性且不联网；retry timers 语义不变（30s/120s/600s）。
- **失败/清理**：事件派发不改变 apply 结果/诊断/附件清理调度；`isCurrent` 后 abort 返回既有 abortedResult；不产生新事件类型/不丢正常事件。

#### 否定式断言（封闭、无析取）
1. **T0 基线 + 合成 100 条单页**：`applyDeltaPageForCoordinator`（含纯计算外提后的同步事务 + 事件派发路径测法：deferEvents 下事件异步不计入同步块；同时测默认同步调用含事件总同步块）最大主线程同步块 **<50 ms**（硬阈值，失败阻断合入，不能只记录）；删掉外提/预 prepare/事件延迟若超阈值则失败。
2. **1000 条总 delta（10 页）**：通过 coordinator 注入 fake scheduler/collector 跑完，event-loop max lag **<100 ms**；每页间/事件批次 `isCurrent` 检查（在注入 abort/account switch 测试中，切换后剩余事件不发射、事件队列清空、无未处理 Promise、后续不提交 token 且旧已提交 token 不污染新账号）——删掉检查会失败；`emitPageEvents` 在 drain 结束前完成（测试断言）。
3. **生产装配首拍偏移**：注入 fake scheduler 断言 runtime 创建时首 timeout ∈ 确定性偏移范围且 ≠ 平台 300s 同点；默认直接 `startPeriodicTimer()` 测试仍断言首 timeout=300_000；删掉偏移/默认保护会失败。
4. **协议回归**：`radar-p1-1b-sync-coordinator.test.ts`、`radar-p1-1b-p1-3-sync-write.test.ts`、`radar-p1-2-read-path-archive.test.ts`、`radar-p1-1b-read-forbidden-etag-retry.test.ts`、`radar-p1-5-attachment-cache.test.ts`、`radar-p1-4-annotations-main.test.ts` 全绿；syncToken/generation/removed/tombstone/事件顺序断言不变。
5. **DB 决策未外提**：构造两个请求竞争同 tender revision/tombstone 的测试：revision 比较/WHERE/生成检查仍在事务内，最终落库与旧实现一致；若把 tombstone/revision 查询移到事务外会被并发测试钉死。

#### 测试计划与目标
- 单测/基准：新增 `radar-sync-apply-perf.test.ts`（100/1000 条计时 + 硬阈值 + 事件顺序/abort 测试）、`radar-sync-coordinator.test.ts` 扩展（首拍偏移/默认/事件 defer/isCurrent）、全量 radar 系列测试。
- 真机/加速：15 分钟运行或注入短周期 mock 平台：`radar_sync_page` 诊断日志 P95 applyMs <50ms（新增日志记录 applyMs/items/removed/pages，无敏感 payload），无 300s 对齐尖峰。
- 回滚/风险：中（协议敏感）；首版不拆事务，纯计算外提+预 prepare+事件 defer 受测试约束；若不达标升级需单独评审；回滚移除偏移/defer 只恢复旧同步栈，不改 DB。

---

## 5. P1 批次详细设计（P1-1..P1-5）

### P1-1 主进程启动包与安装体积瘦身（闭合 B10 + V2-B6 + 非阻塞 #6/#10/#11）

#### 根因复述
- `app.asar` 226 MB（解包 288.5 MB / 15,730 文件）、`app.asar.unpacked` 68 MB；主进程 `dist-electron/main/index.js` 17.00 MB；`pi-runtime/utility-entry.js` 与 `fork-entry.js` 各 15.56 MB 近重复（差异仅 transport：`utility-entry.ts:10` `process.parentPort`/`MessageEvent.data` vs `fork-entry.ts:10` `process.send`）；asar 内多平台 `better-sqlite3/prebuilds` 16.11 MB、`sqlite3.c` 9.78 MB、`pdfjs-dist` source maps ~15 MB（需实测）；`build-main.mjs:43-75` 当前单入口 `bundle+outfile` 无 `splitting/outdir`，本地动态 import 不会产生独立 chunk（B10）。
- **V2-B6**：chunk 化后 `import.meta.url`/`__dirname` 路径层级变化：`document-parse-modules.ts:43-45`、`document-parse-layout.ts:52-58`、`update/installer.ts:610-625`、`runtime.ts:80,249-252`、`index.ts:28,65-66,281,335,404,434`、`update/updater-adapter.ts:375` 均有相对文件位置解析；设计未列 path-sensitive 清单/未保证留在入口 chunk。

#### 具体改动点（before → after）
1. **构建侧改造（B10）**：
   - `apps/desktop/scripts/build-main.mjs`：
     - 主进程改用：
       ```js
       {
         entryPoints: ['electron/main/index.ts'],
         bundle: true, platform: 'node', format: 'esm',
         outdir: 'dist-electron/main',
         entryNames: 'index',
         chunkNames: 'chunks/[name]-[hash]',
         splitting: true,
         external: ['electron', 'better-sqlite3', 'pdfjs-dist'], // 不经电子打包验证不新增 external
         banner: { js: CREATE_REQUIRE_BANNER },
         define,
         metafile: true,
       }
       ```
       产出 `dist-electron/main/index.js`（路径与 package.json `main`/preload/icon/agents 路径契约保持不变）与 `dist-electron/main/chunks/*.js`；`electron-builder is files: ['dist-electron/**']` 已覆盖 chunk；`splitting:true` 仅对 ESM 生效（preload 仍 CJS）；动态 import 本地模块才真正拆 chunk；不加新 external（`docx/xlsx/mammoth` 等仍可被 esbuild 打进各自 chunk，首次使用时加载）；如未来要 externalize npm 包，必须在 packaged `app.asar` 环境逐个验证 ESM 动态 import/worker/字体资源路径并写测试；`metafile` 写到 `dist-electron/meta.json`（打包裁剪/发布前可清理或保留为测试产物），新增 bundle 报告脚本/测试解析 metafile，列出初始加载模块大小、chunks。
     - **V2-B6 path-sensitive 审计与稳定基准**：实施前运行 `rg "__dirname|import\\.meta\\.url" apps/desktop/electron/main` 生成清单（当前已知：`index.ts`、`runtime.ts`、`document-parse-layout.ts`、`document-parse-modules.ts`、`update/installer.ts`、`update/updater-adapter.ts`，**及新增 `path-bases.ts` 若含 `import.meta.url` 则同样不得动态 chunk**）；**这些模块必须静态进入入口 chunk（不得被 P1-2 动态 import 拆进 chunks）**，否则 `__dirname/import.meta.url` 层级错位；另引入稳定基准：新增 `apps/desktop/electron/main/path-bases.ts`（入口计算 `mainDir`/`resourcesPath`/repo dev root，纯测试可注入），`document-parse-layout.ts`/`document-parse-modules.ts` 使用 `resourcesPath`/稳定 repo 基准替代相对 `import.meta.url`（与 V2-B3 协同）；`update/installer.ts` watchdog 候选显式接受稳定 `mainDir`/repo base（不再依赖 `import.meta.url` 上溯层数）或保持静态入口，**保留 `watchdogBinaryCandidatePaths(resourcePath)` 签名/旧测试兼容候选**；`update/updater-adapter.ts createRequire` 使用稳定入口 `createRequire(join(mainDir,'index.js'))` 或保持静态入口；`runtime.ts`/`index.ts` 保持静态入口。`build-main` 测试/脚本实际输出 smoke 验证 `entryNames:'index'`/`chunkNames` 产物路径与 package.json main 一致；metafile 写到 `dist-electron/meta.json` 后**不纳入发布打包**（由 prune 排除或写到构建临时目录），避免无效大文件进 asar；断言 chunks 不含 path-sensitive 模块；packaged smoke 断言 `defaultModulesCatalogPath()`、`documentParseArchivePath()`、`watchdogBinaryCandidatePaths`、`resolvePiRuntimeEntry`、preload/icon/agents/dist 路径在 asar/unpacked 环境解析正确。
     - `preload` 保持 `format:'cjs'`、`outfile:'dist-electron/preload/index.cjs'` 单文件不动。
     - `pi-runtime` 单入口：新增 `apps/desktop/electron/pi-runtime/entry.ts` 统一 transport（**仅当 `typeof process.parentPort !== 'undefined'` 时走 utility 分支，fork/普通 Node 走 `process.send`/`process.on('message')` 分支**）：
       ```ts
       const parentPort = (process as any).parentPort;
       const transport = parentPort
         ? { postMessage: (e) => parentPort.postMessage(e), onMessage: (cb) => { const l=(ev)=>cb(ev?.data); parentPort.on('message', l); return ()=>parentPort.removeListener('message', l); } }
         : { postMessage: (e) => process.send?.(e), onMessage: (cb) => { const l=(e)=>cb(e); process.on('message', l); return ()=>process.removeListener('message', l); } };
       const host = await createPiSdkSessionHost({ transport }); createPiRuntime({ host, transport });
       ```
       处理 utility `MessageEvent.data` 与 fork 直接 message（`transports.ts` main 侧不变）；`build-main.mjs` 只打 `dist-electron/pi-runtime/entry.js`（不再打 utility-entry/fork-entry 两份大 bundle；若需兼容旧路径可保留极薄 re-export 文件但内容不重复，目标 pi-runtime 总大小 ≤18 MB）。同步更新 `runtime.ts:249-253 resolvePiRuntimeEntry` 指向 `entry.js`（dev/prod 兼容，`SPARKII_PI_RUNTIME_ENTRY`/`SPARKII_PI_USE_FORK` 路径均覆盖）；更新 `smoke-pi-runtime-bundle.mjs` 测试同一 entry 的 fork 与 utility 两模式（mock `process.parentPort` 的 `MessageEvent.data` 形状 + fork 直接 message 形状）；更新所有引用旧 entry 路径的测试/脚本。
2. **打包裁剪（同时处理 asar 与 unpacked，非阻塞 #6）**：
   - 新增 `apps/desktop/scripts/prune-packaged-artifacts.mjs`，在 `electron-builder.config.mjs` 的 `afterPack`/ `beforePack` 接入；策略：
     - 盘点并同时裁剪 `resources/app.asar` 与 `resources/app.asar.unpacked`（electron-builder 可能自动 unpack native `.node`；避免只删 asar 留下 unpacked 重复副本导致不达标）；
     - 删除 `*.map` source maps（保留许可证/README）；删除 `node_modules/better-sqlite3/deps/**`、非当前目标平台 `prebuilds/*`（保留当前平台/arch，如 Windows x64 `win32-x64.node`，Linux CI 打包保留对应平台；按构建目标 `process.platform/arch` 判断）；检查 `app.asar.unpacked` 中多平台/重复 native；
     - 保留全部 `LICENSE*`/`NOTICE*`、必要 `.wasm`/字体/`icudtl.dat`/`skia.node`（canvas 是否可裁需 P1-5 使用矩阵证明，不在 P1-1 盲删）；**保留 `resources/runtime/document-parse/modules.json`、`checksums.json`、`README.md`、`licenses/**`（不得按 `*.json`/`*.md` 误删）；排除 `dist-electron/meta.json` 等仅构建期文件**；
     - 若重打包 asar：用仓库 dev 依赖 `@electron/asar`（已存在 `@electron/asar@3.4.1`）或 electron-builder 文件排除/`asarUnpack` 控制，保留 `asarUnpack` 列表与 ESM external 解析路径；裁剪脚本需在临时 staging/打包产物上运行并断言结果，不破坏源 `node_modules`；
   - 新增打包后断言脚本/测试：asar/unpacked 无 `*.map`/无 linux/darwin/linuxmusl/win-arm64 prebuild/无 `sqlite3.c`；存在 win32-x64 `better_sqlite3.node`、licenses、必要 runtime 文件；**存在 `resources/runtime/document-parse/modules.json`/`checksums.json`/README/licenses 且解析出 baseline/seal/formula/chart**；`app.asar` ≤190 MB（基线 226 MB，减少 ≥40 MB）；**验收报告同时记录 `app.asar.unpacked` 文件清单/体积（若 native 被 electron-builder 放 unpacked，避免只看 asar 体积绕过）**；文件数下降；`pi-runtime` 产物 ≤18 MB。
   - 打包后 smoke：在安装包/解压产物中启动主进程并执行 `require('better-sqlite3')` 打开临时 DB（验证实际加载路径）、加载 PDF/DOCX/XLSX/合同导出/pi-runtime fork+utility、读取 `agents/*`/fonts、`defaultModulesCatalogPath`（存在且可解析 catalog）/document archive/watchdog candidate/resolvePiRuntimeEntry/preload 路径断言；`check-renderer-bundle.mjs` 继续通过；licenses 检查。Vite renderer 产出配置实际写入构建脚本 `build.manifest: true`/rollup stats 供 P1-3 Legacy chunk 断言使用。
3. **`electron-builder.config.mjs`**：保持 `files`/`asar`/`nsis`/`publish` 语义；`extraResources` **仅新增三项**：`modules.json`、`README.md`、`licenses`（V3-B1/V4-B1，分别 `from/to:'runtime/document-parse/...'`）；按需增加 afterPack 脚本路径；保留 `dist-electron/**` 包含 chunks；不改变 appId/NSIS/watchdog。

#### 语义不回归证明
- **构建正确性**：`dist-electron/main/index.js` 可被 Electron 以 ESM 加载，chunk 相对解析在 `app.asar` 内有效；`preload` 仍 CJS；`pdfjs-dist` external 在 asar 中可解析（packaged smoke 证明）；pi-runtime 两种 transport 均工作，MessageEvent.data/direct message 兼容；`resolvePiRuntimeEntry` dev/prod 路径正确。
- **运行时依赖**：Windows x64 better-sqlite3 预编译可用；所有功能依赖/字体/wasm/licenses 保留；无功能删减（canvas/canvas 数据等不在无证据时删除）。
- **构建闸门**：renderer `check-renderer-bundle.mjs`（禁 `better-sqlite3`/`node:*`/`electron`/`__vite-browser-external`）仍通过；主进程 chunk 不包含 renderer 约束问题。
- **打包产物/更新**：app-update.yml/latest.yml/blockmap 生成逻辑不变；安装/卸载路径不变。

#### 否定式断言
1. **构建侧 chunk 否证**：对拆分后的本地动态 import 模块，esbuild metafile 必须显示为独立 chunk 且不在主 `index.js` 初始加载模块集合；若仍内联进 `index.js` 测试失败（直接钉死 B10）。`preload/index.cjs` 仍单文件 CJS。
2. **V2-B6 path-sensitive 否证**：metafile 断言 `index.ts`/`runtime.ts`/`document-parse-layout.ts`/`document-parse-modules.ts`/`update/installer.ts`/`update/updater-adapter.ts`（及 `path-bases.ts` 若含 `import.meta.url`；或任何仍含相对 `__dirname`/`import.meta.url` 的模块）不得出现在 `chunks/` 中；若 split 则测试失败；`build-main` 实际产物验证 `dist-electron/main/index.js`/`chunks/*` 存在且 preload CJS；`meta.json` 不在打包资源中；packaged smoke 断言文档 catalog（modules.json 可解析）/archive、**README.md/licenses 实际存在且与 extraResources 三项一致**、watchdog 候选（旧签名兼容）、Pi runtime entry、preload/icon/agents/dist 路径解析全部正确。
3. **包体**：打包产物断言无 `*.map`、无非 win32-x64 prebuild、无 `better-sqlite3/deps`；`app.asar` ≤190 MB 且相对基线减少 ≥40 MB；同时报告 `app.asar.unpacked` 体积/文件清单与整体安装体积；`resources/runtime/document-parse/modules.json`/checksums/README/licenses 保留；pi-runtime 目录总 `.js` ≤18 MB；删掉裁剪/pi-runtime 去重会失败。
4. **打包 smoke**：解压/安装后的应用主进程 `require('better-sqlite3')` 成功并可读写（验证实际加载路径）；pi-runtime 同一 entry 的 fork/utility（MessageEvent.data/direct）模式 smoke 均通过；`smoke:pi-runtime` 更新后通过；缺任意必需文件测试失败。
5. **licenses/资源（V4-B1）**：licenses/NOTICE/fonts/icudtl.dat 等保留清单存在；**`resources/runtime/document-parse/` 目录清单测试断言 `modules.json`/`checksums.json`/`README.md`/`licenses/**` 全部存在（对应 extraResources 三项），`pnpm dist` 后实际目录核对**；删掉保留项失败；`afterPack` 重打包保留 asarUnpack 列表/标记。
6. **external 解析**：package asar 中 `pdfjs-dist` 动态 import/worker 可用；若未验证就改 external 则 packaged smoke 失败。

#### 测试计划与目标
- 构建/测试：`pnpm --filter @sparkii/desktop build:renderer && check-renderer-bundle`、`build:main`、`smoke:pi-runtime`、`pnpm --filter @sparkii/desktop dist`、全量 `pnpm test`/typecheck/lint、packaged smoke。
- 目标：asar ≤190 MB、文件数减少、pi-runtime ≤18 MB、主进程 bundle 支持 chunks 且无初始加载全部重模块；冷启动不劣化（实测记录）。
- 回滚/风险：中；裁剪误删/工具链失败可回退 packaging 脚本/config；chunk 化若 packaged 解析失败回退到单 bundle（但保体积裁剪），需记录原因。

### P1-2 拆分 `ipc.ts` 巨型入口并收敛 IPC 表面（闭合 B10/B12 + 非阻塞 #4/#7）

#### 根因复述
- `apps/desktop/electron/main/ipc.ts` 7,237 行、169 个 `ipcMain.handle`（168 个单行 `ipcMain.handle('sparkii:` + 1 个多行注册 `ipc.ts:6020-6024 parseDocumentPreview`），承载全部域；`preload/api.ts` 228 行 + `api-types.ts` 1,160 行形成契约；v1 对按需 chunk 设计缺少构建改造（B10 已补）。

#### 具体改动点（before → after）
- 目录拆分：`apps/desktop/electron/main/ipc/{index.ts,context.ts,app.ts,chat.ts,workspace.ts,radar.ts,contract.ts,platform.ts,document.ts}`；`registerIpc(rt, getWin, logger)` 签名/调用顺序保持；每组 handler 从原文件等价迁移，业务逻辑不改。
- 共享 context 单例：`sessionSlots`/idleTimers/promptTurn/openSessions/approval maps/document supervisor references 等只创建一次，放 `context.ts` 或独立模块由各域注入；禁止模块拆分成多份实例。
- 权限/审批/审计包装：`routeAction`/decision gate/audit/approval 等最外层包装不拆散；handler 动态加载重模块失败时返回原错误路径（保持错误码/结构）。
- 构建按需（依赖 P1-1 `splitting:true/outdir/metafile`，V2-B6）：**只对 path-sensitive 审计确认无 `__dirname`/相对 `import.meta.url` 的非启动必需模块**（导出/合同 DOCX 编译等，按 metafile 实测）改为 handler 内 `await import()`；`document-parse-modules.ts`/`document-parse-layout.ts`/`update/installer.ts`/`update/updater-adapter.ts`/`runtime.ts` 等 path-sensitive 模块保持静态入口 chunk，不得被拆；首次加载失败保留原有错误返回语义。
- 更新 IPC ready：`withUpdateService`（`ipc.ts:7187-7188`）统一 `await getUpdateService().whenReady()`（P0-4）；`getAppVersion` 经同包装/`whenReady` 保持一致（`ipc.ts:7200-7201`）。
- 契约快照：
  - 新增 `apps/desktop/test/fixtures/ipc-channel-snapshot.json`（169 channel 名称及关键错误码/返回结构快照）；提取脚本用覆盖多行/空白/引号的正则 `/ipcMain\.handle\(\s*['"]([^'"]+)['"]/g` **并**用运行时 mock `ipcMain.handle` 捕获注册顺序/集合作为权威测试（覆盖 `ipc.ts:6020` 多行）。
  - 新增测试断言注册 169 个集合相等、无重复注册、无新增/漏注册；preload `api.ts` channel 引用一致。

#### 语义不回归证明
- 169 channel 名/参数/返回结构/错误码不变；单例状态闭包共享；注册顺序/只注册一次；权限/审批/审计最外层不变；preload API/types 不变；`contextIsolation`/sandbox/导航守卫不在本项改。
- 动态 import 不改变 handler 异步返回/错误语义；加载 chunk 失败按原错误结构返回，不静默。
- `withUpdateService` ready 等待只延迟结果，不改变错误码/返回体。

#### 否定式断言
1. 运行时 mock 捕获的 channel 集合与基线快照 **==169**、无重复、顺序关键断言；正则静态提取同样 169（覆盖多行 6020）；删掉任何 handler/重复注册测试失败。
2. preload `api.ts`/types `typecheck` 通过；`ipc.test.ts` 全绿；权限拒绝/审批/任务撤销/文档/雷达/合同 IPC 测试全绿。
3. 动态 import 否证：metafile 确认至少一个本地域/重模块形成独立 chunk 且不在主入口初始加载；packaged asar 中对应 handler 首次调用成功（或失败返回原结构）；删掉构建 splitting 会导致 chunk 测试失败。
4. context 单例：注册两次 `registerIpc` 不允许重复注册（抛错/检测）；session slot/prompt lane 在跨域调用中仍是同一状态（行为测试）；删掉单例共享测试失败。

#### 测试计划与目标
- 单测：`ipc.test.ts`、`contract-*`、`radar-*`、`platform-*`、新增 `ipc-channel-snapshot.test.ts`；`pnpm test`、typecheck、lint、contract eval；`build:main` metafile 检查。
- 目标：单文件 `ipc.ts` 拆完（index/各域≤1500 行可接受），169 channel 快照不变，主进程有真实 chunk；无重复/漏注册。
- 回滚/风险：中；逐域迁移每步跑测试；单域可回退；禁止顺手改业务逻辑/错误码。

### P1-3 Legacy/并存实现清理（闭合 B11 + 非阻塞 #6/#8）

#### 根因复述
- **B11**：`agents/contract-review/surface/index.tsx:6` 静态 import `LegacyContractSurface/LegacyContractAgentSurface`，`:32` 同步重导出 `export { LegacyContractSurface as ContractSurface }`；`components/LegacyView.tsx:2` 也静态 import `LegacyContractAgentSurface`，`LegacyView` 又被 `index.tsx:10` 静态 import；`test/contract-surface.test.tsx:4,26,196,212` 直接 `render(<ContractSurface/>)`。
- `LegacySurface.tsx` **不是死代码**（922 行，旧会话只读兼容 + 旧 workflow 视图）；`researchSandbox` 仅在 `runtime.ts:172` 接口字段与 `runtime.ts:680-683` 构造，`rg` 在 electron/packages 无读取方；`legacy-shell-retirement.test.ts:58,63` 断言其 `.run/.probe` 不被调用。`external-service*`/`platform-session` legacy key 迁移/旧合同会话均需保留。

#### 具体改动点（before → after）
1. **LegacySurface 懒加载（B11 最小修法）**：
   - 新增 `apps/desktop/agents/contract-review/surface/components/LazyLegacy.tsx`（或 `lazy-legacy.tsx`）：
     ```tsx
     const LazyLegacyContractSurface = lazy(() => import('../LegacySurface.js').then(m => ({ default: m.LegacyContractSurface })));
     const LazyLegacyContractAgentSurface = lazy(() => import('../LegacySurface.js').then(m => ({ default: m.LegacyContractAgentSurface })));
     export function LegacySurfaceBoundary({children}) { return <Suspense fallback={<...>}><ErrorBoundary...>{children}</ErrorBoundary></Suspense> }
     /// 同步导出的包装组件（保留 named export 签名）
     export function ContractSurface(props: ContractSurfaceProps) { return <LegacySurfaceBoundary><LazyLegacyContractSurface {...props}/></LegacySurfaceBoundary>; }
     export function ContractAgentLegacySurface(props: AgentSurfaceProps) { return <LegacySurfaceBoundary><LazyLegacyContractAgentSurface {...props}/></LegacySurfaceBoundary>; }
     ```
   - `index.tsx`：删除对 `./LegacySurface.js` 的静态 import（line 6）；`export { ContractSurface } from './components/LazyLegacy.js'`（保留 named export 名/类型）；旧分支用 `ContractAgentLegacySurface`（包装 lazy + Suspense/ErrorBoundary）；`components/LegacyView.tsx` 删除 line 2 静态 import，改 import 包装组件；确保 `LegacySurface.tsx` 只被 `LazyLegacy.tsx` 的动态 import 引用（`rg "LegacySurface"` 验证无其他静态引用，包括 `LegacyView`）。
   - `ContractAgentSurface` 在两个旧分支（`!modern`、`legacySession`）渲染懒加载包装，加载中显示原有风格 loading fallback；加载失败 ErrorBoundary 呈现原有错误布局（不白屏）；旧会话功能不变。`generate-surface-bindings.mjs` 生成入口仍静态导入 `ContractAgentSurface`/`surface/index`，仅 `LazyLegacy` 动态 import `LegacySurface`；`LegacyView.tsx` 引用包装组件名（如 `ContractAgentLegacySurface`）而非 `LegacySurface` 路径。
   - `test/contract-surface.test.tsx`（审核接受附加条件）：因 `ContractSurface` 首次渲染为 Suspense fallback，更新测试对 `ContractSurface` 用 `await waitFor`/`findBy` 等待**真实 legacy 内容**（如风险卡/上传/审核控件出现，不能只等 fallback 消失或空 DOM）；保留全部既有断言（风险/确认/导出/状态动作等）；新增懒加载失败 ErrorBoundary 测试；`contract-ui-regression.test.tsx` 等旧会话夹具同样等待真实内容且全绿；处理 React `act`/fake timers。备选：如等待改造成本高，可在测试 setup 预加载 `LegacySurface` helper（动态 `import()` 后等待模块缓存），但不得删除生产懒加载。
   - 验收：Vite `build.manifest: true`/rollup stats + `build:renderer` 产物分析显示主 `agents/contract-review/surface/index` chunk 不包含 `LegacySurface.tsx` 模块/其大依赖（如 `report-docx.js` 等），只在独立 lazy chunk。
2. **researchSandbox 清理（证据驱动）**：
   - 引用图确认（`rg researchSandbox`：仅 `runtime.ts:172` 接口字段/`runtime.ts:680-683` 构造 + 测试断言不调用）；从 `RuntimeSecurity` 接口/类型定义移除 `researchSandbox`，从 `runtime.ts` Windows 装配移除 `createWindowsSandboxAdapter(...)` 构造（保留 `security/windows-sandbox.ts` 文件与其单测作为研究代码/可单测模块；不再在生产装配创建对象/闭包）；同步更新所有类型桩/测试 mock（如 `runtime-assemble.test.ts`/安全测试）与 typecheck。
   - `legacy-shell-retirement.test.ts` 保持/加强：不引用 `researchSandbox.run/probe`，权限/readiness 仍不依赖 AppContainer；同步适配 P0-3 的动态就绪断言及 `HostShellAdapter.canRun` 测试桩。
3. **保留并登记迁移路径**：`LegacySurface` 仅懒加载保留；`apiKey:`/`knowledge:` legacy key、`external-services` superseded、旧 `update-state`/旧合同会话等**保留不改语义**，纳入不变量 I22/测试回归。
4. **死代码清单流程**：P1-3 实施先产出引用图（keep/lazy/delete），仅删除确认无引用且非契约项；删除后打包/metafile 扫描 + 全量测试；不做大规模重命名。

#### 语义不回归证明
- **旧会话功能**：LegacySurface/LegacyView 渲染内容、action/导出/确认/忽略/重新审核行为保持；`ContractSurface` named export 仍存在（同步组件符号，内部 Suspense）；`ContractAgentSurface` 旧数据分支仍走旧视图；ErrorBoundary 防白屏。
- **契约测试**：`contract-surface.test.tsx` 全部断言（等待异步后）通过；`generate-surface-bindings.mjs` 仍生成 `Surface_contract_review` import（主 index）；旧会话夹具测试通过。
- **权限/研究代码**：移除 `researchSandbox` 不改变 `platformReadyFor` 对 `process.exec` 的判定（后者只依赖 hostShell）；`legacy-shell-retirement` 测试保留原意并适配动态就绪；`security/windows-sandbox.ts` 及其测试保留。
- **迁移路径**：不删旧 key 迁移/旧 external service/旧 update state 读取；相关测试全绿。

#### 否定式断言
1. **静态引用否证**：`rg "LegacySurface" apps/desktop/agents/contract-review/surface` 除 `LazyLegacy.tsx` 的动态 `import()` 外无静态 import；`components/LegacyView.tsx` 不直接 import LegacySurface；`build:renderer` metafile 断言主 `contract-review` surface chunk 不含 `LegacySurface.tsx`，仅 lazy chunk 含；删掉任一静态引用改懒加载会失败。
2. **导出/功能否证**：`contract-surface.test.tsx` 直接 `import { ContractSurface }` 并 `render`，等待后所有旧测试断言通过；旧会话夹具（`contract-ui-regression` 等）通过；删掉同步包装导出会导致编译/测试失败。
3. **researchSandbox**：全仓源码/打包产物无生产引用/构造（`rg` 测试）；`legacy-shell-retirement.test.ts` 通过；若误删 hostShell/动态 readiness 测试会失败。
4. **迁移保留**：legacy key 迁移/`supersededAt` 清理/旧 update state 测试全绿；删掉任一迁移分支失败。

#### 测试计划与目标
- 测试：`contract-surface.test.tsx`、`contract-ui-regression.test.tsx`、其他 contract surface/export 测试、`legacy-shell-retirement.test.ts`、`settings`/keyring/platform legacy tests、renderer build + metafile 检查、`check-renderer-bundle`。
- 目标：主 contract surface chunk 不含 LegacySurface（chunk 大小记录）；旧会话测试全绿；researchSandbox 生产引用 0；无功能删减。
- 回滚/风险：中低；懒加载失败有 ErrorBoundary/fallback + 测试；删除项逐提交可回退；若 `contract-surface` 测试等待改造影响面大，可保留直接导出 `ContractSurface` 为静态轻量 wrapper（已设计）避免消费者改动。

### P1-4 审计维护/归档/备份/脱敏回填改为分片空闲任务（闭合 B8/V3-B2 + 非阻塞 #8）

#### 根因复述
- `scheduleAuditMaintenance`（`index.ts:104-131`）启动后 8 s 同步 `audit.compactReadHistory()`（78k 读事件折叠）与 `audit.archive()`（行搬迁+归档 DB 写入）；`AuditStore.archive()`（`audit.ts:823-892`）用 `INSERT INTO audit`（主键 id）且只在全部写完后删主库，已有“部分归档成功/崩溃后重试主键冲突”的潜在缺陷，v1 分片进一步放大（B8）；`ErrorStore.redactTexts` 全表重写；`ChatSessionStore.privacyDelete` 全表重写+VACUUM；`MemoryService` 同步 IO；`consolidation.ts` O(n²) `findSimilarPairs`；`KnowledgeScrubber.sweep` 206 文件整读解析。

#### 具体改动点（before → after）
1. **协作式调度器**：`apps/desktop/electron/main/maintenance/scheduler.ts`（或 `util/cooperative.ts`）：`yieldToMain=() => new Promise(r=>setImmediate(r))`、`forEachChunked(items, batchSize, fn)`、`runIdleTask(name, fn, {deadlineMs})`；任务串行/低优先级、记录 `start/end/batch` 日志；首屏后（窗口 ready）调度；`before-quit` 可取消/让路（不阻塞退出）；输出结果 msg 保留 `audit history coalesced`/`audit archived`/`workspace backups pruned`。
2. **审计归档幂等重试（B8 闭合 + 非阻塞 #13）**：
   - 归档写入 SQL 改为幂等：新增专用 `ARCHIVE_UPSERT_SQL`：`INSERT INTO audit (...所有列含 risk/scope/event_count/first_ts/coalesce_key...) VALUES (...) ON CONFLICT(id) DO UPDATE SET ...`（或 `INSERT OR REPLACE`；保留所有列/语义，id 冲突时以当前主库行覆盖）；不改在线 append `INSERT_SQL` 语义；旧 19 列归档库仍先 `ensureAuditV2Columns(archive)` 补 risk/scope 后再 upsert（顺序保持）。
   - 写归档库阶段：按行分片事务（每批 ≤200 行）+ 每批 `await yieldToMain()`（归档库独立连接；不跨 await 持有主库事务）；`archive` 锁改为**模块级**按归档库**规范路径**（`resolve` + Windows 大小写/分隔符归一）键控的进程内异步锁（同一路径并发归档重入等待或返回已有结果），SQLite `busy_timeout` 适当设置；失败抛错但保留已写归档库（幂等 upsert 允许重试）。
   - 全部归档文件写完后、删主库前：逐月校验归档库中本批 doomed 的全部 id 存在（分块查询 `SELECT id FROM audit WHERE id IN (...)` 或按 rowid）；确认全部存在后才执行主库删除（一个短事务 `DELETE FROM audit WHERE id IN (SELECT id FROM audit_doomed)`，同旧实现）；失败注入：写一半抛错 → 主库完整未删 → 重试 upsert 无 `SQLITE_CONSTRAINT` → 归档每个 id 恰好一份 → 删除主库 → 写 `audit.archived` 审计；文档注明沿用现有语义：主库删除后、写 `audit.archived` 前崩溃仍有缺口（不在本期改契约）。
   - 不改变 §7.9 保留策略/归档库 schema/归档审计/`AUDIT_RETENTION=off`；VACUUM 不在归档内。
3. **`compactReadHistory` 并发安全、表创建与恢复（V2-B4 + V3-B2 闭合）**：
   - **统一建表（V3-B2 ①）**：`compactReadHistory` 入口（尚未 `migrationApplied` 时）调用 `ensureCoalesceTables()`，在主 audit DB 以 `CREATE TABLE IF NOT EXISTS` 创建 primary/fallback 共用表（归档库不创建/不读取；旧库首次运行自动补建；`audit-paging`/`audit-migration` 既有测试仍绿）：
     - `audit_coalesce_progress(day TEXT PRIMARY KEY, state TEXT NOT NULL, snapshot_upper INTEGER, updated_at INTEGER)`（state ∈ `staging|staged|done`）；
     - `audit_coalesce_stage(day TEXT, dedupe_key TEXT, session_id, action, resource, actor, n INTEGER, first_ts INTEGER, last_ts INTEGER, payload_summary, PRIMARY KEY(day,dedupe_key))`；
     - `audit_coalesce_stage_source(day TEXT, source_id TEXT, PRIMARY KEY(day,source_id))`；
     - `audit_coalesce_aggregate_ids(id TEXT PRIMARY KEY, day TEXT, dedupe_key TEXT)`（跟踪本迁移生成的聚合行 id；`audit` 表原有 schema 不改）。
   - **确定性聚合 delta 加权与合并语义（V3-B2/V4-B2）**：聚合 id `coalesce-v1-<sha256(day|session|action|resource).slice(0,32)>`。所有原始选择（primary/fallback Stage A/B/stage 合并）计算组 delta 必须按行加权，不得按行数：
     ```
     n       = SUM(COALESCE(event_count, 1))
     firstTs = MIN(COALESCE(first_ts, ts))
     lastTs  = MAX(ts)
     actor   = MAX(actor)            -- SQLite BINARY（UTF-8 字节序），null 不放大
     ```
     主路径单事务用 SQL `GROUP BY` 直接算上述聚合；fallback 分块/stage 累加用同公式：`stage.n += batch.n`、`stage.first_ts = min(stage.first_ts, batch.firstTs)`、`stage.last_ts = max(stage.last_ts, batch.lastTs)`、`actor = max` 使用与 SQLite BINARY 一致的 helper `compareUtf8(a,b)=Buffer.compare(Buffer.from(a,'utf8'),Buffer.from(b,'utf8'))`（不直接用 JS UTF-16 `>` 以免非 BMP 字符序不一致）。因此 live-coalesced 行（`event_count=40`、`first_ts`、`coalesce_key`）按 40 与最早时间计入，payloadSummary 总数/事件计数守恒，不会被折成 1。向 `audit` 写聚合行统一用 `upsertAggregate(delta)`：
     - 若该 id 不存在（含 `aggregate_ids` 有记录但主表行已被归档/删除的情况，按缺失行重建，不报错、不删 marker）：插入一行（`ts=delta.lastTs`, `first_ts=delta.firstTs`, `event_count=delta.n`, `actor=delta.actor`, `payload_summary="${action} × ${n}（${day}，按会话与文件聚合）"`, 其余字段按组固定），并 `INSERT OR IGNORE` 写入 `audit_coalesce_aggregate_ids`；
     - 若该 id 已存在且存在于 `audit_coalesce_aggregate_ids`：**加权合并而非覆盖**：`event_count = COALESCE(old.event_count,1) + delta.n`（旧聚合行自身也是聚合权重，不用 count）；`first_ts = min(COALESCE(old.first_ts, old.ts), delta.firstTs)`；`ts = max(old.ts, delta.lastTs)`；`actor = compareUtf8 max(old.actor, delta.actor)`；`payload_summary` 按合并后的 `event_count` 重写；其余列保持/按组固定；
     - **重复事务不重复累加**：每次 merge 必须与“删除本次计入的精确原始行 / `stage_source` 行”在**同一事务**提交；崩溃回滚后重跑不会重复计数；源行已删/已 stage_source 已清后重试不会再次计入；
     - **外部 id 冲突 fail-safe**：若 `audit` 中已存在该 id 但 `audit_coalesce_aggregate_ids` 无记录（外部/手工/意外构造的冲突行）：**绝不覆盖**；该组 fail-safe 跳过并记录诊断/失败并可选生成备用确定性 id（`coalesce-v1-<hash>-<attempt>` 并在 aggregate_ids 登记）或拒绝该组迁移（保持原始行不删、迁移不标记完成，下次/人工处理）；测试构造未跟踪同 id 行断言不被覆盖；
   - **primary 路径（按日单个短事务，使用统一 progress 表）**：枚举当日（本地日，同旧 `date(ts/1000,'unixepoch','localtime')`）→ 检查 `progress(day)` 若 `done` 跳过；事务内：重读当天符合 `AUDIT_COALESCED_ACTIONS` 且**非聚合行**的原始行（`id NOT IN (SELECT id FROM audit_coalesce_aggregate_ids)`，不依赖可能被外部命中的前缀，**live-coalesced 行无 aggregate_ids 记录故按权重字段参与**）→ SQL 按组计算加权 delta（见上）→ 逐组 `upsertAggregate(delta)`（已存在则加权合并）→ **仅按该事务选出的精确原始 row id 集合删除**（携带 ids/参数化或 temp 表，绝不按 action+date 批量删）→ `INSERT OR REPLACE INTO audit_coalesce_progress(day,state,snapshot_upper,updated_at) VALUES(day,'done',...,now)` → 提交；日间 `await yieldToMain()`。并发 append 在事务后/其他日保留原样；全部日完成后进入收尾。
   - **fallback 路径（仅当 T0 单日短事务 >100ms 才启用，精确 source_id 分片）**：
     - 阶段 A（每日）：起始事务内 `DELETE FROM audit_coalesce_stage WHERE day=?; DELETE FROM audit_coalesce_stage_source WHERE day=?;` 并写 `progress(day,'staging',snapshot_upper=当前最大 rowid, updated_at)`（半崩溃重试会看到 `staging` 或再次起始即重置，绝不混合旧/新快照）；之后分批（每批 ≤200 行，事务内无 await）：按 `day` 且 `id NOT IN aggregate_ids` 且 `rowid <= snapshot_upper` 读取原始行 → `INSERT OR IGNORE audit_coalesce_stage_source(day,id)` + **按加权公式**合并写 `audit_coalesce_stage`（`n += SUM(COALESCE(event_count,1))`、`first_ts=min(COALESCE(first_ts,ts))`、`last_ts=max(ts)`、`actor=compareUtf8 max`；stage 行存的是加权 n/首末时间，不是行数）；所有 chunk 完成后事务写 `progress(day,'staged',...)`；快照之后并发 append 不进入本日 stage，保留为原始行；崩溃 staging 重试看到非 staged → 清空该日 stage/stage_source 重新完整快照；
     - 阶段 B（每日）：若 `progress(day)='staged'`，按 group（或 group 内小批 source_id）事务内：`SELECT ... FROM audit_coalesce_stage_source ss JOIN audit a ON a.id=ss.source_id WHERE ss.day=? AND group=...` **对 JOIN 出的原始/实时聚合行重新按加权公式计算本批 delta**（不能仅用 stage 行，因分区批次可能只含组的一部分）→ `upsertAggregate(delta)`（已存在加权合并）→ **仅删除本批 `source_id` 对应的 audit 原始行** + 删除本批 stage_source 行 → 提交；每批间 `await yieldToMain()`；组全部完成后标 `progress(day,'done')`（或所有 stage_source 清空时在事务内置 done）；原始行/stage_source 删除与聚合合并在同一事务，崩溃重试只处理剩余 source_id；新追加行不在 stage_source，保留。
   - **收尾/清理/audit.coalesced 语义（V3-B2）**：所有日 `done` 后：沿用既有语义先写 `audit_migrations` 迁移标记 `coalesce-read-history-v1`，再 `await this.append({action:'audit.coalesced',...}).catch(()=>undefined)`（沿用原实现“标记先于告知审计”；若在标记后/append 前后崩溃仅可能丢失/不重复告知事件，不丢数据；文档注明不改此既有语义）；最后 best-effort `DROP TABLE IF EXISTS audit_coalesce_stage; DROP TABLE IF EXISTS audit_coalesce_stage_source; DROP TABLE IF EXISTS audit_coalesce_progress;`，**保留 `audit_coalesce_aggregate_ids`（小表，永久排除聚合行；若标记丢失/重跑时不把聚合行再当原始行，防二次聚合）**；清理失败仅日志（迁移标记已生效，重跑返回 null）。
   - **数据一致性测试**：必须覆盖：①primary 与 fallback 各自端到端成功（50k 行 T0 基准）；②**加权反例（V4-B2）**：先用既有 `AuditStore.append`/`appendCoalesced` 生成 live-coalesced 行（如 `event_count=3`、`first_ts<T0`、`ts=T1`、`coalesce_key` 非空）并与普通 raw 行混合同组，跑 primary、fallback、迁移标记写失败/进度丢失重试、与已有确定性聚合行混合→最终 `event_count` 等于各源行 `COALESCE(event_count,1)` 之和、`first_ts=min(COALESCE(first_ts,ts))`、`ts=max(ts)`、payload 总数正确、不丢计数/不覆盖减计数；同时断言 actor 以 UTF-8 BINARY max（含非 BMP 字符用例）；③已有聚合行 + 新同组原始行合并后 `event_count=old+new`、`first_ts=min`、`ts=max`；④重复执行/同 source 集合重试不重复累加；⑤迁移标记写失败后重试不重复聚合；⑥Stage A 批次中途崩溃重启（progress 仍 staging）→ 清空重来无混合/无重复；⑦Stage A/B 期间并发 append coalesced 新行 → 保留且未被删除；⑧空库/旧库无新表打开自动建表、归档库不含这些表；⑨外部未跟踪行占用确定性 id → 不覆盖、fail-safe 跳过/备用 id；⑩aggregate_ids 已记但主表行缺失（归档/删除）→ 重建插入不报错；⑪二次运行返回 null 不二次聚合；现有 `audit-paging.test.ts` 等全绿。
4. **`ErrorStore`/`ChatSessionStore`（V2-B3/V2-B9/非阻塞 #8）**：
   - **ErrorStore 保持同步 + pending/读实时脱敏**（B3/V2-B9）；`redactTexts` 仅在模式变化或 pending 时执行；`redactTexts` 的 `normalizeMessageTemplate` 映射与 `secure_delete`/WAL checkpoint/VACUUM 流程保留；若未来做 per-row UPDATE 必须预检 id 冲突并保证 secure_delete/WAL 清明文（本期不做 per-row 分片）；不新增第二套删除 journal。
   - `ChatSessionStore.privacyDelete` 保持同步 + 依赖既有 `MemoryService` pending journal 阻断（`memory/service.ts:150-219`）；不提前解除阻断、不重复造 journal；仅在 freelist=0 时可跳过 VACUUM（保持安全）；不加 per-row 异步。
5. **`IdleConsolidator.findSimilarPairs`（V2-B5 + 分组性能约束）**：
   - **移除原始长度预过滤**。按 `trigramSimilarity`（`ops.ts:89-102`）完全相同的归一化与 gram 集定义：`normalized = value.replace(/\s+/g, '').toLowerCase()`；3-gram 集合 `for i+3<=len`，若空则 `out.add(normalized)`；为每个 row 预计算并缓存 `grams: Set<string>`（同一 canonical 函数，结果与旧 `trigramSimilarity` 逐字一致）。成对快速必要条件（数学上不会漏 pair）：`min(sizeA,sizeB)/max(sizeA,sizeB) >= 0.85`（因为 `Jaccard = inter/union ≤ min/max`，长/短串含 normalized 整串时仍成立）；通过后再计算精确 `J = inter / (sizeA + sizeB - inter)` 或直接复用 cached sets 等价计算 `>=0.85`。
   - **保留 V2 的 `scope + file_ref` 分组（非阻塞 #5）**：先把 rows 按 `(scope,file_ref)` 分组并记录每条原始索引 `idx`（保持输入顺序）；只在该组内做 gram 大小预过滤 + 精确 J 计算，生成候选 pair `(i,j,rowA,rowB)`（i<j 原索引序）；将各组合格候选汇总后**按原索引 `(i,j)` 升序归并**，再以旧实现的 `used` 集合/`PHASE_LIMIT` 早停逻辑选择输出，从而与旧全局 i<j 扫描的 pairs 序列**逐项一致**，同时避免跨组全量两两比较（10k 行多组 lag <100ms 目标）。若单一超大组 T0 仍 >100ms，可将组内候选生成分块 `await yieldToMain`（保持最终按 (i,j) 排序）并保留等价测试。
   - 测试：强反例（`"a b c d e f g h i j"` vs `"abcdefghij"` 相似=1.0、大小写差异、多空白、中文/emoji、长度<3 短串、空串）、随机属性测试（两集合任意大小/交集，新过滤后候选必为旧算法 `>=0.85` 的超集，且最终 pairs 序列逐项等于旧实现）；保留 `scope+file_ref` 分组/顺序等价测试与复杂多组 10k 行 lag <100ms 测试。
6. **`KnowledgeScrubber.sweep`**：保持逐文件异步读；调度到首屏后空闲任务（P0-B/P1-4 scheduler）；文件间 `await yieldToMain()`；保留 `scanned/scrubbed/failed` 结果与 failure 写 error-store、返回 failure 列表；取消安全（不写半文件，使用既有 atomic/in-place 逻辑）；不并发抢占磁盘。
7. **`MemoryService` 真相源/privacy journal 完整性（不变量补充）**：`synchronize` 合并/批量提交不得减少 `recoverTruthBatch`/lstat/fsync/回读/隐私 journal 检查；批次边界合并 `synchronize` 需保留失败 journal 重试与读阻断；`privacyDeletePending`/`privacyJournalFailure` 语义不变。

#### 语义不回归证明
- **审计完整性/不可变**：归档幂等 upsert 不丢/不重（所有列含 risk/scope/eventCount/firstTs/coalesceKey；旧 19 列归档库先补列）；全部归档成功后校验再删主库；中断/重试结果每个 id 一份；审计事件/哈希链/`audit.archived` 不变；`compactReadHistory` 聚合字段/payload 文案/eventCount/firstTs 与旧一致且**对已有 live-coalesced 行按 `SUM(COALESCE(event_count,1))`/`MIN(COALESCE(first_ts,ts))`/`MAX(ts)` 加权**不丢计数；**只删事务/staged source_id 精确原始行，不删并发新追加事件**；迁移后不二次聚合；`SPARKII_AUDIT_RETENTION=off` 跳过策略不变。
- **隐私 fail-closed**：Audit/Error/Logger 读路径实时脱敏；pending/journal 未清前不回填完成、归档阻断；隐私删除同步/既有 journal 阻断不变；ErrorStore 同步 + 读路径双保险；ChatSessionStore 不另造阻断。
- **一致性/重入**：归档单写者锁防止并发写同归档库；分片仅让出同连接/独立归档连接，不跨 await 持主库事务；失败注入保留可重试状态。
- **记忆/知识**：consolidation 候选对是旧算法结果的超集（必要时断言每个旧 pair 在新算法中且顺序一致）；KnowledgeScrubber 只剥知识正文，失败清单/error-store 不变；MemoryService truth/privacy journal 不变。

#### 否定式断言
1. **归档失败注入**：写一半抛错 → 主库行数/hash 完整、无删除；重试成功且归档库每个 id 恰好一行、无 `SQLITE_CONSTRAINT`；删掉 upsert/校验/模块级单写者锁测试失败（B8 直接闭合）。
2. **维护阻塞硬阈值**：合成 50,000 行 audit DB 跑 `compactReadHistory`（按日短事务/精确 id fallback）与 `archive`：主线程单次 event-loop lag **<100 ms**（硬门槛不达标阻断）；删掉 yield/分片会失败。
3. **V2-B4/V3-B2/V4-B2 compact 并发/恢复/加权**：①primary 与 fallback 各自端到端迁移成功（含 50k T0 fallback 触发基准）；②primary 不再缺 progress 表（旧库/新库 `ensureCoalesceTables` 自动建表）；③**live-coalesced 加权反例**：先生成 `event_count=3/first_ts<T0/coalesce_key` 的行与同组 raw 行，primary/fallback/重试/已有确定性聚合混合后，总 `event_count` 守恒、`first_ts=min(COALESCE(first_ts,ts))`、`ts=max`、payload 总数正确，且 actor 使用 UTF-8 BINARY 比较；若按 `count(*)`/`min(ts)` 实现则测试失败；④已有聚合行 + 新同组原始行合并后 `event_count=old+new`、`first_ts=min`、`ts=max`，不覆盖减计数/不丢新行；⑤重复执行/同 source 集合重试不重复累加；⑥迁移标记写失败后重试不重复聚合；⑦Stage A 批次中途崩溃重启（progress staging 重置重清）无混合/重复；⑧Stage A/B 或日间 yield 期间并发 append 新 coalesced 行 → 新行保留、不被删除；⑨迁移完成后再次调用返回 null，`audit_coalesce_aggregate_ids` 保留不二次聚合；⑩外部未跟踪行占用确定性 id → 不覆盖、fail-safe 跳过/备用 id；⑪aggregate_ids 记但主表行缺失 → 重建不报错；⑫只按精确 source id 删除（断言未命中 id 不受影响）。删掉加权/统一建表/合并/精确 id/progress/aggregate_ids 测试失败。
4. **Audit/Error 读脱敏**：pending/journal 未完成时 `audit.query/exportJsonl`、`errors.list/listPage/listReadOnly/诊断` 均不含已登记明文；`archive` 仅在 audit pending/needsPrivacyMigration 时拒绝，空 registry 正常归档；删掉任一读脱敏/归档阻断失败。
5. **V2-B5 consolidation 等价与分组**：反例夹具（含空格/大小写/多空白/中文/emoji/短串/空串）与随机属性测试：任何旧 `trigramSimilarity>=0.85` 的 pair 新过滤必须允许通过，最终 pairs 序列逐项等于旧算法（含顺序）；验证 `scope+file_ref` 分组不跨组配对且候选归并顺序与旧全局 i<j 一致；复杂多组 10k 行 max lag <100ms（或分块 yield 后达标）；删掉/回退原始长度过滤或破坏分组顺序会失败。
6. **KnowledgeScrubber**：206 文件副本扫描期间 event-loop lag <100 ms（或按 H5 基线），结果 `scanned/scrubbed/failed` 与旧一致、失败写 error-store、取消不半写；删掉空闲调度/失败路径失败。
7. **隐私 journal 完整性**：`memory-r8-regression`/`memory-audit-regression`/`memory-truth-batch` 等全绿；删除/隐私阻断不提前解除。

#### 测试计划与目标
- 单测：`packages/approval/test/audit.test.ts`、`audit-migration.test.ts`、`audit-paging.test.ts`、新增 `audit-archive-idempotency.test.ts`、`audit-coalesce-resume.test.ts`（primary 缺表/已有聚合+新 raw 合并/标记失败重试/Stage A 半崩溃重置/外部 id 冲突/二次运行/并发 append 不丢）、`maintenance-cooperative.test.ts`、`memory-consolidation.test.ts`（含 scope+file_ref 分组/反例属性/顺序等价/10k lag）、`knowledge-scrub.test.ts`、`session-errors-scrub.test.ts`、`memory-r8-regression.test.ts`。
- 基准：50k audit archive/compact max event-loop lag <100 ms；单日 T0 基准脚本判定是否需要 fallback（>100ms 触发）；归档重试无约束错误；consolidation 复杂多组 10k 行 <100 ms；knowledge scrub 206 文件后台。
- 回滚/风险：中（数据迁移/归档）；归档 upsert/单写者/校验、分片进度表/幂等键均需失败注入测试；可按项回退（先只加幂等 upsert/锁，再分片）。

### P1-5 依赖与模块收敛（闭合 B10 + 非阻塞 #6）

#### 根因复述
- `apps/desktop/package.json` 运行时依赖 20 项 + 开发 12；`pnpm-lock.yaml` 约 736 条 resolution；asar 解包 288.5 MB，含 `@napi-rs/canvas` 36.6 MB、`pi-coding-agent` 22 MB、`pdfjs-dist` 27 MB、`better-sqlite3` 26.8 MB、LLM SDK（openai/anthropic/genai 约 24 MB）等；脱敏/日志/更新辅助重复实现（P0-7 已收敛部分）。

#### 具体改动点（before → after）
1. **依赖矩阵**：`rg` import + esbuild metafile + packaged smoke 交叉验证；列每个 runtime/dev 依赖的实际使用位置/功能测试；迁移仅测试用依赖到 devDependencies；删除仅“源码/构建 metafile/动态路由全部无引用”的依赖（如 `docx-preview`/`jszip` 等先逐项查，不在设计阶段断言删除）。
2. **模块收敛**：完成 P0-7 后删除 `AuditStore`/`PrivacyRedactions` 重复私有实现，统一用 `redaction-core`；日志/诊断导出辅助、更新辅助小工具等价合并（不改格式/错误码）。
3. **重库按需评估**：`@napi-rs/canvas`/`pdfjs-dist`/`xlsx`/`docx` 等若只在特定域使用，可叠 P1-1 chunk 动态加载；不删除/替换功能库除非矩阵+测试+许可审查通过；LLM SDK 由 `@earendil-works/pi-coding-agent` 带入，保留不破坏模型/工具契约。
4. **lockfile/安装**：保持 `pnpm@9.15.0` 与 `install-native-deps.mjs` prebuild 策略；lockfile 变更后安装构建打包 smoke 全跑。

#### 语义不回归证明
- 任何删除/移动有源码+metafile+packaged smoke 三重证据；licenses 保留；打包后所有动态 import/require 可解析；模型/路由/工具、PDF/DOCX/XLSX、合同审核、标书写作、技能发现、平台登录/LLM 网关全部回归；不改公开 API/数据格式/native 加载策略。
- 重复实现删除后（P0-7）隐私黄金用例/日志/审计导出语义一致；静态检查确认仅一套 `fingerprint/findMatches/marker` 实现。

#### 否定式断言
1. 依赖矩阵脚本/测试：每个被删/移依赖在源码/构建 metafile 无引用（除已删代码）；打包后 require/动态 import 全部可解析；删掉仍被用依赖会构建/测试失败。
2. 打包产物 licenses/notice 全；`pnpm test/typecheck/lint/build/dist`、contract eval、smoke:pi-runtime、packaged smoke 全绿；删掉任何必需依赖失败。
3. 重复脱敏实现不存在：源码扫描 `findMatches|solveMarker|redactionVariants` 仅 `redaction-core`（审计/隐私适配器调用）一处定义；P0-7 黄金测试通过；删掉收敛会失败。

#### 测试计划与目标
- 全量 `pnpm test`、`pnpm typecheck`、`pnpm lint`、各 package build、`pnpm --filter @sparkii/desktop eval:contract`、`pnpm --filter @sparkii/desktop dist`、`smoke:pi-runtime`、packaged smoke/acceptance。
- 目标：确认无用 dev/运行时依赖移除/归位、重复实现仅一套、asar/P1-1 体积目标合计达成（≤190 MB）；不明确收益的依赖保留并记录。
- 回滚/风险：中；依赖变更可锁文件整体回退；不为了体积删功能依赖。

---

## 6. 整体功能影响评估

| 功能面 | 涉及项 | 影响判断 | 依据/必须回归 |
|---|---|---|---|
| 启动/首屏/设置 | P0-3、P0-4、P0-1、P0-2 | 窗口更早可见（启动页 ≤3s）；runtime/更新扫描后台；`setupUpdateService` 快速 init 仍在 loadFile 前、仅 scan 延后；文档解析按需状态沿用既有字段/文案，不改变 `getDocumentParse` 精确返回；IPC 等待 ready 后返回同结构 | 隔离冷/热启动、`boot-splash`、`ipc.test.ts:5851-5864`（不新增字段）、设置 IPC tests；诊断 runtime 缓存值准确 |
| 日志写入/导出/诊断 | P0-1、P0-5、P0-7 | 统一段模型（旧 `.1..4` 迁移 + 冻结/轮转 `sparkii.log.<seq>.jsonl` + active，正常总 5 段硬上限、pending 软上限 `5 + pendingFreezeCount`（每新 generation 首冻/每次 active 超阈轮转最多 +1，active 始终被冻结清洗且 ≤MAX_LOG_BYTES）、完成清理后 `pruneToCap` 回 ≤5 并重置计数、old→new 单一排序）；JSONL 格式不变；导出最多 4MB 合法行边界（含冻结段）且不无限等待 scrub；生产 `registerSecretWithJournal` 同步登记/每代首次冻结+后台分块回填、pending 幂等重试不重复冻结/不增计数；直接同步 API 保持既有测试；完成写序 state 先写后删副本/删 marker，完成残留不误 pendingUnknown；有效副本损坏时读/写日志仍可用并报警（不丢行）、export 阻断；全副本损坏/缺失且非完成残留 `pendingUnknown` 时仅安全占位+报警、不泄明文；后台冻结段与同步 log/register/rotate 串行化不丢行 | `logger.test.ts`/`logger-journal.test.ts`、统一段/软上限/并发 yield/完成清理崩溃/并发矩阵/损坏读写/失败注入/导出测试、`live-verify-decision-ia.mjs`/`live-verify-detail-fixes.mjs` 适配 |
| 隐私删除/记忆/会话 | P0-7、P0-2、P0-5、P1-4 | liveSnapshot=registry∪有效 pending sidecar/journal/prev∪内存 pending；registry 写失败仍实时脱敏；冗余 pending 副本写序 sidecar→journal→registry；`redactSession` 永不因 pattern 未变跳过，原始 sessionId 先过滤再脱敏；有效副本损坏时读用 safeSnapshot 不抛错/不覆盖，写/恢复/导出/归档阻断；完成清理先写 state（completedGeneration/fingerprint）并读回再删副本/删 marker，完成残留先判并幂等清理/隔离不进 pendingUnknown（V5-B1）；所有副本损坏/缺失但存在 pending 文件且非完成残留 → pendingUnknown 保守 fail-closed（读阻断/安全占位/`PRIVACY_PENDING_UNKNOWN`、ingest 不落原始明文），显式 confirmCorrupt 先写 corruptRecovery 完成态再 rename/move 至 `.corrupt-<ts>/` 并记录丢失 pending patterns + session 警告才恢复；ErrorStore 读路径实时脱敏且 `clearOne` 支持脱敏 id；多段/崩溃/清理中途并发恢复 | `privacy-redactions.test.ts`、`memory-r8-regression.test.ts`、`memory-audit-regression.test.ts`、`memory-service.test.ts`、`session-errors-scrub.test.ts`、`scrub-journal-recovery.test.ts`、`error-store-redaction.test.ts` |
| 更新（检查/下载/安装/保留/审计链） | P0-4、P0-2、P1-1/P1-2 | 语义不变；快速 init 在 loadFile 前保证 hasUpdateService/ready 门控；每启动后台完整校验；无 size/mtime 安全缓存；安装前无条件重验；当前版本 pending 保留；abort 不写审计/不删包/不改状态 | `update/*.test.ts`、`update-background-scan.test.ts`、`update-ipc.test.ts`、`install-startup-verify.test.ts`、`update-state-mirror.test.ts`、同大小+mtime 篡改测试、quit-abort 测试 |
| 平台登录/LLM 网关 | P0-2、P0-7、P1-2 | 请求频率/状态机/错误码不变；同 Key 不重复日志/审计/DPAPI；`onSecret` 返回 `{ok,pending,failed}`，pending 不算失败不误报 warn 但持续单飞重试；生产日志新 secret 同步<100ms/后台回填不阻塞刷新；registered/persisted 分离失败可重试；owner/key 代际隔离不变；平台 Key 不进日志 | `platform-session.test.ts`、`platform-llm.test.ts`、`platform-llm-runtime.test.ts`、`on-secret-idempotency.test.ts`、`platform-llm-key-persist-retry.test.ts`、换号/登出 E2E |
| 雷达同步/缓存/附件 | P0-6、P1-2 | 协议/原子性/token/generation/403/401/retry/保留事件语义不变；首拍偏移；纯字段规范化外提，DB 决策在事务内；事件 defer 默认兼容旧调用、coordinator 延迟且 schema/顺序/epoch 检查 | 全 radar 系列测试、`radar-sync-apply-perf.test.ts`、100 条单页 <50ms/1000 条 max lag<100ms、事件顺序/abort 测试 |
| 合同审核/旧合同会话/法规库 | P1-2、P1-3、P0-7、P1-4 | LegacySurface 仅懒加载保留；`ContractSurface` named export 同步包装保留；旧会话/导出/确认/重新审核功能不变（测试等待**真实 legacy 内容**，非空 DOM）；ErrorBoundary 失败态；合同 IPC/法规库不变 | `contract-surface.test.tsx`（等待真实内容+保留全部断言）、`contract-ui-regression.test.tsx`、`contract-*`、contract eval、Vite manifest/metafile chunk 断言 |
| 标书写作/表格/图表导出 | P1-1、P1-2、P1-5 | 功能/格式不变；chunk 化/裁剪保留运行时依赖/字体/licenses；主进程动态 chunk 在 asar 验证 | `bid-writing-surface.test.tsx`、表模型/导出/图 tests、packaged smoke |
| 文档解析/OCR/PDF 预览 | P0-3、P1-1/P1-2 | 启动不再 eager；首次按需 `ensureDocumentParse` 打包态默认 resourcesPath 可找到 archive（V2-B3），单飞/失败清理；modules catalog 同步 resourcesPath 且 **`modules.json`/`README.md`/`licenses/**` 随 extraResources 三项打包/不被 prune（V3-B1/V4-B1）**；下载/导入前确保解压；错误码/OCR/进度与 `getDocumentParse` 返回形状不变；不向未解压 models 写 optional；诊断未验证 runtime 返回完整 RuntimeVerification 的 pending | `document-read`/`document-parse-supervisor`/preview tests、`document-parse-singleflight.test.ts`、`scan-pdf-prefix-privacy.test.tsx`、隔离打包首启+packaged catalog/许可 smoke |
| 权限/process.exec/沙箱 | P0-3、P1-3 | runtime 未就绪拒绝 process.exec（`SHELL_DISABLED`）；解压后同进程 `allowShellExecution` 动态变为可用；`HostShellAdapter` 增加 canRun 并更新实现/测试桩；移除 researchSandbox 构造不影响 hostShell/权限判定 | `runtime-dynamic-shell-ready.test.ts`、`legacy-shell-retirement.test.ts`（更新动态断言）、`runtime-assemble.test.ts`、`host-shell-*`/`ipc.test.ts:8912` 桩、security/approval tests |
| 技能发现/配置/模型配置 | P1-1/P1-2/P1-5、P0-2 | 模型配置最终内容一致（无变化可跳过写）；技能/配置加载路径格式不变；`tools` 先复制使 Pi PATH 更早可用 | config/skill-library/profile tests、`pi-model-config` tests、平台模型加载测试 |
| 审计/错误中心 | P0-2、P0-7、P1-4、P1-2 | 表结构/归档 schema/保留/审计链/错误聚合字段不变；重复登记跳过只限于无新变化且无 pending/journal 损坏；空 registry 归档正常、有 patterns 无 marker 阻断迁移；归档幂等/模块级单写者/失败重试；compact 统一建表（primary/fallback 共用 progress）+ **加权 delta（`SUM(COALESCE(event_count,1))`/`MIN(COALESCE(first_ts,ts))`/`MAX(ts)`/UTF-8 BINARY actor max）** + 确定性 id 幂等合并/不覆盖不重复 + 精确 source id 不删并发新事件 + Stage A 半崩溃重置 + aggregate_ids 防二次聚合/主行缺失可重建；Error 读实时脱敏且 messageTemplate normalize 一致、clearOne 兼容脱敏 id、pendingUnknown 抛 `PRIVACY_PENDING_UNKNOWN` | `audit*.test.ts`、`error-store-redaction.test.ts`、`audit-archive-idempotency.test.ts`、`audit-coalesce-resume.test.ts`、`problem-identity` tests |
| 安装包/发布/自动更新产物 | P1-1、P0-4 | 裁剪保留 native/licenses/字体/wasm/**document-parse modules.json/checksums/README.md/licenses**（extraResources 三项显式复制）；`meta.json` 不打包；最新清单生成逻辑不变；安装/升级链路 smoke | `pnpm dist`、产物断言、packaged smoke、`create-release-manifest`、升级/回滚 E2E |
| 启动页期间退出/导航/沙箱 | P0-3 | splash 无 preload API/node；导航守卫在应用页前安装；退出中止 provisioning 子进程并保留可重试目录；不白屏 | `boot-splash` 集成测试、dev/生产路径测试、退出清理 spy、导航守卫测试 |

---

## 7. 架构不变量清单（实施/审核逐条核对）

- **I1 隐私 fail-closed（输出安全）**：任何日志/导出/审计/错误中心/会话/记忆/诊断输出不得含已登记明文；输出用 **liveSnapshot = 持久化 registry/DB ∪ 有效 pending sidecar/journal/prev ∪ 进程内 pending**（V2-B1/V4-B4）；pending/journal 写成功但 registry 失败仍用 live pending 脱敏；**至少一个完整有效 pending 副本时，损坏其他副本读路径用 safeSnapshot 继续脱敏不抛错/不覆盖/不丢行，恢复/导出/归档等阻断且报警（V3-B4）；所有 pending 副本损坏/缺失但存在 pending 文件/标记（pendingUnknown）时进入保守 fail-closed（Logger.log 仅安全占位+报警、Error/Audit 读抛/返回 `PRIVACY_PENDING_UNKNOWN`、不输出明文，V4-B4）**；pending/journal 未清不得放行未脱敏数据。
- **I2 跨物理行 secret**：登记/匹配保留 `\r\n|\r|\n` 分片及 JSON 转义变体；统一 golden 夹具覆盖中文/emoji/CRLF/JSON 转义/损坏行。
- **I3 登记表损坏 fail-closed**：`privacy-redactions.json`/audit/error registry/初始化标记非法、缺失、symlink/junction、硬链接、非普通文件时继续拒绝（抛错/`blocked`/write-block），不得静默当空登记。
- **I4 隐私删除/回填持久化语义**：所有 store 使用冗余持久 pending sidecar/marker/journal/prev 与完成标记；**新 pending generation 全局严格单调（V6-B1：`nextGeneration()=max(state.completedGeneration, marker/有效或可解析/prev gen, 0)+1`，不得复用 ≤completedGeneration；confirmCorrupt 完成态也纳入 max）**；登记写序固定 pending sidecar→marker→journal→registry；**完成写序（V5-B1）必须先原子写 state（completedGeneration/fingerprint）并读回校验，再删三份 pending 副本、最后删 marker；完成残留仅当全部残余 pending 文件均可解析且 gen ≤ completedGeneration 时按 state 证明幂等清理/隔离；任一不可解析/未知 generation 残骸（非 corruptRecovery:true）必须进入 pendingUnknown 保守 fail-closed 且不得删文件，不得误判完成残留**；登记前先写完整 pending、合并 live pending、回填+校验成功后清；任何失败/崩溃保留 pending 并阻断跳过/归档；日志多段覆盖 secret 与 sessionId（多形态哈希；**过滤必须在 redactLine 之前用原始 ctx.sessionId**）；`redactSession` 永不 pattern-only 跳过；有效副本损坏时读可用但写/恢复阻断，全副本损坏且非完成残留 pendingUnknown 时读写均保守 fail-closed，需显式 confirmCorrupt 先写 corruptRecovery 完成态再 quarantine 隔离证据并记录丢失 pending patterns + session 警告后恢复；不提前解除阻断/不谎报成功。
- **I5 平台 Key/账号代际绑定**：平台 Key 只存 keyring/内存，不落日志/settings/models.json；`platform.llmKeyOwner`/账号代际校验、换号/登出/失效清理与旧 Key 阻断不变；`tokenSource`/session/api_key 协议不变；`registered*` 与 `persisted*` 分离，失败可重试。
- **I6 平台/登录票安全**：平台 ticket 不出 Main、不写日志/不跨 IPC；`platform-session` 401/112/403/115/321/bootstrap/LLM/法规库契约不变。
- **I7 更新验签/防降级**：签名/公钥/序列号/nonce/expiresAt/version 下限、STATE_TAMPERED、`update-state.json` MAC/格式/镜像、审计链不变；**不得用本地可伪造 size/mtime 缓存跳过 SHA-512**；安装前 `runInstallTransaction` 无条件 `verifyArtifactBytes`。
- **I8 更新保留与安装事务**：`pending/<currentVersion>` 恢复介质保留（`installer.ts:1369-1370`）、哨兵/结果/shutdown/快照/回滚/watchdog/NSIS 参数不变；新增 sidecar/journal 不得触发 STATE_TAMPERED；后台扫描 abort 返回 ABORTED、不写审计/不删包/不改状态；`whenReady` init 时即存在且必 settle。
- **I9 IPC 契约冻结**：169 个 channel（含多行 `ipc.ts:6020` parseDocumentPreview）名、`preload/api.ts`、入参/返回/错误码不变；拆分不重复/不漏注册；单例状态共享；update IPC 经 `whenReady` 仅延迟不改结构。
- **I10 数据格式与迁移兼容**：`settings.json`、`privacy-redactions.json`（键集合不变）、`audit.db`/`sessions.db`/`errors.db`/`memory.db`/`radar-lifecycle.db`、`update-state.json`、审计链、旧 registry 格式可读/可迁移；sidecar journal/state 不破坏旧读取路径；**`*.scrub-state.json` 扩展 v2 `{completedGeneration, corruptRecovery?}`，旧 v1 无此字段默认 `completedGeneration=0/corruptRecovery=false`（旧 state 不被误当完成证明）；pending marker/sidecar 扩展 `freezeCount` 缺省 0；`audit.db.privacy-redactions.json` 旧格式（无 physicalNewline）默认兼容**；**sidecar/marker/journal `generation` 必须按 V6-B1 `nextGeneration()` 严格单调递增并持久化，`completedGeneration` 参与下代下界**。
- **I11 审计不可变/保留/重试**：90 天/5 万行、归档先全写成功并校验再删主库、归档 upsert 幂等（所有列含 risk/scope/eventCount/firstTs/coalesceKey）、失败不删/不重、模块级规范路径单写者锁、`audit.archived`/`audit.coalesced` 保留、VACUUM 不在热路径/读取路径无条件执行；`compactReadHistory` **只删本事务/Stage source_id 精确原始行**，不删并发新事件，中断重试幂等且不二次聚合；归档在空 registry 正常、在有 patterns 无 marker 时阻断迁移。
- **I12 权限/沙箱与进程执行**：`platformReadyFor` 能力判定、hostShell Job Object 边界、路径围栏/受保护根、审批/任务租约/沙箱语义不变；runtime 未就绪 `process.exec` 仍拒绝（`SHELL_DISABLED`），解压后同进程动态可用（`allowShellExecution` 谓词 + live `hostShellReport`）；不依赖 AppContainer/researchSandbox；`security/windows-sandbox.ts` 研究模块保留。
- **I13 Renderer 白屏闸门**：`check-renderer-bundle.mjs` 通过（renderer 无 `better-sqlite3`/`node:*`/`electron`/`__vite-browser-external`）；LegacySurface 懒加载 ErrorBoundary/Suspense 防白屏；主进程 chunk 不泄漏 Node/密钥逻辑到 renderer。
- **I14 构建/打包完整性**：保留 Windows x64 `better_sqlite3.node`、必要 wasm/字体/`icudtl.dat`/licenses；**保留 `resources/runtime/document-parse/modules.json`/`checksums.json`/`README.md`/`licenses/**`（extraResources 显式新增三项复制 + prune 保留清单，不按 `*.json`/`*.md` 误删；断言与打包清单一致）**；`dist-electron/meta.json` 不打包；同时检查 asar 与 asar.unpacked 并报告两者体积/清单；不删运行时必需文件；appId/NSIS/签名/watchdog 语义不变；`smoke:pi-runtime` 两 transport 通过。
- **I15 平台业务契约**：雷达 delta/token/generation/事件 schema/顺序、合同配置/法规库/审核/导出、标书写作/表格/图导出、技能发现/profile 配置、记忆确认/提案/提炼语义不变。
- **I16 主线程响应**：新增周期/维护/回填/扫描任务主线程同步块硬上限 <100 ms（关键路径 <50 ms）；长任务分片/让出/worker；任何 `await` 后必须检查竞态/`isCurrent`；Logger 后台清洗每块 <100ms 且只处理冻结段。
- **I17 幂等与零额外工作**：同 Key/同登记文本/已清理日志/未变 pending 重复触发零写盘、零全表扫描、零重复 SHA-512、零重复解压/哈希（否定式测试钉住）。
- **I18 日志段/轮转安全（V3-B3/B4/V4-B3/V5-B1/B2）**：统一段模型（旧 `.1..4` 映射 + 历史/冻结段 `sparkii.log.<seq>.jsonl` + active）单一 old→new 排序；`MAX_LOG_SEGMENTS=5` 为正常路径硬上限；**pending 路径软上限 `segmentCap = 5 + pendingFreezeCount`（每个新 pending generation 首冻最多 +1、每次 active 达到 MAX_LOG_BYTES 的 size 轮转最多 +1；同 secret 重试 0；`pendingFreezeCount` 持久化并在启动按段数校正；禁用固定 ≤6 上限）**；pending 期间不删 oldest，但每次 freeze/rotate 将 active 清空为新段使 active ≤MAX_LOG_BYTES（除单个超限行）且旧 active 必被后台清洗；pending/journal 清空并写 state 后 `pruneToCap()` 裁回 ≤5 并重置计数；**完成清理必须 state（completedGeneration/fingerprint）先写并读回再删副本/删 marker；完成残留幂等清理不误 pendingUnknown**；隐私操作/导出/崩溃恢复覆盖全部段；导出按一致段列表/identity 校验读取且不无限等待后台 scrub；轮转不丢当前行、不删未脱敏段、不破 JSONL；后台清洗只改冻结段，与同步 log/轮转/register/redactSession 通过同步临界区/唯一 temp/identity 校验隔离，绝不覆盖新追加行或丢 journal 操作；导出输出有界（≤4 MB 完整 JSONL 行/UTF-8 边界+截断行）且不挂死；有效 pending 副本下读日志可用不丢行、export 阻断；全副本损坏且非完成残留 pendingUnknown 时仅安全占位+报警、不泄明文。
- **I19 脱敏持久化完成标记/迁移（B1/B2/V2-B1/V2-B8/V3-B4/V4-B4/V5-B1/V6-B1）**：每个 store 的冗余 pending sidecar/marker/journal/prev 按 sidecar→marker→journal→registry 登记写序先写后清；**任何新 pending 写入前必须按 §3.0 `nextGeneration()` 全局严格单调分配并持久化 generation（`G_new > state.completedGeneration`，绝不复用；`confirmCorrupt` completedGeneration 同样纳入 max）**；**完成必须先原子写 state（completedGeneration/fingerprint）并读回校验，再删副本、最后删 marker；完成残留仅当全部残余 pending 文件均可解析且 generation ≤ completedGeneration 时按 state 证明幂等清理/隔离；任一不可解析/损坏/缺或未知 generation 的残余文件，非 `corruptRecovery:true` 时必须进入 pendingUnknown 保守 fail-closed 且不删除文件，不得误走完成残留/静默删除**；指纹匹配且无 pending/损坏才可跳过；旧版本/旧数据目录无标记按一次全量回填；`AuditStore` registry 文件与 DB 表并集校验；空 registry 无需迁移/不阻断归档，有 patterns 无 marker 阻断迁移，registry 缺失但 initialized/DB 曾登记按 I3 fail-closed；副本损坏保留证据不覆盖，存在有效完整副本时读合并并集 safeSnapshot、写/恢复/导出阻断，无任何有效副本但存在 pending 文件/标记且非完成残留时 pendingUnknown 保守 fail-closed；显式 confirmCorrupt 先写 corruptRecovery 完成态再将原文件 rename/move 至 `.corrupt-<ts>/`，并记录丢失 pending patterns + session 两类警告（重启不复发）。
- **I20 运行时/文档解析 provisioning 完整性（B6/V2-B3/V3-B1/V4-B1/非阻塞 #1）**：checksum/layout/7z 参数/错误码不变；`ensureDocumentParse` 单飞失败清 rejected、不缓存失败、不删用户 optional models、未就绪不写 models；**打包/按需默认解析 process.resourcesPath/SPARKII_RESOURCES_PATH（显式参数优先），modules catalog 同步且 `modules.json`/`README.md`/`licenses/**` 通过 extraResources 三项随包、prune 保留**；启动页/退出清理/导航/沙箱隔离；`runtime/tools` 独立先复制；诊断 runtime 缓存（未验证时返回完整 RuntimeVerification 的 `runtime verify pending` 不谎报 ready，仅真实 verify 后更新 ready/versions）；`HostShellAdapter.canRun` 契约与桩一致。
- **I21 归档/维护重试幂等与单写者（B8/V2-B4/V2-B5/V3-B2/V4-B2/非阻塞 #8/#13）**：归档 upsert 幂等（全列/旧 19 列补列）、全量校验后删主库、模块级规范路径单写者锁；`compactReadHistory` 入口统一 `ensureCoalesceTables`（primary/fallback 共用 progress；旧库 `CREATE TABLE IF NOT EXISTS`，归档库忽略）；**delta 对 live-coalesced/已有聚合行加权（`SUM(COALESCE(event_count,1))`、`MIN(COALESCE(first_ts,ts))`、`MAX(ts)`、UTF-8 BINARY max actor）**；确定性聚合行按加权 source delta 幂等合并不覆盖减计数、不重复累加，`audit_coalesce_aggregate_ids` 防二次聚合/外部 id 冲突 fail-safe、id 已记但行缺失可重建；Stage A 每日起始重置（staging/snapshot_upper）半崩溃重来；只删精确 source id、不删并发新事件；`audit.coalesced` 既有标记优先语义注明；`findSimilarPairs` 保留 `scope+file_ref` 分组 + 归一化 gram 集 size 必要过滤 + 按原索引归并输出顺序等价；不跨 await 持有 SQLite 事务。
- **I22 主进程动态 chunk/external/路径契约（B10/V2-B6）**：主进程 `splitting+outdir+metafile` 才允许本地动态 chunk；external 列表只在 packaged asar 验证后扩展；`preload` 保持 CJS；`dist-electron/**` 包含 chunk；**path-sensitive 模块（index/runtime/document-parse-layout/document-parse-modules/update-installer/updater-adapter）不得进入 chunks 或必须改用稳定基准**；LegacySurface 仅 lazy chunk；迁移兼容路径（legacy key/external-services/update-state/旧合同会话）保留。
- **I23 MemoryService truth-source/privacy journal 完整性（非阻塞 #8）**：`recoverTruthBatch`/truth-path lstat/fsync/回读/隐私 journal/读阻断/删除完成后释放语义不因 P1-4 的批次合并或同步优化而回归；不得在日志/审计/会话清理完成前解除阻断。
- **I24 ErrorStore 实时映射/清除契约（V2-B9）**：读/导出/upsert 返回的 `messageTemplate` 必须与 `normalizeMessageTemplate(redactWithSnapshot(...))` 一致，展示字段无明文，聚合字段不变；`clearOne(id)` 支持 raw id 与脱敏后 id 匹配删除；不得因 pending 状态静默失效。
- **I25 Logger 并发/异步入口/统一段修复（V2-B7/V3-B3/V4-B3/V5-B2）**：后台清洗只改冻结段；统一段模型/正常 5 段硬上限/pending 软上限 `5+pendingFreezeCount`（每新 generation 首冻与每次 size 轮转最多 +1，同 secret 重试 0；active 始终被冻结清洗且 ≤MAX_LOG_BYTES）/恢复 `pruneToCap` 回 ≤5 并重置计数/old→new 排序；完成清理 state 先写后删、完成残留不 pendingUnknown；生产 onSecret 用 `registerSecretWithJournal`（幂等：已有 pending 且无新模式直接返回 pending 不重写/不冻结/不增计数；同步登记+新 generation 首冻<100ms、后台分块回填，pending 不阻塞平台刷新/不误报失败；`hasPendingScrub()` 单飞重试）；export 有界不挂死；同步 `log/registerSecret/redactSession/轮转` 不丢行、不丢 journal 操作、无 temp 冲突；直接同步 API 语义保持；启动/退出失败可见。
- **I26 损坏 journal/pending 读写分层（V3-B4/V4-B4/V5-B1/V6-B1）**：先判完成残留（state completedGeneration/fingerprint 匹配、无更新 generation，且**全部残余 pending 文件均可解析且 gen ≤ completedGeneration**）并幂等清理/隔离（corruptRecovery 移入 `.corrupt-<ts>/`），不误 pendingUnknown；**存在任何不可解析/损坏/未知 generation 的残余 pending 文件且非 corruptRecovery:true 时不得走完成残留，必须 `pendingUnknown` 保守 fail-closed 且不删文件**；存在至少一个完整有效 pending 副本（sidecar/journal/prev）时，读路径（Logger.log/ErrorStore.list*/AuditStore.query/mapRow）用含全部 pending 模式的 safeSnapshot 脱敏成功、不抛错不丢行不修改/覆盖损坏副本；恢复/变更/export/exportJsonl/archive/registerSecret/redactSession 阻断并报警；registry 损坏仍按 I3 抛错；**所有 pending 副本损坏/缺失但存在 pending 文件/标记且非完成残留（pendingUnknown）时，读/写均不得落明文：Logger.log 仅写无敏感 ctx 安全占位+onWriteError/stderr（consoleEcho 不泄 raw），ErrorStore.list*/listPage/listReadOnly/upsert/recordError 与 AuditStore.query/mapRow/append 抛/返回结构化 `PRIVACY_PENDING_UNKNOWN`（明确失败，不返回明文/不落原始 message/payload/空结果冒充成功），export/archive/mutation 阻断**；显式 confirmCorrupt 先写 corruptRecovery 完成态再 quarantine 原文件、记录丢失 pending patterns + session 删除两类警告后恢复；Logger.log 在 registry 也不可用时不静默丢 error 行（安全占位）。

---

## 8. 测试与验收门槛（每批结束）

### 8.1 通用命令

```powershell
pnpm typecheck
pnpm lint
pnpm test
pnpm --filter @sparkii/desktop eval:contract
pnpm --filter @sparkii/desktop build:renderer   # 内含 check-renderer-bundle.mjs
pnpm --filter @sparkii/desktop build:main
pnpm --filter @sparkii/desktop smoke:pi-runtime
pnpm --filter @sparkii/desktop dist             # P1-1/P1 批次必跑
```
新增隔离脚本：启动计时（临时隔离目录、只杀自己 PID 树）、真实 DB/日志临时副本基准、event-loop lag 采样（15 分钟/合成负载）、失败注入脚本；不得写 owner 真实 data/runtime。

### 8.2 P0-A 验收门槛（全部为单一可证伪硬标准）

| 检查 | 硬标准 |
|---|---|
| 全量 tests/typecheck/lint | 全绿；隐私/日志/审计/错误/平台相关测试无跳过/无放宽断言 |
| 同 Key 幂等（真实 743 KB 日志 + 29,738 行 audit + errors 副本） | 第 2–10 次刷新：store 入口各 **<10 ms**；日志旧前缀字节/inode 不变、仅追加预期 `platform_request`/`platform_llm_config_loaded` 行、无 cleanup temp/rewrite；Audit/Error 无全表扫描/无 VACUUM（SQL/文件 mtime spy）；DPAPI `secrets.set` 首次 KEY+OWNER 共 **2 次**，后续 **0 次**；同 Key 有 pending 时仍触发恢复重试且 pending 不输出失败 warn/不阻塞 `<500ms` 刷新 |
| 首次新 secret / 迁移（V3-B3/V4-B3/V5-B2） | 生产 `onSecret` 新 secret 走 `registerSecretWithJournal`：同步登记/每代首次冻结主线程块 **<100 ms**，后台每块 **<100 ms**、总回填目标 ≤2 s（80MB 日志也不在同步段全写）；pending 期间多次 5 分钟刷新/重试不重复写 pending/registry、不重复冻结当前段/不增 pendingFreezeCount；日志正常总段数 **≤5**，pending 期间 **= 5 + pendingFreezeCount**（初始 6 段+新 generation 允许 7 段且旧 active 被清洗、active 达阈自动轮转保持 ≤MAX_LOG_BYTES），恢复后 `pruneToCap` 回 **≤5** 并重置计数；旧版本无 marker 迁移一次性 ≤2 s（后台/受控批量）；29,738 行 audit 新模式回填主线程单次阻塞 ≤100 ms（协作式）；无明文残留（raw 文件搜索） |
| 启动日志清理 | 已迁移 743 KB 日志 `redactMemoryPromptLogs` **<50 ms** 且 mtime/inode/hash 不变；带真实日志副本隔离热启动→窗口 **≤8.5 s** |
| P0-7 批量/兼容 | 批量 `withSnapshot/redactLines` 每批 refresh O(1)（spy 次数≤2/批）；单次 `redact/contains/size/usesCharacter` 删 registry/symlink 仍抛错；黄金语义逐字一致 |
| 失败/崩溃恢复（V5-B1/B2/V6-B1） | B1/B2/B3/B7/V2-B1/B2/B3/B7/B8/B9/V3-B3/B4/V4-B3/B4/V5-B1/B2/V6-B1 失败注入全绿：**完成 generation G 后新 secret/session 注册获得 G_new=G+1（连续递增、confirmCorrupt 后继续 >completedGeneration），registry 写前/写失败崩溃重启走正常 pending 恢复（不完成残留/不删 pending/读无明文/session 行删除）；不可解析/未知 generation 残余 + 旧 state G 必须 pendingUnknown 保守 fail-closed 不删文件（corruptRecovery:true 仅 quarantine 保留证据）**；pending sidecar→marker→journal→registry 写序、**journal 成功但 registry 写失败时 liveSnapshot 仍脱敏**；**完成写序 state（completedGeneration/fingerprint）先写并读回→删副本→删 marker**；**清理崩溃矩阵**（state 前/后、删第1/2/3份副本后、删 marker 后、quarantine 各步）重启：state 前正常 pending 恢复，state 后任一崩溃点命中完成残留**不误 pendingUnknown、不丢行、不误报 lost pending、不重复清理告警**；清理中途并发新 generation 注册不删新 pending/新 marker、不丢新 secret；state 写失败保留全部 pending；confirmCorrupt state 后/quarantine 中途重启不复发、证据在 `.corrupt-<ts>/` 且两类丢失警告只记一次；单副本损坏但冗余副本有效时读路径（Logger.log/ErrorStore.list*/AuditStore.query）不抛错不丢行不覆盖且使用含全部 pending 的 safeSnapshot，export/archive/register/redactSession 阻断；**所有 pending 副本损坏/缺失且非完成残留 → pendingUnknown：Logger.log 仅无敏感 ctx 安全占位+报警（consoleEcho 不泄 raw）+不丢行计数，ErrorStore.list*/listPage/listReadOnly/upsert/recordError、AuditStore.query/mapRow/append 抛/返回 `PRIVACY_PENDING_UNKNOWN` 不落原始 message/payload，export/archive/mutation 阻断**；升级迁移；Error 读路径实时脱敏与 `clearOne` 脱敏 id 删除；日志 sessionId 多形态哈希在过滤/redactLine 前匹配删除/轮转阻断；后台清洗各 yield 点并发 log 无丢行/无操作丢失/无 temp 冲突；统一段正常 ≤5/pending=5+pendingFreezeCount/恢复裁剪 ≤5/old→new 排序/freeze 段纳入/新 generation 旧 active 清洗；空 registry 归档成功/有 patterns 无 marker 阻断；无明文可读/raw |
| 周期运行 | 15 分钟（真实/加速）：`bootstrap`→`config_loaded` **<500 ms**；无 300 s 对齐的 >100 ms event-loop lag；日志按 300 s 周期出现但不改历史文件 |
| 平台回归 | 登录/换账号/登出/Key 失效/重领/DPAPI 首次失败第二次重试/半写重试全绿；同 Key 跳过不影响 tokenSource 切换/绑定 |

### 8.3 P0-B 验收门槛

| 检查 | 硬标准 |
|---|---|
| 全量 tests/typecheck/lint | 全绿（update/radar/document/runtime/IPC/shell readiness） |
| 启动画面/首屏 | 全新临时 runtime 启动：启动画面可见 **≤3 s**；后台解压完成工具可用；fd/rg 复制早于 Portable Git 完成；已有 runtime 窗口 **≤3 s**；带日志副本热启动 **≤8.5 s** |
| 动态 shell 就绪 | runtime 未就绪 `process.exec` 返回既有 `SHELL_DISABLED` 并审计拒绝；解压完成后同进程同一 router 成功（无需重启）；`legacy-shell-retirement.test.ts` 更新后全绿；`allowShellExecution` 每次请求求值 |
| 文档解析 | **打包态隔离首启（V2-B3/V3-B1/V4-B1）**：空 runtime + 打包 resourcesPath 首次 `document.read`/模块下载/导入触发 SHA-256+解压生成 READY 成功，无 override 也能找到 archive；**packaged smoke：`resources/runtime/document-parse/modules.json` 存在且 `defaultModulesCatalogPath()` 可解析出 baseline/seal/formula/chart，`listDocumentParseModules` 未解压不误报已装、下载/导入手动路径能找到 catalog；`README.md` 与 `licenses/**` 实际存在（与 extraResources 三项清单一致），prune 保留 modules.json/checksums/README.md/licenses**；并发两次 `ensureDocumentParse()` 哈希/解压各 1 次；失败后 rejected 清理、第二次重试成功；`getDocumentParse` 现有精确返回形状不变（`ipc.test.ts:5851-5864`）、不谎报可解析且不写 models；88 MB SHA-256 主线程 lag <50 ms；诊断 runtime 未验完毕返回完整 RuntimeVerification（字段齐全，error:`runtime verify pending`）不误报 ready |
| 更新后台扫描/B5 | `setupUpdateService` 在 loadFile 前完成 HMAC/initUpdateService/service 赋值（hasUpdateService 为 true 且 `whenReady` promise 已创建/必 settle），仅 scan 延后；窗口不被 345 MB 哈希阻塞；后台完整扫描（无 size/mtime 跳过）主线程 lag **<100 ms**；同大小+恢复 mtime 篡改被检 `ARTIFACT_INVALID`、删除坏包、写审计；`whenReady` 覆盖全部 update IPC 含 getAppVersion 且 fake service 同步更新；quit/流中 abort（含四文件读/JSON parse 阶段）返回 ABORTED（非 ARTIFACT_INVALID）、不写审计/不删包/不改状态/无未处理拒绝/下次重扫；安装前无条件重验拒绝断言；当前版本 pending 保留 |
| 雷达同步/B9 | T0 基线记录；合成 100 条单页最大主线程同步块 **<50 ms**（硬阈值）；1000 条总 delta max lag **<100 ms**；默认 timer 首拍 300_000，生产首拍偏移确定且不联网；事件顺序/schema/epoch 切换丢弃/`isCurrent`/协议测试全绿 |
| 启动 event-loop lag | 启动/15 分钟运行最大 lag **<100 ms**（硬阻断），无 300 s/8 s 对齐长任务 |

### 8.4 P1 验收门槛

| 检查 | 硬标准 |
|---|---|
| 全量 tests/typecheck/lint/contract-eval | 全绿；IPC 169 channel 快照（含多行 6020）不变；preload/类型契约不变 |
| 构建/包体 | `pnpm dist` 成功；asar 与 asar.unpacked 均无 `*.map`/非 win32-x64 prebuild/`sqlite3.c`；存在 win32-x64 `better_sqlite3.node`/licenses/必要资源；**存在 `resources/runtime/document-parse/modules.json`/`checksums.json`/`README.md`/`licenses/**`（与 extraResources 三项一致）且 catalog 可解析**；`meta.json` 不在打包资源；`app.asar` **≤190 MB**（基线 226 MB，至少 −40 MB）并报告 `app.asar.unpacked` 体积/文件清单；pi-runtime 产物总大小 **≤18 MB**（基线 31.1 MB）；`build-main` metafile 证明本地动态 import 独立 chunk 且主入口不包含，**且 path-sensitive 模块（含 path-bases 若含 import.meta.url）不在 chunks 中**；renderer 白屏检查通过 |
| 打包 smoke | 解压/安装产物中主进程 `require('better-sqlite3')` 成功读写；同一 pi-runtime entry 的 fork/utility（MessageEvent.data/direct）smoke 通过；PDF/DOCX/XLSX/合同审核/标书写作/平台登录/模型/雷达/文档解析/技能发现 smoke 通过；licenses 全 |
| IPC 拆分/遗留 | 运行时 mock+静态提取均 169 channel 无缺失/改名/重复注册；`ipc.test.ts` 全绿；LegacySurface 仅 LazyLegacy 动态 import、主 contract chunk metafile/Vite manifest 不含 LegacySurface、`contract-surface` 等待**真实 legacy 内容**后全绿并补 ErrorBoundary 失败测试；researchSandbox 生产引用 0（类型/桩同步更新）；旧 key/external-services/update-state/旧合同会话迁移测试全绿 |
| 维护/依赖 | 50k audit archive/compact 失败注入/中断重试/单写者/幂等/并发 append 不丢事件/二次运行不重复聚合全绿，max event-loop lag **<100 ms**；**compact 统一建表（旧库自动建 progress/stage/source/aggregate_ids）、live-coalesced `event_count>1/first_ts` 行与 raw 混合加权后计数/首末时间/payload 总数守恒（primary/fallback/重试/已有聚合混合）、actor UTF-8 BINARY 口径一致、已有聚合+新同组原始行合并计数正确不覆盖、重复事务不重复累加、迁移标记失败重试、Stage A 半崩溃重置、外部 id 冲突不覆盖/备用 id、aggregate_ids 记但主行缺失可重建、`audit_coalesced` 标记优先语义注明**；`findSimilarPairs` **保留 scope+file_ref 分组** + 归一化 gram 集 size 过滤 + 按原索引归并输出顺序等价，反例（空格/大小写/短串）不漏 pair，多组 10k 行 lag <100ms；knowledge scrub 后台/结果/错误/取消全绿；依赖矩阵无未解释删除、重复脱敏实现仅一套；MemoryService truth/privacy journal 回归全绿 |
| 回归 | 全部 e2e/acceptance；启动/15 分钟 benchmark 不低于 P0 门槛；无新增白屏/未处理错误；`scripts/live-verify-*` 适配多段日志后通过 |

---

## 9. 风险登记与回滚（汇总）

| 项 | 风险 | 缓解/回滚 |
|---|---|---|
| P0-7 脱敏核心 + pending/journal | 漏脱敏/迁移失败/journals 复杂性 | golden 夹具逐字对照；失败注入；旧实现对照测试；按文件分提交回滚；任何 fail-closed 断言失败阻断 |
| P0-5 Logger journal/统一段/异步入口 | 多段漏脱敏、session 删除恢复不全、丢日志、导出过大、生产 onSecret 同步长重写、journal 损坏读写矛盾、pending 重试破段上限/新 generation 与段上限矛盾/完成清理误 pendingUnknown | pending 含哈希 sessionIds + sidecar/marker/journal/prev 冗余先写 fail-closed + state 完成证明先写后删（完成残留幂等）；生产 `registerSecretWithJournal` 同步登记/每代首次冻结<100ms+后台回填、pending 幂等不重复冻结/不增计数；统一段模型/正常≤5/pending=5+pendingFreezeCount/每新 generation 与 size 轮转各至多+1/恢复裁剪≤5/old→new 排序；轮转不删 oldest/错误回调；导出 4MB 完整行不挂死；有效副本损坏读 safeSnapshot、全副本损坏非完成残留 pendingUnknown 保守 fail-closed；清理崩溃/QoS 并发/损坏矩阵测试；可回退同步直调保兼容 |
| P0-2 平台幂等/persisted 状态 | 换号/换 key 漏登记、DPAPI 失败不重试、部分 store 失败 | registered/persisted 双状态；owner/key 矩阵；失败重试测试；spy 断言；可回退条件但不牺牲重试 |
| P0-3 启动顺序/动态 shell | 权限误放行/导航/IPC 时机、文档解析并发失败缓存 | `allowShellExecution` 谓词 + live report + 全消费点；单飞 finally 清 rejected；splash 无 API；隔离启动/权限/并发失败测试；可回退阻塞启动 |
| P0-4 更新后台扫描 | 扫描中退出写坏状态/竞态跳过校验 | 无安全缓存、每次完整校验；AbortSignal + shutdown await；whenReady 门控；同大小+mtime 篡改测试；可回退为窗口前 await（慢但正确） |
| P0-6 雷达 | 事务外提误移 DB 决策/事件延迟跨账号/阈值不达标 | 仅纯字段外提；DB 决策事务内；deferEvents 默认关闭、coordinator epoch 检查；100/1000 硬阈值；不达标阻断继续优化；可回退偏移/defer |
| P1-1 打包/chunk/pi-runtime | 误删 native/license/资源（含 modules.json/checksums/README）、chunk 在 asar 解析失败、path-sensitive 路径错位、transport 合并失败 | 白名单+双目录盘点+保留清单+packaged smoke（catalog 可解析）+metafile 否证；pi-runtime smoke 双模式；可回退单 bundle 保裁剪 |
| P1-2 IPC 拆分 | 漏/重复注册、状态多实例、错误码改变 | 运行时 mock+静态快照 169；单例 context；逐域迁移每步测试；可回退单域 |
| P1-3 Legacy 懒加载/research | 旧会话首次 Suspense 体验/测试、导出契约 | 同步包装组件保留 named export；ErrorBoundary；测试等待异步；旧会话夹具；metafile 否证；可回退懒加载保功能 |
| P1-4 归档/维护分片 | 归档重试主键冲突/数据重复、compact 缺表/聚合覆盖计数/live-coalesced 计数丢失/Stage A 半崩溃/并发丢事件、findSimilarPairs 漏 pair | 归档幂等 upsert+全量校验后删+模块级锁；compact 统一 `ensureCoalesceTables`/加权 delta（`SUM(COALESCE(event_count,1))`/`MIN(COALESCE(first_ts,ts))`/`MAX(ts)`/UTF-8 actor max）合并/aggregate_ids/精确 source_id 删除/Stage A reset；分组+gram 过滤+索引归并等价；失败注入/中断/并发/顺序等价测试；先落建表+幂等合并再分片，可回退 |
| P1-5 依赖收敛 | 删仍使用包/解压路径缺失 | 源码+metafile+packaged smoke 三重证据；不明确不改；锁文件整体回退 |

---

## 10. 建议实施提交顺序

1. **P0-A**：①P0-7 redaction-core + pending/journal/完成标记模型 → ②P0-5 Logger 缓存/journal/轮转/迁移/导出 → ③P0-1 启动清理快路径/后台迁移/旧版一次性迁移 → ④P0-2 registered/persisted 分离、store 幂等+重试、runAfterPaint 接入。
2. **P0-B**：⑤P0-3 启动页、工具先复制、runtime 后台化、文档解析单飞/状态、动态 shell 谓词+router+测试更新、诊断缓存 → ⑥P0-4 后台完整扫描、whenReady+IPC 包装、abort/shutdown、同大小+mtime 篡改测试 → ⑦P0-6 首拍偏移、纯字段外提/prepare、deferEvents 队列、isCurrent、硬阈值基准。
3. **P1**：⑧P1-2 拆 ipc + 构建 splitting/metafile/快照 → ⑨P1-1 打包裁剪（含 unpacked）、pi-runtime 单入口、smoke 更新 → ⑩P1-3 Legacy 懒加载/包装/测试、researchSandbox 清理 → ⑪P1-4 归档 upsert/锁/校验、compact 幂等恢复、维护分片、consolidation/scrub 调度 → ⑫P1-5 依赖矩阵/重复代码收敛/lockfile。

**审核接受的 2 个实现取舍（v3 已纳入附加约束，见 §0）**：
1. P0-6 `applyDeltaPageForCoordinator` 新增可选 `deferEvents?: boolean`（默认 false 保留旧同步/返回字段；coordinator 传 true 按批/epoch 派发；`emitPageEvents` await/清理；token 已提交不回滚但丢事件测试）；
2. P1-3 `ContractSurface` 保留同步 named export 包装 + React.lazy/Suspense，测试等待真实 legacy 内容并保留全部断言/ErrorBoundary 测试（或测试前预加载 helper，但不得删除懒加载）。

---

## 11. 非阻塞建议处理清单（来自审核报告 §2）

### 11.1 v2 审核报告 §2 非阻塞建议（v3 落实）

| # | 建议 | v3 处理 |
|---|---|---|
| 1 | P0-3 `HostShellAdapter` 需新增 `canRun` 并更新所有测试桩/Report 字段；getDocumentParse 精确返回与不误报 | **已纳入** P0-3/§6/§8.3：接口扩展+实现/桩（`ipc.test.ts:8912`、`host-shell-*`）、`host-shellReport` live 保留全部字段；不新增 `getDocumentParse` 字段、保留 `ipc.test.ts:5851-5864` 精确返回；未就绪用现有文案/不谎报 |
| 2 | P0-4 abort 区分 `ARTIFACT_INVALID`、无审计/无删除；init 在 loadFile 前、`withUpdateService` 笔误/fake whenReady/getAppVersion/HMAC | **已纳入** P0-4：ABORTED 判别与 fail/delete 短路；快速 init/hasUpdateService 先于 loadFile；修正 `withUpdateService` 伪代码与 `UpdateServiceLike`/fakes/getAppVersion |
| 3 | P0-2/P0-7 pending 后台重试与单飞；onSecret 缺省 ok:true；readStoredKey 语义；四状态清空；mock 更新 | **已纳入** P0-2：即使 registered 匹配也检查 pending 并重试、周期 scheduler 重试、onSecret 缺省 ok:true、readStoredKey 返回语义保留、clear 四字段、测试 mock 更新 |
| 4 | P0-1/P0-5 现有 logger 同步测试/构造器 warning 兼容 | **已纳入** P0-1/P0-5：直调 `redactMemoryPromptLogs/redactSession` 保持同步完整语义；MemoryService 构造器调 `scheduleMemoryPromptLogCleanup` 先做同步可失败校验保留 repair warning；`flushPendingScrub()` 供测试 |
| 5 | P0-5 导出 4MB 按 JSONL/UTF8 边界、含截断记录不超限、outputPreservesSecret；onWriteError 防递归；脚本清单 | **已纳入** P0-5：完整行边界+总字节≤上限+校验；onWriteError 接 stderr/受控错误面避免递归；适配 `live-verify-decision-ia.mjs:30`、`live-verify-detail-fixes.mjs:29` 等 |
| 6 | P0-6 deferEvents 约束（默认不变/浅拷贝/await 清理/token 已提交/测试） | **已纳入** P0-6 与 §0 取舍约束 |
| 7 | P1-1 构建路径/`__dirname`/pi-runtime 单入口/测试路径/external | **已纳入** P1-1：`dist-electron/main/index.js` 不变、splitting ESM only、metafile 清理/路径审计、pi-runtime entry/resolve/`SPARKII_PI_USE_FORK`/smoke/tests；见 V2-B6 |
| 8 | P1-1 打包裁剪同时记录 unpacked 体积、保留 asarUnpack/licenses/字体；Vite manifest 支持 Legacy 断言 | **已纳入** P1-1：双目录盘点+报告 unpacked；afterPack 保留 asarUnpack/标记；Vite `build.manifest`/rollup stats |
| 9 | P1-3 测试等待真实内容、ErrorBoundary、入口静态导入 ContractAgentSurface、LegacyView 包装名、researchSandbox 类型/桩 | **已纳入** P1-3 与 §0 取舍约束 |
| 10 | P1-4 模块级规范路径锁、audit.archived 缺口注明、upsert 全列/19 列补列、compact 表 schema/清理/兼容、findSimilarPairs 属性测试、KnowledgeScrubber/MemoryService | **已纳入** P1-4：模块级归一化路径锁；缺口注明；upsert 全列/ensureAuditV2Columns；progress/stage/source 表 `CREATE TABLE IF NOT EXISTS`/归档库忽略/完成清理；gram 集过滤属性测试；失败/取消安全；MemoryService journal 回归 |

### 11.2 v3 审核报告 §2 非阻塞建议（v4 落实）

| # | 建议 | v4 处理 |
|---|---|---|
| 1 | modules.json 之外打包清单（prune 保留、extraResources 只增、packaged smoke） | **已纳入** V3-B1/P0-3/P1-1（v5 V4-B1 修正 README/licenses 实际复制）：extraResources 仅增 modules.json/README.md/licenses 三项；prune 保留 modules.json/checksums/README.md/licenses；packaged smoke 断言 catalog/list/download/import 及 README/licenses 存在 |
| 2 | compact 细节：统一 progress 表/清理、aggregate 前缀冲突、迁移与 progress 清理顺序、`audit.coalesced` 崩溃语义、T0 fallback 脚本 | **已纳入** P1-4：统一 `ensureCoalesceTables`；`audit_coalesce_aggregate_ids` 跟踪+外部 id 冲突 fail-safe/备用 id；标记→append→清理顺序注明既有语义；T0 单日>100ms fallback 基准脚本 |
| 3 | Logger freeze 段排序/上限、export 包含 freeze、轮转 oldest 检查、journal 损坏 log 不静默丢、schedule 可选调用/mock 兼容、后台 secret 测试 | **已纳入** P0-5/P0-1/V3-B3/B4/V4-B3/B4；**v6 更新（V5-B2）**：统一 seq 段模型/正常≤5/pending=5+pendingFreezeCount（每新 generation 首冻与 size 轮转至多+1，active 始终冻结清洗且 ≤MAX_LOG_BYTES）/恢复裁剪≤5；export 含冻结段且不无限等待 scrub；journal 未清/损坏/lease 暂停删 oldest 但允许冻结/轮转；pending 幂等不重复冻结；有效副本损坏用 safeSnapshot、全副本损坏且非完成残留 pendingUnknown 保守 fail-closed；log 无法构建时 onWriteError+安全占位且 consoleEcho 抑制 raw；`scheduleMemoryPromptLogCleanup?.()` 可选；`registerSecretWithJournal` 测试 |
| 4 | onSecret pending 返回契约细化、不误导 warn、周期重试单飞、readStoredKey 语义 | **已纳入** P0-2：`{ok,pending,failed}` 契约；pending 不算失败不 warn/周期单飞重试；failed 才 warn/不置 registered；readStoredKey 返回语义与四状态清空 |
| 5 | findSimilarPairs 保留 scope+file_ref 分组与顺序等价/10k lag | **已纳入** P1-4 §5：分组+gram 预过滤+原索引 (i,j) 归并输出；分组顺序等价与 10k lag 测试 |
| 6 | path-sensitive 加入 path-bases.ts；meta.json 不打包；entry/chunk 产物 smoke；installer watchdog 旧测试兼容 | **已纳入** P1-1：path-bases 纳入审计；meta 排除；entry/chunk 产物验证；watchdog 函数签名/候选兼容测试 |
| 7 | 文档模块额外资源、未解压不写/不误报、单飞失败清理、getDocumentParse 不变、diagnostics runtime pending | **已纳入** P0-3/V3-B1/V4-B1：modules.json/checksums/README.md/licenses 打包保留（extraResources 三项）；未解压不写/不误报；单飞 finally 清 rejected 保留 optional；getDocumentParse 精确返回不变；diagnostics 未验证返回完整 RuntimeVerification 的 `runtime verify pending`（字段齐全） |
| 8 | P0-4 abort 所有路径先判（四文件/JSON parse）、scan/startupScan 检查、whenReady 必 settle、init 先于 loadFile、fake whenReady/getAppVersion | **已纳入** P0-4：所有 await/catch/fail() 入口先检查 signal；scanPending/startupScan 检查；whenReady init 时创建必 settle；快速 init before loadFile；fakes/getAppVersion |
| 9 | P1-4 归档/维护：upsert 全列/旧 19 列、模块级锁、audit.archived 缺口、archive predicate、before-quit 取消安全 | **已纳入** P1-4：upsert 全列+`ensureAuditV2Columns`；模块级规范路径锁；缺口注明；empty registry/needsPrivacyMigration/journalCorrupt predicate；主库删除短事务不让出、before-quit 取消不中途删主库 |
| 10 | P1-3 测试真实内容/ErrorBoundary/静态入口/Vite manifest 实际配置 | **已纳入** P1-3/P1-1：等待真实内容+全部断言；ErrorBoundary 失败测试；generate-surface-bindings 静态导入；Vite `build.manifest:true` 写入构建脚本 |
| 11 | 其他测试兼容清单（ipc/getDocumentParse/logger 直调/memory-regression mock/audit 既有/update-ipc fake/host-shell/runtime-assemble） | **已纳入** P0-1/2/3/5/P1-1/3：直接同步 API 保留；`scheduleMemoryPromptLogCleanup?.()`；mock logger 兼容；`ipc.test.ts:5851-5864` 精确返回；`UpdateServiceLike` fake；HostShellAdapter canRun 桩；live report 全字段；既有 audit 测试保持 |

### 11.3 v4 审核报告 §2 非阻塞建议（v5 落实）

| # | 建议 | v5 处理 |
|---|---|---|
| 1 | 采纳核对：v3 非阻塞 1–11 基本落实；需修正 README/licenses 真实复制与下列细节 | **已纳入**：V4-B1 补齐 extraResources 三项（modules.json/README.md/licenses）+ prune/packaged 断言同步；其余细节逐项见下表 |
| 2 | pending 重试检测 `hasPendingScrub()`/singleflight、未变化返回 pending 不重复持久化/冻结、onSecret pending 不置 failed、export 有界/失败可见 | **已纳入** P0-5 §2/§4 与 P0-2 §1：幂等检测+每代首次冻结+`hasPendingScrub()` 单飞；`export()` 同步临界区取段列表+liveSnapshot 直接脱敏不无限等待，超时有界可见错误；pending 不 warn/failed |
| 3 | Logger.log 损坏时 consoleEcho 不输出 raw、onWriteError 只记错误类别；ErrorStore.listPage/AuditStore.query 失败行为明确（抛/空不冒充成功） | **已纳入** §3.0/P0-5 §6/I26：consoleEcho 在 redaction 前捕获并抑制 raw msg/ctx；onWriteError 仅传类别/错误不传正文；安全占位保持 schema/error 级别可见；`pendingUnknown` 时 ErrorStore.list*/AuditStore.query **抛/返回结构化 `PRIVACY_PENDING_UNKNOWN`**（明确失败，不返回明文/空结果冒充成功） |
| 4 | compact 细节：aggregate_ids 记但主行缺失不报错；actor 与 SQLite BINARY/UTF-8 一致；stage 表用途确认；失败注入覆盖 live-coalesced+新 raw 与标记后清理前崩溃 | **已纳入** P1-4 §3：id 缺失分支重建插入+insert or ignore marker（不报主键冲突）；`compareUtf8` helper 与 SQLite `MAX(actor)` BINARY 一致；`audit_coalesce_stage` 明确只作加权摘要/进度校验，Stage B 按 JOIN source 重算 delta；测试覆盖 live-coalesced+新 raw 混合加权与标记后清理前崩溃 |
| 5 | packaging 同步 prune/packaged smoke；meta.json 排除；catalog 可解析；报告 asar/unpacked | **已纳入** V4-B1/P0-3/P1-1：extraResources 三项、prune 不按通配误删、packaged smoke 校验 catalog+README/licenses、meta 排除、asar/unpacked 双报告 |
| 6 | diagnostics `runtime verify pending` 时 RuntimeVerification 其余字段齐全，缓存只在真实 verify 后更新 | **已纳入** P0-3/I20：pending 返回完整 `{ready:false, root, bashPath, fdReady, rgReady, versions, error:'runtime verify pending'}`（不 spawn，字段齐全），仅真实 `verifyRuntime` 成功后更新 ready/versions |
| 7 | onSecret pending/failed 细节、`anyStoreHasPendingPrivacyWork` 包括 logger/audit/error journal 与 journalCorrupt、四状态清空、readStoredKey mock 更新 | **已纳入** P0-2 §1/§2/否定式断言：`anyStoreHasPendingPrivacyWork` 含 `Logger.hasPendingScrub()`/pending 副本/journalCorrupt/pendingUnknown；pending 不 warn/failed；换号/登出清四状态；readStoredKey 语义保持与测试 mock 更新 |
| 8 | P0-4 abort 全路径（四文件 `Promise.all` 读后检查、不调 fail）、whenReady 必 settle、setupUpdateService 快速 init before loadFile、fake whenReady/getAppVersion | **已纳入** P0-4（v4 已有）并在 I8/§8.3 验收：所有 await/catch/fail 前判 abort 返回 ABORTED、不写审计/不删/不改状态；whenReady init 即建必 settle；fake 更新；getAppVersion 统一包装 |
| 9 | P0-3 单飞 finally 清 rejected、getDocumentParse 精确返回、未解压不写 models/不误报、import/download ensure、modules.json 复制后 packaged smoke | **已纳入** P0-3/I20/§8.3：单飞失败 finally 清 rejected；getDocumentParse 精确返回；未解压只列不写/不误报；import/download 先 ensure；packaged smoke 校验 README/licenses/catalog |
| 10 | P1-1 path-sensitive 含 path-bases、entry/chunks 产物验证、preload CJS、watchdog 旧签名兼容、pi-runtime 两 transport/SPIKE/smoke | **已纳入** P1-1（v4 已有）及 I22/§8.4：path-bases 若含 import.meta.url 不得 chunk；build-main 实际产物验证；watchdog 兼容；pi-runtime smoke 覆盖两 transport |
| 11 | P1-2/P1-3/P1-4 回归：169 channel 运行时 mock+静态提取、context 单例、Legacy 真实内容/ErrorBoundary/Vite manifest、findSimilarPairs 顺序/10k lag、KnowledgeScrubber 失败/取消、MemoryService journal、归档模块级锁/audit.archived 缺口注明 | **已纳入** P1-2/P1-3/P1-4/I9/I13/I21/I23：均保持 v4 设计并列入 §8.4 验收；findSimilarPairs 分组+按原索引归并；compact 加权 delta 不改变顺序/语义 |
| 12 | 测试门槛：§8.4 段数断言按 V4-B3 修正为正常≤5/异常可观测软上限/恢复后≤5；README/licenses 与 extraResources 同步 | **已纳入** §8.2/§8.4/I18/I25；**v6 更新（V5-B2）**：正常硬上限 ≤5、pending 软上限精确 `5+pendingFreezeCount`（每新 generation 首冻/每次 size 轮转至多+1，不再固定 ≤6）、恢复 `pruneToCap()` 自动 ≤5 并重置计数；README/licenses 断言与 extraResources 三项一致 |

### 11.4 v5 审核报告 §2 非阻塞建议（仅落实与 V5-B1/B2 直接相关项）

> 注：审核报告 §2 建议 1（export 与后台 rename/prune 的读租约）属于独立增强、与两条 BLOCK 无直接因果关系，按“只修订 2 条 BLOCK、不改 v5 主方案”约束留待后续迭代，不在 v6 改动。

| # | 建议 | v6 处理 |
|---|---|---|
| 2 | `pendingUnknown` 写路径语义（ErrorStore.upsert/recordError/AuditStore.append 拒绝或安全占位，不得落原始明文） | **已纳入** §3.0 情形 C/表/ I26/§8.2：pendingUnknown 下 `ErrorStore.list*/listPage/listReadOnly/upsert/recordError` 与 `AuditStore.query/mapRow/append` 抛/返回结构化 `PRIVACY_PENDING_UNKNOWN`（明确拒绝/失败，不写原始 message/payload、不返回空结果冒充成功）；Logger.log 仅写无敏感 ctx 安全占位；补 ingest 不落明文测试 |
| 3 | `confirmCorrupt` 隔离措辞：rename/move 原 pending/marker 到 `.corrupt-<ts>` 并从有效命名消失，避免重启再 pendingUnknown | **已纳入** §3.0 显式恢复/P0-5/P0-7/I19/I26：先清洗+写 `corruptRecovery:true` 完成 state（含 completedGeneration/fingerprint）→ 将原副本+marker rename/move 到 `.corrupt-<ts>/`（跨设备 copy+fsync+unlink）→ 写 `recovery.json`；有效命名全部不存在；state 后崩溃由完成残留继续 quarantine；补 quarantine 中途重启测试 |
| 4 | 去重 P0-5 §3 重复行；补充 `pendingUnknown` 恢复入口/引导说明；state 新增字段写入 I10/旧格式兼容 | **已纳入** P0-5 §3 删除重复“所有隐私操作遍历全部保留段”行；**恢复入口**：不新增/不改 IPC 169 channel 契约（I9），由现有错误/诊断文案给出可执行恢复指引（确认风险后调用受控 `recoverPendingScrub({confirmCorrupt:true})`；设置页可后续通过既有受控通道接入单次确认入口，不改 channel 集合）；state v2 字段/旧 v1 默认值写入 §3.0/I10/P0-5 |
| 5 | 测试/验收补清理中途崩溃点、pending 新 generation+已有 5/6 段上界/清洗/active 有界、export 并发 scrub/prune | **已纳入** P0-5 断言 4/7/9/10/11、测试计划、§8.2 验收：新增清理崩溃矩阵（state 前/后、删副本 1/2/3、删 marker、quarantine 各步）+清理中途并发新 generation 注册测试、初始 5/6 段+新 generation 断言段数=5+pendingFreezeCount 且旧 active 被清洗/active 阈内、`PRIVACY_PENDING_UNKNOWN` ingest 不落明文测试（§2 建议 1 的 export 租约留待后续） |
| 6 | 新增四份 pending 文件后既有目录/文件断言兼容；读路径 pending 文件检查缓存/批量 O(1) 保持性能 | **已纳入** P0-5 断言 12/测试计划/§8.2：`privacy-redactions.test.ts`/`logger.test.ts`/`error-store.test.ts`/`audit.test.ts` 目录断言按白名单隐藏/更新预期保持绿；pending 文件存在性检查按 refresh 批量 snapshot 缓存（O(1) 每批/每行不重复 stat），单次兼容 API 仍 fail-closed refresh |

### 11.5 v1 审核报告 §2 非阻塞建议（保留）

| # | 建议 | v2/v3 处理 |
|---|---|---|
| 1 | P0-3 `ensureSearchTools` 先复制、未就绪提示、document parse 状态/写入保护、单飞 rejected 清理、checksum lag、dev splash/quit 清理 | **全部纳入** P0-3 改动点/否定式断言/测试（fd/rg 先复制；preparing/未就绪状态；下载前 ensure；单飞 finally 清；checksum lag<50ms 实测/分块；dev 内联页；abort 子进程） |
| 2 | P0-5 轮转失败可见、导出 80MB IPC 风险、live-verify 脚本漏段 | **纳入** P0-5：`onWriteError`+回退写当前段；`MAX_EXPORT_BYTES=4MB`+合法 JSONL 截断行；更新 `scripts/live-verify-decision-ia.mjs:30` 等读取多段 |
| 3 | P0-7 API 刷新边界、symlink 测试、Audit registry 缺 physicalNewline | **纳入** P0-7：明确单次/批量刷新边界；保留 symlink/删除测试；旧 registry 缺省 physicalNewline=false + variant 规则兼容；golden 夹具全集 |
| 4 | P0-2/P0-4 `withUpdateService` whenReady/getAppVersion、shutdown 竞态、sidecar 检查 | **纳入** P0-4/P1-2：withUpdateService+getAppVersion ready；shutdown abort+await settle；因 B5 移除安全 sidecar，原 sidecar 字段/HMAC/打包备份建议不再适用（不保留诊断缓存；若未来仅诊断缓存需按审核要求 lstat/普通单链接/symlink 禁止 + releaseSigHash 含 channel.sig） |
| 5 | P0-6 tombstone/revision 事务内、await 后 isCurrent、默认 timer 保持、偏移稳定 | **全部纳入** P0-6 改动点/否定式断言 |
| 6 | P1-1 同时清理 asar.unpacked、native 加载验证、licenses/资源保留、asarUnpack/ESM external、pi-runtime transport 差异/smoke | **全部纳入** P1-1 |
| 7 | P1-2 handler 168 单行+1 多行（6020）快照、最外层包装、context 单例、loading 失败原错误 | **纳入** P1-2（运行时 mock + 覆盖多行的正则；context 单例；错误结构保持） |
| 8 | P1-3 researchSandbox 类型/测试保留 windows-sandbox；P1-4 compact 具体恢复、ErrorStore 同步/冲突/secure_delete、ChatStore 沿用 Memory journal、findSimilarPairs 必要条件、KnowledgeScrubber 失败/安全 | **纳入** P1-3/P1-4：researchSandbox 类型/装配移除；compact 按日 stage/progress 幂等恢复；ErrorStore 保持同步+读实时脱敏；ChatStore 不另造 journal；findSimilarPairs 必要条件+等价测试；KnowledgeScrubber 失败记录/空闲调度 |
| 9 | 不变量补充 5 项 | **纳入** I19（脱敏 pending/迁移）、I20（provisioning）、I21（归档/维护重试幂等/单写者）、I22（主进程 chunk/external、Legacy 兼容）、I23（MemoryService truth/privacy journal） |
| 10 | file:line 误差 | **已修正**：`hostShellReport` `runtime.ts:652,675`、`platformReadyFor` `684-693`、`researchSandbox` `172,680-683`；`audit.ts` variants/matches `192-216`；`ipc.ts` 动态消费 `905,969,1082`、多行 handler `6020-6024`；`local-artifacts` `126,148`；`error-store` `106-125,302-365`；`live-verify` `:30`；`legacy-shell-retirement` `:68` 等均以实际核对行号为准 |
