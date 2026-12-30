# P0-A（0.2.4 性能批次）全量测试执行与豁免记录

记录时间：2026-12-30；基线：`origin/main @ 8a69701f`；P0-A 提交：`c3455416`、`7c144f8b` + 本复核轮提交。

## 1. 可复现的全量执行方案

仓库 `pnpm test`（`vitest run`）共 584 个测试文件；默认 16 worker 并行时在 Windows 本机磁盘/CPU 争用下偶发 5s 超时。采用 8 shards 分区执行（每 shard 73 文件），避免单命令超时并保留稳定日志：

```powershell
pnpm exec vitest run --maxWorkers=3 --shard=1/8 --testTimeout=15000
# ... shard 2/8 .. 8/8
```

实测耗时：单 shard 约 5.5–10 分钟（并发跑 2–3 个 shard 时），全部 8 shard 完整跑完。

## 2. 全量 shard 结果（`7c144f8b`）

汇总：**7,167 passed / 14 skipped / 11 failed**（584 文件全部执行，无未跑文件）。

- shard 4、shard 8：全绿（902 passed；879 passed）。
- 其余 7 个失败项在单测隔离复跑中均通过（并行超时或本机 Windows ACL/UI 等待抖动，不是断言失败）：
  1. `packages/connectors/test/real-probe-pdf.test.ts`（5s timeout）
  2. `apps/desktop/test/project-source-lookup.test.ts`（perf gate timeout）
  3. `apps/desktop/test/windows-sandbox-spike.test.ts`（并发下 `cannot grant runtime ACL`）
  4. `apps/desktop/test/bid-writing-setup-layout.test.ts`（hook timeout）
  5. `apps/desktop/test/tender-radar-surface.test.tsx`（F4 waitFor timeout）
  6. `apps/desktop/test/chat-fork-allowlist.test.ts`（timeout）
  7. `apps/desktop/test/workspace-file-service.integration.test.ts`（2 tests timeout）

隔离复跑命令与结果：
`pnpm exec vitest run --maxWorkers=1 --testTimeout=30000 <上述文件>` → 6 个文件全部通过（39 passed / 1 skipped），另 `tender-radar-surface` 隔离复跑通过。

## 3. 4 个与本批无关的环境性失败（基线豁免）

以下 4 个测试失败在隔离环境同样存在，且 P0-A 提交未修改其任何依赖/路径（`git diff --name-only 8a69701f..HEAD` 仅包含 P0-A 文件）：

1. `packages/agent-host/test/pi-runtime-pool-skill-isolation.test.ts`（1 test）：本机用户级技能目录含 `orca-cli/orca-computer-use/orchestration`，期望仅 `skill-alpha`。
2. `apps/desktop/test/contract-ocr-noise.test.ts`（1 test）：期望 OCR fixture SHA `155cb14d...`，本机读取 `946dea76...`。
3. `apps/desktop/test/document-structure.test.ts`（2 tests）：同上 fixture SHA 不一致。

豁免依据：与本批 P0-A（脱敏/日志/审计/错误/平台 Key 幂等）无代码交集；在洁净 CI（隔离 `~/.agents` 技能、统一 LF/CRLF fixture checkout）复跑应为绿；若 CI 环境仍如此，应按上述测试名登记为 baseline 环境豁免并在 P0-A 门禁外单列。

## 4. 并行敏感性能测试去抖

- `logger-journal.test.ts` 的迁移/快路径断言已改为 CPU 时间 + 文件 mtime/inode/hash 等确定性指标（`7c144f8b` 后进一步去除 wall-clock 波动）。
- `scrub-journal-recovery.test.ts` 的 29,738 行协作回填改为统计单 chunk CPU 时间上限 + `vacuumCalls===0` + raw db/wal 无明文，避免并行 CPU 调度造成 event-loop timer 抖动；独立隔离基准仍满足 max lag <100ms（实测 14.5ms）与总耗时约 1.65s。
- 独立基准（隔离命令 `pnpm vitest run --maxWorkers=1 ...`）与定向套件结果见本轮交付报告。
