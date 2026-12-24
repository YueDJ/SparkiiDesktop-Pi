# 合同审核 P0 · 测试机真机联调报告（1.94.55.61）

- 日期：2026-12-24
- 分支：`YueDJ/contract-p0-joint-e2e`（基于 main `11dc263f`；不 merge）
- 测试机：`http://1.94.55.61`（HTTP 无 TLS）
- 桌面版本：`0.1.7`；seedVersion：`2026.12.0`；法规库：`prc-contract-law` `2026.12`（96 条）
- 数据脱敏：本文不包含任何口令、token、JWT、spk_ 票或真实账号邮箱；只保留状态码、ETag 逻辑值、checksum、摘要与文件哈希。

## 1. 结论

| 项目 | 结果 |
|---|---|
| 只读真实 HTTP 契约定点（登录/bootstrap/config/304/法规库/检索/admin 权限） | **PASS**（57/57） |
| ACL 变更（`CR制度9517` → admins → 复检 `missing_dataset_count=1` → 恢复 company → 旧 ETag 304） | **PASS** |
| 模板绑 restricted 库发布 → 员工 `templates[0]` 精确 6 字段 forbidden → 恢复 v16 内容 | **PASS** |
| 桌面真实模块链路（真实 HTTP config/law/knowledge + scripted mock LLM + 真实审批门/导出 docx） | **PASS**（27/27） |
| 测试机配置/ACL/模板绑定恢复 | **已恢复内容**：published 版本号因不可变历史为 **v18**，`config_hash` 与 v16 逐字节一致，draft=null，模板绑定原状，ACL company；详见 §5 |
| 桌面侧修复 | 1 项：法规库快照缓存目录修正到 `contract-review/users/<userKey>/law-library/...`（§6） |
| 未验证 | Electron GUI 实机冒烟、真实 LLM 模型、生产 113 未配置真实 GET（未触碰生产）（§3.3） |

## 2. 真实 HTTP 验证结果清单

所有会话均通过真实 `PlatformSession.login()`（`GET /api/v1/client/login/public_key` → `POST /api/v1/client/login`，双层 RSA/base64）建立 `spk_` 客户端会话；脚本经去敏日志记录。

### 2.1 登录 / bootstrap / 配置消费（真实 HTTP）

| 检查 | 结果 | 证据 |
|---|---|---|
| EMP 登录 + bootstrap live | PASS | `state=live`，`user.roles=["user"]`，`features.contractReview=true`，`app_configs.contract_review={status:"published",config_version:16,...}`，`tenant.partial=false` |
| 配置 GET 200 形状 | PASS | 200，`ETag: "cr-16-b673001b5ccf4565"`，`Vary: Authorization`，`Cache-Control: private, no-store`；14 个顶层字段与契约一致 |
| 45 条 review_rules | PASS | id 集合/顺序与桌面 seed 完全一致；45/45 逐字段（category/title/severity/enabled/checkpoints/default_tier/revisions/basis）与 seed 公共映射一致；`gen-001` enabled=true/default_tier=legal_confirm/首条 checkpoint 原文一致 |
| 模板 ok | PASS | `template_access=ok`，2 条款（顺序保持），`comparison_enabled=true`，1 locked/1 fillable；`document_name=2026 版软件委托开发合同模板.docx`，version=`2026.12` |
| knowledge v16 | PASS | `dataset_ids=[CR合同商务9517, CR制度9517]`，`datasets` 顺序/名称一致，`missing_dataset_count=0`，`top_k=8`，`similarity_threshold=0.55` |
| law_library 指针 | PASS | `id=prc-contract-law`、`version=2026.12`、`entry_count=96`、`checksum=3bc337147ae64da9402e1bc586b6bd34a5e4113b1208f71755c3bea2bb8fe90f`，与打包 `library.json`/`expected-checksums.json` 一致 |
| adapter 诊断 | PASS | 真实 v16 配置 `diagnostics=[]`；视图状态无 etag/token/规则正文/clauses 原文泄露 |
| config 缓存落盘 | PASS | 路径 `<dataDir>/contract-review/users/<userKey>/config-cache.json`（userKey=`80cbf0e4f5b4959a`，由 origin+userId/email 派生），cacheVersion=3，opaque etag 原值保存，无 `spk_`/口令 |
| 条件请求 If-None-Match → 304 | PASS | 带 `if-none-match: "cr-16-b673001b5ccf4565"` → HTTP 304 空体；桌面 `phase=ready/source=cache/etagMatched=true`，版本仍 16，不写缓存、不解析 body、不清票 |
| 新 service 复用磁盘缓存 | PASS | 重新创建 `ContractConfigService`：`init()` 读缓存 ready/cache；首次条件请求再次带 opaque ETag → 304 |
| bootstrap 策略观察 | INFO | 实际 `policy={client_access_enabled:true,llm_mode:"gateway",gateway_base_url:"",min_client_version:""}`；平台代码默认即 gateway（env 说明里的 direct 已过时）；`gateway_base_url=""` 时桌面按契约 §5 回落本地手配模型，无桌面阻断 |

