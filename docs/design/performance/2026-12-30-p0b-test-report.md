# P0-B 实施与测试报告（0.2.4 性能批次）

- 日期：2026-12-30
- 分支：`YueDJ/perf-audit-024`（本地提交，未 push / 未开 PR）
- 设计依据：`docs/design/performance/2026-12-30-performance-optimization-design-v7.md` §4 P0-B（P0-3 → P0-4 → P0-6）、§7 不变量、§8.3 验收门槛、§11
- 基线：`main @ 8a69701f`；P0-A 已通过架构师结尾审核与独立测试复测（`61fd571b` / `f377787c` / `bb6860cd`）

## 1. 实施范围与关键落地

### P0-3 首次启动 runtime provisioning 后台化 + 启动页 + 文档解析懒加载
- 新增 `apps/desktop/public/boot.html`（纯 HTML/CSS，无脚本/preload API）；`index.ts` 在 `app.whenReady()` 早期创建窗口、加载启动页并显示；生产 `loadFile(dist/boot.html)`，`VITE_DEV_SERVER_URL` 或缺失 boot.html 时使用内联 `data:text/html` 启动页；`assemble` 失败通过受控 `executeJavaScript` 更新启动页错误文案并写 `startup failed` 日志，不白屏。
- 启动页之后、`loadFile(dist/index.html)` 之前才安装导航守卫与 `registerIpc`；`markFirstPaint`/主题背景仍在应用页加载后执行；`knowledgeScrub.sweep()` 延后到应用页切换后（`setTimeout 0`）。
- `runtime-provision.ts` 拆分 `ensureSearchTools`（先执行、独立单飞、轻量复制 fd/rg）与 `ensurePortableGit`（仅 Portable Git，支持 `AbortSignal` kill 子进程与可注入 deps 单飞）；`ensureRuntime` 保留兼容但默认不 eager 解压 document-parse（`includeDocumentParse` 显式开启）。`index.ts` 后台并行任务写 `runtime provision start` / `runtime search tools ready` / `runtime ensure failed` / `runtime verify` / `runtime provision complete`，`before-quit` 注册 provisioning abort。
- `document-parse-layout.ts` 统一 `resolveResourcesPath`（显式参数 > `SPARKII_RESOURCES_PATH` > `process.resourcesPath` > 纯 Node 跳过），archive/checksums/ensure 均使用；`ensureDocumentParse` 增加按 dest+archive+checksum 的模块级单飞，失败 `finally` 清 rejected 以允许重试；`document-read.ts` 默认路径显式传 `process.resourcesPath`。
- `document-parse-modules.ts`：`defaultModulesCatalogPath(resourcesPath?)` 与 catalog 读取支持资源路径并保留开发/单测仓库候选；模块 catalog 可解析 baseline/seal/formula/chart；未解压时 `listDocumentParseModules` 不误报已装且不创建 models；`downloadDocumentParseModule`/`importDocumentParseModule` 在写入前 `ensureDocumentParse` 并校验 READY，IPC `list/import/download` 同步适配（失败保留既有错误码/文案）。
- `electron-builder.config.mjs` 的 `extraResources` 仅新增 `runtime/document-parse/modules.json`、`README.md`、`licenses` 三项（源文件均存在）；新增 `scripts/prune-packaged-artifacts.mjs` 保留清单 manifest（`modules.json`/`checksums.json`/`README.md`/`licenses`，完整 prune 属 P1-1）。
- `verifyArchiveChecksum` 改为固定 512 KiB 缓冲流式读取并每块 `setImmediate` 让出，哈希结果/错误语义不变。
- 动态 shell 就绪：`HostShellAdapter` 新增必填同步 `canRun()`；`createHostShellAdapter` 实现同 `helperMissing()` 判据且 `probe()` 每次重测；`runtime.ts` 的 `hostShellReport` 改为 live getter，`platformReadyFor('process.exec')` 读 `hostShell.canRun()`；`ipc.ts` `allowShellExecution` 改为动态谓词 `() => rt.security?.hostShell.canRun() === true`；`runtime-action-router` 支持 boolean/函数谓词且每次请求求值。`legacy-shell-retirement.test.ts` 断言更新为动态就绪并保持 AppContainer 隔离原意。
- `sparkii:diagnostics.runtime` 改为 `getCachedRuntimeVerification(process.env)`：无 runtime 返回既有 `runtime not provisioned`；runtime 存在但未验证返回完整 `RuntimeVerification` 形状的 `runtime verify pending`；仅真实 `verifyRuntime` 成功后才更新 ready/versions 缓存，不 spawn。

