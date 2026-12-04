# 界面反馈渠道治理（标书写作先落地）

分支 `YueDJ/chan-notice`，base `origin/main` = `862546f`。真机数字在
`docs/memory-evidence/feedback-channels-2026-12-05/feedback-channels-measure.json`，
截图同目录（本机无法目视图片，结论以 JSON 数字为准）。

## 1. 根因（不是样式问题，是「明细走了正文渠道」）

owner 原话：「页面下方出现一个提示信息，是一个图表的 json 信息，然后把整个画面都往上移了一点」。

链路（数据源 → 中间层 → UI 元素）：

1. 数据源：`generateFigure()` 把图结构落盘成 `output/figures/<name>.json`
   （`apps/desktop/agents/bid-writing/surface/index.tsx:2679`，`JSON.stringify(spec, null, 2)`）。
2. 中间层：正文里渲染出的图带一个「编辑图源」按钮（`surface/wysiwyg.tsx:111`），
   点击 → `editFigure(src)`（`surface/index.tsx:2727` 起）读回该 `.json` 全文，塞进
   `setEditingFigure({ name, source })`。
3. UI（插入点，**病灶**）：`surface/index.tsx:3478` 的 `editingFigure && <div className="bw-modal-backdrop">…<textarea className="bw-figure-source" value={source}/>`
   —— 这一组 `.bw-modal-backdrop / .bw-modal / .bw-modal-title / .bw-modal-hint /
   .bw-figure-source / .bw-modal-actions` 在仓库里**一个 CSS 都没有**（改前 grep 全仓 0 命中，
   只有 TSX 里的类名）。没有 `position: fixed`，于是这坨块以普通文档流追加到
   `.bw-workbench` 末尾：页面下方凭空多出「标题 + 说明 + 一屏 JSON + 两个按钮」。
4. 同时 `notify()` 把长文本塞进编辑区底部的 `{status && <span className="bw-status">}`
   （旧 `index.tsx:3343`），该行无定高、可换行 —— 一句话变成多行，工具条自己长高。

触发条件：**点正文里任一张图的「编辑图源」（或点图片本身）就出现**，每次必现；
与导出、重渲无关（那两条是另外两处同源问题，见下表）。

## 2. 改法（渠道组件，不是给这一条打补丁）

新增 `apps/desktop/agents/bid-writing/surface/feedback.tsx`，按 DESIGN.md 渠道表一棵树：

| 渠道 | 组件 | 关键实现 |
|---|---|---|
| 进行中 / 状态 | `StatusSlot` | 常驻占位、`height:18px`、单行省略 → 出现消失都不换高度 |
| 瞬时结果 | `NoticeToast`（+ `NoticeStack`） | `position: fixed` 浮层，ttl 夹在 3–6s，展开详情时停表 |
| 要读的明细 | `PayloadDialog` | `position: fixed` 遮罩 + 定高滚动区 + 复制按钮；可切换成可编辑 textarea |
| 裸 payload 拦截 | `looksLikePayload()` / `oneLine()` | 认出来只给「内容较长（N 字），点详情」摘要，原文只进弹窗 |

接线：

- `index.tsx:3343` 状态条 → `StatusSlot`（payload 型提示旁边直接给「详情」按钮 → `notice-detail-dialog`）。
- `index.tsx:3478` 图源编辑 → `PayloadDialog`（`data-testid="figure-source-dialog"`，定高 200px 起、`max-height:46vh`、复制/保存并重绘/关闭）。
- `index.tsx:3011 / 3026` 两处导出横幅、`project-list-view.tsx:440 / 450` 列表页错误与导出横幅 → 包进 `NoticeStack`（fixed，右下角），去掉「在顶栏下插一行把三栏整体压下去」。
- `version-panel.tsx:192` 面板内错误 → `StatusSlot`（面板是定高列，错误不能再把按钮顶走）。
- `styles.css` 补齐 `.bw-modal-*` 一组（以前 0 规则）与 `.bw-status-slot` / `.bw-notice-*`。

## 3. 同类排查（bid-writing surface，逐条判渠道）

grep 口径：`notice|alert|banner|toast|JSON.stringify|role="(alert|status)"` + 全量 className 对账。