### 2.2 ACL 变化（真实 PUT `/api/v1/datasets/{id}/access`）

| 检查 | 结果 | 证据 |
|---|---|---|
| 原状态 | PASS | `CR制度9517`：`access_mode=company`，`grants=[]`（先 GET `/api/v1/datasets/{id}` 确认） |
| 改 admins | PASS | Web ADMIN JWT `PUT .../access {"access_mode":"admins","grants":[]}` → HTTP 200 code 0；复读 `access_mode=admins` |
| 旧 ETag 请求 → 200 新 ACL 指纹 | PASS | 带旧 `"cr-16-b673001b5ccf4565"` → HTTP 200；新 `ETag: "cr-16-d62c583d3732129e"`；`config_version=16` 不变；`knowledge.dataset_ids=[CR合同商务9517]`，`datasets` 仅 1 项，`missing_dataset_count=1`；无被隐藏库 ID/名称 |
| 桌面同版本 ACL 刷新 | PASS | `ensureFresh` 带旧 ETag → 200；`active.configVersion=16`、新 opaque ETag、`etagMatched=true`、`newVersion=undefined`；rules/templates/company 原样保留，仅 knowledge/etag 更新；磁盘缓存同步更新 |
| 缺库检索语义 | PASS | 真实 `/api/v1/retrieval` 请求体 `dataset_ids` 仅含 `CR合同商务9517`（不传无权库），`page_size=8`、`similarity_threshold=0.55`；`knowledgeStatus.missingDatasetCount=1`，真实返回 1 个 chunk |
| 改回 company | PASS | Web ADMIN JWT `PUT` 回 `company` + 原 `grants=[]` → HTTP 200 code 0；复读 `access_mode=company`、`grants=[]` |
| 旧（变更前）ETag → 304 | PASS | 带 `"cr-16-b673001b5ccf4565"` → **HTTP 304 空体**（bodyLength=0） |
| 用 admins 期 ETag 请求 → 200 恢复 | PASS | 带 `"cr-16-d62c583d3732129e"` → 200，返回原 ETag `"cr-16-b673001b5ccf4565"`，2 库、missing=0 |
| 桌面恢复 + 再 304 | PASS | 桌面刷新回 2 库/missing=0/v16/无 newVersion；磁盘缓存恢复原 ETag；下一次条件请求 304（source=cache, etagMatched=true） |

### 2.3 模板 forbidden（真实 admin draft/publish → 员工端 6 字段）

| 检查 | 结果 | 证据 |
|---|---|---|
| 发布前 | PASS | admin `GET config` published v16、draft=null、`law_library_current` 同 checksum |
| PUT draft 绑 restricted 库文档 | PASS | `PUT /api/v1/contract-review/admin/draft` `{base_version:16,config:{...templates[0] dataset_id=CR财务9517, document_id=财务内控手册文档,...}}` → 200，`draft_etag=draft-23`，`base_version=16`，响应 config 无 `law_library` |
| 发布 v17 | PASS | `POST /admin/publish` `{draft_etag,changelog}` → 200 `{config_version:17,etag:"cr-17",...}`，无 `rollback_of`，草稿清空 |
| 员工端真实 v17 响应 | PASS | 带旧 ETag → 200；`config_version=17`；`templates[0]` **精确 6 字段**：`comparison_enabled, fillable_field_count, locked_clause_count, template_access, template_id, version`；`template_access="forbidden"`，counts=1/1；`template_forbidden_count=1`；响应不含受限文档名/ID/数组/excerpt/title/label |
| 桌面 adapter | PASS | `TemplateModel`：`templateAccess=forbidden`，`clauses/lockedClauses/fillableFields=[]`，无 `documentName`，counts=1/1；`configSummary.template` 仅 `templateId/templateAccess/lockedCount/fillableCount`（无 version/documentName/comparisonEnabled） |
| 模板检查 | PASS | `status=unavailable`、`reason=template_forbidden`，findings=[]、checks=[]、`templateChecksSkipped=true`；summary.template 仅 `{templateId}`；不出现通过结论 |
| 桌面 config service 消费 v17 | PASS | 强制无 If-None-Match 拉取 → enterprise v17；视图/summary 不泄露受限模板名/版本；磁盘缓存更新；不含 token/口令 |
| 真正 HTTP 验证后恢复 | PASS | `POST /admin/rollback/16` `{base_version:17,changelog:...}` → 200 `{config_version:18,etag:"cr-18",...}`（无 `rollback_of`）；见 §2.4 |

