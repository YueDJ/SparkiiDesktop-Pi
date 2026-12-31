# 诊断包运维与支持说明（0.2.6 P0a 最小安全版）

> 适用版本：Sparkii Desktop **0.2.6**（branch `YueDJ/release-0-2-6`）。
> 权威设计：`docs/design/diagnostics/design-diagnostics-bundle-v2.4.md`；实施计划：`docs/design/diagnostics/2026-12-31-0-2-6-implementation-plan-v5.md`。
> **范围声明（必读）**：0.2.6 交付的是经 Desktop Owner（产品）2026-12-31 任务单确认接受的 **P0a 最小安全版 + item 380 + item 381**，**不声称满足设计 v2.4 完整 P0a 验收**。未纳入 0.2.6 的条目见 §6。

## 1. 支持侧 verify 用法（只读，不执行、不写盘）

支持脚本 `scripts/diagnostics/verify-bundle.mjs` 使用根 devDependency `yauzl@3.2.0`（MIT）。**`yauzl` 仅安装在仓库根目录，不进入 `apps/desktop` 打包依赖，也不进 `app.asar`**；在根目录执行 `pnpm install` 后运行：

```bash
node scripts/diagnostics/verify-bundle.mjs <bundle.zip>
# 可选：--allow-unknown 仅用于诊断损坏包（未知条目忽略并打印 WARNING）
```

退出码 0 打印 `VERIFY_OK <path>`；任一门禁失败打印 `VERIFY_FAILED: <reason>` 并非零退出。校验失败时**不输出包内被检明文**。

### 校验内容

- ZIP 读取（`bundle-reader.mjs`，只读内存读取，绝不写盘）：
  - 条目数 ≤ 64、单条解压 ≤ 32 MiB、总解压 ≤ 64 MiB；
  - 拒绝目录条目、symlink/外链条目、重复条目、加密条目、多卷/ZIP64 超限、绝对路径、反斜杠、`..` 穿越、未知条目（默认）；
  - 每条 CRC32 校验（Node 无 `zlib.crc32` 时使用内置小表）；
  - 对 ≥4 MiB 的条目应用压缩比 > 100:1 的 zip-bomb 防护（结构化 JSONL 可高度压缩，保留合理重复日志误报边界）。
- 文件白名单：固定 7 个 `manifest.json` / `summary.md` / `events.jsonl` / `errors.jsonl` / `diagnostics.json` / `environment.txt` / `README.txt`，以及可选 `sessions/<sessionId>.jsonl`（`sessionId` 必须匹配 `^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$`，拒绝 `.`/`..`）。
- `manifest.json`：schema 主版本 = 1、≤256 KiB、必填字段/数组/`excluded` 完整列表、`redaction.verified=true`、无 `<TS>` token、`files[]` 逐文件 bytes/sha256 与 zip 内容一致、`truncated.manifestProblemsOmitted = errors 行数 - manifest.problems 数`。
- `events.jsonl`：≤50,000 行 / ≤15 MiB / 单行 ≤8 KiB；固定字段/attrs 白名单，`msg`/`ctx` 出现即拒绝；窗口内、component/event/ID/错误码/token 校验；`kind ∈ activity|log|audit`。
- `errors.jsonl`：≤5000 行 / ≤2 MiB；固定字段、`messageTemplate` ≤512 字符且 token 仅允许 `<PATH>/<FILE>/<URL>/<EMAIL>/<QUOTED>/<TIME>/<ID>/<HEX>/<REDACTED>/<N>`（无 `<TS>`）、`occurrenceBasis='error-store-30d'`。
- `summary.md`：≤256 KiB、最多 100 条问题、`summaryProblemsOmitted` 与 `counts.problems - listed` 一致、omitted=0 不输出省略行、包含未加密提示。
- `sessions/*.jsonl`：最多 5 个、行 schema `{v:1, ts, role:'user'|'assistant', sessionId, text}`、必须已在 `manifest.scope.sessionIds` 声明。
- 隐私语义域扫描：`data` 域固定结构文件名先做结构掩码，再跑凭据/路径/文件名规则；`sessions` 域仅在 `keepFileNames=true` 时跳过独立 basename 规则；任何命中即拒绝。

## 2. 诊断包 schema v1（0.2.6）

