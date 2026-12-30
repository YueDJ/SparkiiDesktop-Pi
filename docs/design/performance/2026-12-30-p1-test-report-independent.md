# P1 独立验收测试报告（2026-12-30）

- 测试者：独立测试 agent（非实施者；未修改产品代码或既有测试）
- 仓库/分支：`SparkiiDesktop-Pi` / `YueDJ/perf-audit-024`
- 被测提交：**`9db7b725`**（P1 最终提交：`e3c929a2` + B1 修复 `9db7b725`），基线 `main @ 8a69701f`；未 push/PR
- 依据：设计 v7 §5 P1-1..P1-5、§7 不变量、§8.4 P1 验收门槛；审核报告 `perf-design-review-1/.../2026-12-30-performance-impl-review-p1-r2.md`（PASS）
- 环境：Windows，Node `v26.14.0`，pnpm `9.15.9`，vitest `4.1.11`
- 方式：独立临时 vitest/Node 脚本（隔离 `os.tmpdir()`，验证后删除）+ 真实 asar/unpacked fixture + 独立 50k/49k 审计压力脚本 + 独立 consolidation/knowledge 基准 + 46+12 文件定向回归 + 全量 8 shard + typecheck/lint/build/smoke/contract-eval。
- **最终结论：PASS（源码级验收通过）**。§8.4 可验证门槛全部达标；发现 **1 项非阻塞报告字段缺陷**（见 §3.1）；真实 `pnpm dist`/打包产物 smoke 因工作区缺少构建输入无法运行，按约定挂起构建机/洁净 CI 门禁（见 §3.2，未伪装通过）。

## 1. §8.4 P1 验收门槛逐条表

