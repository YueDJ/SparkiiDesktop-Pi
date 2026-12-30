# SparkiiDesktop 0.2.x 性能架构摸底报告

- 日期：2026-12-30
- 仓库：SparkiiDesktop-Pi，`main` @ `8a69701f`（0.2.4 发布提交）
- 范围：只读诊断。**未修改任何产品代码、未提交 PR/push**；仅在 `docs/design/performance/` 新增本报告。
- 证据来源：
  1. 0.2.4 安装实例：`%LOCALAPPDATA%\Programs\sparkii-desktop`（`Sparkii.exe` 0.2.4，安装目录 911 MB）
  2. 本机真实数据目录（只读）：`%LOCALAPPDATA%\SparkiiDesktop\data`（667 MB）
  3. 真实日志：`%LOCALAPPDATA%\SparkiiDesktop\data\logs\sparkii.log.jsonl`（3,387 行 / 743,457 B）
  4. 在隔离临时目录（`SPARKII_DATA_DIR` / `SPARKII_RUNTIME_ROOT` / `APPDATA` / `LOCALAPPDATA` / `--user-data-dir` 均指向 `%TEMP%` 下的独立目录）中启动安装版 0.2.4 做冷/热启动计时；只结束自己启动的 PID 树，未写入真实数据目录与真实 runtime。
  5. 对真实 DB/日志的**临时副本**执行生产代码路径的微基准（用仓库源码打包出的 `AuditStore` / `Logger` / `KnowledgeScrubber` 原类）。

> 说明：本文把“实测数据”和“仅代码推导/待验证假设”分开。凡是直接测到的给出命令/环境与毫秒数；无法在本机复现 owner 全部条件的（例如杀软扫描、NSIS 安装耗时、owner 端日志大小），统一放进「待验证假设」。

---

## 0. 执行摘要

| 现象 | 根因（已定位） | 关键证据 |
|---|---|---|
| 安装 0.2.4 后启动要 5–10 分钟 | 启动路径在窗口 `show()` 前串联了：①首次启动同步解压 Portable Git（实测 **83.9 s**）+ 校验/解压 document-parse（**2.3 s + 15.5 s**）；②每次启动 `MemoryService` 构造器无条件全量重写日志（743 KB 实测 **48.3 s**）；③平台登录态下 `platform.start()` 触发 bootstrap→`/client/llm`→`onSecret`，同步全量脱敏日志与审计库（实测分别 **39–54 s** / **16.1 s**）；④`startupScan` 每次启动重新 SHA-512 校验 345 MB 残留安装包（实测 **3.8 s**）。 | `index.ts:261-439`、`runtime.ts:302-318`、`memory/service.ts:133`、`logger.ts:157-181`、`runtime.ts:499-507`、`platform-llm.ts:823-824`、`runtime-provision.ts:49-63`、`document-parse-layout.ts:108-123`、`update/local-artifacts.ts:126` |
| 每约 10 分钟“各种转、30–60 秒无响应” | 真实触发周期在日志里是 **每 300.1 s（5 分钟）** 一次的平台 LLM 5 分钟刷新；刷新每次都调用 `storeKey()`→`onSecret()`，即使 Key 完全没变也同步执行：`Logger.registerSecret()`（整文件读取+逐行 JSON/脱敏+整文件重写，实测 2,953 行 **39.6 s**、3,387 行 **53.8 s**）+ `AuditStore.redactTexts()`（全表 16 列扫描+冗余 VACUUM，实测 29,738 行 **16.1 s**）+ ErrorStore/ChatStore 同步脱敏。这些全部在主进程事件循环上同步执行，期间所有 IPC/窗口交互卡死。 | `platform-llm.ts:235,590-597,606-637,823-824,513-525`、`runtime.ts:499-507`、`logger.ts:128-181`、`privacy-redactions.ts:67-97,154-216`、`approval/src/audit.ts:758-805`、真实日志 `04:34:55.197→04:35:34.062`（**38.9 s**）、`05:14:55.604→05:16:00.570`（**65.0 s**）、`07:09:42.375→07:10:16.307`（**33.9 s**）等 |
| 是否“屎山/臃肿” | 事实：生产 TS/TSX **169,810 行 / 624 文件**（不含测试）；测试 **176,080 行 / 593 文件**；主进程 **66,470 行 / 174 文件**，其中 `ipc.ts` 单文件 **7,237 行 / 169 个 `ipcMain.handle`**；安装目录 **911 MB**，`app.asar` **226 MB**（解包 288.5 MB / 15,730 文件），主进程 bundle **17.8 MB**，`pi-runtime` 两个近重复 bundle 各 **15.56 MB**；依赖锁定 **736** 个 resolution，`node_modules/.pnpm` **677** 个目录。重复/遗留实现与真死代码需要按清单逐项确认（本报告只列事实，不直接下“屎山”结论）。 | 见 §3 |

---

## 1. 启动慢：根因链路与每步耗时证据

### 1.1 启动调用链（从进程入口到窗口可见）

所有步骤都在 `app.whenReady()` 后、`win.show()` 前执行；窗口以 `show: false` 创建（`apps/desktop/electron/main/index.ts:324-336`），只有 `loadFile` 完成后才 `show()`（`index.ts:432-437`），因此中途任何同步阻塞都直接表现为“点了图标很久不出窗口”。

```
app.whenReady()                                          index.ts:261
 ├─ new Logger(logs, ...)                               index.ts:265
 ├─ await loadSettings(dataDir)                         index.ts:266
 ├─ await ensureRuntime(...)                            index.ts:268  ← 【首次启动】阻塞
 │    ├─ needsProvision → spawn portable-git.7z.exe     runtime-provision.ts:49-56,155-164
 │    ├─ ensureSearchTools → copy fd/rg                 runtime-provision.ts:57,65-80
 │    └─ ensureDocumentParse                           runtime-provision.ts:59; document-parse-layout.ts:108-123
 │         ├─ verifyArchiveChecksum (88MB SHA-256)      document-parse-checksum.mjs:33-40
 │         └─ spawn sparkii-document-parse.7z.exe      document-parse-layout.ts:140-149
 ├─ await verifyRuntime(process.env)                    index.ts:276; runtime-provision.ts:98-142
 │    └─ spawn: bash --version; bash -c git --version; fd --version; rg --version
 ├─ await assemble({profiles,...})                     index.ts:287; runtime.ts:260-765
 │    ├─ loadProfile × 6 / loadAgentRuntimes           runtime.ts:263-293
 │    ├─ new AuditStore / ChatSessionStore / ErrorStore runtime.ts:294-301
 │    ├─ new MemoryService(...)                        runtime.ts:302-318
 │    │    └─ logger.redactMemoryPromptLogs()  ←【每次启动】无条件整日志重写  memory/service.ts:133
 │    ├─ new Keyring / AgentDataService / MemoryService...
 │    ├─ trustDirs.init / hostShell.probe              runtime.ts:690-730（assemble 内）
 │    ├─ platformLlmRef.start()                        runtime.ts:737
 │    └─ radarAttachments.scheduleIdleCleanup(1500ms)  runtime.ts:739; tender-radar-attachment-cache.ts:609-614
 ├─ void knowledgeScrub.sweep()  (不 await，但占主线程)  index.ts:306-308
 ├─ await platform.init()                              index.ts:309; platform-session.ts:285-307
 ├─ await platformLlm.syncInitialState()               index.ts:312
 ├─ await contractConfig.init()                        index.ts:313
 ├─ new BrowserWindow({show:false})                    index.ts:324
 ├─ registerIpc(...)                                   index.ts:337
 ├─ radarSyncCoordinator.startPeriodicTimer()          index.ts:355; radar-sync-coordinator.ts:331-345
 ├─ rt.platform.start()  → 后台 bootstrap()            index.ts:357; platform-session.ts:310-312
 │    └─ live 状态 → onPlatformStatus → refreshFromPlatform('session')  platform-llm.ts:566-585
 │         └─ storeKey → onSecret → 同步脱敏日志/审计库  platform-llm.ts:522-525,823-824; runtime.ts:499-507
 ├─ await setupUpdateService(...)                      index.ts:396; index.ts:162-258
 │    ├─ resolveUpdateHmacKey(keyring)                 index.ts:166
 │    ├─ await updateService.startupScan()             index.ts:245
 │    │    ├─ verifyAuditChain(dataDir)                update/service.ts:1244
 │    │    └─ scanPending → verifyCompanion → verifyArtifactBytes  update/local-artifacts.ts:46-127,137-181
 │    │         └─ 对 pending/<version>/<installer>.exe 全量 SHA-512  downloader.ts:68-88
 │    └─ startUpdateScheduling(...)                    index.ts:247; update-bootstrap.ts:476+
 ├─ await win.loadFile(dist/index.html)                index.ts:434
 └─ win.show()                                         index.ts:437
```

