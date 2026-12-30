# P0-A 独立测试复测报告 r2（2026-12-30）

- 测试者：独立测试 agent（非实施者；未修改任何产品代码或既有测试）
- 被测仓库/分支：`SparkiiDesktop-Pi` / `YueDJ/perf-audit-024`
- 被测提交：**`61fd571b`**（FAIL 项修复：代码+测试）+ **`f377787c`**（豁免文档），基线 `8a69701f`；未 push/PR
- 复核对象：`docs/design/performance/2026-12-30-p0a-test-report.md` 中报告的 4 项 FAIL/偏差
- 复测环境：Windows，Node `v26.14.0`，pnpm `9.15.9`，vitest `4.1.11`
- 复测方式：独立临时 vitest 脚本（隔离 `os.tmpdir()`，验证后删除）+ 31 个 P0-A 相关既有/新增测试文件 + typecheck/lint/build:main
- **最终结论：PASS**（原 4 项 FAIL/偏差全部闭合；未发现新的阻塞项）。

## 1. 原 FAIL 项闭合结论

| # | 原报告问题 | 修复实现核对（只读） | 独立复测结果 | 判定 |
|---|---|---|---|---|
| 1 | 后台 scrub 在发布 temp 前对整段 743KB 输出同步 `outputPreservesSecret`，单块 215–427ms >100ms | `logger.ts:1174-1196`：100 行/批，先对 `verifyTail + batchStream` 做校验再 append；`verifyTailLength=max(pattern.length)` 保留跨批尾；删除完成后整段 `readFileAsync(temp)` 校验（`logger.ts:1235` 处已移除） | 743,514 B / 3,518 行日志，2 次隔离实测：verify 调用 36 次/次（100 行/批），单次最大 **wall 13.09–21.21ms / CPU 30–47ms**，单次校验文本最大 **21,240 B**（<100KB）；后台总耗时 **1.10–1.61s**（<2s），CPU 1.20–1.70s；timer maxLag 49–78ms；sync 登记/冻结 15.6–68.0ms（<100ms）；结束后 pending=false、rawHits=[]、段数 2。另用强制跳过逐行脱敏的跨批尾探针（200 行、`AAA\nBBB` 跨第 100/101 行 batch 边界）验证：`hasVerifyFailure=true`、temp 文件 0、state 不存在、pending 保留、原始段内容保留在历史段（fail-closed 不发布） | **PASS** |
| 2 | 遗留 6 段且无 pending 时启动/`redactMemoryPromptLogs()` 不裁剪，正常路径总段数 >5；普通 pending 完成路径 `logCheckpoints` 含已裁剪段 key | `logger.ts:585-596`：`finalizeGeneration` 先 `pruneToCap()`，有删除时重写 state/checkpoints；`logger.ts:691-713` `pruneToCap()` 返回删除数；`logger.ts:1023-1046` `redactMemoryPromptLogs` 启动/无 prompt 路径超 5 段先 prune 再写 state/checkpoints；`logger.ts:1298-1320` prompt-only/遗留分支无 `mutated` 也按段数裁剪并写 state；`flushPendingScrub` 会先执行已调度 cleanup（`logger.ts:1389-1395`） | 4 种独立场景全部通过：`direct`（5 历史+active=6 → `redactMemoryPromptLogs` 后 **5 段**，state 存在、completedGeneration=0、checkpoint keys 与当前 5 段完全一致、active 字节 41→41 不变）；`scheduled`（`scheduleMemoryPromptLogCleanup` + `flushPendingScrub` 后 **6→5**、checkpoints 一致、active 不变）；`pending5hist`（6 段 + 新 secret → 冻结 7 →完成裁剪 **5 段**，completedGeneration=1，checkpoints 为 `sparkii.log.3..6`+active，不含被裁 1/2，secret 清除）；`pending4hist`（5 段 → 冻结 6 → 裁剪 **5 段**，checkpoints 一致、secret 清除）；全部 pending=false | **PASS** |
| 3 | `AuditStore.exportJsonl()` 在 `needsPrivacyMigration` 未阻断（§3.0 要求 `PRIVACY_MIGRATION_PENDING`） | `packages/approval/src/audit.ts:1239-1244`：`(needsMigration \|\| registryHasPatterns && !completionMarkerMatches) && !pending` 时抛带 code `PRIVACY_MIGRATION_PENDING` 错误；保留有效 pending 时经 liveSnapshot 脱敏导出（负向 #7） | 独立场景结果：旧 registry（有 patterns、无 state）+ 库内明文行：`query` 无 secret；`exportJsonl` 抛 `PRIVACY_MIGRATION_PENDING: 审计隐私迁移尚未完成，导出已阻断`（code=`PRIVACY_MIGRATION_PENDING`）；`archive` 同样抛 `PRIVACY_MIGRATION_PENDING`；`recoverPendingScrub` 后 `exportJsonl` 成功、无 secret、含 `[已删除]`、raw 文件无 secret。有效 pending（registry 写入注入失败）期间 `exportJsonl` 成功且无 secret（含 marker），重试完成后仍无 secret/state 写入。journal 损坏时仍抛 `PRIVACY_SCRUB_JOURNAL_CORRUPT` | **PASS** |
| 4 | 豁免记录 11-vs-12 计数口径不一致，且全量结果对应旧提交 | `docs/design/performance/2026-12-30-p0a-ci-test-exemptions.md` 更新为最终代码 `61fd571b` 的 8 shard 明细与文件/用例/suite 三类口径 | 文档算术核对自洽：8 shard 合计 **7,167 passed / 6 failed tests / 22 skipped（总计 7,195 tests）+ 1 个 failed suite（`contract-golden` afterAll hook timeout，其 8 个 tests 记 skipped）**；文件 **575 passed / 6 failed / 3 skipped = 584**；6 个失败文件中 3 个并行/ACL/hook 隔离复跑通过，剩余 3 个环境基线文件/4 tests（`pi-runtime-pool-skill-isolation` 1、`contract-ocr-noise` 1、`document-structure` 2）与本批无代码交集。口径已区分 failed files / failed test cases / failed suites，旧 11-vs-12 混淆已消除。本轮未重跑 8 shard 全量（定向 31 文件结果见 §3） | **PASS（文档口径闭合；全量数字来自实施者 61fd571b shard 记录，算术已核）** |

