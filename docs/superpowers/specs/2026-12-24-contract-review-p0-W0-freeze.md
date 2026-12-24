# 合同审核 P0 · W0 接口冻结与契约核对（冻结文档）

- **日期**：2026-12-24
- **分支**：`YueDJ/contract-p0-w0`（based on `YueDJ/contract-config-assets-v0` `d924d6cd`，已含 P0 spec `733c32cf` 与 config assets）
- **契约依据**：SparkiiRAG `docs/design/contract-review/config-contract-v1.md` @ `e7829b79f6b4001ef39c291efe0a646e7a933c75`（共 1619 行；下文 `契约 Lxxx` 均指该 commit 该文件行号）
- **Spec 依据**：`docs/superpowers/specs/2026-12-24-contract-review-p0-design.md`（rev.6；§3/§4/§5.1/§5.4/§6.1/§7.1）
- **W0 范围**：只冻结接口（类型草案/文档）、落测试 fixtures、完成 T2/T3 spike 与核对结论；**不实现 W1–W7 业务代码、不改现有运行逻辑、不改 seed/law/golden 内容**。
- **本文地位**：**W1–W7 的接口契约**。任何后续发现与本文冲突，先按本文冻结接口实现；如需变更，改本文并同步 domain/types/fixtures。

---

## 1. W0 交付物清单

| 类别 | 路径 | 说明 |
|---|---|---|
| 领域接口草案 | `apps/desktop/shared/contract-review/domain.ts` | 内部领域枚举/类型/常量/纯函数 labels（含 `ReviewItem`/`Anchor`/`LegalBasisRef`/`ReviewResultPackage`/`TemplateCheckSummary`/`TemplateModel`/`ReviewDecision`/`ContractProgress`）；wire 字段不进本文件 |
| 配置接口草案 | `apps/desktop/shared/contract-review/types-config.ts` | `NormalizedContractConfig`/`ContractConfigViewState`（含脱敏 `configSummary`）/`PinnedConfigSnapshot`/`ConfigCacheFile`/`BootstrapContractSlice`/preflight/start/export 载荷 + `CONTRACT_IPC_CHANNELS`；**不含 etag/票/规则全文/clauses 原文跨 IPC** |
| 文档结构接口草案 | `packages/connectors/src/document/types.ts` | `DocumentStructure`/`DocumentBlock`/`DocumentTable`；`ParsedDocument.structure?` 可选，保持现有 `document.read` 输出兼容（W2 实现解析） |
| Seed 同步 fixture | `apps/desktop/test/fixtures/contract-review/seed/platform-seed-ids.json` | spec §3.4.2 写死的 45 个 id 升序 JSON 字符串数组 |
| 契约响应 fixtures | `apps/desktop/test/fixtures/contract-review/config/**`（26 个 JSON + `README.md`） | 契约 v1.3 示例 / spec §3.1.5 错误语义 / bootstrap / 模板 ok·forbidden·missing·disabled·异常缺字段 / datasets·missing·空绑定 / history 单版本 / rollback / 409 三键 |
| 法规库 checksum fixture | `apps/desktop/test/fixtures/contract-review/law/expected-checksums.json` | `library.json` 的 manifest checksum + 96 条 entry checksum 期望值 |
| T2 spike | `apps/desktop/test/fixtures/contract-review/spike/docx/**` | 4 个 docx fixture + sha256 + `generate-fixtures.mjs` + `run-spike.mjs` + `t2-results.json` + `REPORT.md` |
| T3 spike | `apps/desktop/test/fixtures/contract-review/spike/t3-workspace.md` | 工作区重定位/切换与导出 fence 核对 + 临时 workspace 探针物证 |
| 冻结文档 | 本文件 | W0 冻结清单 + §7.1 逐项核对（契约行号）+ 差异/最小处理 + W1–W7 拆分建议 |

---

## 2. 冻结接口

### 2.1 `domain.ts`（内部领域，B17）

- **枚举/类型**（值与契约 v1 同名只为可读；契约改名/增删只改 adapter 映射）：
  - `Severity = 'high'|'medium'|'low'`；labels：`high=必改`、`medium=建议争取`、`low=需确认`
  - `NegotiationTier = 'must_hold'|'priority'|'concede'|'legal_confirm'`；labels：`必须坚持/重点争取/可让步/需法务确认`
  - `RevisionSlot = 'a'|'b'|'c'`；`FallbackTier = 'must_hold'|'priority'|'concede'`
  - `OurRole = 'party_a'|'party_b'`；`BusinessLine = 'bim'|'software'|'procurement'|'subcontract'|'other'`
  - `ReviewCategory` = 11 通用 + 3 专项（`general/parties/scope/payment/delivery/change/ip_confidentiality/breach/dispute/attachments/negotiation/bim_special/software_special/procurement_special`）
  - `ContractType = 'bim'|'software'|'procurement'|'subcontract'|'nda'|'service'|'sales'|'lease'|'other'`（B12 闭集）
- **类型**：`Anchor`、`LegalBasisRef`、`EvidenceRef`、`ReviewItem`、`ContractElements`、`TemplateClause`/`LockedClause`/`FillableField`、`TemplateModel`、`TemplateCheckSummary`、`KnowledgeStatus`、`LawLibraryStatus`、`DiagnosticsSummary`、`ReviewResultPackage`（`schemaVersion:2`，含 `seedVersion`、`configVersion/configSource`、`templateCheck`、`needsConfirm`/`legalConfirmDefault`、`summary.needsLegal` 等）、`ReviewDecision`/`ReviewDecisionsFile`、`ContractProgress`。
- **关键口径（B9/B16/B6/A，不要改）**：
  - `needsConfirm` = `severity==='low'` 或 anchor 降级（模糊/多匹配/未验证）；`escalation.required` = `needsConfirm`；**不等于需法务**。
  - `needsLegal` 不在 `ReviewItem` 默认字段上；生成时默认值 = `ReviewItem.legalConfirmDefault`（仅 `default_tier==='legal_confirm'`），用户复核后落 `ReviewDecision.needsLegal`；`ReviewResultPackage.summary.needsLegal` 为生成时计数，UI 按 decisions 重算。
  - `proposedText` 权威 = 规则 `revisions[建议槽]`（`must_hold→a`、`priority→b`、`concede→c`、`legal_confirm→a`）；`fallbackTexts` 仅其余槽位按顺序去重。
  - `TemplateModel.comparisonEnabled: boolean | null`：`null` 仅用于「ok 但 wire 缺/非法 comparison_enabled」→ W3/W4 归 `skipped/template_invalid`，**严禁 coercion 为 false**；只有 `=== false` 才是 `comparison_disabled`。受限态（forbidden/missing）`clauses/lockedClauses/fillableFields` 必须为空、`documentName` 不得保留（内部 `version` 可按需保留但不得进 configSummary/UI/结果包/导出）。
  - `TemplateCheckSummary.template` 在 forbidden/missing 只允许 `templateId`；`status='unavailable'` 只用于 forbidden/missing，`skipped` 用于无模板/未启用/规则缺失/异常响应未绑定。
  - 所有 wire 字段（`default_tier`/`template_id`/`published_by`/`config_version`/`dataset_ids` 等）**只允许在 W1 `config/platform-adapter.ts` 出现**；domain/config 类型均为内部 camelCase。

