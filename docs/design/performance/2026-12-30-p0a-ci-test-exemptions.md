# P0-A（0.2.4 性能批次）全量测试执行与豁免记录

- 基线：`origin/main @ 8a69701f`
- P0-A 提交历史：`c3455416` → `7c144f8b` → `1b7edb3f` → **`61fd571b`（本轮最终代码提交，独立测试 FAIL 项修复后）**
- 本记录随后单独提交（文档更新不影响被测代码）。

## 1. 复现方案（最终代码 `61fd571b`）

仓库 `pnpm test`（`vitest run`）共 584 个测试文件。默认全并行在 Windows 本机因 16 worker 争用/内存压力出现 OOM 与 5s 超时，因此采用 8 shards（每 shard 73 文件），每个 shard 4 workers、两两并发、放宽并行超时：

```powershell
# batch1: shards 1,2；batch2: shards 3,4；batch3: shards 5,6；batch4: shards 7,8
pnpm exec vitest run --maxWorkers=4 --shard=N/8 --testTimeout=20000
```

实测每 shard 约 4–6 分钟；8 个 shard 全部实际执行完毕（无未跑文件）。

## 2. 最终全量结果（代码提交 `61fd571b`）

| shard | exit | 文件数（pass/fail/skip） | Tests（pass/fail/skip） |
|---|---|---|---|
| 1 | 0 | 73 / 0 / 0 | 1084 / 0 / 1 (1085) |
| 2 | 1 | 72 / 1 / 0 | 867 / 1 / 0 (868) |
| 3 | 1 | 69 / 2 / 2 | 853 / 1 / 14 (868) |
| 4 | 0 | 73 / 0 / 0 | 903 / 0 / 0 (903) |
| 5 | 0 | 73 / 0 / 0 | 746 / 0 / 3 (749) |
| 6 | 1 | 71 / 1 / 1 | 850 / 1 / 4 (855) |
| 7 | 1 | 71 / 2 / 0 | 985 / 3 / 0 (988) |
| 8 | 0 | 73 / 0 / 0 | 879 / 0 / 0 (879) |
| **合计** | | **575 / 6 / 3 文件 = 584** | **7167 passed / 6 failed tests / 22 skipped tests（总计 7195 tests）+ 1 个 failed suite（hook timeout，其 8 个 tests 在 Vitest 汇总中记为 skipped）** |

口径说明（修正旧记录 11-vs-12 混淆）：
- **failed files = 6**：`windows-sandbox-spike.test.ts`、`contract-golden.test.ts`、`tender-radar-surface.test.tsx`、`contract-ocr-noise.test.ts`、`document-structure.test.ts`、`pi-runtime-pool-skill-isolation.test.ts`。
- **failed test cases = 6**：上述文件中的 1+0+1+1+2+1；`contract-golden.test.ts` 为 **failed suite（afterAll hook timeout）**，其 8 个用例被记为 skipped，不计入 failed test cases。
- **skipped = 22**：其中 8 个为 `contract-golden` 因 hook timeout 记为 skipped，其余 14 个为仓库既有条件跳过（见各 shard 日志）。

## 3. 6 个失败文件隔离复跑

命令：
```powershell
pnpm exec vitest run --maxWorkers=1 --testTimeout=60000 --hookTimeout=60000 \
  apps/desktop/test/windows-sandbox-spike.test.ts \
  apps/desktop/test/contract-golden.test.ts \
  apps/desktop/test/tender-radar-surface.test.tsx \
  apps/desktop/test/contract-ocr-noise.test.ts \
  apps/desktop/test/document-structure.test.ts \
  packages/agent-host/test/pi-runtime-pool-skill-isolation.test.ts
```

结果：**3 files passed / 3 files failed；111 passed / 4 failed**。

- 并行负载导致的 3 个文件隔离后**通过**：
  1. `windows-sandbox-spike.test.ts`（并行 ACL 竞争；隔离通过）
  2. `contract-golden.test.ts`（并行 afterAll hook timeout；隔离通过）
  3. `tender-radar-surface.test.tsx`（并行 UI 等待超时；隔离通过）
- 稳定复现的 3 个文件 / 4 个 failed tests 均为**环境基线失败**，与本批 P0-A 代码无交集（`git diff --name-only 8a69701f..61fd571b` 不包含这些测试或其产品依赖）：
  1. `packages/agent-host/test/pi-runtime-pool-skill-isolation.test.ts`（1 test）：本机用户级技能目录含 `orca-cli/orca-computer-use/orchestration`，期望仅 `skill-alpha`。
  2. `apps/desktop/test/contract-ocr-noise.test.ts`（1 test）：期望 OCR fixture SHA `155cb14d...`，本机读取 `946dea76...`。
  3. `apps/desktop/test/document-structure.test.ts`（2 tests）：同上 fixture SHA 不一致。

豁免条件：在洁净 CI（隔离 `~/.agents` 技能目录、统一 LF/CRLF fixture checkout）复跑上述 3 个基线文件；若 CI 仍复现则作为既有环境基线豁免登记，不阻塞 P0-A 回归门禁。

## 4. P0-A 定向回归与确定性去抖

- 定向套件：22 个文件（审核列出的 18 个 + 平台/调度/审计补充）在最终代码上 **22 passed (22 files) / 291 passed (291 tests)**（`--maxWorkers=4 --testTimeout=15000`）。
- 性能/并发断言已避免并行 wall-clock 抖动：
  - `logger-journal.test.ts` 迁移/快路径用 CPU 时间 + mtime/inode/hash 断言；743KB 后台 scrub 改为按 100 行分块调用 `outputPreservesSecret`，测试断言单次校验文本 <100KB 且单次 CPU <100ms；并新增遗留 6 段启动裁剪 + logCheckpoints 与剩余段一致断言。
  - `scrub-journal-recovery.test.ts` 29,738 行协作回填用单 chunk CPU 时间上限 + `vacuumCalls===0` + raw db/wal 无明文；独立隔离基准仍满足 event-loop lag <100ms 与总耗时约 1.65s。
- `typecheck`（approval+desktop）、`lint`（0 errors / 101 既有 warnings）、`build:main` 均在最终代码上通过；构建触发的 native exe 改动已还原。