### 1.2 实测：隔离临时目录启动 0.2.4

所有测量均为同一台 Windows 机器、同一安装版 `Sparkii.exe`，通过独立 `SPARKII_DATA_DIR` / `SPARKII_RUNTIME_ROOT` / `APPDATA` / `LOCALAPPDATA` / `--user-data-dir` 隔离；结束后仅 `taskkill /PID <自己启动的 PID> /T /F`。

| 场景 | 数据/运行时 | 实测结果 | 备注 |
|---|---|---|---|
| **二次启动基线（空数据）** | 复用已解压的真实 runtime；临时空 data；临时 APPDATA | 启动→`radar_attachment_cleanup`（assemble 末尾的 1.5 s 定时器）**5,041 ms**；启动→进程 `MainWindowTitle=Sparkii` **6,274 ms** | 见下注 1 |
| **首次启动（全新 runtime + 空 data）** | 临时空 `SPARKII_RUNTIME_ROOT`，触发 Portable Git + document-parse 解压 | 启动→`radar_attachment_cleanup` **95,042 ms**；按基线差值推算窗口可见约 **96.3 s** | 隔离环境，无杀软额外扫描；见下注 2 |
| **带真实日志副本的热启动** | 复制真实 data 的 logs（743 KB）、audit/errors/sessions/memory/contract-review 等到临时目录；**不带 keyring/updates**；复用已解压 runtime | 启动→`MainWindowTitle=Sparkii` **56,151 ms** | 对比空数据 6,274 ms，增量 **≈ +49.9 s**，与 `Logger.redactMemoryPromptLogs` 微基准 48.3 s 吻合 |
| **纯解压步骤拆解** | 直接运行安装包附带的 7z SFX 到临时目录 | Portable Git SFX（57 MB 压缩）解压 **83,930 ms**；document-parse SFX（88 MB 压缩）SHA-256 **2,311 ms**，解压 **15,451 ms**（252 文件，解压后 288.7 MB） | 见下注 2 |
| **依赖运行时探测** | `spawnSync` 测真实 runtime | bash `--version` 266 ms；fd 239 ms；rg 217 ms；`bash -c "git --version"` 1,329 ms；并发总耗时约 **2.0 s** | `runtime-provision.ts:121-126` |
| **pending 安装包校验** | 真实 `data/updates/pending/0.2.4/Sparkii-0.2.4-win-x64.exe` | 文件 **345,438,035 B（330 MB）**，流式 SHA-512 实测 **3,816 ms**（86 MB/s） | `update/local-artifacts.ts:126` 每次 `startupScan` 都会调用 |

> 注 1：`radar_attachment_cleanup` 由 `runtime.ts:739` 在 assemble 内以 1.5 s 延迟调度（`tender-radar-attachment-cache.ts:609`），因此“启动→该日志”约等于 assemble 完成 + 1.5 s；窗口标题比该标记晚约 1.23 s（空数据基线）。
>
> 注 2：首次启动的 95 s 与分步之和（83.93 + 2.31 + 15.45 + 2.05 = **103.7 s**）同量级；组合运行略快，推测是系统文件缓存/解压并发差异。此处未计 Windows Defender 实时扫描、NSIS 安装写入磁盘、或机械盘/网络盘减速。

### 1.3 更致命的“每次启动”开销：无条件全日志重写

`MemoryService` 构造器（`apps/desktop/electron/main/memory/service.ts:121-148`）在 assemble 期间（`runtime.ts:302`）无条件调用：

```ts
try { this.deps.logger?.redactMemoryPromptLogs(); } catch ...
```

`Logger.redactMemoryPromptLogs()`（`apps/desktop/electron/main/logger.ts:157-169`）：

1. `readFileSync` 整个日志；
2. 逐行 `JSON.parse` 过滤 `msg === 'memory prompt block appended to saddle'`；
3. **即使一行都没匹配，也会把全部行 `redactLine` 后整文件重写**（`logger.ts:168` → `rewrite` `logger.ts:149-156`）。

`redactLine`（`logger.ts:128-137`）对每一行执行 `JSON.parse` → `redactValue`（递归每个字符串调 `redactText` → `PrivacyRedactions.redact`）→ `serializeVerified`（递归每个字符串再查 `containsRegisteredValue`）。而 `PrivacyRedactions.refresh()`（`privacy-redactions.ts:67-97`）在**每次** `contains/redact/marker` 调用时都会：

- `lstatSync(initializedFile)` + `readFileSync(initializedFile)`（第 68-71 行）；
- `lstatSync(redactionFile)`（第 75 行），签名相同才提前返回。

于是成本 = 日志行数 × 每行字符串数 × 多次同步文件元数据/读取 + 逐位置 SHA-256（`privacy-redactions.ts:154-168`）。这解释了为什么 743 KB 日志就能卡接近一分钟。

**微基准（真实 `Logger` 源码打包类 + 真实日志临时副本，Node 26，Windows）**：

| 操作 | 输入 | 实测耗时 |
|---|---|---:|
| `Logger.registerSecret(["X".repeat(50)])` | 3,381 行 / 743 KB 完整日志副本 + 已有隐私登记文件 | **53,841 ms** |
| `Logger.registerSecret(["Y".repeat(50)])` | 04:35 时点的日志前缀副本：2,953 行 / 633 KB | **39,574 ms** |
| `Logger.redactMemoryPromptLogs()` | 3,387 行 / 743 KB 日志副本 | **48,267 ms** |

> 微基准为 Node 26 独立进程；生产是 Electron 内置 Node，绝对值有差异（日志观测到的生产阻塞是 33.9–65.0 s），但量级和“按日志行数线性增长”的结论一致。当前真实日志 3,387 行已经能产生约 40–54 s 的单次阻塞；日志没有任何轮转/大小上限（`Logger.log` 只 `appendFileSync`，`logger.ts:208-225`），只会越来越慢。

### 1.4 平台刷新在启动阶段也会触发同一阻塞

`rt.platform.start()`（`index.ts:357`）不 await，但有票时会启动 `bootstrap()`（`platform-session.ts:310-312`）；bootstrap 成功 `emit()` 状态 `probing→live`，`PlatformLlm.onPlatformStatus`（`platform-llm.ts:566-585`）会 `refreshFromPlatform('session')`；`/client/llm` 返回 `token_source: "api_key"` 时调用 `storeKey()`（`platform-llm.ts:823-824`），进而 `registerSecret()`（`platform-llm.ts:522-525`）→ `runtime.ts:499-507` 的 `onSecret`。该同步工作发生在 `win.loadFile()`（`index.ts:434`）和 `win.show()`（`index.ts:437`）之前/期间，会把启动进一步拖长。

真实日志中可以看到启动后立刻出现同样的长 gap：例如 `2026-12-30T06:04:38.798Z platform_request bootstrap` → `06:05:03.227Z platform_llm_config_loaded`（**24.4 s**），期间还有 `06:04:39.075`→`06:05:03.132` 的 24.1 s 无日志空窗。

### 1.5 首次启动 vs 后续启动的结论

- **安装后首次启动（runtime 未解压）**：
  - 本机实测最低成本：Portable Git 解压 ~84 s + document-parse 校验/解压 ~18 s + verifyRuntime ~2 s ≈ **~1.6–1.7 分钟**（隔离环境，无额外杀软耗时）。
  - 如果数据目录里已有旧日志/审计/会话（升级安装保留数据目录的情况）：再加 `redactMemoryPromptLogs` ~48 s（743 KB 日志）、平台刷新 `onSecret` ~40–60 s、pending 安装包 SHA-512 ~3.8 s、以及可能的知识清扫/大库初始化 → 本机合计约 **3–4 分钟**；owner 报告的 5–10 分钟还需把 Windows Defender/NSIS 安装与冷盘因素计入（待验证假设 H1/H2）。