### 2.2 `types-config.ts`（配置视图/缓存/pin）

- `NormalizedContractConfig`（内部完整归一化配置）：camelCase；含 `configVersion/updatedAt/publishedAt/publishedBy/company/role/businessLines/templates: TemplateModel[]/reviewRules/checklistName/knowledge/lawLibrary/warnings/templateForbiddenCount/diagnostics`。
  - `templates`/`clauses`/`locked_clauses`/`fillable_fields` **保持输入顺序不重排**；
  - `knowledge.datasetIdsEmptySemantics` 固定 `'none'`（wire 无此字段，空 `dataset_ids=[]` ≠ 全部可读库）；
  - `company.aliases` 是黑名单，仅 `company.legalName` 用于我方全称/主体识别；
  - `checklistName` 缺省 `"企业审查清单"`；客户端响应无 `changelog`，类型中不设该字段。
- `ContractConfigViewState`（**跨 IPC 唯一视图形状**）：`phase/source/userKey/active?/newVersion?/lastError?/knowledge/lawLibrary/configSummary/lastCheckedAt?` + 脱敏 `configSummary`。**绝不包含** etag 原始值、票、规则全文、模板 clauses 原文、服务端 message。
  - `configSummary`：`{ source:'enterprise'|'builtin'; configVersion; checklistLabel; company:{legalName?,aliases?}; role:{defaultOurRole,negotiationScale?}; businessLines; template: {templateId?,templateAccess,lockedCount,fillableCount,version?,documentName?}|null }`
  - `templateAccess='forbidden'|'missing'` 时 **不得**出现 `version`/`documentName`；counts 来自 `locked_clause_count`/`fillable_field_count`（缺失/缺数组不崩，缺省 0）。
- `InternalContractConfigState`：`active` 含 opaque `etag` 与完整 `NormalizedContractConfig`，**仅 Main 持有，永不跨 IPC/不序列化给 renderer**。
- `ConfigCacheFile`：`cacheVersion:3`、`platformOrigin`、`userKey`、opaque `etag`、`configVersion`、`updatedAt/fetchedAt/lastCheckedAt`、`config: NormalizedContractConfig`（不存原始信封/票）。
- `PinnedConfigSnapshot`（`users/<userKey>/reviews/<reviewId>/config-snapshot.json`）：`schemaVersion:1`、`reviewId/userKey/source/configVersion(enterprise>=1 | builtin null)/etag?/updatedAt?/publishedAt?/publishedBy?/config/seedVersion/lawLibrary{id,version,checksum}/lawSnapshotSource/knowledge`；**不含 changelog**；builtin 时 `config` 为空企业字段的 canonical 内置配置（不伪造企业字段）。
- `BootstrapContractSlice`：`featureEnabled`、`appConfig?: {status:'published',configVersion,updatedAt}|{status:'none'}|null`（`undefined`=键不出现，`null`=解析异常保守按失败）、`partial`、`roles`。
- `CONTRACT_IPC_CHANNELS`：与 §2.4 通道名一一对应（常量冻结）。
- **命名差异说明**：spec §4.1.5 写 W1 文件 `shared/contract-review/config/types.ts`；本 W0 按任务交付物命名为 `shared/contract-review/types-config.ts`。W1 可直接 import `../types-config.js`（或新建 `config/types.ts` 仅作 re-export，二者保持同一形状；**不要复制定义**）。

### 2.3 文档结构接口（`packages/connectors/src/document/types.ts`）

- 现有公开类型是 `ParsedDocument`（`document.read` 的 ToolResult `data` 形状；仓库中无 `DocumentReadResult` 符号，spec 该词为概念称呼）。W0 只新增：
  - `DocumentBlock { id, kind:'heading'|'paragraph'|'table'|'listItem'|'pageBreak', page?, paragraph?, charStart, charEnd, text, clauseNo?, tableId?, locator? }`
  - `DocumentTable { id, blockId, caption?, charStart, charEnd, rows:[{rowIndex,cells:[{colIndex,text,charStart,charEnd,rowSpan?,colSpan?}]}] }`
  - `DocumentStructure { parserVersion, text, blocks, tables?, pages? }`
  - `ParsedDocument.structure?: DocumentStructure`（仅 `includeStructure:true` 返回；默认路径不计算，旧调用输出逐字不变）。
- **不变量**：`structure.text === ParsedDocument.text` 逐字相等；T2 实测落地要求见 §5。

### 2.4 IPC 通道名冻结（spec §4.1.3/§4.4.1/§4.10.1 实际名单）

> 任务文中曾用简称 `sparkii:contractGetConfigState`/`sparkii:contractRefreshConfig`；**spec §4.1.3 的实际通道名**是下表 `sparkii:contractConfigState`/`sparkii:contractConfigRefresh`。W0 冻结 spec 实际名，**不注册**任务简称别名；请 W1/W6 按本表实现/引用。

| 方向 | 通道名 | 载荷 / 返回 | 备注 |
|---|---|---|---|
| invoke | `sparkii:contractConfigState` | → `ContractConfigViewState`（脱敏，无 etag/票/规则全文/clauses 原文） | R2/N8 |
| invoke | `sparkii:contractConfigRefresh` | `{ forceAcl?: boolean }` → 最新 view state | 普通/强制单飞分键 |
| invoke | `sparkii:contractConfigUpdateNow` | 无参 → 强制无 `If-None-Match` 拉取、应用并清 `newVersion` | 手动「立即更新」 |
| event | `sparkii:event:contract-config` | view state 变化事件 | 不推票/ETag/原始响应 |
| invoke | `sparkii:openPlatformContractSettings` | 仅管理员角色；Main 校验角色 + `server.base_url` 后 `shell.openExternal`（只允许 http/https 同源） | 无任何 admin 写通道/代理 |
| invoke | `sparkii:contractPreflight` | `{sessionId, documentPath, draftInput?: {contractType?,myRole?,businessLines?,templateId?}}` → `ContractPreflightResult`（含 `checklistPreview?`）；不创建 review/pin、不返规则全文/clauses 原文 | R3；R6 归属校验 |
| invoke | `sparkii:contractStartReview` | 新审核 `{sessionId, documentPath, input:{contractType?,myRole?,businessLines?,templateId?}}`；**resume 唯一路径** `{sessionId, resume:true, reviewId, documentPath?}` | 无 `sparkii:contractResume`；resume 不 `ensureFresh`/不 `pinForReview`/不新 reviewId |
| invoke | `sparkii:contractCancelReview` | 设取消标记 + abort | 复用 `sparkii:abortChat` 语义 |
| invoke | `sparkii:contractGetReview` | 读 review/progress/decisions；先验 reviewId 格式+session/user/owner | B13 |
| invoke | `sparkii:contractListReviews` | 当前 userKey 最近审核列表 | 只扫当前 userKey；R6 |
| invoke | `sparkii:contractSaveDecision` | 保存决策（upsert decisions.json） | 动作语义见 spec §4.6.1/4.6.2 |
| invoke | `sparkii:contractExport` | `{sessionId, reviewId, kind:'opinion'|'revised'|'clean', fileName}` → `ContractExportResult` | 走 `report.export` 审批门 + fence；T3 见 §5.2 |

