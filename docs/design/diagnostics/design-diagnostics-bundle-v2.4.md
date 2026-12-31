# Sparkii Desktop 诊断包与问题编号设计 v2.4（v2.3 复核 BLK-06 ~ BLK-09 闭合修订稿）

- 仓库/基线：`origin/main = 49c9d16f`（已含 item 371 PR #247 共享核心与 PR #246 表格）；本工作区 HEAD `49c9d16f`。
- 修订依据：`review-design-diag-v23/notes/final-review-design-diagnostics-v2.3.md`（BLK-06 ~ BLK-09 阻塞项、§6 非阻塞 1-17、§7 注意点）、`final-review-design-diag-v22/notes/final-review-design-diagnostics-v2.2.md`（BLK-01 ~ BLK-05）、v2.3 设计稿、`final-review-design-diag/notes/final-review-design-diagnostics-v2.1.md`、上轮复审 BLK-22 ~ BLK-36。
- 状态：设计稿 v2.4；本稿只修设计契约，**不改源码/不移交提交/不 push/不 merge**。实施顺序按 §16 重排：**先由 372 落地共享纯模块 C-14/privacy-rules（step 2）**，再由 371 owner 补 C-09/C-11（step 3），再由 372 补 C-10/C-15/Logger v2/Memory truth/coordinator（step 4），随后 main snapshot/audit readonly/health（step 5）与 P0a 其余模块。
- **与 main 49c9d16f 的事实校正（BLK-09）**：main 的 `logger.ts`（233 行）**没有** `event()`、没有 typed event 行、没有轮转段文件（仅 `log/export/registerSecret/redactSession/redactMemoryPromptLogs`）；本稿中的 Logger v2（`event()`、typed raw 行、2MiB×5 轮转、journal v3）均为 **372 新增 API**，不是“保持现有行为”。`MemoryStore.redactTexts` 当前仅改 SQLite（`memory/store.ts:1524-1553`），truth 文件重写为 372/C-10 新增/扩展。
- Owner 已裁决（不再开放）：问题编号 `E-`+12 hex（碰撞确定性扩 16）；根 devDependency `yauzl`；P0a/P0b 分批；`keepFileNames` 仅影响会话正文；`SPARKII_E2E_EXPORT_DIR` 等全部 `SPARKII_E2E_*` 仅 `!app.isPackaged` 生效。
- 硬约束：371 为共享身份/迁移/ErrorStore/`recordError`/`ErrorProvider` 聚合唯一 owner；372 只 import/复用并新增诊断包、Logger/隐私、worker、writer、session 投影、UI、verify。**禁止复制 `problem-identity.ts`/迁移/聚合，禁止修改 main。**

---

## 0. v2.1 → v2.2 修订摘要（B-01 ~ B-10 逐条闭合）

| 编号 | v2.1 问题 | v2.2 闭合位置与核心改变 |
|---|---|---|
| B-01 | Logger 全段重写先写 registry 再建 tmp/journal，崩溃/异常在无残留时永久留明文；`.bak` 与原段并存规则不明；目录测试兼容 | §3.1：**journal 先于 registry 持久化**（写入+fsync+rename），`recoverLogs()` 启动/首次写入**无条件**校验全部保留段（不只在发现残留时），明确 `.bak`/原段并存规则与 failClosed；补 register→tmp/journal 等边界测试；保留 `logger.test.ts:152-159` 非抛语义 |
| B-02 | `ErrorStore.redactTexts` 先 register 再改库无 pending/重放；多存储隐私删除顺序非原子 | §1.4 + §2.6：新增无明文 `redaction-pending` 标记（每 store）与 `privacy-delete-journal.json` 协调器；以 pattern-hash 并集做启动重放 `applyRedactionPatterns(patterns)`（不存明文）；明确 371 最小补丁 C-09/C-10；逐边界崩溃测试（**v2.3 复核已改为 §2.6 单一恢复源：memory 用既有明文 privacy-pending，非记忆用 privacy-register-journal，见 §0.1/§15.3**） |
| B-03 | previewToken window 与“导出重算容差 0”矛盾 | §5.2：token 记录精确保存预览时窗口 `{from,to,range,requestHash,issuedAt,expiresAt,state}`；导出**直接使用 token.window**，不再按墙钟重算；range 合法性只在预览签发时校验；状态机/过期/重试/并发单飞测试 |
| B-04 | Windows fallback “复制/移动目标→bak”先于 journal 有丢目标窗口；staging 会话 zip 残留 24h | §10：journal **先于任何目标修改**写入+fsync；backup **只允许 copy+校验**（禁止 move-before-journal）；明确 phase/恢复/孤儿 bak；staging marker 加 `appId/dataDir/pid`，本应用死 pid 标记目录立即清理（不留 24h），外来/未知 marker 才按年龄 |
| B-05 | diagnostics.json 由 worker 生成却依赖 main 对象；audit risk/scope/update 枚举与真实类型不符 | §7：新增 main 只读 `collectDiagnosticsSnapshot()` 精确 DTO，worker 只校验/合并；枚举改为真实 `SecurityRisk`/`ResourceScope`/`PlatformState`/`UpdatePhase` + other/unknown；`update.availableVersion/lastReason` 映射定义；audit ID 正则、actorRole 函数、aggregate 投影；测试用真实类型行 |
| B-06 | template token 词汇与 371 实际输出不符（缺 `<QUOTED>/<URL>/<EMAIL>/<HEX>/<TIME>`、错写 `<TS>/<TEXT>`） | §2.4 + §6.1：`schema.mjs` 单源 `REDACTION_TOKENS` 按 371 实际输出并集；明确 ErrorStore 不产出 `<TEXT>`（仅迁移 fallback），512 字符截断+`…`；golden/verify 端到端含真实 token；区分 ErrorStore 模板域与 session fold 域 |
| B-07 | errors.jsonl 2MiB / manifest 256KiB 无字节裁剪；readonly 缺窗口 COUNT/SUM；单行 >8KiB 无规则；sha 口径错 | §2.5/§2.6 + §6.3：readonly `readProblemsWindow` 返回 `{rows(limit 5000), totalGroups, totalOccurrences}`；errors 按行+字节累加精确计算 omitted/occurrences；manifest 按项+精确 JSON 字节上限 256KiB；events >8KiB 确定替换占位+truncated；`files[].sha256`=未压缩文件内容、`manifestSha256`=manifest 字节 |
| B-08 | audit.db 实际 WAL，与“只读不创建 -wal/-shm/不改 mtime”冲突 | §8：分库策略：errors.db（rollback）保持严格只读无副作用；audit.db（WAL）默认只读连接+`-shm/-wal` 允许/可重试，或经 gate 失败切 main `AuditStore.createReadOnlySnapshot(dest)` 在线备份快照交 worker；明确断言/错误码/Windows 测试，不写 `PRAGMA journal_mode`/不改数据行 |
| B-09 | JSZip 默认 `sessions/` 目录条目被 verify 拒绝 | §6.5：builder 显式 `createFolders:false`（`file()`/`generateAsync`），zip 只有 7 根文件+`sessions/<id>.jsonl` 文件条目；verify 仍严格拒绝目录/未知条目；必跑 builder→verify 含 sessions 集成测试 |
| B-10 | 371/Logger 缺裸 `sk-...`；provider key 未登记 registry；多份 registry 未定义；PrivacyRedactions 构造写 tombstone | §1.4 + §3.2/§3.3 + §2.6：统一 credential regex 集（含 `sk-` 有界）写入 C-11；`registerRuntimeSecret` 统一登记 provider/platform/RAG/会话秘密到各 store registry；列出各 store registry 路径与 pattern-hash 并集；`PrivacyRedactions.openReadOnly/loadPatternSet` 不写 `.initialized`/目录；worker 只读并集校验与测试 |

同时闭合：BLK-24（`nextOffset`/ErrorProvider 契约）、BLK-26（只读无写库 + audit WAL 策略）、BLK-31（token/裁剪/聚合/单行/kind/seq）、BLK-34（规则单源 + JSZip/verify + registry）、BLK-35（main snapshot + 真实枚举）、BLK-29/32/33（B-01/03/04）、BLK-36（§11.2 P0a gate 具体步骤）。

---

## 0.1 v2.2 复核 BLK-01 ~ BLK-05 → v2.3 逐条闭合

| 复核 BLK | v2.2 缺口（v2.2 复核报告） | v2.3 闭合方案 | v2.3 位置 |
|---|---|---|---|
| BLK-01（B-01/B-02 fail-open） | journal/pending 先于 registry 但无期望 pattern hash；registry 写失败/写完前崩溃时恢复用旧 registry 通过并清标记；Logger `redactSession`/`redactMemoryPromptLogs` journal 缺删除目标；registry temp 窗口未覆盖 | **PatternSet 先算入 journal/pending**：由共享纯函数 `buildPatternSet(texts)` 生成 `{patterns(sha256+length),characters(sha256),physicalNewline}`（无明文），在任何 registry/段/DB 修改前写入 journal/pending；恢复时若当前 registry 缺任一期望 pattern/character，**先把 expected PatternSet 以 hash 形式合并写入 registry（`registerPatternSet`/`mergePatternSet`）再重放脱敏**；合并写失败或校验失败 → 保留标记 + `failClosed/redactionRecoveryFailed`，绝不清标记；Logger journal 增 `targetSessionId`/`deleteSelector` 并在恢复重放删行；registry temp 命名与恢复覆盖；崩溃注入新增「journal 后 registry 前/registry 写失败」必须不 fail-open | §1.4 C-09/C-10/C-14、§2.6、§3.1、§3.3、§12、§13 |
| BLK-02（C-10 所有权/文件清单） | C-10 要求改 AuditStore/ChatSessionStore/MemoryStore/MemoryService，却不属 371 共享核心；§11.1/§16 漏列这些文件及 audit snapshot 谁改 | **明确所有权**：371 owner 仅 C-09（ErrorStore）+C-11（problem-identity）；**C-10 + C-15 audit snapshot + MemoryService 适配归 372，需 owner 批准修改共享存储文件**；§11.1 修改清单与 §16 步骤显式列出 `packages/approval/src/audit.ts`、`apps/desktop/electron/main/chat-session-store.ts`、`memory/store.ts`、`memory/service.ts` 及对应测试；若 owner 不批准则 P0a 不得声称 C-10 完成，必须重新缩小验收 | §1.4 C-09/C-10/C-14/C-15 所有权表、§2.6、§8.2、§11.1、§16 |
| BLK-03（MemoryService 明文 pending journal 冲突） | 新 `privacy-delete-journal.json` 声称无明文，和既有 `memory/privacy-pending/<sha(sessionId)>.json` 明文 texts、`memory-r8-regression.test.ts:544` 及 `resumePendingPrivacy` 冲突，双恢复源 | **单一恢复源**：记忆/会话隐私删除的唯一恢复源保持既有 MemoryService `privacy-pending` 明文 journal（0600、身份 fence、清零删除，是经批准的明文例外；不新增并行 `privacy-delete-journal.json`）；各 store sink 各自有期望 PatternSet pending 并在 sink 内部幂等注册/重写；`privacy-register-journal.json` 仅用于**非记忆**秘密登记（platform/provider/RAG key），无明文、含 expectedPatternSet+keyRef；明确启动顺序（store 自恢复 → Logger 自恢复 → MemoryService pending 恢复 → register journal 恢复 → export health gate）；`memory-r8/memory-round7` 测试列入必绿 | §2.6、§3.1、§3.2、§11.1、§12、§13、§16 |
| BLK-04（audit registry schema 不兼容） | `audit.db.privacy-redactions.json` 实际形状仅 `{patterns,characters}` 无 `version/physicalNewline`；通用 `PrivacyRedactions.openReadOnly/loadPatternSet` 会判损坏 | **专用格式 adapter**：通用 loader 仅用于 privacy-v1（logs/errors/sessions/memory）；新增 `loadAuditPatternSet(registryFile, dbOrSnapshot)` 解析 audit-legacy `{patterns,characters}`（缺 version 兼容、physicalNewline 视 false）并与只读 `audit_redactions`/`audit_redaction_characters` 表并集；worker 按 store 分派 loader；C-10 可选让 AuditStore 未来写 v1 超集且读取兼容旧格式；不得为兼容放宽 v1 严格校验；测试旧 audit-only registry/表 fixture 与不改源文件 | §1.4 C-15、§3.3、§8.2、§13、§15 |
| BLK-05（summary.md 裁剪缺失） | `summary.md` ≤256 KiB 但无问题上限/字节裁剪/省略计数/最坏测试 | **冻结 summary 模板与算法**：`SUMMARY_MAX_PROBLEMS=100`、`SUMMARY_MAX_BYTES=256 KiB`；只从 `errors.jsonl` 保留组按同序选取，逐条构建完整 summary 字符串并检查最终字节（含 omitted/footer 精确值），超限按确定性回退直到通过；`truncated.summaryProblemsOmitted=counts.problems-listed` 写入 manifest/verify schema；最坏 500 问题×5×128B traceIds 测试 | §6.2、§6.3、§13、§15 |

**吸收 v2.2 复核 N-01 ~ N-14**：
- N-01 previewToken 入口只接受 `unused` 并原子置 `in_flight`，失败回 `unused`（§5.2）。
- N-02 `events.jsonl` kind/fields/attrs 白名单、`diag→activity`/legacy→log 映射在 schema.mjs 冻结（§6.1/§6.3）。
- N-03 manifest 超出需重新序列化并重建 zip/重算 `manifestSha256`，不修改已写 zip 内 manifest（§6.3）。
- N-04 `apps/desktop/scripts/build-main.mjs` 实际路径与 cwd 在 gate/文件清单/物证中校正（§11.1/§11.2/§17）。
- N-05 audit `decision:'executed'`→`other`、真实 actor→`other`/明确白名单；snapshot `environment` 采集来源列明（§7.1/§7.2）。
- N-06 `errors.jsonl.lastTraceId` 与 `ProblemSummary.traceIds` 统一口径（合法 last_trace_id 优先，否则 traceIds[0]，§6.4）。
- N-07 `openReadOnly` 缺 `.initialized` 但 patterns>0 一律 fail-closed；公开只读匹配 API；`applyRedactionPatterns(PatternSet)` 带 characters/physicalNewline（§3.3/§1.4）。
- N-08 旧数据/旧 keyring 的裸 `sk-`：启动登记既有 provider/RAG/platform key；导出投影统一过共享 `scrubCredentialShapes`（含 ErrorStore messageTemplate）防旧数据 fail-open/fail-closed 误杀（§3.2/§9）。
- N-09 snapshot/health 增 `privacyRecoveryFailed`/`privacyRecoveryCodes`，worker/export 对 coordinator/journal/pending/health 任一未恢复 fail-closed（§2.5/§7.1/§8/§12）。
- N-10 交叉引用/路径修正（§2.6/§2.5/§6.3）及 C-10 各 store pending 路径明确列表（§3.3）。
- N-11 sessionId 正则改为 `^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$` 且显式拒绝 `.`/`..`（§6.2/§9/§6.5）。
- N-12 events 窗口过滤/缺 ts/畸形行计数归 `LOG_LINES_SKIPPED` 写入 schema.mjs 与测试（§6.3/§13）。
- N-13 `RuntimePrivacyStores` 接口与 `runtime.ts` 装配 MemoryService/Gate/ChatSession/ChatStore 句柄，不经 store 私有路径绕过（§2.6/§11.1）。
- N-14 根 `yauzl` 锁具体版本 `3.2.0`（MIT，更新 pnpm-lock.yaml/许可记录），CRC32 Node22 兼容（§6.5/§16）。

---

## 0.2 v2.3 复核 BLK-06 ~ BLK-09 → v2.4 逐条闭合与报告 §6/§7 吸收

| 复核 BLK | v2.3 缺口（v2.3 复核报告） | v2.4 闭合方案 | v2.4 位置 |
|---|---|---|---|
| BLK-06（coordinator journal→Logger 步骤前崩溃 fail-open） | `privacy-coordinator` 只写 hash-only journal；Logger 无 `applyRedactionPatterns(PatternSet)`；崩溃在 coordinator journal 写后、Logger 自己 journal 写前时，重启 `recoverLogs()` 无 journal+旧 registry 验过，旧日志明文残留；coordinator 只能合 registry 不能重写段 | **新增 Logger hash-only API**：`Logger.applyRedactionPatterns(set: PatternSet): void`（与 `registerSecret` 共用 journal/重写引擎，op `'applyPatternSet'`）：先合并/验证 registry expectedPatternSet（hash），写/复用 `.rewrite-journal.json`（含 expectedPatternSet+segments，无明文），copy bak→tmp→rename 全保留段并 `outputPreservesSecret` 验证；失败置 `rewriteFailClosed`/保留 journal+failClosed，成功才清；`privacy-coordinator.recoverRegisterJournal()` 对 Logger step：先 `recoverLogs()` 处理已有 journal，再调用 `logger.applyRedactionPatterns(expectedSet)`（幂等），Logger 验证通过才可将 Logger step 标 done/删 coordinator journal；启动顺序改为真实构造兼容（见 §2.6）；新增崩溃测试：coordinator journal 后、Logger journal 前崩溃，旧日志含任意非凭据形状秘密 → 重启后旧日志无明文或 failClosed，绝不清 journal 放行 | §1.4 C-14/C-16、§2.6、§3.1、§11.1、§13、§16 |
| BLK-07（MemoryStore 未重写 memory truth 文件） | `MemoryStore.redactTexts`/C-10 `applyRedactionPatterns` 仅改 SQLite；`memory/user.json`、`agents/*.json`、projects、`episodes.jsonl`、truth-batch/身份 fence/pending 未覆盖；provider key 测试漏 memory | **扩展 C-10/C-17 MemoryStore**：新增 `MemoryStore.applyRedactionPatterns(set: PatternSet)`（无明文 hash-only）与 pending `<memoryDir>/.redaction-pending.json`（含 expectedPatternSet）：① 写 pending（expectedPatternSet）→ merge/verify registry；② 先 `recoverTruthBatch` 完成遗留 truth-batch，再通过既有一致性 discovery（`allScopeFiles`/`readTruthFilesVerified`/身份 fence）读取全部 truth 文件（`memory/user.json`、`memory/agents/*.json`、`projects/*.json`、`episodes.jsonl`、`episode-proposals/*`、`extraction-state.json` 等）；③ 对 JSON entries 用 PatternSet 脱敏（等价 `redactEntryForPrivacy`：text/source.excerpt/pendingOp/status 等，输出仍含 pattern 则 failClosed），对 episodes/states/proposals 脱敏；④ 通过 `commitTruthBatch` 批量原子提交（身份 fence/truth-batch journal），不得直接写文件；⑤ SQLite `memories`/`episodes`/FTS 同步脱敏+`compact()`；⑥ 验证磁盘 truth 与 DB 字节无 pattern/character 命中后删 pending；失败保留 pending+failClosed；`redactTexts` 也复用此路径（不再只改 DB）；恢复顺序/与 `MemoryService` pending 幂等共存；测试断言 user/agents/projects/episodes.jsonl/memory.db 重启+reconcile 后均无 secret，truth-batch 中断崩溃恢复 | §1.4 C-10/C-17、§2.6、§11.1、§12、§13、§16 |
| BLK-08（§16 step 2 依赖 step 3/4 才创建的文件） | 371 C-09 依赖 C-14 `buildPatternSet/mergePatternSet/apply`（归 372）与 C-11 依赖 `privacy-rules.mjs`（step 4）；按原 §16 顺序无法编译/越权 | **重排 P0a 实施顺序（§16）**：step 1 冻结契约/所有权；**step 2 先由 372 落地共享纯模块前置 PR**：C-14 `privacy-redactions.ts`（PatternSet/build/merge/register/openReadOnly/loadPatternSet/loadAuditPatternSet/matches/头尾预筛）+ `shared/diagnostics/privacy-rules.mjs`（credential shapes/path 规则基础，先冻结）并合入；**step 3 才由 371 owner 实现 C-09/C-11**（仅 import step 2 已存在的函数/常量，禁止 371 修改 `privacy-redactions.ts`/`privacy-rules.mjs`）；step 4 372 做 C-10/C-15/Logger v2/Memory truth/coordinator；并写清分支/合并依赖（C-14/privacy-rules PR 先合，或同一 PR 由 372 先提交模块再 371 改核心） | §1.4 C-09/C-10/C-11/C-14 ownership、§11.1、§16 |
| BLK-09（Logger 无 event/typed/轮转且 raw 行契约未冻结） | main 49c9d16f Logger 无 `event()`/typed 行/轮转；设计误写为现有/保持；`EVENT_FIELDS` 不含旧 `msg/ctx`；raw typed 行 schema 与旧 log 投影未定义，`error.recorded` traceIds 无法落盘 | **事实校正 + 冻结 Logger v2/raw 行契约**：§1.2/§1.4/§3.1 明确 `event()/typed/轮转` 全为 372 新增（C-16）；冻结 `Logger.event(name, fields)` 签名/同步写盘/失败 health、raw typed 行 `{v:1,ts,kind:'diag',level,component,event,phase?,outcome?,traceId?,sessionId?,profileId?,agentId?,taskId?,actionId?,requestId?,errorCode?,problemCode?,fingerprint?,durationMs?,count?,attrs?}`（无 `msg/ctx`，字段严格 `LOGGER_EVENT_FIELDS`/`EVENT_ATTRS` 白名单，非法字段拒绝/丢弃记录 health）；轮转段名/journal 与 raw 行共存；§6.1/§6.3 冻结旧 `Logger.log` 行 `{ts,level,msg,ctx}` 投影：`kind:'log', event:'legacy.unclassified', component:'unknown'`，`msg/ctx` 绝不输出，仅从 ctx 提升白名单安全 ID/`errorCode/durationMs/count`（非法行计 `LOG_LINES_SKIPPED`/`LOG_LINE_MALFORMED`）；worker 解析 raw typed/旧 log/`error.recorded` 的 parity fixture | §1.2、§1.4 C-16、§2.3、§3.1、§6.1、§6.3、§6.4、§11.1、§13、§16 |

**吸收 v2.3 复核报告 §6 非阻塞（1-17）与 §7 注意点**：
1. C-10 拆分：Audit/ChatSession/MemoryStore 同构 pending+apply+getPatternSet；**MemoryService 仍只保留既有明文 `privacy-pending` 为记忆删除唯一源，不新增同构 pending，仅提供 sink/health 适配**（§1.4/§2.6/§11.1/§16）。
2. 启动顺序按真实构造：Logger 构造（`index.ts:265` 先于 assemble）→ store 构造（audit/gate/chat/errors/MemoryService 内先 MemoryStore 后 pending replay；`registerPendingPrivacySinks` 不早于 store 构造，可延后/幂等）→ 再 coordinator recover（含 Logger hash-only apply）→ export gate（§2.6/§11.1）。
3. AuditStore 既有 rollback 测试兼容：C-10 pending 不清/失败仅置 health.privacyRecoveryFailed 并阻断诊断导出；同进程 `append/query/exportJsonl` 仍正常并因 registry 已含 expected 脱敏；重启构造恢复成功后清 pending；不把 AuditStore 读/写改为抛错（§2.6/§8.2/§13）。
4. `registerExistingKnownKeys` 枚举 `BUILTIN_PROVIDER_IDS`（`provider-catalog.ts:3-21`）+ `settings.providers` + `activeProviderId` + `RESERVED_KNOWLEDGE_PROVIDER_IDS`（`sparkiirag`/`sparkiionto`）的 keyring key（能取到的），不只 active（§3.2）。
5. Gate 无独立 registry/apply：从“所有 registry”列表移除 gate；`RuntimePrivacyStores` 不包含不存在 ChatStore；Gate 普通登记经 `gate.redactTexts(texts)`（委托 Audit），hash-only 恢复时重启后内存 proposals 不存在，只需 AuditStore apply/健康检查（可 no-op 记录）不新建 gate registry（§2.6/§3.2/§11.1）。
6. Logger `scrubCredentials` 与统一 5 形状对齐：补齐 assignment/userinfo 形状；parity 测试比较命中子串集合（Logger marker 与 `<REDACTED>` 字面不同）（§3.2/§13）。
7. summary.md `summaryProblemsOmitted=0` 时不输出 omitted 行；`sourcesDegraded` 在 summary 中按 `source:code:count` 排序聚合（不合并不同 source），最多 20 项 + `...`；verify 同规则（§6.3）。
8. traceIds map 构建顺序前置：构建顺序第一步扫窗口日志收集 per-fingerprint traceIds（ErrorStore last_trace_id + 窗口 `error.recorded`），再写临时 errors/manifest/summary；`lastTraceId` 回退 `traceIds[0]` 并测试（§6.3/§6.4）。
9. `export-path.ts` E2E 门禁在调用点按 `!app.isPackaged` 传参/忽略 env，或加保持旧 3 参单测通过的可选参数，不修改 `export-path.test.ts` 依赖 Electron app（§11.1/§13/§16）。
10. health 统一：`health.privacyRecoveryFailed/Codes` 覆盖 MemoryService `privacyJournalFailure`/`.privacy-write-block.json`/truth-batch 未恢复、ErrorStore pending/failClosed、Audit/Chat/Memory pending、Logger journal/failClosed、register journal；snapshot 不再另设 `redactionRecoveryFailed` 字段，内部状态映射进 `health.privacyRecoveryFailed + privacyRecoveryCodes`（§2.5/§7.1/§12）。
11. preload 类型/旧 API：`ErrorPage.nextOffset` 改必需；`appendError` 补 `sessionId?`；删除旧 `api.diagnostics` 时同步更新 `audit-export.test.ts:61,117` mock/断言与 `SettingsView.tsx:94` 兼容（§4.1/§4.2/§13/§16）。
12. 旧 `Logger.log` 行投影冻结：`kind:'log', event:'legacy.unclassified'`，`msg/ctx` 不输出；ctx 仅安全白名单字段可提升；非法行计数（§6.1/§6.3）。
13. 行号修正：`memory-r8-regression.test.ts:543`（非544）、`platform-session.ts:status 346-378`、`audit.ts loadRegistry 338-357/persistRegistry 360-381`（§17）。
14. C-10 store pending 仅负责**脱敏登记/重放**，不负责任务删除目标；ChatSession/Memory 删除目标由既有 MemoryService 明文 privacy-pending 重放；直接调用 `privacyDelete` 的内部测试须经 MemoryService 或显式传目标（§2.6/§13）。
15. ErrorStore `redactionRecoveryFailed` 内部标志映射进 `health.privacyRecoveryFailed/Codes`（`'errors'`），ErrorStore 暴露只读 health getter 或由 main 汇总 pending+flag（§2.6/§7.1）。
16. `openReadOnly/loadAuditPatternSet` 边界：0 patterns 且无 tombstone 返回空/允许（不写）；有 patterns 缺 tombstone failClosed；pattern `head/tail` 非 64hex failClosed；audit `version` 存在且非 1 failClosed（§3.3）。
17. MemoryService 构造顺序：`loadPendingPrivacyJournals` → 构造 `MemoryStore`（含自身 pending 恢复）→ `registerPendingPrivacySinks`/`resumePendingPrivacy`（或 sink 对 store pending 幂等）；共存测试覆盖（§2.6/§11.1/§13）。


