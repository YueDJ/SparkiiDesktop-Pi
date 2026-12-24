# T2 spike：docx 表格 / 页眉页脚 / 修订与预览定位（W0）

- **日期**：2026-12-24
- **范围**：按 spec §5.4 T2 验证 docx → `ParsedDocument.text` / `DocumentStructure`、表格行列/合并单元格、docx-preview DOM 文本匹配定位的可行性；**不实现 W2 业务代码**。
- **结论先行**：
  1. **`structure.text === ParsedDocument.text` 4/4 通过**——但必须按 spec §4.2.1 的 **canonical-text-first** 策略构建：有表格走同一 `mammoth.convertToHtml → htmlToMarkdown` 管线；无表格走 `extractRawText` 切段落。**不能**对所有 docx 一律用 `convertToHtml` 构建 structure（02/03/04 会因脚注列表/末尾换行导致 `structure.text !== ParsedDocument.text`，见 §4）。
  2. **表格行/列/合并单元格模型 4×3 与源 docx 一致，表格重建可行**（`DocumentTable` 需保留 `rowSpan/colSpan` 且从 HTML DOM 解析，不能从 GFM Markdown 反推）；本 T2 **不需要**触发「表格降级为段落」回退，W5 可保留 B8 表格重建要求。
  3. **docx-preview DOM 按规范化文本唯一匹配可行**（当前 `DocumentPreview` 选项 4/4 fixture、全部测试 quote 命中），但 W2 必须落实 3 条归一化纪律（§5.3）：候选块限定正文 `article`（排除 header/footer/footnote 容器）、剔除脚注引用 `<sup>` 标记文本、保持 `renderChanges:false`（若开启 `renderChanges:true` 则匹配/高亮前必须剔除 `<del>` 子树）。
  4. **发现 spec 需补充的实现约束（非阻塞，不改产品口径）**：无表格 docx 的 `convertToHtml` 不是 canonical text 的来源；脚注引用会打断 quote 跨标点连续匹配；页眉/页脚/脚注正文不进 `ParsedDocument.text`（也不进 `structure.blocks`），不得伪造锚点。

## 1. 依赖版本与命令

- 仓库依赖：`docx@9.7.1`（`apps/desktop`）、`mammoth@1.12.2`（`packages/connectors`）、`docx-preview@0.4.0`（`apps/desktop`）、`jsdom@30.0.1`（`apps/desktop`）、`esbuild@0.28.2`（`apps/desktop`，探针用于临时打包 `native-markdown.ts`/`html-markdown.ts`，不改仓库依赖）。
- 生成 fixture（docx）：
  ```bash
  node apps/desktop/test/fixtures/contract-review/spike/docx/generate-fixtures.mjs
  ```
- 运行探针（读取 4 个 fixture，写 `t2-results.json` 并打印）：
  ```bash
  node apps/desktop/test/fixtures/contract-review/spike/docx/run-spike.mjs
  ```
- 探针物证：同目录 `t2-results.json`（逐 fixture 哈希、两种 structure 策略结果、源/HTML 表格矩阵、DOM 匹配计数）。

## 2. Fixtures 与 SHA-256

| 文件 | 用途 | 字节 | SHA-256 |
|---|---|---:|---|
| `01-table-merged.docx` | 4×3 表格；1 个纵向合并（`rowSpan:2`）、1 个横向合并（`columnSpan:2`） | 9001 | `3dcfbe49e29e5fbc2214f0db76ce1a79997a5cfface9e942a1301bed5efb6e18` |
| `02-header-footer-footnote.docx` | 页眉 + 页脚 + 脚注引用（`FootnoteReferenceRun(1)` + footnote 正文） | 10531 | `4434af4f124bd4049c8a112db56a69a1f137231384267fe2ebc57330a1c96178` |
| `03-tracked-changes-comments.docx` | `w:ins`（30 日）+ `w:del`（15 日）+ 批注 `comments.xml`；`features.trackRevisions:true` | 9082 | `675d14fc91672baed6a614df6513630901fda91882de5442ab1d7dfa7307cff0` |
| `04-plain-paragraphs.docx` | 纯段落、无表格/页眉/修订 | 8857 | `0a5a953a962adefe89417f251484f532f247d5f7a2b5a4fcd13835b0e82ee5e3` |

