# 第二阶段：首页工作台 + 标书项目列表（v2 收尾与验收）

- 日期：2026-12-02
- 分支：`YueDJ/v2-home-bid-list-main`（直接基于 `origin/main` = `aa3b9a7`，不再堆叠；原 PR #85 因 base 分支被删而关闭，这是同一份改动 rebase 到 main）
- 设计依据：`docs/superpowers/design/2026-12-01-design-notes.md` §2 / §4 / §7 P0、画面
  `2026-12-01-home-redesign.html`、`2026-12-01-bid-projects-redesign.html`、`2026-12-01-theme-v2.html`；
  token 真源 `packages/theme/src/sparkii.ts`
- 顶栏 / 抽屉 / 主题三档以 **已合入的 main（PR #84 的 squash `aa3b9a7`）** 为准：本 PR 不含任何主题或抽屉回退。

## 1. 现状核对（先读再改）

两处界面的 P0 主体在 main 上已经落地，本 PR 不重写它们：

- 首页 `apps/desktop/src/platform/HomeView.tsx` + `home-model.ts`：四区块（继续上次工作 / 待你处理 / 智能体 /
  最近会话）、项目型智能体按 `workspacePath` 去重、最近 5 条 + 「查看全部」聚焦左栏会话搜索、
  按 `surfaceType` 分「平台工作面 / 对话工作面」、空态与骨架都已存在，并有 `home-view` / `home-selectors` /
  `home-layout-styles` 三套测试。
- 标书列表 `agents/bid-writing/surface/project-list-view.tsx` + `project-list.ts` + `requirement-coverage.ts`：
  页头三项统计、工具栏（搜索三字段 / 三态筛选 / 排序 / 列表卡片切换 / 仅看待补需求）、四列行、
  `progress.done/total` 与 0/0 文案、`未核对`、行内四动作（含 `stopPropagation` 与导出禁用）、
  两种空态都已存在。

标书说明里「待复核需要新增章节 `review`，本轮不做」这一条**已过期**：main 的
`chapter-status.ts` / `project-store.ts` 已经是 `todo/draft/review/final` 四态，`project-list.ts` 的
`deriveProjectState` 也已按「drafting 且任一章 review → 待复核」派生，需求核对摘要
（`output/requirements-summary.json`）与「未核对」降级都在。本 PR 因此不再假装只有三态。

所以本 PR 只做**量尺发现的实际缺陷 + 窄窗缺口**。

## 2. 改了什么

1. **1024 左栏 184px**（`packages/ui/styles.css`）：`≤1100px` 时 `.ui-shell-main` 从 `240px 1fr` 收成
   `184px 1fr`，把宽度让给工作面；首页在同一断点已经把平台智能体换成紧凑行（描述隐藏、名称/状态/＋保留）。
2. **首页收回一屏**（`apps/desktop/src/platform/home.css`）：
   - 根容器 `height: 100%`（原来是 `min-height: 100%`，内容一多就整页滚）；卡片 `min-height: 0`，
     下半区仍用 `auto auto minmax(0, 1fr)` 吃满剩余高度，不写死 418 这类魔法数。
   - 平台智能体格子在宽窗从 `minmax(248px,1fr)` 降到 `minmax(160px,1fr)`：1280 的内容区 ~502px
     正好三家并排，「3 + 2」不再多出一行（这一行就是把对话工作面挤出首屏的原因）。
   - 1024 侧：平台智能体仍是单列紧凑行，对话工作面改成两列，省下一行 56px，五个智能体也落在首屏内。
   - 最近会话仍是 `grid-template-rows: auto minmax(0,1fr)` + 列表 `overflow-y: auto`，首屏 5 条。
   - 兵底：智能体卡 `overflow-y: auto`（智能体数多到真放不下时在卡内滚，不挤最近会话）。
3. **项目四态徽标补齐**（`bid-writing/surface/styles.css`）：原先只有 `.bw-badge.review` 一条规则，
   `setup / drafting / exported / unreadable` 四个状态渲染成裸文字。现在四态各有 token 底与描边，
   文字统一用 ink 档；大纲栏章节状态与「未保存」chip 同步改 ink。**待复核浅色原为 4.48:1（差 0.02 未过 AA）**，
   改后 5.58:1。
4. **中文长项目名可看全**（`project-list-view.tsx`）：项目名按钮补 `title`，省略时有完整提示。
5. **骨架条弧度取 token**（同文件）：`border-radius: 5px` → `var(--radius-pill)`，
   顺带修掉 main 上 `surface-token-drift` 那条基线红（`935831e` 引入）。
6. 测试：四态徽标 ink 断言、长名 `title`、1024 左栏宽度、一屏高度约束（`height:100%` /
   `.home-card min-height:0` / 智能体卡内滚动）各一条；没有删测试。