### 1.1 非目标（保持）

- 不做云端上传/遥测/工单/看板；不加密 zip（README+UI 双提醒）。
- 372 不拥有/不改写 `problem-identity.ts`、`error-store-migrations.ts`、ErrorStore v2 schema/upsert/`redactTexts`、371 `recordError()`、ErrorProvider 聚合核心；只按 §1.4 要求 371 补最小接口或追加只读/隐私恢复 helper。
- 不改审计页过滤 JSONL 导出（`App.tsx` 既有路径、`audit-export.test.ts`）；不重构错误中心视觉语言。
- 不在 P0 做平台服务端 `x-trace-id` 对齐（P1）。

### 1.2 现状事实（49c9d16f，已校正 v2.1 过期行号）

- 371 已合入：`problem-identity.ts`、`error-store.ts`、`error-store-migrations.ts`、`error-recorder.ts`；`ipc.ts:2624` 等已 `recordErrorSafe`；旧 `sparkii:diagnostics` 在 `ipc.ts:6682`（372 删除）；`platform-session.ts` `status()` 346-377、`diagnostics()` 400-408、`managedByPlatform()` 413-415；`logger.ts` 单文件现状 149-233（**无 `event()`、无 typed event 行、无轮转**；只有 `log`(205-224)/`export`(226-233)/`registerSecret`(171-182)/`redactSession`(183-198)/`redactMemoryPromptLogs`(157-170)）；`ErrorCenter/Shell/App` 已有 `nextOffset`/99+/aria/乐观合并/reconcile（§5）。
- `MemoryStore.redactTexts` 当前仅改 SQLite（`memory/store.ts:1524-1553`：memories/episodes/FTS），**不重写** `memory/user.json`、`memory/agents/*.json`、`projects/*.json`、`episodes.jsonl` 等 truth 文件；truth 文件重写只在 `deleteMemoryEntriesBySession`（`:1717-1809`，经 `readTruthFilesVerified`/`commitTruthBatch` 身份 fence）。`MemoryService` 既有明文 `memory/privacy-pending/<sha256(sessionId)>.json`（格式 `{version:1,sessionId,texts,memoryIds,workspacePaths}`、0600、身份 fence、零写删除）是记忆隐私删除唯一恢复源；`memory-r8-regression.test.ts:543` 断言其含 secret；另有 `.privacy-write-block.json`/`privacyJournalFailure`。
- 审计 registry 实测：`audit.ts:338-357` `loadRegistry` 只认 `{patterns,characters}`，`:360-381` `persistRegistry` 写 `{patterns,characters}`（无 version/physicalNewline）；`:72-73` `audit_redactions`/`audit_redaction_characters` 表；`:274` WAL。
- `errors.db` 默认 rollback journal（`error-store.ts:144-160` 未设 WAL）；**`audit.db` 是 WAL**（`packages/approval/src/audit.ts:274`），且 `AuditStore` 另有 `audit_redactions`/`audit_redaction_characters` 表与 `${file}.privacy-redactions.json`。
- 隐私 registry 每 store 独立：Logger `<logsDir>/privacy-redactions.json`；ErrorStore `<dataDir>/errors.db.privacy-redactions.json`；ChatSessionStore `<dataDir>/sessions.db.privacy-redactions.json`；AuditStore `<dataDir>/audit.db.privacy-redactions.json` + audit DB 两表；MemoryStore `<memoryDir>/privacy-redactions.json`；`PrivacyRedactions` 构造器在缺 `.initialized` 且 patterns>0 时会写 tombstone（`privacy-redactions.ts:53-65,96`）。
- `problem-identity.ts` 凭据正则仅 `sk-spk-|spk_`、Bearer、赋值、userinfo（缺裸 `sk-`）；`Logger.scrubCredentials` 现仅 `sk-spk-`/`spk_`/Bearer 三形状（缺裸 `sk-`/赋值/userinfo，需 C-11/§3.2 补齐）；provider/RAG key 经 `runtime.ts` `setKey` 未登记 PrivacyRedactions；仅平台 `onSecret` 登记（`runtime.ts:499-508`）；内置 provider 列表见 `provider-catalog.ts:3-30`（`BUILTIN_PROVIDER_IDS` 18 项 + `RESERVED_KNOWLEDGE_PROVIDER_IDS=['sparkiirag','sparkiionto']`），key 存 `apiKey.<id>`（`settings.ts:183-195`）。
- `SettingsView.tsx` 实际路径 `apps/desktop/src/shell/SettingsView.tsx`；`export-path.ts:11` 仍无 `SPARKII_E2E_EXPORT_DIR` 门禁。

### 1.3 371 必须提供的导出（372 只 import/复用，不复制）

- `problem-identity.ts` 导出：`Component`（含 `unknown`）、`normalizeMessageTemplate`、`problemIdentity`、`problemCodeOf`、`resolveProblemCodes`、`fingerprintOf`、`normalizeErrorCode`、`resolveSourceIdentity`、`SOURCE_IDENTITY`、`PROBLEM_CODE_RE`、`ERROR_CODE_RE`、`PROBLEM_TEMPLATE_MAX_LENGTH=512`、`PROBLEM_CODE_BASE_LENGTH=12`、`PROBLEM_CODE_COLLISION_LENGTH=16`。
- `error-store-migrations.ts`：`ERROR_STORE_SCHEMA_VERSION=2`、`migrateErrorStore`、`isLegacyStormSource`、`legacyProblemCode`。
- `error-store.ts` / `error-recorder.ts`：`ErrorStore`、`ErrorPage`（**必含 `nextOffset:number`**）、`ErrorEvent`、`AppendErrorInput`/`RecordErrorInput`、`RecordedError`、`recordError`（重载 `(store,input)`/`(input,store)`）、`recordErrorSafe(store,input)`、`onErrorRecorded`/`setErrorRecordedSink`、`createErrorRecorder`。
- `ErrorStore` 方法：`append`、`upsert`、`list`（deprecated，保留旧测试 prune 语义）、`listPage({limit?,offset?,cursor?}) -> {items,totalGroups,unreadGroups,hasMore,nextOffset}`、`listReadOnly({from?,to?,limit?})`、`listFingerprintsReadOnly()`、`redactTexts`、`close`。`listPage/listReadOnly/listFingerprintsReadOnly` 均纯 SELECT，不 prune/CREATE/ALTER/VACUUM；`prune()` 只在 `upsert`/明确维护路径。
- `source` 实际三段规则（`resolveSourceIdentity`）：已知表 → 小写 ASCII slug `^[a-z][a-z0-9-]{1,48}$` 映射 `agent-host/AGENT_<SLUG>`；含非 ASCII/大写/空格等显示名 → `ui/AGENT_ERROR`；其它 dotted/unknown → `unknown/UNKNOWN_<8hex>`。设计文档与实施不得另写简化版。

### 1.4 共享核心/共享存储最小补丁契约与所有权（P0a 前置，C-09 ~ C-17）

| 编号 | 最小接口/行为 | Owner / 实施归属 | 用途 |
|---|---|---|---|
| C-09 | `ErrorStore` 无明文 pending 恢复：`redactTexts(texts)` 顺序=用共享 `buildPatternSet(texts)` 计算 `{patterns,characters,physicalNewline}` → 写 `${dbPath}.redaction-pending.json`（0600，`{v:2,opId,store:'errors',startedAt,expectedPatternSet}`，无明文）temp+fsync+rename → `redactions.mergePatternSet(PatternSet)`（registry 原子写）→ 事务全列重写+VACUUM+验证 → 删 pending；**恢复**：pending 存在时读取当前 registry，合并 expectedPatternSet 中缺失的 pattern/character 并原子写 registry（仅 hash，不需明文），执行 `applyRedactionPatterns(PatternSet)` 全列重写/验证后删 pending；若 registry 合并写入失败或验证失败 → 保留 pending、`redactionRecoveryFailed=true`、fail-closed（不继续导出/写错误库）。`applyRedactionPatterns(set: PatternSet): void`（含 characters/physicalNewline，脱敏全列、保留聚合/索引/user_version/fingerprint） | **371 owner**（ErrorStore 属共享核心；若 owner 批准，372 合并后可在同一文件追加） | B-02 / B-10 / BLK-01 |
| C-10 | 共享存储隐私适配（**不含 MemoryService 同构 pending**）：`AuditStore`、`ChatSessionStore`、`MemoryStore` 补齐同构 pending（expectedPatternSet）+ `applyRedactionPatterns(PatternSet)` + `getPatternSet()`（Audit 用 `audit_redactions` 表+registry 并集；ChatSession/Memory 用各自 PrivacyRedactions）；**`MemoryService` 保留既有 `memory/privacy-pending` 明文 journal 为记忆/会话删除唯一恢复源，不新增同构 pending**，仅提供 `RuntimePrivacyStores` sink 适配 + `health.privacyRecoveryFailed/Codes` 状态；各 store pending 路径固定见 §2.6 表 | **372（P0a 隐私基础设施 owner，需项目 owner 明确批准修改共享存储文件）**：`packages/approval/src/audit.ts`、`apps/desktop/electron/main/chat-session-store.ts`、`memory/store.ts`、`memory/service.ts` 及各自测试；**不再归 371 共享核心** | B-02 / B-10 / BLK-02 / BLK-03 / 复核§6-1 |
| C-11 | `problem-identity.ts` `CREDENTIAL_PATTERNS` 加入裸 `sk-` 形状（与 `shared/diagnostics/privacy-rules.mjs`/Logger `scrubCredentials` 同一正则定义/测试；见 §3.2）；`problem-identity` golden 增补 bare `sk-` case（已有 fixture 不变）；旧数据由 §3.2 投影 scrub + 旧 key 登记处理。**前置依赖**：必须先有 372 的 `shared/diagnostics/privacy-rules.mjs`（§16 step 2），371 owner 只 import 常量不修改该文件 | **371 owner（problem-identity.ts）；`privacy-rules.mjs`/`logger.ts` 归 372** | B-10 / N-08 / 复核 BLK-08 |
| C-12（文档/类型） | 确认并公开：`recordErrorSafe` 存在（失败不触发 sink，返回纯函数身份）；`onErrorRecorded(record,meta)` 的 `meta.sessionId` 是唯一 session 来源；`append` 直接调用无 trace 时 sink traceId 可能空串；`listPage` 返回含 `nextOffset`；`ErrorRecord` display `message` 已模板化 | 371 文档/类型确认 + 372 适配 | N-01/N-05/N-07 |
| C-13 | 372 只读模块 `diagnostics/error-store-readonly.ts` 直接打开 DB，不构造 ErrorStore；提供 `openReadonlyErrors`/`readProblemsWindow`（rows+totalGroups+totalOccurrences）/`readErrorStoreHealth`/`listFingerprints`（见 §2.5） | **372** | B-07 / BLK-26 |
| C-14 | `apps/desktop/electron/main/privacy-redactions.ts` 导出共享纯函数/类型：`PatternSet {patterns:Array<{hash,length,head?,tail?}>, characters:string[], physicalNewline:boolean}`、`buildPatternSet(texts): PatternSet`（与 `register` 完全同一 variants 算法：原值/JSON 转义/换行 fragment，sha256+length + 字符 sha256，无明文）、`registerPatternSet(set)`、`mergePatternSet(set)`、`redactWithPatternSet(text,set,marker)`、`containsWithPatternSet(text,set)`、`openReadOnly`/`loadPatternSet`（只读无写盘）、`loadAuditPatternSet`（见 C-15）。`matches` 公开或提供公开只读匹配方法 | **372** | BLK-01 / BLK-04 / N-07 |
| C-15 | Audit 只读适配：`loadAuditPatternSet(registryFile, auditDbOrSnapshot)` 只读解析 audit-legacy `{patterns,characters}`（无 version/physicalNewline，缺省 physicalNewline=false；若存在 `version` 必须为 1 否则 failClosed；pattern hash/length/characters 严格校验）+ 只读 SELECT `audit_redactions`/`audit_redaction_characters` 并集；`AuditStore` 增加 `applyRedactionPatterns(PatternSet)`、pending 恢复、策略 B `createReadOnlySnapshot(dest)`（WAL 在线备份快照，不改源）；`persistRegistry` 可选升级写 v1 超集 `{version:1,patterns,characters,physicalNewline:false}` 且 `loadRegistry` 兼容旧格式（无破坏迁移）。**既有 rollback 测试兼容**：pending 不清/失败只置 health.privacyRecoveryFailed 并阻断诊断导出，同进程 append/query/exportJsonl 仍正常且因 registry 已含 expected 脱敏；重启恢复成功后清 pending | **372（owner 批准修改 `packages/approval/src/audit.ts` 及测试包）** | BLK-04 / BLK-02 / B-08 / 复核§6-3 |
| C-16 | **Logger v2（372 新增，不是 main 现状）**：`Logger.event(name, fields)` typed raw 行（§3.1 精确 schema，`kind:'diag'`、`v:1`、同步写入、无 `msg/ctx`）；2MiB×5 轮转/`LOG_MAX_LINE_BYTES`/`recentLogs`/`exportRange`；**hash-only `applyRedactionPatterns(set: PatternSet): void`**（无明文，合并/验证 registry expectedPatternSet、写 journal op `'applyPatternSet'`、copy bak→tmp→rename 全段重写/验证、失败保留 journal+failClosed）；`recoverLogs()` 同时处理 Logger 自有 journal 与未带 Logger journal 的 `applyRedactionPatterns` 调用；`scrubCredentials` 对齐 §3.2 全部形状 | **372（`logger.ts` 归 372）** | BLK-06 / BLK-09 / 复核§6-6 |
| C-17 | **MemoryStore truth 文件脱敏（B-07 闭合）**：`MemoryStore.applyRedactionPatterns(set: PatternSet)`（hash-only）与 pending `<memoryDir>/.redaction-pending.json`（`{v:2,opId,store:'memory',startedAt,expectedPatternSet}`）：merge/verify memory registry → 先完成遗留 truth-batch → `allScopeFiles`/`readTruthFilesVerified` 一致发现（user/agents/projects/episodes.jsonl/episode-proposals/extraction-state）→ 逐文件 PatternSet 脱敏（等价 `redactEntryForPrivacy`，输出仍含 pattern 则 failClosed）→ `commitTruthBatch` 批量提交（身份 fence）→ SQLite memories/episodes/FTS 同步脱敏+`compact` → 验证磁盘+DB 无 pattern/character 后删 pending；失败保留 pending+failClosed；`MemoryStore.redactTexts(texts)` 同步复用此路径（不再只改 SQLite）；构造时 pending 恢复（须在 `recoverTruthBatch` 后）；不覆盖 MemoryService 明文删除 journal（专项删除目标仍由 MemoryService 重放） | **372（owner 批准修改 `apps/desktop/electron/main/memory/store.ts`/`service.ts` 及测试）** | BLK-07 |

**所有权与实施清单硬约束（含 BLK-08 前置顺序）**：
- **前置共享纯模块（372 所有，§16 step 2 先合）**：`apps/desktop/electron/main/privacy-redactions.ts`（C-14）、`apps/desktop/shared/diagnostics/privacy-rules.mjs`（credential shapes/path 规则常量）必须在 371 改核心前可被 import/编译；可由 372 单独前置 PR 合入，或同一 PR 中先提交这两文件再改 371 核心。**371 owner 不修改这两个文件**。
- **371 owner**：`apps/desktop/electron/main/problem-identity.ts`（C-11，仅 import 已冻结的 privacy-rules 常量）、`error-store.ts`/`error-store-migrations.ts`（C-09，仅 import 已冻结的 C-14 函数），测试 `apps/desktop/test/problem-identity.test.ts`、`error-store-v2.test.ts`、`error-store.test.ts`、fixtures。
- **372（需步骤 1 获得 owner 明确批准改共享文件；未批准则 P0a 不得声称 C-10/C-15 完成并重谈验收范围）**：`apps/desktop/electron/main/privacy-redactions.ts`（C-14）、`shared/diagnostics/privacy-rules.mjs`、`logger.ts`（C-16/§3.1）、`privacy-coordinator.ts`（仅非记忆秘密 register journal，无明文）、`privacy-store-adapters.ts`（`RuntimePrivacyStores`；Gate 不建 registry/不列入 registry 列表，无不存在 ChatStore）、`packages/approval/src/audit.ts`（C-10/C-15）、`apps/desktop/electron/main/chat-session-store.ts`、`apps/desktop/electron/main/memory/store.ts`（C-17）、`apps/desktop/electron/main/memory/service.ts`、`runtime.ts` 装配、以及测试 `apps/desktop/test/memory-r8-regression.test.ts`、`memory-round7-regression.test.ts`、`memory-service.test.ts`、`packages/approval/test/audit.test.ts`（必要时 `gate.test.ts`）。
- 372 只新增/修改其余诊断包文件（§11.1）。禁止 372 在诊断模块复制身份/迁移/聚合/ErrorStore；如 owner 拒绝改共享存储，只能降级为明确记录风险的单 store 顺序方案并同步缩减 §13/§16 的 C-10 验收，不能保留“C-09/C-10 全部落地”却无 owner 的矛盾。



---

## 2. 问题编号与 ErrorStore v2（消费 371；含 B-06/B-07 修正）

### 2.1 身份与 canonical（保持 371 实际）

- 372 只调用 `problemIdentity({component,errorCode,message})`；canonical 实际为 `v1|component|errorCode|normalizeMessageTemplate(message)`，sha256 hex 小写。不纳入 stack/stackTop/函数名/行号/路径/时间/session/trace/版本/alias。
- 不存 `problem_code` 列；展示码纯函数派生：`problemCodeOf(fp)`=`E-`+前 12 hex 大写；`resolveProblemCodes(allFingerprints)` 按 12 hex 前缀分组，同前缀 >1 不同 fp 统一扩 16 hex；输入必须为**全库 distinct fingerprint 集合**（UI/IPC/worker 导出/历史/按编号查找共用同一 map）。无碰撞时跨安装一致；碰撞时编号依赖本地库集合，包内以 `(problemCode, fingerprint)` 双键定位；复制/提示附 fingerprint。正则 `^E-(?:[0-9A-F]{12}|[0-9A-F]{16})$`；16 hex 仍碰撞（极端 fixture）按 N-17 处理：`range='problem'` 匹配 >1 时返回 `DIAG_UNKNOWN_PROBLEM` 并要求完整 fingerprint 定位，不随机选一个。

### 2.2 ErrorStore v2 schema/迁移（实际 371 已闭合，保留）

- Schema：`error_events(id TEXT PRIMARY KEY, message TEXT NOT NULL, source TEXT NOT NULL, created_at INTEGER NOT NULL, read INTEGER NOT NULL DEFAULT 0, fingerprint TEXT NOT NULL, component TEXT NOT NULL, error_code TEXT NOT NULL, message_template TEXT NOT NULL, occurrences INTEGER NOT NULL DEFAULT 1, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, last_trace_id TEXT)`；唯一索引 `idx_error_events_fingerprint` + `created_at/last_seen/error_code`；不存 `problem_code`/alias。
- 唯一迁移器 `error-store-migrations.ts`：单事务重建表，fresh/migrated 列约束/默认值/索引完全一致（`fingerprint NOT NULL` 唯一）；旧 storm（`session-content-policy`/`knowledge-scrub*`）按 fingerprint 折叠（occurrences/first/last），整组仅风暴来源默认 `read=1`，混非风暴保留未读/read 语义；无法归一化旧行落 `component:'unknown'`+稳定 legacy template；旧 id/trace 安全化。旧 JSONL `serialize-error` marker 由 371 producer 侧 `packages/agent-host/src/session-content-policy.ts` 中性化（无独立 ledger 文件；本稿按实际语义描述，见 N-12）。
- `upsert`/`append`：旧式 `append` 自动 `problemIdentity` 派生；同 id 保留首条（不覆盖；不要求 health 字段，见 N-03 修订）；同 fingerprint 不同 id 更新最新 `id/message/created_at`、`occurrences+1`、`first_seen/last_seen`、`last_trace_id=最新`；read 冷却：`existing.read===1 && now-existing.last_seen<=24h` 保持已读，否则未读；新行 `read=0, occurrences=1`。`prune()` 只在 `upsert`/维护路径，按 `created_at < now-30d`（文档明确；若未来改 last_seen 需 371 决策）。
- 展示 `message` 由 371 upsert 归一为模板（与 `message_template` 同源），UI/通知/导出均不得输出原始未脱敏 message；372 文档与测试按此写。

### 2.3 `recordError`/`recordErrorSafe`/sink（消费 371）

- `recordError` 返回权威 `RecordedError`（含 `id/errorId/problemCode/fingerprint/component/errorCode/message/messageTemplate/occurrences/firstSeen/lastSeen/traceId/lastTraceId/created/updated/record`）；`recordErrorSafe` 用于转发路径，写库失败时返回纯函数身份并保留用户可见错误（不触发 sink）。
- `onErrorRecorded(record, meta)` sink：372 在 `main/index.ts` 注册，写 `Logger.event('error.recorded', {component,errorCode,fingerprint,problemCode,traceId,sessionId?})`（无消息文本）；`sessionId` 取 `meta.sessionId`，`traceId` 必须匹配 `^[A-Za-z0-9-]{16,64}$`（空/非法则生成一个 operation UUID 或跳过，不写空 trace）；sink 失败不影响写入/用户错误。断言所有错误入口（ipc/index/runtime/workflow/connector/update/doc parse/platform/generic runtime_error）均走 `recordError`/`recordErrorSafe`，无新增直接 `append`。
- `listPage` 必需，返回 `{items,totalGroups,unreadGroups,hasMore,nextOffset}`；**`nextOffset` 是服务端已消费前缀**，ErrorProvider/`loadMore` 必须用它而非本地 `records.length`（乐观行/页外 notifier 会让二者分叉）；`ErrorsValue` 保留 `unreadCount` prop（如需 `unreadGroups` 可加别名，不破坏旧测试）；Shell aria-label 保持 `通知 · 未读问题组 N（共 M 组）`。

### 2.4 模板 tokenizer 与模板域（B-06 闭合）

- 372 **不重算**身份；`errors.jsonl.messageTemplate` 直接取 371 `message_template`。
- 371 实际 `normalizeMessageTemplate` 输出 token：`<PATH>`、`<FILE>`、`<URL>`、`<EMAIL>`、`<QUOTED>`、`<TIME>`、`<ID>`、`<HEX>`、`<REDACTED>`、`<N>`；超长按 512 **字符**截断加 `…`；**不产出 `<TEXT>`**（`<TEXT>` 仅 `error-store-migrations.ts:172-188` 的无法归一化 fallback 常量）。`<USER>/<DATA>/<WORKDIR>` 仅由 372 session/path-fold 域产生。设计/verify **不得**把 `<TS>` 当 token，不得假定 ErrorStore 输出 `<TEXT>`。
- 统一 token 集合（`shared/diagnostics/schema.mjs` 导出）：
  - `ERROR_TEMPLATE_TOKENS = ['<PATH>','<FILE>','<URL>','<EMAIL>','<QUOTED>','<TIME>','<ID>','<HEX>','<REDACTED>','<TEXT>','<N>']`（`<TEXT>` 兼容迁移 fallback）；
  - `SESSION_FOLD_TOKENS = ['<USER>','<DATA>','<WORKDIR>', ...ERROR_TEMPLATE_TOKENS]`（实际会出现的子集由 path-fold 输出，验证允许全集）；
  - manifest `redaction.tokens` 固定输出两集合并集（排序固定、无 `<TS>`）。
- `normalizeMessageTemplate` 的凭据形状加裸 `sk-`（C-11，§3.2）；golden fixture 增补含 `<EMAIL>/<TIME>/<URL>/<QUOTED>/<HEX>` 与裸 `sk-` 的 case；builder→verify 用真实 ErrorStore 模板端到端验证不被误杀。

### 2.5 只读导出模块（BLK-26/B-07）

新增 `apps/desktop/electron/main/diagnostics/error-store-readonly.ts`（纯函数，**不 import/构造 ErrorStore**，只 import `problem-identity.ts` 纯函数与 schema 常量）：
- `openReadonlyErrors(dbPath)`：`new Database(dbPath,{readonly:true,fileMustExist:true})` + `PRAGMA query_only=ON`（连接级）+ 只 SELECT；不 DDL/PRAGMA 写/prune/VACUUM；不创建 `-wal/-shm`（errors.db 为 rollback）；错误映射 `DIAG_ERROR_STORE_UNAVAILABLE`。
- `readProblemsWindow(dbPath,{from,to}) -> {rows, totalGroups, totalOccurrences}`：
  - `rows`：`SELECT <SELECT_COLUMNS> FROM error_events WHERE last_seen >= ? AND first_seen <= ? ORDER BY last_seen DESC, fingerprint ASC LIMIT 5000`；
  - 同一 WHERE 做 `SELECT COUNT(*) AS totalGroups, COALESCE(SUM(occurrences),0) AS totalOccurrences FROM error_events WHERE last_seen >= ? AND first_seen <= ?`；
  - 全库 `SELECT DISTINCT fingerprint FROM error_events` 或调用 `listFingerprintsReadOnly` 等价 SELECT，调用 371 `resolveProblemCodes(allFps)` 生成 `fp→problemCode`；窗口过滤不改变解析集合。
