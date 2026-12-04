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
