# 招标雷达 · 资讯（news）与 CRM-A Desktop P2 实施规格（PR-1 P2-News / PR-2 P2-CRM-A）

- 状态：**实施规格（docs-only PR，只新增本文件；不写业务代码/测试/配置）**。下一个 worker 只读本文件 + `Draft` + `P1` 即可开工并验收。
- 基线：Desktop `main@2e195a89`（含 `desktop-draft.md @064844dc`、P1 `desktop-design.md` 与 P1-0..P1-7 全部实现/测试）。
- 引用约定：
  - `Draft §X` = `docs/design/radar-crm/desktop-draft.md`（owner 2026-12-25 裁决 + 平台 `contract-draft.md` **draft4** 对齐稿）。
  - `P1 §X` = `docs/design/radar-lifecycle-p1/desktop-design.md`（桌面 P1 唯一口径）。
  - `draft4 §X` = 平台 `SparkiiRAG` `docs/design/radar-crm/contract-draft.md` draft4（经 `Draft` 引用，本仓库不可直接读到）。
  - 路径相对仓库根；行号只作定位提示，实现时以符号名为准。
- 口径优先级：**owner 裁决（Draft §E.2 Q1/Q2/Q3 + §E.3） > draft4 > Draft 其它章节 > 本文件**。本文件不新增/不改写已定口径，不增加 P3 内容或占位；发现的口径/现状冲突全部集中在 §6 回报。
- 硬约束：不写密钥/token/真实账号口令；不改 P1 既有设计文档；**不许自行 merge/rebase 到 main**（PR 可合了只回报）；本 PR 不改任何代码/测试/配置。

---

## 0. 拆包与执行顺序（PR-1 → PR-2）

### 0.1 两包与共享底座的归属

| 包 | 分支/PR | 范围（只此） | 依赖 |
|---|---|---|---|
| **共享底座 + PR-1 P2-News** | 1 个 docs+code PR（下称 **PR-1**） | ① 共享底座（见 §1，全部内容放 PR-1，PR-2 只消费不再改同一批文件）；② P2-News 全部实现、文案、测试（§2） | 仅依赖 `Draft §A` 与 `draft4` 的 news/能力位契约 |
| **PR-2 P2-CRM-A** | 另 1 个 PR，从**含 PR-1 的 main** 切出（PR-1 合入后再开；禁止与 PR-1 并行改同一文件） | 机会列表/详情/阶段/结果回填/放弃归档、客户列表/详情只读（含别名只读）、联系人读写且挂 account、机会详情内嵌时间线（独立端点）、机会页漏斗摘要（仅平台计数才显示）、机会详情导入标书 `opportunityId`（§3） | PR-1 已合入的 §1 共享底座 |

理由（避免并行冲突）：两包都要改 `packages/connectors/src/tender-radar/types.ts`、`normalize.ts`、`client.ts`、`mock.ts`、`apps/desktop/electron/main/external-service.ts`、`external-service-registration.ts`、`radar-capability-probe.ts`、`surface/api-client.ts`、`surface/model.ts`，以及 `apps/desktop/test/tender-radar-p1-1b-p1-3-ui.test.tsx` 等既有测试。这些文件在 PR-1 一次性扩展并冻结，PR-2 只追加 CRM 部分；同一文件在同一时间只允许一个 PR 改。

**共享底座清单（PR-1 交付、PR-2 消费）**：

1. 能力位 additive `newsPaging`/`crm`（connector 类型/解析 → 主进程 probe → `radar.capabilities.get` → 渲染层 `capability-gates.ts` 两个新门控位）（§1.1）。
2. 错误信封 additive：新 error code `STAGE_TRANSITION_INVALID`/`PAUSED_REQUIRES_FOLLOWING`、P2 `error.current` 形状 `{id, revision, archiveState, stage, paused, status}` 与 `allowedNextStages[]` 的解析/透传/文案（§1.2）。
3. 主进程 rendererAction 写白名单/`exactKeys`/`If-Match` 格式校验/`Idempotency-Key` 校验/P2 冲突合并 helper 的**扩展点**（PR-1 只落公共类型与公共 helper `applyOpportunityConflictCurrent` 的骨架与测试；具体 CRM action 白名单在 PR-2 添加）（§1.3）。
4. 账号桶 `newsRead` additive 及所有桶重写保留路径（§1.4，属 P2-News 存储，PR-1 必须完成）。
5. `normalizeTender` / `conflict.ts` 的 `archiveReason` 新枚举兼容（`manual_abandoned`/`admin`）与 additive `opportunityId/stage/paused` 透传（PR-1 先落，PR-2 直接用；`Draft §E.4#3`）（§1.5）。

### 0.2 PR 提交纪律

- 每包开工前先跑一次基线：`pnpm typecheck && pnpm test`（或至少本包涉及测试文件与 §5 列出的“必须保持不红”测试）。
- PR 描述必须写清：章节结构（对应本文件 §2/§3/§4/§5 的交付项映射）、验收断言勾选、§6 冲突清单（如实现时新发现冲突，追加到 PR 描述并回报，不改口径）。
- **不许自行 merge/rebase 到 main**；PR 可合了只回报链接/head/CI 状态。

---

## 1. 共享底座（PR-1 内含）

### 1.1 能力位 additive `newsPaging` / `crm`（`Draft §0.5/§A.2/§D.2#10/§E.3/E.4#1`）

**类型与解析（`packages/connectors/src/tender-radar/types.ts`）**：

- `RadarCapabilities` 追加**可选** additive 布尔：`newsPaging?: boolean; crm?: boolean`（四个 P1 位保持必填不变）。
- `resolveCapabilities` / `normalizeCapabilities`：只有当服务端 `capabilities` 对象**显式带该键**（`Object.prototype.hasOwnProperty`）时才写入对应布尔（`=== true`）；服务端只回四布尔时输出的对象**只有这四个键**。
- 门控消费方一律写 `enabled.newsPaging === true` / `enabled.crm === true`；`undefined` 即 false（缺省 false/legacy）。**缺省 false 由消费方解释，不由解析器补键**。
- 必须保持不红的既有断言（实现后原样跑绿，不改期望）：`radar-p1-0-transport-chain.test.ts:434/453/457`、`radar-p1-1a-lifecycle-capabilities-attachments.test.ts:323/336/367/444/449/480` 对四布尔对象做 `toEqual`。若实现者改成“无条件补两个 false 键”，这些测试会红——这是本规格明确不接受的做法。
- 旧服务端无 `capabilities` → `legacy:true` + `enabled` 仍四键全 false（P1 行为不变）；`capabilities:{}` → ready 且六位按 `=== true` 均为 false（无新增键，消费方仍 false）。
- 顶层数组防御：`normalizeNewsPage` 保留并强化（见 §2.2），**不得作为能力判定依据**。

**主进程（`apps/desktop/electron/main/radar-capability-probe.ts`、`tender-radar-local-actions.ts`）**：

- probe 持久化/快照原样保留新键（随 `capabilities`/`enabled` 透传）；`ALL_FALSE` 与 `radar.capabilities.get` 的兜底对象**保持四键**（不得加新键，保证 P1 `toEqual` 与 legacy 快照不变）。
- probe 增加两个只读判定：`newsPagingEnabled(accountKey)`、`crmEnabled(accountKey)`：仅 `state==='ready'` 且 `enabled.<bit> === true` 返回 true；legacy/unknown/unconfirmed/未探测一律 false。
- 切换账号/登出清理沿用 P1 `clear(accountKey?)`（新键随快照一起清，不新增清理路径）。

**渲染层（`apps/desktop/agents/tender-radar/surface/capability-gates.ts`、`index.tsx`）**：

- `RadarCapabilitySnapshotLike.enabled` 追加可选 `newsPaging?: boolean; crm?: boolean`；`RadarCapabilityGates` 追加必有的 `newsPaging: boolean; crm: boolean`（`NONE`/legacy/unknown 分支都返回 false）。
- `radarCapabilityGates` 在 ready 分支按 `enabled.newsPaging === true` / `enabled.crm === true` 计算；既有 P1 字段计算不变（既有测试用 `toMatchObject`，新增键不红）。
- `index.tsx` 新增 `newsPagingEnabled`/`crmEnabled`（来自同一 `capabilityGates`，单一真相）：`crmEnabled` 决定整块 P2 CRM 导航/默认页/请求（§3.3）；`newsPagingEnabled` 决定资讯参数化分支/详情/kind 过滤/未读 badge（§2.3）。
- 能力快照约束：`capability_unknown`（首次 `/v1/me` 未回/失败）时两位均 false，不显示 P2 导航、不发参数化 news 请求；已确认过则沿用上次快照（P1 §3.7）。

### 1.2 错误信封 additive：新码、P2 `current`、`allowedNextStages`

**新错误码（`packages/connectors/src/tender-radar/types.ts`、`client.ts`、`apps/desktop/agents/tender-radar/surface/api-client.ts`）**：

- 追加 `TenderRadarErrorCode`：`'STAGE_TRANSITION_INVALID'`（409）、`'PAUSED_REQUIRES_FOLLOWING'`（422）。
- `client.ts` `ERROR_CODES` 与状态码兜底映射：422 不再只能落 `VALIDATION_ERROR`——当服务端信封 `error.code` 为已知码时以信封为准（现有 `mappedError` 已读 `error.code`，只需把新码加入已知集合）；无信封码时 409→`CONFLICT`、422→`VALIDATION_ERROR`（不变）。
- `api-client.ts`：`NEW_RADAR_CODES` 增两码；`CODE_COPY` 增：
  - `STAGE_TRANSITION_INVALID: '服务端不允许这次阶段变更，没有提交。'`
  - `PAUSED_REQUIRES_FOLLOWING: '已暂停仅适用于跟进阶段，没有提交。'`
  - `describeFailure`：两码 `retryable:false`，保留 `code`/`status`/`opportunityCurrent`/`allowedNextStages`。
- 既有 P1 码/文案/优先级不变（`REVISION_CONFLICT`/`TENDER_ARCHIVED`/`TENDER_DELETED`/`PRECONDITION_REQUIRED`/`IDEMPOTENCY_CONFLICT`/`FORBIDDEN`/`VALIDATION_ERROR`/`NOT_FOUND`）。

**P2 `current` 与 `allowedNextStages` 类型（`types.ts`）**：

```ts
export interface OpportunityConflictCurrent {
  id: string; revision: number;
  archiveState: 'active' | 'archived';
  stage: 'lead' | 'following' | 'bidding' | 'submitted' | 'won' | 'lost';
  paused: boolean;
  status?: string; // 旧兼容镜像，缺失不造
}
```

- 新增解析器 `normalizeOpportunityConflictCurrent(raw): OpportunityConflictCurrent | undefined`：只按上表 6 个必需键校验（`id` 非空 string、`revision` 非负整数、`archiveState` 二值、`stage` 6 值、`paused` boolean；`status` 可选 string），缺任一必需键返回 `undefined`（不补假值）；**不得**塞进 P1 `TenderConflictCurrent`（13 键形状不变）。
- `TenderRadarError` additive：`opportunityCurrent?: OpportunityConflictCurrent`、`allowedNextStages?: Stage[]`（只保留 6 值枚举内去重项；其它值丢弃）。P1 `current?: TenderConflictCurrent` 语义不变。
- `allowedNextStages` 读取位置（以平台终稿为准，见 §5 确认项 #2）：先读顶层 `error.allowedNextStages`，缺失再读 `error.current.allowedNextStages`（兼容两种合理落点；不得前端补算）。
- `mappedError`：把 `opportunityCurrent`/`allowedNextStages` 挂到抛出的 `TenderRadarError`；40x 之外的响应不动。

**主进程信封透传（`apps/desktop/electron/main/external-service.ts`、`electron/preload/api-types.ts`）**：

- `radarEnvelopeError`（现 `:421-436`）**不能**把 P2 `current` 交给 P1 `normalizeConflictCurrent`（13 键校验会把它整块丢掉）。改为：`current` 先走 P1 解析；若返回 undefined，再走 `normalizeOpportunityConflictCurrent` 得 `opportunityCurrent`；`allowedNextStages` 从 `source.error.allowedNextStages ?? source.error.current?.allowedNextStages` 读数组并透传。返回结构 additive 加 `opportunityCurrent?: unknown`、`allowedNextStages?: string[]`（P1 字段 `code/message/current/requestId` 形状不变）。
- `ConnectorRequestResult.error` 类型（`preload/api-types.ts`）additive 加 `opportunityCurrent?: unknown; allowedNextStages?: string[]`（`current?: unknown` 保持）。
- 写请求自动重试仍 0 次（P1 §3.7 N6）；`requestId` 透传不变。
- 读 403 分支：`/v1/opportunities*`、`/v1/accounts*`、`/v1/contacts*`、`/v1/news*` 读 GET 403 沿用 P1 §3.5 整片权限收回（清 tender 缓存/附件索引、置 forbidden、不清登录令牌）（`Draft §D.2#7`）；写 403 动作级卡不动缓存。
- `/v1/news/:id`、`/v1/opportunities/:id/timeline` 不走 304 逻辑（non-sync GET 由传输层单层重试，P1 §3.7）。

**P2 冲突合并 helper（`apps/desktop/electron/main/radar-lifecycle-service.ts` 或与 `applyConflictCurrent` 同文件）**：

- 新增 `applyOpportunityConflictCurrent(accountKey, current: OpportunityConflictCurrent, opts)`，只供 P2 新接口 409/428 使用：
  - 按 `current.id` 以及已知映射到的 tender 行（`radar_tender.payload_json.opportunityId === id`，或该机会已知 tenderId）patch `payload_json` additive 字段 `stage/paused/archiveState` 与 `revision`；`status` 存在时同步旧兼容镜像；`archiveState` 变化但无 `archiveReason` 时不编造原因（保留本地已知或留空，后续详情刷新获取）。
  - **不覆盖公告事实列**（`contentVersion/attachmentsVersion/title/deadline/claimedBy/followUpStatus` 等本地已有值：`current` 没带就不动）；`detail_revision=NULL`；广播 `radar-cache-changed`（含 reason/current 摘要）。
  - 不重放写；不自动删除行。
- P1 `applyConflictCurrent(accountKey, TenderConflictCurrent)` 保持原样（13 键行为与测试不变）；调用方按 code/形状分派：P2 新端点错误带 `opportunityCurrent` → P2 helper；P1 `/tenders/*` 错误带 `current` → P1 helper。

### 1.3 主进程 rendererAction 扩展点

- `api-client.ts` `request()` 的 action 路由表（现 `:182-190`）追加（PR-2 接入，PR-1 只留结构与测试）：
  - `PUT /^\/v1\/opportunities\/[^/]+\/stage$/ → 'opportunity.stage'`
  - `POST /^\/v1\/opportunities\/[^/]+\/archive$/ → 'opportunity.archive'`
  - `POST /^\/v1\/accounts\/[^/]+\/contacts$/ → 'account.contact.create'`
  - `PATCH /^\/v1\/contacts\/[^/]+$/ → 'contact.update'`
  - **不**为 `POST /v1/opportunities/:id/unarchive`、`POST/PATCH /v1/accounts*`、别名写、任何 `/api/v1/radar/admin/*` 注册 action（未声明 action 的 renderer 写被主进程 `ACTION_REQUIRED` 拒，0 HTTP）。
- 主进程 `external-service-registration.ts`：`exactKeys` 与写前校验沿用 P1 机制（`Draft §D.3`/P1 §5.5）；`validateTarget` 只服务 `/v1/tenders/:id` 目标，P2 新路径不新增本地目录预检、不得用本地缓存伪造 404/409/428（BLOCK 8 原则：格式合法即放行服务端按契约顺序裁决）。
- `If-Match` 注入/校验/透传与 `Idempotency-Key` 一次尝试一个：完全沿用 P1 `external-service.ts` `validateRequest` + `external-service-registration.ts` 现有 header 逻辑；主进程只校验 `W/"<正整数>"` 格式与 `Idempotency-Key` 1..128 `[A-Za-z0-9._:-]`，**不得用缓存 revision 替换渲染层传入值**。P2 action 的 `If-Match` 为**强制**（缺失本地拒绝 `INVALID_ARGS`，不发 HTTP；服务端 428 仍可作兜底路径保留处理）。
- 主进程不新增原生弹窗、不新增第五反馈渠道；新文件命名沿用 `radar-*.ts`/`tender-radar-*.ts` 前缀（`radar-p1-7-feedback.test.ts:24-40` 会扫描 `apps/desktop/agents/tender-radar/surface` 与主进程 `^(radar-|tender-radar-|external-service-registration).*\.ts$` 中不得出现 `alert/confirm/showMessageBox`）。

### 1.4 账号桶 `newsRead` additive（`Draft §A.5/§E.4#2`，PR-1 必须完成）

**主进程 `apps/desktop/electron/main/tender-radar-personal-store.ts`**：

- `AccountStoreData` additive：`newsRead: Record<string, string>`（`newsId → RFC3339 读取时间`）。
- `emptyAccountStore()` → 加 `newsRead: {}`。
- 新校验器 `cleanNewsRead(raw): Record<string,string>`：
  - 非对象/数组 → `{}`；
  - 逐条：键满足 `safeLocalId` 且不含 `:` 开头盘符规则（复用现有 `safeLocalId`），值满足 `isRfc3339`（现导出，`RFC3339.test` + `Date.parse` 有限）；非法条目丢弃，**不因单条坏数据丢整桶**；
  - 上限 `NEWS_READ_MAX = 2000`：超限按读取时间升序删除最旧（时间相同按键稳定排序，保留最新 2000）；非法条目先丢弃再裁剪。
- `parseAccountStore(raw)`：解析 `newsRead: cleanNewsRead(parsed.newsRead)`；旧桶文件无该字段 → `{}`（不报错、不迁移）。账号桶**仍不含** `shared/privacy/isolatedSessions`（读到也忽略，规则不变）。
- 旧桶 `LocalStore`/`parseLocalStore`：**不解析、不落盘 `newsRead`**（旧 OS 桶与 `shared/privacy` 永不写 newsRead）。为让合并视图透出，`LocalStore` 可加可选 `newsRead?: Record<string,string>`，但 `parseLocalStore` 重建结果不带该键，且 `mutate` 的 `accountKey==='local'` 分支序列化前必须删除该键（或对象里本就没有）；**旧桶文件字节不因 news 已读变化**。
- **所有账号桶重写路径保留 `newsRead`**（只有两处直接写账号桶文件，逐一改）：
  1. `mutate()` 的账号分支（`:493-509`）`next: AccountStoreData` 必须加 `newsRead: cleanNewsRead(working.newsRead)`；`mergeAccountStore()` 必须把 `account.newsRead` 合进合并视图（`personal.load`/`personal.read` 返回 `newsRead`）。这一处覆盖 `personal.manual.save`、`personal.notes.set`、`personal.contact.delete`、`personal.archive` 的当前桶操作、`radar.annotation.draft.save/delete` 等全部经 `mutate` 的写。
  2. `migrationCopy()`（`:620-641`）`next` 必须保留**账号桶已有** `newsRead: accountData.newsRead`（迁移复制只复制旧桶 manual/overlays/annotationDrafts，不复制旧桶 newsRead，也绝不清账户桶已有已读）。
- `mergeAccountStore` 加的 `newsRead` 只进合并视图（`personal.load`/`personal.read` 返回给渲染层），`mutateOld`（旧桶写）返回 `parseLocalStore` 结果不含 newsRead。
- `resolveAccount()` 规则不变：仅 `confirmed` 读写账号桶；`unconfirmed` 任何 personal/桶操作拒绝 `IDENTITY_UNCONFIRMED`；`local`（无票）不展示资讯、不写旧桶。迁移/账号切换本身不改旧桶旧条目（P1 §2.3）。

**主进程 local actions（`apps/desktop/electron/main/tender-radar-local-actions.ts`）** —— 新增三个 action，全部走 `personal.mutate` 的 fenced 原子写（不直写文件、不新开存储）：

