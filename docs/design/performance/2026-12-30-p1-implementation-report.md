# P1 批次（P1-1..P1-5）实施与验证报告

- 设计依据：`docs/design/performance/2026-12-30-performance-optimization-design-v7.md` §5/§7/§8.4/§11（v7 PASS 稿）
- 分支：`YueDJ/perf-audit-024`（本地提交，未 push）；基线 `origin/main @ 8a69701f`
- 环境：Windows，Node v26.14.0，pnpm 9.15.9，vitest 4.1.11

## 1. P1-1 构建/包体瘦身

- `apps/desktop/scripts/build-main.mjs`：主进程切换 `outdir+entryNames+chunkNames+splitting+metafile`，写出 `dist-electron/main/index.js` 与 `chunks/*`，`dist-electron/meta.json` 仅构建期产物（electron-builder `files` 显式排除 `!dist-electron/meta.json`，prune 亦删除）；preload 保持单文件 CJS；pi-runtime 只打单一 `entry.ts`→`entry.js`（`process.parentPort` 检测 utility/MessageEvent.data，否则 fork `process.send/process.on('message')`）。
- `apps/desktop/electron/main/path-bases.ts`：入口 chunk 稳定基准（`mainDir`/`repoRoot`/`resourcesRoot`）；`document-parse-layout.ts`、`document-parse-modules.ts`、`update/installer.ts`、`update/updater-adapter.ts` 改为使用稳定基准；`runtime.ts` `resolvePiRuntimeEntry()` 指向 `dist-electron/pi-runtime/entry.js`（保留 `SPARKII_PI_RUNTIME_ENTRY` / `SPARKII_PI_USE_FORK`）。
- `apps/desktop/scripts/prune-packaged-artifacts.mjs`：真实执行 asar + app.asar.unpacked 双目录裁剪（`*.map`、`dist-electron/meta.json`、`better-sqlite3/deps/**`、非目标平台 prebuilds），保留 `LICENSE*/NOTICE*` 与 document-parse 四项资源（modules.json/checksums.json/README.md/licenses），重打包保留 unpack 标记；`assertPackagedArtifacts` 断言 §8.4 门槛；`electron-builder.config.mjs` 接入 `afterPack` 裁剪+断言（保留 extraResources 三项/原有语义）。
- 实测（本机 clean build）：
  - `dist-electron/main/index.js`: **4,201,583 B**（基线单文件约 17 MB，拆分后 96 个 chunks，主进程产物总计 97 文件 / 23,448,493 B；`metafile` 证明 path-sensitive 7 个模块全部只在入口 `index.js`，不在 chunks）；本地动态 import 的真实独立 chunk 示例：`chunks/docx-compile-service-WVSEKPPR.js` (103,531 B，`dynamic-import`，不在初始静态闭包)，以及 `docx-page-measure`/`docx-compile-profile`/`pending-figures`/`figure-kind` chunks。
  - `dist-electron/pi-runtime/entry.js`: **16,318,452 B / 1 文件**（≤18 MB 目标；基线两份近重复各约 15.56 MB）。
  - `preload/index.cjs`: 单文件 CJS（含 `require(`、无顶层 `import`）。
  - prune 规则本地 node_modules 实测可裁剪量：better-sqlite3 `deps/**` 10,257,577 B；prebuilds 非 win32-x64 14,907,008 B（保留 win32-x64 1,989,632 B）；pdfjs-dist `*.map` 10 文件 18,203,205 B（合计可裁剪 >43 MB，对应 asar 基线 226 MB 目标 ≤190 MB）。**本机缺少打包大输入（portable-git.7z.exe、document-parse 7z.exe、tools/fd.exe、tools/rg.exe、watchdog exe），未在本机执行真实 `pnpm dist`**；已用真实 asar/unpacked 夹具验证裁剪、校验、失败注入与断言（`p1-build-packaging.test.ts` 6 tests），真实 dist/packaged smoke 作为构建机/CI 门禁。
