# 现状盘点：标书写作的图表 / 表格 / 图片能力（只读）

- 日期：2026-12-03
- 范围：`apps/desktop`（Electron + React）、`packages/*`、`docs/`、`pnpm-lock.yaml`
- 分支：`YueDJ/audit-bid-writing-visuals`（base = `main`），**本次未修改任何代码文件，仅新增本报告**
- 方法：只读 grep + 读文件；未跑 typecheck / 测试套件
- 交付物形态：事实与 file:line，**不含方案建议**

---

## 结论速览

标书这条链路**不是「没有图表能力」**，而是「有一条只画架构/拓扑/流程/时序四类结构图的确定性管线，且它已经能进 Word」。
缺口集中在：图类型只有 4 种且布局是自研分层网格（无甘特/曲线/数据图表/截图/照片）、Word 里没有题注与图目录、正文段落里的强调与图内联不处理、字体与页面尺寸未按中文投标文件设置。

---

## Q1. 画图技术栈现状

**仓库里没有任何「绘图/图表/渲染」类的运行期依赖。** 全部命中项要么是文档论述，要么是被别的东西间接带进来的传递依赖。

| 关键词 | 结论 | 证据 |
| --- | --- | --- |
| `draw\.io` / `drawio` | **不是依赖**，是自研实现：手写 mxGraph XML 字符串 | `apps/desktop/agents/bid-writing/surface/figure-converter.ts:148-171`（`toDrawioXml` 直接拼 `<mxfile>`/`<mxGraphModel>`）；`figure-converter.ts:1-11` 头注释说明「emits draw.io mxGraph XML」 |
| `mxgraph` | **无 npm 包**；`pnpm-lock.yaml` 里 `mxgraph`、`drawio` 逐词 `grep -ci` 命中均为 0 | 对 `pnpm-lock.yaml` 逐词计数：`mxgraph` → 0、`drawio` → 0 |
| `mermaid` | 只有 `grok-mermaid@0.2.3`，是内嵌 pi 运行时的传递依赖，**应用源码 0 引用**；且设计上明确**否决** mermaid | `pnpm-lock.yaml:3595`（`@earendil-works/pi-coding-agent` 的 dependencies）；`grep -rn 'grok-mermaid' apps packages` → 无命中；否决见 `docs/superpowers/specs/2026-11-17-bid-writing-agent-design.md:236,241,531`（「不是 mermaid」「mermaid 文字图：是文本，不满足『图片图像』—— 不采用」） |
| `echarts` / `chart\.js` / `vega` / `plantuml` / `graphviz` | **无**，lockfile 逐词 `grep -ci` 命中均为 0 | 对 `pnpm-lock.yaml` 逐词计数：以上 5 个词各 0 |
| `playwright` | **devDependency，仅 e2e**，不进运行期 | `apps/desktop/package.json:53`（`"@playwright/test": "^1.62.1"`）；`pnpm-lock.yaml:84`；用例在 `apps/desktop/e2e/*.spec.ts` |
| `puppeteer` | **无** | lockfile 命中 0 |
| `sharp` | **无** | lockfile 命中 0 |
| `canvas` | 仅**间接**：`@napi-rs/canvas@1.0.8` 是 `pdfjs-dist` 的可选依赖；`canvas` 是 `jsdom` 的可选 peer（测试环境） | `pnpm-lock.yaml:6045`（`pdfjs-dist` optionalDependencies）、`pnpm-lock.yaml:2057-2059`（jsdom peer, optional） |
| `skia` | **无** | lockfile 命中 0 |
| 图片缩放 | 不自带库，用 Electron 自带 `nativeImage` | `apps/desktop/electron/main/image-resize.ts:1,39`（`nativeImage.createFromPath` → `resize` → `toPNG`/`toJPEG`） |

**实际画图能力来自哪里**：Electron 自带 Chromium 的离屏渲染 + 自研 SVG 生成，见 Q7。

---

## Q2. bid-writing 智能体的写作指示

### manifest.yaml / workflow.yaml / tools.yaml

