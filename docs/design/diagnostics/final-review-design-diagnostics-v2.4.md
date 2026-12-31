# Sparkii Desktop 诊断包设计 v2.4 最终架构复核报告（盲审）

- 复核对象：`C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/final-review-design-diag/notes/design-diagnostics-bundle-v2.4.md`
- 上轮复核报告（BLK-06 ~ BLK-09 原文）：`C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/review-design-diag-v23/notes/final-review-design-diagnostics-v2.3.md`
- 基线：`origin/main = 49c9d16fbe4d636a82f3746b3590db9a99439507`。本复核 worktree `HEAD = 49c9d16f`，`git status` 无源码改动。
- 主仓说明：`C:/Users/YDJ/Desktop/SparkiiDesktop-Pi` 当前 checkout 为 `2b4dc2e7`（`YueDJ/chore-bump-0.2.3`，不含 371 PR #247）；其 `origin/main` 为 `49c9d16f`。本报告所有源码/测试核对均以 **49c9d16f 的真实树**（当前复核 worktree，与 `origin/main` 同一提交）为准。
- 方式：只读静态核对 v2.4 设计、v2.3 复核报告、v2.1/v2.2 报告，以及 49c9d16f 真实源码/测试；**未修改任何源码/设计稿/主仓库文件；未运行会改写仓库的测试/构建；未 commit/push/merge/rebase；未删除任何文件**。仅新增本报告（不提交）。

---

## 0. 结论摘要

**结论：通过（BLOCK = 0）。** 上轮 4 个阻塞项 **BLK-06 ~ BLK-09 在 v2.4 均已按小节/机制/证据真闭合**，不是假闭合：

1. **BLK-06（Logger hash-only apply + coordinator→Logger 恢复时序/API/测试）**：v2.4 在 §1.4 C-16、§2.6、§3.1 为 `Logger` 新增 `applyRedactionPatterns(set: PatternSet): void`（无明文、`op:'applyPatternSet'` journal、全段 copy-bak→tmp→rename 重写与 `outputPreservesSecret` 验证、失败 `rewriteFailClosed`/保留 journal、无日志/目录兼容、幂等）；`privacy-coordinator.recoverRegisterJournal()` 明确「先 `recoverLogs()` 再 `applyRedactionPatterns(expectedSet)`」，Logger 验证通过才标 done/删 coordinator journal；启动顺序按真实构造（Logger 在 `index.ts:265` 先构造，coordinator recover 在 store 构造之后）给出；§13.2/§2.6 测试矩阵含「coordinator journal 写后、Logger journal 写前崩溃，旧日志含任意非凭据形状秘密 → hash-only 重写或双 journal failClosed，绝不清 journal 放行」。闭合。
2. **BLK-07（MemoryStore C-17 truth 文件全量重写/pending/身份 fence/磁盘字节测试）**：v2.4 新增 C-17：`MemoryStore.applyRedactionPatterns(PatternSet)` + `<memoryDir>/.redaction-pending.json`（expectedPatternSet，无明文）→ `recoverTruthBatch` → `allScopeFiles`/`readTruthFilesVerified` 身份 fence → PatternSet 脱敏 entries/episodes/proposals/states → `commitTruthBatch` 批量提交 → SQLite/FTS 同步+`compact()` → 验证磁盘/DB 无 pattern 后删 pending；失败保留 pending+failClosed；`redactTexts` 复用该路径；MemoryService 既有明文 `privacy-pending` 仍为唯一删除恢复源；§13.3/§2.6 新增 `memory/user.json`、`memory/agents/*.json`、`episodes.jsonl`、`memory.db` 磁盘字节与 truth-batch 中断恢复测试。机制真实可实施（路径/注册表措辞偏差见非阻塞 1/2，不构成 fail-open）。闭合。
3. **BLK-08（§16 实施顺序与 372 前置模块依赖）**：§16 已重排为 **step1 冻结契约/owner 批准 → step2 372 前置共享纯模块 PR（C-14 `privacy-redactions.ts` + `shared/diagnostics/privacy-rules.mjs` + `schema.mjs` 常量/类型）合入 main → step3 371 owner C-09/C-11（只 import step2、不改 372 文件）→ step4 372 C-10/C-15/C-16/C-17（Audit/ChatSession/Memory truth/Logger v2/coordinator）→ step5+**；依赖图明确「C-09/C-11 验收只能在 step2 合入后执行」，且文件所有权无重叠（371：`problem-identity.ts`/`error-store.ts` 等；372：`privacy-redactions.ts`/`logger.ts`/`audit.ts`/`chat-session-store.ts`/`memory/*`/coordinator/runtime/index）。闭合。
4. **BLK-09（Logger v2 typed event/轮转/raw 行 schema/旧 log 投影/parity fixture）**：v2.4 明确校正「main 49c9d16f `logger.ts`（233 行）无 `event()`/typed 行/轮转，全部为 372 新增 C-16」；§3.1 冻结 `Logger.event(name, fields)` 签名、同步写盘、字段白名单、raw typed 行 `{v:1,ts,kind:'diag',level,component,event,...}`（无 `msg/ctx`）、`SCHEMA_KEYS` 扩展、2MiB×5 轮转段名/保留/超限占位；§6.1/§6.3 冻结旧 `Logger.log` `{ts,level,msg,ctx}` 投影为 `{v:1,ts,kind:'log',level,component:'unknown',event:'legacy.unclassified'}`、`msg/ctx` 永不输出、仅白名单 ctx 字段可提升、坏行计数；§13 要求 typed/旧 log/坏行 parity fixture。闭合。

**BLK-01 ~ BLK-36 未发现原则性倒退；§6 非阻塞 1-17 已逐条吸收，未引入新的阻塞性矛盾。** 真实 main 49c9d16f 的接口/字段/路径/构建事实绝大多数核对准确；发现若干**非阻塞**证据/措辞/覆盖范围偏差（§5 全部列出），不影响架构成立，但建议实施前/实施中顺手修正。

---

## 1. BLK-06 ~ BLK-09 逐条真闭合核验

### 1.1 BLK-06：Logger hash-only apply 与 coordinator→Logger 崩溃恢复