### 2.4 恢复校验（模板/ACL/配置内容）

- `GET /admin/config`：`published.config_version=18`、`draft=null`；`published.config` 与联调前保存的 v16 `published.config` **深度相等**（templates/review_rules/knowledge/law_library/company/role/checklist_name 全部一致）。
- `GET /admin/history/18` 的 `config_hash=6119588fdac56f201d91dd5028eee44bc49641a795e0a3ff126f0647713bb228`，与 `GET /admin/history/16` 的 `config_hash` **完全相同**（规范化内容逐字节一致）。
- 员工端 `GET /client/contract-review/config`：`config_version=18`，`templates[0].template_access=ok` 且 2 条款/1 locked/1 fillable（绑定回 `CR合同商务9517`/原模板文档），knowledge 2 库/missing=0，`law_library.checksum` 仍为 `3bc337…8fe90f`；新 ETag `"cr-18-2d320b759466c688"`。
- `CR制度9517` ACL 恢复 `company`、`grants=[]`。
- 说明：平台已发布版本不可变，rollback 生成新版本号 v18；v18 内容与 v16 seed 一致（`config_hash` 相同）。联调脚本有 1 项“脚本级”断言失败，原因是把 v18 的 `updated_at/published_at` 元数据与 v16 做了整体比较（时间戳必然不同），不是内容差异；其余 34/35 与 §2.4 内容/hash 恢复校验均通过。

### 2.5 法规库快照（真实 HTTP / 真实 client）

| 检查 | 结果 | 证据 |
|---|---|---|
| 200 拉取校验 | PASS | `GET .../law-library/prc-contract-law?version=2026.12` → 200，`ETag: "law-prc-contract-law-2026.12-3bc337147ae64da9"`，`Cache-Control: private, no-store`，`Vary: Authorization`；96 条，`validateLawSnapshot` 全部通过（manifest + 96 条 entry checksum） |
| 真实响应字节校验 | PASS | 原始响应 UTF-8 字节 sha256=`f9722b994bbf615360a941c694e8142ee32b3526377e1af2687cf670647b564e`；manifest checksum 与打包/expected-checksums 一致；entry_count=96 |
| 缓存落盘 | PASS | `law-library-client` 写 `<dataDir>/contract-review/users/<userKey>/law-library/prc-contract-law/2026.12-3bc337147ae64da9.json`（校验通过后原子落盘） |
| 304 | PASS | 复用 client 第二次带 `If-None-Match` → 304 空体；`etagMatched=true`，`source=cache`，不重写缓存，citationAllowed=true |
| `?version` 不一致 409 | PASS | `?version=2026.11` → HTTP 409（`reason=law_library_version_mismatch`）；client 返回 `error.kind=version_mismatch`，`mismatch=true`，`currentVersion=2026.12`，`currentChecksum=3bc337…`；回退内置有效快照并保留引用能力 |
| 不存在 id 404 | PASS | `law-library/does-not-exist` → HTTP 200 + `body.code=404`；client `error.kind=not_found`，无本地匹配快照 → `snapshot=null`、`citationAllowed=false` |

### 2.6 知识检索（真实 SparkiiRAG `/api/v1/retrieval`）

