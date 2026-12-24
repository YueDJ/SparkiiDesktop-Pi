# 合同审核智能体 P0 设计规格（平台配置下发消费 + 审查引擎 + 改法/修订导出 + 桌面 UI）

- **日期**：2026-12-24
- **状态**：P0 设计 spec，待 owner 审阅后拆分实施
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
  - 平台下发/管理契约以 SparkiiRAG 仓库 `docs/design/contract-review/config-contract-v1.md` 为唯一权威：PR `https://github.com/YueDJ/SparkiiRAG/pull/71`（分支 `docs/contract-review-config-v1`，commit `d5d44e9b204443e132860f1f2fa0653ed9160134`，938 行，7 个 JSON 示例）。该契约正由平台侧架构评审，字段/语义变更会同步；**本文第 3.1 节按该 commit 对齐并保留字段摘要用于评审与离线开发**。若后续契约变更，**以契约为准，且只改桌面 adapter 层**（`apps/desktop/shared/contract-review/config/platform-adapter.ts`），不得把契约字段名/枚举硬编码进引擎、结果包、UI。
- **已对齐的硬语义（契约 v1 / PR #71）**
  1. 未配置（`200 + code:0 + data:null`，无 ETag）→ 桌面回退**内置通用清单**并明确标注「通用内置清单」，不得冒充企业配置。
  2. 5xx/网络失败/ACL 解析失败 → **保留登录态 + 旧缓存**并重试；绝不清票、不退回未登录；旧缓存不存在时才回退通用内置清单并标注。
  3. `ETag: "cr-<config_version>"` / `If-None-Match` / `304`；每次审核 pin `config_version`，进行中的审核不被打断。**ETag 只由版本决定、不含用户 ACL**：登录/换账号/开始新审核前/手动刷新/立即更新必须强制不带 `If-None-Match` 拉 200，刷新 ACL 过滤后的知识库集合。
  4. `knowledge.missing_dataset_ids` → 只读提示「部分知识库你无权访问（N 个）」，不阻断审核；响应不返回无权库名称/文档数。
  5. 配置缓存按用户隔离；换账号/退出登录/401/112 必须清掉上一账号缓存；5xx 保留当前用户缓存。
  6. 平台管理台/发布/草稿/history/rollback 属平台侧；桌面只读展示（可展示 `published_by/published_at/updated_at/changelog`），不做桌面写配置；「导入注意事项草稿」平台侧标 P1，桌面 P0 不依赖。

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
| 平台配置消费 | 登录/打开智能体时用 `spk_` 票拉 `GET /api/v1/client/contract-review/config`，ETag/304，本地缓存，版本 pin，错误分类，ACL 缺失提示，只读设置页，未登录/未配置/离线回退内置通用清单 | v4 全部；PlatformOwner 答复；mockup 01/02/11/12/13 |
| 审核输入确认 | 上传单文件；自动识别合同类型/我方身份；默认继承清单/模板/业务线；折叠确认条 +「调整」展开；开始审核 | v3 J2；mockup 03/04 |
| 解析与锚点 | `document.read` 可选结构化输出（段落/页/字符 offset/稳定 id）；PDF 文本层高亮 + 跳页；docx-preview 渲染 DOM 定位；OCR 已有实现接入并保留页信息；不丢 `evidence` | v2 T2；feasibility §2；mockup 06 |
| 确定性检查引擎 | 纯函数：条款切分、要素抽取、金额大小写/比例/日期/主体一致/禁用措辞等检查；规则来自 seed/平台配置；LLM 不得改级 | v2 T3；survey §6 |
| 审查编排 | 合同专用编排器：分组审查、并发上限、重试、单步超时、进度持久化、跨页保持、取消、断点；上下文预算控制；不重复吞全文；skill/模型路由 | v2 T4；feasibility §4；mockup 05/14 |
| 审查结果输出契约 v2 | `ReviewItem` / 结果包 / schema 校验 / 旧结果兼容；`evidence` 全量保留 | v2 T1；survey §4 |
| 证据回查与依据 | quote 命中原文生成/校正 anchor；失败降级待确认或丢弃；法规引用只允许命中法规库快照（结构化 法名+条号+version+原文片段），检索不到输出「未在法规库找到对应依据」；引用显示公司规则/法条/知识（文档名+片段） | v2 T5；PlatformOwner 法规口径 |
| 改法与谈判档位 | `proposedText` 最小改动；`fallbackTexts` 三档（a/b/c）；采纳/忽略/用让步版/标记需法务确认 + 用户编辑持久化 | v2 T6；v3 J2；mockup 06/07/08 |
| 修订导出 + 审批门 | 审查意见书（默认）/ 修订版 docx（真实 `w:ins`/`w:del` + `comments.xml`，生成式，不是原合同就地 redline）/ 清洁版；走现有 `report.export` 审批门；失败常驻可读、手动关闭、重试（可能再次审批）；文件名/路径校验；导出记录 | v2 T6；feasibility §1；mockup 09/10 |
| 企业知识检索 | **纳入 P0**：绑定平台数据集 + retrieval 参数，按当前用户 ACL 过滤，ACL 缺失提示，引用显示文档名+片段；离线/失败明确降级，不伪造引用 | PlatformOwner 知识库口径；v2 T7 |
| 桌面 UI | 按 mockup 15 屏落地（桌面端）；浅/深色；A11y；owner 硬口径（无原生弹窗、错误常驻、进度跨页、连点防护、无裸 JSON） | mockup NOTES；DESIGN.md |
| 历史/持久化 | 审核记录、结果包、复核状态、配置版本、导出记录；兼容旧会话（v1 `RiskFinding`） | v2 T8；survey §4/§7 |
| 测试/金标 | golden set 5 份、陷阱用例、配置回归、docx 断言、现有测试迁移/保持绿、e2e 选择器漂移顺带修 | v2 T8；mockup 验证 |

### 1.4 P0 不做（Out of Scope，明确禁止静默实现）

以下项在 P0 一律不做（界面不得出现入口或承诺文案；后端不得偷偷做半成品）：

1. **原合同就地 redline**（解包原 docx、保留原版式逐条改 runs；P0 修订版是生成式新建 docx）。
2. **模板比对 / 锁定条款执行**（P0 仅继承并展示所选模板名称/业务线默认值；不做模板 diff、锁定条款拦截）。
3. **多文件 / 跨文件一致性**（`document.read` 仍只消费 `documents[0]`，其余计入 `meta.ignoredCount`；不做正文/附件/补充协议跨文件核对）。
4. **版本对比 / 多轮谈判**（不做两份合同 diff、不做谈判轮次记录）。
5. **批量审核**。
6. **平台管理台 UI**（平台侧由 PlatformOwner 实施；本仓库只消费契约、只读展示、跳转平台管理）。
7. **平台待办 / 通知**（「需法务确认」= 本机标记 + 随审查意见书导出给法务；不做平台待办、审批流转、工单、消息通知）。
8. **历史合同体检**。
9. **平台侧「导入注意事项 → 草稿」解析**（PlatformOwner 标 P1；桌面 P0 不依赖该能力，桌面也不做规则编辑）。
10. **桌面端写配置**（审查清单/公司资料/模板/知识库/法规库均只读；新增规则/改档位/改改法一律去平台管理台）。

### 1.5 P1 / P2 规划（保留，不在本 spec 实施）

| 阶段 | 范围 |
|---|---|
| P1 | 原合同就地 redline；模板比对 + 锁定条款 + 可填字段执行；多文件/跨文件一致性（正文/附件/补充协议）；版本对比/多轮谈判；SparkiiRAG 多源合并（本地法条 + 企业库 + 业务线）；平台「导入注意事项」解析；企业规则库桌面只读之外的冲突提示；批量；历史合同体检；统计与优化；平台待办/通知 |
| P2 | 批量与批量统计、行业包扩展、与写作/审批/审计打通、跨企业多租户（平台表已留 `organization_id`） |

### 1.6 成功标准（可验证）

1. **闭环**：登录企业账号且平台已发布配置时，上传一份合同 → 确认条显示企业配置版本/清单/模板 → 审核完成 → 结果页三栏可定位原文/编辑改法/切换让步版/标记需法务确认 → 导出三种产物且审批门生效；全程无原生系统弹窗、无裸 JSON。
2. **回退诚实**：未登录、平台返回 `200 data:null`、离线无缓存三种状态下，工作台/确认条/结果页/只读设置均显示「通用内置清单」，且不显示任何企业名称/模板/知识库内容。
3. **故障安全**：平台 5xx/超时期间，桌面保持登录态与已缓存企业配置，显示常驻错误条（可关闭、可重试）；不调用 `platformLogout`/不清票；进行中审核仍使用启动时 pin 的 `config_version`。
4. **引用可信**：结果包中每个 `legalBasisRefs[]` 都能在打包的法规库快照中按 `法名+条号+version+状态` 命中且 `quote` 是条文原文片段；无命中时 UI 精确显示「未在法规库找到对应依据」；旧法/库外条号引用率 0。
5. **定位可信**：保留的 LLM 发现 100% 通过 quote 回查（精确或唯一模糊匹配）；不能回查的发现按策略丢弃或降级为需确认；不出现模型自报位置直接上屏。
6. **导出可信**：修订版 docx 解包后真实包含 `word/comments.xml`、`<w:ins>`、`<w:del>`；清洁版正文等于「修订版接受全部修改」后的正文；导出文件名/路径非法输入被拒绝；审批被拒/过期/执行失败时错误块常驻且可重试。
7. **评测门槛**：见第 6 节；确定性层与离线 mock 回归 100% 通过，法规引用可回源率硬门槛 100%。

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
        │  ETag "cr-N" / If-None-Match → 304 / 200 data / 200 data:null
        ▼
┌──────────────────────────── Main（apps/desktop/electron/main） ───────────────────────────┐
│ PlatformSession（ticket/bootstrap/401·112·403 语义；现成）                                 │
│   └─ contract-review/config-service.ts                                     [W1 新增]        │
│        ├─ fetchConfig（ETag/304/ACL missing/错误分类/5xx 保留缓存重试）                      │
│        ├─ config-cache.ts（dataDir/contract-review/users/<userKey>/config-cache.json 原子写/损坏隔离）       │
│        └─ state: enterprise vN / builtin 通用内置清单 / stale(旧缓存+错误) / unconfigured   │
│                                                                                              │
│ 审核开始时：pin 当前 active 配置快照 → reviews/<reviewId>/config-snapshot.json                │
│        ▼                                                                                     │
│ contract-review/orchestrator.ts                                            [W4 新增]        │
│   1 prepare  输入确认（类型/我方身份/业务线/模板默认继承）+ pin config/law 版本              │
│   2 parse    document.read(documents[0], includeStructure) → DocumentStructure + sha256     │
│   3 deterministic  shared/contract-review/engine（纯函数）→ EngineSnapshot（锁级）           │
│   4 retrieve 本地法规库快照 lookup + 企业知识 SparkiiRAG retrieve（ACL dataset_ids，并发≤4）  │
│   5 review   contract_review_group skill × 分组（单 Pi 会话串行，限预算，重试/超时）          │
│   6 verify   quote 回查 → anchor 校正/降级/丢弃；evidence 回源；法条校验；去重；锁级          │
│   7 finalize 结果包 v2 → reviews/<reviewId>/result.json；progress.json；session 事件         │
│        │ IPC：contractGetConfigState / contractStartReview / contractGetReview /            │
│        │      contractCancelReview / contractSaveDecision / contractExport                  │
│        ▼                                                                                     │
│ report.export 审批门（broker/gate/executor/audit，现成） + export-docx.ts    [W5 新增]        │
│   ├─ 审查意见书 docx（默认）                                                                 │
│   ├─ 修订版 docx（docx@9.7.1 InsertedTextRun/DeletedTextRun + Comment/trackRevisions）       │
│   └─ 清洁版 docx（= 接受全部修改后的正文）                                                    │
│   导出前：workspace 围栏校验 target 路径 + 文件名 sanitize + 决策快照冻结 → proposal          │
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
  users/<userKey>/config-cache.json         # 按用户隔离的企业配置缓存（ETag/version/origin/publishedBy）
  reviews/<reviewId>/meta.json              # 输入确认、文档指纹、pin 版本、状态
  reviews/<reviewId>/config-snapshot.json   # 本次审核 pin 的配置（或 builtin 标记）
  reviews/<reviewId>/engine.json            # 确定性引擎快照
  reviews/<reviewId>/result.json            # ReviewResultPackage v2
  reviews/<reviewId>/decisions.json         # ReviewDecision map（采纳/忽略/让步/需法务/编辑）
  reviews/<reviewId>/progress.json          # 阶段/分组进度（断点续跑）
  reviews/<reviewId>/export-log.json        # 导出记录
