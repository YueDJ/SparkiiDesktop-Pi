# 真机验收：同一商机不重复建项目（跨导航判重，PR-4a）

上一份验收（`docs/verification/2026-12-13-bid-import-real-device.md`，在提交 `1bc9fb46` 上，
基 `1d65fb79`）里唯一不通过的那一条是
**跨导航幂等**：导入成功会切到标书写作 → 雷达 surface 卸载、渲染层的幂等 `Map` 清空 →
切回雷达再点同一商机，会**再建一份项目 + 一条会话**（实测 `eager-willow-v6f` + `soft-spark-juu`，
bid-writing 会话 36→37）。本片修的就是它：判据从「进程内 Map」换成「盘上的
`project.json.source.targetTenderId`」。

本轮**同一套探针、同一相（mock 传输）**跑完，**15/15 条断言全过**，行为与上一轮恰好相反：

| 验收点 | 上一轮（1d65fb79） | 本轮（PR-4a） |
|---|---|---|
| 切回雷达、重开同一商机时按钮 | `导入到标书写作` / `idle` | `已导入 · 打开标书项目` / `imported` |
| 再点一次（1 次，然后切换界面） | 又建一份：2 份 `project.json`、会话 36→37 | 只打开已有那份：仍 **1** 份 `project.json`、会话 **1→1** |
| 同一 `targetTenderId` 的 `project.json` | 2 份 | **1** 份（`silver-crane-zct`） |
| 次行 | 无 | `项目：[演示] 某写字楼商用净水租赁 · 待确认信息` |
| `project.json.source` | 不存在 | `{ kind: "tender-radar", targetTenderId: "demo-tender-004", importedAt: 1797141358451 }` |

## 1. 判重链路（谁写、谁读、走哪个 IPC）

```
雷达详情页打开        → sparkii:bidImportLookup(agentId, targetTenderId)   [只读]
                        └─ 主进程：chat-session-titles.ts 的同一套扫描/缓存
                           （按工作区去重、4 路并发、mtime 缓存，不另写遍历器）
                        └─ 命中取 source.importedAt 最新的一份（plan §6-C3 supersede）
标书写作 writeProject → project.json.source = { kind, targetTenderId, importedAt }
点「导入到标书写作」  → 先 lookup：命中就 sparkii:openAgentSession（不新建）；未命中才
                        openAgentWithContext（进程内 Map 仍是快路径）
点「已导入·打开」     → sparkii:openAgentSession（不建会话、不建工作区、不预检）
```

`project.json` 的 `source` 只在**雷达导入**时写（`importTenderHandoff` 的提交点，
`agents/bid-writing/surface/tender-handoff.ts`）；手动新建的项目不写，历史项目读成
`undefined`，不做迁移。

## 2. 环境与数据安全

- 构建：`pnpm --filter @sparkii/desktop build:main` + `build:renderer`（都跑在本 worktree）。
- 数据目录：`SPARKII_DATA_DIR=<worktree>/.e2e/data-mock-pr4a`；
  标书工作区：`app.getPath('documents')` 被探针重定向到 `<worktree>/.e2e/documents-mock-pr4a`
  （`probes/documents-redirect.cjs`，只在验收目录里，产品代码没有这个开关）。
  本轮落地的唯一项目：
  `<worktree>/.e2e/documents-mock-pr4a/Sparkii/workspaces/bid-writing/silver-crane-zct`。
- 没写 `C:/Users/YDJ/Documents/Sparkii`，没碰 owner 的真实数据目录。
- 雷达传输：`external-services/tender-radar.json = {"mode":"mock"}`（演示商机）。

## 3. 计数（`logs/mock-facts.json`）

```
sessionsBefore          0
projectsBefore          0
第一次导入后            1 份 project.json（status=setup）、bid-writing 会话 0 → 1
切回雷达、重开同一商机  slot = { text: "已导入 · 打开标书项目", state: "imported" }
再点 1 次               { attempt: 1, clicked: true } → 壳层切到标书写作（后续两次点不到按钮）
再点之后                同一 targetTenderId 的 project.json 仍 1 份；会话 1 → 1
```

截图：`shots/1-before-click.png`（导入前）、`shots/3-after-landing.png`（落地到准备阶段）、
**`shots/4-before-repeat.png`（切回来时按钮就是「已导入 · 打开标书项目」+ 次行项目名）**、
`shots/5-after-repeat.png`、`shots/6-back-on-radar.png`。

## 4. 性能门（200 个生成项目一次扫描）

`apps/desktop/test/project-source-lookup.test.ts` 的 `performance gate` 用例（真实落盘 200 份
`project.json`，命中的放在最后一份 = 最坏情况，15 轮取 p95）：

```
[PR-4a perf] 200 projects: cold p95=18.20ms warm p95=5.26ms
```

- **暖态 p95 5.26ms**（列表已经扫过一次：只剩 200 次 `stat`，无 fenced 读）；
- 冷态 p95 18.20ms（200 次真读，4 路并发）；
- 两者都 **< 30ms**，因此**不需要降级**；本片也只做详情页，列表行的「已导入」标记属于
  PR-4 完整版，本来就没有加。

## 5. 单测（在坏代码上会红）

| 用例 | 文件 | 抓的是什么 |
|---|---|---|
| 新 importer 实例（Map 冷）+ 判重命中 | `test/tender-radar-bid-import.test.ts` | `openAgentWithContext` **0 次**、`openAgentSession` **1 次**、`reused: true` |
| 手动新建项目（无 `source`） | 同上 + `test/project-source-lookup.test.ts` | 判重必须 `null`，不能误判成已导入 |
| `source.targetTenderId` 落盘且不丢 | `test/bid-writing-tender-handoff.test.ts` | `importTenderHandoff` 写盘后读回仍在；`normalizeProject` 不吞、也不凭空造 |
| 同一商机多份取最新 | `test/project-source-lookup.test.ts`、`test/ipc.test.ts` | supersede 规则 |
| 主进程 IPC 只读 | `test/ipc.test.ts` | 命中后 `chatSessions.create` **0 次**；未知 agent / 空 id → `null` |
| 详情页冷启动就是「已导入」 | `test/tender-radar-surface.test.tsx` | 新挂载时按钮文案 + 次行；点击只调 `openAgentSession`，`connectorValidateTarget` 0 次 |

## 6. 复现

```sh
pnpm --filter @sparkii/desktop build:main && pnpm --filter @sparkii/desktop build:renderer
node .e2e/probe/run-bid-import.mjs --phase=mock --tag=pr4a
# 断言与时间线：.evidence/bid-import-mock-pr4a/evidence.json
```

探针与 `documents-redirect.cjs` 是上一份验收的原件（同一份未改），落在 `.e2e/probe/`（未提交）。

## 7. 本片不做（写进 PR 的 follow-up）

1. **F4 决策卡**「已有一份（写作中）→ [打开已有][新建一份][取消]」：本片命中就只打开，
   `status !== 'setup'` 也一样（PR-3）。
2. **列表行的「已导入」标记**：PR-4 完整版（本片只做详情页，也因此没碰列表渲染）。
3. `bid.importTender` 单一命令 / 事务性提交协议 / 工作区残留清理：PR-2。
