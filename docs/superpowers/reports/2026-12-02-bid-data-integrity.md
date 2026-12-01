# 2026-12-02 标书写作数据正确性修复（审计复核第一批 S1 / S3 / S4）

日期：2026-12-02
基线：`main` HEAD `3790063`（`git fetch` 后 `origin/main` = `3790063`，`git merge-base --is-ancestor 3790063 HEAD` 通过）
修复 commit：`b508463` — `fix(bid-writing): tell the truth about snapshots, list reads and session loads`
依据：`docs/superpowers/reports/2026-12-02-audit-recheck.md` 第 2 节 S1（P1-17）/ S3（P1-18）/ S4（P1-11）
范围：只改 `apps/desktop/agents/bid-writing/surface/*` 与对应测试。未动 `packages/ui`、`Shell`、首页、知识库选库；未改颜色 / 样式 / 列表布局；未启动 Electron / dev server。

## 0. 改动清单（`3790063..b508463`）

| 文件 | 类型 | 说明 |
|---|---|---|
| `surface/save-outcome.ts` | 新增 | 保存两步（正文写入 / 版本快照）→ 一句真话的纯函数 + 文案常量 |
| `surface/session-load.ts` | 新增 | 会话加载代际票据 `createSessionLoadGuard` + `runExclusiveSessionLoad`（纯逻辑） |
| `surface/index.tsx` | 修改 | S1 保存与补丁合并分别记账并给重试入口；S3 `refreshProjects` 保留旧列表 + 错误态 + 不可读项目；S4 加载 effect 换代 + 切换即清空残影 |
| `surface/project-list.ts` | 修改 | `unreadable` / `unreadableReason` 字段、`PROJECT_STATE_LABEL.unreadable`、`buildUnreadableProjectItem` |
| `surface/project-list-view.tsx` | 修改 | 可重试错误态、`UnreadableProjectRow`、错误时不落首用空态 |
| `test/bid-writing-save-outcome.test.ts` | 新增 | 文案判定纯单测 |
| `test/bid-writing-session-load.test.ts` | 新增 | 代际票据 / 加载流水线纯单测 |
| `test/bid-writing-snapshot-save.test.tsx` | 新增 | S1 集成 |
| `test/bid-writing-project-list.test.ts` | 修改 | S3 纯逻辑（不可读行、筛选、统计） |
| `test/bid-writing-project-list.test.tsx` | 修改 | S3 集成（错误态保留旧列表、单个不可读行、空目录仍首用） |
| `test/bid-writing-session-generation.test.tsx` | 新增 | S4 集成（迟到请求丢弃、空会话清空、setup 表单即清） |

未提交 `apps/desktop/native/windows-sandbox/bin/*.exe`（本工作区未构建，`git status` 干净）。

## 1. S1 · P1-17 保存忽略快照失败却宣称「已生成版本快照」

**改法**

1. 保存分成两步记账：`readChapter` 拿到磁盘旧内容 →（内容变了才）`snapshot()` → `writeChapter()`。快照结果记成 `created` / `skipped` / `failed`，正文写入结果单独一个布尔。
2. 新增纯函数 `describeSaveOutcome({ wrote, snapshot })` 生成文案与 `canRetrySnapshot`：
   - `created` → `已保存并生成版本快照`（成功文案不变）；
   - `skipped`（正文与磁盘一致、无需归档旧内容）→ `已保存（正文与现有版本快照一致）`，不再谎称新版本；
   - `failed` → `已保存正文，版本快照失败（可重试）`；
   - 正文写失败 → 原来的失败文案，且不给快照重试（避免归档一份没保存上去的内容）。
3. **不 fail-closed**：快照失败时 `writeChapter` 照常执行，用户的字绝不丢。
4. 快照失败时把「被覆盖前的那份内容」留在内存（`snapshotRetry` 状态），编辑器工具条出现 `重试版本快照（章名）`；重试成功后清掉入口、按 `output/versions/index.json` 刷新 `activeProject.version` 并提示 `已补生成版本快照 vN`。切会话时清空该待重试项。
5. 合并路径（`applyAiPatch`）同样检查 `snapshot()` 返回值：失败时状态栏写 `已应用补丁（N 块），版本快照失败（可重试）`（有冲突时追加在同一句后面），并复用同一个重试入口；不再出现「补丁应用成功」但版本没写成的静默差异。

**判定口径**：正文写入成功 == 用户的字已落盘；「已保存并生成版本快照」只许在 `snapshot()` 真的返回 meta 时说；快照失败必须同时给出可执行的重试入口，而不是只提示失败。

