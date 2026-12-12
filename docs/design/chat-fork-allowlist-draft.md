# 雷达聊天面板 / 标书 fork 副本：差分清单 + 白名单草案

> 状态：**草案（只读分析产物，未改任何源码、未提交、未开 PR）**
> 基线：`main` @ `dd1f4ea3`（`git fetch origin main` 已确认 HEAD == origin/main）
> 分析对象：
> - `apps/desktop/agents/tender-radar/surface/components/radar-chat-surface.tsx`（下称 **radar**，1037 行）
> - `apps/desktop/agents/bid-writing/surface/standard-chat-bid.tsx`（下称 **bid**，1027 行）
> 旁证对象：两侧宿主（`tender-radar/surface/index.tsx`、`bid-writing/surface/index.tsx`）、
> `bid-writing/surface/bid-chat.tsx`（81 行，透传包装）、两侧 `tool-labels.ts`、
> 既有检查 `apps/desktop/test/chat-surface-parity.test.ts`、平台副本 `apps/desktop/src/surface/standard-chat.tsx`。

---

## 0. 结论先行（三句话）

1. **两份文件的正文今天已经逐字一致**：`diff` 只有 3 个 hunk（顶部注释、`src/` 相对深度、末尾导出别名），
   共 14 增 24 删，全部是注释 / 路径深度 / 别名这类非语义差异。既有 `chat-surface-parity.test.ts` 今天应为绿
   （本草案用同一套归一化逻辑复刻验证过，见 §5.1）。
2. **真正的、会影响用户的差异不在文件里，在"宿主给这个组件接了哪几根线"**：radar 宿主传 20 个 props、
   bid 宿主传 16 个，两侧各有一套只属于自己的 props（雷达：上下文 chip 头部、隐私开关、外发脱敏、
   发送闸门、快捷建议；标书：新建会话引导屏、审批方式、助手消息注入、头部"新建对话"、草稿会话）。
   这类差异**今天没有任何检查覆盖**——把 radar 宿主的 `sanitizeOutgoing={redactContactData}` 删掉，
   全仓库测试仍然全绿（已核实：`redactContactData` 只有 model 层单测，没有一条测试断言它被接进聊天面板）。
3. 所以白名单必须写成**两层**：`正文结构（按声明块）+ props 契约（按项：必在 / 可选 / 禁止 / 谁接线）`。
   按这个草案今天实跑 **5 条红**，全部属于"历史复制粘贴"（4 个死 prop + 1 个死导出别名），
   **0 条**属于真功能差异——说明白名单是贴着现状的，不是空想，也不会逼人合并功能。

---

## 1. 规模与结构对照

### 1.1 文件级

| 维度 | radar | bid | 是否一致 |
|---|---|---|---|
| 行数 | 1037 | 1027 | 差 10 行（全是注释/别名长度） |
| 命名导出 | `ChatSuggestion`(type)、`StandardChatProps`(type)、`StandardChatSurface`、`RadarChatSurface` | `ChatSuggestion`(type)、`StandardChatProps`(type)、`StandardChatSurface`、`standardChatSurface` | 别名名不同 |
| 类型再导出 | `export type { AssistantChatEntry }` | 同 | ✅ |
| 默认导出 | `StandardChatSurface` | `StandardChatSurface` | ✅ |
| `StandardChatProps` 成员数 | 24（另 +6 来自 `AgentSurfaceProps`：agent/sessionId/session/actions/mode/title） | 24（同样 +6） | ✅ 逐项同名同序 |
| 顶层非导出声明 | `isChatEntry`、`QueueName/QueueMap`、`QueueGroupProps`、`QueueGroup`、`DraftQueueProps`、`DraftQueue`、`resolveThinkingTarget`、`modelIdOf` | 同 9 项，同名同序 | ✅ |
| 内部功能段（顺序一致） | 滚动跟随 / 模型·思考档·上下文占用 / 技能列表加载 / 发送事务（notice·unsent·预检）/ 队列与草稿 / 详略档 / 时间线渲染（折叠工具摘要）/ composer / 空态 / 头部 | 同 | ✅ |
| `tool-labels.ts`（同目录依赖） | 16 条工具人话 | 7 条工具人话 | ❌ 故意（工具集不同） |

### 1.2 宿主接线（差异真正发生的地方）