| action | 入参 | 行为 | 回包 |
|---|---|---|---|
| `radar.news.read.get` | 无 | `resolveAccount()`：`confirmed` → 返回当前账号桶 `newsRead`；`unconfirmed` → 拒绝 `IDENTITY_UNCONFIRMED`（文案 `当前账号尚未确认，请联网后重试`）；`local`（无票）→ 返回 `{}`（不读旧桶） | `{ ok:true, data:{ newsRead: Record<string,string> } }`（只返回已读映射，不含 userId 原文/账号键） |
| `radar.news.read.mark` | `{ id: string, readAt: string }` | `confirmed` 才写：`id` 必须 `safeLocalId`、`readAt` 必须 `isRfc3339`（非法 `INVALID_ARGS`，不落盘）；在 `personal.mutate` 内 upsert 单键 + `cleanNewsRead` 裁剪（>2000 删最旧）；`unconfirmed`/`local` 拒绝 `IDENTITY_UNCONFIRMED`（写失败不静默，返回 `ok:false`） | `{ ok:true, data:{ newsRead } }`（合并视图或当前桶的映射；以 `personal.load` 同形状返回合并视图亦可，二选一在实现内统一并测试） |
| `radar.news.read.unmark` | `{ id: string }` | 同上；在 `personal.mutate` 内删键（键不存在视为成功幂等） | 同上 |

- 三个 action 名称、入参键必须逐字一致（测试按此断言）；不新增 `radar.news.clear`（不做「清空已读」入口，`Draft §A.5`）。

**渲染层（`apps/desktop/agents/tender-radar/surface/personal-store.ts`、`model.ts`）**：

- `PersonalStoreData` additive `newsRead?: Record<string,string>`；`normalize()` 放行并校验（同规则：键 `safeLocalId`、值 RFC3339、非法丢弃、上限 2000 按时间保留最新）；`empty()` 含 `newsRead: {}`。
- `resetForAccountSwitch()` 清空内存 `newsRead: {}`；`load()` 保留主进程返回的 `newsRead`（`PersonalStore` 不做本地持久化，不写 localStorage 里的其他桶）。

### 1.5 `archiveReason` 新枚举兼容与 additive 透传（PR-1 先落，`Draft §E.4#3`）

- `packages/connectors/src/tender-radar/normalize.ts` `normalizeTenderShape`（`:255-257`）：`archiveReason` 白名单扩为 `'deadline_passed' | 'manual' | 'manual_abandoned' | 'admin'`；`null` 保留 null；其它非法值仍丢弃不编造。
- `apps/desktop/agents/tender-radar/surface/conflict.ts`（`:218`）：合并 `archiveReason` 的白名单同步扩为 `null | 'deadline_passed' | 'manual' | 'manual_abandoned' | 'admin'`（P2 机会写回包/current 带新原因时不得被丢弃）。
- `apps/desktop/agents/tender-radar/surface/model.ts` `archiveReasonLabel`（`:97-101`）：
  - `manual_abandoned` → `主动放弃`
  - `admin` → `管理员归档`
  - `deadline_passed` → `截止已过（自动归档）`
  - `manual`（P1 旧服务端/旧数据兜底）→ `管理员归档`（**保持既有 P1 测试不变**）
  - 未知/null 走现有兜底文案（不打印 code）。
- Tender 顶层 additive 字段 `opportunityId/stage/paused` 透传：`normalizeTenderShape` 已 `{...source}` 保留未知字段；实现时明确列出三字段做类型化保留（缺失不补假值；`paused` 非 boolean 丢弃；`stage` 仅 6 值，否则丢弃/按本文件 §3.5 显示规则从旧 status 推导仅在显示层处理），P1 缓存 `payload_json` 原样存取（不新增列/表）。`tender-radar-personal-store`/`radar-lifecycle-db` 的 `payload_json` 读写不做字段裁剪（`Draft §D.3`/`Draft §D.2#9`）。

---

## 2. PR-1 · P2-News（资讯读取与已读）

### 2.1 改动文件清单（以 `Draft §D.3` 为起点，逐项落到符号）

**连接器/契约层**

1. `packages/connectors/src/tender-radar/types.ts`：`RadarCapabilities` additive（§1.1）；`NewsListQuery` 追加 `kind?: 'news' | 'policy'`（P2 additive）；`NewsKind = 'news' | 'policy'`；导出常量 `NEWS_PAGE_LIMIT = 20`、`NEWS_CLIENT_LIMIT_MAX = 50`、`NEWS_READ_MAX = 2000`（放 types 或 news 常量模块，主进程/渲染层共享同一常量）；`NewsPage`/`NewsDetailItem`/`NewsAdditiveFields` 保持既有形状；错误码集合已含 `VALIDATION_ERROR`/`NOT_FOUND`（不新增 NEWS_* 码）。
2. `packages/connectors/src/tender-radar/client.ts`：`listNewsPage`/`listNewsPageConditional` 支持 `kind`（`wireQuery` 已透传白名单键？核对 `wireQuery` 是否过滤未知键——必须把 `kind` 列入 query 白名单，否则 `kind` 丢失）；`kind` 取值只允许 `'news' | 'policy'`，非法值本地拒绝 `VALIDATION_ERROR`（不发 HTTP）；仍要求至少一个 `from/to/limit/cursor/kind`（保持 `listNewsPage({})` reject `VALIDATION_ERROR` 的 P1 测试）；`listNews`/`listNewsLegacyConditional`/`getNews`/`getNewsConditional` 签名与路径不变（`/v1/news`、`/v1/news/:id`）。
3. `packages/connectors/src/tender-radar/normalize.ts`：`normalizeNewsPage` 加 `kind` 字段解析（`normalizeNewsDetailItem` 已保留 additive，无需改字段），并改顶层数组防御：`Array.isArray(raw)` 时返回 `{ items: raw.map(normalizeLegacyNewsItem), page: { hasMore: false } }`（容错展示旧 7 字段、不折成空页）；`normalizeNewsLegacy` 不变；剔除 `snapshotKey/rawSnapshot/overrideJson` 保持；不新增 `total` 字段（信封无 total）。
4. `packages/connectors/src/tender-radar/mock.ts`：P2 news fixtures：`capabilities` 带 `newsPaging:true`（与 false/缺失各一组）；30 天默认窗口参数化页（`{items, page:{hasMore,cursor}}`）；`kind=policy|news` 过滤；400 `VALIDATION_ERROR`（limit 越界/日期格式/cursor 非法/kind 非法）；404 `NOT_FOUND`；旧服务端顶层数组；数组出现在参数分支（防御）；`newsRead` 不涉及 mock（主进程本地）。

**Electron 主进程**

5. `apps/desktop/electron/main/radar-capability-probe.ts`：§1.1（additive 位 + `newsPagingEnabled`/`crmEnabled`）。
6. `apps/desktop/electron/main/tender-radar-personal-store.ts`：§1.4（`AccountStoreData.newsRead`、`cleanNewsRead`、`parseAccountStore`、`emptyAccountStore`、`mergeAccountStore`、`mutate` next、`migrationCopy` next；旧桶不落盘）。
7. `apps/desktop/electron/main/tender-radar-local-actions.ts`：§1.4 三个 `radar.news.read.*` action + `radar.capabilities.get` 兜底快照保持四键（§1.1）。`personal.load` 已返回合并视图（含 `newsRead` 由 §1.4 带入），无需新分支，但必须有测试断言。
8. `apps/desktop/electron/main/external-service-registration.ts`：
   - `news.list` 工具保持无参 `GET /v1/news`（不走参数分支，不因 `newsPaging` 改变工具契约；P2 不新增资讯工具参数，`Draft §D.3`）。
   - `exactKeys`/写白名单**不新增任何资讯写 action**（资讯只读，无写接口；renderer 对 `/v1/news*` 的 POST/PUT/PATCH/DELETE 落 `ACTION_REQUIRED`，0 HTTP）。
   - §1.2/§1.3 公共扩展（错误透传/`opportunityCurrent`/`allowedNextStages` 解析位置）。
9. `apps/desktop/electron/main/external-service.ts`：§1.2 信封 additive（news 400/404 已走 P1 信封；确认 404 `NOT_FOUND` 不被改写成旧文案）、`/v1/news/:id` 不走 304 专用分支；`/v1/news` 参数化非同步 GET 沿用传输层单层重试；403 走 P1 §3.5；无新增原生弹窗。

**渲染层（tender-radar surface）**

10. `apps/desktop/agents/tender-radar/surface/index.tsx`：
    - 把资讯加载从 `loadSettings` 拆出为独立 `loadNews`（与 `getUsage` 并行但不共享错误状态；`settingsError` 只留给额度/设置；资讯错误进独立 `newsError`/`newsState`，不显示在 `设置读取失败` 卡片，满足 `Draft §A.6`）；
    - 保留 N-A epoch 守卫（`index.tsx:654-660,849-864` 同类模式）：切账号/登出递增 epoch，清 `news`、已加载页/cursor/filter、详情状态、已读映射、错误，再按新账号 confirmed + 能力位重载；旧账号晚到响应丢弃；
    - 决策：`newsPagingEnabled` 且 confirmed → 参数化首屏（`limit:20`，省略 from/to，无 cursor，无 kind）+ 读已读（`radar.news.read.get`）；否则（legacy/`newsPaging!==true`/能力未知/unconfirmed）→ 只调无参 `client.listNews()`，不调 `listNewsPage`/`getNews`/`news.read.*`；`local`（无票 loggedOut）不展示资讯（保留现有无票流程的占位/不加载 news 请求：测试断言 `/v1/news` 请求数 0）；
    - 状态机：`news`（items）、`newsPage`（hasMore/cursor）、`newsLoading`/`newsLoadingMore`、`newsError`（kind: 'load'|'validation'|'rate'|'detail'|'readSave'|null + 文案）、`newsOffline`（有内存数据/无内存数据两态）、`newsFilter`（全部/policy/news）、`newsDetail`（{item, loading, error, detail?}）、`newsReadState`（`'unknown'|'ready'|'failed'` + `Record<string,string>`）、`newsPanelOpen`、`newsUnreadCount`；
    - 打开详情即标记已读：先本地 `radar.news.read.mark({id, readAt: new Date().toISOString()})`，**只在主进程返回 ok 后更新 UI 已读**；失败显示常驻 `已读状态未保存到本机`（`shared/feedback` `DecisionCard`/`Notice` 常驻），不把未保存伪装成已保存、不把读不到的已读状态显示成全未读；`标为未读` 调 `unmark` 成功后删键；已读与外部“打开原文”解耦；
    - 打开原文沿用 `safeExternalUrl`，无效时 `新闻链接无效`（现有行为）；不内嵌 webview。
11. `apps/desktop/agents/tender-radar/surface/components/radar-ticker.tsx`：保持现有 `Ticker` 形态/animation/暂停逻辑/`TICKER_MAX_ITEMS=12` 不变；additive props（全部可选，缺省行为等于现状，保证 `tender-radar-ticker.test.tsx` 11 条全绿）：`busy?`、`offline?`、`offlineEmpty?`、`unreadCount?`、`labelAction?`/`onOpenAll?`、`error?: {text, onRetry, onClose}`；label 区可点击打开动态面板；未读 badge `未读 N` 仅在 `newsPagingEnabled && newsReadState==='ready' && N>0` 时显示（读不到不显示 0）；ticker 空态两分支都保留 `暂无动态`（加载中不显示 `暂无动态`，改 `正在加载动态…`；离线无数据 `离线，动态需联网查看` + 重试；离线有数据保留条目 + 状态点 warn + `离线`；5xx 保留上次内容 + 常驻状态条 + 重试 + 关闭；429/401/403 按 §2.5 表）。
12. **新增** `apps/desktop/agents/tender-radar/surface/components/radar-news-panel.tsx`：动态面板（surface 内浮层/抽屉，不新增壳层路由）+ 单条详情浮层/模态（复用 `ConfirmModal`/现有模态骨架样式；不调用原生弹窗）。包含：头部（`产业动态`、kind 过滤仅 `newsPagingEnabled` 时显示 `全部/政策/新闻`、`刷新`、`关闭`）、列表行（徽标/标题/次行 `source/issuer · publishedAt` 原值、未读圆点仅 `newsReadState==='ready'` 时）、底部加载更多/已到底/加载更多失败固定行、空态/错误态、详情字段与动作、旧服务端提示行 `当前平台只支持最近 7 天的动态列表`（面板内单次、非模态）。状态/文案逐条按 `Draft §A.4/A.6`；所有反馈只用 `shared/feedback` 四渠道（`StatusSlot`/`DecisionCard`/`NoticeToast`/`PayloadDialog`），错误常驻手动关闭，不自动消失。
13. `apps/desktop/agents/tender-radar/surface/model.ts`：资讯相关纯函数：`newsKindLabel`（`policy→政策`、`news→新闻`、其它原样/不猜值）、`newsPublishedAt` 原值展示、`newsFieldRows`（issuer/channel/effectiveFrom/effectiveTo 仅存在才显示；缺失不显示「未知」；null 与缺失区分）、`newsEmptyStateCopy`（分支/旧服务端区分）、`newsTickerState`、`unreadCount(newsRead)`、`newsDetailCopy`；常量 `NEWS_PAGE_LIMIT`/`NEWS_CLIENT_LIMIT_MAX` 从 connectors 复用（不复制魔数）。
14. `apps/desktop/agents/tender-radar/surface/api-client.ts`：§1.1/§1.2 公共扩展；`describeFailure` 对 news 400/404/403/429/5xx 的现有文案；`loadNews` 错误与额度解耦（错误类型/`errorCode` 保留 `code/message/status`）；不新增 news 写方法（只读）。
15. `apps/desktop/agents/tender-radar/surface/personal-store.ts`：§1.4 渲染层 `newsRead` 放行/校验/切换清空。
16. `apps/desktop/agents/tender-radar/surface/radar.css`：动态面板/详情/徽标样式，只用现有/`--fb-*`/`--bw-*` 令牌（不硬编码浅色值，浅色/深色可读）。
17. `apps/desktop/agents/tender-radar/surface/capability-gates.ts`：§1.1 `newsPaging`/`crm` 门控位。
18. **不改**：`radar-list.tsx`（公告列表 P1 行为不动）、`radar-detail.tsx` 公告详情 P1 行为（PR-2 才做 additive 时间线新事件/徽标）、`radar-forms.tsx`、主进程 `radar-lifecycle-db.ts`/`radar-lifecycle-service.ts` 表结构（P2-News 不新增表/迁移；P1 缓存保留不动）、`apps/desktop/shared/bid-project/project-store.ts`（PR-2 改）。

**测试（新增）**：`packages/connectors/test/tender-radar-p2-news-contract.test.ts`、`apps/desktop/test/radar-p2-news-main.test.ts`、`apps/desktop/test/radar-p2-news-ui.test.tsx`（矩阵见 §5.1）。

### 2.2 对外契约（逐条对齐 `Draft §A.2/§A.3` + draft4，不自创字段）

| 端点/分支 | 请求 | 回包/字段 | 错误 |
|---|---|---|---|
| `GET /v1/news`（无任何参数） | 不带 `from/to/limit/cursor/kind` | 顶层数组，仅旧 7 字段 `id/category/title/summary/url/publishedAt/source`（**不加新字段**）；旧服务端/legacy 唯一路径 | P1 信封；403 走 P1 §3.5 整片分支 |
| `GET /v1/news`（参数分支：出现 `from/to/limit/cursor/kind` 任一） | query：`from?`/`to?`（`YYYY-MM-DD`，半开 `[from,to)`，服务端按 Asia/Shanghai 切日）；`limit?` 默认 20，服务端 1..100（客户端自限 ≤50，UI 固定 20）；`cursor?` opaque keyset；`kind?` `news|policy`（P2 additive，出现即进入参数分支） | `{ items: NewsItem[] & {kind?, issuer?, channel?, effectiveFrom?: string|null, effectiveTo?: string|null, revision?} , page: { hasMore: boolean, cursor?: string } }`；**无**顶层 `nextCursor/hasMore/total`；不展示 `snapshotKey/rawSnapshot/overrideJson` | 400 `VALIDATION_ERROR`（limit 越界/日期格式/cursor 非法/kind 非法；**废弃** `NEWS_INVALID_QUERY/NEWS_NOT_FOUND`）；403 同 P1；429；5xx；401 |
| 默认窗口（参数分支且 `from`、`to` 都未传） | 桌面首屏/刷新/切 kind 固定 `{ limit: 20[, kind] }`，省略 `from/to`（由服务端兜底 `now − 30 天`，Asia/Shanghai 切日） | 同上 | 同上 |
| 加载更多 | 复用首屏参数（省略 `from/to`、`limit:20`、当前 `kind` 若有）+ `cursor: page.cursor`；不传 `from/to` 除非将来 UI 有窗口 | 同上；追加按 `id` 去重保留服务端顺序；`hasMore=false`/`cursor` 缺失/与上次相同/无新增 id → 停止标已到底 | 失败不清空已加载行；底部常驻 `加载更多失败：{原因}` + `重试` + `关闭` |
| `GET /v1/news/:id` | 仅 `newsPagingEnabled === true` 时调用；id 走路径编码（`client.id`） | 顶层对象：同上 7 字段 + `kind/issuer/channel/effectiveFrom/effectiveTo/revision`（历史单条可读、不限时间窗；不展示 revision；不显示 snapshot 字段） | 400 `VALIDATION_ERROR`；401；403（走 P1 §3.5 整片分支）；404 `NOT_FOUND`（详情内 `这条动态已下线或不再可见` + 关闭，无重试/无网络文案）；429/5xx/离线保留列表字段 + `详情读取失败：{原因}` + 手动重试 + 关闭 |
| 权限 | `/v1` 两道闸（user token + radar access），与 P1 相同 | — | 401 清票引导重登；读 403 走 P1 §3.5、不清登录令牌；资讯无写接口 |
| ETag/304 | 同页同参数可复用内存缓存；换筛选/cursor/账号立即丢弃 | 304 不得当空数据、不得写 syncToken | — |

**请求常量/规则（不可自创）**：`NEWS_PAGE_LIMIT = 20`、`NEWS_CLIENT_LIMIT_MAX = 50`（**桌面侧自限，不是服务端上限**）、`TICKER_MAX_ITEMS = 12`（不动）、`NEWS_READ_MAX = 2000`。桌面**不算 30/7 天窗口常量**、不把日期字符串截成本地日期做筛选/分组、不本地重排/按 id 排序、不显示/编造 `total`（只显示 `已加载 N 条` / `已显示全部（N 条）`）；不做日期选择器/自定义 limit/用户输入超限截断（UI 固定 20；服务端 400 常驻可读提示、不重试、不显示空态）。

**顶层数组防御**：`newsPagingEnabled === true` 但参数分支意外收到顶层数组 → `normalizeNewsPage` 按旧 7 字段容错展示、不折成空页、翻页停止（`hasMore:false`）；**不改能力位**、不据此切换请求分支（能力只看 `/v1/me.capabilities.newsPaging`）。

### 2.3 能力位门控与 legacy 降级（`Draft §A.2/§A.6/§D.2#10`）

