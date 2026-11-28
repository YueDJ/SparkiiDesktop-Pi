# 招标雷达 Desktop 技术设计（客户端）

**状态：** 技术设计定稿，已通过架构审核（2026-11-27）
**日期：** 2026-11-27
**范围：** Sparkii Desktop 客户端。服务器端另见 [服务器端任务书](2026-11-27-tender-radar-server-goals-handoff.md)。
**输入：** [产品方案](../specs/2026-11-27-tender-radar-agent-proposal.md)、[UI/UX 底稿](../tender-radar-uiux-draft.html)、Desktop 现有平台代码。
**约定：** UI 行为以底稿为准；本文件只回答“客户端怎么实现、改哪些平台能力、怎么验收”。

---

## 0. 结论摘要

- 新增一个智能体配置包 `tender-radar`，用 `custom` surface；不新造壳层。
- Desktop 壳层已经提供左侧智能体列表、项目历史、会话历史；雷达页面只使用右侧内容区，不重复导航。
- 服务器是“招标雷达服务”；桌面只做界面、本地缓存、个人层、聊天、触发任务。
- 团队详评在服务器生成、只读共享；个人批注/修改/聊天补充只在本机，**不进服务器**。
- 桌面新增一个通用 HTTP 连接器、一个通用“智能体本地数据目录”、一个通用“外部服务工具桥”；三者都不含业务特判。
- 聊天复用 Live Session Pipeline；工具按“读 / 贵 / 共享写 / 本地写”分级，写操作由用户点击或确认卡授权。
- 跨智能体“创建投标项目”首版依赖通用“带上下文打开智能体”（P-TR2）；M0 验证；失败才退回导出+手动新建（需用户确认改 UI）。
- M0 先验证：真实壳层里的容器宽度、工具桥/连接器鉴权、本地层、个人内容不出网（雷达服务 + 模型两条通道）、服务器评分/详评链路；全部通过后再进 M1。

---

## 1. 范围与非目标

### 1.1 本设计覆盖

- 智能体配置包、surface、聊天面板、手动录入、设置入口、个人本地层。
- 桌面端与雷达服务的 API 客户端、鉴权、缓存、错误/离线状态。
- 桌面端需要的平台通用能力与平台改动登记。
- M0 客户端 spike、测试、验收。

### 1.2 明确不做

- 不改服务器采集/评分/详评实现（见服务器任务书）。
- 不在桌面做定时采集、定时重跑、后台值守；这些在服务器。
- 不把团队详评复制成“每人一份”；团队报告只有一份。
- 不把个人批注/修改/聊天补充上传到服务器。
- 不新增审批语义；沿用 Task Grant / 能力边界。
- 不把雷达业务写进平台核心；平台改动必须是通用能力。
- 不做移动端；桌面优先。

---

## 2. 已核对的平台事实（2026-11-27）

> 这一节是“设计依赖的底座”。实现前必须再核对一次当前源码；行号会漂移，文件名为准。

| 能力 | 载体 / 证据 | 对本设计的意义 |
| --- | --- | --- |
| 自定义 surface 契约 | `apps/desktop/src/surface/contract.ts` 的 `AgentSurfaceProps`（agent / sessionId / mode / session / actions / title）；`sessionId` 可为 null | 雷达 surface 可以自绘页面；首屏空会话要能渲染空态 |
| 标书写作的自定义三栏参考 | `apps/desktop/agents/bid-writing/`（`manifest.yaml`、`surface/`、`bid-chat.tsx`、`standard-chat-bid.tsx`） | 复用 custom surface、聊天面板、工作区文件、导出模式 |
| Shell 与项目/会话历史 | `apps/desktop/src/App.tsx`（agents / projectScoped / custom 空会话可见）；`apps/desktop/src/shell` | 左侧智能体、项目、会话由 Shell 提供；雷达 surface 不重复 |
| Live Session Pipeline | `apps/desktop/src/surface/use-agent-session.ts`；`docs/superpowers/specs/2026-09-05-live-session-pipeline-design.md` | 右侧聊天复用平台管道，不新造显示机制 |
| 工作区文件 IPC | `apps/desktop/electron/main/ipc.ts` 的 `sparkii:workspaceRead/ReadBytes/Write/WriteBytes/List/Mkdir/Delete/Rename/Move`；`apps/desktop/electron/main/security/workspace-file-service.ts` | 可用于项目型工作区文件；**按 sessionId 解析工作区** |
| 建空会话 / 搬迁 / 图表 / DOCX | `ipc.ts` 的 `sparkii:createSession`、`sparkii:relocateWorkspace`、`sparkii:renderDiagram`、`sparkii:compileDocx` | `createSession` 是 P-TR2 的落点，但载荷不含上下文/文件注入；导出/图表/DOCX 可用 |
| SparkiiRAG 预加载 API | `apps/desktop/electron/preload/api.ts` 的 `listRagDatasets` / `testRagConnection` / `setSessionKnowledge` / `openRagDocument` | 桌面聊天可选地用公司知识；团队详评仍由服务器 RAG 生成；个人补充进入对话由聊天头部锁图标控制 |
| Task Grant / 审批边界 | `docs/superpowers/specs/2026-10-21-agent-approval-boundary-design.md` | 工作区内写自动 ALLOW + 审计；越界/外部副作用走审批 |
| 平台缺口 | `docs/roadmap/2026-09-22-agent-roadmap.md` §2.2：无定时任务、无外部业务连接器、无结构化业务存储、`dashboard` 未实现 | 雷达把采集/定时/存储放服务器；桌面只加连接器/本地层 |
| 智能体包声明 | `packages/config/src/agent.ts`（`projectScoped`）、`packages/config/src/schema.ts`（knowledge/modelRouting）、`apps/desktop/agents/bid-writing/manifest.yaml` | `surface.type: custom`、`projectScoped` 可选、知识后端、模型路由 |
| 工具注册/执行 | `packages/agent-host/src/tool-registry.ts`（静态 `CONNECTOR_TOOLS`；未知工具抛 `unknown tool`）；`pi-sdk-runtime.ts`（fail closed）；`action-normalizer.ts`（`UNKNOWN_TOOL`） | **agent pack 不能自己注册新工具**；`tender.*` 需要 P-TR5 工具桥 |
| 本地数据受保护根 | `security/windows-platform.ts`（appData/localAppData/dataDir 都是 `closure`）；`memory/tools.ts`（trusted branch 先例） | P-TR1 不是 workspace 的“自动 ALLOW”；需要受控本地 store |