| 维度 | radar | bid |
|---|---|---|
| 渲染入口 | `tender-radar/surface/index.tsx:995-1020` `<RadarChatSurface …>` | `bid-writing/surface/index.tsx:3413-3430` `<BidChatSurface …>` → `bid-chat.tsx:80` `<StandardChatSurface {...props} onSessionCreated={…}>`（透明透传） |
| 传入 props（20 / 16） | agent, sessionId, session, actions, mode, title, active, hideWorkspace, hideAttachments, hideSessionHeader, detailLevel, onDetailLevelChange, promptOptions, sanitizeOutgoing, disableSendReason, emptyCopy, suggestions, onSessionCreated, renderApprovalCard, onBeforeSend | agent, sessionId, mode, session, actions, title, draft, active, hideWorkspace, emptySessionView, permissionMode, promptOptions, emptyCopy, onBeforeSend, renderAssistantMessage, headerExtra |
| 头部 | 自己画（`index.tsx:983-992` 的 `.chat-panel-head`）：`context-chip`（当前商机标题 / 「当前列表」）+ 隐私开关（`index.tsx:956`）+ 详略档菜单 + 收起 | 用组件内建 `header`，`headerExtra` 塞「新建对话」按钮（`index.tsx:2543-2550`） |
| 安全 profile | `security/approval.yaml: allowedPermissionModes: [ask]` | `security/approval.yaml: allowedPermissionModes: [ask, auto_review]` |
| 与平台副本关系 | 平台 `standard-chat.tsx` 959 行；props 是两份 fork 的**子集**（14 vs 24，fork 多出 10 个参数：`headerExtra`/`hideAttachments`/`disableSendReason`/`sanitizeOutgoing`/`suggestions`/`hideSessionHeader`/`permissionMode`/`emptySessionView`/`detailLevel`/`onDetailLevelChange`），且平台有 `usePermissionMode`/`PermissionModeSelect` 而两份 fork 都没有 | 同 |

---

## 2. 语义块差异清单

字段固定四项：**差异点 → 是否故意 → 理由 → 建议做法**。
排序：A 组 = 影响用户可见行为（用户能看出不一样的）；B 组 = 死代码（用户看不到、但会让检查变松）；
C 组 = 纯文档/格式（**不与功能差异混排**）；D 组 = 本次检查范围之外的相邻分叉。

### A. 用户可见行为差异（11 条，全部"故意"；A1–A10 已由 props 参数化，A11 在包装层）

| # | 差异点（语义块） | 是否故意 | 理由 | 建议做法 |
|---|---|---|---|---|
| A1 | **面板头部归属**：radar 隐藏内建头部、由宿主自绘（上下文 chip「当前商机标题 / 当前列表」+ 隐私开关 + 详略档 + 收起）；bid 用内建头部 + `headerExtra` 插「新建对话」 | 是 | 两个面板形态不同：雷达是侧滑浮层（要告诉用户"现在聊的是哪条商机"），标书是常驻右栏（上下文在左栏项目/章节里，不需要 chip）。另有一个结构性事实：`headerExtra` 渲染在 `hideSessionHeader ? null : (<header>)` 分支**内部**（bid 文件 902-910 行），两者互斥——雷达即使想用这个插槽也做不到 | **保留分叉**（已参数化：`hideSessionHeader` + `headerExtra`）。若将来想统一，需要 `renderHeader?(ctx)` 这种更高阶插槽，收益低、不列入本轮 |
| A2 | **空态**：radar 保留 composer + 行内提示 + 3 条技能快捷建议（`/explain_score`、`/compare_tenders`、`/followup_draft`）；bid 换成「新建会话」引导屏 | 是 | 雷达没有会话也能先问"当前列表"；标书的会话=项目会话，没项目时应该引导去建项目，否则用户会对着空面板打字然后被 `guardSetupSend` 拦下 | **保留分叉**（已参数化：`emptySessionView` + `suggestions`） |
| A3 | **附件上传**：radar 隐藏；bid 可上传 | 是 | 雷达 agent 没有文件工具（上传了也去不了任何地方）；标书要贴资料 | **保留分叉**（`hideAttachments`） |
| A4 | **外发文本脱敏**：radar `sanitizeOutgoing={redactContactData}`（联系人/电话不外发）；bid 不脱敏 | 是 | 雷达对话会引用商机里的联系人信息；标书正文本来就要写招标方联系人 | **保留分叉**（`sanitizeOutgoing`），且在检查里标为 **radar 侧 required + 安全项**：删掉即红 |
| A5 | **发送闸门**：radar `disableSendReason=chatDisabledReason`（未登录平台 / 隐私未就绪 / 正在准备 → composer 置灰并说明）；bid 不置灰，只在 `onBeforeSend`（`guardSetupSend`）里拦 | 部分故意（真功能差异，但缺参数） | 雷达的"未配置"是常驻状态（没登录平台整块不可用），必须前置置灰；标书的"没项目"是流程中的一步，用引导屏 + 守卫更顺。但 bid 侧"没模型"时确实没有前置提示，只有发送后的 notice——这是用户能感知的差异，不是设计意图 | **参数化**：见 §4 `sendBlocker?: string \| null`（默认 `undefined`，保持 bid 现状） |
| A6 | **审批方式**：radar 不传 `permissionMode`（交给内核默认）；bid 传 `BID_PERMISSION_MODE='auto_review'` | 是 | 安全配置不同：radar profile 只允许 `[ask]`（`profile-policy.test.ts` 有断言），bid 允许 `[ask, auto_review]` | **保留分叉**（`permissionMode`）。检查里绑定 profile：雷达侧传 `permissionMode` 即红，且绑定的值必须在该 agent 的 `allowedPermissionModes` 里 |
| A7 | **审批卡片渲染**：radar 传 `renderApprovalCard`；bid 用时间线默认 | 是 | 两个 agent 的审批对象不同（雷达是平台侧写操作，标书是文件写入） | **保留分叉**（`renderApprovalCard`） |
| A8 | **助手消息注入**：bid 传 `renderAssistantMessage`（补丁应用 / 引用来源 UI，`index.tsx:2499`）；radar 不传 | 是 | 标书要渲染"应用这段修改到第 N 章"和引用 chip；雷达没有这个概念 | **保留分叉**（`renderAssistantMessage`） |
| A9 | **详略档归属**：radar 受控（`detailLevel` + `onDetailLevelChange`，宿主读写平台设置并画菜单）；bid 不受控（内建头部菜单自己读写同一份设置） | 是 | 头部由谁画，档位入口就由谁持有；两个真源会互相覆盖 | **保留分叉**（已成对参数化，`detailLevel` / `onDetailLevelChange` 必须同进同出） |
| A10 | **草稿会话**：bid 传 `draft`（项目里还没建会话时用草稿态渲染）；radar 无 | 是 | 标书右栏必须在"项目已打开但会话未创建"这一帧就能渲染 | **保留分叉**（`draft`） |
| A11 | **会话标题策略**：bid 在 `bid-chat.tsx` 里做两阶段命名（placeholder → `completeText` → 读 `project.json.name`）；radar 由宿主 `openSession(sessionId,'招标雷达')` | 是 | 标书标题应该是项目名，雷达标题是固定业务名 | **保留分叉**，但注意这是**同一能力的第二份实现**，且不在本次两个文件里（在 wrapper 层） |

