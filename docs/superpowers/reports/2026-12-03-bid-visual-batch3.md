# 第 3 批：图真的变扁、表不再贴边、目录并页、证据必须重渲

- 分支 `YueDJ/bid-visual-batch3`（base `main` @ `178b204`；worktree 原本停在 `a7973de`，已 ff 到 main，无 rebase 需要）
- 验证产物：`spike/visual-batch3/evidence-20261203-1713/`（spike 不入库，`spike/` 在 `.git/info/exclude`）
  - `project/`：`glad-clover-gzm` 的只读副本（原始项目目录未动）
  - `after/`：`after.docx` + WPS 12 导出 PDF + 逐页 PNG + `blank-rate.json` + `figures/`
  - `shots/`：本报告引用的截图
  - `summary-batch3.json`：本报告所有数字的机器可读底稿
  - 工具：`render-pw.mjs`（重渲图）、`render-export.mjs`（导 docx）、`tools/docx2pdf.ps1`（WPS 12）、
    `tools/pdf2png.mjs`、`tools/blank-rate.mjs`、`tools/figure-sizes.mjs`、`tools/text-gap.mjs`（新）、`tools/pagetext.mjs`（新）

## 0. 先是「证据本身不成立」这件事（第 5 条，最重要）

第 2 批的 `after-p06-data-chart.png` 里图内又出现了标题与省略号类目名 —— 那不是代码退步，
是**导出的 PNG 是旧的**：`output/figures/*.png` 没重渲，编译器只是把老位图按新规则摆放。
本批所有图都先重渲再导出，`summary-batch3.json` 记了每张 PNG 的时间戳与像素尺寸：

| 图 | 重渲后 PNG | 时间戳（UTC） | 第 2 批 PNG |
| --- | --- | --- | --- |
| `fig-arch.png` | **1803×1087** | 09:23:39 | 1803×1691 |
| `fig-devices.png` | **1803×750** | 09:23:39 | 1803×1184 |
| `fig-energy-devices.png` | **1803×750** | 09:23:40 | 1803×1184 |
| `fig-energy-flow.png` | **1803×1122** | 09:23:40 | 1803×1416 |
| `fig-gantt.png` | **1803×1153** | 09:23:40 | 1803×1678 |
| `pending-企业营业执照-*.png` | **1803×816** | 09:15:24 | 1803×1019（第 1 批 2550） |
| `pending-节能效果验收截图-*.png` | **1803×816** | 09:15:24 | 1803×1019 |

> **下一轮 spec 的默认要求（照抄即可）**：任何图形层面的验收，报告里必须先贴「重渲后 PNG 的
> 时间戳 + 像素尺寸」，否则评审的是一张过期图片。渲染器在本机是 Chromium（playwright，
> 复刻 `electron-svg-renderer.ts` 的 window=逻辑尺寸×scale + CSS zoom 口径）——本机没装
> electron 二进制，`render-figures.cjs` 那条路跑不了；两条路都是 Chromium 内核、同一份 HTML。

## 1. 改了什么（file:line）

