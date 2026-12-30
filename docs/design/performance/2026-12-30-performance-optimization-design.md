# SparkiiDesktop 0.2.x 性能优化实施设计稿 v1

- 日期：2026-12-30
- 状态：**设计稿，未实施**（不改产品代码、不开 PR）
- 依据：`docs/design/performance/2026-12-30-performance-audit.md`（同目录，下称“摸底报告”）
- 仓库：SparkiiDesktop-Pi，`main` @ `8a69701f`（0.2.4）
- owner 决策：按摸底报告推荐，实施全部 **P0-1..P0-7** 与 **P1-1..P1-5**；流程 = 设计审核 → 实施 → 结尾审核 → 测试。

---

## 1. 总览与分批

### 1.1 目标（对应摸底报告的实测基线）

| 场景 | 当前实测 | 目标 |
|---|---:|---:|
| 空数据 + 已解压 runtime 启动→窗口可见 | 6,274 ms | 不劣化（≤ 7.5 s，含新启动阶段） |
| 带 743 KB 真实日志副本热启动→窗口可见 | 56,151 ms | **≤ 基线 + 2 s（≤ 8.5 s）** |
| 首次启动（无 runtime）：窗口/启动画面可见 | 进程启动→assemble 末尾标记 95,042 ms（期间无窗口） | **启动画面 ≤ 3 s 可见**，runtime 解压后台进行且有进度/可观测状态；不阻塞首屏 |
| 5 分钟平台刷新阻塞（`bootstrap`→`config_loaded` 空窗） | 33.9–65.0 s（日志 13+ 次实测） | **相同 Key 刷新路径主线程阻塞 < 500 ms**；旧日志/审计不回写 |
| 同 Key 重复登记日志 | 2,953 行/633 KB：39,574 ms；3,387 行/743 KB：53,841 ms | **< 10 ms（幂等零额外工作）** |
| `AuditStore.redactTexts` 同模式重复调用（29,738 行） | 16,106 ms（含全表扫描+VACUUM） | **< 10 ms**；新模式回填主线程单次阻塞 ≤ 100 ms（分片/后台完成） |
| `Logger.redactMemoryPromptLogs` 启动扫描（743 KB） | 48,267 ms | **无待清理行时 < 50 ms，且不改写日志文件** |
| `startupScan` pending 345 MB 安装包 | 每次启动 3,816 ms，且在窗口前 `await` | 不阻塞首屏；后台校验；同进程重复校验零额外 SHA-512 |
| 15 分钟运行 event-loop lag | 每 300 s 对齐一次 30–60 s | **无 300 s 对齐的长任务尖峰**；主线程单次阻塞 < 100 ms |
| 安装包体积 | 安装目录 911 MB，`app.asar` 226 MB（15,730 文件） | 相对基线减少 ≥ 40 MB `app.asar`（目标 ≤ 190 MB）、文件数减少；主进程 bundle 17.8 MB 不再增大，pi-runtime bundle 去重 |

### 1.2 批次划分与依赖顺序

按“安全边界 + 可独立验证”拆 P0 为 **2 个可独立合入子批**，P1 为 **1 个实施批**；建议按顺序实施、逐批验证：

| 批次 | 包含项 | 核心目标 | 改动模块/文件（预估） | 依赖与合入边界 |
|---|---|---|---|---|
| **P0-A：脱敏/日志/周期卡死根治** | P0-1、P0-2、P0-5、P0-7 | 消除“启动期全日志重写”和“每 5 分钟 onSecret 同步阻塞 30–60 s”；建立统一脱敏内核与幂等登记 | `packages/approval/src/redaction-core.ts`（新）、`packages/approval/src/index.ts`、`packages/approval/src/audit.ts`、`apps/desktop/electron/main/privacy-redactions.ts`、`logger.ts`、`error-store.ts`、`chat-session-store.ts`、`runtime.ts`（onSecret/Logger 接线）、`platform-llm.ts`（同 Key 幂等）、`memory/service.ts`（构造器调用）及相关测试 | **独立可合入**。不改变启动阶段/窗口时机与更新扫描，只改变脱敏/日志/平台刷新行为；合入后立即消除最大卡死源与启动日志重写。 |
| **P0-B：启动解耦与周期任务减负** | P0-3、P0-4、P0-6 | 启动画面/ runtime/更新扫描/文档解析不再阻塞首屏；雷达同步错相位+减主线程负载 | `apps/desktop/electron/main/index.ts`、`runtime-provision.ts`、`document-parse-layout.ts`、`document-read.ts`、`runtime.ts`（hostShell 就绪动态化）、`update/local-artifacts.ts`、`update/service.ts`、`update-bootstrap.ts`、`update/verified-artifacts.ts`（新 sidecar）、`radar-sync-coordinator.ts`、`radar-lifecycle-service.ts`、`apps/desktop/public/boot.html`（新启动页）及测试 | **可与 P0-A 独立合入**，但建议按 A→B 顺序验证（P0-B 的“启动 ≤ 基线+2s”验收依赖 P0-A 已消除日志重写）。P0-B 内部顺序：P0-3 → P0-4 → P0-6。 |
| **P1：结构与体积瘦身** | P1-1、P1-2、P1-3、P1-4、P1-5 | 减包体、拆 `ipc.ts`、清理确认的死代码/研究原型、维护任务分片、依赖收敛 | `electron-builder.config.mjs`、`scripts/build-main.mjs`、`electron/pi-runtime/*`、`electron/main/ipc.ts` → `electron/main/ipc/*`、`runtime.ts`、`update/installer.ts`、`update/service.ts`、`memory/consolidation.ts`、`knowledge-scrub.ts`、`packages/*/package.json`、`pnpm-lock.yaml`、打包后裁剪脚本（新） | P1 作为一个批次；建议内部提交顺序：P1-2（拆分 IPC、稳定基线）→ P1-1（打包裁剪/pi-runtime 去重）→ P1-3（遗留/原型清理）→ P1-4（维护任务分片）→ P1-5（依赖收敛）。P1 不改变 P0 的外部契约。 |

### 1.3 不可越过的总原则

1. **先取证再落地**：对摸底报告 §4 的待验证假设，凡影响设计/验收的，先执行 §2 的最小验证并记录基线；不得用“猜”改隐私/更新/权限逻辑。
2. **隐私 fail-closed 优先于性能**：任何性能优化（缓存、跳过扫描、异步回填、轮转）都必须证明不会让已登记明文出现在磁盘/导出/日志/审计/错误中心/会话记录；证明不了就保留同步兜底或更保守方案。
3. **安全/契约语义冻结**：更新验签、STATE_TAMPERED、审计链、IPC channel/入参/错误码、key/账号代际绑定、数据库/状态文件迁移兼容、当前版本 pending 包保留策略（`installer.ts:1363-1371`）不得改动。
4. **每个修复必须有否定式测试**：删掉该修复就会失败的断言（幂等/零写入/零扫描/不泄露/不重复校验等），不能只写“happy path 更快了”。

---

## 2. 待验证假设的验证前置步骤

实施前（T0）执行，产出 `docs/design/performance/2026-12-30-perf-baseline.md` 或测试日志；不写 owner 真实数据目录（只用只读副本/隔离临时目录）。

| 假设 | 是否阻塞设计 | 最小验证步骤 | 若验证结果不同时的设计调整 |
|---|---|---|---|
| H1 Defender 放大首启 | 否（只影响 5–10 min 的归因） | 在临时目录分别对 Defender 开启/对临时目录加排除（若允许）计 Portable Git + document-parse 解压；并记录一次全新安装到首屏的时间 | 若 Defender 是主因，P0-3 的启动画面与后台进度更重要；不改解压/校验正确性 |
| H2 旧 data 目录叠加首启 | 否 | 用真实 data 的只读副本（不含 keyring 或临时 keyring）测启动各阶段时间；记录日志行数/审计行数 | 确认 P0-1/P0-2/P0-4 是必做项；若旧 sessions 清扫占比高则 P1-4 优先级提高 |
| H3 owner “10 分钟”体感 vs 5 分钟周期 | **是（验收口径）** | 在 owner 日志统计 `platform_llm_config_loaded.tokenSource` 与 bootstrap 周期；若 owner 不是 `api_key`，查本机 10 分钟候选：memory consolidation、radar retry 600s、OS/AV 计划任务 | 若 owner 是 `session` token，P0-2 对周期卡死不生效（仍对隐私删除/其它注册有性能收益），需额外诊断/修复 10 分钟来源后再关闭 P0-2 的验收项；本机 67/67 `api_key` 表明当前开发/测试账号受影响 |
| H4 微基准 vs 生产 Electron 差异 | 否（基线口径） | 用安装版隔离副本 + 临时 `performance.now()` 探针（不改产品代码：可对打包后 main 副本或单测 harness 注入）分别测 `Logger.registerSecret`/`AuditStore.redactTexts`/`onSecret` 总耗时 | 调整验收目标只按**实际生产观测**（bootstrap→config_loaded 空窗）；微基准用于回归比较，不拿 Node 26 绝对值卡线 |
| H5 knowledge scrub 竞争 | 否（P0-B 启动阶段相关） | 在临时副本上测 `KnowledgeScrubber.sweep()`（206 文件/36.3 MB）耗时、最大单事件循环阻塞、是否改写文件 | 若阻塞 >500 ms，P0-B 将其移到首屏后空闲任务并分片（纳入 P0-3 验收） |
| H6 MemoryService 其它同步 IO | 否 | 在临时副本测量 `assemble` 各子阶段；合成大 memory 文件测 `recoverTruthBatch`/`MemoryStore` | 若 >1 s，纳入 P0-B 启动阶段后台化/懒加载，并作为 P1-4 目标 |
| H7 渲染层大列表重渲染 | 否 | Electron DevTools Performance 录 5 分钟 + 统计 `radar-cache-changed`/`platform-status` 事件数与 Long Task；读取层 500 条上限 | 若渲染 Long Task 显著，在 P0-B/P1 追加渲染侧批量节流（不混入 P0-A 隐私变更） |
| H8 STATE_TAMPERED | 否 | 读取 owner `update-state.json` / `errors.db` 最新记录；确认 0.2.4 是否仍出现；注入损坏副本验证现有行为 | P0-4 不得改动 STATE_TAMPERED/审计链语义；若出现频繁，单独立项定位根因，不用性能补丁掩盖 |
| H9 asar 冷读/AV | 否 | 冷启动（重启后首次）计时 + ProcMon/Windows 事件查看 `Sparkii.exe` 读取；记录 asar 命中 | P1-1 的包体目标按冷启动实测调整，不删功能依赖凑体积 |

---

## 3. P0-A 详细设计（P0-1、P0-2、P0-5、P0-7）

> 批次内提交顺序：**P0-7 共享脱敏内核先落** → P0-5 Logger/Privacy 缓存与轮转 → P0-1 启动清理跳过 → P0-2 幂等 onSecret/Audit 快速路径。四项共享隐私核心，必须一起审、一起回归。

### P0-7 统一脱敏内核，消除多套 Registry/扫描实现

#### 根因复述
- 三套独立实现：
  - `apps/desktop/electron/main/privacy-redactions.ts`（`refresh/register/matches/contains/marker/redact`，被 `Logger`/`ErrorStore`/`ChatSessionStore` 使用）；
  - `packages/approval/src/audit.ts:181-227,392-502,758-805` 自己实现 `redactionVariants/fingerprint/findMatches/solveMarker/redact` 与 SQLite 登记表；
  - `apps/desktop/electron/main/logger.ts:128-198` 又包一层 `redactLine/redactValue/serializeVerified/rewrite`。
- 共性缺陷：`refresh()` 放在每个字符串匹配内部；`register()` 总是落盘；`redactTexts()` 总是全表扫描 + 无条件 `VACUUM`（`audit.ts:769-805`）；登记/文件损坏的校验与 marker 生成逻辑分散，难以证明一致。

#### 具体改动点（before → after）

**新建 `packages/approval/src/redaction-core.ts`（纯计算、无 fs/DB/Electron 依赖）**：

- 类型与常量：
  ```ts
  export interface RedactionPattern { hash: string; length: number }
  export interface RedactionCharacterSet { hashes: Set<string> }
  export interface RedactionSnapshot {
    patterns: RedactionPattern[];      // 已按 length 降序去重
    characters: Set<string>;           // sha256(single char) 集合
    physicalNewline: boolean;
    marker: string;
  }
  export interface RegisterResult {
    snapshot: RedactionSnapshot;
    patternsChanged: boolean;          // 新增了 pattern 变体
    charactersChanged: boolean;        // 新增了 character 指纹
    physicalNewlineChanged: boolean;
  }
  ```
- 迁移/复用现有精确算法（**语义不变**）：
  - `redactionVariants(text)`：`[value, JSON.stringify(value).slice(1,-1)]`；含 `\r/\n` 时追加按 `/\r\n|\r|\n/` 切分的每个非空 fragment 及其 JSON 转义变体（与 `audit.ts:192-200`、`privacy-redactions.ts:121-132` 对齐）。
  - `fingerprint = sha256 hex`、匹配按 pattern length 分组对每个起始位置 hash 比对（与 `audit.ts:215-227`/`privacy-redactions.ts:154-168` 一致）；保持返回匹配按长度降序、起点升序。
  - `solveMarker(candidates=['[已删除]','[REDACTED]','[removed]'])`：先检查候选每个字符不在 character 集且 `findMatches(candidate)==0`；否则从 U+25A0 起逐码点找安全三连字符（与 `privacy-redactions.ts:183-196`、`audit.ts:424-440` 一致）。
  - `registerTexts(snapshot, texts)`：返回新 snapshot 与 `RegisterResult`；**不修改入参**，便于失败时回滚（现有实现先 mutation 再落盘，失败可能留下半更新内存态）。
  - `redactWithSnapshot(text, snapshot)`、`containsWithSnapshot(text, snapshot)`：**不再调用 refresh**；单次批量操作只在入口建一次 snapshot。
- `snapshotFromParts(patterns, characters, physicalNewline)` 校验格式（hash 64-hex、length 正整数等）并生成 marker；迁移现有损坏校验错误语义（损坏抛错，调用方 fail-closed）。

