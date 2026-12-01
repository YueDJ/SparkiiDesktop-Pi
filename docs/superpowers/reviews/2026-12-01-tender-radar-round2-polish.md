# 招标雷达第二轮打磨：可发现性与小摩擦

- 日期：2026-12-01
- 基线：`1df97c9`（起手时 `main`），最终落在 `4541382`（rebase 到含 `docx` 修复的 `main`）
- 分支：`YueDJ/tender-radar-round2`（未 push、未开 PR）
- 输入：`docs/superpowers/reviews/2026-12-01-tender-radar-polish-audit.md` §4 / §5
- 判据：`DESIGN.md`（token / 字号刻度 / 圆角 / 语义色）

本轮只做可发现性与小摩擦，没有架构改动；上一轮的 `tender-radar-design-contract.test.ts`
全程保持绿（契约测试仍在 217 条雷达用例内）。

## 1. A · 状态筛选按范围收窄（P2）

- 提交：`0ab9cec fix(tender-radar): scope the status filter to the selected range`
- 文件：`surface/model.ts`、`surface/components/radar-list.tsx`、`surface/index.tsx`
- 做法：`model.ts` 新增 `FilterStatus` / `STATUS_FILTER_LABELS` / `LOCAL_ONLY_STATUSES` /
  `TEAM_ONLY_STATUSES` / `statusFiltersFor(scope)` / `statusAppliesTo(scope, status)`。
  `all` 保留全部选项；`团队` 去掉「已看/已忽略」；`我的` 去掉「已中标/未中标/已暂停」
  （本地行也只有 `new/viewed/ignored/following`，团队状态在「我的」范围同样必然空结果）。
  切换范围时若已选状态不适用，`RadarList` 用 `onNotice` 回一句
  `「已看」只在“我的”范围可用，已切换为全部状态`，而不是静默变空列表。
- 用例（`apps/desktop/test/tender-radar-polish-round2.test.tsx`）：
  `only offers statuses the range can produce`、`hides the other range statuses from the dropdown`、
  `clears a status the new range cannot use and tells the user why`、
  `keeps a status that still applies to the new range`、`knows which statuses a range accepts`

## 2. B · 隐私开关可发现（P2）

- 提交：`91ff54c fix(tender-radar): label the privacy switches and explain the first opt-in`
- 文件：`surface/index.tsx`、`surface/radar.css`
- 做法：两个开关从「图标 + title」变成「图标 + 2 字可见标签 + 明确的 开 / 关 文字」
  （`商机`、`补充`，沿用界面里既有的「我的商机 / 我的补充」概念，没造新名词）；
  关闭态靠 `关` 这个字就能看出来，不只靠底色深浅。开关首次被打开成功后，面板头下方出现
  一条可关闭的行内说明 `开启后模型可读到我的商机` / `…我的补充`，一次性（同一会话内不再出现）。
- 无障碍名保持不变（`我的商机` / `我的补充`），既有 `waitForPrivacyIdle` 等用例未改。
- 用例（`apps/desktop/test/tender-radar-surface.test.tsx`）：
  `shows what each privacy switch exposes instead of an icon-only toggle`、
  `explains the first opt-in once and lets the user close the note`

## 3. C · 技能可见性 + 共享层（P2）

1. 共享层：`2c012b4 feat(ui): let a caller's skill list drive slash parsing`
   - 只改了 `packages/ui/src/patterns/skill-slash.ts` 一个共享层文件。
   - **选择了「按传入技能列表做最长前缀匹配」而不是「正则允许 `_`」**：后者会把
     `apps/desktop/test/skill-slash.test.ts` 里既有的
     `expect(parseLeadingSkillSlash('/contract_risk_review')).toBeNull()` 变成失败
     （那条断言是在钉「只接受 destName 形状」这个契约）。最长前缀匹配是 opt-in 的：
     不传列表时行为与正则逐字一致，其他智能体不受影响。签名：
     `parseLeadingSkillSlash(text, knownSkills?: readonly string[])`。
   - 用例（新增文件 `packages/ui/test/skill-slash.test.ts`，`pnpm vitest run packages/ui` 可直接跑到）：
     `parses a snake_case skill name that the destName grammar rejects`、
     `keeps the single-whitespace rest contract`、`requires a real boundary after the known name`、
     `prefers the longest known name when one is a prefix of another`、
     `still accepts dash names and falls back to the grammar for unknown tokens`、
     `leaves the no-list behaviour of other agents untouched`、
     `ignores an empty or malformed skill list`
   - 既有测试零改动、仍绿（`apps/desktop/test/skill-slash.test.ts` 7 条）。
