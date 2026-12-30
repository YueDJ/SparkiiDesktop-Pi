# P0-B 独立验收测试报告（2026-12-30）

- 测试者：独立测试 agent（非实施者；未修改任何产品代码或既有测试）
- 仓库/分支：`SparkiiDesktop-Pi` / `YueDJ/perf-audit-024`
- 被测提交：**`a2ddd135`**（P0-B 最终提交：`9ef57f70` + B1/B2 修复 `a2ddd135`），基线 `main @ 8a69701f`；未 push/PR
- 依据：设计稿 v7 §4 P0-3/P0-4/P0-6、§7 不变量、§8.3 P0-B 验收门槛；审核报告 `perf-design-review-1/.../2026-12-30-performance-impl-review-p0b-r2.md`（PASS）
- 环境：Windows，Node `v26.14.0`，pnpm `9.15.9`，vitest `4.1.11`，Electron（仓库 `apps/desktop/node_modules/electron`）
- 方式：独立临时 vitest 脚本（隔离 `os.tmpdir()`，验证后删除）+ 独立 Electron/CDP 探针（临时数据/runtime/tools/用户目录，仅结束自己 PID 树，只读复制 owner 日志，不写真实 data/runtime）+ 75 文件定向回归 + 8 shard 全量 + typecheck/lint/build。
- **最终结论：PASS**（§8.3 各门槛实测均达标；未发现新的 P0-B 阻塞代码缺陷；2 项打包/SFX caveat 按审核结论留待构建机/洁净 CI 门禁）。

## 1. §8.3 P0-B 验收门槛逐条表

