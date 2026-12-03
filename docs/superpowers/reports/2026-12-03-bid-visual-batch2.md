# 第 2 批：图的尺寸与留白（标书成品视觉规范）

- 分支 `YueDJ/bid-visual-batch2`（base `main` @ `9f80b33`，无 rebase 需要）
- 验证产物：`spike/visual-batch2/evidence-20261203-1652/`（spike 不入库，见 `.git/info/exclude`）
  - `project/`：`glad-clover-gzm` 的只读副本（原始项目目录未动）
  - `before/`、`after/`：`docx` + WPS 12 导出 PDF + 逐页 PNG + 空白率 JSON
  - `note/`：带表下注的变体（只在副本里加了 2 行 `[^表 8-x] 数据来源：…`）
  - `shots/`：报告引用的截图
  - `summary-batch2.json`：本报告所有数字的机器可读底稿

## 1. 改了什么（file:line）

| 规范项 | 文件 | 位置 | 改法 |
| --- | --- | --- | --- |
| 档位表（单一来源） | `apps/desktop/shared/figure-size.ts`（新） | 1–232 | 数据图 245 / 甘特 310 / 素材占位 326 / 结构图 375 / 认不出来源的图 512（px @96dpi）；`figureKindOfSpecType()`、`figureKindOfRef()`、`fitFigureSize()`、`figureScaleFloor()` |
| 图高按类型设上限 | `docx-compile-service.ts` | `207`、`1213–1252` | `FIGURE_MAX_HEIGHT_PX` 退成 `unknown` 一档；图分支改用 `fitFigureSize({kind, dims, maxWidthPx})`，宽高同比缩（段落居中）；`CompileImage.kind` 由调用方给 |
| 图类型通路 | `ipc.ts` | `1091–1119` | 每张图读 `output/figures/<name>.json` 的 `type` → 档位；`pending-*` 按引用名认；读不到 → `unknown`（不擅自缩） |
| 字号下限 9pt + 放宽阶梯 | `figure-size.ts` / `docx-compile-service.ts` | `fitFigureSize` / `1296–1305` | 缩到会破 9pt 就按阶梯上让一档；最后汇总成**一条**导出体检（不是每张图一行） |
| 字号刻度梯 | `shared/figures/figure-frame.ts` | `26–28` | `FONT` 11.5 → **12px**（= 9pt），行高 15 → 16：梯子 14/13/12，不再有 8.625pt 那一档 |
| 占位图尺寸 | `shared/figures/figure-placeholder.ts` | `41`、`50`、`171` | 816 → **326px**（0.40 × 816）；新增第 4 行小字「实际素材可能占整页，替换后版面会自动调整」；框内边距随之收紧 |
| 占位图重渲判据 | `shared/figures/pending-figures.ts` | `155` | 指纹加 `577x326`：老项目盘上那张 816px 旧占位图会按新尺寸重渲（否则永远赖着） |
| 表下注（C7） | `docx-compile-service.ts` | `150`、`416–423`、`929–940`、`1254–1258` | 表格块下方紧跟的 `[^表 8-1] 数据来源：…` → 小五 9pt、灰 `8A8F98`（与图下来源同色）、左对齐、`before 60 twip`（3pt）；`[^…]` 锚与「注：」都不印 |
| 技能 | `agent/skills/typography/SKILL.md` | §2、§3 | 表下注 markdown 语法；图高按类型上限 + 9pt 规则 |
| 测试 | `test/docx-figure-fit.test.ts`（16）、`test/docx-table-note.test.ts`（5） | — | 档位/等比/字号下限/放宽阶梯/汇总体检；表注语法与视觉 |

## 2. 前后数字（同一份真机数据，WPS 12 导 PDF，逐页 PNG 量）

**页数：17 → 16。**

| 指标 | 修前 | 修后 |
| --- | --- | --- |
| 平均空白率（17/16 页） | **25.9%** | **23.6%** |
| 平均空白率（不含封面） | 26.3% | 23.9% |
| 空白率 > 25% 的页数 | 8 | 6 |
| 空白率 > 50% 的页数 | 3 | 4（见 §5 的 p12） |
| 空白总高度 | 3073 pt | 2631 pt（−14.4%） |
| 素材占位图显示尺寸 | **362 × 512 px**（816px 图被 512 上限夹） | **577 × 326 px**（按新尺寸重渲） |
| 占位图内最小字号 | 5.65 pt（8.625px × 0.627） | **9 pt** |
| 图内最小字号（7 张） | 5.65 / 8.52 / 8.58 / 9 × 4 | 8.52 / 8.58 / 9 × 5 |

逐页空白率（修前/修后，页内容会随分页移动，所以这里按页序原样列，不做逐页配对）：

| 页 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 | 16 | 17 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 修前 | 19.2 | 54.9 | 53.7 | 3.3 | 3.3 | 3.6 | **46.8** | **42.6** | 6.5 | **49.2** | 4.9 | 27.4 | **42.6** | **57.4** | 5.3 | 1.7 | 18.0 |
| 修后 | 19.2 | 54.9 | 53.7 | 3.3 | 3.3 | 3.6 | 6.1 | 6.5 | **49.2** | 4.9 | 27.4 | **62.6** | **57.4** | 5.3 | 1.7 | 18.0 | — |

（单位 %；空白率 = 最后一行内容底边到版心下沿的距离 / 版心高 698pt。量尺：`spike/visual-batch2/tools/blank-rate.mjs`）