2. 建议按钮与技能绑定：`5e4f279 feat(tender-radar): bind the chat suggestions to agent skills`
   - `radar-chat-surface.tsx` 的 `suggestions` 从 `string[]` 放宽为
     `ChatSuggestion[]`（`string | { label, prompt, skill }`）；按钮显示句子 + 技能名，
     点击发送带前缀的 prompt。`index.tsx` 把三条建议绑定到
     `explain_score` / `compare_tenders` / `followup_draft`。
   - 时间线 chip：`UserSkillMessage` 现在拿到已加载的技能名列表再解析，`/explain_score …`
     渲染为 `技能 · explain_score`（原来截成 `技能 · explain`）。
   - 用例：`renders the whole snake_case skill name in the timeline chip`、
     `shows which skill a suggestion will use and sends it with the skill prefix`（组件级）、
     `binds the empty-state suggestions to the agent skills`（`tender-radar-surface.test.tsx`，端到端
     断言 `promptSession` 收到 `/explain_score 解释当前匹配度`）
3. **斜杠前缀是否真的触发技能执行：不能确认，按 UI 层交付。** 依据：
   - 主进程/`agent-host` 里没有任何 `/name` 的命令分发逻辑（`grep` 只找到渲染用的
     `parseLeadingSkillSlash` 与模型名里的 `/`）。消息原文经 `promptSession` 直接送给模型。
   - 技能是通过 `additionalSkillPaths: [agent/skills]`（`packages/agent-host/src/pi-sdk-runtime.ts:426`）
     交给 Pi 的，再由 `skill-prompt.ts` 把 `<available_skills>` 目录拼进 system prompt。
     也就是说：模型**看得见** `explain_score` 及其 description，但是否去 `read` 那份 SKILL.md
     由模型自行决定 —— 斜杠前缀只是给模型的一个强提示，不是命令。
   - 本工作区跑不了 Electron 壳、也没有真实模型，无法观察实际行为，所以本轮不宣称「技能一定被执行」。

## 4. D · P3 小修批

统一提交：`8f4218d fix(tender-radar): close the small frictions from the polish audit`

| 项 | 文件 | 做法 | 用例 |
| --- | --- | --- | --- |
| 反馈按钮 | `radar-detail.tsx` | 提交后条带变 `已反馈，感谢`，两个按钮都 `disabled`，不会重复计数 | `makes 值得/不值得 single-use and says the feedback landed` |
| 列表行标记 | `radar-list.tsx`、`radar.css`、`index.tsx` | `selectedId` → `aria-selected="true"` + `background:var(--primary-soft)`（非本地行再加 `inset 3px 0 var(--primary)`，不覆盖 `.private-row` 的紫色标记）；`index` 用 `lastViewedId` 记住刚看过的行，`返回列表`清掉 `selected` 时它仍在 | `marks the last opened row as selected`、`styles the selected row from the design tokens` |
| toast | 新增 `components/radar-toast.tsx`，`index.tsx` 使用 | 4.5s 自动收起 + 响应 Esc（有 `aria-modal` 模态时不抢 Esc），`×` 保留；`onClose` 放 ref，父组件重渲染不会重置计时 | `closes itself after a few seconds`、`closes on Escape and keeps the manual close button`、`does not steal Escape from an open dialog` |
| `daysLeft` | `model.ts` | 两端都落在**本地日界**再取整，DST 用 `Math.round` 吸收 23/25 小时；非法日期（`2026-02-31`）返回 `null` | `is zero on the deadline day whatever the hour`、`counts tomorrow as one day from any point today`、`goes negative only after the day has passed`、`accepts a full ISO stamp and reads only its date part`、`returns null for missing or unparsable deadlines` |
| 附件 | `radar-detail.tsx` | 既无预览又不可本机打开时，行内追加 `· 该类型不支持预览`；`parseStatus` 缺失显示 `解析状态未知`（不再谎报「待解析」） | `explains a file type it cannot preview instead of leaving only 下载`、`says the parse state is unknown instead of pretending it is pending` |

toast 组件是「先写实现后写用例」，所以额外做了一次变异验证：把 `TOAST_TIMEOUT_MS` 改成 45s、
把 Esc 分支去掉，两条用例各自变红，随后还原 —— 用例确实钉住了行为。

## 5. 校验实际输出

```
$ pnpm vitest run apps/desktop/test/tender-radar packages/ui
 Test Files  12 passed (12)
      Tests  224 passed (224)
```