### B. 死代码差异（2 条，**非故意**，收敛对象）

| # | 差异点（语义块） | 是否故意 | 理由 | 建议做法 |
|---|---|---|---|---|
| B1 | **4 个两边都没人传的 props**：`toolbarExtra`、`hideToolNames`、`composerSkills`、`renderCustomEntry`。两份文件的类型里有、组件内部也有消费分支（`toolbarExtra` 在 bid 999-1002 行被塞进 composer 工具栏，`hideToolNames` 在 801 行构建 `hideCompletedTools`，`composerSkills` 覆盖技能列表，`renderCustomEntry` 在 859 行），**但两个宿主一个都没传**；真正用它们的是走平台副本的其它 agent（`knowledge-qa/index.tsx:110-169` 传 `hideWorkspace`/`hideToolNames`/`toolbarExtra`/`renderCustomEntry`） | **否** | 抄平台副本时把整个 props 面一起抄过来了；雷达头部注释还写着 "Radar-specific additions: … toolbarExtra (privacy switches)"，而雷达宿主现在传的是 0 个——注释里的隐私开关其实在宿主自绘的头部里（`index.tsx:956`），从来没走过 `toolbarExtra` | **删掉一边（两份一起删）**。删除是安全的：无宿主传参、无测试依赖（`grep` 只命中类型定义与组件内部消费点）。若将来 bid 要把"引用来源"塞进工具栏，再按 §4 的登记流程加回 |
| B2 | **bid 的死导出别名 `standardChatSurface`**（bid 1026 行） | **否** | 全仓库 **0 个导入方**（`grep -rn "import.*standardChatSurface"` 无命中）；这个名字是从平台副本抄来的（平台 958 行同样叫 `standardChatSurface`）。radar 同位置已改名为 `RadarChatSurface`，有 4 个导入方（宿主 + 3 个测试） | **删掉一边（删 bid 的别名，保留 default export）**。若要命名对称，用 `BidChatSurface`，但 bid 的入口本来就是 `bid-chat.tsx`，不需要额外别名 |

### C. 纯文档 / 格式差异（2 条，允许不同，但不许"随便不同"）

| # | 差异点 | 是否故意 | 理由 | 建议做法 |
|---|---|---|---|---|
| C1 | **顶部 FORKED 注释**（radar 20 行含 Sync rule + 2026-12-01 同步记录；bid 10 行含"两份只允许注释/import 深度/别名不同"的约定） | 是 | 各自要写清来源、owner、同步纪律 | **保留分叉，但改成固定字段模板**：`FORKED-FROM` / `FORKED-AT` / `COUNTERPART` / `OWNER` / `LAST-SYNCED` / `ALLOWED-PARAMS`，检查器只比较这 6 个键的**存在性**，注释正文差异忽略。理由：注释正文今天已经过期（宣称 `headerExtra`/`toolbarExtra` 是 radar 专用，实际前者只有 bid 用、后者无人用），自由文本必然烂，字段化才能被机器盯住 |
| C2 | **import 相对深度**：radar `'../../../../src/…'`（在 `components/` 下多一层），bid `'../../../src/…'` | 是 | 目录层级决定，机械差异 | **保留分叉**：检查器把 N 层 `../` 归一为 `SRC/` 后比较（现行测试已这么做，建议维持这个归一化，并把它写进白名单的 `normalizations` 字段而不是藏在测试代码里） |

### D. 本次检查范围之外的相邻分叉（记录，不纳入白名单）

| # | 差异点 | 现状 | 处置 |
|---|---|---|---|
| D1 | `tool-labels.ts`：radar 16 条（`tender.*` / `analysis.get` / `personal.*` / `radar.view.get` …），bid 7 条（`read`/`write`/`edit`/`delete`/`move`/`knowledge.search`/`report.export`） | 两份各自的人话字典 | 保留（工具集不同）。检查只保留现行两条弱断言：两边都必须 `import { toolLabel } from './tool-labels.js'`、都不得内联 `LABELS` 表 |
| D2 | 会话标题两阶段策略（A11） | bid 在 `bid-chat.tsx`，radar 在宿主 | 第二期候选：`titlePolicy?: 'host' \| 'two-phase'` |
| D3 | 平台第三副本 `src/surface/standard-chat.tsx`（959 行，props 是子集，含 `usePermissionMode`） | 与两份 fork 已有 26 个 hunk / 222 行差异 | 不在本对（pair）内。若将来纳入，必须**单独**开一条 pair 条目，否则白名单会被撑大三倍 |

