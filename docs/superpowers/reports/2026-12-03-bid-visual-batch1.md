# 第 1 批：文字层级 + 表格 + 分页（标书成品视觉规范）

- 分支 `YueDJ/bid-visual-batch1`（base `main` @ `a98d806`，无 rebase 需要）
- 规范与现状已入库：`docs/superpowers/specs/2026-12-03-bid-document-visual-spec.md`、
  `docs/superpowers/reports/2026-12-03-bid-visual-audit.md`（各加一行来源说明，正文未改）
- 验证产物：`spike/visual-batch1/evidence-20261203-1643/`（spike 不入库）
- 真机数据：`spike/visual-batch1/project/`（`glad-clover-gzm` 的只读副本，原目录未动）

## 1. 改了什么（file:line）

| 规范项 | 文件 | 位置 | 改法 |
| --- | --- | --- | --- |
| C1 线型分级 | `docx-compile-service.ts` | `155`、`919-943` | 外框 1pt / 内部 0.5pt 全黑；`profile.tableBorderStyle` = `grid`（默认）/ `three-line`（顶底 1.5pt、栏目线 0.75pt、无竖线） |
| C2 表头底纹 | 同上 | `952-954` | `F2F2F2` → `F7F7F7`；三线表无底纹 |
| 表头下线 | 同上 | `956` | 表头格 `tcBorders` 下框线：grid 1pt / 三线 0.75pt |
| C3 表内/题注行距 | 同上 | `159`、`891`、`960` | `line 240 auto`（表内、题注都是单倍） |
| C4 对齐兜底 | 同上 | `291-311`、`263-283` | `inferAlign()`：≥80% 数字形态右对齐；`<`/`^` 不参与分母；显式 `:` 优先 |
| C5 不劈行 | 同上 | `967` | 每行 `cantSplit: true` |
| C6 表宽自检 | 同上 | `969-976` | 列宽总和 ≠ 版心 → `warnings`（不阻断） |
| C8 合并表头 | 同上 | `946-949`、`959` | `colSpan > 1 && 第一行` → 居中 + 加粗 + 下框线 |
| B3 H1 另起页 / keepNext | 同上 | `1123-1127` | H1 `pageBreakBefore`；所有标题 `keepNext + widowControl` |
| B4 段间距梯度 | 同上 | `1252-1280`、`1295-1301` | H1–H4 = 480/240、240/120、120/60、60/0 |
| B2 H4 区分 | 同上 | `1298-1301` | 宋体 + 加粗 + 24（1–3 级仍黑体常规） |
| D5 图前留白 | 同上 | `1156-1159` | 图段落 `before: 240` |
| D6 图高上限 | 同上 | `177-198` | `FIGURE_MAX_HEIGHT_PX = 512`（0.55 × 版心高 698pt = 384pt）；超高按高缩放 |
| E1 封面 | 同上 | `991-1048` | 项目名/投标文件/文件类型/招标编号/投标人/日期/正副本；无来源的一律 `pending:` |
| 三线表识别 | `docx-format-profile.ts` | `92`、`125`、`324-334`、`430-435` | 默认 `grid`；条款出现「三线表」→ `three-line` |
| 封面字段通路 | `ipc.ts` / `api-types.ts` / `surface/index.tsx` | `ipc.ts:1042,1095-1100`、`api-types.ts:472`、`index.tsx:2285`、`:2512` | 只透传 `project.json` 的 `projectCode`（招标编号） |
| 技能 | `agent/skills/typography/SKILL.md`（新） | 1–96 行 | 表/图选择、表格写法、图写法、图型选择、数字纪律 |
| 技能接线 | `skills/diagram/SKILL.md`、`skills/chapter_draft/SKILL.md` | 各自第 5 行起 | 各 2 句指向 `typography` |
| 测试 | `test/docx-table-style.test.ts`（14）、`test/docx-heading-break.test.ts`（7） | — | 线型/底纹/行距/cantSplit/对齐/合并表头/表宽；H1 分页/keepNext/梯度/H4/封面 |

## 2. 前后数字（同一份真机数据，WPS 12 导 PDF）

**页数：18 → 17。**（任务里写的「当前 11 页」是上一轮只有 2 章 3 图的样张；这次的只读副本已多出
8.5 章与 4 张图，基线实测 18 页，所以对比以 18 为准。）

| 指标 | 修前 | 修后 |
| --- | --- | --- |
| 表 8-1（9 行 5 列）页高 | 4.498 cm | 4.568 cm（+0.070） |
| 表 8-3（6 行 2 列）页高 | 4.921 cm | 4.992 cm（+0.071） |
| 表 8-4（7 行 3 列）页高 | 5.433 cm | 5.486 cm（+0.053） |
| 表格右框像素亮度 / 线宽 | 灰 179，1 px（144dpi） | **黑 0**，3 px |
| 表宽 / 版心 | 8670 / 8669 twip | 8670 / 8669（无警告） |
| 图高（7 张合计） | 3921 px | 3259 px（3 张竖长图封顶 512） |
| 一级标题数 / 另起页 | 3 / 0 | 3 / 3（8.3、8.5、8.14） |
| 正文行距（实测中位） | 23.3 pt | 23.3 pt（正文不动） |