（雷达 10 文件/194 条 → 11 文件/217 条；`packages/ui` 新增 1 文件/7 条；本轮共新增 30 条）

```
$ npx tsc --noEmit -p apps/desktop/tsconfig.json
TSC_APP_EXIT=0
$ npx tsc --noEmit -p apps/desktop/tsconfig.electron.json
TSC_ELECTRON_EXIT=0
$ pnpm -r --if-present run typecheck
packages/ui typecheck: Done
apps/desktop typecheck: Done
```

（`docx` 由另一位 worker 在 `e2041c9` 修好后，我把分支 rebase 到新 `main` 重装依赖再跑，
所以 `pnpm -r typecheck` 现在整体是绿的 —— 这条本来不归我，只是顺手确认了。）

```
$ npx eslint apps/desktop/agents/tender-radar \
    apps/desktop/test/tender-radar-polish-round2.test.tsx \
    apps/desktop/test/tender-radar-surface.test.tsx \
    packages/ui/src/patterns/skill-slash.ts packages/ui/test/skill-slash.test.ts
ESLINT_EXIT=0
```

全量 `pnpm vitest run`（rebase 后的最终状态）：`Test Files 6 failed | 286 passed`，
`Tests 6 failed | 3199 passed`。六个失败文件都与本轮无关：

- `apps/desktop/test/memory-service` / `memory-round7-regression` / `memory-r8-regression`：
  全量并发下的 5s 超时；这三个文件单独跑 `105 passed (105)`。
- `apps/desktop/test/windows-sandbox-spike`：原生 sandbox 用例超时（本机环境，需管理员/慢盘）。
- `packages/agent-host` 的 `pi-sdk-host-tools` / `pi-runtime-pool-skill-isolation`：读的是本机
  真实技能目录（断言里出现 `orca-cli`），与 `@sparkii/ui` 无引用关系。

（rebase 之前的全量跑另有 4 个 `docx` resolve 失败，已由 `main` 的 `e2041c9` 修掉。）

## 6. 仍然没做 / 下一批建议

1. **服务端筛选/排序下推**：列表仍是「已加载窗口内筛选」，需要防抖 + 交互设计，单独立项。
2. **加载骨架屏**：需要在跨智能体层面定规范，本轮按排除项没做。
3. **真实截图/视觉回归**：≤1024 断点、暗色、长标题、空态各一张，仍需有 Electron 壳的环境。
4. **`ui/theme/tokens.json` 与 token 收敛**：另有统一批次，`radar.css` 目前仍是事实来源。
5. **详情动作层级**（primary 位置统一，audit §5.8）：产品决策未定，没动。
6. **`ToolCard` 上游 `labels` / `displayName`**（audit §4.3）：雷达侧继续自己维护标签表。
7. **`ChatComposer` 的待发技能 chip**：`packages/ui/src/patterns/ChatComposer.tsx:153` 只用
   `parseLeadingSkillSlash(draft)`（不传技能列表），所以**手打** `/explain_score …` 时输入框里
   不会有 pending chip（发送后时间线里正常）。要修需要改 `ChatComposer`，超出本轮边界。
8. **`radar-detail.tsx:186` 附近的团队状态类型**（audit §6）：`updateTenderStatus` 仍被
   `as 'new'` 强转，怀疑既存类型谎报，没确认服务端可选值。

## 7. 不确定的地方

- **斜杠前缀与技能执行的绑定强度**（见 §3.3）：只做到「界面能看出用了哪个技能 + 消息带前缀」，
  模型是否真按 SKILL.md 执行未验证。
- **隐私说明的「一次性」范围是单次会话**：没有持久化标记 —— 持久化要动
  `apps/desktop/electron/main/**`（本轮禁区），所以重启应用后再首次开启会再出现一次。
- **`daysLeft` 只读截止日期的日期部分**：`deadline` 若带时区时间（`…T20:00:00Z`），本地日期可能
  与 UTC 日期差一天。招标截止在本产品里是「日期」语义（列表也只显示 `MM-DD`），所以按日期处理；
  但如果将来服务端给出带时区的精确截止时间，这里要重新定义。
- **`sort=deadline` 仍按 UTC 零点比较**（`deadlineTimestamp`），与新的 `daysLeft` 口径略不一致；
  它只影响同一天内的排序稳定性，本轮没动。
- **看板/列表的 `aria-selected`**：加在 `<tr>`（隐式 `row` 角色）上，jsdom 里正确；真实屏幕阅读器
  对表格行的支持略好于 `aria-current`，但没有做真机验证。