| 文件 | 内容/上限 |
| --- | --- |
| `manifest.json` | 元数据、固定窗口 `window{from,to,range,clamped}`、scope、counts、problems≤500、`files[]` sha256/bytes、`truncated`、`sourcesDegraded`、`excluded`、`redaction.verified`；≤256 KiB；`manifestSha256` = 最终 manifest 字节 sha256 |
| `summary.md` | 纯英文固定模板摘要（无消息原文/文件名），最多 100 条问题，≤256 KiB；包含未加密提示 |
| `events.jsonl` | 白名单 typed diagnostics/audit 事件；≤50,000 行 / 15 MiB / 单行 8 KiB；无 `msg`/`ctx`；legacy 旧日志固定投影为 `kind:'log', component:'unknown', event:'legacy.unclassified'`，仅提升白名单 ID/errorCode/durationMs/count |
| `errors.jsonl` | 聚合问题模板 `errors.jsonl`（30 天 occurrence 口径）；≤5000 行 / 2 MiB；每 fingerprint 一行 |
| `diagnostics.json` | 只读 DTO 快照（app/runtime/platform/knowledgeScrub/update/settingsSafe/health/environment）；无路径/自由文本；≤256 KiB |
| `environment.txt` | 环境摘要；≤16 KiB |
| `README.txt` | 说明与 verify 用法；≤8 KiB；明确未加密 |
| `sessions/<sessionId>.jsonl` | **仅用户手动勾选**；最多 5 个；每个源文件读取 ≤5 MiB / ≤20,000 行 / 单行文本 ≤16 KiB；只导出 `user`/`assistant` 文本并二次脱敏；不导出 toolCall/toolResult/thinking/system/附件/标题/路径 |

窗口规则：`1h/24h/7d` 以秒级对齐的 now 为 `to`；`problem` 范围取该问题 `[firstSeen-5min, lastSeen+5min]`，封顶 7 天且不晚于 now；预览签发冻结窗口，导出只信 token 冻结窗口。

## 3. 隐私默认排除与 `previewToken`

- **默认（所有包含项 OFF）**：不导出任何会话正文、文档正文、文件名、工具输出/结果、附件、系统提示、标题、真实路径。`containsSensitive=false`。
- 手动勾选 `包含选中会话的已脱敏对话` 后 `containsSensitive=true`；`在会话内容中保留文件名` 仅影响 `sessions/*.jsonl` 的独立 basename；`events/errors/summary/manifest/diagnostics` 永不包含文件名。
- 排除清单固定写入 `manifest.excluded`：平台票、API Key、密码、Cookie、钥匙串、连接器凭据、默认排除项（原始日志 msg/ctx、消息正文、工具输出、绝对路径/用户目录、文件名、环境变量值、进程内存/数据库原文件等）。
- 脱敏统一来源：`shared/diagnostics/privacy-rules.mjs`（5 种凭据形状：平台票 `sk-spk-`/`spk_`、裸 `sk-`（有界、避免 `sk-learn`）、Bearer、赋值 key/password/token/authorization、URL userinfo）与 `path-fold.mjs`（`<USER>/<DATA>/<WORKDIR>/<PATH>/<FILE>`），以及各 store 只读 registry 并集与 `.initialized` 六分支校验；任一文本条目隐私终检失败抛 `DIAG_PRIVACY_VERIFY_FAILED`，不写 zip/partial/staging，错误不包含秘密原文。
- `previewToken`：128-bit 随机 hex、内存 Map ≤64、10 分钟 TTL；`state: unused → in_flight → used`；导出校验 requestHash/range/problem fingerprint 且禁止 renderer 传 `window`；`used/in_flight` 返回 `DIAG_BUSY`；失败/取消恢复 `unused` 可重试；过期清理。保存路径只由主进程 `dialog.showSaveDialog` 选择，renderer 不能传路径。
- 审计：`diagnostics.bundle.exported|failed|canceled`，紧凑 JSON 摘要 ≤500 字符（`v/b/f/t/r/s/k/n/z/pc/c/cx/e`），不含路径/文件名/内容；最近 5 条历史由 audit 投影读取。
- 原子落盘：**先写 fsync `dataDir/diagnostics/pending-replace.json`（0600，prepared journal，B5 修复）再创建目标同目录 `.<bundleId>.partial`（0600）fsync**；直接 `rename` 成功后清理 journal；仅 `EPERM/EEXIST/EBUSY` fallback：copyFile 备份（不 move）→ backed-up/committing journal → rename → 验证 bytes/sha256 → 删除 bak/journal；partial-ready/复制失败会清理 partial+journal；启动与每次导出前 `recoverPendingReplace()`/`sweepStaleStaging()`（prepared journal 可完成有效 partial 或清理无效 partial，invalid journal 也会清理 backupDirs 中孤儿 partial）；staging 位于 `os.tmpdir()/sparkii-diag-<uuid>/`（0700 + `staging.marker`）。
- 错误映射：`ENOSPC→DIAG_DISK_FULL`、`EACCES/EPERM→DIAG_PERMISSION_DENIED`、`EBUSY/EEXIST→DIAG_WRITE_FAILED`；不把 fs 原文/路径写入 UI/错误中心/审计/日志。
- 仅内存 Map 记录本次 `bundleId → filePath`；`showDiagnosticsInFolder` 只接受 `bundleId`，拒绝任意路径，不落盘。