**测试**

- `test/bid-writing-save-outcome.test.ts`（纯）
  - `正文写入 + 新快照写成 → 「已保存并生成版本快照」`
  - `正文写入 + 快照失败 → 明说已保存正文、快照失败、可重试，且不宣称快照已生成`
  - `正文没变（无需归档旧内容）→ 说清沿用现有版本，不谎称新版本`
  - `正文写入失败 → 不提「已保存」，也不给快照重试入口`
- `test/bid-writing-snapshot-save.test.tsx`（jsdom，快照写盘只在 `output/versions/**` 失败）
  - `快照失败：正文照样落盘，文案明说快照失败并给重试入口，不说「已生成版本快照」`
  - `重试快照成功后版本索引多一版，重试入口消失`
  - `快照成功：成功文案保持不变（「已保存并生成版本快照」），没有重试入口`

**RED 复核**：临时把 `describeSaveOutcome` 退回「wrote 即成功」，第 1 条断言立刻失败；其余 2 条仍绿（它们测的是落盘与重试链路，不是文案）。

## 2. S3 · P1-18 项目列表读取失败伪装成「还没有项目」

**改法**

1. `refreshProjects` 的 `catch` 不再 `setProjects([])`：保留上一次成功的列表，失败原因进独立的 `projectsError` 状态；成功时清空该状态。
2. 列表页新增可重试错误态（`data-testid="project-list-error"` + `project-list-retry`），文案明说「下面的内容可能是上一次读取的结果」。
3. 首用空态条件加上 `!error`：读取失败且列表为空时**只**显示错误态，绝不显示「还没有项目」；筛选无结果仍是 `no-result` 那一种空态（未动）。
4. 单个项目读取失败（`readProject` 返回 null、抛异常、文件损坏）不再被 `filter` 静默丢掉：按工作区会话记录合成一行 `UnreadableProjectRef`（名称取会话标题，退回目录名），排序 / 搜索与正常行同一套口径。
5. `project-list.ts` 新增 `buildUnreadableProjectItem`：`state = 'unreadable'`、`stateLabel = 无法读取`、章节 / 覆盖 / 截标一律不编（0 / 未核对 / 无法读取），`canExport=false`、`nextChapterId=null`；四态筛选与「仅看待补需求」不会命中它，但搜索能按名字找到它。
6. 行内动作：不可读行只给 `重新读取`（整表重读），不给打开 / 进度 / 导出（未知状态不装懂），并说明「正文文件不会因此被删除」。

**判定口径**：目录级失败 = 列表整体状态（旧数据 + 错误 + 重试）；单文件失败 = 单行状态（无法读取）；空目录 = 首用空态；筛选无命中 = 筛选空态。四者互不冒充。

**测试**

- `test/bid-writing-project-list.test.ts`（纯）
  - `无法读取的行有独立标记，不冒充四态、不编章节数字`
  - `四态筛选和「仅看待补需求」不会把无法读取的项目伪装成命中`
  - `搜索能按项目名找到无法读取的行（用户要能定位它）`
  - `页头统计把无法读取的项目算进总数，但不计入编制中 / 7 天内截标`
- `test/bid-writing-project-list.test.tsx`（jsdom）
  - `目录读取失败：保留上次成功列表 + 独立错误态，重试成功后错误态消失`
  - `单个 project.json 读不出来：该行标「无法读取」，其它行照常`
  - `空目录仍是「首次使用」空态（不是错误态）`

**RED 复核**：临时把 `catch` 退回 `setProjects([])`，第 1 条集成断言失败（旧列表与错误态都不在）。

## 3. S4 · P1-11 异步加载无代际保护，快速切会话可串项目

**改法**

1. 新增 `session-load.ts`：
   - `createSessionLoadGuard()`：`start(sessionId)` 领票据（自增 generation）、`leave()` 作废在途请求、`isCurrent(token)` 比对 sessionId + generation、`activeSessionId()` 供其他异步链路自检。
   - `runExclusiveSessionLoad({ guard, token, deps })`：project.json → 当前章正文 的整条串行链路，**每次返回前**都问一次票据；过期返回 `{ status: 'stale' }`，读不到 project.json 返回 `{ status: 'missing' }`，正常返回 `{ status: 'ready', project, chapterId, chapterText }`。`readProject` 抛异常按 missing 处理，不把异常抛到界面。
