# 标书项目列表：缓存 + 按需读取（第三轮——“永远先画”与 53.3s 的目录）

日期：2026-12-03
范围：`apps/desktop/agents/bid-writing/surface/*` 与其测试
基线：`main` @ `56ba695`
第一版：`6497e20` + 报告 `6c89a98`
第二版：`c9f947e`（perf(bid-writing): paint the cached list before the session directory）
第三版：`935831e`（TTL 只管复查；缓存空时先画外壳 + 骨架行）

## 这一轮修的是什么（先看结论）

第一版把「读次数」降下来了，但真机上一次重新挂载还是 17.3s、下一次 25s 一行都没有。
分相打点 + 桩计时后，真凶有三个，都不是“缓存没做对”，而是**首屏被别的东西挡住了**：

### 真凶 1：首屏被 `await listChatSessions` 挡在后面

第一版把「画缓存行」写在了 `refreshProjects` 里，而 `refreshProjects` 第一行是
`await sparkii.listChatSessions(...)`。这个目录 IPC 本身并不便宜：主进程
`apps/desktop/electron/main/ipc.ts:2425-2433` 对**每个还没有标题的会话**都要走一次
fenced `workspaceRead('project.json')` 去补标题（逐行串行）。17 个真实项目里只要有若干个
会话还没落标题，这一相就是十几次串行读。

所以「列表外壳 271ms 出来了、行要 17.3s」不是渲染慢，是**行在等目录 IPC**。

### 真凶 2：会话 `updatedAt` 会抖，第一版拿它当硬失效 → 每次重新挂载全量重扫

`App.tsx` 的会话覆盖值（`sessionOverridesRef`）在新建会话 / 重命名 / 绑定时写
`updatedAt: Date.now()`（`App.tsx:262`、`:319`、`:339`），刷新目录时又取
`Math.max(目录值, 覆盖值)`。于是「切到招标雷达再切回来」这件事本身就可能让 17 个
`updatedAt` 全部前进 —— 第一版把「戳前进」当硬失效条件，重新挂载必然 17 个工作区全 miss，
再付一次 34 次读。

### 真凶 3：摘要 effect 重跑成 O(N²) 次读（25s 那个数就是它）

第一版是「读到一行就 `publish()`」，而摘要 effect 依赖 `projects`。于是：

```
17 行逐行上屏 → effect 重跑 17 次 → 每次都为“还没有摘要的项目”开一批新读
```

批次之间没有去重，冷缓存时实测 **90 次**工作区读（17 project.json + 73 摘要），
按真机每读 0.3–0.4s 串行算就是 27–36s —— 和「25s 一行都没有，25–30s 突然全出来」吻合。

## 改法

### 1. 缓存命中时**同步**渲染 rows（第一次 `await` 之前）

`index.tsx` 用 `useState` 初始化器把缓存快照铺开（`seedProjectListPaint()`）：
第一次 render 就有 17 行、四段条、覆盖、`workspaceSessions`，**0 次 IPC、0 次读盘**。
`projectsLoading` 初值也跟着缓存走（有行就不是“加载中”）。目录 IPC 随后回来只做对账：
把已删除的工作区从列表里撤掉、补上新工作区。

### 2. 会话戳前进不再等于立刻重读（戳抖动 → 30s 节流）

`cacheEntryNeedsRead()`：

| 条件 | 是否重读 |
| --- | --- |
| 没缓存 | 重读 |
| 戳没动、没过 TTL（120s） | 不读 |
| 戳前进了，但距上次真读 < 30s（`PROJECT_LIST_STAMP_RECHECK_MS`） | 不读（这就是重新挂载 0 次读的原因） |
| 戳前进了，且距上次真读 ≥ 30s | 重读（真有人动过项目） |
| 距上次真读 ≥ TTL（120s） | 无条件重读 |
| `writeProject` 写过 | 立刻作废（导出 / 保存 / 改章节 / 改大纲 / 切项目都走这条写路径） |
| 错误态点「重试」 | `force` 跳过缓存，真的重读一遍 |