### P0-4 更新 `startupScan` 移出首屏 + 完整后台校验
- `setupUpdateService` 在 `win.loadFile` 前完成快速初始化（HMAC/`initUpdateService`/`updateService` 赋值/quit guard），仅启动后台 `startupScan()`（不 await，失败写可见 warn 日志）；`startUpdateScheduling` 移到 `updateService.whenReady()` 之后（仍遵守 90s 启动延迟）。`before-quit` 设置 `appQuitting` 防止已退出时再启动调度，并调用 `shutdown` 停止扫描/调度。
- `UpdateService` 新增 `whenReady(): Promise<void>`（init 时创建，首次 scan settle/abort/异常/未启动确定 resolve），`startupScan()` 同进程单飞返回同一 Promise；所有状态/动作入口等待 ready；`shutdown()` 先 `abort()` 再有界（2s）等待 scan settle。
- `verifyArtifactBytes(..., { signal })` 返回 `{ok:false, reason:'ABORTED', aborted:true}`，流式读取每 2 MiB `setImmediate` 让出；`verifyCompanion`/`scanPending` 全路径在读取/JSON parse/哈希/fail()/删除/审计前检查 abort，中止不写审计/不删包；`startupScan` 各步骤（audit chain、mirror、read、scanPending、verifyStartupWith、状态/审计写入前）检查 abort，中止不改 state/phase/local；`scanPending` 并发调用同参数键单飞、结束后清理（无跨进程/元数据缓存）。
- 保持每次完整 SHA-512/bytes 校验（无 size/mtime memo、无 `verified-artifacts.ts`）；同大小 + 恢复 mtime 篡改仍被 `ARTIFACT_INVALID` 删除并写 `update.verify-failed`；安装前无条件重验/`STATE_TAMPERED`/审计链/当前版本 pending 保留未改。
- `ipc.ts` `withUpdateService` 统一 `await s.whenReady()` 后再调用；新增 `UpdateServiceLike.whenReady()`；`getAppVersion` 也经 `withUpdateService`；`update-ipc.test.ts` fake service 补齐 `whenReady`/`resetInstallId`。

### P0-6 雷达同步错相位与主线程事务减负
- `startPeriodicTimer(intervalMs = 300_000, opts?: { initialDelayMs?: number })`：默认不传首拍仍 `300_000`；`runtime.ts` 生产装配通过 `radarInitialPeriodicDelayMs(dataDir, version)` 派生确定性 60s–180s 首拍偏移传入 coordinator，永不联网/不依赖时钟时区，避免与平台 300s 对齐。
- `applyDeltaPageForCoordinator`：纯字段规范化（object/id 形状、`tenderColumns` JSON/字段校验、removed 基本形状）在事务外；所有 DB 依赖决策（generation、tombstone/revision 比较、upsert WHERE、syncAttachmentFlags、removed 查询/删除、token 提交）保留在单事务内；prepared statements 事务外预 prepare，附件 flags 同步按事务内语句批量更新且语义等价。
- 新增 `input.deferEvents?: boolean`：默认/false 逐字保持旧同步发射与返回字段（不返回 `events`）；true 时返回浅拷贝 `events` 且不改变其他结果字段；取消/删除仍按旧时序。
- `RadarSyncCoordinator.drain` 传 `deferEvents:true`，await `emitPageEvents`（每批 ≤20 条 `yieldToMain` 后逐条 `emitCacheChanged`，每批/每条前检查 `isCurrent`；epoch/account 切换丢弃剩余事件并清空队列；已提交 token 不回滚；`finally` 清理队列）；页间/请求后/附件清理后/yield 后补齐 `isCurrent` 检查；新增 `radar_sync_page` 诊断日志（page/items/removed/applyMs，无敏感 payload）；新增可注入 `yieldToMain`（测试 seam）。

## 2. 定向测试、静态检查与构建（真实输出摘要）

