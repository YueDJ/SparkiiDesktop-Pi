# 招标雷达 · 资讯（news）与 CRM-A Desktop P2 实施规格（PR-1 P2-News / PR-2 P2-CRM-A）

- 状态：**实施规格 v1.3（docs-only PR，只新增本文件；不写业务代码/测试/配置）**。v1.3 按只读架构评审（13 条 BLOCK + 9 条非阻塞建议）逐条修订：契约引用统一为平台 **`contract-p2.md` v1.2 终稿**（v1.0 已合入；v1.1 加字段/参数见平台 PR #93/`p2-contract-v11` head `760eef41a`；v1.2 措辞定稿 `p2-contract-v12` head `63c834190`——`manual` 主文案「管理员归档」+ 别名「手动归档」、`ACCOUNT_CONFLICT` 不带 `current`；§9.7 验收编号 1–28；均已按最新 head 核对文本），吸收 §10 全部 28 条 delta，并移除对 draft4 的实施依赖（draft4 仅历史）。下一个 worker 只读本文件 + `C2` + `Draft` + `P1` 即可开工并验收。
- 基线：Desktop `main@2e195a89`（含 `desktop-draft.md @064844dc`、P1 `desktop-design.md` 与 P1-0..P1-7 全部实现/测试；本规格 PR 为 docs-only）。**行号基准**：本文件引用的 Desktop 代码/测试行号基于 `2e195a89`（评审时 `origin/main` 已前进到 `3516c43c`，行号有少量漂移）；实现前按符号名用 `git ls-files` + `grep -n` 复核行号，以符号为准。
- 引用约定：
  - `C2 §X` = 平台 **`SparkiiRAG/docs/design/radar-crm/contract-p2.md` v1.2 终稿**（v1.0 合入 SparkiiRAG main `93c3260c` 起/PR #92；v1.1 增量 PR #93 head `760eef41a`；v1.2 措辞定稿 `p2-contract-v12` head `63c834190`；v1.1/v1.2 文本已按 head 核对；本仓库不可直接读到，按版本+节号引用）。
  - `Draft §X` = Desktop `docs/design/radar-crm/desktop-draft.md`（owner 2026-12-25 裁决 + 原 draft4 对齐稿；与 `C2` 冲突处以 `C2` 终稿为准，差异逐条见 §6.3/§6.4）。
  - `P1 §X` = Desktop `docs/design/radar-lifecycle-p1/desktop-design.md`（P1 唯一口径）。
  - `draft4` = 平台 `contract-draft.md` draft4，**仅历史评审痕迹，已被 `C2` 取代，不再作为实施依据**（本文件不再按 draft4 写任何形状）。
  - 路径相对仓库根；行号只作定位提示，实现时以符号名为准。
- 口径优先级：**owner 裁决（`Draft §E.2` Q1/Q2/Q3 + `C2 §0`） > `C2` v1.2 终稿 > `Draft` 其它章节 > 本文件**。本文件不新增/不改写已定口径，不增加 P3 内容或占位；`Draft` 与 `C2` 的落差全部在 §6.3/§6.4 回报并按终稿执行。
- 硬约束：不写密钥/token/真实账号口令；不改 P1 既有设计文档；**不许自行 merge/rebase 到 main**（PR 可合了只回报链接/head/CI）；本规格 PR 不改任何代码/测试/配置。

---

## 0. 拆包与执行顺序（PR-1 → PR-2）

### 0.1 两包与共享底座的归属

| 包 | 分支/PR | 范围（只此） | 依赖 |
|---|---|---|---|
| **共享底座 + PR-1 P2-News** | 1 个 docs+code PR（下称 **PR-1**） | ① 共享底座（见 §1，全部内容放 PR-1，PR-2 只消费不再改同一批文件）；② P2-News 全部实现、文案、测试（§2） | 依赖 `C2 §2/§3` 的 news/能力位契约（已冻结） |
| **PR-2 P2-CRM-A** | 另 1 个 PR，从**含 PR-1 的 main** 切出（PR-1 合入后再开；禁止与 PR-1 并行改同一文件） | 机会列表/详情/阶段/结果回填/放弃归档、客户列表/详情只读（含别名只读）、联系人新增/编辑且挂 account（入口仅在客户详情页，机会详情联系人区只读，B9）、机会详情页时间线（独立端点读取）、机会详情导入标书 `opportunityId`（§3）；P2 写后处理/缓存回填（B3/B4/B5，`finalizeOpportunityWrite`/`applyOpportunityWriteResponse`/`applyOpportunityConflictCurrent`，§1.2①） | PR-1 已合入的 §1 共享底座 + `C2 §3–§8` 已冻结 |

理由（避免并行冲突）：两包都要改 `packages/connectors/src/tender-radar/types.ts`、`normalize.ts`、`client.ts`、`mock.ts`、`apps/desktop/electron/main/external-service.ts`、`external-service-registration.ts`、`radar-capability-probe.ts`、`surface/api-client.ts`、`surface/model.ts`，以及 `apps/desktop/test/tender-radar-p1-1b-p1-3-ui.test.tsx` 等既有测试。这些文件在 PR-1 一次性扩展并冻结，PR-2 只追加 CRM 部分；同一文件在同一时间只允许一个 PR 改。

**共享底座清单（PR-1 交付、PR-2 消费）**：

1. 能力位 additive `newsPaging`/`crm`（connector 类型/解析 → 主进程 probe → `radar.capabilities.get` → 渲染层 `capability-gates.ts` 两个新门控位）（§1.1）。
2. 错误信封 additive（**PR-1 共享底座必须完整落到以下符号**，见 §1.2/B13）：新错误码 `STAGE_TRANSITION_INVALID`(409)/`PAUSED_REQUIRES_FOLLOWING`(422)/`ACCOUNT_CONFLICT`(409)；四类 `error.current`（机会 18 键 / tender P1 13 键 + additive / 账户 / 联系人）与 `error.allowedNextStages`；`TenderRadarError` 新字段与分派规范化、`api-client.ts errorCode()` 签名/调用点、`ConnectorError`/`ConnectorRequestResult.error`（`preload/api-types.ts`）、`FailureCopy`/`describeFailure`/`describeError` 的透传与结构测试。
3. 主进程 rendererAction 写白名单/`exactKeys`/`If-Match` 格式校验/`Idempotency-Key` 校验/P2 冲突合并 helper 的**扩展点**（PR-1 落公共类型、query/header 校验扩展点与错误信封结构测试，并冻结 B4/B5 接口签名；具体 CRM action 白名单、`finalizeOpportunityWrite` 与缓存回填方法在 PR-2 实现，§1.3/§1.2①）
4. 账号桶 `newsRead` additive 及所有桶重写保留路径（§1.4，属 P2-News 存储，PR-1 必须完成）。
5. 归档原因两层（B6）：**tender 层** `normalizeTenderShape`/`conflict.ts`/`radar-lifecycle-service.ts` 维持 P1 两值白名单（`deadline_passed|manual`，现状已是两值，不扩三值）；**机会层**新增独立 `OpportunityArchiveReason` 三值（`manual_abandoned|admin|deadline_passed`，旧 `manual` 归一 `admin`）与 `opportunityArchiveReasonLabel`/`tenderArchiveReasonLabel` 两个展示 helper（PR-1 落共享类型/helper，PR-2 消费）；tender additive 字段透传（`opportunityId/stage/paused`；详情另 `allowedNextStages/adminRollbackStages/accountId/accountMatch/creditCodeMissing`）（`C2 §5.8/§6.1.2`；PR-1 先落，PR-2 直接用）（§1.5）

### 0.2 PR 提交纪律

- 每包开工前先跑一次基线：`pnpm typecheck && pnpm test`（或至少本包涉及测试文件与 §5.3 列出的“必须保持不红”测试）。
- PR 描述必须写清：章节结构（对应本文件 §2/§3/§4/§5 的交付项映射）、验收断言勾选（含 §5.4 终稿 §9.7 映射）、§6 冲突/delta 处置表（如实现时新发现冲突，追加到 PR 描述并回报，不改口径）。
- **不许自行 merge/rebase 到 main**；PR 可合了只回报链接/head/CI 状态。

---

## 1. 共享底座（PR-1 内含）

### 1.1 能力位 additive `newsPaging` / `crm`（`C2 §3`；`Draft §0.5/§A.2/§E.4#1`）

**类型与解析（`packages/connectors/src/tender-radar/types.ts`）**：

- `RadarCapabilities` 追加**可选** additive 布尔：`newsPaging?: boolean; crm?: boolean`（四个 P1 位保持必填不变）。
- `resolveCapabilities` / `normalizeCapabilities`：只有当服务端 `capabilities` 对象**显式带该键**（`Object.prototype.hasOwnProperty`）时才写入对应布尔（`=== true`）；服务端只回四布尔时输出的对象**只有这四个键**。
- 门控消费方一律写 `enabled.newsPaging === true` / `enabled.crm === true`；`undefined` 即 false（缺省 false/legacy）。**缺省 false 由消费方解释，不由解析器补键**。
- 终稿 `C2 §3` 新端点 6 键恒出现（true/false）；旧服务端只回 P1 4 键 → 新桌面把缺的 `newsPaging`/`crm` 视为 false。解析器以上述 additive 规则兼容新旧两端。
- 必须保持不红的既有断言（实现后原样跑绿，不改期望）：`radar-p1-0-transport-chain.test.ts:434/453/457`、`radar-p1-1a-lifecycle-capabilities-attachments.test.ts:323/336/367/444/449/480` 对四布尔对象做 `toEqual`。若实现者改成“无条件补两个 false 键”，这些测试会红——本规格明确不接受。
- 旧服务端无 `capabilities` → `legacy:true` + `enabled` 仍四键全 false（P1 行为不变）；`capabilities:{}` → ready 且六位按 `=== true` 均为 false（无新增键，消费方仍 false）。
- 两位互相独立（`newsPaging=true` 不代表 `crm=true`，反之亦然；`C2 §3`）。顶层数组防御：`normalizeNewsPage` 保留并强化（见 §2.2），**不得作为能力判定依据**。

**主进程（`apps/desktop/electron/main/radar-capability-probe.ts`、`tender-radar-local-actions.ts`）**：

- probe 持久化/快照原样保留新键（随 `capabilities`/`enabled` 透传）；`ALL_FALSE` 与 `radar.capabilities.get` 的兜底对象**保持四键**（不得加新键，保证 P1 `toEqual` 与 legacy 快照不变）。
- probe 增加两个只读判定：`newsPagingEnabled(accountKey)`、`crmEnabled(accountKey)`：仅 `state==='ready'` 且 `enabled.<bit> === true` 返回 true；legacy/unknown/unconfirmed/未探测一律 false。
- 切换账号/登出清理沿用 P1 `clear(accountKey?)`（新键随快照一起清，不新增清理路径）。

**渲染层（`apps/desktop/agents/tender-radar/surface/capability-gates.ts`、`index.tsx`）**：

- `RadarCapabilitySnapshotLike.enabled` 追加可选 `newsPaging?: boolean; crm?: boolean`；`RadarCapabilityGates` 追加必有的 `newsPaging: boolean; crm: boolean`（`NONE`/legacy/unknown 分支都返回 false）。
- `radarCapabilityGates` 在 ready 分支按 `enabled.newsPaging === true` / `enabled.crm === true` 计算；既有 P1 字段计算不变（既有测试用 `toMatchObject`，新增键不红）。
- `index.tsx` 新增 `newsPagingEnabled`/`crmEnabled`（来自同一 `capabilityGates`，单一真相）：`crmEnabled` 决定整块 P2 CRM 导航/默认页/请求（§3.3）；`newsPagingEnabled` 决定资讯参数化分支/详情/kind 过滤/未读 badge（§2.3）。
- 能力快照约束：`capability_unknown`（首次 `/v1/me` 未回/失败）时两位均 false，不显示 P2 导航、不发参数化 news 请求；已确认过则沿用上次快照（P1 §3.7）。

### 1.2 错误信封 additive：新码、四类 `current`、`allowedNextStages`（`C2 §7`）

**新错误码（`packages/connectors/src/tender-radar/types.ts`、`client.ts`、`apps/desktop/agents/tender-radar/surface/api-client.ts`）**：

- 追加 `TenderRadarErrorCode`：
  - `'STAGE_TRANSITION_INVALID'`（409，`message` 口径 `stage transition is not allowed`；`C2 §7.3`）
  - `'PAUSED_REQUIRES_FOLLOWING'`（422，`paused is only allowed when stage is following`）
  - `'ACCOUNT_CONFLICT'`（409，`account name or credit code already exists` / `account still has contacts`；D13）
- `client.ts` `ERROR_CODES` 加入三码；`mappedError` 以信封 `error.code` 为准（已知码原样保留）；无信封码兜底映射不变（409→`CONFLICT`、422→`VALIDATION_ERROR`）。
- `api-client.ts`：`NEW_RADAR_CODES` 增三码（**`ACCOUNT_CONFLICT` 不得被压成 `CONFLICT`**）；`CODE_COPY` 增：
  - `STAGE_TRANSITION_INVALID: '服务端不允许这次阶段变更，没有提交。'`
  - `PAUSED_REQUIRES_FOLLOWING: '已暂停仅适用于跟进阶段，没有提交。'`
  - `ACCOUNT_CONFLICT: '客户名称、信用代码或别名已被占用，或该客户仍有关联联系人，没有提交。'`
  - `describeFailure`：三码均 `retryable:false`，保留 `code`/`status`/`opportunityCurrent`/`allowedNextStages`/`accountCurrent`/`contactCurrent`。
- 既有 P1 码/文案/优先级不变（`REVISION_CONFLICT`/`TENDER_ARCHIVED`/`TENDER_DELETED`/`PRECONDITION_REQUIRED`/`IDEMPOTENCY_CONFLICT`/`FORBIDDEN`/`VALIDATION_ERROR`/`NOT_FOUND`/`CONFLICT`）。`C2 §7.3`：P2 新语义不得使用 `CONFLICT`。

**四类 `error.current`（`C2 §7.2`，键集固定、可空键恒出现为 `null`、可空值不编造）**：

1. **机会端点**（`/v1/opportunities/:id/*`，`REVISION_CONFLICT`/`TENDER_ARCHIVED`/`TENDER_DELETED` 必带；`STAGE_TRANSITION_INVALID` 必带；428 可带；422 不带）18 键：
   `{ id, opportunityId, tenderId, revision, archiveState, archivedAt, archiveReason, stage, paused, status, ownerId, ownerName, accountId, accountMatch, creditCodeMissing, allowedNextStages, adminRollbackStages, updatedAt }`
   - `id === opportunityId`；可空键 `archivedAt/archiveReason/ownerId/ownerName/accountId/accountMatch` 恒出现（空值 `null`）；`stage/paused/status` 恒有值；`allowedNextStages/adminRollbackStages` 只在 6 值枚举内去重保留。
   - `STAGE_TRANSITION_INVALID` 回包**另在 `error` 内、与 `current` 同级**带 `error.allowedNextStages`（数组；取当前用户/当前态允许目标；`C2 §7.2`）。
   - 新增 `OpportunityConflictCurrent` 类型 + `normalizeOpportunityConflictCurrent(raw)`：校验必需键（`id/opportunityId/revision/archiveState/stage/paused/status/updatedAt` 等）；可空键带 null；缺失必需键返回 `undefined`（不补假值）；`archiveReason` 读到旧值 `manual` 归一到 `admin`（`C2 §5.8`）；`allowedNextStages/adminRollbackStages` 过滤非法值只留 6 值枚举。
2. **tender 端点**（P1 既有 `/v1/tenders/:id/*`）：`current` 形状沿用 P1 13 键不变，**additive 可选 `stage`、`paused`、`opportunityId`**（`followUpStatus` 保留；`C2 §7.2`）。`normalizeConflictCurrent` 仅在三键存在时输出它们；既有 fixture 不含三键 → 输出仍 13 键（P1 `toEqual` 测试保持绿）。`PAUSED_REQUIRES_FOLLOWING` 只在新端点出现。
3. **账户端点**（`/v1/accounts/:id`、`PATCH`/`DELETE`、联系人创建父账户 409/428 等）：`current` = `{id, name, creditCode, revision, updatedAt}`（`AccountConflictCurrent`；nullable `creditCode` 恒出现 null；v1.1 若额外带 `creditCodeMissing` 则 additive 容错保留，不要求出现）。
4. **联系人端点**（`PATCH /v1/contacts/:id` 等）：`current` = `{id, accountId, name, revision, updatedAt}`（`ContactConflictCurrent`；**不含其余 PII 字段**）。
   账户/联系人 `current` 各自形状，不得进入 P1 `current` 也不得进入 `opportunityCurrent`（按错误来源端点/动作分派）。**`ACCOUNT_CONFLICT` 不带 `current`（`C2 §7.3` v1.2 冻结；桌面按 `message`/人话提示，不解析 current）**；422 不带 `current`。

**`TenderRadarError` additive（`types.ts`）**：

- `current?: TenderConflictCurrent`（P1 13 键 + 可选 additive 三键，形状不变）
- `opportunityCurrent?: OpportunityConflictCurrent`
- `accountCurrent?: AccountConflictCurrent`
- `contactCurrent?: ContactConflictCurrent`
- `allowedNextStages?: Stage[]`（来自 `error.allowedNextStages`，顶层；`STAGE_TRANSITION_INVALID` 必有；非法值丢弃）
- `TenderRadarError` 构造器/options additive（`types.ts:175-200`）：options 增 `opportunityCurrent?`/`accountCurrent?`/`contactCurrent?`/`allowedNextStages?`；构造时 `current` 仍只走 P1 `normalizeConflictCurrent`（13 键），其余三者各走自己的 normalizer，失败则丢弃（不把 P2 形状误存进 `current`）；`allowedNextStages` 过滤 6 值枚举去重。只读字段同名暴露。
- `client.ts` `mappedError`（约 `:208-225`）：从信封 `error` 读 `current`、机会/账户/联系人 current（按形状分派，或 additive 同名字段）、顶层 `error.allowedNextStages`（**不放进 `message`**），全部传给 `TenderRadarError` options；未知/缺失不造。
- **B13 / PR-1 共享底座（不得推迟到 PR-2）——渲染层/预加载/主进程错误链完整符号清单**：
  - `apps/desktop/agents/tender-radar/surface/api-client.ts`：
    - `ConnectorError`（现 `:17`）additive 增 `opportunityCurrent?: unknown; accountCurrent?: unknown; contactCurrent?: unknown; allowedNextStages?: string[]`（`current?: unknown` 保持）。
    - `errorCode(error, status, message, detail?)`（现 `:103`）签名改为最后一项接收对象 `{ current?, opportunityCurrent?, accountCurrent?, contactCurrent?, allowedNextStages? }`（或等价解构），**不再把 P2 四字段塞进 `current` 参数**；调用点 `:203`（`detail`）与 `:250`（`error`）全量透传五个字段；`NEW_RADAR_CODES` 含三新码；`known` 表含三新码；`TenderRadarError` 构造时传全量字段；`GATE_COPY` 不新增码。
    - `FailureCopy`（现 `:370-380`）additive 增 `opportunityCurrent?: OpportunityConflictCurrent; accountCurrent?: AccountConflictCurrent; contactCurrent?: ContactConflictCurrent; allowedNextStages?: Stage[]`；`describeFailure`（现 `:415-456`）从 `TenderRadarError` 复制这四字段（不仅 `current`）；`currentPart` 扩展为五个可选字段；`describeError` 仍只返回 `.message`（`allowedNextStages` 不进文案）。
  - `apps/desktop/electron/preload/api-types.ts`：`ConnectorRequestResult.error`（约 `:127`）additive 增 `opportunityCurrent?: unknown; accountCurrent?: unknown; contactCurrent?: unknown; allowedNextStages?: string[]`（`current?: unknown` 保持）；不加重试/密钥字段。
  - `apps/desktop/electron/main/external-service.ts`：`radarEnvelopeError`（现 `:421-436`）分派四类 current（P1 13 键→`current`；机会 18 键→`opportunityCurrent`；账户→`accountCurrent`；联系人→`contactCurrent`）并读顶层 `error.allowedNextStages`；`requestError` 调用点（现 `:943-949`）把 `envelope` 的五个字段一并展开传入（当前只传 `current`）；错误对象不带任何正文/token。
  - 结构测试（PR-1 `radar-p2-news-main.test.ts` + `tender-radar-p2-news-contract.test.ts`）：旧 P1 13 键 `current` 仍被 `normalizeConflictCurrent` 规范化且不进 `opportunityCurrent`；机会 18 键/账户/联系人 `current` 三形状 JSON 经 main→ConnectorTransport→`TenderRadarError` 后分别落在对应字段且不丢键；`allowedNextStages` 以数组字段保留且不出现在 `message`/`describeError`；`ACCOUNT_CONFLICT` 保留为自身 code 不被压成 `CONFLICT`；`ConnectorRequestResult.error` 类型可赋五字段（tsc）；`FailureCopy` 透传。

**主进程信封透传（`apps/desktop/electron/main/external-service.ts`、`electron/preload/api-types.ts`）**：

- `radarEnvelopeError`（现 `:421-436`）**不能**把 P2 `current` 一律交给 P1 `normalizeConflictCurrent`（13 键校验会把机会 18 键/账户/联系人 current 整块丢掉）。改为：先按 P1 解析；失败再依次尝试机会 18 键 / 账户 / 联系人解析，字段名分别写入 `current`（仅 P1 形状）/`opportunityCurrent`/`accountCurrent`/`contactCurrent`；`allowedNextStages` 从 `error.allowedNextStages` 透传（顶层，数组）。返回结构 additive（P1 `code/message/current/requestId` 形状不变）。
- `ConnectorRequestResult.error` 类型（`preload/api-types.ts`）additive 加 `opportunityCurrent?: unknown; accountCurrent?: unknown; contactCurrent?: unknown; allowedNextStages?: string[]`（`current?: unknown` 保持）。
- 写请求自动重试仍 0 次（P1 §3.7 N6）；`requestId` 透传不变。
- 读 403 分支：`/v1/opportunities*`（含 timeline）、`/v1/accounts*`、`/v1/contacts*`、`/v1/news*` 读 GET 403 沿用 P1 §3.5 整片权限收回（清 tender 缓存/附件索引、置 forbidden、不清登录令牌）（`C2 §7.3`/`Draft §D.2#7`）；写 403 动作级卡不动缓存；403/404 不 304。
- `/v1/news/:id`、`/v1/opportunities/:id/timeline` 不走 304 逻辑（non-sync GET 由传输层单层重试，P1 §3.7）；`/v1/opportunities`、`/v1/accounts` 列表/详情若带弱 ETag 可沿用 P1 §3.6 边界（不做本地持久缓存；机会/客户不落盘，故不实现 304 缓存复用；不把 304 当空数据）。

**P2 写后处理/冲突合并/缓存回填（B3+B4+B5；PR-2 实现，PR-1 已冻结公共 helper 语义）**

**① 主进程 P2 写后处理入口（B4，独立于 `targetTenderId` 路径门）**

- 现状证据：`external-service-registration.ts` 的 `targetMatch` 只匹配 `/v1/tenders/:id/(claim|status|analyses)`（约 `:446-451`）；其后成功回填（约 `:567-569`）与失败冲突（约 `:570-578`）都以 `targetTenderId` 为触发条件；`/v1/opportunities/:id/stage|archive`、`/v1/accounts/:id/contacts`、`/v1/contacts/:id` 路径不含 `targetTenderId`，按现状不会进入任何回填/冲突 helper。
- 新增符号（新文件 `apps/desktop/electron/main/radar-opportunity-write.ts` 或同目录模块；由 `external-service-registration.ts` 调用）：
  - `OPPORTUNITY_WRITE_ACTIONS = new Set(['opportunity.stage', 'opportunity.archive'])`。
  - `extractOpportunityId(path)`：从 `^/v1/opportunities/([^/]+)/(?:stage|archive)$` 解码并校验 `safeTargetId`（失败在 action 校验阶段返回 `INVALID_ARGS`，0 HTTP）。
  - `finalizeOpportunityWrite(rt, accountKey, opportunityId, action, result)`：在 `tenderRadarRendererAction` 取得 `result` 之后、`return result` 之前调用（约 `:565-585`）；**不受 `targetTenderId` 路径门限制**，不经过 P1 `applyRadarWriteConflict`/`applyRadarWriteBackfill`（P1 旧路径原样保留）。
    - 成功（`result.ok`）：取 `tenderId = result.data.tenderId ?? result.data.primaryTenderId`（21 键回包恒有 `tenderId`）；调用 `lifecycle.applyOpportunityWriteResponse(accountKey, tenderId, opportunityId, result.data, action)`（见 ②）。`tenderId` 缺失（契约外）→ 不写缓存、不改结果、记无敏感诊断。
    - 失败 `TENDER_DELETED`（**B3 单独删除分支，不走 patch-only**）：定位 `tenderId = result.error.opportunityCurrent?.tenderId ?? 按 opportunityId 查 `radar_tender.payload_json.opportunityId` 命中的缓存行 id`；调用既有 `lifecycle.markTenderDeleted(accountKey, tenderId, 'deleted', current?.revision, 'TENDER_DELETED')`（内部走 `deleteTenderCompletely`：同事务删 `radar_tender`/`radar_annotation_cache`/`radar_annotation_state` + 写 tombstone，再经 `performAttachmentCleanup` 清附件字节与索引并广播 `cache-changed reason='tender-removed' deleted=true`）；**不再调用 `applyOpportunityConflictCurrent`**；结果原样返回渲染层（只读卡/移除行）。`tenderId` 与缓存行都定位不到时：不改缓存，结果原样返回并记诊断。
    - 失败 `REVISION_CONFLICT`/`TENDER_ARCHIVED`/`STAGE_TRANSITION_INVALID`/带 `opportunityCurrent` 的 `PRECONDITION_REQUIRED`：定位 `tenderId = current.tenderId ?? 按 opportunityId 查缓存行`；调用 `lifecycle.applyOpportunityConflictCurrent(accountKey, current, code)`（见 ②）；**`STAGE_TRANSITION_INVALID` 同时保留 `result.error.allowedNextStages` 给渲染层**；按 `C2 §7.1`，归档检查先于 revision，`TENDER_ARCHIVED` 与 `REVISION_CONFLICT` 分别由服务端码决定，桌面不互判。
    - 失败 `PAUSED_REQUIRES_FOLLOWING`(422，无 current) / `IDEMPOTENCY_CONFLICT` / `FORBIDDEN`：不改缓存、不重试。
    - 失败 `NOT_FOUND`(404，机会不存在/软删/主公告 excluded/软删 或不可见)：**不删行、不写 tombstone、不改缓存**（P2 新接口 404 是动作级不可见；只有 `TENDER_DELETED` 才走删除分支）。
    - 冲突后自动补全详情：仅当 `tenderId` 已知且 code ∈ {REVISION_CONFLICT, TENDER_ARCHIVED, PRECONDITION_REQUIRED} 时，至多 1 次 `GET /v1/tenders/:id`（不带 If-None-Match，200 才 `upsertTenderFromDetail`；404/失败**不删除**、不改 tombstone）；用户点「刷新最新」是另 1 次独立请求（渲染层计数，不进主进程自动预算）。无 current 的 428 仍按此补全 ≤1。
  - `account.contact.create`/`contact.update`：不进任何 tender 缓存后处理（账户/联系人写不推机会/tender revision/delta，D17）；成功/失败结果仅原样透传，账户/联系人 current 由渲染层内存合并（见 ② 末）。
  - 调用顺序：校验（白名单/headers/body）→ `transport`（写 1 次 HTTP，0 自动重试）→ `finalizeOpportunityWrite` → return result。写 action 仍受 `crm` 门控（渲染层不发送；主进程不因能力位替换/伪造错误）。

**② 缓存全量回填/冲突合并（B5；SQLite 列 + payload + 附件 flags 一起同步）**

- 现状证据：`radar_tender` 的 `archive_state/archived_at/archive_reason/revision/updated_at/content_version/attachments_version` 是独立列（`tenderColumns` :445-465；`upsertTenderRaw` :470-515；`listTenders({archiveState})` 按列过滤 :595-620），`upsertTender` 接受后调 `syncAttachmentFlagsForTender`（:532/:545-563）；只 patch `payload_json` 会导致列表归档过滤/附件标志不一致。
- 在 `RadarLifecycleService` 新增两个方法，**统一构造合并后的 P1 Tender 对象再调现有 `upsertTender(accountKey, merged, source)`**（`source='write'` 成功 / `'conflict'` 冲突；`upsertTender` 自动写全部 SQLite 列、设 `detail_revision=NULL`、调 `syncAttachmentFlagsForTender`、按 `excluded.revision >= radar_tender.revision` 防旧覆盖、广播 `radar-cache-changed`），不改写 SQL 的其它路径：
  - `applyOpportunityWriteResponse(accountKey, tenderId, opportunityId, data, action)`：`data` 为 §6.2.0 21 键写回包。
  - `applyOpportunityConflictCurrent(accountKey, current, code)`：`current` 为机会 18 键 `OpportunityConflictCurrent`。
- **字段合并/映射表（“未提供”列一律保持既有值，不写 undefined/不编造）**：

| 来源字段（写回包 / current） | `radar_tender` SQLite 列 / payload 落点 | 规则 |
|---|---|---|
| `revision`（两者恒有） | `revision` 列 + payload `revision` | 直接写；写入前不替换服务端值；本地 revision 更高时被 `upsertTender` 的 WHERE 子句拒绝 |
| （P2 非详情写） | `detail_revision` 列 | 恒 `NULL`（`source='write'/'conflict'` 由 `upsertTender` 置空） |
| `archiveState/archivedAt/archiveReason`（两者恒有，可空 null） | SQL `archive_state/archived_at/archive_reason` + payload 同名字段 | `archiveState` 二值；`archivedAt` null/string；**`archiveReason` 先转 P1 镜像两值**：`manual_abandoned`/`admin`→`manual`、`deadline_passed`→`deadline_passed`、null→null（机会层三值只留在渲染层机会状态/API，不写 tender 列/payload）；旧 P1 `applyWriteResponse`/`applyConflictCurrent`/`applyTenderRevisionInTransaction`/`conflict.ts applyWriteLifecycle`/`normalizeTenderShape` 白名单**保持两值不变**（不做三值扩展） |
| `stage/paused`（两者恒有） | payload additive `stage/paused`（**不新增 SQL 列**，D25 服务端只读投影；桌面缓存 payload 透传） | `stage` 仅 6 值；`paused` bool；SQL 无对应列 |
| `opportunityId` / `tenderId` | payload additive `opportunityId`；`tenderId` 用于定位 upsert 行 | 两者恒有；`tenderId` 取回包/current 的值或按 `opportunityId` 反查缓存行 id |
| `status`（两者恒有，P1 镜像枚举） | payload `followUp.status` + `followUp.updatedAt` | 合并 `{...base.followUp, status, updatedAt}`；`note` 等其它键保留 |
| `ownerId/ownerName`（两者恒有，可空 null） | payload `claim` 与 `followUp.ownerUserId/ownerName` | `ownerId=null`（未认领）：删除 `claim`、删除 `followUp.ownerUserId`/`ownerName`；非空：`claim={userId:ownerId, userName: ownerName ?? (同 userId 旧 claim.userName 保留，否则 ''), claimedAt: 于同 userId 旧 claimedAt 保留否则 updatedAt}`，`followUp.ownerUserId=ownerId`，`ownerName` 非空才写、为 null 删除（P1 规则：缺名不渲染 userId，回退「已认领（其他成员）/某成员」） |
| `allowedNextStages/adminRollbackStages`（两者恒有） | payload additive `allowedNextStages/adminRollbackStages` | 只留 6 值；仅作缓存 additive，不自算/不用于 P1 旧 UI |
| `accountId/accountMatch/creditCodeMissing`（两者恒有） | payload additive `accountId/accountMatch/creditCodeMissing` | 恒写；写回包/current 都没有 `accountName`；payload 已有 `accountName` 时：`accountId=null` 清空为 null、非空保留旧值（不编造）；`creditCodeMissing` bool；不动公告 `buyer` |
| `contentVersion/attachmentsVersion/title`（**仅写回包 21 键有**；机会 current 无这些字段） | SQL `content_version/attachments_version/title` + payload 同名 | 写回包存在时写（title string；版本整数）；**current 不含 → 保持既有 SQL/payload 值**（不覆盖为 undefined/0）；`updatedAt` 两者都有，恒写 SQL `updated_at` + payload `updatedAt` |
| `buyer/deadline`（P2 写回包/current 均无） | SQL `buyer/deadline` + payload | **保持既有值不动**（公告事实字段） |
| `archiveOverride`（P2 写回包/current 均无） | payload | 保持既有值不动（不编造）；后续详情刷新按服务端 |
| 其它已有 P1 字段（`privacy/facts/score/attachments/versions/claim/followUp.note…`） | payload | 保留 base；`claim/followUp` 只按上表改 owner/status/updatedAt 相关键 |
| 旧写 `POST /v1/tenders/:id/claim|release|status` 的 additive 字段（`opportunityId/stage/paused/allowedNextStages/adminRollbackStages/accountId/accountMatch/creditCodeMissing`） | 同上 payload additive | `applyWriteResponse` 在既有 action 分支后**按存在字段**追加合并（缺失不写、不崩）；旧写回包 `archiveReason` 仍只接受 P1 两值（服务端按镜像返回），两值白名单不改（P2 三值只在 ② 的 P2 专用方法先做镜像转换） |

- P1 `applyConflictCurrent(accountKey, TenderConflictCurrent)` 与 `applyWriteResponse` 既有行为保持（13 键/旧 action 分支/测试不变）；仅按上表追加 additive 字段合并（P1 旧 fixture 无这些字段时输出不变）。`normalizeTenderShape` 现状已只认 P1 两值（`normalize.ts:255-257`），**不扩三值**；`conflict.ts:218` 现状已只认 `null|deadline_passed|manual`，**不扩三值**。
- 账户/联系人冲突（`accountCurrent`/`contactCurrent`）在**渲染层内存状态**按 `current` 合并（无本地 SQLite 真源，不落盘）：账户冲突用 `current` 合并本地账户对象（并允许 ≤1 次重新 `GET /v1/accounts/:id`，不带 If-None-Match）；联系人冲突用 `current` 合并本地联系人行（无单条 GET 端点，不自动刷新列表）；保留表单输入；`刷新最新` 为用户新发起另计 1 次。
- 主进程测试（`radar-p2-crm-main.test.ts`，B3/B4/B5 必跑）：`opportunity.stage`/`opportunity.archive` 成功 200 → `radar_tender` 行 revision/SQL `archive_state/archive_reason(镜像两值)/updated_at/title/content_version/attachments_version` 更新、`detail_revision=NULL`、payload additive `opportunityId/stage/paused/followUp.status/claim/followUp.owner*/account*/allowed*` 正确、`listTenders({archiveState:'archived'})` 命中归档行、`syncAttachmentFlagsForTender` 被调用（附件标志按新 archiveState 更新）、广播 1 次、无二次 GET；409/428 机会 current 合并 → 仅更新 current 有的字段、`content_version/attachments_version/title/buyer/deadline` 保持、`detail_revision=NULL`、自动详情刷新 ≤1（无 If-None-Match、200 才写 detail）、不重放写；`TENDER_DELETED` → 走 `markTenderDeleted`：行/批注缓存删除 + tombstone + 附件索引/字节清理 + list 不含 + 不重试 + 不调用 patch-only 方法；`NOT_FOUND`(404) → 行保留、无 tombstone、0 次详情刷新（P2 直达 404）、不重放；`crm:true + lifecycle:false` 下 P2 写仍带 `If-Match` 并成功（B7），`crm:false` 渲染层不发请求。

### 1.3 主进程 rendererAction 扩展点

- `api-client.ts` `request()` 的 action 路由表（现 `:182-190`）追加（PR-2 接入，PR-1 只留结构与测试）：
  - `PUT /^\/v1\/opportunities\/[^/]+\/stage$/ → 'opportunity.stage'`
  - `POST /^\/v1\/opportunities\/[^/]+\/archive$/ → 'opportunity.archive'`
  - `POST /^\/v1\/accounts\/[^/]+\/contacts$/ → 'account.contact.create'`
  - `PATCH /^\/v1\/contacts\/[^/]+$/ → 'contact.update'`
  - **不**为以下注册 action（未声明 action 的 renderer 写被主进程 `ACTION_REQUIRED` 拒，0 HTTP）：`POST /v1/opportunities/:id/unarchive`、`POST /v1/accounts`、`PATCH /v1/accounts/:id`、`DELETE /v1/accounts/:id`、`POST /v1/accounts/:id/aliases`、`DELETE /v1/accounts/:id/aliases/:aliasId`、`DELETE /v1/contacts/:id`、`/v1/opportunities/:id/contacts`、任何 `/api/v1/radar/admin/*`。（这些端点存在/规则见 `C2 §6.3`，桌面 P2 不接，见 §3.7。）
  - 现有 `POST /v1/opportunities` 的 `opportunity.share`（P1 共享手动商机）**保留不变**（`C2 §4.0/§6.3.8`：P1 语义保留，非 P2 新建机会入口）。
- 主进程 `external-service-registration.ts`：`exactKeys` 与写前校验沿用 P1 机制；`validateTarget` 只服务 `/v1/tenders/:id` 目标，P2 新路径不新增本地目录预检、不得用本地缓存伪造 404/409/428（BLOCK 8 原则：格式合法即放行服务端按 `C2 §7.1` 顺序裁决）。
- **B7｜`stripIfMatch` 必须只作用于旧请求，不得剥 P2 新写头**：现状 `external-service-registration.ts:414-418` 在 `capabilityKnown && (legacy || enabled.lifecycle !== true)` 时删除客户端传入的 `If-Match`。契约能力位独立（`crm:true, lifecycle:false` / `newsPaging:true, lifecycle:false` 合法），因此 §3.6A 的四个 P2 新写 action（`opportunity.stage`/`opportunity.archive`/`account.contact.create`/`contact.update`）必须在剥头逻辑中**显式排除**：`const isP2Write = P2_WRITE_ACTIONS.has(action); const stripIfMatch = !isP2Write && capabilityKnown && (...)`（或等价）；P2 新写永不被剥 `If-Match`，且缺失/格式错由本地白名单返回 `INVALID_ARGS`（0 HTTP）。`If-Match` 注入/校验/透传与 `Idempotency-Key` 一次尝试一个沿用 P1 `external-service.ts` `validateRequest` + `external-service-registration.ts` 现有 header 逻辑；主进程只校验 `W/"<正整数>"` 格式与 `Idempotency-Key` 1..128 `[A-Za-z0-9._:-]`，**不得用缓存 revision 替换渲染层传入值**。P2 写 action 的 `If-Match` 为**强制**（缺失本地拒绝 `INVALID_ARGS`，不发 HTTP；服务端 428 仍可作兜底路径保留处理；`POST /v1/accounts` 仅 Idempotency-Key，但桌面不接）。补测试：`crm:true + lifecycle:false` 的 stage/archive/contact 写仍带 `If-Match` 并成功；`crm:false` 渲染层 0 请求；`lifecycle:true` 既有 P1 请求不回归。
- 主进程不新增原生弹窗、不新增第五反馈渠道；新文件命名沿用 `radar-*.ts`/`tender-radar-*.ts` 前缀（`radar-p1-7-feedback.test.ts:24-40` 会扫描 `apps/desktop/agents/tender-radar/surface` 与主进程 `^(radar-|tender-radar-|external-service-registration).*\.ts$` 中不得出现 `alert/confirm/showMessageBox`）。
- **主进程 query 现状（非阻塞 #2）**：`external-service.ts` `validateRequest` 的 `query` 仅过滤 `undefined` 后原样透传（约 `:250-254`），**没有 per-key 白名单**；P2 新增 query 名（news `kind`/`from`/`to`/`limit`/`cursor`；opportunity `scope/stage/accountId/q/mine/from/to/limit/cursor`；accounts `q/limit/cursor`；contacts `limit/cursor`）由**连接器方法与渲染层能力门控**逐项构造，并在测试中逐个断言 query 精确键集（不做本地过滤/不传未冻结键）；主进程不新造白名单拦截（如后续要加主进程白名单，须同步列出逐 key 测试）。

### 1.4 账号桶 `newsRead` additive（`Draft §A.5/§E.4#2`；`C2 §2.6` 确认，PR-1 必须完成）

**主进程 `apps/desktop/electron/main/tender-radar-personal-store.ts`**：

- **B1｜序列化规则（写死，保证旧桶字节与 P1 精确键断言不变）**：`AccountStoreData` additive `newsRead: Record<string, string>`（`newsId → RFC3339 读取时间`）为**内存字段**；`emptyAccountStore()` 返回 `{manual:[], overlays:{}, annotationDrafts:{}, newsRead:{}}`；`parseAccountStore(raw)` 返回 `newsRead: cleanNewsRead(parsed.newsRead)`（缺省 `{}`）。**写盘新增统一 helper `serializeAccountStore(data)`：`{ manual, overlays, annotationDrafts, ...(Object.keys(newsRead).length ? { newsRead } : {}) }`——`newsRead` 为空对象时不写该键**（首次 `mark` 才出现 `newsRead`；`unmark` 删到空后该键从文件消失）。证据：现有 P1 测试 `apps/desktop/test/radar-p1-1a-account-personal.test.ts:851` 与 P1-4 `apps/desktop/test/radar-p1-4-annotations-main.test.ts:602` 对账号桶 json 做 `Object.keys(account).sort() === ['annotationDrafts','manual','overlays']`；按本规则两处**原样保持绿**（列入 §5.3 回归清单，不修改期望）。
- 新校验器 `cleanNewsRead(raw): Record<string,string>`：
  - 非对象/数组 → `{}`；
  - 逐条：键满足 `safeLocalId`，值满足 `isRfc3339`（现导出，`RFC3339.test` + `Date.parse` 有限）；非法条目丢弃，**不因单条坏数据丢整桶**；
  - 上限 `NEWS_READ_MAX = 2000`（`C2 §2.6` 冻结）：超限按读取时间升序删除最旧；**时间相同时按 `newsId` 码点/字典序升序先删**（确定性 tie-break，保留字典序靠后的 2000）；非法条目先丢弃再裁剪。测试须含 2000→2001 裁剪顺序与相同 readAt 的确定性 fixture（非阻塞 #9）。
- `parseAccountStore(raw)`：解析 `newsRead: cleanNewsRead(parsed.newsRead)`；旧桶文件无该字段 → `{}`（不报错、不迁移）。账号桶**仍不含** `shared/privacy/isolatedSessions`（读到也忽略，规则不变）。
- 旧桶 `LocalStore`/`parseLocalStore`：**不解析、不落盘 `newsRead`**（旧 OS 桶与 `shared/privacy` 永不写 newsRead）。为让合并视图透出，`LocalStore` 可加可选 `newsRead?: Record<string,string>`，但 `parseLocalStore` 重建结果不带该键，且 `mutate` 的 `accountKey==='local'` 分支序列化前必须删除该键；**旧桶文件字节不因 news 已读变化**。
- **所有账号桶重写路径保留 `newsRead`**（只有两处直接写账号桶文件，逐一改）：
  1. `mutate()` 的账号分支（`:493-509`）不再手写三键对象，改为 `serializeAccountStore({ manual: working.manual, overlays: working.overlays, annotationDrafts: working.annotationDrafts, newsRead: cleanNewsRead(working.newsRead) })`；`mergeAccountStore()` 必须把 `account.newsRead` 合进合并视图（`personal.load`/`personal.read` 返回的合并视图恒带 `newsRead`，允许为 `{}`；只读聚合不写回文件）。这一处覆盖 `personal.manual.save`、`personal.notes.set`、`personal.contact.delete`、`personal.archive` 的当前桶操作、`radar.annotation.draft.save/delete` 等全部经 `mutate` 的写。
  2. `migrationCopy()`（`:620-641`）`next` 改为 `serializeAccountStore({ manual: mergedManual, overlays: mergedOverlays, annotationDrafts: mergedDrafts, newsRead: cleanNewsRead(accountData.newsRead) })`，保留**账号桶已有** `newsRead`（迁移复制只复制旧桶 manual/overlays/annotationDrafts，不复制旧桶 newsRead，也绝不清账户桶已有已读；空则省略键）。
- `mergeAccountStore` 加的 `newsRead` 只进合并视图（`personal.load`/`personal.read` 返回给渲染层），`mutateOld`（旧桶写）返回 `parseLocalStore` 结果不含 newsRead。
- `resolveAccount()` 规则不变：仅 `confirmed` 读写账号桶；`unconfirmed` 任何 personal/桶操作拒绝 `IDENTITY_UNCONFIRMED`；`local`（无票）不展示资讯、不写旧桶。迁移/账号切换本身不改旧桶旧条目（P1 §2.3）。

**主进程 local actions（`apps/desktop/electron/main/tender-radar-local-actions.ts`）** —— 新增三个 action，全部走 `personal.mutate` 的 fenced 原子写（不直写文件、不新开存储）：

| action | 入参 | 行为 | 回包 |
|---|---|---|---|
| `radar.news.read.get` | 无 | `resolveAccount()`：`confirmed` → 返回当前账号桶 `newsRead`；`unconfirmed` → 拒绝 `IDENTITY_UNCONFIRMED`（文案 `当前账号尚未确认，请联网后重试`）；`local`（无票）→ 返回 `{}`（不读旧桶） | `{ ok:true, data:{ newsRead: Record<string,string> } }`（只返回已读映射，不含 userId 原文/账号键） |
| `radar.news.read.mark` | `{ id: string, readAt: string }` | `confirmed` 才写：`id` 必须 `safeLocalId`、`readAt` 必须 `isRfc3339`（非法 `INVALID_ARGS`，不落盘）；在 `personal.mutate` 内 upsert 单键 + `cleanNewsRead` 裁剪（>2000 删最旧）；`unconfirmed`/`local` 拒绝 `IDENTITY_UNCONFIRMED`（写失败不静默，返回 `ok:false`） | `{ ok:true, data:{ newsRead } }` |
| `radar.news.read.unmark` | `{ id: string }` | 同上；在 `personal.mutate` 内删键（键不存在视为成功幂等） | 同上 |

- 三个 action 名称、入参键必须逐字一致（测试按此断言）；不新增 `radar.news.clear`（不做「清空已读」入口，`Draft §A.5`）。

**渲染层（`apps/desktop/agents/tender-radar/surface/personal-store.ts`、`model.ts`）**：

- `PersonalStoreData` additive `newsRead?: Record<string,string>`；`normalize()` 放行并校验（同规则：键 `safeLocalId`、值 RFC3339、非法丢弃、上限 2000 按时间保留最新）；`empty()` 含 `newsRead: {}`。
- `resetForAccountSwitch()` 清空内存 `newsRead: {}`；`load()` 保留主进程返回的 `newsRead`（`PersonalStore` 不做本地持久化，不写 localStorage 里的其他桶）。

### 1.5 归档原因两层类型/映射与 tender additive 透传（`C2 §5.8/§6.1.2` v1.2；`Draft §E.4#3`；B6/D14/D25/D26）

**现状核对（基于 `2e195a89`，B6）**：

- `packages/connectors/src/tender-radar/types.ts:88-89`：`TenderArchiveReason = 'deadline_passed' | 'manual'`（已是 P1 两值）。
- `packages/connectors/src/tender-radar/normalize.ts:255-257`：`normalizeTenderShape` **现状已只认两值**（`null | 'deadline_passed' | 'manual'`，其它值丢弃）——保持两值不变，**不是**「扩为两值」。
- `apps/desktop/agents/tender-radar/surface/conflict.ts:218` `applyWriteLifecycle` **现状只接受** `null | 'deadline_passed' | 'manual'`（不接受 P2 三值）——保持不扩。
- `apps/desktop/agents/tender-radar/surface/model.ts:97-101` `archiveReasonLabel` 现状只认 `deadline_passed → 截止已过（自动归档）`、`manual → 管理员归档`、其它 `平台未说明归档原因`；P1 测试 `radar-p1-2-read-path-archive.test.tsx:208/301/426` 与 `radar-p1-1b-p1-3-sync-write.test.ts:877-881` 依赖 `manual → 管理员归档` 及 P1 缓存保留 `manual`。
- 主进程 `radar-lifecycle-service.ts:1188/2178` 的 `archiveReason` 白名单同样是 `null|deadline_passed|manual` 两值。

**分类型规则（写死，桌面按层各用一套函数/类型，不混用）**：

| 层 | 类型（`types.ts`） | 值 | 写入/解析规则 | 桌面展示函数 |
|---|---|---|---|---|
| 机会层（`GET /v1/opportunities/:id`、机会 21 键写回包、机会 18 键 current、机会时间线 `opportunity_archived.payload.reason`） | 新增 `OpportunityArchiveReason = 'manual_abandoned' | 'admin' | 'deadline_passed'` | 三值；读到旧原始 `manual`（历史/异常）在 `normalizeOpportunityDetail`/`normalizeOpportunityConflictCurrent`/`normalizeOpportunityWriteResult` 归一到 `admin`（与 `C2 §5.8` 服务端输出一致）；成功写回包写渲染层机会状态时保留三值 | `opportunityArchiveReasonLabel(reason: OpportunityArchiveReason | null)`：`manual_abandoned`→`主动放弃`；`admin`→`管理员归档`；`deadline_passed`→`截止已过（自动归档）`；`null`/未知 → 返回 `null`（不显示原因段，不编造） |
| 公告镜像层（`/v1/tenders`、`/v1/tenders/:id`、delta、P1 缓存 `radar_tender.archiveReason`/`archive_reason`、tender 时间线归档原因） | 既有 `TenderArchiveReason = 'deadline_passed' | 'manual'`（**不扩三值**） | `manual` / `deadline_passed` | `normalizeTenderShape`、`applyWriteLifecycle`、`applyWriteResponse`、`applyConflictCurrent`、`applyTenderRevisionInTransaction`、`normalizeConflictCurrent` 白名单**保持两值不变**；P2 机会三值写入公告缓存前先镜像：`manual_abandoned`/`admin`→`manual`、`deadline_passed`→`deadline_passed`（见 §1.2②） | `tenderArchiveReasonLabel(reason: TenderArchiveReason | null)`：`deadline_passed`→`截止已过（自动归档）`；`manual`→`管理员归档`（主文案保持 P1 测试绿）；`null`/未知 → `平台未说明归档原因`；`manual` 的兼容别名 `手动归档` 仅作原因行/tooltip 副文案（`tenderArchiveReasonAlias('manual') === '手动归档'`；`C2 §5.8` v1.2） |

- **函数拆分**：将 `model.ts` 的 `archiveReasonLabel` 拆为上述两个函数（或保留 `archiveReasonLabel(reason, layer: 'tender'|'opportunity')` 兼容包装但内部按层分派）；`archiveBannerLine/archiveListMeta`（tender 层）继续调用 `tenderArchiveReasonLabel`；机会详情/机会时间线/机会归档横幅调用 `opportunityArchiveReasonLabel`。`archiveReasonLabel('manual')` 的 P1 文案 `管理员归档` 不变。
- 机会详情归档横幅：`archiveState==='archived'` 且 `archiveReason` 为 null 时只显示横幅不显示原因段；公告详情/P1 列表按 `tenderArchiveReasonLabel` 展示（含 v1.2 兼容别名副文案）。

**tender additive 透传与类型（`C2 §6.1.2/§6.1.3/§6.2.0`，B12）**：

- `packages/connectors/src/tender-radar/types.ts:349-390` 现有 `Tender` 接口 additive（全部可选，旧服务端缺省即 absent，不补假值）：
  - 列表/delta/详情共用：`opportunityId?: string | null`（正常非空 string；契约 §9.3 异常兜底可显式 null；normalize 保留 null 不分支）、`stage?: Stage`（仅 6 值；非法值丢弃字段）、`paused?: boolean`（非 boolean 丢弃字段）。
  - 仅 **详情**（`TenderDetail` 或 `Tender` 可选但仅 detail 解析）：`allowedNextStages?: Stage[]`、`adminRollbackStages?: Stage[]`（只留 6 值）、`accountId?: string | null`、`accountMatch?: AccountMatch | null`、`creditCodeMissing?: boolean`；`archiveOverride?: boolean` 既有仅 detail。**`/v1/tenders` 列表与 delta 不解析/不产出这六字段**（即使服务端误带也丢弃；测试断言）。
  - `Tender.archiveReason` 保持 `TenderArchiveReason | null` 两值。
- 旧写回包类型（`types.ts:537-554`）：新增 `P2TenderWriteAdditive = { opportunityId?: string; stage?: Stage; paused?: boolean; allowedNextStages?: Stage[]; adminRollbackStages?: Stage[]; accountId?: string | null; accountMatch?: AccountMatch | null; creditCodeMissing?: boolean }`；`TenderClaim extends TenderWriteLifecycle, P2TenderWriteAdditive`、`TenderFollowUp extends TenderWriteLifecycle, P2TenderWriteAdditive`（`TenderWriteLifecycle` 本身不加，避免影响 analyses 系列；旧写响应 normalize 按存在字段保留 additive，缺失不造）。`Tender.id` 仍为 tender 既有 `id`；`opportunityId` 独立 additive。
- `normalizeTenderShape(raw, detail)`（`normalize.ts:237-278`）新增显式 typed 解析：`opportunityId/stage/paused` 列表/delta/detail 都解析；`allowedNextStages/adminRollbackStages/accountId/accountMatch/creditCodeMissing` 仅 `detail===true` 解析，否则删除不产出；`tender-radar-personal-store` / `radar-lifecycle-db` 的 `payload_json` 原样存取（不新增列/表/schema 版本）。
（B12）类型级测试：`tender-radar-p2-crm-contract.test.ts` 用 TS fixture 赋值/ `satisfies` 断言 `Tender`（列表三字段）、`TenderDetail`（详情六字段）、`TenderClaim`/`TenderFollowUp`（additive 八字段）可编译；`tsc` 通过；列表 fixture 带详情字段时输出不含六字段，详情 fixture 缺账户字段不造 false/空串。
- 旧 `POST /v1/tenders/:id/claim`（**POST**）成功回包 additive `accountId/accountMatch/creditCodeMissing` + 机会字段：P2 `crm:true` 下桌面从认领回包直接回填客户匹配提示/关联客户展示，并按 §1.2② 追加缓存 additive（缺失不崩）；`crm!==true` legacy 忽略未知字段。
- 旧 `POST /v1/tenders/:id/status`（**POST，不是 PUT**；`C2 §5.6`）：P1 既有字段 + additive 上述机会/账户字段；桌面 P2 新端点不依赖旧 status 豁免；旧 `/status` 写保持 P1 既有状态事件（不另发 `stage_changed`）；仅 legacy 降级走旧 `/status`。

## 2. PR-1 · P2-News（资讯读取与已读）

### 2.1 改动文件清单（以 `Draft §D.3` 为起点，逐项落到符号；契约按 `C2 §2/§3`）

**连接器/契约层**

1. `packages/connectors/src/tender-radar/types.ts`：`RadarCapabilities` additive（§1.1）；`NewsListQuery` 追加 `kind?: 'news' | 'policy'`（P2 additive）；`NewsKind = 'news' | 'policy'`；`NewsItem.publishedAt: string | null`（`C2 §2.2` 可空；**legacy 无参分支仍返回 `''`，带参/详情分支 null/缺失/空串→`null`**，见 §2.1#3 现状+规则）；`NewsPage.page` 不产出 `total`；导出常量 `NEWS_PAGE_LIMIT = 20`、`NEWS_CLIENT_LIMIT_MAX = 50`、`NEWS_READ_MAX = 2000`；`NewsPage`/`NewsDetailItem`/`NewsAdditiveFields` 保持既有形状；错误码集合已含 `VALIDATION_ERROR`/`NOT_FOUND`（不新增 NEWS_* 码；废弃 NEWS_INVALID_QUERY/NEWS_NOT_FOUND）。
2. `packages/connectors/src/tender-radar/client.ts`：`listNewsPage`/`listNewsPageConditional` 支持 `kind`（核对 `wireQuery` 白名单必须放行 `kind`，否则丢失）；`kind` 取值只允许 `'news' | 'policy'`，非法值本地拒绝 `VALIDATION_ERROR`（不发 HTTP）；仍要求至少一个 `from/to/limit/cursor/kind`（保持 `listNewsPage({})` reject `VALIDATION_ERROR` 的 P1 测试）；`from/to` 类型允许 `YYYY-MM-DD`（**桌面只做 `/^\d{4}-\d{2}-\d{2}$/` 格式校验**，不自己算时区/不换算）或 RFC3339 字符串（原样透传；`C2 §2.2.1`/D21）；**本地预检（非阻塞 #9；与 UI 固定 20/服务端 400 口径一致）**：`limit` 若提供必须是整数 1..100（越界/非整数本地 `VALIDATION_ERROR` 0 HTTP，文案 `每页条数需为 1–100 的整数`；UI 固定 20 不提供输入，不截断/不改写）；`from`/`to` 若提供：`YYYY-MM-DD` 须匹配 `/^\d{4}-\d{2}-\d{2}$/` 且为有效日历日（本地非法 `VALIDATION_ERROR` 0 HTTP，文案 `日期格式无效，需为 YYYY-MM-DD`）；RFC3339 字符串（含 `T`）原样透传不本地换算；两者均为 `YYYY-MM-DD` 且 `from > to` 时本地 `VALIDATION_ERROR` 0 HTTP（文案 `开始日期不能晚于结束日期`），其它组合交服务端 400；`listNews`/`listNewsLegacyConditional`/`getNews`/`getNewsConditional` 签名与路径不变（`/v1/news`、`/v1/news/:id`）。
3. `packages/connectors/src/tender-radar/normalize.ts`：
   - **现状核对（B10，基于 `2e195a89`）**：`normalize.ts` 的 `normalizeLegacyNewsItem`（约 `:648-659`）对 `publishedAt` 用 `text(source.publishedAt) ?? ''`（`text` 约 `:77-81`：非 string→undefined；trim 后空→undefined；否则 trim 原值）；`normalizeNewsDetailItem`（约 `:661-681`）目前直接复用 `normalizeLegacyNewsItem`，所以**当前两分支现有行为相同**：`null`/缺失/`''`/空白/非字符串→`''`；`'not-a-date'`→原样保留（不校验日期）；正常 RFC3339→trim 原值。`normalizeNewsPage`（约 `:688-701`）**现状会在 `:697-698` 输出 `page.total`**。
   - **P2 规则（写死，两分支分别定死）**：
     - **legacy 无参分支**（`normalizeNewsLegacy`/`normalizeLegacyNewsItem`）：**保持现状不变**（仅旧 7 字段）：`publishedAt` = `text(source.publishedAt) ?? ''` → `null`/缺失/`''`/空白/非字符串 = `''`；`'not-a-date'` 原样；正常 RFC3339 trim 原值（P1 既有测试不变）。
     - **参数化/详情分支**（`normalizeNewsDetailItem`，被 `normalizeNewsPage`/`normalizeNewsDetail` 使用）：`publishedAt` 显式改为 `text(source.publishedAt) ?? null` → `null`/`undefined`(缺失)/`''`/空白/非字符串 = `null`；`'not-a-date'` 原样保留（不本地校验/不造日期）；正常 RFC3339 trim 原值。类型 `NewsDetailItem.publishedAt: string | null`（`NewsItem.publishedAt: string | null`）。
     - **UI**（`model.ts` `newsPublishedAt(value: string | null): string | null`）：`null`/`''`/空白 → `null`（列表次行/详情不显示时间，不写「未知」、不造日期、不让 `formatWhen` 输出假时间）；非空 string → trim 原值展示（无法解析也不改造/不截断）。
     - fixture 单测（`tender-radar-p2-news-contract.test.ts`，两分支各一组）：输入 `null` / 字段缺失 / `''` / `'   '` / 非字符串(123) / `'not-a-date'` / 正常 RFC3339，断言 legacy 期望 `['','','','','','not-a-date','2026-12-01T00:00:00+08:00']`、参数化与详情期望 `[null,null,null,null,null,'not-a-date','2026-12-01T00:00:00+08:00']`；`normalizeNewsDetailItem` 不再把 null 落回空串。
   - `normalizeNewsPage`：加 `kind` 字段解析，改顶层数组防御：`Array.isArray(raw)` 时返回 `{ items: raw.map(normalizeLegacyNewsItem), page: { hasMore: false } }`（容错展示旧 7 字段、不折成空页、不出现 `cursor` 键）；`page.cursor` 仅 `hasMore===true` 且非空字符串时保留（`C2 §2.2.1`：仅 `hasMore=true` 出现）；**删除现状 `:697-698` 的 `total` 产出**——输出 `page` 仅 `{hasMore, cursor?}`；`total`/顶层 `hasMore`/`nextCursor` 一律不产出（fixture 带 `page.total` 也丢弃并断言）。
4. `packages/connectors/src/tender-radar/mock.ts`：P2 news fixtures：`capabilities` 六键（`newsPaging:true/false` 与 `crm` 正交组合）与旧四键；30 天默认窗口参数化页（`{items, page:{hasMore, cursor?}}`、`hasMore=false` 无 cursor）；`kind=policy|news` 过滤；`kind` 非法/`limit` 越界/`from`/`to` 格式/`cursor` 非法/`from>to` 的 400 `VALIDATION_ERROR`；404 `NOT_FOUND`；旧服务端顶层数组；参数分支意外数组（防御）；`publishedAt:null`、字段缺省（无 issuer/channel/effective*）fixture。

**Electron 主进程**

5. `apps/desktop/electron/main/radar-capability-probe.ts`：§1.1（additive 位 + `newsPagingEnabled`/`crmEnabled`）。
6. `apps/desktop/electron/main/tender-radar-personal-store.ts`：§1.4（`AccountStoreData.newsRead`、`cleanNewsRead`、`parseAccountStore`、`emptyAccountStore`、`mergeAccountStore`、`mutate` next、`migrationCopy` next；旧桶不落盘）。
7. `apps/desktop/electron/main/tender-radar-local-actions.ts`：§1.4 三个 `radar.news.read.*` action + `radar.capabilities.get` 兜底快照保持四键（§1.1）。`personal.load` 已返回合并视图（含 `newsRead` 由 §1.4 带入），必须有测试断言。
8. `apps/desktop/electron/main/external-service-registration.ts`：
   - `news.list` 工具保持无参 `GET /v1/news`（不走参数分支，不因 `newsPaging` 改变工具契约；P2 不新增资讯工具参数）。
   - `exactKeys`/写白名单**不新增任何资讯写 action**（资讯只读，无写接口；renderer 对 `/v1/news*` 的 POST/PUT/PATCH/DELETE 落 `ACTION_REQUIRED`，0 HTTP）。
   - §1.2/§1.3 公共扩展（错误透传/`opportunityCurrent`/`accountCurrent`/`contactCurrent`/`allowedNextStages` 解析与透传）。
9. `apps/desktop/electron/main/external-service.ts`：§1.2 信封 additive（news 400 `VALIDATION_ERROR`/404 `NOT_FOUND` 不再被改写成旧文案）；`/v1/news/:id` 不走 304 专用分支；`/v1/news` 参数化非同步 GET 沿用传输层单层重试；403 走 P1 §3.5；无新增原生弹窗。

**渲染层（tender-radar surface）**

10. `apps/desktop/agents/tender-radar/surface/index.tsx`：
    - 把资讯加载从 `loadSettings` 拆出为独立 `loadNews`（与 `getUsage` 并行但不共享错误状态；`settingsError` 只留给额度/设置；资讯错误进独立 `newsError`/`newsState`，不显示在 `设置读取失败` 卡片，满足 `Draft §A.6`）；
    - 保留 N-A epoch 守卫（同类模式 `index.tsx:654-660,849-864`）：切账号/登出递增 epoch，清 `news`、已加载页/cursor/filter、详情状态、已读映射、错误，再按新账号 confirmed + 能力位重载；旧账号晚到响应丢弃；
    - 决策：`newsPagingEnabled` 且 confirmed → 参数化首屏（`limit:20`，省略 from/to，无 cursor，无 kind）+ 读已读（`radar.news.read.get`）；否则（legacy/`newsPaging!==true`/能力未知/unconfirmed）→ 只调无参 `client.listNews()`，**不发 `kind`、不发 `from/to/limit/cursor`**，不调 `listNewsPage`/`getNews`/`news.read.*`；`local`（无票 loggedOut）不展示资讯（`/v1/news` 请求数 0）；
    - 状态机：`news`（items）、`newsPage`（hasMore/cursor）、`newsLoading`/`newsLoadingMore`、`newsError`（kind: 'load'|'validation'|'rate'|'detail'|'readSave'|null + 文案）、`newsOffline`（有内存数据/无内存数据两态）、`newsFilter`（全部/policy/news）、`newsDetail`（{item, loading, error, detail?}）、`newsReadState`（`'unknown'|'ready'|'failed'` + `Record<string,string>`）、`newsPanelOpen`、`newsUnreadCount`；
    - 打开详情即标记已读：先本地 `radar.news.read.mark({id, readAt: new Date().toISOString()})`，**只在主进程返回 ok 后更新 UI 已读**；失败显示常驻 `已读状态未保存到本机`（`shared/feedback` 常驻卡/提示），不把未保存伪装成已保存、不把读不到的已读状态显示成全未读；`标为未读` 调 `unmark` 成功后删键；已读与外部“打开原文”解耦；
    - 打开原文沿用 `safeExternalUrl`，无效时 `新闻链接无效`（现有行为）；不内嵌 webview。
11. `apps/desktop/agents/tender-radar/surface/components/radar-ticker.tsx`：保持现有 `Ticker` 形态/animation/暂停逻辑/`TICKER_MAX_ITEMS=12` 不变；additive props（全部可选，缺省行为等于现状，保证 `tender-radar-ticker.test.tsx` 现有全部 9 条 `it` 全绿）：`busy?`、`offline?`、`offlineEmpty?`、`unreadCount?`、`labelAction?`/`onOpenAll?`、`error?: {text, onRetry, onClose}`；label 区可点击打开动态面板；未读 badge `未读 N` 仅在 `newsPagingEnabled && newsReadState==='ready' && N>0` 时显示（读不到不显示 0）；ticker 空态两分支都保留 `暂无动态`（加载中不显示 `暂无动态`，改 `正在加载动态…`；离线无数据 `离线，动态需联网查看` + 重试；离线有数据保留条目 + 状态点 warn + `离线`；5xx 保留上次内容 + 常驻状态条 + 重试 + 关闭；429/401/403 按 §2.5 表）。
12. **新增** `apps/desktop/agents/tender-radar/surface/components/radar-news-panel.tsx`：动态面板（surface 内浮层/抽屉，不新增壳层路由）+ 单条详情浮层/模态（复用 `ConfirmModal`/现有模态骨架样式；不调用原生弹窗）。包含：头部（`产业动态`、kind 过滤仅 `newsPagingEnabled` 时显示 `全部/政策/新闻`、`刷新`、`关闭`）、列表行（徽标/标题/次行 `source/issuer · publishedAt` 原值；`publishedAt` 为 null 时不显示时间/不写「未知」/不造日期）、底部加载更多/已到底/加载更多失败固定行、空态/错误态、详情字段与动作、旧服务端提示行 `当前平台只支持最近 7 天的动态列表`（面板内单次、非模态）。状态/文案逐条按 `Draft §A.4/A.6`；所有反馈只用 `shared/feedback` 四渠道（`StatusSlot`/`DecisionCard`/`NoticeToast`/`PayloadDialog`），错误常驻手动关闭，不自动消失。
13. `apps/desktop/agents/tender-radar/surface/model.ts`：资讯相关纯函数：`newsKindLabel`（`policy→政策`、`news→新闻`、其它原样/不猜值）、`newsPublishedAt(value)`（null/''→null 不显示时间；非空 trim 原值，不造日期/不写未知）、`newsFieldRows`（issuer/channel/effectiveFrom/effectiveTo 仅存在才显示；缺失不显示「未知」；null 与缺失区分；`publishedAt` 可空）、`newsEmptyStateCopy`（分支/旧服务端区分）、`newsTickerState`、`unreadCount(newsRead)`、`newsDetailCopy`；常量 `NEWS_PAGE_LIMIT`/`NEWS_CLIENT_LIMIT_MAX` 从 connectors 复用（不复制魔数）。
14. `apps/desktop/agents/tender-radar/surface/api-client.ts`：§1.1/§1.2 公共扩展；`describeFailure` 对 news 400/404/403/429/5xx 的现有文案；`loadNews` 错误与额度解耦（错误类型/`errorCode` 保留 `code/message/status`）；不新增 news 写方法（只读）。
15. `apps/desktop/agents/tender-radar/surface/personal-store.ts`：§1.4 渲染层 `newsRead` 放行/校验/切换清空。
16. `apps/desktop/agents/tender-radar/surface/radar.css`：动态面板/详情/徽标样式，只用现有/`--fb-*`/`--bw-*` 令牌（不硬编码浅色值，浅色/深色可读）。
17. `apps/desktop/agents/tender-radar/surface/capability-gates.ts`：§1.1 `newsPaging`/`crm` 门控位。
18. **不改**：`radar-list.tsx`（公告列表 P1 行为不动）、`radar-detail.tsx` 公告详情 P1 行为（PR-2 才做 additive 时间线新事件/徽标）、`radar-forms.tsx`、主进程 `radar-lifecycle-db.ts`/`radar-lifecycle-service.ts` 表结构（P2-News 不新增表/迁移；P1 缓存保留不动）、`apps/desktop/shared/bid-project/project-store.ts`（PR-2 改）。

**测试（新增）**：`packages/connectors/test/tender-radar-p2-news-contract.test.ts`、`apps/desktop/test/radar-p2-news-main.test.ts`、`apps/desktop/test/radar-p2-news-ui.test.tsx`（矩阵见 §5.1）。

### 2.2 对外契约（逐条对齐 `C2 §2`，不自创字段）

| 端点/分支 | 请求 | 回包/字段 | 错误 |
|---|---|---|---|
| `GET /v1/news`（无任何参数） | 查询串**不含** `from/to/limit/cursor/kind` 任一个；legacy/`newsPaging!==true` 唯一路径；近 7 天最多 20 条 | **顶层数组**，仅旧 7 字段 `id, category, title, summary, url, publishedAt, source`（**不加新字段**，无 `kind/revision`；legacy `publishedAt` 现状规则：null/缺失/空白→`''`，非空原样，见 §2.1#3） | P1 信封；401；403 走 P1 §3.5 整片分支；400 `VALIDATION_ERROR`（参数非法时） |
| `GET /v1/news`（带参分支：出现 `from/to/limit/cursor/kind` 任一） | query：`from?`/`to?` = `YYYY-MM-DD`（Asia/Shanghai 切日）或 RFC3339（带偏移）；半开 `[from,to)`；`from <= to`；**`from`、`to` 都未传时服务端兜底 `from = Asia/Shanghai 今日 00:00 往前 30 天`**（只传 `to` 不兜底）；`limit?` 默认 20、服务端 1..100（桌面固定 20，客户端自限 ≤50，**不截断用户输入**）；`cursor?` opaque `base64url(JSON{"t":publishedAtUnixNano,"id":id})`；`kind?` `news｜policy`（出现即过滤） | `{ items: newsItem[], page: { hasMore: boolean, cursor?: string } }`；**无**顶层 `nextCursor/hasMore/total`；`page.cursor` **仅 `hasMore=true` 出现**；`newsItem`：`id, category`（平台已本地化 `政策/新闻`）`, title, summary(空串可), url, publishedAt(string 或 null；带参/详情 null/缺失/空串→null，非空原样), source, kind(enum, 带参分支与单条才有), issuer?/channel?/effectiveFrom?/effectiveTo?（**非空才出现**）, revision`；不展示 `snapshotKey/rawSnapshot/overrideJson` | 400 `VALIDATION_ERROR`（`from`/`to` 格式错或 `from>to`、`limit` 越界/非整数、`cursor` 非法、`kind` 非法；message 口径按 `C2 §2.2.1`）；401；403（P1 §3.5）；429；5xx |
| 首屏/刷新/切 kind（桌面参数分支） | 固定 `{ limit: 20 [, kind: 'policy'|'news'] }`，省略 `from/to`（走服务端 30 天兜底）、无 `cursor` | 同上 | 同上；400 常驻可读提示、不重试、不显示空态 |
| 加载更多 | 复用首屏参数（省略 `from/to`、`limit:20`、当前 `kind` 若有）+ `cursor: page.cursor` | 同上；追加按 `id` 去重保留服务端顺序；`hasMore=false` / `cursor` 缺失（`hasMore=false` 时无 cursor）/ 与上次相同 / 无新增 id → 停止标已到底 | 失败不清空已加载行；底部常驻 `加载更多失败：{原因}` + `重试` + `关闭` |
| `GET /v1/news/:id` | 仅 `newsPagingEnabled === true` 时调用；id 走路径编码（`client.id`） | 顶层对象 = `newsItem` 完整字段（含 `revision`，**不显示 revision**）；任何 `status='published'` 行可读（历史单条 200，**不受 7/30 天窗口限制**）；不显示 snapshot 字段 | 400 `VALIDATION_ERROR`；401；403（走 P1 §3.5 整片分支）；404 `NOT_FOUND`（不存在/ignored/未发布 → 详情内 `这条动态已下线或不再可见` + 关闭，无重试/无网络文案）；429/5xx/离线保留列表字段 + `详情读取失败：{原因}` + 手动重试 + 关闭 |
| 权限 | `/v1` 两道闸（user token + radar access），与 P1 相同 | — | 401 清票引导重登；读 403 走 P1 §3.5、不清登录令牌；资讯无写接口（任何 `/v1/news*` 写不注册 action） |
| ETag/304 | 弱 ETag + `Cache-Control: private, no-cache`（两分支）；桌面不落盘，可同页同参数复用内存响应，换筛选/cursor/账号立即丢弃 | 304 不得当空数据、不得写 syncToken | — |

**请求常量/规则（终稿冻结，不可自创）**：`NEWS_PAGE_LIMIT = 20`、`NEWS_CLIENT_LIMIT_MAX = 50`（**桌面侧自限，不是服务端上限；服务端 1..100**）、`TICKER_MAX_ITEMS = 12`（不动）、`NEWS_READ_MAX = 2000`。桌面**不算 30/7 天窗口常量**、不把日期字符串截成本地日期做筛选/分组、不本地重排/按 id 排序、不显示/编造 `total`（只显示 `已加载 N 条` / `已显示全部（N 条）`）；不做日期选择器/自定义 limit/用户输入超限截断（UI 固定 20；服务端 400 常驻可读提示、不重试、不显示空态）。**D21**：`from/to` 的 Asia/Shanghai 解析是服务端行为；桌面 P2 UI 不发 `from/to`；客户端方法若接受 `from/to`，桌面只校验 `YYYY-MM-DD` 格式（RFC3339 由平台解析）并原样透传，不做本机时区换算/不二次过滤。

**顶层数组防御**：`newsPagingEnabled === true` 但参数分支意外收到顶层数组 → `normalizeNewsPage` 按旧 7 字段容错展示、不折成空页、翻页停止（`hasMore:false`、无 cursor）；**不改能力位**、不据此切换请求分支（能力只看 `/v1/me.capabilities.newsPaging`）。

### 2.3 能力位门控与 legacy 降级（`C2 §2.5/§3`；`Draft §A.2/§A.6`）

| 状态 | `newsPagingEnabled` | 请求行为 | UI 行为 |
|---|---|---|---|
| 能力已确认 `newsPaging === true` 且账号 `confirmed` | true | 首屏/刷新/切 kind：`GET /v1/news?limit=20[&kind=…]`（省略 from/to）；加载更多带 cursor；详情 `GET /v1/news/:id`；已读走本地 action（不发 HTTP） | 显示 kind 过滤、加载更多、未读 badge/圆点（仅已读状态 ready 时）、详情请求详情接口；空态 `当前时间窗内没有动态` / 过滤后 `没有「政策」动态` |
| 能力已确认 `newsPaging !== true`（false/字段缺失） / legacy（无 `capabilities`） | false | **只**调无参 `client.listNews()`（`GET /v1/news` 无任何 query：**不发 `kind`、不发 `from/to/limit/cursor`**）；不调 `listNewsPage`、不调 `GET /v1/news/:id`、不调 `radar.news.read.*`（已读不可用 → 不显示未读） | 面板可列旧接口最多 20 条（近 7 天）；无 kind 过滤、无加载更多、无未读 badge/圆点；详情只用本地列表字段（不发请求）；面板内单次提示行 `当前平台只支持最近 7 天的动态列表`（非模态）；空态 `暂无动态` + 刷新；不显示假空页/假已同步/假已读；不按 `{items,page}` 解析 |
| `capability_unknown`（首次 `/v1/me` 未回/失败/未探测） | false | 同 legacy：无参 `listNews()`（P1 现状）；不判 legacy 文案、不发参数分支；等待快照后重渲染 | 同 legacy；不显示 P2-News 新控件 |
| `unconfirmed`（有票无 userId） | 不加载 | 不调 `/v1/news*`、不调 `news.read.*`（读/写均 0）；主进程 `news.read.*` 拒绝 `IDENTITY_UNCONFIRMED` | 固定 `正在确认账号…`（P1 §3.7）；不把旧 local 桶当当前账号；不显示旧资讯 |
| `local`（无票登出） | 不加载 | 不调 `/v1/news*`、不写旧桶；`news.read.mark/unmark` 拒绝 `IDENTITY_UNCONFIRMED`（UI 无入口）；`get` 返回 `{}` | 不展示资讯（沿用现有没有登录态的显示，不展示旧桶资讯/已读） |

**legacy 降级明确点**：`newsPaging !== true` 时不显示空壳过滤/加载更多/未读 badge；不把旧服务端顶层数组当空页；不猜 `kind` 枚举外值；`GET /v1/news/:id` 0 次；`newsPaging=false` 不发送 `from/to/limit/cursor/kind` 任一参数（`C2 §2.5`）；能力判定只看 `newsPaging` 位（顶层数组仅解析健壮性）。

### 2.4 存储边界（newsRead，`C2 §2.1/§2.6`；`Draft §A.5`）

- **内存**：资讯列表/详情/已加载页/cursor/filter 只在渲染层内存；不落盘、不建 SQLite 表/文件缓存、不写 `radar-cache`、不做 syncToken/delta/后台轮询/SSE；刷新=按窗口整页替换（清空旧页）；切账号/登出/重启即丢；离线只用本次会话已加载内存数据；公告层 P1 缓存（`radar_tender`/附件缓存）**保留不动**，不被资讯读写触碰。终稿确认 `radar_news` 行永久保留、无归档/sweep/delta，桌面不建本地归档态。
- **已读**：只在当前 `confirmed` 账号桶 `personal/accounts/<accountKey>/store.json` 的 `newsRead: Record<newsId, RFC3339>`（§1.4；`C2 §2.6`：按平台账号 userId 分桶落本地文件、不纯内存、换账号不可见、上限 2000、不参与同步）；不进平台、不上传、不跨设备同步、不写入旧 OS 桶/`shared`/`privacy`、不写 `local` 桶、不迁移复制旧条目；上限 2000 按读取时间保留最新；读取时丢弃非法条目；空对象归一化为 `{}`；不含联系人/正文，无需隐私拦截；JSON 体积沿用 agent-data 单文件 8MB 约束。账号登出/切换桶保留但不可见（A 的 newsRead 不出现在 B 视图），同账号重新登录恢复；不提供「清空已读」入口；账号桶显式清除时才删除。
- **本地联系人/CRM**：本包不碰（PR-2 也明确不新增 CRM SQLite）。

### 2.5 交互与文案（逐条对应 `Draft §A.4/§A.6`；契约按 `C2 §2`）

**跑马灯（改造现有 `Ticker`，形态/高度/animation 不变）**：

- label 左端状态点（`aria-label`/`title`/`role=status` 沿用现有 test 约束）+ `产业动态`；label 区或右侧 `查看全部` 打开动态面板；若 `newsPagingEnabled && newsReadState==='ready'` 且未读 N>0，label 旁 badge `未读 N`。
- 前 12 条 (`news.slice(0,12)`)；空/加载/错误分开：加载中状态点 busy + `正在加载动态…`（**不显示 `暂无动态`**）；成功空 `暂无动态`；离线有内存条目保留 + 状态点 warn + `离线`；离线无数据 `离线，动态需联网查看` + `重试`（行内动作）；5xx 保留上次成功内容（若有）+ 常驻状态条 `动态暂不可用：{describeFailure 文案}` + `重试` + `关闭`（**不写进** `设置读取失败/额度` 卡片）；429 常驻 `操作太频繁了，请稍后重试` + 关闭（保留已加载数据，尊重 Retry-After 由传输层处理）；401 沿用全局 `平台登录已失效，请重新登录`；403 沿用 P1 §3.5 整片分支（ticker/面板不显示空态）；400 常驻 `动态查询参数无效：{可读原因}` + `关闭`（不是空态、不重试）；旧服务端/能力未确认只用旧 7 字段展示前 12 条。

**动态面板（新 `radar-news-panel`）**：

- 头部：`产业动态`、kind 过滤（仅 `newsPagingEnabled`：`全部 / 政策 / 新闻`，值 `all`/`policy`/`news`，切过滤重新从首屏请求省略 from/to、带 `kind`、`limit=20`、无 cursor，重置列表与 cursor）、`刷新`（loading 时 `刷新中…` disabled）、`关闭`。
- 行：`[kind/category 徽标] 标题`，次行 `source/issuer · publishedAt`（服务端原值，不做本机时区二次过滤/日期分组；`publishedAt` 为 null 时该段只显示 source/issuer 或不显示时间，不写「未知」）；未读条目前圆点/`未读` 徽标（仅 `newsReadState==='ready'` 时显示；读失败不显示圆点也不显示全未读）；点击行打开详情并标已读。
- 底部：`hasMore && cursor` → `加载更多`（loading 时 `加载中…` disabled）；失败不清空已加载行，底部常驻 `加载更多失败：{原因}` + `重试` + `关闭`；已到底 `已显示全部（{N} 条）`；已加载时也可显示 `已加载 {N} 条`（不编造总数）。
- 空态：成功空参数分支 `当前时间窗内没有动态` + `刷新`；过滤后空 `没有「政策」动态` + `查看全部`；旧分支成功空 `暂无动态` + `刷新`；加载中 `正在加载动态…`（不显示空态）；离线有数据 `离线 · 显示本次会话已加载的动态`（不冒充加载失败）；离线无数据 `离线，动态需联网查看` + `重试`；400 `动态查询参数无效：{可读原因}` + `关闭`；5xx 常驻错误条（保留已加载内容）；403 走 P1 §3.5；旧服务端提示行 `当前平台只支持最近 7 天的动态列表`（面板内单次，非模态，不显示「已同步」类缓存状态）。
- 详情（浮层/模态）：打开即展示列表已知字段（标题、category/kind 中文标签、summary（空时 `平台未提供摘要`）、source/issuer、publishedAt 原值；publishedAt null 不显示时间）；`newsPagingEnabled` 时并发 `GET /v1/news/:id`：加载中固定 `StatusSlot` `正在读取动态详情…`；成功后补全 `issuer/channel/effectiveFrom/effectiveTo/kind`（**不显示 revision**）；`effectiveFrom/effectiveTo` 有则显示 `生效时间：{from} 至 {to}`（只缺一段只显示已知段；都没有不显示该行；**不计算「已生效/已过期」业务结论**）；`issuer/channel` 有才显示 `来源：… · 发布方：… · 渠道：…`；缺字段不显示该行、不写「未知」占位；`null` 与缺失分开（证据规则）。
- 详情错误：404 `NOT_FOUND` → 常驻 `这条动态已下线或不再可见` + `关闭`（无重试、无网络文案、列表项保留不伪造删除）；403 走 P1 §3.5；401 引导重登；400 `VALIDATION_ERROR` → 常驻可读错误 + `关闭`；5xx/离线 → 保留列表字段 + `详情读取失败：{原因}` + `重试`（手动）+ `关闭`。
- 详情动作：`打开原文`（仅 `url` 非空且 `safeExternalUrl` 有效；否则 disabled + title `平台未提供原文链接`；URL 非法给 `新闻链接无效`，沿用现有）；`标为未读`（已读后显示，只调本地 `unmark`）；`关闭`。已读标记在打开详情时发起，写成功才更新 UI；`标为未读` 成功才删本地记录；已读与打开原文成功与否解耦（外链失败不回滚已读）。写失败常驻 `已读状态未保存到本机`（`shared/feedback`），不伪装已保存。
- 重试口径：资讯是非同步 GET，不进 `RadarSyncCoordinator`；传输层 P1 §3.7 单层最多 1+2 HTTP；渲染层 `maxRetries=0` 不叠加；无后台轮询/定时刷新；只有用户点重试/刷新才再发起。反馈只用 `shared/feedback` 四渠道（`StatusSlot`/`NoticeToast`/`DecisionCard`/`PayloadDialog`）；浅/深色用 `--fb-*`/`--bw-*` 令牌；错误常驻手动关闭；**禁止** `alert/confirm/showMessageBox`。

### 2.6 PR-1 明确不做（`Draft §A.7`；`C2 §1.2/§2.1`）

不做资讯归档/归档字段/页签/只读态/deadline sweep；不把资讯列表/详情落盘（无 SQLite/文件缓存/`radar-cache`）；不做本地同步 token/delta/增量游标/后台轮询/SSE/推送/离线写；不做服务端已读/跨设备同步/未读通知/桌面 toast；不做收藏/素材/进知识/AI 摘要改写/内嵌 webview/新闻源管理/全文搜索/自定义日期选择器/排序切换/批量已读/批量操作；不自己算 30/7 天窗口；不做本机时区二次过滤/日期分组；不提供自定义 limit/截断用户输入（固定 20、客户端自限 ≤50）；`newsPaging !== true` 前不发 `kind`/不发 `from/to/limit/cursor`、不调参数分支/`/v1/news/:id`、不显示假空页/假已读/假已同步；不改 P1 公告列表/详情/缓存/同步/账号桶旧规则；不改 P1 既有设计文档；不新增壳层路由/原生弹窗/第五反馈渠道。

---

## 3. PR-2 · P2-CRM-A（机会/客户只读/联系人挂 account/内嵌时间线/导入 opportunityId）

> 起点：PR-1 已合入。PR-2 的每处修改都以 §1 共享底座已存在为前提；不得修改 §1 已冻结的公共行为（只允许在 `types.ts`/`normalize.ts`/`client.ts`/`mock.ts`/`api-client.ts` 追加 CRM 部分）。契约以 `C2 §4–§8` 冻结形状为准。

### 3.1 改动文件清单（以 `Draft §D.3` 为起点，按 `C2` 冻结字段落符号）

**连接器/契约层**

1. `packages/connectors/src/tender-radar/types.ts`：
   - 阶段类型：`Stage = 'lead' | 'following' | 'bidding' | 'submitted' | 'won' | 'lost'`、`STAGES`（冻结 6 值，顺序 `lead, following, bidding, submitted, won, lost`）；`ArchiveReason`（机会层三值 `manual_abandoned|admin|deadline_passed`；tender 镜像层 `deadline_passed|manual`）；`AccountMatch = 'exact_credit' | 'exact_name' | 'created'`。
   - `OpportunityListItem`（严格按 `C2 §6.1.1` + v1.1 收口，字段恒出现）：`{ id, opportunityId, primaryTenderId, tenderId, title, stage, paused, status, archiveState, ownerId: string|null, ownerName: string|null, accountId: string|null, accountName: string|null, accountMatch: AccountMatch|null, creditCodeMissing: boolean, tenderCount: number, revision, updatedAt }`（`accountName`：`accountId=null` 时为 `null`；`tenderCount`：关联公告数=`radar_opportunity_tender` 行数，P2 恒 1，为 P3 预留；均恒出现，可直接用于列表列，不本地凑）。
   - `OpportunityDetail`（严格按 `C2 §6.1.3` + v1.1 收口）：`{ id, opportunityId, primaryTenderId, tenderId, title, stage, paused, status, stageChangedAt: string|null, archiveState, archivedAt: string|null, archiveReason: ArchiveReason|null, archiveOverride: boolean, ownerId: string|null, ownerName: string|null, accountId: string|null, accountName: string|null, account: { id, name, creditCode: string|null, revision } | null, accountMatch: AccountMatch|null, creditCodeMissing: boolean, contacts: Contact[], tenders: Array<{ id, title, isPrimary: boolean, archiveState, stage, paused, revision }>, tenderCount: number, estimatedAmount: number|null, revision, allowedNextStages: Stage[], adminRollbackStages: Stage[], createdAt, updatedAt }`（**无 `timeline` 键**；`estimatedAmount` 恒 null，桌面不显示报价区块/占位；`accountName`/`tenderCount` 恒出现，v1.1 新增）。
   - `OpportunityWriteResult`（严格按 `C2 §6.2.0`，21 键固定，可空键恒出现 null，**无 `archiveOverride`**）：`{ id, opportunityId, tenderId, revision, contentVersion, attachmentsVersion, archiveState, archivedAt: string|null, archiveReason: ArchiveReason|null, stage, paused, status, allowedNextStages: Stage[], adminRollbackStages: Stage[], ownerId: string|null, ownerName: string|null, accountId: string|null, accountMatch: AccountMatch|null, creditCodeMissing: boolean, title, updatedAt }`。
   - 旧 `/v1/tenders/*` 写回包（`POST claim`/`DELETE claim`/`POST status`）additive 类型：`opportunityId?, stage?, paused?, allowedNextStages?, adminRollbackStages?, accountId?, accountMatch?, creditCodeMissing?`（`id` 仍是 tender 既有字段；`C2 §5.6/§6.2.0`）；桌面按存在字段回填、缺失不崩。
   - `OpportunityListQuery = { scope?: 'active'|'archived'|'all'; stage?: Stage; accountId?: string; q?: string; mine?: 0 | 1; from?: string; to?: string; limit?: number; cursor?: string }`（v1.1 新增 `accountId`/`q`/`mine`，可与 `scope/stage/from/to/limit/cursor` 组合；**改任何筛选后 cursor 从头翻页**；`stage` 契约支持逗号多值，桌面 UI 只发单值 6 值或省略；`accountId` 仅由客户选择传入、不提供「未关联」过滤（不传 `accountId=null`/空串）；`q` trim 非空才发，>128 字符本地阻断；`mine` 只发 `0|1`（默认 0；开启发 `mine=1`，关闭不发或 0；**不是 `scope=mine`**）；`from/to` P2 UI 不发送；`limit` 固定 20；`cursor` opaque `(updated_at,id)`）。
   - `AccountObject`（`C2 §6.3.0` + v1.1）：`{ id, name, creditCode: string|null, creditCodeMissing: boolean, revision, aliases: Array<{ id: string; alias: string }>, createdAt, updatedAt }`；`AccountListItem`（v1.1 字段集恒出现）：`{ id, name, creditCode: string|null, creditCodeMissing: boolean, aliasCount: number, opportunityCount: number, revision, updatedAt }`（`creditCodeMissing` bool；`aliasCount` 未删别名数；`opportunityCount` 未软删机会数，0 也出现）；**仍无 `accountMatch`、无疑似重复/`pendingDuplicate`、无 `normalized_name`、无 `aliases` 数组（详情已有 aliases[]）**。
   - `Contact`（`C2 §6.3.0`，camelCase，可空字段恒出现 null）：`{ id, accountId, name, title: string|null, phone: string|null, email: string|null, wechat: string|null, isPrimary: boolean, note: string|null, revision, createdAt, updatedAt }`；`ContactWriteInput = { name?: string; title?: string|null; phone?: string|null; email?: string|null; wechat?: string|null; isPrimary?: boolean; note?: string|null }`（创建/编辑 body 键严格用 **`isPrimary`**，不是 `is_primary`）。
   - 时间线事件复用 P1 `TenderTimelineItem`（`{id, kind, occurredAt, title, detail?, actor?, actorName?, edited, payload?, visibility?}`）；事件 id 命名空间 `audit-<id>`（机会级）；新事件 payload 类型（`C2 §8`）：`StageChangedPayload = { from: Stage; to: Stage; pausedFrom: boolean; pausedTo: boolean; rollback: boolean; note?: string; tenderId: string }`、`OpportunityArchivedPayload = { reason: ArchiveReason; previousStage: Stage; archiveStateBefore: 'active'; archiveStateAfter: 'archived'; tenderId: string }`、`OpportunityUnarchivedPayload = { previousReason: ArchiveReason|null; stage: Stage; tenderId: string }`、`AccountLinkedPayload = { accountId: string; accountMatch: AccountMatch; creditCodeMissing: boolean; previousAccountId?: string }`。
   - 错误 current 类型在 §1.2（`OpportunityConflictCurrent` 18 键、`AccountConflictCurrent`、`ContactConflictCurrent`；tender current P1 + additive 三键）。
   - `ProjectSource` **不在此文件**（见第 5 项）。
2. `packages/connectors/src/tender-radar/client.ts`：新增方法（路径/方法/query/body 按 §3.2）：
   - `listOpportunities(query: OpportunityListQuery, options?)`（query 白名单含 `scope/stage/accountId/q/mine/from/to/limit/cursor`；`q` trim 空不传/`>128` 本地阻断/`accountId` 仅非空客户 id/`mine` 仅 `0|1`；主进程/连接器不做本地过滤，全部透传服务端；桌面切换任一筛选重置 `cursor` 与已加载列表）、`getOpportunity(id, options?)`、`getOpportunityTimeline(id, options?)`；
   - `updateOpportunityStage(id, body: { stage: Stage; paused?: boolean; note?: string }, options: { ifMatch: string; idempotencyKey: string })`（**`PUT /v1/opportunities/:id/stage`，不是 PATCH**；只发传入键）；
   - `archiveOpportunity(id, body: { reason?: 'manual_abandoned' }, options: { ifMatch; idempotencyKey })`（桌面 UI 恒显式 `{reason:'manual_abandoned'}`；客户端类型允许省略=服务端默认）；
   - **不**导出/不接 UI：`unarchiveOpportunity`（body `{}`；P2 桌面不做恢复入口；`C2 §6.2.4`）、账户写/别名写/删除账户/删除联系人（D12/D27；P2 桌面不接）；
   - `listAccounts(query: { q?: string; limit?: number; cursor?: string })`（v1.1 新增 `q`：trim 非空才发送，`%`/`_` 由服务端按 P1 规则转义，客户端不自行改写/不本地过滤；>128 字符本地预检阻断 0 请求，服务端 400 兜底）、`getAccount(id)`；
   - `listAccountContacts(accountId, query?: { limit?: number; cursor?: string })`（limit 1..100 默认 50；cursor `(created_at,id)`）、`createAccountContact(accountId, input, options: { ifMatch: string; idempotencyKey: string })`（`If-Match` = 父账户 revision）、`updateContact(contactId, input: ContactWriteInput, options: { ifMatch: string; idempotencyKey: string })`（`If-Match` = 联系人自身 revision）；**不实现删除联系人方法**（`DELETE /v1/contacts/:id` 仅管理员，P2 桌面不接）；
   - 写方法都必须接受传入的 `ifMatch`/`idempotencyKey` 并**不得再自动生成新 key**（P1 §5.5#6 同一约束）；旧 `/v1/tenders/*` 方法全部保持不变。
3. `packages/connectors/src/tender-radar/normalize.ts`：
   - `normalizeOpportunityListItem`/`normalizeOpportunityList`：按 `C2 §6.1.1` + v1.1 固定键解析（含 `opportunityId`/`tenderId` 双字段并存，`id === opportunityId`；缺失可空键按 null；`accountName` 可空恒出现 null（`accountId=null`→null）；`tenderCount` 非负整数（缺失/非法则字段缺失不显示、不补假 0，不本地按 `tenders[]` 计算）；`stage` 仅 6 值否则字段丢弃（显示层按 `C2 §5.5` 镜像 `status` 推导仅限缺 `stage` 异常响应，不做本地状态机）；`paused` 非 boolean 丢弃；`allowedNextStages/adminRollbackStages` 只保留 6 值内项）；**不产出 `pendingDuplicate`/平台计数**（终稿无这些字段，不解析不显示）。
   - `normalizeOpportunityDetail`：按 `C2 §6.1.3` + v1.1 固定键解析（`accountName` 可空恒出现 null、`tenderCount` 非负整数、`account` 对象/null、`contacts[]`、`tenders[]`、`archiveReason` 旧 `manual` 归一 `admin`、nullable 键恒出现 null、`estimatedAmount` 保留 null 不展示、`archiveOverride` 保留但不展示；**不解析 `timeline` 键**（即使响应多带也忽略））。
   - `normalizeOpportunityWriteResult`：按 `C2 §6.2.0` 21 键（可空恒出现 null；忽略/拒绝 `archiveOverride` 不消费；缺失字段不崩不造）。
   - `normalizeAccountObject`/`normalizeAccountList`（camelCase：`creditCode`/`creditCodeMissing`/`createdAt`/`updatedAt`/`aliases[{id,alias}]`；**不解析 `pendingDuplicate`/`accountMatch`/`normalized_name`**；`aliases` 只保留 `{id, alias}` 字符串对）；`normalizeAccountListItem` 按 v1.1 只保留 `{id, name, creditCode, creditCodeMissing, aliasCount, opportunityCount, revision, updatedAt}`（`creditCode` 可空 null；`creditCodeMissing` bool 缺失按 false 防御；`aliasCount`/`opportunityCount` 非负整数，0 保留；不本地计算计数）。
   - `normalizeContact`/`normalizeContactList`（camelCase `isPrimary`/`createdAt`/`updatedAt`/`accountId`；`phone/email/wechat/title/note` 可空 null；不把联系方式写入任何错误消息/日志）；`normalizeContactWriteResult`（= contactObject）；联系人/账户列表信封 `{items, page:{hasMore, cursor?}}`，`page.cursor` 仅 `hasMore===true` 出现。
   - 时间线：`normalizeTimelineItem` 保留新 kind 与 `payload`；新事件缺 `title` 时按 `C2 §8` 表用固定 `title` 兜底（`阶段变更`/`阶段回退`/`商机归档`/`商机恢复`/`关联客户`，不丢弃事件）；未知 kind 保留（不丢弃、不使整条时间线失败）；未知 payload 字段忽略；事件 id 原样保留（`audit-<id>` 不改写、不解析短 id）。
   - 列表/详情顶层数组防御（解析健壮性）：若收到数组按 items 容错、`hasMore:false`，不据此做能力判定；改筛选后 cursor 重置由渲染层状态机负责（不在 normalize）。
4. `packages/connectors/src/tender-radar/mock.ts`：P2 CRM fixtures 全部按 `C2` + v1.1 冻结形状：`crm:true/false` 与 `newsPaging` 组合；机会列表 `{items:[opportunityListItem], page:{hasMore,cursor?}}`、`scope=active|archived|all`、`stage` 单值/逗号多值筛、`accountId` 筛、`q`（title/主公告 title contains，`%`/`_` 转义；>128→400）、`mine=0|1`、`from/to`、`limit` 1..100（400 fixture）、`cursor`、排序 `updated_at DESC, id DESC`（fixture 有 `updatedAt`）；列表项含 v1.1 `accountName`（可空 null）与 `tenderCount`（恒出现，P2 恒 1）；机会详情 §6.1.3 + v1.1 全字段（无 timeline，含 `accountName`/`tenderCount`）、`accountId` null/非空、`accountMatch` 三值+null、`creditCodeMissing`、`contacts[]`、`tenders[]`、`archiveReason` 三值+遗留 `manual` 归一 `admin` fixture、`archiveOverride`；写成功回包 §6.2.0 21 键（可空 null 恒出现、无 archiveOverride）；409 `REVISION_CONFLICT`/`TENDER_ARCHIVED`/`TENDER_DELETED` 的 `current` 18 键（含 `allowedNextStages/adminRollbackStages`）、409 `STAGE_TRANSITION_INVALID` 带 `error.allowedNextStages` 与 `current`、422 `PAUSED_REQUIRES_FOLLOWING`（无 current）、428 带 current；账户/联系人 409/428 current 各自形状；409 `ACCOUNT_CONFLICT` 两种 message；账户列表 fixture 含 `q` 搜索（trim 空不过滤、name/credit_code/别名 contains、>128→400 `VALIDATION_ERROR`）与列表项 `{id,name,creditCode,creditCodeMissing,aliasCount,opportunityCount,revision,updatedAt}`（**无 pendingDuplicate/accountMatch**）；账户详情 `accountObject` 含 `creditCodeMissing`、`aliases[]`，无 opportunities/accountMatch/pendingDuplicate；联系人列表分页 `{items,page}` limit 50/cursor、写回包 contactObject（isPrimary camelCase）；机会列表响应 fixture **不含 `counts`/`stats` 字段**（漏斗摘要不显示；无 `/v1/opportunities/stats` 路由 fixture/请求）；时间线顶层数组含旧四类 + `stage_changed`（含 only-paused-flip `from=to=following`、rollback true/false、note）、`opportunity_archived`（三原因+旧 manual→admin fixture）、`opportunity_unarchived`、`account_linked`、`audit-<id>` id、未知 kind、缺 title 新事件；`/v1/tenders` 列表/delta additive `opportunityId/stage/paused`（无账户字段）与详情 additive `allowedNextStages/adminRollbackStages/accountId/accountMatch/creditCodeMissing`；`POST /v1/tenders/:id/claim` additive 回包；账户软删后机会投影 `accountId=null/account=null/accountMatch=null/creditCodeMissing=false/contacts=[]` fixture；`/v1/opportunities/:id/contacts` 404 fixture（桌面不调用）；列表无平台计数字段（不显示漏斗摘要）fixture。

**Electron 主进程**

5. `apps/desktop/shared/bid-project/project-store.ts`：`ProjectSource` additive `opportunityId?: string`；`normalizeSource` 保留（非空 trim 字符串，缺省/空/非字符串丢弃，旧项目不重写不编造）；`project-store` 其他字段/写入路径不变；判重仍只看 `targetTenderId`。
6. `apps/desktop/electron/main/chat-session-titles.ts`：`sourceTag` round-trip 保留 `opportunityId`（与 `accountId/snapshot` 同样白名单保留；不参与 tag 文本）。
7. `apps/desktop/electron/main/bid-import.ts` / `tender-handoff.ts` / `ipc.ts`：
   - `bidImportTender`/`bidImportLookup`/`bidImportLookupBatch` 语义不变（唯一判重键 `targetTenderId`、账号归属 `source.accountId`、`snapshot`、旧 local 认领、打开已有项目零网络全部按 P1 §8）。
   - 从机会详情导入：请求可携带平台已提供的 `opportunityId`（写进 `source.opportunityId`）；`targetTenderId` 必须是真实公告 id（多公告机会必须由用户在 UI 选定一条公告；**禁止**合成/复用 opportunity id 作 targetTenderId）——`bid-import` 入口只接受 `targetTenderId` 与可选 `opportunityId`，若传入 `targetTenderId === opportunityId` 或被判定非公告由 UI 前置阻断（请求 0），主进程仍按既有 `GET /v1/tenders/:id` 核实步骤（P1 流程不变）；`snapshot` 仍只从公告核实响应构造，不存阶段/归档。
   - 判重命中（当前账号已有同 `targetTenderId` 项目）走 P1 冲突/打开已有逻辑，不自动新建/覆盖；已存在旧项目无 `opportunityId` 时不因新导入改写/补写（判重命中只打开已有）。
   - 机会转派/客户归并不改已有标书项目的 `source.accountId`（桌面不新增转派/归并入口）。
8. `apps/desktop/electron/main/external-service-registration.ts`：
   - rendererAction 白名单/`exactKeys`/header 校验按 §3.6 表格实现（`opportunity.stage`、`opportunity.archive`、`account.contact.create`、`contact.update`）；**不**注册 `unarchive`/`POST/PATCH/DELETE accounts`/别名写/`DELETE contacts`/`/v1/opportunities/:id/contacts`/admin 路径。
   - **B4/B3/B5 落点**：按 §1.2① 在 `tenderRadarRendererAction` 取得 `result` 后调用 `finalizeOpportunityWrite(rt, accountKey, opportunityId, action, result)`（新增 `radar-opportunity-write.ts` 或同模块；从路径提取 opportunityId；不受 `targetTenderId` 路径门限制）；成功调 `lifecycle.applyOpportunityWriteResponse`，409/428 机会 current 调 `lifecycle.applyOpportunityConflictCurrent`，`TENDER_DELETED` 调 `lifecycle.markTenderDeleted`（删行+tombstone+附件清理，**不走 patch-only**），404 不删行；账户/联系人写不触发 tender 缓存后处理。
   - **B7**：`stripIfMatch`（`external-service-registration.ts:414-418`）对四个 P2 写 action 显式排除（`!P2_WRITE_ACTIONS.has(action)`），`crm:true+lifecycle:false` 也保留 `If-Match`；旧 P1 写保持原有 strip 行为。
   - 公共错误信封/四类 current/冲突 helper 调用 §1.2；写请求自动重试 0 次；主进程不得用缓存 revision 替换 `If-Match`，不得对 P2 新写做本地目录 404/409/428 预检拦截（BLOCK 8 原则）。
   - 工具通道：P2 默认不新增模型工具/不放宽工具权限；`news.list` 保持无参；如实现给模型新增机会**只读**工具，须走 P1 工具通道规则（只读、不新增写能力、不绕过权限/身份）；P2 最小范围=不加新工具。
9. `apps/desktop/electron/main/external-service.ts`：§1.2（四类 current/`allowedNextStages` 透传、读 403 分支覆盖 `/v1/opportunities*`、`/v1/accounts*`、`/v1/contacts*`）；不新增表/缓存；非同步 GET 时间线/机会详情/客户/联系人走传输层单层重试；不把 304 当空数据。
10. `apps/desktop/electron/main/radar-lifecycle-service.ts`（或 `applyConflictCurrent` 所在模块）：§1.2 `applyOpportunityConflictCurrent`；机会写成功回填时复用现有 `upsert`/广播：按 §6.2.0 回包更新 `radar_tender.payload_json` additive `opportunityId/stage/paused/archiveState/archivedAt/archiveReason`（公告行原因按 §1.5 镜像 P1 两值）+ `revision` + `owner.../account...` 可用字段，`detail_revision=NULL`（P1 §5.2/BLOCK 1），广播 `radar-cache-changed`；多公告同 revision 镜像由平台完成（`C2 §4.3`），桌面不为 P2 新增同步桶/游标；`GET /v1/tenders/:id` 详情 additive `allowedNextStages/adminRollbackStages/accountId/accountMatch/creditCodeMissing` 可在详情读取时透传到渲染层（P1 详情已走 `GET /v1/tenders/:id`，只做 normalize 保留）。
11. `apps/desktop/electron/main/radar-lifecycle-db.ts`：**不改表结构/schema 版本**（无 CRM 表/列）；`payload_json` 透传 additive 字段；不新增 CRM 本地 SQLite/离线读。
12. `apps/desktop/electron/main/tender-radar-personal-store.ts`：**不改**账号桶 schema（newsRead 已在 PR-1）；不新增 CRM 存储；不碰本机密封联系人（`local-contact-card`/`personal.contact.delete` 既有逻辑保留，不自动上传/不合并）。
13. `apps/desktop/electron/main/radar-capability-probe.ts`：仅使用 §1.1 已加的 `crmEnabled`（capability additive/两个 helper 在 PR-1 共享底座完成；PR-2 不重复改接口，按 §0.1 顺序执行）。

**渲染层（tender-radar surface）**

14. `apps/desktop/agents/tender-radar/surface/index.tsx`：
    - P2 二级导航（`招标雷达` surface 内、跑马灯下方；不改壳层顶栏/左栏/会话模型）：`crmEnabled` 时显示 `机会`（默认）、`公告`（P1 列表保留）、`客户`；`crm !== true` 时**整块 P2 CRM 导航/页面/请求都不出现**（保留 P1 公告列表与旧状态 UI，默认仍 P1 列表，不显示空壳页）；`capability_unknown` 同 `crm !== true`；`/v1/me` 已确认 `crm:true` 才切默认 `机会`；切账号重新按新账号快照决定导航/默认页，清空机会/客户/联系人/时间线/详情状态和进行中 epoch（N-A 模式）。
    - 机会/客户/联系人/时间线读取状态机（加载/成功空/失败/离线，区分未加载/空/失败）；写流程状态（`pendingWrite` 打开模态捕获 `expectedRevision`/`expectedArchiveState`/预生成 `idempotencyKey`；`WriteGate` 只包请求函数；单飞；不自动重放；成功后按统一回包一次回填并关闭模态；失败保留输入/草稿）。
    - 机会详情打开时读取：`GET /v1/opportunities/:id`（详情，不内嵌 timeline）、`GET /v1/opportunities/:id/timeline`（独立端点）；联系人数据可来自详情 `contacts[]`；账户详情页单独 `GET /v1/accounts/:id` + `GET /v1/accounts/:id/contacts`；`accountId=null` 时不调联系人接口、不调 `/v1/opportunities/:id/contacts`；本地标书项目查判重（`bidImportLookup`/`bidImportLookupBatch` 本地，零雷达网络）；归档机会仍可读详情/时间线/联系人（只读）。
    - 机会详情打开且无缓存时显示加载；详情失败保留已显示内容 + `机会读取失败：{原因}` + `重试`/`关闭`；离线且无本次会话数据 `当前离线，暂时无法读取平台数据` + `重试`（不显示空态、不落盘假缓存）；所有写按钮离线 disabled + title `当前离线，联网后才能提交`（请求路径 gate/前置检查拦截，请求 0）。
    - v1.1 确认 P2 不提供漏斗计数（`GET /v1/opportunities` 无 `counts`/无 stats 端点）：**不渲染漏斗摘要条（整块隐藏、不占位、不读取未冻结字段、不用已加载局部页自算、不请求任何 stats 端点）**。
    - 筛选状态机（机会列表/客户列表）：任一筛选变更（stage/scope/accountId/q/mine/客户搜索）**重置 cursor 与已加载列表**后从首屏请求；旧筛选的晚到响应按 epoch/请求序号丢弃，不得覆盖新筛选列表。
15. `apps/desktop/agents/tender-radar/surface/components/radar-list.tsx`：保留 P1 `RadarList` 公告列表/搜索/归档分段/已移除计数条/已导入打开/本机手动商机行为不变；新增 additive：公告行若带 `opportunityId/stage/paused`（来自 P1 缓存/capsule additive 字段）显示阶段小徽标 + `following && paused` 附 `已暂停` 标记，点击机会徽标/跳转进机会详情（只读；不把机会层阶段/客户逻辑塞进公告缓存行、不改变公告筛选/搜索/分页）；`opportunityId` 缺失/null（异常兜底）不显示徽标；`allowedNextStages/accountId/accountMatch/creditCodeMissing` 不在公告列表期待（终稿列表/delta 不返回）；`archiveState` 是机会镜像（`C2 §4.3`）。
16. **新增** `apps/desktop/agents/tender-radar/surface/components/radar-opportunities.tsx`：机会工作台（列表 + 筛选 + 归档分段 + 分页）。**列（按 `opportunityListItem` 终稿 + v1.1 字段，恒出现字段直接展示、不拉详情/不本地凑）**：阶段徽标（`following+paused` 附 `已暂停`）、标题（`title`）、客户列（`accountName`：非空显示客户名；`accountId === null`（`accountName=null`）显示 `未关联客户`；**不显示 accountId 原文、不逐行拉客户/机会详情补名**）、关联公告数（`tenderCount`，直接展示平台数值，不本地按 `tenders[]` 算）、负责人/认领（`ownerId === null` → `未认领`；否则 `ownerName` 优先，缺失 → `已认领（其他成员）`，不渲染短 userId）、更新时间（`updatedAt`，与排序一致）。筛选（v1.1 恢复，参数名严格照终稿，可任意组合）：阶段 `全部/线索/跟进/投标中/已投标/已中标/未中标`（6 值单值；无 `已暂停` 项；`全部` 不发 `stage`）；客户筛选（下拉数据来自客户列表只读接口 `GET /v1/accounts`（已加载客户列表或打开下拉时拉取，不新造接口）；选中客户→`accountId=<id>`；清空不传；**不提供「未关联客户」过滤**，不传 `accountId=null`/空串；客户数据加载失败只给可读错误，不阻断其它筛选）；关键词搜索框（`q`，trim 非空才发，>128 字符本地预检阻断请求 0 + 提示，服务端 400 兜底；`%`/`_` 不客户端转义，服务端按 P1 规则处理；不清空已选其他筛选）；仅我负责开关（开启 `mine=1`，关闭发 `mine=0` 或不传，缺省 0；**发送的是 `mine` 参数，不是 `scope=mine`**）；归档独立分段 `活跃/已归档`（`scope=active|archived`，默认 `active`）；**任何筛选变更（stage/scope/accountId/q/mine）重置 cursor 与已加载列表后从首屏请求**，旧筛选晚到响应丢弃（epoch/序号）。排序 `updated_at DESC, id DESC`（服务端）；cursor opaque；翻页重复按 `opportunityId` 去重；漏行下次刷新修正；首屏 `limit=20`；`加载更多`（loading `加载中…` disabled）；不编造总数。顶部**无漏斗摘要**（v1.1 确认无 counts/无 stats 端点；整块不渲染、不占位、不请求 stats、不前端自算）。空态 `还没有机会` + 小字 `机会来自平台同步；可在「公告」查看公告，或手动录入本机商机。` + `查看公告`/`刷新`；搜索/筛选成功空可给 `没有符合条件的机会` + `清除筛选`（不冒充平台无数据）；加载失败 `机会读取失败：{原因}`（保留已加载内容）+ `重试`/`关闭`；离线无数据 `当前离线，暂时无法读取平台数据` + `重试`；400 `VALIDATION_ERROR` 常驻可读提示 + `关闭`（不是空态、不重试）。
17. **新增** `apps/desktop/agents/tender-radar/surface/components/radar-opportunity-detail.tsx`：机会详情骨架按 `Draft §B.3` 区块顺序并按 `C2 §6.1.3` 字段落实现，**无报价/平台投标文件/投标记录区块、无占位**（`estimatedAmount` 恒 null 不显示）：
    - ① 头部：标题；客户名（优先详情 `account.name`，其次 `accountName`；`accountId != null && account != null` 时可点击进客户详情；`accountId === null` 或账户已软删投影 null 时显示 `未关联客户`，不可点）；阶段 pill（`following+paused` 附 `已暂停`，不是阶段值）；`已归档` 徽标（若有）；负责人/认领（`ownerName` 优先，否则 `已认领（其他成员）`，不渲染短 userId）；更新时间 `updatedAt`（`stageChangedAt` 可选不强制显示）；`刷新`。**客户匹配提示（仅机会详情/写回包/认领回包/tender 详情有，客户列表/详情只有 `creditCodeMissing` 无 `accountMatch`）**：`accountMatch=exact_credit` → `客户按统一社会信用代码精确匹配`；`exact_name` → 固定 `客户信息由平台按名称精确匹配建立，待管理员核实/可归并`；`created` → `客户由平台按名称新建，待管理员核实/可归并`；`creditCodeMissing=true` 追加 `统一社会信用代码缺失` 小标记；`accountMatch=null` 不显示匹配提示，不编造。
    - ② 归档固定横幅（仅 `archiveState==='archived'`，流内固定位置）：复用 P1 `ARCHIVED_BANNER_NOTE` 原文与样式（`仍可查看详情、原文、附件与时间线；可回填中标结果、追加批注、提交反馈和导出；不能认领、推进状态或生成新详评。`，不私改「状态」二字）；归档原因显示映射按 §1.5 机会层：`manual_abandoned`→`主动放弃`、`admin`→`管理员归档`、`deadline_passed`→`截止已过（自动归档）`（旧 `manual` 已在 normalize 归一 `admin`）；原因为 null 不显示原因段；未认领归档（`ownerId===null` + 归档）+ 结果回填前固定提示 `只有认领人或管理员（可代管理）可以回填这条商机的中标/未中标结果。`（不依赖当前账号角色/ID）。
    - ③ 阶段卡：当前阶段中文标签 + `已暂停` 标记（仅 `following && paused===true`）；目标阶段按钮**只渲染 `allowedNextStages`**（服务端按当前用户+stage+archiveState+权限计算；归档态为 `{won,lost}\{当前}` 或 `[]`，未认领普通用户 `[]`）；`adminRollbackStages` 非空时单列分组 `管理员回退`（仅管理员且 active 时非空；普通用户恒 `[]`；算法为服务端 `stage_order < 当前` 升序，**桌面只透传渲染，不自算**；归档/`lead`/普通用户为 `[]`）；不硬编码迁移表、不自算谁能回退；归档态非结果阶段入口不渲染/不可用并显示 `已归档 · 仅可回填中标/未中标结果`；`lost` 只表示未中标，`放弃` 走 `放弃并归档`（不提供 `lost` 冒充放弃）；不提供暂停/恢复独立写按钮（P2 UI 不发送 `paused` 字段，仅标记服务端 `paused`）；点击正常目标/管理员回退/结果回填/放弃归档均走 `ConfirmModal`，文案按 §3.5 表（管理员回退正文注明记录审计并在时间线标记管理员回退）；写请求细节 §3.6。
    - ④ 结果回填区：`回填中标结果/未中标结果` 与阶段按钮选 `won`/`lost` 触发同一确认；`note` textarea `结果说明（选填，≤4000 字）`（不设会按 UTF-16 截断的原生 4000 限制）；提交前 trim 后按 Unicode 码点 ≤4000 本地预检，超限阻断请求 0 显示 `结果说明不能超过 4000 字`；服务端 400 兜底；新端点 body 放 `note`；归档态仅 `won/lost` 可提交（由 `allowedNextStages` 体现），其余入口禁用/不渲染；同 stage 且 paused 无变化写入为服务端 200 no-op（按成功回填当前态处理）；P2 不显示投标记录/平台投标文件区块也不占位。
    - ⑤ 关联公告区（`tenders[]`，终稿摘要字段仅 `{id, title, isPrimary, archiveState, stage, paused, revision}`）：每条卡片标题、主公告标识（`isPrimary`）、公告镜像 `archiveState`、阶段/已暂停徽标、`revision`；**不显示未提供的采购人/截止/contentVersion**（终稿列表摘要无这些字段；不额外对每条发 `GET /v1/tenders/:id`；用户点击公告卡进入 P1 公告详情后由 P1 详情读取展示原文/采购人/截止/附件/详评/批注，复用既有 `RadarDetail`，不复制公告事实）；多公告显示说明 `多条公告由平台归并到同一机会`（只读，不做合并/拆分 UI）；同时保留提示 `客户：{account.name 或 未关联客户}` 与 `原始采购人保留在公告中，客户归并由平台完成`（原始采购人值在 P1 公告详情可见）。
    - ⑥ 联系人区（**B9 桌面产品规则，写死；不是平台能力位/可写性字段**）：**机会详情页联系人区始终只读展示**（无论 active/archived）：消费详情 `contacts[]`（`contactObject[]`，服务端顺序 `created_at ASC, id ASC`），显示 `name` 必填 + `title/phone/email/wechat/isPrimary/note` 可空，按平台返回原样展示（不二次脱敏/拼装，不在日志/错误文案打印联系方式值）；**不显示新增/编辑按钮、表单或删除入口，0 次联系人写请求（POST/PATCH/DELETE 均 0）**；`accountId=null`（含账户软删投影）→ 固定 `该机会尚未关联客户，暂不能添加联系人`，不显示管理入口；已关联客户 → 空态 `还没有联系人`；提供只读说明/跳转 `在客户详情中管理联系人`（点击切到客户详情页，非写请求）；归档机会额外固定只读说明 `已归档机会的联系人仅供查看；新增或编辑联系人请在客户详情页操作。`（普通 active 机会也遵守『联系人新增/编辑只在客户详情页提供』，不在此页放置写入口）；**联系人新增/编辑唯一入口 = 客户详情页联系人区**（§3.1#18/§3.6B）；**不做删除联系人入口**（`DELETE /v1/contacts/:id` 仅管理员软删，P2 桌面不接；见 §3.7 与 §6.3 D27 处置）；**本地密封联系人隔离**：既有本机联系人（`local-contact-card`）不自动上传、不与平台联系人合并；仍有本机联系人时折叠显示在 `本机联系人（仅本机）` 区块（保留现有删除本机联系人流程），文案 `本机联系人不会自动同步到平台客户；需要共享请在平台联系人中重新录入`，无一键上传。
    - ⑦ 标书项目区：按 `source.targetTenderId` 与 additive `source.opportunityId` 查当前账号项目（沿用 P1 账号归属与判重；**本地查询零雷达网络**），找不到显示未导入；`已导入标书 · 打开`（零雷达网络 `openAgentSession`，不作为新请求）、`导入到标书写作`；多公告机会必须先选具体公告（`targetTenderId` 始终真实公告 id，绝不合成 opportunity id；平台返回唯一 primary 时也显示公告标题供确认）；导入走 P1 `bidImportTender` 流程不变（`targetTenderId` 判重、`snapshot` 来自 `GET /v1/tenders/:id`、旧 local 认领、账号归属）；已有同 `targetTenderId` 项目走 P1 打开已有/冲突，不自动新建/覆盖；不做平台投标文件区块/上传/占位；不自动上传本地标书文件。
    - ⑧ 活动时间线区：消费独立端点 `GET /v1/opportunities/:id/timeline`（顶层数组，P2 不分页，不读详情内嵌 `timeline[]`——详情无该键）；事件形状 `{id, kind, occurredAt, title, detail?, actor?, actorName?, edited, payload?, visibility?}`，排序按服务端 `occurredAt DESC, id DESC`（不本地重排）；事件 `id` 原样作 key（机会级 `audit-<id>`）；同一事件按 `id` 去重防御（保留首次/服务端顺序）；空态 `还没有活动记录`（仅成功空数组）；失败常驻 `时间线读取失败：{原因}` + `重试`（保留已知内容，不冒充空）；404 按不可见处理（不冒充网络错）；归档机会 200 可读。渲染复用 P1 并补新事件（§3.5）。
    - ⑨ P1 能力跳转：指向关联公告详情入口看 `团队详评/批注/原文/附件/历史 L3/相似案例`（机会详情不新建第二套批注/附件存储）。
18. **新增** `apps/desktop/agents/tender-radar/surface/components/radar-accounts.tsx`：客户列表/详情（**只读**，无新建/编辑/合并/疑似重复确认/别名编辑按钮/表单）：
    - 列表 `GET /v1/accounts`：参数 `q`（v1.1 新增，trim 非空才发，>128 字符本地预检阻断 0 请求 + 可读提示，服务端 400 兜底；`%`/`_` 不客户端转义，服务端按 P1 规则处理；搜索框走平台 `q`，不做本地过滤/假搜索）+ `limit`（桌面固定 20）+ `cursor`；行按 `accountListItem` 显示 **显示名 `name` + 统一社会信用代码（`creditCode` 非 null 才显示，null 不显示 `未知`）+ 信用代码缺失标记（`creditCodeMissing=true` 显示 `统一社会信用代码缺失`）+ 别名数（`aliasCount`，0 也显示）+ 关联机会数（`opportunityCount`，0 也显示）+ 更新时间 `updatedAt`**；**仍不显示 `accountMatch`、不显示/不解析疑似重复标签与 `pendingDuplicate`（D9）**；排序 `updated_at DESC, id DESC`（服务端）；搜索/改查询重置 cursor/列表（旧响应丢弃）；服务端分页 `加载更多`（`{items,page}`，cursor 仅 hasMore 出现）；不编造总数；空态：默认成功空 `还没有客户` + 小字 `客户由平台按公告采购人归并生成；疑似重复由管理员确认。` + `刷新`；搜索成功空 `没有匹配的客户` + `清除搜索`（不是默认空态）；加载失败 `客户读取失败：{原因}`（保留已加载内容）+ `重试`/`关闭`；离线无数据 `当前离线，暂时无法读取平台数据` + `重试`；400 可读提示 + 关闭。
    - 详情 `GET /v1/accounts/:id`（`accountObject`）：头部显示名（`name`）+ 统一社会信用代码（`creditCode`，null 不显示）+ `creditCodeMissing=true` 显示 `统一社会信用代码缺失` 标记；基本信息：客户名、统一社会信用代码、可逆别名只读列表 `aliases[{id,alias}]`（只读，无编辑/删除/新增别名入口；**不显示规范化全称**——`accountObject` 无该字段）、创建/更新时间；**不显示 `accountMatch`、不显示/不解析疑似重复标签**（账户对象无 `accountMatch`/`pendingDuplicate`；`accountMatch` 匹配提示只在机会详情/写回包/认领回包/tender 详情展示）；**关联机会列表（v1.1 恢复）**：用 `GET /v1/opportunities?accountId=<id>&scope=all&limit=20` 分页查询（`scope=all` 覆盖 active∪archived，行内可显示归档徽标；客户端不本地过滤；分页 `加载更多` 带 cursor；不本地凑、不编造总数；点击行打开对应机会详情（用返回的 `opportunityId`）；加载中 `正在加载关联机会…`（`StatusSlot`）；成功空 `这个客户还没有关联机会`（仅成功空）；失败 `机会读取失败：{原因}` + `重试`/`关闭`（保留已加载内容，不冒充空）；离线无数据 `当前离线，暂时无法读取平台数据` + `重试`；不显示占位/不把空态当失败）；关联联系人（**唯一新增/编辑入口**；复用联系人组件/接口 `GET/POST /v1/accounts/:id/contacts`、`PATCH /v1/contacts/:id`，分页 limit 默认 50/cursor，`created_at ASC, id ASC`；空态 `还没有联系人` + `添加联系人`；`isPrimary=true` 写入成功后本地把同 account 其它联系人置 `isPrimary=false` 并按 `createdAt ASC, id ASC` 重排本条/列表，`isPrimary=false` 只更新本条（不二次 GET，B8））；原始采购人说明 `公告中的原始采购人名称保留在公告层，不因客户归并而改写。`；**不做客户级时间线聚合**（点击不到客户级时间线；机会时间线只在机会详情；P3 才做全局/客户时间线）；详情 404（不存在/软删）→ 常驻 `这个客户不存在或已下线` + `返回列表`/`关闭`（不显示空态/不冒充网络错）；加载失败 `客户读取失败：{原因}`（保留已显示内容）+ 重试/关闭。
19. `apps/desktop/agents/tender-radar/surface/components/radar-detail.tsx`：P1 公告详情全部保留（原文/团队详评/批注/附件/时间线/相似案例/导入标书/归档只读矩阵）；**公告详情时间线 additive 兼容**：`/v1/tenders/:id/timeline` 也并入关联机会的机会级事件（同事件 id `audit-<id>`，按 id 去重、不本地重排）；新事件 `stage_changed`/`opportunity_archived`/`opportunity_unarchived`/`account_linked` 渲染同 §3.5（回退徽标、归档原因中文映射、`account_linked` 按 `accountMatch` 显示匹配说明、不展示技术 code 原文）；未知 kind 兜底显示（actor + 时间 + 通用「其他动态」文案，不丢弃、不让整条时间线渲染失败）；`archiveReason` 按 tender 镜像层展示（`manual`→`管理员归档` + 兼容别名 `手动归档`；不反推 `主动放弃`）；tender 详情 additive `allowedNextStages/adminRollbackStages/accountId/accountMatch/creditCodeMissing` 可回填客户匹配提示/阶段按钮（若详情页展示阶段入口则只照服务端字段，不自算）；`POST /v1/tenders/:id/claim` 成功回包 additive 账户三项可回填关联客户提示；不新建第二套批注/附件；归档文案与 P1 一致。
20. `apps/desktop/agents/tender-radar/surface/components/radar-forms.tsx`：扩展 `ConfirmModal` 承载阶段变更/结果回填/放弃归档/联系人新增/编辑（复用 P1 骨架、校验、焦点返回/遮罩/Esc 可关/×；不新建原生弹窗）；复用 P1 `WriteGate`；联系人表单字段 `name`（必填，trim 后 1..128 字符，不设会截断的原生长度限制）与可选 `title`(≤128)/`phone`(≤64)/`email`(≤256)/`wechat`(≤128)/`isPrimary`(boolean)/`note`(≤1024)；编辑时清空可空字段发送 `null`（或空串由服务端归一 null）；不在错误文案/日志打印联系方式值；**不提供删除联系人确认框**（见 §3.7）。
21. `apps/desktop/agents/tender-radar/surface/model.ts`：
    - `Stage` 6 值/中文标签（`线索/跟进/投标中/已投标/已中标/未中标`）/阶段筛选顺序（`全部` + 6 值；**无 `已暂停` 筛选项**）；`STAGE_FILTER_LABELS`；缺 `stage` 异常响应的旧 `status` 镜像推导仅 `new→lead`/`following→following`/`paused→following+paused=true`/`won→won`/`lost→lost`（单标签；tooltip `旧状态字段：已暂停，按阶段规则显示为跟进`，不并列第二套控件；`bidding`/`submitted` 在旧 status 都镜像 `following`，无从推导，仅异常兜底）；`STATUS_FILTER_LABELS`/`FilterStatus` 仅 legacy 路径继续使用（`paused` 只在旧控件出现；P2 阶段 UI 不出现 paused 阶段/筛选/下拉）；
    - `accountMatchCopy(accountMatch, creditCodeMissing)`（`accountMatch` 只用于机会列表/详情/写回包/认领回填/tender 详情；`creditCodeMissing` 也用于客户列表/详情标记）；`tenderArchiveReasonLabel(reason)` / `opportunityArchiveReasonLabel(reason)`（拆两个函数，§1.5 两层；`tenderArchiveReasonAlias('manual')='手动归档'`）；`applyContactWriteLocal(contacts, contactObject)`（B8：`isPrimary=true` 时同 account 其它条置 false 并按 `createdAt ASC, id ASC` 排序；false 只替换本条；不本地造 createdAt/id）；`newsPublishedAt(value)` 同 §2；`ownerDisplay(ownerName, ownerId)`（不渲染短 userId）；`opportunityTitle`、`opportunityEmptyCopy`、`opportunityUpdatedAt`、`opportunityClientCol(accountId, accountName)`（`accountName ?? 未关联客户`）、`accountDisplayName`、`accountListCols(item)`（`name/creditCode/creditCodeMissing/aliasCount/opportunityCount/updatedAt`）；`timelineKindLabel`/`timelineEventDetail(event)`（新事件四类 + 旧类 + 未知兜底 `其他动态` + 仅 paused 翻转的 `stage_changed` 显示 `暂停状态：{已暂停/未暂停}` + rollback 徽标 + 机会归档原因用 `opportunityArchiveReasonLabel` + accountMatch 说明）；`buildOpportunityTimeline(events)`（机会详情专用：**保持服务端 `occurredAt DESC, id DESC` 顺序，不调用 `buildChangeFeed` 的时间排序，不本地重排**；事件 key = `normalizeTimelineItem` 产出的 `event.id`，缺 id 时用其确定性 fallback `${kind}-${occurredAt ?? ''}-${title}`（fallback title 见 §3.5），**不用数组下标**；重复 id 保留首条/按服务端顺序去重）；`buildChangeFeed`（公告详情 P1 既有）新增四类新 kind 分支与未知 kind 统一 `其他动态` 标题（不展示原始未知 title；保留 event.id 作 key；既有 P1 排序/合并语义不变）；`writeConfirmCopy` 扩展（阶段/回退/归档/联系人；不私改 P1 已有的 `status` 文案结构）；**不新增漏斗计数辅助**（v1.1 确认无 counts/无 stats 端点，不显示漏斗摘要）；客户搜索/关联机会由平台 `q` 与 `GET /v1/opportunities?accountId=` 提供，模型层不本地过滤/不本地计数。
22. `apps/desktop/agents/tender-radar/surface/api-client.ts`：§1.2 新码/四类 current/`allowedNextStages` 透传 + `CODE_COPY`/`describeFailure`；§1.3 action 路由表追加；新方法封装（不绕过 `request()`）；读 403/401 语义沿用 P1；错误卡复用 `shared/feedback`。
23. `apps/desktop/agents/tender-radar/surface/components/use-bid-import.ts` / `surface/bid-import.ts`：机会详情导入入口复用（多公告先选公告；`targetTenderId` 真实公告 id；不改变 P1 主进程提交点/零网络打开/账号归属规则）。
24. `apps/desktop/agents/tender-radar/surface/radar.css`：机会/客户/联系人/时间线/客户匹配提示样式，只用现有/`--fb-*`/`--bw-*` 令牌，不硬编码浅色值。
25. `apps/desktop/agents/tender-radar/surface/personal-store.ts`：不改本机联系人逻辑（保持既有本机密封联系人不与平台联系人合并）；不新增 CRM 存储。
26. `apps/desktop/agents/tender-radar/security/roles.yaml` / `agent/tools.yaml` / `capabilities.ts`：**P2 不改**（不新增任何模型工具、不放宽工具权限/角色；机会/客户仅 UI 读取通道）。
27. **不改**：`tender-radar-personal-store.ts` 账号桶 schema（PR-1 已定）；`radar-lifecycle-db.ts` 表结构；P1 既有设计文档；`Draft`。

**测试（新增）**：`packages/connectors/test/tender-radar-p2-crm-contract.test.ts`、`apps/desktop/test/radar-p2-crm-main.test.ts`、`apps/desktop/test/radar-p2-crm-ui.test.tsx`、`apps/desktop/test/radar-p2-crm-project-import.test.tsx`（矩阵见 §5.2，终稿 §9.7 映射见 §5.4）。

### 3.2 对外契约（严格按 `C2 §6` 冻结形状；不自创字段）

**能力位**

- `GET /v1/me` → `capabilities{lifecycle,delta,annotations,writeIdempotency,newsPaging,crm}` 六键恒出现（true/false）；旧服务端只回 4 键 → 缺的 `newsPaging/crm` 视为 false；`GET /v1/me` 在 `requireRadarAccess` 之前（无雷达读权限的登录用户也可读）。桌面不靠列表是否为空猜能力、不做「先发一次试 404」探测。

**机会读**

| 端点 | 查询 | 回包（消费字段，按 `C2 §6.1.1/§6.1.3`） | 错误/约束 |
|---|---|---|---|
| `GET /v1/opportunities` | `scope?` = `active|archived|all`（缺省 `active`；桌面分段发 `active`/`archived`，客户详情关联机会发 `all`）；`stage?` = 6 值（契约可逗号多值，桌面 UI 只发单值或省略；无 paused）；`accountId?` = string（v1.1；过滤 `opportunity.account_id`；仅客户筛选选中时发送，空串/超长服务端 400；**不提供「未关联」过滤**，不发送空串/null 语义）；`q?` = string（v1.1；对 `opportunity.title` 与主公告 title contains，服务端按 P1 规则转义 `%`/`_`；trim 空不发送；>128 字符本地预检阻断 0 请求 + 服务端 400 兜底）；`mine?` = `0|1`（v1.1；缺省 0；`1`=仅我负责 `owner_id=me`；**不是 `scope=mine`**）；`from?`/`to?` = `YYYY-MM-DD`（Asia/Shanghai 半开，过滤 `updated_at`）或 RFC3339（P2 无日期选择器，**不发送**）；`limit?` = 1..100 默认 20（桌面固定 20，不截断输入）；`cursor?` = opaque `(updated_at,id)`（`base64url(JSON{"u":updatedAtUnixNano,"id":id})`）；**改任何筛选（scope/stage/accountId/q/mine）后 cursor 从头翻页**；参数可组合 | `{ items: opportunityListItem[], page: { hasMore, cursor? } }`；`cursor` 仅 `hasMore=true` 出现；**无 `total`、无 `counts`/stats 字段**；列表项字段按 `C2 §6.1.1` + v1.1：`{id, opportunityId, primaryTenderId, tenderId, title, stage, paused, status, archiveState, ownerId, ownerName, accountId, accountName, accountMatch, creditCodeMissing, tenderCount, revision, updatedAt}`（`accountName` 可空恒出现、`tenderCount` 恒出现；不含 `tenders`/`archiveReason`/`archivedAt`/`account` 对象）；排序 `updated_at DESC, id DESC`；不含 archived/excluded/软删（`scope` 决定归档）；翻页重复桌面按 `opportunityId` 去重、漏行下次刷新修正 | 400 `VALIDATION_ERROR`（scope/stage/accountId 空串或超长/q >128/from/to/limit/cursor 非法）；401；403 读分支；429；5xx；空列表是成功空（不是 legacy） |
| `GET /v1/opportunities/:id` | 无 | `OpportunityDetail`（`C2 §6.1.3` + v1.1 全字段：含 `id/opportunityId/primaryTenderId/tenderId/title/stage/paused/status/stageChangedAt/archiveState/archivedAt/archiveReason/archiveOverride/ownerId/ownerName/accountId/accountName/account{id,name,creditCode,revision}|null/accountMatch/creditCodeMissing/contacts[contactObject]/tenders[{id,title,isPrimary,archiveState,stage,paused,revision}]/tenderCount/estimatedAmount:null/revision/allowedNextStages/adminRollbackStages/createdAt/updatedAt`）；**不内嵌 `timeline[]`**；可空键恒出现 null；`archiveReason` 旧 `manual` 归一 `admin`；`archiveOverride` 接收但不展示 | 401；403 读分支；404 `NOT_FOUND`（不存在/软删/主公告 excluded/软删）；429/5xx |
| `GET /v1/opportunities/:id/timeline` | 无（P2 不分页） | **顶层数组**：事件 `{id, kind, occurredAt, title, detail?, actor?, actorName?, edited, payload?, visibility?}`；机会级事件 id = `audit-<id>`（同事件在 tender 时间线同 id）；排序 `occurredAt DESC, id DESC`（服务端）；关联 tender 事件 ∪ 机会级事件（按 id 去重）；归档机会 200 可读 | 401；403 读分支；404 `NOT_FOUND`（不可见处理）；429/5xx |
| `GET /v1/tenders/:id/timeline`（P1 保留 + 增补） | 无 | 顶层数组；P1 事件 + 关联机会机会级事件（同事件 id，按 id 去重）；既有 `shared`（`opportunity-<id>`）投影保留 | P1 语义（404/403/401） |

**机会写**

| 端点 | body（精确键） | 必填头 | 成功回包 | 错误（`C2 §7`） |
|---|---|---|---|---|
| `PUT /v1/opportunities/:id/stage`（**不是 PATCH**） | 只允许 `stage`(必填, 6 值)、`paused?`(bool，仅目标 following 可 true；目标非 following 且 true 服务端 422 `PAUSED_REQUIRES_FOLLOWING`)、`note?`(string，trim 后 ≤4000 Unicode 字符；超限 400 `VALIDATION_ERROR` `note must be at most 4000 characters`)；未知字段 400 `VALIDATION_ERROR`；**桌面 UI 不发送 `paused`**（暂停/恢复只由服务端返回的 `paused` 标记体现；若未来服务端把暂停恢复放进允许目标再单独评估） | `If-Match: W/"<expectedRevision>"`；`Idempotency-Key`（1..128 `[A-Za-z0-9._:-]`）**都强制** | 200：§6.2.0 机会写回包 21 键（见 §3.1）+ `ETag: W/"<revision>"`；一次回填机会/列表与 P1 缓存 additive，`detail_revision=NULL`，**不二次 GET**；回包不含 `archiveOverride`；同 stage 且 paused 无变化 → 200 no-op（不取号；桌面仍按成功回填当前态） | 400 `VALIDATION_ERROR`（stage/paused 类型/note 超限/未知字段/If-Match 格式/缺 Idempotency-Key）；401；403 `FORBIDDEN`（未认领普通用户/非 owner 普通用户）；404 `NOT_FOUND`（机会不存在/软删/主公告 excluded/软删）；409 `REVISION_CONFLICT`；409 `STAGE_TRANSITION_INVALID`（目标 ∉ `allowedNextStages ∪ adminRollbackStages`，带 `error.allowedNextStages` + `current`，含 active 直跳 won/lost/终态再迁/非管理员回退）；422 `PAUSED_REQUIRES_FOLLOWING`（不带 current）；409 `TENDER_ARCHIVED`（归档态目标非 won/lost；归档检查先于 revision）；409 `TENDER_DELETED`；409 `IDEMPOTENCY_CONFLICT`；428 `PRECONDITION_REQUIRED`（可带 current）；429/5xx |
| `POST /v1/opportunities/:id/archive` | 只允许 `reason?` = `manual_abandoned|admin|deadline_passed`（省略 = `manual_abandoned`；桌面放弃 UI 恒显式 `{reason:'manual_abandoned'}`，不发送 `admin`/`deadline_passed`）；非法值 400 `VALIDATION_ERROR`；未知字段 400 | 同上强制 | 200：机会写回包 21 键 + `ETag`；active→archived（`archivedAt`/`archiveReason` 回填）；已 archived 同因 200 no-op；已 archived 异因仅管理员可改因（普通用户 403）/否则 403；一次回填不二次 GET | 同阶段写集合（无 `STAGE_TRANSITION_INVALID`；普通用户传 `admin`/`deadline_passed` → 403 `FORBIDDEN`；未认领仅管理员可写） |
| `POST /v1/opportunities/:id/unarchive` | `{}`（**任何字段 → 400 `VALIDATION_ERROR`**，含 `reason`；`C2 §6.2.4`/D11） | 同上强制 | 200：机会写回包 21 键；恢复 active + `archive_override=1` + 审计 + 事件 | 桌面 P2 **不接**此端点（无 UI/不注册 action/请求 0）；契约规则记录备查 |
| 旧 `POST /v1/tenders/:id/claim`（**POST**） | P1 不变 | P1 规则（不强制 If-Match；旧接口忽略 Idempotency-Key） | P1 既有字段 + additive 机会字段（`opportunityId/stage/paused/allowedNextStages/adminRollbackStages` 等）+ `accountId/accountMatch/creditCodeMissing`（认领时 §4.4 匹配/建户，同事务）；`id` 仍为 tender 既有字段 | P1 不变 |
| 旧 `DELETE /v1/tenders/:id/claim` | 无 | P1 规则 | P1 既有字段 + additive 机会字段（释放同步清机会 owner） | P1 不变 |
| 旧 `POST /v1/tenders/:id/status`（**POST，不是 PUT**） | `{status, note?}`，status ∈ `new|following|paused|won|lost`，P1 白名单不变 | P1 规则（旧接口忽略 Idempotency-Key） | P1 既有字段（`status, ownerUserId, note, updatedAt` + 写回包全集）+ additive `opportunityId/stage/paused/status/revision/archiveState/allowedNextStages/adminRollbackStages` + 账户三项；映射/豁免按 `C2 §5.6`（active 任意 stage 写 won/lost 200、审计 `legacy=true`；不另发 `stage_changed`）；P2 新端点不依赖旧豁免；仅 legacy 降级走旧 `/status` | P1 不变（归档态非结果 409 `TENDER_ARCHIVED`；不发 `STAGE_TRANSITION_INVALID`） |
| `POST /v1/opportunities`（P1 共享手动商机） | P1 不变 | P1 不变（`opportunity.share` 既有） | P1 不变（返回同一 opportunityId；`C2 §4.0`） | P1 不变 |

**客户/联系人（只读账户主体；联系人新增/编辑）**

| 端点 | 参数/body（精确） | 必填头 | 成功回包 | 错误/约束 |
|---|---|---|---|---|
| `GET /v1/accounts` | `q?`（v1.1；trim 非空生效，匹配 name/normalized_name/creditCode/别名 normalized_alias contains，`%`/`_` 转义同 P1 q；>128 字符 400 `VALIDATION_ERROR`；桌面本地预检 >128 阻断 0 请求 + 服务端 400 兜底，trim 空不发送）+ `limit`(1..100 默认 20；桌面 20) + `cursor`(opaque `(updated_at,id)`) | 无 | `{ items: accountListItem[], page:{hasMore,cursor?} }`，`accountListItem = {id, name, creditCode: string|null, creditCodeMissing: boolean, aliasCount: number, opportunityCount: number, revision, updatedAt}`（0 也出现；**无 `accountMatch`、无疑似重复/`pendingDuplicate`、无 `normalized_name`、无 `aliases` 数组**）；排序 `updated_at DESC, id DESC`；过滤 `deleted_at IS NULL` | 400/401/403/429/5xx；仍无新建/编辑/合并/疑似重复；不本地过滤/不本地计数 |
| `GET /v1/accounts/:id` | 无 | 无 | `accountObject = {id, name, creditCode: string|null, creditCodeMissing: boolean, revision, aliases:[{id,alias}], createdAt, updatedAt}`（可空恒出现 null；**无 `accountMatch`/`pendingDuplicate`/`normalized_name`/`opportunities`/联系人 inline**；关联机会走 `GET /v1/opportunities?accountId=<id>&scope=all`，联系人走 contacts 端点） | 404 `NOT_FOUND`（不存在/软删）；400/401/403 |
| `GET /v1/accounts/:id/contacts` | `limit`(1..100 默认 50；桌面 50) + `cursor`(opaque `(created_at,id)`) | 无 | `{ items: contactObject[], page:{hasMore,cursor?} }`；排序 `created_at ASC, id ASC`；`contactObject = {id, accountId, name, title:string|null, phone:string|null, email:string|null, wechat:string|null, isPrimary:boolean, note:string|null, revision, createdAt, updatedAt}` | 404（账户不存在/软删）；400/401/403；**不存在 `/v1/opportunities/:id/contacts`**（桌面不得调用；负向断言）；`accountId=null` 不调用 |
| `POST /v1/accounts/:id/contacts` | `exactKeys(['name','title','phone','email','wechat','isPrimary','note'])`；`name` 必填 trim 后 1..128 字符；`title`≤128、`phone`≤64、`email`≤256、`wechat`≤128、`note`≤1024；`isPrimary` boolean（缺省 false；写 true 时同账户其它联系人置 false 同事务）；空串归一 null；未知字段 400 | `If-Match: W/"<父 account.revision>"`（**父账户 revision**，打开模态时捕获）+ `Idempotency-Key` **都强制**（D10） | **201** `contactObject`（新 `revision` 取 `crm` 号；**不推进父账户 revision/updatedAt**，D17）；一次回填联系人与机会/账户详情联系人列表（新增追加末尾，保持服务端顺序；不二次 GET） | 400 `VALIDATION_ERROR`（字段非法/未知字段/缺头）；401；403；404（账户不存在/软删）；409 `REVISION_CONFLICT`（current 为账户形状 `{id,name,creditCode,revision,updatedAt}`）；409 `IDEMPOTENCY_CONFLICT`；428；429/5xx；审计只记 contactId+字段名不含 PII 值 |
| `PATCH /v1/contacts/:id` | `exactKeys(['name','title','phone','email','wechat','isPrimary','note'])` 子集**至少 1 键**；`name` 若在则 trim 1..128；其它字段约束同上；可空字段 `null` 或 `""` 清空；`isPrimary` boolean；未知字段 400 | `If-Match: W/"<联系人自身 revision>"`（打开模态时捕获）+ `Idempotency-Key` **都强制** | 200 `contactObject`（新 revision）；原位置替换回填；不二次 GET | 400/401/403/404（联系人不存在/软删）/409 `REVISION_CONFLICT`（current 为联系人形状 `{id,accountId,name,revision,updatedAt}`）/409 `IDEMPOTENCY_CONFLICT`/428/429/5xx；写不推 tender/机会 revision、不影响 delta |
| 账户/联系人其它写（桌面不接） | `POST /v1/accounts`（仅 `Idempotency-Key` 强制、`If-Match` 不要求/忽略；201 `accountObject`；409 `ACCOUNT_CONFLICT`）；`PATCH /v1/accounts/:id`（If-Match + Idempotency；改名任意读用户、`creditCode` 仅管理员；409 `ACCOUNT_CONFLICT`）；`POST /v1/accounts/:id/aliases`、`DELETE /v1/accounts/:id/aliases/:aliasId`（仅管理员；If-Match 父账户 + Idempotency；返回 `accountObject`，别名硬删；D12）；`DELETE /v1/accounts/:id`（仅管理员；软删；仍有未软删联系人 → 409 `ACCOUNT_CONFLICT` `account still has contacts`；成功 200 `{id,deletedAt,revision}`；账户软删后引用机会读投影 `account=null/accountId=null/accountMatch=null/creditCodeMissing=false/contacts=[]`；D27）；`DELETE /v1/contacts/:id`（仅管理员软删；If-Match 联系人 revision + Idempotency；成功 200 `{id,deletedAt,revision}`；非管理员 403 先于 404；D27） | 桌面 P2 **不调用/不注册 action/无 UI**（见 §3.7 与 §6.3 D9/D12/D27 处置）；上述规则仅记录契约与错误码解析 | — | — |
| 明确不提供端点（`C2 §6.3.8`） | `POST /v1/opportunities`（P2 不新建；P1 语义保留不变）、`/v1/opportunities/:id/contacts`、`/v1/accounts/:id/merge`、重复候选查询、客户/联系人删除的非管理员路径 | — | 404/405 不占位 | 桌面不调用、不占位 |

**标书项目 additive（`C2 §4.3`；`Draft §C.4`）**

- `project.json.source`（`ProjectSource`）：`kind/targetTenderId/importedAt/accountId/snapshot` 全部不变，additive `opportunityId?: string`；`normalizeSource`/`sourceTag` round-trip 保留；旧项目无该字段按缺失处理、不重写、不编造；判重仍只看 `targetTenderId`；打开已有项目零雷达网络；`snapshot` 不存阶段/归档动态状态；从机会详情导入时 `targetTenderId` 始终真实公告 id（多公告必须先选具体公告；不用 opportunityId 合成）。

### 3.3 能力位门控 `crm` 与 legacy 降级（`C2 §3`；`Draft §B.2`）

| 状态 | `crmEnabled` | 导航/页面 | 请求 | 旧 P1 行为 |
|---|---|---|---|---|
| `/v1/me.capabilities.crm === true` 且账号 `confirmed` | true | 显示二级导航 `机会`（默认）/`公告`/`客户`；机会详情/客户详情/联系人/时间线 | 允许 §3.2 全部读；写入口按 §3.6 | `公告` 页保留 P1 列表/搜索/归档分段/已移除/已导入打开；公告行显示 additive 阶段徽标（若带 `stage`）；P1 旧状态控件保留于公告列表（P1 列表属公告事实流） |
| `crm !== true`（false/字段缺失/legacy 无 capabilities） | false | **整块 P2 CRM 导航与页面都不出现**：无 `机会`/`客户` 入口、无空壳页、无占位；默认仍是 P1 `招标雷达` 公告列表与旧状态 UI（含旧 `paused` 状态控件） | **P2 CRM 端点 0 次**：不调 `/v1/opportunities*`（含 timeline）、`/v1/accounts*`、`/v1/contacts*`；不发 P2 写 action；不做「先发一次试 404」探测；tender additive 字段（`opportunityId/stage/paused` 等）按未知字段忽略不渲染（不显示阶段徽标）；`news` 部分按自身 `newsPaging` 位（§2.3） | P1 公告列表/详情/同步/缓存/手动商机/导入标书/旧状态写 `POST /v1/tenders/:id/status` 全部不变；归档原因 `manual` 映射 `管理员归档` 不变 |
| `capability_unknown` | false | 同 `crm !== true`（不显示 P2 导航；等待快照，不判 legacy） | 0 次 P2 CRM 请求 | P1 路径按 P1 能力门控 |
| `unconfirmed` | false | 不显示 P2 导航/不加载数据；固定 `正在确认账号…` | 0 次 P2/账号桶请求 | P1 规则 |
| 服务端 `crm:true` 但个别机会缺 `stage`（过渡/异常响应） | true | 按 `C2 §5.5` 旧 status 镜像映射显示单一阶段标签（`paused`→`following` + `已暂停` 标记 + tooltip `旧状态字段：已暂停，按阶段规则显示为跟进`），不并列第二个状态控件；写仍只发 P2 阶段接口，不回写旧字段；收到含 `stage` 响应自然覆盖 | 同 `crm:true` | 不把旧控件伪装成 P2 阶段 |

### 3.4 数据结构与存储边界（无 CRM 本地 SQLite/离线读；`C2 §4.3/§4.6/§6.3.0`）

- **不新增 CRM 本地 SQLite/文件缓存/离线读**：不建 opportunity/account/contact 表、不写 `radar_tender` 以外文件、不做本地合并视图/前端归并重复客户；机会/客户/联系人/时间线在线取，离线 = 无本次会话内存数据时 `当前离线，暂时无法读取平台数据` + `重试`（不落盘假缓存、不显示空态）；写无离线队列/不排队/不自动补发。
- **公告层 P1 缓存保留**：`radar_tender.payload_json` 透传 additive `opportunityId/stage/paused`（不新增列/表/schema 版本）；`archiveState` 是 opportunity 镜像（单一真源，`C2 §4.3`）；`radar_tender.archiveReason` 保持 P1 两值（§1.5 两层映射）；`detail_revision` 完整性规则沿用 P1 §5.2/BLOCK 1；机会写回包/`applyOpportunityConflictCurrent` 更新缓存 additive + revision + 清 `detail_revision`；P1 delta 桶/游标/同步不动（多公告同 revision 镜像由平台完成，`C2 §4.3`；桌面不新增同步桶）。
- **账号/联系人写不影响机会/公告 revision/delta**（`C2 §4.3/D17`）：账户/联系人/别名写只推各自 `crm` revision，不推任何 tender/机会 revision，不影响 delta；桌面不因此重拉机会/公告列表；联系人新建成功后父账户 revision/updatedAt 不变（下一次创建/编辑仍用捕获时的父账户 revision / 联系人最新 revision）。
- **账户软删/机会投影（`C2 §6.3.4`）**：账户软删后引用它的机会读取时服务端投影 `account=null/accountId=null/accountMatch=null/creditCodeMissing=false/contacts=[]`；桌面按投影显示 `未关联客户` + 固定联系人提示，不调联系人接口，不保留旧缓存假联系人（内存缓存按详情响应覆盖）。
- **@ 公告事实层**：公告 `buyer`/`purchaser` 原始字符串永久留在公告层，不因客户归并改写；`accountId` 只是引用可空；P2 不调用 `POST /v1/accounts`、`PATCH /v1/accounts/:id`、`DELETE /v1/accounts/:id`、别名写、`DELETE /v1/contacts/:id`、合并/疑似重复候选接口、`/api/v1/radar/admin/*`。
- **PII（`C2 §4.6`）**：平台联系人字段原样展示；不得把 `phone/email/wechat` 值写入日志/错误文案/审计；桌面不二次脱敏/拼装；测试扫描 console/日志/错误卡文本不含样例手机号/邮箱。
- **本机数据**：账号桶 schema 沿用 PR-1（`newsRead` 已加）；本机手动商机（`manual`，本机私有）不进入平台 Opportunity/Account/统计，共享仍走 P1 `share`/`POST /v1/opportunities`（P1 端点路径保留、桌面调用方式/白名单不变，`C2 §4.0/§6.3.8`）；本机密封联系人保持纯本机，不自动上传/不合并（§3.5 联系人区）。
- **团队共享**：客户/别名/联系人默认团队共享、无暗私客户；有雷达读权限即可读全部可见机会/账户/联系人（`C2 §4.6`）；不新增逐客户私密设置/UI。

### 3.5 交互与文案（`Draft §B.3/§B.4/§C.1/C.2/C.3`；字段/事件按 `C2 §5/§6/§8`）

**导航与默认页**：P2 二级导航在 `tender-radar` surface 内、跑马灯下方（不改壳层）；`crmEnabled` 时默认进 `机会`；`公告` 切回完整 P1 列表；`客户` 进只读列表。切账号清空上一账号机会/客户/联系人/时间线/详情/进行中请求 epoch；旧账号晚到响应丢弃（N-A）。`crm !== true` 无导航/无请求（§3.3）。

**机会工作台**：见 §3.1#16；列按 `opportunityListItem` 终稿 + v1.1 字段：阶段徽标（`following+paused=true` 附 `已暂停` 标记，不是阶段/筛选/下拉项）、标题、客户列（`accountName` 非空显示客户名；`accountId===null`（`accountName=null`）显示 `未关联客户`；**不逐行拉详情/客户详情补名**）、关联公告数（`tenderCount`，直接显示平台数值，不本地算）、负责人/认领（`ownerId===null` → `未认领`；否则 `ownerName` 优先否则 `已认领（其他成员）`，不渲染 userId）、更新时间（与排序字段一致）；阶段筛选 `全部/线索/跟进/投标中/已投标/已中标/未中标`（6 值单值，无 `已暂停`）；客户筛选（选项来自 `GET /v1/accounts` 列表只读接口；选中发 `accountId=<id>`，未选不传；**无「未关联」选项**、不传空串/null）；关键词搜索框（`q`；trim 空不发，>128 字符本地阻断 0 请求，服务端 400 兜底；不客户端转义 `%`/`_`）；仅我负责开关（开启发 `mine=1`，关闭发 `mine=0` 或不传，**不是 `scope=mine`**）；归档分段 `scope=active|archived`（默认 active）；**任何筛选变更重置 cursor 与列表后从首屏重拉，旧筛选晚到响应丢弃**；排序 `updated_at DESC, id DESC`；cursor opaque；翻页重复按 `opportunityId` 去重；漏行下次刷新修正；首屏 `limit=20`；`加载更多`；不编造总数；**不渲染漏斗摘要条**（v1.1 确认不返回 counts、无 stats 端点；整块隐藏、不占位、不请求 stats、不前端自算）。空态 `还没有机会` + 小字 `机会来自平台同步；可在「公告」查看公告，或手动录入本机商机。` + `查看公告`/`刷新`；筛选/搜索成功空 `没有符合条件的机会` + `清除筛选`；加载失败 `机会读取失败：{原因}`（保留已加载内容）+ `重试`/`关闭`；离线无数据 `当前离线，暂时无法读取平台数据` + `重试`；400 `VALIDATION_ERROR` 常驻可读提示 + `关闭`。

**机会详情**：§3.1#17 的 9 区块顺序 + 文案逐条（头部/匹配提示/归档横幅+原因映射/未认领归档提示/阶段卡 `allowedNextStages`+`adminRollbackStages` 管理员回退分组/结果回填 note/关联公告/联系人/标书项目/内嵌时间线/P1 跳转）。确认模态文案表：

| 动作 | 标题 | 正文 | 主按钮 |
|---|---|---|---|
| 推进/更改阶段 | `更新机会阶段` | `把阶段改为「{阶段中文}」。阶段变更会同步平台商机状态；不新建分析、不改公告原文。` | `确认更新` |
| 管理员回退 | `管理员回退阶段` | `将把阶段回退为「{阶段中文}」，本次回退会记录审计，并在时间线标记为管理员回退。` | `确认回退` |
| 结果回填（won/lost） | 归档行沿用 P1 `回填中标结果`；活跃行沿用 P1 `更新跟进状态`（不私改全局文案） | 归档行沿用 P1 `把结果回填为「{已中标/未中标}」；归档商机只能回填中标或未中标结果，其它状态不可改。`；活跃行沿用 P1 `把跟进状态改为「{label}」，可附一条结果说明（≤4000 字）。不新建分析、不改商机其它内容。` + textarea `结果说明（选填，≤4000 字）` | `确认回填` / `确认更新` |
| 放弃并归档 | `放弃并归档` | `归档后仅支持回填中标/未中标结果、追加批注、提交反馈与导出；不能推进阶段、认领或生成新详评。` | `确认归档` |

**归档原因展示（两层，`C2 §5.8` v1.2；B6）**：机会层走 `opportunityArchiveReasonLabel`：`manual_abandoned→主动放弃`、`admin→管理员归档`、`deadline_passed→截止已过（自动归档）`、null/未知不显示原因段；公告镜像层走 `tenderArchiveReasonLabel`：`manual→管理员归档`（兼容别名副文案 `手动归档`，不反推主动放弃）、`deadline_passed→截止已过（自动归档）`。机会写入后公告缓存行按镜像两值写；机会详情/时间线/写回包保持三值。

**时间线事件渲染（`C2 §8`，复用 P1 `normalizeTimeline` + `model.ts`）**：

- **统一入口与兜底（B2，写死）**：所有时间线事件（含四类新事件）都先经 `normalizeTimelineItem`（`normalize.ts`）再进共享渲染 helper（`model.ts` `timelineEventDetail`；公告详情 `buildChangeFeed` 复用同 helper；机会详情用 `buildOpportunityTimeline`）。`normalizeTimelineItem` 规则：
  - 有 `kind`（非空 string）的事件**永不丢弃**：`title` 非空用服务端 `title`（trim）；`title` 缺失/空白时**按固定 title 表兜底**：`stage_changed` → `阶段变更`（若 `payload.rollback===true` → `阶段回退`）；`opportunity_archived` → `商机归档`；`opportunity_unarchived` → `商机恢复`；`account_linked` → `关联客户`；**其它/未知 kind 统一 `其他动态`**（P1 既有 `时间线事件` 改为契约 §8 文案 `其他动态`；见 §5.3.1 需更新 P1 测试）。
  - 无 `kind`（缺失/空白/非 string）→ 返回 `null`（无法渲染）；`normalizeTimelineItem(null)` 仍 `null`。
  - 事件 id：服务端 `id` 非空原样保留（旧四类 `version-/claim-/job-/followup-`、新 `audit-<id>` 等不改写）；缺 `id` 时确定性 fallback `${kind}-${occurredAt ?? ''}-${title}`（title 为兜底后标题）；**不得用数组下标生成 key**（现状代码无 `event-${i}`，实现也不得引入）。同一 timeline 内重复 id：保留首条/按服务端顺序去重（不合成新 id）。
  - 未知 kind 渲染：显示通用标题 `其他动态`（**不把原始未知 server title 当标题/提示展示**）、actor/actorName + 时间 + payload 之外的通用信息；未知 payload 字段忽略；不得让整条时间线渲染失败。
- 事件形状与排序：`{id, kind, occurredAt, title, detail?, actor?, actorName?, edited, payload?, visibility?}`；服务端排序 `occurredAt DESC, id DESC`；**机会详情时间线直接按服务端数组顺序渲染（`buildOpportunityTimeline` 不做时间排序/不本地重排，也不调用 `buildChangeFeed` 的本地排序）**；公告详情 P1 `buildChangeFeed` 既有排序/版本合并保持（新增四类新 kind 分支；事件 key 用 `event.id`）；事件 id 原样作 key（机会级 `audit-<id>`）；同事件跨端点同 id，按 id 去重（保留服务端顺序）；**`GET /v1/tenders/:id/timeline` 也并入机会级事件**（公告详情时间线同样兼容新 kind/去重/不重排）。
- 机会级事件 `title`/`detail` 按 `C2 §8` 表：`stage_changed` title `阶段变更`（回退 `阶段回退`）、detail=note 原文（有则）；`opportunity_archived` title `商机归档`、detail 可显示原因展示文案；`opportunity_unarchived` title `商机恢复`；`account_linked` title `关联客户`。桌面优先展示服务端 `title`/`detail`（缺失用固定 title 表），并按 payload 补展示：
  - `stage_changed`：payload `{from, to, pausedFrom, pausedTo, rollback, note?, tenderId}` → 显示阶段变化（`{from中文} → {to中文}`）；`from === to` 仅暂停翻转（`following ↔ paused`）时显示 `暂停状态：{未暂停/已暂停}`（不误报阶段迁移）；`rollback === true` 加 `管理员回退` 徽标；`note` 有则显示；`tenderId` 不直接展示（主公告 id 快照）。
  - `opportunity_archived`：payload `{reason, previousStage, archiveStateBefore, archiveStateAfter, tenderId}` → 原因按机会层三值经 `opportunityArchiveReasonLabel`（`manual_abandoned→主动放弃`、`admin→管理员归档`、`deadline_passed→截止已过（自动归档）`；旧 `manual` 若出现归一到 `admin` 展示 `管理员归档`）；未知原因不打印 code。
  - `opportunity_unarchived`：payload `{previousReason, stage, tenderId}` → 显示恢复；`previousReason` 有则按原因映射。
  - `account_linked`：payload `{accountId, accountMatch, creditCodeMissing, previousAccountId?}` → 显示已关联客户 + 按 `accountMatch` 显示匹配说明（`exact_credit`/`exact_name` 固定文案/`created` 新建文案；不展示技术 code 原文/accountId 原文）；`creditCodeMissing` 追加缺信用代码标记。
  - 旧 `/status` 写保持 P1 既有状态事件（`followup`/`status` 形状），不另发 `stage_changed`（桌面不双发；若服务端时间线出现两条按服务端为准，桌面不去重业务事件、只防同 id 重复渲染）。
- 空态 `还没有活动记录`（仅成功空数组）；失败常驻 `时间线读取失败：{原因}` + `重试` 保留已知内容；**机会时间线独立端点 404 → 常驻 `这条商机的活动记录不存在或不可见` + `关闭`（不冒充网络错、不显示空态、不复用 P1 详情 404 文案）**；归档机会 200 可读；详情响应即使误带 `timeline` 字段也不消费（只读独立端点）。
- **需同步更新的 P1 时间线测试**写入 §5.3.1（不再声称这些 P1 测试全部原样绿；其余 P1 时间线旧事件断言保持）。

**客户列表/详情（只读，终稿 + v1.1 字段冻结）**：§3.1#18；列表：搜索框走平台 `q`（trim 非空才发；>128 字符本地阻断 0 请求 + 可读提示，服务端 400 兜底；`%`/`_` 不客户端转义；不做本地过滤/假搜索），行展示 `name`、`creditCode`（null 不显示、不写 `未知`）、`creditCodeMissing=true` 时 `统一社会信用代码缺失` 标记、别名数 `aliasCount`、关联机会数 `opportunityCount`（0 也显示）、`updatedAt`；**仍不显示/不解析疑似重复标签与 `pendingDuplicate`（D9），不显示 `accountMatch`（账户接口无该字段；`accountMatch` 只在机会详情/写回包/认领回包/tender 详情）**；默认成功空 `还没有客户` + 小字 `客户由平台按公告采购人归并生成；疑似重复由管理员确认。` + `刷新`；搜索成功空 `没有匹配的客户` + `清除搜索`；加载失败 `客户读取失败：{原因}` + `重试`/`关闭`；离线无数据 `当前离线，暂时无法读取平台数据` + `重试`。详情：`accountObject` 展示名、信用代码（null 不显示）、`creditCodeMissing=true` 标记 `统一社会信用代码缺失`、只读别名列表 `aliases[{id,alias}]`（无编辑/删除/新增别名入口）、创建/更新时间、联系人（可读写，分页 50/cursor）；**关联机会列表（v1.1 恢复）**：`GET /v1/opportunities?accountId=<id>&scope=all&limit=20` 分页（`加载更多` 带 cursor；不编造总数；行展示阶段/归档/标题/更新时间等列表字段，点击进机会详情；加载中 `正在加载关联机会…`（StatusSlot）；成功空 `这个客户还没有关联机会`（仅成功空）；失败 `机会读取失败：{原因}` + `重试`/`关闭`（保留已加载内容，不冒充空）；离线无数据 `当前离线，暂时无法读取平台数据` + `重试`）；原始采购人说明 `公告中的原始采购人名称保留在公告层，不因客户归并而改写。`；**不显示规范化全称**（`accountObject` 无该字段）；**不做客户级时间线聚合**；**不提供新建/编辑客户、编辑/删除别名、合并、疑似重复确认 UI/按钮/表单**；404 → `这个客户不存在或已下线` + `返回列表`/`关闭`；加载失败 `客户读取失败：{原因}` + `重试`/`关闭`；离线无数据 `当前离线，暂时无法读取平台数据` + `重试`。

**联系人区（B8/B9 产品规则）**：

- **机会详情页联系人区（active/archived 一致）只读展示**：`accountId=null` 固定 `该机会尚未关联客户，暂不能添加联系人`（无入口、不调接口）；已关联客户展示 contactObject 列表（详情 `contacts[]`，顺序 `created_at ASC, id ASC`），字段原样展示（不二次脱敏/拼装），空态 `还没有联系人`；**不显示新增/编辑/删除按钮/表单，0 次联系人写请求**；已关联时显示只读跳转 `在客户详情中管理联系人`（切客户详情页，非写请求）；归档机会显示固定只读说明 `已归档机会的联系人仅供查看；新增或编辑联系人请在客户详情页操作。`。**删除所有『可写性由平台返回/服务端裁决』说法**——这是桌面产品规则（归档机会联系人只读 + 联系人新增/编辑只在客户详情页），已知会 owner/平台，非契约阻塞。
- **客户详情页联系人区是唯一写入口**：读 `GET /v1/accounts/:id/contacts`（分页 limit 默认 50/cursor，`created_at ASC, id ASC`）；显示字段原样（不二次脱敏/拼装），空态 `还没有联系人` + `添加联系人`；新增/编辑走 `ConfirmModal`/surface 内表单 + `POST /v1/accounts/:id/contacts`（`If-Match` 父账户 revision）/ `PATCH /v1/contacts/:id`（`If-Match` 联系人自身 revision），成功后按 `contactObject` 一次回填；失败保留输入；403/409/428 走 P1 复用卡片结构（409 账户冲突 current 为账户形状/联系人冲突 current 为联系人形状，分别合并本地对应对象）；联系人写不推父账户 revision（新建后父账户 revision 不变）。
- **B8｜`isPrimary` 本地回填规则**：契约写回只返回单个 `contactObject`（无列表、无需二次 GET）；写成功且返回 `isPrimary===true` 时，前端在本地内存把同 `accountId` 的**其它联系人置 `isPrimary=false`**，再把返回的该联系人替换/追加；随后按 `createdAt ASC, id ASC` 对本地列表排序（字段来自服务端 contactObject，不造值）；返回 `isPrimary===false` 时只替换本条、其它条不动（排序结果不变）。机会详情只读联系人视图若共享同一 account 缓存也按此规则同步，但不发请求。测试：原 primary 被清、顺序按 createdAt/id、不产生第二次 HTTP。
- **不做删除联系人入口**（§3.7/D27）；本机联系人折叠区 `本机联系人（仅本机）` + 文案 `本机联系人不会自动同步到平台客户；需要共享请在平台联系人中重新录入`，保留现有删除本机联系人流程，无一键上传。

**错误/空态/反馈渠道（`Draft §C.3` + `P1 §9.2`）**：

- 唯一渠道 `shared/feedback` 四渠道：进行中 `StatusSlot`（固定槽位高度恒定不顶布局）；瞬时成功 `NoticeToast`（3–6s 可带一动作）；决策/确认/冲突/归档/错误/空态失败 `DecisionCard`/`ConfirmModal`（常驻到用户点明确按钮，不自动消失）；明细/诊断 `PayloadDialog`（不铺裸 JSON）。不新增第五渠道；不调用 `alert/confirm/showMessageBox`。
- 浅/深色可读：只用 `--fb-*`/`--bw-*` 语义令牌，不硬编码浅色值；实现验收两主题截图/对比度检查；同一句提示不跨两个渠道出现。
- 错误常驻手动关闭：所有失败/冲突/权限/归档拒绝卡带 `关闭`/`取消`/主动作；写失败保留输入与草稿，不顶掉正文/缓存/已加载列表。
- 三态证据规则：**缺失**（旧服务端/字段未提供）不写「没有」结论；**空**（平台成功返回空）才显示空态；**未加载/加载中/离线/失败**不显示空态结论；机会/客户/联系人/时间线分别区分未加载/成功空/读取失败。
- CRM 文案表：

| 场景 | 标题/正文（常驻卡或空态） | 动作 |
|---|---|---|
| 客户加载失败 | `客户读取失败：{describeFailure 原因}`；保留已加载内容 | `重试` / `关闭` |
| 客户列表空态 | `还没有客户`；小字 `客户由平台按公告采购人归并生成；疑似重复由管理员确认。` | `刷新` |
| 客户详情不存在/已下线 | `这个客户不存在或已下线`（404，不冒充网络错） | `返回列表` / `关闭` |
| 客户匹配提示（仅机会详情/写回包/认领回填/tender 详情） | `exact_credit`：`客户按统一社会信用代码精确匹配`；`exact_name`：固定 `客户信息由平台按名称精确匹配建立，待管理员核实/可归并`；`created`：`客户由平台按名称新建，待管理员核实/可归并`；`creditCodeMissing=true`：追加 `统一社会信用代码缺失` 标记；`accountMatch=null` 不显示 | 无（只读） |
| 机会空态 | `还没有机会`；小字 `机会来自平台同步；可在「公告」查看公告，或手动录入本机商机。` | `查看公告` / `刷新` |
| 未关联客户的联系人区 | 固定 `该机会尚未关联客户，暂不能添加联系人`；不显示添加入口 | 无 |
| 机会详情加载失败 | `机会读取失败：{原因}`；保留已显示内容 | `重试` / `关闭` |
| 机会时间线 404（不存在/不可见/软删/excluded） | 固定 `这条商机的活动记录不存在或不可见`（不冒充网络错、不显示空态；**不复用 P1 详情 404 文案**） | `关闭` |
| 阶段冲突 409 `REVISION_CONFLICT` | 复用 P1 冲突卡结构：标题 `这条商机已被其他人更新`；摘要 `最新版本 r{rev} · 阶段 {阶段中文} · 客户 {客户名或未关联客户} · 认领：{P1 fallback} · 更新于 {MM-DD HH:mm}`；正文 `你的操作没有提交，输入和草稿已保留。` | `刷新最新` / `取消` |
| 非法阶段迁移 409 `STAGE_TRANSITION_INVALID` | 同一 `DecisionCard`：`这次阶段变更没有提交`；正文 `服务端不允许当前阶段到目标阶段；可用的下一步已按最新状态刷新。`；可展示服务端 `allowedNextStages`；保留当前阶段/选择 | `刷新最新` / `关闭` |
| 暂停规则 422 `PAUSED_REQUIRES_FOLLOWING` | 同一 `DecisionCard`：`已暂停仅适用于跟进阶段`；正文 `这次阶段变更没有提交；请选择合法目标后重试。`；保留当前阶段/选择 | `关闭` |
| 归档写拒绝 409 `TENDER_ARCHIVED` | 复用 P1 归档卡：标题 `这条商机已归档`；正文 `归档后仅支持结果回填、追加批注、提交反馈与导出；{动作中文}没有提交。` | `知道了` / `返回列表` |
| 联系人保存失败/409/428 | `联系人保存失败：{原因}` / 复用 P1 冲突卡结构（账户冲突 current 摘要显示 `最新版本 r{rev} · 客户 {name}`；联系人冲突 current 摘要显示 `最新版本 r{rev} · 联系人 {name}`）；保留表单 | `重试` / `关闭` |
| 账户冲突 409 `ACCOUNT_CONFLICT` | `客户保存失败：{可读原因}`（`客户名称/信用代码/别名已被占用` 或 `该客户仍有关联联系人`）；不重试 | `关闭`（桌面不接账户写，仅防御解析/文案保留） |
| 离线 | 固定 `离线 · 当前显示本次会话已加载内容`；CRM 页离线不可用 `当前离线，暂时无法读取平台数据`；写禁用 title `当前离线，联网后才能提交` | `重试` |

- 403 文案：写 403 动作级常驻卡（不清缓存、不改 token、不重试，请求数 1）；归档未认领结果回填 403 专属文案沿用 P1 `只有认领人或管理员（可代管理）可以回填这条商机的中标/未中标结果。`（不提供重试动作）；其它新动作 403 按服务端返回或中性 `当前账号没有操作团队商机的权限，请联系管理员或切换账号。`；读 403 走 P1 §3.5 整片分支。`ACCOUNT_CONFLICT` 在联系人/机会路径不会出现，仅账户写路径（桌面不接）；`DELETE /v1/contacts/:id` 非管理员 403 先于 404（桌面不接，无该入口）。

### 3.6 写路径与安全（复用 P1 机制；`C2 §6.2/§6.3/§7`）

**A. 新写接口主进程白名单（`external-service-registration.ts` rendererAction）**

| 方法/路径 | action | body 白名单/校验 | 必填头 | 主进程行为 |
|---|---|---|---|---|
| `PUT /v1/opportunities/:id/stage` | `opportunity.stage` | `exactKeys(['stage','paused','note'])`；`stage` 必填 ∈ 6 值；`note?` string，trim 后 Unicode 码点 ≤4000（超限 `INVALID_ARGS` 不发 HTTP）；`paused?` 必须是 boolean（**不在本地拒绝 `paused=true`+非 following**——该组合交服务端按 `C2 §7.1` 返回 422 `PAUSED_REQUIRES_FOLLOWING`；桌面 UI 本身不发送 `paused`）；拒绝多余键/body 内 `revision`/`ifMatch` | `If-Match`（`W/"<正整数>"`）**强制**、`Idempotency-Key`（1..128 `[A-Za-z0-9._:-]`）**强制** | 只校验格式并原样透传，**不得用缓存 revision 替换**；不做本地 404/409/428 预检拦截；不自动重试（写 1 次 HTTP）；`validateTarget` 不用于 `/v1/opportunities`（不伪造 `TARGET_UNKNOWN`）；`TENDER_ARCHIVED`/`REVISION_CONFLICT`/`STAGE_TRANSITION_INVALID`/`PAUSED_REQUIRES_FOLLOWING` 全部原样透传 code/current/allowedNextStages |
| `POST /v1/opportunities/:id/archive` | `opportunity.archive` | `exactKeys(['reason'])`；`reason` 可省略（省略=服务端默认 `manual_abandoned`）；若出现必须 === `manual_abandoned`（桌面 UI 恒发 `{reason:'manual_abandoned'}`；`admin`/`deadline_passed` 归平台管理台，桌面白名单拒绝 `INVALID_ARGS` 0 HTTP）；多余键拒绝 | 同上强制 | 同上 |
| `POST /v1/accounts/:id/contacts` | `account.contact.create` | `exactKeys(['name','title','phone','email','wechat','isPrimary','note'])`；`name` 必填 trim 后 1..128 码点；`title`≤128、`phone`≤64、`email`≤256、`wechat`≤128、`note`≤1024 码点（超限 `INVALID_ARGS` 0 请求，不设原生长度截断，服务端 400 兜底）；`isPrimary` boolean；可空字段为 string（空串服务端归一 null）；拒绝多余键 | `If-Match`（**父账户 revision** 捕获值）强制、`Idempotency-Key` 强制 | 只校验格式并原样透传；`If-Match` 用渲染层传入的父账户 revision（不得用缓存替换）；联系人/账户错误 current 形状透传（§1.2）；错误消息/日志**不得**带联系方式值 |
| `PATCH /v1/contacts/:id` | `contact.update` | `exactKeys(['name','title','phone','email','wechat','isPrimary','note'])` 至少 1 键；字段类型：`name` string trim 1..128；`title/phone/email/wechat/note` string|null（null/空串清空）；`isPrimary` boolean；长度上限同上；拒绝多余键 | `If-Match`（**联系人自身 revision** 捕获值）强制、`Idempotency-Key` 强制 | 同上 |
| `POST /v1/opportunities/:id/unarchive`、`POST /v1/accounts`、`PATCH /v1/accounts/:id`、`DELETE /v1/accounts/:id`、`POST /v1/accounts/:id/aliases`、`DELETE /v1/accounts/:id/aliases/:aliasId`、`DELETE /v1/contacts/:id`、`/v1/opportunities/:id/contacts`、`/api/v1/radar/admin/*` | **不注册** | — | — | renderer 写缺 action → `ACTION_REQUIRED`，0 HTTP；桌面无任何 admin 调用（负向断言） |
| 旧 `POST /v1/tenders/:id/claim` / `DELETE /v1/tenders/:id/claim` / `POST /v1/tenders/:id/status` / `POST /v1/opportunities`（share） | P1 既有 action 不变（`tender.claim`/`tender.release`/`tender.status`/`opportunity.share`） | P1 白名单不变：`tender.status` body 仍 `exactKeys(['status','note'])`、旧 6 值（`new/following/paused/won/lost`）；不变成 `PUT`、不新增字段 | P1 规则（旧接口不强制 If-Match、忽略 Idempotency-Key） | 旧 status 豁免新状态机是**服务端行为**（active 任意 stage→won/lost 200、审计 legacy）；桌面 P2 新端点不依赖它；旧 `/status` 写保持 P1 既有状态事件、不双发 `stage_changed`；旧回包 additive 字段（`opportunityId/stage/paused/allowedNextStages/adminRollbackStages/accountId/accountMatch/creditCodeMissing`）按存在解析回填，缺字段不崩 |

- `C2 §7.1` 校验顺序（服务端）：`401/403/404 → 幂等重放（同键同体返回首次；异体 409 IDEMPOTENCY_CONFLICT）→ 428/格式 400 → TENDER_DELETED/TENDER_ARCHIVED → REVISION_CONFLICT → STAGE_TRANSITION_INVALID → PAUSED_REQUIRES_FOLLOWING → 其他业务（400/403/409 ACCOUNT_CONFLICT）`；归档检查先于 revision 比较；`STAGE_TRANSITION_INVALID` 先于 `PAUSED_REQUIRES_FOLLOWING`；同请求只返回一个错误；幂等重放不重校验 If-Match/归档/权限，失败结果不落幂等记录。桌面主进程不提前用本地缓存伪造这些码（只校验格式，放行服务端裁决；本地仅在 UI 层预拦已归档禁止项/离线/输入超限，请求数 0）。
- HTTP header 注入/校验沿用 P1 `external-service.ts` `validateRequest`（`If-Match`/`Idempotency-Key`/`Content-Type`）；`exactKeys` 缺键/多键本地拒绝；`Idempotency-Key` 长度 1..128，一次尝试一个，`writeRequest` 传入即用不再生成。

**B. `If-Match` + `Idempotency-Key` + 防连点（PR-2 写入口全量）**

- 适用写入口与 `If-Match` 来源（终稿冻结）：
  - 阶段变更/管理员回退/结果回填：捕获 `opportunity.revision`（打开模态时的 `expectedRevision`）→ `If-Match: W/"<rev>"`。
  - 放弃并归档：捕获 `opportunity.revision`。
  - 联系人新增（**仅客户详情页入口**，B9）：捕获**父账户 `accountObject.revision`**（客户详情 `GET /v1/accounts/:id` 返回的账户对象 revision）；机会详情页不提供新增/编辑入口（0 次写请求）。
  - 联系人编辑（**仅客户详情页入口**，B9）：捕获**联系人自身 `contact.revision`**（from `GET /v1/accounts/:id/contacts` / 写回包对象）。
  - 全部必带 `Idempotency-Key`（1..128；打开模态预生成 `crypto.randomUUID()`）；`POST /v1/accounts` 仅 Idempotency-Key 的特例桌面不接（§3.2）。
- 打开 `ConfirmModal` 时捕获：`expectedRevision`、`expectedArchiveState`（机会）、请求 body、预生成 `idempotencyKey`；打开模态不占 gate（取消/Esc/点遮罩清 pendingWrite、不占 gate、不发请求、key 作废；重新打开生成新 key）。后台刷新/详情更新不改变已捕获值；弹窗打开期间行 revision 前进时按 P1 提示行 `平台已有新版本（r{old}→r{new}）；确认后将按 r{old} 校验，如提示冲突请刷新后重试。`（不自动改提交值）。
- `onConfirm`：同步 `WriteGate.acquire(gateKey)` → 成功才 `setPendingWrite(null)` 并调用 `runWrite(pending)`；gateKey 在飞（双击/连点/其他入口并发）立即 return，**不关闭模态、不发第二请求**；`finally` 释放 gate。同一拍连点 N 次（N=2/3/10）→ 底层 transport 该 action 请求数 === 1、`Idempotency-Key` header 只出现 1 个；promise settle 后再次点击 === 再 +1（新 key）。确认按钮可 disabled 做视觉反馈，**请求路径控制是 gate**（证据规则「不可用≠置灰」）。
- 失败重试 key 语义：写失败（网络/5xx/409/403/400/422）后常驻错误/冲突卡保留失败尝试记录；同 body/目标/未重开模态点 `重试` → 复用失败尝试同一 `idempotencyKey`（仍经 gate；服务端幂等重放同键同体返回首次结果，不产生新 revision/审计/事件；桌面请求数 +1 但业务仅一次）；用户取消后重开、修改 body/目标/阶段值、或 409 后 `刷新最新` 再确认 → 新 key；**任何错误后不自动重放**（409/428/422 后写请求数保持 1；`刷新最新` 是用户新发起、另计 1 次详情 GET）。
- 409/428 处理（复用 P1 §5.3 结构与文案；`C2 §7.1/§7.2`）：
  - 机会：**`TENDER_DELETED` 不走 patch-only**——主进程按 §1.2① 调 `lifecycle.markTenderDeleted`（定位 `current.tenderId` 或 opportunityId 缓存行；删行+批注缓存+tombstone+附件字节/索引清理+广播），渲染层按 P1 已下线卡（移除列表行/保留已导入项目打开）；
  - 机会：`REVISION_CONFLICT`/`TENDER_ARCHIVED`/带 `current` 的 `PRECONDITION_REQUIRED`/`STAGE_TRANSITION_INVALID` → 主进程按 §1.2② 调 `lifecycle.applyOpportunityConflictCurrent(accountKey, current, code)`（构造合并 P1 Tender 后 `upsertTender(source='conflict')`：SQL 列+payload+附件 flags 同步、`detail_revision=NULL`、广播）；
  - **P2 直达 404 `NOT_FOUND`**：动作级不可见卡，**不删行/不清缓存/不写 tombstone**（与 `TENDER_DELETED` 区分，§1.2①）；渲染层更新机会/公告行；保留草稿/输入；至多自动补全 1 次**不带 `If-None-Match`** 的机会详情（200 才写完整态；`autoRefreshDetailCount ≤1`）；用户点 `刷新最新` 是新请求另计 1 次（`userRefreshClickCount=1`）；写请求不自动重发。归档 + 过期 If-Match 且目标为允许项（won/lost）→ `REVISION_CONFLICT`（归档检查先于 revision，但归档允许写进入 revision 比较）；归档 + 过期 If-Match 且目标被禁（following 等）→ `TENDER_ARCHIVED`（不走 revision）；两码分别按归档卡/冲突卡处理，均不重试。
  - `STAGE_TRANSITION_INVALID`（带 `error.allowedNextStages` + `current`）：常驻 `这次阶段变更没有提交` 卡，可展示服务端 `allowedNextStages`；`刷新最新`/`关闭`；保留当前阶段/选择；不自动重发。
  - `PAUSED_REQUIRES_FOLLOWING`（422 无 current）：常驻 `已暂停仅适用于跟进阶段` 卡 + `关闭`；保留选择；不自动重发。
  - 账户/联系人：`REVISION_CONFLICT`/428 带 `accountCurrent`/`contactCurrent` → 渲染层用 current 合并本地对应对象（不落盘）；账户冲突可自动/手动重新 `GET /v1/accounts/:id`（自动 ≤1 次，不带 If-None-Match；用户点 `刷新最新` 另计 1 次）；联系人无单条 GET → 用 current 合并联系人行，不自动刷新列表（用户可手动刷新联系人列表另计 1 次）；保留表单。
  - `TENDER_ARCHIVED` 切归档只读态 + 归档卡；`TENDER_DELETED` 走 P1 已下线卡（保留已导入项目打开）；`IDEMPOTENCY_CONFLICT` 常驻卡不自动重放。
- 写成功回填（统一字段一次消费，不二次 GET）：按 `C2 §6.2.0` 21 键更新机会列表/详情 + `allowedNextStages`/`adminRollbackStages` + `ownerId/ownerName/accountId/accountMatch/creditCodeMissing`；**主进程按 §1.2② `applyOpportunityWriteResponse` 构造合并后的 P1 Tender 并 `upsertTender(source='write')`**（SQL 列 `archive_state/archived_at/archive_reason(镜像两值)/revision/updated_at/content_version/attachments_version/title` + payload additive `opportunityId/stage/paused/followUp.status/claim/followUp.owner*/account*/allowed*` + `syncAttachmentFlagsForTender` + `detail_revision=NULL` + 广播；`buyer/deadline` 保持既有、不覆盖公告事实）；`tenderId` 恒出现（主公告）用于定位 primary，其余关联公告由平台同 revision 镜像（桌面不逐个写）；回包不含 `archiveOverride`；成功后关闭模态、清对应草稿（仅成功才清）、toast `已更新`/`已归档`/`联系人已保存`（瞬时成功 ≤6s）。
- 联系人写成功回填（**B8，写死**）：`contactObject` 原样；写返回 `isPrimary===true` 时本地把同 account 其它联系人置 `isPrimary=false`，再替换/追加本条并按 `createdAt ASC, id ASC` 排序；`isPrimary===false` 时只替换本条、其它不动、顺序不变；**不二次 GET**；父账户 revision 不因新建联系人变化（后续新建仍用捕获的父账户 revision）；联系人写不影响机会/公告 revision/delta。机会详情联系人区只读（0 写请求）；写入口只在客户详情（B9）。
- 归档只读/本地先拦截：归档机会（`archiveState==='archived'`）除 `won/lost` 结果回填（且 `allowedNextStages` 含该目标）外，认领/释放/阶段推进入口禁用/不渲染 + 请求路径前置检查拦截（请求数 0）；服务端兜底 409 `TENDER_ARCHIVED` 按归档卡；认领/取消认领沿用 P1 `/v1/tenders/:id/claim` facade（`POST`/`DELETE`），归档禁用文案复用 P1 `已归档 · 不能认领`/`已归档 · 不能取消认领`（请求 0）。
- 离线/只读：离线写按钮 disabled + title `当前离线，联网后才能提交` + 请求路径前置拦截（请求 0）；不排队/不自动补发/无离线写队列。

**C. 安全与边界（全部可做负向断言）**

- 不泄露 token/密钥/配对凭据：新 action/错误文案/日志/测试 fixture 不含真实 token/密钥/口令；错误透传只带 `{code,message,status,current/opportunityCurrent/accountCurrent/contactCurrent,allowedNextStages}`（无 Authorization/DPAPI 内容）；`exactKeys` 拒绝多余字段。
- 不把联系方式写日志/错误文案/审计：`phone/email/wechat` 值只进请求 body 与渲染；主进程/渲染层错误构造不拼接这些值；平台审计只记 contactId+字段名（桌面不写平台审计，但测试校验前端错误/日志不含样例值）。
- 本机密封联系人不自动上传/不合并：本机联系人只读折叠展示 + 既有删除流程；不提供上传按钮/不做一键合并；平台联系人写入只来自用户显式表单提交。
- 不调用平台 admin 接口：不注册 `/api/v1/radar/admin/*`、不做客户合并/疑似重复候选/确认、不做 `unarchive` 入口、不做账户/别名写、不做删除账户/删除联系人入口；角色 `/v1/me.roles` 仅用于说明文案/入口提示，**不作为前端授权判据**；不自算权限/可见性/过期/平台计数。
- 前端不自算：阶段按钮只照 `allowedNextStages`、管理员回退只照 `adminRollbackStages`（算法在服务端，桌面只透传）；归档机会的可用动作只照服务端 `allowedNextStages`/403/409，不自算；漏斗摘要因终稿/ v1.1 确认无平台计数（无 `counts`/无 stats 端点）→整块不显示、不占位、不请求 stats、不前端自算；不把 deadline 推算当归档/过期业务状态；`paused` 不作为阶段值/筛选项/下拉项；不前端把多条公告自合并成机会（读 `/v1/opportunities`）；不本地过滤客户/机会搜索（`q` 原样送服务端）、不本地算 `tenderCount`/`aliasCount`/`opportunityCount`；`accountMatch` 只在机会列表/详情/写回包/认领回包/tender 详情出现，tender 列表/delta 无账户字段（§6.3 D26）；账户接口有 `creditCodeMissing` 但无 `accountMatch`。
- 多公告机会导入：必须先选具体公告（UI 下拉/单选），`targetTenderId` 是真实公告 id；不得 `targetTenderId = opportunityId`；本地判重按 `targetTenderId` 命中则走已存在/冲突，不自动覆盖；打开已有项目零雷达网络（P1 §8.3 不变）。
- **不做删除联系人入口（本规格明确口径与理由，D27）**：终稿 `DELETE /v1/contacts/:id` 仅管理员可调用（非管理员 403 先于 404，软删），服务端没有按联系人/按用户返回 `canDelete` 之类的字段，而桌面又不得按 `/v1/me.roles` 前端推断角色；展示一个对所有用户可见但绝大多数用户必 403 的破坏性删除按钮体验差且易误触。故 **P2 桌面不提供删除联系人入口（不做）**：不显示删除按钮/不注册 action/不调用端点（请求 0），列入 §3.7 不做清单；联系人「读写」由客户详情页的新增 `POST /v1/accounts/:id/contacts` 与编辑 `PATCH /v1/contacts/:id` 满足；机会详情页联系人区只读（B9）；删除联系人与删除账户归平台管理台 / P3 管理面。契约中 DELETE 的规则（If-Match 联系人 revision + Idempotency-Key、200 `{id,deletedAt,revision}`、软删后 404）仅记录备查，桌面不接。

### 3.7 PR-2 明确不做（`Draft §C.5/§E.1`；`C2 §1.2/§6.3.8`；P3 内容不做占位）

P2 不做、不显示占位、不缓存、不请求：报价、平台投标文件（上传/区块/占位）、投标记录、全局时间线页、台账页、完整漏斗页（趋势/转化/按负责人）/漏斗摘要与任何 stats 端点（v1.1 确认 P2 无 counts、无 stats 端点；整块不显示不占位不请求）、合同审核/知识衔接、多公告合并/拆分 UI；不改 `project.json.source.targetTenderId`/`snapshot` 语义/判重，不做跨账号项目共享、不自动上传本地标书文件；不做本地 CRM 真源/合并视图/本地 SQLite 缓存/离线读/离线写队列；不做暗私客户；**不做客户/别名写（新建/编辑/删除别名/合并）**；**不显示/不解析「疑似重复 · 待管理员确认」标签与 `pendingDuplicate` 字段**（D9：终稿无跨账户合并端点/无重复候选接口，归 P3）；**不调用别名端点 `POST /v1/accounts/:id/aliases`、`DELETE /v1/accounts/:id/aliases/:aliasId`**（D12，仅管理员，桌面不接）；**不做删除账户入口/不调用 `DELETE /v1/accounts/:id`**（D27，仅管理员；桌面客户只读）；**不做删除联系人入口/不调用 `DELETE /v1/contacts/:id`**（D27，仅管理员；理由见 §3.6C）；**机会详情页联系人区不做新增/编辑（统一只读展示、0 次写请求，B9 产品规则），联系人新增/编辑只在客户详情页提供**；**不在客户列表/详情显示 `accountMatch`**（账户接口无该字段；`accountMatch` 仅机会列表/详情/写回包/认领回包/tender 详情）、**不显示规范化全称**（accountObject 无该字段）；不做客户级时间线聚合；**不提供「未关联客户」机会过滤**（无 `accountId=null` 语义；客户筛选仅选具体客户→`accountId`）、不把筛选写成 `scope=mine`（仅用 `mine=0|1`）；不做机会详情关联公告摘要里的采购人/截止/contentVersion（不在摘要字段，进 P1 公告详情看）；从机会关联/新建客户入口不做；`accountId=null` 不暴露联系人入口；不自动上传/合并本机密封联系人；不做 `POST /v1/opportunities/:id/unarchive` 恢复入口（body `{}` 规则仅记录）；不做 `POST /v1/opportunities` 新建机会（P1 共享语义保留不变）；不调用 `/api/v1/radar/admin/*`；不新增壳层路由/原生弹窗/第五反馈渠道；不改 P1 归档只读/冲突/权限文案结构（仅按本规格 additive 新文案）；不在新组件里硬编码浅色主题值。

---

## 4. 验收总原则（两包通用）

- 每个新增界面结论必须有「没有 X 时不许出现 Y」的反例 fixture（证据规则）：例如无 `newsPaging` 不许出现 kind 过滤/加载更多/未读圆点；无 `crm` 不许出现 P2 导航/请求；无 `allowedNextStages` 不许出现阶段按钮；无 `adminRollbackStages`（空）不许出现管理员回退分组；无 `accountId` 不许出现联系人添加入口；无已读状态不许显示未读圆点/未读计数；无误删字段（`pendingDuplicate`/`accountName`/`tenderCount`/平台计数）不许出现对应标签/列/摘要；无 `accountMatch`（null）不许出现匹配提示。
- 计数口径沿用 P1 §3.7 N6：用户发起次数 / 协调器自动重试次数 / 底层 HTTP 次数分开统计；非同步 GET 传输层 1+2、写 0 重试、渲染层 `maxRetries=0`；写幂等重放（同 key 同体）服务端返回首次结果、桌面仍计 1 次用户重试。
- 所有错误卡/提示常驻手动关闭；浅/深色按 `--fb-*`/`--bw-*` 检查；无 `alert/confirm/showMessageBox`。
- 每个包完成后跑通本包新测试 + §5.3 「必须保持不红」既有 P1 测试，并在 PR 描述逐条勾选验收断言（含 §5.4 终稿 §9.7 映射）；§5.3.1 的 B2 已裁决更新项按清单改期望后视为绿，其余 §5.3 原样绿。

---

## 5. 测试矩阵（文件 + 断言，含否定式）

### 5.1 PR-1 P2-News

**A. `packages/connectors/test/tender-radar-p2-news-contract.test.ts`（新增）**

| 断言 | 说明 |
|---|---|
| `listNewsPage({ limit: 20 })` 发送 query `{limit:20}`（无 from/to/cursor/kind）；`normalizeNewsPage` 返回 `{items, page:{hasMore:true, cursor?}}`，无顶层 `total/nextCursor/hasMore`；`page.cursor` 仅 `hasMore===true` 且非空才出现（`hasMore:false` fixture 断言无 `cursor` 键）；**`page.total` 不产出**：fixture 传 `{items:[], page:{hasMore:false, total:99}}` → 断言输出 `page` 不含 `total`（现状 normalize.ts:697-698 会产出 total，PR-1 删除该行，非阻塞 #7） | 首屏默认窗口由服务端兜底；信封按 `C2 §2.2` |
| `listNewsPage({ limit: 20, kind: 'policy' })` query 含 `kind=policy`；`kind:'news'` 同理；`kind:'invalid'` 本地 `VALIDATION_ERROR` 且 0 请求（不强转/不猜值）；`kind` 出现在 query 即进入参数分支 | kind additive + 枚举护栏 |
| `listNewsPage({ limit: 20, cursor: 'c2' })` 发送 cursor；本地预检：`listNewsPage({ limit: 0 })`/`{limit:101}`/`{limit:1.5}`/`{limit:'20'}` → 本地 `VALIDATION_ERROR` 0 请求（文案 `每页条数需为 1–100 的整数`）；`listNewsPage({})` 仍 reject；`limit:100` 可发送、`limit:50` 可发送（桌面自限 ≤50 是渲染层选择，服务端 1..100 兜底）；不截断/不改写输入 | limit 1..100 服务端上限，桌面自限 ≤50；本地预检与服务端一致（非阻塞 #9） |
| `from/to`：`listNewsPage({ from:'2026-01-01', to:'2026-02-01', limit:20 })` query 原样传字符串；`from:'2026-02-02', to:'2026-01-01'` 本地 `VALIDATION_ERROR` 0 请求（文案 `开始日期不能晚于结束日期`）；`from:'2026-13-99'`/`to:'bad'` 本地 `VALIDATION_ERROR` 0 请求（文案 `日期格式无效，需为 YYYY-MM-DD`）；RFC3339 字符串原样透传不本地换算；桌面不把 `YYYY-MM-DD` 换算成本机时区/不计算 30 天窗口（断言 query 无自动补充的 from/to） | D21 服务端解析；桌面只校验格式并透传（非阻塞 #9） |
| `listNewsPage({})` 仍 reject `VALIDATION_ERROR`（保持 P1 既有断言 `tender-radar-p1-1b-p1-3-contract.test.ts:137`） | 不改 P1 行为 |
| 参数分支 400 `VALIDATION_ERROR`（信封 `{error:{code,message}}`）→ `TenderRadarError.code==='VALIDATION_ERROR'`，**不是** `NEWS_INVALID_QUERY`；404 → `NOT_FOUND`，**不是** `NEWS_NOT_FOUND`；403 `FORBIDDEN`/`ACCESS_DISABLED` 保留 | 废弃旧码 |
| `normalizeNewsPage` 顶层数组防御：传入旧 7 字段数组 → `items` 非空（旧 7 字段），`page.hasMore===false`，无 `cursor` 键，**不折成空页**；不泄漏 `snapshotKey/rawSnapshot/overrideJson` | 解析健壮性 |
| `publishedAt` 两分支 fixture 对照（B10）：输入 `[null, 缺失, '', '   ', 123, 'not-a-date', '2026-12-01T00:00:00+08:00']` → `normalizeNewsLegacy([row])[0].publishedAt` 断言 `['','','','','','not-a-date','2026-12-01T00:00:00+08:00']`；`normalizeNewsPage({items:[row],page:{hasMore:false}}).items[0].publishedAt` 与 `normalizeNewsDetail(row).publishedAt` 断言 `[null,null,null,null,null,'not-a-date','2026-12-01T00:00:00+08:00']`；不造日期/不回填空串；`issuer/channel/effectiveFrom/effectiveTo` 缺失不补；`revision` 保留 | `C2 §2.2` 字段可空/缺省；§2.1#3 现状+规则 |
| `listNews()` 无参分支 query 为 undefined、只返回旧 7 字段（含 `not.toHaveProperty('kind'/'revision')`）——保持既有测试 | legacy 兼容 |
| `getNews('N-1')` 路径 `/v1/news/N-1`；解析 additive 字段；404 映射 `NOT_FOUND`；403 映射 `FORBIDDEN` | 详情分支（历史单条不受窗口限制由服务端测，桌面仅调接口） |
| 能力位解析：`/v1/me` 六布尔响应 → `capabilities` 含 6 键布尔；旧四布尔响应 → `capabilities` 只有 4 键（`toEqual` 四键）；缺字段/`false` → 消费判定 `=== true` 为 false；无 `capabilities` → `legacy:true` 且 `enabled` 仍 4 键全 false；`newsPaging` 与 `crm` 独立 | additive 且不破坏 P1 精确断言 |

**B. `apps/desktop/test/radar-p2-news-main.test.ts`（新增，主进程临时 dataDir）**

| 断言 | 说明 |
|---|---|
| `AccountStoreData` round-trip：`radar.news.read.mark({id:'N-1', readAt})` → `personal.load` 返回含 `newsRead['N-1']`；`mark` 第二次同 id 覆盖时间；`unmark` 删键；不存在的 id unmark 幂等成功 | CRUD |
| 上限 2000：写入 2001 条（不同 readAt）→ 落盘/返回只剩 2000 条，删除的是 readAt 最早那条；**同 readAt 按 `newsId` 字典序升序先删**（确定性 fixture）；非法条目（键非法/时间非 RFC3339/数组/字符串）逐条丢弃不丢整桶；超 2001 再裁剪不无限增长 | 裁剪/校验（`C2 §2.6`；非阻塞 #9） |
| 账号隔离：账号 A `mark` 后切账号 B → B 的 `personal.load` 无 A 的 `newsRead`；切回 A 恢复；登出/切换本身不改旧桶旧条目（旧 `personal/store.json` 无 `newsRead` 键、字节不变/无 newsRead） | 桶隔离 |
| 旧桶不写：`local`（无票）状态 `radar.news.read.mark` 返回失败 `IDENTITY_UNCONFIRMED`/不写旧桶文件（旧桶 JSON 无 `newsRead`）；`get` 返回 `{}`；`unconfirmed` 三者拒绝 `IDENTITY_UNCONFIRMED` 且不创建任何桶文件 | 仅 confirmed 写 |
| 桶重写保留：`mark` 后依次调 `personal.notes.set`、`radar.annotation.draft.save`、`personal.manual.save`、`personal.archive`（当前桶部分）→ 每次后 `personal.load` 的 `newsRead` 仍在；`migrationCopy` 不丢账号桶已有 `newsRead`；账号桶文件永不含 `shared/privacy`；**B1 序列化**：新建/迁移/普通写后未 mark 的账号桶文件 `Object.keys` 严格为 `['annotationDrafts','manual','overlays']`（无 `newsRead` 键）；首次 mark 后出现 `newsRead`；`unmark` 删至空后该键消失 | 防丢已读 + B1 |
| 能力位：probe 对六布尔响应保存 `newsPaging/crm`；legacy 无 capabilities → `newsPagingEnabled/crmEnabled` false 且 `snapshot.enabled` 四键不变；部分 false 不判 legacy 且只影响对应位；`radar.capabilities.get` 兜底对象四键 | probe 扩展 |
| 渲染层 normalize：`PersonalStoreData`/`normalize` 放行 `newsRead`（非法丢弃/上限裁剪）；`resetForAccountSwitch` 清空内存 `newsRead`；`personal.load` 旧响应 epoch 丢弃（沿用 P1 测试模式） | 渲染层 data |
| 公共错误层（B13；PR-1 结构测试）：`ACCOUNT_CONFLICT` 409 经主进程/传输链不被压成 `CONFLICT` 且不带 current 也能正常提示；机会 18 键/账户/联系人 current 三形状 JSON 经 `external-service.ts → ConnectorTransport → api-client.ts errorCode → TenderRadarError` 分别落到 `opportunityCurrent/accountCurrent/contactCurrent`（不丢键、不塞进 P1 `current`）；P1 13 键 current 仍进 `current`；`allowedNextStages` 数组字段保留且不出现在 `message`/`describeError`；`FailureCopy` 透传五字段；`ConnectorRequestResult.error` 五字段类型可赋值（tsc） | 共享底座（B13） |

**C. `apps/desktop/test/radar-p2-news-ui.test.tsx`（新增）**

| 断言 | 说明 |
|---|---|
| `newsPaging===true` 首屏：`/v1/news` 请求 query 仅 `{limit:20}`（**无 from/to/kind/cursor**）；请求数 1；`/v1/news/:id` 0 次直到点开详情 | 默认窗口 + 参数分支 |
| 加载更多：`page.hasMore && cursor` → 点击 `加载更多` 发 `{limit:20, cursor}`（保留当前 kind）；追加去重 `id` 保留服务端顺序；`hasMore:false`（无 cursor）/ cursor 与上次相同 / 新页无新增 id → 停止/`已显示全部（N 条）` 且不再请求；不显示编造总数 | 分页停止（`C2 §2.2.1`） |
| kind 过滤仅 `newsPaging===true` 时显示：`全部/政策/新闻`；切 `政策` 重新首屏 `{limit:20, kind:'policy'}`（无 cursor/from/to）并重置列表/cursor；`新闻` → `kind:'news'`；旧服务端（无 capabilities）不渲染过滤控件、不出现加载更多 | 过滤门控 |
| `newsPaging!==true`（capabilities 缺失 4 布尔 / `newsPaging:false`）：只调无参 `GET /v1/news`（query undefined；**无 kind、无 from/to/limit/cursor**），`/v1/news/:id` 请求数 0、已读 local action 0 次；显示面板列表（旧 7 字段）+ 面板内 `当前平台只支持最近 7 天的动态列表`（非模态）+ 无未读圆点/badge；详情只读本地字段、无详情请求；空态 `暂无动态`；不按 `{items,page}` 解析对象 | legacy 降级（否定式） |
| 顶层数组防御 UI：参数分支 stub 返回 `[{旧7字段}]` → 列表展示该条、非空态、无后续 cursor 请求、能力位不变（不发新分支切换） | 防御 |
| 空/加载/错误态：加载中 ticker 显示 `正在加载动态…`（**不显示 `暂无动态`**）；参数分支成功空 ticker `暂无动态`、面板 `当前时间窗内没有动态` + `刷新`；过滤后空 `没有「政策」动态` + `查看全部`；400 常驻 `动态查询参数无效：{原因}` + `关闭`（不是空态、不重试）；5xx ticker 保留上次内容 + 常驻 `动态暂不可用：…` + `重试` + `关闭`（不写进 `设置读取失败/额度` 卡片）；429 `操作太频繁了，请稍后重试` + 关闭；离线有数据保留条目 + `离线 · 显示本次会话已加载的动态`；离线无数据 `离线，动态需联网查看` + `重试`（不显示 `暂无动态`）；401 全局登录失效；403 走 P1 §3.5 分支（不显示空态） | 状态表 |
| 详情：`newsPaging===true` 点行 → 打开详情立即展示列表字段 + `正在读取动态详情…` → `GET /v1/news/:id` 成功后补全 issuer/channel/effectiveFrom/effectiveTo；不显示 revision；`effectiveFrom/effectiveTo` 仅一段时只显示已知段、都为 null 不显示生效行；缺失字段不显示行不写 `未知`；`publishedAt:null` 不显示时间/不造日期；404 → 常驻 `这条动态已下线或不再可见` + `关闭`、无重试/无网络文案、列表项仍在；5xx/离线保留列表字段 + `详情读取失败：{原因}` + `重试`（手动）+ `关闭`；`打开原文` URL 无效时 `新闻链接无效`（沿用）；`url` 空时 disabled + title `平台未提供原文链接` | 详情 |
| 已读：`radar.news.read.get` 在 `newsPaging===true` 且 confirmed 时调用；点开详情调 `mark({id, readAt})`，**仅成功后**行圆点消失 + badge `未读 N` 减 1；`mark` 返回失败 → 常驻 `已读状态未保存到本机`，UI 不把该条标已读；`get` 失败/未返回 → 不显示圆点/不显示 `未读 0`（不把未加载当全未读）；已读后详情出现 `标为未读` → `unmark` 成功后圆点/badge 恢复；`打开原文` 外链失败不回滚已读 | 已读语义 |
| 切账号/登出 epoch：账号 A 请求挂起时切 B → A 的 news/详情/已读/详情错误不覆盖 B；切换即清空 `news`/cursor/filter/详情/已读内存并重载新账号（legacy 新账号仍只调无参 `GET /v1/news`）；旧账号响应丢弃；`unconfirmed` 不调 `/v1/news*`/`news.read.*` 显示 `正在确认账号…`；`local` 不展示资讯且 `/v1/news` 0 次 | N-A |
| ticker 兼容：既有 `tender-radar-ticker.test.tsx` 全部 9 条 `it` 全绿（`props` 缺省行为不变）；新 props 下 `未读 badge` 仅满足条件才显示；label 点击打开面板 | 兼容 |
| 无原生弹窗/渠道：新组件无 `alert/confirm/showMessageBox`、错误/冲突/空态失败走 `shared/feedback` `DecisionCard`/`StatusSlot`；浅/深色 `--fb-*`/`--bw-*` 对比度检查；错误不自动消失 | 反馈 |

### 5.2 PR-2 P2-CRM-A

**A. `packages/connectors/test/tender-radar-p2-crm-contract.test.ts`（新增）**

| 断言 | 说明 |
|---|---|
| `listOpportunities({scope:'active', stage:'following', limit:20, cursor})` query 精确为传入键；v1.1 筛选：`accountId:'acc_1'`、`q:'智慧城市'`、`mine:1` 逐字发送（可与 scope/stage/limit/cursor 组合）；`q` trim 空不发送、>128 字符本地阻断 0 请求；`mine` 只发 `0|1`（不发 `scope=mine`、不发 `ownerId`）；不发送 `paused`/日期筛选；`normalizeOpportunityList` 按 `C2 §6.1.1` + v1.1 固定键解析：`id===opportunityId`、`primaryTenderId===tenderId`、`stage` 6 值、`paused` bool、`status` 镜像、`accountId/accountName/accountMatch/ownerId/ownerName` 可空恒出现（`accountId=null`→`accountName=null`）、`creditCodeMissing` bool、`tenderCount` 数字恒出现（直接透传服务端值，不本地按 `tenders` 算）、`allowedNextStages/adminRollbackStages` 不出现于列表项；**不产出 `pendingDuplicate`/平台计数（无 `counts`/stats 字段）**；响应 fixture 无 `counts` 键 | 机会列表契约（终稿 + v1.1） |
| `getOpportunity(id)` 解析 `C2 §6.1.3` + v1.1 全字段：含 `accountName`（可空恒出现）、`tenderCount`（恒出现）、`stageChangedAt`、`archiveOverride`、`account` 对象/null、`contacts[]`（`isPrimary` camelCase）、`tenders[]`（`{id,title,isPrimary,archiveState,stage,paused,revision}`，无 buyer/deadline/contentVersion）、`estimatedAmount:null`、`allowedNextStages/adminRollbackStages`、`createdAt/updatedAt`；**不解析/不消费 `timeline` 键**（响应带 `timeline` 也忽略）；`archiveReason:'manual'` 归一 `admin`；旧 `archiveOverride` 保留但不展示；账户软删投影 `accountId=null/accountName=null/account:null/accountMatch:null/creditCodeMissing=false/contacts=[]` | 详情/账户投影 |
| `getOpportunityTimeline(id)` 顶层数组 + 事件形状 `{id,kind,occurredAt,title,detail?,actor?,actorName?,edited,payload?,visibility?}` + 排序不本地重排 + 事件 id 原样（`audit-<id>` 不改写）+ 未知 kind 不丢失（保留事件但标题统一 `其他动态`、忽略原始未知 title，与 §3.5/§5.3.1 一致；四类新 kind 缺 title 用固定 title 兜底不丢弃）；`stage_changed` payload `{from,to,pausedFrom,pausedTo,rollback,note?,tenderId}`（仅 paused 翻转 `from=to='following'` 保留）、`opportunity_archived` `{reason,previousStage,archiveStateBefore,archiveStateAfter,tenderId}`（旧 `manual` 原因→`admin`）、`opportunity_unarchived` `{previousReason,stage,tenderId}`、`account_linked` `{accountId,accountMatch,creditCodeMissing,previousAccountId?}` 字段保留；未知 payload 字段忽略 | 时间线（`C2 §8`） |
| 阶段写：`updateOpportunityStage` 方法为 `PUT`、路径 `/v1/opportunities/:id/stage`（不是 PATCH）；body `{stage, note?}` 无 `revision/ifMatch`；传入 `ifMatch`/`idempotencyKey` 时 header 为 `If-Match: W/"<rev>"` 与传入 key 逐字（不自动生成第二个 key）；未知字段 `is_primary` 等不发送；`PATCH /v1/opportunities/:id/stage` 无调用 | 端点/头 |
| 归档写：`archiveOpportunity` `POST /v1/opportunities/:id/archive` body `{reason:'manual_abandoned'}`（UI 显式；省略也合法）；**不导出 unarchive 调用**（负向：不存在 `unarchiveOpportunity` 导出或无 UI 引用；`POST /v1/opportunities/:id/unarchive` 0 次）；`POST /v1/opportunities/:id/unarchive` 带字段的服务端 400 规则仅文档 fixture 备注 | 归档/unarchive 不接 |
| 写回包：`normalizeOpportunityWriteResult` 按 `C2 §6.2.0` **21 键固定**、可空键（`archivedAt/archiveReason/ownerId/ownerName/accountId/accountMatch`）恒出现 null、**不含 `archiveOverride`**（fixture 带 `archiveOverride` 也断言 normalize 输出不含/不消费）；`id===opportunityId`；`tenderId` 恒出现；`ETag` 解析/一致性 `W/"<revision>"` | 写回包（D20） |
| 旧写 additive：`POST /v1/tenders/:id/claim`（POST）/`DELETE .../claim`/`POST /v1/tenders/:id/status` 客户端不改路径/方法/旧 body 白名单；回包 additive `opportunityId/stage/paused/allowedNextStages/adminRollbackStages/accountId/accountMatch/creditCodeMissing` 存在时解析、缺失不崩；旧 status 不产生 `STAGE_TRANSITION_INVALID` | 旧客户端兼容（§9.7 #22） |
| 错误解析（四类 current）：机会 409/428 `current` 18 键 → `error.opportunityCurrent`（可空 null 恒出现；`stage/paused/status` 有值；`allowedNextStages/adminRollbackStages` 只留 6 值；`archiveReason` 旧 `manual`→`admin`）；`STAGE_TRANSITION_INVALID` 顶层 `error.allowedNextStages` 解析（不是只在 current 内；放在 `error` 与 `current` 同级）；422 `PAUSED_REQUIRES_FOLLOWING` 无 current；账户 409/428 current `{id,name,creditCode,revision,updatedAt}` → `accountCurrent`；联系人 current `{id,accountId,name,revision,updatedAt}` → `contactCurrent`（不含 phone/email）；**四类 current 不串形状**（P1 13 键仍进 `current`，含 additive `stage/paused/opportunityId` 时保留三键、旧 fixture 无三键输出仍 13 键）；`ACCOUNT_CONFLICT` 409 → code 保留不被压成 `CONFLICT` | 错误（`C2 §7`/D13） |
| 账户 normalize（v1.1）：`accountListItem` 解析 `{id,name,creditCode:null保留,creditCodeMissing,aliasCount,opportunityCount,revision,updatedAt}`（`creditCode:null` 保留 null 不补空串/未知；计数 0 保留；不本地计算）；`accountObject` 解析 `{id,name,creditCode,creditCodeMissing,revision,aliases[{id,alias}],createdAt,updatedAt}`；`listAccounts({q:'某公司', limit:20, cursor})` query 精确；`q` trim 空不发送、>128 字符本地拒绝 0 请求；**不解析/不产出 `pendingDuplicate`/`accountMatch`/`normalized_name`** | 客户只读（v1.1 收口 + D9） |
| 联系人 normalize：`contactObject` camelCase `{id,accountId,name,title:null,phone:null,email:null,wechat:null,isPrimary,note:null,revision,createdAt,updatedAt}`；`isPrimary` 非 `is_primary`；可空字段恒出现 null；列表信封 `{items,page:{hasMore,cursor?}}`（无 total）；`page.cursor` 仅 hasMore 出现；写回包 = contactObject；错误消息不含联系方式值 | 联系人（D10/D17） |
| `ProjectSource` round-trip 保留 `opportunityId`（空串/非字符串丢弃、旧项目无字段不编造）；`targetTenderId` 语义不变；`normalizeTenderShape` `/v1/tenders` 列表/delta additive `opportunityId/stage/paused` 保留且**不含**账户字段（不期待），`/v1/tenders/:id` 详情 additive `allowedNextStages/adminRollbackStages/accountId/accountMatch/creditCodeMissing` 保留 | additive 透传（D25/D26） |

**B. `apps/desktop/test/radar-p2-crm-main.test.ts`（新增，主进程 IPC/白名单/缓存）**

| 断言 | 说明 |
|---|---|
| rendererAction 白名单：`opportunity.stage` 接受 `PUT /v1/opportunities/:id/stage` + `exactKeys(['stage','paused','note'])`，拒绝多余键/body 内 `revision`/`ifMatch`、非法 stage、note trim 后 >4000 码点、非 boolean paused（`INVALID_ARGS`，0 HTTP）；**不本地拒绝 `paused:true`+`stage:'lead'`**（放行到服务端以 422 `PAUSED_REQUIRES_FOLLOWING` fixture 断言）；缺 `If-Match` 或格式错/缺 `Idempotency-Key` 或超 128/非法字符 → 本地拒绝 0 HTTP；合法 `If-Match` 原样透传（即使用本地缓存有更新 revision，也不得替换）；写失败/409/422/428 写 HTTP 严格 1 次（无自动重试）；**B7**：`crm:true + lifecycle:false`（capabilities `{lifecycle:false, crm:true}`）下该写仍带 `If-Match`、不被 strip 剥掉且成功；`crm:false` 渲染层 0 请求；`lifecycle:true` 既有 P1 写不回归 | 阶段/回填写（B7/§9.7 #17） |
| **B4/B3** 路径门与删除：`/v1/opportunities/:id/stage`、`/v1/opportunities/:id/archive` 的 `opportunityId` 从路径解码校验（无 `targetTenderId` 也触发后处理）；成功/冲突/`TENDER_DELETED` 均调用对应 lifecycle 方法；`account.contact.create`/`contact.update` 不触达 tender 缓存；主进程 404 不删行 | B4/B3 |
| `opportunity.archive`：仅接受 `POST /v1/opportunities/:id/archive` + `exactKeys(['reason'])` + `reason` 省略或 `=== 'manual_abandoned'`；`reason:'admin'/'deadline_passed'`/多余键拒绝 0 HTTP；`If-Match`+`Idempotency-Key` 强制 | 放弃归档（§9.7 #14） |
| 未注册写路径拒绝：renderer 写 `POST /v1/opportunities/:id/unarchive`、`POST /v1/accounts`、`PATCH /v1/accounts/:id`、`DELETE /v1/accounts/:id`、`POST /v1/accounts/:id/aliases`、`DELETE /v1/accounts/:id/aliases/:aliasId`、`DELETE /v1/contacts/:id`、`/v1/opportunities/:id/contacts`、`/api/v1/radar/admin/*` → 0 HTTP（`ACTION_REQUIRED` 或无权路径）；旧 `opportunity.share` `POST /v1/opportunities` 仍可用（P1 兼容） | 安全负向（D9/D12/D27） |
| 联系人写：`POST /v1/accounts/:id/contacts`（`account.contact.create`）`exactKeys(['name','title','phone','email','wechat','isPrimary','note'])`，`name` 必填 trim 1..128 码点、各字段上限（title128/phone64/email256/wechat128/note1024）超限 0 HTTP、`isPrimary` bool、空串允许（服务端归一 null）、未知字段（含 `is_primary`）拒绝；`PATCH /v1/contacts/:id`（`contact.update`）至少 1 键、`null`/空串清空可空字段、`name` 不可 null；两者必带 `If-Match`+`Idempotency-Key`；**POST 的 If-Match 是父账户 revision（测试传入 account revision 原样透传）；PATCH 的 If-Match 是联系人 revision**；联系人与机会路径都不含 `/v1/opportunities/:id/contacts`（请求 0 次）；日志/错误结果字符串不含样例 phone/email 值 | 联系人写/隐私（D10/§9.7 #19） |
| 错误透传：主进程把四类 current 与 `error.allowedNextStages` 原样透传到 renderer（机会 18 键不掉成 `CONFLICT`/`VALIDATION_ERROR`；账户/联系人 current 不被丢弃；P1 13 键 current 仍走 P1 解析；422 码保留） | 信封（`C2 §7.2`） |
| `applyOpportunityConflictCurrent`（B5）：通过构造合并 P1 Tender 后 `upsertTender(source='conflict')`，同步 SQL 列 `archive_state/archived_at/archive_reason(镜像两值)/revision/updated_at/detail_revision=NULL` + payload additive `opportunityId/stage/paused/followUp.status/claim/followUp.owner*/account*/allowed*` + `syncAttachmentFlagsForTender` + 广播 1 次；仅更新 current 有的字段（current 无 `contentVersion/attachmentsVersion/title` → 保持既有 SQL/payload；`buyer/deadline/archiveOverride` 保持不动）；不删行/不重放；`archiveState` 变 archived 但 `archiveReason:null` 不编造；`listTenders({archiveState:'archived'})` 命中新归档行 | 冲突合并缓存（B5/§9.7 #17） |
| 写成功回填（B4/B5）：`PUT /stage`/`POST /archive` 200（21 键）经 `finalizeOpportunityWrite` 取 `data.tenderId` 调 `applyOpportunityWriteResponse` → `upsertTender(source='write')`：SQL `archive_state/archive_reason(镜像两值)/updated_at/title/content_version/attachments_version/revision` + `detail_revision=NULL` + payload additive（`opportunityId/stage/paused/followUp.status/claim/followUp.owner*/account*/allowed*`）+ `syncAttachmentFlagsForTender` + 广播；回包无 `archiveOverride`；不二次 GET；`buyer/deadline` 既有值保留；`POST claim` additive 账户三项追加进缓存；旧回包缺字段不崩；**B3**：`TENDER_DELETED` 走 `markTenderDeleted`（删行/批注缓存 + tombstone + 附件索引字节清理 + list 不含 + 不重试 + 不调用 patch-only）；`NOT_FOUND`(404) 行保留/无 tombstone/0 自动刷新；403/422 不改缓存 | 回填/删除/404（B3/B4/B5；§9.7 #10/#21） |
| 无 CRM 本地 SQLite：构造 `radar-lifecycle.db` 后执行机会/客户/联系人读写 → 表清单与 `schema_version` 不新增 CRM 表/列；无对应用户数据文件落盘；离线（transport 失败）时无本地账号/联系人文件被写；账户/联系人写不写 `radar_tender` revision/delta 状态 | 存储边界（§9.7 #24） |
| 导入 additive：`bidImportTender` 从机会详情带 `opportunityId` 导入 → 成功 `project.json.source.opportunityId` 写入且 `targetTenderId` 仍是公告 id；`snapshot` 形状不变不含 stage/archive；已有同 `targetTenderId` 项目 → 走判重冲突/打开已有、不覆盖/不自动新建；旧项目无 `opportunityId` 打开/判重不重写文件字节；`bidImportLookup/Batch` 仍按 `targetTenderId` + 账号归属；`targetTenderId===opportunityId` 的请求被拒或核实失败（不合成机会 id） | 导入衔接 |

**C. `apps/desktop/test/radar-p2-crm-ui.test.tsx`（新增，重点否定式）**

| 断言 | 说明 |
|---|---|
| **`crm !== true`（capabilities 缺失/`crm:false`）**：不渲染 `机会`/`客户` 导航（无 P2 二级导航项与页面容器）；默认仍 P1 公告列表 + 旧状态 UI；**`/v1/opportunities*`（含 timeline）、`/v1/accounts*`、`/v1/contacts*` 请求数 === 0**，P2 写 action 0 次；无任何「平台尚未提供接口」占位；tender additive `opportunityId/stage/paused` 不渲染阶段徽标（按未知字段忽略） | 导航/请求否定式（§9.7 #8/#5） |
| `capability_unknown`：同 `crm !== true`（不显示 P2 导航、0 次 P2 请求），等待快照后若 `crm:true` 才切换 | 竞态 |
| `crm:true` 默认导航：默认进 `机会`，二级导航含 `机会/公告/客户`；`公告` 切回 P1 列表（搜索/归档分段/已移除/已导入打开/手动商机仍在）；公告行带 `opportunityId/stage/paused` 时显示阶段徽标 + `已暂停` 标记，点击进入机会详情；公告行缺 `opportunityId` 不显示徽标 | 导航 |
| 机会列表：首屏 `GET /v1/opportunities?scope=active&limit=20`（无 paused/stage/accountId/q/mine/from/to/cursor）；列表响应 fixture **无 `counts` 键**、**不显示漏斗摘要条（无占位/无前端自算/无任何 stats 请求）**；列按终稿 + v1.1：阶段徽标/标题/客户列（`accountName` 非空→显示客户名；`accountId:null`→`未关联客户`；**不逐行拉客户/机会详情补名**）/关联公告数（`tenderCount` 直接显示服务端值，不本地算）/负责人 fallback 不渲染短 userId/`ownerId:null`→`未认领`/更新时间；v1.1 筛选控件：客户筛选（选项来自 `GET /v1/accounts` 列表，选中发 `accountId=<id>`，未选不传；无「未关联」选项）/关键词搜索（输入发 `q`，trim 空不发，>128 本地阻断 0 请求；不发未定义的其它参数）/仅我负责开关（开启发 `mine=1`，**不发 `scope=mine`**）；阶段筛选 6 值（无 `已暂停` 项）发单值 `stage=`；归档分段发 `scope=archived`；**任一筛选变更重置 cursor 与列表后从首屏重拉**（旧筛选晚到响应不覆盖）；翻页带 `cursor`，重复 `opportunityId` 去重不重复渲染、不编造总数；`加载更多` 到底后消失；400 `VALIDATION_ERROR` 常驻提示 + 关闭；筛选成功空 `没有符合条件的机会` + `清除筛选` | 列表/筛选/漏斗否定式（§9.7 #20 + v1.1） |
| v1.1 验收 #25–#28 桌面断言：**#25** 列表/详情直接渲染 `accountName`（null→未关联客户）与 `tenderCount`（P2 恒 1，直接显示不本地算；`accountId=null` fixture 断言 `accountName=null`；列表与详情同值；0 次逐行拉详情/客户详情）；**#26** `mine=1` 仅作为 query 发送、`accountId` 仅选客户时发送（无未关联选项、不发空串）、`q` trim 空不发/>128 本地阻断、三者与 scope/stage/limit/cursor 组合、任一变更重置 cursor 从头请求；**#27** `accounts?q` 搜索（trim 空不传、>128 阻断）、列表项渲染 `creditCodeMissing/aliasCount/opportunityCount`（0 也显示）、列表项不渲染/不解析 `accountMatch`/`pendingDuplicate`、`accountObject` 有 `creditCodeMissing` 无 `aliasCount/opportunityCount`、关联机会仅经 `GET /v1/opportunities?accountId=`；**#28** 列表响应 fixture 无 `counts` 键 → 不渲染漏斗摘要条、无占位、`/v1/opportunities/stats` 请求 0 次（断言所有请求 path 非 stats） | v1.1 #25–#28 否定式（B11） |
| 机会列表空/错/离线：成功空 `还没有机会` + 小字 + `查看公告`/`刷新`；失败保留已加载内容 + `机会读取失败：{原因}` + `重试`/`关闭`；离线无内存数据 `当前离线，暂时无法读取平台数据` + `重试`（不显示空态） | 三态 |
| 机会详情骨架：渲染 9 区块（头部/归档横幅/阶段卡/结果回填/关联公告/联系人/标书项目/活动时间线/P1 跳转），**不渲染报价、平台投标文件、投标记录区块，也无「平台尚未提供接口」占位**；`estimatedAmount:null` 不显示金额/报价行；头部客户名用 `account.name ?? accountName`（`accountId=null`/`account:null` → `未关联客户` 不可点）；`following+paused=true` 显示 `已暂停` 标记且不把 paused 当阶段；`ownerName` 优先否则 `已认领（其他成员）`（不渲染短 userId）；**B9**：机会详情联系人区无论 active/archived 都不显示新增/编辑/删除按钮或表单，0 次 `POST/PATCH/DELETE` 联系人请求；归档机会联系人区固定只读说明 `已归档机会的联系人仅供查看；新增或编辑联系人请在客户详情页操作。` | 骨架/占位否定式 + B9（§9.7 #20） |
| 客户匹配提示（仅机会详情等）：`accountMatch=exact_credit` → `客户按统一社会信用代码精确匹配`；`exact_name` → 固定 `客户信息由平台按名称精确匹配建立，待管理员核实/可归并`；`created` → `客户由平台按名称新建，待管理员核实/可归并`；`creditCodeMissing=true` → `统一社会信用代码缺失` 标记；`accountMatch=null` 不显示提示；详情 `account.name` 作为客户名显示可点击进客户详情；账户软删投影 accountId null 时显示未关联客户且不显示匹配提示 | 匹配提示（§9.7 #19） |
| 归档态：`archiveState='archived'` 显示 P1 归档横幅原文（含「不能认领、推进状态或生成新详评」）+ 机会原因映射 `manual_abandoned→主动放弃`/`admin→管理员归档`/`deadline_passed→截止已过（自动归档）`（`manual` 归一 admin → `管理员归档`）；恢复公告缓存后按 §1.5 写镜像原因；归档态阶段入口只剩 `allowedNextStages` 允许项（如 `['lost']` 当前 won 更正/`['won','lost']` 或空数组显示 `已归档 · 仅可回填中标/未中标结果`）；认领/取消认领禁用/不显示 + 请求 0；归档态**不可认领/不可推进阶段**（点击入口 0 请求）；`ownerId===null` + 归档 + 结果回填确认前显示固定提示，已认领归档不显示；归档原因 null 不显示原因段不编造 | 归档只读（§9.7 #13/#14） |
| 阶段按钮只照服务端：服务端 `allowedNextStages:['following','bidding']` → 只渲染这两个目标按钮（不出现其余 4 个）；`allowedNextStages:[]` → 无阶段按钮；`adminRollbackStages:['lead']` → 出现 `管理员回退` 分组；普通用户 `adminRollbackStages:[]` → 无该分组；服务端下发非推导值（如 `adminRollbackStages:['bidding']` 在 following 上）桌面照渲染不自算过滤；确认模态文案按 §3.5 表（管理员回退正文含审计/时间线回退标记）；写请求 body 精确 `{stage:'following'}`（无 `paused`/`revision`/`ifMatch`），header `If-Match: W/"<revision captured at modal open>"` + `Idempotency-Key`，模态打开后后台刷新行 revision r5→r6，确认仍发 `W/"5"`；回包一次回填 21 键字段（`allowedNextStages/adminRollbackStages/revision/stage/paused/archiveState/accountMatch/creditCodeMissing/...`）且不产生二次 GET | 阶段/回退（§9.7 #11/#16/#21） |
| 结果回填/非法迁移/暂停：活跃行选 `won`/`lost` 走同一确认（文案按 P1 活跃行），textarea note 4000 码点 emoji 通过且逐字到传输层、4001 码点本地阻断请求 0 + `结果说明不能超过 4000 字`；归档行确认文案按 P1 归档行 `回填中标结果` 且只渲染服务端允许目标；服务端 409 `STAGE_TRANSITION_INVALID`（`error.allowedNextStages` + `current` 18 键）→ 常驻 `这次阶段变更没有提交` 卡 + `刷新最新`/`关闭` + 可展示服务端 `allowedNextStages` + 保留当前阶段/选择 + 请求数保持 1（不自动重放）；422 `PAUSED_REQUIRES_FOLLOWING` → 常驻 `已暂停仅适用于跟进阶段` 卡 + `关闭`，不自动重发；归档态旧 target 被禁服务端 409 `TENDER_ARCHIVED` → 归档卡；归档+过期 If-Match 允许目标 `REVISION_CONFLICT` → 冲突卡（两码分别处理） | 结果/非法迁移/暂停（§9.7 #11/#12/#13） |
| 放弃并归档：点击 → `放弃并归档` 确认模态（正文按 §3.5），确认发 `POST /v1/opportunities/:id/archive` body 精确 `{reason:'manual_abandoned'}` + `If-Match` + `Idempotency-Key`；成功后本地状态转 archived/更新列表并回填 21 键；已归档不显示该动作；页面无 `恢复归档`/`取消归档` 按钮且无 unarchive 请求（`POST /v1/opportunities/:id/unarchive` 0 次） | 归档写/不接恢复（§9.7 #14） |
| 写防连点与不重放：对阶段确认/回填/归档/联系人新增/联系人编辑各做 N=2/3/10 同一拍连点 → 底层 transport 对应 action 请求数 === 1 且 `Idempotency-Key` 只出现 1 个；成功后再次操作 → +1（新 key）；409 `REVISION_CONFLICT`/`TENDER_ARCHIVED`/`TENDER_DELETED`/428/422 后该写 action 请求数保持 1（**不自动重放**），自动补全详情 ≤1（不带 If-None-Match），点 `刷新最新` 另发 1 次详情、之后需用户重新确认才新写（新 key）；取消模态重开旧 key 未出现在任何请求、新确认用新 key；失败同 body 重试复用失败尝试同一 key（服务端幂等重放不产生新 revision/审计/事件）；模态打开不占 gate | 防连点/不重放（§9.7 #17） |
| 冲突卡：409 `REVISION_CONFLICT` 机会 current 18 键摘要 `最新版本 r{rev} · 阶段 {中文} · 客户 {account.name 或 未关联客户} · 认领：{fallback} · 更新于 {MM-DD HH:mm}`、`你的操作没有提交，输入和草稿已保留。`；保留草稿/输入；仅 1 个冲突卡节点；不显示短 userId；`刷新最新` 为独立新请求；409 `TENDER_ARCHIVED` 切只读 + 归档卡 + `{动作中文}没有提交`；写 403 动作级常驻卡（不清缓存/不改 token/不重试，请求 1 次，无重试动作）；`TENDER_DELETED` 已下线卡（保留已导入项目打开） | 冲突/归档/403（§9.7 #13/#17） |
| 关联公告：详情 `tenders[]` 卡片按终稿摘要字段（标题、主公告标识、`archiveState`、`stage/paused`、`revision`）；**不显示采购人/截止/contentVersion（未在摘要字段，不额外请求公告详情补字段）**；多公告显示 `多条公告由平台归并到同一机会` 且**无合并/拆分按钮**；同时显示 `客户：{account.name 或 未关联客户}` 与提示 `原始采购人保留在公告中，客户归并由平台完成`；点公告卡打开 P1 `RadarDetail` 并沿用 P1 原文/附件/批注/详评/导入（不复制公告内容） | 关联公告（§9.7 #20） |
| 联系人-未关联客户：`accountId=null` → 固定 `该机会尚未关联客户，暂不能添加联系人`，**无 `添加联系人` 按钮/表单**；`/v1/accounts/:id/contacts` 与 `/v1/opportunities/:id/contacts` 请求数均 0；无关联/新建客户入口；客户详情/机会详情均无写请求 | 未关联客户（§9.7 #19/B9） |
| 联系人-只读/读写分工（B8/B9）：机会详情（active 与 archived 两种 fixture）展示 `contacts[]` 只读列表、无新增/编辑/删除按钮、无表单、`POST/PATCH/DELETE /contacts*` 请求数 0、无 `在客户详情中管理联系人` 触发的写请求（点击仅切客户详情页）；客户详情页是唯一写入口：空态 `还没有联系人` + `添加联系人`，读 `GET /v1/accounts/:id/contacts?limit=50&cursor=` 按 `created_at ASC, id ASC`；新增/编辑 `ConfirmModal` 发 `POST /v1/accounts/:id/contacts`（body 精确字段，`name` 必填、`isPrimary` camelCase）+ `If-Match: W/"<accountObject.revision>"` + `Idempotency-Key`，201 contactObject 回填；编辑 `PATCH /v1/contacts/:id` 捕获 `contact.revision`，清空可空字段发 `null`/空串；**B8**：返回 `isPrimary=true` → 本地把同 account 其它联系人置 false、替换/追加本条、按 `createdAt ASC, id ASC` 排序；`isPrimary=false` → 只替换本条、其它不动、顺序不变；**均不产生第二次 GET**；父账户 revision 不因新建联系人变化（后续新增仍用同一 account revision）；409/428 用对应 current 形状合并本地对象并保留表单；`DELETE /v1/contacts/:id` 0 次、无删除按钮；错误卡/console/log 不含样例 phone/email；本机联系人折叠区 `本机联系人（仅本机）` + 固定文案 + 保留删除本机联系人，无上传/合并 | 联系人（B8/B9/D27/§9.7 #15/#19） |
| 标书项目区：已有导入项目（按 `targetTenderId`/`opportunityId` 本地判重）显示 `已导入标书 · 打开`；点击打开 → **`/v1/tenders*`、`/v1/opportunities*`、`/v1/accounts*` 等雷达网络请求数 === 0**；未导入显示 `导入到标书写作`；多公告机会点击导入 → 必须先选具体公告（未选时按钮 disabled/阻断，请求 0），选中后 `targetTenderId` 是所选公告真实 id（测试断言 payload 等于公告 id、不等于 opportunityId）且写 `source.opportunityId`；已有同 `targetTenderId` 项目走 P1 打开已有/冲突不覆盖；无平台投标文件区块/上传/占位 | 导入/零网络（P1 §8.3 否定式保持） |
| 时间线（B2）：独立端点 `GET /v1/opportunities/:id/timeline`（顶层数组）调用 1 次、详情响应即使含 `timeline:[]` 也不使用内嵌；事件按服务端顺序渲染**不本地重排**（不走 `buildChangeFeed` 时间排序）、事件 id 原样 key（`audit-<id>`，缺 id 用 `normalizeTimelineItem` 确定性 fallback 非下标）、重复 id 去重；**缺 title 兜底**：`stage_changed`→`阶段变更`/`阶段回退`、`opportunity_archived`→`商机归档`、`opportunity_unarchived`→`商机恢复`、`account_linked`→`关联客户`、未知/其它 kind→`其他动态`（不显示原始未知 title）；四类新事件渲染（only-paused flip 显示 `暂停状态`、rollback 徽标、归档原因、account_linked 说明、不显示技术 code）；未知 kind 保留 + `其他动态` + actor/时间；归档 200；成功空 `还没有活动记录`；失败 `时间线读取失败：{原因}` + 重试；**404 固定 `这条商机的活动记录不存在或不可见` + 关闭（不冒充网络错/不复用 P1 详情 404 文案）**；公告详情 `GET /v1/tenders/:id/timeline` 同样渲染并入机会级新事件（同 id 去重/不重排/未知 kind `其他动态`） | 时间线（B2/§9.7 #18） |
| 客户列表只读（v1.1）：搜索框走平台 `q`（输入 trim 非空→`GET /v1/accounts?q=...&limit=20`；trim 空不传 `q`；>128 字符本地阻断 0 请求 + 可读提示；**不做本地过滤/不做假搜索、不本地转义 `%`/`_`**）；行显示显示名、信用代码（缺失不显示 `未知`）、`creditCodeMissing=true` → `统一社会信用代码缺失` 标记、别名数 `aliasCount`（0 显示）、关联机会数 `opportunityCount`（0 显示）、更新时间；**不显示/不解析疑似重复标签与 `pendingDuplicate`（即便 stub 响应夹带也不渲染）**；**不显示 `accountMatch`**（账户接口无该字段）；搜索/改查询重置 cursor/列表（旧响应丢弃）；`加载更多` 带 cursor、到底消失、不编造总数；默认空态 `还没有客户` + 小字 + `刷新`；搜索成功空 `没有匹配的客户` + `清除搜索`；加载失败 `客户读取失败：{原因}` + `重试`/`关闭`；离线无数据 `当前离线，暂时无法读取平台数据` + `重试`；无新建/编辑/合并/确认疑似重复按钮/表单，对应写接口请求 0 | 客户列表（v1.1 收口 + D9/§9.7 #19/#20） |
| 客户详情只读（v1.1）：`GET /v1/accounts/:id` 显示名 + 信用代码（缺失不显示未知）+ `creditCodeMissing=true` 标记 `统一社会信用代码缺失` + 别名只读列表（`aliases[{id,alias}]`，无编辑/删除别名按钮）+ 创建/更新时间 + 原始采购人说明逐字 + **联系人可读写（唯一入口，分页 50/cursor，B8 本地 isPrimary 规则）**；**无 `accountMatch`/疑似重复/规范化全称**；**关联机会列表（v1.1 恢复）**：`GET /v1/opportunities?accountId=<id>&scope=all&limit=20` 分页、`加载更多` 带 cursor、不编造总数、点击行进入机会详情、加载中 `正在加载关联机会…`、成功空 `这个客户还没有关联机会`（仅成功空）、失败 `机会读取失败：{原因}` + `重试`/`关闭`（不冒充空/不本地拿已加载机会凑）；**不做客户级时间线聚合**；无客户编辑/合并/删除别名入口且写请求 0；404（不存在/软删）→ `这个客户不存在或已下线` + `返回列表`/`关闭`（不冒充网络错/不显示空态） | 客户详情（v1.1 收口 + D9/§9.7 #19） |
| 反馈/主题/隔离：所有新界面错误卡常驻手动关闭（不自动消失）；浅色/深色令牌对比度；无 `alert/confirm/showMessageBox`；不新增第五反馈渠道；切账号清空机会/客户/联系人/时间线/详情内存并丢弃旧账号晚到响应（N-A 模式），A 数据不出现在 B 视图；离线写按钮 disabled title `当前离线，联网后才能提交` + 请求 0 | 反馈/隔离 |

**D. `apps/desktop/test/radar-p2-crm-project-import.test.tsx`（新增或并入 C）**：多公告选择公告（未选阻断 0 请求/选中后 targetTenderId 为真实公告 id）、`source.opportunityId` round-trip 与旧项目无字段不重写、判重命中不新建/不覆盖、`已导入标书 · 打开` 零雷达网络、打开已有项目（归档/删除/离线）雷达请求 0（沿用 P1 §8.3 否定式，P2 增加机会详情入口不破坏）。

### 5.3 必须保持不红的既有 P1 测试（回归清单）

| 文件 / 既有断言 | 为什么必须绿 | 约束 |
|---|---|---|
| `packages/connectors/test/tender-radar-p1-1b-p1-3-contract.test.ts`：`P1-1b news read path`（无参旧分支只旧 7 字段/`listNewsPage({})` reject `VALIDATION_ERROR`/详情 additive 与 404 `NOT_FOUND`/无 snapshot 泄漏）、`P1-1b ETag/If-None-Match/304 ... news` | P1 news 契约冻结 | PR-1 不改无参分支/`listNewsPage({})` reject/304 行为；新增 kind 只 additive；`publishedAt` null 新 fixture 不破坏原测试；`page.cursor` 仅 hasMore 出现（原测试 hasMore:true 带 cursor 仍过） |
| `apps/desktop/test/radar-p1-0-transport-chain.test.ts`：`P1-0 ② old write body whitelist is unchanged; only status.note ...`（`status` 白名单/旧 6 值/body 无 revision/ifMatch）、`P1-0 ④ WriteGate ...`、`P1-0 ⑤ 409/428 never auto-replay`、`P1-0 ⑦ Idempotency-Key/If-Match ...`、`P1-0 ⑧` 能力位 `:434/453/457` 四键 `toEqual` | 旧 status 豁免与写通道基线 | PR-2 不碰 `POST /v1/tenders/:id/status`（POST 不是 PUT）action/白名单/旧 6 值；旧 `/status` won/lost 豁免留在服务端，桌面旧路径不改；§1.1 additive 解析规则保证四键 `toEqual` 不破 |
| `apps/desktop/test/radar-p1-1a-lifecycle-capabilities-attachments.test.ts`：`:319` legacy、`:333` 四布尔 full/partial（`:336/367/444/449/480` 四键 `toEqual`）、`:423` capability_unknown | 能力位逐位门控 | §1.1 `newsPaging/crm` 仅服务端显式带键时出现、`ALL_FALSE` 保持四键；不整包误判 legacy |
| `apps/desktop/test/radar-p1-1a-account-personal.test.ts`：`P1-1a local buckets ...`、`P1-1a annotationDrafts validation ...`（`:807/872/936/979/1008/1089`） | 账号桶隔离/旧桶不写/草稿 | §1.4 只加 `newsRead` additive 且**空对象不写键（`serializeAccountStore`）**，`:851` 键精确断言与旧桶/`shared`/`privacy` 规则保持绿；新增空桶/首 mark/unmark 后键集断言见 §5.1 B；`personal.load` 旧响应 epoch 不破 |
| `apps/desktop/test/radar-p1-4-annotations-main.test.ts:602`（P1-4 迁移复制测试：`Object.keys(account).sort()).toEqual(['annotationDrafts','manual','overlays'])`） | 账号桶精确键（B1） | §1.4 `serializeAccountStore` 在 `newsRead` 为空时省略该键；该断言**原样保持绿**（不修改期望）；同时补「mark 后文件含 newsRead」断言 |
| `apps/desktop/test/radar-p1-1b-p1-3-sync-write.test.ts`：`:1462` `B4 主进程 status.note trim 校验与逐字透传`、`:867` `applyConflictCurrent`（P1 13 键 current）、`:1055` BLOCK 8 写前预检、`:699/804/846/912/1000` 写冲突/回填 | P1 写路径/旧 current 形状/旧 status 行为 | P1 `applyConflictCurrent` 与 13 键 `TenderConflictCurrent` 不改；P2 用独立 `applyOpportunityConflictCurrent`/`opportunityCurrent`/`accountCurrent`/`contactCurrent`；P2 新 action 不改旧 `/tenders` 预检行为；`normalizeConflictCurrent` 仅 additive stage/paused/opportunityId，旧 fixture 输出仍 13 键 |
| `apps/desktop/test/tender-radar-p1-1b-p1-3-ui.test.tsx`：`:224` 模态捕获 expectedRevision、`:259` 连点 N=3=1 次、`:299/347` 409 冲突与 owner fallback、`:356` TENDER_ARCHIVED、`:418` 428、`:472` status.note、`:510` 归档未认领 won/lost、`:1522` `N-A loadSettings：account-changed 清空并重载 usage/news` | P1 UI 写流程/文案/资讯旧行为 | PR-1 改造 news 加载需保持：legacy/无 newsPaging 时每次 `loadSettings` 仍**恰发 1 次无参 `GET /v1/news`**、`usage` 与 `news` 错误解耦后有关 usage epoch 的断言不变（测试 `/v1/news` stub 返回 `[]` 仍被调用 1 次）；PR-2 不碰公告详情/旧状态控件/写确认结构 |
| `apps/desktop/test/radar-p1-2-read-path-archive.test.tsx`：`:208/301/426` 旧归档原因 `manual` → `管理员归档`；`:890-896` `radarCapabilityGates` `toMatchObject` | 旧归档原因映射与门控结构 | `archiveReasonLabel`/`tenderArchiveReasonLabel('manual')` 仍返回 `管理员归档`（`手动归档` 为兼容别名副文案，不替换主文案）；`deadline_passed` 仍是 `截止已过（自动归档）`；新增 `manual_abandoned/admin` 只 additive；gates 新字段 additive（`toMatchObject` 不红） |
| `apps/desktop/test/tender-radar-ticker.test.tsx`（全部现有 9 条 `it`（评审确认 9 条）：空数据 `暂无动态` + 高度恒定、点击按钮参数为资讯、复制跑段 aria/tabindex、hover/focus/touch 暂停、reduced-motion 左右翻页、同步健康状态点、重渲染不重建动画） | 资讯 ticker 兼容 | PR-1 新 props 全可选且缺省行为 = 现状；不改动画机制/高度/class/`TICKER_MAX_ITEMS=12` |
| `apps/desktop/test/radar-p1-7-feedback.test.ts`：`:25` 雷达 surface/主进程新文件无 `alert/confirm/showMessageBox` + 不用 `RadarToast`；`:62` `--fb-*` 浅/深对比度 | 反馈渠道/主题 | 新组件/新主进程文件同样不得出现原生弹窗与硬编码浅色；错误只用 `shared/feedback` |
| `apps/desktop/test/radar-p1-6-project-model.test.ts` / `radar-p1-6-project-ui.test.tsx` / `project-source-lookup.test.ts`：`accountId`/`snapshot` round-trip、无 source 手动项目可见、本地判重、旧 local 认领 | 标书项目归属 | PR-2 只 additive `opportunityId`；`normalizeSource`/`sourceTag` 保留旧字段与语义；旧项目读不重写；打开已有零网络 |
| `apps/desktop/test/tender-radar-p1-1b-p1-3-ui.test.tsx:679/734`、`:788/839/876/913`、`:2177` 等读路径/账号切换/403/批注门控 | P1 读路径/权限分支/能力门控 | §1.2/§1.5 不改 P1 分支语义；`radar-list`/`radar-detail` additive 保留全部既有行为 |

> 说明：如果实现中发现某条既有 P1 测试与 `C2` 终稿**真冲突**（不是实现选择），不要在本包擅自改口径/改测试期望，按 §6.5 回报，由 owner/平台裁决后另开 PR；**已由评审/owner 裁决的 §5.3.1（U1–U4）不在此列**，按 §5.3.1 新断言执行。

### 5.3.1 需更新期望的既有 P1 测试清单（B2；不再声称全部原样绿）

按评审裁决 B2：任意有 `kind` 的事件缺 `title`/空白 `title` 时用固定 title 表/通用文案兜底（未知及非 P2 四类 kind → `其他动态`；P2 四类见 §3.5）；不再丢弃缺 title 的事件；未知 kind 统一 `其他动态` 且不显示原始未知 title。以下既有 P1 测试期望**必须同步更新**（与 P2 实现同一 PR 或紧随的前置 commit，更新后才可视为回归绿）：

| # | 文件 / 旧断言（基线 `2e195a89`） | 新断言（写死） | 原因 |
|---|---|---|---|
| U1 | `packages/connectors/test/tender-radar-normalize.test.ts:127`：`expect(normalizeTimelineItem({ ...base, title: '  ' })).toBeNull()`（`base.kind='analysis'`） | `expect(normalizeTimelineItem({ ...base, title: '  ' })).toMatchObject({ id: 'e1', kind: 'analysis', title: '其他动态' })`（非 null；空 title 不丢事件）；保留 `normalizeTimelineItem(null)` 为 `null` | 缺 title 事件兜底不丢弃（`C2 §8` 冻结要求） |
| U2 | `packages/connectors/test/tender-radar-p1-0-contract.test.ts:245`：`expect(normalizeTimelineItem({ id: 'x', kind: 'annotation-1', title: '  ' })).toBeNull()` | `const fallback = normalizeTimelineItem({ id: 'x', kind: 'annotation-1', title: '  ' }); expect(fallback).toMatchObject({ id: 'x', kind: 'annotation-1', title: '其他动态' }); expect(fallback).not.toBeNull()`；并补「未知 kind + 缺 title」不丢用例（无 title/空白 title、带 actor/occurredAt/payload） | 同上 |
| U3 | `apps/desktop/test/radar-p1-2-read-path-archive.test.tsx:429`：`expect(text).toContain('时间线事件')`（fixture 含 `id:'future-1', kind:'brand-new', title:'未来事件'`） | `expect(text).toContain('其他动态')`；`expect(feed.textContent).not.toContain('未来事件')`（未知 kind 不展示原始未知 title）；并断言 `screen.getAllByTestId('change-entry')` 中存在该未知事件行（标题 `其他动态`） | 统一通用文案 `其他动态`（`C2 §8`） |
| U4 | `apps/desktop/test/tender-radar-decision.test.ts:224-230`（`buildChangeFeed` 用例名「drops the rows nobody can explain」，timeline 含 `{id:'e5',kind:'mystery',title:'看不懂'}`） | 断言改为：`expect(text).toContain('其他动态')`；`expect(text).not.toContain('看不懂')`（保留原名不泄漏）；建议改用例名为「turns kinds into sentences and degrades unknown kinds to 其他动态」；可补 `expect(feed.some(e=>e.title==='其他动态')).toBe(true)` | 未知 kind 不丢弃、以 `其他动态` 兜底且不展示原始未知 title |

补充断言（新测试，不替换上述）：`normalizeTimelineItem` 对四类新 kind 缺 title 的兜底（`stage_changed`→`阶段变更`，payload.rollback=true→`阶段回退`；`opportunity_archived`→`商机归档`；`opportunity_unarchived`→`商机恢复`；`account_linked`→`关联客户`）；未知 kind 缺 title/带 title 都返回非 null 且 title 为 `其他动态`；`normalizeTimelineItem({ kind: '' })`/`null` 仍 `null`。

其余 §5.3 清单中的 P1 测试（news、写路径、能力位、归档原因、ticker 等）按对应约束保持原样绿；B1 的 P1-1a/P1-4 精确键断言通过序列化省略空键保持原样绿（不列入本表）。

### 5.4 终稿 §9.7 验收清单逐条映射（`C2 §9.7` v1.2 **编号 1–28**；1–5 为 draft4 B7 保留 5 条，6–24 为 P2 新增 19 条，25–28 为 v1.1 新增 4 条）

> 说明：任务口径曾称「§9 的 22 条」，但 `contract-p2.md` v1.2 §9.7 实际为 **1–28 条**（1–5 draft4 B7 保留 + 6–24 v1.0 新增 19 条 + 25–28 v1.1 新增 4 条，已按平台 `p2-contract-v12` head `63c834190` 核对）。本表按 1–28 全量映射，无遗漏；标「平台侧」的条目由平台后端测试主验，桌面侧仍需对应客户端/UI 兼容断言（表内列出）。

| # | 终稿验收点（摘要） | 归属 | 桌面测试文件/断言映射（含否定式） |
|---|---|---|---|
| 1 | 旧客户端不传新参数/不发 If-Match 行为与今天一致；旧端点回包形状逐字段不变 | 平台侧 + 桌面 P1 兼容 | `radar-p1-0-transport-chain.test.ts`（旧写白名单/旧请求 shape）、`tender-radar-p1-1b-p1-3-contract.test.ts`（news 无参旧 7 字段）、`radar-p1-1b-p1-3-sync-write.test.ts`（P1 写/回填）；PR-2 断言旧 `/tenders/*` 客户端方法/请求 body 未改、P1 测试全绿 |
| 2 | 旧客户端（0.1.7 与 P1 桌面）读带 `stage/paused/opportunityId` 新回包不崩、渲染不变（忽略未知字段） | 平台侧 + 桌面 P1 兼容 | 新增 contract fixture：P1 `Tender` 带三 additive 字段经 `normalizeTender` 不崩/P1 渲染不变（不显示阶段徽标在 `crm!==true` 时，§5.2 C）；`radar-p1-2-read-path-archive.test.tsx` 等既有 P1 渲染测试保持绿 |
| 3 | 旧 `POST /v1/tenders/:id/status` active 态 `following→lost` 仍 200（审计 legacy） | 平台侧 + 桌面 legacy 路径 | `radar-p1-0-transport-chain.test.ts:167` 旧白名单/旧 6 值不变；`radar-p1-1b-p1-3-ui.test.tsx:472/510` 旧写 UI；PR-2 断言 `POST`（非 `PUT`）旧 action 不变、legacy（`crm!==true`）不调 `/v1/opportunities`；不要求桌面触发 `STAGE_TRANSITION_INVALID` |
| 4 | `/v1/news` 旧无参形状不变；带参 `{items,page:{hasMore,cursor?}}` 与桌面 `NewsPage` 一致；400 `VALIDATION_ERROR`/404 `NOT_FOUND` 走 P1 信封 | 平台侧 + 桌面连接器 | `tender-radar-p2-news-contract.test.ts`（信封/错误码/无 total/无顶层 hasMore/nextCursor/`listNewsPage({})` reject）；`tender-radar-p1-1b-p1-3-contract.test.ts` 保持绿 |
| 5 | `/v1/me.capabilities` 缺 `newsPaging/crm` 时桌面不调用 P2 能力（legacy） | 桌面侧为主 | `radar-p2-news-main.test.ts`/`radar-p2-news-ui.test.tsx`（缺 capabilities 只无参 news、`/v1/news/:id` 0 次、kind 0 次）；`radar-p2-crm-ui.test.tsx`（`crm!==true` 无导航、P2 请求 0 次）；`radar-p1-1a-lifecycle-capabilities-attachments.test.ts` 保持绿；夹具含 `capabilities:{}`（6 位缺省 false） |
| 6 | news 参数化：带任一参数返回 `{items,page}`；cursor 仅 hasMore=true；kind 过滤/非法 400；limit 0/101/abc 400；cursor 非法 400；from>to 400；from/to 半开且 Asia/Shanghai 切日（进程 TZ=UTC 仍按 +08:00）；默认窗口 `now−30d` 上海 00:00 | 平台侧解析 + 桌面连接器/UI | `tender-radar-p2-news-contract.test.ts`（kind 合法/非法本地校验、limit 不截断透传、from/to 仅格式校验并原样透传、`normalizeNewsPage` cursor 仅 hasMore=true、400 信封）；`radar-p2-news-ui.test.tsx`（首屏 query 仅 `{limit:20}`、无 from/to 自算、无本地 TZ 过滤/分组、400 常驻提示不重试/不空态）；平台侧断言时区/半开/默认窗口由平台测试覆盖，桌面断言不自己算窗口（query 无自动 from/to） |
| 7 | news 单条：历史 published 20 天前仍 200；ignored/不存在 404 `NOT_FOUND`；响应不含 snapshotKey/overrideJson；无参分支仅旧 7 字段（无 kind/revision） | 平台侧 + 桌面 | `tender-radar-p2-news-contract.test.ts`（无参仅旧 7 字段断言无 kind/revision、详情解析无 snapshot/overrideJson、404 NOT_FOUND）；`radar-p2-news-ui.test.tsx`（详情 404 文案/无重试/列表保留；无窗口内限制的前端判断——不本地按日期过滤条目） |
| 8 | capabilities 6 键恒出现；无雷达读权限登录用户可读 `/v1/me`；`newsPaging=false` 不发 kind/不带参；`crm=false` 不发任何 P2 CRM 请求 | 平台侧 + 桌面 | `radar-p2-news-main.test.ts`（probe 六键/旧四键 additive、legacy false）；`radar-p2-news-ui.test.tsx`（`newsPaging=false` 无参且 kind 0 次）；`radar-p2-crm-ui.test.tsx`（`crm=false` P2 请求 0 次、无导航、无 404 探测）；`radar-p1-1a-lifecycle-capabilities-attachments.test.ts` 保持绿 |
| 9 | 回填：非 excluded 未软删 tender 恰好 1 机会 + 1 primary 关联；archived 保留且 reason 映射（`manual→admin`、`deadline_passed→deadline_passed`）；owner=claimed_by；excluded/软删无机会且不出现在机会列表；重跑第二遍新增 0 行/revision 不变；`/v1/tenders`、详情、delta `opportunityId` 恒非空、`stage` 恒有值 | 平台侧迁移 + 桌面读取兼容 | 桌面侧：`tender-radar-p2-crm-contract.test.ts`（tender 列表/详情/delta additive 三字段解析、列表/delta 不期待账户字段；service 响应 `opportunityId` 正常恒非空时不分支；缺失/null 异常兜底不渲染徽标不崩）；`radar-p2-crm-ui.test.tsx`（公告行带 `opportunityId/stage` 显示徽标；带 `archiveReason:'manual'` 公告/tender 显示 `管理员归档`）；`radar-p1-1b-p1-3-sync-write.test.ts` delta 测试保持绿；迁移 SQL 本身由平台测试 |
| 10 | revision 同值：任一写后 `opportunity.revision == 主公告.revision`；delta 推出的 `tender.revision` 可直接作 `PUT /v1/opportunities/:id/stage` 的 `If-Match` 成功；多公告一次写一个号且关联 tender 行同 revision/镜像字段；delta 两行都拉到同一最新态 | 平台侧 + 桌面连接器/主进程 | `radar-p2-crm-main.test.ts`（写成功回填把回包 `revision` 写 `radar_tender.payload_json` + `detail_revision=NULL` + 广播；下一次写用新 revision；`If-Match` 值来自捕获/缓存同源；多公告镜像由平台完成桌面不逐个写）；`tender-radar-p2-crm-contract.test.ts`（写回包 `ETag W/"<revision>"` 一致）；delta 同 revision 由 `radar-p1-1b-p1-3-sync-write.test.ts` 既有模式 + additive fixture 覆盖 |
| 11 | 阶段状态机（active）：合法迁移 200；`lead→bidding`/`bidding→won`/`following→lost`/终态再迁均 409 `STAGE_TRANSITION_INVALID` 且 `error.allowedNextStages`==当前用户允许目标、`current` 含 `stage/paused/status`；未认领普通用户 403、管理员可写；`allowedNextStages` 与迁移表一致 | 平台侧 + 桌面 | `tender-radar-p2-crm-contract.test.ts`（`STAGE_TRANSITION_INVALID` `error.allowedNextStages` + `current` 18 键解析；tender 端点旧 409 仍 `REVISION_CONFLICT` 等）；`radar-p2-crm-ui.test.tsx`（按钮只照 `allowedNextStages`——服务端给任意子集都照渲染、`[]` 无按钮、不本地硬编码迁移表；409 卡 `这次阶段变更没有提交` + 展示服务端 `allowedNextStages` + 不自动重放）；未认领/权限 403 由服务端裁决，桌面显示动作级卡不重试 |
| 12 | paused：following 写 paused=true 200 且 `status=paused`；其它 stage+paused=true → 422 `PAUSED_REQUIRES_FOLLOWING`（无 current）；`following→bidding` 自动 false；无变化同 stage/paused 200 no-op 不取号；bidding/submitted 镜像 status 恒 following（七行映射断言） | 平台侧 + 桌面 | `radar-p2-crm-main.test.ts`（`paused` boolean 白名单不本地拒绝非 following 组合，422 透传保留 code；写回包一次回填 `paused/status`）；`radar-p2-crm-ui.test.tsx`（UI 不发送 `paused`；`following+paused` 只显示 `已暂停` 标记/不出现 paused 阶段/筛选/下拉；422 卡 `已暂停仅适用于跟进阶段` + 关闭 + 不重发；`status` 镜像只作兼容字段不展示双状态；`stage_changed` 仅暂停翻转事件显示暂停状态）；映射表穷举由平台测 |
| 13 | 归档态：归档后任意 stage 写 won/lost 200（owner/管理员；未认领普通用户 403）；归档后写 lead/following/bidding/submitted → 409 `TENDER_ARCHIVED`+current；archived+过期 If-Match 允许目标 → 409 `REVISION_CONFLICT`；archived+过期 If-Match 被禁目标 → 409 `TENDER_ARCHIVED`（归档先于 revision）；归档/恢复后 delta `tender.archiveState` 与机会 `archiveState` 同值同 revision | 平台侧 + 桌面 | `tender-radar-p2-crm-contract.test.ts`（两码/current 18 键分别解析）；`radar-p2-crm-ui.test.tsx`（归档态只渲染 `allowedNextStages` 允许项/`已归档 · 仅可回填中标/未中标结果`；禁用入口请求 0；`TENDER_ARCHIVED` → 归档只读卡；`REVISION_CONFLICT`（允许目标过期）→ 冲突卡；两码分别处理不互吞；归档/恢复缓存回填 + delta 同 revision 由主进程/连接器 additive 断言；归档/恢复后公告缓存 `archiveState` 与机会同值） |
| 14 | archive/unarchive：`/archive` 省略 reason=`manual_abandoned`；owner 传 admin/deadline_passed 403；管理员可三值；原因镜像 `tender.archiveReason`（manual_abandoned/admin→manual、deadline_passed→deadline_passed）；旧机会行 `manual` 读作 `admin`；同因重复 archive 200 no-op 不取号；`/unarchive` 恢复 active+`archive_override=1`+审计+事件，已 active+override=1 no-op；`unarchive` body 带 reason → 400 | 平台侧 + 桌面 | `tender-radar-p2-crm-contract.test.ts`（机会 `archiveReason` 三值/旧 `manual` 归一 `admin`；写回包含 `archivedAt/archiveReason`；公告层 normalize 只两值；`normalizeTenderShape` 不丢 `deadline_passed/manual`）；`radar-p2-crm-main.test.ts`（白名单只允许省略或 `manual_abandoned`，拒绝 `admin`/`deadline_passed` 0 请求；缓存 `archiveReason` 镜像两值测试：manual_abandoned/admin→manual、deadline_passed→deadline_passed；unarchive 未注册 0 请求）；`radar-p2-crm-ui.test.tsx`（放弃归档确认 body `{reason:'manual_abandoned'}`；归档横幅/时间线机会层三值、公告层 `manual→管理员归档`；无恢复入口/无 unarchive 请求；同因 no-op 200 按成功回填） |
| 15 | 旧 `/status` 映射：new→lead、following（lead→following / bidding-submitted 不降级 200 无操作 / following 保 paused）、paused（lead/following→following+paused / bidding-submitted→200 无操作且 stage/paused/follow_up 不变）、won/lost active 任意 stage 200（审计 legacy，不发 `stage_changed`）；旧 `/status` 不产生 `STAGE_TRANSITION_INVALID`；归档态 won/lost 仍 200（owner/管理员），非结果 409 `TENDER_ARCHIVED` | 平台侧 + 桌面 legacy | `radar-p1-0-transport-chain.test.ts:167`（白名单/旧 6 值/无 revision）、`radar-p1-1b-p1-3-sync-write.test.ts`（旧 status 写/回包 additive 存在时可解析/缺字段不崩）、`radar-p1-1b-p1-3-ui.test.tsx:472/510`（P1 旧 UI 文案/归档回填）；`radar-p2-crm-ui.test.tsx`（`crm!==true` 走旧 UI 不调新端点；旧 `/status` 后端不双发 `stage_changed` 由平台测，桌面公告时间线不据此重复渲染/去重按 id）；桌面 P2 新端点不依赖旧豁免 |
| 16 | 管理员回退：非管理员 `adminRollbackStages` 恒 `[]` 且提交更早 stage → 409 `STAGE_TRANSITION_INVALID`；管理员 `adminRollbackStages`==更早阶段升序（lead/archived 为 `[]`）；回退成功审计 `opportunity.stage_rollback`、时间线 `stage_changed` `payload.rollback=true`、`paused=false`；管理员跨级前进（lead→bidding）仍 409 | 平台侧 + 桌面 | `tender-radar-p2-crm-contract.test.ts`（`adminRollbackStages` 解析/仅 6 值保留；`stage_changed.rollback` 保留）；`radar-p2-crm-ui.test.tsx`（仅当 `adminRollbackStages` 非空显示 `管理员回退` 分组；普通用户 `[]` 无分组；服务端给非推导值时照渲染不自算/不硬编码 stage_order；回退确认文案含审计/时间线管理员回退；回退写 body 只 `{stage}` 不加暂停字段；回退成功一次回填并按新 stage 重算 `adminRollbackStages`；时间线 `stage_changed rollback=true` 加 `管理员回退` 徽标） |
| 17 | 写头/错误优先级：新写缺 If-Match → 428（带 current）；If-Match 非法→400；缺 Idempotency-Key→400；过期→409 `REVISION_CONFLICT`+固定键集 current；同 key 同体重放返回首次（`Idempotent-Replayed: true`，无新 revision/审计/事件）；同 key 异体 409 `IDEMPOTENCY_CONFLICT`；并发两写同 revision 仅一个 200 另一个 409；失败不落幂等记录；优先级顺序逐条；excluded→404 `NOT_FOUND`；软删机会/主公告→409 `TENDER_DELETED` | 平台侧为主 + 桌面主进程/UI | `radar-p2-crm-main.test.ts`（主进程只校验 `If-Match` 格式/`Idempotency-Key` 格式/长度并原样透传；缺头/非法本地 0 HTTP；428 带 current 透传；同 key 同体重试复用 key 手动重试（请求 +1 但服务端幂等）；写动作 0 自动重试；`IDEMPOTENCY_CONFLICT` 透传/文案；`TENDER_DELETED`/`REVISION_CONFLICT`/`TENDER_ARCHIVED` 透传不预检伪造；`C2 §7.1` 顺序映射到 UI 分支——归档先于 revision 的两码测试）；`radar-p2-crm-ui.test.tsx`（428/409/422 卡、无自动重放、`刷新最新` 另计、保留草稿；`TENDER_DELETED` 已下线卡；失败重试同 body 同 key/改 body 新 key） |
| 18 | 时间线：`GET /v1/opportunities/:id/timeline` 顶层数组、排序 `occurredAt DESC, id DESC`、含 tender 事件∪机会级事件；事件形状 P1 且机会级 id=`audit-<id>`；四类新事件 payload 字段逐键与 §8 相等；`GET /v1/tenders/:id/timeline` 含同一机会级事件（同 id，按 id 去重）；归档机会 200；详情无 `timeline` 键；旧 `/status` 只发 P1 status 事件不发 `stage_changed` | 平台侧 + 桌面 | `tender-radar-p2-crm-contract.test.ts`（时间线顶层数组/事件形状/payload 四类保留/id 不改写/未知 kind 兜底/缺 title 新 kind 不丢弃）；`radar-p2-crm-ui.test.tsx`（独立端点调用 1 次、详情含 timeline 忽略、不本地重排、按 id 去重、`audit-` id 作 key、新事件渲染含 only-paused flip/rollback 徽标/归档原因/account_linked 匹配说明/未知 kind `其他动态`、归档 200、公告详情同事件去重）；`radar-p1-1b-p1-3-ui.test.tsx`/`radar-p1-2-read-path-archive.test.tsx` 既有时间线测试保持绿（旧事件渲染不变） |
| 19 | 账户匹配与联系人：认领未关联机会 + purchaser 非空 → 返回 `accountMatch ∈ {exact_name, created}`、`accountId` 非空、`creditCodeMissing` 正确；同 purchaser 第二机会 `exact_name`；别名命中 `exact_name`；purchaser 空 → `accountId=null/accountMatch=null/creditCodeMissing=false/contacts=[]`；带 credit_code 入参信用代码命中 → `exact_credit`；认领回包/详情/`/v1/tenders/:id` 三处一致；账户列表 `updated_at DESC,id DESC`、联系人 `created_at ASC,id ASC`；`POST /accounts` 同名/同信用代码 409 `ACCOUNT_CONFLICT`；非管理员改 creditCode/别名/删除 403，管理员成功；`POST contacts` If-Match 父账户 revision（不等 409）；`PATCH contacts` 联系人 revision；删除有联系人账户 409 `ACCOUNT_CONFLICT`；账户软删后机会读 `accountId=null/account=null/contacts=[]`；`accountId=null` 无联系人入口；PII 否定断言审计/日志不含 phone/email/wechat 值 | 平台侧 + 桌面 | `tender-radar-p2-crm-contract.test.ts`（三处 additive 字段解析一致：claim 回包/机会详情/`/v1/tenders/:id` 详情；账户/联系人 current 形状；`accountId=null` 投影；列表排序字段解析；v1.1 账户 `q` 与列表 `creditCodeMissing/aliasCount/opportunityCount` 解析）；`radar-p2-crm-main.test.ts`（POST contacts If-Match 父账户 revision 原样透传/缺头 0 HTTP；PATCH 联系人 revision；错误结果/日志不含样例联系方式；`/api/v1/radar/admin/*` 0 请求）；`radar-p2-crm-ui.test.tsx`（三处匹配提示显示一致；`accountId=null` 固定文案无入口且联系人接口 0 次；账户软删投影后详情显示未关联客户/无联系人；客户列表/详情显示 `creditCodeMissing` 标记但**无 `accountMatch`**、无疑似重复；客户搜索 `q` 发平台不本地滤；关联机会列表 `GET /v1/opportunities?accountId=<id>&scope=all` 分页/空/错态；联系人空态/顺序/If-Match 捕获值/`ACCOUNT_CONFLICT` 防御文案；PII 不进错误卡/console）；`exact_credit` 匹配由 fixture 验证（平台核心逻辑由平台测） |
| 20 | 机会列表与详情：默认 `scope=active` 不含 archived/excluded/软删；`scope=all`=active∪archived；`stage` 过滤与多值；`from/to` 半开；`limit` 1..100 默认 20；cursor 翻页不重不漏（稳定数据）；任何机会写后该行首页（updated_at 上浮）；非法 scope/stage/cursor → 400 `VALIDATION_ERROR`；无雷达读权限 403；详情字段与 §6.1.3 逐键一致、不含 `timeline`；v1.1：`accountId`/`q`/`mine` 筛选可组合、改筛选 cursor 重头、`accountName/tenderCount` 恒出现、无 counts/stats | 平台侧 + 桌面 | `tender-radar-p2-crm-contract.test.ts`（列表/详情固定键解析含 v1.1 `accountName/tenderCount`/无 timeline/无 total/无 counts/无未冻结字段；cursor 仅 hasMore 出现；`stage` 单值 query；`scope/stage/accountId/q/mine` query 白名单与 `q` >128 本地拒绝；400 错误码解析）；`radar-p2-crm-ui.test.tsx`（默认 `scope=active&limit=20`；阶段 6 值筛选发单值 `stage=`；v1.1 客户筛选 `accountId=`（未选不传、无未关联）、关键词 `q`（>128 阻断）、仅我负责 `mine=1`（不发 `scope=mine`）；任一筛选变更重置 cursor/list；归档分段 `scope=archived`；列表显示 `accountName`/`tenderCount` 不拉详情；无 counts/不显示漏斗摘要/0 次 stats 请求；翻页去重 `opportunityId`/不改写 cursor/不本地排序；写成功后刷新/回填令对应行更新时间上浮（fixture 更新后首次查询含该行）；400 常驻提示不空态不重试；403 走 P1 §3.5 整体分支；详情 9 区块 + 无 timeline 内嵌 + 字段缺失不显示假值）；翻页不重不漏/写后上浮的排序由平台测试主验，桌面断言 query 与渲染/去重 |
| 21 | 写回包：`/stage`、`/archive`、`/unarchive` 200 键集==§6.2.0（可空键恒出现、值 null）、**不含 `archiveOverride`**；`ETag: W/"<revision>"` == 响应 revision；账户写回包==`accountObject`、联系人写回包==`contactObject` | 平台侧 + 桌面 | `tender-radar-p2-crm-contract.test.ts`（`normalizeOpportunityWriteResult` 21 键/可空 null/不含 archiveOverride；`contactObject` 写回包形状；ETag 解析）；`radar-p2-crm-main.test.ts`（回包一次合并缓存/不二次 GET/`archiveOverride` 不消费/写缓存不含）；`radar-p2-crm-ui.test.tsx`（一次回填后无二次 GET；可空字段 null 渲染为缺失/不写假值；成功 toast；联系人写回填 contactObject）；账户写回包（桌面不接）仅契约解析 fixture 备注/`ACCOUNT_CONFLICT` 文案防御 |
| 22 | 旧客户端否定式（P2 增补）：`POST /v1/tenders/:id/claim` 不带 If-Match 不返 428，回包旧字段逐字段不变且新字段仅 additive；`GET /v1/tenders` 旧参数组合仍按 P1 算法；`GET /v1/tenders/delta` 窗口/游标/removed 语义不变（仍只 3 桶、token 格式不变、不新增桶类型）；旧 `POST /v1/tenders/:id/status` 不发 `stage_changed`；P1 桌面读带 `stage/paused/opportunityId/allowedNextStages` 新详情不崩 | 平台侧 + 桌面 P1 兼容 | `radar-p1-0-transport-chain.test.ts`、`radar-p1-1b-p1-3-sync-write.test.ts`（delta/removed/token 测试全绿）、`radar-p1-1b-p1-3-ui.test.tsx`（旧详情/写）、`tender-radar-p1-1b-p1-3-contract.test.ts`；PR-2 断言 `POST /tenders/:id/claim` P1 action 不变、无 If-Match 强制、回包 additive 可选解析；新增 fixture：P1 桌面详情带 additive 五字段正常渲染不崩（`crm!==true` 不展示阶段徽标/P2 区块） |
| 23 | 权限/可见性：401 清登录令牌；403/404 不 304（P1 §6.4）；无雷达读权限调任一 P2 读端点 403 `FORBIDDEN`；403 整片收回沿 P1 §9.2；机会/账户/联系人无逐客户私密（同团队另一普通用户可读同一账户/联系人与全组机会） | 平台侧 + 桌面 | `radar-p1-1b-p1-3-sync-write.test.ts`（读 403/写 403/不清票/未 304 既有测试保持绿）；`radar-p2-crm-ui.test.tsx`（机会/账户/联系人/资讯读 403 走 P1 §3.5 整片分支、不显示空态；写 403 动作级常驻卡不清缓存不改 token 不重试；不前端按角色/私密隐藏团队共享内容；`/v1/me.roles` 不作授权判据）；`tender-radar-p2-crm-contract.test.ts`（`ACCESS_DISABLED`/`FORBIDDEN` 映射保留，不落成网络错/空态）；403/404 不 304 由 P1 既有断言 + 桌面不缓存机会/客户数据保证 |
| 24 | 回滚可行性：关 `capabilities` 两位置并撤新路由后，旧 `/v1` 读/写行为与发布前逐字段一致（旧表列未被删改）；回填重跑幂等（同 #9） | 平台侧为主 + 桌面门控 | `radar-p2-crm-ui.test.tsx`/`radar-p2-news-ui.test.tsx`（同一构建在能力位关 false/缺失时回到 P1 行为：无 P2 导航/P2 请求 0、news 只无参、旧状态控件/旧公告列表/旧写路径不变；不依赖任何 P2 本地数据）；`radar-p2-news-main.test.ts`（local/legacy 不写桶、能力位清理后状态回退）；P1 全套测试（§5.3）保持绿即证明关闭能力位后旧行为不变；回填重跑幂等由平台测试 |
| 25 | opportunity 新字段：`opportunityListItem` 与 `opportunityDetail` 恒出现 `accountName` 与 `tenderCount`；`accountId=null` 机会（含 purchaser 为空、账户软删后投影）`accountName=null`；已关联机会 `accountName == radar_account.name`；`tenderCount` 非负整数=关联公告行数（P2 默认 1，手工插第二条为 2）；列表与详情同源同值；列表查询无 N+1 | 平台侧为主 + 桌面 | `tender-radar-p2-crm-contract.test.ts`：列表/详情 fixture 解析 `accountName`（可空恒出现 null）与 `tenderCount`（恒出现非负整数，不清为 undefined/不本地算），`accountId=null` 时 `accountName=null`，列表不产出未冻结字段；`radar-p2-crm-ui.test.tsx`：机会列表显示客户名/`未关联客户` + 关联公告数列（直接来自 `accountName`/`tenderCount`，无逐行请求：断言额外 `/v1/opportunities/:id` 或 `/v1/accounts/:id` 请求 0 次）；列表与详情同值；无本地按 tenders 计算/不显示假 0 |
| 26 | opportunity 新筛选：`mine=1` 仅当前用户负责、`mine=0`/缺省不过滤、非法 mine→400 `VALIDATION_ERROR`；`accountId=<id>` 仅该账户机会、绝不含 `accountId=null`、`accountId=`/超 64 字符→400；`q` 对机会 title 与主公告 title contains（`%`/`_` 转义、trim 空忽略、>128 字符→400）；三参数与 scope/stage/from/to/limit/cursor 任意组合；改筛选后旧 cursor 从头翻页 | 平台侧为主 + 桌面 | `tender-radar-p2-crm-contract.test.ts`：`mine` 只发 `0|1`（非法不发，绝不用 `scope=mine`；不发 `ownerId`）；`accountId` 仅非空 id，空串/超长本地阻断 0 请求（服务端 400 兜底）；`q` trim 空不发、>128 本地阻断 0 请求、`%`/`_` 原样不客户端转义；组合 query 精确键集；`radar-p2-crm-ui.test.tsx`：仅我负责开关→`mine=1`；客户筛选→`accountId`（无未关联选项）；关键词 q（>128 本地阻断 + 提示）；任一筛选变更重置 cursor 与列表后从首屏请求（旧筛选晚到丢弃）；服务端 400（mine/accountId/q 非法 fixture）→ 常驻可读提示 + 关闭、不重试/不显示空态；不本地过滤列表 |
| 27 | accounts 列表 `q` 与计数：`GET /v1/accounts?q=` 对 name/normalized_name/credit_code/别名 normalized_alias contains（`%`/`_` 转义、空串忽略、>128→400）；`accountListItem` 恒含 `creditCodeMissing`/`aliasCount`/`opportunityCount`（creditCode 空→missing=true；aliasCount 未删别名数；opportunityCount 未软删机会数，0 也出现）；列表项不含 `accountMatch` 与疑似重复标记；`accountObject`（详情与写回包）含 `creditCodeMissing` 不含 `aliasCount/opportunityCount`；`GET /v1/accounts/:id` 不内嵌机会数组，关联机会经 `GET /v1/opportunities?accountId=<id>` 分页 | 平台侧为主 + 桌面 | `tender-radar-p2-crm-contract.test.ts`：`listAccounts({q,limit,cursor})` query 精确；q trim 空不发送、>128 本地拒绝 0 请求；`normalizeAccountListItem` 保留 `creditCodeMissing/aliasCount/opportunityCount`（0 保留、不本地计算），`normalizeAccountObject` 保留 `creditCodeMissing` 且不产出 aliasCount/opportunityCount，**不产出 `accountMatch`/`pendingDuplicate`**；`radar-p2-crm-ui.test.tsx`：客户列表搜索走平台 `q`（trim 空不传、>128 阻断、不本地过滤/不转义）、显示信用代码缺失标记/别名数/关联机会数（0 显示）、不渲染 `accountMatch`/疑似重复；客户详情显示 `creditCodeMissing` 标记、无 `accountMatch`、别名只读、关联机会用 `GET /v1/opportunities?accountId=<id>&scope=all&limit=20` 分页（加载更多/空/错/点击进详情）；账户写 0 请求 |
| 28 | 漏斗计数否定式：`GET /v1/opportunities` 回包**不含** `counts` 键（顶层与 items 均无）；`GET /v1/opportunities/stats` 不存在（404，未注册路由）；桌面在无平台计数时隐藏漏斗摘要区块 | 平台侧 + 桌面 | `tender-radar-p2-crm-contract.test.ts`：对带/不带 `counts` 的 fixture 断言 `normalizeOpportunityList`/详情输出不产出 counts 字段；`radar-p2-crm-ui.test.tsx`：机会列表响应无 counts → 不渲染漏斗摘要条、无占位、无前端用已加载条数自算；断言全过程请求记录中 `/v1/opportunities/stats` 请求数 === 0、无任何 stats 端点调用；即使响应夹带 counts 也不渲染（不消费未定义字段） |

---

## 6. 依赖、delta 处置表、与 Draft 的落差、冲突回报

### 6.1 依赖

- 平台 **`contract-p2.md` 已冻结**：v1.0 合入 SparkiiRAG main（`93c3260c` 起，PR #92 head `25e6a1df`）；**v1.1 增量（V1–V6）PR `p2-contract-v11` head `760eef41a`**；**v1.2 文字定稿 PR `p2-contract-v12` head `63c834190`**（已核对：仅标题、归档原因主文案/别名、`ACCOUNT_CONFLICT` 无 current、归档镜像两值等措辞定稿，字段名/参数名与 §6.3.1 一致，无改名）。本规格全部字段/参数按 v1.2 冻结文本写死，不再依赖后续 PR 核对。
- 两包均依赖 PR-1 先合入（§0.1）；`newsPaging`/`crm` 能力位由平台 `/v1/me.capabilities` 提供；旧服务端缺字段/回 4 键按 §2.3/§3.3 legacy 降级即可开工。

### 6.2 开工前须向平台确认清单

**0 项阻塞（清单已清空）。** 原前几轮规格列的暂定/缺口已全部被 `contract-p2.md` v1.0 终稿与 v1.1 增量答复冻结/消解；下面是收口记录（不再作为待确认，也不存在「不做/不显示」的歧义项）：

| 原暂定/缺口 | 冻结结论（已落实本规格） |
|---|---|
| 1. 机会/账户列表信封与字段名 | 终稿+ v1.1 冻结 `{items, page:{hasMore, cursor?}}`（`C2 §6.1`）；机会双 id（`id`/`opportunityId`）+ `primaryTenderId`/`tenderId`；v1.1 增 `accountName`（可空恒出现）/`tenderCount`（恒出现，P2=1）；账户 `accountListItem` = `{id,name,creditCode,creditCodeMissing,aliasCount,opportunityCount,revision,updatedAt}`（`creditCodeMissing` bool、计数 0 也出现）；无 `accountMatch`、无疑似重复/`pendingDuplicate` |
| 2. `allowedNextStages[]` 落点 | 终稿冻结：`STAGE_TRANSITION_INVALID` 的 `error.allowedNextStages` 与 `current` **同级嵌在 `error` 内**；机会 `error.current` 18 键本身也含 `allowedNextStages/adminRollbackStages`（`C2 §7.2`） |
| 3. 客户详情字段/联系人列表信封与分页/关联机会 | 终稿+v1.1：`accountObject` 含 `creditCodeMissing`、`aliases[]`，不加 `opportunities`、无 `normalized_name`/无账户级 `accountMatch`；关联机会用 `GET /v1/opportunities?accountId=<id>&scope=all` 分页；`GET /v1/accounts/:id/contacts` 分页 `limit` 1..100 默认 50 + `cursor` `(created_at,id)`，信封 `{items, page:{hasMore, cursor?}}`（`C2 §6.1/§6.3.0`） |
| 4. `POST /accounts/:id/contacts` If-Match 实体 | 终稿冻结：**父账户 revision**；`PATCH /v1/contacts/:id` 用**联系人自身 revision**；`POST /v1/accounts` 仅 `Idempotency-Key` 强制、`If-Match` 不要求/忽略（D10） |
| 5. 客户列表搜索与字段 | v1.1 冻结：`GET /v1/accounts` 增 `q`（trim 非空生效；name/normalized_name/creditCode/别名 contains，`%`/`_` 转义同 P1 q；>128 字符 400 `VALIDATION_ERROR`）；列表项增 `creditCodeMissing/aliasCount/opportunityCount`；桌面按平台 `q` 做搜索框不本地过滤；**仍无 `accountMatch`、无疑似重复标签**（D9） |
| 6. 机会列表筛选与漏斗计数 | v1.1 冻结：`GET /v1/opportunities` 增 `accountId`（不提供未关联过滤）、`q`（title+主公告 title contains，>128 400）、`mine=0|1`（1=仅我负责，**不是 `scope=mine`**），可与 `scope/stage/from/to/limit/cursor` 组合，改筛选 cursor 重头；**漏斗计数确认 P2 不做**：列表无 `counts`/无 stats 端点 → 桌面隐藏漏斗摘要（否定式：响应无 counts 键、不渲染漏斗条、0 次 stats 请求） |

> 平台 `contract-p2.md` v1.2（`63c834190`）已核对，字段名/参数名与本规格一致，**无任何开工前阻塞**；实现期若平台再改文本，按最新终稿为准并回报，不在实现包内自行改口径。

### 6.3 终稿 §10 的 28 条 delta（D1–D28）逐条处置表（采用/未采用/落法）

> 图例：**采用** = 桌面规格已按终稿落法；**不接/不显示** = 终稿冻结后桌面 P2 明确不做（已列入不做清单）；**仅记录** = 服务端内部实现细节，桌面规格不展开只确认不影响桌面。

| # | 终稿 delta | 我们的处置 | 落法位置（本文件） |
|---|---|---|---|
| D1 | 头部/编辑性收敛为冻结条文 | 采用（仅文档引用层面） | 头部引用约定：`C2` v1.2（v1.0/v1.1 增量）为实施依据，draft4 仅历史 |
| D2 | owner 三条决定置顶 | 采用（口径来源） | 头部口径优先级；§0/§2/§3 |
| D3 | 新表不加 `tenant_id`，唯一即全局 | 仅记录（服务端 schema） | 桌面不建本地 CRM 表（§3.4）；不受影响 |
| D4 | 复用既有 `radar_opportunity`（不建第二张表），旧 `POST /v1/opportunities` 行为/响应不变返回同一 `opportunityId` | 采用（旧 share 保留不变；P2 不新建机会） | §1.3/§3.2 旧 `POST /v1/opportunities` 保留；§3.7 不做新建入口 |
| D5 | 物理列 `tender_id`/`update_date`，JSON 仍 `primaryTenderId`/`updatedAt` | 采用（桌面只消费 JSON 字段） | §3.1 类型 `primaryTenderId`/`updatedAt`；§3.2 |
| D6 | 新增 `archive_override` 列 | 采用（桌面仅容错接收不展示；写回包不含） | §1.5/§3.1 detail `archiveOverride` 接收不展示；写回包无；§5.2 测试 |
| D7 | 新公告 ingest 同事务建机会；读写异常补建/兜底 | 采用（桌面不期待 `opportunityId` null，也不据此分支；异常缺失不显示徽标不崩） | §1.5/§5.2 contract/§5.4 #9 |
| D8 | `estimated_amount` 保留列，P2 无写端点、读恒 null | 采用（不显示报价/金额区块、不占位） | §3.1 detail `estimatedAmount:null` 不展示；§3.5/§3.7 |
| D9 | P2 不提供跨账户合并端点、不提供疑似重复候选接口 | **采用（不接/不显示）**：移除 `pendingDuplicate` 字段解析与「疑似重复 · 待管理员确认」只读标签（Draft §B.4 该点被终稿取代，归 P3）；不显示不解析不存 | §3.1（types/normalize 明确不产出）§3.1#18 §3.5 §3.7 §5.2 |
| D10 | `POST /v1/accounts` 仅强制 `Idempotency-Key`；`POST contacts` If-Match=父账户 revision；`PATCH` 用自身 revision | 采用（桌面不接 `POST /v1/accounts`，记录规则；联系人写按父账户/自身 revision 捕获与校验） | §3.2 表；§3.6A/B；§5.2 main/UI |
| D11 | `archive` body `{reason?}`；`unarchive` body `{}`（带字段 400） | 采用（archive 桌面恒发 `{reason:'manual_abandoned'}`、白名单允许省略或该值；unarchive 不接且不注册 action，规则仅记录） | §3.2 表；§3.6A；§5.2 main |
| D12 | 别名端点 `POST /v1/accounts/:id/aliases`、`DELETE /v1/accounts/:id/aliases/:aliasId` 仅管理员 | **采用（不接/不显示）**：文档标明端点存在与规则（If-Match 父账户+Idempotency、`accountObject`、硬删），桌面不调用/不进白名单/无 UI，客户/别名只读 | §3.2 表；§3.6A 不注册；§3.7；§5.2 main 0 请求 |
| D13 | 新增 409 `ACCOUNT_CONFLICT` | 采用（类型 union、`NEW_RADAR_CODES`、`CODE_COPY`、`describeFailure` 非重试、不被压成 `CONFLICT`；桌面主路径不触发但防御解析/文案；`DELETE accounts` 有联系人冲突规则记录） | §1.2；§3.5 文案表；§5.1/§5.2 测试 |
| D14 | 归档原因两层映射：机会存三值；tender 镜像 P1 两值；旧 `manual` 回填/读按 `admin` 输出 | 采用（机会层三值、公告缓存行镜像两值写入、tender API 两值展示；旧 `manual` normalize→`admin`；主文案 `管理员归档`，`手动归档` 作兼容别名副文案，见 §6.5） | §1.5；§3.5 归档原因展示；§3.6 回填；§5.2 测试 |
| D15 | 回填不取号、不改 tender revision | 仅记录（服务端迁移）；桌面读取兼容 `opportunityId` 正常非空 | §1.5/§5.4 #9 |
| D16 | `normalizeName` 5 步 / `normalizeCreditCode` 18 位 | 仅记录（服务端匹配算法）；桌面不做匹配/归并/规范化 | §3.4/§3.7；桌面只展示平台返回 |
| D17 | 列表分页冻结；联系人写只推自身 revision，不推父账户 revision/updated_at | 采用（账户/联系人列表分页 limit/cursor；POST contact 201 后父账户 revision 不变，后续新建仍用捕获父账户 revision；联系人写不影响机会/tender revision/delta） | §3.2；§3.4；§3.6B；§5.2 UI/main |
| D18 | 机会详情/列表固定键集（含 `account_match` 持久列） | 采用（列表/详情按终稿固定键解析；机会列表含 `accountMatch/creditCodeMissing`） | §3.1；§3.2；§5.2 contract |
| D19 | `adminRollbackStages` 算法（stage_order < 当前升序，仅 active+管理员非空，普通/archived/lead `[]`） | 采用（服务端计算；桌面只透传渲染，不自算/不硬编码迁移表） | §3.5/§3.6C；§5.2 UI（含服务端给非推导值时照渲染） |
| D20 | 写回包固定键集、可空键恒出现 null、补全 P1 写回包全集字段 | 采用（`OpportunityWriteResult` 21 键含 `archivedAt/archiveReason/contentVersion/attachmentsVersion/title/updatedAt/accountMatch/creditCodeMissing` 等；可空恒出现 null；不含 `archiveOverride`；一次回填） | §3.1 类型；§3.2 表；§3.6B；§5.2 |
| D21 | `from/to` 显式 Asia/Shanghai 解析、允许 RFC3339、`from>to` 400 | 采用（服务端解析；桌面不自己算窗口，只校验 `YYYY-MM-DD` 格式并透传；P2 UI 不发 from/to） | §2.1/§2.2；§5.1 contract/UI |
| D22 | `newsPaging=false` 只无参且不发 `from/to/limit/cursor`；`crm=false` 不调任何 P2 CRM 端点 | 采用（双门控独立；false 时 0 次 P2/参数请求，不做探测请求） | §1.1；§2.3；§3.3；§5.1/§5.2 否定式 |
| D23 | 旧 `/status` 写回包字段全集；`won/lost` 豁免审计 legacy；`paused` 在 bidding/submitted 200 no-op 不写 follow_up 不取号 | 采用（旧路径保持 P1；回包 additive 字段按存在解析回填；桌面 P2 新端点不依赖旧豁免） | §1.5；§3.2 旧写表；§3.6A；§5.4 #3/#15/#22 |
| D24 | 时间线事件源 `security_audit_log`、id `audit-<id>`、标题/详情表；同 stage 仅 paused 翻转也发 `stage_changed` | 采用（事件 id 原样/同 id 去重/不重排；四类新事件渲染含 only-paused flip、rollback 徽标、固定 title 兜底；公告详情时间线同兼容；旧 status 不双发） | §1.5；§3.1 normalize/类型；§3.5；§5.2 UI |
| D25 | tender 不加 `stage/paused` 物理列，读时 join 投影；归档镜像写 tender 物理列 | 采用（桌面只消费 `/v1/tenders*` additive `stage/paused/opportunityId`；不关心物理列；P1 缓存 payload 透传） | §1.5；§3.4；§5.2 contract |
| D26 | 认领时匹配触发与回包位置：claim/机会写回包/机会详情/`/v1/tenders/:id` 详情；列表/delta 不含账户字段 | 采用（按 terminal 精确位置：`/v1/tenders` 列表与 delta 不期待 `accountMatch/creditCodeMissing/accountId`，仅 tender 详情含；机会列表 §6.1.1 含 `accountMatch/creditCodeMissing`；账户接口不含；匹配提示只在机会详情/写回包/认领回包/tender 详情；`accountId=null` 固定文案无入口） | §1.5；§3.1#16/17/18；§3.2；§3.5；§5.2 测试；§6.4 说明 |
| D27 | 新增 `DELETE /v1/accounts/:id`（有联系人 409 `ACCOUNT_CONFLICT`）、`DELETE /v1/contacts/:id`（admin 软删）；账户软删后机会读投影 null | 采用（客户只读不调用 DELETE account；**联系人删除入口明确不做**：仅管理员+无服务端可删标志+桌面不按角色推断 → 无 UI/不注册 action/0 请求，列入不做清单；**B9 桌面产品规则**：机会详情联系人区始终只读，联系人新增/编辑唯一入口=客户详情页；契约规则文档记录；账户软删后机会读投影 null） | §3.1#17；§3.5；§3.6B/C；§3.7；§5.2 main/UI |
| D28 | 不回流 P1 撤回项（`annotationCount`/`claimedByName`） | 采用（P2 不新增这两个字段/展示；`error.current` 机会 18 键无 `claimedByName`；列表无批注计数） | §3.1 类型/§1.2/§3.7；P1 既有测试保持 |

### 6.3.1 v1.1 增量答复（PlatformOwner 2026-12-25）收口表

| # | v1.1 增量（加字段/参数，已冻结；v1.1 PR 落地后只核对不改名） | 桌面处置 | 落点 |
|---|---|---|---|
| V1 | 机会列表/详情增 `accountName: string|null`（恒出现；accountId=null 时 null）+ `tenderCount: int`（恒出现，关联公告数=radar_opportunity_tender 行数，P2 恒 1，为 P3 预留） | 采用：列表恢复「客户名/未关联客户」列（`accountName` 非空直接展示、null→未关联客户）与「关联公告数」列（直接展示 `tenderCount`）；详情头部客户名优先 `account.name` 其次 `accountName`；不拉详情/不本地凑 | §3.1 types/normalize/UI；§3.2；§3.5；§5.2 |
| V2 | `GET /v1/accounts` 增 `q`（trim 非空生效；name/normalized_name/credit_code/别名 contains，`%`/`_` 转义同 P1 q；>128 字符 400 `VALIDATION_ERROR`）；`accountListItem` = `{id,name,creditCode,creditCodeMissing,aliasCount,opportunityCount,revision,updatedAt}`（`creditCodeMissing` bool、`aliasCount` 未删别名数、`opportunityCount` 未软删机会数，0 也出现；**不加 accountMatch、不做疑似重复标记**）；`accountObject` 增 `creditCodeMissing`（`aliasCount/opportunityCount` 只在列表项） | 采用：客户列表恢复搜索框走平台 `q`（>128 本地预检阻断 0 请求+服务端 400 兜底，trim 空不发送，不本地过滤）；展示 `creditCodeMissing` 标记 + 别名数 + 关联机会数；详情展示 `creditCodeMissing` 标记；仍不显示/不解析 `pendingDuplicate`、不显示 `accountMatch`、不显示规范化全称 | §3.1；§3.2；§3.5；§5.2 |
| V3 | 客户详情不内嵌机会数组 → 用 `GET /v1/opportunities?accountId=<id>` 分页查（配合 V4）展示关联机会列表；`accountObject` 不加 `opportunities` | 采用：客户详情恢复「关联机会列表」区块（`GET /v1/opportunities?accountId=<id>&scope=all&limit=20`，服务端分页/加载更多/不编造总数/点击进机会详情；加载中/成功空 `这个客户还没有关联机会`/失败/离线态；不本地凑、不假空态/占位） | §3.1#18；§3.2；§3.5；§5.2 C |
| V4 | `GET /v1/opportunities` 增 `accountId`（string，过滤 opportunity.account_id；空串/超长 400；**不提供「未关联」过滤，不做 accountId=null 语义**）、`q`（opportunity.title 与主公告 title contains，`%`/`_` 转义，>128 400）、`mine`（`0|1`，缺省 0，1=仅我负责 owner_id=me；**不叫 scope=mine**）；可与 scope/stage/from/to/limit/cursor 组合；**改筛选后 cursor 重头翻页** | 采用：机会列表恢复客户筛选（选客户→`accountId`，来自客户列表；未选不传；无「未关联」选项）、关键词搜索 `q`（trim 空不发/>128 本地阻断）、仅我负责开关 `mine=1`（不用 `scope=mine`）；任一筛选变更重置 cursor 与列表；不本地过滤 | §3.1 types/client/UI；§3.2；§3.5；§5.2 A/C |
| V5 | 漏斗计数确认 P2 不做：`GET /v1/opportunities` 不返回 counts、无 stats 端点 | 采用（不做/不显示）：漏斗摘要整块隐藏不占位；验收否定式：列表回包无 `counts` 键、不显示漏斗摘要条、0 次 stats 请求 | §3.1#14/#16；§3.5；§3.7；§5.2 C |
| V6 | 旧状态接口确认是 `POST /v1/tenders/:id/status`（P1 路由表无 PUT；别与 `GET /v1/analyses/:id/status` 混） | 采用：本规格旧状态一律 `POST`；核对 desktop 代码/测试：`client.ts:484` `write` 默认 POST、`external-service-registration.ts:336` POST、`radar-p1-0-transport-chain.test.ts`/`tender-radar-p1-1b-p1-3-ui.test.tsx` 均 POST，**无 PUT 残留**；`GET /v1/analyses/:id/status` 为分析进度查询不混用 | §1.5/§3.2/§3.6；§5.3；§6.5 #15 |

### 6.4 与 `Draft`（desktop-draft.md）的额外差异（按终稿 + v1.1 执行，已回报 owner；不是待确认项）

> 说明：`C2 §10` 结论称「与 Desktop §E.3 无冲突」。按终稿 + v1.1 逐项对照，`Draft §B.2/B.3/B.4/§C.2/§D.1` 仍有以下几处需收窄或改名；**v1.1 已恢复的部分**（客户 `q` 搜索/计数/信用代码缺失/别名数/关联机会数、客户详情关联机会列表、机会列表客户名 `accountName`/关联公告数 `tenderCount`/客户筛选 `accountId`/关键词 `q`/仅我负责 `mine`、`creditCodeMissing`）**已按 v1.1 恢复为 P2 功能**，不在下表落差内。仍按终稿/v1.1 执行的差异：

1. **疑似重复标签（D9）**：`Draft §B.4` 的「疑似重复 · 待管理员确认」只读标签在 P2 无字段来源（`accountListItem`/`accountObject` 均无 `pendingDuplicate`，无重复候选接口/合并端点）→ P2 不显示/不解析/不存档，归 P3；空态小字里的说明句保留（非字段标签）。
2. **客户列表/详情无 `accountMatch`**：`accountListItem`/`accountObject` 无 `accountMatch`（D26 匹配提示只在机会/写回包/认领/tender 详情）；`accountObject` 无 `normalized_name`（仅表列）也无 `opportunities` 数组（关联机会改由 `GET /v1/opportunities?accountId=` 分页获取，已恢复为 P2 功能，非缺失）。
3. **机会列表/详情**：v1.1 已恢复客户名（`accountName`）与关联公告数（`tenderCount`）、客户/关键词/仅我负责筛选（`accountId/q/mine`）；仍**不显示漏斗摘要**（v1.1 确认无 counts/无 stats 端点，`Draft §B.2` 的“仅平台计数才显示”条件恒不成立）；`Draft §B.2` 的“仅我负责/全部”用 `mine=0|1` 而不是 `scope=mine`；机会列表无 `archiveReason`/`archivedAt`（仅详情有，列表可显示归档徽标由 `archiveState` 判）；`stage` 服务端支持逗号多值，桌面 UI 只发单值。
4. **机会详情关联公告摘要（`Draft §B.3`）**：`tenders[]` 仍为 `{id,title,isPrimary,archiveState,stage,paused,revision}` → 关联公告卡不显示采购人/截止/contentVersion（进入 P1 公告详情读取展示）；保留多公告说明/主公告标识/公告镜像归档态/原始采购人提示。
5. **账户/联系人字段命名**：终稿为 camelCase（`creditCode`、`isPrimary`、`accountId`、`createdAt`、`updatedAt`、`creditCodeMissing`）；`Draft §D.1` 的蛇形（`credit_code`/`is_primary`/`updated_at`）不再用于 API/body；写白名单与表单键按 camelCase（`isPrimary`）；联系人写回包统一为 `contactObject`（而非最早的 `{id, revision, name, ...}` 简形）。
6. **归档原因文案「手动归档」**：见 §6.5 #4（`manual` 主文案保持 `管理员归档` + 兼容别名副文案 `手动归档`）。
7. **联系人删除/账户删除/别名写**：v1.1/终稿冻结端点存在但仅管理员，桌面 P2 不做入口（见 §6.3 D12/D27 与 §3.7）；**联系人新增/编辑入口只在客户详情页**；**机会详情页联系人区始终只读（active/archived 均 0 次联系人写请求）——这是桌面产品规则，不依赖平台下发可写性字段（B9）**。

### 6.5 本规格编制/修订时发现的冲突、落差与风险（已回报，未自行改口径）

1. **P1 能力位四键 `toEqual` 测试 vs additive 六键**（已解决于 §1.1）：P1 测试对 `capabilities`/`enabled` 做严格四键 `toEqual`（`radar-p1-0-transport-chain.test.ts:434/453/457`、`radar-p1-1a-lifecycle-capabilities-attachments.test.ts:323/336/367/444/449/480`）。终稿 `C2 §3` 新服务端回 6 键；本规格采用**可选 additive 键（仅服务端显式带键才出现）+ 消费方 `=== true`（缺省 false）+ 旧四键 fixture 输出仍四键**，P1 测试原样绿。无需改口径。
2. **P1 `current`（13 键）vs 终稿四类 `current`**（已落实于 §1.2）：终稿机会 `current` 为 18 键（含 `opportunityId/tenderId/archivedAt/archiveReason/ownerId/ownerName/accountId/accountMatch/creditCodeMissing/allowedNextStages/adminRollbackStages` 等）、tender current 为 P1 13 键+additive `stage/paused/opportunityId`、账户/联系人 current 各自形状；`allowedNextStages` 还另在 `error` 顶层与 `current` 同级。修上一版「机会 current 6 键」的暂定写法为终稿 18 键；主进程信封透传必须分派四类形状，不能交给 P1 `normalizeConflictCurrent`；P1 `applyConflictCurrent`/13 键语义与既有测试保持不变。
3. **D.3 文件清单漏列 `conflict.ts` 与 `normalizeTenderShape` 的 `archiveReason` 白名单**（已落实 §1.5，B6）：核对现状——`normalize.ts:255-257` 已是两值（`deadline_passed|manual`），**不是「扩成两值」**；`conflict.ts:218` 同两值白名单；`model.ts:97-101` `archiveReasonLabel('manual')` 已返回 `管理员归档`。终稿两层映射：**机会层新三值** `OpportunityArchiveReason = 'manual_abandoned'|'admin'|'deadline_passed'` + `opportunityArchiveReasonLabel`；**tender 镜像层保持 P1 两值** `TenderArchiveReason = 'deadline_passed'|'manual'` + `tenderArchiveReasonLabel`（`manual` 主文案 `管理员归档`、别名副文案 `手动归档`）；拆成两个函数，不把机会三值塞进 `TenderArchiveReason`；`manual → 管理员归档` 的 P1 测试（`radar-p1-1b-p1-3-sync-write.test.ts:1461` 等）保持绿。
4. **归档原因文案（v1.2 已定稿，B6）**：`contract-p2.md` v1.2 明确 `manual` 主文案 `管理员归档`、兼容别名副文案 `手动归档`（不反推主动放弃），与 `Draft §B.3/§C.1` 及 P1 既有实现/测试（`radar-p1-2-read-path-archive.test.tsx:208/301/426`、`radar-p1-1b-p1-3-sync-write.test.ts:1461`）一致；机会层三值主文案 `主动放弃`/`管理员归档`/`截止已过（自动归档）`；公告镜像层两值走 `tenderArchiveReasonLabel`。本规格处置：**两层函数拆开（`opportunityArchiveReasonLabel`/`tenderArchiveReasonLabel`），主文案保持 `管理员归档`（P1 测试绿），`手动归档` 仅作 `manual` 的兼容别名副文案**；未修改 `Draft` 与 P1 测试期望。
5. **`Draft §B.2/B.4` 若干 UI/字段 vs 终稿+v1.1 冻结字段表**：v1.1 已恢复客户 `q`/信用代码缺失/别名数/关联机会数/客户详情关联机会列表/机会 `accountName`/`tenderCount`/`accountId`/`q`/`mine`；仍存在的落差为 §6.4（疑似重复标签 D9、账户接口无 `accountMatch`、无规范化全称、机会详情关联公告摘要的采购人/截止/contentVersion、漏斗无 counts、camelCase 命名），均按终稿/v1.1 执行并回报（非 owner 三条决定冲突，属产品草案旧范围被终稿/v1.1 收窄/调整）。
6. **`Draft §B.4` 疑似重复标签（D9）**：`desktop-draft.md` 仍写「疑似重复 · 待管理员确认」只读标签；终稿 D9 冻结 P2 无合并端点/无重复候选接口 → 实施规格移除该标签/字段解析（不显示、不解析 `pendingDuplicate`），归 P3；未修改 `Draft` 文档本身（按约束不改既有设计文档）。
7. **D27 联系人删除入口口径**：终稿新增 `DELETE /v1/contacts/:id`（仅管理员软删），本方明确**不做删除入口**（无服务端可删标志、桌面不按 `roles` 前端推断角色、破坏性操作对非管理员必 403）；`DELETE /v1/accounts/:id` 桌面不接（客户只读）；两者规则已文档记录并进不做清单。若后续平台在 `contactObject` 下发可删标志，再按标志展示（另开 PR）。
8. **`estimatedAmount` / `archiveOverride`**：终稿详情有 `estimatedAmount:null` 与 `archiveOverride`，写回包不含 `archiveOverride`；桌面接收字段但不展示（不显示报价/占位、不向普通用户展示 archiveOverride）。
9. **`accountMatch`/`creditCodeMissing` 的位置（D26 + v1.1）**：终稿 v1.0/v1.1：`opportunityListItem` **包含** `accountId/accountName/accountMatch/creditCodeMissing`；`/v1/tenders` 列表与 delta **不包含** `accountId/accountMatch/creditCodeMissing`（v1.1 仅机会接口增 `accountName/tenderCount`，tender 侧不变）；`/v1/tenders/:id` 详情包含账户三项；`accountListItem`/`accountObject` 含 `creditCodeMissing`（v1.1）但**不含 `accountMatch`**；`C2 §4.4` 回包位置列 claim/机会写回包/机会详情/`/v1/tenders/:id` 详情。本规格按各自字段表分别落法并测试分别断言。
10. **时间线缺 `title`/未知 kind（B2，已裁决写死，不再按 P1 丢弃）**：`C2 §8` 要求未知 kind 不丢、缺 title 兜底展示。本规格统一为：任何有 `kind` 的事件**永不丢弃**；缺/空白 `title` 按固定表兜底（`stage_changed`→`阶段变更`/回滚→`阶段回退`，`opportunity_archived`→`商机归档`，`opportunity_unarchived`→`商机恢复`，`account_linked`→`关联客户`，其它/未知 kind→`其他动态`）；未知 kind **不展示原始未知 title**（统一 `其他动态`）；无 `kind` 才丢弃；id 保序/确定性 fallback/不本地重排。**需更新期望的 P1 测试列入 §5.3.1（U1–U4）**，不再声称这些测试原样绿。属实现补全，不改契约口径。
11. **`publishedAt` 可空（B10，已核对现状写死）**：`C2 §2.2` 允许 `publishedAt:null`（源缺失）；`normalize.ts` 现状：`text(source.publishedAt) ?? ''`（旧 `normalizeLegacyNewsItem` 路径，null/缺失/空串/空白/非 string 全出 `''`），`normalizeNewsPage`/详情复用同一函数故此前也出 `''`。本规格：`NewsItem.publishedAt: string | null`；**legacy 无参分支保持现状 `?? ''`**（旧 7 字段与 P1 测试不变）；**param 分页/详情分支改为 `?? null`**（null/缺失/空串/空白/非 string → `null`；非法非空字符串保留原样不造日期；合法 RFC3339 原样）；渲染统一 `newsPublishedAt(value)`（null/'' → 不显示时间行，不写「未知」/不造日期）；增两分支 fixture 对照测试（§2.1#3/§5.1）。
12. **§9.7 条目编号（B11）**：任务口径曾称「§9 的 22 条验收」，`contract-p2.md` v1.2 §9.7 实际为 **1–28 条**（1–5 draft4 B7 保留 + 6–24 v1.0 新增 19 条 + **25–28 v1.1 新增 4 条**）；本规格 §5.4 已补 #25–#28 并逐条映射（桌面/平台侧/测试文件与否定式），无遗漏；§5.2 另补 v1.1 #25–#28 桌面断言行。
13. **PR-1 与 PR-2 改同一批文件**：流程上强制 PR-1 先合、PR-2 从含 PR-1 的 main 切出，共享底座由 PR-1 冻结；如需并行必须先拆独立共享底座 PR。此为流程约束回报（当前任务只出规格）。
14. **v1.1 增量字段/参数收口**：PlatformOwner 答复的 V1–V6 已全部落入本文件（§6.3.1）与 §3.1/§3.2/§3.5/§5.2；此前 coordinator 邮件中「客户不做搜索/不显示计数/无关联机会列表」「机会列表不显示客户名/关联公告数/不显示筛选」「漏斗隐藏待确认」等已被 v1.1 答复覆盖（分别是：恢复为平台能力 / 漏斗确认不做），本文件已按 v1.1 统一收口；**当前无任何待确认字段或参数名**。
15. **旧状态接口方法确认**：核对 desktop 现有代码与测试——`packages/connectors/src/tender-radar/client.ts:484`（`write` 默认 `POST`）、`apps/desktop/electron/main/external-service-registration.ts:336`（`POST`）、`apps/desktop/test/radar-p1-0-transport-chain.test.ts` 与 `apps/desktop/test/tender-radar-p1-1b-p1-3-ui.test.tsx`（全部断言 `POST /v1/tenders/:id/status`）：**无 PUT 残留**；`GET /v1/analyses/:id/status` 是分析进度查询（另一资源），不与旧状态写混。本规格旧状态写一律写 `POST`。
17. **B9 联系人入口产品规则（已裁决，非契约冲突）**：契约未定义联系人区按角色/归档态的可写标志；评审写死：**机会详情页联系人区始终只读（active/archived 均无新增/编辑/删除，0 次写请求），联系人新增/编辑唯一入口=客户详情页**；归档机会显示固定只读说明。已删除「可写性由服务端裁决/按平台返回」措辞；不涉及契约字段/口径变更，无需平台确认。
18. **B1 `newsRead` 空桶序列化（已解决）**：P1 两个精确键测试（`radar-p1-1a-account-personal.test.ts:851`、`radar-p1-4-annotations-main.test.ts:602`）期望账号桶键集 `['annotationDrafts','manual','overlays']`；本规格 `serializeAccountStore` 在 `newsRead` 为空时**不写该键**（首 mark 出现、unmark 至空消失），内存对象/迁移合并视图恒有 `newsRead:{}`，两项 P1 测试原样绿（列入 §5.3，不列入 §5.3.1）；另见 §6.5 #2 关于 P1-4 漏列回归清单已补。
19. **B5 主进程缓存回填改动面（已核对）**：`radar-lifecycle-service.ts` SQL 列（`:445-465`/`:470-515`/`:595-620`）与附件 flags 同步（`:532`/`:545-563`）需由新增 `applyOpportunityWriteResponse`/`applyOpportunityConflictCurrent` 走既有 `upsertTender` 统一覆盖；`conflict.ts:218`/`radar-lifecycle-service.ts:2178` 原因白名单保持 P1 两值，三层（机会三值/公告镜像两值/P1 旧值）在 §1.5/§1.2② 写死，不改变 P1 `applyConflictCurrent` 13 键行为。
16. **未改口径声明**：未发现 `C2` 终稿 v1.2 与 owner 三条决定（`C2 §0`）矛盾；`C2 §10` 称与 `Draft §E.3` 无冲突，本规格按终稿 v1.2 执行并在 §6.4 列出仍存的 `Draft §B` 展示范围差异（不修改 `Draft` 文档）；P1 既有设计文档无需修改；所有实现点均通过 additive/独立 helper/兼容解析解决。

---

## 7. 交付纪律回顾

- 本规格 PR：docs-only，仅新增 `docs/design/radar-crm/desktop-impl-spec.md`；不改其它文件、不改 P1 既有设计文档、不写业务代码/测试/配置、不写密钥/token/真实口令。
- PR 描述包含：章节结构（§0 拆包/§1 共享底座/§2 PR-1 P2-News/§3 PR-2 P2-CRM-A/§4 验收原则/§5 测试矩阵含 §9.7 主映射/§6 依赖·delta 处置表·与 Draft 落差·冲突清单/§7 纪律）+ 关键 delta 处置表摘要 + 未改口径声明。
- 后续实施 PR（PR-1/PR-2）：**不许自行 merge/rebase 到 main**；PR 可合了只回报 PR 链接、head commit、CI 状态。