| 检查 | 结果 | 证据 |
|---|---|---|
| EMP spk_ 真实检索 | PASS | 200 code 0；配置 `top_k=8`、`similarity_threshold=0.55`、`vector_similarity_weight=0.3`、query≤400 字；命中如 `差旅与报销制度.md`（dataset=CR制度9517）与 `2026 版软件委托开发合同模板.docx`（dataset=CR合同商务9517） |
| 适配映射 | PASS | `retrieveContractKnowledge` 正确映射 `documentName/documentId/datasetId/chunkId/quote(≤600)/score`，去重并按 group 限 5 条；`status.available=true`，`retrievedChunks` 正确 |
| 空绑定/无权限/离线和 gate | PASS | `datasetIds=[] missing=0` → `no_binding` 不调检索；`datasetIds=[] missing>0` → `no_accessible_dataset`；非托管 → `offline`；gate=false → `not_configured`；均无伪造引用 |
| 超管账号检索平台侧异常（非员工通路） | **平台问题记录** | ADMIN（super_admin）spk_ 在 `dataset_ids` 含 ≥2 个库时稳定返回 `200 code=102 "retrieval search failed: Error 1406 (22001): Data too long for column 'resource_id' at row 1"`；单库正常、EMP 与 ADMIN2 正常。见 §7 |

### 2.7 管理端 / 权限契约（真实 HTTP，桌面不调用）

| 检查 | 结果 | 证据 |
|---|---|---|
| `GET /api/v1/contract-review/admin/config`（Web ADMIN JWT） | PASS | 200 code 0；`draft/published/law_library_current`（额外 `template_warnings` 为加性字段）；published v16 时 config_version=16、draft=null |
| `GET admin/history?limit=5&include_snapshot=true` | PASS | 200 code 0；列表项固定 6 字段（无 snapshot，即使传 include_snapshot），`latest_version` 正确 |
| `GET admin/history/{version}` | PASS | 16 成功固定 8 字段（无 `updated_at`/`rollback_of`，`previous_version=15`）；999 → 404 `version_not_found` |
| `POST admin/templates/parse` | PASS | 合法引用 → 200 `{dataset_id,document_id,document_name,clauses,total_clause_count}`（total=5/clauses=5）；不存在文档 → 400 `validation_failed`（无 404 分支） |
| super_admin spk_ 调 admin | PASS | HTTP **200** + `body.code=403` + `data.reason="web_session_required"` |
| 非管理员（user spk_ / user JWT）调 admin | PASS | HTTP 403 code 403（RequireAdmin） |
| 无 Authorization 调 admin | PASS | HTTP 401 code 401 |
| admin PUT draft / publish / rollback | PASS | 见 §2.3/§2.4；均按契约返回（draft_etag 逻辑值无内层引号、publish/rollback etag 逻辑值 `cr-17`/`cr-18`、响应无 `rollback_of`） |

## 3. 桌面端真实链路 / 验收边界

### 3.1 集成脚本（真实模块 + 真实测试机 HTTP）

脚本位于测试临时目录（不入库、不含密钥），编译后用仓库真实模块运行：

- **真实 HTTP 部分**：`PlatformSession`（真实 public_key/login/bootstrap）、`ContractConfigService`（真实 fetch 200/304/ACL/缓存/pin）、`LawLibraryClient`（真实 200/304/409/404/落盘/校验）、`retrieveContractKnowledge`（真实 `/api/v1/retrieval`）、admin 只读/发布/回滚接口。
- **本地真实模块部分**：`adaptContractConfig`、`runTemplateCheck`、`runContractOrchestrator`、`applyDecisionAction`、`createDecisionsFile`、`writeDecisionsFile`、`ContractExportService`、`buildContractExportDocx`、真实 `ApprovalGate/AuditStore/ConnectorExecutor/Rbac`（`report.export` 审批门）、真实 `WorkspaceFileFence`、真实 `JSZip` 解包断言。
- **脚本化 mock 部分**：`sendPrompt`（测试机无 LLM；mock 返回合法分组 JSON，包含故意编造的 lawRef 以验证引用回查丢弃）；审批决定由脚本模拟管理员批准/拒绝（走真实 gate.decide/executor.execute/audit）。

### 3.2 集成脚本断言（27/27 PASS）

