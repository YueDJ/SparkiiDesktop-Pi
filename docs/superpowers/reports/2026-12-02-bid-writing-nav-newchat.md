# 标书写作导航与新建对话（feat/bid-nav-newchat，基于 76eabed）

## 1 侧栏「标书写作」类别 — `packages/ui/src/patterns/Shell.tsx`
projectScoped 智能体不再"一个项目一个 hideHeader 分组"，改成**一个分组头**（AgentGlyph + 智能体名、
可收起）下挂项目行：仍一行一项目（优先 `workspaceName`）、`noReorder: true`、点行开最新会话。
测试：`test/shell.test.tsx`「collapses projectScoped sessions into one row per workspace under the
agent group head」（原用例钉的是"没有分组头"，按新行为改写）+ `test/app-general.test.tsx` 同断言（真 App）。

## 2 ＋ 在聊天区右上 + 真的切到新会话
**根因（贴证据）**：surface 没坏 —— `createSession` 成功、`actions.openSession(newId)` 也调了，但壳层那条
通路是 `bindSession()`：`src/platform/current-work.ts:46` `if (!isSession(current) || current.sessionId != null)
return current;` 只跟随草稿；工作台 frame 早绑着上一条会话 → `sessionId` 永不变化 → `useAgentSession`
不重开 → 聊天区继续画旧 `entries`。把新通道临时改回 `bindCurrentSession` 重跑新测试，失败信息是
`expected "vi.fn()" to be called with arguments: [ 'new-1' ]`（createSession 已调用、`openChatSession('new-1')`
0 次）。"只跟随草稿"是有意的（`current-work.test.ts` 防迟到结果拖走用户），故不改它。
- `src/surface/contract.ts`：新增可选 `actions.focusSession(id)`（= 点侧栏那一行）。
- `src/App.tsx`：`focusSession` → `onOpenSession`（openHistory + 重取目录）；`openSession` 语义不变。
- `bid-writing/surface/index.tsx`：＋ 移到聊天区头部右上角 `IconButton`（`aria-label`/`title` = 新建对话，
  走共享对话区既有的 `headerExtra` 插槽，不动与雷达逐字一致的正文 → parity 绿）；切会话统一走
  `openConversation`（focusSession ?? openSession），对话记录行点击也用它；`startNewConversation` 补
  try/catch 与 `{ code, message }` 回执拆包（`errorText`）。
- `bid-writing/surface/styles.css`：`.bw-chat-new-conv { order: 9 }` 排到详略档之后（最右），
  标题 `flex: 1 1 auto` 保证窄列先省略标题。
- 顺带修一处串台：`bid-chat.tsx` 曾拿"切换那一帧仍属上一条会话的 entries"给新会话起名（新对话被安上
  旧对话首条消息）；现在先记下那批 entries 再不发言。
- 测试 `test/app-bid-new-conversation.test.tsx`（真 App + 真壳层）：① 点＋ → createSession(同 workspace)
  → `openChatSession('new-1')` → 聊天区里旧 user/assistant 消息为 0、空态在、输入框可发（prompt 落在
  'new-1'）、对话记录新行高亮且标题「新会话 · 刚刚」；② 连点两次 = new-1/new-2 两条，停在 new-2，无残留。

## 3 对话记录标题 — `bid-writing/surface/index.tsx`
- `conversationLabel` 不再拿项目名当对话行标题（项目名只属于侧栏项目行）：title（≠项目名）→ 首条消息
  20 字 → 「新会话 · 相对时间」，规则仍只有 `src/session-display-name.ts` 一份。
- 事件驱动刷新：抽 `loadProjectSessions`，订阅 `chat-event`，内容事件 → 300ms 防抖重取（不轮询）；判据
  抽到新模块 `src/surface/session-events.ts`，App 侧栏引用同一份。
- 测试：`bid-writing-surface.test.tsx`「空会话不拿项目名当标题…」（同项目两条空对话标题都是「新会话 · …」
  且互不相同、无内部 id；首条消息落盘变摘要）与「首条消息落盘的事件到了就重取对话记录（300ms 防抖，
  不轮询）」（1 次内容事件 = 1 次目录读，message_update 不读）。旧"空会话显示项目名"用例按新规则改写。

## 4 去掉 composer 的审批方式选择器
- `index.tsx` 不再渲染 `PermissionModeSelect`/不读 `usePermissionMode`，`permissionMode={BID_PERMISSION_MODE}`
  （固定 `'auto_review'`，导出常量供测试钉住）。`src/trust/PermissionModeSelect.tsx` 与平台
  `src/surface/standard-chat.tsx` 未动。
- 测试：`bid-writing-surface.test.tsx`「composer 工具栏不渲染审批方式下拉」：320px（`--bw-chat-width: 320px`）
  下 `permission-mode-trigger`/「自动审查」/「每次都询问」全空，`.ui-composer-toolbar-left` 只剩
  ContextUsageBar + 上传。
- **320px 工具条宽度没量到**：jsdom 无布局、本机跑不起 Electron 渲染器，只给结构断言；共享
  `.ui-composer-toolbar` 是 `flex-wrap: wrap`（只会换行不会溢出），少一个控件只降低换行概率。

## 验证与提交
- `pnpm -r --if-present run typecheck`：packages/ui、apps/desktop 全绿。
- vitest（每次 ≤2 套件）：bid-writing-surface 39、app-bid-new-conversation 2、shell+session-list 17、
  app-general 32、app-knowledge+app-workflow 15、error-center-shell+ui-shell-patterns 12、
  bid-writing-polish 16、bid-writing-polish-styles、permission-mode-ui+standard-chat 50、
  chat-surface-parity+current-work 10 —— 全绿。`npx eslint`（仅改动文件）无输出。
- 提交：`92f0d6a`（代码+测试）、`99e2014`（本报告）。未提交 `native/windows-sandbox/bin/*.exe`；
  `agents/tender-radar/**` 未动。
