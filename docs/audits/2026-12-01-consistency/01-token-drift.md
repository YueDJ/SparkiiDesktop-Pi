# 01 · Token 漂移（基线 61761d4，只读审计）

判据：`DESIGN.md:19-31`（色/圆角/阴影/字号刻度/对比度/暗色），`DESIGN.md:24`（11.5/12/13/14/15/18/22/28，正文 14），`DESIGN.md:25`（次级 ≥4.5:1）。

## 结论

1. 运行时真相源只有一份：`packages/theme/src/sparkii.ts` → `apps/desktop/src/shell/theme.ts:12` 注入 CSS 变量。但它自己就违反 `DESIGN.md:24-25`（xs=11px、md=13px、textMuted 2.56:1）。
2. 三个智能体各写一套平行色板，暗色下只有一半产品跟着变：`contract-review`/`general`/`knowledge-qa` 用 `--color-*`（跟随），`procurement-review`/`bid-writing` 全是字面色值（**不跟随暗色**），`tender-radar` 自带一套（跟随，且做对了）。
3. 6 个 `ui/theme/tokens.json` 是死配置：只被打包/验签（`packages/config/src/loader.ts:31,61-62`），从不渲染；且三种形状互相冲突，交给 `resolveTheme` 会直接抛 `THEME_INVALID`（`packages/theme/src/tokens.ts:11-18` 要求 8 个分组）。

## 漂移总表（值 → 出现位置 → 建议归属）

| 值 | 出现位置 | 建议归属 |
|---|---|---|
| 主色 `#2563EB` | `packages/theme/src/sparkii.ts:32`；`bid-writing/surface/styles.css:32`（文件内 21 次）；`procurement-review/surface/styles.css:9`；`tender-radar/surface/radar.css:11`；`bid-writing/ui/theme/tokens.json:2`；`procurement-review/ui/theme/tokens.json:1` | 只留 theme |
| 主色（另一说）`#0F766E` 青绿 | `contract-review/ui/theme/tokens.json:1`；`knowledge-qa/ui/theme/tokens.json:1`（`general` 为 `{}`） | 删除或并入 theme |
| 等待橙 | theme `#C2410C`（`sparkii.ts:37`）／radar `--amber:#B45309`（`radar.css:13`）／bid `#B45309`+`#FEF3C7`（`styles.css:75`）／procurement 横幅 `#FFFBEB`+`#FDE68A`+`#92400E`（`styles.css:440-444`）+ `#F5C16E`（`:220`） | 语义色收进 theme，新增 `--color-warnSoft` 供横幅 |
| 弱灰（正文级） | theme `textMuted #94A3B8`（`sparkii.ts:31`）／radar `--text-3:#5F6F86`（`radar.css:10`）／procurement `--text-3:#64748B`（`styles.css:8`）／bid `#94A3B8`（`styles.css` 14 次，如 `:77,212,298`） | 收进 theme，改 `#5B6B80`/`#93A4BB`（DESIGN 指定值） |
| 边框 | theme `border #EAF0F6`、`borderStrong #E2E8F0`（`sparkii.ts:27-28`）／bid 全用 `#E2E8F0`（31 次，如 `styles.css:23,44,61`）／radar `#E7EDF5`+`#D6E1EE`（`radar.css:8`）／procurement `#EAF0F6`+`#D7DEE8`(4 次)+`#E2E8F0`（`styles.css:4-5,100`） | 只留 theme 两个层级 |
| 画布底色 | theme `#F5F7FB`／bid `styles.css:5`／procurement `styles.css:2`／radar `#F4F6FA`（`radar.css:7`）／procurement 内容区 `#F7F9FC`（`styles.css:175,429`） | 只留 theme 的 bg；内容区分层用 `controlBg` |
| 圆角 | theme 12/10/14/8/999（`sparkii.ts:5`）／radar 9px+7px（`radar.css:17`）／procurement `.shell 16px`（`styles.css:121`）／`contract-risk-check 5px`（`apps/desktop/src/styles.css:386`） | theme；删 9/7/16/5 |
| 控件高度 | theme 28/34/40（`sparkii.ts:15`）／radar `.sort-select 32px`（`radar.css:390`）／procurement `.kb 36px`、`.range 32px`（`styles.css:346,382`）／bid 无高度（`styles.css:22-30`） | theme `--control-height-*` |
| 阴影 | theme `0 2px 8px` / `0 8px 24px`（`sparkii.ts:6`）／radar `--shadow-lg:0 24px 60px`（`radar.css:16`）／procurement `.shell` 用 overlay 当卡片（`styles.css:122`） | theme 两档；卡片不许用 overlay |
| 字号字面值 | 硬编码 `12px`×34、`11px`×20、`13px`×14、`14px`×10、`10px`×3、`8px`×1；越界值 `16px`（`bid…/styles.css:90`、`procurement…/styles.css:305`）、`17px`（`procurement…/styles.css:264`）、`20px`（`bid…/styles.css:20`）、`21px`、`24px`（`radar.css:97`、`contract-review/surface/styles.css:97`） | 全部改 `--font-size-*`，去掉 16/17/20/21/24 |