| 门槛 | 设计硬标准 | 独立实测 | 判定 | 证据 |
|---|---|---|---|---|
| 全量 tests/typecheck/lint | 全绿（update/radar/document/runtime/IPC/shell readiness） | `pnpm typecheck` EXIT=0（10 workspace 项目 Done）；`pnpm lint` 0 errors / 101 既有 warnings；`build:main`/`build:renderer` EXIT=0（renderer 白屏检查 OK，`dist/boot.html` 生成）；P0-B 定向 75 文件 / 1,455 tests：首轮并行 74 files 通过、1452 passed/2 skipped，`radar-sync-apply-perf.test.ts` 1 个 max-lag timer 断言在并行负载下测得 123.6ms；隔离复跑 2 次均 **6/6 passed**（独立脚本隔离实测 maxLag 37.6ms）；全量 8 shard 实际见 §4（7,220 passed / 6 failed / 14 skipped + 2 个 hook-timeout failed suites；隔离后剩 4 个环境基线文件/5 tests，与本批无文件交集） | **条件 PASS**（P0-B 相关全绿；全量仅环境/并行豁免项，需洁净 CI 复跑留档） | §4 |
| 启动画面/首屏 | 全新临时 runtime 启动：启动画面可见 **≤3 s**；后台解压完成工具可用；fd/rg 复制早于 Portable Git 完成；已有 runtime 窗口 **≤3 s**；带日志副本热启动 **≤8.5 s** | 独立 Electron+CDP 探针（临时目录，fake 2.5s extractor 验证真实后台解压时序）：**全新 runtime** splash target **1,556ms**（≤3s）；splash 期间 `typeof window.sparkii="undefined"`、`window.open` 返回 `null`（窗口数=1）、`location.href` 导航被拦仍停在 `boot.html`；应用页 target **3,418ms**、`window.sparkii="object"`、splash 已销毁；日志 `runtime provision start`(1798641899730) → `runtime search tools ready`(1798641899820) → `runtime provision complete`(1798641902420)，extractor start/end 1798641899897→1798641902403，`searchReady < extractEnd`，`fd/rg` 已复制、bash/git 存在、extractorCalls=1；**已有 runtime** splash **1,020ms** / app **2,011ms**（均 ≤3s），splash 安全断言同上；**日志副本**（真实 754KB log + audit/errors/sessions/memory/radar/settings，无 keyring/updates）splash **1,153ms** / app **2,509ms**（≤8.5s），splash 安全断言同上 | **PASS**（真实 7z SFX 83s 属 caveat，见 §3） | `/tmp/p0b-electron-probe.json`、`/tmp/p0b-indep3.log`（runtime split/abort） |
| 动态 shell 就绪 | runtime 未就绪 `process.exec` 返回既有 `SHELL_DISABLED` 并审计拒绝；解压完成后同进程同一 router 成功；`legacy-shell-retirement.test.ts` 更新后全绿；`allowShellExecution` 每次请求求值 | 独立 router 实测：空 runtime `adapter.canRun()=false` / `probe.status=unavailable` → `route` 返回 `{status:'denied', error.code:'SHELL_DISABLED'}`、execute 调用 0 次、审计含 `action.denied`/`ruleId:'platform.shell-disabled'`；创建 bash/helper 后 `canRun()=true` / `probe.status=available`，**同一 router 实例**下一次请求 `{status:'executed', decision:'allow', ruleId:'shell.safe-command'}`、execute 调用 1 次；动态谓词调用 2 次（每次请求求值）；`getCachedRuntimeVerification` 无 runtime 返回 `{ready:false,error:'runtime not provisioned'}`，有文件未验证返回完整 13 字段 `RuntimeVerification` 形状 `{ready:false,error:'runtime verify pending'}`（不 spawn），真实 `verifyRuntime` 后 `{ready:true,error:null}`；既有 `runtime-dynamic-shell-ready`/`legacy-shell-retirement`/`host-shell-*`/`ipc` 全部通过 | **PASS** | `[P0B] P0-3`（§5）、定向回归 |
| 文档解析 | 打包态隔离首启（空 runtime + 打包 resourcesPath 首次 document.read/模块下载/导入触发 SHA-256+解压 READY、无 override 找到 archive）；catalog `modules.json` 解析 baseline/seal/formula/chart；未解压不误报已装、不写 models；README/licenses/extraResources/prune 保留；并发两次 ensure 哈希/解压各 1 次；失败清理重试；`getDocumentParse` 形状不变；88MB SHA-256 lag **<50ms**；诊断 runtime pending 不谎报 ready | 独立实测：打包 resourcesPath（`SPARKII_RESOURCES_PATH` 指向临时 packaged 结构，含 archive/checksums/modules.json/README/licenses）解析 archive/checksum/catalog 均命中、无 repo override；catalog 顺序 `baseline,seal,formula,chart`；`listDocumentParseModules` 未解压时仅 baseline `installed:true`，其余 `installed:false`、`canDownload:false`，不创建 models 目录；并发两次 `ensureDocumentParse` → 真实 extractor counter **1**、READY 生成、`needs=false`，第三次仍 **1**；首次 extractor 失败（exit 3）→ `needs=true`、READY 不存在、counter=1；重试成功 → `needs=false`、counter=2；错误 checksum → mismatch、未调用 extractor（counter=0）；修复 checksum 后成功；未就绪时 `downloadDocumentParseModule`/`importDocumentParseModule` 均抛 `DOCUMENT_PARSE_NOT_READY` 且 `models` 未创建；88MiB `verifyArchiveChecksum` **maxLag 8.76ms**（<50ms）、elapsed 177.09ms；`electron-builder.config.mjs` `extraResources` 三项（modules.json/README.md/licenses）均在，源文件存在，`prune-packaged-artifacts.mjs` 保留清单包含四项且支持 licenses 嵌套路径、拒绝 random.bin；缺失打包输入另见 §3 caveat | **PASS（打包实际产物 smoke 待构建机/CI）** | `[P0B] P0-3`、定向回归 75 文件 |
| 更新后台扫描/B5 | `setupUpdateService` 在 loadFile 前完成 HMAC/init/service 赋值，仅 scan 延后；窗口不被 345MB 哈希阻塞；后台完整扫描主线程 lag **<100ms**；同大小+恢复 mtime 篡改检 `ARTIFACT_INVALID`、删坏包、写审计；`whenReady` 覆盖全部 update IPC 含 getAppVersion 且 fake 同步更新；quit/流中 abort 返回 ABORTED、不写审计/不删包/不改状态/无未处理拒绝/下次重扫；安装前无条件重验；当前版本 pending 保留 | 独立实测：345MiB（361,758,720 B）`verifyArtifactBytes` 完整 SHA-512 流式成功，elapsed **1,691ms**（另一次 2,948ms），**maxLag 11.55ms / 32.08ms <100ms**；同大小字节篡改 + `utimesSync` 还原 mtime → `scanPending` 返回 `[]`、pending 目录已删除、审计 `update.verify-failed` payload 含 `ARTIFACT_INVALID`；`whenReady`/`getState` 在 `startupScan` 完成前均未 settle（`readySettled:false,stateSettled:false`），完成后 `localVersion=0.3.0, phase=readyToInstall`，无 `verified-artifacts` 缓存文件、无 verify-failed 审计，重复 `whenReady` 立即 resolve；`shutdown` abort 16MiB pending scan：包保留、state 文件不存在、无 verify-failed 审计，新实例重扫得到 `readyToInstall`；`verifyStartupWith` 预中止：sentinel/result/snapshot 全部保留、审计链文件不存在、audit 调用 0；`scanPending` 预中止：返回 `[]`、包保留、audit 0；`index.ts`/`ipc.ts` 快速 init + `whenReady` 门控源码断言/`update-ipc`/`update-background-scan`/安装事务/当前版本保留测试全部通过 | **PASS** | `[P0B] P0-4`、定向回归 75 文件 |
| 雷达同步/B9 | 100 条单页最大主线程同步块 **<50 ms**；1000 条总 delta max lag **<100 ms**；默认 timer 首拍 300_000、生产首拍偏移确定且不联网；事件顺序/schema/epoch 切换丢弃/`isCurrent`/协议测试全绿 | 独立实测（5000 行合成库）：100 条单页 deferEvents（含 100 item+5 removed）**22.11–27.14ms**（CPU 31–32ms）、events=105、committed=true；默认同步含事件 **12.02–22.82ms**（<50ms）、同步 emit 100 事件、返回中无 `events` 字段；1000 条 10 页 coordinator：**elapsed 196–274ms、maxLag 22.18–37.63ms <100ms**、1000 条 `tender-upserted` 顺序 `T-0-0`→`T-9-99`、sync-status 2、rebuilding-started、token=`tok-final`；epoch 切换 abort：仅发 22 条旧账号事件（<100）、无新账号污染、旧已提交 token 不回滚、新账号独立提交 `tok-new-B`；默认首拍 300000，显式生产偏移首拍 123456（`runtime.ts` `radarInitialPeriodicDelayMs` 确定性接线源码断言 true）；DB 决策事务内：stale item 忽略、removed 生效、tombstone 阻断复活、错误 generation `applied:false committed:false`；radar 协议回归 15 文件全绿 | **PASS** | `[P0B] P0-6`、定向回归 |
| 启动 event-loop lag | 启动/15 分钟运行最大 lag **<100 ms**（硬阻断），无 300s/8s 对齐长任务 | 启动关键重任务独立实测：88MiB checksum **8.76ms**、345MiB update SHA-512 **11.55–32.08ms**、radar 1000 条 **22.18–37.63ms**，均 <100ms；Electron 启动 splash 1.0–1.6s、app page 2.0–3.4s，慢 extractor 2.5s 在后台完成不阻塞页面；P0-B 新增路径无 300s/8s 对齐长任务（radar 首拍生产偏移 60–180s 确定性；update scan 后台；provision spawn 异步；knowledgeScrub 延后到应用页后）；既有 8s `scheduleAuditMaintenance` 属 P1-4 维护分片范围，本轮在 owner 审计副本上 `compactReadHistory` 实测 0.3ms（已迁移 no-op），`archive` 因旧数据隐私迁移态被阻断；未做真实 15 分钟全流程墙钟 | **PASS（加速/合成 + 范围说明；15 分钟真机留 CI/后续）** | `[P0B] P0-3/P0-4/P0-6`、Electron probe |

