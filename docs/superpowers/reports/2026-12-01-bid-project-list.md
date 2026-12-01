# 标书项目工作列表（设计说明 §4）

分支 `YueDJ/bid-project-list`，base `main@703ec49`。实现把「标书方块」改成可判断、可行动的项目工作列表，并按 §8 已定口径补上 `review` 派生、有证据的需求覆盖与章节明细诊断。

## 1. 改了什么

- `surface/project-list.ts`（新，纯函数）：`deriveProjectState`、`buildProjectListItem`、`pickNextChapterId`、`buildDeadline`、`projectListStats`、`filterProjectListItems`、`sortProjectListItems`、`readListPrefs` / `serializeListPrefs`、`formatRelativeTime`、`describeChapters`。
- `surface/requirement-coverage.ts`（新，纯函数）：`computeRequirementCoverage`、`buildRequirementSummary`、`parseRequirementSummary`、`coverageFromSummary`。有证据才算已覆盖。
- `surface/requirement-summary.ts`（新，IPC）：读写项目内只读摘要 `output/requirements-summary.json`；`syncRequirementSummary` 只在数字/时间变化时落盘。
- `surface/project-list-view.tsx`（新，UI）：`BidProjectListView` + 行/卡片共用 `ProjectListItemVM`；`ChapterMeter`、`CoverageMeter`、`ProjectActions`、`ProjectEmptyState`。
- `surface/index.tsx`：列表页换成新视图；`openProject` 支持「定位章节 / 直接开工作区抽屉」；列表页导出（复用 `compileDocx`，按项目自己的工作区读正文）；复制路径；`refreshRequirements` 顺带同步核对摘要；摘要按 `project.updatedAt` 缓存并行读取（只读可见项目，不调模型）。
- `surface/styles.css`：列表行四列 / 卡片 / 四段条 / 空态 / 导出横条 / `review` 徽标；颜色全部 `var(--color-*)`（经 `--bw-*` 别名），未动 `packages/ui`、`Shell` 与首页。
- 用例：`test/bid-writing-project-list.test.ts`（25 条纯逻辑）、`test/bid-writing-project-list.test.tsx`（13 条 jsdom）。

## 2. 四列与行内动作

| 列 | 内容 |
| --- | --- |
| 项目与工作区 | 项目名（可点）、甲方（缺省「未填甲方」）、项目编号、四态徽标、截标日期 + 剩余天数（7 天内橙、过期红）、工作区路径（`title` 全路径 + 复制）、更新时间 |
| 章节进度 | `定稿数 / 总章数` + 四段条（定稿绿 / 待复核橙 / 写作中蓝 / 待写灰）+ 各段计数；`0/0` 显示「大纲尚未生成，先确认资料与补充需求」，不画 0%；`progress` 与明细不一致时提示「已按明细显示」 |
| 需求响应 | `已覆盖 X / N · 待补 Y`（覆盖口径见 §4）；有摘要才显示百分比；过期标注「结果可能过期」；无摘要显示「未核对 / 开始核对」 |
| 下一步操作 | 继续写作（恢复 `bw:chapter:{projectId}` 上次章节）/ 进度（进全文并定位待复核→草稿→未开始的首章）/ 导出（进行中禁用、成功给产物位置）/ 打开工作区；已导出项目主按钮变「继续编辑」，导出变「再次导出」 |

- 整行空白与项目名都可打开项目；动作按钮 `stopPropagation`，不会触发两次行点击（有用例钉住）。
- 页头：项目总数、编制中数（`drafting` + `review`）、7 天内截标数（0..7 天，过期单独在行内标红）；右侧唯一页面级主按钮仍为「＋ 新建项目」。
- 工具栏：搜索（仅项目名 / 甲方 / 项目编号）、四态筛选（全部、准备中、编制中、待复核、已导出）、「仅看待补需求」、排序（最近更新 / 截标日期 / 章节进度 / 待补需求）、列表-卡片切换、筛选结果计数 + 清除筛选。视图 / 筛选 / 排序写入 `bw:project-list:prefs`。
- 空态两种：首次使用（解释项目 = 一个工作区，input / output/manuscript / output/final，主按钮「＋ 新建第一个项目」）、筛选无结果（只给清除筛选）。

## 3. 四态派生与 `review`

```text
setup                                  → 准备中
exported                               → 已导出（非终态）
drafting 且任一 chapter.status=review  → 待复核
其他 drafting                          → 编制中
```

- `chapter-status.ts` 的 `ChapterStatus` 已是 `todo / draft / review / final`，大纲下拉直接列出四态；三个写入点已核过：下拉手改（`changeChapterStatus`）、编辑器保存（正文变了回落 `draft`）、磁盘变化识别（`syncChapterStatusFromDisk`，已是 `draft` 的不重复写）。**待复核被改正文会回落草稿**，与「正文改了，之前的审定不再成立」一致。
- 列表不新增主状态：导出之后再改仍显示「已导出」，动作换成「继续编辑 / 再次导出」。

## 4. 需求覆盖口径