- `readErrorStoreHealth(dbPath) -> {ok:boolean,count:number|null,lastSeenMax:number|null,errorCode?}`（只读；失败 `ok:false` 不抛给用户原文）。
- 若采用主进程方案 C：只允许使用**已构造**的 `rt.errors` 纯 SELECT 方法或上述只读连接在 main 查询小结果（≤5000 行+聚合），不 `new ErrorStore`、不调用 `list()`/`prune`；需实测主线程延迟 <20ms。
- 安全门：若任一 store pending/journal（`<errorsDb>.redaction-pending.json`、`<auditDb>.redaction-pending.json`、`<sessionsDb>.redaction-pending.json`、`<memoryDir>/.redaction-pending.json`、`<logsDir>/.rewrite-journal.json`、`<dataDir>/privacy-register-journal.json`、memory `privacy-pending`/`.privacy-write-block.json`/`privacyJournalFailure` 未完成）存在、或 `snapshot.health.privacyRecoveryFailed=true`（内部 ErrorStore `redactionRecoveryFailed`/Logger `rewriteFailClosed`/MemoryService failure 均映射进此字段与 `privacyRecoveryCodes`，snapshot 不另设同义顶层字段），worker/只读导出/预览必须失败为 `DIAG_ERROR_STORE_UNAVAILABLE`/`DIAG_PRIVACY_VERIFY_FAILED`（可重试），不得读取未完成隐私恢复的库/日志；恢复成功删除标记后且 health false 才允许查询/导出。`health.privacyRecoveryFailed/Codes` 必须由 main snapshot 传入并在 export service 入口再次校验（不依赖 worker 文件系统可见性）。
- 测试：预置 31 天旧行与未读行 DB，预览/导出前后 `errors.db` 字节/mtime/行数/目录文件（无新增 `-wal/-shm`）不变；静态断言 worker/readonly 不 import ErrorStore；>5000 组聚合正确。

### 2.6 `ErrorStore.redactTexts` 崩溃恢复、多存储适配与单一恢复源（B-02 + 复核 BLK-01/02/03 闭合）

- **共享期望 PatternSet（BLK-01）**：`buildPatternSet(texts)` 在改动任何文件/DB 前纯内存计算：`patterns` 为 `PrivacyRedactions` 完全相同的 variants（原值、`JSON.stringify(value).slice(1,-1)`、多行时按 `\r\n|\r|\n` 拆分 fragment 及其 JSON 变体）去重排序后的 `{hash:sha256(variant), length:variant.length}`；`characters` 为所有字符的 sha256 列表；`physicalNewline` 布尔；**无明文、可持久化**。`register`、journal、pending、`mergePatternSet` 全部复用同一函数/结果，避免变体漂移。
- **单 store C-09（ErrorStore，371 owner）**：
  1. 取进程内隐私锁；`const set = buildPatternSet(texts)`；写 pending `${dbPath}.redaction-pending.json`（0600，`{v:2,opId,store:'errors',startedAt,expectedPatternSet:set}`，temp+fsync+rename+目录 fsync）；写失败则中止不改 registry/DB，记录 health/抛错。
  2. `redactions.mergePatternSet(set)` 原子写 registry（若 registry 原缺); 若写失败/校验 registry 缺任一 expected pattern/character → 保留 pending、`redactionRecoveryFailed=true`、failClosed；**不得假装旧数据安全**。
  3. 单事务读取全部列→`applyRedactionPatterns(set)` 脱敏 `id/message/source/message_template/last_trace_id`（保留 fingerprint/component/error_code/occurrences/times/read/索引/user_version；主键冲突 failClosed；DELETE/INSERT；WAL checkpoint 如非 WAL 忽略；VACUUM；验证所有列无 patterns/characters）；
  4. 验证通过才删 pending；失败保留 pending 并置 health failClosed。
  5. **恢复**：`ErrorStore` 构造/迁移完成后若 pending 存在：读取当前 registry（只读/若不存在可创建）→ 把 `expectedPatternSet` 缺失的 pattern/character **以 hash 形式**合并进 registry（不需明文）并原子写；再执行 `applyRedactionPatterns(expectedPatternSet)` 全列重写+验证；成功后才删 pending；任一 registry 写失败/验证失败 → 保留 pending、`redactionRecoveryFailed=true`、failClosed（导出返回 `DIAG_ERROR_STORE_UNAVAILABLE`/`DIAG_PRIVACY_VERIFY_FAILED`，错误中心可见）。即使旧 registry 为空，只要 pending 含 expectedPatternSet 也能正确清理旧 errors.db 中的 secret，不会出现“旧 registry 验过→清标记→明文留存” fail-open。
- **C-09/C-10 所有 store 的 pending 路径与接口（明确清单）**：

| Store | Registry 文件 | Pending/journal 文件（无明文，均 0600 temp+fsync+rename） | 恢复/应用 API |
|---|---|---|---|
| Logger | `<logsDir>/privacy-redactions.json` (v1) | `<logsDir>/.rewrite-journal.json`（§3.1，含 expectedPatternSet + 删除目标） | `recoverLogs()` + **C-16 `applyRedactionPatterns(PatternSet)`** |
| ErrorStore | `<errorsDb>.privacy-redactions.json` (v1) | `<errorsDb>.redaction-pending.json` | C-09 `applyRedactionPatterns(PatternSet)` |
| AuditStore | `<auditDb>.privacy-redactions.json` (audit-legacy/v1) + audit DB 两表 | `<auditDb>.redaction-pending.json` | C-10/C-15 `applyRedactionPatterns(PatternSet)`（健康/导出门控，**不阻断同进程 append/query/exportJsonl**，§8.2） |
| ChatSessionStore | `<sessionsDb>.privacy-redactions.json` (v1) | `<sessionsDb>.redaction-pending.json` | C-10 `applyRedactionPatterns(PatternSet)`（只负责脱敏，不负责删除目标；删除目标由 MemoryService pending 重放） |
| MemoryStore | `<memoryDir>/privacy-redactions.json` (v1) | `<memoryDir>/.redaction-pending.json` | C-17 `applyRedactionPatterns(PatternSet)` **重写全 truth 文件+SQLite/FTS**（非仅 SQLite） |
| MemoryService（记忆/会话隐私删除） | —（经各 store） | `<memoryDir>/privacy-pending/<sha256(sessionId)>.json`（**既有明文 texts 例外**，见下；不新增同构 pending） | `loadPendingPrivacyJournals`/`resumePendingPrivacy` |
| 非记忆秘密登记协调器 | — | `<dataDir>/privacy-register-journal.json`（仅 hash，无明文） | `privacy-coordinator.recoverRegisterJournal()`（含 Logger hash-only apply） |

- **单一恢复源（BLK-03，与既有 MemoryService 明文 journal 兼容）**：
  - **记忆/会话隐私删除的唯一恢复源 = 既有 `MemoryService` 的 `memory/privacy-pending/<sha256(sessionId)>.json`**（`memory/service.ts:1183-1216` 既有格式 `{version:1,sessionId,texts,memoryIds,workspacePaths}`，0600、truth 路径身份 fence、零写删除、`readPrivacyJournal` 校验；`memory-r8-regression.test.ts:543` 断言其含 secret 是既有契约，**保留不变**）。**禁止**为 memory 隐私删除再创建 v2.2 的 `privacy-delete-journal.json` 或第二套无明文 journal；`MemoryService` 仍先 `persistPendingPrivacy` 再调用各 sink（gate/audit/errors/chatSessions/chatStore/logger），全部成功后才 `clearPendingPrivacy`；任一 sink 失败保持 pending 并重试（现有 `resumePendingPrivacy` 语义）。**C-10 store pending 只负责脱敏登记/重放，不负责任务删除目标**；ChatSession/Memory 删除目标由 MemoryService 明文 pending 重放；直接调用 `privacyDelete` 的内部测试须经 MemoryService 或显式传目标。
  - **MemoryStore truth 文件覆盖（BLK-07）**：C-17 `MemoryStore.applyRedactionPatterns(set)`/`redactTexts` 必须按 §1.4 C-17 重写 `memory/user.json`、`memory/agents/*.json`、`projects/*.json`、`episodes.jsonl`、`episode-proposals/*`、`extraction-state.json` 等全部 truth 文件（经 `recoverTruthBatch`→`allScopeFiles`/`readTruthFilesVerified` 身份 fence→PatternSet 脱敏→`commitTruthBatch`）并同步 SQLite/FTS/`compact()`；不得只改 DB；失败保留 pending+failClosed；磁盘 truth/DB 字节验证无 pattern/character 后才删 pending。
  - **Sink 内部自恢复与 Gate 边界**：每个 store 的 C-09/C-10/Logger 方法按本节/§3.1 先写自己的 expectedPatternSet pending/journal 再改 registry/数据；即使 MemoryService pending 在，单个 store 崩溃/失败仍由自身 pending+expectedPatternSet 恢复；MemoryService 恢复时重传 texts，触发各 store 幂等 `mergePatternSet`/重写，双重保障不矛盾。**Gate 无独立 registry/apply**：不列入多 registry 列表；普通登记经 `gate.redactTexts(texts)` 委托 Audit，hash-only 恢复时重启后内存 proposals 不存在，只需 AuditStore apply/健康检查（可 no-op 记录），`RuntimePrivacyStores` 不包含不存在的 ChatStore。
  - **新协调器仅处理非记忆秘密**（平台 `onSecret`、provider/RAG key 等，替换 v2.2 的 `privacy-delete-journal.json`）：`apps/desktop/electron/main/privacy-coordinator.ts` 的 `registerRuntimeSecret(texts, {sourceKeyRef})`：先 `buildPatternSet(texts)` → 写 `dataDir/privacy-register-journal.json`（0600，`{v:1,opId,startedAt,sourceKeyRef:{providerId?:string,backend?:string,kind:'platform'|'provider'|'rag'},expectedPatternSet,steps:[{store,state}]}`，无明文）→ 依次对各 store `mergePatternSet(set)` + `applyRedactionPatterns(set)`（Logger 走 C-16 hash-only `applyRedactionPatterns` 或带明文的 `registerSecret`（均写到自己的 journal）；provider/platform 只登记 hash/应用，无目标行删除；Audit/ChatSession/MemoryStore/ErrorStore 各自 pending/apply；MemoryService/Gate 无需新增 pending）→ 每步标 done → 全部成功删 journal；**Logger step 完成条件**=Logger 自有 journal（若有）已恢复且 `logger.applyRedactionPatterns(expectedSet)` 验证全部段无秘密并置成功；失败/崩溃保留 coordinator journal，启动 `recoverRegisterJournal()` 用 journal 中的 `expectedPatternSet`（纯 hash）按 store 分派调用：Logger 若 `.rewrite-journal.json` 存在先 `recoverLogs()`，再调用 `logger.applyRedactionPatterns(expectedSet)`（幂等）；其他 store `mergePatternSet`+`applyRedactionPatterns`；全部完成才删 coordinator journal；失败 failClosed `privacyRecoveryFailed`。若还持有 keyRef 可在 keyring 取回 key 重算（可选），取不到也能用期望集合完成。
  - **启动恢复顺序（按 main 真实构造顺序，复核§6-2/§6-17）**：`index.ts:265` 先构造 Logger；`runtime.ts:294-302` 顺序构造 audit/gate/chatSessions/errors/MemoryService（MemoryStore 在 MemoryService 构造器内）。固定逻辑顺序：① **Logger 构造**（加载 registry；执行 `recoverLogs()` 处理 Logger 自有 journal/failClosed；此时若 coordinator journal 尚未处理，不声称已处理 coordinator 期望集）；② **store 构造自恢复**：Audit/ChatSession/ErrorStore 各自 pending；MemoryService 构造先 `loadPendingPrivacyJournals` → 构造 `MemoryStore`（MemoryStore 构造先 `recoverTruthBatch`/自身 pending，再暴露给 service）→ `registerPendingPrivacySinks` 延后到 store 构造后/幂等 → `resumePendingPrivacy()`（仅当非 privacyJournalFailure）；③ **`privacy-coordinator.recoverRegisterJournal()`**：先处理各 store（含 Logger 先 `recoverLogs()` 再 `applyRedactionPatterns(expectedSet)`），全部通过后清 coordinator journal；④ 之后任何 `diagnosticsPreview/diagnosticsExport` 先检查所有 store pending/journal/health `privacyRecoveryFailed`（含 MemoryService privacyJournalFailure/write-block/truth-batch），任一未恢复即拒绝（`DIAG_PRIVACY_VERIFY_FAILED`/`DIAG_ERROR_STORE_UNAVAILABLE`，错误中心可见可重试），绝不读/导出未验证数据。
  - **AuditStore 既有 rollback 测试兼容（复核§6-3）**：`AuditStore.redactTexts` 注入 DB UPDATE 失败时仍抛错（现有测试期望）；pending 保留、health.privacyRecoveryFailed=true 阻断诊断预览/导出；同进程 `append/query/exportJsonl` 仍正常工作并因 registry 已含 expected 脱敏；重启构造时恢复 pending 并清标记；不把 AuditStore 读写改为抛错。
  - **测试**：① 崩溃/异常在 `pending/journal 写后、registry 写前/registry 写失败（mock ENOSPC/EACCES）` → 重启必须用 expectedPatternSet 合并 registry 并清掉旧数据秘密，或保留 pending failClosed，**不得清标记后放行**；② Logger `redactSession` 部分段替换后重启仍删除目标 session 行（journal 记 `targetSessionId`）；③ **coordinator journal 写后、Logger journal 写前崩溃，旧日志含任意（非凭据形状）已登记秘密 → 重启后 logger hash-only apply 重写旧日志/verify，或保留双 journal failClosed，绝不清 coordinator journal 放行**；④ **MemoryStore truth 文件测试**：provider/RAG/platform 秘密保存/隐私删除后断言 `memory/user.json`、`memory/agents/*.json`、`projects/*.json`、`episodes.jsonl`、`memory.db`（只读重开）无 secret，重启/reconcile/重建索引仍无；truth 写入中途崩溃（truth-batch/pending）恢复；⑤ 既有 `memory-r8-regression.test.ts`/`memory-round7-regression.test.ts`/`memory-service.test.ts`/`audit.test.ts` 全绿（含 pending 含 secret 断言与 Audit rollback 兼容），新增“memory pending + store pending + register journal 共存/单方崩溃”测试；⑥ 断言新增 `privacy-register-journal.json`、各 store pending、registry、Logger journal 全文件不含明文，仅既有 `memory/privacy-pending` 允许含 texts（文档/测试明确例外）。


---

## 3. Logger / PrivacyRedactions / 凭据（B-01/B-10）

### 3.1 Logger v2（372 新增 event/typed/轮转/hash-only apply）与 journal（B-01 + BLK-06/09 闭合）

- **事实校正（BLK-09）**：main 49c9d16f 的 `logger.ts`（233 行）**只有** `log`/`export`/`registerSecret`/`redactSession`/`redactMemoryPromptLogs`，无 `event()`、无 typed 行、无轮转；以下 `event()`/typed raw 行/轮转段/`applyRedactionPatterns`/journal v3 全部是 **372 新增（C-16）**，不是保持现有行为。现有 `log()` 语义/旧行格式必须兼容。
- 常量：`LOG_MAX_BYTES=2 MiB`、`LOG_MAX_SEGMENTS=5`（active + `.1..4`，总 ≤10 MiB）、`LOG_RETENTION_DAYS=7`、`LOG_MAX_LINE_BYTES=64 KiB`；命名 `sparkii.log.jsonl` + `sparkii.log.1.jsonl`…`.4.jsonl`。
- **同步临界区**：`log()`/`event()` 在任何 `await` 前同步完成 append/轮转/重写；`event()` 与现有 `log()` 一样保持 `async` 外壳但同步写盘、返回 `Promise<void>`（写盘异常捕获不阻断主流程但计 health/占位，不抛未处理 rejection）；保留 `malformedPlaceholder`/R7/转义/多行/凭据/平台 secret/重启测试；单行超限写占位行 `{ts,level,msg:'[oversized log line omitted]',ctx:{}}` 并计 health；轮转 rename 失败重试 1 次后写占位+`rotationDegraded` health（原文件保留，下次重试）；清理 >7d/超段历史。
- **`Logger.event(name, fields)` 冻结契约（BLK-09）**：
  - 签名：`async event(name: string, fields: LoggerEventFields = {}): Promise<void>`；`name` 必须匹配 `^[A-Za-z0-9_.:-]{1,80}$`（否则不写行/记 health 并抛 TypeError）；`fields` 只允许固定字段：`level?: 'debug'|'info'|'warn'|'error'`（缺省 `'info'`）、`component?: string`（缺省 `'unknown'`，正则/枚举校验）、`phase?: string`（白名单/≤32）、`outcome?: 'ok'|'fail'|'blocked'|'canceled'|'truncated'|'unknown'`、`traceId/sessionId/profileId/agentId/taskId/actionId/requestId?: string`（均校验 ID 正则 `^[A-Za-z0-9._:-]{1,128}$`）、`errorCode?`（ERROR_CODE_RE/≤64）、`problemCode?`（PROBLEM_CODE_RE）、`fingerprint?`（`^[0-9a-f]{64}$`）、`durationMs?/count?`（有限非负数字）、`attrs?: EventAttrs`（仅 `EVENT_ATTRS` 白名单键，枚举/布尔/数字/≤128 字符串，禁止自由文本）。
  - **raw typed 行 schema**（固定字段顺序、无 `msg/ctx`、随轮转写入段文件）：`{v:1, ts:<Date.now()>, kind:'diag', level:<fields.level??'info'>, component:<fields.component??'unknown'>, event:<name>, ...仅存在的白名单顶层 fields（phase,outcome,traceId,sessionId,profileId,agentId,taskId,actionId,requestId,errorCode,problemCode,fingerprint,durationMs,count）, attrs?: {...仅白名单}}`；整行经 `redactLine` 同样过 shape scrub + registry redaction + `outputPreservesSecret` 验证，单行 ≤64KiB（超限占位行并计 health）；`ERROR_RECORDED` 行固定由 `logger.event('error.recorded',{component,errorCode,fingerprint,problemCode,traceId,sessionId?})` 产生，顶层 `fingerprint/errorCode/traceId` 可被 worker 直接解析（无 message）。
  - **`SCHEMA_KEYS`** 扩展固定键包括 `v,ts,kind,level,component,event,phase,outcome,traceId,sessionId,profileId,agentId,taskId,actionId,requestId,errorCode,problemCode,fingerprint,durationMs,count,attrs`（固定键名不被动态键拦截；所有值仍 `redactValue`/字符验证）。
  - 旧 `Logger.log({level,msg,ctx})` 行继续写 `{ts,level,msg,ctx}`（现有行为保留）；轮转/重写同时处理旧行与 typed 行（按行解析，不混格式）。
- **hash-only `Logger.applyRedactionPatterns(set: PatternSet): void`（BLK-06 闭合）**：
  - 372 新增公共入口（与 `registerSecret`/`redactSession` 共用同一 journal/重写引擎，op `'applyPatternSet'`）：① 若 `health.failClosed` 保留 failClosed；② 取同步锁；③ 将 `set` 以 hash 形式 `mergePatternSet` 入 logs registry 并读回校验全部 expected pattern/character 存在（不写明文；registry 写失败→不写 journal/不改段，置 failClosed 并抛错/返回失败）；④ 写/复用 `logs/.rewrite-journal.json`（v3，含 `op:'applyPatternSet'`, `expectedPatternSet:set`, 段列表；无删除目标；无明文）；⑤ 对全部保留段按 copy bak→tmp→rename 重写（逐行 `redactLine`）+ `outputPreservesSecret` 验证；⑥ 全部通过后才删 journal/`.bak`；失败保留 journal+failClosed。
  - **幂等/无日志文件场景**：无日志文件/目录为空且无需脱敏时允许返回成功（沿用 `logger.test.ts:152-159` 非抛兼容）；若日志路径不可读/非目录导致无法验证且 set 非空，不能声称成功，置 failClosed，由 coordinator 保留 journal/健康阻断；重复调用是幂等的（已无秘密时只验证不丢内容）。
  - **恢复调用**：`recoverLogs()` 只处理 Logger 自有 journal；coordinator 恢复必须调用 `applyRedactionPatterns(expectedSet)`（见 §2.6）。若 `.rewrite-journal.json` 存在，协调器先 `recoverLogs()` 再调用 hash-only apply（幂等）。
  - 测试：`event()` typed 行写入/轮转段（2MiB×5）与旧 log 行共存、raw schema 字段白名单/非法字段/超 64KiB 占位、`applyRedactionPatterns` 无明文重写旧日志/部分段崩溃/registry 写失败 failClosed/无日志兼容、`scrubCredentials` 5 形状。

- **journal 先于 registry 且含期望 PatternSet + 删除目标（BLK-01 修复）**：
  - 顺序固定：① 取同步锁；若 `health.failClosed` 则 `log/event` 不追加（写占位或丢弃并写 health，绝不写明文），显式 register/redact 抛错/返回失败；
    ② 取 `opId=randomUUID()` 与段列表（当前存在的 active+历史段，固定顺序 active→.1→.2→…）；
    ③ 对 `registerSecret`/`redactSession`：先 `buildPatternSet(values/texts)`（纯 hash/字符 sha256/physicalNewline，无明文）；对 `redactMemoryPromptLogs` expectedPatternSet 为空集；对 C-16 `applyRedactionPatterns(set)` 直接使用传入 `set`（已由调用方/coordinator 构建，无明文），journal `op:'applyPatternSet'` 无删除目标；
    ④ 写 `logs/.rewrite-journal.json`（0600，`{v:3,opId,op,phase:'prepared',targetSessionId?（仅 redactSession，不含正文/秘密，0600 本地 journal）,deleteSelector?（memory prompt 行）,segments:[{name,tmp,bak}],expectedPatternSet:{patterns,characters,physicalNewline},registry:{file:'privacy-redactions.json',format:'privacy-v1'}}`）——temp+fsync+rename+目录 fsync；写失败则中止（**不改 registry、不改段**），记 health 并抛出/返回 fail-closed；
    ⑤ 再 `PrivacyRedactions.mergePatternSet(expectedPatternSet)`（仅在 registerSecret/redactSession；原子 temp(0600)+fsync+rename，temp 名 `.privacy-redactions.<opId>.tmp`）；随后读回校验 registry 包含全部 expected pattern/character（缺任一或写失败 → **不清 journal**，置 failClosed 供恢复/重试；不改变段）；
    ⑥ 生成所有段唯一 `.<segment>.<opId>.tmp`，逐行 `redactLine`（含凭据 shape scrub + registry redact）+ `outputPreservesSecret` 验证；`redactSession` 同时按 `targetSessionId` 过滤删行、`redactMemoryPromptLogs` 按 deleteSelector 删行；
    ⑦ 每段 copy 原段→`.bak`（**copy，不 move**；原段不消失），fsync，然后 `rename(tmp,原段)` 原子替换；全部替换后验证所有段 `outputPreservesSecret`，成功删除 `.bak` 与 journal；任何异常/崩溃走恢复。
- **恢复规则（确定性 + 期望 PatternSet 合并 + 无条件校验）**：
  - `Logger` 构造后或首次写入前同步执行 `recoverLogs()`（无论是否 journal/残留都执行一次全保留段检查）：
    1. 若有 journal：**先处理 expectedPatternSet**：读取当前 registry（若存在），若缺任一 expected pattern/character，则以 hash 形式 `mergePatternSet(expectedPatternSet)` 原子写 registry（不需明文；registry temp 写失败则保留 journal + `health.failClosed=true`，绝不继续清理 journal）；清理/忽略本 op 的 registry temp 仅在 registry 已验证含 expected 或成功合并后（registry temp 仅 hash 无明文）；
    2. 段恢复：原段缺失且 `.bak` 存在 → 先恢复 `.bak`；原段与 `.bak` 都存在 → 保留原段（后续重写验证）并验证后删 `.bak`；删除 journal 列出的 `.tmp`；清理 journal 列出的孤儿 `.bak`（段验证通过后）；不删除非本 op 文件；
    3. **重放删除语义**：若 `op==='redactSession'`，按 journal `targetSessionId` 过滤全部保留段（ctx/top-level sessionId 行删除，幂等）；若 `op==='redactMemoryPromptLogs'`，删除 `msg==='memory prompt block appended to saddle'` 普行并保留 typed event；然后对全部保留段执行 `redactLine`+`outputPreservesSecret`（用 registry 含 expected 后的 pattern 集；若仍含秘密则按 journal 流程重写全部段再验证，最多 3 轮后 failClosed）；
    4. 只有 expectedPatternSet 已完整进入 registry、所有段验证通过且删除目标已重放后，才删除 journal/`.bak`；若 registry 无法写入/期望 hash 无法合并/验证失败 → 保留 journal + `health.failClosed=true`（`rewriteFailClosed=true`/`privacyRecoveryFailed=true`），禁止追加未验证日志/禁止导出，等调用方重试 registerSecret/redactSession（带明文重试后可完成）；
    5. **兼容现有测试**：`log file path` 是目录/ENOENT/空日志/无秘密场景不因 recoverLogs 抛构造器异常；`Logger.log` 继续非阻塞捕获写盘错误（`logger.test.ts:152-159` 保持 export `''`）；仅真实秘密/期望 PatternSet 恢复失败 failClosed/显式 register/redact 返回失败。
  - 崩溃注入测试新增：`journal 写失败`、`journal 写成功后 registry 写前/registry 写失败(ENOSPC/EACCES)`、registry 写后 tmp 前、部分 tmp、copy bak 中、部分替换、原段+bak 并存、删 bak 前、删 journal 前、恢复失败 failClosed；`redactSession` 部分段已替换后恢复必须仍删目标 session 行；每例重启后无秘密、无内容丢失/重复、health 正确；现有 logger.test.ts 全绿。
- `redactSession`: 过滤 `entry.ctx?.sessionId===sessionId || entry.sessionId===sessionId`（typed event 顶层），journal 记录 `targetSessionId`（本机 0600，不含正文/秘密）并在恢复重放；`redactMemoryPromptLogs`: 删除旧 `msg==='memory prompt block appended to saddle'` 行、保留 typed event，journal 记录 `deleteSelector`；`privacy-redactions.json` 保持 `version:1`+top-level keys 不变，pattern 可选 `head/tail`（字符 sha256）；旧 reader 忽略额外字段；`recentLogs` 末段≤1 MiB/200 行白名单投影；`export/exportRange` 有界只读。

### 3.2 凭据形状与 provider/RAG 秘密（C-11/B-10 闭合）