| 状态 | `newsPagingEnabled` | 请求行为 | UI 行为 |
|---|---|---|---|
| 能力已确认 `newsPaging === true` 且账号 `confirmed` | true | 首屏/刷新/切 kind：`GET /v1/news?limit=20[&kind=…]`（省略 from/to）；加载更多带 cursor；详情 `GET /v1/news/:id`；已读走本地 action（不发 HTTP） | 显示 kind 过滤、加载更多、未读 badge/圆点（仅已读状态 ready 时）、详情请求详情接口；空态 `当前时间窗内没有动态` / 过滤后 `没有「政策」动态` |
| 能力已确认 `newsPaging !== true`（字段缺失/false） / legacy（无 `capabilities`） | false | **只**调无参 `client.listNews()`（`GET /v1/news` 无 query）；**不**发 `kind`、**不**调 `listNewsPage`、**不**调 `GET /v1/news/:id`、**不**调 `radar.news.read.*`（已读不可用 → 不显示未读） | 面板可列旧接口最多 20 条（近 7 天）；无 kind 过滤、无加载更多、无未读 badge/圆点；详情只用本地列表字段（不发请求）；面板内单次提示行 `当前平台只支持最近 7 天的动态列表`（非模态）；空态 `暂无动态` + 刷新；不显示假空页/假已同步/假已读 |
| `capability_unknown`（首次 `/v1/me` 未回/失败/未探测） | false | 同 legacy：无参 `listNews()`（P1 现状）；不判 legacy 文案、不发参数分支；等待快照后重渲染（不显示「正在确认平台能力…」之外的新能力结论） | 同 legacy；不显示 P2-News 新控件 |
| `unconfirmed`（有票无 userId） | 不加载 | 不调 `/v1/news*`、不调 `news.read.*`（读/写均 0）；主进程 `news.read.*` 拒绝 `IDENTITY_UNCONFIRMED` | 固定 `正在确认账号…`（P1 §3.7）；不把旧 local 桶当当前账号；不显示旧资讯 |
| `local`（无票登出） | 不加载 | 不调 `/v1/news*`、不写旧桶；`news.read.mark/unmark` 拒绝 `IDENTITY_UNCONFIRMED`（UI 无入口）；`get` 返回 `{}` | 不展示资讯（沿用现有没有登录态的显示，不展示旧桶资讯/已读） |

**legacy 降级明确点**：`newsPaging !== true` 时不显示空壳过滤/加载更多/未读 badge；不把旧服务端顶层数组当空页；不猜 `kind` 枚举外值；`GET /v1/news/:id` 0 次；能力判定只看 `newsPaging` 位（顶层数组仅解析健壮性）。

### 2.4 存储边界（newsRead，`Draft §A.5`）

- **内存**：资讯列表/详情/已加载页/cursor/filter 只在渲染层内存；不落盘、不建 SQLite 表/文件缓存、不写 `radar-cache`、不做 syncToken/delta/后台轮询/SSE；刷新=按窗口整页替换（清空旧页）；切账号/登出/重启即丢；离线只用本次会话已加载内存数据；公告层 P1 缓存（`radar_tender`/附件缓存）**保留不动**，不被资讯读写触碰。
- **已读**：只在当前 `confirmed` 账号桶 `personal/accounts/<accountKey>/store.json` 的 `newsRead: Record<newsId, RFC3339>`（§1.4）；不进平台、不上传、不跨设备同步、不写入旧 OS 桶/`shared`/`privacy`、不写 `local` 桶、不迁移复制旧条目；上限 2000 按读取时间保留最新；读取时丢弃非法条目；空对象归一化为 `{}`；不含联系人/正文，无需隐私拦截；JSON 体积沿用 agent-data 单文件 8MB 约束。账号登出/切换桶保留但不可见（A 的 newsRead 不出现在 B 视图），同账号重新登录恢复；不提供「清空已读」入口；账号桶显式清除时才删除。
- **本地联系人/CRM**：本包不碰（PR-2 也明确不新增 CRM SQLite）。

### 2.5 交互与文案（实现键/文案，逐条对应 `Draft §A.4/§A.6`）

**跑马灯（改造现有 `Ticker`，形态/高度/animation 不变）**：

- label 左端状态点（`aria-label`/`title`/`role=status` 沿用现有 test 约束）+ `产业动态`；label 区或右侧 `查看全部` 打开动态面板；若 `newsPagingEnabled && newsReadState==='ready'` 且未读 N>0，label 旁 badge `未读 N`。
- 前 12 条 (`news.slice(0,12)`)；空/加载/错误分开：加载中状态点 busy + `正在加载动态…`（**不显示 `暂无动态`**）；成功空 `暂无动态`；离线有内存条目保留 + 状态点 warn + `离线`；离线无数据 `离线，动态需联网查看` + `重试`（行内动作）；5xx 保留上次成功内容（若有）+ 常驻状态条 `动态暂不可用：{describeFailure 文案}` + `重试` + `关闭`（**不写进** `设置读取失败/额度` 卡片）；429 常驻 `操作太频繁了，请稍后重试` + 关闭（保留已加载数据，尊重 Retry-After 由传输层处理）；401 沿用全局 `平台登录已失效，请重新登录`；403 沿用 P1 §3.5 整片分支（ticker/面板不显示空态）；400 常驻 `动态查询参数无效：{可读原因}` + `关闭`（不是空态、不重试）；旧服务端/能力未确认只用旧 7 字段展示前 12 条。

**动态面板（新 `radar-news-panel`）**：

- 头部：`产业动态`、kind 过滤（仅 `newsPagingEnabled`：`全部 / 政策 / 新闻`，值 `all`/`policy`/`news`，切过滤重新从首屏请求省略 from/to、带 `kind`、`limit=20`、无 cursor，重置列表与 cursor）、`刷新`（loading 时 `刷新中…` disabled）、`关闭`。
- 行：`[kind/category 徽标] 标题`，次行 `source/issuer · publishedAt`（服务端原值，不做本机时区二次过滤/日期分组）；未读条目前圆点/`未读` 徽标（仅 `newsReadState==='ready'` 时显示；读失败不显示圆点也不显示全未读）；点击行打开详情并标已读。
- 底部：`hasMore && cursor` → `加载更多`（loading 时 `加载中…` disabled）；失败不清空已加载行，底部常驻 `加载更多失败：{原因}` + `重试` + `关闭`；已到底 `已显示全部（{N} 条）`；已加载时也可显示 `已加载 {N} 条`（不编造总数）。
- 空态：成功空参数分支 `当前时间窗内没有动态` + `刷新`；过滤后空 `没有「政策」动态` + `查看全部`；旧分支成功空 `暂无动态` + `刷新`；加载中 `正在加载动态…`（不显示空态）；离线有数据 `离线 · 显示本次会话已加载的动态`（不冒充加载失败）；离线无数据 `离线，动态需联网查看` + `重试`；400 `动态查询参数无效：{可读原因}` + `关闭`；5xx 常驻错误条（保留已加载内容）；403 走 P1 §3.5；旧服务端提示行 `当前平台只支持最近 7 天的动态列表`（面板内单次，非模态，不显示「已同步」类缓存状态）。
- 详情（浮层/模态）：打开即展示列表已知字段（标题、category/kind 中文标签、summary（空时 `平台未提供摘要`）、source/issuer、publishedAt 原值）；`newsPagingEnabled` 时并发 `GET /v1/news/:id`：加载中固定 `StatusSlot` `正在读取动态详情…`；成功后补全 `issuer/channel/effectiveFrom/effectiveTo/kind`（**不显示 revision**）；`effectiveFrom/effectiveTo` 有则显示 `生效时间：{from} 至 {to}`（只缺一段只显示已知段；都没有不显示该行；**不计算「已生效/已过期」业务结论**）；缺字段不显示该行、不写「未知」占位；`null` 与缺失分开（证据规则）。
- 详情错误：404 `NOT_FOUND` → 常驻 `这条动态已下线或不再可见` + `关闭`（无重试、无网络文案、列表项保留不伪造删除）；403 走 P1 §3.5；401 引导重登；400 `VALIDATION_ERROR` → 常驻可读错误 + `关闭`；5xx/离线 → 保留列表字段 + `详情读取失败：{原因}` + `重试`（手动）+ `关闭`。
- 详情动作：`打开原文`（仅 `url` 非空且 `safeExternalUrl` 有效；否则 disabled + title `平台未提供原文链接`；URL 非法给 `新闻链接无效`，沿用现有）；`标为未读`（已读后显示，只调本地 `unmark`）；`关闭`。已读标记在打开详情时发起，写成功才更新 UI；`标为未读` 成功才删本地记录；已读与打开原文成功与否解耦（外链失败不回滚已读）。写失败常驻 `已读状态未保存到本机`（`shared/feedback`），不伪装已保存。
- 重试口径：资讯是非同步 GET，不进 `RadarSyncCoordinator`；传输层 P1 §3.7 单层最多 1+2 HTTP；渲染层 `maxRetries=0` 不叠加；无后台轮询/定时刷新；只有用户点重试/刷新才再发起。反馈只用 `shared/feedback` 四渠道（`StatusSlot`/`NoticeToast`/`DecisionCard`/`PayloadDialog`）；浅/深色用 `--fb-*`/`--bw-*` 令牌；错误常驻手动关闭；**禁止** `alert/confirm/showMessageBox`。

### 2.6 PR-1 明确不做（`Draft §A.7`）

不做资讯归档/归档字段/页签/只读态/deadline sweep；不把资讯列表/详情落盘（无 SQLite/文件缓存/`radar-cache`）；不做本地同步 token/delta/增量游标/后台轮询/SSE/推送/离线写；不做服务端已读/跨设备同步/未读通知/桌面 toast；不做收藏/素材/进知识/AI 摘要改写/内嵌 webview/新闻源管理/全文搜索/自定义日期选择器/排序切换/批量已读/批量操作；不自己算 30/7 天窗口；不做本机时区二次过滤/日期分组；不提供自定义 limit/截断用户输入（固定 20、客户端自限 ≤50）；`newsPaging !== true` 前不发 `kind`、不调参数分支/`/v1/news/:id`、不显示假空页/假已读/假已同步；不改 P1 公告列表/详情/缓存/同步/账号桶旧规则；不改 P1 既有设计文档；不新增壳层路由/原生弹窗/第五反馈渠道。

---

## 3. PR-2 · P2-CRM-A（机会/客户只读/联系人挂 account/内嵌时间线/漏斗摘要/导入 opportunityId）

> 起点：PR-1 已合入。PR-2 的每处修改都以 §1 共享底座已存在为前提；不得修改 §1 已冻结的公共行为（只允许在 `types.ts`/`normalize.ts`/`client.ts`/`mock.ts`/`api-client.ts` 追加 CRM 部分）。

### 3.1 改动文件清单（以 `Draft §D.3` 为起点）

**连接器/契约层**

1. `packages/connectors/src/tender-radar/types.ts`：
   - 阶段类型：`Stage = 'lead' | 'following' | 'bidding' | 'submitted' | 'won' | 'lost'`、`STAGES` 常量（冻结 6 值）；`ArchiveReason = 'manual_abandoned' | 'admin' | 'deadline_passed' | 'manual'`；`AccountMatch = 'exact_credit' | 'exact_name' | 'created'`。
   - `Opportunity`（列表/详情消费字段严格取 `Draft §D.1`）：`opportunityId`（或 `id`，解析时二者兼容并归一化到 `opportunityId`，字段名以平台终稿为准，§5 #1）、`title?`、`stage`、`paused`、`archiveState`、`archivedAt?`、`archiveReason?`、`ownerId?`/`owner?`/`ownerName?`、`accountId: string | null`、`account?`、`contacts?`、`tenders?`、`allowedNextStages: Stage[]`、`adminRollbackStages: Stage[]`、`revision`、`updatedAt`；**不补造**不存在的截止/负责人/计数/标题（缺失不显示）。
   - `OpportunityListQuery = { scope?: 'active'|'archived'|'all'; stage?: Stage; from?: string; to?: string; limit?: number; cursor?: string }`。
   - `AccountSummary`/`AccountDetail`（`Draft §D.1`）：`id/name/normalized_name?/credit_code?/aliases[]/pendingDuplicate?/accountMatch?/creditCodeMissing?/revision/updated_at` + 详情关联机会列表（字段名以终稿为准，§5 #1/#3）；`credit_code_missing` 蛇形读取兼容归一化为 `creditCodeMissing`。
   - `Contact`：`id/name/title?/phone?/email?/wechat?/is_primary?/note?/revision/created_at?/updated_at?`；写回包 `{id, revision, name, ...实体字段, updatedAt}`。
   - `ContactWriteInput = { name?: string; title?: string; phone?: string; email?: string; wechat?: string; is_primary?: boolean; note?: string }`（字段名严格按 `Draft §D.1` 的 `name/title/phone/email/wechat/is_primary/note`）。
   - 时间线：复用 P1 事件形状 `{id, kind, occurredAt, title, detail?, actor?, payload?}`（`TenderTimelineItem` / `normalizeTimelineItem`）；新增事件 payload 类型：`StageChangedPayload = { from: Stage; to: Stage; pausedFrom?: boolean; pausedTo?: boolean; rollback: boolean; note?: string; tenderId?: string }`、`OpportunityArchivedPayload = { reason: ArchiveReason; previousStage?: Stage; archiveStateBefore?: string; archiveStateAfter?: string; tenderId?: string }`、`OpportunityUnarchivedPayload = { previousReason?: ArchiveReason; stage?: Stage; tenderId?: string }`、`AccountLinkedPayload = { accountId: string; accountMatch?: AccountMatch; creditCodeMissing?: boolean; previousAccountId?: string }`。
   - 写回包类型 `OpportunityWriteResult`：精确字段集按 `Draft §D.1/§C.2`：`{id, revision, archiveState, stage, paused, status, allowedNextStages, adminRollbackStages, opportunityId, tenderId?, ownerId?, ownerName?, accountId?, accountMatch?, creditCodeMissing?}`（不增不改字段名；缺失字段不崩不造）。
   - `ProjectSource` **不在此文件**（在 `apps/desktop/shared/bid-project/project-store.ts`，见第 5 项）。
2. `packages/connectors/src/tender-radar/client.ts`：新增方法（路径/方法/query/body 逐条按 §3.2）：
   - `listOpportunities(query, options?)`、`getOpportunity(id, options?)`、`getOpportunityTimeline(id, options?)`；
   - `updateOpportunityStage(id, body: { stage: Stage; paused?: boolean; note?: string }, options: TenderRadarWriteOptions & { ifMatch: string; idempotencyKey: string })`（**`PUT /v1/opportunities/:id/stage`，不是 PATCH**）；
   - `archiveOpportunity(id, body: { reason: 'manual_abandoned' }, options: { ifMatch; idempotencyKey })`；
   - **不实现** `unarchiveOpportunity` 的渲染层调用/写方法导出给 UI（P2 桌面不做恢复入口；可在 client 类型中不导出或明确不接 UI；负向断言见 §5.2）；
   - `listAccounts(query: { q?: string; limit?: number; cursor?: string })`、`getAccount(id)`；
   - `listAccountContacts(accountId, options?)`、`createAccountContact(accountId, input: ContactWriteInput, options: { ifMatch; idempotencyKey })`、`updateContact(contactId, input: Partial<ContactWriteInput>, options: { ifMatch; idempotencyKey })`；
   - 写方法都必须接受传入的 `ifMatch`/`idempotencyKey` 并**不得再自动生成新 key**（P1 §5.5#6 同一约束）；旧 `/v1/tenders/*` 方法全部保持不变。
3. `packages/connectors/src/tender-radar/normalize.ts`：
   - 新增 `normalizeOpportunity`/`normalizeOpportunityList`（含 `accountId` 可空 `null` 与缺失区分保留、`accountMatch`/`creditCodeMissing`（兼容 `credit_code_missing`）、`allowedNextStages`/`adminRollbackStages` 只保留 6 值内项、`paused` boolean 非 boolean 丢弃、`stage` 仅 6 值否则丢弃字段（显示层按旧 status 推导，§3.5）、`revision`/`updatedAt`/`archiveState` 等原有解析风格、**不解析/不暴露未知私有字段**）。
   - 新增 `normalizeAccount`/`normalizeAccountList`（`credit_code` 与 `creditCode` 兼容归一、`aliases` 只保留字符串、`pendingDuplicate` 仅 true 保留、不显示 `pendingDuplicate:false` 标签）；`normalizeAccountList` 关联机会字段保留。
   - 新增 `normalizeContact`/`normalizeContactList`（字段原样脱敏后展示，桌面不再二次脱敏/拼装；**不打印/不把联系方式值写入错误消息**）；`normalizeContactWriteResult`。
   - 时间线：`normalizeTimelineItem` 保留所有新 kind 与 `payload`（现逻辑已保留未知 kind 只要 `kind`+`title` 存在；若平台某新事件无 `title` 需降级生成通用标题 `其他动态` 而非丢弃——实现需确认新事件 `title` 必填并按 `Draft §B.3#8` 兜底）；新增辅助 `normalizeStageChangedPayload` 等不丢字段（`rollback` 仅 true 保留）。
   - 机会列表/详情顶层数组防御：解析健壮性同 news（若收到数组按 items 容错，`hasMore:false`），不据此做能力判定。
4. `packages/connectors/src/tender-radar/mock.ts`：P2 CRM fixtures：`crm:true/false` 与 `newsPaging` 组合；机会列表 `scope=active|archived|all`、`stage` 6 值筛、分页 `{items, page:{hasMore,cursor}}`、排序 `updated_at DESC, id DESC`；机会详情含 `allowedNextStages`/`adminRollbackStages`（普通用户 `[]`、管理员非空）、`accountId` null/非空、`accountMatch` 三值、`creditCodeMissing`、`paused`（仅 following true）；写接口成功回包全字段；409 `REVISION_CONFLICT`（P2 current 6 键）、409 `STAGE_TRANSITION_INVALID`（带 `allowedNextStages`）、422 `PAUSED_REQUIRES_FOLLOWING`、409 `TENDER_ARCHIVED`（带 P2 current）、428 `PRECONDITION_REQUIRED`；归档原因 `manual_abandoned/admin/deadline_passed/manual`；客户列表/详情只读（`pendingDuplicate`、`exact_credit/exact_name/created`、信用代码缺失、多别名）；联系人列表（空/多条/含脱敏字段）、写成功回包；时间线顶层数组含旧四类 + `stage_changed`(rollback true/false) + `opportunity_archived`(三原因+manual) + `opportunity_unarchived` + `account_linked` + 未知 kind；`GET /v1/accounts/:id/contacts` 与 `/v1/opportunities/:id/contacts`（后者 404 fixture，断言桌面不调用）；无平台计数 / 有平台计数两组机会列表（漏斗摘要显示/隐藏）。

**Electron 主进程**

5. `apps/desktop/shared/bid-project/project-store.ts`：`ProjectSource` additive `opportunityId?: string`；`normalizeSource` 保留（非空 trim 字符串，缺省/空/非字符串丢弃，旧项目不重写不编造）；`project-store` 其他字段/写入路径不变；判重仍只看 `targetTenderId`。
6. `apps/desktop/electron/main/chat-session-titles.ts`：`sourceTag` round-trip 保留 `opportunityId`（与 `accountId/snapshot` 同样白名单保留；不参与 tag 文本）。
7. `apps/desktop/electron/main/bid-import.ts` / `tender-handoff.ts` / `ipc.ts`：
   - `bidImportTender`/`bidImportLookup`/`bidImportLookupBatch` 语义不变（唯一判重键 `targetTenderId`、账号归属 `source.accountId`、`snapshot`、旧 local 认领、打开已有项目零网络全部按 P1 §8）。
   - 从机会详情导入：请求可携带平台已提供的 `opportunityId`（写进 `source.opportunityId`）；`targetTenderId` 必须是真实公告 id（多公告机会必须由用户在 UI 选定一条公告；**禁止**合成/复用 opportunity id 作 targetTenderId）——`bid-import` 入口只接受 `targetTenderId` 与可选 `opportunityId`，若传入 `targetTenderId === opportunityId` 或被判定非公告（不含对应 tender）由 UI 前置阻断（请求 0），主进程仍按既有 `GET /v1/tenders/:id` 核实步骤（P1 流程不变）；`snapshot` 仍只从公告核实响应构造，不存阶段/归档。
   - 判重命中（当前账号已有同 `targetTenderId` 项目）走 P1 冲突/打开已有逻辑，不自动新建/覆盖；已存在旧项目无 `opportunityId` 时不因新导入改写/补写（判重命中只打开已有）。
   - 机会转派/客户归并不改已有标书项目的 `source.accountId`（桌面不新增转派/归并入口）。
