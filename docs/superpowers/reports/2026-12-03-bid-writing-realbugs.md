# 标书写作工作台 · 四条真机 bug 修复报告

基线 `57c6d74`（本 worktree 先 fast-forward 到 main）；分支 `YueDJ/bid-realbugs`，代码提交 `10a9846`（报告与证据紧随其后）。

## Bug 1 — 章节大纲看不到章节名

- 改：六个行内操作从常驻 flex 子项（实测占 151px）收成行尾一个绝对定位的 24px「⋯」菜单（`ChapterRowActions`，`packages/ui` 的 `Menu/MenuItem`）；`.bw-outline-actions` 改为 `position:absolute; right:calc(状态徽标宽+2px); opacity:0; pointer-events:none`，`:hover`/`:focus-within` 浮现；`.bw-outline-status` 定宽 52px，`.bw-outline-row` 加 `position:relative`。
- 为什么不直接把六个按钮绝对定位贴行尾：实测覆盖层 151px 会把标题的点击区吃掉（hover 后 `elementFromPoint` 在 x≥36 全是按钮，点章节会点到「改名」）。一列宽度只够一个入口。
- 实测（Playwright Chromium，真实 `styles.css` + 真实组件；130 行大纲）：
  - 260px 列：row 234 / 标题 162 / 标签 142 / 状态 52 / ⋯ 24；220px 列（1280 窗口）：标题 **122**（≥120）。
  - hover 前后标题宽度 162→162、行高 37→37；Tab 到「⋯」时 `opacity` 0→1 且 `activeElement` 是「章节操作 1.1」；滚动到中部行高仍 37。
  - 代价（如实说）：浮现时 ⋯ 盖住标签尾部 14px（标签 199 右边界 vs ⋯ 左边界 185），标题文字不换行、不折竖条（`labelLines=1`）。

## Bug 2 — 正文列没有最小宽度

- 改：新增 `surface/column-plan.ts`（纯函数）按 `.bw-columns` 实测宽度算降级顺序：正文 360 下限 → 对话区压到 320 → 才自动收大纲（容器 <1000 先换 220 窄大纲，别急着收）；`.bw-columns` 网格改成 `var(--bw-outline-width) minmax(360px,1fr) var(--bw-splitter-width) var(--bw-chat-width)`，内联变量由规划结果写入；记忆宽度只当上限意愿。≤1024 单列堆叠时规划不再收大纲（并修掉 `.is-outline-collapsed` 选择器权重把单列覆盖掉的老 bug，实测 1024 下对话列被压到 6px）。
- 实测（窗口 → 容器 `.bw-columns` 宽度，与真机反推一致：1280 → 958）：

| 窗口 | 记忆宽度 | 大纲 | 正文 | 对话 |
|---|---|---|---|---|
| 1280 | 默认 / 360 / 539 | 220 | **360** | 336 |
| 1440 | 默认 / 360 | 260 | **456** | 360 |
| 1440 | 539 | 260 | **360** | 456 |
| 1024 | 任意（单列堆叠） | 710 | **710** | 710 |
| 1152 | 539 | 0（自动收起） | **360** | 428 |
| 1100 | 539 | 0（自动收起） | **360** | 376 |

- 正文列 `getBoundingClientRect().width` 全部 ≥360，对话区全部 ≥320，没有竖排。

## Bug 3 — 320px 时 composer 工具条换行错位

- 改：`packages/ui` 里给 `.ui-composer-card` 加容器查询（`container-type:inline-size`，`@container composer (max-width:400px)`）：模型名收到 7ch 缩写、隐藏工作区名与上下文百分比，图标与发送按钮不动；`ModelEffortControl` 的 trigger 补 `title`/`aria-label`（`模型：… · 思考强度：…`）。改动只在 `packages/ui`，未碰 `src/surface/standard-chat.tsx`；雷达的 composer 共用同一份规则（其右栏远宽于 400px，不触发；雷达用例全过）。
- 实测（最坏内容：`kimi/kimi-for-coding` + 高 + 168px 工作区名）：320 / 360 / 420 三档工具条 **286×42 / 326×42 / 386×42**（原来 284×74），模型 99、发送 34×34，同一行、无重叠、无横向溢出。480/560 宽回到整宽布局，长工作区名会整组折行（右组右对齐，高度 74）—— 与本次验收的三档无关，如实记录。

## Bug 4 — 对话标题停在「新会话 · 刚刚」

- 先复现：`apps/desktop/test/ipc.test.ts` 里构造「文件名 id ≠ 内文 header.id」的 jsonl（`…01a23101-….jsonl`，header `01a23102-…`）+ 表记录指向同一路径。修复前该用例失败，`listChatSessions` 返回的正是 `{ firstMessage: '(no messages)', empty: true }` —— 与真机症状一致。
- 改（关联层，不改 Pi 写文件的约定）：`listChatSessions` 用 `pi_session_file` 路径做第二判据（`rawPiSessionFile` → 归一化路径 → 表记录），关联到记录时行 id 用表主键（渲染层手里的 sessionId，高亮靠它），首条消息/名字取文件内容；`includeEmpty` 时同一份 jsonl 不再补一条空行；`deleteChatSession` 删文件也改用记录里的 `pi_session_file`（原来按 id 找文件名，id 不一致会留下孤儿文件）。
- 同类检查：`startNewConversation` 在 `createSession` 成功后先 `loadProjectSessions()` 再切会话 —— 新条目立即出现（不等第一条消息落盘），切过去即高亮。用例 `newSession 之后立刻出现新条目…`，去掉那一次重取就失败（实测 `1 != 2`）。
- 标题仍是平台的 `sessionDisplayName`：首条消息 20 字截断（已有用例断言）。

## 验证

- `npx vitest run` 全量：3364 passed / 9 failed。9 个失败逐条在基线上复跑过，均为既存：`pi-runtime-pool-skill-isolation`、`pi-sdk-host-tools`、`chat-composer-toolbar > orders upload…`、`standard-chat-knowledge > orders the knowledge picker…`、`windows-sandbox-spike`（本机 ACL），另 3 个 `tender-radar-surface` 与 1 个 `bid-writing-material-import` 是并发负载下的 5s 超时（单跑 49 passed）。
- `pnpm -r typecheck` 通过；改动文件 `eslint` 0 error；`apps/desktop pnpm build:renderer` 成功。
- 新增用例：`bid-writing-column-plan.test.ts`(8)、`bid-writing-surface.test.tsx` 新建对话 1 条、`bid-writing-polish-styles.test.ts` 2 条（行内操作脱流/正文下限；规划常量与 CSS 变量一致）、`chat-composer-toolbar.test.tsx` 窄列 1 条。
- 测量脚本为临时 harness（真实 CSS + 真实组件 + 真实 `planColumns`，esbuild 直接从改后源码打包，非旧 dist），交付前已删除；原始数字与截图在 `docs/memory-evidence/bid-realbugs-2026-12-03/`（我这边无法目视图片，截图仅供参考，结论以 JSON 数字为准）。

## 未做 / 不确定

- 记忆宽度被压缩时向右拖拽不会变宽（正文已在下限，只能向左压），是设计取舍，未做提示。
- 480–560px 的对话列在「超长工作区名 + 超长模型名」下仍是两行（右组右对齐），未纳入本次三档验收。