**已核对但需要注意的点：**

1. `sparkii:workspace*` 需要 `sessionId`，按该会话的 `workspacePath` 解析；雷达的个人层是**跨会话**的，不能简单绑在某一条聊天会话上。
2. 现有平台没有“按 agentId + 用户”的通用本地数据 IPC；`data/agents/<id>/skills` 和 `data/memory/agents` 是既有专用目录，不适合结构化个人层。需要新增 **P-TR1**（见 §11）。
3. 现有平台没有“带上下文打开另一个智能体”的通用 IPC；首版依赖 **P-TR2**，M0 验证。
4. 雷达服务是外部 HTTP 服务；桌面需要新增通用连接器、main 侧请求执行、配置/凭据入口（**P-TR3**）。
5. 平台工具注册是静态白名单，agent pack 不能自己加工具；`tender.*` 需要 **P-TR5 工具桥**，否则会话会 fail closed。
6. 真实 Shell 的左栏宽度、顶栏高度、容器宽度与原型模拟值可能不同；生产实现必须按**容器宽度**自适应，不能写死 240/1440。

---

## 3. 客户端架构

### 3.1 智能体包结构

```text
apps/desktop/agents/tender-radar/
  manifest.yaml
  agent/
    capabilities.ts
    prompts/system.md
    skills/
      explain_score/SKILL.md
      compare_tenders/SKILL.md
      followup_draft/SKILL.md
  security/
    approval.yaml
    roles.yaml
  surface/
    index.tsx                 # RadarSurface
    radar-store.ts            # 页面状态 / 缓存 / 选中商机 / 生成状态
    api-client.ts             # 雷达服务调用（也可放 connector）
    personal-store.ts         # 个人层读写（P-TR1）
    context-pack.ts           # 给聊天的结构化上下文
    components/
      RadarHeader.tsx
      NewsTicker.tsx
      KpiStrip.tsx
      ScopeBar.tsx
      FilterBar.tsx
      SortMenu.tsx
      TenderTable.tsx
      TenderDetail.tsx
      DetailTabs.tsx        # 团队详评 / 我的补充 / 原文 / 附件 / 时间线 / 相似案例
      TeamReport.tsx
      PersonalOverlay.tsx
      ChatPanel.tsx
      ManualDrawer.tsx
      SettingsDrawer.tsx    # 销售只读；管理员可写（RBAC）
      ExportBrief.tsx
```

### 3.2 `manifest.yaml` 要点

```yaml
name: tender-radar
displayName: 招标雷达
sortOrder: 28
version: 1.0.0
surface:
  type: custom
  entry: surface/index.tsx
  # 非项目型：不按工作区分组；项目/会话历史由 Shell 提供
  projectScoped: false
knowledge:
  enabled: true
  picker: session
  backend: sparkiirag
capabilities:
  entry: agent/capabilities.ts
  tools:
    - read
    - knowledge.search
    - report.export
    # tender.* / bid.create_project 只在 P-TR5 工具桥落地后才加入；
    # 未落地前写进 manifest 会让会话 fail closed（tool-registry 未知工具）。
modelRequirements:
  requires: [chat, toolCall]
modelRouting:
  tasks:
    default:
      - { provider: deepseek, modelId: deepseek-v4-flash }
    title:
      - { provider: deepseek, modelId: deepseek-v4-flash }
```

说明：

- `projectScoped: false`：雷达不是“一个项目一份工作区”；项目/会话历史由 Shell 负责。
- `knowledge.picker: session` 只是平台现有模式；surface 会在会话创建后自动 `setSessionKnowledge` 到租户数据集，用户不需要每次手选。若平台不能固定租户数据集，降级为“聊天只基于团队详评 + 原文”，不阻塞主流程（**spike 验证**）。
- `modelRouting` 只管桌面聊天/标题；服务器评分/详评使用服务器自己的模型配置，两者不要混。
- 新工具**不是** agent pack 自己能注册的：`packages/agent-host/src/tool-registry.ts` 是静态 `CONNECTOR_TOOLS`，未知工具直接抛错并 fail closed。必须先做 **P-TR5 工具桥**（见 §11），再把 `tender.*` 加入 manifest。
- `bid.create_project` 依赖 P-TR2；P-TR2 落地前不得写进 manifest，详情页只提供“导出简报 + 手动新建项目”。
- 首版 M0 的工具桥最小集：1 个读工具（`tender.get`）+ 1 个贵操作（`tender.generate_analysis`）+ 1 个共享写（`tender.status`）；验证 registry/main 分发/action descriptor/凭据/审计全链路。

### 3.3 Surface 组成与数据流

```text
RadarSurface（AgentSurfaceProps）
  ├─ RadarHeader：页面头（同步状态、手动添加、刷新）；不画 Shell 顶栏/左栏
  ├─ ScopeBar：全部 / 团队 / 我的
  ├─ FilterBar：搜索、品类、地区、分数、状态、仅看已详评
  ├─ TenderTable / TenderDetail / TeamReport / PersonalOverlay
  ├─ ChatPanel：useAgentSession + 平台管道
  └─ ManualDrawer / SettingsDrawer
        │
        ├─ api-client ──→ 雷达服务（列表/详情/任务/新闻/摘要/来源健康）
        ├─ radar-store ─→ 内存缓存 + 选中商机 + 生成状态
        └─ personal-store → P-TR1 本地数据目录（个人层/私有商机/缓存）
```

要点：

- **不自己造壳**：不渲染 Desktop 左侧智能体/项目/会话，不渲染全局顶栏；只画智能体页面内容。
- **容器自适应**：用 `ResizeObserver` 或 CSS container query 判断聊天是否收起、窄列表是否显示、表格隐藏哪些列；**不要用 `window.innerWidth` 硬编码**。原型里的 1440/1366/1024 只是参考宽度。
- **团队报告只读**：从服务器读；本地只存缓存；个人层另存 overlay，不改团队报告。
- **本地缓存是缓存**：服务器是共享数据的事实源；缓存可丢弃、可重建。

---

## 4. 雷达服务 API 客户端

### 4.1 连接器归属

新增一个**通用 HTTP 连接器**：

```text
packages/connectors/src/tender-radar/
  client.ts       # 请求、重试、超时、错误映射、幂等键
  types.ts        # Tender / Score / Analysis / News / SourceHealth ...
  index.ts
```

