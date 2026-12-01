# Desktop 首页与标书项目列表重设计说明

- 日期：2026-12-01
- 代码基线：`61761d4`（本地 `origin/main`）
- 原型：`2026-12-01-theme-v2.html`（浅色 + 深色双主题，四屏对照 + token + 组件规范）；`2026-12-01-home-redesign.html`、`2026-12-01-bid-projects-redesign.html`（浅色布局细节）
- 范围：UI/UX 设计与实施建议，不含产品代码改动
- 视觉依据：根目录 `DESIGN.md` 与 `packages/theme/src/sparkii.ts`
- 修订：2026-12-01 深色 v2（高级黑灰）→ 浅色同步重做，两套主题并入 `2026-12-01-theme-v2.html`；主按钮定为“浅色近黑 / 深色反白”。
- 修订 2（2026-12-01，owner 拍板）：§8 八项决策全部落定；两份布局原型的内联变量改为 §6.3 的 v2 值；token v2 与 `DESIGN.md` 已合 main（PR #83）。本文件随之合入 main。

## 1. 现状取证与数据边界

### 首页

`apps/desktop/src/platform/HomeView.tsx:14-52` 当前只有四块内容：问候、待审批、智能体卡片网格、引导用户去左栏看会话的占位卡片。最近会话没有真实数据，智能体卡片也只有名称与运行状态。

平台已经持有、可供首页直接组合的数据比当前 props 更多：

- `ShellAgent`：`id/name/status/surfaceType/projectScoped/queuePosition`，见 `packages/ui/src/patterns/Shell.tsx:18-31`。
- `ShellSession`：`id/name/state/pinned/archived/updatedAt/workspacePath/workspaceName`，见 `packages/ui/src/patterns/Shell.tsx:33-47`。
- `AppShell` 已维护按 agentId 隔离的 `sessions`、运行池 `runtimePool`、文档解析状态与审批列表，见 `apps/desktop/src/App.tsx:189-207`。
- 会话打开、新建、置顶、归档等回调已经存在，见 `apps/desktop/src/App.tsx:688-704`；首页不需要另造会话系统。
- 项目型智能体的会话已按 `workspacePath` 聚合，见 `packages/ui/src/patterns/Shell.tsx:160-213`。首页继续工作必须复用同一聚合口径。

### 标书项目

`apps/desktop/agents/bid-writing/surface/index.tsx:1203-1277` 当前卡片仅展示项目名、甲方、项目三态、`progress.done/total` 与版本；整卡只有“打开项目”一个动作。列表默认按 `updatedAt` 倒序，见 `index.tsx:214-238`。

`ProjectFile` 已有可直接使用的数据：`name/client/deadline/projectCode/template/status/workspacePath/knowledgeBases/chapters/progress/version/createdAt/updatedAt`，见 `project-store.ts:21-42`。导出已有 `compileDocx` 调用，产物为 `output/final/投标文件.docx`，见 `index.tsx:1095-1119`。

**任务描述与代码模型有两处差异，实施前必须拍板：**

1. 当前项目状态只有 `setup/drafting/exported`，章节状态只有 `todo/editing/done`，见 `project-store.ts:8-14,28-40`；原型中的“待复核”需要新增 `review` 章节状态，或明确另一种确定性派生规则。
2. 当前没有持久化的需求响应率字段。`requirement_check` 技能能输出 `checks[].covered/evidence/chapter`，见 `agent/skills/requirement_check/SKILL.md:3-12`，但列表尚无可直接读取的固定结果文件。原型中的 88%、100% 是目标形态示例，不是对现有数据的宣称。

## 2. 设计一：首页从“智能体目录”变为“开工工作台”

### 核心理念

**先继续，再处理，最后选择新工作；首页围绕员工下一步动作组织，而不是围绕已安装能力陈列。**

### 布局逻辑

1. **页头：问候 + 全局命令入口 + 新建工作**
   - 问候只保留日期与真实待办数，不做大面积欢迎横幅。
   - `Ctrl K` 延续设计契约中的命令面板。首版搜索范围为命令、智能体、已加载会话/项目标题，不暗示全文检索。
   - “新建工作”打开智能体列表；项目型智能体进入其项目列表，对话型智能体创建新会话。

2. **第一视觉层级：继续上次工作**
   - 从所有未归档会话中选择最近且可恢复的一项；置顶会话只影响“最近会话”排序，不伪造活跃时间。
   - 项目型智能体按 `workspacePath` 去重，打开该项目最新会话；普通对话直接 `onOpenSession(agentId, sessionId)`。
   - 展示归属智能体、工作标题、上次位置、更新时间与主按钮。标书进度属于可选领域摘要，没有摘要时退化为会话状态，不留空进度条。
   - 若无可恢复工作，整张卡变为“开始第一项工作”，按已安装智能体给出快捷入口。

3. **右侧：待你处理**
   - 审批优先，复用现有审批呈现规则；高风险才显示风险与倒计时。
   - 领域待办（例如风险复核）是第二阶段增强，由智能体摘要提供；没有数据时只显示真实审批与排队事项。
   - 空态为“没有待你处理的事项”，不使用成功绿或庆祝插画打断开工。

4. **左下：智能体状态与快捷开始**
   - 按结构分为“平台工作面”和“对话工作面”。建议 `workflow/custom/dashboard` 归平台侧，`chat` 归对话侧；不要按智能体 ID 写业务分支。
   - 卡片展示运行/排队状态和一条短摘要；卡片点击进入智能体，`＋` 开始新工作。
   - 不加入公告栏：当前没有可靠公告数据源，且它会挤占恢复工作与待办的位置。