> `generate-fixtures.mjs` 仅用 `docx@9.7.1` 声明式生成；时间字段固定为 `2026-12-24T10:00:00Z`（comments/revisions），但 docx 包自身可能写入当前时间属性，重新生成哈希可能变化；以本表已提交文件哈希为准。

## 3. 每 fixture 结果

### 3.1 `01-table-merged.docx`（含合并单元格/多行多列表格）

| 项 | 结果 |
|---|---|
| `docxToMarkdown` vs `mammoth.convertToHtml → htmlToMarkdown` | **逐字相等**（191 chars；有表走 HTML 管线） |
| `docxToMarkdown` vs `extractRawText` | 不相等（145 chars；extractRawText 把表格拍成逐行文字，无 GFM 结构） |
| 原始 `text` | `# 01 表格与合并单元格夹具\n\n第一条 合同标的与价款\n\n\| 序号 \| 设备名称 \| 金额（元） \|\n\| --- \| --- \| --- \|\n\| 1 \| 服务器主机 \| 12,000 \|\n\|  \| 配套机柜 \| 3,000 \|\n\| 合计 \|  \| 15,000 \|\n\n第二条 交付与验收\n\n交货日期为 ...` |
| `structure.text === ParsedDocument.text` | **通过**（HTML 管线同源，逐字一致） |
| 源 docx 表格 | 4 行、`<w:gridCol>` 3 列；每行 `<w:tc>` 数 `[3,3,3,2]`（第 3 行含 `vMerge` continue 占位）；`vMerge restart`×1、`vMerge continue`×1、`gridSpan=2`×1 |
| mammoth HTML 表格 | 4 行、3 列；`rowspan="2"`×1（“1”）、`colspan="2"`×1（“合计”）；每行 `td/th` 数 `[3,3,2,2]` |
| 展开矩阵比对（4×3） | **完全一致**：`[序号,设备名称,金额（元）] / [1,服务器主机,12,000] / ["",配套机柜,3,000] / [合计,"",15,000]` |
| 说明 | GFM Markdown 没有合并语义，`htmlToMarkdown` 用空单元格占位（见原始 text）；因此 `DocumentTable` 必须从同一 HTML DOM 生成并保留 `rowSpan/colSpan`，不能从 Markdown 反推。`DocumentBlock(kind='table')` 的 `charStart/charEnd` 可指向 canonical text 的 GFM 表区间；单元格 offsets 可在该区间按文本顺序定位（本探针已验证可映射）。 |

### 3.2 `02-header-footer-footnote.docx`（页眉/页脚/脚注）

| 项 | 结果 |
|---|---|
| `docxToMarkdown`（无表→`extractRawText`） | 86 chars：只含正文标题/条款/段落，**不含**页眉、页脚、脚注正文、脚注编号 |
| `convertToHtml → htmlToMarkdown` | 147 chars：HTML 里 mammoth 额外生成 `<sup><a href="#footnote-1">[1]</a></sup>` 与文末 `<ol><li id="footnote-1">脚注：…↑</li></ol>`，因此 **`htmlToMarkdown !== docxToMarkdown`** |
| 用 `convertToHtml` 一律建 structure | `structure.text !== ParsedDocument.text`（差 61 chars）→ **失败** |
| canonical-text-first（无表用 `extractRawText` 切块） | **通过**（`structure.text === ParsedDocument.text`） |
| docx-preview DOM | 渲染出 `<header>` 页眉、`<footer>` 页脚、`<ol><li>` 脚注正文、以及正文段落里的 `<span class="contract-docx_footnotereference"><sup>1</sup></span>` |
| quote 匹配（`q1 = 本合同项下的技术资料包括设计图纸、接口文档及测试报告。`） | 默认 DOM 候选块（含 `<sup>1</sup>`）文本为 `…测试报告1。` → **0 命中**；剔除 `sup` 后 **1 个精确块命中** |
| quote 匹配（`q2 = 乙方应于 2027 年 5 月 20 日前完成交付。`） | 默认 DOM **1 个精确块命中** |
| 说明 | W2/W6 必须：(a) 候选块限定正文 `article`（排除 header/footer/footnote 容器），(b) 归一化/匹配前移除脚注引用 `sup`（或 `.contract-docx_footnotereference`）文本。否则带脚注的正文 quote 在句末标点处会误判未命中。页眉/页脚/脚注不属于 canonical text / blocks，不得为其生成假 anchor（详情区仍可显示引用原文）；P0 无需对页眉页脚高亮。 |

