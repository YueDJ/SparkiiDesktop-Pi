# 0.2.6 实施设计/计划 v1：item 380 + item 372（诊断包/问题编号）

- 日期：2026-12-31
- 分支/基线：`YueDJ/release-0-2-6`，基于 `origin/main = 9e3f2145`（0.2.5 + PR #253 perf P0/P1 + PR #247 item 371 + R1 更新鉴权源）
- 设计依据（原样拷入本目录，未改内容）：
  - `docs/design/diagnostics/design-diagnostics-bundle-v2.4.md`（sha256 `3a9027f2369c04548357e45fd87c4a0345d429b25350105686989c59ef2d1a99`）
  - `docs/design/diagnostics/final-review-design-diagnostics-v2.4.md`（v2.4 最终架构复核，结论 **BLOCK = 0**，sha256 `cac0d399880944b2180a0cb28b24ef097d5ae73a96f3629273af8cef4ca2ba02`）
- **路径勘误**：任务给出的只读参考 `design-diagnostics/notes/design-diagnostics-bundle-v1.md` 实际是 0.2.3 基线（`e9b3f2e6`）的 v1 初稿；经多轮审核、最终 BLOCK=0 的 **v2.4 原文**在 `final-review-design-diag/notes/design-diagnostics-bundle-v2.4.md`，对应复核报告在 `review-design-diag-v24/notes/final-review-design-diagnostics-v2.4.md`。本计划以上述 v2.4 原文与复核报告为准，并已原样拷入本目录。
- 状态：**只写计划/文档，不改产品代码；本地 commit，不 push/PR。**

---

## 1. 结论摘要（先看这里）

1. **item 380 独立先修**：在 `local-artifacts.ts` 对 `version <= currentVersion` 的本地保留 pending 包做「保留、不可安装、不写误导告警、不删包」分类；只对 scan 路径启用，`installUpdate` 仍严格 `VERSION_BLOCKED/SEQUENCE_REGRESSION`，远端 `verifier.ts` 的 sequence 回退检测**完全不动**。
2. **372 在 0.2.6 交付 P0a（按当前 main 重构后的现实做增量）**：问题编号（复用 371 fingerprint/ErrorStore）、本地诊断包（默认 24h、默认不含会话正文/文件名、手动勾选会话正文、`keepFileNames` 仅作用会话正文）、账号抽屉/关于/账号与平台/运行诊断入口、反馈问题入口、错误中心/常驻失败区、只读 DB + worker + `verify-bundle.mjs` + 隔离 E2E。
3. **P0b 不进 0.2.6**（平台/更新/审批/知识清扫完整 typed 事件生命周期、后台 operation trace、renderer error-boundary、导出历史增强、独立查看器/命令面板）：理由见 §3.3；P0a 只保留最小 `error.recorded` + 关键错误链路所需 trace，覆盖 owner 四条硬口径。
4. **最大的设计-代码落差是 perf P0-A 已把隐私模型整体换成 `@sparkii/approval` 的 `RedactionSnapshot` + `scrub-state`（pending/journal/prev/marker/state）+ 后台 scrub**，而 v2.4 仍按 49c9d16f 的「单文件 Logger + 每 store 自写 `.redaction-pending.json` + PatternSet」描述。本计划**不重新实现第二套 PatternSet/迁移/指纹**，而是：
   - 复用 `packages/approval/src/redaction-core.ts` 与 `scrub-state.ts`；
   - 以新增只读 loader 读取现有各 store registry（logs/errors/sessions/memory 的 privacy-v1，audit 的 legacy `{patterns,characters}` + audit DB 两表并集），**不构造 `PrivacyRedactions`/`ErrorStore`/`AuditStore`**，不写任何文件；
   - Logger 现有 16 MiB × 5 段轮转、冻结段后台 scrub、`redactSession`/`redactMemoryPromptLogs` 保持不动；只增量补 `event()` typed raw 行、`SCHEMA_KEYS`、hash-only 应用入口、`recentLogs`/有界导出与健康查询。
5. **IPC 拆分为既有事实**：当前 169 channel 有序快照在 `apps/desktop/electron/main/ipc/index.ts:13-182`、`apps/desktop/test/fixtures/ipc-channel-snapshot.json`、`ipc-channel-snapshot.test.ts`。372 必须删旧 `sparkii:diagnostics`、把新 channel 放进 `ipc/*` 并更新有序快照（预计 169 − 1 + 6 = **174**，具体名见 §5.7），不能按旧 `ipc.ts` 单文件描述照搬。
6. **需架构师/Owner 先拍板的点**集中在 §11（Logger 段大小与重写预算、C-10/C-17 是否批准改共享存储、P0b 是否确认不进 0.2.6、「关于账号」字面入口、audit WAL 只读策略 A/B、是否引入 hash-only 协调器）。在拍板前不开始改产品代码。

---

## 2. 当前 main（9e3f2145）与设计 v2.4 的结构差异（必须显式对齐）

| 领域 | v2.4 假设（49c9d16f） | 当前 main（9e3f2145，含 PR #253） | 本计划对齐方式 |
|---|---|---|---|
| 隐私核心 | `privacy-redactions.ts` 自己实现 PatternSet/variants | 已抽到 `packages/approval/src/redaction-core.ts`（`RedactionSnapshot`/`registerTexts`/`redactWithSnapshot`/`findMatches`/`solveMarker`）与 `scrub-state.ts`（`PendingData`/`ScrubPaths`/`inspectScrub`/`finalizeScrubGeneration`） | 诊断包共享纯模块只做「凭据形状/路径折叠/事件 schema/token 常量」；pattern 变体与脱敏一律复用 `redaction-core`；不新增第二套 PatternSet/变体算法 |
| 每 store pending | 设计 v2.4 写 `${db}.redaction-pending.json` / `.rewrite-journal.json` v3 | 实际统一是 `scrubPaths(base)`：`<base>-pending.json`、`<base>-journal.json`、`<base>-pending.prev.json`、`<base>-pending.marker`、`<base>-state.json`；Logger `base=logs/.scrub`（`logger.ts:144-145`）、ErrorStore `base=<db>.scrub`（`error-store.ts:177-178`）、Audit `base=<audit.db>.scrub`（`audit.ts:310`） | 健康门/恢复检查读取**真实 scrub-state 路径**与既有 getter（`hasPendingScrub/hasBlockingPrivacyCorruption/hasPendingBackfill`）；不引入第二套 pending 文件名 |
| Logger | 无 event/typed/轮转（设计 372 全部新增，2 MiB×5，journal v3，applyRedactionPatterns） | 已有：段轮转 `MAX_LOG_BYTES=16MiB`/`MAX_LOG_SEGMENTS=5`（`logger.ts:87-89`）、段文件 `sparkii.log.jsonl`+`.1..4`（`logger.ts:154-262`）、`log()` 同步写盘（`logger.ts:819-884`）、`registerSecret`/`registerSecretWithJournal`（`:886-993`）、`redactSession`（`:995-1020`）、`redactMemoryPromptLogs`（`:1022-1100`）、冻结段后台 scrub（`:1131-1388`）、`flushPendingScrub`（`:1389`）、`hasBlockingPrivacyCorruption`（`:1408`）、`hasPendingScrub`（`:1417`）、`export()` 有界 4 MiB（`:1465-1524`）；**没有** `event()`、没有 typed raw 行、没有 hash-only `applyRedactionPatterns`、`SCHEMA_KEYS` 仅 9 键（`:40-44`）、`scrubCredentials` 仅 3 形状（`:314-320`） | 只增量补 `event()`/typed 行/`SCHEMA_KEYS`/hash-only apply/`recentLogs`/有界 range/健康摘要/5 形状凭据；保留 16 MiB×5 与后台 scrub 模型（是否改为 2 MiB×5 见 §11 可疑点 1） |
| 共享存储 | 设计把 C-09..C-17 分给 371/372 | ErrorStore/AuditStore 已落地 scrub-state 回填；ChatSessionStore `scrubBase:null` 只有 `registerRedactions`（`chat-session-store.ts:54,328`）；MemoryStore `redactTexts` 仅改 SQLite（`memory/store.ts:1524-1553`），未重写 truth 文件；provider/RAG key 未登记隐私（`runtime.ts:213-248` 只存 keyring） | 先核对 C 表（§6），只补真正没落地的；C-10 ChatSession 与 C-17 Memory 需 owner 批准改共享存储 |
| 审计维护 | 设计按普通 DB 读取 | 已改协作分片：`AuditStore.archive`（`audit.ts:1313-1512`）、`compactReadHistory`（`:1778+`）、`MaintenanceScheduler`；DB 仍 WAL（`audit.ts:315`）、registry legacy `{patterns,characters}`（`loadRegistry:379-406`、`persistRegistry:408-435`）、两表 `audit_redactions`/`audit_redaction_characters` | 诊断只做只读 SELECT/快照，**不得**调用 archive/compact/checkpoint/PRAGMA journal_mode；worker 读 audit 走策略 A readonly 或策略 B `createReadOnlySnapshot`（gate 定）；不持有归档锁 |
| 更新服务 | 设计按旧 update 服务 | `service.ts` 已 fast-init/后台 `startupScan`、`sessionGeneration`/ABORTED/`scanAbort`（`service.ts:1494-1627`、`c0ee0b77`）、R1 鉴权源（`update/auth.ts`、`f8592c85`：未登录不自动检查、`source:'platform'` 带票镜像源）、`update-bootstrap.ts:60-115` verify-failed 镜像 errors（`component:'update', errorCode:'UPDATE_VERIFY_FAILED'`，消息经 `normalizeMessageTemplate` 归一）、`update-failure.ts` 文案映射、`SettingsUpdatePane.tsx` 常驻告警 | item 380 修复只动 `local-artifacts.ts` 保留分类；不得放松 `verifier.ts:369-382`（远端 sequence/nonce/version/minSupported）、不动 R1 鉴权源、不动 ABORTED/session generation、不动 `update.verify-failed` 限流/镜像语义 |
| IPC | 单一 `ipc.ts`，设计要删 `sparkii:diagnostics` 并加通道 | `ipc.ts` 仅 2 行兼容 re-export；实现在 `ipc/{index,context,app,chat,workspace,radar,contract,platform,document}.ts`；`IPC_CHANNEL_ORDER` 169 项、`ipc-channel-snapshot.json` 锁定顺序与 count=169；`sparkii:diagnostics` 在 `ipc/app.ts:1002-1010` | 新增 `ipc/diagnostics.ts`（或并入 app.ts）并登记进 `IPC_CHANNEL_ORDER`，同步更新 snapshot fixture/count/测试；删除旧通道并同步 preload/SettingsView/测试 mock |
| 371 核心 | 设计 C-12 指明由 371 补 | `problem-identity.ts`（451 行）、`error-store-migrations.ts`、`error-store.ts`（854 行）、`error-recorder.ts` 均已落地；`recordError/recordErrorSafe/onErrorRecorded`、`listPage`（含 `nextOffset`）、`listReadOnly/listFingerprintsReadOnly` 均存在 | 372 只 import/消费；仅补 C-11（裸 `sk-`）与类型/只读模块；**不得**复制 fingerprint/迁移/聚合/ErrorStore |

---

## 3. 范围与分期

### 3.1 纳入 0.2.6 的范围

**A. item 380（必做，独立小提交）**
- `scanPending`/`local-artifacts` 对 `version <= currentVersion` 的本地保留 pending 包不再触发 `SEQUENCE_REGRESSION`/`VERSION_BLOCKED`/`EXPIRED` 误告警与误删；保留为不可安装的恢复介质。
- 远端/新版本回退检测、install 门禁、签名/包体完整性、ABORTED、R1 鉴权全部保持。