| 门槛 | 设计硬标准 | 独立实测 | 判定 | 证据 |
|---|---|---|---|---|
| 全量 tests/typecheck/lint/contract-eval | 全绿；IPC 169 channel 快照不变；preload/类型契约不变 | `pnpm typecheck` EXIT=0（10 workspace 项目 Done）；`pnpm lint` **0 errors / 129 warnings**（无 error；warnings 较 P0 的 101 增加 28，来自新增测试/既有未使用变量风格，实施报告亦为 129）；`SPARKII_SKIP_LLM=1 pnpm --filter @sparkii/desktop eval:contract` EXIT=0（1 suite/1 test skipped，需真实模型凭证）；`build:main`/`build:renderer`/`smoke:pi-runtime` 均 EXIT=0；P1 定向 46 files / 815 tests + 补充迁移/平台/文档 12 files / 276 tests 全部通过；全量 8 shard：**7,261 passed / 6 failed / 14 skipped + 2 hook-timeout failed suites**（601 文件：591 pass/7 fail/3 skip）；隔离复跑后仅剩 3 个环境基线文件/4 tests（pi-runtime 技能目录、OCR fixture SHA，见 §4.3） | **条件 PASS**（P1 相关全绿；全量仅继承环境基线/并行 hook/CPU 阈值抖动，需洁净 CI 复跑留档） | §4；`/tmp/p1-targeted.log`、`/tmp/p1-extra-regression.log`、`/tmp/p1-shard{1..8}.log` |
| 构建/包体 | `pnpm dist` 成功；asar/unpacked 无 `*.map`/非 win32-x64 prebuild/`sqlite3.c`；有 win32-x64 `better_sqlite3.node`/licenses/必要资源；`resources/runtime/document-parse/{modules.json,checksums.json,README.md,licenses/**}` 存在且 catalog baseline/seal/formula/chart；`meta.json` 不在打包资源；`app.asar` ≤190MB 且报告 unpacked 体积/清单；pi-runtime 总大小 ≤18MB；metafile 证明本地动态 import 独立 chunk 且 path-sensitive 模块不在 chunks；renderer 白屏检查通过 | **可验证部分**：`build:main` 产出 `dist-electron/main/index.js` **4,201,475 B** + **96** 个 chunks（main 共 97 文件 / 23,448,886 B）；41 个本地动态 chunk（entry 有 13 个 dynamic-import，其中 11 个为 chunks）；`docx-compile-service-WVSEKPPR.js` 103,531 B，**不在初始静态闭包**且在 entry 的 dynamic-import 中；7 个 path-sensitive 模块（index/runtime/document-parse-layout/document-parse-modules/update/installer/update/updater-adapter/path-bases）**全部只属于入口 `index.js`**；preload 单文件 CJS（含 require、无顶层 import）；pi-runtime 仅 `entry.js` = **16,318,452 B（≤18MB）**；`smoke:pi-runtime` fork + utility（MessageEvent.data/direct）两模式通过；`build:renderer` 成功且 `check-renderer-bundle OK`；`meta.json` 存在并被 `electron-builder.config.mjs` 的 `files` 以 `!dist-electron/meta.json` 排除；**独立 asar/unpacked fixture**：调用配置 `afterPack`（win32/x64，arch=1）+ `assertPackagedArtifacts` 成功，asar 3,549→1,987 B（抛掉 map/meta/deps/linux/arm64 prebuild），保留 pdfjs/LICENSE、只留 unpacked `win32-x64.node`，document-parse 四项 retained 资源保留；删 README 触发 assertion 失败（负向通过）；prune 规则谓词全对；真实 node_modules 可裁剪量：`better-sqlite3/deps` **10,257,577 B / 10 文件**、`better-sqlite3/prebuilds` 全量 **16,896,640 B / 8 文件**（保留 win32-x64 1,989,632 B 后非目标约 14.9MB）、`pdfjs-dist` `*.map` **18,203,205 B / 10 文件**（合计可裁剪 >43MB，与实施报告一致）。**真实 `pnpm dist`/实际 asar 体积/unpacked 实际清单/实际 packaged catalog 未运行**：工作区缺 `runtime/portable-git.7z.exe`、`runtime/document-parse/sparkii-document-parse.7z.exe`、`runtime/tools/{fd,rg}.exe`、`build/watchdog/sparkii-update-watchdog.exe`（独立 `existsSync` 核实 5 项均 false）。**另发现 1 项非阻塞报告字段缺陷 §3.1** | **部分 PASS；真实 dist/asar≤190MB 门禁待构建机/CI** | `[P1] P1-1/2/3/5`（§5）、组件构建日志 `/tmp/p1-build-main.log`、`/tmp/p1-build-renderer.log`、`/tmp/p1-smoke-pi.log` |
| 打包 smoke | 解压/安装产物中主进程 require better-sqlite3 读写；pi-runtime 两 transport smoke；PDF/DOCX/XLSX/合同审核/标书/平台登录/模型/雷达/文档解析/技能发现 smoke；licenses 全 | **未在本机执行真实打包 smoke**（缺上述 5 个打包输入，`pnpm dist` 不可运行；未伪装通过）。已独立执行 `smoke:pi-runtime`（通过）与 asar fixture prune/assert；packaged 运行态 smoke 及实际 extraResources/licenses 完整性属构建机/CI 门禁 | **未验证（构建机/CI 门禁）** | §3.2；`/tmp/p1-smoke-pi.log` |
| IPC 拆分/遗留 | 运行时 mock+静态提取均 169 channel 无缺失/改名/重复；`ipc.test.ts` 全绿；LegacySurface 仅 LazyLegacy 动态 import、主 contract chunk 不含 LegacySurface、contract-surface 等待真实内容并补 ErrorBoundary 测试；researchSandbox 生产引用 0；旧 key/external-services/update-state/旧合同会话迁移测试全绿 | **IPC**：从基线 `8a69701f:ipc.ts` 正则提取 169 个 channel（唯一）与快照 fixture **顺序逐项相等**；当前 `IPC_CHANNEL_ORDER` 169 与 fixture 顺序相等；当前 `ipc.ts + ipc/*.ts` 静态提取 169 集合相等（含 `sparkii:parseDocumentPreview` 多行注册）；`ipc.ts` 仅 3 行 re-export，域文件行数 index 226/app 1131/chat 711/workspace 239/radar 200/contract 258/platform 574/document 233/context 4497（context 较大为审核 r2 非阻塞已知）；preload/`src/preload` 相对基线 0 改动；`ipc-channel-snapshot.test.ts` runtime mock 169 顺序/无重复/重复 registerIpc 抛错全绿；`ipc.test.ts` 全绿；app.ts `compileDocx` 重模块为真实动态 import，失败返回既有 `{ok:false,code:'COMPILE_FAILED',reason}`；`ipc-channel-snapshot`/`ipc.test` 等定向均通过。**Legacy**：surface 目录内仅 `LazyLegacy.tsx` 含 `import('../LegacySurface.js')`，无其他静态 import；`index.tsx` 从 LazyLegacy 导入并以 `LazyContractSurface as ContractSurface` 保留同步 named export；`LegacyView.tsx` 改引 `ContractAgentLegacySurface`；LazyLegacy 含 `<Suspense>` + ErrorBoundary 错误卡片；Vite manifest 存在：`LegacySurface.tsx` 为 `isDynamicEntry:true`，产物 `LegacySurface-GoeWN3ee.js` **37,332 B**，入口 `dynamicImports` 包含该 key，入口 chunk 不含 `captureReportHtml`；`contract-surface` / `contract-surface-lazy-error` / `contract-ui-regression` 全部通过（等待真实 legacy 内容）。**researchSandbox**：`electron/main` 下 0 引用，`runtime.ts` 无 researchSandbox/构造，`security/windows-sandbox.ts` 研究模块保留；`legacy-shell-retirement`/`runtime-dynamic-shell-ready`/`host-shell-*` 通过。**迁移**：`legacy-migration.test.ts`、`external-service.test.ts`、`update-state-mirror.test.ts`、`platform-session.test.ts`、`platform-llm.test.ts`、`settings-platform-llm`、`keyring`、`settings-store` 等 12 文件 / 276 tests 全通过 | **PASS** | `[P1] P1-1/2/3/5`、定向回归 46+12 文件 |
| 维护/依赖 | 50k audit archive/compact 失败注入/中断重试/单写者/幂等/并发 append 不丢事件/二次运行不重复聚合全绿，max event-loop lag **<100ms**；compact 统一建表（旧库自动建 progress/stage/source/aggregate_ids）、live-coalesced 加权、已有聚合合并、标记失败重试、Stage A 半崩溃重置、外部 id 冲突、aggregate_ids 缺失重建、audit_coalesced 标记优先；findSimilarPairs 保留 scope+file_ref 分组 + gram size 过滤 + 原索引顺序等价，反例不透漏 pair，多组 10k lag<100ms；knowledge scrub 后台/结果/错误/取消全绿；依赖矩阵无未解释删除、重复脱敏实现仅一套；MemoryService truth/privacy journal 回归全绿 | **审计**：独立 50k 单日 compact（自动 fallback）：`coalesced:50000, groups:50, weight=50000, aggIds=50, yields=501, maxCpuSliceMs=47 (<100), vacuums=0`，结束后仅保留 `audit_coalesce_aggregate_ids`（progress/stage/stage_source 清理），二次运行返回 `null`；独立 49k archive（50k 行保留 1000）：`archived=49000, remaining=1000, archivedCount=49000, distinctCount=49000, yields=625, maxCpuSliceMs=62 (<100), vacuums=0`，风险/scope/eventCount/firstTs/coalesceKey 列完整，归档库无 coalesce 表，主库剩 1000 + 1 条 audit.archived；独立失败注入（旧 19 列归档库 + row-3 trigger）：首次抛 `injected mid-archive failure`，主库行完全未变、无 audit.archived，重试成功 6 行/6 distinct、risk/scope 自动补列；并发同 canonical 路径 archive（`archive` 与 `archive/.`）：4+1 归档、4 个 lock id 各恰一份；加权 primary：live event_count=3 + raw event_count 2/early/late → aggregate `{eventCount:6, firstTs:T0-1000, ts:T0+9000, actor:'𐀀'(U+10000 UTF-8 BINARY), coalesceKey/payload正确}`；Stage A 半崩溃（预置 staging+stage+stage_source ghost/bogus）：被重置，bogus/ghost 消失，并发 `late-row` 保留，fallback `coalesced:60 groups:1`；外部 id 冲突：抛“审计聚合外部 id 冲突”，手动行 `DO-NOT-TOUCH` 保留、raw 保留；失败注入/重试/单写者/校验所有现有 P1 测试 46 文件定向通过；VACUUM 热路径 spy=0。**consolidation**：100 组随机属性（空格/大小写/中文/emoji/短串/空串）与 legacy 逐项一致 mismatch=0；单组 10k 全相似返回 `[[0,1],[2,3]…[10,11]]` 耗时 **58.94ms**（<1s，O(limit) 内存）；100 组×100 行低相似 10k：`yields=60, maxCpuSliceMs=32 (<100), coopEqualsSync=true`。**scheduler**：串行顺序 one:start→one:end→two、abort 后 processed=3<20、日志记录正常。**knowledge scrub**：206 文件默认真实 scrubber：`scanned=206, failedCount=0, maxLag=0.79ms (<100)`；`knowledge-scrub.test.ts`/`knowledge-scrub-p1.test.ts` 通过。**依赖/脱敏单定义**：`buildDependencyMatrix()` 20 runtime 项/12 dev 项（共 32）全部 `used:true`、无未解释删除；`findMatches/solveMarker/redactionVariants/fingerprintText` 函数定义均仅 `packages/approval/src/redaction-core.ts`；`pnpm-lock.yaml`、`packageManager=pnpm@9.15.0`、`neverBuiltDependencies=['better-sqlite3']` 保留；`p1-dependency-matrix.test.ts` 通过；MemoryService truth/privacy 相关 `memory-r8-regression`/`memory-audit-regression`/`memory-truth-batch`/`session-errors-scrub`/`memory-service` 全部通过。**许可证/extraResources 结构**：config extraResources 含 `runtime/document-parse/{modules.json,README.md,licenses}` 三项，源文件均存在；prune 规则保留 LICENSE/NOTICE 与 doc-parse 四项及 nested licenses；实际打包 licenses 待构建机（§3.2） | **PASS（打包实际产物/许可证留构建机门禁）** | `[P1] P1-4-audit` / `[P1] P1-4-consolidation`、定向回归、`/tmp/p1-targeted.log` |
| 回归 | 全部 e2e/acceptance；启动/15 分钟 benchmark 不低于 P0 门槛；无新增白屏/未处理错误；live-verify 适配多段日志后通过 | P1 定向 46 文件/815 tests 全通过；补充迁移/平台/文档 12 文件/276 tests 全通过；全量 8 shard 见 §4.3（P1 相关测试全过，失败仅环境基线/并行 hook/CPU 阈值抖动）；`build:renderer` `check-renderer-bundle OK`；`smoke:pi-runtime` 通过；P1 未改动启动关键路径/未新增长任务（P1-4 维护调度在 `markFirstPaint()` 后 `index.ts:575-581`，`before-quit` `cancelAll()` 在 `index.ts:527`）；真实 e2e/acceptance 与 15 分钟 benchmark、真实打包 smoke 未在本机执行（构建机/CI 门禁） | **PASS（定向/静态）；全量条件 PASS；e2e/acceptance/15min 待 CI** | §4、`/tmp/p1-build-renderer.log` |