**计数**：纳入白名单的语义块共 **15 条** —— A 组 11 条、B 组 2 条、C 组 2 条；
其中 **故意 13 条**（A 11 + C 2）、**非故意 2 条**（B 2）。
建议做法：**保留分叉 12 条**（A1–A4、A6–A11、C1、C2）、**参数化 1 条**（A5）、**删除 2 条**（B1、B2）。
D 组 3 条不在本对 pair 的检查范围内，不计入。

---

## 3. 白名单草案（结构化，可机器检查）

### 3.1 落地位置

| 文件 | 作用 |
|---|---|
| `apps/desktop/test/fixtures/chat-fork-allowlist.json` | 白名单本体（唯一事实源，评审看这个） |
| `apps/desktop/test/chat-fork-allowlist.test.ts` | 检查器（替换 `chat-surface-parity.test.ts`，保留它的两条 tool-labels 断言 + FORKED 来源断言） |

> 放在 `apps/desktop/test/` 而不是 `scripts/`：CI 已经在跑 `vitest run`，新增文件即入闸，不需要改流水线。

### 3.2 白名单本体

> 下面是带注释的草稿形态（`jsonc`）。**入库的 fixture 是严格 JSON**（注释删掉，理由一律走 `reason` 字段），
> 由测试开头 `JSON.parse` + 字段校验，拼错字段名即红（fail fast）。

