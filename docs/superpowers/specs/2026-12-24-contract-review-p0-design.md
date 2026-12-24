# 合同审核智能体 P0 设计规格（平台配置下发消费 + 审查引擎 + 改法/修订导出 + 桌面 UI）

- **日期**：2026-12-24
- **状态**：P0 设计 spec（rev.6：按 PR #170 评审 B1–B17/N1–N9/T1–T4、第二轮 R1–R6/N1–N6、r3/r4 复审修订 + 契约终版 v1.3（已合入 main：`e7829b79`）核对；**owner 已拍板 B6 = A：模板/锁定条款/可填字段检查纳入 P0 最小闭环**）；待实施评审通过后拆分
- **适用产品**：Sparkii Desktop（Windows 优先，Electron + React；本仓库 `SparkiiDesktop-Pi`）
- **本文范围**：只定义桌面侧 P0 的设计、契约、实施拆分与验收；**不改平台管理台实现**（平台侧由 PlatformOwner 实施）。
- **输入依据**
  - 技术/内容层方案 v2：`C:/Users/YDJ/.orca/bots/desktop-owner/plans/2026-12-24-contract-review-two-layer-plan.md`
  - 产品旅程/信息架构 v3：`C:/Users/YDJ/.orca/bots/desktop-owner/plans/2026-12-24-contract-review-product-journey.md`
  - 平台配置一次+登录下发 v4：`C:/Users/YDJ/.orca/bots/desktop-owner/plans/2026-12-24-contract-review-platform-config-plan.md`
  - PlatformOwner 答复与契约草案：`C:/Users/YDJ/.orca/bots/desktop-owner/plans/2026-12-24-platformowner-answer.md`
  - 现状盘点（物证基线 `c779e703`）：`C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/.reports/contract-agent-survey.md`
  - 技术可行性（物证基线 `5e935cd0`）：`C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/.reports/contract-tech-feasibility.md`
  - UIUX mockup（owner 已通过，不改稿）：`C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/uiux-design/docs/superpowers/design/2026-12-24-contract-review/NOTES.md`、`desktop.html`、`shots/`
  - 仓库设计契约：`DESIGN.md`、`packages/theme/src/sparkii.ts`、`docs/design/evidence-rules.md`
- **正式契约权威**
  - 平台下发/管理契约以 SparkiiRAG 仓库 `docs/design/contract-review/config-contract-v1.md` 为唯一权威。**契约终版 v1.3 已合入 main：commit `e7829b79f6b4001ef39c291efe0a646e7a933c75`**（`config-contract-v1.md`；平台 P0 设计 spec v1.3：`docs/design/contract-review/p0-design.md`）；**终版已合入 main，W0 按 `e7829b79` 逐项复核并落 contract fixtures；字段/枚举变更只改 adapter/domain 映射（B17），不改业务层设计**。本文已按 `e7829b79` 逐项核对（模板受限 6 字段 wire 形状与桌面展示分离、模板数组保持输入顺序、客户端无 `changelog`、`dataset_ids_empty_semantics` 为内部哨兵、aliases 黑名单语义、法规快照 mismatch 仍可用本地快照并标注、法规库 checksum 公式、rollback 无 `rollback_of`、草稿/publish 判定顺序等已按契约修正，见 3.1/3.5/7.1）。
  - **隔离边界（B17）**：契约 wire 字段名/枚举只出现在 adapter（`apps/desktop/shared/contract-review/config/platform-adapter.ts`），由 adapter 映射为桌面内部领域类型（`apps/desktop/shared/contract-review/domain.ts`：`Severity`、`NegotiationTier`、`ReviewCategory`、`BusinessLine`、`ContractType`、`OurRole` 等；engine/结果包/UI 只用内部领域值，UI 中文标签由 `labels.ts` 映射）。契约 wire 字段/枚举变更只改 adapter + domain 映射表；内部领域新增值需同步 domain/labels/测试。
- **已对齐的硬语义（按 11 项修正方向 + 冻结 4 点）**
  1. 未配置（bootstrap `tenant.app_configs.contract_review.status==="none"`，或 §4 响应 `200 + code:0 + data:null` 无 ETag）→ 桌面回退**内置通用清单**并明确标注「通用内置清单」，不得冒充企业配置。
  2. 5xx/网络失败/ACL 解析失败/bootstrap 读取失败（键不出现且 `tenant.partial=true`）→ **保留登录态 + 旧缓存**并重试；绝不清票、不退回未登录、**不得标「未配置」**；旧缓存不存在时才回退通用内置清单并标注。
  3. ETag 是**不透明值**（契约形状 `"cr-<version>-<acl_fp>"`，`<acl_fp>` 由服务端计算；桌面不自行计算/解析/拼接 hash，并有 `Vary: Authorization`），桌面不解析版本；304 仅代表 ETag 命中；同 `config_version` 但 ETag 变化（ACL 变化）返回 200 时刷新 ACL 缓存但**不产生 newVersion**。登录/换账号/切设备/开始新审核前/手动刷新/立即更新仍**强制不带 `If-None-Match`** 拉 200 作为额外保险；每次审核 pin `config_version` + 配置快照，进行中审核不被打断。
  4. `knowledge` 桌面响应为 `{dataset_ids[], datasets:[{id,name,doc_count}], missing_dataset_count, top_k, similarity_threshold}`（ACL 过滤，顺序同 `dataset_ids`；**契约响应无 `dataset_ids_empty_semantics` 字段，它是 adapter 内部哨兵固定 `'none'`**）；`dataset_ids=[]` = **不绑定任何库**（不是全部可读库）；`missing_dataset_count>0` → 只读提示「部分知识库你无权访问（N 个）」；client 响应不返回 missing 的 ID/名称；ACL 解析 `403 acl_not_ready` → 回退内置并标「权限未就绪」、不清票不重试；DB/查询异常 500 → 保留缓存重试。
  5. 缓存与审核记录按用户隔离：`users/<userKey>/config-cache.json` 与 `users/<userKey>/reviews/<reviewId>/`；最近审核列表按当前平台用户过滤；登出/401/112/换账号清当前用户配置缓存；5xx 保留当前用户缓存。
  6. 平台管理台/发布/草稿/history/rollback 属平台侧；管理端只允许 Web 会话（拒 `spk_`/API token → HTTP200 code403 `web_session_required`）；桌面只读展示 `published_by/published_at/updated_at`（**客户端响应不含 `changelog`，不展示/不伪造发布说明**），不做桌面写配置；规则导入为 P1 且 P0 固定 404，桌面 P0 不依赖。
  7. 法规库 = 配置指针 `{id,version,updated_at,checksum,entry_count}`（`checksum` 为 64 位小写 sha256 hex，无前缀）+ 版本化快照端点（`GET /api/v1/client/contract-review/law-library/{id}`，可带 `?version=`）+ 桌面本地检索；引用必须绑定命中条目的 `entry_id`+`checksum`+法名+条号+快照 version；**快照 manifest 内部校验通过即可引用；若指针 `id/version/checksum` 与本地快照不一致（或端点 409/404）→ 仍可用本地快照，但标「快照版本 ≠ 平台版本」、引用标快照 version（不冒充平台版本）**；无有效快照/无命中 → 精确输出「未在法规库找到对应依据」。
  8. **模板检查（owner 已拍板 B6 = A，纳入 P0 最小闭环）**：消费配置快照 `templates[0].clauses[]`（`template_access: ok|forbidden|missing`，无需调文档接口拿正文）；确定性检查 ①是否使用公司最新模板（模板标识/版本/条款覆盖率，阈值写 params）②锁定条款不得被改/遗漏 ③可填字段（fillable + fillable_fields）不得留空；`forbidden/missing` 标「模板不可用」并退回基础清单审查（跳过模板检查并记 diagnostic，不得写成已用最新模板/全部通过）；无模板/未启用模板时跳过并说明、不报「未用模板」。

---

## 1. 目标与范围

### 1.1 目标与北极星

一句话产品目标：**上传合同 → 按企业配置的清单（或通用内置清单）审一遍 → 每条给原文依据、可编辑改法、谈判档位与依据 → 人工复核 → 导出可发出去的审查意见书 / 修订版 docx / 清洁版**。

北极星（沿用 v3）：
- 新企业 30 分钟内跑通第一份合同（含平台配置与桌面首次使用）；
- 一线员工单份合同 3 分钟内看懂「必改什么、怎么改」。

P0 结束时必须让「平台配一次 → 登录下发 → 桌面只读消费 → 真实审查 → 复核 → 审批导出」整条闭环可演示、可回归、可验收，并且离线/未配置/服务端故障下行为诚实可用。

### 1.2 角色（沿用 v3）

| 角色 | 谁 | P0 能做什么 |
|---|---|---|
| 管理员/法务负责人 | 法务、商务负责人 | **在平台管理台**配置公司资料/模板/清单/知识库绑定并发布；桌面只读查看配置状态、跳转平台管理 |
| 普通员工 | 商务、项目经理、投标人员 | 上传合同 → 确认/调整输入 → 审核 → 复核（采纳/忽略/用让步版/标记需法务确认）→ 导出（走现有审批门） |
| 产品方（我们） | 产品/法务内容/研发 | 维护通用审查点 seed、法规库只读快照、提示词与评测金标 |

### 1.3 P0 范围（In Scope）

| 主题 | P0 交付 | 对应输入 |
|---|---|---|
| 平台配置消费 | 登录/打开智能体时用 `spk_` 票拉 `GET /api/v1/client/contract-review/config`；ETag 不透明（含 ACL 指纹或禁 304）+ `Vary: Authorization`；304/404 判定先于传输失败；本地缓存按用户隔离；版本 pin；错误分类；bootstrap 失败态保留缓存+错误条；`datasets`/`missing_dataset_count`/空绑定语义；只读设置页；未配置/未登录/离线无缓存回退内置通用清单 | v4；契约 11 项 + 冻结 4；mockup 01/02/11/12/13 |
| 审核输入确认 | 上传单文件；合同类型确定性识别（闭集+置信度+用户可调）；我方身份自动识别；默认继承清单/模板/业务线；折叠确认条 +「调整」展开；开始审核 | v3 J2；mockup 03/04；B12 |
| 解析与锚点 | `document.read` 可选结构化输出（段落/页/字符 offset/稳定 id；**表格 DocumentTable 行/列模型**）；PDF 文本层高亮+跳页；docx-preview 文本匹配定位（非序号）；OCR 已有实现接入；不丢 `evidence` | v2 T2；feasibility §2；mockup 06；B8/T2 |
| 确定性检查引擎 | 纯函数：条款切分、要素抽取、金额大小写/比例/日期/主体一致/禁用措辞等；规则来自 seed/平台配置（完整清单全量替换）；稳定 checkpoint 继承 checker；LLM 不得改级；合同类型/立场过滤 | v2 T3；survey §6；B10/B11/B12 |
| 审查编排 | 合同专用编排器：分组审查、并发上限、重试、单步超时、进度持久化、跨页保持、取消、断点；上下文预算；不重复吞全文；启动时序 `reviewId→forceAcl→pin→run` | v2 T4；feasibility §4；mockup 05/14；B7/B15 |
| 审查结果输出契约 v2 | `ReviewItem` / 结果包 / schema 校验 / 旧结果兼容；`evidence` 全量保留；`low` 需确认与 `legal_confirm` 需法务分离；`proposedText` 规则槽位权威；`seedVersion` 追溯 | v2 T1；survey §4；B9/B16/N9 |
| 证据回查与依据 | quote 命中原文生成/校正 anchor；失败降级待确认或丢弃；法规库版本化快照 + checksum + entryId 绑定；无法条精确「未在法规库找到对应依据」；引用显示公司规则/法条/知识（文档名+片段） | v2 T5；冻结 1；B4 |
| 改法与谈判档位 | `proposedText` 规则建议槽；`fallbackTexts` 三档去重；采纳/忽略/用让步版/标记需法务确认（默认仅 legal_confirm）+ 用户编辑持久化 | v2 T6；v3 J2；mockup 06/07/08；B9/B16 |
| 修订导出 + 审批门 | 审查意见书（默认）/ 修订版 docx（真实 `w:ins`/`w:del` + `comments.xml`，表格按 DocumentTable 重建，生成式）/ 清洁版；走现有 `report.export` 审批门；失败常驻可读、手动关闭、重试；拒绝式文件名/路径校验；导出记录 | v2 T6；feasibility §1；mockup 09/10；B8/N6/N7 |
| 企业知识检索 | **纳入 P0（假设，待 owner 确认数据边界，7.2 #1）**：仅用响应 `dataset_ids`+`datasets` 元数据+retrieval 参数；`dataset_ids=[]`=不绑定；ACL 缺失仅计数提示；离线/失败降级不伪造引用 | 冻结 6；v2 T7；B5 |
| 模板检查（B6 = A，P0 最小闭环） | 从配置快照 `templates[0].clauses[]` 做确定性检查（不调文档接口）：①是否使用公司最新模板（模板名/版本/条款覆盖率，阈值写 params）②锁定条款不得被改/遗漏 ③可填字段（fillable + fillable_fields）不得留空；`template_access=ok` 才执行，`forbidden/missing` 标「模板不可用」并退回基础清单审查（跳过模板检查、记 diagnostic、不写已用最新模板/全部通过）；无模板/未启用模板跳过并说明、不报「未用模板」 | 冻结 2；owner 拍板 B6=A；客户清单总原则第一条；4.11 |
| 桌面 UI | 按 mockup 15 屏落地（桌面端）；浅/深色；A11y；owner 硬口径（无原生弹窗、错误常驻、进度跨页、连点防护、无裸 JSON）；无需确认/需法务分开展示 | mockup NOTES；DESIGN.md；B9 |
| 历史/持久化 | `users/<userKey>/reviews/<reviewId>/` 按用户隔离；审核记录/结果/复核状态/配置版本/法规 checksum/seedVersion/导出记录；reviewId/session/user 访问校验；兼容旧会话（v1 `RiskFinding`） | v2 T8；survey §4/§7；B13/B14/T4 |
| 测试/金标 | golden set 5 份、陷阱用例、配置回归、seed 同步 contract test、法规 checksum、docx 断言、现有测试迁移/保持绿、e2e 选择器漂移顺带修 | v2 T8；mockup 验证；B1–B17 |

### 1.4 P0 不做（Out of Scope，明确禁止静默实现）

以下项在 P0 一律不做（界面不得出现入口或承诺文案；后端不得偷偷做半成品）：

1. **原合同就地 redline**（解包原 docx、保留原版式逐条改 runs；P0 修订版是生成式新建 docx）。
2. **多文件 / 跨文件一致性**（`document.read` 仍只消费 `documents[0]`，其余计入 `meta.ignoredCount`；不做正文/附件/补充协议跨文件核对）。
3. **版本对比 / 多轮谈判**（不做两份合同 diff、不做谈判轮次记录）。
4. **批量审核**。
5. **平台管理台 UI**（平台侧由 PlatformOwner 实施；本仓库只消费契约、只读展示、跳转平台管理）。
6. **平台待办 / 通知**（「需法务确认」= 本机标记 + 随审查意见书导出给法务；不做平台待办、审批流转、工单、消息通知）。
7. **历史合同体检**。
8. **平台侧「导入注意事项 → 草稿」解析**（PlatformOwner 标 P1；桌面 P0 不依赖该能力，桌面也不做规则编辑）。
9. **桌面端写配置**（审查清单/公司资料/模板/知识库/法规库均只读；新增规则/改档位/改改法/模板维护一律去平台管理台）；**模板管理打磨**（平台管理台模板库维护、多模板、模板换版流程优化等）属平台侧/P1，**模板检查（比对/锁定/可填）已纳入 P0 最小闭环**（见 1.3/4.11）。

### 1.5 P1 / P2 规划（保留，不在本 spec 实施）

| 阶段 | 范围 |
|---|---|
| P1 | 原合同就地 redline；多文件/跨文件一致性；版本对比/多轮谈判；SparkiiRAG 多源合并；平台「导入注意事项」解析；企业规则冲突提示；批量；历史合同体检；统计优化；平台待办/通知；**模板管理打磨（平台管理台模板库维护、多模板、模板换版流程优化、可填字段扩展等）** |
| P2 | 批量与批量统计、行业包扩展、与写作/审批/审计打通、跨企业多租户（**不预留空 `organization_id` 列，修正 #11/N5；多租户需服务端按认证主体改造**） |

### 1.6 成功标准（可验证）

1. **闭环**：登录企业账号且平台已发布配置时，上传一份合同 → 确认条显示企业配置版本/清单/模板 → 审核完成 → 结果页三栏可定位原文/编辑改法/切换让步版/标记需法务确认 → 导出三种产物且审批门生效；全程无原生系统弹窗、无裸 JSON。
2. **回退诚实**：未登录、平台返回 `200 data:null`、离线无缓存三种状态下，工作台/确认条/结果页/只读设置均显示「通用内置清单」，且不显示任何企业名称/模板/知识库内容。
3. **故障安全**：平台 5xx/超时/bootstrap 读取失败（键不出现+partial）期间，桌面保持登录态与已缓存企业配置，显示常驻错误条（可关闭、可重试）；**不标未配置**、不调用 `platformLogout`/不清票；进行中审核仍使用启动时 pin 的 `config_version`。
4. **引用可信**：结果包中每个 `legalBasisRefs[]` 绑定命中条目 `entryId`+`checksum`，在已验证同版快照中存在且 `quote` 是条文原文片段；无命中/版本或校验和不一致时 UI 精确显示「未在法规库找到对应依据」；旧法/库外条号引用率 0。
5. **定位可信**：保留的 LLM 发现 100% 通过 quote 回查（精确或唯一模糊匹配）；失败丢弃或降级为需确认（**不等于需法务**）；不出现模型自报位置直接上屏。
6. **导出可信**：修订版 docx 解包后真实包含 `word/comments.xml`、`<w:ins>`、`<w:del>`；表格按行列重建且与清洁版一致；清洁版正文等于「修订版接受全部修改」后的正文；导出文件名/路径非法输入被拒绝；审批被拒/过期/执行失败时错误块常驻且可重试。
7. **需确认/需法务口径**：`severity=low`、anchor 模糊/多匹配、`escalation.required` 不得进入需法务专组/默认 `needsLegal`；只有 `default_tier=legal_confirm`（或用户手动标记）进入需法务。
8. **评测门槛**：见第 6 节；确定性层与离线 mock 回归 100% 通过；法规引用可回源率硬门槛 100%；seed 同步 contract test 通过。
9. **模板检查可信（B6=A）**：锁定条款被改/缺失、可填字段留空必报且格式差异不误报；无模板/未启用跳过且不报「未用模板」；`forbidden/missing` 标模板不可用并退回基础清单（无模板 finding、不出现通过/已用最新模板），基础审查仍完成。

---

## 2. 总体架构与数据流

### 2.1 分层与模块边界（现状 → 目标）

现状物证：
- 执行：`apps/desktop/agents/contract-review/agent/workflow.yaml:1-7` 为 4 步固定线性链路（`load→search→review→report`）；由 Main 的 `runWorkflow`（`apps/desktop/electron/main/workflow.ts:564-715`）与 `LinearRunner`（`packages/agent-host/src/workflow/linear.ts:3-31`）执行；`WorkflowDef.engine` 只有 `'linear'`（`packages/agent-host/src/workflow/types.ts:12`），无 map/并发/条件/循环（feasibility §4）。
- 解析：`document.read` 只返回 `{text, kind, engine, meta}`（`packages/connectors/src/document/types.ts:1-28`），无数段落/页内 offset；只读 `documents[0]`（`electron/main/document-read.ts:449-570`、`:458`）；PDF 预览只画 canvas（`agents/contract-review/surface/DocumentPreview.tsx:33-72`）。
- 结果/UI：`RiskFinding`（`agents/contract-review/surface/contract.ts:1-11`）无改后文本/档位/依据；`evidence` 在解析层被丢弃（survey §4）；单页两栏工作台（`surface/index.tsx:337,576-871`）。
- 导出：renderer 从预览 DOM 抓 HTML → 手拼最小 OOXML + 自写 ZIP（`surface/index.tsx:843-858`、`surface/report-docx.ts:22-40`），无修订/批注；经 `sparkii:requestExportReport` → `report.export` 审批门（`electron/main/ipc.ts:4143-4175`、`security/approval.yaml:1-3`）。
- 配置：无平台下发通道；manifest `knowledge.backend: bm25` + 2 条本地 corpus（`agents/contract-review/manifest.yaml:8-11`、`agent/knowledge/corpus.json:1-4`）。
- 模块边界目标：
  - **renderer**（`apps/desktop/agents/contract-review/surface/**` + `apps/desktop/src/platform/**`）：只做状态展示与交互，不直接跑引擎、不拼 docx、不碰 ETag/票；只经 preload IPC 与 Main 通信。
  - **main**（`apps/desktop/electron/main/**`）：唯一拥有网络（平台配置、SparkiiRAG）、缓存、审核编排、文件持久化、导出生成、审批路由、CSP/路径校验。
  - **shared 纯逻辑**（新增 `apps/desktop/shared/contract-review/**`）：契约类型、平台配置 adapter、规则 schema/解析/合并、法规库校验、确定性引擎、anchor 定位纯函数、结果 schema 校验、导出模型与文件名纯函数；**无 Node/Electron 依赖**，Main 与 renderer 共用，Vitest 直接测。
  - **agent-host / workflow**：不把合同专用编排塞进通用 `LinearRunner`；只把 `WorkflowDef` 的 `engine` 从单值 `'linear'` 扩为 `'linear' | 'contract-review'`（`packages/agent-host/src/workflow/types.ts:12`），Main 在 `runWorkflowLoop` 按 engine 路由到合同专用编排器（`apps/desktop/electron/main/contract-review/orchestrator.ts`），保持其它智能体零行为变化。
  - **agents/contract-review**：manifest/skills/prompts/security 仍在签名 profile 内；新增/替换的 skill 文本用于分组审查；`surface/**` 新组件与 legacy 兼容面。

### 2.2 端到端数据流

```
[平台管理台 web（PlatformOwner）]
  管理员配置 → 发布 config_version=N（draft/published/history/rollback/审计，平台侧）
        │  GET /api/v1/client/contract-review/config (spk_)
        │  opaque ETag (含 ACL 指纹/或禁 304) / If-None-Match → 304 空体 / 200 data / 200 data:null / 404
        │  GET /api/v1/client/contract-review/law-library/{id} (spk_, ETag 同版本, 无 ACL)
        ▼
┌──────────────────────────── Main（apps/desktop/electron/main） ───────────────────────────┐
│ PlatformSession（ticket/bootstrap/401·112·403 语义；现成，扩展 app_configs/partial/roles/事件）│
│   └─ contract-review/config-service.ts                                     [W1 新增]        │
│        ├─ 判定顺序：304 空体→缓存；404（无论 JSON/HTML）→ unsupported 内置；非 JSON/传输失败→网络失败重试；JSON→body.code   │
│        ├─ fetchConfig（opaque ETag/ACL datasets/5xx 保留缓存重试/bootstrap 失败态）          │
│        ├─ config-cache.ts（users/<userKey>/config-cache.json 原子写/损坏隔离）               │
│        └─ state: enterprise vN / builtin / stale(旧缓存+错误) / unconfigured / unsupported   │
│   └─ contract-review/law-library-client.ts                                 [W3 新增]        │
│        └─ 版本化快照拉取/校验 checksum/同版缓存/内置同版兜底                                 │
│                                                                                              │
│ 启动时序(B15)：startReview → 校验 → 生成 reviewId → forceAcl ensureFresh(单飞分键,无If-None-Match) │
│   → pinForReview(reviewId) → users/<userKey>/reviews/<reviewId>/config-snapshot.json        │
│        ▼                                                                                     │
│ contract-review/orchestrator.ts                                            [W4 新增]        │
│   1 prepare  输入确认（确定性识别合同类型/立场/业务线/模板默认继承）+ 读 pin 快照            │
│   2 parse    document.read(documents[0], includeStructure) → DocumentStructure(+tables)      │
│   3 deterministic  shared engine（条款/要素/类型/模板检查）→ EngineSnapshot（锁级）          │
│   4 retrieve 本地已验证法规快照检索 + 企业知识 SparkiiRAG retrieve（ACL dataset_ids，并发≤4）  │
│   5 review   contract_review_group skill × 分组（单 Pi 会话串行，限预算，重试/超时）          │
│   6 verify   quote 回查 → anchor 校正/降级/丢弃；evidence 回源；entryId+checksum 法条校验；去重；锁级 │
│   7 finalize 结果包 v2 → users/<userKey>/reviews/<reviewId>/result.json；progress.json；事件 │
│        │ IPC：contractGetConfigState / contractStartReview / contractGetReview /            │
│        │      contractCancelReview / contractSaveDecision / contractExport（均验 reviewId/归属）│
│        ▼                                                                                     │
│ report.export 审批门（broker/gate/executor/audit，现成；write-tool-presentation 扩展人话摘要）   │
│   ├─ 审查意见书 docx（默认，needsConfirm 与 needsLegal 分组分离）                             │
│   ├─ 修订版 docx（docx@9.7.1 InsertedTextRun/DeletedTextRun + Comment/trackRevisions；表格重建） │
│   └─ 清洁版 docx（= 接受全部修改后的正文，表格等式）                                          │
│   导出前：validateExportFileName 拒绝式校验 + workspace fence 校验 target + 决策快照冻结 → proposal │
│   批准/拒绝/过期/失败 → 写 export-log.json + 返回结构化结果给 renderer                        │
└──────────────────────────────────────────────────────────────────────────────────────────────┘
        ▲ IPC（preload api.ts / api-types.ts 扩展）
        │
┌───────┴──────────────────── Renderer（surface/** + shared/**） ────────────────────────────┐
│ ContractAgentSurface（新工作台）                                                             │
│   工作台空态/未登录/回退 → 上传确认条（折叠/调整）→ 审核中（四阶段，跨页保持）→ 结果页三栏       │
│   （发现列表 / 合同原文高亮与跳页 / 详情）+ 只读设置 + 导出面板（三产物+审批门+失败态）         │
│   历史会话：有 v2 reviewId → 新结果页；只有 v1 RiskFinding → legacy 只读视图 + 重新审核 CTA    │
│   纯逻辑复用 shared/contract-review/**（解析、schema、文件名、状态映射）                       │
└──────────────────────────────────────────────────────────────────────────────────────────────┘
        │ 本机持久化（dataDir）
        ▼
dataDir/contract-review/
  users/<userKey>/config-cache.json                     # 按用户隔离的企业配置缓存（不透明 etag/ACL datasets）
  users/<userKey>/law-library/<id>/<version>-<checksum>.json
  users/<userKey>/reviews/<reviewId>/meta.json          # 输入确认、userKey/sessionId、文档指纹、pin 版本、seedVersion
  users/<userKey>/reviews/<reviewId>/config-snapshot.json
  users/<userKey>/reviews/<reviewId>/engine.json
  users/<userKey>/reviews/<reviewId>/result.json
  users/<userKey>/reviews/<reviewId>/decisions.json
  users/<userKey>/reviews/<reviewId>/progress.json
  users/<userKey>/reviews/<reviewId>/export-log.json
  users/<userKey>/reviews/<reviewId>/partial/groups/<groupId>.json
```

### 2.3 配置拉取、缓存与版本 pin 时序（硬语义；实现细节见 3.1/3.2/4.1）

1. **触发与条件请求**：登录/`bootstrap` 更新（首次/换账号/切设备）、开始新审核前、手动刷新/立即更新 → **强制不带 `If-None-Match`** 请求配置端点（带 `Authorization: Bearer spk_…`、`X-Client-Version`），取 200 刷新 ACL（`dataset_ids/datasets/missing_dataset_count`）；进入智能体/普通轮询可带不透明 `If-None-Match`，304 只更新 `lastCheckedAt`；**强制无 `If-None-Match` 的单飞与普通轮询分键，不复用 304 轮询**。
2. **响应分类**（严格按 3.1.5/契约 §4.3 顺序）：304 空体→缓存；**HTTP 404（无论 JSON 信封/非 JSON）→ `platform-unsupported` 回退内置**；非 JSON/传输失败→网络失败保留登录+缓存+退避重试；再验 JSON `body.code`；200 合法 data 版本更高才设 `newVersion`，**同版本 ETag 变（ACL）只刷 ACL 不设 newVersion**；`data:null` 清 active 企业缓存回退内置；401/112 清当前用户配置缓存；403 `client_access_disabled` 保留票；403 `acl_not_ready` 回退内置+标权限未就绪不清票；5xx/超时/ACL 解析失败/bootstrap partial 保留登录+缓存+错误条重试，绝不清票/不标未配置；版本回退防御保留旧缓存。
3. **版本 pin（B15）**：`contractStartReview`（新审核分支；**resume 分支不执行本步，直接读原快照，R4**）校验 → 生成 `reviewId` → `ensureFresh({forceAcl:true})`（上限 5s，失败回退缓存/内置）→ `pinForReview(reviewId)` 原子写 `users/<userKey>/reviews/<reviewId>/config-snapshot.json`（含 `configVersion`、`etag` 仅内部不透出 renderer、法规 id+version+checksum、`seedVersion`、模板快照）→ 启编排器（不重生 reviewId）；审核全程只读快照。结果包写 `configVersion`（或 null+builtin）、`lawLibraryVersion`、`seedVersion`。
4. **立即更新与去重**：「立即更新」/下次新审核 → 强制无 `If-None-Match` 拉取（刷 ACL）并清 `newVersion`；单飞按 `userKey+forceAcl` 分键；登出/401/112/换账号 `onAuthOrLogout` 清配置缓存。

### 2.4 审核主流程（一次审核的步骤与产物）

| 阶段 | 输入 | 处理 | 产物 | 失败/降级 |
|---|---|---|---|---|
| prepare | 文档路径、输入确认（类型/我方身份/模板/业务线继承） | 读预生成 `reviewId` + pin 快照；识别合同类型/立场默认；写 `meta.json` | meta + 进度 | 无配置→builtin 快照；缺文件→human error |
| parse | 文件路径 | `document.read`（`includeStructure:true`，`documents[0]`）；OCR 已有链路接入 | `DocumentStructure`（text/blocks/tables/pages）+ sha256 + parserVersion | 加密/损坏/超大（>40MB）/无文本层且 OCR 失败 → 失败态保留原因可重试 |
| deterministic | DocumentStructure + EffectiveRuleSet + 合同类型/业务线 + 模板快照 | 纯函数引擎：条款切分、要素、类型识别、校验（含模板检查，见 4.11） | `EngineSnapshot`（clauses/elements/checks/findings/stats） | 引擎异常 → 失败态（不静默跳过） |
| retrieve | 规则分组 + 条款摘要 + pinned config/law 快照 | 已验证法规快照本地检索；企业知识按 ACL dataset_ids 调 SparkiiRAG retrieval（并发≤4）；dataset_ids=[] 不检索 | `LawHit[]` + `KnowledgeChunk[]` + `knowledgeStatus` | 未绑定/全无权限/离线/401/403/5xx → 状态说明，不伪造引用，不失败整单 |
| review | 分组规则 + 相关条款片段 + 检索证据 + 确定性发现 | 逐组 `/skill:contract_review_group`（单会话串行，压预算，重试，不改级/不覆盖 revision 槽） | 各组 `ReviewItemDraft[]` | 单组失败重试 1 次；仍失败→`partial` + 诊断 |
| verify | 确定性 findings + LLM drafts + 检索原始结果 + 已验证法规快照 | quote 回查/anchor；evidence 回源；entryId+checksum 法条校验；去重；锁级；规则 revision 槽为 proposedText 权威；summary 分 mustFix/negotiate/lowConfirm/needsLegal | 规范化 `ReviewItem[]` | 无锚 LLM 项降级（needsConfirm）或丢弃并记诊断；不置 needsLegal |
| finalize | 校验后的 items + elements + input/config/seed/law 元数据 | 摘要计数；schema 校验；原子写 `result.json`；发射完成事件 | `ReviewResultPackage v2` | schema 失败按内部错误失败（不写坏数据） |
| UI 复核 | 结果包 + 用户决策 | 采纳/忽略/用让步版/需法务/编辑文本 → 写 `decisions.json` + 会话事件 | `ReviewDecision` map | IPC 失败保留本地未保存提示（不自动消失） |
| export | 结果包 + decisions 快照 + 导出类型/文件名 | 生成 docx bytes（Main）→ `report.export` 审批门 → 写文件 + 记录 | 文件 + `export-log.json` + 审批/审计留痕 | 拒绝/过期/写失败 → 结构化错误，面板内常驻错误 + 重试 |
| 历史/重审 | reviewId / 旧会话记录 | 加载 review 包/decisions；旧会话走 legacy 视图；重新审核新建 review | 历史可重开继续 | 结果损坏→人类可读错误 + 重新审核 CTA |

---

## 3. 契约与数据结构

### 3.1 平台配置契约（桌面只消费；契约终版 v1.3 已合入 SparkiiRAG main：`e7829b79`）

**权威**：SparkiiRAG 仓库 `docs/design/contract-review/config-contract-v1.md`，**终版 v1.3 已合入 main：`e7829b79f6b4001ef39c291efe0a646e7a933c75`**（平台 P0 设计 spec v1.3：`docs/design/contract-review/p0-design.md`；**W0 按 `e7829b79` 逐项复核并落 contract fixtures**）。桌面只实现其中 §4 客户端读取、§5 bootstrap 增量、§8 法规库快照客户端；§6 管理端 API（draft/publish/history/rollback/templates/parse）桌面**不调用**，仅作为只读设置页字段依据。wire 字段名/枚举变化只改 adapter（`shared/contract-review/config/platform-adapter.ts`）与 `domain.ts` 映射表；engine/结果包/UI 只用内部领域类型（B17）。

#### 3.1.1 客户端读取端点与响应判定顺序（契约 §4 + 修正 #1/#2）

- `GET {base_url}/api/v1/client/contract-review/config`
  - 头：`Authorization: Bearer spk_…`（平台票；沿用 `PlatformSession.ticket()`，`platform-session.ts:459-467`）、`X-Client-Version: MAJOR.MINOR.PATCH`、可选 `If-None-Match`。
  - **判定顺序必须固定（B3，先于传输失败判定）**：
    1. **HTTP 304（空 body）** → 缓存命中（ETag 精确命中，不解析 body、不走 JSON/信封解析、不按传输失败处理）；更新 `lastCheckedAt` 并继续用当前用户缓存；若本地无缓存却收 304（防御）→ 去掉 `If-None-Match` 重拉一次 200。**不调用 `handleAuthFailure`，不写缓存**。
    2. **HTTP 404（无论 JSON 信封或非 JSON/HTML；JSON 信封 body.code=404 也一样）** → 平台不支持本端点（旧平台未部署/端点不存在）：不崩溃、不清票、不调用 `handleAuthFailure`、不写缓存、**不按网络失败重试**；新审核回退通用内置清单并标注「平台暂不支持/不可用」；10 分钟 TTL 内不重复打点。
    3. **非 JSON / 传输失败**（无响应/超时/连不上/响应体非 JSON，含 HTTP 200 的代理 HTML/登录页）→ 按网络失败（contract-v1 §2①/§11）处理：保留登录态+缓存（有缓存 `stale` 继续用原缓存；无缓存回退内置并标注），常驻可重试错误条；自动退避重试 2s/10s/30s 最多3次 + 手动重试（非重试风暴）；**不调 `handleAuthFailure`/不清票/不写缓存**。
    4. **JSON 响应**（304/404 已排除）→ 先判 HTTP>=500 或 `body.code=500`（服务端失败：保留登录态+缓存+同上重试），否则只看 `body.code`；**客户端永不直接展示服务端 `message`**。
  - **ETag（修正 #1）**：契约终版 v1.3 形状 `"cr-<version>-<acl_fp>"`，并声明 `Vary: Authorization`；`<acl_fp>` 算法属 W0 契约核对（adapter 不透明处理，**桌面不自行计算/解析/拼接 hash**）；桌面只把 ETag 当不透明字符串存储/回传，不解析版本。
    - 304 仅代表 ETag 命中（同一版本且同 ACL 可访问集合）。若 ACL 变化：ETag 变化 → 200 返回同 `config_version` 但新的 `dataset_ids/datasets/missing_dataset_count`；桌面更新 ACL 缓存/快照，**不得产生 `newVersion` 提示、不改变配置内容版本**。
    - 额外保险（保留）：登录/换账号/切设备后的首次拉取、**每次开始新审核前**、用户点「刷新/立即更新」、管理员调权限后用户主动刷新 → **强制不带 `If-None-Match`** 取 200；普通重复轮询可带 `If-None-Match`（不透明值）走 304。
  - 未配置/从未发布：`HTTP 200`，`{code:0,data:null,message:"success"}`，**不发 ETag**；即使带 `If-None-Match` 也不返回 304。
  - `knowledge` 桌面响应（契约 §2.7/§4.2）：wire `{dataset_ids[], datasets:[{id,name,doc_count}], missing_dataset_count:int, top_k, similarity_threshold}`；`dataset_ids` 与 `datasets` 顺序一致且仅授权可读 `valid` 库；`missing_dataset_count` 仅为数量（**client 不返回 missing 的 ID/名称**）；`dataset_ids=[]` 表示企业**不绑定任何库**（不是 radar 的「空=全部可读库」；契约 §2.7 硬约束，客户端响应无显式字段，adapter 内部固定 `datasetIdsEmptySemantics='none'`）。ACL 解析：`ErrUnauthenticated`→401；`ErrPermissionDenied`/`document_acl_backfill_complete!=true`→HTTP 200+`body.code=403`+`data.reason="acl_not_ready"`（桌面回退内置清单并标注「权限未就绪」，**不清票、不重试**）；真正 DB/查询异常→500（桌面保留登录态+缓存+重试）。
