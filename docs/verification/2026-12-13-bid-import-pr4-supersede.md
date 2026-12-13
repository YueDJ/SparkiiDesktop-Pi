# 真机验收：列表行的「已导入」标记 + F4 的「新建一份」（supersede，PR-4）

基 `8972a6c7`（main），本 worktree（`YueDJ/bid-import-pr4b`）。mock 平台传输 + mock 票；
写盘只落在 `<worktree>/.e2e/documents-pr4-*`（`app.getPath('documents')` 被探针重定向），
没碰 `C:/Users/YDJ/Documents/Sparkii`，也没碰任何真实数据目录。

## 1. supersede 的判据（为什么不是 `supersededBy` 字段）

判据 = **同一 `source.targetTenderId` 里 `source.importedAt` 最大的一份**（`plan §6-C3`）。
主进程 `chat-session-titles.ts` 的 `findLatestBySource`（详情页）与 `findLatestBySourceBatch`
（列表行）走的是**同一次扫描、同一条选择规则**。

为什么不用显式 `supersededBy`：旧的标书项目在**另一个工作区**里，给它写标记就是第二个写盘点，
而 PR-2 的契约是「唯一提交点 = 本次 `project.json` 落盘」；两次写之间崩溃会留下两份都没有标记的
状态。`importedAt` 由提交点自己写、单调递增，且已经在列表/判重的缓存失效规则（mtime）里，
判重只要取 max 就永远指向新的一份。旧的那份**不删、不改**，在标书写作列表里照常存在。

「新建一份」= `[新建一份]` → `sparkii:bidImportTender { force: true }`：显式跳过盘上判重复用，
真的走一次「复核 → 附件 → 建会话 → 交接单 → 提交 `project.json`（新的、更大的 `importedAt`）」。

## 2. F4 三个按钮各调了什么

| 按钮 | 调用 | 不做什么 |
|---|---|---|
| `[打开已有]` | `openImported(old.sessionId)` → `sparkii:openAgentSession` | 不调 `bidImportTender`、不建项目/会话 |
| `[新建一份]` | `importOnce(id, { force: true })` → `sparkii:bidImportTender { force: true }` | **不弹第二个确认框**（0 原生对话框）、不复用旧的那份、不删旧的 |
| `[取消]` | 只 `dismissConflict()` → 回到来时的态（从「已导入」格子进来的就回那个格子，否则 idle） | `bidImportTender` 0 次、`openAgentSession` 0 次 |

模态原句：`这个商机已有标书项目「X」（写作中）。` + 三按钮；次行补一句
`打开已有的那一份会回到原来的写作进度；新建一份会另起一个项目（原来那份不会被删）。`

**第二个入口（只在 `status !== 'setup'` 时）**：「已导入」格子主按钮右侧一个次级文字按钮 `新建一份`，
点它**只打开同一个 F4 模态**（不直接导入——不能拿次级入口当确认框用）；`setup` 态不出现
（准备阶段重复点不该再问一遍）；进行中（`ALREADY_IMPORTING` / 槽位在飞）也不出现（不并发点出两份）；
列表行永远不出现（列表只读）。

## 3. 列表行契约

```
列表加载（一次 load / loadMore / 从详情返回后的重挂载）
  → probeMany(还没问过的 team 商机 id)        [渲染层，一次]
  → sparkii:bidImportLookupBatch(agentId, ids) [**一次** IPC，最多 500 个 id]
      └─ 主进程 findLatestBySourceBatch：一次扫描、每工作区最多一次 fenced 读
  → 命中项回填 importer 的 known/imported 缓存
```

- **与详情页同一份状态**：详情页 `probe` 读的就是这份缓存；反过来，导入 / 「新建一份」成功后
  （`useBidImport` 的 `imported` 态）立即把那份 `sessionId` 写回列表标记。
- 已导入的行：行尾 `已导入标书 · 打开`（点击 → `openAgentSession`，**不**新建）。
- 未导入的行：**没有**任何导入控件（列表只读，不提供「从列表直接建项目」）。
- 没有批量通道（旧部署 / 测试替身）时：不显示标记，**不**退回逐行 IPC。

## 4. 性能门（一次批量判重，200 个项目）

`apps/desktop/test/project-source-lookup.test.ts` 的 PR-4 性能用例：真落盘 200 份
`project.json`（每条一项、全部命中 = 最坏情况），15 轮取 p95：

```
[PR-4 perf] 200 projects / 200 targets batch: cold p95=10.02ms warm p95=3.19ms
[PR-4a perf] 200 projects（单条读者，同一次扫描）: cold p95=9.86ms warm p95=2.06ms
```

- 暖态 p95 **3.19ms**、冷态 **10.02ms**，都 **< 30ms** ⇒ **不降级**，列表行标记上线。
- 降级开关（若将来超标）：把 `surface/index.tsx` 的列表 effect 拿掉即回到「只在详情页显示已导入」，
  其余（supersede / F4）不受影响。

## 5. 真机跑（30/30 断言 PASS）

```
node docs/verification/2026-12-13-bid-import-pr4-supersede/probes/run-pr4-supersede.mjs
# .evidence/bid-import-pr4-supersede/<tag>/{log.txt,evidence.json,calls.log}
```