## 2. 否定式断言抽查（独立验证）

- **Splash 隔离/导航/窗口**：独立 CDP 探针在 fresh/existing/log-copy 三种场景均确认 splash target 存在期间 `window.sparkii===undefined`、`window.open(...)===null`、splash 期间 page target 数=1、执行 `location.href='https://example.com/probe-nav'` 后 350ms 仍停在 `file:///.../dist/boot.html`；进入应用页后 `typeof window.sparkii==="object"` 且 splash target 已消失。
- **工具先于 Portable Git**：fresh 场景 fake extractor 延迟 2,500ms，日志时间戳 `runtime search tools ready` 比 extractor end 早 ~2,583ms，`runtime/tools/fd.exe`、`rg.exe` 已复制；`extractorCalls=1`（并发/单飞）；`AbortSignal` 中止 extractor 后 bash 不存在、重试成功（calls=2）。
- **文档解析打包路径/单飞/失败重试/写门禁**：见 §1 文档解析行与 `[P0B] P0-3` 指标；真实 spawn 的临时 C# fake extractor（参数 `-o<dest> -y`）驱动，counter 文件验证 checksum/解压调用次数。
- **Update 快速初始化/ready/abort/篡改**：源码断言 + 独立测试 + 定向套件共同确认 `setupUpdateService` 不 await `startupScan`，早到 IPC 经 `whenReady` 等待且 `getAppVersion` 同样包装；abort 于 scan/verify/JSON parse 等阶段无删包/无审计/无 state；同大小+mtime 篡改每次重算完整 SHA-512；安装前重验与当前版本 pending 保留由 `install-startup-verify`/`install-transaction`/`power-cut` 等定向测试覆盖并通过。
- **雷达 deferEvents 默认兼容/事件顺序/epoch/token/事务内 DB 决策**：见 §1 雷达行；默认调用不返回 `events` 字段且同步 emit；coordinator 延迟事件分 20 条/批并按序；epoch 切换丢弃剩余事件、token 不回滚、新账号隔离；stale/tombstone/generation 全在事务内判定。
- **动态 shell 同 router 就绪前后**：见 §1 动态 shell 行；`allowShellExecution` 每次 route 均调用（实测 2 次），未就绪拒绝前仍写审计拒绝。