| 检查点 | v2.4 位置与机制 | 对照 main 49c9d16f 证据 | 判定 |
|---|---|---|---|
| Logger hash-only API | §1.4 C-16（设计 L124）、§2.6（L205-206）、§3.1（L225-229）：`Logger.applyRedactionPatterns(set: PatternSet): void`，与 `registerSecret`/`redactSession` 共用 journal/重写引擎，op `'applyPatternSet'`；③ merge/verify registry → ④ 写/复用 `logs/.rewrite-journal.json`（v3，含 expectedPatternSet + segments，无明文）→ ⑤ copy bak→tmp→rename 全保留段重写（`redactLine`）+ `outputPreservesSecret` 验证 → ⑥ 全部通过才删 journal/`.bak`；失败保留 journal + `rewriteFailClosed`；幂等/无日志兼容/目录不可读时 failClosed | main `logger.ts` 仅 `log/export/registerSecret/redactSession/redactMemoryPromptLogs`（`:149-233`），确无任何接受 PatternSet 的 hash-only 入口；`privacy-redactions.ts:114-146` 的 `register` 只接受明文，v2.4 将其纳入 372 新增 API 是必要且正确的 | **闭合** |
| Coordinator 恢复时序 | §2.6（L205-206）：非记忆秘密先 `buildPatternSet` → 写 `dataDir/privacy-register-journal.json`（无明文，expectedPatternSet+keyRef+steps）→ 逐 store `mergePatternSet`+`applyRedactionPatterns` → 每步标 done → 全成功才删 journal；`recoverRegisterJournal()` 对 Logger：若 `.rewrite-journal.json` 存在先 `recoverLogs()`，再 `applyRedactionPatterns(expectedSet)`（幂等），Logger 验证通过才标 done/删 coordinator journal；失败保留双 journal + `privacyRecoveryFailed` | 真实启动顺序：`index.ts:265` 先 `new Logger`；`runtime.ts:294-302` 构造 audit/gate/chatSessions/errors/MemoryService；coordinator 可在 runtime 装配后、export 前执行。v2.4 §2.6 已按此真实顺序写为 ① Logger 构造 `recoverLogs()` → ② store 自恢复（MemoryService 内 MemoryStore）→ ③ coordinator recover（含 Logger hash-only apply）→ ④ export gate | **闭合** |
| 测试证据 | §13.2（L642）、§2.6 测试③（L208）、§13.3（L643）：coordinator journal 写后/Logger journal 写前崩溃、旧日志含非凭据形状已登记秘密 → 重启后 hash-only 重写/验证或双 journal failClosed，绝不清 coordinator journal 放行；并覆盖 registry 写前/写失败 ENOSPC/EACCES、部分段替换、`redactSession` 目标删除重放 | 现有 `logger.ts:171-198` 确实只有先 register 再 rewrite（无 pending/journal、无 hash-only apply）；现有 `logger.test.ts:152-159` 目录非抛测试、`:544-568` registerSecret 回填测试由设计保留兼容 | **闭合** |

> 非阻塞注意：C-16 `applyRedactionPatterns` 的步骤 ③（merge registry）在 ④（写 journal）之前，与 BLK-01「journal 先于 registry」原则顺序相反；生产路径由 coordinator journal 兜底且 registry 只增不减，不会 fail-open，但建议改为 journal 先写或用 `set` 先写 journal，见 §5 非阻塞 3。

### 1.2 BLK-07：MemoryStore C-17 truth 文件全量重写/pending/身份 fence/磁盘字节测试

| 检查点 | v2.4 位置与机制 | 对照 main 49c9d16f 证据 | 判定 |
|---|---|---|---|
| truth 文件覆盖 | §1.4 C-17（L125）、§2.6（L203）、§11.1（L590）、§16 step4（L758）：`MemoryStore.applyRedactionPatterns(set)` 与 `<memoryDir>/.redaction-pending.json`；① 写 pending（expectedPatternSet）→ merge/verify memory registry；② `recoverTruthBatch` 完成遗留 truth-batch；③ `allScopeFiles`/`readTruthFilesVerified`/身份 fence 读取全部 truth 文件（user/agents/projects/episodes.jsonl/episode-proposals/extraction-state）；④ PatternSet 脱敏 entries（等价 `redactEntryForPrivacy`：text/source.excerpt/pendingOp 等）与 episodes/states/proposals；⑤ `commitTruthBatch` 批量原子提交（身份 fence/truth-batch journal，不直接写文件）；⑥ SQLite `memories`/`episodes`/FTS 同步脱敏+`compact()`；⑦ 验证磁盘 truth 与 DB 字节无 pattern 后删 pending；失败保留 pending+failClosed；`redactTexts` 复用该路径；构造时 pending 恢复（在 `recoverTruthBatch` 后） | `memory/store.ts:1524-1550` 现有 `redactTexts` 确只改 SQLite（memories/episodes/FTS/compact），**不改任何 truth 文件**；`memory/store.ts:650-705` `allScopeFiles` 实际覆盖 user/agents/已注册及可恢复 project memory 文件/episode-proposals；`memory/store.ts:1717-1809` `deleteMemoryEntriesBySession` 是既有 truth 重写范式：`readTruthFilesVerified`+`commitTruthBatch`，并额外用 `episodesFile`/`extractionStateFile` 处理 `episodes.jsonl`/`extraction-state.json`（`memory/store.ts:1705-1706,1768-1769`）；`memory/store.ts:832-845` `recoverableProjectWorkspaces()` 可发现 DB 中可恢复工作区；`truth-batch.ts:140-165` `validateTarget` 明确允许 user/agents/projects/episodes/extraction-state/proposals/project memory，且需要 `projectFiles` 授权未注册工作区 | **闭合**（文件路径/发现方式需按 §5 非阻塞 1/2 校正） |
| pending/单一恢复源 | §2.6（L198-204）：记忆/会话隐私删除唯一恢复源仍是既有 `memory/privacy-pending/<sha256(sessionId)>.json`（明文 texts 例外，0600/身份 fence/零写删除），不新增同构 pending；store pending 仅负责脱敏登记/重放，不负责删除目标；`privacy-register-journal.json` 仅非记忆秘密 | `memory/service.ts:1134-1224` 既有 `loadPendingPrivacyJournals`/`persistPendingPrivacy`/`clearPendingPrivacy` 真实格式 `{version:1,sessionId,texts,memoryIds,workspacePaths}`；`:125-147` 构造顺序；`:1277-1296` sink（gate/audit/errors/chat/logger）；`memory-r8-regression.test.ts:536-544` 明文 pending 断言真实（秘密断言在 `:544`，设计引 `:543` 为行号偏差，非阻塞） | **闭合** |
| 测试证据 | §13.3（L643）、§2.6 测试④⑤⑥（L208）：provider/RAG/platform 秘密与隐私删除后 `memory/user.json`、`memory/agents/*.json`、`projects/*.json`、`episodes.jsonl`、`memory.db`（只读重开）无 secret；重启/reconcile/重建索引仍无；truth-batch/pending 中途崩溃恢复；memory pending + store pending + register journal 共存/单方崩溃；新增 journal/pending/registry 全文件无明文（仅既有 memory privacy-pending 例外） | 与真实 truth 结构基本对齐；注意实际 project truth 是 `<workspace>/.sparkii/memory.json`、注册表是 `memory/projects.json`（设计写 `projects/*.json`，见非阻塞 1），且 `allScopeFiles` 不含 episodes/extraction-state（需显式读），但设计 C-17 已列出这些文件并要求 `commitTruthBatch`，机制可实施 | **闭合** |

### 1.3 BLK-08：§16 实施顺序/所有权/模块依赖