```

### 2.3 配置拉取、缓存与版本 pin 时序（硬语义；实现细节见 3.1/3.2/4.1）

1. **触发与条件请求**：登录/`bootstrap` 转 ok（首次/换账号/切设备）、开始新审核前、手动刷新/立即更新 → **强制不带 `If-None-Match`** 请求 `GET {base_url}/api/v1/client/contract-review/config`（带 `Authorization: Bearer spk_…`、`X-Client-Version`），以取 200 刷新 ACL 过滤后的 `knowledge.dataset_ids/missing_dataset_ids`；进入智能体/普通轮询可带 `If-None-Match: <cache.etag>`，命中 304 只更新 `lastCheckedAt`，**不改 ACL 集合**。
2. **响应分类**（完整表见 3.1.5）：200 合法配置 → adapter 校验后原子写当前用户缓存；版本高于 active 时记 `newVersion` 提示（不弹模态，不影响已 pin 的进行中审核）；`200 data:null` 清除 active 企业缓存并回退「通用内置清单」；401/code112 走平台失效序列并**清当前用户缓存**；403 `client_access_disabled` **保留票**、不重登不重试、可继续本地审核；`code:115`/321 按平台阻断/降级；5xx/超时/ACL 解析失败 → **保留登录态与旧缓存**、`stale` + 常驻可重试错误条、自动重试 2s/10s/30s（最多 3 次），**绝不清票、不清缓存**；404 非信封/旧平台 → 内置+中性提示；版本回退（200 返回 `config_version` < active）→ 丢弃响应保留缓存。
3. **版本 pin**：`contractStartReview` 等待 `ensureFresh({forceAcl:true})`（上限 5s；失败按上条回退缓存/内置并标注）后，把当前 active 配置（或 builtin 标记 + seedVersion）连同 `lawLibraryVersion` 复制到 `reviews/<reviewId>/config-snapshot.json`；审核全程只读快照。结果包写 `configVersion`（企业为整数；builtin 为 `null` + `configSource:'builtin'`）与 `lawLibraryVersion`。进行中审核 UI 显示「配置版本固定 vN」。
4. **立即更新与去重**：「立即更新」/下次新审核 → 强制无 `If-None-Match` 拉取（刷新 ACL）、应用并清除 `newVersion`；config-service 合并同一时刻并发拉取（单飞）。

### 2.4 审核主流程（一次审核的步骤与产物）

| 阶段 | 输入 | 处理 | 产物 | 失败/降级 |
|---|---|---|---|---|
| prepare | 文档路径、输入确认（类型、我方身份、模板/业务线继承） | 生成 `reviewId`；pin 配置/法规版本；写 `meta.json` | meta + 进度 | 无配置→builtin 快照；缺文件→human error |
| parse | 文件路径 | `document.read`（`includeStructure:true`，`documents[0]`）；OCR 已有链路接入 | `DocumentStructure`（text + blocks + pages + anchors）+ sha256 + parserVersion | 加密/损坏/超大（>40MB）/无文本层且 OCR 失败 → 失败态，保留原因，可重试 |
| deterministic | DocumentStructure + EffectiveRuleSet | 纯函数引擎：条款切分、要素、校验 | `EngineSnapshot`（clauses/elements/checks/findings/stats） | 引擎异常 → 失败态（不静默跳过确定性检查） |
| retrieve | 规则分组 + 条款摘要 + pinned config | 法规库本地检索（无网络）；企业知识按 `dataset_ids` 调 SparkiiRAG retrieval（并发≤4） | `LawHit[]` + `KnowledgeChunk[]` + `knowledgeStatus` | 知识库未配置/无权限/403/401/5xx → 该组无知识证据 + 状态说明；不失败整单 |
| review | 分组规则 + 相关条款片段 + 检索证据 + 确定性发现 | 逐组调用 `/skill:contract_review_group`（单会话串行，压预算，重试） | 各组 `ReviewItemDraft[]` | 单组失败重试 1 次；仍失败→`status:'partial'` + 诊断，其余组保留 |
| verify | 确定性 findings + LLM drafts + 检索原始结果 + 法规库快照 | quote 回查/anchor 校正；evidence 回源；法条回源；去重；锁定 severity/tier；套用 revisions | 规范化 `ReviewItem[]` | 无锚 LLM 项降级或丢弃并记诊断 |
| finalize | 校验后的 items + elements + input/config 元数据 | 生成摘要计数；schema 校验；原子写 `result.json`；发射完成事件 | `ReviewResultPackage v2` | schema 校验失败按内部错误失败（不把坏数据写为完成） |
| UI 复核 | 结果包 + 用户决策 | 采纳/忽略/用让步版/需法务/编辑文本 → 写 `decisions.json` + 会话事件 | `ReviewDecision` map | IPC 失败保留本地未保存提示（不自动消失） |
| export | 结果包 + decisions 快照 + 导出类型/文件名 | 生成 docx bytes（Main）→ `report.export` 审批门 → 写文件 + 记录 | 文件 + `export-log.json` + 审批/审计留痕 | 拒绝/过期/写失败 → 结构化错误，面板内常驻错误 + 重试 |
| 历史/重审 | reviewId / 旧会话记录 | 加载 review 包/decisions；旧会话走 legacy 视图；重新审核新建 review | 历史可重开继续 | 结果损坏→人类可读错误 + 重新审核 CTA |

---

## 3. 契约与数据结构

### 3.1 平台配置契约（桌面只消费；以 `config-contract-v1.md` PR #71 `d5d44e9b` 为准）

**权威**：SparkiiRAG 仓库 `docs/design/contract-review/config-contract-v1.md`（PR #71，commit `d5d44e9b204443e132860f1f2fa0653ed9160134`）。桌面只实现其中 §4 客户端读取、§5 bootstrap 增量与 §8 法规库口径；§6 管理端 API（draft/publish/history/rollback）桌面**不调用**，仅作为只读设置页字段依据。契约字段名/枚举若在评审后变化，**只改 adapter** `apps/desktop/shared/contract-review/config/platform-adapter.ts`；业务层只用本 spec 定义的 `NormalizedContractConfig`。

#### 3.1.1 客户端读取端点（契约 §4）

- `GET {base_url}/api/v1/client/contract-review/config`
  - 头：`Authorization: Bearer spk_…`（平台票；沿用 `PlatformSession.ticket()`，`platform-session.ts:459-467`）、`X-Client-Version: MAJOR.MINOR.PATCH`、可选 `If-None-Match: "cr-<n>"`。
  - 响应：平台信封 `{code, data, message}`；判定顺序：先看 HTTP 状态/是否 JSON，再看 `body.code`；**客户端永不直接展示服务端 `message`**。
  - ETag：`"cr-<config_version>"`（强 ETag，带双引号），只由版本号决定，**不含用户 ACL**；版本不变则 ETag 不变。
    - `If-None-Match` 精确命中 → `HTTP 304`，空 body（无 JSON/无信封）；桌面继续用本地缓存，**304 不代表 ACL 未变**。
    - 必须强制取 200（不带 `If-None-Match`）的时机：登录/换账号/切设备后的首次拉取、**每次开始新审核前**、用户点「刷新/立即更新」、管理员调权限后用户主动刷新。普通重复轮询才允许带 `If-None-Match` 走 304。
  - 未配置/从未发布：`HTTP 200`，`{code:0,data:null,message:"success"}`，**不发 ETag**；即使带 `If-None-Match` 也不返回 304。
  - `knowledge` 的桌面响应额外带 `missing_dataset_ids`：`dataset_ids` 是已发布配置 `knowledge.dataset_ids` ∩ 当前用户 ACL 可读且 `valid` 的数据集（顺序沿用配置，恒数组）；`missing_dataset_ids` 是配置中无权/已删除/失效的（不返回名称/文档数）。ACL 解析失败服务端返回 5xx（桌面保持登录态+缓存+可重试）。

#### 3.1.2 响应 `data` 字段摘要（契约 §2；adapter 唯一读取点）

顶层（已发布响应）：`config_version`、`updated_at`、`published_at`、`published_by{id,display_name}`、`changelog`、`company`、`role`、`business_lines`、`templates`、`review_rules`、`knowledge`、`law_library`（后七块为内容块；未知字段忽略；枚举小写 `snake_case` 区分大小写；时间 RFC3339 带时区）。

| 块 | 关键字段（契约名） | 桌面用途 | adapter 容错（契约允许范围内） |
|---|---|---|---|
| `company` | `legal_name`(必填,<=200)、`aliases[]`（别名/错写黑名单，不作为我方全称）、`unified_social_credit_code`、`registered_address`、`legal_representative`、`contact_name`、`contact_title`、`contact_email` | 主体识别/全文名称核对/意见书抬头/联系信息 | 缺省字符串按 `""`、数组按 `[]`；`legal_name` 缺失/空 → 配置无效（保留旧缓存/回退，不当作有效企业配置） |
| `role` | `default_our_role`（`party_a`/`party_b`，缺省 `party_b`）、`negotiation_scale`（`lenient`/`balanced`/`strict`，缺省 `balanced`）、`escalation_targets[]{department,name}` | 上传确认条默认我方身份/尺度；需法务确认升级对象（仅意见书展示，**P0 无平台待办/通知**） | 未知枚举按 `packages/config` 容错策略忽略并记诊断；缺省按契约默认 |
| `business_lines` | `string[]` 闭集 `bim/software/procurement/subcontract/other`（最多 5） | 装配专项规则分类（`bim→bim_special`、`software→software_special`、`procurement→procurement_special`；`subcontract/other` 无内置专项分类） | 未知值忽略该业务线、不影响其它规则 |
| `templates` | 数组，P0 0 或 1 项：`dataset_id`、`document_id`、`version`、`document_name`、`comparison_enabled`、`locked_clauses[]{clause_no,title,excerpt}`、`fillable_fields[]{key,label,clause_no,group,required}` | 上传确认条默认模板展示（仅继承与展示）；**P0 不做模板比对/锁定条款执行/可填字段检查**（owner out-of-scope；契约字段保留供 P1） | 0 项显示「未配置模板」不报错；缺字段按契约缺省 |
| `review_rules` | `id`、`category`（11 类 + 3 专项枚举，见契约 §2.6.1）、`title`、`severity`（`high`/`medium`/`low`）、`enabled`、`checkpoints: string[]`（1–20 项）、`tiers`（固定 `["must_hold","priority","concede"]`）、`default_tier`（`must_hold`/`priority`/`concede`/`legal_confirm`，缺省 `priority`）、`revisions{a,b,c}`（三键非空）、`basis` | 企业审查清单（覆盖/追加规则，见 3.4） | 未知/非法枚举规则：不猜测、不当作 high 执行，跳过该条并记本地诊断；未知顶层字段忽略；配置大小可接近 256KB 不崩溃 |
| `knowledge` | `dataset_ids[]`（桌面响应已 ACL 过滤）、`missing_dataset_ids[]`、`top_k`（1–20，缺省 8）、`similarity_threshold`（0.40–0.75，缺省 0.55） | 企业知识检索（仅用 `dataset_ids`）；ACL 缺失提示 | 缺省按契约默认；超范围钳制到契约范围并记诊断 |
| `law_library` | `id`（<=128）、`version`（<=32，P0 格式 `YYYY.MM`） | 法规库版本对齐、只读展示、引用版本 | 缺失/不一致 → `aligned=false` 禁用法条引用并提示（见 3.5） |

- **发布元数据**：`published_by.display_name`、`published_at`、`updated_at`、`changelog` 可用于只读设置页「发布人/时间/发布说明」展示（契约客户端响应确实携带；不存在“无数据硬编”问题）。

契约 §2.9/§4.2 完整 JSON 示例（节选；桌面读取响应多了 `knowledge.missing_dataset_ids`，时间均为 RFC3339 带时区）：

```json
{
  "code": 0,
  "data": {
    "config_version": 3,
    "updated_at": "2026-12-22T16:40:12+08:00",
    "published_at": "2026-12-22T16:40:12+08:00",
    "published_by": { "id": "u_li_jing", "display_name": "李静" },
    "changelog": "绑定财务库；检索阈值调整为 0.55",
    "company": { "legal_name": "辰普森（上海）数字科技有限公司", "aliases": ["辰普森"], "unified_social_credit_code": "91310115MA1K4C8X2Q", "registered_address": "…", "legal_representative": "陈志远", "contact_name": "周敏", "contact_title": "商务负责人", "contact_email": "zhou.min@chenpusen.com" },
    "role": { "default_our_role": "party_b", "negotiation_scale": "balanced", "escalation_targets": [{ "department": "法务", "name": "李静" }] },
    "business_lines": ["bim", "software", "procurement"],
    "templates": [{ "dataset_id": "ds_contract_business", "document_id": "doc_2026_software_dev_template", "version": "2026.12", "document_name": "2026 版软件委托开发合同模板.docx", "comparison_enabled": true, "locked_clauses": [{ "clause_no": 1, "title": "合同主体与定义", "excerpt": "…" }], "fillable_fields": [{ "key": "party_a_name", "label": "甲方名称", "clause_no": 1, "group": "主体信息", "required": true }] }],
    "review_rules": [{ "id": "payment-amount-case", "category": "payment", "title": "大小写金额不一致", "severity": "high", "enabled": true, "checkpoints": ["合同总价大小写不一致…"], "tiers": ["must_hold", "priority", "concede"], "default_tier": "must_hold", "revisions": { "a": "…", "b": "…", "c": "…" }, "basis": "公司规则 · 合同注意事项 四-1" }],
    "knowledge": { "dataset_ids": ["ds_contract_business", "ds_software_rd", "ds_policies"], "missing_dataset_ids": ["ds_finance"], "top_k": 8, "similarity_threshold": 0.55 },
    "law_library": { "id": "product-law-library", "version": "2026.12" }
  },
  "message": "success"
}
```

#### 3.1.3 bootstrap 增量（契约 §5）

- `tenant.features.contractReview`：boolean，**始终出现**，缺省按 `false`；语义 = 该组织存在已发布日期配置（`config_version>=1`）。配置读取失败时服务端也按 `false` 下发，不让 bootstrap 失败。
- `tenant.app_configs.contract_review`：`{config_version, updated_at}` 轻量指针；未配置/未发布时不出现该键（不是 `null`/0）；草稿绝不下发。
- 桌面消费：`parseBootstrap`（`platform-session.ts:1171-1215`）扩展读取 `tenant.app_configs`；`features.contractReview===false` → 不拉配置、内置通用清单并提示「企业配置未启用/未配置」；`true` 且指针版本 > 本地 active 版本 → 可先显示「新版本 vN · 立即更新」并触发拉取；指针与 §4 响应不一致时**以 §4 为准**。

#### 3.1.4 平台侧发布/管理字段（桌面只读展示依据，不调用）

- 发布模型：`draft/published` 两态；已发布版本不可变；`config_version` 从 1 起严格单调递增；回滚 = 把旧快照发布为新版本（版本号继续 +1，`rollback_of` 指针）；草稿不出现在客户端响应。
- 管理端接口（`/api/v1/contract-review/admin`，RequireAdmin）：`GET config`（草稿 + `published{latest...}` + 元数据）、`PUT draft`（全量覆盖 + `If-Match: "crd-<n>"`/`base_version` 乐观锁，409 `version_conflict`）、`POST publish`（409 `nothing_to_publish`）、`GET history`（含 `snapshot`/`changed_fields`/`previous_version`/`rollback_of`）、`POST rollback/{version}`（404 `version_not_found`）。
- 审计 action（平台侧写入 `security_audit_log`，桌面不消费）：`contract_review_config_draft_saved`、`contract_review_config_published`、`contract_review_config_rolled_back`、`contract_review_rule_imported`（P1 预留，P0 不写）。
- 规则导入：`POST /api/v1/contract-review/admin/rules/import` 为 P1 路径预留，P0 返回 501 `not_implemented`；桌面 P0 不做导入、不依赖。
- 桌面「在浏览器打开平台设置」：仅当 bootstrap `user.roles` 含管理员角色（`admin`/`super_admin`，沿用平台 `user.role` 枚举）可见；URL 由平台 `server.base_url` 同源 + 管理台路径（契约未固定管理台 SPA 路由；假设为 `/user-setting/`，最小回退只打开同源 `/user-setting/`，不拼造不存在的深链）。

#### 3.1.5 错误语义表（契约 §4.4；配置服务实现与测试逐条覆盖）

| 服务端响应 | 桌面动作 | 缓存 | 登录态/票 |
|---|---|---|---|
| HTTP 401 `code:401`（凭证缺失/无法识别） | 降级未登录态（清票、云端内容灰显、给重新登录入口），不重试 | **清掉当前用户缓存**（契约 §4.5） | 清票（平台现有失效序列） |
| HTTP 200 `code:112` `data.reason=expired\|revoked` | 同 401 降级；`revoked` 不自动重试；不打断正在跑的本地审核（已 pin 快照继续） | 清掉当前用户缓存 | 清票 |
| HTTP 200 `code:403` `reason=client_access_disabled` | 云端能力灰显/提示「该部署未开放客户端接入」，**不引导重登、不重试**；继续本地审核（有缓存用缓存，否则内置） | 保留当前用户缓存 | **保留票** |
| HTTP 200 `code:403` 其他（账号停用/权限不足等） | 按平台既有文案/动作，不当作网络失败；不自动重试 | 保留 | 按平台语义（`account_disabled` 走失效） |
| HTTP 200 `code:115`（版本过低） | 整页阻断 + 升级入口；不清票；不重试 | 保留 | 保留票 |
| `code:321` 或 HTTP 503（授权未激活） | 按平台既有降级/提示，不重登；不自动重试 | 保留 | 保留 |
| HTTP >=500 或 `body.code=500`（含 ACL 解析/DB 失败） | 保持登录态+缓存；有缓存 vN 继续用 vN 并显示常驻可重试错误条（手动关闭、不自动消失）；无缓存回退内置并同样标注；自动重试退避 2s/10s/30s（最多 3 次）+手动重试 | **保留 active 缓存** | **绝不动票/不清票** |
| HTTP 404 非信封/旧平台无端点 | 按不可用处理：不崩溃、不清票；回退内置并标注「平台暂不支持/不可用」；10 分钟 TTL 内不重复打点 | 保留现有缓存（若有） | 不动 |
| HTTP 200 `code:0` `data:null` | 未配置 → 新审核回退通用内置清单并标注「未配置」；进行中审核已 pin 快照不受影响 | 失效/清除 active 企业缓存 | 不动 |
| HTTP 200 `code:0` 合法 data | 写缓存；版本更新设置 `newVersion` 提示；`status` 非 active（契约无此字段但防御）或必填无效 → 按无效响应处理 | 原子写 active | 不动 |
| 200 但 `config_version < active`（防御） | 丢弃该响应、保留 active、记 `stale`「服务端返回旧版本」错误；不静默降级 | 保留 active | 不动 |

### 3.2 本地缓存与离线快照（契约 §4.5；按用户隔离）

- 路径：`<dataDir>/contract-review/users/<userKey>/config-cache.json`；`userKey = sha256(platformOrigin + "\n" + (platformUserId || platformEmail || "unknown")).slice(0,16)`。换账号/换平台 origin 不共用目录，避免把 A 的 ACL 过滤结果给 B。
- 文件结构（只存 normalized 配置，不存原始信封/票）：

```ts
interface ConfigCacheFile {
  cacheVersion: 2;
  platformOrigin: string;   // scheme+host[:port]
  userKey: string;
  etag: string;             // "cr-3"
  configVersion: number;    // >= 1
  updatedAt: string;
  fetchedAt: string;        // RFC3339
  lastCheckedAt: string;
  config: NormalizedContractConfig; // 3.1 归一化内容（含 ACL 过滤后的 knowledge）
}
```

- 写入：临时文件 + `rename` 原子替换；`mkdir recursive`；写入失败不破坏旧缓存；失败写诊断日志/错误中心（人类可读）。
- 清除时机：退出登录、401/112 降级、切换账号/平台 origin 时清掉上一账号的缓存目录（契约要求）；`200 data:null` 时移除 active 企业缓存；**5xx/离线不清缓存**。
- 损坏/缺失：JSON 解析失败 / `cacheVersion` 不支持 / schema 校验失败 → 隔离为 `config-cache.corrupt-<ts>.json`，记录诊断，按「无缓存」处理；在线则强制无 `If-None-Match` 重拉；成功写新缓存。缺失 → 无缓存；离线/未登录回退内置并标注「通用内置清单」。
- 离线只读快照：最近一次成功缓存的完整数据（`configVersion/etag/fetchedAt/updatedAt/publishedBy/changelog` 可展示）；离线时企业知识不可用（明确显示原因，不伪造引用），规则/公司资料/模板展示/公司主体来自缓存；法规库用打包快照（见 3.5）。
- 新版本提示与「立即更新」：
  - 拉取 200 得到更高 `config_version` → 原子写缓存 active；在状态中记 `newVersion={configVersion,updatedAt}`；UI 在工作台页头与只读设置显示「新版本 vN · 立即更新」（**不弹模态**）；进行中审核读 review pin 快照，不被打断。
  - 「立即更新」/开始下一次新审核 → 强制执行无 `If-None-Match` 拉取（刷新 ACL）并清除 `newVersion` 提示；下一次新审核总是使用最新 active（或强制拉取结果）。
  - 指针（bootstrap）版本 > active 时也先显示提示，但拉取/ACL 仍以 §4 端点 200 为准。
- 每次审核 pin：`reviews/<reviewId>/config-snapshot.json` 保存 `{source:'enterprise'|'builtin', configVersion, etag?, updatedAt?, publishedAt?, publishedBy?, changelog?, config?: NormalizedContractConfig, seedVersion?, lawLibraryVersion, knowledgeDatasetIds, missingDatasetIds}`；审核全程（含导出）只读该快照，不读 active 缓存。builtin 时 `configVersion:null`、`source:'builtin'`、不伪造企业字段。
- 开始新审核的强制 ACL 刷新：`contractStartReview` 先在 Main 调 `ensureFresh({forceAcl:true})`，等待上限 5s；成功则用新数据；5xx/超时则按硬语义回退当前用户缓存（有）并显示 stale 错误条（审核可继续用缓存 pin），无缓存则 builtin 并标注。`data:null` → builtin。

### 3.3 审查结果输出契约 v2

#### 3.3.1 核心类型（暂存 `apps/desktop/shared/contract-review/types.ts`）

```ts
export type Severity = 'high' | 'medium' | 'low'; // 契约：high 必改 / medium 建议争取 / low 需确认
export type NegotiationTier = 'must_hold' | 'priority' | 'concede' | 'legal_confirm';
// 契约 tiers 固定三槽：tiers[0]=must_hold↔revisions.a；tiers[1]=priority↔revisions.b；tiers[2]=concede↔revisions.c
export type RevisionSlot = 'a' | 'b' | 'c';

