# 0.2.6 实施设计/计划 v2：item 380 + item 372（按 v1 BLOCK(9) 最小修订）

- 日期：2026-12-31
- 分支/基线：`YueDJ/release-0-2-6`，`origin/main = 9e3f2145`（0.2.5 + PR #253 perf P0/P1 + PR #247 item 371 + R1 更新鉴权源）
- 设计依据（已原样在本目录）：
  - `docs/design/diagnostics/design-diagnostics-bundle-v2.4.md`（v2.4，BLOCK=0）
  - `docs/design/diagnostics/final-review-design-diagnostics-v2.4.md`（v2.4 最终复核）
- 修订依据：`docs/design/diagnostics/2026-12-31-0-2-6-plan-review-v1.md`（BLOCK(9) + 13 待拍板点结论 + 非阻塞建议）
- 版本关系：本文件为 v2；**保留 v1 原文** `docs/design/diagnostics/2026-12-31-0-2-6-implementation-plan.md` 不改。
- **Owner 已授权/已拍板口径**：
  1. item 380 + 372 诊断信息纳入 0.2.6 并开始实施；
  2. 诊断包只做本地导出（不上传）；
  3. 会话正文与文件名默认不包含，需要时手动勾选才带；
  4. 「关于账号」里放更显眼的「反馈问题」入口，问题编号显示给用户；
  5. 实施前确保不影响其他稳定性与功能；测试通过后打包 0.2.6 发测试机+生产。
- **范围裁定（按「0.2.6 最小安全范围」原则采纳审核建议）**：
  - 0.2.6 = item 380 + 372 P0a（最小安全版）；P0b 与其余后续产品项 **0.2.6 不做，登记后续**，不阻塞实施。
  - **共享存储写路径改造（C-10 ChatSession / C-17 Memory truth / provider/RAG 启动登记与 coordinator journal）经核对不是诊断包正确性的必要条件**：0.2.6 选择**非侵入方案**，不修改 `chat-session-store.ts`、`memory/store.ts`、`memory/service.ts`、`packages/approval/src/audit.ts`；保留现有隐私删除/登记/恢复语义，仅以只读方式检查现有 memory 隐私失败状态作为导出健康门；若后续要补齐 C-10/C-17 或 provider/RAG 秘密登记，按 §5.11 附录的真实路径/列清单/授权顺序与 coordinator 必需规则执行（需 owner 另行批准）。
- 状态：**仍只写计划文档、不改产品代码、不实施；本地 commit，不 push/PR。**

---

## 0. v1 审核闭合表（B1..B9 逐条对应）

| 审核项 | v1 问题摘要 | v2 修订（对应章节） | 闭合结论 |
|---|---|---|---|
| **B1** | 只读 registry loader 在 registry 缺失但 `.initialized` 仍在时 fail-open（v1 §5.1 `readPrivacyV1Registry` 写“缺失→空集”） | §5.1 重写 `readPrivacyV1Registry` 五分支：①registry 缺失 + `.initialized` 存在 → failClosed `DIAG_PRIVACY_VERIFY_FAILED`；②registry 存在 + patterns>0 + `.initialized` 缺失 → failClosed；③registry 缺失 + 无 `.initialized` → 空集；④registry 存在 + patterns 为空 + 无 marker → 空集；⑤损坏/非法/symlink/多链接 → failClosed；只读不写 tombstone；补 4 分支单测与源文件字节/mtime 不变断言（§8 #12、§9.1） | 闭合 |
| **B2** | Logger 新 typed 行顶层 `sessionId` 不会被 `redactSession`/后台 scrub 删除；`event()` 未定义 pending 拦截 | §5.2 抽出统一 `sessionMatches(parsed, hashes, snapshot)` 同时检查 `ctx.sessionId` 与顶层 `sessionId`，用于 `transformLines`/`scrubSegmentAsync`/恢复/`applyBackfillSync`；`event()` 写前执行同 `log()` 的 pendingUnknown/pendingHashes 检查（用 `fields.sessionId` 顶层匹配；命中丢弃或写安全占位）；补旧 log + typed `error.recorded` 同步/重启/后台 scrub/恢复全路径删除与 pending 不落盘测试（§8 #20） | 闭合 |
| **B3** | C-17 列/路径/授权与代码不符（`projects/*.json` 假路径；`allScopeFiles` 不含 episodes/extraction-state；未保留 `MemoryService` 先 `recoverTruthBatch(projectFiles)` 顺序） | **0.2.6 不做 C-17（非诊断包正确性必需，选非侵入）**；§5.3 明确不改 `memory/store.ts`/`service.ts`，现有隐私删除/truth-batch 语义不动；§5.11 附录保留未来实现必须遵循的真实文件清单与授权顺序：`user.json`、`agents/*.json`、`<workspace>/.sparkii/memory.json`（`allScopeFiles({workspacePaths:[...workspacePaths,...recoverableProjectWorkspaces()]})`+`trustedProjectRefs`）、`memory/projects.json`（边界说明）、`episodes.jsonl`、`extraction-state.json`、`episode-proposals/*.json`；显式 `episodesFile`/`extractionStateFile` 与 `commitTruthBatch(projectFiles)`；保留 `MemoryService` 构造顺序；未来测试按真实路径（§5.11） | 闭合（移出 0.2.6，登记后续） |
| **B4** | C-17/健康门未覆盖 truth-batch/write-block 与 MemoryStore pending/failClosed；scrubBase 路径未冻结 | §5.3/§5.4 明确：**不新增 MemoryStore scrubBase/scrub-state**（避免未冻结路径）；健康门只读检查**既有** memory 失败状态：`memory/privacy-pending/`、`.privacy-write-block.json`、`privacyJournalFailure`（`memory/service.ts:157-162,951-983,1137-1268`）、`memory/.truth-batch-journal.json`、`memory/.truth-write-block.json`（`truth-batch.ts:56-64`）；任一存在/未恢复 → 同进程 `MemoryService.privacyUnavailableWarnings` 已有读取阻断保持，且诊断 preview/export/`recentLogs` 直接拒绝（§5.4、§5.10、§8 #12-13）；不修改 MemoryStore assertAvailable。未来若做 C-17，附录要求冻结 scrubBase 路径并暴露 health/阻断（§5.11） | 闭合（非侵入健康门） |
| **B5** | item 380「保留旧包」与真实 startup 顺序矛盾（`startupScan` 先 scan 后 `verifyStartupWith`→`pruneRetainedDetailed` 会静默删旧包）；旧测试 fixture 目录名/release 版本不一致，错误因 `POINTER_INVALID` 而绿 | §4 重写：0.2.6 只修 `scanPending` 误告警/误删；**不改 `pruneRetainedDetailed` 保留策略**，文档明确正常安装成功后旧包仍可能被既有保留策略清理；修正既有测试 fixture 为 `pendingVersionDir(dir,'0.0.5')`（目录名=版本）；新增完整 `startupScan` 集成测试（带 completed sentinel/install-result）断言无 `UPDATE_VERIFY_FAILED` 误告警/镜像，并分别断言「无 completed 时旧包保留」与「completed 正常 prune 后旧包由既有 prune 清理（非 scan 误删）」；长期保留/过期策略列为后续 owner 决策（§11）；旧包完整 SHA-512 时延记录为性能基线（§9.3） | 闭合 |
| **B6** | C-10 ChatSession 列清单含不存在的 `title`；未更新全部 `registerChatSessionRedactions`/onSecret/隐私删除 call site；未定义主键/raw 列保持 | **0.2.6 不做 C-10（非诊断包正确性必需，选非侵入）**；§5.3 明确不改 `chat-session-store.ts`，保留现有 `registerRedactions`/`privacyDelete`/`pi_session_file_raw` 语义；§5.11 附录冻结未来实现清单：真实 schema 列（`id,profile_id,kind,current_step,workspace_kind,workspace_path,model,thinking_level,pi_session_file,pi_session_file_raw,inputs,pinned,archived,sort_order,title_locked_by_user,permission_mode,knowledge_selection,created_at,updated_at`，**无 `title` 列**，`:79-85` 已 drop）、需脱敏自由文本列、`pi_session_file_raw` 原样保留+主键碰撞检查、所有 call site（`runtime.ts:323,507-555`、`memory/service.ts:164-171,1271-1278`）统一走新 pending/回填包装；未来测试含全列与 raw 保持 | 闭合（移出 0.2.6，登记后续） |
| **B7** | `recentLogs` 返回契约未定义；SettingsView 旧解析需要 `msg` 会空白/回归；测试 mock 改写范围遗漏 | §5.2/§5.7 冻结 `RecentLogRow` DTO 与 `recentLogs` 返回：`{ok:true,rows:RecentLogRow[]} \| {ok:false,code,message}`；`RecentLogRow={ts,level,kind:'diag'\|'log',event,component,summary,errorCode?,problemCode?,sessionId?,durationMs?,count?,attrs?}`；legacy 行仅固定 `event:'legacy.unclassified'`/`summary`，**无 `msg/ctx`**；typed 行渲染 `event`；blocking/pending 返回结构化 `DIAG_PRIVACY_VERIFY_FAILED`/`DIAG_ERROR_STORE_UNAVAILABLE`，SettingsView 展示错误/空态；明确更新 `preload-api.test.ts:16-38`、`settings-redesign.test.tsx:33`、`settings.test.tsx:17`、`settings-view.test.tsx`/新增 typed+blocking 用例（§5.9、§8 #22、§9.1） | 闭合 |
| **B8** | 非记忆秘密协调器为可选项，允许“跨 store 崩溃未登记” fail-open 进入 0.2.6 | **0.2.6 不引入 provider/RAG 启动枚举、coordinator journal、hash-only cross-store apply**（非 owner 四条口径必需；保留现有 `PlatformLlm onSecret` 与 `setKey`/`setKnowledgeToken` 行为）；§3.4/§5.11 明确将该能力移出 0.2.6 并登记后续，文档/验收费记录「升级前旧 provider/RAG key 可能留在本地旧日志/错误，导出投影会做凭据形状 scrub；0.2.6 不声称跨 store coordinator fail-closed」；未来若纳入，附录要求 coordinator journal 必须为必需项（hash-only expected patterns → journal → 各 store merge/apply → done → 删 journal；启动先 store 自恢复再 coordinator；失败保留双 journal+health gate；Logger hash-only apply 仅后台/协作重写）。0.2.6 不再暴露“可选 coordinator”口径 | 闭合（移出 0.2.6，登记后续） |
| **B9** | 16MiB×5 与 hash-only apply/启动全量登记同步重写预算未闭合，可能阻塞首屏 | §5.2/§9.3 冻结：**保留 16MiB×5**（`logger.ts:87-89`）；0.2.6 不新增启动同步全段重写/不新增 `registerExistingKnownKeys` 同步登记；现有 `onSecret` 继续用 `registerSecretWithJournal`（冻结 active + 后台 scrub）；`event()` O(1) append 不触发全段重写；`recentLogs` 只读末段 ≤1MiB/≤200 行；给出 5×16MiB 夹具可证伪预算：首屏前 0 次历史段全量 rewrite/read、`Logger` 构造+首写 ≤50ms、`recentLogs(100)` ≤100ms、后台 scrub 单次同步片 ≤100ms 且 yield>0、event-loop max lag ≤100ms；新增 `logger-budget-16m.test.ts`（§9.3） | 闭合 |

**非阻塞建议吸收（审核 §3）**
- 批次编号统一为 W0..W7（§3.3/§10），并按所有权拆分：W1 372 共享纯模块（先合）→ W2 371 C-11 `problem-identity.ts` → W3 372 Logger/5 形状/`error.recorded`（同 W1 可编译顺序明确）。
- 证据行号/配置校正：`extraResources` 实际 `electron-builder.config.mjs:41-62` 共 12 项（windows-sandbox、agents、portable-git、document-parse 四项、tools 三项、watchdog）；`error-store.ts` 构造器 `:174-199`；`update-bootstrap.ts` 镜像 `:81-124`；`memory/store.ts:redactTexts` `:1524-1550`；`logger.ts:SCHEMA_KEYS` 当前 10 键（`:40-44`）；快照取 update 状态用 `hasUpdateService()/getUpdateService().getState()`（无独立 `getUpdateState` 导出）。
- 测试清单补 `apps/desktop/test/preload-api.test.ts:16-38`（方法名数组）、`settings-redesign.test.tsx:33`、`settings.test.tsx:17`（`diagnostics` mock → `recentLogs`/新接口）、`settings-view.test.tsx`。
- `onErrorRecorded` sink：`void logger.event(...).catch(() => undefined)`，并保证 `Logger.event` 内部永不 reject；补 sink/handler 异常不影响 `recordError` 测试。
- item 380 性能：旧包仍做完整 SHA-512；在 §9.3 记录旧包存在时 `checkForUpdate`/`startupScan` 基线时延；缓存/增量优化列为后续非阻塞项。
- `applyRedactionPatterns` 顺序：0.2.6 不实现该 API；附录明确未来若实现必须「先 pending/journal（含期望 hash）→ 再 registry → 再重写/验证」，与现有 `buildPending` 顺序一致。
- 健康门补齐 `AuditStore`/`Logger`/`ErrorStore` 精确 pending/getter 清单（§5.4）与 `AuditStore` 当前 legacy registry/回填行号。
- worker gate 六步与真实 `pnpm dist`/packaged smoke 必须真实执行留证，不以本机缺二进制替代。

---

## 1. 结论摘要