**`apps/desktop/electron/main/privacy-redactions.ts`（改为文件适配器）**：
- 保留对外方法签名兼容：`register(texts): void`、`redact(text, marker?)`、`contains(text)`、`size`、`hasPhysicalNewlineSecret`、`marker(candidates?)`；新增：
  - `registerWithResult(texts): RegisterResult`；
  - `refreshOnce(): RedactionSnapshot`（显式刷新边界）；
  - `withSnapshot<T>(fn: (snapshot) => T): T`；
  - `scrubBatch(texts: string[]): { outputs: string[]; ... }` 或让调用方 `withSnapshot`。
- `refresh()`：保留“签名变化才重读文件”的语义，但只在 `refreshOnce/register/withSnapshot` 调用；**`contains/redact/marker` 使用缓存 snapshot**，不再每条字符串 stat/read（这是 39–54 s 的主要来源之一）。对外的单次 `redact(text)` 自动在入口刷一次 snapshot（兼容调用方），批量调用方使用 `withSnapshot` 只刷一次。
- 持久化事务化：先构造 `nextSnapshot` → `ensureInitialized`/写临时文件/rename/校验为 regular file → 成功后才更新内存 snapshot/signature；失败抛错且内存不变（fail-closed）。保留 `channel`/`privacy-redactions.json` 格式 `{version:1,patterns:[{hash,length}],characters:[hash],physicalNewline}` 不变（旧文件可直读）。
- `registerWithResult`：若 `patternsChanged=false && physicalNewlineChanged=false`，只持久化 characters 变化（如有）并返回 `patternsChanged: false`；调用方可据此跳过历史回填。

**`packages/approval/src/audit.ts`**：
- 删除本地 `redactionVariants/fingerprint/findMatches/solveMarker` 副本，改用 `redaction-core`。
- 保留 `audit_redactions`/`audit_redaction_characters` 表与 `audit.db.privacy-redactions.json` 文件格式/双写迁移兼容（旧库/归档库可读）。
- `redactTexts(texts, opts?)` 拆分：
  1. `registerPatterns(texts)`：计算 variants → 对比 `registryPatterns` + DB 表，得出新增 patterns/characters；持久化 registry（仅变化时）；返回 `{patternsChanged, charactersChanged, changed}`；不触发全表扫描。
  2. 若 `!patternsChanged && !physicalNewlineChanged` → **直接返回 0**（不做 SELECT/UPDATE/VACUUM）。
  3. 若需要回填 → 现有同步 `redactTexts` 保留（供隐私删除等必须同步的路径），内部使用 `snapshot` 一次构造、按列扫描；`compact()` 仅 `changed > 0` 或显式维护调用；新增 `redactTextsAsync(texts)`/`redactTextsChunked` 供 `onSecret` 等非删除路径分片执行（详见 P1-4 / P0-2）。
- 读路径 `query/exportJsonl/mapRow` 继续用当前 snapshot 实时脱敏（即使 DB 回填尚未完成，导出也不泄露明文）——这是允许异步回填的前提。

**`ErrorStore` / `ChatSessionStore` / `Logger`**：
- 统一调用 `PrivacyRedactions` 的 `registerWithResult`/`withSnapshot`；`ErrorStore.redactTexts` 仅在 `patternsChanged/physicalNewlineChanged` 时扫表；`ChatSessionStore.registerRedactions` 仅在变化时落文件。
- `Logger.redactLine`/`redactValue`/`serializeVerified` 改为接收一次 snapshot；批量 `redactLines` 只在入口 `refreshOnce()` 一次。

#### 语义不回归证明
- **任何导出/日志/审计不泄露已登记明文**：
  - 所有输出路径继续走同一 `redactWithSnapshot` 算法；`AuditStore` 查询/导出 `mapRow`（`audit.ts:504+`）实时按当前 patterns 脱敏；`Logger.export`/`log` 对每行/每字段脱敏；`ErrorStore`/`ChatSessionStore` 读路径沿用现有 redactions。
  - 跳过重复扫描仅当 `patternsChanged=false && physicalNewlineChanged=false`：此时不存在“新登记模式”，历史内容不可能因“没有变化的模式集合”此前未脱敏而被漏掉；若首次登记曾失败，`register` 抛错/`dirty` 标记路径不会返回成功（见 P0-1/P0-5 dirty 标记），下次仍会回填。
  - `charactersChanged` 但 `patternsChanged=false`：不影响任何完整 pattern 的匹配结果；只影响未来 marker 候选安全性，已生成的历史 marker 是安全字符串不构成 secret 泄露；仍在注册时持久化 character 集，保持与旧注册表格式一致。
- **跨物理行 secret**：`redactionVariants` 逐字保留现有 newline 切分与 JSON 转义组合；新增核心单测用多行 secret、CRLF/LF/CR、JSON 转义变体覆盖（迁移 `privacy-redactions.test.ts`/`audit.test.ts` 断言）。
- **登记文件损坏仍 fail-closed**：`snapshotFromParts`/文件解析对非法 JSON/字段/长度/哈希/非普通文件/硬链接/symlink 保持抛错；`AuditStore.persistRegistry` 失败仍设 `blocked=true`；`PrivacyRedactions.refresh` 的 `initialized` 标记损坏/缺失逻辑不变；`Logger.outputPreservesSecret` 失败仍抛错不写文件。
- **数据兼容**：`privacy-redactions.json`、`audit.db(.privacy-redactions.json)`、`audit_redactions`/`audit_redaction_characters` 表格式与旧数据完全兼容，不新增必填列；`AuditStore` 构造仍读取旧格式/归档库。

#### 否定式断言（删掉修法就退回）
1. `privacy-redactions` 单元测试：`redact()`/`contains()` 在登记文件未变化时**不调用** `lstatSync/readFileSync`（用注入 fs/spy 计数，或 monorepo 基准断言调用次数为 O(1)/批量而非 O(字符串数)）；删掉 snapshot 缓存会失败。
2. `AuditStore` 在 `redactTexts` 前预登记同一 secret，再次 `redactTexts([same])` 后：`sqlite` SELECT 计数/表 mtime/VACUUM 调用次数为 0；删掉模式判重会失败。
3. 多行/转义 secret、损坏 registry、symlink/hardlink registry、非普通文件等 fail-closed 断言全绿；删掉校验或放宽 variant 集合会失败。
4. 相同输入在新旧实现下 `redact()` 输出、marker、匹配结果逐字一致（黄金测试夹具含中文/emoji/换行/控制符）。

#### 测试计划与目标
- 单测：`apps/desktop/test/privacy-redactions.test.ts`、`packages/approval/test/audit.test.ts`、`audit-migration.test.ts`、新增 `packages/approval/test/redaction-core.test.ts`（变体/匹配/marker 黄金用例）、`apps/desktop/test/logger.test.ts`、`memory-r8-regression.test.ts`、`memory-audit-regression.test.ts`。
- 性能：743 KB 日志 `registerSecret` 同模式 **< 10 ms**；29,738 行审计同模式 **< 10 ms**；新模式批量回填（P0-1/2/4 后）单次主线程阻塞 ≤100 ms。
- 回滚/风险：隐私核心高风险；若发现行为差异，整体回滚本项会恢复重复实现与高耗时；实施时先保留旧私有函数测试对照，逐字比对导入/导出/审计输出。

---

### P0-5 Logger 结构与日志轮转

#### 根因复述
- `Logger.log` 每条 `appendFileSync`（`logger.ts:221`），每条递归 `redactValue`/`serializeVerified`（`logger.ts:208-225`）。
- `Logger.registerSecret`/`redactSession`/`redactMemoryPromptLogs` 整文件读+逐行 `redactLine`+整文件 `rewrite`（`logger.ts:149-198`）。
- `PrivacyRedactions.refresh()` 每次调用 `lstatSync/readFileSync(initializedFile)` + `lstatSync(redactionsFile)`（`privacy-redactions.ts:67-97`）；实测 3,387 行日志重写 53.8 s / 启动清理 48.3 s。
- 日志无轮转/大小上限（`logger.ts:1-233` 无 rotate/cap）。

#### 具体改动点（before → after）
1. **脱敏批量上下文**（依赖 P0-7）：`Logger.redactLine(line, snapshot)`、`Logger.log` 入口 `refreshOnce()`，单行内所有字符串复用同一 snapshot；`redactLines(lines)` 批处理只刷新一次。
2. **日志分段轮转**：
   - 新增常量：`MAX_LOG_BYTES = 16 * 1024 * 1024`、`MAX_LOG_SEGMENTS = 5`、`SEGMENT_SUFFIX = '.log.jsonl'` 命名规则：当前 `sparkii.log.jsonl`，历史 `sparkii.log.1.jsonl` … `sparkii.log.4.jsonl`。
   - 写入前（或周期性检查）若当前文件 `size >= MAX_LOG_BYTES`：`sparkii.log.4.jsonl` 删除（如存在）→ `.3→.4` … `.1→.2` → current→`.1`，然后写新 current；用同步 `renameSync/rmSync`（文件名确定性、旧内容已在登记时脱敏；轮转只移动文件不写内容）。
   - `Logger` 暴露 `listLogFiles(): string[]`（当前段 + 保留段，按新→旧排序），所有日志级隐私操作遍历所有段：
     - `registerSecret`：对所有段逐行脱敏重写（每段原子 temp+rename；每段成功后写对应 dirty 标记清理）；任一段失败则抛错且保留 dirty 标记，下次启动重试。
     - `redactSession`：对所有段过滤 sessionId 行并重写。
     - `export()`：读取所有保留段（旧→新）拼接，保持 `sparkii:diagnostics` `logs` 字段为脱敏后的字符串（与现在单文件格式一致，行序不变；不泄露任何明文）。
   - 写入失败仍不阻断主流程（保留现有 try/catch 语义），但轮转失败要记录/重试，不得悄悄丢弃当前日志行。
3. **dirty 标记与崩溃恢复**：
   - 目录下 `logs/.scrub-pending.json`（或按段标记文件）记录“有已登记 secret 但历史段尚未完成重写”；`registerSecret`/`redactSession` 在开始写前原子写标记，全部段成功后删除；启动 `redactMemoryPromptLogs`（P0-1）若发现 dirty 标记则强制执行全段脱敏重写，否则只扫描是否含 `memory prompt block appended to saddle`（快速子串检查，无匹配直接返回）。
4. **`Logger.log` 写入优化**：
   - 保持 JSONL schema、mtime/顺序语义；单行脱敏后 `appendFileSync` 仍同步写（保证崩溃前已记录事故日志），但每行成本从 O(字符串数×stat/read) 降为 O(字符串数×哈希匹配)；可选在非 error 级别用 `fs.appendFileSync` 批量? 设计采用“保持同步单行写入 + 脱敏内核缓存”，不引入丢日志风险；性能验收以单行 <1ms 为准（现有日志 3.4k 行典型 ctx 很小）。
5. **README/设计备注**：更新 `Logger` 注释说明保留段与隐私回填关系（不新增面向用户 UI）。

#### 语义不回归证明
- **隐私 fail-closed**：任何登记/删除都覆盖所有**保留段**；被轮转删除的段已不可读（不构成泄露）；`rewrite` 仍用 `outputPreservesSecret` 校验输出，失败抛错；`PrivacyRedactions` 文件格式/校验不变。
- **日志导出**：`ipc.ts:6690-6691 sparkii:diagnostics -> logs: await logger.export()` 输出格式仍为原始 JSONL 文本（多段按时间顺序拼接）；不引入额外 schema；单测可注入时钟/段阈值验证。
- **崩溃/失败**：写前 dirty 标记确保“登记成功但重写未完成”的场景在下次启动补做；重写失败不静默删标记；任何一段失败不谎报成功。
- **内存/性能**：批量 snapshot 不做逐字符串 syscall；轮转保证单段 ≤16MB，4 个历史段 + 当前段总量有界（≤80MB，仍可配置）。

#### 否定式断言
1. 对同一文件连续 `registerSecret` 同 secret：`sparkii.log.jsonl` 与所有段 mtime/inode 不变、无临时文件残留、无 dirty 标记；删掉 `registerWithResult` 判重会失败。
2. 多段场景（构造 > 阈值小日志或注入低阈值）：在秘密登记/会话删除后，**所有保留段**都不含该 secret/sessionId；只处理当前段的错误实现会被跨段测试钉死。
3. 注入写失败/重命名失败：dirty 标记存在，下次启动 `redactMemoryPromptLogs` 强制执行重写并清标记；不得出现“文件有明文但无 dirty 标记”。
4. 日志导出仍为合法 JSONL 且含所有保留段行；schema 键顺序/字段不变。

#### 测试计划与目标
- 单测扩展 `logger.test.ts`：无匹配记忆行跳过重写（mtime 不变）；轮转阈值/保留段数；多段 secret 跨行/跨文件、dirty 崩溃恢复、导出拼接、单行性能。
- 基准（真实 743 KB 副本）：`registerSecret` 同 secret **< 10 ms**；首次新 secret 全部段重写目标 **< 1 s**（原 40–54 s；脱敏哈希+JS 串行化，暂定 1 s 上限，实测后微调）；`redactMemoryPromptLogs` 无匹配行 **< 50 ms**。
- 集成：`sparkii:diagnostics` IPC 输出不含 secret；轮转后设置/诊断正常。
- 回滚/风险：中；轮转/多段处理错误可能泄露旧段或丢日志，因此必须先于/伴随 P0-1、P0-2 一起测试；回滚会恢复单文件无限增长。

---

### P0-1 移除/惰性化启动期无条件全日志重写

#### 根因复述
- `MemoryService` 构造器无条件 `this.deps.logger?.redactMemoryPromptLogs()`（`apps/desktop/electron/main/memory/service.ts:133`），位于 `assemble`（`runtime.ts:302-318`）在窗口前 `await`（`index.ts:287`）。
- `Logger.redactMemoryPromptLogs`（`logger.ts:157-169`）即使无匹配行也对全部行 `redactLine` + `rewrite`，743 KB 实测 **48,267 ms**；带真实日志副本热启动实测 **56,151 ms**。