5. **右下：最近会话**
   - 是跨智能体的“快捷恢复索引”，每行必须显示归属智能体；左栏仍是按智能体隔离的会话管理真相源。
   - 默认最近更新倒序，置顶项在前；项目型会话按工作区聚合。
   - 首屏 5 条，“查看全部”聚焦左栏会话搜索，而不是新增第二套会话管理页。

### 响应式

- **1440**：内容区最大宽度建议 1180px 并居中；继续工作与最近会话获得额外宽度，不增加信息层级。
- **1280**：左栏 208px，主区 26px 左右留白；平台智能体三列卡片。
- **1024**：左栏降至 184px，主区留白 20px；平台智能体由三列卡改为紧凑行，领域描述隐藏，名称、状态和最近会话不隐藏。
- 更窄时不应继续等比缩小；后续可将下半区改为单列，主按钮始终保留。

### 现状问题 → 设计解法

| 现状问题 | 设计解法 |
| --- | --- |
| 最近会话只是“去左侧查看”的占位 | 平台已有 `sessions`，直接形成可点击的恢复列表 |
| 智能体卡片只有名称与状态 | 增加最近工作摘要、运行/排队与新工作入口 |
| 打开软件后不知道先做什么 | 最近可恢复工作成为唯一主视觉，主按钮直接继续 |
| 待审批与日常工作割裂 | 审批、复核、排队集中为“待你处理” |
| 跨智能体恢复容易混淆归属 | 每条最近工作显示智能体名称/图标，管理仍按智能体隔离 |
| 窄窗网格容易挤压 | 1024 改紧凑行，不删状态和主动作 |

### 组件拆分建议

- `HomeView`：只组合区块，不写标书、合同等业务判断。
- `HomeHeader`、`ContinueWorkCard`、`PendingWorkPanel`、`AgentDirectory`、`AgentSummaryTile`、`RecentSessionList`。
- `selectContinueWork(sessions, agents)`：纯函数，处理归档、空会话、项目工作区去重和最近时间。
- `buildRecentWorkItems(...)`：统一会话与项目的显示模型，保留 `agentId/sessionId/workspacePath` 作为导航依据。
- `groupAgentsBySurface(agents)`：按 `surfaceType` 分组，避免智能体 ID 特判。
- 领域摘要建议使用可选注册能力，例如 agent manifest/selector 提供 `getHomeSummary`；P0 不接时只显示通用会话与运行状态。
- 复用 `@sparkii/ui` 的 `Card/Button/Badge/StatusBadge`、现有审批组件与命令面板，不复制 Shell 的会话管理逻辑。

## 3. 账号中心、SparkiiRAG 登录与平台/智能体分层

### 3.1 设计结论

账号中心属于**全局 Shell / 平台层**，不属于标书写作或任何一个智能体。顶栏固定收敛为「审批 → 通知 → 账号头像」，账号是窗口控制区前最右侧的用户入口；主题切换和系统设置不再占用顶栏。头像状态点只在有真实连接语义时显示（绿=已连接、琥珀=过期、灰=未连接），不做装饰。

抽屉沿用 DESIGN 契约中的 360px 右侧骨架，遮罩覆盖整个应用窗口；内容依次展示“本机身份”“平台连接”“应用设置”。设置作为账号抽屉的子入口：「外观与显示」直达设置页的显示分组，「系统设置」承载模型、隐私、运行等高级项。已连接态不放全局 primary：刷新/重新登录是次按钮，知识库高级配置降为文字入口，“断开连接”明确需要确认。

原型补齐五态：

- **未登录**：主按钮“登录 SparkiiRAG”，说明本机工作不受影响。
- **连接中**：等待系统浏览器/设备码授权，可取消。
- **已连接**：显示外部账号、组织/租户、授权范围与刷新状态；提供刷新、重新登录、配置入口和需确认的断开。
- **登录过期**：仅 OAuth/设备码个人凭据可能出现；提供“重新登录”，知识能力降级但不阻塞本地项目。
- **连接失败**：显示上次检查时间与重试，错误可诊断但不暴露凭据。

### 3.2 与现有代码的关系

- 现有 Shell 已有账号抽屉骨架，`Drawer size="sm"` 即 360px，见 `packages/ui/src/patterns/Shell.tsx:352-370`；本次是扩展内容，不新增第二套全局导航。
- Desktop 本机身份目前只有 `Subject { userId, roles }`，见 `packages/identity/src/types.ts:1-6`；它负责本地用户与审计归属，不应被 SparkiiRAG 账号替换。
- SparkiiRAG 当前在设置页配置引擎地址和 API Key，见 `SettingsKnowledgePane.tsx:382-436`；这更像部署/连接器配置，不是面向日常用户的“账号登录”。
- 外部服务中心已经有主进程托管凭据、用户令牌交换与身份验证的通用方向，见 `external-service.ts:417-437,453-480`；SparkiiRAG 登录应尽量复用这一层，而不是为 RAG 单独发明凭据机制。
- 但当前 ExternalServiceHub 只注册 tender-radar，SparkiiRAG 仍走设置 + Keyring + `SparkiiRagClient` 的独立路径；同时 hub 的 userToken 由 Desktop 用户派生且可静默续期。因此“个人 OAuth 账号”“部署 API Key”“Desktop 用户兑换令牌”必须在契约中显式区分，不能共用一套含糊的 expired/switch-account 语义。
- `AgentSurfaceProps` 目前只有 agent、session 与通用 actions，见 `src/surface/contract.ts:57-64`；不要把账号、token 或登录表单塞进这个契约。

### 3.3 三个身份/配置层必须分开

| 层 | 内容 | 拥有者 | UI 位置 |
| --- | --- | --- | --- |
| 本机身份 | Desktop 用户、角色、审计归属 | `packages/identity` + Main | 账号抽屉顶部 |
| 平台账号 | SparkiiRAG 用户、租户、授权范围、令牌状态 | 平台连接层 / Main | 账号抽屉“平台连接” |
| 部署连接 | 服务地址、API Key、超时、检索参数、默认库绑定 | 设置与连接器层 | 系统设置 → 知识库 |