1. **item 380 独立先修**：`scanPending` 内部对已通过指针/双签/manifest/目录名/包体完整性校验的 `version <= currentVersion` 本地 pending 包返回 `RETAINED_OLD`，不删包、不写 `update.verify-failed`、不进入可安装列表；`installUpdate` 与远端 `verifier.ts:369-382` 保持严格。正常安装成功后的 `pruneRetainedDetailed` 既有清理策略不改并文档化；新增真实 `startupScan` 集成测试 + 修正旧 fixture。
2. **372 在 0.2.6 交付 P0a（最小安全版）**：问题编号复用 371；本地诊断包默认 24h、默认不含会话正文/文件名、手动勾选会话正文（1–5 个）、`keepFileNames` 仅作用会话正文；账号抽屉/关于/账号与平台入口与反馈问题；问题编号显示；错误中心/常驻错误区；只读 errors/audit + worker + `verify-bundle.mjs` + 隔离 E2E。
3. **0.2.6 明确不做（登记后续，不阻塞实施）**：P0b 全链路 typed 事件/平台/更新/审批/知识清扫/渲染层 error-boundary/独立查看器；C-10 ChatSession 回填；C-17 Memory truth 重写；provider/RAG 启动枚举与 coordinator journal/hash-only cross-store apply；长期旧包保留/过期策略；audit 快照策略 B（仅在 gate A 失败时作为需批准 contingency）。详见 §11。
4. **复用现有 main 架构**：`RedactionSnapshot`/`scrub-state`（`packages/approval/src/{redaction-core,scrub-state}.ts`）；只读 loader 按 B1 的缺失+`.initialized` failClosed 规则；Logger 保留 16MiB×5 与后台冻结段 scrub，仅增量加 `event()` typed raw、统一 session selector、健康查询、`RecentLogRow` DTO 的 `recentLogs`；不新增第二套 PatternSet/pending/指纹/迁移。
5. **IPC 拆分融合**：删 `sparkii:diagnostics`，新增 6 个诊断 channel 进 `ipc/diagnostics.ts` + `IPC_CHANNEL_ORDER`，169→174 快照，preload/`preload-api.test.ts`/SettingsView/audit-export/runtime-provision 同步迁移。

---

## 2. 当前 main（9e3f2145）结构差异（校正版）

| 领域 | v2.4 假设 | 当前 main 事实 | v2 对齐 |
|---|---|---|---|
| 隐私核心 | `privacy-redactions.ts` 自带 PatternSet/variants | 核心在 `packages/approval/src/redaction-core.ts`（`RedactionSnapshot`/`registerTexts`/`redactWithSnapshot`/`findMatches`/`solveMarker`/`snapshotFromParts`）+ `scrub-state.ts`（`PendingData`/`ScrubPaths`/`inspectScrub`/`finalizeScrubGeneration`） | 诊断共享纯模块只做凭据形状/路径折叠/事件 schema/token 常量；脱敏/变体复用 `redaction-core`；不新增 PatternSet |
| 每 store pending | v2.4 文件名 `.redaction-pending.json`/`.rewrite-journal.json` v3 | 统一 `scrubPaths(base)`：`<base>-pending.json`/`-journal.json`/`-pending.prev.json`/`-pending.marker`/`-state.json`；Logger `base=logs/.scrub`（`logger.ts:144-145`），ErrorStore `base=<db>.scrub`（`error-store.ts:177-178`），Audit `base=<audit.db>.scrub`（`audit.ts:310`）；ChatSession `scrubBase:null`（`chat-session-store.ts:54`）；MemoryStore 未传 scrubBase（`memory/store.ts:295`） | 健康门检查真实 scrub-state 路径与既有 getter；0.2.6 不为 ChatSession/MemoryStore 新增 scrubBase |
| Logger | 无 event/typed/轮转（设计全新增 2MiB×5/journal v3/applyRedactionPatterns） | 已有 16MiB×5（`logger.ts:87-89`）、段轮转/迁移 `:154-262`、`SCHEMA_KEYS` 10 键 `:40-44`、`log()` `:819-884`、`registerSecret`/`registerSecretWithJournal` `:886-993`、`redactSession` `:995-1020`、`redactMemoryPromptLogs` `:1022-1100`、冻结段后台 scrub `:1131-1388`、`flushPendingScrub` `:1389`、健康 `:1408-1425`、`export()` `:1465-1524`；`scrubCredentials` 3 形状 `:314-320`；**无** `event()`/typed 行/`applyRedactionPatterns` | 保留 16MiB×5 与既有后台 scrub；增量加 `event()`/typed 行/`SCHEMA_KEYS`/统一 session selector/5 形状/健康/`recentLogs` DTO；不实现 hash-only apply（后续附录） |
| 共享存储 | C-09..C-17 分 371/372 | ErrorStore/AuditStore scrub 回填已落地；ChatSession 仅 `registerRedactions`（`chat-session-store.ts:328`）；MemoryStore `redactTexts` 仅 SQLite（`memory/store.ts:1524-1550`）；MemoryService 明文 `privacy-pending` 与 truth-batch/write-block 已存在（`memory/service.ts:117-150,157-162,951-983,1137-1268`；`truth-batch.ts:56-64`） | 0.2.6 不改这些写路径；健康门只读检查既有失败状态 |
| 审计维护 | 普通 DB 读取 | 协作分片 `archive`（`audit.ts:1313-1512`）、`compactReadHistory`（`:1778+`）、`MaintenanceScheduler`；WAL（`audit.ts:315`）；registry legacy `{patterns,characters}`（`loadRegistry:379-406`、`persistRegistry:408-435`）+ `audit_redactions`/`audit_redaction_characters` 表 | 只读 SELECT/策略 A；不调用 archive/compact/exportJsonl/不写 PRAGMA；B 快照仅 contingency |
| 更新 | 旧 update 服务 | fast-init/后台 `startupScan`、`sessionGeneration`/ABORTED/`scanAbort`（`service.ts:1494-1627`）、R1 鉴权源（`update/auth.ts`）、`update-bootstrap.ts:81-124` 镜像（`component:'update', errorCode:'UPDATE_VERIFY_FAILED'`）、`update-failure.ts` 文案、`SettingsUpdatePane.tsx` 常驻告警；`pruneRetainedDetailed` 保留当前版本、清理 `compareVersions !== 0` 旧包（`installer.ts:1348-1424`） | item 380 只改 `local-artifacts.ts` + 测试；不动 `verifier.ts`/auth/ABORTED/prune 策略/镜像限流 |
| IPC | 单一 `ipc.ts` | `ipc.ts` 2 行 re-export；`ipc/{index,context,app,chat,workspace,radar,contract,platform,document}.ts`；`IPC_CHANNEL_ORDER` 169 项（`ipc/index.ts:13-182`）；`ipc-channel-snapshot.json` count=169；`sparkii:diagnostics` 在 `ipc/app.ts:1002-1010` | 新增 `ipc/diagnostics.ts` 并登记顺序，更新 174 快照；删除旧通道与 preload/SettingsView/测试迁移 |
| 371 核心 | 设计 C-12 由 371 补 | `problem-identity.ts`、`error-store-migrations.ts`、`error-store.ts`（`listPage` 含 `nextOffset` `:411-428`、`listReadOnly` `:431-449`、`listFingerprintsReadOnly` `:450-455`、`recordError/recordErrorSafe/onErrorRecorded` `:155,728-850`）已落地；`ErrorStore` 构造器 `:174-199` 会迁移/恢复 | 372 只消费；只补 C-11；只读模块不构造 ErrorStore |
| Memory 真实路径（附录/健康门依据） | v2.4 写 `projects/*.json` | 真实：`memory/user.json`、`memory/agents/*.json`、`memory/projects.json`（注册表）、`<workspace>/.sparkii/memory.json`（`projectMemoryFile`）、`memory/episodes.jsonl`、`memory/extraction-state.json`、`memory/episode-proposals/*.json`；`allScopeFiles` 只含 user/agents/注册及传入 workspace 的项目文件/proposals（`memory/store.ts:650-705`），不含 episodes/extraction-state（删除路径显式读取 `:1689-1714,1768-1799`） | 0.2.6 不写 truth；健康门只检查既有 memory journal/block 文件；附录冻结真实路径与 `recoverTruthBatch(projectFiles)` 顺序 |

---

## 3. 范围与分期

### 3.1 0.2.6 纳入范围

**A. item 380（W0，独立）**
- `scanPending` 对 `version <= currentVersion` 的已验签+包体完整性通过的本地保留包返回 `RETAINED_OLD`：不删包、不写 `update.verify-failed`、不进入可安装列表；install 路径与远端 verifier 不放松；修正 fixture + 完整 `startupScan` 集成测试；既有 post-install prune 清理策略不改并文档化。

**B. item 372 P0a 最小安全版（W1–W6）**
1. W1：`apps/desktop/shared/diagnostics/{schema,privacy-rules,path-fold}.mjs(+d.mts)`、`types.ts`；`electron/main/diagnostics/registry-readonly.ts`（B1 五分支只读 loader，不写盘）。
2. W2：C-11 `problem-identity.ts:190-195` 裸 `sk-` 对齐共享规则（仅 import W1 常量）+ golden；`error-store-migrations.ts` 若自有 token 常量同步；W1 先合/同 commit 先提交可编译。
3. W3：Logger 增量（5 形状 `scrubCredentials`、`event()` typed raw、`SCHEMA_KEYS` 扩展、统一 `sessionMatches` 选择器与 pending 拦截、`privacyHealth`、`recentLogs()` 返回 `RecentLogRow` DTO、有界 `exportRange`）；`onErrorRecorded` sink 注册写 `error.recorded`（无 message，异常不影响 `recordError`）；不实现 `applyRedactionPatterns`/coordinator/启动 key 枚举。
4. W4：`diagnostics/error-store-readonly.ts`（不 import/构造 ErrorStore）、`diagnostics/audit-readonly.ts`（策略 A，只读 SELECT 白名单列）、`diagnostics/diagnostics-snapshot.ts`（当前真实来源 + 现有隐私失败状态健康门）；worker gate spike（六步，先记录 A/B/C 决策）。
5. W5：worker/`diagnostics-worker-client.ts`、`bundle-builder.ts`、`bundle-writer.ts`、`diagnostics-export-service.ts`、`export-history.ts`、`trace-context.ts`、`scripts/diagnostics/{verify-bundle,bundle-reader}.mjs`、根 `yauzl@3.2.0`、`build-main.mjs` worker entry；schema/裁剪/隐私/原子落盘/verify 全量测试。
6. W6：IPC 拆分融合（删旧 `sparkii:diagnostics`、新增 6 通道、169→174 快照）、preload/types、UI 入口（账号抽屉/设置→关于/设置→账号与平台「反馈问题」「导出诊断包」；账号抽屉显眼主入口）、导出对话框三态、ErrorCenter 编号/复制/导出、`ErrorNotice` 常驻可关闭错误区、SettingsView `recentLogs` 新 DTO 渲染、E2E 隔离。

### 3.2 0.2.6 不做（登记后续；详见 §11）

- P0b（平台/更新/审批/知识清扫完整 typed 事件生命周期、后台 operation trace 全量、renderer error-boundary、导出历史增强、独立查看器/命令面板）。
- C-10 ChatSession 回填/恢复（共享存储）；C-17 Memory truth 重写（共享存储）；provider/RAG 启动枚举 + `privacy-coordinator` journal + Logger hash-only `applyRedactionPatterns` 跨 store 恢复；长期旧包保留/过期策略；audit 策略 B `createReadOnlySnapshot`（仅 gate A 失败时的需批准 contingency）。

### 3.3 0.2.6 批次编号（统一）

| 批次 | 内容 | 所有权/合入边界 |
|---|---|---|
| W0 | item 380 修复 + fixture 修正 + startup 集成测试 | 独立，建议最先合；只影响 update 本地扫描 |
| W1 | 372 共享纯模块（schema/privacy-rules/path-fold/types）+ `registry-readonly.ts`（B1） | 372；无行为变更/不改旧 store，先合 |
| W2 | 371 C-11 `problem-identity.ts` 裸 `sk-` + golden（import W1） | 371 owner；仅 import W1，不改 W1；验收在 W1 合入后 |
| W3 | 372 Logger 5 形状/event typed/统一 selector/recentLogs DTO/health + `error.recorded` sink | 372；不改既有轮转/后台 scrub 语义；旧 logger 测试全绿 |
| W4 | 372 只读 errors/audit + snapshot/health（含既有 memory 失败门）+ worker gate spike | 372；gate 未通过前不展开 worker 业务实现；不改共享审计包 |
| W5 | 372 worker/bundle/verify/writer/export service + yauzl + build-main worker entry | 372；builder→verify/崩溃/上限/预算 tests |
| W6 | 372 IPC 拆分融合 + preload + UI/ErrorCenter/ErrorNotice/SettingsView + E2E | 372；旧 diagnostics 删除与 UI 迁移同批 |
| W7 | 文档/最终验收/P0b 遗留清单/打包留证 | 全量门槛 + 构建机/测试机 smoke |

---

## 4. item 380 详细改动设计（按 B5 修正）

### 4.1 现状证据

- `local-artifacts.ts`：`verifyCompanion` `:47-140`；双签/manifest/字段一致 `:62-110`；目录名=版本 `:102-110`；`expiresAt` `:112-113`；sequence/nonce `:114-119`；`VERSION_BLOCKED` `:120-122`；包体名/`verifyArtifactBytes` `:124-139`；`fail()` `:54-57` 写 `update.verify-failed`。
- `scanPendingCore` `:167-224`：失败 → `rm` `:200-205` + 再写 `update.verify-failed`；成功 push `LocalUpdateInfo`。
- `service.ts`：`scanOpts` `:403-412`；`checkForUpdate` `:1121` 调 `scanPending`；`startupScan` `:1544-1546` 调 `scanPending`，`:1560-1562` 调 `verifyStartupWith`；`installUpdate` `:1353-1372` 调 `verifyCompanion(..., scanOpts(st))`。
- `installer.ts`：`verifyStartupWith` 成功 completed 分支 `:1213-1224` 调 `pruneRetainedDetailed`；`pruneRetainedDetailed` `:1407-1424` 保留 `compareVersions(version,currentVersion) === 0`，其余旧 pending 目录 `rm`；哨兵在场时 pending 全部保留 `:1395-1402`。
- `verifier.ts:369-382`：远端 sequence/nonce/version/minSupported 门禁（**零改动**）。
- 根因：升级到 0.2.5 后 `pending/0.2.4`（seq15）与 `update-state.lastSeenSequence=16` 并存；`scanPending` 判 `SEQUENCE_REGRESSION` 删包+写审计→`update-bootstrap.ts:81-124` 镜像 `UPDATE_VERIFY_FAILED`。且即使跳过 sequence，`:120-122 VERSION_BLOCKED` 仍会删包+告警，因此必须把已验签+完整性通过的 `version <= currentVersion` 整个分类为 `RETAINED_OLD`。

### 4.2 目标行为（before → after）

**Before**：`scanPending` 把旧版本本地保留包按普通安装包校验，seq 回退/版本低/过期即 fail 审计 + rm + 再审计 + 错误中心镜像。

