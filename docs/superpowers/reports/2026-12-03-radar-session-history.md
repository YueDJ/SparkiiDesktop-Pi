# 招标雷达：点侧栏历史就采用那条会话

分支 `YueDJ/radar-session-history`，base `6977f53`（`docs(reports): report the audit page real-device fixes`）。
本任务接手自被宿主中断的上一个 worker（hostFault，工作区留着未提交改动），在其上续做，没有重来。

- `893de1e` `feat(tender-radar): adopt the history session picked in the sidebar`
- `90f9312` `test(tender-radar): cover adopting a history session and its privacy ask`
- 本报告为紧随其后的 docs 提交。

owner 口径：先把招标的对话存下来 —— 点侧栏历史就采用那个会话，不再挂载即新建；对话与「私有内容入对话」
开关都按会话走，切到隐私状态不同的历史会话先确认；原有私有数据边界与团队可见性不动。

## 1. 原来的问题

`apps/desktop/agents/tender-radar/surface/index.tsx` 在挂载时无条件 `ensureSession()`：从侧栏点一条历史会话进来，
壳层（`App.tsx` 的 `openHistory`）把 `sessionId` 传下来，但面板照样新建一条会话，于是

- 侧栏高亮的是历史会话，面板显示的是空的「新会话」，两边分叉；
- 每进一次雷达就多一条「新会话」，白占一个进程池槽位；
- 历史会话里的对话读不到、接不下去。

代码里原本就有一条 NOTE 记着这件事（「正确的做法是『打开面板/首条消息才建』」），本轮按 owner 口径落成
「有传入的历史会话就采用，没有才新建」。

## 2. 改法

### 2.1 采用侧栏选中的会话（`surface/index.tsx`）

- `incomingSessionId = props.sessionId`：壳层点历史时给的就是这条会话。
- 采用前先读这条会话的隐私账本（见 2.2）：
  - 账本与当前开关一致、或这条会话没有账本 → 直接 `adoptSession(incomingSessionId)`；
  - 不一致 → 弹「采用这条历史对话」确认框，说明这次对话会把哪些私有内容带进模型上下文。
- `adoptSession` 只做三件事：记进 `sessionRef`、`setEffectiveSessionId`、把当前开关写进这条会话的账本。
  **不**调 `createSession`，**不**调 `openSession`（壳层已经在这条会话上）。
- 会话订阅因此按 `sessionId` 重建：`useAgentSession(agent.id, effectiveSessionId, mode)` 的 effect 依赖
  `[agentId, sessionId]`，切一条就重订阅 `chat-event`、重取快照，旧会话的事件与缓冲随 `disposed` 丢弃
  —— 这条是既有机制，本轮只是保证 `effectiveSessionId` 真的换成采用的那条，不再被「挂载即新建」盖掉。
- 切换时顺手 `connectorLocalAction('tender-radar', 'view.clear', {}, 旧sessionId)`：上一条会话的视图快照
  不留在主进程里等 10 分钟 TTL，私有行列不跨会话残留。

### 2.2 隐私开关按会话走（新增 `surface/session-history.ts`）

主进程的 `privacy/sessions/<id>.json` 只记 `{isolated, epoch, privacyRevision}`，它不回答「这条会话当时开着
哪几个开关」。所以面板在同一层记一份纯布尔账本：

```
privacy/session-flags/<encodeURIComponent(sessionId)>.json
{ privateModelAllowed: boolean, personalContextAllowed: boolean, recordedAt: string }
```

- 只有开/关两个标记：没有批注、联系人、商机正文，不越过 `personal/store.json` 的私人数据边界；不走新 IPC，
  用已有的 `agentDataRead` / `agentDataWrite`（与 `PersonalStore` 同一条通道）。
- 读失败、缺文件、JSON 损坏一律按「没有记录」处理（`parseSessionFlags` 返回 `null`）：宁可多问一次，也不瞎猜。
- 写入时机：新建会话、采用会话、改开关（`applyPrivacyFlags` 成功后）。写失败只丢账本，不阻断对话。
- 采用规则（`adoptionPrivacy`）：**只会放宽，绝不收紧**。收紧会推进隐私版本，主进程的 `sessionPromptGuard`
  会把刚采用的这条会话判成 `SESSION_ISOLATED`，也就是「一采用就废」。因此采用的生效值恒为
  「账本 ∪ 当前开关」，文案（`adoptionCopy`）据实说明会打开哪些、会带进哪些。

### 2.3 无历史才新建、取消不悬空

- 挂载时只有 `props.sessionId` 为空才 `ensureSession()`；传入历史会话时一律走采用。
  恢复类 effect（墓碑恢复后重建会话）也加了同样的门槛：传入的历史会话在核对/确认中时不算「没有会话」。