禁止项（N2）：不注册任何 `/api/v1/contract-review/admin/*` 代理 IPC；不注册 `sparkii:contractResume`；不回传原始 etag/票/服务端 message（仅 `etagMatched` 布尔与人类可读错误）。

### 2.5 错误码 / 原因码与桌面处置（契约 §4.3/§4.4/§6.9 + spec §3.1.5）

| HTTP / `body.code` | `data.reason` | 桌面分类（`lastError.kind`/`phase`） | 票/缓存 | 重试 |
|---|---|---|---|---|
| 304 空体 | — | 缓存命中（`etagMatched=true`，不解析 body） | 保留；不写缓存；不调 `handleAuthFailure` | 否 |
| HTTP 404（JSON 信封或 HTML/非 JSON） | 可无 | `platform-unsupported` → 回退内置标注；TTL 10 分钟 | 不清票、不写缓存 | **不重试** |
| 非 JSON / 传输失败（含 HTTP 200 HTML、502 非 JSON） | — | `network` → `stale` + 旧缓存（无缓存内置）；错误条常驻 | 保留登录+缓存；不调 `handleAuthFailure` | 2s/10s/30s 最多 3 次 + 手动 |
| HTTP ≥500 或 `body.code=500` | 可省略 | `server` → `stale` + 旧缓存/内置 | 保留登录+缓存 | 同上 |
| `body.code=0, data:null` | — | `unconfigured` → 通用内置清单标注 | 清除/失效 active 企业缓存；进行中 pin 保留 | 否 |
| `body.code=401` | 平台既有 | `auth` / `auth-required`（清票降级未登录） | 清当前用户配置缓存 | 不自动重试 |
| `body.code=112` | `expired` / `revoked` | 同 401（`revoked` 不自动重试；不打断进行中审核） | 清当前用户配置缓存 | 否 |
| HTTP 403 或 `body.code=403`（管理端） | `web_session_required` | 管理端仅 Web JWT；桌面不调用 admin，无需消费 | — | 否 |
| HTTP 200 `body.code=403` | `client_access_disabled` | `forbidden` / `access-disabled`（云端灰显，不引导重登） | **保留票与当前用户缓存** | 否 |
| HTTP 200 `body.code=403` | `acl_not_ready` | 回退内置并标「权限未就绪」 | 保留票；文件保留；不调 handleAuthFailure | 否 |
| HTTP 200 `body.code=403` | 其他（`account_disabled` 等） | 按平台既有语义；`account_disabled` 走失效 | 按平台语义 | 否 |
| `body.code=115` | —（带 `required_version/current_version`） | 整页阻断 + 升级入口 | 保留票/保留缓存 | 否 |
| `body.code=321` 或 HTTP 503 | — | 授权未激活降级/提示，不重登 | 保留票/保留缓存 | 否 |
| HTTP 200 合法 data | — | `ready`；版本更高设 `newVersion`；同版本 ETag 变化只刷 ACL 不产生 `newVersion` | 原子写 active | 否 |
| HTTP 200 合法 data 但 `config_version < active` | — | `regression`：丢弃响应、保留 active、错误条 | 保留 active | 不加版本 |
| HTTP 200 必填块/枚举非法（`company.legal_name` 空等） | — | `invalid`：有缓存保留 + `stale` 错误；无缓存内置提示；不覆盖旧缓存 | 保留旧缓存 | 否 |
| bootstrap 键不出现 + `tenant.partial=true` | — | `bootstrap-partial` → `stale` + 保留缓存/错误条；**禁止标未配置/清缓存** | 保留 | 仍尝试 §4 |
| bootstrap `status:"none"` | — | `unconfigured` 内置标注；清除/失效 active 企业缓存（pin 保留） | 清 active | 否 |
| 模板失败分支（`403` 等不适用） | — | `TemplateCheckSummary.status/reason`：`no_template`/`template_forbidden`/`template_missing`/`template_invalid`/`comparison_disabled`/`clauses_invalid`/`rule_missing` | — | 无模板 finding、不写通过 |
| 导出审批/执行失败 | — | 面板常驻错误块（人话+轻微原因，无 stack/JSON），手动关闭、重试 | 写失败不写半成品 | 重试重新提案/受审批门约束 |

补充：客户端**永不直接展示服务端 `message`**；`body.code=409` 统一冲突 `data` 为 `{current_published_version, current_draft_etag, current_draft_base_version}`（`draft_conflict`/`publish_conflict`/`nothing_to_publish` 共用；`law_library_version_mismatch` 用 `current_version/current_checksum`）。

---

## 3. 对契约终版 `e7829b79` 的 §7.1 逐项核对结论

> 说明：`e7829b79` 文件抬头写 `v1.2 修订`、修订记录（L1617-1619）只到 v1.2（含「v1.2 终审补丁」），但**内容已包含** spec 称为 v1.3 的 3 处补丁：无草稿携带 If-Match→409 `draft_conflict`（L1080）、publish 先判 `nothing_to_publish` 再判 `publish_conflict`（L1098）、`templates[].clauses` 不排序（L71/L162）。**以 `e7829b79` 内容为权威，版本标签差异记入 §4 #1，不影响任何字段/枚举/adapter。**