**After**：
1. `ScanOptions` 增加 `retainOldVersions?: boolean`（**仅 `scanPending` 内部**传给 `verifyCompanion`；不写入 `service.ts:scanOpts`，因此 `installUpdate` 与直接 `verifyCompanion` 仍严格）。
2. `VerifyCompanionResult` 增加 `{ ok:false; reason:'RETAINED_OLD'; retained:true; release:ReleaseJson }`（不进入 `LocalUpdateInfo[]`，不写审计）。
3. `verifyCompanion` 顺序：
   - 读文件/JSON → 指针形态 → 双签 + `manifestSha256` → release/channel 字段一致 → `dirName === release.version`（现有 `:62-110`，**不变量 4 不得前移豁免**）；
   - `retainedOld = opts.retainOldVersions === true && compareVersions(release.version, opts.currentVersion) <= 0`；
   - 仍校验包体名 + `verifyArtifactBytes` 完整性（`:124-139`）：旧包被篡改/包体损坏仍是 `ARTIFACT_INVALID`/签名失败等，正常删除+审计（不属于合法保留包）；
   - 完整性通过后，若 `retainedOld` → 返回 `{ok:false, reason:'RETAINED_OLD', retained:true, release}`，**不检查 expiresAt/sequence/nonce/version，不写审计**；
   - 否则原逻辑不变（`:112-139`）。
4. `scanPendingCore`：`verdict.retained === true` → `continue`（不 rm、不写 audit、不 push）；其它失败原样；`ABORTED` 仍保留包、不写审计。
5. `installUpdate` 的 `verifyCompanion` 不传 `retainOldVersions` → 旧版本仍 `VERSION_BLOCKED`/拒绝安装；远端 `verifier.ts` 零改动。
6. **生命周期说明（不改 prune）**：正常安装成功后的 `verifyStartupWith` → `pruneRetainedDetailed` 仍按既有策略清理 `compareVersions(version,currentVersion) !== 0` 的旧 pending 包（保留当前版本包作恢复介质；哨兵在场时全部保留）。因此 0.2.6 的承诺是：**scan 不再把旧保留包误判为坏包/误写误导告警/因 scan 删除**；正常安装完成后的既有保留策略清理不算 scan 误删且不产生 `UPDATE_VERIFY_FAILED`。长期保留/过期容量策略列为后续 owner 决策（§11）。
7. 性能：旧包每次 scan/startup 仍会完整重算 SHA-512（`verifyArtifactBytes`），0.2.6 以性能基线记录旧包存在时耗时，不做缓存/增量（登记为非阻塞优化项）。

### 4.3 测试改动

- 修正既有 `local-artifacts.test.ts:186-198`：旧版本 fixture 写到 `pendingVersionDir(dir, '0.0.5')`（目录名=release.version，合法签名），`verifyCompanion`（无 retain flag）断言 `VERSION_BLOCKED`；`scanPending` 断言保留、不返回可安装、不写 `update.verify-failed`。
- 新增：
  1. item 380 主断言：current 0.2.5/lastSeen16/pending/0.2.4 seq15（合法目录+签名+包体）→ `scanPending` 返回 `[]`、目录/包体存在、`audit.append` 0 次。
  2. 新版本回退（release 0.2.6 seq15、current 0.2.5、lastSeen16）→ 删除 + `update.verify-failed`（`SEQUENCE_REGRESSION`）。
  3. 远端 `verifier.verifyAndSelect` seq15 < lastSeen16 → `SEQUENCE_REGRESSION` + 审计。
  4. 旧包签名/包体篡改 → 删除 + 审计（完整性先于 retained 分类）。
  5. `installUpdate({version:'0.2.4'})` current 0.2.5 → 非 ok、不进入安装事务（`VERSION_BLOCKED`）。
  6. 旧包同 seq nonce 不一致不误报；新版本同 seq nonce 不一致仍 `NONCE_MISMATCH`。
  7. scan abort → 保留、无审计；`floorUntrusted`（state 删除/篡改）→ `startupScan` 不删包（`service.test.ts:746-772` 保持）。
  8. **完整 `startupScan` 集成**：plant completed sentinel/install-result + pending/0.2.4 seq15/current 0.2.5/lastSeen16；断言无 `UPDATE_VERIFY_FAILED` 审计/错误镜像/告警；磁盘结果：
     - 无 completed sentinel（普通启动）：scan 保留旧包，断言目录仍在；
     - 有 completed sentinel（正常安装成功收尾）：scan 不写告警；旧包是否被既有 `pruneRetainedDetailed` 清理按实际策略断言（removed by prune，且非 scan 删除；审计只有既有 `update.cleanup`/`update.completed`，无 `update.verify-failed`）。
  9. 性能基线：旧包存在（含 345MB 包体夹具或 mock size 计时）记录 `scanPending`/`checkForUpdate` 耗时，作为后续缓存优化基线。

---

## 5. item 372 逐项改动设计（对齐当前 main，最小安全范围）

### 5.1 W1：共享纯模块 + 只读 registry loader（B1 修复）+ W2 C-11

**新增**：
- `apps/desktop/shared/diagnostics/schema.mjs(+.d.mts)`：文件白名单、`EVENT_KINDS/FIELDS/ATTRS`、`ERROR_TEMPLATE_TOKENS`/`SESSION_FOLD_TOKENS`（按 `problem-identity.ts:201-265` 实际 token：`<PATH>/<FILE>/<URL>/<EMAIL>/<QUOTED>/<TIME>/<ID>/<HEX>/<REDACTED>/<N>` + 迁移 fallback `<TEXT>`，**无 `<TS>`**）、上限常量、`SESSION_ID_RE`（`^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$` 且拒绝 `.`/`..`）、真实枚举（`SecurityRisk` read/write/high-risk、`ResourceScope`、`PlatformState`、`UpdatePhase`、`UpdateAuthState`、audit decision/actorRole）、错误码/正则。
- `apps/desktop/shared/diagnostics/privacy-rules.mjs(+.d.mts)`：5 种凭据形状统一正则/`scrubCredentialShapes`/`findPrivacyViolations`（平台票 `sk-spk-|spk_`、裸 `sk-(?!spk-)` 有界 case-sensitive 总长≥11 避免 `sk-learn` 误杀、Bearer、赋值 `api_key/password/passwd/secret/token/authorization`、连接串 userinfo）；路径规则基础。**单源**供 problem-identity、Logger、builder/worker、verify-bundle。
- `apps/desktop/shared/diagnostics/path-fold.mjs(+.d.mts)`：`<USER>/<DATA>/<WORKDIR>/<PATH>/<FILE>` 折叠与 `keepFileNames` 语义域（仅 session 文本允许 basename；events/errors/summary/manifest/diagnostics 恒不含文件名）。
- `apps/desktop/shared/diagnostics/types.ts`：`DiagnosticsExportRequest`、`DiagnosticsPreview`、`DiagnosticsErrorCode`、`DiagnosticsExportResult`、`DiagnosticsExportRecord`、`ProblemSummary`、`DiagnosticsSnapshot`、`RecentLogRow`（见 §5.2）。
- `apps/desktop/electron/main/diagnostics/registry-readonly.ts`（**B1 冻结**）：
  - `readPrivacyV1Registry(file): RedactionSnapshot`（不构造 `PrivacyRedactions`，不写任何文件）：
    1. `lstat(file)` 与 `lstat(file + '.initialized')`，不跟随 symlink；非普通文件/多链接/非法结构 → failClosed；
    2. **registry 缺失且 `.initialized` 存在 → failClosed `DIAG_PRIVACY_VERIFY_FAILED`**；
    3. **registry 存在且 patterns>0 但 `.initialized` 缺失 → failClosed**（不写 tombstone）；
    4. registry 缺失且无 `.initialized` → 空 `RedactionSnapshot`；
    5. registry 存在且 patterns 为空、无 `.initialized` → 允许空集（仍校验 JSON 结构）；存在但 JSON/pattern hash/length/characters/physicalNewline 不合法 → failClosed；
    6. 校验字段与 `privacy-redactions.ts:136-166` 同源；错误只含类别/规则域，不含文件内容。
  - `readAuditPatternSet(registryFile, auditDbOrSnapshotPath): RedactionSnapshot`：compat audit legacy `{patterns,characters}`（`audit.ts:379-406`，`version` 可缺省，存在时必须为 1；`physicalNewline=false`）+ 只读打开 audit DB/快照 SELECT `audit_redactions(hash,length)`、`audit_redaction_characters(hash)` 并集；表不存在按空集，损坏 failClosed；绝不写文件/DDL/PRAGMA。
  - `unionSnapshots(...)` 复用 `snapshotFromParts`/`mergeSnapshotParts`（`@sparkii/approval`）。
  - 各 store registry 路径：logs `<logsDir>/privacy-redactions.json`；errors `<errorsDb>.privacy-redactions.json`（`error-store.ts:176`）；sessions 同规则（`chat-session-store.ts:54`）；memory `<memoryDir>/privacy-redactions.json`（`memory/store.ts:295`）；audit `<dataDir>/audit.db.privacy-redactions.json` + 两表。
  - 测试 `registry-readonly.test.ts`：4 分支（missing+marker、exists+patterns>0+no marker、empty+no marker、corrupt）+ symlink/多链接/非法 version/hash/length；断言 registry/`.initialized`/目录字节与 mtime 不变；旧 audit-legacy 仅含 secret / audit DB 表仅含 secret 均加载并 failClosed 检出/脱敏。
- **C-11 / W2**：`problem-identity.ts:190-195` 从 W1 `privacy-rules.mjs` 引入裸 `sk-`（与共享正则同源；旧 golden 不改，追加 bare `sk-`/`<QUOTED>/<URL>/<EMAIL>/<HEX>/<TIME>` case）；`error-store-migrations.ts:160-190` 若自有 token 集合同步（不重算既有 fingerprint）。`Logger.scrubCredentials` 在 W3 对齐 5 形状并做命中子串 parity 测试。

### 5.2 W3：Logger 增量（B2/B7/B9 修复）与 `error.recorded`

**现状要点**：`logger.ts` 1524 行；`SCHEMA_KEYS` 10 键（`:40-44`）；`log()` `:819-884`；`transformLines` 仅查 `parsed.ctx?.sessionId`（`:436-443`）；`scrubSegmentAsync` 仅查 `parsed.ctx?.sessionId`（`:1161-1169`）；`log()` 写前 pending 拦截仅查 `entry.ctx.sessionId`（`:833-837`）；`applyBackfillSync` 同步逐段 `:460-476`；`registerSecret` 同步回填 `:912-932`；`registerSecretWithJournal` 冻结+后台 `:935-993,1131-1388`；`hasBlockingPrivacyCorruption` `:1408`；`hasPendingScrub` `:1417`；`flushPendingScrub` `:1389`；`export()` `:1465-1524`。
既有测试必须全绿：`logger.test.ts`、`logger-journal.test.ts`、`scrub-journal-recovery.test.ts`、`privacy-recovery-schedule.test.ts`、`privacy-redactions.test.ts`。

**改动 before → after**：
1. **统一 session selector（B2）**：新增模块内 `sessionMatches(parsed, hashes, snapshot)`，同时提取 `parsed.ctx?.sessionId` 与顶层 `parsed.sessionId`（string），用 `sessionIdMatchesSnapshotHashes(raw, hashes, snapshot)` 判断；`transformLines`、`scrubSegmentAsync`、`applyBackfillSync`、`redactSession` 恢复/重写路径全部改用它。`Logger.event()` 写前执行与 `log()` 相同检查：`pendingUnknown` → 写占位/丢弃；`pendingHashes` 命中 `fields.sessionId` → 丢弃（不落盘）；`failClosed` 时同 `log()` 不追加密文。新增测试：旧 `log`(ctx.sessionId) + 新 typed `error.recorded`(顶层 sessionId) 经 `redactSession` 后同步、后台 scrub、重启、恢复均不含目标会话；pending 期间新 `event` 不落盘；非目标会话 typed 行保留。
2. **`Logger.event(name, fields): Promise<void>`**：`name` 正则 `^[A-Za-z0-9_.:-]{1,80}$`；字段白名单 `level/component/phase/outcome/traceId/sessionId/profileId/agentId/taskId/actionId/requestId/errorCode/problemCode/fingerprint/durationMs/count/attrs`；非法/自由文本字段拒绝或丢弃并记 health；`attrs` 仅 `EVENT_ATTRS` 白名单标量≤128 字符无换行；raw 行 `{v:1,ts,kind:'diag',level,component,event,...白名单字段,attrs?}`，**无 `msg/ctx`**；与旧 `{ts,level,msg,ctx}` 行共存；复用既有同步写盘/轮转/后台 scrub/`redactLine`/`outputPreservesSecret`；单行超限写安全占位并计 health（不改旧 `log` 行为）；内部捕获所有异常、永不 reject。
3. **`SCHEMA_KEYS` 扩展**：加入 `v,kind,component,event,phase,outcome,traceId,errorCode,problemCode,fingerprint,durationMs,count,attrs`（保留旧 10 键）。
4. **`scrubCredentials`** 对齐 §5.1 的 5 形状；与 `problem-identity.ts`、`privacy-rules.mjs` 用同一组正反 fixture（命中子串 parity；marker 字面可不同）。
5. **健康与有界读取**：
   - `Logger.privacyHealth(): {ok:boolean; segments:number; pending:boolean; blocking:boolean; code?:string}`（复用 `getRefresh`/`hasPendingScrub`/`hasBlockingPrivacyCorruption`，不读/不改历史段）；
   - `Logger.recentLogs(opts:{limit?:number;from?:number;to?:number}): Promise<RecentLogsResult>`：只读末段尾部（≤1MiB/≤200 行，逆序取行再正序输出），按 §5.7/§5.9 DTO 投影；`pendingUnknown`/`journalCorrupt` 或 `hasPendingScrub`/`hasBlockingPrivacyCorruption` → 返回 `{ok:false, code:'DIAG_PRIVACY_VERIFY_FAILED', message}` 不返回原始行；正常返回 `{ok:true, rows:RecentLogRow[]}`；legacy 行输出 `{ts,level,kind:'log',event:'legacy.unclassified',component:'unknown',summary:'legacy.unclassified'}`（**无 `msg/ctx`**），typed 行输出 `{ts,level,kind:'diag',event,component,summary:<event>,...白名单字段,attrs?}`；`limit` 1..200，`from/to` 有限数字可选；
   - `exportRange`/`export()` 保持 `export()` 现有 4MiB 有界与兼容；`exportRange` 可选用于预览计数，不改变旧语义。
