# 标书写作 · 全文只读的章首标示（P2，补齐）

1. **改了什么**（提交 `feat(bid-writing): 全文只读补章首标示与大纲跳转落点`）
   - `surface/chapter-heads.ts`（新）：`chapterLevel()`、`stripRepeatedChapterHeading()`（纯函数）。
   - `surface/wysiwyg.tsx`：全文只读改为"每个 markdown 文件渲染一次"，章首 `data-chapter-head` / `data-chapter-level` 按 `blockId` 落到章内；大纲跳转滚到章首并高亮 1.6s（`.bw-jump-flash`）。
   - `surface/index.tsx`：`refreshFullChapters` 按文件去重读取、带 `id/title/blockId/level`；`focusChapter` 改为滚到章首。
   - `surface/styles.css`：一级章 22px + 2px 主色分隔条，二级 18px + 细则线；正文 h1–h6 一并走契约字号；全部 `var(--bw-font-*)` / `var(--bw-*)` / `var(--spacing-*)` / `var(--motion-*)`，无字面 hex/px 圆角。
   - 新增用例：`全文只读里章级标题可被识别（一级章首带章号与标题，二级 2.1/2.2 各自成首）`、`章间分隔存在（每个章首一条分隔线，一级章用主色 2px 档）`、`点击大纲后落点可辨识（滚到章首而不是"像没动"，并短暂高亮）`、`重复标题只在完全相同时让位（stripRepeatedChapterHeading）`；原 `builds a dotted chapter tree…` 改为断言落到章首。

2. **前后对比**
   - 前（`bid-writing-fulltext-chapter-boundary-realdata-1440.png`）：16 章里 5.1–5.10 共用 `05-建设方案.md` 却被逐章重复渲染，章与章之间只有 4px 同款块间距，DOM 无任何章首元素。
   - 后（`bid-writing-fulltext-chapter-heads-realdata-light-1440.png`）：16 个章首（第 N 章 22px/2px 主色分隔条，2.1 18px/细则线），共享文件只印一次；点大纲 5.2 落在章首（距正文区顶 8px）并高亮 1.6s。

3. **校验实际输出**
   - `pnpm vitest run apps/desktop/test/bid-writing apps/desktop/test/surface-token-drift.test.ts` → `Test Files 10 passed (10)` / `Tests 109 passed (109)`（基线 105）。
   - `npx tsc --noEmit -p apps/desktop/tsconfig.json` → `EXIT=0`；触及文件 `npx eslint …` 无输出。
   - 真机（`build:renderer` + `build:main` 后启动 Electron，owner 真数据「协和医院」项目）：`heads 16 / rules 16 / level1Font 22px / level2Font 18px / bodyFont 14px / landingOffset 8px / flash true`，1.8s 后 class 回落 `bw-chapter-head`。

4. **没做的**：大纲不支持"滚到哪章就同步高亮哪章"（只在点击时给落点高亮）；章号仍按 `project.json` 的阿拉伯 id 显示（"第 5 章"），未转中文数字；共享文件里非首块的点击仍按整文件进编辑（沿用单文件编辑模型）。

5. **不确定处**：暗色主题下一级章分隔条用 `--color-primaryBorder`（rgba(96,165,250,.32)）对比偏弱，若要更硬可换 `--bw-primary`；剥离重复标题只在"忽略编号/空白后与章标题完全相同"时生效，智能体写成"## 5.2 总体技术架构与实施路径（细化）"会保留原标题、出现两行相近标题（保守取舍，宁可不删正文）。