2. `index.tsx` 的会话加载 effect 重写：
   - **第一帧**清空上一项目残影：`activeProject` / `activeChapter` / `chapterText` / `fullChapters` / `focusedChapterId` / `editingChapterId` / 脏标记 / `draftChapterIds` / 知识库草稿选择 / setup 三件套（资料、要求、基本信息）/ `requirements` / 待重试快照；同时重置章节基线 `chapterFileBasesRef`、`chapterIdsRef`（否则新项目所有章节会被误判成「智能体刚写出来」而集体变草稿）。
   - 清空之后、加载之前，处理上一会话未保存的编辑（原 `prevSessionRef` effect 的逻辑并入这里，避免脏标记先被清掉导致「已暂存」提示消失）：`setDraftChapterIds(listDraftChapterIds(上一项目))` + `notify('当前章节有未保存修改，已暂存…')`。
   - `sessionId` 为空（draft）时 `guard.leave()` 直接返回。
   - 加载结果 `stale` 直接丢；`missing` 回到项目列表；`ready` 才写 state，setup 阶段每个 `await` 后都再比对票据。
3. 其余异步链路补自检：`refreshFullChapters`（sid 与 `activeSessionId()` 不符整份丢弃）、`refreshRequirements`（同上）、`reloadFromWorkspace`（每次 await 后比对当前 sessionId）。这样即使迟到结果不是来自加载主链路（智能体写盘后的重读），也不会盖到新会话。

**判定口径**：任何一次会话切换后，界面只允许出现该会话自己的 project.json / 章节正文 / 资料 / 要求；过期请求既不能写数据，也不能改视图（除了「新会话自己读完了」）。

**测试**

- `test/bid-writing-session-load.test.ts`（纯）
  - `新的 start() 让旧票据过期，只认最新一次会话`
  - `leave() 作废所有在途请求（切到空会话 / 卸载）`
  - `加载 project + 上次停的那一章正文`
  - `会话切走后旧请求返回 stale，不带回任何旧项目的标题/正文`
  - `会话没有 project.json → missing（不是"有项目但空白"）`
  - `project.json 读取拒绝也当作 missing，不把异常抛到界面`
  - `正文读取期间会话又切走了 → 结果仍是 stale`
- `test/bid-writing-session-generation.test.tsx`（jsdom）
  - `第一次加载迟到返回也不许盖掉新会话的标题、大纲和正文`
  - `切到空会话（没有 project.json）：旧标题 / 大纲 / 正文全部清掉并回到列表`
  - `切走的瞬间就清空 setup 表单（不等 IO 回来）`

**RED 复核**：临时让 `isCurrent()` 恒真，第 1 条失败（旧项目的「1 · 投标函 / A 正文」迟到写入覆盖了新会话）。

## 4. 验证

| 命令 | 结果 |
|---|---|
| `pnpm -r --if-present run typecheck` | 全绿（`packages/ui` + `apps/desktop` 的 renderer 与 electron 两个 tsconfig） |
| `npx eslint <改动的 surface + 测试>` | 无输出（无 error / warning） |
| `pnpm vitest run`（bid-writing 相关，按 ≤2 套件分批） | 全绿：surface 65、outline+polish 15、project-list(tsx)+requirements 33、version-panel+version-history 9、wysiwyg+p2 18、app-bid-new-conversation+send-feedback 6、chapter-status+column-plan 19、profile+material-import 10、figure+denial 12、polish-styles+project-list(纯) 58、save-outcome+session-load 11、snapshot-save 3 |

未启动 Electron / dev server，因此「真机点一遍保存 / 切会话」留给下一批做回归。

## 5. 未做项 / 已知边界

1. 快照重试只保留**最近一次**失败（不排队多份）；同一章连续两次快照失败时，第一份旧内容不再可归档。当前产品口径只要求「给一个重试入口」。
2. 合并路径（`applyAiPatch`）的失败文案已接线，但没有单独的 jsdom 断言（需要在助手消息里构造 `<!-- block: -->` 补丁，本次只由保存路径的集成测试覆盖同一个纯函数判定）。
3. 不可读行的「重新读取」是整表重读（没有做 per-project 重读），与错误态的「重试」共用同一入口。
4. 目录读取失败的错误态只在**列表页**可见；用户停在工作台时目录读失败仍只在状态栏外静默（不在本批范围）。
5. 未触碰 P1-10（流式停顿整本重读）——虽与 S4 同一文件同一区域，但属第二批性能条目。
6. 未改任何颜色、字号、间距与列表布局；不可读行复用现有 `bw-proj-*` 列样式。
