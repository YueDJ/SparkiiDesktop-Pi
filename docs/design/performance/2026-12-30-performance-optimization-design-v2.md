# SparkiiDesktop 0.2.x 性能优化实施设计稿 v2（审核闭合版）

- 日期：2026-12-30
- 状态：**设计稿 v2，未实施**（不改产品代码、不开 PR）
- 依据：
  - 摸底报告：`docs/design/performance/2026-12-30-performance-audit.md`
  - 架构审核 v1（BLOCK 12 条）：`perf-design-review-1/docs/design/performance/2026-12-30-performance-design-review-v1.md`
  - v1 设计稿：`docs/design/performance/2026-12-30-performance-optimization-design.md`（保留）
- owner 决策：按摸底报告推荐，实施全部 **P0-1..P0-7** 与 **P1-1..P1-5**；流程 = 设计审核 → 实施 → 结尾审核 → 测试。
- v2 变更：逐条闭合 B1..B12；纳入审核报告非阻塞建议中合理项；修正 v1 中不准确的 file:line 与自相矛盾/不可证伪的验收断言。

---

## 0. 审核闭合表（B1..B12）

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
| Logger | `logs/privacy-redactions.json`（键严格为 `characters,patterns,physicalNewline,version`，`privacy-redactions.test.ts:25-31` 断言） | `logs/.scrub-journal.json`：`{v:1, operations:['secrets'|'sessions'|'migration'], pendingPatterns:[{hash,length}], pendingCharacters:[hash], pendingPhysicalNewline:boolean, sessionIdHashes:[sha256(sessionId)], startedAt}`（**无明文 secret/无原始 sessionId**） | `logs/.scrub-state.json`：`{v:1, registryFingerprint, completedAt}`（`registryFingerprint = sha256(canonical(patterns+characters+physicalNewline))`） | 任何 read/export 实时 snapshot 脱敏；`registerSecret/redactSession` 入口先重试 journal；journal 未清时禁止轮转删段；无法清理抛错并保留 journal |
| AuditStore | `audit.db.privacy-redactions.json`（旧格式） + `audit_redactions`/`audit_redaction_characters` 表 | `audit.db.scrub-journal.json`（同 pendingPatterns/Characters/physicalNewline/operations） | `audit.db.scrub-state.json`（registryFingerprint） | 查询/导出 `mapRow` 实时用当前 snapshot；`archive()` 若 journal 存在或迁移标记不匹配则**拒绝/延后归档**；写操作继续实时脱敏 |
| ErrorStore | `errors.db.privacy-redactions.json`（旧格式） | `errors.db.scrub-journal.json` | `errors.db.scrub-state.json` | `redactTexts` 保持同步；读路径实时 snapshot 脱敏；journal 未清时下次操作/启动重试；失败抛错给调用方（runtime 收集 allOk=false） |
| ChatSessionStore | `sessions.db.privacy-redactions.json` | 不新增（隐私删除走既有 `MemoryService` pending journal；`safeRecord` 读路径实时脱敏） | 不需要（历史行读时脱敏，无派生表） | `registerRedactions` 持久化失败抛错；`privacyDelete` 保持同步 + 既有阻断；不重建第二套 journal |

`PrivacyRedactions`（文件适配器）在 `registerWithResult` 中不自行写业务 journal；由各 store 编排“写 journal → 合并持久化 registry → 回填 → 清 journal/写 state”。若某 store 失败，journal 与其 registry 指纹一起保留，后续入口/启动重试；`PrivacyRedactions` 内存快照只在 registry 文件原子写入并校验成功后才更新，失败不产生半更新内存态（闭合 B1 的“先修改内存再落盘”问题）。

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
   - 持久化：先构造 `nextSnapshot` → `ensureInitialized` → temp+rename → `lstat` 校验 regular file → 成功才更新内存 `snapshot/signature`；失败清 temp 并抛错，内存不变。**不改 registry JSON 键集合**。
   - 支持恢复用内部 API：`mergePendingRegistration(pendingPatterns, pendingCharacters, pendingPhysicalNewline)`（仅从 journal 的 hashed 数据合并，不接触明文）用于崩溃后补齐 registry；新 snapshot 生成后由 store 继续回填。
   - `refresh()` 现有只增集合行为保留，但作为“整体 snapshot 重建”时以磁盘文件为准 + 与当前 journal/内存 pending 合并（不因外部覆盖丢 pending 模式；同签名短路）。
3. **`AuditStore`（`packages/approval/src/audit.ts`）**：
   - 删除本地 `redactionVariants/fingerprint/findMatches/solveMarker/redact` 副本（`audit.ts:187-216,392-502`），改 import `redaction-core`。
   - 现有 registry 文件**没有 `physicalNewline` 字段**：`snapshotFromParts` 对旧 registry 缺省 `physicalNewline=false`；多行 secret 仍通过 `redactionVariants` 生成 fragment 变体并登记（与旧 `audit.ts` 行为一致），新写 registry 保持旧字段（`patterns, characters`）不变或仅忽略未知字段？**保持旧键结构 `{patterns,characters}`**，避免旧版本/测试格式变化；多行标志由 journal/pending 携带或直接按变体包含换行判断（写 registry 时保持兼容）。
   - `redactTexts(texts, opts?)` 拆分：
     - `registerPatterns`：对比 `registryPatterns + DB audit_redactions`（同时校验 DB 表是否缺行；旧库 registry 与表不一致以并集并把缺失写回）→ 计算新增 patterns/characters；只在变化时写 registry 文件与 DB 登记行；**不触发全表扫描**。
     - 若 `!patternsChanged && !physicalNewlineChanged && !pendingJournal && completionMarkerMatches` → 直接返回 0。
     - 新增 `hasPendingBackfill()`、`recoverPendingScrub()`、`redactTextsCooperative(texts)`（**P0-7 即提供基础实现**：按列/行 ≤200 行分批 `SELECT/UPDATE`，每批 `await yieldToMain()` 让出；读/导出全程实时 snapshot 脱敏；供 P0-A 独立验收新模式回填 ≤100ms 主线程阻塞；P1-4 仅把它接入统一维护调度/归档流程）与保留同步 `redactTexts(texts)`（隐私删除仍同步 fail-closed；`opts.{sync?: boolean}` 内部用）。
     - 回填流程按 §3.0：写 journal → 持久化 registry/DB 登记（事务）→ 回填所有 16 列（snapshot 一次构造、每单元格 `redactWithSnapshot`）→ `wal_checkpoint`/VACUUM（仅 `changed>0` 或显式维护）→ 校验（输出不含登记模式）→ 清 journal → 写完成标记（含 registryFingerprint）。任一步失败保留 journal；`blocked=true` 仍保留在 registry 写失败场景；读/导出 `mapRow/query/exportJsonl` 继续使用当前 snapshot 实时脱敏。
     - `archive()` 增加前置检查：`hasPendingBackfill() || !completionMarkerMatches()` → 抛结构化错误/延后（不改归档语义，只拒绝在未脱敏库上搬行）；`archive` 写入幂等（B8，见 P1-4）。
   - 构造/迁移：`AuditStore` 构造后若 registry 有 patterns 但无完成标记/指纹不匹配，标记 `pendingBackfill=true`（不立即阻塞构造 16s）；由 P0-A `schedulePrivacyRecovery()`（首屏后空闲，P1-4 后换 MaintenanceScheduler）或首次 `redactTexts`/archive 前触发 `recoverPendingScrub()`；在未完成前查询/导出实时脱敏、归档阻断。迁移/回填成功前不得写完成标记或跳过。
4. **`ErrorStore`（`error-store.ts`）**：
   - 事实修正（B3）：`toEvent`（106-125）与 `mapRows/list/listPage/listReadOnly`（301-365）当前直接返回 DB 文本；**修法**：`ErrorStore` 构造/读路径持有当前 snapshot，`toEvent`/`mapRows` 对展示字段（`id/message/source/messageTemplate/lastTraceId`，与 `redactTexts` 映射一致；`fingerprint/component/errorCode/read/occurrences/firstSeen/lastSeen` 聚合字段保持）用 `redactWithSnapshot` 实时脱敏；`list/listPage/listReadOnly` 输出永远不含已登记明文。
   - `redactTexts` **保持同步**（errors.db 当前 28 KB，不需要分片）：按 §3.0 写 journal → 保存 registry（`registerWithResult`/旧 `register` 逻辑，注意 `register` 先持久化 snapshot）→ 全表扫描（一次 snapshot）→ 有变更才 DELETE/INSERT 重写 + WAL TRUNCATE → freelist>0 或 changed 才 VACUUM → 校验输出 → 清 journal/写完成标记；失败保留 journal 并抛出（runtime 收集 allOk=false；平台的 pending/重试见 P0-2），读路径实时脱敏兜底。
   - 构造时若旧 registry 无完成标记/指纹不匹配：记录 pending 并在首次构造后同步执行一次回填（28 KB 极小，fail-closed 优先；失败保留 journal，不阻塞读路径安全）。
   - 删除 v1 中“ErrorStore 分片 SELECT/UPDATE”方案（B3），P1-4 不再改 ErrorStore 为异步。
5. **`ChatSessionStore`**：`safeRecord` 已实时脱敏；`registerRedactions` 改用 `registerWithResult`，仅变化时落盘；不新增 DB 回填（现有行为），`privacyDelete` 同步 + 既有 MemoryService pending journal 保持（不造第二套）。

#### 语义不回归证明
- **隐私 fail-closed**：所有输出路径使用同一 `redaction-core` 精确算法；Audit `mapRow/query/exportJsonl` 实时 snapshot；Error `toEvent/listPage/listReadOnly` 实时 snapshot；Logger `log/export` 实时 snapshot；Chat `safeRecord` 实时 snapshot。任何 store 的 journal/pending 未清时跳过条件不成立，回填继续重试；磁盘旧明文（升级/失败）被迁移/恢复清洗；审计归档在未清洗时拒绝，杜绝明文搬入归档库。
- **跨物理行 secret**：`redactionVariants` 逐字保留现有 newline/fragment/JSON 转义；统一核心黄金测试覆盖 LF/CRLF/CR/中文/emoji/损坏行/JSON 转义。
- **损坏/异常 registry fail-closed**：`privacy-redactions.test.ts` 的删除 registry、损坏 JSON、dangling symlink/junction、tombstone 测试（`privacy-redactions.test.ts:33-78`）全部保持；`PrivacyRedactions` 单次兼容方法入口 refresh 仍检测外部篡改；`AuditStore.blocked` 保留；`Logger.outputPreservesSecret` 校验失败抛错不写。
- **数据格式兼容**：不改 `privacy-redactions.json` 键集合（B12/旧 tests）；Audit registry 保持 `{patterns,characters}`；`audit_redactions`/`audit_redaction_characters` 表结构不变；`audit.db.privacy-redactions.json` 旧格式可读，缺 `physicalNewline` 默认 false + 变体规则兼容；归档库格式不变。
- **状态一致性**：registry 文件与 DB 表可能短暂不一致（journal 未清）时，`loadPatterns` 取并集并把缺失登记补齐（不丢模式）；`AuditStore` 判定 `patternsChanged` 同时看 registry 文件、内存与 DB 表，避免“文件已写/表回滚”误判。

#### 否定式断言（v2 修正 B12）
1. **批量 API 刷新次数**：`withSnapshot(fn)`/`redactLines(lines)` 对 1,000 个字符串调用：`lstatSync`/`readFileSync` 次数 **O(1)**（每批 ≤2 次），不是 O(字符串数)；旧实现会失败。
2. **单次兼容行为**：`redact()` / `contains()` / `size` / `usesCharacter()` 在 registry 被删除/替换成 symlink 后**必须抛错**（`privacy-redactions.test.ts` 现有断言全通过）；不能声称“单次 redact 零 fs 调用”。
3. **重复登记零副作用**：同 secret 对 `AuditStore.redactTexts`、`ErrorStore.redactTexts`、`Logger.registerSecret` 各重复 5 次：journal/state 文件不新增写（仅首次）、表/日志文件内容哈希不变、无 VACUUM/SELECT 全表扫描（用注入 DB spy 或文件 mtime + query 计划/计数断言）。
4. **失败/崩溃回填重试**：注入 audit `persistRegistry` 后事务失败、SQLite busy、VACUUM 失败、进程崩溃（手工写 journal 模拟）后：读/导出无明文；再次调用同 secret（patternsChanged=false）仍执行回填并最终清 journal/写 state；删掉 pending 判定会失败。
5. **升级迁移**：无 `scrub-state` 的旧 registry + 含明文日志/审计/错误库副本：首次清理后 raw bytes 不含 secret、state 写入；第二次启动快路径零重写；删掉升级标记会失败。
6. **ErrorStore 读路径**：构造“registry 含 secret 但 DB 行仍为明文 + journal 模拟未完成”的状态：`list/listPage/listReadOnly/诊断导出` 全部不含 secret；回填后 DB raw bytes 也不含（`secure_delete` + VACUUM 后 strings/二进制搜索）——v1 设计会被此测试钉死。
7. **黄金语义一致**：同一组夹具（含多行/中文/emoji/JSON 转义）新旧实现 `redact`/marker/匹配输出逐字一致。

