# 标书导出补齐交付件形态（表格 / 目录 / 页码 / 版本回看）

2026-12-02 · `YueDJ/bid-export` · 代码提交 `8bd1706`（本文件是它的后续 docs 提交）
起因：审计 `docs/superpowers/specs/2026-12-02-bid-writing-user-journey.md` §4 差距 3/5/8 —— 导出只有
标题/段落/列表/图片，用户拿到 .docx 仍然必须进 Word 补表格、加目录页码。

## 1. 表格：Markdown → docx 真表格（`docx-compile-service.ts`）

规则（`splitTableRow`/`parseTableBlock`）：只认「完整表」——表头行 + 分隔行（`---`/`:---`/`---:`/`:---:`）
+ 数据行，表头/分隔行/每条数据行列数必须一致（`\|` 是字面竖线）。表头加粗 + 浅灰底(F2F2F2) +
`<w:tblHeader/>`（跨页重复表头）；列宽按每列最长单元格显示宽度（CJK 记 2）加权换算 twips、合计 9000
（A4 正文宽 15.9cm），`w:tblW type=dxa w=9000` + `w:tblLayout=fixed`（不用 `100%`，避免 Word/WPS 对百分比
写法扯皮）；单元格内支持 `**加粗**` 与 `` `代码` ``（Consolas）；边框单线 808080，内外框齐全。
退化策略：**不合法的半张表整块退回段落**（缺分隔行 / 列数不齐），含 `|`、`---` 的行原样输出，一行不丢。
## 2. 目录：静态标题列表，不写页码（选 a 方案）

`目录` 单独一页（`pageBreakBefore`），按 `#`/`##`/`###`/`####` 缩进（0/320/640/960 twips），只列标题。
代价：目录**没有页码**、不能点击跳转；换来 Word/WPS 打开即正确、无需「更新域」、不会报错。
b 方案没实测：docx v9 确实导出 `TableOfContents`，但它写的是域，Word 首次打开要 F9、WPS 可能显示错误
占位；按「宁可静态可靠」的要求没采用。章节文件以重复自己章标题开头（`## 5.2 总体架构` 在「5.2 总体架构」
章下）时只保留一处，目录也不重复列；只有 ≥2 个标题才生成目录页。contract-review 走另一条
`report-docx` 路径，本次只改共享的 `compileDocx`，它的导出测试保持绿。

## 3. 页脚：真页码域

`word/footer1.xml`（默认页脚）居中 `第 {PAGE} 页 / 共 {NUMPAGES} 页`；`titlePage=true` + 空的 first 页脚
→ 封面（第 1 页）不显示页码；正文一律另起一页。要不要更新域：`PAGE` 由 Word 重新分页时自己算，
`NUMPAGES` 在部分 WPS 版本首次打开可能显示旧值，按一次 F9（Ctrl+A → F9 /「更新域」）即可——这是页码域的
固有行为，不是文件损坏。

## 4. 版本回看（UI）

- 顶栏 `版本 vN` 从只读标签改成入口（`aria-haspopup="dialog"`），点开 `version-panel.tsx`：左侧历史列表
  （版本号 / 时间 / 章节数 / 大小 / 备注 /「当前」标记，最新在前），右侧按章预览（读该版本快照，不是当前稿）。
- 大小：`snapshot()` 新增 `bytes`（UTF-8 字节数）；本次之前的历史版本没有该字段 → 显示「大小未记录」。
- 恢复：面板内 `window.confirm` → `version-store.restoreVersion()`：① 当前稿先 `snapshotIfChanged`（内容没变
  就不新增版本）② 按当前章节逐个 `restoreFile`，与磁盘不同的才写盘（写失败 fail closed 并提示）
  ③ 恢复后的状态再 `snapshot` 一条新版本。历史只增不改，恢复前的稿子随时还能回去。
- 恢复不在 `guardSetupSend` 守卫里（恢复不是发消息），但确认框在前；有未保存草稿时先拦住，否则草稿会盖掉
  恢复结果。

## 5. 测试证据

- `test/docx-export-format.test.ts`(8)：表格 `<w:tbl>` + `gridCol`×3 + 边框 + 表头加粗/跨页重复 + 单元格内
  加粗与 Consolas；缺分隔行、列数不齐两种半张表退回段落且文字都在；目录层级与顺序；目录在正文之前且
  **无 TOC 域**；封面无页码 + 正文另起一页；页脚 `PAGE`/`NUMPAGES` 域。
- `test/bid-writing-version-panel.test.tsx`(4)：列表最新在前 / `<time datetime>` / 章节数 / 大小；预览读版本
  快照（v2 差异存储回退到 v1）；恢复前必须 confirm，取消则不动。
- `test/bid-writing-version-history.test.ts`(5)：`bytes` 落库；内容不变不新增版本；恢复写入新当前内容并追加
  新版本；恢复前的稿子仍可读回；目标版本没有的文件不写盘。
- 真跑了一次导出（直调 `compileDocx` → 解压看 XML）：`document.xml` 有 `<w:tbl>`、`tblW dxa 9000`、
  `tblLayout fixed`、`<w:titlePg/>`；`footer1.xml` 有 `PAGE`/`NUMPAGES`，`footer2.xml`(first) 为空；rels 与
  `[Content_Types].xml` 都登记了两个 footer。
- 回归：`docx-compile-service`(4)、`contract-helpers`(26)、`ipc`+`preload-api`(189)、全部 `bid-writing-*` 分批跑
  （每次 ≤2 套件）全绿；`pnpm -r --if-present run typecheck` 全绿；eslint 只跑改过的文件，0 error。

## 6. 还没做到
- 目录没有页码/交叉引用（静态列表）；要真页码只能上 TOC 域，代价是首次打开要更新域。
- 表格不支持合并单元格、单元格内换行/图片；超宽内容仍需 Word 里微调列宽。
- 没在真实 Word/WPS 里打开验证（本机无 Word），只做了 XML 断言 + 解压检查；本次之前的版本显示「大小未记录」。