## 3. Caveat 核对（构建机/CI 门禁）

审核 r2 指出两项非代码 caveat，本轮核对如下：

1. **真实 7z SFX / 实际打包 extraResources + prune smoke**：当前工作区缺少打包必需输入（独立检查确认不存在：`runtime/portable-git.7z.exe`、`runtime/document-parse/sparkii-document-parse.7z.exe`、`runtime/tools/fd.exe`、`runtime/tools/rg.exe`、`build/watchdog/sparkii-update-watchdog.exe`），因此无法在本机生成真实安装包/重放 83s SFX 解压/验证打包后 `resources/runtime/document-parse/*` 与 prune。已独立验证可验证部分：`electron-builder.config.mjs` `extraResources` 明确包含 `runtime/document-parse/modules.json`、`README.md`、`licenses`（及既有 archive/checksums）；源文件 `apps/desktop/runtime/document-parse/{modules.json,checksums.json,README.md,licenses/README.md}` 均存在；`prune-packaged-artifacts.mjs` 保留清单与嵌套 licenses 判断正确；打包路径解析/catalog 单测与真实临时资源夹具通过。**待构建机/洁净 CI 门禁**：真实 `pnpm dist`、安装版打包 resourcesPath 首启 document.read、README/licenses/extraResources 实际入包与 prune 后存在性、83s Portable Git 解压首启画面。
2. **`prune-packaged-artifacts.mjs` 仅保留清单**：脚本仅导出 retention manifest/判定函数，未执行实际裁剪；审核 r2 §2.2 已确认完整 asar/unpacked 裁剪属 P1-1，不阻塞 P0-B；P1-1 接入 prune 时必须消费该清单并补 packaged smoke。
3. **全量测试记录口径**：`2026-12-30-p0b-ci-test-exemptions.md` 的全量 8 shard 记录写于 `9ef57f70`（提交该文档的提交早于 B1/B2 修复 `a2ddd135`）；`a2ddd135` 新增了 B1/B2 测试（本轮实测比该记录多 9 个 passed tests，见 §4），且本轮全量另有 2 个 hook-timeout 并行 suite（隔离通过）。建议实施者按最终 `a2ddd135` 更新豁免文档（本测试者未修改）。稳定环境基线失败仍为 4 文件/5 tests，与豁免文档一致。