## 2. §5 否定式断言抽查

- **构建 chunk/path-sensitive**：metafile 独立遍历确认 `docx-compile-service` 在 chunks 且不在入口静态闭包；7 个 path-sensitive 模块仅入口 `index.js`；preload 单文件 CJS；pi-runtime 单 `entry.js` 16.32MB；`smoke:pi-runtime` fork/utility 通过。
- **打包裁剪/断言**：真实 `@electron/asar` fixture + 配置 `afterPack` 联动执行成功；断言负向（缺 README）失败；prune 谓词覆盖 map/meta/deps/非目标 prebuild/license/doc-retain。
- **IPC 快照/顺序/单例**：基线 `8a69701f` 169 channel 顺序 == fixture == 当前 `IPC_CHANNEL_ORDER`；静态提取 169 集合一致；`ipc-channel-snapshot.test` runtime mock 注册 169 无重复、同 Runtime 二次注册抛错；`ipc.test.ts` 全绿。
- **Legacy 懒加载/researchSandbox**：静态引用仅 LazyLegacy 动态 import；LazyLegacy Suspense+ErrorBoundary；manifest 动态 chunk 37,332B 且入口不内联 `captureReportHtml`；`contract-surface*` 等待真实 legacy 内容/错误卡片测试通过；`electron/main` researchSandbox 0 引用；`windows-sandbox.ts` 研究模块保留；`legacy-shell-retirement`/`runtime-dynamic-shell-ready` 通过。
- **审计 50k/49k 分片与正确性**：独立脚本实测 max CPU slice 47ms/62ms、yields 501/625、VACUUM 0；加权/Stage A 重置/精确 source 保留并发新行/外部冲突/归档失败不改主库重试幂等/单写者锁全部通过；`audit-archive-idempotency`/`audit-coalesce-resume`/`audit-maintenance-perf` 定向通过。
- **Consolidation 等价/分组**：独立 100 随机属性与 legacy 逐项一致；10k 全相似同步 58.94ms 仅返回前 6 对；10k 多组协作 yields=60/maxSlice=32ms 且结果等于同步；`memory-consolidation-p1`/`memory-consolidation` 通过。
- **依赖矩阵/脱敏单定义**：32 项依赖全部 `used:true`；四脱敏函数仅 redaction-core 定义；lockfile/pnpm 策略保留；`p1-dependency-matrix` 通过。