- `pnpm typecheck`：全部 10 个 workspace project Done，EXIT=0。
- `pnpm lint`：`✖ 101 problems (0 errors, 101 warnings)`（与基线一致的既有 warning；P0-B 新增/修改文件 0 error、未新增 warning）。
- `pnpm --filter @sparkii/desktop build:main`：`bundled dist-electron/main/index.js`、`preload/index.cjs`、`pi-runtime/utility-entry.js`、`pi-runtime/fork-entry.js`，EXIT=0（prebuild 重编的 tracked native exe 已 `git checkout --` 还原）。
- `pnpm --filter @sparkii/desktop build:renderer`：Vite 构建成功、`[check-renderer-bundle] OK: no Node-only markers in renderer assets`，`dist/boot.html` 已生成。
- P0-B 相关定向回归：
  - 核心文件一组（39 files：update 全套、update-state-mirror/version-traversal/service-settings/platform-source、update-background-scan、radar 系列 + radar-sync-apply-perf、runtime-provision）：**39 passed (39) / 822 passed | 2 skipped (824)**。
  - IPC/文档/runtime/shell 一组（14 files：ipc、host-shell-*、update-ipc、update-artifacts、legacy-shell-retirement、runtime-provision、runtime-action-router、document-read*、document-parse*）：**14 passed (14) / 439 passed | 2 skipped (441)**。
  - 新增/修改专项最终复跑（document-parse-checksum-lag、update-background-scan、update downloader/local-artifacts/service、runtime-provision、document-parse-singleflight、radar-sync-apply-perf、boot-splash、runtime-dynamic-shell-ready）：**通过（除 checksum lag 在 2 worker 并行受其他子进程 CPU 争用瞬时 52.98ms 外，单文件隔离 1/1 通过；其余 9 files 111 tests 全绿）**。

## 3. §8.3 P0-B 验收门槛与实测结果

| 检查 | 结果 |
|---|---|
| 全量 tests/typecheck/lint | typecheck/lint 全绿（0 errors）；全量 8 shards 见 §4：**590 文件 / 7,231 tests = 7,211 passed / 6 failed / 14 skipped**，其中 4 个文件/5 tests 为环境基线失败（与本批无代码交集，见豁免文档），1 个并行超时文件隔离通过 |
| 启动画面/首屏 | 隔离 dev Electron 临时数据目录/临时 runtime/tools 实测：firstWindow **1951ms**、window visible **2122ms**、应用页加载 **2860ms**（均 ≤3s）；首帧为 `dist/boot.html`，含“正在准备运行环境”；`fd.exe/rg.exe` 已复制到临时 runtime/tools；日志含 `runtime provision start` / `runtime search tools ready` / `runtime provision complete`。说明：本机仓库无真实 Portable Git 7z SFX（构建产物未入库），真实 83s 解压未在本机重放，后台单飞/abort/工具先复制由单测覆盖 |
| 动态 shell 就绪 | `runtime-dynamic-shell-ready.test.ts`：空 runtime `canRun()=false` 时同一 router 返回既有 `SHELL_DISABLED` 且产生 `action.denied` 审计；写入 bash/helper 后同进程同 router 转 `executed`；`probe()` 每次重测；ipc/host-shell/static 测试全绿 |
| 文档解析 | 打包 resourcesPath 单飞/失败清理/重试/无 override 解压/未解压不写 models/catalog baseline/seal/formula/chart/list 不误报已装/缺失 catalog 空表/下载导入前置 ensure 均绿；88 MiB `verifyArchiveChecksum` 隔离实测 total **848.4ms**、**maxLag 12.8ms < 50ms**；`sparkii:diagnostics.runtime` 未验证返回完整 `RuntimeVerification` 形状 `runtime verify pending`（不 spawn），仅真实 verify 后更新 cache；`getDocumentParse` 精确返回不变 |
| 更新后台扫描/B5 | `setupUpdateService` 快速 init + 后台 scan + `whenReady`/IPC 门控/单飞/shutdown abort 全绿；同大小+恢复 mtime 篡改重新完整哈希 → `ARTIFACT_INVALID` 删除 + `update.verify-failed`；abort 于 read/JSON parse/流阶段均返回 `ABORTED`、不写审计/不删包/不改状态、`whenReady` 必 settle、下一实例重扫成功；345 MiB `verifyArtifactBytes` 实测 total **2,388ms**、**maxLag 12.8ms < 100ms**；安装前重验与当前版本包保留既有测试全绿 |
| 雷达同步/B9 | 5000 行合成库 100 条单页：deferEvents **21.38ms**、默认同步含事件 **16.23ms**（均 <50ms）；1000 条 10 页 coordinator：total **196.9ms**、**maxLag 22.5ms < 100ms**、1000 条 `tender-upserted` 事件顺序正确；epoch 切换丢弃旧事件/清队列/token 不回滚/新账号不污染测试通过；默认 timer 首拍 `300_000`，生产偏移确定性 60–180s 且 ≠300s；DB revision/tombstone/generation 事务内测试通过；radar 协议回归全绿 |
| 启动 event-loop lag | 启动阶段未注册新的重型同步路径；上述 88 MiB/345 MiB 流式校验 max lag 分别 12.8ms / 12.8ms；雷达单页/1000 条 max lag 22.5ms；均低于 100ms 硬上限 |