6. **不实现 `applyRedactionPatterns`（B8/B9 范围裁定）**：0.2.6 无 provider/RAG 启动枚举、无 coordinator journal、无跨 store hash-only apply；现有 `registerSecretWithJournal`/后台 scrub 保持不变。未来实现规范见 §5.11 附录（先 pending/journal 含期望 hash → 再 registry → 再重写/验证；同步 API 不得用于启动路径）。
7. **`error.recorded` sink**：在 `main/index.ts`/`runtime.ts` 构造 logger+errors 后注册 `onErrorRecorded((record, meta) => { void logger.event('error.recorded', { component: record.component, errorCode: record.errorCode, fingerprint: record.fingerprint, problemCode: record.problemCode, ...(validTrace ? {traceId: validTrace} : {}), ...(meta.sessionId ? {sessionId: meta.sessionId} : {}) }).catch(() => undefined); })`；traceId 取 `meta.traceId` 若匹配 `^[A-Za-z0-9._:-]{1,128}$`，否则 `record.lastTraceId`，否则生成 operation UUID；无 message；sink 异常不影响 `recordError`（`error-store.ts:787-797` 同步 try/catch + 测试）。
8. **不修改现有 16MiB×5 / 后台 scrub / `redactSession` 明文待哈希模型**；`event()` O(1) append；启动不新增全段同步重写（B9）。

### 5.3 共享存储：0.2.6 非侵入范围（B3/B4/B6 闭合为“不做/后续”）

- **不修改** `chat-session-store.ts`、`memory/store.ts`、`memory/service.ts`、`packages/approval/src/audit.ts`。
- ChatSession：保留现有 `PrivacyRedactions`（`scrubBase:null`）、`registerRedactions`（`:328-332`）、`privacyDelete`（`:334-363`，主键碰撞检查/`pi_session_file_raw` 保持）；不引入 `title` 查询（真实 schema `:52-80` 无 `title`，旧库 `:79-85` drop）。
- Memory：保留现有 `redactTexts` SQLite-only（`:1524-1550`）、`MemoryService` 明文 `privacy-pending` 作为记忆/会话删除唯一恢复源（`:117-150,157-162,1137-1268`）、`recoverTruthBatch` 在 `new MemoryStore` 之前的现有顺序（`:121-150`）；不新增 C-17 scrubBase/pending/truth 重写。
- **现有 memory 失败状态纳入只读健康门**（B4 非侵入修法）：`MemoryService.privacyUnavailableWarnings()` 已阻断记忆读取（`memory/service.ts:157-162`）；诊断 `health.privacyRecoveryFailed/Codes` 额外只读检查：
  - `memory/privacy-pending/` 目录非空（`memory/service.ts:1137-1268`）；
  - `memory/.privacy-write-block.json`（`:951-983`）；
  - `privacyJournalFailure`（内存状态/`MemoryService` getter 若已有；否则由 runtime 从 `MemoryService` 暴露只读状态，不改存储行为）；
  - `memory/.truth-batch-journal.json`、`memory/.truth-write-block.json`（`truth-batch.ts:56-64`）。
  任一存在/未恢复 → preview/export/`recentLogs` 入口拒绝（`DIAG_PRIVACY_VERIFY_FAILED`/`DIAG_ERROR_STORE_UNAVAILABLE`，可重试，错误中心有编号），且不读/导出未验证数据。此健康门只读，不改任何 store 语义。
- 为什么 C-10/C-17 非 P0a 必需：诊断包事件/错误/审计源不读取 Memory truth 文件；手工会话内容来自 `ChatSessionStore.rawPiSessionFile` 指向的 Pi JSONL 文件（只读投影+二次脱敏），不依赖 `chat_sessions` 回填；0.2.6 不新增 provider/RAG 跨 store 登记，故不需要新增 shared pending/coordinator。残余风险（旧 provider/RAG key 历史明文、ChatSession/Memory 仅注册不重写旧行）记录在文档与 §11，作为后续 owner 批准项。
- 未来实现必须遵循的明确清单（B3/B4/B6 审核意见不丢弃）见 §5.11。

### 5.4 W4：只读 DB、诊断快照与健康门

**`diagnostics/error-store-readonly.ts`（新增，C-13）**：
- Before：无独立模块；`ErrorStore.listReadOnly/listFingerprintsReadOnly` 是实例方法（`error-store.ts:431-455`），构造器会迁移/恢复/scrub（`:174-199`）。
- After：
  - `openReadonlyErrors(dbPath)`：`new Database(dbPath,{readonly:true,fileMustExist:true})` + `PRAGMA query_only=ON`；只 SELECT；不 DDL/prune/VACUUM/`journal_mode`；errors.db 为 rollback（`:144-160` 未设 WAL），不创建 `-wal/-shm`；失败映射 `DIAG_ERROR_STORE_UNAVAILABLE`。
  - `readProblemsWindow(dbPath,{from,to}) -> {rows,totalGroups,totalOccurrences}`（rows `ORDER BY last_seen DESC, fingerprint ASC LIMIT 5000`；同 WHERE `COUNT(*)/SUM(occurrences)`；全库 fingerprint 调 `resolveProblemCodes` `problem-identity.ts:306-331`；窗口过滤不缩小解析集合）。
  - `readErrorStoreHealth(dbPath) -> {ok,count,lastSeenMax,errorCode?}`；`listFingerprints`。
  - 静态断言：不 import/构造 `ErrorStore`；导出前对字符串再过 `scrubCredentialShapes`+registry `redactWithSnapshot`/`containsWithSnapshot`+path-fold；`errors.jsonl` 取 `messageTemplate`（不重算 fingerprint）。
- 测试：导出前后 errors.db 字节/mtime/行数/目录文件不变（无 `-wal/-shm`）；31 天旧行不被 prune；>5000 组聚合正确；存在 pending/journal/health 失败时拒绝。

**`diagnostics/audit-readonly.ts`（新增，C-15 适配）**：
- 默认策略 A（架构结论 #6）：worker 以 `readonly:true,fileMustExist:true,timeout:1000` 只读打开 `audit.db`，仅 SELECT 白名单列，允许 SQLite 读锁更新 `-shm/-wal`，禁止 `PRAGMA journal_mode/checkpoint/DDL/写事务`；`SQLITE_READONLY/CANTOPEN/BUSY` 重试 2 次后 `DIAG_SOURCE_UNAVAILABLE`；断言 `audit.db` 数据行/内容校验和与导出前一致（并发主进程写入窗口内不要求字节约不变），不写源、不调用 `archive`/`compactReadHistory`/`exportJsonl`。
- 策略 B 仅 contingency：仅当 W4 gate 在 Windows packaged + 主进程并发 `AuditStore` 写入实测 A 不稳定时，才需 owner 批准在 `packages/approval/src/audit.ts` 新增 `createReadOnlySnapshot(dest)`（`better-sqlite3` backup/只读一致性快照，0600，源不变，结束/失败/取消必删）；0.2.6 计划默认不改该共享包；若 gate A 失败且未获批准 → 该平台路径降级为 `DIAG_SOURCE_UNAVAILABLE` 可重试并记录阻塞，不影响其他导出功能（登记后续）。
- 白名单列：`id,ts,actor,action,decision,rule_id,capability,payload_hash,risk,scope,event_count,first_ts,session_id,task_id,action_id`；绝不 SELECT `payload_summary,resource,model_route,platform,sandbox_version`。
- 投影枚举（v2.4 §7.2）：`decision:'executed'`→`other`；`risk` 仅 `read|write|high-risk`；`scope` 仅真实 `ResourceScope`；`actorRole` 仅 `agent/system/local`，其它（真实用户名/`update-service`/`artifact-pipeline`）→`other`；`payloadHash` 仅 64hex；聚合行 `eventCount>=2` 附 `attrs.firstTs`。

**`diagnostics/diagnostics-snapshot.ts`（新增，主进程采集 DTO）**：
- 真实来源：
  - app/platform/arch/env：`app.getVersion()`、`process.versions/platform/arch`、`app.getLocale()`、`Intl.DateTimeFormat().resolvedOptions().timeZone`、`screen.getPrimaryDisplay().scaleFactor`（白名单/范围校验）。
  - runtime：`verifyRuntime`/缓存结果（`runtime-provision.ts`；当前 `ipc/app.ts:1006 getCachedRuntimeVerification(process.env)` 同源，不 spawn）。
  - platform：`rt.platform.status()`/`managedByPlatform()`/`diagnostics()`（`platform-session.ts:346-415`；`legacyCleanupFailure` 分类错误码，不输出原文；lastRequestId/managedSince 校验）。
  - update：`hasUpdateService()/getUpdateService().getState()` 或 IPC 层已有状态（**无独立 `getUpdateState` 导出**）：`phase` 11 值、`currentVersion`、`availableVersion = remote?.version ?? local?.version`、`errorCode` 分类 `lastReason`（none/network/signature/disk/permission/other），不输出 baseUrl/progress/savePath/错误原文。
  - `rt.knowledgeScrub?.diagnostics()`（`knowledge-scrub.ts:374-380`）；settings 白名单 4 键。
  - `health`：`logger:{ok,segments,rotationDegraded?,rewriteFailClosed?,lastErrorCode?}`（`logger.ts:1408-1425` 现有 getter/状态）；`errorsDb/auditDb` 只读计数；`privacyRecoveryFailed:boolean` + `privacyRecoveryCodes: Array<'logger'|'errors'|'audit'|'sessions'|'memory'|'register'>`，聚合：
    - Logger：`hasPendingScrub()`/`hasBlockingPrivacyCorruption()`（`logger.ts:1408-1425`）+ `scrubPaths(join(logsDir,'.scrub'))` 文件存在；
    - ErrorStore：`hasPendingScrub()`/`hasBlockingPrivacyCorruption()`（`error-store.ts:638-669`）+ `${errorsDb}.scrub-*`；
    - AuditStore：`hasPendingBackfill()`/`hasBlockingPrivacyCorruption()`（`audit.ts:1174-1196`）+ `${auditDb}.scrub-*`；
    - ChatSession：仅检查现有 registry 与 `${sessionsDb}.scrub-*`（当前 `scrubBase:null`，无 pending 文件则正常）；
    - Memory：仅读既有 `memory/privacy-pending/`、`.privacy-write-block.json`、`privacyJournalFailure`、`.truth-batch-journal.json`、`.truth-write-block.json`（§5.3）；
    - register：0.2.6 无 coordinator journal，code 可保留枚举但恒 false；若未来存在 `privacy-register-journal.json` 则纳入。
  - 单一 `health.privacyRecoveryFailed`，preview/export/`recentLogs` 入口再次校验（不依赖 worker 文件系统可见性）。
- DTO 传 worker payload；worker 不 import `platform-session/update/runtime-provision`；payload 做路径/自由文本模式扫描；非法 → `DIAG_INVALID_REQUEST`。

### 5.5 W4/W5：Worker gate 与生命周期

- **先 gate 后编码**（六步留档到 `docs/operations/diagnostics-bundle.md` + PR/报告）：
  1. 最小 spike：`electron/main/diagnostics/diagnostics-worker.ts` 收 `{jobId,kind:'gate'}`，`createRequire` import `better-sqlite3` 只读临时 DB `SELECT 1`，`jszip` 生成含 `sessions/test.jsonl` zip（`createFolders:false`），返回 `[dbOk,zipBytes,mtime]`。
  2. `apps/desktop/scripts/build-main.mjs`（cwd=`apps/desktop`，当前 `:67-118` 构建 main/preload/pi-runtime）加 worker entry（ESM，`bundle:true`，`platform:'node'`，`external:['electron','better-sqlite3','jszip','pdfjs-dist']`，banner `createRequire`，输出 `dist-electron/main/diagnostics-worker.js`）；保持 `p1-build-packaging.test.ts:46-112` metafile/entry/path-sensitive 断言。
  3. dev gate；4. packaged/asar gate（`SPARKII_OUT_DIR=<temp>` 跑 `electron-builder --dir --win --config electron-builder.config.mjs`，检查 `app.asar.unpacked/node_modules/better-sqlite3`）；5. 主进程 `AuditStore` WAL 并发 + worker 只读 audit DB（策略 A/B 决策）；6. 记录 A(`worker_threads`)/B(`utilityProcess.fork`)/C(worker 纯 JS + main 只读快照) 决策/命令/版本/输出。
- 常驻 preview/export worker（或常驻池串行）；jobId 取消槽不 terminate；超时（preview 5s/export 120s）/崩溃 terminate+重建+清理 staging；连续 10 次预览变化不堆 worker；退出清理本应用 staging。
- payload 白名单：`{request,tokenWindow,stagingDir,safePaths:{dataDir,piAgentDir,errorsDb,auditDb,logsDir,sessionsDir},sessionFiles:[{sessionId,filePath}],diagnosticsSnapshot}`（或 B 快照路径）；worker 校验路径在允许 roots，不跟随 symlink；不传 main 私有对象/秘密/renderer 路径。

### 5.6 W5：Bundle schema / builder / verify / writer / export service