## 3. 缺陷与 Caveat

### 3.1 非阻塞缺陷（不影响本轮 PASS 判定）：`unpackedFileCount` 返回路径数组而非计数

- 位置：`apps/desktop/scripts/prune-packaged-artifacts.mjs:89-96` `dirSizeAndCount` 返回 `{ bytes, files }`（`files` 为 `walkFiles` 的绝对路径数组）；`:181`（`prunePackagedArtifacts`）与 `:246`（`assertPackagedArtifacts`）将 `unpackedFileCount: unpackedStats.files`，因此实际返回**绝对路径数组**而非 number（`unpackedBytes` 与 `unpackedFiles` 正确）。
- 实测（独立 fixture，win32/x64）：`assertPackagedArtifacts` 返回 `{ unpackedBytes: 5, unpackedFileCount: ['C:\\...\\app.asar.unpacked\\node_modules\\better-sqlite3\\prebuilds\\win32-x64.node'], unpackedFiles: ['node_modules/better-sqlite3/prebuilds/win32-x64.node'] }`。
- 影响：裁剪、断言与打包清理逻辑不受影响；仅 `unpackedFileCount` 报告字段类型/语义错误（CLI JSON 报告或 CI 断言若读取该字段会误用）。建议修法：`dirSizeAndCount` 返回 `files: files.length`，或两处改为 `unpackedFileCount: unpackedStats.files.length`。现有测试未覆盖该字段数值。
- 复现：在任意 asar/unpacked fixture 上调用 `assertPackagedArtifacts` / `prunePackagedArtifacts` 并打印 `unpackedFileCount`（见 `[P1] P1-1/2/3/5` 指标）；或直接按 `prune-packaged-artifacts.mjs:95,181,246` 核对。