| 规范项 | 文件 | 位置 | 改法 |
| --- | --- | --- | --- |
| 单元格边距（C-新） | `security/docx-compile-service.ts` | `179`、`1083–1090` | 新增 `TABLE_CELL_MARGIN_DXA = 108`；`new Table({ margins: { top: 0, bottom: 0, left: 108, right: 108 } })` → docx 里出现 `w:tblCellMar` |
| 列宽下限按表头算 | 同上 | `189`、`205–210`、`714–730` | `TABLE_COLUMN_MIN_DXA` 720 → **900**；新增 `columnFloorDxa(表头)` = `max(900, displayWidth × 105 + 216)`（105 twip = 半个汉字 = 五号字 210/2）；`columnWidths()` 从「一个统一 floor」改成**每列各自的下限**，钉列循环跟着改 |
| 数据图变扁 | `surface/figure-chart-html.ts` | `39`、`84–104`、`463–470` | 新增 `bodyBudgetOf()`：主体预算 = 类型上限 − 共用框（图头/页脚）− 固定块（图例/类目名/注）；`plotHeightOf()` 把剩下的高度给绘图区（84…240）；`plotWidthOf()` 让「标签折几行」与高度解耦（一轮算完，不用假高度试） |
| 饼图 / 雷达图同样倒算 | 同上 | `824–830`、`838`、`1010–1013` | 半径从上限倒算（饼 72…108、雷达 80…118），不再写死 108/118 |
| 甘特图行高 | 同上 | `1244–1265` | `ROW_H 24 → rowH`（按上限倒算，夹 16…24）、`GROUP_H 20→16`、`axisH 22→20`；条形高度跟着行高走（`min(13, max(9, rowH−6))`） |
| 结构图第三档 | `surface/figure-html.ts` | `136`、`953–990` | 新增 `TIGHT` 档（`padY 8→4`、`gap 10→6`、`minNodeH 52→38`、`connMin 34→16`，**字号不动**）；`attempt()` 改成「先少栏、再紧档」：1 栏先试 NORMAL→COMPACT→TIGHT，三档都装不下 375px 才分栏（以前是「装得进 4000px 就收」，永远轮不到压） |
| 占位图再矮一档 | `shared/figure-size.ts` | `58` | `pending` 档 0.40 → **0.32**（326 → 261px）；`figureRelaxLadder()` 顺手按数值排序（占位 261 比甘特 310 低，写死的数组顺序靠不住） |
| 占位图文案 | `shared/figures/figure-placeholder.ts` | `38`、`45`、`163` | 注释里的 0.40/330 改成 0.32/261（渲染尺寸取自 `FIGURE_HEIGHT_CAP_PX.pending`，自动跟着变；指纹里带尺寸，老图会重渲） |
| 目录并页 | `security/docx-compile-service.ts` | `1204–1205`、`1184` | 图目录不再固定另起页（`!hasToc` 才另起）；表目录同页；两张清单的小标题加 `keepNext`（不许标题落在页底） |
| 测试 | `test/docx-table-cell-margin.test.ts`（新，5）、`test/visual-batch3.test.ts`（新，5） | — | tblCellMar / gridCol / 按表头算的下限；三张图的尺寸上限 + 目录并页 |

## 2. 三张图的**新尺寸**与图内最小字号

`figure-sizes.mjs` 读 docx 的 `wp:extent`（显示尺寸）与模板梯底 12px × 缩放比（落地字号）：

| 图 | 类型 | 上限 | 第 2 批 | **本批** | 落地最小字号 |
| --- | --- | --- | --- | --- | --- |
| 图 8-1 总体技术架构 | structure | 375 | 546×512（8.52pt） | **577×348** | **9 pt** |
| 图 8-2 主要设备数量 | data | 245 | 577×379 | **577×240** | **9 pt** |
| 图 8-4 能耗设备数量分布 | data | 245 | 577×379 | **577×240** | **9 pt** |
| 图 8-5 能耗数据采集链路 | structure | 375 | 577×453 | **577×359** | **9 pt** |
| 图 8-7 项目实施进度计划 | gantt | 310 | 550×512（8.58pt） | **577×369** | **9 pt** |
| 图 8-3 / 8-6 素材占位 | pending | 261 | 577×326 | **577×261** | **9 pt** |

**7 张图全部 9pt、全部 scale = 1**（第 2 批有 2 张 8.52/8.58pt）。导出体检里现在只剩 1 条图相关的
warning：`这 1 张图超出建议高度（310px）：图 8-7（369px）`。

### 做不到的那一档：甘特图 310px（369px 收尾）

369 = 共用框 45 + 轴区 20 + **13 行 × 16** + **6 个分组带 × 16**。要再省 59px 只有两条路，
两条都不接受：行高 < 16px（12px 的任务名放不下、13px 条形会粘连）、去掉分组带（读者分不清
「前期准备 / 数据与设计 / …」这六个阶段）。所以停在 369（−31%），并把这条写进导出体检。
真正还能压的是**分组带**：要它，就得接受 375–400 的行高预算之外再加 96px，两件事是互斥的。

## 3. 表格：`w:tblCellMar` 与新的 `gridCol`

解压 `after.docx`（`word/document.xml`），5 张表**块块都有** `w:tblCellMar`：

```xml
<w:tblCellMar><w:top w:type="dxa" w:w="0"/><w:left w:type="dxa" w:w="108"/>
  <w:bottom w:type="dxa" w:w="0"/><w:right w:type="dxa" w:w="108"/></w:tblCellMar>
```

表 8-1（序号|设备名称|规格|数量|单位）的 `gridCol` 序列：

| | 序号 | 设备名称 | 规格 | 数量 | 单位 | 合计 |
| --- | --- | --- | --- | --- | --- | --- |
| 第 2 批 | 720 | 2208 | 4301 | 720 | 720 | 8669 |
| **本批** | **900** | **2025** | **3944** | **900** | **900** | **8669** |