## 3. 验收证据（headless Chrome + CDP，真实组件 + 真实 token/CSS）

窗口 1280×800（首页）/ 1280×900（标书）/ 1024×768，浅色与深色各一次。截图在
`docs/superpowers/reports/shots/2026-12-02-v2-shell/`（`home-*`、`bid-*`）。

首页已经收回一屏，四个组合的 **工作区 scrollHeight == clientHeight**、文档也不滚：

| 画面 | 文档 scrollH↔clientH | 工作区(内容区) scrollH↔clientH | 左栏 | 下半区高 | 智能体卡 scrollH↔clientH | 最近会话列表 scrollH↔clientH / 5 条在首屏 |
| --- | --- | --- | --- | --- | --- | --- |
| 首页 1280 浅 | 800↔800 | 684↔684 | 240 | 382 | 380↔380 | 318↔318 / 5 |
| 首页 1280 深 | 800↔800 | 684↔684 | 240 | 382 | 380↔380 | 318↔318 / 5 |
| 首页 1024 浅 | 768↔768 | 652↔652 | **184** | 350 | 348↔348 | 286↔286 / 5 |
| 首页 1024 深 | 768↔768 | 652↔652 | **184** | 350 | 348↔348 | 286↔286 / 5 |

横向也无溢出：首页四组文档与内容区 `scrollWidth == clientWidth`（1280: 1280/985，1024: 1024/785）。
1024 的平台智能体是紧凑行 48px、领域描述隐藏（`display:none`），名称、状态、＋全部可见。

标书列表（内容宽 985 / 785，左栏 240 / 184）：

| 画面 | 文档 scrollH↔clientH | 内容区 scrollW↔clientW | 行网格 | 列头 |
| --- | --- | --- | --- | --- |
| 标书 1280 浅/深 | 900↔900 | 985↔985 | `200px 180px 180px 300px` | grid（可见） |
| 标书 1024 浅/深 | 768↔768 | 785↔785 | `350px 350px` | none（字段小标签代替） |

对比度（按真实叠加底色计算，取各画面最低值；状态徽标单独量）：

| 画面 | 最低对比度 | 位置 | 其余抽样 |
| --- | --- | --- | --- |
| 首页 浅 | 4.92 | 问候行副文本 `#646A72` on `#F2F3F5` | 主标题 18.11、次级 7.65、命令框 7.65 |
| 首页 深 | 5.72 | 最近会话元信息 `#8C8F94` on `#121316` | 主标题 16.13、次级 7.88 |
| 标书 浅 | 5.46 | 截标日期 `#646A72` on `#FFFFFF` | 列表统计 6.89、覆盖率 88% 5.83、主按钮反白 17.77 |
| 标书 深 | 5.72 | 同上 | 主按钮反白 16.35、覆盖率 6.21 |
| 四态徽标 浅 | 5.58 | 待复核 `#A8390A` on `rgb(249,236,231)` | 准备中 6.83 / 编制中 5.83 / 已导出 5.78 |
| 四态徽标 深 | 6.21 | 编制中 `#7FA6FF` on `rgb(33,40,55)` | 准备中 6.74 / 待复核 6.42 / 已导出 6.21 |

状态不只靠颜色：四态徽标各自带「准备中 / 编制中 / 待复核 / 已导出」文字，章节四段条带 aria-label
（`定稿 1 / 待复核 1 / 写作中 1 / 待写 1`）与文字图例。

## 4. 数据缺失时怎么降级（需设计侧确认的判断）

- 章节 `0/0`：不画 0%，显示「大纲尚未生成，先确认资料与补充需求」（实测画面 p4 行）。
- 需求响应没有持久化摘要：显示「未核对」+「开始核对」，**不显示 0% / 100%**，列表打开不调 LLM。
- 摘要存在但项目在摘要之后又更新：追加「结果可能过期」，不重算。
- `project.json` 读不出来：单独一行「无法读取」，不编章节数字，只给「重新读取」。
- 无审批、无排队：待你处理区显示「没有待你处理的事项」，不用绿勾或插画。
- 无最近会话 / 归档会话 / 空会话：首页跳过归档与空会话；全空时继续卡变成「开始第一项工作」。

## 5. 已知未做 / 需要拍板

- 智能体多于 5 个（或宽度更窄）时，智能体卡会在卡内滚（`overflow-y: auto`），最近会话不受影响；
  此时不会截图对照。
- 标书列表项目变多时整页纵向滚动（列表是长页，不受一屏约束）。
- 真机目测未做（本机只有 headless 量尺与截图）。
- 归档会话 / 空对话 / 无审批等降级由 jsdom 测试覆盖，未出对照截图。