- `apps/desktop/agents/bid-writing/manifest.yaml:14` 工具白名单：`read, write, edit, delete, move, document.read, knowledge.search, report.export`。**没有任何 render/draw/figure 工具**。
- `apps/desktop/agents/bid-writing/agent/tools.yaml:1-9` 同上 8 个工具，**无渲染工具**。
- `apps/desktop/agents/bid-writing/agent/workflow.yaml:3-5`：`engine: linear`，`steps: []`（custom surface 自管流程）。工作流层面**没有任何图/表步骤**。

> 结论：模型无法自己触发渲染。渲染是 UI 按钮触发的（`index.tsx:3110`「从对话生成图表」→ `generateFigure()`），不是工具。

### prompts/system.md（全文 20 行）

- `:1` 权威状态定义里已包含图目录：`（\`project.json\`、\`output/manuscript/*.md\`、\`output/figures/\`）`
- `:15` 唯一的图表写作指示：**「图表用结构化图描述（JSON），不直接输出图片像素或坐标；由确定性转换器生成 draw.io 源与渲染图。」**
- `:6`「正文以分章节 Markdown 为中间态；最终由用户主动点击导出 Word，不主动生成。」
- `system.md` 里**没有**出现「表格」二字：没有告诉模型何时用 Markdown 表格，也没有表格写法约定。

### skills/s*/SKILL.md

- `skills/diagram/SKILL.md:3` description：「为标书技术方案生成 draw.io 技术图（架构/拓扑/流程/时序）…」。`:24`「这是技术结构图，不是文生图；不要输出任何图片或图像描述。」
- `skills/diagram/SKILL.md:6-16` 规定输出 JSON schema：`type` ∈ `architecture|topology|flowchart|sequence`，`layout` ∈ `TB|LR`，`nodes[{id,label,group,items,icon}]`，`edges[{from,to,label}]`。
- `skills/diagram/SKILL.md:21-24` 规则：「不要给像素坐标，节点位置由布局器统一排布」「group 相同的节点归为同一分层」「icon 取 draw.io 技术图形库语义名」。
- `skills/chapter_draft/SKILL.md:16` 正文写作时的相应约束：「中文表达、技术图以图结构 JSON 描述（见 diagram skill），不要输出像素或坐标。」
- `skills/outline/SKILL.md`、`skills/requirement_check/SKILL.md`、`skills/requirements_extract/SKILL.md`：`grep -nE '图|表|表格'` **零命中**——大纲阶段不规划图表，自检阶段不检查图表。

### 关键词覆盖矩阵（原话命中）

| 主题 | 有没有写 | 证据 |
| --- | --- | --- |
| 图 / 插图 | 有（以 JSON 图结构形式） | `system.md:15`、`chapter_draft/SKILL.md:16` |
| 架构图 / 流程图 / 拓扑图 / 时序图 | 有，作为 diagram skill 支持的 4 种 `type` | `diagram/SKILL.md:6,21` |
| 表 / 表格 | **没有指示**（system.md 与 5 个 SKILL.md 均无「表格」写作要求） | `grep -nE '表格' apps/desktop/agents/bid-writing/agent/**` → 0 |
| 图片（照片/截图/素材图） | 否，且明确禁止「文生图」 | `diagram/SKILL.md:24` |
| 甘特图 | **全仓库零命中** | `grep -rn '甘特' --include=*.md --include=*.ts --include=*.tsx --include=*.yaml .` → 0 |
| 渲染 | 有，但只描述「由确定性转换器生成」，不作为工具 | `system.md:15` |

---

## Q3. 章节正文的格式与落盘位置

**格式：Markdown（GFM 子集），每章一文件，章内再按 `<!-- block:blk-x-y -->` 锚点切块。**

- 目录：`output/manuscript/<file>.md`。约定与读写都在 `surface/project-store.ts`：
  - `:129-143` `ensureSkeleton()` 建 `input`、`output`、`output/manuscript`、`output/figures`、`output/versions`、`output/final`
  - `:145-150` `readChapter()` → `output/manuscript/${file}`
  - `:153-158` `writeChapter()` → 同上
  - `:203`（chapter-status.ts）注释亦确认：「新章节的正文文件（相对 `output/manuscript/`）」