- 新增：`diagnostics/{bundle-builder.ts,bundle-writer.ts,diagnostics-export-service.ts,export-history.ts,trace-context.ts,diagnostics-worker.ts,diagnostics-worker-client.ts}`；`scripts/diagnostics/{verify-bundle.mjs,bundle-reader.mjs}`；`docs/operations/diagnostics-bundle.md`。
- `yauzl@3.2.0`（MIT）加到根 `package.json` devDependencies + `pnpm-lock.yaml` + 文档许可记录；**不进 asar**；`apps/desktop/scripts/dependency-matrix.mjs` 只扫 desktop package.json，根依赖不在其矩阵；README 说明支持脚本需在根 `pnpm install` 后运行；验证 root install 不改变 packaged 输出（`pnpm dist` 环境）。
- schema v1 文件固定：`manifest.json`、`summary.md`、`events.jsonl`、`errors.jsonl`、`diagnostics.json`、`environment.txt`、`README.txt`、可选 `sessions/<sessionId>.jsonl`。
- Builder 顺序冻结：
  1. 读 logs 段旧→新（`.4→...→active`）+ audit（`ts ASC,rowid ASC`）+ 建 per-fingerprint traceId map（`last_trace_id` 合法 + 窗口 `error.recorded` 事件；去重/最新排序/≤5；非法 ID 丢弃）；
  2. 投影/脱敏/events 单行与裁剪：`kind:'activity'|'log'|'audit'`；旧 log 行固定 `kind:'log',component:'unknown',event:'legacy.unclassified'`，`msg/ctx` 永不输出，仅 ctx 白名单 ID/errorCode/durationMs/count 提升；坏行/缺 ts 计 `sourcesDegraded:{source:'logs'|'audit',code:'LOG_LINE_MALFORMED'|'LOG_LINES_SKIPPED',count}`；单行 >8192 先丢 attrs 再占位 `event.omitted.oversized` + `truncated.eventLinesTruncated++`；选择 `(priority asc, ts desc, seq desc)` 累加 50,000 行/15MiB，输出 `(ts asc, seq asc)`；p1=`level∈{error,warn}` 或含 `problemCode/fingerprint`；按编号导出 trace 组原子/超限降级；
  3. 只读 errors：`readProblemsWindow` 得 rows/totals；用全库 `resolveProblemCodes` 得 fp→problemCode；errors 行+字节双限（5000 行/2MiB）选定；`lastTraceId` 取 `last_trace_id`（合法）否则 `traceIds[0]`；`occurrenceBasis:'error-store-30d'`；
  4. `summary.md` 固定英文模板（epoch ms）：候选按 errors 保留组同序，最多 100 条且完整字符串 UTF-8 ≤256KiB；`summaryProblemsOmitted=counts.problems-listed`（omitted=0 不输出行）；`sourcesDegraded` 按 `source:code:count` 排序聚合≤20 项 + `...`；无消息原文/文件名；
  5. manifest 定稿（≤256KiB；只从 errors 保留组选 problems≤500；`truncated` 各字段闭合；`files[]` 除 manifest 外固定顺序 + 内容 sha256；`manifestSha256` 最终 manifest 字节 sha256）；若终检超限必须重新序列化 manifest 并**重建整个 zip**；
  6. JSZip `zip.file(path,data,{createFolders:false})` + `generateAsync({createFolders:false,...})`，自检条目无目录/未知/反斜杠/重复/超限。
- 隐私：所有文本条目（含 manifest/summary/environment/diagnostics/events/errors/sessions）过 `scrubCredentialShapes` + registry 并集 `containsWithSnapshot`/`redactWithSnapshot` + `path-fold` + 静态违规规则；任一条失败抛 `DIAG_PRIVACY_VERIFY_FAILED`（错误无秘密原文）；`redaction.verified=true` 仅全通过；`excluded` 固定列表；`manifest.scope` 含 `problemCode/includeSessions/keepFileNames/sessionIds`；`containsSensitive=includeSessions===true`。
- 会话投影（仅手动勾选；默认不调用 sessionReader，spy 断言）：`SESSION_ID_RE` 且拒绝 `.`/`..`；main `ChatSessionStore.rawPiSessionFile`（`chat-session-store.ts:311-325`）解析，lstat 普通文件非 symlink/reparse、realpath 在 `dataDir/pi-agent/sessions`；worker 再 lstat/fstat dev-ino-nlink/O_NOFOLLOW；读≤5MiB/≤20000 行/单行 text≤16KiB；只保留 `type:'message'` 且 `role user|assistant` 的 text，丢 toolCall/toolResult/thinking/details/diff/summary/custom/header；stat 变化重试≤2 次否则 `SESSION_CHANGED`；稳定截断标 `truncated.sessions`+`SESSION_TRUNCATED`；坏行 `SESSION_CORRUPT`；缺失语义 `SESSION_MISSING`/预览 blocking `DIAG_SESSION_NOT_FOUND`。
- Writer：`dialog.showSaveDialog` 仅 main（renderer 不传路径）；目标同目录 `.<bundleId>.partial`（0600）→ fsync → 直接 `rename(partial,target)`；仅 `EPERM/EEXIST/EBUSY` fallback：先写 fsync `dataDir/diagnostics/pending-replace.json`（0600，恢复元数据）→ `copyFile(target,bak)`+校验（copy 不 move）→ rename partial → 验证 target bytes/sha → 删 bak/journal；`recoverPendingReplace()` 启动+每次导出前；staging `os.tmpdir()/sparkii-diag-<uuid>` 0700 + `staging.marker`（appId/dataDir/pid/createdAt/opId）；同 dataDir 死 pid 立即清、其它 dataDir/外来 marker 不删；取消/失败无半截/partial/staging；`showDiagnosticsInFolder(bundleId)` 仅内存 Map 不落盘；错误映射 `ENOSPC→DIAG_DISK_FULL`、`EACCES/EPERM→DIAG_PERMISSION_DENIED`、`EBUSY/EEXIST→DIAG_WRITE_FAILED`。
- `previewToken`：128-bit 随机、内存 Map≤64；`{token,requestHash,range,window{from,to,clamped},issuedAt,expiresAt(10min),state:'unused'|'in_flight'|'used',problemFingerprint?}`；预览固定窗口（1h/24h/7d 秒级 `to`；problem=`[firstSeen-5m,lastSeen+5m]` 封顶 7d/不超 now 并标 clamped）；导出只接受 `unused` 原子置 `in_flight`，校验 requestHash/range/token、禁止 renderer 传 window；失败回 `unused`、成功 `used`；`in_flight/used` → `DIAG_BUSY`/`DIAG_INVALID_REQUEST`；单飞锁在保存框前抢；审计 `diagnostics.bundle.exported|failed|canceled` 写紧凑摘要 ≤500 字符（`v/b/f/t/r/s/k/n/z/pc/c/cx/e`，无路径/文件名/内容）；历史从 audit `action LIKE 'diagnostics.bundle.%'` 容错解析最近 5 条。
- `export-path.ts:11` 及所有 `SPARKII_E2E_*`（`ipc/app.ts:610`、`ipc/document.ts:139-141`、`export-path.ts:11`）改为仅 `!app.isPackaged` 生效；保持 `resolveExportPath` 旧 3 参测试兼容；诊断导出用 `resolveDiagnosticsSavePath`。

### 5.7 W6：IPC 拆分融合与 channel 快照（B7 相关）

- 删除 `ipc/app.ts:1002-1010` `sparkii:diagnostics`、`ipc/index.ts` `IPC_CHANNEL_ORDER` 对应项（`:150` 附近）、`preload/api.ts:175`、`preload/api-types.ts:1086`、`SettingsView.tsx:94,581` 旧调用。
- 新增 `electron/main/ipc/diagnostics.ts`（registrar），在 `ipc/index.ts` `IPC_CHANNEL_ORDER` 加 6 个通道：
  1. `sparkii:recentLogs`：入参 `{limit?:1..200,from?,to?}`；返回 `{ok:true,rows:RecentLogRow[]} | {ok:false,code,message}`（§5.2 DTO；blocking/pending 结构化拒绝）；
  2. `sparkii:diagnosticsPreview`：`DiagnosticsExportRequest` → `DiagnosticsPreview`（含 `previewToken`/固定 window/counts/problems≤50+omitted/sessions/warnings/blocking/containsSensitive/requestEcho）；
  3. `sparkii:diagnosticsListSessions`：→ `{sessionId,updatedAt}[]`（无标题/文件名/路径/messageCount）；
  4. `sparkii:diagnosticsExport`：`{request,previewToken}` → `DiagnosticsExportResult`（save dialog 仅 main）；
  5. `sparkii:listDiagnosticsExports`：→ 最近 5 条历史（audit 投影）；
  6. `sparkii:showDiagnosticsInFolder`：`{bundleId}` → `{ok}`（仅内存 Map，拒绝任意路径）。
- 既有 168 个 channel（含 `listErrors/listErrorsPage/listErrorPage/appendError/clearError/markAllErrorsRead` 与 update 12 通道）行为不变；`appendError` 白名单扩展 `sessionId?`，不信任 renderer `fingerprint/read/messageTemplate`（`ipc/app.ts:1016-1035` 白名单保持）。
- 快照：`apps/desktop/test/fixtures/ipc-channel-snapshot.json` 更新 `count:174`（169−1+6）、`channels` 有序数组、`updateChannels` 12、`keyErrorCodes`；`ipc-channel-snapshot.test.ts` 标题/断言 169→174；静态正则与 runtime 注册顺序等于 fixture；`ipc-source-helper.ts` 已自动读 `ipc.ts+ipc/*.ts`。
- Preload/types：`api-types.ts` 删 `diagnostics()`（`:1086`），新增诊断类型（可从 `shared/diagnostics/types.ts` re-export）与 `SparkiiApi` 方法；`ErrorPage.nextOffset` 由可选改必需（`:177-183`）；`appendError` 补 `sessionId?`（`:1130`）；`ErrorRecord` 可补 `traceId?/sessionId?`；`api.ts` 对应替换（`:175,:196-202`）；`preload-api.test.ts:16-38` 方法名数组更新（`diagnostics` 移除、6 新方法加入、`listErrorPage` 等保持）。
- 测试迁移范围显式列出：`ipc-channel-snapshot.test.ts`、`ipc.test.ts`、`preload-api.test.ts`、`audit-export.test.ts:61,75-77,117`（抹掉 diagnostics mock/断言、保持 App 不调用旧 diagnostics 语义）、`runtime-provision.test.ts:290-?`（缓存不 spawn 验收迁到 diagnostics snapshot/preview）、`settings-redesign.test.tsx:33`、`settings.test.tsx:17`、`settings-view.test.tsx`、其他 `ipc` 源码断言测试（legacy-shell/arch/p0b/approval workflow 等，读取 `ipc-source-helper`）。

### 5.8 W6：UI 入口、导出向导、错误中心、SettingsView（B7 修复）

- **账号抽屉（更显眼主入口，owner 口径）**：`packages/ui/src/patterns/Shell.tsx:563-705` 在「应用设置」上方新增 section：标题 `遇到问题？`；主按钮 `反馈问题`（primary/整行动作，点击关闭抽屉并打开导出对话框）；副文案 `导出诊断包发给支持，默认不含对话内容和文件名`；**托管态（`:564-630`）与本机未登录态（`:632-666`）都渲染**；Shell 加可选 `onOpenDiagnosticsExport?(opts?:{problemCode?:string})`。
- **设置→关于**：`SettingsView.tsx:1052-1064` 四行下加「反馈与支持」卡片（`反馈问题` 主按钮 + `导出诊断包` 次按钮）；**设置→账号与平台** `:924` 顶部同卡（次级入口）；覆盖 owner「关于账号」两种指代且不破坏两身份分支。最终是否只留单一主入口列为 owner 后续决定（§11），不阻塞实施。
- **设置→运行→诊断**：`SettingsView.tsx:981-1020` 独立诊断区块：`导出诊断包…` 按钮、最近 5 次历史（`listDiagnosticsExports`）、`刷新运行日志` 改调 `recentLogs({limit:100})`；渲染 `RecentLogRow`：`time + level + summary`（typed 显示 `event`/component，legacy 显示固定 `legacy.unclassified`，**不显示 msg/ctx**），可选 errorCode/attrs；错误态展示返回的 `code/message`（如 `DIAG_PRIVACY_VERIFY_FAILED`「日志处于隐私恢复待处理状态」），空态「暂无日志」；不再调用 `api.diagnostics()`。
- **导出对话框** `apps/desktop/src/diagnostics/DiagnosticsExportDialog.tsx`（`Modal` 原语，三态配置/导出中/结果）：
  - 范围：`最近 1 小时 / 24 小时（默认）/ 7 天 / 按问题编号`（`^E-(?:[0-9A-F]{12}|[0-9A-F]{16})$`，不存在/歧义行内错误禁导出）。
  - 包含项默认全部 OFF：`[ ] 包含选中会话的已脱敏对话`（开启后 `diagnosticsListSessions`，显示 `会话 <id 前 8 位> · 更新时间`，1–5 个必选）；`[ ] 在会话内容中保留文件名`（仅上项开启可用，文案明确只影响会话正文；events/errors/summary/manifest/diagnostics 仍不含文件名）；只读排除声明（平台票/API Key/密码/Cookie/钥匙串/连接器凭据/默认排除项）；说明 `诊断包保存在本机，需要你自行发给支持；不会自动上传`。
  - 预览：时间窗、问题数/事件数/日志段数、预计大小、问题编号×次数、缺失源 warnings/blocking；忙态防连点；取消 `DIAG_CANCELED` 回配置不报错；成功显示保存路径/大小/编号/`在文件夹中显示`/`再导一份`；失败常驻 `role="alert"`（`aria-live="assertive"`、风险色 token、**不自动消失**、可关闭、重试、错误码+问题编号+查看通知），同时 `recordErrorSafe` 写错误中心与审计 failed；无 zip/partial/staging。
- **错误中心与错误提示**：
  - `ErrorCenter.tsx:539-625` 面板顶部加 `导出诊断包…`；每卡加 `复制编号`（已有 `error-problem-code`）+ `导出此问题`（预填 `problemCode`）；`copyProblemCode`（`:530-537`）处理 rejected Promise/异常显示可见「复制失败」，不假装成功；保留 `×N`/首末时间/详情/`nextOffset`。
  - `ErrorProvider`：`App.tsx:149` `load: () => api.listErrors()` 改为 `loadPage`/`listErrorsPage`（不调用会 prune 的 deprecated `listErrors`）；`reportError` append 失败显示常驻/可关闭 `ErrorNotice`，不空 catch；保留 5s toast、99+/aria、hidden 600 组 reconcile 测试。
  - 新增 `packages/ui/src/patterns/ErrorNotice.tsx`：`role="alert"`/`aria-live="assertive"`、浅/深色对比度≥4.5:1、**不自动消失**（采纳架构口径，与设计 v2.4 §4.3 一致）、可关闭、消息+问题编号（可复制）+可选错误码+重试/查看通知/导出；0.2.6 最小接入：诊断导出失败、聊天发送/流式失败、文档解析失败、设置保存失败、更新失败（`UpdateDialog.tsx`/`SettingsUpdatePane.tsx` 复用，保持 `update-failure.ts` 文案与 update 状态机不变）。
- **App 装配**：`App.tsx` 持有唯一 `DiagnosticsExportDialog` 状态（含 `initialProblemCode`），向 `Shell`/`SettingsView`/`ErrorCenterPanel` 传 `onExportDiagnostics`；`runtime_error`/`error-updated` 保留权威 `problemCode/fingerprint/traceId`（`ipc/context.ts:1450-1454` 已有 `problemCode`）；审计页过滤 JSONL 导出（`App.tsx:536-546` 附近）不动，`audit-export.test.ts` 保持。