**B. item 372 P0a（0.2.6 完整可用的诊断能力）**
1. 共享纯模块与凭据规则：`apps/desktop/shared/diagnostics/{schema,privacy-rules,path-fold}.mjs(+d.mts)`、`types.ts`；C-11 裸 `sk-` 对齐 `problem-identity.ts` 与 `Logger.scrubCredentials`。
2. 隐私 fail-closed 剩余缺口（按 §6 表）：ChatSession 脱敏 pending/回填（C-10）、Memory truth 文件+SQLite 脱敏（C-17，需批准）、provider/RAG/platform 秘密登记（复用/扩展 `runtime.ts` `onSecret`，必要时新增 hash-only 协调器）。
3. Logger 增量：`Logger.event(name, fields)` typed raw 行、`SCHEMA_KEYS` 扩展、hash-only `applyRedactionPatterns`（复用 scrub-state）、`recentLogs`/`exportRange`、健康摘要；保留已有段轮转/后台 scrub/R8 语义。
4. `error.recorded` 结构化事件：注册 `onErrorRecorded` sink（`error-store.ts:155`）写 Logger typed 事件（无 message），提供 traceIds 定位闭环。
5. 只读导出：`diagnostics/error-store-readonly.ts`、`diagnostics/audit-readonly.ts`（策略 A/B gate）、`diagnostics/diagnostics-snapshot.ts`（真实 Platform/Update/Audit 枚举 + `health.privacyRecoveryFailed/Codes`）。
6. Worker：P0a 开工前 **gate spike**（`worker_threads` + `better-sqlite3` + `jszip`，dev + packaged asar + WAL audit）；常驻 preview/export worker、jobId 取消、超时/崩溃重建与 staging 清理；`build-main.mjs` 新 worker entry。
7. Bundle：schema v1、允许列表投影（events/errors/diagnostics/environment/summary/manifest/README + 可选 sessions）、确定性裁剪（summary ≤100/256KiB、errors ≤5000 行/2MiB、events ≤50000 行/15MiB、manifest ≤256KiB、单行 >8KiB 占位）、JSZip `createFolders:false`。
8. `scripts/diagnostics/verify-bundle.mjs` + `bundle-reader.mjs`（根 devDependency `yauzl@3.2.0`，MIT，更新 lock/许可记录）；builder→verify parity。
9. `previewToken` 状态机 + 导出服务 + Windows 原子落盘/恢复 + staging 清理 + 审计 `diagnostics.bundle.*` + 历史由 audit 投影 + `showDiagnosticsInFolder(bundleId)`。
10. IPC 拆分融合：删 `sparkii:diagnostics`，加 `recentLogs/diagnosticsPreview/diagnosticsListSessions/diagnosticsExport/listDiagnosticsExports/showDiagnosticsInFolder`，更新 169→174 快照；preload 类型同步（`ErrorPage.nextOffset` 必需、`appendError` 补 `sessionId?`）。
11. UI 入口：账号抽屉「遇到问题？→ 反馈问题」（两个身份分支）、设置→关于 + 账号与平台反馈卡、设置→运行→诊断（导出+最近 5 条历史+最近 100 行日志）、错误中心/ toast 问题编号与「导出此问题」、`ErrorNotice` 常驻可关闭错误区；对话框三态、默认范围 24h、默认不勾选会话正文/文件名、手动勾选会话（1–5 个，显示 `会话 <id 前 8 位> · 更新时间`，无标题/文件名）、勾选后才带会话投影，`keepFileNames` 仅影响会话正文；**默认本地导出、不上传、不发起网络**。
12. 文档与测试：`docs/operations/diagnostics-bundle.md`；单测/集成/E2E 隔离；全量 8 shard + typecheck/lint/build 门槛。

### 3.2 不进 0.2.6 的范围（建议移入 P0b / 0.2.7）

- **完整 typed 事件生命周期**：平台/更新/审批/知识清扫全链路 `start/phase/end/fail` 事件、renderer error-boundary/自动编号上报、后台 operation trace 全量、平台服务端 `x-trace-id` 对齐（v2.4 明确 P1）。
- **导出历史增强/独立查看器/命令面板入口**（P0a 只做最近 5 条历史与基础 `verify-bundle.mjs`）。
- **P0b 的更新/平台/审批/记忆事件精细化**。理由：
  1. owner 四条硬口径（问题编号、本地一键诊断包默认不含正文/文件名、需要时手动勾选、关于账号/反馈入口）全部由 P0a 满足；
  2. P0b 主要触碰刚经 perf P0/P1 与 R1 鉴权重构的高风险链路（`update/service.ts`、`platform-session.ts`、`audit.ts`、审批路由），在 0.2.6 同批发版会放大回归面，违背「实施前确保不影响其他稳定性和功能」；
  3. P0a 自身已含共享存储隐私、Logger 增量、worker、bundle、IPC 拆分融合、UI 与 E2E，工作量与风险已足够一个版本；
  4. P0b 只增加诊断精细度，不阻塞用户「报编号 + 发 zip」的闭环。若 owner 明确要求 0.2.6 必须包含 P0b 某项，应按 §11 重新评估工期与回归风险后追加批次。

### 3.3 0.2.6 内部分批（便于每批审核/测试/回滚）

| 批次 | 内容 | 是否可独立合入/开关 |
|---|---|---|
| B0 | item 380 修复 + 否定式测试 | 是，独立小 PR/提交，先合 |
| B1 | 设计/计划文档（本提交） | 是 |
| B2 | 共享纯模块（schema/privacy-rules/path-fold/types）+ C-11 裸 `sk-` + Logger `event`/5 形状/hash-only apply/health/recentLogs + `error.recorded` sink | 是（纯增量，旧日志/旧测试必须全绿） |
| B3 | 共享存储隐私剩余（C-10 ChatSession、C-17 Memory truth、provider/RAG key 登记；需批准） | 是（严格 fail-closed 测试 + 旧 memory/audit/logger 回归） |
| B4 | 只读 errors/audit + 主进程 snapshot/health + worker gate spike（先交 gate 记录再写 worker） | 是（readonly/snapshot 可单测） |
| B5 | worker 协议/常驻池 + bundle builder/verify/writer/export service + `verify-bundle.mjs` + yauzl | 是（builder→verify、崩溃注入、上限夹具） |
| B6 | IPC 拆分融合 + preload 类型 + UI 入口/对话框/ErrorCenter/ErrorNotice + `recentLogs` + 旧 diagnostics 删除 | 是（IPC 快照、UI 测试、E2E） |
| B7 | 最终验收/文档/打包门槛/P0b 遗留清单 | 是 |

---

## 4. item 380 详细改动设计

### 4.1 现状（带 file:line）

- `apps/desktop/electron/main/update/local-artifacts.ts`
  - `verifyCompanion` `:47-140`：读取 channel/release、验指针形态/双签名/manifest sha/发布字段/目录名等于版本（`:100-110`）→ `expiresAt`（`:112-113`）→ sequence 回归/同 seq nonce（`:114-119`）→ `VERSION_BLOCKED`（`:120-122`）→ 包体名/`verifyArtifactBytes`（`:124-139`）。
  - `fail()` `:54-57` 每次失败都写 `update.verify-failed` 审计。
  - `scanPendingCore` `:167-224`：校验失败 → `rm` 包目录（`:200-205`）→ 再写一条 `update.verify-failed`（带 `removed`，`:201-205`）。也就是说当前坏包/旧包失败会写**两条**告警。
  - `scanPending` inflight 去重键 `:154-165` 包含 `currentVersion` 与 `lastSeenSequence`。
- `apps/desktop/electron/main/update/service.ts`
  - `scanOpts(st, signal)` `:403-412` 构造 `ScanOptions`（`lastSeenSequence = isTampered ? MAX_SAFE_INTEGER : st.lastSeenSequence()`）。
  - `checkForUpdate` 成功路径 `:1121` 调 `scanPending` 合并本地/远端。
  - `startupScan` `:1494-1627`：`:1544-1546` 在锚点可信时调 `scanPending`（`floorUntrusted` 时跳过扫描）。
  - `installUpdate` `:1353-1372` 直接调 `verifyCompanion(pendingVersionDir(...), scanOpts(st))` 作为安装门禁。
- `apps/desktop/electron/main/update/verifier.ts:369-382`：**远端**验签里的 sequence 回归/nonce/版本门禁（`allowDowngrade` 仅允许经确认的降级）。
- 保留策略：`installer.ts:1348-1424`（`pruneRetained`）在安装成功后刻意保留 `currentVersion` 包作为恢复/人工重装介质（`:1411-1414` 当时把 `compareVersions === 0` 视为当前版本包保留；升级后旧版本包仍在 `pending/` 根下）。
- 根因链：升级到 0.2.5 后 `pending/0.2.4`（seq15）与 `update-state` 的 `lastSeenSequence=16` 并存；`scanPending` 用 16 检查 0.2.4 → `SEQUENCE_REGRESSION` → 删包 + `update.verify-failed` → 镜像到错误中心为 `UPDATE_VERIFY_FAILED` 误导告警（`update-bootstrap.ts:81-116`）。
- 注意：当前 `verifyCompanion` 在 sequence 之后还有 `VERSION_BLOCKED`（`:120-122`）与 `EXPIRED`（`:112-113`）。如果只跳过 `SEQUENCE_REGRESSION` 判定，0.2.4 仍会命中 `VERSION_BLOCKED` 被删+告警，**不满足「不误删、不写误导告警」**；因此必须让 scan 路径把 `version <= currentVersion` 的本地包整体归类为「保留的旧包」，而不仅是跳过一行 if。

### 4.2 目标行为（before → after）

**Before**：`scanPending` 对 `version <= currentVersion` 的本地 pending 包按普通安装包校验；seq 低于 `lastSeenSequence` 或版本低于当前版本 → fail 审计 + `rm` + 再次 fail 审计，`verify-failed` 镜像到错误中心。

**After**：
1. 新增 `ScanOptions.retainOldVersions?: boolean`（仅由 `scanPending` 内部传给 `verifyCompanion`，**不放进** `service.ts:scanOpts`，因此 `installUpdate` 仍严格）。
2. `VerifyCompanionResult` 增加保留分支：`{ ok: false; reason: 'RETAINED_OLD'; retained: true; release: ReleaseJson }`（或 `{ok:true, retained:true}` 但绝不进入可安装 `LocalUpdateInfo[]`；推荐前者，防止调用方误当可安装）。
3. `verifyCompanion` 顺序（保持安全边界）：
   - 读文件/JSON → 指针形态 → 双签名 + `manifestSha256` → `release`/`channel` 字段一致 → `dirName === release.version`（现有 `:82-110`）。
   - 计算 `retainedOld = opts.retainOldVersions === true && compareVersions(release.version, opts.currentVersion) <= 0`。
   - 仍执行包体名判据与 `verifyArtifactBytes` 完整性校验（`:124-139`）——旧包被篡改/包体损坏仍应报 `ARTIFACT_INVALID`/删除，不属于「合法本地保留包」。
   - 完整性通过后，若 `retainedOld`：直接返回 `{ok:false, reason:'RETAINED_OLD', retained:true, release}`，**不写任何审计、不检查 expiresAt/sequence/nonce/version**。
   - 否则保持原逻辑：`expiresAt` → seq 回归/nonce → `VERSION_BLOCKED` → 返回 ok（`:112-139`）。
4. `scanPendingCore`（`:189-215`）：
   - `verdict.retained === true` → `continue`：不 `rm`、不写 `update.verify-failed`、不 push 到 `LocalUpdateInfo[]`（因此 `pickBestLocal` 不会把它当可安装，`state.local` 也不会显示它）。
   - 其它失败保持原删除+审计行为；`ABORTED` 仍保持包不动、不写审计（`update-background-scan.test.ts:211-261`）。
5. `service.ts`：`scanPending` 调用点（`:1121`、`:1546`）无需改调用形状（`scanPending` 内部加 `retainOldVersions:true`）；`installUpdate` 的 `verifyCompanion`（`:1363`）不传该 flag → 旧版本仍 `VERSION_BLOCKED`/被拒，不做降级安装。
6. `verifier.ts:369-382` **零改动**：远端 `verifyAndSelect` 的 `SEQUENCE_REGRESSION`/`NONCE_MISMATCH`/`VERSION_BLOCKED`/`MIN_SUPPORTED` 原样保留。
7. 错误中心镜像：不再收到 0.2.4 保留包的 `UPDATE_VERIFY_FAILED`；合法的新版本回退/tamper 仍正常镜像。

### 4.3 测试改动（含否定式断言）

- 更新既有测试：`apps/desktop/test/update/local-artifacts.test.ts:193-199`（原先断言旧版本包被删）改为：旧版本 `0.2.0`（< current 0.1.0? 该用例 current=0.1.0、version=0.0.5）在 `scanPending` 下**保留、不返回可安装、不写 `update.verify-failed`**；并新增独立断言 `verifyCompanion`（不带 retainOldVersions）仍返回 `VERSION_BLOCKED`。
- 新增（建议放 `local-artifacts.test.ts` 或新 `update-item380-retained-old.test.ts`）：
  1. **item 380 主断言**：`currentVersion='0.2.5'`、`lastSeenSequence=16`、`pending/0.2.4`（release.version `0.2.4`、seq 15，签名/哈希合法）→ `scanPending` 返回 `[]`；目录与包体仍在；`audit.append` **没有被调用**（0 条 `update.verify-failed`）。
  2. **否定式：真正的新版本回退仍拒绝**：同一 fixture 把 release.version 改为 `0.2.6`、seq 15、current `0.2.5`、lastSeen 16 → `scanPending` 删除目录且写 `update.verify-failed`（reason `SEQUENCE_REGRESSION`）。
  3. **否定式：远端回退仍拒绝**：`verifier.verifyAndSelect` 用 seq 15 < lastSeen 16 → `{ok:false, reason:'SEQUENCE_REGRESSION'}` 且写审计（保留 `verifier.test.ts:246-253` 语义）。
  4. **否定式：旧包同 seq nonce 不一致不再误报**（retained 分支跳过），但新版本同 seq nonce 不一致仍 `NONCE_MISMATCH` + 删除。
  5. **否定式：旧包完整性破坏仍拒绝**：0.2.4 seq15 保留包但包体篡改/签名损坏 → 删除 + `ARTIFACT_INVALID`/`SIGNATURE_INVALID` 审计（分类只能在验签+完整性之后）。
  6. **否定式：安装门仍拒绝旧版本**：`installUpdate({version:'0.2.4'})` 仍返回非 ok 且不进入安装事务（`VERSION_BLOCKED`）。
  7. **ABORTED 保持**：scan 中 abort → 旧包/新包都不删、不写审计（延续 `update-background-scan.test.ts:211-261`）。
  8. **floorUntrusted 保持**：`update-state` 被删/篡改时 `startupScan` 仍不删包（`service.test.ts:746-772` 保持绿）。

---

## 5. item 372 逐项改动设计（对齐当前 main）

### 5.1 B2：共享纯模块与凭据规则（C-11 / C-14 前置）