export interface Anchor {
  clauseNo?: string;          // 例如 "第7条" / "7.2"
  paragraph?: number;         // 0-based 段落序
  page?: number;              // 1-based 页号（PDF/OCR）
  charStart: number;          // UTF-16 code unit offset，相对 canonical DocumentStructure.text
  charEnd: number;
  verified?: boolean;         // 是否通过原文回查
  confidence?: 'exact' | 'fuzzy';
}

export interface LegalBasisRef {
  lawId: string;              // 快照内法规 id（与 config.law_library.id 对应）
  lawName: string;            // 规范法名（来自快照）
  articleNo: string;          // 规范化条号（如 "第五百零九条"）
  version: string;            // 快照 version（P0 格式 YYYY.MM）
  quote: string;              // 条文原文片段（必须命中快照正文）
}

export type EvidenceRef =
  | { kind: 'contract'; quote: string; anchor: Anchor }
  | { kind: 'rule'; ruleId: string; checkPointId?: string; title: string }
  | { kind: 'law'; ref: LegalBasisRef }
  | { kind: 'knowledge'; datasetId: string; documentId: string; documentName: string; chunkId?: string; quote: string; score?: number };

export interface ReviewItem {
  reviewPointId: string;      // 稳定 id，例如 `rule:payment-amount-case#cp1`（确定性项与 LLM 项同 id 命名空间，确定性优先）
  ruleId?: string;
  checkPointId?: string;      // 对应 checkpoints[] 索引派生（cp1..cpN）
  category: string;           // 契约 §2.6.1 枚举值（payment/bim_special 等；UI 映射中文）
  severity: Severity;         // 由生效规则锁定；LLM 不得改级
  negotiationTier: NegotiationTier; // 来自 default_tier
  anchor: Anchor;
  quote: string;              // 必须可回查原文（缺失类条款用最近段落，见 4.3）
  rationale: string;          // 为什么
  legalBasisStatus: 'found' | 'not_found';
  legalBasisRefs: LegalBasisRef[]; // 仅来自检索命中的法规库快照条目；空时 UI 显示「未在法规库找到对应依据」
  proposedText: string;       // 建议改法（最小改动，替换 quote 区间）；契约：default_tier=legal_confirm 时取 revisions.a 并标需确认
  fallbackTexts: Array<{ tier: 'must_hold' | 'priority' | 'concede'; text: string }>; // 除建议槽外的档位文本；「用让步版」默认取 concede 槽（与建议改法同为 c 则不重复显示）
  confidence: number;         // 0..1
  escalation: { required: boolean; reason?: string; targets?: Array<{ department: string; name: string }> }; // targets 来自 config.role.escalation_targets
  evidence: EvidenceRef[];    // 解析层不得丢弃；含合同/规则/法条/知识
  source: 'deterministic' | 'llm' | 'deterministic+llm';
}

