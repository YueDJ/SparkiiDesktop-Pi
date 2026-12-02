# 标书项目列表：缓存 + 按需读取（打开时间 9.8s / 13.6s → 秒级）

日期：2026-12-03
范围：`apps/desktop/agents/bid-writing/surface/*` 与其测试
基线：`main` @ `56ba695`
实现：`6497e20`（perf(bid-writing): cache the project list snapshot per workspace）

## 结论

慢的不是算，是**读**。每次面板挂载，`refreshProjects` 都会：

1. `listChatSessions('bid-writing')` 拿全部工作区；
2. 对每个工作区读一次 `project.json`（17 次）；
3. 列表页的摘要 effect 再对每个项目读一次 `output/requirements-summary.json`（17 次）。

合计 **34 次 P1 工作区读**。每一次都要过 `Workspace Admission`（`admitWorkspace` 的 canonical 解析、目标路径逐级 reparse 探测、Windows 上的 `lstat(nlink)` 硬链检查）、一次 `readFile`，再写一条审计。主进程侧是**串行**的：17 个 `Promise.all` 并不缩短总时长，只是把队列排满。

真机数据正好符合"总时长 ≈ 读次数 × 每次成本"：

- 首次 9.8s / 34 次 ≈ 0.29s per read
- 切走再切回 13.6s / 34 次 ≈ 0.40s per read（第二轮更慢，说明它排在刚做过的那一轮 IO 之后）

所以问题的本质是：**列表没有跨挂载的记忆，每次挂载都把同一份磁盘数据重读两遍。**

## 改法

### 1. 按工作区的持久摘要缓存（`project-list-cache.ts` 新增）

`localStorage['bw:project-list:cache:v1']` 里按 `workspacePath` 存一条快照：

```
{ workspacePath, sessionId, stamp, savedAt, updatedAt,
  project: ProjectFile | null,       // 上次读到的整份 project.json（含章节四态）
  unreadableReason: string | null,   // S3「无法读取」行也进缓存，重扫时不会先消失
  summaryFor: number | null,         // 这份摘要对应 project.json 的哪个 updatedAt
  summary: RequirementSummary|null } // 上次读到的 output/requirements-summary.json
```

`stamp` 用会话目录的 `updatedAt` 作为 `project.json` mtime 的代理 —— 与 `apps/desktop/src/App.tsx` 里项目名缓存（`projectNameCacheRef` + `PROJECT_NAME_CACHE_TTL_MS`）同一口径；`summaryFor` 让「没读过」和「读过了、没有摘要」互不冒充，覆盖降级照旧显示「未核对」。

`planProjectListPaint()` 是纯函数：给它「会话目录目标 + 缓存」，它返回

- `rows`：**首屏就能画的项目**（过期的也画，后台再换）；
- `unreadable`：首屏就能画的「无法读取」行；
- `needsRead`：没缓存 / `stamp` 落后 / 过了 TTL / 被强制重试的工作区。

### 2. 首屏零文件读 + 后台按需补读，读到一行刷一行

`refreshProjects` 现在的顺序是：目录 IPC → `planProjectListPaint` → 立刻 `setProjects(cached)` 并取消 loading → 只对 `needsRead` 读盘 → 每读完一个工作区就 `publish()` 一次，并 `putProjectListEntry()` 逐条合并写回缓存。

- 冷缓存时也不再「等 17 个工作区全读完才出列表」：第一行一读到就上屏（用测试钉住了这个顺序）。
- 过期条目仍然先上屏，重扫期间列表不会整体消失再逐行长回来。

> 章节明细本来就在 `project.json` 里（列表要算四段进度），所以「不为每个项目读全部章节」= 首屏不再为每一行读 `project.json`：缓存命中时，列表的章节四段、需求覆盖、截标、四态**全部**来自快照。章节正文（`output/manuscript/*.md`）从来不在列表路径上，仍然只在打开工作台时按章读（F3 的 `syncChaptersFromDisk`）。

### 3. 有限并发

`mapBounded(items, 4, worker)`：`PROJECT_LIST_READ_CONCURRENCY = 4`。列表的 17 次 `project.json`、17 次摘要都走它，不再一次性 17 路起跳；单条读失败只影响它自己那一行。

### 4. 摘要也进缓存

摘要 effect 先吃持久缓存（`summaryFor === project.updatedAt` 才算数），读到后 `rememberProjectListSummary()` 写回。于是第二次打开列表连 17 次摘要读也归零。

## 量化对照

读文件次数来自新增测试（jsdom + fixture 的 17 个项目 × 19 章，`workspaceRead` 计数），"改前"一列由**同一条代码路径 + 缓存不可用**（`localStorage` stub 不落盘）实测得出，等价于改前的行为。

