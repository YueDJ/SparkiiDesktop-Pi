# 招标雷达生命周期 P1 · Desktop 侧系统设计（对齐 contract-v1）

- 状态：**评审稿 v1（docs-only，不写代码）**；按平台侧 `SparkiiRAG` PR #73 分支 `docs/radar-lifecycle-p1-design` 的 `docs/design/radar-lifecycle-p1/contract-v1.md`（559 行）与 `platform-design.md`（636 行）对齐；契约未合入 main 前若两处表述不一致，以 `contract-v1.md` 为准。
- Changelog（2026-12-24）：已对齐 `contract-v1` + PlatformOwner 逐条定论（含 `SparkiiRAG` PR #73 §12 addendum 的 3 个 additive 字段：列表/delta items `annotationCount`、`error.current.claimedByName`、批量导入响应 `importedItems`）；§11.3 缺口均标「已定/已由 platform addendum 解决」，真正未决仅余 §11.1 的标书项目归属 F（待 owner 拍板）与归档未认领商机结果回填权限（最终由 owner 定）。
- 基线：Desktop `main@2ff83059a85b3e696db0921bded658065cd8f4ca`（本仓库）。本文所有 `path:line` 均对应这个提交。
- 约束：只改 `docs/**`，不改代码/测试/配置；不保存任何密钥/token 真实值；弹窗一律 APP 内；不自行 merge/rebase 到 main。
- 引用约定：`contract-v1.md §X` 指平台侧 PR #73 的冻结契约；`desktop-spike` 指 `SparkiiDesktop-Pi/radar-storage-facts/RADAR-P1-SPIKE-DESKTOP.md`（只读参考，不复制进本仓库）；本仓库路径一律相对仓库根。正文中 `index.tsx`/`api-client.ts`/`radar-detail.tsx` 等短名仅用于同段已出现完整路径后的续引，完整路径清单见文末「关键现状证据」。 

---

## 0. 结论摘要（核心设计决定，先看这 10 条）

1. **团队商机缓存与同步协调器放主进程**：新增主进程 `RadarLifecycleService`，用 `<dataDir>/radar-lifecycle.db`（SQLite，`better-sqlite3`）保存云缓存、delta 状态、批注缓存、附件索引；渲染层只通过本地 action 读快照、触发同步、提交写后回填。理由：平台 userId 只在主进程（`apps/desktop/electron/main/platform-session.ts:471-473`），`PlatformStatusView` 不向渲染层暴露 userId（`apps/desktop/electron/preload/api-types.ts:584-618`），同步 token 与缓存必须按账号隔离且能跨界面卸载存活。
2. **用户数据与云缓存分家**：本地手动商机、`shared`、本机批注（overlays）、批注草稿仍走现有 `agent-data` 分桶文件（`<principal>/personal/...`）；云缓存/同步状态/附件字节索引是可重建缓存，单独放主进程 SQLite + `radar-cache/`。`SYNC_TOKEN_INVALID` 重建只清可重建缓存，**不碰**草稿、本机批注、`manual`/`shared`、`project.json`、`privacy/*`。
3. **delta 用单一 `archiveState=all&includeReject=0` 窗口**（按账号分桶）维护完整本地集，active/archived 视图在本地过滤；只有 `hasMore=false` 才在一个事务里把响应 `syncToken` 写入 `radar_sync_state`；搜索走 `/v1/tenders` 的 keyset 分页，**不写 syncToken**，也不回写云缓存。
4. **写路径全部带乐观锁与幂等**：`If-Match: W/"<revision>"` 取自用户确认弹窗打开时那条 `Tender.revision`；新接口（批注/导入）强制；旧接口有 revision 就带、旧服务端无该字段则不带回退旧行为。所有用户确认写生成一次 `Idempotency-Key`；渲染层统一 `WriteGate` 同步占位，连点/双击确认 N 次 = 1 次请求。
5. **409 停在人工**：不自动重放写。`REVISION_CONFLICT`/`TENDER_ARCHIVED`/`TENDER_DELETED` 统一用 `error.current` 合并本地行并最多刷新一次详情；用 APP 内常驻 `DecisionCard` 呈现，冲突保留草稿与输入，用户重新确认才发新请求。
6. **归档只读是本地的第一道闸，服务端仍是权威**：归档商机本地先禁用认领/释放/推进阶段/新分析/上传附件；只开结果回填（`won`/`lost`+`note`）、批注、反馈、导出、读详情/原文/附件/时间线/历史分析与导入标书项目。服务端拒绝（`TENDER_ARCHIVED`）再走统一处理，绝不自动重试。
7. **删/排除不静默消失**：`removed` 或 `TENDER_DELETED`/404 落到本地 tombstone（`radar_tender_removed`），列表给「已删除/不可见」入口与计数条，详情给「内容已下线」页，**不冒充网络错误**、不假报重试。
8. **团队批注与本地批注并排展示但物理分离**：`radar_annotation`（团队可见）走平台接口；本机 `overlays` 保持私有；只有用户显式确认才按 `(author_id, source_local_id)` 批量导入，`skipped` 逐条保留本地按原因展示、不自动重试。
9. **附件缓存按 `attachmentsVersion` 分键**：新键 `<accountKey>/<tenderId>/v<attachmentsVersion>/<attId>.<ext>`，字段缺失回退 `v<version>`；新增索引表做容量上限/LRU/旧版本清理；归档商机旧版本缓存不自动清，supersede 后已下载文件仍可读。
10. **标书项目归属按本机 + `source.accountId` 写（F 待 owner 确认）**：`project.json.source` 增 `accountId?`（缺省视 `local`）与 `snapshot?`；导入写当前账号，判重与项目列表按当前账号过滤；旧项目不猜归属、不自动改写；打开已有项目零雷达网络请求。

---

## 0.1 契约口径落地总表（逐条落实或标「桌面侧无需改动」）

| # | contract-v1 冻结口径 | Desktop 落点 | 状态 |
|---|---|---|---|
| 1 | `archiveState=active|archived|all`，缺省 active；`all`=active∪archived 绝不含 excluded；归档详情 200 / 无权 403 / 不存在 404；软删与 excluded 保持 404（§3.1#1/#3，§7.1） | 列表生命周期筛选映射 `archiveState`（§9.3）；详情归档只读态（§4.3/§9.3）；tombstone 处理（§4.4） | 本设计落实 |
| 2 | 独立增量端点 `GET /v1/tenders/delta`，回包 `{items,removed,nextCursor,hasMore,syncToken}`；`removed.reason` 冻结 `deleted|excluded|archived|unarchived|band_reject`；仅 `hasMore=false` 推进 token；token 失效 400 `SYNC_TOKEN_INVALID`；子资源变化由父行 revision 带出（§3.1#2，§6.1–6.5） | 主进程同步状态机与 SQLite 表（§2、§3.3）；removed 处置表（§3.4）；失效重建（§3.5）；revision 联动（§6.5） | 本设计落实 |
| 3 | ETag/If-None-Match 304 只是优化：详情 `W/"<revision>"`；列表/delta/news 弱摘要含用户/请求/响应；403/404 不得被 304 绕过（§6.4） | 只对详情/搜索页/（可选）delta 发条件请求；304 不改 token/不清缓存（§3.6） | 本设计落实 |
| 4 | `GET /v1/tenders` 新增 `archiveState/buyer/deadlineFrom/deadlineTo`；新参数或 `q` 组合走 keyset opaque cursor，旧请求保留 offset；`scope=mine` 语义不变（§3.1#1） | 搜索模式（§9.3）：服务端搜索仅发契约参数；不解析 cursor；本地筛选与搜索态分离（§9.3） | 本设计落实（不发送 `scope`，继续本地范围筛选；`scope=mine` 桌面侧无需改动） |
| 5 | `If-Match: W/"<revision>"` 头（非 body）；旧接口可选、新接口强制缺 428 `PRECONDITION_REQUIRED`；409 信封固定 `error.code/message/current`，`current` 精确字段；所有 tender 写回包带最新 `revision/attachmentsVersion/archiveState/archivedAt/archiveReason`（§3，§4） | 写接口表（§5.1）；If-Match 捕获/回填（§5.2）；409 处理（§5.3）；错误传播链修复（§5.5） | 本设计落实 |
| 6 | `TENDER_ARCHIVED` 用 409 独立 code；`TENDER_DELETED` 仅新接口/带 If-Match 返回 409，旧路径保持 404；`status.note?` 放行且 ≤4000 字，归档仅允许 `won/lost` 结果回填（§3.1#6–8，§4） | 归档写矩阵与本地禁用（§4.3）；status note 与结果回填（§5.6）；白名单修复（§5.5） | 本设计落实 |
| 7 | 归档后禁：新认领/释放/改派/推进阶段/新分析/客户端上传新增附件/非终态 status；允许：结果回填 `won/lost`、追加/编辑/软删批注、反馈、导出/下载、取消既有分析、读详情/附件/时间线/历史 L3、导入标书（§7.2，§7.3） | 详情只读态按钮矩阵（§9.3）；本地 disabled + 服务端拒绝双保险（§10.2） | 本设计落实（改派/管理员端点属管理台，桌面侧无需改动：renderer action 列表无 admin 路由，`apps/desktop/electron/main/external-service-registration.ts:301-331`） |
| 8 | `radar_annotation` 新表：P1 仅 team；无权限 404；作者可编辑/软删；`/v1` 与 `/admin` 端点；`source_local_id` 幂等范围 `(author_id, source_local_id)`；批量导入 `{imported,importedItems:[{sourceLocalId,id}],skipped,revision}`（`importedItems` 为 platform addendum），reason 冻结 `tender_not_visible|tender_deleted|tender_excluded|invalid|duplicate`；新写强制 `Idempotency-Key`（§2.4，§3.2，§5） | 批注缓存/UI/草稿/导入（§6）；`canEdit` 用服务端字段（§6.2）；`sourceLocalId→id` 直接映射（§6.4）；skipped 文案表（§6.4） | 本设计落实（`/admin` 端点桌面侧无需改动） |
| 9 | 附件不改 `currentVersion`；`Tender.attachmentsVersion` 独立 +1（新增/替换/解析完成/删除/清空）；缓存键 `<tenderId>/v<attachmentsVersion>/<attId>.<ext>`，缺字段回退 `v<version>`；详情只回未 superseded；superseded 下载 404；`clearAttachments` 改 supersede 不硬删（§2.1，§3.1#5，§6.4 platform-design） | 键/索引/迁移/清理（§7）；归档可读与本地旧副本（§7.3）；文案修正（§7.4） | 本设计落实 |
| 10 | 时间线固定事件目录/排序 `occurredAt DESC, id DESC`，新增 `released/annotation/feedback/export/attachment/archived/restored` 与 `payload/edited/visibility`；`radar_export` 最小台账，export 响应增 `exportId/revision`（§2.5，§2.6，§3.1#4/#11/#12） | 扩展 `TIMELINE_KINDS` 与解析（§4.3、§5.5）；渲染新增 kind 文案；export 成功回填 revision；不新增导出管理页 | 本设计落实（无管理台 exports 页；桌面侧无需新增台账页） |
| 11 | 单组织运行时无 `tenant_id` 列；`radar_sequence` 单行全局计数器事务内发 `revision`（contract §2.1.1，§2.2） | 桌面只消费 `revision`；端到端不请求/不持久化 `tenant_id`：`packages/connectors/src/tender-radar/types.ts:92-103`（ListQuery）与 `:217-239`（Tender）均无该字段 | **桌面侧无需改动**（平台内部实现） |
| 12 | 资讯窗口：`GET /v1/news` 无参数仍顶层数组；带 `from/to/limit/cursor` 返回对象；新增 `GET /v1/news/:id`；`radar_news.revision`（§3.1#17/#18） | 现有桌面 `listNews` 只发无参数 `GET /v1/news`（`packages/connectors/src/tender-radar/client.ts:348-350`），默认分支不变 | **桌面侧无需改动**（P1 不新增资讯 UI；仅共享错误传播链升级） |
| 13 | 标书项目归属 F：`source.accountId`（缺省 `local`）、默认不跨账号可见/不跨账号判重、`source.snapshot`、打开已有项目不依赖 `/v1/tenders/:id`（§9.10，§10.2） | §8 全节；`normalizeSource`/`sourceTag` 保留字段（§8.2） | 本设计落实；**归属政策待 owner 确认** |
| 14 | 本地数据分桶、迁移确认模态、overlays 导入规则、隐私账本保留、文案修正、重复点击守卫、409 不自动重放（§9.1–9.11） | §2.3、§6.4、§5.4、§9 | 本设计落实 |

> PlatformOwner 回应（2026-12-24，平台侧在 `SparkiiRAG` PR #73 加 §12 addendum，不改 §1–§10 冻结条文）：① 列表项与 delta items 增 `annotationCount?: number`（该 tender 未软删的 team 可见批注数；0 也返回、不省略）；② `error.current` 增可选 `claimedByName`（`claimedBy` 非空且能查到非空昵称才给键，否则不给键）；③ `POST /v1/annotations/import` 响应增 `importedItems:[{sourceLocalId,id}]`（仅本批成功插入项，`skipped` 语义不变）。

---

## 0.2 假设与待确认（先读）

### 假设

- **A-1 契约版本**：本稿按 `SparkiiRAG` PR #73 的 `contract-v1.md`（559 行）与 PlatformOwner 2026-12-24 逐条定论（含 §12 addendum）编写；若最终合入文本变化，以最终 `contract-v1.md` 与 addendum 为准并在实现前重新核对本文引用条款。
- **A-2 旧服务端回退探测（已定）**：P1 不新增端点/字段；Desktop 以「`Tender` 同时含数值 `revision` 与 `archiveState`」作为 lifecycle 模式判据，不满足则进入 legacy 模式（不发 `If-Match`、不请求 delta、附件回退 `v<version>`、隐藏团队批注入口），手动刷新时允许重新探测一次；`/delta` 返回 404 纯文本映射 `ROUTE_NOT_FOUND` 也判 legacy（§1.3）。P2 再考虑 `/v1/me` 的 `apiLevel` 能力字段。
- **A-3 项目归属 F**：按 owner 任务口径 + contract-v1 §10.2 推荐写法：本机工作区 + `project.json.source.accountId`（旧数据缺省 `local`）、默认不跨账号可见/不跨账号判重；不等于 owner 已拍板（仍列 §11.1 #2、§8.4）。
- **A-4 文案**：§9 中界面文案/按钮文案是评审草案，产品可改字；改字不得改变状态机、否定式断言与数据字段。
- **A-5 UI 不改路由**：P1 不新增页面/路由；归档与批注都挂现有列表/详情（`apps/desktop/agents/tender-radar/surface/index.tsx:1453` 只有 list/detail 分流）。
- **A-6 `source.snapshot` 字段（已定）**：`source.snapshot` 是桌面本地结构，平台不校验；按「全部字段可选、可为 null；旧项目缺 snapshot 中性降级」设计（§2.6、§8.1）。

### 明确标「待 owner/架构师确认」的条目

1. **生产数据量补核（已实核；113 SSH 只读补核按契约 §10.1 继续、不阻塞本稿）**：PlatformOwner 2026-12-24 实核 `1.94.55.61`：`radar_tender` 369 行（未删；客户端可见 130、去 reject 进 feed 84）、`radar_news` 61、启用源 6、`radar_analysis` 23（valid report 5）、知识库 5（1 篇文档）；按 10 万行余量设计够用。桌面侧仍把同步页大小/间隔做成常量（§3.2），便于按生产数据调整。
2. **标书项目归属 F（待 owner 拍板）**：本机 + `source.accountId` 只是设计基线；待 owner 拍板是否平台账号资产、旧 `local` 项目在登录后是否可见/如何显式归属（§8.4）；旧项目不猜归属、不自动改写。
3. **归档后未认领商机的「结果回填」权限（最终由 owner 定）**：当前基线按 contract-v1 §10.4 推荐保持现状（仅 owner 或 `CanClaimAny` 可回填）；因此归档前未认领的商机，普通用户本地仍可选「已中标/未中标」，服务端按权限返回 403，UI 只做 403 常驻文案，**不加提前提示**（§5.6）。
4. **批注 `anchor`/`basedOn` 不落库 + 旧 `feedback.id` 语义（已冻结，不再是缺口）**：P1 平台不存 `anchor/basedOn`（导入丢弃，本机保留显示）；旧 `feedback.id` 沿用原样、新增 `feedbackId` 为真行 id，桌面只做 additive 消费。
5. **sweep 对 `band=reject` 与 21 行历史 `deadline_passed excluded`（已定，契约冻结）**：reject 也归档、21 行保持 excluded；桌面只按返回的 `archiveState/archiveReason` 展示，不自行推断。

### 已定口径（原「其他需架构/平台确认」，均已定）

- `annotationCount?: number`：已由 platform addendum 解决，0 也返回；消费规则见 §6.2；
- `error.current.claimedByName?`：已由 platform addendum 解决；消费规则见 §5.3、§9.3 C；
- `importedItems:[{sourceLocalId,id}]`：已由 platform addendum 解决；消费规则见 §6.4；
- `source.snapshot`：桌面本地结构，全部字段可选/可 null、平台不校验，旧项目缺 snapshot 中性降级（§8.1）；
- 工具写通道 `If-Match`/`Idempotency-Key`：采用方案 A，主进程从本地缓存取最新 `revision` 注入 `If-Match` 并生成 `Idempotency-Key`，与按钮写共用同一套冲突语义（§5.7）；
- 旧服务端 capability 探测：P1 不新增端点/字段，沿用字段探测 + delta 404 判 legacy；P2 再考虑 `/v1/me` 的 `apiLevel`；
- 批注列表/详情 P1 无 ETag：按 `revision` 联动拉取（§6.5）；
- `attachmentsVersion` 因解析完成推进导致重下载：契约冻结不回退；P2 再谈 `contentHash`；桌面不许擅自同键复用（§7.3）；
- `archiveOverride`：P1 不向普通用户展示，仅诊断/管理台（§11.3 #12）；
- `version`/`contentVersion`/`attachmentsVersion`：分析请求 `tenderVersion` 用 `contentVersion`（数值=现有 `version`）；附件键 `attachmentsVersion` 优先、缺字段回退 `v<version>`；`revision` 只用于 If-Match/ETag/delta（§7.1、§5.2）；
- `status.note`：本地 4000 校验 + 提醒保留（§5.6）；
- 项目列表缓存/项目文件按账号过滤：桌面本地实现，补实现前检查项审计入口（§8.2）；
- IME/多窗口下同步事件去重：本设计用主进程事件广播 + 渲染层 epoch（§3.2）。

---

## 1. 目标、非目标与兼容边界

### 1.1 目标

1. 把归档生命周期（`archiveState/archivedAt/archiveReason`）落到桌面列表、详情、附件、时间线、L3 与所有写入口。
2. 用 delta + 主进程缓存替代现有「每次 `load()` 整页替换、失败清空团队行」的读路径（现状：`apps/desktop/agents/tender-radar/surface/index.tsx:489-508`，失败时 `setItems([...local.manual])` 在 `:506`），实现可离线、可恢复、可解释（缓存/离线/已删除不混淆）。
3. 引入 `If-Match` + `Idempotency-Key` 的乐观并发与防重复提交；409/428/归档/删除都在 APP 内可读呈现，不自动重放。
4. 团队批注（只读团队/作者可改删/批量导入本机批注）与本地私有批注共存、权限与幂等正确。
5. 附件按 `attachmentsVersion` 失效、可清理、归档只读可用、supersede 不丢本地副本。
6. 标书项目记录 `source.accountId`（+ `snapshot`），默认不跨账号；已有项目打开零雷达网络。

### 1.2 非目标（与 contract-v1 §1.2 一致）

- 不做 P2 Customer Account / 商机阶段漏斗 / `stage` 写入 / 拆表。
- 不做 per-tender ACL / 共享改私有 / 可见性事件表；权限模型仍是整片雷达读权限（现状：`apps/desktop/electron/main/external-service-registration.ts:294-299` 注释说明客户端不做角色授权、服务端为准）。
- 不做离线写队列、本地/平台双真源、SSE/WebSocket 推送（contract §1.2）。
- 不做物理删除、TTL 清理、模糊 Account 归并、`source_retired`。
- 不做批注 `anchor`/`basedOn` 平台持久化。
- 不改现有 `/v1/tenders` 旧请求形状、`scope=mine` 语义、管理台信封。
- 不改资讯 UI（仅共享传输错误链升级）；不改管理台（桌面无 `/admin` 调用）。

### 1.3 兼容边界（旧客户端 / 旧服务端 / 旧本地数据）

| 场景 | 行为约定 | 依据/现状 |
|---|---|---|
| **旧客户端 0.1.7 访问新服务端** | 不传 `archiveState` 默认 `active`、不传 `If-Match` 不比较、不调用新端点；旧响应形状/旧字段/旧 `scope=mine`/404 语义保持不变；sweep 后归档行从默认列表消失但详情 200 | 契约 §1.3、§8.1–8.3；本设计不改变服务端，仅在设计里约束新客户端不依赖旧行为 |
| **新桌面 0.1.8 访问旧服务端** | 探测失败（响应无 `revision`/`archiveState` 或 `/delta` 404 纯文本 → 主进程映射 `ROUTE_NOT_FOUND`：`apps/desktop/electron/main/external-service.ts:743-746`）则进 legacy 模式：默认列表仍走 `GET /v1/tenders?limit=100` 整页替换；不写 sync state；不发 `If-Match`；附件键回退 `v<version>`；归档筛选与团队批注入口隐藏/禁用并给中性说明；写 409 走旧 `CONFLICT` 文案 | 现状 `load()` 整页替换 `apps/desktop/agents/tender-radar/surface/index.tsx:489-491`；附件键 `index.tsx:121-124`；旧 `CONFLICT` 文案 `api-client.ts:315` |
| **无 `If-Match`（旧接口 + legacy 模式）** | 旧接口不带 header 时保持旧并发规则；桌面在 lifecycle 模式下对旧接口有 revision 就带，legacy 无 revision 不带 | 契约 §3 通用约定、§3.1 #6–12；现状写 options 无 header 透传：`packages/connectors/src/tender-radar/types.ts:6-10`、`client.ts:392-409` |
| **无 `attachmentsVersion`** | 回退 `v<version>` 键（保持现状），`attachmentsVersion` 字段存在（哪怕 0）就优先用该值；不清旧缓存 | 契约 §2.1、§9.4；现状 `index.tsx:121-124,1353` |
| **无 `syncToken` / delta 404** | 不进入增量模式；legacy 列表整页替换；不创建/写 `radar_sync_state`；不显示「已同步」假状态 | 旧客户端否定式：契约 §8.4 #1；本设计 §3.1 |
| **旧本地数据** | `personal/store.json`（含 `shared`、overlays）原样保留不删不改；旧 `project.json` 无 `accountId` 视为 `local`，不自动改写；旧附件缓存目录保留到新版本成功获取或清理策略触发 | 契约 §9.1、§9.10；现有 store 结构 `apps/desktop/electron/main/tender-radar-personal-store.ts:4,15-21`；旧 `cachedTenders` 清理 `:235-246` |
| **旧 `Tender` 响应** | 不因缺 `revision/contentVersion/attachmentsVersion/archiveState/syncToken` 报错、清缓存或显示 0/空值；字段缺失与 null 分开（缺失=老服务端/不知道，null=平台明确无值） | 证据规则 `docs/design/evidence-rules.md:21-27`；契约 §2.1 `archivedAt/archiveReason` 始终出现可 null，`deadline` 缺省=null |
| **写请求 body** | 新字段一律走 header（`If-Match`/`Idempotency-Key`）或新接口 body；旧接口 body 键集合保持现行白名单，不塞 `revision/ifMatch` | 现状 `exactKeys`：`external-service-registration.ts:301-331`；契约 §8.4 #2 |

