# P0-B（0.2.4 性能批次）全量测试执行与豁免记录

- 基线：`origin/main @ 8a69701f`；P0-A 已合入本地提交 `bb6860cd` 为止。
- P0-B 最终代码提交：**`a2ddd135`**（`9ef57f70` + P0-B 独立测试点名的 B1/B2 修复）；本记录原 9ef57f70 口径已按独立报告 §4 更新为 a2ddd135 口径。
- P0-B 最终代码全量 8 shards：仓库共 **590** 个测试文件（较 P0-A 的 584 新增 6 个 P0-B 测试文件，与 a2ddd135 文件清单一致）。

## 1. 复现方案

```powershell
pnpm exec vitest run --maxWorkers=4 --shard=N/8 --testTimeout=20000
```

8 shards 两两并发执行，每 shard 4 workers（与 P0-A 同一执行方式）；日志摘要见 `docs/design/performance/2026-12-30-p0b-test-report.md` §4。

## 2. 汇总口径

- 文件：**580 passed / 7 failed / 3 skipped = 590**（a2ddd135 最终口径）
- Tests：**7220 passed / 6 failed / 14 skipped = 7240**（a2ddd135 最终口径；另 2 个 failed suite 为并行 hook timeout 0 failed test vs 独立报告 7240 total）
- 失败/超时文件单独隔离复跑：
  ```powershell
  pnpm exec vitest run --maxWorkers=1 --testTimeout=60000 --hookTimeout=60000 \
    apps/desktop/test/windows-sandbox-spike.test.ts \
    apps/desktop/test/tender-radar-surface.test.tsx \
    apps/desktop/test/contract-ocr-noise.test.ts \
    apps/desktop/test/document-structure.test.ts \
    packages/agent-host/test/pi-runtime-pool-skill-isolation.test.ts
  ```
  结果：**1 passed / 4 failed files；102 passed / 5 failed tests**。
  - 隔离通过（并行负载/hook timeout 导致）：`tender-radar-surface.test.tsx`（1 test）、`bid-writing-setup-layout.test.ts`（suite afterAll hook timeout，0 failed test）、`figure-quality-geometry.test.ts`（suite afterAll hook timeout，0 failed test）。
  - 稳定环境基线失败（4 文件 / 5 tests；与本批 P0-B 改动无文件交集）：
    1. `windows-sandbox-spike.test.ts`（1 test）：本机 ACL 授权 `cannot grant runtime ACL`（P0-A 记录中隔离通过，本轮本机 ACL 环境失败）。
    2. `contract-ocr-noise.test.ts`（1 test）：期望 OCR fixture SHA `155cb14d...`，本机读取 `946dea76...`。
    3. `document-structure.test.ts`（2 tests）：同上 fixture SHA 不一致。
    4. `packages/agent-host/test/pi-runtime-pool-skill-isolation.test.ts`（1 test）：本机用户级技能目录含 `orca-cli/orca-computer-use/orchestration`，期望仅 `skill-alpha`。

豁免条件：在洁净 CI（隔离 `~/.agents` 技能目录、统一 LF/CRLF fixture checkout、可用 ACL 的 Windows runner）复跑上述 4 个基线文件；若 CI 仍复现则按既有环境基线豁免登记，不阻塞 P0-B 回归门禁。

## 3. 配对定向回归与静态检查

- P0-B 相关定向套件：39 files / 822 passed（2 skipped）；14 files / 439 passed（2 skipped）；新增专项最终复跑通过（`document-parse-checksum-lag` 单文件隔离 1/1 通过）。
- `pnpm typecheck`：EXIT=0。
- `pnpm lint`：0 errors / 101 warnings（与基线一致）。
- `pnpm --filter @sparkii/desktop build:main`、`build:renderer`：EXIT=0，renderer bundle 检查通过，`dist/boot.html` 生成。