（`设备名称` 4 个汉字 → 下限 1056，但按内容权重它拿到 2025；`序号/数量/单位` 三个两字表头
都被钉在 900 = 2×2×105 + 216 边距。总和仍是版心 8669，一个 twip 没超。）

PDF 侧的量尺：表 8-1 表头「序号」的文本 x = **108.84pt**，版心左边界 89.85pt → 离表格左框
**18.99pt（0.67cm）**；第 2 批同一处是 104.76pt（14.91pt），而且提取器把 `序号 设备名称`
**连成一个文本块**（两格之间没有真正的缝）。现在它们是两个独立文本块 —— 边距真的写进去了。

## 4. 目录三页 → 一页（前提修正）

任务书说「标题目录 / 图目录 / 表目录各占一页」——实测**不是**：第 2 批已经是
「p2 = 标题目录（空 54.9%）+ p3 = 图目录 & 表目录（空 53.7%）」。所以本批做的是把
**图目录 / 表目录接到标题目录同一页**（不是把图、表清单合成一页——那件事第 2 批就做完了）。

| | 第 2 批 | 本批 |
| --- | --- | --- |
| 目录相关页 | p2（54.9% 空）+ p3（53.7% 空） | **p2 一页**（4.6% 空） |
| p2 内容 | 14 章 + 二级标题 | 标题目录（止于 y≈430）+ 图目录 7 条 + 表目录 5 条（止于 y≈104） |

截图：`shots/after-p02-toc-merged.png`（对照 `shots/before-p02-toc.png`、`before-p03-figtable-lists.png`）。

## 5. 前后数字（同一份真机数据，WPS 12 导 PDF，逐页 PNG 量）

**页数：16 → 14。平均空白率：23.6% → 17.3%。空白总高：2631 → 1687 pt（−35.9%）。**

| 指标 | 第 2 批 | 本批 |
| --- | --- | --- |
| 页数 | 16 | **14** |
| 平均空白率 | 23.6% | **17.3%**（不含封面 17.1%） |
| 空白总高 | 2631 pt | **1687 pt** |
| > 25% 的页 | 6 | 3（p6 44.5 / p10 64.5 / p14 81.5） |
| 图内最小字号 < 9pt 的图 | 2 | **0** |

逐页空白率（%）：修前 `19.2 54.9 53.7 3.3 3.3 3.6 6.1 6.5 49.2 4.9 27.4 62.6 57.4 5.3 1.7 18`
→ 本批 `19.2 4.6 3.7 2.0 3.2 44.5 6.5 2.6 3.2 64.5 1.3 3.7 1.3 81.5`
（内容随分页移动，按页序原样列，不做逐页配对。）

剩下三页为什么还是空：

1. **p6 44.5%**：占位图（195.8pt）落在页尾，**下一块是 8.5 一级标题 → 另起页**（第 1 批 B3 的
   「一级标题另起页」）。不是图的问题，是章节收尾。
2. **p10 64.5%**：图 8-6 占位图**独占一页**（第 2 批是 p12、62.6%）。p9 被正文写满，这一句
   「由系统自动采集…见下图」+ 图题 + 195.8pt 的图挤不回去；图一结束 8.7 又是一级标题另起页。
   占位图已经矮了一档（244.5pt → 195.8pt），但**剩余空间是 22pt，不是差 60pt** —— 再矮也回不去。
3. **p14 81.5%**：末页是正文尾巴（含 `todo`、`和实际产出对齐？` 这类**非标书语言**，
   导出体检已经点名 5 处）。那是内容问题，不是版式问题。

### 为什么没做「按剩余空间动态缩占位图」

Word/WPS 的分页在导出时才知道：一段 3 行还是 4 行、表格最后一行会不会被 `cantSplit` 推到
下一页，都取决于渲染器的行盒计算。想在写作侧算「这一页还剩多少」就要自己预排一次版面，
而预排结果和 Word 的答案不会一致（我们在第 1 批用 `imageDisplaySize` 试过一次，误差 40pt 级别）。
所以按任务书给的简化方案做：**占位图统一 0.32 版心高（261px）**，并在报告里说清代价
（p10 仍然单独一页，但这一页的高度从 62.6% 空降到 64.5% 空是同量级 —— 变矮的是图，不是页）。

## 6. 截图（`evidence-20261203-1713/shots/`）