### 5.9 W6：数据迁移/存储/日志 journal 兼容

- **唯一迁移 owner**：371 `error-store-migrations.ts`/`ERROR_STORE_SCHEMA_VERSION=2`；372 不新增/修改 schema 列、不新增 `problem_code` 列、不写第二套迁移；`errors.jsonl` 直接读现有 13 列聚合表（`error-store.ts:39-65`）。
- **372 新增持久化**（全部非数据库/可清理）：staging `os.tmpdir()/sparkii-diag-<uuid>/`（0700，marker 0600）；`<dataDir>/diagnostics/pending-replace.json`（0600，恢复元数据，无内容/秘密）；审计 `diagnostics.bundle.*`（复用 `AuditStore`）；无第二套导出历史存储；0.2.6 **无** `privacy-register-journal.json`。
- **与 371 边界**：只调用 `problemIdentity/normalizeMessageTemplate/resolveProblemCodes/normalizeErrorCode/resolveSourceIdentity`、`ErrorStore.listPage/listReadOnly/listFingerprintsReadOnly/redactTexts`、`recordError/recordErrorSafe/onErrorRecorded`；绝不定义第二套 `dedupeKey`/指纹/计数/迁移；`errors.jsonl` 每 fingerprint 一行来自 `readProblemsWindow`；`problemCode` 全库 `resolveProblemCodes`（12/16 碰撞；16 仍歧义拒绝/要求完整 fingerprint）。
- **privacy/隐私登记兼容**：不改变 `privacy-redactions.json`（`privacy-redactions.ts:394-435` 写 `{version:1,patterns,characters,physicalNewline}`）与 audit legacy `{patterns,characters}`（`audit.ts:408-435`）；只读 loader 按 B1 校验；worker 导出前后不得写/改任何 registry/`.initialized`/pending/journal/state；健康门检查真实 scrub 文件（§5.4）与既有 memory 失败状态（§5.3）；`recentLogs` 在 blocking 返回结构化错误而非原始日志。
- **日志 journal 兼容**：保留 `scrub-state` 现有 pending/journal/prev/marker/state 文件名与恢复顺序（`logger.ts:602-676`、`runtime.ts:883-947`）；新增 `event()` 行与旧 log 行同段共存；不引入 v2.4 `.rewrite-journal.json` v3 第二套文件；`redactSession` 继续用 `sessionIdHashes`（`scrub-state.ts:783-799`）并修 B2 顶层选择器。

### 5.10 W6/W7：测试与文档同步

- `docs/operations/diagnostics-bundle.md`：schema v1、verify 用法（根 `pnpm install` 后 `node scripts/diagnostics/verify-bundle.mjs <zip>`）、worker gate 六步记录（dev+packaged asar+WAL audit+fallback 决策/命令/版本/输出）、隐私排除清单、已知限制（0.2.6 不含 P0b/C-10/C-17/coordinator、旧 key 残余风险、audit 策略 A 限制/策略 B 后续）。
- 支持侧 `verify-bundle.mjs` + `bundle-reader.mjs`：`yauzl@3.2.0` 流式只读、固定 7 文件+sessions 白名单、拒绝目录/symlink/重复/`..`/绝对路径/反斜杠/未知/加密/多卷/ZIP64 超限/压缩比>100:1；条目数≤64/单条≤32MiB/总解压≤64MiB；CRC32 Node22 兼容（无 `zlib.crc32` 时内置小表）；校验文件 sha/bytes、JSON/JSONL、schema 主版本、tokens（含 `<TEXT>`/`…` 截断）、summary/manifest omitted 计数、events kind/attrs/窗口/无 `msg/ctx`、隐私语义域（structural 固定文件名跳过；data 域路径/文件名/凭据/用户名；sessions keepFileNames=true 仅跳 basename）；不输出被检明文。

### 5.11 后续实现附录（0.2.6 不做；登记后续，需 owner/架构师批准）

> 本节保留 v1 审核 B3/B4/B6/B8/B9 的真实清单与顺序，供后续版本直接使用，避免重新踩坑。

**A. C-10 ChatSessionStore（后续）**
- 真实 schema（`chat-session-store.ts:52-80`，旧库 `:79-85` drop `title`/`shell`）：`id,profile_id,kind,current_step,workspace_kind,workspace_path,model,thinking_level,pi_session_file,pi_session_file_raw,inputs,pinned,archived,sort_order,title_locked_by_user,permission_mode,knowledge_selection,created_at,updated_at`。
- 需脱敏自由文本列（至少）：`id/profile_id/current_step/workspace_path/model/pi_session_file/inputs/knowledge_selection`；`pi_session_file_raw` 加密列**原样保留**；不得查询不存在的 `title`。
- 回填：`scrubBase=${dbPath}.scrub` + scrub-state pending/恢复/验证；按事务全表重写，复用 `privacyDelete` 主键碰撞检查（`:343`）与 raw 列映射（`:349-356`）；`privacyDelete` 删除目标仍由 MemoryService 明文 `privacy-pending` 唯一恢复源重放。
- 所有 call site 统一包装：`runtime.ts:323 registerChatSessionRedactions`、`runtime.ts:507-555 onSecret`、`memory/service.ts:164-171 registerPendingPrivacySinks`、`memory/service.ts:1271-1278` 隐私清理、`runtime.ts:883-947 schedulePrivacyRecovery` 与 `recoverPendingPrivacy`/`hasPendingPrivacyWork`。
- 不破坏 `rawPiSessionFile`（`:311-325`）、`privacyDelete`、会话读写/标题测试。

**B. C-17 MemoryStore truth（后续）**
- 真实文件：`memory/user.json`、`memory/agents/*.json`、`memory/projects.json`（注册表；是否脱敏按语义边界另定）、`<workspace>/.sparkii/memory.json`（`projectMemoryFile`；含未注册 workspace，经 `allScopeFiles({workspacePaths:[...workspacePaths,...recoverableProjectWorkspaces()]})` + `trustedProjectRefs`/`trustedProjectFiles`，`store.ts:650-705,1625-1645`）、`memory/episodes.jsonl`、`memory/extraction-state.json`、`memory/episode-proposals/*.json`。
- `allScopeFiles` 不含 episodes/extraction-state，必须像 `deleteMemoryEntriesBySession` 一样显式 `episodesFile`/`extractionStateFile` 经 `readAuxTruthSnapshots`/`readTruthFilesVerified` 验证并 `commitTruthBatch(projectFiles: trustedProjectFiles(refs))`（`:1689-1714,1768-1799`）；不能只调用默认 `allScopeFiles()`。
- 保留 `MemoryService` 现有顺序：`loadPendingPrivacyJournals` → `recoverTruthBatch(dataDir,{projectFiles: projectWorkspacePathsOf?, probeAttributes})` → `new MemoryStore`（`service.ts:121-150`）；不得丢 project 授权，避免未注册 workspace journal 恢复失败进入 write-block。
- 冻结 `MemoryStore` scrubBase 路径（建议 `<memoryDir>/.privacy-scrub` 或明确同目录 base）并把 5 个 scrub-state 文件加入健康/恢复清单；MemoryStore 暴露只读 `privacyHealth()/hasPendingScrub()/hasBlockingPrivacyCorruption()`，`assertAvailable()`/`privacyUnavailableWarnings` 在 pending/failClosed/truth-batch 时阻断记忆读取；磁盘 truth+只读重开 DB 无 pattern/character 后才清 pending；失败保留 pending+failClosed。
- 测试按真实路径（`memory/projects.json`、`<workspace>/.sparkii/memory.json`、episodes/extraction-state、未注册 workspace truth-batch/reconcile），删除/改写 `projects/*.json` 假路径。

**C. 非记忆秘密登记 + coordinator + Logger hash-only apply（后续）**
- 若后续纳入 provider/RAG/platform 启动枚举登记：`privacy-coordinator.ts` + `<dataDir>/privacy-register-journal.json`（0600，无明文，仅 expected patterns/hash + keyRef）**必须**为必需项。
- 顺序：`buildPatternSet`(hash) → 先 pending/journal（含期望 hash）→ 再各 store registry merge/apply → 每步标 done → 全部成功才删 journal；`recoverRegisterJournal()` 先各 store `recoverPendingScrub`/自恢复，Logger 先 `recoverPendingScrub` 再 `applyRedactionPatterns(expectedSet)`（幂等），Logger 验证通过才标 done/删 journal；失败保留双 journal + `privacyRecoveryFailed` fail-closed。
- Logger `applyRedactionPatterns`（若实现）：只允许后台/协作分片（复用 `scrubSegmentAsync` 64KiB/100 行/yield），不得在启动同步路径做 5×16MiB 全段重写；先 pending/journal 再 registry 再重写/验证；无日志/目录兼容；幂等；失败保留 journal+failClosed。启动枚举 key 合并成单次 pending generation，走现有 `registerSecretWithJournal`（冻结 active + 后台 scrub）。

---

## 6. 371 共享补丁 C-01..C-17 核对（更新版）

| 补丁 | main 现状（9e3f2145） | 0.2.6 动作 |
|---|---|---|
| C-01 | 已落地：`problem-identity.ts:11-16,79-166,201-331` | 不动；C-11 增量 |
| C-02 | 已落地：`:94-150` | 不动 |
| C-03 | 已落地：`error-store-migrations.ts:21,306`；`error-store.ts:174-199`；`error-store-v2.test.ts` | 不动 |
| C-04 | 已落地：`error-store.ts:258-370` | 不动 |
| C-05 | 后端已落地 `error-store.ts:59-66,411-455`；preload `ErrorPage.nextOffset?` `:177-183` 仍可选 | W6 改必需；保留 deprecated `list()` |
| C-06 | 已落地：`error-store.ts:155-162,728-853`；`error-recorder.ts` | W3 加 sink 写 `error.recorded` |
| C-07 | 已落地 + P0-A scrub-state：`error-store.ts:488-669` | 不动；只读模块不构造 ErrorStore |
| C-08 | 已落地：`error-store-migrations.ts:211-303`；`session-content-policy` | 不动 |
| C-09 | 以 scrub-state 模型基本落地：`error-store.ts:167-178,534-669`（`${dbPath}.scrub-*`、`registerAndBackfill/recoverPendingIfNeeded/hasBlocking/hasPending/recoverPendingScrub`；无独立 `applyRedactionPatterns`） | 不重写；健康快照读 getter/pending 文件；文档说明与 v2.4 名称映射（架构 #8 接受不加 alias） |
| C-10 | **未落地**：`chat-session-store.ts:54 scrubBase:null`、`:328 registerRedactions`；`privacyDelete` `:334-363` | **0.2.6 不做（非必需，非侵入）**；登记后续，附录 §5.11A |
| C-11 | **未落地**：`problem-identity.ts:190-195` 无裸 `sk-`；`logger.ts:314-320` 仅 3 形状；无 `privacy-rules.mjs` | W1/W2/W3 落地共享规则+三处对齐+golden/parity |
| C-12 | 已落地：`error-store.ts:91-96,155-162,356-370,806-850`；`listPage` 含 nextOffset `:411-428`；preload `nextOffset?` 待改 | W6 类型收口 |
| C-13 | **未落地**：无独立只读模块；`error-store.ts:431-455` 为实例方法 | W4 新增 `diagnostics/error-store-readonly.ts` |
| C-14 | **未按 v2.4 落地**：核心在 `redaction-core.ts`/`scrub-state.ts`；`privacy-redactions.ts` 仅实例 API（`persistRegistry:394`、`registerWithResult:455`、`preparePendingForNewGeneration:537`）；构造器 `:164` 会写 tombstone | W1 只读 loader + 复用 `RedactionSnapshot`；不新增 PatternSet/alias/双写；B1 五分支；架构 #3 接受 |
| C-15 | **部分落地**：Audit pending/协作回填 `audit.ts:1088-1235`；registry legacy `loadRegistry:379-406`/`persistRegistry:408-435`；WAL `:315`；无只读 loader/无 `createReadOnlySnapshot` | W4 `audit-readonly.ts` 策略 A；策略 B 仅 gate 失败 contingency（需批准）；不破坏 archive/compact/rollback 测试 |
| C-16 | **部分落地**：Logger 16MiB×5/后台 scrub/`redactSession`/`redactMemoryPromptLogs`/`registerSecretWithJournal`/`flushPendingScrub`/健康 getter/`export()` 已有；缺 `event()`/typed 行/`SCHEMA_KEYS` 扩展/5 形状/`recentLogs` DTO；**0.2.6 不实现 hash-only `applyRedactionPatterns`**（无 coordinator） | W3 只增量；B2 统一选择器；B7 recentLogs DTO；B9 预算；附录 §5.11C |
| C-17 | **未落地**：`memory/store.ts:1524-1550` 仅 SQLite；truth 范式在 `deleteMemoryEntriesBySession` `:1717-1809`；无 scrubBase/pending | **0.2.6 不做（非必需，非侵入）**；健康门只读检查既有 memory 失败状态；登记后续，附录 §5.11B |

---

## 7. 稳定性/功能不回归证明