## 4. Health gate 与只读数据源

- `preview` / `export` / `recentLogs` 入口先检查统一健康门：Logger `privacyHealth()`/`hasPendingScrub()`/`hasBlockingPrivacyCorruption()`、Errors/Audit getter 与 pending 文件、Memory `privacyHealthSnapshot().privacyRecoveryFailed` 及持久 `.privacy-write-block.json`/`.truth-write-block.json`；任一未恢复返回 `DIAG_PRIVACY_VERIFY_FAILED`，不读/不导出未验证数据。
- 正常完成回填仅留 `-state.json`、正常 `commitTruthBatch` 活动/完成、Memory 一般非隐私 `recoveryWarnings` **不**触发拒绝。
- `errors.db` 只读连接（`readonly+query_only`），不 import/不构造 `ErrorStore`，只 SELECT 现有 13 列聚合表，不 prune 31 天旧行，不改文件字节/mtime。
- `audit.db` 采用 **策略 A（WAL-aware readonly）**：`readonly+fileMustExist+query_only`，只 SELECT 白名单列，绝不 SELECT `resource/payload_summary/model_route/platform/sandbox_version` 等自由文本列，不执行 PRAGMA 写/DDL/checkpoint；允许 SQLite 正常 `-shm/-wal` 存在。遇到 `SQLITE_BUSY/READONLY/LOCKED/CANTOPEN` 有界重试，仍失败返回 `DIAG_SOURCE_UNAVAILABLE`。策略 B（只读快照副本）留作后续版本。
- registry 只读 loader 严格六分支（缺失+marker fail-closed；patterns>0 缺 marker fail-closed；缺失无 marker 空集；空 patterns 无 marker 允许；空 patterns+合法 marker 允许；损坏/symlink/多链接/非法 version/hash/head/tail/characters/physicalNewline/`.initialized` 内容非精确 `{"version":1}\n` fail-closed），绝不写回 tombstone/marker/registry。

## 5. Worker gate 记录与生命周期决策（W4/W5）

按 plan v5 §5.5 六步记录：

1. **最小 spike**：`electron/main/diagnostics/diagnostics-worker.ts` 接收 `{jobId, kind:'gate'}`，`createRequire` 加载 `better-sqlite3` 打开临时只读 DB `SELECT 1`，`jszip` 生成含 `sessions/test.jsonl` 的 zip（`createFolders:false`），返回 `{dbOk, zipBytes, zipEntries, mtime, node, workerPid}`。实现与测试 `apps/desktop/test/diagnostics/diagnostics-worker.test.ts`。
2. **构建入口**：`apps/desktop/scripts/build-main.mjs` 增加 worker entry（ESM、`bundle:true`、`platform:'node'`、`external:['electron','better-sqlite3','jszip','pdfjs-dist']`、banner `createRequire`，输出 `dist-electron/main/diagnostics-worker.js`）；main/preload/pi-runtime 契约保持不变，`p1-build-packaging.test.ts` 通过。
3. **dev gate 实测（2026-12-31 本机，Windows x64，Node v26.14.0）**：
   - 命令：`pnpm exec vitest run apps/desktop/test/diagnostics/diagnostics-worker.test.ts --testTimeout=40000` → 3/3 passed。
   - 手动 bundled worker gate 输出：`{"dbOk":true,"zipBytes":192,"zipEntries":["sessions/test.jsonl"],"node":"v26.14.0",...}`；worker 实际执行 `better-sqlite3` 只读与默认 `JSZip` 生成成功。
   - worker export 实测：用临时 logs/errors.db/audit.db/会话夹具经 worker 生成 zip，`verifyBundle` 返回 `ok:true`，manifest counts `events=3, problems=1, sessions=1`。