| 断言 | 实测 |
|---|---|
| 列表 15 行、0 个「已导入」标记、0 个导入控件 | `rows=15 marks=0 importButtons=0` |
| 一次加载 = 一次批量判重，且覆盖整张表 | `bidImportLookupBatch` **1 次**，`ids=15` |
| 详情页导入一次 → 盘上恰 1 份 `project.json` | `demo-tender-004`，`source.targetTenderId` 正确 |
| 列表那一行出现标记 | `row-imported-demo-tender-004` = `已导入标书 · 打开`，别处 0 个 |
| 点行尾标记只导航 | 落进标书写作 205ms；`bidImportTender` 次数不变 |
| F4 模态 | `这个商机已有标书项目「[演示] 某写字楼商用净水租赁」（写作中）。` + 三按钮，`[新建一份]` 可用 |
| `[新建一份]` | 恰 1 次 `bidImportTender`，`force: true`、`reused: false`；**0 个原生对话框** |
| supersede | 同商机 2 份：新 `importedAt=1797147733690`（setup）/ 旧 `1797147720543`（drafting，id 未变） |
| 判重指向新的一份 | `bidImportLookup` → 新 `sessionId`、`status=setup` |
| 列表与详情一致 | 详情重开：`已导入 · 打开标书项目 · 待确认信息`；列表仍**恰 1 个**标记 |
| 点标记打开的是**新**那份 | `agent-context-opened.sessionId` == 新 `sessionId`，导入命令次数不变 |

截图：`shots/1-list-none-imported.png`（列表初始：无标记、无导入控件）、
`shots/2-list-imported.png`（导入后那一行 `已导入标书 · 打开`）、
`shots/3-f4-modal.png`（F4 三选一，`[新建一份]` 可用）、
`shots/4-after-new-copy.png`（force 导入后落到新项目）、
`shots/5-list-new-copy.png`（旧项目仍在，列表仍只有一个标记、指向新的一份）。

探针（只在本验收目录，产品代码零改动）：
`probes/pr4-control.cjs`（记录三个 IPC 的调用与参数；`hide-lookup` 让详情页挂载时的判重返回空，
使「点击时才发现已有写作中项目」这条 F4 入口可复现）、`probes/documents-redirect.cjs`（重定向
`documents` 并记录原生对话框调用）。

## 6. 单测（每条都在坏实现上会红）

| 用例 | 文件 | 抓的是什么 |
|---|---|---|
| batch 取 `/newest`，旧那份仍在盘上 | `test/project-source-lookup.test.ts` | 改成「取最旧」/「删旧的」就红 |
| 一次批量 = 每工作区一次 fenced 读 | 同上 | 逐行查询会变成 N×M 次读 |
| PR-4 性能门 | 同上 | 200/200 的批量 p95 < 30ms |
| `force` 跳过盘上判重、建第二份 | `test/bid-import-command.test.ts` | 忽略 `force` 会 `reused:true` 回来 |
| `force` 不被进程内缓存拦下 | `test/tender-radar-bid-import.test.ts` | 快路径缓存若对 force 生效就红 |
| `probeMany` 一次 IPC、回填同一份缓存 | 同上 | 逐行 IPC / 两套状态会红 |
| 无批量通道时不退回逐行 | 同上 | 退回逐行就红 |
| F4 三按钮 | `test/tender-radar-bid-import-states.test.tsx` | `[取消]`/`[打开已有]` 里任何一次导入都会红 |
| 列表行标记 + 一次加载一次查询 | `test/tender-radar-surface.test.tsx` | 每行一次 / 未导入行有控件 / 点标记建项目都会红 |
| 主进程批量 IPC 只读、口径同单条 | `test/ipc.test.ts` | `chatSessions.create` 一次都会红 |
| 写闸不受影响 | `test/tender-radar-tools.test.ts`（115 条） | `analysis.create` 仍放行 |
| 「已导入」格子的次级「新建一份」：`setup` 没有 / `drafting` 有且点它只开模态（导入 0 次）/ 模态里才是 force / `[取消]` 0 次并回原格子 / 在飞时没有 | `test/tender-radar-bid-import-states.test.tsx`（4 条成对） | 任一步直接导入、`setup` 也出现、取消后格子退成可导入、在飞可点——都红 |
| 列表行永不出现「新建一份」；详情页 drafting → 次级入口 → 模态（`bidImportTender` 0 次） | `test/tender-radar-surface.test.tsx` | 列表只读、次级入口不越权 |

## 7. 复现

```sh
pnpm --filter @sparkii/desktop build:main && pnpm --filter @sparkii/desktop build:renderer
node docs/verification/2026-12-13-bid-import-pr4-supersede/probes/run-pr4-supersede.mjs
```

## 8. 本片不做

1. PR-5：旧 `handoff.json` 兼容期清理、`cleanupOrphans` 工具。
2. 批量导入队列（同一时刻仍只有一个导入在飞，`ALREADY_IMPORTING`）。
3. 从列表直接建项目（列表只读，没有该入口，也不打算加）。