条目里新增 `checkedAt`（上次**真读**盘的时间），与 `savedAt`（被更新的时间）分开：
工作台的行补丁会刷新 `savedAt`，但不会假装“我刚读过盘”。

### 3. 摘要随 project.json 一起读，并做 in-flight 去重

- `readProjectListEntry()` 在 `project.json` 之后**同一条 lane** 里把摘要也读掉
  （`readSummaryOnce()`），条目直接带上 `summaryFor + summary`，摘要 effect 随后无事可做；
- `readSummaryOnce()` / `readProjectListEntry()` 都有 in-flight 表：
  同一版 `project.json`、同一次读盘在途时合并，effect 重跑或 surface 重复挂载都不会把读次数乘上去；
- 行在 `project.json` 到手时**先上屏**（`onProject` 回调），摘要回来再刷一次 ——
  冷缓存首行因此只要 1 次读，而不是 2 次。

### 4. 分相打点（真机可直接读）

`project-list-cache.ts` 里有一张极轻的打点表，四个相：
`cache-paint`（缓存命中渲染）、`directory`（会话目录 IPC）、`project-read`、`summary-read`。
只记耗时与条数、不记文件内容。真机 DevTools 里：

```js
__bwProjectListPerf.marks()   // [{ phase, ms, at, detail }, ...]
__bwProjectListPerf.clear()
```

## 量化对照

### 分相计时（测试内可复现；真机模型：主进程串行、每次读 300ms）

跑法：`BID_LIST_PERF=1 pnpm vitest run apps/desktop/test/bid-writing-project-list-cache.test.tsx`
（默认跳过这两条，免得每次多花十几秒）。

| 相 | 缓存命中（重新挂载） | 冷缓存（首次，无缓存） |
| --- | ---: | ---: |
| `cache-paint`（同步渲染 rows） | **0.2–0.6ms** | —（无缓存可画） |
| `directory`（会话目录 IPC，含主进程标题回退） | 见下方注 | 3ms（桩里没有标题回退；真机上这一相可能有 N 次读） |
| `project-read` × 17 | **0 次** | 17 次 |
| `summary-read` × 17 | **0 次** | 17 次 |
| 首行可见 | **28ms**（目录还没回就已经在屏上） | **334ms**（= 1 次读） |
| 17 行全部可见 | 28ms | **10.2s**（= 34 次串行读 × 0.3s，真机同量级） |

注：`directory` 在桩里只等 200ms；真机上它包含「没标题的会话各读一次 project.json」，
这正是真凶 1。**这一相已经不影响首屏了**（行在目录回来之前就画完了）。

### 读文件次数（测试钉住，17 个项目 × 19 章）

| 场景 | 第一版 | 第二版 |
| --- | ---: | ---: |
| 首次打开，缓存命中（本机有上一轮缓存） | 0（但要等目录 IPC 才能画） | **0**，且**同步**画出行（不等目录） |
| 切走再切回（重新挂载） | 17–34（戳抖 → 全 miss） | **0**（30s 节流 + 同步首屏） |
| 冷缓存首次 | 34（且行要等全部读完） | 34（首行只要 1 次读 ≈ 334ms） |
| 一个项目真的变了（戳前进 + 距上次读 ≥30s） | 1 | **1** |
| 导出 / 保存后（`writeProject`） | 1 | **1** |
| 冷缓存 + 逐行上屏（摘要 effect 重跑） | **90**（O(N²)，实测） | **34**（in-flight 去重 + 摘要随行读） |
| 错误态点重试 | 17 | 17（强制重读，修好的文件立刻能显示） |

真机耗时换算：以每读 0.29–0.40s（9.8s / 34、13.6s / 34）为常数，
第二版的「二次打开」= 同步画行（< 1 帧）+ 0 次读 → **远低于 1.5s 目标**；
冷缓存仍受「34 次串行读」这条物理上限约束（≈10s），但首行 0.3s 就上屏。