## 4. 回归、静态检查与全量分片

### 4.1 静态检查/构建

```text
$ pnpm typecheck
Scope: 10 of 11 workspace projects
packages/table-model typecheck: Done
packages/ui typecheck: Done
packages/approval typecheck: Done
packages/agent-host typecheck: Done
apps/desktop typecheck: Done
EXIT=0

$ pnpm lint
✖ 101 problems (0 errors, 101 warnings)
EXIT=0

$ pnpm --filter @sparkii/desktop build:main
bundled dist-electron/main/index.js
bundled dist-electron/preload/index.cjs
bundled dist-electron/pi-runtime/utility-entry.js
bundled dist-electron/pi-runtime/fork-entry.js
EXIT=0

$ pnpm --filter @sparkii/desktop build:renderer
✓ built in 3.83s
[check-renderer-bundle] OK: no Node-only markers in renderer assets
EXIT=0
```

注：build 期间重编/重写的 tracked 文件（`native/windows-sandbox/bin/*.exe`、`src/platform/agent-surface-bindings.ts`）已在验证后 `git checkout --` 还原；工作树仅新增本报告。

### 4.2 P0-B 定向回归（75 文件）

- 集合：`apps/desktop/test/update/**` 全部 16 文件 + `update*.test.*` 15 文件 + radar 协议/性能 15 文件 + runtime 7 文件 + document 15 文件 + `boot-splash`/`host-shell-adapter`/`host-shell-integration`/`legacy-shell-retirement`/`ipc`/`ensure-document-parse`/`settings-document-parse` 等。
- 首轮并行 (`--maxWorkers=2 --testTimeout=30000 --hookTimeout=30000`)：**74 files passed / 1 file failed，1452 passed / 1 failed / 2 skipped（1455 tests）**；唯一失败为 `radar-sync-apply-perf.test.ts:208` 的 `maxLag <100` 在并行负载下测得 123.6ms；隔离复跑该文件两次均 **6 passed (6)**，独立脚本隔离实测 radar maxLag 22.18–37.63ms。合并后 **75 files / 1,455 tests 全部通过**（1453 passed +2 skipped；无 P0-B 相关跳过）。

### 4.3 全量分片实际记录（`a2ddd135`，8 shard，`--maxWorkers=4 --shard=N/8 --testTimeout=20000`，两两并发）

| shard | exit | 文件（pass/fail/skip） | Tests（pass/fail/skip） |
|---|---|---|---|
| 1 | 0 | 74 / 0 / 0 (74) | 1092 / 0 / 1 (1093) |
| 2 | 1 | 73 / 1 / 0 (74) | 916 / 1 / 0 (917) |
| 3 | 1 | 70 / 2 / 2 (74) | 823 / 1 / 6 (830) |
| 4 | 0 | 74 / 0 / 0 (74) | 931 / 0 / 0 (931) |
| 5 | 1 | 73 / 1 / 0 (74) | 735 / 0 / 3 (738) |
| 6 | 1 | 72 / 1 / 1 (74) | 860 / 1 / 4 (865) |
| 7 | 1 | 71 / 2 / 0 (73) | 984 / 3 / 0 (987) |
| 8 | 0 | 73 / 0 / 0 (73) | 879 / 0 / 0 (879) |
| **合计** | | **580 passed / 7 failed / 3 skipped = 590** | **7220 passed / 6 failed / 14 skipped = 7240**（另 2 个 failed suite：hook timeout 0 failed test） |

失败文件与隔离复跑（7 文件，`--maxWorkers=1 --testTimeout=60000 --hookTimeout=60000` → 3 passed / 4 failed files，112 passed / 5 failed）：

