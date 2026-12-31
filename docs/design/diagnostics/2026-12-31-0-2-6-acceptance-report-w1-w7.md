# 0.2.6 W1–W7 实施与验收报告（诊断 P0a 最小安全版 + 外围）

日期：2026-12-31（实施记录）
分支：`YueDJ/release-0-2-6`（本地 commits，未 push / 未开 PR）
依据：`docs/design/diagnostics/2026-12-31-0-2-6-implementation-plan-v5.md`、`docs/design/diagnostics/design-diagnostics-bundle-v2.4.md`、`docs/design/diagnostics/2026-12-31-0-2-6-plan-review-v5.md`；W0 报告 `docs/design/diagnostics/2026-12-31-0-2-6-test-report-w0.md`。

## 0. Owner 范围裁定与签字记录

- 依据：plan v5 头部第 6 条与 §11.1 所载 **产品负责人 Desktop Owner 于 2026-12-31 给出代行验收签署**（最小安全范围：P0a 最小安全版 + item 381 + item 380；**C-10/C-17/provider-coordinator/P0b 登记后续版本**；残余风险为既有行为、0.2.6 不加重、不新增泄露面）。本报告如实记录该代行验收签署，**不伪造 owner 签名/任务单号**。
- **当前状态：owner 真机验收待做**（产品负责人对构建机/真机安装、升级、真实数据样本的最终验收尚未执行；本机仅完成实现者/自动化验收与隔离打包/asar gate）。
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
| W7 | `1050bc93` | 文档/验收/最终门槛记录 + W5 隐私终检补强 |
| Review B1 | `babd7928` | 引号/书名号/JSON/转义文件名与 POSIX 路径 tokenizer 修复 + logger 终检 + verify CLI 正例 + legacy snapshot 路径清理 |
| Review B5 | `2a624914` | bundle-writer 先写 journal 再创建 partial；失败/崩溃/非法 journal 残留清理测试 |
| Review B4 | `b83ebd2a` | 导出失败返回/显示新记录 problemCode；ErrorNotice 接入聊天发送/文档解析/设置保存/SettingsUpdatePane/UpdateDialog |
| Review B3 | `9fefc81a` | `logger-budget-16m.test.ts`（5×16MiB）+ recentLogs/scrub/redaction 性能修复 + memory deferred 去重 |
| Review B2 | `af1bdbe5` | p1 worker/asar 断言 + `smoke-diagnostics-packaged.mjs` 真实 packaged/asar worker gate |
| Review B7 | `0c3624d5` | 隔离 Playwright E2E (a)-(g) + WAL audit registry 只读重试 |
| Review hardening | `e5852fa1` | B1/B3 终检/缓存/测试稳定性与 lint 清理 |
| B6/W7 docs | `b18111bf` | Owner 代行验收签署记录、B1–B7 闭合表、打包/E2E/全量门槛留证与状态更新 |
| r2 BLOCK(4) | `53dde5da` | userinfo 多冒号密码/JSON 闭合标记/fs read spy+1MiB read 预算/E2E Documents 隔离 + B5 生产 backupDirs/truncated journal 恢复 |
| r2 docs | 见本提交 | r2 闭合表与最终 66 文件/7 passed E2E 门槛记录 |
| r3 BLOCK(2) | 见本提交 | userinfo 仅限 authority/正常 URL 邮箱逗号边界不误伤 + JSON quoted-key 凭据 scrub/fail-closed + 回归测试 |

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

### 2.1 结尾审核 B1–B7 修复闭合（head 15ef931a → 本提交）