- 连接器只做 HTTP/鉴权/错误，不含页面逻辑；**工具由 P-TR5 工具桥注册**，不是 agent pack 自己加。
- HTTP 执行必须在 **main**：renderer 不持有令牌、不直连雷达服务；P-TR3 提供通用请求 IPC/流式（SSE）、凭据注入、取消、重试、审计。
- 平台核心不出现 `if (agentId === 'tender-radar')`；工具桥/连接器/配置都必须是通用能力。
- 连接器配置由管理员/部署配置提供：服务地址、租户、令牌、超时、可选 SSE；令牌存 OS 加密存储，不写入前端代码、不进日志。

### 4.2 鉴权与身份（待 spike）

- **必须**：桌面用户 → 雷达服务换取**用户级访问令牌**（`POST /v1/auth/token`）；服务端审计能落到具体用户。桌面本地 subject 只能作为“用户断言”的输入，服务端必须验证签名/租户密钥；**不接受自报 `X-User` 作为唯一身份**。
- 若 M0 证明用户级令牌无法落地：审计只到租户，删除“落到具体用户”的承诺，登记未完成项；不得用可伪造的 `X-User` 冒充用户审计。
- 无论哪种，**管理员密钥不进桌面**；令牌轮换/失效有明确错误码；服务地址只允许 HTTPS 或客户内网地址。

### 4.3 端点映射

| 桌面动作 | 方法/路径 | 说明 |
| --- | --- | --- |
| 换令牌 | `POST /v1/auth/token` | 用户级令牌；M0 定断言/发放方式 |
| 打开雷达/刷新 | `GET /v1/tenders?cursor&updatedSince&filters` | 列表 + 增量；本地缓存 |
| 打开详情 | `GET /v1/tenders/{id}` | 字段、来源、附件、团队详评摘要 |
| 招标原文 | `GET /v1/tenders/{id}/document` | 原文/页码；引用定位 |
| 附件下载 | `GET /v1/tenders/{id}/attachments/{aid}` | main 代理或签名 URL；P-TR3 |
| 时间线 | `GET /v1/tenders/{id}/timeline` | 发布/更正/认领/分析/状态 |
| 相似案例 | `GET /v1/tenders/{id}/similar` | 历史标/中标/案例卡 |
| 生成团队详评 | `POST /v1/tenders/{id}/analyses` + `idempotencyKey`（可 `force:true` + `reason:"regenerate"`） | 返回任务 id / 缓存 / `etaSeconds` / `estimatedCost`；不带 force 同标同版本返回缓存 |
| 看进度 | `GET /v1/analyses/{id}/status`（轮询）或 `/events`（SSE，可选） | 排队/读取/匹配/检索/生成/完成 |
| 取消详评 | `POST /v1/analyses/{id}/cancel` | best effort；已完成 409/no-op |
| 读团队详评 | `GET /v1/analyses/{id}` | 10 节报告 + 引用 |
| 反馈 | `POST /v1/analyses/{id}/feedback` | 值得/不值得 + 原因 |
| 导出团队详评 | `POST /v1/analyses/{id}/export` | 返回 `{exportId,url,expiresAt}`；服务器审计；私有导出不走服务器 |
| 认领/改状态 | `POST/DELETE /v1/tenders/{id}/claim`、`POST /v1/tenders/{id}/status` | 共享写；用户点击/确认卡 |
| 共享手动商机 | `POST /v1/opportunities` | 只提交业务内容，不提交联系人和电话 |
| 共享附件 | `POST /v1/uploads` | 共享手动商机的附件；私有附件不上传 |
| 新闻 | `GET /v1/news` | 标题/摘要/链接 |
| 晨间摘要 | `GET /v1/digest` | 新增/强匹配/截止临近/已详评；桌面 M3 消费 |
| 来源健康 | `GET /v1/sources/health` | 顶栏状态与设置页 |
| 测试来源 | `POST /v1/sources/{id}/test` | 管理员设置页 |
| 新增/更新来源 | `POST /v1/sources`、`PUT /v1/sources/{id}` | **服务器管理台**；桌面只读健康/测试，不提供增删表单 |
| 新增/更新新闻源 | `POST /v1/news-sources`、`PUT /v1/news-sources/{id}` | **服务器管理台**；桌面只读“已启用”，不提供增删/启停表单 |
| 能力卡 | `GET /v1/product-cards` | 产品/资质/案例/网点 |
| 重新校准 | `POST /v1/scoring/recalibrate` | 管理员设置页 |
| 租户配置 | `GET/PUT /v1/config/tenant` | GET 销售只读；PUT 管理员 RBAC |
| 成本/额度 | `GET /v1/usage` | 预算/已用/剩余/重置、每日 tokens、每条标成本、缓存命中率、自动档使用量 |
| 当前用户 | `GET /v1/me` | 用户/租户/roles；设置页 RBAC 的角色来源 |

### 4.4 同步、重试与失败

- 打开页面拉一次；页面可见时每 5 分钟增量；分析任务 1–2 秒轮询，或 SSE（如果服务器支持）。
- 所有创建任务/认领/状态写带 `idempotencyKey`；网络失败只重试幂等请求；非幂等写不自动重试。
- 429/5xx 退避重试；401/403 提示重新配置/权限；409 冲突提示刷新；超时保留缓存并显示来源健康。
- 请求/响应不包含个人层内容；网络日志与契约测试要能证明这一点。

---

## 5. 本地数据与个人层

### 5.1 为什么需要新的本地存储

现有 `sparkii:workspace*` 是**按 sessionId** 解析工作区的；雷达的个人层要跨聊天会话存在（张三今天用会话 A 写的批注，明天用会话 B 打开同一个标还要看到），不能把它绑在某一条聊天会话上。

**推荐：新增通用“智能体本地数据目录”P-TR1**：

```text
%LOCALAPPDATA%\SparkiiDesktop\data\agent-data\<agentId>\<principalId>\
  personal/
    overlays/<tenderId>.json
    manual.json
  cache/
    tenders.json
    analyses/<tenderId>-vN.json
    meta.json
```

