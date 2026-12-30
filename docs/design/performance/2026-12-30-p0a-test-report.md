# P0-A 独立测试/验收报告（2026-12-30）

- 测试者：独立测试 agent（非实施者；未修改任何产品代码或既有测试）
- 仓库/分支：`SparkiiDesktop-Pi` / `YueDJ/perf-audit-024`
- 被测提交：`1b7edb3f`（P0-A 实现 + 修复；未 push/PR），基线 `8a69701f`
- 设计真源：`docs/design/performance/2026-12-30-performance-optimization-design-v7.md`（§3、§3.0、§7、§8.2）
- 审核依据：`perf-design-review-1/.../2026-12-30-performance-impl-review-p0a-r3.md`（PASS，可进入测试）
- 环境：Windows，Node `v26.14.0`，pnpm `9.15.9`，vitest `4.1.11`
- 测试方式：独立临时 vitest 脚本（隔离 `%TEMP%`/`os.tmpdir()`，测试后全部删除）+ 既有定向回归套件 + 8 shard 全量套件 + 类型检查/lint/build:main + 隔离 Electron 热启动计时。
- 结论：**P0-A 源码级验收 FAIL**（`1b7edb3f`）。

## 1. 结论摘要

1. **隐私 fail-closed 与数据一致性主链路通过独立抽查**：重复登记幂等、同 Key 刷新 `<10ms`、无匹配不重写、换 Key/换 Owner 重新登记、登记文件/journal/sidecar 损坏 fail-closed（含非纯数字 secret）、pendingUnknown 读写阻断与 `confirmCorrupt` 隔离证据/两类丢失警告、generation 单调递增、state 写失败保留 pending、完成残留矩阵、错误读路径与 `clearOne` 脱敏 id、会话读路径脱敏、审计协作回填主线程单块 `<100ms` 且不 VACUUM、空 registry 归档成功/旧 registry 无 marker 归档阻断、已迁移 743KB 日志快路径 `<50ms` 且 mtime/inode/hash 不变、隔离热启动 `4.05s/4.14s/4.99s ≤8.5s`。未发现任何已登记明文泄漏。
2. **存在 1 个 §8.2 硬门槛直接 FAIL**：生产 `registerSecretWithJournal` 的后台清洗在发布 temp 前对整个段同步执行 `outputPreservesSecret(output, snapshot)`（`logger.ts:1201-1204` → `logger.ts:395-400`），在 743KB 日志上实测单次同步块 **215.3–427.2ms wall / 218–360ms CPU**，超过“后台每块 <100 ms（主线程同步块硬上限 <100 ms）”硬标准。Transform 分块本身约 19–60ms/200 行，失败点在最后的整段校验块。
3. **另有 3 项实现偏差/一致性缺陷**（不构成明文泄漏，但需实施者修正）：
   - 遗留 6 段且无 pending 时，启动/`redactMemoryPromptLogs()` 未调用 `pruneToCap()`，段数保持 6（§8.2 正常总段数 ≤5 / 设计“启动时对遗留段也调用 pruneToCap”）；`pruneToCap()` 仅由 `finalizeGeneration` 与 prompt-only 分支调用（`logger.ts:588, 1275`）。
   - 普通 pending 完成路径的 `state.logCheckpoints` 在 `pruneToCap()` 之前捕获，残留已裁剪段 key：实测 checkpointCount=7 vs 当前段数=5（`logger.ts:583` 先于 `logger.ts:588`）。
   - `AuditStore.exportJsonl()` 在 `needsPrivacyMigration`（registry 有 patterns 但无完成标记）未阻断（`audit.ts:1235-1242`），与 §3.0 表“exportJsonl/archive 仅在 pending/journalCorrupt/pendingUnknown/needsPrivacyMigration 阻断”不一致；输出仍经 liveSnapshot 脱敏，无明文泄漏。
4. **测试门槛**：typecheck、lint、build:main、31 个 P0-A 相关测试文件（706 tests）全部通过且无跳过；全量 8 shard 实际为 **7,169 passed / 14 skipped / 10 failed tests + 2 个 failed suites（hook timeout）**（584 文件全执行）；全量失败经隔离复跑后仅余 3 个与本批无代码交集的环境基线文件/4 tests（技能目录污染、OCR fixture SHA）。豁免记录内部 `11 vs 12` 计数口径不一致，且其全量结果对应 `7c144f8b` 而非最终 `1b7edb3f`（详见 §4.3）。

## 2. §8.2 P0-A 验收门槛逐条表