### 3.2 构建机/CI 门禁（真实打包无法在本机运行，未伪装通过）

- 独立核实当前工作区缺少打包必需输入：`runtime/portable-git.7z.exe`、`runtime/document-parse/sparkii-document-parse.7z.exe`、`runtime/tools/fd.exe`、`runtime/tools/rg.exe`、`build/watchdog/sparkii-update-watchdog.exe`（5 项均不存在）。因此**未运行** `pnpm dist` 与实际安装包 smoke；以下门禁需构建机/洁净 CI：
  - 真实 `pnpm dist` 成功、实际 `app.asar` ≤190MB（相对基线 226MB 至少 −40MB）、实际 `app.asar.unpacked` 体积/文件清单、实际 asar/unpacked 无 map/sqlite3.c/非 win32-x64 prebuild、`dist-electron/meta.json` 不入包；
  - 实际打包 `resources/runtime/document-parse/{modules.json,checksums.json,README.md,licenses/**}` 与 extraResources 三项一致、catalog 解析 baseline/seal/formula/chart、prune 后保留；
  - 真实解压/安装产物中 `require('better-sqlite3')` 读写、PDF/DOCX/XLSX/合同审核/标书写作/平台登录/模型/雷达/文档解析/技能发现 smoke、licenses 全量核对、NSIS/签名/升级/回滚 e2e。
- 已能独立执行的部分已做并记录：metafile/chunk/preload/pi-runtime 大小、smoke:pi-runtime、build:renderer+白屏检查、真实 `@electron/asar` fixture 上 `afterPack`→`prunePackagedArtifacts`→`assertPackagedArtifacts` 与负向断言、prune 谓词与真实 node_modules 可裁剪量统计、config extraResources/源文件结构检查。