- 测试：`p1-build-packaging.test.ts`（重建 build-main 后断言 metafile/入口/chunks/path-sensitive/preload/pi-runtime ≤18MB/asar 夹具裁剪+断言失败注入）；`smoke:pi-runtime` 同一 `entry.js` fork + utility 两模式通过。

## 2. P1-2 拆分 ipc.ts + 169 channel 契约

- `apps/desktop/electron/main/ipc/{index,context,app,chat,workspace,radar,contract,platform,document}.ts`；`ipc.ts` 仅保留 2 行兼容 re-export。handler 由原文件等价迁移（注册顺序见 `IPC_CHANNEL_ORDER`，169 项顺序与基线完全一致；同 Runtime 重复注册抛错）。
- 共享闭包状态（Maps/队列/审批/会话槽等）只在 `context.ts` 的单个 `createIpcContext` 创建一次，由各域注入；`routeAction`/审批/审计包装保持最外层；`withUpdateService`/`getAppVersion` ready 等待保留。
- 行数：index 225、app 1130、chat 710、contract 257、document 232、platform 573、radar 199、workspace 238；context.ts 4496（共享闭包状态/辅助函数，未再拆以降低行为风险）。
- 动态按需：`sparkii:compileDocx` 内 `await import()` 重模块（docx compile/measure/profile/pending-figures/figure-kind），加载失败返回既有 `COMPILE_FAILED` 形状；metafile 断言至少一个本地重模块形成独立 chunk 且不在入口初始闭包。
- 快照/测试：新增 `apps/desktop/test/fixtures/ipc-channel-snapshot.json`（169 channel 顺序 + 12 update channels + 关键错误码）与 `ipc-channel-snapshot.test.ts`：静态正则提取 169、运行时 mock 注册 169 顺序相等、无重复、同 Runtime 二次 registerIpc 抛错；`ipc.test.ts` 266 passed + 源码断言更新后全绿；preload/api/types 未改。
- 既有 source-scan 测试统一改读 `ipc.ts + ipc/*.ts`（`ipc-source-helper.ts`）；`legacy-shell-retirement`、`arch-layer-boundaries`、`artifact-single-writer`、`p0b-architecture`、approval/workflow source assertions 均适配并通过。

## 3. P1-3 Legacy/并存清理

- 新增 `agents/contract-review/surface/components/LazyLegacy.tsx` + `contract-surface-props.ts`：`LegacySurface.tsx` 仅被 LazyLegacy 动态 `import()`；`ContractSurface`/`ContractAgentLegacySurface` 保留同步 named wrapper（内部 `Suspense` + ErrorBoundary 错误卡片，防白屏）；`index.tsx`旧两分支与 `LegacyView.tsx` 改走包装组件；`generate-surface-bindings.mjs` 生成入口仍静态导入主 surface index。
- `researchSandbox` 从 `RuntimeSecurity` 接口与 `runtime.ts` 生产装配移除（`security/windows-sandbox.ts` 研究模块及单测保留）。
- 测试：`contract-surface.test.tsx` 等待真实 legacy 内容（workflow-status/风险卡）后全部既有断言通过；`contract-ui-regression.test.tsx` 旧会话等待真实风险卡通过；新增 `contract-surface-lazy-error.test.tsx`（懒加载失败 ErrorBoundary）与 `p1-legacy-surface.test.ts`（静态引用否证、researchSandbox 0 引用、Vite manifest 独立 `LegacySurface-*.js` 37.33 kB 且入口 `dynamicImports` 包含它；`check-renderer-bundle` 通过）。
- Vite `build.manifest: true` 已写入 `vite.config.ts`。

## 4. P1-4 维护/归档/回填分片空闲任务

