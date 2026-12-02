# 招标雷达商机 → 标书写作：一键导入（交接单方案）

日期：2026-12-05 · 分支：`YueDJ/feat-tender-radar-import`（base = `origin/main` 74d8ced）
代码提交：`6277417` feat(bid): import a tender-radar opportunity into bid writing as a prefilled setup card

## 结论

导入不再"开一个空会话"：主进程把**核实过的**商机元信息与附件清单写成
`<workspace>/.sparkii-attachments/context-<uuid>/handoff.json`，标书写作 surface 在自己
会话里读到它后建 `project.json`（`status: 'setup'`）、把附件放进 `input/` 并解析入索引、
写 `input/来源-招标雷达.md`、删交接单，然后**重走一次现有加载路径**进入准备阶段。
用户点「确认信息，开始写作 →」才走 `confirmStartWriting` 发首条 prompt——这一步零改动。

## 改了什么

| 层 | 文件 | 要点 |
| --- | --- | --- |
| 平台（通用） | `electron/main/context-files.ts` | `stageContextFiles` 新增 `promptContext` 入参：同目录写 `handoff.json`（`sparkiiHandoff:1` / `createdAt` / `promptContext` / `files[{name,path}]`，0600，>256KB 不写）；无附件也建目录；失败仍 `rm` 整个 context 目录；返回形状仍是 `{promptPrefix, paths}`，多一个可选 `handoffPath`；文字前缀多一行点名交接单 |
| 平台（通用） | `electron/main/ipc.ts` | `preparePendingContext` 传下 `context.promptContext`；主进程已替换成核实版，渲染层那份永远不落盘 |
| 标书写作 | `surface/tender-handoff.ts`（新） | `readTenderHandoff`（`context-*` 里取 `createdAt` 最新、严格校验 marker/必填/路径绝对且在本目录内且不越出工作区，任一不合规 → `null`）、`prefillProject`、`importTenderHandoff`（骨架 → 附件 → 来源说明 → project.json **最后写** → `setChatTitle` → 只删自己那份 context 目录）、`sourceNote`、路径工具 |
| 标书写作 | `surface/index.tsx` | `missing` 分支：有 `workspacePath` 且非 `mode:'history'` 时读交接单（同一 sessionId ref 只跑一次），成功后 `handoffReload+1` 触发同一 effect 重载 → 自然落到准备阶段；失败只提示人话、不写 project.json、不删交接单；无交接单行为零变化 |
| 雷达 | `surface/index.tsx` + `components/radar-detail.tsx` | 按钮「导入到标书写作」；点击期间 `busy`；成功 notice「已导入到标书写作：<标题>，确认信息后开始写作」；`createBid` 只传 `{ externalTarget }`，不再拼一份假的 `promptContext` |

本地私有商机仍不显示该按钮（不在本次范围）。

## 验证（真跑，从仓库根目录 + `apps/desktop` 的 vitest）

- `pnpm -r --if-present run typecheck`：全绿（9 个 workspace，desktop 两个 tsconfig 都过）。
- `npx eslint .`：**0 errors**，37 warnings 全是既有未用变量（我的文件 0 warning）。
- 测试（分批 ≤2 套）：

| 套件 | 结果 |
| --- | --- |
| `agent-data-service.test.ts`（+4 handoff 用例：内容/0600/无附件也建/超限不写/写失败清目录） | 45 passed, 1 skipped（既有平台跳过） |
| `bid-writing-tender-handoff.test.ts`（新，11 例：越界路径/坏 marker/缺字段 → null、prefill 映射、导入全流程、无附件、失败不写 project.json、二次读 → null） | 11 passed |
| `bid-writing-surface.test.tsx`（+3：预填立项卡且**不发 prompt**、确认后发含项目名首条 prompt、无交接单仍回列表） | 52 passed |
| `ipc.test.ts`（补断言：交接单里是核实后的 targetTenderId/tender，渲染层 `promptContext` 不落盘） | 195 passed |
| `tender-radar-surface.test.tsx` + `tender-radar-detail-level.test.tsx`（按钮文案、只剩 externalTarget、成功 notice） | 47 passed |
| `external-service` + `attachments` | 58 passed |
| `tender-radar-polish` + `polish-round2` | 31 passed |
| `tender-radar-tools` + `settings-external-services` | 83 passed |
| `bid-writing-material-import` + `bid-writing-project-list` | 25 passed |
| `app-bid-new-conversation` + `bid-writing-session-load` | 9 passed |
| `bid-writing-p2` + `bid-writing-polish` | 27 passed |

失败项：0（占位性说明见下）。

## 环境备注（不影响代码）

1. 本机冷启动时 vite 转译 `ipc.test.ts` 的依赖图会超过 vitest 硬编码的 60s worker
   start 超时（`START_TIMEOUT = 6e4`）。为完成验证我在 `node_modules` 里临时放大过该常量，
   跑完已还原；`node_modules` 不在版本控制内。
2. `bid-writing-surface.test.tsx` 的若干用例读 `join(process.cwd(), 'apps','desktop', …)`，
   必须在**仓库根目录**跑；在 `apps/desktop` 下跑会有 4 个 ENOENT 假失败（既有行为，非本次改动）。
3. `bid-writing-material-import.test.ts` 的 docx 解析用例在一次并行批次里偶发超时，单跑 3 次
   全绿，判定为既有 flaky（未改该文件）。

## 留给核验方

- 无 PR，按仓库流程在分支上提交（`6277417`），核验后 fast-forward 合入。
- 真机验收建议看一条链路：雷达详情 →「导入到标书写作」→ 标书写作「准备阶段」（立项卡
  甲方/截止/编号已填、资料清单含附件与「来源-招标雷达.md」）→「确认信息，开始写作 →」。