### 3.3 非阻塞观察（与审核 r2 一致，不影响 PASS）

- `MaintenanceScheduler.cancelAll()` 仅 abort signal，`index.ts` 的 active `compactReadHistory`/`archive`/`workspace-backup-prune`/`KnowledgeScrubber.sweep` 未把 signal 贯穿内部循环（退出不 await、不阻塞退出；active 任务跑完，非本轮阻塞）。
- `archive` 填充 `audit_doomed` 为逐行隐式提交、每 500 行 yield（慢磁盘 fsync 仍有逼近 100ms 风险，当前 49k 独立实测 max slice 62ms）。
- `contract-ipc` 10 个 channel 在 `createIpcContext` 构造期注册、未纳入 169 snapshot 顺序（审核 r2 已记录）。
- `context.ts` 4,497 行集中共享闭包 helper/state（域文件均 ≤1,131 行；审核 r2 记录）。
- `lint` warnings 由 101 增至 129（0 errors；新增测试/既有 unused-vars 风格），建议后续清理但不阻塞。
- `eval:contract` 在 `SPARKII_SKIP_LLM=1` 下跳过真实模型评测（1 suite/1 test skipped），真实模型评测需凭证。

## 4. 回归、静态检查与全量分片

### 4.1 静态检查/构建/命令结果

```text
$ pnpm typecheck                 -> EXIT=0 (10 workspace projects Done)
$ pnpm lint                      -> EXIT=0 ✖ 129 problems (0 errors, 129 warnings)
$ pnpm --filter @sparkii/desktop build:main
main chunks: 96; metafile: dist-electron/meta.json
bundled dist-electron/main/index.js (4201475 bytes)
EXIT=0
$ pnpm --filter @sparkii/desktop build:renderer
dist/assets/LegacySurface-GoeWN3ee.js 37.33 kB
[check-renderer-bundle] OK: no Node-only markers in renderer assets
EXIT=0
$ pnpm --filter @sparkii/desktop smoke:pi-runtime -> Pi runtime bundle smoke passed (EXIT=0)
$ SPARKII_SKIP_LLM=1 pnpm --filter @sparkii/desktop eval:contract
Test Files 1 skipped (1); Tests 1 skipped (1); EXIT=0
```

构建生成的 tracked 改动（`native/windows-sandbox/bin/*.exe`、`src/platform/agent-surface-bindings.ts`）已在验证后 `git checkout --` 还原；`dist/`、`dist-electron/` 为 ignored 构建产物。

### 4.2 定向回归

- **P1 核心 46 文件**：`pnpm exec vitest run --maxWorkers=2 --testTimeout=60000 --hookTimeout=60000 ...` → **46 files passed / 815 tests passed**（含 `p1-build-packaging`、`p1-dependency-matrix`、`p1-legacy-surface`、`ipc-channel-snapshot`、`ipc.test`、`contract-surface*`、`contract-ui-regression`、audit 全套新测试、`audit-maintenance-perf`、`audit-coalesce-resume`、`audit-archive-idempotency`、`memory-consolidation*`、`knowledge-scrub*`、`memory-r8/memory-audit/memory-truth-batch`、`session-errors-scrub`、`runtime-*`、`host-shell-*`、`maintenance-cooperative`、`p0b-architecture`、`arch-layer-boundaries`、`artifact-single-writer`、approval 迁移等）。
- **补充迁移/平台/文档 12 文件**：`external-service`、`legacy-migration`、`platform-session`、`settings-platform-llm`、`platform-llm`、`update-state-mirror`、`document-read`、`document-read-unified`、`workflow-document-read`、`keyring`、`settings-store`、`settings-knowledge-pane` → **12 files passed / 276 tests passed**。
- 定向合计 **58 files / 1,091 tests 全绿**。

### 4.3 全量 8 shard 实测（`9db7b725`，`--maxWorkers=4 --shard=N/8 --testTimeout=20000`，两两并发，601 文件）

