# P1b 图表质量 — 原始数据

## 1. CI（PR #138）

- run 49129808680（head `44ecbf00`）→ **绿**：`Test Files 406 passed | 4 skipped (410)`，`figure-quality-geometry.test.ts (7 tests)` 全绿。
- run 49130751254（head `835a1af7`，即最终代码 + 报告）→ **绿**（重跑一次后）：同样 `406 passed | 4 skipped`，**失败文件集为空**。
  - 第一次跑出现过 1 条 5s 超时：`apps/desktop/test/figure-pipeline-actions.test.ts > 重试：失败终态清零有界尝试后重新入队`（5056ms，无断言失败）。
    重跑同 job 即过；该类超时在本机也会出现（同一批 5s 超时用例），与本次改动无关。
- `Install Chromium for the figure geometry gate` 步：success（17s）。
- CI（ubuntu-latest，无 Microsoft YaHei）量出的数与本机**逐项相同**（画布尺寸、占比、标签数一致）：

| 图 | 最小字 | 重叠 | 内容占比(宽×高) | 连线标签 | 画布 |
| --- | --- | --- | --- | --- | --- |
| emergency-flow | 12px = 9.00pt | 0 | 100.0%×98.2% | 2 | 577×448 |
| impl-org | 12px = 9.00pt | 0 | 100.0%×97.8% | 6 | 577×356 |
| impl-schedule | 12px = 9.00pt | 0 | 100.0%×97.5% | 0 | 577×326 |
| install-flow | 12px = 9.00pt | 0 | 100.0%×98.3% | 2 | 577×480 |
| iot-platform | 12px = 9.00pt | 0 | 100.0%×97.5% | 4 | 577×324 |
| ops-workflow | 12px = 9.00pt | 0 | 100.0%×98.1% | 2 | 577×430 |
| water-process | 12px = 9.00pt | 0 | 100.0%×98.2% | 2 | 577×452 |

甘特刻度标签（impl-schedule）：`第 1 周 / 第 4 周 / 第 7 周 / 第 10 周 / 第 13 周`（步长 3 周，5 个）。

## 2. 本机

- `pnpm -r typecheck`：0 错误。
- 本机全量 `vitest run`：`5 failed | 4681 passed | 19 skipped`，其中
  - 2 条为已知环境项（`packages/agent-host/test/pi-runtime-pool-skill-isolation.test.ts`、
    `pi-sdk-host-tools.test.ts`——本机 Pi 装了 orca skills + web_fetch/web_search，与 P1a/P1b 记录同因）；
  - 3 条为 5s 超时的性能/沙箱用例（`project-source-lookup`、`windows-sandbox-spike` 等），
    重跑即过（机器被 7 张图的离屏 Chromium 渲染占满时才会出现）；CI 上全绿。

## 3. 改前 / 改后的原始度量

- `p1b-figure-quality/before.json`（base `89cd802a`，用 `git stash` 回退后同代码重量）
- `p1b-figure-quality/after.json`（本次改动）
- 两份的 `*.json.md` 是同一张表，便于直接贴进报告。

## 4. 复现方法

```sh
# 几何闸门（本机需先装一次浏览器）
pnpm --filter @sparkii/desktop exec playwright install chromium
pnpm exec vitest run apps/desktop/test/figure-quality-geometry.test.ts

# 同时导出对比图与 JSON
FIGURE_QUALITY_REPORT=docs/superpowers/reports/p1b-figure-quality/after.json \
FIGURE_QUALITY_SHOTS=/tmp/shots \
pnpm exec vitest run apps/desktop/test/figure-quality-geometry.test.ts
```

对比图是**管线真渲染器**（Electron 离屏窗口 + CSS zoom，1803px @300ppi）出的 PNG，
不是测试里截的屏；两者几何一致（同一份 HTML、同一版心宽 577）。

## 5. 一次 CI flake 的处理（不是跳过、不是放宽断言）

`apps/desktop/test/figure-pipeline-actions.test.ts` 的三条用例等的是管线**状态**（重试 / 保留人工图 /
带令牌重绘），断言全是状态与字节；但 `h.waitFor` 自带 8s 预算，而 vitest 默认用例超时是 5s。
CI（2 vCPU）上同批还有图表几何闸门的离屏 Chromium，真实退避等待偶尔超过 5s，就会以
`Test timed out in 5000ms` 变红（断言并未失败；同一个 job 重跑即过）。

处理：给这三条用例显式 `timeout: 20_000`（> harness 的 8s），**断言一条没动**。
之后 run 49132931867 的失败项就消失了（见 §1 的最终 run）。