| 领域 | 必须保持的既有语义（证据） | 0.2.6 隔离/兼容措施 | 必须回归的测试面 |
|---|---|---|---|
| 隐私 fail-closed | `PrivacyRedactions` 校验/tombstone（`privacy-redactions.ts:113-166,394-435`）；输出仍含 pattern 即抛（`logger.ts:310-402`、`redaction-core.ts:252-275`）；scrub-state 损坏/未知 pending 抛 `PRIVACY_PENDING_UNKNOWN`/`PRIVACY_SCRUB_JOURNAL_CORRUPT`（`scrub-state.ts:68-82`）；pending/blocking 时 store 拒绝/阻断 | 只读 loader B1 五分支（缺失+marker failClosed、有 patterns 缺 marker failClosed、不写 tombstone）；worker/export 前 health gate；不改 store registry/pending 语义；C-10/C-17 不做 | `privacy-redactions.test.ts`、`registry-readonly.test.ts`、`logger.test.ts`、`logger-journal.test.ts`、`scrub-journal-recovery.test.ts`、`privacy-recovery-schedule.test.ts`、`memory-r8/memory-round7/memory-service/memory-truth-batch/memory-audit`、`error-store-redaction.test.ts`、`packages/approval/test/audit.test.ts`、新 diagnostics 隐私否定测试 |
| 日志分段/轮转/后台 scrub/恢复 | 16MiB×5（`logger.ts:87-89`）；段命名/迁移 `:154-262`；冻结段后台 scrub `:1131-1388`；`flushPendingScrub` `:1389`；`log` 写失败不抛 `:819-884`；R8 竞态/目录路径不抛/export `''`；`export()` 4MiB 有界 `:1465-1524` | `event()` 复用同路径且 O(1) append；raw 行 `kind:'diag'` 与旧 `{ts,level,msg,ctx}` 共存；统一 `sessionMatches` 覆盖顶层/ctx；不引入第二套 journal/apply；`recentLogs` 只读末段有界且 blocking 结构化拒绝 | `logger.test.ts`、`logger-journal.test.ts`、`scrub-journal-recovery.test.ts`、`privacy-recovery-schedule.test.ts`、新增 `logger-event-typed.test.ts`、`logger-budget-16m.test.ts` |
| 审计链/错误中心/告警风暴 | 371 聚合/`ErrorProvider` reconcile/乐观合并/`nextOffset`/99+/600 组；`recordErrorSafe` 不触发 sink（`error-store.ts:806`）；`onErrorRecorded` 只给身份/trace（`:155,356-370`）；update 审计限流/镜像（`update/audit.ts:40-94`、`update-bootstrap.ts:81-124`）；item 380 消除旧包误导告警 | 372 不定义第二套 fingerprint/聚合；只加 sink 写 `error.recorded`（异步 catch 不影响 recordError）+ UI 导出动作；`reportError` 失败显示提示；item 380 只扫旧保留包豁免，不改 update 镜像/限流 | `error-store.test.ts`、`error-store-v2.test.ts`、`error-store-redaction.test.ts`、`error-center*.test.tsx`、`update-*.test.ts`、`update-bootstrap.test.ts` |
| 审计分片/compact/archive | P1-4：`AuditStore.archive` `audit.ts:1313-1512`、`compactReadHistory` `:1778+`、`MaintenanceScheduler`；WAL `:315`；registry legacy | 只读 SELECT/策略 A；不调用 archive/compact/exportJsonl；不持归档锁/不写 PRAGMA；不修改 `packages/approval/src/audit.ts` | `audit-archive-idempotency`、`audit-coalesce-resume`、`audit-maintenance-perf`、`maintenance-cooperative`、`audit-query/view/export`、`packages/approval/test/audit.test.ts` |
| 更新 R1/鉴权源/签名链/ABORTED/seq 检测 | `verifier.ts:369-382` remote seq/nonce/version/minSupported；`local-artifacts.ts` 双签/manifest/包体 sha512；`service.ts` R1 鉴权源（`update/auth.ts`、未登录不自动检查）、`sessionGeneration`/`scanAbort`/ABORTED（`service.ts:1494-1627`）、`floorUntrusted` 不删包；`pruneRetainedDetailed` `installer.ts:1348-1424` | item 380 只在 `scanPending` 对已验签+完整性通过的 `version<=currentVersion` 返回 RETAINED_OLD；不改 `verifier.ts`/`scanOpts`/install 门/认证/state 写入/installer prune；固定 fixture 目录名；新增 startup 集成 | `update/local-artifacts.test.ts`、`update/verifier.test.ts`、`update/service.test.ts`、`update-auth-source.test.ts`、`update-platform-source.test.ts`、`update-background-scan.test.ts`、`update-state-mirror.test.ts`、`update-version-*`、`update-ipc.test.ts`、`update-dialog/status-ui` |
| IPC 169 既有 channel 行为 | `IPC_CHANNEL_ORDER` 169 顺序、`ipc-channel-snapshot.json`、`ipc-channel-snapshot.test.ts`、同 Runtime 二次注册抛错（`ipc/index.ts:198-225`）；`ipc-source-helper.ts` 读 `ipc.ts+ipc/*.ts` | 新通道集中 `ipc/diagnostics.ts` 并登记顺序；删除旧 `sparkii:diagnostics`（设计明确决定，测试同步改）；其余 168 通道不动；`appendError` 只加可选 `sessionId`；`preload-api.test.ts` 方法名数组同步 | `ipc-channel-snapshot.test.ts`、`ipc.test.ts`、ipc 源码断言测试、`preload-api.test.ts`、`audit-export.test.ts`、`runtime-provision.test.ts`、`settings-*.test.tsx` |
| 线程/worker 安全 | 主进程 Node + `worker_threads`/`utilityProcess` 结构；`better-sqlite3` 在 asar/unpacked；Pi runtime fork/utility 传输 | worker 仅白名单 roots，不跟随 symlink；gate 验证原生模块/asar；取消/超时/崩溃清理；staging 0700/0600；不写源 DB；不改 main event-loop 长任务（B9 预算） | worker gate 六步记录、worker 生命周期/取消/崩溃测试、`p1-build-packaging.test.ts`、asar smoke、`logger-budget-16m.test.ts` |
| 打包 extraResources/licenses | `electron-builder.config.mjs:41-62` 当前 extraResources 12 项（windows-sandbox、agents、portable-git、document-parse 四项、tools 三项、watchdog）；`afterPack` prune/assert 保留 LICENSE/NOTICE 与 document-parse 四项；`p1-build-packaging.test.ts`；`p1-dependency-matrix.test.ts` 32 依赖 | 新 worker entry 不改 main/preload/pi-runtime 契约；worker external 仅必须项；`yauzl@3.2.0` 仅根 devDependency 不进 asar；不改 extraResources；更新根 lock/文档许可 | `p1-build-packaging.test.ts`、`p1-dependency-matrix.test.ts`、构建机 `pnpm dist` + 安装/升级 smoke、`prune` 断言、`verify-release` |

---

## 8. 否定式断言（可证伪测试）清单

**Item 380**
1. 0.2.4 seq15 + current 0.2.5 + lastSeen16（目录名=0.2.4、合法双签/包体）→ `scanPending` 返回 `[]`、不删包、`audit.append` 0 次。
2. 0.2.6 seq15（新版本回退）+ lastSeen16 → 删除 + `update.verify-failed`（`SEQUENCE_REGRESSION`）。
3. remote `verifyAndSelect` seq15 < lastSeen16 → `SEQUENCE_REGRESSION` + 审计。
4. retained 旧包签名/包体篡改 → 删除 + 审计（完整性先于 retained）。
5. `installUpdate('0.2.4')` current 0.2.5 → 非 ok、不进入安装事务。
6. 旧包同 seq nonce 不一致不误报；新版本同 seq nonce 不一致仍 `NONCE_MISMATCH`。
7. scan abort → 包保留、无审计；`floorUntrusted` → 不删包。
8. 完整 `startupScan`（completed sentinel/install-result + pending/0.2.4）→ 无 `UPDATE_VERIFY_FAILED` 审计/错误镜像；无 sentinel 旧包保留；有 sentinel 旧包仅按既有 `pruneRetainedDetailed` 清理，无 scan 误删/误告警。

**372 隐私/诊断包**
9. 默认导出 zip 无任何会话正文/文档文件名/工具输出/文档正文；无 `sessions/` 目录条目。
10. `includeSessions=false` 时未调用 sessionReader（spy/静态断言）；开启未选 sessionIds → `DIAG_INVALID_REQUEST`；选 1–5 个后只含选中会话投影（无 toolResult/thinking/system/附件/标题/真实路径）。
11. `keepFileNames=true` 仅 `sessions/*.jsonl` 允许 basename，events/errors/summary/manifest/diagnostics 仍无文件名；绝对路径/`<USER>/<DATA>`/凭据两种取值均不出现。
12. **registry read-only B1**：①registry 缺失 + `.initialized` 存在 → failClosed `DIAG_PRIVACY_VERIFY_FAILED`；②registry 存在 + patterns>0 + `.initialized` 缺失 → failClosed；③缺失且无 marker → 空集允许；④patterns 为空且无 marker → 空集允许；⑤损坏/symlink/多链接 → failClosed；全程 registry/`.initialized`/目录字节与 mtime 不变；错误不含文件内容。
13. 隐私 fail-closed 组合：注入 `sk-spk-`/`spk_`/裸 `sk-`/Bearer/`api_key=`/`password:`/平台票/userinfo/`C:\Users\alice\...`/`机密标书.docx` → 任何选项（含 includeSessions+keepFileNames）zip 无明文；违规抛 `DIAG_PRIVACY_VERIFY_FAILED`，无 zip/partial/staging，错误只含规则域；存在任一 scrub pending/journal/state 异常或既有 memory 失败状态（`privacy-pending/`、`.privacy-write-block.json`、`privacyJournalFailure`、`.truth-batch-journal.json`、`.truth-write-block.json`）或 `health.privacyRecoveryFailed=true` → preview/export/`recentLogs` 拒绝。
14. `errors.db` 导出前后字节/mtime/行数/目录不变（无 `-wal/-shm`）；只读模块不 import/构造 ErrorStore；31 天旧行不被 prune。
15. audit 策略 A 只读 SELECT 不改数据行，允许 `-shm/-wal` 但不执行 `PRAGMA journal_mode/checkpoint/DDL`；不 SELECT `payload_summary/resource/model_route/platform/sandbox_version`；投影 `decision:'executed'`→`other`、真实用户名/`update-service`/`artifact-pipeline` actor→`other`、非法 risk/scope→`other/unknown`。
16. previewToken：延迟 5s/10min−1s 导出成功且 window/审计=预览；篡改/额外 `window`/过期/`used` 复用拒绝、并发同 token 另一 `DIAG_BUSY`；失败回 `unused` 可重试；problem 不存在/歧义/被删拒绝；`1h` 无法塞 7d。
17. summary/manifest/errors/events 最坏夹具：500 问题×5×128B traceIds、512 中文字符模板 5000 组、>5000 组、单行 >8KiB；各文件 ≤ 上限、`summaryProblemsOmitted=counts.problems-listed`、omitted=0 不输出行、`manifestSha256` 与 zip 内 manifest 一致、终检超限重建 zip 后仍一致。
18. Builder→`verify-bundle.mjs`：合法（含/不含 sessions）通过；篡改 sha/删必选/未知主版本/未知条目/目录/symlink/zip bomb/穿越/重复/坏 CRC 拒绝；verify 拒绝 `events.jsonl` 出现 `msg/ctx`；共享 privacy-rules/path-fold parity；`<TEXT>`/`…`/真实 problem-identity token 不被误杀。
19. 问题编号：重启重开同 DB → 同 fingerprint/problemCode；同 fingerprint 1000 次 append → 1 行 `occurrences=1000`、`unreadGroups=1`；不同 fingerprint 2 组；12 位碰撞扩 16；16 位仍撞按规则拒绝；不存 `problem_code` 列。
20. Logger typed/selector：`event()` raw 行无 `msg/ctx`；旧行投影 `kind:'log'`/`legacy.unclassified` 无原文；`error.recorded` 顶层字段可采 traceIds；旧 log(ctx.sessionId)+typed(顶层 sessionId) 经 `redactSession` 的同步/后台 scrub/重启/恢复均删净目标会话；pending 期间 typed `event` 不落盘；非目标会话保留；sink 异常不影响 `recordError`。
21. 凭据/模板：`privacy-rules.mjs` bare `sk-`（`sk-learn` 不误杀、平台票不冲突、大小写）与 problem-identity/Logger 命中子串 parity；golden 正向+负向；历史 `messageTemplate` 再 scrub+registry+path-fold 不重算 fingerprint。
22. `recentLogs` DTO：返回 `{ok:true,rows}` 中每行仅白名单字段（`ts/level/kind/event/component/summary/...`），legacy 行无 `msg/ctx`；blocking/pending 返回 `{ok:false,code,message}`；SettingsView 显示行/错误态/空态，不调用 `api.diagnostics()`；`preload-api.test.ts` 方法名数组同步；`audit-export` 仍不调用旧 diagnostics；`runtime-provision` 缓存不 spawn 验收迁到 snapshot/preview。
23. IPC：删 `sparkii:diagnostics` 后旧通道不可调用；174 通道顺序/snapshot/无重复/二次注册抛错；`appendError` 伪造 `fingerprint/read/messageTemplate` 被忽略；`recentLogs` 有界；其余 168 通道行为与 update 12 通道不变。
24. UI：默认范围 24h、会话/文件名两项默认 OFF；不勾选不含会话；勾选 1–5 个后显示 `会话 <id前8位> · 更新时间`（无标题/文件名）；失败区 `role="alert"` 不自动消失、可关闭、错误码+问题编号+重试；成功显示编号/大小/位置/在文件夹中显示；剪贴板 rejected Promise 显示复制失败；账号抽屉两身份分支 + 关于 + 账号与平台均有反馈入口。
25. E2E 隔离：`SPARKII_DATA_DIR`/`--user-data-dir`/AppData 临时目录并断言真实 AppData 未读写；导出不发起网络（mock net/fetch 0 次）；`SPARKII_E2E_*` 仅 `!app.isPackaged`。
26. 更新/R1：未登录不自动检查、platform/manual 源行为不变；登出/换号 `sessionGeneration` 中止在途检查不回写旧状态；`update.verify-failed` 仍镜像/限流。
27. 打包/依赖/预算：根 `yauzl@3.2.0` MIT 记录/lock、不进 asar、不影响 packaged 输出；prune 保留 LICENSE/NOTICE/document-parse 四项；worker entry 不破坏 main/preload/pi-runtime 契约；`p1-build-packaging`/`p1-dependency-matrix`/`ipc-channel-snapshot` 全绿；**Logger 16MiB×5 预算**：5×16MiB 夹具下首屏前 0 次历史段全量 rewrite/read、`Logger` 构造+首写 ≤50ms、`recentLogs(100)` ≤100ms、后台 scrub 单次同步片 ≤100ms 且 yield>0、event-loop max lag ≤100ms（`logger-budget-16m.test.ts`）。

---

## 9. 测试/验收门槛