- **后续启动（runtime 已解压）**：
  - 不要误以为“后续启动就快了”：只要已有日志，`MemoryService` 构造器的 `redactMemoryPromptLogs` 每次启动仍会整文件重写。本机隔离实测带真实日志副本热启动 **56.2 s**（空数据基线 **6.3 s**）。
  - 如果 `pending/0.2.4` 安装包还在，每次启动额外 SHA-512 345 MB 约 **3.8 s**（真实数据目录当前仍有 330 MB pending 安装包，`data/updates` 总计 544 MB）。
  - 平台登录态下启动还会触发一次 `onSecret`（日志 + 审计库同步脱敏）。

---

## 2. 周期性 30–60 秒卡死：根因链路与证据

### 2.1 主链路（逐行）

1. **5 分钟定时器**：`PlatformLlmController` 默认 `refreshIntervalMs = 5 * 60_000`（`apps/desktop/electron/main/platform-llm.ts:235`）。
   - `armRefreshTimer()` 用 `setTimeout(..., refreshIntervalMs)` 调 `maintenanceTick()`（`platform-llm.ts:590-597`）。
   - `maintenanceTick()` 先 `await platform.bootstrap()`，再 `await refreshFromPlatform('periodic')`（`platform-llm.ts:606-637`）。
   - 每次 `bootstrap()` 状态变化还会经 `onPlatformStatus` 调用 `armRefreshTimer()` + `refreshFromPlatform('session')`（`platform-llm.ts:566-585`），形成每 ~300 s 的稳定循环（真实日志实测间隔 **300.0–301.7 s**）。

2. **每次刷新都重新登记同一个 Key**：
   - `/api/v1/client/llm` 返回 `parsed.tokenSource === 'api_key' && parsed.key` 时，**无条件** `await this.storeKey(parsed.key, owner)`（`platform-llm.ts:823-824`）。
   - `storeKey()` 不管 key 是否变化，都调用 `this.registerSecret(key)`（`platform-llm.ts:522-525`）。
   - `registerSecret()` 调用 `options.onSecret?.(key)`（`platform-llm.ts:513-519`）。
   - 真实日志中 `platform_llm_config_loaded` 共 67 条，`tokenSource` 全部为 `api_key`（`{api_key: 67}`）。

3. **`onSecret` 同步做四件全量重活**（`runtime.ts:499-507`）：
   ```ts
   logger?.registerSecret?.([secret]);   // ① 整份日志重写
   audit.redactTexts([secret]);          // ② 整张审计表 16 个文本列扫描 + VACUUM
   errors.redactTexts([secret]);         // ③ 整张 error_events 重写/检查
   chatSessions.registerRedactions([secret]); // ④ 写隐私登记
   ```

   - **① Logger.registerSecret**（`logger.ts:171-181`）：`redactions.register` → `readFileSync` 整份日志 → `physicalLines` → 每行 `redactLine`（`logger.ts:128-137`）→ `rewrite` 整文件写入（`logger.ts:149-156`）。微基准：2,953 行 633 KB **39,574 ms**；3,381 行 743 KB **53,841 ms**。
   - **② AuditStore.redactTexts**（`packages/approval/src/audit.ts:758-805`）：
     - `TEXT_COLUMNS` 16 个文本列（`audit.ts:181-188`）逐列 `SELECT id, col FROM audit WHERE col IS NOT NULL`；
     - 对每个非空单元格调用 `this.redact(row.value, ctx)`（`audit.ts:781-785`）；`redact` 内 `findMatches` 对文本每个位置计算 SHA-256（`audit.ts:201-227,483-502`），且末尾还会再跑一次 `findMatches(output)`；
     - 即使 `changed === 0`，依然调用 `compact()`（`audit.ts:791,799-805`）执行 `wal_checkpoint(TRUNCATE)` + **`VACUUM`** 整库重写。
     - 真实数据：29,738 行 × 208,950 个非空文本单元格 / 6.88 M 字符 / 1 条 length=50 的登记模式。对真实 `audit.db` 临时副本调用真实 `AuditStore.redactTexts`（1 条 length=50 模式，changed=0）：**16,106 ms**（其中 VACUUM 260 ms，其余为全表扫描/哈希）。
   - **③ ErrorStore.redactTexts**（`error-store.ts:381-422`）：同样全表 SELECT + 逐行 redact；有变更时 DELETE 全表重插 + WAL TRUNCATE + VACUUM。本机 errors.db 仅 28 KB，不是主耗时，但同属同步路径。
   - **④ ChatSessionStore.registerRedactions**：写隐私登记文件，开销小。

4. **为什么“30–60 秒毫无响应”**：以上全部是主进程 Node 事件循环上的**同步 CPU + 同步文件/DB IO**。1、2、3 的任何一次组合完成后才会回到事件循环处理 IPC/窗口消息。真实日志在 `platform_request bootstrap` 与 `platform_llm_config_loaded` 之间出现的无日志空窗，正好包住这个同步块（`platform_llm_config_loaded` 在 `storeKey` 完成后才写，`platform-llm.ts:852`）。

### 2.2 真实生产日志证据（owner 机器 data 目录）

日志 `sparkii.log.jsonl` 中 `platform_request /api/v1/client/bootstrap` 间隔稳定为 300.1 s；紧随其后的 `platform_llm_config_loaded` 延迟如下（均为同一安装实例 2026-12-30 04:29–07:15）：

| bootstrap 日志时间 | `platform_llm_config_loaded` 时间 | 空窗（= 同步阻塞 + HTTP 处理） |
|---|---|---:|
| 04:34:55.197 | 04:35:34.062 | **38.9 s** |
| 04:39:55.257 | 04:40:35.196 | **39.9 s** |
| 04:44:55.299 | 04:45:33.413 | **38.1 s** |
| 04:49:55.359 | 04:50:29.288 | **33.9 s** |
| 04:54:55.394 | 04:55:35.740 | **40.3 s** |
| 04:59:55.445 | 05:00:50.435 | **55.0 s** |
| 05:04:55.505 | 05:05:53.122 | **57.6 s** |
| 05:14:55.604 | 05:16:00.570 | **65.0 s** |
| 05:29:55.752 | 05:30:56.341 | **60.6 s** |
| 06:09:39.045 | 06:10:15.992 | **36.9 s** |
| 06:54:42.206 | 06:55:27.435 | **45.2 s** |
| 07:09:42.375 | 07:10:16.307 | **33.9 s** |
| 07:29:45.373（另一实例实时写入） | 07:30:44.424 | **59.0 s** |

同时日志中存在 61 条 `radar_attachment_cleanup`、整点 5 分钟同步的 `external_request /v1/tenders/delta`（间隔同样 300.0 s，且与 bootstrap 经常同秒触发，增加同拍 SQLite 写入/事件广播负载）。

**不是服务器慢**：在同一网络对平台接口实测 `curl`：`/api/v1/client/ping` 26 ms、`/api/v1/client/llm` 26.6 ms（401）、`/api/v1/client/bootstrap` 49 ms（401）；`/client/llm` 请求超时配置为 10 s（`platform-llm.ts` `requestTimeoutMs` 默认 10_000），不可能自然产生 30–65 s 延迟。因此空窗主要来自本地同步工作（与 39.6 s / 53.8 s / 16.1 s 的微基准同量级）。

### 2.3 关于“每约 10 分钟”的口径

真实日志里可证明的周期性卡死是 **每 ~300 s（5 分钟）** 一次（`platform-llm` 刷新 + 雷达 5 分钟同步同拍）。如果 owner 的体感是“约 10 分钟”，可见的叠加来源/候选如下（已全部枚举）：

