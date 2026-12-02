# 文档导入解析保留表格结构：docx / xlsx 输出 GFM 表，PDF 如实说明不支持

base `6977f53`（分支 `YueDJ/docparse-tables-2`）。
功能 commit：`9db7055` — `feat(connectors): keep table structure when parsing docx and xlsx`（本报告为紧随其后的 docs 提交）。
接手说明：原 worker 遇 hostFault 中断，工作区已有 `html-markdown.ts` / `native-markdown.ts` / `index.ts` / `document-tables.test.ts` 未提交改动；本次续做在其基础上补完（嵌套表降级、caption 保留、typecheck 修通、用例扩充），未重写。

## 1. 转换口径

旧行为：docx 走 `mammoth.extractRawText`，表格被拍平成「一格一行」；xlsx 走 `sheet_to_csv`，表头与数据无区分。两者都丢结构。

现在（`packages/connectors/src/document/`）：

- **docx** → `docxToMarkdown(buf)`：`mammoth.convertToHtml`（`convertImage` 返回 `{ src: '' }` 占位，避免把 base64 图片内联进 HTML）→ 本地 `htmlToMarkdown`（`html-markdown.ts`，栈式解析 + 轻量树渲染，无新增依赖）。
  - 有 `<table>`：表格输出 GFM 表 = **首行当表头** + `---` 分隔行 + 其余数据行；正文段落/标题/列表/表格按 HTML 原顺序渲染，块之间空一行，因此文档里「表前正文 → 表 → 表后正文」的顺序不变。
  - 没有 `<table>`：**退回 `extractRawText`，与旧版逐字一致**（用例直接与 mammoth 原值 `toBe` 比较）。
  - 单元格内多段落用 `<br>` 连接（否则 GFM 表格会被换行截断）；单元格内 `|` 转义成 `\|`。
  - 图片不落文本（与 `extractRawText` 一致，避免正文出现 base64）。
  - 嵌套表：GFM 没有表内表语法，降级为逐行文本（单元格用 `/` 分隔、行用 `<br>` 连接），例如 `子项 / 金额<br>人工 / 10`，文字不丢、不产生非法的嵌套 `|`。
  - `<caption>`：作为表格前的一行文本保留。
- **xlsx** → `workbookToMarkdown(wb)` / `sheetToMarkdown(sheet, name)`：每个 sheet 一段 `## 表名` + 一张 GFM 表，sheet 顺序按 `wb.SheetNames`。
  - 首行当表头；空 sheet（无 `!ref` 或全空）输出 `## 表名` + `（空工作表）`，不会整段消失。
  - 尾部全空行删掉、尾部全空列裁掉（至少保留 1 列），避免 `|  |  |  |` 大尾巴。
  - 取值顺序：`w`（格式化文本）→ `v`（字符串/数字/布尔）→ `Date` 转 ISO → 公式原文 `=…`。**公式单元格优先输出缓存值**（如 `2400`），不输出 `=B2*C2`。
- **pdf**：不变，仍是文本层抽取，见第 3 节。

两条入口共用同一套转换器，`kind` / `engine` / `meta` 语义未变：

| 入口 | docx | xlsx | 返回 |
|---|---|---|---|
| `parseDocument(path)`（`document/index.ts`） | `docxToMarkdown(buf)` | `workbookToMarkdown(XLSX.read(buf))` | `kind:'docx'/'xlsx'`, `engine:'native'`, `meta:{fileName}` |
| `apps/desktop/electron/main/document-read.ts` `nativeDocument()` | 落到 `parseDocument` | `xlsxToMarkdown(path)` | 同上 |

`xlsxToMarkdown(path)` 与 `parseDocument(path)` 对同一文件输出完全相同，用例里有断言（防止两条路径再次分叉）。

## 2. 合并单元格策略（GFM 无合并语法，只能降级）

- **xlsx**：按 `!merges` 把**左上角的值填充整个合并区域**，其余格子不再为空 → 文字不丢、行列不位移。用例：`评分办法` 横向合并 3 列后输出 `| 评分办法 | 评分办法 | 评分办法 |`。
- **docx**：按 `colspan` / `rowspan` 建网格占位，文字留在起始格，被覆盖的格子**留空**，后续单元格不位移（不重复文字、不丢字）。用例：横向合并表头输出 `| 合并表头 |  | C1 |`，纵向合并续行输出 `|  | Y |`。
- 两者刻意不同：docx 的 `CONTINUE` 单元格本身是真空格，填充会和原表语义冲突（无法区分「合并继承」与「真空值」）；xlsx 的 `!merges` 是显式元数据，填左上角值才符合 Excel 阅读习惯。下游做数值校验时要按这个差异解读空格。

## 3. PDF 限制（如实写明）

PDF 只做文本层抽取，**不支持表格结构**：

- `document-read.ts` 路径用 `pdfPagesToMarkdown(pages)` → `# 第 N 页` + 文本；
- `parseDocument` 的 pdf 分支用 pdfjs 逐页 `content.items.map(str).join(' ')`；
- 表格的单元格会被拍平成一行文字，同一行的多列粘连、跨行无法还原。评分表/报价表若要结构化，需要走 structure 解析或 OCR，本次不涉及，也未伪造任何表格输出。