| 项 | 关闭证据 | 验证 |
| --- | --- | --- |
| B1 隐私 fail-open | `babd7928`+`e5852fa1`：shared `path-fold`/`privacy-rules` tokenizer 纳入 `"'\`《》「」『』【】“”` 与 JSON 转义边；支持带空格引号文件名、JSON 字符串、`《...》`、转义引号与 quoted POSIX 路径；`foldSensitiveText` 用 quoted 规则折叠；`findPrivacyViolations` 同源检测（含 quoted POSIX）；`Logger.sanitizeRecentText` 输出前追加 `findPrivacyViolations` fail-closed 回退；builder/worker/verify 共用同一规则；verify CLI 正例改为完整合法 bundle 断言 exit0/`VERIFY_OK`；移除 legacy `.rewrite-journal`/`redaction-pending` 误阻断路径；quoted filename 负例覆盖 sessions/recentLogs/builder/verify | `privacy-rules`/`bundle-builder`/`logger-event-typed`/`problem-identity` 等 7 文件 43 passed；`logger-budget` 4 passed；bundle-builder 7 tests（含 verify 拒绝 leaked quoted zip） |
| B2 packaged/asar worker gate | `af1bdbe5`：p1-build-packaging 增加 worker 文件/外置依赖/不进 probe 与 prune 保留断言；新增 `apps/desktop/scripts/smoke-diagnostics-packaged.mjs` 真实校验 asar/worker/native/隔离 packaged IPC preview+export+verify+history | 见 §3.4 实测输出：`SMOKE_DIAGNOSTICS_PACKAGED_WORKER_OK`；`smoke-doc-parse-bundle.mjs` 同包 `SMOKE_DOC_PARSE_BUNDLE_OK` |
| B3 logger-budget-16m | `9fefc81a`+`e5852fa1`：新增 `apps/desktop/test/logger-budget-16m.test.ts`（5×16MiB 夹具：启动 ≤50ms、首屏前历史段字节/mtime 不变、recentLogs 100 行 ≤100ms、MemoryService pending deferred sink + flush 删除/裁剪/yield>0/lag ≤100ms、onSecret sync ≤100、无 deferred mock fallback）；修复 recentLogs 增量尾读、scrub 读 fd 复用/字节分批、ASCII 字符集缓存、userinfo 正则灾难回溯、path-fold regex 缓存、Memory 双 deferred 去重 | `logger-budget-16m` 4/4 passed（solo 21–22s）；userinfo/recentLogs 性能回归受单测覆盖 |
| B4 ErrorNotice + 导出失败编号 | `b83ebd2a`：`DiagnosticsExportResult.error.problemCode`；export service 调 `recordErrorSafe` 返回值提取 problemCode 并回传；IPC 返回记录；导出对话框显示新记录 problemCode 并区分目标 problemCode；ErrorNotice 接入 standard-chat 发送失败、SettingsDocumentParsePane、SettingsView 保存失败、SettingsUpdatePane、UpdateDialog（关闭/重试/问题编号） | `diagnostics-export-service`/`diagnostics-export-dialog`/`diagnostics-ui` 等 8 文件 97 passed（B4 专项）；E2E (b) 验证错误中心记录与显示编号一致 |
| B5 pre-journal partial | `2a624914`：writer 先写 fsync journal 再创建目标目录 `.partial`；partial-ready/复制失败清理 partial+journal；成功 direct/fallback 清理 journal；`recoverPendingReplace` 处理 valid prepared partial（完成/清理）与 invalid journal 清理 backupDirs 中孤儿 partial | `bundle-writer` 9 tests（含 partial-ready 抛错、缺源复制失败、prepared 完成/清理、invalid journal 孤儿清理）通过 |
| B6 owner 记录 | 本报告 §0：如实记录产品负责人 Desktop Owner 2026-12-31 代行验收签署，明确 owner 真机验收待做，不伪造签名/任务号 | 文档审查 |
| B7 E2E (a)-(g) | `0c3624d5`：新增 `apps/desktop/e2e/diagnostics.spec.ts`（Playwright Electron，全部隔离 temp dataDir/--user-data-dir，自己 PID/目录，finally fs.rmSync）：(a) 账号抽屉→默认 OFF→导出→zip 白名单/无秘密无正文无文件名→设置诊断历史；(b) 注入 memory privacy write-block→常驻 alert+新问题编号+无 zip/partial/staging+错误中心记录；(c) 错误卡片导出此问题→仅 target fingerprint/trace 链；(d) 会话仅手选后含正文、keepFileNames 仅影响 sessions；(e) renderer http 路由全 abort+main fetch 0 次；(f) 重启后 code/fingerprint 稳定、同指纹去重 occurrences；(g) 0.2.4 seq15 旧包在 current0.2.5/lastSeen16 下保留零审计、0.2.6 seq15 回归拒绝并 `update.verify-failed` | `pnpm --filter @sparkii/desktop exec playwright test e2e/diagnostics.spec.ts --reporter=line` → **7 passed（38.8s）** |