| 门槛 | 设计硬标准 | 独立实测 | 判定 | 证据 |
|---|---|---|---|---|
| 全量 tests/typecheck/lint | 全绿；隐私/日志/审计/错误/平台测试无跳过/无放宽断言 | typecheck EXIT=0（10 workspace 项目全部 Done）；lint EXIT=0（0 errors / 101 既有 warnings）；P0-A 定向 31 files / 706 tests 全通过、0 skipped；全量 8 shard：7,169 passed / 14 skipped / 10 failed tests + 2 failed suites；隔离复跑后仅余 3 个环境基线文件/4 tests（与本批无代码交集） | **条件 PASS**（全量非 100% 绿，失败均为并行超时/hook/环境基线；需洁净 CI 复跑；见 §4） | §4.1–§4.3；`/tmp/p0a-targeted.log`、`/tmp/shard{1..8}.log` |
| 同 Key 幂等（743KB 日志 + 29,738 行 audit + errors 副本） | 第 2–10 次刷新 store 入口各 <10ms；旧日志前缀字节/inode 不变、仅追加预期 platform_request/config_loaded 行、无 cleanup temp/rewrite；Audit/Error 无全表扫描/无 VACUUM（SQL/文件 mtime spy）；DPAPI 首次 2 次后续 0 次；pending 时触发恢复重试、无失败 warn、刷新 <500ms | 合成等价副本：日志 743,302 B / 3,517 行、audit 29,738 行、errors 1,000 行。首次刷新 DPAPI=2、onSecret=1；pending 期间第 2 次刷新 **2.83ms**、recoverCalls=1、register_failed warn=0、DPAPI 仍 2；稳态刷新 8 次 **1.79–7.29ms**（<500）；store 入口 hasPending 最大 logger **0.43ms** / audit **1.22ms** / errors **0.18ms**；同 Key 幂等入口 logger **1.28ms** / audit **1.53ms** / errors **1.54ms**（均 <10ms）；active 前缀字节与 inode 不变、追加 8 行均为 `platform_llm_config_loaded`、历史段不变、无 temp/cleanup、Audit 全表 SQL=0、VACUUM=0、Error SQL=0、DB/registry 字节与 mtime 不变、DPAPI 仍 2 | **PASS** | `sameKey.firstRefresh` / `sameKey.pendingRefresh` / `sameKey.steadyState`（§5.2） |
| 首次新 secret / 迁移 | 生产 onSecret 走 `registerSecretWithJournal`：同步登记/每代首次冻结 **<100ms**，后台每块 **<100ms**、总回填目标 **≤2s**；pending 重试不重复写 pending/registry/冻结/增 freezeCount；正常总段数 ≤5、pending = 5+freezeCount、恢复后 pruneToCap 回 ≤5 并重置；遗留段启动裁剪；旧版本无 marker 迁移一次性 ≤2s；29,738 行 audit 协作回填单次主线程阻塞 ≤100ms；无明文残留 | 同步登记/冻结：**59.74–81.36ms**（743KB）、8MB 日志 **44.32–84.67ms**；后台 transform 200 行批 **19–60ms**，但整段同步校验 **215.3–427.2ms**（FAIL，见 §3.1）；后台总耗时 **1.22–1.96s**（隔离/探针 1.05–1.69s，均 ≤2s，边界较紧）；pending 重试 5 次 **1.31–4.17ms** 且 marker/pending/journal/registry/段文件字节+inode 不变、freezeCount 不变；6 段→pending 7 段/freezeCount=2、pruneToCap 调用后仍 7、flush 后 5、active inode/字节不变、raw 无明文；**遗留 6 段启动后仍为 6（FAIL，见 §3.2）**；**logCheckpoints 7 key vs 5 段（缺陷，见 §3.3）**；旧迁移 **1.23–1.82s**、二次快路径 **2.56–4.03ms** mtime/inode/hash 不变；29,738 audit 协作回填最大单块 CPU：updateAuditColumnChunk **31–63ms**、buildPlan **0–16ms**、checkpoint **0ms**、finalize **0–16ms**，timer max lag 26–60ms，VACUUM=0，raw DB/WAL 无明文，总耗时 4.28–7.64s（无总时长硬门槛） | **FAIL**（后台整段校验块 >100ms；另有遗留段启动裁剪/checkpoint 缺陷） | §3.1–§3.3；`newSecret.743k`、`newSecret.8MBsync`、`pendingIdempotent`、`migration.fastPath`、`export.segmentOrder`、`auditCoop.29738`（§5.2）+ probe 脚本（§3） |
| 启动日志清理 | 已迁移 743KB 日志 `redactMemoryPromptLogs` **<50ms** 且 mtime/inode/hash 不变；带真实日志副本隔离热启动→窗口 **≤8.5s** | 已迁移快路径 **2.56–4.03ms**（CPU 0ms），追加普通日志后新实例重启仍 **2.56–4.03ms**，mtime/inode/hash 均不变；隔离热启动：复制真实数据副本（真实 log **754,071 B** + settings/audit/errors/sessions/memory/radar DB + registries，15MB；无 keyring/updates；复用已解压 runtime 只读；仅结束自己 PID、仅删自己临时目录），窗口 `MainWindowTitle=Sparkii` 实测 **4,047ms / 4,143ms / 4,986ms**（≤8.5s） | **PASS** | `migration.fastPath`；`/tmp/hotstart-result.txt`、`/tmp/hotstart-result2.txt` |
| P0-7 批量/兼容 | 批量 `withSnapshot/redactLines` 每批 refresh O(1)（spy ≤2/批）；单次 `redact/contains/size/usesCharacter` 删 registry/symlink 仍抛错；黄金语义逐字一致 | `withSnapshot` 1000 strings：lstatSync=2、readFileSync=0；`redactLines` 1000 lines：lstatSync=2、readFileSync=0；删 registry 后 `redact/contains/size/usesCharacter/marker` 全部抛“隐私脱敏登记文件缺失”；symlink registry 抛“隐私脱敏登记文件不安全”；golden 变体 6 个（跨行/JSON 转义/中文/emoji）输出无明文、marker 碰撞自动轮换 `[REDACTED]→■■■` 且输出校验通过；既有 `privacy-redactions.test.ts`/`redaction-core.test.ts` 通过 | **PASS** | `batchCompat.golden`；定向回归 31 files/706 tests |
| 失败/崩溃恢复 | 各失败注入全绿：generation G→G+1、registry 失败 liveSnapshot 脱敏、完成写序/完成残留不误 pendingUnknown、并发新 generation 不丢、state 失败保留 pending、confirmCorrupt 证据与两类警告只记一次、单副本损坏读安全/写导出阻断、全副本损坏 pendingUnknown 保守 fail-closed、升级迁移、Error 读路径/clearOne、sessionId 多形态哈希、并发 log 无丢行/无 temp、统一段 ≤5/5+freezeCount/恢复裁剪/old→new、空 registry 归档成功/有 patterns 无 marker 阻断、无明文 | 独立矩阵验证：`failure.registryStateGeneration`（audit persist 失败后 query/export 仍脱敏、pending 保留、重试完成、g1=1→g2=2；state 写失败保留 pending 后恢复成功；logger 同样；完成残留 4 种 subset 均 0 error/0 pending/无泄漏/保留新行；不可解析未知残余+旧 state → pendingUnknown 且文件不删）；`corruption.matrix`（registry 损坏/缺失、journal 损坏、sidecar 损坏、全副本损坏、未知残余+有效副本均为 fail-closed；confirmCorrupt 后 `.corrupt-*` 证据与两项 lost warning 存在，future 写入仍脱敏且已知 pending secret 被清洗；Error clearOne/read、Audit query/export/archive/append、Logger placeholder+行数+1+consoleEcho 不泄 raw）；`readPath.sessionConcurrent`（会话 JSONL 原始/脱敏形态 sessionId 均在 redactLine 前删除，损坏行保留，后台并发 log/register 后无丢行/无 temp/无明文）；`confirmCrash.quarantine`（quarantine 中途重启复用既有 `.corrupt-existing`，不新增目录、warnings 仍 2 条）；`archive.registryStates`（空 registry 归档成功；旧 registry 无 marker archive 抛 `PRIVACY_MIGRATION_PENDING`，recover 后成功）。**偏差**：`exportJsonl` 在旧 registry needsMigration 未阻断（见 §3.4，输出仍脱敏） | **PASS（含 1 项非安全偏差 §3.4）** | `corruption.matrix`、`failure.registryStateGeneration`、`readPath.sessionConcurrent`、`confirmCrash.quarantine`、`archive.registryStates`、`platform.rotation`；sidecar 探针（§5.3） |
| 周期运行 | 15 分钟（真实/加速）：`bootstrap→config_loaded` **<500ms**；无 300s 对齐的 >100ms event-loop lag；日志按 300s 周期出现但不改历史文件 | 加速 20 个周期（scheduler 捕获到周期延迟 **300,000ms**）：单次 bootstrap/fetch→config_loaded 窗口最大 **9.78ms**（<500ms），timer maxLag **16.38ms**（<100ms），产生 21 条 config_loaded（1 首次 +20 周期），历史段 inode/字节/mtime 不变、总段数 2 | **PASS（加速，未跑真实 15 分钟墙钟）** | `periodic.refresh` |
| 平台回归 | 登录/换账号/登出/Key 失效/重领/DPAPI 首次失败第二次重试/半写重试全绿；同 Key 跳过不影响 tokenSource 切换/绑定 | 独立脚本：Key1→Key2 换 Key onSecret 1→2、DPAPI 2→4、原始 log/audit/error 无旧/新明文；换 owner 同 Key onSecret 3、DPAPI 6、owner 更新为新值；DPAPI 首次 OWNER 失败→下次重试 2 条→成功后再刷新 0 次（2→4→4，warn=1）；logout 清 DPAPI KEY/OWNER；ChatSession 读路径全程脱敏（按设计无 DB 回填，raw sessions.db 保留旧明文但 `list/get` 输出无明文）；`platform-llm*`、`platform-session`、`settings-platform-llm`、`ipc` 等均定向通过 | **PASS** | `platform.rotation`；定向回归 31 files/706 tests |