#### 测试计划与目标
- 单测：`privacy-redactions.test.ts`、`packages/approval/test/audit.test.ts`、`audit-migration.test.ts`、新增 `redaction-core.test.ts`、`logger.test.ts`、`memory-r8-regression.test.ts`、`memory-audit-regression.test.ts`、新增 `error-store-redaction.test.ts`（读路径）、`scrub-journal-recovery.test.ts`（三 store 失败注入/崩溃恢复/升级迁移）。
- 性能目标：743 KB 日志同模式重复登记 **<10 ms**；29,738 行 audit 同模式 **<10 ms**；迁移一次性（旧 registry + 743 KB 日志）≤2 s（可后台）；新模式 audit 回填主线程单次阻塞 **≤100 ms**（P0-7 提供的 `redactTextsCooperative` 分片让出）；ErrorStore 同步回填 28 KB 目标 <100 ms。
- 回滚/风险：隐私核心高风险；保留旧私有函数对照测试与 golden 夹具，按文件分提交；若任一 fail-closed 测试失败一律回滚该提交，不得放宽断言。

---

### P0-5 Logger 结构与日志轮转（闭合 B1/B2/B7/B12 + 非阻塞建议 2/3）

#### 根因复述
- `Logger.log` 同步 `appendFileSync`（`logger.ts:221`），每条递归 `redactValue`/`serializeVerified`（`logger.ts:208-225`）；`registerSecret`/`redactSession`/`redactMemoryPromptLogs` 整文件读+逐行 `redactLine`+整文件 `rewrite`（`logger.ts:149-198`）；`PrivacyRedactions.refresh()` 每次字符串调用多次 sync stat/read（`privacy-redactions.ts:67-97,170-216`）；日志无轮转/上限。实测 3,387 行日志重写 53.8 s，启动清理 48.3 s。

#### 具体改动点（before → after）
1. **脱敏批处理**：依赖 P0-7；`redactLine(line, snapshot)`、`log` 入口一次 `refreshOnce`、`redactLines(lines)` 批量一次 snapshot；单行成本只剩内存匹配/序列化。
2. **分段轮转与保留**：
   - 常量：`MAX_LOG_BYTES = 16 * 1024 * 1024`、`MAX_LOG_SEGMENTS = 5`；当前 `sparkii.log.jsonl`，历史 `sparkii.log.1.jsonl` … `.4.jsonl`；`listLogFiles()` 返回保留段（new→old）。
   - 写入前若当前段 ≥ 阈值：若 journal 未清则**不删除 oldest 段**（只轮转 `.4` 先保留/或等待恢复；设计：先尝试 `recoverPendingScrub()`，失败则跳过轮转继续写当前段并记录写错误，不丢段）；正常时 `.4` 删除 → `.3→.4`…→ current→`.1` → 新建 current。轮转/rename/rm 失败：回退追加当前段（不丢 error/任何行），并走可见错误通道（见下）。
   - 所有隐私操作遍历全部保留段：`registerSecret`/`redactSession`/`redactMemoryPromptLogs`/`export` 都通过 `listLogFiles()`。
3. **完整 journal 与恢复（闭合 B7）**：
   - `logs/.scrub-journal.json` 格式见 §3.0；`sessionId` 用 `sha256(sessionId)` 存 `sessionIdHashes`，不存原始会话 id；secret 只存已计算的 `pendingPatterns/pendingCharacters/pendingPhysicalNewline`（与 registry 同哈希口径，不落明文）。
   - `registerSecret(texts)`：
     1. 入口 `recoverPendingScrub()`（若 journal 存在，按 journal 重做全部段 secret 重写 + 待删 sessionId 过滤，成功后清 journal/写 state；失败抛错，后续不静默跳过）；
     2. `registerWithResult(texts)` 计算变化；结合 marker 指纹不匹配/升级迁移需要决定 `needScrub`；
     3. 若 `!patternsChanged && !physicalNewlineChanged && !pendingJournal && markerMatches` → 返回（<10 ms）；
     4. 否则**先写/合并 journal**（失败则抛错，不触碰 registry/日志）；再持久化 registry（失败保留 journal 抛错）；再对所有段逐段原子重写（每段成功后继续；任一失败保留 journal 并抛错，已成功段内容已脱敏可幂等重写）；全部成功后清 journal、更新 `.scrub-state.json`（写 state 失败视为未完成，保留 journal 下次重试）。
   - `redactSession(sessionId, texts)`：同一流程，journal 记录 `operations:['secrets','sessions']` + `sessionIdHashes:[sha256(sessionId)]`；重写时用 snapshot 脱敏 + 过滤 `entry.ctx?.sessionId`（兼容旧 JSON 行解析；损坏行保持旧 `redactMalformedLine` 语义）且过滤 hash 匹配 pending sessionIdHashes 的行；成功后清 journal/state。
   - `recoverPendingScrub()` 同时作为 `redactMemoryPromptLogs`/启动迁移的入口：若 journal 存在，执行 journal 的 secret/session 操作；再检查 `scrub-state` 指纹是否匹配当前 registry（不匹配/缺失 = 升级或旧版本写入）→ 执行一次全段迁移清洗（见 P0-1/P0-5#4）。
4. **升级一次性迁移（闭合 B2）**：
   - `logs/.scrub-state.json` 存 `{v:1, registryFingerprint, completedAt}`；`registryFingerprint = sha256(canonical(patterns, characters, physicalNewline))`（仅哈希，不含明文）。
   - 启动时 `redactMemoryPromptLogs()`（由 `MemoryService` 构造器调用，但改为快速/后台受控）：
     - 若 journal 存在 → 先执行完整恢复（可能较重，必要时排到首屏后？隐私 fail-closed：读/导出/新写入已实时脱敏；恢复可在首屏后空闲任务执行并保留 journal，`export/log` 实时脱敏；但为尽快清盘，MemoryService 构造器只做 marker 检查并登记任务到 P1-4 调度器/立即后台；若调用方请求日志导出不阻塞；测试可同步调用 `flushPendingScrub()` 验证）；
     - 若 marker 缺失/指纹不匹配且 registry 含模式 → 计划一次全段清洗（迁移）：用 snapshot 逐行脱敏，无变更则不重写只写 marker；有变更则逐段原子重写（保持旧格式/行序），全部成功后写 marker；失败保留 journal/不写 marker，下次重试。
     - 若 marker 匹配且 journal 不存在 → 只做快速 `includes('memory prompt block appended to saddle')` 扫描；无匹配则零写盘直接返回（<50 ms）。
   - 旧 0.2.4 日志没有 marker/journal：首次升级必然触发一次受控清洗（B2 闭合）；清洗完成后后续启动快速路径。
   - 日志行 `memory prompt block appended to saddle` 清理：仅当某段包含该子串才逐行 JSON 解析过滤并重写该段（同时应用 snapshot 脱敏）；无匹配不重写。
5. **日志写入/轮转失败可见（非阻塞 #2）**：
   - `Logger` 新增可选 `onWriteError?: (op: 'append'|'rotate'|'scrub', error: unknown) => void` 或构造注入；runtime/index 创建 Logger 时接入 `process.stderr.write` + 安全落盘（如 `console.error`，避免 logger→error-store→logger 递归）。`log()` 对 append/rotate 失败不再完全静默：至少 `onWriteError` 被调用；error 级别写失败必须可见（stderr/诊断）。
   - 轮转失败回退当前段写入，保证不丢当前行；不因轮转异常进入空 catch 静默丢 error。
6. **导出大小/IPC 上限（非阻塞 #2）**：
   - `Logger.export()` 遍历全部保留段（旧→新）脱敏拼接；增加总字节上限 `MAX_EXPORT_BYTES = 4 * 1024 * 1024`（环境可调）：超出时保留**最新**内容并加一条合法 JSONL 截断记录 `{"ts":...,"level":"info","msg":"log export truncated","ctx":{"maxBytes":...,"droppedBytes":...}}`，保证 `sparkii:diagnostics` IPC 返回体有界、JSONL 可解析；小日志行为与现有测试兼容。
   - 更新 `scripts/live-verify-decision-ia.mjs:30` 等读取 `logs/sparkii.log.jsonl` 的验证脚本：改为读取当前段 + 保留段（或最新段），否则轮转后诊断漏段。
7. **轮转与隐私删除**：轮转删除 oldest 段前若 journal 存在则禁止删除（先恢复）；被删除段已脱敏或按隐私语义删除；所有保留段均受 `/export` 与后续 secret/session 清洗覆盖。

#### 语义不回归证明
- **隐私 fail-closed**：secret/session 操作覆盖全部保留段；journal 存 hashed 模式/sessionId 哈希；写 journal 失败先于 registry 修改 fail-closed；恢复幂等；读/导出实时 snapshot；`outputPreservesSecret` 校验每段输出，失败不发布临时文件。
- **失败可见/不丢日志**：append/rotate 失败有 `onWriteError` 可见路径且回退写当前段；error 日志不静默消失；轮转临时文件失败保留原段。
- **格式兼容**：JSONL schema/键不变；日志文件名当前段仍 `sparkii.log.jsonl`；导出合法 JSONL；registry 文件键不变。
- **导出契约**：`sparkii:diagnostics.logs` 仍为 JSONL 字符串；上限截断仅影响超 4 MB 时的尾部，带机器可读截断行；小日志测试不变。
- **轮转保留**：5 段上限有界；轮转不删除未清理 journal 的段；隐私删除后所有保留段无该 session 行（与旧单文件行为一致，且更完整）。

#### 否定式断言
1. 同 secret 连续 `registerSecret`：当日志已有 marker 且无 journal 时，**仅**发生本次测试主动产生的日志行追加，**旧前缀字节与 inode 不变**、无 `.redact.tmp`、无 `rewrite` 调用（spy）、`secrets.set` 不在 Logger 范围；删掉判重/ marker 会重写文件。
2. 跨段场景（低阈值注入或构造 5 段）：登记 secret / `redactSession` 后**所有保留段**均不含该 secret / sessionId 行；只处理当前段的实现失败。
3. 崩溃/失败注入：在写 journal 后、registry 写后、第 2 段重写后分别抛错/模拟进程重启：重启后 `recoverPendingScrub` 重试，最终所有段无 secret/sessionId、journal 清除、state 写入；删掉 journal/sessionIdHashes 会失败。
4. journal 写入失败：在 registry/日志修改前抛错，registry/日志字节不变（fail-closed）；删掉前置写会失败。
5. 升级迁移：构造旧 registry（无 state/journal）+ 含明文日志；首次清理/后台清理后 raw 文件无明文、state 写入；第二次启动 mtime/hash 不变（<50 ms）；删掉迁移标记会失败。
6. 轮转安全：journal 存在时触发轮转，oldest 段保留；轮转 rename 失败时当前行仍写入当前段且 `onWriteError` 被调用；删掉回退/错误回调测试失败。
7. 导出：构造 >4 MB 多段日志，`export()` 返回 ≤ 上限 + 截断行且为合法 JSONL、不含 secret；小日志导出与旧行为一致。

#### 测试计划与目标
- 单测扩展 `logger.test.ts` + 新增 `logger-journal.test.ts`：无匹配/无迁移跳过（mtime 不变）；轮转阈值/段数/rename 失败回退；journal 崩溃恢复（secret + sessionId 哈希）；升级 marker；导出截断 JSONL；多行/损坏行；写错误回调。
- 性能：743 KB 日志同 secret **<10 ms**；新 secret 首次重写全部段目标 **≤1 s**（实测调优基线）；迁移一次性 **≤2 s**；`redactMemoryPromptLogs` 无匹配 **<50 ms**；单行 `log()` P95 <1 ms。
- 集成：`sparkii:diagnostics` 返回 JSONL 且不含 secret；脚本 `live-verify-*` 适配多段后运行通过。
- 回滚/风险：中；轮转/多段/导出变更风险，靠跨段与失败注入测试防护；可按提交回退轮转（保留 P0-7 缓存），回退后恢复单文件无限增长/高耗时但无隐私语义放宽。

---

### P0-1 移除/惰性化启动期无条件全日志重写（闭合 B2/B7 + 非阻塞 #1/#2）

#### 根因复述
- `MemoryService` 构造器无条件 `logger.redactMemoryPromptLogs()`（`memory/service.ts:133`），位于 `assemble`（`runtime.ts:302-318`）窗口前 `await`（`index.ts:287`）；旧实现即便无匹配行也全量 `redactLine`+`rewrite`（`logger.ts:157-169`），743 KB 实测 48,267 ms；客观上承载了旧版本“历史日志已登记 secret 兜底回填”（B2）。