- 新 IPC：`sparkii:agentDataRead/Write/List/Delete`，按 agentId + 当前本地 principal 隔离；路径做准入检查（不得越界、不得符号链接逃逸）；写审计；失败关闭。
- 目录命名空间用 `agent-data`，与既有 `data/agents/<id>/skills`、`data/memory/agents` 分开；`principalId` 来自平台本地 subject，做字符集/路径注入清洗。
- **不是 Task Grant 自动 ALLOW**：`dataDir`/`appData` 是受保护根（`windows-platform.ts` 的 `closure`）。P-TR1 必须像 memory 的 trusted branch 一样，由主进程做受控准入/审计；renderer 用户点击写和模型工具写要分开授权；模型工具不能直接落盘。
- 联系人文案（联系人/电话）用现有 DPAPI/凭据存储封装后再写，不落明文。
- 通用、非业务特判：任何智能体都能用；不含 `tender-radar` 分支。
- 备选（不推荐）：固定工作区 + 一条隐藏会话；session 绑定复杂、易被误用。
- 如果平台已有等价能力，优先复用；本项在 spike 里确认。

### 5.2 个人层 Schema

```jsonc
// personal/overlays/<tenderId>.json
{
  "schemaVersion": 1,
  "tenderId": "T-001",
  "basedOnTenderVersion": 3,
  "tenderContentHash": "...",
  "basedOnAnalysisVersion": 1,
  "annotations": [
    { "id": "n1", "anchorText": "要求本地 2 小时响应", "note": "广州网点需再确认", "createdAt": "..." }
  ],
  "localEdits": [
    { "blockId": "risk-1", "text": "我的修改/差异", "createdAt": "..." }
  ],
  "chatNotes": [
    { "id": "c1", "text": "从聊天插入的结论", "createdAt": "..." }
  ],
  "updatedAt": "..."
}
```

```jsonc
// personal/manual.json
{
  "schemaVersion": 1,
  "items": [
    {
      "id": "M-001", "title": "...", "buyer": "...", "region": "...",
      "category": "...", "budget": 65, "deadline": "2026-12-20",
      "description": "...", "contactRef": "sealed:contact-1", "phoneRef": "sealed:phone-1",
      "privacy": "private", "createdAt": "...",
      "status": "following", "sourceUrl": "https://...",
      "localAttachments": [{"id":"a-1","name":"客户需求说明.pdf","size":327680}],
      "followUp": {"owner":"我","status":"following","nextAction":"确认 2 小时响应","updatedAt":"..."}
    }
  ]
}
```

- 缓存文件可丢弃：`cache/tenders.json`、`cache/analyses/<tenderId>-vN.json`、`cache/meta.json`；服务器是共享数据事实源。
- 个人层不写服务器；团队报告只读；个人修改是本地副本/差异，不覆盖团队正文。
- 版本不一致：overlay 的 `basedOnAnalysisVersion` 小于团队报告版本，或 `tenderContentHash` 与当前招标不一致时，显示“基于旧版/招标已更新”；不自动合并、不丢个人内容。
- `tenderId` 只接受平台生成的 ID 字符集；写文件前再次清洗，防路径注入。
- 销售录入的联系人和电话只存在本地；共享手动商机上传时**永不**带联系人/电话。联系人/电话用 DPAPI 封装后写成 `contactRef`/`phoneRef`（sealed 句柄），不落明文，不参与评分/报告/模型；其余个人批注依赖 OS 用户隔离 + 文件权限。招标公告里的公开联系方式属于标讯事实，可随正文入库/进报告，与销售录入联系人分开。
- 共享成功后服务器 `Tender` 无联系人；本地以 `tenderId` 为键保留 `contactRef/phoneRef` sidecar，**创建者可在本地详情只读查看自己录入的联系人**，仍不上传/不共享/不进模型/不进导出；团队视图/报告/导出/模型永不读取。用户可主动删除 sidecar，删除后不可恢复。

### 5.3 手动商机

- UI 的“我的”= 数据字段 `privacy: "private"`；UI 的“团队”= `privacy: "team"`。服务端/API 不改字段名。
- “我的”范围只含私有手动商机；团队标上的个人补充在详情“我的补充”，不进入“我的”列表。
- 默认“我的”：只在本地 `personal/manual.json`；**只有本地快评 + 本地补充，不生成“我的详评”**；快评默认只用本地规则、不调用模型；打开“我的商机使用模型”后才用桌面模型（私有化时在内网）；**不提交雷达服务**。
- “团队”：`POST /v1/opportunities` 提交业务内容（标题/采购人/地区/预算/截止/品类/描述/来源链接），附件走 `POST /v1/uploads`；**永不提交联系人/电话**；服务器统一评分/团队详评。
- 私有商机详情提供“共享给团队”动作：确认后上传业务内容，`privacy` 改为 `team`，本地保留缓存；响应里的 `tenderId` 替换本地 `M-xxx` 的服务器映射，后续详评/认领都用 `tenderId`；之后才出现“生成团队详评”。首版不提供私有详评。共享后本地 `contactRef/phoneRef` sidecar 仍仅创建者本地详情可见，或由创建者主动删除；服务端无联系人。
- 私有商机的跟进状态是本地状态，不调用服务器认领/状态；共享后才进入服务器认领/状态。
- 私有商机详情 tab 只显示：团队详评（共享入口）/我的补充/本地附件/本地时间线；“招标原文/相似案例”共享后才可用，避免拿本地 id 请求服务器接口。
- 保存后自动切到对应范围（我的/团队），列表立即出现；评分完成再更新分数。
- 附件：本地文件可选；共享时上传/引用服务器可访问的链接；私有商机的附件留在本地。

### 5.4 数据删除与保留

- 用户可清空本地缓存/个人层；清除后团队报告仍可从服务器重新拉取。
- 不提供“个人层同步到另一台电脑”；换电脑不跟随（底稿已按此设计）。
- 本地审计：个人层的增删改写本地审计（动作/对象/时间，不写内容到服务器）。

---

## 6. 聊天与工具

### 6.1 聊天复用

- `ChatPanel` 使用 `useAgentSession` + Live Session Pipeline；不新造流式/历史机制。
- 会话是平台会话：Shell 的会话历史可见；雷达不自己维护“对话历史”。
- 输入框自建（custom surface 平台不注入 composer），参考标书写作的 `bid-chat.tsx` / `standard-chat-bid.tsx`。

### 6.2 上下文包（context-pack）

不把整个列表塞进提示词。surface 给聊天一份结构化上下文：