**新增**：
- `apps/desktop/shared/diagnostics/schema.mjs` + `.d.mts`：
  - 文件白名单、`EVENT_KINDS/FIELDS/ATTRS`、`ERROR_TEMPLATE_TOKENS`/`SESSION_FOLD_TOKENS`（按 v2.4 §2.4，注意当前 `problem-identity.ts:201-265` 实际产出 `<PATH>/<FILE>/<URL>/<EMAIL>/<QUOTED>/<TIME>/<ID>/<HEX>/<REDACTED>/<N>`，无 `<TS>`；`<TEXT>` 仅迁移 fallback `error-store-migrations.ts:172-188`）、上限常量（`ERRORS_MAX_ROWS=5000`、`ERRORS_MAX_BYTES=2MiB`、`MANIFEST_MAX_BYTES=256KiB`、`SUMMARY_MAX_PROBLEMS=100`、`SUMMARY_MAX_BYTES=256KiB`、`EVENTS_MAX_ROWS=50000`、`EVENTS_MAX_BYTES=15MiB`、`EVENT_LINE_MAX_BYTES=8192`、`SESSION_READ_MAX=5MiB`、`SESSION_MAX_LINES=20000`、`SESSION_TEXT_MAX=16KiB`）、`SESSION_ID_RE`（`^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$` 且拒绝 `.`/`..`）、真实枚举（`SecurityRisk` read/write/high-risk、`ResourceScope`、`PlatformState`、`UpdatePhase`、`UpdateAuthState`、audit decision/actorRole）、错误码与正则。
  - 从现有真实类型复制/对齐：`packages/approval/src/security/types.ts`、`apps/desktop/electron/main/update/types.ts:4-56`、`platform-session.ts` `status()`。
- `apps/desktop/shared/diagnostics/privacy-rules.mjs` + `.d.mts`：5 种凭据形状统一正则/替换函数 `scrubCredentialShapes(text, marker)`、`findPrivacyViolations(text)`、路径规则基础常量。**单源**供 `problem-identity.ts`、`logger.ts:scrubCredentials`、builder/worker、`verify-bundle.mjs` 直接 import。变体匹配复用 `packages/approval/src/redaction-core.ts`，不另写 hash 算法。
- `apps/desktop/shared/diagnostics/path-fold.mjs` + `.d.mts`：`<USER>/<DATA>/<WORKDIR>/<PATH>/<FILE>` 折叠、已知路径表（dataDir/home/workdir/piAgentDir）、`keepFileNames` 语义域（仅 session 文本允许 basename，events/errors/summary/manifest/diagnostics 恒不含文件名）。
- `apps/desktop/shared/diagnostics/types.ts`：`DiagnosticsExportRequest`、`DiagnosticsPreview`、`DiagnosticsErrorCode`、`DiagnosticsExportResult`、`DiagnosticsExportRecord`、`ProblemSummary`、`DiagnosticsSnapshot`（与 v2.4 §5.2/§7.1 一致，按当前字段校正）。

**修改**：
- `apps/desktop/electron/main/problem-identity.ts:190-195` `CREDENTIAL_PATTERNS`：从 `privacy-rules.mjs`/同一形状集补裸 `sk-`（`\bsk-(?!spk-)[A-Za-z0-9_-]{8,128}\b`，case-sensitive，避免 `sk-learn` 误杀；总长≥11）。`error-store-migrations.ts:172-188` 若使用自己的 token 常量需同步 bare `sk-` 处理（迁移历史行不重算已有 fingerprint）。`apps/desktop/test/fixtures/problem-identity-golden.json` 追加 bare `sk-`/`<QUOTED>/<URL>/<EMAIL>/<HEX>/<TIME>` case，**已有 golden 不改**。
- `apps/desktop/electron/main/logger.ts:314-320` `scrubCredentials`：从 3 形状扩到 5 形状（平台票 `sk-spk-`/`spk_`、裸 `sk-`、Bearer、赋值 `api_key/password/token/secret/authorization`、连接串 userinfo），与 `privacy-rules.mjs` 同一 fixture 命中子串 parity 测试（marker 可不同，比较命中子串集合）。

**只读 registry loader（C-14 适配，不引入 PatternSet 第二套）**：
- 新增 `apps/desktop/electron/main/diagnostics/registry-readonly.ts`（纯读，不构造 `PrivacyRedactions`/`ErrorStore`/`AuditStore`）：
  - `readPrivacyV1Registry(file): RedactionSnapshot`：严格解析 `{version:1,patterns[{hash,length}],characters[hex],physicalNewline}`（与 `privacy-redactions.ts:136-166` 的校验一致）；文件缺失→空集；存在但缺 `.initialized` 且 patterns>0→failClosed（不写 tombstone）；patterns 为空且无 tombstone→允许；损坏/非法→抛 `DIAG_PRIVACY_VERIFY_FAILED` 原因分类，不输出文件内容。
  - `readAuditPatternSet(registryFile, auditDbOrSnapshotPath): RedactionSnapshot`：兼容 audit legacy `{patterns,characters}`（`audit.ts:379-406` 形状，可无 `version`/`physicalNewline`），可选 `version` 存在时必须为 1；再只读打开 audit DB 或快照 SELECT `audit_redactions(hash,length)`、`audit_redaction_characters(hash)` 并集；表缺失按空集、损坏 failClosed。**不要用 `PrivacyRedactions` 构造器**（它会在 patterns>0 缺 `.initialized` 时写 tombstone，见 `privacy-redactions.ts:164`）。
  - `unionSnapshots(...)`：按 `hash:length` 去重合并 patterns/characters/physicalNewline（复用 `snapshotFromParts`/`mergeSnapshotParts`，`@sparkii/approval`）。
  - 各 store 路径：logs `<logsDir>/privacy-redactions.json`（`logger.ts:145` 同源）；errors `<dirname(errors.db)>/<basename>.privacy-redactions.json`（`error-store.ts:176`）；sessions 同 errors 规则（`chat-session-store.ts:54`）；memory `<memoryDir>/privacy-redactions.json`（`memory/store.ts:295`）；audit `<dataDir>/audit.db.privacy-redactions.json` + audit 两表（`audit.ts:307-315`）。
- 不做设计 v2.4 C-14 的 `PatternSet`/`buildPatternSet`/`registerPatternSet` 新 API：现有 `redaction-core.ts` 已有 `redactionVariants`/`registerTexts`/`snapshotFromParts`；pending 的期望集合由现有 `scrub-state.ts` 的 `PendingData.pendingPatterns/pendingCharacters/pendingPhysicalNewline` 保存并随 pending 文件持久化。

### 5.2 B2：Logger 增量（C-16 适配）与 `error.recorded`

**现状要点**：`logger.ts` 1524 行；段轮转与后台 scrub 已存在，任何改动不得破坏：
- `SCHEMA_KEYS` `:40-44` 目前 `ts/level/msg/ctx/sessionId/profileId/agentId/taskId/actionId/requestId`。
- `log()` `:819-884` 同步写盘/脱敏/超限/轮转；错误只 `reportWriteError` 不抛。
- 段文件 `listLogFiles` `:232-255`、`pruneToCap` `:694`、`rotateActiveSync` `:719`。
- `registerSecret/registerSecretWithJournal` `:886-993`、`redactSession` `:995-1020`、`redactMemoryPromptLogs` `:1022-1100`、后台 scrub `:1131-1388`、`flushPendingScrub` `:1389`、健康 `:1408-1425`、`export()` `:1465-1524`。
- 现有测试：`logger.test.ts`、`logger-journal.test.ts`、`scrub-journal-recovery.test.ts`、`privacy-recovery-schedule.test.ts`、`privacy-redactions.test.ts`、性能测试（`docs/design/performance/2026-12-30-p0a-test-report*.md`）。

**修改 before → after**：
1. `Logger.event(name: string, fields: LoggerEventFields = {}): Promise<void>`（新增，紧邻 `log()`）：
   - `name` 正则 `^[A-Za-z0-9_.:-]{1,80}$`；字段白名单 `level/component/phase/outcome/traceId/sessionId/profileId/agentId/taskId/actionId/requestId/errorCode/problemCode/fingerprint/durationMs/count/attrs`；非法/自由文本字段拒绝或丢弃并记 health；`attrs` 仅 `EVENT_ATTRS` 白名单标量，值≤128 字符无换行。
   - raw 行 `{v:1, ts, kind:'diag', level, component, event, ...白名单存在字段, attrs?}`，**无 `msg/ctx`**；与旧 `{ts,level,msg,ctx}` 行共存于同一段文件；走现有同步写盘/轮转/后台 scrub 路径与 `redactLine`/`outputPreservesSecret`。
   - `SCHEMA_KEYS` 扩展 `v,kind,component,event,phase,outcome,traceId,errorCode,problemCode,fingerprint,durationMs,count,attrs`；`redactValue` 仍逐值脱敏/字符校验；单行长度保护（超限占位并计 health，不改变旧 `log` 行为）。
2. hash-only 应用入口 `Logger.applyRedactionPatterns(set: RedactionSnapshot): void`（新增；设计 C-16 的 `PatternSet` 用现有 `RedactionSnapshot` 的 `patterns/characters/physicalNewline` 表示，无明文）：
   - 复用现有 `buildPending`/`ensureRegistryCoversPending`/`applyBackfillSync`/后台 scrub/frozen generation 流程：合并 registry → 写 scrub pending（无明文，现有 `scrub-state` 文件）→ 对所有保留段执行既有重写/验证 → 完成 generation；失败保留 pending + `hasBlockingPrivacyCorruption`/health，不允许 fail-open。
   - 新增 `Logger.privacyHealth(): {ok,segments,pending,blocking,code?}` 与 `recentLogs(opts:{limit?:number;from?:number;to?:number}): Promise<string>` / `exportRange`（有界：最多末段 1 MiB/200 行白名单投影，不整文件；`hasPendingScrub/hasBlockingPrivacyCorruption` 时返回受控失败/占位而非明文）；`export()` 保留兼容（`sparkii:diagnostics` 删除后仍被测试/其他内部调用，行为不变）。
   - 若架构师不接受 hash-only 协调器，本入口可先只在 `privacy-coordinator` 内用；但新增 API 本身对旧调用零影响。
3. `error.recorded` sink：在 `main/index.ts`（`logger` 与 `errors` 构造后）或 `runtime.ts` 装配处 `onErrorRecorded((record, meta) => logger.event('error.recorded', {component, errorCode, fingerprint, problemCode, traceId, sessionId?}))`；`traceId` 取 `meta.traceId` 若合法（`^[A-Za-z0-9._:-]{1,128}$`）否则 `record.lastTraceId`/生成 operation UUID；`sessionId` 只取 `meta.sessionId`。sink 失败吞掉，不影响错误写入。**不写 message/正文**。
   - 现状 `onErrorRecorded` 定义在 `error-store.ts:155`，`recordError` 在 `:728-805` 触发 sink；`recordErrorSafe` `:806-850`。当前 grep 未发现生产订阅，新增注册即可。
4. `scrubCredentials` 对齐 §5.1 的 5 形状（C-11）。

### 5.3 B3：共享存储隐私剩余（C-10 / C-17，需 owner 批准）

**C-10 ChatSessionStore**（`apps/desktop/electron/main/chat-session-store.ts`）：
- Before：`:54` `new PrivacyRedactions(..., { scrubBase: null })`；`:328-332` `registerRedactions(texts)` 只 `registerWithResult` 更新 registry，不重写既有 `chat_sessions` 行；无 pending/journal/恢复/health；`privacyDelete` `:334+` 负责删除 + 原始文件清理。
- After：给 `PrivacyRedactions` 传 `${dbPath}.scrub` 作为 `scrubBase`；实现 `redactTexts(texts)`/`registerAndBackfill` 对 `chat_sessions` 文本列（id/title/workspace_path/pi_session_file? 只脱敏展示/可检索列，不破坏 `pi_session_file_raw` 加密列与 `rawPiSessionFile` 语义）做 `scrub-state` pending + 回填 + 验证 + 恢复（`hasBlockingPrivacyCorruption/hasPendingScrub/recoverPendingScrub`）；`privacyDelete` 删除目标语义仍由 `MemoryService` 明文 `privacy-pending` 作为唯一删除恢复源，本 store 只做脱敏、不删除。
- 接线：`runtime.ts:507-555` `onSecret` 现有 `chatSessions.registerRedactions` 改为 `registerAndBackfill`（失败入 `result.failed/pending`）；`schedulePrivacyRecovery`（`runtime.ts:883-947`）与 `recoverPendingPrivacy`（`:565-612`）补 ChatSession 恢复/健康；`hasPendingPrivacyWork`（`:556-563`）纳入。
- 必须保持：`chat-session-store` 现有 `privacyDelete`、原始 JSONL 文件清理、会话读写/标题测试全绿。