#### 具体改动点（before → after）
- `Logger.redactMemoryPromptLogs()` 改为**快速分派**，具体清洗/迁移/恢复由 P0-5 的 `recoverPendingScrub()` + 迁移标记驱动：
  1. 无日志文件 → 直接返回（首次启动零开销）。
  2. 读 `logs/.scrub-journal.json` / `logs/.scrub-state.json`（文件不存在/损坏的校验：marker/journal 损坏按未完成处理，保留/修复；不因性能忽略）。若 journal 存在或 state 缺失/指纹不匹配且 registry 有 patterns：
     - 在 `MemoryService` 构造器阶段**不阻塞窗口**：注册一个立即/首屏后空闲的恢复任务（P1-4 `MaintenanceScheduler`；若 P1-4 尚未实施，P0-1 内提供最小 `runAfterPaint` 队列），并记录 `memoryPromptScrub` pending 状态；`Logger.export/log` 已实时脱敏保证读安全；旧日志磁盘清理在后台完成。
     - 若调用方同步调用测试/诊断可 `await logger.flushPendingScrub()` 验证完成。
     - 失败保留 journal/不写 state，下次启动/下次入口重试并记录错误（通过 P0-5 onWriteError / error-store）。
  3. 无 pending/迁移需求时：对每个段做 `includes('memory prompt block appended to saddle')` 快速扫描；无匹配段不解析、不重写；有匹配段才逐行过滤（只删该 msg）并用一次 snapshot 脱敏后原子重写；无匹配总耗时 <50 ms。
- 迁移清洗（state 不匹配）：对全部保留段用 snapshot 批量脱敏；计算输出是否与输入逐行相同：
  - 无差异 → 不重写，直接原子写 `scrub-state`（<2 s，通常 <1 s）；
  - 有差异 → 逐段 temp+rename 原子替换（校验 `outputPreservesSecret`），全部成功写 state；失败保留 journal/旧 state，下次重试。
- `MemoryService` 构造器不再把 48 s 重写作为启动同步成本；保留调用点以兼容诊断/测试。
- 启动完成后（窗口 ready）触发迁移/journal 恢复并记录耗时日志；`SPARKII_AUDIT_RETENTION=off` 不得跳过日志隐私清理（与审计保留开关无关）。

#### 语义不回归证明
- 旧 0.2.4 日志的 memory prompt 行清理、旧 registry 明文兜底（B2）由迁移/恢复覆盖；无匹配正常日志零重写；有匹配才过滤+脱敏；格式/行序/换行不变。
- 未完成清理期间读/导出/新写入实时脱敏（P0-5）；磁盘清理未完成有 state/journal 可重试，不永久留明文；失败可见。
- 与 P0-5 轮转/多段语义一致：全部保留段覆盖，dirty 时禁止删段。

#### 否定式断言
1. 743 KB 真实日志副本且 state 已匹配：`redactMemoryPromptLogs` 耗时 **<50 ms**、文件 mtime/inode/hash 不变、无 `.redact.tmp`；删掉快速短路会退回 48 s 重写。
2. 旧版本数据副本（无 state，registry 含 secret，日志含明文）：触发恢复后 raw bytes 不含 secret、state 写入；第二次启动零重写；删掉升级迁移会失败。
3. 含 `memory prompt block appended to saddle` 行 + secret 行的日志：清理后 prompt 行消失、secret 脱敏、JSONL 可解析。
4. 含 journal 的崩溃现场：恢复执行 secret 重写 + sessionId 行删除（全部段）；失败注入保留 journal；删掉任一种恢复会失败。
5. 隔离热启动带真实日志副本：P0-A 完成后窗口 **≤8.5 s**（基线 6.27+2 s）；不得在日志导出/读取中看到明文。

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
     2. `needRegister = !(registeredKey===key && registeredOwner===owner)`；若 need：调用 `onSecret` 并得到 `allOk`（见下）；仅当 `allOk` 才设置 `registered*`；失败保留不匹配并 warn，下次刷新/重试再登记（不能在进程生命周期永久跳过）；
     3. `needPersist = !(persistedKey===key && persistedOwner===owner)`；若 need：**逐条独立 try**：写 KEY 成功后记录 `persistedKey`（仍在 owner 未成功时 `persistedOwner` 置 undefined，确保下次重试两条或至少补齐 owner），写 OWNER 成功后记录 `persistedOwner`；任一条失败 warn 且不把两条整体标记完成；下次刷新重试（幂等覆盖写，修复“写一半”）。
     4. 两条都成功后可记录 `persistedKey/owner`（失败时仅记录已成功那条或干脆都清空强制下次重写两条；设计取“失败时清空 persisted*，下次两条都重试”，最简单安全）。
   - `readStoredKey(owner)`：读回 storedKey；仅当 `registeredKey===storedKey && registeredOwner===owner` 时跳过 `registerSecret`，否则执行登记（登记失败不阻止返回 key 用于本次？保持现有逻辑：返回 key 但记录不匹配以便下次重试；若登记抛错可 warn 并返回 key，或按现有 catch 返回 null? 现有 catch 返回 null；设计：登记失败保留可读 key 并在下次重试，不能泄露；具体保持现有返回 key 语义 + 不置 registered，以便下次刷新重试）。
   - `onSecret` 回调（`runtime.ts:499-507`）：改为返回 `boolean`/`{ok:boolean,failed:string[]}`，对每个 store 独立 try（保持“单 store 失败不阻断登录/刷新”），但把失败汇总返回；`storeKey` 只有 `ok===true` 才标记 `registered*`；失败的错误日志可见（`platform_llm_secret_register_failed` 保留/扩展）。
   - `clearForLogout`/`deleteStoredKey` 清空 `this.key/owner` 时同时清空 `registered*/persisted*`（避免跨账号代际误跳过）；key/owner 变更自然不匹配。
2. **`onSecret` store 幂等与失败重试（B1）**：
   - `Logger.registerSecret`：按 P0-5 入口先恢复 journal + marker/变化判定；无变化且无 pending → <10 ms 返回；失败抛错（runtime 收集）。
   - `AuditStore`：调用 P0-7 的 `redactTextsCooperative`/`registerAndBackfill`（基础分片实现随 P0-7 提供；P1-4 接入统一调度/归档），入口先恢复 journal；无变化且 marker 匹配 → <10 ms；失败保留 journal 并返回失败（不抛出穿过 runtime 隔离也可返回 false）。
   - `ErrorStore`：按 P0-7 同步 + pending；失败返回失败。
   - `ChatSessionStore.registerRedactions`：按 P0-7 判重；失败返回失败。
   - 任一 store 失败：平台不置 `registered*`，下一次 5 分钟刷新即使同 key 仍调用 `onSecret`（各 store 因 journal/失败重试补齐；已成功 store 因无变化跳过，失败 store 重试）→ 不会出现“模式已落盘但回填失败永久跳过”。
   - `onSecret` 不阻塞刷新过久：若 `AuditStore` 新模式回填走协作式（P1-4）可异步后台继续；`storeKey` 是否等待？设计：`onSecret` 返回 `{ok:true}` 需要“登记+关键同步安全完成”；`AuditStore` 写 journal + registry + 读路径实时脱敏即可视为登记安全，大回填可后台完成并由 pending 标记保障；日志重写必须同步完成或 journal pending；为兼容 P0-A 目标，Logger 同 Key 无变化 <10 ms，新 secret 一次性 <1 s；审计同 Key <10 ms。失败（journal/登记写入失败）明确返回 false，下次重试。
3. **`storeKey` 不再重复写 DPAPI**：同 key/owner 时 `persisted*` 匹配 → 0 次 `secrets.set`；首次写入两条各 1 次（共 2 次）；失败后下次重试 2 次直到成功。
4. **平台刷新其他行为保持**：仍每 5 分钟 `bootstrap()` + `/client/llm`；`platform_llm_config_loaded` 仍记录每次（日志会追加新行，B12 修正）；`emit()`/`syncPiModelConfig()` 保留（可内容比较跳过无变化 `models.json` 写，最终内容一致）。

#### 语义不回归证明
- **同 Key**：最终 `this.key/owner/config`、PlatformLlmView、`models.json` 内容与旧实现一致；每次 `platform_llm_config_loaded` 仍记录；无重复日志/审计回填；无重复 DPAPI 写。
- **换 Key/换账号/登出/失效**：owner/key 不匹配必然触发 `registerSecret` + 持久化；`clearForLogout` 清 registered/persisted；`platform.llmKeyOwner`/账号代际校验、旧 key 清理、平台 ticket 不进日志等契约不变（I5/I6）。
- **DPAPI 失败可恢复（B4）**：`persisted*` 仅两条都成功后匹配；首次失败后下一次刷新继续 `secrets.set`，不会进程内永久跳过；两条 set 均幂等覆盖；半写场景下次两条都重写。
- **隐私 fail-closed**：新 secret 首次登记全部 store 写 journal/registry/实时脱敏；若部分失败 `registered*` 不置位 + 各 store journal 保留，下次重试；跳过仅在所有条件满足且无 pending。
- **平台契约/IPC**：平台 IPC 频道/状态/错误码不变；网络请求频率不变；Key 仍只存 keyring/内存。

#### 否定式断言（v2 修正 B12）
1. 模拟同 key/owner 连续 3 次刷新（测试同日多次 `refreshFromPlatform`/`storeKey`）：
   - 日志文件**旧前缀字节与 inode 不变**，仅追加预期的 `platform_request`/`platform_llm_config_loaded` 行；无 `.redact.tmp`、无整文件 rewrite（spy `Logger.registerSecret`/rewrite 不执行）；
   - `AuditStore.redactTexts`/`ErrorStore.redactTexts`/Logger 登记入口不执行全表扫描/重写（spy 或 SQL SELECT 计数 0，文件 mtime 不变）；
   - `secrets.set` spy 次数：首次 KEY+OWNER **2 次**，后续刷新 **0 次**；删掉幂等会失败。
2. `secrets.set` 首次失败（KEY 失败或 OWNER 失败）：下一次同 key 刷新必须重试 `secrets.set`，最终 `persistedKey/owner` 匹配；同 key 第二次刷新后若成功则之后 0 次；删掉 persisted 状态会导致第二次不重试，测试失败。
3. 换 owner/key 刷新：`registerSecret` 与两条 `secrets.set` 必须执行；日志/审计/错误/会话新 secret 生效；跨账号旧 key 不复用（现有 `platform-llm`/`platform-session` 测试）。
4. 部分 store 失败注入（如 Logger journal 写失败/Audit registry 失败）：`onSecret` 返回失败、`registered*` 不置位；下一次同 key 刷新重试补齐；失败期间读/导出实时脱敏无明文。
5. 15 分钟运行（真实/加速注入 scheduler）：`platform_request bootstrap`→`platform_llm_config_loaded` 空窗 **<500 ms**（原 33.9–65.0 s），无与 300 s 对齐的 >100 ms event-loop lag；删掉幂等回退长阻塞。
6. 登记文件损坏/symlink：Logger/Audit/Error 仍 fail-closed 抛错/阻断；不得因幂等快速路径绕过（现有损坏测试 + 新增 spy）。

#### 测试计划与目标
- 单测：`platform-llm.test.ts`、`platform-llm-runtime.test.ts`、`platform-session.test.ts`、`logger.test.ts`、`privacy-redactions.test.ts`、`audit.test.ts`、新增 `on-secret-idempotency.test.ts`（真实 Logger/Audit/Error temp 副本：同 key 无重写/仅预期日志追加/DPAPI spy 2→0/失败重试/部分 store 失败重试）、`platform-llm-key-persist-retry.test.ts`。
- 基准/真机：743 KB 日志 + 29,738 行 audit 副本同 key 重复 10 次：每次 <50 ms（严格 <10 ms store 入口；含日志追加与 IPC 可放宽到 <50 ms 硬阈值，失败即阻断）；15 分钟运行日志空窗 <500 ms；平台聊天/流式/退出/换号回归。
- 回滚/风险：中高（平台 Key/账号）；状态分离 + 矩阵测试；回滚恢复每 5 分钟长阻塞但不影响登录正确性。

---

## 4. P0-B 详细设计（P0-3 → P0-4 → P0-6）

### P0-3 首次启动 runtime provisioning 后台化 + 启动页 + 文档解析懒加载（闭合 B6 + 非阻塞 #1）