| 位置 | 现象 | 渠道判定 | 处置 |
|---|---|---|---|
| `index.tsx:3478` `.bw-modal-*` 图源编辑 | 裸 JSON 进流、页面位移 | 明细 → 弹窗 | 改 `PayloadDialog`（本次主修） |
| `index.tsx:3343` `{status && <span className="bw-status">}` | 长文本换行、工具条长高 | 进行中 → 固定槽位 | 改 `StatusSlot` |
| `index.tsx:3011` 素材待插入横幅 | 顶栏下插行，正文下移 49px | 需阅读 → 浮层 + 详情 | 进 `NoticeStack` |
| `index.tsx:3026` 导出体检/拦截横幅 | 同上 | 需阅读 → 浮层 + 详情 | 进 `NoticeStack` |
| `project-list-view.tsx:440` 列表读盘失败 | 列表上方插行 | 错误 → 浮层 + 重试按钮 | 进 `NoticeStack` |
| `project-list-view.tsx:450` 列表页导出结果 | 同上 | 需阅读 → 浮层 | 进 `NoticeStack` |
| `project-list-view.tsx:591` 列表状态栏 | 底部插行 | 进行中 → 固定槽位 | 改 `StatusSlot` |
| `version-panel.tsx:192` 面板错误 | 定高列被顶开 | 进行中/错误 → 固定槽位 | 改 `StatusSlot` |
| `index.tsx:2515` 块归属被拒（红字） | 对话气泡内行内卡 | 决策 → 行内决策卡 | 保留（自带说明，不自动消失） |
| `index.tsx:2823` 向导字段错误 | 表单内联 | 决策 → 行内 | 保留（表单校验就地提示） |
| `standard-chat-bid.tsx:919/970/973/981` 发送阻断 / 视觉 / 模型提示 | 对话列内联卡 | 决策 → 行内决策卡 | 保留：都在对话列内、不移动正文；文案由 `send-feedback.ts` 截到 120 字一行 |
| `index.tsx:3417` 重渲结果面板 | 已有 fixed 遮罩模态 | 明细 → 弹窗 | 保留（本就合规矩） |
| `index.tsx:3109` 工作区抽屉文件预览 `<pre>` | 抽屉内看原始文件（含 `*.json`） | 明细 → 抽屉 | 保留（`position:absolute` 抽屉、截 5000 字） |
| `figure-chart-html.ts` `emptyFigure(notice)` | 图内文案（无数据/缺 series） | 图元自身 | 保留（属于图，不属于页面提示） |

顺带清掉的两类隐患：

- **裸 payload 进 UI**：状态条 / 横幅文本统一过 `oneLine()`；`looksLikePayload()` 认出的内容不再上页面，只留摘要 + 「详情」。
- **无预留插入推挤布局**：所有临时提示只剩两种落点 —— 常驻 `StatusSlot` 或 `position: fixed`（`NoticeStack` / `PayloadDialog`）。

## 4. 真机验证（Playwright Chromium + 真实 styles.css + 真实组件）

方法：`esbuild` 分别打包「修前代码 + 修前 CSS」与「修后代码 + 修后 CSS」两个入口，
同一份三栏骨架（`.bw-workbench` 定高、`overflow:hidden`，与壳层一致），
Chromium 1440×800 / 1024×800，量 `getBoundingClientRect()`。

**幕 A：点「编辑图源」（图元 JSON 出现）**

| 窗口 | 版本 | 正文标题 top | 三栏顶 top | 三栏高 | 编辑区底边（`.bw-editor-bar` top） | 编辑区高 | 状态条高 |
|---|---|---|---|---|---|---|---|
| 1440 | 修前 | 122 → 122 | 77 → 77 | 707 → **588**（−119） | 735 → **590**（**−145**） | 636 → **491** | 37 → **63** |
| 1440 | 修后 | 122 → 122 | 77 → 77 | 707 → 707 | 740 → 740 | 641 → 641 | 32 → 32 |
| 1024 | 修前 | 114 → 114 | 69 → 69 | 719 → **600**（−119） | 739 → **489**（**−250**） | 648 → **398** | 37 → **168** |
| 1024 | 修后 | 114 → 114 | 69 → 69 | 719 → 719 | 744 → 744 | 653 → 653 | 32 → 32 |

DOM 对账（同一次测量）：修前 `textarea.bw-figure-source` 在 `.bw-workbench` 流里
（top 707 / 高 36），`"nodes"` 出现在 `.bw-manuscript` 文本里；修后它只存在于
`[role="dialog"]` 内，`.bw-manuscript` 文本里没有 `"nodes"`。

**幕 B：导出提示出现**