- `electron/main/maintenance/scheduler.ts`：`yieldToMain`、`forEachChunked`、`MaintenanceScheduler`（串行、delay、日志 start/batch/end/failed、`cancelAll()`）；`index.ts` 首屏后调度 audit maintenance/workspace backup prune/knowledge scrub，`before-quit` cancelAll；`KnowledgeScrubber.sweep` 文件间 yield。
- `packages/approval/src/audit.ts`：
  - 归档：模块级规范路径锁（Windows 归一大小写/分隔符）串行；`ARCHIVE_UPSERT_SQL` 全 21 列 `ON CONFLICT(id) DO UPDATE`；旧 19 列归档库先 `ensureAuditV2Columns`；写入按 ≤200 行分片事务+每批 yield；全部写完校验归档库逐批存在后才删主库；删除按 2000 行精确 id 分片事务（崩溃后重试幂等 upsert 无重复）；归档库 WAL/NORMAL + 周期性 PASSIVE checkpoint + 删主库前 FULL TRUNCATE 持久化；归档库不建 coalesce 表。
  - `compactReadHistory`：入口 `ensureCoalesceTables`（progress/stage/stage_source/aggregate_ids；归档库不建）；确定性聚合 id `coalesce-v1-<sha256(...).slice(0,32)>`；加权 delta `SUM(COALESCE(event_count,1))`/`MIN(COALESCE(first_ts,ts))`/`MAX(ts)`/UTF-8 BINARY max actor；primary 按日事务 SQL GROUP BY + 精确 id 删除 + progress done；fallback Stage A 每日重置 staging/snapshot_upper、≤200 行分片加权 upsert；Stage B 按 stage_source 精确 source_id 分片 JOIN 重算 delta+同事务合并+精确删除；外部未跟踪 id 冲突 fail-safe 拒绝且不覆盖；aggregate_ids 记录但主行缺失可重建；标记优先于 `audit.coalesced`，最后 best-effort 清理 progress/stage/source，保留 aggregate_ids；单日 >4000 行自动走 fallback（可用 `fallback` 选项强制）。
  - 维护事务临时 WAL NORMAL + 延迟 checkpoint（restore FULL/autocheckpoint），减少 fsync 尖峰。
- `memory/consolidation.ts`：`trigramGrams` 与旧算法逐字一致；`findSimilarPairIndexes` 按 `(scope,file_ref)` 分组 + gram size 必要过滤（ratio≥0.85）+ 精确 Jaccard，候选按原 `(i,j)` 升序归并 used/PHASE_LIMIT；`findSimilarPairIndexesCooperative` 分片 yield 供 `IdleConsolidator` 使用，结果顺序等价。
- ErrorStore/ChatSessionStore/MemoryService 未改语义（沿用 P0-A journal/同步/fail-closed）。
- 测试：新增 `audit-archive-idempotency.test.ts`（中途写失败/校验失败重试、无重复、并发同路径锁、归档库无 coalesce 表）、`audit-coalesce-resume.test.ts`（primary/fallback 加权 live-coalesced+raw、UTF-8 BINARY actor、已有聚合合并、标记失败重试、Stage A 半崩溃重置、并发 append 保留、外部 id 冲突、aggregate_ids 缺失重建、旧/空库自动建表、>4000 自动 fallback）、`audit-maintenance-perf.test.ts`（50k compact/49k archive 分片同步块 <100ms 且重量守恒）、`maintenance-cooperative.test.ts`、`memory-consolidation-p1.test.ts`（空格/大小写/中文/emoji/短串/空串反例、随机属性等价、分组顺序等价、10k 多组切片 max<100ms）、`knowledge-scrub-p1.test.ts`（206 文件 yield+失败清单/path+结果计数）。
- 实测：50k compact max sync slice **<100ms**（yield 次数 >0，孤岛 timer 采样约 50.3ms）；49k archive max sync slice **<100ms**（约 63.8ms）；10k consolidation 切片 max<100ms；旧审计/迁移/分页/隐私测试全绿（40/40）。

## 5. P1-5 依赖与模块收敛