- 统一 credential 形状集合（`shared/diagnostics/privacy-rules.mjs` 导出 `CREDENTIAL_SHAPES`，371 `problem-identity.ts`/Logger `scrubCredentials` 对齐，测试断言三处对同一 fixture 结果一致）：
  1. `/(?:sk-spk-|spk_)[A-Za-z0-9_-]+/gi` → `<REDACTED>`（平台票）；
  2. `/\bsk-(?!spk-)[A-Za-z0-9_-]{8,128}\b/g` → `<REDACTED>`（裸 `sk-...`，有界避免误伤普通短词；如 `sk-proj-...` 也匹配）；大小写按实际 key 形状（可 case-sensitive 仅小写 `sk-`，或加 `i` 但测试短词 `sk-learn` 这类需要长度/上下文判定；本稿规定 case-sensitive `\bsk-` 且 token 总长 ≥11，避免把 `sk-learn` 等普通词误杀；如需兼容大写 provider key 由 `api_key=` 赋值规则覆盖）；
  3. `/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi` → `<REDACTED>`；
  4. `/\b(api[_-]?key|password|passwd|secret|token|authorization)\s*[:=]\s*[^\s,;]+/gi` → `$1=<REDACTED>`；
  5. 连接串 userinfo `[A-Za-z0-9._%+-]+:[^@\s]+@[A-Za-z0-9.-]+` → `<REDACTED>`。