| # | 核对项 | 契约证据（`e7829b79` 行号） | W0 结论 |
|---|---|---|---|
| 1 | ETag 形态：强 ETag `"cr-<config_version>-<acl_fp>"`、`Vary: Authorization`、先 ACL 后 ETag、opaque、同版本 ETag 变只刷 ACL | L74（JSON etag 逻辑值 `draft-<seq>`/`cr-<v>`，HTTP 头才带引号）、L521（`If-None-Match: "cr-3-<acl_fp>"`）、L529（`Vary: Authorization`）、L778-783（先 ACL 后 ETag；`acl_fp = hex(HMAC-SHA256(server_secret, config_version+"|"+sortedDatasetIDs.join(",")+"|"+missing_dataset_count))[:16]`；`server_secret` 复用 `RADAR_DESKTOP_TOKEN_KEY`，缺失 fail-closed 500）、L784（`If-None-Match` 精确匹配，`*` 不通配）、L786（未配置不发 ETag）、L791-792（200/304 响应头）、L821-822（摘要）。 | **一致**。桌面把 ETag 当不透明字符串存储/回传，不解析/不计算/不拼接；`acl_fp` 算法属平台侧，W1 不实现。 |
| 2 | 判定顺序：304 空体→缓存；404（JSON/HTML 均）→unsupported；非 JSON/传输失败（含 200 非 JSON）→网络失败退避；再 JSON `body.code` | L717-772（§4.3 顺序；L721 304、L722 404 任意 body、L723 其他非 JSON/传输失败、L724-756 JSON `body.code` 开关；L769-772 SMOKE-304/304-ACL/304-ACL-ERR/404 用例；L788-807 失败语义表：5xx 保留登录+缓存+重试；404 不重试）。 | **一致**。W0 fixtures 已覆盖 304/404 JSON/404 HTML/502 非 JSON/200 非 JSON/500 路径；spec §3.1.5 与契约一致，无产品差异。 |
| 3 | 管理端发布/草稿/历史/rollback/parse 精确语义（v1.3 §3/§6/§7） | L74（etag 逻辑值/HTTP 头 helper）、L452-505（§3 发布模型：L466 publish 先 `nothing_to_publish` 后 `publish_conflict`；L469 v1 `changed_fields=[]`；L482 `previous_version=config_version-1`（v1=0）；L491 单版本不返 `updated_at/rollback_of`；L502 `rollback_noop` 400）、L924（管理端仅 Web JWT；拒 `spk_`/API token → HTTP200 code403 `web_session_required`；Web JWT 过期 401 非 112）、L1024（draft/config 不含 `law_library`；`draft_etag` 逻辑值）、L1076-1083（`PUT draft` 缺 `base_version` 400 `validation_failed`；无草稿带 `If-Match`→409 `draft_conflict` 三键 null；有草稿 `If-Match` 缺失/不符 或 `base_version != row.DraftBaseVersion`→409 `draft_conflict`；忽略客户端 `law_library`）、L1098-1099（publish 判定顺序/v1 changed_fields=[]/previousVersion）、L1116（publish 响应 `{config_version,etag,updated_at,published_at,published_by}`；`etag` 逻辑值 `cr-4` 无内层引号）、L1144-1150（history 列表无 snapshot；单版本固定 8 字段无 `updated_at`/`rollback_of`，`previous_version=config_version-1`）、L1201-1232（rollback：`base_version` 必填、404 `version_not_found`、400 `rollback_noop`、清草稿、重盖 `law_library`、成功响应同 publish 且**无 `rollback_of`**，L1213/L1216/L1229 示例）、L1235-1278（`templates/parse` 成功 `{dataset_id,document_id,document_name,clauses,total_clause_count}`，失败一律 400 `validation_failed`）、L1280-1285（P1 `/rules/import-draft` P0 不注册路由，HTTP404+code404，不提供 501）、L1288-1304（错误码表；409 冲突三键 L1304）、L1309（管理台路由 `/user-setting/contract-review-settings`）、L1323-1371（§7 审计：actions 三种 P0 + P1 预留不写；`resource_kind="contract_review_config"`、`resource_id=target_id="contract_review"`；details 摘要含 `changedFields/version/previousVersion/rollbackOf?/changelog/configHash`，无 before/after 快照、无 PII、**≤8KB**；L1337/L1345/L1350/L1352-1355）、L1515-1549（持久化：表列、命名唯一索引 `uni_client_app_config_version`、不可变钩子、版本表无 `previous_version/rollback_of/updated_at` 列、**不预留 `organization_id`**、两处模型注册 dataModels + goRuntimeModels）。 | **一致**。W0 fixtures `admin-history-single-version-v3`/`admin-rollback-success-v5`/`admin-409-conflict-data-three-keys` 按此定稿；桌面不调用 admin 写接口。唯一偏差是 spec §7.4 A3 对管理台路径的假设（契约 L1309 固定 `/user-setting/contract-review-settings`），见 §4 #5。 |
| 4 | 知识库 `datasets[{id,name,doc_count}]`、`missing_dataset_count`、空语义；`aliases` 黑名单；完整清单无 `enabled_rule_ids` | L45（`dataset_ids=[]`=不绑定任何库，非全部可读库）、L105（`aliases` 是简称/别名/错写黑名单，不作我方全称）、L194（`review_rules` 完整清单全量替换，无 `enabled_rule_ids`；未知 rule id 忽略并保留 warning）、L253-273（`knowledge` 配置字段、硬约束 L257、桌面响应形状 L259-273：`dataset_ids/datasets/missing_dataset_count/top_k/similarity_threshold`；missing 仅计数不返 ID/名称；ACL 先于 ETag/304；403 `acl_not_ready` 与 500 语义）、L549（桌面响应 `knowledge` 形状无 `dataset_ids_empty_semantics` 字段）、L823（ACL 实时过滤；ACL 失败不得 304）。 | **一致**。wire 无 empty 语义字段；W0 在 `NormalizedKnowledge.datasetIdsEmptySemantics` 固定 `'none'`，fixtures 覆盖 missing/空绑定/全无权限。 |
| 5 | 法规库指针 + §8 快照端点/checksum + D4 | L49（`law_library` 服务端拥有；PUT 忽略、发布/回滚盖入）、L281-285（指针五字段：`id` 固定 `prc-contract-law`、`version` P0 `2026.12`、`updated_at`、`checksum` 64 位小写 hex、`entry_count`）、L1378（内置文件路径 `internal/service/contractreview/lawlibrary/prc-contract-law-2026.12.json`）、L1391-1392（条目 checksum = `sha256Hex(UTF-8(entry_id+"\n"+law_name+"\n"+article_no+"\n"+text))`；顶层 = `sha256Hex(json.Marshal(entries) with SetEscapeHTML(false))`，文件顺序、字段顺序 `entry_id,law_name,article_no,text,checksum`、UTF-8 无多余空白；`entry_count=len(entries)` 派生）、L1424-1469（端点 `GET /api/v1/client/contract-review/law-library/{id}[?version]`、spk、无 ACL、强 ETag `"law-<id>-<version>-<checksum[:16]>"`、304 空体、`?version` 不一致 409 `law_library_version_mismatch` 先于 ETag/304、id 不存在 HTTP200 code404 `law_library_not_found`；L1466-1467）、L1472-1485（指针/端点 mismatch 仍可用本地有效快照并标「快照版本 ≠ 平台版本」、引用标快照版本；仅无有效快照才禁引用；D4 更新提示、配置 pointer 高于本地快照时提示且不阻断）。 | **公式与实现一致**：W0 用 `library.json` 重算 96/96 条目 checksum 与 manifest `3bc337147ae64da9402e1bc586b6bd34a5e4113b1208f71755c3bea2bb8fe90f`，与文件顶层一致；entries 按 `(law_name,article_no)` 码点序升序、`entry_id` 唯一、字段顺序正确。差异仅：`library.json` 顶层带 `entry_count:96`，契约 L1392 说文件不单独存（响应派生）；见 §4 #3。 |
| 6 | 模板 B6=A 字段/形状：`templates[0].clauses[]`/`template_access`/ACL + 管理台 `templates/parse` | L46（模板 ACL 不泄露受限字段，只返计数 + `template_id/template_access/version/comparison_enabled`）、L134-190（§2.5：`templates` 0..1；`template_id/dataset_id/document_id/version/document_name/comparison_enabled/clauses/locked_clauses/fillable_fields`；`comparison_enabled=false` 关闭全部模板检查且不得输出通过；子结构校验 L161；**clauses/locked_clauses/fillable_fields 保持输入顺序不排序** L162；`fillable_fields[].clause_no=0` 合法 L178；`required` 缺省 true；桌面 ACL 三态形状 L184-187：ok 完整字段，forbidden/missing 精确 6 字段 `{template_id,template_access,version,comparison_enabled,locked_clause_count,fillable_field_count}` 不含受限字段/数组）、L556-559（§4.2 同形状；三态均带 `version`/`comparison_enabled`）、L698-713（forbidden/missing 示例精确 6 字段）、L1235-1278（`templates/parse`）。 | **一致**。桌面 seed `gen-001` 的 `_desktop.checkpoints` 已有 3 条绑定：`cp-template-mismatch`（`template.mismatch`，params `coverage_threshold:0.6,min_clauses:3`）、`cp-template-lock-changed`（`template.lock-changed`，`min_literal_chars:2`）、`cp-template-fillable-missing`（`template.fillable-missing`），且 `match_text` 与 `gen-001.checkpoints[]` 三条逐字一致（W0 node 核对通过）。W0 fixtures 已覆盖 ok/forbidden/missing/disabled/invalid/clauses 缺失/forbidden 缺 counts。 |
| 7 | Seed rule id 冻结 & `platform-seed-ids.json` & gen-001 文本同步 & 完整清单 | L1568（平台 seed 合法 JSON，`review_rules` 完整清单，无 `enabled_rule_ids`）、L1570-1572（45 条权威 id 清单与口径：平台 seed id 逐字一致；平台 seed 不含 `_desktop` 私有元数据；`legal_basis_refs` 只写法名/条号）、L1573（共享 fixture 责任：平台落 `docs/design/contract-review/seed/platform-seed-ids.json` + 校验；Desktop 落 `apps/desktop/test/fixtures/contract-review/seed/platform-seed-ids.json` + `contract-seed-sync.test.ts`；任一边改 id 同步对方并更新数组）。 | **一致**。W0 fixture 为 45 个 ASCII 升序 JSON 字符串数组，与桌面 `seed/general-rules.json` `rules[].id` 排序后逐字一致（node 核对通过；seed 文件内原顺序非升序，不影响集合契约）；`gen-001` 绑定文本同步通过。 |
| 8 | bootstrap `app_configs.contract_review` 形状 + 读取失败态 | L833-838（`tenant.features.contractReview` boolean 始终出现；读取失败仍返回 code0 + features=false + partial=true + 键不出现）、L840-847（`{status:"published",config_version,updated_at}` 或 `{status:"none"}`；读取成功必现；读取失败键不出现+partial=true+features=false；键缺失+partial → 同步异常保留缓存+错误条不标未配置；`status:"none"`→未配置回退内置）；L849-910（示例 published/none/失败）、L913-915（bootstrap 只增不改，`contract_version` 仍 `v1`）。 | **一致**。W0 fixtures 覆盖 published/none/partial；`parseBootstrap` W1 扩展读取 `app_configs`/`partial`/`features`/`roles`。 |
| 9 | 管理台权限/入口、`web_session_required`、管理台路由/管理员角色 | L924（`RequireAdmin` + 仅 Web JWT；拒 `auth_via_client_session`/`auth_via_api_token` → HTTP200 `code:403` `data.reason="web_session_required"`；非管理员 HTTP403；Web JWT 过期 401 非 112）、L1288-1304（错误码表）、L1309（管理台路由 `/user-setting/contract-review-settings`、sidebar「平台」分组 adminOnly）、L1235（`templates/parse` 同样 Web 管理员会话，P0 必须项）。 | **一致（有一处 spec 假设需记录）**：spec §3.1.4/§7.4 A3 假设管理台路径 `/user-setting/`；契约已固定 `/user-setting/contract-review-settings`（L1309）。最小处理：W6 跳转同源 `/user-setting/contract-review-settings`（若平台尚未部署该路由则回退同源 `/user-setting/`），仍只用 `shell.openExternal`、不暴露 admin 写 IPC。见 §4 #5。 |
| 10 | 平台 N5 实现依赖：表/命名索引/事务锁/dataModels+goRuntimeModels；审计 details ≤8KB/configHash；P1 `/rules/import-draft` 404 | L1280-1285（P1 路由 P0 固定不注册；验收仅 HTTP404 + `body.code=404`，不要求 reason，不提供 501/不写库/不写审计）、L1323-1371（审计 actions/`resource_kind/resource_id/target_id`/details 摘要键/≤8KB/无 PII/无 before-after；L1337/L1339/L1345/L1350/L1352-1355）、L1515-1549（表 1 `client_app_config`、表 2 `client_app_config_version` 列/命名唯一索引 `uni_client_app_config_version`/不可变钩子/不加 `previous_version/rollback_of/updated_at` 列/不预留 `organization_id`/两处注册 + 迁移启动测试）、L1553（测试覆盖清单）。 | **一致**。属平台侧实现/测试；桌面不依赖 admin/审计接口，W1 adapter 不假设组织列。 |
| 11 | 测试环境数据/账号（测试机 1.94.55.61；多库/ACL restricted 普通员工账号） | L1586-1602（§10.3 验证矩阵：建合同商务/制度/restricted 等库、seed 发布 v1、304/ACL 变更 200、未配置 data:null、模板三态、空绑定、missing 计数；管理端/权限验证；测试机→生产部署注意 `RADAR_DESKTOP_TOKEN_KEY` 透传）。 | **待联调（非 W0 可验证）**：桌面侧用 W0 mock fixtures 覆盖全部配置分支；真实 6 库/普通员工+restricted 账号、测试机 Go/Web 验证属平台侧/W 联调前置，W0 不阻塞。 |
| 12 | rollback 成功响应形状（v1.3 §6.6） | L1201-1232：请求 `base_version` 必填（L1213）、404 `version_not_found`、400 `rollback_noop`（L1216）、清草稿/重盖当前 `law_library`/`changed_fields` 相对当前已发布、成功响应同 publish `{config_version,etag,updated_at,published_at,published_by}`（L1229 示例 `config_version:5, etag:"cr-5"`）、**不含 `rollback_of`**（L1213/L1229）；回滚来源仅同事务审计 `details.rollbackOf` 与 `changelog`（L498/L502/L1354）。 | **一致**。W0 fixture `admin-rollback-success-v5` 已按此形状落盘（etag 逻辑值无内层引号、无 `rollback_of`）。 |

