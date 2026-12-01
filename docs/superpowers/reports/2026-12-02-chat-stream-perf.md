# 2026-12-02 流式聊天每拍全量重建与关联扫描（复核 F2 / P1-4）

基线：`main` HEAD `4de2b24`（本分支 `git rebase origin/main` 后 `git merge-base --is-ancestor 4de2b24 HEAD` 通过）
修复提交：`be5f47016dea17692fc4827cc9c21e22b4c1a9be`（`perf(chat): index turn customs once and memoize finished timeline rows`）
范围：`apps/desktop/src/surface/standard-chat.tsx` 及其两个物理副本（`standard-chat-bid.tsx`、`radar-chat-surface.tsx`），未动 IPC、未改详略档语义。
验证：`pnpm -r --if-present run typecheck` 通过；相关套件全绿（见 §4）。未启动 Electron / dev server，未 push、未合并 main、未开 PR。

## 1. 根因（附一条对审计措辞的更正）

审计说「每条 assistant 都向前/后扫描（O(n²)）」。**复现后不是二次，而是线性重扫**：
`followingCustomsUntilMessage` 的正向循环遇到下一条 assistant 就 `return []`、遇到 user 就 `break`，
反向循环也只回溯到上一条 user 消息，所以单条 assistant 的代价被**本轮长度**封顶，全表每拍约 3.1 遍额外读取
（实测 1502 条历史、每拍 `entries` 下标读取 7005 次 ≈ 4.66 遍，其中 1 遍是渲染循环本身）。

真正的每拍开销是两件**线性但常数极高**的事：

1. **关联扫描每拍重算整表**：上表 7005 次读取里约 2/3 花在「给每条 assistant 重新找它的 custom 行」上，
   而流式一拍其实只改最后一条；单轮长会话（一次提问后 agent 连跑几十步）里尾条的 backward + custom 两遍扫描是 `O(n)`。
2. **全部历史气泡每拍重渲染**：`:802-900` 每拍新建整条 `timeline` 数组，`ChatMessage`/`Markdown` 全部重算。
   实测 500 轮历史下**每拍重算 501 次 Markdown**——这才是卡顿/掉帧的主因（Markdown 解析比数组读取贵两个数量级）。

所以修法按「先砍贵的那一项，再砍扫描」排序，并把审计里「O(n²)」的说法按实测改成「每拍全量重扫」。
若将来出现「扫描不按轮边界提前退出」的实现，才会有真正的 O(n²)，本轮不为此做防御。

## 2. 改法

1. **一次遍历预计算 + 增量推进**（新增 `apps/desktop/src/surface/chat-following-customs.ts`）
   - `createFollowingCustomsIndex()` 单遍扫出 `assistantId → 本轮 custom 行`：以 user 消息切轮，
     只有一轮里**最后一条** assistant 拿到该轮 custom（与旧算法逐字等价，旧算法在测试里当对照 oracle）。
   - `update(entries)` 从尾部按 `(kind, id)` 结构找变化点：流式 tick（尾条同 id、只换文本对象）**零重扫**；
     纯追加只处理新增条目；变化落在当前轮就只重放这一轮；换会话/压缩重开才整表重建。
   - 空结果复用同一个 `NONE` 常量数组，已关闭轮的 custom 数组不可变替换 → memo 行的 props 引用稳定。
2. **已完成条目 memo 化**（新增 `apps/desktop/src/surface/chat-timeline-rows.tsx`）
   - `AssistantRow / UserRow / ToolRow / EventRow` 均为 `React.memo`，props 只含「条目对象 + 基本类型 + 稳定回调」；
     `Markdown` 再套一层按 `text` 比较的 memo。条目对象由 `applyChatEvent` 增量替换保持引用，
     因此历史行在每一拍被 React 直接跳过，Markdown 只重算真正变化的那条。
   - `document.read` 的识别质量条、`minimal + structure` 只画质量条、审批卡、`isError`、工具名折叠摘要
     全部从原来的内联分支原样搬进行组件（三个副本共用，侧栏差异只剩 `label` 与 `skillNames`）。
   - 两个副本里 `skillNames` 改成 `useMemo`（原来每拍新建数组，会让 memo 的行白重渲染）。