8. `apps/desktop/electron/main/external-service-registration.ts`：
   - rendererAction 白名单/`exactKeys`/header 校验按 §3.6 表格实现（`opportunity.stage`、`opportunity.archive`、`account.contact.create`、`contact.update`）；**不**注册 `unarchive`/账户写/别名写/admin 路径。
   - 公共错误信封/冲突 helper 调用 §1.2；写请求自动重试 0 次；主进程不得用缓存 revision 替换 `If-Match`，不得对 P2 新写做本地目录 404/409/428 预检拦截（BLOCK 8 原则）。
   - 工具通道：P2 默认不新增模型工具/不放宽工具权限；`news.list` 保持无参；如实现给模型新增机会**只读**工具，须走 P1 工具通道规则（只读、不新增写能力、不绕过权限/身份）；P2 最小范围=不加新工具。
9. `apps/desktop/electron/main/external-service.ts`：§1.2（`opportunityCurrent`/`allowedNextStages` 透传、读 403 分支覆盖 `/v1/opportunities*`、`/v1/accounts*`、`/v1/contacts*`）；不新增表/缓存；非同步 GET 时间线/机会详情/客户/联系人走传输层单层重试；不把 304 当空数据。
10. `apps/desktop/electron/main/radar-lifecycle-service.ts`（或 `applyConflictCurrent` 所在模块）：§1.2 `applyOpportunityConflictCurrent`；机会写成功回填时复用现有 `upsert`/广播：更新 `radar_tender.payload_json` additive `opportunityId/stage/paused` + `revision` + 归档字段（`回包未带 archiveReason/archivedAt 时保持本地已知，不编造`），`detail_revision=NULL`（P1 §5.2/BLOCK 1），广播 `radar-cache-changed`；多公告同 revision 镜像由平台完成，桌面不为 P2 新增同步桶/游标。
11. `apps/desktop/electron/main/radar-lifecycle-db.ts`：**不改表结构/schema 版本**（无 CRM 表/列）；`payload_json` 透传 additive 字段；不新增 CRM 本地 SQLite/离线读。
12. `apps/desktop/electron/main/radar-capability-probe.ts`：仅使用 §1.1 已加的 `crmEnabled`（PR-1 已加；PR-2 不重复改接口；如 PR-1 未加则 PR-2 补齐并回报——按 §0.1 属 PR-1）。
13. `apps/desktop/electron/main/tender-radar-personal-store.ts`：**不改**账号桶 schema（newsRead 已在 PR-1）；不新增 CRM 存储；不碰本机密封联系人（`local-contact-card`/`personal.contact.delete` 既有逻辑保留，不自动上传/不合并）。

**渲染层（tender-radar surface）**

14. `apps/desktop/agents/tender-radar/surface/index.tsx`：
    - P2 二级导航（`招标雷达` surface 内、跑马灯下方；不改壳层顶栏/左栏/会话模型）：`crmEnabled` 时显示 `机会`（默认）、`公告`（P1 列表保留）、`客户`；`crm !== true` 时**整块 P2 CRM 导航/页面/请求都不出现**（保留 P1 公告列表与旧状态 UI，默认仍 P1 列表，不显示空壳页）；`capability_unknown` 同 `crm !== true`；`/v1/me` 已确认 `crm:true` 才切默认 `机会`；切账号重新按新账号快照决定导航/默认页，清空机会/客户/联系人/时间线/漏斗/详情状态和进行中 epoch（N-A 模式）。
    - 机会/客户/联系人/时间线读取状态机（加载/成功空/失败/离线，区分未加载/空/失败）；写流程状态（`pendingWrite` 打开模态捕获 `expectedRevision`/`expectedArchiveState`/预生成 `idempotencyKey`；`WriteGate` 只包请求函数；单飞；不自动重放；成功后按统一回包一次回填并关闭模态；失败保留输入/草稿）。
    - 机会详情打开时并发/顺序读取：`GET /v1/opportunities/:id`（详情，不内嵌 timeline）、`GET /v1/opportunities/:id/timeline`、关联客户/联系人（仅 `accountId` 非空才调 `GET /v1/accounts/:id/contacts`；`accountId=null` 时不调联系人接口）、本地标书项目查判重（`bidImportLookup`/`bidImportLookupBatch` 本地，零雷达网络）；归档机会仍可读详情/时间线/联系人（只读）。
    - 机会详情打开且无缓存时显示加载；详情失败保留已显示内容 + `机会读取失败：{原因}` + `重试`/`关闭`；离线且无本次会话数据 `当前离线，暂时无法读取平台数据` + `重试`（不显示空态、不落盘假缓存）；所有写按钮离线 disabled + title `当前离线，联网后才能提交`（请求路径 gate/前置检查拦截，请求 0）。
    - 不把平台计数自算：漏斗摘要仅当列表响应含平台计数时显示（§3.5），无计数隐藏不占位。
15. `apps/desktop/agents/tender-radar/surface/components/radar-list.tsx`：保留 P1 `RadarList` 公告列表/搜索/归档分段/已移除计数条/已导入打开/本机手动商机行为不变；新增 additive：公告行若带 `opportunityId/stage/paused`（来自 P1 缓存/capsule additive 字段）显示阶段小徽标 + `following && paused` 附 `已暂停` 标记，点击机会徽标/跳转进机会详情（只读；不把机会层阶段/客户逻辑塞进公告缓存行、不改变公告筛选/搜索/分页）；P1 缓存公告行 `archiveState` 是机会镜像（`Draft §D.1`）。
16. **新增** `apps/desktop/agents/tender-radar/surface/components/radar-opportunities.tsx`：机会工作台（列表 + 筛选 + 归档分段 + 分页 + 平台计数漏斗摘要）。列：阶段徽标（`following+paused` 附 `已暂停`）、机会标题、客户名或 `未关联客户`、关联公告数（仅平台提供才显示，不编造 0）、负责人/认领（P1 显示名 fallback，不渲染短 userId）、更新时间（与排序一致 `updated_at DESC, id DESC`）。筛选：阶段 `全部/线索/跟进/投标中/已投标/已中标/未中标`（6 值，无 paused）、客户、关键词（如平台契约提供对应查询参数；**draft4 未冻结机会搜索参数 → P2 不发未定义 query，UI 不显示关键词输入框**，以 §5 确认项为准；若终稿有 `q` 再按终稿加）、仅我负责/全部（仅平台支持对应参数时；否则不显示，按 §5）；归档独立分段 `活跃/已归档`（`scope=active|archived`）。排序 `updated_at DESC, id DESC`；cursor opaque；翻页重复按 `opportunityId` 去重；漏行下次刷新修正；`加载更多`；不编造总数；顶部阶段漏斗摘要条**仅平台提供计数时**显示并标 `平台统计`（可点击按阶段筛选），否则整块隐藏不占位。空态 `还没有机会` + 小字 `机会来自平台同步；可在「公告」查看公告，或手动录入本机商机。` + `查看公告`/`刷新`；加载失败 `机会读取失败：{原因}`（保留已加载内容）+ `重试`/`关闭`；离线无数据 `当前离线，暂时无法读取平台数据` + `重试`。
17. **新增** `apps/desktop/agents/tender-radar/surface/components/radar-opportunity-detail.tsx`：机会详情骨架按 `Draft §B.3` 9 个区块顺序，**无报价/平台投标文件/投标记录区块、无占位**：
    - ① 头部：标题；客户名（可点进客户详情；`accountId=null` 显示 `未关联客户`，不可点）；阶段 pill（`following+paused` 附 `已暂停`，不是阶段值）；`已归档` 徽标（若有）；负责人/认领（`ownerName` 优先，否则 `已认领（其他成员）`，不渲染短 userId）；更新时间；`刷新`。客户匹配提示：`accountMatch=exact_credit` → `客户按统一社会信用代码精确匹配`；`exact_name` → 固定 `客户信息由平台按名称精确匹配建立，待管理员核实/可归并`；`created` → `客户由平台按名称新建，待管理员核实/可归并`；`creditCodeMissing=true` 追加 `统一社会信用代码缺失` 小标记；`accountMatch=null` 不显示匹配提示。
    - ② 归档固定横幅（仅 `archiveState==='archived'`，流内固定位置）：复用 P1 `ARCHIVED_BANNER_NOTE` 原文与样式（`仍可查看详情、原文、附件与时间线；可回填中标结果、追加批注、提交反馈和导出；不能认领、推进状态或生成新详评。`，不私改「状态」二字）；归档原因映射 `manual_abandoned→主动放弃`、`admin→管理员归档`、`deadline_passed→截止已过（自动归档）`、P1 `manual→管理员归档`；未认领归档（`claimedBy` 空 + 归档）+ 结果回填前固定提示 `只有认领人或管理员（可代管理）可以回填这条商机的中标/未中标结果。`（仅 `claimedBy` 为空 + 归档态，不依赖当前账号角色/ID）。
    - ③ 阶段卡：当前阶段中文标签 + `已暂停` 标记（仅 `following && paused===true`）；目标阶段按钮只渲染 `allowedNextStages`（**只照服务端**；普通/归档时为服务端给的值/空数组）；`adminRollbackStages` 非空时单列分组 `管理员回退`（普通用户空数组不显示）；不硬编码迁移表/不自算谁能回退；归档态非结果阶段入口不可用并显示 `已归档 · 仅可回填中标/未中标结果`；`lost` 只表示未中标，`放弃` 走 `放弃并归档`（不提供 `lost` 冒充放弃）；不提供暂停/恢复独立写按钮（P2 不发送 `paused` 字段，仅标记服务端 `paused`）；点击正常目标/管理员回退/结果回填/放弃归档均走 `ConfirmModal`，文案按 `Draft §B.3#3` 文案表逐字实现（`更新机会阶段`/`管理员回退阶段`/`回填中标结果`/`更新跟进状态`/`放弃并归档`；管理员回退正文注明记录审计并在时间线标记管理员回退；`确认更新`/`确认回退`/`确认回填`/`确认归档`）；写请求细节 §3.6。
    - ④ 结果回填区：`回填中标结果/未中标结果` 与阶段按钮选 `won`/`lost` 触发同一确认；`note` textarea `结果说明（选填，≤4000 字）`（不设会按 UTF-16 截断的原生 4000 限制）；提交前 trim 后按 Unicode 码点 ≤4000 本地预检，超限阻断请求 0 显示 `结果说明不能超过 4000 字`；服务端 400 兜底；新端点 body 放 `note`；归档态仅 `won/lost` 可提交（由 `allowedNextStages` 体现），其余入口禁用/不渲染；P2 不显示投标记录/平台投标文件区块也不占位。
    - ⑤ 关联公告区（N 条）：每条卡片标题、采购人原始字符串（`原始采购人保留在公告中，客户归并由平台完成` 提示）、截止、`contentVersion`、公告可见/移除状态（来自 P1 facade/removed 机制，不把机会层归档状态伪装成公告层）；点击打开 P1 公告详情（沿用既有 `RadarDetail`，不复制公告原文/附件/详评）；多公告显示说明 `多条公告由平台归并到同一机会`（只读，不做合并/拆分 UI）；同时显示 `客户：{account 显示名}` 与公告卡内 `采购人：{原始 buyer}`（两者可能不同）。
    - ⑥ 联系人区：`accountId=null` → 固定 `该机会尚未关联客户，暂不能添加联系人`，**不显示添加入口**，不调用联系人接口；已关联客户 → 读 `GET /v1/accounts/:id/contacts`（`opportunity` 详情可带联系人摘要但写只走 account 维度；**不存在 `/v1/opportunities/:id/contacts`**），按服务端顺序（`created_at ASC, id ASC`）展示平台返回字段（`name` 必填 + `title/phone/email/wechat/is_primary/note` 可空，按平台权限/脱敏原样展示，不二次脱敏/拼装，不在日志/错误文案打印联系方式值）；空态 `还没有联系人` + `添加联系人`；新增/编辑打开 `ConfirmModal`/surface 内表单（§3.6）；归档机会默认只展示只读（是否可写按平台返回/服务端裁决，桌面不按角色推断）；**本地密封联系人隔离**：既有本机联系人（`local-contact-card`）不自动上传、不与平台联系人合并；仍有本机联系人时折叠显示在 `本机联系人（仅本机）` 区块（保留现有删除本机联系人流程），文案 `本机联系人不会自动同步到平台客户；需要共享请在平台联系人中重新录入`，无一键上传。
    - ⑦ 标书项目区：按 `source.targetTenderId` 与 additive `source.opportunityId` 查当前账号项目（沿用 P1 账号归属与判重；**本地查询零雷达网络**），找不到显示未导入；`已导入标书 · 打开`（零雷达网络 `openAgentSession`，不作为新请求）、`导入到标书写作`；多公告机会必须先选具体公告（`targetTenderId` 始终真实公告 id，绝不合成 opportunity id；平台返回唯一 primary 时也显示公告标题供确认）；导入走 P1 `bidImportTender` 流程不变（`targetTenderId` 判重、`snapshot` 来自 `GET /v1/tenders/:id`、旧 local 认领、账号归属）；已有同 `targetTenderId` 项目走 P1 打开已有/冲突，不自动新建/覆盖；不做平台投标文件区块/上传/占位；不自动上传本地标书文件。
    - ⑧ 活动时间线区：消费独立端点 `GET /v1/opportunities/:id/timeline`（顶层数组，P2 不分页，不读详情内嵌 `timeline[]`）；事件形状 `{id, kind, occurredAt, title, detail?, actor?, payload?}`（不是 `{at, actor:{id,name}}`），排序按服务端 `occurredAt DESC, id DESC`（不本地重排）；事件 `id` 原样作 key；空态 `还没有活动记录`（仅成功空数组）；失败常驻 `时间线读取失败：{原因}` + `重试`（保留已知内容，不冒充空）；404 按不可见处理（`这条商机已下线或不再可见`/不可见文案，不冒充网络错误）；归档机会 200 可读。渲染复用 P1 并补新事件（§3.5）。
    - ⑨ P1 能力跳转：指向关联公告详情的入口看 `团队详评/批注/原文/附件/历史 L3/相似案例`（机会详情不新建第二套批注/附件存储）。
18. **新增** `apps/desktop/agents/tender-radar/surface/components/radar-accounts.tsx`：客户列表/详情（**只读**，无新建/编辑/合并/疑似重复确认按钮/表单）：
    - 列表 `GET /v1/accounts`：显示名、统一社会信用代码（平台给才显示，缺失不显示 `未知`）、别名数、关联机会数（平台字段/详情内页）、`疑似重复 · 待管理员确认` 只读标签（仅平台返回疑似重复标记时；title `由管理员在平台确认后再合并`；无动作按钮）、`accountMatch`/`creditCodeMissing` 按 §3.5 映射；排序 `updated_at DESC, id DESC`；搜索走平台 `q`；服务端分页 `加载更多`；不编造总数；空态 `还没有客户` + 小字 `客户由平台按公告采购人归并生成；疑似重复由管理员确认。` + `刷新`；加载失败 `客户读取失败：{原因}`（保留已加载内容）+ `重试`/`关闭`；离线无数据 `当前离线，暂时无法读取平台数据` + `重试`。
    - 详情 `GET /v1/accounts/:id`：头部显示名 + `疑似重复 · 待管理员确认` 只读标签 + 信用代码缺失标记 + `accountMatch` 提示（`exact_name` 固定 `客户信息由平台按名称精确匹配建立，待管理员核实/可归并`、`created` 类似、`exact_credit` 已按信用代码匹配）；基本信息：规范化全称、统一社会信用代码、可逆别名只读列表、关联机会列表（点击进机会详情）、关联联系人（该客户下可读写，复用联系人组件/接口 `GET/POST /v1/accounts/:id/contacts`、`PATCH /v1/contacts/:id`）；原始采购人说明 `公告中的原始采购人名称保留在公告层，不因客户归并而改写。`；**不做客户级时间线聚合**（不拉机会时间线拼客户时间线，点击关联机会进对应机会详情；P3 才做全局/客户时间线）；成功且无关联机会空态 `这个客户还没有关联机会`（仅成功空态）；详情加载失败 `客户读取失败：{原因}`（保留已显示内容）+ 重试/关闭。
19. `apps/desktop/agents/tender-radar/surface/components/radar-detail.tsx`：P1 公告详情全部保留（原文/团队详评/批注/附件/时间线/相似案例/导入标书/归档只读矩阵）；时间线渲染 additive 兼容 `stage_changed`/`opportunity_archived`/`opportunity_unarchived`/`account_linked` 与 payload（回退徽标、归档原因中文映射、`account_linked` 按 `accountMatch` 显示匹配说明、不展示技术 code 原文）；未知 kind 兜底显示（actor + 时间 + 通用「其他动态」文案，不丢弃、不让整条时间线渲染失败）；不新建第二套批注/附件；归档文案与 P1 一致。
20. `apps/desktop/agents/tender-radar/surface/components/radar-forms.tsx`：扩展 `ConfirmModal` 承载阶段变更/结果回填/放弃归档/联系人新增/编辑（复用 P1 骨架、校验、焦点返回/遮罩/Esc 可关/×；不新建原生弹窗）；复用 P1 `WriteGate`；联系人表单字段 `name`（必填非空 trim，≤200 字符上限由本地宽松校验/服务端兜底，不设会截断的原生长度限制）与可选 `title/phone/email/wechat/is_primary/note`；不在错误文案/日志打印联系方式值。
21. `apps/desktop/agents/tender-radar/surface/model.ts`：
    - `Stage` 6 值/中文标签（`线索/跟进/投标中/已投标/已中标/未中标`）/阶段筛选顺序（`全部` + 6 值；**无 `已暂停` 筛选项**）；`STAGE_FILTER_LABELS`；旧 `status/followUpStatus → stage` 反向映射（`new→lead`、`following→following`、`paused→following+paused=true`、`won→won`、`lost→lost`）仅用于缺 `stage` 的响应显示（单一阶段标签 + tooltip `旧状态字段：已暂停，按阶段规则显示为跟进`，不并列第二套状态控件）；`STATUS_FILTER_LABELS`/`FilterStatus` 仅 legacy 路径继续使用（`paused` 只在旧控件出现；P2 阶段 UI 不出现 paused 阶段/筛选/下拉）；
    - `accountMatchCopy(accountMatch, creditCodeMissing)`、`archiveReasonLabel`（§1.5）、`ownerDisplay(ownerName/claimedBy)`（不渲染短 userId）、`opportunityTitle`、`opportunityEmptyCopy`、`timelineKindLabel`/`timelineEventDetail(event)`（新事件四类 + 旧类 + 未知兜底）、`writeConfirmCopy` 扩展（阶段/回退/归档/联系人；不私改 P1 已有的 `status` 文案结构）、`funnelCountsFrom(response)`（仅平台计数才返回，字段名见 §5 确认项，缺失返回 undefined → 隐藏摘要）。
22. `apps/desktop/agents/tender-radar/surface/api-client.ts`：§1.2 新码/`opportunityCurrent`/`allowedNextStages` 透传 + `CODE_COPY`/`describeFailure`；§1.3 action 路由表追加；新方法封装（不绕过 `request()`）；读 403/401 语义沿用 P1；错误卡复用 `shared/feedback`。
23. `apps/desktop/agents/tender-radar/surface/components/use-bid-import.ts` / `surface/bid-import.ts`：机会详情导入入口复用（多公告先选公告；`targetTenderId` 真实公告 id；不改变 P1 主进程提交点/零网络打开/账号归属规则）。
24. `apps/desktop/agents/tender-radar/surface/radar.css`：机会/客户/联系人/时间线/漏斗摘要样式，只用现有/`--fb-*`/`--bw-*` 令牌，不硬编码浅色值。
25. `apps/desktop/agents/tender-radar/surface/personal-store.ts`：不改本机联系人逻辑（保持既有本机密封联系人不与平台联系人合并）；不新增 CRM 存储。
26. `apps/desktop/agents/tender-radar/security/roles.yaml` / `agent/tools.yaml` / `capabilities.ts`：P2 默认不改（不加工具/不放宽权限）；若实现新增只读机会工具，按 P1 §5.7 工具读通道且不新增写能力（范围外，建议不做）。
27. **不改**：`tender-radar-personal-store.ts` 账号桶 schema（PR-1 已定）；`radar-lifecycle-db.ts` 表结构；P1 既有设计文档；`Draft`。