**C-17 MemoryStore truth 重写**（`apps/desktop/electron/main/memory/store.ts` / `service.ts`）：
- Before：`MemoryStore.redactTexts` `:1524-1553` 只改 SQLite `memories`/`episodes`/FTS/`compact()`；不改 `memory/user.json`、`memory/agents/*.json`、`projects/*.json`、`episodes.jsonl`、`episode-proposals/*`、`extraction-state.json`；无 scrubBase/pending/fail-closed。
- After：`MemoryStore` 构造传 scrubBase（建议固定 `<memoryDir>/.privacy-scrub` 或与既有 registry 同目录的明确路径，需在实现前写入健康门清单）；实现 `registerPrivacyTexts`/`redactTexts` 复用 `deleteMemoryEntriesBySession` 既有范式：`recoverTruthBatch` → `readTruthFilesVerified`/`allScopeFiles` 身份 fence 读取全部 truth 文件 → `redactEntryForPrivacy` 等价脱敏（text/source.excerpt/pendingOp/status）→ `commitTruthBatch` 原子提交 → SQLite/FTS 同步脱敏 + `compact()` → 验证磁盘+DB 无 pattern 后清 pending；失败保留 pending + health `privacyRecoveryFailed`。`MemoryService` 构造顺序/明文 `memory/privacy-pending` 唯一删除恢复源保持不变（`memory/service.ts:117,125-150,123-240,1137-1268`）；`registerPendingPrivacySinks` 需覆盖新方法。
- 风险：直接改 memory truth 文件是高风险区（身份 fence/truth-batch），必须按 `memory-r8-regression.test.ts`、`memory-round7-regression.test.ts`、`memory-service.test.ts`、`memory-truth-batch.test.ts`、`memory-audit-regression.test.ts` 全绿 + 新增磁盘字节/崩溃注入测试；若 owner 不批准，必须在实施前明确缩减 P0a 验收并记录风险（设计 v2.4 §1.4 的「未批准则不得声称 C-10/C-17 完成」）。

**非记忆秘密登记（provider/RAG/platform）**：
- Before：`runtime.ts:213-248` `setKey`/`setKnowledgeToken` 只写 keyring；`runtime.ts:499-555` `PlatformLlmController.onSecret` 只登记 logger/audit/errors/chatSessions；无 `registerExistingKnownKeys`、无 memory、无 coordinator/journal。
- After（最小安全闭环）：把 `onSecret` 逻辑抽为 `registerRuntimeSecret(texts, sourceKeyRef)`（可放新 `privacy-coordinator.ts`），覆盖 logger（`registerSecretWithJournal`/hash-only apply）、errors（`registerAndBackfill`）、audit（`registerAndBackfill`）、chatSessions（新）、memoryStore（C-17 新）；`runtime.ts` 的 `keyStore.setKey`/`setKnowledgeToken`/PlatformLlm `onSecret` 调用它；启动时枚举 `BUILTIN_PROVIDER_IDS`（`provider-catalog.ts:3-21`）+ `settings.providers` + `activeProviderId` + `RESERVED_KNOWLEDGE_PROVIDER_IDS`（`:30`）已存 key 登记（不打印 key）。如引入 `privacy-register-journal.json`，必须无明文（仅 hash/expected patterns + keyRef），恢复顺序：Logger 构造/`recoverPendingScrub` → 各 store 自恢复 → coordinator 恢复（Logger 先 `recoverPendingScrub` 再 hash-only apply）→ 导出/预览前健康门。若决定本次不做 coordinator journal，用现有各 store 的 scrub-state pending 顺序恢复并在 §11 记录风险（crash 窗口可能导致某 store 未登记）。

### 5.4 B4：只读导出模块与诊断快照

**`apps/desktop/electron/main/diagnostics/error-store-readonly.ts`（新增，C-13）**：
- Before：无独立模块；只有 `ErrorStore.listReadOnly/listFingerprintsReadOnly`（`error-store.ts:431-455`），但构造 `ErrorStore` 会跑迁移/恢复/scrub（`:174-199`），导出不能构造。
- After：
  - `openReadonlyErrors(dbPath)`：`new Database(dbPath,{readonly:true,fileMustExist:true})` + `PRAGMA query_only=ON`；只 SELECT；不 DDL/prune/VACUUM/`journal_mode`；errors.db 为 rollback（`error-store.ts:144-160` 未设 WAL），不创建 `-wal/-shm`；失败映射 `DIAG_ERROR_STORE_UNAVAILABLE`（可重试）。
  - `readProblemsWindow(dbPath,{from,to})` → `{rows, totalGroups, totalOccurrences}`：rows 排序 `last_seen DESC, fingerprint ASC` limit 5000；同 WHERE 聚合 `COUNT(*)/SUM(occurrences)`；全库 fingerprint 调用 `resolveProblemCodes`（`problem-identity.ts:306-331`）生成 map，窗口过滤不缩小解析集合。
  - `readErrorStoreHealth(dbPath)` → `{ok,count,lastSeenMax,errorCode?}`；`listFingerprints`。
  - 所有取出字符串在 worker 投影时再过 `redactWithSnapshot` + `scrubCredentialShapes` + path-fold；`errors.jsonl` 用 `messageTemplate`（`normalizeMessageTemplate` 已保证 template 无动态路径/凭据，仍做二次检查）。

**`apps/desktop/electron/main/diagnostics/audit-readonly.ts`（新增，C-15 适配）**：
- 白名单列：`id,ts,actor,action,decision,rule_id,capability,payload_hash,risk,scope,event_count,first_ts,session_id,task_id,action_id`；**绝不 SELECT `payload_summary/resource/model_route/platform/sandbox_version`**（`audit.ts` 表结构 21 列，确认列名）。
- 策略 A：worker 以 `readonly:true,fileMustExist:true,timeout:1000` 只读打开 `audit.db`，允许 SQLite 读锁更新 `-shm`，禁止任何 `PRAGMA journal_mode/checkpoint/DDL/写事务`；`SQLITE_READONLY/CANTOPEN/BUSY` 重试 2 次后 `DIAG_SOURCE_UNAVAILABLE`。
- 策略 B（gate 在 Windows 打包/只读目录判定 A 不可靠时启用）：在 `AuditStore` 新增 `createReadOnlySnapshot(dest)`（`better-sqlite3` backup/只读一致性快照，不改源、不 checkpoint 源），worker 只读打开快照，结束/失败/取消删除快照；新方法归 372（需 owner 批准修改 `packages/approval/src/audit.ts`）。
- 不得调用 `archive`/`compactReadHistory`/`exportJsonl`（`exportJsonl` 会受 `PRIVACY_MIGRATION_PENDING` 限制且走全表实例路径，`audit.ts:1289-1305`）。
- 投影枚举校正（v2.4 §7.2）：`decision:'executed'`→`other`；`risk` 仅 `read|write|high-risk`；`scope` 仅真实 `ResourceScope` 枚举，否则 `other/unknown`；`actor` 仅 `agent/system/local` 白名单，其它（含真实用户名/`update-service`/`artifact-pipeline`）→`other`；`payloadHash` 仅 64hex；聚合行 `eventCount>=2` 时附 `attrs.firstTs`。

**`apps/desktop/electron/main/diagnostics/diagnostics-snapshot.ts`（新增，主进程采集 DTO）**：
- 真实来源：
  - `app.getVersion()`/`process.versions`/`process.platform`/`arch`；`app.getLocale()`/`Intl.DateTimeFormat().resolvedOptions().timeZone`/`screen.getPrimaryDisplay().scaleFactor`（正则/范围校验，失败回退）。
  - `rt.platform.status()` + `managedByPlatform()` + `rt.platform.diagnostics()`（`platform-session.ts:346-415`；`legacyCleanupFailure` 分类到错误码，不输出原文）；`lastRequestId/managedSince` 校验。
  - `verifyRuntime` 缓存结果：当前 `runtime-provision.ts` + `ipc/app.ts:1006 getCachedRuntimeVerification(process.env)`；只输出 ready/versions/error 枚举，不 spawn。
  - `rt.knowledgeScrub?.diagnostics()`（`knowledge-scrub.ts:374-380`）。
  - `updateService.getState()`：`phase`（11 值）、`currentVersion`、`availableVersion = remote?.version ?? local?.version`、`errorCode` 分类为 `lastReason`（`none/network/signature/disk/permission/other`），**不输出 baseUrl/progress/savePath/错误原文**；`getUpdateState` 由 `update/service.ts` 提供。
  - `settingsSafe` 白名单（logLevel/maxAgents/queueEnabled/chatDetailLevel）。
  - `health`：logger 段数/`hasPendingScrub`/`hasBlockingPrivacyCorruption`/写错误码；errors/audit 只读计数（worker 或 readonly 连接）；`privacyRecoveryFailed/Codes`：聚合 logger（`logger.ts:1408-1425`）、errors（`error-store.ts:638-669`）、audit（`audit.ts:1174-1196`）、chatSessions（新）、memoryStore（新）、memory service `privacyJournalFailure`/`.privacy-write-block.json`（`memory/service.ts:951-983,1045-1048,1137-1268`）、coordinator journal（若存在）；`privacyRecoveryCodes` 枚举 `logger/errors/audit/sessions/memory/register`。`health.privacyRecoveryFailed` 为单一标志，export/preview 入口必须再次校验（不依赖 worker 可见性）。
- DTO 传 worker payload；worker 只写 `diagnostics.json`，不 import `platform-session/update/runtime-provision`；payload 做路径/自由文本模式扫描，非法 → `DIAG_INVALID_REQUEST`。

### 5.5 B4/B5：Worker gate 与生命周期

- **先 gate 后编码**（v2.4 §11.2 六步必须留档到 `docs/operations/diagnostics-bundle.md` 与 PR/报告）：
  1. 在 `apps/desktop/electron/main/diagnostics/diagnostics-worker.ts` 加最小 spike：`worker_threads` 收 `{jobId,kind:'gate'}`，`createRequire` import `better-sqlite3` 打开临时只读 DB `SELECT 1`，import `jszip` 生成含 `sessions/test.jsonl` 的 zip（`createFolders:false`），返回 `[dbOk,zipBytes,mtime]`。
  2. `apps/desktop/scripts/build-main.mjs`（cwd=`apps/desktop`，当前 `:67-118` 只构建 main/preload/pi-runtime）增加 worker entry（ESM，`platform:'node'`，`bundle:true`，`external:['electron','better-sqlite3','jszip','pdfjs-dist']`，banner 含 `createRequire`，输出 `dist-electron/main/diagnostics-worker.js`）；注意 `p1-build-packaging.test.ts:46-112` metafile/entry 断言与 path-sensitive 列表不能破坏。
  3. dev 跑 gate；4. `pnpm --filter @sparkii/desktop exec electron-builder --dir --win --config electron-builder.config.mjs`（用 `SPARKII_OUT_DIR=<temp>` 不删现有 out）跑 packaged/asar gate（含 `app.asar.unpacked/node_modules/better-sqlite3` 检查）；5. 并发主进程 `AuditStore` WAL + worker 只读 audit DB gate（决定策略 A/B）；6. 记录 A(`worker_threads`)/B(`utilityProcess.fork`)/C(worker 纯 JS + main 只读快照) 决策。
- **常驻 worker 协议**（`diagnostics-worker-client.ts`）：懒启动常驻 preview/export worker（或常驻池串行）；job `{jobId,kind:'preview'|'export',payload}`；取消只置 jobId 取消槽/每 N 行检查，不 terminate；仅超时（preview 5s/export 120s）/异常/crash terminate+重建+清理本次 staging；退出清理本应用 staging；连续 10 次预览输入变化不堆 worker。
- payload 白名单：`{request, tokenWindow, stagingDir, safePaths:{dataDir,piAgentDir,errorsDb,auditDb,logsDir,sessionsDir}, sessionFiles:[{sessionId,filePath}], diagnosticsSnapshot}` 或 B 的 audit 快照路径；不传 main 私有对象/秘密/renderer 任意路径；路径校验在允许 roots 内。

### 5.6 B5：Bundle schema / builder / verify / writer / export service

