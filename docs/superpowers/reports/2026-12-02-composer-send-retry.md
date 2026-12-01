# 2026-12-02 发送失败保住正文与附件（复核 S8 / P1-2、P2-9）

基线：`main` HEAD `3eae33f`（本分支已 `git fetch` 并 rebase；`git merge-base --is-ancestor 3eae33f HEAD` 通过）
修复提交：`8294078`（`fix(chat): keep draft and attachments when a send fails`）
范围：`packages/ui/src/patterns/ChatComposer.tsx`、三个聊天 surface（`src/surface/standard-chat.tsx`、
`agents/bid-writing/surface/standard-chat-bid.tsx`、`agents/tender-radar/surface/components/radar-chat-surface.tsx`）、
`src/workbench/Composer.tsx`（签名透传）及各自测试。未动设置页/采购/首页、未改消息入库格式、未改详略档与 custom 折叠。
验证：`pnpm -r --if-present run typecheck` 通过；`pnpm vitest run` 见 §4。未启动 Electron / dev server，未 push、未合并 main、未开 PR。

## 1. 根因

`ChatComposer` 的 `send()` 是「先清空、后发送」：`onSend(...)` 之后立刻 `setDraft('')` 并把 `files` 清空、
逐条 `URL.revokeObjectURL`。发送是异步的，`promptSession` 的预检拒绝（知识库未配置）、运行时
`prompt_error`、以及雷达的隐私守卫拒发都发生在清空之后——`c6fec94` 只好把**文字**回填成 unsent 气泡，
但附件（含图片预览 URL）已随 state 一起被销毁，无法原样重发。同一处清空逻辑也没有卸载清理，
带图切会话会累积未释放的 Object URL（P2-9）。

## 2. 改法

1. **`onSend` 变成可等待结果**：新增 `ComposerSendOutcome = { ok: boolean }` 与
   `ComposerSendResult = ComposerSendOutcome | boolean | void`；`ChatComposerProps.onSend` 返回
   `ComposerSendResult | Promise<ComposerSendResult>`。同步返回、异步 resolve、直接 throw 三种形态都收口到
   同一个 `settle()`：`ok === false` / `false` / reject 一律按失败处理；`undefined` 按成功处理，
   旧的 fire-and-forget 调用点（`workbench/Composer.tsx` 透传的 `ChatWorkbench`）行为不变。
2. **只有成功才清空**：失败时草稿、附件、预览 URL 全部原样保留，用户可以直接再点发送；
   成功时才 `setDraft('')` 并 revoke。发送在途用 `sendingRef` 防连点（重入直接忽略，不发两遍）。
   清空草稿带了一个守卫：`current.trim() === text` 才清空，避免在途时用户新输入的内容被顺手抹掉。
3. **预览 URL 生命周期**：失败不 revoke；成功清空时按原规则 revoke；新增一次性的 unmount effect，
   遍历 `filesRef` 释放所有未发送的 `previewUrl`（同时覆盖 P2-9 的泄漏）。
4. **三个调用点接线**：`standard-chat.tsx` / `standard-chat-bid.tsx` / `radar-chat-surface.tsx` 的 `send` 改为
   `async (text, attachments) => Promise<ComposerSendOutcome>`，每条失败出口都返回 `{ ok: false }`：
   没配置模型、`onBeforeSend` 拒绝（雷达的隐私闸门走这里）、`promptSession` 预检 `ok:false`、
   `.catch` 的网络/运行时错误、followUp 分支的失败。成功统一 `{ ok: true }`。
   既有「失败回填成 unsent 气泡 + 发送位置提示」的行为逐字保留（那是历史记录）。
5. **签名一致性**：`radar` 与 `bid` 两份物理副本的正文仍逐字一致（`chat-surface-parity` 用例通过），
   新增注释也写成同一份文本。

## 3. 测试

新增 `apps/desktop/test/chat-composer-send-retry.test.tsx`（5 例）：

- `onSend` 返回 `{ ok: false }` → 输入框文字仍在、附件行与缩略图仍在、`URL.revokeObjectURL` 未被调用；
- 异步 `Promise<{ ok: false }>` → 同样保留，且第二次点发送把同一份文字 + 1 个附件再交出去（原地重发）；
- `onSend` reject → 不清空；
- 成功 → 输入与附件都清空，`revokeObjectURL` 调用次数 = `createObjectURL` 次数，且参数是那条 `blob:` URL；
- 带图不发送直接卸载 → `revokeObjectURL` 被调用一次（P2-9）。

三个 surface 的 send-feedback 套件各补 1–2 例：`promptSession` 返回 `{ ok: false }` 后
`composer-input` 的 `value` 仍是原话、附件仍在（通用面板还断言 `.pdf` 附件行与 unsent 气泡同时在）、
没有可用模型时原话也留着、雷达隐私守卫拒发时 `promptSession` 未被调用且原话还在。

## 4. 验证结果

- `pnpm -r --if-present run typecheck`：`packages/ui`、`apps/desktop` 均 Done。
- 定向：`chat-composer*`、`chat-send-feedback`、`standard-chat*`、`bid-writing-send-feedback`、
  `tender-radar-send-feedback`、`chat-surface-parity` 全绿（22 / 55 / 6 / 7 / 3 例，分两批跑）。
- `pnpm vitest run`（全量）：`3568 passed | 17 skipped`，2 个失败在 `packages/agent-host`
  （`pi-sdk-host-tools`、`pi-runtime-pool-skill-isolation`）。这两条在本分支 stash 掉全部改动后同样失败，
  属基线既有失败，与本次改动无关。
- `eslint` 对 9 个改动文件无告警。

## 5. 遗留

- 失败后输入框与 unsent 气泡会同时出现同一段文字（气泡是历史、输入框是待发），这是本单要求的显式行为；
  若嫌重复，后续可只在气泡里显示「原因 + 重试」而不再重复正文。
- `sending` 只在发送在途期间禁用发送按钮，没有独立的「正在发送…」文案；按钮已有 `busy`/`stopping` 语义，
  本轮不叠第三种状态。
- 附件在失败后保留的是内存里的 `ComposerAttachment`（含 `previewUrl`），未跨进程重启持久化；重启后仍需重选。