| 窗口 | 版本 | 正文标题 top | 三栏顶 top | 三栏高 |
|---|---|---|---|---|
| 1440 | 修前 | 122 → **171**（+49） | 77 → **126** | 707 → 658 |
| 1440 | 修后 | 122 → 122 | 77 → 77 | 707 → 707 |
| 1024 | 修前 | 114 → **163**（+49） | 69 → **118** | 719 → 670 |
| 1024 | 修后 | 114 → 114 | 69 → 69 | 719 → 719 |

结论：修后两幕、两档窗口的位移全部 **0.00px**；关掉提示后回到基线（`returnsToBaseline: true`）。
修前是「图元 JSON 把编辑区顶掉 145 / 250px」「导出提示把正文压下 49px」。
1024 窄窗不回归：和 1440 一样全 0，且状态条恒 18px（修前会被 JSON 撑到 168px）。

## 5. 测试

- 新增 `apps/desktop/test/bid-writing-feedback-channels.test.tsx`（9 条）：
  ① 提示出现/消失时页面容器（`.bw-workbench` / `.bw-columns` / `.bw-manuscript`）里
  参与文档流的子节点数量不变 + 槽位定高、浮层 `fixed` 的 CSS 契约；② 明细进弹窗
  （`role=dialog`、`aria-modal`、可复制、不在 `.bw-columns` 内）；③ 旧行为回归：
  图表源 JSON 不得出现在正文流 / 状态条原文里。
- 受影响套件（分开跑）：`bid-writing-feedback-channels`(9)、`bid-writing-polish`(13)、
  `bid-writing-project-list`(21)、`bid-writing-surface` + `bid-writing-wysiwyg`(59) 全过。
- `pnpm -r --if-present run typecheck` 通过。
- 既存失败（与本次无关，改前基线同样失败）：`bid-writing-polish-styles.test.ts >
  drives colours from design tokens` —— 基线 `styles.css` 里已有 3 处
  `var(--bw-risk, #b42318)` 原始色兜底，改后未新增。

## 未做 / 不确定

- 对话列内的行内决策卡（发送阻断 / 模型提示）保持原样：它们不移动正文，且自带按钮，
  属渠道表第 1 行；若以后要收进浮层，得同时改 `standard-chat-bid.tsx` 与
  `radar-chat-surface.tsx`（`chat-surface-parity.test.ts` 逐字锁两份副本）。
- `StatusSlot` 的「详情」只在 `looksLikePayload()` 认出来时出现；一行就能说完的提示
  不给多余入口（避免每个提示都挂按钮）。

---

# 退回一轮：视觉不合格 → 修视觉口径 + 补真机（Electron）证据

owner 看了上一轮的截图（`after-figure-1440-notice.png`）：弹窗透明、无遮罩、无卡片、
"内容较长（330 字），点「详情」查看 **详情**" 文案重复。

## 1. 先判伪：透明是**证据失真**，不是产品 bug（已用真 token 复跑证实）

根因：我的量尺 harness 只挂了 `apps/desktop/agents/bid-writing/surface/styles.css`，
没挂壳层注入的全局主题变量。`apps/desktop/src/shell/theme.ts:19` 会在 `<head>` 写
`cssVariables(sparkiiLight)` + `cssVariables(sparkiiDark, '.dark')`（`packages/theme/src/tokens.ts:21`），
`.bw-root` 里的 `--bw-surface / --bw-shadow-overlay / --bw-r-overlay` 全是
`var(--color-* / --shadow-* / --radius-*)` 别名——没有那一份，`background / box-shadow /
border-radius` 全部解析成空值，卡片自然透明、没有阴影与圆角。

复跑（`docs/memory-evidence/feedback-channels-2026-12-05/round2/harness-measure.json`，
注入与壳层同一份 token 后，用**上一轮提交的代码与 CSS**）：

| 版本 | 卡片底色 | 圆角 | 遮罩 |
|---|---|---|---|
| 上一轮（旧 CSS） | `rgb(255,255,255)`（深色 `rgb(18,19,22)`） | 14px | `color(srgb .078 .086 .102 / 0.22)`（深色是 `.93` 白纱） |
| 本轮（新 CSS） | 同上（surface 底没变） | 14px | `rgba(15,23,42,.45)`（深色 `rgba(0,0,0,.58)`） |

结论：**上一轮截图的透明是我的量尺缺 token 造成的**；但同一份数字也暴露两个真问题：
遮罩只有 22% 淡纱，且深色主题下是「文字色合成」= 一层发光白纱。这两条按 owner 的口径改了。

## 2. 视觉与交互口径（已落下代码，并写进 DESIGN.md 渠道表下面）