**关键的一处**：修前 p7 正文停在 46.8%（空白 327pt），营业执照占位图整整一块被推到 p8 独占一页
（p8 自己还空 42.6%）；修后占位图 244.5pt 高，正好落在 p7 剩余空间里 —— **p8 消失，两页并一页**。

## 3. 表下注（C7）实测（`note/` 变体，p6）

| 项 | 实测 |
| --- | --- |
| 字号 | **9 pt**（小五，`w:sz 18`） |
| 左边界 | 89.9pt = 版心左边界 89.85pt（左对齐、无首行缩进） |
| 与表格间距 | 段前 `60 twip` = 3pt（docx XML）；PDF 里注基线与表格末行基线相距 16.2pt（= 3pt 段前 + 单元格下内边距 5.4pt + 行高） |
| 颜色 | `8A8F98`，与图下「数据来源」同一值（`EXPORT_PALETTE.source`） |
| 印刷面 | 不出现 `[^表 8-1]`、不出现「注：」 |

## 4. 截图（`spike/visual-batch2/evidence-20261203-1652/shots/`）

- 占位图页（改后）：`after-p07-placeholder-fits.png`（占位图 244pt 落在正文页尾）
- 占位图页（改前对照）：`before-p07-half-page-then-placeholder.png` + `before-p08-placeholder-alone.png`
- 数据图页：`after-p06-data-chart.png`
- 结构图页：`after-p04-structure-diagram.png`（546×512，等比缩、居中）、`after-p10-structure-flow.png`（453px，未缩）
- 含表注的表格页：`after-note-p06-table-with-note.png`、`after-note-p06-crop.png`（放大看注）
- 其它：`after-p12-placeholder-alone.png`（§5 说的问题页）

## 5. 风险与没做到的

1. **9pt 与「数据图 245px」在这套出图模板下互相排斥**：模板的刻度梯底是 12px = 9pt，
   图在天然尺寸就已经贴线，任何缩小都必然破 9pt。实测 7 张里 5 张命中「为保字号放宽」：
   数据图 379px（建议 245）、结构图 541/453px（建议 375）、甘特 537px（建议 310）。
   要真做到 245/310，得让**出图模板自己变扁**（`figure-chart-html.ts` 的 `PLOT_H = 240`、
   甘特的行高/泳道），属第 3 批；本批只保证「不整块推页 + 不再缩出 5.65pt 的字」。
2. **两处仍低于 9pt**：图 8-1（541 → 512，8.52pt）、图 8-7（537 → 512，8.58pt）。
   这是放宽阶梯走完后的硬上限（512 = 第 1 批已验收锚点）。改成「严格保 9pt、回天然尺寸」
   实测反而更丑：17 页、平均 28.0%（图独占一页），所以选了前者，并在导出体检里点名。
   两套口径的开关只有 `figure-size.ts` 一处（`fitFigureSize` 的兜底分支）。
3. **p12 是新出现的 >50% 空页（62.6%）**：p11 只剩 191pt，占位图 + 图题要 275pt，还是被推走。
   修前那张占位图是 384pt（更胖，同样推走），所以不是回归，但「独占一页 + 空 63%」更显眼。
   真修法是「让最后一张占位图按剩余空间缩」，那要先知道版面剩余高度，得动分页预排。
4. **p2/p3（目录、图目录/表目录）合计 108.6% 空白**，是现在最大的两页空白：
   `captionList()` 里图目录/表目录强制另起页。把三者并到一页能省 1 页、平均空白率再降约 2 个点，
   但那是第 1 批刚定的分页口径，本批按要求没动，留给下一批决定。
5. 占位图的 326px 是 `Math.round(0.40 × 816)`；规范文字写的「约 330px」是同一档的圆整说法。

## 6. 测试

`typecheck` 双工程绿（`tsc -p tsconfig.json`、`tsc -p tsconfig.electron.json`，根 `pnpm -r typecheck` 也绿）。
新增 `docx-figure-fit.test.ts`（16）、`docx-table-note.test.ts`（5）；改动
`bid-writing-figure-placeholder.test.ts`（14）、`bid-writing-figure-html.test.ts`、`bid-writing-figure-charts.test.ts`（梯底 12px）。
相关套件逐个跑过：`docx-*`（8 套）、`bid-writing-figure*`（4 套）、`bid-writing-export-sections`、
`arch-layer-boundaries`、`arch-no-agents-import`、`surface-token-drift`、`preload-api`、`bid-writing-polish-styles`。

## 7. 复现命令（spike，不入库）

```sh
cd spike/visual-batch2
node ../../node_modules/.pnpm/esbuild@0.28.2/node_modules/esbuild/bin/esbuild render-export.ts \
  --bundle --platform=node --format=esm \
  --banner:js="import{createRequire as __cr}from'node:module';const require=__cr(import.meta.url);" --outfile=render-export.mjs
node render-export.mjs evidence-20261203-1652/project evidence-20261203-1652/after/after.docx
powershell -NoProfile -ExecutionPolicy Bypass -File tools/docx2pdf.ps1 -docx <abs.docx> -pdf <abs.pdf>   # WPS 12 导 PDF
node tools/pdf2png.mjs <pdf> <pngDir> 2
node tools/blank-rate.mjs <pdf> <out.json>
node tools/figure-sizes.mjs <docx> <projectDir>     # 图显示尺寸 + 落地字号
node tools/measure-note.mjs <pdf> <page> <needle>   # 表下注字号/位置
```