**测试（新增）**：`packages/connectors/test/tender-radar-p2-crm-contract.test.ts`、`apps/desktop/test/radar-p2-crm-main.test.ts`、`apps/desktop/test/radar-p2-crm-ui.test.tsx`、`apps/desktop/test/radar-p2-crm-project-import.test.tsx`（矩阵见 §5.2）。

### 3.2 对外契约（严格对齐 `Draft §E.3/§D.1` 与 draft4；不自创字段）

**机会**

| 端点 | 方法/路径 | query/body（精确键） | 必填头 | 成功回包（消费字段） | 错误 |
|---|---|---|---|---|---|
| 机会列表 | `GET /v1/opportunities` | query：`scope?=active|archived|all`（桌面按分段发 `active`/`archived`，不发其它值）；`stage?` 6 值之一（`全部` 不传）；`from?`/`to?` `YYYY-MM-DD` 半开（P2 UI 无日期选择器，不发送；契约类型保留）；`limit?` 桌面固定 20；`cursor?` opaque（上页 `page.cursor`） | 无 | 信封见 §5 确认项 #1（本规格实现按 `{items: Opportunity[], page:{hasMore, cursor?}}`，与 news 同形状；以终稿为准）；每条消费字段见 §3.1#1；排序 `updated_at DESC, id DESC`；**不**显示/编造 `total`；翻页重复按 `opportunityId` 去重、漏行下次刷新修正 | 400 `VALIDATION_ERROR`；401；403 读分支；429；5xx |
| 机会详情 | `GET /v1/opportunities/:id` | 无 query | 无 | 顶层对象：字段同列表 + `allowedNextStages[]`/`adminRollbackStages[]`/`revision`；**不内嵌 `timeline[]`**；`accountId` 可空；缺失字段不显示假值 | 401；403 读分支；404 `NOT_FOUND`（不可见/不存在，不冒充网络错）；429/5xx |
| 机会时间线 | `GET /v1/opportunities/:id/timeline` | 无 query（P2 不分页） | 无 | **顶层数组**：事件 `{id, kind, occurredAt, title, detail?, actor?, payload?}`；排序 `occurredAt DESC, id DESC`（服务端）；关联 tender 事件 ∪ 机会级事件；归档机会 200 可读 | 401；403 读分支；404 `NOT_FOUND`（按不可见处理）；429/5xx |
| 更改阶段/结果回填 | `PUT /v1/opportunities/:id/stage`（**不是 PATCH**） | body `exactKeys(['stage','paused','note'])`：`stage` 必填 ∈ 6 值；`note?` string（trim 后 Unicode 码点 ≤4000；超限本地阻断请求 0）；`paused?` boolean（P2 UI 不发送；若发送仅允许 `stage==='following'` 且 boolean，否则本地拒绝 `INVALID_ARGS`，不伪造 422） | `If-Match: W/"<expectedRevision>"`；`Idempotency-Key`（1..128）**都强制** | 统一写回包 `{id, revision, archiveState, stage, paused, status, allowedNextStages, adminRollbackStages, opportunityId, tenderId?, ownerId?, ownerName?, accountId?, accountMatch?, creditCodeMissing?}`；消费更新机会列表/详情与 `allowedNextStages`/`adminRollbackStages`、同步 P1 公告缓存 additive/revision、`detail_revision=NULL`；**不二次 GET**；缺失字段不崩；回包未带 `archiveReason/archivedAt` 时保持本地已知或详情刷新获取，不编造 | 401/403/404；428 `PRECONDITION_REQUIRED`；409 `TENDER_DELETED`；409 `TENDER_ARCHIVED`；409 `REVISION_CONFLICT`；409 `STAGE_TRANSITION_INVALID`（带 `allowedNextStages[]`）；422 `PAUSED_REQUIRES_FOLLOWING`；400 `VALIDATION_ERROR`；409 `IDEMPOTENCY_CONFLICT`；429/5xx |
| 放弃并归档 | `POST /v1/opportunities/:id/archive` | body `exactKeys(['reason'])`；桌面只发 `{reason:'manual_abandoned'}`（`admin`/`deadline_passed` 由平台/管理台/sweep 产生，桌面不发送） | `If-Match` + `Idempotency-Key` 强制 | 同上统一写回包 | 同阶段写（`REVISION_CONFLICT`/`TENDER_ARCHIVED`/`TENDER_DELETED`/403/428/422 等按契约优先级） |
| 恢复归档（不接） | `POST /v1/opportunities/:id/unarchive` | 平台有端点和 body `{reason?}`，**P2 桌面不做恢复入口**（归 P3/管理台）；不注册 rendererAction、不显示按钮 | — | — | — |

**客户（只读）**

| 端点 | 查询 | 消费字段 | 错误/约束 |
|---|---|---|---|
| `GET /v1/accounts` | `q?`（平台搜索）、`limit?`（固定 20）、`cursor?`；排序 `updated_at DESC, id DESC` | 信封同 §5 #1（`{items, page}` 暂定）；`id/name/normalized_name?/credit_code?/aliases[]/pendingDuplicate?/accountMatch?/creditCodeMissing?/revision/updated_at`（别名 `credit_code_missing` 归一） | 无新建/编辑/合并/疑似重复确认 UI；分页加载更多；不编造总数；400/401/403/429/5xx |
| `GET /v1/accounts/:id` | 无 | 同上 + 关联机会列表（字段名 §5 #3）+ 该客户联系人（可另走 contacts 端点） | 404 不可见/不存在；**不做客户级时间线聚合** |

**联系人（挂 account，P2 读写=新增/编辑）**

| 端点 | body（精确键） | 必填头 | 回包 | 约束/错误 |
|---|---|---|---|---|
| `GET /v1/accounts/:id/contacts` | 无（P2 不发分页参数；若终稿要求，按终稿，§5 #3） | 无 | 列表（信封 §5 #3；顺序 `created_at ASC, id ASC` 服务端）；条目 `name` 必填 + `title/phone/email/wechat/is_primary/note` 可选 + `id/revision` | **不存在 `/v1/opportunities/:id/contacts`**（桌面不得调用；负向断言）；`accountId=null` 不调用 |
| `POST /v1/accounts/:id/contacts` | `exactKeys(['name','title','phone','email','wechat','is_primary','note'])`；`name` 必填非空；`is_primary` boolean；其余 string | `If-Match: W/"<captured>"` + `Idempotency-Key` 强制（**捕获哪一实体 revision：暂按打开模态时 `account.revision`；以平台终稿为准，§5 #4**） | `{id, revision, name, ...实体字段, updatedAt}` 一次回填、保持服务端顺序 | 401/403/404/409/422/428/400；`400 VALIDATION_ERROR`；409 冲突卡保留表单；不打印联系方式到错误/日志；不二次脱敏/拼装 |
| `PATCH /v1/contacts/:id` | `exactKeys(['name','title','phone','email','wechat','is_primary','note'])` 子集（至少 1 键；未传键不改）；类型校验同上 | `If-Match: W/"<contact.revision captured at modal open>"` + `Idempotency-Key` 强制 | 同上 | 同上；归档机会默认仅只读展示，是否可写按平台返回/服务端裁决（不自算角色） |
| 联系人删除 | **P2 不做**（draft4 未冻结删除端点；不显示删除按钮，不注册 action） | — | — | 后续按平台终稿再定 |

**标书项目 additive**

- `project.json.source`（`ProjectSource`）：`kind/targetTenderId/importedAt/accountId/snapshot` 全部不变，additive `opportunityId?: string`；`normalizeSource`/`sourceTag` round-trip 保留；旧项目无该字段按缺失处理、不重写、不编造；判重仍只看 `targetTenderId`；打开已有项目零雷达网络；`snapshot` 不存阶段/归档动态状态；从机会详情导入时 `targetTenderId` 始终真实公告 id（多公告必须先选具体公告）。

### 3.3 能力位门控 `crm` 与 legacy 降级（`Draft §B.2/§D.2#10`）

| 状态 | `crmEnabled` | 导航/页面 | 请求 | 旧 P1 行为 |
|---|---|---|---|---|
| `/v1/me.capabilities.crm === true` 且账号 `confirmed` | true | 显示二级导航 `机会`（默认）/`公告`/`客户`；机会详情/客户详情/联系人/时间线/漏斗摘要 | 允许 §3.2 全部读；写入口按 §3.6 | `公告` 页保留 P1 列表/搜索/归档分段/已移除/已导入打开/旧状态？——**`crm:true` 时公告行显示阶段徽标（若带 `stage`）**，公告列表的旧状态筛选在 P2 仍按 P1 口径保留（P1 列表属公告事实流） |
| `crm !== true`（false/字段缺失/legacy 无 capabilities） | false | **整块 P2 CRM 导航与页面都不出现**：无 `机会`/`客户` 入口、无空壳页、无占位；默认仍是 P1 `招标雷达` 公告列表与旧状态 UI（含旧 `paused` 状态控件，区域说明可标 `旧平台状态`） | **P2 接口 0 次**：不调 `/v1/opportunities*`、`/v1/accounts*`、`/v1/contacts*`；不发 P2 写 action；`news` 部分仍按 §2.3 自身能力位 | P1 公告列表/详情/同步/缓存/手动商机/导入标书/旧状态写 `/v1/tenders/:id/status` 全部不变；归档原因 P1 `manual` 映射 `管理员归档` 不变 |
| `capability_unknown` | false | 同 `crm !== true`（不显示 P2 导航；等待快照，不判 legacy） | 0 次 P2 请求 | P1 路径按 P1 能力门控 |
| `unconfirmed` | false | 不显示 P2 导航/不加载数据；固定 `正在确认账号…` | 0 次 P2/账号桶请求 | P1 规则 |
| 服务端 `crm:true` 但个别机会缺 `stage`（过渡响应） | true | 按 `Draft §C.1` 反向映射显示单一阶段标签（`paused` 旧值→`following` + `已暂停` 标记 + tooltip `旧状态字段：已暂停，按阶段规则显示为跟进`），不并列第二个状态控件；写仍只发 P2 阶段接口，不回写旧字段；收到含 `stage` 响应自然覆盖 | 同 `crm:true` | 不把旧控件伪装成 P2 阶段 |

### 3.4 数据结构与存储边界（无 CRM 本地 SQLite/离线读）

- **不新增 CRM 本地 SQLite/文件缓存/离线读**：不建 opportunity/account/contact 表、不写 `radar_tender` 以外文件、不做本地合并视图/前端归并重复客户；机会/客户/联系人/时间线在线取，离线 = 无本次会话内存数据时 `当前离线，暂时无法读取平台数据` + `重试`（不落盘假缓存、不显示空态）；写无离线队列/不排队/不自动补发。
- **公告层 P1 缓存保留**：`radar_tender.payload_json` 透传 additive `opportunityId/stage/paused`（不新增列/表/schema 版本）；`archiveState` 是 opportunity 镜像（单一真源）；`detail_revision` 完整性规则沿用 P1 §5.2/BLOCK 1；机会写回包/`applyOpportunityConflictCurrent` 更新缓存 additive + revision + 清 `detail_revision`；P1 delta 桶/游标/同步不动（多公告同 revision 镜像由平台完成，桌面不新增同步桶）。
- **@ 公告事实层**：公告 `buyer`/`purchaser` 原始字符串永久留在公告层，不因客户归并改写；`accountId` 只是引用可空；P2 不调用 `POST /v1/accounts`、`PATCH /v1/accounts/:id`、任何别名写、合并/疑似重复确认接口、`/api/v1/radar/admin/*`。
- **本机数据**：账号桶 schema 沿用 PR-1（`newsRead` 已加）；本机手动商机（`manual`，本机私有）不进入平台 Opportunity/Account/漏斗统计，共享仍走 P1 `share`/`POST /v1/opportunities`（P1 端点路径保留、桌面调用方式/白名单不变，`Draft §D.2#8`）；本机密封联系人保持纯本机，不自动上传/不合并（§3.5 联系人区）。
- **不把联系方式写入日志/错误文案/诊断**：平台联系人字段原样展示，日志/错误消息不得包含 `phone/email/wechat` 值（测试扫描 console/日志/错误卡文本不含样例手机号/邮箱）。

### 3.5 交互与文案（`Draft §B.3/§B.4/§C.1/C.2/C.3` 落到实现）

**导航与默认页**：P2 二级导航在 `tender-radar` surface 内、跑马灯下方（不改壳层）；`crmEnabled` 时默认进 `机会`；`公告` 切回完整 P1 列表；`客户` 进只读列表。切账号清空上一账号机会/客户/联系人/时间线/漏斗/详情/进行中请求 epoch；旧账号晚到响应丢弃（N-A）。`crm !== true` 无导航/无请求（§3.3）。

**机会工作台**：见 §3.1#16 全部字段/筛选/分段/分页/空态/错误/离线；列更新时间与排序字段一致；`following+paused=true` 附 `已暂停` 标记（不是阶段/筛选/下拉项）；阶段筛选 `全部/线索/跟进/投标中/已投标/已中标/未中标`（6 值）；归档分段 `scope=active|archived`；漏斗摘要条**只有平台返回计数时**显示并标 `平台统计`（可点击按阶段筛选），否则整块隐藏（不显示假数/占位/不前端用已加载页自算总数）；`加载更多` 服务端分页；翻页重复 `opportunityId` 去重；不编造总数。

**机会详情**：§3.1#17 的 9 区块顺序 + 文案逐条（头部/匹配提示/归档横幅+原因映射/未认领归档提示/阶段卡 `allowedNextStages`+`adminRollbackStages` 管理员回退分组/结果回填 note/关联公告/联系人/标书项目/内嵌时间线/P1 跳转）。确认模态文案表逐字按 `Draft §B.3#3`：

| 动作 | 标题 | 正文 | 主按钮 |
|---|---|---|---|
| 推进/更改阶段 | `更新机会阶段` | `把阶段改为「{阶段中文}」。阶段变更会同步平台商机状态；不新建分析、不改公告原文。` | `确认更新` |
| 管理员回退 | `管理员回退阶段` | `将把阶段回退为「{阶段中文}」，本次回退会记录审计，并在时间线标记为管理员回退。` | `确认回退` |
| 结果回填（won/lost） | 归档行沿用 P1 `回填中标结果`；活跃行沿用 P1 `更新跟进状态`（不私改全局文案） | 归档行沿用 P1 `把结果回填为「{已中标/未中标}」；归档商机只能回填中标或未中标结果，其它状态不可改。`；活跃行沿用 P1 `把跟进状态改为「{label}」，可附一条结果说明（≤4000 字）。不新建分析、不改商机其它内容。` + textarea `结果说明（选填，≤4000 字）` | `确认回填` / `确认更新` |
| 放弃并归档 | `放弃并归档` | `归档后仅支持回填中标/未中标结果、追加批注、提交反馈与导出；不能推进阶段、认领或生成新详评。` | `确认归档` |

**时间线事件渲染（`Draft §B.3#8`，复用 P1 `normalizeTimeline` + `model.ts`）**：

- 旧事件沿用 P1：`annotation`（`payload.deleted=true` 显示 `已删除` 且不显示编辑/删除入口）、`analysis`、`feedback`、`export`、`attachment`、`archived`/`restored`、`released`、`version`/`claim`/`job`/`followup`。
- `stage_changed`：payload `{from, to, pausedFrom, pausedTo, rollback, note?, tenderId}` → 显示阶段变化（`{from中文} → {to中文}`，`pausedFrom/To` 有变化时附 `已暂停` 标记）；`rollback===true` 加 `管理员回退` 徽标；`note` 有则显示。
- `opportunity_archived`：payload `{reason, previousStage, archiveStateBefore, archiveStateAfter, tenderId}` → 原因映射 `manual_abandoned→主动放弃`、`admin→管理员归档`、`deadline_passed→截止已过（自动归档）`、旧 `manual→管理员归档`（未知原因不打印 code）。
- `opportunity_unarchived`：payload `{previousReason, stage, tenderId}` → 显示恢复（`previousReason` 有则按原因映射）。
- `account_linked`：payload `{accountId, accountMatch, creditCodeMissing, previousAccountId?}` → 显示已关联客户 + 按 `accountMatch` 显示匹配说明（不展示技术 code 原文）。
- 旧 `/status` 写保持 P1 既有状态事件，不另发 `stage_changed`（桌面不双发；若服务端时间线同时出现两条按服务端为准，桌面不去重合并，不去破坏服务端顺序）。
- 未知 kind：不丢弃该事件、不得让整条时间线渲染失败，按 P1 兜底显示（actor + 时间 + 通用 `其他动态` 文案）；事件 `id` 原样 key、不本地重排；空态仅成功空数组 `还没有活动记录`；失败常驻 `时间线读取失败：{原因}` + `重试` 保留已知内容；404 不冒充网络错。

**客户列表/详情（只读）**：§3.1#18；`疑似重复` 只读标签无动作；`accountMatch` 固定文案：`exact_credit` → `客户按统一社会信用代码精确匹配`、`exact_name` → `客户信息由平台按名称精确匹配建立，待管理员核实/可归并`、`created` → `客户由平台按名称新建，待管理员核实/可归并`、`creditCodeMissing=true` → `统一社会信用代码缺失` 标记；`accountMatch=null` 不显示提示；信用代码缺失不显示 `未知`；空态 `还没有客户` + 小字 `客户由平台按公告采购人归并生成；疑似重复由管理员确认。`；详情无关联机会 `这个客户还没有关联机会`；原始采购人说明 `公告中的原始采购人名称保留在公告层，不因客户归并而改写。`；**不提供新建/编辑客户、编辑/删除别名、合并、疑似重复确认 UI/按钮/表单**；**不做客户级时间线聚合**。

**联系人区**：`accountId=null` 固定 `该机会尚未关联客户，暂不能添加联系人`，无添加入口，不调接口；已关联客户读 `GET /v1/accounts/:id/contacts`（服务端顺序 `created_at ASC, id ASC`）；显示字段原样（不二次脱敏/拼装），空态 `还没有联系人` + `添加联系人`；新增/编辑走 `ConfirmModal`/surface 内表单 + `POST /v1/accounts/:id/contacts` / `PATCH /v1/contacts/:id`，成功后按 `{id, revision, name, ...实体字段, updatedAt}` 一次回填并保持服务端顺序；失败保留输入；403/409/428 走 P1 复用卡片结构；归档机会默认不显示破坏性联系人操作（可写性由平台返回/服务端裁决，桌面不按角色推断）；本机联系人折叠区 `本机联系人（仅本机）` + 文案 `本机联系人不会自动同步到平台客户；需要共享请在平台联系人中重新录入`，保留现有删除本机联系人流程，无一键上传。

**错误/空态/反馈渠道（`Draft §C.3` + `P1 §9.2`）**：