## 2. 相关否定式断言与边界抽查（独立脚本）

- **后台诊断/安全**：跨批尾探针证明 `verifyTail` 能把跨 100 行 batch 边界的多行 secret 检出并拒绝发布 temp（见 §1 行 1）；正常路径 36 次分块校验后原始段清洗完成、raw 无 secret、pending/journal/state 清空。
- **无匹配不重写 / 幂等 / 同 Key 稳态**：本轮代码仅改 Logger 后台校验/裁剪/调度 flush 与 Audit export 门禁，相关既有测试全部通过（见 §3）：`logger-journal.test.ts`（含新增 743KB 分块校验、遗留 6 段 prune+checkpoint 用例）、`scrub-journal-recovery.test.ts`（新增 needsMigration exportJsonl 阻断/恢复后放行）、`privacy-redactions.test.ts`、`logger.test.ts`、`error-store-redaction.test.ts`、`on-secret-idempotency.test.ts`、`memory-r8-regression.test.ts`、`restore/memory-audit`、`audit*`、平台/IPC 套件。
- **有效 pending 下脱敏导出不回退**：`auditExportGate` 确认 registry 持久化失败产生有效 pending 时 `exportJsonl` 不阻断且输出脱敏（负向断言 #7），同时 `pendingUnknown`/`journalCorrupt` 仍阻断。
- **裁剪后 checkpoint 一致性**：`direct`/`scheduled`/`pending5hist`/`pending4hist` 四种模式 `Object.keys(logCheckpoints).sort() === listLogFiles().map(basename).sort()` 全部严格相等。
- **未改动路径**：本次修复未触碰隐私核心、平台 Key 幂等、错误库与 ChatSession 读写逻辑；原报告已通过的幂等/损坏矩阵/热启动等门槛保持有效（热启动本轮未重测）。