```jsonc
{
  "version": 1,
  "pairs": [
    {
      "id": "chat-surface/radar-vs-bid",
      "sides": {
        "radar": {
          "file": "apps/desktop/agents/tender-radar/surface/components/radar-chat-surface.tsx",
          "export": "RadarChatSurface",
          "hosts": ["apps/desktop/agents/tender-radar/surface/index.tsx"],
          "hostTag": "RadarChatSurface",
          "profile": "apps/desktop/agents/tender-radar/security/approval.yaml"
        },
        "bid": {
          "file": "apps/desktop/agents/bid-writing/surface/standard-chat-bid.tsx",
          "export": "StandardChatSurface",
          "hosts": ["apps/desktop/agents/bid-writing/surface/index.tsx"],
          "hostTag": "BidChatSurface",
          "passthrough": ["apps/desktop/agents/bid-writing/surface/bid-chat.tsx"],
          "profile": "apps/desktop/agents/bid-writing/security/approval.yaml"
        }
      },

      // ---- 规则 1：正文按"声明块"比较，而不是按行号 ----
      "body": {
        "rule": "declarations-identical",
        "normalizations": ["stripLeadingComment", "collapseSrcRelativeDepth", "exportAliasName"],
        "headerFields": ["FORKED-FROM", "FORKED-AT", "COUNTERPART", "OWNER", "LAST-SYNCED", "ALLOWED-PARAMS"],
        // 这些声明块必须两边都在；删掉一边 = 红（防止白名单宽到"整块功能允许消失"）
        "requiredDeclarations": [
          "ChatSuggestion", "StandardChatProps", "AssistantChatEntry",
          "StandardChatSurface", "isChatEntry", "QueueGroupProps", "QueueGroup",
          "DraftQueueProps", "DraftQueue", "resolveThinkingTarget", "modelIdOf"
        ],
        // 今天正文没有允许发散的块；将来"真功能差异"要写进这里，且必须带理由
        "divergentBlocks": []
      },

      // ---- 规则 2：导出面 ----
      // kind: value / type / type-reexport / default
      // importerRequired: 只有**对外别名**（每侧唯一的那个公开值名）要求“必须有人导入”；
      //   实现名、类型导出、default 不要求导入方（它们存在是为了形状/契约，不是为了被 import）
      "exports": [
        { "name": "StandardChatSurface", "kind": "value", "radar": "required", "bid": "required",
          "importerRequired": false, "reason": "两侧的实现名（与平台副本同名）；对外入口由各自的别名/default 提供" },
        { "name": "default",             "kind": "default", "radar": "required", "bid": "required",
          "importerRequired": false, "reason": "两侧 default 目前都无导入方；保留是为了与平台副本同形状，不引入漂移" },
        { "name": "StandardChatProps",   "kind": "type", "radar": "required", "bid": "required",
          "structurallyEqual": true, "importerRequired": false },
        { "name": "ChatSuggestion",      "kind": "type", "radar": "required", "bid": "required",
          "structurallyEqual": true, "importerRequired": false, "usedBy": "props.suggestions" },
        { "name": "AssistantChatEntry",  "kind": "type-reexport", "radar": "required", "bid": "required",
          "importerRequired": false, "reason": "运行时无副作用；bid 宿主拿它标注 renderAssistantMessage 参数" },
        { "name": "RadarChatSurface", "kind": "value", "radar": "required", "bid": "forbidden",
          "aliasOf": "StandardChatSurface", "importerRequired": true,
          "reason": "雷达宿主 + 3 个测试按这个别名导入；改名要同时改 4 个导入方" },
        { "name": "standardChatSurface", "kind": "value", "radar": "forbidden", "bid": "forbidden",
          "aliasOf": "StandardChatSurface", "importerRequired": true,
          "reason": "全仓库 0 导入方；从平台副本抄来的残留别名（B2）" }
      ],

      // ---- 规则 3：props 契约（每条都要能回答"为什么这里允许不同"）----
      // inType  : 类型里必须出现的位置（both / radar / bid）
      // passedBy: 生产宿主必须传的一侧（radar / bid / both / none）
      // state   : required（该侧必须传，删掉即红）/ optional（可传可不传）/ forbidden（该侧禁止传）
      // action  : keep / parameterize / delete
      // 组合含义：passedBy=某侧 + required → 该侧删了即红；passedBy=none + optional → 允许存在于类型但
      //   今天无人传，直接触发 dead-prop 规则（红），除非 action=keep 且带 usedBy 说明谁在用
      "props": [
        { "name": "active",                "inType": "both", "passedBy": "both",  "state": "optional", "action": "keep", "reason": "宿主掌握可见性；两侧都传" },
        { "name": "api",                   "inType": "both", "passedBy": "none",  "state": "optional", "action": "keep", "reason": "仅测试注入用；生产宿主不传" },
        { "name": "draft",                 "inType": "both", "passedBy": "bid",   "state": "required", "action": "keep", "reason": "A10：标书右栏在会话未建好那一帧就要渲染" },
        { "name": "onSessionCreated",      "inType": "both", "passedBy": "radar", "state": "required", "action": "keep", "reason": "雷达宿主用它 adoptSession/恢复帧；标书由 bid-chat.tsx 透传注入" },
        { "name": "renderApprovalCard",    "inType": "both", "passedBy": "radar", "state": "required", "action": "keep", "reason": "A7：两个 agent 的审批对象不同" },
        { "name": "toolbarExtra",          "inType": "both", "passedBy": "none",  "state": "optional", "action": "delete", "reason": "B1：两宿主都不传，抄自平台副本的死 prop" },
        { "name": "hideWorkspace",         "inType": "both", "passedBy": "both",  "state": "required", "action": "keep", "reason": "两个面板都不提供工作区切换" },
        { "name": "onBeforeSend",          "inType": "both", "passedBy": "both",  "state": "required", "action": "keep", "reason": "发送前守卫（雷达=隐私闸门，标书=项目初始化）" },
        { "name": "emptyCopy",             "inType": "both", "passedBy": "both",  "state": "required", "action": "keep", "reason": "空态文案按业务写，同槽不同文案" },
        { "name": "hideToolNames",         "inType": "both", "passedBy": "none",  "state": "optional", "action": "delete", "reason": "B1：死 prop" },
        { "name": "composerSkills",        "inType": "both", "passedBy": "none",  "state": "optional", "action": "delete", "reason": "B1：死 prop" },
        { "name": "promptOptions",         "inType": "both", "passedBy": "both",  "state": "required", "action": "keep", "reason": "两侧都传 {allowDegradedKnowledge:true}" },
        { "name": "renderAssistantMessage","inType": "both", "passedBy": "bid",   "state": "required", "action": "keep", "reason": "A8：标书要渲染补丁应用/引用来源" },
        { "name": "renderCustomEntry",     "inType": "both", "passedBy": "none",  "state": "optional", "action": "delete", "reason": "B1：死 prop" },
        { "name": "headerExtra",           "inType": "both", "passedBy": "bid",   "state": "required", "action": "keep", "reason": "A1：标书用它在内建头部塞「新建对话」" },
        { "name": "hideAttachments",       "inType": "both", "passedBy": "radar", "state": "required", "action": "keep", "reason": "A3：雷达 agent 无文件工具" },
        { "name": "disableSendReason",     "inType": "both", "passedBy": "radar", "state": "required", "action": "keep", "reason": "A5：未登录/隐私未就绪时前置置灰" },
        { "name": "sanitizeOutgoing",      "inType": "both", "passedBy": "radar", "state": "required", "action": "keep",
          "security": true, "reason": "A4：联系人/电话不外发；删掉即隐私回归，且今天没有别的测试兜住" },
        { "name": "suggestions",           "inType": "both", "passedBy": "radar", "state": "required", "action": "keep", "reason": "A2：雷达空态的 3 条技能建议" },
        { "name": "hideSessionHeader",     "inType": "both", "passedBy": "radar", "state": "required", "action": "keep", "reason": "A1：雷达宿主自绘头部（与 headerExtra 互斥）" },
        { "name": "permissionMode",        "inType": "both", "passedBy": "bid",   "state": "required", "action": "keep",
          "security": true, "guard": "profile.allowedPermissionModes",
          "reason": "A6：雷达 profile 只允许 [ask]，传了即安全回归；bid 用 auto_review" },
        { "name": "emptySessionView",      "inType": "both", "passedBy": "bid",   "state": "required", "action": "keep", "reason": "A2：标书空态是引导屏" },
        { "name": "detailLevel",           "inType": "both", "passedBy": "radar", "state": "required", "action": "keep", "pair": "onDetailLevelChange", "reason": "A9：雷达头部由宿主画，档位也就归宿主" },
        { "name": "onDetailLevelChange",   "inType": "both", "passedBy": "radar", "state": "required", "action": "keep", "pair": "detailLevel",          "reason": "A9：与 detailLevel 同进同出" },

        // AgentSurfaceProps 基线（两侧都必须传，不参与"允许不同"讨论）
        { "name": "agent",     "inType": "both", "passedBy": "both", "state": "required", "action": "keep", "reason": "contract 基线" },
        { "name": "sessionId", "inType": "both", "passedBy": "both", "state": "required", "action": "keep", "reason": "contract 基线" },
        { "name": "session",   "inType": "both", "passedBy": "both", "state": "required", "action": "keep", "reason": "contract 基线" },
        { "name": "actions",   "inType": "both", "passedBy": "both", "state": "required", "action": "keep", "reason": "contract 基线" },
        { "name": "mode",      "inType": "both", "passedBy": "both", "state": "required", "action": "keep", "reason": "contract 基线" },
        { "name": "title",     "inType": "both", "passedBy": "both", "state": "required", "action": "keep", "reason": "contract 基线" }
      ],

      // ---- 规则 4：反向约束（"谁禁止传什么"），比"允许不同"更硬 ----
      "forbidden": [
        { "side": "radar", "prop": "permissionMode",   "why": "security/approval.yaml 只允许 ask；profile-policy.test.ts 断言" },
        { "side": "radar", "prop": "emptySessionView", "why": "雷达空态是「行内提示 + 快捷建议」，换成引导屏会盖住「未登录平台」的说明" }
      ],

      // ---- 规则 5：白名单自身的防"放水"约束 ----
      "antiVacuity": {
        "everyPropInTypeMustBeListed": true,      // 类型里出现未登记的 prop → 红（新能力必须显式决策）
        "minRequiredPerSide": 8,                  // 任一侧 required 少于 8 条 → 红（防止把整侧设成 optional 全放行）
        "reasonMinLength": 10,
        "reasonDenylist": ["不同", "分叉", "fork", "历史原因", "TODO"],  // 空话理由 → 红
        "debt": []                                // 见 §5.2 的采纳路径 b
      }
    }
  ]
}
```