- 目录并页：`after-p02-toc-merged.png`（对照 `before-p02-toc.png`、`before-p03-figtable-lists.png`）
- 表头间距：`after-p05-table-header-gap.png`（4× 放大，对照 `before-p06-table-header-gap.png`）
- 数据图 + 表 8-1 同页：`after-p05-data-chart-and-table.png`（对照 `before-p06-data-chart.png`）
- 结构图：`after-p04-structure-arch.png`（348px）、`after-p08-structure-flow.png`（359px）
- 甘特图：`after-p11-gantt.png`（369px）
- 占位图：`after-p06-placeholder-in-flow.png`（页尾，44.5% 空）、
  `after-p10-placeholder-alone.png`（独占一页，64.5% 空；对照 `before-p12-placeholder-alone.png`）

## 7. 测试

`typecheck` 双工程绿（`tsc -p tsconfig.json`、`tsc -p tsconfig.electron.json`；根 `pnpm -r typecheck` 也绿）。

新增 `docx-table-cell-margin.test.ts`（5）、`visual-batch3.test.ts`（5）。改动：
`docx-figure-fit.test.ts`（档位 261 / 放宽阶梯 / 旧 379px 图的行为）、
`docx-table-fit.test.ts`（下限 900）、`bid-writing-figure-placeholder.test.ts`（577×261）、
`bid-writing-figure-html.test.ts` + `bid-writing-figure-charts.test.ts`（`class="fig tb"` 现在可能带
`compact`，断言改成 `/class="fig tb( |")/`）。

跑过的套件（每次 ≤2 个）：`docx-table-*`（3）、`docx-figure-fit`、`docx-captions-numbering`、
`docx-compile-service`、`docx-heading-break`、`docx-format-wiring`、`docx-typography`、
`bid-writing-figure-html` / `-charts` / `-batch` / `-placeholder`、`bid-writing-export-sections`、
`arch-layer-boundaries`、`arch-no-agents-import`、`bid-writing-polish-styles`、`surface-token-drift`、
`visual-batch3`。

## 8. 风险

1. **结构图看着更「挤」**：TIGHT 档把层间距 10→6、连接件 34→16，图 8-1 从 512 变 348。
   字号没动（9pt），但留白少了 —— 要不要接受这个疏密，得看图的人拍板（`shots/after-p04`）。
   开关只有 `figure-html.ts:136` 一处，回退＝把 TIGHT 从 `attempt()` 的 `passes` 里去掉。
2. **甘特 310px 没做到**（369px）。原因见 §2；要真做到，必须先决定「分组带」能不能去掉。
3. **目录并页依赖清单不长**：本稿 14 章 + 7 图 + 5 表刚好一页。章更多的稿子会顺排到第二页
   （Word 自己分），不会压出正文。
4. **列宽下限 900 会让窄表变宽**：两列表（gridCol 1734 + 6935）没影响，但「序号|值」这种
   两列短表里，序号列会从 720 变 900（+0.6cm）。这是「表头不贴边」的代价。
5. 渲染器换了（Chromium 而非 Electron offscreen）：图内容与 CSS zoom 口径一致，但**位图的抗锯齿
   可能与产品产物有亚像素差**。验收看的是尺寸/字号/内容，不是像素级一致。

## 9. 复现命令（spike，不入库）

> 本 worktree 没有自己的 node_modules：为了能跑 tsc / vitest，建了 **junction** 指到
> bluegill 的安装（node_modules、apps/desktop/node_modules、packages/*/node_modules，
> 已在 .gitignore 里）；没有改动任何 node_modules 里的文件，也没有删任何东西。

```sh
cd spike/visual-batch3
# 1. 重渲全部图（证据纪律：导出前必跑）
CHROME_BIN="C:/Users/YDJ/AppData/Local/ms-playwright/chromium-1208/chrome-win64/chrome.exe" \
  node render-pw.mjs evidence-20261203-1713/project
CHROME_BIN=... node render-pw.mjs evidence-20261203-1713/project --placeholders
# 2. 导 docx（产品同一条 buildExportChapters → compileDocx 路径）
node render-export.mjs evidence-20261203-1713/project evidence-20261203-1713/after/after.docx
# 3. WPS 12 导 PDF（不碰 Word COM）
powershell -NoProfile -ExecutionPolicy Bypass -File tools/docx2pdf.ps1 -docx <abs> -pdf <abs>
node tools/pdf2png.mjs <pdf> <pngDir> 2
node tools/blank-rate.mjs <pdf> <out.json>
node tools/figure-sizes.mjs <docx> <projectDir>
node tools/text-gap.mjs <pdf> <page> 序号        # 表头离框线的距离（pt / twip / cm）
```