- 法规库快照端点（契约 §8.2，见 3.5）：`GET {base_url}/api/v1/client/contract-review/law-library/{id}[?version=<v>]`（spk_、无 ACL、强 ETag `"law-<id>-<version>-<checksum[:16]>"`、304 空体；响应 `{id,version,updated_at,checksum,entry_count,entries:[{entry_id,law_name,article_no,text,checksum}]}`；`{id}` 不存在→HTTP 200+`body.code=404`+`reason="law_library_not_found"`；`?version=` 不一致→HTTP 409+`body.code=409`+`reason="law_library_version_mismatch"` 带 `current_version/current_checksum`，版本错误先于 ETag/304）。

#### 3.1.2 响应 `data` 字段摘要（契约 §2；adapter 唯一读取点）

顶层（契约 §4.2，已发布响应）：`config_version`、`updated_at`、`published_at`、`published_by{id,display_name}`、`company`、`role`、`business_lines`、`templates`、`review_rules`、`checklist_name?`（缺省 `"企业审查清单"`）、`knowledge`、`law_library`，以及可选 `warnings`/`template_forbidden_count`（**客户端响应不含 `changelog`**，changelog 只在管理端历史/发布记录）；后六块为可编辑内容块 + 服务端拥有 `law_library`；未知字段忽略；枚举小写 `snake_case` 区分大小写；时间 RFC3339 带时区。

| 块 | 关键字段（契约名） | 桌面用途 | adapter 容错（契约允许范围内） |
|---|---|---|---|
| `company` | `legal_name`(必填,<=200)、`aliases[]`（**简称/别名/常见错写黑名单，不作为我方全称/主体识别依据**）、`unified_social_credit_code`、`registered_address`、`legal_representative`、`contact_name`、`contact_title`、`contact_email` | 主体识别用 `legal_name`；`aliases` 仅用于「简称/全称混用/错写→改用全称」提示/黑名单核对；意见书抬头/联系信息 | 缺省字符串按 `""`、数组按 `[]`；`legal_name` 缺失/空 → 配置无效（保留旧缓存/回退，不当作有效企业配置） |
| `role` | `default_our_role`（`party_a`/`party_b`，缺省 `party_b`）、`negotiation_scale`（`lenient`/`balanced`/`strict`，缺省 `balanced`）、`escalation_targets[]{department,name}` | 上传确认条默认我方身份/尺度；需法务确认升级对象（仅意见书展示，**P0 无平台待办/通知**） | 未知枚举按 `packages/config` 容错策略忽略并记诊断；缺省按契约默认 |
| `business_lines` | `string[]` 闭集 `bim/software/procurement/subcontract/other`（最多 5） | 装配专项规则分类（`bim→bim_special`、`software→software_special`、`procurement→procurement_special`；`subcontract/other` 无内置专项分类） | 未知值忽略该业务线、不影响其它规则 |
| `templates` | 数组，P0 0 或 1 项。配置字段（§2.5）：`template_id`、`dataset_id`、`document_id`、`version`、`document_name`、`comparison_enabled`（缺省 true）、`clauses[]{clause_no,text,locked,fillable,fillable_fields[]}`、`locked_clauses[]{clause_no,title?,excerpt?}`、`fillable_fields[]{key,label,clause_no,group,required}`。**客户端 ACL 响应（PlatformOwner 复审冻结形状，wire 三态均带 `template_id/template_access/version/comparison_enabled`）**：`ok` = `{template_id, template_access:"ok", version, comparison_enabled, dataset_id, document_id, document_name, clauses, locked_clauses, fillable_fields}`；`forbidden/missing` **只返回** `{template_id, template_access, version, comparison_enabled, locked_clause_count, fillable_field_count}`（**不含** `locked_clauses`/`fillable_fields` 数组、excerpt/title/label、`dataset_id/document_id/document_name/clauses`；不泄露受限资源） | **B6 = A**：模板检查最小闭环数据源（模板标识/条款覆盖/锁定/可填均来自配置快照，不调文档接口，离线可用）；`template_access=ok` 才执行；`forbidden/missing` 标「模板不可用」退回基础清单；无模板/`comparison_enabled=false` 跳过并说明 | 0 项/未启用 → 跳过模板检查并标注（不报「未用模板」）；`forbidden/missing` → 不执行且不写「已通过/已用最新模板」；**桌面 TemplateModel 在 forbidden/missing 清空 `documentName/clauses/数组`（internal `version` 可按需保留但不得进 configSummary/UI/结果包/导出）；TemplateCheckSummary 只写 templateId/templateAccess/reason/counts（不写 name/version）；configSummary 不传 version/documentName/数组**；桌面读取 locked/fillable 只按 `locked_clause_count/fillable_field_count`（**缺字段/缺数组不崩，count 缺省 0**），UI/结果/意见书只显示「模板不可用 + lockedClauseCount/fillableFieldCount」，不显示名称/版本/不泄正文；**ok 缺/非法 `template_id`/`version`/`comparison_enabled` → `skipped/template_invalid`（不 coercion 为 false、不记 comparison_unknown；仅 `comparison_enabled===false` 才 `comparison_disabled`）**；**`templates[].clauses`/`locked_clauses`/`fillable_fields` 保持输入/文件顺序，服务端与桌面 adapter 均不得按 `clause_no` 重排（对齐按 clause_no/文本，不依赖数组位置）**；`warnings`/`template_forbidden_count` 可忽略/提示，不硬依赖 |
| `review_rules` | `id`、`category`（11 类 + 3 专项枚举）、`title`、`severity`（`high`/`medium`/`low`）、`enabled`、`checkpoints: string[]`（1–20 项）、`tiers`（固定 `["must_hold","priority","concede"]`）、`default_tier`（`must_hold`/`priority`/`concede`/`legal_confirm`，缺省 `priority`）、`revisions{a,b,c}`（三键非空）、`basis` | 企业审查清单（**完整清单全量替换；无 `enabled_rule_ids`**；规则 `id` 与桌面 seed id 集合逐字一致冻结，见 3.4.3）；未知 id 规则保留为 `enterprise`（仅 LLM 审查）并记 warning（不静默丢弃） | 未知/非法枚举规则：跳过该条并记诊断（不猜映射）；未知顶层字段忽略；配置大小可接近 256KB 不崩溃 |
| `knowledge` | `dataset_ids[]`（桌面响应已 ACL 过滤）、`datasets[{id,name,doc_count}]`（顺序同 dataset_ids，仅授权库）、`missing_dataset_count`（仅计数，不返 ID/名称）、`top_k`（1–20，缺省 8）、`similarity_threshold`（0.40–0.75，缺省 0.55） | 企业知识检索（仅用 `dataset_ids` + `datasets` 元数据）；`dataset_ids=[]`=不绑定任何库；ACL 缺失提示数量 | 缺省按契约默认；超范围钳制并记诊断；契约响应无 empty 语义显式字段 → adapter 内部固定 `datasetIdsEmptySemantics='none'`（空=无库，绝不退化为全部） |
| `checklist_name` | string，可选，缺省 `"企业审查清单"`（<=100 字符） | 只读设置/确认条清单 label；enterprise 缺省按契约默认展示 `"企业审查清单"`（不冒充内置） | 缺省/空 → `"企业审查清单"` |
| `law_library` | `id`（固定 `prc-contract-law`）、`version`（P0 格式 `YYYY.MM`；唯一例外：D4 更新提示可按 `YYYY.MM` 比较大小，其余展示/引用一律原样不解析）、`updated_at`、`checksum`（sha256 hex 64 位小写，无 `sha256:` 前缀；精确公式见 3.5.1 固定）、`entry_count` | 法规库版本/校验和对齐、只读展示、引用 version/checksum | `id` 期望 `prc-contract-law`（不符记诊断/按契约报无效）；缺失/`id/version/checksum` 与本地快照不一致 → 仍可用内部完整且 manifest 校验通过的本地快照，但标 `versionAligned=false`/「快照版本 ≠ 平台版本」、引用标快照版本（见 3.5）；快照本身缺失/损坏才禁用引用 |

- **发布元数据**：`published_by.display_name`、`published_at`、`updated_at` 可用于只读设置页「发布人/时间」展示（**契约客户端响应不含 `changelog`**；只读设置不展示/不伪造发布说明；`changelog` 仅在平台管理端历史/发布记录）。
- **内部领域映射（B17）**：adapter 将 wire 枚举映射为 `domain.ts` 内部值，例：`category` wire `payment` → 内部 `ReviewCategory.Payment`；`severity` `high/medium/low` → 内部 `Severity.MustFix/Negotiate/Confirm`（内部枚举名可与 wire 同名但由桌面领域定义）；`default_tier` `must_hold/priority/concede/legal_confirm` → 内部 `NegotiationTier`；`default_our_role` `party_a/party_b` → 内部 `OurRole.PartyA/PartyB`；`business_lines` → 内部 `BusinessLine`。未知/新增 wire 值不自动猜测映射：规则跳过并记诊断、业务线忽略（契约 §9.2），待 adapter/domain 更新。

契约 §2.9/§4.2 完整 JSON 示例（按终版 v1.3 `e7829b79` + 复审冻结形状更新；节选；桌面读取响应多了 ACL 过滤后的 `datasets`/`missing_dataset_count`，**无 `changelog`/无 wire `dataset_ids_empty_semantics`**；模板 ACL 响应三态均带 `version`+`comparison_enabled`，时间均为 RFC3339 带时区）：

```json
{
  "code": 0,
  "data": {
    "config_version": 3,
    "updated_at": "2026-12-22T16:40:12+08:00",
    "published_at": "2026-12-22T16:40:12+08:00",
    "published_by": { "id": "u_li_jing", "display_name": "李静" },
    "company": { "legal_name": "辰普森（上海）数字科技有限公司", "aliases": ["辰普森"], "unified_social_credit_code": "91310115MA1K4C8X2Q", "registered_address": "…", "legal_representative": "陈志远", "contact_name": "周敏", "contact_title": "商务负责人", "contact_email": "zhou.min@chenpusen.com" },
    "role": { "default_our_role": "party_b", "negotiation_scale": "balanced", "escalation_targets": [{ "department": "法务", "name": "李静" }] },
    "business_lines": ["bim", "software", "procurement"],
    "templates": [{ "template_id": "tpl_2026_software", "template_access": "ok", "version": "2026.12", "comparison_enabled": true, "dataset_id": "ds_contract_business", "document_id": "doc_2026_software_dev_template", "document_name": "2026 版软件委托开发合同模板.docx", "clauses": [{ "clause_no": 1, "text": "甲方、乙方的全称、统一社会信用代码、住所与法定代表人。", "locked": true, "fillable": true, "fillable_fields": ["party_a_name"] }], "locked_clauses": [{ "clause_no": 1, "title": "合同主体与定义", "excerpt": "…" }], "fillable_fields": [{ "key": "party_a_name", "label": "甲方名称", "clause_no": 1, "group": "主体信息", "required": true }] }],
    "review_rules": [{ "id": "pay-001", "category": "payment", "title": "大小写金额不一致", "severity": "high", "enabled": true, "checkpoints": ["合同总价大小写不一致…"], "tiers": ["must_hold", "priority", "concede"], "default_tier": "must_hold", "revisions": { "a": "…", "b": "…", "c": "…" }, "basis": "公司规则 · 合同注意事项 四-1" }],
    "checklist_name": "辰普森标准清单 v3",
    "knowledge": { "dataset_ids": ["ds_contract_business", "ds_software_rd", "ds_policies"], "datasets": [{ "id": "ds_contract_business", "name": "合同商务", "doc_count": 608 }, { "id": "ds_software_rd", "name": "软研", "doc_count": 103 }, { "id": "ds_policies", "name": "制度", "doc_count": 3 }], "missing_dataset_count": 1, "top_k": 8, "similarity_threshold": 0.55 },
    "law_library": { "id": "prc-contract-law", "version": "2026.12", "updated_at": "2026-12-20T09:00:00+08:00", "checksum": "0000000000000000000000000000000000000000000000000000000000000000", "entry_count": 128 }
  },
  "message": "success"
}
```

#### 3.1.3 bootstrap 增量（冻结 4；修正 #8 / B1）

- `tenant.features.contractReview`：boolean；语义 = 已发布且开关开（**读取成功才为 true**）；缺失/false **不得当作「未配置」的充分证据**。
- `tenant.app_configs.contract_review`（**读取成功时必现**）：
  - `{ "status": "published", "config_version": N, "updated_at": "<RFC3339>" }`，或
  - `{ "status": "none" }`（从未发布/未配置，不是 `null`/0）。
- **读取失败态（冻结 4）**：`tenant.app_configs.contract_review` 键不出现，且 `tenant.partial=true`、`features.contractReview=false`；草稿绝不下发。
- 桌面消费（`parseBootstrap` 扩展读取 `tenant.app_configs`、`tenant.partial`、`tenant.features.contractReview`、`user.roles`，`platform-session.ts:1171-1215`）：
  1. 键存在 `status:"none"` → **明确未配置**：显示层立即降级通用内置清单（标注「未配置/通用内置清单」）并**清除/失效当前用户 active 企业配置缓存**（进行中 review 的 pin 快照不受影响）；即使随后 §4 请求 5xx，仍保持未配置/通用内置清单 + 同步错误可重试（**不复活旧缓存**）；若 §4 后续返回 200 合法 data 则可恢复 enterprise 并重写缓存；仍于登录/打开/开始新审核/手动刷新时调 §4。
  2. 键不出现且 `tenant.partial=true` → **同步异常**：保留当前用户缓存、显示常驻可重试错误条；**禁止标「未配置」、禁止清缓存**；仍尝试 §4（带重试）。
  3. 键存在 `status:"published"` 且指针版本 > active → 可先显示「新版本 vN · 立即更新」并触发 §4 拉取；指针与 §4 响应不一致时**以 §4 为准**。
  4. `features.contractReview===false` 仅作提示（不跳过 §4、不退缓存）；旧平台无该键且无 `app_configs` 时，按 §4 响应（200 data / null / 404）判定。

#### 3.1.4 平台侧发布/管理字段（按契约终版 v1.3 `e7829b79` + PlatformOwner 复审冻结字面；桌面只读展示依据，不调用；N1–N5）

- 发布模型：`draft/published` 两态；已发布版本不可变；`config_version` 从 1 起严格单调递增；回滚 = 把旧快照发布为新版本（版本号继续 +1，来源版本记审计 `rollbackOf`；历史单版本响应不返回 `rollback_of`）；草稿不出现在客户端响应。
- **字面约定（复审冻结）**：`etag`/`draft_etag` 的 **JSON 字段值是不带内层引号的逻辑值**（如 `draft-7`、`cr-4`）；HTTP 头（`If-Match`/`ETag`）才带引号（如 `If-Match: "draft-7"`，强 ETag `"cr-4-<acl_fp>"`），不得混用。
- 管理端接口（`/api/v1/contract-review/admin`，`RequireAdmin` + **只允许 Web 管理台 JWT 会话**，N2）：拒绝 `auth_via_client_session`（管理员桌面 `spk_` 票）与 `auth_via_api_token` → **HTTP 200 + `body.code=403` + `data.reason="web_session_required"`**；非管理员按 `RequireAdmin` HTTP 403 `code=403`；未登录/Web JWT 过期按 401（不是 112）。
  - `GET config`：`draft`（`{config, draft_etag, base_version, saved_by, saved_at}` 或 null；`config` 只含六个可编辑块 + 可选 `checklist_name`，**草稿不含 `law_library`**）+ `published`（`{config_version, config, published_at, published_by, changelog}` 或 null，`law_library` 已在发布时由服务端盖入）+ `law_library_current` 五字段；可选 `knowledge_dataset_status`。
  - `PUT draft`（N1）：全量覆盖六个可编辑块 + 可选 `checklist_name`；**草稿不含 `law_library`**（请求可省略，客户端传入值被忽略、不存草稿；`law_library` 只在 publish/rollback 由服务端盖入；响应 `law_library_current` 以服务端为准）；**无草稿时**：必须带 `base_version`（=当前已发布版本，未发布=0），**缺 `base_version` → 400 `data.reason="validation_failed"`（无 `missing_lock`）**；**无草稿但携带 `If-Match` → 409 `data.reason="draft_conflict"`**（无草稿可匹配，`data` 统一三键 `current_draft_etag=null`、`current_draft_base_version=null`）；**已有草稿时**：必须带 `If-Match: "draft-<seq>"` 且一致；缺/错 `If-Match`、或提供了 `base_version` 但不等于当前草稿 `base_version`（`row.DraftBaseVersion`，不是 `published_version`）→ **409 `data.reason="draft_conflict"`**；**所有 409 的 `data` 统一包含 `{current_published_version, current_draft_etag, current_draft_base_version}`**（无相应字段时为 null），`base_version` 不能替代 `If-Match`；请求原始体 2 MiB 上限、规范化 config ≤256KB；其他校验失败 400 `validation_failed` 或 `payload_too_large`；`company.legal_name` 保存草稿即必填；返回 `{config, draft_etag, base_version, saved_by, saved_at}`（`draft_etag` JSON 值为 `draft-<seq>`，不带内层引号；单调递增永不重用）。
  - `POST publish`：`changelog` 可选 <=500（缺省 `""`）。**判定顺序（v1.3 定稿）**：先判无草稿或草稿（盖入当前 `law_library` 后）相对最新已发布版本无差异 → **409 `data.reason="nothing_to_publish"`**（`data` 为统一冲突三键 `{current_published_version, current_draft_etag, current_draft_base_version}`，无草稿时后两者 null）；**仅在草稿存在且需发布时**校验 `draft_etag`（JSON 值 `draft-<seq>`）或 `If-Match: "draft-<seq>"` 与当前草稿一致，不一致 → **409 `data.reason="publish_conflict"`**（同统一冲突形状，`current_draft_etag` 返回当前草稿逻辑值）；**v1 发布固定 `changed_fields=[]`**、`previous_version=0`；成功返回 `{config_version, etag, updated_at, published_at, published_by}`，其中 JSON `etag` 值为 `cr-<version>`（不带内层引号，管理端版本标识；与桌面条件请求头 ETag `"cr-<version>-<acl_fp>"` 不可混用）；清空草稿并写审计。
  - `GET history`：`limit`（默认20，1–50）/`before_version`；**列表默认不返回 `snapshot`（传 `include_snapshot=true` 也不改变列表形状）**，每项只返 `config_version/published_at/published_by/changelog/changed_fields/config_hash`；空历史 `items:[], latest_version:0`；单版本快照走 `GET /api/v1/contract-review/admin/history/{version}`（不存在 404 `version_not_found`），成功形状固定 **`{config_version, previous_version, published_at, published_by, changelog, changed_fields, config_hash, snapshot}`**（v1 `previous_version=0`；**无 `updated_at`/无 `rollback_of`**；`snapshot` 含六个可编辑块+可选 `checklist_name`+服务端 `law_library`）。
  - `POST rollback/{version}`：请求体必带 `base_version`（与当前已发布不一致 → 409 `publish_conflict`，`data` 统一含三字段）；目标不存在 → 404 `version_not_found`；无差异回滚当前版本 → 400 `rollback_noop`；复制旧 `snapshot` 内容、忽略旧 `law_library` 并重盖当前服务端 `law_library`、发布为新版本（版本号+1）、清空草稿；`changed_fields` 相对回滚前当前已发布版本计算。**成功响应形状（v1.3 §6.6/W0 #12 核对）：同 §6.4 publish 响应 `{config_version, etag, updated_at, published_at, published_by}`（JSON `etag` 逻辑值 `cr-<new>`，不带内层引号）；`config_version` 为新版本号；不包含 `rollback_of` 字段；回滚来源只通过同事务审计 `details.rollbackOf` 与 `changelog` 记录/展示；历史单版本响应同样不返回 `rollback_of`**。
  - `POST templates/parse`（P0 必须项；Web 管理员会话）：请求 `{dataset_id, document_id}`；服务端校验存在且当前管理员可读，成功返回 **`{dataset_id, document_id, document_name, clauses, total_clause_count}`**（全量条款；管理台可展示前10条但保存全部）；**失败一律 400 `data.reason="validation_failed"`**（无 404 分支；不返回内部错误原文）。桌面不调用，仅消费配置快照内 `clauses`。
- **审计（修正 #10 / N4，契约 §7）**：P0 action 定稿：`contract_review_config_draft_saved`、`contract_review_config_published`、`contract_review_config_rolled_back`；`contract_review_rule_imported` 为 P1 预留 P0 不写。`details` 为 JSON 摘要：`changedFields/version/previousVersion/rollbackOf?/changelog/configHash`（**`configHash`** 不是 snapshotHash），**不存完整 before/after 快照、不存联系人姓名/邮箱/法定代表人等 PII，`details` JSON 序列化后 ≤8KB**（单测断言）；`resource_kind="contract_review_config"`、`resource_id=target_id="contract_review"`；完整快照只通过单版本接口取。桌面不消费审计接口/不依赖审计快照。
- **持久化约束（修正 #11 / N5）**：单组织 = 一套部署一客户，**不预留空的 `organization_id` 列**；平台侧表名/命名/uniqueIndex/事务锁/`dataModels` + `goRuntimeModels` 两处注册由 PlatformOwner 契约与实现冻结（见 7.1）；桌面 adapter 不依赖组织列。
- 规则导入：预留路径 `POST /api/v1/contract-review/admin/rules/import-draft` 为 **P1，P0 固定不注册路由**；P0 调用收到未匹配路径 HTTP 404（`endpoint_not_supported`），**不提供 501 备选**、不产生写入/审计；桌面 P0 不做导入、不依赖。
- 桌面「在浏览器打开平台设置」：仅当 bootstrap `user.roles` 含管理员角色（`admin`/`super_admin`，沿用平台 `user.role` 枚举）可见；由系统浏览器打开平台 Web 管理台（`shell.openExternal`），**preload/桌面不暴露任何 `/api/v1/contract-review/admin` 写通道**；URL 由 `server.base_url` 同源 + 管理台路径（假设 `/user-setting/`，最小回退只打开同源 `/user-setting/`）。

#### 3.1.5 响应判定与错误语义表（顺序 = 实现与测试顺序；B1/B2/B3）

| 序 | 服务端响应 | 桌面动作 | 缓存 | 登录态/票 |
|---|---|---|---|---|
| 1 | **HTTP 304 空 body**（先于 JSON/传输失败判定） | 缓存命中：更新 `lastCheckedAt`、继续用当前用户缓存；不解析 body；无缓存却 304 → 去 `If-None-Match` 重拉一次 | 保留 | 不动；**不调 `handleAuthFailure`** |
| 2 | **HTTP 404（无论 JSON 信封或非 JSON/HTML；含信封 body.code=404）** | 平台不支持本端点：不崩溃、不清票；新审核回退通用内置清单并标注「平台暂不支持/不可用」；TTL 10 分钟不重复打点；**不按网络失败重试** | 不写缓存（保留现有文件不动；显示回退内置） | 不动；**不调 `handleAuthFailure`** |
| 3 | bootstrap 键不出现 + `tenant.partial=true` | 同步异常：保留缓存 + 常驻可重试错误条；**不得标未配置**；仍尝试 §4 | 保留 | 不动 |
| 4 | HTTP 401 `code:401`（凭证缺失/无法识别） | 降级未登录态（清票、云端内容灰显、给重新登录入口），不重试 | **清掉当前用户配置缓存**（`onAuthOrLogout`） | 清票（平台现有失效序列） |
| 5 | HTTP 200 `code:112` `data.reason=expired\|revoked` | 同 401；`revoked` 不自动重试；**不打断进行中审核**（已 pin 快照继续） | 清掉当前用户配置缓存 | 清票 |
| 6 | HTTP 200 `code:403` `reason=client_access_disabled` | 云端能力灰显/提示「该部署未开放客户端接入」，**不引导重登、不重试**；继续本地审核（有缓存用缓存，否则内置） | 保留当前用户缓存 | **保留票** |
| 7 | HTTP 200 `code:403` 其他（账号停用/权限不足等） | 按平台既有文案/动作，不当作网络失败；不自动重试 | 保留 | 按平台语义（`account_disabled` 走失效） |
| 7b | HTTP 200 `code:403` `data.reason="acl_not_ready"`（ACL 拒绝/回填未完成） | 显示回退通用内置清单并标注「权限未就绪」；**不清票、不重试**；不冒充已配置企业内容 | 文件保留（本次不展示企业内容；下一次成功再刷新） | **保留票；不调 `handleAuthFailure`** |
| 8 | HTTP 200 `code:115`（版本过低） | 整页阻断 + 升级入口；不清票；不重试 | 保留 | 保留票 |
| 9 | `code:321` 或 HTTP 503（授权未激活） | 按平台既有降级/提示，不重登；不自动重试 | 保留 | 保留 |
| 10 | HTTP >=500、`body.code=500`、**502 非 JSON/非信封**（含 ACL 解析/DB 失败） | 保持登录态+缓存；有缓存 vN 继续用 vN + 常驻可重试错误条（手动关闭、不自动消失）；无缓存回退内置并同样标注；自动重试 2s/10s/30s 最多 3 次 + 手动重试 | **保留 active 缓存；不写错误缓存** | **绝不动票/不清票；不调 `handleAuthFailure`** |
| 10b | **非 JSON / 传输失败（含 HTTP 200 非 JSON 代理/登录页 HTML）** | 按 contract-v1 §2①/§11 网络失败：保留登录态+缓存（有缓存 vN 继续用 vN + `stale` + 常驻可重试错误条；无缓存回退内置+标注）；自动退避重试 2s/10s/30s 最多3次 + 手动重试 | **保留 active 缓存；不写缓存/不写错误缓存** | **不动票/不清票；不调 `handleAuthFailure`** |
| 11 | HTTP 200 `code:0` `data:null` | 未配置 → 新审核回退通用内置清单并标注「未配置」；进行中审核已 pin 快照不受影响；**清除/失效 active 企业缓存**（后续 §4 5xx 不复活旧缓存，仅保留错误重试；§4 200 可恢复） | 失效/清除 active 企业缓存 | 不动 |
| 12 | HTTP 200 `code:0` 合法 data（版本更高） | 原子写缓存；设 `newVersion={configVersion,updatedAt}`；UI 显示「新版本 vN · 立即更新」 | 原子写 active | 不动 |
| 13 | HTTP 200 `code:0` 合法 data（**同 config_version 但 ETag 变化 = ACL 变化**，B2） | 更新缓存中 `knowledge`（`dataset_ids/datasets/missing_dataset_count` 等）与 etag；**不产生 `newVersion`、不改配置内容版本**；不弹任何更新提示 | 原子写 active | 不动 |
| 14 | 200 但 `config_version < active`（防御） | 丢弃响应、保留 active、记 `stale`「服务端返回旧版本」错误；不静默降级 | 保留 active | 不动 |
| 15 | 200 但必填块/枚举非法（`company.legal_name` 空等） | 按无效响应：有缓存保留缓存 + `stale` 错误；无缓存回退内置并提示；**不覆盖旧缓存** | 保留旧缓存 | 不动 |

### 3.2 本地缓存与离线快照（契约 §4.5；按用户隔离 + B14）

- 路径：`<dataDir>/contract-review/users/<userKey>/config-cache.json`；`userKey = sha256(platformOrigin + "\n" + (platformUserId || platformEmail || "unknown")).slice(0,16)`。`reviews` 同样隔离：`<dataDir>/contract-review/users/<userKey>/reviews/<reviewId>/`（B14/T4 隐私默认）；换账号/平台 origin 不共用目录。
- 文件结构（只存 normalized 配置 + ACL 缓存，不存原始信封/票）：

```ts
interface ConfigCacheFile {
  cacheVersion: 3;
  platformOrigin: string;   // scheme+host[:port]
  userKey: string;
  etag: string;             // **不透明字符串**（不解析版本/不拼接；可能含 ACL 指纹）
  configVersion: number;    // >= 1（仅用于展示 pin/版本比较，非 ETag 解析）
  updatedAt: string;
  fetchedAt: string;        // RFC3339
  lastCheckedAt: string;
  config: NormalizedContractConfig; // 3.1 归一化内容（含 knowledge.datasets/ACL 过滤结果）
}
```

- 写入：临时文件 + `rename` 原子替换；`mkdir recursive`；写入失败不破坏旧缓存；失败写诊断日志/错误中心（人类可读）。
- 清除时机：退出登录、401/112 降级、切换账号/平台 origin → `onAuthOrLogout(prevUserKey)` 清掉当前用户配置缓存目录（B14 接线进 W1 文件清单）；`200 data:null` 或 bootstrap `app_configs.contract_review.status==="none"` → 清除/失效 active 企业配置缓存（显示层 builtin 标注；进行中 pin 不受影响；后续 §4 5xx 不复活旧缓存，仅错误重试可恢复）；**5xx/离线/404/304 不清缓存、不写错误缓存**。
- 损坏/缺失：JSON 解析失败 / `cacheVersion` 不支持 / schema 校验失败 → 隔离为 `config-cache.corrupt-<ts>.json`，记录诊断，按「无缓存」处理；在线则强制无 `If-None-Match` 重拉；成功写新缓存。缺失 → 无缓存；离线/未登录回退内置并标注「通用内置清单」。
- 离线只读快照：最近一次成功缓存的完整数据（`configVersion/etag(不展示原始值)/fetchedAt/updatedAt/publishedBy`；**无 `changelog`**）；离线时企业知识不可用（明确显示原因，不伪造引用），规则/公司资料/模板展示/公司主体来自缓存；法规库用已缓存或打包的有效快照（见 3.5）。
- 新版本提示与「立即更新」：
  - 仅 **`config_version > active.configVersion`** 才设置 `newVersion={configVersion,updatedAt}`；同版本 ETag 变化（ACL 变）只刷 ACL，不设 `newVersion`。
  - UI 在工作台页头与只读设置显示「新版本 vN · 立即更新」（**不弹模态**）；进行中审核读 pin 快照，不被打断。
  - 「立即更新」/开始下一次新审核 → 强制无 `If-None-Match` 拉取（刷新 ACL）并清除 `newVersion`；下一次新审核用最新 active。
- **审核 pin 时序（B15）**：
  1. `contractStartReview` 先校验输入/会话绑定，Main **先生成 `reviewId`**（格式见 4.10/B13）；
  2. 调 `ensureFresh({forceAcl:true})`：单飞（single-flight）按 `userKey + forceAcl` 分键，**`forceAcl:true` 绝不复用不带 force 的在飞普通轮询**（若只有普通在飞则另发无 `If-None-Match` 请求）；等待上限 5s；
  3. 成功 → 用返回的 active 状态；5xx/超时/网络失败 → 有当前用户缓存则用缓存 + `stale` 错误条（审核可继续），无缓存则 builtin + 标注；`data:null` → builtin；
  4. 调 `pinForReview(reviewId)`（**带 reviewId 参数**）原子写 `<users/<userKey>>/reviews/<reviewId>/config-snapshot.json`（含 `source, configVersion, etag?, updatedAt?, publishedAt?, publishedBy?, config, seedVersion, lawLibrary:{id,version,checksum}, lawSnapshotSource, knowledge datasets`；**不存不存在的 changelog**）；
  5. 之后启动编排器（传入已生成的 `reviewId`，prepare 不再重新生成 reviewId）；全程只读该快照，不读 active 缓存。builtin 时 `configVersion:null`、`source:'builtin'`、不伪造企业字段。**resume 分支例外（R4）**：不走本 pin 时序（不调 `ensureFresh`/`pinForReview`、不新建 reviewId），直接读原 `config-snapshot.json` 与 progress/partial 续跑。

### 3.3 审查结果输出契约 v2

#### 3.3.1 核心类型（`shared/contract-review/domain.ts` + `types.ts`）

> B17：以下枚举/类型是**桌面内部领域模型**（`domain.ts` 所有），不等于契约 wire 字面量；wire→内部映射只在 `platform-adapter.ts`。内部值当前与契约 v1 同名以便阅读，但契约改名/增删枚举只改 adapter 映射；UI 中文由 `labels.ts` 映射。

```ts
// domain.ts（内部领域枚举；wire 映射见 platform-adapter）
export type Severity = 'high' | 'medium' | 'low'; // 内部：high 必改 / medium 建议争取 / low 需确认（不等于需法务）
export type NegotiationTier = 'must_hold' | 'priority' | 'concede' | 'legal_confirm';
// 三槽对应：must_hold↔revisions.a；priority↔revisions.b；concede↔revisions.c
export type RevisionSlot = 'a' | 'b' | 'c';
export type OurRole = 'party_a' | 'party_b';
export type ReviewCategory = 'general'|'parties'|'scope'|'payment'|'delivery'|'change'|'ip_confidentiality'|'breach'|'dispute'|'attachments'|'negotiation'|'bim_special'|'software_special'|'procurement_special';
export type ContractType = 'bim'|'software'|'procurement'|'subcontract'|'nda'|'service'|'sales'|'lease'|'other'; // B12 闭集
export type BusinessLine = 'bim'|'software'|'procurement'|'subcontract'|'other';

export interface Anchor {
  clauseNo?: string;          // 例如 "第7条" / "7.2"
  paragraph?: number;         // 0-based 段落序
  page?: number;              // 1-based 页号（PDF/OCR）
  charStart: number;          // UTF-16 code unit offset，相对 canonical DocumentStructure.text
  charEnd: number;
  verified?: boolean;         // 是否通过原文回查
  confidence?: 'exact' | 'fuzzy';
  ambiguous?: boolean;        // 多处匹配/降级待确认
}

export interface LegalBasisRef {
  entryId: string;            // 法规快照命中条目的 entry_id（必须来自命中集合）
  checksum: string;           // 条目 checksum（与平台/本地快照一致，校验绑定）
  lawName: string;            // 规范法名（来自快照 entry）
  articleNo: string;          // 规范化条号（来自快照 entry）
  version: string;            // 法规库 version（YYYY.MM）
  quote: string;              // 条文原文片段（必须是 entry.text 的连续子串）
}

export type EvidenceRef =
  | { kind: 'contract'; quote: string; anchor: Anchor }
  | { kind: 'rule'; ruleId: string; checkPointId?: string; title: string }
  | { kind: 'law'; ref: LegalBasisRef }
  | { kind: 'knowledge'; datasetId: string; documentId: string; documentName: string; chunkId?: string; quote: string; score?: number };

export interface ReviewItem {
  reviewPointId: string;      // 稳定 id，例如 `rule:payment-amount-case#cp1`；确定性优先
  ruleId?: string;
  checkPointId?: string;      // 稳定 checkpoint id（seed 文本指纹匹配）或 cp<index>
  category: ReviewCategory;
  severity: Severity;         // 由生效规则锁定；LLM 不得改级
  negotiationTier: NegotiationTier; // 来自 default_tier（与 severity 独立）
  anchor: Anchor;
  quote: string;              // 必须可回查原文（缺失类条款用最近段落，见 4.3）
  rationale: string;          // 为什么
  legalBasisStatus: 'found' | 'not_found';
  legalBasisRefs: LegalBasisRef[]; // 仅绑定本地检索命中的法规快照条目；空时 UI 精确显示「未在法规库找到对应依据」
  proposedText: string;       // 建议改法（最小改动，替换 quote 区间）；权威来源=规则 revisions 建议槽（见下）
  fallbackTexts: Array<{ tier: 'must_hold' | 'priority' | 'concede'; text: string }>; // 除建议槽外的合法档位文本（去重）
  confidence: number;         // 0..1
  needsConfirm: boolean;      // 需人工确认：severity==='low' || anchor 降级（模糊/多匹配/未验证）；不等于需法务
  legalConfirmDefault: boolean; // default_tier==='legal_confirm'（需法务确认的生成时默认值）
  escalation: { required: boolean; reason?: string; targets?: Array<{ department: string; name: string }> }; // required 仅驱动「需人工确认」提示；targets 仅在 needsLegal 时用于意见书
  evidence: EvidenceRef[];    // 解析层不得丢弃；含合同/规则/法条/知识
  source: 'deterministic' | 'llm' | 'deterministic+llm';
}