### 3.3 检查程序怎么读它（4 条断言 + 1 条安全断言）

解析方式：**TypeScript 编译器 API 的 AST，不做类型检查**（`ts.createSourceFile`，`ScriptKind.TSX`）。

| # | 断言 | 读法 | 为什么是它 |
|---|---|---|---|
| C1 | 正文按声明块一致 | 对两侧文件各建 AST，取顶层语句序列；对每条语句取 `node.getText()`，先做 3 项归一化（去掉前导注释 / 把 `(\.\./)+src/` 折叠成 `SRC/` / 把 `export const <别名> = StandardChatSurface` 折叠成 `CHAT_ALIAS`），再按**声明名**配对比较。差异以"哪个声明块不同"报错，不报行号 | 声明块就是产品要的"语义块"粒度；AST 免疫格式化（prettier 重排不会红），也免疫注释正文改动 |
| C2 | 导出面 + 导入图 | AST 收 `export`（含 `export type { X }` 再导出——注意 `ExportDeclaration` 节点没有 modifier，必须单独分支，否则会像原型第一版那样漏掉）；**只有 `importerRequired: true` 的值别名要求有导入方**，其余导出只校验“该有的一侧有、该禁的一侧禁”。导入方判定：AST 扫 `apps/desktop` 下全部 `ImportDeclaration` 的模块说明符并解析路径，不用字符串 grep 整个文件 | “这个别名为什么允许只在一边”的唯一正当理由就是**有人用它**。今天实测必须放过 `ChatSuggestion`（0 导入方，只被本文件 `props.suggestions` 引用）、两侧 `default`（0 导入方，保留与平台同形状）、radar 的 `StandardChatProps`（0 导入方）——这些值是“契约/形状”而不是“入口”，把它们也算红会让检查第一天就吵起来；放过的每一条都在 `exports` 里写了理由，不是默默豁免 |
| C3 | props 契约 | AST 找 `TypeAliasDeclaration` 名为 `StandardChatProps`，沿 `IntersectionType` 递归收 `TypeLiteral` 的成员名。**必须同时收 `PropertySignature` 和 `MethodSignature`**——24 个 props 里有 7 个是方法签名（`onSessionCreated`、`renderApprovalCard`、`onBeforeSend`、`renderAssistantMessage`、`renderCustomEntry`、`sanitizeOutgoing`、`onDetailLevelChange`），只收 PropertySignature 会把它们**静默漏掉**（这正是原型第一版的 bug，实测 17 vs 24） | props 是唯一"允许存在/允许缺失"的粒度单位，正是产品要求的白名单形式 |
| C4 | 宿主接线 | AST 找 `JsxOpeningElement`/`JsxSelfClosingElement`，`tagName` 等于 `hostTag`；收 `JsxAttribute` 名。**必须先解开 `passthrough`**：bid 的实际调用是 `bid-chat.tsx` 里的 `<StandardChatSurface {...props} onSessionCreated={…} />`，直接检查这一层只会看到 1 个 prop，会把 bid 的 8 条非基线 required 全部误判成"没传" | 用户可见差异 100% 发生在接线层，只查文件永远查不到 |
| C5 | 安全绑定 | 对带 `security: true` 的 prop：若该侧传了 `permissionMode`，读该 side 的 `profile` 里的 `allowedPermissionModes`，值不在列表里即红；`sanitizeOutgoing` 在 radar 侧消失即红 | 让"为什么这里允许不同"能落到安全配置文件上，而不是注释里的一句承诺 |