- 唯一渠道 `shared/feedback` 四渠道：进行中 `StatusSlot`（固定槽位高度恒定不顶布局）；瞬时成功 `NoticeToast`（3–6s 可带一动作）；决策/确认/冲突/归档/错误/空态失败 `DecisionCard`/`ConfirmModal`（常驻到用户点明确按钮，不自动消失）；明细/诊断 `PayloadDialog`（不铺裸 JSON）。不新增第五渠道；不调用 `alert/confirm/showMessageBox`。
- 浅/深色可读：只用 `--fb-*`/`--bw-*` 语义令牌，不硬编码浅色值；实现验收两主题截图/对比度检查；同一句提示不跨两个渠道出现。
- **老错误常驻手动关闭**：所有失败/冲突/权限/归档拒绝卡带 `关闭`/`取消`/主动作；写失败保留输入与草稿，不顶掉正文/缓存/已加载列表。
- 三态证据规则：**缺失**（旧服务端/字段未提供）不写「没有」结论；**空**（平台成功返回空）才显示空态；**未加载/加载中/离线/失败**不显示空态结论；机会/客户/联系人/时间线分别区分未加载/成功空/读取失败。
- CRM 文案表（逐字按 `Draft §C.3` 表）：客户加载失败 `客户读取失败：{describeFailure 原因}` + `重试`/`关闭`；客户列表空 `还没有客户` + 小字；客户详情无关联机会 `这个客户还没有关联机会`；机会空态 `还没有机会` + 小字 `机会来自平台同步；可在「公告」查看公告，或手动录入本机商机。` + `查看公告`/`刷新`；机会详情加载失败 `机会读取失败：{原因}` + `重试`/`关闭`；未关联客户联系人区固定提示；阶段冲突 409 `REVISION_CONFLICT` 复用 P1 冲突卡结构：标题 `这条商机已被其他人更新`、摘要 `最新版本 r{rev} · 阶段 {阶段中文} · 客户 {客户名或未关联客户} · 认领：{P1 fallback} · 更新于 {MM-DD HH:mm}`、正文 `你的操作没有提交，输入和草稿已保留。`、动作 `刷新最新`/`取消`；非法阶段迁移 409 `STAGE_TRANSITION_INVALID`：同一 `DecisionCard` 标题 `这次阶段变更没有提交`、正文 `服务端不允许当前阶段到目标阶段；可用的下一步已按最新状态刷新。`、可展示服务端 `allowedNextStages`、动作 `刷新最新`/`关闭`；暂停规则 422 `PAUSED_REQUIRES_FOLLOWING`：标题 `已暂停仅适用于跟进阶段`、正文 `这次阶段变更没有提交；请选择合法目标后重试。`、动作 `关闭`；归档写拒绝复用 P1 归档卡：标题 `这条商机已归档`、正文 `归档后仅支持结果回填、追加批注、提交反馈与导出；{动作中文}没有提交。`、动作 `知道了`/`返回列表`；联系人保存失败 `联系人保存失败：{原因}` / 复用 P1 冲突卡结构 + `重试`/`关闭`；离线固定 `离线 · 当前显示本次会话已加载内容`；CRM 离线不可用 `当前离线，暂时无法读取平台数据`；写禁用 title `当前离线，联网后才能提交`。
- 403 文案：写 403 动作级常驻卡（不清缓存、不改 token、不重试，请求数 1）；归档未认领结果回填 403 专属文案沿用 P1 `只有认领人或管理员（可代管理）可以回填这条商机的中标/未中标结果。`（不提供重试动作）；其它新动作 403 按服务端返回或中性 `当前账号没有操作团队商机的权限，请联系管理员或切换账号。`；读 403 走 P1 §3.5 整片分支。

### 3.6 写路径与安全（复用 P1 机制，逐条可验收）

**A. 新写接口主进程白名单（`external-service-registration.ts` rendererAction）**

| 方法/路径 | action | body 白名单/校验 | 必填头 | 主进程行为 |
|---|---|---|---|---|
| `PUT /v1/opportunities/:id/stage` | `opportunity.stage` | `exactKeys(['stage','paused','note'])`；`stage ∈ 6 值`；`note` 若存在为 string 且 trim 后 Unicode 码点 ≤4000（超限 `INVALID_ARGS` 不发 HTTP）；`paused` 若存在必须 boolean 且仅当 `stage==='following'`（否则 `INVALID_ARGS`）；拒绝多余键/body 内 `revision`/`ifMatch` | `If-Match`（`W/"<positive int>"`）**强制**、`Idempotency-Key`（1..128 `[A-Za-z0-9._:-]`）**强制** | 只校验格式并原样透传，**不得用缓存 revision 替换**；不做本地 404/409/428 预检拦截；不自动重试（写 1 次 HTTP）；`validateTarget` 不用于 `/v1/opportunities`（不伪造 `TARGET_UNKNOWN`） |
| `POST /v1/opportunities/:id/archive` | `opportunity.archive` | `exactKeys(['reason'])`；`reason === 'manual_abandoned'`（只此值） | 同上强制 | 同上 |
| `POST /v1/accounts/:id/contacts` | `account.contact.create` | `exactKeys(['name','title','phone','email','wechat','is_primary','note'])`；`name` 必填非空 trim string（长度宽松上限服务端兜底，不原生截断）；`is_primary` boolean；其余 string；拒绝多余键 | 同上强制（捕获实体见 §3.2 与 §5 #4） | 同上；错误消息/日志**不得**带联系方式值 |
| `PATCH /v1/contacts/:id` | `contact.update` | `exactKeys(['name','title','phone','email','wechat','is_primary','note'])` 至少 1 键；类型同上 | 同上强制 | 同上 |
| `POST /v1/opportunities/:id/unarchive` | **不注册** | — | — | renderer 写缺 action → `ACTION_REQUIRED`，0 HTTP |
| `POST/PATCH /v1/accounts*`、别名写、`/api/v1/radar/admin/*` | **不注册/不存在** | — | — | 同上；桌面无任何 admin 调用（负向断言） |

- 旧接口不变：`POST /v1/tenders/:id/status` 白名单仍 `['status','note']`，旧 status 6 值（`new/following/paused/won/lost`）不变（`radar-p1-0-transport-chain.test.ts:167` 保持绿）；旧 `/status` won/lost 豁免新状态机是**服务端行为**（active 任意 stage→won/lost 200、审计 legacy），桌面 P2 新端点不依赖它，仅 legacy 旧服务端降级走旧 `/status`。
- HTTP header 注入/校验沿用 P1 `external-service.ts` `validateRequest`（`If-Match`/`Idempotency-Key`/`Content-Type`）；`exactKeys` 缺键/多键本地拒绝；`Idempotency-Key` 长度 1..128，一次尝试一个，`writeRequest` 传入即用不再生成。

**B. `If-Match` + `Idempotency-Key` + 防连点（PR-2 写入口全量）**

- 适用写入口：阶段变更、管理员回退、结果回填（won/lost + note）、放弃并归档、联系人新增、联系人编辑（全部必带 `If-Match` + `Idempotency-Key`，无例外）。
- 打开 `ConfirmModal` 时捕获：`expectedRevision`（阶段/回填/归档取 `opportunity.revision`；联系人编辑取 `contact.revision`；联系人新增取 `account.revision` 暂定，§5 #4）、`expectedArchiveState`（机会）、请求 body、**预生成 `idempotencyKey = crypto.randomUUID()`**；打开模态不占 gate（取消/Esc/点遮罩清 pendingWrite、不占 gate、不发请求、key 作废；重新打开生成新 key）。
- `onConfirm`：同步 `WriteGate.acquire(gateKey)` → 成功才 `setPendingWrite(null)` 并调用 `runWrite(pending)`；gateKey 在飞（双击/连点/其他入口并发）立即 return，**不关闭模态、不发第二请求**；`finally` 释放 gate。同一拍连点 N 次（N=2/3/10）→ 底层 transport 该 action 请求数 === 1、`Idempotency-Key` header 只出现 1 个；promise settle 后再次点击 === 再 +1（新 key）。确认按钮可 disabled 做视觉反馈，**请求路径控制是 gate**（证据规则「不可用≠置灰」）。
- 失败重试 key 语义：写失败（网络/5xx/409/403/400/422）后常驻错误/冲突卡保留失败尝试记录；同 body/目标/未重开模态点 `重试` → 复用失败尝试同一 `idempotencyKey`（仍经 gate）；用户取消后重开、修改 body/目标/阶段值、或 409 后 `刷新最新` 再确认 → 新 key；**任何错误后不自动重放**（409/428 后写请求数保持 1；`刷新最新` 是用户新发起、另计 1 次详情 GET）。
- 409/428 处理（复用 P1 §5.3 结构与文案，P2 current 形状 §1.2）：`REVISION_CONFLICT`/`TENDER_ARCHIVED`/带 `current` 的 `PRECONDITION_REQUIRED` → 主进程调用 `applyOpportunityConflictCurrent` 合并机会/公告缓存 additive + 清 `detail_revision` + 广播；渲染层更新机会/公告行；保留草稿/输入；至多自动补全 1 次**不带 `If-None-Match`** 的机会详情（200 才写完整态；机会无 detail_revision 缓存概念时渲染层只计数该自动刷新 ≤1）；用户点 `刷新最新` 是新请求另计 1 次；写请求不自动重发。`STAGE_TRANSITION_INVALID` 可显示服务端 `allowedNextStages` 并按 `刷新最新` 刷新按钮。`PAUSED_REQUIRES_FOLLOWING` 仅 `关闭`（保留当前选择）。`TENDER_ARCHIVED` 切归档只读态 + 归档卡。`TENDER_DELETED` 走 P1 已下线卡（保留已导入项目打开）。
- 归档只读/本地先拦截：归档机会（`archiveState==='archived'`）除 `won/lost` 结果回填（且 `allowedNextStages` 含该目标）外，认领/释放/阶段推进入口禁用/不渲染 + 请求路径前置检查拦截（请求数 0）；服务端兜底 409 `TENDER_ARCHIVED` 按归档卡；认领/取消认领沿用 P1 `/v1/tenders/:id/claim` facade，归档禁用文案复用 P1 `已归档 · 不能认领`/`已归档 · 不能取消认领`（请求 0）。
- 写成功回填（统一字段一次消费，不二次 GET）：按 §3.2 回包更新机会列表/详情 + `allowedNextStages`/`adminRollbackStages`；同步当前公告 P1 缓存行 additive `stage/paused/archiveState`/`revision` 并按 P1 规则清 `detail_revision=NULL`；`tenderId` 有则定位 primary，其余关联公告由平台同 revision 镜像（桌面不逐个写）；回包未带 `archiveReason/archivedAt` 保持本地已知或按详情刷新获取、不编造；成功后关闭模态、清对应草稿（仅成功才清）、toast `已更新`/`已归档`/`联系人已保存`（瞬时成功 ≤6s）。
- 离线/只读：离线写按钮 disabled + title `当前离线，联网后才能提交` + 请求路径前置拦截（请求 0）；不排队/不自动补发/无离线写队列。

**C. 安全与边界（全部可做负向断言）**

- 不泄露 token/密钥/配对凭据：新 action/错误文案/日志/测试 fixture 不含真实 token/密钥/口令；错误透传只带 `{code,message,status,current/opportunityCurrent,allowedNextStages}`（无 Authorization/DPAPI 内容）；`exactKeys` 拒绝多余字段。
- 不把联系方式写日志/错误文案：`phone/email/wechat` 值只进请求 body 与渲染；主进程/渲染层错误构造不拼接这些值；测试断言错误卡文本/console/审计日志不含样例手机号/邮箱。
- 本机密封联系人不自动上传/不合并：本机联系人只读折叠展示 + 既有删除流程；不提供上传按钮/不做一键合并；平台联系人写入只来自用户显式表单提交。
- 不调用平台 admin 接口：不注册 `/api/v1/radar/admin/*`、不做客户合并/疑似重复确认、不做 `unarchive` 入口；角色 `/v1/me.roles` 仅用于说明文案/入口提示，**不作为前端授权判据**；不自算权限/可见性/过期/平台计数。
- 前端不自算：阶段按钮只照 `allowedNextStages`、管理员回退只照 `adminRollbackStages`；归档可写性不自算（按服务端）；漏斗摘要仅平台计数才显示、无计数隐藏；不把 deadline 推算当归档/过期业务状态；`paused` 不作为阶段值/筛选项/下拉项；不前端把多条公告自合并成机会（读 `/v1/opportunities`）。
- 多公告机会导入：必须先选具体公告（UI 下拉/单选），`targetTenderId` 是真实公告 id；不得 `targetTenderId = opportunityId`；本地判重按 `targetTenderId` 命中则走已存在/冲突，不自动覆盖；打开已有项目零雷达网络（P1 §8.3 不变）。

### 3.7 PR-2 明确不做（`Draft §C.5/§E.1`，P3 内容不做占位）

P2 不做、不显示占位、不缓存、不请求：报价、平台投标文件（上传/区块/占位）、投标记录、全局时间线页、台账页、完整漏斗页（趋势/转化/按负责人）、合同审核/知识衔接、多公告合并/拆分 UI（含客户合并/疑似重复确认 UI）；不改 `project.json.source.targetTenderId`/`snapshot` 语义/判重，不做跨账号项目共享、不自动上传本地标书文件；不做本地 CRM 真源/合并视图/本地 SQLite 缓存/离线读/离线写队列；不做暗私客户、客户/别名写（新建/编辑/删除别名/合并）、从机会关联/新建客户入口；`accountId=null` 不暴露联系人入口；不做客户级时间线聚合；不自动上传/合并本机密封联系人；不做联系人删除（端点未冻结）；不做 `POST /v1/opportunities/:id/unarchive` 恢复入口；不新增壳层路由/原生弹窗/第五反馈渠道；不调用 `/api/v1/radar/admin/*`；不改 P1 归档只读/冲突/权限文案结构（仅按本规格 additive 新文案）；不在新组件里硬编码浅色主题值。

---

## 4. 验收总原则（两包通用）

- 每个新增界面结论必须有「没有 X 时不许出现 Y」的反例 fixture（证据规则 §4）：例如无 `newsPaging` 不许出现 kind 过滤/加载更多/未读圆点；无 `crm` 不许出现 P2 导航/请求；无 `allowedNextStages` 不许出现阶段按钮；无 `adminRollbackStages`（空）不许出现管理员回退分组；无平台计数不许出现漏斗摘要；无 `accountId` 不许出现联系人添加入口；无已读状态不许显示未读圆点/未读计数。
- 计数口径沿用 P1 §3.7 N6：用户发起次数 / 协调器自动重试次数 / 底层 HTTP 次数分开统计；非同步 GET 传输层 1+2、写 0 重试、渲染层 `maxRetries=0`。
- 所有错误卡/提示常驻手动关闭；浅/深色按 `--fb-*`/`--bw-*` 检查；无 `alert/confirm/showMessageBox`。
- 每个包完成后跑通本包新测试 + §5.3 「必须保持不红」既有 P1 测试，并在 PR 描述逐条勾选验收断言。

---

## 5. 测试矩阵（文件 + 断言，含否定式）

### 5.1 PR-1 P2-News

**A. `packages/connectors/test/tender-radar-p2-news-contract.test.ts`（新增）**

| 断言 | 说明 |
|---|---|
| `listNewsPage({ limit: 20 })` 发送 query `{limit:20}`（无 from/to/cursor/kind）；`normalizeNewsPage` 返回 `{items, page:{hasMore,cursor?}}`，无顶层 `total/nextCursor/hasMore` | 首屏默认窗口由服务端兜底 |
| `listNewsPage({ limit: 20, kind: 'policy' })` query 含 `kind=policy`；`kind:'news'` 同理；`kind:'invalid'` 本地 `VALIDATION_ERROR` 且 0 请求（不强转/不猜值） | kind additive + 枚举护栏 |
| `listNewsPage({ limit: 20, cursor: 'c2' })` 发送 cursor；下一屏去重/停止条件在渲染层测试（A.3） | cursor 透传 |
| `listNewsPage({})` 仍 reject `VALIDATION_ERROR`（保持 P1 既有断言 `tender-radar-p1-1b-p1-3-contract.test.ts:137`） | 不改 P1 行为 |
| 参数分支 400 `VALIDATION_ERROR`（信封 `{error:{code,message}}`）→ `TenderRadarError.code==='VALIDATION_ERROR'`，**不是** `NEWS_INVALID_QUERY`；404 → `NOT_FOUND`，**不是** `NEWS_NOT_FOUND` | 废弃旧码 |
| `normalizeNewsPage` 顶层数组防御：传入旧 7 字段数组 → `items` 非空（旧 7 字段），`page.hasMore===false`，**不折成空页**；不泄漏 `snapshotKey/rawSnapshot/overrideJson` | 解析健壮性 |
| `listNews()` 无参分支 query 为 undefined、只返回旧 7 字段（含 `not.toHaveProperty('kind'/'revision')`）——保持既有测试 | legacy 兼容 |
| `getNews('N-1')` 路径 `/v1/news/N-1`；解析 additive 字段；404 映射 `NOT_FOUND`；403 映射 `FORBIDDEN` | 详情分支 |
| 能力位解析：`/v1/me` 四布尔响应 → `resolveCapabilities(...).capabilities` 只有 4 键（`toEqual` 四键）；六布尔响应 → 含 `newsPaging/crm` 的布尔值；缺字段/false → 消费判定 `=== true` 为 false；无 `capabilities` → `legacy:true` 且 `enabled` 仍 4 键全 false | additive 且不破坏 P1 精确断言 |

**B. `apps/desktop/test/radar-p2-news-main.test.ts`（新增，主进程临时 dataDir）**

| 断言 | 说明 |
|---|---|
| `AccountStoreData` round-trip：`radar.news.read.mark({id:'N-1', readAt})` → `personal.load` 返回含 `newsRead['N-1']`；`mark` 第二次同 id 覆盖时间；`unmark` 删键；不存在的 id unmark 幂等成功 | CRUD |
| 上限 2000：写入 2001 条（不同 readAt）→ 落盘/返回只剩 2000 条，删除的是 readAt 最早那条；同 readAt 稳定裁剪；非法条目（键非法/时间非 RFC3339/数组/字符串）逐条丢弃不丢整桶；超 2001 再裁剪不无限增长 | 裁剪/校验 |
| 账号隔离：账号 A `mark` 后切账号 B → B 的 `personal.load` 无 A 的 `newsRead`；切回 A 恢复；登出/切换本身不改旧桶旧条目（旧 `personal/store.json` 无 `newsRead` 键、字节不变/无 newsRead） | 桶隔离 |
| 旧桶不写：`local`（无票）状态 `radar.news.read.mark` 返回失败 `IDENTITY_UNCONFIRMED`/不写旧桶文件（旧桶 JSON 无 `newsRead`）；`get` 返回 `{}`；`unconfirmed` 三者拒绝 `IDENTITY_UNCONFIRMED` 且不创建任何桶文件 | 仅 confirmed 写 |
| 桶重写保留：`mark` 后依次调 `personal.notes.set`、`radar.annotation.draft.save`、`personal.manual.save`、`personal.archive`（当前桶部分）→ 每次后 `personal.load` 的 `newsRead` 仍在；`migrationCopy` 不丢账号桶已有 `newsRead`；账号桶文件永不含 `shared/privacy` | 防丢已读 |
| 能力位：probe 对六布尔响应保存 `newsPaging/crm`；legacy 无 capabilities → `newsPagingEnabled/crmEnabled` false 且 `snapshot.enabled` 四键不变；部分 false 不判 legacy 且只影响对应位；`radar.capabilities.get` 兜底对象四键 | probe 扩展 |
| 渲染层 normalize：`PersonalStoreData`/`normalize` 放行 `newsRead`（非法丢弃/上限裁剪）；`resetForAccountSwitch` 清空内存 `newsRead`；`personal.load` 旧响应 epoch 丢弃（沿用 P1 测试模式） | 渲染层 data |

**C. `apps/desktop/test/radar-p2-news-ui.test.tsx`（新增）**