### 1.4 现状缺口（本设计要改的实证，含 file:line）

| 缺口 | 现状证据 |
|---|---|
| 团队商机不落盘、每次整页替换 | `apps/desktop/agents/tender-radar/surface/index.tsx:141`（items 仅 useState）、`:489-491`（`listTenders({limit:100})` 后整页设值） |
| 失败时清空团队行、离线假象 | `index.tsx:495-508`（catch 里 `setItems([...local.manual])`、`setHasMore(false)`）；离线条 `radar-list.tsx:107` |
| 只有单游标 `nextCursor`，无 delta/同步状态 | `index.tsx:156-160`（`nextCursor/hasMore/loadEpochRef`）；`:514-534` `loadMore` |
| 无归档概念；Scope 仅 all/team/private | `apps/desktop/agents/tender-radar/surface/model.ts:7`；类型无 archived `packages/connectors/src/tender-radar/types.ts:118-120,217-239` |
| 服务端搜索仅 `tender.search` 工具；渲染层搜索纯本地 | 工具映射 `apps/desktop/electron/main/external-service-registration.ts:151-172`；本地搜索输入 `radar-list.tsx:128`、过滤 `model.ts:146-172` |
| 写 action 无 revision/If-Match；`status.note` 被白名单拒 | 白名单 `external-service-registration.ts:301-331`（`:308` 仅 `['status']`）；`UpdateTenderStatusInput.note?` `types.ts:397-400`；`writeRequest` 不透传 headers `client.ts:392-409` |
| 写错误码/`current` 在传输链被丢 | 主进程对 >=400 只造 `HTTP_ERROR`：`apps/desktop/electron/main/external-service.ts:762-782`；IPC 信封无 `current`：`apps/desktop/electron/preload/api-types.ts:100-101`；`api-client.ts:92-115` 枚举无新码、`:166-175` 丢弃 payload；`TenderRadarError` 无 `current`：`types.ts:63-85` |
| 连点仅靠 `busy` state（异步重渲染窗口可发两次） | `busy` 状态 `index.tsx:171`；`claim/status/feedback` 无同步 ref `:983-1006`；`export` `:869-884`；`share` `:1080-1097`；modal 确认 `:1569-1575` 先清 pendingWrite 再 `runWrite`；已有同步守卫仅 `submittingRef/cancelPendingRef` `:149-150` |
| 本地批注字段会被两层归一化丢掉 | `PersonalNote` `model.ts:53`；渲染层归一化只重建固定字段 `surface/personal-store.ts:123-146`；主进程 `cleanNotes` 同样 `tender-radar-personal-store.ts:208-223`；`CleanNotes` 拒绝联系人 `:212`、`setNotes` 二次拦截 `surface/personal-store.ts:273-275` |
| 附件缓存无索引/无清理/无账号前缀 | `index.tsx:121-124`（路径无账号、按 `item.version`）、`:1353-1373`（读缓存/2MB 写入，无失效/清理）；`radar-cache` 全仓仅此两处（`rg` 见 desktop-spike §4.1） |
| 项目 source 只有三字段且读取会丢扩展字段；判重扫全账号 | `ProjectSource` `apps/desktop/shared/bid-project/project-store.ts:48-53`；`normalizeSource` `:171-180`；主进程 `sourceTag` `chat-session-titles.ts:170-183`；`bidImportLookup` 扫描该 profile 全部 session `ipc.ts:3449-3475`；项目列表缓存全局 key `project-list-cache.ts:26` |
| 弹窗/反馈已有共享实现，但雷达仍保留独立 toast/流内 banner | 唯一口径 `DESIGN.md:100-135`、`apps/desktop/shared/feedback/index.tsx:1-36`；`ConfirmModal` `components/radar-forms.tsx:87-89`；雷达私有 `RadarToast` `components/radar-toast.tsx:6-28`；`state-banner` 无关闭 `radar-detail.tsx:40`、`radar-list.tsx:107-108` |
| 平台 userId 只在主进程、无生产调用方 | `platform-session.ts:471-473`；`status()` 无 userId `:306-334`；preload 类型 `api-types.ts:584-618` |
| 隐私账本与会话隔离按 OS principal、登出不清理 | `external-service-registration.ts:24-25,57-81`；`platform-session.ts:848-890`（只清票/settings）；`runtime.ts:455`（OS 用户名 principal）；`ipc.ts:333-352` |
| 文案与事实矛盾 | `apps/desktop/src/shell/PlatformSection.tsx:304,308`；`radar-detail.tsx:741`；实际缓存 `index.tsx:1353-1373` |
| 时间线 normalize 只认旧 kind 白名单，会吞新事件 | `packages/connectors/src/tender-radar/normalize.ts:15,233-257`；`types.ts:293-310` |

---

## 2. 本地数据模型与迁移

### 2.1 分层与理由

| 层 | 位置 | 存什么 | 为什么在这里 |
|---|---|---|---|
| Electron main（新 `RadarLifecycleService`） | 进程内服务 + IPC/local actions | 账号边界、同步协调、delta 页循环、token 提交、写后缓存回填、附件缓存索引清理、跨窗口事件 | 平台 userId/票/keyring 只在主进程（`platform-session.ts:471-473,33`；`runtime.ts:293`）；渲染层拿不到 userId（`api-types.ts:584-618`）；同步要跨雷达面板卸载与多窗口存活；网络头 `authorization/idempotency-key` 由主进程组装（`external-service.ts:617-620`） |
| 主进程 SQLite `<dataDir>/radar-lifecycle.db` | `%LOCALAPPDATA%/SparkiiDesktop/data`（`paths.ts:11-18`；`main/index.ts:239` `SPARKII_DATA_DIR` 可覆盖） | 团队商机快照、revision/归档字段、每窗口 syncToken、tombstone、团队批注缓存、附件缓存索引 | 云缓存是可重建数据，量级是 500+ 商机×字段+批注；需要按 revision/archiveState 查询、事务交换 generation、容量清理；仓库已有 `better-sqlite3` 用法（`runtime.ts:274-275`；`chat-session-store.ts:1-2`）；避免 `agent-data` 单文件 8MB 上限与逐文件递归删除（desktop-spike §3.3/§4.2） |
| agent-data（用户数据） | `<dataDir>/agent-data/tender-radar/<principal=OS用户>/personal/`（`agent-data-service.ts:88-105`；`ipc.ts:333-352`；`runtime.ts:455`） | 旧桶 `store.json`（`manual/shared/overlays/privacy/privacyRevision/privacyState/isolatedSessions`）；新账号桶 `accounts/<accountKey>/store.json`（含 `annotationDrafts`）；`account-migration.json`；本机手动附件 | 用户创作数据必须跨缓存重建/账号切换离线保留；沿用现有 `AgentDataService.mutate` 原子写与审计/fenced 保护（`tender-radar-personal-store.ts:240-252`；`agent-data-service.ts:165-173`）；`privacyRevision` 被会话守卫读取（`external-service-registration.ts:38-49`）不能按账号重置 |
| agent-data（附件字节） | `<dataDir>/agent-data/tender-radar/<principal>/radar-cache/attachments/<accountKey>/<tenderId>/v<attachmentsVersion>/<attId>.<ext>` | 团队附件字节（≤2MB 现有上限：`index.tsx:1366`） | 现有缓存已在 agent-data（`index.tsx:1353-1373`）；沿用 fenced 读写，主进程新增索引/清理调用 `agentDataDelete`（`ipc.ts:403-410`） |
| 渲染层内存 | 现有 React state（`index.tsx:141-179`） | 当前列表投影、选中项、筛选/搜索态、弹窗、编辑缓冲 | 临时 UI 态；不把同步真相放渲染层，避免重挂丢失/多窗口不一致 |

### 2.2 主进程 SQLite 表与索引（schema v1）

```sql
-- 同步状态：按契约 §6.2 的桶键；桌面 P1 只维护 archive_state='all', include_reject=0
CREATE TABLE radar_sync_state (
  account_key     TEXT NOT NULL,              -- platformUserId | 'local'
  archive_state   TEXT NOT NULL,              -- 'active' | 'archived' | 'all'
  include_reject  INTEGER NOT NULL DEFAULT 0,
  sync_token      TEXT,                       -- opaque；仅 hasMore=false 时写
  stage_cursor    TEXT,                       -- 仅本次多页循环的内存/崩溃恢复用（不当作 token 持久语义）
  last_synced_at  INTEGER,                    -- epoch ms
  last_full_sync_at INTEGER,
  last_error_code TEXT,
  last_error_at   INTEGER,
  rebuilding      INTEGER NOT NULL DEFAULT 0,
  generation      INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (account_key, archive_state, include_reject)
);

CREATE TABLE radar_tender (
  account_key         TEXT NOT NULL,
  id                  TEXT NOT NULL,
  revision            INTEGER NOT NULL,
  content_version     INTEGER,
  attachments_version INTEGER,
  archive_state       TEXT NOT NULL,          -- active | archived
  archived_at         TEXT,                   -- RFC3339 | NULL
  archive_reason      TEXT,                   -- deadline_passed | manual | NULL
  title               TEXT NOT NULL,
  buyer               TEXT,
  deadline            TEXT,
  updated_at          TEXT,
  payload_json        TEXT NOT NULL,          -- 原始 Tender JSON（列表项/详情投影），含 followUp/claim/score 等
  fetched_at          INTEGER NOT NULL,
  hidden              INTEGER NOT NULL DEFAULT 0,   -- band_reject 等默认隐藏
  hidden_reason       TEXT,
  generation          INTEGER NOT NULL,
  PRIMARY KEY (account_key, id)
);
CREATE INDEX idx_radar_tender_rev     ON radar_tender(account_key, revision);
CREATE INDEX idx_radar_tender_archive ON radar_tender(account_key, archive_state, hidden);
CREATE INDEX idx_radar_tender_updated ON radar_tender(account_key, updated_at DESC);

-- 删除/排除/隐藏 tombstone：不属于云商机缓存，保留最小说明，支持「不静默消失」
CREATE TABLE radar_tender_removed (
  account_key  TEXT NOT NULL,
  id           TEXT NOT NULL,
  reason       TEXT NOT NULL,                 -- deleted|excluded|archived|unarchived|band_reject|unknown
  revision     INTEGER NOT NULL,
  last_title   TEXT,
  removed_at   INTEGER NOT NULL,
  acknowledged INTEGER NOT NULL DEFAULT 0,    -- 用户已查看移除提示
  PRIMARY KEY (account_key, id)
);
CREATE INDEX idx_radar_removed_time ON radar_tender_removed(account_key, removed_at DESC);

-- 团队批注缓存（按 tender 拉取；不替代平台真源）
CREATE TABLE radar_annotation_cache (
  account_key     TEXT NOT NULL,
  tender_id       TEXT NOT NULL,
  id              TEXT NOT NULL,
  author_id       TEXT NOT NULL,
  author_name     TEXT NOT NULL,
  body            TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  edited_at       TEXT,
  source          TEXT NOT NULL,              -- platform | local
  can_edit        INTEGER NOT NULL,
  tender_revision INTEGER NOT NULL,           -- 拉取这批批注时看到的父行 revision
  fetched_at      INTEGER NOT NULL,
  PRIMARY KEY (account_key, id)
);
CREATE INDEX idx_radar_ann_tender ON radar_annotation_cache(account_key, tender_id, created_at DESC, id DESC);

-- 附件缓存索引（字节仍在 agent-data，主进程负责清理与历史可读判定）
CREATE TABLE radar_attachment_cache (
  account_key         TEXT NOT NULL,
  tender_id           TEXT NOT NULL,
  attachment_id       TEXT NOT NULL,
  attachments_version INTEGER NOT NULL,       -- 兼容回退时存 -1 表示 legacy v<version> 键
  path                TEXT NOT NULL,          -- 相对 agent-data 的键
  name                TEXT NOT NULL,
  content_type        TEXT NOT NULL,
  size_bytes          INTEGER NOT NULL,
  downloaded_at       INTEGER NOT NULL,
  last_access_at      INTEGER NOT NULL,
  superseded          INTEGER NOT NULL DEFAULT 0, -- 平台当前 attachments[] 已不含该附件
  archived_owner      INTEGER NOT NULL DEFAULT 0, -- 所属商机归档时置 1，禁自动驱逐
  PRIMARY KEY (account_key, tender_id, attachment_id, attachments_version)
);
CREATE INDEX idx_radar_att_lru    ON radar_attachment_cache(account_key, archived_owner, last_access_at);
CREATE INDEX idx_radar_att_tender ON radar_attachment_cache(account_key, tender_id);

CREATE TABLE radar_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); -- schema_version=1 等
```

> 注释：`radar_tender.payload_json` 只存平台 `Tender` 列表/详情原始 JSON，不存本机批注、草稿、联系人。`hidden` 用于 `band_reject` removed（行仍保留，恢复为 item 时置 0）；`deleted/excluded` 行从 `radar_tender` 删除并进 `radar_tender_removed`（同时按 §7 清该商机附件缓存）。所有缓存表按 `account_key` 隔离；`radar_tender_removed.last_title` 只来自本机已缓存行，unknown id 不伪造标题（契约 §6.5 要求未知名幂等忽略）。

### 2.3 用户数据分桶与迁移状态（agent-data）

**目录布局（保留旧文件字节不变）：**

```text
<dataDir>/agent-data/tender-radar/<principal=OS用户名>/
  personal/store.json                         # 旧桶 = 'local'（原样保留，旧客户端/未登录模式继续用）
  personal/account-migration.json             # {decidedFor, at, decision, fromStoreAt}
  personal/accounts/<accountKey>/store.json   # 新账号桶（与旧 store 同构 + annotationDrafts）
  personal/attachments/...                    # 本机手动附件（现有路径，随所属桶保留）
  privacy/epoch.json, privacy/sessions/*.json # 保留在 OS principal，不按账号重置（契约 §9.11）
  radar-cache/attachments/...                 # 附件字节（见 §7）
```

- `accountKey = platformUserId ?? 'local'`，主进程从 `platform-session.platformUserId()`（`platform-session.ts:471-473`）或 `status().state` 推导；**不把 userId 暴露给渲染层**。
- 为什么选「每账号独立文件」而不是「同一个 store.json 内加 accounts 子键」：旧 `parseLocalStore` 只重建固定顶层字段（`tender-radar-personal-store.ts:102-143`）与渲染层 `normalize`（`surface/personal-store.ts:123-146`）会在旧版本回退写盘时丢掉未知顶层键；独立文件避免旧客户端覆盖新账号桶，也避免单文件 8MB 上限。契约 §9.1 明确允许「文件内分桶，或新桶路径」。
- **旧桶归属**：旧 `personal/store.json` 保持为 `local` 桶，不删除不移动；`shared` 记录（含密封联系人 ref、`privateId` 映射）留在旧桶，任何清理/重建都不动它（契约 §9.1；`tender-radar-personal-store.ts:15-21`；`tender-radar-local-actions.ts:197-214`）。
- **首次登录 APP 内迁移确认**（契约 §9.2，禁止原生弹窗）：登录成功且旧桶存在 `overlays` 或 `manual`，且 `account-migration.json` 没有当前 `decidedFor` 时弹一次 `ConfirmModal` 风格模态（`radar-forms.tsx:87-89`/`shared/feedback`）：
  - 文案：`这台电脑上有 {N} 条本机批注、{M} 条手动商机。要把它们复制到当前账号 {email} 吗？原数据仍保留在本机，复制失败不会删除原数据。`
  - 选项：主按钮 `归属到当前账号`（复制到 `accounts/<accountKey>/store.json`，原 `local` 桶不动；随后按 §6.4 逐条导入可见商机的批注，不导入 manual 商机批注）；次按钮 `仅本机保留`（不复制；当前账号桶初始为空）。
  - 关闭/Esc 视为未决定：不写 `decidedFor`，下次登录再问；点击任一项后写 `account-migration.json`（`{decidedFor: accountKey, at, decision: 'claim_to_account'|'local_only'}`）。若旧桶为空，主进程直接写 `decision:'empty'` 不弹。
  - 复制失败（磁盘/权限）：保留旧桶 + 不写 `decidedFor`，常驻错误卡提示「复制失败，本机数据未变」+ `重试`。
- **账号桶字段**（与 `PersonalStoreData` 同构 + 新增）：
  - `manual`, `shared`, `overlays`, `privacy?`, `isolatedSessions`（现有字段语义不变）。
  - `annotationDrafts`: `Record<tenderId, { annotationId?: string; body: string; updatedAt: string; baseRevision: number }>`（仅账号桶/本地桶；草稿属用户数据，**缓存重建/登出切换都不清**）。
  - `PersonalNote` 扩展（可选 additive，旧记录无字段照常读）：
    - `platformNoteId?: string`（导入成功/`duplicate` 已有 id 时写入）
    - `syncState?: 'local' | 'imported' | 'skipped'`
    - `skipReason?: string`、`importedAt?: string`
    - `anchor?`, `basedOn` 保持本地显示（平台不落库，contract §10.6）。
  - 两层归一化必须同时放行上述字段：渲染层 `surface/personal-store.ts:123-146` 与主进程 `tender-radar-personal-store.ts:208-223`；否则读一次就丢（现状证据同表）。
- **隐私账本**：`privacyRevision/privacyState` 仍在 OS principal 的旧桶或各账号桶顶层？契约 §9.11 要求保留在 OS principal 下不按账号重置；会话守卫读 `personal/store.json` 顶层 `privacyRevision`（`external-service-registration.ts:38-49`）。设计：**隐私字段仍只读写旧桶 `personal/store.json` 顶层**（不复制到账号桶），账号桶只存业务数据；`surface/personal-store.ts` 的 privacy 读写继续走旧路径。这样隔离守卫逻辑零变化。
- **视图快照清理**：`TenderRadarViewSnapshots` 在账号切换/登出时 `clearPrincipal`（现有方法 `tender-radar-local-actions.ts:120`；TTL/上限 `tender-radar-view-snapshot.ts:60-62`）。

### 2.4 批注本地存储与草稿

| 数据 | 位置 | 说明 |
|---|---|---|
| 本机私有批注 | 旧桶/账号桶 `overlays`（`Record<tenderId, PersonalNote[]>`） | 现有 `model.ts:53-60`；新字段 additive（§2.3）；仅本机可见，`containsContactData` 仍拦截（`surface/personal-store.ts:273-275`；`tender-radar-personal-store.ts:212`） |
| 团队批注缓存 | 主进程 SQLite `radar_annotation_cache` | 从 `GET /v1/tenders/:id/annotations` 拉取，记录 `tender_revision`；只作展示与离线只读，不是真源 |
| 批注草稿 | 用户桶 `annotationDrafts[tenderId]` | 输入后 400ms 去抖保存；主进程原子 `mutate`；成功发布/保存后删除；失败/冲突/离线保留；账号切换按桶隔离；缓存重建不触碰 |
| 导入映射 | `PersonalNote.platformNoteId/syncState/skipReason/importedAt` | 落在用户桶；批注正文 `createdAt` 保留原值；`sourceLocalId = note.id` 不改写 |

### 2.5 附件缓存目录与索引

- 新键（相对账号桶）：`radar-cache/attachments/<accountKey>/<tenderId>/v<attachmentsVersion>/<attId>.<ext>`；冻结键部分 `<tenderId>/v<attachmentsVersion>/<attId>.<ext>` 完全一致（契约 §2.1）；`<accountKey>` 是账号隔离前缀，依据契约 §9.4「账号登出/切换清该账号缓存」与 §8.4 #7。
- 回退键（缺 `attachmentsVersion`）：`radar-cache/attachments/<accountKey>/<tenderId>/v<version>/<attId>.<ext>`（与现状键同形，多账号前缀；legacy 模式下账号为 `local` 或当前账号，读取旧路径 `<principal>/radar-cache/attachments/<tenderId>/v<version>/...` 作为一次命中/迁移来源，详见 §7.2）。
- 元数据索引在 `radar_attachment_cache`（§2.2），字节仍在 agent-data（fenced + 审计）；清理通过主进程调用 agent-data delete，不让渲染层遍历文件。

### 2.6 标书项目 `source.accountId` / `snapshot`（详见 §8）

- `ProjectSource`（`apps/desktop/shared/bid-project/project-store.ts:48-53`）扩展为可选字段：`accountId?: string`、`snapshot?: { title?: string | null; buyer?: string | null; deadline?: string | null; tenderVersion?: number | null; fetchedAt?: number | null }`（桌面本地结构，全部可选、可 null，平台不校验；旧项目缺 snapshot 中性降级，详见 §8.1）。
- 读取归一化 `normalizeSource`（`:171-180`）与主进程 `sourceTag`（`chat-session-titles.ts:170-183`）必须保留两字段；缺 `accountId` 的有效归属为 `'local'`。
- `project.json` 继续存 `<documents>/Sparkii/workspaces/bid-writing/<workspaceKey>/project.json`（`apps/desktop/electron/main/workspace.ts:36-45`）；不迁移旧文件。