- 登录/bootstrap/config：真实 HTTP，enterprise 当前发布版本（v18，内容=v16 seed）。
- pin：`pinForReview(reviewId)` 写 `<dataDir>/contract-review/users/<userKey>/reviews/rv_11111111-.../config-snapshot.json`，含 configVersion=18、etag、seedVersion=`2026.12.0`、lawLibrary checksum、knowledge；`meta/snapshot/result` 版本 pin 一致。
- 落盘路径：`<dataDir>/contract-review/users/<userKey>/reviews/<reviewId>/` 下 `meta.json/config-snapshot.json/engine.json/effective-rules.json/progress.json/result.json/partial/decisions.json/export-log.json`。
- 编排器：`status=completed`、result schema v2、configSource=enterprise、configVersion=18、lawLibraryVersion=2026.12；模板 ok 时 `templateCheck.status=evaluated`（检测到 1 locked changed / 1 fillable missing）；脚本化 LLM 发现经真实平台法规快照回查通过（entryId=`civil-496`、version=`2026.12`、checksum 匹配），编造引用被丢弃并计入 `droppedCitations`。
- 真实知识检索调用：24 次 `/api/v1/retrieval`，query 全部 ≤400 字、dataset_ids=[2 库]、page_size=8、threshold=0.55；本次 golden 文案在阈值 0.55 下真实返回 0 个 chunk，状态 `available=true, retrievedChunks=0`（不伪造引用）；另在只读/ACL 场景以匹配 query 验证到真实 chunk 映射（见 §2.6）。
- 复核决策：真实 `applyDecisionAction` 生成 accepted + edit_text + needs_legal，`decisions.json` 落盘 digest 校验通过，需确认/需法务分离。
- 导出（真实审批门 + 真实 docx）：
  - opinion：`软件委托开发合同_审查意见书.docx` 52043 bytes，sha256=`9e3c99b6a2ffecff324693d6ee251c2cd49fa6c29c66b17cfbc37471124a070c`；XML 含标题、合同编号/主体、企业配置 v18、9 项发现（必改 5/建议争取 4/需确认 0/需法务 3）、模板检查结论与编辑后最终文本。
  - revised：真实 XML 含 `word/comments.xml`（`<w:comment`）、`<w:ins>` 1 处、`<w:del>` 1 处，含编辑文本。
  - clean：无 `word/comments.xml`、无 `<w:ins>/<w:del>`，含采纳后的最终文本。
  - 导出文件均落在 `<workspace>/output/contract-review/`；`export-log.json` 3 条 `succeeded`（含 size/sha256/resultDigest/decisionsDigest）；真实 audit 库记录 proposal.created/approved/executed 各 3 次；拒绝审批返回 `EXPORT_DENIED` 且不写文件。
- 模板 forbidden（用真实 v17 响应保存的 wire 重放）：编排器 `templateCheck=unavailable/template_forbidden`、无模板 finding、无通过结论、`input.template` 仅 `templateAccess/templateId`；opinion 导出文本精确包含「模板不可用，已退回基础清单审查（未执行模板检查）」，不含原模板名称或受限文档名。

### 3.3 未在真机验证（如实声明）

- 未运行完整 Electron dev GUI 冒烟（worker 环境未构建/启动可视化 Electron 客户端，也未截图）；所有桌面业务链路已由上述真实模块 + 真实测试机 HTTP 集成脚本覆盖。
- 测试机无 LLM：真实模型调用未验证（`sendPrompt` 为脚本化 mock）；真实审批人点击由脚本驱动真实审批门状态机。
- 生产 113 未触碰；未配置（unconfigured / `data:null`）真实平台状态未在测试机做临时取消发布验证（已有单测 fixtures 覆盖）；测试机始终处于已发布状态。
- 未验证模板 `template_access=missing` 的真实平台路径（需删除/失效文档；本任务只按 env 验证 forbidden）；单测覆盖 missing。

## 4. 证据文件（临时目录，未入库）

测试临时目录（本机）：`C:/Users/YDJ/orca/tmp/contract-p0-e2e/`
- `readonly-report.json` / `readonly-run.log`（57/57）
- `mutations-report.json` / `mutations-run.log`（ACL/模板/恢复；34/35，唯一失败为脚本时间戳比较误报）
- `desktop-harness-report.json` / `desktop-run2.log`（27/27）
- `v16-admin-published-config.json`、`forbidden-employee-config-raw.json`、`restored-employee-config-raw.json`