#### 根因复述
- `index.ts:268 await ensureRuntime` → `runtime-provision.ts:49-63`：Portable Git SFX 解压（实测 83,930 ms）、document-parse SHA-256（2,311 ms）+ 解压（15,451 ms）；`index.ts:276 await verifyRuntime` 再 spawn 4 进程 ~2 s；都在 `BrowserWindow`（`index.ts:324`）与 `show()`（`index.ts:437`）前。
- `document-read.ts:342-353,417-420` 已有按需 `ensureDocumentParse()`，启动期 eager 解压非必需；但缺少并发单飞/失败清理。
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
   - `document-parse-layout.ts:108-123` `ensureDocumentParse` 增加模块级单飞：`Map<key, Promise<void>>`（key=dest+archive+checksum）；同一时刻并发调用共享 Promise；**失败时 `finally` 从 map 删除**（不能缓存 rejected promise），下次调用重试；成功后可缓存已完成（或 `needsDocumentParse` 短路）；解压前 `mkdirSync(dest)` 仍保留（不能删除用户 optional models）；失败不写 READY，不伪装成功；错误向上抛出保留原错误语义。
   - `document-read.ts` 继续按需 `ensureDocumentParse()`；`getDocumentParse`/`listDocumentParseModules`（`document-parse-supervisor.ts:273-292`、`document-parse-modules.ts:99-110`）增加未就绪状态展示/触发：
     - 若 runtime 未就绪/`needsDocumentParse()` 为 true，snapshot/module list 返回“按需准备中/未就绪”语义：优先复用现有 status/错误文案（`DOCUMENT_PARSE_NOT_READY`），如需新增 `preparing?: boolean` 可选字段须同步 renderer 类型并确认 IPC 返回结构快照测试允许**追加可选字段**、不删改既有字段（若快照测试禁止新增字段，则只用现有字段/提示实现，不改契约）；下载/导入模块前先 `await ensureDocumentParse()`（或尚未解压则提示/等待），禁止向尚未解压/不存在的 models 目录写入（先确保目录/READY）。
     - 文档解析首次使用仍按 `document-read.ts` 报错路径 `DOCUMENT_PARSE_NOT_READY`/`DISK_FULL` 不变。
   - `sparkii:diagnostics`（`ipc.ts:6690-6696`）：`runtime: await verifyRuntime(process.env)` 改为返回缓存的最近验证结果（provisioning/定时验证更新；未验证时返回现有 `{ready:false,error:'runtime not provisioned'}` 结构），避免诊断页阻塞 spawn 4 进程；字段形状保持。
   - `verifyArchiveChecksum`/大归档：流式 SHA-256 已异步分块；T0/测试用 88 MB 归档测 event-loop lag，若 >50 ms 在 `hash.update` 每 N 个 chunk `await setImmediate`（保持哈希结果/校验错误不变）。Portable Git 解压/文档解压子进程本身不阻塞事件循环（spawn 异步），仅等待不阻塞窗口。
   - `knowledgeScrub.sweep()` 启动时 `void`：改为 P1-4 空闲调度/或在启动页切换后启动；先测 H5；不阻塞首屏；结果/error-store 语义不变。
3. **动态 shell 就绪（闭合 B6）**：
   - `security/host-shell.ts`：`createHostShellAdapter` 增加同步 `canRun(): boolean`（`platform==='win32' && existsSync(helperPath) && existsSync(bashPath)`，与 `helperMissing()` 同一判据）或 `probeSync()`；`probe()` 仍返回完整报告（用于 diagnostics），但每次调用重新测 `existsSync` 而非缓存；`run()` 已每次 `helperMissing()` 检查。
   - `runtime.ts`：
     - `RuntimeSecurity.hostShellReport` 改为 live getter/对象内部字段原地更新：`get hostShellReport(): HostShellProbeReport` 返回按当前 `hostShell.canRun()` 计算报告（不可变字段 backend/version/limitations；status 动态）；或 `refreshHostShellReport()` 在 provisioning 完成时原地改 `status`（需所有消费点读同一对象）。
     - `platformReadyFor`（`runtime.ts:684-693`）保持对 `process.exec` 判定 `hostShell.canRun()`/live `hostShellReport.status==='available'`；不改其它能力。
   - `ipc.ts:901-905`：`allowShellExecution` 传 **`() => rt.security?.hostShell.canRun() === true`**（动态谓词），不再传静态 boolean；`ipc.ts:969` `backend` 读 live report；`ipc.ts:1082` sandboxVersion 读 live/常量不变；如还有其它 `hostShellReport.status` 消费点（设计已列 905/969/1082，实施时用 `rg hostShellReport` 全查）统一改动态。
   - `security/runtime-action-router.ts`：`RuntimeActionRouterOptions.allowShellExecution?: boolean | (() => boolean)`（`runtime-action-router.ts:92`）；求值处（`392`）：`const allowed = typeof options.allowShellExecution === 'function' ? options.allowShellExecution() : options.allowShellExecution === true; if (action.capability === 'process.exec' && allowed !== true) ...`；每次动作请求重新求值。
   - `test/legacy-shell-retirement.test.ts:68`：更新正则断言为“runtime 存在动态就绪判断（如 `hostShell.canRun`/live `hostShellReport`）且 `platformReadyFor` 的 `process.exec` 依赖它，不依赖 AppContainer/sandbox”；仍保留 `researchSandbox` 不参与 readiness 的原意（`not.toMatch(/researchSandbox.*status|sandboxCapabilityDecision/)` 等）。
   - 加测试：空 runtime（bash 未解压）`assemble` 后 `allowShellExecution()` false → `runtime-action-router` 返回既有 `SHELL_DISABLED`；解压出 bash/helper 后同进程 `canRun()` true、同一 router 实例下一次 `process.exec` 成功（无需重建 runtime/重启）。启动前/解压前 `process.exec` 不会误放行。

#### 语义不回归证明
- **权限/沙箱**：runtime 未就绪时 process.exec 仍被 `SHELL_DISABLED` 拒绝，无越权；`hostShell.run` 自身每次 existsSync 检查 + Job Object 边界不变；`researchSandbox` 不参与 readiness；其它能力（fs/connector/memory）判定不变；审批/审计拒绝仍发生（router 在 deny 前 auditDenial 保持）。
- **文档解析**：按需单飞成功/失败/重试语义；错误码/磁盘空间检查/进度/取消/子进程 idle/quit 清理不变；`document.read` 无 runtime 时先 NOT_READY（`fallbackable` 语义不变）而不是崩溃；用户 optional models 不被清理；`listDocumentParseModules` 不因未解压误报已安装。
- **启动/窗口/导航**：splash 无 API、无 Node；导航守卫在应用页加载前安装；外链仍系统浏览器；主题背景加载后应用；单实例锁/退出钩子顺序保持；开发态路径不等缺失文件。
- **数据/运行时**：Portable Git/document-parse 路径、checksum、7z 参数、目录布局不变；只改调度与单飞；解压失败日志可见；不删除已有文件。
- **诊断 IPC**：`sparkii:diagnostics.runtime` 字段形状保持（RuntimeVerification），未就绪/已就绪值准确，不因缓存而谎报 ready（验证结果只在真实 verify 成功后更新）。

#### 否定式断言
1. 隔离清空 `SPARKII_RUNTIME_ROOT` + 新 data 启动安装版：启动画面/窗口可见 **≤3 s**；后台日志含 provision start/complete；`runtime/tools/fd.exe/rg.exe` 在各 ~3 s 内已复制可用（早于 Portable Git 完成）；删掉启动页/后台化/先复制工具会失败。
2. runtime 未就绪时经 IPC/工具调用 `process.exec`：返回既有 `SHELL_DISABLED`/未执行，审计拒绝仍产生；解压完成后同进程同一 router 再次调用成功；删掉 `allowShellExecution` 动态谓词会失败（B6 测试）。
3. 并发两次 `ensureDocumentParse()`（含一次失败注入）：成功场景哈希/解压 spy 各 1 次；失败场景第一次 rejected、map 清空、第二次重试并成功（不会永久失败）；`needsDocumentParse` 仍准确；删掉 finally 清理或单飞会失败。
4. `document.parse` 未就绪状态：`getDocumentParse`/`listDocumentParseModules` 返回 preparing/未就绪（不谎报已装），下载/导入前调用 ensure；未解压时不会向 models 写入 optional 包；删掉检查会失败。
5. 88 MB document-parse SHA-256 基准主线程 lag **<50 ms**（流式/chunk yield）；诊断 IPC 不再因为调用 `verifyRuntime` 在未就绪时 spawn/阻塞；删掉缓存/分块会失败。
6. 开发态 `VITE_DEV_SERVER_URL` 启动无 `dist/boot.html` 仍能正常显示并加载；启动页期间退出不留下未清理的 provisioning 子进程（spy/kill 断言）。

#### 测试计划与目标
- 单测：`runtime-provision.test.ts`、`runtime-checksums.test.ts`、`runtime-layout.test.ts`、`runtime-assemble.test.ts`、`document-read`/`document-parse`/`snapshot` 相关测试、新增 `document-parse-singleflight.test.ts`、`runtime-dynamic-shell-ready.test.ts`、`legacy-shell-retirement.test.ts`（更新断言）、`boot-splash` 集成/烟测。
- 真机隔离：①全新 runtime 首启：画面 ≤3 s，后台解压完成后工具/文档解析就绪，日志记录；②已有 runtime：窗口 ≤3 s；③带日志副本：P0-A 后 ≤8.5 s；④运行中断网/退出/重试：无残缺 READY 误判、无可遗留子进程；⑤process.exec 同进程就绪前后测试。
- 回滚/风险：中-高（启动顺序/权限动态判断/文档解析触发）；动态谓词 + 失败注入测试防护；回滚恢复阻塞启动但无权限放宽；若动态 shell 测试发现新消费点必须补齐，不得回退为静态 true。

---

### P0-4 更新 `startupScan` 移出首屏 + 完整后台校验（闭合 B5/B12 + 非阻塞 #4）

#### 根因复述
- `index.ts:396 await setupUpdateService` 在 `win.loadFile` 前，`index.ts:245 await updateService.startupScan()`；`startupScan`（`update/service.ts:1230-1310`）→ `scanPending`（`update/local-artifacts.ts:137-181`）→ `verifyCompanion` → `verifyArtifactBytes`（`local-artifacts.ts:126`；`downloader.ts:68-88`）全量 SHA-512 345 MB（实测 3.8 s），`pending/0.2.4` 因保留当前版本策略长期存在。
- v1 的 size/mtime sidecar 校验缓存可通过篡改同长度字节 + 恢复 mtime 绕过启动扫描 `valid` 判定（B5），故 **v2 完全移除安全 memo**，不生成/读取 `verified-artifacts.ts`。

#### 具体改动点（before → after）
1. **启动顺序/就绪门**：
   - `index.ts`：`setupUpdateService` 不再等待 `startupScan` 完成才继续 `loadFile`；创建 service 后保存 `const scanPromise = updateService.startupScan()`（内部 catch 不得未处理拒绝），在应用/启动页显示后执行；`startUpdateScheduling` 在 `updateService.whenReady()` 之后启动（或闸门 90s 自然覆盖，但必须保证任何 `checkForUpdate` 提前调用会等待 ready）。
   - `UpdateService` 新增 `whenReady(): Promise<void>`（或 `startupScan` 返回 promise 暴露状态）；`checkForUpdate/downloadUpdate/installUpdate/deferUpdate/skipUpdate/clearDownloaded/refreshTiming/getState?` 等所有状态/动作入口在动作前等待 `ready`（异步等待不阻塞事件循环；`getState` 可在 ready 后返回一致快照；如需首屏显示可返回 `phase` 初始值但不得触发下载/安装；具体实现：`withUpdateService` 统一 `await s.whenReady()`）。
   - `ipc.ts:7187-7188 withUpdateService` 改为 `async (...args) => hasUpdateService() ? fn(await getUpdateService().whenReady(), ...args) : fallback`（或 `const s=get...; await s.whenReady(); return fn(s)`）；`ipc.ts:7200 getAppVersion` 同样经由 `withUpdateService`/`whenReady` 保持一致（接受 reviewer 建议；版本显示最多等待后台扫描完成，通常 <4 s 且不阻塞主线程/窗口）。
   - `startupScan` 背景异常仍写原 index catch 可见日志（`update service setup failed` 等）；失败不得让后续 IPC unhandled rejection；`phase`/错误事件照旧。
   - `UpdateService.shutdown`（`before-quit` 调用）：增加 `AbortController`/取消令牌：`startupScan` 与 `verifyArtifactBytes` 接受 `signal`，中止时停止读流、不做删除/审计/状态写入（避免写入已关闭的 audit/state）；`shutdown` 先 abort + await scan settle（有界），再清理 updater；中止的扫描留给下次启动重扫（不写坏状态、不删包）；测试 quit-during-scan。