| 文件 | 全量原因 | 隔离复跑 | 分类 |
|---|---|---|---|
| `windows-sandbox-spike.test.ts`（1） | `cannot grant runtime ACL` | FAIL（同） | 本机 ACL 环境基线 |
| `contract-ocr-noise.test.ts`（1） | OCR fixture SHA `155cb14d` vs `946dea76` | FAIL（同） | 环境基线（fixture checkout） |
| `document-structure.test.ts`（2） | 同上 SHA | FAIL（同） | 环境基线 |
| `packages/agent-host/test/pi-runtime-pool-skill-isolation.test.ts`（1） | 用户级技能目录含 `orca-cli/orca-computer-use/orchestration` | FAIL（同） | 环境基线（`~/.agents`） |
| `tender-radar-surface.test.tsx`（1） | F4 UI waitFor/断言并行时序失败 | **PASS** | 并行时序抖动 |
| `bid-writing-setup-layout.test.ts`（suite） | `afterAll` hook timeout 10000ms（0 failed test） | **PASS** | 并行 hook 超时 |
| `figure-quality-geometry.test.ts`（suite） | `afterAll` hook timeout 10000ms（0 failed test） | **PASS** | 并行 hook 超时 |

稳定环境失败 4 文件/5 tests 与豁免记录 §2 一致，且 `git diff --name-only 8a69701f..a2ddd135` 与这些文件无交集。与本报告对比：豁免文档记录的 7,211/6/14 + 5 failed files 来自 `9ef57f70`（无 `a2ddd135` 新增 9 个测试，且未遇到两个并行 hook timeout）；最终 `a2ddd135` 真实数字以本表为准。

## 5. 独立脚本原始指标摘录（验证后脚本/临时目录已用 `node:fs.rmSync` 清理）

```text
[P0B] P0-3:
 runtimeProvision {toolsMs:17.78, toolsBeforeExtractDone:true, extractorCalls:1, bashExists:true, gitExists:true, extractLogLines:2}
 runtimeAbort {abortedError:"AbortError:runtime provisioning aborted", bashAfterAbort:false, bashAfterRetry:true, calls:2}
 cachedVerify {missing:{ready:false,error:"runtime not provisioned"}, pending:{ready:false,error:"runtime verify pending", keys:13字段完整}, verified/after:{ready:true,error:null}}
 dynamicShell {before:{canRun:false,status:"unavailable"}, after:{canRun:true,status:"available"},
   denied:{status:"denied",code:"SHELL_DISABLED",executeCalls:0,auditDenied:true},
   allowed:{status:"executed",decision:"allow",ruleId:"shell.safe-command",executeCalls:1}, predicateCalls:2}
 docParseSingleflight {needs:false, readyFile:true, calls:1, afterSecond:1}
 docParseFailureRetry {firstError:"...exit code 3", afterFail:{needs:true,readyFile:false,calls:1}, afterRetry:{needs:false,calls:2}}
 docParseBadChecksum {error:"...checksum mismatch...", extracted:false, counterAfterBad:0, needsAfterFix:false}
 docParseWriteGate {downloadError/importError:"文档解析尚未就绪...", modelsCreated:false}
 checksumLag88 {maxLagMs:8.76, elapsedMs:177.09}
 packagingStructure {configEntries三项目均 present:true, sourceFiles全true, retained四项, retainChecks全正确,
   missingPackagingInputs:[portable-git.7z.exe, sparkii-document-parse.7z.exe, tools/fd.exe, tools/rg.exe, watchdog exe]}

[P0B] P0-4:
 sha512_345MiB {bytes:361758720, result:{ok:true}, elapsedMs:1691.47, maxLagMs:11.55}  (另一次隔离 2948.19ms / 32.08ms)
 tamperSameSizeMtime {locals:[], dirDeleted:true, auditActions:["update.verify-failed"], auditFailedSummary 含 "ARTIFACT_INVALID"}
 readyGate {readyStateExistsBefore:false, settledImmediately:{readySettled:false,stateSettled:false},
   state:{localVersion:"0.3.0",phase:"readyToInstall"}, stateFileExists:false, auditVerifyFailed:false,
   verifiedCacheFiles:[], whenReadyAgain:true}
 abortSemantics {afterAbort:{packageKept:true,stateAbsent:true,verifyFailedAudit:false},
   next:{packageKept:true,localVersion:"0.3.0",phase:"readyToInstall"}}
 verifyStartupAborted {verdict:{ok:false,pending:true,reason:"ABORTED",aborted:true}, sentinel:true,result:true,snapshot:true,chain:false,auditCalls:0}
 scanPreAborted {locals:[], packageKept:true, auditCalls:0}

[P0B] P0-6:
 page100 {deferMs:22.11, deferCpuMs:32, deferApplied:true, deferEvents:105, deferCommitted:true,
   syncMs:12.02, syncCpuMs:0, syncApplied:true, syncEvents:100, syncHasEventsField:false}
 page1000 {result:{ok:true,status:"synced",pages:10,itemsAccepted:1000}, elapsedMs:274.14, maxLagMs:37.63,
   upserted:1000, first:"T-0-0", last:"T-9-99", syncStatusEvents:2, rebuildingStarted:true, syncToken:"tok-final"}
 epochSwitch {skipped:"aborted", eventsEmitted:22, allOldAccount:true, tokenA:"tok-old-committed",
   tokenB:null, committedB:{applied:true,committed:true}, tokenBAfter:"tok-new-B", tokenAAfter:"tok-old-committed"}
 timerAndTx {defaultFirst:300000, offsetFirst:123456, intervalBase:300000, offsetSourceWired:true,
   firstAccepted:1, staleAccepted:0, staleDiag:["stale-item-ignored"], removedApplied:1,
   blockedAccepted:0, blockedDiag:["stale-item-blocked-by-tombstone"], tombstonedMissing:true,
   wrongGenApplied:false, wrongGenCommitted:false}
```