**§7.1 总体结论**：12 项全部核对一致，**无 BLOCK、无字段/枚举/adapter 映射变更**；仅发现 6 条文档/资产口径差异（见 §4），均给出最小处理，均不改变业务设计或契约字段。

---

## 4. 差异 / 不一致与最小处理（不改契约内容）

| # | 差异 | 证据 | 最小处理（W1–W7 执行） | 需 owner/平台确认？ |
|---|---|---|---|---|
| 1 | **契约版本标签**：spec 称终版 v1.3，`e7829b79` 文件抬头/修订记录写 `v1.2 修订`（含 v1.2 终审补丁），但内容已包含 v1.3 三项补丁 | 契约 L1/L3/L1617-1619 vs L1080/L1098/L162 | 以 `e7829b79` **内容**为权威；W0 行号引用均基于该文件内容；无字段/adapter 改动。可在后续契约 doc-only 提交补版本标签，不阻塞 W1–W7 | 建议 PlatformOwner 知会（非阻塞） |
| 2 | **Golden fixtures `contractType` 枚举**：`golden-bim-01`=`bim_consulting`、`golden-software-01`=`software_development`（seed `contractTypes` 也用这两个旧标签）；spec §3.3.1/§4.3.1 B12 冻结 `ContractType` 闭集为 `bim|software|procurement|subcontract|nda|service|sales|lease|other`，spec §6.1 示例为 `software`；golden `validate-golden.mjs` 还引用了不存在的 `seed._desktop.contract_types`/`rule.default_tier`（实际字段是 `contractTypes`/`defaultTier`） | golden `expected.json` 各 `contractType`/`expectedContractType`；seed `rules[].contractTypes/defaultTier`；spec §3.3.1/§4.3.1/§6.1 | **W3 seed adapter** 把 seed 旧标签映射进内部 domain：`bim_consulting→bim`、`software_development→software`（`procurement/subcontract/nda` 同名；未知/歧义走 fallback `other`）；**W7 golden 加载器**只做同一映射比较，或 W7 修 golden `expected.json`/校验脚本的字段名（本轮 W0 按任务不改 golden 内容）；不要扩大 domain `ContractType` 闭集 | W7 执行时记录（不改 golden 内容，W0 已列） |
| 3 | **Desktop 法规库文件带 `entry_count` vs 契约 §8.1 文件不单独存**：`library.json` 顶层 `entry_count:96`；契约 L1392 写 `entry_count = len(entries)` 派生、不单独存文件字段 | `library.json` top keys；契约 L1392；spec §3.5.1 要求离线快照含 manifest checksum/entry_count 供校验 | 无害额外字段、不参与 checksum；W3 `law/snapshot.ts` 校验时**只对 `entries` 数组按公式重算**，并断言 `entry_count === entries.length`（若存在）；平台同生成物校验同样忽略该额外字段。**不要**修改 library.json（W0 禁止改 law 内容） | 否 |
| 4 | **桌面 seed 的 `gen-001` 模板绑定 vs golden 文档说明**：golden 文档 §8 #3 称 seed 尚未写 3 条模板 checker 绑定；当前分支 `general-rules.json` 实际已含 `cp-template-mismatch/cp-template-lock-changed/cp-template-fillable-missing` 且 `match_text` 与 `gen-001.checkpoints[]` 逐字一致 | `seed/general-rules.json` gen-001；`docs/contract-review/2026-12-24-golden-v0.md` §8 #3（旧说明）；W0 node 核对通过 | W3 直接消费当前 seed 绑定；golden 文档该条为过期说明（W7 可顺手更新文档，W0 不改）；若平台 seed `gen-001.checkpoints[]` 文本与桌面不同步 → 运行时 `skipped/rule_missing`（不伪造），联调时双端核对 | 否 |
| 5 | **管理台跳转路径假设**：spec §3.1.4/§7.4 A3 假设 `/user-setting/`；契约 §6.10（L1309）固定 `/user-setting/contract-review-settings` | spec §3.1.4/§7.4 A3；契约 L1309 | W6 管理员跳转用同源 `/user-setting/contract-review-settings`；若平台部署缺该路由则回退同源 `/user-setting/`；只 `shell.openExternal`、不拼深链/不暴露 admin IPC | 平台路由部署确认（联调项） |
| 6 | **任务简称 IPC 名 vs spec 实际名**：任务文提到 `sparkii:contractGetConfigState`/`sparkii:contractRefreshConfig`；spec §4.1.3 实际为 `sparkii:contractConfigState`/`sparkii:contractConfigRefresh`，且明确无 `sparkii:contractResume` | spec §4.1.3/§4.4.1/§4.10.1；本文件 §2.4 | 一律使用 spec 实际名（`CONTRACT_IPC_CHANNELS` 常量冻结）；不注册旧简称别名；resume 走 `sparkii:contractStartReview({resume:true, reviewId})` | 否 |
| 7 | **Draft 细化（非差异）**：`TemplateModel.comparisonEnabled` 在 spec §4.11.2 写 `boolean`，但 B2 要求 ok 缺/非法 `comparison_enabled` 不得 coercion 为 false | spec §4.11.1/§4.11.2；契约 L145/L187 | W0 `domain.ts` 定义为 `boolean \| null`（`null` = invalid → `template_invalid`）；W3/W4 只把 `=== false` 判为 `comparison_disabled`；UI/TemplateCheckSummary 输出仍为 boolean（非法时跳过） | 否（实现澄清） |
| 8 | **命名澄清（非差异）**：任务写 `DocumentReadResult`；仓库实际公开类型是 `ParsedDocument`（`document.read` 返回 `ToolResult` 的 `data`） | `packages/connectors/src/document/types.ts`；`electron/main/document-read.ts` | W0 在 `ParsedDocument` 增可选 `structure?`；W2 实现结构构建，不改工具名/旧输出 | 否 |