#### 具体改动点（before → after）
- `Logger.redactMemoryPromptLogs()`：
  - **before**：无条件 `readFileSync` → 逐行 JSON.parse 过滤 → `rewrite(lines.map(redactLine))`。
  - **after**:
    1. 若 `listLogFiles()` 为空：直接返回（首次启动零文件零开销）。
    2. 快速检查 dirty 标记（P0-5）：dirty 存在则对全部段执行完整清洗（fail-closed 恢复）。
    3. 否则对每个段做**轻量匹配检查**：先用 `content.includes('memory prompt block appended to saddle')` 快速短路；无匹配子串的段不解析/不重写；若某段有匹配子串，才逐行解析过滤（只删 `msg === 'memory prompt block appended to saddle'`），仅当过滤掉的物理行数 >0 时执行脱敏重写该段（使用一次 snapshot 批量 `redactLines`）。
    4. 若所有段都没有需删除行：**零写盘、零 mtime 变化、直接返回**。
  - 不依赖一次性 marker（因为删除后再次检查无匹配子串自然短路）；保留 dirty 标记处理崩溃恢复。
- `MemoryService` 构造器调用保留（职责在 Logger 内自适应），也可改为显式 `logger.cleanupLegacyMemoryPromptLogs()` 但为最小 API 差异保留原方法名；调用点注释说明“启动清理现在是 O(文件头检查)/无匹配零写”。
- 移除“每次启动都对所有行做 `redactLine` 的副作用”：历史已登记 secret 的重写责任由 `registerSecret` + dirty 标记保证（P0-5），不再借启动清理顺带全量重写。

#### 语义不回归证明
- 正常历史日志中没有 memory prompt 行 → 行为与旧实现最终输出一致，但省掉重写；有匹配行 → 完整过滤并脱敏后重写，格式/编码/换行（`\n`）不变。
- 若存在“已登记 secret 但上次重写中断” → dirty 标记（P0-5）触发全量重写，不因跳过启动清理而留下明文。
- 跨物理行/损坏行：`redactLine` 逻辑不删改；`outputPreservesSecret` 仍校验；损坏行仍保留安全清理路径。

#### 否定式断言
1. 在 743 KB 真实日志副本上运行 `redactMemoryPromptLogs`：文件 mtime/inode/hash 不变，耗时 **< 50 ms**；删掉“无匹配短路”会退回 48 s 重写。
2. 构造含 `memory prompt block appended to saddle` 行 + secret 行的日志：清理后该行消失、secret 行脱敏、JSONL 可解析。
3. 构造 dirty 标记 + 含明文日志：下次清理强制重写并删除标记；删掉 dirty 检查会失败。
4. 热启动带真实日志副本：启动→窗口 ≤ 基线 + 2 s（本机 ≤ 8.5 s；原 56.2 s）。

#### 测试计划与目标
- 单测 `logger.test.ts` / 新增 `logger-startup-cleanup.test.ts`：无文件、无匹配快速短路、含匹配行、含 secret/dirty、损坏行、CRLF。
- 集成/真机：隔离临时目录复制真实日志 743 KB，安装版启动测到 `MainWindowTitle`；目标 ≤ 8.5 s；日志 mtime 启动前后不变。
- 回滚：低风险，可单独回退该调用/短路逻辑；失败会回到每次启动长重写但不会泄露数据。

---

### P0-2 平台刷新同 Key 幂等跳过 `onSecret`，审计/错误脱敏快速路径

#### 根因复述
- `PlatformLlmController.refreshFromPlatform` 对 `api_key` 配置每次无条件 `await storeKey(parsed.key, owner)`（`platform-llm.ts:823-824`）；`storeKey` 每次 `registerSecret`（`522-525`）并重写 DPAPI（`527-528`）。
- `registerSecret` → `runtime.ts:499-507 onSecret` 同步：`Logger.registerSecret`（整日志重写，39–54 s）+ `AuditStore.redactTexts`（16 列全表扫描 + 重复 `findMatches` + VACUUM，16.1 s）+ `ErrorStore.redactTexts` + `ChatSessionStore.registerRedactions`。
- `maintenanceTick` 每 5 分钟一次（`platform-llm.ts:235,590-637`），日志实测 300.1 s 周期、33.9–65.0 s 空窗。

#### 具体改动点（before → after）
1. **`PlatformLlmController.storeKey` 幂等**（`platform-llm.ts:522-534`）：
   - **before**：每次调用 `this.key=key; this.owner=owner; registerSecret(key); secrets.set(key); secrets.set(owner)`。
   - **after**：
     ```ts
     const unchanged = this.key === key && this.owner === owner;
     this.key = key; this.owner = owner;
     if (!unchanged) {
       this.registerSecret(key);
       try { await secrets.set(KEY, key); await secrets.set(OWNER, owner); }
       catch (e) { warn('platform_llm_key_persist_failed', ...); }
     }
     ```
     - 保留首次/换 Key/换 owner 调用 `registerSecret` 与 DPAPI 写入；`clearForLogout` 将 `this.key=null`、`this.owner=undefined`，下次重新写入。
     - `readStoredKey`（`platform-llm.ts:537-549`）读到 storedKey 时也只在 `this.key !== storedKey || this.owner !== owner` 时 `registerSecret`；启动首次 refresh 若 `this.key` 为空仍会调用 `registerSecret` 一次，但 P0-7/P0-5 的“模式未变直接返回”使其为零日志/零审计写。
   - 注意：平台 Key 仍只在 keyring/内存，日志/导出绝不出现明文；指纹缓存不落盘或仅用 SHA-256 内存字段。
2. **`onSecret` 分层**（`runtime.ts:499-507`）：
   - 先统一构造一次“新秘密登记上下文”？仍逐 store 调用，但每个 store 内部先做 `registerWithResult` 判重；
   - `audit.redactTexts` 改为调用新的 `audit.registerAndBackfill(secret)`：
     - 若 patterns/characters/physicalNewline 都没变化 → 直接返回；
     - 若仅新 secret 首次登记 → 同步执行快速/受控回填（见下）；
     - 非删除路径的昂贵回填可改变为 `audit.redactTextsAsync` 后台分片（见 P1-4 接口），但**关键约束**：在这期间所有查询/导出继续用当前 snapshot 实时脱敏；不回退 fail-closed。
   - `errors.redactTexts`/`chatSessions.registerRedactions` 用 `registerWithResult` 快速判重；`logger.registerSecret` 用 P0-7/P0-5 快速判重。
   - 任一 store 失败仍按现有 try/catch 隔离（不阻断登录/刷新）；但 `Logger` 的 dirty 标记与 `AuditStore.blocked` 仍 fail-closed 记录。
3. **平台刷新行为保持**：仍每 5 分钟 `bootstrap()` + `/client/llm`，`platform_llm_config_loaded` 日志仍记录；只在 key/owner 未变时跳过 `onSecret` 与 DPAPI 重写。`emit()` / `syncPiModelConfig()`（写 `models.json`）保留，但 `writePiModelsConfig` 也可做内容比较跳过无变化写入（可选，降低磁盘写；不改变语义）。
4. **审计快速路径**（`packages/approval/src/audit.ts`）：
   - `redactTexts` 入口计算 variants → 与已加载 registry/DB 模式集合比较；
   - `patternsAdded.length === 0 && !physicalNewlineChanged` → 仅更新新 characters（如有；不触发扫描）并 return 0；
   - VACUUM 仅在 `changed > 0` 或显式 `compactMaintenance()` 调用（`compact` 默认参数 `{vacuum?: boolean}` 内部；旧行为测试可按需断言）。
   - 新增/保留 `registerOnly` 与 `backfill` 两阶段，便于调用方决定同步/分片。

#### 语义不回归证明
- **同 Key 重复刷新**：最终 `this.key/owner/config` 状态与旧实现一致；`models.json` 最终内容一致；平台 Key 明文不落日志/磁盘（keyring DPAPI 不变）；`platform_llm_config_loaded` 仍每次记录（可观察）。
- **换 Key/换账号/登出/失效**：`this.key !== key` 或 `this.owner !== owner` 时仍完整 `registerSecret + DPAPI set`；`clearForLogout`/`deleteStoredKey` 清 key/owner（现有逻辑）；不会跨账号复用旧 Key/token（key 代际绑定不变）。若旧 key 被新 key 替换，旧 key 的模式仍在 registry 中并继续被脱敏（现有 register 只增不减语义不变）。
- **隐私 fail-closed**：首次登记 secret 时必做（Logger 写前 dirty + rewrite；Audit/Error/Chat 登记与回填）；若历史回填异步，所有读/导出仍实时用当前 snapshot 脱敏（`AuditStore.mapRow`、`Logger.export`、`ChatSessionStore.safeRecord`），且未完成时保留 dirty/blocked 状态；重复调用跳过仅在不引入新模式的前提下。
- **审计/错误存储格式**：不改表结构、不改变 `changed` 字段含义/审计动作；不改变错误指纹/聚合字段（`error-store.ts:397-401` 注释保持）。

#### 否定式断言
1. 模拟同一 `platform_llm_config_loaded` 连续 3 次（同 key/owner）：
   - `sparkii.log.jsonl` mtime/hash 不变；`audit.db` mtime/hash/SQL SELECT 计数为 0（或审计表行不变）；DPAPI `secrets.set` 调用次数仅首次 1 次；
   - 删掉 `storeKey` 幂等或脱敏判重，任一断言失败。
2. 换 owner/key 的刷新：`registerSecret` + `secrets.set` 必须调用；日志/审计/错误/会话的新模式全部生效；跨账号测试证明旧账号 Key 不跨用（既有 `platform-llm.test.ts`/`platform-session.test.ts` 不回归）。
3. 登记文件损坏时：`AuditStore` 仍 `blocked` 拒写/抛错、`Logger` 仍校验输出失败关闭；不能因快速路径绕过。
4. 20 分钟运行脚本模拟 4 次刷新：`platform_request bootstrap` 与 `platform_llm_config_loaded` 间隔 <500 ms（原 33.9–65 s），无 300 s aligned 长任务；删掉幂等会回到长阻塞。

#### 测试计划与目标
- 单测：`platform-llm.test.ts`、`platform-llm-runtime.test.ts`、`logger.test.ts`、`privacy-redactions.test.ts`、`packages/approval/test/audit.test.ts`、`memory-r8-regression.test.ts`；新增 `on-secret-idempotency.test.ts`（harness 用真实 Logger/Audit temp 副本断言无写/无扫描）。
- 基准：真实 743 KB 日志 + 29,738 行 audit 副本模拟同 key refresh 10 次 → 首次（若需回填）受控，之后每次 **< 50 ms**，无文件 mtime 变化；真实 15 分钟运行（或加速 scheduler 注入）日志空窗 <500 ms。
- 真机 E2E：登录平台账号启动隔离实例，观察 15 分钟日志；`event-loop lag` 采样无 300 s 峰值；平台聊天/流式回复正常；退出/换账号测试。
- 回滚/风险：中高风险（涉及平台认证/Key 持久化）；缓解：保留 `secrets.set` 失败告警、测试覆盖 owner/key 变更矩阵；回滚会恢复每 5 分钟长阻塞但不影响登录功能。

---

## 4. P0-B 详细设计（P0-3、P0-4、P0-6）

> 依赖：P0-A 的建议前置（非硬阻塞：P0-B 单独合入不会破坏功能，但启动验收数字需先有 P0-A 的日志修复；建议 A→B 顺序）。内部顺序：P0-3 → P0-4 → P0-6。

### P0-3 首次启动 runtime provisioning 后台化 + 首屏启动页 + 文档解析懒加载

#### 根因复述
- `index.ts:268 await ensureRuntime` 在 `BrowserWindow` 创建（`index.ts:324`）与 `show()`（`437`）前，同步等待：
  - `runtime-provision.ts:49-56` Portable Git SFX 解压（实测 83,930 ms）；
  - `runtime-provision.ts:59` → `document-parse-layout.ts:108-123` SHA-256（2,311 ms）+ document-parse SFX 解压（15,451 ms）；
  - 之后 `index.ts:276 await verifyRuntime` 再 spawn 4 个进程（~2 s）。
- 首次启动 95,042 ms 内无窗口、无反馈；且 document-parse 在 `document-read.ts:342-353,417-420` 本来已有按需 `ensureDocumentParse()` 调用，启动期提前解压并非必需。
- `assemble` 内 Windows `hostShell.probe()`（`security/host-shell.ts:258-268`）只检查 helper/bash 是否存在并固定 `hostShellReport.status` 给 `platformReadyFor`（`runtime.ts:708-725`）；可动态更新就绪态。

#### 具体改动点（before → after）
1. **启动页（splash）**：
   - 新增静态页 `apps/desktop/public/boot.html`（构建后进入 `dist/boot.html`；纯 HTML/CSS，带应用名/“正在准备运行环境…”/错误重试提示；不依赖 preload API、不执行 node）。
   - `app.whenReady()` 顺序改为：
     1. 创建 `dataDir`、`Logger`、`loadSettings`（快速）；
     2. 创建 `BrowserWindow`（保留原配置 `show:false`/`sandbox:true`/`preload` 仅需在加载真实 app 时重用）→ `win.loadFile(join(__dirname,'../../dist/boot.html'))` → `win.show()`；目标 **≤ 3 s 可见**（实测基线 6.27 s 中 ~3.5 s 是 assemble；splash 应在 <1 s 完成首次显示）。
     3. 立即并行启动 `assemble`（无需等 runtime 解压）与后台 runtime provisioning 任务。
     4. `assemble` 完成后 `registerIpc(rt, ...)`、挂导航守卫、`win.loadFile(dist/index.html)`、`applyWindowBackground`；之后窗口就是正常 App（不再显示 splash）。
   - 如果 `assemble` 失败：splash 上显示可读错误（通过 `webContents.executeJavaScript` 或加载错误片段），并保留错误日志；不白屏。
   - 注意 `attachRecovery`、`installDocumentParseQuitHook`、`before-quit` hooks 与 `setupUpdateService` 顺序继续保持现有语义；`setupUpdateService` 异步化见 P0-4。