## 4. 测试清单（`packages/connectors/test/document-tables.test.ts`，11 例，fixture 均用 `docx` / `xlsx` 现场生成）

docx（`docx` 包 Packer 生成，写入系统临时目录）：

1. `keeps table structure as a GFM table in document order` — 表头 + 2 数据行；断言 `| 项目 | 分值 | 说明 |`、分隔行、数据行，且「表前正文 < 表 < 表后正文」；`kind/engine/meta` 不变。
2. `degrades col/row span without losing text or shifting cells` — `columnSpan` 与 `verticalMerge` 两处，断言占位留空且格子不位移。
3. `stays equivalent to extractRawText when the docx has no table` — 与 mammoth 原值 `toBe` 全等，且不含 `|`。
4. `degrades a nested table to text instead of nesting GFM tables` — 嵌套表变 `子项 / 金额<br>人工 / 10`，且全文不出现 `\|`。
5. `keeps heading, list and table order in one document` — 标题 / 列表 / 表格 / 尾段顺序单调递增。
6. `keeps caption text when an html table has one` — `htmlToMarkdown` 保留 caption 文字。

xlsx（`xlsx` 包 `aoa_to_sheet` 生成）：

7. `renders one markdown table per sheet with the sheet name heading` — 两个 sheet、含空单元格；断言 `## 评分表` / `## 报价表` 顺序与 `| 工期得分 | 20 |  |`。
8. `fills merged cells from the top-left value and keeps every cell` — `!merges` 横向合并按左上角值填满。
9. `serves the document-read.ts path through xlsxToMarkdown identically` — `xlsxToMarkdown(path) === parseDocument(path).text`。
10. `does not lose a sheet that only holds a single row` — 单行 sheet 仍输出表名 + 表。
11. `writes formula results and trims empty trailing columns` — 公式单元格输出缓存值 `2400`、不出现 `=B2*C2`、空尾列被裁掉（不出现 `|  |`）。

## 5. 验证

- `pnpm -r --if-present run typecheck`：`packages/ui` ✅、`apps/desktop`（renderer + electron）✅。（`packages/connectors` 无 typecheck 脚本，其源码由 desktop 的 tsconfig 覆盖；接手时这里有 4 条 TS 错误，已修：`HtmlNode` 文本节点改用类型守卫收窄、`imgElement` 返回 `{ src: '' }`。）
- `npx eslint packages/connectors/src/document packages/connectors/test/document-tables.test.ts`：0 error / 0 warning。
- 套件（每次最多 2 个，均通过）：
  - `document-tables` **11**；
  - `document.test` + `document-host.test` **3**；
  - `document-quality.test` + `document-route.test` **11**；
  - `apps/desktop/test/ipc.test.ts` **194**；
  - 追加回归：`apps/desktop/test/document-read.test.ts` + `workflow-document-read.test.ts` **19**。
- 未启动 Electron / dev server；临时 probe 文件已用 `git clean -f <path>` 清掉，未进仓库。

## 6. 真机待验点

1. 取一份真实招标文件（评分表 + 多级合并表头 + 图片），`document.read` 输出里表格是 GFM 表，表格前后的正文顺序与原文一致，图片位置不留 base64。
2. 取一份**无表格**的旧合同 docx，输出应与升级前逐字相同（这是「无表格文档等价」的口径）。
3. 取一份真实报价 xlsx（合并表头 + 日期列 + 公式列 + 多 sheet）：每个 sheet 一张表、表名正确、公式列显示缓存值、日期列不变成序列号或 ISO 长串。
4. 耗时：docx 现在先 `convertToHtml`，无表格时再跑一次 `extractRawText`（两次解析换等价性），在 20–50 页文档上看主进程 `document.read` 时延是否可感；若明显变慢，再改成「只解析一次 + 从 HTML 还原纯文本」。
5. PDF 抽出来仍是拍平的文本，需人工确认这是期望行为（表格结构化不在本次范围）。

## 7. 遗留

1. **表头靠「首行」**：GFM 语法要求分隔行，无表头的表格会把首行数据当表头渲染（文字不丢，只是语义上错位）。
2. **docx 横向合并会留下空格**：合并表头降级成 `| 合并表头 |  | C1 |`，列数变多、空列存在，下游要按「空格 = 合并覆盖」理解。
3. **有表 docx 不再逐字等于 `extractRawText`**：段落空白被 normalize、列表加了 `-`、标题加了 `#`，只保证文字不丢与顺序不变；只有无表格文档才逐字等价。
4. **PDF 两条路径输出格式仍不一致**：`parseDocument` 是纯拼接，`document-read` 加了 `# 第 N 页`，本次未统一（不影响表格功能）。
5. **未转义 Markdown 特殊字符**：只转义了表格内 `|`；段落文本以 `#`/`*`/`_` 开头时会被下游渲染器当成标题/强调（文字不丢）。
6. **`sheetToMarkdown` 的 fill 语义**：合并区域被复制成相同的值，与「真空值」不可区分，做小计/去重时需要知道这一点。