### 3.3 `03-tracked-changes-comments.docx`（修订 + 批注）

| 项 | 结果 |
|---|---|
| `docxToMarkdown`（无表→`extractRawText`） | 80 chars：**接受全部修订后视图** —— 包含插入文本 `30 日`、不包含被删文本 `15 日`、不包含批注内容 |
| `convertToHtml → htmlToMarkdown` | 81 chars：内容同上（同样只保留插入后文本），仅末尾换行数不同（`\n` vs `\n\n`） |
| 用 `convertToHtml` 一律建 structure | `structure.text !== ParsedDocument.text` → 失败（仅末尾换行差异） |
| canonical-text-first | **通过**（`structure.text === ParsedDocument.text`） |
| docx-preview（当前 `DocumentPreview` 选项：`renderChanges` 默认 false、`renderComments` 默认 false） | DOM 正文段落 = `第三条 付款：乙方应在验收后 30 日 内开具发票。`；与被删 15 日/批注一致，**接受后视图** |
| quote 匹配（默认选项） | `q1 = 第三条 付款：乙方应在验收后 30 日 内开具发票。` **1 个精确块命中**；`q2 = 验收标准以甲方书面确认为准。` **1 个精确块命中** |
| 若开启 `renderChanges:true, renderComments:true` | DOM 段落包含 `<del>15 日</del><ins>30 日</ins>`，文本变为 `…验收后 15 日30 日 内…` → `q1` 精确/全局连续匹配均 **0 命中**；剔除 `<del>` 子树后恢复 **1 命中**。批注渲染为注释/范围标记，不进入正文文本 |
| 说明 | 当前 `DocumentPreview` 选项天然与 mammoth 接受后 canonical text 对齐；若 W2/W6 将来开启 `renderChanges` 以展示修订痕迹，必须在 DOM 文本匹配/高亮前剔除 `<del>` 内容（或仅对 `<ins>`/普通文本匹配）。批注（comments）不影响正文匹配。 |

### 3.4 `04-plain-paragraphs.docx`（纯段落）

| 项 | 结果 |
|---|---|
| `docxToMarkdown`（extractRawText） | 128 chars |
| `convertToHtml → htmlToMarkdown` | 129 chars（仅末尾多一个 `\n`） |
| 用 `convertToHtml` 一律建 structure | 因末尾换行 `\n` vs `\n\n` 不相等 → 失败（`structure.text` 行尾空白会与 `ParsedDocument.text` 不一致） |
| canonical-text-first | **通过** |
| quote 匹配 | `q1 = 付款节点为预付款 30%、验收款 60%、质保金 10%。` 1 命中；`q2 = 双方因本合同发生争议，应提交乙方所在地有管辖权的人民法院解决。` 1 命中 |

## 4. 通过标准核对

| spec §5.4 通过标准 | 结果 | 证据 |
|---|---|---|
| 4 个 fixture `structure.text === ParsedDocument.text` 逐字相等 | **通过**（采用规范 §4.2.1 canonical-text-first：有表同 HTML 管线，无表 `extractRawText` 切块） | `t2-results.json` 各 fixture `canonicalStrategyStructureTextEqual: true`；`naiveHtmlStructureTextEqual` 仅 01 为 true（02/03/04 false，说明不能统一走 convertToHtml） |
| 表格模型行列数与源一致 | **通过** | 01：源 4 行 × 3 列，mammoth HTML 4 行 × 3 列；合并单元格展开矩阵逐格一致；`gridEqual: true` |
| 测试 quote 均能在 DOM 文本唯一匹配高亮 | **通过，带归一化条件** | 01/03/04 默认选项全命中；02 的脚注段落 quote 需剔除 `sup` 脚注引用标记后 1 精确块命中；03 开启 `renderChanges` 时需剔除 `<del>`；候选块限定正文 `article` |
| 无须序号映射 | **通过** | 探针按规范化文本（NFKC + 去空白 + 可选去脚注引用/删除态）匹配 `article p/li/table tr`，未使用块序号/页眉页脚序号 |

