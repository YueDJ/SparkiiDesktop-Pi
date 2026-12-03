# Spike B：Word 排版规范 —— 离「像正经投标文件」还差什么

原型与样张在 `spike/docx-layout/`，**未改 `apps/desktop` 任何文件**。证据全部落盘在 `evidence/`。
核验方式：① 解压 docx 读 XML；② 真机 Word 16.0 COM 打开 9 个探针记录页数/域结果/字体读数（`out/probe/word-probe*.txt`, `lab-result3.txt`）；③ 样张 PDF 逐页位图 + PyMuPDF 读 PDF 内嵌字体（`evidence/07`,`08`）。
注：本会话模型看不了图，字体/位置结论取自 **PDF 内嵌字体名 + Word `Font.NameFarEast` 读数 + PDF 文本流顺序**，截图仅留人工复核。
收尾时 Word 自动化实例挂死（另一条 spike 同样踩坑），最终样张 PDF 由 **WPS 12** 导出；Word 侧证据来自挂死前已完成的开打/导出（`out/render/sample-word-v0.pdf`）。

## 1. 中文字体与字号 —— 支持，代价小
- 关键：`font: { ascii, eastAsia, hAnsi }` 三元组 + `styles.default.document` 双写。`document.xml` 实测：
  `<w:rFonts w:ascii="Times New Roman" w:cs="Times New Roman" w:eastAsia="宋体" w:hAnsi="Times New Roman"/>`，
  `<w:sz w:val="32"/>`(三号) `<w:sz w:val="28"/>`(四号) `<w:sz w:val="24"/>`(小四)；
  `styles.xml` 的 `<w:docDefaults>` 里同样带 `eastAsia="宋体" w:sz=24` 与 `<w:ind w:firstLineChars="200"/>`、`<w:spacing w:line="360" w:lineRule="auto"/>`。
- 只设 `ascii`/`hAnsi` 不够：中文会掉到默认拉丁字体。只设 `eastAsia` 也不够：数字/英文会变成宋体的等宽西文。
- 真机确认：Word 读到 `NameFarEast=宋体/黑体`、`Size=12`；WPS 导出的 PDF 里正文是 **SimSun 12.0pt**、一级标题 **SimHei 15.9pt**、二级 **SimHei 14.1pt**、图题 **SimSun 10.4pt**、数字 **TimesNewRomanPSMT**（`evidence/08`）。
- 结论：**支持，无坑**，唯一注意点是 `eastAsia` 必写、字号用 half-point（12pt→24）。

## 2. 页面与页边距 —— 支持，代价小，但暴露一个真 bug
- 选了 Word 中文版「普通」页边距：上/下 2.54cm、左 3.17cm、右 2.54cm（投标文件普遍留左装订线，Word 中文默认值就是这套）。
- twip 换算（1cm=566.93）：`<w:pgSz w:w="11906" w:h="16838" w:orient="portrait"/>`、
  `<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1797" w:header="851" w:footer="992" w:gutter="0"/>`。
- **版心宽 = 11906−1797−1440 = 8669 twip（15.29cm）**；现状硬编码 `TABLE_WIDTH_DXA=9000`（`:52-53`）比版心宽 **331 twip ≈ 0.58cm**，表格会压右页边距。Word 实测 `PageSetup.LeftMargin=89.85pt` 与 1797 twip 一致。

## 3. 图题、表题与自动编号 —— A 静态重排更稳；B 能用但要 F9
- 版式：图题在图**下**、表题在表**上**（表题段 `keepNext`），居中，宋体五号（`sz=21`），与图表间距 6pt（`before/after=120`）。
- **路线 A（导出期静态重排）**：`renumber()` 已写完并跑通（`proto/renumber.mjs`，51 行）。演示「删掉图 1-2」后：`图 1-3→图 1-2`、正文「部署拓扑如图 1-3 所示」同步改成 `图 1-2`，并对指向已删图的引用报 1 条 dangling（`evidence/09`）。
  关键前提：正文引用必须**按图 id 引用**（如 `figures/x.png`），否则「旧 图1-2」与「新 图1-2」在纯数字匹配下会撞车——这是 A 的唯一设计约束。
- **路线 B（SEQ 域 + 交叉引用）**：`SEQ 图 \* ARABIC \s 1` + `STYLEREF 1 \s` 实测在 Word 里正确，得到 `图 1-1/图 1-2/图 2-1`（章号随 Heading1、序每章重置）；`REF _fig \h` 正确回填成 `图 1-1 系统架构图`（`out/probe/lab-result3.txt`）。
  三个必须知道的坑：
  1. **域不会自己更新**。缓存值原样显示（`占位`/`9`），必须按 F9 / `Fields.Update()`；`<w:updateFields/>`（docx `features.updateFields`）能让 **Word** 打开即更新（`word-probe.txt` 里 `probe-3-seq-updatefields` 打开时已是新值），**但 WPS 忽略它**——同一份文件 WPS 导出仍是 `图1-9 / 占位`（`evidence/07`）。这是路线的致命风险。
  2. `instr` 里的反斜杠必须 `\\s`/`\\*`/`\\h`，写错一个字符 Word 全表报「错误!未定义书签。」(实测踩过)。
  3. 章-序要求标题**自动编号**（多级列表），招标文件里手写的「第一章」不满足，得改标题生成方式。