**新增**：
- `apps/desktop/electron/main/diagnostics/bundle-builder.ts`、`bundle-writer.ts`、`diagnostics-export-service.ts`、`export-history.ts`、`trace-context.ts`（最小 traceId 校验/生成/RequestMeta）。
- `scripts/diagnostics/verify-bundle.mjs` + `bundle-reader.mjs`（根 devDependency `yauzl@3.2.0`，MIT；更新 `pnpm-lock.yaml`；在文档记录许可；若根 devDependency 不被 `apps/desktop/scripts/dependency-matrix.mjs` 扫描，需确认 CI 依赖矩阵仍绿）。
- `README.txt`/`summary.md` 模板按 v2.4 §6.2/§6.3 固定英文标签 + epoch ms；`manifest.schemaVersion="1.0"`；`manifest.files[].sha256`=解压内容字节 sha256，`manifestSha256`=最终 manifest 字节 sha256。
- Builder 顺序（冻结）：① 读 logs 段旧→新 + audit + 建 per-fingerprint traceId map（`last_trace_id` + 窗口 `event.recorded` 事件，≤5，合法 ID 正则）→ ② 投影/脱敏/events 单行与裁剪（`(priority,ts desc,seq desc)` 选，输出 `(ts asc,seq asc)`；p1=`level∈{error,warn}` 或含 `problemCode/fingerprint`；按编号导出 trace 组原子/超限降级）→ ③ 只读 errors 聚合/选定（行+字节双限）→ ④ summary 固定模板/≤100/256KiB/`summaryProblemsOmitted=counts.problems-listed`（omitted=0 不输出行；sourcesDegraded 按 `source:code:count` 排序聚合≤20）→ ⑤ manifest 定稿（≤256KiB；超限必须重建整个 zip 并重算 `manifestSha256`）→ ⑥ JSZip `createFolders:false` 生成 zip 并自检条目。
- 日志投影：typed `kind:'diag'` → events `kind:'activity'`；旧 `Logger.log` `{ts,level,msg,ctx}` → `{v:1,ts,kind:'log',level,component:'unknown',event:'legacy.unclassified'}`；`msg/ctx` **永不输出**，仅 ctx 白名单 ID/errorCode/durationMs/count 提升；坏行/缺 ts 计 `sourcesDegraded:{source:'logs',code:'LOG_LINE_MALFORMED'|'LOG_LINES_SKIPPED',count}`。
- 会话投影（手动勾选后）：`SESSION_ID_RE` 且拒绝 `.`/`..`；main 通过 `ChatSessionStore.rawPiSessionFile`（`chat-session-store.ts:311-325`）解析，校验普通文件非 symlink/reparse、realpath 在 `dataDir/pi-agent/sessions` 下；worker 再校验 lstat/fstat/dev-ino-nlink/O_NOFOLLOW，读≤5MiB/≤20000 行/单行 text≤16KiB；只保留 `type:'message'` 且 `role user|assistant` 的 text；丢 toolCall/toolResult/thinking/details/diff/summary/custom/header；stat 变化重试≤2 次否则 `SESSION_CHANGED`，稳定截断标 `truncated.sessions`/`SESSION_TRUNCATED`，坏行 `SESSION_CORRUPT`，缺失 `SESSION_MISSING`；默认不调用 sessionReader（spy 断言）。
- 隐私：每个文本条目过 `scrubCredentialShapes` + registry 并集 `redactWithSnapshot/containsWithSnapshot` + `path-fold` + 静态违规规则；任一失败抛 `DIAG_PRIVACY_VERIFY_FAILED`（错误不携带秘密原文，仅规则类别/位置）；`redaction.verified=true` 仅在全部通过后写；`excluded` 列表固定；`manifest.scope` 含 `problemCode/includeSessions/keepFileNames/sessionIds`；`containsSensitive=includeSessions===true`。
- Writer：`dialog.showSaveDialog` 仅 main；请求不传路径；目标同目录 `.<bundleId>.partial`（0600）→ fsync → 直接 `rename(partial,target)`；仅 `EPERM/EEXIST/EBUSY` fallback：先写并 fsync `dataDir/diagnostics/pending-replace.json`（0600，仅恢复元数据）→ `copyFile(target,bak)`+校验（**copy 不 move**）→ rename partial → 验证 target bytes/sha → 删 bak/journal；`recoverPendingReplace()` 启动+每次导出前；staging `os.tmpdir()/sparkii-diag-<uuid>` 0700 + `staging.marker`（appId/dataDir/pid/createdAt/opId）；同 dataDir 死 pid 立即清、其他 dataDir/外来 marker 不删；取消/失败无半截/partial/staging；`showDiagnosticsInFolder(bundleId)` 仅内存 Map `bundleId→filePath`，不落盘/日志/审计/错误；错误映射 `ENOSPC→DIAG_DISK_FULL`、`EACCES/EPERM→DIAG_PERMISSION_DENIED`、`EBUSY/EEXIST→DIAG_WRITE_FAILED`。
- `previewToken`（`diagnostics-export-service.ts`）+ IPC：token 128-bit 随机、内存 Map ≤64；`{requestHash,range,window{from,to,clamped},issuedAt,expiresAt(10min),state:'unused'|'in_flight'|'used',problemFingerprint?}`；预览签发固定窗口（1h/24h/7d 秒级 `to`；problem = `[firstSeen-5m,lastSeen+5m]` 封顶 7d/不超 now 并标 clamped）；导出入口仅接受 `unused` 原子置 `in_flight`，requestHash/range/token 校验，禁止 renderer 传 window；失败回 `unused`，成功 `used`；`in_flight/used`→`DIAG_BUSY`/`DIAG_INVALID_REQUEST`；单飞锁在保存框前抢；审计 `diagnostics.bundle.exported|failed|canceled` 写紧凑摘要 ≤500 字符（`compactJson` v/b/f/t/r/s/k/n/z/pc/c/cx/e，无路径/文件名/内容）；历史 `listDiagnosticsExports` 从 audit `action LIKE 'diagnostics.bundle.%'` 容错解析最近 5 条。
- `export-path.ts`：`SPARKII_E2E_EXPORT_DIR` 及所有 `SPARKII_E2E_*`（`ipc/app.ts:610`、`ipc/document.ts:139-141`、`export-path.ts:11`）改为仅 `!app.isPackaged` 生效；`resolveExportPath` 保持旧 3 参测试兼容；诊断导出用独立 `resolveDiagnosticsSavePath`（不开放 renderer 路径）。

### 5.7 B6：IPC 拆分融合与 channel 快照

- 删除 `apps/desktop/electron/main/ipc/app.ts:1002-1010` 的 `sparkii:diagnostics` handler、`ipc/index.ts` `IPC_CHANNEL_ORDER` 中对应项（`:150` 附近）、`preload/api.ts:175`、`preload/api-types.ts:1086`、`SettingsView.tsx:94,581` 的调用；同步 `audit-export.test.ts:61,75-77,117` 的 mock/断言（保持「App 不调用 `api.diagnostics()`」语义）、`runtime-provision.test.ts:290-?` 改为验证新 snapshot/recentLogs 不 spawn `verifyRuntime`。
- 新增 `apps/desktop/electron/main/ipc/diagnostics.ts`（导出 registrar，注册顺序确定），并在 `ipc/index.ts` 的 `IPC_CHANNEL_ORDER` 加入（建议放在原 `sparkii:diagnostics` 位置附近，实际顺序以最终实现为准并更新 fixture），新增 6 个 channel：
  1. `sparkii:recentLogs`（参数 `{limit?:1..200,from?,to?}`，main 校验，日志 pending/blocking 时受控失败/占位）
  2. `sparkii:diagnosticsPreview`（请求 `DiagnosticsExportRequest` → `DiagnosticsPreview`，含 `previewToken`）
  3. `sparkii:diagnosticsListSessions`（→ `{sessionId,updatedAt}[]`，无标题/文件名/路径/messageCount）
  4. `sparkii:diagnosticsExport`（`{request,previewToken}` → `DiagnosticsExportResult`；save dialog 仅 main）
  5. `sparkii:listDiagnosticsExports`（→ 最近 5 条历史，来自 audit）
  6. `sparkii:showDiagnosticsInFolder`（`{bundleId}` → `{ok}`，拒绝任意路径）
- 现有 `sparkii:listErrorsPage`/`sparkii:listErrorPage`/`sparkii:listErrors`/`sparkii:appendError` 等 168 个 channel 行为不变；`appendError` 白名单扩展 `sessionId?`，绝不信任 renderer `fingerprint/read/messageTemplate`（现有 `ipc/app.ts:1016-1035` 白名单保持）。
- 快照：`apps/desktop/test/fixtures/ipc-channel-snapshot.json` 更新 `count: 174`（169−1+6）、`channels` 有序数组、`updateChannels` 12 不变、`keyErrorCodes` 不变；`ipc-channel-snapshot.test.ts` 标题/断言 `169`→174（按实际顺序），静态正则提取与 runtime 注册顺序均等于 fixture；`ipc-source-helper.ts` 已自动读取 `ipc.ts + ipc/*.ts`，无需改。
- Preload/types：`apps/desktop/electron/preload/api-types.ts` 删除 `diagnostics()`（`:1086`），新增 `Diagnostics*` 类型（可从 `apps/desktop/shared/diagnostics/types.ts` re-export）与 `SparkiiApi` 方法；`ErrorPage.nextOffset` 由可选改必需（`:177-183`）；`appendError` 入参补 `sessionId?`（`:1130`）；`ErrorRecord` 可补 `traceId?/sessionId?`（展示/去重，不入包）；`api.ts` 对应实现替换（`:175`, `:196-202`）。
- `ipc/index.ts:198-225` 的重复/计数自检保持（会自动捕获漏项/重复）。

### 5.8 B6：UI 入口、导出向导、错误中心

- **账号抽屉（主入口）**：`packages/ui/src/patterns/Shell.tsx:563-705` 在「应用设置」上方新增 section：
  - 标题 `遇到问题？`；主按钮 `反馈问题`（点击关闭抽屉并打开导出对话框）；副文案 `导出诊断包发给支持，默认不含对话内容和文件名`；**托管态（`:564-630`）与本机未登录态（`:632-666`）都渲染**。
  - Shell props 增加可选 `onOpenDiagnosticsExport?: (opts?: {problemCode?: string}) => void`，由 `apps/desktop/src/App.tsx` 注入（不破坏现有调用/单测）。
- **设置→关于**：`apps/desktop/src/shell/SettingsView.tsx:1052-1064` 四行信息下加「反馈与支持」卡片（`反馈问题` 主按钮 + `导出诊断包` 次按钮同对话框）；**设置→账号与平台** `:924` 顶部同样挂卡片，覆盖 owner「关于账号」两种可能指代（字面不存在见 §11 可疑点 4）。
- **设置→运行→诊断**：`SettingsView.tsx:981-1020` 从「高级选项」提升为独立诊断区块：`导出诊断包…` 按钮、最近 5 次导出历史（`listDiagnosticsExports`）、`刷新运行日志` 改走 `recentLogs({limit:100})`（不再 `api.diagnostics()`；继续保留最近 100 行展示能力）。
- **导出对话框** `apps/desktop/src/diagnostics/DiagnosticsExportDialog.tsx`（`Modal` 原语，三态配置/导出中/结果）：
  - 范围：`最近 1 小时 / 最近 24 小时（默认）/ 最近 7 天 / 按问题编号`（输入 `^E-(?:[0-9A-F]{12}|[0-9A-F]{16})$`，不存在/歧义行内错误禁导出）。
  - 包含项默认全部 OFF：`[ ] 包含选中会话的已脱敏对话`（开启后调 `diagnosticsListSessions`，显示 `会话 <id 前 8 位> · 更新时间`，1–5 个必选）；`[ ] 在会话内容中保留文件名`（仅上项开启后可用，文案明确只影响会话正文；events/errors/summary/manifest/diagnostics 仍不含文件名）；只读排除声明（平台票/API Key/密码/Cookie/钥匙串/连接器凭据/默认排除项）。
  - 预览：时间窗、问题数/事件数/日志段数、预计大小、问题编号×次数、缺失源 warnings/blocking；「诊断包保存在本机，需要你自行发给支持；不会自动上传」。
  - 导出：main 弹保存对话框；忙态禁用防连点；取消 `DIAG_CANCELED` 回配置不报错；成功显示保存路径/大小/编号/「在文件夹中显示」/「再导一份」；失败常驻 `role="alert"`（`aria-live="assertive"`、风险色 token、不自动消失、可关闭、重试、错误码+问题编号+查看通知），同时写错误中心（`recordErrorSafe`）与审计 failed；不留下 zip/partial/staging。
- **错误中心与错误提示**：
  - `packages/ui/src/patterns/ErrorCenter.tsx`：面板顶部加 `导出诊断包…`；每张卡片加 `复制编号`（已有 `error-problem-code`）与 `导出此问题`（预填 `problemCode`）；`copyProblemCode`（`:530-537`）处理 rejected Promise/异常并显示可见「复制失败」，不假装成功；卡片继续显示 `×N`/首末时间/展开详情（现有 371 能力保留）。
  - `ErrorProvider` 扩展：`load` 不再用 deprecated `api.listErrors()`（`App.tsx:149` 当前 `load: () => api.listErrors()` 会触发 prune，改为 `loadPage`/`listErrorsPage` 或移除依赖）；`reportError` append 失败显示常驻/可关闭错误提示（`ErrorNotice`），不空 catch；`nextOffset` 消费保持（`ErrorCenter.tsx:355,450` 已用 `page.nextOffset`，preload 类型改必需）；保留 5s toast、99+/aria、hidden 600 组 reconcile 测试。
  - 新增 `packages/ui/src/patterns/ErrorNotice.tsx`：`role="alert"`/`aria-live="assertive"`、浅/深色对比度≥4.5:1、不自动消失、可关闭、消息+问题编号（复制）+可选错误码+重试/查看通知/导出；先接入诊断导出失败、聊天发送/流式失败、文档解析失败、设置保存失败、更新失败（`UpdateDialog.tsx`/`SettingsUpdatePane.tsx` 复用，保持 `update-failure.ts` 既有文案映射）。
- **App 装配**：`apps/desktop/src/App.tsx` 持有唯一 `DiagnosticsExportDialog` 状态（含 `initialProblemCode`），向 `Shell`/`SettingsView`/`ErrorCenterPanel` 传 `onExportDiagnostics`；`runtime_error`/`error-updated` 转发保留权威 `problemCode/fingerprint/traceId`（371 现有 `ipc/context.ts:1450-1454` 已带 `problemCode`）；审计导出路径（`App.tsx:536-546` 附近）**不动**，`audit-export.test.ts` 保持。

### 5.9 数据迁移/存储/日志 journal/隐私登记兼容

- **唯一迁移 owner**：371 的 `error-store-migrations.ts` + `ERROR_STORE_SCHEMA_VERSION=2` 继续唯一；372 不新增/不修改 schema 列、不新增 `problem_code` 列、不写第二套迁移。`errors.jsonl` 直接读现有 13 列聚合表（`error-store.ts:39-65`）。
- **372 新增持久化**（全部非数据库/可清理）：
  - staging：`os.tmpdir()/sparkii-diag-<uuid>/`（0700，`staging.marker` 0600）；
  - 覆盖恢复：`<dataDir>/diagnostics/pending-replace.json`（0600，无内容/秘密，只恢复用）；
  - 审计元数据：复用 `AuditStore` 写 `diagnostics.bundle.exported|failed|canceled`；
  - 如启用非记忆秘密协调器：`<dataDir>/privacy-register-journal.json`（0600，仅 hash/expected patterns + keyRef，无明文）；
  - 不新增第二套导出历史存储（从 audit 投影）。
