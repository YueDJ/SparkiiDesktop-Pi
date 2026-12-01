# 标书流式重读 / 采购表格解析 —— F3 · F4 性能修复与验证

日期：2026-12-02
任务来源：`docs/superpowers/reports/2026-12-02-audit-recheck.md` F3（P1-10）、F4（P1-12）
基线：`main` HEAD `4de2b24`（开工前 `git fetch` + `git rebase origin/main`，
`git merge-base --is-ancestor 4de2b24 HEAD` 通过）
方法：只读静态定位 + 单元/集成测试 + 一次性基准脚本（跑完即删，不入库）。
**未启动 Electron、未启动 dev server**；`vite build`（renderer 打包）跑过一次，只用来验证
worker 产物，未启动任何进程服务。

---

## 0. 结论

| 条目 | 结论 | 关键变化 |
|---|---|---|
| F3 · P1-10 | 已修 | 一次流式停顿的工作区读：`2N + 3 + M` → **2**（N=章节文件数，M=工作区数） |
| F4 · P1-12 | 已修 | 上传处 10MB / 5 万行硬上限；解析移到 worker 线程；AOA→CSV→rows 三重物化降为一趟 |

---

## 1. F3 · 一次流式停顿读两遍全章节

### 1.1 修前的读放大（`bid-writing/surface/index.tsx`，`4de2b24`）

1.5s 尾沿 → `reloadFromWorkspace()`：

| # | 动作 | 工作区读 |
|---|---|---|
| ① | `readProject` | 1（`project.json`） |
| ② | `syncChapterStatusFromDisk` | **N**（整本章节，算状态） |
| ③ | `refreshFullChapters` | **N**（整本章节，渲染全文） |
| ④ | `refreshRequirements` | 1（`input/requirements.json`，命中时再加摘要写） |
| ⑤ | `refreshProjects` | 1 `listChatSessions` + **M** 次 `project.json` |
| ⑥ | 当前章 `readChapter` | 1 |

20 章、单工作区：`1 + 20 + 20 + 1 + 1 + 1 + 1 = 45` 次读，其中 **40 次是同一批章节正文读了两遍**。
停顿越密集越放大（智能体持续输出时每 1.5s 一轮）。

### 1.2 修后

- **被改文件从时间线认**：新增 `surface/entry-writes.ts`。扫 `session.entries` 中「上次扫描之后」
  新增的条目，认出写类工具（`write` / `edit` / `apply_patch` / `create` / `save`…）的
  `input.path`，归一化成工作区相对路径并映射到 `chapter.file`；`project.json`、`requirements.*`
  单独标记；写工具但认不出路径 → `unattributed`（退回整本对账）。读类工具（`read_file` /
  `list_directory` / `search`）、失败写（`isError`）一律不触发重读。
- **一次读取同时喂状态机与全文视图**：`syncChaptersFromDisk(sid, project, only)` 把
  `syncChapterStatusFromDisk` 与 `refreshFullChapters` 合并成同一批数据 —— 读一次，
  既算「正文变了 → 落草稿」，又把同一份正文交给 `renderFullChapters` 拼全文。编辑器当前章
  也从这份快照取，不再单独读一遍。
- **项目列表改成轻量更新**：`patchProjectRow(project)` 只替换当前这一行（+ 按 `updatedAt`
  重排），不再 `listChatSessions` + 逐工作区读 `project.json` 整表重扫；`writeChapters`
  的大纲改名/新增/移动同样走这一条。
- **要求清单按信号刷**：只在「这一拍写了 `requirements.json`/`project.json`」或「回合结束」时重读。

`only` 的口径（`:1383-1399`）：

| 场景 | 读取范围 |
|---|---|
| 流式中（1.5s 尾沿，高频） | 只读这一拍被写的章 |
| 回合结束（`streaming === false`） | 整本对账一次 |
| 写了文件但认不出路径 | 整本对账一次 |
| 时间线被快照整份替换（压缩/重开） | 整份重扫一次条目，随后回归增量 |

### 1.3 读次数对照（20 章、单工作区、一次流式停顿）

| 路径 | `project.json` | 章节正文 | `requirements.json` | 项目列表 | 合计 `workspaceRead` |
|---|---|---|---|---|---|
| 修前 | 1 | **40**（20×2）+1（当前章） | 1 | 1 + 1 | **45** |
| 修后 | 1 | **1** | 0（无信号）/ 1（回合结束） | 0 | **2**（回合结束 3） |
| 修后 · 未变章 | 0 | 0 | 0 | 0 | **0**（无新条目 → 不重读） |

`apps/desktop/test/bid-writing-reload-reads.test.tsx` 用 `api.workspaceRead` 的调用参数
逐条断言：一次停顿恰好 `project.json ×1` + `01-投标函.md ×1`，另两章一次都不读（`paths` 长度 = 2）。