4. **packaged / asar gate**：需在构建机/测试机执行（本机缺少 `runtime/portable-git.7z.exe`、`runtime/document-parse/sparkii-document-parse.7z.exe`、`runtime/tools/*` 等打包大输入，未伪造 `pnpm dist`）：
   ```powershell
   $out = Join-Path $env:TEMP "sparkii-026-pack"
   $env:SPARKII_OUT_DIR = $out
   pnpm --dir apps/desktop exec electron-builder --dir --win --config electron-builder.config.mjs --publish never
   # 检查 $out\win-unpacked\resources\app.asar 含 dist-electron/main/diagnostics-worker.js、
   # 不含 yauzl/meta.json/document-parse-probe，app.asar.unpacked\node_modules\better-sqlite3\build\Release\better_sqlite3.node 存在；
   # 启动打包应用隔离数据目录，经 IPC preview/export 生成诊断包并用根 verify-bundle.mjs 校验 VERIFY_OK。
   ```
   **本机最终实测（2026-12-31，0.2.6 最终代码）**：从已安装 0.2.5 只读复制打包输入（runtime portable-git/document-parse archive `sha256 de2e814e…` 与 checksums.json 一致、tools/licenses、watchdog）；`build:main`/`build:renderer` exit 0；`SPARKII_OUT_DIR=<temp>/sparkii-w7-pack3 electron-builder --dir --win --config electron-builder.config.mjs --publish never` exit 0；asar 12716 files / 98 main chunks，含 `dist-electron/main/diagnostics-worker.js` 与 `index.js`，不含 `meta.json`/`document-parse-probe`/`yauzl`，unpacked `better-sqlite3/prebuilds/win32-x64.node` 存在；运行 `node apps/desktop/scripts/smoke-diagnostics-packaged.mjs --app-out <temp>/sparkii-w7-pack3/win-unpacked` 得到 `SMOKE_DIAGNOSTICS_PACKAGED_WORKER_OK`（真实 IPC preview token + export bundle 4449 bytes + 根 verify-bundle `VERIFY_OK` + audit 历史 1 条 + 错误中心无导出失败记录）；同包 `smoke-doc-parse-bundle.mjs` 得 `SMOKE_DOC_PARSE_BUNDLE_OK`。**完整 NSIS `pnpm dist` 安装包/安装升级 smoke 与 owner 真机验收仍待做（owner 真机验收待做）**。
5. **WAL 并发 + 只读 audit DB（策略 A）**：`audit-readonly.test.ts` 与 worker export 测试验证只读 SELECT 白名单列、不改 audit 行、允许 WAL/SHM、坏 DB/锁冲突映射 `DIAG_SOURCE_UNAVAILABLE`；策略 A 在 WAL 并发下通过，未触发策略 B。
6. **决策**：选择 **A：常驻 `worker_threads` worker + main 只读 registry/DB + 按 jobId 取消**（`diagnostics-worker-client.ts` 持久 worker、preview 5s/export 120s 超时 terminate 后下次重建、单飞导出锁、连续预览不堆 worker、失败/取消清理 staging）。不选 B（utilityProcess）与 C（纯 JS worker + main 快照）：A 已通过 gate，且 `better-sqlite3`/`jszip` 在 bundled worker 中经 `createRequire/default import` 稳定可用。

## 6. 0.2.6 范围映射与后续项（不声称完整 v2.4 P0a）

**已实现（0.2.6）**：W1 shared schema/privacy/path-fold/registry 只读 loader；W2 C-11 裸 `sk-` 形状对齐与 golden；W3 Logger typed `event()`/跨段 `recentLogs`/health/deferred/`error.recorded` sink；W4 只读 errors/audit 策略 A/snapshot/health + MemoryService 最小只读接口与 deferred sink；W5 worker/builder/writer/export-service/verify + previewToken/审计/原子落盘；W6 IPC 174 通道（删旧 `sparkii:diagnostics`）/preload/导出对话框/ErrorCenter/ErrorNotice/反馈入口/SettingsView recentLogs；W7 文档与全量验证记录。

**0.2.6 不做（登记后续版本）**：