## 失效规则（第二版）

1. **`writeProject` 写成功** → `forgetCachedProject(next)`（按 `workspacePath` + `project.id` 双键）。导出、保存正文、改章节状态、改大纲全走这条路。
2. **会话 `updatedAt` 前进**（智能体 write 工具 / 新会话条目）→ 只是“值得再看一眼”，距上次真读 ≥ 30s 才重读。
3. **兜底 TTL 120s** → 无条件重读（外部进程改 `project.json`、戳代理看不见时）。
4. **目录对账** → 不在目录里的工作区从列表里撤下去；新工作区没缓存走读盘路径。
5. **错误态重试** → `force`，跳过缓存重读全部。

## 没有回退的行为

- S3 目录读失败：保留当前列表 + 独立错误态 + 重试；
- S3 单项目读不出来：「无法读取」行（不给打开/导出/进度动作），这行也进缓存，重扫不闪；
- 0/0 不画百分比、覆盖未核对降级、四态派生、章节明细与 `progress` 不一致的诊断：口径未改；
- 「正在加载」与空态不混：只有「一行都没有、且还有东西在读」才是 loading。

## 测试

`apps/desktop/test/bid-writing-project-list-cache.test.tsx`（20 例 + 2 例按需跳过的计时）：

- **会话目录卡死不放，17 行也必须已经在屏上**（钉死真凶 1）；
- 重新挂载时把 17 个 `updatedAt` 全抬到 `Date.now()`：仍 0 次读（钉死真凶 2）；
- 冷缓存 34 次读、不再出现 O(N²)（钉死真凶 3）；
- 分相打点四相齐全、`window.__bwProjectListPerf` 可读；
- 目录里删掉的项目先画后撤；首行渐进上屏；二次打开 0 次读；单项目变更 1 次读；`writeProject` 失效；失败路径可重试/「无法读取」；
- 纯逻辑：新鲜度表（含 30s 节流）、同步种子、TTL、坏 JSON、摘要随 `updatedAt` 失效、`forgetCachedProject`、`mapBounded` 并发上限。

`pnpm -r --if-present run typecheck` 全绿；bid-writing 套件（project-list、cache、requirements、surface、p2、outline-status、session-load、snapshot-save、polish、send-feedback、session-generation、reload-reads、version-panel、wysiwyg）全过。

## 真机待验点

1. 冷启动 → 点「标书写作智能体」：行应该在**目录还没刷新完**时就在屏上（`cache-paint` 个位数 ms）。DevTools 跑 `__bwProjectListPerf.marks()`，看 `directory` 是不是那个大头。
2. 切到招标雷达再切回来：`project-read` / `summary-read` 应该是 0 条 mark。
3. 隔 30s 以上再切回来：应看到 1–若干条 `project-read`（戳前进后的节流复查），但首屏不受影响。
4. 智能体写正文 → 回列表：30s 内看到的是缓存、30s 后自动变；若走了 `writeProject`（保存/改状态/导出）则立刻变。
5. 真机若 `directory` 仍然很大：那是主进程给没标题的会话补标题时读 `project.json`（`ipc.ts:2425-2433`），已经不在首屏路径上；要继续压下去得改主进程（本次约束不允许）。

## 第三轮（真机 594ms / 553ms / 清缓存后的 53.3s）

第二轮之后真机复测（`bae600a`，1280 窗口，17 个真实项目）：

| 场景 | 真机结果 | 判定 |
| --- | --- | --- |
| 启动后第一次点开（用上次落盘的缓存） | **594ms** 出 17 行，`cache-paint` 6.5ms | 达标 |
| 切到招标雷达再切回 | **553ms** 出 17 行，`cache-paint` 0.3ms，`project-read` / `summary-read` 打点 0 条 | 达标 |
| 清掉 `bw:project-list:cache:v1` 再开（模拟“缓存过期”） | 等会话目录 **53.3s**，之后才并发读 17 个 `project.json` | 不达标 |