| 周期/触发 | 位置 | 说明 | 是否造成 30–60 s 同步阻塞 |
|---|---|---|---|
| **5 min** | `platform-llm.ts:235,590-597` | 平台 LLM 刷新（bootstrap + `/client/llm`）→ 每次 `storeKey → onSecret` | ✅ **实证主因**，日志空窗 33.9–65.0 s |
| **5 min** | `radar-sync-coordinator.ts:96,331-345` | 雷达 delta 同步（`startPeriodicTimer`，`RADAR_SYNC_INTERVAL_MS=300_000`）；`applyDeltaPageForCoordinator` 在 SQLite 事务内同步处理最多 100 条/页，最多 1000 页（`radar-sync-coordinator.ts:92-94,1481+`） | ⚠️ 与平台刷新同拍叠加；delta 大时会放大主线程阻塞 |
| **10 min** | `radar-sync-coordinator.ts:97` | `RADAR_SYNC_INCREMENTAL_RETRY_DELAYS = [30_000, 120_000, 600_000]`，第三档是 10 分钟；但仅在同步失败后按 30s→2m→10m 重试，之后不再自动重试 | ❌ 不是稳定每 10 分钟循环；只有失败链存在时出现 |
| **10 min（空闲门槛）+ 24h 间隔** | `memory/consolidation.ts:59-93`、`memory/types.ts:125-126` | `setInterval(60_000)` 每分钟检查；`consolidateIdleMinutes=10`、`consolidateIntervalHours=24`；只有“空闲 ≥10 分钟且距上次整合 ≥24h”才执行。真实日志 18 条 `memory consolidation finished` 约每天一次 | ❌ 不是每 10 分钟；但当它真正执行时 `synchronize()` 全量核对 + `findSimilarPairs()` 全量两两 trigram 比较（`consolidation.ts:128,382+`）可能造成大停顿 |
| **5 min** | `document-parse-supervisor.ts:97,637-645` | 文档解析子进程空闲 5 分钟后 kill | ❌ 仅杀子进程，不阻塞 |
| **30 s** | `platform-llm.ts:232-234,1016,1066` | 平台模型 A 态 30 s 探活 `/api/v1/client/ping`；D 态 30 s 恢复探活 | ❌ 2 s 超时异步请求；不触发 `onSecret` |
| **30 s** | `radar-network-recovery.ts:20-45` | 轮询 `net.online` 做离线→在线恢复 | ❌ 仅布尔比较 |
| **60 s** | `update-bootstrap.ts:464,548-565` | Electron `net.online` 边沿轮询 | ❌ 仅布尔比较 |
| **15 min** | `update-bootstrap.ts:453,530-536` | 更新闸门抑制时的兜底心跳（不联网） | ❌ 轻量 |
| **15 min / 30 s / 5 min / 30 min / 2 h / 12 h / 24 h** | `update-bootstrap.ts:450,507-520`、`update/config.ts:173-175` | 更新检查：默认周期 24h（可配置），启动延迟 90s，失败退避 `UNAVAILABLE_BACKOFF_MS=[30s,5min,30min,2h,12h,24h]`，启动闸门抑制时 15min 心跳 | ❌ 多数不联网且轻量；若 `STATE_TAMPERED` 会进入退避但不产生 30–60s 同步重活 |
| **8 s（启动后一次）** | `index.ts:104-131,294` | `audit.compactReadHistory()` + `audit.archive()`（可达 3 万–5 万行搬迁到归档库，同步 SQLite 事务） | ⚠️ 启动后 8s 的一次性重活，不是周期；日志有 `audit archived` 4 次 |
| **8 s（启动后一次）** | `index.ts:133-148,295` | `pruneExpiredWorkspaceBackups` | ❌ 小目录清理 |
| **1.5 s（启动后一次）** | `runtime.ts:739`、`tender-radar-attachment-cache.ts:609-614` | 启动附件配额清理 | ❌ 启动一次，量小 |
| **15 s** | `ipc.ts:2196,2293-2322` | 会话槽位 idle 回收 | ❌ 释放槽位，不阻塞 |
| **90 s（防抖）** | `memory/extraction.ts:44-66` | 会话 settle 后记忆提炼 debounce | ❌ 异步 + 需模型槽位 |
| **2 s/10 s/30 s（最多 3 次）** | `contract-review/config-service.ts:72,157` | 合同配置重试 | ❌ 小请求 |
| **60 s（渲染层）** | `apps/desktop/agents/tender-radar/surface/index.tsx:2124` | 雷达分析 heartbeat `setInterval(push, 60_000)` | ❌ 仅推送；无全量重拉证据 |
| **1 s / 1.5 s（渲染层）** | `apps/desktop/src/trust/Countdown.tsx:16`、`packages/ui/src/patterns/Countdown.tsx:11`、`agents/bid-writing/surface/index.tsx:3175`、`agents/contract-review/surface/index.tsx:416`、`LegacySurface.tsx:248` | 倒计时/轮询 tick | 轻量；但 contract-review 1.5s tick 与 LegacySurface 常驻轮询属于可瘦身项 |

**结论**：实测证据链锁定的是 **5 分钟一次的 `platform-llm` 刷新 → `onSecret` → 日志整文件重写 + 审计全表扫描/VACUUM**；如果 owner 现场体感为 10 分钟，最可能是对 5 分钟周期 + 每次 40–60 s 冻结的近似，或现场 `token_source` 不是 `api_key` 时应转而检查 memory 10 分钟空闲整合/雷达 10 分钟重试/渲染层；验证方式见 §4 H3。

### 2.4 其它同步阻塞面扫描（事实清单）

全仓库主进程源码中同步文件/CPU 操作较多（`rg` 统计约 300 处 `readFileSync|writeFileSync|execSync|spawnSync|readdirSync|statSync|existsSync|createHash` 等），但 `execSync/spawnSync` 在启动期未发现；主要同步阻塞点为：

- `Logger`：所有日志 `appendFileSync`（`logger.ts:221`）；任何注册/隐私操作整文件读写（`logger.ts:149-198`）；`log()` 每条都对 ctx 递归 `redactValue/serializeVerified`（`logger.ts:208-225`）。
- `AuditStore.redactTexts` / `compact`：全表 16 列扫描 + VACUUM（`audit.ts:758-805`）。
- `ErrorStore.redactTexts`：全表扫描 + 全表重插 + VACUUM（`error-store.ts:381-422`）。
- `ChatSessionStore.privacyDelete`：全表重插 + WAL checkpoint + VACUUM（`chat-session-store.ts:335-362`）；`registerRedactions` 写文件（`chat-session-store.ts:328-330`）。
- `hashlib/crypto`：更新包 SHA-512 流式但仍在启动 `await` 路径（`downloader.ts:68-88`）；document-parse SHA-256（`document-parse-checksum.mjs:6-14`）。
- `better-sqlite3` 全部同步 API（审计、会话、记忆、雷达生命周期均同步查询/事务；见各 `new Database(...)` 模块）。
- `memory` 真相源：`recoverTruthBatch` / `inspectTruthFile(s)` / 多次 `lstatSync` + `readFileSync` + `fsyncSync` + 写后回读（`memory/service.ts:127-146`、`memory/settings.ts:31-86`、`truth-batch.ts`）。在真实数据上未单独计时，属于待验证的大量同步 IO 面。
- `Logger.registerSecret` 的 `PrivacyRedactions.refresh()` 每个字符串多次 `lstatSync/readFileSync`（见上），是最隐蔽的 IO 风暴点。

---

## 3. 量化架构画像（事实与数字）

### 3.1 代码规模

统计口径：仓库工作树 `apps/` + `packages/` 下 `.ts/.tsx`，排除 `node_modules/`、`out/`、`dist/`；测试为路径含 `/test/` 的文件。

| 范围 | 行数 | 文件数 |
|---|---:|---:|
| 生产源码合计（apps + packages） | **169,810** | **624** |
| 测试源码合计 | **176,080** | **593** |
| `apps/desktop/electron/main/`（主进程，含子目录） | **66,470** | **174** |
| `apps/desktop/agents/`（6 个 agent 的 surface/逻辑） | 42,885 | 127 |
| `apps/desktop/shared/` | 20,846 | 83 |
| `apps/desktop/src/`（壳/设置/会话面板） | 11,735 | 72 |
| `apps/desktop/test/` | 158,861 | 486 |
| `packages/connectors/src` | 8,351 | 29 |
| `packages/agent-host/src` | 6,273 | 28 |
| `packages/ui/src` | 5,903 | 58 |
| `packages/approval/src` | 2,882 | 20 |

主进程子目录体量：`security/` 10,230 行（33 文件）、`contract-review/` 8,607（20）、`memory/` 6,265（14）、`update/` 6,100（15）、`artifacts/` 1,992（9）。

### 3.2 最大文件 Top（生产代码）