2. **拆 runtime provision**：
   - `runtime-provision.ts:49-63` 改为：
     - 导出 `ensurePortableGitAndTools(env, opts)`（只解压 Portable Git + copySearchTools，单一 in-flight Promise 防重入）；
     - 导出 `ensureDocumentParse` 仍由 `document-parse-layout.ts` 提供，但 `ensureRuntime` 不再 eager 调它（或 `ensureRuntime` 加 `{includeDocumentParse?: boolean}` 默认 false）；`document-read.ts` 按需调用已存在，需在 `document-parse-layout.ts` 内为 `ensureDocumentParse` 加模块级单飞（keyed by dest/archive）避免并发 OCR/预览同时解压两次。
   - `verifyRuntime` 从 `index.ts:276` await 链移出：后台 provisioning 完成后执行并写 `runtime verify` 日志；失败写 `runtime ensure failed` 日志（与既有日志 msg 兼容）。
   - `ensureSearchTools`/copy 仍同步小文件（8 MB）但在后台任务中执行；不阻塞窗口。
3. **动态 hostShell 就绪态**：
   - `runtime.ts` Windows 段：`hostShellReport` 改为从可更新 `runtimeProvisionState`（或 `hostShell.probe()` 轻量同步 existsSync 每次调用）计算；`platformReadyFor(action)` 对 `process.exec` 使用 `hostShell.canRun()`/`hostShell.probeSync()` 判断（`createHostShellAdapter.run` 每次也检查 `helperMissing()`），保证 runtime 解压完成前 `process.exec` 被拒绝，完成后**无需重启/无需重建 runtime** 即可用。
   - `runtime` 新增可选 `runtimeReady?: Promise<void>`/`runtimeStatus`? 供设置诊断显示；不改变现有 IPC 错误码：未就绪时 process.exec 仍走现有 `HOST_SHELL_UNAVAILABLE` 路径（不新增错误码）。
   - `assemble` 可在 Portable Git 未解压时运行：`hostShell` adapter 构造只保存路径；`platformReadyFor` 动态检查 `existsSync(bashPath && helperPath)`（与现有 probe 一致）。`verifyRuntime` 不再阻塞 assemble。
4. **启动期后台任务观测**：日志记录 `runtime provision start/complete` 与耗时、文档解析首次按需解压日志；设置 → 文档解析页现有状态由 `getDocumentParse` 读取 supervisor，不变；可补充 `document parse not ready` 提示文案复用现有 `DOCUMENT_PARSE_NOT_READY`。
5. **启动首屏目标**：`win.show()` 在 `boot.html` 加载完成时（或 `ready-to-show`）调用；`assemble` 不再包含 `ensureRuntime` 的 95 s 等待，baseline assemble 实测 ~3.5 s（P0-A 后无日志重写），加上窗口创建/启动页应 < 3 s；若实际机器启动慢，启动页至少用户可见且可显示进度，不产生“点击无反应”。

#### 语义不回归证明
- **功能可用性**：App 在 assemble 后加载；`process.exec` 在 runtime 未就绪时保持不可用（fail-closed）并在解压完成后自动可用；`document.read`/OCR/预览首次调用仍会 `ensureDocumentParse()`（`document-read.ts:342-353,417-420`），磁盘空间/错误码 `DOCUMENT_PARSE_NOT_READY`/`DOCUMENT_PARSE_DISK_FULL` 不变；单飞不改变错误语义（并发调用都收到同一结果/错误）。
- **窗口/导航/主题**：启动页加载后替换为应用页，`will-navigate`/windowOpenHandler 在应用页加载前安装（在 loadFile 前设置），外部链接仍交给系统浏览器；主题底色在显示前/加载后 `applyWindowBackground` 保持（splash 用中性底色避免闪白可接受）。
- **单实例锁**：`requestSingleInstanceLock` 仍在 `whenReady` 前不变。
- **进程退出**：`before-quit` 钩子、document-parse quit hook、update quit guard 顺序保留；splash 阶段退出不受阻。
- **不改变数据**：runtime 路径/布局/checksum/解压命令参数不变；只是调度时机改变；失败仍写日志。

#### 否定式断言
1. 隔离清空 `SPARKII_RUNTIME_ROOT` 启动安装版：进程启动→窗口可见（MainWindowTitle 或 splash 窗口）**≤ 3 s**；95 s 解压发生在窗口后台进行（日志有 provision start/complete，不阻塞窗口）；删掉 splash/后台化会失败。
2. 在 runtime 未解压时调用 `process.exec` 工具：返回现有 `HOST_SHELL_UNAVAILABLE`（不越权执行）；解压完成后同进程再次调用成功（无需重启）；删掉动态就绪检查会导致错误放行或永久不可用。
3. 并发两次 `ensureDocumentParse()`：只产生一次 SHA-256/解压（spy 计数=1），两者拿到相同结果；删掉单飞会失败。
4. 干净数据无 runtime 启动后，`radar_attachment_cleanup`/设置/平台登录等日志在窗口后继续出现；document-parse 设置页显示未就绪/按需准备，不报白屏。

#### 测试计划与目标
- 单测：`runtime-provision.test.ts`、`runtime-checksums.test.ts`、`runtime-layout.test.ts`、`runtime-assemble.test.ts`、`document-read`/OCR 相关测试、新增 `document-parse-ensure-singleflight.test.ts`、`index-boot-splash`（可用 Playwright/electron 集成或构建后烟测）。
- 真机隔离：①全新临时 runtime：启动→窗口 ≤3 s，后台解压完成后 `bash/git/fd/rg` 可用且日志记录耗时；②已有 runtime：启动→窗口 ≤3 s（空数据）；③带真实日志副本：P0-A 后热启动 ≤ 8.5 s；④runtime 解压中断后重启可重试（无残缺 READY 误判）。
- 回滚/风险：中（启动顺序重构、IPC 注册时机、导航安全）；缓解：splash 不暴露 API、导航守卫在加载应用前安装、逐项注入测试；回滚恢复阻塞式启动（首启重新变长，但不会数据损坏）。

---

### P0-4 更新 `startupScan` 不阻塞首屏 + 校验结果 memo（安全边界不变）

#### 根因复述
- `index.ts:396 await setupUpdateService(...)` 在 `win.loadFile` 前；其中 `index.ts:245 await updateService.startupScan()`。
- `startupScan` → `scanPending`（`update/local-artifacts.ts:137-181`）→ `verifyCompanion` 对每个 pending 版本调用 `verifyArtifactBytes`（`update/local-artifacts.ts:126`；`update/downloader.ts:68-88`）全量读 345 MB 计算 SHA-512（实测 3,816 ms），且 `data/updates/pending/0.2.4` 因保留当前版本包策略（`update/installer.ts:1363-1371`）长期存在。
- `startupScan` 还做 `verifyAuditChain`（`update/service.ts:1244`）与 `verifyStartupWith`（`1293`，读哨兵/安装结果，通常快）。

#### 具体改动点（before → after）
1. **启动顺序**：
   - `index.ts`：`setupUpdateService` 不再 `await startupScan` 后才继续；改为：
     - `initUpdateService(deps)` + `prepare` 同步/快速初始化（读 keyring HMAC、构建 deps）；
     - 保存 `const updateReady = updateService.startupScan()` 的 Promise（内部不抛穿启动；错误写日志）；
     - 在应用页 `loadFile`/splash 显示**之后**再触发/等待 `updateReady`；`startUpdateScheduling` 在 `updateReady` settle 后启动（启动延迟 90s 仍受闸门控制）；`before-quit` shutdown 可取消/忽略未完成扫描（其内部异步 I/O 不持有锁，进程退出即可）。
   - `UpdateService` 增加 `whenReady(): Promise<void>`（或 `startupScanPromise`）：`checkForUpdate/downloadUpdate/installUpdate/deferUpdate/skipUpdate/clearDownloaded` 等所有 IPC 入口在动作前等待 `whenReady()`（异步 handler 等待不阻塞主线程）；对外错误码/返回结构不变（ready 期间用户点击会稍等最多数秒，不产生新错误码）。
   - `startupScan` 不依赖调度器；未完成前不调度自动检查（`startUpdateScheduling` 延后启动）。
2. **安全校验 memo（sidecar，独立 MAC，不动 `update-state.json`）**：
   - 新模块 `apps/desktop/electron/main/update/verified-artifacts.ts`：
     - 文件 `updates/verified-artifacts.json`，格式 `{v:1,payload:{entries:[{version,artifactName,bytes,mtimeNs,sha512,releaseSigHash,verifiedAt}]},mac}`；`releaseSigHash = sha256(release.json bytes + release.json.sig bytes + channel.json bytes)`，`mac = HMAC-SHA256(key, canonicalPayload)`，key = `HMAC-SHA256(updateHmacKey, 'sparkii:verified-artifacts:v1')`（域分离；从 `deps.keyringSecret()` 获取，不可用则禁用 memo、每次重算，不阻塞、不报 STATE_TAMPERED）。
     - 仅当 sidecar 存在、MAC 正确、字段合法、条目匹配 `pending/<v>/` 的安全路径、artifact `version/name/bytes/sha512/releaseSigHash/mtimeNs` 与当前 `lstat`（file、size、mtimeNs）完全一致时才跳过 `verifyArtifactBytes`（即跳过 SHA-512）；任何不匹配/损坏 → 忽略缓存并完整重算。
     - 条目上限（如 8 条）、路径必须是安全单段、禁止 `..`/ADS；写入用 tmp+rename atomic。
   - **安全边界（必须遵守）**：缓存只影响启动扫描/“可安装”显示；`runInstallTransaction`（`update/installer.ts` 顶部步骤 2）在真正安装前仍**无条件** `verifyArtifactBytes`（保持原有安全步骤，不可用 memo 跳过）；下载完成写盘后也保持现有校验；STATE_TAMPERED/签名/序列号/nonce 校验完全不走 memo。
   - 写 memo 时机：`verifyCompanion` 完整校验成功后，若 HMAC 可用则记录；写入失败仅日志（不改变更新结论）。
3. **保留策略不变**：**不得删除 `pending/<当前版本>`**（这是 `installer.ts:1363-1371` 的恢复/人工重装介质，属于 §7.9 不变量）；P0-4 的目标是“不再阻塞启动”，不是靠删包凑数字。若 owner 后续要改保留策略，另立需求与契约评审。
4. **观测**：`update-verified` 命中时日志记录 `verified memo hit`（只 log version/bytes，无敏感路径）；扫描耗时写 debug/info 日志；测试可注入 clock/fs。

#### 语义不回归证明
- **更新验签/防降级**：`verifyCompanion` 的指针形态、指针签名、manifestSha256、签名、sequence/publishedAt/expiresAt、version<currentVersion、artifact 名称、bytes/sha512 校验顺序与错误 reason 全部保留；memo 只在成功校验后写、仅跳过相同文件同一 `releaseSigHash` 的重复字节哈希；memo 无/坏/键不可用 → 完整校验。
- **STATE_TAMPERED/`update-state.json`**：完全不动 `state-store.ts` 格式/MAC/normalize/canonical；旧状态文件无需迁移，不会产生新 `STATE_TAMPERED`；memo sidecar 损坏不触发 tamper latch，只忽略缓存并重算。
- **安装事务**：`runInstallTransaction` 步骤 2 仍无条件 `verifyArtifactBytes`；哨兵/快照/审计链/保留策略/清理逻辑不变；当前版本 pending 包保留策略不变。
- **外部契约**：IPC channel/返回字段/错误码（`STATE_TAMPERED`、`STATE_WRITE_FAILED`、`INSTALL_BLOCKED` 等）不变；`getUpdateState` 初始阶段在 scan 未完成时 await ready 后返回，与原先 scan 已完成的结果一致；`phase` 枚举不新增。
- **失败可见**：`startupScan` 异常仍写 warn 日志（index catch 语义保留）；安装结果/审计链断链事件仍写审计；扫描后 `setPhase` 状态一致。

#### 否定式断言
1. 两次进程启动（相同 pending 文件未改动，HMAC 可用）：第一次 `verifyArtifactBytes` 调用（完整哈希）1 次；第二次 0 次（memo 命中）；修改 artifact 任一字节或 mtime 后必须重新哈希并校验失败（不能误信 memo）；删掉 memo 匹配条件会失败。
2. HMAC key 不可用 / memo 文件损坏 / MAC 错：必须回退完整校验，且 **不** 产生 `STATE_TAMPERED`；删掉回退会失败。
3. 安装事务中对已 memo 命中的包篡改字节：`runInstallTransaction` 仍拒绝 `ARTIFACT_INVALID`（无条件重验）；删掉安装前重验会失败。
4. 窗口显示后 scan 才运行：`startupScan` 不再出现在 `win.loadFile` 之前的 await 链（可用启动日志时间线/依赖注入测试断言）；第二启动窗口时间不受 345 MB 哈希阻塞（主线程 lag 无 3.8 s 尖峰）。
5. 当前版本 pending 包在安装/清理后仍存在（保留策略断言不回归）。

#### 测试计划与目标
- 单测：`apps/desktop/test/update/local-artifacts.test.ts`、`apps/desktop/test/update/service.test.ts`、`startup-verify`/`install-startup-verify.test.ts`、`update-state-mirror.test.ts`、新增 `verified-artifacts.test.ts`（MAC 失败、mtime/大小/哈希变化、越界路径、条数上限、并发写）、`update-service-ready.test.ts`（扫描未完成时 IPC await、启动不阻塞）。
- 真机/打包：隔离数据目录放 330 MB 真实 pending 包，启动→窗口不受 3.8 s 阻塞；连续两次启动第二次无完整 SHA-512（可用日志/计时或测试注入 spy 证明）；篡改包字节后启动能检出并删除（沿用原 scanPending 行为）；安装前强制重验失败返回 `ARTIFACT_INVALID`。
- 目标数字：启动首屏不被 `setupUpdateService/startupScan` 阻塞（`win.loadFile` 前后无 3.8 s await）；后台扫描总耗时 ≤ 4 s（本机基线 3.8 s）或 memo 命中 <100 ms；主线程 event-loop lag 单次 <100 ms（哈希流式读盘不阻塞，主要只有 SQLite/审计小操作）。
- 回滚/风险：中（更新安全敏感）；缓解：memo 仅影响启动显示，安装前 unconditional rehash；不碰 state-store/签名/保留策略；回滚删除 sidecar 与 ready 门控恢复原阻塞扫描，不影响更新正确性。

---

### P0-6 雷达 5 分钟同步错相位与主线程事务减负