```jsonc
{
  "scope": "team",                // 聊天默认团队；mine 仅在显式打开私有开关后进入
  "filters": { "category": "直饮水" },
  "visibleTenderIds": ["T-001", "T-002"],   // 当前筛选后的团队标；默认排除私有商机
  "selectedTenderId": "T-001",
  "teamAnalysisVersion": 2,
  "includePersonal": false,       // 默认 false；公网模型下必须显式打开
  "includePrivateTenders": false,  // 默认 false；我的商机不进对话
  "personalOverlaySummary": null  // 仅 includePersonal=true 时才有值
}
```

- 聊天通过工具查详情/分析/新闻/知识；回答带出处。
- 聊天**不重新打分**；它解释服务器分数，收集反馈；个性化判断写到本地补充。
- 私有商机默认不进 context-pack，也不在“团队商机”聊天计数/答案里；用户显式打开聊天头部的“我的商机”图标后才带 ID/标题/摘要，且仍受 §6.4 模型出网策略约束。私有快评默认本地规则；同一开关控制私有商机是否允许模型调用。

### 6.3 工具分级

| 工具 | 类型 | 授权 |
| --- | --- | --- |
| `tender.search` / `tender.get` / `analysis.get` / `news.list` / `sources.health` | 读 | 自动允许 |
| `knowledge.search` | 读 | 自动允许（SparkiiRAG 权限） |
| `personal.notes.get` | 本地读 | 自动允许；**结果会进入模型上下文，受 §6.4 开关约束** |
| `tender.generate_analysis` | 贵（服务器任务） | 确认卡：时间/是否复用缓存/预计成本；幂等；取消走服务器端点 |
| `tender.claim` / `tender.status` / `tender.feedback` | 共享写 | 确认卡；服务器审计；**仅共享/团队商机**，私有商机不走这三个工具 |
| `personal.manual.update` / `personal.followup` | 本地写 | P-TR1；私有商机的加入跟进/本地状态/备注；确认后写本地，零服务器请求 |
| `bid.create_project` | 外部动作 | 确认卡；依赖 P-TR2；**私有商机必须共享后才可用**；按钮/聊天两条路径都要拦截 |
| `personal.notes.save` | 本地写 | **只允许用户点击/确认后写**；模型只能生成候选，不自动落盘；本地审计 |

- 不做自动认领、自动改状态、自动提交、自动发消息。
- 聊天发起的共享写必须显示确认卡；用户点击后才执行。
- **写动作必须带 `targetTenderId`**：工具/action descriptor 记录动作目标，派发时按目标校验，不信 UI 当前选中；`bid.create_project` 目标 `privacy!=team` 时工具桥 fail closed + 审计，模型不能把目标换成私有商机。
- 工具失败回显可读原因（如额度、权限、服务不可达），不把内部阶段名抛给用户。

### 6.4 四通道出网矩阵（个人内容）

| 数据 | 雷达服务 | 模型端点 | 本地磁盘 | 日志/审计 |
| --- | --- | --- | --- | --- |
| 团队标讯/团队详评 | 是 | 是 | 缓存 | 服务器审计（动作/ID） |
| 私有商机（我的） | **否** | 仅显式开关（内网模型也不免开关） | 是（DPAPI 联系人） | 本地审计（动作/ID） |
| 个人 overlay/批注 | **否** | 仅显式开关（内网模型也不免开关） | 是 | 本地审计（动作/ID，不写内容） |
| 公告公开联系方式 | 是（标讯事实） | 是（随招标正文） | 缓存 | 服务器审计（动作/ID） |
| 销售录入联系人/电话 | **否** | **否** | 是（DPAPI） | 不写内容 |
| 聊天上下文包 | 否（卡在本地/模型） | 受开关 | 是 | 会话审计（不含内容） |

- **开关关闭后的历史隔离**：关闭“我的商机/我的补充”开关时，客户端必须开新模型上下文或过滤历史；不得把已含私有内容的对话继续发给模型。UI 可保留本地展示，但请求层必须过滤；契约测试断言关闭后模型请求不含私有消息。

- 默认：公网模型只发团队详评；私有商机/个人补充默认不进 context-pack、不进模型；用户显式打开开关后才发。
- 私有化 + 内网模型：打开开关后可以允许“团队详评 + 我的补充”一起用；但雷达服务端仍收不到个人补充。
- “不触网”只适用于本地磁盘读取；工具结果一旦进入模型上下文，就是模型请求。不要把二者混为一谈。
- “数据不出客户网络”是条件句：本地模型时不出网；使用外部模型只发送明确允许的内容。
- 聊天头部有两个开关：用户图标（“我的商机”，`privateModelAllowed`）和锁图标（“我的补充”，`personalContext`）；不用设置页长说明，不写解释性长句。
- M0/M1 同时做雷达服务请求与模型请求的契约测试/网络日志断言。

---

## 7. 手动录入

- 字段：商机名称（必填）、采购人/公司、联系人、电话、地区、预算、截止、品类、来源链接、需求描述、附件。
- 可见性：我的（默认）/ 团队。
- 我的：本地保存；**只有本地快评 + 本地补充，不生成“我的详评”**；不提交服务器；列表切到“我的”。
- 我的详情提供“共享给团队”：确认后上传业务内容，改为团队；之后才可生成团队详评。
- 团队：提交服务器；服务器统一评分/团队详评；**联系人/电话永不提交**；列表切到“团队”。
- “粘贴公告自动识别”：默认只做本地解析；用户显式点击“用模型识别”且“我的商机”开关打开后才走模型；联系人/电话不参与抽取；结果填入表单，用户核对后保存；不自动提交。
- 附件：`chooseDocument` / `readDocumentBytes` 读取本地文件；共享时走 `POST /v1/uploads`；私有留在本地。

---

## 8. 跨智能体衔接（标书写作）

- **首版依赖 P-TR2**：通用 `openAgentWithContext(agentId, context, files?)`，让雷达把商机字段/附件带入标书写作的 `createSession`。这是通用能力，不含标书/雷达业务分支。
- 如果 M0 证明 P-TR2 不可行：退回“导出简报 + 手动新建项目”，并**先与用户确认改 UI**（不能 UI 承诺“打开标书写作”但实际做不到）。
- **私有商机不直接“创建投标项目”**：先共享给团队，才出现 P-TR2 动作。否则私有正文会绕过 §6.4 矩阵进入标书写作使用的模型。契约测试要断言：私有商机点创建投标项目时，不产生跨智能体模型请求。
- 服务器端不需要为跨智能体改协议；商机字段/附件已在雷达服务/本地缓存里。

---