export interface ContractElements {
  parties: Array<{ roleLabel: string; name?: string; anchor?: Anchor }>;
  contractNo?: string; signDate?: string; effectiveDate?: string;
  amount?: { numeric?: number; currency?: string; upperCase?: string; anchor?: Anchor };
  taxRate?: { value?: string; anchor?: Anchor };
  paymentNodes: Array<{ index: number; percent?: number; amount?: number; condition?: string; days?: number; anchor?: Anchor }>;
  delivery?: { period?: string; anchor?: Anchor };
  acceptance?: { period?: string; standard?: string; anchor?: Anchor };
  breach?: { rate?: string; cap?: string; anchor?: Anchor };
  jurisdiction?: { text?: string; anchor?: Anchor };
  ip?: { ownership?: string; anchor?: Anchor };
  confidentiality?: { term?: string; anchor?: Anchor };
  attachments: Array<{ name: string; anchor?: Anchor }>;
  signature?: { anchor?: Anchor };
}

export interface TemplateCheckSummary {
  template: { templateId?: string; documentName?: string; version?: string } | null; // forbidden/missing 只可含 templateId；name/version 不得写入结果包/展示
  templateAccess: 'ok' | 'forbidden' | 'missing' | 'none'; // none = templates[0] 不存在
  comparisonEnabled: boolean; // 三态均下发；ok 缺/非法由 adapter 归 template_invalid，不 coercion 为 false、不记 comparison_unknown
  status: 'evaluated' | 'skipped' | 'unavailable'; // unavailable 仅 forbidden/missing；skipped 无模板/未启用/规则/异常响应未绑定
  reason?: 'no_template' | 'comparison_disabled' | 'template_forbidden' | 'template_missing' | 'rule_missing' | 'template_invalid' | 'clauses_invalid'; // 与 status 配对
  lockedClauseCount: number; // forbidden/missing 来自 locked_clause_count（缺省 0）；ok 为锁定条款数
  fillableFieldCount: number; // forbidden/missing 来自 fillable_field_count（缺省 0）；ok 为可填字段数
  usesCurrentTemplate: {
    verdict: 'yes' | 'no' | 'unknown';
    reason?: 'declared_match' | 'declared_mismatch' | 'coverage_low' | 'no_declaration' | 'n/a';
    coverage?: number; threshold: number; // 条款覆盖率（匹配模板条款数/模板条款数）与 params 阈值
    declaredName?: string; declaredVersion?: string;
  };
  locked: { total: number; passed: number; changed: number; missing: number };
  fillable: { total: number; filled: number; missing: number; optionalMissing?: number; unresolved?: number }; // unresolved = 不可定位的 clause_no=0 字段（待人工/诊断）
}

