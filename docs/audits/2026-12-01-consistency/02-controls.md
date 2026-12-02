# 02 · 四个控件族横向对比（按钮层级 / 卡片 / 空态 / 消息与工具卡）

判据：`DESIGN.md:35-38`（卡片 12px 圆角、主按钮蓝底白字 10px、徽标 pill、抽屉 14px）、`DESIGN.md:56-59`（三种表面范式）。

## A. 按钮层级：四套并行实现

| | 平台 | contract-review | procurement-review | tender-radar | bid-writing |
|---|---|---|---|---|---|
| 类名 | `.ui-btn--primary` | `ui-btn ui-btn--primary` | `.btn.primary` | `.btn.primary` | `.bw-btn-primary` |
| 定义 | `packages/ui/src/styles.css:7-22` | 复用平台 + 局部覆盖 `apps/desktop/src/styles.css:399-401` | `procurement-review/surface/styles.css:158-167` | `tender-radar/surface/radar.css:81-92` | `bid-writing/surface/styles.css:22-34` |
| 高度 | 28/34/40 | 34 | min-height 36 | 32 | 无（padding 8/14 ≈ 37） |
| 圆角 | 10 | 10 | 10 | **9**（`--r-sm`） | 10 |
| disabled | `opacity .55` | 继承 | `.42` | `.48` | **无任何样式** |

- 同一条「主按钮」在 5 处有 3 种高度、2 种圆角、3 种禁用透明度；bid 的「确认信息，开始写作 →」在点击后 `disabled` 但仍显示为可点（`bid-writing/surface/index.tsx:1440`，CSS 无 `.bw-btn:disabled`）。
- contract-review 还把变体写成空格修饰符：`className="ui-btn ok"`、`ui-btn warn`（`contract-review/surface/index.tsx:706-709`），平台 CSS 里没有 `.ui-btn.ok`，只能靠后代选择器 `.contract-risk-actions .ui-btn.ok.active`（`apps/desktop/src/styles.css:399-401`）兜住；离开这个容器就失效。
- 建议：只保留 `Button` 原语 + `variant/primary|ghost|danger` + `size`，procurement/radar/bid 全部换掉；disabled 统一 `.55`。

## B. 卡片：三种边框、两种 hover、一处圆角越界

- `.ui-card`：`border: var(--color-border)`（#EAF0F6）、12px、`shadow-card`、padding 16 — `packages/ui/src/styles.css:37`
- 首页智能体卡：border #EAF0F6、hover 变 `controlBorderHover` 灰 — `apps/desktop/src/styles.css:31-32`
- bid 项目卡 `.bw-card`：border **#E2E8F0**（另一层级）、hover 变 **#2563EB 蓝** — `bid-writing/surface/styles.css:60-69`
- procurement `.cond`：border **#E2E8F0**、padding 14 — `procurement-review/surface/styles.css:222-231,301`
- radar `.card`/`.kpi-card`：border **#E7EDF5**、hover 变 `--border-strong` — `tender-radar/surface/radar.css:107,112`
- 越界：procurement 外层 `.shell` 用 **16px 圆角 + overlay 阴影**（`styles.css:118-128`），DESIGN 只允许 12px 卡片 / 14px 浮层，且卡片不许用重投影（`DESIGN.md:35`）。
- 同一件事（可点卡片）在三个页面给出三种 hover（蓝边/灰边/无），用户无法从 hover 判断「这张卡能不能点」。

## C. 空态：五种方言，其中平台那份没有样式

1. 平台对话草稿：`<div className="chat-empty">` + 主按钮「新建会话」— `apps/desktop/src/surface/standard-chat.tsx:706-712`；**全仓 CSS 无 `.chat-empty` 选择器**（`grep -rn chat-empty --include=*.css` 无结果）⇒ 该空态没有任何居中/间距/字号，且与 `packages/ui` 里现成的 `EmptyState` 原语（`packages/ui/src/primitives/EmptyState.tsx:3-5`）无关。
2. radar 的分叉副本：`.chat-empty-inline` + `.chat-suggestions`（三条建议按钮）— `tender-radar/surface/components/radar-chat-surface.tsx:823-830`，样式 `radar.css:340-346`。
3. contract-review：虚线框 `.contract-empty`（`apps/desktop/src/styles.css:374`）+ 纯文字 `.contract-panel-empty`（`:355`）。
4. procurement：`<p className="none">未命中规则。</p>`，无容器、无动作 — `procurement-review/surface/workbench.tsx:170-176`，样式 `styles.css:510`。
5. bid-writing：`.bw-empty`（`styles.css:77`，弱灰 2.39:1）。
- `EmptyState` 原语在生产代码里只有 `apps/desktop/src/trust/ApprovalDrawer.tsx` 一处在用 ⇒ 应该由它统一「标题 + 说明 + 一个动作」，而不是继续增加第 6 种。

## D. 消息与工具卡：同一份 869 行表面被复制了三次

- 平台原件 `apps/desktop/src/surface/standard-chat.tsx`（869 行）；bid 副本 `bid-writing/surface/standard-chat-bid.tsx`（874 行，`diff` 仅 14 行：文件头注释 + import 路径）⇒ **零改动物理复制**；radar 副本 `tender-radar/surface/components/radar-chat-surface.tsx`（901 行，`diff` 113 行，新增 headerExtra/hideAttachments/disableSendReason/sanitizeOutgoing/suggestions）。
- 已经开始的漂移：平台草稿页是无样式的 `.chat-empty` + 「新建会话」；radar 副本改成建议 chips（上面 C-1/C-2）；bid 副本两者都没有。
- 三份副本里的模型/图片告警挂的是不存在的类：`className="muted chat-vision-warning"`、`"muted chat-model-warning"`（`standard-chat.tsx:830,833`；radar 同位置 `radar-chat-surface.tsx:861,864`），全仓 CSS 无这两个选择器 ⇒ 警告只剩 2.56:1 的小灰字，等同看不见。
- 气泡本身是统一的（`.ui-chat-message`，`packages/ui/src/styles.css:119-122`），工具卡也统一走 `ToolCard`；但工具卡把工程细节直接给用户：裸工具名 `{toolName}`、`Host` 徽标、展开后 `JSON.stringify({input,result})`（`packages/ui/src/patterns/ToolCard.tsx:35,36-38,52`）。

## 共享层 vs 各自写（本段结论）

- 该收进 `packages/ui`：Button 变体层、Card/EmptyState 的使用、`formatFileSize`（contract `surface/DocumentPreview.tsx:5-12` 与 radar `components/document-preview.tsx:11-19` 同函数两份）、文档预览壳（`DocumentPreview.tsx` 与 `document-preview.tsx` 是声明过的 fork）、`denialLabel` 这类「把机器码翻译成人话」的映射。
- 该保持智能体自有：`contract` 的流程条/风险复核卡、`procurement` 的维度对照表、`radar` 的商机列表/详情、`bid` 的大纲与所见即所得编辑器——这些是三种表面范式允许的差异，不该强行统一。
- 不应保留：bid 的 869 行聊天副本（零改动）、`contract`/`procurement` 逐字相同的 `surface/html.ts`（两文件 `diff` 为空）、`report-docx.ts`（`diff` 30 行）。
