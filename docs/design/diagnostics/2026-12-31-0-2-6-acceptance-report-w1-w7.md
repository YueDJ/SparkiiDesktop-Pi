# 0.2.6 W1–W7 实施与验收报告（诊断 P0a 最小安全版 + 外围）

日期：2026-12-31（实施记录）
分支：`YueDJ/release-0-2-6`（本地 commits，未 push / 未开 PR）
依据：`docs/design/diagnostics/2026-12-31-0-2-6-implementation-plan-v5.md`、`docs/design/diagnostics/design-diagnostics-bundle-v2.4.md`、`docs/design/diagnostics/2026-12-31-0-2-6-plan-review-v5.md`；W0 报告 `docs/design/diagnostics/2026-12-31-0-2-6-test-report-w0.md`。

## 0. Owner 范围裁定与签字记录

- 依据：plan v5 头部第 6 条与 §11.1 所载 **Desktop Owner（产品）2026-12-31 任务单确认**：0.2.6 仅采用最小安全范围（P0a 最小安全版 + item 380 + item 381），**C-10/C-17/provider-coordinator/P0b 登记后续版本**；残余风险为既有行为、0.2.6 不加重、不新增泄露面。
- **待补真实编号/原文**：本仓库现有材料只含 plan v5 对 owner 确认的转述，未包含独立任务单编号/原文或产品签字文件；按 plan v5 §11.1，真实任务单编号/原文需在 PR/发布记录中附上（**发布可追踪性项，非代码阻塞；未伪造编号/签字**）。
- 授权例外：仅对 `apps/desktop/electron/main/memory/service.ts` 做 plan 授权的只读 `privacyHealthSnapshot()` 与 deferred logger sink 调用点区分；未改 `chat-session-store.ts`、`memory/store.ts`、`packages/approval/src/audit.ts` 的存储/真值语义。

## 1. 提交清单（本地）

| 批次 | Commit | 主题 |
| --- | --- | --- |
| W0-A | `1adfc334` | item 381 CJS default unwrap + 三轨产物测试 + smoke |
| W0-B | `d4605d62` | item 380 scanPending 保留旧版 pending 包 |
| W0 fix | `9d52490e` | 381 smoke CLI 相对路径按 cwd（review B1） |
| W0 docs | `4ae3a2d3` / `a6d05f5d` / `5f544c0c` | W0 报告/复核/计划文档 |
| W1 | `0cd5ec94` | shared diagnostics schema/privacy/path-fold + 只读 registry loader |
| W2 | `ae30c869` | C-11 裸 `sk-` 形状对齐 + golden |
| W3 | `8db31232` | Logger typed event/recentLogs/health/deferred + `error.recorded` sink |
| W4 | `7b6ea290` | 只读 errors/audit + snapshot/health + MemoryService 最小隐私接口/deferred sink |
| W5 | `284e93af` | worker/bundle builder/writer/verify/export service + yauzl + worker entry |
| W6 | `417849a4` | IPC 174 通道拆分/preload/导出对话框/ErrorCenter/ErrorNotice/反馈入口/SettingsView recentLogs |
| W7 | 见本提交 | 文档/验收/最终门槛记录 + W5 隐私终检补强（见 §6 偏差） |

## 2. 各批次落地摘要

### W1 — 共享纯模块与只读 registry
- `apps/desktop/shared/diagnostics/{schema.mjs,schema.d.mts,privacy-rules.mjs,privacy-rules.d.mts,path-fold.mjs,path-fold.d.mts,types.ts}`：固定文件名/事件字段/attrs/上限/正则/枚举、5 种凭据形状与静态违规扫描、`<USER>/<DATA>/<WORKDIR>/<PATH>/<FILE>` 折叠与 `keepFileNames` 域语义、DTO 类型。
- `diagnostics/registry-readonly.ts`：隐私 registry v1 六分支只读校验（不写 marker/tombstone、精确 `.initialized` 内容、普通单链接文件校验、错误不含内容/路径）、audit legacy registry + DB 表并集、snapshot union。
- 测试：`test/diagnostics/{privacy-rules,registry-readonly}.test.ts`（13 passed）。