### 2.2 复核 r2 BLOCK(4) 修复闭合（head b18111bf → `53dde5da`）

| 项 | 修复与新增测试 | 验证 |
| --- | --- | --- |
| r2-B1 userinfo 多冒号密码泄露 | `53dde5da`：`privacy-rules.mjs` userinfo 密码类改为允许冒号的 `[^\s@]{1,128}`（有界防回溯），完整消费 scheme/userinfo；`problem-identity` 同步复用；新增 `postgres://user:abc:def:ghi@host/app`、`user:abc:def@host/path`、`https://alice:p:a:s:s@proxy...` scrub/不残留密码片段/findPrivacyViolations 测试；`logger-budget-16m` recentLogs 夹具加入含冒号密码样例并断言 DTO 不泄露。 | `privacy-rules`+`problem-identity`+`bundle-builder` 等 20 tests 通过；`logger-budget-16m` 4/4 通过。 |
| r2-B2 JSON 闭合引号误判 | `53dde5da`：assignment 值类区分 quoted/unquoted（unquoted 在 `"`/`'`/`}` 前停止，保留 JSON 闭合引号）同时保留未脱敏真实值拦截；`ALREADY_REDACTED_RE` 允许可选尾随 JSON 引号/括号/转义引号；新增 JSON 中 `api_key=[已删除]`/`password=[已删除]`/`token=<REDACTED>` 合法且 builder→verify 通过，`api_key=supersecret` 仍拒绝/被 scrub 的测试。 | `bundle-builder` 合法脱敏模板 zip verify 通过；E2E (a) 导出恢复成功。 |
| r2-B3 budget read spy/1MiB | `53dde5da`：`Logger.recentLogs` 改为只读取新增的较早 chunk（不再 slice doubling 重读），实际字节累计计入 `bytesRead` 并受 `RECENT_LOG_BYTES_MAX` 约束；`logger-budget-16m.test.ts` 注入 `node:fs` 同步 API spy，断言 clean/Memory pending/onSecret 在 markFirstPaint 前历史段 sync read 次数/字节=0、historical rewrite（排除 active→historical O(1) freeze）=0；recentLogs 每次实测 readCalls>0 且 readBytes≤1MiB，并新增 from/to 全过滤最坏夹具断言 ≤1MiB。 | `logger-budget-16m` 4/4 passed（solo 约 24s）；定向最终门禁通过。 |
| r2-B4 E2E 真 7/7 + Documents 隔离 + B5 生产恢复 | `53dde5da`：新增 dev-only `SPARKII_E2E_DOCUMENTS_DIR`（`documents-dir.ts`，`!app.isPackaged` 才生效）替换 main 内全部 `app.getPath('documents')` 调用；E2E `launchIsolatedApp` 与重启场景均设临时 documents 并断言无 `BID_IMPORT_CLEANUP` 真实 Documents 污染（另加 `documents-dir.test.ts` 验证打包态忽略 override）；B5 生产调用方 export-service 传入已知 saveDirs/目标目录，invalid journal 还能从原始片段推断 target/partial/bak 目录清理孤儿 partial。 | `pnpm --filter @sparkii/desktop exec playwright test e2e/diagnostics.spec.ts --reporter=line` → **7 passed（30.6s）**；`documents-dir.test.ts` 2 tests；bundle-writer 恢复测试覆盖无 backupDirs 的 truncated journal 清理。 |