#### 根因复述
- `RadarSyncCoordinator` 默认周期 `RADAR_SYNC_INTERVAL_MS = 300_000`（`radar-sync-coordinator.ts:96,331-345`），与平台 LLM 5 分钟刷新同拍（真实日志 bootstrap 与 delta 常同秒）；`applyDeltaPageForCoordinator`（`radar-lifecycle-service.ts:1481-1664`）在单个 better-sqlite3 同步事务中逐条解析 `tenderColumns`/upsert/`syncAttachmentFlags`，事务内还处理 removed/cleanup；最多 100 条/页（`RADAR_SYNC_LIMIT=100`），最多 1000 页（`MAX_PAGES=1000`）；页面间是 `await request()` 可让出，但每页事务 + 事件发射（`for (const event of events) emitCacheChanged(event)`）可能造成主线程突起；同时 `radar_network_recovery` 30s 轮询、平台探活 30s 若叠加也会放大。
- 目前没有同步耗时日志，难以证明真实 delta 大小与阻塞（H/待验证）。

#### 具体改动点（before → after）
1. **初始相位错开**：
   - `startPeriodicTimer(intervalMs = RADAR_SYNC_INTERVAL_MS, opts?: { initialDelayMs?: number })`：默认不传 `initialDelayMs` 时行为/首个 timeout=intervalMs 不变（保护现有单测）；`runtime.ts` 装配处传入确定性初始偏移（例如 `deriveJitterMs(dataDir|version)` ∈ [60s,180s]，不联网、可测试注入 clock），避免与平台 5 分钟刷新同拍。之后每 tick 重排 `intervalMs` 保持不变（或加 ±10% 抖动，需确保不破坏设计 § 定时语义；先只做首拍偏移）。
2. **`applyDeltaPageForCoordinator` 减负**：
   - 纯计算移出事务：先做 items 的 `object` 校验、`tenderColumns(tender)`（JSON 解析/字段规范化）、id 长度/revision 校验、removed 归类预处理到内存数组；事务内只做 prepared statements 与决策写入，尽量缩短持锁/同步时间。
   - 事件批量发射：把一页的多条 `emitCacheChanged` 事件改为**一次** `emitCacheChanged({reason:'sync-batch', events})`？这会改变 renderer 对事件结构契约（`radar-cache-changed` listener 期望单事件 reason/tenderId），不能改契约！因此设计为：保持逐条事件字段不变，但仅在主线程微任务/下一轮次（`setImmediate`）分批派发（每批 ≤20 条）以避免一次 tick 内 IPC 风暴；或者保留逐条但减少生成（只在真正 UI 关心字段变化时发？现有语义可能有测试断言事件数量）。**最小安全修法**：不合并/不改事件结构；在 `runSync` 每页 `await` 后显式 `await yieldToEventLoop()`（`setImmediate`），让 IPC/输入在页之间处理；单页内 items 数量服务端 limit=100，先做纯计算外提；若 synthetic 基准显示单页仍 >50ms，再拆事务：用 generation + staging 表/批量事务保持原子语义（设计预留，不在首版冒险）。
   - 对 `whenAttachmentCleanupsSettled`/cleanup 不在事务内等待（当前 `scheduleAttachmentCleanup` fire-and-forget，事务内仅收集；保持）。
   - 加同步耗时诊断日志（`radar_sync_page` 记录 pages/items/removed/applyMs，不带敏感 payload），用于真机验证并作为验收数据。
3. **测试/调度可观测**：给 `RadarSyncCoordinator` 注入 `scheduler` 已有；新增测试断言初始偏移只影响首次 timeout，后续仍 interval；不改变 `sync('startup'/'foreground'/'timer'/'retry')` 语义、precheck/backoff/cooldown/401/403/generation/syncToken 规则。

#### 语义不回归证明
- **同步协议/状态机**：`hasMore`/`nextCursor`/syncToken 仅在 `!hasMore` 同事务提交、`generation` 校验、`token_invalid` 清缓存重建、403/401/backoff/retry、`whenAttachmentCleanupsSettled` 顺序全部保持；纯计算外提不改变结果；事件 schema/顺序保持（逐条、同字段）。
- **数据一致性**：每页仍单事务原子提交（包括 token 提交与 items/removed）；若后续拆事务必须用 staging/generation 保证外部不可见中间态；首版不拆。
- **定时语义**：默认 `startPeriodicTimer()` 单测仍首个 timeout 300_000；仅生产装配传 initial delay；`dispose/abortAll` 清理 timer/retry 不变。
- **UI 契约**：`radar-cache-changed` 事件逐条同字段，renderer 现有 listener 不需改；`sync-status`/epoch 不变。

#### 否定式断言
1. 合成 100 条 delta（含 attachments/archived/removed）基准：apply 主线程连续阻塞 <50 ms（或记录目标 ≤50 ms）；旧实现/回归基准超阈值则失败；页间 `setImmediate` 让出可在测试中观测事件循环 tick。
2. 生产装配首拍不与平台刷新同秒（注入 fake scheduler 断言 initial delay 范围及后续间隔 300_000）；删掉相位偏移会恢复同拍叠加。
3. 409/428/403/401/backoff/token invalid/retry/分页测试全部保持（`radar-p1-1b-sync-coordinator.test.ts`、`radar-p1-1b-p1-3-sync-write.test.ts` 等）；syncToken/generation/removed/tombstone 行为不变；事件字段/顺序契约测试不改通过。
4. 无额外事件/无丢失清理：attachments cleanup 调度次数/台账 `whenAttachmentCleanupsSettled` 断言不变。

#### 测试计划与目标
- 单测：`radar-p1-1b-sync-coordinator.test.ts`、`radar-p1-1b-p1-3-sync-write.test.ts`、`radar-p1-2-read-path-archive.test.ts`、`radar-p1-1b-read-forbidden-etag-retry.test.ts`、`radar-p1-5-attachment-cache.test.ts`、新增 `radar-sync-apply-perf.test.ts`（100/1000 条合成 delta，计时+事件/token 断言）；`startPeriodicTimer` fake scheduler 测试。
- 真实/加速验证：隔离账号运行 15 分钟（或注入短 interval + fake server 基准）观察 `applyMs` P95 <50 ms、无与 300 s 对齐的 event-loop lag；同步/重试/断网恢复仍正常。
- 回滚/风险：低-中；纯计算外提/事件分批失败风险在于顺序/异常处理：保持单事务先不做大改；若基准不达标再进入 staging 设计（单独评审）。回滚仅移除偏移/日志/外提，不改变数据库。

---

## 5. P1 批次详细设计（P1-1..P1-5）

> P1 不改变功能契约；以“可观测的包体/事件循环/维护成本”为目标，按内部顺序提交。

### P1-1 主进程启动包与安装体积瘦身

#### 根因复述
- `electron-builder.config.mjs` 打包 `app.asar` **226 MB**（解包 288.5 MB / 15,730 文件）、`app.asar.unpacked` 68 MB；主进程 bundle `dist-electron/main/index.js` 17.00 MB；`pi-runtime/utility-entry.js` 与 `fork-entry.js` 各 15.56 MB、几乎重复（差 transport：`utility-entry.ts:10` `process.parentPort` vs `fork-entry.ts:10` `process.send`）。
- asar 内含无关/可裁内容：`better-sqlite3/prebuilds` 16.11 MB（多平台）、`better-sqlite3/deps/sqlite3/sqlite3.c` 9.78 MB、`pdfjs-dist` 约 15 MB source maps、`@napi-rs/canvas` 36.63 MB（需保留评估）等（见摸底报告 §3.3）。
- `build-main.mjs` 静态把整个 `electron/main/index.ts` 图谱打成一个 bundle；无 metafile 增量分析。

#### 具体改动点（before → after）
1. **打包裁剪脚本**：新增 `apps/desktop/scripts/prune-packaged-artifacts.mjs`，在 `electron-builder.config.mjs` 的 `afterPack` hook（或 `files` 负模式 + `afterPack` 双保险）对 `resources/app.asar`/`app.asar.unpacked` 之外包装目录执行（不破坏源 node_modules）：
   - 删除/过滤 asar 内 `**/*.map`（保留 licenses/README/必需元数据）、`node_modules/better-sqlite3/deps/**`、非当前目标平台的 `prebuilds/*`（仅保留 `win32-x64.node`；Linux CI 若需测试可保留对应平台；以 `process.platform/arch` 决定）；
   - 检查 `app.asar.unpacked` 中多平台 native 副本是否与 asar 内重复（先打包清单测量）；
   - 保留所有 `LICENSE*`/`NOTICE*`/第三方许可文件（`extractLicenses` 或原文件），不删除运行时需要的 `.node`/`.wasm`/字体/`icudtl.dat`。
   - 注意 Electron asar 修改需用 `@electron/asar` 重打包或 `afterPack` 直接裁剪 `resources/app.asar`；最稳妥方式是在 electron-builder `files` 排除不可用 patterns 无法按平台条件选 prebuild，可在 `beforePack` 临时移动/复制依赖到打包 staging；设计指定：优先 `files` 排除通用大文件（maps/deps/源文件）+ `afterPack` 按平台删除未使用 prebuild，若修改 asar 用 `@electron/asar`（仓库 dev 依赖已含 `@electron/asar@3.4.1`）列出并重打包/或 `asarUnpack` 控制。
2. **pi-runtime 单入口去重**：新增/合并 `apps/desktop/electron/pi-runtime/entry.ts`：
   ```ts
   const childPort = (process as { parentPort?: Electron.ParentPort }).parentPort;
   const transport = childPort
     ? { postMessage: (env) => childPort.postMessage(env), onMessage: ... parentPort.on }
     : { postMessage: (env) => process.send?.(env), onMessage: ... process.on('message') };
   ```
   `build-main.mjs` 只打一份 `dist-electron/pi-runtime/entry.js`（同时保留/更新 `utility-entry`/`fork-entry` 导出? 更新 `resolvePiRuntimeEntry`/`fork`/`makeSupervisor` 指向同一入口，或保留两薄入口各自 `import './entry.js'` 让 esbuild splitting 共享 chunk）。目标：pi-runtime 从 31.1 MB 降至 ~15.6 MB；`smoke:pi-runtime-bundle.mjs` 与 `pi-runtime` 测试跑通。
3. **主进程 bundle 分析/按需加载**：
   - `build-main.mjs` 增加 `metafile: true` 输出到 `dist-electron/meta.json`（或 `scripts/report-main-bundle.mjs` 输出 Top 模块/大小，测试基线）。
   - 仅对**确认非启动必需**的重模块改 `await import()`（例如导出/合同 DOCX 编译、document-parse 相关重逻辑、雷达本地动作等，按 metafile 实测选择，不盲目拆）；保留 `external: ['electron','better-sqlite3','pdfjs-dist']` 语义；确保所有 handler 仍 async 且错误行为不变。
   - 保留 `check-renderer-bundle.mjs`（renderer 白屏闸门）并扩展对 `dist-electron/main` 的 Node-only 检查? 现有脚本只 renderer；新增打包测试断言 renderer 无 node builtins（既有）与 main 中 `pdfjs-dist` 仍 external、动态 import 路径可解析。
4. **构建/安装验证**：`pnpm dist` 产出后脚本检查 asar 内容清单/大小/必需文件；不在本设计删除任何功能依赖；`canvas`/`pdfjs`/`docx`/`xlsx` 若确认无使用再按 P1-5 流程另行处理。

#### 语义不回归证明
- 运行时打包后必须包含 Windows x64 `better_sqlite3.node`（`install-native-deps.mjs` 已按平台选 prebuild；打包后断言文件存在且 `require('better-sqlite3')` 在 Electron 中可用）；保留全部第三方 LICENSE。
- pi-runtime 两种启动方式（`utilityProcess` 的 `process.parentPort` 与 `child_process.fork` 的 `process.send`）均运行同一会话流程；`pi-runtime-bundle` smoke 与 agent-host 全测试通过；不改变协议 envelope/transport 语义。
- 动态 import 后 IPC handler 返回类型/错误码/时序（延迟只发生在首次加载，不改变结果）；renderer 契约不变；`smoke:pi-runtime-bundle`、`pnpm build:renderer && check-renderer-bundle` 通过。

#### 否定式断言
1. 打包产物测试：asar 内无 `*.map`、无 linux/darwin prebuild、无 `better-sqlite3/deps`；存在 `win32-x64` prebuild 与 licenses；`app.asar` 体积相对基线减少 ≥40 MB（目标 ≤190 MB）、文件数明显减少；删掉裁剪会失败。
2. 打包后的应用 `require('better-sqlite3')` 成功、跑一次真实 DB 读写 smoke；缺失 win prebuild 则测试失败。
3. pi-runtime 只打一个 bundle/共享 chunk（统计 `dist-electron/pi-runtime/*.js` 总大小 ≤ ~18 MB 目标，原 31.1 MB）；两种 transport smoke 均通过；删掉去重会失败。
4. Renderer 白屏闸门 `check-renderer-bundle.mjs` 仍通过；主进程动态 import 后所有被拆模块对应 IPC 测试通过。

#### 测试计划与目标
- 构建：`pnpm --filter @sparkii/desktop build:renderer`, `build:main`, `smoke:pi-runtime`, `node scripts/check-renderer-bundle.mjs`；完整 `pnpm build` / `pnpm dist`（CI/本地 Windows 打包验证）；`pnpm test` 全量。
- 目标数字：`app.asar` ≤190 MB（基线 226 MB）；`app.asar + unpacked` 总体积下降（记录基线/后值）；pi-runtime 产物总大小 ≤18 MB；主进程 bundle 不增大（若动态拆出则首屏加载模块数减少，冷启动实测不劣化）。
- 回滚/风险：中；打包脚本若误删许可证/native/字体将导致运行失败；所有裁剪通过“保留清单 + 打包后断言 + packaged smoke”防护；可回退 config/build 脚本恢复原产物。

### P1-2 拆分 `ipc.ts` 巨型入口并收敛 IPC 表面

#### 根因复述
- `apps/desktop/electron/main/ipc.ts` 单文件 7,237 行、169 个 `ipcMain.handle`，承载 agentData/connector/workspace/artifacts/chat/session/document/radar/contract/platform/update/settings/audit/approval/memory 等全部通道；难以按需加载、审查权限与单测隔离。`preload/api.ts` 228 行 + `api-types.ts` 1,160 行形成 169 通道契约。