### W2 — C-11 裸 `sk-` 对齐
- `problem-identity.ts` 的凭据模式改为从 shared `CREDENTIAL_SHAPES` 派生，新增裸 `sk-` 形状（`sk-learn` 不误杀、平台票不冲突），更新 golden 与 parity 测试（9 passed）。

### W3 — Logger + error.recorded
- `logger.ts` 增量：typed `event()` 原始行（schema 校验、白名单、无 msg/ctx）、固定 16MiB×5 与轮转、`scrubCredentials` 改用 shared 5 形状、`privacyHealth()`、跨段 `recentLogs()` 安全 DTO（≤200 行/1MiB/64KiB 行、legacy 安全 summary、无 sessionId/msg/ctx、fail-closed）、统一 session selector（顶层+旧 ctx）、`redactSessionDeferred` O(1) pending + 首屏后 scrub、pending 时 export/redactLines fail-closed 占位。
- `diagnostics/error-recorded-sink.ts` + `runtime.ts` 注册：`error.recorded` 仅写元数据（无 message），异常不影响报错。
- 测试：`logger-event-typed.test.ts`（6 passed）；既有 logger/journal/隐私套件（75/76 初次，1 条重负载 UTF-8 测试在默认 5s 超时下偶发，单独 `--testTimeout=20000` 通过，非回归）。

### W4 — 只读 DB / snapshot / health + Memory 最小接口
- `error-store-readonly.ts`（不 import/构造 ErrorStore，readonly+query_only，问题窗口与全库 problem code，31 天旧行不 prune）、`audit-readonly.ts`（策略 A WAL-aware，只 SELECT 白名单列，不读自由文本列，有限重试）、`diagnostics-snapshot.ts`（真实来源 DTO，只读健康门，无路径/自由文本，runtime 用缓存验证不 spawn）。
- `memory/service.ts` 最小授权：`privacyHealthSnapshot()`（分离隐私专属 `privacyRecoveryWarnings` 与普通 `recoveryWarnings`、数组拷贝）、`registerPendingPrivacySinks({deferLogger})` 启动用 `redactSessionDeferred`、交互式/失败路径同步 `redactSession`。
- 测试：W4 diagnostics 4 文件 10 passed；memory-service/memory-r8 71 passed；memory-round7/memory-truth-batch 87 passed。

### W5 — Worker / bundle / verify / export service
- `diagnostics-worker.ts` + client（常驻 worker_threads、jobId 取消、超时重建、gate/export）、`bundle-builder.ts`（schema v1、事件优先级/预算、trace map ≤5、errors 5000/2MiB、summary≤100/256KiB、manifest≤500/256KiB、sessions 1–5 安全读取/投影、JSZip `createFolders:false`、全条目 fail-closed 隐私终检）、`bundle-writer.ts`（partial fsync→direct rename，EPERM/EEXIST/EBUSY fallback journal+copy bak、crash recovery、staging marker/sweep、错误码映射）、`diagnostics-export-service.ts`（previewToken 10min/≤64 单次使用、窗口冻结、保存对话框仅 main、单飞锁、审计摘要、recentBundles 内存 Map、错误中心记录）、`export-history.ts`（≤500B 紧凑摘要/容错最近 5 条）、`trace-context.ts`。
- `scripts/diagnostics/{bundle-reader,verify-bundle}.mjs`（yauzl 根 devDependency、只读 CRC/白名单/zip-bomb/路径/结构/隐私校验，CLI `VERIFY_OK|VERIFY_FAILED`）；`build-main.mjs` 增加 `dist-electron/main/diagnostics-worker.js`。
- 测试：`test/diagnostics` 50 passed（builder→verify 合法/篡改/msg/ctx/未知/目录、writer 崩溃恢复/错误映射/staging、export-service token/并发/取消/重试/审计/历史、worker gate/export/路径拒绝、CLI/reader）；后续 W7 补强隐私终检后 `diagnostics` 64 passed。