- `problem-identity.ts` 在 normalize 前先跑上述凭据形状（含裸 `sk-`），再 `MARKER_RE`、路径/引号/URL/email/time/id/hex/number；顺序保持不破坏现有 golden（golden 中 `api_key=sk-live-secret` 仍输出 `api_key=<REDACTED>`；新增 bare `sk-...` fixture）；
- `Logger.scrubCredentials` **对齐全部 5 种形状**（补齐裸 `sk-`、赋值、连接串 userinfo，不只原三形状；写盘前先 scrub 再 registry redact）；`privacy-rules.mjs` 的 `findPrivacyViolations` 使用同一形状集（静态 fail-closed 检测）；三处单元测试同一正反 fixture（`sk-12345678`、`sk-proj-...`、`sk-learn` 不误杀、`spk_`、`sk-spk`、Bearer、赋值、userinfo）；parity 测试比较**命中的子串集合**（Logger marker 为 `[已删除]`、problem-identity 为 `<REDACTED>`，不比较输出字面）。
- **provider/RAG/平台秘密登记**：`runtime.ts` 的 `keyStore.setKey`、知识库 `setKnowledgeToken`、PlatformLlm `onSecret` 统一调用 `privacy-coordinator.registerRuntimeSecret(texts,{sourceKeyRef})`（§2.6）：把秘密 **PatternSet hash** 登记到实际有 registry 的 store：`Logger`（C-16 hash-only/registerSecret）、`ErrorStore`（C-09）、`AuditStore`（C-15）、`ChatSessionStore`（C-10）、`MemoryStore`（C-17，**含 truth 文件+SQLite**）；**Gate 无独立 registry/apply**（不列入 registry 列表；普通登记经 `gate.redactTexts(texts)` 委托 Audit，重启后内存 proposals 不存在，hash-only 恢复只需 AuditStore apply/健康检查或 no-op 记录）；`RuntimePrivacyStores` 不包含不存在的 ChatStore；journal 为 `privacy-register-journal.json`（无明文、仅 expectedPatternSet+keyRef）；失败不阻断登录但记 health/错误中心（失败保留 journal/failClosed，待重试/启动恢复，与现 onSecret 一致）；不把明文写任何 journal/日志/诊断包。测试自定义 provider key 保存后旧 error/log/session/audit/**memory truth 文件+DB** 记录被脱敏，且新日志不再出现明文。
- **旧数据/旧 keyring 的裸 `sk-`（N-08 + 复核§6-4）**：① 启动/首次导出前 `registerExistingKnownKeys()`：只读枚举 **`BUILTIN_PROVIDER_IDS`（`provider-catalog.ts:3-21` 18 项内置 id）+ `settings.providers` + `activeProviderId` + `RESERVED_KNOWLEDGE_PROVIDER_IDS`（`sparkiirag`/`sparkiionto`，`provider-catalog.ts:30`）** 对应的 keyring key（`apiKey.<id>`/legacy 名/`knowledge:sparkiionto`，`settings.ts:183-195`；能取到的），调用 `registerRuntimeSecret` 登记（不打印 key；不只枚举 active）；PlatformLlm 控制器加载 key 时既有 `onSecret` 继续覆盖；② builder/worker 投影时对所有字符串字段（包括 ErrorStore `messageTemplate`/审计文本/日志投影/session text/memory 导出如有）统一先过 `shared/privacy-rules.scrubCredentialShapes`（与 C-11 同一形状集），再做 registry/路径检查；因此升级前旧 errors.db 模板中的裸 `sk-` 不会泄露到包内，也不会让静态 verify 假失败；③ 明确旧本地库/日志中的历史明文在未登记旧 key 时仍保留（§14 已知限制）；不重算 fingerprint/不改写历史身份；测试升级夹具（旧 ErrorStore 模板含裸 `sk-`、旧日志、旧 keyring key 含非 active 内置 provider）导出后无裸 `sk-`、verify 通过。
- **去掉“绝不读取 registry 原文”矛盾表述**：设计改为“registry 文件本身不作为诊断包源/绝不输出其内容或路径；worker 只通过 `PrivacyRedactions.openReadOnly/loadPatternSet` 或 `loadAuditPatternSet` 只读加载 pattern/character hash（无明文）”。

### 3.3 `PrivacyRedactions` 只读加载、多 registry 与 audit 格式适配（B-10 + 复核 BLK-04 闭合）

- `privacy-redactions.ts` 新增/调整（372 owned，C-14）：
  - 共享类型/函数：`PatternSet {patterns:Array<{hash:string,length:number,head?:string,tail?:string}>, characters:string[], physicalNewline:boolean}`；`buildPatternSet(texts): PatternSet`（与 `register` 完全同源 variants：原值/JSON 转义/换行 fragment，字符 sha256；无明文）；`registerPatternSet(set)`/`mergePatternSet(set)`（原子 temp(0600)+fsync+rename+`.initialized` tombstone，temp 命名 `.privacy-redactions.<opId>.tmp`）；`redactWithPatternSet(text,set,marker)`/`containsWithPatternSet(text,set)`；`PrivacyRedactions.fromPatternSet(set)` 内存实例；`applyPatternSetToStore` 复用实例方法；**`matches` 公开或导出 `matchesReadOnly`**。
  - `static openReadOnly(file, opts?: {allowMissing?:boolean})`：严格只读解析 `privacy-v1` schema（`version:1`、`patterns[{hash,length,head?,tail?}]`、`characters`、`physicalNewline`）；绝不 `ensureInitialized()`/mkdir/write/rename/写 `.initialized`；文件不存在且无 `.initialized` → 空实例；文件不存在但 `.initialized` 存在 → 抛“登记文件缺失”failClosed；**文件存在且有 patterns 但 `.initialized` 缺失 → failClosed 抛错（保持 tombstone 语义，不自动加载/不写 tombstone）**；**文件存在且 patterns 为空（0 patterns）且无 `.initialized` → 返回空实例/允许（不写 tombstone）**；pattern 的 `head/tail` 若存在必须为 64 位小写 hex，否则 failClosed；`register/mergePatternSet` 抛错；只允许 `redact/contains/matches/marker/redactWithPatternSet`。
  - `static loadPatternSet(file, opts?) -> PatternSet`：同样只读无副作用；缺失文件按空集，损坏/不合法 failClosed；`unionPatternSets(sets)` 合并（按 `hash:length` 去重、保留 head/tail、characters 并集、`physicalNewline = sets.some(s=>s.physicalNewline)`）。
  - `static loadAuditPatternSet(registryFile, auditDbOrSnapshotPath)`（C-15）：**audit-legacy adapter**：① 只读解析 `audit.db.privacy-redactions.json` 实际格式 `{patterns:[{hash,length}], characters:[hash]}`（可有可选 `version`；若存在必须为 `1` 否则 failClosed；缺 `physicalNewline` 按 false；严格校验 hash/length/characters 同 audit `loadRegistry`，不要求 `version/physicalNewline`；若存在 `head/tail` 必须 64hex）；② 只读打开 `audit.db`（或方案 B 快照）SELECT `hash,length FROM audit_redactions`、`hash FROM audit_redaction_characters`（表不存在按空集；存在但损坏 failClosed）；③ union 成 PatternSet（`physicalNewline=false`）；不写文件/不 DDL/不迁移；若 `registryFile` 不存在仍可读表。
  - 现有 `register` 保持行为（写唯一 temp 0600+rename+initialized tombstone）；v1 兼容（top-level keys 不变；pattern 额外 `head/tail` 可选；旧 reader 只校验 hash/length 可读）；head/tail 预筛+char hash 缓存；`redact` 输出仍含 pattern 时抛错。
- **多 registry 路径与 worker 加载（格式分派）**：
  - logs `<logsDir>/privacy-redactions.json` → generic `privacy-v1` loader；
  - errors `<dirname(errors.db)>/<basename(errors.db)>.privacy-redactions.json` → privacy-v1；
  - sessions `<dirname(sessions.db)>/<basename(sessions.db)>.privacy-redactions.json` → privacy-v1；
  - memory `<memoryDir>/privacy-redactions.json` → privacy-v1；
  - audit `<dataDir>/audit.db.privacy-redactions.json` **必须走 `loadAuditPatternSet`**（audit-legacy + audit DB `audit_redactions`/`audit_redaction_characters` 并集；不得用通用 `openReadOnly` 直接解析该文件）；若 audit 快照方案 B 则对快照 DB 读两表；
  - 任何 registry 文件缺失按空集；存在但任一解析/校验/只读 DB 错误 → failClosed `DIAG_PRIVACY_VERIFY_FAILED`（不静默跳过）；
  - worker/builder 按 store 分派 loader 后取并集 `unionSet`；对所有导出字段（含 ErrorStore messageTemplate、events attrs、sessions text、audit 投影字段）用并集 `containsWithPatternSet` 检查，命中即 `DIAG_PRIVACY_VERIFY_FAILED`；不输出 registry 内容/文件名/路径；`redaction.verified` 仅在全部 loader/union/字段检查通过后为 true；verify-bundle 无 registry 仅静态规则。
  - 可选非破坏性统一：C-10 允许 `AuditStore.persistRegistry` 以后写 v1 超集 `{version:1,patterns,characters,physicalNewline:false}` 且 `loadRegistry` 兼容旧 `{patterns,characters}`（旧文件永不破坏）；即使未升级，worker adapter 必须支持旧格式。
  - 测试：导出前后所有 registry 文件（含 `.initialized`）/audit DB 字节/mtime/目录文件列表不变；有 patterns 缺 `.initialized` 的 privacy-v1 文件 `openReadOnly` failClosed 且不写盘；旧 audit-legacy registry（无 version/physicalNewline）仅含 secret 或 audit DB 表仅含 secret 时 worker 成功加载并 fail-closed 检出/脱敏；v1/v2 head-tail 兼容与旧 reader；audit registry 与通用 loader 不被误用静态测试。

---

## 4. 错误入口、ErrorProvider/ErrorCenter 与 UI（含 N-01/N-02/N-05）

### 4.1 单一写入入口

- 所有 producer 走 371 `recordError`/`recordErrorSafe`：generic `runtime_error`/`prompt_error`/`contentPolicyError`、文档解析、workflow、标书 no-output、export/contract-export、update、平台 cleanup、memory preview、`sparkii:appendError`。`ipc.ts` 转发 runtime error 带权威 `{errorId, problemCode, fingerprint, traceId, error: ErrorRecord}` + `error-updated` notifier；372 订阅 `onErrorRecorded` → `Logger.event('error.recorded',...)`（§2.3）。
- `sparkii:appendError` 继续字段白名单（不信任 renderer 的 fingerprint/read/messageTemplate），接受 `id/message/source/createdAt/component/errorCode/traceId/sessionId`（preload 类型补 `sessionId?`）；返回权威 `ErrorRecord`（含 `problemCode/fingerprint/occurrences/...`）。
- 372 不改 371 `recordError` 内部；若 371 需补 C-09/C-10 按 §1.4 执行。

### 4.2 ErrorProvider 聚合（保留 371 已实现，不重写）

- 保留现有 `ErrorProvider`：乐观行 `clientRequestId` → 主进程权威 `ErrorRecord` → 按 fingerprint/clientRequestId 合并/去重；`error-updated` 增量；notifier 先于/晚于 append promise 的两种顺序都 1 行/1 unread/1 toast；`markAllRead` 使 in-flight reconcile 失效；页外 hidden 计数用 `loadPage({limit:1,offset:0})` 权威对账；`clearOne` 回退 `nextOffset`；`loadMore` 用 `nextOffset`；`unreadCount/totalGroups/hasMore` 语义与 `Shell.tsx:475-481` 99+/aria 保持；600 组/hidden 测试保留。
- 372 扩展：`ErrorStoreAdapter.load` 改为 `api.listErrorsPage` 或删除使用（禁止调用旧 `api.listErrors()` 的 prune 路径）；`reportError` append 失败时显示常驻/可关闭错误提示（`ErrorNotice` 或 toast error 状态）而不是空 catch；卡片加 `onExportDiagnostics({problemCode})`、面板导出、`ErrorNotice`；保留 5s toast 旧契约；复制失败（rejected Promise/异常）显示可见“复制失败”，不假装成功。
- `ErrorRecord` 视图复用 371 现有字段（`id,message,source,createdAt,read,fingerprint,problemCode,component,errorCode,messageTemplate,occurrences,firstSeen,lastSeen,lastTraceId`；不显示原始 message，展示 message/模板）；preload 可补 `sessionId?`/`traceId?` 仅用于展示/去重，不进诊断包原始文本；**preload 类型修正（复核§6-11）**：`ErrorPage.nextOffset` 由可选改必需；`appendError` 参数补 `sessionId?`；删除旧 `api.diagnostics` 时同步修改 `audit-export.test.ts:61` mock 字段与 `:117` 断言（保持“App 不调用旧 diagnostics”语义），`SettingsView.tsx:94` 可选 `diagnostics?` 替换为新 API 时保留旧测试兼容。

### 4.3 所有报错面与常驻错误

- 新增 `packages/ui/src/patterns/ErrorNotice.tsx`：`role="alert"`/`aria-live="assertive"`、浅/深色 token 对比度 ≥4.5:1、不自动消失、可关闭、显示消息+问题编号（可复制）+可选错误码+重试/查看通知/导出；用于聊天发送/流式失败、标书/合同/采购导出失败（`ExportFeedbackLine` 扩展）、更新失败（`UpdateDialog`/`SettingsUpdatePane`/`update-failure.ts`）、设置保存失败、文档解析失败、诊断导出失败。
- 入口：账号抽屉「遇到问题？→反馈问题」（两身份分支）、设置→关于、设置→账号与平台（NB-10）、设置→运行→诊断（导出按钮+最近 5 条历史+`recentLogs` 最近 100 行）；`App` 持有唯一 `DiagnosticsExportDialog`；`ErrorCenterPanel` props 接入；诊断导出失败错误面板常驻含错误码+失败问题编号+重试/关闭/查看通知，写错误中心（`recordErrorSafe`）与审计 `diagnostics.bundle.failed`（无路径/内容/文件名）。

---

## 5. 导出向导 UX 与 previewToken（B-03 闭合）

### 5.1 流程/选项

- 范围：`最近 1 小时 / 最近 24 小时（默认）/ 最近 7 天 / 按问题编号`；问题编号输入正则 `^E-(?:[0-9A-F]{12}|[0-9A-F]{16})$`；不存在行内错误禁用。
- 包含项默认 OFF：`[ ] 包含选中会话的已脱敏对话`（开启后加载会话列表 `{sessionId, updatedAt}`，显示 `会话 <id 前 8 位> · 更新时间`，无标题/文件名/messageCount；1–5 个必选）；`[ ] 在会话内容中保留文件名`（仅上一项开启可选，文案明确只影响会话正文）；只读排除声明（平台票/API Key/密码/Cookie/钥匙串/连接器凭据/默认排除项）。
- 预览：`diagnosticsPreview` 由 main 校验选项、只读查 DB/日志段元数据/会话元数据，返回 `DiagnosticsPreview`（含 `previewToken`、固定 window、counts、problems≤50+omitted、sessions、warnings/blocking、containsSensitive、requestEcho）。预览轻量：不投影/不隐私校验/不压缩；**preview problems 的 traceIds 仅取 ErrorStore `last_trace_id`（若无则空数组），不扫描日志做 `error.recorded` 补全**（导出才做全量 traceIds；文档和测试明确 Preview 是估算口径）。
- 导出：`diagnosticsExport({request, previewToken})` → main 校验 token（§5.2）→ `showSaveDialog`（仅 main；取消回配置 `DIAG_CANCELED` 无错误）→ worker 构建 → 进度/取消 → 成功/失败；成功显示大小/编号/保存位置（`在文件夹中显示` 只传 `bundleId`）、审计摘要/历史、无 zip/partial/staging 残留。

### 5.2 `previewToken` 与窗口绑定（B-03 精准契约）

```ts
interface PreviewTokenRecord {
  token: string;                 // 128-bit 随机 hex/base64url，不可猜；内存 Map
  requestHash: string;           // 稳定序列化 DiagnosticsExportRequest（固定字段顺序）sha256
  range: DiagnosticsRange;
  window: { from: number; to: number; clamped: boolean };
  issuedAt: number;
  expiresAt: number;             // issuedAt + 10*60*1000
  state: 'unused' | 'in_flight' | 'used';
  problemFingerprint?: string;   // range==='problem' 时解析出的唯一 fp（碰撞/不确定即拒绝）
}
```

- **预览签发时计算并冻结窗口**：
  - `range==='1h'|'24h'|'7d'`：`to = Math.floor(now / 1000) * 1000`（秒级固定），`from = to - durationMs`（1h/24h/7d）；`clamped=false`；记录 `issuedAt=now`。签发时校验 `range` 与 request 一致。
  - `range==='problem'`：用全库 `resolveProblemCodes` + readonly 查找到唯一 fingerprint（12/16 码匹配；若 16 位匹配多条返回 `DIAG_UNKNOWN_PROBLEM`/要求完整 fingerprint）；取该问题 `firstSeen/lastSeen`：`rawFrom=firstSeen-5min`, `rawTo=lastSeen+5min`；`rawFrom=max(0,rawFrom)`；若 `rawTo > now` 则 `rawTo=now`（不导未来）；若 `rawTo-rawFrom > 7d` 则 `rawFrom=rawTo-7d`, `clamped=true`；否则 `clamped=false`；窗口记录 token；`problemFingerprint` 记录。
  - token 创建参数校验：`includeSessions`/`sessionIds`/`keepFileNames` 规则（§5.1）；`sessionIds` 每个存在、可安全解析（`ChatSessionStore` raw id/realpath 检查）；否则 `blocking`/`DIAG_SESSION_NOT_FOUND`。
- **导出只信 token.window，不按当前墙钟重算**：
  - `diagnosticsExport` 入口**仅接受 `state==='unused'`**：在同步段内校验 token 存在/未过期/`requestHash` 与当前 request 稳定序列化一致/`request.range===token.range`/request 不得含 `window` 或额外窗口字段（若存在→`DIAG_INVALID_REQUEST`）/`problem` 时 token.problemFingerprint 重查仍存在且 full set map code 与 preview 一致（不同则 `DIAG_INVALID_REQUEST`/`DIAG_UNKNOWN_PROBLEM` 要求重新预览）；全部通过后**原子置 `state='in_flight'`** 再进入对话框/worker。`state==='in_flight'` 或 `'used'` 的并发/重复请求返回 `DIAG_BUSY`（`used` 不可复用）；过期 token 清理并返回 `DIAG_INVALID_REQUEST`。
  - **审计 `from/to/range`、errors/events 过滤、manifest.window 全部来自 token.window**；导出成功（写入目标并审计完成）后置 `state='used'`；失败（worker/privacy/disk/取消等）恢复 `state='unused'` 允许同 request 重试（取消是否允许重试同一 token：允许，回 unused）；过期清理；token Map 上限（如 64，LRU 淘汰过期）防内存膨胀。
  - 测试：预览后延迟 5s/10min-1s 导出成功且 window 等于 preview；request 篡改/多字段/少字段拒绝；额外 `window` 字段拒绝；token 过期/成功后复用返回 `DIAG_BUSY`/`DIAG_INVALID_REQUEST`、并发同 token 只有一个进入且另一个 `DIAG_BUSY`；失败后同 token 重试成功；`range:'1h'` 伪造 7d 内容不可能（无 window 字段可传）；`problem` 不存在/碰撞/预览后被删/16 码歧义拒绝；审计 window 与 manifest 一致。

---

## 6. 诊断包 schema v1、裁剪、verify 与 JSZip（B-06/B-07/B-09）

### 6.1 单源与 token（B-06）

- `apps/desktop/shared/diagnostics/`：`schema.mjs` + `schema.d.mts`、`path-fold.mjs` + `.d.mts`、`privacy-rules.mjs` + `.d.mts`、`types.ts`。builder/worker/`scripts/diagnostics/verify-bundle.mjs` 直接 import 同一 `.mjs`；`tsconfig` 传递包含 `apps/desktop/shared`（当前 `tsconfig.electron.json` rootDir ../.. 可含；验证 typecheck）。
- `schema.mjs` 常量：文件白名单、`ERROR_TEMPLATE_TOKENS`/`SESSION_FOLD_TOKENS` 并集（§2.4，无 `<TS>`）、字段/attrs enum、`SecurityRisk`/`ResourceScope`/`PlatformState`/`UpdatePhase` 真实枚举（§8）、上限（`ERRORS_MAX_ROWS=5000`, `ERRORS_MAX_BYTES=2*1024*1024`, `MANIFEST_MAX_BYTES=256*1024`, `MANIFEST_PROBLEMS_MAX=500`, `SUMMARY_MAX_PROBLEMS=100`, `SUMMARY_MAX_BYTES=256*1024`, `EVENTS_MAX_ROWS=50000`, `EVENTS_MAX_BYTES=15*1024*1024`, `EVENT_LINE_MAX_BYTES=8192`, `SESSION_READ_MAX=5MiB`, `SESSION_MAX_LINES=20000`, `SESSION_TEXT_MAX=16KiB`）、版本/错误码/正则。
- **events.jsonl kind/fields/attrs 冻结（N-02/N-12）**：`EVENT_KINDS=['activity','log','audit']`（Logger typed `kind:'diag'` → `'activity'`；旧 `Logger.log` 行 → `'log'`；审计投影 → `'audit'`；无法识别的合法旧行归 `kind:'log'`, `event:'legacy.unclassified'`，无原文）；`EVENT_FIELDS` 固定白名单 `v,ts,kind,level,component,event,traceId,sessionId,profileId,agentId,taskId,actionId,requestId,phase,outcome,errorCode,problemCode,fingerprint,durationMs,count,attrs`（未知键丢弃/判非法；字符串 ≤128、ID 正则 `^[A-Za-z0-9._:-]{1,128}$`、`component/event/errorCode` 正则/固定枚举、`level∈debug|info|warn|error`、`outcome∈ok|fail|blocked|canceled|truncated|unknown`）；`EVENT_ATTRS` 固定白名单 `status,httpStatus,code,bytes,retries,queueDepth,version,stage,mode,decision,ruleId,capability,risk,actorRole,scopeKind,eventCount,firstTs,payloadHash,route,fileCount,sessionCount,outcomeCode`（枚举/数字/布尔/白名单 ID/模板 route，字符串 ≤128）；events 候选先按 `token.window.from <= ts <= token.window.to` 过滤；缺/非法 `ts`、JSON 坏行或非法字段的行计入 `sourcesDegraded:{source:'logs'|'audit',code:'LOG_LINES_SKIPPED'|'LOG_LINE_MALFORMED',count}`，不输出自由文本。
- **Logger raw 行冻结与旧 log 投影（BLK-09）**：
  - raw typed（372 `Logger.event` 新写）：`{v:1, ts:number, kind:'diag', level, component, event, phase?, outcome?, traceId?, sessionId?, profileId?, agentId?, taskId?, actionId?, requestId?, errorCode?, problemCode?, fingerprint?, durationMs?, count?, attrs?}`；字段严格限于 §3.1 `LoggerEventFields`/`EVENT_FIELDS`，无 `msg/ctx`；`component/event` 正则、ID 正则、`attrs` 仅 `EVENT_ATTRS`；worker 投影：`kind:'activity'`，保留同名白名单字段（`level` 合法否则置 `'info'` 并计 degraded；非法字段丢弃/整行归档 `LOG_LINE_MALFORMED`），`error.recorded` 行必须保留顶层 `event/fingerprint/errorCode/problemCode/traceId/sessionId` 供 §6.4 种子采集；
  - legacy `Logger.log` 旧行 `{ts,level,msg,ctx}`：校验 `ts` 有限整数、`level` 合法否则 `info`；输出固定 `{v:1,ts,kind:'log',level,component:'unknown',event:'legacy.unclassified'}`；**`msg`/`ctx` 永不输出原文**；仅当 ctx 中 `sessionId/profileId/agentId/taskId/actionId/requestId` 匹配 ID 正则、`errorCode` 匹配 ERROR_CODE_RE、`durationMs/count` 为有限非负整数时提升到顶层对应字段；其余 ctx 字段丢弃（不输出）；缺 ts/非法 JSON/超长/非法字段行跳过并计 `sourcesDegraded:{source:'logs',code:'LOG_LINE_MALFORMED'|'LOG_LINES_SKIPPED',count}`；
  - parity fixture 必须覆盖：新 typed `error.recorded`、新 typed 普通事件、旧 `{ts,level,msg,ctx}` 行、坏 JSON/缺 ts 行，builder/worker/verify 对同 fixture 输出一致，且 verify 不接受 `msg/ctx` 出现在 `events.jsonl`。
- **sessionId 正则（N-11）**：`SESSION_ID_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/` 且显式拒绝 `sessionId === '.' || sessionId === '..'`（输出 zip 路径与 manifest scope 共用；verify 同样校验）。
- `ProblemSummary`：`{problemCode, fingerprint, component, errorCode, occurrences, occurrenceBasis:'error-store-30d', firstSeen, lastSeen, traceIds: string[]}`；traceIds 必须匹配 `^[A-Za-z0-9._:-]{1,128}$`、去重、按最新出现 ts desc 再字典序、最多 5（非法 trace 丢弃）；`DiagnosticsPreview.problems` ≤50 + `problemsOmitted=counts.problems-problems.length`（预览 traceIds 仅 lastTraceId，见 §5.1）。

### 6.2 zip 文件清单（保持并精确）

| 文件 | 必选 | 规则/上限 |
|---|---|---|
| `manifest.json` | 是 | §6.3；序列化后 ≤256 KiB |
| `summary.md` | 是 | **§6.3 冻结模板 + 确定性裁剪**：最多 `SUMMARY_MAX_PROBLEMS=100` 条且 UTF-8 ≤256 KiB（前后固定 header/footer/omitted 计入字节）；条目含 problemCode/occurrences/firstSeen/lastSeen/traceIds 前3（合法 ID）/包含排除/缺失来源/未加密提醒；无消息原文/文件名；超出写 `summaryProblemsOmitted`（计入 manifest `truncated`） |
| `events.jsonl` | 是 | `EVENT_KINDS/EVENT_FIELDS/EVENT_ATTRS`（§6.1）；≤50,000 行/15 MiB；单行经 §6.3 处理 ≤8192 B；确定性裁剪 §6.3；kind 映射/ts 窗口过滤/畸形行计数写入 schema 与 verify |
| `errors.jsonl` | 是 | 每 fingerprint 一行：`v,fingerprint,problemCode,component,errorCode,messageTemplate,occurrences,occurrenceBasis:'error-store-30d',firstSeen,lastSeen,lastTraceId?`；永不输出原始 message/read/source；≤5000 行/2 MiB（字节+行双裁 §6.3） |
| `diagnostics.json` | 是 | §8 main snapshot adapter；≤256 KiB |
| `environment.txt` | 是 | OS/build、arch、app/electron/chrome/node 版本、locale/timezone/display scale、`<DATA>/runtime` 存在性、折叠说明；无用户名/主机名/真实路径/env 值；≤16 KiB |
| `sessions/<sessionId>.jsonl` | 可选 | 仅用户勾选；`SESSION_ID_RE`（`^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$` 且拒绝 `.`/`..`）；每行 `{v:1,ts,role:'user'|'assistant',sessionId,text}`；§10；每会话读入≤5 MiB/≤20,000 行/单行 text≤16 KiB（UTF-8 字节截断安全） |
| `README.txt` | 是 | 包结构/schemaVersion/编号定位/未加密提醒/默认排除/verify 运行说明（根 `pnpm install` 后 `node scripts/diagnostics/verify-bundle.mjs <zip>`，不写“Node 22 零依赖”）≤8 KiB |

### 6.3 manifest 与确定性裁剪（B-07 闭合）

```jsonc
{
  "schemaVersion": "1.0", "bundleId": "uuid", "generatedAt": 0,
  "app": {"version":"0.2.3","channel":"release","platform":"win32","arch":"x64"},
  "window": {"from":0,"to":0,"range":"24h","clamped":false},
  "scope": {"problemCode":null,"includeSessions":false,"keepFileNames":false,"sessionIds":[],"eventsFilter":"window"},
  "containsSensitive": false,
  "counts": {"events":0,"problems":0,"sessions":0,"logSegments":0},
  "problems": [],
  "files": [{"path":"events.jsonl","bytes":0,"sha256":"64hex","privacy":"metadata"}],
  "redaction": {
    "engine":"sparkii-diag-redaction-v2",
    "markers":["[已删除]"],
    "tokens":["<DATA>","<EMAIL>","<FILE>","<HEX>","<ID>","<N>","<PATH>","<QUOTED>","<REDACTED>","<TEXT>","<TIME>","<URL>","<USER>","<WORKDIR>"],
    "policies":["allowlist-v1","credential-v1","path-fold-v1","template-tokenizer-v1","privacy-redactions-v2"],
    "verified": true
  },
  "truncated": {"events":false,"errors":false,"sessions":false,"windowClamped":false,
    "problemsOmitted":0,"problemsOmittedOccurrences":0,"manifestProblemsOmitted":0,"summaryProblemsOmitted":0,
    "traceGroupsDropped":0,"traceGroupsPartial":0,"eventLinesTruncated":0},
  "sourcesDegraded": [{"source":"logs","code":"LOG_LINES_SKIPPED","count":0}],
  "excluded": ["platform-ticket","api-key","password","cookie","keyring","session-content-by-default",
    "document-filename-by-default","tool-output","document-body","audit-payload-summary"]
}
```

- `counts.problems`/`errors.jsonl` 算法：
  1. worker `readProblemsWindow` 得 `{rows, totalGroups, totalOccurrences}`（rows 已按 `lastSeen DESC, fingerprint ASC` 排序、≤5000；total 为全窗口聚合，含未返回行）。
  2. 序列化每行 compact JSON + `\n`（UTF-8 字节）；按顺序累加，**同时**满足 `keptRows+1 <= 5000` 且 `keptBytes + lineBytes <= 2*1024*1024` 才保留；单行本身 >2 MiB（理论上不会；仍规定）则跳过并计入 omitted（不应发生；若发生置 errors 缺该行+omitted）；其余行即使 rows<5000 也停止（后续更旧全部省略，保证确定性）。
  3. 计算 `keptOccurrences = sum(rows.occurrences)`；`problemsOmitted = totalGroups - keptRows`；`problemsOmittedOccurrences = totalOccurrences - keptOccurrences`；`truncated.errors = problemsOmitted > 0`；`counts.problems = totalGroups`；写入 errors 的每行 `problemCode` 来自全库 `resolveProblemCodes(allFps)`；`occurrenceBasis:'error-store-30d'`。
- `manifest.problems` 算法：
  1. 只从 `errors.jsonl` 已保留组按同序取；初始空数组；为 `files[].sha256` 预留固定 64 hex 字段、非 problems 部分预留 16 KiB 上限；对每个候选构造 `ProblemSummary`（traceIds ≤5），按候选加入后的完整 manifest 对象做 compact JSON 序列化（sha 用占位 64hex、非 problems 字段固定）计算 UTF-8 字节；仅当 `problems.length < 500` 且加入后整个 manifest 序列化字节 ≤256 KiB 才加入；否则停止（后续全部不加入）。zip 完成后再断言最终 manifest ≤256 KiB（最坏 files 列表很小，<2 KiB；若仍超限则回退丢弃最后一个 problem 并递增 manifestProblemsOmitted，保证必有确定结果）。
  2. `manifestProblemsOmitted = keptRows - problems.length`；`truncated.manifestProblemsOmitted = manifestProblemsOmitted`；最终序列化后的 `manifest.json` 必须 ≤256 KiB（测试断言，含 500 个最长模板+每问题 5 个最长 128B traceIds 的最坏情况）。
  3. `files[]` 列出所有除 manifest 自身外的文件（固定顺序：README、summary、events、errors、diagnostics、environment、sessions 按 sessionId 升序），每项 `{path,bytes,sha256,privacy}`；`manifest` 不列自身；`manifestSha256` 在成功结果中返回 = **最终写入 zip 的 `manifest.json` 字节的 sha256**。
  4. **manifest 超限重建（N-03）**：所有文件内容（含 summary/events/errors 及各文件 sha256）在生成 zip 前先定稿；manifest 在内存完成选择并序列化到 ≤256 KiB；**先定稿 manifest 再生成 zip**。若 zip 生成后终检（或极端情况）需回退最后一个 problem：重新序列化 manifest、重算 `manifestProblemsOmitted`/`manifestSha256`、**重新生成整个 zip**（不允许只改 zip 内 manifest 而不更新 files sha/结果字段）；测试断言 zip 内 manifest 字节哈希=`manifestSha256`、最终 manifest ≤256 KiB、summary/manifest 省略计数一致。
- **构建顺序（含 N-08 traceId map 前置）**：① 扫描窗口日志/审计/typed raw 行/project events，**同时建立 per-fingerprint traceId map**（ErrorStore `last_trace_id` + 窗口 `error.recorded` 事件，去重/最新排序/≤5，§6.4）；② 验证/脱敏投影、执行 events 裁剪/单行规则；③ `readProblemsWindow` 得 rows+totalGroups+totalOccurrences，用全库 `resolveProblemCodes` 得 `fp→problemCode`，按 §6.3 选定 `errors.jsonl` 行（写临时结构；`lastTraceId` 按 §6.4 口径回退）；④ 由 errors 保留组选定 `summary.md`（得 `summaryProblemsOmitted`）；⑤ 定稿 manifest（写入 `truncated.summaryProblemsOmitted`/problems/files/sha 等并断言 ≤256KiB）；⑥ 生成 zip 并自检；若需回退 manifest problem/字节超限，必须重新序列化 manifest（必要时重算 summary/errors 省略计数）并**重建整个 zip**、重算 `manifestSha256`，测试锁定。
- **事件投影/裁剪可在不改 errors 计数下完成**：`errors.jsonl` 的 `lastTraceId` 使用步骤① traceId map 的结果，不在步骤③之后另行依赖窗口 events。
- **`summary.md` 固定模板与确定性裁剪（复核 BLK-05 闭合）**：
  - 固定模板（全部 ASCII 结构 + 固定英文标签，避免 locale 差异；不含消息原文/文件名/fingerprint 以防膨胀；时间用 epoch ms）：
    ```
    # Sparkii Diagnostics Summary
    schemaVersion: 1.0
    bundleId: <uuid>
    generatedAt: <ms>
    window: <from>..<to> (<range>, clamped=<true|false>)
    scope: problemCode=<none|E-...> includeSessions=<true|false> keepFileNames=<true|false>
    counts: events=<n> problems=<totalGroups> sessions=<n>
    containsSensitive: <true|false>
    sourcesDegraded: <source:code:count 排序聚合，最多 20 项 + ..., 或 none>
    excluded: platform-ticket,api-key,password,cookie,keyring,session-content-by-default,document-filename-by-default,tool-output,document-body,audit-payload-summary

    ## Problems
    - <problemCode> occurrences=<n> firstSeen=<ms> lastSeen=<ms> traceIds=<id1|id2|id3 或 ->
    ...
    ... <summaryProblemsOmitted> more problems not listed; see manifest.json / errors.jsonl   <!-- 仅 summaryProblemsOmitted > 0 时输出此行 -->

    ## Notice
    本诊断包未加密；请谨慎发送。
    ```
  - 选择/裁剪算法：候选=`errors.jsonl` 已保留组按同序（`lastSeen DESC, fingerprint ASC`）；最多 `SUMMARY_MAX_PROBLEMS=100` 条；从 header + list 开始，按序尝试加入下一条 summary entry（traceIds 只取该问题 `traceIds.slice(0,3)` 中通过 ID 正则的 ID，无则 `-`）；每次把 header + 已选 entries + footer/omitted 行（其中 `summaryProblemsOmitted = counts.problems - listed`，精确数字）完整字符串按 UTF-8 字节计算；若加入后总字节 >256 KiB 或 listed 已达 100 则停止并保留已选；若 listed=0 仍超限（理论上 header/footer <4 KiB 不会），截断 `sourcesDegraded` 列表（最多 20 项 + `...`）后断言 ≤256 KiB；最终输出再断言 ≤256 KiB。
  - `truncated.summaryProblemsOmitted = counts.problems - listed`（总窗口问题中未列入 summary 的数量，含 errors/manifest 被省略者；与 `manifestProblemsOmitted` 独立）；**omitted=0 时不输出 omitted 行**；omitted>0 时 footer 固定显示 same 数字，verify 同规则；`sourcesDegraded` 在 summary 中按 `source:code:count` 按 source/code 字典序排序、同 source+code 合并 count，最多 20 项后加 `...`（不合并不同 source 的同 code），完整列表在 manifest；manifest `truncated.summaryProblemsOmitted` 写入并 verify 校验。
  - 测试：最坏夹具 500 个问题、每问题 5×128B traceIds、含 sessions/keepFileNames、`sourcesDegraded` 大量项、长错误码；断言 summary ≤256 KiB、listed ≤100、`summaryProblemsOmitted` 精确等于 `counts.problems-listed`、footer 含 same 数字、无原始消息/文件名；builder→verify 一致；空问题/1 条/100 条边界。
- **`files[].sha256` = zip 内该文件未压缩内容字节的 SHA-256**（verify 解压流计算比对；不 hash 压缩后 zip 字节）。整个 zip 的哈希如需返回另名 `bundleSha256`（可选，不入 manifest）。
- **`events.jsonl` 裁剪/单行规则（§6.4）**：
  - 候选事件来源与内部 `seq`：按固定顺序读取：① logs 段从旧到新（`.4→.3→.2→.1→active`，每段行号升序）分配 seq；② audit 行按 `ts ASC, rowid ASC`（或 ts asc,id asc）分配 seq；③ typed events 同 logs 段中按行号；合并时 seq 全局递增（logs 段 + audit 的固定相对顺序写进 schema：先 logs 段（旧→新）再 audit（ts/id 升序）或相反；本稿规定 logs 段（旧→新）先于 audit（ts/id 升序），测试锁定）。`event.recorded`/typed event 只来自 logs；审计仅供 `kind:'audit'`。
  - 单条规范化/截断（在选取前）：先按 §6.1 做 `kind` 映射/白名单投影/窗口 `ts` 过滤；序列化 compact JSON（UTF-8）；若 `byteLength > 8192`：先按固定顺序移除可选字段（`attrs` 中非白名单/超长已先判 invalid，再将 `attrs` 缩减为 `{}`）；若仍 >8192，替换为占位事件 `{v:1,ts:<原ts>,kind:<原kind>,level:<原level>,component:'unknown',event:'event.omitted.oversized',outcome:'truncated'}`（<8 KiB）；计数 `truncated.eventLinesTruncated++`、`truncated.events=true`，`sourcesDegraded.push({source:'events',code:'LINE_TRUNCATED',count:n})`（聚合去重）；占位事件仍参与 priority/排序/预算。若字段本身不合法（非白名单键/类型/字符串超长）按 schema 拒绝整个事件并计入 `sourcesDegraded`/`LOG_LINES_SKIPPED`；缺/坏 ts 或 JSON 坏行同样计入 `LOG_LINES_SKIPPED`/`LOG_LINE_MALFORMED`，不输出自由文本。
  - 排序选择：`priority=1` 当 `level∈{error,warn}` 或存在 `problemCode/fingerprint`；否则 2；按 `(priority asc, ts desc, seq desc)` 累加行数与字节（50,000 行 /15 MiB，含最终换行）选中；输出按 `(ts asc, seq asc)`；超预算置 `truncated.events=true`；若 p1 自身超预算同规则丢最旧 p1。
  - 按编号导出：目标 `traceIds` 集合（§6.5）得到种子事件；候选=`fingerprint/problemCode` 匹配 ∪ `traceId∈target`；按 `traceId` 分组（空 traceId 以 seq 单独组）；组优先级：含目标问题事件 > 含 p1 > 最早 ts asc；**组原子入选**（整组行/字节）；剩余不足整组丢弃并 `traceGroupsDropped++`（首个包含目标问题的 seed 组除外）；单组超预算保留组内 p1，按 `(ts asc,seq asc)` 输出（若 p1 仍超按选取规则后按 ts/seq 输出）并 `traceGroupsPartial++`、`truncated.events=true`。`traceGroupsDropped>0` 也置 `truncated.events=true`。
- `sourcesDegraded` 条目 schema：`{source:'logs'|'audit'|'sessions'|'events'|'errors', code:string, count?:number}`（count 可缺省/默认 1；同 source+code 聚合计数，排序稳定）。

### 6.4 `traceIds` 来源与定位闭环（保留并明确）

- 种子：ErrorStore `last_trace_id`（合法 ID）；372 在 main 订阅 `onErrorRecorded` 写 `Logger.event('error.recorded',{component,errorCode,fingerprint,problemCode,traceId,sessionId?})`（不能写 message；traceId 必须合法，见 §2.3）；worker 在窗口日志投影中找 `event==='error.recorded'` 且 `fingerprint` 匹配事件收集 traceId；合并去重、按最新出现 ts desc / traceId 字典序、最多 5；所有 traceId 必须匹配 `^[A-Za-z0-9._:-]{1,128}$`，非法丢弃。`ProblemSummary.traceIds` 为该 ≤5 数组；`errors.jsonl.lastTraceId` 统一口径：取 ErrorStore `last_trace_id` 若合法，否则取 `traceIds[0]`，均无则字段省略（不再含糊“同一结果”）。按编号导出先定目标 fp+traceIds，再筛 events，无循环（traceIds 不依赖按编号过滤后的 events）。
- 测试：无 `error.recorded` 仅 lastTraceId；多 trace 取最新 5；按编号包含同 trace 其他 component 事件且不含无关事件；超预算组降级字段；无 trace 仅 fingerprint 匹配。

### 6.5 JSZip 生成与 verify（B-09 闭合）

- builder/worker 写 zip：
  - 所有 `zip.file(path, data, { createFolders: false })`；`zip.generateAsync({ type:'nodebuffer', compression:'DEFLATE', compressionOptions:{level:6}, platform:'UNIX', createFolders:false, ... })`（若 JSZip API 需在 file 与 generate 同时设置；实现验证无目录条目）；只生成固定7文件 + `sessions/<id>.jsonl`，不生成任何 `sessions/` 目录条目；zip 内路径只用 `/`；文件顺序固定（§6.3）。
  - builder 生成后自检条目列表（无 dir/重复/未知/反斜杠/绝对路径/大小上限），再由 main/writer 校验；worker 返回 staged zip + `manifestSha256` + file metadata。
- `scripts/diagnostics/verify-bundle.mjs`（根 devDependency `yauzl@3.2.0`，MIT，锁定 package.json+pnpm-lock.yaml 并记录许可；流式只读、不落盘不执行）：
  - 只接受固定7文件 + `sessions/<sessionId>.jsonl`（`SESSION_ID_RE`：`^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$`，显式拒绝 `.`/`..`）；**拒绝目录条目、symlink（外部属性 mode）、重复、`..`/绝对/反斜杠、未知条目（默认；`--allow-unknown` 仅调试警告且不豁免目录/路径/隐私）/加密/多卷/ZIP64 超限**；条目数≤64、单条≤32 MiB、总解压≤64 MiB、压缩比≤100:1；流式读取强制上限 + CRC32（Node 22 兼容：`zlib.crc32` 不存在时用内置小表实现，不新增依赖）；
  - 解析校验：JSON/JSONL 每行合法、必选文件齐全、schema 主版本兼容（主版本不同拒绝，次版本未知字段警告）、`files[].sha256` 对解压内容 bytes 匹配、`files[].bytes` 匹配、manifest 总字节/条目大小上限、每文件字段/attrs/tokens 白名单（`ERROR_TEMPLATE_TOKENS`/`SESSION_FOLD_TOKENS` 允许）、**summary.md 模板/字节 ≤256KiB/≤100 条/`summaryProblemsOmitted=counts.problems-listed` 与 manifest 一致**、events kind/attrs/ts 窗口与删除省略计数；隐私自检 import 共享 `path-fold.mjs`/`privacy-rules.mjs` 按语义域（`structural` 固定 schema 文件名跳过；`data` 域路径/文件名/凭据/用户名；`sessions` 域 keepFileNames=true 仅跳 basename 仍查绝对路径/凭据/用户名）；不输出被检明文；
  - 测试：合法包含/不含 sessions 包都可通过（**builder→verify 集成必跑**）；篡改 sha/删必选/未知主版本/未知条目/zip bomb/路径穿越/重复/目录/symlink/截断 central dir/畸形 UTF-8/错误 CRC 拒绝；builder/verify parity fixture 同一判定；README 不含“Node 22 零依赖”。

---

## 7. `diagnostics.json` 主进程只读快照 adapter（B-05 闭合）

### 7.1 架构：main 采集 → 安全 DTO → worker 合并

- **worker 不访问 main 运行时对象**。新增 `apps/desktop/electron/main/diagnostics/diagnostics-snapshot.ts`（main 进程）：
  - `collectDiagnosticsSnapshot(ctx): DiagnosticsSnapshot`（同步/异步只读，带超时与 try/catch 分类；不写库/不写文件/不打印路径）；
  - 字段来源与精确 DTO（全部固定枚举/布尔/数字/校验字符串，**不猜测/不输出自由文本**）：

```ts
interface DiagnosticsSnapshot {
  app: { version: string; electron: string; chrome: string; node: string; platform: string; arch: string };
  runtime: {
    ready: boolean;
    bashVersion: string|null; gitVersion: string|null; fdVersion: string|null; rgVersion: string|null; // 版本正则/≤64，失败 null
    fdReady: boolean; rgReady: boolean;
    error: 'RUNTIME_NOT_PROVISIONED'|'RUNTIME_PROBE_FAILED'|null;
  };
  platform: {
    state: 'loggedOut'|'probing'|'live'|'degraded'|'expired'|'revoked'|'unknown';
    managed: boolean;                 // platform.managedByPlatform()
    lastRequestId: string|null;       // 校验 ^[A-Za-z0-9._:-]{1,128}$
    managedSince: string|null;        // 校验 ^[0-9T:.+\-Z]{4,40}$
    managedSaveFailed: boolean;
    legacyCleanupFailed: boolean;     // Boolean(diagnostics().legacyCleanupFailure)
    legacyCleanupErrorCode: 'DISK_FULL'|'PERMISSION'|'IO'|'NETWORK'|'UNKNOWN'|null;
  };
  knowledgeScrub: { at: number|null; scanned: number|null; scrubbed: number|null; failed: number };
  update: {
    phase: 'disabled'|'idle'|'checking'|'available'|'downloading'|'readyToInstall'|'installing'|'restarting'|'completed'|'rolledBack'|'error'|'unknown';
    currentVersion: string;           // 校验 ^[0-9A-Za-z.+-]{1,64}$
    availableVersion: string|null;    // UpdateState.remote?.version ?? UpdateState.local?.version，校验版本正则
    lastReason: 'none'|'network'|'signature'|'disk'|'permission'|'other'; // 由 UpdateState.errorCode 分类，绝不输出原错误文本/URL
  };
  settingsSafe: { logLevel: 'debug'|'info'|'warn'|'error'|'unknown'; maxAgents: number|null; queueEnabled: boolean|null; chatDetailLevel: 'minimal'|'standard'|'debug'|'unknown' };
  health: {
    logger: { ok: boolean; segments: number; rotationDegraded?: boolean; rewriteFailClosed?: boolean; lastErrorCode?: string };
    errorsDb: { ok: boolean; count?: number };
    auditDb: { ok: boolean; count?: number };
    /** N-09：任何 store pending/journal/PrivacyRedactions 恢复失败、register journal 未完成、memory privacy-pending 未完成时为 true；worker/export 必须 fail-closed */
    privacyRecoveryFailed: boolean;
    privacyRecoveryCodes: Array<'logger'|'errors'|'audit'|'sessions'|'memory'|'register'>;
  };
  environment: { os: string; locale: string; timezone: string; displayScale: number|null; runtimeProvisioned: boolean };
}
```

- 字段来源函数（main）：`rt.platform.status()`（实际 6 状态枚举）+ `rt.platform.managedByPlatform()` + `rt.platform.diagnostics()`（自由文本仅 `legacyCleanupFailure`→分类函数；`lastRequestId/managedSince` 校验）；`verifyRuntime(process.env)`（版本字符串正则提取 ≤64；不输出 root/bashPath 等）；`rt.knowledgeScrub?.diagnostics() ?? {failed:0,...null}`；`updateService.getState()`（`phase` 11 值；`remote?.version ?? local?.version`；`errorCode` 分类为 `lastReason`，不输出 `baseUrl/progress/savePath`）；`loadSettings` 白名单 4 键；`app.getVersion()` + `process.versions`；logger health；errors/audit 只读计数（worker 或 main 只读连接；失败 `ok:false`，无路径/SQL/错误原文）；`health.privacyRecoveryFailed/Codes` 单一健康标志汇总：Logger 自有 journal/failClosed (`logger`)、ErrorStore pending/`redactionRecoveryFailed` (`errors`)、Audit pending (`audit`)、ChatSession pending (`sessions`)、MemoryStore pending (`memory`)、MemoryService `privacyJournalFailure`/`.privacy-write-block.json`/truth-batch 未恢复/隐私 pending (`memory`)、`privacy-register-journal.json` (`register`)；内部 `redactionRecoveryFailed` 不另设 snapshot 字段，一律映射进 `privacyRecoveryFailed + privacyRecoveryCodes`；任一 true/未完成则 export service 入口直接拒绝。
- **environment/lib 采集来源（N-05）**：`environment.os = process.platform + '-' + process.arch`（不取主机名/用户名）；`locale = app.getLocale()`（白名单格式 `^[A-Za-z0-9_-]{2,32}$`，否则 `unknown`）；`timezone = Intl.DateTimeFormat().resolvedOptions().timeZone`（正则/白名单，否则 `UTC`）；`displayScale = screen.getPrimaryDisplay().scaleFactor`（数字 0.5–10，否则 null）；`runtimeProvisioned = snapshot.runtime.ready`（仅布尔）；`app.version = app.getVersion()`（版本正则）；`electron/chrome/node = process.versions.*`（版本正则）。
- 传递：`diagnosticsPreview`/`diagnosticsExport` worker job payload 携带 `diagnosticsSnapshot`（仅该 DTO；worker 校验 schema 白名单/大小/枚举/不含路径模式；不合法→`DIAG_INVALID_REQUEST`/失败可见）。worker `bundle-builder` 只负责把 snapshot 写成 `diagnostics.json`（加上 schemaVersion 等），不调用 main 方法/不读 platform 私有对象；`diagnostics.json` 结构与 DTO 同构（固定字段顺序；≤256 KiB）。
- 测试：用真实 `AuditEvent`/`PlatformStatusView`/`UpdateState` 构造 fixture（`risk:'write'/'high-risk'`、`scope:'workspace'/'team'`、`decision:'approved'`、`state:'degraded'`、`phase:'downloading'`、`errorCode` 含 URL/路径、`legacyCleanupFailure` 含用户名/路径、`progress.savePath` 含路径）断言输出只有枚举/白名单/校验值、无路径/自由文本；worker 不 import platform-session/update/runtime-provision；snapshot 在 worker payload 不可含路径（pattern 扫描）。

### 7.2 audit 投影与真实枚举（B-05）

- 从 audit DB（只读连接/快照，见 §8）读白名单列：`id,ts,actor,action,decision,rule_id,capability,payload_hash,risk,scope,event_count,first_ts,session_id,task_id,action_id`（绝不 SELECT/输出 `payload_summary,resource,model_route,platform,sandbox_version` 原文）。
- 投影到 `events.jsonl`（`kind:'audit'`，`ts=row.ts`）：
  - `action/event`：`^[A-Za-z0-9_.:-]{1,80}$` 否则 `'unknown'`；
  - `decision`：`approved|denied|expired|allowed|auto-approved|failed` 原样；`executed`（如 `gate.ts` 实测值）或其其它非空字符串→`other`；null/undefined/空→`unknown`（不输出自由文本；测试覆盖 `executed`）；
  - `risk`：真实 `SecurityRisk` 枚举 `read|write|high-risk` 原样，其它非空字符串→`other`，null/空→`unknown`（**不得输出 low/medium/high/critical 或自由文本**）；
  - `scopeKind`（投影 `scope` 值）：真实 `ResourceScope` 枚举 `workspace|input|scratch|external|critical|trusted|high-risk|plugin` 原样，其它非空字符串（如 `team`）→`other`，null/空→`unknown`（不输出原始 scope/path；字段名保持 `scopeKind` 或 schema 统一，文档固定）；
  - `ruleId/capability`：`^[A-Za-z0-9_.:-]{1,64}$` 否则省略/`unknown`（固定为省略，避免猜）；
  - `actorRole`：`actor==='agent'→'agent'`；`'system'→'system'`；`'local'|'main'|'renderer'→'local'`；其他（包括真实 OS 用户名/`principalId`/`artifact-pipeline`/`update-service` 等）→`'other'`（不输出用户名/邮箱/ID；产品接受本地行为显示 other；测试覆盖）；
  - `payloadHash`：仅 `^[0-9a-f]{64}$` 保留，否则省略；
  - IDs `sessionId/taskId/actionId/requestId`：仅 `^[A-Za-z0-9._:-]{1,128}$` 保留，否则省略；不得输出原始自由文本；
  - 聚合行：`attrs.eventCount = Number.isInteger(row.eventCount)&&row.eventCount>=1 ? row.eventCount : 1`；若 `eventCount>=2`，`attrs.firstTs = Number.isFinite(row.firstTs)?row.firstTs:row.ts`；`ts=row.ts`（不重排）。
- 测试覆盖真实枚举/自由字符串/id 含路径/邮箱/payloadSummary/resource 含文件名；旧聚合行事件数/首时间；确保 `events.jsonl` 无原始自由文本。

---

## 8. 只读 DB 策略：errors.db rollback vs audit.db WAL（B-08 闭合）

### 8.1 errors.db（rollback journal，严格零副作用）

- worker `openReadonlyErrors`：`new Database(errorsDbPath,{readonly:true,fileMustExist:true})`，`PRAGMA query_only=ON`（连接级），只 SELECT；不 `journal_mode`/不 DDL/不 prune/VACUUM/不创建 `-wal/-shm`；任何 `SQLITE_READONLY/CANTOPEN/BUSY`（重试 1 次后）→`DIAG_ERROR_STORE_UNAVAILABLE` 可重试；不降级主进程写连接。
- 测试：预置 31 天旧行/未读行，导出前后 `errors.db` 字节/mtime/行数/同目录文件列表完全不变（无新 `-wal/-shm`）；`listPage/listReadOnly/listFingerprintsReadOnly` 不 prune；若人为 WAL 模式返回 `DIAG_ERROR_STORE_UNAVAILABLE`（不写）；存在 `<errorsDb>.redaction-pending.json` 或 `health.privacyRecoveryFailed=true` 时预览/导出 fail-closed。

### 8.2 audit.db（WAL）

- 事实：`AuditStore` 构造即 `PRAGMA journal_mode=WAL`（`audit.ts:274`），主进程长期持有连接（`runtime.ts:294`）；WAL 未 checkpoint 数据在 `-wal`，只读连接需要一致可见的 WAL/`-shm`；SQLite 只读连接在部分 Windows/只读目录/无 `-shm` 情况可能 `SQLITE_READONLY/CANTOPEN` 或触碰 `-shm`。
- **默认策略 A（approved，需 gate 验证）**：worker 在 main `AuditStore` 已初始化且保持连接时，以 `readonly:true,fileMustExist:true,timeout:1000` 打开 `audit.db`，仅 SELECT（可 `PRAGMA query_only=ON`），**禁止**任何 `PRAGMA journal_mode`/checkpoint/DDL/写事务；允许/预料 `-shm`（及既有 `-wal`）存在或被 SQLite 读锁更新；不把 `-shm`/`-wal` 视为源数据污染，断言 `audit.db` 的**数据行/内容 checksum** 与导出前一致（在无并发审计写入的测试窗口内字节不变；实际运行期间主进程仍可追加审计，导出读取的是某个一致性快照视图，不能要求 `audit.db` 文件 mtime 在并发写者下不变）。遇到 `SQLITE_READONLY/CANTOPEN/SQLITE_BUSY` 重试 2 次（间隔 50/100ms）后 `DIAG_SOURCE_UNAVAILABLE`（可重试、错误区可见、不退回主进程写连接；记 health）。
- **备选策略 B（若 P0a gate 在 Windows 打包/只读目录确认 A 不可靠，则选定并记录）**：main 在 `AuditStore` 增加 `createReadOnlySnapshot(destPath): Promise<{bytes,sha256}>`（使用 SQLite online backup API/`better-sqlite3` backup 或事务只读一致性快照，写入 `staging` 临时文件 0600，不改源 `audit.db`/不 checkpoint 源），worker 只读打开该快照文件（此时是普通 rollback/自包含快照），导出结束/失败/取消立即删除快照；快照含审计数据，受 staging 0700/0600 和清理策略保护；测试源 audit.db 数据/字节不变、快照删除无残留、并发写者下快照一致。
- **AuditStore C-10 pending/既有 rollback 测试兼容（复核§6-3）**：`AuditStore.redactTexts` 注入 DB UPDATE 失败时仍抛错（现有 `packages/approval/test/audit.test.ts` 期望）；pending 保留；同进程 `append/query/exportJsonl` 继续正常并因 registry 已含 expected 脱敏（读路径 redaction 不依赖 DB 回填完成）；`health.privacyRecoveryFailed=true`/codes 含 `audit` 阻断诊断 preview/export；不应把 AuditStore 常规读写改为抛错；重启构造时恢复 pending（对 DB 行/表应用 PatternSet）成功后清 pending；若恢复失败保留 pending+health。`AuditStore` 策略 B `createReadOnlySnapshot` 归 372（已列 §11.1）。
- 测试/验收：errors.db 与 audit.db **分开断言**（不要沿用“所有只读 SQLite 不创建 -wal/-shm/不改 mtime”的一刀切表述）：errors.db 严格零文件副作用；audit.db 按 A/B 策略断言数据不变/无写事务/无 `PRAGMA` 写/错误码正确；增加 Windows 打包 + 主进程同时持有 AuditStore/写入的测试；`readErrorStoreHealth`/`auditDb ok` 计数来自只读路径，失败 `ok:false` 不泄路径/SQL。

---

## 9. 会话内容投影（保留 v2.1 + N-08 修正）

- 选择：renderer 只传 `sessionIds`；main 校验 `SESSION_ID_RE = ^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$` 且显式拒绝 `.`/`..`（与 `ChatSessionStore` 实际 UUID/ID 兼容；拒绝 `/`、空、首点）；通过 `ChatSessionStore` 权威记录（`list()` 返回 safe id/updatedAt；注意隐私脱敏后的 id 与原始行 id 关系：main 内部用 raw 行查找，不把 raw 路径/标题回传 renderer）解析 `rawPiSessionFile()`（`chat-session-store.ts:311-325`），验证 `lstat` 普通文件非 symlink/reparse、`realpath` 位于 `realpath(dataDir/pi-agent/sessions)` 下；传 `{sessionId,filePath}` 给 worker；若 raw 缺失/不可解析 → 预览 `blocking:{code:'DIAG_SESSION_NOT_FOUND'}`，导出拒绝；列表仅返回 `{sessionId, updatedAt}`（无 messageCount/标题/文件名/路径）。
- worker 打开前再 `lstat`+`realpath` 目录内；POSIX `O_NOFOLLOW`；`fstat` 普通文件且 `dev/ino/nlink` 与 pre-lstat 一致；Windows 用 `lstat` 非 symlink/reparse + open 后 `fstat` + 再次 `realpath` 对比；读取期间再校验路径仍在目录。
- 稳定性/截断：读前 `fstat {size,mtimeMs,ino}`；最多读 `min(size, 5 MiB)`；读后 `fstat` 比对 `size/mtime/ino`；**仅 stat 变化才重试 ≤2 次**，仍变跳过该会话 `sourcesDegraded:{source:'sessions',code:'SESSION_CHANGED'}`。stat 稳定则接受已读字节：
  - 按行拆分；尾部**若因 5 MiB 截断导致的半行/JSON parse 失败尾行**丢弃；**合法完整 JSON 的末行即使无尾换行也保留**（修正 N-08）；坏行跳过并计数 `SESSION_CORRUPT`（`sourcesDegraded.count`）；若 `size>5MiB` 或成功解析行数>20,000：行边界截断、`truncated.sessions=true`、`sourcesDegraded:{source:'sessions',code:'SESSION_TRUNCATED',count:1}`；单行 text 超 16 KiB 按 UTF-8 边界截断并标 truncated（不判不稳定）；若无法解析出任何有效行且非空：跳过并 `SESSION_CORRUPT`（不整会话空壳）。
- 部分缺失：预览任一选中会话缺失/不可解析 → `blocking DIAG_SESSION_NOT_FOUND` 禁导出；导出阶段 main 再校验；worker 读取时预览后消失 → 跳过该会话 + `SESSION_MISSING` + `truncated.sessions=true`；全部所选缺失 → 导出失败 `DIAG_SESSION_NOT_FOUND` 可重试无 zip。
- 投影白名单：每行 JSON parse；仅 `entry.type==='message'` 且 `message.role∈{'user','assistant'}`；`message.content` 为 string 或数组 `{type:'text',text}`；显式丢弃 `toolCall`（含 write content/edit oldText/newText/路径）、`toolResult`、`thinking`、`details/diff`、`compaction/summary/branch_summary`、`custom`、`session` 头、未知 entry（计数 degraded，不输出）。
- 脱敏与 `keepFileNames`：每 text 经 §3.2 凭据形状+并集 registry redact+共享 `path-fold.mjs`：
  - `keepFileNames=false`：已知文件名/带扩展名 basename/路径 basename/扩展名模式替换 `<FILE>`；绝对路径/用户目录 `<USER>/<DATA>/<WORKDIR>/<PATH>`；
  - `keepFileNames=true`：仅 `sessions/*.jsonl` 的 `text` 数据域允许保留 basename（仍折叠绝对路径/用户目录/`<USER>/<DATA>/<PATH>`，仍禁凭据/秘密）；events/errors/summary/manifest/diagnostics 始终不含文件名（verify 语义域：sessions keepFileNames=true 只豁免 basename 规则，仍查绝对路径/凭据/用户名/主机）。
- 夹具：保留 v2.1 全部否定夹具，补：稳定 6 MiB/25k 行截断而非跳过、合法末行无换行保留、尾部半截丢弃、会话文件缺/消失/全缺、symlink/目录外/TOCTOU/并发变更/权限拒绝、keepFileNames true/false 正反、`C:/`/`C:\\`/小写盘符/UNC/`\\?\`/file:///短用户名 `user/li/a`/`role:'user'`/固定包内文件名/无引号中文文件名/marker/凭据形状（含 bare `sk-`）/`${fileName} 解析失败`/`path=C:/.../机密标书.docx`/JSON。

---

## 10. Writer、Windows 崩溃安全与 staging 清理（B-04 闭合）

1. **入口单飞锁**：`diagnosticsExport` 在弹保存框前抢锁并取消 pending 预览 job；并发返回 `DIAG_BUSY`；`finally` 释放。
2. **token/request 校验**（§5.2）；`dialog.showSaveDialog`（仅 main；E2E 注入仅 `!app.isPackaged`）；取消回 `DIAG_CANCELED` 无错误/审计 canceled。
3. **worker 构建到 staging**：`os.tmpdir()/sparkii-diag-<uuid>` 目录 0700，内含 `staging.marker` `{v:1,app:'sparkii',appId:'com.sparkii.desktop',dataDir:<path>,pid:<process.pid>,createdAt:<ms>,opId:<uuid>}`（0600）；zip 0600；worker 崩溃/超时 → terminate+重建 + 递归清理本次 staging + `DIAG_WORKER_FAILED`。
4. **复制到目标目录**：staged zip 异步流复制到目标同目录 `.<bundleId>.partial`（`open('wx',0o600)`、write、fsync、close、校验 bytes/sha256 与 worker 返回）；失败/取消删 partial+staging，不触碰旧目标。
5. **替换策略（journal 先于任何目标修改；backup 只 copy 不 move）**：
   - 优先直接 `rename(partial,target)`（同卷原子替换；Linux/Windows `MoveFileExW(REPLACE_EXISTING)`）；成功即完成（无 backup）。
   - 仅当直接 rename 返回 `EPERM/EEXIST/EBUSY` 时进入 fallback，严格顺序：
     ① 写并 fsync `dataDir/diagnostics/pending-replace.json`（0600，`{v:2,bundleId,target,bak,partial,expectedBytes,expectedSha256,phase:'prepared',createdAt}`，仅恢复用，不含包内容/秘密）——**在触碰目标之前**；journal 写失败则中止（旧目标完全未动），清理 partial/staging，报 `DIAG_WRITE_FAILED`/权限/磁盘错误。
     ② `copyFile(target, bak)`（`bak = targetDir/.sparkii-diag-bak-<bundleId>`，同一目标目录；copy 后 fsync bak + 校验 bak 长度/sha256 与 target 一致；**不移动/不删除 target**）；更新 journal `phase:'backed-up'`（temp+fsync+rename）。若 target 在此时已不存在（并发外部删）→ 记录 phase 并继续 rename partial→target；若 copy 失败（ENOSPC/EACCES）→ 删除不完整 bak，删除 journal/partial/staging，旧目标保持原状，回报对应错误。
     ③ `rename(partial,target)`；更新 journal `phase:'committing'` 或直接进入提交后清理；
     ④ 提交后验证 target 存在且 bytes/sha256 与 worker 元数据一致 → 删除 bak 与 journal（顺序：先删 bak 再删 journal，或先 journal 标 done；保证 journal 存在期间可恢复）；若验证/rename 失败 → `rename(bak,target)` 恢复旧目标（若 target 半存在先移除/替换），恢复成功后删 journal/partial/staging 并报 `DIAG_WRITE_FAILED`；恢复也失败则保留 journal+bak+partial 并显式错误/health（下次启动恢复，不丢旧目标）。
   - **`recoverPendingReplace()`**（main 启动时 + 每次导出前）：
     * 若 journal 存在：按 phase/文件状态：`target` 存在且通过大小/sha 验证（若 journal 记录 expectedSha/size）→ 视为已提交，删 bak/journal/残留 partial；`target` 缺失且 `bak` 存在 → 校验 bak 后 `rename(bak,target)` 恢复旧目标；`target` 缺失且 `partial` 存在 → 可尝试完成提交（若 partial 校验通过）或删 partial/清理；`target` 与 `bak` 同时存在 → target 完整则删 bak，否则恢复 bak；`phase:'prepared'`（copy 尚未完成/未发生） → 删不完整 bak/partial、保留 target、删 journal；记录恢复结果 health/日志（无路径到 renderer/审计/错误中心）。
     * **孤儿 bak 扫描**：即使无 journal，也在下次导出同一目标目录/启动数据目录可发现路径时按 `.sparkii-diag-bak-*` 清理/恢复：target 存在→校验后删 bak；target 缺失→恢复 bak（保留为可见告警/health）；不误删非本 app 命名文件。
   - 崩溃注入测试：journal 写后 copy 前、copy 中/完成后、`backed-up` journal 后、rename(partial,target) 前/后、验证前、删 bak 前、删 journal 前、恢复失败保留态；每步重启后 target 必为完整旧或完整新（最优完整新+备份清理），无目标丢失、无半截/partial 残留；`recoverPendingReplace` 幂等。
6. **staging 清理（B-04）**：正常/失败/取消立即递归删本次 staging；启动及每次导出前扫描 `os.tmpdir()` 仅处理匹配 `sparkii-diag-*` 的目录：
   - 含合法 marker 且 `marker.appId==='com.sparkii.desktop'` 且 `marker.dataDir===当前 dataDir`：若 `pid` 不是当前进程且不再存活（`process.kill(pid,0)` 返回 ESRCH；Windows 可辅以 pid 存活检查）→ **立即删除**（不等 24h）；若 pid 存活或同进程 → 跳过；无法判定 pid 且目录 mtime/createdAt > 15 分钟 → 删除；
   - 含合法 marker 但 dataDir 不同（其他安装/测试）→ 不删除（只清理本 app dataDir 的，避免误删其他用户/测试）；
   - 无可验证 marker 或 marker 损坏/外来前缀 → 不删除（仅可记录/跳过）；权限/属主校验防止误删。
   - marker/zip/partial 权限 0600（Windows 同目录 ACL 继承）；测试崩溃遗留含 sessions zip 启动后立即清理、非本应用目录不删、同 dataDir 活进程目录不删。
7. **错误映射与审计**：`ENOSPC→DIAG_DISK_FULL`、`EACCES/EPERM→DIAG_PERMISSION_DENIED`、`EBUSY/EEXIST→DIAG_WRITE_FAILED`；不把 fs err.message/路径写入 UI/错误中心/审计/日志；失败常驻错误区可重试；`recentBundles` 内存 Map `bundleId→filePath` 不落盘/日志/审计/错误；`showDiagnosticsInFolder({bundleId})` 仅查 map 调 `shell.showItemInFolder`，拒绝任意路径；`filePath` 仅本次 UI/结果，不写日志/错误/审计。
8. **审计紧凑摘要**：`compactJson({v:1,b:bundleId,f:from,t:to,r:range,s:includeSessions?1:0,k:keepFileNames?1:0,n:fileCount,z:bytes,pc:problemCount,c:first3Codes,cx:problemCodesTruncated?1:0,e?:errorCode})` 生成时保证 UTF-8 字符串 ≤500 再提交 audit.append（实际 512 截断不破坏）；`listDiagnosticsExports` 解析 `action LIKE 'diagnostics.bundle.%'`，try/catch+版本容错，坏行降级 unknown 不崩；写 `diagnostics.bundle.exported|failed|canceled`（decision allowed/failed），不含路径/内容/文件名。

---

## 11. 架构文件、Worker 生命周期与 P0a gate（BLK-36 闭合）

### 11.1 文件/模块与所有权（按 §1.4 分派，含 BLK-08 前置顺序）

- **前置共享纯模块（372 所有，§16 step 2 先行；不依赖 371 修改）**：`apps/desktop/electron/main/privacy-redactions.ts`（C-14 PatternSet/build/merge/register/openReadOnly/loadPatternSet/loadAuditPatternSet/public matches/head-tail）、`apps/desktop/shared/diagnostics/privacy-rules.mjs`（credential shapes/path 规则常量；C-11 依赖）。371 owner 只 import，不修改这两文件。
- **371 owner 共享核心（C-09/C-11，§16 step 3，依赖 step 2 已合）**：`apps/desktop/electron/main/problem-identity.ts`（仅 import privacy-rules 常量）、`error-store.ts`、`error-store-migrations.ts`、`error-recorder.ts`；测试 `apps/desktop/test/{problem-identity.test.ts,error-store-v2.test.ts,error-store.test.ts,fixtures/problem-identity-golden.json}`。
- **372 P0a 隐私基础设施/共享存储（§16 step 4-5；需 owner 批准修改共享存储文件，见 §1.4 BLK-02）**：
  - 修改：`packages/approval/src/audit.ts`（C-10/C-15 pending/applyRedactionPatterns/audit-legacy registry adapter/可选 v1 超集写入/策略 B `createReadOnlySnapshot`；既有 rollback 测试兼容见 §8.2）、`apps/desktop/electron/main/chat-session-store.ts`（C-10 pending/apply，仅脱敏不负责删除目标）、`apps/desktop/electron/main/memory/store.ts`（**C-17 truth 文件+SQLite 全量 applyRedactionPatterns/pending**）、`apps/desktop/electron/main/memory/service.ts`（保留既有明文 privacy-pending 为唯一删除恢复源；构造先 `loadPendingPrivacyJournals`→MemoryStore 构造→`registerPendingPrivacySinks`/`resumePendingPrivacy` 延后/幂等；sink 接 `RuntimePrivacyStores`）、`apps/desktop/electron/main/logger.ts`（**C-16 Logger v2**：`event()` typed raw 行/轮转/journal v3/expectedPatternSet+targetSessionId/deleteSelector/recoverLogs/**hash-only applyRedactionPatterns**；scrubCredentials 5 形状）、`apps/desktop/electron/main/runtime.ts`（构造/装配/registerExistingKnownKeys/全 store privacyRecovery health）、`apps/desktop/electron/main/index.ts`（真实构造顺序启动恢复/worker/writer/sink）。
  - 新增：`apps/desktop/electron/main/privacy-coordinator.ts`（`registerRuntimeSecret` + `privacy-register-journal.json`；**无 v2.2 的 privacy-delete-coordinator/privacy-delete-journal 用于记忆删除**；恢复含 Logger hash-only apply）、`apps/desktop/electron/main/privacy-store-adapters.ts`（`RuntimePrivacyStores` 接口/Audit/ChatSession/MemoryStore/ErrorStore/Logger/Gate 适配；无 ChatStore/Gate registry）。
  - 必绿回归/新增测试：`apps/desktop/test/memory-r8-regression.test.ts`、`memory-round7-regression.test.ts`、`memory-service.test.ts`、`packages/approval/test/audit.test.ts`（必要时 `gate.test.ts`）、`apps/desktop/test/logger.test.ts`、`privacy-redactions.test.ts`；新增 truth 文件磁盘字节/崩溃/coordinator→Logger 崩溃/raw 行投影/parity 测试。
- **372 诊断包新增/修改（不涉及 371 共享核心）**：
  - 新增：`shared/diagnostics/schema.mjs(+d.mts)`、`path-fold.mjs(+d.mts)`、`privacy-rules.mjs(+d.mts)`、`types.ts`；`electron/main/diagnostics/{error-store-readonly.ts,audit-readonly.ts,diagnostics-snapshot.ts,trace-context.ts,event-schema.ts,bundle-builder.ts,diagnostics-worker.ts,diagnostics-worker-client.ts,bundle-writer.ts,diagnostics-export-service.ts,export-history.ts}`；`apps/desktop/src/diagnostics/{DiagnosticsExportDialog.tsx,DiagnosticsExportHistory.tsx}`；`packages/ui/src/patterns/ErrorNotice.tsx`；`scripts/diagnostics/{verify-bundle.mjs,bundle-reader.mjs}`；`docs/operations/diagnostics-bundle.md`。
  - 修改：`ipc.ts`（删旧 diagnostics、加 recentLogs/diagnosticsPreview/diagnosticsListSessions/diagnosticsExport/listDiagnosticsExports/showDiagnosticsInFolder、error-updated 转发、appendError 白名单+sessionId、meta 末参）、`runtime.ts`/`index.ts`（装配 worker/writer/recovery/sink/privacy stores/secret coordinator）、`platform-session.ts/platform-llm.ts/platform-gateway-proxy.ts/external-service.ts`（traceId/requestId/durationMs，platform snapshot 走 diagnostics-snapshot）、`update-bootstrap.ts/update/service.ts`（operationId/traceId/失败 recordError）、`packages/agent-host/src/{pi-runtime-transport.ts,pi-runtime.ts,pi-sdk-runtime.ts,pi-runtime-supervisor.ts}`（可选 traceId，只上报原始 code/message）、`ErrorCenter.tsx`（增量动作/编号/错误提示，copy rejected Promise 可见失败）、`App.tsx/Shell.tsx/SettingsView.tsx` 及 settings panes/chat/export/update/update-failure（入口/常驻错误/nextOffset/recentLogs）、preload `api.ts/api-types.ts`（**`ErrorPage.nextOffset` 改必需；`appendError` 补 `sessionId?`；删旧 diagnostics**）、`export-path.ts` 门禁（**调用点 `!app.isPackaged` 控制 env；保持 `export-path.test.ts` 旧 3 参测试兼容，不依赖 Electron app**）、`apps/desktop/scripts/build-main.mjs`（**实际路径**，新增 worker entry/banner/external）、根 `package.json` + `pnpm-lock.yaml` 加 `yauzl@3.2.0` devDependency。
  - 测试新增/修改：`apps/desktop/test/` 诊断/隐私/Logger/Writer/会话/verify 新测试 + E2E 隔离；现有 `error-center-reconcile.test.tsx`/`audit-export.test.ts`（同步删 `diagnostics` mock 字段与 `:117` 断言）/`SettingsView` mock/`export-path.test.ts` 更新保持绿。

### 11.2 P0a 开工前 Worker/native/asar gate（具体验证步骤，BLK-36）

必须在编码前执行并记录结果（PR/设计附录，含命令、Node/Electron 版本、输出；失败按 fallback B/C 决策并写文档）：

1. **准备最小 spike**：在 `apps/desktop/electron/main/diagnostics/` 临时/实际添加最小 `diagnostics-worker.ts`（仅 `worker_threads` 入口：接收 `{jobId,kind:'gate'}`，`createRequire` import `better-sqlite3` 打开临时只读 DB `SELECT 1`，import `jszip` 生成含 `sessions/test.jsonl` 的 zip 并关闭；返回 `[dbOk,zipBytes,mtime]`）。在 `apps/desktop/scripts/build-main.mjs`（实际文件；**cwd=apps/desktop**）添加 worker esbuild entry（ESM，`platform:'node'`，`bundle:true`，`external:['electron','better-sqlite3','jszip']`，带 `CREATE_REQUIRE_BANNER`，输出 `dist-electron/main/diagnostics-worker.js`）。
2. **dev 验证**：在 `apps/desktop` cwd 执行 `node scripts/build-main.mjs`（或仓库根 `pnpm --filter @sparkii/desktop build:main`）后，用 Electron 主进程/测试脚本 `new Worker(new URL('./diagnostics-worker.js', import.meta.url), {type:'module'})` 发 gate 消息；断言 `dbOk=true`、zip 可读且含 `sessions/test.jsonl`、无 `sessions/` 目录条目（`createFolders:false`）、worker 路径解析正常、退出 terminate 无悬挂；记录 dev 耗时/内存。
3. **打包 asar 验证**：在 `apps/desktop` cwd 执行 `pnpm dist` 或 `pnpm exec electron-builder --dir --win --config electron-builder.config.mjs`（用 `SPARKII_OUT_DIR=<timestamp temp>`，避免删除既有 out；不改 main）；在 packaged app 或解包后用 Electron 运行同一 gate（`process.resourcesPath/app.asar` 环境；Windows 开发态 + packaged 各跑一遍）；确认 `better-sqlite3` 可加载（检查 `app.asar.unpacked/node_modules/better-sqlite3` 是否存在；若缺失在 config 加 `asarUnpack` 并重跑）、`worker_threads` 能读取 asar 内 `dist-electron/main/diagnostics-worker.js`（若 Electron asar 下 Worker 脚本不可读/原生加载失败 → 记录为 gate 失败，切方案 B/C）。
4. **WAL audit gate**：在上述 Electron 进程同时创建 `AuditStore(audit.db)`（主进程 WAL 连接）后，worker 只读打开同一 `audit.db` 并 SELECT 一行；记录是否成功、是否生成/更新 `-shm`、mtime/数据变化；Windows 打包 + 非管理员目录各试一次。若失败/不稳定 → 选策略 B `createReadOnlySnapshot` 并验证快照方案。
5. **构建/测试 smoke**：确认 `build-main` 产物类型、source map、external 正确；`new Worker` 在 dev与 asar 路径均可解析；记录 gate 结论为 `A（worker_threads）` 或 `B（utilityProcess.fork）` 或 `C（worker 纯 JS + main 小只读快照）`，写入 `docs/operations/diagnostics-bundle.md` 与 PR。
6. **Fallback 规则**：A 失败 → B：`utilityProcess.fork` 加载 `dist-electron/main/diagnostics-worker.js`（协议同 A，独立进程加载 native）；B 仍失败 → C：worker 只做纯 JS 投影/隐私/JSZip/日志扫描，SQLite 查询由 main 使用已有 `rt.errors` 纯 SELECT 或独立 readonly 连接/快照，结果（≤5000 行+聚合）传入 worker；采用 C 需实测主进程查询延迟 <20ms、无 >50ms 长任务，且不 `new ErrorStore`/不 prune。

### 11.3 常驻 worker 协议/生命周期

- main `diagnostics-worker-client.ts`：懒启动（首次预览/导出）常驻 preview worker + export worker（或常驻池串行；预览与导出互斥由 main 单飞锁控制）；任务 `{jobId,kind:'preview'|'export',payload}`；取消 `{type:'cancel',jobId}` 设置共享/消息取消槽（`SharedArrayBuffer`/`Atomics` 或 worker 内 `clientPort` 取消集合 + 每 N 行/每查询检查）；取消只能丢弃旧结果，不 terminate 重建；仅超时（预览 5s/导出 120s）或异常/crash 时 terminate+重建+清理 staging；退出/关闭 terminate 并清理本 app staging；预热目标预览暖启动 ≤50ms（大库 ≤200ms），连续 10 次输入变化不堆积 worker/不重启（只取消旧 job），测试记录。
- export payload 包含 `{request, tokenWindow, tokenId?, stagingDir, safePaths:{dataDir,piAgentDir,errorsDb,auditDb,logsDir,sessionsDir}, sessionFiles:[{sessionId,filePath}], diagnosticsSnapshot: DiagnosticsSnapshot}`（或 B 快照路径）；不传 main 私有对象/原始 secrets/不传 renderer 任意路径；worker 校验路径在允许 roots（staging/数据目录），不跟随 symlink。
- 构建：`apps/desktop/scripts/build-main.mjs`（cwd=apps/desktop）worker entry 独立 banner/external；`files` 产物在 dist-electron/main；asar 路径 gate 已验证；不把 `shared` 源码漏打包（esbuild 打包进 worker bundle；verify 脚本从仓库源 import `.mjs`）。

---

## 12. 失败模式与可靠性（更新）

| 失败模式 | 检测/处理 | 用户可见 | 数据/隐私保证 |
|---|---|---|---|
| Logger registry 前/后/建 tmp 失败/恢复失败/coordinator→Logger 前崩溃 | journal v3 先写且含 expectedPatternSet + targetSessionId/deleteSelector；registry 缺失时 hash 合并；coordinator 恢复调 `applyRedactionPatterns(PatternSet)` hash-only 全段重写/验证；合并/验证失败 failClosed 保留双 journal 不清标记 | health（diagnostics.json）/显式 register 调用错误；不弹普通日志错误 | 旧段无秘密、无半旧半新、无丢/重；coordinator journal 后 Logger journal 前崩溃不 fail-open |
| ErrorStore/多 store 隐私删除/Memory truth 崩溃 | 单 store pending 含 expectedPatternSet（hash 合并/重写）；记忆/会话删除单一恢复源=既有 MemoryService 明文 privacy-pending（保留/测试），非记忆秘密=privacy-register-journal（无明文）；MemoryStore C-17 重写全部 truth 文件+SQLite/FTS（truth-batch/身份 fence）；per-store applyRedactionPatterns；启动顺序恢复；失败 failClosed | 错误中心/health 可见，导出拒绝 | 全部 store/truth 文件/DB 无明文；新增 journal/pending/registry 无明文（既有 memory privacy-pending 例外文档化） |
| Logger raw 行/事件投影 | 372 新增 `Logger.event` typed raw schema/轮转；旧 `log` 行投影 kind log/legacy.unclassified，无 msg/ctx；字段白名单/非法行计数 | 诊断包 events 无自由文本 | builder/worker/verify 单源 parity |
| 旧 audit registry `{patterns,characters}` 无 version/physicalNewline | 按 store 分派 `loadAuditPatternSet`（audit-legacy + audit DB 表并集），通用 privacy-v1 loader 不用于 audit；损坏 failClosed | `DIAG_PRIVACY_VERIFY_FAILED` 可重试/修复 | 只读无写/无迁移；仅 audit-only pattern 也检出 |
| summary/manifest 超限 | summary ≤100 problems + 完整字符串 UTF-8 ≤256KiB、`summaryProblemsOmitted` 精确；manifest ≤256KiB 预alloc 选后先定稿再 zip，超限重建 zip | 包内 omitted 计数/verify 通过 | 不超 schema 上限、无截断错位 |
| 预览/导出 token 过期/伪造/复放/延迟 | token.window 固定使用；requestHash/state/expiry；无墙钟重算 | `DIAG_INVALID_REQUEST`/过期提示重预览 | 防 1h→7d 绕过；审计 window=actual |
| Windows rename EPERM/崩溃 | journal 先写；copy target→bak；rename partial；恢复/孤儿 bak；staging marker 及时清 | `DIAG_WRITE_FAILED/PERMISSION/DISK_FULL` + 重试；无路径 | 旧目标不丢（完整旧或新）；无会话 zip 长期残留 |
| errors.db 只读失败/WAL | readonly + query_only；失败 `DIAG_ERROR_STORE_UNAVAILABLE` 可重试 | 常驻错误+问题编号 | 不构造 ErrorStore/不 prune/不写库/无新 wal-shm |
| audit.db WAL 读失败/快照 | 策略 A readonly 重试/策略 B main snapshot；`DIAG_SOURCE_UNAVAILABLE` | 可重试失败 | 不改 audit 数据/无 DDL/写事务；快照删除 |
| JSZip 目录条目/verify | builder createFolders:false；verify 拒目录/未知；集成测试 | builder 失败可见 | 合法包含 sessions 包可 verify |
| 脱敏校验失败 | 共享静态规则+registry 并集字段级检查 | `DIAG_PRIVACY_VERIFY_FAILED` + 问题编号常驻可读仅规则域 | 无 zip/partial/staging；错误不泄明文 |
| 会话缺失/TOCTOU/大文件/损坏 | main 预览 blocking；worker realpath/fstat/O_NOFOLLOW；稳定截断行边界；并发重试 | 预览 blocking/导出 `DIAG_SESSION_NOT_FOUND`/警告 | 不读目录外/不跟 symlink；不写源；合法末行不丢 |
| Worker 崩溃/超时/不可用 | gate 选定 A/B/C；常驻+jobId 取消；超时 terminate/重建/清 staging；`DIAG_WORKER_FAILED` | 常驻错误+重试 | 主进程不崩/无半截目标 |
| schema 超限/裁剪 | 确定行+字节算法、窗口聚合、单行占位、manifest 字节上限 | 包内 truncated/degraded 可见 | 文件严格 ≤ schema 上限；verify 通过 |
| 旧 diagnostics/E2E env | 删除旧 handler/api；`recentLogs` 有界；全部 `SPARKII_E2E_*` 仅 `!app.isPackaged` | 旧入口不可用/新诊断页 | 打包忽略 env；E2E 隔离 AppData |

---

## 13. 测试与验收矩阵（新增/强化项）

1. **共享核心/371 与共享存储不回退**：现有 `problem-identity.test.ts`、fixtures、`error-store-v2.test.ts`、`error-store.test.ts`、`error-center-reconcile.test.tsx`、`memory-r8-regression.test.ts`、`memory-round7-regression.test.ts`、`memory-service.test.ts`、`packages/approval/test/audit.test.ts`、`logger.test.ts`、`privacy-redactions.test.ts` 全绿；C-09/C-10/C-11/C-14/C-15/C-16/C-17 补丁测试（pending expectedPatternSet 崩溃恢复、applyRedactionPatterns 保留聚合/索引/uv、bare sk- golden/Logger/shape 命中子串 parity、PatternSet 变体与 register/audit variants 同源、Logger 新增 event/轮转/raw schema、Memory truth 文件重写）。
2. **Logger B-01 + 复核 BLK-06/09**：journal v3 先写且含 expectedPatternSet + `targetSessionId`/`deleteSelector`；崩溃边界（journal 写前/写后、**registry 写前/写失败 ENOSPC/EACCES**、registry 写后 tmp 前/部分 tmp、copy bak 中/后、部分替换、原段+bak 并存、删 bak/journal 前、恢复失败）；registry 缺 expected pattern 时从 journal hash 合并后重写；合并失败保留 journal+failClosed 不清标记；`redactSession` 部分段替换后恢复仍删除目标 session 行；**coordinator journal 写后、Logger journal 写前崩溃，旧日志含非凭据形状已登记秘密 → 重启 logger.applyRedactionPatterns hash-only 重写/验证或保留双 journal failClosed，绝不清 coordinator journal 放行**；**Logger.event() typed raw 行/2MiB×5 轮转/旧 log 行共存/非法字段/超大占位/applyRedactionPatterns 无日志兼容/scrubCredentials 5 形状**；重启全段无秘密/无丢重/health；目录路径 `logger.test.ts:152-159` 仍不抛/export ''。
3. **隐私组合 B-02/B-10 + 复核 BLK-02/03/04/07/08**：pending marker/journal 写后 registry 前/registry 写失败 failClosed 不清标记并用 expectedPatternSet 恢复；`RuntimePrivacyStores` 各 store（Audit/ChatSession/MemoryStore/ErrorStore/Logger；Gate 无 registry/委托或 no-op）pending/apply 崩溃恢复；**MemoryService 既有 `memory/privacy-pending` 明文 journal 作为记忆/会话删除单一恢复源保留**（`memory-r8-regression.test.ts:543` 仍绿），无并行 `privacy-delete-journal.json`；**MemoryStore C-17 truth 文件测试**：provider/RAG/platform 秘密/隐私删除后 `memory/user.json`、`memory/agents/*.json`、`projects/*.json`、`episodes.jsonl`、`memory.db`（只读重开）无 secret，重启/reconcile/重建索引后仍无，truth-batch/pending 中途崩溃恢复；`privacy-register-journal.json` 非记忆秘密无明文；旧 memory pending + 新 journal + store pending 共存恢复；registry/pending/journal 全文件无明文（仅既有 memory privacy-pending 例外）；多 registry 并集（仅一个含 secret 仍检出）；**audit-legacy registry `{patterns,characters}` 无 version/physicalNewline 仅含 secret / audit DB 表仅含 secret** 均可被 `loadAuditPatternSet` 加载并 fail-closed 检出；`openReadOnly` 不创建 `.initialized`/不写目录，有 patterns 缺 tombstone failClosed，0 patterns 无 tombstone 允许，非法 head/tail/version failClosed；**AuditStore 既有 rollback 测试（`audit.test.ts:96-122`）绿：pending 不清不阻断同进程 append/query/exportJsonl，只置 health/阻断诊断导出**；provider key 保存后旧日志/错误/会话/审计/memory truth+DB 脱敏；bare `sk-` 正反 fixture；旧数据/旧 keyring 升级夹具（枚举非 active 内置 provider）；v1 head/tail 兼容。
4. **previewToken B-03/N-01**：延迟 5s/10min-1s 成功且 window/审计=预览；篡改/额外 window/过期/`used` 复用拒绝、并发同 token 一个成功另一个 `DIAG_BUSY`（入口只接受 unused 原子置 in_flight，失败回 unused）；大小写/非法 10 位/16 位歧义/问题被删拒绝；`problem` 窗口 clamp。
5. **schema/裁剪 B-06/B-07/B-09 + 复核 BLK-05/09/N-02/N-03/N-06/N-07/N-08/N-12**：真实 ErrorStore 模板含 `<QUOTED>/<URL>/<EMAIL>/<HEX>/<TIME>` verify 通过；最坏 512 中文字符模板 5000 组 errors ≤2MiB、manifest 500 组+5×128B traceIds ≤256KiB、**summary 500 组+5×128B traceIds ≤256KiB 且 ≤100 条、`summaryProblemsOmitted=counts.problems-listed`、omitted=0 不输出 omitted 行、footer/verify 一致**；>5000 组 total/omitted/occurrences 精确；单行 >8KiB 占位/计数；`files[].sha256` 内容哈希/manifestSha256、manifest 超限重建 zip 后 zip 内 manifest 字节哈希一致；**Logger raw typed/旧 log 投影 parity fixture（error.recorded/typed/旧行/坏行；events 输出无 msg/ctx）**；events kind 映射/attrs 白名单/ts 窗口/缺 ts 畸形行计数；**traceId map 先建、`lastTraceId` 回退 `traceIds[0]` 测试**；builder createFolders:false 含 sessions 包→verify 通过且无 `sessions/` 目录条目；verify 拒绝目录/未知/symlink/zip bomb/CRC/主版本等。
6. **diagnostics snapshot B-05/N-05/N-09**：main collectDiagnosticsSnapshot 真实 `PlatformStatusView`/`UpdateState`/`AuditEvent` 行（risk read/write/high-risk、scope workspace/input/.../team、decision:'executed'→other、phase、errorCode 带路径/URL、legacyCleanupFailure 带用户名）输出仅枚举/白名单；`environment` 来源/格式校验；`health.privacyRecoveryFailed/Codes` 对所有 pending/journal 聚合且 export/preview failClosed；worker 不 import main 模块；payload 无路径/自由文本；diagnostics.json ≤256KiB。
7. **DB 只读 B-08/B-07**：errors.db 31 天旧行/未读行前后字节/mtime/文件列表无 wal-shm 不变，存在 pending/health 失败时拒绝；audit.db 策略 A（只读 WAL 数据不变、允许 shm/wal、错误码）与策略 B（快照源不变、快照删除，`audit.ts createReadOnlySnapshot` 归 372）双测试；audit 只读 loader 用 audit-legacy 格式；Windows packaged。
8. **Writer B-04**：直接 rename；EPERM fallback 每边界崩溃注入；journal 先写含 expectedBytes/Sha；copy bak；recoverPendingReplace 幂等/孤儿 bak；staging marker 本应用死 pid 立即清/其他 dataDir 不删/活进程不删；错误码无路径；`showItemInFolder` 仅 bundleId。
9. **会话 BLK-30/N-11/N-12**：`SESSION_ID_RE`/拒绝 `.`/`..`；稳定 6MiB/25k 行导出截断不跳过；合法末行无换行保留；半截尾行丢弃；并发变更→SESSION_CHANGED；损坏行/全缺失/导出中消失；路径穿越/symlink/reparse/TOCTOU；keepFileNames 正反/夹具；`sourcesDegraded.count`；sessionId 非法 fixture verify/builder 拒绝。
10. **UI/入口/API/N-13/复核§6-9/11**：`ErrorNotice` 常驻 10s 可关闭/错误码+编号/对比度；ErrorProvider 失败提示、nextOffset/hidden 600 组、99+/aria、5s toast 旧测试；账号抽屉/关于/账号与平台/运行诊断入口；删除旧 diagnostics/有界 recentLogs；`SPARKII_E2E_*` 打包忽略且 `export-path.test.ts` 旧 3 参签名保持绿；`audit-export.test.ts` 更新 mock/断言后仍绿；`SettingsView` 兼容；`ErrorPage.nextOffset` 必需/`appendError` sessionId 类型；位置参数 API meta 末参兼容；trace 全链/error.recorded sink；`RuntimePrivacyStores` 句柄装配测试（memory service/store、gate delegate、chat、audit、errors、logger；无 ChatStore/gate registry）与启动恢复顺序测试。
11. **P0a gate/N-04/N-14/复核§7**：§11.2 六步结果记录（cwd=apps/desktop 的 `apps/desktop/scripts/build-main.mjs`，dev + packaged asar + WAL audit；记录 A/B/C 决策/命令/版本/输出）；worker 生命周期连续 10 次取消不堆线程/退出清理/崩溃重建；主线程 event-loop 无 >50ms；性能预算（15MiB events ≤2s、10MiB Logger rewrite ≤150ms CI≤250ms、预览暖启动）实测或 health 降级记录；根 `package.json` `yauzl@3.2.0` + pnpm-lock/许可记录；CRC32 Node22 兼容实测；health.privacyRecoveryFailed/Codes 覆盖 memory privacyJournalFailure/write-block/truth-batch、ErrorStore flag、Audit/Chat/Memory pending、Logger journal/failClosed、register journal 并在 preview/export 入口再次校验。

---

## 14. 分期、owner 口径与已知限制

- **P0a（第一批，必须满足 owner 4 条口径 + 会话勾选 + worker）**：按 §16 重排顺序：§1.4 冻结所有权/契约 → **372 共享纯模块前置 PR（C-14 privacy-redactions + shared/diagnostics/privacy-rules.mjs + schema.mjs 常量）** → **371 owner C-09/C-11/C-12（基于前置 PR，不改 372 文件）** → 372 C-10/C-15/C-16/C-17（Audit/ChatSession/Memory truth/Logger v2/coordinator+register journal，含 MemoryService 明文 pending 单一恢复源）→ main snapshot/audit WAL/readonly/health → worker gate+常驻 worker → bundle builder/verify/writer（summary/raw 投影/yauzl）→ previewToken/UI/旧 diagnostics/E2E 门禁 → trace/API/sink/最小事件。P0a 验收以 §13 全绿、§11.2 gate 记录、C-09/C-10/C-11/C-14/C-15/C-16/C-17 接口与测试均落地为准。
- **P0b（仍属 P0 交付范围，第二批）**：平台/更新/审批/知识清扫完整 typed 事件生命周期、后台 operation trace 全量、renderer error-boundary、导出历史增强、独立查看器/分发（P1）。
- **owner 口径核对**：
  1. 编号 `E-`+12/碰撞 16/不存 `problem_code`：§2.1 与 371 代码/测试一致；
  2. 根 `yauzl@3.2.0`（MIT，更新 pnpm-lock.yaml/许可）：§6.5/§13/§16 说明；CRC32 Node22 兼容；
  3. P0a/P0b 分批：本节 + §16 P0a 最终清单；
  4. `keepFileNames` 仅会话正文：§9 + verify 语义域；
  5. `SPARKII_E2E_EXPORT_DIR` 等仅非打包：§11/§13/§16。
- **已知限制/明确例外（接受，不阻塞）**：`<TEXT>`/512 字符截断在相同 `errorCode` 下可能合并不同故障（producer 细分 code；`<TEXT>` 仅迁移 fallback）；碰撞伙伴跨库导致 12/16 位不同（包内 fingerprint 双键）；`PrivacyRedactions` 登记新 secret 后旧显示模板脱敏不改 fingerprint；errors.db/audit.db 非 WAL 只读冲突按 `DIAG_ERROR_STORE_UNAVAILABLE`/`DIAG_SOURCE_UNAVAILABLE` 可重试；16 位再碰撞按 §2.1 拒绝/指纹定位；**既有 `memory/privacy-pending/<sha256(sessionId)>.json` 是经测试锁定的明文 texts 恢复例外（0600/身份 fence/零写删除），不在“新增 journal/registry/pending 无明文”断言范围内**；升级前旧本地库/日志中的裸 `sk-`/旧 key 在未登记前仍可能留存本地（导出投影已 scrub，启动登记能取到的 builtin/custom/RAG key），不在包内泄露；audit-legacy registry 永不自动迁移/只读解析；**MemoryStore 仅 SQLite 脱敏的旧行为需按 C-17 升级重写 truth 文件，否则不满足全部 store 无明文**；Logger `event()`/轮转/typed raw 行为 372 新增，旧 `log` 行保持投影兼容；性能预算超限记录 health/段大小降级不降 fail-closed。

---

## 15. BLK 对照表

### 15.1 BLK-01 ~ BLK-21（保持闭合，未倒退）

| BLK | v2.3 位置/结论 |
|---|---|
| 01 会话正文/文件名 P0 可用 | §5/§9/§13：默认 OFF、可用、投影白名单、keepFileNames 仅会话；JSZip/verify 集成闭合 B-09 |
| 02 fingerprint 无 stackTop/alias | §2.1：沿用 371 canonical/golden；仅补 C-11 bare `sk-` |
| 03 12/16 hex/不落列 | §2.1/§2.5：全库 resolver/正则/16 位歧义拒绝 |
| 04 与 371 单一身份/迁移 | §1/§2：371 唯一 owner + C-09~C-15 最小补丁（C-09/C-11 归 371；C-10/C-14/C-15 归 372+owner 批准修改共享存储；372 不复制身份/迁移/聚合） |
| 05 redactTexts 全列 | §2.6/§4：pending+C-09/10 崩溃恢复，保留聚合/索引/uv |
| 06 导出不写库 | §2.5/§8：errors.db 严格只读；audit.db A/B 策略；无构造 ErrorStore |
| 07 入口唯一/乐观合并/generic runtime_error | §4：recordError/recordErrorSafe/sink/ErrorProvider 实际契约 |
| 08 编号覆盖/常驻错误 | §4.3：ErrorNotice/入口/剪贴板失败/旧 toast 保留 |
| 09 隐私性能 | §3.3/§5：head/tail 预筛、多 registry 只读、字段级检查、性能预算 |
| 10 路径/短用户名/固定文件名 | §6.1/§9：共享 path-fold/privacy-rules 单源、语义域 |
| 11 模板 tokenizer | §2.4/§3.2：token 词表实际对齐、bare sk- C-11 |
| 12 会话投影安全/夹具 | §9/§13：路径/TOCTOU/稳定截断/合法末行保留/缺失语义 |
| 13 diagnostics adapter 真实字段 | §7：main snapshot DTO + 真实枚举；不再引用不存在字段 |
| 14 旧 diagnostics/E2E 门禁 | §11/§12：删除旧 handler/api；全部 SPARKII_E2E_* 仅非打包 |
| 15 schema/裁剪 | §6：token/字节预算/窗口聚合/单行/kind/seq/sha 闭合 |
| 16 Writer/Windows/路径 | §10：journal 先写+copy bak+恢复+staging 即时清理 |
| 17 审计摘要 512 | §10.8：紧凑≤500 JSON + 容错解析 |
| 18 ZIP 解析安全 | §6.5：yauzl 白名单/拒绝目录/zip bomb/CRC/主版本；JSZip createFolders:false |
| 19 Logger 同步/顶层 session | §3.1：同步语义/R8/顶层 sessionId/journal 恢复 |
| 20 trace/API/Pi | §2.3/§4/§6.4：RequestMeta 末参/Pi envelope/trace/recordErrorSafe/sink |
| 21 主进程阻塞/worker | §11：gate+常驻 worker/取消/fallback + §11.2 可执行步骤 |

### 15.2 BLK-22 ~ BLK-36 → v2.3 保持闭合对照

| BLK | v2.3 位置/闭合做法 | 结论 |
|---|---|---|
| 22 371 双 owner/路径相反 | §1/§2/§14：371 唯一 owner；基线校正 49c9d16f；C 表最小补丁 | **闭合** |
| 23 迁移算法/storm/canonical 不一致 | §2.1/§2.2/§2.4：canonical 按 371；storm 按 fingerprint 折叠+默认已读；旧 JSONL 标记按 agent-host 实际语义（无 ledger）；golden 扩充 | **闭合** |
| 24 upsert/Component/source/listPage/append/recordError | §1.3/§2.2/§2.3/§5：`nextOffset`、真实 source 三段、append 自动身份、recordErrorSafe/meta sink、同 id 首条（去掉 health 要求）、ErrorProvider 失败提示 | **闭合** |
| 25 迁移 schema parity/append 自动身份 | §2.2 + 371 实际测试（error-store-v2） | **闭合** |
| 26 只读导出不写库/listPage prune | §2.5/§8：独立 readonly（errors 严格无副作用）+ audit WAL A/B + 窗口聚合；不构造 ErrorStore；listPage/ReadOnly 纯 SELECT | **闭合** |
| 27 resolve 全库作用域/跨安装/正则 | §2.1/§2.5：全库 map/正则 12-16/跨安装说明/16 碰撞拒绝 | **闭合** |
| 28 listPage 必需/500 徽标 | §2.3/§5：必需返回含 `nextOffset`；ErrorProvider/Shell 99+/aria 已实现保留；600 组测试 | **闭合** |
| 29 Logger 全段重写崩溃恢复 | §3.1/§2.6：journal v3 先写且含 expectedPatternSet + `targetSessionId`/`deleteSelector`；registry 写前/写失败也能 hash 合并或 failClosed 不清标记；恢复重放删行/无条件校验/copy bak/目录测试/failClosed + 崩溃边界 | **闭合（B-01 + 复核 BLK-01）** |
| 30 会话 >5MiB 误判不稳定 | §9：stat 稳定 vs 截断分离、稳定大文件行边界截断、合法末行保留、并发重试、测试 | **闭合** |
| 31 裁剪确定性/manifest/traceIds | §2.4/§6/§7：token 并集、events kind/fields/attrs/ts 窗口/单行占位/seq、errors/manifest 行+字节+聚合、**summary 模板/≤100/≤256KiB/`summaryProblemsOmitted` 确定性裁剪**、traceIds/lastTraceId 口径、sha、manifest 重建、preview 估算 | **闭合（B-06/B-07 + 复核 BLK-05）** |
| 32 request.window 可绕过 range | §5.2：预览签发固定 token.window/requestHash/状态机；导出用 token.window 不按墙钟重算；伪造/过期/复用拒绝 | **闭合（B-03）** |
| 33 Windows 崩溃丢目标/staging 残留 | §10：journal 先写+copy bak（禁 move-before-journal）+恢复/孤儿 bak；staging marker dataDir/pid 即时清理；崩溃注入全边界 | **闭合（B-04）** |
| 34 verify/builder 规则双实现 | §3.2/§3.3/§6.1/§6.5：共享 schema/path-fold/privacy-rules 直接 import；token/凭据/`PatternSet` 统一；audit-legacy registry adapter（C-15）+ privacy-v1 严格格式；JSZip createFolders:false + verify 严格目录拒绝 + builder→verify parity；memory 明文 pending 单一恢复源兼容 | **闭合（B-06/B-09/B-10 + 复核 BLK-02/03/04）** |
| 35 adapter 不存在字段/audit 自由文本 | §7：main `collectDiagnosticsSnapshot` 精确字段；真实 PlatformState/SecurityRisk/ResourceScope/UpdatePhase/DTO；audit 枚举/ID/actorRole/聚合；worker 不取 main 对象 | **闭合（B-05）** |
| 36 Worker 生命周期/native/asar | §11：持久 worker/jobId 取消/超时重建/fallback；§11.2 六步 gate（dev+packaged asar+WAL audit+结论记录+命令/版本证据）；Worker payload 快照契约 | **闭合（P0a gate 必须执行）** |

### 15.3 v2.2 复核 BLK-01 ~ BLK-05 → v2.3 闭合对照（并确认 BLK-01..36 不倒退）

| 复核 BLK | v2.2 复核问题摘要 | v2.3 闭合位置/机制 | 状态 |
|---|---|---|---|
| BLK-01（B-01/B-02 fail-open） | journal/pending 无 expectedPatternSet；journal 后 registry 前/写失败恢复用旧 registry 通过并清标记；redactSession 缺 sessionId 删除目标；registry temp 窗口未覆盖 | §1.4 C-09/C-14；§2.6 `buildPatternSet`+pending expectedPatternSet+hash 合并+failClosed；§3.1 Logger journal v3 含 expectedPatternSet/`targetSessionId`/`deleteSelector`、registry 写失败保留 journal、恢复重放删行；registry temp 仅 hash 且合并验证后清理；§13 第 2/3 测试含 registry 前/写失败/部分替换删行 | **闭合** |
| BLK-02（C-10 所有权/文件清单） | C-10 目标不是 371 共享核心，§11.1/§16 漏列 audit/chat/memory 文件与 audit snapshot 归属 | §1.4 明确 371 owner=C-09/C-11；372（owner 批准修改共享存储文件）=C-10/C-14/C-15（`packages/approval/src/audit.ts`、`chat-session-store.ts`、`memory/store.ts`、`memory/service.ts`、audit snapshot、`privacy-coordinator.ts`、`privacy-store-adapters.ts` 及测试）；§11.1 修改/新增清单与 §16 步骤 1-5 全列；owner 不批准时验收同步重谈 | **闭合** |
| BLK-03（MemoryService 明文 journal 冲突） | 新无明文 coordinator journal 与既有 `memory/privacy-pending` 明文 texts、`memory-r8-regression.test.ts:544` 及 `resumePendingPrivacy` 冲突；双恢复源 | §2.6 单一恢复源=既有 MemoryService `privacy-pending`（保留明文例外/测试/身份 fence/清零删除）；删除 v2.2 用于记忆删除的 `privacy-delete-journal.json`；`privacy-register-journal.json` 仅非记忆秘密（无明文）；明确启动恢复顺序；store 自带 pending 与 memory pending 幂等共存；§13 必跑 memory-r8/round7 + 共存崩溃测试 | **闭合** |
| BLK-04（audit registry schema） | `audit.db.privacy-redactions.json` 仅 `{patterns,characters}` 无 version/physicalNewline，通用 loader 会报损坏 | §1.4 C-15；§3.3 按 store 分派：audit 专用 `loadAuditPatternSet` 解析 audit-legacy `{patterns,characters}`（缺 version 兼容、physicalNewline=false）+ audit DB `audit_redactions`/`audit_redaction_characters` 只读并集；通用 `openReadOnly/loadPatternSet` 仅用于 privacy-v1（logs/errors/sessions/memory）；可选 AuditStore 未来写 v1 超集且兼容旧格式；§13 旧 audit-only/表-only fixture；不写/不迁移源 | **闭合** |
| BLK-05（summary.md 裁剪） | summary.md ≤256 KiB 但无问题上限/字节裁剪算法/省略计数/最坏测试 | §6.1 `SUMMARY_MAX_PROBLEMS=100`, `SUMMARY_MAX_BYTES=256KiB`；§6.2 模板与上限；§6.3 固定模板+同序候选+完整字符串 UTF-8 字节累加+omitted 精确回退+`truncated.summaryProblemsOmitted=counts.problems-listed`；manifest/verify 字段；§13 500 组×5×128B traceIds 最坏夹具 | **闭合** |

**不倒退结论**：BLK-01 ~ BLK-21 与 BLK-22 ~ BLK-36 的设计立场全部保留（§15.1/§15.2）；v2.2 已闭合项（B-03/B-04/B-05/B-06/B-08/B-09、BLK-24/26/31/34/35 等）未回退，仅按复核报告补强 N-01~N-14；BLK-36 gate 仍为必须执行项。

### 15.4 v2.3 复核 BLK-06 ~ BLK-09 → v2.4 闭合对照（BLK-01..36 保持不倒退）

| 复核 BLK | v2.3 复核问题摘要 | v2.4 闭合位置/机制 | 状态 |
|---|---|---|---|
| BLK-06（coordinator journal→Logger 步骤前崩溃 fail-open） | Logger 无 hash-only apply；coordinator journal 已写、Logger 自有 journal 尚未写时崩溃，`recoverLogs()` 无 journal+旧 registry 放行，旧日志明文残留 | §1.4 C-16；§3.1 新增 `Logger.applyRedactionPatterns(set)`（hash-only：merge/verify registry→写/复用 journal op `applyPatternSet`→copy bak→tmp→rename 全段重写+verify；失败保留 journal/failClosed；幂等/无日志兼容）；§2.6 coordinator 恢复先 `recoverLogs()` 再 `applyRedactionPatterns(expectedSet)`，Logger step 验证通过才标 done/删 coordinator journal；启动顺序按真实构造（Logger 先构造但不声称 coordinator 完成，coordinator 后补 hash-only apply）；§13 新增 coordinator journal 后/Logger journal 前崩溃测试 | **闭合** |
| BLK-07（MemoryStore 未重写 truth 文件） | C-10/`redactTexts`/apply 仅 SQLite，user.json/agents/projects/episodes.jsonl truth 文件未脱敏；truth-batch/身份 fence/pending 无定义；provider key 测试漏 memory | §1.4 C-10/C-17；§2.6 明确 MemoryStore `applyRedactionPatterns`/`redactTexts` 路径：先 pending（expectedPatternSet）+ merge/verify registry→先 `recoverTruthBatch`→`allScopeFiles`/`readTruthFilesVerified` 身份 fence 发现全部 truth 文件→PatternSet 脱敏（等价 `redactEntryForPrivacy`，含 text/excerpt/pendingOp/status）→`commitTruthBatch` 原子提交→SQLite/FTS+compact→验证磁盘+DB 无 pattern 后删 pending；失败保留 pending+failClosed；§13 新增 user/agents/projects/episodes.jsonl/memory.db 重启+reconcile 后无 secret 与 truth-batch 中断恢复测试 | **闭合** |
| BLK-08（§16 step 2 依赖 step 3/4 才创建的文件） | 371 C-09 依赖 C-14（归 372）、C-11 依赖 privacy-rules（step 4）；按原顺序 371 无法编译或越权改 372 文件 | §1.4 ownership/前置依赖；§16 重排：step 2 **372 先合共享纯模块前置 PR（C-14 privacy-redactions + shared/diagnostics/privacy-rules.mjs + schema 常量）** → step 3 **371 owner C-09/C-11（仅 import 已合常量/函数，禁止改 372 文件）** → step 4 372 C-10/C-15/C-16/C-17/Logger/Memory truth/coordinator；step 5 起 snapshot/gate/bundle/UI/API；明确分支/合并依赖图与验收顺序 | **闭合** |
| BLK-09（Logger 无 event/typed/轮转且 raw 行契约未冻结） | 49c9d16f Logger 只有 log/export/registerSecret/redactSession/redactMemoryPromptLogs；设计误写为现有/保持；`EVENT_FIELDS` 不含旧 msg/ctx；raw typed 行与旧 log 投影未定义，error.recorded traceIds 无落盘契约 | §1.2 事实校正；§1.4 C-16 明确 Logger v2 全为 372 新增；§3.1 冻结 `Logger.event(name,fields)` 签名/同步写/轮转/字段白名单/raw typed 行 schema（无 msg/ctx、`v:1,kind:'diag',level,component,event,...`）与 `SCHEMA_KEYS`；§6.1/§6.3 冻结旧 `Logger.log` `{ts,level,msg,ctx}` 投影（`kind:'log',event:'legacy.unclassified'`, msg/ctx 不输出，仅白名单 ctx ID/errorCode/durationMs/count 提升，非法行计数 `LOG_LINE_MALFORMED`/`LOG_LINES_SKIPPED`）；§6.4 error.recorded 由 typed raw 行顶层字段采集；§13 parity fixture 覆盖新/旧/坏行 | **闭合** |

---

## 16. P0a 最终可执行顺序（含所有权/依赖图/文件/验收）

> 原则：先冻结契约与共享纯模块（372 前置 PR），再由 371 改共享核心，再由 372 改共享存储/Logger/Memory/协调器；随后 snapshot/gate/bundle/UI/API；任何时刻 371/共享存储旧测试与 `error-store-v2/problem-identity/error-center-reconcile/memory-r8/memory-round7/memory-service/audit/logger/privacy-redactions` 必须全绿；不修改 main、不提交（实施者按任务分支流程）。

### 依赖图（硬序）
`step1 契约/owner 批准 → step2 372 共享纯模块前置 PR（C-14 privacy-redactions + privacy-rules.mjs + schema.mjs 常量）合入 main → step3 371 owner C-09/C-11（仅 import step2；不修改 privacy-redactions/privacy-rules）→ step4 372 C-10/C-15/C-16/C-17（共享存储+Logger v2+Memory truth+coordinator）→ step5 main snapshot/audit WAL/readonly/health → step6 worker gate → step7 bundle/verify/writer → step8 previewToken/UI/旧 diagnostics/E2E → step9 trace/API/sink/最小事件 → step10 最终验收`。

1. **确认基线/冻结契约与所有权（step 1）**：从 `origin/main=49c9d16f` 开 372 分支；在 PR/设计附录记录 owner 对 372 修改共享存储文件的明确批准（`packages/approval/src/audit.ts`、`chat-session-store.ts`、`memory/store.ts`、`memory/service.ts`、`logger.ts`、`privacy-redactions.ts` 及测试）；冻结 C-09~C-17 接口签名/`PatternSet` 变体与审计 `redactionVariants` 一致性/pending/journal schema/Logger raw schema；先写 golden/fixture（真实 tokens、bare `sk-`、旧 data/keyring、旧 audit-legacy registry/表、memory privacy-pending 共存、nextOffset、真实 audit/platform/update 枚举含 `decision:'executed'`、snapshot DTO+privacyRecovery health、schema 上限、summary 最坏 500×5×128B traceIds、Logger raw 新旧行/error.recorded）。
2. **372 共享纯模块前置 PR（step 2，先合入 main 或同 PR 先提交；不依赖 371 改动）**：
   - `apps/desktop/electron/main/privacy-redactions.ts`（C-14）：`PatternSet`/`buildPatternSet`（与 `register`/audit variants 同源）/`registerPatternSet`/`mergePatternSet`/`redactWithPatternSet`/`containsWithPatternSet`/`openReadOnly`/`loadPatternSet`/`loadAuditPatternSet`/`unionPatternSets`/public matches/head-tail 预筛、v1 兼容、0 patterns 无 tombstone 允许、有 patterns 缺 tombstone failClosed、非法 head/tail/audit version failClosed；
   - `apps/desktop/shared/diagnostics/privacy-rules.mjs`（credential shapes 5 种+path 规则基础，Logger/problem-identity 共享）；`apps/desktop/shared/diagnostics/schema.mjs` 冻结常量（tokens、EVENT_KINDS/FIELDS/ATTRS、RAW legacy/diag schema 字段、真实 SecurityRisk/ResourceScope/PlatformState/UpdatePhase、summary/errors/manifest/events 上限、SESSION_ID_RE、sha 口径/错误码正则）；`.d.mts`/`types.ts`；
   - 验收：TS typecheck（shared 解析）；单测 PatternSet 变体/register/audit variants parity、openReadOnly/loadAuditPatternSet 旧格式、凭据形状正反 fixture；此 PR 不改 371 核心/共享存储。**371 owner 不修改本步骤文件**。
3. **371 owner 共享核心补丁（step 3；基于 step2 已合 main）**：
   - C-09 `ErrorStore`：`redactTexts` 用 `buildPatternSet` → pending `${errorsDb}.redaction-pending.json`（expectedPatternSet，无明文）→ merge/verify registry → 事务全列重写/验证；恢复从 pending 期望集合 hash 合并 registry（缺 pattern 也可恢复；写失败保留 pending+failClosed 不清）；不变量（fingerprint/aggregation/索引/user_version）；只读 health getter/`redactionRecoveryFailed`；
   - C-11 `problem-identity.ts`：`CREDENTIAL_PATTERNS` 加裸 `sk-`/对齐 privacy-rules（只 import 常量不修改）；golden 扩充（已有 fixture 不变）；C-12 类型/文档确认；
   - 验收：`problem-identity.test.ts`/`error-store-v2.test.ts`/`error-store.test.ts` 全绿 + pending 写后 registry 前/写失败 ENOSPC/EACCES 崩溃注入不 fail-open；不改 schema/既有 golden 非预期行为；**C-09 验收只可在 step2 已合后执行**。
4. **372 隐私基础设施/共享存储/Logger v2/协调器（step 4；需 owner 批准改共享存储）**：
   - `logger.ts`（C-16）：新增 `event(name,fields)` typed raw 行/`SCHEMA_KEYS`/2MiB×5 轮转/journal v3（expectedPatternSet+`targetSessionId`/`deleteSelector`）/无条件 `recoverLogs`/**hash-only `applyRedactionPatterns(set)`**/目录兼容；`scrubCredentials` 5 形状；
   - `packages/approval/src/audit.ts`（C-10/C-15）：pending+apply（hash/registry/DB 两表/旧 registry 兼容/可选 v1 超集/策略 B snapshot）、rollback 测试兼容（health 门控不阻断 append/query/exportJsonl）；`chat-session-store.ts`（C-10 pending/apply，只脱敏不负责删除目标）；`memory/store.ts`（C-17 truth 文件全量重写+SQLite/FTS+commitTruthBatch+身份 fence+pending；`redactTexts` 复用）；`memory/service.ts`（保留既有明文 privacy-pending 为唯一删除恢复源；构造 `loadPendingPrivacyJournals`→MemoryStore 构造→延后/幂等 `registerPendingPrivacySinks`→`resumePendingPrivacy`；sink 接 `RuntimePrivacyStores`）；
   - 新 `privacy-coordinator.ts`（非记忆秘密 `registerRuntimeSecret`+`privacy-register-journal.json` 无明文/expectedPatternSet/keyRef；recoverRegisterJournal 对 Logger 先 recoverLogs 再 hash-only apply、其他 store apply；失败保留双 journal+failClosed）；`privacy-store-adapters.ts`（`RuntimePrivacyStores` 接口/Audit/ChatSession/MemoryStore/ErrorStore/Logger/Gate adapter，无 ChatStore/gate registry）；`runtime.ts`（装配/`registerExistingKnownKeys` 枚举 builtin+providers+active+reserved/RAG、启动恢复顺序、health 聚合）；
   - 验收：§13 第 1/2/3 项全绿（含 memory-r8/round7/memory-service/audit/logger/privacy-redactions 旧测 + 新增崩溃/共存/coordinator→Logger 前崩溃/truth 文件磁盘字节/truth-batch 恢复/Audit rollback/Logger raw 行轮转/多 registry/旧 sk- 升级夹具）；导出前后所有源 registry/DB 文件不变；崩溃注入无明文/无 fail-open。