- 遮罩：`--bw-scrim` 令牌，浅色 `rgb(15 23 42 / 45%)`、深色 `rgb(0 0 0 / 58%)`（`.dark .bw-root` 覆盖），
  `z-index: 60`；版本面板与重渲结果面板的遮罩也统一走这一层（原来也是 22%）。
- 卡片：`surface` 底 + 1px 边框 + `--bw-r-overlay` 圆角 + `--bw-shadow-overlay`，
  宽 `min(720px, 100%)`、内边距 20px、最高 78vh；标题行右侧 ×；底部按钮**右对齐**（复制在左，取消、保存在右）。
- 标题：`编辑图源（高级）`；标题下面**只放一行路径**（mono 小字、中间省略：`middleEllipsis`）。
- 工程师文案删除：原来那句「结构图改节点与连线，数据图改 categories / series / source…」
  压成 15 字提醒「改动需结构合法，保存后自动重绘」。
- 行为：Esc / 点遮罩 / × 都能关；打开时 `body{overflow:hidden}` 背景不滚动；
  焦点进弹窗（可编辑的落在代码区），关掉后回到触发它的「编辑图源」按钮。
- 顺带修掉两个让焦点无法归还的坑：① 点图不再把章节切成源码态（`wysiwyg.tsx` 里
  `startEdit` 不再调 `onEditStart`）；② markdown 的 `img` 组件身份改成 `useMemo`
  稳定引用、`onEditFigure` 用 `useCallback`（否则每次父级渲染都重建图块，按钮一被卸载焦点就掉回 body）。
- 文案重复：`oneLine()` 遇到 payload 只返回「内容较长（N 字）」，动作词交给渠道自己的按钮；
  状态条、toast、弹窗摘要、图块占位统一口径。

## 3. 真机（Electron）证据 —— `electron/`

从本 worktree 构建（`pnpm build:renderer` + `pnpm build:main`），独立 `--user-data-dir` 与
`SPARKII_DATA_DIR` 都放在 worktree 内的 `.tmp-electron/`（写盘前断言前缀，脚本内 `assertInsideWorktree`），
模型侧一步没走：用应用自己的 IPC（`createSession` / `workspaceWrite` / `renderDiagram`）造了一个
带图的项目，然后正常点开会话与「编辑图源」。

脚本：Playwright `_electron.launch` 接管真实窗口（窗口用 `BrowserWindow.setBounds` 真resize，
不是视口仿真；被测窗口是 `isVisible()` 那一扇），量 `getBoundingClientRect()`。

| 主题 | 窗口 | 正文首行长 top | 章节标题 top | 三栏 top/高 | 编辑区条 top | 正文滚动条 | 焦点回按钮 |
|---|---|---|---|---|---|---|---|
| 浅色 | 1440×860 | 0 | 0 | 0 / 0 | 0 | 0 | ✅ |
| 浅色 | 1204×860 | 0 | 0 | 0 / 0 | 0 | 0 | ✅ |
| 浅色 | 1024×860 | 0 | 0 | 0 / 0 | 0 | 0 | ✅ |
| 深色 | 1440×860 | 0 | 0 | 0 / 0 | 0 | 0 | ✅ |
| 深色 | 1204×860 | 0 | 0 | 0 / 0 | 0 | 0 | ✅ |
| 深色 | 1024×860 | 0 | 0 | 0 / 0 | 0 | 0 | ✅ |

弹窗本体（1440 浅色）：遮罩 `rgba(15, 23, 42, 0.45)`、`z-index: 60`、矩形 `0,0 1440×860`
（`document.elementFromPoint(12,12)` 命中的就是遮罩 → 盖住顶栏）；卡片 `720×397 @ (360, 231)`、
底色 `rgb(255,255,255)`、圆角 `14px`；标题 `编辑图源（高级）`；路径行 `output/figures/fig-arch.json`；
提醒 15 字；按钮 `[复制, 取消, 保存并重绘]`；打开期间 `body.overflow = hidden`；
打开后焦点 `bw-modal-payload bw-figure-source`，Esc 关掉后 `document.activeElement.className = bw-fig-edit`；
点遮罩关闭、点 × 关闭各验一次（均 true）。

截图（浅/深 × 1440/1204/1024，notice 与 closed 各一张，共 12 张）：
`docs/memory-evidence/feedback-channels-2026-12-05/electron/electron-{light,dark}-{1440,1204,1024}-{notice,closed}.png`，
原始数字 `electron/electron-measure.json`。