### 9.1 每批最低门槛
- `pnpm typecheck` 全部 workspace EXIT=0；`pnpm lint` 0 errors（warnings 不高于基线 129，新增尽量 0 新 warning）。
- 受影响定向单测全绿；IPC 批：`ipc-channel-snapshot.test.ts` + `ipc.test.ts` + `preload-api.test.ts` + 源码扫描体系；隐私/日志批：`logger.test.ts`、`logger-journal.test.ts`、`scrub-journal-recovery.test.ts`、`privacy-recovery-schedule.test.ts`、`privacy-redactions.test.ts`、`error-store*.test.ts`、`error-center*.test.tsx`、`memory-r8-regression`、`memory-round7-regression`、`memory-service`、`memory-truth-batch`、`memory-audit-regression`、`packages/approval/test/{audit,gate}.test.ts`；更新批：`apps/desktop/test/update/**`、`update-*.test.ts`、`update-bootstrap.test.ts`；UI/settings 批：`settings*.test.tsx`、`audit-export.test.ts`、`runtime-provision.test.ts`。
- `pnpm --filter @sparkii/desktop build:main` + `smoke:pi-runtime` + `build:renderer`（`check-renderer-bundle OK`）；build/打包批加 `p1-build-packaging`/`p1-dependency-matrix`。

### 9.2 全量门槛（W7）
- 全量 8 shard：`pnpm exec vitest run --maxWorkers=4 --shard=N/8 --testTimeout=20000`（N=1..8，两两并发；基线 601 文件）；记录 pass/fail/skip；已知环境基线失败（`windows-sandbox-spike` ACL、`contract-ocr-noise`/`document-structure` OCR fixture SHA、`pi-runtime-pool-skill-isolation` 本机 `~/.agents`）与并行超时/hook 必须逐项隔离复跑证明无交集，并在洁净 CI 复跑留档；新增测试 0 skipped/0 放宽。
- 新增/修改测试覆盖 §8 全部否定式断言。
- 真实 `pnpm dist` + packaged smoke（worker/native/asar、audit WAL 策略 A、extraResources/licenses、安装/升级 smoke）在构建机/测试机执行留记录；本机缺打包大输入时不得替代实际验收。
- E2E（Playwright Electron，隔离数据目录）：(a) 账号抽屉反馈→默认预览不含会话/文件名→导出→解压白名单/无秘密/无正文/无文件名→设置→诊断历史；(b) 注入隐私失败/DB 不可用→常驻错误区+编号+无 zip/partial/staging+错误中心记录；(c) 错误卡片导出此问题→按编号只含 trace 链；(d) 勾选会话正文/文件名后才带且只影响会话正文；(e) 断网/mock net 0 上传；(f) 重启后编号稳定、同指纹去重；(g) 0.2.4 seq15 旧包 0.2.5 无误告警而新版本 seq 回退仍拒。
- Worker gate 六步结果（dev+packaged asar+WAL audit+fallback 决策/命令/版本/输出）记录在 `docs/operations/diagnostics-bundle.md` 与 PR。

### 9.3 Logger 16MiB×5 具体预算与测试（B9）
- 保留 `MAX_LOG_BYTES=16*1024*1024`、`MAX_LOG_SEGMENTS=5`（`logger.ts:87-89`）；不缩小、不改 P0-A 容量语义。
- 0.2.6 无启动同步全段重写：不新增 `registerExistingKnownKeys`/coordinator；现有 `onSecret` 继续 `registerSecretWithJournal`（冻结 active + 后台 scrub）；`event()` O(1) append；`recentLogs` 只读末段尾部 ≤1MiB/≤200 行。
- 新增 `apps/desktop/test/logger-budget-16m.test.ts`（5 段 ×16MiB 夹具，约 80MiB）冻结阈值：
  1. `Logger` 构造 + 首条 `log()`/`event()` 同步耗时 ≤50ms；启动/首屏前（`markFirstPaint` 前）0 次历史段全量 `readFileSync`/rewrite（fs spy 或等价注入；`schedulePrivacyRecovery` 在首屏后，`index.ts:586` 保持）；
  2. `recentLogs({limit:100})` 主线程耗时 ≤100ms，读取字节 ≤1MiB；
  3. 后台 scrub（已有 pending 触发 `flushPendingScrub`）单次同步片 max ≤100ms、yield 次数 >0、event-loop max lag ≤100ms（与 P1 `maintenance-cooperative`/`audit-maintenance-perf` 的 `<100ms` 阈值一致）；失败保留 pending+health，不 fail-open；
  4. `onSecret` 调用 `registerSecretWithJournal` 返回 pending 且不触发历史段同步重写（同步片 ≤100ms）；
  5. 旧包存在性能基线（item 380）：记录 5 段日志/旧更新包夹具下 `scanPending`/`checkForUpdate` 耗时，不设回归门槛但写入报告供后续缓存优化。

---

## 10. 实施提交顺序与分批合入边界

1. **commit 0（本任务，仅文档）**：`docs/design/diagnostics/2026-12-31-0-2-6-implementation-plan-v2.md`（保留 v1；不 push/PR）。
2. **W0 item 380（独立）**：`local-artifacts.ts` + `local-artifacts.test.ts`（修正 fixture）+ 新 startup 集成测试；回归 `apps/desktop/test/update/**` / `update-*.test.ts` / `update-bootstrap.test.ts`。
3. **W1 372 共享纯模块 + 只读 loader**：`shared/diagnostics/*`、`diagnostics/registry-readonly.ts`；测试 registry 五分支/audit legacy/无写盘/mtime 不变。可先单独合入（不改行为）。
4. **W2 371 C-11**：`problem-identity.ts:190-195` + golden（import W1，不修改 W1）；测试 `problem-identity.test.ts` + 凭据 golden；依赖 W1 已合入。
5. **W3 372 Logger 增量 + error.recorded**：`logger.ts`（`scrubCredentials` 5 形状/`event()`/`SCHEMA_KEYS`/统一 `sessionMatches` + pending 拦截/`privacyHealth`/`recentLogs` DTO/`exportRange`）、`main/index.ts`/`runtime.ts` sink 注册；测试 `logger-event-typed`、`logger-budget-16m`、既有 logger/恢复/隐私全绿。
6. **W4 只读 DB/snapshot/health + worker gate**：`diagnostics/{error-store-readonly,audit-readonly,diagnostics-snapshot}.ts`；先 gate spike 记录 A/B/C；测试真实类型 fixture、errors 字节不变、audit 策略 A/B、health 聚合既有 memory 失败状态、payload 无路径/自由文本。**gate 未通过前不展开 worker 业务实现**。
7. **W5 Worker/bundle/verify/writer/export service**：`diagnostics-worker*`、`bundle-builder`、`bundle-writer`、`diagnostics-export-service`、`export-history`、`trace-context`、`scripts/diagnostics/*`、根 `package.json`/`pnpm-lock.yaml`（yauzl）、`build-main.mjs` worker entry；测试 §8 #16-18/27 + 崩溃注入 + 性能预算 + `p1-build-packaging`/`p1-dependency-matrix` 适配。
8. **W6 IPC 拆分融合 + preload + UI + E2E**：`ipc/diagnostics.ts`、`ipc/index.ts` 顺序、`ipc/app.ts` 删旧、snapshot fixture/test 174、`preload/api.ts`/`api-types.ts`、`ErrorCenter.tsx`/`ErrorNotice.tsx`/`Shell.tsx`/`App.tsx`/`SettingsView.tsx`/`UpdateDialog.tsx`/`SettingsUpdatePane.tsx`（仅入口/常驻错误，不改 update 状态机）、`SettingsView` 新 `RecentLogRow` 渲染；同步 `preload-api.test.ts`/`settings-redesign.test.tsx`/`settings.test.tsx`/`settings-view.test.tsx`/`audit-export.test.ts`/`runtime-provision.test.ts`；E2E 隔离。旧 diagnostics 删除与 UI 迁移同批，不能先删后迁。
9. **W7 文档/最终验收/P0b 遗留**：`docs/operations/diagnostics-bundle.md`、gate/验收报告、§11 后续登记清单；全量 8 shard、typecheck/lint/build、E2E、构建机 `pnpm dist` + 测试机/生产安装 smoke。

**合入规则**：每批独立 commit/审核；W1 先合、W2 依赖 W1、W3 不改现有日志语义、W4 gate 未过不写 worker 业务、W6 旧 diagnostics 删除与 UI 同批；不把 item 380 与 372 混批。

---

## 11. 决策结论：0.2.6 不做/登记后续（不阻塞实施）

> 以下项已按「0.2.6 最小安全范围」移出 0.2.6，不作为实施阻断；记录设计/文档/PR 后续清单，待 owner 后续另行拍板。

1. **P0b（登记 0.2.7/后续）**：平台/更新/审批/知识清扫完整 typed 事件生命周期、后台 operation trace 全量、renderer error-boundary、导出历史增强、独立查看器/命令面板；0.2.6 只保留最小 `error.recorded` + 关键失败链路 trace（chat/doc parse/bid import/export 按需最小事件），完整事件留 P0b。理由：不阻塞 owner 四条口径，且避免触碰刚经 perf/R1 重构的 update/platform/audit 高风险链路。
2. **C-10 ChatSession 回填/恢复（登记后续，需 owner 批准共享存储）**：0.2.6 不做；现有 `registerRedactions`/`privacyDelete`/`pi_session_file_raw` 语义保持；未来按 §5.11A 真实列/call sites/主键 raw 保持实现。
3. **C-17 Memory truth 重写（登记后续，需 owner 批准共享存储）**：0.2.6 不做；现有 `redactTexts`/`MemoryService` 明文 `privacy-pending`/truth-batch 顺序保持；健康门只读检查既有 memory 失败状态阻断导出；未来按 §5.11B 真实路径/授权顺序实现。
4. **provider/RAG 启动枚举 + coordinator journal + Logger hash-only apply（登记后续，需 owner 批准/决策）**：0.2.6 不纳入，不带“可选 coordinator”fail-open 口径；保留既有 `PlatformLlm onSecret` 与 `setKey`/`setKnowledgeToken` 语义；文档记录残余风险（升级前/现有 provider/RAG key 可能残留在旧本地日志/错误，诊断导出投影会做凭据形状 scrub；0.2.6 不声称跨 store coordinator fail-closed；该残余风险需 owner 后续书面接受/另行拍板，本项登记后续、不阻塞 0.2.6 实施）；未来按 §5.11C coordinator 必需规则实现。
5. **item 380 长期旧包保留/过期/容量策略（登记后续，owner 决策）**：0.2.6 不改 `pruneRetainedDetailed`；文档说明正常安装成功后既有保留策略可静默清理旧 pending 包；长期保留/过期告警语义/旧包 SHA-512 缓存优化留后续。
6. **audit 策略 B `createReadOnlySnapshot`（contingency，需批准共享包）**：0.2.6 默认策略 A；仅当 W4 gate 在 Windows packaged + 并发写入实测 A 不可用时提出，未获批准则该平台路径降级 `DIAG_SOURCE_UNAVAILABLE` 可重试并记录，不阻塞其他平台/功能。
7. **「关于账号」多入口最终形态（0.2.6 先按最小三处实现，最终是否合并由 owner 后续决定，不阻塞）**：本计划按 owner 口径在**账号抽屉放更显眼主入口**（「遇到问题？→反馈问题」+ 副文案），设置→关于放「反馈与支持」卡片，设置→账号与平台保留次级卡片；两身份分支均渲染；后续 owner 若要求单入口可裁剪。
8. **ErrorNotice 自动消失（0.2.6 已按不自动消失实现，无需 owner 阻塞）**：失败/常驻错误区按 `role="alert"`、不自动消失、可关闭；toast 仍保持既存 5s 行为；若 owner 后续偏好其他时长另改。
9. **未来扩展点（仅留类型/接口位置，不实现）**：`DiagnosticsSnapshot.health.privacyRecoveryCodes` 保留 `register` 枚举；`shared/diagnostics/types.ts` 保留 `hideFileNames`/会话选择字段扩展空间；`ipc/diagnostics.ts` 独立文件便于后续 P0b 增加 `recentLogs` 之外通道；`Logger` 事件 schema 白名单可增字段但不改旧行投影。

**架构已裁定项（不再列为待拍板）**：Logger 保留 16MiB×5 + 后台/首屏后预算（B9/§9.3）；C-14 复用 RedactionSnapshot/scrub-state + 只读 loader不写 tombstone（B1）；ErrorStore 接受 `${db}.scrub` 现状不加 v2.4 alias/双写；item 380 scan 路径整体跳过 expiresAt/sequence/nonce/version（install 保持严格）；IPC 174 通道命名/顺序与旧 diagnostics 删除；yauzl 根 devDependency 不进 asar；worker gate 先执行并记录 fallback。

---

## 12. 证据/行号校正（相对 v1）

- `electron-builder.config.mjs` extraResources 实际 `:41-62` 共 12 项（windows-sandbox、agents、portable-git、document-parse 四项、tools 三项、watchdog）。
- `error-store.ts` 构造器 `:174-199`；`listReadOnly` `:431-449`；`listFingerprintsReadOnly` `:450-455`；scrub getter `:638-669`。
- `update-bootstrap.ts` verify-failed 镜像 `:81-124`。
- `memory/store.ts:redactTexts` `:1524-1550`；`allScopeFiles` `:650-705`；`trustedProjectRefs/Files` `:1625-1645`；episodes/extraction 显式读取 `:1689-1714,1768-1799`；`memory/service.ts` 构造 `:121-150`、`privacyUnavailableWarnings` `:157-162`、`recoverTruthBatch` `:127-130`。
- `logger.ts:SCHEMA_KEYS` 10 键 `:40-44`；`transformLines` 仅 ctx.sessionId `:436-443`；`scrubSegmentAsync` 仅 ctx.sessionId `:1161-1169`；`log()` pending 仅 ctx.sessionId `:833-837`；`applyBackfillSync` `:460-476`；`registerSecretWithJournal` `:935-993`；`hasBlockingPrivacyCorruption` `:1408`；`hasPendingScrub` `:1417`。
- `chat-session-store.ts` 真实列 `:52-80`，旧库 drop `title`/`shell` `:79-85`；`registerRedactions` `:328-332`；`privacyDelete` `:334-363`。
- `truth-batch.ts` 文件路径 `.truth-batch-journal.json`/`.truth-write-block.json` `:56-64`。
- `diagnostics-snapshot`：无独立 `getUpdateState` 导出，使用 `hasUpdateService()/getUpdateService().getState()` 或既有 IPC 状态；runtime 缓存来自 `getCachedRuntimeVerification(process.env)`（`ipc/app.ts:1006`）。
- 测试同步：`preload-api.test.ts:16-38`、`settings-redesign.test.tsx:33`、`settings.test.tsx:17`、`settings-view.test.tsx`、`audit-export.test.ts:61,75-77,117`、`runtime-provision.test.ts:290-?`。