### 2.3 复核 r3 BLOCK(2) 修复闭合（head ec4a3e47 → 本提交）

| 项 | 修复与新增测试 | 验证 |
| --- | --- | --- |
| r3-B1 userinfo 误报/边界 | `privacy-rules.mjs` userinfo 拆分 URL 形式（仅 `scheme://user:password@host` 的 authority 内，密码允许冒号且不跨越空白/逗号/中文逗号/@/引号）与裸 `user:password@host` 形式（前后边界 + `mailto:`/`Email:` 等标签负向前瞻）；正常 URL/email 文本不被 scrub/find 误伤；同步修复 `WINDOWS_PATH_RE`/`UNC_PATH_RE`/`WIN_PATH_FOLD_RE`/`UNC_PATH_FOLD_RE` 把 `https://` 误识别为盘符或 UNC 的路径误报；新增 normal URL/email/mailto/中英文逗号边界测试，并保留多冒号密码形态测试。 | `privacy-rules` 8 tests；定向 10 文件 67 passed；E2E 7 passed。 |
| r3-B2 JSON quoted-key 凭据 | `privacy-rules.mjs` assignment 支持标准 JSON quoted-key（如 `{"password":"real secret"}`），scrub 保留 key/引号结构并输出 marker，`findPrivacyViolations`/verify 对真实泄露 fail-closed；`ALREADY_REDACTED_RE` 接受已脱敏 quoted 值且 `scrubCredentialShapes` 幂等（避免二次 scrub 触发日志 fallback）；新增 privacy/profile/bundle-builder sessions/logger recentLogs/logger-budget/verify CLI 对 JSON 凭据的拒绝测试；正常 URL 在折叠后保持原样。 | `privacy-rules`/`problem-identity`/`bundle-builder`/`verify-bundle`/`logger-event-typed` 33 passed；`logger-budget-16m` 4/4；目标 10 文件 67 passed；electron tsc exit 0；E2E 7 passed。 |

说明：E2E (g) 仍是在 Playwright 进程隔离 temp 目录直接执行生产更新校验函数 `scanPending`/`verify` 语义（非真实更新 UI/IPC 路径；release 公钥为构建期编译，避免伪造签名），此范围已在 §6 明示。

### 3.1 构建与静态检查（本机 2026-12-31，Windows x64，Node v26.14.0）

| 门槛 | 命令 | 结果 |
| --- | --- | --- |
| Typecheck | `pnpm typecheck` | **exit 0**（全部 workspace done；B1–B7 后再次通过） |
| Lint | `pnpm exec eslint .` | **exit 0，0 errors / 140 warnings**（r2 修复后；warnings 非阻塞，无新增 error） |
| Main build | `pnpm --filter @sparkii/desktop build:main` | **exit 0**；98 main chunks；产出 `dist-electron/main/diagnostics-worker.js`；`smoke:pi-runtime` 通过 |
| Renderer build | `pnpm --filter @sparkii/desktop build:renderer` | **exit 0**；`check-renderer-bundle OK: no Node-only markers in renderer assets` |
| p1 打包/依赖 | `vitest run p1-build-packaging.test.ts p1-dependency-matrix.test.ts smoke-doc-parse-paths.test.ts` | **3 files / 22 passed** |

### 3.2 定向最终验证