### 1.4 保住的不变量（逐条有测试）

| 不变量 | 位置 | 测试 |
|---|---|---|
| 章节状态机四态 + 「正文改了回落草稿」 | `syncChaptersFromDisk` 的 `changed` / 新 id 规则（原样保留） | `bid-writing-reload-reads` 第 2 例、`bid-writing-outline-status` 「marks a chapter 草稿…」 |
| `chapterFileBasesRef` 基线语义（上一次读到的磁盘正文；首次只建基线不迁移） | 同一文件内容变了才算「正文改了」 | 同上；老项目打开仍全「未开始」 |
| S1 保存文案 / 快照 fail-closed | 未触碰 `saveChapter` 与 `save-outcome.ts` | `bid-writing-snapshot-save`、`bid-writing-save-outcome` |
| S4 代际保护 | `syncChaptersFromDisk` 读后仍查 `sessionLoadGuardRef.activeSessionId()`；扫描游标在会话加载后重置 | `bid-writing-session-generation` |
| 全文只读视图跟随磁盘 | 同一批 `snapshotNow` 渲染 `setFullChapters` | `bid-writing-reload-reads` 断言新正文出现在全文视图 |
| 大纲改名/新增/删除后全文不缺章 | `writeChapters` → `syncChaptersFromDisk(..., new Set())`：只补读缓存里没有的文件 | `bid-writing-outline-status` 全绿 |

> 「未变章不重读」与「bash 等无路径信号写入」的取舍：流式中按信号精准读，**回合结束时整本
> 对账一次**。这样既拿到高频路径的收益，又不会让状态机永久停在旧值（兜底代价是每回合 1 次，
> 而不是每 1.5 秒 1 次）。

---

## 2. F4 · 采购同步解析大表

### 2.1 上限（新增 `engine/upload-limits.ts`）

- 单文件 **10 MB**、单文件 **5 万行**（`MAX_UPLOAD_BYTES` / `MAX_UPLOAD_ROWS`，起点值，集中一处便于调）。
- **上传处就地拒绝**：`PackPage.onFileChange` 先 `checkUploadFile(file)`，超限直接给中文原因并清空
  选择器，**一个字节都不读、不进解析**（`pack.tsx:245-256`）。
- 行数第二道闸在 worker 与兜底两条路上都查；超限整份拒绝，**绝不截断半张表**
  （截断会让审核结论建立在半张表上）。

### 2.2 解析移出 renderer

新增 `surface/workbook-parse.ts`（读取入口）+ `surface/workbook-worker.ts`（worker 入口）：

- `.xlsx`：renderer 只 `file.arrayBuffer()` 读字节，然后**转移所有权**给 worker；
  `XLSX.read` 与行遍历整段在 worker 线程执行，UI 线程不再被同步解析卡住。
- 兜底：环境无 `Worker`（jsdom/旧引擎）或 worker 起不来/报错（`file://` origin 限制）时，
  退回 renderer 内**同一份** `parseXlsxBuffer`（重新取一份字节，`File` 可重复读），并记住
  `workerBroken` 让后续文件直连兜底。选了 worker 而没有动 IPC/主进程，是因为任务把 F4 限定在
  `procurement-review` surface + engine，而 IPC 要改 `electron/main/ipc.ts`、preload 两处与
  `src/types/sparkii-api.ts`，blast radius 更大。
- `.csv` / `.txt`：本来就只有一次 `text()` + 一次逐行切分，保持原路径。

### 2.3 去掉三重物化（`engine/parse.ts`）

旧：`XLSX.utils.sheet_to_json(header:1)` → **AOA** → `aoaToCsv`（全量字符串拼接）→
`parseCsv`（重新按行切分 + 逐字段再拼）。

新：`rowsFromSheet(sheet)` —— 第 0 行当表头，其余行按下标取值直接产出
`Record<string, string>`，`aoaToCsv` 整段删除。

行对象形状**逐行等价**，含旧路径的两处边角行为（空 AOA 行丢弃、缺列补空串），
唯一差别是旧路径的**缺陷**：CSV 中间层按换行切分，单元格里含换行的行会被拆成两条垃圾行
（表头含换行则整张表错位）；新路径不再有这个问题 —— 这是修复，不是行为漂移，已在报告与
测试注释里写明。

### 2.4 解析耗时对照

样例：8 列 × 20 000 行、5.91 MB 的 `.xlsx`（`XLSX.write` 生成），Node 22 / 同一进程，
每个路径 5 次取中位数：