### 2.7 迁移步骤（按顺序，幂等）

1. **建库/建表**：主进程启动时 `CREATE TABLE IF NOT EXISTS ...`（§2.2），`radar_meta.schema_version=1`。当前仓库无持久化团队商机缓存（`index.tsx:141`），所以无旧云缓存迁移。
2. **账号桶初始化**：首次以某 `accountKey` 活跃时确保 `personal/accounts/<accountKey>/`；旧桶原样不动；落 `account-migration.json` 由首次登录流程写（§2.3）。
3. **归一化放行**：先扩展 `PersonalNote`/`cleanNotes`/`normalize` 放行 additive 字段（§2.3）——**必须早于任何导入写字段**，否则字段落盘后被下一次读取丢弃。
4. **项目字段放行**：扩展 `ProjectSource`/`normalizeSource`/`sourceTag` 保留 `accountId/snapshot`；旧项目读为 `local`，不重写文件（§8）。
5. **附件迁移**（§7.2）：新键优先；缺 `attachmentsVersion` 走回退键；旧路径 `radar-cache/attachments/<tenderId>/...` 只在回退模式下读；成功后按清理策略删旧版本/旧路径（归档商机豁免）。
6. **旧 `cachedTenders`**：已由现有读取逻辑一次性删除（`tender-radar-personal-store.ts:235-246`），无需额外迁移。
7. **回滚**：关闭新功能只影响新读取路径；不清旧桶；不删 `project.json`；`radar-lifecycle.db` 可整文件删除重建（丢的只是可重建云缓存）。

---

## 3. 同步机制

### 3.1 同步桶与 token 选择

- 契约 §6.2 要求客户端按 `(platformUserId, archiveState, includeReject)` 分桶；窗口切换必须用各自 token，否则服务端判 `SYNC_TOKEN_INVALID`（contract §6.1）。
- **桌面 P1 采用单桶 `(accountKey, archiveState='all', includeReject=0)`** 维护完整本地集（已定：平台确认单桶 `archiveState=all` 合法）：
  - `all` = active ∪ archived、绝不含 excluded（contract §3.1#1）；归档/恢复在 `all` 窗口里是 item 更新而不是 removed（`removed` 的 `archived`/`unarchived` 单桶下不发生，§3.4 保留供未来多桶窗口），本地列表 `活跃`/`已归档`/`全部（含归档）` 直接用本地过滤，切换零网络。
  - `includeReject=0` 与现状默认列表一致（现状团队列表不显示 reject；平台默认排除，desktop-spike §1.3）。`band_reject` 变化仍按 removed 处理（§3.4）。
  - 若后续要独立 `archived` 窗口 token（例如只为归档页增量），再按契约桶键新增行，不改变现有表结构。
- `syncToken`/`nextCursor` 都是 opaque（契约 §6.1），主进程**只存/只回传，不解析、不比较大小**。

### 3.2 触发时机、节流与并发

| 触发 | 行为 | 论证/参数 |
|---|---|---|
| 雷达面板挂载/启动 | 立即展示主进程缓存快照（本地 action 查询 SQLite，0 网络）；随后触发一次 delta（若该账号有 token 或首次全量） | 满足「打开即见、离线可用」；现状每次挂载都网络整页拉取（`index.tsx:464-513`） |
| 应用回到前台 / 窗口可见（`visibilitychange` + 主进程窗口 focus/browser-window-focus） | 仅当 `now - last_synced_at >= FOREGROUND_STALE_MS(60_000)` 且窗口可见、已登录、非重建中时触发 delta | 限流避免切窗口/切面板风暴；契约无推送（§1.2），前台补拉是最低延迟手段 |
| 手动刷新按钮 | 强制 delta（跳过 60s 冷却）；若已有同步在飞则**复用同一 Promise**（不另发请求），按钮显示 `同步中…` disabled | 双击/连点刷新只产生 1 次同步；结果成功/失败给 toast/状态条 |
| 定时器（仅窗口可见 + live + lifecycle 模式） | 每 `SYNC_INTERVAL_MS(5*60_000)` 触发一次 delta；窗口隐藏/离线/403/重建中暂停 | 平台变更频率低（归档 sweep 每日、人工写少），无 SSE；5 分钟刷新比现状只靠手动/重挂更及时，又不做秒级轮询；常量便于按生产数据调整（待数据量补核） |
| 用户写成功 | 不触发额外 delta；用写响应最新 `revision` 直接更新缓存行并广播；若响应缺字段（legacy）走详情刷新 | 自己写的变更已在回包里（契约 §3 通用约定）；避免写后立刻拉全量 |
| 建连恢复（从离线转在线） | 若距上次同步 ≥ 60s 触发自动重试一次（退避状态重置） | 断网恢复不自动狂刷；失败状态保留可手动重试 |

并发与幂等：

- 主进程 `RadarSyncCoordinator` 维护 `Map<accountKey, Promise<SyncResult>>` 单飞；同账号并发触发 join 同一 Promise；不同账号互斥由当前活动账号切换 epoch 取消旧任务（见 §3.8）。
- 自动触发冷却：`lastAutoTriggerAt` 30s 内不重复自动触发（手动强制不受限但 join 在飞 Promise）。
- 页面级 epoch：主进程每次同步开始递增 `runEpoch` 并随结果广播；渲染层丢弃旧 epoch/旧账号的响应，不写回当前列表（复用现有 `loadEpochRef` 思路：`index.tsx:158,466`）。
- 写与同步竞态：写成功回填缓存时比较 `revision`，仅当响应 `revision >= 缓存 revision` 才覆盖；delta item 同理（`upsert ... WHERE excluded.revision <= new.revision`）。新增/删除 tombstone 也按 revision 判新旧。

### 3.3 delta 分页与 token 提交时机

主进程同步一次「drain」流程（契约 §6.2）：

1. 取桶状态 `syncState = {syncToken, rebuilding, generation}`。
2. 首请求：`GET /v1/tenders/delta?archiveState=all&limit=100&since=<syncToken 或空>`；首次全量 `since` 省略/空；增量带 token。
3. 每页响应 `{items, removed, nextCursor, hasMore, syncToken}`：
   - 在一个 SQLite 事务里按 `id` + `revision` upsert `items`；按 `removed` 更新/移除/tombstone（§3.4）；更新 `fetched_at`；**不写 `sync_token`**。
   - `hasMore=true`：下一页用 `since=response.nextCursor`；继续循环；`syncToken` 字段忽略（首次为 null / 增量为旧 token 回显，契约 §3.1#2）。
   - `hasMore=false`：在**同一事务**提交本页并 `UPDATE radar_sync_state SET sync_token=response.syncToken, last_synced_at=now, last_full_sync_at=(首次?now:保留), rebuilding=0, last_error_code=NULL`。只有这里能改持久化 token。
   - 若页数上限保护 `MAX_PAGES=1000` 触发：按失败处理，不写 token，显示明确错误（不静默截断）。
4. 任何一页网络失败/403/500/epoch 取消：不写 token，保留已合并的新数据（它们 revision 更新，幂等重放安全），标记 `last_error_code`，UI 保留旧列表并标离线/错误；下次从旧 token 重放会再次收到这些行（已合并的按 revision 幂等覆盖）。
5. 首次全量（`since` 空）：契约保证 `removed=[]`；多页扫描所有可见行；最后 `hasMore=false` 的 `syncToken` 可持久化。首次全量前先把目标 generation 设为 `gen+1`，所有写入带新 generation；成功后在同一事务删除同账号下 `generation < gen` 的行与旧批注缓存（见 §3.5 重建）。
6. 列表分页与增量游标分离：服务端搜索 `GET /v1/tenders` 的 `cursor` 仅存在渲染层搜索态；不写 `radar_sync_state`，不回写云缓存（详见 §9.3）。

### 3.4 `removed` 处置表（契约 §6.5）

| `reason` | 缓存动作 | UI/副作用 |
|---|---|---|
| `deleted` | 从 `radar_tender` 删除；写 `radar_tender_removed(reason='deleted', last_title=旧标题)`；清该商机 `radar_attachment_cache` 行与字节；清 `radar_annotation_cache` | 列表显示移除计数条；若当前选中 → 详情切「内容已下线」；不自动重试；已导入标书项目仍可本地打开 |
| `excluded` | 同 `deleted`，`reason='excluded'` | 文案「平台已排除，不再可见」；后续 GET 404 |
| `archived` | 仅当未来使用 active 窗口时：把行 `archive_state='archived'` 保留 payload；`radar_tender_removed(reason='archived')` 可提示「已移入已归档」；在 P1 `all` 窗口正常情况下不会出现 | 提示「这 1 条商机已归档，可在「已归档」查看」；不清附件缓存 |
| `unarchived` | 同上反方向：行 `archive_state='active'`；清 removed 记录 | 从已归档列表移出，active 可见（若在 `all` 窗口则作为 item 更新出现） |
| `band_reject` | `radar_tender.hidden=1, hidden_reason='band_reject'`；写 `radar_tender_removed(reason='band_reject', last_title)` 供「含归档/已移除」提示；不删 payload（恢复时 item 重置 hidden=0） | 默认列表不再显示；移除提示文案「匹配度变为不推荐，已移出默认列表」；不算删除，不显示「内容已下线」 |
| `unknown`（未来新增） | 若 id 在缓存中存在：移出默认列表并写 tombstone `reason='unknown'`（保留 payload 以便回滚），显示中性「已从平台列表移除（原因未识别）」；若不在缓存：**幂等忽略**（不写 tombstone，不报错） | 契约 §6.5：对未知 id 必须幂等忽略；日志记录 code/reason 供诊断 |

补充：`removed` 的条目与 `items` 共享 revision 窗口；同一页先 upsert items 再处理 removed（按 revision 比较，若 removed.revision < 现有行 revision 说明本地有更新写结果，忽略该 removed，待下次同步纠正）。PlatformOwner 已定：单桶 `archiveState=all` 合法；`removed` 的 `archived`/`unarchived` 在单桶下不发生，本表保留二者用于未来独立 `active`/`archived` 窗口。`band_reject` 与 sweep 归档按契约冻结（reject 也归档、21 行历史 `deadline_passed excluded` 保持 excluded），桌面只按响应 `archiveState/archiveReason` 展示，不自行推断。

### 3.5 `SYNC_TOKEN_INVALID` 与权限收回恢复

**400 `SYNC_TOKEN_INVALID`（契约 §6.1、§4）：**

1. 不重试旧 token（禁止循环）；`RadarSyncCoordinator` 原子清该账号桶：`sync_token=NULL`、`radar_tender`/`radar_annotation_cache`/`radar_tender_removed` 该账号行清空、`sync_state.rebuilding=1`；**不触碰**用户桶（`manual/shared/overlays/annotationDrafts`）、`project.json`、`privacy/*`、旧桶；附件字节暂不批量删（版本化内容缓存；孤立项由 §7 清理策略回收，`deleted/excluded` 已在 §3.4 清）。
2. 渲染层保留上一份内存快照继续显示，标固定状态条 `正在重建本地缓存…`（`StatusSlot`），不清屏、不把旧数据冒充最新；状态条可带 `详情` 看最后一次同步时间。
3. 立即执行一次**首次全量**（`since` 省略）多页 drain；只有 `hasMore=false` 写新 token、`rebuilding=0`；成功后广播全量快照替换，旧内存快照丢弃；失败保留空缓存 + 旧内存快照仅本次会话可见，常驻错误卡（手动 `重试`，最多 2 次自动退避重试：30s、2min；禁止无限循环）。
4. 重建可重入：再次收到 `SYNC_TOKEN_INVALID` 仍按上述流程，不叠加并发（single-flight）。

**403 `FORBIDDEN` / `ACCESS_DISABLED`（契约 §6.3）：**

- 不推进 token；清/隐藏该账号云端缓存（`radar_tender`/`radar_annotation_cache`/`removed` + attachment index/字节，因为整片权限收回不应留可浏览副本）；UI 显示 `当前账号无权查看团队商机` 的持久空态/状态条；本地手动商机仍可用。
- `sync_state.last_error_code='FORBIDDEN'`、清 `sync_token`；恢复权限后（下次前台/手动重试/重新登录）必须走首次全量（无 token），不得复用旧 token。恢复成功后页面回 active。

### 3.6 ETag / 304 使用边界（契约 §6.4）

| 请求 | 是否发 `If-None-Match` | 304 处理 | 禁止事项 |
|---|---|---|---|
| `GET /v1/tenders/:id` 详情 | 仅当本地缓存有该 id 且其 `revision` 已知：`If-None-Match: W/"<revision>"`（与 `If-Match` 同值域） | 使用缓存 payload 更新 `fetched_at`，不当作错误/空数据；若本地无完整 payload 或缓存已被移除则下次不带 `If-None-Match` | 不得用 304 覆盖草稿/关闭编辑；403/404 不会被 304 绕过（服务端先鉴权/可见性，客户端照常处理 403/404） |
| `GET /v1/tenders` 服务端搜索/列表分页 | 仅当渲染层持有**完全相同请求指纹**（查询参数含 cursor/archiveState/q/buyer/deadline 全一致）的上一份响应与 ETag 时携带；切换筛选/cursor/账号立即丢弃旧 ETag | 复用上次该请求的响应数据（同一页同筛选），不写 syncToken，不写云缓存 | 不得跨 cursor/跨账号/跨权限复用到 304；不得把 304 当「列表为空」 |
| `GET /v1/tenders/delta` | P1 默认**不带** `If-None-Match`（可选优化）；若后续启用，只对相同 token+参数+账号且持有上次响应摘要时携带 | 视为「该请求无变化」：保持 token 与本地数据，仅更新 `last_synced_at`；不得因 304 推进/清 token | 不得用 ETag 替代 `hasMore/syncToken` 语义 |
| 写接口响应 | 不发送 `If-None-Match`；读取响应头 `ETag: W/"<revision>"` 可选校验与 body revision 一致 | 以 body `revision` 为准回填；头不一致记日志（不改状态） | 不缓存写响应做 304 |
| `GET /v1/tenders/:id/timeline` / annotations | P1 无 ETag（已定），不发送 | — | 不自行猜测 ETag；批注列表按父行 `revision` 联动拉取（§6.5） |

### 3.7 离线 / 断网 / 失败重试与界面状态

**主进程同步状态**（`radar_sync_state`/内存）与渲染层显示：

| 状态 | 触发 | 列表/状态条 | 重试策略 |
|---|---|---|---|
| `syncing` | 同步进行中 | 顶部 ticker 点/文案 `同步中…`（现有 ticker `index.tsx:1448` 可扩展） | — |
| `synced` | 最近一次成功 | `已同步 · 最后同步 {MM-DD HH:mm}` | — |
| `offline_stale` | 网络无响应（`TRANSPORT_ERROR`/`TIMEOUT`/`CONNECTOR_IO`）或 5xx | 固定状态条 `离线 · 显示 {MM-DD HH:mm} 的本地缓存`；列表保留缓存行（**修掉现状失败清空团队行** `index.tsx:495-508`） | 自动退避重试 30s→2min→10min（最多 3 次），之后仅手动 `刷新` 或回前台触发 |
| `auth_required` | 401 `AUTHENTICATION_REQUIRED`/`PLATFORM_SESSION_EXPIRED` | `平台登录已失效，请重新登录` + 持久提示；列表只读缓存标离线/过期 | 不自动重试；引导设置页登录（现有平台状态流） |
| `forbidden` | 403 `FORBIDDEN`/`ACCESS_DISABLED` | `当前账号无权查看团队商机` 空态/状态条；本地 manual 仍可用 | 不自动重试；权限恢复后首次全量（§3.5） |
| `rebuilding` | `SYNC_TOKEN_INVALID` 全量重建 | 固定状态条 `正在重建本地缓存…`，旧内存快照仍可看（标「上次数据」） | 重建失败最多 2 次自动，之后手动 |
| `rate_limited` | 429 | toast/状态条 `操作太频繁了，请稍后重试`（沿用 `CODE_COPY.RATE_LIMITED` `api-client.ts:320`）；保留缓存 | 尊重 `Retry-After`（主进程已解析 `retryAfterMs`，`external-service.ts:763-766`） |
| `validation_error` | 400（非 token） | 常驻错误条显示原因；不重试 | 手动修正/升级客户端 |
| `legacy` | 旧服务端探测失败 | 不显示已同步/缓存状态；保留旧整页加载与错误提示 | 手动刷新可重新探测 |

重试分层：
- 主进程 HTTP 传输已对 429/5xx 做最多 2 次重试（`external-service.ts:730-780`；仅 GET 或带 `Idempotency-Key` 的写可重试 `:735`）。同步协调器在其外只对**同步 GET**做上述退避；对写请求不额外自动重试（由用户点重试或库内同 key 重试；见 §5.4）。
- 离线时前端不清缓存、不清选中、不清草稿；列表筛选仍作用于缓存行；顶栏状态点/ticker 表明「离线」。

### 3.8 跨账号切换与登出清理

- **账号切换检测**：主进程监听平台状态/用户改变（`platform-status` 事件现有渲染层监听 `index.tsx:1230-1242`；主进程可扩展事件携带 `accountKey` 变更或在 local action 响应里带 `accountKey`）。变化时：
  1. `RadarSyncCoordinator` 递增 epoch 并 abort 旧账号在飞同步/请求；
  2. 渲染层清空 `items/selected/analysis/notes`、编辑草稿缓冲、`TenderRadarViewSnapshots`（`view.clear`，现有 action `tender-radar-local-actions.ts:94-96`）；切换项目列表缓存账号前缀（§8.2）；
  3. 新账号从自己的桶读缓存/首次全量；绝不显示上一账号的 `manual/shared/overlays`/附件缓存（契约 §8.4 #7）。
- **登出**（`platform-session.ts:848-890` 现状只清票/settings）：
  - 主进程收到登出/live→loggedOut：停止同步；清当前账号的可重建云缓存（`radar_tender`/`radar_annotation_cache`/`radar_tender_removed`/`radar_sync_state` 该账号行 + 该账号附件字节与索引，契约 §9.4「账号登出/切换清该账号缓存」）。
  - 用户数据（账号桶 + 旧桶 `manual/shared/overlays/annotationDrafts`）**不删除**但不可见；重新登录同账号可恢复；其他账号/未登录看不到（未登录只读 `local` 旧桶）。显式「同时清除本机数据」才删账号桶（本设计留设置入口，P1 不新增 UI 也可通过登出后手动清理；列 §11.3 可选）。
  - 旧桶 `local` 始终保留（契约 §9.1）；`privacy/epoch.json`、`privacy/sessions/*`、`privacyRevision` 保留在 OS principal 不按账号重置（契约 §9.11；`external-service-registration.ts:24-25,38-49`）；`TenderRadarViewSnapshots` 清空（`tender-radar-local-actions.ts:120`）。

---

## 4. 读路径与错误码映射

### 4.1 读来源规则

| 读取 | 来源 | 刷新/条件 |
|---|---|---|
| 默认列表（活跃/已归档/全部（含归档）） | 主进程 SQLite 缓存（按 `accountKey` + `archiveState` 本地过滤；`hidden=0`）；legacy 模式回退 `GET /v1/tenders` 整页 | 挂载/前台/手动/定时 delta；不因 `GET /v1/tenders` 普通分页改写缓存 |
| 服务端搜索（`q/buyer/deadlineFrom/deadlineTo`） | `GET /v1/tenders` keyset 分页 | 搜索态独立；不改 token；见 §9.3 |
| 详情 | 先展示缓存中的行（含归档/tombstone 判断），再 `GET /v1/tenders/:id`（带 `If-None-Match: W/"<revision>"`） | 200 更新缓存/详情；304 用缓存；403/404 更新状态（§4.2） |
| 原文 `/document`、时间线 `/timeline`、相似案例 `/similar` | 详情打开/切 tab 时按现有方式取；归档行仍 200 | `/timeline` 新 kind 需扩展 normalize；`/document`、`/similar` 归档仍读（契约 §7.2） |
| 团队批注 | `GET /v1/tenders/:id/annotations?limit=50&cursor=` | 父行 revision 变化或打开批注 tab 时拉取（§6.5） |
| 团队附件 | 本地缓存命中 → 否则 `GET /v1/tenders/:id/attachments/:aid` | 键按 `attachmentsVersion`（§7） |
| 标书导入判重/项目列表 | 本地 `project.json` 扫描/缓存，0 网络（§8） | 不调用 tender 接口 |

### 4.2 HTTP / 错误码 → Desktop 映射（契约 §4）