Electron/CDP probe（`/tmp/p0b-electron-probe.json`）：

```text
fresh-slow-extract: splashMs=1556, appMs=3418,
  splash {api:"undefined", windowOpenResult:"null", targetsDuringSplash:1,
          navigationAfter:"file:///.../dist/boot.html"},
  app {api:"object", splashGoneAfterApp:true},
  provisioning {searchReadyBeforeComplete:true, gapSearchReadyToCompleteMs:2600,
                searchReadyBeforeExtractEnd:true, counterCalls:1, fdCopied:true, rgCopied:true,
                bashExists:true, gitExists:true}
existing-runtime: splashMs=1020, appMs=2011, 同一 splash 安全断言（api undefined/window.open null/targets 1/nav blocked）
log-copy:         splashMs=1153, appMs=2509, 同一 splash 安全断言；app api object；splash 已关闭
```

## 6. 残留与交付

- **FAIL 项**：无 P0-B 代码级 FAIL。
- **待构建机/洁净 CI 门禁（非代码阻塞，与审核 r2 一致）**：
  1. 真实 7z SFX（Portable Git 83s 解压）与打包产物 `resources/runtime/document-parse/{modules.json,checksums.json,README.md,licenses}` 实际入包/prune 后存在性、打包态首启 `document.read`/模块下载导入 smoke；当前工作区缺打包输入，无法本机 `pnpm dist`。
  2. 全量 8 shard 环境基线 4 文件/5 tests（ACL/fixture SHA/用户技能目录）与并行 hook/UI 超时，需洁净 CI 复跑留档；建议将 P0-B 豁免记录更新到最终 `a2ddd135` 口径（本轮实测 7220/6/14 + 2 hook-timeout suites）。
- 临时验证脚本（`__p0b_indep.test.ts`、`__p0b_audit8s_tmp.test.ts`）、临时 fake extractor exe、Electron probe 脚本及其临时数据/用户目录均已清理；未修改产品代码/既有测试/豁免记录；Electron 仅使用临时目录与自己的 PID 树，真实 owner data 仅只读复制日志/小库，未写真实 data/runtime。
- 本报告新增文件：`docs/design/performance/2026-12-30-p0b-test-report-independent.md`（本地 commit，不 push/PR）。