| shard | exit | 文件（pass/fail/skip） | Tests（pass/fail/skip） |
|---|---|---|---|
| 1 | 0 | 76 / 0 / 0 (76) | 1108 / 0 / 1 (1109) |
| 2 | 1 | 74 / 1 / 0 (75) | 915 / 1 / 0 (916) |
| 3 | 1 | 71 / 2 / 2 (75) | 824 / 1 / 6 (831) |
| 4 | 0 | 75 / 0 / 0 (75) | 925 / 0 / 0 (925) |
| 5 | 1 | 74 / 1 / 0 (75) | 732 / 0 / 3 (735) |
| 6 | 1 | 73 / 1 / 1 (75) | 866 / 1 / 4 (871) |
| 7 | 1 | 74 / 1 / 0 (75) | 996 / 1 / 0 (997) |
| 8 | 1 | 74 / 1 / 0 (75) | 895 / 2 / 0 (897) |
| **合计** | | **591 passed / 7 failed / 3 skipped = 601** | **7261 passed / 6 failed / 14 skipped = 7281**（另 2 个 failed suites：hook timeout，0 failed test） |

失败分类与隔离复跑（7 文件，`--maxWorkers=1 --testTimeout=60000 --hookTimeout=60000` → **4 files passed / 3 failed files；77 passed / 4 failed**）：

| 文件 | 全量结果 | 隔离复跑 | 分类 |
|---|---|---|---|
| `windows-sandbox-spike.test.ts` | `cannot grant runtime ACL`（1） | **PASS** | 本机 ACL 环境抖动（隔离通过；P0-B 曾稳定复现） |
| `contract-ocr-noise.test.ts` | fixture SHA `155cb14d` vs `946dea76`（1） | FAIL（同） | 环境基线（fixture checkout） |
| `document-structure.test.ts` | 同上 SHA（2） | FAIL（同） | 环境基线，与本批无文件交集 |
| `packages/agent-host/test/pi-runtime-pool-skill-isolation.test.ts` | 用户级技能目录含 orca-cli/orca-computer-use/orchestration（1） | FAIL（同） | 环境基线（`~/.agents`） |
| `bid-writing-setup-layout.test.ts` | `afterAll` hook timeout 10000ms（suite，0 failed test） | **PASS** | 并行 hook 超时 |
| `figure-quality-geometry.test.ts` | `afterAll` hook timeout 10000ms（suite，0 failed test） | **PASS** | 并行 hook 超时 |
| `logger-journal.test.ts` | 既有 CPU 阈值断言 `registerSecretWithJournal` 109ms（1） | **PASS** | 并行负载下 CPU 时间抖动（隔离 26+ 通过） |

稳定环境失败为 3 文件 / 4 tests（`contract-ocr-noise`、`document-structure`、`pi-runtime-pool-skill-isolation`），`git diff --name-only 8a69701f..9db7b725` 与这些测试及其依赖无交集。`windows-sandbox-spike` 本机 ACL 状态不稳定（本轮全量失败、隔离通过）。与实施报告（601 文件；588/10/3；7256/10/14 = 7280）的差异来自并行抖动是否复现及 1 个环境相关测试计数；最终以本表实测为准。建议洁净 CI 复跑并更新/保留豁免记录。

## 5. 独立脚本原始指标（临时脚本/临时目录均已用 `node:fs.rmSync` 清理）