| HTTP / `error.code` | 触发场景 | Desktop 呈现（APP 内） | 是否重试 |
|---|---|---|---|
| 200（active/archived） | 详情/子资源 GET | 正常渲染；archived 加归档只读态 | — |
| 304 | 详情/搜索条件请求命中 | 用本地缓存；不改 token、不重试 | — |
| 400 `VALIDATION_ERROR` | 参数/If-Match 格式/note 超 4000/批注超 20k 或 1000/缺 Idempotency-Key | 常驻错误条/DecisionCard 显示原因（如 `批注正文需为 1–20000 字` / `结果说明不能超过 4000 字`）；保留输入 | 否 |
| 400 `SYNC_TOKEN_INVALID` | delta token 失效 | 走 §3.5 首次全量重建 | 否（不重试旧 token） |
| 401 `AUTHENTICATION_REQUIRED` | 平台票失效 | 持久提示 `平台登录已失效，请重新登录`；保留本地数据；引导登录 | 否 |
| 403 `FORBIDDEN` | 无雷达读权限 / 非作者改删批注 / 非 owner 改状态 / 权限收回 | 列表同步 403 → §3.5 清缓存+重置 token、`当前账号无权查看团队商机`；详情 403 → `无权查看这条商机` 页；写 403 → 常驻错误卡，不重试 | 否 |
| 403 `ACCESS_DISABLED` | 部署关闭客户端接入 | 沿用现状提示（`api-client.ts:90-91`），不重试 | 否 |
| 403 `CLIENT_UPGRADE_REQUIRED` | 旧客户端导出签发被拒 | 沿用现状提示升级（契约 §4） | 否 |
| 404 `NOT_FOUND` | 不存在/excluded/软删；superseded 附件；已软删批注；不可见 tender 的批注 | 若当前行在缓存中 → 转 tombstone 并显示**内容已下线/不可见**（不是网络错）；若查询前就无缓存 → 空态 `平台已不提供这条商机（已删除或不可见）`；附件 404 → `平台未提供该附件（已下线或已被替换）`；不显示「请检查网络」 | 否 |
| 409 `REVISION_CONFLICT` | 写 | §5.3 冲突卡：合入 `current`（认领人显示名优先 `current.claimedByName`）+ 至多刷新一次详情；保留草稿；不自动重放 | 仅用户重新确认 |
| 409 `TENDER_ARCHIVED` | 归档行禁止写 | 切归档只读态 + 常驻卡 `这条商机已归档，仅支持结果回填、批注、反馈与导出；本次操作没有提交` | 否 |
| 409 `TENDER_DELETED` | 新接口/带 If-Match 命中软删 | tombstone + 清附件缓存 + 详情「内容已下线」；已导入项目仍可打开 | 否 |
| 409 `IDEMPOTENCY_CONFLICT` | 同 key 不同请求 | 常驻错误 `请求标识冲突，本次操作没有提交`；用户重新发起用新 key | 否（不自动） |
| 409 `CONFLICT`（旧语义） | 已被他人认领/tenderVersion 非当前/不可重试/excluded | 沿用旧提示 `这条商机已被其他人更新，请刷新后重试`（`api-client.ts:315`）+ 刷新一次；不循环 | 否 |
| 409 `RESULT_NOT_EXPORTABLE` | 分析不可导出 | 沿用现状提示原因（`CODE_COPY` 可扩展） | 否 |
| 428 `PRECONDITION_REQUIRED` | 新接口缺 If-Match（应是客户端 bug/状态漂移） | 常驻卡 `需要先刷新这条商机再操作`，先刷新详情一次，不自动重发写；记诊断 id；若响应携带 `current`，认领人显示名同样优先 `claimedByName`（§5.3） | 仅用户重新确认 |
| 429 `QUOTA_EXCEEDED` | 配额/预算 | 沿用现状（`api-client.ts:316`；详情已有 quota 文案） | 否 |
| 429 `RATE_LIMITED` | 频率限制 | 沿用 `操作太频繁了，请稍后重试`；保留输入/缓存 | 退避/手动 |
| 5xx `SERVICE_UNAVAILABLE`/`INTERNAL_ERROR` 等 | 平台错误 | 状态条/持久错误 `平台服务出错（HTTP 5xx，码），可以稍后重试`；**不冒充网络错误**（现状 `describeFailure` 已区分，`api-client.ts:371-403`）；保留缓存 | 退避/手动 |
| 410（服务端不下发） | 契约明确不用 410 | 若意外收到按 `404 NOT_FOUND` 处理为内容已下线 | 否 |
| 本地 `TRANSPORT_ERROR`/`TIMEOUT`/`CONNECTOR_IO` | 本机没拿到响应 | `连不上招标雷达平台` / `请求超时`；保留缓存标离线；只有这一类叫网络问题 | 自动退避/手动 |

**错误链条修复落点（现状把 `error.code`/`current` 丢掉，必须一起改）：**

1. 主进程 `external-service.ts:762-782`：对 `status >= 400` 解析响应 JSON 信封（`result.data`），把 `{code,message,current,status,requestId}` 带进 `ConnectorRequestResult.error`；保留 401/403/ACCESS_DISABLED/404 纯文本特判；409 不重试（现逻辑 `retryable = 429 || >=500` 已正确）。
2. IPC 类型 `apps/desktop/electron/preload/api-types.ts:100-101`：error 增加 `current?: unknown`（仅业务摘要对象，无密钥）。
3. 渲染层 `api-client.ts:68-103`：`GATE_COPY`/`known` 增加 `REVISION_CONFLICT`、`TENDER_ARCHIVED`、`TENDER_DELETED`、`PRECONDITION_REQUIRED`、`SYNC_TOKEN_INVALID`、`IDEMPOTENCY_CONFLICT`；`errorCode` 保留服务端 code/message/status 并挂 `current`；`CODE_COPY` 增对应人话（不能落成未知错误/网络错误）；`describeFailure` 对这些码返回 `retryable:false` 并保留 `current`（可扩展 `FailureCopy.current`）。
4. `TenderRadarError`（`packages/connectors/src/tender-radar/types.ts:63-85`）：增加新 code 联合成员与可选 `current?: TenderConflictCurrent`、`status` 已有；`client.ts:61-66` `ERROR_CODES` 与 `:170-190` `mappedError` 读 `nested.current`；`normalize.ts` 新增 delta/annotation 解析。
5. 渲染层 detail/list 使用统一 `describeFailure` + 新错误组件（§9.2），不再把 404/409 落成 `CONFLICT`/`NOT_FOUND` 旧一句文案（现状 `api-client.ts:314-315`）。

### 4.3 归档商机在列表/详情/附件/时间线/L3 的呈现与操作矩阵

**列表：**

- 生命周期分段 `活跃`（默认，`archiveState=active`）/`已归档`（`archiveState=archived`）/`全部（含归档）`（`archiveState=all`；不含 excluded/已删除）。
- 归档行：标题旁 `已归档` 徽标；meta 行 `归档于 {archivedAt 本地时间} · {原因}`，原因文案 `截止已过（自动归档）` / `管理员归档` / `平台未说明归档原因`；排序沿用现有本地排序 `model.ts:146-172`；不显示「生成详评/认领/状态」等快捷动作（现状列表本来只有打开/打开已导入：`radar-list.tsx:38-40`）；保留 `已导入标书 · 打开`（本地打开，§8）。
- 归档空态：`还没有归档商机` + 小字 `商机截止 7 天后会自动归到这里，仍可查看详情和附件。`（`deadline` 为空永不自动归档，契约 §7.1）。

**详情（`RadarDetail` 新增只读态，不改现有路由）：**

- 归档固定横幅（保留在流内固定位置，不挤压正文高度变化）：`已归档 · {archivedAt} · {reason}` + 说明 `仍可查看详情、原文、附件与时间线；可回填中标结果、追加批注、提交反馈和导出；不能认领、推进状态或生成新详评。`
- 操作矩阵（本地先禁用 + gate 不发请求；服务端仍权威）：

| 入口（现有落点） | 归档态 | 本地文案/行为 |
|---|---|---|
| 认领/取消认领（`radar-detail.tsx:683`） | **禁** | 按钮 disabled + 文本 `已归档 · 不能认领`/`已归档 · 不能取消认领`；`onClick` 受 gate 拦截，请求数 0；tooltip `归档商机仅支持只读查看与结果回填` |
| 生成/重新生成详评（`:687`） | **禁** | disabled，标题 `已归档商机不能生成新详评`；不发 POST、不扣配额 |
| 状态选择器（`WhoFollows` `:126` / 下一步 `:695`） | 仅 `won`/`lost` 可选；`new/following/paused` disabled | 选择 `已中标`/`未中标` → 弹 `回填中标结果` 确认（含可选结果说明 ≤4000 字）；选择其它被禁项无反应；文案 `归档商机只能回填中标或未中标结果` |
| 取消既有分析（`:135`? 实际 actions.cancel 由 `radar-detail` 调） | 允许 | 保留按钮；服务端允许（契约 §7.2） |
| 提交反馈（`worthwhile`） | 允许 | 保留；成功 toast `感谢反馈，已记录` |
| 导出简报 / 下载导出 | 允许 | 保留；成功流程不变（`index.tsx:869-884`、`:1581`）；响应回填 revision |
| 上传/新增附件 | **禁** | 现有团队详情无上传按钮，私有共享走的 `share` 仅在私有行；归档行不展示任何上传/共享入口 |
| 批注新增/编辑/软删 | 允许 | 见 §6；归档仍可批注 |
| 读详情/原文/附件/时间线/历史 L3/相似案例 | 允许 | 全部保留；附件缓存/下载只读 |
| 导入到标书写作 `bidSlot` / 已导入打开 | 允许 | 保留；归档 `GET /v1/tenders/:id` 200 使导入可用；已导入打开零网络 |

**附件：** 归档行可下载（服务端 200）；本地缓存命中优先；`superseded` 附件服务端 404 时若本地有旧版本副本则展示 `本机已下载副本（平台已替换/清空）` 可打开/保存，否则显示 `平台已清空该附件，无法重新下载`（不是网络错误）。详见 §7.3。

**时间线：** 归档行 `GET /v1/tenders/:id/timeline` 200；按服务端 `occurredAt DESC, id DESC` 渲染，不本地重排；新增 kind 渲染：
- `annotation`：标题 `团队批注`，显示 `actorName`/`detail`/`已编辑` 徽标；
- `feedback`：`详评反馈`（verdict 中文 `值得/不值得`）；
- `export`：`导出简报`（格式/操作者）；
- `attachment`：`附件更新`（名称/解析状态；superseded 标 `已替换`）；
- `archived`/`restored`：`商机已归档`/`商机已恢复`（原因/原因文字）；
- `released`：`已取消认领`；
- 未知 kind：不丢弃整条，用 `kind` 原值降级 `时间线事件`（修复 `normalize.ts:233-257` 目前只认 `TIMELINE_KINDS` 白名单会吞新事件；`types.ts:293` 联合类型需要扩展）。
- 现状渲染 `buildChangeFeed`/`followersOf`（`radar-detail.tsx:604,695`）需消费新 kind 的 `actorName/payload/edited`；旧事件兼容。

**历史 L3：** 归档行仍可读 `GET /v1/analyses/:id`、导出、文档；只在点击「生成团队详评」时被本地闸门挡住（服务端返回 `TENDER_ARCHIVED` 同样兜底）。

### 4.4 软删 / excluded / removed 在桌面的处理（不静默、不假报网络错）

1. **delta `removed`**（§3.4）写入 `radar_tender_removed`；主进程广播 `radar-cache-changed`（含 `removedCount`）。
2. **列表**：
   - 移除计数固定条（固定在列表顶部预留位置/状态条）：`有 {N} 条商机已删除或不可见 · 查看`（点击打开已移除视图；右侧 `关闭` 记 `acknowledged=1`）。
   - 已移除视图（列表内切换，不新增路由）：每行显示 `last_title`（没有则为 `未知商机（{id 前 8 位}）`） + 标签 `已删除`/`平台不可见`/`已移出默认列表（匹配度）` + 时间；无打开按钮，仅提示 `已导入的标书项目不受影响，可在标书写作打开`。
   - 若当前页有行收到 removed：该行**原位**变为禁用形态 `已删除 · 不可再操作`（直到下次列表刷新），不无声消失。
3. **详情**：
   - 当前选中收到 removed 或详情 GET 返回 404：切换为「内容已下线」面板：
     - `deleted`：标题 `内容已下线`，正文 `这条商机已从平台删除，无法继续查看或操作。已导入的标书项目仍可在本机打开。` 按钮 `返回列表` / `打开标书项目（本机）`（若已导入）；
     - `excluded`：正文 `平台已将这条商机排除，不再对桌面可见。`；
     - 无 tombstone 原因的 404：正文 `平台已不提供这条商机（已删除或不可见）。`；
     - 不显示「重试」/「检查网络」，不调用 `TRANSPORT_ERROR` 文案。
   - 403 详情：`无权查看这条商机` + `当前账号没有雷达读权限，或权限已被收回。`，操作 `返回列表`、`重新检查`（重发一次详情 GET，非循环）。
4. **缓存清理**：`deleted/excluded` 清该商机附件字节+索引+批注缓存（契约 §6.5）；已导入标书项目保留（项目文件与 `source.snapshot` 在本地，不依赖云缓存）。
5. **同步/通知**：不把 removed 当网络错误；若同时网络失败，两条状态分开（离线状态条 + 移除计数条）。

---

## 5. 写路径

### 5.1 写接口清单与客户端义务

| 动作 | 端点 | If-Match | Idempotency-Key | 成功回包须消费 | 归档态 | 现状调用/守卫 |
|---|---|---|---|---|---|---|
| 认领 | `POST /v1/tenders/:id/claim` | 可选；lifecycle 下带 `W/"<revision>"` | 可选（桌面仍带现有 `id('claim')`） | `revision/attachmentsVersion/archiveState/archivedAt/archiveReason` + claim 字段 | 禁 | `index.tsx:983-986`；仅 `busy` |
| 释放 | `DELETE /v1/tenders/:id/claim` | 可选；带 | 可选（现有 `id('release')`） | 同上 + `{released}` | 禁 | `index.tsx:983-986`；仅 `busy` |
| 改状态/结果回填 | `POST /v1/tenders/:id/status` | 可选；带 | 可选（现有 `id('status')`） | 同上 + `{status,ownerUserId,note,updatedAt}` | 仅 `won/lost` + note | `index.tsx:987-996`；`exactKeys(['status'])` 拒 note；仅 `busy` |
| 生成分析 | `POST /v1/tenders/:id/analyses` | 可选；带父 tender revision | 现有 `id('analysis')` 24h 幂等 | 现有响应 + `revision`/archive 字段；body `tenderVersion` 用 `contentVersion`（数值=现有 `version`），不得用 `revision` | 禁 | `index.tsx:885-951`；已有 `submittingRef` |
| 取消分析 | `POST /v1/analyses/:id/cancel` | 可选；父 tender revision | 现有 `id('cancel')` | 现有响应 + `revision` | 允许 | `index.tsx:953-981`；已有 `cancelPendingRef` |
| 反馈 | `POST /v1/analyses/:id/feedback` | 可选；父 tender revision | 现有 `id('feedback')` | 现有 + `feedbackId`（真行 id；旧 `id` 沿用原样）、`revision` | 允许 | `index.tsx:998-1006`；仅 `busy`/`feedbackSent` |
| 导出签发 | `POST /v1/analyses/:id/export` | 可选；父 tender revision | 可选（桌面带 `id('export')`） | 现有 + `exportId`、`revision` | 允许 | `index.tsx:869-884`；仅 `busy` |
| 共享商机/上传（私有行） | `POST /v1/uploads`、`POST /v1/opportunities` | N/A（新 tender） | 现有固定 key `id('upload')`/`share-${id}` | `revision/archiveState`（opportunities） | 不适用 | `index.tsx:1080-1097`；仅 `busy` |
| 新增团队批注 | `POST /v1/tenders/:id/annotations` | **强制** | **强制** | 批注对象 + `revision/attachmentsVersion/archiveState/...` | 允许 | 新接口 |
| 编辑团队批注 | `PATCH /v1/annotations/:id` | **强制**（父 tender revision） | **强制** | 完整批注 + `revision` | 允许 | 新接口 |
| 软删团队批注 | `DELETE /v1/annotations/:id` | **强制** | **强制** | `{id,deletedAt,revision}` | 允许 | 新接口 |
| 批量导入本机批注 | `POST /v1/annotations/import` | 不需 | 可选（整批；桌面每批生成 key） | `{imported,importedItems:[{sourceLocalId,id}],skipped,revision}`（`importedItems` 为 platform addendum） | 允许 | 新接口 |

说明：`If-Match` 一律 header，**不进 body**；旧接口 body 键集合不变（contract §8.4 #2）。`Idempotency-Key` 现有连接器已支持 `idempotencyKey` 字段并写入 header（`packages/connectors/src/tender-radar/types.ts:15,25`；`external-service.ts:619`）。主进程 `exactKeys` 需放行 `note`（现状 `external-service-registration.ts:308` 仅 `['status']`），并校验 `note` ≤4000 字符串；`writeConfirmCopy` 的 status 文案「只改这一个字段」需同步改（`model.ts:1425`）。本地 `status.note` 4000 校验 + 提醒保留（§5.6）。工具写通道的 `If-Match`/`Idempotency-Key` 按方案 A 在主进程注入（§5.7）。

### 5.2 `If-Match` 来源、捕获与回填

- **来源**：所有团队写都在详情页发起（现状 `detailActions` `index.tsx:1377-1395`）；取 `selected.revision`（详情加载/304 后以最新 `Tender.revision` 为准）；若详情尚未刷新但缓存行有 revision，则取缓存行 `revision` 并在确认弹窗里标 `基于缓存版本 r{rev}`。列表行不发起写。
- **捕获时机**：打开确认弹窗（`pendingWrite` 或分析确认/批注发布模态）时把 `expectedRevision = target.revision`、`expectedArchiveState = target.archiveState` 存入待写对象；在用户点确认前，**不因后台 delta 或详情刷新改 `expectedRevision`**。
- **弹窗打开期间版本前进**：若缓存收到同 id 更高 revision，模态内出现一行提示（不自动改提交值）：`平台已有新版本（r{old}→r{new}）；确认后将按 r{old} 校验，如提示冲突请刷新后重试。` 用户仍可取消；不自动把用户操作应用到没看过的新状态。
- **格式**：`If-Match: W/"<expectedRevision>"`（契约 §3 唯一格式，`W/"123"`；不支持 `*`/强 ETag/十进制裸值）。封装 `formatIfMatch(revision)`；`TenderRadarWriteOptions` 增 `ifMatch?: string`（`types.ts:6-10`），`writeRequest` 合并 header（`client.ts:392-399`），`uploadAttachment` 现在覆盖 headers（`client.ts:340-343`）需改合并并保留 `If-Match`（虽然上传不写已有 tender，仍保证通用）。
- **legacy 模式**：`target.revision` 缺失时不带 `If-Match`，不显示版本提示；走旧 409/404 语义。
- **成功回填**：写响应回来（任何成功 2xx）：
  1. 解析 `revision` 与 `attachmentsVersion/archiveState/archivedAt/archiveReason`（契约 §3 通用约定）；若缺（legacy/old response）保持旧逻辑不报错。
  2. 主进程缓存 `upsert` 该 id：`payload` 合并响应对象对应字段（claim → `claim`；release → 删 `claim`；status → `followUp`；分析/反馈/导出更新对应状态与父行 revision；批注写同时更新批注缓存与父行 revision/archive 字段），仅当响应 revision ≥ 缓存 revision 时覆盖 revision/归档字段。
  3. 广播 `radar-cache-changed`；渲染层 `updateItem`/`replaceSelected` 更新列表与详情，关闭确认模态并清对应草稿（只有成功才清批注草稿）；toast 结果（如 `已认领`/`已更新`/`批注已发布`）。
  4. `ETag` 响应头可选校验与 body revision 一致；不一致仅记日志，以 body 为准。
- **版本字段口径（已定）**：`revision` 只用于 `If-Match`/`ETag`/delta 与冲突判定；分析请求 `tenderVersion` 取 `contentVersion`（数值等于现有 `version`）；附件缓存键 `attachmentsVersion` 优先、缺字段回退 `v<version>`（§7.1）。保留断言「`tenderVersion != revision`」。

### 5.3 428 / 409 的 APP 内处理（禁止系统原生弹窗，不自动重试）

所有提示走 `shared/feedback`（`apps/desktop/shared/feedback/index.tsx:1-36`）与现有 `ConfirmModal`（`components/radar-forms.tsx:87-89`）；主进程不再弹任何 dialog（历史注释：`external-service-registration.ts:335-342`）；`state-banner` 只放常驻错误（契约 §9.7）。

| 错误 | 合并本地行 | 用户看到（文案草案） | 按钮 | 后续 |
|---|---|---|---|---|
| 409 `REVISION_CONFLICT` | 用 `error.current` 精确字段（`id/revision/contentVersion/attachmentsVersion/archiveState/archivedAt/archiveReason/deadline/followUpStatus/claimedBy/claimedByName/title/updatedAt/deletedAt`）patch 缓存行与详情展示；保留本地输入/草稿；触发至多 1 次 `GET /v1/tenders/:id`（`If-None-Match: W/"<current.revision>"`）补全详情；若 404 → 走 deleted | 常驻 `DecisionCard`（`tone=error`）：标题 `这条商机已被其他人更新`；明细 `最新版本 r{current.revision} · 状态 {状态中文} · 认领：{claimedByName 优先；缺键回退短 id /「已认领（其他成员）」；claimedBy 空显示「未认领」} · 更新于 {formatWhen(updatedAt)}`；正文 `你的操作没有提交，输入和草稿已保留。` | `刷新最新`（主动作，重新拉一次详情并刷新界面，不自动提交） / `取消`（手动关闭，保留输入） | 用户点 `刷新最新` 后需自己重新点操作/确认（新 `Idempotency-Key`）；**绝不自动重放原请求**；若 current.deletedAt 非空改走 TENDER_DELETED |
| 409 `TENDER_ARCHIVED` | 用 `error.current` 置 `archiveState='archived'` 并更新归档字段；若缺 current 刷新详情 1 次 | 切归档只读态；常驻 `DecisionCard`：标题 `这条商机已归档`；正文 `归档后仅支持结果回填、追加批注、提交反馈与导出；{动作名}没有提交。`（动作名映射：认领/取消认领/更新状态/生成团队详评/上传附件） | `知道了`（关闭卡，保持只读态） / `返回列表` | 不重试；按 §4.3 禁用对应入口；`won/lost` 回填仍可用 |
| 409 `TENDER_DELETED`（或旧路径 404） | 写 `radar_tender_removed(reason='deleted')`；删 `radar_tender` 行；清附件字节+索引+批注缓存；广播刷新；保留本项目 `project.json` | 详情切「内容已下线」：`这条商机已从平台删除，无法继续操作。已导入的标书项目仍可在本机打开。`；列表移除计数条 +1 | `返回列表` / `打开标书项目（本机）`（若已导入） | 不重试；不假报网络错 |
| 428 `PRECONDITION_REQUIRED` | 无（不合并）；触发 1 次详情刷新拿最新 revision；若响应带 `current`，认领人显示名按 `claimedByName` 优先、缺键回退短 id/「已认领（其他成员）」 | 常驻卡：标题 `需要先刷新这条商机再操作`；正文 `这次操作没有提交。请刷新最新内容后重新确认。`；记诊断 id（`requestId`） | `刷新最新`（重新拉详情）/ `取消` | 不自动重发写；属于客户端状态漂移，日志上报 |
| 409 `IDEMPOTENCY_CONFLICT` | 无 | 常驻卡：`请求标识冲突，本次操作没有提交。`正文 `请重新发起这次操作。` | `知道了` / `取消` | 不自动；用户重新点击会用新 key |
| 403 `FORBIDDEN`（非授权/非作者/非 owner） | 无；若为批注写且提示非作者，刷新批注列表重算 `canEdit` | 常驻卡：标题 `没有权限执行这次操作`；正文用服务端动作语义（`当前账号无权修改这条批注` / `只有认领人或管理员可以更新这条商机` / `当前账号没有操作团队商机的权限`） | `关闭` | 不重试 |
| 400 `VALIDATION_ERROR` | 无 | 常驻错误条/卡显示人话原因；保留输入 | `关闭` / 改完重试（新 key） | 不自动 |
| 429 / 5xx / 网络失败 | 无（保留缓存与草稿） | 常驻错误条 `提交失败：{原因}；{下一步}`（例 `平台服务出错（HTTP 503），稍后重试`）；网络失败用离线文案 | `重试`（同一请求体复用同一 `Idempotency-Key`，见 §5.4）/ `关闭` | 自动最多由传输层/退避；不产生第二条提示 |