5. **main snapshot/audit WAL/readonly/health（step 5）**：
   - `diagnostics-snapshot.ts`：`collectDiagnosticsSnapshot` 真实来源/分类/校验，含 `health.privacyRecoveryFailed/Codes`（覆盖 logger/errors/audit/sessions/memory/register 全部 pending/journal/failClosed/MemoryService failure/write-block/truth-batch/ErrorStore flag）与 `environment` 采集来源（app.getLocale/Intl/screen）；无路径/自由文本；audit `decision:'executed'`→other、真实 actor→other；
   - `audit-readonly.ts`：策略 A WAL readonly 重试或 gate 失败切 B `AuditStore.createReadOnlySnapshot`（372 owner）；audit pattern loader 用 `loadAuditPatternSet`；`error-store-readonly.ts` `openReadonlyErrors`/`readProblemsWindow`（rows+totalGroups+totalOccurrences）/`readErrorStoreHealth`/`listFingerprints`；
   - 验收：真实类型 fixture 输出仅枚举/白名单；errors.db 字节/mtime/文件列表不变且 pending/health 失败拒绝；audit A/B Windows/packaged；worker payload 可序列化隐私扫描无路径/自由文本；preview/export 入口检查 `health.privacyRecoveryFailed`+所有 pending 文件。