- 章节清单真相源：`project.json`（`chapters[{id,title,file}]`），见 `prompts/system.md:11-13`、`surface/project-store.ts` 全文。
- 块锚点格式：`surface/block-merge.ts:1-19`（`<!-- block:blk-3-2 -->` + 稳定 blockId，AI 只出块级补丁）；导出器会**跳过**锚点注释行 `docx-compile-service.ts:164`（`if (line.startsWith('<!--')) continue;`）。

**谁写**：
- 智能体：通过 `write`/`edit` 工具直接写 `output/manuscript/*.md`（工具来自 `manifest.yaml:14`）。
- 用户/界面：`saveChapter()`（`surface/index.tsx:2284-2319`）→ `writeChapter()`，实际写盘调用在 `project-store.ts:153`。
- 生成图表时立刻把图引用写回章节：`surface/index.tsx:2566-2581`（`generateFigure` 拼 `\n\n![title](figures/fig-<ts>.png)\n` 后立即 `writeChapter`，注释写明「Persist the image reference immediately so a later export … sees it」）。

**谁读**：
- 编辑区 WYSIWYG：`surface/wysiwyg.tsx:11-12`（`react-markdown` + `remark-gfm`），`:189-204` 用自定义 `img` 组件渲染可视块。
- 导出：`surface/index.tsx:2458-2463`（工作台导出）、`:2238-2243`（列表页导出）。
- 版本快照 / 恢复：`surface/index.tsx:2496-2499`（恢复前读全部章节）；`surface/version-store.ts`。

**图片引用语法现在是否被支持：支持，且已有代码处理。**
- 写入侧：`index.tsx:2566` 生成 `![<标题>](figures/<name>.png)`。
- UI 侧：`wysiwyg.tsx:36-46` 把 `figures/<name>.png` 映射为 `output/figures/<name>.png`，经 `workspaceReadBytes`（P1 fenced）读字节 → Blob → `<img>`；`:46` 注释明确「same mapping used by the compiler in ipc.ts」。
- 导出侧：`ipc.ts:1026-1029` 同一映射（`figures/` → `output/figures/`，其余 → `output/manuscript/`）。
- 语法边界见 Q5：只有**独占一行**的 `![alt](ref)` 会被识别。

---

## Q4. docx 导出器逐项支持矩阵

实现：`apps/desktop/electron/main/security/docx-compile-service.ts`（429 行，`compileDocx` 在 `:258`）。
依赖：`docx` **`^9.7.1`，lockfile 实解 `9.7.1`** — `apps/desktop/package.json:42`、`pnpm-lock.yaml:56-58`（desktop importer）、`pnpm-lock.yaml:1547`（包记录）、`packages/connectors/package.json:8` + `pnpm-lock.yaml:181-185`（另一处使用）。另有 `docx-preview ^0.4.0` 仅用于**读** docx 预览（`apps/desktop/agents/tender-radar/surface/components/document-preview.tsx:100-102`、`contract-review/surface/DocumentPreview.tsx:83-85`），不参与导出。