**冲突合并原则**：`error.current` 只覆盖服务端事实字段；不覆盖正在编辑的 `draft/anchor/editing`（现有批注草稿 state：`radar-detail.tsx:422-424`）与本地 `notes`；列表当前选中项、侧栏、筛选不因 409 重置。

### 5.4 `Idempotency-Key` 与防连点（否定式验收核心）

**键生成规则**：

- 渲染层 `WriteGate`（新 hook/模块）按 `intentKey = "{action}:{targetId}"` 同步 `Map<string, {key, promise}>` 占位：
  - 入口（按钮 `onClick`/modal `onConfirm`/select change 触发的 `requestWrite` 或直接 `runWrite`）第一行同步 `if (gate.has(key)) return gate.get(key).promise`，否则生成一次 `crypto.randomUUID()` 作为本次尝试的 `idempotencyKey`，set 占位，`finally` 释放。
  - 同一尝试内的传输层重试复用同一个 `Idempotency-Key`（现有 `external-service.ts:735`：带 `idempotencyKey` 才允许重试，header 在 `:619` 写入）。
  - 成功后释放；用户再次主动操作（即使同 body）生成新 key（契约 §5.7「每次用户确认写操作生成新 UUID」）。
  - 失败后用户点 `重试` 且请求体/目标未变：复用失败的 key（网络超时无法确认服务端是否已提交，重放同 key 可返回首次结果，避免重复 follow_up/批注）；若用户改了 body/目标或重新确认 → 新 key。
- 每个写入口都必须过 `WriteGate`：`claim`/`release`/`status`/`feedback`/`export`/`cancel`/`generate`/`share`/`saveManual`/`saveNote`/`deleteNote`/新批注发布/编辑/删除/导入，以及模态确认按钮。已有 `submittingRef/cancelPendingRef`（`index.tsx:149-150`）与 `bid-importer` 守卫（`bid-import.ts:400-420` 等）保留并与 gate 合并；缺口项（`claim/status/feedback/export/share/saveNote/deleteNote` 现状仅 `busy`：`index.tsx:983-1006,869-884,1080-1097,856-868`）全部补同步占位。
- 按钮 `disabled` 只做视觉反馈（`busy` 仍可保留），**请求路径上的控制是 gate**（依据证据规则 §4「不可用≠置灰」`docs/design/evidence-rules.md`）。
- 模态确认：`onConfirm` 先走 gate（同步占位）再关闭模态/发起请求；现状 `onConfirm` 先 `setPendingWrite(null)` 再 `void runWrite(pending)`（`index.tsx:1574`），异步 state 更新前双击会发两次，必须修。
- 否定式断言（实现时测试）：同一拍对同一写入口触发 N 次（N=2/3/10，含双击 modal 确认、连点 select 改值确认、批注发布双击）→ 底层 transport 上该 action 请求数 === 1，且 `Idempotency-Key` 只出现 1 个；收到 409 后该 action 请求数仍 === 1（无自动重试）；等 promise settle 后再次点击 === 再 +1（gate 释放）。

### 5.5 传输链与白名单修复清单（配合 §4.2）

1. `packages/connectors/src/tender-radar/types.ts:6-10` `TenderRadarWriteOptions` 增 `ifMatch?: string`；`:63-85` `TenderRadarError` 增 `current?` 与新 code 联合。
2. `packages/connectors/src/tender-radar/client.ts:392-409` `writeRequest` 合并 `If-Match` 头；`:338-343` `uploadAttachment` 合并而非覆盖 headers；`:61-66` `ERROR_CODES`、`:170-190` `mappedError` 支持新 code + `current`；`:148-168` 共享商机白名单不动。
3. `apps/desktop/agents/tender-radar/surface/api-client.ts:135-165` `wire` 已透传 headers（只删 `signal`），保留；`:68-115` `errorCode` 保留服务端 code/message/status/current、不把未知 409 压成 `CONFLICT`；`:310-330` `CODE_COPY` 增新码；`:371-403` `describeFailure` 处理新码。
4. `apps/desktop/electron/main/external-service.ts:139-142` `FORBIDDEN_HEADERS` 不含 `If-Match`/`idempotency-key`（现状已可透传，保持）；`:225-252` `validateRequest` 校验 `If-Match` 格式（主进程兜底）/`idempotencyKey` 字符集已有；`:762-782` 解析服务端错误信封并保留 status/code/message/current。
5. `apps/desktop/electron/main/external-service-registration.ts`：`exactKeys`（`:246`）：
   - `tender.status` 放行 `['status','note']`（`:308`），校验 `note` 为字符串 ≤4000；
   - 新 renderer actions 映射（批注 create/edit/delete/import、`/v1/tenders/:id/annotations`、`/v1/annotations/:id`、`/v1/annotations/import`），校验方法/路径/body 白名单/If-Match 强制/Idempotency-Key 强制（与契约 §3.2 一致），且不接受未知 action（`:333`）；
   - 保留目标二次复核（`:342-357`），但归档行不再在前置校验阶段误判：目标存在即可，归档禁止由平台返回 `TENDER_ARCHIVED`（客户端本地已先禁）。
   - 工具写通路 `tenderRadarRemoteExecutor`（`:176-222`）：已定采用方案 A（§5.7）——主进程从本地缓存取该 tender 最新 `revision` 注入 `If-Match`，并生成 `Idempotency-Key`，与按钮写共用同一套冲突语义，不要求模型传 `expectedRevision`。
6. 渲染层新写 API 方法（connector client + api-client）：`createAnnotation`/`updateAnnotation`/`deleteAnnotation`/`importAnnotations`、`listAnnotations`、`getTenderDelta`、`listTenders` 扩展 query 类型（`archiveState/buyer/deadlineFrom/deadlineTo`）。
7. 新增 `normalizeTenderDelta`（不要复用只读 `items` 的 `normalizeTenderList`：`normalize.ts:223-225` 会丢 `removed/nextCursor/hasMore/syncToken`）；`normalizeTimelineItem` 扩展新 kind 与 `payload/edited/visibility`（`normalize.ts:15,233-257`；`types.ts:293-310`）；`normalizeAnnotation` 新增。

### 5.6 `status.note` 与归档结果回填

- 契约 §3.1#8：`POST /v1/tenders/:id/status` body `{status, note?}`，`note` ≤4000 字；归档行只允许 `status ∈ {won,lost}`，`note` 承载结果原因；非结果状态归档行 409 `TENDER_ARCHIVED`。
- 桌面 UI：`WhoFollows` 状态选择（`radar-detail.tsx:126`）与「下一步」状态（`:695`）在选择变更后打开确认模态（已有 `pendingWrite` 机制 `index.tsx:1377-1385,1569-1575`）：
  - 活跃行：标题 `更新跟进状态`；正文 `把跟进状态改为「{label}」，可附一条结果说明（≤4000 字）。不新建分析、不改商机其它内容。`；可选 textarea `结果说明（选填）` placeholder `例如：已中标 / 未中标原因、竞争对手…` maxLength 4000；确认 `确认更新`。
  - 归档行且选择 `won/lost`：标题 `回填中标结果`；正文 `把结果回填为「{已中标/未中标}」；归档商机只能回填中标或未中标结果，其它状态不可改。` + 同样的说明 textarea；确认 `确认回填`。
  - 修改 `model.ts:1407-1432` `writeConfirmCopy('status')` 不再写「只改这一个字段」除非 note 为空且 UI 确实不显示 note；统一用上面的新文案。
- 提交后按 §5.2 回填 `followUp`、`revision`、归档字段；归档结果回填成功后详情保持只读态并更新状态显示。
- `status.note` 本地校验：提交前校验去首尾空白后 ≤4000 字，超长在界面阻断（请求数 0）并显示 `结果说明不能超过 4000 字` 提醒；服务端仍为准（契约 §8.2）。
- 未认领归档商机权限按现状：`status` 需 owner 或 `CanClaimAny`（契约 §10.4 推荐，最终由 owner 定是否放宽）；普通用户本地允许选择但服务端 403 时按 §5.3 呈现「只有认领人或管理员可以更新这条商机」；只做 403 常驻文案，**不加提前提示**。

### 5.7 工具写通道（`tenderRadarRemoteExecutor`，方案 A 已定）

- **适用入口**：主进程工具写通路 `tenderRadarRemoteExecutor`（`apps/desktop/electron/main/external-service-registration.ts:176-222`）发起的既有 tender 写（认领/释放/状态/分析/反馈等）与新增批注写同理；工具本身不需要、也不要求模型传 `expectedRevision`/`idempotencyKey`。
- **If-Match 注入**：主进程在发写请求前从本地缓存（`radar_tender.payload_json.revision`）取该 `tenderId` 的最新 `revision`，按 `W/"<revision>"` 注入 `If-Match` header；不读渲染层传入值、不信模型入参。若为 legacy 模式或缓存无该 tender（无 revision），按旧行为不带 `If-Match` 回退，不报错。
- **Idempotency-Key 注入**：主进程为每次工具写尝试生成一次 `crypto.randomUUID()` 作为 `Idempotency-Key`；同一尝试内的传输层重试复用同一 key，用户/模型重新发起则新 key（与 §5.4 语义一致）。
- **冲突语义**：与按钮写完全共用 §5.3/§4.2：409 `REVISION_CONFLICT` 用 `error.current`（含 `claimedByName?`）返回结构化冲突、不自动重放；409 `TENDER_ARCHIVED`/`TENDER_DELETED`/428/403/幂等冲突均返回同一错误码与 `current`，由模型/界面按同一文案与后续步骤处理；成功响应按 §5.2 回填缓存与 revision。
- **验收**：① 工具发起写时 header 含 `If-Match: W/"<缓存最新 revision>"` 与唯一 `Idempotency-Key`，模型入参不带两者也能工作；② 缓存 revision 落后于服务端 → 收到 409/428 后请求数保持 1、不自动重试；③ legacy（缓存无 revision）→ 不带 `If-Match`；④ 刷新缓存 revision 后下一次工具写使用新 revision。

---

## 6. 批注（team 可见）

### 6.1 数据模型、权限与端点（对齐 contract-v1 §2.4、§3.2、§5）

- 平台表 `radar_annotation`；P1 仅 `visibility='team'`；无雷达读权限/不可见 tender → 404（不泄漏）；作者可编辑/软删（软删不物理删）；管理员隐藏走 `/admin`（桌面不调用）。
- 桌面只用 `/v1` 端点：
  - `GET /v1/tenders/:id/annotations?limit=50&cursor=` → `{items:[{id,tenderId,authorId,authorName,body,visibility,createdAt,updatedAt,editedAt,source,canEdit}], page:{hasMore,cursor?}}`，排序 `created_at DESC, id DESC`；归档 tender 可读。
  - `POST /v1/tenders/:id/annotations`（`If-Match: W/"<parent revision>"` 强制 + `Idempotency-Key` 强制；body `{body, visibility:'team'}`；201 返回完整批注 + `revision/attachmentsVersion/archiveState/archivedAt/archiveReason`）。
  - `PATCH /v1/annotations/:id`（强制 If-Match 父 tender revision + Idempotency-Key；body `{body}`；200 完整批注 + revision）。
  - `DELETE /v1/annotations/:id`（强制 If-Match + Idempotency-Key；200 `{id,deletedAt,revision}`）。
  - `POST /v1/annotations/import`（`Idempotency-Key` 可选；body `{items:[{tenderId, sourceLocalId, body, createdAt}]}` ≤200/批；回 `{imported, importedItems:[{sourceLocalId,id}], skipped:[{sourceLocalId,tenderId?,reason,existingId?}], revision}`；`importedItems` 仅含本批成功插入项，`skipped` 语义不变；无需 If-Match）。
- 上限本地预检：单条 `body` 1..20000 字（去首尾空白非空）；单 tender 团队批注（未软删）≤1000 条；超出在发布前提示并禁用/报错，服务端仍为准。
- **权限判定**：只信服务端返回的 `canEdit`（contract §2.4/§3.2；`canEdit = authorId == 当前用户`）。渲染层拿不到平台 userId（`platform-session.ts:471-473`、`api-types.ts:584-618`），**不得**用邮箱/显示名或本地 OS 用户猜作者；`canEdit=false` 不渲染编辑/删除按钮。非作者直接调 API 返回 403 → 常驻错误卡 + 刷新列表。

### 6.2 列表与详情展示

- **详情**（现有 `radar-detail.tsx:713,734`）：
  - 现有 tab id `personal` 保留（避免路由/测试破坏），标签从 `我的补充` 改为 `批注`；内容分两区：
    1. **团队批注（{N}）**：`团队成员可见` 标签；列表项显示 `authorName`、`formatWhen(createdAt)`、`editedAt` 非空时 `已编辑` 徽标、正文（保留换行，超长折叠 `展开`）；`canEdit ? [编辑][删除] : null`；空态 `还没有团队批注`；分页 `加载更多`（`page.hasMore` + cursor，按钮 disabled while loading）。
    2. **本机批注（{M}）**：保留现有 `仅保存在本机` 锁标签、本机新增/编辑/删除（现有 `saveNote/deleteNote`、`containsContactData` 拦截）；每条显示 `已导入`/`未导入 · 跳过：{原因}` 徽标（若 `syncState`）；顶部按钮 `导入本机批注到团队…`（仅 lifecycle 模式启用；legacy 模式禁用并提示 `当前平台不支持团队批注`）。
  - 批注草稿恢复：进入某商机若 `annotationDrafts[tenderId]` 存在，预填 composer 并显示状态行 `已恢复本机草稿（{时间}，仅本机保存）`；清空/发布成功后删草稿。
- **列表 chip（`annotationCount` 已由 platform addendum 解决）**：列表项与 delta items 携带 `annotationCount?: number`（该 tender 未软删的 team 可见批注数；0 也返回、不省略）。消费规则：
  - 字段存在且为有限数值（包括 `0`）→ 标题后显示稳定中性 chip `批注 {n}`（`0` 显示 `批注 0`，tooltip `团队成员可见批注数`），写入/删除/导入响应更新父行后同步更新该计数；0 条与无字段必须区分，不得把 0 当缺失。
  - 字段缺失（legacy 旧服务端）→ **不编造数量**，回退为仅当该 tender 批注已在本会话缓存加载过（`radar_annotation_cache` 有行）时显示 `批注 {n}`（tooltip `已加载的团队批注`），否则不显示 chip。
  - 归档列表同样适用；`annotationCount` 仅用于展示，不用于权限或上限判断（上限仍以服务端为准，本地预检用详情/响应）。

### 6.3 发布 / 编辑 / 软删流程

- **新增**：composer textarea `写下团队可见的批注…`（maxLength 20000，右下 `{n}/20000`）→ 点 `发布给团队`（离线时按钮 disabled，title `当前离线，联网后才能发布到团队`；先自动存草稿）→ 打开 `ConfirmModal`：标题 `发布团队批注`，正文 `发布后，所有有雷达读权限的团队成员都能看到这条批注，作者显示为「{当前用户显示名}」。`，提示 `取消不会发起请求。`，确认 `发布给团队`；`onConfirm` 经 `WriteGate`（key `annotation-create:{tenderId}`）发 POST；成功清草稿、把新批注插入团队列表顶部、更新父行 revision/archive 字段；失败保留草稿并按 §5.3 处理。
- **编辑**：仅 `canEdit`；点击 `编辑` 把正文载入编辑器（inline 或复用 composer，带 `正在编辑团队批注` 标记与 `取消`）；点 `保存修改` → `WriteGate` `annotation-edit:{id}` 发 PATCH（`If-Match` 用弹窗/编辑器打开时记录的父 `revision`；保存时若缓存 revision 已前进，仍按记录的 revision 提交，冲突交给 409 处理）；成功更新列表项与父 revision；409 保留草稿，冲突卡 `刷新最新` 后合并服务端最新列表但保留草稿文本，用户再保存。（编辑不弹确认，因为已显式点保存；按钮仍 gate。）
- **软删**：仅 `canEdit`；点击 `删除` → `ConfirmModal` 标题 `删除批注`，正文 `删除后团队成员将看不到这条批注。`，确认 `删除批注`；`WriteGate` `annotation-delete:{id}` 发 DELETE；成功从列表移除、更新父 revision、toast `批注已删除`；404（已删/不可见）刷新列表并提示 `这条批注已不存在`。
- **归档商机**：以上全部允许（契约 §7.2）。

### 6.4 批量导入本机批注（幂等 / skipped 文案）

**入口与范围**：

- 首次登录迁移模态（§2.3）选 `归属到当前账号` 时，自动触发对旧桶可见商机批注的导入流程（仍需用户明确点导入：模态里说明将导入团队可见；用户点 `归属并导入` 才发请求）。
- `批注` tab 的 `导入本机批注到团队…`：对本机 `overlays` 中 `syncState` 为空/`local` 的批注发起；`syncState='skipped'` 的条目不自动重试（用户可点 `重试跳过项` 显式重发）；`syncState='imported'` 跳过。
- **只导入当前用户可读平台商机的批注**（active/archived；本地私有 `manual` 商机批注留本地不迁，契约 §9.3）。实现：以本地 `manual` id 集合排除手动商机；其余按缓存中存在的 tender 过滤（缓存没有的由服务端 `tender_not_visible` 兜底，不本地猜测不可见）。`sourceLocalId = note.id`（现有 `note-<uuid>`：`index.tsx:861`；满足 `[A-Za-z0-9._:-]{1,128}`）；`createdAt` 用 `note.createdAt` RFC3339（本地 ISO 已满足）；**不发送 anchor/basedOn**（平台不落，契约 §10.6）。
- 分批：按 ≤200 条/批；每批一个 `Idempotency-Key`；每批经 `WriteGate`（key `annotation-import:{accountKey}`）单飞，重复点击不重复发批。
- **确认模态文案**：标题 `导入本机批注到团队`；正文 `本机有 {N} 条可导入批注，分布在 {M} 条商机上。导入后归属当前账号 {email}，所有团队成员可见；已导入的不会重复创建。锚点与基于版本只保留在本机。`；按钮 `导入到团队` / `仅保留本机` / 关闭。
- **响应处理**：`{imported, importedItems:[{sourceLocalId,id}], skipped, revision}`（`importedItems` 已由 platform addendum 提供，仅含本批成功插入项；`skipped` 语义不变）：
  - 成功导入映射：直接用 `importedItems` 建 `sourceLocalId → id` 映射，把对应本地 note 写 `platformNoteId=id`、`syncState='imported'`、`importedAt`；**不再按内容/正文+作者+createdAt 匹配猜 `platformNoteId`**，也不再为此额外刷新 annotations 列表。若某源条目既不在 `importedItems` 也不在 `skipped`（防御），保持 `local` 状态并记诊断，不猜测、不自动重试。
  - 每个 skipped 条目按 `reason` 映射本地 note 的 `syncState='skipped'`、`skipReason=reason`；**保留本地内容**；`duplicate` 带 `existingId` 时直接写 `platformNoteId=existingId`、`syncState='imported'`（视为已导入，不显示为错误）。

**skipped 文案表（按契约冻结枚举）：**

| `reason` | 本地状态 | 展示文案（列表/汇总，逐字可用） |
|---|---|---|
| `duplicate` | `imported`（写 `existingId`） | `平台已有这条批注，未重复创建`（归入已导入/提示，不算失败） |
| `tender_not_visible` | `skipped` | `商机当前不可见（不存在或无权限），批注保留在本机` |
| `tender_deleted` | `skipped` | `商机已从平台删除，批注保留在本机` |
| `tender_excluded` | `skipped` | `商机已被平台排除，批注保留在本机` |
| `invalid` | `skipped` | `内容不符合平台要求（空、超过 20000 字、超过 1000 条上限、时间或标识非法），批注保留在本机` |
| 其它/未知（防御） | `skipped` | `平台未说明跳过原因（{reason}），批注保留在本机` |

**结果展示**（渠道 4「要读明细」用 `PayloadDialog` 或常驻 `DecisionCard`，不用会自动消失的 toast；`feedback/index.tsx:1-36`、`DESIGN.md:100-135`）：

- 标题 `本机批注导入结果`；摘要行 `已导入 {imported} 条；跳过 {skippedTotal} 条`；明细按 reason 分组：`商机已从平台删除：2 条` 等，可展开列出每条 `商机标题 · 源时间 · 原因`；底部提示 `跳过的批注仍保留在本机，不会自动重试。`；按钮 `关闭` / `重试跳过项`（仅当 skipped 中有可重试原因且用户主动点击；重试沿用同一 sourceLocalId，服务端幂等）。
- 禁止把 skipped 说成已导入（证据规则 §0b）。若整批 400/401/403/网络失败：保留所有本地 note 原状态，常驻错误卡 + 重试（同 key）。

### 6.5 与父行 revision 的刷新联动