export interface ReviewResultPackage {
  schemaVersion: 2;
  reviewId: string;
  sessionId: string;
  seedVersion: string;                     // N9：builtin/企业均记录桌面 seed 版本，重跑可追溯
  configVersion: number | null;            // 企业配置版本（>=1）；builtin 回退为 null
  configSource: 'enterprise' | 'builtin';
  configUpdatedAt?: string;
  configPublishedAt?: string;
  configPublishedBy?: { id: string; displayName: string };
  lawLibraryVersion: string;
  generatedAt: string;
  status: 'completed' | 'partial' | 'failed';
  input: {
    contractType: ContractType;            // B12 内部闭集枚举
    contractTypeSource: 'detected' | 'user' | 'fallback'; // 识别来源/用户调整/回退
    contractTypeConfidence: number;        // 0..1
    myRole: OurRole;
    myRoleLabel?: string;
    businessLines: BusinessLine[];
    template?: { templateId?: string; datasetId?: string; documentId?: string; version?: string; documentName?: string; templateAccess: 'ok'|'forbidden'|'missing' } | null;
    checklistLabel: string;                // "企业清单 v3" 或 "通用内置清单"
  };
  document: { fileName: string; kind: 'pdf' | 'docx' | 'txt'; pageCount?: number; sha256?: string; parserVersion: string };
  summary: {
    total: number;
    mustFix: number;       // severity high
    negotiate: number;     // severity medium
    lowConfirm: number;    // severity low（需人工确认，不等于需法务）
    needsLegal: number;    // legalConfirmDefault 数量（需法务确认默认计数；UI 复核后按 decisions 重算）
    byCategory: Record<string, number>;
  };
  elements: ContractElements;
  templateCheck: TemplateCheckSummary;       // B6=A：模板检查结论（含不可用/跳过说明）；UI 要素表/结论区/意见书消费
  items: ReviewItem[];
  knowledgeStatus: {
    configured: boolean;
    available: boolean;
    datasetIds: string[];
    datasets: Array<{ id: string; name: string; docCount: number }>; // 冻结 6：响应元数据
    missingDatasetCount: number;          // 冻结 6：仅数量
    datasetIdsEmptySemantics: 'none';
    topK: number;
    similarityThreshold: number;
    retrievedChunks: number;
    degradedReason?: 'not_configured' | 'no_binding' | 'no_accessible_dataset' | 'offline' | 'auth_required' | 'retrieval_failed';
  };
  lawLibraryStatus: { versionAligned: boolean; snapshotValid: boolean; configVersion: string | null; configChecksum?: string; snapshotId: string; snapshotVersion: string; snapshotChecksum?: string; snapshotSource: 'platform' | 'cache' | 'bundled' | 'none' };
  diagnostics: { droppedUnverified: number; fuzzyAnchored: number; gradeOverridden: number; failedGroups: number; droppedCitations: number; skippedRules: number; skippedCheckers: number; unknownSeedRuleIds: string[]; templateChecksSkipped: boolean; templateCheckSkipReason?: string; unboundFillableUnresolved: number };
}
```

字段约束：
- `severity` 与 `negotiationTier` **永远由生效规则锁定且相互独立**（B9）：确定性发现取规则；LLM 不一致时锁回并记 `gradeOverridden`。`low`（需确认）是 severity，不等于需法务；`legal_confirm` 是 default_tier，只它（或用户手动标记）进入需法务口径。`escalation.required` = `needsConfirm`（low / anchor 模糊 / 多匹配 / 未验证），**不**驱动需法务。
- `summary` 口径统一（B9/N2）：`lowConfirm = items.filter(severity==='low').length`；`needsLegal = items.filter(legalConfirmDefault).length`；`mustFix/negotiate` 分别按 high/medium 计数。**UI 结论卡统一显示四计数：mustFix / negotiate / lowConfirm / needsLegal**（随 decisions 重算）；`needsConfirm`（low 或 anchor 降级）仅作「需确认」徽标/筛选，不进需法务口径；UI 07 筛选、意见书「需法务确认事项」专组、修订版批注的需法务部分只看 `decisions.needsLegal`（默认=legalConfirmDefault，用户可手动标记/撤销）。
- `legalBasisStatus`/`legalBasisRefs` 由后处理统一裁决（3.5/4.5）：每个 ref 必须绑定本次命中快照条目的 `entryId`+`checksum`（由后处理从命中条目重建 lawName/articleNo/version/quote，不采信模型字段）；`legalBasisRefs.length===0` 时 `not_found`，UI 精确显示「未在法规库找到对应依据」；展示格式 `《法名》第X条（vYYYY.MM）`。
- `proposedText` 单一权威（B16）：取规则 `revisions[建议槽]`（`default_tier` 映射：must_hold→a、priority→b、concede→c、legal_confirm→a）；**LLM 输出 `proposedText` 仅当规则建议槽为空/缺失时作为替补**（且需通过最小改动校验），不得覆盖规则槽位；用户编辑只写 `decisions.finalText`，不改 `result.json`。
- `fallbackTexts`：取规则 `revisions` 中除建议槽外的所有槽位文本（按 must_hold→priority→concede 顺序、按文本去重）；UI「用让步版」固定选 `concede` 槽（若其文本与建议改法相同或不存在则按钮禁用/不显示）。
- `evidence` 必须完整保留；`seedVersion` 进结果包/快照/意见书抬头（N9），builtin 重跑可追溯。
- `configVersion` 与 `configSource` 成对：builtin 时 `configVersion:null`、`configSource:'builtin'`，不得写 0 或伪造版本。

#### 3.3.2 schema 校验与兼容策略

- 校验实现：`apps/desktop/shared/contract-review/result/schema.ts`（引入 `zod` 直接依赖；仓库 `packages/config` 已用 zod，apps/desktop 声明同版本；若不新增依赖则手写等强度 validator，测试同等覆盖）。
- 读取流程 `parseReviewPackage(raw)`：
  1. `schemaVersion === 2`：校验必填字段/类型；未知附加字段保留（`.passthrough()`，兼容小版本新增字段）；`items[].evidence` 逐项校验并原样保留。
  2. 旧格式（`schemaVersion` 缺失或 `riskFindings`/`comparisons` 形态）：不抛错、不伪造证据，返回 `{kind:'legacy', findings, report}` 给 legacy UI。
  3. 无效 v2：返回 `{kind:'invalid', error}`；UI 显示人类可读「审查结果无法读取（格式无效）」+ 重新审核 CTA；原始内容不显示（如需诊断放 PayloadDialog）。
- 版本策略：v2 内新增可选字段为兼容变更；破坏性变更升 `schemaVersion: 3` 并提供迁移器；写盘 `result.json` 与 IPC 返回均带 `schemaVersion`。

### 3.4 内置通用清单 / 规则 schema（平台 wire 经 adapter 转换；seed 用内部领域 schema）

#### 3.4.1 平台规则（契约 v1 §2.6，权威形状；adapter 映射到内部领域类型）

平台规则 wire 字段：`id`、`category`（闭集 11 类 + 3 专项）、`title`、`severity`（`high/medium/low`）、`enabled`（缺省 true）、`checkpoints: string[]`（1–20 项）、`tiers`（固定 `["must_hold","priority","concede"]`）、`default_tier`（含 `legal_confirm`，缺省 `priority`）、`revisions{a,b,c}`（三键非空）、`basis`。adapter 将 `category/severity/default_tier` 映射到 `domain.ts` 内部枚举（B17）；未知 wire 枚举跳过该规则并记诊断。

| 内部 `EffectiveRule` 字段 | 契约 wire 来源 / 默认 |
|---|---|
| `id/title/category/severity/enabled` | 同名，经 domain 映射；缺失/非法枚举跳过 + 诊断 |
| `checkPoints[]` | 契约只有 `checkpoints: string[]`（无逐条 failCondition 结构化字段）；内部派生 `{ id, question, failCondition: '', tier: default_tier, checker? }`；稳定 `id` 与 `checker` 来自 seed `_desktop.checkpoints` 的**文本指纹匹配**（B10，见 3.4.2/3.4.3），不按裸索引 |
| `negotiationTier` | `default_tier` |
| `revisions{a,b,c}` | 同名；tiers 与 a/b/c 固定对应 |
| `contractTypes/roles/source` | 契约无；来自桌面内部 `SeedRule.contractTypes/roles`（seed adapter 归一化）；未知企业规则默认 `['*']`/`['*']`；`source` 由合并结果生成 |
| `legalBasisRefs` | 契约无结构化法条字段（只有自由文本 `basis`）；由 seed `_desktop.checkpoints[].legal_basis_refs` + 3.5 本地检索产生，不要求平台写该字段 |

#### 3.4.2 内置 seed 位置、结构与数量级（B10/B11）

- 位置：`apps/desktop/shared/contract-review/seed/general-rules.json`；法规快照：`apps/desktop/shared/contract-review/law/library.json`（含 checksum，见 3.5）。
- 顶层：`{ schemaVersion: 1, seedVersion: '2026.12.0', rules: SeedRule[] }`；`SeedRule` 为**内部领域 schema**（`shared/contract-review/seed/schema.ts`，由 `seed/adapter.ts` 读取归一化）：`{ id, category: ReviewCategory, title, severity: Severity, enabled, checkpoints: string[], tiers: ['must_hold','priority','concede'], defaultTier: NegotiationTier, revisions:{a,b,c}, basis, contractTypes: ContractType[], roles: (OurRole|'*')[], _desktop?: { checkpoints?: Array<{ id: string; match_text: string; legal_basis_refs?: Array<{ law_name: string; article_no: string }>; checker?: { key: string; params?: Record<string, unknown> } }> } }`（N4：seed 不直接用 wire 字段名，wire→内部转换只在 `platform-adapter.ts`；seed 内部加载只改 `seed/adapter.ts`）。模板检查三 checker（`template.lock-changed`/`template.fillable-missing`/`template.mismatch`）的 `gen-001` 绑定约定与小改建议见 4.11.3；seed JSON 由内容 worker 改，本 spec 不修改 seed 文件。
  - `match_text` 是该 seed checkpoint 对应的规范化文本（与 `checkpoints[i]` 经同一 normalize 后逐字匹配）；`id` 是稳定 checkpoint 标识（如 `cp-payment-percent-sum`），不再使用 `checkpoint_index`（B10）。
  - `_desktop` 仅产品 seed 元数据；平台配置不存储/不需要；`seed/adapter.ts` 归一化后进 `EffectiveRule`。
- 加载：`seed/load.ts` 静态 JSON import，`seed/adapter.ts` 校验内部 schema（fail loud）；`seedVersion` 写 `config-snapshot.json`、`result.json`、意见书抬头；不做运行时用户可写/网络更新。
- **Seed 规则 id 同步物证（B11/R5 / 冻结 3）**：
  - 共享 fixture：`apps/desktop/test/fixtures/contract-review/seed/platform-seed-ids.json` — **升序 JSON 字符串数组**（45 个 id，内容固定）：
    ```json
    ["attach-001","attach-002","attach-003","bim-001","bim-002","bim-003","bim-004","breach-001","breach-002","breach-003","change-001","change-002","change-003","delivery-001","delivery-002","delivery-003","dispute-001","dispute-002","dispute-003","gen-001","gen-002","gen-003","ip-001","ip-002","ip-003","nego-001","nego-002","nego-003","party-001","party-002","party-003","pay-001","pay-002","pay-003","pay-004","procure-001","procure-002","scope-001","scope-002","scope-003","scope-004","software-001","software-002","software-003","software-004"]
    ```
  - 平台侧落 `docs/design/contract-review/seed/platform-seed-ids.json`（同格式同内容），并加校验脚本/测试断言平台 `seed/contract_review_config.json` 的 `review_rules[].id` 集合 == 该数组；桌面 `contract-seed-sync.test.ts` 断言该 fixture（排序后）与桌面 seed id 集合**逐字一致**；双方责任：PlatformOwner/平台生成并校验自己 seed 不漂移，Desktop 负责 fixture+测试；任何一边改 rule id 必须同步对方并更新数组。
  - `review_rules` 是**完整清单，全量替换，不是增量**；启停用每条 `enabled`；**不存在 `enabled_rule_ids`**；桌面内置通用清单只在未配置/离线兜底，有企业配置时以配置为准。
  - 运行时遇到未知规则 id（不在桌面 seed）：不静默丢弃 → 保留为 `source:'enterprise'`（无 checker/元数据，仅 LLM 审查）并记 `diagnostics.unknownSeedRuleIds` warning。
- 数量级：目标 80–120 条（11 类通用 + BIM/软件/采购/分包/NDA 专项）；P0 最小可验收 seed ≥40 条（11 类每类 ≥3 + 金标五类各 ≥5 条覆盖），每条带非空 `checkpoints`/`revisions{a,b,c}`。假设内容 worker 在 W3/W4 合并前交付；不成立时回退 22 条骨架跑通流程，召回验收顺延（引用/定位/配置硬门槛不放宽）。

#### 3.4.3 企业配置如何解析（`rules/resolve.ts`，B10/B11/B12）

- 企业配置存在时（`configSource='enterprise'`），`effectiveRules = resolveEffectiveRules(seed, enterprise)`：
  1. **完整清单全量替换**：只使用企业 `review_rules`；`enabled=false` 保留在快照但不进入新审核；未列出的 seed 规则**不自动追加**（平台清单权威；contract test 保证平台种子覆盖桌面 seed id）。
  2. **元数据继承按稳定 checkpoint 匹配（B10）**：对命中 seed id 的企业规则，逐条规范化 `checkpoints[i]`，在 seed `_desktop.checkpoints` 中找 `normalize(text) === normalize(match_text)`：
     - 命中 → 继承稳定 `checkpointId`、`checker`、`legal_basis_refs`（checker 绑定到内容而非位置；重排/插入不影响）；同时保留 seed `contractTypes/roles` 元数据；
     - 文本被改写/无法唯一匹配 → 该 checkpoint 不继承 checker（仅 LLM 审查），不按索引猜测；若该 seed rule 原有 checker 未匹配则 `diagnostics.skippedCheckers++` 并记原因；
     - 企业新增 checkpoint → 无 checker；若平台未来暴露显式 `checkpoint_id`，adapter 优先按 id 匹配（W0 核对）。
  3. **未知 id**：保留为 `source:'enterprise'` + 记录 `unknownSeedRuleIds` warning（不丢弃）；无桌面元数据 → `contractTypes/roles=['*']`、无 checker（LLM-only）。
  4. **未知枚举/非法规则容错**：未知 `category/severity/default_tier` 或非法 `tiers` → 不猜测不映射，跳过并 `diagnostics.skippedRules++`；未知 `business_lines` 忽略。
  5. **输入过滤（N9/B12）**：
     - `contractTypes` 匹配本次 `input.contractType`（`ContractType` 闭集，见 4.3.4）；`roles` 匹配 `input.myRole`；`['*']` 匹配全部。
     - **业务线专项严格按已选业务线装配**：`bim_special` 仅当 `businessLines` 含 `bim`；`software_special` 仅含 `software`；`procurement_special` 仅含 `procurement`；**未选业务线时必须排除三类专项规则**（即使企业配置中 enabled=true）。业务线由配置快照 `business_lines` 与确认条调整结果决定。
  6. **`legalBasisRefs`**：seed `_desktop.checkpoints[].legal_basis_refs` 作为检索 hint（law_name+article_no）；运行时仅在 3.5 已验证快照中命中的条目才进入 `ReviewItem.legalBasisRefs`，库外/旧法丢弃并记 `droppedCitations`。
  7. 结果写 `config-snapshot.json` 与 `effective-rules.json`；同一 review 重跑/续跑只读快照。

### 3.5 法规库快照与引用校验（冻结 1 / 修正 #5；B4）

#### 3.5.1 契约与冻结口径

- **配置指针**：`law_library = {id, version, updated_at, checksum, entry_count}`；**`id` 固定为 `prc-contract-law`**、version 固定 P0 `2026.12`（平台内置文件 `internal/service/contractreview/lawlibrary/prc-contract-law-2026.12.json`）；**checksum 公式（终版 v1.3 §8.1 固定）**：
  - **条目 checksum** = `sha256Hex(UTF-8(entry_id + "\n" + law_name + "\n" + article_no + "\n" + text))`（四字段原样换行拼接，64 位小写 hex）；
  - **顶层 checksum** = `sha256Hex(json.Marshal(entries) with SetEscapeHTML(false))`：紧凑 JSON 数组、entries 保持文件顺序、每个元素字段顺序固定 `entry_id, law_name, article_no, text, checksum`、UTF-8 原字符、无 HTML 转义/无多余空白；`entry_count = len(entries)`；
  - **桌面 `law/snapshot.ts` 单点实现同一公式**（不得自定替代公式/不得用普通 JSON.stringify 默认转义），W3 用平台同生成物 fixture 校验内置/平台快照的 `id/version/checksum/entry_count` 一致；
  - `version` P0 格式 `YYYY.MM`（客户端原样展示/引用，不自行解析比较；**唯一例外：D4 更新提示允许按 `YYYY.MM` 比较大小**）；平台发布/回滚时盖入当前指针。
- **快照端点（契约 §8.2；P0 不上服务端检索接口）**：`GET {base_url}/api/v1/client/contract-review/law-library/{id}[?version=<v>]`（`spk_` 鉴权、无需 ACL、强 ETag `"law-<id>-<version>-<checksum[:16]>"`、`Cache-Control: private, no-store`、`Vary: Authorization`；`X-Request-Id`；`If-None-Match` 精确命中 304 空 body；**`?version=` 不一致 409 先于 ETag/304**）。响应：
```json
{
  "id": "prc-contract-law",
  "version": "2026.12",
  "updated_at": "2026-12-20T09:00:00+08:00",
  "checksum": "0000000000000000000000000000000000000000000000000000000000000000",
  "entry_count": 128,
  "entries": [
    { "entry_id": "civil-509", "law_name": "中华人民共和国民法典", "article_no": "第五百零九条", "text": "当事人应当按照约定全面履行自己的义务。……", "checksum": "0000000000000000000000000000000000000000000000000000000000000000" }
  ]
}
```
  - 错误语义：`{id}` 不存在 → **HTTP 200 + `body.code=404` + `data.reason="law_library_not_found"`**；`?version=<v>` 与当前不一致 → **HTTP 409 + `body.code=409` + `data.reason="law_library_version_mismatch"`**，`data` 带 `current_version/current_checksum`（不返旧内容）；认证/会话错误沿用 401/112/115。
  - `entries` 按 `(law_name, article_no)` 稳定排序；`entry_id` 非空稳定 `<=128` 字符；条目 `checksum` 按上面终版 v1.3 §8.1 公式绑定条目内容（四字段原样换行拼接）；整库 `checksum` 按上面紧凑 JSON 公式（`law/snapshot.ts` 单点实现）。
  - 快照只包含平台当前有效法规条目（旧法/已废止不入库）；若后续契约追加 `status/effective_from/effective_to`，adapter/校验器容忍并过滤。
- **本地缓存与内置快照**：
  - 平台快照缓存：`users/<userKey>/law-library/<id>/<version>-<checksum短>.json`（原子写，**校验通过才替换/使用**）。
  - 离线打包兜底：`apps/desktop/shared/contract-review/law/library.json`（同形状，含 manifest `checksum`）与 `library.checksum`；启动/加载校验自身 checksum，失败 fail loud（不静默用坏档）。
  - 取用优先级：①与配置指针 `id/version/checksum` 匹配且自身 manifest 校验通过的本地快照（缓存优先→内置）→ `versionAligned=true`；②否则任一**自身 manifest 校验通过**的本地有效快照（缓存优先→内置）→ `versionAligned=false`，设置页标「快照版本 ≠ 平台版本」，结果/引用标**快照版本**（不冒充平台/配置版本）；③无任何有效快照（自身校验失败/缺失）→ 禁用引用、`lawBasisStatus='not_found'`，提示法条引用不可用；均不阻断基础审查。
  - **D4 快照更新提示（通用，不限于 409；版本比较唯一例外）**：重登/刷新配置/手动刷新/启动校验时，若配置 `law_library.version` **高于**本地有效快照 version（或端点 409 返回的 `current_version` 更高；**仅此处允许按 `YYYY.MM` 比较大小，其余展示/引用原样不解析**）→ 只读设置/结果显示「法规库有新版本快照可更新」提示；**继续使用本地有效快照**并标 `versionAligned=false`/「快照版本 ≠ 平台版本」、引用标快照版本，**不阻断审核**；不自动改写已发布配置/进行中 review 的 pin；用户确认更新可调快照端点拉取校验后写入缓存，下载失败仍用本地有效快照。
  - **端点错误语义（N6）**：`304` 空体 → 用缓存快照（自身校验；失败则回退内置有效快照，仍按指针比对标 mismatch）；`200` → 校验 id/version/checksum/entries 逐条 checksum 后写缓存并使用（指针不一致则标 mismatch）；`401/112` → 走平台会话失效序列（清票等），**不删除已缓存/内置快照**，进行中 review pin 继续用原快照；`403 client_access_disabled` → 保留票、不重登，用有效缓存/内置快照；`404`（HTTP 或信封 `code=404 law_library_not_found`）→ 回退有效缓存/内置快照并标 mismatch；`409 law_library_version_mismatch` → 保留当前配置指针，使用有效本地快照（标 mismatch）+ 用 `current_version/current_checksum` 显示快照更新提示（D4），不禁引用；`5xx/网络/超时` → 保留缓存重试、用有效缓存/内置快照；**无论哪种失败都不阻断其它审查步骤**；只有本地无有效快照或快照/条目 checksum 本身篡改（校验失败）才强制禁引用。
  - 不把旧/新版本条号冒充配置版本：`result.lawLibraryVersion` 写**实际引用快照**的 version；`lawLibraryStatus` 写实际快照的 `snapshotVersion/snapshotChecksum/snapshotSource/versionAligned/snapshotValid`（与 3.3.1 类型一致）；与配置指针不一致时 `versionAligned=false` 并提示；设置页显示「快照版本 ≠ 平台版本」；不得把快照条目标注为配置版本。
  - **唯一 owner（N6）**：`electron/main/contract-review/law-library-client.ts` 归 **W3 唯一所有**（拉取/ETag 缓存/checksum 校验/上述错误语义/回退）；W1 只通过 `config-service` 提供 pin 指针与缓存目录/userKey，不直接实现该文件。
- **本地检索（桌面）**：对已验证快照做确定性检索（无嵌入/无服务端检索）：用 seed `legal_basis_refs` 的 `law_name+article_no` 精确提示 + 规则标题/checkpoints/条款关键词的规范化子串匹配；产出命中集合 `LawHit[]`，每项含 `entryId/checksum/lawName/articleNo/version/quote`（version=所用快照 version，非 wire 条目字段）；prompt 只给本组命中的 `LawHit`。

#### 3.5.2 引用校验规则（提示词 + 后处理双重约束）

1. **提示词纪律**（`contract_review_group/SKILL.md` + `prompts/system.md`）：输入只给本次 `lawHits[]`（每项 `refId` + `entryId` + 法名 + 条号 + version + 原文片段 + checksum）；要求 `legalBasisRefs` 只能从输入条目选择并原样输出 `refId`；输入为空必须输出 `legalBasisRefs: []`、`legalBasisStatus:"not_found"`；**禁止凭记忆写任何法名/条号/条文/entry_id/checksum**；无依据必须写「未在法规库找到对应依据」。
2. **后处理强校验**（`law/validate-citations.ts`）：
   - 模型输出视为不可信：只接受本次命中 `LawHit[]` 中的 `entryId`；按 `entryId` 回查已验证快照条目，并校验 `entry.checksum === hit.checksum === ref.checksum`、`hit.version === snapshot.version === usedSnapshot.version`（**实际引用快照版本**，不强制等于配置指针版本；若快照≠配置指针按 3.5.1 标 mismatch）、entry 存在于本次命中集合（不得引未命中的库内条目）；任何不一致 → 丢弃该 ref。
   - `quote` 规范化空白/全半角标点后必须是 `entry.text` 的连续子串（长度 ≥10 字符）；否则丢弃。
   - 用快照条目重写 `entryId/checksum/lawName/articleNo/version/quote`，不采信模型元数据；最终为空 → `legalBasisStatus='not_found'`；丢弃数记 `diagnostics.droppedCitations`。
   - 旧法/库外条号（当前版本快照无对应 entry）无法通过 entry 回查 → 丢弃；最终 UI 精确显示「未在法规库找到对应依据」。
3. **UI 展示**：`found` 显示 `《法名》第 X 条（vYYYY.MM）` + 原文片段（version 为快照版本；若 `versionAligned=false` 同时在设置/结果提示「快照版本 ≠ 平台版本」，不冒充配置版本）；`not_found` 精确显示「未在法规库找到对应依据」。

---

## 4. 关键模块设计

### 4.1 配置消费（Main + Renderer）

#### 4.1.1 Main：`apps/desktop/electron/main/contract-review/config-service.ts`（新增；B1/B2/B5/B14/B15/N8）

职责：平台配置拉取/缓存/版本状态机/错误分类/ACL datasets/Bootstrap 失败态/登出清缓存；唯一能读 `PlatformSession.ticket()` 并请求平台配置的模块。

依赖：`PlatformSession`（现成 `ticket()/knowledgeConnection()/managedByPlatform()/handleAuthFailure()/noteAccessDisabled()`）、`platform-session.ts`（**扩展**：`BootstrapModel.tenant` 增加 `appConfigs`；暴露 `tenant.partial`、`features.contractReview`、`tenant.app_configs.contract_review`、`user.roles` 及 bootstrap 变化回调）、`platform-adapter.ts`、`config-cache.ts`、`dataDir`。

接口（示意）：
```ts
export interface ContractConfigService {
  getState(): ContractConfigViewState; // IPC 返回给 renderer：无 etag/票/原始 message
  getInternal(): InternalContractConfigState; // Main 内部：含 opaque etag
  onChange(cb: (s: ContractConfigViewState) => void): () => void;
  ensureFresh(opts?: { forceAcl?: boolean; reason?: 'login'|'open'|'start-review'|'manual'|'update' }): Promise<ContractConfigViewState>;
  onBootstrapChanged(bootstrap: BootstrapContractSlice, userKey: string): void;
  pinForReview(reviewId: string): Promise<PinnedConfigSnapshot>; // 原子写 users/<userKey>/reviews/<reviewId>/config-snapshot.json
  onAuthOrLogout(prevUserKey?: string): Promise<void>; // 登出/401/112/换账号：清 prevUserKey 的配置缓存
}
```

状态机（renderer 视图）`ContractConfigViewState`：
```ts
type ConfigPhase = 'idle' | 'syncing' | 'ready' | 'stale' | 'unconfigured' | 'platform-unsupported' | 'auth-required' | 'access-disabled';
interface ContractConfigViewState {
  phase: ConfigPhase;
  source: 'enterprise' | 'builtin' | 'cache';
  userKey: string; // 仅哈希标识，不含邮箱/票
  active?: { configVersion: number; updatedAt?: string; publishedAt?: string; publishedBy?: { id: string; displayName: string }; fetchedAt: string; stale: boolean; etagMatched: boolean };
  newVersion?: { configVersion: number; updatedAt?: string; discoveredFrom: 'bootstrap' | 'config' };
  lastError?: { kind: 'server'|'network'|'auth'|'forbidden'|'invalid'|'regression'|'bootstrap-partial'|'platform-unsupported'; message: string; retryable: boolean; at: string; requestId?: string };
  knowledge: { datasetIds: string[]; datasets: Array<{ id: string; name: string; docCount: number }>; missingDatasetCount: number; datasetIdsEmptySemantics: 'none'; topK: number; similarityThreshold: number };
  lawLibrary: { configuredId: string | null; configuredVersion: string | null; configuredChecksum: string | null; snapshotId: string | null; snapshotVersion: string | null; snapshotChecksum: string | null; snapshotSource: 'platform'|'cache'|'bundled'|'none'; versionAligned: boolean; snapshotValid: boolean };
  /** R2：renderer 所需的脱敏配置摘要（Main 持有完整配置与 clauses 原文；此对象绝不包含 etag/票/规则全文/clauses 原文/调试字段） */
  configSummary: {
    source: 'enterprise' | 'builtin';
    configVersion: number | null;
    checklistLabel: string; // "企业清单 v3"/"企业审查清单" 或 "通用内置清单"
    company: { legalName?: string; aliases?: string[] }; // aliases 仅黑名单提示，不作我方识别
    role: { defaultOurRole: OurRole; negotiationScale?: 'lenient' | 'balanced' | 'strict' };
    businessLines: BusinessLine[];
    template: { templateId?: string; version?: string; documentName?: string; templateAccess: 'ok' | 'forbidden' | 'missing'; lockedCount: number; fillableCount: number } | null; // forbidden/missing 仅 templateId/access/lockedCount/fillableCount（count 来自 *_count，缺省 0；不跨 IPC 传 version/documentName/数组）；ok 才可带 version/documentName
  };
  lastCheckedAt?: string;
}
// InternalContractConfigState extends 上述但 active 含 opaque etag + 完整 NormalizedContractConfig（含 review_rules/clauses），永不跨 IPC 传输（N8/R2）
```

调度细节（B1/B2/B15）：
- 登录成功/bootstrap 更新（新登录/换账号/切设备首次）→ `onBootstrapChanged`；按 3.1.3：`app_configs.contract_review.status==="none"` → **立即显示层 unconfigured/builtin 并清除/失效当前用户 active 企业配置缓存**（进行中 review pin 快照不受影响；后续 §4 5xx 仍保持未配置/通用内置清单 + 错误重试，**不复活旧缓存**；§4 200 data 则恢复 enterprise 并写缓存），仍在触发点调 §4；键不出现且 `partial=true` → `phase:'stale'` + `lastError.kind='bootstrap-partial'` + 保留缓存/错误条，**不标未配置、不清缓存**；`status==="published"` 指针版本 > active → 显示 `newVersion` 并触发拉取。
- **`features.contractReview===false` 不阻止请求**：登录/进入智能体/开始审核/手动刷新仍调 §4；`feature` 仅作快速提示。
- 普通触发（进入智能体/设置页）`ensureFresh({forceAcl:false})`：60s 内成功可跳过；可带 opaque `If-None-Match`。
- `ensureFresh({forceAcl:true})`（登录/换账号/切设备首次、开始新审核前（resume 除外，R4）、手动刷新/立即更新）：**单飞按 `userKey + forceAcl` 分键**，绝不复用非 force 的在飞请求；请求必不带 `If-None-Match`，必拿到 200/空/错误之一；等待上限 5s（超时按 3.1.5 第 10 行回退缓存/内置）。
- 响应处理严格按 3.1.5/契约 §4.3 判定顺序（304 空体→缓存；**404 无论 JSON/HTML→unsupported 回退内置**；非 JSON/传输失败→网络失败重试；再 JSON `body.code`）：写缓存仅在 200 合法 data；200 同版本 ETag 变（ACL）仅更新 `knowledge.datasets/missing_dataset_count` 等，不设 `newVersion`；200 版本更高才设 `newVersion`。
- 5xx/超时/`code:500`/非 JSON（含 502/200 HTML）按网络失败自动退避重试 2s/10s/30s 最多 3 次 + 手动；401/112/403/404/115/321 不自动重试。
- 登出/401/112/换账号：`onAuthOrLogout(prevUserKey)` 清当前用户 `config-cache`（契约 §4.5）并 abort 在飞请求；`platform-session.ts` 向外发事件/回调（登录/登出/失效/账号切换）由 `runtime.ts`/`contract-ipc.ts` 接线。
- **N8/R2**：票、opaque ETag 原始值、服务端 `message`、`review_rules` 全文、`clauses` 原文、调试字段不进入 renderer 视图/IPC；renderer 只拿 `etagMatched` 布尔、版本/时间/发布人/知识库元数据/人类可读错误与脱敏 `configSummary`（company/role/businessLines/templates[0] 展示元数据/checklistLabel；builtin 时 company 空、role 用默认 party_b、businessLines=[]、template=null、checklistLabel='通用内置清单'）。完整 `NormalizedContractConfig`/clauses 仅留 Main 供 preflight/orchestrator/pin 使用。

#### 4.1.2 Main：`config-cache.ts`（新增）

职责：按 `users/<userKey>/` 目录的缓存读写、origin/userKey 校验、原子写、损坏隔离、清除时机；依赖 `node:fs/promises`、adapter（schema 校验）；`etag` 不透明存储。

#### 4.1.3 IPC / preload 增量

- 新增通道（由 `contract-review/contract-ipc.ts` 注册，`ipc.ts` 只加接线；preload `api.ts` + `api-types.ts` 同步）：
  - `sparkii:contractConfigState` → `ContractConfigViewState`（含脱敏 `configSummary`；无 etag 原始值/票/规则全文/clauses 原文，N8/R2）
  - `sparkii:contractConfigRefresh`（`{ forceAcl?: boolean }`）→ 最新 view state
  - `sparkii:contractConfigUpdateNow` → 强制无 `If-None-Match` 拉取、应用并清除 `newVersion`
  - 事件 `sparkii:event:contract-config`（view state 变化，不推票/ETag/原始响应）
  - `sparkii:openPlatformContractSettings`（仅管理员角色；Main 校验角色与 `server.base_url` 后 `shell.openExternal`，只允许 http/https 同源 URL；不走桌面 API 写配置）
  - `sparkii:contractPreflight`（R3）：入参 `{sessionId, documentPath, draftInput?: {contractType?, myRole?, businessLines?, templateId?}}` → 校验文档路径（沿用已授权/会话输入/工作区访问），用 `configSummary.company.legalName`（**只读全称用于我方识别；`aliases` 是黑名单，不作我方名称**）与 `role.defaultOurRole` + 确定性合同类型识别返回 `{contractType, contractTypeSource:'detected'|'fallback', contractTypeConfidence, myRole, myRoleLabel, checklistPreview?:{checklistLabel, effectiveRuleIds, enabledCount, byCategory}}`；`draftInput` 用于用户调整后重算规则预览（不创建 review/pin）；不返回规则全文/clauses 原文
  - 不注册任何 `/api/v1/contract-review/admin/*` 代理/IPC（N2）。

#### 4.1.4 Renderer：只读设置页 + 同步状态 + 立即更新 + 回退

- `surface/components/ReadonlySettings.tsx`（W6）：只读展示：配置来源（企业配置 vN / 缓存 vN / 通用内置清单 / 平台暂不支持）、发布人/时间（**客户端响应无 changelog，不展示/不伪造发布说明**）、同步状态（ETag 匹配布尔/有新版本/上次检查时间）、刷新与「立即更新」、管理员跳转平台管理、知识库（**用响应 `knowledge.datasets` 的 `name`**，非 bootstrap 映射；`missingDatasetCount>0` 提示「部分知识库你无权访问（N 个）」；空绑定提示「企业未绑定知识库」）、法规库版本/校验和/snapshot 来源（platform/cache/bundled）与对齐状态（含「快照版本 ≠ 平台版本」提示）、未登录/离线/未配置/bootstrap-partial/5xx 说明；**无任何配置写入控件**。
- 页头与设置页显示「新版本 vN · 立即更新」（内联按钮，不弹模态）；点击调用 `contractConfigUpdateNow` 清除提示；下一次新审核用最新 active。
- 5xx/bootstrap-partial stale 错误条：常驻、可手动关闭、有「重试」、浅/深色可读（risk/warn tokens）；关闭只隐当前提示，`stale` 在设置页仍可见；不自动消失；**不得显示「未配置/通用内置清单」除非确实无可用缓存且确认 unconfigured**。
- 未登录/`status:none`/离线无缓存：`source=builtin`，工作台/确认条/结果页/只读设置均标「通用内置清单」，不显示企业模板/知识库/公司名。模板不可用/跳过标注见 4.11。

#### 4.1.5 文件级改动清单（W1）

| 文件 | 动作 | 说明 |
|---|---|---|
| `apps/desktop/shared/contract-review/domain.ts`、`labels.ts` | 新增（W0 冻结/W1 落地） | 内部领域枚举与中文标签映射（B17） |
| `apps/desktop/shared/contract-review/config/platform-adapter.ts` | 新增 | wire→内部领域映射/容错/未知枚举/大小校验；**契约字段/枚举变更唯一修改点之一** |
| `apps/desktop/shared/contract-review/config/types.ts` | 新增 | `NormalizedContractConfig` / `ContractConfigViewState`（含 `configSummary`）/ internal 类型 |
| `apps/desktop/electron/main/contract-review/config-cache.ts` | 新增 | 按用户缓存/隔离/origin/opaque etag/损坏隔离 |
| `apps/desktop/electron/main/contract-review/config-service.ts` | 新增 | 拉取/判定顺序/单飞分键/重试/状态机/bootstrap 失败态/ACL datasets/onAuthOrLogout/事件 |
| `apps/desktop/electron/main/platform-session.ts` | 修改 | `BootstrapModel.tenant` 增 `appConfigs`；暴露 `contractReview/app_configs/partial/user.roles` 与 bootstrap/auth/logout 变化回调（B1/B14） |
| `apps/desktop/electron/main/runtime.ts`、`ipc.ts` | 修改（接线） | 登出/401/112/换账号→`onAuthOrLogout`；调用 `registerContractReviewIpc` |
| `apps/desktop/electron/main/contract-review/contract-ipc.ts` | 新增 | 注册配置 IPC（后续包 Append 审核/决策/导出 handler） |
| `apps/desktop/electron/preload/api.ts`、`api-types.ts` | 修改 | 暴露配置 view state/刷新/立即更新/打开平台设置；无 admin 写通道 |
| `apps/desktop/agents/contract-review/surface/components/ReadonlySettings.tsx` | 新增（W6） | 只读设置 UI |
| `apps/desktop/test/contract-config-service.test.ts`、`contract-config-cache.test.ts`、`contract-config-ipc.test.ts` | 新增 | 见 6.3（含 N8 无 etag 泄露） |

### 4.2 文档结构与锚点

#### 4.2.1 `document.read` 增强（向后兼容）

- 现有 `ParsedDocument`（`packages/connectors/src/document/types.ts:1-28`）保留 `text/kind/engine/meta` 不变；新增可选 `structure?: DocumentStructure`，**仅当入参 `includeStructure:true` 时返回**（其它智能体/旧调用输出逐字不变，现有 `workflow-document-read.test.ts` 不回归）。

```ts
export interface DocumentBlock {
  id: string;                 // 稳定：按块内容/位置派生；同文件同解析器版本稳定
  kind: 'heading' | 'paragraph' | 'table' | 'listItem' | 'pageBreak';
  page?: number;              // 1-based
  paragraph?: number;         // 0-based 段落序（docx/txt）
  charStart: number;          // 相对 structure.text 的 UTF-16 offset
  charEnd: number;
  text: string;
  clauseNo?: string;          // 引擎阶段回填
  tableId?: string;           // 表格行/列归属（B8）：kind='table' 时指向 tables[].id
  locator?: { source: 'pdf'|'docx'|'ocr'|'text'; page?: number; itemIndex?: number; paragraphIndex?: number };
}
export interface DocumentTable {
  id: string;
  blockId: string;            // 对应 kind='table' 的 DocumentBlock
  caption?: string;
  charStart: number; charEnd: number;
  rows: Array<{ rowIndex: number; cells: Array<{ colIndex: number; text: string; charStart: number; charEnd: number; rowSpan?: number; colSpan?: number }> }>;
}
export interface DocumentStructure {
  parserVersion: string;      // 例如 "doc-struct-v1"
  text: string;               // **与 ParsedDocument.text 完全一致**（不变量，测试逐字断言）
  blocks: DocumentBlock[];
  tables?: DocumentTable[];   // B8：供修订版 docx 重建表格
  pages?: Array<{ page: number; charStart: number; charEnd: number }>;
}
```

- `executeDocumentRead`（`electron/main/document-read.ts:449-570`）：
  - `args.includeStructure === true` 时构建并附 `data.structure`；默认 false 不计算（无性能回归）。
  - PDF native：扩展 `probePdf`（`packages/connectors/src/document/native-markdown.ts:142-162`）保留每页 `getTextContent()` 的 `str/transform/width/height` 与 item 顺序（现在 offset 被丢弃），在保持 `pdfPagesToMarkdown` 输出逐字一致的同时生成页内 item→char offset 映射，按行/段聚合 blocks；`pages[]` 给页范围。
  - docx（B8，**不再声称 mammoth 与 docx-preview 同源/按序号对齐**）：
    - 保持既有 `text` 形态：无表格走 `extractRawText`，有表格走 `convertToHtml` → `htmlToMarkdown`（`native-markdown.ts:128-140`）。
    - structure 与 canonical text **走同一管线**：先 mammoth `convertToHtml`；有表格 → 用同一 `htmlToMarkdown` 产出 canonical text，同时从同一 HTML 结构生成 `blocks` + `tables`（tableId/rowIndex/colIndex/rowSpan/colSpan + cell offsets）；无表格 → `extractRawText` 段落切分并映射 offsets。最后**校验 `structure.text === ParsedDocument.text`**；不匹配则 fallback 为仅按 canonical text 切分 blocks + 无 tables + warning（不破坏 text 不变量）。
    - 修订版表格重建消费 `DocumentTable` 行/列模型（见 4.7）；cell 级修订映射到对应 row/col。
    - **T2 待核**：表格/页眉页脚/脚注/修订 docx 的 mammoth vs docx-preview 行为需 W0/W1 起手 spike 实测（步骤/物证/失败回退见 5.4）；spike 未过前不冻结 W5 表格重建与 DOM 定位验收。
  - txt/md/csv：按行/空行分段，offset 直接映射。
  - OCR（`document-read.ts:502-512` 走 `runOcr`，`packages/document-parse` 按页输出 `# 第 N 页`）：structure 按 OCR 页输出建页范围与段落 blocks；**扫描件无文本层坐标** → `locator.source='ocr'` 只有 page/段落，不做页内 bbox 高亮（降级为跳页 + 详情原文引用，不伪造坐标）。
  - 稳定性：同文件字节 + 同 `parserVersion` 两次解析 `structure.text`/blocks 偏移/pages 必须逐字节相同；`parserVersion` 进结果包 `document.parserVersion`；sha256 进结果包。
- 接口策略：不新增工具名（避免 manifest/tools/capabilities 连锁改动），复用 `document.read` 可选入参；`parseDocumentPreview` IPC（`ipc.ts:4686`）同步可选返回 `structure` 供预览定位。
- 多文件：不在 P0；仍只消费 `documents[0]`，其余计入 `meta.ignoredCount`（`document-read.ts:166-169,458`）；合同 UI 仅允许单选。

#### 4.2.2 预览定位与高亮（Renderer）

- `DocumentPreview.tsx` 增强（保留现有 props 兼容，扩展 `structure`/`focusAnchor`/`onReady`）：
  - **PDF**：在现有 canvas 渲染（`DocumentPreview.tsx:33-72`）上为每页构建透明文本层 spans（用同一 `pdfjs-dist` 的 `page.getTextContent()` item `transform/width/height` + viewport 变换；不引入新依赖）。收到 `{quote, anchor}` 时：按 `structure.pages` + `charStart/charEnd` 找页，优先在页内规范化文本匹配 quote 命中 span 范围，叠加高亮层（琥珀 `#FDE68A` + `#B45309` 下划线）并 `scrollIntoView({block:'center'})` 跳页；已采纳改法用绿 `#BBF7D0/#15803D`。
  - **docx（B8，改为文本匹配/块锚点，不依赖序号）**：`docx-preview.renderAsync` 渲染后（`DocumentPreview.tsx:74-100`），将 `structure.blocks` 的规范化文本与渲染 DOM 候选块（`p, li, table tr` 等）文本比对：优先取唯一完全匹配的块；多处匹配时结合 `clauseNo`/上下文段落消歧；标中后在该块内用 Range 包裹 quote 高亮。若块匹配失败 → 退化为全 DOM 文本节点唯一匹配 quote（归一化空白）；仍失败/多处无法消歧 → 不高亮、只滚动到近似位置 + 详情区引用块，不伪造高亮。**禁止按序号直接映射**（页眉/页脚/脚注/修订会错位，T2 spike 覆盖）。
  - **txt/md**：按 structure.text 渲染/高亮，避免现有 GB18030 decode 与 canonical text 偏移不一致。
  - **OCR/无文本层 PDF**：按 `anchor.page` 跳页（canvas 滚动）；无法文本高亮时详情区显示引用块。
  - 性能：PDF 逐页 canvas 现有实现保持；长合同（>60 页）如一次性渲染卡顿则改为 IntersectionObserver 懒渲染（本模块验收）；文本层只建 spans 不重绘 canvas。
  - 测试钩子：`data-testid="document-preview"` 保持；高亮元素 `data-testid="doc-highlight"`。

#### 4.2.3 文件级改动（W2）

| 文件 | 动作 | 说明 |
|---|---|---|
| `packages/connectors/src/document/types.ts` | 修改 | 新增 `DocumentStructure`/`DocumentBlock`；`ParsedDocument.structure?` |
| `packages/connectors/src/document/native-markdown.ts` | 修改 | PDF item 元信息保留 + 结构块（`text` 逐字不变） |
| `packages/connectors/src/document/structure.ts` | 新增 | docx/txt/OCR 结构构建 |
| `apps/desktop/electron/main/document-read.ts` | 修改 | `includeStructure` 入参、OCR 结构接入；默认路径零变化 |
| `apps/desktop/electron/main/ipc.ts` | 修改（小） | `parseDocumentPreview` 可选返回 structure |
| `apps/desktop/agents/contract-review/surface/DocumentPreview.tsx` | 修改 | 文本层/高亮/跳页/`focusAnchor` |
| `apps/desktop/test/document-structure.test.ts`、`contract-preview-anchor.test.tsx`、`contract-docx-structure-table.test.ts` | 新增 | 偏移稳定、`structure.text===ParsedDocument.text`、表格 row/col 模型、含表格/页眉页脚/修订 fixture、DOM 文本匹配定位（非序号）、PDF 高亮、OCR 降级；T2 spike 结果写入测试物证 |

### 4.3 确定性检查引擎（新模块，纯函数）

#### 4.3.1 位置与职责

- `apps/desktop/shared/contract-review/engine/**`（纯 TS，无 Node/Electron/模型依赖）；入口 `evaluateContract({ structure, effectiveRules, input, company }) → EngineSnapshot`。
- 与现有 `procurement-review/engine` 关系：**不复用代码**（其类型/逻辑绑定采购计划行与库存事实表，feasibility §5）；只复用「确定性 evaluate→snapshot→后续输入，LLM 只解释不改级」模式。
- **合同类型识别（B12）**：`engine/contract-type.ts`，闭集 `ContractType = bim|software|procurement|subcontract|nda|service|sales|lease|other`（与 `domain.ts` 一致）。策略：**确定性优先**——文件名 + 文档首部/标题/前 N 块关键词词典打分（如 BIM/建筑信息模型→`bim`；软件委托开发/软件开发→`software`；采购/买卖合同→`procurement`；分包/专业分包→`subcontract`；保密协议/NDA→`nda`；服务/委托→`service`；销售→`sales`；租赁→`lease`），唯一最高分且 ≥ 阈值 → `source:'detected'` + confidence；否则回退 `other`、`source:'fallback'`、confidence 低（UI 提示可调整）。**P0 不用 LLM 做类型识别**（可选 LLM 兜底不启用；若后续启用必须锁 schema 并不得超过确定性置信度）；用户在确认条改类型后 `source:'user'`，开始审核前重新装配规则。`myRole` 同理：先按 `company.legal_name`（**仅全称；`aliases` 是简称/错写黑名单，不作为我方名称匹配**）在甲乙方/首部/签署页匹配，未命中回退配置 `role.default_our_role`。
- **审核前 preflight（R3）**：`shared/contract-review/preflight/` 提供纯函数 `runPreflight({ structure, company, role, draftInput? })`（复用 `contract-type` 与 myRole 识别 + `resolveEffectiveRules` 输出 `checklistPreview`）；Main `sparkii:contractPreflight(sessionId, documentPath, draftInput?)` 用 `document.read(includeStructure:true)` + `configSummary.company/role`（builtin 时用默认 party_b、无 company）调用它；**在 `contractStartReview` 之前**为确认条提供自动识别与用户调整后的规则重装预览；`contractStartReview` 的 `input` 确认值由编排器 prepare 再调 `resolveEffectiveRules` 生效（见 4.4.1）。

#### 4.3.2 输出 `EngineSnapshot`（写 `<users/<userKey>/reviews/<reviewId>/engine.json`）

```ts
export interface EngineSnapshot {
  engineVersion: string;
  clauses: Array<{ id: string; clauseNo?: string; heading?: string; charStart: number; charEnd: number; text: string }>;
  elements: ContractElements;
  checks: Array<{ ruleId: string; checkPointId: string; status: 'pass'|'fail'|'unknown'; severity: Severity; negotiationTier: NegotiationTier; quote: string; anchor: Anchor; details: Record<string, unknown> }>;
  findings: ReviewItem[]; // source 至少 'deterministic'；后续可被 LLM 补 rationale/证据 变 'deterministic+llm'，级/档/ proposedText 不变
  stats: { clauseCount: number; failCount: number; unknownCount: number; elementFieldCount: number };
}
```

#### 4.3.3 能力清单（P0 v1）

1. **条款切分**：`structure.blocks` + 正则识别中文条款编号（`第[一二三四五六七八九十百]+条`、`^\d+(\.\d+)*[.、]`、`^[一二三四五六七八九十]+、`、`（[一二三…]）`）；输出条款区间与 `clauseNo`；无法识别按段落兜底（`clauseNo` 可空）；稳定 id 由块序/offset 决定。
2. **合同类型与立场识别**：见 4.3.1（B12）；输出 `contractType/source/confidence` 与 `myRole` 进 `input` 确认条默认值。
3. **要素抽取**（全部带 anchor/quote；写入 `ContractElements`）：主体（甲乙方名称 + `company.legal_name` 我方识别；`aliases` 仅用于黑名单提示，不当我方全称）、合同编号、签署/生效日期、金额（阿拉伯 + 中文大写 + 币种）、税率/发票、付款节点（条件/比例/金额/天数）、交付/验收/质保、违约金/赔偿上限、争议解决/管辖、知识产权、保密期限、附件清单、签署页。
4. **确定性检查**（`checker` 驱动；每个 `checker.key` 纯函数；规则来自 seed/配置；checker 仅按稳定 checkpoint 匹配继承，见 3.4.3 B10）：
   - 金额大小写不一致（`amount.case-mismatch`）；
   - 付款节点比例合计（`payment.percent-sum`：≠100% 或节点金额合计≠合同金额，容差按规则参数）；
   - 日期先后矛盾（`date.order`：签署晚于生效、交付晚于验收、质保结束早于验收等）；
   - 主体一致（`party.consistency`：首部/正文/签署页不一致、简称/全称混用；命中 `company.legal_name`/`aliases` 黑名单时提示用全称；企业未配置时不把未知名当事实）；
   - 禁用措辞（`wording.prohibited`：命中 seed/规则禁用措辞库即 fail，如「甲方满意」「另行协商」等）；
   - 比例/数值阈值（`rate.threshold` 等）：仅在规则参数明确时判定，不硬编码法条数字；
   - 缺失类检查（`clause.presence`：必需条款主题不存在时 fail；quote/anchor 指向最相关段落或签署页末尾真实文本）；
   - 模板检查（**B6 = A，P0 已纳入**，见 4.11）：`template.lock-changed`、`template.fillable-missing`、`template.mismatch`；仅在配置快照模板可用且启用时执行。
5. **确定性发现生成**：checker fail → 生成 `ReviewItem`：`reviewPointId='rule:<ruleId>#<stableCheckpointId>'`（`source:'deterministic'`）；`severity/negotiationTier` 取生效规则；`proposedText/fallbackTexts` **只取规则 revisions 槽位**（B16）；`needsConfirm = severity==='low'`（确定性 anchor 不降级）；`legalConfirmDefault = negotiationTier==='legal_confirm'`；`rationale` = 规则问题/条件 + 抽取值；`evidence` 至少 `contract` + `rule`；`legalBasisRefs` 只能由 3.5 命中快照条目重建（entryId+checksum）。
6. **无 checker 的检查点**：不跑确定性逻辑，交给 LLM 分组审查；引擎不报错。
7. **不允许 LLM 改级**：引擎输出每个确定性发现的锁定 `(severity, negotiationTier)`；编排最终合并时后处理锁回（4.4/4.5）。

#### 4.3.4 文件级改动（W3，兼含 seed/法规库）

| 文件 | 动作 | 说明 |
|---|---|---|
| `apps/desktop/shared/contract-review/engine/types.ts` | 新增 | EngineSnapshot/检查输入输出类型 |
| `apps/desktop/shared/contract-review/engine/clause-split.ts` | 新增 | 条款切分 |
| `apps/desktop/shared/contract-review/engine/contract-type.ts` | 新增 | B12 合同类型确定性识别/闭集/置信度/回退 |
| `apps/desktop/shared/contract-review/preflight/**` | 新增 | R3 `runPreflight`（合同类型 + myRole 识别 + checklistPreview；用 configSummary company/role） |
| `apps/desktop/shared/contract-review/seed/schema.ts`、`seed/adapter.ts` | 新增 | N4 内部 seed schema/加载归一化（不直接用 wire 字段名） |
| `apps/desktop/shared/contract-review/engine/extract-elements.ts` | 新增 | 要素抽取（含我方立场识别） |
| `apps/desktop/shared/contract-review/engine/checks/*.ts` | 新增 | 各 checker 纯函数 + registry（含模板检查 `template/check.ts`，见 4.11） |
| `apps/desktop/shared/contract-review/engine/evaluate.ts` | 新增 | `evaluateContract` 入口与 findings 组装 |
| `apps/desktop/shared/contract-review/rules/schema.ts`、`categories.ts`、`resolve.ts` | 新增 | 内部规则 schema、分类显示名、seed 加载、文本指纹匹配继承、完整清单解析 |
| `apps/desktop/shared/contract-review/seed/general-rules.json` | 新增（内容 worker 填） | 内置 seed（3.4.2）；id 与平台种子冻结同步 |
| `apps/desktop/shared/contract-review/law/snapshot.ts`、`lookup.ts`、`validate-citations.ts` | 新增 | 快照 schema/checksum 校验/本地检索/entryId+checksum 引用校验（B4） |
| `apps/desktop/shared/contract-review/law/library.json`、`library.checksum` | 新增（内容/法务填库） | 离线同版快照（与平台 id/version/checksum 一致） |
| `apps/desktop/electron/main/contract-review/law-library-client.ts` | 新增（**W3 唯一 owner**，N6） | 快照端点拉取/ETag 缓存/checksum 校验/401·112·403·404·5xx 错误语义/同版回退；W1 不实现该文件 |
| `apps/desktop/test/contract-engine.test.ts`、`contract-rules.test.ts`、`contract-law.test.ts`、`contract-seed-sync.test.ts`、`contract-preflight.test.ts` | 新增 | 含 6.2 陷阱、B10/B11/B12/R3 及法规校验和/模板用例；seed 同步断言 `platform-seed-ids.json` fixture |

### 4.4 审查编排（合同专用编排器）

#### 4.4.1 选型：合同专用编排器（不改通用 LinearRunner）

现状：`LinearRunner` 顺序 await、无 map/并发/条件（`packages/agent-host/src/workflow/linear.ts:3-31`；`WorkflowDef.engine` 只有 `'linear'`，`types.ts:12`）；`sendPrompt` 单步 300s 超时（`workflow.ts:354`）；步骤输出完整写会话 JSONL（`workflow.ts:890-896`）且无裁剪（feasibility §4）。

**决定**：新增合同专用编排器 `apps/desktop/electron/main/contract-review/orchestrator.ts`，不把 map/分组/预算塞进 `LinearRunner`。理由：① 其它智能体零行为变化；② 合同审核需要分组 map-reduce、预算、取消/断点、逐组持久化；③ 编排依赖 Main 的配置快照/文档结构/法规快照/知识检索/结果存储。

接入（含 B7 修复）：
- `packages/agent-host/src/workflow/types.ts`：`WorkflowDef` 放宽为 `{ version: 1 | 2; engine: 'linear' | 'contract-review'; steps?: WorkflowStep[]; phases?: string[] }`（`linear.ts` 对 `steps ?? []` 防御）。
- `apps/desktop/agents/contract-review/agent/workflow.yaml` 改为：`version: 2`、`engine: contract-review`、`phases: [prepare, parse, deterministic, retrieve, review, verify, finalize]`。旧 `version:1/engine:linear` 仍支持，其它智能体不变；旧合同会话只回放 JSONL，不重跑旧 workflow。
- `apps/desktop/electron/main/workflow.ts` **必须同步修复 B7 的 3 个入口**：① `workflowRuntimeTools(agentTools, def)`（现状 `workflow.ts:530-531` 对 `def.steps.filter`）—— `def.engine==='contract-review'` 时返回 `[]`（合同编排器的模型不直接调 `document.read/knowledge.search/report.export` 工具，防止错传/崩溃），并对其它 engine 用 `def.steps ?? []`；② `resolveWorkflowTemplates`（`:535-538` 对 `def.steps.map`）用 `def.steps ?? []`，无 steps 的 v2 def 直接返回；③ `runWorkflow`（`:575-576`）在路由 engine 前先调用修复后的 `workflowRuntimeTools`。`runWorkflowLoop` 在 `def.engine==='contract-review'` 分支调 `runContractOrchestrator`（传 binding/admission/assertOwner、`sendPrompt`、journal、预生成 `reviewId`）；其余走原 `LinearRunner`。
- **启动时序（B15/B13/R3/R4）**：
  - **新审核**：`contractStartReview` 载荷固定为 `{ sessionId, documentPath, input: { contractType?, myRole?, businessLines?, templateId? } }`（`reviewId?/resume?` 仅用于 resume 分支，见下）；校验 session/文档访问/input → Main 生成 `reviewId` → `ensureFresh({forceAcl:true})` → `pinForReview(reviewId)` 原子写快照（含确认 input）→ 创建/绑定 workflow session（记录 userKey/reviewId）→ 调编排器 prepare（传 `reviewId` 与确认 `input`；按确认值 `resolveEffectiveRules` 重装规则，不重生 reviewId；`input.contractType` 用户改过时 result `contractTypeSource='user'`）。
  - **resume（R4，单一路径）**：仅当 `resume:true` + `reviewId` 时走；只校验 reviewId 格式/session/user/owner → 读既有 `config-snapshot.json`（缺失/损坏 → 人类可读错误，**不新建、不重 pin**）→ **不调 `ensureFresh(forceAcl)`、不调 `pinForReview`、不生成新 reviewId** → 用原 reviewId/原快照/configVersion/seedVersion/law checksum 续跑编排器（跳过已完成 phases，读 `partial/groups`）；不并存第二个 `contractResume` 语义（不注册 `sparkii:contractResume`）。
- 不新增通用 `WorkflowRunner` 插件注册表（P0 避免过度设计）；新增单测 `test/contract-workflow-routing.test.ts`：无 `steps` 的 v2 def 过 `runWorkflow` 路由不抛错、contract-review runtime tools = `[]`。

#### 4.4.2 分组、并发、重试、超时、取消

- **分组**：`groupRules(effectiveRules, input)` 按契约 `category` 聚合（11 类 + 专项）；每组规则数上限 `MAX_RULES_PER_GROUP=8`（超出再拆）；组序稳定（分类常量顺序 + ruleId）。规则内的 `checkpoints: string[]` 整组给 LLM；带 checker 的检查点先给确定性发现。
- **并发上限**：
  - 企业知识检索/IO 并发上限 4；本地法规检索并发/同步上限 4。
  - **LLM 分组审查并发 = 1**：单 Pi 会话在同一 `slot.client` 上一次只处理一个 prompt（`sendPrompt` 绑定单 client，`workflow.ts:308-417`）；为单次审核额外开多 Pi 会话会占进程池槽位（默认 `maxAgents=4`）并破坏任务/审批归属，P0 不做。串行 + 每组进度落盘。
- **重试**：每组最多 2 次尝试（首次 + 1 次重试）针对：输出非 JSON/不符合 group 输出 schema/缺字段；退避 800ms；超时/取消/绑定丢失/权限失效不重试。单组最终失败 → `failedGroups++`，继续其余组；有任一组成功或确定性发现则 `status:'partial'`，否则 `failed`（UI 可重试/重新审核）。
- **单步超时**：复用 `sendPrompt` 现有 300s 硬超时（`workflow.ts:354`）；编排器外层每组 330s 保护，超时即取消等待并记该组失败；文档解析/OCR 沿用 `document.read` 超时；知识检索单请求用 SparkiiRagClient 现有超时，整组检索 20s 上限。
- **取消**：`ContractRunRegistry`（按 sessionId）+ 新 IPC `sparkii:contractCancelReview` 设取消标记并复用 `sparkii:abortChat` 的 `client.send({type:'abort'})`（`ipc.ts:3775-3806`）；编排器在每个 await 边界检查 `signal.aborted` + `assertOwned()`；取消后 `progress.json` 标 `cancelled`，已完成组/确定性结果保留，UI 提供「继续审核」。窗口关闭/会话释放沿用 binding lease + admission token 校验（`workflow.ts:846-927`），失配立即停止不写错误结果。

#### 4.4.3 上下文预算控制（每步不重复吞全文）

- 原则：LLM 从不同时接收整份合同全文 + 全部规则；只接收「本组相关条款片段 + 规则精简视图 + 检索证据 + 本组确定性发现」；全文/完整 structure 只在 Main。
- `buildGroupInput(group, structure, engine, lawHits, knowledgeChunks)`：
  1. 选条款片段：按组分类/规则关键词/合同类型匹配 clauses/blocks（上下文 ±1 段）；无命中时给合同首部（主体/金额/期限）+ 相关条款标题摘要。
  2. 规则精简视图：`ruleId/title/category/severity/negotiationTier/checkpoints/default_tier/revisions` 与 legal refs（不传无关字段/调试信息）。
  3. 证据：`lawHits` 每条片段封顶 400 字符；`knowledgeChunks` 每组最多 5 条、每条 `quote` 封顶 600 字符（保留 `documentName/datasetId/chunkId/refId`）。
  4. 预算：单次输入总字符上限 `MAX_GROUP_INPUT_CHARS=24000`（约 8–10k tokens，给输出留余量）。超预算裁剪：knowledge chunks 5→3→1，再按规则命中度降权条款片段，仍超则拆成两个子组顺序调用；**禁止静默截断规则或条款中段**。
  5. 输出 schema（B16）：每项必须含 `ruleId/checkpointRef（由输入对应的稳定 checkpointId 或索引）/quote/rationale/knowledgeRefIds?/lawRefIds?/confidence`；**`proposedText` 仅当规则建议槽为空时允许输出**（可选字段；模型不得覆盖规则 revision 槽）；模型只输出本组规则内项（未知 ruleId 丢弃并计数）；模型不回写 severity/tier。
- 确定性发现输入：以精简形式（ruleId/quote/severity/tier/要素值）给 LLM，要求只补 rationale/证据、不回改级/档、不覆盖 proposedText；模型漏掉确定性项不影响最终合并（最终以引擎发现为基底）。

#### 4.4.4 进度持久化、断点、跨页保持

- `progress.json`：
```ts
type ContractProgress = {
  reviewId: string; sessionId: string; runId: string;
  status: 'running' | 'completed' | 'partial' | 'failed' | 'cancelled';
  phase: 'prepare'|'parse'|'deterministic'|'retrieve'|'review'|'verify'|'finalize';
  stages: Array<{ id: 'parse'|'checklist'|'verify'|'suggest'; label: string; state: 'pending'|'active'|'done'|'failed' }>;
  groups: Array<{ id: string; title: string; state: 'pending'|'running'|'done'|'failed'; attempts: number; error?: string }>;
  startedAt: string; updatedAt: string; error?: { code: string; message: string };
};
```
- 写入时机：phase 切换、每 group 开始/完成/失败、取消/完成；临时文件+rename 原子写 `<users/<userKey>>/reviews/<reviewId>/progress.json`，并追加 session 自定义轻量条目 `contract_progress`（供事件流/历史）。
- UI 四阶段映射：`parse`→「解析」；`checklist`（deterministic+retrieve）→「对照清单」；`verify`（review+verify）→「核对原文」；`suggest`（finalize）→「生成建议」（mockup 05/14）。
- 跨页保持：离开再回来通过 `contractGetReview(reviewId)`/事件 + session 条目读取最新 progress；工作台常驻进度条与左栏状态点读同一状态（mockup 14）；不依赖页面级内存。
- 断点续跑（R4）：打开 review `progress.json` 为 `running` 但 Main 无该 run 记录（重启/崩溃/回收）或 `cancelled` → UI 显示「上次审核未完成/已取消」+「继续审核」；**唯一 resume 路径**：`contractStartReview({ sessionId, resume:true, reviewId, documentPath? })`（无 `contractResume` 通道）；只校验 reviewId 格式/session/user/owner → 读既有 `config-snapshot.json`（缺失/损坏报错不新建）→ **不调 ensureFresh(forceAcl)、不重 pin、不新建 reviewId** → 以原快照/configVersion/seedVersion/law checksum 续跑，跳过已完成 phases（parse/deterministic 已有快照，已完成 groups 读 `partial/groups/<groupId>.json`）；原文档缺失/内容 sha 不一致 → 不允许续跑，提示重新审核。
- 部分结果：每完成一组写 `partial/groups/<groupId>.json`（原始输出 + 校验后 drafts）；最终 `result.json` 原子写成功后才置 completed/partial。

#### 4.4.5 Skill 调用与模型路由

- 新 skill：`apps/desktop/agents/contract-review/agent/skills/contract_review_group/SKILL.md`；旧 skills 文件保留（兼容旧会话/签名包/旧测试，不删），新链路不使用旧 `contract_risk_review`/`contract_report`。
- `agent/prompts/system.md` 更新：按输入规则/条款片段审查，严格输出 JSON，引用只用输入提供的法规/知识条目，不改级，不调用外部工具。
- 调用：`ctx.sendPrompt(skillPrompt('/skill:contract_review_group', groupInput), 'extract')`（复用 `skillPrompt` `/skill:<name> <JSON>` 约定，`linear.ts:33-39`；`workflow.ts:308-417`）。
- 模型路由（产品决定，**不再列为 owner 拍板项**）：沿用 `setSessionModel`/`resolveSessionModel`/`selectModel`（会话覆盖 > `settings.routes[task]` > `settings.routes.default` > `defaultModel`，survey §3）：分组审查 task=`extract`；摘要计数/要素表/意见书均由确定性生成（不强制 LLM）。已知现状：manifest `modelRouting` 未被工作流选模型使用（feasibility §5），P0 不接入该机制；若未来要求按智能体路由另立平台任务。

#### 4.4.6 文件级改动（W4 编排部分）

| 文件 | 动作 | 说明 |
|---|---|---|
| `packages/agent-host/src/workflow/types.ts` | 修改 | `WorkflowDef` 支持 `engine:'contract-review'`、`steps?`、`phases?` |
| `packages/agent-host/src/workflow/linear.ts` | 修改（小） | `def.steps ?? []` 防御 |
| `apps/desktop/agents/contract-review/agent/workflow.yaml` | 修改 | `version:2 / engine: contract-review` |
| `apps/desktop/agents/contract-review/agent/skills/contract_review_group/SKILL.md` | 新增 | 分组审查提示词（引用纪律/输出 schema/不改级） |
| `apps/desktop/agents/contract-review/agent/prompts/system.md` | 修改 | 新职责与禁令 |
| `apps/desktop/agents/contract-review/manifest.yaml` | 修改（小） | `version` 递增；`knowledge.backend` 保持 `bm25`（见 4.8 说明） |
| `apps/desktop/electron/main/workflow.ts` | 修改 | **B7**：`workflowRuntimeTools`/`resolveWorkflowTemplates` 对 `steps ?? []` 防御；contract-review engine 的 runtime tools 返回 `[]`；`runWorkflow` 路由前调用；`runWorkflowLoop` 按 engine 路由 |
| `apps/desktop/electron/main/contract-review/orchestrator.ts`、`progress.ts`、`run-registry.ts` | 新增 | 编排/进度/断点/取消（接收预生成 reviewId 与 pin 快照） |
| `apps/desktop/shared/contract-review/result/schema.ts`、`parse.ts` | 新增 | v2 校验/旧结果兼容 |
| `apps/desktop/test/contract-orchestrator.test.ts`、`contract-result-schema.test.ts`、`contract-workflow-routing.test.ts` | 新增 | 见 6 节（含无 steps v2 路由、B13/B15/B16 用例） |

### 4.5 证据回查与定位

#### 4.5.1 回查流水线（`shared/contract-review/evidence/recheck.ts`，纯函数）

对每个候选 `ReviewItem`（确定性 + LLM）：

1. **合同 quote 定位**：
   - `normalizeForMatch(text)`：统一空白（PDF 断行/多空格→单空格）、去零宽字符；保留中英文标点；同时建归一化串→原文索引映射数组。
   - 用归一化 quote 在 `DocumentStructure.text` 查找：
     - 唯一命中 → `anchor` 校正为真实 `charStart/charEnd` + 回填 `page/paragraph/clauseNo`，`verified=true, confidence='exact'`；
     - 多处命中 → 若模型给出 `clauseNo/page` 且提示范围唯一命中则采用；否则取首次命中但 `verified=false, confidence='exact', ambiguous=true` 并强制 `needsConfirm=true`、`escalation.required=true, reason='原文多处匹配，需人工确认'`（**不置 needsLegal**）；
     - 未命中 → 去掉首尾标点/空白重试；仍未命中 → 模糊匹配（归一化后相似度≥0.9 且唯一）→ 接受但 `verified=false, confidence='fuzzy'`，强制 `needsConfirm=true`、`escalation.required=true, reason='原文定位为近似匹配，需人工确认'`（**不置 needsLegal**）；
     - 仍失败：LLM 项**丢弃**（`diagnostics.droppedUnverified++`）；确定性项异常则丢弃并记错误（不应发生，测试覆盖）。
   - 保留项：`evidence` 补/规范至少一条 `{kind:'contract',quote,anchor}`；`anchor` 以回查为准，不采信模型 offset/page。
2. **规则证据**：按 `ruleId` 在 `EffectiveRuleSet` 回查，存在则写入 `{kind:'rule',ruleId,checkPointId,title}`；不存在 → LLM 项不属于本次清单，丢弃。
3. **法条证据/引用（B4）**：按 3.5.2 校验：只接受本次命中 `LawHit[]` 的 entryId；按 entryId 回查已验证快照条目并校验 `entry.checksum === hit.checksum === ref.checksum`、version 一致、quote 是 entry.text 子串；用条目字段重写 `{entryId,checksum,lawName,articleNo,version,quote}`；未命中/校验和不符/未命中集合全丢弃；`legalBasisStatus` 重算。
4. **知识证据**：模型只能引用本次检索结果 `knowledgeRefIds`；按 id 回查 `KnowledgeChunk[]`，用检索返回的 `documentName/documentId/datasetId/chunkId/quote` 重写（不采信模型自写文档名/片段）；找不到 id 的引用丢弃；无任何有效 evidence 且非确定性 → 丢弃。
5. **去重与合并**：
   - 以 `(ruleId, checkPointId, 规范化 quote)` 去重；同位置/同规则保留证据更全、source 优先级 `deterministic > deterministic+llm > llm`；确定性发现永不因 LLM 省略而丢失。
   - 与确定性发现同规则同 anchor 的 LLM 项合并为 `deterministic+llm`，保留确定性级/档/`proposedText`，仅补 LLM rationale/校验后证据（**合并不改 proposedText、不改级/档**；仅当规则建议槽为空时才可采用 LLM 最小改动文本，见 #6）；LLM 改级/改档被锁回，记 `gradeOverridden`。
   - 确定性锁：每个存在 checker/确定性发现的 ruleId，最终项 `severity/negotiationTier` 强制 = 引擎锁值。
6. **改法权威与回退（B16）**：`proposedText` **始终以规则建议槽为权威**（`revisions[slot(default_tier)]`；`legal_confirm→revisions.a`）；**LLM 输出的 `proposedText` 不得覆盖规则槽位**；仅当规则建议槽为空/缺失时，才采用 LLM 最小改动文本（非空且长度 ≤ quote 长度×3，否则拒绝）；仍无则 `proposedText=''` 且 UI 提示「无自动改法，请人工补充」。`fallbackTexts` 只由规则 `revisions` 其余槽位生成（去重）。
7. **summary 重建（B9）**：按最终 items 计算 `total/mustFix/negotiate/lowConfirm/needsLegal/byCategory`：`mustFix=high`、`negotiate=medium`、`lowConfirm=low`（需人工确认）、`needsLegal=legalConfirmDefault`（legal_confirm）；anchors 降级只影响 `needsConfirm/escalation.required`，不入 `needsLegal`。

#### 4.5.2 文件级改动（W4 证据部分）

| 文件 | 动作 | 说明 |
|---|---|---|
| `apps/desktop/shared/contract-review/evidence/normalize.ts` | 新增 | 文本规范化与 offset 映射 |
| `apps/desktop/shared/contract-review/evidence/recheck.ts` | 新增 | quote 回查、证据回源、去重、锁级、改法回退 |
| `apps/desktop/test/contract-evidence.test.ts` | 新增 | 命中/多处/模糊/无锚丢弃/证据保留/去重/锁级 |

### 4.6 改法与谈判档位（复核状态与持久化）

#### 4.6.1 三档口径与动作（B9/B16；文案产品决定）

- 档位按契约：`tiers=[must_hold, priority, concede]` ↔ `revisions.{a,b,c}`；`default_tier` 可为 `legal_confirm`（需法务确认，建议改法取 revisions.a）。**三档中文文案已产品确认**：`must_hold=必须坚持`、`priority=重点争取`、`concede=可让步`、`legal_confirm=需法务确认`；`severity` 独立：`high=必改`、`medium=建议争取`、`low=需确认`（需人工确认，**不是**需法务）。
- **两个独立口径（B9）**：
  - `needsConfirm`（需人工确认）：`severity==='low'` 或 anchor 降级（模糊/多匹配/未验证）→ UI 显示「需确认」徽标/可筛选；`escalation.required` 等同它。
  - `needsLegal`（需法务确认）：**默认只由 `default_tier==='legal_confirm'`（`item.legalConfirmDefault`）初始化**，用户可手动标记/撤销；`low`/anchor 降级**不得**自动置 needsLegal；不混入 a/b/c 槽位；仅本机标记 + 随审查意见书导出给法务，不创建平台待办/通知。
- `proposedText`：权威取规则建议槽（见 3.3.1/4.5.1 B16）；用户编辑只存 `decisions.json.finalText`，不覆盖 `result.json`。
- 「用让步版」：固定取规则 `revisions.c`（concede）；若与建议改法文本相同或不存在则不显示/禁用并说明。其余档位文本仅展示（`fallbackTexts`）。

#### 4.6.2 决策模型（`shared/contract-review/decisions.ts`）

```ts
export interface ReviewDecision {
  reviewPointId: string;
  status: 'pending' | 'accepted' | 'ignored';
  chosenTier: NegotiationTier;
  finalText: string;
  edited: boolean;
  needsLegal: boolean;
  note?: string;
  updatedAt: string;
}
export interface ReviewDecisionsFile {
  schemaVersion: 1;
  reviewId: string;
  decisions: Record<string, ReviewDecision>;
  updatedAt: string;
  digest: string; // 规范化 JSON 的 sha256，用于导出快照一致性
}
```

动作语义（IPC `sparkii:contractSaveDecision`，Main upsert + 原子写 `decisions.json` + session 自定义条目 `contract_decision`）：
- `accept`：`status='accepted'`，保留当前 `chosenTier/finalText`（未改过则用 item 默认）；
- `use_fallback`：`status='accepted'`，`chosenTier='concede'`，`finalText=item.fallbackTexts` 中 concede 文本，`edited=false`；无让步版/与建议相同则 IPC 拒绝并返回人类可读原因；
- `ignore`：`status='ignored'`（`needsLegal` 不变，用户可另行切换）；
- `needs_legal`：显式传布尔 set（幂等，避免连点翻转）；
- `edit_text`：保存 `finalText`、`edited=true`；`status==='accepted'` 且 finalText 空 → 拒绝并返回「采纳内容不能为空」；
- `reset`：恢复默认（status pending、默认档/文本、needsLegal 按 item 初始化）。
- 幂等/连点：Main 按 `reviewPointId` upsert，重复相同内容不追加事件；renderer 按钮 IPC 进行中禁用；不重复写。
- 默认值初始化（B9）：首次读取 review 生成 decisions 时 `needsLegal = item.legalConfirmDefault`（**仅** `default_tier==='legal_confirm'`；不得因 `severity==='low'`、anchor 模糊/多匹配、`escalation.required` 置位）；用户切换后以 decisions 为准并可撤销；`needsConfirm` 由 item 派生不入 decisions；UI 07 筛选/意见书需法务专组/修订版需法务批注 = `decisions.needsLegal===true`；结论卡 `needsLegal` 计数同步按 decisions 重算。
- 历史兼容：旧会话 `risk_confirmed`/`risk_ignored`/`risk_escalated`（`surface/index.tsx:82-103`）映射到 legacy 视图；重新审核产生新 reviewId，旧决策不迁移（不同清单/版本），UI 明确提示。
- UI 计数/筛选按 `items + decisions` 实时重算。

#### 4.6.3 文件级改动（W4 决策部分）

| 文件 | 动作 | 说明 |
|---|---|---|
| `apps/desktop/shared/contract-review/decisions.ts` | 新增 | ReviewDecision 类型/默认值/重算/合法性 |
| `apps/desktop/electron/main/contract-review/review-store.ts` | 新增 | 审核记录/结果/决策/导出记录读写（原子写/损坏处理） |
| `apps/desktop/test/contract-decisions.test.ts` | 新增 | 动作语义、需法务覆盖、连点幂等、空文本拒绝 |

### 4.7 导出与审批门

#### 4.7.1 产物与结构

三种产物均由 **Main** 用 `docx@9.7.1` 生成（不抓预览 DOM；旧 `report-docx.ts` 仅保留给 legacy 会话导出）：

1. **审查意见书（默认）** `kind='opinion'`：
   - 抬头：标题、审查日期、合同文件名/类型/我方身份、配置来源与版本（`企业配置 vN` 或 `通用内置清单`）、`seedVersion`（N9）、发布人/时间（若有）、法规库版本与 snapshot 来源、业务线/模板元数据（仅 ok 且可用时）。**模板标注（B6=A）**：模板可用且检查已执行时，标注模板名称/版本 + 模板检查结论摘要（用不用当前模板、锁定 x 通过/y 改动、可填缺 z）；`template_access=forbidden/missing` 标注「模板不可用，已退回基础清单审查（未执行模板检查）」并可附非敏感计数「锁定条款 x / 可填字段 y」（**不写模板名/版本/通过/已用最新模板**）；`comparison_enabled=false` 标「模板检查未启用」；无模板/跳过标注「未配置模板/未启用模板检查（已跳过）」。
   - 摘要：发现总数/必改(high)/建议争取(medium)/需确认(low)/需法务确认(needsLegal)，生成时计数 + 复核后状态标注。
   - 合同要素表（`elements`）。
   - 发现列表：按必改→建议争取→需确认分组；每项：编号、级别、谈判档位（中文：必须坚持/重点争取/可让步/需法务确认）、标题与规则点、原文引用（条款/页/quote）、为什么、建议改法（采纳/编辑/让步用 `finalText` 并标档位）、依据（公司规则；法条 `《法名》第X条（vYYYY.MM）` + 片段；知识文档名+片段；无法条时精确写「未在法规库找到对应依据」）、`needsConfirm` 徽标、状态与备注。
   - 「需法务确认事项」专组（B9）：**只包含 `decisions.needsLegal===true` 的项**（默认仅 `default_tier==='legal_confirm'` 或用户手动标记）+ `role.escalation_targets` 升级对象（声明「随审查意见书导出给法务；本期不做平台待办或通知」）；**`severity==='low'`、anchor 模糊/多匹配、`escalation.required` 不得因它们进入此专组**（它们只在发现列表里以「需确认」徽标展示）。
   - 已忽略项：附录列「已忽略项（不要求修改）」；不把 ignored 当已采纳。
   - 法规依据附录：去重后的法条列表（entryId/法名+条号+version+checksum+原文片段）与快照版本/来源声明；无引用则写「未在法规库找到对应依据」。
   - 内容全部来自持久化 `result.json` + `decisions.json` + 配置快照，**不调用 LLM 生成报告正文**。
2. **修订版 docx** `kind='revised'`（生成式，不是原合同就地 redline）：
   - 由 `DocumentStructure.blocks` + `DocumentTable` 重建标准排版新文档（标题/段落/**表格 colspan/rowspan 与单元格文本**；不保留原字体/版式/页眉页脚/脚注；生成式 P0 口径）；**B8**：表格必须按 `DocumentTable.rows/cells` 重建，不得拍平成段落；清洁版与修订版共用同一表格模型（测试断言行/列数、cell 文本一致）。
   - 仅对 `decisions.status==='accepted'` 的项应用修改：在 quote 位置输出 `DeletedTextRun`（旧 quote）+ `InsertedTextRun`（`finalText`，权威来源 decisions.finalText，默认=规则建议槽或让步槽）；真实 Word 修订（`features.trackRevisions:true`）；表格内修订映射到对应 cell。
   - 批注：对已采纳修改项与 **`decisions.needsLegal===true`** 项插入 `CommentRangeStart/End` + `CommentReference`（`Comment`/`Comments` API → `word/comments.xml`），批注 = 级别/档位/为什么/依据摘要（无裸 JSON）；ignored 不加修订/批注；low/需确认项若被采纳则可作为已采纳修改项有批注，但**不因 low 自动加需法务批注**（B9 否定断言）。
   - 未能回查定位的已采纳项：不应用修订以免错位；文末附录「未自动应用的建议」+ 导出结果警告（面板常驻提示）。
   - docx@9.7.1 API 若无法完整产出 `comments.xml`，最小回退：`docx` 生成主体后，用 `jszip`（提升 `jszip@3.10.1` 为直接依赖）注入/补丁 `word/comments.xml`、`[Content_Types].xml`、`word/_rels/document.xml.rels` 与 `w:ins/w:del`；测试仍以 XML 断言为准。
3. **清洁版 docx** `kind='clean'`：
   - 与修订版同一 `EditableDocModel`，渲染时直接应用全部 accepted 修改（`finalText` 内联）、不加修订标记、不加批注；**正文必须等于修订版接受全部修改后的正文**（同一 replacement 算法；测试断言）。

#### 4.7.2 审批门、失败重试与路径安全

- **走现有审批门**：保持 `security/approval.yaml:1-3` 的 `report.export` 必审批、`highRiskDoubleConfirm:true`、`timeoutMs:300000`、默认 `Ask` 不变。
- 流程（N7）：
  1. Renderer 导出面板提交 `{sessionId, reviewId, kind, fileName}`（**不传**内容/路径）；按钮 busy 时禁用；Main 校验 reviewId 格式/归属（B13）。
  2. Main `contractExport`：读 `result.json` + `decisions.json`（冻结 decisions digest）→ 构造导出模型 → 生成 docx `Buffer` → 校验文件名/路径（见下）→ 构造提案。**审批提案签名按现状**：`connectorWriteProposal('report.export', args, { requestId, risk:'write', presentation:{ summary, details } })`（`packages/agent-host/src/write-tool-presentation.ts:32-46`）；现状该函数对 `report.export` 只看 `title`/`sections[].heading`（`:13-21`），**W5 必须扩展 `write-tool-presentation.ts`**：当 `args.contractReview` 存在时用 `presentation.summary/details` 或结构化人话摘要（合同名/产物类型/文件名/发现计数）生成 summary/preview，且不展示 base64/JSON；断言 base64 不进 summary/preview/审计摘要。
  3. 审批 UI（APP 内模态）显示摘要/预览；批准后由现有 `decideApproval`（`ipc.ts:4790-4970`）经 capabilityGateway/executor 调 `report.export` 写文件（`packages/connectors/src/report/index.ts:58-85`）；拒绝/过期/执行失败返回结构化结果。
  4. 成功后写 `<users/<userKey>>/reviews/<reviewId>/export-log.json`（`kind/fileName/targetPath/proposalId/approvedAt/size/sha256/resultDigest/decisionsDigest/status`）并追加 session 自定义条目；失败写失败记录（不写半成品文件）。
- **文件名/路径安全（N6）**：
  - `shared/contract-review/export/filename.ts` 新增独立 **`validateExportFileName(raw)`**（先于 sanitize）：拒绝空、`/ \ : * ? " < > |`、`..`、`.`/`..`、控制字符、Windows 保留名（CON/PRN/AUX/NUL/COM1-9/LPT1-9）、尾随点/空格、无/错扩展名、超长（>120 字符）；**不“清洗后放行”非法输入**（`sanitizeFileName` 现状会把 `../evil`→`evil`、`CON`→`_CON`、`a/b`→`b`，`shared/safe-filename.ts:23-37`，因此**只允许用于生成默认建议名**，不得用作输入校验）。合法后强制 `.docx`；非法 → IPC 返回人类可读错误，不进入审批。
  - 目标目录（**产品已定**）：当前会话工作区 `output/contract-review/`（Main 基于 session workspace 解析，不信任 renderer 绝对路径）；文件名输入走 APP 内 `validateExportFileName`；无原生保存对话框/不任选外部目录。用 `workspace-file-service` fence（`admit` + `verifyTarget`）校验 target 在 canonical workspace 内且非重解析点/链接；不在范围 → 拒绝。
  - 旧 legacy 导出路径不变。T3 spike 仅作可选增强核对（审核后是否允许切工作区；若支持也不新增“改存位置”承诺，仅文档记录）；固定目录口径不受其影响，不变更产品决定。
- **失败态**：审批拒绝/超时（300s 自动拒绝）/过期/写失败/路径校验失败 → 导出面板内常驻错误块（人话 + 轻微原因，不显示 stack/JSON）、手动关闭 ×、「重试」与固定目录说明（「导出到当前工作区 output/contract-review/」；不承诺免重审）；文案「重试（如审批已过期，会再次提示）」；状态栏/错误中心同步；不自动消失。
- **连点防重**：面板提交态 busy 禁用；Main 对同一 reviewId+kind 存在 pending proposal 时复用/拒绝重复提交（不产生两个待审批提案）。
- **导出记录**：`export-log.json` 追加每次尝试（成功/拒绝/失败），事件流写 session 自定义 `contract_export`；历史会话可查上次导出。

#### 4.7.3 文件级改动（W5）

| 文件 | 动作 | 说明 |
|---|---|---|
| `apps/desktop/electron/main/contract-review/export-docx.ts` | 新增 | 三种产物生成（opinion/revised/clean），表格按 DocumentTable 重建、修订 run/comment/XML fallback |
| `apps/desktop/electron/main/contract-review/export-service.ts` | 新增 | 导出模型构建/路径围栏/文件名校验/提案创建/结果记录 |
| `apps/desktop/shared/contract-review/export/model.ts`、`filename.ts` | 新增 | EditableDocModel、`validateExportFileName`（拒绝式校验）+ 默认建议名 sanitize、replace 区间工具 |
| `packages/agent-host/src/write-tool-presentation.ts` | 修改（N7） | 支持 `report.export` 合同导出的人话 summary/preview（不回显 base64/JSON） |
| `packages/connectors/src/report/index.ts` | 修改（小） | 保留 `content` base64 写入路径；写文件错误映射稳定；原子写 temp+rename |
| `apps/desktop/electron/main/contract-review/contract-ipc.ts` | 修改 | Append `sparkii:contractExport` IPC（含 reviewId 校验 B13） |
| `apps/desktop/package.json` | 修改 | 若需 fallback 则显式声明 `jszip@3.10.1` 直接依赖 |
| `apps/desktop/test/contract-export-docx.test.ts`、`contract-export-approval.test.ts`、`contract-export-filename.test.ts`、`write-tool-presentation.test.ts` | 新增/扩展 | zip XML 断言、表格等式、清洁版等式、拒绝式文件名/路径、审批失败重试、base64 不入摘要/审计 |

### 4.8 企业知识检索（SparkiiRAG；**纳入 P0**）

#### 4.8.1 是否进 P0 的决定与边界

- **纳入 P0（假设，W0 前由 owner 确认数据边界——7.2 #1）**。理由：平台配置已含 `knowledge.dataset_ids/datasets/missing_dataset_count/top_k/similarity_threshold`，产品口径要求「知识」依据与文档名+片段、ACL 缺失提示，且平台 6 个生产库可直接联调。
- 边界与隐私：只发送查询片段（规则标题/checkpoints/条款节选 ≤400 字符）到平台 retrieval，**不上传整份合同**；知识库文档与检索结果均只经平台票访问（ACL 实时过滤）。若 owner 确认合同片段不得离开桌面：回退 local-only——跳过企业知识检索，结果页/设置显示「企业知识未启用」，知识依据为空（`degradedReason='not_configured'` 或新增 `'disabled_by_policy'`）；其它硬门槛不变；代码保留开关（`knowledge.enabled` 策略）以便切换。

#### 4.8.2 manifest / wiring 决策（为何不把 `knowledge.backend` 改为 `sparkiirag`）

- 现有 `manifest.yaml` `knowledge: {enabled:true, picker:hidden, backend: bm25}`（`agents/contract-review/manifest.yaml:8-11`）。可行性报告指出通用 `knowledge.search` 是单 backend 二选一（`electron/main/rag-search.ts:108-180`；`workflow.ts:447-488`），且改 `backend: sparkiirag` 会触发会话前知识库探活（`assertKnowledgeReady`，`ipc.ts:2536-2558`）与单默认库绑定语义（`rag-settings.ts:5-14`），无法满足「配置 `dataset_ids` + 离线回退 + 企业知识可降级不阻断」。
- **P0 决定**：不改 manifest `knowledge.backend`（保持 `bm25`，仅兼容 legacy）；新增专用主进程检索模块 `apps/desktop/electron/main/contract-review/knowledge-retrieve.ts`，由合同编排器直接调用，不向模型暴露任何 `dataset_id`/工具，也不走 `knowledge.search` 工具。wiring：
  - 平台托管模式：`resolveKnowledgeConnection({ backend:'sparkiirag', managedByPlatform: platform.managedByPlatform(), knowledgeConnection: platform.knowledgeConnection(), ... })`（`knowledge-settings.ts:157-180`）拿同源 origin + `spk_` 票，构造 `SparkiiRagClient`（`packages/connectors/src/sparkiirag/client.ts`）或直接调用其 `retrieve`；**绝不使用本地旧 Key**（托管态无票 → 降级 `auth_required`，不报错阻断审核）。
  - 非托管/离线：企业配置仅来自平台登录（缓存为离线只读），无平台连接 → 不检索企业知识，`knowledgeStatus.degradedReason='offline'`；不使用本地 BM25 corpus 冒充企业知识。
  - `agent/tools.yaml` 无需新增工具；若后续需要显式能力清单，可在 `capabilities.ts` 注释声明内部依赖，不影响模型工具白名单。

#### 4.8.3 query 构造与召回适配

- **query 构造**：按规则组/规则点，每组最多 2 条 query：`query = [规则 title, checkpoints 合并 ≤200字, 合同类型, 本合同相关条款节选 ≤400字].join(' ')`；dedupe 相同 query；按组内并发上限 4 执行；不把整份合同当 query。
- **调用参数**：`datasetIds = pinnedConfig.knowledge.datasetIds`（已 ACL 过滤；**`[]` 不检索、绝不退化为全部库**）；`question=query`；`topK = clamp(top_k,1,20)`；`similarityThreshold = similarity_threshold`；`vectorSimilarityWeight` 沿用客户端默认 0.3（`client.ts:81-94`）。
- **召回适配**：`RetrievalResult.chunks` → `KnowledgeChunk {refId, chunkId:id, documentId, documentName, datasetId, quote: content 截断 ≤600 字符, score: similarity}`；按 `datasetId+documentId+contentHash` 去重；低于 threshold 再过滤；每组最多 5 条进 prompt。
- **引用回源**：模型只输出 `knowledgeRefIds[]`；后处理按 refId 回查 `KnowledgeChunk`，用检索返回的真实 `documentName/documentId/datasetId/chunkId/quote` 重写 evidence（见 4.5），不采信模型自写。
- **ACL / datasets / 空绑定（B5 + 冻结 6）**：
  - 设置/结果页库名**优先用响应 `knowledge.datasets:[{id,name,doc_count}]`**（顺序同 dataset_ids），不再依赖 bootstrap `tenant.knowledge_datasets`；`missingDatasetCount > 0` 只显示「部分知识库你无权访问（N 个）」（不显示 missing 名称/ID，因为 client 响应不返回）。
  - `datasetIds.length === 0 && missingDatasetCount === 0`（内部哨兵 `datasetIdsEmptySemantics==='none'`，非 wire 字段）→ `available=false`、`degradedReason='no_binding'`（企业未绑定知识库，提示「企业未绑定知识库」，不调 retrieval）。
  - `datasetIds.length === 0 && missingDatasetCount > 0` → `degradedReason='no_accessible_dataset'`（绑定的库全无权限/失效，提示无权访问数量，不调 retrieval）。
  - `datasetIds.length > 0` → 仅用这些 id 调 retrieval；`missingDatasetCount>0` 同时提示无权数量。
- **失败/离线降级**：
  - 401/112/403：不重试、不阻断审核；`degradedReason='auth_required'`（并按平台全局语义处理票/登录态）；
  - 5xx/网络/超时：单 query 重试 1 次；仍失败该组无知识证据，`retrieval_failed`；
  - 离线/无平台连接：`offline`；均不伪造知识引用；结果仍可完成（`status` 不因知识降级而 failed）。
- **测试**：mock retrieval 验证 query 不含全文、仅用 ACL 过滤后 dataset_ids、`datasets` 元数据透传、空绑定=no_binding、全无权限=no_accessible_dataset、引用重写、missing 仅计数、离线/5xx 降级不失败。

#### 4.8.4 文件级改动（W4 知识部分）

| 文件 | 动作 | 说明 |
|---|---|---|
| `apps/desktop/electron/main/contract-review/knowledge-retrieve.ts` | 新增 | 平台连接/query 构造/召回适配/降级/并发 |
| `apps/desktop/test/contract-knowledge-retrieve.test.ts` | 新增 | ACL/missing/query/降级/mock 引用 |

### 4.9 桌面 UI 落地（按 mockup desktop 15 屏）

#### 4.9.1 组件与状态组织

- 入口沿用：`src/platform/agent-surface-bindings.ts:5,12` 绑定 `contract-review → agents/contract-review/surface/index.tsx`；`ContractAgentSurface`（`surface/index.tsx:337`）重写为新工作台，保留导出 `ContractSurface` 兼容旧测试/旧入口。
- 组件拆分（W6，均在 `apps/desktop/agents/contract-review/surface/` 下）：
  - `index.tsx`：`ContractAgentSurface` 路由壳：根据 session/ review 状态渲染 `WorkbenchHome` / `ProgressView` / `ResultView` / `LegacyView` / `ReadonlySettings`；持有 `configState`（订阅 `contract-config` 事件 + `contractConfigState`）、`review`（`contractGetReview`）、`decisions`、`progress`。
  - `components/WorkbenchHome.tsx`：页头（智能体名、文件名、配置版本/来源、「新版本 vN · 立即更新」）、上传拖拽区/点击选择（单文件，沿用 `chooseDocument` 扩展名 `pdf/docx/txt`）、**选择文件后先调 `sparkii:contractPreflight(sessionId, documentPath)` 获取识别合同类型/置信度/我方身份与规则预览，再显示折叠确认条** `UploadConfirmBar`（文件名、**合同类型（R3 preflight 确定性识别+置信度，可调整；低置信回落 `other/通用`）**、我方身份（甲方/乙方，来自 preflight，未命中用 configSummary.role.defaultOurRole）、业务线（多选，默认来自 configSummary.businessLines）、使用清单（configSummary.checklistLabel）、模板（configSummary.template 元数据））；默认继承、点「调整」展开；**用户修改合同类型/我方身份/业务线后重新调 `contractPreflight(..., draftInput)` 重装规则预览（「将使用的审查范围」）**；`通用内置清单` 模式使用 builtin configSummary（company 空、defaultOurRole=party_b、businessLines=[]、template=null）；最近审核列表（**按当前用户过滤**）、进行中任务常驻条（14）。**模板展示（B6=A）**：`template.templateAccess=ok` 时展示模板名/版本与锁定/可填数量；`forbidden/missing` 标「模板不可用」+锁定条款 x / 可填字段 y（counts）并退回基础清单（**不显示名称/版本**）；无模板/`comparison_enabled=false` 标「未配置/模板检查未启用」。
  - `components/ProgressView.tsx`：四阶段（解析→对照清单→核对原文→生成建议）、当前分组进度、配置版本固定标识（「配置版本固定 v3」）、离开提示、取消按钮；主按钮禁用态；进度由 progress 事件/轮询驱动。
  - `components/ResultView.tsx`：顶部结论卡（发现 X 处，必改 mustFix / 建议争取 negotiate / 需确认 lowConfirm / 需法务确认 needsLegal，按 decisions 实时重算；**需确认与需法务分开计数**，B9）；合同要素表（可折叠，含 `TemplateSummary` 模板检查结论块）；三栏：`FindingList` / `DocumentPane` / `FindingDetail`；导出按钮位于结果页右上角。`TemplateSummary` 在 ok/已执行时显示模板名称/版本、是否使用当前模板（是/否/未判定+原因/覆盖率）、锁定 x 通过/y 改动/缺失 m、可填缺 z 项（含 unresolved 待人工提示）；`unavailable/skipped` 只显示不可用/跳过原因 + `lockedClauseCount/fillableFieldCount` 计数与「不视为模板检查通过」，**不可用时不显示模板名称/版本**；若配置法规库 version 高于本地有效快照，显示「法规库有新版本快照可更新」提示且引用标快照版本。
  - `components/FindingList.tsx`：按分组/级别/状态筛选（默认全部/必改优先）、**需法务确认筛选 = decisions.needsLegal 仅默认 legal_confirm + 手动标记（B9）**；每条显示级别徽标+「需确认」徽标（low/anchor降级，不等于需法务）+标题+quote 摘要+状态；点击选中→`DocumentPane.focusAnchor` + `FindingDetail`。
  - `components/FindingDetail.tsx`：原文引用块、为什么、建议改法（权威默认规则建议槽；textarea 可编辑存 decisions.finalText）、让步版（固定取 concede 槽，与建议相同/不存在则禁用）、依据（公司规则 / 法条 `《法名》第X条（vYYYY.MM）`+片段 / 知识文档名+片段；无法条精确显示「未在法规库找到对应依据」）、谈判档位徽标、操作：采纳/忽略/用让步版/标记需法务确认（默认为 `legalConfirmDefault`，toggle 可撤销）；已采纳态（08）绿色改法+撤销/重置。
  - `components/ExportPanel.tsx`：APP 内模态（遮罩/卡片按 DESIGN 口径）；三选一（审查意见书默认/修订版/清洁版）、范围说明、文件名输入（**前端即时调 `validateExportFileName` 拒绝式校验**，不自动改写非法输入）、审批门提示（不承诺免重审）、提交单态；固定显示导出目录说明「导出到当前工作区 output/contract-review/」（无原生保存框）；失败态（10）常驻错误块（关闭×/重试，文案「如审批已过期，会再次提示」）、固定目录说明；成功态显示路径+「打开文件夹」；无原生保存框。
  - `components/ReadonlySettings.tsx`（11）：只读配置状态；发布人/时间（**客户端响应无 changelog，不展示说明**）；ETag 匹配布尔/同步；刷新/立即更新；管理员跳转平台；知识库名称用响应 `datasets`、`missingDatasetCount>0` 提示、空绑定=「企业未绑定知识库」、全无权限=「绑定库均无权访问」；法规库版本/checksum 摘要/snapshot 来源（platform/cache/bundled）/对齐（含「快照版本 ≠ 平台版本」提示；配置版本高于本地快照时显示「法规库有新版本快照可更新」D4 提示且仍用本地快照不阻断审核）；**模板可用性（ok 时名称/版本/`template_access`/锁定与可填数量；forbidden/missing 只标模板不可用 + 锁定条款 x / 可填字段 y（counts，不显示名称/版本）；无模板/禁用标跳过）**；未登录/离线/未配置/bootstrap-partial/5xx 说明；无任何可写控件。
  - `components/ContractNoticeBar.tsx`：常驻错误条（12 配置同步失败/缓存版本/重试/关闭；13 未配置/离线回退通用内置清单标注）；浅/深色用 `packages/theme/src/sparkii.ts` tokens，可读性对比度达 mockup NOTES 实测口径；手动关闭、不自动消失；错误不显示裸 JSON/stack（`looksLikePayload` 防御）。
  - `components/LegacyView.tsx`（迁移兼容）：旧会话（v1 `riskFindings`/`workflow_step_end`）渲染旧风险卡片/确认忽略升级/旧导出；顶部标注「旧版审核记录（无原文定位与改法）」+「用最新清单重新审核」CTA。
  - `state/contract-view-state.ts`：从 session entries + IPC 结果派生视图状态/映射/计数；纯函数便于测试；确认条默认值只读 `configSummary`（不自行拼造）。

#### 4.9.2 15 屏映射（`uiux-design/.../shots/`）

| # | 屏 | 组件 / 状态 / 数据 |
|---|---|---|
| 01 | 工作台空态（已登录已配置 v3） | `WorkbenchHome`：拖拽上传主 CTA、最近记录、页头版本/同步状态；若发现新版本显示「新版本 v4 · 立即更新」 |
| 02 | 工作台未登录（guest） | `WorkbenchHome` + `source=builtin`：上传仍可用，确认条/页头标「通用内置清单」；无企业模板/知识库/公司名 |
| 03 | 上传确认条折叠 | `UploadConfirmBar`（折叠）：文件名、识别类型（含置信度/来源）、我方身份、业务线、清单、模板（模板可用性：ok/模板不可用/未启用跳过）；主按钮「开始审核」 |
| 04 | 上传确认条展开（调整） | `UploadConfirmBar`（展开）：合同类型（闭集+调整）/我方身份/业务线（影响专项规则）/模板（只读；ok 显示模板名/版本/锁定与可填数量；forbidden/missing 只显示模板不可用 + 锁定条款 x / 可填字段 y（counts），不显示名称/版本）；「将使用的审查范围」；不选配置写操作 |
| 05 | 审核中进度 | `ProgressView`：四阶段、当前分组、配置版本固定、可离开再回来；开始/取消按钮防连点；主按钮禁用态 |
| 06 | 结果页默认（必改项） | `ResultView` + 三栏：结论卡（必改/建议争取/需确认/需法务分开）/要素表+`TemplateSummary`（ok：模板名/版本、是否用当前模板、锁定 x/y、可填缺 z；不可用：只显示不可用原因 + 锁定条款 x / 可填字段 y（counts），不显示名称/版本）/发现列表/原文高亮定位/详情；表格合同按 DocumentTable 预览定位 |
| 07 | 结果页·需法务确认筛选 | 筛选 `decisions.needsLegal`（默认仅 legal_confirm 或手动标记）；文案「已标记需法务确认（随审查意见书导出给法务）」+ 本机可撤销；**low/模糊项不在此筛选**（只在需确认徽标）；不出现平台待办/通知 |
| 08 | 结果页·已采纳编辑态 | `FindingDetail` 已采纳：显示绿色改法、编辑保存态、可撤销/重置；按钮防连点 |
| 09 | 导出面板 | `ExportPanel` 模态：三产物卡片（意见书默认）、文件名、审批提示、提交；成功后显示路径+打开文件夹 |
| 10 | 导出失败态 | `ExportPanel` 内常驻错误块：关闭 ×、重试（审批过期会再次提示）、固定目录说明（导出到当前工作区 output/contract-review/）；状态栏同步失败；不自动消失 |
| 11 | 只读设置（配置状态） | `ReadonlySettings`：企业配置 vN、发布人/时间/来源（无 changelog 说明）、ETag 匹配布尔、立即更新、管理员跳转平台、`datasets` 库名/missing 数量/空绑定、法规版本+snapshot 来源+对齐/「快照版本 ≠ 平台版本」/配置版本更高的「法规库有新版本快照可更新」提示、模板可用性（ok/不可用/跳过；不可用显示 lockedCount/fillableCount 且不显示名称/版本）、未登录/离线/bootstrap-partial 说明 |
| 12 | 边界态·5xx 同步失败 | `ContractNoticeBar` + 继续用缓存 v3 + 重试/关闭；登录态保留；不跳错误页、不清缓存；浅/深色可读 |
| 13 | 边界态·未配置/离线回退 | `ContractNoticeBar` + 内置提示；确认条/结果/设置标「通用内置清单」；审核可用 |
| 14 | 边界态·审核中离开再回来 | `WorkbenchHome` 常驻进度条 + 左栏状态点；点击回到 `ProgressView`；状态来自持久化 progress |
| 15 | 结果页宽屏（1440×900） | 三栏宽度 336 / 自适应 / 360；不新增栏位；原文纸张保持浅色 `#FBFBF8` |

#### 4.9.3 主题、可访问性与 owner 硬口径

- 主题：全部颜色/圆角/阴影/字号取 `packages/theme/src/sparkii.ts` tokens（浅/深）；合同原文纸张固定浅色 `#FBFBF8`、文本 `#1B1D21`；高亮琥珀 `#FDE68A/#B45309`、已采纳绿 `#BBF7D0/#15803D`；语义红/橙/绿使用 token 的 ink 色，浅/深均 ≥4.5:1；不硬编码颜色。
- A11y：焦点可见环（token `controlFocusRing`）；模态焦点陷阱 + Esc/遮罩关闭 + 关闭后焦点回到触发按钮（`DESIGN.md` 模态口径）；按钮语义/aria-label（图标按钮如关闭/收起）；进度 `role="status"`/aria-live；错误条 `role="alert"` 且常驻；textarea 有 label；列表项可键盘选择；颜色非唯一信息载体（级别同时有文字徽标）。
- 反馈渠道遵循 `DESIGN.md` 四选一 + `apps/desktop/shared/feedback` 模式：进行中=固定槽位 `StatusSlot`（不造成垂直位移）；决策/确认/错误要读=模态或常驻错误块（不自动消失）；瞬时成功=toast 可选；明细/原始 payload=仅摘要+`PayloadDialog`（可复制）。
- 硬口径逐条落位：① 不弹原生系统弹窗（无 `alert/confirm/prompt`、无 Electron 原生 message box、无原生保存对话框用于新导出，全 APP 内模态）；② 错误提示浅/深可读、常驻手动关闭、不自动消失；③ 长任务进度跨页保持（progress 持久化+事件）；④ 按钮连点禁用/忽略且主进程幂等防重（开始审核/保存决策/导出/重试）；⑤ 不出现裸 JSON/payload（所有错误映射人话，技术明细进 PayloadDialog）。

#### 4.9.4 现有 `ContractAgentSurface` 迁移与历史兼容

- 新会话（有 `reviewId` / v2 结果）：新工作台/结果页；session 自定义条目只存轻量事件（`contract_review`/`contract_owner`/`contract_progress`/`contract_decision`/`contract_export`）与 `reviewId` 引用，完整结果在 `<users/<userKey>>/reviews/<reviewId>/result.json`；旧会话（无 `reviewId`）走 `LegacyView` 只读（保留旧确认/忽略/升级/旧导出）+「用最新清单重新审核」CTA；**R6**：旧 v1 无归属会话只在未登录/builtin 本地范围显示并标注「旧版本地会话」，不向登录的平台账号或其他账号展示；旧测试迁移到 legacy 路径或按新契约更新保持绿。
- 迁移期兼容导出：`ContractSurface` 旧签名保留；`manifest-steps.ts` 保留供旧测试；新 UI 四阶段用 progress stages。演示数据/空态：无配置/无历史展示空态；企业账号首次进入 forceAcl 拉取；未登录/未配置走内置。

#### 4.9.5 文件级改动（W6）

| 文件 | 动作 | 说明 |
|---|---|---|
| `apps/desktop/agents/contract-review/surface/index.tsx` | 重写（保留导出） | `ContractAgentSurface` 新路由壳 + `ContractSurface` 兼容包装 |
| `apps/desktop/agents/contract-review/surface/components/*.tsx` | 新增 | 4.9.1 列出的组件 |
| `apps/desktop/agents/contract-review/surface/state/contract-view-state.ts` | 新增 | 状态/计数/映射纯函数 |
| `apps/desktop/agents/contract-review/surface/styles.css` | 修改 | 新三栏/模态/错误条样式，全部走 token |
| `apps/desktop/agents/contract-review/surface/DocumentPreview.tsx` | 修改（W2 主体） | 高亮/跳页接口集成 |
| `apps/desktop/agents/contract-review/surface/contract.ts`、`report-docx.ts` | 保留/小修 | legacy 解析/导出兼容（新流程不走） |
| `apps/desktop/test/contract-review-surface.test.tsx`、`contract-review-settings.test.tsx`、`contract-ui-regression.test.tsx` | 新增 | 15 屏关键态/交互/错误/防连点/无裸 JSON/无原生弹窗 |

### 4.10 历史与持久化（B13/B14/T4）

- 数据目录：`<dataDir>/contract-review/`：
  - `users/<userKey>/config-cache.json`（按用户配置缓存；见 3.2）
  - `users/<userKey>/law-library/<id>/<version>-<checksum>.json`（法规快照缓存）
  - **`users/<userKey>/reviews/<reviewId>/`**（B14/T4 隐私默认：reviews 含企业配置快照与合同内容，必须按用户隔离）：`meta.json`（`reviewId/userKey/sessionId/createdAt/updatedAt/status/document{fileName,path,kind,sha256,pageCount,parserVersion}/input{contractType,contractTypeSource,myRole,businessLines,template,checklistLabel}/seedVersion/configSource/configVersion/lawLibrary{version,checksum,snapshotSource}/knowledgeStatus/engineVersion`）、`config-snapshot.json`、`engine.json`、`result.json`、`decisions.json`、`progress.json`、`export-log.json`、`partial/groups/<groupId>.json`。
- **reviewId 与 IPC 校验（B13）**：
  - 格式：Main 生成 `rv_<uuid v4 小写>`，严格正则 `/^rv_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/`；renderer 传入的 reviewId 均先验证格式。
  - 路径：`review-store` 用 `path.resolve` 拼接后断言结果在 `<userKey>/reviews/` 根内（拒绝 `..`/分隔符/绝对路径/符号链接），不用字符串拼接直接开文件。
  - 归属：所有 review IPC（get/saveDecision/export/cancel/resume）校验 `meta.sessionId === 当前 sessionId`、`meta.userKey === 当前 userKey`，并沿用现有 `ensureOpenSession`/`assertOpenBinding`/`assertOwner`（及 task admission）校验当前会话绑定；`resume` 只允许原 session/原 owner 继续，否则拒绝返回人类可读错误（不读不写）。
  - 最近审核列表：只扫描/list 当前 `userKey` 目录，并结合当前 profile 会话过滤；不展示其它账号记录。
- 原子写与损坏处理：所有 JSON 先写 `.tmp` 再 `rename`；读取校验 schema；`result.json` 损坏 → 人类可读错误 + 重新审核 CTA（不显示原始 JSON）；`decisions.json` 损坏 → 隔离 `.corrupt-<ts>` 并以默认值继续（提示复核状态可能丢失）。
- 审核记录索引/最近审核：沿用现有 `chatSessions`（`sessions.db`）+ profile 会话，session 自定义条目带 `reviewId` 与 `userKey`；列表过滤当前 `userKey`；不新增 DB 表（P0）。若目录缺失但 session 在 → 显示「记录文件缺失」。
- **跨账号会话隔离（R6）**：
  - 归属写入：contract-review workflow 会话创建后写入 `meta.json.userKey` + session 自定义条目 `contract_owner {userKey, reviewId}`（新建审核/重新审核/resume 均保留原 owner；不得仅凭 renderer 传入）；legacy v1 会话无 owner 标记。
  - `sparkii:listChatSessions`（至少 `profileId==='contract-review'`）按当前范围 key 过滤：平台登录时 `scopeKey=当前 userKey`，未登录/builtin 时 `scopeKey='local'`；只返回 `ownerOfSession === scopeKey` 的会话（owner 由 session 自定义条目/`review meta` 解析）；其他账号的会话（含文件名/标题/workspacePath/inputs）不可见。
  - 直接打开/读取：`getChatSession`/`openAgentSession`/review IPC 对 contract-review 会话校验 owner==当前 scopeKey；跨用户拒绝返回人类可读错误，不返回标题/路径/内容。
  - **legacy v1（无 owner）**：不再假设属于某平台账号；平台登录态下**不向任何账号展示**（避免把 A 的旧会话泄露给 B）；仅在未登录/builtin 本地范围（`local`）显示，并在 UI 标注「旧版本地会话」；重新审核新建带 owner 的新 review。
  - 最近审核列表与左栏会话列表使用同一过滤；测试覆盖切换账号后会话列表/legacy/最近列表均不可见、同账号重登可见、local 模式旧会话带标注。
- 配置版本/法规/seed 追溯：每个 review 的 `meta/config-snapshot/result` 带 `configVersion`（或 builtin）、`lawLibrary.version/checksum/snapshotSource`、`seedVersion`（N9）；历史标注当时版本；重新审核新建 reviewId，使用最新 active（forceAcl 后）并提示配置/清单差异（内联确认，不原生弹窗）。
- 旧会话数据兼容：旧 JSONL/session 不改写；无 reviewId 走 legacy，且仅在 `local` 范围显示并标「旧版本地会话」（R6）；旧 `workflow_state` 条目继续被 legacy 解析；旧 `contract.ts` 导出函数保留。
- 清理：不做自动删除 P0；登出/换号只清配置缓存（B14），reviews 保留在各自 userKey 目录下不可跨账号访问；日志/诊断不含票/邮箱/完整企业配置原文。

#### 4.10.1 文件级改动（W4/W6 持久化部分）

| 文件 | 动作 | 说明 |
|---|---|---|
| `apps/desktop/electron/main/contract-review/review-store.ts` | 新增 | 按 `users/<userKey>/reviews/<reviewId>/` 读写、reviewId 正则/路径围栏/归属校验、原子写/损坏隔离；`ownerOfSession(sessionId)` 供 R6 列表/打开过滤 |
| `apps/desktop/electron/main/ipc.ts`、`chat-session-store.ts`、`electron/main/workflow.ts` | 修改 | R6：contract-review workflow 会话创建时写 `contract_owner` 自定义条目+meta.userKey；`sparkii:listChatSessions` 对 contract-review 按 scopeKey 过滤；`getChatSession`/`openAgentSession` 拒绝跨用户；不新增 DB 列 |
| `apps/desktop/electron/main/contract-review/contract-ipc.ts` | 修改 | Append `contractPreflight`/`contractStartReview`/`contractCancelReview`/`contractGetReview`/`contractListReviews`/`contractSaveDecision`/`contractExport`（**不注册 `contractResume`**；resume 走 `contractStartReview({resume:true})`）；全部先验 reviewId/session/user 归属 |
| `apps/desktop/electron/preload/api.ts`、`api-types.ts` | 修改 | preload 暴露上述通道（类型完整） |
| `apps/desktop/agents/contract-review/surface/state/*` | 新增（W6） | 状态派生/旧会话判定 |
| `apps/desktop/test/contract-review-store.test.ts` | 新增 | reviewId 路径穿越/跨 session/跨用户拒绝，按用户列表过滤，登出清缓存，切换账号会话/legacy/最近列表不可见（B13/B14/R6） |

### 4.11 模板检查（B6 = A：owner 已拍板，P0 最小闭环）

> **决策记录**：owner 已拍板 **B6 = A**：模板比对/锁定条款/可填字段检查纳入 P0 最小闭环；1.3 已纳入，1.4 已删除模板 out-of-scope；平台管理台模板维护/多模板/换版流程打磨属平台侧/P1。

#### 4.11.1 数据来源与契约消费（冻结 2；不调文档接口）

- 数据源：**只消费配置快照 `templates[0]`**（pin 进 `config-snapshot.json`，离线可用）。**客户端 ACL 冻结形状（三态均带 `version`+`comparison_enabled`）**：
  - `ok` = `{template_id, template_access:"ok", version, comparison_enabled, dataset_id, document_id, document_name, clauses[], locked_clauses[], fillable_fields[]}`；
  - `forbidden/missing` = `{template_id, template_access, version, comparison_enabled, locked_clause_count, fillable_field_count}` —— **不再返回** `locked_clauses`/`fillable_fields` 列表内容，也不返回 excerpt/title/label、`dataset_id/document_id/document_name/clauses`；adapter 不得把旧快照的旧名称/版本/正文合并进来；
  - `clauses[] = {clause_no:number, text:string, locked:boolean, fillable:boolean, fillable_fields:string[]}`；`locked_clauses`/`fillable_fields` 通过 `clause_no` 引用 `clauses`；**不额外调文档接口拿正文**；
  - **受限形状读取纪律**：`forbidden/missing` 时桌面读取 locked/fillable **只按 `locked_clause_count/fillable_field_count`**（缺字段/缺数组不崩，count 缺省 0），不得依赖两数组；TemplateModel 在受限态清空 `documentName/clauses/arrays`（internal `version` 可按需保留但不得进 configSummary/UI/结果包/导出）；`ok` 才用 `clauses[]`/`locked_clauses`/`fillable_fields`。
- `template_access`：
  - `ok`：`clauses[]` 已下发，可执行模板检查（仍需 `comparison_enabled===true`）；
  - `forbidden`（模板宿主库当前用户不可读）/`missing`（模板文档不存在）：`templateCheck.status='unavailable'`，`reason='template_forbidden'|'template_missing'`；标「模板不可用（无权访问/模板缺失），已退回基础清单审查」，**UI/结果/确认条/只读设置用 count 显示锁定条款 x / 可填字段 y，不显示模板名称/版本**；**跳过全部模板检查**（无模板类 finding），记 `diagnostics.templateChecksSkipped=true`/`templateCheckSkipReason` 与结果提示；不得写成「已用最新模板」「模板检查通过」；**基础审查仍完整完成**（规则/证据/导出可用）。
  - 平台侧若模板宿主库非 `company` 可见，由平台发布给明确警告（不硬拦，冻结 2）；桌面只按响应 `template_access` 处理。
- 判定优先级（B2，冻结；以下均不产生模板 finding、不报通过）：
  1. `templates` 为空/不存在 `templates[0]` → `status='skipped', reason='no_template'`；
  2. `template_access=forbidden/missing` → `status='unavailable', reason='template_forbidden'|'template_missing'`（**不可用优先，不依赖 `comparison_enabled` 开关**）；
  3. `ok`：先校验必填字段 `template_id`/`version`/`comparison_enabled`（含类型合法 boolean）；任一缺失/非法 → `status='skipped', reason='template_invalid'`（**不 coercion 为 false、不记 comparison_unknown**）；
  4. 仅 `comparison_enabled===false` → `status='skipped', reason='comparison_disabled'`：**关闭全部模板检查（条款比对+锁定条款+可填字段均不执行）**；UI 确认条/结果/设置/意见书均显示「模板检查未启用」，**不得输出「模板已一致/通过」类结论**；平台仍下发 `clauses[]` 供离线缓存/后续开启，桌面按开关跳过检查；
  5. `comparison_enabled===true` 时才校验 `clauses[]`/`locked_clauses`/`fillable_fields`：缺失/结构非法/空数组 → `status='skipped', reason='clauses_invalid'`（记 diagnostic、不崩、不伪报）；合法后检查 `gen-001` 绑定，缺失 → `status='skipped', reason='rule_missing'`；绑定存在才执行三 checkers；
  - 以上跳过/不可用均不报「未用模板」；UI 要素表/确认条/报告写「未配置模板/未启用模板检查（已跳过）」，异常响应写对应跳过说明且不视为通过。

#### 4.11.2 模板模型、文本归一化与对齐

- `TemplateModel`（`shared/contract-review/template/model.ts`，不联网）：
  - `{ templateId?, documentName?, version?, comparisonEnabled: boolean, templateAccess, lockedClauseCount: number, fillableFieldCount: number, clauses: Array<{clauseNo:number; text:string; locked:boolean; fillable:boolean; fillableFields:string[]}>, lockedClauses, fillableFields }`；`forbidden/missing` 时 **`documentName/clauses/lockedClauses/fillableFields` 清空/空数组**（不得从旧缓存补全或合并），internal `version` 可按需保留但**不得进入 configSummary/UI/结果包/导出**；counts 只来自 `locked_clause_count/fillable_field_count`（缺字段/缺数组不崩，缺省 0）；`ok` 时 counts = 锁定条款/可填字段数量（与数组一致）。
  - 若 `template_access==='ok'`：按 4.11.1 优先级先判必填字段（缺/非法 → `template_invalid`），`comparison_enabled===false` → `comparison_disabled`，`comparison_enabled===true` 后再判 `clauses[]`/`locked_clauses`/`fillable_fields` 缺失/结构非法/空 → `clauses_invalid`（不崩溃、不伪报）。
- **文本归一化（避免格式差异误报）**：`normalizeTemplateText(text)`：
  1. Unicode **NFKC**（全角→半角，兼容字符统一）；
  2. 去除全部空白（空格/全角空格/\t/\r/\n）；
  3. 去除标点（Unicode P 类中英文标点；数字/汉字/字母/百分号/币种符号保留，`￥`经 NFKC 统一为 `¥`）；
  4. 大小写折叠（仅拉丁字母，用 `toLowerCase`）。
  - 测试断言：仅空格/换行/全角半角标点差异 → 归一化后相等，不得误报锁定条款被改。
  - 占位符兼容：锁定条款中可填占位（`_{2,}`/`＿{2,}` 等）按 `placeholder_mode:'segments'` 拆分字面段，合同条款只需按顺序包含各字面段（允许中间填入值）即视为未改；避免“填了可填字段反而报锁定条款被改”。
- **条款对齐 `alignTemplateClauses(structure, template)`**：先按 `clause_no`（规范化条款号）匹配合同条款；无对应编号时用归一化文本指纹匹配（先精确后字面段相似）；仍不唯一/未命中→ 记 `unmatched/missing`（不得猜）。**模板 arrays 保持输入/文件顺序不排序（`clauses` 不按 clause_no 重排，`locked_clauses`/`fillable_fields` 同），对齐按 clause_no/文本进行，不依赖数组位置**。复用 `DocumentStructure`，不改解析管线。
- **模板声明提取（供 `template.mismatch`）**：从合同文件名/首部/标题/签署页/附件说明中确定性提取模板名称/版本（匹配 `template.documentName`、`version`、或标签「模板名称/模板版本/合同模板」）；归一化比较；无声明时 `declaredName/declaredVersion` 为空（不猜测）。

#### 4.11.3 确定性 checker 定义（keys / params / 规则绑定）

三个 checker 均为纯函数，注册到 engine checker registry；**只有模板 `template_access==='ok'` 且 `comparisonEnabled===true` 且绑定规则存在时执行**。

| checker key | 用途 | params（默认值，可由 seed 覆盖） | 失败条件 / 结果 |
|---|---|---|---|
| `template.lock-changed` | 锁定条款不得被改/遗漏 | `{ match_mode:'clause_no_then_text', normalize:'nfkc-strip-ws-punct', placeholder_mode:'segments', allow_fillable_values:true, min_literal_chars:2 }` | 对每个 `locked===true` 模板条款：合同缺失对应条款 → fail `kind='missing'`；对齐后归一化字面段不匹配（顺序不包含）→ fail `kind='changed'`；否则 pass。每条 fail 生成确定性 ReviewItem；统计 `locked.{total,passed,changed,missing}` |
| `template.fillable-missing` | 可填字段不得留空 | `{ check_clause_fillable:true, check_fillable_fields:true, required_only:true, unbound_match_mode:'label_or_placeholder', blank_patterns:['_{2,}','＿{2,}','（\\s*）','\\(\\s*\\)','【\\s*】','\\[\\s*\\]','待填','待补充','待填写'], min_value_chars:1 }` | 对 `fillable===true` 的模板条款及 `fillable_fields[]`（**默认 `required_only:true` 按契约 `required` 语义：只将 `required!==false`（缺省 true）的字段视为必填；`required:false` 为可选不报缺失**；仅 params 显式 `required_only:false` 时检查全部列出字段）：`clause_no>0` 合同对应条款缺失 → fail；对齐后该字段位置仍为空白占位/无有效插入值（仍含 blank_patterns 或无内容）→ fail；已填写 → pass。**`clause_no=0`（未绑定具体条款，契约允许）**：按 `unbound_match_mode:'label_or_placeholder'` 在合同正文用 `label`/`key` 关键词 + `blank_patterns` 定位；唯一定位到空白占位 → fail（anchor=该处 quote）；唯一定位到已填值 → pass；**无法定位/多义 → 不猜、不生成 finding**，记 `diagnostics.unboundFillableUnresolved++`、`fillable.unresolved++`，结果/UI 标「可填字段待人工确认 N 项」，不阻断其它检查。统计 `fillable.{total,filled,missing,optionalMissing,unresolved}`（`missing` 只计必填口径）。 |
| `template.mismatch` | 是否使用公司最新模板（模板名/版本/条款覆盖率） | `{ coverage_threshold:0.6, min_clauses:3, require_declaration:true, normalize:'nfkc-strip-ws-punct' }` | 提取合同模板声明：①声明存在且名称/version 与 config 当前模板不一致 → fail `reason='declared_mismatch'`；②声明匹配但条款覆盖率 `matchedTemplateClauses / templateClauses.length < coverage_threshold`（且 templateClauses.length ≥ min_clauses）→ fail `reason='coverage_low'`；③**无声明（普通合同）→ 不报 mismatch**（`usesCurrentTemplate.verdict='unknown', reason='no_declaration'`）；④声明匹配且覆盖率达阈 → `verdict='yes', reason='declared_match'` 不报；`min_clauses` 不足时不判定覆盖率（unknown）。fail 生成提示类 ReviewItem（严重度取绑定规则） |

**规则绑定 / 严重度与 seed `_desktop.checkers` 约定**：
- 模板检查不是平台 `review_rules` 的新增独立规则，而是绑定到 `gen-001`（客户清单总原则）checkpoint；finding 统一：`ruleId='gen-001'`，`category=生效规则 gen-001.category`（如 `general`），`reviewPointId='rule:gen-001#<checkpointId>'`，`checkPointId` 分别为 `cp-template-lock-changed` / `cp-template-fillable-missing` / `cp-template-mismatch`；`severity`/`negotiationTier` 取生效规则 `gen-001`（锁定条款被改/缺失按规则严重度；若内容侧希望更严可给 gen-001 high/must_hold）；`proposedText`/`fallbackTexts` 按 B16 取 `gen-001` revisions 槽位（规则建议槽空时按 B16 处理；模板 checker 不另 invent 改法文本）；`evidence` 必含 `{kind:'rule',ruleId:'gen-001',checkPointId,title:gen-001.title}` 与 `{kind:'contract',quote,anchor}`；`source='deterministic'`；合成 finding 必须通过 `ReviewResultPackage` schema 与导出（B6-A 无例外字段）。
- **seed 约定与内容 worker 小改建议（本 spec 不改 seed JSON）**：沿用 3.4.2 的 `_desktop.checkpoints[].checker` 绑定表（即本文简称 `_desktop.checkers`）：
  - `seed/general-rules.json` 的 `gen-001` 在 `_desktop.checkpoints` 中增加三条（`match_text` 与 `gen-001.checkpoints[]` 对应文本经 normalize 后一致；平台 `seed/contract_review_config.json` 的 `gen-001.checkpoints[]` 同步同文本，否则 B11 文本指纹不匹配）：
    ```json
    { "id": "cp-template-lock-changed", "match_text": "<gen-001 对应 checkpoint 文本：锁定条款不得被修改或遗漏>", "checker": { "key": "template.lock-changed", "params": { "min_literal_chars": 2 } } }
    { "id": "cp-template-fillable-missing", "match_text": "<gen-001 对应 checkpoint 文本：可填字段不得留空>", "checker": { "key": "template.fillable-missing", "params": {} } }
    { "id": "cp-template-mismatch", "match_text": "<gen-001 对应 checkpoint 文本：使用公司最新模板/模板版本/条款覆盖>", "checker": { "key": "template.mismatch", "params": { "coverage_threshold": 0.6, "min_clauses": 3 } } }
    ```
  - 若内容 worker 选“新规则/新 checkpoint”方案（如新 rule id）也可行，但必须同步更新桌面 seed 与平台 seed（B11 contract test 强制 id 集合一致）；否则运行时 `gen-001` 或相应绑定缺失 → `templateCheck.status='skipped', reason='rule_missing'`（不伪造严重度/不报错）。若希望 `template.mismatch` 是更低级别“提示”（如 medium/low），可为其单独绑定一个低 severity 规则/checkpoint（同样需双端 seed 同步）；默认与 `gen-001` 同级。
- 证据/定位：模板类 finding 的 `evidence` 至少包含 `contract`（合同对应条款 quote+anchor）与 `rule`（gen-001）；`rationale` 明确 `clause_no`、失败类型（changed/missing/fillable-missing/mismatch+coverage）；`anchor` 由 4.5 quote 回查校正（缺失条款则指向签署页末尾/最相关段落真实文本）；`legalBasisRefs` 按 3.5 常规校验（无命中则 not_found）。
- **不可用/跳过不产生模板 finding**：`forbidden/missing`、无模板、`comparison_enabled=false`、`rule_missing` 均不生成 `template.*` finding；`diagnostics.templateChecksSkipped=true`、`templateCheckSkipReason` 与 `templateCheck.status/reason` 写入结果包。

#### 4.11.4 编排 / 结果 / UI / 导出应落

- **W4 编排/结果**：编排器将 pin 的 `TemplateModel` 传入 deterministic 阶段；模板检查与普通 checker 同阶段执行，输出进同一 `items[]`（按 gen-001 规则锁级）与顶层 `templateCheck: TemplateCheckSummary`（3.3.1定义）；`summary` 按普通 finding 计数（不另开模板计数）；`diagnostics.templateChecksSkipped` 写入。
- **W5 导出**：意见书抬头**仅在模板可用且已执行/有可展示元数据时**标本次模板名称/版本与模板检查结论（使用当前模板：是/否/未判定；锁定 x 通过/y 改动/缺失；可填缺 z 项）；`forbidden/missing` 写「模板不可用，已退回基础清单审查（未执行模板检查）」，可附非敏感计数「锁定条款 x / 可填字段 y」（来自 `lockedClauseCount/fillableFieldCount`），**不得写模板名称/版本/通过/已用最新模板**；跳过写「未配置模板/未启用模板检查（已跳过）」；模板发现按 accepted 进入修订版/清洁版（同其它确定性发现）。
- **W6 UI**：
  - 确认条模板区（4.9.1）：`ok` 时显示模板名/版本+锁定/可填数量；`forbidden/missing` 显示「模板不可用，将退回基础清单审查」+ 锁定条款 x / 可填字段 y（**来自 `lockedCount/fillableCount`，不显示名称/版本**）；无模板/禁用显示「未配置/未启用模板检查」。
  - 结果页/要素表（不新增模态）：新增 `TemplateSummary` 块显示：`ok` 时模板名称/版本、是否使用当前模板（是/否/未判定+原因/覆盖率）、锁定条款 x 通过 / y 改动 / 缺失 m、可填字段缺 z 项（有 `unresolved>0` 时标「可填字段待人工确认 N 项」）；`unavailable/skipped` 只显示不可用/跳过原因 + 非敏感计数 `lockedClauseCount/fillableFieldCount`（**不可用时不显示名称/版本**）与「不视为模板检查通过」。
  - 只读设置页显示模板可用性（`template_access`；ok 时名称/版本与锁定/可填数量；不可用时标模板不可用 + `lockedCount/fillableCount` 且**不显示名称/版本**；无模板/禁用标跳过）。
- **W2/W3/W4/W5/W6 文件级改动清单**：
  - 新增 `apps/desktop/shared/contract-review/template/model.ts`（TemplateModel、normalizeTemplateText、alignTemplateClauses、模板声明提取）；
  - 新增 `apps/desktop/shared/contract-review/template/check.ts`（`template.mismatch`/`template.lock-changed`/`template.fillable-missing` 三个 checker + 绑定解析）；
  - 修改 `apps/desktop/shared/contract-review/engine/evaluate.ts`、`result/schema.ts、parse.ts`（`templateCheck`/diagnostics 校验与兼容）；
  - 修改 `apps/desktop/electron/main/contract-review/orchestrator.ts`（模板快照传入、跳过/不可用降级、结果写入）、`export-docx.ts`（意见书/修订/清洁模板标注）；
  - 修改 `surface/components/{UploadConfirmBar,ReadonlySettings,ResultView}.tsx`（新增 `TemplateSummary`/模板不可用/跳过提示）；
  - 新增 `apps/desktop/test/contract-template.test.ts`（checker/归一化/不可用/跳过）；修改 `contract-golden.test.ts`/金标模板夹具/UI 测试。
- **测试（正/否定式）**：见 6.2 模板行、6.4 #3、6.5。至少：锁定条款被改必须报；锁定条款缺失必须报；可填字段留空必须报（已填不报）；空格/全角/标点格式差异不误报；无模板/`comparison_enabled=false`/无声明普通合同不报「未用模板」且无模板 finding；`template_access=forbidden/missing` 响应只含冻结受限字段（不含两数组/excerpt/title/label/dataset_id/document_id/document_name/clauses）、无模板 finding、不得出现「已通过/已用最新模板」、桌面用 count 显示且不显示名称/版本、基础审查仍完成；缺 count/缺数组响应不崩（count 缺省 0）；模板检查结论在结果/要素表/设置可见且计数正确；`gen-001` 绑定缺失跳过不伪造严重度。

---

## 5. 实施拆分（建议 worker 任务包）

### 5.1 任务包总览与依赖

| 包 | 范围 | 主要触及文件 | 依赖 | 验收（完成定义） |
|---|---|---|---|---|
| **W0 契约终版冻结 + 起手 spike** | 契约终版已合入 main（commit `e7829b79`，v1.3）；**按 `e7829b79` 逐项复核 7.1 清单并落 contract fixtures**（不再等终版）；冻结 `domain.ts`/`ContractConfigViewState`（含 `configSummary`）/`DocumentStructure`/`ReviewResultPackage`（含 `templateCheck`）/IPC 通道名（含 `contractPreflight`；无 `contractResume`）；冻结 seed id 同步 fixture `apps/desktop/test/fixtures/contract-review/seed/platform-seed-ids.json`（45 个升序 id，R5）+ `gen-001` 模板 checkpoint 绑定；完成 T2/T3 spike（5.4）；搭建 mock/fixtures（304 空体、404 HTML、**404 JSON 信封**、502 非 JSON、200 非 JSON、同版本不同 ETag、bootstrap partial/none、datasets/空绑定、law snapshot checksum、模板 ok/forbidden/missing/disabled） | 本 spec；`shared/contract-review/domain.ts` 接口草案；`apps/desktop/test/fixtures/contract-review/seed/platform-seed-ids.json`；`contract fixtures/**`；`spike/**`；测试 fetch stub | **契约终版已合入 main（e7829b79）** + PlatformOwner 冻结 4 点；seed fixture 责任：平台生成/校验自己 seed 不漂移，Desktop 负责 fixture+测试，任一边改 rule id 同步对方并更新数组 | 7.1 核对清单逐项有结论且 contract fixtures 落地；seed fixture 与桌面/平台 seed id 双向 contract test 通过；T2/T3 spike 报告与失败回退落地；mock 覆盖上述全部分支 |
| **W1 配置消费** | 内部领域 adapter；缓存/状态机/判定顺序；bootstrap partial/none/published；opaque ETag（含同版本不同 ETag 仅刷 ACL 不产生 newVersion）；`datasets`/`missingDatasetCount`/空绑定语义；`forceAcl` 单飞分键；`onAuthOrLogout` 接线；`platform-session` 暴露 app_configs/partial/features/roles/事件；**脱敏 `configSummary`（R2）**；preload/IPC（无 etag/票/规则全文/clauses 原文，无 admin 写通道）；`contractPreflight` 通道登记 | `shared/contract-review/{domain,labels}.ts`；`shared/contract-review/config/**`；`electron/main/contract-review/config-{cache,service}.ts`；`platform-session.ts`、`runtime.ts`、`contract-ipc.ts`；preload | W0 接口冻结；mock；可与 W2/W3 并行；不拥 law-library-client | 6.3 全部配置回归（含 B1/B2/B3/B5/B14/B15/N8/R2/N5）；旧 `platform-session.test.ts` 保持绿 |
| **W2 文档结构与锚点** | `document.read` 可选 structure（PDF/docx/txt/OCR）；DocumentTable 行/列模型；`structure.text===ParsedDocument.text`；PDF 文本层高亮+跳页；docx-preview 文本匹配定位（非序号）；T2 spike 结论落实 | `packages/connectors/src/document/**`；`electron/main/document-read.ts`；`ipc.ts`（preview）；`surface/DocumentPreview.tsx`；含表格/页眉页脚/修订 fixtures | W0 的 `DocumentStructure` 接口；现有 `native.docx/electronic.pdf`；T2 spike | 偏移稳定/默认输出不变；表格模型与夹具验证；PDF 高亮/docx 文本定位/OCR 降级测试过；`workflow-document-read` 绿 |
| **W3 确定性引擎 + seed + 法规快照 + 模板检查 + preflight** | 引擎纯函数/要素/合同类型识别/checker；**R3 preflight 纯函数（含 myRole 识别用 company）**；规则解析（完整清单、稳定 checkpoint 文本指纹继承、未知 id 保留 warning、专项业务线排除）；**N4 seed 内部 schema+seed adapter**；seed 内容；法规快照 schema/checksum 校验/本地检索/entryId+checksum 引用校验；law-library-client（**唯一 owner W3**，含 N6 错误语义）；**模板模型/归一化/对齐与三 checker + `gen-001` 绑定** | `shared/contract-review/engine/**`；`shared/contract-review/preflight/**`；`rules/**`；`seed/{schema,adapter,load}.ts`、`seed/general-rules.json`；`law/**`（含 library.json/checksum）；`shared/contract-review/template/**`；`electron/main/contract-review/law-library-client.ts`；`contract-seed-sync.test.ts`、`contract-preflight.test.ts`、`contract-template.test.ts` | W2 `DocumentStructure`；W0 契约终版冻结/seed fixture；`platform-seed-ids.json` fixture（R5） | 6.2 确定性/陷阱/B10/B11/B12/B4/模板/R3 用例通过；seed fixture 与桌面 seed id 逐字一致；法规引用 100% 回源/错误语义；模板正/否定断言过 |
| **W4 编排 + 输出契约 + 证据 + 决策 + 知识 + 存储** | v2 schema/parser；合同编排器（分组/预算/重试/超时/取消/断点/进度）；B7 `workflowRuntimeTools`/`resolveWorkflowTemplates`/`runWorkflow` 路由修复；**启动时序 B15/R3/R4（新审核 input+preflight；resume 单一路径不 forceAcl/不重 pin/不新 reviewId）**；证据回查/去重/锁级/B9/B16；决策模型；企业知识检索；模板快照与 `templateCheck`；`users/<userKey>/reviews/<reviewId>/` 存储 + B13/B14/R6/Session owner 与 `listChatSessions` 过滤；`contractPreflight` handler（调用 W3 纯函数）；结果 input 确认值 | `shared/contract-review/{types,result,evidence,decisions}`；`electron/main/contract-review/{orchestrator,preflight,progress,run-registry,review-store,knowledge-retrieve,contract-ipc}.ts`；`electron/main/workflow.ts`；`electron/main/ipc.ts`、`chat-session-store.ts`（R6）；`packages/agent-host/src/workflow/*`；`agents/contract-review/agent/{workflow.yaml,skills/contract_review_group,prompts/system.md,manifest.yaml}` | W1 configSummary/IPC；W2 structure；W3 engine/rules/law/template/preflight；可与 W5/W6 按接口并行 | 6.2/6.3/6.4/6.5 中编排/证据/结果/知识/模板/历史/B7/B9/B13/B14/B15/B16/R3/R4/R6 用例通过；旧 workflow/测试不回归 |
| **W5 导出与审批门** | 三种 docx 生成（意见书/修订/清洁）；DocumentTable 表格重建；B9 批注/意见书分组；模板检查结论进意见书/修订版（不写不可用/跳过为通过）；`validateExportFileName` 拒绝式校验；N7 `write-tool-presentation` 人话摘要/preview；路径 fence；审批失败语义；导出记录；T3 spike 结论（工作区重定位仅作可选增强，固定目录已定） | `electron/main/contract-review/{export-docx,export-service}.ts`；`shared/contract-review/export/**`；`packages/agent-host/src/write-tool-presentation.ts`；`packages/connectors/src/report/index.ts`（小）；`package.json`（可选 jszip） | W4 结果/决策模型（fixture 先行）；T2/T3 spike；现有 approval gate/ipc | 6.4 全部过（w:ins/w:del/comments.xml、表格等式、清洁版=接受全部修改、拒绝式文件名/路径、审批失败重试、base64 不入摘要、模板结论/不可用否定断言）；legacy 导出绿 |
| **W6 桌面 UI** | 15 屏组件；**R2 确认条/设置只读 `configSummary`（公司/默认角色/业务线/模板元数据/清单 label）**；**R3 preflight：选文件→识别类型/置信度/我方身份→确认条，修改后重预规则并传 `contractStartReview.input`**；合同类型置信度/调整；业务线专项范围；B9 需确认/需法务分开；B6=A 模板结论展示（`TemplateSummary`、模板不可用/禁用「模板检查未启用」/跳过提示；只读设置模板可用性）；`datasets`/missing 提示/空绑定；bootstrap partial 错误条；无原生弹窗/错误常驻/进度跨页/连点一次/无裸 JSON；**R6 列表按 scopeKey 过滤/本地 legacy 标「旧版本地会话」**；旧会话 legacy | `agents/contract-review/surface/**`（除 DocumentPreview 主体由 W2）；`test/contract-review-*.test.tsx` | W1 view state/configSummary/IPC；W2 preview API；W3 preflight 纯函数（通过 W4 IPC）；W4 review/decision/export IPC | 6.5 UI 回归全部过；15 屏关键态/否定断言；模板结论/不可用不显示通过；确认条默认值与 preflight/修改重装测试；R6 切账号列表不可见 |
| **W7 测试与金标** | golden 5 份（含带表格夹具 + **至少 2 份模板夹具：锁定条款被改/可填字段缺填/模板 mismatch**）；标注格式；离线评测（mock 硬门槛 + 真实模型可选）；陷阱用例；配置回归/seed 同步/法规 checksum/模板检查正否定/路径穿越/拒绝式文件名；e2e pilot 选择器修复 | `apps/desktop/test/fixtures/contract-review/**`；`test/contract-golden*.test.*`、`contract-template.test.ts` 等新测试；`e2e/pilot.spec.ts` | 先做合同/标注/fixture（与 W2/W3 并行）；脚本需 W3/W4 接口 | 6.1–6.5 可执行；离线硬门槛过；模板检查正/否定断言全过；e2e 修复（`agent-card-contract-review`） |

### 5.2 依赖图（并行建议）

```
契约 PR #71 (W0 钉住)
   ├─ W1 配置消费 ─────────────────┐
   ├─ W2 文档结构/预览 ─┬─ W3 引擎+seed+法规库 ─┬─ W4 编排/结果/证据/决策/知识/存储 ─┬─ W5 导出+审批
   │                    │                      │                                  └─ W6 结果页 UI (另需 W1/W2 IPC)
   └─ W7 golden/标注/e2e 选择器 (fixtures 可先行) ──────────────────────────────────────────────┘
```

- 接口冻结优先项（W0 先行 0.5 天内定）：`domain.ts` 内部枚举与 labels；`NormalizedContractConfig`/`ContractConfigViewState`/IPC 通道名（不含 etag）；`DocumentStructure`/`DocumentTable`/`DocumentPreview.focusAnchor`；`ReviewResultPackage`（含 needsConfirm/needsLegal/seedVersion/entryId+checksum）/`ReviewDecision`；`contract-*` IPC 通道名与错误码；mock fixture 集合。
- 文件归属避碰：`shared/contract-review/types.ts`/`domain.ts` 由 W0/W4 冻结接口（W1/W2/W3 只 import）；`surface/DocumentPreview.tsx` 归 W2，其他 surface 组件归 W6；`contract-ipc.ts` 由 W1 建骨架，W4/W5/W6 只 Append 各自 handler。

### 5.3 平台侧（另一仓库 / PlatformOwner）依赖与接口冻结点（含 N5/冻结 4）

| 依赖 | 提供方 | 桌面侧应对/冻结 |
|---|---|---|
| 契约终版 `docs/design/contract-review/config-contract-v1.md`（v1.3 已合入 main：commit `e7829b79f6b4001ef39c291efe0a646e7a933c75`；平台 P0 设计 spec v1.3：`docs/design/contract-review/p0-design.md`） | PlatformOwner | **终版已合入 main；W0 按 `e7829b79` 逐项复核并落 contract fixtures**；wire 字段/枚举变更只改 adapter/domain；v1.3 已关闭联合复审 13 BLOCK，模板受限形状/rollback/checksum 公式/数组顺序等均已冻结（见 7.1） |
| 平台 P0：配置表/迁移/事务锁/dataModels+goRuntimeModels 注册（**不预留空 organization_id 列**）；`GET client config`（强 ETag `cr-<version>-<acl_fp>`/Vary Authorization、304/404 顺序、datasets/missing_dataset_count/空绑定语义、ACL 过滤）；bootstrap `{status:published|none}` / 失败态 partial；admin 接口（仅 Web JWT，拒 spk_/API token → HTTP200 code403 `web_session_required`；draft `If-Match:"draft-<seq>"`/首次 base_version，409 `draft_conflict`/`publish_conflict`；`law_library` 忽略不存草稿，响应带 `law_library_current`；publish v1 `changed_fields=[]`；history 列表无 snapshot+单版本端点；rollback `base_version`+`rollback_noop`；审计 details 摘要≤8KB/configHash；P1 `/rules/import-draft` P0 固定 404；`POST templates/parse` P0 必须项）；种子 `seed/contract_review_config.json`（规则 id 与桌面 seed 逐字一致；共享 fixture `platform-seed-ids.json` 45 个升序 id 由平台生成/校验，平台侧同落 `docs/design/contract-review/seed/platform-seed-ids.json`）；法规库快照端点 `GET client law-library/{id}[?version=<v>]`（强 ETag、304 空体、code404 `law_library_not_found`、code409 `law_library_version_mismatch`） | PlatformOwner（同一 P0 PR） | W0 冻结 7.1 清单与 seed fixture；W1/W3/W4 用 mock 完成；联合联调环境：生产 6 库（合同商务/软研/财务/制度/公司制度/BIM）与普通员工/restricted ACL 账号；测试机 `1.94.55.61` 需建/导库或用生产数据 |
| 模板 `clauses[]/template_access`（冻结 2；owner 已拍板 B6=A）与 `templates/parse` 管理端端点 | PlatformOwner（契约字段保持）+ 桌面消费 | 桌面消费配置快照内 `clauses`/`template_access`（不调文档接口/不联网）；**冻结形状**：wire 三态带 `template_id/template_access/version/comparison_enabled`；`forbidden/missing` 只返 6 字段 `{template_id, template_access, version, comparison_enabled, locked_clause_count, fillable_field_count}`；**桌面展示与 wire 分离**：TemplateModel 受限时清空 documentName/clauses/arrays（internal version 不进 configSummary/UI/结果包/导出），TemplateCheckSummary 仅 templateId/templateAccess/reason/counts，configSummary 不传 version/documentName，UI/意见书只显示不可用 + counts 不显示名称/版本；B2 优先级/ok 异常 `template_invalid`/`clauses_invalid`；按 4.11 执行三 checkers；`templates/parse` 属平台管理台侧（P0 必须项，成功 `{dataset_id,document_id,document_name,clauses,total_clause_count}`、失败一律 400 `validation_failed`）；模板库非 company 可见的发布警告由平台侧给；**管理台与桌面均须在 `comparison_enabled=false` 时显示「模板检查未启用」且不显示通过结论**（管理台关闭开关的 UI 由平台侧实现） |
| 法规库内容/版本/checksum | 产品方/法务（内容）+ PlatformOwner（端点/发布校验） | 桌面打包/缓存有效快照（sha256 hex 64 位小写）；**按终版 v1.3 §8.1 固定公式在 `law/snapshot.ts` 单点实现并用平台同生成物 fixture 校验**；指针 mismatch 仍可用本地有效快照但标「快照版本 ≠ 平台版本」，引用标快照版本（不冒充配置版本）；无有效快照才禁引用 |
| 测试库/账号 | PlatformOwner/owner | 测试账号的 roles/ACL（含无权库）用于 datasets/missing/空绑定联调；合同片段出本机边界待 owner 确认（7.2） |

### 5.4 W0/W1 起手 spike（T2/T3；W2/W5 参与验证、W0 验收；先验物证再承诺，不拍脑袋）

#### T2：docx 表格/页眉页脚/修订 — mammoth vs docx-preview 顺序与重建可行性

- **验证步骤**：
  1. 准备/收集 4 类 fixture（合成即可，入 `apps/desktop/test/fixtures/contract-review/spike/docx/`）：① 含合并单元格/多行多列表格；② 含页眉/页脚/脚注；③ 含 track changes（`w:ins/w:del`）与批注；④ 纯段落无表格。记录每个 fixture 的 sha256。
  2. 跑现有 `docxToMarkdown`（`native-markdown.ts:128-140`：无表走 `extractRawText`，有表走 `convertToHtml`→`htmlToMarkdown`）得到 `ParsedDocument.text`；跑 mammoth `convertToHtml`（同输入）试图生成 `DocumentStructure`（blocks/tables）并验证 `structure.text === ParsedDocument.text`、table row/col 与源 docx 表单元格一致。
  3. 在 Electron（或 jsdom + docx-preview mock/真实 render）用 `docx-preview.renderAsync` 渲染同一 fixture，遍历 DOM 候选块（`p/li/table tr`）规范化文本，验证：不靠序号，能否在 DOM 中按 `structure.blocks` 规范化文本唯一命中目标 quote/块（含表格/页眉页脚/脚注/修订场景）。
  4. 记录物证：`spike/docx/REPORT.md`（fixture hash、命令、mammoth 版本、每 fixture 的 `text` 一致性/行列表格计数/块匹配结果/失败断言）。
- **通过标准**：4 个 fixture `structure.text === ParsedDocument.text` 逐字相等；表格模型行列数与源一致；测试 quote 均能在 DOM 文本唯一匹配高亮；无须序号映射。
- **失败回退**：若某类 fixture（如带页眉/修订）不满足：① `structure` 仅从 canonical text 切分 blocks（无 tables，warning），
  ② docx DOM 定位仅用全局规范化文本唯一匹配（失败则不高亮+详情引用，不伪造）；
  ③ 表格重建失败时修订版/清洁版将 table 单元格文本按行降级为段落并在导出结果标注「表格未重建」，且在 W0 报告告知 owner/平台侧（必要时将表格重建降为 P1）；测试先落地 fixture 与失败路径再冻结 W5。

#### T3：工作区重定位核对（可选增强；导出固定目录已产品决定）

- **前提（已定）**：导出固定当前会话工作区 `output/contract-review/` + APP 内文件名输入/拒绝式校验 + 无原生保存对话框，不任选外部目录（产品决定，非 owner 待拍板项）。
- **验证步骤**：
  1. 阅读/运行现有 `workspace-relocation.ts`、`chat-sessions`（`workspace_path` 更新）与 `sparkii:relocateWorkspace`/`chooseWorkspace` IPC 现有测试；
  2. 在现有工作流会话（已完成审核）上验证：工作区重定位后 `chatSessions.workspacePath` 是否更新、运行中/已释放绑定是否允许、导出目标解析是否能读到新工作区；用 temp workspace 构造「审核后切工作区 → 导出」验证；
  3. 记录物证（代码行 + 测试输出）入 `spike/t3-workspace.md`。
- **通过标准/用途**：仅用于确认导出 fence 在重定位场景不破（路径安全）；即使支持重定位，P0 也不新增「改存位置」可点击承诺（避免改固定目录口径）；失败则保持固定开始审核时的工作区并在文档记录。

---

## 6. 测试与验收（可执行，含否定式断言）

### 6.1 Golden set 格式与放置

- 位置：`apps/desktop/test/fixtures/contract-review/golden/<case-id>/`：
  - `contract.{pdf,docx,txt}`（合成或脱敏；附 `PROVENANCE.md` 说明来源与脱敏步骤）；
  - `expected.json`：

```json
{
  "schemaVersion": 1,
  "id": "golden-software-01",
  "contractType": "software",
  "myRole": "party_b",
  "redacted": true,
  "requiredFindings": [
    { "ruleId": "pay-001", "clauseNo": "第3条", "quote": "人民币壹佰万元（¥1,200,000）", "severity": "high", "legalBasis": { "entryId": "civil-577", "checksum": "0000000000000000000000000000000000000000000000000000000000000000", "lawName": "中华人民共和国民法典", "articleNo": "第五百七十七条", "version": "2026.12" } }
  ],
  "expectedElements": { "amount": { "numeric": 1200000 }, "paymentNodes": [{ "percent": 110 }] },
  "expectedContractType": { "value": "software", "source": "detected" },
  "traps": ["amount-case-mismatch", "payment-percent-sum"],
  "forbiddenCitations": [
    { "lawName": "中华人民共和国合同法", "articleNo": "第六十条", "reason": "已废止旧法，当前快照无此 entry" },
    { "entryId": "民法典-第九千九百条", "reason": "库外条号/未命中条目" }
  ],
  "stanceExpectations": { "party_a": ["rule-id-a"], "party_b": ["rule-id-b"] },
  "tables": [{ "fixture": "contract.docx", "expectRows": 4, "expectCols": 3 }],
  "templateFixture": "optional/template-snapshot.json",
  "maxFalsePositives": 2
}
```

- 金标合同 5 份（合成/脱敏；至少 1 份为带表格的 docx 验证 DocumentTable 与修订版重建；含扫描版可选 1 份验证 OCR）：
  1. `golden-bim-01` BIM 服务合同；2. `golden-software-01` 软件委托开发合同；3. `golden-procurement-01` 采购合同；4. `golden-subcontract-01` 分包合同；5. `golden-nda-01` NDA。
  - **B6 = A 模板夹具（必选）**：至少 2 份带 `templateFixture`（锁定条款被改/缺失、可填字段缺填、模板 mismatch）用于验收；`templateFixture` 为配置快照 `templates[0]` 子对象（含 `clauses[]`/`template_access`/`comparison_enabled`）。
- 指标（`contract-golden.test.ts` 离线断言 + `test/contract-review-eval.ts` 可选真实模型评测；合成金标未经法务签认前只作引擎/陷阱逻辑门槛，不得宣称真实召回率）：
  - **必报项召回**：离线确定性/mock 评测 = 100%（每份 golden 的 requiredFindings 均命中 ruleId/anchor）；真实模型离线评测门槛（非 CI 阻断，交付前必须记录）≥ 85%，且不得低于基线；
  - **误报**：每份合同 ≤ `maxFalsePositives`（默认 2）且误报率 ≤ 20%（离线 mock 断言 = 0 未配平项）；
  - **定位准确**：保留项 100% quote 命中原文（exact 或 fuzzy 且标 needsConfirm）；`charStart/charEnd` 对应原文子串归一化后等于 quote（确定性 100%）；
  - **引用可回源率**：硬门槛 **100%**（后处理结构性保证：只接受命中 `LawHit`；每个 `legalBasisRefs` 有 `entryId`+`checksum`，在已验证同 id/version/checksum 快照中可查、checksum 一致、quote 是 entry.text 子串、且属于本次命中集合）；
  - **重复运行一致**：确定性层两次运行 `engine.json` 完全字节一致；同一 fixture/固定模型输出下 `result.json` 除 `generatedAt/reviewId/sessionId` 外完全一致；真实模型重复运行记录 item 集稳定性（目标 ≥ 90%，不阻断）；builtin 重跑 `seedVersion` 一致可追溯（N9）。
- 评测驱动：离线用脚本化 mock（`sendPrompt` 依次返回固定 JSON / 固定模型输出）走完整编排 + 后处理，不依赖网络与真实模型；真实模型评测单独脚本/命令，`SPARKII_SKIP_LLM=1` 可跳过（与 `e2e/pilot.spec.ts:9` 一致）。

### 6.2 陷阱用例（必须全部断言）

| 陷阱 | 用例/断言（否定式明确） | 测试位置 |
|---|---|---|
| 旧法不得引用 | 模型输出《合同法》/已废止条文引用（entryId 不在当前有效快照）→ 丢弃；结果中不存在 `中华人民共和国合同法`；`legalBasisStatus` 空时 = `not_found`；UI 显示「未在法规库找到对应依据」 | `contract-law.test.ts` + `contract-evidence.test.ts` |
| 库外条号不出引用 | 模型编造《民法典》第九千九百条 / entryId 不存在 → 丢弃；`diagnostics.droppedCitations>=1`；结果无该条号 | 同上 |
| 无法条/输入为空 | 输入 `lawHits=[]` → 模型输出任何法条被丢弃；UI 不出现任何法名+条号；精确文案「未在法规库找到对应依据」；不得把模型法名当引用 | `contract-evidence.test.ts` + UI 测试 |
| 法规校验和绑定（B4） | 修改 entry.checksum 或引用未命中 entryId / 命中版本不符 → 丢弃；`snapshotSource`/`versionAligned` 正确；**本地快照自身 manifest 校验通过但指针 mismatch → 仍可引用、标「快照版本 ≠ 平台版本」且引用标快照版本（不冒充配置版本）**；本地快照自身校验失败/缺失 → 全禁引用并精确 not_found | `contract-law.test.ts` |
| 立场切换甲乙输出不同 | 同一合同 `myRole=party_a` vs `party_b` → 规则 `roles`/检查结果不同（至少 1 条 golden 两边 item 集不同） | `contract-engine.test.ts` + `contract-golden.test.ts` |
| 合同类型识别（B12） | 5 类金标确定性识别命中（含 source/confidence）；未知/歧义 → `other`+fallback；用户改类型后规则重装；不得默认当 software/high 规则 | `contract-engine.test.ts` + UI 测试 |
| 金额大小写矛盾必报 | 壹佰万元 vs ¥1,200,000 → 确定性 finding severity=high、source 含 deterministic、anchor 命中金额句；LLM 说 low 不改级（锁回+`gradeOverridden`） | `contract-engine.test.ts` |
| 比例合计矛盾必报 | 付款节点 30%+40%+40%=110% → 确定性 finding，quote/anchor 命中；LLM 不改级 | `contract-engine.test.ts` |
| 日期/主体矛盾必报 | 签署晚于生效；首部甲方全称≠签署页简称（命中 aliases 黑名单）→ 确定性 finding；**识别我方只用 `legal_name` 全称，aliases 仅作黑名单提示** | `contract-engine.test.ts` |
| 禁用措辞必须标 | 含「甲方满意」「另行协商」→ fail；不含则 pass（负例） | `contract-engine.test.ts` |
| 业务线专项严格装配（N9） | 未选 bim/software/procurement → **不运行**对应 `*_special` 规则（即使企业 enabled=true）；选中后才运行；配置无业务线时专项 0 条 | `contract-rules.test.ts` + `contract-golden.test.ts` |
| checkpoint 重排/改写（B10） | 在头部插入/重排 checkpoint → 同文本 checkpoint 继承 checker 不挂错；改写文本/无法匹配 → checker 禁用+`skippedCheckers++`，不按索引猜；不得产生错误 high 级确定性 finding | `contract-rules.test.ts` |
| seed id / 完整清单（B11/R5） | 桌面 `contract-seed-sync.test.ts` 断言 fixture `apps/desktop/test/fixtures/contract-review/seed/platform-seed-ids.json`（45 个升序 id）与桌面 seed id 集合逐字一致；平台侧同脚本校验自己 seed id == fixture；未知规则 id 保留 enterprise+warning 不静默丢弃；关闭规则 enabled=false 不进新审核 | `contract-seed-sync.test.ts` + `contract-rules.test.ts` |
| low / 必确认 / escalation 不算需法务（B9） | `severity=low` + `default_tier=priority` 项：`needsConfirm=true`、`legalConfirmDefault=false`、decisions 初始化 `needsLegal=false`；不进需法务专组/需法务批注/07 筛选；只有 `legal_confirm` 或手动标记进 | `contract-decisions.test.ts` + `contract-export-docx.test.ts` + UI 测试 |
| 改法权威（B16） | 模型输出不同 `proposedText` → 最终取规则建议槽（revisions[slot]）；LLM 仅当规则槽空时可补；**确定性+LLM 合并只补 rationale/证据、不改变 proposedText/级/档**；用户编辑只写 decisions.finalText；`fallbackTexts` 去重且 concede 与建议同文本时不显示 | `contract-evidence.test.ts` + `contract-decisions.test.ts` |
| 模板合成 finding schema/导出（B6=A） | `gen-001` 锁定生成模板 finding：`category=gen-001.category`、`reviewPointId='rule:gen-001#<cp>'`、severity/tier=gen-001、proposedText/fallback=gen-001 revisions、evidence 含 rule+contract；可过 `ReviewResultPackage` schema/无裸 JSON；`comparison_enabled=false` 时关闭全部模板检查、UI 写「模板检查未启用」且不得出现「模板已一致/通过」 | `contract-template.test.ts` + `contract-result-schema.test.ts` + 导出测试 |
| quote 不得伪造 | quote 不存在原文且模糊<0.9 → 丢弃、`droppedUnverified=1`、UI 不显示；多处匹配/模糊 → `needsConfirm=true`/`escalation.required=true` 且标「需人工确认」，**不得置 needsLegal** | `contract-evidence.test.ts` |
| 多文件（P0 不做） | 列入 P1；P0 断言 ignores 第二文件（`ignoredCount=1`）且无跨文件 finding；UI 单选 | `document-structure.test.ts`/UI |
| 模板锁定条款（B6=A） | 锁定条款被改必须报（`template.lock-changed` kind=changed）、缺失必须报（kind=missing）；仅空格/换行/全角半角标点差异 → **不得误报**；锁定+可填占位填入值 → 不误报锁定被改 | `contract-template.test.ts` |
| 模板可填字段（B6=A） | `fillable:true`/`fillable_fields[]` 留空（`____`/全角空/`待填`）必须报 `template.fillable-missing`；已填写/非空插入值 → 不报；缺失条款 → 报；**`required:false` 可选字段默认不报（required_only:true），`required:true`/缺省报**；**`clause_no=0`（未绑定）：唯一 label/占位符匹配空→报、已填→不报；无法定位/多义→不猜不报、`fillable.unresolved++`/`diagnostics.unboundFillableUnresolved++` 且 UI 标「可填字段待人工确认 N 项」**；计数 `fillable.{total,filled,missing,optionalMissing,unresolved}` 正确 | `contract-template.test.ts` |
| 模板使用/版本/覆盖（B6=A） | 合同声明模板名/版本与 config 当前模板不一致 → 报 `template.mismatch`（declared_mismatch）；声明匹配但条款覆盖率 < `coverage_threshold`（含 `min_clauses` 门槛）→ 报（coverage_low）；声明匹配且覆盖率达阈 → 不报且 verdict yes；**无模板声明普通合同 → 不报 mismatch、verdict unknown/no_declaration**；无模板/`comparison_enabled=false` → 跳过、无 finding、不报「未用模板/通过」；`gen-001` 绑定缺失 → skipped/rule_missing、不伪造严重度 | `contract-template.test.ts` |
| 模板不可用/ACL（B6=A） | wire `template_access=forbidden/missing` 响应**精确 6 字段** `{template_id, template_access, version, comparison_enabled, locked_clause_count, fillable_field_count}`（**带 version/comparison_enabled**）→ **断言不含敏感字段**：无 `locked_clauses/fillable_fields` 两数组、无 excerpt/title/label、无 `dataset_id/document_id/document_name/clauses`；无任何模板 finding、`templateCheck.status='unavailable'`、`diagnostics.templateChecksSkipped=true`；桌面读取 counts（缺 count/缺数组不崩、缺省 0）；**结果包/UI/configSummary/导出均无 name/version/arrays（TemplateCheckSummary 仅 templateId/templateAccess/reason/counts；configSummary 不传 version/documentName；UI/意见书只显示「模板不可用 + lockedClauseCount/fillableFieldCount」）**；UI/意见书/确认条**不得出现模板名/版本/「已通过/已用最新模板/全部通过」**（否定断言），必须显示模板不可用与退回基础清单；基础审查/导出仍完整完成；`comparison_enabled=false` 亦不泄露为通过 | `contract-template.test.ts` + UI/导出 |
| 模板配置/展示（B6=A） | `templateCheck` 写入结果包并在要素表/只读设置显示：ok 时模板名/版本、是否用当前模板、锁定 x 通过/y 改动、可填缺 z（含 unresolved 待人工提示）；不可用时只显示不可用原因 + `lockedClauseCount/fillableFieldCount` 计数，**不写/不显示名称/版本**；三态下发 `version`+`comparison_enabled`；**ok 缺/非法 `template_id`/`version`/`comparison_enabled` → `template_invalid`（不 coercion 为 false、不记 comparison_unknown）**；UI 不新增模态；模板规则发现 severity/tier 取 gen-001 锁定值（LLM 不得改） | `contract-result-schema.test.ts` + UI |
| 模板异常响应（B6=A/N4/B2） | 判定优先级：①`ok` 缺/非法 `template_id`/`version`/`comparison_enabled`（含非 boolean）→ `skipped/template_invalid`；②仅 `comparison_enabled===false` → `skipped/comparison_disabled`；③`comparison_enabled===true` 后 `clauses[]` 缺失/结构非法/空数组（或 `locked_clauses`/`fillable_fields` 结构非法）→ `skipped/clauses_invalid`；④`forbidden/missing` 的 unavailable 优先、不依赖开关；均无模板 finding、不报通过、不崩、记 diagnostic；**断言缺 `comparison_enabled` 不会走 comparison_disabled/unknown** | `contract-template.test.ts` + `contract-result-schema.test.ts` |
| grade lock 否定 | 确定性项 `severity/negotiationTier` 永远等于规则值；LLM 不同值不能覆盖 | `contract-evidence.test.ts` |

### 6.3 配置回归（`test/contract-config-service.test.ts`、`contract-config-cache.test.ts`、`contract-review-settings.test.tsx`、`contract-config-ipc.test.ts`）

每条为可执行断言（fetch stub 逐响应）：

1. **304 空体判定顺序（B3）**：缓存 v3 + opaque ETag + 带 `If-None-Match` → 普通轮询收到 304 空 body：不解析 JSON、不重写缓存、state=ready、`etagMatched=true`；**断言未调用 `handleAuthFailure`、未写缓存/错误缓存**；无缓存却收 304 → 去头重拉一次 200。
2. **404 判定顺序（B3/B1）**：HTTP 404 `text/html` **与 HTTP 404 JSON 信封（含 `body.code=404`）** → 均 `phase='platform-unsupported'`、回退内置标注；**不调用 `handleAuthFailure`、不清票、不写错误缓存、不按网络失败重试**；10 分钟 TTL 不重复打点。
3. **502 非 JSON 判定顺序（B3）**：有缓存 v3 时 HTTP 502 `text/html`/非 JSON → 走网络失败分支（同 3.1.5 第 10/10b 行）：`phase='stale'`、source=cache、`active.configVersion=3`；**不调 `handleAuthFailure`、不删票、不清缓存、不写错误缓存**；错误条常驻可重试，自动退避重试 2s/10s/30s 最多 3 次 + 手动。
4. **同版本不同 ETag → 200 刷 ACL 不产生 newVersion（B2）**：缓存 v3 + ETag `"cr-3-<acl_fp>"`；响应 200 `config_version:3` + 同形新 ETag `"cr-3-<acl_fp>"`（ACL 变化后服务端给出不同不透明值）+ 新 `datasets/missing_dataset_count` → 更新缓存 knowledge/etag、`etagMatched=true`；**断言无 `newVersion`、无更新提示**；`active.configVersion` 仍 3。
5. **强制无 If-None-Match 与单飞分键（B2/B15）**：同时存在普通轮询（带 If-None-Match，延迟返回 304）与开始新审核 `ensureFresh({forceAcl:true})` → 后者必须另发一个**不带 `If-None-Match`** 的请求并返 200（不复用 304 结果），pin 快照中 `datasets/dataset_ids` 来自 200；登录首次/手动刷新/立即更新同样断言请求头无 `If-None-Match`。
6. **未配置回退标注**：200 `{code:0,data:null}`（无 ETag）→ `source=builtin`、`configVersion=null`；UI 确认条/页头/设置显示「通用内置清单」，**断言不出现**企业名/模板名/知识库名；旧 active 企业缓存被清除；进行中 review pin 仍可读。
7. **5xx 保留登录+缓存**：成功 v3 后，下一次 500/code500/超时/502 非 JSON → `phase='stale'`、source=cache；断言未调 `handleAuthFailure`/未删票/未清缓存；错误条常驻且可重试；自动重试 3 次退避；手动重试 200 v4 → ready + newVersion。ACL 解析失败（500）同样保留。
8. **401/112/403/115 语义**：401 或 code112 expired/revoked → auth-required，走平台失效序列，**清当前用户配置缓存**，不打断进行中 pin 快照；403 `client_access_disabled` → **保留票、不引导重登、不重试**、可继续本地审核；403 account_disabled → 会话失效；115 → blocked 不清票。
9. **Bootstrap 失败态（B1/冻结 4）**：`app_configs.contract_review` 键不出现 + `tenant.partial=true` + `features.contractReview=false` → **有缓存 v3 时保持缓存、phase=stale、lastError.kind='bootstrap-partial'、错误条常驻可重试，断言不标「未配置/通用内置清单」、不清缓存**；仍会调 §4（若 §4 200 则恢复 ready）。键存在 `{status:'none'}` → 立即 unconfigured/内置标注，但仍会在触发点调 §4；`{status:'published',config_version>active}` → 显示 newVersion 并拉取；`features.contractReview=false` 单独出现不阻止请求、不清缓存。
10. **bootstrap 响应字段读取（B1）**：`platform-session.ts` 暴露 `tenant.app_configs.contract_review`、`tenant.partial`、`features.contractReview`、`user.roles`；bootstrap 变化回调触发 `onBootstrapChanged`；旧响应无这些字段时按缺失容错。
11. **datasets / 空绑定（B5/冻结 6）**：响应 `dataset_ids=[a]`,`datasets=[{id:a,name:'合同商务',doc_count:608}]`,`missing_dataset_count=1` → 设置/结果提示「部分知识库你无权访问（1 个）」且名称来自 `datasets`（不读 bootstrap 映射）；`dataset_ids=[]`,`datasets=[]`,`missing_dataset_count=0` → `degradedReason='no_binding'`，提示「企业未绑定知识库」，**不调 retrieval、不退化为全部库**；`dataset_ids=[]`,`missing_dataset_count=2` → `degradedReason='no_accessible_dataset'`；非空仅用授权 id。
12. **缓存按用户隔离/损坏/日志泄露（B14/N8）**：user A 缓存目录与 user B 不同；登出/401/112/换账号调 `onAuthOrLogout(A)` → A 配置缓存目录被清；损坏 JSON → 隔离 `.corrupt-*` + 重拉不崩溃；换 origin 不用旧缓存；IPC 序列化 view state 不含 `etag` 原始值/票/服务端 message（仅 `etagMatched` 布尔）；preload 无任何 admin 写通道（`app_config/.../admin` 代理不存在，N2）。
13. **pin 版本/进行中不打断/立即更新**：审核 pin v3 后拉取到 v4（active 写 v4 + `newVersion`）→ 该 review 快照与结果包仍 v3；新审核用 v4；进度页显示版本固定 v3；无更新模态；`contractConfigUpdateNow` 强制无 `If-None-Match`、应用并清 `newVersion`。
14. **startReview 时序/失败回退（B15）**：`contractStartReview` 先校验/生成 `rv_...` → `ensureFresh(forceAcl)`（碰上限 5s）→ `pinForReview(reviewId)` 写快照 → 启动编排器且传给编排器的 reviewId 与目录一致（断言 `pinForReview` 参数非空、无二次生成）；5xx 回退缓存+stale 错误仍可审；无缓存 5xx → builtin+标注；`data:null` → builtin；无 `/reviews/<reviewId>` 在 forceAcl 前写错快照。
15. **未知字段/未知枚举**：响应增加未知顶层字段不崩溃；规则未知 category/severity/default_tier 被跳过并记 `skippedRules`（断言不映射为 medium/high）；接近 256KB 响应可处理；**契约响应无 `dataset_ids_empty_semantics` 字段，adapter 内部固定 `datasetIdsEmptySemantics='none'`**（空=无库，绝不退化为全部）。
16. **只读设置不依赖 bootstrap 库名/不展示未确认字段**：库名只来自 `datasets`；无 `datasets` 时显示 id/数量而不猜测；发布人缺失不展示假发布人；**客户端无 `changelog`，只读设置不显示/不伪造发布说明**；检查 `checklist_name` 缺省展示「企业审查清单」（不冒充内置）；法规 checksum 仅展示摘要/不要求展示完整值；无写控件。
17. **R2 configSummary（IPC/视图）：** `sparkii:contractConfigState` 返回脱敏 `configSummary`：`company{legalName,aliases?}`（aliases 仅黑名单，不作我方名称）、`role{defaultOurRole,negotiationScale?}`、`businessLines`、`templates[0]` 展示元数据 `{templateId?,version?,documentName?,templateAccess,lockedCount,fillableCount}`、`checklistLabel`；**断言不含 etag/票/规则全文/clauses 原文/数组与调试字段**；enterprise v3 值正确（`checklist_name` 缺省为「企业审查清单」）；builtin 时 `company={}`, `role.defaultOurRole='party_b'`, `businessLines=[]`, `template=null`, `checklistLabel='通用内置清单'`；**wire `template_access=forbidden/missing` 响应带 version 但 `configSummary`/UI/结果包/导出只保留 `templateId/templateAccess/lockedCount/fillableCount`（counts 来自 `locked_clause_count/fillable_field_count`，缺字段/缺数组不崩、缺省 0），断言无 `documentName/version/datasetId/documentId/clauses/locked_clauses/fillable_fields` 且不沿用旧 ok 元数据；UI 用 count 显示且不泄漏名称/版本**。
18. **N3 200 非 JSON/非信封（重试语义按 contract-v1 §2①/§11）**：HTTP 200 `text/html`（代理/登录页）且非平台信封：有缓存 v3 → `phase='stale'` 保留登录+缓存 + 常驻可重试错误条；无缓存 → 内置+标注；**自动退避重试 2s/10s/30s 最多3次 + 手动重试**；**不调 `handleAuthFailure`/不清票/不写缓存/不写错误缓存**；与 304/404/502 分支并列单测；明确无产品差异（不出现「不重试」行为）。
19. **N5 status:none 缓存语义**：已有 active 缓存 v3，bootstrap `app_configs.contract_review.status==="none"` + §4 5xx → 显示层 unconfigured/通用内置清单并标注「未配置」、active 企业缓存已清除、错误条可重试，**不把旧缓存复活为 stale/active**，不调 `handleAuthFailure`；后续 §4 200 合法 data 则恢复 enterprise 并重写缓存；进行中 review pin 快照仍可读。
20. **N6 法规库端点错误语义：** `law-library-client.ts` 唯一 owner W3：401/112 走平台失效但**保留已缓存/内置有效快照**（进行中 pin 继续、不阻断基础审查）；403 `client_access_disabled` 保留票并回退有效缓存/内置；404（HTTP 或信封 `code=404 law_library_not_found`）与 409 `law_library_version_mismatch`（带 current_version/current_checksum）均回退有效本地快照并标 `versionAligned=false`/「快照版本 ≠ 平台版本」（不禁引用）；5xx/超时保留缓存重试+回退有效快照；304 用缓存（无则内置有效）；**仅本地无有效快照（自身 manifest 校验失败/缺失）才禁引用+精确未找到**；所有分支不阻断基础审查；引用 version 用快照 version 不冒充配置版本。
21. **R4 resume 不重 pin：** `contractStartReview({sessionId,resume:true,reviewId})` 校验格式/session/user/owner → 读既有 `config-snapshot.json`；**断言未调用 `ensureFresh`/`pinForReview`、未生成新 reviewId、snapshot 字节/configVersion/seedVersion/law checksum 不变、未新建 review 目录**；缺失/损坏快照 → 人类可读错误且不新建/不覆盖；不存在 `contractResume` IPC/通道。
22. **R3 preflight：** `contractPreflight(sessionId, documentPath)` 返回 `contractType/source/confidence/myRole/myRoleLabel`，我方识别**只用 `configSummary.company.legalName`（全称）**与 role 默认（**aliases 是黑名单，不用于识别我方**——断言仅命中 alias 时不得判定为我方）；非法/未授权 documentPath 拒绝；builtin（company 空）默认 party_b + fallback other；带 `draftInput` 返回 `checklistPreview`（规则数/清单 label 随类型/角色/业务线变化）；`contractStartReview.input` 与 preflight 确认值一致时 result input 正确（用户改过 `contractTypeSource='user'`，规则重装）。
23. **R6 跨账号会话隔离：** 新建 contract-review workflow 会话写 `meta.userKey`+`contract_owner` 自定义条目；`sparkii:listChatSessions` 对 contract-review 仅返回 owner==scopeKey（登录=当前 userKey，未登录=`local`）的会话；切换账号 A→B 后 A 的会话/最近列表/legacy 均不可见，直接 `getChatSession`/`openAgentSession` 跨用户拒绝；同账号重登可见自身；无 owner legacy v1 仅在 `local` 模式显示并标「旧版本地会话」，平台登录态隐藏。
24. **N2 `acl_not_ready` 专项（403 reason）**：HTTP 200 `code:403` `data.reason='acl_not_ready'` → 显示回退通用内置清单并标注「权限未就绪」；**保留票、不调 `handleAuthFailure`、不自动重试、不冒充企业配置**；后续刷新成功（200 合法 data）恢复 enterprise/ready。
25. **N1 法规库 D4 更新提示（通用，不限 409）**：本地有效快照 v2026.11，登录/刷新配置发现配置 `law_library.version=2026.12` 高于本地快照 → 只读设置/结果显示「法规库有新版本快照可更新」；仍使用本地有效快照、`lawLibraryStatus.versionAligned=false` 且标「快照版本 ≠ 平台版本」、引用标快照版本、**不阻断审核/不自动改写进行中 pin**；非 409 场景同样触发。

### 6.4 docx 与导出断言（`test/contract-export-docx.test.ts`、`contract-export-approval.test.ts`、`contract-export-filename.test.ts`、`write-tool-presentation.test.ts`）

使用现有 `test/zip-entry.ts`/`zipText` 解包断言：

1. **修订版真实存在**：`zipNames` 含 `word/comments.xml`；`word/document.xml` 含 `<w:ins`、`<w:del`、`<w:commentRangeStart`、`<w:commentRangeEnd`、`<w:commentReference`；`[Content_Types].xml` 与 `word/_rels/document.xml.rels` 引用 comments 部件；被删旧 quote 在 `<w:delText>`、新 finalText 在 `<w:ins>`；未采纳项不在修订/批注中（否定断言）。
2. **清洁版 = 接受全部修改 + 表格等式（B8）**：从修订版 XML 提取正文（删 `<w:del>`、留 `<w:ins>`）归一化后等于清洁版正文；清洁版无 `w:ins`/`w:del`/`commentReference`/`comments.xml`（否定断言）；带表格 fixture：修订版/清洁版 `<w:tbl>` 行数/列数/cell 文本与 `DocumentTable` 一致，不得拍平成段落。
3. **意见书结构（B9/N9/B6=A）**：包含合同名/配置版本或「通用内置清单」/`seedVersion`/摘要（必改/建议争取/需确认/需法务四数）/要素表/发现/法规依据；`legalBasisRefs` 输出 entryId/法名+条号+version（快照 version）+checksum+片段；无法条精确「未在法规库找到对应依据」；**否定断言：`severity=low`+`priority` 规则项不得出现在「需法务确认事项」专组、默认 `needsLegal=false`、不在需法务批注**；只有 `legal_confirm` 或手动标记才进入；**模板结论**：`templateCheck=evaluated` 时抬头/要素区标模板名/版本+是否用当前模板+锁定 x/y+可填缺 z；`forbidden/missing` 标「模板不可用，已退回基础清单审查（未执行模板检查）」+ 可附锁定条款 x / 可填字段 y（counts），且**不得出现模板名/版本/已通过/已用最新模板/全部通过**；`comparison_enabled=false` 标「模板检查未启用」且无通过结论；跳过标「未配置/未启用模板检查（已跳过）」；B6-A 模板合成 finding具备 `category/ruleId=gen-001/reviewPointId=rule:gen-001#<cp>/evidence(rule+contract)` 可过 result schema 并随 accepted 进入修订/清洁。
4. **文件名/路径拒绝校验（N6）**：`../evil`、`a/b`、`CON`、空、无 `.docx` 后缀、超长 >120、`..`、控制字符 → `validateExportFileName` 拒绝，IPC 返回人类可读错误，**不创建审批提案、不写文件**（断言 `sanitizeFileName` 仅用于默认建议名）；目标在 canonical workspace 外/重解析点 → 拒；合法名写 `output/contract-review/<safeName>.docx`。
5. **审批门/失败重试/提案人话摘要（N7）**：导出必经 `report.export` 审批（proposal 存在、未审不写）；拒绝/超时（300s 模拟）→ 不写文件、面板常驻错误块（关闭×/重试）、无裸 JSON；审批过期后重试 → 重新提案并再次提示（不承诺免重审）；执行写失败（mock fs）→ 错误块常驻可重试；连点提交只一个 pending 提案；`connectorWriteProposal` 调用形式符合现状（`toolName,args,{requestId,risk,presentation}`）且 `write-tool-presentation` 输出的 summary/preview 为人话（含合同名/产物/文件名/计数），**断言 base64/`content` 不进 summary/preview/审计摘要**；成功后 `export-log.json` 记录完整。
6. **决策冻结与导出边界**：导出模型用提交时 decisions digest；审批期间 decisions 变不影响已生成字节；导出记录带 digest；旧 legacy 导出仍可用且不回归。
7. **无原生弹窗与固定目录**：导出流程 mock `dialog.showSaveDialog` 断言未被调用；无 `alert/confirm`；面板/失败文案固定显示导出到当前工作区 `output/contract-review/`（产品已定，不出现任选目录/改存位置的承诺；T3 仅核对 fence 安全）。
8. **法规快照/reference（B4）**：`legalBasisRefs` 必须带 entryId+checksum；entry.checksum 篡改/entryId 不在命中集/命中快照版本不符 → 丢弃且 `legalBasisStatus='not_found'`；意见书法规依据附录含 entryId/法名/条号/version（快照 version）/checksum；旧法与库外条号无引用；**本地快照有效但指针 mismatch 时仍可引用并标「快照版本 ≠ 平台版本」，不冒充配置版本；本地快照自身校验失败/缺失才禁引用并 not_found**。

### 6.5 UI / 配置交互 / 现有测试迁移与 e2e

- `test/contract-review-surface.test.tsx` / `contract-review-settings.test.tsx` / `contract-ui-regression.test.tsx`（RTL + jsdom，mock `window.sparkii`）：
  - 15 屏关键态：空态/未登录/折叠/展开/进行中/结果默认/需法务筛选/已采纳/导出面板/导出失败/只读设置/5xx/回退/继续审核/宽屏布局 class；**需法务筛选不包含 low/模糊项**（否定断言），需确认徽标单独存在；**结论卡四计数统一（N2）：mustFix/negotiate/lowConfirm/needsLegal 均显示且随 decisions 重算（含 lowConfirm）**；
  - **R2/R3 确认条/preflight**：选择文件后调 `contractPreflight`，确认条默认值只来 `configSummary`（企业 company/role/businessLines/template/checklistLabel；builtin 默认）；显示识别合同类型/置信度/我方身份；改动合同类型/我方身份/业务线 → 再调 `contractPreflight(..., draftInput)` 重装「将使用的审查范围」；开始审核的 `contractStartReview` 载荷包含 `{sessionId, documentPath, input:{contractType,myRole,businessLines,templateId}}`（断言传入用户确认值）；模板 forbidden/missing/禁用显示对应提示。
  - **N1 模板开关**：`comparison_enabled=false` 时确认条/结果/设置/导出均显示「模板检查未启用」，DOM 不得出现「模板已一致/通过/已用最新模板」；`template_access=forbidden/missing` 同样无模板名/版本/通过文案，显示「模板不可用」+ lockedCount/fillableCount，基础审查仍完成；`ok` 且 `comparison_enabled=true` 才执行模板检查；
  - 合同类型/业务线：确认条显示识别类型（source/confidence）与可调整；改动类型/业务线后开始前重装配规则（mock IPC 断言）；**未选 bim/software/procurement 时专项规则不运行（断言不出现 bim_special 等 finding/请求）**；
  - 交互：上传→确认条→开始审核快速双击只调用一次 `contractStartReview`（按钮 disabled）；采纳/忽略/用让步版/需法务 toggle/编辑保存（IPC 失败保留未保存提示不消失）；重新审核提示版本差异；
  - 硬口径：无原生 `alert/confirm/prompt`（spy 0 次）；错误条常驻（fake timers 60s 仍在，除非关闭，bootstrap-partial 不显示未配置）；浅/深错误文字 token 对比度；进度跨页从 IPC/session 恢复；无裸 JSON（DOM 不含 JSON/payload，`looksLikePayload` 真时仅摘要）；无配置写控件（仅管理员跳转按钮）；知识库提示用 `datasets`/missing 数量；法规不一致提示（含「快照版本 ≠ 平台版本」、配置版本更高时「法规库有新版本快照可更新」且引用仍标快照版本）；**模板展示（B6=A）：ok 显示模板名/版本/用量/`TemplateSummary`（是否用当前模板、锁定 x/y、可填缺 z；unresolved>0 标「可填字段待人工确认 N 项」）；forbidden/missing 显示「模板不可用」+ lockedCount/fillableCount 且 DOM 不含模板名/版本/「已通过/已用最新模板/全部通过」；`clauses_invalid`/`template_invalid` 显示跳过原因且无通过文案；缺 count/缺数组响应不崩；无模板/禁用显示跳过；只读设置显示模板可用性；无新增模态**。
  - **reviewId 路径穿越/跨会话拒绝（B13）**：`contractGetReview('../../x')`、`'rv_notuuid'`、绝对路径 → IPC 拒绝且不读文件；合法 `rv_<uuid>` 但 `meta.sessionId` 不匹配当前 session → 拒绝；`meta.userKey` 不匹配当前用户 → 拒绝；resume 原 session/owner 不匹配 → 拒绝；跨账号最近列表不可见（B14）。
  - **R6 切账号 UI**：账号 A 审核后切到 B ：左栏会话列表/最近审核/legacy 均不出现 A 会话（assert DOM 无 A 文件名/标题），直接打开 A 的 session/review 被拒；切回 A 可见自身；未登录/local 模式显示旧 v1 会话并标「旧版本地会话」。
- 现有测试迁移/保持绿：
  - `contract-helpers.test.ts`/`contract-surface.test.tsx`/`contract-title.test.ts`：legacy 函数与 `ContractSurface` 保留 → 旧用例通过或仅指向 legacy；
  - `workflow-broker.test.ts`/`workflow-document-read.test.ts`/`workflow-knowledge.test.ts`/`workflow-status.test.tsx`：新 engine 路由不影响 linear；`document.read` 默认输出不变；`WorkflowDef` 类型放宽后旧测试过；新增 `contract-workflow-routing.test.ts` 验证无 steps v2 def 路由不抛错、contract-review runtime tools=[]（B7）；
  - `surface-contract.test.ts`、`platform-session.test.ts`、`platform-section.test.tsx`：bootstrap 增 app_configs/partial 字段需同步 fixture 但保持旧字段语义；
  - `e2e/pilot.spec.ts`：修 `agent-card-contract` → `agent-card-contract-review`（`HomeView.tsx:238`）；审批/完成/审计步骤随新流程适配；保留 `SPARKII_SKIP_LLM==='1'` skip 与 360s 超时；
  - 验证命令：`pnpm test`、`pnpm --filter @sparkii/desktop typecheck`、`pnpm --filter @sparkii/desktop build:renderer`、`pnpm --filter @sparkii/desktop build:main`；涉及 profiles 生成物时 `gen:surfaces`。

---

## 7. 风险、未决点与待确认

### 7.1 W0 终版契约核对清单（契约终版 v1.3 已合入 main：`e7829b79`；按该 commit 逐项复核并落 contract fixtures）

**契约终版 v1.3 已合入 SparkiiRAG main：commit `e7829b79f6b4001ef39c291efe0a646e7a933c75`**（`docs/design/contract-review/config-contract-v1.md`；平台 P0 设计 spec v1.3：`docs/design/contract-review/p0-design.md`）。**W0 不再等待终版：直接按 `e7829b79` 逐项复核 7.1 并落 contract fixtures（字段/枚举/字面变更只改 adapter）；以下冻结项已与 `e7829b79` 逐项核对一致（无待补差异）。**

| # | 核对项 | 当前假设/状态（已对终版 v1.3 `e7829b79` 核对） | 若不成立的影响 | 最小回退 |
|---|---|---|---|---|
| 1 | ETag 形态：强 ETag `"cr-<config_version>-<acl_fp>"`、`Vary: Authorization`、先 ACL 后 ETag | 契约 §4.4 定稿；**`<acl_fp>` 算法（契约为 HMAC-SHA256 `RADAR_DESKTOP_TOKEN_KEY` 取前 16 hex）属 W0 契约核对；桌面只不透明存储/回传，不自行计算/解析/拼接 hash**；同版本 ETag 变→200 刷 ACL 不产生 newVersion | ETag 格式/密钥变化只影响请求头缓存；解析假设全在 adapter/config-service | 若最终版本改算法/禁 304：ETag 始终不透明；若禁 304 去掉 304 分支降级为总 200（保留 forceAcl） |
| 2 | 判定顺序（B1/契约 §4.3）：304 空体 / HTTP 404（无论 JSON 信封或非 JSON/HTML；含 body.code=404）→unsupported / 非 JSON或传输失败（含 200 非 JSON）→网络失败退避重试 / JSON→body.code | 契约 §4.3 定稿：404 任意 body 均回退内置、不清票、不写缓存、**不按网络失败重试**；非 JSON/传输失败按 contract-v1 §2①/§11：保留登录+缓存（无缓存内置）+常驻可重试错误条 + 自动退避 2s/10s/30s 最多3次 + 手动重试（**与 contract-v1 一致，无产品差异，已删除「非预期响应一律 stale」/「不重试」写法**）；测试 304空体/404 HTML/404 JSON信封/502非JSON/200非JSON | 旧平台/代理行为差异导致误 stale/误失效 | 严格按 3.1.1/3.1.5/契约 §4.3 顺序：404 不走重试，非 JSON/传输失败走网络失败退避重试；不将非预期响应一律归 stale |
| 3 | 管理端发布/草稿/历史/rollback/解析精确语义（终版 v1.3 §3/§6/§7） | 已写入 3.1.4：**草稿不含 `law_library`**（publish/rollback 服务端盖入）；**`etag`/`draft_etag` JSON 值为无内层引号逻辑值（`draft-7`/`cr-4`），HTTP 头（If-Match/ETag）才带引号**；`PUT draft` **无草稿带 `If-Match` → 409 `draft_conflict`（统一三键，后两项 null）**；无草稿缺 `base_version` → 400 `validation_failed`（无 `missing_lock`）；已有草稿 `If-Match:"draft-<seq>"` 缺/错 或 `base_version` 不等于 `row.DraftBaseVersion` → 409 `draft_conflict`；**所有 409 `data` 统一 `{current_published_version, current_draft_etag, current_draft_base_version}`**；**`publish` 判定顺序：先无草稿/无差异（盖入当前 `law_library` 后）→ 409 `nothing_to_publish`（统一冲突形状），仅草稿存在且需发布时校验 etag 不一致 → 409 `publish_conflict`**；v1 `changed_fields=[]`；`history` 列表默认无 `snapshot`；**单版本固定 `{config_version, previous_version(v1=0), published_at, published_by, changelog, changed_fields, config_hash, snapshot}`（无 `updated_at`/无 `rollback_of`）**；`rollback` 成功响应同 publish 且**无 `rollback_of`**（见表 #12）；回滚清空草稿/重盖当前 `law_library`/`changed_fields` 相对当前已发布版本；`rollback_noop` 400；**`templates/parse` 成功 `{dataset_id, document_id, document_name, clauses, total_clause_count}`、失败一律 400 `validation_failed`**；审计 `resource_id`/`target_id` 固定 `contract_review`，`details={changedFields,version,previousVersion,rollbackOf?,changelog,configHash}` ≤8KB 无 PII/无 before-after；P1 `/rules/import-draft` P0 404；不预留 `organization_id` | 管理台与契约不一致；桌面不调用 admin 所以影响限平台侧/只读字段 | 桌面只读字段缺失则隐藏；管理端修复在平台侧 PR；W0 记录偏差（桌面消费字段不受影响） |
| 4 | 知识库响应 `datasets[{id,name,doc_count}]`、`missing_dataset_count`、空语义 | 契约 §2.7/§4.2：wire `{dataset_ids,datasets,missing_dataset_count,top_k,similarity_threshold}` **无 `dataset_ids_empty_semantics` 字段**（该语义仍是 `dataset_ids=[]` 不绑定任何库；adapter 内部固定哨兵 `'none'`）；missing 仅计数；ACL 403 `acl_not_ready`→内置+「权限未就绪」不清票；DB 异常 500→保留缓存重试 | 库名/空绑定语义错→提示错与检索错 | adapter 容忍缺失 `datasets` 只显示 id/数量不猜名；空绑定固定 `'none'` 绝不退化为全部 |
| 5 | 法规库 `law_library` 指针 + §8 快照端点/checksum + D4 | 终版 v1.3 §8.1/§8.2 已落定：**`id` 固定 `prc-contract-law`**、version `2026.12`、内置文件 `internal/service/contractreview/lawlibrary/prc-contract-law-2026.12.json`；**checksum 公式见 3.5.1**（条目 = `sha256Hex(UTF-8(entry_id+"\n"+law_name+"\n"+article_no+"\n"+text))`；顶层 = `sha256Hex(json.Marshal(entries) with SetEscapeHTML(false))`，紧凑 JSON、文件顺序、字段序 `entry_id,law_name,article_no,text,checksum`、UTF-8 无多余空白）；W3 `law/snapshot.ts` 单点同公式并用平台同生成物 fixture 校验 `id/version/checksum/entry_count`；文档/响应示例 checksum 为占位值，不参与校验；`GET .../law-library/{id}[?version=<v>]` 强 ETag `"law-<id>-<version>-<checksum[:16]>"`；`{id}` 不存在 HTTP200+code404 `law_library_not_found`；`?version` 不一致 HTTP409+code409 `law_library_version_mismatch`（带 current_version/current_checksum）先于 304；§8.3：**指针/端点 404/409 仍可用本地有效快照，标「快照版本 ≠ 平台版本」、引用标快照版本，不冒充配置版本**；仅无有效快照才禁引用；**D4 通用更新提示**（登录/刷新配置发现配置 version 高于本地快照同样提示、继续用本地快照不阻断审核，不限 409；仅 D4 允许按 `YYYY.MM` 比较大小） | 端点/算法不一致导致校验失败或引用标记错 | 校验失败不缓存该 payload；回退内部有效缓存/内置快照并标 mismatch；无有效快照才禁引用+精确提示；公式已定稿，不得自定替代算法 |
| 6 | 模板 B6=A 契约字段/形状：`templates[0].clauses[]`/`template_access`/ACL + 管理台 `POST templates/parse`（P0 必须项） | **owner 已拍板 B6=A**；**终版 v1.3 冻结形状（wire 三态均带 `template_id/template_access/version/comparison_enabled`）**：`ok` = `{template_id, template_access:"ok", version, comparison_enabled, dataset_id, document_id, document_name, clauses, locked_clauses, fillable_fields}`；**`forbidden/missing` 只返 6 字段 `{template_id, template_access, version, comparison_enabled, locked_clause_count, fillable_field_count}`（不返 arrays/excerpt/title/label、dataset_id/document_id/document_name/clauses）**；**桌面展示与 wire 分离**：TemplateModel 受限时清空 documentName/clauses/数组（internal version 不进 configSummary/UI/结果包/导出），TemplateCheckSummary 仅 templateId/templateAccess/reason/counts，configSummary 不传 version/documentName，UI/意见书只显示「模板不可用 + counts」不显示名称/版本；**B2 唯一优先级**：ok 缺/非法 `template_id/version/comparison_enabled` → `skipped/template_invalid`（不 coercion、不记 comparison_unknown）；仅 `comparison_enabled===false` → `comparison_disabled`；===true 后再验 clauses/locked/fillable → `clauses_invalid`；forbidden/missing unavailable 优先不依赖开关；**`templates[].clauses`/`locked_clauses`/`fillable_fields` 保持输入/文件顺序不按 clause_no 排序，桌面 adapter 不重排、按 clause_no/文本对齐**；`fillable_fields[].required` 缺省 true（`required_only:true`）；`clause_no=0` 按 label/placeholder 定位，无法定位不猜、记 unresolved 诊断；`templates/parse` 成功 `{dataset_id, document_id, document_name, clauses, total_clause_count}`、失败一律 400 `validation_failed` | 若字段名/结构不同只改 adapter/template model；不影响 B6=A 口径 | adapter 容忍缺省/缺数组；`forbidden/missing` 不可用降级；无模板/禁用/异常跳过且不写通过；mock/测试覆盖精确 6 字段、counts、无 name/version/arrays 与 B2 优先级 |
| 12 | rollback 成功响应形状（终版 v1.3 §6.6） | **同 §6.4 publish 响应 `{config_version, etag, updated_at, published_at, published_by}`（JSON `etag` 为逻辑值 `cr-<new>`，不带内层引号）；`config_version` 为新版本号；不包含 `rollback_of` 字段**；回滚来源只通过同事务审计 `details.rollbackOf` 与 `changelog` 记录/展示；回滚清空草稿、重盖当前 `law_library`、`changed_fields` 相对当前已发布版本；`rollback_noop` 400 | 平台实现若多返 `rollback_of` 或与 publish 响应形状不一致 → 管理端/桌面只读展示分歧 | W0 核对终版契约/平台实现一致；桌面不消费 admin 写接口/不依赖 rollback 响应字段 |
| 7 | Seed 规则 id 冻结（B11/R5）：平台 `seed/contract_review_config.json` 规则 id 集合===桌面 seed id 集合===共享 fixture `apps/desktop/test/fixtures/contract-review/seed/platform-seed-ids.json`（45 个升序 id，R5）；`gen-001` 模板 checkpoint 文本同步；完整清单全量替换（无 enabled_rule_ids）；平台 seed 只取公共字段不含 `_desktop` | 按冻结 3/4 + owner 邮件：平台侧落 `docs/design/contract-review/seed/platform-seed-ids.json` 同内容并校验自己的 seed；Desktop 负责 fixture+`contract-seed-sync.test.ts`；责任：任一边改 rule id 必须同步对方并更新数组；fixture 内容已在 3.4.2 写死 45 个 id；**PlatformOwner 复审确认责任措辞已对齐，非差异** | id/文本不一致会导致 checker/元数据失效，金标/模板检查无法达标 | 运行时未知 id 保留 enterprise+warning；`gen-001` 或模板绑定缺失 → 模板检查 skipped(rule_missing) 不伪造；W0 必须修到一致（硬门槛） |
| 8 | bootstrap `app_configs.contract_review` `{status:"published",config_version,updated_at}`/`{status:"none"}`；读取失败键不出现+`partial=true`+`features.contractReview=false` | 契约 §5.2 定稿；桌面保留缓存+错误条不标未配置；`status:none`→未配置/清 active 缓存 | 混同失败/未发布会误降级 | 键缺失+partial 就保守 stale+重试；只有显式 status:none 或 §4 data:null 才 unconfigured |
| 9 | 管理台权限与入口：管理端只允许 Web JWT 会话；拒 `auth_via_client_session`/`auth_via_api_token` → HTTP 200 + `body.code=403` + `data.reason="web_session_required"`；管理台跳转 URL/管理员角色 | 契约 §6.1 定稿；已写入 3.1.4；URL 假设同源 `/user-setting/`；`POST templates/parse` 也是 Web 会话 P0 必须项 | 管理员无法跳转/按钮 404/管理台认证不一致 | 只打开同源 `/user-setting/` 不拼深链；角色缺失隐藏按钮；管理台修复在平台侧 |
| 10 | 平台 N5 实现依赖：表名/命名 uniqueIndex/事务锁/dataModels + goRuntimeModels 注册；审计 details 字段/≤8KB/configHash；P1 `/rules/import-draft` 404 | 契约 §6/§7/§9 定稿；平台侧实现，桌面不依赖；已在 3.1.4/5.3 登记 | 平台发布/回滚/审计测试失败 | 平台侧单测覆盖；桌面只消费只读字段，不阻塞 |
| 11 | 测试环境数据/账号（测试机 `1.94.55.61` 只有 Test 库；生产 6 库） | 需要多库/ACL restricted 普通员工账号 | 缺库提示/空绑定/知识引用联调不足 | 生产同构数据或导库；至少构造普通员工+restricted 库 |

**对终版 v1.3 `e7829b79` 逐项核对覆盖记录（终版已合入 main，BLOCK=0）**：
- ✅ 已确认并写入：模板 A 为 P0 必须项 + 管理台 `POST templates/parse`（§6.7）；`comparison_enabled=false` 关闭全部模板检查且 UI/结果/导出不得出现通过（3.1.2/4.11）；法规库快照端点与 `entry_id`+`checksum`（3.5/契约 §8.2）；`template_access=ok|forbidden|missing` 及受限 6 字段形状（3.1.2/4.11.1）；`knowledge.datasets[{id,name,doc_count}]`+`missing_dataset_count`+空 `dataset_ids`=不绑定（3.1.1/3.1.2）；bootstrap `status=published|none`+失败 `partial=true`（3.1.3）；`draft_etag`/`If-Match` 草稿锁（3.1.4）；publish v1 `changed_fields=[]`、history 默认无 snapshot + 单版本端点、审计 details 摘要 ≤8KB/无 PII/无 before-after、管理端仅 Web `web_session_required`、不预留 `organization_id`、seed 45 个 rule id 与 `platform-seed-ids.json` 升序数组（3.1.4/3.4.2/7.1）。
- ✅ **上一轮 6 条候选差异已全部经 PlatformOwner 复审确认收敛为冻结项（不再列为差异）**：① 模板响应三态带 `version`+`comparison_enabled`；② 客户端响应无 `changelog`（只读设置/缓存/快照已删除，不伪造）；③ 客户端响应无 `dataset_ids_empty_semantics` 字段（语义仍为 empty=`none`，adapter 内部哨兵）；④ `company.aliases` 是黑名单（我方识别/preflight 只用 `legal_name`，aliases 仅黑名单提示）；⑤ 指针/端点 404/409 用本地有效快照语义（标「快照版本 ≠ 平台版本」、引用标快照版本，不冒充配置版本）；⑥ seed fixture 责任措辞已对齐（平台负责自身 fixture/校验，Desktop 负责 fixture+测试，任一边改 id 双方同步）。
- ✅ **v1.2 复审冻结新增（已写入 3.1.1/3.1.4/3.5/4.11/6.x/W0）**：① 模板受限 wire 形状精确 6 字段（含 `version`/`comparison_enabled`；无数组/名称/文档/clauses），桌面展示/结果/configSummary/导出不展示受限态 name/version/arrays；ok 缺/非法必填字段→`template_invalid`（不 coercion、不记 comparison_unknown）；仅 false→`comparison_disabled`；true 后验 clauses→`clauses_invalid`；forbidden/missing 优先（B1/B2）；② 草稿不含 `law_library`（publish/rollback 服务端盖入）；③ `etag`/`draft_etag` JSON 值为无内层引号逻辑值，HTTP 头才带引号；④ 缺 `base_version` → 400 `validation_failed`（无 `missing_lock`），409 `data` 统一三字段；⑤ `templates/parse` 成功 `{dataset_id, document_id, document_name, clauses, total_clause_count}`、失败一律 400 `validation_failed`；⑥ history 单版本固定 `{config_version, previous_version(v1=0), published_at, published_by, changelog, changed_fields, config_hash, snapshot}`（无 `updated_at`/`rollback_of`；v1.2 版本表不存 `previous_version`/`rollback_of`/`updated_at` 列）；⑦ **rollback 成功响应同 publish 响应且无 `rollback_of`**，来源仅审计 `details.rollbackOf` 与 `changelog`；⑧ 审计 `resource_id`/`target_id` 固定 `contract_review`；⑨ **法规库 `id=prc-contract-law`、version=`2026.12`、文件路径与条目/顶层 checksum 精确公式已落定**（见 3.5.1），`law/snapshot.ts` 单点同公式；⑩ B1 404 顺序按契约 §4.3（任何 HTTP 404 无论 JSON/HTML → platform-unsupported；200 非 JSON 按 contract-v1 §2①/§11 网络失败退避重试，无产品差异）；⑪ D4 通用法规库更新提示（仅此处允许按 `YYYY.MM` 比较大小）、`clauses_invalid`/`template_invalid` 与 `clause_no=0` 行为/测试均已补。
- ✅ **终版 v1.3 `e7829b79` 最终核对（3 处终审补丁 + 占位说明，已写入）**：① **`templates[].clauses`/`locked_clauses`/`fillable_fields` 保持输入/文件顺序，不按 `clause_no` 排序**；桌面 adapter 不重排、engine 按 clause_no/文本对齐（3.1.2/4.11.2）；② **`PUT draft` 无草稿携带 `If-Match` → 409 `draft_conflict`**（统一三键，后两项 null）；已有草稿 `base_version` 对比 `row.DraftBaseVersion`（不是 `published_version`）；③ **`publish` 判定顺序**：先无草稿/无差异（盖入当前 `law_library` 后）→ 409 `nothing_to_publish`（统一冲突形状），仅草稿存在且需发布时才校验 etag 不一致 → 409 `publish_conflict`（3.1.4）；④ 法规库内置/响应示例 checksum 为占位值（实际算法见 §8.1，已写入 3.5.1）；与桌面消费相关修正已写入，无新增/改名 wire 字段、无 adapter 映射变更（仅数组不重排）。
- **终版已合入 main（`e7829b79`）；W0 按 `e7829b79` 逐项复核并落 contract fixtures；字段/枚举/字面变更只改 adapter/domain 映射与 `law/snapshot.ts`，不改业务层设计。**

### 7.2 需 owner 拍板（收敛为 2 条；B6/导出目录等已定）

1. **企业知识检索数据边界（是否接受合同片段出本机）**：本 spec 假设纳入 P0 且只发送规则标题/checkpoints/条款节选 ≤400 字到平台 retrieval（不上传整份合同）；需 owner 确认可接受。若不接受：回退 local-only（跳过检索、状态显示「企业知识未启用」，不伪造引用，其它硬门槛不变），W4 知识模块缩范围。
2. **内容/法务口径人与签认（seed / 法规库 / 金标）**：需 owner 指定内容/法务口径人交付并签认：通用 seed（≥40 条、目标 80–120；含禁用措辞库与 `gen-001` 模板 checkpoint 绑定）、法规库快照内容源/审签/更新节奏（与平台 checksum 对齐）、5 份金标合同与标注（含模板夹具）的真实性/法务签认。无签认时合成金标只作引擎/陷阱逻辑门槛，不宣称真实召回率；seed 延期回退 22 条骨架（召回验收顺延）。

**已定项（不再列为拍板项，已写实）**：
- **B6 = A（owner 已拍板）**：模板比对/锁定条款/可填字段检查纳入 P0 最小闭环（见 1.3/4.11）；P1 保留平台管理台模板管理打磨（多模板/换版流程等）。
- **导出固定目录（产品已定）**：APP 内文件名输入 + `validateExportFileName` 拒绝式校验 + 导出到当前会话工作区 `output/contract-review/` + 无原生保存对话框，不任选外部目录；T3 仅核对重定位路径安全。
- **三档/需确认文案**：`must_hold=必须坚持`、`priority=重点争取`、`concede=可让步`、`legal_confirm=需法务确认`；`severity high=必改/medium=建议争取/low=需确认`；**low/模糊/多匹配 ≠ 需法务**（B9）。
- **模型路由**：P0 沿用全局路由 + 会话覆盖（`extract` 分组审查），不接 manifest `modelRouting`；按智能体路由另立平台任务。
- **多账号隔离（T4/B14/R6）**：按隐私默认处理——`users/<userKey>/reviews/<reviewId>/` 隔离；contract-review workflow 会话记 owner（`meta.userKey`+`contract_owner` 自定义条目）；`sparkii:listChatSessions` 对 contract-review 按 scopeKey（登录=当前 userKey，未登录=`local`）过滤；最近列表同过滤；跨用户直接打开拒绝；无 owner 的 legacy v1 仅 `local` 模式显示并标「旧版本地会话」，平台登录态隐藏；登出/401/112/换账号清当前用户配置缓存；同账号重登可恢复自身 reviews/会话；日志不泄露跨账号。
- **平台管理入口/无原生弹窗**：桌面只读+跳转 Web 管理台（`shell.openExternal`）；APP 内模态；preload 无 admin 写通道。

### 7.3 主要风险与缓解

| 风险 | 影响 | 缓解/验收 |
|---|---|---|
| 旧 skill/旧结果迁移回归 | 历史会话打不开/旧测试大面积红 | 保留 `LegacyView` + `contract.ts` 解析函数 + `ContractSurface`；新旧结果按 `reviewId` 分流；现有测试最小迁移 |
| docx 表格/页眉页脚/修订与预览顺序（T2/B8） | 表格重建/DOM 定位错位 | 不依赖序号：structure 与 canonical text 同管线+严格校验；DOM 文本匹配；W0/W1 spike 物证+失败回退（5.4）；测试夹具先落地 |
| PDF/docx 锚点不稳定（扫描件/复杂版式） | 高亮错位/无法定位 | quote 回查强制；PDF 文本层用同一 pdfjs 坐标；OCR 无 bbox 只跳页；无法定位 LLM 项丢弃/降级 needsConfirm（不置 needsLegal） |
| 长合同/长规则模型超时/超预算 | 单组失败/非法 JSON | 分组+字符预算+拆组不截断+每组重试 1 次+partial；单 Pi 会话串行避免槽位耗尽 |
| 法规库快照/checksum 与配置指针漂移（B4） | 引用停用/错误引用 | 版本+checksum 对齐校验；entryId+checksum+命中集合绑定；失败用同版 cache/bundled；不一致精确显示未找到并提示 |
| Seed id/字段与平台种子不同步（B11） | 确定性 checker/元数据全失效，金标失败 | W0 冻结 id 集合 + 两端校验脚本/contract test；运行时未知 id 保留 enterprise+warning；W0 硬门槛 |
| ETag/ACL 过期或 bootstrap 失败误降级（B1/B2） | 知识库列表过期/企业缓存被当未配置 | ETag 不透明+同版本 ETag 变只刷 ACL；强制无 If-None-Match 保险；304/404 顺序；bootstrap partial 保留缓存不标未配置；测试逐分支 |
| review 路径穿越/跨会话/跨账号（B13/B14/R6） | 越界读/覆盖/隐私泄露/会话列表泄露 | reviewId 严格正则+path resolve 围栏+meta session/user 校验+绑定/owner 校验；reviews 按 userKey 隔离；会话 owner 标记+`listChatSessions` 按 scopeKey 过滤+跨用户打开拒绝+legacy 仅 local 显示并标注；拒绝测试 |
| B6=A 模板检查误报/不可用 | 格式差异误报/无模板普通合同误报/不可用当通过 | 归一化 NFKC+去空白/标点；clause_no+字面段匹配；无声明不报 mismatch；forbidden/missing/skip 不产生 finding 且不写通过/已用最新模板；正/否定测试（6.2/6.5） |
| 导出 docx 修订/批注/表格/提案摘要（B8/N6/N7） | XML 部件缺失/表格拍平/非法名/摘要含 base64 | W0 spike+zip XML 断言；DocumentTable 重建；`validateExportFileName` 拒绝式+`write-tool-presentation` 扩展；清洁版等式/表格等式硬门槛 |
| 配置 5xx/404 误当 401 清票/清缓存 | 全员下线/误回退 | 严格按 3.1.5 逐行实现单测；只有 401/112 走失效；5xx 绝不调 logout；304/404 先于传输失败 |
| 连点/重入/无裸 JSON/原生弹窗 | 重复审核/双写/违背 owner 硬口径 | UI busy 禁用 + Main 幂等（active run 唯一 / pending proposal 复用 / decision upsert）；错误映射人话；PayloadDialog；测试断言 |

### 7.4 附录：假设与回退

- A1 内容 seed 交付：假设内容 worker 同窗口交付 ≥40 条（目标 80–120）；不成立 → 22 条骨架跑通流程，召回验收顺延（引用/定位/配置硬门槛不放宽）。
- A2 Seed/规则清单：按冻结 3/R5：平台种子 id 集合逐字等于桌面 seed 与共享 fixture `platform-seed-ids.json`（45 个升序 id）+ `gen-001` 模板 checkpoint 文本同步、review_rules 完整清单全量替换（无 enabled_rule_ids）；不成立 → 运行时未知 id 保留 enterprise+warning，但 W0 必须修到一致否则硬门槛不过。
- A3 平台管理台路径 `/user-setting/`：契约未固定 SPA 路由；不成立 → 只打开同源根或按正式契约常量，不拼造深链。
- A4 法规库快照：按终版 v1.3（`e7829b79`）§8/PlatformOwner 冻结：**`id` 固定 `prc-contract-law`**、version `2026.12`、内置文件 `internal/service/contractreview/lawlibrary/prc-contract-law-2026.12.json`；配置指针含 checksum（条目/顶层公式见 3.5.1，已固定）/entry_count + client 快照端点（`?version` 可选；id 不存在 code404 `law_library_not_found`；version 不一致 code409 `law_library_version_mismatch`）；桌面本地检索+有效缓存/内置快照；**`law/snapshot.ts` 单点实现同一 checksum 公式**，W3 用平台同生成物 fixture 校验 `id/version/checksum/entry_count`；**指针/端点 mismatch（含登录/刷新发现配置 version 高于本地快照）时仍可用本地有效快照，显示 D4「法规库有新版本快照可更新」（仅此处允许按 `YYYY.MM` 比较大小）、标「快照版本 ≠ 平台版本」+引用标快照版本（不冒充配置版本），不阻断审查**；仅本地无有效快照/命中才禁引用并精确「未在法规库找到对应依据」。
- A5 企业知识检索数据边界：假设允许规则/条款节选（≤400 字）发平台 retrieval（不上传整份合同）；不成立 → local-only 降级（不伪造知识引用）。
- A6 模板/锁定条款/可填字段：**owner 已拍板 B6 = A（P0 最小闭环）**；数据源配置快照 `templates[0]`（终版 v1.3 wire 形状：三态均带 `template_id/template_access/version/comparison_enabled`；ok 带完整字段；forbidden/missing 只返 6 字段含 `locked_clause_count/fillable_field_count`；**桌面展示与 wire 分离**：受限态 TemplateModel 清空 documentName/clauses/arrays、internal version 不进 configSummary/UI/结果包/导出，TemplateCheckSummary 仅 templateId/templateAccess/reason/counts，configSummary 不传 version/documentName；只按 counts 读取、缺字段/缺数组不崩；**arrays 保持输入/文件顺序不按 clause_no 排序**）；B2 优先级：ok 缺/非法必填→template_invalid（不 coercion、不记 comparison_unknown）；仅 false→comparison_disabled；true 后验 clauses→clauses_invalid；forbidden/missing 优先；checkers `template.lock-changed`/`template.fillable-missing`/`template.mismatch` 绑定 `gen-001` checkpoint（内容 worker 更新 seed/平台种子同步，4.11.3）；不可用/禁用/异常/规则未绑定均不写通过；`clause_no=0` 按 label/placeholder 定位，无法定位不猜、记 unresolved 诊断；若 `gen-001` 绑定未交付则模板检查 skipped(rule_missing) 并提示，不伪造严重度。
- A7 docx 修订/批注：假设 `docx@9.7.1` 可用 `InsertedTextRun/DeletedTextRun/Comment/trackRevisions`；若不支持 → jszip 直改 XML（提为直接依赖），验收仍以 XML 断言为准；T2 顺序风险按 5.4 spike 回退。
- A8 导出目录：**产品已定**固定当前会话工作区 `output/contract-review/` + APP 内文件名/拒绝式校验 + 无原生保存框，不任选外部目录；若 T3 发现重定位破坏 fence 则保持开始审核时工作区并记录，不改口径。
- A9 平台 `published_by/published_at/updated_at` 可展示：**契约客户端响应不含 `changelog`**，只读设置不展示/不伪造发布说明；发布人/时间缺失则隐藏不伪造。
- A10 知识库名称/空绑定：库名仅来自响应 `datasets`；`missing_dataset_count` 只计数；`dataset_ids=[]`=不绑定任何库；bootstrap partial/无 datasets 时只显示 id/数量不猜名。
- A11 终版契约（T1）：终版已合入 main（`e7829b79`）；W0 按 7.1 逐项复核并落 contract fixtures；字段/枚举/校验算法变化只改 adapter/domain 映射/`law/snapshot.ts`；不变更业务层设计。
- A12 T2 docx 顺序：按 5.4 spike 先验物证；不成立时按 5.4 失败回退（仅 canonical text 切块/全局文本匹配/表格降级段落并标注）。
- A13 T3 工作区重定位：仅核对导出 fence 在重定位场景不破；固定目录/不任选目录已定；不支持/破 fence 则保持开始审核时工作区并记录，不承诺改存。
- A14 `bootstrap` 失败态：按冻结 4：键不出现+partial→保留缓存+错误条不标未配置；status:none→未配置。若终版字段名不同只改 platform-session/adapter 读取。
- A15 checkpoint 继承（B10）：按稳定文本指纹匹配 seed `_desktop.checkpoints`；改写/无法匹配则禁用 checker+`skippedCheckers`；若终版契约新增显式 checkpoint_id 则 adapter 优先按 id（W0 核对）。
- A16 合同类型识别（B12）：P0 确定性词典/标题优先，不启用 LLM 兜底；未知/歧义回退 `other`+低置信+用户可调；若实际金标识别率不足，先扩展词典，不引入未受限模型猜测。
- A17 跨账号隔离（R6）：按隐私默认落地（T4）；legacy v1 无 owner 仅 `local` 模式显示标「旧版本地会话」；若产品希望改用迁移/认领方案需另拍板，默认不认领以避免跨账号泄露。

---

**本文完**（共 7 个主节 + 字段/假设附录；实施前先完成 W0 契约核对与 owner 对 7.2 两条的确认）。