- **r2 修复后最终定向门槛（`--maxWorkers=4`）**：`vitest run` 覆盖 diagnostics 全部、logger-budget-16m、documents-dir、IPC/preload、settings/error-center/chat/audit-export/runtime-provision、p1-build-packaging、update 套件、problem-identity：**66 files / 963 tests：961 passed / 0 failed / 2 skipped（155.61s）**。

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
- **B1–B7 修复后的最终 8 分片复核（N=1..8，`--maxWorkers=4 --testTimeout=20000`）**：620 files / **7431 tests：7410 passed / 7 failed / 14 skipped**；7 条失败中 1 条为 `problem-identity.test.ts` 被 userinfo 正则改动破坏的真实回归（已在 `e5852fa1` 修复并通过 18 tests 复跑）；其余 6 条 = 4 条既有 OCR/skill 基线 + 2 条负载超时（`windows-sandbox-spike` ACL、`document-parse-checksum-lag` 50ms lag），后两者单独 `--maxWorkers=1` 复跑通过。剔除已修复的 problem-identity 后：**7411 passed / 6 failed / 14 skipped**，无未解释失败。
- 与 W0 历史报告口径（604 文件/7325 tests）相比，本次 619 文件/7416 tests（分片统计口径含 packages/ui 等；仅作类别参照），无新增测试文件缺失。

### 3.4 W0 既有门槛（引用）

- item 381 三轨：`p1-build-packaging.test.ts` 15/15（含轨道 B/C/381-7 护栏）及路径/helper 3 文件 21/21；packaged build 后 `smoke-doc-parse-bundle.mjs --app-out apps/desktop/out/win-unpacked` 实跑通过（`SMOKE_DOC_PARSE_PACKAGED_IPC_OK` / `SMOKE_DOC_PARSE_BUNDLE_OK`）。
- item 380：update 定向套件 local-artifacts/service/update-auth-source 等全绿（27/39+/28）。
- W0 报告与记录：`docs/design/diagnostics/2026-12-31-0-2-6-test-report-w0.md`。

### 3.5 B2 packaged/asar worker gate 实测（2026-12-31 本机）

- 从已安装 0.2.5（`C:/Users/YDJ/AppData/Local/Programs/sparkii-desktop/resources`）只读复制打包输入到 gitignored 工作区路径：`runtime/portable-git.7z.exe`（sha256 `ab005663…`）、`runtime/document-parse/sparkii-document-parse.7z.exe`（sha256 `de2e814e…`，与 `checksums.json` 一致）、`runtime/tools/{fd.exe,rg.exe,licenses/*}`、`scripts/sparkii-update-watchdog.exe`；未修改安装目录与 owner 数据。
- 构建：`pnpm --filter @sparkii/desktop build:main` exit 0（98 chunks + worker）、`build:renderer` exit 0（`check-renderer-bundle OK`）、`SPARKII_OUT_DIR=<temp>/sparkii-w7-pack3 electron-builder --dir --win --config electron-builder.config.mjs --publish never` exit 0。
- asar 检查：`12716 files`；含 `dist-electron/main/diagnostics-worker.js` 与 `index.js`；**不含** `dist-electron/meta.json` / `document-parse-probe` / `yauzl`；`app.asar.unpacked/node_modules/better-sqlite3/prebuilds/win32-x64.node` 存在且非空；extraResources 含 runtime/document-parse/tools/license 与 portable-git。
- 真实 packaged IPC 隔离 smoke（`node apps/desktop/scripts/smoke-diagnostics-packaged.mjs --app-out <temp>/sparkii-w7-pack3/win-unpacked`）：预览 token 生成、导出 bundleId/bytes、根 `verify-bundle.mjs` 输出 `VERIFY_OK`、`listDiagnosticsExports` 历史 1 条、错误中心无 diagnostics 导出失败记录，最终 **`SMOKE_DIAGNOSTICS_PACKAGED_WORKER_OK`**（exit 0）。
- 同包复跑 item 381 轨道 A/asar smoke（`smoke-doc-parse-bundle.mjs --app-out ...`）：`12716 files, 98 main chunks`、mammoth/xlsx chunk 形制 OK、probe absent、packaged IPC docx/xlsx/preflight/historical rebuild 全部 OK，`SMOKE_DOC_PARSE_BUNDLE_OK`（exit 0）。
- **仍未执行**：完整 NSIS 安装包 `pnpm dist`（生成安装器/签名/发布清单）与安装/升级 smoke、真实生产机/owner 真机验收（owner 真机验收待做）；本 gate 使用 `electron-builder --dir` 真实 packaged 产物，满足 B2 最小替代验证口径。