## 字号与对比度实测（WCAG，浅色底 `#FFFFFF`）

- `--color-textMuted #94A3B8`：**2.56:1**（白底）／2.39:1（`#F5F7FB`）／2.45:1（`controlBg`）——远低于 4.5。承载正文级信息的地方：`packages/ui/src/styles.css:230`（`.ui-settings-row-desc`）、`:131`（`.ui-menu-item-hint`）、`apps/desktop/src/styles.css:404`（`.contract-risk-status` 显示「未处理/已确认」）、`:359`（`contract-doc-meta` 类型与大小）、`bid-writing/surface/styles.css:212`（`.bw-hint`）、`:250-251`（`.bw-hit-snippet` 检索摘要）。
- 暗色 `--color-textMuted #64748B` on `#111A2C`：**3.65:1**（`sparkii.ts:67`）。
- 做对的样本：`radar.css:10` `#5F6F86`=4.73:1、暗色 `#93A4BB`=6.84:1，且有测试守着——`apps/desktop/test/tender-radar-surface.test.tsx:759-781`（AA 断言）、`:752-758`（14px 正文、无 sub-11px）。**同一份 DESIGN.md，只有 tender-radar 有测试守住。**
- 低于 11.5px 下限：`packages/ui/src/styles.css:89`（10px 徽标）、`:180`（10px 文件图标字）、`:184`（8px PDF 角标）、`:189`（11px 文件类型）；`apps/desktop/src/styles.css:359,386,405`（11px）；`bid…/styles.css:136`（10px）、共 11 处 11px；`procurement…/styles.css:109,335,507`（11px）。根因是 `--font-size-xs:11px`（`sparkii.ts:10`）。

## 暗色主题正确性

- 缺失：`bid-writing/surface/styles.css` 与 `procurement-review/surface/styles.css` 无任何 `html.dark` 规则 → 暗色下这两个智能体整页仍是浅色（bid 根节点 `styles.css:2-11` 写死 `#F5F7FB`/`#1E293B`；procurement 在 `styles.css:1-33` 用 `.procurement` 作用域重定义全量色板）。
- 一致：radar `radar.css:24-33` 绑 `html.dark`；theme `sparkii.ts:58-92` 与 `DESIGN.md:31` 逐值一致（bg/surface/border/text/primary/risk/warn/ok 全对）。

## 最小修复（S）

1. `packages/theme/src/sparkii.ts`：`size-xs` 11→11.5px，`size-md` 13→14px，`textMuted` 浅 `#5B6B80`／暗 `#93A4BB`，新增 `warnSoft`。
2. `packages/theme/test/sparkii.test.ts` 补两条守卫（字号刻度、对比度），把 radar 的手写测试提升为全局契约。
3. 删掉 6 个 `ui/theme/tokens.json` 或让 `loader.ts` 用 `resolveTheme` 校验；否则下一轮一定有人照 `#0F766E` 再写一遍。