3. **语义不变**：custom 折叠的顺序也照抄——`foldedCustomIds` 仍然在「访问到 assistant 那一刻」才登记，
   所以本轮里排在 assistant **之前**的 custom 依旧先渲染（旧行为的既有事实，不趁机改）。

## 3. 对照数字（`apps/desktop/test/chat-stream-perf.test.tsx`，计数器，不需要真机）

复现方式：`pnpm vitest run apps/desktop/test/chat-stream-perf.test.tsx --silent=false --reporter=verbose`，
输出 `[perf] ...` 行。计数手段：`react-markdown` 用 mock 数渲染次数；`entries` 用 Proxy 数下标读取次数；
流式一拍 = 只替换尾条对象（与 `applyChatEvent` 的增量语义一致）。

| 场景 | 指标 | 改前 | 改后 |
|---|---|---|---|
| 1001 条历史（500 轮问答 + 3 条/轮）+ 一次流式追加 | 每拍重算 Markdown 的气泡数 | **501** | **1** |
| 1502 条历史（单轮长会话 500 步）+ 一次流式追加 | 每拍 `entries` 下标读取次数 | **7005** | **1503**（恰为渲染循环 1 遍） |
| 同上 | 关联索引自身每拍读取 | ~2–3 遍（≈3000–5500 次） | **0–6 次**（`chat-following-customs.test.ts` 断言 ≤6） |

改前的两行是同一份测试在 `4de2b24` 上的实测失败值（断言阈值分别是 ≤2 与 <1.5n），改后通过。
`chat-following-customs.test.ts` 另用「旧算法当 oracle」覆盖 9 组边界（custom 在 assistant 前后、同轮双 assistant、
首条 user 之前的 custom、纯工具混排、多轮独立、无 custom 轮、只有 custom 无 assistant），以及
「换会话必须整表重建、不残留上一条会话的映射」。

## 4. 语义契约（现有测试即契约，全部保持）

`apps/desktop/test/standard-chat.test.tsx`（48 项含 parity）、`chat-surface-parity.test.ts`（3 项，两个副本逐字一致）、
`ui-workbench-patterns.test.tsx`、`bid-writing-surface.test.tsx`、`tender-radar-polish.test.tsx` /
`tender-radar-polish-round2.test.tsx` 全绿；全量 `pnpm vitest run`：`3433 passed`，失败 3 项与本改动无关，
其中 2 项（`pi-runtime-pool-skill-isolation`、`pi-sdk-host-tools`）**在 base `4de2b24` 上同样失败**（本机装了额外技能、
saddle 未配置，环境相关，已用 `git stash -u` 对照确认），第 3 项 `bid-writing-material-import` 重跑即过（偶发）。

## 5. 未做项

- **长历史窗口化/分页**（审计建议的 >300 条）：本轮没做，理由写清楚——时间线是「扁平 ReactNode 数组 +
  `ToolCallSummary` 折叠摘要 + 贴底/脱离滚动状态机」，窗口化要同时解决：变高行没有固定高度（无法直接算 scrollTop）、
  贴底逻辑依赖 `scrollHeight` 连续增长、折叠摘要跨窗口边界会被截断、`scroll-latest` 红点判定要重写。
  半成品会直接破坏「回到最新」与「往上翻历史」的现有契约，所以本轮只交确定性收益。
  下一步方案：先给行加 `ResizeObserver` 记录高度 → 用已测高度的窗口化（上/下各留 20 行 overscan）→
  折叠摘要按「窗口边界所在的整轮」向外扩展对齐 → 保留现有 `stickRef` 语义并在窗口切换时平移 `scrollTop`。
- **时间线数组前缀缓存**：每拍仍会重建 `n` 个 React 元素（虽然子组件被 memo 跳过）。可把「已关闭轮的行数组」
  按索引缓存，只重建当前轮；和窗口化是同一套索引，建议一起做。
- **两个物理副本的长期收敛**：`standard-chat.tsx` 与两个 fork 现在共用新的行组件与索引模块，正文仍然逐字一致，
  但第三次 fork 的成本还在；根治要么合并三份，要么把 chat 面板做成包（超出本任务边界）。