### W6 — IPC / preload / UI
- 删除旧 `sparkii:diagnostics`，新增 `ipc/diagnostics.ts` 6 通道并登记 `IPC_CHANNEL_ORDER`：`recentLogs`、`diagnosticsPreview`、`diagnosticsListSessions`、`diagnosticsExport`、`listDiagnosticsExports`、`showDiagnosticsInFolder`；快照 fixture 169→**174**，静态/运行时/fixture 一致。
- 主进程接线：`DiagnosticsExportService` per-runtime 单例，主进程保存对话框，session resolve 走 `ChatSessionStore.rawPiSessionFile(id,true)` 且校验文件存在；启动 `recoverPendingReplace`/`sweepStaleStaging`；`recentLogs` 有界 + 隐私 gate；`SPARKII_E2E_*` 全部加 `!app.isPackaged` 门禁（`export-path` 旧 3 参兼容）。
- Preload：删除 `diagnostics()`；新增 6 方法及类型；`ErrorPage.nextOffset` 必填；`ErrorRecord` 可补 `traceId/sessionId`；`appendError` 接受 `sessionId?`（仅白名单字段）。
- UI：账号抽屉两身份分支新增「遇到问题？/反馈问题」主入口；设置→关于、设置→账号与平台新增反馈/导出卡片；设置→运行→诊断接入最近 5 次导出历史与 `recentLogs` 安全 DTO 渲染（typed event/component/errorCode、legacy summary、错误码/消息、真正空态）；新增 `DiagnosticsExportDialog`（范围默认 24h、会话/文件名默认 OFF、会话 1–8 位+更新时间、预览窗口/计数/问题、previewToken 导出、取消回配置、成功路径/大小/编号/文件夹/再导、失败常驻 alert+错误码+问题编号+重试/关闭/查看通知）；`ErrorCenterPanel` 顶部导出、单卡导出此问题、复制失败可见；`ErrorProvider` 改 `listErrorsPage` 不调用旧 `listErrors`、append 失败常驻可关闭 `ErrorNotice`；`ErrorNotice` 组件（role=alert/aria-live=assertive/不自动消失/复制失败可见）；UpdateDialog 失败接入 ErrorNotice。
- 测试：新增 `ipc-diagnostics.test.ts`（3）、`diagnostics-export-dialog.test.tsx`（5）、`diagnostics-ui.test.tsx`（6）；既有 settings/error-center/audit-export/runtime-provision/preload/ipc 快照等 24 文件 **154 passed**。

## 3. 验证门槛与实测记录

### 3.1 构建与静态检查（本机 2026-12-31，Windows x64，Node v26.14.0）

| 门槛 | 命令 | 结果 |
| --- | --- | --- |
| Typecheck | `pnpm typecheck` | **exit 0**（全部 workspace done；最后修复 `bundle-builder.ts` 的 `RedactionSnapshot` 类型后重跑通过） |
| Lint | `pnpm exec eslint .` | **exit 0，0 errors / 144 warnings**（warning 为仓库既有未使用变量/测试基线；新诊断代码仅 1 条未使用变量 warning，无新增 error） |
| Main build | `pnpm --filter @sparkii/desktop build:main` | **exit 0**；98 main chunks；产出 `dist-electron/main/diagnostics-worker.js`；main/preload/pi-runtime 均成功 |
| Renderer build | `pnpm --filter @sparkii/desktop build:renderer` | **exit 0**；`check-renderer-bundle OK: no Node-only markers in renderer assets` |
| p1 打包/依赖 | `vitest run p1-build-packaging.test.ts p1-dependency-matrix.test.ts smoke-doc-parse-paths.test.ts` | **3 files / 22 passed** |

### 3.2 定向最终验证