| 项 | 支持 | 证据 |
| --- | --- | --- |
| 段落 / 标题样式 | **支持（走 docx 内置样式）**：`TITLE`、`HEADING_1..4`，`#`~`######` 截到 4 级 | `:324`（标题页）、`:357-365`（heading 映射）、`:181`（`Math.min(4, …)`） |
| 字号 / 中文字体 | **不支持**：全文件除表格内 `code` 用 `Consolas`（`:281`）外，**没有任何 `font`/`size`/`sz` 设置**；无 `Document.styles` 覆盖 | `grep -nE 'font|sz:|size:' docx-compile-service.ts` → 仅 `:281` |
| 页面尺寸 / 页边距 | **不支持**：无 `PageSize`、无 `page.margin`；A4 只以常量注释体现（表格宽度基准） | `:52-53`（`/** A4 portrait body width in twips (11906 - 2 * 1440). */ const TABLE_WIDTH_DXA = 9000;`），全文无 `PageSize`/`margin` |
| 真表格 `w:tbl` | **支持** | `renderTable` `:292-321`；测试断言 `<w:tbl>`、`<w:gridCol>`×3、`<w:tblBorders>`（`test/docx-export-format.test.ts:36-49`） |
| └ 表头重复（跨页） | **支持** | `:295` `tableHeader: ri === 0`；测试 `docx-export-format.test.ts:47`（断言 `<w:tblHeader`） |
| └ 合并单元格（gridSpan/vMerge） | **不支持** | 全文件无 `gridSpan`/`vMerge`/`columnSpan`/`rowSpan` |
| └ 列宽 | **支持（自动按内容长度分配，固定布局）** | `columnWidths()` `:241-253`（东亚字符按 2 倍宽计，最小 720 twip，总宽 9000）；`:308-310` `WidthType.DXA` + `TableLayoutType.FIXED` + `columnWidths` |
| └ 边框 | **支持（统一灰色细线）** | `:312-317` 六向 `BorderStyle.SINGLE, size: 4, color: '808080'` |
| └ 表头底色 / 对齐 | **支持** | `:298` 表头 `shading F2F2F2`；`:300` `alignOf()` 由 Markdown 分隔行 `:---:` 推导（`:104-115`） |
| 图片插入 | **支持，但只支持 PNG** | `:379-383` `new ImageRun({ type: 'png', … })`；`type` 硬编码 `'png'` → **jpg/svg 不支持** |
| └ 宽高 | **支持，但只有像素级缩放**：读 PNG IHDR 取原始像素，按 `min(1, 620/w)` **只缩不放** | `:56-66`（`imageSize`，仅解析 PNG IHDR）；`:374-375`；`:382` `transformation: { width, height }`；非 PNG 兜底 600×300（`:374`） |
| └ 居中 | **支持** | `:377-378` `alignment: AlignmentType.CENTER`（图片单独成段，前后无文字） |
| └ alt 文本 | **支持**（写进 `altText`，不是可见题注） | `:383` |
| 题注 / 图号（「图 1-1」「表 1-1」） | **不支持**：图片段落后**不追加任何段落**；全文件无「图」「表」编号逻辑 | `:371-386`（image 分支止于 `break`）；`grep -nE '图 |表 |caption|题注' docx-compile-service.ts` → 0 |
| 图目录 / 表目录 | **不支持** | 只有标题目录：`tocEntries()` `:215-224` 仅收集 `kind === 'heading'` |
| 目录（正文目录） | **支持，但是静态清单**：只列标题文字、无页码、无 TOC 域 | `:9-11` 头注释明说「static list of headings, no page numbers and no TOC field」；`:329-343` 生成；`:329` `hasToc = toc.length > 1` |
| 页眉 | **不支持**（无 `Header`） | 仅 `Footer`：`:403-415`；导入列表 `:265-267` 无 `Header` |
| 页脚 / 页码 | **支持**：`第 X 页 / 共 Y 页`，`PAGE`+`NUMPAGES` 域；封面（首页）隐藏 | `:403-415`（`PageNumber.CURRENT` / `TOTAL_PAGES`）；`:417-421` `titlePage: true` + `footers.first` |
| 分页控制 | **支持**：标题/段落/图片/列表前分页、正文首页另起页 | `:348-354`（`firstBody`/`breakBefore`）、`:364`/`:378`/`:390`/`:396`（各类块的 `pageBreakBefore`） |

**同一仓库里还有第二个 docx 生成器（不走标书链路）**：`packages/connectors/src/report/index.ts:22` `buildReportDocx`，只支持 `sections[{heading, body, table}]`，表格 `WidthType.PERCENTAGE`（`:30`），**无图片、无目录、无页脚**，且 `report.export` 走审批（`:69-70`「写操作，需审批」）。`bid-writing` 的工具白名单里含 `report.export`（`manifest.yaml:14`），但设计与实现都明确不复用它做标书导出（`docs/superpowers/plans/2026-11-17-bid-writing-agent-technical-design.md:18,101`）。

---