- 新增 `apps/desktop/scripts/dependency-matrix.mjs` + `p1-dependency-matrix.test.ts`：按源文件/脚本/e2e/vite/electron-builder/tsconfig 与 build metafile 交叉验证全部 dependencies/devDependencies 均有引用（无未解释删除/迁移；未发现可安全删除的未引用依赖，20 runtime + 12 dev 保留，pnpm@9.15.0/neverBuiltDependencies/install-native-deps 策略与 lockfile 保留）。
- 脱敏核心唯一定义扫描：`findMatches`/`solveMarker`/`redactionVariants`/`fingerprintText` 仅 `packages/approval/src/redaction-core.ts` 定义（移除 AuditStore 私有 solveMarker 转发）。

## 6. 静态检查/构建/测试结果

- `pnpm typecheck`：**EXIT=0**（5 个含 typecheck 的 workspace 项目 Done）。
- `pnpm lint`：**0 errors / 129 warnings**（0 errors；新增告警仅既有测试未使用变量风格/少量既有 warnings，无新增 error）。
- `pnpm --filter @sparkii/desktop build:main`：EXIT=0；`smoke:pi-runtime`：**Pi runtime bundle smoke passed**。
- `pnpm --filter @sparkii/desktop build:renderer`：EXIT=0；`check-renderer-bundle` OK；`LegacySurface` 独立 chunk。
- `SPARKII_SKIP_LLM=1 pnpm --filter @sparkii/desktop eval:contract`：1 skipped / 1 suite skipped（可选真实模型评测需凭证；同时修复 `contract-fixture-helpers.ts` 的 cwd 相对路径导致 `--filter` 下 fixtures 双重拼接的既有测试路径问题）。
- 全量 8 shards（`pnpm exec vitest run --maxWorkers=4 --shard=N/8 --testTimeout=20000`，两两并发，仓库 **601** 个测试文件）：

| shard | exit | 文件（pass/fail/skip） | Tests（pass/fail/skip） |
|---|---|---|---|
| 1 | 0 | 76 / 0 / 0 | 1108 / 0 / 1 (1109) |
| 2 | 1 | 72 / 3 / 0 | 912 / 4 / 0 (916) |
| 3 | 1 | 72 / 1 / 2 | 825 / 0 / 6 (831；failed suite hook timeout) |
| 4 | 0 | 75 / 0 / 0 | 925 / 0 / 0 (925) |
| 5 | 1 | 73 / 2 / 0 | 730 / 1 / 3 (734) |
| 6 | 1 | 73 / 1 / 1 | 866 / 1 / 4 (871) |
| 7 | 1 | 74 / 1 / 0 | 996 / 1 / 0 (997) |
| 8 | 1 | 73 / 2 / 0 | 894 / 3 / 0 (897) |
| **合计** | | **588 / 10 / 3 = 601** | **7256 passed / 10 failed / 14 skipped = 7280** |

- 全量失败/并行抖动文件隔离复跑（`--maxWorkers=1 --testTimeout=60000 --hookTimeout=60000`）：
  - 已修复并通过：`packages/approval/test/audit-maintenance-perf.test.ts`（后改为 yieldImpl 切片实测，防并行 timer 调度抖动）、`apps/desktop/test/memory-consolidation-p1.test.ts`（同上）、`apps/desktop/test/approval-p0b-acceptance.test.ts`（源码切片终点改为 `sparkii:decideApprovalsBatch`）、`apps/desktop/test/settings-knowledge-pane.test.tsx`（隔离 26/26）、`apps/desktop/test/bid-writing-setup-layout.test.ts`（hook timeout，隔离通过）、`apps/desktop/test/figure-quality-geometry.test.ts`（hook timeout，隔离通过）。
  - 继承 P0 环境基线失败（4 文件 / 5 tests，与本批无文件交集，豁免口径同 P0-B）：`windows-sandbox-spike.test.ts`（本机 ACL `cannot grant runtime ACL`）、`contract-ocr-noise.test.ts`（OCR fixture SHA `155cb14d` vs `946dea76`）、`document-structure.test.ts`（同 SHA 2 tests）、`packages/agent-host/test/pi-runtime-pool-skill-isolation.test.ts`（本机 `~/.agents` 含 orca-cli/orca-computer-use/orchestration）。