**误报 / 漏报清单（实现者必读）**

1. **JSX 嵌套**：`emptyCopy={{ hint: '…' }}`、`headerExtra={chatHeadExtra}` 这种花括号里有对象的属性，用"按行正则"会漏或串行；AST 不会。反之，若实现者图省事用正则（原型 `%TEMP%/fork-check.mjs` 就是这么做的），要把属性缩进动态算出来，否则 `suggestions={[` 之后数组元素的 `label:` 会被当成 JSX 属性。
2. **`{...props}` 透传**：见 C4，是最容易把"全绿"做成假绿的地方。
3. **条件传参**（`{...(cond ? {a:1} : {})}`）：目前两侧都没有；若出现，检查器应报"无法静态判定"而不是静默跳过。
4. **测试文件里的调用点**：`tender-radar-polish*.test.tsx`、`tender-radar-send-feedback.test.tsx` 直接渲染组件并传 `api`/`suggestions`；检查只看 `hosts` 声明的**生产**调用点，否则测试会污染 C4。
5. **同一组件多次调用**：目前各 1 处；若将来出现多处，取并集而不是"最后一处"。
6. **注释模板**：只校验 6 个键是否存在，注释正文差异忽略——这意味着"注释里写错事实"依然抓不到（今天的 C1 就是实例）。可选的加强项：`LAST-SYNCED` 必须晚于两侧文件最近一次 touch（用 `git log -1 --format=%cs` 对比），但会带来时钟/CI 误报，**建议二期再说**。
7. **第三副本**：平台 `src/surface/standard-chat.tsx` 不在本条 pair 内；不要用"通配某个目录下所有 chat 副本"的写法，那会把平台副本的 11 个缺失 props 全算成红。

---

## 4. 收敛代价分析

### 4.1 分类结论

| 类别 | 条目 | 处置 | 代价 |
|---|---|---|---|
| **真功能差异**（该参数化） | A5 发送闸门 | 新增 `sendBlocker?: string \| null`（默认 `undefined` = 不置灰）。语义：非空时 composer 置灰 + 显示原因。bid 后续可传"尚未建立项目"；雷达保持传 `chatDisabledReason`（可由 `disableSendReason` 直接改名，或保留旧名做别名一版） | 改动=两侧同改 4 行 + 白名单加 1 条；风险低（默认值保持 bid 现状）；**不紧急**，因为 bid 侧差异目前只影响"没模型"时的提示时机 |
| **真功能差异**（已参数化，别动） | A1–A4、A6–A10 | **保留分叉**。它们全部已经是 prop 分支，没有一条是"代码抄了两份各改一句" | 0（维持现状即可） |
| **真功能差异**（范围外） | A11 标题策略、D1 工具名字典、D3 平台第三副本 | 保留；A11 二期考虑 `titlePolicy?: 'host' \| 'two-phase'`（默认 `'host'`） | A11 参数化约 80 行搬迁（`bid-chat.tsx` 共 81 行）+ 2 处测试导入，收益低于本期优先级 |
| **历史复制粘贴**（该删一边） | B1 四个死 prop、B2 死导出别名 | **两份一起删**（保持正文一致），同 PR 里删掉白名单中的对应条目 | 0 风险：无宿主、无导入方、无测试引用；`tsc --noEmit` 会兜住任何漏网的引用 |

### 4.2 如果强行"合并成一份共享组件"（产品明确不要，但代价要写清）

把两份物理副本换成 `src/surface/`（或 `shared/`）下的一份组件 + 全部 props，需要：

1. **11 个参数继续存在**（`hideSessionHeader`、`headerExtra`、`hideAttachments`、`sanitizeOutgoing`、`suggestions`、`emptySessionView`、`permissionMode`、`detailLevel` + `onDetailLevelChange`、`renderApprovalCard`、`renderAssistantMessage`、`disableSendReason`）——
   也就是说"合并"并不能减掉参数面，只能减掉约 1000 行重复代码。**重复代码已经在检查下逐字一致，边际风险 ≈ 0，边际收益 = 一次重构 + 两个 owner 的联审。**
2. **安全面变差**：今天"雷达不传 `permissionMode`"是**代码事实**（宿主 JSX 里没有这个属性），合并后它变成"某处默认值不传/传了 `ask`"，只靠 `approval.yaml` + `profile-policy.test.ts` 兜底。参数化把安全从"结构"降级为"约定"。
3. **头部插槽需要升级**：`headerExtra` 与 `hideSessionHeader` 共处一个 `<header>` 槽（bid 文件 902-910），雷达要的是"整块头部替换 + 4 个槽位（context chip / 隐私开关 / 详略档 / 收起）"，bid 要的是"1 个按钮"。合并必须引入 `renderHeader?(ctx)` 之类的高阶插槽，属于把简单问题做复杂。
4. **反向代价（更该担心）**：如果为了"能同一份实现"而把差异塞进组件里（例如 `if (agent.id === 'tender-radar')`），bid 页面就会拿到一堆用不上的雷达功能（上下文 chip、隐私开关、快捷建议），radar 页面会拿到"新建会话引导屏"并盖掉"未登录平台"的说明——**这就是本任务底线里说的"不能写成两文件必须相同"**。