2. **完整校验但非阻塞（替代 memo）**：
   - `verifyCompanion`/`scanPending` 保持**每次完整** `verifyArtifactBytes`（不读任何 size/mtime 缓存，不根据元数据跳过 SHA-512）；`valid` 判定只由完整签名/清单/字节校验通过后产生；失败仍删除坏包并写 `update.verify-failed` 审计（`local-artifacts.ts:148-165`）。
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
2. 启动窗口不被扫描阻塞：`setupUpdateService` 不再在 `win.loadFile` 前 await `startupScan`（可用时序 spy/日志/依赖注入证明）；含 345 MB pending 包启动→窗口 ≤ 基线+2 s（P0-A 后 ≤8.5 s）；后台哈希期间 event-loop lag max **<100 ms**；删掉后台化/让出/worker 会失败。
3. 扫描未完成时调用 `checkForUpdate/downloadUpdate/installUpdate/getUpdateState/getAppVersion`：全部等待 ready 后返回，不出现“未校验先标 ready/下载”；`STATE_TAMPERED` 时 ready 后仍返回对应错误；删掉 ready 门控会失败。
4. 扫描中 `shutdown`/退出：abort 停止读流、不写审计/状态、不删包；无未处理 rejection；下次实例完整重扫；删掉 abort 处理会出现写入/崩溃测试失败。
5. 安装前篡改：即使启动扫描已通过，安装前改动 pending 包字节 → `runInstallTransaction` 仍返回 `ARTIFACT_INVALID`；删掉安装前重验会失败。
6. 保留策略：安装/清理后 `pending/<currentVersion>` 仍在（`compareVersions===0` 保留）；删掉保留断言失败。
7. 同进程重复 `scanPending`/`startupScan` 调用：`verifyArtifactBytes` 只执行一次（in-flight 单飞）；跨进程重启仍重新完整校验（无持久缓存）；删掉单飞/引入持久 meta 缓存会被测试否定。

#### 测试计划与目标
- 单测：`update/local-artifacts.test.ts`、`update/service.test.ts`、`startup-verify`/`install-startup-verify.test.ts`、`update-state-mirror.test.ts`、`update-bootstrap.test.ts`、新增 `update-background-scan.test.ts`（ready 门控、quit abort、重复调用单飞、同大小+mtime 篡改、日志可见）、`ipc` update 包装测试。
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
4. **事件派发移出 apply 同步栈（保持 schema/顺序/旧默认）**：
   - `applyDeltaPageForCoordinator(accountKey, input)` 增加 `input.deferEvents?: boolean`（默认 false 保持旧直接调用同步发射，兼容 `radar-p1-4-annotations-main.test.ts:1019`）；返回值增加可选 `events?: Array<Omit<RadarCacheChangedEvent,'type'>>`（仅 `deferEvents:true` 时返回且不内部发射）。
   - `RadarSyncCoordinator.drain`（`radar-sync-coordinator.ts:574-583`）调用时传 `deferEvents:true`；然后 `await emitPageEvents(accountKey, epoch, applied.events)`：
     - 按顺序、每批 ≤20 条通过 `setImmediate`/microtask 让出后逐条 `lifecycle.emitCacheChanged(event)`；每批前检查 `this.currentEpoch`/`this.lastEpochByAccount.get(accountKey)`/account 仍匹配（`isCurrent(ctx)`）；若 epoch/account 变化丢弃剩余旧事件（既有 account-changed 会清 UI；避免旧账号事件污染新账号）。
     - 正常未切换时事件字段、类型、顺序与旧实现逐条一致（测试用收集 listener 断言序列）。
     - 事件派发失败（listener 抛错）由 `emitCacheChanged` 现有 try/catch 隔离，不影响同步结果。
   - 在任何新增 `await yield`（页间、事件批、worker 边界）之后，继续下一页/提交前必须重新检查 `ctx.isCurrent()`；若已 aborted 返回 `abortedResult` 而非继续提交/发事件（`drain` 内 `isCurrent` 检查补全）。
5. **清单位置**：页间在 `drain` 循环已有 `await request` 让出；在其后显式加 `await yieldToMain()`（仅 coordinator 测试可注入 scheduler/yield）并 `if (!ctx.isCurrent()) return aborted`；单页内事务不再内嵌 await/不拆事务。
6. **硬阈值不达标处理（闭合 B9 分支）**：若 T0 100 条单页 >50 ms，不得放宽阈值或仅靠页间让出；必须在该提交内继续优化并复测：预 prepare/批量语句/减少 per-item 查询/必要时把事件分片外移（已做）；如仍超阈值，设计升级为“页内拆成 staging 小批量事务 + generation 校验”，但需重新评审数据原子性，当前 v2 不默认开启。验收文档中禁止写“或记录目标”。

#### 语义不回归证明
- **同步协议/原子性**：items/removed/token 提交仍在同页单事务；generation 校验、`hasMore` 不提前提交、`token_invalid` 清缓存重建、403/401/backoff/retry、`whenAttachmentCleanupsSettled` 顺序不变；removed/tombstone/revision/generation 决策在事务内。
- **事件契约**：`radar-cache-changed` 事件字段/类型/顺序不变（默认调用同步；coordinator 延迟但正常路径逐条同序）；epoch/account 切换后不向新账号渲染旧账号事件（比旧实现更严格，符合账号隔离）。
- **定时语义**：默认 `startPeriodicTimer()` 首拍/间隔保持 300_000；生产首拍偏移确定性且不联网；retry timers 语义不变（30s/120s/600s）。
- **失败/清理**：事件派发不改变 apply 结果/诊断/附件清理调度；`isCurrent` 后 abort 返回既有 abortedResult；不产生新事件类型/不丢正常事件。

#### 否定式断言（封闭、无析取）
1. **T0 基线 + 合成 100 条单页**：`applyDeltaPageForCoordinator`（含纯计算外提后的同步事务 + 事件派发路径测法：deferEvents 下事件异步不计入同步块；同时测默认同步调用含事件总同步块）最大主线程同步块 **<50 ms**（硬阈值，失败阻断合入，不能只记录）；删掉外提/预 prepare/事件延迟若超阈值则失败。
2. **1000 条总 delta（10 页）**：通过 coordinator 注入 fake scheduler/collector 跑完，event-loop max lag **<100 ms**；每页间/事件批次 `isCurrent` 检查（在注入 abort/account switch 测试中，切换后剩余事件不发射、后续不提交 token）——删掉检查会失败。
3. **生产装配首拍偏移**：注入 fake scheduler 断言 runtime 创建时首 timeout ∈ 确定性偏移范围且 ≠ 平台 300s 同点；默认直接 `startPeriodicTimer()` 测试仍断言首 timeout=300_000；删掉偏移/默认保护会失败。
4. **协议回归**：`radar-p1-1b-sync-coordinator.test.ts`、`radar-p1-1b-p1-3-sync-write.test.ts`、`radar-p1-2-read-path-archive.test.ts`、`radar-p1-1b-read-forbidden-etag-retry.test.ts`、`radar-p1-5-attachment-cache.test.ts`、`radar-p1-4-annotations-main.test.ts` 全绿；syncToken/generation/removed/tombstone/事件顺序断言不变。
5. **DB 决策未外提**：构造两个请求竞争同 tender revision/tombstone 的测试：revision 比较/WHERE/生成检查仍在事务内，最终落库与旧实现一致；若把 tombstone/revision 查询移到事务外会被并发测试钉死。

#### 测试计划与目标
- 单测/基准：新增 `radar-sync-apply-perf.test.ts`（100/1000 条计时 + 硬阈值 + 事件顺序/abort 测试）、`radar-sync-coordinator.test.ts` 扩展（首拍偏移/默认/事件 defer/isCurrent）、全量 radar 系列测试。
- 真机/加速：15 分钟运行或注入短周期 mock 平台：`radar_sync_page` 诊断日志 P95 applyMs <50ms（新增日志记录 applyMs/items/removed/pages，无敏感 payload），无 300s 对齐尖峰。
- 回滚/风险：中（协议敏感）；首版不拆事务，纯计算外提+预 prepare+事件 defer 受测试约束；若不达标升级需单独评审；回滚移除偏移/defer 只恢复旧同步栈，不改 DB。

---

## 5. P1 批次详细设计（P1-1..P1-5）

### P1-1 主进程启动包与安装体积瘦身（闭合 B10 + 非阻塞 #6）

#### 根因复述
- `app.asar` 226 MB（解包 288.5 MB / 15,730 文件）、`app.asar.unpacked` 68 MB；主进程 `dist-electron/main/index.js` 17.00 MB；`pi-runtime/utility-entry.js` 与 `fork-entry.js` 各 15.56 MB 近重复（差异仅 transport：`utility-entry.ts:10` `process.parentPort`/`MessageEvent.data` vs `fork-entry.ts:10` `process.send`）；asar 内多平台 `better-sqlite3/prebuilds` 16.11 MB、`sqlite3.c` 9.78 MB、`pdfjs-dist` source maps ~15 MB（需实测）；`build-main.mjs:43-75` 当前单入口 `bundle+outfile` 无 `splitting/outdir`，本地动态 import 不会产生独立 chunk（B10）。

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
       产出 `dist-electron/main/index.js`（仍匹配 package.json `main`）与 `dist-electron/main/chunks/*.js`；`electron-builder is files: ['dist-electron/**']` 已覆盖 chunk；动态 import 本地模块才真正拆 chunk；不加新 external（`docx/xlsx/mammoth` 等仍可被 esbuild 打进各自 chunk，首次使用时加载）；如未来要 externalize npm 包，必须在 packaged `app.asar` 环境逐个验证 ESM 动态 import/worker/字体资源路径并写测试。
     - `preload` 保持 `format:'cjs'`、`outfile:'dist-electron/preload/index.cjs'` 单文件不动。
     - `metafile` 写到 `dist-electron/meta.json` 或测试输出；新增 bundle 报告脚本/测试解析 metafile，列出初始加载模块大小、chunks。
     - `pi-runtime` 单入口：新增 `apps/desktop/electron/pi-runtime/entry.ts` 统一 transport：
       ```ts
       const parentPort = (process as any).parentPort;
       const transport = parentPort
         ? { postMessage: (e) => parentPort.postMessage(e), onMessage: (cb) => { const l=(ev)=>cb(ev?.data); parentPort.on('message', l); return ()=>parentPort.removeListener('message', l); } }
         : { postMessage: (e) => process.send?.(e), onMessage: (cb) => { const l=(e)=>cb(e); process.on('message', l); return ()=>process.removeListener('message', l); } };
       const host = await createPiSdkSessionHost({ transport }); createPiRuntime({ host, transport });
       ```
       处理 utility `MessageEvent.data` 与 fork 直接 message（`transports.ts` main 侧不变）；`build-main.mjs` 只打 `dist-electron/pi-runtime/entry.js`（不再打 utility-entry/fork-entry 两份大 bundle；若需兼容旧路径可保留极薄 re-export 文件但内容不重复，目标 pi-runtime 总大小 ≤18 MB）。同步更新 `runtime.ts:249-253 resolvePiRuntimeEntry` 指向 `entry.js`（dev/prod 兼容）；更新 `smoke-pi-runtime-bundle.mjs` 测试同一 entry 的 fork 与 utility 两模式（mock `process.parentPort` 的 MessageEvent 形状）；更新引用旧路径的测试/脚本。
     - `build-main` 中本地重模块动态 import（P1-2 配合）：确认 metafile 中对应 chunk 独立、首屏入口不包含它们；如不产生 chunk 则测试失败。
2. **打包裁剪（同时处理 asar 与 unpacked，非阻塞 #6）**：
   - 新增 `apps/desktop/scripts/prune-packaged-artifacts.mjs`，在 `electron-builder.config.mjs` 的 `afterPack`/ `beforePack` 接入；策略：
     - 盘点并同时裁剪 `resources/app.asar` 与 `resources/app.asar.unpacked`（electron-builder 可能自动 unpack native `.node`；避免只删 asar 留下 unpacked 重复副本导致不达标）；
     - 删除 `*.map` source maps（保留许可证/README）；删除 `node_modules/better-sqlite3/deps/**`、非当前目标平台 `prebuilds/*`（保留当前平台/arch，如 Windows x64 `win32-x64.node`，Linux CI 打包保留对应平台；按构建目标 `process.platform/arch` 判断）；检查 `app.asar.unpacked` 中多平台/重复 native；
     - 保留全部 `LICENSE*`/`NOTICE*`、必要 `.wasm`/字体/`icudtl.dat`/`skia.node`（canvas 是否可裁需 P1-5 使用矩阵证明，不在 P1-1 盲删）；
     - 若重打包 asar：用仓库 dev 依赖 `@electron/asar`（已存在 `@electron/asar@3.4.1`）或 electron-builder 文件排除/`asarUnpack` 控制，保留 `asarUnpack` 列表与 ESM external 解析路径；裁剪脚本需在临时 staging/打包产物上运行并断言结果，不破坏源 `node_modules`；
   - 新增打包后断言脚本/测试：asar/unpacked 无 `*.map`/无 linux/darwin/linuxmusl/win-arm64 prebuild/无 `sqlite3.c`；存在 win32-x64 `better_sqlite3.node`、licenses、必要 runtime 文件；`app.asar` ≤190 MB（基线 226 MB，减少 ≥40 MB）；文件数下降；`pi-runtime` 产物 ≤18 MB。
   - 打包后 smoke：在安装包/解压产物中启动主进程并执行 `require('better-sqlite3')` 打开临时 DB、加载 PDF/DOCX/XLSX/合同导出/pi-runtime fork+utility、读取 `agents/*`/fonts；`check-renderer-bundle.mjs` 继续通过；licenses 检查。