命令：
```bash
pnpm exec vitest run apps/desktop/test/diagnostics apps/desktop/test/diagnostics-export-dialog.test.tsx apps/desktop/test/diagnostics-ui.test.tsx apps/desktop/test/ipc-channel-snapshot.test.ts apps/desktop/test/preload-api.test.ts apps/desktop/test/settings-redesign.test.tsx apps/desktop/test/settings.test.tsx apps/desktop/test/settings-view.test.tsx apps/desktop/test/error-center.test.tsx apps/desktop/test/error-center-shell.test.tsx apps/desktop/test/error-center-reconcile.test.tsx apps/desktop/test/audit-export.test.ts apps/desktop/test/runtime-provision.test.ts apps/desktop/test/p1-build-packaging.test.ts apps/desktop/test/smoke-doc-parse-paths.test.ts apps/desktop/test/logger-event-typed.test.ts apps/desktop/test/logger-journal.test.ts --testTimeout=40000
```
结果：**28 test files / 206 tests 全通过**（exit 0；duration 63.05s）。后续仅修 `bundle-builder.ts` 终检函数类型签名后重跑：
`vitest run diagnostics/bundle-builder.test.ts p1-build-packaging.test.ts smoke-doc-parse-paths.test.ts --testTimeout=60000` → **3 files / 26 tests 全通过**（含 builder→verify 合法/篡改/msg-ctx/未知/目录/隐私终检、p1 三轨与路径测试）。
- diagnostics 子集 14 文件 **64 passed**（新增 W1–W5 全部诊断测试，含隐私终检负例、builder/writer/export/worker/verify）。
- W6 新增/迁移套件：ipc-diagnostics 3、diagnostics-export-dialog 5、diagnostics-ui 6、ipc-channel-snapshot 4（174 通道）、preload-api 3、settings/error-center/audit-export/runtime-provision 等全部通过。
- 其他定向历史套件在完整分片内通过（update 目录、logger、error-store、memory、approval/audit 等无新增失败）。

### 3.3 全量 8 分片记录（`vitest run --shard=i/8`）

| Shard | Test files | Tests passed | Failed | Skipped | 分类（失败均已在单独重跑验证） |
| --- | --- | --- | --- | --- | --- |
| 1 | 78 (1 failed file) | 1118 | 7 | 1 | 全部为 `tender-radar-analysis-progress.test.tsx` 5s 并行超时；单独 `--maxWorkers=1 --testTimeout=30000` **18/18 通过** |
| 2 | 78 (5 failed files) | 930 | 7 | 0 | audit-maintenance-perf / project-source-lookup×2 / table-manuscript / tender-radar-detail-level / windows-sandbox-spike×2 并行超时或 ACL；单独重跑全部通过（2+8+46+1+8 tests） |
| 3 | 78 (8 failed files) | 880 | 17 | 6 | attachments/bid-writing-setup-layout(钩子超时)/knowledge-scrub-p1/logger-journal×2/memory-unified-approval/radar-annotations×2/tender-radar-chat-privacy×2(断言在污染条件下误报)/tender-radar-surface×8；单独重跑全部通过 |
| 4 | 77 (4 failed files) | 896 | 6 | 0 | bid-writing-material-import / radar-ia-redesign / tender-radar-chat-panel×2 / tender-radar-p1-1b-p1-3-ui×2；单独重跑全部通过 |
| 5 | 77 (5 failed files) | 769 | 5 | 3 | figure-quality-geometry(钩子超时)/chat-fork-allowlist/host-shell×2/privacy-redactions/tender-radar-context-switching；单独重跑全部通过 |
| 6 | 77 (2 failed files) | 855 | 2 | 4 | **contract-ocr-noise 1 条 OCR fixture SHA 基线失败**；tender-radar-detail-fixes 超时单独通过 |
| 7 | 77 (3 failed files) | 1002 | 3 | 0 | **pi-runtime-pool-skill-isolation 1 条 `~/.agents` 技能基线失败**；contract-ui-regression / tender-radar-tools 超时单独通过 |
| 8 | 77 (3 failed files) | 901 | 4 | 0 | **document-structure 2 条 CamScanner OCR fixture SHA 基线失败**；radar-p1-2-read-path-archive / tender-radar-truth 超时单独通过 |
| **合计** | **619 files（585 passed / 31 failed files / 3 skipped；其中 28 个失败文件为并行超时/钩子超时/ACL，单独重跑全绿）** | **7351** | **51** | **14** | **最终归类：4 条已登记基线失败（3 文件）+ 47 条环境/并行超时（单独重跑全绿）；无 W1–W7 新增回归** |