```text
[P1] P1-1/2/3/5:
 build {entryBytes:4201475, chunkCount:96, mainFileCount:97, mainTotalBytes:23448886,
   initialFileCount:87, entryDynamicImports:13, entryChunkDynamicImports:11,
   docxChunk:{file:"dist-electron/main/chunks/docx-compile-service-WVSEKPPR.js",bytes:103531,inInitial:false},
   pathOwners: 7 个 path-sensitive 模块均为 ["dist-electron/main/index.js"],
   preloadCjs:true, piFiles:["entry.js"], piBytes:16318452, piUnder18MB:true}
 packagingFixture {configFilesHasMetaExclude:true, extraResourcesDoc:[true,true,true],
   beforeAsarBytes:3549, afterAsarBytes:1987, unpackedPrebuilds:["win32-x64.node"],
   leftMaps:[], leftMeta:[], leftDeps:[], leftBadPrebuilds:[], keptPdfjs:true, keptLicense:true, retain:true,
   checked:{ok:true, asarBytes:1987, asarFileCount:15, unpackedBytes:5,
            unpackedFiles:["node_modules/better-sqlite3/prebuilds/win32-x64.node"],
            unpackedFileCount:[...绝对路径数组 -> 非阻塞缺陷 §3.1]}}
 prunePotential {betterSqlite3Deps:{bytes:10257577,files:10},
   betterSqlite3PrebuildsAll:{bytes:16896640,files:8}, pdfMapFiles:10, pdfMapBytes:18203205,
   rules:{map:true,meta:true,deps:true,badPrebuild:true,keepWin:false,keepLicense:false,keepDoc:true}}
 ipc {baselineCount:169, snapshotCount:169, orderMatchesBaseline:true, orderMatchesCurrent:true,
   staticSetMatches:true, staticCount:169, updateChannels:12, preloadChanged:""}
 legacy {staticLegacyRefs:[], lazyHasDynamicImport:true, lazyHasSuspense:true, lazyHasErrorBoundary:true,
   namedExportContractSurface:true, legacyViewImportsLazy:true,
   manifest:{hasManifest:true, legacyKey:"agents/contract-review/surface/LegacySurface.tsx",
     legacyDynamic:true, legacyFile:"assets/LegacySurface-GoeWN3ee.js", legacyBytes:37332,
     indexDynamicIncludesLegacy:true, entryHasCaptureReportHtml:false},
   researchRefs:[], windowsSandboxModuleStays:true}
 deps {runtime:20, dev:12, allUsed:true,
   redactionDefs:{findMatches/solveMarker/redactionVariants/fingerprintText: 均仅 packages/approval/src/redaction-core.ts},
   lockfile:true, packageManager:"pnpm@9.15.0", neverBuilt:["better-sqlite3"],
   missingPackagingInputs:[portable-git.7z.exe, sparkii-document-parse.7z.exe, tools/fd.exe, tools/rg.exe, watchdog exe]}

[P1] P1-4-audit:
 compact50k {result:{coalesced:50000,groups:50}, weight:50000, aggIds:50,
   tables:["audit_coalesce_aggregate_ids"], vacuums:0, yields:501, maxCpuSliceMs:47, secondRun:null}
 archive49k {archived:49000, remaining:1000, resultRemaining:1000, noticeCount:1,
   archivedCount:49000, distinctCount:49000, yields:625, maxCpuSliceMs:62, vacuums:0, files:1, archiveCoalesceTables:[]}
 archiveRetry {failError:"injected mid-archive failure", mainUnchanged:true, archivedNoticeAfterFail:0,
   retry:{archived:6}, counts:{total:6,distinctIds:6}, hasRiskScope:true}
 archiveLock {first:4, second:1, ids:["lock-0","lock-1","lock-2","lock-3"]}
 weightedPrimary {result:{coalesced:7,groups:2}, agg:{eventCount:6, firstTs:T0-1000, ts:T0+9000,
   actor:"𐀀", coalesceKey:"2027-01-05|s1|workspace-file.read|a.md"}, rawLeft:[], secondNull:null}
 stageResetConcurrent {fallback:{coalesced:60,groups:1}, lateInserted:true, lateRow:true, ghost:false, bogus:false}
 conflict {conflictError:"审计聚合外部 id 冲突...", manual:"DO-NOT-TOUCH", rawStill:true}

[P1] P1-4-consolidation:
 consolidation {randomTrials:100, randomMismatches:0,
   singlePairs:[[0,1],[2,3],[4,5],[6,7],[8,9],[10,11]], singleMs:58.94,
   multiRows:10000, yields:60, maxCpuSliceMs:32, coopEqualsSync:true, pairCount:0}
 scheduler {both:[1,2], order:["one:start","one:end","two"], processed:3, abortedAt:3, logCount:3}
 knowledgeScrub {scanned:206, scrubbed:0, failedCount:0, maxLagMs:0.79, errors:0}
```

## 6. 残留与交付

- **FAIL 项**：无 §8.4 硬门槛 FAIL；仅 §3.1 非阻塞报告字段缺陷（`unpackedFileCount` 类型错误）与 §3.2 构建机/CI 打包门禁。
- 临时脚本 `apps/desktop/test/__p1_indep.test.ts` 及临时 fixture 目录已清理；未修改产品代码/既有测试/豁免记录；构建生成的 tracked 改动已还原；工作树仅新增本报告。
- 本报告新增文件：`docs/design/performance/2026-12-30-p1-test-report-independent.md`（本地 commit，不 push/PR）。