关键哈希/值：
- v16 与恢复后 v18 的 `config_hash`：`6119588fdac56f201d91dd5028eee44bc49641a795e0a3ff126f0647713bb228`（一致）
- 法规库 manifest checksum：`3bc337147ae64da9402e1bc586b6bd34a5e4113b1208f71755c3bea2bb8fe90f`（96 条全部 entry checksum 校验通过）
- 法规库原始 HTTP 响应字节 sha256：`f9722b994bbf615360a941c694e8142ee32b3526377e1af2687cf670647b564e`
- ETag：v16 原 `"cr-16-b673001b5ccf4565"`；ACL admins `"cr-16-d62c583d3732129e"`；v17 forbidden `"cr-17-91cc749ccbef7350"`；恢复 v18 `"cr-18-2d320b759466c688"`

## 5. 测试机恢复状态与 PlatformOwner 待处理

已恢复：
- `CR制度9517` ACL：`company` / `grants=[]`（与联调前一致）。
- 模板绑定：`CR合同商务9517` + 原模板文档（2 条款、1 locked、1 fillable）。
- published 内容：与 v16 seed 逐字节一致（`config_hash` 相同）；`draft=null`。
- 注意：因平台已发布版本不可变，联调产生 v17（模板 forbidden 探针）与 v18（rollback 16 恢复内容），当前 `published_version=18`（内容=v16 seed）。如测试机要求 published 版本号严格回到 16，需要 PlatformOwner 用测试机 DB/seed 脚本重置（API 无降版本号能力）。

请 PlatformOwner 处理/知悉：
1. 可清理联调会话/token（本次以 EMP/ADMIN/ADMIN2 三个账号各登录过一次，另有早期 token 探针）；可执行 `/root/contract-review-e2e-9517edb/cleanup.sql` 清理账号/session/token；数据集/文档未增删；配置已恢复 v16 seed 内容。
2. 平台侧观察（非阻塞，桌面员工通路不受影响）：super_admin 账号 `ADMIN` 使用 spk_ 调 `/api/v1/retrieval`，当 `dataset_ids` 含 ≥2 个库时稳定返回 `code=102 (Error 1406: Data too long for column 'resource_id')`；单库/EMP/ADMIN2 正常。请平台侧确认 `resource_id` 写入长度或检索审计逻辑。
3. 环境说明文档里 `llm_mode=direct` 与当前平台实际 `llm_mode=gateway`（`gateway_base_url=""`）不一致；平台代码默认 gateway，桌面已按 `gateway_base_url` 为空回落本地手配，无桌面阻断。
4. admin `GET config` 响应含额外加性字段 `template_warnings`（桌面不调用 admin，不影响）。

## 6. 修复的桌面侧 bug

**法规库快照缓存目录与合同审核数据目录不一致**
- 现象/暴露：联调验证真实 `LawLibraryClient` 落盘路径发现写到了 `<dataDir>/users/<userKey>/law-library/...`，而 spec §2.2/§4.10 要求全部合同审核持久化位于 `<dataDir>/contract-review/` 下（config-cache、reviews 均已在 `contract-review/users/...`）；`ipc.ts` 传入的也是应用 `dataDir`，导致法规快照游离于合同审核用户隔离目录之外，清理/隔离口径不一致。
- 修复：`apps/desktop/electron/main/contract-review/law-library-client.ts` 的 `lawCacheDir` 改为 `<dataDir>/contract-review/users/<userKey>/law-library/<id>`，同步注释。
- 回归测试：`apps/desktop/test/contract-law.test.ts` 断言精确路径 `^/data/contract-review/users/u1/law-library/prc-contract-law/2026.12-<checksum16>.json$` 及 `lawCacheDir`。
- 验证：该测试文件 16/16 通过；`pnpm typecheck` 通过；`pnpm test` 合同相关测试除一处已知并行抖动（`contract-ui-regression.test.tsx` 单跑 16/16 通过）外全绿；CI 结果见 PR。

## 7. 残留问题

- 平台侧 super_admin 多库 retrieval `code=102`（§5.2），待平台修复；员工通路真实检索已验证正常（ACL 过滤、topK/阈值、chunk 映射）。
- 真实 LLM 与 Electron GUI 冒烟未在本 worker 环境执行（§3.3）。
- 测试机 published 版本号为 v18（内容=v16 seed），如需版本号严格=16 需 PlatformOwner DB 重置。