- 事实：子资源变化（批注/反馈/分析/导出/附件/归档）只由父 tender `revision` 带出（contract §6.5）；delta 不返回批注。
- 已定：批注列表/详情 P1 无 ETag（平台确认），桌面按父行 `revision` 变化联动拉取正确，不依赖 304；若后续平台补 ETag 再按 §3.6 边界消费。
- 缓存中 `radar_annotation_cache` 每行带 `tender_revision`（拉取时父行 revision）。
- 触发规则：
  1. 打开详情/切到 `批注` tab：若本地无该 tender 批注缓存，或缓存 `tender_revision != tender.revision` → 拉一次 `GET /v1/tenders/:id/annotations`（带分页循环 ≤ `MAX_PAGES` 10）；结果写入缓存并记 `tender_revision`；若此次拉取期间父 revision 又变，丢弃并标记 stale（下次再拉一次，不循环）。
  2. 当前详情打开时收到缓存广播该 tender `revision` 变大（来自 delta 或别处写）：若 `批注` tab 可见或用户正在查看批注，自动刷新一次该商机的批注列表与详情（`detailRevision+1`，现有机制 `radar-detail.tsx:474,487-493`）；保留草稿/编辑中文本；若拉取失败显示持久小错误 `批注刷新失败` + 手动重试，不阻塞详情其他区。
  3. 自己写批注成功：写响应返回新父 `revision`；直接用响应更新批注缓存项并写 `tender_revision=response.revision`，无需再拉列表。
  4. 批注接口 404：若父行缓存仍显示存在，触发一次详情刷新确认是否已删除/不可见；若 403：保留已有缓存只读并显示常驻错误，不再自动重试。
- 时间线同理由父 revision 触发刷新（现有 timeline effect 依赖 `item.id` 等：`radar-detail.tsx:487-493`，P1 增加 `revision` 依赖并限一次/revision；不自动重排服务端顺序）。

### 6.6 离线草稿

- 输入变化 400ms 去抖调用主进程本地 action `radar.annotation.draft.save`，写入当前账号桶 `annotationDrafts[tenderId] = {annotationId?, body, updatedAt, baseRevision}`；显示 inline 状态 `草稿已保存到本机 · {HH:mm}`（固定文案，不抖动布局）。
- 断网/离线：composer 可编辑并持续存草稿；`发布给团队` 禁用（title `当前离线，联网后才能发布到团队`）；本地批注仍可正常保存/编辑（纯本机）。
- 账号切换：读对应账号桶草稿；看不到其他账号草稿；登出后账号桶不可见但不删除；缓存重建（`SYNC_TOKEN_INVALID`）不触碰用户桶，草稿保留（§3.5）。
- 发布成功/批注删除成功：删除对应草稿；发布失败/409：保留草稿并在冲突卡关闭后仍在输入框。

---

## 7. 附件

### 7.1 缓存键、版本与回退

- 冻结键：`<tenderId>/v<attachmentsVersion>/<attachmentId>.<ext>`（contract §2.1；`ext` 规则沿用现状：取文件名最后一个 1..8 位字母数字扩展名，否则 `bin`，`index.tsx:121-124`）。
- 账号路径：`agent-data/tender-radar/<principal>/radar-cache/attachments/<accountKey>/<tenderId>/v<attachmentsVersion>/<attId>.<ext>`。
- 字段判定：
  ```
  const ver = typeof item.attachmentsVersion === 'number' && Number.isFinite(item.attachmentsVersion)
    ? `v${item.attachmentsVersion}`
    : `v${item.version}`;   // 字段缺失/非数字 → 回退旧口径 v<version>
  ```
  字段存在为 `0` 也用 `v0`（不把 0 当缺失）；`undefined/null` 才回退。
- `TenderAttachment` 只加不改（现状 `types.ts:170-183`）；`attachments[]` 只含未 superseded 行（contract §2.1）；`superseded` 下载 404。
- 版本字段口径（已定，与 §5.2 一致）：附件键只用 `attachmentsVersion`（缺字段/非数字回退 `v<version>`）；分析请求 `tenderVersion` 用 `contentVersion`（数值=现有 `version`）；`revision` 不参与附件键/`tenderVersion`，只用于 If-Match/ETag/delta。
- `transform` 透传：`normalizeTender` 顶层 `{...source}` 会保留新字段（`normalize.ts:201-221`），但 `surface/personal-store.ts` `normalizePrivate` 只保留 `id/name/contentType/parseStatus/size`（desktop-spike §4.1），若共享本地记录携带附件新字段需同步放行；`types.ts` Tender/Attachment 增 optional 字段（`revision/contentVersion/attachmentsVersion/archiveState/archivedAt/archiveReason` 等）。

### 7.2 缓存索引、旧路径迁移与清理策略

- 读写流程（主进程/渲染协作）：
  1. 查 `radar_attachment_cache` 当前 `(accountKey,tenderId,attId,attachmentsVersion)`（回退时 version=-1 且 path 为 legacy）；命中 → 读 agent-data bytes，更新 `last_access_at`；失败（文件丢失）→ 删索引行、继续网络取。
  2. 未命中 → `GET /v1/tenders/:id/attachments/:aid`（renderer 现有 `getTenderAttachment` 走主进程；按字节返回）；≤2MB（现状 `index.tsx:1366`）写入新键并 upsert 索引；>2MB 不落盘（现状行为保持），只返回本次字节。
  3. 成功写入新版本后：同一 `(account,tender,attId)` 的其他版本行/目录按清理策略处理（见下）；归档商机豁免自动清理。
- **旧路径迁移**：
  - 旧键 `radar-cache/attachments/<tenderId>/v<version>/<attId>.<ext>`（无账号前缀，现状 `index.tsx:121-124`）。
  - Legacy 模式/缺 `attachmentsVersion`：优先读新账号前缀回退键，miss 时允许读旧无账号路径（兼容升级前缓存）；命中后不改名，成功后按清理策略清理旧路径。
  - lifecycle 模式有 `attachmentsVersion`：**不直接复用**旧无账号/`v<version>` 文件（旧键只按公告版本，无法证明等于新附件集合版本；遵守证据规则不猜同内容）；新键 miss 就重新下载；旧目录在首次成功下载新键后删除（归档商机除外）。
- **清理策略（确定性常量，不做时间 TTL 玄学）**：
  - 常量：`ATTACHMENT_CACHE_MAX_BYTES = 512 * 1024 * 1024`（单账号）、`ATTACHMENT_CACHE_MAX_FILES = 2000`、`ATTACHMENT_OLD_VERSION_KEEP = 1`（额外保留的当前版本之外的历史版本数，归档商机不受此限）。
  - 触发：每次成功写入新附件后、应用启动后台空闲一次、账号登出（清该账号全部）、`deleted/excluded` removed（清该商机全部）。
  - 规则：
    1. 对同一 `(account,tender,attId)`：当前 `attachmentsVersion` 之外的历史项，归档商机不删；非归档若超过 `KEEP` 且非当前版本最近一次历史，则从最旧 `downloaded_at` 开始删索引+字节（优先删 `superseded=1` 的）。
    2. 全局超上限：按 `last_access_at` 升序驱逐 `archived_owner=0` 且非当前版本的项；仍超则驱逐 `archived_owner=0` 的最久未访问项；`archived_owner=1`（归档商机）**永不自动驱逐**；记录清理日志（数量/字节，不含路径明文以外的敏感信息）。
    3. 旧无账号路径目录：对归档商机不删；非归档在成功下载新键后删除对应 tender 的旧键文件（按 `agentDataList` + `agentDataDelete`，主进程执行；`ipc.ts:388-410`）。
    4. 平台 `attachments[]` 在某 `attachmentsVersion` 不再包含某附件（supersede/删除）时，把该 tender 对应缓存行标 `superseded=1`；非归档按规则 1 可清，归档保留并 UI 作为「本机已下载副本」展示。
- 为什么用索引表而不是继续裸文件：现状无索引、无失效/清理/账号隔离（desktop-spike §4.1，`index.tsx:121-124,1353-1373`）；索引让归档历史可读、容量可控、删除/登出可回收。

### 7.3 supersede 与归档后仍可读

- 契约：`clearAttachments` 从硬删改为标 `superseded_at`；详情 `attachments[]` 只返回未 superseded；`GET /v1/tenders/:id/attachments/:aid` 对 superseded 返回 404；归档行仍可下载未 superseded 附件（contract §2.1、§6.4 platform-design、§7.1）。
- 桌面行为：
  - 商机归档：附件缓存行标 `archived_owner=1`；不清缓存；详情仍能打开当前附件（缓存或下载 200）；已下载的旧版本在附件 tab 底部「本机已下载副本」区列出（来自索引 `superseded=1` 或旧 attachmentsVersion），可预览/打开/保存到本机，标签 `平台已替换/清空 · 本机副本`，不请求网络。
  - 归档 + clearAttachments supersede：平台 `attachments[]` 变为空或减少；桌面仍显示本机副本（若曾下载）并说明 `平台已清空该附件；本机保留了此前下载的副本`；未下载过的附件无法补下载（显示 `平台未提供该附件（已清空或已替换）`，不是网络错误）。
  - 活跃商机 supersede：当前附件列表按平台；旧版本本机副本按 §7.2 清理，不主动弹提示；用户若正打开预览，本次字节继续可用。
  - 删除/排除：按 §3.4/§6.5 清该商机全部缓存（含字节）。
- 解析完成导致 `attachmentsVersion+1`（契约 §6.4，已定：契约冻结不回退；P2 再谈 `contentHash`）：桌面按新键重取一次（首次打开时），**不允许擅自复用同键/旧字节**；因为无 content hash 证明字节相同，不跨版本复用旧字节（证据规则）。验收断言覆盖「版本 bump → 新键 miss 重取」。

### 7.4 界面文案修正（契约 §9.5）

- `apps/desktop/src/shell/PlatformSection.tsx:304`：`实时取，不下载到本机` → `团队附件按版本缓存在本机`；`:308`：`商机列表与公告原文都在打开时实时取用，本机只留「默认选哪个数据集」这一个选择。` → `商机列表与公告原文在打开时从平台实时取用；团队附件为加速预览会按内容版本缓存在本机（按账号隔离，可在失效或退出时清除）；我的批注与手动商机只保存在本机。`
- `apps/desktop/agents/tender-radar/surface/components/radar-detail.tsx:741`：`团队附件首次打开会读取一次，小于 2 MB 的文件随后缓存在本机。` → `团队附件按当前内容版本缓存在本机（小于 2 MB）；平台更新或归档后会重新读取。`
- 归档附件区追加状态行 `已归档 · 附件只读；平台清空或替换后，本机已下载副本仍可查看。`

---

## 8. 商机 → 标书项目归属 F（待 owner 确认，按本机方案设计）

### 8.1 数据模型（`project.json.source`）

现状：`ProjectSource = { kind:'tender-radar'; targetTenderId:string; importedAt:number }`（`apps/desktop/shared/bid-project/project-store.ts:48-53`）；`normalizeSource` 只重建这三字段（`:171-180`）；主进程 `sourceTag` 只读三字段（`apps/desktop/electron/main/chat-session-titles.ts:170-183`）；因此任何新增字段会在下一次读/列表投影被丢掉（desktop-spike §5.1 证实）。P1 设计：

```ts
export interface ProjectSource {
  kind: 'tender-radar';
  targetTenderId: string;          // 唯一判重键，不变
  importedAt: number;
  accountId?: string;              // 新增：导入时的平台 userId；缺省视为 'local'
  snapshot?: {                     // 新增（契约 §9.10）：桌面本地结构，平台不校验；全部可选、可 null
    title?: string | null;
    buyer?: string | null;
    deadline?: string | null;
    tenderVersion?: number | null;
    fetchedAt?: number | null;
  };
}
```

- `normalizeSource` 保留 `accountId`（非空 trim 字符串）与 `snapshot`（全部字段可选/可 null，保留非空值，字段缺失或非法不编造、不丢整个 source）；`sourceTag` 保留同样字段（供项目列表缓存/判重）；`newProject`/`writeProject` 仍为唯一构造/写路径（`project-store.ts:12-17,183-199`）。
- **旧项目兼容（已定）**：旧项目缺 `snapshot` 时中性降级（详情/项目列表不显示来源快照行或显示 `来源：招标雷达（本机项目）`，不编造标题/采购人/截止）；旧项目缺 `snapshot` 字段不重写、不报错，打开已有项目零雷达网络不受影响。
- 旧 `project.json` 无 `accountId` → 有效归属函数 `effectiveAccountId(source) = source?.accountId?.trim() || 'local'`；**不重写旧文件、不自动盖当前账号**（不猜归属，契约 §10.2 推荐）。
- `snapshot` 写入点：仍只在 `importTenderHandoff` 构造 `project` 的唯一提交点（`tender-handoff.ts:383-406`），数据来自主进程核实过的 `GET /v1/tenders/:id` 响应（`bid-import.ts:355-375`）；与顶层 `name/client/deadline` 分开，用户后续改顶层不影响 snapshot。旧 handoff 兼容路径（`bid-writing/surface/index.tsx:1510-1560`）保留，无 snapshot 时显示中性来源行。

### 8.2 写入/读取/判重/缓存隔离

- **写入**：导入由主进程 `bidImportTender`/`importTenderHandoff` 完成；`accountId` 由主进程从 `platform-session.platformUserId()`（`platform-session.ts:471-473`）取，未登录写 `'local'`；**渲染层不传/不可伪造 accountId**（沿用主进程唯一提交点 `ipc.ts:3110-3130` 的 `sparkii:bidImportTender` 路径）。`snapshot` 取响应 `title/buyer/deadline/version`（`tenderVersion` = `contentVersion ?? version`，`fetchedAt` = 导入时）。
- **判重/查找**：`sparkii:bidImportLookup`（`ipc.ts:3449-3475`）与 `bidImportLookupBatch`（`:3478-3504`）现扫描该 profile 全部会话的 `project.json`。改为：只匹配 `effectiveAccountId(hit.source) === currentAccountKey`（当前账号 `platformUserId`，未登录 `local`）；`findLatestBySource/Batch` 的过滤回调带 account 条件（`chat-session-titles.ts:289-320` 调用点），返回结果不泄漏其他账号项目名/状态。
- **标书项目列表**（`bid-writing/surface/index.tsx`）：项目行来自 `project.json`/缓存，需按 `effectiveAccountId === currentAccountKey` 过滤；`project-list-cache`（`project-list-cache.ts:26`）全局 key `bw:project-list:cache:v1` 改为账号作用域：升级时丢弃 v1（缓存可重建），新 key `bw:project-list:cache:v2:<accountKey>`，或在读时校验缓存 `accountKey` 不一致则清空；登出/切换账号清/换 key（契约 §9.1 允许清 `bw:project-list:cache:v1`）。
- **旧项目在登录态可见性**：按假设 A-3/F 推荐，默认不跨账号可见；旧 `local` 项目仅未登录 `local` 模式可见，登录账号不自动显示。**待 owner 确认**（§8.4）：是否允许登录账号显式「认领本机项目」（写 `accountId`）或展示「本机项目」只读区；这也是不能自动猜归属的原因。
- **实现前检查项（审计入口，已定：桌面本地实现）**：账号过滤是本机实现责任，动手前逐项审计所有会读取/缓存 `project.json` 的入口，确认均经过 `effectiveAccountId` 过滤或账号作用域缓存键：① `sparkii:bidImportLookup` / `bidImportLookupBatch` 及 `findLatestBySource/Batch` 回调；② `bw:project-list:cache:v1` → 账号作用域键的读写/失效；③ `bid-writing` 项目列表渲染与 `project.json` 扫描；④ `App.tsx`/会话标题/最近项目等可能缓存项目名或状态的派生缓存；⑤ 登出/切换账号时清空渲染态与账号缓存。审计结果作为 P1-6 实现验收前置清单（§10.1、§10.2 #35）。

### 8.3 打开已有项目零网络 / 404-403 降级

- **零网络证据**：`openProject`（`apps/desktop/agents/bid-writing/surface/index.tsx:2487-2530`）只做 `listChatSessions` → 必要时 `createSession` + `ensureSkeleton` → `openConversation` → `setActiveProject`，不调用任何 `/v1/tenders`；雷达侧 `openImported`/`probe` 只读本地判重（`bid-import.ts:317-375,450-454`）与 `openAgentSession`（只切界面）。`importTender` 新导入才需要 `GET /v1/tenders/:id`（`bid-import.ts:355-375`）。
- **归档**：归档详情 200，导入标书入口仍可用；已有项目不受影响。
- **软删/404/403**：雷达列表无入口时，标书写作项目列表仍可打开（本地 `project.json` + `source.snapshot`）；雷达详情 404 降级页显示 `来源：{snapshot.title || project name} · 采购人 {snapshot.buyer ?? '未记录'} · 截止 {snapshot.deadline ?? '未记录'} · 导入于 {importedAt}`（缺失字段写 `未记录`，不编造），按钮 `打开标书项目（本机）`；无 snapshot（旧项目）时用 `project.name` 或中性 `来源：招标雷达（本机项目）`。
- **验收否定式**：把 `/v1/tenders*` 全部 stub 成记录器/失败，打开已导入项目 → tender 请求数 === 0；点击 `已导入标书 · 打开` → tender 请求数 === 0；已归档/已删除 tender 不影响打开。

### 8.4 待 owner 确认点（F）

1. 标书项目是平台账号资产还是本机资产？本稿按「本机工作区 + `source.accountId` 记录、默认不跨账号可见/判重、旧数据 `local`」。
2. 旧 `local` 项目在登录后是否可见/认领？本稿默认不可见（只未登录 local 可见）；需 owner 决定是否提供一次性 APP 内「认领本机项目到当前账号」入口（不自动改写）。
3. 账号 A 的项目是否允许导出/共享给账号 B（P1 建议不提供，仅本地文件保留）。
4. 登出/切换后项目文件保留在本机（本稿保留、只做可见性隔离/缓存键切换）；是否需要「清除本机项目」显式入口（P1 不新增）。

---

## 9. UI/UX 流程与状态机

### 9.1 状态机

**同步/列表状态：**

```text
[legacy 旧服务端] --手动刷新探测成功--> [首次全量]
[无 token] --delta(since 空) 多页--> hasMore=false 写 token --> [已同步]
[已同步] --delta--> 200 合并（hasMore 分页；token 只在 false 写）--> [已同步]
[已同步] --delta--> 304（可选）--> [已同步] 保持 token
[已同步] --网络失败/5xx--> [离线/陈旧，保留缓存] --退避/手动--> [已同步]
[任意] --400 SYNC_TOKEN_INVALID--> [重建中：清缓存+token，旧内存快照只读] --首次全量成功--> [已同步]
[任意] --403 权限收回--> [无权：清缓存+token，仅本机商机] --手动重试/权限恢复--> [首次全量]
[任意/后台] --账号切换/登出--> [清渲染态+停旧 epoch+清账号缓存] --> [新账号/未登录 local]
```

**详情状态：** `loading`（首次进详情/缓存命中可直出，再后台条件刷新）→ `ready-active` / `ready-archived(readonly)` / `removed-deleted` / `removed-excluded` / `removed-unknown` / `no-permission(403)` / `offline-stale(缓存只读)` / `error(5xx/解析失败)`。状态由数据推导，不靠布尔记忆（证据规则 §3）。

**写状态（每 `WriteGate` key）：** `idle → submitting（按钮 disabled + gate 占位）→ success（回填缓存/关闭模态/清草稿/toast）| failure（常驻错误/DecisionCard；保留输入/草稿；release gate）`；`REVISION_CONFLICT` → `conflict-card`（`current` 合并、最多刷新详情一次、不自动重发）→ 用户 `刷新最新`/`取消`；`TENDER_ARCHIVED` → `archived-readonly` + 常驻卡；`TENDER_DELETED` → `removed-deleted` 页。

**批注状态：** `本地批注(local) → 导入中（分批）→ imported | skipped(reason)`；团队批注 `canEdit` 由服务端字段；草稿 `saved` 状态独立于发布。

### 9.2 反馈渠道与可读性规范（唯一渠道：`shared/feedback`）

依据 `DESIGN.md:100-135` 与 `apps/desktop/shared/feedback/index.tsx:1-36`（四渠道，不造第五个）：

| 用途 | 渠道 | 规则（本设计） |
|---|---|---|
| 进行中（同步中/重建中/导入中/提交中） | `StatusSlot` 固定槽位（`:86-131`） | 始终占位、容器高度恒定；一行 + 省略；可带一个次级动作（如 `重试`/`详情`）；不插流 |
| 瞬时结果（已删除批注/已导入一条/已恢复草稿） | `NoticeToast`（`:173-244`） | 3–6s 自动消失，可展开详情；可带一个动作（如 `打开标书项目`）；同句只出现一个渠道 |
| 需要决策/确认/冲突/归档/删除/失败 | `DecisionCard`（`:134-157`）或 `ConfirmModal`（`radar-forms.tsx:87-89`） | 不自动消失、常驻直到用户点明确按钮；失败必须带 `关闭`；模态满足 `DESIGN.md:123-135`（可见遮罩/标题×/Esc/点遮罩/焦点返回） |
| 要读的明细（导入结果 skipped 明细、错误诊断） | `PayloadDialog`（`:267+`） | 主界面只留摘要 + `详情`；明细弹窗可复制；裸 JSON 不进 UI（`looksLikePayload` 在 `feedback/index.tsx:39-54`） |

- **可读性**：只用 `--fb-*`/`--bw-*` 令牌（`apps/desktop/shared/feedback/feedback.css:11-35`，如 `--fb-text`/`--fb-risk`/`--fb-surface`），不在 P1 新组件里硬编码浅色值；浅色/深色两种主题下错误文本与背景对比度均按现有反馈组件令牌验证（实现验收：两主题截图/对比度检查，错误提示不因主题变白底白字/黑底黑字）。
- **常驻手动关闭**：所有错误/冲突卡必须常驻到用户点 `关闭`/`取消`/主动作；不使用 `RadarToast` 自动消失显示错误（现有 `RadarToast` `radar-toast.tsx:6-28` 仅保留给瞬时要闻；P1 新增错误/反馈用 `shared/feedback`，同一页面不要两套 toast 并存——现有 `index.tsx:1565` 的 `RadarToast` 若替换，需同步测试）。
- **无原生弹窗**：不调用 `alert/confirm/showMessageBox`（主进程历史已移除，`external-service-registration.ts:335-342`；当前 `rg` 桌面雷达/主进程无 alert/showMessageBox，只有文件选择框 `ipc.ts:4192+` 与业务无关）。
- **离线/失败保留**：错误不顶掉正文（固定槽/浮层），不隐藏本地缓存/草稿。