3. **`electron-builder.config.mjs`**：保持 `files`/`extraResources`/`asar`/`nsis`/`publish` 语义；按需增加 afterPack 脚本路径；保留 `dist-electron/**` 包含 chunks；不改变 appId/NSIS/watchdog。

#### 语义不回归证明
- **构建正确性**：`dist-electron/main/index.js` 可被 Electron 以 ESM 加载，chunk 相对解析在 `app.asar` 内有效；`preload` 仍 CJS；`pdfjs-dist` external 在 asar 中可解析（packaged smoke 证明）；pi-runtime 两种 transport 均工作，MessageEvent.data/direct message 兼容；`resolvePiRuntimeEntry` dev/prod 路径正确。
- **运行时依赖**：Windows x64 better-sqlite3 预编译可用；所有功能依赖/字体/wasm/licenses 保留；无功能删减（canvas/canvas 数据等不在无证据时删除）。
- **构建闸门**：renderer `check-renderer-bundle.mjs`（禁 `better-sqlite3`/`node:*`/`electron`/`__vite-browser-external`）仍通过；主进程 chunk 不包含 renderer 约束问题。
- **打包产物/更新**：app-update.yml/latest.yml/blockmap 生成逻辑不变；安装/卸载路径不变。

#### 否定式断言
1. **构建侧 chunk 否证**：对拆分后的本地动态 import 模块，esbuild metafile 必须显示为独立 chunk 且不在主 `index.js` 初始加载模块集合；若仍内联进 `index.js` 测试失败（直接钉死 B10）。`preload/index.cjs` 仍单文件 CJS。
2. **包体**：打包产物断言无 `*.map`、无非 win32-x64 prebuild、无 `better-sqlite3/deps`；`app.asar` ≤190 MB 且相对基线减少 ≥40 MB；pi-runtime 目录总 `.js` ≤18 MB；删掉裁剪/pi-runtime 去重会失败。
3. **打包 smoke**：解压/安装后的应用主进程 `require('better-sqlite3')` 成功并可读写；pi-runtime 同一 entry 的 fork/utility 模式 smoke 均通过；`smoke:pi-runtime` 更新后通过；缺任意必需文件测试失败。
4. **licenses/资源**：licenses/NOTICE/fonts/icudtl.dat 等保留清单存在；删掉保留项失败。
5. **external 解析**：package asar 中 `pdfjs-dist` 动态 import/worker 可用；若未验证就改 external 则 packaged smoke 失败。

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
- 构建按需：依赖 P1-1 的 `splitting:true/outdir/metafile`；把确认非启动必需的域内处理模块（导出/合同 DOCX 编译等，按 metafile 实测）改为 handler 内 `await import()`，首次加载失败保留原有错误返回语义。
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
   - `ContractAgentSurface` 在两个旧分支（`!modern`、`legacySession`）渲染懒加载包装，加载中显示原有风格 loading fallback；加载失败 ErrorBoundary 呈现原有错误布局（不白屏）；旧会话功能不变。
   - `test/contract-surface.test.tsx`：因 `ContractSurface` 首次渲染为 Suspense fallback，更新测试对 `ContractSurface` 用 `await waitFor`/`findBy` 等待 legacy 内容；保留全部断言（风险/确认/导出/状态动作等）；新增懒加载加载中/失败兜底测试。其他旧会话夹具（`contract-ui-regression.test.tsx` 等）同样等待异步加载，功能不变。
   - 验收：`build:renderer` metafile/asset 分析显示主 `agents/contract-review/surface/index` chunk 不包含 `LegacySurface.tsx` 模块/其大依赖（如 `report-docx.js` 等），只在独立 lazy chunk；`research notes`。
2. **researchSandbox 清理（证据驱动）**：
   - 引用图确认（`rg researchSandbox`：仅 `runtime.ts:172,680` + 测试断言不调用）；从 `RuntimeSecurity` 接口移除 `researchSandbox`，从 `runtime.ts` Windows 装配移除 `createWindowsSandboxAdapter(...)` 构造（保留 `security/windows-sandbox.ts` 文件与其单测作为研究代码/可单测模块；不再在生产装配创建对象/闭包）；更新类型/测试桩/typecheck。
   - `legacy-shell-retirement.test.ts` 保持/加强：不引用 `researchSandbox.run/probe`，权限/readiness 仍不依赖 AppContainer；同步适配 P0-3 的动态就绪断言。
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

### P1-4 审计维护/归档/备份/脱敏回填改为分片空闲任务（闭合 B8 + 非阻塞 #8）

#### 根因复述
- `scheduleAuditMaintenance`（`index.ts:104-131`）启动后 8 s 同步 `audit.compactReadHistory()`（78k 读事件折叠）与 `audit.archive()`（行搬迁+归档 DB 写入）；`AuditStore.archive()`（`audit.ts:823-892`）用 `INSERT INTO audit`（主键 id）且只在全部写完后删主库，已有“部分归档成功/崩溃后重试主键冲突”的潜在缺陷，v1 分片进一步放大（B8）；`ErrorStore.redactTexts` 全表重写；`ChatSessionStore.privacyDelete` 全表重写+VACUUM；`MemoryService` 同步 IO；`consolidation.ts` O(n²) `findSimilarPairs`；`KnowledgeScrubber.sweep` 206 文件整读解析。

#### 具体改动点（before → after）
1. **协作式调度器**：`apps/desktop/electron/main/maintenance/scheduler.ts`（或 `util/cooperative.ts`）：`yieldToMain=() => new Promise(r=>setImmediate(r))`、`forEachChunked(items, batchSize, fn)`、`runIdleTask(name, fn, {deadlineMs})`；任务串行/低优先级、记录 `start/end/batch` 日志；首屏后（窗口 ready）调度；`before-quit` 可取消/让路（不阻塞退出）；输出结果 msg 保留 `audit history coalesced`/`audit archived`/`workspace backups pruned`。
2. **审计归档幂等重试（B8 闭合）**：
   - 归档写入 SQL 改为幂等：`INSERT INTO audit (...columns...) VALUES (...) ON CONFLICT(id) DO UPDATE SET ...`（或 `INSERT OR REPLACE`；必须保留所有列/语义，id 主键冲突时以当前主库行覆盖，防止旧半份归档内容不一致）；`AuditStore.INSERT_SQL` 新增专用 `ARCHIVE_UPSERT_SQL`，不改在线 append `INSERT_SQL` 语义。
   - 写归档库阶段：按行分片事务（每批 ≤200 行）+ 每批 `await yieldToMain()`（归档库独立连接；不跨 await 持有主库事务）；`archive` 按归档库路径加**进程内单写者异步锁**（同一路径并发归档重入等待或返回已有结果），SQLite `busy_timeout` 适当设置；失败抛错但保留已写归档库（幂等 upsert 允许重试）。
   - 全部归档文件写完后、删主库前：逐月校验归档库中本批 doomed 的全部 id 存在（分块查询 `SELECT id FROM audit WHERE id IN (...)` 或按 rowid）；确认全部存在后才执行主库删除（一个短事务 `DELETE FROM audit WHERE id IN (SELECT id FROM audit_doomed)`，同旧实现）；失败注入：写一半抛错 → 主库完整未删 → 重试 upsert 无 `SQLITE_CONSTRAINT` → 归档每个 id 恰好一份 → 删除主库 → 写 `audit.archived` 审计。
   - 不改变 §7.9 保留策略/归档库 schema/归档审计/`AUDIT_RETENTION=off`；VACUUM 不在归档内。
3. **`compactReadHistory` 失败恢复设计（非阻塞 #8）**：
   - T0 先测 78k/50k 行单事务耗时；若单事务最大阻塞 ≤100 ms 且无长时间锁，可保持单事务（但需记录基线）；>100 ms 时采用**按日分片 + 持久进度/幂等**方案（替代“临时表分片提交”模糊表述）：
     - 新增内部表 `audit_coalesce_progress(day TEXT PRIMARY KEY, state TEXT NOT NULL, updated_at INTEGER)`（旧库/归档库忽略未知表，schema 兼容）；`audit_coalesce_stage(day, dedupe_key TEXT, ...聚合字段, PRIMARY KEY(day,dedupe_key))`；
     - 阶段 A：按本地日枚举需要聚合的 action 行；每天一个短事务将当天聚合结果写入 stage + 标记 progress(day,'staged')；跨天 `await yieldToMain()`；崩溃重试时 `INSERT OR REPLACE`/跳过已 staged 的日（幂等）。
     - 阶段 B：每天一个短事务：按 stage 插入聚合行（使用确定性 id，如 `coalesce-v1-<sha256(day|session|action|resource).slice(0,32)>`，`INSERT ... ON CONFLICT(id) DO UPDATE`/`OR IGNORE` 防重）+ 删除当天对应原始聚合 action 行 + progress(day,'done')；跨天让出；崩溃后已完成日跳过，未完成日重试；最终写 `audit.coalesced` 审计并标记迁移完成（幂等：检查/写 `audit_migrations`）。
     - 数据一致性：原始行在阶段 B 事务内先插入聚合行再删原始行，不丢事件；中断状态语义等价于“部分日已聚合/部分未聚合”，查询仍正确；测试模拟每阶段后中断重试，最终总行数/聚合 eventCount/firstTs/事件覆盖等价，未迁移原始行不丢。
4. **`ErrorStore`/`ChatSessionStore`**：
   - **ErrorStore 保持同步 + pending/读实时脱敏**（B3；删除 v1 异步 per-row UPDATE 计划）；`redactTexts` 仅在模式变化或 pending 时执行；`redactTexts` 的 `secure_delete` 重写/VACUUM 流程保留；不新增第二套删除 journal。
   - `ChatSessionStore.privacyDelete` 保持同步 + `MemoryService` 既有 pending journal 阻断（`memory/service.ts:150-219`）；不提前解除阻断、不重复造 journal；仅在 freelist=0 时可跳过 VACUUM（如现有逻辑优化，保持安全）；不加 per-row 异步。
5. **`IdleConsolidator.findSimilarPairs`**：
   - 按 `scope + file_ref` 分组后再两两比较；使用**必要条件预过滤**（不发生漏检）：例如 `|len(a)-len(b)| / max(len) <= 1-0.85`（trigram 相似度上限不超过长度比）或长度差上界；具体阈值须数学上为 `trigramSimilarity>=0.85` 的必要条件（实现前后用穷举随机/边界测试验证：任何旧算法判 >=0.85 的 pair 新算法必须保留）；保持原扫描顺序/配对去重/PHASE_LIMIT 选择（先按组间出现顺序、组内原顺序），“输出顺序等价测试”用多组夹具比较新旧 pairs 序列完全一致；两两循环内 `await yieldToMain` 仅在大组时（不能改变结果），或先保持主线程时间受限于更小候选集并测 lag <100ms。
6. **`KnowledgeScrubber.sweep`**：保持逐文件异步读；调度到首屏后空闲任务（P0-B/P1-4 scheduler）；文件间 `await yieldToMain()`；保留 `scanned/scrubbed/failed` 结果与 failure 写 error-store、返回 failure 列表；取消安全（不写半文件，使用既有 atomic/in-place 逻辑）；不并发抢占磁盘。
7. **`MemoryService` 真相源/privacy journal 完整性（不变量补充）**：`synchronize` 合并/批量提交不得减少 `recoverTruthBatch`/lstat/fsync/回读/隐私 journal 检查；批次边界合并 `synchronize` 需保留失败 journal 重试与读阻断；`privacyDeletePending`/`privacyJournalFailure` 语义不变。

#### 语义不回归证明
- **审计完整性/不可变**：归档幂等 upsert 不丢/不重；全部归档成功后校验再删主库；中断/重试结果每个 id 一份；审计事件/哈希链/`audit.archived` 不变；`compactReadHistory` 输出行数/聚合字段/payload 文案/eventCount/firstTs 与旧一致；原始事件不丢；`SPARKII_AUDIT_RETENTION=off` 跳过策略不变。
- **隐私 fail-closed**：Audit/Error/Logger 读路径实时脱敏；pending/journal 未清前不回填完成、归档阻断；隐私删除同步/既有 journal 阻断不变；ErrorStore 同步 + 读路径双保险；ChatSessionStore 不另造阻断。
- **一致性/重入**：归档单写者锁防止并发写同归档库；分片仅让出同连接/独立归档连接，不跨 await 持主库事务；失败注入保留可重试状态。
- **记忆/知识**：consolidation 候选对是旧算法结果的超集（必要时断言每个旧 pair 在新算法中且顺序一致）；KnowledgeScrubber 只剥知识正文，失败清单/error-store 不变；MemoryService truth/privacy journal 不变。