断开 SparkiiRAG 只影响知识检索与原文打开，不退出 Desktop 本机账号，也不删除本地会话和项目文件。切换外部账号后，平台必须重新计算可见数据集，并通知受影响 agent 降级或刷新选择。

### 3.4 凭据与网络安全边界

- 密码、API Key、OAuth token、refresh token 只进入 Main 的安全存储/Keyring；renderer、agent runtime、日志、审计和首页摘要都不接收原文。
- renderer 只读取脱敏状态：是否已连接、外部账号显示名、租户、能力、到期时间、错误码与可执行动作。
- 连接、断开、刷新、过期、重新登录都写审计，但只记录 actor、serviceId、结果、租户和用户标识，不记录凭据。
- 登录是用户显式动作；后台只能刷新已有授权，不能静默重新登录或扩大 scope。
- “断开连接”需要确认，且不能复用部署凭据删除的管理员门槛；个人 OAuth 凭据由本人断开，部署 API Key/租户凭据仍按管理员权限管理。断开后不删除服务配置和项目知识选择，只让后续知识调用返回明确错误。
- 错误码做显式映射：未配置部署凭据沿用 `NOT_CONFIGURED`；个人登录缺失/过期映射为 `ACCOUNT_REQUIRED`；身份校验失败沿用 `IDENTITY_DENIED`；续期失败映射为 `USER_TOKEN_EXCHANGE_FAILED` + `error.retryable`。agent 只消费统一展示状态，不理解底层 token。
- 若 P0 仍只有 API Key，账号抽屉必须显示“已配置 API Key”并跳系统设置，不得伪造个人登录账号；个人 OAuth/设备码登录是 P1 能力。

### 3.5 平台连接契约建议

新增一个跨服务通用只读摘要，任何页面都可消费：

```ts
type PlatformConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'expired'
  | 'error';

interface PlatformConnectionSummary {
  serviceId: 'sparkiirag' | string;
  displayName: string;
  /** last-known 状态；lastCheckedAt 之前的缓存事实，不代表实时在线。 */
  status: PlatformConnectionStatus;
  credential: {
    kind: 'api-key' | 'user-token-exchange' | 'oauth' | 'device-code';
    managedBy: 'knowledge-settings' | 'external-service-hub';
  };
  account?: { displayName: string; tenantName?: string };
  capabilities: Array<'search' | 'open-document' | 'sync' | string>;
  expiresAt?: number;
  lastCheckedAt?: number;
  error?: { code: string; message: string; retryable: boolean };
  management: { kind: 'account' | 'settings'; target: string };
}
```

状态机按凭据种类解释：`api-key` 只有 configured/unconfigured 与探测错误；`user-token-exchange` 可由 Main 静默续期，续期失败进入 `error`；只有用户可重新授权的 `oauth/device-code` 才能进入 `expired`。`listPlatformConnections()` 返回缓存的 last-known 状态，打开首页或抽屉不得触发 `/v1/me` 网络探测与审计写入；实时探测只在用户点“刷新状态”或连接事件后发生。

建议的 Main/Preload API：

- `listPlatformConnections(): Promise<PlatformConnectionSummary[]>`
- `connectPlatformAccount(serviceId): Promise<PlatformConnectionSummary>`
- `disconnectPlatformAccount(serviceId): Promise<{ ok: boolean }>`
- `refreshPlatformConnection(serviceId): Promise<PlatformConnectionSummary>`
- `platform-connection-changed` 事件，payload 只含脱敏 summary。

`connectPlatformAccount` 的具体交互由 Main 决定：优先系统浏览器 OAuth / 设备码；若部署只支持 API Key，则返回 `management.kind='settings'` 并打开知识库设置。UI 不感知 token 交换细节。

### 3.6 智能体侧契约：只声明需求，不接管登录

- agent manifest 继续声明知识需求，例如现有 `knowledge.enabled/backend`；外部服务类 agent 可声明 `requiredServices`。
- 平台在进入 agent、开始会话或调用知识工具前检查服务状态；未登录时显示统一的“需要连接 SparkiiRAG”入口，而不是每个 surface 自绘登录。
- 可以给 `AgentSurfaceActions` 增加一个可选通用方法 `requestPlatformConnection(serviceId)`，它只打开账号中心/设置，不传递凭据；不增加该方法时，surface 也可通过统一错误码进入全局入口。
- 数据集选择仍属于项目/会话层：标书项目的 `knowledgeBases`、会话知识选择继续走现有 `listRagDatasets` / `setSessionKnowledge`；账号中心不做项目默认库绑定。
- 平台向 agent 暴露的是能力与脱敏状态，不暴露外部账号 token。工具调用由 Main 注入凭据并审计。

### 3.7 首页信息架构与契约扩展

首页不要持续增加 `HomeView` props。建议引入一个聚合读模型，把“平台已知事实”和“agent 贡献摘要”分开：

```ts
interface HomeSnapshot {
  user: { name: string; roles: string[] };
  generatedAt: number;
  continueWork?: HomeWorkRef;
  pending: HomePendingItem[];
  connections: PlatformConnectionSummary[];
  agents: AgentHomeSummary[];
}

type HomeActionRef =
  | { kind: 'open-agent'; agentId: string }
  | { kind: 'open-session'; agentId: string; sessionId: string }
  | { kind: 'open-project'; agentId: string; workspacePath: string }
  | { kind: 'open-approval'; approvalId: string }
  | { kind: 'open-connection'; serviceId: string };

interface AgentHomeSummary {
  agentId: string;
  headline: string;
  caption?: string;
  progress?: { done: number; total: number };
  updatedAt?: number;
  stale?: boolean;
  action: HomeActionRef;
  source: 'platform' | 'agent';
}
```