- 壳层把 frame 退回草稿（侧栏「新建对话」）：清掉 adoption、丢掉旧 `sessionRef`，建一条新的，旧会话留在历史里可回访。
- 取消采用：留在当前会话，并 `focusSession(当前会话)` 把壳层切回来（面板与侧栏不分叉）；
  **当前还没有任何会话时**（面板刚打开就从侧栏点了历史）没有「当前对话」可留，改为建一条新会话，
  否则 composer 会停在「正在准备对话…」不动。
- 采用那一拍如果正好撞上隐私轮换 / 墓碑恢复（`privacyChangingRef` / `privacyBlockedRef`），
  effect 依赖里加了 `effectiveSessionId`、`privacyBlocked`，这一拍被跳过时会在它们落定后重来。

### 2.4 没有动的东西

- 不新增 IPC，不动主进程、Shell（`App.tsx`）与其他智能体；`apps/desktop/agents/tender-radar/surface/` 之外
  只有测试与本文。
- 隐私墓碑、隔离轮换、团队可见性、联系人/电话只留本地这些边界一律沿用原实现。

## 3. 测试

`apps/desktop/test/tender-radar-surface.test.tsx` 新增 `describe('session history')`，5 条：

| 用例 | 断言 |
|---|---|
| `opens the session picked in the sidebar instead of creating a new one` | 传入 `hist-1` → `openChatSession('hist-1')`、读到历史气泡、`createSession` **0** 次、发送落在 `hist-1`、账本已写 |
| `asks before adopting a session whose privacy state differs, and widens on confirm` | 账本 `{商机:true}` vs 当前关 → 先出确认框、确认前既不切换也不新建；确认后 `openChatSession('hist-2')`、商机开关变开、补充仍关、账本更新 |
| `stays on the current session when the adoption is cancelled` | 当前 `curr-1`，切到 `hist-3` 出框，取消 → 壳层 sessionId 回到 `curr-1`、开关没被改、发送仍落 `curr-1`、`createSession` 0 次 |
| `creates a fresh session when the adoption is cancelled before any session exists` | 无当前会话时取消 → 建 1 条、composer 可用、发送落 `session-1`（不留死路） |
| `keeps each session’s flags and never re-adopts the session it rotated away from` | 历史会话 `{商机:true}`，关掉商机 → `isolateSession('hist-5')` + 建 1 条；新会话账本两个都关，`hist-5` 的账本原样留着；发送落 `session-1` |

既有隐私用例里断言 `createSession` 次数的地方逐条核对后**仍然成立**（那些用例传的正是 `sessionId: null`，走的
就是「无历史才新建」这条路），因此一条断言都没有删、也没有改数字；只把新口径写在首次计数处：
「宿主没传历史会话才会在挂载时新建一条；点侧栏历史走采用、不新建」，并把「有历史的会话不新建 / 采用不新建」
这两件事放进上面 5 条新用例里显式断言 `createSession` 为 0 次。

测试台面补了两个很小的工具：`sessionLedger()`（把 `agentDataRead/Write` 接到同一个内存表，用来读写会话账本）
与 `renderWithHost()`（宿主壳层替身：surface 调 `openSession`/`focusSession` 就换 `sessionId`，与 `App.tsx` 一致，
并暴露 `control.sessionId` 供断言）。`openChatSession`/`agentDataRead`/`agentDataWrite` 的 mock 签名补上了参数类型。

## 4. 验证

- `pnpm -r --if-present run typecheck`：`packages/ui` ✅、`apps/desktop`（renderer + electron）✅。
- `npx eslint` 三个改动文件：0 error / 0 warning。
- `pnpm vitest run`（每次最多两个套件）：
  - `tender-radar-surface`：**46 passed**（原 41 + 新 5）；
  - `tender-radar-polish` + `tender-radar-polish-round2`：31 passed；
  - `tender-radar-send-feedback`：7 passed；
  - 追加（同一表面，怕被 `props.sessionId` 影响）：`tender-radar-detail-level` + `tender-radar-design-contract`：8 passed。
- 未启动 Electron / dev server。

## 5. 真机上还需要看的点

1. 点侧栏两条不同历史会话来回切：面板条目整表替换、旧会话的 `view.clear` 被调用（主进程日志），侧栏高亮与
   面板始终同一条。
2. 先开「我的商机」，再点一条当时是关的历史会话：出确认框；取消后侧栏跳回原会话；确认后开关变开、条目是这条会话的。
3. 采用历史会话后关掉开关：走隔离轮换（abort + isolate + 新建），新会话的账本是「都关」，历史会话的账本不被改写。
4. 老版本留下的历史会话没有账本：直接采用、不弹框（沿用当前开关；不会被判成 `SESSION_ISOLATED`）。
5. 面板未建任何会话时点历史再取消：应落到一条新会话，而不是「正在准备对话…」不动。

## 6. 交接备注

- 上一个 worker 被 hostFault 打断时工作区里 `node_modules` 只剩 `.pnpm` 存储、没有链接，`tsc` 因此找不到；
  本轮用 `pnpm install --offline --frozen-lockfile`（673 包全部复用本地存储，0 下载）复原，未改动 lockfile。
- 未 push、未合并 main、未开 PR。