- 结论：**默认走 A**（WPS 用户零操作即正确）；B 只作为「客户明确要求 Word 域编号」的选项，且必须在导出后强制 `updateFields` 并在 README 提示 WPS 用户 Ctrl+A F9。

## 4. 图目录 / 表目录 —— 能做到带页码，但页码靠 PAGEREF 域
- 静态清单：`图 1-1 <TAB，点线> <PAGEREF _RefX>`。实测 Word 与 **WPS 都会自动刷新 PAGEREF**：WPS 导出 PDF 里目录行是 `图1-1 系统总体架构图........3`、章节行 `第一章技术方案......3`（`evidence/07` 的 p2）。
- 不用 TOC 域的理由：TOC 域依赖标题大纲级别 + 域更新，WPS 下同样要吃「更新域」，且样式被打乱后页码全错；PAGEREF 只依赖 bookmark，最坏情况是页码旧一个数字，不会整页失踪。
- 诚实结论：**图目录可以有页码（PAGEREF），但它是域，极端情况下（WPS 且域从未刷新）页码会停在导出时算出的值**；完全静态就只能写「无页码」。

## 5. 正文 Markdown 增强 —— 4 项都支持，改动量中等
现状（`probe-5-before.docx`，WPS 文本抽取逐字保留）：`系统部署示意如![](figures/deploy.png)所示`、`这里是**加粗**、*斜体*、\`inline code\` 与 [技术规范链接](...)`、`1. 第一阶段…`、`> 投标人须承诺…`、`• 无序列表项`。
修好后（`probe-5-md.docx`）：行内图随文（`<w:drawing>` 在 `w:p` 内与 `w:r` 同级，120×90px）、真粗/斜/`<w:hyperlink>`、真编号列表（`numbering.xml` 有 `<w:numFmt w:val="decimal"/>`，PDF 里显示 `1. 2. 3.`）、引用块左边线（`<w:pBdr><w:left w:val="single" w:sz="12" w:space="8"/>`）。
- 改动量：新增 `inlineRuns(text)`（把现有 `cellRuns` 提升为通用解析器，~30 行，替掉 `:394-398` 的纯文本）；`parseManuscript` 增加 `ordered`/`quote`/`inline-image` 三个分支（~35 行，`:191-194` 附近）；段落渲染分支 3 个 × ~8 行。
- 单价：行内强调最容易（复用它已有正则），行内图片次之（正则从 `/^!\[..\]\(..\)$/` 改成全局匹配），有序列表最贵（要 `numbering` 配置 + 列表符号不进文本）。

## 6. 表格能力 —— 合并/换行/表头重复全部支持
- `docx@9.7.1` 有 `columnSpan` / `rowSpan`。XML 实测：`<w:gridSpan w:val="3"/>`（分组表头横跨 3 列）、`<w:vMerge w:val="restart"/>` + `<w:vMerge w:val="continue"/>`（序号竖合并 2 行）、`<w:tblHeader/>`（表头行）、单元格内 `<w:br/>`。
- 跨页表头**真的重复**：`probe-4-table.docx` 第 2 页 PDF 文本首行就是 `序号 | 设备编号 | 单位 | 说明`（`evidence/07`）。单元格两行文本（`第一行：具备证书` / `第二行：五年经验`）在 WPS 里也正确断行。
- 代价：`renderTable` 要加「合并语法 + vMerge 补齐」~25 行（vMerge 的续行必须补空单元格，否则列错位）；表宽改用 `BODY_WIDTH_DXA`。

## 7. 样张 + 真机核验
- 样张 5 页：封面（项目名/甲方/投标人/日期）→ 目录+图目录+表目录（点线+页码）→ 正文页（图 1-1 图题在下方 + 真编号列表）→ 图页（图 1-2）→ 表格页（表 1-1、表 1-2 含竖合并+分组表头）。页眉项目名（9pt，下框线）、页脚 `第 X 页 / 共 Y 页`、封面两者都不显示（`<w:titlePg/>`）。
- Word 16.0：8 个探针 + 样张 **v0** **全部打开无「需要修复」提示、无异常**（每次 123–703ms 内返回；`DisplayAlerts=0`，若有修复对话框会阻塞或抛错），页数 1–5 与版式一致。样张 v0 与最终稿的差别只在图/表题（域→静态文字）与补了 1 个 bookmark，未再在 Word 里复验（收尾时 Word COM 挂死，已改用 WPS）。
- WPS 12：4 个文件同样无提示打开，PDF 导出正常（`out/render/wps-*.pdf`）。
- 页眉/页码：Word 读到 `header=[某某市政务云平台建设项目]`、`footer=[第 1 页 / 共 5 页]`；WPS PDF 逐页文本 p2–p5 都是 `第 N 页 / 共 5 页`，封面无页眉页脚。