6. **Worker gate（step 6；§11.2 六步；N-04）**：
   - 在 `apps/desktop` cwd 修改 `apps/desktop/scripts/build-main.mjs` 新增 worker entry/banner/external；先 spike 验证 worker_threads + better-sqlite3 + jszip（含 `sessions/<id>.jsonl` createFolders:false）dev+packaged asar；验证 WAL audit 与策略 A/B；记录 A/B/C 决策/命令/版本/输出；如失败切 B/C 并写 `docs/operations/diagnostics-bundle.md`；
   - 验收：gate 记录通过；常驻 preview/export worker + jobId 取消 + 超时/崩溃重建 + 退出清理测试；连续 10 次输入变化不堆积/不重启；主线程无 >50ms。
7. **bundle builder/verify/writer（step 7；B-04/B-07/B-09 + BLK-05/09/N-14）**：
   - `bundle-builder.ts`：先建 traceId map（N-08 前置）→投影（Logger raw typed→activity/旧 log→legacy.unclassified，无 msg/ctx；audit）→events 排序/单行占位/ts 过滤/畸形计数→errors 行+字节选定（lastTraceId 回退 traceIds[0]）→summary 固定模板+≤100/≤256KiB/omitted=0 不输出行/sourcesDegraded `source:code:count` 排序聚合→manifest 行+字节/≤256KiB 先定稿再 zip（超限重建 zip 并重算 manifestSha256）；JSZip `createFolders:false`；
   - `bundle-writer.ts`：journal 先写+copy bak+partial/fsync/rename/恢复/孤儿 bak+staging marker dataDir/pid 死进程即时清；`export-history.ts`；
   - `apps/desktop/scripts/diagnostics/verify-bundle.mjs` + bundle-reader：根 `yauzl@3.2.0`（package.json+pnpm-lock+许可）、CRC32 Node22 兼容、目录/未知/symlink 拒绝、summary/omitted=0/`sourcesDegraded`/raw 投影规则校验、语义域隐私；
   - 验收：§13 第 4/5/8 项；含 sessions 包 builder→verify 通过；最坏 500×5×128B traceIds summary/manifest/errors ≤上限且计数精确；单行>8KiB/raw parity/events kind/ts；Windows fallback 每边界崩溃恢复；staging 崩溃即时清理。