## 3. FAIL 项与复现（交回实施者，不改代码）

### 3.1 [硬门槛 FAIL] Logger 后台清洗整段同步校验块 >100ms

- 位置：`apps/desktop/electron/main/logger.ts:1201-1204`（`scrubSegmentAsync` 在发布 temp 前对整段输出同步调用 `this.outputPreservesSecret(output, snapshot)`）；实现见 `logger.ts:395-400`。
- 实测：743,302 B / 3,517 行日志，`registerSecretWithJournal([secret])` 同步登记 59.74ms（PASS）；后台 flush 时单独包裹 `outputPreservesSecret` 计时，3 次隔离运行分别：
  - `outputPreservesSecret wall=232.48ms cpu=234ms`（整个后台 wall=1049ms）
  - `outputPreservesSecret wall=215.29ms cpu=218ms`（整个后台 wall=1098ms）
  - `outputPreservesSecret wall=427.22ms cpu=360ms`（整个后台 wall=1639ms）
  - 另直接探针：对 743KB 输出 `outputPreservesSecret` 预热后 2 次为 `207.71ms / 257.03ms`；单批 200 行 `redactLine` 为 19–60ms，说明失败点是整段校验而不是分块转换。
- 影响：违反 §8.2“后台每块 <100 ms”、§7 I16（主线程同步块硬上限 <100ms）与 I18。
- 复现命令（临时脚本放 `apps/desktop/test/_repro_bg_verify.test.ts`，跑完删除）：