## Q5. 正文 Markdown → docx 转换器处理了哪些语法

解析入口 `parseManuscript()` `docx-compile-service.ts:147-198`；块类型定义 `:39-44`。

| Markdown 语法 | 处理 | 证据 |
| --- | --- | --- |
| 章节标题（来自 `sections[].title`） | → 一级标题 | `:150-151` |
| `<!-- ... -->` 锚点注释 | 跳过 | `:164` |
| **表格** | → 真表格，但要求**完整**：首行 + 分隔行 + 列数完全一致 | `:130-145`（`parseTableBlock`）；`:166-170` 调用；`:126-128`「Half-formed tables … return null so the caller keeps the raw lines as paragraphs」 |
| └ 竖线转义 `\|` | 支持 | `:70-101`（`splitTableRow`） |
| └ 对齐 `:---:` | 支持，映射到单元格段落对齐 | `:104-115`（`parseSeparator`）；`:300` |
| └ 单元格内 `**粗体**` / `` `代码` `` | 支持 | `cellRuns()` `:274-285`；`:301` |
| └ 单元格内换行 / 合并 / 嵌套表 | 不支持 | 无对应代码 |
| **图片** `![alt](ref)` | 支持，但**必须独占一行**（正则 `^…$`） | `:173-177`：`const img = /^!\[([^\]]*)\]\(([^)]+)\)$/.exec(line)` |
| └ 行内图片（「如图 ![](x) 所示」） | **不支持**：整行退化为普通段落，字面 markdown 落进 Word | 同上（锚定正则）；`:394-398` default 分支 |
| **标题** `#`~`######` | 支持（截到 4 级） | `:179-190` |
| └ 章内重复自身章标题 | **丢弃**（避免同一行字出现两次） | `:186`；`plainHeadingText` `:202-208` |
| **无序列表** `-` / `*` | 支持，但**只是文本前缀 `• `**，不是 Word 列表样式 | `:191-194`；`:388-392`（TextRun 在 `:391`） |
| **有序列表** `1.` | **不支持**（退化为段落，序号按字面文本保留） | 无 ordered-list 分支 |
| **强调** `**bold**` / `*italic*` / `` `code` ``（正文段落里） | **不支持**：段落与列表用 `new TextRun({ text: block.text })` 原样输出，星号会落进 Word | `:394-398`（default，TextRun 在 `:398`）、`:388-392`（bullet）——与表格单元格的 `cellRuns` 不同 |
| **链接** `[x](y)` | **不支持**（字面输出） | 无 link 分支 |
| **代码块** ``` ``` ``` / 引用 `>` / 分隔线 `---` | 不支持，逐行当段落 | 无对应分支 |
| **空行** | 跳过（不做空段） | `:162` |

---

## Q6. 资产目录约定

- 骨架创建（唯一权威定义）：`apps/desktop/agents/bid-writing/surface/project-store.ts:129-143`
  ```
  input
  output
  output/manuscript      ← 章节正文 *.md
  output/figures         ← 图表资产（.drawio / .json / .png）
  output/versions        ← 版本快照
  output/final           ← 导出产物（投标文件.docx）
  ```
  注释原话（`:129`）：「Ensure the workspace skeleton (input/output/manuscript/figures/versions/final) exists.」
- `output/assets`、`output/attachments`、`output/media` 之类：**不存在**，代码里零命中（`grep -rn "output/assets\|output/attachments"` → 0）。
- `output/figures/` 是**图表专用**固定目录，命名 `fig-<Date.now()>`：
  - `index.tsx:2555-2562` 一次生成落三份：`output/figures/<name>.drawio`（源）、`.json`（可点编辑的结构化 spec）、`.png`（渲染图）
  - `index.tsx:2603-2608` 编辑后重写同一组文件
  - 引用进正文时写相对路径 `figures/<name>.png`（`index.tsx:2566`）
- `input/` = 项目私有资料；导入时原字节 + 解析文本并列：`surface/material-import.ts:177-193`（写原文件）、`:106`、`:63`（`input/招标文件.pdf` → `input/招标文件.pdf.md`）、`:223`（`input/manifest.md` 索引清单）。
- `input/requirements.json` = 投标要求清单（`prompts/system.md:5,17`；`skills/requirements_extract/SKILL.md:15`）；`input/requirements.md` = 用户手填的补充写作要求（`skills/requirements_extract/SKILL.md:11`；`index.tsx:1376,2061`）。
- 导出产物路径硬编码：`output/final/投标文件.docx`（`index.tsx:2244`、`index.tsx:2466`、`ipc.ts:1046` 默认值）。

---

## Q7. Electron 渲染 / 截图能力（现成，且已在用）

| 能力 | 有无 | 证据 |
| --- | --- | --- |
| `BrowserWindow({ show: false })` | **有**（两处） | 主窗口 `electron/main/index.ts:236,244`；离屏渲染窗 `electron/main/security/electron-svg-renderer.ts:12-16` |
| `offscreen: true` | **有** | `electron-svg-renderer.ts:16`（`webPreferences: { offscreen: true, nodeIntegration: false, contextIsolation: true }`） |
| `capturePage()` | **有**，按 `width*scale` 区域截图 | `electron-svg-renderer.ts:27-29`（`win.webContents.capturePage({x,y,width:round(w*scale),height:round(h*scale)})`） |
| 高分辨率做法 | **有**：用 `setZoomFactor(scale)` 让文字以真实像素重排（而不是放大位图） | `electron-svg-renderer.ts:24-26`；`:23-24` 注释「text stays crisp (a plain 1x→2x upscale would blur Chinese labels)」 |
| 默认倍率 | **2x** | `render-diagram-service.ts:82`（`const scale = req.scale ?? 2`） |
| `dataURL` / data: URL 载入 HTML | **有**（`data:text/html`，非 base64） | `electron-svg-renderer.ts:20`（`win.loadURL(\`data:text/html;charset=utf-8,${encodeURIComponent(html)}\`)`） |
| `printToPDF` | **无**（全仓库 0 命中） | `grep -rn 'printToPDF' apps packages` → 0 |
| `nativeImage` | **有**（缩放、托盘/图标） | `image-resize.ts:1,39`；`electron/main/index.ts:1,68` |
| 整条链路 | `renderDiagram` IPC：SVG 字符串 + 可选 draw.io XML → PNG Buffer → tEXt 内嵌源 → 经 P1 `writeBytes` 落盘 | `ipc.ts:988-1011`（handler）；`render-diagram-service.ts:72-90`（service）；`render-diagram-service.ts:45-57`（`embedSourceXml`，keyword `mxfile`） |
| 尺寸上限 | 单边夹在 1..4096 | `render-diagram-service.ts:62-70`（`svgDimensions`） |
| 测试 | 有单测（注入 fake renderer，不真起 Chromium） | `test/bid-writing-figure.test.ts:1-40` 起 |

> 事实：应用自身的 Chromium **已经**被用作「HTML/SVG → 高分辨率 PNG」的渲染器，无需引入新环境；当前唯一调用方是图表生成。

---

## Q8. 字体与打印约束（Word 输出）

- 标书导出器：**零字体设置、零页边距、零页面尺寸**。
  - `docx-compile-service.ts:265-267` 解构的 `docx` API 里没有 `Document` 的 `styles`，`:417-421` 建 `Document` 时只传 `sections[0].properties.titlePage` 与 `footers`（`:420`）。
  - 唯一的字体痕迹是表格单元格内 `code` 的 `Consolas`（`:281`）。
  - A4 仅作为**表格宽度基准**出现：`:52-53`（`A4 portrait body width in twips (11906 - 2 * 1440)` → `TABLE_WIDTH_DXA = 9000`）。
  - 结果：正文落到 `docx@9.7.1` 默认样式，没有「宋体小四 / 黑体三号」这类投标文件常见规格。
- 图表 SVG 里的字体是硬编码 `font-family="Microsoft YaHei, sans-serif"`，用于中文标签：`figure-converter.ts:120,133,138,140`。
- 「格式要求」只在**数据层**存在，没有被消费成 docx 格式：
  - `requirements-store.ts:12,77,122` 有 `kind: 'format'`（`v.includes('格式')||'目录'`）；
  - `skills/requirements_extract/SKILL.md:64` 要求模型标注 `format` 类要求；
  - 但全仓库没有把 `kind==='format'` 映射成字体/页码/页边距的代码（`grep -rn "'format'" surface/*.ts*` → 仅类型、KINDS 列表、`normalizeKind`）。
- 其他智能体**手写 docx XML** 时确实设过中文字体（可作对照，非标书链路）：`apps/desktop/agents/contract-review/surface/report-docx.ts:199,279`、`apps/desktop/agents/procurement-review/surface/report-docx.ts:222,302`（`w:rFonts w:eastAsia="微软雅黑"`）。

---

## Q9. 并发 / 性能风险点（只看不动）

1. **导出是「串行读全部章节 → 一次性全量编译 → 单次写盘」，没有任何缓存或增量。**
   - 工作台导出：`index.tsx:2458-2463` `for (const ch of activeProject.chapters) { … await readChapter(…) }` —— 每章一次 P1 IPC（含准入 + 审计），**串行**；随后 `:2464` 一次 `compileDocx`。
   - 列表页导出同形：`index.tsx:2238-2243`。
   - 主进程侧 `compileDocx` 先 `parseManuscript(sections)` 全量重解析（`docx-compile-service.ts:270`），全部块塞进 `children[]`（`:323`），最后一次 `Packer.toBuffer`（`:424`）——**整份文档在内存里一次成型**，无流式、无进度回调、无分章写盘。
2. **图片是逐个串行读的**：`ipc.ts:1025-1033` 对 `req.images` 每条 `await workspaceFiles.execute('readBytes', …)`。章里十几张图 = 十几次串行 fenced 读 + 准入 + 审计。引用来源是正则扫全部 Markdown（`index.tsx:2462`、`:2242`），**同一张图被多章引用只去重一次**（`Set`），这点是好的。
3. **每张图生成都会新建并销毁一个 BrowserWindow**，且含固定等待：
   - `electron-svg-renderer.ts:12-16`（新建 `offscreen` 窗口）→ `:20` `loadURL` → `:22` `setTimeout(60)`（「Allow fonts/layout to settle」）→ `:24-26` 若 `scale!==1` 再 `setZoomFactor` + `setTimeout(40)` → `:27` `capturePage` → `:32` `win.destroy()`。
   - 即每图 ≈ 窗口启动 + 100ms 固定睡眠；十几张图串行 = 明显可感的等待，且没有复用窗口、没有并发。
4. **生成一张图 = 4 次串行 IPC**：`.drawio` 写（`index.tsx:2557`）、`.json` 写（`:2558`）、`renderDiagram`（`:2559`，内部再包一次 `writeBytes`，`ipc.ts:1002-1005`）、`writeChapter`（`:2573`）。编辑后重渲染同样是 3 次串行（`:2603-2608`）。
5. **没有并发上限/批处理**：`ensureSkeleton` 是唯一做过并行化的地方（`project-store.ts:139-142` 注释「Parallel cuts six serial admission+audit round trips」，`Promise.all` 在 `:141`）。
6. **版本快照/恢复也是整章循环**：`index.tsx:2496-2499`（恢复前把所有章节内容读进 `current{}`）。

---

## 附：本次未覆盖（明确说明，避免误读）

- 未打开真实项目工作区的 `.docx` 产物做目视核对，也未跑导出（只读盘点，按任务约束未执行构建/测试）。
- `docx@9.7.1` 的默认页面尺寸与默认正文字体来自库默认 `styles.xml`（`node_modules` 在本 worktree 未安装，无法读出实证），因此 Q4/Q8 只声明「代码里未设置」，不声明文档实际渲染成什么字号。

---

> 来源：`fireworm/docs/superpowers/reports/2026-12-03-bid-figure-inventory.md`（worktree `YueDJ/audit-bid-writing-visuals`，commit 4e8ba30）。任务书写的 butterfish 路径下不存在此文件，改从 fireworm 复制，正文未改。