#### 具体改动点（before → after）
- 目录拆分：
  ```
  apps/desktop/electron/main/ipc/
    index.ts            // 唯一导出 registerIpc(rt, getWin, logger)，保持调用签名/顺序
    context.ts          // 共享依赖上下文/辅助函数（session slot、prompt lane 等按域拆共享）
    app.ts              // settings/version/diagnostics/theme? 审计/错误/更新
    chat.ts             // chatSession/prompt/queue/abort/follow-up
    workspace.ts        // workspaceRead/Write/List/Delete/Rename/Move、artifacts、bidImport
    radar.ts            // radar.local/capabilities/lifecycle/annotations/attachments/search
    contract.ts         // contract config/review/export/ipc
    platform.ts         // platform status/login/logout/llm/connectors/knowledge/memory
    document.ts         // document parse/render/open attachment/preview
  ```
  具体分组以 `rg "ipcMain.handle\\('sparkii:"` 提取的通道清单为准，模块数量≤8，每个模块导出 `registerXxxIpc(ctx)`；`ipc/index.ts` 负责创建一次共享 context 并按原顺序/同等副作用注册；**不改变 `registerIpc(rt, getWin, logger)` 签名**。
- 大模块 handler 内按需 `await import('./security/docx-compile-service.js')` 等（与 P1-1 配合）；跨域共享状态（如 `sessionSlots`/`promptTurn`）保留在 context/独立模块，避免循环依赖。
- 新增契约测试：从当前 0.2.4 基线生成 `apps/desktop/test/fixtures/ipc-channel-snapshot.json`（channel 名 + 按 `preload/api.ts`/测试可断言的入参 arity/关键错误码快照），拆分后必须全等；同时保留 `preload/api.ts` channel 映射不变。
- 清理过程中如发现重复 handler（同名重复注册会在 Electron 抛错/覆盖），记录在清理清单，不在本项顺手改行为（除确认 bug 另行评审）。

#### 语义不回归证明
- 所有 169 个 channel 名、handler 返回/错误码结构、事件发送 channel (`win.webContents.send`) 不变；注册顺序/单例副作用保持（`registerIpc` 内每个 handler 只注册一次，避免重复 `ipcMain.handle` 异常）。
- 状态闭包（session slot、idle timers、prompt lane、approval map、document parse supervisor 等）在拆分后仍单例共享；不能因为模块拆分被实例化多份。
- preload API 类型与 runtime 调用方式不变；`test/ipc.test.ts`（12,971 行）与 contract-eval 全绿。

#### 否定式断言
1. channel 快照测试：集合与基线完全相等（169 个，无新增/缺失/改名）；重复注册检测（注册两次抛错）；删掉任何 handler 或在拆分中漏注册会失败。
2. 关键 IPC 行为/错误码测试（权限拒绝、未授权、参数校验、队列、审批、更新 guard）全绿；preload 类型 `typecheck` 通过。
3. 大模块动态加载后按需触发（未打开合同/导出时不加载对应 chunk，可由 metafile/动态 spy 断言）；加载失败仍返回原有错误路径而非静默。

#### 测试计划与目标
- 单测/契约：`pnpm test`、`pnpm --filter @sparkii/desktop eval:contract`、`test/ipc.test.ts`、`test/contract-*`、`radar-*`、`platform-*`；`pnpm typecheck`、`pnpm lint`（若仓库脚本可跑）；构建 metafile 检查。
- 目标：`ipc.ts` 移除后单文件 ≤1,500 行/模块（总数不增，helper 净增 ≤15% 可接受）；169 channel 快照不变；主进程 bundle 支持按需 chunk（记录加载模块）。
- 回滚/风险：中（重构面积大）；采用“逐域迁移 + 每步跑测试”顺序，迁移一个域保留原代码未删直到最终删除；任何回归可单独回退域模块；禁止顺手改业务逻辑/错误码。

### P1-3 Legacy/并存实现清理（证据驱动，不误删兼容路径）

#### 根因复述
- 摸底报告 §3.4 列出并存/遗留事实；但进一步核查：
  - `LegacySurface.tsx` **并非死代码**：被 `agents/contract-review/surface/index.tsx:6,32,87-114` 与 `components/LegacyView.tsx:2` 引用，用于旧会话（无 reviewId / v1 riskFindings / workflow_step_*）只读兼容视图，需保留功能。
  - `researchSandbox` 仅见 `runtime.ts:172` 接口字段与 `runtime.ts:680-687` 构造；`rg` 在 electron/packages 无读取方，`test/legacy-shell-retirement.test.ts:58,63` 断言其 `.run/.probe` 不被调用；但构造本身仍在生产装配路径（含 `createWindowsSandboxAdapter` 闭包/路径探测，虽未启动 helper，属研究原型残留）。
  - `external-service*`、`platform-session` legacy superseded/key 迁移、`contract-review` 旧会话兼容属于**必须保留的数据/契约迁移路径**，不得按“legacy”名字删除。

#### 具体改动点（before → after）
1. **P1-3 先做“引用图/死代码清单”**（实施第一步，不直接删）：
   - 用 TypeScript 语义/`rg` 扫描每个模块的静态/动态引用；按 `keep (迁移/兼容)`、`lazy (可按需加载)`、`delete (确认 0 引用且非契约)` 分类，落在 PR 描述/设计补充。
   - 重点候选：
     - `researchSandbox`：若无读者且测试只断言不调用，则从 `Runtime` 接口与 `runtime.ts` 生产装配移除构造（保留 `security/windows-sandbox.ts` 模块/测试或改为测试工具），减少装配路径对象与代码；更新 `runtime.ts` 类型/测试。若发现任何隐藏消费者/类型依赖则仅改为惰性 getter（不删除行为）。
     - `LegacySurface`/`LegacyView`：保留行为，但从主 `contract-review/surface/index.tsx` **动态 import/懒加载**（仅在检测旧会话时加载），或拆为独立 chunk；避免主路径首屏加载旧视图代码。补充测试旧会话仍能打开/重新审核。
     - `updates`/外部服务 legacy 分支：保留；仅清理无引用的辅助函数/重复常量（如有，逐项测试）。
2. **删除确认死代码**：仅删除清单中 `delete` 项；执行前跑 `pnpm test`/typecheck；删除后确保 `dist` 不再包含相应模块（bundle metafile/asar 扫描）。
3. **命名/注释清理**：不做大规模重命名（避免无意义 diff）；仅清理已删除残留 import/类型/文档过时说明。
4. **兼容性护栏**：旧合同会话（legacy: 前缀列表/加载/重新审核）、旧 `apiKey:`/`knowledge:` key 读取迁移、`external-services` superseded/legacy 清理、旧 update install state 读取等保留测试并加入回归清单。

#### 语义不回归证明
- 旧合同会话数据：LegacySurface 仍可用且只读兼容/重新审核流程不变；测试现有 `contract-*`/surface 测试与手动夹具验证；动态加载失败时给出原有错误边界。
- Key/迁移：不改 `settings.ts` legacy key 读取/迁移、`platform-session` 清理、`external-service` superseded 行为（仅保留，不触碰）。
- `process.exec`/权限：移除 researchSandbox 不影响 `platformReadyFor`（当前只依赖 `hostShellReport.status` 与能力清单，`runtime.ts:708-725`）；`hostShell` 主路径测试与 `legacy-shell-retirement.test.ts` 保持通过。
- 打包：无删除任何功能依赖/许可证，渲染白屏闸门通过。

#### 否定式断言
1. 清理后引用扫描：`researchSandbox` 无生产引用（或按保留决策）；`LegacySurface` 仍存在于旧会话路径且 `import()` 动态加载可由静态/metafile 测试证明未进主 bundle；删掉懒加载会退回主 bundle 体积断言。
2. 旧会话夹具测试：`legacy:review` 打开、`re-review` 按钮、旧导出/确认流程测试全绿；删掉 Legacy 相关功能会失败。
3. 旧 key 迁移/`supersededAt` 清理/旧 update state 测试全绿；不能因“清理 legacy”删掉迁移分支。
4. 构建后 asar/metafile 中确认删除项不存在；`check-renderer-bundle` 通过。

#### 测试计划与目标
- 单测/集成：`legacy-shell-retirement.test.ts`、`contract-*` surface/ipc/export tests、`settings`/keyring/platform legacy tests、`memory-r8` 隐私迁移测试、renderer build/check。
- 目标：删除项代码/打包产物归零；LegacySurface 移出主 contract surface chunk（记录 chunk 大小）；不改变任何旧数据打开能力。
- 回滚/风险：中低（删错/旧会话兼容风险）；所有删除项有引用证据+测试；分提交，可单独 revert；保留兼容分支写进不变量清单。

### P1-4 审计维护/归档/备份/脱敏回填改为分片空闲任务

#### 根因复述
- `scheduleAuditMaintenance`（`index.ts:104-131`）在启动后 8 s 同步执行 `audit.compactReadHistory()`（一次性把 78k 读事件聚合，事务内删+插）与 `audit.archive()`（把 90 天/5 万行以外搬到归档库 DB，事务内读全量行/建归档/删除主库）；`ErrorStore.redactTexts`（`error-store.ts:381-422`）全表删除重插 + `wal_checkpoint(TRUNCATE)` + `VACUUM`；`ChatSessionStore.privacyDelete`（`chat-session-store.ts:335-362`）全表重插 + `VACUUM`；`MemoryService` 隐私删除/记忆同步 `synchronize` 也大量同步文件 IO；`memory/consolidation.ts` 的 `findSimilarPairs` 对同 scope 行 O(n²) trigram 计算；`KnowledgeScrubber.sweep` 逐个文件整读+JSON 解析（206 文件/36.3 MB 当前数据）。
- 这些不都是每 5 分钟周期主因，但会造成启动后/操作时主线程长任务，且随数据增长放大。

#### 具体改动点（before → after）
1. **通用分片机制**（`apps/desktop/electron/main/maintenance/scheduler.ts` 或 `electron/main/util/cooperative.ts`）：
   - `yieldToMain()`（`setImmediate`）与 `forEachChunked(items, batchSize=200, onBatch)`；`runIdleTask(name, fn, {deadlineMs})` 在窗口 ready 后空闲调度，记录任务耗时/批次/失败日志；可 `before-quit` 取消/让路。
   - 所有维护任务不再用一次性 8s setTimeout 集中触发；改为 `app.whenReady` 后首屏加载完成/窗口 idle（例如 `win.once('ready-to-show')` 后或 `setTimeout(..., 5_000)`）再排队，任务间共享协作式调度器，串行/低优先级执行；不改变 `SPARKII_AUDIT_RETENTION=off` 语义。
2. **`AuditStore`**：
   - `compactReadHistory` 已是一次性迁移（`applyAuditV2Migration` 读幂等标记）：按分组结果分批插入/删除，或在单事务内只做 SQL（当前 GROUP BY/SQL 聚合已较快；如合成 50k 基准超阈值，再拆分：先建 temp 聚合表→批量 insert→删除源行→markMigration，仍在同一事务但可先 yield? SQLite 事务跨 await 不能跨线程；改为短事务需幂等游标；设计先做基准，若 >100ms 阻塞则采用 temp 表分片提交 + 幂等 journal 记录）。
   - `archive`：已有 `audit_doomed` temp table；将“写归档库”阶段按行分片 `await` 让出事件循环（归档 DB 独立连接，逐批事务），全部成功后再主库一个短事务删除；失败保留主库行（现有语义）；VACUUM 不在归档内执行（保持注释 `audit.ts:796-798`）；全部完成后写 `audit.archived` 审计。
   - `redactTexts` 新模式的非删除回填：新增 async `redactTextsCooperative(texts)`：按列/行分批 SELECT/UPDATE（每批 ≤200 行）每批 `await yieldToMain()`，期间读/导出路径实时用当前 snapshot 脱敏；全部完成后写 registry 完成标记（如需要）；隐私删除仍调用同步版本以保持 fail-closed。
   - `compact()` VACUUM 改为仅显式/空闲维护（已由 P0-2 从热路径移除），并在调度器中分片前检查无其它任务。
3. **`ErrorStore` / `ChatSessionStore`**：
   - `ErrorStore.redactTexts` 的隐私删除可保持同步（fail-closed），但普通 onSecret 优先 `register` 判重跳过；若必须回填（新模式）改为分片 SELECT/UPDATE（不整表 DELETE/INSERT，逐行 UPDATE 改字段）或按 P0-7 共享核心以减少重算；本机 errors.db 28 KB，不是首要目标，设计以“判重 + 不在周期路径”为主。
   - `ChatSessionStore.privacyDelete` 删除用户主动隐私操作，保留同步 + 先 `blocked`/pending journal（现有 fail-closed 语义）；仅优化去重与避免不必要 VACUUM（若 freelist=0 可跳过等，保持安全）。
4. **`MemoryService` / `consolidation` / `KnowledgeScrubber`**：
   - `IdleConsolidator.findSimilarPairs()`：按 `scope + file_ref` 分组，仅组内两两比较；先按文本长度差/字符集/首字符近似过滤再算 trigram（返回的 pairs 顺序需与现有扫描顺序一致以保持 PHASE_LIMIT 选择；用等价测试钉住）；大组可分片等待。
   - `MemoryService` 真相源读写不在批量循环内反复全量 `synchronize`：仅在批次边界/写入后合并一次；`recoverTruthBatch`/隐私清理保持同步安全语义，不改变数据完整性校验（lstat/fsync/回读）。
   - `KnowledgeScrubber.sweep()`：保持逐文件异步读取，不并发抢占主线程（当前串行）；在首屏加载完成后空闲调度（或在 P0-B 启动页后），文件间 `await yieldToMain()`；报告 `scanned/scrubbed/failed` 语义不变；失败写 error-store 不变。
5. **启动钩子**：`scheduleAuditMaintenance`/`scheduleWorkspaceBackupPrune` 从 index.ts 内联 setTimeout 改为调用 `maintenanceScheduler`，用 `whenReady后 idle` 调度，日志保留 `audit history coalesced`/`audit archived`/`workspace backups pruned` msg。