**表内行距为什么在 WPS 下没变矮**：WPS 12 不把 `docDefaults` 的 1.5 倍继承进表格单元格。
三档探针（同 8 行表，WPS 12 实测表高）：不写 spacing 4.057 cm、显式 240 4.057 cm、
显式 360 **5.980 cm（+47%）**。所以 C3 现在钉死 240：WPS 结果不变（本来就是单倍），
Word 侧从继承 1.5 变 1.0——这部分只能在 Word 里看，本批按禁令未碰 Word COM。

**标题不再掉页底（原本掉下去的两处）**：
- 修前 p9 末行 y=110pt 是「8.5 能耗与环境管理」，下一页才开始正文；
  修后 p9 首行就是「8.5 能耗与环境管理」（另起页 + keepNext）。
- 修前 p14 末行 y=110pt 是「8.14 实施计划与项目管理」，修后 p14 首行是它。
- XML：18 个标题全部 `keepNext` + `widowControl`；3 个正文章 H1 全部 `pageBreakBefore`。

**表格线型 XML（表 8-1）**：`top/left/bottom/right = single/000000/8`，
`insideH/insideV = single/000000/4`，表头 `shd F7F7F7`、`tcBorders bottom = 000000/8`，
单元格 `spacing line=240 auto`，`cantSplit` 9/9 行，右对齐 18 格（序号 + 数量两列）。

## 3. 规范 §C6「2 列表 7580 twip」——复现结论：假阳性

不是表格缩进，也不是列宽算法。`after2-measure.json` 里那页（修前 p4 / 本次 p5）**没有表**，
只有图 8-1：量尺脚本把图内节点的竖边框当成了表格边框（3460+4120=7580 twip，左 2860
= 图内第一个节点边框）。证据：同一文档 5 张真表全部 `tblW=8669`，右边界 10460 twip
（= 1797+8669−6 的描边取整），`overBodyPt ≤ −0.276`；而该页文本只有「图 8-1 总体技术架构」。
量尺脚本已在本批按「表右框 ≈ 版心右边界」过滤，避免再被图内框线误导。

## 4. 截图（PNG，`spike/visual-batch1/evidence-20261203-1643/`）

- 封面：`after-png/page-01.png`（对照 `before-png/page-01.png`）——`pending:` 占位效果
- 含表页：`after-png/page-06.png`（表 8-1，对照 before p07）、`page-12.png`（表 8-3）、`page-15.png`（表 8-4）
- 含三级标题页：`after-png/page-12.png`（8.5.3 在页首）、`page-16.png`（8.14.2）
- 一级标题另起页：`after-png/page-09.png` / `page-14.png`（对照 before `page-09.png` / `page-14.png` 的页底标题）
- 数字底稿：`before-measure.json`、`after-measure.json`、`before-xml-evidence.json`、`after-xml-evidence.json`、`probe-*.measure.json`

## 5. 测试与类型检查

- 新增：`docx-table-style`（14）、`docx-heading-break`（7），全绿。
- 回归：`docx-typography`、`docx-export-format`（+2 图高/图前留白）、`docx-format-profile`（+三线表）、
  `docx-captions-numbering`、`docx-table-fit`、`docx-format-wiring`、`docx-compile-service`、
  `bid-writing-profile`（+typography 技能）、`bid-writing-export-sections`，全绿。
- `tsc --noEmit -p tsconfig.electron.json` 与 `-p tsconfig.json` 均 exit 0。

## 6. 风险与未做

- **C3 在 WPS 下无可测收益**（见上）；它是为 Word 写的保险，不是页数优化。
- **D6 用的是 512 px，不是规范字面的 384 px**：规范括号「≈0.55 版心高 = 288 pt」自相矛盾
  （384px=288pt，而 0.55×698pt=384pt）。取 384px 会把现有 500px 高的图全部缩到 77%，
  并推翻「显示宽 577px」的锚点；本批按「0.55 版心高」取 512px，只有 816px 高的竖长图被缩。
  若产品要按字面 384px，只改 `FIGURE_MAX_HEIGHT_PX` 一处。
- **图内最小字 9pt 未做**：`FONT.sub` 在 `shared/figures/figure-frame.ts`，属第 2 批（本批禁改）。
- **C7 表注**、E3 目录缩进/单倍行距、E4 页眉线宽 0.5pt 未做（不在本批清单里）。
- **附件清单**按决定不做。
- 封面所需字段清单（`project.json` 目前只有 `projectCode` 可用；`client`/`deadline` 语义不是投标人/成文日期）：
  正副本标记、文件类型（技术标/商务标）、投标人全称（盖章）、投标人地址、联系人/电话、成文日期。
  这些现在都印成 `pending:…`，导出后可在 Word 里按前缀搜出。
- 长表跨页仍无「续表」标识（规范未要求，本批未做）。