- **与 371 共享核心边界**：372 只调用 `problemIdentity/normalizeMessageTemplate/resolveProblemCodes/normalizeErrorCode/resolveSourceIdentity`（`problem-identity.ts`）、`ErrorStore.listPage/listReadOnly/listFingerprintsReadOnly/redactTexts`、`recordError/recordErrorSafe/onErrorRecorded`；绝不定义第二个 `dedupeKey`/指纹/计数/迁移；`errors.jsonl` 每 fingerprint 一行直接来自 `readProblemsWindow`；`problemCode` 用全库 `resolveProblemCodes`（碰撞 12→16，16 仍歧义按 v2.4 §2.1 拒绝/要求完整 fingerprint）。
- **privacy/隐私登记兼容**：
  - 不改变 `privacy-redactions.json` 顶层格式（`privacy-redactions.ts:394-435` 写 `{version:1,patterns,characters,physicalNewline}`；旧 reader 可读）；audit 保留 legacy `{patterns,characters}`（`audit.ts:408-435`）并兼容读取；不自动迁移 audit registry（只读 loader 支持两种）。
  - worker 导出前后不得写/改任何 registry、`.initialized`、pending/journal/state 文件；测试断言所有源 registry/DB 字节/mtime/文件列表不变。
  - 健康门：预览/导出前检查真实 pending 文件（`scrubPaths` 各 base 的 pending/journal/prev/marker/state；memory `privacy-pending/`、`.privacy-write-block.json`、`privacyJournalFailure`；register journal 若存在）与 `health.privacyRecoveryFailed`，任一未恢复 → `DIAG_PRIVACY_VERIFY_FAILED`/`DIAG_ERROR_STORE_UNAVAILABLE`（可重试、错误中心有编号），绝不读取/导出未验证数据；`recentLogs` 在 blocking 状态下返回受控失败而非原始日志。
- **日志 journal 兼容**：保留现有 `scrub-state` 的 pending/journal/prev/marker/state 文件名与恢复顺序（`logger.ts:602-676`、`runtime.ts:883-947`）；新增 `event()` 行与旧 log 行同段共存；`applyRedactionPatterns` 复用同一 pending/冻结段流程，不引入 v2.4 的 `.rewrite-journal.json` v3 第二套文件；`redactSession` 继续按 `sessionIdHashes`（`scrub-state.ts:783-799`）删除，比设计明文 targetSessionId 更严格，保持。

---

## 6. 371 共享补丁 C-01..C-17 在 main（9e3f2145）落地核对

> 结论：C-01..C-08（371 PR #247 核心）基本已落地；C-09/C-12 由 perf P0-A 以 scrub-state 模型落地（与 v2.4 文件名不同但语义等价）；C-10/C-15/C-16/C-17 部分或未落地；C-11/C-13/C-14 未落地。372 不复制已有实现。

| 补丁 | v2.4 要求摘要 | main 现状（file:line） | 0.2.6 动作 |
|---|---|---|---|
| C-01 | 身份函数/导出 | 已落地：`problem-identity.ts:11-16,79-166,201-331`（`problemIdentity/problemCodeOf/resolveProblemCodes/PROBLEM_CODE_RE/...`） | 仅 C-11 增量；不复制 |
| C-02 | source→component/errorCode 三段规则 | 已落地：`problem-identity.ts:94-150`（已知表/slug/nonASCII/unknown） | 不动 |
| C-03 | ErrorStore v2 schema/唯一迁移器/schema parity | 已落地：`error-store-migrations.ts:21,306`；`error-store.ts:174-199`；测试 `error-store-v2.test.ts` | 不动；372 只读 SELECT |
| C-04 | upsert/append 自动身份/read 冷却 | 已落地：`error-store.ts:258-370` | 不动 |
| C-05 | `listPage` 必需 + `nextOffset`；纯 SELECT 只读查询 | 后端已落地：`error-store.ts:59-66,411-455`；preload `ErrorPage.nextOffset?` 仍可选（`api-types.ts:177-183`） | B6 把 preload 改为必需；保留 deprecated `list()` 语义 |
| C-06 | `recordError/recordErrorSafe/onErrorRecorded` | 已落地：`error-store.ts:155-162,728-853`；`error-recorder.ts` | 372 只加 sink 订阅写 `error.recorded` |
| C-07 | `redactTexts` 全列/保留聚合索引 | 已落地并由 P0-A 升级为 scrub-state 全列回填：`error-store.ts:488-617`；pending 恢复 `:629-669` | 不动；新增只读模块不构造 ErrorStore |
| C-08 | 迁移 storm 折叠/旧 JSONL marker 中性化 | 已落地：`error-store-migrations.ts:211-303`；`session-content-policy.ts`（历史） | 不动 |
| C-09 | ErrorStore pending(expected set) + `applyRedactionPatterns` + 恢复 fail-closed | **以 scrub-state 模型基本落地**：`error-store.ts:167-178`（`scrubBasePath=${dbPath}.scrub`）、`:534-617`（pending/generation/registry/全列验证）、`:618-669`（`registerAndBackfill/recoverPendingIfNeeded/hasBlocking/hasPending/recoverPendingScrub`）；**差异**：pending 文件是 `${dbPath}.scrub-pending.json` 等而非 `${dbPath}.redaction-pending.json`；无独立 `applyRedactionPatterns` 公开方法（内部等价） | 不重写；如需 hash-only 恢复，加薄封装或复用 `preparePendingForNewGeneration`/pending；健康快照读 `hasPendingScrub/hasBlockingPrivacyCorruption`；补 pending 写失败/恢复测试（若现有覆盖不足） |
| C-10 | Audit/ChatSession/Memory 同构 pending+apply+getPatternSet；MemoryService 保留明文 pending 单一删除源 | **Audit 已落地**：`audit.ts:1088-1235`（`redactTexts/Cooperative/registerAndBackfill/hasPendingBackfill/hasBlockingPrivacyCorruption/recoverPendingScrub`）、`buildRegistrationPlan` `:900-987`；**ChatSession 未**：`chat-session-store.ts:54` `scrubBase:null`，`:328-332` 只 `registerRedactions`；**MemoryStore 未**：`memory/store.ts:1524-1553` 仅 SQLite；**MemoryService 明文 pending 已存在**：`memory/service.ts:117-240,1137-1268` | B3 补 ChatSession pending/回填/恢复（只脱敏不删除）；MemoryStore 按 C-17；MemoryService 明文 `privacy-pending` 保持唯一删除恢复源，不新增并行 journal；Audit 不动 |
| C-11 | `problem-identity` 加裸 `sk-` 对齐共享规则/golden | **未落地**：`problem-identity.ts:190-195` 无裸 `sk-`；`logger.ts:314-320` 仅 3 形状；无 `shared/diagnostics/privacy-rules.mjs` | B2 落地共享规则 + 两处对齐 + golden/正反 fixture |
| C-12 | 文档/类型确认 `recordErrorSafe`/`nextOffset`/meta.sessionId | 已落地：`error-store.ts:91-96,155-162,356-370,806-850`；`listPage` 含 nextOffset `:411-428`；`ErrorPage.nextOffset?` preload 需改必需 | B6 类型收口 |
| C-13 | 独立只读 `diagnostics/error-store-readonly.ts` | **未落地**；现有 `listReadOnly/listFingerprintsReadOnly` 是实例方法（`error-store.ts:431-455`），构造器会迁移/恢复 | B4 新增只读模块（不 import/构造 ErrorStore） |
| C-14 | `privacy-redactions.ts` 导出 PatternSet/build/merge/openReadOnly/loadPatternSet/loadAuditPatternSet/head-tail 等 | **未按 v2.4 落地**；当前脱敏核心在 `packages/approval/src/redaction-core.ts`（`RedactionSnapshot`/`redactionVariants`/`registerTexts`/`snapshotFromParts`/`redactWithSnapshot`/`findMatches`），pending 模型在 `scrub-state.ts`；`privacy-redactions.ts` 只有实例 API（`persistRegistry:394`、`registerWithResult:455`、`preparePendingForNewGeneration:537` 等），构造器在 patterns>0 缺 `.initialized` 时会写 tombstone（`:164`） | B1/B2 不复制 PatternSet；新增 `diagnostics/registry-readonly.ts` 只读 loader（privacy-v1 + audit legacy + audit DB 表并集），复用 `RedactionSnapshot`；`scrubCredentials`/problem-identity 共享 `privacy-rules.mjs` |
| C-15 | Audit 只读适配（legacy registry + DB 两表并集）、`createReadOnlySnapshot`、pending/rollback 兼容 | **部分落地**：Audit pending/协作回填已落地（`audit.ts:1088-1235`），registry 仍是 legacy `{patterns,characters}`（`loadRegistry:379-406`、`persistRegistry:408-435`），WAL `:315`；**缺**只读 loader 与 `createReadOnlySnapshot`（策略 B 需要时才加） | B4 audit-readonly + gate 策略 A/B；若选 B 才加 `createReadOnlySnapshot`（需批准改 `audit.ts`）；不破坏 archive/compact/rollback 测试（`packages/approval/test/audit.test.ts`） |
| C-16 | Logger v2：`event()` typed raw、轮转/journal、hash-only `applyRedactionPatterns`、5 形状、recent/range | **部分落地**：段轮转/后台 scrub/`redactSession`/`redactMemoryPromptLogs`/`registerSecretWithJournal`/`flushPendingScrub`/健康 getter/`export()` 已存在（`logger.ts` 见 §2/§5.2）；**缺** `event()`/typed 行/`SCHEMA_KEYS` 扩展/`applyRedactionPatterns`/`recentLogs/exportRange`/5 形状；现有实现是 `scrub-state` 冻结段模型而非 v2.4 journal v3 | B2 只增量补齐；不重写现有轮转/后台 scrub；不缩小段大小（除非 §11 批准） |
| C-17 | MemoryStore truth 文件全量脱敏（pending/身份 fence/commitTruthBatch/SQLite/FTS） | **未落地**：`memory/store.ts:1524-1553` 仅 SQLite；truth 重写范式只在 `deleteMemoryEntriesBySession`（`:1717-1809`）；无 scrubBase/pending | B3 落地；高风险，需 owner 批准 + 全套 memory 回归 + 磁盘字节/崩溃测试；不批准则如实缩减验收并在 §11 记录 |

---

## 7. 稳定性/功能不回归证明（逐条）