## 4. 全量分片结果（8 shards，`--maxWorkers=4 --testTimeout=20000`）

| shard | exit | 文件（pass/fail/skip） | Tests（pass/fail/skip） | 备注 |
|---|---|---|---|---|
| 1 | 0 | 74 / 0 / 0 | 1092 / 0 / 1 (1093) | |
| 2 | 1 | 73 / 1 / 0 | 916 / 1 / 0 (917) | `windows-sandbox-spike` 1（ACL 环境基线） |
| 3 | 1 | 71 / 1 / 2 | 823 / 1 / 6 (830) | `tender-radar-surface` 1 并行超时（隔离通过） |
| 4 | 0 | 74 / 0 / 0 | 931 / 0 / 0 (931) | |
| 5 | 0 | 74 / 0 / 0 | 735 / 0 / 3 (738) | |
| 6 | 1 | 72 / 1 / 1 | 851 / 1 / 4 (856) | `contract-ocr-noise` 1（fixture SHA 环境基线） |
| 7 | 1 | 71 / 2 / 0 | 984 / 3 / 0 (987) | `pi-runtime-pool-skill-isolation` 1 + `document-structure` 2（环境基线） |
| 8 | 0 | 73 / 0 / 0 | 879 / 0 / 0 (879) | |
| **合计** | | **582 / 5 / 3 = 590** | **7211 / 6 / 14 = 7231** | |

隔离复跑 5 个失败/并行超时文件：`--maxWorkers=1 --testTimeout=60000 --hookTimeout=60000` → **1 passed (tender-radar-surface) / 4 failed (windows-sandbox-spike 1、contract-ocr-noise 1、document-structure 2、pi-runtime-pool-skill-isolation 1)**；4 个稳定失败文件均为环境基线且 `git diff --name-only 8a69701f` 无交集，详见 `2026-12-30-p0b-ci-test-exemptions.md`。

注：全量 shard 记录在最终工作树同一主体代码上执行；之后仅做两处性能微调（update 流式让出 4MiB→2MiB、checksum SHA-256 改 512KiB 固定缓冲读取），并已重跑受影响专项并记录上述实测数字。

## 5. 偏差 / 风险 / 未完成项

1. **真实 Portable Git 首启解压时长**未在本机重放（仓库无 `runtime/portable-git.7z.exe` 构建产物，按约定不写 owner runtime）；启动页/工具先复制/后台单飞/abort 已通过隔离 Electron 与单测验证；真实安装版 83s 解压场景与打包产物 `extraResources`/prune 实际打包核对应在带完整运行时的构建机/洁净 CI 复核。
2. `prune-packaged-artifacts.mjs` 本批仅落地 P0-B 要求的保留清单 manifest，不执行 P1-1 裁剪逻辑（按要求不做 P1 范围）；P1-1 需在 `afterPack` 接入并实现 asar/unpacked 裁剪。
3. 全量分片的 4 个环境基线失败沿用 P0-A 豁免条件（洁净 CI 隔离 `~/.agents` 技能目录、统一 fixture 换行、可用 ACL 环境复跑）；`windows-sandbox-spike` 在本机隔离复跑也报 `cannot grant runtime ACL`，属本机 ACL 环境问题，与本批改动无文件交集。
4. `runtime verify` 日志保持既有 debug 级别（默认 info 级别不会落盘，与改造前兼容）；provision start/search tools ready/provision complete 为 info 级别。