分层规则：

1. **平台直接提供**：本机身份、会话、运行池、审批、文档解析、连接状态、统一导航动作。
2. **agent 可选提供**：领域摘要，例如标书项目进度、合同风险数、雷达新商机。结果是可序列化 `AgentHomeSummary`，不能返回 React、函数、任意 URL 或凭据；分组由平台按 `surfaceType` 派生，运行/排队/attention 状态由平台根据 runtimePool、审批和连接状态仲裁，agent 不能自报。
3. **action 必须白名单化**：平台按 `HomeActionRef.kind` 执行导航，agent 不能直接操纵 Shell。
4. **故障隔离**：provider 输入限定为平台已聚合的 sessions/runtimePool/approvals 快照，不授予任意 IPC；统一超时、文本长度截断，失败只把该卡降级为通用状态。
5. **缓存策略**：P0 首页只算平台数据；P1 才调用 agent provider。项目型 provider 应缓存 `workspacePath + project.updatedAt`，避免首页打开时扫描全部工作区。

建议的实现位置：

- `src/platform/home/home-contract.ts`：上述类型与 action 白名单。
- `src/platform/home/buildHomeSnapshot.ts`：纯函数聚合 sessions/runtime/approvals/connections。
- `src/platform/home/agent-summary-registry.ts`：注册并调用 agent 可选 provider，统一超时、长度截断和错误降级。
- `packages/ui/src/patterns/Home*`：纯展示组件；不读 IPC、不认识 bid-writing。
- `apps/desktop/agents/*/home-summary.ts`：agent 自己把领域文件/状态映射成通用 summary。

这样首页能承载丰富信息，但平台核心不出现“合同/标书/雷达”业务分支，智能体也不获得平台账号或全局导航能力。

### 3.8 账号中心实施顺序

- **P0**：顶栏收敛为审批/通知/账号头像 + 360px 抽屉；抽屉显示本机身份、SparkiiRAG 配置状态与“应用设置”，并处理现有“修改密码/导出审计记录”死按钮（接上真实动作或暂时移除）。主题切换迁入设置页显示分组。首页继续使用平台可直接得到的数据。
- **P1**：接入通用 `PlatformConnectionSummary`，支持 SparkiiRAG 个人登录/OAuth 或设备码、过期与断开；受影响 agent 按统一错误降级。
- **P2**：接入 `AgentHomeSummary` provider，让首页显示领域摘要；provider 失败时回退到 P0 通用卡。

## 4. 设计二：标书方块变为“可判断、可行动”的项目工作列表

### 核心理念

**每一行同时回答“做到哪、缺什么、下一步做什么”，把项目状态从标签变成工作决策。**

### 布局逻辑

1. **页头**：项目总数、编制中数量、7 天内截标数量；右侧保持“新建项目”唯一页面级主按钮。
2. **工具栏**：搜索项目名/甲方/项目编号；四态筛选；排序；列表/卡片切换。
3. **项目行固定四列**：项目与工作区、章节进度、需求响应、下一步操作。列对齐让多个项目可横向比较。
4. **1024 卡片态**：双列卡片保留相同字段和按钮，不把关键动作收进“更多”。
5. **空态**：首次使用与筛选无结果分开，前者引导新建，后者提供清除筛选。

### 状态与指标口径

建议四态显示为“准备中 / 编制中 / 待复核 / 已导出”：

```text
setup                                  → 准备中
exported                               → 已导出（非终态）
drafting 且任一 chapter.status=review  → 待复核
其他 drafting                          → 编制中
```

这是待拍板的派生规则，不是当前代码已经具备的能力。若“已导出后继续编辑”需要更精确表达，可保留“已导出”徽章并追加“导出后有修改”，不要发明第五种主状态。

章节进度：

- 主数字为定稿数/总数，首期可直接读 `progress.done/total`。
- 四段条依次为定稿（绿）、待复核（橙）、写作中（蓝）、待写（灰）。
- 完整四段需要 `chapters[].status` 增加 `review`；`chapters` 与 `progress` 不一致时以章节明细为诊断依据，不在列表页静默改写权威文件。
- `0/0` 不显示 0% 红条，而显示“大纲尚未生成，先确认资料与补充需求”。

需求响应：

- 建议口径为 `covered=true 的要求数 / 要求总数`，未覆盖数作为可筛选的工作缺口。
- “已覆盖”必须有正文或资料证据；该指标不代表合规保证或中标概率，详情页应展示要求、对应章节和证据。
- 建议将技能结果持久化为项目内只读摘要（路径与 schema 由技术设计确定），记录 `generatedAt`；正文更新后标记“结果可能过期”。
- 没有结果时显示“未核对/开始核对”，绝不能把空数据画成 100%。
- 列表不应在每次打开时调用 LLM；只读最近已保存结果。

### 排序与筛选

- 默认“最近更新”倒序，延续当前行为。
- 可选“截标日期”升序（无日期排最后）、“章节进度”降序、“待补需求”数量降序。
- 状态筛选：全部、准备中、编制中、待复核、已导出。
- 快捷筛选“仅看待补需求”，显示当前条件数量并可一键取消。
- 搜索只匹配项目名、甲方、项目编号；后续可加甲方筛选，不建议首期加入复杂多维筛选器。
- 视图、排序与筛选可本地持久化；新建/导出/复核后刷新对应项目并保留当前筛选。

### 行内动作