| 领域 | 必须保持的既有语义（证据） | 372/380 改动的隔离/兼容措施 | 必须回归的测试面 |
|---|---|---|---|
| 隐私 fail-closed | `PrivacyRedactions` 校验/registry/tombstone（`privacy-redactions.ts:113-166,394-435`）；`outputPreservesSecret`/`redactWithSnapshot` 输出仍含 pattern 即抛（`logger.ts:310-402`、`redaction-core.ts:252-275`）；scrub-state 损坏/未知 pending 抛 `PRIVACY_PENDING_UNKNOWN`/`PRIVACY_SCRUB_JOURNAL_CORRUPT`（`scrub-state.ts:68-82`）；pending/blocking 时各 store 拒绝/阻断 | 只读 loader 不写盘、校验失败即 `DIAG_PRIVACY_VERIFY_FAILED`；worker/export 前 health gate；不修改现有 store 的 registry/pending 语义；新增 C-17 走既有 `commitTruthBatch`/身份 fence | `privacy-redactions.test.ts`、`logger.test.ts`、`logger-journal.test.ts`、`scrub-journal-recovery.test.ts`、`privacy-recovery-schedule.test.ts`、`memory-r8/memory-round7/memory-service/memory-truth-batch/memory-audit`、`error-store-redaction.test.ts`、`packages/approval/test/audit.test.ts`、新增 diagnostics 隐私否定测试 |
| 日志分段/轮转/后台 scrub 与 journal 恢复 | `MAX_LOG_BYTES=16MiB`×5 段（`logger.ts:87-89`）；段命名/迁移 `.1..4`（`:154-262`）；冻结段+后台 scrub（`:1131-1388`）；`flushPendingScrub`/`log` 写失败不抛（`:819-884,1389`）；R8 竞态测试；目录路径不抛/export `''`；`export()` 4MiB 有界 | `event()` 复用同一写入/脱敏/轮转/scrub 路径；raw 行新增 `kind:'diag'`，旧 `{ts,level,msg,ctx}` 行不改；不新增第二套 journal 文件；`recentLogs` 只读有界且受健康门控制；`applyRedactionPatterns` 复用 scrub-state | `logger.test.ts`、`logger-journal.test.ts`、`scrub-journal-recovery.test.ts`、性能/超时基准；新增 `event()` 行/轮转/raw schema/超大占位/apply hash-only 测试 |
| 审计链/错误中心/告警风暴 | 371 聚合/`ErrorProvider` reconcile/乐观合并/`nextOffset`/99+/600 组（`error-store.ts`、`ErrorCenter.tsx`、`error-center-reconcile.test.tsx`）；`recordErrorSafe` 不触发 sink、`onErrorRecorded` 只给身份/trace（`error-store.ts:155,806`）；update 审计限流/镜像（`update/audit.ts:40-94`、`update-bootstrap.ts:81-116`）；item 380 消除旧包误导告警 | 372 不定义第二套 fingerprint/聚合；只新增 sink 订阅 + UI 导出动作 + `error.recorded`；`reportError` 失败显示提示不丢弃；item 380 只豁免 `version<=current` 的本地保留包，不改 update 镜像/限流 | `error-store.test.ts`、`error-store-v2.test.ts`、`error-store-redaction.test.ts`、`error-center*.test.tsx`、`error-recorder`、`update-*.test.ts`、`update-bootstrap.test.ts` |
| 审计分片/compact/archive | P1-4 协作分片：`AuditStore.archive` `audit.ts:1313-1512`、`compactReadHistory` `:1778+`、`MaintenanceScheduler`（`maintenance/scheduler.ts`）、锁/幂等/重试/并发 append；WAL `:315`；registry legacy | 诊断包只读 SELECT/快照；不调用 `archive/compact/exportJsonl`；不持有归档锁、不写 PRAGMA；worker 在子线程打开只读连接或读快照，避免阻塞主线程 | `audit-archive-idempotency.test.ts`、`audit-coalesce-resume.test.ts`、`audit-maintenance-perf.test.ts`、`maintenance-cooperative.test.ts`、`audit-query/view/export` 测试、`packages/approval/test/audit.test.ts` |
| 更新 R1/鉴权源/签名链/ABORTED/seq 检测 | `verifier.ts:369-382` remote seq/nonce/version/minSupported；`local-artifacts.ts` 双签名/manifest/包体 sha512；`service.ts` R1 鉴权源（`update/auth.ts`、未登录不自动检查）、`sessionGeneration`/`scanAbort`/ABORTED（`service.ts:1494-1627`）、`startupScan` floorUntrusted 不删包（`:1544-1546`）；`pruneRetained` 保留当前版本包（`installer.ts:1348-1424`） | item 380 只在 `scanPending` 内对已验签+完整性通过的 `version<=currentVersion` 返回 RETAINED_OLD；不改 `verifier.ts`；不改 `scanOpts`；install 路径不传 retain flag；不触碰 auth/baseUrl/state 写入 | `update/local-artifacts.test.ts`、`update/verifier.test.ts`、`update/service.test.ts`、`update-auth-source.test.ts`、`update-platform-source.test.ts`、`update-background-scan.test.ts`、`update-state-mirror.test.ts`、`update-version-*`、`update-ipc.test.ts`、`update-dialog/status-ui` |
| IPC 169 既有 channel 行为 | `IPC_CHANNEL_ORDER` 169 顺序、`ipc-channel-snapshot.json`、`ipc-channel-snapshot.test.ts`、同 Runtime 二次注册抛错（`ipc/index.ts:198-225`）；`ipc-source-helper.ts` 读 `ipc.ts+ipc/*.ts`；`ipc.test.ts`、`contract-*`、`update-ipc`、`runtime-provision` 等 | 新通道集中 `ipc/diagnostics.ts` 并登记顺序；删除旧 `sparkii:diagnostics` 是设计明确决定（对应测试同步改，不悄悄保留）；其余 168 通道不动；`appendError` 只加可选字段 | `ipc-channel-snapshot.test.ts`、`ipc.test.ts`、`ipc` 源码断言测试（legacy-shell/arch/p0b/approval workflow 等）、`audit-export.test.ts`、`runtime-provision.test.ts`、`settings-*` |
| 线程/worker 安全 | 主进程 Node 单线程 + `worker_threads`/`utilityProcess` 既有 Electron 主进程结构；`better-sqlite3` 原生模块已打在 asar/unpacked；Pi runtime fork/utility 传输（`runtime.ts`） | worker 仅读 staging/数据目录白名单路径，不跟随 symlink；不阻塞主线程（gate 验证 event-loop）；取消/超时/崩溃清理；staging 0600/0700；不写源 DB | worker gate 六步记录、worker 生命周期/取消/崩溃测试、`p1-build-packaging.test.ts`、asar smoke、主线程 lag 基准 |
| 打包 extraResources/licenses | `electron-builder.config.mjs:41-57` extraResources 三项/文档解析 licenses/watchdog；`afterPack` prune/assert（`prune-packaged-artifacts.mjs` 保留 LICENSE/NOTICE 与 document-parse 四项）；`p1-build-packaging.test.ts`；`p1-dependency-matrix.test.ts` 32 依赖；`build-main.mjs` external 不能乱加 | 新增 worker entry 不改变 main/preload/pi-runtime 产物契约；worker external 仅必须项；`yauzl@3.2.0` 仅根 devDependency（不进 asar，供支持脚本）；更新 lock/许可记录；不删除既有 extraResources | `p1-build-packaging.test.ts`、`p1-dependency-matrix.test.ts`、`package` 构建机 `pnpm dist` + 安装/升级 smoke、`prune` 断言、`verify-release` 不回归 |

---

## 8. 否定式断言（可证伪测试）清单

> 每条都必须能在实现前写出失败断言（或对旧代码先红），实现后绿；不允许只测正路径。

**Item 380**
1. 0.2.4 seq15 + current 0.2.5 + lastSeen16 → `scanPending` 不删包、返回 `[]`、`audit.append` 0 次（无 `update.verify-failed`）。
2. 0.2.6 seq15（新版本回退）+ lastSeen16 → 删除 + `update.verify-failed`（SEQUENCE_REGRESSION）。
3. remote `verifyAndSelect` seq15 < lastSeen16 → `SEQUENCE_REGRESSION` + 审计（不放松）。
4. retained 旧包签名/包体篡改 → 删除 + 审计（不能被当作保留豁免）。
5. `installUpdate('0.2.4')`（current 0.2.5）→ 非 ok，不进入安装事务。
6. 旧包同 seq nonce 不一致不误报；新版本同 seq nonce 不一致仍 `NONCE_MISMATCH`。
7. scan abort → 包保留、无审计；`floorUntrusted` → 不删包。

**372 隐私/诊断包**
8. 默认导出 zip 扫描：不含任何会话正文、文档文件名、工具输出/文档正文；zip 条目无 `sessions/` 目录项（JSZip `createFolders:false`）。
9. `includeSessions=false` 时 builder 从未调用 sessionReader（spy/静态断言）；开启但未选 sessionIds → `DIAG_INVALID_REQUEST`；选 1–5 个后只含选中会话投影（无 toolResult/thinking/system/附件/标题/真实路径）。
10. `keepFileNames=true` 时仅 `sessions/*.jsonl` 可保留 basename，events/errors/summary/manifest/diagnostics 仍无文件名；绝对路径/`<USER>/<DATA>`/凭据在两种取值下均不出现。
11. 向日志/errors/audit/会话 fixture 注入 `sk-spk-`、`spk_`、裸 `sk-`、`Bearer`、`api_key=...`、`password:...`、平台票/userinfo/`C:\Users\alice\...`/`机密标书.docx` → 任何选项（含 includeSessions+keepFileNames）zip 均无明文；违规时抛 `DIAG_PRIVACY_VERIFY_FAILED`，目标目录无 zip/`.partial`/staging，错误记录只含错误码/规则域不含秘密。
12. 存在任一 `scrub-state` pending/journal/state 异常、memory `privacy-pending`/`.privacy-write-block.json`/`privacyJournalFailure`、或 `health.privacyRecoveryFailed=true` → preview/export 拒绝（fail-closed），不读未验证数据。
13. `errors.db` 导出前后字节/mtime/行数/同目录文件列表不变（无 `-wal/-shm`）；只读模块不构造 ErrorStore、不 import ErrorStore；预置 31 天旧行不被 `prune`。
14. audit.db 策略 A：只读 SELECT 不改数据行；允许 `-shm/-wal` 但不执行 `PRAGMA journal_mode/checkpoint/DDL`；策略 B：源字节不变、快照导出后删除无残留；`audit-readonly` 不 SELECT `payload_summary/resource/model_route/platform/sandbox_version`。
15. audit 投影：`decision:'executed'`→`other`、真实 OS 用户名/`update-service`/`artifact-pipeline` actor→`other`、非法 risk/scope→`other/unknown`、payloadSummary/含路径/邮箱字段不出现在 events.jsonl。
16. previewToken：延迟 5s/10min−1s 导出成功且 window/审计=预览；request 篡改/额外 `window`/过期/`used` 复用/并发同 token → 拒绝且另一请求 `DIAG_BUSY`；失败回 `unused` 可重试；`problem` 不存在/碰撞歧义/被删拒绝；`range:'1h'` 无法塞入 7d 内容。
17. summary/manifest/errors/events 最坏夹具：500 问题×5×128B traceIds、512 中文字符模板 5000 组、>5000 组、单行 >8KiB；断言各文件 ≤ 上限、`summaryProblemsOmitted=counts.problems-listed`、omitted=0 不输出 omitted 行、`manifestSha256` 与 zip 内 manifest 一致、manifest 超限时重建 zip 后仍一致。
18. Builder→`verify-bundle.mjs`：合法（含/不含 sessions）通过；篡改 sha/删必选/未知主版本/未知条目/目录条目/symlink/zip bomb/路径穿越/重复/坏 CRC 全部拒绝；verify 拒绝 `events.jsonl` 出现 `msg/ctx`；共享 `privacy-rules`/`path-fold` 与 builder parity。
19. `ErrorStore` 问题编号：重启重开同一 DB → 同一 fingerprint/problemCode；同 fingerprint 连续 append 1000 次 → 1 行 `occurrences=1000`、`unreadGroups=1`；不同 fingerprint 2 组；12 位碰撞扩 16；16 位仍撞按规则拒绝；`problem_code` 不落列（schema 断言）。
20. Logger `event()` raw 行无 `msg/ctx`；旧 `{ts,level,msg,ctx}` 行投影为 `kind:'log'`/`legacy.unclassified` 且无原文；`error.recorded` 顶层字段可被 worker 采集 traceIds。
21. 写入/重写/轮转/后台 scrub 既有恢复测试全绿；新增 `applyRedactionPatterns` hash-only 崩溃/失败 fail-closed；C-11 三处凭据 fixture 命中子串一致（`sk-learn` 不误杀）。
22. IPC：删除 `sparkii:diagnostics` 后旧通道不可调用；新 174 通道顺序/snapshot/无重复/二次注册抛错；`appendError` 伪造 `fingerprint/read/messageTemplate` 被忽略；`recentLogs` 有界且 blocking 不泄明文；旧 168 通道行为与 update 12 通道不变。
23. UI：默认范围 24h、会话/文件名两项默认 OFF；不勾选时预览/导出不含会话；勾选 1–5 个后才带且显示 `会话 <id前8位> · 更新时间`（无标题/文件名）；失败区 `role="alert"` 不自动消失、可关闭、含错误码+问题编号+重试；成功显示编号/大小/位置/在文件夹中显示；剪贴板 rejected Promise 显示复制失败；账号抽屉两身份分支都有「反馈问题」。
24. E2E 隔离：`SPARKII_DATA_DIR`/`--user-data-dir`/AppData 指向临时目录并断言真实 `C:/Users/YDJ/AppData`（或测试机真实 AppData）未被读写；导出不发起网络请求（mock net/fetch 0 次）；`SPARKII_E2E_*` 仅 `!app.isPackaged` 生效。
25. 更新/R1：未登录不自动检查、`source:'platform'`/手动源行为不变；登出/换号 `sessionGeneration` 中止在途检查且不回写旧状态（`update-background-scan.test.ts`、`update-auth-source.test.ts` 保持）；`update.verify-failed` 仍镜像且限流。
26. 打包/依赖：`pnpm dist` 后 extraResources/licenses 仍在（document-parse 四项、runtime tools/windows-sandbox/watchdog）；prune 不删 LICENSE/NOTICE；根 `yauzl@3.2.0` MIT 记录、`pnpm-lock.yaml` 更新；worker entry 不破坏 main/preload/pi-runtime 契约；`p1-build-packaging`/`p1-dependency-matrix`/`ipc-channel-snapshot` 全绿。

---

## 9. 测试/验收门槛

### 9.1 每批最低门槛
- `pnpm typecheck`（全部 workspace）EXIT=0；
- `pnpm lint` 0 errors（warnings 不高于基线 129；新增文件尽量 0 新 warning）；
- 受影响定向单测全绿（每批列明文件）；
- 涉及 IPC 的批次：`ipc-channel-snapshot.test.ts` + `ipc.test.ts` + 源码扫描体系全绿；
- 涉及隐私/日志/存储的批次：`logger.test.ts`、`logger-journal.test.ts`、`scrub-journal-recovery.test.ts`、`privacy-recovery-schedule.test.ts`、`privacy-redactions.test.ts`、`error-store*.test.ts`、`error-center*.test.tsx`、`memory-r8-regression.test.ts`、`memory-round7-regression.test.ts`、`memory-service.test.ts`、`memory-truth-batch.test.ts`、`memory-audit-regression.test.ts`、`packages/approval/test/audit.test.ts`、`packages/approval/test/gate.test.ts` 全绿；
- 涉及更新/380：`apps/desktop/test/update/**`、`update-*.test.ts`、`update-bootstrap.test.ts` 全绿；
- `pnpm --filter @sparkii/desktop build:main` + `smoke:pi-runtime` + `build:renderer`（`check-renderer-bundle OK`）；涉及 build/打包的批次额外 `p1-build-packaging`/`p1-dependency-matrix`。