> 未发现 schema 字段名/枚举值/错误码/校验算法需要 adapter 特判的契约偏差；`configSummary`、`TemplateCheckSummary`、`ReviewResultPackage` 类型均按契约终版冻结。

---

## 5. Spike 结论摘要（详见 spike 文档）

### 5.1 T2（`spike/docx/REPORT.md`）

- 4 fixture：`01-table-merged.docx`（4×3，rowSpan+colSpan）、`02-header-footer-footnote.docx`、`03-tracked-changes-comments.docx`、`04-plain-paragraphs.docx`；sha256 见 REPORT §2。
- **通过**：4/4 `structure.text === ParsedDocument.text`（**必须 canonical-text-first**：有表走同一 `convertToHtml→htmlToMarkdown`，无表走 `extractRawText`；不能对所有 docx 统一用 `convertToHtml`——02/03/04 会因脚注列表/末尾换行不等）；表格 4×3 合并矩阵与源 docx 一致（**表格重建可行，不降级**）；DOM 按规范化文本唯一匹配可行。
- **W2 必须落实的归一化**：有表 `DocumentTable` 从 HTML DOM（`colspan/rowspan`）而非 Markdown 构建、保留 `rowSpan/colSpan`；无表 blocks 来自 `extractRawText`；DOM 候选限定正文 `article`（排除 header/footer/footnote 容器）；匹配/高亮前移除脚注引用 `sup` 标记；保持 `renderChanges:false`（若开启则剔除 `<del>` 子树）。页眉/页脚/脚注正文不进 `structure.text/blocks`，不得伪造 anchor。
- B8 相关给 W1–W7 的结论：**不需要把表格重建降为 P1**；W5 修订/清洁版共用 `DocumentTable` 重建规则。