| 行数 | 文件 | 备注 |
|---:|---|---|
| 7,237 | `apps/desktop/electron/main/ipc.ts` | 单文件含 **169 个 `ipcMain.handle`**，占主进程 10.9% |
| 4,453 | `apps/desktop/agents/bid-writing/surface/index.tsx` | 标书写作 surface 单文件 |
| 3,669 | `apps/desktop/agents/tender-radar/surface/index.tsx` | 雷达主界面；该目录 10,324 行/17 文件 |
| 2,639 | `apps/desktop/agents/tender-radar/surface/model.ts` | 雷达数据模型 |
| 2,479 | `apps/desktop/electron/main/radar-lifecycle-service.ts` | 雷达生命周期/缓存/同步状态存储 |
| 1,898 | `apps/desktop/electron/main/update/installer.ts` | 更新安装事务/快照/回滚 |
| 1,809 | `apps/desktop/electron/main/memory/store.ts` | 记忆文件真相源与 SQLite 派生索引 |
| 1,625 | `apps/desktop/electron/main/external-service.ts` | 外部服务/连接器适配 |
| 1,611 | `packages/table-model/src/index.ts` | 表模型单文件 |
| 1,553 | `apps/desktop/electron/main/platform-session.ts` | 平台会话/状态机 |
| 1,510 | `apps/desktop/electron/main/memory/service.ts` | 记忆编排（本报告根因之一） |
| 1,506 | `packages/connectors/src/tender-radar/types.ts` | 雷达类型 |
| 1,495 | `apps/desktop/shared/figures/figure-chart-html.ts` | 图表 HTML |
| 1,389 | `apps/desktop/electron/main/update/service.ts` | 更新服务门面 |
| 1,354 | `apps/desktop/electron/main/security/docx-compile-service.ts` | DOCX 编译 |
| 1,334 | `apps/desktop/electron/main/contract-review/orchestrator.ts` | 合同审核编排 |
| 1,295 | `apps/desktop/electron/main/contract-review/config-service.ts` | 合同配置 |

### 3.3 依赖、打包与安装体积

- **依赖**：`apps/desktop/package.json` 声明运行时依赖 20 项、开发依赖 12 项；`pnpm-lock.yaml` 约 228 KB，**736** 条 `resolution:` 记录；仓库 `node_modules/.pnpm` 有 **677** 个目录。
- **安装目录**：`%LOCALAPPDATA%\Programs\sparkii-desktop` 合计 **911 MB**；`resources/app.asar` **226 MB**（解包后约 **288.5 MB** / **15,730 个文件**）；`resources/app.asar.unpacked` **68 MB**；`agents` 2.8 MB；额外 runtime 包 `portable-git.7z.exe` 57 MB、`sparkii-document-parse.7z.exe` 88 MB、`tools/` 8 MB。
- **runtime 解压后**：`%LOCALAPPDATA%\SparkiiDesktop\runtime` 合计 **706 MB**（document-parse 288.7 MB + Portable Git 等）。
- **用户 data 目录**：**667 MB**；其中 `data/updates` **544 MB**（含 `pending/0.2.4/Sparkii-0.2.4-win-x64.exe` 330 MB + 快照/备份），`rag-cache` 67 MB，`pi-agent` 37 MB，`audit.db` 13 MB，`contract-review` 3 MB。
- **`app.asar` 内部体积 Top（解包口径）**：
  - `node_modules/@napi-rs/canvas-win32-x64-msvc` 36.63 MB（`skia.win32-x64-msvc.node` 26.25 MB、`icudtl.dat` 10.37 MB）
  - `@earendil-works/pi-coding-agent` 22.02 MB
  - `better-sqlite3` 26.8 MB（其中 `prebuilds/` 16.11 MB：linux/darwin/win32-arm64 多平台二进制；`deps/sqlite3/sqlite3.c` 9.78 MB）
  - `pdfjs-dist` 合计约 27 MB（含 `legacy/build/*.map` 与 `build/*.map` 源码映射约 15 MB）
  - `dist-electron/main/index.js` **17.00 MB**
  - `dist-electron/pi-runtime/utility-entry.js` **15.56 MB** + `fork-entry.js` **15.56 MB**（两个近重复入口 bundle，共 31.1 MB）
  - `openai` + `@anthropic-ai/sdk` + `@google/genai` 合计约 24 MB
  - `xlsx/dist` 5.06 MB、`docx/dist` 4.32 MB、renderer `dist/assets/index-*.js` 1.97 MB
- 对比：`dist-electron/main/index.js` 17 MB 是 esbuild 全量打进主进程（含 pdfjs? 外部化；含大量依赖/路由/代理），每次启动主进程都需要解析该 bundle；`pi-runtime` 两份 bundle 内容高度重复，可评估合并/按需 fork。

### 3.4 重复/并存实现与死代码候选（事实，不直接定性）

- `apps/desktop/agents/contract-review/surface/` 同时存在 `index.tsx` 与 `LegacySurface.tsx`（后者 1.5 s 轮询 tick，见 `LegacySurface.tsx:248`）；主进程 `ipc.ts` 同时注册 169 个 IPC handler，跨多个业务域。
- 更新子系统：`update/`（15 文件 6,100 行）+ `update-bootstrap.ts`（615 行）+ `update-bootstrap` 内 shutdown/scheduling/seqMirror/auditSink 等多重包装；`update/service.ts` 1389 行 + `update/installer.ts` 1898 行。
- 外部服务：`external-service.ts` 1625 + `external-service-registration.ts` 845 + `external-service-registry.ts` + plugins；`platform-session.ts` 1553 + `platform-llm.ts` 1158 + `platform-gateway-proxy.ts` 402 + `platform-session` 内状态机与 `platform-llm` 状态机并存。
- 内存中保留研究原型：`runtime.ts` 在 Windows 生产装配中仍构造 `researchSandbox: createWindowsSandboxAdapter(...)`（注释明确 "Research prototype only. Probing or running AppContainer is never a prerequisite..."，`runtime.ts:710-725`），与 `hostShell` 主路径并存。
- 全仓 `apps/desktop/electron/main` + `packages/approval/src` 中 `legacy|Legacy|superseded|已废弃|deprecated|TODO|FIXME` 命中 **263** 处；是否死代码需逐项以引用图/运行路径确认。
- 构建产物中 `out/` 目录在当前工作树也有残留（非仓库跟踪，未计入本报告源码统计）；`apps/desktop/out/win-unpacked/resources/agents/...` 与 `apps/desktop/agents/...` 同名重复文件属于历史构建产物，不是源码。

---

## 4. 待验证假设（不当作结论）