| 断言 | 说明 |
|---|---|
| `newsPaging===true` 首屏：`/v1/news` 请求 query 仅 `{limit:20}`（**无 from/to/kind/cursor**）；请求数 1；`/v1/news/:id` 0 次直到点开详情 | 默认窗口 + 参数分支 |
| 加载更多：`page.hasMore && cursor` → 点击 `加载更多` 发 `{limit:20, cursor}`（保留当前 kind）；追加去重 `id` 保留服务端顺序；`hasMore:false` / cursor 缺失 / cursor 与上次相同 / 新页无新增 id → 按钮消失/`已显示全部（N 条）` 且不再请求；不显示编造总数 | 分页停止 |
| kind 过滤仅 `newsPaging===true` 时显示：`全部/政策/新闻`；切 `政策` 重新首屏 `{limit:20, kind:'policy'}`（无 cursor/from/to）并重置列表/cursor；`新闻` → `kind:'news'`；旧服务端（无 capabilities）不渲染过滤控件、不出现加载更多 | 过滤门控 |
| `newsPaging!==true`（capabilities 为缺失 4 布尔 / `newsPaging:false`）：只调无参 `GET /v1/news`（query undefined），`/v1/news/:id` 请求数 0、`kind` 请求数 0、已读 local action 0 次；显示面板列表（旧 7 字段）+ 面板内 `当前平台只支持最近 7 天的动态列表`（非模态）+ 无未读圆点/badge；详情只读本地字段、无详情请求；空态 `暂无动态` | legacy 降级（否定式） |
| 顶层数组防御 UI：参数分支 stub 返回 `[{旧7字段}]` → 列表展示该条、非空态、无后续 cursor 请求、能力位不变（不发新分支切换） | 防御 |
| 空/加载/错误态：加载中 ticker 显示 `正在加载动态…`（**不显示 `暂无动态`**）；参数分支成功空 ticker `暂无动态`、面板 `当前时间窗内没有动态` + `刷新`；过滤后空 `没有「政策」动态` + `查看全部`；400 常驻 `动态查询参数无效：{原因}` + `关闭`（不是空态、不重试）；5xx ticker 保留上次内容 + 常驻 `动态暂不可用：…` + `重试` + `关闭`（不写进 `设置读取失败/额度` 卡片）；429 `操作太频繁了，请稍后重试` + 关闭；离线有数据保留条目 + `离线 · 显示本次会话已加载的动态`；离线无数据 `离线，动态需联网查看` + `重试`（不显示 `暂无动态`）；401 全局登录失效；403 走 P1 §3.5 分支（不显示空态） | 状态表 |
| 详情：`newsPaging===true` 点行 → 打开详情立即展示列表字段 + `正在读取动态详情…` → `GET /v1/news/:id` 成功后补全 issuer/channel/effectiveFrom/effectiveTo；不显示 revision；`effectiveFrom/effectiveTo` 仅一段时只显示已知段、都为 null 不显示生效行；缺失字段不显示行不写 `未知`；404 → 常驻 `这条动态已下线或不再可见` + `关闭`、无重试/无网络文案、列表项仍在；5xx/离线保留列表字段 + `详情读取失败：{原因}` + `重试`（手动）+ `关闭`；`打开原文` URL 无效时 `新闻链接无效`（沿用）；`url` 空时 disabled + title `平台未提供原文链接` | 详情 |
| 已读：`radar.news.read.get` 在 `newsPaging===true` 且 confirmed 时调用；点开详情调 `mark({id, readAt})`，**仅成功后**行圆点消失 + badge `未读 N` 减 1；`mark` 返回失败 → 常驻 `已读状态未保存到本机`，UI 不把该条标已读；`get` 失败/未返回 → 不显示圆点/不显示 `未读 0`（不把未加载当全未读）；已读后详情出现 `标为未读` → `unmark` 成功后圆点/badge 恢复；`打开原文` 外链失败不回滚已读 | 已读语义 |
| 切账号/登出 epoch：账号 A 请求挂起时切 B → A 的 news/详情/已读/详情错误不覆盖 B；切换即清空 `news`/cursor/filter/详情/已读内存并重载新账号（legacy 新账号仍只调无参 `GET /v1/news`）；旧账号响应丢弃；`unconfirmed` 不调 `/v1/news*`/`news.read.*` 显示 `正在确认账号…`；`local` 不展示资讯且 `/v1/news` 0 次 | N-A |
| ticker 兼容：既有 `tender-radar-ticker.test.tsx` 11 条全绿（`props` 缺省行为不变）；新 props 下 `未读 badge` 仅满足条件才显示；label 点击打开面板 | 兼容 |
| 无原生弹窗/渠道：新组件无 `alert/confirm/showMessageBox`、错误/冲突/空态失败走 `shared/feedback` `DecisionCard`/`StatusSlot`；浅/深色 `--fb-*`/`--bw-*` 对比度检查；错误不自动消失 | 反馈 |

### 5.2 PR-2 P2-CRM-A

**A. `packages/connectors/test/tender-radar-p2-crm-contract.test.ts`（新增）**

| 断言 | 说明 |
|---|---|
| `listOpportunities({scope:'active', stage:'following', limit:20, cursor})` query 精确为传入键；不发送 `paused`/未定义参数；`normalizeOpportunityList` 解析 `allowedNextStages/adminRollbackStages` 只保留 6 值内项、`paused` 非 boolean 丢弃、`accountId:null` 与缺失区分保留、`accountMatch` 三值、`creditCodeMissing`（兼容 `credit_code_missing` 蛇形）归一 | 机会列表契约 |
| `getOpportunity(id)` 解析字段；`timeline` 不出现在详情字段消费；`getOpportunityTimeline(id)` 顶层数组 + 事件 id 原样 + 未知 kind 不丢失（有 `title` 时降级保留）；`stage_changed`/`opportunity_archived`/`opportunity_unarchived`/`account_linked` 的 payload 字段保留（`rollback` 仅 true 保留；`reason` 新枚举不丢弃）；`archiveReason` 新枚举 `manual_abandoned/admin` 在 `normalizeTender` 保留、`manual` 仍保留 | 详情/时间线/枚举 |
| 阶段写：`updateOpportunityStage` 方法为 `PUT`、路径 `/v1/opportunities/:id/stage`（不是 PATCH）；body `{stage, note?}` 无 `revision/ifMatch`；传入 `ifMatch`/`idempotencyKey` 时 header 为 `If-Match: W/"<rev>"` 与传入 key 逐字（不自动生成第二个 key）；`PATCH` 测试断言不存在该路径调用 | 端点/头 |
| 错误解析：409 `REVISION_CONFLICT` with `current:{id,revision,archiveState,stage,paused,status}` → `error.opportunityCurrent` 解析成功且**不进入** P1 `error.current`（P1 13 键形状测试仍原样）；409 `STAGE_TRANSITION_INVALID` 带 `allowedNextStages`（放 `error.allowedNextStages` 与 `error.current.allowedNextStages` 两 fixture 都能解析）；422 `PAUSED_REQUIRES_FOLLOWING` 保留 code；P1 409 `current` 13 键仍解析到 `error.current` | 错误 additive |
| 客户/联系人 normalize：客户列表/详情字段（信用代码缺失不填 0/空、别名只保留字符串、`pendingDuplicate` 仅 true 保留、`accountMatch` 校验三值）；联系人 normalize 保留 `name` 必填与可选字段、不回填缺失；写回包 `{id, revision, name, ...实体字段, updatedAt}` 解析；错误消息不含联系方式值 | 客户/联系人 |
| `ProjectSource`（在 `project-store` 单测或此处）：`normalizeSource` round-trip 保留 `opportunityId`（空串/非字符串丢弃、旧项目无字段不编造）；`targetTenderId` 语义不变 | additive |

**B. `apps/desktop/test/radar-p2-crm-main.test.ts`（新增，主进程 IPC/白名单/缓存）**

| 断言 | 说明 |
|---|---|
| `crm` 门控：（渲染层测试为主；主进程侧断言 `radar.capabilities.get` 透传 `crm` 位且 legacy/false 下不产生任何 P2 请求副作用） | 门控 |
| rendererAction 白名单：`opportunity.stage` 接受 `PUT /v1/opportunities/:id/stage` + `exactKeys(['stage','paused','note'])`，拒绝多余键/body 内 `revision`/`ifMatch`、非法 stage、非 following 的 `paused:true`、`note` trim 后 >4000 码点（`INVALID_ARGS`，0 HTTP）；缺 `If-Match` 或格式错/缺 `Idempotency-Key` 或超 128/非法字符 → 本地拒绝 0 HTTP；合法 `If-Match` 原样透传（即使用本地缓存有更新 revision，也不得替换）；写失败/409/428 写 HTTP 严格 1 次（无自动重试） | 阶段/回填/归档写 |
| `opportunity.archive`：仅接受 `POST /v1/opportunities/:id/archive` + `exactKeys(['reason'])` + `reason==='manual_abandoned'`；`reason:'admin'/'deadline_passed'`/缺 reason/多余键拒绝 0 HTTP；`If-Match`+`Idempotency-Key` 强制 | 放弃归档 |
| 未注册写路径拒绝：renderer 带 `action` 缺失/伪造时 `POST /v1/opportunities/:id/unarchive`、`POST /v1/accounts`、`PATCH /v1/accounts/:id`、`PATCH /v1/accounts/:id/aliases`、`/api/v1/radar/admin/*` 不发 HTTP（`ACTION_REQUIRED` 或主进程无权路径）；测试断言传输层请求 0 | 安全负向 |
| 联系人写：`POST /v1/accounts/:id/contacts`（`account.contact.create`）`exactKeys(['name','title','phone','email','wechat','is_primary','note'])` 且 `name` 必填非空；`PATCH /v1/contacts/:id`（`contact.update`）至少 1 键；必带 `If-Match`+`Idempotency-Key`；联系人与机会路径都不含 `/v1/opportunities/:id/contacts`（测试断言该路径 0 次）；日志/错误结果字符串不含样例 phone/email 值 | 联系人写/隐私 |
| 错误透传：主进程把 P2 409 的 `current{id,revision,archiveState,stage,paused,status}`/`allowedNextStages` 与 422 码原样透传到 renderer（不掉成 `CONFLICT`/`VALIDATION_ERROR`）；P1 409 `current` 13 键仍走 P1 `normalizeConflictCurrent`；`allowedNextStages` 在顶层与 `current` 内两种落点都透传 | 信封 |
| `applyOpportunityConflictCurrent`：patch 命中 `radar_tender.payload_json`（`opportunityId` 匹配或已知 tenderId）的 `stage/paused/archiveState/revision/status`；**不改** `contentVersion/attachmentsVersion/title/deadline/claimedBy/followUpStatus` 等公告事实；`detail_revision=NULL`；广播 1 次 `radar-cache-changed`；不删行/不重放写；`archiveState` 变 archived 但无 `archiveReason` 时不编造原因 | 冲突合并 |
| 写成功回填：`PUT /stage` 200 统一回包字段一次合并更新 `radar_tender` 缓存 additive `stage/paused/archiveState/revision` + `detail_revision=NULL` + 广播；回包缺 `archiveReason/archivedAt` 保持本地已知；legacy 回包缺字段不崩；不二次 GET | 回填 |
| 无 CRM 本地 SQLite：构造 `radar-lifecycle.db` 后执行机会/客户/联系人读写 → 表清单与 `schema_version` 不新增 CRM 表/列；无对应用户数据文件落盘；离线（transport 失败）时无本地账号/联系人文件被写 | 存储边界 |
| 导入 additive：`bidImportTender` 从机会详情带 `opportunityId` 导入 → 成功 `project.json.source.opportunityId` 写入且 `targetTenderId` 仍是公告 id；`snapshot` 形状不变不含 stage/archive；已有同 `targetTenderId` 项目 → 走判重冲突/打开已有、不覆盖/不自动新建；旧项目无 `opportunityId` 打开/判重不重写文件字节；`bidImportLookup/Batch` 仍按 `targetTenderId` + 账号归属；`targetTenderId===opportunityId` 的请求被拒或核实失败（不合成机会 id） | 导入衔接 |

**C. `apps/desktop/test/radar-p2-crm-ui.test.tsx`（新增，重点否定式）**

| 断言 | 说明 |
|---|---|
| **`crm !== true`（capabilities 缺失/`crm:false`）**：不渲染 `机会`/`客户` 导航（无 P2 二级导航项与页面容器）；默认仍 P1 公告列表 + 旧状态 UI；**`/v1/opportunities*`、`/v1/accounts*`、`/v1/contacts*` 请求数 === 0**，P2 写 action 0 次；无任何「平台尚未提供接口」占位 | 导航/请求否定式 |
| `capability_unknown`：同 `crm !== true`（不显示 P2 导航、0 次 P2 请求），等待快照后若 `crm:true` 才切换 | 竞态 |
| `crm:true` 默认导航：默认进 `机会`，二级导航含 `机会/公告/客户`；`公告` 切回 P1 列表（搜索/归档分段/已移除/已导入打开/手动商机仍在）；公告行带 `opportunityId/stage/paused` 时显示阶段徽标 + `已暂停` 标记，点击进入机会详情（不发公告层新请求） | 导航 |
| 机会列表：首屏 `GET /v1/opportunities?scope=active&limit=20`（无 paused/stage）；列字段（阶段徽标/标题/客户名或 `未关联客户`/关联公告数仅平台给才显示/负责人 fallback 不渲染短 userId/更新时间）；阶段筛选 6 值（无 `已暂停` 项），选 `following` 发 `stage=following`；归档分段发 `scope=archived`；翻页带 `cursor`，重复 `opportunityId` 去重不重复渲染、不编造总数；`加载更多` 到底后消失 | 列表 |
| 漏斗摘要：列表响应无平台计数字段 → 漏斗摘要整块不渲染（无占位/无前端用已加载条数自算）；有平台计数 fixture → 显示并标 `平台统计`，点击阶段计数触发对应 `stage=` 筛选请求 | 平台计数门控 |
| 机会列表空/错/离线：成功空 `还没有机会` + 小字 + `查看公告`/`刷新`；失败保留已加载内容 + `机会读取失败：{原因}` + `重试`/`关闭`；离线无内存数据 `当前离线，暂时无法读取平台数据` + `重试`（不显示空态） | 三态 |
| 机会详情骨架：渲染 9 区块（头部/归档横幅/阶段卡/结果回填/关联公告/联系人/标书项目/活动时间线/P1 跳转），**不渲染报价、平台投标文件、投标记录区块，也无「平台尚未提供接口」占位**；头部 `accountId=null` 显示 `未关联客户` 且不可点；`following+paused=true` 显示 `已暂停` 标记且不把 paused 当阶段；`ownerName` 优先否则 `已认领（其他成员）`（不渲染短 userId） | 骨架/占位否定式 |
| 客户匹配提示：`accountMatch=exact_credit` → `客户按统一社会信用代码精确匹配`；`exact_name` → 固定 `客户信息由平台按名称精确匹配建立，待管理员核实/可归并`；`created` → `客户由平台按名称新建，待管理员核实/可归并`；`creditCodeMissing=true`（含蛇形入参）→ `统一社会信用代码缺失` 标记；`accountMatch=null` 不显示提示 | 匹配提示 |
| 归档态：`archiveState='archived'` 显示 P1 归档横幅原文（含「不能认领、推进状态或生成新详评」）+ 原因映射 `manual_abandoned→主动放弃`/`admin→管理员归档`/`deadline_passed→截止已过（自动归档）`/`manual→管理员归档`；归档态阶段入口只剩 `allowedNextStages` 允许项（或显示 `已归档 · 仅可回填中标/未中标结果` 且无可用阶段按钮）；认领/取消认领禁用/不显示 + 请求 0；归档态**不可认领/不可推进阶段**（点击入口 0 请求）；`claimedBy` 空 + 归档 + 结果回填确认前显示固定提示，已认领归档不显示 | 归档只读 |
| 阶段按钮只照服务端：服务端 `allowedNextStages:['following','bidding']` → 只渲染这两个目标按钮（不出现其余 4 个）；`allowedNextStages:[]` → 无阶段按钮；`adminRollbackStages:['lead']` → 出现 `管理员回退` 分组；普通用户 `adminRollbackStages:[]` → 无该分组；确认模态文案按 §3.5 表（管理员回退正文含审计/时间线回退标记）；写请求 body 精确 `{stage:'following'}`（无 `paused`/`revision`/`ifMatch`），header `If-Match: W/"<revision captured at modal open>"`，模态打开后后台刷新行 revision r5→r6，确认仍发 `W/"5"`；回包一次回填 `allowedNextStages/adminRollbackStages/revision/stage/paused/archiveState` 且不产生二次 GET | 阶段/回退 |
| 结果回填：活跃行选 `won`/`lost` 走同一确认（文案按 P1 活跃行），textarea note 4000 码点 emoji 通过且逐字到传输层、4001 码点本地阻断请求 0 + `结果说明不能超过 4000 字`；归档行确认文案按 P1 归档行 `回填中标结果` 且只渲染 won/lost；服务端 409 `STAGE_TRANSITION_INVALID`（带 `allowedNextStages`）→ 常驻 `这次阶段变更没有提交` 卡 + `刷新最新`/`关闭` + 保留当前阶段/选择 + 请求数保持 1；422 `PAUSED_REQUIRES_FOLLOWING` → 常驻 `已暂停仅适用于跟进阶段` 卡 + `关闭`，不自动重发 | 结果/非法迁移 |
| 放弃并归档：点击 → `放弃并归档` 确认模态（正文按 §3.5），确认发 `POST /v1/opportunities/:id/archive` body 精确 `{reason:'manual_abandoned'}` + `If-Match` + `Idempotency-Key`；成功后本地状态转 archived/更新列表并回填；已归档不显示该动作；页面无 `恢复归档`/`取消归档` 按钮且无 unarchive 请求（`POST /v1/opportunities/:id/unarchive` 0 次） | 归档写/不接恢复 |
| 写防连点与不重放：对阶段确认/回填/归档/联系人保存各做 N=2/3/10 同一拍连点 → 底层 transport 对应 action 请求数 === 1 且 `Idempotency-Key` 只出现 1 个；成功后再次操作 → +1（新 key）；409 `REVISION_CONFLICT`/`TENDER_ARCHIVED`/`TENDER_DELETED`/428/422 后该写 action 请求数保持 1（**不自动重放**），自动补全详情 ≤1（不带 If-None-Match），点 `刷新最新` 另发 1 次详情、之后需用户重新确认才新写（新 key）；取消模态重开旧 key 未出现在任何请求、新确认用新 key；失败同 body 重试复用失败尝试同一 key | 防连点/不重放 |
| 冲突卡：409 `REVISION_CONFLICT` P2 current 摘要 `最新版本 r{rev} · 阶段 {中文} · 客户 {客户名或未关联客户} · 认领：{fallback} · 更新于 {MM-DD HH:mm}`、`你的操作没有提交，输入和草稿已保留。`；保留草稿/输入；仅 1 个冲突卡节点；不显示短 userId；`刷新最新` 为独立新请求；409 `TENDER_ARCHIVED` 切只读 + 归档卡 + `{动作中文}没有提交`；写 403 动作级常驻卡（不清缓存/不改 token/不重试，请求 1 次，无重试动作） | 冲突/归档/403 |
| 关联公告：详情显示关联公告卡（标题/原始 buyer/截止/contentVersion/可见移除状态）；多公告显示 `多条公告由平台归并到同一机会` 且**无合并/拆分按钮**；`客户：{account 显示名}` 与 `采购人：{原始 buyer}` 同时显示 + 提示 `原始采购人保留在公告中，客户归并由平台完成`；点公告卡打开 P1 `RadarDetail` 并沿用 P1 原文/附件/批注/详评/导入（不复制公告内容） | 关联公告 |
| 联系人-未关联客户：`accountId=null` → 固定 `该机会尚未关联客户，暂不能添加联系人`，**无 `添加联系人` 按钮/表单**；`/v1/accounts/:id/contacts` 与 `/v1/opportunities/:id/contacts` 请求数均 0；无关联/新建客户入口 | 未关联客户 |
| 联系人-已关联客户：读 `GET /v1/accounts/:id/contacts` 按服务端顺序渲染（空态 `还没有联系人` + `添加联系人`）；平台字段原样展示（不二次脱敏/拼装）；新增确认发 `POST /v1/accounts/:id/contacts` body 精确字段（`name` 必填）+ `If-Match`+`Idempotency-Key`，回包一次回填并保持服务端顺序，不二次 GET；编辑发 `PATCH /v1/contacts/:id` 捕获打开模态时的 `contact.revision`；409/428/403 走 P1 卡保留表单；**不调用 `/v1/opportunities/:id/contacts`**；无联系人删除按钮；错误卡/console 不含样例 phone/email 值；本机联系人折叠区 `本机联系人（仅本机）` + 固定文案 + 保留删除本机联系人，无上传/合并按钮且不产生任何上传/合并请求 | 联系人/隐私 |
| 标书项目区：已有导入项目（按 `targetTenderId`/`opportunityId` 本地判重）显示 `已导入标书 · 打开`；点击打开 → **`/v1/tenders*`、`/v1/opportunities*` 等雷达网络请求数 === 0**；未导入显示 `导入到标书写作`；多公告机会点击导入 → 必须先选具体公告（未选时按钮 disabled/阻断，请求 0），选中后 `targetTenderId` 是所选公告真实 id（测试断言 payload 等于公告 id、不等于 opportunityId）且写 `source.opportunityId`；已有同 `targetTenderId` 项目走 P1 打开已有/冲突不覆盖；无平台投标文件区块/上传/占位 | 导入/零网络 |
| 时间线：独立端点 `GET /v1/opportunities/:id/timeline`（顶层数组）调用 1 次、详情响应即使含 `timeline` 也不使用内嵌（详情 fixture 带 `timeline:[]` 断言仍只读独立端点）；事件按服务端顺序渲染不本地重排、事件 id 原样 key；新事件：`stage_changed`（显示阶段变化 + `rollback=true` 加 `管理员回退` 徽标）、`opportunity_archived`（三原因+旧 `manual` 中文映射）、`opportunity_unarchived`、`account_linked`（匹配说明不显示技术 code）；未知 kind 不丢弃、显示通用 `其他动态`、不使整条时间线失败；归档机会 200 可渲染；成功空数组 `还没有活动记录`；失败常驻 `时间线读取失败：{原因}` + `重试` 保留已知内容；404 不冒充网络错 | 时间线 |
| 客户列表只读：`GET /v1/accounts` 默认分页/搜索 `q`/`加载更多`/排序；显示名、信用代码（缺失不显示 `未知`）、别名数、关联机会数、疑似重复只读标签（含 title `由管理员在平台确认后再合并`，无行为按钮）；`accountMatch`/`creditCodeMissing` 映射；**无新建/编辑/合并/确认疑似重复按钮/表单**，对应写接口请求 0；空态 `还没有客户` + 小字 + `刷新`；加载失败 `客户读取失败：{原因}` + `重试`/`关闭`；离线无数据 `当前离线，暂时无法读取平台数据` + `重试` | 客户列表 |
| 客户详情只读：头部提示 + 基本信息 + 别名只读（无编辑/删除别名按钮）+ 关联机会列表（点击进机会详情）+ 该客户联系人可读写（复用同一组件/接口，挂 account）+ 原始采购人说明逐字；**不发起客户级时间线聚合**（不因客户详情调 `/v1/opportunities/:id/timeline` 拼装；断言客户详情时间线聚合请求 0 / 无客户时间线区块）；成功无关联机会 `这个客户还没有关联机会`；无客户编辑/合并/删除别名入口且写请求 0 | 客户详情 |
| 反馈/主题：所有新界面错误卡常驻手动关闭（不自动消失）；浅色/深色令牌对比度；无 `alert/confirm/showMessageBox`；不新增第五反馈渠道；切账号清空机会/客户/联系人/时间线/漏斗内存并丢弃旧账号晚到响应（N-A 模式），A 数据不出现在 B 视图 | 反馈/隔离 |