#### 否定式断言
1. **归档失败注入**：写一半抛错 → 主库行数/hash 完整、无删除；重试成功且归档库每个 id 恰好一行、无 `SQLITE_CONSTRAINT`；删掉 upsert/校验/单写者锁测试失败（B8 直接闭合）。
2. **维护阻塞硬阈值**：合成 50,000 行 audit DB 跑 `compactReadHistory`（按日分片路径）与 `archive`：主线程单次 event-loop lag **<100 ms**（记录基线/后值，硬门槛不达标阻断）；删掉 yield/分片会失败。
3. **compactReadHistory 中断重试**：在阶段 A/B 每日后模拟崩溃，重试后最终聚合行数/eventCount/firstTs 与无中断运行一致、原始已聚合行不重复/不丢失；删掉 progress/幂等键测试失败。
4. **Audit/Error 读脱敏**：pending/journal 未完成时 `audit.query/exportJsonl`、`errors.list/listPage/listReadOnly/诊断` 均不含已登记明文；`archive` 在 audit pending 时拒绝；删掉任一读脱敏/归档阻断失败。
5. **consolidation 等价**：随机 + 边界（长度差、中文/emoji/空白、多组）夹具：旧算法输出的 pair 序列与新实现完全一致（或旧 pair 全被包含且顺序同；以现有测试期望为准）；预过滤不能漏掉任何 `similarity>=0.85` 的对；删掉等价测试失败。
6. **KnowledgeScrubber**：206 文件副本扫描期间 event-loop lag <100 ms（或按 H5 基线），结果 `scanned/scrubbed/failed` 与旧一致、失败写 error-store；删掉空闲调度/失败路径失败。
7. **隐私 journal 完整性**：`memory-r8-regression`/`memory-audit-regression`/`memory-truth-batch` 等全绿；删除/隐私阻断不提前解除。

#### 测试计划与目标
- 单测：`packages/approval/test/audit.test.ts`、`audit-migration.test.ts`、`audit-paging.test.ts`、新增 `audit-archive-idempotency.test.ts`、`audit-coalesce-resume.test.ts`、`maintenance-cooperative.test.ts`、`memory-consolidation.test.ts`、`knowledge-scrub.test.ts`、`session-errors-scrub.test.ts`、`memory-r8-regression.test.ts`。
- 基准：50k audit archive/compact max event-loop lag <100 ms；归档重试无约束错误；consolidation 10k 行 <100 ms；knowledge scrub 206 文件后台。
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
| 启动/首屏/设置 | P0-3、P0-4、P0-1、P0-2 | 窗口更早可见（启动页 ≤3s）；runtime/更新扫描后台；文档解析状态显示按需准备；设置更新/文档解析 IPC 等待 ready 后返回同结构 | 隔离冷/热启动、`boot-splash`、设置 IPC tests；诊断 runtime 缓存值准确 |
| 日志写入/导出/诊断 | P0-1、P0-5、P0-7 | 当前段/多段轮转；JSONL 格式不变；导出最多 4MB 合法截断；旧日志升级迁移一次；隐私操作覆盖所有段 | `logger.test.ts`/`logger-journal.test.ts`、跨段/失败注入/导出测试、live-verify 脚本适配 |
| 隐私删除/记忆/会话 | P0-7、P0-2、P0-5、P1-4 | pending/journal + 实时脱敏 + 同步删除阻断；ErrorStore 读路径也实时脱敏；多段/崩溃恢复 | `privacy-redactions.test.ts`、`memory-r8-regression.test.ts`、`memory-audit-regression.test.ts`、`memory-service.test.ts`、`session-errors-scrub.test.ts`、`scrub-journal-recovery.test.ts`、`error-store-redaction.test.ts` |
| 更新（检查/下载/安装/保留/审计链） | P0-4、P0-2、P1-1/P1-2 | 语义不变；每启动后台完整校验；无 size/mtime 安全缓存；ready 门控所有 update IPC；安装前无条件重验；当前版本 pending 保留；退出中止扫描 | `update/*.test.ts`、`update-background-scan.test.ts`、`install-startup-verify.test.ts`、`update-state-mirror.test.ts`、同大小+mtime 篡改测试、quit-abort |
| 平台登录/LLM 网关 | P0-2、P0-7、P1-2 | 请求频率/状态机/错误码不变；同 Key 不重复日志/审计/DPAPI；registered 与 persisted 状态分离失败可重试；owner/key 代际隔离不变；平台 Key 不进日志 | `platform-session.test.ts`、`platform-llm.test.ts`、`platform-llm-runtime.test.ts`、`on-secret-idempotency.test.ts`、`platform-llm-key-persist-retry.test.ts`、换号/登出 E2E |
| 雷达同步/缓存/附件 | P0-6、P1-2 | 协议/原子性/token/generation/403/401/retry/保留事件语义不变；首拍偏移；纯字段规范化外提，DB 决策在事务内；事件 defer 默认兼容旧调用、coordinator 延迟且 schema/顺序/epoch 检查 | 全 radar 系列测试、`radar-sync-apply-perf.test.ts`、100 条单页 <50ms/1000 条 max lag<100ms、事件顺序/abort 测试 |
| 合同审核/旧合同会话/法规库 | P1-2、P1-3、P0-7、P1-4 | LegacySurface 仅懒加载保留；`ContractSurface` named export 保留；旧会话/导出/确认/重新审核功能不变（测试等待 Suspense）；合同 IPC/法规库不变 | `contract-surface.test.tsx`（等待异步）、`contract-ui-regression.test.tsx`、`contract-*`、contract eval、metafile chunk 断言 |
| 标书写作/表格/图表导出 | P1-1、P1-2、P1-5 | 功能/格式不变；chunk 化/裁剪保留运行时依赖/字体/licenses；主进程动态 chunk 在 asar 验证 | `bid-writing-surface.test.tsx`、表模型/导出/图 tests、packaged smoke |
| 文档解析/OCR/PDF 预览 | P0-3、P1-1/P1-2 | 启动不再 eager；首次按需 `ensureDocumentParse` 单飞/失败清理/并发安全；错误码/OCR/进度不变；设置页显示准备状态；不向未解压 models 写 optional | `document-read`/`document-parse-supervisor`/preview tests、`document-parse-singleflight.test.ts`、`scan-pdf-prefix-privacy.test.tsx`、隔离首启 |
| 权限/process.exec/沙箱 | P0-3、P1-3 | runtime 未就绪拒绝 process.exec（`SHELL_DISABLED`）；解压后同进程 `allowShellExecution` 动态变为可用；移除 researchSandbox 构造不影响 hostShell/权限判定 | `runtime-dynamic-shell-ready.test.ts`、`legacy-shell-retirement.test.ts`（更新动态断言）、`runtime-assemble.test.ts`、security/approval tests |
| 技能发现/配置/模型配置 | P1-1/P1-2/P1-5、P0-2 | 模型配置最终内容一致（无变化可跳过写）；技能/配置加载路径格式不变；`tools` 先复制使 Pi PATH 更早可用 | config/skill-library/profile tests、`pi-model-config` tests、平台模型加载测试 |
| 审计/错误中心 | P0-2、P0-7、P1-4、P1-2 | 表结构/归档 schema/保留/审计链/错误聚合字段不变；重复登记跳过只限于无新变化且无 pending；归档幂等/单写者/失败重试；Error 读实时脱敏 | `audit*.test.ts`、`error-store-redaction.test.ts`、`audit-archive-idempotency.test.ts`、`audit-coalesce-resume.test.ts`、`problem-identity` tests |
| 安装包/发布/自动更新产物 | P1-1、P0-4 | 裁剪保留 native/licenses/字体/wasm；最新清单生成逻辑不变；安装/升级链路 smoke | `pnpm dist`、产物断言、packaged smoke、`create-release-manifest`、升级/回滚 E2E |
| 启动页期间退出/导航/沙箱 | P0-3 | splash 无 preload API/node；导航守卫在应用页前安装；退出中止 provisioning 子进程并保留可重试目录；不白屏 | `boot-splash` 集成测试、dev/生产路径测试、退出清理 spy、导航守卫测试 |

---

## 7. 架构不变量清单（实施/审核逐条核对）

- **I1 隐私 fail-closed（输出安全）**：任何日志/导出/审计/错误中心/会话/记忆/诊断输出不得含已登记明文；读路径实时 snapshot 脱敏；pending/journal 未清不得放行未脱敏数据。
- **I2 跨物理行 secret**：登记/匹配保留 `\r\n|\r|\n` 分片及 JSON 转义变体；统一 golden 夹具覆盖中文/emoji/CRLF/JSON 转义/损坏行。
- **I3 登记表损坏 fail-closed**：`privacy-redactions.json`/audit/error registry/初始化标记非法、缺失、symlink/junction、硬链接、非普通文件时继续拒绝（抛错/`blocked`/write-block），不得静默当空登记。
- **I4 隐私删除/回填持久化语义**：所有 store 使用持久 journal/完成标记；登记前写 journal、回填+校验成功后清；任何失败/崩溃保留 pending 并阻断跳过/归档；日志多段覆盖 secret 与 sessionId（哈希匹配）删除；不提前解除阻断/不谎报成功。
- **I5 平台 Key/账号代际绑定**：平台 Key 只存 keyring/内存，不落日志/settings/models.json；`platform.llmKeyOwner`/账号代际校验、换号/登出/失效清理与旧 Key 阻断不变；`tokenSource`/session/api_key 协议不变；`registered*` 与 `persisted*` 分离，失败可重试。
- **I6 平台/登录票安全**：平台 ticket 不出 Main、不写日志/不跨 IPC；`platform-session` 401/112/403/115/321/bootstrap/LLM/法规库契约不变。
- **I7 更新验签/防降级**：签名/公钥/序列号/nonce/expiresAt/version 下限、STATE_TAMPERED、`update-state.json` MAC/格式/镜像、审计链不变；**不得用本地可伪造 size/mtime 缓存跳过 SHA-512**；安装前 `runInstallTransaction` 无条件 `verifyArtifactBytes`。
- **I8 更新保留与安装事务**：`pending/<currentVersion>` 恢复介质保留（`installer.ts:1369-1370`）、哨兵/结果/shutdown/快照/回滚/watchdog/NSIS 参数不变；新增 sidecar/journal 不得触发 STATE_TAMPERED；后台扫描 abort 不写半状态/不误删包。
- **I9 IPC 契约冻结**：169 个 channel（含多行 `ipc.ts:6020` parseDocumentPreview）名、`preload/api.ts`、入参/返回/错误码不变；拆分不重复/不漏注册；单例状态共享；update IPC 经 `whenReady` 仅延迟不改结构。
- **I10 数据格式与迁移兼容**：`settings.json`、`privacy-redactions.json`（键集合不变）、`audit.db`/`sessions.db`/`errors.db`/`memory.db`/`radar-lifecycle.db`、`update-state.json`、审计链、旧 registry 格式可读/可迁移；sidecar journal/state 不破坏旧读取路径；`audit.db.privacy-redactions.json` 旧格式（无 physicalNewline）默认兼容。
- **I11 审计不可变/保留/重试**：90 天/5 万行、归档先全写成功并校验再删主库、归档 upsert 幂等、失败不删/不重、单写者锁、`audit.archived`/`audit.coalesced` 保留、VACUUM 不在热路径/读取路径无条件执行；`compactReadHistory` 中断重试幂等且原始事件不丢。
- **I12 权限/沙箱与进程执行**：`platformReadyFor` 能力判定、hostShell Job Object 边界、路径围栏/受保护根、审批/任务租约/沙箱语义不变；runtime 未就绪 `process.exec` 仍拒绝（`SHELL_DISABLED`），解压后同进程动态可用（`allowShellExecution` 谓词 + live `hostShellReport`）；不依赖 AppContainer/researchSandbox；`security/windows-sandbox.ts` 研究模块保留。
- **I13 Renderer 白屏闸门**：`check-renderer-bundle.mjs` 通过（renderer 无 `better-sqlite3`/`node:*`/`electron`/`__vite-browser-external`）；LegacySurface 懒加载 ErrorBoundary/Suspense 防白屏；主进程 chunk 不泄漏 Node/密钥逻辑到 renderer。
- **I14 构建/打包完整性**：保留 Windows x64 `better_sqlite3.node`、必要 wasm/字体/`icudtl.dat`/licenses；同时检查 asar 与 asar.unpacked；不删运行时必需文件；appId/NSIS/签名/watchdog 语义不变；`smoke:pi-runtime` 两 transport 通过。
- **I15 平台业务契约**：雷达 delta/token/generation/事件 schema/顺序、合同配置/法规库/审核/导出、标书写作/表格/图导出、技能发现/profile 配置、记忆确认/提案/提炼语义不变。
- **I16 主线程响应**：新增周期/维护/回填/扫描任务主线程同步块硬上限 <100 ms（关键路径 <50 ms）；长任务分片/让出/worker；允许 `await` 前必须检查竞态/`isCurrent`。
- **I17 幂等与零额外工作**：同 Key/同登记文本/已清理日志/未变 pending 重复触发零写盘、零全表扫描、零重复 SHA-512、零重复解压/哈希（否定式测试钉住）。
- **I18 日志轮转安全**：隐私操作/导出/崩溃恢复覆盖全部保留段；轮转不丢当前行、不删未脱敏/journal 未清段、不破 JSONL；导出有界（≤4 MB + JSONL 截断行）；轮转/写失败可见不静默。
- **I19 脱敏持久化完成标记/迁移（B1/B2）**：每个 store 的 pending journal/完成标记先写后清、指纹匹配才可跳过；旧版本/旧数据目录无标记按一次全量回填；`AuditStore` registry 文件与 DB 表并集校验；归档在未完成时阻断。
- **I20 运行时/文档解析 provisioning 完整性（B6/非阻塞 #1）**：checksum/layout/7z 参数/错误码不变；`ensureDocumentParse` 单飞失败清 rejected、不缓存失败、不删用户 optional models、未就绪不写 models；启动页/退出清理/导航/沙箱隔离；`runtime/tools` 独立先复制；诊断 runtime 缓存不谎报 ready。
- **I21 归档/维护重试幂等与单写者（B8/非阻塞 #8）**：归档 upsert 幂等、全量校验后删主库、按路径单写者锁；`compactReadHistory` 使用可恢复进度（如需分片）且中断重试无重复/无丢失；不跨 await 持有 SQLite 事务。
- **I22 主进程动态 chunk/external 解析（B10）**：主进程 `splitting+outdir+metafile` 才允许本地动态 chunk；external 列表只在 packaged asar 验证后扩展；`preload` 保持 CJS；`dist-electron/**` 包含 chunk；LegacySurface 仅 lazy chunk；迁移兼容路径（legacy key/external-services/update-state/旧合同会话）保留。
- **I23 MemoryService truth-source/privacy journal 完整性（非阻塞 #8）**：`recoverTruthBatch`/truth-path lstat/fsync/回读/隐私 journal/读阻断/删除完成后释放语义不因 P1-4 的批次合并或同步优化而回归；不得在日志/审计/会话清理完成前解除阻断。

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
| 同 Key 幂等（真实 743 KB 日志 + 29,738 行 audit + errors 副本） | 第 2–10 次刷新：store 入口各 **<10 ms**；日志旧前缀字节/inode 不变、仅追加预期 `platform_request`/`platform_llm_config_loaded` 行、无 `.redact.tmp`/rewrite；Audit/Error 无全表扫描/无 VACUUM（SQL/文件 mtime spy）；DPAPI `secrets.set` 首次 KEY+OWNER 共 **2 次**，后续 **0 次** |
| 首次新 secret / 迁移 | 743 KB 日志新 secret 全段脱敏 **≤1 s**；旧版本无 marker 迁移一次性 **≤2 s**（后台/受控批量）；29,738 行 audit 新模式回填主线程单次阻塞 **≤100 ms**（协作式）；无明文残留（raw 文件搜索） |
| 启动日志清理 | 已迁移 743 KB 日志 `redactMemoryPromptLogs` **<50 ms** 且 mtime/inode/hash 不变；带真实日志副本隔离热启动→窗口 **≤8.5 s** |
| P0-7 批量/兼容 | 批量 `withSnapshot/redactLines` 每批 refresh O(1)（spy 次数≤2/批）；单次 `redact/contains/size/usesCharacter` 删 registry/symlink 仍抛错；黄金语义逐字一致 |
| 失败/崩溃恢复 | B1/B2/B3/B7 失败注入测试全绿：journal 先写后清、升级迁移、Error 读脱敏、日志 sessionId 哈希删除/轮转阻断；无明文可读/raw |
| 周期运行 | 15 分钟（真实/加速）：`bootstrap`→`config_loaded` **<500 ms**；无 300 s 对齐的 >100 ms event-loop lag；日志按 300 s 周期出现但不改历史文件 |
| 平台回归 | 登录/换账号/登出/Key 失效/重领/DPAPI 首次失败第二次重试/半写重试全绿；同 Key 跳过不影响 tokenSource 切换/绑定 |