#### 语义不回归证明
- **审计不可变/完整性**：归档先写归档库全部成功再删主库（失败不删）、`audit_doomed`/行数校验/归档审计条目保留；哈希链/`audit.archived` 事件不变；`compactReadHistory` 只在未迁移时执行、聚合键/`eventCount`/`firstTs`/payload 文案保持；`audit` 查询/导出读取实时脱敏不变。
- **隐私 fail-closed**：隐私删除（memory session/delete）仍按现有同步/阻断语义，失败保留 journal/blocked；新 secret 的分片回填期间任何读/导出都用当前 patterns 实时脱敏，且未完成状态可观测/可重试，不得提前宣称已清理；`ErrorStore`/`ChatSessionStore` 读路径仍脱敏。
- **性能语义**：维护任务可中断/可重试但不丢数据；`SPARKII_AUDIT_RETENTION=off` 仍完全跳过；归档保留 90 天/5 万行/当前恢复介质策略不变。
- **记忆/知识**：consolidation pairs 选择与阈值语义等价（黄金测试比较旧/新算法输出）；知识清扫只剥知识正文，不改其它 entry/custom 字段；失败清单/error-store 不变。

#### 否定式断言
1. 合成 50,000 行 audit DB 运行维护：主线程单次阻塞 <100 ms（或总耗时分布无 >100 ms 长任务；用 event-loop lag 探针）；删掉分片会回到长阻塞。
2. 在归档写盘故障注入下：主库行数/内容不变、无部分删除、失败日志可见；删掉“全成功再删”校验会失败。
3. 隐私回填分片期间伪造审计查询/导出：输出不含新 secret 明文（读路径实时脱敏）；删掉实时脱敏或提前返回会失败。
4. consolidation 等价测试：相同 fixture 下旧/新 `findSimilarPairs` 输出（id 顺序/数量）完全一致；删除等价保障会失败。
5. KnowledgeScrubber 结果 `scanned/scrubbed/failed` 与失败 error-store 记录不变；取消/失败不留下半删文件。

#### 测试计划与目标
- 单测：`packages/approval/test/audit.test.ts`、`audit-migration.test.ts`、`audit-paging.test.ts`、`apps/desktop/test/memory-consolidation.test.ts`、`memory-r8-regression.test.ts`、`knowledge-scrub.test.ts`、`session-errors-scrub.test.ts`、新增 `maintenance-cooperative.test.ts`（分片/取消/失败注入/lag 基准）。
- 基准目标：50k audit 行 archive/compact 最大主线程连续任务 ≤100 ms（通过分批 `await` 测得）；启动后 8s 无一次性长任务；`memory consolidation` 10k 行阶段 <100 ms；knowledge scrub 206 文件不阻塞首屏（后台/空闲）。
- 回滚/风险：中（数据迁移/归档）；原子性与失败注入测试是硬门槛；分提交可逐项回退；不得改变 VACUUM/delete 的最终一致性。

### P1-5 依赖与模块收敛

#### 根因复述
- `apps/desktop/package.json` 运行时依赖 20 项 + 开发 12；`pnpm-lock.yaml` 约 736 条 resolution；asar 解锁出大量 node_modules（288.5 MB 解包），包含 `@napi-rs/canvas` 36.6 MB、`pi-coding-agent` 22 MB、`pdfjs-dist` 27 MB、`better-sqlite3` 26.8 MB、多套 LLM SDK（openai/anthropic/genai 约 24 MB）等；重复脱敏/日志/更新辅助逻辑未收敛。

#### 具体改动点（before → after）
1. **依赖使用矩阵**：用 `rg` 源码 import + esbuild metafile + 打包后 dry-run 识别：
   - 未被源码/构建引用的依赖（候选：检查 `docx-preview`、`jszip` 是否直接/间接被使用；`xlsx`、`docx` 被导出/解析使用需保留；`react-markdown/remark-gfm` 渲染使用保留）；
   - 仅开发工具误放 dependencies / 仅测试需要的包移 devDependencies（不影响打包产物）；
   - 是否可移除重复版本/过大的 source maps（P1-1 打包裁剪优先，不轻易替换功能库）。
2. **模块收敛**：
   - 完成 P0-7 后，`PrivacyRedactions` 适配器与 `AuditStore`/`ErrorStore`/`ChatSessionStore`/`Logger` 统一使用 `redaction-core`，删除重复私有函数；
   - 合并日志/诊断导出辅助、更新审计/哈希链辅助中的重复小工具（只做等价合并，不改格式/错误码）。
3. **按需/瘦身评估项**（只有在矩阵证明可行+测试通过才做）：
   - `@napi-rs/canvas`、`pdfjs-dist`、`xlsx`、`docx` 等重库：若某功能只在特定操作使用，评估改为按需加载/worker，减少主进程启动 bundle/asar；不影响功能的依赖不做替换。
   - LLM SDK 由 `@earendil-works/pi-coding-agent` 带入；除非能证明平台/模型能力不依赖，否则保留（不破坏模型路由/工具契约）。
4. **lockfile/安装脚本**：不改变 `pnpm` 版本与 native prebuild 安装策略（`install-native-deps.mjs`）；更新 lockfile 后运行安装/构建/打包验证。

#### 语义不回归证明
- 任何依赖删除/移动必须由 `rg`/metafile 证明无源码/打包运行引用，并且 license 清单/第三方声明保留；`pnpm build`/`dist`/packaged smoke 成功。
- 模型 provider/路由/流式协议/工具调用（Pi runtime）、PDF/DOCX/XLSX 解析导出、合同审核、标书写作、技能发现（`skill-library`/`config` skills）全部跑回归测试/验收脚本；不改变任何公开 API/数据格式。
- 锁文件变更不改变 native 平台选择；`postinstall`/`ensure:runtime` 行为不变。

#### 否定式断言
1. 依赖矩阵脚本/测试：每个被删/移依赖在全仓源码/构建 metafile 无命中（除已移除代码），否则失败；打包后 require/动态 import 全部可解析。
2. 打包产物仍包含所有第三方 LICENSE；`pnpm typecheck/test/build` 全绿；packaged smoke/acceptance 通过；删掉任何仍被使用的依赖会导致测试/构建失败。
3. 重复脱敏/日志实现删除后，所有隐私黄金用例/日志格式/审计导出一致（引用 P0-7 测试）；若仍保留第二套实现则静态检查/代码审查失败。

#### 测试计划与目标
- 测试：全量 `pnpm test`（root 配置）、`pnpm typecheck`、`pnpm lint`、`pnpm build`（各 package/desktop）、`pnpm --filter @sparkii/desktop eval:contract`、`smoke:pi-runtime`、packaged smoke/acceptance；`rg` 依赖引用报告。
- 目标：移除/降级确认无用的 dep/dev 依赖；重复实现只剩一套；打包体积目标与 P1-1 合并核算（asar ≤190 MB）；所有功能测试绿。
- 回滚/风险：中；依赖变更风险在缺失运行库/不同平台；通过锁文件完整回退+打包 smoke 防护；不为了体积删功能依赖，若收益不明确保持现状并记录决策。

---

## 6. 整体功能影响评估

| 功能面 | 涉及项 | 影响判断 | 依据 / 必须回归 |
|---|---|---|---|
| 启动 / 首屏 / 设置 | P0-3、P0-4、P0-1、P0-2 | 窗口更早可见；启动期间后台准备 runtime/update；设置页更新/文档解析初始状态可能短暂等待但最终一致 | `index.ts` 启动顺序测试/隔离启动；设置 IPC 错误码不变；现有 `settings`/update 测试 |
| 日志写入 / 日志导出（诊断） | P0-1、P0-5、P0-7 | 日志格式/JSONL schema 不变，轮转保留多段，导出仍返回脱敏 JSONL；旧日志自动清理 | `logger.test.ts`、`sparkii:diagnostics`；跨段 secret 测试；日志导出格式断言 |
| 隐私删除 / 记忆隐私 / 会话清理 | P0-7、P0-2、P0-5、P1-4 | 删除流程仍同步/阻断 fail-closed；轮转多段与 dirty 恢复保证磁盘擦除；读路径实时脱敏 | `privacy-redactions.test.ts`、`memory-r8-regression.test.ts`、`memory-audit-regression.test.ts`、`memory-service.test.ts`、`session-errors-scrub.test.ts`、跨物理行/损坏 registry 测试 |
| 更新（检查/下载/安装/保留/审计链） | P0-4、P0-2（平台更新源无直接改）、P1-1/P1-2 | 语义不变：验签/STATE_TAMPERED/安装前重验/保留当前 pending/审计链不变；仅启动扫描后台化与安全 memo；IPC 名/错误码不变 | `update/*.test.ts`、`update-bootstrap.test.ts`、`install-startup-verify.test.ts`、`update-state-mirror.test.ts`、`runtime-checksums.test.ts`；篡改包/坏 memo/安装前重验测试 |
| 平台登录 / 平台会话 / LLM 网关 | P0-2、P0-7、P1-2 | 行为/网络请求频率不变；同 Key 跳过重复登记与 DPAPI 写；账号代际绑定/登出清理不变；平台 Key 仍不落日志 | `platform-session.test.ts`、`platform-llm.test.ts`、`platform-llm-runtime.test.ts`、`settings-platform-llm.test.tsx`、`platform-gateway-proxy` 相关测试；换号/失效/登出 e2e |
| 雷达同步 / 本地缓存 / 附件 | P0-6、P1-2、P1-4 | 同步协议、分页/token/generation/403/401/retry、事件字段顺序不变；只是首拍错开和页间让出；附件清理台账不变 | `radar-p1-*` 全系列测试（sync-coordinator/sync-write/read-path/attachment-cache/network-recovery）；15 分钟运行诊断 |
| 合同审核 / 旧合同会话 / 法规库 | P1-2、P1-3、P0-7、P1-4 | 旧会话 LegacySurface 仍可用（懒加载不删）；合同 IPC/导出/配置/法规库缓存不变；脱敏统一不改变输出 | `contract-*` tests（config/orchestrator/ipc/export/preflight）、`legacy-shell-retirement.test.ts`、旧会话夹具；contract eval |
| 标书写作 / 表格 / 图表导出 | P1-1、P1-2、P1-5、P0-6（无关） | 功能与导出格式不变；重模块按需/打包裁剪必须保留运行时依赖与字体 | `bid-writing-surface.test.tsx`、`table-model`/导出/图相关测试；packaged smoke |
| 文档解析 / OCR / PDF 预览 | P0-3、P1-1/P1-2 | 首次使用按需解压，设置页可观测；`document.read` 错误码/OCR 页渲染/进度不变；无 runtime 时先报 NOT_READY 后自动就绪 | `document-read`/`document-parse-supervisor`/`renderer preview` tests、`scan-pdf-prefix-privacy.test.tsx`、单飞测试；隔离首启 E2E |
| 权限 / process.exec / 沙箱 | P0-3、P1-3 | runtime 未就绪时仍拒绝 process.exec（`HOST_SHELL_UNAVAILABLE`），就绪后自动允许；移除 researchSandbox 构造不影响 hostShell 主路径/能力判定 | `legacy-shell-retirement.test.ts`、`runtime-assemble.test.ts`、`security`/approval 测试、权限 E2E |
| 技能发现 / 配置 / 模型配置 | P1-1/P1-2/P1-5、P0-2 | `models.json` 写入语义不变（可按内容判重但最终内容一致）；技能/配置加载路径/格式不变 | `config`/`skill-library`/profile tests、`pi-model-config` 测试、平台模型加载测试 |
| 审计 / 错误中心 | P0-2、P0-7、P1-4、P1-2 | 审计表结构/归档保留/审计链/错误聚合字段不变；快速路径仅在无新模式时跳过；实时脱敏仍在 | `packages/approval/test/audit*.test.ts`、`error-store` 相关测试、`problem-identity` 测试、审计导出/查询测试 |
| 安装包 / 发布 / 自动更新产物 | P1-1、P0-4 | 打包裁剪不删许可证/native/功能依赖；`latest.yml/.blockmap/app-update.yml` 生成逻辑不变；更新安装链路 smoke | `pnpm dist`、打包产物断言、`create-release-manifest`、安装/升级/回滚 E2E |

---

## 7. 架构不变量清单（实施/审核逐条核对）

实施 worker 与结尾审核必须逐条核对以下约束；任何一条破坏即阻断合入：