## 9. 安全、隐私与审计

### 9.1 信任边界

- 雷达服务：客户内网（私有化）或受控云；桌面只通过 HTTPS/内网 HTTP 访问。
- 桌面本地：个人层、私有商机、联系人、缓存；不属于团队共享数据。
- 模型端点：私有化时在客户内网；公网模型时个人层出网受 §6.4 策略约束。
- 招标文件/网页：不可信输入；只作为资料，不允许改变工具权限/系统指令。

### 9.2 权限与审计

- 桌面用户角色沿用平台 RBAC；雷达的“销售/管理者/管理员”映射到平台角色，不另造账号体系。
- **角色来源待补**：当前平台 runtime subject 仍硬编码 `admin+reviewer`；M0 需由服务器租户角色或本地设置下发“销售/管理员”，否则设置只读验收不可执行。
- 共享动作（认领/状态/生成详评/反馈/共享手动商机/导出）服务器审计：谁、租户、商机、动作、结果、时间。
- 本地动作（个人批注/修改/私有商机/本地缓存）本地审计：动作/对象/时间；内容不写服务器。
- 聊天会话沿用平台审计/JSONL；个人层内容不进入服务器请求与服务器日志。
- 导出：用户主动点击；**私有商机/个人层导出只走本地审计，不产生服务器请求**；团队详评导出走 `POST /v1/analyses/{id}/export`，服务器审计；**没有 analysis id（未生成团队详评）时不得调用导出端点**；首版点击即授权，不二次审批（审批仅合同/合规场景另配）；首版导出不含个人批注。

### 9.3 审批边界

- P-TR1 本地数据：主进程受控 store（受保护根豁免 + 准入 + 审计 + 失败关闭），**不是 Task Grant 的“工作区自动 ALLOW”**。renderer 用户点击写和模型工具写分开授权；模型工具不能直接落盘。
- 共享写：用户点击按钮 = 对该动作的授权；聊天发起的共享写显示确认卡；服务器执行 + 审计。
- 不自动认领、不自动改状态、不自动提交、不自动发消息。
- 不引入“模型判断安全级别→自动审批”；模型不可信。

### 9.4 个人内容不出网的可验证条件

- 契约测试/网络日志：打开/刷新/认领/生成详评/反馈等请求的 body/header 不含个人 overlay、联系人或私有商机正文。
- **模型请求也要断言**：公网模型默认不发送私有商机/个人补充；打开开关后才发送；设置项有可见状态。
- 私有商机默认不进聊天上下文、不进模型请求；打开“我的商机”开关后才允许；私有快评默认本地规则，不调用模型。
- 私有商机共享只调用共享接口，不把私有正文发给雷达服务。
- 销售录入的联系人/电话永不进入模型请求或雷达服务请求。
- 这些条件列入 M0/M1 验收；不通过不发布。

---

## 10. 性能与可靠性

| 场景 | 目标 | 做法 |
| --- | --- | --- |
| 列表首屏 | < 500ms（缓存命中） | 本地缓存先出，后台增量刷新 |
| 详情 | < 1s（缓存） | 缓存 + 服务器摘要；报告按需 |
| 聊天 | 流式首字 < 2s | 复用 Live Session Pipeline |
| 生成详评 | 进度可见，< 3 分钟 | 服务器任务 + 轮询/SSE；可离开页面 |
| 大量商机 | 不卡 | 列表虚拟化（>200 条）；分页/增量 |
| 离线 | 可读缓存 | 缓存 + 禁用共享写；来源健康提示 |
| 服务失败 | 可恢复 | 退避重试；401/403/409/429 可读错误 |

- 缓存带 `fetchedAt`/服务器 `updatedAt`；更正/新版本使缓存失效。
- 请求可取消；切商机/切范围丢弃旧响应（generation/abort），避免串数据。
- 不阻塞列表等待详评；生成状态与列表分离。

---

## 11. 平台改动登记（通用、非业务特判）

| 编号 | 改动 | 为什么需要 | 影响面 / 回归 |
| --- | --- | --- | --- |
| **P-TR1** | 通用“智能体本地数据目录”：`agentDataRead/Write/List/Delete`，`data/agent-data/<agentId>/<principalId>`；主进程受控 store（受保护根豁免 + 准入 + 审计 + 失败关闭）；联系人文案 DPAPI | 个人层/私有商机/缓存需要跨聊天会话存在；现有 workspace IPC 按 sessionId 解析；`dataDir` 是受保护根，不能当 workspace 自动 ALLOW | **不是纯新增**：要接入受保护根豁免/授权分支/审计；新增路径/越界/符号链接/DPAPI/清理测试；现有 memory/skills 目录不受影响 |
| **P-TR2** | 通用“带上下文打开智能体”IPC：`openAgentWithContext(agentId, context, files?)` | 首版“创建投标项目 → 打开标书写作”依赖它；否则 UI 承诺做不到 | 纯新增；不影响现有 agent；不写业务分支；M0 验证；失败需用户确认改 UI |
| **P-TR3** | 通用外部服务连接器：**main 侧 HTTP 请求 IPC**（普通/流式 SSE、取消、重试、超时）+ 配置/凭据注入（服务地址、令牌、租户）；令牌 OS 加密、不进日志 | 雷达服务需要配置/鉴权；renderer 不能持有令牌，也不能绕过 CORS/沙箱 | 新增通用请求 IPC/凭据；现有 provider/RAG 不受影响；权限/日志脱敏/取消/重试测试 |
| **P-TR4**（可选） | 桌面通知（高分新标/详评完成） | 后续体验；首版可只用应用内角标 | 纯新增；无现有行为变化 |
| **P-TR5** | 通用“外部服务工具桥”：connector 工具注册、main 读分发、写 proposal/action descriptor（含 `targetTenderId`）、凭据注入、审计、契约测试 | `tool-registry.ts` 是静态白名单，agent pack 不能注册 `tender.*`；未知工具 fail closed；私有目标必须在派发前拒绝 | 新增通用工具桥；M0 先做 1 读 + 1 贵 + 1 共享写；增加“目标伪造/私有目标”fail closed 用例；现有 agent 零行为变化 |

约束：