| 检查点 | v2.4 位置与机制 | 对照 main 49c9d16f 证据 | 判定 |
|---|---|---|---|
| step2 前置共享纯模块 | §16 step2（L748-752）、§1.4 硬约束（L132-137）、§11.1（L588）：372 先合 `apps/desktop/electron/main/privacy-redactions.ts`（C-14 全部 PatternSet/build/merge/register/openReadOnly/loadPatternSet/loadAuditPatternSet/union/public matches/head-tail）、`apps/desktop/shared/diagnostics/privacy-rules.mjs`（5 credential shapes/path 规则常量）、`schema.mjs` 常量+`.d.mts`/`types.ts`；验收 TS typecheck + PatternSet 变体/register/audit variants/openReadOnly/loadAuditPatternSet/凭据 fixture；不改 371 核心/共享存储 | main `apps/desktop/shared/` 目前无 `diagnostics/`（新增合理）；`tsconfig.electron.json` rootDir `../..`、moduleResolution Bundler、可解析 `apps/desktop/shared/...` 及 `.d.mts`；esbuild `build-main.mjs` 可打包 `.mjs`；C-14 新增的 `loadAuditPatternSet` 可读 `audit_redactions`/`audit_redaction_characters`（audit 表已存在 `audit.ts:72-73`）；不依赖 371 改动 | **闭合** |
| step3 371 owner C-09/C-11 | §16 step3（L753-755）、§1.4 所有权（L133-134）：C-09 `ErrorStore` 仅 import step2 的 `privacy-redactions.ts`；C-11 `problem-identity.ts` 仅 import step2 的 `privacy-rules.mjs` 常量；禁止 371 修改 `privacy-redactions.ts`/`privacy-rules.mjs`；C-09/C-11 验收只在 step2 合入后执行 | 真实 `error-store.ts` 已 import `PrivacyRedactions`；`problem-identity.ts:190-196` 的 `CREDENTIAL_PATTERNS` 确缺裸 `sk-`，golden 无裸 sk- case；现有 371 测试 `problem-identity.test.ts`/`error-store-v2.test.ts`/`error-store.test.ts` 在 step3 可独立验收（parity 与 Logger 的 5 形状需等 step4，见非阻塞 11） | **闭合** |
| step4 372 共享存储/Logger/Memory/coordinator | §16 step4（L756-760）、§11.1（L589-592）：`logger.ts` C-16、`audit.ts` C-10/C-15、`chat-session-store.ts`、`memory/store.ts` C-17、`memory/service.ts`、新 `privacy-coordinator.ts`、`privacy-store-adapters.ts`、`runtime.ts`、`index.ts`；所有权无文件与 step3 重叠；owner 批准共享存储修改为前置条件 | 所有列出文件真实存在或为明确新增；`runtime.ts:294-318` 真实构造 audit/gate/chat/errors/MemoryService；`runtime.ts:499-508` 现 onSecret 只做 logger/audit/errors/chat best-effort；`keyStore.setKey`/`knowledgeSecrets` 在 `runtime.ts:195-246`；`settings.ts:104-105,183-194` keyring 命名真实；`provider-catalog.ts:3-21` 18 个 builtin、`:30` reserved 真实 | **闭合** |
| 依赖图/可执行性 | §16 依赖图（L744）硬序：step1 → step2 合入 main → step3 371（仅 import step2）→ step4 372 存储/Logger/coordinator → step5 snapshot/readonly/health → step6 worker gate → step7 builder/verify/writer → step8 previewToken/UI/E2E → step9 trace/API/sink → step10 验收 | 无循环依赖；step5 依赖 step4 的 store health/registry adapter 与 step2 `loadAuditPatternSet`；step7 依赖 step2 schema/privacy-rules 与 step4 Logger raw 格式；step9 sink 依赖 step4 `Logger.event`；均顺 | **闭合** |

### 1.4 BLK-09：Logger v2 typed event/轮转/raw schema/旧 log 投影/parity

| 检查点 | v2.4 位置与机制 | 对照 main 49c9d16f 证据 | 判定 |
|---|---|---|---|
| 事实校正 | 文档头事实校正（L6）、§1.2（L97）、§1.4 C-16（L124）、§3.1（L217）：明确 main `logger.ts`（233 行）无 `event()`/typed 行/轮转，只有 `log(205-224)`/`export(226-233)`/`registerSecret(171-182)`/`redactSession(183-198)`/`redactMemoryPromptLogs(157-170)`；Logger v2 全部为 372 新增 | 逐行核对 `apps/desktop/electron/main/logger.ts`（233 行）完全一致：无 `event`、无段文件、只写 `{ts,level,msg,ctx}`（`:208-225`），`rewrite` 只写 active 临时文件（`:149-155`） | **闭合** |
| typed raw 行 schema | §3.1（L219-224）、§6.1（L?? raw/旧 log 冻结段）：`Logger.event(name, fields)`（`name` 正则、fields 白名单/ID 正则/枚举/数值/attrs），raw 行 `{v:1,ts,kind:'diag',level,component,event,phase?,outcome?,traceId?,sessionId?,profileId?,agentId?,taskId?,actionId?,requestId?,errorCode?,problemCode?,fingerprint?,durationMs?,count?,attrs?}`，无 `msg/ctx`；`SCHEMA_KEYS` 扩展；2MiB×5 轮转段命名 `sparkii.log.jsonl`+`.1..4`、7d 清理、超 64KiB 占位、`event()` 同步写盘/异常不阻断；`error.recorded` 顶层字段可供 worker 解析 | 与 main 现有 `SCHEMA_KEYS`（`logger.ts:8-12`）、`log` 行结构、`logger.test.ts:152-159` 目录兼容、`:544-568` 平台 secret 测试、`:26-70` redactSession/R8 行为兼容；`error.recorded` 所需 `RecordedError`/meta 字段真实（`error-store.ts:76,129-136,435-509`） | **闭合** |
| 旧 log 投影 + parity | §6.1 旧 `Logger.log` `{ts,level,msg,ctx}` → `{v:1,ts,kind:'log',level,component:'unknown',event:'legacy.unclassified'}`；`msg/ctx` 永不输出；仅 ctx 中匹配 ID 正则的 `sessionId/profileId/agentId/taskId/actionId/requestId`、匹配 `ERROR_CODE_RE` 的 `errorCode`、有限非负整数 `durationMs/count` 可提升；缺/坏 ts、坏 JSON、超长、非法字段计入 `sourcesDegraded:{source:'logs',code:'LOG_LINE_MALFORMED'|'LOG_LINES_SKIPPED'}`；§13 要求新 typed `error.recorded`/普通 typed/旧行/坏行 parity fixture，verify 不接受 `events.jsonl` 出现 `msg/ctx` | main `Logger.log` 行确为 `{ts,date,level,...entry,ctx}`（`:208-225`）；旧测试夹具中存在无 `ts` 的旧行（`logger.test.ts:366-367` 等），按规则应计 malformed/skip，且这些是 logger 自测夹具不是导出夹具，无冲突 | **闭合** |

---

## 2. BLK-01 ~ BLK-36 不倒退与 §6 非阻塞吸收核对

### 2.1 BLK-01 ~ BLK-21（保持）