| 编号 | 假设 | 为什么未证实 | 验证方法 |
|---|---|---|---|
| H1 | Windows Defender 实时扫描显著放大了首次解压/安装耗时，使本机 95 s 的 runtime 解压 + 安装膨胀到 5–10 分钟 | 本机隔离解压未关闭 Defender 对照；未测 NSIS 安装本身耗时 | 在隔离临时目录分别测：①Defender 开启/对 `%TEMP%` 关闭实时保护的 Portable Git + document-parse 解压时间；②用安装包重装到全新目录并记录 从双击到窗口出现的时间；③查 `Get-MpThreatDetection`/Defender 事件日志 |
| H2 | owner 端“安装后首次启动 5–10 分钟”包含升级保留的旧 data 目录（旧日志 + 旧审计 + 旧 sessions + 待安装包），首次启动同时叠加了日志重写、平台 `onSecret`、pending SHA-512、知识清扫等 | 本机隔离首次启动用空 data 未复现旧数据叠加；真实数据副本热启动只测到 56.2 s | 复制完整 owner data（含 keyring 时仅用临时凭据或断网）到临时目录，逐项记录启动日志时间戳/进程 CPU/IO；或对 `redactMemoryPromptLogs`/`registerSecret`/`redactTexts` 加只读计时探针副本 |
| H3 | owner 现场体感“每约 10 分钟”而非 5 分钟：可能是感知近似，或其平台 `/client/llm` 的 `token_source` 不是 `api_key`（那样 5 分钟刷新不会触发 `storeKey/onSecret`） | 本机日志 67/67 全是 `api_key`；无 owner 个人机器日志 | 在 owner 机器 `sparkii.log.jsonl` 搜 `platform_llm_config_loaded` 的 `tokenSource` 与 `platform_request bootstrap` 时间差；若无 `api_key`，改查 `memory consolidation finished`、`RADAR_SYNC_INCREMENTAL_RETRY_DELAYS` 第三档 600 s、以及 Windows 计划任务/杀软扫描 |
| H4 | 实测微基准（Node 26，临时副本）比生产 Electron 进程慢 1.2–1.6 倍，因此 `Logger` 39.6 s + `AuditStore` 16.1 s 之和大于日志中 38.9 s 的单次空窗 | 微基准与生产运行时不同（Node 26 vs Electron Node，文件缓存/Defender 临时目录差异）；未在生产二进制中插桩分阶段计时 | 在隔离副本安装版中加临时 `performance.now()` 打点（或 Node `--cpu-prof`/Electron `--inspect`）分别记录 `onSecret` 四步耗时；或对同一份日志在 Electron 44 的 Node 下跑同样基准 |
| H5 | `knowledgeScrub.sweep()`（启动时 `void` 发起、扫描 206 个 JSONL / 36.3 MB，最多 206 个文件逐个读整文件+JSON 解析+必要时重写）会与启动/首屏竞争主线程及磁盘 | 异步发起、不在 `show()` 的 await 链上；未对真实 36.3 MB 数据计时（打包类因 `@earendil-works/pi-coding-agent` CJS `import.meta.url` 限制未跑通基准） | 在临时副本上单独计时 `KnowledgeScrubber.sweep()`；或在启动日志加入扫描前后时间戳与 `scanned/scrubbed/failed` |
| H6 | `MemoryService` 构造器其余同步路径（`recoverTruthBatch`、隐私日志加载、`MemoryStore` 构造、`truth-path` 大量 lstat/read）在超大记忆/项目注册表下也会显著增加启动时间 | 本机真实 memory 目录仅 36 KB/memory.db 244 KB，影响很小；未用大规模合成数据测试 | 用 10k 条记忆/100 个项目注册表副本计时；分阶段 profile `assemble` |
| H7 | 渲染层大列表/重渲染/IPC 风暴在 owner 机器上叠加 30–60 s 卡顿（雷达 500 条上限列表、`radar-cache-changed` 高频事件、contract-review 1.5 s tick） | 本报告在无 UI 交互/无 DevTools profiling 下无法量化渲染耗时；渲染层主订阅只对 forbidden/account-changed 全量 reload，未见 5 min 全量重拉 | 用 Electron DevTools Performance 录制一次 5 分钟窗口；在 `radar-cache-changed`/`platform-status` 监听计数；主进程 event-loop lag 探针与渲染 Long Task 对照 |
| H8 | 更新状态 `STATE_TAMPERED`（历史日志 125 次）在某些机器上导致更新检查进入退避/写审计放大 | 0.2.4 本次运行日志未出现该错误；历史 125 次分散在旧构建/开发数据 | 在 owner 机器查 `update-state.json`、`errors.db` 和 `update-audit-chain.jsonl` 最新序列；注入损坏 state 副本观察退避与写审计耗时 |
| H9 | 首次启动/每次启动的 `api.asar` 冷读、226 MB asar 与 15,730 个文件、未使用多平台 prebuild 会带来冷盘/AV 额外启动成本 | 未做冷重启/清空文件缓存测试；仅测到热缓存下 6.3 s 基线 | 重启系统后清空待测目录缓存/使用 ProcMon 统计 `Sparkii.exe` 读文件耗时；对比精简 asar 副本 |

---

## 5. 架构级优化方案草案（按收益/风险排序）

### P0：直接根治启动与周期性卡死

#### P0-1 移除/惰性化启动期无条件全日志重写
- **根因**：`MemoryService` 构造器无条件调 `logger.redactMemoryPromptLogs()`（`memory/service.ts:133`）；`Logger.redactMemoryPromptLogs()` 即使没有匹配行也整文件重写（`logger.ts:157-169`）；`redactLine` 逐行/逐字符串调用 `PrivacyRedactions`，其 `refresh()` 每次 sync `lstat/readFile`（`privacy-redactions.ts:67-97`）。实测 743 KB 日志阻塞 **48.3 s**。
- **最小正确修法**：
  1. `redactMemoryPromptLogs` 先过滤出需删除的行；**过滤前后行数相同直接 return，不 rewrite**；
  2. 用一次性的持久化迁移标记（如 `logs/.memory-prompt-scrub-v1`，缺标记才执行，成功后写入）避免每次启动重复扫描历史日志；新写入路径已经由 memory/persistence 策略控制，无需每次全量回填；
  3. 将 `redactLine` 所需隐私上下文在单次批量操作中缓存（不要把 `refresh()` 放到每个字符串里）。
- **验证方式**：在临时日志副本上运行 `redactMemoryPromptLogs`：无匹配日志时耗时应 < 50 ms 且 `sparkii.log.jsonl` 的 `mtime`/inode 不变；真实日志隔离启动从 56.2 s 回到 ~6.3 s 基线。
- **退回行为（否定式断言）**：
  - 不应在无 `memory prompt block appended to saddle` 行时改写日志（mtime 不变）；
  - 不应在第二次启动再次扫描/重写同一份已处理日志；
  - 原有隐私脱敏单测（含损坏行/物理换行 secret）仍须全绿，不能为了跳过重写放宽脱敏语义。

#### P0-2 平台刷新同 Key 时幂等跳过 `onSecret`，并把脱敏回填移出主线程
- **根因**：`refreshFromPlatform` 每次 api_key 都 `storeKey`（`platform-llm.ts:823-824`）；`storeKey` 每次调 `registerSecret`（`522-525`）；`onSecret`（`runtime.ts:499-507`）同步全量重写日志 + 全表扫描审计库 + VACUUM，即使 key 完全相同、没有任何新数据需要回填。实测日志 39.6–53.8 s、审计 16.1 s。
- **最小正确修法**：
  1. 在 `PlatformLlmController` 保存上次已登记的 key 指纹（SHA-256 即可，不存明文额外副本）；`parsed.key` 指纹相同且 owner 相同则**跳过 `storeKey` 的 `registerSecret` 与 DPAPI 重写**（仍可更新内存 config）；owner 变更时仍强制走登记；
  2. 在 `Logger.registerSecret` / `AuditStore.redactTexts` / `ErrorStore.redactTexts` 入口增加“模式集合是否变化”的快速判重；模式集合未变 → 立即返回（不读文件、不扫表、不 VACUUM）；
  3. `AuditStore.compact()` 的 VACUUM 仅在实际 `changed > 0` 或低峰维护时执行，不在每次登记路径无条件执行；
  4. 真需要大规模回填时，分批/放 Worker 或 `utilityProcess`，避免阻塞主事件循环。
- **验证方式**：模拟“相同 key 连续刷新 3 次”，断言 `Logger.registerSecret`/`AuditStore.redactTexts`/VACUUM 调用次数为 0（或总耗时 <100 ms）；真实实例运行 >15 分钟收集主进程 event-loop lag/日志时间线，断言 `platform_request bootstrap` 与 `platform_llm_config_loaded` 间隔恢复 < 500 ms；再用 `audit.db`/`sparkii.log.jsonl` 副本跑基准确认无回归。
- **退回行为（否定式断言）**：
  - 换账号/换 key 时必须仍然全量登记并清理旧模式（不能因去重漏脱敏）；
  - `STATE_TAMPERED`/审计链异常路径不能被跳过；
  - 日志/审计查询输出仍不得包含已登记明文（沿用现有 R8 隐私用例）。

#### P0-3 首次启动 runtime provisioning 不再阻塞首屏
- **根因**：`await ensureRuntime`（`index.ts:268`）在 `BrowserWindow` 之前同步等待 Portable Git/document-parse 解压（本机实测 95 s）；若解压失败/被 AV 拖慢直接表现为窗口不出。
- **最小正确修法**：
  1. 先创建并 `show()` 窗口/加载骨架，再由后台任务执行 runtime provisioning（用状态事件通知设置页/首次使用前等待）；
  2. 引入“解压完成标记”（版本 + 归档大小/mtime），已解压时只做 `existsSync` 快速校验；
  3. document-parse 已解压后不再每次启动重复走 checksum（当前 `needsDocumentParse` 仅看 exe/READY，已有；Portable Git 同理已有 exists；首次解压可做后台进度条）。
- **验证方式**：隔离清空临时 `SPARKII_RUNTIME_ROOT` 启动，测量窗口 `show()` 时间应 ≤ 3 s；首屏至少可交互；runtime 完成后 `bash/git/fd/rg` 可用。
- **否定式断言**：
  - 不应在 `whileReady` 主链上阻塞等待解压子进程；
  - 解压失败不得导致白屏且必须落日志（保留现有 `runtime ensure failed` 语义）；
  - 不改变 runtime 文件布局/版本校验口径。