- 单独重跑验证：31 个分片失败文件逐一以 `vitest run <file> --testTimeout=30000 --maxWorkers=1` 重跑：**28 文件全绿**（含 47 条超时/污染断言用例）；仅 3 文件保持失败且与 W0 报告基线一致：`contract-ocr-noise.test.ts`（1）、`document-structure.test.ts`（2）、`packages/agent-host/test/pi-runtime-pool-skill-isolation.test.ts`（1，本机 `~/.agents` 技能被发现），共 4 条基线失败。
- 与 W0 历史报告口径（604 文件/7325 tests）相比，本次 619 文件/7416 tests（分片统计口径含 packages/ui 等；仅作类别参照），无新增测试文件缺失。

### 3.4 W0 既有门槛（引用）

- item 381 三轨：`p1-build-packaging.test.ts` 15/15（含轨道 B/C/381-7 护栏）及路径/helper 3 文件 21/21；packaged build 后 `smoke-doc-parse-bundle.mjs --app-out apps/desktop/out/win-unpacked` 实跑通过（`SMOKE_DOC_PARSE_PACKAGED_IPC_OK` / `SMOKE_DOC_PARSE_BUNDLE_OK`）。
- item 380：update 定向套件 local-artifacts/service/update-auth-source 等全绿（27/39+/28）。
- W0 报告与记录：`docs/design/diagnostics/2026-12-31-0-2-6-test-report-w0.md`。

## 4. 范围映射（不声称完整 v2.4 P0a）

同 `docs/operations/diagnostics-bundle.md` §6：0.2.6 不含 P0b/C-10/C-14 hash-only/C-16 hash-only/C-17/provider-coordinator/Audit 策略 B；残余风险为既有行为、不加重、不新增泄露面。

## 5. 已知基线/限制

- 既有基线失败按 W0 报告分类：`document-structure.test.ts` 2 条 CamScanner OCR fixture SHA 断言（期望 `155cb14d...` 实际 `946dea76...`）；`~/.agents` 技能隔离 1 条；并行偶发超时（`chat-fork-allowlist`、logger UTF-8 重负载、hook/suite 超时、`windows-sandbox-spike` ACL）在隔离复跑通过。
- 本机缺 `runtime/portable-git.7z.exe`、`runtime/document-parse/sparkii-document-parse.7z.exe`、`runtime/tools/*` 等打包大输入，**未执行 `pnpm dist`**；W0 已验证 `--dir` 产物 + item 381 packaged IPC smoke；W5 worker packaged asar gate 待构建机记录（§5.4 命令）。
- W7 隐私终检补强：W5 builder 在生成 zip 前对 manifest/summary/events/errors/diagnostics/environment/README/sessions 全条做 `containsWithSnapshot` + 静态违规终检，任一失败抛 `DIAG_PRIVACY_VERIFY_FAILED`。

## 6. 偏差/风险/未完成

- Owner 任务单编号/原文/签字记录尚未附上（见 §0），需产品在 PR/发布前补齐。
- 构建机 `pnpm dist` + W5 packaged asar gate + 安装/升级 smoke 未在本机执行（环境缺 runtime 大输入），作为发布门槛保留。
- 偏离说明：W5 初版提交 `284e93af` 未包含最终全条目隐私终检，W7 提交补齐（不影响 W5 既有测试）；`verify-bundle.mjs` 压缩比防护对 ≥4 MiB 条目生效以避免合法高重复 JSONL 误杀。
- 性能基线：item 380 旧包 8MiB scan ~34ms（W0 已记录）；Logger 16MiB×5 启动预算未新增独立 `logger-budget-16m.test.ts`（既有 logger/journal 测试与 W3 行为测试通过，`recentLogs` 跨段有界实现），如需释放前严格性能签字需在构建机补测。