- **继续写作**：打开该项目最新会话并恢复上次章节；`bw:chapter:{projectId}` 已有章节位置记忆，见 `index.tsx:387-409`。
- **进度**：进入项目全文/大纲视图，并定位待复核或未完成章节；不另造平台级进度中心。
- **导出**：复用现有 `compileDocx`，进行中禁用重复点击，成功后提示产物位置并提供“打开工作区”。准备中且无正文时禁用。
- **再次导出/继续编辑**：明确“已导出非终态”，导出后仍可修改同一项目。
- **打开工作区**：进入项目后复用现有工作区抽屉；路径只用于识别与复制，不让整行变成文件管理器。
- 项目标题与整行空白均可打开项目；按钮点击不得触发行点击两次。

### 现状问题 → 设计解法

| 现状问题 | 设计解法 |
| --- | --- |
| 卡片只有项目名、甲方、三态和章节数 | 增加截标日期、编号、四段章节状态、需求缺口、路径和更新时间 |
| 整卡只能打开，动作层级不清 | 继续、进度、导出成为行内独立动作 |
| 不能判断哪些章节待处理 | 四段条与待复核/写作中/待写数量直接呈现 |
| 不知道需求是否覆盖 | 展示已覆盖/总数、百分比和待补条数，并可筛选 |
| 项目多后难找 | 搜索、四态筛选、截标/进度/缺口排序 |
| 已导出像不可再改的终态 | 提供“继续编辑”和“再次导出” |
| 空列表只有一句话 | 首次使用解释项目工作区并突出新建；无结果提供清除筛选 |

### 组件拆分建议

- `BidProjectListView`：页面组合与新建向导入口。
- `ProjectToolbar`、`ProjectFilterChips`、`ProjectSortMenu`、`ProjectViewSwitch`。
- `ProjectListRow` 与 `ProjectCard` 共用同一 `ProjectListItemVM`，避免两套字段口径。
- `ChapterProgress`：输入四态计数，统一分段颜色、0/0 与异常状态。
- `RequirementCoverage`：输入已保存核对摘要，统一未核对、过期、待补和完整状态。
- `ProjectActions`：按项目阶段分配主次按钮，复用现有打开/导出逻辑。
- `ProjectEmptyState`：`first-use` 与 `no-results` 两种变体。
- `buildProjectListItem(project, requirementSummary?)`：纯函数；筛选、排序另用纯函数，便于无 Electron 测试。
- 需求摘要按 `project.updatedAt` 缓存，首屏只读可见项目或增量加载，避免在现有逐工作区读取之上形成阻塞式 N+1。

## 5. Token 与视觉规则

> 两份布局原型的内联变量已改为 §6.3 的 v2 浅色值（主按钮近黑、蓝色只做链接/状态/进度），v1 数值见 git 历史。**真源仍是 §6.3 的双主题表**。

两份原型均使用内联 CSS，无外部字体、图片、CDN 或运行时依赖；图标为文字与内联 SVG。

- 画布 `#F2F3F5`，表面 `#FFFFFF`，边框 `rgba(0,0,0,.08)`、控件边 `rgba(0,0,0,.14)`，控件底 `#F7F8FA`。
- 主文字 `#14161A`，次文字 `#4E545C`，弱化文字 `#646A72`（仍 ≥4.5:1，不用 `#94A3B8` 写正文）。
- 主按钮底 `#16181C`（hover `#23262B`）+ 白字；蓝色 `#2563EB` / `#1D4ED8` 只做链接、激活文字、状态点、进度与焦点环，信息底 `rgba(37,99,235,.10)`。
- 风险 `#B91C1C`、等待 `#C2410C`、完成 `#15803D`，各配 8~10% 同色底。
- 卡片/面板 12px，按钮 10px，小控件 8px，徽标 999px。
- 卡片阴影 `0 1px 2px rgba(16,18,23,.06)`，只有抽屉/浮层用 `0 18px 48px rgba(16,18,23,.18)`。
- 字号按 DESIGN.md 使用 11.5/12/13/14/15/18/22px；§8 已定把 `size-xs` 改为 11.5px，不再保留 11px 的第二套真源。
- 原型中的 550/650 字重在实施时映射到 token 的 500/600；数字启用 `tabular-nums`。
- 间距沿用 4/8/12/16，页面区块间隔可由 16 组合为 24/32。
- 状态不仅靠颜色：同时有文字、数字或形状，焦点态使用 `rgba(37,99,235,.24)`。

## 6. Shell 收敛与双主题（v2）

### 6.1 Shell 信息降噪

- 顶栏不再展示“本机 · 审计已开启”这类静态信任文案；信任状态进入账号抽屉、审计页和异常提示。
- 底部状态栏不再固定显示“数据未离开此设备”等说明；保留运行时事实（运行/排队、文档解析忙碌），异常时才追加诊断信息。
- 顶栏只保留高频全局入口：审批、通知、账号。账号位于通知右侧、窗口控制区左侧。
- 设置入口并入账号抽屉的“应用设置”分组；主题切换从顶栏移除，路径按现有代码为「设置 → 偏好与关于 → 外观 → 显示」（`SettingsView.tsx:150-166` 的 `PANE_GROUPS` 与 `PANE_LABELS`）。
- 显示设置提供“浅色 / 深色 / 跟随系统”，选择仍持久化到本机；不改变现有 `sparkii-theme` 持久化机制。
- **分组命名待统一**：`DESIGN.md` 写「外观与语言」，代码里是「偏好与关于」分组下的「外观」，抽屉与原型都按代码写。二者只保留一套说法，见 §8 决策 7。

### 6.2 方向与依据

深色上一版（提交 `4a81bb`）只做到“把浅色刷黑”：蓝调底色、实色边框、蓝色大面积主按钮、两级表面。浅色则一直是“企业蓝”底 + 蓝按钮 + 低对比灰字。v2 把两套主题一起重做，共用一套语义变量，唯一的方向性差异是主按钮互为反相。原型见 `2026-12-01-theme-v2.html`（浅色 / 深色各四屏 + 两套阶梯 + token 双列 + 组件同屏对照 + 反例 + 变更表）。