**结论**：本期不做代码合并。把检查做在"正文结构 + props 契约 + 宿主接线"三层，收益/风险比最高。

### 4.3 白名单自身的代价（要说清）

- 每加一个能力（新 prop），就必须在 JSON 里加一条带理由的条目 → 有一个很小的固定成本，这正是想要的（逼一次显式决策）。
- `antiVacuity` 三条（全量登记、每侧 ≥8 条 required、理由不能是空话）是防止白名单退化成"整组件放行"的闸门；它们本身也要在 code review 里有 reviewer 意识，否则有人可以把 required 一条条删掉——所以 `minRequiredPerSide` 只能上调不能下调，改动它必须走同一条 PR 的显式 diff。

---

## 5. 今天这份草案如果立刻变成检查，会红几条

### 5.1 实跑结果（用原型脚本对着当前工作树算出，脚本在 `%TEMP%`，未入库）

| 断言 | 红 | 明细 |
|---|---|---|
| C1 正文声明块一致 | **0** | 归一化后两份正文完全相等（3 处允许差异全部被 `normalizations` + `headerFields` 吃掉） |
| C2 导出面 + 导入图 | **1** | `export standardChatSurface`（bid 1026 行）：0 个导入方 → 死别名。旁证：`RadarChatSurface` 有 4 个导入方（`tender-radar/surface/index.tsx` + 3 个测试），所以雷达那条别名是“正当差异”。另外 5 处 0 导入方的导出（`ChatSuggestion`、两侧 `default`、radar 的 `StandardChatProps`、`AssistantChatEntry` 再导出）按 §3.3 的 `importerRequired` 规则**不算红**，理由已逐条写进白名单 |
| C3 props 契约 | **4** | `toolbarExtra`、`hideToolNames`、`composerSkills`、`renderCustomEntry`：类型里有、组件内有消费分支、**两个宿主都不传** → 死 prop |
| C4 宿主接线 | **0** | radar 20 个属性、bid 16 个属性，逐条符合 §3.2 的 `passedBy`/`state`/`forbidden`；解开 `bid-chat.tsx` 透传后 bid 的 required 全部命中 |
| C5 安全绑定 | **0** | 雷达不传 `permissionMode`（profile 只允许 `ask`）✅；雷达传了 `sanitizeOutgoing` ✅ |
| **合计** | **5** | **0 条落在 A 组（真功能差异）** —— 说明白名单没有逼人合并功能；5 条全落在 B 组（复制粘贴残留） |

> 复核方式：`node %TEMP%/fork-check.mjs`（正则版原型，输出 C1–C4）+ `node %TEMP%/tsprobe/ast.cjs`（AST 原型，
> 验证 24 个 props 提取、`MethodSignature` 陷阱、两侧 JSX 属性集、`bid-chat.tsx` 只透传 `onSessionCreated`）。
> 两个原型都只读仓库、不写仓库。

### 5.2 5 条红的采纳路径

- **路径 a（推荐）**：与检查器同一个 PR 里把这 5 处删掉（4 个 prop 从类型 + 内部消费分支 + 白名单条目；1 个别名删除），
  检查落地即全绿，白名单里不留死条目。改动量：两份文件各 ~6 行，加一个测试文件 + 一个 fixture。
- **路径 b**（要立刻上闸但不想同 PR 动源码）：白名单里加 `antiVacuity.debt`，例如
  `[{ "item": "prop:toolbarExtra", "owner": "bid-writing", "deadline": "2026-12-31" }]`，
  检查器对这些项只 `console.warn`、不计红；宽限期到点自动升级为红（`deadline` 与 `git log` 无关，用固定日期，避免时钟误报）。

### 5.3 为什么"0 条 A 组红"很重要（不是巧合）

A1–A10 落在 props 上、A11 落在包装层（`bid-chat.tsx`），正文里没有一处 `if (agent.id === …)` / `if (mode === 'bid')` 这类分支
（已逐行确认：两份正文逐字一致，且唯一的分支都是 props 驱动的）。所以：
**"差异"与"代码分叉"在这对文件里已经被彻底分离** —— 这正是检查白名单能贴着现状、又不会在下次加功能时乱红的原因。

---

## 6. 后续（不在本草案范围内）

1. 由 CHECK 落地 PR 决定路径 a / b。
2. 第二期：把 A11（标题策略）与 D3（平台第三副本）分别作为新的 pair 条目纳入，**一条 pair 一条白名单**，不要合并成"所有 chat 副本"。
3. 第二期可选：C5 的 `sanitizeOutgoing` 补一条真正的行为测试（今天只有 `redactContactData` 的 model 层单测，没有任何测试断言它被接进雷达面板）。