### 9.2 全量门槛（最终 B7）
- 全量 8 shard 基线：`pnpm exec vitest run --maxWorkers=4 --shard=N/8 --testTimeout=20000`（N=1..8，两两并发），总文件数基线为 601；记录 pass/fail/skip；已知环境基线失败（`windows-sandbox-spike` ACL、`contract-ocr-noise`/`document-structure` OCR fixture SHA、`pi-runtime-pool-skill-isolation` 本机 `~/.agents`，见 `docs/design/performance/2026-12-30-p1-test-report-independent.md`）与并行超时/hook timeout 必须逐项隔离复跑证明与本次改动无交集，并在洁净 CI 上复跑留档；**新增测试必须 0 skipped/0 放宽**。若本机与 CI 环境不同，以洁净 CI 全绿为准。
- 新增/修改测试必须覆盖 §8 全部否定式断言。
- 真实 `pnpm dist` + packaged smoke（worker/native/asar、audit WAL、extraResources/licenses、安装/升级 smoke）在构建机/测试机执行并留记录；本机缺打包大输入时按 P1 报告口径记录待构建机门禁（不得用文档替代实际验收才声称可发生产）。
- E2E（Playwright Electron，隔离数据目录）：场景至少覆盖：(a) 账号抽屉反馈问题→默认预览不含会话/文件名→导出→解压白名单/无秘密/无正文/无文件名→设置→诊断历史；(b) 注入隐私失败/DB 不可用→常驻错误区+问题编号+无 zip/partial/staging+错误中心记录；(c) 错误卡片「导出此问题」→按编号导出只含该问题 trace 链；(d) 勾选会话正文/文件名后才带且只影响会话正文；(e) 断网/mock net 0 上传；(f) 重启后问题编号稳定、同指纹去重；(g) 0.2.4 seq15 旧包含 0.2.5 无 `UPDATE_VERIFY_FAILED` 误告警而新版本 seq 回退仍被拒。
- Worker gate 六步结果（dev+packaged asar+WAL audit+fallback 决策/命令/版本/输出）记录在 `docs/operations/diagnostics-bundle.md` 与 PR。

---

## 10. 实施提交顺序与分批合入边界

1. **commit 0（本任务，仅文档）**：`docs/design/diagnostics/{design-diagnostics-bundle-v2.4.md,final-review-design-diagnostics-v2.4.md,2026-12-31-0-2-6-implementation-plan.md}`；不 push/不 PR。
2. **batch B0（item 380，独立）**：`local-artifacts.ts` + 相关测试（更新旧断言 + 新增 §8.1-7）。合入边界：只影响 update 本地扫描；回归 `apps/desktop/test/update/**` 与 update 相关测试。可与 372 并行审核但建议先合。
3. **batch B1（372 共享纯模块 + C-11）**：`shared/diagnostics/*`、`problem-identity.ts`（bare sk- + golden）、`logger.ts` `scrubCredentials` 5 形状、`diagnostics/registry-readonly.ts`；测试：privacy-rules/golden parity/registry read-only（无写盘、legacy audit/表并集、缺 tombstone failClosed）。不改任何 store 写路径。
4. **batch B2（Logger 增量 + error.recorded）**：`Logger.event/SCHEMA_KEYS/applyRedactionPatterns/privacyHealth/recentLogs/exportRange`、`onErrorRecorded` sink 装配（`main/index.ts`/`runtime.ts`）；测试：raw schema/轮转共存/旧投影/`logger.test.ts`/`logger-journal`/`scrub-journal-recovery`/`privacy-recovery-schedule` 全绿 + 新测试。合入边界：不改现有 `log()`/轮转/后台 scrub 语义。
5. **batch B3（共享存储隐私剩余 C-10/C-17 + provider/RAG 登记；需 owner 批准）**：`chat-session-store.ts`、`memory/store.ts`、`memory/service.ts`、`runtime.ts`（onSecret/setKey/registerExistingKnownKeys/恢复顺序/health）、可选的 `privacy-coordinator.ts`；测试：新增 pending/恢复/truth 磁盘字节/崩溃/注册覆盖 + 旧 memory/audit/logger/privacy 回归。若未获批准，跳过并记录验收缩减/风险，不声称 C-10/C-17 完成。
6. **batch B4（只读 DB/snapshot/health + worker gate）**：`diagnostics/error-store-readonly.ts`、`diagnostics/audit-readonly.ts`、`diagnostics/diagnostics-snapshot.ts`；先只做 gate spike 并记录 A/B/C 结论；测试：真实类型 fixture、errors 字节不变、audit A/B、health 聚合与 fail-closed、payload 无路径/自由文本。**gate 未通过前不展开 worker 业务实现**（按 gate 选 fallback）。
7. **batch B5（worker/bundle/verify/writer/export service）**：`diagnostics-worker.ts/client`、`bundle-builder.ts`、`bundle-writer.ts`、`diagnostics-export-service.ts`、`export-history.ts`、`trace-context.ts`、`scripts/diagnostics/{verify-bundle,bundle-reader}.mjs`、根 `package.json`/`pnpm-lock.yaml`（yauzl）、`build-main.mjs` worker entry；测试：§8.8-18/22 + 崩溃注入 + 性能预算 + `p1-build-packaging`/`p1-dependency-matrix` 适配。
8. **batch B6（IPC 拆分融合 + preload + UI + E2E）**：`ipc/diagnostics.ts`、`ipc/index.ts` 顺序、`ipc/app.ts` 删旧 diagnostics、snapshot fixture/test、preload `api.ts`/`api-types.ts`、`ErrorCenter.tsx`/`ErrorNotice.tsx`/`Shell.tsx`/`App.tsx`/`SettingsView.tsx`/`UpdateDialog.tsx`/`SettingsUpdatePane.tsx`（仅入口/常驻错误，不改 update 状态机）、`SettingsView` 测试 mock、`audit-export.test.ts`/`runtime-provision.test.ts` 同步；测试：§8.19-24 + `settings-*`/`error-center*`/`ipc*` + E2E 隔离。合入边界：IPC 变更与 UI 同批（旧 diagnostics 删除不能先于 `SettingsView` 迁移）。
9. **batch B7（文档/最终验收/P0b 清单）**：`docs/operations/diagnostics-bundle.md`、gate/验收报告、P0b 遗留 issue 列表；全量 8 shard、typecheck/lint/build、E2E、打包机 `pnpm dist` + 测试机/生产安装 smoke。

**合入/审核规则**：每批独立 commit（或每批 1–2 个逻辑 commit），批次结束提交审核/测试记录；不得把 B3（共享存储）与 B0（更新）混在一起；产品代码实施必须在 owner/架构师对 §11 关键点拍板后开始。

---

## 11. 需架构师重点审的可疑点 / 待拍板项

1. **Logger 段大小与预算冲突**：main 已是 `MAX_LOG_BYTES=16 MiB × 5`（`logger.ts:87-89`，P0-A 性能/恢复基线），v2.4 按 `2 MiB × 5` 设计并给出「10MiB rewrite ≤150ms CI≤250ms」预算。改小会触碰 P0-A 测试/容量语义，保留则重写/worker 扫描最坏 80 MiB。建议 0.2.6 **保留 16MiB×5**，把诊断窗口读取与 scrub 重写预算按实测调整并在报告记录；请架构师裁决是否允许缩小段上限。
2. **C-10/C-17 改共享存储的批准边界**：v2.4 §1.4 要求 owner 明确批准 372 修改 `chat-session-store.ts`、`memory/store.ts`、`memory/service.ts`、`packages/approval/src/audit.ts`；未批准则 C-10/C-17 不能声称完成。尤其 **MemoryStore truth 文件重写**（`memory/user.json`/agents/projects/episodes 等）风险最高、涉及身份 fence/truth-batch；是否允许在 0.2.6 做，还是把 C-17 移出并明确记录隐私缺口？请拍板。
3. **C-14 模型变更**：v2.4 的 `PatternSet/buildPatternSet/openReadOnly/loadAuditPatternSet` 在 main 已被 `RedactionSnapshot`/`scrub-state` 取代；本计划不新增 PatternSet 第二套，改为只读 loader + 现有 pending。请确认此偏差可接受（避免与 P0-A 双实现/双 pending 命名），以及 `PrivacyRedactions` 构造器「缺 `.initialized` 且 patterns>0 自动写 tombstone」与只读导出「缺 tombstone failClosed」的语义分歧处理（只在诊断只读 loader 中 failClosed，不改原构造器）。
4. **「关于账号」字面入口**：仓库中没有字面「关于账号」（`Shell.tsx` 是账号抽屉，`SettingsView.tsx` 是设置→关于 / 账号与平台）。本计划在**账号抽屉 + 设置→关于 + 设置→账号与平台**三处都放「反馈问题/导出诊断包」，请 owner 确认是否过度或指定唯一主入口。
5. **P0b 是否确定不进 0.2.6**：v2.4 把 P0b 列为「仍属 P0 交付范围，第二批」。本计划建议 0.2.6 只交付 P0a，理由见 §3.2；请架构师/owner 确认，以免验收口径冲突。
6. **audit.db 只读策略 A/B**：main 的 audit.db 是 WAL 且主进程长期持连接、P1 维护分片；策略 A（worker readonly 打开同库，允许 `-shm` 被读锁更新）需在 Windows 打包/只读目录实测，若 gate 失败需改 `packages/approval/src/audit.ts` 加 `createReadOnlySnapshot`（需批准改共享包）。请确认 gate 失败时允许的 fallback 与验收标准（源数据不变 vs 字节/mtime 的表述按 v2.4 §8.2 分库断言）。
7. **非记忆秘密协调器/Provider key 登记范围**：当前 `runtime.ts:213-248` 保存 provider/RAG key 完全不登记隐私，`onSecret` 只覆盖平台 LLM。0.2.6 是否纳入「启动枚举所有内置/自定义 provider key + RAG key 登记 + hash-only 恢复 journal」？若纳入，需确认 `privacy-register-journal.json` 无明文格式与启动恢复顺序；若不纳入，需明确记录「升级前旧 key 可能残留在旧本地日志/错误中、但导出投影会 scrub」的已知限制。
8. **ErrorStore scrub-state 与 v2.4 pending 文件/接口偏差**：main 的 `${db}.scrub-pending.json` 等与 v2.4 `${db}.redaction-pending.json` 不同，且没有独立 `applyRedactionPatterns` 公共方法。本计划选择适配现状；若架构师/fixture 必须按 v2.4 文件名/API 验收，需要在 ErrorStore/Logger 加兼容别名（不建议做双写）。请确认。
9. **item 380 的保留分类是否覆盖过期**：本计划让 `version <= currentVersion` 的已验签+完整性通过的旧包跳过 expiresAt/sequence/nonce/version（全部安装门禁），避免过期后仍被删+告警；若只允许跳过 sequence 回归而保留 expiresAt/`VERSION_BLOCKED` 行为，则现有 0.2.4 检查 0.2.5 仍会因 `VERSION_BLOCKED` 被删+告警（不满足 owner「不误删、不写误导告警」）。请确认按本计划整体归类为 RETAINED_OLD，或明确过期旧包允许清理但需改告警文案/不镜像到错误中心。
10. **IPC 169→174 的 channel 数量/命名与旧 diagnostics 删除**：设计明确删除旧 `sparkii:diagnostics`，但 P0-B/性能报告曾把 `sparkii:diagnostics.runtime` 缓存作为验收点（`runtime-provision.test.ts:291`、`docs/design/performance/2026-12-30-p0b-test-report.md`）。删除后需把「runtime 缓存不 spawn」验收迁到 `diagnosticsPreview`/snapshot；请确认允许修改该既有测试与快照（以及 169 计数变更），并提供最终 channel 白名单是否包含 `diagnosticsListSessions`（本计划 6 个新通道）。
11. **UI/错误中心范围**：v2.4 §4.3 要求 `ErrorNotice` 覆盖聊天/导出/更新/设置/文档解析/诊断；本计划仅在 P0a 接入诊断导出、聊天/文档解析/设置/更新失败复用（不改 update 状态机与文案），完整 update/审批/平台事件留 P0b。请确认 0.2.6 的 UI 验收口径。
12. **ProblemSummary/诊断包隐私细节**：`errors.jsonl.messageTemplate` 来自 371 `normalizeMessageTemplate`（512 字符 `…` 截断）；当前 `error-store.ts:258-...` 在 upsert 时已对展示 message/template 做归一化，但旧历史行的 `message_template` 可能含裸 `sk-`/旧 marker；本计划在 worker 投影时统一 `scrubCredentialShapes` + registry 二次校验（不改 fingerprint/历史），请确认验证规则不会误杀合法中文/模板 token（特别是 `<QUOTED>`/`<URL>`/`<EMAIL>`/`<TIME>`/`<HEX>` 与 512 截断 `…`）。
13. **`verify-bundle.mjs` 依赖形态**：v2.4 owner 裁决根 devDependency `yauzl@3.2.0`；请确认根 `package.json` 新增 devDependency 是否需要同步更新许可清单/`pnpm-lock.yaml` 审计脚本（当前仓库无统一 THIRD_PARTY 文件；`apps/desktop/scripts/dependency-matrix.mjs` 只扫 desktop package.json，根依赖不在其矩阵内），以及 CI 是否允许根 devDependency 变更。