依据取自三处，前两条是本机或公开可核对的，第三条只取气质：

1. **Orca（本机实测，`app.asar.unpacked` 里的双主题 token）**：背景 `#0a0a0a`、卡片 `#171717`、次级底 `#262626`、边框 `rgba(255,255,255,.07)`、输入框边 `rgba(255,255,255,.16)`、弱化文字 `#acacac`、主按钮反白 `#e5e5e5` 配深字、圆角 `.625rem`。→ 取它的中性阶梯、白色 alpha 边框、反白主按钮。
2. **Codex**：界面几乎无彩色，层级靠留白与一条细线，状态用低饱和色点。→ 语义色全部降饱和，并且永远带文字或形状。
3. **Anti Gravity**：深黑底 + 高对比白字 + 极少的强调色。→ 蓝色只出现在链接、激活与运行状态。

不取：玻璃拟态、发光边框、彩色渐变、大面积蓝底卡片、纯黑 `#000` 配纯白 `#fff`。

原则（写进设计契约的部分）：

1. **底色中性**：canvas 不带蓝紫倾向，避免“科技蓝光”。
2. **四层表面**：canvas → surface → elevated → raised，只拉开明度 4~6%，不增加色相。
3. **边框承担结构**：7% 分隔线、12% 组件边、16% 输入框；深色里阴影几乎不可见，结构必须靠边框与内高光。
4. **蓝色克制**：主按钮反白（方案 A），蓝色只做链接、激活文字、运行点与焦点环。
5. **语义色降饱和**：红/橙/绿只用于状态，各配 14% 透明底与 22% 描边。
6. **弱化文字也不低于 4.5:1**：最深一层仍有 4.90:1。

### 6.3 Token（v2，双主题真源）

同名变量随主题切换；主按钮互为反相。浅色保留现有语义色（已过 AA），重做中性色、边框与主按钮。

| Token | 浅色 | 深色 | 用途 | 实测对比度（浅 / 深） |
| --- | --- | --- | --- | --- |
| `color.bg` | `#F2F3F5` | `#09090A` | 画布 | 正文 16.31 / 17.28 |
| `color.surface` | `#FFFFFF` | `#121316` | 顶栏 / 左栏 / 卡片 | 正文 18.11 / 16.13 |
| `color.surfaceElevated` | `#FFFFFF` + 浅影 | `#191A1D` | 抽屉 / 强调卡 | — |
| `color.controlBg` | `#F7F8FA` | `#212226` | 输入框 / 悬停 | 弱化 5.14 / 4.90 |
| `color.border` | `#00000014`（8%） | `#FFFFFF12`（7%） | 分隔线 | — |
| `color.borderStrong` | `#00000024`（14%） | `#FFFFFF1F`（12%） | 卡片 / 按钮边 | — |
| `color.controlBorder` | `#0000002E`（18%） | `#FFFFFF29`（16%） | 输入框 | — |
| `color.text` | `#14161A` | `#EDEFF2` | 正文 | 18.11 / 16.13 |
| `color.textSecondary` | `#4E545C` | `#A6A9AE` | 次级文字 | 7.65 / 7.88 |
| `color.textMuted` | `#646A72` | `#8C8F94` | 元信息 | 5.46 / 5.72 |
| `color.primaryText` / `accent-ink` | `#2563EB` / `#1D4ED8` | `#7FA6FF` | 链接、激活、徽标文字 | 5.17 / 7.79 |
| `color.primary` | `#16181C` | `#E8EAEE` | 主按钮底（反相） | — |
| `color.onPrimary` | `#FFFFFF` | `#0A0B0D` | 主按钮文字 | 17.77 / 16.35 |
| `color.ok` / `ok-ink` | `#15803D` / `#126B33` | `#4CBB87` | 完成 / 连接 | 4.57 |
| `color.warn` / `warn-ink` | `#C2410C` / `#A8390A` | `#D9A05B` | 等待 / 过期 | 4.62 |
| `color.risk` / `risk-ink` | `#B91C1C` / `#A32222` | `#E57373` | 风险 | 5.84 |
| `shadow.card` | `0 1px 2px rgba(16,18,23,.06)` + 1px 边 | `inset 0 1px 0 #FFFFFF0A, 0 1px 2px #00000080` | 卡片 | — |
| `shadow.overlay` | `0 18px 48px rgba(16,18,23,.18)` | `0 18px 48px #0000009E` | 抽屉 / 浮层 | — |

三条规则：

1. **语义色分两层**：浅色的徽标/状态文字比底色深一档（`ok-ink` 等），才能压在 10% 同色底上仍过 AA；深色两者同值。
2. **alpha 边不对称**：同样可见度，浅色要 8/14/18%，深色 7/12/16%——白底上 alpha 衰减更快。
3. **主按钮反相**：浅色近黑、深色反白。蓝色在所有主题里都不再充当按钮底色。

### 6.4 组件规则

- 主按钮反白、次按钮 1px 白边、幽灵按钮只有 hover 底；悬停统一 +4% 白底，不做放大或发光。
- 徽标从“实底彩块”改为“描边 + 10~14% 底 + 同色文字”；浅色的徽标文字用比底色深一档的 ink 色。
- 运行状态点加 2px 表面色环；头像 22px + 1.5px 环，避免小元素融进背景。
- 进度条统一 6px（两套主题同高，浅色轨道用 8% 黑、深色用 8% 白）；章节四段为 完成绿 / 待复核橙 / 写作中蓝 / 待写白 16%；`0/0` 不画 0%，改文字说明。
- 卡片只用 1px 内高光 + 1px 黑阴影；只有抽屉、菜单、提示用大阴影。
- 输入框底色升到 raised，焦点是 3px 蓝色光环 + 1px 蓝边，不是阴影。
- 强调卡（继续上次工作）用 elevated 底 + 8.5% 蓝渐变 + 1px 蓝边，不再整块铺蓝。
- 状态不仅靠颜色：颜色 + 文字/数字/形状；深色下同样成立。