- 所有改动不得出现 `if (agentId === 'tender-radar')` 进入平台核心。
- **P-TR1/P-TR3/P-TR5 是首版阻塞项**，各自 spike + 评审；P-TR2 是“创建投标项目”的阻塞项；P-TR4 不阻塞首版。
- 如果平台已有等价通用能力，优先复用并在本文更新登记。
- 工具桥落地前，manifest 不得声明 `tender.*` / `bid.create_project`。
- 来源/新闻源的新增、启停、编辑由服务器管理台完成；桌面设置只做健康/测试/预算/评分校准触发，不提供增删表单。
- 评分权重 M1 只读；编辑放 M2/服务器管理台；桌面只显示版本和“重新校准”触发。

---

## 12. 测试与验收

### 12.1 测试分层

- **单元/组件**：scope/filter/table、详情 tabs、个人 overlay、版本不一致、手动表单、context-pack、错误映射。
- **契约**：用 mock 雷达服务覆盖列表/详情/分析任务/状态/认领/反馈/新闻/来源健康/错误码/幂等；断言个人内容不进雷达服务请求；**模型请求**断言私有商机/overlay/联系人默认不出现。
- **工具桥**：registry 注册、main 读分发、写 proposal/action descriptor、凭据注入、审计、取消、失败关闭。
- **Surface + 真 Shell**：在真实 Desktop 壳层里打开雷达，验证不吃 Shell 导航、容器自适应、聊天/本地层、会话历史、设置 RBAC。
- **E2E（Playwright）**：打开 → 列表 → 详情 → 生成/取消 → 个人批注 → 反馈 → 导出/创建投标项目 → 手动商机（我的/共享）→ 设置 → 聊天工具/确认卡 → 离线/错误；恶意招标正文不能绕过确认卡；私有商机不能直接创建投标项目。
- **回归**：general / contract-review / knowledge-qa / procurement-review / bid-writing 全量测试不降。
- **性能**：1440/1366/1024 容器宽度下列表/详情/聊天；长列表虚拟化；无控制台错误。

### 12.2 M1 验收标准

1. 智能体包可注册；在真实 Shell 内打开，不重复左侧智能体/项目/会话导航。
2. 列表/范围（全部/团队/我的）/筛选/排序/详情/团队详评/个人层/手动商机/认领/状态/反馈/导出/创建投标项目可用。
3. 团队详评只读、按“标 + 版本”共享；个人 overlay 跨会话持久，版本不一致有提示。
4. 聊天能查列表/详情/报告/新闻；写动作有确认卡；不重新打分。
5. 个人 overlay、私有商机、联系人不进入雷达服务请求/服务器日志；公网模型默认不接收个人内容；契约/网络日志（雷达+模型）验证；**私有快评、私有详情问答、私有导出在默认开关下零模型/零服务端请求**。
6. 离线/来源失败/额度/权限/分析失败/取消都有可读状态，不阻塞主列表。
7. 共享动作有服务器审计；本地动作有本地审计；团队详评导出走 `POST /v1/analyses/{id}/export` 并留服务器审计，**没有 analysis id 不出请求**，私有导出只走本地审计；导出不含个人批注。
8. 1440/1366/1024 容器宽度无布局破损；现有智能体回归全绿。
9. 平台改动 P-TR1/P-TR3/P-TR5 通过权限/路径/工具桥/审计测试（含写动作 `targetTenderId` 与私有目标 fail closed）；P-TR2 通过跨智能体验证；无业务特判。
10. M0 出口锁定的数值目标达标（见 §13 M0）。
11. 设置-预算页的预算/已用/剩余/重置、每日 tokens、每条标成本、缓存命中率、自动档使用量均来自 `GET /v1/usage`；额度用尽提示里保留“快评还能用”。
12. 设置页角色来自 `GET /v1/me`（或令牌 claims），销售只读/管理员写按角色生效；自动档开关为管理员写操作；不依赖硬编码 `admin+reviewer`。

---

## 13. 阶段与 M0

### M0 · 客户端 spike + 数据/评分校准（1–2 周）

1. API schema/错误码冻结：OpenAPI/JSON Schema + 错误码枚举；mock 契约测试先跑通。
2. 真实 Shell 容器宽度：1440/1366/1024；surface 不重复导航；聊天收起/浮层；表格列降级；**额外验证 `custom + projectScoped:false`**（现有包无先例）；通过=无横向滚动/无重叠/列降级符合预期。
3. P-TR1 本地数据目录：受保护根豁免、跨会话持久、路径准入、审计、失败关闭、联系人文案 DPAPI；通过=跨会话持久、越界/符号链接/DPAPI/清理测试全绿。
4. P-TR3 main 侧 HTTP：mock/真实雷达服务、令牌存储/注入、幂等/重试/取消/错误映射、SSE；通过=SSE 断线重连、取消后服务端确认、令牌不出 renderer。
5. **P-TR5 工具桥**：1 读 + 1 贵 + 1 共享写；通过=registry/main 分发/action descriptor（含 `targetTenderId`）/审计/未知工具 fail closed 用例全绿；**目标伪造/私有目标拒绝**用例全绿。
6. 鉴权：用户级令牌换取、租户隔离、伪造用户头测试；不能只靠 `X-User`。
7. 出网：雷达服务 + 模型两条通道的契约/网络断言；公私模型开关；提示注入 E2E；**通过=恶意正文不能改变工具权限/审核门/绕过确认卡**；私有商机默认不进“团队商机”聊天计数/答案/context-pack，打开“我的商机”开关后才允许；私有商机创建投标项目不产生跨模型请求（**按钮/聊天/工具三条路径都拦截，工具按 targetTenderId 校验**）；**两开关均关闭（默认）时私有快评/私有详情问答零模型请求；打开后按 §6.4**；**粘贴公告自动识别默认零模型请求；显式“用模型识别”且开关打开后才发模型**；私有导出零服务端请求；关闭开关后模型请求不含私有历史。
8. 手动商机：我的（快评+本地补充，无详评）/团队（共享后团队详评）两条链路；共享动作/`tenderId` 映射；私有内容不提交；私有 tab 只显示团队/我的补充/本地附件/本地时间线。
9. 跨智能体：P-TR2 是否可做；失败则记录并回用户确认改 UI。
10. 设置 RBAC：角色来自 `GET /v1/me`/令牌 claims（服务器租户角色），不依赖硬编码 `admin+reviewer`；销售只读（截图/测试）、管理员可写；管理 API/审计；拿不到角色则 M0 阻塞。
11. 性能：长列表、缓存、断网、服务失败。
12. 回归：现有智能体测试。