### 5.2 T3（`spike/t3-workspace.md`）

- `relocateWorkspace` 复制整个旧工作区（含 `output/contract-review/**`）→ 单事务更新所有共享旧路径 session → 重绑 open session → 删旧目录；`setChatWorkspace` 只切指针不搬文件。两者后 `workspace-file-service` 从当前 session record 解析当前工作区，`output/contract-review/<file>` 写入成功，`../`/绝对路径逃逸 `DENIED`。
- **W5 必须避免的坑**：若缓存审核开始时工作区路径（不用当前 session record），重定位后旧根不存在但 `admitWorkspace` 允许不存在根（`packages/approval/src/security/workspace-admission.ts:40`），`write` 的 `mkdir recursive` 会在旧路径重建目录写文件。W5 必须在提交导出/审批执行时用当前 `sessionId` 取 `chatSessions.get(sessionId).workspacePath`；审批执行前复核当前 workspace 与提案捕获 canonical workspace 一致，否则 fail closed 人类可读错误，不写旧路径。
- 产品决定不变：固定当前会话工作区 `output/contract-review/` + APP 内文件名/拒绝式校验、无原生保存框、不新增「改存位置」承诺。

---

## 6. 测试 fixtures 与现有资产核对

### 6.1 Seed fixture

- `apps/desktop/test/fixtures/contract-review/seed/platform-seed-ids.json` = spec §3.4.2 写死的 45 个 id 升序数组（单行 JSON 数组 + 换行）。
- W0 核对：fixture 升序；与 `apps/desktop/shared/contract-review/seed/general-rules.json` 的 `rules[].id` 排序后集合逐字相等（45/45）；`gen-001` 三条模板 checkpoint 绑定齐全且 `match_text` 与 `checkpoints[]` 逐字匹配。

### 6.2 法规库 checksum fixture

- `apps/desktop/test/fixtures/contract-review/law/expected-checksums.json`：`id=prc-contract-law`、`version=2026.12`、`updated_at=2026-12-24T18:10:00+08:00`、`entry_count=96`、`checksum=3bc337147ae64da9402e1bc586b6bd34a5e4113b1208f71755c3bea2bb8fe90f`、`entries[]`（按 library.json 文件顺序的 96 个 `{entry_id,checksum}`）。
- W0 核对（node 重算）：96/96 条目 checksum 与 `library.json` 记录一致；manifest `sha256Hex(JSON.stringify(entries))` 与文件顶层一致；entries 按 `(law_name, article_no)` 码点序升序；`entry_id` 唯一；对象键顺序 `entry_id, law_name, article_no, text, checksum` 与契约 §8.1 公式一致；文件顶层 `entry_count` 差异见 §4 #3。

### 6.3 Golden 格式核对（不改内容，只列差异）

5 份 golden（`golden-bim-01`/`golden-software-01`/`golden-procurement-01`/`golden-subcontract-01`/`golden-nda-01`）格式与 spec §6.1 对照：

- **已具备**：`schemaVersion=1`、`id`、`contractType`、`myRole`、`redacted=true`、`requiredFindings`（5–6 条/份，含 `ruleId/clauseNo/quote/severity`）、`expectedElements`、`expectedContractType`、`traps`、`forbiddenCitations`（均含《合同法》旧法）、`stanceExpectations`、`maxFalsePositives=2`；4/5 带 `templateFixture`（bim/software/procurement forbidden/nda；subcontract 无，spec 只要求≥2 份模板夹具）；`golden-procurement-01` 带 `contract.docx`（5×6 表格）与 `tables` 字段，满足「至少 1 份带表格 docx」；每份有 `PROVENANCE.md`。
- **差异/缺项（不影响 W0 冻结，W7 处理）**：
  1. **`contractType` 枚举**：`bim_consulting`/`software_development` 与 spec B12 domain 闭集 `bim`/`software` 不一致（见 §4 #2）。
  2. **`requiredFindings[].legalBasis` 未填**：全部用 `legalBasisPending:true`，无 `legalBasis`/entryId/checksum（golden 文档 §8 #2 已声明待 W7 在法规库快照后回填；spec §6.1 示例含 `legalBasis`）。W7 回填时必须用 `expected-checksums.json` 同版快照的 `entryId+checksum`，且不得把 `forbiddenCitations` 回填为有效引用。
  3. **`golden-subcontract-01` 无 `templateFixture`**：spec §6.1 只要求至少 2 份模板夹具（现有 4 份），可接受；若 W7 希望每份都有模板夹具再补。
  4. 无「扫描版 OCR」金标（spec 标为可选）；无 PDF 金标（5 份为 4 txt + 1 docx；spec 允许 `contract.{pdf,docx,txt}`，未强制每类）。
  5. `docs/contract-review/2026-12-24-golden-v0.md` §8 #3 关于 `gen-001` 绑定「尚未写入」为过期说明（当前 seed 已含，见 §4 #4）；`docs/contract-review/scripts/validate-golden.mjs` 中引用了旧的 `_desktop.contract_types`/`rule.default_tier` 字段名，且 `seedPath` 指向兄弟 worktree `../contract-seed-v0/...`（换 worktree/CI 不可用）；W7 修脚本时改为本仓库 `shared/contract-review/seed/general-rules.json` 并读取 `contractTypes`/`defaultTier`（W0 不改 golden/content）。
- **未发现缺文件/JSON 结构错误**；5 份合同文本与 quote 存在性未在 W0 重跑（属于 W7 校验脚本）；W0 仅核对格式/字段与 spec §6.1 对照。

### 6.4 Config fixtures 索引

见 `apps/desktop/test/fixtures/contract-review/config/README.md`（26 个 fixture + 索引；覆盖任务要求的全部场景：published、status:none、304 空体、404 JSON、404 HTML、502 非 JSON、200 非 JSON、同版本不同 ETag、bootstrap published/none/partial、datasets/missing/空绑定/全无权限、模板 ok/forbidden/missing/disabled/异常缺字段、history 单版本、rollback 响应、409 data 三键）。

---

## 7. 验证记录（W0 自检）