- **I1 隐私 fail-closed**：任何日志、导出、审计、错误中心、会话列表、记忆读取输出都不得包含已登记明文；不得在“异步回填进行中”或“缓存命中/跳过”时放行未脱敏数据。`Logger.outputPreservesSecret`/审计 `redactValue` 校验失败必须抛错不写。
- **I2 跨物理行 secret**：登记/匹配必须保留 `\r\n|\r|\n` 分片及 JSON 转义变体；多行 secret 不得被日志/审计/会话任何路径泄露。
- **I3 隐私登记表损坏 fail-closed**：`privacy-redactions.json`/`audit.db.privacy-redactions.json`/`.initialized` 非法、缺失、symlink、硬链接、非普通文件时继续拒绝（抛错/`blocked`/write-block），不得静默当空登记处理。
- **I4 隐私删除完成语义**：记忆/会话/审计/错误/日志的隐私删除未完成前保持 pending/blocking（journal/`privacyJournalFailure`/`writeBlock`），不得提前宣称成功；多日志段全部覆盖。
- **I5 平台 Key/账号代际绑定**：平台 Key 只存 keyring/内存，绝不落日志、settings、models.json；`platform.llmKeyOwner`/账号代际校验、换号/登出/失效清理与旧 Key 阻断逻辑不变；`tokenSource`/`session`/`api_key` 协议不变。
- **I6 平台/登录票安全**：平台 ticket 不出 Main，不写日志/不跨 IPC；`platform-session` 状态机/401/112/403/115/321 语义、bootstrap/LLM/法规库契约不变。
- **I7 更新验签/防降级**：签名/公钥/序列号/nonce/expiresAt/version 下限、STATE_TAMPERED 判定、`update-state.json` MAC/格式与镜像抬高、审计链完整性全部不变；任何校验缓存不得绕过安装前 `verifyArtifactBytes`（`installer.ts` 步骤 2）。
- **I8 更新保留与安装事务**：`pending/<currentVersion>` 作为恢复介质的保留策略、哨兵/结果/shutdown 顺序/快照/回滚/watchdog 独立载体/NSIS 参数不变；`STATE_TAMPERED` 不因新 sidecar 被触发。
- **I9 IPC 契约冻结**：169 个 channel 名、`preload/api.ts` 方法、入参/返回结构/错误码不变；拆分不得重复注册/漏注册/改变单例状态闭包。
- **I10 数据格式与迁移兼容**：`settings.json`、`privacy-redactions.json`、`audit.db`/`sessions.db`/`errors.db`/`memory.db`/`radar-lifecycle.db`、`update-state.json`、审计链、隐私登记表旧格式可读/可迁移；不得要求破坏性重写或丢失历史数据。
- **I11 审计不可变/保留策略**：审计归档 90 天/5 万行、归档失败不删主库、聚合迁移幂等、`audit.archived`/`audit.coalesced` 审计事件保留；VACUUM 不在读取/热路径无条件执行。
- **I12 权限/沙箱与进程执行**：`platformReadyFor` 能力判定、hostShell Job Object 边界、路径围栏/受保护根、审批/任务租约/沙箱语义不变；runtime 未就绪时必须拒绝 process.exec，就绪后同进程可用；不得因清理研究原型误删权限校验。
- **I13 Renderer 白屏闸门**：`check-renderer-bundle.mjs` 必须通过：renderer assets 不得包含 `better-sqlite3`/`node:*`/`electron`/`__vite-browser-external`；主进程动态拆分不得把 Node-only/密钥逻辑暴露进 renderer。
- **I14 构建/打包完整性**：打包产物保留 Windows x64 `better_sqlite3.node`、必要 wasm/字体/licenses；`smoke:pi-runtime-bundle`、packaged smoke 通过；不删除运行时必需文件；不改变 appId/NSIS/签名/watchdog 语义。
- **I15 平台业务契约**：雷达 delta/token/generation/事件 schema、合同配置/法规库/审核/导出、标书写作/表格/图导出、技能发现与 profile 配置加载、记忆确认/提案/提炼语义保持不变（对应现有测试/契约评估）。
- **I16 主线程响应**：任何新增周期/维护/回填任务不得在主线程执行 >100 ms 的同步 CPU/IO；长任务必须分片/让出/worker，保证 IPC/事件循环可响应。
- **I17 幂等与零额外工作**：同一 Key/同一登记文本/同一已清理日志/同一 pending 文件未变时，重复触发必须零写盘/零全表扫描/零重复 SHA-512/零重复解压（以否定式测试钉住）。
- **I18 日志轮转安全**：所有隐私登记/删除/导出/崩溃恢复覆盖全部保留段；轮转不丢当前写入行、不删除未脱敏明文、不破坏 JSONL 格式；日志目录大小有上限。

---

## 8. 测试与验收门槛（每批结束时）

### 8.1 通用命令（Windows / 仓库根目录）

实施批完成后必须运行并记录输出（具体过滤命令以仓库脚本为准，不能跳过失败项）：
```powershell
pnpm typecheck
pnpm lint
pnpm test                         # 根 vitest run：apps + packages 全量
pnpm --filter @sparkii/desktop eval:contract
pnpm --filter @sparkii/desktop build:renderer   # 内含 check-renderer-bundle.mjs
pnpm --filter @sparkii/desktop build:main
pnpm --filter @sparkii/desktop smoke:pi-runtime
# 打包/产物（P1-1/P1 批次必跑；若 CI 环境不可用 Windows 打包则记录并阻塞合并）
pnpm --filter @sparkii/desktop dist
```
必要的真机/隔离脚本（新增在 `scripts/` 或测试辅助，不写真实 owner 数据）：
- 隔离启动计时脚本（同摸底报告方法：临时 `SPARKII_DATA_DIR`/`SPARKII_RUNTIME_ROOT`/`APPDATA`/`LOCALAPPDATA`/`--user-data-dir`，只 `taskkill /PID <自己启动的 PID> /T /F`）。
- 微基准脚本（复用临时副本的真实 `audit.db`/`sparkii.log.jsonl`，跑真实类方法）。
- Event-loop lag 采样脚本（主进程 `perf_hooks.monitorEventLoopDelay` 或临时注入探针/诊断日志；采集 15 分钟，统计 P95/max 与 300 s 对齐尖峰）。

### 8.2 P0-A 验收门槛

| 检查 | 通过标准 |
|---|---|
| 全量测试/typecheck/lint | 全绿；隐私/日志/审计/平台/错误相关测试无跳过、无放宽断言 |
| 同 Key 幂等基准 | 真实 743 KB 日志副本 + 29,738 行 audit 副本：连续 10 次同 Key 登记，第 2–10 次每次 **< 10 ms**；日志/审计文件 mtime、hash 不变；VACUUM/全表 SELECT 计数 0 |
| 首次新模式登记 | 743 KB 日志新 secret 全段脱敏 **< 1 s**（单次，非周期）；29,738 行 audit 新 secret 回填主线程单次阻塞 ≤100 ms（分片完成）或后台完成；无 leak |
| 启动日志清理 | 真实日志副本 `redactMemoryPromptLogs` 无匹配行 **< 50 ms** 且不改写文件；带日志副本隔离热启动→窗口 **≤ 8.5 s**（基线 6.27 s + 2 s） |
| 周期运行 | 15 分钟真实/加速运行：`platform_request bootstrap`→`platform_llm_config_loaded` 间隔 **< 500 ms**；无 300 s 对齐的 >100 ms event-loop lag 尖峰；日志按预期 300 s 周期出现但不重写文件 |
| 隐私否定式测试 | 跨物理行/转义/损坏 registry/symlink/多日志段/并发重复登记全部通过；`sparkii:diagnostics` 导出不含 secret；`memory-r8`/audit 删除测试全绿 |
| 平台登录回归 | 登录/换账号/登出/Key 失效/重新领取路径测试通过；同 Key 跳过不影响 tokenSource 切换与 DPAPI 持久化失败降级 |

### 8.3 P0-B 验收门槛

| 检查 | 通过标准 |
|---|---|
| 全量测试/typecheck/lint | 全绿（含 update/radar/document/runtime/IPC 契约） |
| 启动画面 | 全新临时 runtime 启动（清空 runtime+data）：启动画面窗口可见 **≤ 3 s**；后台解压完成后 runtime verify 成功、工具可用；无白屏；首次无 runtime 的文档读取按需解压/报错语义正确 |
| 热启动 | 已解压 runtime + 真实日志副本：窗口可见 **≤ 8.5 s**；空数据基线 ≤ 7.5 s |
| 文档解析单飞 | 并发两次 `ensureDocumentParse()`：解压/哈希各 1 次（spy）；结果一致；错误码不变 |
| 更新启动解耦 | `win.loadFile` 前无 `setupUpdateService`/`startupScan` await（时间线/测试证明）；第二启动同 pending 文件无完整 SHA-512（memo 命中 <100 ms）；篡改字节能检出；安装前仍无条件重验并拒绝 `ARTIFACT_INVALID`；STATE_TAMPERED/保留当前包测试全绿 |
| 雷达同步 | 合成 100 条 delta apply 主线程连续阻塞 <50 ms；默认 timer 测试仍 300_000，生产首拍偏移存在；所有 sync/403/401/backoff/token 测试全绿；15 分钟无与 300 s 对齐尖峰 |
| 启动 event-loop lag | 15 分钟运行最大 event-loop lag <100 ms（500 ms 作为硬上限阻断），无 8s 后一次性 >1 s 维护尖峰 |

### 8.4 P1 验收门槛

| 检查 | 通过标准 |
|---|---|
| 全量测试/typecheck/lint/contract-eval | 全绿；IPC 169 channel 快照不变；preload/类型契约无变化 |
| 打包与产物 | `pnpm dist` 成功；asar 无 `*.map`/无 linux/darwin prebuild/无 sqlite3.c；Windows x64 better_sqlite3.node/licenses 存在；`app.asar` ≤190 MB（基线 226 MB，较基线减少 ≥40 MB，若实测不达标需报告中位数字并说明无法再裁的功能依赖）；pi-runtime bundle 总大小 ≤18 MB（基线 31.1 MB）；renderer 白屏检查通过 |
| 打包冒烟 | 安装/解压后的应用启动、DB 读写、PDF/DOCX/XLSX、合同审核、标书写作、平台登录/模型、雷达、文档解析 smoke 通过；`smoke:pi-runtime` 两种 transport 通过 |
| IPC 拆分/遗留清理 | 169 channel 无缺失/改名/重复注册；LegacySurface 旧会话兼容测试全绿（若懒加载则主 bundle 不含）；researchSandbox 生产引用清除且权限/process.exec 测试不减；旧 key/external-services/update-state 迁移测试全绿 |
| 维护/依赖收敛 | 合成 50k audit 维护最大主线程阻塞 <100 ms；归档失败注入无损/不删主库；consolidation 等价测试通过；依赖矩阵无未解释删除；所有第三方 LICENSE 保留 |
| 回归 | 全部 e2e/acceptance 脚本（`acceptance:real` 按环境执行并记录结果）；无新增控制台白屏/错误；启动/15 分钟 benchmark 不低于 P0 验收值 |

---

## 9. 风险登记与回滚策略（汇总）

| 批次/项 | 主要风险 | 缓解/回滚 |
|---|---|---|
| P0-A / P0-7 脱敏核心 | 行为细微差异导致漏脱敏/误 marker/破坏旧 registry | 黄金夹具逐字对照；fail-closed 错误测试；旧私有函数先保留对照测试；按文件分提交可回滚 |
| P0-A / P0-5 日志轮转 | 多段漏脱敏、丢日志、导出格式变化、崩溃后明文残留 | dirty 标记 + 全段扫描 + 原子写 + 失败注入测试；P0-A 可独立回退轮转（回到单文件但保留缓存） |
| P0-A / P0-2 onSecret 幂等 | 同 key 缓存错判导致换账号/换 key 未登记或密钥未落盘 | key+owner 双重比较；换号/登出/失败恢复矩阵测试；DPAPI 失败日志；可回退 storeKey 条件 |
| P0-B / P0-3 启动顺序 | 导航/权限/IPC 注册时机、runtime 未就绪误放行 process.exec | 动态 `existsSync` 就绪 gate；splash 无 preload API；隔离冷/热启动 + 权限 E2E；可回退到原阻塞顺序 |
| P0-B / P0-4 更新 | 校验 memo 被滥用/STATE_TAMPERED 风险/安装前跳过校验 | 独立 MAC sidecar、损坏忽略不抬 tamper latch、不改 state-store、安装前无条件重验；单测+篡改包测试；可删除 sidecar 回退 |
| P0-B / P0-6 雷达 | 同步事务原子性/token/generation/事件顺序回归 | 首版不改事务边界、不改事件 schema；仅外提纯计算+页间让出+首拍偏移；全套 radar 测试；失败回退偏移/外提 |
| P1-1 打包裁剪 | 误删 native/许可证/字体/必需 wasm 导致运行失败 | 白名单保留 + 打包后断言 + packaged smoke；用隔离打包目录验证；脚本可按开关禁用 |
| P1-2 IPC 拆分 | 漏注册/重复注册/状态闭包多实例/错误码改变 | 169 channel 快照 + 逐域迁移 + 每步全量测试；共享 context 单例；可回退单域 |
| P1-3 遗留清理 | 误删旧会话/迁移兼容（已确认 LegacySurface 在用） | 引用图证据+兼容路径白名单；LegacySurface 只懒加载不删；迁移测试纳入门槛 |
| P1-4 维护分片 | 归档/删除中途失败导致数据不一致/并发 SQLite 锁 | 复用现有一致性顺序，分片只让出事件循环，不跨线程写同 DB；失败注入/行数一致性测试；先小范围（audit archive）再推广 |
| P1-5 依赖收敛 | 移除仍被动态/间接使用的包导致运行时失败 | 以源码+metafile+打包 smoke 三重证据；不明确收益不改；lockfile 可整体回退 |

---

## 10. 建议实施提交顺序（供后续 worker）

1. **P0-A**
   1. `feat(perf): add shared redaction core`（P0-7 核心+单测）
   2. `perf(logger): cache redaction snapshot and rotate log segments`（P0-5）
   3. `perf(startup): skip no-op memory prompt log scrub`（P0-1）
   4. `perf(platform): make storeKey/onSecret idempotent and fast-path audit/error redaction`（P0-2）
   - 结束时按 §8.2 验收。
2. **P0-B**
   5. `perf(startup): show boot splash and move runtime provisioning/document-parse off startup path`（P0-3）
   6. `perf(update): move startupScan off paint path with authenticated verification memo`（P0-4）
   7. `perf(radar): stagger periodic sync phase and trim per-page main-thread work`（P0-6）
   - 结束时按 §8.3 验收。
3. **P1**
   8. `refactor(ipc): split main ipc handlers by domain preserving channel contract`（P1-2）
   9. `build(desktop): prune packaged artifacts and dedupe pi-runtime bundles`（P1-1）
   10. `refactor(desktop): remove unreferenced research sandbox and lazy-load legacy contract view`（P1-3）
   11. `perf(maintenance): cooperatively slice audit archive/backfill and memory consolidation`（P1-4）
   12. `chore(deps): consolidate redaction/logging modules and prune unused dependencies`（P1-5）
   - 结束时按 §8.4 验收。

> **待架构师重点审核的可疑点**：
> 1. P0-7/P0-5 的隐私 fail-closed 与“跳过重复扫描/异步回填/日志轮转”是否接受（需确认所有读/导出路径实时脱敏证明与 dirty 标记设计）；
> 2. P0-4 的验证 memo 安全边界：是否同意“memo 仅影响启动扫描显示，安装前仍无条件重验”，以及独立 MAC sidecar 不改 update-state 格式的方案；
> 3. P0-3 的启动页/后台 runtime provisioning：`process.exec` 在 runtime 未就绪时保持拒绝、完成后同进程自动可用的动态就绪设计是否可接受（是否要求更激进的“assemble 也不等任何 runtime”）；
> 4. P0-6 首版只做相位偏移+纯计算外提+页间让出，不拆事务；是否需要首版就拆事务（有 token/generation 一致性风险，本设计建议不拆）；
> 5. P1-1/P1-5 的打包裁剪白名单与 `pi-runtime` 单入口合并（涉及 utilityProcess/fork 两种 transport 兼容性）；以及 P1-3 已确认 `LegacySurface.tsx` 被旧合同会话路径实际引用，**不应删除**，只允许懒加载，请审核确认。