## 5. 失败回退与对 W2/W5 的明确结论

### 5.1 是否触发 spec §5.4 失败回退

- **不触发整体失败回退**：4/4 `structure.text` 一致、表格矩阵一致、DOM 文本匹配在明确归一化规则下全部唯一命中。W5 表格重建保留为 P0 要求（不降级为 P1）。
- 但 **W2 必须采用以下分支（本 spike 实测）**，否则会出现假失败：
  1. **有表 docx**：`canonical text = htmlToMarkdown(mammoth.convertToHtml(...))`（与现有 `docxToMarkdown` 相同），`blocks`/`tables` 从同一 HTML DOM 构建；表格 `rows/cells` 保留 `rowSpan/colSpan`；`structure.text` 必须与该 canonical text 逐字相等。
  2. **无表 docx**：`canonical text = mammoth.extractRawText(...)`（与现有 `docxToMarkdown` 相同），按段落/空行切 `blocks`；**不得用 `convertToHtml` 产出的文本作为 canonical**（脚注列表/末尾换行会破坏不变量）。页眉/页脚/脚注正文不进入 `structure.blocks` 与 anchor 空间。
  3. **DOM 定位**：候选块限定正文 `article`（排除 header/footer/footnote `ol/li`）；归一化前移除 `sup`（脚注引用）标记；保持现有 `DocumentPreview` 的 `renderChanges:false`；如开启 `renderChanges:true`，匹配/高亮前移除 `<del>` 子树。表格单元格文本在 `tr` 与 `td p` 会重复出现——优先精确块匹配（`td p` 文本精确等于单元格）再用全局唯一 quote，避免多匹配误判。
  4. **表格内高亮**：本探针证明 `tr` 候选文本是单元格拼接（如 `1服务器主机12,000`），只适合降级；精确块 `td p` 可用于单元格/单元格内文本定位；若 quote 跨单元格则不保证高亮（按 spec 回退为不高亮/详情引用）。

### 5.2 若未来真实 fixture 仍不满足时的回退（保留给 W2/W5）

按 spec §5.4：① `structure` 仅从 canonical text 切分 blocks（无 tables，warning）；② DOM 定位仅用全局规范化文本唯一匹配（失败不高亮 + 详情引用，不伪造）；③ 表格重建失败时将表格单元格文本按行降级为段落，并在导出结果标注「表格未重建」、同步告知 owner/平台侧（必要时表格重建降 P1）。本次 fixtures **未触发**该回退。

### 5.3 给 W2/W5/W6 的最小实现建议

- W2 `docx-structure`：按 `hasTable = /<table[\s>]/i.test(html)` 分支；先取 canonical text，再同源映射 offsets；`DocumentTable` 从 HTML `tr/td` 的 `colspan/rowspan` 展开，但保留原始 cell 的 `rowSpan/colSpan` 字段。
- W2 `DocumentPreview`：`normalizeDomText` 排除 `sup`/`header`/`footer`/脚注容器（若开启 renderChanges 还排除 `del`）；候选选择器 `article p, article li, article table td p, article table tr`。
- W5 导出：按 `DocumentTable` 重建 `<w:tbl>`，合并单元格用 `columnSpan/rowSpan`；清洁版/修订版共用同一表格模型（本 fixture 可作为 W5 zip XML 断言的表格夹具之一，注意它是 spike fixture，不是 golden；W7 如需可复制/引用）。
- W7 若需把 T2 fixture 纳入回归：已提交于 `spike/docx/`，不需要重写 golden 内容。