### 6.5 主按钮：已定（互为反相）

| | 浅色 | 深色 |
| --- | --- | --- |
| 底色 / 文字 | `#16181C` / `#FFFFFF` | `#E8EAEE` / `#0A0B0D` |
| 对比度 | 17.77:1 | 16.35:1 |
| 理由 | 白底上近黑按钮更稳、更贵，也不与风险红抢注意力 | 纯黑上反白最轻，颜色位置让给状态 |

放弃的方案 B（浅 `#2563EB` / 深 `#2E5FD0`，白字 5.17 / 5.73）留档在说明里：品牌连续，但大面积蓝在两种底色上都偏重；旧版深色蓝按钮只有 4.69:1，余量 0.19。

### 6.6 覆盖范围与画面清单

`2026-12-01-theme-v2.html` 八屏：浅色 / 深色各四屏（首页 1280×800、标书列表 1280×900、账号抽屉 1280×800、设置·外观 1280×800）；另含两套表面阶梯、双列 token 与对比度表、组件同屏对照、主按钮对照、反例、v1→v2 变更表。

`2026-12-01-home-redesign.html` 与 `2026-12-01-bid-projects-redesign.html` 只放浅色布局细节（首页 1280 / 1024、标书列表 1280 / 1024 / 空态），主题相关的画面全部在 `2026-12-01-theme-v2.html`，不设第二个真源。

自检：headless Chrome 实测 8 个画面均为标称尺寸、无横向溢出；页面内全部文本按真实叠加底色计算后 ≥4.5:1（含两套主题与组件对照区）。

## 7. 建议实施顺序与验收

### P0：完全使用现有数据

- 首页接入真实最近会话、审批、运行/排队、新建与打开回调。
- 顶栏接入账号抽屉；SparkiiRAG 若仍只有 API Key，就显示配置状态并直达知识库设置，不伪造个人登录。
- 标书列表接入搜索、现有三态、章节 `progress`、截标日期、更新时间、路径和行内打开/导出。
- 完成 1280/1024 布局与空态；没有领域数据时按降级规则隐藏，不显示示例数字。
- Shell 收敛：顶栏只留审批 / 通知 / 账号，状态栏去掉静态信任文案，主题入口从顶栏移到设置页；旧位置不留死按钮。
- 深色先落首页、标书列表、账号抽屉与设置页四个表面，其余表面随深色 token 一起跟随。

### P1：需要明确的数据扩展

- 增加章节 `review` 状态与四段进度。
- 持久化需求核对摘要并接入待补筛选。
- 通过可选 agent 摘要能力提供首页领域待办/进度，避免平台业务特判。

### 验收重点

- 首页继续工作打开正确 agentId + sessionId；项目型智能体不会误开其他工作区会话。
- 归档会话、空对话、无最近工作、无审批、无智能体摘要都有合理降级。
- 标书继续/进度/导出不会触发行点击两次；导出期间防重复提交。
- 未生成需求核对结果时显示“未核对”，不显示 0% 或 100%。
- 搜索、组合筛选、清除筛选、0/0 大纲、已导出后继续编辑均可用。
- 深色下正文、次级文字、弱化文字、链接与主按钮文字都过 WCAG AA；状态不能只靠颜色区分。
- 顶栏在 1280 与 1024 下都只剩三个入口，账号头像仍在窗口控制区左侧；设置页可达且能记住选择。
- 1280 与 1024 实窗无横向溢出，所有行内主按钮可见、可聚焦，中文长项目名省略且有完整标题提示。

## 8. 决策（owner 2026-12-01 已全部拍板）

1. **SparkiiRAG 登录形态** → P0 只做账号抽屉：SparkiiRAG 现在只有部署 API Key，抽屉显示「已配置 API Key」并直达知识库设置，不伪造个人账号。个人 OAuth/设备码与「过期 / 重新登录」排 P1，只适用于用户可授权的凭据。
2. **平台连接契约归属** → `PlatformConnectionSummary` 按 P1 建成跨服务通用只读摘要；SparkiiRAG 暂时双轨（`managedBy` 区分 knowledge-settings 与 external-service-hub），不阻塞 P0。
3. **首页领域摘要边界** → P0 只做平台通用数据（会话、审批、运行 / 排队、连接状态）；`AgentHomeSummary` provider 排 P1。
4. **四态与需求响应** → 章节正式增加 `review`，项目四态按「准备中 / 编制中 / 待复核 / 已导出」派生；需求响应率 = 有证据的覆盖率，结果持久化为项目内只读摘要并带 `generatedAt` 与过期标记；没有结果时显示「未核对」，不画 0% 或 100%。
5. **Shell 收敛边界** → 顶栏只保留审批 / 通知 / 账号；设置与主题收进账号抽屉与设置页；静态信任文案改由账号、审计与异常状态承载。
6. ~~深色 token 与主按钮~~ **已定**：两套主题按 §6.3 值替换；主按钮浅色近黑 / 深色反白。「跟随系统」本轮一并做（浅色 / 深色 / 跟随系统）。
7. **设置分组命名** → 以代码为准，保留「偏好与关于 → 外观」，反过来同步 `DESIGN.md` 文案；账号抽屉里「外观与显示」入口指向该分组。
8. **字号真源** → 取 11.5：改 `sparkii.ts` 的 `size-xs` 为 `11.5px`，其余刻度不动。

## 9. `DESIGN.md` 同步补丁（已应用：`51733f8`）

以下为应用前的逐行替换说明，留作记录；现行文本见 `DESIGN.md`。