| 阶段 | 中位数 | 说明 |
|---|---|---|
| `XLSX.read` 独占（基线） | 1717 ms | 无法消除，F4 把它整体搬到 worker 线程 |
| 旧：`read` + AOA→CSV→`parseCsv` | 2200 ms | 两重物化 ≈ **484 ms** |
| 新：`read` + `rowsFromSheet` | 1919 ms | 一趟遍历 ≈ **201 ms** |
| **物化耗时** | **−283 ms（−58%）** | |
| **renderer 主线程阻塞** | **−1717 ms**（≈ 全部 `read` 时间） | 解析在 worker 里，UI 不再卡 |

产物核对（`vite build`，仅打包不启动）：`dist/assets/workbook-worker-*.js` 332.12 kB，
主包按 `new Worker(new URL('workbook-worker-*.js', import.meta.url), { type: 'module' })`
引用 —— worker 切分生效、可被单独加载。

### 2.5 保住的不变量

- `parse.ts` 导出签名不变（`parseCsv` / `parsePlanTable` / `parseFactTable` / `extractPlanNo` /
  `parseXlsxBuffer` / `rowsFromWorkbook`），新增的只有 `rowsFromSheet`；
  `evaluation` 与导出继续共用同一份行对象。
- 逐行一致由 `procurement-parse.test.ts` 的「F4 新旧解析路径逐行一致」对拍（旧路径在测试里
  原样复刻为基准），脏值覆盖：中文/数字/前导零/引号/逗号/空单元格/缺列/前后空格。

---

## 3. 测试

新增：

| 文件 | 钉住什么 |
|---|---|
| `apps/desktop/test/bid-writing-reload-reads.test.tsx` | 一次停顿 = 1 次 `project.json` + 1 次变更章读；未变章零读；全文视图跟随磁盘；状态机（改的章落草稿、其余不动）；回合结束整本对账 |
| `apps/desktop/test/bid-writing-entry-writes.test.ts` | 写类工具识别、读工具不误判、写失败不重读、绝对路径/`apply_patch` 补丁头、扫描游标（快照替换时退化） |
| `apps/desktop/test/procurement-workbook-upload.test.ts` | 超限不读内容；行数超限整份拒绝；`startPackWorkflow` 超限即失败且不触发分析；**主路径不在 renderer 同步解析（spy）**；worker 不可用/报错退回兜底；csv 仍受行数上限 |
| `apps/desktop/test/procurement-parse.test.ts`（追加） | 新旧路径逐行一致（含 `parsePlanTable` 输出一致）、空表/只有表头 |
| `apps/desktop/test/procurement-surface.test.tsx`（追加） | 上传处就地拒绝：`role="alert"` 带文件名与上限，文件不进槽、`arrayBuffer`/`text` 一次未调 |

回归（全绿）：

- bid-writing：`chapter-status`、`column-plan`、`denial`、`entry-writes`、`figure`、
  `material-import`、`outline-status`、`p2`、`polish-styles`、`polish`、`profile`、
  `project-list`(.ts/.tsx)、`reload-reads`、`requirements`、`save-outcome`、`send-feedback`、
  `session-generation`、`session-load`、`snapshot-save`、`surface`、`version-history`、
  `version-panel`、`wysiwyg` —— 24 个文件，245 个用例通过（逐对跑，去重后合计）。
- procurement：`engine`、`findings`、`isolation`、`parse`、`surface`、`workbook-upload`
  —— 6 个文件，69 个用例通过。

校验命令：

```
pnpm -r --if-present run typecheck      # packages/ui + apps/desktop（renderer & electron）全通过
eslint apps/desktop/agents apps/desktop/test  # 0 error；37 条 warning 均为改动前既有、不在本批文件
```

---

## 4. 残留与后续

1. **F3 的识别是"信号优先"**：写类工具认不出的写入（如 `bash` 重定向、未来的新工具名）在
   流式中不会立刻刷新状态，靠「回合结束整本对账」兜住。若后续出现只在流式中停住不结束的长
   任务，可再加"每 K 次停顿强制对账一次"的上限计数。
2. **F4 的 worker 依赖 `file://` 下能加载 module worker**：`dist/index.html` 本身已经是
   `<script type="module">`，同一套加载路径；万一被拦，`onerror → 兜底` 会让功能退化成今天的
   行为（只是没有线程收益），不会报错给用户。上线前建议在打包版里手工上传一张真表确认
   走了 worker（DevTools → Sources → Threads 应出现 `workbook-worker`）。
3. **上限是起点值**（10 MB / 5 万行，集中在 `engine/upload-limits.ts`）。真实采购包若出现
   合理的大表，改常量即可，两侧闸门自动同步。
4. F4 未动 `evaluation` / 导出链路，也未增加 IPC；如果之后要把解析彻底放到主进程，替换点只有
   `surface/workbook-parse.ts` 一处。