```ts
// @vitest-environment node
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'vitest';
import { Logger } from '../electron/main/logger.js';
it('repro bg verify block', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'repro-'));
  const secret = 'AlphaBravoCharlieDeltaEchoFoxtrotGolfKey';
  const lines = Array.from({ length: 3517 }, (_, i) => JSON.stringify({ ts: 1700000000000 + i, level: 'info', msg: `platform log line ${i}`, ctx: { detail: `payload-${i}-${'x'.repeat(90)}` } }));
  lines.splice(30, 0, JSON.stringify({ level: 'warn', msg: `old ${secret}`, ctx: { detail: secret } }));
  writeFileSync(join(dir, 'sparkii.log.jsonl'), `${lines.join('\n')}\n`, 'utf8');
  const logger = new Logger(dir, false);
  const orig = (logger as any).outputPreservesSecret.bind(logger);
  (logger as any).outputPreservesSecret = (text: string, snap: any) => {
    const c = process.cpuUsage(); const w = performance.now();
    const r = orig(text, snap);
    const u = process.cpuUsage(c);
    appendFileSync(process.env.OUT!, `outputPreservesSecret wall=${(performance.now() - w).toFixed(1)} cpu=${((u.user + u.system) / 1000).toFixed(0)}\n`);
    return r;
  };
  logger.registerSecretWithJournal([secret]);
  await logger.flushPendingScrub();
});
```

```bash
OUT=/tmp/repro-bg.txt pnpm exec vitest run --maxWorkers=1 --testTimeout=60000 apps/desktop/test/_repro_bg_verify.test.ts
cat /tmp/repro-bg.txt
```

### 3.2 [门槛 FAIL] 遗留 6 段启动/启动清理不裁剪到 ≤5

- 位置：`logger.ts:685` 定义了 `pruneToCap()`，但仅在 `finalizeGeneration`（`logger.ts:588`）与 prompt-only 清理 `mutated` 分支（`logger.ts:1275`）调用；`Logger` 构造器（`logger.ts:118-131`）与 `redactMemoryPromptLogs()`（`logger.ts:1010-1075`）/`scheduleMemoryPromptLogCleanup()` 的普通无 prompt 路径未调用，设计 §3 P0-5 要求“启动时对 pending 正常且无残留的遗留段也调用 pruneToCap”。
- 实测：临时目录放 `sparkii.log.1..5.jsonl` + `sparkii.log.jsonl`（6 段，无 pending），新 `Logger` 后 `redactMemoryPromptLogs()`：`legacySix {"before":6,"afterStartupPromptCleanup":6}`（期望 ≤5）。正常轮转路径（新建/冻结时）仍能裁到 5（`segments.normalRotationExport` segments=5：historical 3..6 + active 7）。
- 复现：

```bash
cat > apps/desktop/test/_repro_legacy6.test.ts <<'EOF'
// @vitest-environment node
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { Logger } from '../electron/main/logger.js';
it('legacy 6 segments pruned at startup', () => {
  const dir = mkdtempSync(join(tmpdir(), 'repro-legacy-'));
  for (let i = 1; i <= 5; i++) writeFileSync(join(dir, `sparkii.log.${i}.jsonl`), '{"level":"info","msg":"x"}\n');
  writeFileSync(join(dir, 'sparkii.log.jsonl'), '{"level":"info","msg":"active"}\n');
  const logger = new Logger(dir, false);
  logger.redactMemoryPromptLogs();
  expect(logger.listLogFiles().length).toBeLessThanOrEqual(5); // 实际 6 -> FAIL
});
EOF
pnpm exec vitest run --maxWorkers=1 apps/desktop/test/_repro_legacy6.test.ts
```

### 3.3 [一致性缺陷] 普通 pending 完成路径 `logCheckpoints` 含已裁剪段 key

- 位置：`logger.ts:578-588`：`finalizeScrubGeneration(..., { logCheckpoints: this.captureLogCheckpoints() })` 在 `this.pruneToCap()`（line 588）之前捕获，故 state 记录裁剪前的全部段。
- 实测：初始 6 段 + 新 generation 冻结为 7 段，flush 完成后 `listLogFiles()`=5（`sparkii.log.3..6` + active），但 `state.logCheckpoints` 键为 `sparkii.log.1..6` + active（7 个，含已删除的 1、2）。对比 prompt-only 分支（`logger.ts:1275-1283`）顺序正确（先 prune 后写 state）。功能上不影响当前快路径（保留段均有 checkpoint），但违反 R2“裁剪后的 checkpoint 键集合与 listLogFiles() 一致”和状态一致性口径。
- 复现：初始 5 个历史段 + active，`registerSecretWithJournal([secret])` 后 `await flushPendingScrub()`，读 `.scrub-state.json` 对比 `Object.keys(logCheckpoints)` 与 `listLogFiles()`。