## 推荐默认规格（可直接进产品）
| 项 | 值（twip / half-point） |
|---|---|
| 页面 | A4 纵向 11906×16838；边距 上/下 1440、左 1797、右 1440；页眉 851、页脚 992；版心 8669 |
| 正文 | 宋体+Times New Roman，小四 sz=24，1.5 倍行距 line=360 auto，首行缩进 `firstLineChars=200`，段后 0 |
| 标题 | 一级 黑体 三号 sz=32；二级 黑体 四号 sz=28；三级 黑体 sz=24；段前段后 240，不首行缩进，不加粗 |
| 图题/表题 | 宋体 五号 sz=21，居中；图题在图下、表题在表上（表题 keepNext）；间距 120（6pt） |
| 编号 | `图 {章}-{序}`、`表 {章}-{序}`，章=最近一级标题序号；导出期静态重排，正文引用 id 化 |
| 目录 | 静态标题清单 + 点线 + PAGEREF 页码；图目录/表目录同构 |
| 页眉/页脚 | 页眉 项目名 宋体 9pt 居中下框线；页脚 `第 X 页 / 共 Y 页` 宋体 9pt；封面 `titlePage` 不显示 |
| 表格 | 宽 8669 FIXED；边框 0.5pt（#808080 或 #000000）；表头底色 F2F2F2 + `tblHeader`；单元格宋体 sz=21 居中 |

**必须做成可配置项**（招标文件常规定死）：字体族（宋体/仿宋/黑体）、正文字号、行距（1.5 倍 / 固定 22pt / 28 磅）、页边距与装订线、图题表题字号与位置（少数要求表题在表下）、编号格式（`1-1` / `1.1` / `图1`）、页眉文字、页码起始页与是否封面计数、表格字号。

## 接到现有 exporter 的最小改动面（`apps/desktop/electron/main/security/docx-compile-service.ts`，429 行）
1. 常量区 `:52-53`：`TABLE_WIDTH_DXA=9000` → `BODY_WIDTH_DXA=8669`；新增 PAGE/MARGIN/FONT/SIZE/LINE/CAPTION_GAP（~15 行）。
2. 新文件 `docx-format-profile.ts`（~60 行）：默认中文投标 profile + `resolveProfile(requirements)`，把 `input/requirements.json` 里 `kind:'format'` 的字体/字号/目录/页码映射进来（这是现在完全缺失的一环）。
3. `compileDocx` 里 `new Document({...})`（`:378-392`）：加 `styles.default`（docDefaults run+paragraph、heading1-3，~35 行）、`sections[0].properties.page`（PageSize+margin，~8 行）、`headers.default`（项目名+下框线，~12 行）、footer 字号/字体（~3 行改动）、`features.updateFields`（1 行）。
4. `ManuscriptBlock`（`:41-47`）+`parseManuscript`（`:158-198`）：新增 `ordered` / `quote` / `inline-image` / `figure{caption}` / `table{caption}` 分支（~50 行）；`Document` 需要传 `numbering`（~14 行）。
5. `cellRuns`（`:280-295`）→ 提成通用 `inlineRuns`（~30 行，粗/斜/代码/链接），表格与正文共用。
6. `renderTable`（`:297-329`）：合并单元格语法+`vMerge` 补格（~25 行）、单元格 `\n`→`<w:br/>`（~10 行）、宽度取 `BODY_WIDTH_DXA`（1 行）。
7. `columnWidths`（`:246-260`）：加 total 参数（~3 行改动）。
8. 新增 `renumber(blocks)`（照 `proto/renumber.mjs`，~55 行）+ 图题/表题段落渲染（~15 行）+ `figureIndex()`/`tableIndex()` 生成图目录/表目录（~40 行，复用 `tocEntries` 的写法）。
合计：**新增 ~300 行、改动 ~60 行，集中在这 1 个文件 + 1 个新 profile 文件**；顺序建议 2→3→(1,7)→4→5→6→8，先让「字体/边距/页眉」上屏，再动解析器。

---

> 来源：`sanddollar/spike/docx-layout/FINDINGS.md`（worktree `YueDJ/spike-word-formatting-spec`，commit 4e8ba30）。正文未改。