## 3. 定向回归、静态检查与构建

### 3.1 静态检查 / 构建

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
EXIT=0      # 与基线相同的 101 个既有 warning；P0-A 改动文件 0 error

$ pnpm --filter @sparkii/desktop build:main
bundled dist-electron/main/index.js
bundled dist-electron/preload/index.cjs
bundled dist-electron/pi-runtime/utility-entry.js
bundled dist-electron/pi-runtime/fork-entry.js
EXIT=0
```

注：`build:main` 的 prebuild 重编并改动了 tracked 的 `apps/desktop/native/windows-sandbox/bin/*.exe`；验证后已 `git checkout --` 还原，工作树未保留任何非报告改动。

### 3.2 P0-A 定向回归（31 files）

命令：`pnpm exec vitest run --maxWorkers=2 --testTimeout=30000 <31 个 P0-A 相关文件>`（文件集合同原报告 §4.2：approval redaction/audit×5、knowledge-redaction、privacy-redactions、logger、logger-journal、error-store×3、chat-session-store、session-errors-scrub、on-secret-idempotency、scrub-journal-recovery、privacy-recovery-schedule、memory-r8/memory-audit/memory-service、platform-llm×3、platform-session、settings-platform-llm、ipc、audit-query/export/p1-acceptance、approval-p2-acceptance、tender-radar-chat-privacy-wiring）。

- 并行首轮：**30 files passed / 1 file failed，707 passed / 1 failed（708 tests）**。
  - 唯一失败：`apps/desktop/test/logger-journal.test.ts:85` 的既有 CPU 时间断言 `(cpuUsed.user+cpuUsed.system)/1000 <100` 在并行负载下测得 **125ms**（`registerSecretWithJournal` 极小日志同步段）。
  - 立即隔离复跑：`pnpm exec vitest run --maxWorkers=1 --testTimeout=60000 apps/desktop/test/logger-journal.test.ts` → **26 passed (26)**（包含新增的 743KB 分块校验用例与遗留 6 段/checkpoint 用例）。
  - 独立脚本隔离实测同步登记/冻结：**15.62ms / 66.21ms**（另原报告隔离 59.7–81.4ms，均 <100ms）；判断为并行下 `process.cpuUsage`/调度抖动，不是 P0-A 功能回归。
- 汇总：**31 个文件 / 708 个测试全部通过**（30 文件首轮通过 + `logger-journal` 隔离 26/26 通过）；P0-A 相关测试无跳过、无放宽断言。
- 新增修复回归测试本身均通过：`logger-journal.test.ts` 新增 “background scrub verifies output in bounded chunks” 与 “prunes legacy 6 segments on startup cleanup” 在隔离复跑中通过；`scrub-journal-recovery.test.ts` 新增 `exportJsonl` needsMigration 阻断/恢复后放行断言在首轮通过。

## 4. 复测原始指标摘录

独立脚本 `apps/desktop/test/__p0a_r2_verify.test.ts`（验证后已删除）：

```text
[R2] bgChunked [
 {"run":0,"logBytes":743514,"lines":3518,"regOk":true,"syncMs":15.62,"verifyCalls":36,"maxVerifyWallMs":21.21,"maxVerifyCpuMs":47,"maxVerifyBytes":21240,"backgroundTotalMs":1098.94,"backgroundCpuMs":1280,"maxLagMs":66.9,"pendingAfter":false,"rawHits":[],"segments":2},
 {"run":1,"logBytes":743514,"lines":3518,"regOk":true,"syncMs":66.21,"verifyCalls":36,"maxVerifyWallMs":13.73,"maxVerifyCpuMs":32,"maxVerifyBytes":21240,"backgroundTotalMs":1170.26,"backgroundCpuMs":1204,"maxLagMs":53.74,"pendingAfter":false,"rawHits":[],"segments":2}
]
[R2] tailBoundary {"regOk":true,"errors":9,"hasVerifyFailure":true,"pendingStill":true,"originalPreservedInSegment":true,"tempFiles":[],"stateExists":false}
[R2] legacyPruneCheckpoints [
 {"mode":"direct","before":6,"after":5,"stateExists":true,"completedGeneration":0,"checkpointsMatch":true,"activeUnchanged":true,"pending":false},
 {"mode":"scheduled","before":6,"after":5,"stateExists":true,"completedGeneration":0,"checkpointsMatch":true,"activeUnchanged":true,"pending":false},
 {"mode":"pending5hist","before":6,"after":5,"stateExists":true,"completedGeneration":1,"checkpointsMatch":true,"secretGone":true,"pending":false},
 {"mode":"pending4hist","before":5,"after":5,"stateExists":true,"completedGeneration":1,"checkpointsMatch":true,"secretGone":true,"pending":false}
]
[R2] auditExportGate {
 "queryBeforeHasSecret":false,
 "exportBefore":{"threw":true,"message":"PRIVACY_MIGRATION_PENDING: 审计隐私迁移尚未完成，导出已阻断","code":"PRIVACY_MIGRATION_PENDING"},
 "archiveBefore":{"threw":true,"message":"审计隐私迁移或回填未完成，归档已阻断","code":"PRIVACY_MIGRATION_PENDING"},
 "exportAfter":{"threw":false,"hasSecret":false,"hasMarker":true},
 "rawAfter":[],
 "pending":{"persistThrew":true,"pendingExport":{"threw":false,"hasSecret":false,"hasMarker":true},"settledExport":{"threw":false,"hasSecret":false},"pendingStateExists":true},
 "corruptExport":{"threw":true,"message":"PRIVACY_SCRUB_JOURNAL_CORRUPT: 隐私脱敏挂起副本损坏"}
}
```

（`R2` 指标同时记录于 `/tmp/p0a-r2-metrics.txt`；`tailBoundary` 中 errors=9 是 `flushPendingScrub` 8 次重试 + 初始失败均按 fail-closed 保留 pending，属预期。）

## 5. 结论与后续

- **P0-A 源码级验收最终结论：PASS**。原 4 项 FAIL/偏差均在 `61fd571b`/`f377787c` 中闭合：后台 scrub 单次校验块已降至 13–21ms wall / 32–47ms CPU（含跨批尾 fail-closed 探针通过）；遗留 6 段启动/调度清理与普通 pending 完成后均裁剪到 ≤5 且 `logCheckpoints` 与剩余段严格一致；`AuditStore.exportJsonl` 在 `needsPrivacyMigration` 抛 `PRIVACY_MIGRATION_PENDING` 且保留有效 pending 脱敏导出；豁免文档计数口径已自洽。
- 回归/静态检查：typecheck、lint（0 errors/101 既有 warnings）、build:main 通过；P0-A 定向 31 文件 / 708 tests 全部通过（30 文件并行首轮 + `logger-journal` 隔离 26/26；唯一并行失败为既有 CPU 时间断言在负载下抖动到 125ms，隔离及独立实测均 <100ms）。
- 残留事项（非阻塞）：全量 8 shard 的最终数字采用实施者 `61fd571b` 记录（本轮未重跑全量，已核对其表格算术与 584 文件/575+6+3 分类自洽）；洁净 CI 仍应按豁免记录条件复跑 3 个环境基线文件（`pi-runtime-pool-skill-isolation`、`contract-ocr-noise`、`document-structure`）。
- 本报告新增文件：`docs/design/performance/2026-12-30-p0a-test-report-r2.md`（本地 commit，不 push/PR）；临时验证脚本已删除，未修改产品代码/既有测试/豁免记录。
- 报告 commit：见 `git log -1 -- docs/design/performance/2026-12-30-p0a-test-report-r2.md`（提交信息 `docs(perf): add P0-A independent retest report r2`）。