| BLK | v2.4 位置/核对 |
|---|---|
| 01 会话正文/文件名 P0 | §5/§9/§13：默认 OFF、1-5 手选、投影白名单、keepFileNames 仅会话正文；未倒退 |
| 02 fingerprint 无 stackTop/alias | §2.1 沿用 371 canonical；C-11 仅补裸 `sk-`；未倒退 |
| 03 12/16 hex/不落列 | §2.1/§2.5；未倒退 |
| 04 与 371 单一身份/迁移 | §1/§2/§1.4：371 唯一 owner；C-09/C-11 归 371、C-10/C-14/C-15/C-16/C-17 归 372；未倒退 |
| 05 redactTexts 全列 | §2.6/C-09/C-17：pending expectedPatternSet+全列/truth 重写+验证+failClosed；未倒退 |
| 06 导出不写库 | §2.5/§8：errors.db 严格只读；audit WAL A/B；不构造 ErrorStore；未倒退 |
| 07 入口唯一/乐观合并/generic runtime_error | §2.3/§4：`recordError/recordErrorSafe/onErrorRecorded`、`meta.sessionId`、空/非法 trace 处理；未倒退 |
| 08 编号覆盖/常驻错误 | §4.3：ErrorNotice/入口/复制失败/常驻导出失败/5s toast 保留；未倒退 |
| 09 隐私性能 | §3.3/§13.11：head/tail 预筛、只读并集、预算实测；未倒退 |
| 10 路径/短用户名/固定文件名 | §6.1/§9：共享 path-fold/privacy-rules 单源、语义域；未倒退 |
| 11 模板 tokenizer | §2.4/§3.2：与 `problem-identity.ts:201-265`、`error-store-migrations.ts:172-188` 实际 token 对齐；未倒退 |
| 12 会话投影安全/夹具 | §9/§13：realpath/lstat/fstat/O_NOFOLLOW、稳定截断、合法末行保留、缺失语义；未倒退 |
| 13 diagnostics adapter 真实字段 | §7：main snapshot DTO + 真实枚举；audit `decision:'executed'`→other、真实 actor→other、`environment` 来源已列；未倒退 |
| 14 旧 diagnostics/E2E 门禁 | §11/§12：删 `ipc.ts:6682`、preload `api-types.ts:1080`/`api.ts:175`、`SettingsView.tsx:94,581` 迁移；`SPARKII_E2E_*` 三处调用点 `ipc.ts:5396,5836-5838`/`export-path.ts:11` 全部 `!app.isPackaged`；未倒退 |
| 15 schema/裁剪 | §6：token/字节预算/窗口聚合/单行/kind/seq/sha 闭合；未倒退 |
| 16 Writer/Windows/路径 | §10：journal 先写、copy bak、恢复、staging 即时清理；未倒退 |
| 17 审计摘要 512 | §10.8 `compactJson` ≤500 + 容错解析；未倒退 |
| 18 ZIP 解析安全 | §6.5 `yauzl` 白名单/拒绝目录/zip bomb/CRC/主版本；未倒退 |
| 19 Logger 同步/顶层 session | §3.1 同步语义/R8/顶层 sessionId/journal 恢复；未倒退（BLK-09 补全契约） |
| 20 trace/API/Pi | §2.3/§4/§6.4 RequestMeta 末参/Pi envelope/trace/recordErrorSafe/sink；未倒退 |
| 21 主进程阻塞/worker | §11 gate+常驻 worker/取消/fallback+§11.2 六步；未倒退 |

### 2.2 BLK-22 ~ BLK-36（保持闭合）

| BLK | v2.4 结论/位置 |
|---|---|
| 22 371 双 owner/路径相反 | 闭合：§1/§2/§14/§16 371 唯一 owner；C 表补丁化；无文件双 owner |
| 23 迁移算法/storm/canonical | 闭合：§2.1/§2.2/§2.4 按 `error-store-migrations.ts`/`problem-identity.ts` 实际 |
| 24 upsert/Component/source/listPage/append/recordError | 闭合：§1.3/§2.2/§2.3/§4；`nextOffset`/三段 source/append 自动身份/meta sink |
| 25 迁移 schema parity/append | 闭合：§2.2；371 现有 `error-store-v2.test.ts` 覆盖 |
| 26 只读导出不写库/listPage prune | 闭合：§2.5/§8；`error-store.ts:310-363` 纯 SELECT 实际存在 |
| 27 resolve 全库作用域/跨安装/正则 | 闭合：§2.1/§2.5；`problem-identity.ts` 12/16 规则实际 |
| 28 listPage 必需/500 徽标 | 闭合：§2.3/§4.2/§13；`ErrorPage.nextOffset` 仍可选需按设计改必需（非阻塞 11/旧项） |
| 29 Logger 全段重写崩溃恢复 | 闭合（含 BLK-01+BLK-06）：§3.1 journal v3/expectedPatternSet/删除目标/恢复/failClosed/hash-only apply |
| 30 会话 >5MiB 稳定截断 | 闭合：§9；`chat-session-store.ts:311-325`、`runtime.ts:325-333` 真实 |
| 31 裁剪确定性/manifest/traceIds | 闭合（含 BLK-05）：§2.4/§6 全部算法/计数/summary/重建 zip |
| 32 request.window 可绕过 range | 闭合：§5.2 token.window 固定/状态机/失败回 unused |
| 33 Windows 崩溃丢目标/staging | 闭合：§10 journal 先写+copy bak+恢复/孤儿 bak+marker 死 pid 即时清理 |
| 34 verify/builder 规则双实现 | 闭合：§3.2/§3.3/§6.1/§6.5 共享 `.mjs`、token/凭据/PatternSet/audit-legacy adapter、JSZip/verify parity |
| 35 adapter 不存在字段/audit 自由文本 | 闭合：§7 main snapshot DTO+真实枚举；`decision:'executed'`→other 等实际存在 |
| 36 Worker 生命周期/native/asar | 闭合（P0a 前必须执行 §11.2 gate）：§11.2 六步具体，build-main 实际路径/cwd 已校正 |

### 2.3 §6 非阻塞 1-17 吸收核对（无新矛盾）

- 1 C-10 拆分：C-10 不再要求 MemoryService 同构 pending；§2.6 明确既有明文 `privacy-pending` 唯一删除恢复源，MemoryService 仅 sink/health 适配 —— 吸收。
- 2 启动顺序：§2.6 按 `index.ts:265` / `runtime.ts:294-318` 真实构造顺序重写 —— 吸收（`recoverTruthBatch` 位置细节见非阻塞 2）。
- 3 Audit rollback 兼容：§8.2/§2.6 明确 pending 不清只置 health/阻断诊断导出，同进程 append/query/exportJsonl 仍正常；对照 `packages/approval/test/audit.test.ts:95-125` 行为兼容 —— 吸收。
- 4 内置 provider key 枚举：§3.2 明确 `BUILTIN_PROVIDER_IDS`+`settings.providers`+`activeProviderId`+`RESERVED_KNOWLEDGE_PROVIDER_IDS`；实际 `provider-catalog.ts:3-21`（18 项）、`:30`、`settings.ts:104-105,183-194` 准确 —— 吸收。
- 5 Gate 无 registry：§2.6/§3.2/§11.1 移除 gate registry、明确委托 Audit/可 no-op、无 ChatStore —— 吸收。
- 6 Logger `scrubCredentials` 5 形状与 parity 按命中子串比较：§3.2/§13 已写 —— 吸收（正则边界小差异见非阻塞 9）。
- 7 summary omitted=0 不输出行、sourcesDegraded `source:code:count` 排序聚合：§6.3 已写 —— 吸收。
- 8 traceIds map 构建顺序前置：§6.3 构建顺序①已写，`lastTraceId` 回退 `traceIds[0]` —— 吸收。
- 9 `export-path.ts` 旧 3 参单测兼容：§11.1/§13/§16 已写；实际 `export-path.test.ts:7-11` 3 参调用真实 —— 吸收。
- 10 health 统一 `privacyRecoveryFailed/Codes`、不另设 `redactionRecoveryFailed`：§2.5/§7.1/§12 一致 —— 吸收。
- 11 preload 类型/旧 API 清理：§4.2/§11.1/§13 已写；实际 `api-types.ts:177-181` nextOffset 可选、`:1080` diagnostics、`:1124` appendError 无 sessionId 真实 —— 吸收。
- 12 旧 Logger.log 投影冻结：§6.1/§6.3 已写 —— 吸收。
- 13 行号修正：v2.4 多处已修正，但 `memory-r8-regression.test.ts:543` 实际秘密断言在 `:544`、`memory/service.ts:1576附近` 超出 1510 行文件长度（非阻塞 4）。
- 14 store pending 仅脱敏登记/重放、删除目标由 MemoryService 明文 pending：§2.6 已写 —— 吸收。
- 15 ErrorStore `redactionRecoveryFailed` 映射 `health.privacyRecoveryFailed/Codes`：§2.6/§7.1 已写 —— 吸收。
- 16 `openReadOnly`/`loadAuditPatternSet` 边界：§3.3 已写（0 patterns 无 tombstone 允许、有 patterns 缺 tombstone failClosed、非法 head/tail/version failClosed）—— 吸收。
- 17 MemoryService 构造 `loadPendingPrivacyJournals` → MemoryStore → 延后/幂等 `registerPendingPrivacySinks`/`resumePendingPrivacy`：§2.6/§11.1/§13 已写 —— 吸收（实际构造顺序差异/保留 recoverTruthBatch 见非阻塞 2）。