剩下两个问题都不是“缓存没做对”，是**画家被别的东西牵着**。

### 3.1 TTL 与“能不能上屏”彻底解耦

原来的风险是：条目过期后虽然仍会被画出来，但语义上 TTL 还挂在“新鲜度”上，
后续维护很容易退回“过期就不画”。这一轮把它写成硬规则并用测试钉死：

- **画笔只看缓存里有没有条目** —— 哪怕两小时前读的，也同步画；
- TTL 只决定**后台要不要复查**：过期 → 复查（4 路并发，读到一行就地更新一行，行不消失）；
- 复查完成后 `checkedAt` 刷新，下一次打开又是 0 次读。

测试：`缓存两小时前（远过 TTL）：仍然同步画 17 行，复查只在后台` —— 把会话目录 IPC 卡住不放，
断言 17 行已经在屏上（不是骨架行）、读数 0；放行目录后才开始 17 次后台复查，
行始终在屏上、状态列随后就地更新。

### 3.2 缓存为空（真首次）时不再干等目录

以前空缓存只有一行“正在加载项目…”，页头统计还谎报“共 0 个项目 · 编制中 0”。现在首帧就是：

- 列表外壳（页头 / 视图切换 / 筛选）+ **四列表头**；
- **3 行骨架行**（`data-testid="project-row-skeleton"`，`prefers-reduced-motion` 下不动画）；
- 页头统计改说 `正在读取项目…`（不再声称 0 个项目）；
- 下方一句 `目录与项目文件读取中，读完的项目会逐行出现`；
- 目录与 `project.json` 一到，**骨架行退场、真行逐行补**，统计恢复成“共 N 个项目”。

测试：`缓存为空（真首次）：外壳 + 占位先出，行随后逐行补，不谎报「共 0 个项目」`。

### 3.3 那 53.3s 是主进程的会话目录，不是列表

清掉缓存那次的时间线（真机）：**0ms 出外壳 → 53.3s 目录返回 → 之后才开始读 17 个 project.json**。
也就是说那 53.3s 里 100% 是 `listChatSessions` 这一相，与缓存的读次数无关：

- `apps/desktop/electron/main/ipc.ts:2425-2433`：目录回填标题时，对**每个还没有标题的会话**
  串行走一次 fenced `workspaceRead('project.json')`（准入 + 审计 + 读文件）。
  17 个真实项目里只要有一部分会话还没落标题，这里就是十几次串行读；
- 叠加 `packages/agent-host` 的会话目录扫描成本（`listAll`）。

这一相现在**完全不在首屏路径上**：有缓存时行在它返回之前就画完（真机 594ms / 553ms 就是证据），
没缓存时用户至少看到外壳 + 骨架行。要把它本身从 53.3s 压下去，得改主进程
（`listChatSessions` 的标题回退与目录扫描），那是另一个项，本次约束不允许。

### 3.4 第三轮的分相（本地可复现；主进程串行 + 每次读 300ms 的模型）

跑法：`BID_LIST_PERF=1 pnpm vitest run apps/desktop/test/bid-writing-project-list-cache.test.tsx`

| 相 | 缓存命中 | 缓存空 |
| --- | ---: | ---: |
| `cache-paint`（同步画行） | 0.3–0.8ms | —（改画骨架行） |
| 首行可见 | 28–274ms（目录还没回） | 372ms（= 1 次读） |
| `project-read` / `summary-read` | **0 / 0 次** | 17 / 17 次 |
| 17 行全部就位 | 同上（同步） | 11.1s（34 次串行读 × 0.3s） |

## 提交

- 第一版：`6497e20`（perf(bid-writing): cache the project list snapshot per workspace）+ 报告 `6c89a98`
- 第二版：`c9f947e`（perf(bid-writing): paint the cached list before the session directory）
- 第三版：`935831e`（perf(bid-writing): never gate the cached list paint on the TTL）