| 项 | 状态 | 后续计划/说明 |
| --- | --- | --- |
| **P0b** 完整 typed 事件生命周期/平台/更新/审批/知识清扫/renderer error-boundary/独立查看器 | 未做 | 0.2.7 跟踪；0.2.6 仅新增 `error.recorded` 元数据与最小白名单 `event()`；不新增正文/文件名泄露面 |
| **C-10** ChatSession 回填/恢复（共享存储） | 未做 | 不改 `chat-session-store.ts`；0.2.6 诊断包不导出 `chat_sessions` 表内容；后续按 v2.4 附录实现 |
| **C-14** 只读 loader 适配（hash-only apply） | 未做 | 0.2.6 仅复用现有 registry/`.initialized` 只读校验，不写 tombstone；后续版本补齐 |
| **C-16** Logger hash-only `applyRedactionPatterns` | 未做 | 0.2.6 保留 16MiB×5 与既有 `registerSecretWithJournal`/后台 scrub；不引入 v3 journal；后续版本补齐 |
| **C-17** Memory truth 重写（共享存储） | 未做 | 不改 `memory/store.ts`；0.2.6 不读取 Memory truth 文件；后续按 v2.4 附录实现 |
| **provider-coordinator**（跨 store 隐私协调 journal） | 未做 | 0.2.6 无 `privacy-register-journal.json`；健康门读取各 store 既有失败状态；后续版本补齐 |
| Audit 策略 B（只读快照副本） | 未做 | 0.2.6 策略 A 已通过 WAL 并发 gate；策略 B 留作后续版本 |

**残余风险**：上述为**既有行为、0.2.6 不加重、不新增泄露面**；诊断包默认不含会话/正文/文件名，手动会话导出仅只读 Pi JSONL 投影并二次脱敏；`errors.jsonl`/`events.jsonl` 不导出自由文本原文。详见 plan v5 §11.2 与验收报告 `docs/design/diagnostics/2026-12-31-0-2-6-acceptance-report-w1-w7.md`。

## 7. 已知限制与验收注意

- `recentLogs` 是主进程→renderer 的安全日志查看 DTO（跨段 tail ≤1 MiB/≤200 行/单行 64 KiB；legacy 安全摘要 ≤200 字；无 `sessionId/msg/ctx`；blocking/pending 结构化拒绝），**不是** bundle 源；bundle 旧日志仍投影为 `legacy.unclassified` 且无原文。
- 预览问题 `traceIds` 仅取 ErrorStore `last_trace_id`（轻量估算口径）；导出时才结合 `error.recorded` 事件补全最新 ≤5 个 traceId。
- worker 导出不包含日志段 `logSegments` 计数来自实际读取的日志文件段；`sourcesDegraded` 汇总坏行/跳过/截断/缺失源。
- 当前 `verify-bundle.mjs` 的压缩比防护对 ≥4 MiB 条目生效，避免合法高重复 JSONL（如 512 字中文模板）被 zip-bomb 阈值误杀；单条/总解压/条目数硬上限始终生效。
- B3 预算测试：`apps/desktop/test/logger-budget-16m.test.ts`（5×16MiB）已落地并通过，覆盖启动构造/首写、MemoryService pending deferred sink、首屏前历史段不变、flush 删除/裁剪/yield 与 event-loop 归因 lag、recentLogs(100) 有界、onSecret 同步片与无 deferred 回退；并行 CI 下用 CPU/最佳 3 次口径避免调度噪声。
- 0.2.6 无 `privacy-register-journal.json`；registry 只读 loader 六分支与健康门正负例见 W1/W4 测试。
- 支持侧脚本需在仓库根安装依赖后运行（`pnpm install` 会安装根 `yauzl@3.2.0`），不要把它复制到仅含 `apps/desktop` 的环境中直接运行。
- W7 隔离 Playwright E2E（`apps/desktop/e2e/diagnostics.spec.ts`）覆盖 (a)-(g)，r2 最终实测 **7 passed（30.6s）**，使用隔离 temp dataDir/--user-data-dir 且通过 dev-only `SPARKII_E2E_DOCUMENTS_DIR`（`!app.isPackaged` 才生效）隔离 Documents，断言无 `BID_IMPORT_CLEANUP` 真实 Documents 污染，finally fs.rmSync 清理；E2E (g) 在隔离 temp 目录直接执行生产 `scanPending` 更新校验语义（非 UI/IPC，范围已注明）；owner 真机验收待做。