### 3.4 [规范偏差·非明文泄漏] AuditStore.exportJsonl 在 needsPrivacyMigration 未阻断

- 位置：`packages/approval/src/audit.ts:1235-1242` 仅检查 `pendingUnknown`/`journalCorrupt`，未检查 `state.needsMigration`（archive 在 `audit.ts:1253-1264` 已检查）。
- 实测：旧格式 registry（含 patterns、无 `.scrub-state.json`）+ 库内明文行，`exportJsonl()` 未抛错，返回脱敏 JSONL（`legacyExport {"threw":false,"hasSecret":false,"hasMarker":true}`）。设计 §3.0 表要求 `exportJsonl/archive` 在 `needsPrivacyMigration` 阻断；该偏差不泄漏明文，但不符合安全阻断契约。

## 4. 回归测试、类型检查/lint/build 与豁免核对

### 4.1 typecheck / lint / build:main / renderer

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
EXIT=0      # 全部为既有 unused-vars 等 warning；P0-A 改动文件无 error

$ pnpm --filter @sparkii/desktop build:main
bundled dist-electron/main/index.js
bundled dist-electron/preload/index.cjs
bundled dist-electron/pi-runtime/utility-entry.js
bundled dist-electron/pi-runtime/fork-entry.js
EXIT=0