#### P0-4 更新 `startupScan` 不阻塞首屏，且不每次重算 345 MB SHA-512
- **根因**：`await setupUpdateService`（`index.ts:396`）在 `win.loadFile()` 前；其中 `await startupScan()`（`index.ts:245`）对 `pending/0.2.4` 每次重新 `verifyArtifactBytes`（`local-artifacts.ts:126` → `downloader.ts:68-88`），实测 345 MB SHA-512 3.8 s；且旧包保留在磁盘（data/updates 544 MB），形成每次启动固定成本。
- **最小正确修法**：
  1. 把 `startupScan` 移到窗口显示后的空闲任务（先展示本地状态，扫描完再广播 `update-state`）；
  2. 对 pending 包做校验结果缓存（键含路径、size、mtime、sha512 期望值、已验签 manifest 指纹）；文件未变就不重新哈希；或把全量 sha512 校验延后到真正点击安装/下载校验时；
  3. 明确同版本 pending 包在安装成功后的清理策略，避免 330 MB 安装包永久滞留在 data/updates。
- **验证方式**：连续启动两次记录 `setupUpdateService`/`startupScan` 时间；第二次应 < 100 ms 且无 345 MB 读取；待安装包变更时必须重新校验。
- **否定式断言**：
  - 不得在校验未完成时把包标为 `readyToInstall`；
  - 坏包/签名失败仍要按原逻辑删除并写 `update.verify-failed` 审计；
  - 不得让 `startupScan` 抛错打断应用启动。

#### P0-5 Logger 结构与日志轮转（把日志成本从 O(file) 拉回 O(1)）
- **根因**：`Logger` 全量同步 `appendFileSync`；`PrivacyRedactions.refresh()` 每次调用做 sync stat/read；`registerSecret/redactSession/redactMemoryPromptLogs` 整文件读改写；`Logger` 无轮转/上限（`logger.ts:1-233`）。当前 743 KB 即可阻塞 40–54 s。
- **最小正确修法**：
  1. `PrivacyRedactions` 将 `refresh()` 改为“按操作周期刷新一次/按 mtime 缓存”，禁止在每个字符串 `redact/contains/marker` 里做 sync syscall；
  2. `redact` 结果缓存或使用 Aho-Corasick/前缀哈希等批量匹配，避免每个位置 SHA-256；
  3. 引入按大小/日期轮转（例如 10 MB 或 7 天，保留 N 份），并对历史回填操作使用流式/分块读写；
  4. `Logger.log` 在打包态改为批量/异步落盘（或至少把 `redactValue` 的成本降下来），避免每条日志重复构造 marker/扫描 char 集。
- **验证方式**：微基准 `Logger.registerSecret`/`redactMemoryPromptLogs` 在 743 KB 日志上从 40–54 s 降至 <0.5 s；`log()` 单行 P95 < 1 ms；轮转后日志目录大小有上限。
- **否定式断言**：
  - 不得漏脱敏任何登记模式/物理换行 secret（保留 `outputPreservesSecret` 检查与失败关闭）；
  - 轮转不得删除当前正在写入的行/不得丢审计级错误；
  - 日志格式与现有消费方解析（JSONL schema）保持兼容。

### P0/P1 之间：平台与雷达周期任务减负

#### P0-6 雷达同步 5 分钟节奏与主线程事务分离
- **根因**：`radar-sync-coordinator.ts:96` 300 s 周期 + `refresh` 同拍；`applyDeltaPageForCoordinator` 在同步事务中逐条 upsert/payload 解析（最多 100 条/页、1000 页，`radar-sync-coordinator.ts:92-94,1481+`）；真实日志每 300 s 与 platform bootstrap 同秒触发。
- **最小正确修法**：错开两个 5 分钟 timer 的相位（抖动）；把 delta 应用拆小批量 + 让出 event loop（或移至 worker/utilityProcess）；对大 payload 的 JSON parse/SQLite 写入做分页调度；对空 delta/304 快速返回；为同步加可观测的耗时日志。
- **验证方式**：注入 1000 条 delta 基准测主线程最长连续阻塞 < 50 ms；真实日志/事件循环 lag 无与 300 s 对齐的尖峰。
- **否定式断言**：不得改变 `hasMore`/`syncToken`/generation 的原子提交语义；不得在 delta 应用中途让另一轮 sync 覆盖；不得在失败时错误推进 token。

#### P0-7 统一脱敏引擎，消除三套 Registry/扫描实现
- **根因**：`PrivacyRedactions`、`AuditStore`（`audit_redactions` 表+registry 文件）、`ErrorStore`、`ChatSessionStore` 各自维护模式集/字符集/marker/匹配算法，且各写各的全量回填（`privacy-redactions.ts`、`audit.ts`、`error-store.ts:381+`、`chat-session-store.ts:328+`）。三套实现带来重复扫描与不一致风险。
- **最小正确修法**：抽一个共享的只读脱敏核心（模式集缓存 + 单次 refresh 边界 + 增量回填 API）；各 store 只保留自己的持久化与事务；回填按新增模式差量执行，未新增模式不扫描。
- **验证方式**：同一 secret 在四类存储上的脱敏测试矩阵；重复登记同 secret 不重写任何表/文件；marker 一致性测试。
- **否定式断言**：任一 store 的导出/查询都不得泄露明文；跨物理行 secret 处理不得回退；登记文件损坏时仍 fail closed。

### P1：结构瘦身与长期可维护性

#### P1-1 主进程启动包与安装体积瘦身
- **根因**：`app.asar` 226 MB / 15,730 文件，主进程 bundle 17 MB，`pi-runtime` 两份 15.56 MB 近重复 bundle；打包包含多平台 better-sqlite3 prebuild（16 MB）、pdfjs source maps（约 15 MB）、sqlite3.c 源码（9.8 MB）、canvas 36 MB 等。
- **最小正确修法**：①构建期按平台裁剪 `better-sqlite3` prebuild（仅 win32-x64）与 source maps；②检查 `pi-runtime/fork-entry` 与 `utility-entry` 是否可合并为一个入口（或至少共享 chunk）；③主进程 bundle 对 `pdfjs-dist/docx/xlsx/contract-review` 等重模块改为动态 import，按需加载；④评估 `canvas` 使用面（是否仅导出预览需要，能否精简）。
- **验证方式**：`app.asar` 大小/文件数、主进程启动到首屏冷启动时间、`Indexed`/bundle 分析；功能烟测覆盖 PDF/DOCX/XLSX/导出。
- **否定式断言**：Windows x64 运行时 better-sqlite3 必须可加载；PDF/DOCX/表格导出功能与字体渲染不得退化；不能用“删除 source map”以外的方式改动未使用依赖的授权文件。

#### P1-2 拆分 `ipc.ts` 巨型入口并收敛 IPC 表面
- **根因**：`ipc.ts` 7,237 行 / 169 个 handle，单文件承载聊天/会话/文档/平台/更新/雷达/审计/审批等所有 IPC；难以做按需加载、权限边界审查与单测隔离。
- **最小正确修法**：按域拆成 `ipc/chat.ts`、`ipc/radar.ts`、`ipc/contract.ts`、`ipc/update.ts`、`ipc/memory.ts` 等模块，每个模块导出 `register(rt)`；对重依赖在 handler 内动态 import；生成 preload 类型契约检查。
- **验证方式**：现有 `test/ipc.test.ts` 与 contract-eval 全绿；主进程所有 handler 注册数量与 channel 名快照对比无遗漏；启动 bundle 分析。
- **否定式断言**：不能改变现行 IPC channel 名称/入参/错误码；不能在拆分中放宽路径围栏/权限校验。

#### P1-3 清理 Legacy/并存实现与死代码
- **根因**：存在 `LegacySurface.tsx` 与主 surface 并存、`researchSandbox` 研究原型仍在生产装配路径、旧 `external-service` 与平台托管新链路并存、大量 `legacy/superseded` 分支；需以依赖图确认可删项。
- **最小正确修法**：先产出“引用图 + 动态入口 + feature 开关”清单；对确认无引用的 `LegacySurface.tsx`/旧 UI 轮询、研究用 `researchSandbox` 构造（若 `platformReadyFor` 不依赖它）等改为不在生产装配/不打包；保留迁移期兼容读的 legacy 名称仅在需要时加载。
- **验证方式**：每个删除项前跑类型检查+测试+e2e；搜索打包产物无相应模块；`runtime.ts` 权限行为回归测试。
- **否定式断言**：不得删除仍需兼容的历史数据读取（如 `apiKey:` 旧 key 迁移、`external-services` superseded 清理）；不得影响 `platformReadyFor` 对 `process.exec` 的能力判定。