### 9.3 关键界面字段级草案（文字与按钮具体）

#### A. 列表页（`RadarList`，现有结构 `radar-list.tsx:106-188`）

- 标题行：`招标雷达`；右侧按钮 `刷新`（同步中 disabled，文案 `同步中…`）、`手动添加商机`。
- 状态行（ticker 现有 `index.tsx:1448` 可扩展）：状态点 + 文案：
  - `同步中…`
  - `已同步 · 最后同步 {MM-DD HH:mm}`
  - `离线 · 显示 {MM-DD HH:mm} 的本地缓存` / `离线 · 仅显示本机商机`
  - `正在重建本地缓存…`
  - `同步失败 · {原因} · 上次同步 {MM-DD HH:mm}`（+ 状态条 `重试`/`详情`）
  - `当前账号无权查看团队商机`
- 顶部固定状态条（`StatusSlot`/错误条，不挤布局）：
  - 离线：`当前离线，显示 {MM-DD HH:mm} 的本地缓存`（无缓存：`当前离线，仅显示本机商机`）
  - 错误：`同步失败：{原因}` + `重试` + `详情` + `关闭`
  - 恢复：toast `已恢复同步 · 更新 {k} 条`
- 范围分段（现有）：`全部` / `团队` / `我的`（本地 scope 语义不变，不发送 `scope` 查询）。
- 生命周期分段（新增，位于范围旁）：`活跃` / `已归档` / `全部（含归档）`（tooltip：`全部（含归档）= 活跃 + 已归档；平台排除或已删除的商机不会出现在这里。`）。默认 `活跃`；切到 `已归档` 标题下说明 `归档商机仍可查看详情、原文、附件与时间线。`；切到 `全部（含归档）` 说明 `包含活跃与已归档；不含平台排除或已删除。`
- 搜索与筛选：
  - 搜索框 placeholder `搜索商机标题、采购人`（`q` 映射服务端 `q`；输入 300ms 去抖后进入服务端搜索；清空回到本地缓存列表）。
  - 筛选抽屉（现有 `radar-list.tsx:142-168`）在默认缓存视图保留现有本地筛选（品类/地区/匹配度/状态/仅紧急/已有详评）；新增字段：`采购人` 输入（映射 `buyer`）、`截止日期从`/`截止日期到`（`date`，映射 `deadlineFrom/deadlineTo` 为 `YYYY-MM-DD`，按契约按 UTC 解释）。
  - 服务端搜索态：当 `q/buyer/deadlineFrom/deadlineTo` 任一非空 → 进入服务端搜索模式：
    - 只发送服务端参数：`q`、`buyer`、`deadlineFrom`、`deadlineTo`、`archiveState`（当前生命周期）、`limit=50`、`cursor`；不发送未在契约的 `category/region/band/status/urgent/hasDetail`；本地筛选控件在搜索态禁用并显示一行说明 `平台搜索支持关键词、采购人、截止日期；其它筛选请清除搜索后使用`。
    - 清空所有搜索字段后回到默认缓存列表；搜索态不写 syncToken、不入云缓存；搜索分页 `加载更多` 独立 cursor。
    - 搜索态 KPI：只显示 `已加载 {items.length} 条`（不显示全量 `共 N 条`，平台搜索分页未给 total 时不得编造总数，遵守证据规则）。
    - 搜索空态：`没有匹配“{q}”的商机` + 说明 `可清除搜索或调整采购人/截止日期。` + `清除搜索`。
  - 本地列表底栏（默认视图）：`共 {N} 条`（缓存内过滤后计数；N 为本地过滤数，不是平台总数——若当前是缓存部分（同步未完成）显示 `已加载 {N} 条 · 同步中`；不沿用现状 `serverTotal` 误导）。
- 归档行字段：
  - 标题 + `已归档` 徽标 + 现有 `已导入标书 · 打开`（若已导入）。
  - meta：`{buyer 或 '采购人待补充'} · {region} · 归档于 {YYYY-MM-DD} · {原因}`；原因：`截止已过（自动归档）` / `管理员归档` / `平台未说明归档原因`。
  - 不显示「立即跟进/认领」类操作；点击整行打开详情。
- 批注 chip：列表项含 `annotationCount`（platform addendum）时按 §6.2 显示 `批注 {n}`（含 `批注 0`，0 条与无字段区分）；字段缺失时不编造数量，回退仅显示已加载缓存的批注数。
- 移除提示条（若存在未确认 tombstone）：`有 {N} 条商机已删除或不可见` + `查看` + `关闭`。
- 空态：
  - 活跃无商机：`还没有商机` / `团队商机会随同步自动出现在这里；也可以先手动录入一条本机商机。`（沿用现有文案 `radar-list.tsx:169-173`）按钮 `手动添加商机` / `刷新`。
  - 已归档无商机：`还没有归档商机` / `商机截止 7 天后会自动归到这里，仍可查看详情和附件。` 按钮 `查看活跃商机`（切回活跃）。
  - 搜索无结果如上。
  - 无权：`当前账号无权查看团队商机` / `你的本机商机仍可使用；如需访问团队商机，请联系管理员或切换有权限的账号。` 按钮 `重新检查`；`手动添加商机` 保持可用。
- 加载态：列表 loading `正在加载商机…`（现有）；后台刷新不盖列表（顶部 ticker 显示同步中）；搜索 loading `正在搜索…`。

#### B. 详情页（`RadarDetail`）

- 头部（现有 `radar-detail.tsx:654-668`）：标题 + 隐私徽标；新增归档徽标 `已归档`（tokens 中性/警示色，不用红色错误色）。
- 归档固定横幅（`ready-archived`）：
  - `已归档 · {YYYY-MM-DD HH:mm} · {原因}`（原因同列表）
  - `仍可查看详情、原文、附件与时间线；可回填中标结果、追加批注、提交反馈和导出；不能认领、推进状态或生成新详评。`
- 「下一步」动作按钮（现有 `radar-detail.tsx:672-694`）：
  - 归档：认领按钮 `已归档 · 不能认领`（disabled；`aria-disabled=true`；点击无请求）；若归档前已认领：`已归档 · 不能取消认领` disabled；生成详评 `已归档 · 不能生成新详评` disabled（title `归档商机不能生成新详评`）；`导出简报` 保持可用；`已中标/未中标` 选择见 §5.6；`导入到标书写作` 槽位保持可用（已导入显示 `已导入标书 · 打开`）。
  - 头部 / 下一步下方的操作说明行：`归档商机仅支持结果回填、批注、反馈、导出与只读查看。`
- 详情错误/状态：
  - 403：`无权查看这条商机` + `当前账号没有雷达读权限，或权限已被收回。` 按钮 `返回列表`、`重新检查`。
  - 已删除/excluded/unknown：见 §4.4 面板；按钮 `返回列表`、`打开标书项目（本机）`。无 `重试`。
  - 404 但本地有缓存/已导入：在「内容已下线」面板下显示来源快照行（§8.3）。
  - 离线：`离线 · 正在显示 {MM-DD HH:mm} 的缓存内容；可查看但不能提交写操作。` 常驻状态条（不放 toast）；写按钮在离线时禁用并说明 `当前离线，联网后才能提交`。
- 批注 tab：见 §6.2/6.3；发布确认、编辑、删除、导入结果文案已列。
- 附件 tab：提示语按 §7.4；归档时追加 `已归档 · 附件只读`；历史本机副本区标题 `本机已下载副本` + 每行 `平台已替换/清空 · 本机副本`；按钮 `预览`/`在本机打开`/`下载`（沿用 `AttachmentRow`）。
- 时间线/变更与行动：按 §4.3 渲染新事件；无数据空态 `还没有变更记录`；加载失败常驻行 `时间线读取失败：{原因}` + `重试`（保留已知内容/不冒充空）。
- 相似案例/历史 L3：允许读取；失败态区分 `平台未开放`/`读取失败`（现有 `casesLoad` `radar-detail.tsx:413-421,775` 已有分态）。

#### C. 冲突 / 失败决策卡（`DecisionCard`，常驻不自动消失）

- 冲突卡（`REVISION_CONFLICT`）：
  - 标题：`这条商机已被其他人更新`
  - 摘要：`最新版本 r{current.revision} · 状态 {状态中文} · 认领：{claimedByName 优先；缺键回退短 id /「已认领（其他成员）」；claimedBy 空为「未认领」} · 更新于 {MM-DD HH:mm}`
  - 正文：`你的操作没有提交，输入和草稿已保留。请刷新最新内容后重新确认。`
  - 按钮：`刷新最新`（主动作）、`取消`
- 归档拒绝卡（`TENDER_ARCHIVED`）：
  - 标题：`这条商机已归档`
  - 正文：`归档后仅支持结果回填、追加批注、提交反馈与导出；{动作中文}没有提交。`
  - 按钮：`知道了`、`返回列表`
- 删除/下线卡（`TENDER_DELETED`/旧 404）：
  - 标题：`内容已下线`
  - 正文：`这条商机已从平台删除，无法继续操作。已导入的标书项目仍可在本机打开。`
  - 按钮：`返回列表`、`打开标书项目（本机）`（有导入时）
- 权限卡（403 写）：
  - 标题：`没有权限执行这次操作`
  - 正文按动作：`当前账号无权修改这条批注。` / `只有认领人或管理员可以更新这条商机。` / `当前账号没有操作团队商机的权限，请联系管理员或切换账号。`
  - 按钮：`关闭`
- 前置条件卡（428）：标题 `需要先刷新这条商机再操作`；正文 `这次操作没有提交。请刷新最新内容后重新确认。`；按钮 `刷新最新`、`取消`。
- 幂等冲突卡：标题 `请求标识冲突`；正文 `本次操作没有提交，请重新发起。`；按钮 `关闭`。
- 通用失败条（网络/5xx）：`提交失败：{describeFailure 文案}`；按钮 `重试`、`关闭`、`详情`（PayloadDialog 显示 requestId/诊断 id，不带 token/正文）。

#### D. 空态 / 加载 / 离线总则

- 三种“没有”分开（证据规则）：`缺失`（老服务端没字段）不显示 0/空结论；`空`（平台明确无批注/无附件）显示空态；`未加载`（还没请求/离线）不显示已检查结论。例如批注列表未加载时不写 `0 条批注`；附件未加载不写 `没有附件`，先显示加载态/离线提示。
- 写操作在离线/403/归档禁用时：按钮视觉 disabled + gate 不发请求 + 给出原因文案（不是静默不可点）。

---

## 10. 实施拆包（P1 分步）与验收断言

### 10.1 分步实施与每步验收

> 以下是**未来实现**拆包，本任务不改代码；每步可独立 PR/测试。

| 步骤 | 范围 | 交付 | 验收（含否定式） |
|---|---|---|---|
| **P1-0 契约类型与传输链** | 扩展 `Tender`（含 addendum `annotationCount?` 与 `current.claimedByName?`）/`TenderListQuery`/新错误 code/`current`；导入响应 `importedItems` 类型；主进程错误信封透传；`If-Match` header 透传；`exactKeys` 放行 `note`；`WriteGate` 基础；`normalizeTimelineItem` 新 kind；`normalizeTenderDelta`/annotation 类型；版本字段口径助手（`tenderVersion` 取 `contentVersion`、附件键 `attachmentsVersion` 优先回退 `v<version>`） | 不改 UI 也能通过契约单测 | ① 旧响应无新字段照常渲染、不报错、附件键回退 `v<version>`；② 旧写请求 body 键集合与旧白名单一致，不含 `revision/ifMatch`；③ 返回 409 `error.current` 能到 `TenderRadarError.current`（含可选 `claimedByName`）；④ 同一写入口同拍触发 N=5 次 → 请求计数 1；⑤ 409 后该 action 请求计数仍 1（无自动重放）；⑥ 分析请求 `tenderVersion` 取 `contentVersion`/`version`，不等于 `revision` |
| **P1-1 主进程缓存/同步/账号桶** | `radar-lifecycle.db` 表、`RadarLifecycleService`/协调器、delta 分页与 token 规则、removed 处置、ETag 详情/搜索边界、legacy 探测；账号桶文件/迁移模态/`account-migration.json`；清理与登出 | 缓存/同步服务 + 本地 action/IPC + 事件广播；测试用临时 dataDir | ① 多页 delta 第 2 页失败 → `sync_token` 未变，重试后从旧 token 合并幂等；② `hasMore=true` 的 `syncToken` 永不落盘，只有 false 落盘；③ `SYNC_TOKEN_INVALID` → 一次首次全量，不循环；本地 `overlays/annotationDrafts/project.json` 字节不变；④ delta 403 → 清缓存/重置 token，之后走首次全量；⑤ 切换账号不返回上一账号缓存；登出清该账号缓存但旧桶不变；⑥ 旧服务端（无 revision）不发 `If-Match`、不写 sync state；⑦ 304 不改 token/不清缓存；不同 cursor 不串用 ETag |
| **P1-2 读路径与归档 UI** | 列表缓存视图/生命周期分段/归档行；详情只读态与按钮矩阵；removed 计数条与已移除视图；错误组件接入 `shared/feedback`；重试/离线状态；列表批注 chip 消费 `annotationCount` | 列表/详情 UI 改造 | ① 归档商机本地认领/生成分析按钮 disabled → 请求数 0；② 归档商机仍能打开附件/时间线/历史 L3；③ 归档商机回填 `won/lost` 成功；④ `removed deleted/excluded` 后列表不静默消失、详情显示已下线且无网络错误文案；⑤ 同步失败保留团队缓存行（不回退到只有 manual）；⑥ 搜索不发 syncToken、不写缓存；⑦ 旧服务端响应仍能渲染列表/详情；⑧ `annotationCount=0` 显示 `批注 0`，字段缺失不编造 0（回退已加载缓存） |
| **P1-3 写路径冲突/回填** | If-Match 捕获与格式、写成功 revision/归档字段回填、428/409 冲突/归档/删除/幂等冲突处理、`WriteGate` 全写入口、`status` note 与归档结果回填、`claimedByName` 文案消费、工具写通道方案 A（§5.7） | 写操作 UI 与错误卡 | ① 连点 N 次（各写入口：认领/取消/状态/反馈/导出/批注保存/删除/导入）→ 每次请求数 1；② 409 `REVISION_CONFLICT` 不自动发第二次写，`current` 摘要显示（`claimedByName` 优先，缺键回退短 id/「已认领（其他成员）」）、草稿保留、`刷新最新` 后可重新确认（新 key）；③ 409 `TENDER_ARCHIVED` 切只读、不重试；④ 409 `TENDER_DELETED`/旧 404 走已下线且不重试；⑤ 写成功缓存 revision 更新；旧响应无 revision 不崩；⑥ `status.note` ≤4000 通过主进程白名单，>4000 本地阻断/提示；⑦ 工具写通道自动注入缓存 revision 的 `If-Match` + 唯一 `Idempotency-Key`，模型不传 `expectedRevision` |
| **P1-4 团队批注** | annotations GET/POST/PATCH/DELETE/import 客户端与缓存；批注 tab 两区；草稿；权限 `canEdit`；批量导入与 skipped 文案（`importedItems` 映射）；父 revision 联动 | 批注功能 + 测试 | ① 导入同一批本机批注两次 → 服务端/请求幂等，`duplicate` 不改本地正文、不自动重试；② 连点 `导入到团队`/发布 N 次 → 请求 1；③ 非 `canEdit` 不显示编辑/删除且直接调 API 403 常驻提示；④ 导入结果 `imported/skipped` 分开展示，`importedItems` 逐条写 `platformNoteId`（只认 `sourceLocalId`，不比较内容/正文）、skipped 文案按枚举且本地保留；⑤ 父 revision 变化触发一次批注刷新且不覆盖草稿；⑥ 缓存重建后草稿仍在；⑦ 旧服务端隐藏团队批注入口不报错 |
| **P1-5 附件 v2** | 新键/账号前缀/回退 `v<version>`（`attachmentsVersion` 优先）；索引表；清理 LRU/旧版本/旧路径；supersede/归档本机副本；解析完成 bump 重下载不擅自同键复用；文案修正 | 附件缓存服务 + UI 提示 | ① `attachmentsVersion` 缺失 → key 用 `v<version>`；存在（含 0）→ 用 `v<attachmentsVersion>`；② 版本 bump（含解析完成）→ 新键 miss 重取，不复用旧键；③ 归档商机清空后本机已下载副本仍可打开，未下载显示平台未提供而非网络错；④ `deleted/excluded` 清该商机缓存；⑤ 缓存超上限先驱逐活跃旧版本，不驱逐归档副本；⑥ 登出清该账号附件字节；⑦ 文案 `PlatformSection.tsx:304/308`、`radar-detail.tsx:741` 已与事实一致 |
| **P1-6 标书项目归属 F** | `ProjectSource.accountId/snapshot`（snapshot 全部字段可选/可 null）类型 + 双归一化 + 写入主进程注入；lookup/batch/项目列表按账号过滤；项目列表缓存账号键；404/403 本地快照降级；先过 §8.2 实现前检查项 | 项目归属隔离 + 测试 | ① 新导入项目写 `accountId`=当前账号，登出写 `local`；旧项目读为 `local` 且文件字节不变；② 归一化 round-trip 保留 `accountId/snapshot`（含 null/缺字段）；③ 账号 B 看不到/不判重账号 A 的项目；④ 打开已有项目（含已删除/已归档商机）→ `/v1/tenders*` 请求数 0；⑤ 项目列表缓存不泄漏上一账号行；⑥ 无 snapshot/字段 null 旧项目中性降级不编造标题 |
| **P1-7 收尾/文案/回归** | 统一 `shared/feedback` 在雷达 P1 新增面；移除 P1 相关旧私有 toast/流内错误（或加关闭+固定布局）；旧 0.1.7 兼容回归；文档测试 | 回归套件 + 验收报告 | ① 旧客户端否定式（契约 §8.4 1–7）逐条通过；② 浅色/深色错误可读且常驻手动关闭；③ 不出现系统原生弹窗；④ 工作区仅 docs/代码按后续 PR 范围；无 token/密钥字样 |

### 10.2 验收断言清单（可执行、含否定式）

**兼容与回退**

1. 旧响应缺 `revision/contentVersion/attachmentsVersion/archiveState/archivedAt/archiveReason/syncToken` → 列表/详情照常渲染，不报错、不显示 `0` 假值、不清缓存、不创建 `radar_sync_state`（断言：sync 表行数 0、附件键含 `v<version>`）。
2. 旧写 `POST /v1/tenders/:id/status` body 只有 `status`（或旧客户端请求）→ 主进程放行/平台处理成功；新客户端 `status` 带 `note` 可过主进程白名单，body 无 `revision/ifMatch` 字段（断言：JSON 键集合）。
3. 新客户端在旧服务端（无 `revision`）：所有写请求 header 不含 `If-Match`；list 请求 query 不含 `archiveState/buyer/deadlineFrom/deadlineTo`；不出现归档分段（或禁用+中性说明）；附件键 `v<version>`。
4. 对旧服务端收到 409/404（无 `current`）→ 只显示一条旧语义提示、不自动重发、不因缺 `current` 崩溃。
5. `attachmentsVersion` 为 `0` 时使用 `v0`；只有 `undefined/null` 回退 `v<version>`（反例 fixture 把 0 与缺失分别摆上）。
6. `normalizeTimelineItem` 对新增 kind（`annotation/feedback/export/attachment/archived/restored/released`）不丢弃；对未知 kind 保留降级条目而非整条消失（反例 fixture：未知 kind）。

**同步与缓存**

7. 多页 delta：第 2 页失败/被取消 → `radar_sync_state.sync_token` 严格等于旧值（不推进）；旧数据未清；重试成功后按 revision 幂等合并无重复行。
8. 首次全量/增量最后一页 `hasMore=false` → 同一事务写 `sync_token=响应.syncToken`；`hasMore=true` 时任何页都不写 token（断言：拦截 DB 写，token 仅在 false 时变化）。
9. `SYNC_TOKEN_INVALID`：收到 400 后请求序列不含拿旧 token 的第二次 delta（不循环）；首次全量请求 `since` 缺省/空；本地 `overlays`/`annotationDrafts`/`project.json` 字节不变；重建期间旧内存快照可见。
10. 同步 403 `FORBIDDEN`：`sync_token` 清空、该账号 `radar_tender`/`radar_annotation_cache`/`removed` 清空、附件索引/字节清空；权限恢复后下一请求不带旧 token（首次全量）。
11. 离线/5xx：同步失败后列表 `items` 仍含缓存团队行（断言请求后 `items` 中团队行数不变，修复现状 `index.tsx:506` 只留 manual）；状态为离线而非空白/网络假报。
12. 刷新连点 N 次（N=2/5）：主进程单飞，实际 delta 请求序列为 1 次（若在飞 join），不是 N 次。
13. `ETag` 304：同一详情请求第二次命中 304 → 不发新业务请求、不清缓存、不改 token、不改草稿；切 cursor/筛选/账号后不带旧 `If-None-Match`；不同账号不共享 304 缓存（反例 fixture：两个 user 同 query）。
14. `removed`：`deleted/excluded` 未知 id 忽略、不报错；已知 id 写 tombstone、列表/详情可见且不冒充网络错；`archived/unarchived` 在 active/archived 窗口按方向移动且不清附件；`band_reject` 隐藏但不算删除。
15. 账号切换/登出：切换后列表 0 行来自旧账号（反例 fixture：两账号都有同 id 不同 title 的 tender，断言显示新账号 title）；旧桶文件字节不变；`privacyRevision/epoch` 文件未被重置。

**写路径**