**D. `apps/desktop/test/radar-p2-crm-project-import.test.tsx`（新增或并入 C）**：多公告选择公告（未选阻断 0 请求/选中后 targetTenderId 为真实公告 id）、`source.opportunityId` round-trip 与旧项目无字段不重写、判重命中不新建/不覆盖、`已导入标书 · 打开` 零雷达网络、打开已有项目（归档/删除/离线）雷达请求 0（沿用 P1 §8.3 否定式，P2 增加机会详情入口不破坏）。

### 5.3 必须保持不红的既有 P1 测试（回归清单）

| 文件 / 既有断言 | 为什么必须绿 | 约束 |
|---|---|---|
| `packages/connectors/test/tender-radar-p1-1b-p1-3-contract.test.ts`：`P1-1b news read path`（无参旧分支只旧 7 字段/`listNewsPage({})` reject `VALIDATION_ERROR`/详情 additive 与 404 `NOT_FOUND`/无 snapshot 泄漏）、`P1-1b ETag/If-None-Match/304 ... news` | P1 news 契约冻结 | PR-1 不改无参分支/`listNewsPage({})` reject/304 行为；新增 kind 只 additive |
| `apps/desktop/test/radar-p1-0-transport-chain.test.ts`：`P1-0 ② old write body whitelist is unchanged; only status.note ...`（`status` 白名单/旧 6 值/body 无 revision/ifMatch）、`P1-0 ④ WriteGate ...`、`P1-0 ⑤ 409/428 never auto-replay`、`P1-0 ⑦ Idempotency-Key/If-Match ...`、`P1-0 ⑧` 能力位 `:434/453/457` 四键 `toEqual` | 旧 status 豁免与写通道基线 | PR-2 不碰 `/v1/tenders/:id/status` action/白名单/旧 6 值；旧 `/status` won/lost 豁免留在服务端，桌面旧路径不改；§1.1 additive 解析规则保证四键 `toEqual` 不破 |
| `apps/desktop/test/radar-p1-1a-lifecycle-capabilities-attachments.test.ts`：`:319` legacy、`:333` 四布尔 full/partial（`:336/367/444/449/480` 四键 `toEqual`）、`:423` capability_unknown | 能力位逐位门控 | §1.1 `newsPaging/crm` 仅服务端显式带键时出现、`ALL_FALSE` 保持四键；不整包误判 legacy |
| `apps/desktop/test/radar-p1-1a-account-personal.test.ts`：`P1-1a local buckets ...`、`P1-1a annotationDrafts validation ...`（`:807/872/936/979/1008/1089`） | 账号桶隔离/旧桶不写/草稿 | §1.4 只加 `newsRead` additive，不改变旧桶/`shared`/`privacy` 规则与既有断言；`personal.load` 旧响应 epoch 不破 |
| `apps/desktop/test/radar-p1-1b-p1-3-sync-write.test.ts`：`:1462` `B4 主进程 status.note trim 校验与逐字透传`、`:867` `applyConflictCurrent`（P1 13 键 current）、`:1055` BLOCK 8 写前预检、`:699/804/846/912/1000` 写冲突/回填 | P1 写路径/旧 current 形状/旧 status 行为 | P1 `applyConflictCurrent` 与 `TenderConflictCurrent` 不改；P2 用独立 `applyOpportunityConflictCurrent`/`opportunityCurrent`；P2 新 action 不改旧 `/tenders` 预检行为 |
| `apps/desktop/test/tender-radar-p1-1b-p1-3-ui.test.tsx`：`:224` 模态捕获 expectedRevision、`:259` 连点 N=3=1 次、`:299/347` 409 冲突与 owner fallback、`:356` TENDER_ARCHIVED、`:418` 428、`:472` status.note、`:510` 归档未认领 won/lost、`:1522` `N-A loadSettings：account-changed 清空并重载 usage/news` | P1 UI 写流程/文案/资讯旧行为 | PR-1 改造 news 加载需保持：legacy/无 newsPaging 时每次 `loadSettings` 仍**恰发 1 次无参 `GET /v1/news`**、`usage` 与 `news` 错误解耦后该测试有关 usage epoch 的断言不变（测试中 `/v1/news` stub 返回 `[]` 仍被调用 1 次）；PR-2 不碰公告详情/旧状态控件/写确认结构 |
| `apps/desktop/test/radar-p1-2-read-path-archive.test.tsx`：`:208/301/426` 旧归档原因 `manual` → `管理员归档`；`:890-896` `radarCapabilityGates` `toMatchObject` | 旧归档原因映射与门控结构 | `archiveReasonLabel('manual')` 仍返回 `管理员归档`；`deadline_passed` 仍是 `截止已过（自动归档）`；新增 `manual_abandoned/admin` 只 additive；gates 新字段 additive（`toMatchObject` 不红） |
| `apps/desktop/test/tender-radar-ticker.test.tsx`（全部 11 条：空数据 `暂无动态` + 高度恒定、点击按钮参数为资讯、复制跑段 aria/tabindex、hover/focus/touch 暂停、reduced-motion 左右翻页、同步健康状态点、重渲染不重建动画） | 资讯 ticker 兼容 | PR-1 新 props 全可选且缺省行为 = 现状；不改动画机制/高度/class/`TICKER_MAX_ITEMS=12` |
| `apps/desktop/test/radar-p1-7-feedback.test.ts`：`:25` 雷达 surface/主进程新文件无 `alert/confirm/showMessageBox` + 不用 `RadarToast`；`:62` `--fb-*` 浅/深对比度 | 反馈渠道/主题 | 新组件/新主进程文件同样不得出现原生弹窗与硬编码浅色；错误只用 `shared/feedback` |
| `apps/desktop/test/radar-p1-6-project-model.test.ts` / `radar-p1-6-project-ui.test.tsx` / `project-source-lookup.test.ts`：`accountId`/`snapshot` round-trip、无 source 手动项目可见、本地判重、旧 local 认领 | 标书项目归属 | PR-2 只 additive `opportunityId`；`normalizeSource`/`sourceTag` 保留旧字段与语义；旧项目读不重写；打开已有零网络 |
| `apps/desktop/test/tender-radar-p1-1b-p1-3-ui.test.tsx:679/734`、`:788/839/876/913`、`:2177` 等读路径/账号切换/403/批注门控 | P1 读路径/权限分支/能力门控 | §1.2/§1.5 不改 P1 分支语义；`radar-list`/`radar-detail` additive 保留全部既有行为 |

> 说明：如果实现中发现某条既有 P1 测试与 `Draft §E.3` 已定口径**真冲突**（不是实现选择），不要在本包擅自改口径/改测试期望，按 §6 回报，由 owner/平台裁决后另开 PR。

---

## 6. 依赖、开工前须向平台确认清单、与发现的冲突清单

### 6.1 依赖

- 平台侧实施用契约终稿（PlatformOwner 正在产）先出或并行出台；本规格按 `Draft §E.3/§E.4` 与 `draft4` 已定口径写死实现，不保留“待确认”设计分支。终稿若与本规格的有界假设（§6.2）不同，**以平台终稿为准**，实现前把差异回写本文件并回报，不改 `Draft` 已定口径。
- 两包均依赖 PR-1 先合入（§0.1）；`newsPaging`/`crm` 能力位由平台 `/v1/me.capabilities` 提供；旧服务端无该字段时按 §2.3/§3.3 legacy 降级即可开工，不阻塞。

### 6.2 开工前须向平台确认清单（集中、最少；标注「以平台终稿为准」）

> 下列是 `draft4`/`Draft` 未冻结具体线上形状、需要平台实施契约终稿确认的点；其余全部按 `Draft §E.3` 已定写死，无待确认项。**以平台终稿为准**；终稿如与下表暂定实现不同，实施前按终稿调整并回报（不阻塞 PR-1 开工，PR-2 开工前确认即可）。

| # | 依赖点 | 本规格暂定实现（在终稿确认前按此写测试/fixture，终稿为准） | 影响包 |
|---|---|---|---|
| 1 | `GET /v1/opportunities` 与 `GET /v1/accounts` 的**列表信封与 id 字段名** | 暂定 `{ items: [...], page: { hasMore: boolean, cursor?: string } }`（与 news 同形状；无 `total`）；机会主键字段按 `opportunityId`（响应若用 `id`，normalize 兼容归一到 `opportunityId`）；机会标题字段名暂按 `title`、负责人形状暂按 `ownerId/ownerName?`（`Draft §D.1` 列出的名字） | PR-2 |
| 2 | `STAGE_TRANSITION_INVALID` 的 `allowedNextStages[]` **落点** | 暂定解析 `error.allowedNextStages ?? error.current.allowedNextStages`（两处都兼容，不发明字段）；若终稿只放一处，删掉另一处兼容分支 | PR-1 底座 / PR-2 |
| 3 | `GET /v1/accounts/:id` 的**关联机会列表字段名**、`GET /v1/accounts/:id/contacts` 的**列表信封**（顶层数组 vs `{items,page}`）与 P2 是否需分页 | 暂定 `items/page` 与数组两种 normalize 都兼容；客户详情关联机会暂定读 `opportunities[]`；P2 联系人列表不分页（如终稿要求 `limit/cursor` 再按终稿） | PR-2 |
| 4 | `POST /v1/accounts/:id/contacts`（新建）`If-Match` **捕获哪一实体 revision**（draft4 仅写“必带 If-Match + Idempotency-Key、按实体 revision 捕获”） | 暂定打开模态时捕获 `account.revision` 放入 `If-Match: W/"<account.revision>"`，主进程原样透传不替换；若终稿规定新建不需要 If-Match 或改捕获其它实体，以终稿为准调整（`Idempotency-Key` 两说都强制） | PR-2 |
| 5 | 机会列表**平台计数（漏斗摘要）字段名/位置**（`Draft §D.1` 明确“当前 draft4 未冻结独立 counts 接口”） | 暂定 `funnelCountsFrom(response)` 只识别平台返回的 counts 字段（字段名终稿确认后写死）；**无该字段时漏斗摘要整块隐藏**（P2 不显示假数/占位/不前端自算）——即使终稿 P2 仍不提供计数，本项自然降级隐藏，不需要阻塞 | PR-2 |
| 6 | 机会列表**关键词/仅我负责筛选**是否对应平台 query 参数（`Draft §B.2` 提到“客户、关键词、仅我负责/全部”，但 `Draft §E.3` 冻结的 query 只有 `scope/stage/from/to/limit/cursor`） | 暂定 P2 **不发送未在 §E.3 冻结的 query**：UI 不渲染关键词输入框/仅我负责开关，只保留阶段 6 值 + 归档分段 + 分页（`Draft §B.2` 的“客户、关键词、仅我负责/全部”若需 P2 出现必须由平台终稿给出参数名后才显示，不自行造 `q`/`mine` 参数） | PR-2 |

**说明**：除上表 6 项外，无其它待确认；`Draft §E.3/§E.4` 已定的端点/方法/body/header/回包/错误码/能力位/归档原因/阶段/`paused`/`accountMatch`/`contact`/时间线/漏斗“仅平台计数才显示”等全部按已定写死。

### 6.3 本规格编制时发现的冲突 / 风险清单（已按“不改口径、只回报”记录）

1. **P1 能力位四键 `toEqual` 测试 vs additive 六键**（已解决于 §1.1，不阻塞）：P1 测试对 `capabilities`/`enabled` 做严格四键 `toEqual`（`apps/desktop/test/radar-p1-0-transport-chain.test.ts:434/453/457`、`radar-p1-1a-lifecycle-capabilities-attachments.test.ts:323/336/367/444/449/480`）。若按“解析器无条件补两个 false 键”实现会打破这些既有 P1 测试。本规格采用**可选 additive 键（仅服务端显式带键才出现）+ 消费方 `=== true`（缺省 false）**，与 `Draft §0.5/E.4#1`“additive 缺省 false/legacy”一致，且 P1 测试原样绿。无需改口径。
2. **P1 `applyConflictCurrent`/`normalizeConflictCurrent` 的 13 键 `current` 形状与 P2 `current` 6 键形状不同**（已落实于 §1.2，属 D.3 未点明的必改点）：`apps/desktop/electron/main/external-service.ts:421-436,433` 把 `current` 交给 `normalizeConflictCurrent`（要求 13 键），P2 机会/联系人接口的 `error.current` 是 `{id,revision,archiveState,stage,paused,status}`（`Draft §C.2`），会被整块丢弃；`allowedNextStages[]` 也会丢。本规格新增独立 `normalizeOpportunityConflictCurrent` + `TenderRadarError.opportunityCurrent`/`allowedNextStages` + 主进程信封透传 additive + `applyOpportunityConflictCurrent`，**不动 P1 13 键/`applyConflictCurrent`**。未改任何已定口径，仅补实现落点（D.3 只写了“current 保留”）。
3. **D.3 文件清单漏列 `conflict.ts` 与 `normalizeTenderShape` 的 `archiveReason` 白名单**（已落实于 §1.5）：`apps/desktop/agents/tender-radar/surface/conflict.ts:218` 与 `packages/connectors/src/tender-radar/normalize.ts:255-257` 仅认 `deadline_passed|manual`，P2 新归档原因 `manual_abandoned|admin` 会被丢弃；`Draft §E.4#3` 已定展示映射，实现必须扩这两处白名单，同时保持 `manual → 管理员归档` 的 P1 测试绿。
4. **`tender-radar-p1-1b-p1-3-ui.test.tsx:1522`（N-A loadSettings）与 `Draft §A.6` 的“news 与 usage 错误解耦”**：该既有测试断言切账号时 `usage` 与 `/v1/news` 各自被调用/重载且旧账号晚到不覆盖（并依赖 `loadSettings` 行为）。PR-1 把 news 加载拆出 `loadSettings` 时必须保持：`newsPaging` 不为 true（该测试无 capabilities）时仍发**无参** `GET /v1/news` 且切账号重载 1 次、epoch 丢弃旧响应；同时错误状态拆成独立 `newsError` 不写 `settingsError`（该测试未断言 news 错误落入 `settingsError`，拆开不红）。此为兼容约束，非口径冲突。
5. **`Draft §B.2` 提到机会列表“客户、关键词、仅我负责/全部”筛选 vs `Draft §E.3` 只冻结 `scope/stage/from/to/limit/cursor`**：`Draft §B.2` 是页面能力描述，`§E.3`/draft4 未冻结对应 query 参数名；本规格按“不发送/不自创未定义参数、不显示无接口控件”写入 §6.2 #6，并回报 owner/平台：若 P2 需要这些筛选，须由平台终稿给出参数名后再加入（不在 P2 私自造 `q`/`mine`/`ownerId` query）。**这是本规格发现的口径落差，未自行改口径。**
6. **`Draft §D.3` 提到 `radar-detail.tsx` 兼容时间线新事件 + `Draft §B.3#8` 要求未知 kind 兜底不丢弃**：现有 `normalizeTimelineItem` 对未知 kind 已保留（只要 `kind`+`title` 存在），但若平台某新事件缺 `title` 会被丢弃。本规格要求在 `normalizeTimelineItem` 对已识别新 kind（`stage_changed`/`opportunity_archived`/`opportunity_unarchived`/`account_linked`）在缺 `title` 时用通用文案降级（不丢弃），未知 kind 保持既有兜底；属实现补齐，不改口径。
7. **PR-1 与 PR-2 改同一批文件**：按 §0.1 强制 PR-1 先合、PR-2 后开，共享底座文件由 PR-1 冻结；如因排期必须并行，需先拆共享底座独立 PR（`shared-base`）再分叉，否则会冲突。此为流程约束回报（当前任务只出规格，不改流程）。
8. **未改口径声明**：未发现 `Draft §E.3/§E.4` 与 `draft4` 之间的直接矛盾；未发现 P1 设计文档需要修改之处；上述各项均通过 additive/独立 helper/兼容解析解决，不改 P1 既有口径与既有设计文档。

---

## 7. 交付纪律回顾

- 本规格 PR：docs-only，仅新增 `docs/design/radar-crm/desktop-impl-spec.md`；不改其它文件、不改 P1 既有设计文档、不写业务代码/测试/配置、不写密钥/token/真实口令。
- PR 描述包含：章节结构（§0 拆包/§1 共享底座/§2 PR-1 P2-News/§3 PR-2 P2-CRM-A/§4 验收原则/§5 测试矩阵/§6 依赖·确认项·冲突清单/§7 纪律）+ 与本文 §6.3 相同的冲突清单 + 未改口径声明。
- 后续实施 PR（PR-1/PR-2）：**不许自行 merge/rebase 到 main**；PR 可合了只回报 PR 链接、head commit、CI 状态。