#### P1-4 将审计维护/归档/备份/脱敏回填改为 worker 或空闲任务
- **根因**：`scheduleAuditMaintenance`（`index.ts:104-131`）在启动后 8 s 同步跑 `compactReadHistory`（可达 78k 行聚合）与 `archive`（搬 3 万–5 万行、开归档 DB 事务）；`ErrorStore/ChatSession` 隐私删除也做全表重写+VACUUM；全部在主事件循环同步 SQLite。
- **最小正确修法**：将单次维护任务改为可取消的分页批处理，使用 `setImmediate`/定时切片让出主线程；VACUUM 排到显式低峰或 worker；归档按批提交并监控耗时。
- **验证方式**：启动后 8 s 的 event-loop lag 采样；30k/50k 行合成 DB 基准主线程最长阻塞 < 100 ms；维护失败仍落日志。
- **否定式断言**：不得在批处理未完成时删除行/切换 token；不得丢失归档失败错误可见性；不得在隐私删除未完成时解除读阻断。

#### P1-5 依赖与模块收敛（大依赖、重复 SDK、日志/脱敏实现）
- **根因**：依赖中同时带入 openai/anthropic/google SDK（由 `pi-coding-agent` 等带入）、xlsx/docx/pdfjs、多套平台适配；运行时依赖 20 项但 asar 内 node_modules 占 240 MB 级；两套日志/审计/隐私脱敏实现重复。
- **最小正确修法**：做一次依赖使用审计（只打包实际用到的 SDK/平台），将 agent-host 打包为按需运行时；与 P0-7 合并脱敏核心；统一日志轮转/导出/脱敏入口。
- **验证方式**：`pnpm why`/esbuild metafile/asar 目录树；包体与启动冷读时间；全量测试 + 真实平台登录/LLM/雷达/合同审核验收。
- **否定式断言**：不得影响现有 provider 能力/兼容字段；不得缺 licenses；不得改变模型路由/流式协议行为。

---

## 6. 复现与测量附录

### 6.1 真实日志统计（只读）

```powershell
# 统计 bootstrap 与 config_loaded 的时间差（每 5 分钟周期的阻塞证据）
node -e "const fs=require('fs');const p=process.env.LOCALAPPDATA+'/SparkiiDesktop/data/logs/sparkii.log.jsonl';const a=fs.readFileSync(p,'utf8').trim().split(/\r?\n/).map(l=>JSON.parse(l));console.log(a.filter(l=>l.msg==='platform_llm_config_loaded').length)"
```

实测要点：
- 日志行数 3,387；大小 743,457 B。
- `platform_request`（bootstrap）间隔：300.0–301.7 s。
- `platform_llm_config_loaded` 的 `tokenSource`：`api_key: 67`。
- bootstrap → config_loaded 空窗：33.9–65.0 s。

### 6.2 真实 DB/日志副本微基准（不写真实数据）

使用的源码类（esbuild 打包临时产物，Node 26）：
- `AuditStore.redactTexts`（1 条 length=50 模式，真实 `audit.db` 副本）：**16,106 ms**（29,738 行，changed=0，VACUUM 260 ms）。
- `Logger.registerSecret`（真实日志副本，2,953 行/633 KB）：**39,574 ms**；完整 3,387 行/743 KB：**53,841 ms**。
- `Logger.redactMemoryPromptLogs`（完整 3,387 行/743 KB）：**48,267 ms**。
- 待安装包流式 SHA-512（345,438,035 B）：**3,816 ms**。

### 6.3 隔离启动实测（安装版 0.2.4）

关键环境隔离变量：`SPARKII_DATA_DIR=<temp>/data`、`SPARKII_RUNTIME_ROOT=<temp>/runtime` 或现有只读 runtime、`APPDATA`/`LOCALAPPDATA` 指向临时目录、`--user-data-dir=<temp>/ud`；结束后 `taskkill /PID <自己启动的 PID> /T /F`。

| 实验 | 结果 |
|---|---|
| 空数据 + 已解压 runtime：启动→assemble 末尾标记 / 启动→窗口标题 | 5,041 ms / **6,274 ms** |
| 全新 runtime + 空 data：启动→assemble 末尾标记 | **95,042 ms**（推算窗口 ≈96.3 s） |
| 真实 data 核心副本（743 KB 日志等，无 keyring/updates）+ 已解压 runtime：启动→窗口标题 | **56,151 ms** |
| 拆解：Portable Git SFX 解压 / document-parse SHA-256 / document-parse 解压 | **83,930 ms** / **2,311 ms** / **15,451 ms** |
| verifyRuntime 4 个子进程 | bash 266 ms、fd 239 ms、rg 217 ms、bash -c git 1,329 ms |

### 6.4 一页根因图

```
【启动慢】
ensureRuntime ──► Portable Git SFX 解压 83.9s ──┐
              └─► document-parse SHA256 2.3s + 解压 15.5s ──► 首启 ~96s（本机热缓存；AV/冷盘可放大）
assemble ──► MemoryService ctor ──► Logger.redactMemoryPromptLogs()
                                      读整个 log → 每行 JSON+redactValue+PrivacyRedactions.refresh()
                                      （每字符串 lstat/read initialized）→ 写整个 log     ≈ 48.3s / 743KB
platform.start() ──► bootstrap ──► /client/llm ──► storeKey ──► onSecret:
                  Logger.registerSecret()  ≈ 39–54s
                  AuditStore.redactTexts() ≈ 16.1s（16 列全表扫描 + 2×SHA 匹配 + VACUUM）
update.startupScan ──► verifyArtifactBytes(pending 345MB) ≈ 3.8s（每次启动重复）
window.show() 在这些 await / 同步块之后

【周期性卡死】
PlatformLlm 5min timer (300.0s)
  maintenanceTick → bootstrap → onPlatformStatus/refreshFromPlatform('periodic')
    → /client/llm (26ms 网络) → storeKey(同 key 仍执行)
    → onSecret
       ├─ Logger.registerSecret：整 log 读 + 逐行脱敏 + 整 log 写   39–54s
       ├─ AuditStore.redactTexts：16 列全表扫描 + VACUUM           16.1s
       ├─ ErrorStore.redactTexts（小库）
       └─ ChatSessionStore.registerRedactions
    → 主进程事件循环同步阻塞 34–65s（日志 platform_request→config_loaded 空窗实证）
同一 5min 相位还有 radarSyncCoordinator timer(300s) → delta 事务（叠加）
```

---

## 7. 结论（供 owner 决策）

1. **不是“机器慢/服务器慢”**：网络 RTT 26–49 ms，而本地同步代码路径具有可复现的几十秒级阻塞；真实日志和微基准互相印证。
2. **真正的 P0 根因只有两类**：
   - **启动期**：首次 runtime 解压（首启一次）+ `MemoryService` 构造器永不跳过的全日志重写（**每次启动**）+ 平台刷新 `onSecret`（启动/周期）+ `startupScan` 每次重算 345 MB pending 包哈希（**每次启动**）。
   - **运行期**：5 分钟平台 LLM 刷新每次重复登记同一 Key → `Logger.registerSecret` 全日志重写 + `AuditStore.redactTexts` 全表扫描/VACUUM；同拍雷达 5 分钟同步叠加。
3. **“屎山”判断应基于上述可证事实而非感受**：代码/产物体量确实偏大（169,810 行生产代码、66,470 行主进程、`ipc.ts` 7,237 行、`app.asar` 226 MB / 15,730 文件、736 个锁定包），但当前 30–60 s 卡死不是“代码多导致启动慢”的直接结果，而是 **两条明显的同步全量回填/重写路径** 和 **每次重复的哈希/解压**；先做 P0-1~P0-6 即可获得绝大多数体验收益，再按 P1 做结构瘦身。
4. **建议的最小下一步验证**（不改 owner 数据）：在隔离副本/新构建中加 `performance.now()` 分阶段打点确认 `onSecret` 内四步与 `redactMemoryPromptLogs` 的实际生产耗时；并在 owner 机器确认 `tokenSource` 与 `pending/0.2.4` 是否存在，以决定是否需要同时处理“10 分钟体感”的其它候选（H3）。