8. **previewToken/export service/UI/旧 diagnostics/E2E（step 8；B-03/B-05 + N-01/§6-9/11）**：
   - `diagnostics-export-service.ts`：previewToken 仅接受 unused 原子置 in_flight、失败回 unused、used/in_flight 拒绝 `DIAG_BUSY`/`DIAG_INVALID_REQUEST`；窗口冻结/requestHash/单飞/审计摘要/recentBundles/保存框；`ipc.ts` 新 channel/删除旧 `sparkii:diagnostics`/`recentLogs`/`appendError` 白名单+sessionId/meta；preload 类型删除旧 diagnostics/新增接口/`ErrorPage.nextOffset` 必需/`appendError` sessionId；
   - `DiagnosticsExportDialog/History`、`ErrorNotice`、ErrorCenter/Shell/SettingsView/ExportFeedback/Update/Settings 入口与失败常驻态、`recentLogs`；`ErrorProvider` nextOffset 保持/失败提示/剪贴板 rejected Promise 可见失败；`export-path` 调用点 `!app.isPackaged` 控制 env 且保持 `export-path.test.ts` 旧 3 参兼容；全部 `SPARKII_E2E_*` 门禁；
   - 验收：§13 第 4/10 项；E2E 场景①-⑤隔离（`SPARKII_DATA_DIR`/`--user-data-dir`/AppData 临时、`general.spec.ts` 等补齐、真实目录未触碰、fetch/net 0 次）；旧 Settings/audit-export 测试同步 mock/断言后全绿。
9. **trace/API/事件（step 9；保留 BLK-20/P0a 最小 + N-13）**：
   - `trace-context.ts` RequestMeta/AsyncLocalStorage/registerTracedHandler；API 位置参数末参 meta；Pi envelope/context/contentPolicyError/runtime_error/prompt_error traceId（agent-host 不算编号）；main `recordErrorSafe` 回填/`error-updated`/`error.recorded` sink（调用 step4 的 `Logger.event` typed raw 行）；`event-schema.ts` 输出 attrs 白名单/kind 映射/aggregate；关键链路最小事件（chat send/doc parse/bid import/export）按 §7.2/§11；`runtime.ts` 通过 `RuntimePrivacyStores` 注入句柄；
   - 验收：全链 trace 从 IPC→Pi→runtime_error→recordError→转发/sink→Logger raw `error.recorded`→worker/events/traceIds；无正文/工具输出/文件名；默认导出白名单无敏感。
10. **最终验收（step 10）**：`pnpm test`/typecheck/lint 全绿（371旧+共享存储旧+372新）；E2E 隔离/隐私否定夹具/性能预算；gate 记录附 PR；完整 `verify-bundle.mjs` 对 builder 输出全绿；summary/manifest/errors/events 上限与省略计数/verify 对齐；审计摘要/历史/错误处理无路径/秘密；所有 C-09/C-10/C-11/C-14/C-15/C-16/C-17 接口/测试落地；`memory-r8/memory-round7/memory-service/audit/logger/privacy-redactions` 与新增 truth/coordinator/raw 行测试全绿；owner 5 条口径逐条打勾。若有未完成项只能移入 P0b 并明确记录，不能降低隐私 fail-closed/只读/schema 上限。

---

## 17. 物证索引（基线 49c9d16f）

- 共享核心：`apps/desktop/electron/main/problem-identity.ts`（13-16,18-39,79-166,190-265,267-331）、`error-store.ts`（37-44,126-136,138-166,172-266,269-288,310-363,381-428,433-551）、`error-store-migrations.ts`（21-29,69-137,211-347）、`error-recorder.ts`、`apps/desktop/test/{problem-identity.test.ts,fixtures/problem-identity-golden.json,error-store-v2.test.ts,error-store.test.ts,error-center-reconcile.test.tsx,logger.test.ts}`。
- 日志/隐私：`apps/desktop/electron/main/logger.ts`（21-22,60-64,149-233：现状仅 log/export/registerSecret/redactSession/redactMemoryPromptLogs，**无 event/typed/轮转**；write为 149-155）、`privacy-redactions.ts`（32-97,114-146,154-219）、`apps/desktop/electron/main/runtime.ts`（205-210,294-302,325-333,499-508,718-723）、`apps/desktop/electron/main/memory/store.ts`（295,1524-1553 `redactTexts` 仅 SQLite,1717-1809 `deleteMemoryEntriesBySession` truth-batch 身份 fence）、`memory/service.ts`（111-177,230-240,920-1235,1277-1292,1576附近 `privacy-pending`/`.privacy-write-block.json` 恢复）、`apps/desktop/test/memory-r8-regression.test.ts`（355-405,530-568 明文 pending 断言在 :543）、`memory-round7-regression.test.ts`。
- 平台/审计/更新/会话：`platform-session.ts`（346-378,400-408,409-415,462-472,1288-1299）、`packages/approval/src/audit.ts`（10-31,72-73,268-275,338-357 `loadRegistry`,360-381 `persistRegistry` 实际 `{patterns,characters}` 形状,567-571,758-805）、`packages/approval/test/audit.test.ts`（96-122 rollback 兼容约束）、`packages/approval/src/security/types.ts`（60-70）、`update/types.ts`（4-56）、`runtime-provision.ts`（88-142）、`knowledge-scrub.ts`（374-380）、`chat-session-store.ts`（54,59-80,215-220,311-325,332-370）、`apps/desktop/electron/preload/api-types.ts`（160-183 `ErrorPage.nextOffset?`,720-723,1080,1119-1124 appendError 无 sessionId）。
- UI/旧通道/构建：`packages/ui/src/patterns/ErrorCenter.tsx`（7-44,181-189,212-226,286-495,531-537 copyProblemCode,539-620）、`Shell.tsx`（475-481）、`apps/desktop/src/App.tsx`（146-160）、`apps/desktop/src/shell/SettingsView.tsx`（94,581）、`ipc.ts`（1203-1207,2624,6682,7085-7107）、`export-path.ts`（11；调用点控制 env）、`apps/desktop/scripts/build-main.mjs`（43-77，**实际路径**，`:20` 要求 cwd=apps/desktop）、`apps/desktop/electron-builder.config.mjs`（30 asar:true）、`apps/desktop/package.json`（47 jszip 3.10.1）、根 `package.json`（现无 yauzl）、`packages/agent-host/src/session-content-policy.ts`（259-263,294-296）、`knowledge-scrub.ts`（159-185）。

（本设计稿仅写入当前 worktree `notes/design-diagnostics-bundle-v2.4.md`，未改源码/设计稿 v2.1/v2.2/v2.3，未提交。）