## 4. 范围映射（不声称完整 v2.4 P0a）

同 `docs/operations/diagnostics-bundle.md` §6：0.2.6 不含 P0b/C-10/C-14 hash-only/C-16 hash-only/C-17/provider-coordinator/Audit 策略 B；残余风险为既有行为、不加重、不新增泄露面。

## 5. 已知基线/限制

- 既有基线失败按 W0 报告分类：`document-structure.test.ts` 2 条 CamScanner OCR fixture SHA 断言（期望 `155cb14d...` 实际 `946dea76...`）；`~/.agents` 技能隔离 1 条；并行偶发超时（`chat-fork-allowlist`、logger UTF-8 重负载、hook/suite 超时、`windows-sandbox-spike` ACL）在隔离复跑通过。
- 本机已从安装的 0.2.5 只读复制 runtime 打包输入，完成 `electron-builder --dir` 真实 packaged/asar worker gate 与 item 381 Track A smoke（§3.5）；**完整 NSIS `pnpm dist`、安装/升级 smoke 与 owner 真机验收仍待构建机/产品负责人执行（owner 真机验收待做）**。
- W7 隐私终检补强：W5 builder 在生成 zip 前对 manifest/summary/events/errors/diagnostics/environment/README/sessions 全条做 `containsWithSnapshot` + 静态违规终检，任一失败抛 `DIAG_PRIVACY_VERIFY_FAILED`。

## 6. 偏差/风险/未完成

- B6：已按产品负责人 Desktop Owner 2026-12-31 代行验收签署记录于 §0；明确「owner 真机验收待做」，未伪造签名/任务号。
- W5 packaged asar worker gate 已在真实 `--dir` 产物通过（§3.5），item 381 smoke 同包通过；完整 NSIS `pnpm dist` + 安装/升级 smoke + owner 真机验收仍作为发布门槛保留（owner 真机验收待做）。
- B7 E2E (a)-(g) 已新增并 **7/7 通过（30.6s）**（隔离 temp dataDir/用户目录/Documents，Playwright Electron，断言无 `BID_IMPORT_CLEANUP` 真实 Documents 污染）；其中 (g) 仅为 Playwright 进程内隔离 temp 目录直接运行生产 `scanPending`/`verify` 语义（非更新 UI/IPC 路径；release 公钥为构建期编译，不伪造签名），范围已明示。
- r2 修复：userinfo 多冒号密码整段脱敏、JSON 闭合引号合法模板终检/verify 通过、recentLogs 实际读取 ≤1MiB 且 budget 测试有 fs spy、E2E 真实 7/7 且隔离 Documents；B5 生产 export-service/ipc recovery 传已知 saveDirs 并支持 invalid/truncated journal 原路径推断清理。
- 非阻塞项中已顺手修复：verify CLI 正例、snapshot legacy 路径误阻断、p1 worker/asar 断言、Memory 双 deferred 去重；未做：worker shutdown dispose hook、preview `estimateEvents` 主进程同步读取改异步/worker、更多 schema 细节校验（登记后续）。
- 偏离说明：W5 初版提交 `284e93af` 未包含最终全条目隐私终检，W7 提交补齐（不影响 W5 既有测试）；`verify-bundle.mjs` 压缩比防护对 ≥4 MiB 条目生效以避免合法高重复 JSONL 误杀。
- 性能基线：item 380 旧包 8MiB scan ~34ms（W0 已记录）；Logger 16MiB×5 独立 `logger-budget-16m.test.ts` 已补齐并通过（§2.1 B3），测试在并行负载下用 CPU/最佳 3 次口径避免 CI 调度噪声（事件循环 lag 用 wall−CPU 归因）。