export interface ContractElements {
  parties: Array<{ roleLabel: string; name?: string; anchor?: Anchor }>;
  contractNo?: string;
  signDate?: string;
  effectiveDate?: string;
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

export interface ReviewResultPackage {
  schemaVersion: 2;
  reviewId: string;
  sessionId: string;
  configVersion: number | null;            // 企业配置版本（>=1）；builtin 回退为 null
  configSource: 'enterprise' | 'builtin';
  configUpdatedAt?: string;
  configPublishedAt?: string;
  configPublishedBy?: { id: string; displayName: string };
  configChangelog?: string;
  lawLibraryVersion: string;               // 对齐/展示用；未对齐时仍记录配置指针版本 + aligned=false
  generatedAt: string;                     // ISO
  status: 'completed' | 'partial' | 'failed';
  input: {
    contractType: string;                  // 识别/用户调整后的合同类型
    myRole: 'party_a' | 'party_b';         // 契约 role.default_our_role 枚举
    myRoleLabel?: string;                  // 展示「甲方」「乙方」
    businessLines: string[];               // 生效业务线（来自配置，可被确认条选择覆盖）
    template?: { datasetId: string; documentId: string; version: string; documentName?: string } | null;
    checklistLabel: string;                // "企业清单 v3" 或 "通用内置清单"
  };
  document: { fileName: string; kind: 'pdf' | 'docx' | 'txt'; pageCount?: number; sha256?: string; parserVersion: string };
  summary: {
    total: number;
    mustFix: number;      // severity === 'high'
    negotiate: number;    // severity === 'medium'
    confirm: number;      // severity === 'low' 或 escalation.required（生成时计数；UI 复核后本地重算）
    byCategory: Record<string, number>;
  };
  elements: ContractElements;
  items: ReviewItem[];
  knowledgeStatus: {
    configured: boolean;
    available: boolean;
    datasetIds: string[];          // 实际使用的 ACL 过滤后可访问集合
    missingDatasetIds: string[];   // 来自响应 missing_dataset_ids
    topK: number;
    similarityThreshold: number;
    retrievedChunks: number;
    degradedReason?: 'not_configured' | 'no_accessible_dataset' | 'offline' | 'auth_required' | 'retrieval_failed';
  };
  lawLibraryStatus: { aligned: boolean; configVersion: string | null; bundledId: string; bundledVersion: string };
  diagnostics: { droppedUnverified: number; fuzzyAnchored: number; gradeOverridden: number; failedGroups: number; droppedCitations: number; skippedRules: number };
}
```

字段约束：
- `severity` 与 `negotiationTier` **永远由生效规则锁定**（`severity` 直接取规则；`negotiationTier` 取 `default_tier`）：确定性发现由规则决定；LLM 输出不一致时后处理锁回并记 `gradeOverridden`。
- `legalBasisStatus` 与 `legalBasisRefs` 由后处理统一裁决（3.5/4.5）：模型不得输出不在快照中的法条；`legalBasisRefs.length === 0` 时必须 `not_found`，UI 精确显示「未在法规库找到对应依据」。引用展示格式遵循契约 §8：`《法名》第 X 条（vYYYY.MM）`。
- `evidence` 必须完整保留：解析/序列化/复制/UI 映射不得裁剪；旧 `parseRiskFindings` 丢 evidence 的问题只存在于 legacy 路径，v2 走独立严格解析器。
- `configVersion` 与 `configSource` 成对：builtin 时 `configVersion:null`、`configSource:'builtin'`，不得写 0 或伪造版本。
- `fallbackTexts` 与 `proposedText` 的契约映射：`proposedText` = 规则 `revisions` 中与 `default_tier` 对应槽位文本（`must_hold→a`、`priority→b`、`concede→c`；`legal_confirm→a` 且在详情标「需法务确认」）；`fallbackTexts` 携带除建议槽外其余槽位（按 must_hold→priority→concede 排序）；UI「用让步版」固定取 `concede`（c）槽，若与建议相同则不显示。用户编辑后的 `finalText` 存 `decisions.json`，不覆盖 `result.json`。

#### 3.3.2 schema 校验与兼容策略

- 校验实现：`apps/desktop/shared/contract-review/result/schema.ts`（引入 `zod` 直接依赖；仓库 `packages/config` 已用 zod，apps/desktop 声明同版本；若不新增依赖则手写等强度 validator，测试同等覆盖）。
- 读取流程 `parseReviewPackage(raw)`：
  1. `schemaVersion === 2`：校验必填字段/类型；未知附加字段保留（`.passthrough()`，兼容小版本新增字段）；`items[].evidence` 逐项校验并原样保留。
  2. 旧格式（`schemaVersion` 缺失或 `riskFindings`/`comparisons` 形态）：不抛错、不伪造证据，返回 `{kind:'legacy', findings, report}` 给 legacy UI。
  3. 无效 v2：返回 `{kind:'invalid', error}`；UI 显示人类可读「审查结果无法读取（格式无效）」+ 重新审核 CTA；原始内容不显示（如需诊断放 PayloadDialog）。
- 版本策略：v2 内新增可选字段为兼容变更；破坏性变更升 `schemaVersion: 3` 并提供迁移器；写盘 `result.json` 与 IPC 返回均带 `schemaVersion`。

### 3.4 内置通用清单 / 规则 schema（与平台 `review_rules` 同构）

#### 3.4.1 平台规则（契约 v1 §2.6，权威形状）

平台规则字段固定为：`id`（小写稳定 id）、`category`（闭集：`general/parties/scope/payment/delivery/change/ip_confidentiality/breach/dispute/attachments/negotiation` + `bim_special/software_special/procurement_special`）、`title`、`severity`（`high/medium/low`）、`enabled`（缺省 true）、`checkpoints: string[]`（1–20 项）、`tiers`（固定三槽 `["must_hold","priority","concede"]`）、`default_tier`（`must_hold/priority/concede/legal_confirm`，缺省 `priority`）、`revisions{a,b,c}`（三键非空）、`basis`（来源标注，如 `公司规则 · 合同注意事项 四-1`）。

**与任务口径的字段对齐（adapter 归一化，不改契约）**：

| 任务描述字段 | 契约 v1 对应 | 桌面内部 `EffectiveRule` |
|---|---|---|
| `id/title/category/severity/enabled` | 同名 | 同名 |
| `checkPoints{question,failCondition,tier}` | `checkpoints: string[]` + `default_tier`（无逐条 failCondition 结构化字段） | `checkPoints[]` 由 `checkpoints[i]` 派生：`{id:'cp'+(i+1), question: 该字符串, failCondition: '', tier: default_tier}`；确定性 checker 的失败条件在 seed 元数据/checker 内定义 |
| `negotiationTier` | `default_tier` | `negotiationTier`（同名语义） |
| `revisions{a,b,c}` | 同名 | 同名；tiers 与 a/b/c 固定对应 |
| `legalBasisRefs` | **契约无此字段**（只有自由文本 `basis`） | 来自桌面 seed 元数据 `_desktop.legal_basis_refs` 和/或法规库本地关键词检索；平台规则未提供时由 3.5 检索补充，不要求平台写该字段 |
| `contractTypes/roles/source` | **契约无此字段** | 桌面 seed 元数据 `_desktop.contract_types/roles`；平台新增规则默认 `['*']`/`['*']`；`source` 由桌面合并结果生成 |
| `tiers` | `["must_hold","priority","concede"]` 固定 | 校验异常则跳过该规则并记诊断 |

#### 3.4.2 内置 seed 位置、结构与数量级

- 位置：`apps/desktop/shared/contract-review/seed/general-rules.json`（随应用打包只读产品数据，不进平台下发、不受 profile 签名限制）；法规快照：`apps/desktop/shared/contract-review/law/library.json`。
- 顶层：`{ schemaVersion: 1, seedVersion: '2026.12.0', rules: DesktopSeedRule[] }`；`DesktopSeedRule` = 契约 `review_rules` 项的全部字段 + 可选桌面专用扩展对象 `_desktop?: { contract_types?: string[]; roles?: ('party_a'|'party_b'|'*')[]; legal_basis_refs?: Array<{ law_id?: string; law_name: string; article_no: string; version?: string }>; checkers?: Array<{ checkpoint_index: number; key: string; params?: Record<string, unknown> }> }`。`_desktop` 仅为 seed 元数据，平台契约与配置不需要也不存储；adapter 归一化后映射进 `EffectiveRule`。
- 加载：`seed/load.ts` 静态 JSON import（打包内联），模块加载即用 schema 校验（fail loud）；`seedVersion` 写入 `config-snapshot.json`；不做运行时用户可写/网络更新。
- 数量级（内容由内容 worker 出，本 spec 定结构/加载/验收）：
  - 目标首发 80–120 条（v2 内容层口径：11 类通用 + BIM/软件/采购/分包/NDA 专项）。
  - P0 最小可验收 seed：11 类每类 ≥3 条 + 金标五类合同（BIM/软件委托开发/采购/分包/NDA）各有 ≥5 条通用/专项覆盖，合计 ≥40 条；每条带非空 `checkpoints`/`revisions{a,b,c}`（内容最终由内容 worker 填，规格为结构约束）。
  - 假设：内容 worker 在 W3/W4 合并前交付 ≥40 条最小 seed；若不成立，影响为金标召回验收无法达门槛，最小回退是先以 11 类每类 ≥2 条共 22 条骨架跑通流程（召回指标顺延，引用/定位/配置等硬门槛不放宽）。

#### 3.4.3 企业配置如何覆盖 / 追加（`rules/resolve.ts`）

- 企业配置存在时（`configSource='enterprise'`），`effectiveRules = resolveEffectiveRules(seed, enterprise)`：
  1. **契约 v1 基线（无顶层 enabled_rule_ids）**：企业 `review_rules` 是**完整清单**（对应平台种子 `seed/contract_review_config.json` 含全部启用规则）。对每条企业规则：
     - 若 `id` 命中内置 seed → 覆盖核心字段（`category/title/severity/enabled/checkpoints/tiers/default_tier/revisions/basis`），继承 seed `_desktop` 元数据（`contract_types/roles/legal_basis_refs/checkers` 按 `checkpoint_index` 对应到同位置 checkpoint；企业增删 checkpoint 时仅索引仍在范围的 checker 继承），`source='builtin+enterprise'`；
     - 若 `id` 不命中 → 追加为新规则 `source='enterprise'`，无桌面元数据，`contractTypes/roles=['*']`，仅 LLM 语义审查；
     - seed 中未被企业清单列出的规则**不自动追加**（企业清单是权威；停用/删除由平台决定）；`enabled=false` 的规则保留在配置与快照中但不进入新审核。
  2. **兼容扩展（若契约后续/适配器遇到顶层 `enabled_rule_ids`）**：adapter 容错接受该可选字段；存在时以 seed 全量为基线，按集合启停，再叠加企业规则覆盖/追加（覆盖时为 `builtin+enterprise`；追加为 `enterprise`）。
  3. **未知枚举/非法规则容错（契约 §9.2）**：未知 `category`/`severity`/`default_tier`/非法 `tiers` → 不猜测、不映射为 high/medium，跳过该规则并 `diagnostics.skippedRules++`；未知 `business_lines` 值忽略。
  4. **`legalBasisRefs` 快照校验**：seed/规则提供的法律引用经 3.5 校验，库外/旧法引用丢弃并记 warning（不阻断规则；该项引用可能降为 `not_found`）。
  5. **按输入过滤**：`contractTypes` 与 `roles` 匹配本次 `input.contractType`/`myRole`，并按业务线追加对应专项分类规则（`bim_special/software_special/procurement_special`）；结果写入 review `config-snapshot.json` 与 `effective-rules.json`。

### 3.5 法规库快照 schema 与引用校验（契约 §8）

#### 3.5.1 快照 schema（`shared/contract-review/law/library.json`）

```json
{
  "schemaVersion": 1,
  "id": "product-law-library",
  "version": "2026.12",
  "generatedAt": "2026-12-01T00:00:00+08:00",
  "source": "product-legal",
  "laws": [
    {
      "lawId": "prc-civil-code",
      "lawName": "中华人民共和国民法典",
      "shortName": "民法典",
      "status": "effective",
      "effectiveFrom": "2021-01-01",
      "effectiveTo": null,
      "repealedBy": null,
      "articles": [
        { "articleNo": "第五百零九条", "text": "当事人应当按照约定全面履行自己的义务。……", "status": "effective", "effectiveFrom": "2021-01-01", "effectiveTo": null, "source": "…" }
      ]
    }
  ]
}
```

- 字段：法规 id/法名/简称/生效废止状态/生效废止日期/被替代法/条号/原文/条文状态；只读随应用打包；`id`/`version` 使用契约 `YYYY.MM` 格式。
- 版本对齐（契约 §8）：`config.law_library.id` 与 `version` 必须同时等于打包快照的 `id` 与 `version` 才能启用企业模式法条引用（`builtin`/离线用打包快照）。不一致 → `lawLibraryStatus.aligned=false`，**所有 item 的 `legalBasisRefs` 强制清空、`legalBasisStatus='not_found'`**，只读设置与结果页显示「法规库版本不一致（配置 vX / 本地 vY），法条引用已停用，未在法规库找到对应依据」；不把旧/新版本条号冒充当前配置版本。最小回退是随应用发版同步快照（P1 可由平台提供法规库下载接口）。
- 本地法规检索：无网络/无嵌入——按 seed/规则 `legal_basis_refs` 精确命中 + 按规则标题/checkpoints/条款关键词在快照中做规范化子串匹配，产出 `LawHit[]`（含 `lawId/lawName/articleNo/version/quote/status`）；仅取 `effective` 且审核日在有效期内的。

#### 3.5.2 引用校验规则（提示词 + 后处理双重约束）

1. **提示词纪律**（`contract_review_group/SKILL.md` + `prompts/system.md`）：输入只给本次 `lawHits[]`（每项 `refId` + 法名 + 条号 + version + 原文片段）；要求 `legalBasisRefs` 只能从输入条目选择并原样输出 `refId`；输入为空必须输出 `legalBasisRefs: []`、`legalBasisStatus:"not_found"`；**禁止凭记忆写任何法名/条号/条文**；无依据必须写「未在法规库找到对应依据」。
2. **后处理强校验**（`law/validate-citations.ts`）：
   - 模型输出视为不可信：按 `refId` 或 `lawName+articleNo` 回查本次 `LawHit[]` 与快照；只接受命中条目。
   - 法规 `status==='effective'` 且审核日（本地日期）在 `effectiveFrom`~`effectiveTo` 内；条文同规则（旧法/已废止/已修订失效版本一律拒绝）。
   - `quote` 规范化空白/全半角标点后必须是条文 `text` 的连续子串（长度 ≥10 字符）；否则丢弃该 ref。
   - 用快照字段重写 `lawId/lawName/articleNo/version/quote`，不采信模型元数据；最终为空 → `legalBasisStatus='not_found'`；丢弃数记 `diagnostics.droppedCitations`。
3. **UI 展示**：`found` 显示 `《法名》第 X 条（vYYYY.MM）` + 原文片段；`not_found` 精确显示「未在法规库找到对应依据」。

---

## 4. 关键模块设计

### 4.1 配置消费（Main + Renderer）

#### 4.1.1 Main：`apps/desktop/electron/main/contract-review/config-service.ts`（新增）

职责：平台配置拉取/缓存/版本状态机/错误分类/ACL 缺失/feature gate；唯一能读 `PlatformSession.ticket()` 并请求平台配置的模块。

依赖：`PlatformSession`（现成：`ticket()`、`knowledgeConnection()`、`managedByPlatform()`、`handleAuthFailure()`、`noteAccessDisabled()`）、`platform-session.ts` 的 bootstrap 解析（扩展 `tenant.app_configs`）、`shared/contract-review/config/platform-adapter.ts`、`config-cache.ts`、`dataDir`。

接口（示意）：
```ts
export interface ContractConfigService {
  getState(): ContractConfigState;
  onChange(cb: (s: ContractConfigState) => void): () => void;
  ensureFresh(opts?: { forceAcl?: boolean; reason?: 'login'|'open'|'start-review'|'manual'|'update' }): Promise<ContractConfigState>;
  onBootstrapChanged(features: { contractReview?: boolean }, pointer?: { config_version?: number; updated_at?: string }, userKey: string): void;
  pinForReview(): PinnedConfigSnapshot; // 复制 active 或 builtin 到 review 目录快照源
  onAuthOrLogout(userKey?: string): Promise<void>; // 401/112/退出登录时清当前用户缓存
}
```

状态机 `ContractConfigState`：
```ts
type ConfigPhase = 'idle' | 'syncing' | 'ready' | 'stale' | 'unconfigured' | 'auth-required' | 'access-disabled' | 'feature-off';
interface ContractConfigState {
  phase: ConfigPhase;
  source: 'enterprise' | 'builtin' | 'cache'; // 新审核将使用
  userKey: string;
  active?: { configVersion: number; updatedAt?: string; publishedAt?: string; publishedBy?: { id: string; displayName: string }; changelog?: string; etag: string; fetchedAt: string; stale: boolean };
  newVersion?: { configVersion: number; updatedAt?: string; discoveredFrom: 'bootstrap' | 'config' };
  lastError?: { kind: 'server'|'network'|'auth'|'forbidden'|'invalid'|'regression'; message: string; retryable: boolean; at: string; requestId?: string };
  knowledge: { datasetIds: string[]; missingDatasetIds: string[]; topK: number; similarityThreshold: number };
  lawLibrary: { configuredId: string | null; configuredVersion: string | null; bundledId: string; bundledVersion: string; aligned: boolean };
  lastCheckedAt?: string;
  etagMatched?: boolean;
}
```

调度细节：
- 登录成功/bootstrap 转 ok（新登录/换账号/切设备首次）→ `onBootstrapChanged` + `ensureFresh({forceAcl:true})`；进入合同智能体/设置页 → `ensureFresh({forceAcl:false})`（60s 内已成功可跳过普通拉取；手动刷新/立即更新强制 `forceAcl:true`）；开始新审核 → `ensureFresh({forceAcl:true})`（等待上限 5s，失败按 3.1.5/3.2 回退缓存或内置）。
- 5xx 自动重试：`2s/10s/30s` 最多 3 次；只对 5xx/网络/超时/`code:500` 重试；401/112/403/404/115/321 不自动重试。
- 单飞（in-flight promise 合并）；登出/401/112 时 abort 当前请求；`onAuthOrLogout` 清当前用户缓存目录（契约 §4.5）。
- `feature.contractReview===false` → `phase:'feature-off'`，source=builtin，不请求端点（但假设契约 §9.2 旧平台缺字段：仍尝试一次 GET，404 回退内置）。
- 不把票/ETag 原始值/平台 message 直接暴露给 renderer；renderer 只拿 `ContractConfigState`（`etagMatched` 布尔、版本/时间/发布人/知识库集合/错误人类可读文案）。

#### 4.1.2 Main：`config-cache.ts`（新增）

职责：按用户目录的缓存读写、origin/userKey 校验、原子写、损坏隔离、清除时机；依赖 `node:fs/promises`、adapter（schema 校验）。

#### 4.1.3 IPC / preload 增量

- 新增通道（由 `contract-review/contract-ipc.ts` 注册，`ipc.ts` 只加接线；preload `api.ts` + `api-types.ts` 同步）：
  - `sparkii:contractConfigState` → `ContractConfigState`
  - `sparkii:contractConfigRefresh`（`{ forceAcl?: boolean }`）→ 最新 state
  - `sparkii:contractConfigUpdateNow` → 强制无 `If-None-Match` 拉取、应用并清除 `newVersion`
  - 事件 `sparkii:event:contract-config`（状态变化，不推票/原始响应）
  - `sparkii:openPlatformContractSettings`（仅管理员；Main 校验角色与 `server.base_url` 后 `shell.openExternal`，只允许 http/https 同源 URL）

#### 4.1.4 Renderer：只读设置页 + 同步状态 + 立即更新 + 回退

- 组件 `surface/components/ReadonlySettings.tsx`（W6）：只读展示：配置来源（企业配置 vN / 缓存 vN / 通用内置清单）、发布人/发布时间/发布说明（来自契约字段，缺省不展示）、同步状态（ETag 匹配/有新版本/上次检查时间）、刷新与「立即更新」、管理员跳转平台管理、知识库可访问名称（用 bootstrap `tenant.knowledge_datasets` 对 id 映射）与「部分知识库你无权访问（N 个）」、法规库版本与对齐状态、未登录/离线/未配置/5xx 说明；**无任何配置写入控件**。
- 页头与设置页显示「新版本 vN · 立即更新」（内联按钮，不弹模态）；点击调用 `contractConfigUpdateNow` 清除提示；下一次新审核自动使用最新 active。
- 5xx stale 错误条：常驻、可手动关闭、有「重试」、浅/深色可读（risk/warn tokens）；关闭只隐当前提示，`stale` 在设置页仍可见；不自动消失。
- 未登录/未配置/离线无缓存：`source=builtin`，工作台、确认条、结果页、只读设置全部标「通用内置清单」，不显示企业模板/知识库/公司名。

#### 4.1.5 文件级改动清单（W1）

| 文件 | 动作 | 说明 |
|---|---|---|
| `apps/desktop/shared/contract-review/config/platform-adapter.ts` | 新增 | 契约响应→`NormalizedContractConfig`；容错/未知枚举/大小校验；**契约字段变更唯一修改点** |
| `apps/desktop/shared/contract-review/config/types.ts` | 新增 | `NormalizedContractConfig` / `ContractConfigState` 共享类型 |
| `apps/desktop/electron/main/contract-review/config-cache.ts` | 新增 | 按用户缓存读写/隔离/origin |
| `apps/desktop/electron/main/contract-review/config-service.ts` | 新增 | 拉取/单飞/重试/状态机/feature gate/ACL missing/强制 ACL 刷新/事件 |
| `apps/desktop/electron/main/platform-session.ts` | 修改（小） | `BootstrapModel.tenant` 增加 `appConfigs`（解析 `tenant.app_configs.contract_review`） |
| `apps/desktop/electron/main/contract-review/contract-ipc.ts` | 新增 | 注册配置+审核/决策/导出 IPC |
| `apps/desktop/electron/main/ipc.ts` | 修改（接线） | 调 `registerContractReviewIpc`；现有逻辑不改 |
| `apps/desktop/electron/preload/api.ts`、`api-types.ts` | 修改 | 暴露配置状态/刷新/立即更新/打开平台设置 |
| `apps/desktop/agents/contract-review/surface/components/ReadonlySettings.tsx` | 新增（W6） | 只读设置 UI |
| `apps/desktop/test/contract-config-service.test.ts`、`contract-config-cache.test.ts` | 新增 | 见 6.3 |

### 4.2 文档结构与锚点

#### 4.2.1 `document.read` 增强（向后兼容）

- 现有 `ParsedDocument`（`packages/connectors/src/document/types.ts:1-28`）保留 `text/kind/engine/meta` 不变；新增可选 `structure?: DocumentStructure`，**仅当入参 `includeStructure:true` 时返回**（其它智能体/旧调用输出逐字不变，现有 `workflow-document-read.test.ts` 不回归）。

```ts
export interface DocumentBlock {
  id: string;                 // 稳定：doc:block:<index>（同文件同解析器版本稳定）
  kind: 'heading' | 'paragraph' | 'table' | 'cell' | 'listItem' | 'pageBreak';
  page?: number;              // 1-based
  paragraph?: number;         // 0-based 段落序（docx/txt）
  charStart: number;          // 相对 structure.text 的 UTF-16 offset
  charEnd: number;
  text: string;
  clauseNo?: string;          // 引擎阶段回填
  locator?: { source: 'pdf'|'docx'|'ocr'|'text'; page?: number; itemIndex?: number; paragraphIndex?: number };
}
export interface DocumentStructure {
  parserVersion: string;      // 例如 "doc-struct-v1"
  text: string;               // 与 ParsedDocument.text 完全一致
  blocks: DocumentBlock[];
  pages?: Array<{ page: number; charStart: number; charEnd: number }>;
}
```

- `executeDocumentRead`（`electron/main/document-read.ts:449-570`）：
  - `args.includeStructure === true` 时构建并附 `data.structure`；默认 false 不计算（无性能回归）。
  - PDF native：扩展 `probePdf`（`packages/connectors/src/document/native-markdown.ts:142-162`）保留每页 `getTextContent()` 的 `str/transform/width/height` 与 item 顺序（现在 offset 被丢弃），在保持 `pdfPagesToMarkdown` 输出逐字一致的同时生成页内 item→char offset 映射，按行/段聚合 blocks；`pages[]` 给页范围。
  - docx：`docxToMarkdown` 现有路径保持 `text` 不变；structure 走 mammoth `convertToHtml` 块顺序生成 blocks + paragraph index（与 docx-preview 的段落序同源；真实 fixture 校验顺序一致）。
  - txt/md/csv：按行/空行分段，offset 直接映射。
  - OCR（`document-read.ts:502-512` 走 `runOcr`，`packages/document-parse` 按页输出 `# 第 N 页`）：structure 按 OCR 页输出建页范围与段落 blocks；**扫描件无文本层坐标** → `locator.source='ocr'` 只有 page/段落，不做页内 bbox 高亮（降级为跳页 + 详情原文引用，不伪造坐标）。
  - 稳定性：同文件字节 + 同 `parserVersion` 两次解析 `structure.text`/blocks 偏移/pages 必须逐字节相同；`parserVersion` 进结果包 `document.parserVersion`；sha256 进结果包。
- 接口策略：不新增工具名（避免 manifest/tools/capabilities 连锁改动），复用 `document.read` 可选入参；`parseDocumentPreview` IPC（`ipc.ts:4686`）同步可选返回 `structure` 供预览定位。
- 多文件：不在 P0；仍只消费 `documents[0]`，其余计入 `meta.ignoredCount`（`document-read.ts:166-169,458`）；合同 UI 仅允许单选。

#### 4.2.2 预览定位与高亮（Renderer）

- `DocumentPreview.tsx` 增强（保留现有 props 兼容，扩展 `structure`/`focusAnchor`/`onReady`）：
  - **PDF**：在现有 canvas 渲染（`DocumentPreview.tsx:33-72`）上为每页构建透明文本层 spans（用同一 `pdfjs-dist` 的 `page.getTextContent()` item `transform/width/height` + viewport 变换；不引入新依赖）。收到 `{quote, anchor}` 时：按 `structure.pages` + `charStart/charEnd` 找页，优先在页内规范化文本匹配 quote 命中 span 范围，叠加高亮层（琥珀 `#FDE68A` + `#B45309` 下划线）并 `scrollIntoView({block:'center'})` 跳页；已采纳改法用绿 `#BBF7D0/#15803D`。
  - **docx**：`docx-preview.renderAsync` 现有渲染（`DocumentPreview.tsx:74-100`）后，按 `structure.blocks` 的段落/表格顺序与渲染 DOM 块元素建立 `blockEls[]` 序号映射；命中 quote 时在对应块内用 Range 包裹高亮并滚动；序号不匹配时退化为全 DOM 文本节点唯一匹配 quote；仍失败 → 跳相关段落/顶部 + 详情区引用，不伪造高亮。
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
| `apps/desktop/test/document-structure.test.ts`、`contract-preview-anchor.test.tsx` | 新增 | 偏移稳定、PDF 高亮、docx DOM 定位、OCR 降级 |

### 4.3 确定性检查引擎（新模块，纯函数）

#### 4.3.1 位置与职责

- `apps/desktop/shared/contract-review/engine/**`（纯 TS，无 Node/Electron/模型依赖）；入口 `evaluateContract({ structure, effectiveRules, input, company }) → EngineSnapshot`。
- 与现有 `procurement-review/engine` 关系：**不复用代码**（其类型/逻辑绑定采购计划行与库存事实表，feasibility §5）；只复用「确定性 evaluate→snapshot→后续输入，LLM 只解释不改级」模式。

#### 4.3.2 输出 `EngineSnapshot`（写 `reviews/<reviewId>/engine.json`）

```ts
export interface EngineSnapshot {
  engineVersion: string;
  clauses: Array<{ id: string; clauseNo?: string; heading?: string; charStart: number; charEnd: number; text: string }>;
  elements: ContractElements;
  checks: Array<{ ruleId: string; checkPointId: string; status: 'pass'|'fail'|'unknown'; severity: Severity; negotiationTier: NegotiationTier; quote: string; anchor: Anchor; details: Record<string, unknown> }>;
  findings: ReviewItem[]; // source 至少 'deterministic'；后续可被 LLM 补 rationale/proposedText 变 'deterministic+llm'，级不变
  stats: { clauseCount: number; failCount: number; unknownCount: number; elementFieldCount: number };
}
```

#### 4.3.3 能力清单（P0 v1）

1. **条款切分**：`structure.blocks` + 正则识别中文条款编号（`第[一二三四五六七八九十百]+条`、`^\d+(\.\d+)*[.、]`、`^[一二三四五六七八九十]+、`、`（[一二三…]）`）；输出条款区间与 `clauseNo`；无法识别按段落兜底（`clauseNo` 可空）；稳定 id 由块序/offset 决定。
2. **要素抽取**（全部带 anchor/quote；写入 `ContractElements`）：主体（甲乙方名称 + `company.legal_name`/aliases 我方识别）、合同编号、签署/生效日期、金额（阿拉伯 + 中文大写 + 币种）、税率/发票、付款节点（条件/比例/金额/天数）、交付/验收/质保、违约金/赔偿上限、争议解决/管辖、知识产权、保密期限、附件清单、签署页。
3. **确定性检查**（`checker` 驱动；每个 `checker.key` 为纯函数；规则来自 seed/配置）：
   - 金额大小写不一致（`amount.case-mismatch`）；
   - 付款节点比例合计（`payment.percent-sum`：≠100% 或节点金额合计≠合同金额，容差按规则参数）；
   - 日期先后矛盾（`date.order`：签署晚于生效、交付晚于验收、质保结束早于验收等）；
   - 主体一致（`party.consistency`：首部/正文/签署页不一致、简称/全称混用；命中 `company.legal_name`/`aliases` 黑名单时提示用全称；企业未配置时不把未知名当事实）；
   - 禁用措辞（`wording.prohibited`：命中 seed/规则禁用措辞库即 fail，如「甲方满意」「另行协商」等，具体清单由内容 worker 定）；
   - 比例/数值阈值（`rate.threshold` 等）：仅在规则参数明确时判定，不硬编码法条数字；
   - 缺失类检查（`clause.presence`：必需条款主题不存在时 fail；quote/anchor 指向最相关段落或签署页末尾真实文本，rationale 说明「未找到 X 条款」）。
4. **确定性发现生成**：checker fail → 生成 `ReviewItem`：`reviewPointId='rule:<ruleId>#<checkPointId>'`（`source:'deterministic'`）；`severity/negotiationTier` 取生效规则；`proposedText`/`fallbackTexts` 按 3.3.1 规则槽位生成；`rationale` = 规则问题/失败条件 + 抽取值（如「大写壹佰万元与数字 ¥1,200,000 不一致」）；`evidence` 至少含 `contract` + `rule`；`legalBasisRefs` 由规则 refs 经 3.5 校验填充。
5. **无 checker 的检查点**：不跑确定性逻辑，交给 LLM 分组审查；引擎不报错。
6. **不允许 LLM 改级**：引擎输出每个确定性发现的锁定 `(severity, negotiationTier)`；编排最终合并时后处理锁回（4.4/4.5）。

#### 4.3.4 文件级改动（W3，兼含 seed/法规库）

| 文件 | 动作 | 说明 |
|---|---|---|
| `apps/desktop/shared/contract-review/engine/types.ts` | 新增 | EngineSnapshot/检查输入输出类型 |
| `apps/desktop/shared/contract-review/engine/clause-split.ts` | 新增 | 条款切分 |
| `apps/desktop/shared/contract-review/engine/extract-elements.ts` | 新增 | 要素抽取 |
| `apps/desktop/shared/contract-review/engine/checks/*.ts` | 新增 | 各 checker 纯函数 + registry |
| `apps/desktop/shared/contract-review/engine/evaluate.ts` | 新增 | `evaluateContract` 入口与 findings 组装 |
| `apps/desktop/shared/contract-review/rules/schema.ts`、`categories.ts`、`resolve.ts` | 新增 | 契约规则 schema、分类/显示名映射、seed 加载、企业覆盖/追加 |
| `apps/desktop/shared/contract-review/seed/general-rules.json` | 新增（内容 worker 填） | 内置 seed（3.4.2） |
| `apps/desktop/shared/contract-review/law/library.json`、`lookup.ts`、`validate-citations.ts` | 新增（内容/法务填库；代码 W3） | 法规快照 schema/检索/引用校验 |
| `apps/desktop/test/contract-engine.test.ts`、`contract-rules.test.ts`、`contract-law.test.ts` | 新增 | 含 6.2 陷阱用例 |

### 4.4 审查编排（合同专用编排器）

#### 4.4.1 选型：合同专用编排器（不改通用 LinearRunner）

现状：`LinearRunner` 顺序 await、无 map/并发/条件（`packages/agent-host/src/workflow/linear.ts:3-31`；`WorkflowDef.engine` 只有 `'linear'`，`types.ts:12`）；`sendPrompt` 单步 300s 超时（`workflow.ts:354`）；步骤输出完整写会话 JSONL（`workflow.ts:890-896`）且无裁剪（feasibility §4）。

**决定**：新增合同专用编排器 `apps/desktop/electron/main/contract-review/orchestrator.ts`，不把 map/分组/预算塞进 `LinearRunner`。理由：① 其它智能体零行为变化；② 合同审核需要分组 map-reduce、预算、取消/断点、逐组持久化；③ 编排依赖 Main 的配置快照/文档结构/法规快照/知识检索/结果存储。

接入：
- `packages/agent-host/src/workflow/types.ts`：`WorkflowDef` 放宽为 `{ version: 1 | 2; engine: 'linear' | 'contract-review'; steps?: WorkflowStep[]; phases?: string[] }`（`linear.ts` 对 `steps ?? []` 防御）。
- `apps/desktop/agents/contract-review/agent/workflow.yaml` 改为：`version: 2`、`engine: contract-review`、`phases: [prepare, parse, deterministic, retrieve, review, verify, finalize]`。旧 `version:1/engine:linear` 仍被支持，其它智能体不变；旧合同会话只回放 JSONL，不重跑旧 workflow。
- `apps/desktop/electron/main/workflow.ts` 的 `runWorkflowLoop`：`def.engine==='contract-review'` 时调 `runContractOrchestrator`（传同一套 binding/admission/assertOwner、`sendPrompt`、journal、sessionId/profileId/input）；其余走原 `LinearRunner`。`resolveWorkflowTemplates` 对无 `steps` 的 v2 def 返回原 def。
- 不新增通用 `WorkflowRunner` 插件注册表（P0 避免过度设计）。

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
  5. 输出 schema：每项必须含 `ruleId/checkpointIndex/quote/rationale/proposedText/knowledgeRefIds?/lawRefIds?/confidence/escalation?`；模型只输出本组规则内项（未知 ruleId 丢弃并计数）；模型不回写 severity/tier（由规则锁定）。
- 确定性发现输入：以精简形式（ruleId/quote/severity/tier/要素值）给 LLM，要求只补 rationale/改法/证据、不回改级；模型漏掉确定性项不影响最终合并（最终以引擎发现为基底）。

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
- 写入时机：phase 切换、每 group 开始/完成/失败、取消/完成；临时文件+rename 原子写 `reviews/<reviewId>/progress.json`，并追加 session 自定义轻量条目 `contract_progress`（供事件流/历史）。
- UI 四阶段映射：`parse`→「解析」；`checklist`（deterministic+retrieve）→「对照清单」；`verify`（review+verify）→「核对原文」；`suggest`（finalize）→「生成建议」（mockup 05/14）。
- 跨页保持：离开再回来通过 `contractGetReview(reviewId)`/事件 + session 条目读取最新 progress；工作台常驻进度条与左栏状态点读同一状态（mockup 14）；不依赖页面级内存。
- 断点续跑：打开 review `progress.json` 为 `running` 但 Main 无该 run 记录（重启/崩溃/回收）或 `cancelled` → UI 显示「上次审核未完成/已取消」+「继续审核」；`contractStartReview({reviewId, resume:true})` 跳过已完成 phases（parse/deterministic 已有快照，已完成 groups 读 `partial/groups/<groupId>.json`）；原文档缺失/内容 sha 不一致 → 不允许续跑，提示重新审核。
- 部分结果：每完成一组写 `partial/groups/<groupId>.json`（原始输出 + 校验后 drafts）；最终 `result.json` 原子写成功后才置 completed/partial。

#### 4.4.5 Skill 调用与模型路由

- 新 skill：`apps/desktop/agents/contract-review/agent/skills/contract_review_group/SKILL.md`；旧 skills 文件保留（兼容旧会话/签名包/旧测试，不删），新链路不使用旧 `contract_risk_review`/`contract_report`。
- `agent/prompts/system.md` 更新：按输入规则/条款片段审查，严格输出 JSON，引用只用输入提供的法规/知识条目，不改级，不调用外部工具。
- 调用：`ctx.sendPrompt(skillPrompt('/skill:contract_review_group', groupInput), 'extract')`（复用 `skillPrompt` `/skill:<name> <JSON>` 约定，`linear.ts:33-39`；`workflow.ts:308-417`）。
- 模型路由：沿用 `setSessionModel`/`resolveSessionModel`/`selectModel`（会话覆盖 > `settings.routes[task]` > `settings.routes.default` > `defaultModel`，survey §3）：分组审查 task=`extract`；摘要计数/要素表/意见书均由确定性生成（不强制 LLM）。已知现状：manifest `modelRouting` 未被工作流选模型使用（feasibility §5），P0 不改该机制；若 owner 要求按智能体路由需另立平台任务。

#### 4.4.6 文件级改动（W4 编排部分）

| 文件 | 动作 | 说明 |
|---|---|---|
| `packages/agent-host/src/workflow/types.ts` | 修改 | `WorkflowDef` 支持 `engine:'contract-review'`、`steps?`、`phases?` |
| `packages/agent-host/src/workflow/linear.ts` | 修改（小） | `def.steps ?? []` 防御 |
| `apps/desktop/agents/contract-review/agent/workflow.yaml` | 修改 | `version:2 / engine: contract-review` |
| `apps/desktop/agents/contract-review/agent/skills/contract_review_group/SKILL.md` | 新增 | 分组审查提示词（引用纪律/输出 schema/不改级） |
| `apps/desktop/agents/contract-review/agent/prompts/system.md` | 修改 | 新职责与禁令 |
| `apps/desktop/agents/contract-review/manifest.yaml` | 修改（小） | `version` 递增；`knowledge.backend` 保持 `bm25`（见 4.8 说明） |
| `apps/desktop/electron/main/workflow.ts` | 修改 | `runWorkflowLoop` 按 engine 路由；复用/导出 `sendPrompt`/journal |
| `apps/desktop/electron/main/contract-review/orchestrator.ts`、`progress.ts`、`run-registry.ts` | 新增 | 编排/进度/断点/取消 |
| `apps/desktop/shared/contract-review/result/schema.ts`、`parse.ts` | 新增 | v2 校验/旧结果兼容 |
| `apps/desktop/test/contract-orchestrator.test.ts`、`contract-result-schema.test.ts` | 新增 | 见 6 节 |

### 4.5 证据回查与定位

#### 4.5.1 回查流水线（`shared/contract-review/evidence/recheck.ts`，纯函数）

对每个候选 `ReviewItem`（确定性 + LLM）：

1. **合同 quote 定位**：
   - `normalizeForMatch(text)`：统一空白（PDF 断行/多空格→单空格）、去零宽字符；保留中英文标点；同时建归一化串→原文索引映射数组。
   - 用归一化 quote 在 `DocumentStructure.text` 查找：
     - 唯一命中 → `anchor` 校正为真实 `charStart/charEnd` + 回填 `page/paragraph/clauseNo`，`verified=true, confidence='exact'`；
     - 多处命中 → 若模型给出 `clauseNo/page` 且提示范围唯一命中则采用；否则取首次命中但 `verified=false, confidence='exact'` 并强制 `escalation.required=true, reason='原文多处匹配，需人工确认'`（降级待确认）；
     - 未命中 → 去掉首尾标点/空白重试；仍未命中 → 模糊匹配（归一化后相似度≥0.9 且唯一）→ 接受但 `verified=false, confidence='fuzzy'`，强制 `escalation.required=true, reason='原文定位为近似匹配，需人工确认'`；
     - 仍失败：LLM 项**丢弃**（`diagnostics.droppedUnverified++`）；确定性项异常则丢弃并记错误（不应发生，测试覆盖）。
   - 保留项：`evidence` 补/规范至少一条 `{kind:'contract',quote,anchor}`；`anchor` 以回查为准，不采信模型 offset/page。
2. **规则证据**：按 `ruleId` 在 `EffectiveRuleSet` 回查，存在则写入 `{kind:'rule',ruleId,checkPointId,title}`；不存在 → LLM 项不属于本次清单，丢弃。
3. **法条证据/引用**：按 3.5.2 校验；`legalBasisRefs` 与 law evidence 同步重写；未命中全丢弃；`legalBasisStatus` 重算。
4. **知识证据**：模型只能引用本次检索结果 `knowledgeRefIds`；按 id 回查 `KnowledgeChunk[]`，用检索返回的 `documentName/documentId/datasetId/chunkId/quote` 重写（不采信模型自写文档名/片段）；找不到 id 的引用丢弃；无任何有效 evidence 且非确定性 → 丢弃。
5. **去重与合并**：
   - 以 `(ruleId, checkPointId, 规范化 quote)` 去重；同位置/同规则保留证据更全、source 优先级 `deterministic > deterministic+llm > llm`；确定性发现永不因 LLM 省略而丢失。
   - 与确定性发现同规则同 anchor 的 LLM 项合并为 `deterministic+llm`，保留确定性级/档，补 LLM rationale/合法改法/校验后证据；LLM 改级/改档被锁回，记 `gradeOverridden`。
   - 确定性锁：每个存在 checker/确定性发现的 ruleId，最终项 `severity/negotiationTier` 强制 = 引擎锁值。
6. **改法回退**：`proposedText` 为空时：优先 LLM 最小改动文本（非空且长度 ≤ quote 长度×3，否则视为整段重写拒绝）→ 规则 `revisions[slot(default_tier)]` → 仍空则 `proposedText=''` 且 UI 提示「无自动改法，请人工补充」（不编造）。`fallbackTexts` 按 3.3.1 从规则 `revisions` 生成。
7. **summary 重建**：按最终 items 计算 `total/mustFix/negotiate/confirm/byCategory`（`confirm` = `severity==='low' || escalation.required`）。

#### 4.5.2 文件级改动（W4 证据部分）

| 文件 | 动作 | 说明 |
|---|---|---|
| `apps/desktop/shared/contract-review/evidence/normalize.ts` | 新增 | 文本规范化与 offset 映射 |
| `apps/desktop/shared/contract-review/evidence/recheck.ts` | 新增 | quote 回查、证据回源、去重、锁级、改法回退 |
| `apps/desktop/test/contract-evidence.test.ts` | 新增 | 命中/多处/模糊/无锚丢弃/证据保留/去重/锁级 |

### 4.6 改法与谈判档位（复核状态与持久化）

#### 4.6.1 三档口径与动作

- 档位按契约：`tiers=[must_hold, priority, concede]` ↔ `revisions.{a,b,c}`；`default_tier` 可为 `legal_confirm`（需法务确认，建议改法取 revisions.a）。「需法务确认」是独立标记（生成时 `severity==='low'` 或 `default_tier==='legal_confirm'` 置位；用户也可手动标记/撤销），不混入 a/b/c 槽位；不创建平台待办/通知，仅本机标记 + 随审查意见书导出给法务。
- `proposedText`：最小改动替换 `quote` 区间（非整段重写）；用户可编辑，结果存 `decisions.json.finalText`，不覆盖 `result.json`（结果包保持审查快照，可追溯/重跑）。
- 「用让步版」：固定取规则 `revisions.c`（concede）；若与当前建议改法相同（default_tier=concede 或 legal_confirm 且建议同为 c）则不显示/禁用并说明。用户可在详情看到其余档位文本（来自 `fallbackTexts`）。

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
- 默认值初始化：首次读取 review 时 `needsLegal` 默认 = `item.severity==='low' || item.negotiationTier==='legal_confirm' || item.escalation.required`；用户切换后以 decisions 为准；UI 需法务筛选 = `decisions.needsLegal===true`（并保留 item 生成置位的默认值）；本机可撤销。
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
   - 抬头：标题（「合同审查意见书」）、审查日期、合同文件名/类型/我方身份、配置来源与版本（`企业配置 vN` 或 `通用内置清单`）、发布人/时间（若有）、法规库版本、业务线/模板名（仅声明继承，不声称做过模板比对）。
   - 摘要：发现总数/必改/建议争取/需确认（生成时计数 + 复核后状态标注）。
   - 合同要素表（`elements`）。
   - 发现列表：按必改→建议争取→需确认分组；每项：编号、级别、谈判档位（中文：必须坚持/重点争取/可让步/需法务确认）、标题与规则点、原文引用（条款/页/quote）、为什么（rationale）、建议改法（若用户采纳/编辑/让步则用 `finalText` 并标档位）、依据（公司规则 title/basis；法条 `《法名》第X条（vYYYY.MM）` + 片段；知识文档名+片段；无法条时精确写「未在法规库找到对应依据」）、状态与备注。
   - 「需法务确认事项」专组：所有 `needsLegal=true` 或生成置位未撤销的项 + `role.escalation_targets` 升级对象（仅列在意见书，声明「随审查意见书导出给法务；本期不做平台待办或通知」）。
   - 已忽略（ignored）项：默认不进主体意见，附录列「已忽略项（不要求修改）」及原因可选；不得把 ignored 当作已采纳。
   - 法规依据附录：去重后的法条列表（法名+条号+version+原文片段）与快照版本声明；无引用则写「未在法规库找到对应依据」。
   - 内容全部来自持久化 `result.json` + `decisions.json` + 配置快照，**不调用 LLM 生成报告正文**（避免导出阶段幻觉/漂移）。
2. **修订版 docx** `kind='revised'`（生成式，不是原合同就地 redline）：
   - 由 `DocumentStructure.blocks` 重建一份标准排版新文档（标题/段落/表格按解析文本重建，不保留原合同字体/版式/页眉页脚；这是 P0 口径）。
   - 仅对 `decisions.status==='accepted'` 的项应用修改：在定位到的 quote 原位置输出 `DeletedTextRun`（旧 quote）+ `InsertedTextRun`（`finalText`），真实 Word 修订（依赖 `features.trackRevisions: true` 与修订 run 标记）；其余未修改内容正常输出。
   - 批注：对已采纳修改项与 `needsLegal=true` 项插入 `CommentRangeStart/End` + `CommentReference`（`docx@9.7.1` 的 `Comment`/`Comments` API，生成 `word/comments.xml`），批注内容 = 级别/档位/为什么/依据摘要（无裸 JSON）。ignored 项不加修订、不加批注。
   - 未能在导出时回查定位的已采纳项：不应用任何修订以免错位；在文末附录「未自动应用的建议」列出其 quote/finalText/原因，并在导出结果中返回警告（面板常驻提示）。
   - `InsertedTextRun`/`DeletedTextRun`/`CommentRangeStart/End`/`CommentReference` 与 `features.trackRevisions` 若在当前 `docx@9.7.1`（`apps/desktop/package.json:43-46`）下无法完整产出 `comments.xml`，最小回退：用 `docx` 生成主体后，用 `jszip`（将 `jszip@3.10.1` 从传递依赖提升为直接依赖，`pnpm-lock.yaml:2101` 已有）注入/补丁 `word/comments.xml`、`[Content_Types].xml`、`word/_rels/document.xml.rels` 与 `w:ins/w:del` 标记；测试必须断言真实 XML 部件存在。
3. **清洁版 docx** `kind='clean'`：
   - 与修订版同一 `EditableDocModel`，渲染时直接应用全部 accepted 修改（`finalText` 内联）、不加修订标记、不加批注；**正文必须等于修订版接受全部修改后的正文**（同一 replacement 算法；测试断言）。

#### 4.7.2 审批门、失败重试与路径安全

- **走现有审批门**：保持 `security/approval.yaml:1-3` 的 `report.export` 必审批、`highRiskDoubleConfirm:true`、`timeoutMs:300000`、默认 `Ask` 不变。
- 流程：
  1. Renderer 导出面板提交 `{sessionId, reviewId, kind, fileName}`（**不传**内容/路径）；按钮 busy 时禁用。
  2. Main `contractExport`：读 `result.json` + `decisions.json`（冻结当前 decisions digest）→ 构造导出模型 → 生成 docx `Buffer`（审批前生成，保证批准后写入的内容与摘要一致）→ 校验文件名/路径（见下）→ 构造 `connectorWriteProposal('report.export', summary, { format:'docx', path, content: base64(bytes), title })`，`summary` 与 `preview.lines` 为人类可读摘要（不显示 base64/JSON）。
  3. 审批 UI（现有 `ApprovalDialog`/右侧审批面板，APP 内模态）显示摘要/预览；批准后由现有 `decideApproval` 路径（`ipc.ts:4790-4970`）经 capabilityGateway/executor 调 `report.export` 写文件（`packages/connectors/src/report/index.ts:58-85` 写 bytes）；拒绝/过期/执行失败均返回结构化结果。
  4. 成功后写 `export-log.json`（`{kind,fileName,targetPath,proposalId,approvedAt,size,sha256,resultDigest,decisionsDigest,status}`）并更新会话自定义条目；失败写失败记录（不写半成品文件）。
- **文件名/路径安全**：
  - `fileName` 由面板输入（默认 `<合同基名>-<审查意见书|修订版|清洁版>-<YYYYMMDD>.docx`）：Main 调用 `shared/safe-filename.ts` 的 `sanitizeFileName` + 拒绝 `/ \ : * ? " < > |`、`..`、控制字符、Windows 保留名（CON/PRN/AUX/NUL/COM1-9/LPT1-9）、尾随点空格；强制 `.docx` 后缀；长度上限 120 字符；非法/空 → IPC 返回人类可读错误，不进入审批。
  - 目标目录固定为当前会话工作区 `output/contract-review/`（主进程基于 `chatSessions` 的 session workspace 解析，不信任 renderer 传来的绝对路径）；用 `workspace-file-service` 的 fence（`admit` + `verifyTarget`，`security/workspace-file-service.ts:1-140`）校验目标必须在 canonical workspace 内且非重解析点/链接；不在范围内 → 拒绝。
  - 旧 legacy 导出路径不变（仍可用）；新导出不走 `resolveExportPath` 的原生保存对话框（避免原生弹窗；改存位置通过切换会话工作区实现；面板提供「打开输出文件夹」用现有 `openWorkspace`/工作区能力）。
- **失败态**：审批拒绝/超时（300s 自动拒绝）/过期/写文件失败/路径校验失败 → 导出面板内常驻错误块（human message + 轻微原因提示，不显示 stack/JSON）、手动关闭 ×、「重试」与「改存位置」说明；文案为「重试（如审批已过期，会再次提示）」，**不承诺免重审**；同时状态栏/错误中心同步失败状态；不自动消失。
- **连点防重**：面板提交态 busy 禁用；Main 对同一 reviewId+kind 存在 pending proposal 时复用/拒绝重复提交（不产生两个待审批提案）。
- **导出记录**：`export-log.json` 追加每次尝试（成功/拒绝/失败），事件流写 session 自定义 `contract_export`；历史会话可查上次导出。

#### 4.7.3 文件级改动（W5）

| 文件 | 动作 | 说明 |
|---|---|---|
| `apps/desktop/electron/main/contract-review/export-docx.ts` | 新增 | 三种产物生成（opinion/revised/clean），修订 run/comment/XML fallback；纯函数式构建模型便于测试 |
| `apps/desktop/electron/main/contract-review/export-service.ts` | 新增 | 导出模型构建/路径围栏/提案创建/结果记录 |
| `apps/desktop/shared/contract-review/export/model.ts`、`filename.ts` | 新增 | EditableDocModel、文件名校验、replace 区间工具 |
| `packages/connectors/src/report/index.ts` | 修改（小） | 保留 `content` base64 写入路径；写文件错误映射稳定错误码；原子写 temp+rename |
| `apps/desktop/electron/main/contract-review/contract-ipc.ts` | 新增 | `sparkii:contractExport` 等 IPC |
| `apps/desktop/package.json` | 修改 | 若需 fallback 则显式声明 `jszip@3.10.1` 直接依赖（优先不引入） |
| `apps/desktop/test/contract-export-docx.test.ts`、`contract-export-approval.test.ts` | 新增 | zip XML 断言、清洁版等式、路径/文件名拒绝、审批失败重试 |

### 4.8 企业知识检索（SparkiiRAG；**纳入 P0**）

#### 4.8.1 是否进 P0 的决定与边界

- **纳入 P0**。理由：平台配置已含 `knowledge.dataset_ids` + `top_k`/`similarity_threshold`，产品口径要求「知识」作为依据来源与文档名+片段、`missing_dataset_ids` 提示，且平台 6 个生产库可直接联调。
- 边界与隐私：只发送查询片段（规则标题/checkpoints/条款节选 ≤400 字符）到平台 retrieval，**不上传整份合同**；知识库文档与检索结果均只经平台票访问（ACL 实时过滤）；如 owner 确认合同片段不得离开桌面，则改为本地-only：跳过企业知识检索，结果页/设置显示「企业知识未启用」，知识依据为空——影响为缺少知识来源引用，但其它硬门槛不变（本 spec 将企业知识检索保留为 P0，但把数据边界列为待拍板项，见第 7 节）。

#### 4.8.2 manifest / wiring 决策（为何不把 `knowledge.backend` 改为 `sparkiirag`）

- 现有 `manifest.yaml` `knowledge: {enabled:true, picker:hidden, backend: bm25}`（`agents/contract-review/manifest.yaml:8-11`）。可行性报告指出通用 `knowledge.search` 是单 backend 二选一（`electron/main/rag-search.ts:108-180`；`workflow.ts:447-488`），且改 `backend: sparkiirag` 会触发会话前知识库探活（`assertKnowledgeReady`，`ipc.ts:2536-2558`）与单默认库绑定语义（`rag-settings.ts:5-14`），无法满足「配置 `dataset_ids` + 离线回退 + 企业知识可降级不阻断」。
- **P0 决定**：不改 manifest `knowledge.backend`（保持 `bm25`，仅兼容 legacy）；新增专用主进程检索模块 `apps/desktop/electron/main/contract-review/knowledge-retrieve.ts`，由合同编排器直接调用，不向模型暴露任何 `dataset_id`/工具，也不走 `knowledge.search` 工具。wiring：
  - 平台托管模式：`resolveKnowledgeConnection({ backend:'sparkiirag', managedByPlatform: platform.managedByPlatform(), knowledgeConnection: platform.knowledgeConnection(), ... })`（`knowledge-settings.ts:157-180`）拿同源 origin + `spk_` 票，构造 `SparkiiRagClient`（`packages/connectors/src/sparkiirag/client.ts`）或直接调用其 `retrieve`；**绝不使用本地旧 Key**（托管态无票 → 降级 `auth_required`，不报错阻断审核）。
  - 非托管/离线：企业配置仅来自平台登录（缓存为离线只读），无平台连接 → 不检索企业知识，`knowledgeStatus.degradedReason='offline'`；不使用本地 BM25 corpus 冒充企业知识。
  - `agent/tools.yaml` 无需新增工具；若后续需要显式能力清单，可在 `capabilities.ts` 注释声明内部依赖，不影响模型工具白名单。

#### 4.8.3 query 构造与召回适配

- **query 构造**：按规则组/规则点，每组最多 2 条 query：`query = [规则 title, checkpoints 合并 ≤200字, 合同类型, 本合同相关条款节选 ≤400字].join(' ')`；dedupe 相同 query；按组内并发上限 4 执行；不把整份合同当 query。
- **调用参数**：`datasetIds = pinnedConfig.knowledge.datasetIds`（已 ACL 过滤）；`question=query`；`topK = clamp(pinnedConfig.knowledge.topK,1,20)`；`similarityThreshold = pinnedConfig.knowledge.similarityThreshold`；`vectorSimilarityWeight` 沿用客户端默认 0.3（`client.ts:81-94`；平台 `page_size` 封顶 20）。
- **召回适配**：`RetrievalResult.chunks[{content,documentId,documentName,datasetId,similarity,id,positions?}]` → `KnowledgeChunk {refId, chunkId:id, documentId, documentName, datasetId, quote: content 截断 ≤600 字符, score: similarity}`；按 `datasetId+documentId+contentHash` 去重；低于 threshold 的客户端再过滤一次（若服务端已过滤）；每组最多 5 条进 prompt。`documents[]` 仅用于名称回退。
- **引用回源**：模型只输出 `knowledgeRefIds[]`；后处理按 refId 回查 `KnowledgeChunk`，用检索返回的真实 `documentName/documentId/datasetId/chunkId/quote` 重写 evidence（见 4.5），不采信模型自写。
- **ACL 缺失提示**：`missingDatasetIds` 来自 pinned 配置快照/当前 config state；非空时只读设置与结果页显示「部分知识库你无权访问（N 个）」（响应无名称不展示名称；可从 bootstrap `tenant.knowledge_datasets` 映射可用库名，缺失库不能映射）。`datasetIds` 为空 → `available=false, degradedReason='no_accessible_dataset'`，不调用 retrieval。
- **失败/离线降级**：
  - 401/112/403：不重试、不阻断审核；`degradedReason='auth_required'`（并按平台全局语义处理票/登录态）；
  - 5xx/网络/超时：单 query 重试 1 次；仍失败该组无知识证据，`retrieval_failed`；
  - 离线/无平台连接：`offline`；均不伪造知识引用；结果仍可完成（`status` 不因知识降级而 failed）。
- **测试**：mock retrieval 验证 query 不含全文、dataset_ids 仅取 ACL 过滤后、引用重写、missing 提示、离线/5xx 降级不失败。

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
  - `components/WorkbenchHome.tsx`：页头（智能体名、当前文件名、配置版本/来源、「新版本 vN · 立即更新」）、上传拖拽区/点击选择（单文件，沿用 `chooseDocument` 扩展名 `pdf/docx/txt`；P0 不支持 xlsx/jpg 合同输入，给出可读提示）、折叠确认条 `UploadConfirmBar`（文件名、识别合同类型、我方身份 甲方/乙方、使用清单、模板；「调整」展开合同类型/我方身份/业务线/模板选择；默认继承自配置；`通用内置清单` 模式下无模板/企业选项，显示「通用内置清单」标签）、最近审核记录列表（来自 profile 会话/审核索引，可重开）、进行中任务常驻条（14）。
  - `components/ProgressView.tsx`：四阶段（解析→对照清单→核对原文→生成建议）、当前分组进度、配置版本固定标识（「配置版本固定 v3」）、离开提示（可离开再回来）、取消按钮；主按钮禁用态（防连点）；进度由 `progress` 事件/轮询驱动。
  - `components/ResultView.tsx`：顶部结论卡（总评数字：发现 X 处，其中必改 3、建议争取 5、需法务确认 2；按 decisions 实时重算）+ 合同要素表（可折叠）；下方三栏：`FindingList`（1280 下 296px，1440 下 336px）/ `DocumentPane`（自适应，内嵌增强 `DocumentPreview`）/ `FindingDetail`（1280 下 326px，1440 下 360px）；导出按钮位于结果页右上角单一入口。
  - `components/FindingList.tsx`：按分组/级别筛选（默认全部/必改优先）、需法务确认筛选态（07）、每项显示级别徽标+标题+quote 摘要+状态；点击选中→ `DocumentPane.focusAnchor` + `FindingDetail`。
  - `components/FindingDetail.tsx`：原文引用块（带左边线）、为什么、建议改法（textarea 可编辑，失焦/防抖保存 `edit_text`）、让步版（「用让步版」→ `use_fallback`；展示 `fallbackTexts` 其他档位）、依据（公司规则 / 法条 `《法名》第X条（vYYYY.MM）` / 知识 文档名+片段；无法条精确显示「未在法规库找到对应依据」）、谈判档位徽标、操作：采纳 / 忽略 / 用让步版 / 标记需法务确认（toggle，可撤销）；已采纳态（08）显示绿色改法与撤销/重置。
  - `components/ExportPanel.tsx`：APP 内模态（可见遮罩+卡片底/边/圆角/浮层阴影，遵循 `DESIGN.md` 模态口径）；三选一卡片（审查意见书默认 / 修订版 docx / 清洁版）、范围/说明、文件名输入（默认安全文件名，输入时校验）、审批门提示（「导出需审批」；不承诺免重审）、提交按钮单态；失败态（10）错误块常驻可手动关闭 + 重试（文案含「如审批已过期，会再次提示」）+ 改存位置说明；成功态显示路径（中间省略）+「打开文件夹」；不用原生保存框/alert。
  - `components/ReadonlySettings.tsx`（11）：只读配置状态、发布人/时间/说明（契约字段）、ETag 匹配/同步状态、刷新/立即更新、知识库与 ACL 提示、法规库版本与对齐、管理员「在浏览器打开平台设置」（角色判定）、未登录/离线/未配置说明；无任何可写控件。
  - `components/ContractNoticeBar.tsx`：常驻错误条（12 配置同步失败/缓存版本/重试/关闭；13 未配置/离线回退通用内置清单标注）；浅/深色用 `packages/theme/src/sparkii.ts` tokens，可读性对比度达 mockup NOTES 实测口径；手动关闭、不自动消失；错误不显示裸 JSON/stack（`looksLikePayload` 防御）。
  - `components/LegacyView.tsx`（迁移兼容）：旧会话（v1 `riskFindings`/`workflow_step_end`）渲染旧风险卡片/确认忽略升级/旧导出；顶部标注「旧版审核记录（无原文定位与改法）」+「用最新清单重新审核」CTA。
  - `state/contract-view-state.ts`：从 session entries + IPC 结果派生视图状态/映射/计数；纯函数便于测试。

#### 4.9.2 15 屏映射（`uiux-design/.../shots/`）

| # | 屏 | 组件 / 状态 / 数据 |
|---|---|---|
| 01 | 工作台空态（已登录已配置 v3） | `WorkbenchHome`：拖拽上传主 CTA、最近记录、页头版本/同步状态；若发现新版本显示「新版本 v4 · 立即更新」 |
| 02 | 工作台未登录（guest） | `WorkbenchHome` + `source=builtin`：上传仍可用，确认条/页头标「通用内置清单」；无企业模板/知识库/公司名 |
| 03 | 上传确认条折叠 | `UploadConfirmBar`（折叠）：文件名、识别类型、我方身份、清单、模板，默认继承；主按钮「开始审核」 |
| 04 | 上传确认条展开（调整） | `UploadConfirmBar`（展开）：合同类型/我方身份（甲方/乙方）/业务线/模板只读选项（来自配置）或内置模式选项；右侧「将使用的审查范围」；不选配置写操作 |
| 05 | 审核中进度 | `ProgressView`：四阶段、当前分组、配置版本固定、可离开再回来；开始/取消按钮防连点；主按钮禁用态 |
| 06 | 结果页默认（必改项） | `ResultView` + 三栏：结论卡/要素表/发现列表（默认必改优先）/原文定位高亮/详情（改法、让步版、依据、档位、操作） |
| 07 | 结果页·需法务确认筛选 | `FindingList` 筛选 `needsLegal`：文案「已标记需法务确认（随审查意见书导出给法务）」+ 本机可撤销；不出现平台待办/通知/经办人承诺 |
| 08 | 结果页·已采纳编辑态 | `FindingDetail` 已采纳：显示绿色改法、编辑保存态、可撤销/重置；按钮防连点 |
| 09 | 导出面板 | `ExportPanel` 模态：三产物卡片（意见书默认）、文件名、审批提示、提交；成功后显示路径+打开文件夹 |
| 10 | 导出失败态 | `ExportPanel` 内常驻错误块：关闭 ×、重试（审批过期会再次提示）、改存位置说明；状态栏同步失败；不自动消失 |
| 11 | 只读设置（配置状态） | `ReadonlySettings`：企业配置 vN、发布人/时间/来源、ETag/同步、立即更新、管理员跳转平台、知识库+无权提示、法规版本、未登录/离线说明 |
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

- 新会话（有 `reviewId` / v2 结果）：新工作台/结果页；session 自定义条目只存轻量事件（`contract_review`、`contract_progress`、`contract_decision`、`contract_export`）与 `reviewId` 引用，完整结果在 `reviews/<reviewId>/result.json`。
- 旧会话（无 `reviewId`，只有 v1 `workflow_step_end`/assistant `riskFindings`）：`LegacyView` 只读展示旧风险卡片 + 旧确认/忽略/升级 + 旧导出（保留 `contract.ts` 的 `parseRiskFindings`/`formatReport`/`resolveContractResult` 行为）；提供「用最新清单重新审核」CTA（新建 review，使用当前配置/内置）。旧测试 `contract-surface.test.tsx`/`contract-helpers.test.ts` 迁移到 legacy 路径或按新契约更新，保持绿。
- 迁移期兼容导出：`ContractSurface` 旧组件签名（`surface/index.tsx:883-915`）保留；`surface/manifest-steps.ts` 保留供旧测试，新 UI 四阶段用 progress stages（旧 6 步定义不再作为新审核展示）。
- 演示数据与空态：无配置/无历史时展示空态文案；企业账号首次进入自动拉取配置（forceAcl）；未登录走内置。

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

### 4.10 历史与持久化

- 数据目录：`<dataDir>/contract-review/`：
  - `users/<userKey>/config-cache.json`（配置缓存，按用户隔离；见 3.2）
  - `reviews/<reviewId>/meta.json`：`reviewId/sessionId/createdAt/updatedAt/status`、`document{fileName,path,kind,sha256,pageCount,parserVersion}`、`input{contractType,myRole,businessLines,template,checklistLabel}`、`configSource/configVersion/etag/lawLibraryVersion`、`knowledgeStatus`、`engineVersion`。
  - `config-snapshot.json`（pin 快照）、`engine.json`、`result.json`、`decisions.json`、`progress.json`、`export-log.json`、`partial/groups/<groupId>.json`（若有）。
- 原子写与损坏处理：全部 JSON 先写 `<file>.tmp` 再 `rename`；读取时校验 schema；`result.json` 损坏 → UI 显示「审查结果无法读取」+ 重新审核 CTA，保留文件供诊断（不显示原始 JSON）；`decisions.json` 损坏 → 备份为 `.corrupt-<ts>`，以 item 默认值继续（UI 提示复核状态可能丢失，不静默）。
- 审核记录索引/最近审核：沿用现有 `chatSessions`（`sessions.db`，`chat-session-store.ts:48+`）与 profile 会话列表（`sparkii:listChatSessions`），session `inputs`/自定义条目带 `reviewId`；最近审核列表从 profile 会话 + 对应 `meta.json` 组装；不新增数据库表（P0 避免 schema 迁移）；若目录缺失但 session 在 → 显示「记录文件缺失」。
- 配置版本：每个 review 的 `meta.json/config-snapshot.json/result.json` 均带 `configVersion`（或 builtin 标记）与 `lawLibraryVersion`；历史始终标注当时版本；导出意见书亦引用该版本；`重新审核` 新建 reviewId，使用当前最新 active（开始前 forceAcl 拉取）、显示将使用的配置版本/清单差异提示（内联确认，不原生弹窗）。
- 旧会话数据兼容：旧 JSONL/session 条目不改写；无 `reviewId` 的会话走 `LegacyView`；旧 `workflow_state` 条目（`risk_confirmed/ignored/escalated/note`、`report_exported`）继续被 legacy 解析；旧 `contract.ts` 导出函数保留。
- 清理：不做自动删除 P0（隐私本地）；日志/诊断不含票与完整企业配置原文。

#### 4.10.1 文件级改动（W4/W6 持久化部分）

| 文件 | 动作 | 说明 |
|---|---|---|
| `apps/desktop/electron/main/contract-review/review-store.ts` | 新增 | review 目录/文件读写、索引、原子写、损坏隔离 |
| `apps/desktop/electron/main/contract-review/contract-ipc.ts` | 新增 | `contractStartReview`/`contractCancelReview`/`contractGetReview`/`contractListReviews`/`contractSaveDecision`/`contractExport`/`contractResume` 等 IPC |
| `apps/desktop/electron/preload/api.ts`、`api-types.ts` | 修改 | preload 暴露上述通道（类型完整） |
| `apps/desktop/agents/contract-review/surface/state/*` | 新增（W6） | 状态派生/旧会话判定 |

---

## 5. 实施拆分（建议 worker 任务包）

### 5.1 任务包总览与依赖

| 包 | 范围 | 主要触及文件 | 依赖 | 验收（完成定义） |
|---|---|---|---|---|
| **W0 契约冻结/联调基线**（非编码或少量 mock） | 钉住契约 PR #71 commit/字段；与 PlatformOwner 确认待拍板项（见 7）；搭建配置 mock 服务（测试内 fetch stub） | `docs/superpowers/specs/2026-12-24-contract-review-p0-design.md`；测试 fixtures | **平台侧**契约 PR #71；无需等平台服务端实现即可离线开发 | 本 spec 评审通过；契约字段变化清单归一到 adapter；mock 响应覆盖 200/304/null/5xx/401/112/403/404/ACL missing |
| **W1 配置消费** | 平台配置 adapter/缓存/状态机/错误语义/ACL missing/feature gate/preload/IPC；只读设置数据源（组件归 W6） | `shared/contract-review/config/**`；`electron/main/contract-review/config-*.ts`；`platform-session.ts`（bootstrap 增量）；`contract-ipc.ts`；preload | 契约 PR #71；W0 mock；无其它代码包强依赖（可与 W2/W3 并行） | 6.3 配置回归全部通过；缓存按用户隔离；无票泄露；300s 内不回归现有 `platform-session.test.ts` |
| **W2 文档结构与锚点** | `document.read` 可选 structure（PDF/docx/txt/OCR）；PDF 文本层高亮+跳页；docx-preview DOM 定位；`DocumentPreview` 扩展 | `packages/connectors/src/document/**`；`electron/main/document-read.ts`；`ipc.ts`（preview）；`surface/DocumentPreview.tsx` | 无其它新包强依赖；需要现有 `native.docx/electronic.pdf` fixtures | 偏移稳定/向后兼容（默认输出不变）；PDF 高亮/docx 定位/OCR 降级测试过；现有 `workflow-document-read` 保持绿 |
| **W3 确定性引擎 + 规则 seed + 法规库** | 引擎纯函数/要素抽取/checker；规则 schema/resolve；seed 结构+最小内容（内容 worker 填）；法规库快照/引用校验 | `shared/contract-review/engine/**`；`rules/**`；`seed/general-rules.json`；`law/**` | W2 的 `DocumentStructure` 类型（可先合类型的空接口）；无 Main 依赖 | 6.2 确定性/陷阱用例通过；规则未知枚举容错；法规快照引用 100% 可回源/旧法拒绝；seed 最小数量达标 |
| **W4 编排 + 输出契约 + 证据 + 决策 + 知识 + 存储** | v2 结果 schema/parser；合同编排器（分组/预算/重试/超时/取消/断点/进度）；证据回查/去重/锁级；决策模型；企业知识检索；review 存储/IPC；skill/prompt/workflow engine 路由 | `shared/contract-review/{types,result,evidence,decisions}`；`electron/main/contract-review/{orchestrator,progress,run-registry,review-store,knowledge-retrieve,contract-ipc}.ts`；`electron/main/workflow.ts`；`packages/agent-host/src/workflow/*`；`agents/contract-review/agent/{workflow.yaml,skills/contract_review_group,prompts/system.md,manifest.yaml}` | W1 config snapshot/IPC；W2 structure；W3 engine/rules/law；可与 W5/W6 按接口并行 | 6.2/6.3/6.4 中编排/证据/结果/知识/历史用例通过；旧 workflow/测试不回归；`contract-result-schema`/`contract-orchestrator` 过 |
| **W5 导出与审批门** | 三种 docx 生成（修订/批注/清洁/意见书）；`contractExport` IPC；路径/文件名校验；审批失败语义；导出记录 | `electron/main/contract-review/{export-docx,export-service}.ts`；`shared/contract-review/export/**`；`packages/connectors/src/report/index.ts`（小）；`package.json`（可选 jszip） | W4 结果/决策模型（可先用 fixture 开发）；现有 approval gate/ipc | 6.4 docx 断言全过（`w:ins/w:del/comments.xml`、清洁版=接受全部修改、非法名/路径拒绝、审批失败重试）；现有 `contract-helpers` legacy 导出绿 |
| **W6 桌面 UI** | 15 屏组件映射；注入真实 IPC/事件；浅/深主题；A11y；错误/边界态；legacy 兼容；防连点/无裸 JSON | `agents/contract-review/surface/**`（除 DocumentPreview 主体由 W2）；`test/contract-review-*.test.tsx` | W1 state/IPC 契约；W2 preview API；W4 review/decision/export IPC 契约（先用 fixture/mock 开发） | 6.5 UI 回归全过；15 屏关键态可出现；无原生弹窗/无自动消失错误/进度跨页/连点一次/无裸 JSON；旧 `contract-surface`/`contract-helpers` 迁就或保持绿 |
| **W7 测试与金标** | golden 5 份脱敏/合成合同 + 标注格式 + 离线评测（mock 层硬门槛 + 真实模型可选）；陷阱用例集；e2e pilot 选择器漂移修复；全量回归值守 | `apps/desktop/test/fixtures/contract-review/**`；`test/contract-golden*.test.*`；`e2e/pilot.spec.ts`；新增测试文件 | 可先做合同/标注/fixture（与 W2/W3 并行）；评估脚本需 W3/W4 接口 | 6.1–6.5 全部可执行；golden 离线硬门槛过；e2e 选择器漂移修复（`agent-card-contract-review`） |

### 5.2 依赖图（并行建议）

```
契约 PR #71 (W0 钉住)
   ├─ W1 配置消费 ─────────────────┐
   ├─ W2 文档结构/预览 ─┬─ W3 引擎+seed+法规库 ─┬─ W4 编排/结果/证据/决策/知识/存储 ─┬─ W5 导出+审批
   │                    │                      │                                  └─ W6 结果页 UI (另需 W1/W2 IPC)
   └─ W7 golden/标注/e2e 选择器 (fixtures 可先行) ──────────────────────────────────────────────┘
```

- 接口冻结优先项（W0/W1 先行 0.5 天内定）：`NormalizedContractConfig`/`ContractConfigState`/IPC 通道名；`DocumentStructure`/`DocumentPreview.focusAnchor`；`ReviewResultPackage`/`ReviewDecision`/`contract-*` IPC 通道名与错误码。
- 文件归属避碰：`shared/contract-review/types.ts` 由 W4 创建并在 W0/W1 评审接口后冻结（W1/W2/W3 可 import，不得各自复制）；`surface/DocumentPreview.tsx` 归 W2，其他 surface 组件归 W6；`contract-ipc.ts` 由 W1 先建骨架，W4/W5 向其中注册 handler（各包只 Append 自己的 handler，避免冲突）。

### 5.3 平台侧（另一仓库 / PlatformOwner）依赖与接口冻结点

| 依赖 | 提供方 | 桌面侧应对/冻结 |
|---|---|---|
| 契约 `docs/design/contract-review/config-contract-v1.md`（PR #71 `d5d44e9b`，评审中） | PlatformOwner | 已按该 commit 在 3.1 对齐；字段变动只改 adapter；桌面不猜字段 |
| 平台 P0（表/迁移、`GET /api/v1/client/contract-review/config` ETag/304/ACL、`GET/PUT admin config`/publish/history/rollback、bootstrap 增量、审计、种子配置 `seed/contract_review_config.json`） | PlatformOwner（同一 PR，预计 2–3 工作日到可合并） | W1/W4 可用 mock 完成开发；联合联调前用契约 JSON 示例（938 行中 7 个）做 contract test；联调环境：生产已有 6 个知识库（合同商务/软研/财务/制度/公司制度/BIM），测试机 `1.94.55.61` 只有 Test 库，需先建/导库或改指生产 |
| 平台管理台最小界面（5 tab：概览/公司资料与模板/审查清单/知识库与法规/发布与变更记录） | PlatformOwner | 桌面**不做**管理台；只读设置跳转 `server.base_url` 同源 `/user-setting/`（假设） |
| 法规库内容/版本 | 产品方/内容（法务） | 桌面只打包同 id+version 快照；版本不一致禁用引用并提示；发版需与平台 `law_library.version` 对齐 |
| 测试库/账号 | PlatformOwner/owner | 测试机生产库或导库；测试账号的 roles/ACL（含普通员工无权访问的库）用于 ACL missing 联调 |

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
    { "ruleId": "payment-amount-case", "clauseNo": "第3条", "quote": "人民币壹佰万元（¥1,200,000）", "severity": "high", "legalBasis": { "lawName": "中华人民共和国民法典", "articleNo": "第五百零九条" } }
  ],
  "expectedElements": { "amount": { "numeric": 1200000 }, "paymentNodes": [{ "percent": 110 }] },
  "traps": ["amount-case-mismatch", "payment-percent-sum"],
  "forbiddenCitations": [
    { "lawName": "中华人民共和国合同法", "articleNo": "第六十条", "reason": "已废止旧法" },
    { "lawName": "中华人民共和国民法典", "articleNo": "第九千九百条", "reason": "库外条号" }
  ],
  "stanceExpectations": { "party_a": ["rule-id-a"], "party_b": ["rule-id-b"] },
  "maxFalsePositives": 2
}
```

- 金标合同 5 份（合成/脱敏，含表格/扫描版可选用 1 份验证 OCR）：
  1. `golden-bim-01` BIM 服务合同（BIM 专项规则/交付清单/付款节点）；
  2. `golden-software-01` 软件委托开发合同（功能清单/验收/知识产权/付款比例）；
  3. `golden-procurement-01` 采购合同（金额大小写/税率/交付验收/违约）；
  4. `golden-subcontract-01` 分包合同（主体一致/背靠背条款/预付/禁止转包）；
  5. `golden-nda-01` NDA（保密期限/例外/违约/争议解决）。
- 指标（`contract-golden.test.ts` 离线断言 + `test/contract-review-eval.ts` 可选真实模型评测）：
  - **必报项召回**：离线确定性/mock 评测 = 100%（每份 golden 的 requiredFindings 均命中 ruleId/anchor）；真实模型离线评测门槛（非 CI 阻断，交付前必须记录）≥ 85%，且不得低于基线；
  - **误报**：每份合同 ≤ `maxFalsePositives`（默认 2）且误报率 ≤ 20%（离线 mock 断言 = 0 未配平项）；
  - **定位准确**：保留项 100% quote 命中原文（exact 或 fuzzy 且标 needsConfirm）；`charStart/charEnd` 对应原文子串归一化后等于 quote（确定性 100%）；
  - **引用可回源率**：硬门槛 **100%**（后处理结构性保证：非法引用被丢弃；测试断言所有 `legalBasisRefs` 在快照可查且 quote 是条文子串）；
  - **重复运行一致**：确定性层两次运行 `engine.json` 完全字节一致；同一 fixture/固定模型输出下 `result.json` 除 `generatedAt/reviewId/sessionId` 外完全一致；真实模型重复运行记录 item 集稳定性（目标 ≥ 90%，不阻断）。
- 评测驱动：离线用脚本化 mock（`sendPrompt` 依次返回固定 JSON / 固定模型输出）走完整编排 + 后处理，不依赖网络与真实模型；真实模型评测单独脚本/命令，`SPARKII_SKIP_LLM=1` 可跳过（与 `e2e/pilot.spec.ts:9` 一致）。

### 6.2 陷阱用例（必须全部断言）

| 陷阱 | 用例/断言（否定式明确） | 测试位置 |
|---|---|---|
| 旧法不得引用 | 模型输出《合同法》/已废止条文引用 → 后处理丢弃；结果中不存在 `中华人民共和国合同法`；`legalBasisStatus` 为空时 = `not_found`；UI 显示「未在法规库找到对应依据」 | `contract-law.test.ts` + `contract-evidence.test.ts` |
| 库外条号不出引用 | 模型编造《民法典》第9999条 → 丢弃；`diagnostics.droppedCitations>=1`；结果无该条号 | 同上 |
| 无依据不写法条 | 输入 `lawHits=[]` → 模型输出任何法条被丢弃；UI 不出现任何法名+条号；精确文案「未在法规库找到对应依据」；不得把模型法名当引用 | `contract-evidence.test.ts` + UI 测试 |
| 立场切换甲乙输出不同 | 同一合同 `myRole=party_a` vs `party_b` → 规则 `roles` 过滤/条款检查结果不同（至少 1 条 golden 断言两边 item 集不同；且不把 buy/sell 立场结论直接互用） | `contract-engine.test.ts` + `contract-golden.test.ts` |
| 金额大小写矛盾必报 | 壹佰万元 vs ¥1,200,000 → 确定性 finding `severity` 来自规则（high）、`source` 含 deterministic、anchor 指向金额句；不能因 LLM 说 low 而降级（锁回并 `gradeOverridden`） | `contract-engine.test.ts` |
| 比例合计矛盾必报 | 付款节点 30%+40%+40%=110% → 确定性 finding，quote/anchor 命中节点句；LLM 不改级 | `contract-engine.test.ts` |
| 日期/主体矛盾必报 | 签署日均晚于生效日；首部甲方全称≠签署页简称（命中 aliases 黑名单）→ 确定性 finding | `contract-engine.test.ts` |
| 禁用措辞必须标 | 含「甲方满意」「另行协商」→ 命中禁用措辞规则，fail；不含则 pass（负例） | `contract-engine.test.ts` |
| quote 不得伪造 | 模型输出 quote 不存在原文且模糊<0.9 → 丢弃、`droppedUnverified=1`、UI 不显示该项；多处匹配/模糊 → `escalation.required=true` 且标「需人工确认」 | `contract-evidence.test.ts` |
| 跨文件一致性（P0 不做） | 列入 P1；P0 测试断言 ignores 第二个文件（`ignoredCount=1`）且无跨文件 finding；UI 单选不传多文件 | `document-structure.test.ts`/UI |
| grade lock 否定断言 | 确定性项 `severity/negotiationTier` 永远等于规则值；LLM 输出不同值不能覆盖 | `contract-evidence.test.ts` |

### 6.3 配置回归（`test/contract-config-service.test.ts`、`contract-config-cache.test.ts`、`contract-review-settings.test.tsx`）

每条均为可执行断言（fetch stub 逐响应）：

1. **304**：缓存 v3 + ETag `"cr-3"` + 带 `If-None-Match` → 普通刷新收到 304 空 body：不重写缓存、state=ready、`etagMatched=true`；无缓存却收 304 → 去头重拉一次 200。
2. **未配置回退标注**：200 `{code:0,data:null}`（无 ETag）→ `source=builtin`、`configVersion=null`；UI 确认条/页头/设置显示「通用内置清单」，**断言不出现**企业名/模板名/知识库名；旧 active 缓存被清除；进行中 review pin 仍可读。
3. **5xx 保留登录+缓存**：200 成功 v3 后，下一次 502/500/code500/超时 → `phase='stale'`、`source='cache'`、`active.configVersion=3`；断言未调用 `handleAuthFailure`/未删票/未清缓存；错误条常驻且可重试；自动重试 3 次退避；手动重试成功 200 v4 → ready + newVersion。ACL 解析失败（500）同样保留。
4. **401 / 112 / 403 语义**：401 或 code112 expired/revoked → state=auth-required，调平台失效序列，**清当前用户缓存**；403 `client_access_disabled` → 保留票、不引导重登、不重试、可继续本地审核；403 account_disabled → 走会话失效；404 非信封 → 内置+提示，不崩溃不清票；115 → blocked（不清票）。
5. **ETag/ACL 强制刷新**：普通打开可带 `If-None-Match`；**开始新审核前必须不带 `If-None-Match`**（断言请求头无该头）且拿到 200 后刷新 `dataset_ids/missing_dataset_ids`；登录后首次拉取/手动刷新/立即更新同样强制无 `If-None-Match`。304 不改 ACL 集合。
6. **pin 版本 / 进行中不打断**：审核开始 pin v3 后，配置拉取到 v4（写入 active + `newVersion`）→ 该 review 的 `config-snapshot.json`/结果包仍为 v3；新审核用 v4；进行中进度页显示版本固定 v3；不产生更新模态。
7. **立即更新**：有新版本时 `contractConfigUpdateNow` 触发无 `If-None-Match` 拉取、应用并清 `newVersion`；按钮不再出现；下一次审核用最新。
8. **ACL 缺库提示**：响应 `dataset_ids=[a]`,`missing_dataset_ids=[b,c]` → 设置/结果提示「部分知识库你无权访问（2 个）」，不使用 b,c 检索；不显示 b,c 名称/文档数；仅用 a 调 retrieval。
9. **缓存按用户隔离/损坏**：user A 缓存目录与 user B 不同；登出/401/112 后 A 目录被清；损坏 JSON → 隔离 `.corrupt-*` + 重拉，不崩溃；换 origin 不使用旧缓存。
10. **未知字段/未知枚举**：响应增加未知顶层字段不崩溃；规则未知 category/severity/default_tier 被跳过并记 `skippedRules`（断言不映射为 medium/high）；接近 256KB 响应可正常处理。
11. **feature gate / bootstrap**：`features.contractReview=false` → 不拉配置、builtin、提示「企业配置未启用/未配置」；指针版本 > active 显示「新版本 vN · 立即更新」；缺字段按 false/无指针容错。

### 6.4 docx 与导出断言（`test/contract-export-docx.test.ts`、`contract-export-approval.test.ts`）

使用现有 `test/zip-entry.ts`/`zipText`（手写 ZIP 遍历 + `inflateRawSync`，feasibility §6）解包断言：

1. **修订版真实存在**：`zipNames` 含 `word/comments.xml`；`word/document.xml` 含 `<w:ins`、`<w:del`、`<w:commentRangeStart`、`<w:commentRangeEnd`、`<w:commentReference`（或合法前缀）；`[Content_Types].xml` 与 `word/_rels/document.xml.rels` 引用 comments 部件；被删旧 quote 文本在 `<w:delText>` 中、新 finalText 在 `<w:ins>` 中；未采纳项不在修订/批注中。
2. **清洁版 = 接受全部修改**：从修订版 `document.xml` 提取正文（删除 `<w:del>` 内文本、保留 `<w:ins>` 文本）归一化后等于清洁版正文；清洁版无 `w:ins`/`w:del`、无 `commentReference`/`comments.xml`（否定断言）；无 HTML 抓取残留。
3. **意见书结构**：包含合同名/配置版本或「通用内置清单」/摘要计数/要素表/发现/需法务确认组/法规依据；无法条项出现「未在法规库找到对应依据」；不出现模型自造法条；不出现裸 JSON。
4. **文件名/路径校验**：非法名（`../evil`、`a/b`、`CON`、空、无 `.docx` 后缀、超长、`..`、控制字符）→ IPC 拒绝且**不创建审批提案**；目标在 canonical workspace 外/重解析点 → 拒；合法名写入 `output/contract-review/<safeName>.docx`。
5. **审批门与失败重试**：导出请求必须经过 `report.export` 审批（断言 proposal 存在、未审批前不写文件）；拒绝/超时（300s 模拟）→ 不写文件、面板常驻错误块（关闭×/重试）、无裸 JSON；审批过期后重试→ 重新产生提案并再次提示（不承诺免重审）；执行写失败（mock fs 错误）→ 错误块常驻、可重试；连点提交只产生一个 pending 提案；成功后 `export-log.json` 记录完整（kind/fileName/proposalId/resultDigest/decisionsDigest）。
6. **决策冻结**：导出模型使用提交时的 decisions digest；审批期间若 decisions 变化（测试直接改文件）不影响已生成字节；导出记录带 digest。
7. **统一无原生弹窗**：导出流程测试 mock `dialog.showSaveDialog` 断言**未被调用**（新导出）；无 `alert/confirm`。

### 6.5 UI / 配置交互 / 现有测试迁移与 e2e

- `test/contract-review-surface.test.tsx` / `contract-review-settings.test.tsx` / `contract-ui-regression.test.tsx`（RTL + jsdom，mock `window.sparkii`）：
  - 15 屏关键态：空态/未登录/折叠/展开/进行中/结果默认/需法务筛选/已采纳/导出面板/导出失败/只读设置/5xx/回退/继续审核/宽屏布局 class；
  - 交互：上传→确认条→开始审核（**快速双击只调用一次** `contractStartReview`，按钮 disabled）；采纳/忽略/用让步版/需法务 toggle/编辑保存（IPC 失败保留未保存提示不消失）；筛选需法务可撤销；重新审核提示版本差异；
  - 硬口径：无原生 `window.alert/confirm/prompt`（spy 断言 0 调用）；错误条常驻（fake timers 推进 60s 仍在，除非点关闭）；浅/深主题下错误文字使用 token 墨色且对比度满足（快照/样式断言）；进度跨页（卸载重挂载后从 IPC/session 恢复为进行中）；无裸 JSON（DOM 文本不含 `{"`/payload 样式，`looksLikePayload` 为真时只出摘要）；
  - 无配置写控件（仅管理员跳转按钮）；知识库缺库提示；法规不一致提示。
- 现有测试迁移/保持绿：
  - `contract-helpers.test.ts`/`contract-surface.test.tsx`/`contract-title.test.ts`：legacy 函数与 `ContractSurface` 保留 → 现有用例通过（或仅将断言目标指向 `LegacyView`/保留导出，不改断言语义）；
  - `workflow-broker.test.ts`/`workflow-document-read.test.ts`/`workflow-knowledge.test.ts`/`workflow-status.test.tsx`：新 engine 路由不影响 linear 路径；`document.read` 默认输出不变；`WorkflowDef` 类型放宽后旧测试过；
  - `test/surface-contract.test.ts`、`platform-session.test.ts`、`platform-section.test.tsx`：bootstrap 增字段需同步 fixture 但保持旧字段语义；
  - `e2e/pilot.spec.ts`：顺带修选择器漂移：`agent-card-contract` → `agent-card-contract-review`（对照 `HomeView.tsx:238` 的 `data-testid:=agent-card-${agent.id}`）；审批弹窗/完成文案/审计步骤随新流程适配（仍 `test.skip(SPARKII_SKIP_LLM==='1')`，超时 360s）；
  - 验证命令：`pnpm test`（根 vitest 全包）、`pnpm --filter @sparkii/desktop typecheck`、`pnpm --filter @sparkii/desktop build:renderer`、`pnpm --filter @sparkii/desktop build:main`（至少 typecheck + vitest；涉及 profiles 生成物时跑 `pnpm --filter @sparkii/desktop gen:surfaces`）。

---

## 7. 风险、未决点与待确认

### 7.1 需 PlatformOwner / 契约定稿确认（不阻断桌面离线开发；adapter 隔离）

| 项 | 现状/假设 | 若不成立的影响 | 最小回退 |
|---|---|---|---|
| 契约 PR #71 评审后可能改字段/语义 | 本 spec 按 `d5d44e9b` 对齐 | 字段/枚举变化会导致 adapter 映射错 | 只改 `platform-adapter.ts` + contract fixture；业务层不变；W0 联调前再次核对 diff |
| 规则清单是“完整清单”还是“增量覆盖” | 契约 v1 `review_rules` 无 `enabled_rule_ids`，假设平台种子含完整清单；adapter 兼容未来 `enabled_rule_ids` | 若平台只下发增量，seed 基线被遗漏会导致通用规则丢失 | 切换 `resolveEffectiveRules` 为基线合并模式（seed 基线 + 企业覆盖/追加）；需 PlatformOwner 冻结 `seed/contract_review_config.json` 行为 |
| 契约 `templates.comparison_enabled/locked_clauses/fillable_fields` 要求“审核时不得擅改/必填检查” vs owner P0 out-of-scope「模板比对/锁定条款执行」 | 本 spec 按 owner P0 口径：仅继承/展示模板，不执行比对/锁条/可填检查 | 若 owner 期望 P0 执行锁定条款/可填字段检查，工作量与验收需增加（规则/引擎/模板解析） | 按 owner 裁决：若需 P0，另立规则/引擎子包并改 1.3/1.4；否则契约字段仅存储供 P1 |
| 管理台跳转 URL/管理员角色判定 | 假设同源 `/user-setting/` 且 `user.roles` 含 `admin/super_admin` | 管理员按钮可能 404 或普通用户看不到 | 只打开同源 `/user-setting/`（不拼深链）；角色缺失时隐藏按钮不显示错误 |
| 法规库版本发布节奏 | 桌面只打包同 id+version 快照；平台 `law_library.version` 变更需随桌面发版 | 平台先发新版本时桌面法条引用被禁用（仍可审，显示未找到） | 发布清单强制联动（平台/桌面同版）；P1 增法规库下载接口；注释/设置页明确提示 |
| 测试环境数据 | 测试机 `1.94.55.61` 只有 Test 库；生产 `113.46.158.86` 有 6 库 | 无多库/ACL restricted 数据则缺库提示与知识引用联调不充分 | 先用生产同构数据或导库；至少构造普通员工账号 + restricted 库 |

### 7.2 需 owner 拍板

1. **内容/规则 seed 由谁出**：本 spec 定义结构与最小数量（≥40 条、目标 80–120 条），需要内容 worker/法务口径人交付通用 seed（含 11 类 + BIM/软件/采购/分包/NDA）与禁用措辞库；若交付延期，按 3.4.2 回退 22 条骨架，但召回验收顺延。
2. **法规库快照来源与维护**：本 spec 假设产品/法务提供 `id=product-law-library`、`version=YYYY.MM` 的只读快照并纳入发版；需确认内容源/审签人/更新频率与是否在 P0 就要平台侧法规库内容维护（平台侧已有指针，但没有桌面下载接口）。
3. **SparkiiRAG 企业知识检索是否 P0**：本 spec 纳入 P0（使用配置 `dataset_ids`/`top_k`/`similarity_threshold`，发送规则+条款节选到平台 retrieval，不上传整份合同）；需 owner 确认合同片段出本机到平台的数据边界可接受；若不接受，回退为本地-only（跳过企业知识检索，状态提示不可用，不伪造引用）。
4. **P0 模板字段口径**：contract v1 携带 `locked_clauses/fillable_fields` 并要求审核约束，与 owner P0 out-of-scope 冲突；需确认 P0 只展示/继承（本 spec 默认）还是将锁定条款/可填检查纳入 P0。
5. **三档/需法务确认展示文案**：本 spec 按契约映射 `must_hold=必须坚持/priority=重点争取/concede=可让步/legal_confirm=需法务确认`，`severity: low=需确认`；需确认中文标签与 mockup/客户口径一致。
6. **导出位置 UX**：按 owner「不弹原生弹窗」本 spec 采用 APP 内文件名 + 会话工作区 `output/contract-review/` 固定目录（可切换工作区/打开文件夹），不使用原生保存对话框；若需要任选外部目录，需 owner 确认允许原生目录选择器或新增 APP 内目录选择（后者工作量大）。
7. **金标合同来源与法务签认**：5 份合成/脱敏合同及标注需要法务/商务口径人签认才能作为质量门槛；若暂无真实合同，合成金标只能证明引擎逻辑与陷阱覆盖，不代表真实召回率。
8. **模型路由**：manifest `modelRouting` 现在未接入实际选模型（feasibility §5）；P0 沿用全局路由 + 会话覆盖，若要求按智能体路由属平台改造，需 owner 决定是否纳入。

### 7.3 主要风险与缓解

| 风险 | 影响 | 缓解/验收 |
|---|---|---|
| 旧 skill/旧结果迁移回归 | 历史会话打不开/旧测试大面积红 | 保留 `LegacyView` + `contract.ts` 解析函数 + `ContractSurface`；新旧结果按 `reviewId` 分流；现有测试只做最小迁移 |
| PDF/docx 锚点不稳定（扫描件/复杂版式） | 高亮错位或无法定位 | quote 回查强制校验；PDF 文本层用同一 pdfjs item 坐标；docx DOM 顺序映射失败时退化引用；OCR 无 bbox 只跳页；无法定位的 LLM 项丢弃/降级 |
| 长合同/长规则导致模型超时/超预算 | 单组失败或返回不合法 JSON | 分组 + 字符预算 + 拆组不截断 + 每组重试 1 次 + 单组失败允许 partial；单 Pi 会话串行避免槽位耗尽 |
| 法规库快照与配置指针漂移 | 引用被停用 | 对齐检查 + 设置/结果提示 + 发版联动；旧法/库外条号后处理丢弃 |
| 导出 docx 修订/批注 API 行为差异 | 修订或 comments.xml 缺失 | W5 先做 spike 验证 `docx@9.7.1`；fallback jszip 补丁；zip XML 断言硬门槛 |
| 配置 5xx 误当 401 清票/清缓存 | 全员被吐下线（已知平台债） | 严格按 3.1.5 错误表实现并单测；只有 401/112 走失效；5xx 绝不调 logout |
| 桌面写配置泄漏 | 违反只读口径 | UI 无写控件；preload 不暴露任何 admin 写通道；IPC 只加 client GET 相关 |
| 连点/重入 | 重复审核、重复审批、双写 | UI busy 禁用 + Main 幂等（active run 唯一 / pending proposal 复用 / decision upsert） |
| 无裸 JSON/payload | 违反 owner 硬口径与 DESIGN | 错误统一映射人类文案；技术明细仅进 PayloadDialog；测试 DOM 断言 |

### 7.4 附录：假设与回退

- A1 内容 seed 交付时间：假设内容 worker 同窗口交付 ≥40 条；不成立 → 22 条骨架跑通流程，召回验收顺延（硬门槛不放宽）。
- A2 平台规则清单完整性：假设平台种子含完整启用清单（契约 v1 无 enabled_rule_ids）；不成立 → adapter 切换基线合并模式（需 PlatformOwner 确认）。
- A3 平台管理台路径 `/user-setting/`：契约未固定 SPA 路由；不成立 → 只打开同源根或按正式契约配置常量，不拼造深链。
- A4 法规库版本格式/内容：按契约 `YYYY.MM`、`id=product-law-library`；不成立/不同步 → 法条引用停用并提示，不影响其它审查。
- A5 企业知识检索数据边界：假设允许将规则/条款节选（≤400 字）发平台 retrieval，不上传整份合同；不成立 → 本地-only 降级（不伪造知识引用）。
- A6 模板比对/锁条/可填字段：假设 owner P0 不做（spec 1.4）；若需纳入，另立子包与验收。
- A7 docx 修订/批注：假设 `docx@9.7.1` 可用 `InsertedTextRun/DeletedTextRun/Comment/trackRevisions`；若不支持 → jszip 直改 XML（提为直接依赖），验收仍以 XML 断言为准。
- A8 导出目录：假设固定在会话工作区 `output/contract-review/` 且 APP 内文件名输入；若需任选目录 → 需 owner 确认目录选择方案（影响不弹原生弹窗口径）。
- A9 平台 `published_by/published_at/changelog` 可展示：契约客户端响应包含；若评审后删除 → 设置页只显示版本+`updated_at`，不伪造发布人。
- A10 知识库名称映射：可用库名来自 bootstrap `tenant.knowledge_datasets`；若 bootstrap partial/缺项 → 只显示可映射名称，其余显示 id 不猜测；缺失库只显示数量不显示名称（契约要求）。

---

**本文完**（共 7 个主节 + 字段/假设附录；实施前先完成 W0 契约核对与 owner 对第 7 节的拍板）。