---

## 3. 对照 main 49c9d16f 的引用/接口/字段/路径真实性核对

### 3.1 已核对为真实/准确

- **371 共享核心**：`problem-identity.ts`（335 行）导出 `Component`/`normalizeMessageTemplate`/`problemIdentity`/`problemCodeOf`/`resolveProblemCodes`/`fingerprintOf`/`normalizeErrorCode`/`resolveSourceIdentity`/`SOURCE_IDENTITY`/`PROBLEM_CODE_RE`/`ERROR_CODE_RE`/`PROBLEM_TEMPLATE_MAX_LENGTH=512`/`PROBLEM_CODE_BASE_LENGTH=12`/`PROBLEM_CODE_COLLISION_LENGTH=16` 真实；`CREDENTIAL_PATTERNS`（`:190-196`）确缺裸 `sk-`；`error-store.ts`（555 行）`ErrorPage.nextOffset`、`recordError` 重载、`recordErrorSafe`、`onErrorRecorded`/`setErrorRecordedSink`/`createErrorRecorder`、`redactTexts` 均真实；`error-recorder.ts` 为 re-export。
- **Logger/隐私**：`logger.ts` 233 行，方法位置/无 `event()`/无轮转与设计一致（`rewrite:149-155`、`redactMemoryPromptLogs:157-169`、`registerSecret:171-181`、`redactSession:183-198`、`log:208-225`、`export:226-232`；`scrubCredentials` 实为 `:58-64`，设计 §17 写 60-64 略有偏差）；`privacy-redactions.ts` 217 行，`register` variants/字符 sha256/`matches` private（`:154`）与设计一致；registry 链 `logger.ts:22`、`error-store.ts`、`chat-session-store.ts:54`、`audit.ts:270`、`memory/store.ts:295` 真实；`PrivacyRedactions` 构造器确有缺 `.initialized` 且 patterns>0 时 `ensureInitialized()` 写 tombstone（`:53-65,96`）。
- **Memory**：`memory/store.ts`（1809 行）`:1524-1550` `redactTexts` 只改 SQLite（memories/episodes/FTS/compact）证；`:1717-1809` `deleteMemoryEntriesBySession` 经 `readTruthFilesVerified`/`commitTruthBatch` 身份 fence 证；`:650-705` `allScopeFiles` 覆盖 user/agents/projects/proposals；`:832-845` `recoverableProjectWorkspaces`；`memory/service.ts`（1510 行）`:1134-1224` privacy-pending 读取/持久化/清理、`:1183` `persistPendingPrivacy`、`:1277-1296` sinks、`:948-980` `.privacy-write-block.json`/`privacyJournalFailure`、`:120-148` 构造顺序真实。注意：**实际 project truth 是 `<workspace>/.sparkii/memory.json`（`settings.ts:142-143`），项目注册表是 `memory/projects.json`（`settings.ts:14,126-128`），不是 `projects/*.json`；`allScopeFiles` 不包含 `episodes.jsonl`/`extraction-state.json`，现有 delete 路径是在 `deleteMemoryEntriesBySession`/`preflightDeleteBySession` 显式用 `episodesFile`/`extractionStateFile` 读取（`store.ts:1705-1706,1768-1769`）** —— 见非阻塞 1。
- **Audit**：`packages/approval/src/audit.ts`（962 行）`:270` registryFile=`${file}.privacy-redactions.json`、`:274` WAL、`:338-357` `loadRegistry` 只认 `{patterns,characters}`、`:360-381` `persistRegistry` 写 `{patterns,characters}`、`:72-73` `audit_redactions`/`audit_redaction_characters`、`:758-805` `redactTexts` 真实；`redactionVariants`（`:192-200`）与 `PrivacyRedactions.register` 变体公式一致。
- **平台/更新/安全/会话**：`platform-session.ts` `status()` 346-378、`diagnostics()` 400-408、`managedByPlatform()` 413-415、`reportCleanupFailure()` 1287-1299 真实；`api-types.ts:720` `PlatformStatusView` 实际 6 状态（`loggedOut|probing|live|degraded|expired|revoked`），设计 snapshot DTO 多列 `'unknown'` 作为兜底可接受；`update/types.ts:4-56` 11 个 `UpdatePhase`/`UpdateState` 字段真实；`security/types.ts:60-70` `ResourceScope` 8 项、`SecurityRisk` 3 项真实；`chat-session-store.ts:54,311-325,328-369` 真实；`packages/approval/test/audit.test.ts:95-125` rollback 测试真实。
- **构建/UI/E2E**：`apps/desktop/scripts/build-main.mjs` 实际路径、`:20` cwd=apps/desktop、entries/external；`apps/desktop/electron-builder.config.mjs:29-30` `files` 含 `dist-electron/**`、`asar:true`、无显式 `asarUnpack`；`apps/desktop/package.json` `jszip:3.10.1`、`better-sqlite3:^13.0.3`；根 `package.json` 无 `yauzl`（需新增 `yauzl@3.2.0`）；`export-path.ts:11` 无门禁、`export-path.test.ts:7-11` 3 参测试真实；E2E 实际 `contract-*` 用 `--user-data-dir`、`general.spec.ts:11`/`provider-settings.spec.ts:21` 仅 `SPARKII_DATA_DIR`、`pilot.spec.ts:24-26` 仅 env —— 设计 step8 要求全域隔离合理；`ipc.ts:6682` 旧 `sparkii:diagnostics`、`:7090-7093` `listErrors`/`listErrorsPage`/`appendError`、`api-types.ts:177-181,1080,1119-1124` 真实；`App.tsx:146-160` 旧 `listErrors`/fallback 真实；`ErrorCenter.tsx:531-537` 复制函数存在；`SettingsView.tsx:94,581` 旧 diagnostics 引用真实。

### 3.2 真实偏差（均非阻塞，见 §5）

1. `projects/*.json` 路径不存在；实际 project truth `<workspace>/.sparkii/memory.json` + 注册表 `memory/projects.json`。
2. `memory/service.ts` §17「1576附近」超出文件总行数 1510（实际 pending/write-block 在 `:920-980,1134-1235`）。
3. `memory-r8-regression.test.ts` 明文 pending 秘密断言在 `:544`（不是 `:543`）。
4. `memory/store.ts` `redactTexts` 实际结束 `:1550`（设计多处写 `:1553`）；`logger.ts` `scrubCredentials` 实际 `:58-64`（§17 写 `60-64`）。
5. §1.2 说 truth 文件重写「只在 `deleteMemoryEntriesBySession`」，实际普通写/替换/归档路径（`writeRef`/`markSource`/`archive` 等）也经 `commitTruthBatch` 重写 truth 文件；不影响 C-17，但措辞不精确。
6. §6.3 出现一次 `event.recorded`（应为 `error.recorded`）。

---

## 4. P0a 最终可执行性、文件清单、gate、隐私/性能/E2E/UI 核对