**出口：** 可行性结论 + 工作量估算 + 风险清单 + **M0 数值目标**（强匹配准确率、漏报率、token/成本、缓存命中率、延迟；自动档 10 条/8:00 由服务器 M0 判定，客户端不判定）；证据用客户端网络日志 + 服务器 schema/日志扫描，双方在同一份验收记录签字；不通过先修方案，不进入 M1。

### M1 · 雷达首版（建议 6–8 周，M0 后重估；含团队详评与个人层）

- 列表/范围/筛选/排序/详情/团队详评/个人本地层/手动商机/认领/状态/反馈/导出简报/创建投标项目/成本面板（只读；自动档开关为管理员写）/右侧聊天。
- P-TR1/P-TR3/P-TR5 平台能力；P-TR2 跨智能体；私有化基础部署。
- 服务器：2 个来源、快评、**按需团队详评（自动档默认关闭）**、缓存、来源健康、新闻（按服务器任务书）。
- 出口：10 个左右销售每天用；团队详评可复用；个人内容不出网；成本可控。

### M2 · 跟进闭环与协作（建议 4–6 周）

- 提醒/转移负责人；更正跟踪（提醒/工作流；服务器 M1 已做更正关联）；中标关联/回填在 M2（M1 只存结果标）；评分标准升级与 A/B 校准；团队看板/成本策略；私有化运维加固。

### M3 · 通知、竞争分析与产品化（建议 4–6 周）

- 晨间摘要/桌面通知/企业微信（可选）；竞争分析；来源扩展；第二客户复制评估。

---

## 14. 风险与待确认

| 风险/待确认 | 影响 | 处理 |
| --- | --- | --- |
| 雷达服务用户级令牌/桌面账号映射未定 | 鉴权/审计落不到人 | M0 必须验证；**不能用 X-User 冒充**；失败则审计只到租户并登记未完成 |
| P-TR5 工具桥未落地 | 聊天工具无法注册；manifest fail closed | M0 阻塞；桥落地前 manifest 不放 `tender.*`；先做 1 读+1 贵+1 共享写 |
| P-TR1 本地数据目录在受保护根、需跨会话 | 授权/回归 | 受控 store/trusted branch；不是 workspace 自动 ALLOW；M0 spike |
| P-TR3 main 侧 HTTP/凭据 | renderer 令牌/CORS/SSE | M0 spike；main 请求 IPC + 凭据注入 + 取消/重试 |
| 跨智能体 P-TR2 | 创建投标项目 UI | 首版依赖；M0 验证；失败需用户确认改 UI |
| 个人补充/私有商机进入公网模型 | 隐私边界争议 | §6.4 四通道矩阵 + 开关 + 雷达/模型双通道测试 |
| 服务器 RAG 服务账号/租户权限未知 | 团队详评无法用公司知识 | 服务器 M0；失败则详评降级并标注“未用公司知识” |
| 真实 Shell 宽度/结构与原型不同 | 布局破损 | 按容器自适应；M0 在真壳层验证；原型 240/1440 只是参考 |
| 雷达服务 API 契约未冻结 | 客户端返工 | 以服务器任务书为契约；客户端 mock 先行；冻结后再联调 |
| 招标 API/产品卡/校准样本未到位 | M0 无法验证 | 客户提供；M0 出口卡住不进 M1 |
| 附件解析质量/OCR | 详评质量 | 服务器 M0 实测；低质量标“需人工确认” |
| 自动详评默认 | 成本/体验 | 首版默认关闭；服务器管理员开启；M0 实测 8:00 前 10 条 |
| 设置 RBAC | 权限 | 销售只读/管理员写；角色来源（服务器租户/本地设置）M0 补齐；当前 subject 硬编码 admin+reviewer |
| 桌面通知 | 体验 | P-TR4 可选，不阻塞首版 |

---

## 15. 附录

### 15.1 UI 源

- 定稿原型：[../tender-radar-uiux-draft.html](../tender-radar-uiux-draft.html)。
- 原型里的 Desktop 左栏/顶栏是**壳层模拟**；生产实现由真实 Shell 提供，surface 不重复。
- 原型里的 1440/1366/1024 是参考宽度；生产用容器宽度自适应。
- 范围叫“全部 / 团队 / 我的”；界面只留事实与动作，不写解释性句子。
- 原型演示 4 个来源；M1 实际只接 2 个来源，以服务器配置为准。

### 15.2 已核对 vs 待验证

| 事实 | 状态 |
| --- | --- |
| custom surface / `AgentSurfaceProps` | 已核对（`apps/desktop/src/surface/contract.ts`） |
| workspace 文件 IPC 存在且按 sessionId 解析 | 已核对（`ipc.ts` + `security/workspace-file-service.ts`） |
| createSession / relocateWorkspace / renderDiagram / compileDocx 存在 | 已核对（`ipc.ts`） |
| `useAgentSession` 存在 | 已核对（`apps/desktop/src/surface/use-agent-session.ts`） |
| SparkiiRAG 预加载 API 存在 | 已核对（`electron/preload/api.ts`） |
| 通用 agent 数据 IPC | **不存在**；现有 `data/agents/<id>/skills`、`data/memory/agents` 不适合；待新增 P-TR1 |
| 带上下文打开智能体 | **待验证/首版依赖 P-TR2** |
| 外部服务 main 侧 HTTP/凭据 | **不存在通用 HTTP IPC**；待新增 P-TR3 |
| 工具注册 | **静态白名单**；agent pack 不能自注册；待新增 P-TR5 |
| 雷达服务用户级令牌映射 | **待服务器/客户端 spike** |
| 真实 Shell 容器宽度 | **待真壳层实测** |
| 雷达服务 API 契约 | **待服务器任务书评估后冻结** |

### 15.3 参考

- 产品方案：`docs/superpowers/specs/2026-11-27-tender-radar-agent-proposal.md`
- 服务器任务书：`docs/superpowers/plans/2026-11-27-tender-radar-server-goals-handoff.md`
- 标书写作设计（custom surface / 聊天 / 工作区参考）：`docs/superpowers/specs/2026-11-17-bid-writing-agent-design.md`
- 审批边界：`docs/superpowers/specs/2026-10-21-agent-approval-boundary-design.md`
- Live Session Pipeline：`docs/superpowers/specs/2026-09-05-live-session-pipeline-design.md`
- 路线图缺口：`docs/roadmap/2026-09-22-agent-roadmap.md`
- UI：`DESIGN.md` / `PRODUCT.md`