16. 连点否定式（每个写入口）：同拍 N 次触发（含 modal 确认双击、`select onChange` 连点确认、批注发布双击）→ 底层 transport 该 action 请求计数 1；`Idempotency-Key` header 唯一 1 个；成功后再次点击 → 请求计数 +1（新 key）。
17. 冲突否定式：409 `REVISION_CONFLICT` 带 `current` → 只渲染 1 个冲突提示节点；该写 action 请求计数保持 1（无自动重放）；`current` 最新摘要字段正确；草稿/输入未被覆盖；点 `刷新最新` 后需要用户再次确认才发新请求（新 key）。
18. 409 `TENDER_ARCHIVED`：本地只读态切换 + 常驻卡；该写请求计数 1；无第二次请求；被禁入口后续点击请求计数 0。
19. 归档商机允许项：`status={won/lost, note}` 成功（模拟 200）并更新 followUp/revision；`feedback`/`export`/批注写/附件读成功；`analyses` 请求在本地被禁不发；即使绕过本地直接调，模拟 409 `TENDER_ARCHIVED` 后不重试。
20. `TENDER_DELETED`/旧 404：tombstone 保存；附件索引/字节清除；详情已下线页；无 `重试` 按钮；已导入项目打开仍成功（tender 请求 0）。
21. `If-Match` 格式：发出严格 `W/"<revision>"`（含引号、弱前缀）；body 无 revision；缺 `revision`（legacy）不发；428 到达时不自动重发、刷新详情一次后需用户重新确认。
22. 写成功回填：响应含最新 `revision/attachmentsVersion/archiveState/archivedAt/archiveReason` → 缓存/详情/列表同步更新，后续写用新 revision；响应无这些字段（legacy）不崩、保持旧流程。
23. 幂等重试：网络超时后用户点 `重试`（同 body）复用同一 `Idempotency-Key`；改 body 或重新确认生成新 key；409 `IDEMPOTENCY_CONFLICT` 不自动重试。
24. `status.note` >4000：主进程/服务端拒绝，本地校验先挡（请求数 0），显示原因；归档商机选择 `new/following/paused` 本地不发请求。

**批注**

25. 团队批注 `canEdit=false` 不渲染编辑/删除；直接调用返回 403 → 常驻错误、不重试、刷新列表。
26. 批量导入：同一 `sourceLocalId` 重复提交 → 服务端 `duplicate`（`existingId`）不新增行；本地第二次导入不发包含已 `imported` 的条目；skipped 条目 `syncState='skipped'` 且本地内容保留；不会把 skipped 文案显示为成功。
27. 导入结果文案覆盖 5 个枚举（`duplicate/tender_not_visible/tender_deleted/tender_excluded/invalid`）各 1 条 fixture；未知 reason 走中性兜底且保留本地。
28. 批注草稿：输入后 400ms 落桶；断网/发布失败/重建/切账号回来草稿仍在（同账号）；其他账号不显示；发布成功清草稿。
29. 父 revision 联动：delta 更新父行 revision → 打开/正在看批注 tab 时仅刷新批注一次（请求数 1），不覆盖草稿；再次 revision 变化才再拉；不循环。
30. 批注写/删/导入成功后父行 revision 更新；`if (hasMore)` 批注列表分页游标不写入 syncToken。

**附件**

31. 缓存键：`<accountKey>/<tenderId>/v<attachmentsVersion>/<attId>.<ext>`；缺字段回退 `v<version>`；版本 bump 后新 key miss、旧 key 命中不再复用（反例 fixture：相同字节但 version 不同，断言请求了网络取新版本）。
32. 归档 + supersede：平台详情 `attachments=[]` 且 GET 旧附件 404 → 本地已下载副本仍可打开/保存（网络请求 0）；未下载显示 `平台未提供该附件（已清空或已替换）` 而非网络错误。
33. 清理：构造超过 `ATTACHMENT_CACHE_MAX_BYTES/FILES` 的活跃缓存 → 最旧/被 supersede 项先删；归档项不删；`deleted/excluded` 清该商机项；登出清该账号项。
34. 旧无账号路径在非归档商机成功下载新版本后被删；归档商机旧路径保留；旧路径在 legacy 回退模式仍可读。

**项目归属 / 反馈 / 验收风格**

35. 项目：`source.accountId` 写入/保留 round-trip；旧项目无字段读为 `local`；账号 B lookup 不命中账号 A 项目；打开已有项目（归档/删除/离线）`/v1/tenders*` 请求数 0；项目列表缓存按账号隔离。
36. 反馈：错误提示浅色/深色可读（按 `--fb-*` 令牌渲染，检查对比度）；常驻错误必须手动 `关闭` 才消失；瞬时成功 ≤6s 消失；同一句不跨两个渠道出现；无 `alert/confirm/dialog.showMessageBox` 调用。
37. 证据风格（来自 `docs/design/evidence-rules.md`）：每个新增界面结论都有「没有 X 时不许出现 Y」反例 fixture（例如无 `canEdit` 不许出现编辑按钮、无 `syncToken` 不许出现已同步缓存状态、无 `attachmentsVersion` 不许用新键、无 `current` 不许显示冲突摘要数值）。
38. `annotationCount`（platform addendum）：列表/delta item 带 `annotationCount=0` → 显示 `批注 0`；字段缺失 → 不显示 0、回退已加载缓存规则；本地写/删/导入后父行 `annotationCount` 同步更新（反例 fixture：0 与缺失分开断言）。
39. `claimedByName`（platform addendum）：409/428 的 `current.claimedBy` 非空且有 `claimedByName` → 显示名；缺键 → 短 id /「已认领（其他成员）」；`claimedBy` 空 → 「未认领」（反例 fixture：有键/缺键/空 claimedBy 三态）。
40. `importedItems`（platform addendum）：本批成功项按 `sourceLocalId→id` 精确写 `platformNoteId`；测试中即使存在正文相同但 id 不同的批注也能正确映射（反例：映射实现只读 `sourceLocalId`/`id`，不比较正文/作者/时间）；未在 `importedItems`/`skipped` 的项防御性保持 local，不谎报 imported。
41. 工具写通道方案 A：工具发起写时主进程注入 `If-Match: W/"<缓存最新 revision>"` 与唯一 `Idempotency-Key`（模型入参无须传）；cache revision 落后时收到 409/428 请求数保持 1、不自动重试；legacy/无缓存 revision 不带 `If-Match`；写成功回填后下一次工具写用新 revision。
42. 版本字段：分析请求 body `tenderVersion` 严格等于响应 `contentVersion`（缺失时 `version`），且 `tenderVersion != revision` 断言；附件键只取 `attachmentsVersion`（缺字段回退 `v<version>`）；`revision` 只出现在 If-Match/ETag/同步/冲突语义中。
43. `source.snapshot` 与 `archiveOverride`：snapshot 全字段可选/可 null、旧项目缺 snapshot 中性降级不编造；`archiveOverride` 不向普通用户界面渲染（仅诊断/管理台）。

---

## 11. 待对齐 / 待 owner 决策清单与契约缺口

### 11.1 待 owner/架构师确认（仅保留真正未决；其余标已定）

1. **生产数据量（已实核，不阻塞；113 SSH 只读补核继续）**：PlatformOwner 2026-12-24 实核 `1.94.55.61`：`radar_tender` 369 行（未删；客户端可见 130、去 reject 进 feed 84）、`radar_news` 61、启用源 6、`radar_analysis` 23（valid report 5）、知识库 5（1 篇文档）；按 10 万行余量设计够用。桌面侧仍把同步页大小/间隔做成常量（`limit=100`、前台 60s/定时 5min，§3.2），便于按生产数据调整；113 SSH 只读补核仍按契约 §10.1 做、不阻塞本稿。
2. **标书项目归属 F（仍待 owner 拍板）**：本机 + `project.json.source.accountId`（旧数据 `local`）+ `source.snapshot` 只是**设计基线**，不等于拍板；待 owner 决定：平台账号资产 vs 本机资产？旧 `local` 项目登录后可见性/是否提供 APP 内认领？账号间共享/导出？（§8.4）
3. **归档后未认领商机结果回填权限（最终由 owner 定）**：当前基线保持现状（仅 owner 或 `CanClaimAny`，contract-v1 §10.4）；普通用户本地仍可选「已中标/未中标」，服务端 403 时只做 403 常驻文案，**不加提前提示**（§5.6）。若 owner 后续放宽为任何有写权限用户可回填，桌面不需改 UI，仅服务端放开。
4. **（已定/冻结，不再待确认）批注 `anchor`/`basedOn` 与旧 `feedback.id`**：P1 平台不存 `anchor/basedOn`（导入丢弃、本机保留显示）；旧 `feedback.id` 沿用原样、新增 `feedbackId` 为真行 id，桌面只做 additive 消费。
5. **（已定/冻结，不再待确认）sweep 对 `band=reject` 与 21 行历史 `deadline_passed excluded`**：按契约冻结（reject 也归档、21 行保持 excluded 不迁移）；桌面只按返回的 `archiveState/archiveReason` 展示，不自行推断。
6. **（已定/冻结）contract-v1 其它项**：导出/附件 P1 范围按推荐（format/仅首次 downloaded_at/无管理页）；`deadline` 置 null 不自动恢复；`archive_override` 仅重新 archive 清除；`TENDER_ARCHIVED` 用 409（桌面按 409 实现）；工具写通道采用方案 A（主进程缓存 revision 注入 `If-Match` + 生成 `Idempotency-Key`，§5.7）；`archiveOverride` P1 不向普通用户展示（仅诊断/管理台）；旧服务端探测 P1 不新增端点/字段（字段探测 + delta 404 判 legacy；P2 再考虑 `/v1/me` 的 `apiLevel`）。

### 11.2 contract-v1 与初始冻结摘要（desktop-design v0 依据）的冲突/细化清单（旧口径 → 新口径）

| 项 | 初始任务摘要口径（v0 依据） | contract-v1 最终口径（设计以此为准） | desktop 设计处理 |
|---|---|---|---|
| 详情 ETag | 「弱 ETag = 用户+请求指纹+响应摘要」笼统涵盖所有响应 | 详情 `ETag: W/"<revision>"`（与 If-Match 同值域）；列表/delta/news 才是用户+请求指纹+响应摘要弱摘要（§6.4） | §3.6：详情用 revision 做 `If-None-Match`；搜索页按请求指纹+ETag 缓存；不把摘要 ETag 用在详情 |
| 写回包字段 | 「所有写回包带最新 revision」 | tender 相关所有写回包同时带 `revision/attachmentsVersion/archiveState/archivedAt/archiveReason`（§3 通用约定，§3.1 各端点） | §5.1/§5.2 按全集消费并回填缓存/归档态 |
| If-Match 格式 | 仅说 `If-Match` 头（未给格式） | 唯一冻结 `W/"<十进制 revision>"`；不支持 `*`/强 ETag/裸数字；非法 400（§3） | §5.2 `formatIfMatch`；§10.2 #21 断言 |
| 批量导入回包/原因枚举 | `{imported, skipped:[{sourceLocalId, reason}]}`，原因枚举「契约写死」但未给 | `{imported, importedItems:[{sourceLocalId,id}], skipped:[{sourceLocalId, tenderId?, reason, existingId?}], revision}`（`importedItems` 为 PlatformOwner addendum）；reason=`tender_not_visible|tender_deleted|tender_excluded|invalid|duplicate`；重放带 `Idempotent-Replayed`（§3.2#23，§5） | §6.4 用 `importedItems` 直接映射 `platformNoteId` + 文案表 + `existingId` 映射 + 结果摘要；`duplicate` 视为已导入 |
| delta 分桶与分页 | 说 `since=<opaque>`、独立端点、token 单调、失效 400；未提桶键/nextCursor 语义 | 客户端按 `(platformUserId,archiveState,includeReject)` 分桶；`nextCursor` 作下一页 `since`；首次空 `since` 全量 `removed=[]`；403 清缓存重置 token（§6.1–6.3） | §3.1/3.3/3.5 按桶实现（P1 用 all 单桶），token 只在 false 写、403 清缓存 |
| 归档写矩阵 | 允许「回填 won/lost、追加编辑批注、反馈、导出、读详情/附件/时间线/历史 L3」 | 额外允许：取消既有分析、批量导入本地批注、管理员补附件、导入标书（详情 200）；禁止含改派（管理台）与客户端上传/新增附件；`status.note` ≤4000 承载结果原因（§7.2，§3.1#8） | §4.3 矩阵 + §5.6 结果回填 note；管理员/改派列入「桌面侧无需改动」 |
| 归档/删除错误码与旧兼容 | `TENDER_ARCHIVED` 409；`TENDER_DELETED` 仅新接口/带 If-Match 409，旧路径 404 | 同左；并明确 `current` 精确字段、校验优先级（428→400→404/DELETED→REVISION_CONFLICT→ARCHIVED→业务）、`TENDER_ARCHIVED` 文案口径（§4） | §4.2/§5.3 全表 + 优先级只作为服务端保证，桌面按码呈现 |
| 批注权限/字段 | 只提 `radar_annotation`、team 可见、无权限 404、作者可改删、自增端点 /v1 与 /admin、`(author_id,source_local_id)` | 明确 `canEdit` 由服务端给、`authorName` 快照、`editedAt`、软删不回显、20k/1000 上限、`source` 字段、编辑/删除也要强制 If-Match+Idempotency-Key（§2.4，§3.2） | §6 按服务端 `canEdit`/上限/软删实现；不猜作者 |
| `source.snapshot` | 任务 F 只提 `source.accountId` | contract §9.10 增 `source.snapshot`（title/buyer/deadline/tenderVersion/fetchedAt）并用于 404/403 本地降级；PlatformOwner 已定：桌面本地结构，平台不校验，全部字段可选/可 null，旧项目缺 snapshot 中性降级 | §8 加入 snapshot 与降级行（全部可选/可 null，已定） |
| 本地数据分桶 | 说按账号隔离/旧桶保留，未给位置 | 明确可沿用 `store.json` 内分桶或新桶路径；可清空仅 `radar-cache/attachments`、ViewSnapshots、`bw:project-list:cache:v1`；`shared` 留原桶；隐私账本不按账号重置（§9.1–9.3、9.11） | §2.3 选**每账号独立文件**（避免旧解析器丢字段/旧版本覆盖）；清空范围严格按契约 |
| 时间线/导出 | 任务只提前「子资源由父行 revision 带出」；未要求时间线扩展 | 时间线新增固定事件目录/排序/新 kind；`radar_export` 最小台账、`exportId/feedbackId` additive（§2.5、§2.6、§3.1#11/#12） | §4.3/§5.5 扩展 normalize/渲染；导出回填 revision；无管理 exports 页 |
| 资讯窗口 | 任务未展开 | 契约纳入 `GET /v1/news` 新参数/`/v1/news/:id`/`radar_news.revision`（§3.1#17/#18） | 桌面现有无参数 `listNews` 不动 → 标「桌面侧无需改动」；仅错误传输链共享升级 |
| 单组织/`radar_sequence` | 已说明无 tenant_id、全局序列 | 契约 §2.1.1 冻结 DDL 与发号方案 | 桌面只消费 revision，不请求/不存 tenant_id → 标「桌面侧无需改动」 |

### 11.3 契约缺口 / 需要补充对齐（原 15 条均已定或已由 platform addendum 解决；保留编号供追溯）

1. **（已由 platform addendum 解决）列表/delta 批注数量字段**：平台侧 `SparkiiRAG` PR #73 §12 addendum 已 additive 增 `annotationCount?: number`（该 tender 未软删的 team 可见批注数；0 也返回、不省略）。消费规则：列表/delta items 字段存在（含 0）显示 `批注 {n}`（`批注 0` 与无字段区分）；字段缺失不编造，回退已加载缓存规则（§6.2、§9.3 A）。
2. **（已由 platform addendum 解决）`error.current.claimedByName?`**：平台 addendum 已增可选 `claimedByName`（`claimedBy` 非空且能查到非空昵称才给键，否则不给键）。消费规则：409 `REVISION_CONFLICT` / 428 等带 `current` 的冲突文案优先 `claimedByName`；缺键回退短 id /「已认领（其他成员）」；`claimedBy` 空才显示「未认领」（§5.3、§9.3 C）。
3. **（已由 platform addendum 解决）import 响应 `importedItems`**：平台 addendum 已在 `POST /v1/annotations/import` 响应增 `importedItems:[{sourceLocalId,id}]`（仅本批成功插入项，`skipped` 语义不变）。消费规则：直接用 `sourceLocalId→id` 映射写本地 `platformNoteId`，不做任何内容/正文比对猜测、不为映射额外刷新列表；`skipped` 文案表保持不变（§6.4）。
4. **（已定）`source.snapshot` 形状/兼容**：桌面本地结构，平台不校验；全部字段可选、可 null；`normalizeSource`/`sourceTag` 保留可选字段，旧项目缺 snapshot 中性降级（§2.6、§8.1）。
5. **（已定）工具写通道头传递（方案 A）**：`tenderRadarRemoteExecutor` 由主进程从本地缓存取该 tender 最新 `revision` 注入 `If-Match` 并生成 `Idempotency-Key`，与按钮写共用同一套冲突语义；不要求模型传 `expectedRevision`（§5.7）。
6. **（已定）旧服务端 capability 探测**：P1 不新增端点/字段，沿用「字段探测 + delta 404 判 legacy」（§0.2 A-2、§1.3）；P2 再考虑 `/v1/me` 的 `apiLevel`。
7. **（已定，当前口径；最终由 owner 定）`TENDER_ARCHIVED` 下未认领商机结果回填**：保持现状（仅 owner 或 `CanClaimAny`）；桌面只做 403 常驻文案，不加提前提示（§5.6、§11.1 #3）。
8. **（已定）单桶 `archiveState=all` 合法性**：平台确认单桶 `all` 合法；`removed` 的 `archived`/`unarchived` 在单桶下不发生，§3.4 保留供未来多桶窗口；`band_reject` 与 21 行历史 `deadline_passed excluded` 按契约冻结（§3.1、§3.4）。
9. **（已定）批注列表/详情无 ETag**：P1 平台无 ETag；桌面按父行 `revision` 变化联动拉取正确（§6.5）；不依赖 304，若后续加 ETag 再按 §3.6 边界消费。
10. **（已定）附件 `attachmentsVersion` 因解析完成推进导致重下载**：契约冻结不回退；桌面按新键重取，**不许擅自同键复用**；P2 再谈 `TenderAttachment.contentHash`（§7.3）。
11. **（已定）项目列表缓存/项目文件按账号过滤**：桌面本地实现；已补「实现前检查项」审计入口（§8.2），逐项审计 lookup/batch、项目列表缓存键、bid-writing 项目列表与派生会话缓存。
12. **（已定）`archiveOverride` 桌面不展示**：P1 不向普通用户渲染，仅诊断/管理台使用（§0.2 已定口径列表）。
13. **（已定）`version`/`contentVersion`/`attachmentsVersion` 口径**：分析请求 `tenderVersion` 用 `contentVersion`（数值=现有 `version`）；附件键 `attachmentsVersion` 优先、缺字段回退 `v<version>`；`revision` 只用于 If-Match/ETag/delta；保留断言 `tenderVersion != revision`（§5.2、§7.1、§10.2 #42）。
14. **（已定）`status` 在归档行携带 `note` 的本地校验**：P1 保留本地 4000 校验 + 提醒（超长阻断、请求数 0）；服务端超长 400 兜底（§5.6、§10.2 #24）。
15. **（已定/冻结）`feedback` 旧 `id` 语义与本稿消费**：旧 `feedback.id` 沿用原样、新增 `feedbackId` 为真行 id；桌面只 additive 消费，不改旧 `id` 字段类型（§11.1 #4）。

---

### 附：本文用到的关键现状证据（快速索引）

- 同步/列表：`apps/desktop/agents/tender-radar/surface/index.tsx:121-124`（附件键）、`:141-179`（状态）、`:464-534`（load/loadMore/失败清空/500 上限）、`:625-649`（详情回填）、`:1230-1242`（platform-status）、`:1344-1373`（附件读取缓存）、`:1377-1395`（detailActions）、`:1448`（同步状态）、`:1565-1582`（toast/modals）。
- 模型/类型：`apps/desktop/agents/tender-radar/surface/model.ts:7,24-31,53-64,146-178,1407-1432`；`packages/connectors/src/tender-radar/types.ts:6-25,63-103,118-120,170-183,217-244,293-310,397-400`；`normalize.ts:15,201-257`。
- 写路径/错误：`index.tsx:856-1006,1008-1028`；`api-client.ts:68-115,135-175,310-330,371-403`；`packages/connectors/src/tender-radar/client.ts:61-84,170-190,333-343,392-438`；`apps/desktop/electron/main/external-service.ts:139-142,225-252,617-620,730-782`；`external-service-registration.ts:24-25,151-222,243-357`；`apps/desktop/electron/preload/api-types.ts:100-101,584-618`。
- 本地存储/隐私/项目：`apps/desktop/electron/main/tender-radar-personal-store.ts:4,15-21,208-252`；`surface/personal-store.ts:123-146,273-275`；`electron/main/tender-radar-local-actions.ts:94-120,187-214`；`electron/main/agent-data-service.ts:88-105,165-173`；`electron/main/platform-session.ts:33,306-334,471-473,848-890`；`electron/main/settings.ts:54-70`；`electron/main/paths.ts:11-18`；`electron/main/workspace.ts:36-45`；`shared/bid-project/project-store.ts:48-53,171-180,183-199`；`shared/bid-project/project-list-cache.ts:26,41-42`；`electron/main/chat-session-titles.ts:170-183`；`electron/main/ipc.ts:333-352,373-410,3449-3504`；`shared/bid-project/tender-handoff.ts:200-216,383-406`；`agents/bid-writing/surface/index.tsx:1510-1560,2487-2530`；`agents/tender-radar/surface/bid-import.ts:317-395,450-454`。
- 反馈/设计规则：`DESIGN.md:100-135`；`apps/desktop/shared/feedback/index.tsx:1-36,39-54,86-157,173-244,267+`；`feedback.css:11-35`；`components/radar-forms.tsx:87-89`；`components/radar-toast.tsx:6-28`；`components/radar-detail.tsx:40,126,422-424,474,487-493,604,654-695,713-754,824-872`；`components/radar-list.tsx:107-188`；`docs/design/evidence-rules.md:1-80`；`apps/desktop/src/shell/PlatformSection.tsx:304,308`。

- 平台契约：`SparkiiRAG` PR #73 · `docs/design/radar-lifecycle-p1/contract-v1.md`（§1–§10）；平台实现设计 `docs/design/radar-lifecycle-p1/platform-design.md`。