$ pnpm --filter @sparkii/desktop build:renderer
✓ built in 4.13s
[check-renderer-bundle] OK: no Node-only markers in renderer assets
EXIT=0
```

注：`build:main` 的 prebuild 会重编并改动 tracked 的 `apps/desktop/native/windows-sandbox/bin/*.exe`；`build:renderer` 会重写 `apps/desktop/src/platform/agent-surface-bindings.ts`。测试结束后已 `git checkout --` 还原这些非本次任务改动，最终工作树仅新增本报告（见 §6）。`build:main` 生成的 dist-electron 期间运行 `windows-sandbox-spike.test.ts` 出现 `cannot grant runtime ACL`；还原 baseline 原生 exe 后隔离复跑 **8 passed (8)**，属于构建产物/环境交互，非 P0-A 源码改动。

### 4.2 P0-A 相关定向回归

```text
$ pnpm exec vitest run --maxWorkers=2 --testTimeout=30000 \
  packages/approval/test/{redaction-core,audit,audit-migration,audit-paging,audit-proposal-ownership}.test.ts \
  packages/agent-host/test/knowledge-redaction.test.ts \
  apps/desktop/test/{privacy-redactions,logger,logger-journal,error-store,error-store-v2,error-store-redaction,chat-session-store,session-errors-scrub,on-secret-idempotency,scrub-journal-recovery,privacy-recovery-schedule,memory-r8-regression,memory-audit-regression,memory-service,platform-llm,platform-llm-runtime,platform-session,audit-query,audit-export,audit-p1-acceptance,tender-radar-chat-privacy-wiring}.test.ts \
  apps/desktop/test/{platform-llm-feedback,settings-platform-llm,approval-p2-acceptance}.test.tsx \
  apps/desktop/test/ipc.test.ts
 Test Files  31 passed (31)
      Tests  706 passed (706)     Duration 157.51s
```

P0-A 隐私/日志/审计/错误/平台相关文件 **无跳过、无失败**。

### 4.3 全量分 shard 真实记录（`1b7edb3f`，8 shard × 73 文件 = 584 文件全执行）

命令：`pnpm exec vitest run --maxWorkers=3 --shard=N/8 --testTimeout=15000`（N=1..8；每批并发 2–3 shard；日志 `/tmp/shard{1..8}.log`）。

| shard | exit | 文件 | Tests |
|---|---|---|---|
| 1 | 1 | 1 failed / 72 passed (73) | 1 failed / 1083 passed / 1 skipped (1085) |
| 2 | 1 | 1 failed / 72 passed (73) | 1 failed / 867 passed (868) |
| 3 | 1 | 1 failed / 70 passed / 2 skipped (73) | 0 failed / 860 passed / 6 skipped (866)（failed suite: afterAll hook timeout） |
| 4 | 0 | 73 passed (73) | 903 passed (903) |
| 5 | 1 | 3 failed / 70 passed (73) | 4 failed / 742 passed / 3 skipped (749)（+1 failed suite hook timeout） |
| 6 | 1 | 1 failed / 71 passed / 1 skipped (73) | 1 failed / 850 passed / 4 skipped (855) |
| 7 | 1 | 2 failed / 71 passed (73) | 3 failed / 985 passed (988) |
| 8 | 0 | 73 passed (73) | 879 passed (879) |
| **合计** | | **9 failed files / 572 passed files / 3 skipped files = 584** | **7,169 passed / 14 skipped / 10 failed tests + 2 failed suites (hook timeout)** |

全量失败分类与隔离复跑（`--maxWorkers=1 --testTimeout=60000 --hookTimeout=60000` 跑 9 个失败文件）：

| 文件/用例 | 全量失败原因 | 隔离复跑 | 分类 |
|---|---|---|---|
| `tender-radar-bid-import-states.test.tsx`（1 test） | UI 断言等待取消后按钮应为 null，并行下未消失 | **PASS** | 并行/时序抖动 |
| `windows-sandbox-spike.test.ts`（1 test） | `cannot grant runtime ACL`（build:main 重编 tracked 原生 exe 后）；还原 baseline exe 后 8/8 PASS | **PASS（还原后）** | 构建产物/环境 ACL，与本批源码无交集 |
| `bid-writing-setup-layout.test.ts` | `afterAll` hook timeout 10000ms（suite failure，0 test failed） | **PASS** | 并行 hook 超时 |
| `figure-quality-geometry.test.ts` | `afterAll` hook timeout 10000ms（suite failure，0 test failed） | **PASS** | 并行 hook 超时 |
| `chat-fork-allowlist.test.ts`（1 test） | Test timed out 30000ms（AST 全仓解析） | **PASS** | 并行超时 |
| `workspace-file-service.integration.test.ts`（3 tests） | 3 tests timeout 15000ms | **PASS** | 并行超时 |
| `contract-ocr-noise.test.ts`（1 test） | OCR fixture SHA 期望 `155cb14d...` 实读 `946dea76...` | **FAIL（相同）** | 环境基线（fixture checkout SHA），与 P0-A 无交集 |
| `document-structure.test.ts`（2 tests） | 同上 fixture SHA 不一致 | **FAIL（相同）** | 环境基线，同上 |
| `pi-runtime-pool-skill-isolation.test.ts`（1 test） | 期望仅 `skill-alpha`，本机读到用户级 `orca-cli/orca-computer-use/orchestration` | **FAIL（相同）** | 环境基线（`~/.agents` 技能目录污染） |

隔离复跑 9 文件：5 passed / 4 failed（95 passed / 5 failed / 1 skipped；其中 windows-sandbox 还原 baseline exe 后 8/8 通过）。最终剩余 3 个环境基线文件 / 4 个 failed tests 与豁免记录 §3 的 4 个环境失败一致；均不在 P0-A 改动路径（`git diff --name-only 8a69701f..1b7edb3f` 无交集）。

**豁免记录 11-vs-12 计数核对**：
- 豁免文档汇总写 **7,167 passed / 14 skipped / 11 failed**，并称“其余 7 个失败项在单测隔离复跑中均通过”；但该 7 条失败文件清单第 7 条 `workspace-file-service.integration.test.ts` 明确写“2 tests timeout”，即 7 个文件实际对应 **8 个 timeout failed tests**；再加“4 个与本批无关的环境性失败”（3 文件 4 tests）合计应为 **12 个 failed tests**，与“11 failed”矛盾。若把 `bid-writing-setup-layout` 视为 suite-level `afterAll` hook timeout（vitest 汇总的 “Tests failed” 不计入它），则 12−1=11 可得到 11 的口径，但文档没有说明该口径，且把 hook timeout 列在“失败项”中与“failed tests”混用。
- 此外该全量结果是 `7c144f8b` 上跑出的（r3 非阻塞 #3 已指出），不是最终 `1b7edb3f`。
- 本次在最终 `1b7edb3f` 上实测真实数字：**7,169 passed / 14 skipped / 10 failed tests + 2 failed suites（hook timeout）；584 文件全执行**。隔离复跑/还原 baseline 原生 exe 后，真正稳定复现的环境基线失败为 **3 文件 / 4 tests**（`pi-runtime-pool-skill-isolation` 1、`contract-ocr-noise` 1、`document-structure` 2），与豁免记录 §3 的 4 个环境失败吻合。建议实施者修订豁免记录口径（区分 failed files / failed tests / failed suites，并改用最终 commit 的全量或 CI 结果）。本测试者按要求未修改豁免记录。

## 5. 关键否定式断言抽查与实测数据

所有独立脚本已删除；完整关键指标留存如下（`[INDEP]` 行来自临时脚本写入 `/tmp/p0a-indep-final.txt`、`/tmp/p0a-t3.txt` 等）。

### 5.1 否定式断言抽查表

| 断言 | 独立验证 | 实测证据 |
|---|---|---|
| 无匹配不重写 | 已迁移日志 `redactMemoryPromptLogs` 二次调用；旧 registry + 无匹配日志首次迁移；Audit/Error 同 secret 重复 5 次 | `noop.repeat`：logFastMs `0.65ms`、`logWritesUnchanged=true`、`noMatchUnchanged=true`；audit 5 次 `1.39/0.94/0.91/0.93/1.0ms`、fullScans=0、vacuum=0、writes unchanged；errors 5 次 `0.17–0.85ms`、SQL=0、vacuum=0、writes unchanged；`migration.fastPath` mtime/inode/hash unchanged |
| 重复登记幂等（`registerSecretWithJournal` 不全段重写） | pending 期间同 key 调用 5 次；同 Key 稳态 store 入口；Audit/Error 同 key 注册 | `pendingIdempotent`：retryTimes `[1.75,1.99,1.31,1.63,1.85]ms`，marker/pending/journal/registry/segments 字节+inode 全部不变；`sameKey.steadyState` entryTimings logger `1.28ms`/audit `1.53ms`/errors `1.54ms`，active 前缀与 inode 不变、无 temp、无全表扫描/VACUUM |
| 换 key/换 owner 仍全量登记并清理旧明文 | 真实 stores + PlatformLlmController 换 Key、换 Owner、DPAPI 失败重试、登出 | `platform.rotation`：onSecret 1→2→3；DPAPI setCalls 2→4→6；Key1/Key2 raw 在 logs/audit/errors 无明文（`rawKey1Log:[]`、`rawKey2` 仅剩 sessions.db；chat `chatSafe:true`/`chatSafe2:true`，按设计 ChatSession 无 DB 回填、读路径实时脱敏）；DPAPI 失败重试 2→4→4，warn=1，最终 KEY/OWNER 正确；logout 后 KEY/OWNER 均清除 |
| 登记文件/journal/sidecar 损坏 fail-closed 不输出明文（非纯数字 secret） | 字母-only secret `AlphaBravoCharlieDeltaEchoFoxtrotGolf`；registry 损坏/缺失；journal 损坏；sidecar 损坏；全副本损坏 pendingUnknown；未知残余+有效副本；non-digit confirm | `corruption.matrix`：registry 损坏抛错、缺失抛“隐私脱敏登记文件缺失”；`jReadSafe=true`、export/register/redactSession/recover 均 `PRIVACY_SCRUB_JOURNAL_CORRUPT`、journal 在 confirm 前仍为 `{broken`、confirm quarantine `recovery.json` 含 `lost_pending_patterns`+`lost_pending_sessions`、future 脱敏；`pPlaceholder.level=error` 且无 secret、`pLineDelta=1`、consoleEcho 无 secret、export/mutation `PRIVACY_PENDING_UNKNOWN`、pending 文件不删、confirm 后 `corruptRecovery=true` 且 future 脱敏；Error list/listPage/listReadOnly/upsert/recordError 全部 `PRIVACY_PENDING_UNKNOWN`、DB bytes 不变、journal 保留、recordErrorSafe 无 secret、confirm 后已知 secret 清洗且 future 脱敏；Audit query/append/exportJsonl/archive/recover 全部 `PRIVACY_PENDING_UNKNOWN`、文件保留、confirm 后已知 pending secret 清洗/future 脱敏；sidecar 探针（`/tmp/p0a-sidecar.json`）：`logSafe:true`、`exportErr/regErr=PRIVACY_SCRUB_JOURNAL_CORRUPT`、`preserved:true`、`corruptDirs:[".corrupt-..."]`、`futureSafe:true`、`errReadSafe/errAppendSafe/errFutureSafe:true`、`errRecover=JOURNAL_CORRUPT` |
| 后台只清洗冻结段不改 active | pending 期间向新 active 追加行，flush 前后比对 active inode/bytes；pruneToCap 在 pending 期间不删 | `segments.pendingSoftCap`：active inode/bytes/hash 完全一致；`segmentsAfterPendingPruneAttempt=7`（不删）；frozen old active 含待清洗明文，flush 后 5 段且 raw 无 secret |
| export 段数上限 ≤5 / 覆盖全部保留段 | 正常超阈值 rotation 裁剪 + 5 段导出顺序 + 导出字节上限 | `segments.normalRotationExport`：segments=5（historical seq 3..6 + active 7，最旧 seq1/2 被裁）；`export.segmentOrder`：5 段导出输出 `ord-1..ord-4, ord-active` old→new；`export.byteCap`：limit 2048 → bytes 2015、12 行、`[export-truncated]`、无 `\uFFFD`、全部 JSON 合法 |
| 审计/错误库/会话读路径脱敏 | Audit raw row 直插后 query/export；Error raw row 直插后 list/listPage/listReadOnly + `messageTemplate` + `clearOne(redactedId)`；ChatSession 明文创建后 registerRedactions 读；privacyDelete | `readPath.sessionConcurrent`：auditQuery/auditExport 无 secret；error list/page/readOnly 无 secret、`templateMatches=true`、`cleared=true`、`rawStillThere=false`；chatList/chatGet 无 secret、`chatPersistError="injected chat registry failure"`、privacyDelete 后仅保留 `keep-session` 且输出无 secret；`readPath` 同时验证 sessionId 原始/脱敏形态都被删、malformed 行保留、并发 log/register 无明文无 temp |
| 审计回填不阻塞主线程/不 VACUUM | 29,738 行合成 audit（5 个非空文本列），事件循环 lag 采样 + 方法级 CPU 包裹 + `db.exec` VACUUM spy | `auditCoop.29738`：changed=5948、elapsed 4.28–7.64s、maxLag 26.67–59.99ms、方法级 CPU 最大：updateAuditColumnChunk 31–63ms / buildPlan 0–16ms / checkpoint 0ms / finalize 0–16ms（均 <100ms）；vacuumCalls=0；rawHits=[]；pending 清空、state generated=1、dbBytes 7,933,952 |
| 失败注入/liveSnapshot/state 失败/残留矩阵/并发 | Audit registry 失败；Logger registry 失败；Audit/Logger state 写失败；4 种完成残留；未知残余；并发 reg | `failure.registryStateGeneration`：audit persist 失败 pending=true、query/export 无 secret、g1=1→g2=2；std/state 失败 error `隐私脱敏挂起文件不安全`、pending sidecar/marker 保留、query 无 secret、清除后 rawHits=[]；Logger registry 失败 freezeCount=0/active 未冻结、重试完成 rawSecret=false/stateGen=1；Logger state 失败 pending 保留、移除障碍后 pendingAfter=false/rawSecret=false；residual 4 组 errors=0/pendingLeft=false/leaked=false/lineKept=true；unknown residual 旧 state → `PRIVACY_PENDING_UNKNOWN` 且文件未删 |

### 5.2 关键性能/规模指标（原始 `[INDEP]` 摘要）

- `sameKey.firstRefresh`: `{firstMs:58.09, logLines:3517, logBytes:743302, auditRows:29738, errorRows:1000, dpapiSets:2, onSecretCalls:1, pendingAfterFirst:{logger:true,audit:true,errors:false}}`
- `sameKey.pendingRefresh`: `{secondMs:2.83, recoverCallsAfterSecond:1, registerFailedWarnCount:0, onSecretCalls:1, dpapiSets:2}`
- `sameKey.steadyState`: `{refreshTimingsMs:[7.29,2.04,1.91,2.23,1.79,2.14,2.37,2.79], maxRefreshMs:7.29, hasPendingMaxMs:{logger:0.43,audit:1.22,errors:0.18}, entryTimingsMs:{logger:1.28,audit:1.53,errors:1.54}, activePrefixPreserved:true, appendedLines:8, appendedMsgs:["platform_llm_config_loaded"], historicalUnchanged:true, tempFiles:[], auditFullTableSql:0, auditVacuumSql:0, errorSqlStatements:0, auditBytesUnchanged:true, errorsBytesUnchanged:true, logSegmentCount:2, dpapiSets:2}`
- `newSecret.743k`（隔离 3 次范围）：sync **59.74–81.36ms**（CPU 48–78ms）、backgroundTotal **1.43–1.69s**（另一次合并运行 1.22s）、outputPreservesSecret 整段校验 **215.3–427.2ms**（FAIL）；`newSecret.8MBsync`: 8,388,830 B，sync **44.32–84.67ms**（CPU 30–79ms）；`pendingIdempotent`: retry 1.31–4.17ms 且所有文件/段不变
- `migration.fastPath`：migrate **1.23–1.82s**（CPU 1.02–1.45s）<2s；fast **2.56–4.03ms** / reboot **2.56–4.03ms** <50ms，mtime/inode/hash unchanged
- `segments.pendingSoftCap`：`{initialSegments:6, pendingSegments:7, segmentsAfterPendingPruneAttempt:7, pendingFreezeCount:2, activeInodeUnchangedDuringBackground:true, activeBytesUnchangedDuringBackground:true, segmentsAfter:5, rawContainsSecret:false, checkpointCount:7, currentSegmentNames:["sparkii.log.3..6","sparkii.log.jsonl"]}`（checkpointMismatch 见 §3.3）
- `export.byteCap`：limit 2048 → 2015 B / 12 lines / `[export-truncated]` / UTF-8 完整；`export.segmentOrder`：5 段 `ord-1..ord-4, ord-active`；`legacySix:{before:6, afterStartupPromptCleanup:6}`
- `auditCoop.29738`：rows 29,738、changed 5,948、elapsed 4.28–7.64s、maxLag 26.67–59.99ms、phaseMaxCpu `{updateAuditColumnChunk:31–63, checkpointAfterCooperative:0, buildRegistrationPlan:0–16, completePlanFinalize:0–16}`ms、vacuumCalls 0、rawHits `[]`、pending false、completedGeneration 1
- `periodic.refresh`：scheduledDelayMs 300000、cycles 20、maxRefreshWindowMs **9.78ms**、maxLagMs **16.38ms**、configLoadedLogs 21、historicalUnchanged true
- 热启动：真实 log 754,071 B 副本 + 小 DB/settings/registries（15MB），Electron 窗口可见 `MainWindowTitle=Sparkii` **4,047ms / 4,143ms / 4,986ms**；仅杀自己 PID 树，仅删自己临时目录；真实数据/runtime 只读。

### 5.3 额外探针

- `outputPreservesSecret` 743KB 实测：预热后 `207.71ms / 257.03ms`；单批 200 行 `redactLine` 19–60ms；`parseAll` 4.33ms。
- sidecar 损坏探针（非纯数字 secret）：Logger/Error 读安全、写/导出/恢复阻断 `JOURNAL_CORRUPT`、损坏 sidecar 保留至 confirm、confirm 后 future 安全。
- 完成残留 4 种 subset（pending+marker+journal / pending+journal / journal+marker / marker）均无 error、无 pendingLeft、无泄漏、保留新行；未知可解析/不可解析残余 + 旧 state 均转 pendingUnknown 且不删文件。

## 6. 工作树与提交

- 临时验证脚本：`apps/desktop/test/__p0a_indep_perf.test.ts`、`__p0a_indep_neg.test.ts`、`__p0a_probe.test.ts`、`__p0a_probe2.test.ts`、`__p0a_sidecar_probe.test.ts` 均在测试后删除。
- 被 build 触发的无关变动（`apps/desktop/native/windows-sandbox/bin/*.exe`、`apps/desktop/src/platform/agent-surface-bindings.ts`）已还原；未修改任何产品代码或既有测试；未修改豁免记录。
- 本报告新增文件：`docs/design/performance/2026-12-30-p0a-test-report.md`（本地 commit，不 push/PR）。
- 报告 commit：见 `git log -1 -- docs/design/performance/2026-12-30-p0a-test-report.md`（提交信息 `docs(perf): add P0-A independent test report`）。