### 8.3 P0-B 验收门槛

| 检查 | 硬标准 |
|---|---|
| 全量 tests/typecheck/lint | 全绿（update/radar/document/runtime/IPC/shell readiness） |
| 启动画面/首屏 | 全新临时 runtime 启动：启动画面可见 **≤3 s**；后台解压完成工具可用；fd/rg 复制早于 Portable Git 完成；已有 runtime 窗口 **≤3 s**；带日志副本热启动 **≤8.5 s** |
| 动态 shell 就绪 | runtime 未就绪 `process.exec` 返回既有 `SHELL_DISABLED` 并审计拒绝；解压完成后同进程同一 router 成功（无需重启）；`legacy-shell-retirement.test.ts` 更新后全绿；`allowShellExecution` 每次请求求值 |
| 文档解析 | 并发两次 `ensureDocumentParse()` 哈希/解压各 1 次；失败后 rejected 清理、第二次重试成功；`getDocumentParse`/`listDocumentParseModules` 未就绪状态准确且不写 models；88 MB SHA-256 主线程 lag <50 ms |
| 更新后台扫描/B5 | `win.loadFile` 前无 `startupScan` await；窗口不被 345 MB 哈希阻塞；后台完整扫描（无 size/mtime 跳过）主线程 lag **<100 ms**；同大小+恢复 mtime 篡改被检 `ARTIFACT_INVALID`、删除坏包、写审计；`whenReady` 覆盖全部 update IPC 含 getAppVersion；quit 中止无写半状态/无未处理拒绝；安装前无条件重验拒绝断言；当前版本 pending 保留 |
| 雷达同步/B9 | T0 基线记录；合成 100 条单页最大主线程同步块 **<50 ms**（硬阈值）；1000 条总 delta max lag **<100 ms**；默认 timer 首拍 300_000，生产首拍偏移确定且不联网；事件顺序/schema/epoch 切换丢弃/`isCurrent`/协议测试全绿 |
| 启动 event-loop lag | 启动/15 分钟运行最大 lag **<100 ms**（硬阻断），无 300 s/8 s 对齐长任务 |

### 8.4 P1 验收门槛

| 检查 | 硬标准 |
|---|---|
| 全量 tests/typecheck/lint/contract-eval | 全绿；IPC 169 channel 快照（含多行 6020）不变；preload/类型契约不变 |
| 构建/包体 | `pnpm dist` 成功；asar 与 asar.unpacked 均无 `*.map`/非 win32-x64 prebuild/`sqlite3.c`；存在 win32-x64 `better_sqlite3.node`/licenses/必要资源；`app.asar` **≤190 MB**（基线 226 MB，至少 −40 MB）；pi-runtime 产物总大小 **≤18 MB**（基线 31.1 MB）；`build-main` metafile 证明本地动态 import 独立 chunk 且主入口不包含；renderer 白屏检查通过 |
| 打包 smoke | 解压/安装产物中主进程 `require('better-sqlite3')` 成功读写；同一 pi-runtime entry 的 fork/utility（MessageEvent.data/direct）smoke 通过；PDF/DOCX/XLSX/合同审核/标书写作/平台登录/模型/雷达/文档解析/技能发现 smoke 通过；licenses 全 |
| IPC 拆分/遗留 | 运行时 mock+静态提取均 169 channel 无缺失/改名/重复注册；`ipc.test.ts` 全绿；LegacySurface 仅 LazyLegacy 动态 import、主 contract chunk metafile 不含 LegacySurface、`contract-surface` 等待后全绿；researchSandbox 生产引用 0；旧 key/external-services/update-state/旧合同会话迁移测试全绿 |
| 维护/依赖 | 50k audit archive/compact 失败注入/中断重试/单写者/幂等全绿，max event-loop lag **<100 ms**；consolidation 输出顺序等价且无漏 pair；knowledge scrub 后台/结果/错误全绿；依赖矩阵无未解释删除、重复脱敏实现仅一套；MemoryService truth/privacy journal 回归全绿 |
| 回归 | 全部 e2e/acceptance；启动/15 分钟 benchmark 不低于 P0 门槛；无新增白屏/未处理错误；`scripts/live-verify-*` 适配多段日志后通过 |

---

## 9. 风险登记与回滚（汇总）

| 项 | 风险 | 缓解/回滚 |
|---|---|---|
| P0-7 脱敏核心 + pending/journal | 漏脱敏/迁移失败/journals 复杂性 | golden 夹具逐字对照；失败注入；旧实现对照测试；按文件分提交回滚；任何 fail-closed 断言失败阻断 |
| P0-5 Logger journal/轮转/导出 | 多段漏脱敏、session 删除恢复不全、丢日志、导出过大 | journal 含哈希 sessionIds；先写 journal fail-closed；轮转阻断/错误回调；导出上限 4MB 合法 JSONL；跨段/崩溃测试；可回退轮转保缓存 |
| P0-2 平台幂等/persisted 状态 | 换号/换 key 漏登记、DPAPI 失败不重试、部分 store 失败 | registered/persisted 双状态；owner/key 矩阵；失败重试测试；spy 断言；可回退条件但不牺牲重试 |
| P0-3 启动顺序/动态 shell | 权限误放行/导航/IPC 时机、文档解析并发失败缓存 | `allowShellExecution` 谓词 + live report + 全消费点；单飞 finally 清 rejected；splash 无 API；隔离启动/权限/并发失败测试；可回退阻塞启动 |
| P0-4 更新后台扫描 | 扫描中退出写坏状态/竞态跳过校验 | 无安全缓存、每次完整校验；AbortSignal + shutdown await；whenReady 门控；同大小+mtime 篡改测试；可回退为窗口前 await（慢但正确） |
| P0-6 雷达 | 事务外提误移 DB 决策/事件延迟跨账号/阈值不达标 | 仅纯字段外提；DB 决策事务内；deferEvents 默认关闭、coordinator epoch 检查；100/1000 硬阈值；不达标阻断继续优化；可回退偏移/defer |
| P1-1 打包/chunk/pi-runtime | 误删 native/license/资源、chunk 在 asar 解析失败、transport 合并失败 | 白名单+双目录盘点+packaged smoke+metafile 否证；pi-runtime smoke 双模式；可回退单 bundle 保裁剪 |
| P1-2 IPC 拆分 | 漏/重复注册、状态多实例、错误码改变 | 运行时 mock+静态快照 169；单例 context；逐域迁移每步测试；可回退单域 |
| P1-3 Legacy 懒加载/research | 旧会话首次 Suspense 体验/测试、导出契约 | 同步包装组件保留 named export；ErrorBoundary；测试等待异步；旧会话夹具；metafile 否证；可回退懒加载保功能 |
| P1-4 归档/维护分片 | 归档重试主键冲突/数据重复、分片中断丢/重、VACUUM/锁问题 | 幂等 upsert+全量校验后删+单写者锁；compact 按日 stage/progress 幂等恢复；失败注入/中断重试测试；先落幂等再分片，可回退分片 |
| P1-5 依赖收敛 | 删仍使用包/解压路径缺失 | 源码+metafile+packaged smoke 三重证据；不明确不改；锁文件整体回退 |

---

## 10. 建议实施提交顺序

1. **P0-A**：①P0-7 redaction-core + pending/journal/完成标记模型 → ②P0-5 Logger 缓存/journal/轮转/迁移/导出 → ③P0-1 启动清理快路径/后台迁移/旧版一次性迁移 → ④P0-2 registered/persisted 分离、store 幂等+重试、runAfterPaint 接入。
2. **P0-B**：⑤P0-3 启动页、工具先复制、runtime 后台化、文档解析单飞/状态、动态 shell 谓词+router+测试更新、诊断缓存 → ⑥P0-4 后台完整扫描、whenReady+IPC 包装、abort/shutdown、同大小+mtime 篡改测试 → ⑦P0-6 首拍偏移、纯字段外提/prepare、deferEvents 队列、isCurrent、硬阈值基准。
3. **P1**：⑧P1-2 拆 ipc + 构建 splitting/metafile/快照 → ⑨P1-1 打包裁剪（含 unpacked）、pi-runtime 单入口、smoke 更新 → ⑩P1-3 Legacy 懒加载/包装/测试、researchSandbox 清理 → ⑪P1-4 归档 upsert/锁/校验、compact 幂等恢复、维护分片、consolidation/scrub 调度 → ⑫P1-5 依赖矩阵/重复代码收敛/lockfile。

**待架构师确认的 2 个实现取舍（非 BLOCK）**：
1. P0-6 采用 `applyDeltaPageForCoordinator` 新增可选 `deferEvents?: boolean`（默认 false 保持旧同步与测试兼容；coordinator 传 true 并按批/epoch 派发）——是否接受该内部接口扩展？
2. P1-3 `ContractSurface` 保留同步 named export 包装组件 + React.lazy/Suspense；现有 `contract-surface.test.tsx` 需要改成等待异步渲染（断言不变）——是否接受该测试适配？（如要求测试完全零改动，可改为在测试前预加载 LegacySurface 模块的 helper，而非删除懒加载。）

---

## 11. 非阻塞建议处理清单（来自审核报告 §2）

| # | 建议 | v2 处理 |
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