### 9.1 Shell 段（`DESIGN.md:43-46`）

| 现文 | 建议替换 |
| --- | --- |
| `- 顶栏:应用身份、当前智能体、本机/审计标记、审批角标。` | `- 顶栏:应用身份、当前智能体、审批角标、通知、账号头像。账号位于通知右侧、窗口控制区左侧，是窗口控制前最后一个入口；不展示「本机 · 审计已开启」这类常驻信任文案，也不放主题切换与设置。` |
| `- 底部状态栏:一句话状态 + "运行 3/4 · 2 排队"(点击展开运行中心)+ 解析忙碌时追加「文档解析进行中」。` | `- 底部状态栏:运行时事实(运行/排队,点击展开运行中心)+ 解析忙碌时追加「文档解析进行中」；异常才追加诊断。「数据未离开此设备」等常驻说明移入账号抽屉与审计页。` |

### 9.2 Settings 段（`DESIGN.md:54`）

| 现文 | 建议替换 |
| --- | --- |
| `- 入口:顶栏 ⚙。` | `- 入口:账号抽屉 → 应用设置(「外观与显示」「系统设置」两行)；顶栏不再有 ⚙。` |

分组名以代码为准改为「模型与知识 / 运行 / 记录与更新 / 偏好与关于」，与 `SettingsView.tsx:150-166` 的 `PANE_GROUPS` 一致；若坚持「外观与语言」，则反过来同步代码与抽屉文案，二者不能并存。

### 9.3 暗色主题段（`DESIGN.md:28-31`）

把整段替换为：

```text
### 暗色主题

- 切换入口：设置 → 偏好与关于 → 外观 → 显示（浅色 / 深色 / 跟随系统），选择持久化到本地；顶栏不放主题切换。
- 方向：中性黑灰、层级清晰、低饱和强调。canvas 不带蓝紫倾向；层级靠表面明度与细边框表达，不靠蓝色浓度或重阴影。参考 Orca / Codex / Anti Gravity。
- 表面阶梯：canvas #09090A → surface #121316 → elevated #191A1D → raised #212226，每层只差 4~6% 明度。
- 边框：分隔线 #FFFFFF12、组件边 #FFFFFF1F、输入框 #FFFFFF29（白色 alpha，随表面自动融合）。
- 文字：主 #EDEFF2、次 #A6A9AE、弱 #8C8F94（最深一层仍 ≥4.5:1）。
- 主按钮随主题反转：深色下反白 #E8EAEE 配深字 #0A0B0D（若选方案 B 则用 #2E5FD0 配白字）。
- 强调：链接、激活文字、运行点用 #7FA6FF；信息底 rgba(127,166,255,.14)；强调边 rgba(127,166,255,.30)。
- 语义色：风险 #E57373、等待 #D9A05B、完成 #4CBB87，各置于 14% 透明底上、配 22% 描边。
- 控件：底 #212226、焦点 rgba(127,166,255,.18) 3px 环 + 1px 蓝边。
- 阴影：卡片 inset 0 1px 0 #FFFFFF0A + 0 1px 2px #00000080；浮层 0 18px 48px #0000009E。
- 实测对比度：正文 16.13:1、次级 7.88:1、弱化 5.72:1、链接 7.79:1、主按钮反白 16.35:1。
```

### 9.4 浅色主题段（`DESIGN.md:9-27`）

把 `## Tokens` 里的中性色与主色行替换为：

```text
- 画布 `#F2F3F5`;表面 `#FFFFFF`;控件底 `#F7F8FA`;边框 `#00000014`(分隔)/ `#00000024`(组件)/ `#0000002E`(输入框)
- 文字 `#14161A`(主)/ `#4E545C`(次)/ `#646A72`(弱);弱化文字不低于 4.5:1
- 主按钮 `#16181C` 底 + 白字(17.77:1);hover `#23262B`;蓝色 `#2563EB` 只做链接、激活与状态(徽标文字用 `#1D4ED8`)
- 语义:风险红 `#B91C1C`(文字 `#A32222`)、等待橙 `#C2410C`(`#A8390A`)、完成绿 `#15803D`(`#126B33`),置于 8~10% 同色底上
- 阴影:卡片 `0 1px 2px rgba(16,18,23,.06)`;浮层 `0 18px 48px rgba(16,18,23,.18)`
- 主按钮在深色下反相为 `#E8EAEE` 底 + `#0A0B0D` 字;两套主题的按钮视觉重量一致
```

### 9.5 字号（`DESIGN.md:19` 与 `sparkii.ts:12`）

`DESIGN.md` 与原型用 11.5px，`size-xs` 是 11px。二者取一：

- 取 11.5：改 `sparkii.ts` 的 `size-xs` 为 `11.5px`，其余字号刻度不动。
- 取 11：原型 11.5 全部回落 11，`DESIGN.md` 字号刻度改写为 11 / 12 / 13 / 14 / 15 / 18 / 22 / 28。

已定取 11.5（见 §8）：11px 中文元信息在 96dpi 下已接近下限，深色底更难读。

## 10. 实施状态（2026-12-01）

| 项 | 状态 |
| --- | --- |
| token v2（双主题）与 `DESIGN.md` | 已合 main（PR #83 / `4c926a3`） |
| 标书打开慢的会话目录缓存 | 已合 main（`940698f`） |
| 本文档、三份原型与全功能审计报告 | 已合 main（docs-only 提交） |
| 首页「开工工作台」 | 实施中（P0 平台数据） |
| 标书项目列表（含 `review` 与需求覆盖） | 实施中 |
| 壳层收敛 + 账号抽屉 + 设置·外观 | 待首页合入后实施（同改 `App.tsx` / `Shell.tsx`） |
| 审计 P1 批（性能与体验） | 待重核后实施 |