| 检查 | 命令/方式 | 结果 |
|---|---|---|
| 类型草案编译 | `pnpm exec tsc --noEmit --strict --target ES2022 --module ESNext --moduleResolution Bundler --skipLibCheck apps/desktop/shared/contract-review/domain.ts apps/desktop/shared/contract-review/types-config.ts packages/connectors/src/document/types.ts` | 通过（无输出/exit 0） |
| Seed fixture 核对 | node 读取 seed + fixture | 45/45 一致；升序；`gen-001` 3 条模板绑定文本逐字匹配 |
| Law checksum 核对 | node 重算 96 条 + manifest | 96/96 entry 一致；manifest 一致；排序/唯一/字段序通过 |
| Golden 格式核对 | node 扫描 5 份 `expected.json` + 文件列表 | 格式齐全；差异见 §6.3（枚举/legalBasis 未回填/旧文档说明） |
| T2 spike | `node .../spike/docx/generate-fixtures.mjs` + `node .../spike/docx/run-spike.mjs` | 4/4 canonical 结构一致；表格 4×3 矩阵一致；DOM quote 唯一命中（归一化后） |
| T3 现有测试 | `pnpm exec vitest run apps/desktop/test/chat-session-store.test.ts apps/desktop/test/workspace-relocation.test.ts apps/desktop/test/workspace-file-service.test.ts`；`pnpm exec vitest run apps/desktop/test/ipc.test.ts -t "P10 relocateWorkspace IPC"` | 45 passed (3 files)；1 passed / 214 skipped |
| T3 temp workspace 探针 | 临时 vitest（已删除，结果摘要见 `spike/t3-workspace.md` §2.2） | 重定位后新根写入成功、逃逸 DENIED；旧缓存根可被重建（W5 必须用当前 session 路径） |
| 契约核对 | `gh api ... config-contract-v1.md?ref=e7829b79...` 逐节读 + grep 行号 | §7.1 12 项结论见 §3 |

> W0 未运行全量 `pnpm test`（工作区大量已有测试且 W0 仅加类型/fixtures/docs；CI 会执行）。未修改 seed/law/golden 内容、未改现有运行逻辑。

---

## 8. W1–W7 可并行拆分建议（基于 W0 冻结接口）

```text
W0 冻结（本 PR）
 ├─ W1 配置消费 ───────────────────────────────┐
 ├─ W2 文档结构/预览 ──┬─ W3 引擎+seed+法规+模板 ─┼─ W4 编排/结果/证据/决策/知识/存储 ─┬─ W5 导出+审批
 │                     │                         │                                      └─ W6 结果页/设置 UI
 └─ W7 golden/测试/评测/e2e 选择器 ──────────────────────────────────────────────────────────────┘
```

- **可立即并行的 4 条线**（互不共享运行文件）：
  1. **W1**：`shared/contract-review/config/**`（adapter 读 W0 domain/types-config + `config/config-*.json`/`bootstrap-*.json`）、`electron/main/contract-review/config-{cache,service}.ts`、`platform-session.ts` 扩展、`contract-ipc.ts` 配置骨架、preload。**不拥 `law-library-client.ts`**；用 config fixtures + template fixtures 覆盖 6.3 全部分支（304/404/502/200 非 JSON/同版本 ETag/bootstrap partial/none/datasets/空绑定/模板 ACL）。
  2. **W2**：`packages/connectors/src/document/*`（用 W0 `DocumentStructure` 接口草案，按 T2 结论：有表同 HTML 管线、无表 `extractRawText`；`DocumentTable` 保留 rowSpan/colSpan）、`document-read.ts`、`DocumentPreview.tsx`（按 T2 DOM 归一化：正文候选、去 sup、默认 renderChanges:false 或剔除 del）。用 T2 4 fixtures 做回归；不依赖 W1/W3。
  3. **W3**：`shared/contract-review/engine/**`、`preflight/**`、`rules/**`、`seed/{schema,adapter,load}.ts`、`law/**`（用 `expected-checksums.json` 对拍）、`template/**`、`law-library-client.ts`（唯一 owner）。可先做纯函数/golden txt/模板 fixtures（`config/template-*.json`）；依赖 W0 `DocumentStructure` 接口（可与 W2 并行开发，联调用 W2 fixture/模拟 structure）；seed adapter 注意 golden/seed 旧 `ContractType` 标签映射（§4 #2）。
  4. **W7**：golden 格式修整（W7 范围：`contractType` 映射/归一化与 `legalBasis` 回填策略、修 `validate-golden.mjs` 路径/字段名、补 W7 需的模板/陷阱断言）、e2e 选择器 `agent-card-contract-review` 等；fixtures 先行不阻塞 W4/W5/W6。
- **依赖 W1/W2/W3 接口后并行**：
  5. **W4**：`shared/contract-review/{types,result,evidence,decisions}.ts`、`orchestrator/progress/run-registry/review-store/knowledge-retrieve/contract-ipc`、workflow 路由修复（B7）、R6 会话 owner/过滤。可先用 W0 domain/types-config + fixtures 写 result schema/decisions/evidence 纯函数测试；编排/存储/知识检索在 W1 view state、W2 structure、W3 engine/preflight 接口稳定后合入。`contract-ipc.ts` 在 W1 骨架上 Append，不要重写 W1 配置通道。
  6. **W5**：`export-docx/export-service.ts`、`shared/contract-review/export/**`、`write-tool-presentation.ts`、`report/index.ts` 小改。可用 W0 `ReviewResultPackage`/`ReviewDecision` 类型 + T2 docx fixtures + `templateCheck` 接口先做 docx XML/表格/清洁版等式/文件名/审批测试；按 T3 结论：导出时从当前 session record 取 workspace 根、审批执行复核 workspace 一致性。与 W4 可并行（W4 提供 result/decision 模型，W5 先按类型 mock）。
  7. **W6**：`agents/contract-review/surface/**` 新工作台/15 屏（除 `DocumentPreview.tsx` 主体归 W2）、`ReadonlySettings`、`TemplateSummary`、`UploadConfirmBar`、`ExportPanel`、`ContractNoticeBar`、`LegacyView`、state 纯函数。可用 W0 `ContractConfigViewState`/`configSummary`/config fixtures 做设置/确认条/错误条/模板不可用否定的组件测试（mock `window.sparkii`）；preflight/start/saveDecision/export 依赖 W1/W4 IPC，但可按契约类型先行。
- **文件归属避碰（沿用 spec §5.2）**：
  - `shared/contract-review/domain.ts` / `types-config.ts`：W0 冻结；W1/W2/W3/W4/W5/W6 **只 import**，不要改定义；若必须新增类型先改冻结文档并通知。
  - `packages/connectors/src/document/types.ts`：W0 草案；W2 实现解析时可补字段但需保持 `ParsedDocument` 兼容与 `structure.text` 不变量。
  - `contract-ipc.ts`：W1 建配置通道/skeleton；W4/W5 只 Append 各自 handler；W6 不改 Main。
  - `DocumentPreview.tsx`：W2 主体；W6 只传 props/集成。
  - `law-library-client.ts`：W3 唯一 owner；W1 不实现。
  - `seed/general-rules.json`、`law/library.json`、`test/fixtures/contract-review/golden/**`：W0 不改；内容变更走各自 owner PR；改 seed id 必须同步 `platform-seed-ids.json` 双端。
- **建议合入顺序**：W1/W2/W3 可并行 PR（均基于 W0 接口）；W4 在 W1+W2+W3 接口就绪后合并；W5/W6 可在 W4 接口（result/decision/export IPC）稳定后并行合并；W7 最后（或与 W4 并行跑离线评测）。每个 PR 不 merge 直到评审通过。