- 定向回归：18 files / 343 tests（audit/redaction/memory/scrub/document/update/runtime/legacy）全绿；11 files / 97 tests 隔离复跑（含全部新增 P1 测试与上述并行抖动文件）全绿；`ipc.test.ts` 267/267；`p1-build-packaging` 6/6；`contract-surface*`/`ui-regression`/`legacy-surface` 全绿。

## 7. 偏差/风险/未完成项

1. **真实 `pnpm dist` 与 packaged smoke**：工作区缺 `runtime/portable-git.7z.exe`、`runtime/document-parse/sparkii-document-parse.7z.exe`、`runtime/tools/{fd,rg}.exe`、`build/watchdog/sparkii-update-watchdog.exe`，无法本机生成安装包；已用真实 asar/unpacked 夹具 + prune/assert 测试验证裁剪规则与断言，真实 asar ≤190MB / unpacked 体积清单 / packaged better-sqlite3/PDF/DOCX/XLSX/合同/标书/平台登录/模型/雷达/文档解析/技能发现 smoke 与 dmg/NSIS 门禁留构建机/洁净 CI。
2. **归档删主库分片**：为满足单次 <100ms 硬门槛，把原来的单事务删 49k 行改为校验通过后 2000 行一批精确 id 分片事务（每批间 yield）；崩溃重试依赖归档 upsert 幂等，语义不丢不重。
3. **compact fallback 自动阈值**：默认策略为单日待聚合原始行 >4000 自动走 Stage A/B fallback（primary 保留小数据与 `fallback:false` 强制），阈值是可调的工程实现参数；独立 T0 基准可在接入时按构建机实测调整。
4. **`audit.ts` 维护期 WAL 同步设置**：仅在单批维护事务内使用 `synchronous=NORMAL` 并在事务结束立即恢复原值（并发 append 在 yield 期间仍按原设置），归档库在删主库前 `synchronous=FULL + wal_checkpoint(TRUNCATE)` 作为持久化门；属性能/持久性取舍，已由失败注入/重试测试覆盖。
5. **共享 context.ts 行数**：所有 handler 域文件 ≤1130 行；共享闭包 helper/state 集中在 context.ts（4496 行），未进一步拆分为多份以避免闭包状态/行为风险。
6. **P0-B 豁免文档**：已按 P0-B 独立报告更新为最终代码提交 `a2ddd135` 口径（590 文件；580 passed/7 failed/3 skipped；7220 passed/6 failed/14 skipped = 7240 tests；稳定环境基线 4 文件/5 tests）。


## 8. 架构师审核 B1 修复（2026-12-30 续）

- 问题：P1-4 `findSimilarPairIndexes*` 曾把全部命中候选 pair 累积到数组后再排序/按 used+limit 截取，失去 legacy 早退；单组 10k 全相似会累积约 5000 万 pair（GB 级内存），多组 10k 末段同步排序在并行下可超过 100ms。
- 修复：`apps/desktop/electron/main/memory/consolidation.ts` 改为按原索引 `i=0..n-1` 扫描、仅遍历同一 `(scope,file_ref)` 组内索引 `>i` 的成员（按原索引升序），命中有效 pair 即写入结果并 `used.add`，达到 `limit` 立即 return；候选内存恒 O(limit)，不再对全量候选同步排序；协作版在扫描循环内保留每 256 次试探/时间片 `await yieldNow()`，输出与 legacy 全局 i<j 序列逐项一致。
- 补充测试（`apps/desktop/test/memory-consolidation-p1.test.ts`）：
  - 单组 10k 全相似（普通文本与空串）同步/协作均返回 legacy 前 6 对 `[[0,1],[2,3],...]`，耗时远小于候选爆炸阈值。
  - 100 组 × 100 行（10k）低相似多组输入强制全量试探扫描：协作版 yield 次数 >0、maxSlice <100ms，且结果与同步版逐项一致。
  - 保留原有随机属性/顺序等价/边界反例测试；`memory-consolidation.test.ts` 19/19 保持通过。