## 4. 这轮改了哪些文件

- `apps/desktop/agents/bid-writing/surface/feedback.tsx`：`oneLine` 去掉动作词、新增 `middleEllipsis`；
  `PayloadDialog` 加 `meta` 行、Esc、滚动锁、焦点进出、取消按钮、按钮右对齐。
- `apps/desktop/agents/bid-writing/surface/styles.css`：`--bw-scrim` 令牌（含 `.dark` 覆盖）、
  三处遮罩改用令牌、卡片/路径行/代码区/按钮行按口径重写。
- `apps/desktop/agents/bid-writing/surface/index.tsx`：图源弹窗标题/路径/提醒、`onEditFigure` 稳定引用。
- `apps/desktop/agents/bid-writing/surface/wysiwyg.tsx`：点图不再切源码态；`img` 组件稳定身份。
- `apps/desktop/test/bid-writing-feedback-channels.test.tsx`：新增「摘要不含动作词」「路径中间省略」
  「标题/路径/提醒/按钮顺序」「Esc/遮罩/× 关闭 + 焦点归还 + 背景不滚动」用例（13 条全过）。
- `DESIGN.md`：渠道表下面新增「模态与遮罩口径」一节。

## 5. 误判与遗留（如实记）

- 上一轮 `after-*.png` / `before-*.png` 属于缺 token 的量尺，保留作历史，**结论作废**；
  有效数字看 `round2/`（harness，带 token）与 `electron/`（真机）。
- 真机初次尝试用 `BrowserWindow.getAllWindows()[0]` 拿到的是隐藏窗口（应用有 2 扇窗），
  尺寸没生效；改成 `isVisible()` 那扇后才是真窗口 resize，证据里记了 `winInfo`。
- 真机上「打开弹窗」的点击用 DOM `dispatchEvent('click')`：Playwright 的自动滚动会先把正文
  滚 195px，那是测试工具的位移，不是弹窗的（`probe2` 里逐层 rect 已确认）。产品侧另有一条
  硬断言：打开前后 `.bw-wysiwyg-body` 的 `scrollTop` 差为 0。

## 6. 第 3 轮：代码区可读性（浅色深底深字）

- 病灶：`styles.css` 的 `.bw-modal-payload` 用 `--bw-code-bg`（浅色 `#16181C`）当底，
  字色却写 `--bw-text`（`#14161A`）→ 对比度 **1.02:1**，图源代码在弹窗里就是一块黑块。
- 改：字色 `--bw-code-text`（浅色 `#FFFFFF` / 深色 `#EDEFF2`），补 `caret-color` 与
  `::selection`（`--bw-accent` 底 + `--bw-on-primary` 字，两套主题都 ≥4.5）；**底面没动**
  （与聊天里 `.bw-msg-text pre` 同一套口径，产品里代码块就是深色）。
- 对比度（WCAG，浅色 `#16181C` 底 / 深色 `#212226` 底）：浅色 **1.02 → 17.77**、深色 **13.80**。
- 测试：新增 `apps/desktop/test/bid-writing-code-contrast.test.ts`（4 条）——沿 `--bw-*`
  别名链把 `.bw-modal-payload` 声明的 background/color 追到 `packages/theme` 的真实令牌值再算
  对比度，两套主题各一次；把字色改回 `--bw-text` 时浅色那条会红（实测 `expected '#14161a'
  to be '#ffffff'`，guard 同时点名 `.bw-modal-payload`），改后 4/4 绿。
- grep 结论：全仓除 `.bw-modal-payload` 外，没有别的元素拿 `--bw-code-bg` 当底再配
  `--bw-text`（`.bw-msg-text pre` 本来就是 `--bw-code-text`；`packages/ui` 的 `.ui-payload`
  用的是 `--color-controlBg` + `--color-textSecondary`，不在这条链上）。这条结论已写成
  guard 用例，以后新增代码块样式会被同一条规则拦下。
- 真机（浅色，真实窗口）：`.bw-modal-payload` 计算值 `color rgb(255,255,255)` /
  `background rgb(22,24,28)` / `caret-color rgb(255,255,255)`，等于 17.77:1；
  截图 `docs/memory-evidence/feedback-channels-2026-12-05/electron/round3/electron-light-{1440,1024}-dialog.png`
  （1440: 卡片 720×397、代码区 679×220；1024: 代码区 679×220，均无横向溢出），
  机器 DPI 150%，截图是 1.5× 超采样。深色未重拍（第 2 轮已确认）。