| 场景 | 改前 project.json 读 | 改前总读 | 改后 project.json 读 | 改后总读 | 改前实测耗时 | 改后 |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| 首次打开（本机有上一轮缓存） | 17 | 34 | **0** | **0** | 9.8s | 首屏只剩 1 次目录 IPC + 渲染 |
| 二次打开（切走再切回） | 17 | 34 | **0** | **0** | 13.6s | 同上（缓存命中，0 次文件读） |
| 冷缓存（全新机器 / 清过存储） | 17 | 34 | 17 | 34 | 9.8s 全量完成后才出列表 | 第一行约 0.3s 上屏，其余按 4 路补完（总计仍是 34 次读，主进程串行决定上限） |
| 一个项目变了（会话有新条目） | 17 | 34 | **1** | 1–2 | 9.8s～13.6s | 一次读的量级 |
| 导出 / 保存后（`writeProject`） | 17 | 34 | **1** | 1–2 | 9.8s～13.6s | 只有被写的那一个工作区重读，其余照旧吃缓存 |
| 点「重试」（错误态） | 17 | 34 | 17 | 34 | — | 强制跳过缓存，真的重读一遍（修好的文件立刻能显示） |

耗时换算口径：以真机每读 ≈ 0.29–0.40s（9.8s / 34、13.6s / 34）为常数推算，未在真机上复测；"改后"的确定性部分是读次数（测试钉死）与"首屏不等读盘"（测试钉死）。

## 失效规则（缺一不可）

1. **`project.json` 变了**：`writeProject` 是唯一写路径，写成功即 `forgetCachedProject(next)`（按 `workspacePath` 和 `project.id` 双键匹配）。导出、保存正文、改章节状态、改大纲全部走这条路径。
2. **别人动了项目**：会话目录 `updatedAt` 前进（智能体用 write 工具改 `project.json`、新会话条目）→ `stamp` 落后 → 该工作区重读。
3. **兜底 TTL**：`PROJECT_LIST_CACHE_TTL_MS = 120_000`。外部进程改了 `project.json`、会话却没有新条目时（代理看不见），2 分钟后刷新一次。
4. **切换项目 / 工作台改动**：工作台 `patchProjectRow` 会把最新一行写回缓存（`rememberProjectListRow`），下次打开列表直接是工作台里那一份，不回退到写盘前的旧行。
5. **错误态重试**：`refreshProjects({ force: true })` 跳过缓存，直接重读全部工作区（否则修好的 `project.json` 会一直显示「无法读取」）。

## 没有回退的行为

- S3 目录读失败：保留当前列表（现在来自缓存，内容一致）+ 独立错误态 + 重试入口；重试成功后错误态消失。
- S3 单项目读不出来：仍留「无法读取」行（不给打开 / 导出 / 进度动作），且这行也进缓存 —— 重扫时不会先消失再出现。
- 0/0 不画百分比、需求覆盖未核对降级、四态派生、章节明细与 `progress` 不一致的诊断口径：未改（缓存存的是同一份 `project.json`，`buildProjectListItem` 照旧计算）。

## 测试

`apps/desktop/test/bid-writing-project-list-cache.test.tsx`（15 例）：

- 首次打开：`project.json` 恰好 17 次、总读 ≤ 40（不再有第二轮整表重扫）；
- 二次打开：`workspaceRead` **0 次**，四段条 / 覆盖 / 状态照旧；
- 冷缓存：只放行第一个工作区的读时，那一行已经可见，其余行不拖住它；
- 只变了 1 个工作区：`project.json` 读 = 1；
- `writeProject` 后该行缓存失效、重读 = 1；
- 目录失败保留列表 + 重试真的重读 17 次；单项目读失败留「无法读取」行且二次打开仍从缓存画出；
- 纯逻辑：TTL / stamp / 坏 JSON / 摘要随 `updatedAt` 失效 / `forgetCachedProject` / `mapBounded` 并发上限；
- 对照：缓存不可用时两次挂载各 34 次读（＝改前）。

`pnpm -r --if-present run typecheck` 全绿；`bid-writing` 相关套件全部通过（project-list、project-list-cache、requirements、surface、p2、outline-status、session-load、snapshot-save、polish、send-feedback、session-generation、chapter-status、reload-reads、version-panel、wysiwyg）。

## 真机待验点

1. 冷启动后第一次点「标书写作智能体」：应看到列表立刻出现（旧缓存），随后没有额外的读盘抖动；第二次进入应再无 34 次读。
2. 全新机器 / 清过 `localStorage` 的首次打开：第一行应在约 0.3s 内出现，其余按 4 路补完；这条路径不可能比 34 次读更快（主进程串行），要再降就得在主进程合并读取（本次约束不允许）。
3. 智能体用 write 工具改了 `project.json`（会话有新条目）后回到列表：该行的四段条 / 状态必须变。
4. 列表页直接导出：导出后该行应显示「已导出」（`writeProject` → 失效 → 重读）。
5. 把某个 `project.json` 弄坏：该行「无法读取」+ 列表不整体报错；修好后点重试（错误态出现时）应立刻恢复。
6. 存储被禁用 / 配额满（隐私模式）：列表仍可用，只是每次都按冷缓存路径走。