- 数据源：项目内 `input/requirements.json` 的条目（`status` / `evidence` / `chapterId`，兼容 `checks` 的 `covered` / `chapter`）。
- **已覆盖 = 状态为 covered 且 `evidence` 非空**；`partial` 计入待补；`covered` 但证据为空也计入待补，不算覆盖。
- 覆盖率 = 有证据覆盖数 / 总条数；总数为 0 或没有任何有证据的覆盖时 `ratio = null`，界面不画 0%/100%。
- 持久化：`output/requirements-summary.json`（只读摘要，含 `generatedAt` / `sourceUpdatedAt` / `total` / `covered` / `partial` / `uncovered` / `pending` / `ratio`）。`generatedAt` 取 `requirements.json` 的 `updatedAt`（核对真正发生的时刻）。
- 生成时机：只在工作台读到要求清单时（打开项目 / 智能体写回后刷新）。列表只读摘要，不调模型、不从清单重算。
- 过期：摘要 `generatedAt` 早于 `project.updatedAt`（导出、状态变更、正文改动都会刷新 `updatedAt`）→ 行内标「结果可能过期」。

## 5. 降级规则

- 没有摘要 / 摘要读不懂 / `total=0` → 「未核对」，绝不显示 0% 或 100%，也不把项目假装成「0 待补」。
- `0/0` 大纲 → 不画分段条，显示「大纲尚未生成，先确认资料与补充需求」。
- 准备中或 `total=0` → 导出按钮禁用（title 说明原因）。
- 列表页找不到该项目的工作区会话 → 不静默失败，提示先打开项目再导出。
- 导出期间按钮变「导出中…」并禁用；失败给原因，成功给产物位置 + 「打开工作区」。
- 章节明细与 `progress` 不一致 → 以明细为准展示，附带诊断 title，不写权威文件。
- 截标日期无法解析 / 为空 → 「未填截标日期」，排序时排最后。

## 6. 验证

- `pnpm -r --if-present run typecheck` → 全绿（`packages/ui`、`apps/desktop` 两套 tsconfig 均 Done）。
- 新增：`pnpm vitest run apps/desktop/test/bid-writing-project-list.test.ts apps/desktop/test/bid-writing-project-list.test.tsx` → `Test Files 2 passed` / `Tests 38 passed`。
- 回归（一次最多 2 个套件）：`bid-writing-surface` + `polish`（61）、`p2` + `requirements`（32）、`app-bid-new-conversation` + `send-feedback`（6）、`version-panel` + `wysiwyg`（7）、`outline-status` + `polish-styles`（17）、`chapter-status` + `version-history`（16）、`column-plan` + `profile`（10）、`denial` + `figure` + `material-import`（20）→ 全通过。
- 触及文件 `npx eslint …` 无输出；未启动 Electron / dev server。

## 7. 未做项 / 已知取舍

- 摘要只在工作台生成：从未打开过的项目即使 `requirements.json` 里有覆盖，列表也显示「未核对」（不额外读清单，守住「列表不重算」）。
- 「开始核对」只打开项目并提示让智能体跑「漏项自检」，不在列表里自动发 prompt（列表不调模型）。
- 没有「导出后有修改」的附加徽章（设计允许，未新增第五种主状态）；导出时间未持久化。
- 页头只给「7 天内截标」，过期项目靠行内红色剩余天数，不单列统计。
- 搜索不匹配章节标题 / 路径（按设计只匹配项目名、甲方、编号）。
- 1024 双列卡片由 CSS 媒体查询保证，未做真机截图验证。
- 需求摘要按 `project.updatedAt` 缓存：若要求清单在工作台被重新核对而 `project.json` 未变，列表要等下一个 `updatedAt` 变化才刷新（回列表时会因 `summaryDirtyRef` 清一次缓存）。

## 8. 真机待验点

- 1280 列表四列对齐 / 1024 双列卡片 / 窄窗折行是否与实际窗口一致。
- 导出产物是否确实落在 `output/final/投标文件.docx`，导出横条「打开工作区」是否打开对应项目抽屉。
- 「复制路径」在 Electron 下的剪贴板权限（失败应提示手动选择）。
- 智能体跑完漏项自检后，`output/requirements-summary.json` 是否出现，列表返回值与「结果可能过期」是否按预期出现。
- 点行动作按钮是否只触发一次（不重复打开项目 / 不重复导出）。
- 两种空态在真实空工作区与筛选无结果时的文案与按钮。

## 9. 真机 1280 / 1024 布局回归

- 表头与行共用 `--bw-proj-grid`（身份列 `minmax(200px, 1fr)`、操作列固定 `minmax(300px, 300px)`），表头补 1px 透明边框对齐行的 1px 边框。headless Chrome 加载真实 `styles.css` + 行 fixture，模拟真机内容宽 950px（列表容器 1012px）：两侧 x 均为 `[31, 247.7, 464.3, 681]`，列宽 `[200.7, 200.7, 200.7, 300]`（合计 902 + 间距 48 = 950），逐列一致。
- 操作列 300px 下 `继续写作/继续编辑 + 进度 + 导出/再次导出 + 打开工作区` 四种组合实测按钮合计 262–286px，按钮 top 只有一个值（单行），操作区高度 23px、三行行高 184px 一致；行满宽（innerWidth 1264）时同一份网格为 `[284.7, 284.7, 284.7, 300]`，仍然逐列一致。
- 路径块 `flex: 1 1 auto` + `min-width: 0` 单行省略，复制按钮 `flex: none; white-space: nowrap`；实测行高 15px（单行）。
- `innerWidth` 1008（1024 窗口）行折两列，`章节进度 / 需求响应 / 下一步` 小标签显示（卡片视图无表头，标签常显），四段条宽 360px 封顶，不出列。
- 章节进度列（实测 255px）从一行挤三项改为「数字 → 定稿 / 总章数 → 四段条 → 图例」。
- 截标剩余天数：默认 `font-weight: 400` + muted，仅 `soon`（0–7 天）橙且 600、`overdue` 红且 600；实测 29 天为 400 + muted，不再像强调色。