- **P0a 顺序/文件清单**：§16 依赖图与 10 步清单无环、无跨 owner 同文件冲突；step2 前置纯模块可单独编译/测试并合入；step3 371 只 import step2；step4 共享存储/Logger/Memory/coordinator 归 372（需 owner 批准）；step5-9 依赖顺序正确；§11.1 修改/新增文件路径与实际仓库结构一致（`shared/diagnostics/` 为新增合理，`memory/store.ts`/`service.ts`/`audit.ts`/`chat-session-store.ts`/`logger.ts`/`runtime.ts`/`index.ts` 均真实；`apps/desktop/scripts/build-main.mjs` 实际路径/cwd；根 `scripts/diagnostics/verify-bundle.mjs` 新增；根 `package.json` 需加 `yauzl@3.2.0`）。
- **worker_threads/better-sqlite3/jszip/yauzl/P0a gate**：§11.2 六步具体可执行（dev + packaged asar + WAL audit A/B + 结论记录 + fallback A/B/C）；实际 `better-sqlite3`/`jszip` 已是 `apps/desktop` 生产依赖，`better-sqlite3` 在 main 已被 ErrorStore/AuditStore/MemoryStore 使用；`electron-builder.config.mjs` `asar:true` 且无显式 `asarUnpack`，gate 要求检查 `app.asar.unpacked/node_modules/better-sqlite3` 并在需要时添加 `asarUnpack` 正确；`build-main.mjs` 现有 `external`/banner 可复用，worker entry 需加 `jszip`、worker banner、ESM；`yauzl@3.2.0` 根 devDependency + pnpm-lock/许可需实施；CRC32 Node22 兼容方案合理。gate 为必须执行项，本设计不提前假设 A 成功。
- **隐私 fail-closed/性能**：所有 store pending/journal 均要求先持久化 expectedPatternSet（hash）、registry 失败/验证失败保留标记+failClosed；不因性能降 fail-closed，仅记录 health/降级（§3.3/§13.11）；性能预算（15MiB events ≤2s、10MiB Logger rewrite ≤150ms CI≤250ms、预览暖启动、主线程 <20ms 无 >50ms）可测；需按 §13.11 实测记录。注意 §2.5 显式安全门文件清单建议补 `.truth-batch-journal.json`/`.truth-write-block.json`（§5 非阻塞 5）。
- **E2E 隔离**：设计要求 `SPARKII_DATA_DIR`/`--user-data-dir`/AppData 全隔离、真实目录未触碰、fetch/net 0 次、`SPARKII_E2E_*` 全 `!app.isPackaged`；实际 `general.spec.ts:11`/`provider-settings.spec.ts:21`/`pilot.spec.ts:24-26` 目前未传 `--user-data-dir`，step8 明确补齐，方向正确。
- **UI 入口/常驻错误**：`SettingsView.tsx:94,581`、`App.tsx:146-160`、`ErrorCenter.tsx`、`Shell.tsx:475-481`、`api-types.ts:177-181,1080,1124`、`export-path.ts`/`export-path.test.ts` 均核对真实；`ErrorNotice` 新增、`ErrorProvider` nextOffset/hidden/99+/aria/5s toast 保留、复制 rejected Promise 可见失败、导出失败常驻面板/审计摘要/历史/入口设计完整；实施时同步更新 `audit-export.test.ts:61,117` mock/断言与 `SettingsView` mock。
- **双 owner**：无文件/接口双 owner；371 唯一拥有 `problem-identity.ts`、`error-store.ts`、`error-store-migrations.ts`、`error-recorder.ts`；372 拥有 `privacy-redactions.ts`/`privacy-rules.mjs`/`logger.ts`/`audit.ts`/`chat-session-store.ts`/`memory/*`/coordinator/adapters/runtime/index/诊断包；MemoryService 明文 pending 唯一恢复源保持；不存在 372 复制身份/迁移/聚合。

---

## 5. 问题清单（全部条目含严重度/位置/机制/最小修法）

### 5.0 阻塞问题

**无（BLOCK = 0）。** 上轮 BLK-06 ~ BLK-09 均已真闭合；未发现新的阻塞实施/隐私 fail-open/双 owner 问题。

### 5.1 非阻塞问题（建议实施前/实施中修正）

