# 真机布局两处：首页不铺满 + 标书写作大纲栏检索框过宽

分支 `YueDJ/fix-homepage-maximize-outline`，基线 `origin/main` = `b3a7ba2`。截图与测量数据同目录 `shots/2026-12-02-layout/`（`before-*` / `after-*`）。

## 1. 首页铺满窗口

**根因**（`apps/desktop/src/platform/home.css`）：`.home-workspace` 上写着 `max-width: 1180px`，且没有高度约束。窗口一放大，整页仍是 1180×590.7，钉在内容区左上；1920×1080 右侧白 460px、下方白 373px，2560×1440 右侧白 1100px、下方白 733px。

**改法**
- 去掉整页 `max-width`，改 `width:100%` + `min-height:100%`；三行网格 `auto auto minmax(0,1fr)`，最后一行动态吃满剩余高度。
- 可读性上限只加在文字块：`.home-continue-copy { max-width: 72ch }`（整页/卡片不设上限）。
- 智能体格子 `repeat(2,1fr)` → `repeat(auto-fit, minmax(248px,1fr))`：大屏真的多长一列（248px 是「合同审核智能体」放得下的下限）；1180 以下仍是单列紧凑行。
- 「最近会话」卡片 `grid-template-rows: auto minmax(0,1fr)` + 列表内部 `overflow-y:auto`，行多了在卡片里滚，不再把整页撑高。

**前后对照（内容区 = `.home-workspace`，视口高 800/1080/1440）**

| 视口 | 前 内容宽×高 | 后 内容宽×高 | 前 右/下空白 | 后 右/下空白 | 智能体卡列数 前→后 |
|---|---|---|---|---|---|
| 1280×800 | 990×590.7 | 990×684 | 10 / 93.3 | 10 / 0 | 2 列 248.4 → 2 列 248.4 |
| 1920×1080 | 1180×590.7 | 1630×964 | 460 / 373.3 | 10 / 0 | 2 列 301.7 → 3 列 282.7 |
| 2560×1440 | 1180×590.7 | 2270×1324 | 1100 / 733.3 | 10 / 0 | 2 列 301.7 → 4 列 299.8 |

右侧恒剩 10px 是壳层 `.ui-surface-body` 的 `scrollbar-gutter: stable` 预留（所有页面共用，不属于首页样式；页面本体宽 100%）。下方死区在 1280+ 全部为 0。

## 2. 标书写作：大纲栏下「资料检索 / 对话记录」两个框

**根因**（`apps/desktop/agents/bid-writing/surface/styles.css` + `index.tsx`）：`.bw-search` 一名两用 —— 项目列表工具条上它是 `<input>`（`flex:1 1 220px` + `min-width:160px` + 自带 border/padding），大纲栏里又被当成两条检索行的**容器**（`display:flex`）。容器落在 `.bw-outline` 的**纵向** flex 里，`flex-basis:220px` 变成高度，盒子随窗口长高：1280 高 71.2px、1920 高 138.3px、2560 高 **229.5px**（里面的 input 211.5px），并把 `min-width:160px` 带给这两个框；外框 padding 12px 还把输入框左缘从大纲项的 289 推到 302，右边被列表滚动条差 10px，看起来就是两块又宽又高的空框。

**改法**
- 工具条的输入框改名 `.bw-list-search`（`project-list-view.tsx` 同改），样式原样搬走 —— 项目列表实测仍是 284×32、`flex:1 1 220px`，视觉零变化。
- 大纲栏两条检索行改名 `.bw-outline-search`，只保留行布局：`width/max-width:100%`、`min-width:0`、`box-sizing:border-box`，输入框 `flex:1 1 auto`；「搜索」按钮 `flex:none; white-space:nowrap`（否则 1280 下两个字折行，这一行会比另一行高 14px）。
- `.bw-outline { min-width:0 }`、`.bw-hit` 加 `max-width:100% / min-width:0`，任何栏宽下都不越出大纲栏。

**前后对照（高 800，大纲展开）**

| 窗口 | 形态 | 大纲栏宽 | 盒 前→后 | 「搜索资料」input 前→后 | 输入框左缘 前→后 |
|---|---|---|---|---|---|
| 1024×800 | 抽屉（≤1024 单栏） | 340 | 314×71.7 → 314×28 | 236×53.7 → 262×28 | 298 → 285 |
| 1280×800 | 三栏 | 220 | 194×71.2 → 194×28 | 116×53.2 → 142×28 | 302 → 289 |
| 1440×800 | 三栏 | 260 | 234×71.2 → 234×28 | 156×53.2 → 182×28 | 302 → 289 |
| 1920×1080* | 三栏 | 260 | 234×138.3 → 234×28 | — | — |
| 2560×1440* | 三栏 | 260 | 234×229.5 → 234×28 | — | — |

\* 1920/2560 是「最大化后」那两档，前值取自同一份修前构建。改后三档盒宽恒等于大纲栏内容宽（194/234/314），左缘与大纲项同为 289（1024 抽屉内 285），「搜索对话」input 宽 = 盒宽。列表滚动条造成的 10px 右缘差是原有的（大纲列表自己滚），未动。

## 验证

- `pnpm -r --if-present run typecheck`：9 个 workspace 全 Done。
- `pnpm vitest run apps/desktop/test/bid-writing-surface.test.tsx apps/desktop/test/bid-writing-polish-styles.test.ts` → 60 passed；`home-view.test.tsx home-selectors.test.ts` → 25 passed；新增 `home-layout-styles.test.ts` + polish 新增 1 条 → 16 passed。
- 真机量法：Electron + CDP（`--remote-debugging-port=9222`、独立 `--user-data-dir` 与 `SPARKII_DATA_DIR`，未触碰 owner 实例），每档 `Emulation.setDeviceMetricsOverride` 后**重载页面并重新进入标书项目**再量，避免 React 侧 ResizeObserver 状态滞留。

## 未验 / 取舍

- owner 真机目测未复验（本地量的是同一份渲染层 CSS + 组件）。
- 1024 档是既有单栏 + 抽屉形态，不是三栏；表里按抽屉量。
- 800 高下大纲列表占满后，「对话记录」列表仍只有 ~15px 高（修前 8.4px）—— 属大纲栏高度分配，不在本次两件事内。
- 首页右侧 10px 是壳层滚动条 gutter，未改壳层。