| # | 严重度 | 小节/代码位置 | 机制/问题 | 最小修法 |
|---|---|---|---|---|
| 1 | 非阻塞 | §1.4 C-17（L125）、§2.6（L203）、§13.3（L643）；`apps/desktop/electron/main/memory/settings.ts:14,126-128,142-143`；`apps/desktop/electron/main/memory/store.ts:650-705,1705-1706,1768-1769` | 设计反复写 `projects/*.json`，实际不存在该目录；真实 project truth 是 `<workspace>/.sparkii/memory.json`，注册表是 `memory/projects.json`；且 `allScopeFiles` 不含 `episodes.jsonl`/`extraction-state.json`，需显式用 `episodesFile`/`extractionStateFile` 读取；测试若字面断言 `projects/*.json` 会漏测真实项目记忆文件/未注册工作区，C-17 若只按默认 `allScopeFiles()` 也会漏未注册/未索引项目文件 | 将文件清单/测试改为真实路径（`<workspace>/.sparkii/memory.json`、`memory/projects.json`、`memory/episodes.jsonl`、`memory/extraction-state.json`、`memory/episode-proposals/*.json`、`memory/user.json`、`memory/agents/*.json`）；C-17 discovery 明确带 `workspacePaths: [...workspacePaths, ...recoverableProjectWorkspaces()]` 并在 `commitTruthBatch` 传 `projectFiles`/`trustedProjectFiles`；测试用实际路径 + 未注册 workspace 夹具；如产品决定不脱敏 `projects.json` 注册表，明确记录边界。 |
| 2 | 非阻塞 | §2.6 启动顺序（L206）、§11.1（L590）、§16 step4（L758）；`apps/desktop/electron/main/memory/service.ts:120-148`、`memory/store.ts:287-324` | 设计写「MemoryStore 构造先 `recoverTruthBatch`/自身 pending」，但现有 `MemoryService` 构造器在 `new MemoryStore` **之前**调用 `recoverTruthBatch(deps.dataDir,{projectFiles: deps.projectWorkspacePathsOf...})`（`:127-130`），且真实 `registerPendingPrivacySinks` 目前在 `loadPendingPrivacyJournals` 后立即调用（`:125-126`）。若实施者把 `recoverTruthBatch` 搬进 MemoryStore 且不传 `projectWorkspacePathsOf`，含未注册 user workspace 的 truth-batch journal 会因 `validateTarget` 未获 projectFiles 授权而进入 unrecoverable/write-block；若直接删掉 service 端调用，也可能丢失该授权 | 保留/明确：`MemoryService` 构造器先 `loadPendingPrivacyJournals` → 继续用 `projectWorkspacePathsOf` 调 `recoverTruthBatch`（或把该列表传入 MemoryStore）→ 构造 `MemoryStore`（内部仅在此之后恢复 C-17 pending）→ `registerPendingPrivacySinks` 延后/幂等 → `resumePendingPrivacy`；C-17 明确 `commitTruthBatch` 的 `projectFiles` 来源；共存崩溃测试覆盖带未注册 workspace 的 truth-batch journal。 |
| 3 | 非阻塞 | §3.1 `Logger.applyRedactionPatterns` 步骤 ③/④（L226）与 `journal 先于 registry`（L231-238）；`apps/desktop/electron/main/logger.ts:149-198` | hash-only apply 写成「先 merge/verify registry，再写/复用 journal」，与 BLK-01 核心「journal 先于 registry」相反；生产路径有 coordinator journal 兜底且 registry 只增不减、`recoverLogs()` 无条件校验，不会 fail-open，但直接调用 `applyRedactionPatterns` 崩溃窗口与文档原则不一致，恢复语义也依赖「无 journal 时是否重写」的未明确措辞 | 将 C-16 apply 改为先写/复用含 `expectedPatternSet` 的 `op:'applyPatternSet'` journal（可从入参 `set` 直接构造，无需先写 registry），再 merge/verify registry，再重写段；或在恢复规则明确「无 journal 但 registry 含新 pattern 且段仍命中时也执行全段重写」，并把直接调用纳入崩溃测试。 |
| 4 | 非阻塞 | §3.1 恢复规则（L239-245）、`logger.ts:58-64,149-198`；§13.2（L642） | C-16 失败后 `health.failClosed`/`rewriteFailClosed` 置位，但 apply 步骤①规定「若 health.failClosed 保留 failClosed」，即同进程即使后续条件恢复（磁盘恢复/registry 可写）也无法通过再次调用 `applyRedactionPatterns`/`recoverLogs` 清除，只能重启；作为 fail-closed 可接受，但未定义 `recoverLogs` 成功后是否清除 failClosed 及 coordinator 重试能否完成 | 明确：`failClosed` 仅在「保留 journal + 恢复验证成功 + 显式重试/启动恢复」后清除；coordinator 恢复失败后同进程重试可完成或明确要求重启；在 §13.2 增加「恢复成功清除 failClosed / 失败保留」断言。 |
| 5 | 非阻塞 | §2.5 安全门（L174-178）、§2.6 启动④（L206）、§7.1 health（L487-495）；`apps/desktop/electron/main/memory/truth-batch.ts:51-60`、`memory/store.ts:1604-1618` | §2.5 显式列出的阻塞文件清单有各 store pending/journal、`memory/privacy-pending`、`.privacy-write-block.json`/`privacyJournalFailure`，但没有显式列 `.truth-batch-journal.json`/`.truth-write-block.json`；§7.1 只有一句「truth-batch 未恢复」映射，缺少明确文件/检查来源 | 在 §2.5 安全门和 §7.1 `health` 汇总中显式加入 `.truth-batch-journal.json`/`.truth-write-block.json`（以及 MemoryStore 自身 `.redaction-pending.json` 的失败状态），并在 preview/export 入口与 worker 文件检查双重覆盖。 |
| 6 | 非阻塞 | §1.4 C-17（L125）、§2.6（L203）；`apps/desktop/electron/main/memory/store.ts:1524-1550,1604-1618,1717-1809` | C-17 要求失败「保留 pending+failClosed」，但未定义 MemoryStore 自身 pending 失败如何反馈到服务层读取阻断（现有 `MemoryStore` 只有 `unavailable` 回调，MemoryService 的回调 `privacyUnavailableWarnings()` 只读 `privacyJournalFailure`/`pendingPrivacyTexts`，不含 store 自身 `.redaction-pending.json` 或 failClosed 状态）；若只置内部 flag/保留文件而不更新 `assertAvailable`，同进程 memory 读取可能读到未脱敏数据 | 在 C-17 明确 MemoryStore 暴露只读 health/pending-failed 状态（或内部纳入 `assertAvailable()`），MemoryService 的 `privacyUnavailableWarnings`/`health` 汇总读入，使 pending 失败同时阻断内存读取与诊断导出；增加「pending 恢复失败同进程读取 failClosed」测试。 |
| 7 | 非阻塞 | §1.4 C-17（L125）、§2.6（L203）、§13.3（L643）；`memory/store.ts:1509-1522`、`privacy-redactions.ts:154-205` | 设计多处写「验证磁盘 truth 与 DB 字节无 pattern/**character** 命中」。实际 `PatternSet.characters` 是秘密单字符的 sha256 集合，仅用于 marker 安全选择；用它扫描普通文件字节几乎必然命中正常字符（例如秘密含 `a`/汉字），不是可用的纹理校验标准；另「等价 `redactEntryForPrivacy`：text/source.excerpt/pendingOp/status 等」中 `status`/`id` 实际是断言不得含秘密并抛错的字段，不是脱敏字段 | 将验证口径改为「`containsWithPatternSet` 对 pattern 匹配验证；characters 用于 marker 安全/字符集合校验」并明确不会把 `characters` 当全文件扫描集；把 `redactEntryForPrivacy` 描述改为「text/source.excerpt/pendingOp 脱敏，id/status/source.sessionId/supersededBy 等断言不得含 pattern，否则 failClosed」。 |
| 8 | 非阻塞 | §3.1 `Logger.event`（L220-222）、§2.3 sink（L154）、§6.1 raw/legacy（L??）；`apps/desktop/electron/main/error-store.ts:495-508` | `Logger.event` 为 `async`，非法 `name` 抛 TypeError（变成 rejected Promise）；`onErrorRecorded` sink 是同步 `sink(record,meta)` 包 try/catch，无法捕获未 await 的 Promise rejection；若 `main/index.ts` sink 写 `void logger.event(...)`，非法字段/异常可能产生 unhandled rejection（正常常量 `'error.recorded'`/合法 record 一般不触发，但契约未要求 catch）；此外 §3.1 未明确未知 fields 是整条拒绝还是丢弃记录 health | 明确 `event()` 对所有非法字段/写入异常不抛 rejected Promise（记录 health 后 resolve 或仅在调用方同步 validate），或要求 sink 使用 `void logger.event(...).catch(...)`；统一未知字段处理（整条拒绝或丢弃+health）并写入 §6.1 parity fixture。 |
| 9 | 非阻塞 | §3.2 形状集合（L247-254）、§13.1/§13.6；`problem-identity.ts:190-196`、`logger.ts:58-64` | 形状 1 在设计中写 `/(?:sk-spk-|spk_)[A-Za-z0-9_-]+/gi`（无前导 `\b`），而 371 main 现有 `\b(?:sk-spk-|spk_)[A-Za-z0-9_-]+/gi` 有 `\b`；三处（problem-identity/Logger/privacy-rules）若逐字对齐需明确采用哪一个；另外 C-11/Step3 与 Logger 5 形状 parity 测试在 step4 后才可全绿 | 在 step2 的 `privacy-rules.mjs` 冻结唯一正则源码（明确是否保留 `\b`、是否 case-sensitive bare `sk-`）并让 371/Logger 引用/对齐；将「problem-identity↔Logger 5 形状 parity」测试归到 step4/最终验收，step3 只验收 371 golden/行为。 |
| 10 | 非阻塞 | §17 物证索引（L787-790）；`apps/desktop/electron/main/memory/service.ts`（共 1510 行）、`apps/desktop/test/memory-r8-regression.test.ts:541-545`、`logger.ts:58-64`、`memory/store.ts:1524-1550` | 证据行号多处不准确/越界：`memory/service.ts:1576附近` 超出 EOF（实际 pending/write-block/恢复在 `:920-980,1134-1235`）；`memory-r8-regression.test.ts` 秘密断言在 `:544` 不是 `:543`（v2.3 报告此处也写反）；`redactTexts` 实际到 `:1550` 不是 `:1553`；`scrubCredentials` 实际 `:58-64`；§1.2「truth 重写只在 deleteMemoryEntriesBySession」忽略普通写/归档路径也经 `commitTruthBatch`；§6.3 有一处 `event.recorded` 拼写（应为 `error.recorded`） | 实施前/文档修订时更正索引行号与拼写；将 `recoverTruthBatch` 实际位置 `service.ts:127-130`、`registerPendingPrivacySinks:126` 写入 §17；把记忆真相文件实际路径/读写入口补入索引。 |
| 11 | 非阻塞 | §2.5/§7.1 snapshot DTO（L479-495）vs `apps/desktop/electron/preload/api-types.ts:720` | 真实 `PlatformStatusView.state` 仅 6 值（无 `unknown`），§7.1 `DiagnosticsSnapshot.platform.state` 写成 6 值 + `unknown`。作为 snapshot 归一化兜底合理，但测试/校验需明确「真实输入 6 值，非法/缺失才落 unknown」 | 在 §7.1 注明 `unknown` 为归一化兜底并对真实 `PlatformStatusView` 6 值做 fixture；确保 verify/schema 的 PlatformState 枚举按 snapshot 7 值还是源 6 值一致。 |
| 12 | 非阻塞 | §8.2 A/B 与 §2.5 安全门；`apps/desktop/electron/main/runtime.ts:294-294`、`packages/approval/src/audit.ts:274` | AuditStore 构造即 WAL 且 `runtime.ts` 长期持有连接；策略 A 允许 `-shm/-wal` 更新，测试断言需按「数据行/内容 checksum 不变；无并发写窗口内字节不变」口径而非文件 mtime 永不变（设计 §8.2 已写，但 §13.7 的「源不变」措辞仍可能被误写成 mtime 不变）；策略 B 快照需 `createReadOnlySnapshot` 归 372 并确保快照删除 | 在 §13.7 测试条目明确 A 策略断言口径（数据一致/无 DDL/无写事务/允许 shm-wal）与 B 快照清理；gate step4 记录实际 A/B 结果，不通过不改源文件。 |
| 13 | 非阻塞 | §10 `recoverPendingReplace`/staging；`apps/desktop/electron/main/export-path.ts:11`、`apps/desktop/test/export-path.test.ts:7-11` | 设计已吸收 export-path 3 参兼容，但需在实现时把 `!app.isPackaged` 判断放在调用点或加可选参数，避免把 Electron `app` 引入单测；`SPARKII_E2E_*` 三个现有调用点（`ipc.ts:5396,5836-5838`、`export-path.ts:11`）均要加门禁，E2E spec 需补 `--user-data-dir`（`general.spec.ts:11`/`provider-settings.spec.ts:21`/`pilot.spec.ts:24-26`） | 按 §16 step8/step10 清单逐点执行并在 E2E 断言真实 AppData/数据目录未触碰、fetch/net 0 次；保持 `export-path.test.ts` 旧 3 参契约绿。 |

---

## 6. 实施前最终注意点（BLOCK=0，按优先级）

1. **先按 §16 顺序落地**：step1 记录 owner 对 372 修改共享存储文件的明确批准并冻结 C-09~C-17 接口/PatternSet 变体/pending/journal/Logger raw schema；step2 先合 372 前置共享纯模块（`privacy-redactions.ts` + `shared/diagnostics/privacy-rules.mjs` + `schema.mjs`）；step3 再由 371 改 `problem-identity.ts`/`error-store.ts`（不改 372 文件）；step4 再做共享存储/Logger v2/Memory truth/coordinator；顺序不要打乱。
2. **先把 BLK-06/BLK-07 的新恢复机制作为第一步实现与测试**：Logger `applyRedactionPatterns`（建议按非阻塞 3 改成 journal 先写或少依赖顺序）、coordinator→Logger 崩溃测试、MemoryStore C-17 truth 全量重写（按非阻塞 1 用实际 `<workspace>/.sparkii/memory.json` + `memory/projects.json`/episodes/extraction-state，带 `projectWorkspaces`/`projectFiles` 授权）、truth-batch/pending 崩溃注入、磁盘字节/只读重开/reconcile 验证；确保全部新 journal/pending/registry 无明文（仅既有 memory `privacy-pending` 例外）。
3. **隐私 fail-closed 先于功能**：先跑通旧测试 `memory-r8-regression`/`memory-round7-regression`/`memory-service`/`audit`/`logger`/`privacy-redactions`/`error-store*`/`problem-identity`；把所有 pending/journal/failClosed/truth-batch 状态映射进 `health.privacyRecoveryFailed/Codes` 并在 preview/export 入口再次校验；补齐 §5 非阻塞 2/3/4/5/6（recoverTruthBatch 顺序、Logger failClosed 可恢复性、truth-batch 文件门禁、MemoryStore 自身 failClosed 读取阻断）。
4. **先跑 §11.2 P0a gate**：dev + packaged asar 验证 `worker_threads`、`better-sqlite3` 只读/解包、`jszip`（`createFolders:false` 含 sessions 无目录条目）、WAL audit A/B，记录命令/Node/Electron 版本/输出/A-B-C 决策；当前 `electron-builder.config.mjs` 无 `asarUnpack`，按 gate 结果决定是否添加；根 `package.json` 加 `yauzl@3.2.0` 并更新 `pnpm-lock.yaml`/许可记录，CRC32 Node22 兼容实测。
5. **冻结 schema/raw 行/verify parity**：`schema.mjs` 单源 token/事件/attrs/上限/正则；Logger 新 typed/旧 log 投影 fixture、builder/worker/verify 同 fixture；summary omitted=0 不输出行/`source:code:count` 排序聚合、manifest 先定稿再 zip、超限重建 zip/重算 `manifestSha256`；audit-legacy registry/表 fixture、`openReadOnly` 0 patterns/缺 tombstone/非法 head-tail/version 边界；`ErrorStore`/`AuditStore` rollback 兼容。
6. **UI/旧 API/E2E 增量收口**：保留 371 ErrorProvider nextOffset/hidden 600/99+/aria/5s toast 测试；`ErrorPage.nextOffset` 改必需、`appendError` 补 `sessionId`；删除旧 `api.diagnostics` 并同步 `audit-export.test.ts:61,117` mock/断言与 `SettingsView.tsx:94` 兼容；`export-path` 调用点 `!app.isPackaged`（保持旧 3 参单测）；全部 `SPARKII_E2E_*` 仅非打包生效；E2E 补 `--user-data-dir`/AppData 隔离并断言真实目录未触碰、fetch/net 0 次；`ErrorNotice`/常驻错误/剪贴板 rejected Promise 可见失败按 §4.3/§13.10 落地。
7. **性能与健康实测**：按 §13.11 实测 15MiB events ≤2s、10MiB Logger rewrite ≤150ms（CI ≤250ms）、预览暖启动/主线程无 >50ms；超限只记录 health/降级不降低 fail-closed；`health.privacyRecoveryFailed/Codes` 覆盖全部 store/journal/pending/MemoryService failure/truth-batch/ErrorStore flag/register journal，并在 worker 与 main 双侧校验。
8. **实施后最终验收**：`pnpm test`/typecheck/lint 全绿（含 371 旧测试、共享存储旧测试、372 新增全部崩溃/共存/truth 字节/raw parity/verify builder→verify 集成/最坏 summary-manifest-errors 夹具）；owner 5 条口径逐条打勾；任何未完成项只能移入 P0b 并明确记录，不得降低隐私 fail-closed/只读/schema 上限。

---

## 7. 只读声明

- 本复核仅读取 v2.4 设计稿、v2.3 复核报告、v2.1/v2.2 报告，以及当前复核 worktree（HEAD `49c9d16f`，等于 `origin/main`）的真实源码/测试；未修改任何源码、设计稿、主仓库文件；未运行会改写仓库的测试/构建；未 commit/push/merge/rebase；未删除任何文件。
- 仅新增报告文件：`C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/review-design-diag-v24/notes/final-review-design-diagnostics-v2.4.md`（未提交）。
